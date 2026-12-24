import { randomBytes } from "node:crypto";

import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  FLAG_STATUSES,
  FlagDefinitionSchema,
  KILL_SWITCH_TRIGGER_KINDS,
  KillSwitchSchema,
  TargetingRuleConditionSchema,
  TargetingRuleSchema,
  canTransitionFlag,
  isConditionEvaluable,
  requiresFourEyes,
  servesKind,
  type FlagDecision,
  type FlagDefinition,
  type FlagEnvironment,
  type FlagEvaluationContext,
  type FlagStatus,
  type KillSwitch,
  type TargetingRule,
} from "@crossengin/feature-flags";
import {
  FeatureFlagConflictError,
  FlagRowUnreadableError,
  KillSwitchNotFoundError,
  evaluateStoredFlag,
  type PostgresFeatureFlagStore,
  type PostgresKillSwitchStore,
  type PostgresTargetingRuleStore,
  type StoredFlagSource,
} from "@crossengin/feature-flags-pg";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { z } from "zod";

/**
 * The feature-flag surface (ADR-0489): evaluation for any granted principal, and authoring of flags,
 * targeting rules and kill switches under a platform grant.
 *
 * ## Evaluation takes its context from the credential, and nothing else
 *
 * `POST /v1/meta/flags/evaluate` evaluates up to `MAX_KEYS_PER_EVALUATION` keys for the caller's own
 * tenant and principal. A body naming a tenant, a principal or attributes is **refused**, not
 * ignored (ADR-0331's rule for a viewer): a targeting rule is a statement about *who* gets a feature,
 * so a client able to assert its own tenant attributes could target itself into a cohort or out of an
 * exclusion. The one client-supplied input is a `sessionId`, which only a `session_id` percentage
 * bucket reads — and a client choosing its own session already chooses its own bucket, so accepting
 * it grants nothing new. The attributes rules can read are server-derived and named in
 * `principalAttributesOf`; there is no tenant attribute source, so `tenant_attribute_*` rules match
 * nothing yet, and declared custom attributes are an open end rather than a body field.
 *
 * Evaluation is **not** recorded anywhere. `meta.feature_flag_evaluations` must never get a writer
 * (394 B a row, ~124 TB/yr at 1,000 req/s × 10 flags, measured — ADR-0336), and a read at request
 * rate is not an act an audit row is for.
 *
 * ## Authoring is recorded before it lands, and refused when it cannot be
 *
 * Every write is a `config`-grade change — it alters what the deployment serves — so each is
 * recorded in `meta.audit_log` **before** the store write, and an unrecordable one is a 503 (ADR-0313's
 * rule for a privileged write). The actor is the credential's person: a credential naming nobody
 * (a bare api-key's shared placeholder) is refused, because every contract field it would fill —
 * `createdBy`, `ownerUserId`, `armedByUserId` — is a person's uuid and a placeholder there is
 * ADR-0331's shared-identity defect.
 *
 * ## Four-eyes: where the contract puts it, and not on every enablement
 *
 * A flag change is **not** four-eyed by default, and the reason is the contract rather than taste:
 * `FlagDefinition.requiresFourEyesToToggle` is the per-flag declaration that a toggle needs a second
 * person, chosen by the flag's author (and forced true for a `kill_switch`-kind flag). Imposing it on
 * every flag in `production` would decide per environment a question the model already decides per
 * flag, and a flag change is reversible in one recorded write. Where it is declared:
 *
 *  - a **status** change of such a flag is refused after `draft` (`four_eyes_required`). Its first
 *    activation is allowed, because nothing has been served from a draft flag; every later toggle has
 *    no second-person mechanism here — there is no pending-change ledger yet — so it goes through a
 *    kill switch, which is where the contract *does* model a co-trigger;
 *  - a **kill switch** on it, or of a `REQUIRES_FOUR_EYES` trigger kind, is two requests by two people:
 *    one arms it, another triggers it (`KillSwitchSchema` requires the co-trigger to differ from both);
 *  - the declaration is a ratchet: an update may not turn `requiresFourEyesToToggle` off.
 */

export const MAX_KEYS_PER_EVALUATION = 100;

const FLAG_KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const FLAG_ID_RE = /^ff_[a-z0-9]{8,32}$/;
const RULE_ID_RE = /^ftr_[a-z0-9]{8,40}$/;
const KILL_SWITCH_ID_RE = /^fks_[a-z0-9]{8,40}$/;

/** Body keys that would name an evaluation's subject. Present ⇒ 400. */
export const EVALUATION_SUBJECT_KEYS = [
  "tenantId",
  "principalId",
  "userId",
  "tenantAttributes",
  "principalAttributes",
  "attributes",
  "environment",
] as const;

export const FLAG_AUDIT_OPERATIONS = [
  "platform.feature_flag_created",
  "platform.feature_flag_updated",
  "platform.feature_flag_status_changed",
  "platform.feature_flag_rule_added",
  "platform.feature_flag_rule_detached",
  "platform.kill_switch_armed",
  "platform.kill_switch_triggered",
  "platform.kill_switch_released",
] as const;
export type FlagAuditOperation = (typeof FLAG_AUDIT_OPERATIONS)[number];

export interface FlagAuditEvent {
  readonly operation: FlagAuditOperation;
  /** The scope of the record the write touches — the flag's or the switch's — null for platform. */
  readonly tenantId: string | null;
  readonly entity: "FeatureFlag" | "KillSwitch";
  readonly entityId: string;
  readonly principalId: string;
  readonly roles: readonly string[];
  readonly after: Readonly<Record<string, unknown>>;
  readonly at: string;
}

/** Records an event; a throw means it was not recorded and the write must not happen. */
export type FlagAuditor = (event: FlagAuditEvent) => Promise<void>;

/** What the routes read and write: the evaluation's three reads plus the authoring writes. */
export interface FlagRouteSource extends StoredFlagSource {
  readonly flags: Pick<
    PostgresFeatureFlagStore,
    "loadByKey" | "load" | "insert" | "update" | "transition" | "listForEnvironment"
  >;
  readonly rules: Pick<PostgresTargetingRuleStore, "loadFor" | "insert" | "surveyFor">;
  readonly killSwitches: Pick<
    PostgresKillSwitchStore,
    "listActiveForFlag" | "load" | "record" | "trigger" | "releaseActive"
  >;
}

export interface FlagRoutesContext {
  readonly source: FlagRouteSource;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Where this deployment evaluates. Declared at boot; never defaulted (`--flag-environment`). */
  readonly environment: FlagEnvironment;
  /** Roles permitted to evaluate flags for their own context. Fail-closed: empty ⇒ nobody. */
  readonly evaluateRoles: ReadonlySet<string>;
  /** The platform authoring grant. Empty ⇒ the authoring routes are not mounted at all. */
  readonly adminRoles: ReadonlySet<string>;
  /** Required whenever `adminRoles` is non-empty; `buildFlagRoutes` refuses otherwise. */
  readonly audit: FlagAuditor | null;
  readonly clock?: () => Date;
  readonly newId?: (prefix: "ff" | "ftr" | "fks") => string;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

const defaultNewId = (prefix: "ff" | "ftr" | "fks"): string =>
  `${prefix}_${randomBytes(12).toString("hex")}`;

function rolesOf(ctx: FlagRoutesContext, principal: ResolvedPrincipal | null): readonly string[] {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

const holds = (roles: readonly string[], allowed: ReadonlySet<string>): boolean =>
  allowed.size > 0 && roles.some((r) => allowed.has(r));

/**
 * The attributes a principal-attribute rule may read, all derived from the credential.
 *
 * Named here rather than spread from the principal, so a rule author can know the whole vocabulary
 * and a field added to `ResolvedPrincipal` later does not silently become targetable.
 */
export function principalAttributesOf(
  ctx: FlagRoutesContext,
  principal: ResolvedPrincipal,
): Readonly<Record<string, unknown>> {
  return {
    primaryRole: ctx.principalRoles(principal).primaryRole,
    principalKind: principal.principalKind,
  };
}

const unavailable = (detail: string): HandlerOutput =>
  json(503, { error: "flags_unavailable", detail });

/** A wire answer for one key. Carries no stored value beyond the served one. */
export function decisionBody(decision: FlagDecision): Record<string, unknown> {
  return {
    value: decision.value,
    reason: decision.reason,
    variantKey: decision.variantKey,
    ruleId: decision.matchedRuleId,
    killSwitchId: decision.killSwitchId,
    ...(decision.errorCode !== null
      ? { error: { code: decision.errorCode, message: decision.errorMessage } }
      : {}),
  };
}

const EvaluateBodySchema = z
  .object({
    keys: z.array(z.string().regex(FLAG_KEY_RE).max(200)).min(1).max(MAX_KEYS_PER_EVALUATION),
    sessionId: z.string().min(1).max(120).optional(),
  })
  .strict();

function buildEvaluateHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!holds(rolesOf(ctx, principal), ctx.evaluateRoles)) {
      return json(403, {
        error: "forbidden",
        detail: "flag evaluation is not granted to this role",
      });
    }
    const tenantId = principal.tenantId ?? "";
    if (!UUID_RE.test(tenantId)) {
      return json(403, { error: "forbidden", detail: "no tenant resolves for this principal" });
    }
    const body = input.parsedBody ?? {};
    for (const key of EVALUATION_SUBJECT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        return json(400, {
          error: "context_from_credential",
          detail: `${key} cannot be supplied: an evaluation's context comes from the credential`,
        });
      }
    }
    const parsed = EvaluateBodySchema.safeParse(body);
    if (!parsed.success) {
      return json(400, {
        error: "invalid_request",
        detail: `body must be {keys: [1..${String(MAX_KEYS_PER_EVALUATION)} flag keys], sessionId?}`,
      });
    }
    const keys = [...new Set(parsed.data.keys)];
    const context: FlagEvaluationContext = {
      tenantId: tenantId.toLowerCase(),
      principalId: principalUserId(principal),
      sessionId: parsed.data.sessionId ?? null,
      tenantAttributes: {},
      principalAttributes: principalAttributesOf(ctx, principal),
      geoCountry: null,
      device: null,
      environment: ctx.environment,
    };
    const now = (ctx.clock ?? ((): Date => new Date()))();
    const flags: Record<string, Record<string, unknown>> = {};
    try {
      for (const key of keys) {
        flags[key] = decisionBody(await evaluateStoredFlag(ctx.source, key, context, now));
      }
    } catch {
      // Nothing about any key was established, so no key is answered — a default served for a flag
      // whose kill switch could not be read would be the feature somebody turned off.
      return unavailable("the flag store could not be read; no flag was evaluated");
    }
    return json(200, { environment: ctx.environment, evaluatedAt: now.toISOString(), flags });
  };
}

/* ------------------------------------------------------------------ authoring */

interface Actor {
  readonly userId: string;
  readonly roles: readonly string[];
}

type ActorResolution =
  | { readonly ok: true; readonly actor: Actor }
  | { readonly ok: false; readonly denial: HandlerOutput };

function resolveActor(
  ctx: FlagRoutesContext,
  principal: ResolvedPrincipal | null,
): ActorResolution {
  if (principal === null)
    return { ok: false, denial: json(401, { error: "authentication_required" }) };
  const roles = rolesOf(ctx, principal);
  if (!holds(roles, ctx.adminRoles)) {
    return {
      ok: false,
      denial: json(403, {
        error: "forbidden",
        detail: "flag authoring is not granted to this role",
      }),
    };
  }
  const userId = principalUserId(principal);
  if (userId === null) {
    return {
      ok: false,
      denial: json(403, {
        error: "principal_names_no_person",
        detail: "flag authoring is attributed to a person, and this credential names none",
      }),
    };
  }
  return { ok: true, actor: { userId, roles } };
}

type ScopeResolution =
  | { readonly ok: true; readonly tenantId: string | null }
  | { readonly ok: false; readonly denial: HandlerOutput };

/** `?tenantId=` names the scope of the record a path id refers to; absent is the platform. */
function scopeOf(query: Readonly<Record<string, string | readonly string[]>>): ScopeResolution {
  const raw = query["tenantId"];
  if (raw === undefined || raw === "") return { ok: true, tenantId: null };
  if (typeof raw !== "string" || !UUID_RE.test(raw)) {
    return {
      ok: false,
      denial: json(400, { error: "invalid_request", detail: "tenantId must be a uuid" }),
    };
  }
  return { ok: true, tenantId: raw.toLowerCase() };
}

const issuesOf = (error: z.ZodError): readonly string[] =>
  error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`);

const invalid = (error: z.ZodError): HandlerOutput =>
  json(422, { error: "invalid_flag", issues: issuesOf(error) });

/** `updatedAt` must advance past the guard it is matched on (`PostgresFeatureFlagStore.update`). */
function advancedPast(now: Date, previous: string): string {
  const prev = Date.parse(previous);
  return new Date(Math.max(now.getTime(), prev + 1)).toISOString();
}

async function recordOr503(
  ctx: FlagRoutesContext,
  event: FlagAuditEvent,
): Promise<HandlerOutput | null> {
  if (ctx.audit === null) {
    return json(503, {
      error: "audit_unavailable",
      detail: "a flag change cannot land unrecorded",
    });
  }
  try {
    await ctx.audit(event);
    return null;
  } catch {
    return json(503, {
      error: "audit_unavailable",
      detail: "a flag change cannot land unrecorded",
    });
  }
}

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";

function valueKindIssue(
  flag: Pick<FlagDefinition, "kind">,
  json: string,
  path: string,
): string | null {
  try {
    return servesKind(flag.kind, JSON.parse(json))
      ? null
      : `${path}: a ${flag.kind} flag cannot carry this value`;
  } catch {
    return `${path}: not valid JSON`;
  }
}

/** The value checks the contract does not make: every stored value must be servable by the kind. */
function flagValueIssues(flag: FlagDefinition): readonly string[] {
  const issues: string[] = [];
  const d = valueKindIssue(flag, flag.defaultValueJson, "defaultValueJson");
  if (d !== null) issues.push(d);
  if (flag.killedValueJson !== null) {
    const k = valueKindIssue(flag, flag.killedValueJson, "killedValueJson");
    if (k !== null) issues.push(k);
  }
  return issues;
}

async function loadFlag(
  ctx: FlagRoutesContext,
  flagId: string,
  tenantId: string | null,
): Promise<{ readonly flag: FlagDefinition } | { readonly denial: HandlerOutput }> {
  if (!FLAG_ID_RE.test(flagId))
    return { denial: json(400, { error: "invalid_request", detail: "invalid flag id" }) };
  try {
    const flag = await ctx.source.flags.load(flagId, tenantId);
    if (flag === null || flag.tenantId !== tenantId) {
      return { denial: json(404, { error: "flag_not_found" }) };
    }
    return { flag };
  } catch (err) {
    if (err instanceof FlagRowUnreadableError) {
      return { denial: json(500, { error: "flag_unreadable", detail: err.detail }) };
    }
    return { denial: unavailable("the flag could not be read") };
  }
}

const CreateBodySchema = z
  .object({
    tenantId: z.string().regex(UUID_RE).nullable(),
    key: z.string(),
    kind: z.string(),
    label: z.string(),
    description: z.string(),
    defaultValueJson: z.string(),
    killedValueJson: z.string().nullable().optional(),
    variants: z.array(z.unknown()).optional(),
    environments: z.array(z.string()),
    riskLevel: z.string(),
    ownerTeam: z.string(),
    tags: z.array(z.string()).optional(),
    relatedDeploymentId: z.string().nullable().optional(),
    relatedIncidentId: z.string().nullable().optional(),
    requiresFourEyesToToggle: z.boolean().optional(),
    requiresIncidentToKill: z.boolean().optional(),
    expiresAt: z.string().nullable().optional(),
  })
  .strict();

function buildCreateHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const body = CreateBodySchema.safeParse(input.parsedBody ?? {});
    if (!body.success) return invalid(body.error);
    const now = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    const b = body.data;
    // Created as a draft, always: enablement is its own recorded act (the status route), so the
    // audit trail separates "this flag exists" from "this flag serves".
    const candidate = FlagDefinitionSchema.safeParse({
      id: (ctx.newId ?? defaultNewId)("ff"),
      tenantId: b.tenantId === null ? null : b.tenantId.toLowerCase(),
      key: b.key,
      kind: b.kind,
      label: b.label,
      description: b.description,
      status: "draft",
      defaultValueJson: b.defaultValueJson,
      killedValueJson: b.killedValueJson ?? null,
      variants: b.variants ?? [],
      environments: b.environments,
      riskLevel: b.riskLevel,
      ownerUserId: who.actor.userId,
      ownerTeam: b.ownerTeam,
      tags: b.tags ?? [],
      relatedDeploymentId: b.relatedDeploymentId ?? null,
      relatedIncidentId: b.relatedIncidentId ?? null,
      targetingRuleIds: [],
      requiresFourEyesToToggle: b.requiresFourEyesToToggle ?? false,
      requiresIncidentToKill: b.requiresIncidentToKill ?? false,
      expiresAt: b.expiresAt ?? null,
      createdAt: now,
      createdBy: who.actor.userId,
      updatedAt: now,
      archivedAt: null,
      archivedBy: null,
      archivedReason: null,
    });
    if (!candidate.success) return invalid(candidate.error);
    const flag = candidate.data;
    const valueIssues = flagValueIssues(flag);
    if (valueIssues.length > 0) return json(422, { error: "invalid_flag", issues: valueIssues });
    const refused = await recordOr503(ctx, {
      operation: "platform.feature_flag_created",
      tenantId: flag.tenantId,
      entity: "FeatureFlag",
      entityId: flag.id,
      principalId: who.actor.userId,
      roles: who.actor.roles,
      after: {
        key: flag.key,
        kind: flag.kind,
        status: flag.status,
        environments: flag.environments,
      },
      at: now,
    });
    if (refused !== null) return refused;
    try {
      await ctx.source.flags.insert(flag);
    } catch (err) {
      if (isUniqueViolation(err)) {
        return json(409, {
          error: "flag_key_taken",
          detail: "a flag with this key exists; platform and tenant flags share one key space",
        });
      }
      return unavailable("the flag could not be written");
    }
    return json(201, { flag });
  };
}

const UpdateBodySchema = z
  .object({
    expectedUpdatedAt: z.string(),
    label: z.string().optional(),
    description: z.string().optional(),
    defaultValueJson: z.string().optional(),
    killedValueJson: z.string().nullable().optional(),
    variants: z.array(z.unknown()).optional(),
    environments: z.array(z.string()).optional(),
    riskLevel: z.string().optional(),
    ownerTeam: z.string().optional(),
    tags: z.array(z.string()).optional(),
    relatedDeploymentId: z.string().nullable().optional(),
    relatedIncidentId: z.string().nullable().optional(),
    requiresFourEyesToToggle: z.boolean().optional(),
    requiresIncidentToKill: z.boolean().optional(),
    expiresAt: z.string().nullable().optional(),
  })
  .strict();

async function guardedFlagWrite(write: () => Promise<void>): Promise<HandlerOutput | null> {
  try {
    await write();
    return null;
  } catch (err) {
    if (err instanceof FeatureFlagConflictError) {
      return json(409, { error: "flag_conflict", reason: err.reason, detail: err.message });
    }
    return unavailable("the flag could not be written");
  }
}

function buildUpdateHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const scope = scopeOf(input.request.query);
    if (!scope.ok) return scope.denial;
    const body = UpdateBodySchema.safeParse(input.parsedBody ?? {});
    if (!body.success) return invalid(body.error);
    const loaded = await loadFlag(ctx, input.params["flagId"] ?? "", scope.tenantId);
    if ("denial" in loaded) return loaded.denial;
    const current = loaded.flag;
    if (current.status === "archived") {
      return json(409, { error: "flag_archived", detail: "an archived flag is not edited" });
    }
    const { expectedUpdatedAt, ...changes } = body.data;
    if (current.requiresFourEyesToToggle && changes.requiresFourEyesToToggle === false) {
      return json(409, {
        error: "four_eyes_ratchet",
        detail:
          "requiresFourEyesToToggle cannot be turned off: the declaration exists to need two people",
      });
    }
    const now = (ctx.clock ?? ((): Date => new Date()))();
    const candidate = FlagDefinitionSchema.safeParse({
      ...current,
      ...changes,
      updatedAt: advancedPast(now, expectedUpdatedAt),
    });
    if (!candidate.success) return invalid(candidate.error);
    const flag = candidate.data;
    const valueIssues = flagValueIssues(flag);
    if (valueIssues.length > 0) return json(422, { error: "invalid_flag", issues: valueIssues });
    // A variant an attached rule serves cannot be removed out from under it: the evaluator would
    // answer `variant_unknown` for every principal that rule matches.
    const removed = current.variants
      .map((v) => v.key)
      .filter((k) => !flag.variants.some((v) => v.key === k));
    if (removed.length > 0 && current.targetingRuleIds.length > 0) {
      let rules: readonly TargetingRule[];
      try {
        rules = (await ctx.source.rules.surveyFor(current, scope.tenantId)).rules;
      } catch {
        return unavailable("the flag's targeting could not be read");
      }
      const serving = rules.filter(
        (r) => r.servedVariantKey !== null && removed.includes(r.servedVariantKey),
      );
      if (serving.length > 0) {
        return json(422, {
          error: "invalid_flag",
          issues: serving.map(
            (r) => `variants: rule ${r.id} serves ${String(r.servedVariantKey)}; detach it first`,
          ),
        });
      }
    }
    const refused = await recordOr503(ctx, {
      operation: "platform.feature_flag_updated",
      tenantId: flag.tenantId,
      entity: "FeatureFlag",
      entityId: flag.id,
      principalId: who.actor.userId,
      roles: who.actor.roles,
      after: { changed: Object.keys(changes).sort() },
      at: flag.updatedAt,
    });
    if (refused !== null) return refused;
    const failed = await guardedFlagWrite(() => ctx.source.flags.update(flag, expectedUpdatedAt));
    return failed ?? json(200, { flag });
  };
}

const STATUS_TARGETS = ["active", "paused", "archived"] as const satisfies readonly FlagStatus[];

const StatusBodySchema = z
  .object({
    status: z.enum(STATUS_TARGETS),
    reason: z.string().min(1).max(500),
    expectedUpdatedAt: z.string(),
  })
  .strict();

function buildStatusHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const scope = scopeOf(input.request.query);
    if (!scope.ok) return scope.denial;
    const body = StatusBodySchema.safeParse(input.parsedBody ?? {});
    if (!body.success) return invalid(body.error);
    const loaded = await loadFlag(ctx, input.params["flagId"] ?? "", scope.tenantId);
    if ("denial" in loaded) return loaded.denial;
    const current = loaded.flag;
    const to = body.data.status;
    if (!canTransitionFlag(current.status, to)) {
      return json(409, {
        error: "transition_not_allowed",
        detail: `a ${current.status} flag cannot become ${to}`,
        allowed: FLAG_STATUSES.filter((s) => canTransitionFlag(current.status, s)),
      });
    }
    if (current.requiresFourEyesToToggle && current.status !== "draft") {
      return json(409, {
        error: "four_eyes_required",
        detail:
          "this flag declares requiresFourEyesToToggle, and this surface has no second-person step " +
          "for a status change; withhold it with a kill switch, which a second person triggers",
      });
    }
    const now = (ctx.clock ?? ((): Date => new Date()))();
    const at = advancedPast(now, body.data.expectedUpdatedAt);
    const candidate = FlagDefinitionSchema.safeParse({
      ...current,
      status: to,
      updatedAt: at,
      ...(to === "archived"
        ? { archivedAt: at, archivedBy: who.actor.userId, archivedReason: body.data.reason }
        : {}),
    });
    if (!candidate.success) return invalid(candidate.error);
    const refused = await recordOr503(ctx, {
      operation: "platform.feature_flag_status_changed",
      tenantId: current.tenantId,
      entity: "FeatureFlag",
      entityId: current.id,
      principalId: who.actor.userId,
      roles: who.actor.roles,
      after: { from: current.status, to, reason: body.data.reason },
      at,
    });
    if (refused !== null) return refused;
    const failed = await guardedFlagWrite(() =>
      ctx.source.flags.transition(candidate.data, body.data.expectedUpdatedAt),
    );
    return failed ?? json(200, { flag: candidate.data });
  };
}

const RuleBodySchema = z
  .object({
    expectedUpdatedAt: z.string(),
    priority: z.number().int(),
    label: z.string(),
    condition: z.unknown(),
    servedVariantKey: z.string().nullable().optional(),
    servedValueJson: z.string().nullable().optional(),
    isExclusion: z.boolean().optional(),
    description: z.string().optional(),
  })
  .strict();

function buildAddRuleHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const scope = scopeOf(input.request.query);
    if (!scope.ok) return scope.denial;
    const body = RuleBodySchema.safeParse(input.parsedBody ?? {});
    if (!body.success) return invalid(body.error);
    const loaded = await loadFlag(ctx, input.params["flagId"] ?? "", scope.tenantId);
    if ("denial" in loaded) return loaded.denial;
    const flag = loaded.flag;
    if (flag.status === "archived") {
      return json(409, { error: "flag_archived", detail: "an archived flag takes no rules" });
    }
    const condition = TargetingRuleConditionSchema.safeParse(body.data.condition);
    if (!condition.success) return invalid(condition.error);
    // Refused at authoring rather than stored inert: an inclusion this deployment cannot evaluate
    // never matches, and an exclusion it cannot evaluate makes the flag answer an error for everyone.
    if (!isConditionEvaluable(condition.data)) {
      return json(422, {
        error: "condition_unevaluable",
        detail: `a ${condition.data.kind} condition cannot be evaluated by this deployment (no segment source, no predicate evaluator)`,
      });
    }
    const now = (ctx.clock ?? ((): Date => new Date()))();
    const rule = TargetingRuleSchema.safeParse({
      id: (ctx.newId ?? defaultNewId)("ftr"),
      tenantId: flag.tenantId,
      flagId: flag.id,
      priority: body.data.priority,
      label: body.data.label,
      condition: condition.data,
      servedVariantKey: body.data.servedVariantKey ?? null,
      servedValueJson: body.data.servedValueJson ?? null,
      isExclusion: body.data.isExclusion ?? false,
      ...(body.data.description !== undefined ? { description: body.data.description } : {}),
      createdAt: now.toISOString(),
      createdBy: who.actor.userId,
    });
    if (!rule.success) return invalid(rule.error);
    const r: TargetingRule = rule.data;
    if (r.servedVariantKey !== null && !flag.variants.some((v) => v.key === r.servedVariantKey)) {
      return json(422, {
        error: "invalid_flag",
        issues: [`servedVariantKey: the flag declares no variant ${r.servedVariantKey}`],
      });
    }
    if (r.servedValueJson !== null) {
      const issue = valueKindIssue(flag, r.servedValueJson, "servedValueJson");
      if (issue !== null) return json(422, { error: "invalid_flag", issues: [issue] });
    }
    const updated = FlagDefinitionSchema.safeParse({
      ...flag,
      targetingRuleIds: [...flag.targetingRuleIds, r.id],
      updatedAt: advancedPast(now, body.data.expectedUpdatedAt),
    });
    if (!updated.success) return invalid(updated.error);
    const refused = await recordOr503(ctx, {
      operation: "platform.feature_flag_rule_added",
      tenantId: flag.tenantId,
      entity: "FeatureFlag",
      entityId: flag.id,
      principalId: who.actor.userId,
      roles: who.actor.roles,
      after: {
        ruleId: r.id,
        priority: r.priority,
        conditionKind: r.condition.kind,
        isExclusion: r.isExclusion,
      },
      at: now.toISOString(),
    });
    if (refused !== null) return refused;
    // The rule row first, then the flag's list: between the two writes the row is *unreferenced*,
    // which `loadFor` carries as a finding and evaluates past. The other order would leave the list
    // naming a row that does not exist — `rule_missing`, which refuses the flag for everyone.
    try {
      await ctx.source.rules.insert(r);
    } catch {
      return unavailable("the targeting rule could not be written");
    }
    const failed = await guardedFlagWrite(() =>
      ctx.source.flags.update(updated.data, body.data.expectedUpdatedAt),
    );
    if (failed !== null) return failed;
    return json(201, { rule: r, flag: updated.data });
  };
}

const DetachBodySchema = z
  .object({ expectedUpdatedAt: z.string(), reason: z.string().min(1).max(500) })
  .strict();

function buildDetachRuleHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const scope = scopeOf(input.request.query);
    if (!scope.ok) return scope.denial;
    const body = DetachBodySchema.safeParse(input.parsedBody ?? {});
    if (!body.success) return invalid(body.error);
    const ruleId = input.params["ruleId"] ?? "";
    if (!RULE_ID_RE.test(ruleId))
      return json(400, { error: "invalid_request", detail: "invalid rule id" });
    const loaded = await loadFlag(ctx, input.params["flagId"] ?? "", scope.tenantId);
    if ("denial" in loaded) return loaded.denial;
    const flag = loaded.flag;
    if (!flag.targetingRuleIds.includes(ruleId)) {
      return json(404, { error: "rule_not_attached" });
    }
    const now = (ctx.clock ?? ((): Date => new Date()))();
    // The rule row stays: the table is insert-only by policy, so detaching is a rewrite of the list
    // and every rule version an auditor might want is still there (`PostgresTargetingRuleStore`).
    const updated = FlagDefinitionSchema.parse({
      ...flag,
      targetingRuleIds: flag.targetingRuleIds.filter((id) => id !== ruleId),
      updatedAt: advancedPast(now, body.data.expectedUpdatedAt),
    });
    const refused = await recordOr503(ctx, {
      operation: "platform.feature_flag_rule_detached",
      tenantId: flag.tenantId,
      entity: "FeatureFlag",
      entityId: flag.id,
      principalId: who.actor.userId,
      roles: who.actor.roles,
      after: { ruleId, reason: body.data.reason },
      at: updated.updatedAt,
    });
    if (refused !== null) return refused;
    const failed = await guardedFlagWrite(() =>
      ctx.source.flags.update(updated, body.data.expectedUpdatedAt),
    );
    return failed ?? json(200, { flag: updated });
  };
}

/** The trigger kinds an operator may arm. `automated_metric_breach` is the SLO loop's alone. */
export const OPERATOR_TRIGGER_KINDS = KILL_SWITCH_TRIGGER_KINDS.filter(
  (k) => k !== "automated_metric_breach",
);

const ArmBodySchema = z
  .object({
    triggerKind: z.enum(OPERATOR_TRIGGER_KINDS as [string, ...string[]]),
    justification: z.string(),
    overriddenValueJson: z.string().optional(),
    relatedIncidentId: z.string().max(120).nullable().optional(),
    expiresAt: z.string().nullable().optional(),
    /** Narrows a platform flag's switch to one tenant; a tenant flag's switch is always its own. */
    scopeTenantId: z.string().regex(UUID_RE).nullable().optional(),
  })
  .strict();

function killSwitchSummary(k: KillSwitch): Record<string, unknown> {
  return {
    killSwitchId: k.id,
    flagId: k.flagId,
    status: k.status,
    triggerKind: k.triggerKind,
    relatedIncidentId: k.relatedIncidentId,
  };
}

function buildArmHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const scope = scopeOf(input.request.query);
    if (!scope.ok) return scope.denial;
    const body = ArmBodySchema.safeParse(input.parsedBody ?? {});
    if (!body.success) return invalid(body.error);
    const loaded = await loadFlag(ctx, input.params["flagId"] ?? "", scope.tenantId);
    if ("denial" in loaded) return loaded.denial;
    const flag = loaded.flag;
    const b = body.data;
    const switchTenant =
      flag.tenantId !== null
        ? flag.tenantId
        : b.scopeTenantId === undefined || b.scopeTenantId === null
          ? null
          : b.scopeTenantId.toLowerCase();
    if (
      flag.tenantId !== null &&
      b.scopeTenantId !== undefined &&
      b.scopeTenantId !== null &&
      b.scopeTenantId.toLowerCase() !== flag.tenantId
    ) {
      return json(422, {
        error: "invalid_kill_switch",
        issues: ["scopeTenantId: a tenant flag's switch is that tenant's"],
      });
    }
    const valueJson = b.overriddenValueJson ?? flag.killedValueJson;
    if (valueJson === null) {
      return json(422, {
        error: "invalid_kill_switch",
        issues: [
          "overriddenValueJson: the flag declares no killedValueJson, so name the value to serve",
        ],
      });
    }
    if (flag.requiresIncidentToKill && (b.relatedIncidentId ?? null) === null) {
      return json(422, {
        error: "invalid_kill_switch",
        issues: ["relatedIncidentId: this flag requires an incident to kill"],
      });
    }
    const triggerKind = b.triggerKind as KillSwitch["triggerKind"];
    const twoPeople = requiresFourEyes(triggerKind) || flag.requiresFourEyesToToggle;
    const now = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    const candidate = KillSwitchSchema.safeParse({
      id: (ctx.newId ?? defaultNewId)("fks"),
      tenantId: switchTenant,
      flagId: flag.id,
      status: twoPeople ? "armed" : "triggered_active",
      triggerKind,
      justification: b.justification,
      armedAt: now,
      armedByUserId: who.actor.userId,
      triggeredAt: twoPeople ? null : now,
      triggeredByUserId: twoPeople ? null : who.actor.userId,
      coTriggeredByUserId: null,
      coTriggeredAt: null,
      expiresAt: b.expiresAt ?? null,
      releasedAt: null,
      releasedByUserId: null,
      releasedReason: null,
      expiredAt: null,
      relatedIncidentId: b.relatedIncidentId ?? null,
      overriddenValueJson: valueJson,
    });
    if (!candidate.success) {
      return json(422, { error: "invalid_kill_switch", issues: issuesOf(candidate.error) });
    }
    const k = candidate.data;
    const refused = await recordOr503(ctx, {
      operation: twoPeople ? "platform.kill_switch_armed" : "platform.kill_switch_triggered",
      tenantId: k.tenantId,
      entity: "KillSwitch",
      entityId: k.id,
      principalId: who.actor.userId,
      roles: who.actor.roles,
      after: { ...killSwitchSummary(k), justification: k.justification },
      at: now,
    });
    if (refused !== null) return refused;
    try {
      await ctx.source.killSwitches.record(k);
    } catch {
      return unavailable("the kill switch could not be written");
    }
    return json(201, {
      killSwitch: k,
      ...(twoPeople
        ? {
            pending:
              "armed — a second person must trigger it at /v1/platform/kill-switches/{id}/trigger",
          }
        : {}),
    });
  };
}

async function loadKillSwitch(
  ctx: FlagRoutesContext,
  killSwitchId: string,
  tenantId: string | null,
): Promise<{ readonly killSwitch: KillSwitch } | { readonly denial: HandlerOutput }> {
  if (!KILL_SWITCH_ID_RE.test(killSwitchId)) {
    return { denial: json(400, { error: "invalid_request", detail: "invalid kill switch id" }) };
  }
  try {
    const k = await ctx.source.killSwitches.load(killSwitchId, tenantId);
    if (k === null || k.tenantId !== tenantId)
      return { denial: json(404, { error: "kill_switch_not_found" }) };
    return { killSwitch: k };
  } catch {
    return { denial: unavailable("the kill switch could not be read") };
  }
}

function buildTriggerHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const scope = scopeOf(input.request.query);
    if (!scope.ok) return scope.denial;
    const loaded = await loadKillSwitch(ctx, input.params["killSwitchId"] ?? "", scope.tenantId);
    if ("denial" in loaded) return loaded.denial;
    const armed = loaded.killSwitch;
    if (armed.status !== "armed") {
      return json(409, { error: "kill_switch_not_armed", detail: `the switch is ${armed.status}` });
    }
    if (armed.armedByUserId === who.actor.userId) {
      return json(403, {
        error: "four_eyes_same_principal",
        detail: "the person who armed a switch cannot also be its co-trigger",
      });
    }
    const now = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    const candidate = KillSwitchSchema.safeParse({
      ...armed,
      status: "triggered_active",
      triggeredAt: now,
      triggeredByUserId: armed.armedByUserId,
      coTriggeredByUserId: who.actor.userId,
      coTriggeredAt: now,
    });
    if (!candidate.success) {
      return json(422, { error: "invalid_kill_switch", issues: issuesOf(candidate.error) });
    }
    const refused = await recordOr503(ctx, {
      operation: "platform.kill_switch_triggered",
      tenantId: armed.tenantId,
      entity: "KillSwitch",
      entityId: armed.id,
      principalId: who.actor.userId,
      roles: who.actor.roles,
      after: { ...killSwitchSummary(candidate.data), coTriggeredBy: who.actor.userId },
      at: now,
    });
    if (refused !== null) return refused;
    try {
      await ctx.source.killSwitches.trigger(candidate.data);
    } catch (err) {
      if (err instanceof KillSwitchNotFoundError) {
        return json(409, { error: "kill_switch_not_armed", reason: err.reason });
      }
      return unavailable("the kill switch could not be written");
    }
    return json(200, { killSwitch: candidate.data });
  };
}

const ReleaseBodySchema = z.object({ reason: z.string().min(1).max(500) }).strict();

function buildReleaseHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const scope = scopeOf(input.request.query);
    if (!scope.ok) return scope.denial;
    const body = ReleaseBodySchema.safeParse(input.parsedBody ?? {});
    if (!body.success) return invalid(body.error);
    const loaded = await loadKillSwitch(ctx, input.params["killSwitchId"] ?? "", scope.tenantId);
    if ("denial" in loaded) return loaded.denial;
    const current = loaded.killSwitch;
    if (current.status !== "triggered_active") {
      return json(409, {
        error: "kill_switch_not_active",
        detail: `the switch is ${current.status}`,
      });
    }
    const now = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    const refused = await recordOr503(ctx, {
      operation: "platform.kill_switch_released",
      tenantId: current.tenantId,
      entity: "KillSwitch",
      entityId: current.id,
      principalId: who.actor.userId,
      roles: who.actor.roles,
      after: { ...killSwitchSummary(current), status: "released", reason: body.data.reason },
      at: now,
    });
    if (refused !== null) return refused;
    let released: boolean;
    try {
      released = await ctx.source.killSwitches.releaseActive(current.id, scope.tenantId, {
        at: now,
        actorUserId: who.actor.userId,
        reason: body.data.reason,
      });
    } catch {
      return unavailable("the kill switch could not be written");
    }
    if (!released) {
      return json(409, {
        error: "kill_switch_not_active",
        detail: "released or expired by somebody else first",
      });
    }
    return json(200, { killSwitchId: current.id, status: "released" });
  };
}

function buildListHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const scope = scopeOf(input.request.query);
    if (!scope.ok) return scope.denial;
    try {
      const read = await ctx.source.flags.listForEnvironment(ctx.environment, 100, scope.tenantId);
      return json(200, {
        environment: ctx.environment,
        flags: read.records,
        // A row the contract refuses is named, never dropped: a short list must not read as complete.
        unreadable: read.unreadable,
      });
    } catch {
      return unavailable("the flags could not be read");
    }
  };
}

function buildReadHandler(ctx: FlagRoutesContext): Handler {
  return async (input) => {
    const who = resolveActor(ctx, input.principal);
    if (!who.ok) return who.denial;
    const scope = scopeOf(input.request.query);
    if (!scope.ok) return scope.denial;
    const loaded = await loadFlag(ctx, input.params["flagId"] ?? "", scope.tenantId);
    if ("denial" in loaded) return loaded.denial;
    try {
      const targeting = await ctx.source.rules.surveyFor(loaded.flag, scope.tenantId);
      const switches = await ctx.source.killSwitches.listActiveForFlag(
        loaded.flag.id,
        100,
        scope.tenantId,
      );
      return json(200, {
        flag: loaded.flag,
        rules: targeting.rules,
        findings: targeting.findings,
        activeKillSwitches: switches.records,
        unreadableKillSwitches: switches.unreadable,
      });
    } catch {
      return unavailable("the flag's targeting or switches could not be read");
    }
  };
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: null },
  );
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    // Every write is guarded by `updatedAt`, a status predicate or the key's uniqueness, so a retried
    // request restates the first one or answers 409; none needs a replay record.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

/**
 * The flag routes. Evaluation is mounted whenever this is called; authoring only under a grant.
 *
 * Refuses an authoring grant with no auditor for `buildPreferenceRoutes`' reason: every authoring
 * write is recorded before it lands, so a grant nothing can record is one that refuses everything —
 * loud at boot beats a 503 on first use.
 */
export function buildFlagRoutes(ctx: FlagRoutesContext): readonly ExtraGatewayRoute[] {
  if (ctx.adminRoles.size > 0 && ctx.audit === null) {
    throw new Error(
      "flag admin roles are configured but no audit is wired; a flag change must be recordable",
    );
  }
  const routes: ExtraGatewayRoute[] = [
    {
      route: route("meta.flags.evaluate", "POST", ["v1", "meta", "flags", "evaluate"]),
      handler: buildEvaluateHandler(ctx),
    },
  ];
  if (ctx.adminRoles.size === 0) return routes;
  const flag = { param: "flagId" } as const;
  const ks = { param: "killSwitchId" } as const;
  routes.push(
    {
      route: route("platform.flags.list", "GET", ["v1", "platform", "flags"]),
      handler: buildListHandler(ctx),
    },
    {
      route: route("platform.flags.create", "POST", ["v1", "platform", "flags"]),
      handler: buildCreateHandler(ctx),
    },
    {
      route: route("platform.flags.read", "GET", ["v1", "platform", "flags", flag]),
      handler: buildReadHandler(ctx),
    },
    {
      route: route("platform.flags.update", "PATCH", ["v1", "platform", "flags", flag]),
      handler: buildUpdateHandler(ctx),
    },
    {
      route: route("platform.flags.status", "POST", ["v1", "platform", "flags", flag, "status"]),
      handler: buildStatusHandler(ctx),
    },
    {
      route: route("platform.flags.rules.add", "POST", ["v1", "platform", "flags", flag, "rules"]),
      handler: buildAddRuleHandler(ctx),
    },
    {
      route: route("platform.flags.rules.detach", "POST", [
        "v1",
        "platform",
        "flags",
        flag,
        "rules",
        { param: "ruleId" },
        "detach",
      ]),
      handler: buildDetachRuleHandler(ctx),
    },
    {
      route: route("platform.flags.kill_switches.arm", "POST", [
        "v1",
        "platform",
        "flags",
        flag,
        "kill-switches",
      ]),
      handler: buildArmHandler(ctx),
    },
    {
      route: route("platform.kill_switches.trigger", "POST", [
        "v1",
        "platform",
        "kill-switches",
        ks,
        "trigger",
      ]),
      handler: buildTriggerHandler(ctx),
    },
    {
      route: route("platform.kill_switches.release", "POST", [
        "v1",
        "platform",
        "kill-switches",
        ks,
        "release",
      ]),
      handler: buildReleaseHandler(ctx),
    },
  );
  return routes;
}

/** The `[flags]` boot line: what is mounted, in which environment, for whom, and what is applied. */
export function formatFlagSurface(input: {
  readonly environment: FlagEnvironment;
  readonly evaluateRoles: readonly string[];
  readonly adminRoles: readonly string[];
}): string {
  const evaluate =
    input.evaluateRoles.length === 0
      ? "POST /v1/meta/flags/evaluate is mounted with NO --flag-evaluate-role, so every evaluation is refused"
      : `POST /v1/meta/flags/evaluate for ${[...input.evaluateRoles].sort().join(", ")}`;
  const admin =
    input.adminRoles.length === 0
      ? "authoring is not mounted (no --flag-admin-role)"
      : `authoring under /v1/platform/flags and /v1/platform/kill-switches for ${[...input.adminRoles].sort().join(", ")}, recorded before each write`;
  return (
    `[flags] environment ${input.environment}: ${evaluate}; ${admin}. An active kill switch — ` +
    "including one the SLO loop records — answers its killed value with reason kill_switch_active. " +
    "Evaluations are not recorded (meta.feature_flag_evaluations has no writer by design)."
  );
}
