import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  INCIDENT_CATEGORIES,
  INCIDENT_ROLES,
  INCIDENT_STATUSES,
  INCIDENT_TRANSITIONS,
  MAX_EXTERNAL_COMMUNICATION_REFERENCE_LENGTH,
  POSTMORTEM_ID_REGEX,
  PostmortemSchema,
  SEVERITIES,
  activeAssignmentFor,
  canTransitionPostmortem,
  formatIncidentId,
  requiresPostmortem,
  type IncidentRecord,
  type Postmortem,
  type PostmortemStatus,
} from "@crossengin/incident-response";
import {
  ExternalCommunicationAlreadyAttestedError,
  IllegalIncidentTransitionError,
  IncidentExecutor,
  IncidentTransitionBlockedError,
  NOTE_KINDS,
  RoleNotAssignedError,
  incidentTransitionBlockers,
} from "@crossengin/incident-response-runtime";
import {
  INCIDENT_PAGE_MAX_LIMIT,
  IncidentNotFoundError,
  IncidentRevisionConflictError,
  IncidentRowUnreadableError,
  PostmortemRevisionConflictError,
  formatPostmortemId,
  type IncidentPagePosition,
  type PersistentIncidentEngine,
  type PostgresIncidentStore,
  type PostgresPostmortemStore,
  type PreparedIncidentWrite,
  type StoredIncident,
  type StoredPostmortem,
} from "@crossengin/incident-response-runtime-pg";
import { unreadableDetail, type UnreadableRow } from "@crossengin/kernel-pg";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { ZodError, z } from "zod";

/**
 * The incident lifecycle over HTTP (ADR-0486), which until now no deployment had at all: an
 * auto-declared incident could be cancelled by the signal that declared it and by nothing else, so a
 * sev1 or sev2 that was triaged by hand could never be closed (ADR-0336, ADR-0416).
 *
 * Platform routes under one grant (`--incident-role`), because `meta.incidents` is platform-wide — an
 * incident may name many tenants or none, so there is no tenant to confine it by and no tenant
 * policy behind the role check. The executor decides every lifecycle question: a refused transition
 * is answered with the blockers `incidentTransitionBlockers` derives from the contract itself, never
 * with a second list of the rules here.
 *
 * Every write follows ADR-0313's order — the contract accepts the change, the act is **recorded**, and
 * only then is it written — so an unrecordable act is a 503 and nothing moves. The record is
 * platform-scope (`tenantId: null`, ADR-0331). Writes need a credential that **names a person**:
 * every timeline entry carries an actor, and the shared api-key placeholder recorded there would be a
 * claim about somebody who does not exist (ADR-0477's rule for the deletion routes).
 */

export const INCIDENT_DECLARED_OPERATION = "platform.incident_declared";
export const INCIDENT_ROLE_ASSIGNED_OPERATION = "platform.incident_role_assigned";
export const INCIDENT_ROLE_HANDED_OFF_OPERATION = "platform.incident_role_handed_off";
export const INCIDENT_SEVERITY_CHANGED_OPERATION = "platform.incident_severity_changed";
export const INCIDENT_TRANSITIONED_OPERATION = "platform.incident_transitioned";
export const INCIDENT_NOTED_OPERATION = "platform.incident_noted";
export const INCIDENT_COMMUNICATION_ATTESTED_OPERATION =
  "platform.incident_external_communication_attested";
export const INCIDENT_POSTMORTEM_ATTACHED_OPERATION = "platform.incident_postmortem_attached";
export const POSTMORTEM_DRAFTED_OPERATION = "platform.postmortem_drafted";
export const POSTMORTEM_EDITED_OPERATION = "platform.postmortem_edited";
export const POSTMORTEM_REVIEWED_OPERATION = "platform.postmortem_reviewed";
export const POSTMORTEM_TRANSITIONED_OPERATION = "platform.postmortem_transitioned";
/**
 * The second row when an act that was recorded is then refused by the write — a revision another
 * writer overtook. One operation with the attempt in its payload, `REGISTRY_REFUSED_OPERATION`'s
 * shape, so a reader counting the pair gets the refusal rate directly. Best effort: nothing changed.
 */
export const INCIDENT_REFUSED_OPERATION = "platform.incident_refused";

/**
 * The operation ids these routes register. Exported because the boot survey reads the **live
 * registry** for them (`incident-lifecycle-survey.ts`) rather than the flag, so the line describes
 * what is mounted; the transition route is the one that moves a status.
 */
export const INCIDENT_ROUTE_OPERATIONS = {
  list: "platform.incidents.list",
  declare: "platform.incidents.declare",
  get: "platform.incidents.get",
  assignRole: "platform.incidents.roles.assign",
  changeSeverity: "platform.incidents.severity.change",
  transition: "platform.incidents.transition",
  note: "platform.incidents.notes.add",
  attestCommunication: "platform.incidents.external_communication.attest",
  attachPostmortem: "platform.incidents.postmortem.attach",
  draftPostmortem: "platform.incidents.postmortems.draft",
  editPostmortem: "platform.incidents.postmortems.edit",
  reviewPostmortem: "platform.incidents.postmortems.review",
  transitionPostmortem: "platform.incidents.postmortems.transition",
} as const;

export interface IncidentAuditEvent {
  readonly operation: string;
  /** The incident the act is about; null for a declaration whose id the store has not minted yet. */
  readonly incidentId: string | null;
  readonly postmortemId: string | null;
  readonly principalId: string | null;
  readonly roles: readonly string[];
  readonly detail: Readonly<Record<string, unknown>>;
  readonly at: string;
}

export type IncidentAuditor = (event: IncidentAuditEvent) => Promise<void>;

export interface IncidentRoutesContext {
  readonly engine: PersistentIncidentEngine;
  /** The list read, which pages and filters where the engine's `listOpen` cannot. */
  readonly store: PostgresIncidentStore;
  readonly postmortems: PostgresPostmortemStore;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** `--incident-role`. Fail-closed: empty ⇒ nobody, and `buildIncidentRoutes` refuses it. */
  readonly roles: ReadonlySet<string>;
  /** Required: every write here is recorded before it lands, and refused when it cannot be. */
  readonly audit: IncidentAuditor;
  readonly clock?: () => Date;
}

type Ev = Omit<IncidentAuditEvent, "at">;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function nowIso(ctx: IncidentRoutesContext): string {
  return (ctx.clock ?? ((): Date => new Date()))().toISOString();
}

function rolesOf(ctx: IncidentRoutesContext, principal: ResolvedPrincipal | null): string[] {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

function guard(
  ctx: IncidentRoutesContext,
  principal: ResolvedPrincipal | null,
): HandlerOutput | null {
  if (principal === null) return json(401, { error: "authentication_required" });
  if (!rolesOf(ctx, principal).some((r) => ctx.roles.has(r))) {
    return json(403, { error: "forbidden", detail: "insufficient role" });
  }
  return null;
}

type Actor =
  | { readonly ok: true; readonly userId: string }
  | { readonly ok: false; readonly out: HandlerOutput };

/** The person a write is attributed to — the credential, and never a field of the body. */
function actorOf(ctx: IncidentRoutesContext, principal: ResolvedPrincipal | null): Actor {
  const denial = guard(ctx, principal);
  if (denial !== null) return { ok: false, out: denial };
  const userId = principalUserId(principal);
  if (userId === null) {
    return {
      ok: false,
      out: json(403, {
        error: "principal_names_no_person",
        detail:
          "an incident write is attributed to the person who made it, and this credential names nobody;" +
          " sign in as a user, or use an api-key spec that names its principal",
      }),
    };
  }
  return { ok: true, userId };
}

async function record(ctx: IncidentRoutesContext, event: Ev): Promise<HandlerOutput | null> {
  try {
    await ctx.audit({ ...event, at: nowIso(ctx) });
    return null;
  } catch {
    return json(503, {
      error: "audit_unavailable",
      detail: "an incident change cannot be made while it cannot be recorded",
    });
  }
}

async function recordRefusal(
  ctx: IncidentRoutesContext,
  attempted: Ev,
  refusal: string,
  output: HandlerOutput,
): Promise<HandlerOutput> {
  try {
    await ctx.audit({
      ...attempted,
      operation: INCIDENT_REFUSED_OPERATION,
      detail: { ...attempted.detail, attempted: attempted.operation, refusal },
      at: nowIso(ctx),
    });
  } catch {
    /* nothing was changed; a lost refusal row must not become a 503 */
  }
  return output;
}

/** Issue paths and messages, never the received values (a value can be a reference or a name). */
function issuesOf(err: ZodError): readonly { readonly path: string; readonly message: string }[] {
  return err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

function invalid(err: ZodError): HandlerOutput {
  return json(400, { error: "invalid_request", detail: issuesOf(err) });
}

/**
 * The refusals the executor, the contract and the store can raise before or during a write, mapped
 * to one answer each. Anything else is not a refusal — it propagates to the gateway's 500.
 */
function refusalOf(err: unknown): HandlerOutput | null {
  if (err instanceof IncidentNotFoundError) {
    return json(404, { error: "incident_not_found", detail: err.incidentId });
  }
  if (err instanceof IncidentRowUnreadableError) {
    return unreadableIncident(err.incidentId, err.detail);
  }
  if (
    err instanceof IncidentRevisionConflictError ||
    err instanceof PostmortemRevisionConflictError
  ) {
    return json(409, {
      error: "revision_conflict",
      detail: `${err.message}; reload it and try again`,
      expectedRevision: err.expectedRevision,
    });
  }
  if (err instanceof IllegalIncidentTransitionError) {
    return json(409, {
      error: "illegal_transition",
      detail: err.message,
      from: err.from,
      to: err.to,
      allowed: INCIDENT_TRANSITIONS[err.from],
    });
  }
  if (err instanceof IncidentTransitionBlockedError) {
    return json(422, {
      error: "transition_blocked",
      detail: `'${err.from}' -> '${err.to}' is refused until each blocker is cleared`,
      blockers: err.blockers,
    });
  }
  if (err instanceof RoleNotAssignedError) {
    return json(409, { error: "role_not_assigned", detail: err.message });
  }
  if (err instanceof ExternalCommunicationAlreadyAttestedError) {
    return json(409, {
      error: "already_attested",
      detail:
        `${err.message}; a later update to customers is a comms_sent note, and the first attestation` +
        " is kept because it says who made the claim",
    });
  }
  if (err instanceof ZodError) {
    return json(422, { error: "contract_refused", detail: issuesOf(err) });
  }
  return null;
}

const RevisionSchema = z.number().int().min(1);
const Text = (max: number) => z.string().trim().min(1).max(max);

/**
 * Prepare → record → commit, the order every incident write here takes. A refusal from `prepare`
 * has recorded nothing because nothing was attempted; one from `commit` follows a recorded act, so
 * it gets its refusal row.
 */
async function writeIncident(
  ctx: IncidentRoutesContext,
  incidentId: string,
  revision: number,
  mutate: (record: IncidentRecord) => IncidentRecord,
  event: (before: IncidentRecord, next: IncidentRecord) => Ev,
  gate?: (prepared: PreparedIncidentWrite) => Promise<HandlerOutput | null>,
): Promise<HandlerOutput> {
  let prepared: PreparedIncidentWrite;
  try {
    prepared = await ctx.engine.prepare(incidentId, revision, mutate);
  } catch (err) {
    const refused = refusalOf(err);
    if (refused !== null) return refused;
    throw err;
  }
  if (gate !== undefined) {
    const refused = await gate(prepared);
    if (refused !== null) return refused;
  }
  const ev = event(prepared.before, prepared.next);
  const unrecordable = await record(ctx, ev);
  if (unrecordable !== null) return unrecordable;
  try {
    const stored = await ctx.engine.commit(prepared);
    return json(200, incidentBody(stored));
  } catch (err) {
    const refused = refusalOf(err);
    if (refused !== null) return recordRefusal(ctx, ev, refusalCode(refused), refused);
    throw err;
  }
}

function refusalCode(out: HandlerOutput): string {
  if (out.kind !== "json") return "refused";
  const body = out.body as { error?: unknown };
  return typeof body.error === "string" ? body.error : "refused";
}

function incidentBody(stored: StoredIncident): Record<string, unknown> {
  return { incident: stored.record, revision: stored.revision, updatedAt: stored.updatedAt };
}

/** What each legal next status would need, from the contract — so a console names the blocker before a click. */
function transitionBlockersFor(
  record: IncidentRecord,
  at: string,
  actor: string,
): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = {};
  for (const to of INCIDENT_TRANSITIONS[record.status]) {
    out[to] = incidentTransitionBlockers(record, { to, at, actorUserId: actor });
  }
  return out;
}

/* ----------------------------------------------------------------- list */

const CURSOR_PREFIX = "i1.";

function encodeCursor(position: IncidentPagePosition): string {
  return (
    CURSOR_PREFIX +
    Buffer.from(JSON.stringify([position.declaredAt, position.incidentId])).toString("base64url")
  );
}

/**
 * A cursor this surface issued, or null. Read back through the same two checks the store's keyset
 * needs (an instant, an incident id), because a cursor a caller hand-edited into something else
 * would otherwise resume at a position nothing issued — page 1 under a 200, ADR-0365's defect.
 */
export function decodeIncidentCursor(raw: string): IncidentPagePosition | null {
  if (!raw.startsWith(CURSOR_PREFIX)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [declaredAt, incidentId] = parsed as unknown[];
  if (typeof declaredAt !== "string" || typeof incidentId !== "string") return null;
  if (!z.string().datetime({ offset: true }).safeParse(declaredAt).success) return null;
  if (!/^INC-\d{4}-\d{4,8}$/.test(incidentId)) return null;
  return { declaredAt, incidentId };
}

function firstQueryValue(value: string | readonly string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  const first = typeof value === "string" ? value : value[0];
  return first === undefined || first.length === 0 ? undefined : first;
}

const DEFAULT_PAGE = 50;

function buildListHandler(ctx: IncidentRoutesContext): Handler {
  return async (input) => {
    const denial = guard(ctx, input.principal);
    if (denial !== null) return denial;
    const query = input.request.query ?? {};
    const statusRaw = firstQueryValue(query["status"]);
    const status =
      statusRaw === undefined
        ? null
        : (INCIDENT_STATUSES.find((s) => s === statusRaw) ?? undefined);
    if (status === undefined) {
      return json(400, {
        error: "status_not_a_declared_value",
        detail: `'?status=${String(statusRaw)}' is not an incident status. Admissible: ${INCIDENT_STATUSES.join(", ")}.`,
      });
    }
    const severityRaw = firstQueryValue(query["severity"]);
    const severity =
      severityRaw === undefined ? null : (SEVERITIES.find((s) => s === severityRaw) ?? undefined);
    if (severity === undefined) {
      return json(400, {
        error: "severity_not_a_declared_value",
        detail: `'?severity=${String(severityRaw)}' is not a severity. Admissible: ${SEVERITIES.join(", ")}.`,
      });
    }
    const cursorRaw = firstQueryValue(query["cursor"]);
    const after = cursorRaw === undefined ? null : decodeIncidentCursor(cursorRaw);
    if (after === null && cursorRaw !== undefined) {
      return json(400, { error: "cursor_unreadable", detail: "not a cursor this surface issued" });
    }
    const limitRaw = firstQueryValue(query["limit"]);
    if (limitRaw !== undefined && !/^\d+$/.test(limitRaw)) {
      return json(400, {
        error: "limit_not_an_integer",
        detail: `'?limit=${limitRaw}' is not a decimal integer`,
      });
    }
    const limit = Math.min(
      INCIDENT_PAGE_MAX_LIMIT,
      Math.max(1, limitRaw === undefined ? DEFAULT_PAGE : Number.parseInt(limitRaw, 10)),
    );
    const page = await ctx.store.listPage({ status, severity, after, limit });
    return json(200, {
      data: page.records.map((r) => ({
        incident: r.record,
        revision: r.revision,
        updatedAt: r.updatedAt,
      })),
      // Beside the page and never dropped from it: a row the contract refuses is an incident somebody
      // edited into a state it forbids, which is exactly one an operator here needs to see.
      unreadable: page.unreadable.map(unreadableView),
      page: { nextCursor: page.next === null ? null : encodeCursor(page.next) },
    });
  };
}

function unreadableView(row: UnreadableRow): Record<string, unknown> {
  return { identity: row.identity, detail: row.detail };
}

/* ------------------------------------------------------------------ get */

function buildGetHandler(ctx: IncidentRoutesContext): Handler {
  return async ({ principal, params }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const id = params["id"] ?? "";
    const loaded = await loadIncident(ctx, id);
    if (isOutput(loaded)) return loaded;
    const stored = loaded;
    const unreadable: UnreadableRow[] = [];
    const postmortems = await ctx.postmortems.listForIncident(id, (row) => unreadable.push(row));
    return json(200, {
      ...incidentBody(stored),
      postmortems: postmortems.map(postmortemBody),
      unreadablePostmortems: unreadable.map(unreadableView),
      allowedTransitions: INCIDENT_TRANSITIONS[stored.record.status],
      transitionBlockers: transitionBlockersFor(
        stored.record,
        nowIso(ctx),
        principal?.principalId ?? "viewer",
      ),
      postmortemRequired: requiresPostmortem(stored.record.severity),
    });
  };
}

function postmortemBody(stored: StoredPostmortem): Record<string, unknown> {
  return { postmortem: stored.record, revision: stored.revision, updatedAt: stored.updatedAt };
}

/* -------------------------------------------------------------- declare */

const DeclareBodySchema = z
  .object({
    title: Text(200),
    severity: z.enum(SEVERITIES),
    category: z.enum(INCIDENT_CATEGORIES),
    detail: Text(5000),
    affectedTenantIds: z.array(z.string().uuid()).max(500).default([]),
    affectedRegions: z.array(Text(100)).max(50).default([]),
    securityIncident: z.boolean().default(false),
    breachDataClasses: z
      .array(z.enum(["pii", "phi", "regulated", "commercial_sensitive"]))
      .default([]),
  })
  .strict();

/**
 * A human declaration — the one writer an operator has when no escalator declared the incident for
 * them, which on the shipped stack is every incident (no compose declares one automatically).
 * `autoDeclaredFor` stays null, which is what that column says for anything a human declared.
 */
function buildDeclareHandler(ctx: IncidentRoutesContext, executor: IncidentExecutor): Handler {
  return async ({ principal, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = DeclareBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const at = nowIso(ctx);
    const input = { ...parsed.data, declaredBy: actor.userId, declaredAt: at };
    // A dry run on a placeholder id, so a declaration the contract refuses (a breach class on a
    // non-security incident, say) is a 422 that recorded nothing rather than a recorded act refused.
    try {
      executor.declare({ ...input, id: formatIncidentId(new Date(at).getUTCFullYear(), 0) });
    } catch (err) {
      const refused = refusalOf(err);
      if (refused !== null) return refused;
      throw err;
    }
    const ev: Ev = {
      operation: INCIDENT_DECLARED_OPERATION,
      incidentId: null,
      postmortemId: null,
      principalId: actor.userId,
      roles: rolesOf(ctx, principal),
      detail: { severity: input.severity, category: input.category, title: input.title },
    };
    const unrecordable = await record(ctx, ev);
    if (unrecordable !== null) return unrecordable;
    const stored = await ctx.engine.declare(input);
    return json(201, incidentBody(stored));
  };
}

/* -------------------------------------------------------- incident acts */

const AssignRoleBodySchema = z
  .object({
    revision: RevisionSchema,
    role: z.enum(INCIDENT_ROLES),
    userId: Text(200),
    reason: Text(500).optional(),
  })
  .strict();

/**
 * Assign a role, or hand it off when it already has a holder — one route, because which of the two a
 * request is depends on the record and not on the caller's choice. A handoff needs its reason, which
 * the role-assignment contract requires; asking for it only then keeps the common case short.
 */
function buildAssignRoleHandler(ctx: IncidentRoutesContext, executor: IncidentExecutor): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = AssignRoleBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const body = parsed.data;
    const id = params["id"] ?? "";
    const at = nowIso(ctx);
    let handedOff = false;
    return writeIncident(
      ctx,
      id,
      body.revision,
      (r) => {
        const active = activeAssignmentFor(r.roleAssignments, body.role);
        if (active === null) {
          return executor.assignRole(r, {
            role: body.role,
            userId: body.userId,
            actorUserId: actor.userId,
            at,
          });
        }
        if (body.reason === undefined) {
          throw new ZodError([
            {
              code: "custom",
              path: ["reason"],
              message: `role '${body.role}' is held by '${active.userId}', so this is a handoff and needs a reason`,
            },
          ]);
        }
        handedOff = true;
        return executor.handOffRole(r, {
          role: body.role,
          toUserId: body.userId,
          reason: body.reason,
          actorUserId: actor.userId,
          at,
        });
      },
      () => ({
        operation: handedOff
          ? INCIDENT_ROLE_HANDED_OFF_OPERATION
          : INCIDENT_ROLE_ASSIGNED_OPERATION,
        incidentId: id,
        postmortemId: null,
        principalId: actor.userId,
        roles: rolesOf(ctx, principal),
        detail: { role: body.role, userId: body.userId },
      }),
    );
  };
}

const ChangeSeverityBodySchema = z
  .object({ revision: RevisionSchema, severity: z.enum(SEVERITIES), reason: Text(500) })
  .strict();

function buildChangeSeverityHandler(
  ctx: IncidentRoutesContext,
  executor: IncidentExecutor,
): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = ChangeSeverityBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const body = parsed.data;
    const id = params["id"] ?? "";
    const at = nowIso(ctx);
    return writeIncident(
      ctx,
      id,
      body.revision,
      (r) =>
        executor.changeSeverity(r, {
          severity: body.severity,
          reason: body.reason,
          actorUserId: actor.userId,
          at,
        }),
      (before) => ({
        operation: INCIDENT_SEVERITY_CHANGED_OPERATION,
        incidentId: id,
        postmortemId: null,
        principalId: actor.userId,
        roles: rolesOf(ctx, principal),
        detail: { from: before.severity, to: body.severity },
      }),
    );
  };
}

const TransitionBodySchema = z
  .object({
    revision: RevisionSchema,
    to: z.enum(INCIDENT_STATUSES),
    message: Text(5000).optional(),
    rootCause: Text(5000).optional(),
    cancelledReason: Text(5000).optional(),
    customerImpactSummary: Text(5000).optional(),
  })
  .strict();

/** Statuses an attached postmortem must have reached before an incident that requires one closes. */
const POSTMORTEM_DONE: ReadonlySet<PostmortemStatus> = new Set(["published", "amended"]);

/**
 * One route for every edge, because `INCIDENT_TRANSITIONS` and the contract decide which are legal
 * and what each needs. The one rule added here is the one the contract cannot state: a postmortem the
 * close cites must exist, belong to this incident, and have been published — the contract checks the
 * id's shape, and a draft nobody reviewed is not the postmortem a sev1 is closed on.
 */
function buildTransitionHandler(ctx: IncidentRoutesContext, executor: IncidentExecutor): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = TransitionBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const body = parsed.data;
    const id = params["id"] ?? "";
    const at = nowIso(ctx);
    return writeIncident(
      ctx,
      id,
      body.revision,
      (r) =>
        executor.transition(r, {
          to: body.to,
          at,
          actorUserId: actor.userId,
          ...(body.message === undefined ? {} : { message: body.message }),
          ...(body.rootCause === undefined ? {} : { rootCause: body.rootCause }),
          ...(body.cancelledReason === undefined ? {} : { cancelledReason: body.cancelledReason }),
          ...(body.customerImpactSummary === undefined
            ? {}
            : { customerImpactSummary: body.customerImpactSummary }),
        }),
      (before) => ({
        operation: INCIDENT_TRANSITIONED_OPERATION,
        incidentId: id,
        postmortemId: null,
        principalId: actor.userId,
        roles: rolesOf(ctx, principal),
        detail: { from: before.status, to: body.to, severity: before.severity },
      }),
      async ({ next }) => {
        if (
          body.to !== "closed" ||
          !requiresPostmortem(next.severity) ||
          next.postmortemId === null
        ) {
          return null;
        }
        const pm = await ctx.postmortems.load(next.postmortemId);
        if (pm === null || pm.record.incidentId !== id || !POSTMORTEM_DONE.has(pm.record.status)) {
          return json(422, {
            error: "postmortem_unpublished",
            detail:
              `a ${next.severity} incident closes on a published postmortem; ${next.postmortemId} is ` +
              (pm === null
                ? "not stored"
                : pm.record.incidentId !== id
                  ? `about ${pm.record.incidentId}`
                  : `'${pm.record.status}'`),
          });
        }
        return null;
      },
    );
  };
}

const NoteBodySchema = z
  .object({ revision: RevisionSchema, kind: z.enum(NOTE_KINDS), message: Text(5000) })
  .strict();

function buildNoteHandler(ctx: IncidentRoutesContext, executor: IncidentExecutor): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = NoteBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const body = parsed.data;
    const id = params["id"] ?? "";
    const at = nowIso(ctx);
    return writeIncident(
      ctx,
      id,
      body.revision,
      (r) =>
        executor.note(r, { kind: body.kind, message: body.message, actorUserId: actor.userId, at }),
      () => ({
        operation: INCIDENT_NOTED_OPERATION,
        incidentId: id,
        postmortemId: null,
        principalId: actor.userId,
        roles: rolesOf(ctx, principal),
        detail: { kind: body.kind },
      }),
    );
  };
}

const AttestBodySchema = z
  .object({
    revision: RevisionSchema,
    reference: Text(MAX_EXTERNAL_COMMUNICATION_REFERENCE_LENGTH),
  })
  .strict();

/**
 * `publiclyVisible`, as an attestation (ADR-0486). The reference is what an auditor follows and the
 * attester is the credential — the body has no field for who attested, so a caller cannot attest on
 * somebody else's behalf.
 */
function buildAttestHandler(ctx: IncidentRoutesContext, executor: IncidentExecutor): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = AttestBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const body = parsed.data;
    const id = params["id"] ?? "";
    const at = nowIso(ctx);
    return writeIncident(
      ctx,
      id,
      body.revision,
      (r) =>
        executor.attestExternalCommunication(r, {
          reference: body.reference,
          actorUserId: actor.userId,
          at,
        }),
      () => ({
        operation: INCIDENT_COMMUNICATION_ATTESTED_OPERATION,
        incidentId: id,
        postmortemId: null,
        principalId: actor.userId,
        roles: rolesOf(ctx, principal),
        detail: { reference: body.reference },
      }),
    );
  };
}

const AttachBodySchema = z
  .object({ revision: RevisionSchema, postmortemId: z.string().regex(POSTMORTEM_ID_REGEX) })
  .strict();

function buildAttachHandler(ctx: IncidentRoutesContext, executor: IncidentExecutor): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = AttachBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const body = parsed.data;
    const id = params["id"] ?? "";
    // Existence is a store question the contract cannot answer: it checks the id's shape, so a
    // well-shaped id naming no stored postmortem would otherwise be attached and later closed on.
    const pm = await ctx.postmortems.load(body.postmortemId);
    if (pm === null) return json(404, { error: "postmortem_not_found", detail: body.postmortemId });
    if (pm.record.incidentId !== id) {
      return json(409, {
        error: "postmortem_of_another_incident",
        detail: `${body.postmortemId} is the postmortem of ${pm.record.incidentId}, not ${id}`,
      });
    }
    const at = nowIso(ctx);
    return writeIncident(
      ctx,
      id,
      body.revision,
      (r) =>
        executor.attachPostmortem(r, {
          postmortemId: body.postmortemId,
          actorUserId: actor.userId,
          at,
        }),
      () => ({
        operation: INCIDENT_POSTMORTEM_ATTACHED_OPERATION,
        incidentId: id,
        postmortemId: body.postmortemId,
        principalId: actor.userId,
        roles: rolesOf(ctx, principal),
        detail: { postmortemStatus: pm.record.status },
      }),
    );
  };
}

/* ----------------------------------------------------------- postmortems */

const PostmortemContentSchema = z
  .object({
    title: Text(200),
    summary: Text(5000),
    rootCause: Text(5000),
    contributingFactors: z.array(Text(1000)).max(50).default([]),
    detection: Text(5000),
    response: Text(5000),
    impact: Text(5000),
    whatWentWell: z.array(Text(1000)).max(50).default([]),
    whatWentWrong: z.array(Text(1000)).min(1).max(50),
    lessonsLearned: z.array(Text(1000)).min(1).max(50),
    actionItems: z.array(z.record(z.string(), z.unknown())).max(100).default([]),
    timelineSummary: Text(10000),
    confidentialityClass: z.enum([
      "public",
      "customer_facing",
      "internal_only",
      "security_restricted",
    ]),
    // The author attests the review culture in so many words; the contract refuses a postmortem that
    // does not, and a default would make the attestation something nobody said.
    blamelessAttested: z.literal(true),
  })
  .strict();

const EditPostmortemBodySchema = PostmortemContentSchema.extend({
  revision: RevisionSchema,
}).strict();
const PostmortemRevisionBodySchema = z.object({ revision: RevisionSchema }).strict();
const PostmortemTransitionBodySchema = z
  .object({ revision: RevisionSchema, to: z.enum(["drafting", "review", "published", "amended"]) })
  .strict();

async function loadIncident(
  ctx: IncidentRoutesContext,
  id: string,
): Promise<StoredIncident | HandlerOutput> {
  let stored: StoredIncident | null;
  try {
    stored = await ctx.engine.load(id);
  } catch (err) {
    if (err instanceof ZodError) return unreadableIncident(id, unreadableDetail(err));
    throw err;
  }
  return stored === null ? json(404, { error: "incident_not_found", detail: id }) : stored;
}

/**
 * A stored incident the contract refuses: somebody edited the row into a state the incident
 * contract forbids. A 500, because nothing the caller sends can fix it, but a NAMED one with the
 * field paths (never a value), so the console and an operator can tell it from a fault — the list
 * route reports the same row in `unreadable` beside the page, and this is the same fact for one row.
 */
function unreadableIncident(id: string, detail: string): HandlerOutput {
  return json(500, {
    error: "incident_unreadable",
    detail: `incident '${id}' is stored in a state the incident contract refuses (${detail}); it must be repaired in meta.incidents before it can be read or changed`,
  });
}

/** The postmortem the path names, refused unless it belongs to the path's incident. */
async function loadPostmortem(
  ctx: IncidentRoutesContext,
  incidentId: string,
  postmortemId: string,
): Promise<StoredPostmortem | HandlerOutput> {
  const pm = await ctx.postmortems.load(postmortemId);
  if (pm === null || pm.record.incidentId !== incidentId) {
    return json(404, { error: "postmortem_not_found", detail: `${postmortemId} of ${incidentId}` });
  }
  return pm;
}

function isOutput(v: unknown): v is HandlerOutput {
  return typeof v === "object" && v !== null && "kind" in v && "status" in v;
}

/**
 * The postmortem writes share one order with the incident ones: the contract accepts the next
 * version, the act is recorded, then the store writes it under the revision the caller read.
 */
async function writePostmortem(
  ctx: IncidentRoutesContext,
  current: StoredPostmortem,
  revision: number,
  build: () => Postmortem,
  ev: Ev,
): Promise<HandlerOutput> {
  if (current.revision !== revision) {
    return json(409, {
      error: "revision_conflict",
      detail: `postmortem '${current.record.id}' was not at revision ${String(revision)}; reload it and try again`,
      expectedRevision: revision,
    });
  }
  let next: Postmortem;
  try {
    next = build();
  } catch (err) {
    const refused = refusalOf(err);
    if (refused !== null) return refused;
    throw err;
  }
  const unrecordable = await record(ctx, ev);
  if (unrecordable !== null) return unrecordable;
  try {
    return json(200, postmortemBody(await ctx.postmortems.update(next, revision, nowIso(ctx))));
  } catch (err) {
    const refused = refusalOf(err);
    if (refused !== null) return recordRefusal(ctx, ev, refusalCode(refused), refused);
    throw err;
  }
}

/**
 * A postmortem draft for this incident, authored by the credential. The severity is copied from the
 * incident because the contract's sev1 rule (an action item is required) is about the incident it
 * describes, and a caller choosing it could dodge that rule.
 */
function buildDraftPostmortemHandler(ctx: IncidentRoutesContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = PostmortemContentSchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const id = params["id"] ?? "";
    const incident = await loadIncident(ctx, id);
    if (isOutput(incident)) return incident;
    const at = nowIso(ctx);
    const year = new Date(at).getUTCFullYear();
    const draft = (postmortemId: string): Postmortem =>
      PostmortemSchema.parse({
        ...parsed.data,
        id: postmortemId,
        incidentId: id,
        severity: incident.record.severity,
        status: "drafting",
        authorUserId: actor.userId,
        reviewers: [],
        createdAt: at,
      });
    try {
      draft(formatPostmortemId(year, 1));
    } catch (err) {
      const refused = refusalOf(err);
      if (refused !== null) return refused;
      throw err;
    }
    const unrecordable = await record(ctx, {
      operation: POSTMORTEM_DRAFTED_OPERATION,
      incidentId: id,
      postmortemId: null,
      principalId: actor.userId,
      roles: rolesOf(ctx, principal),
      detail: { severity: incident.record.severity, title: parsed.data.title },
    });
    if (unrecordable !== null) return unrecordable;
    return json(201, postmortemBody(await ctx.postmortems.insertAllocated(year, draft, at)));
  };
}

/** Content edits while drafting only: a review is of a text, and editing it under review would void it. */
function buildEditPostmortemHandler(ctx: IncidentRoutesContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = EditPostmortemBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const { revision, ...content } = parsed.data;
    const id = params["id"] ?? "";
    const pmId = params["postmortemId"] ?? "";
    const current = await loadPostmortem(ctx, id, pmId);
    if (isOutput(current)) return current;
    if (current.record.status !== "drafting") {
      return json(409, {
        error: "postmortem_not_drafting",
        detail: `${pmId} is '${current.record.status}'; move it back to drafting to edit it`,
      });
    }
    return writePostmortem(
      ctx,
      current,
      revision,
      () => PostmortemSchema.parse({ ...current.record, ...content }),
      {
        operation: POSTMORTEM_EDITED_OPERATION,
        incidentId: id,
        postmortemId: pmId,
        principalId: actor.userId,
        roles: rolesOf(ctx, principal),
        detail: {},
      },
    );
  };
}

/**
 * Adds the caller as a reviewer. The contract excludes the author from the reviewers and publishing
 * needs two, so this is the four-eyes half a postmortem carries — refused by name here for the author
 * rather than as a contract issue, because the remedy is a different person and not a different body.
 */
function buildReviewPostmortemHandler(ctx: IncidentRoutesContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = PostmortemRevisionBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const id = params["id"] ?? "";
    const pmId = params["postmortemId"] ?? "";
    const current = await loadPostmortem(ctx, id, pmId);
    if (isOutput(current)) return current;
    if (current.record.status !== "review") {
      return json(409, {
        error: "postmortem_not_in_review",
        detail: `${pmId} is '${current.record.status}'; a review is recorded only while it is in review`,
      });
    }
    if (current.record.authorUserId === actor.userId) {
      return json(403, {
        error: "author_cannot_review",
        detail: "the author of a postmortem cannot review it",
      });
    }
    if (current.record.reviewers.includes(actor.userId)) {
      return json(409, {
        error: "already_reviewed",
        detail: `${pmId} already records this reviewer`,
      });
    }
    return writePostmortem(
      ctx,
      current,
      parsed.data.revision,
      () =>
        PostmortemSchema.parse({
          ...current.record,
          reviewers: [...current.record.reviewers, actor.userId],
        }),
      {
        operation: POSTMORTEM_REVIEWED_OPERATION,
        incidentId: id,
        postmortemId: pmId,
        principalId: actor.userId,
        roles: rolesOf(ctx, principal),
        detail: { reviewers: current.record.reviewers.length + 1 },
      },
    );
  };
}

/**
 * Moves a postmortem along `POSTMORTEM_TRANSITIONS`. Back to drafting clears the reviewers, because
 * the text they reviewed is about to change; publishing stamps `publishedAt` and the contract refuses
 * it with fewer than two reviewers.
 */
function buildTransitionPostmortemHandler(ctx: IncidentRoutesContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const actor = actorOf(ctx, principal);
    if (!actor.ok) return actor.out;
    const parsed = PostmortemTransitionBodySchema.safeParse(parsedBody ?? {});
    if (!parsed.success) return invalid(parsed.error);
    const { revision, to } = parsed.data;
    const id = params["id"] ?? "";
    const pmId = params["postmortemId"] ?? "";
    const current = await loadPostmortem(ctx, id, pmId);
    if (isOutput(current)) return current;
    const from = current.record.status;
    if (!canTransitionPostmortem(from, to)) {
      return json(409, {
        error: "illegal_transition",
        detail: `postmortem '${from}' -> '${to}' is not a transition`,
      });
    }
    const at = nowIso(ctx);
    return writePostmortem(
      ctx,
      current,
      revision,
      () =>
        PostmortemSchema.parse({
          ...current.record,
          status: to,
          ...(to === "drafting" ? { reviewers: [] } : {}),
          ...(to === "published" && current.record.publishedAt === null ? { publishedAt: at } : {}),
          ...(to === "amended" ? { amendedAt: at } : {}),
        }),
      {
        operation: POSTMORTEM_TRANSITIONED_OPERATION,
        incidentId: id,
        postmortemId: pmId,
        principalId: actor.userId,
        roles: rolesOf(ctx, principal),
        detail: { from, to },
      },
    );
  };
}

/* ---------------------------------------------------------------- routes */

const INCIDENT_ID_PATTERN = "INC-[0-9]{4}-[0-9]{4,8}";
const POSTMORTEM_ID_PATTERN = "PM-[0-9]{4}-[0-9]{4,8}";

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string; pattern: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: s.pattern },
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
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

export function buildIncidentRoutes(ctx: IncidentRoutesContext): readonly ExtraGatewayRoute[] {
  if (typeof ctx.audit !== "function") {
    throw new Error("incident routes require an auditor: every write is recorded before it lands");
  }
  if (ctx.roles.size === 0) {
    throw new Error(
      "incident routes require at least one --incident-role: with none, every request is refused",
    );
  }
  const executor = new IncidentExecutor();
  const op = INCIDENT_ROUTE_OPERATIONS;
  const inc = { param: "id", pattern: INCIDENT_ID_PATTERN };
  const pm = { param: "postmortemId", pattern: POSTMORTEM_ID_PATTERN };
  const base = ["v1", "platform", "incidents"] as const;
  const v = (
    operationId: string,
    method: RouteDefinition["method"],
    segs: ReadonlyArray<string | { param: string; pattern: string }>,
    handler: Handler,
  ): ExtraGatewayRoute => ({ route: route(operationId, method, segs), handler });
  return [
    v(op.list, "GET", [...base], buildListHandler(ctx)),
    v(op.declare, "POST", [...base], buildDeclareHandler(ctx, executor)),
    v(op.get, "GET", [...base, inc], buildGetHandler(ctx)),
    v(op.assignRole, "POST", [...base, inc, "roles"], buildAssignRoleHandler(ctx, executor)),
    v(
      op.changeSeverity,
      "POST",
      [...base, inc, "severity"],
      buildChangeSeverityHandler(ctx, executor),
    ),
    v(op.transition, "POST", [...base, inc, "transition"], buildTransitionHandler(ctx, executor)),
    v(op.note, "POST", [...base, inc, "notes"], buildNoteHandler(ctx, executor)),
    v(
      op.attestCommunication,
      "POST",
      [...base, inc, "external-communication"],
      buildAttestHandler(ctx, executor),
    ),
    v(op.attachPostmortem, "POST", [...base, inc, "postmortem"], buildAttachHandler(ctx, executor)),
    v(op.draftPostmortem, "POST", [...base, inc, "postmortems"], buildDraftPostmortemHandler(ctx)),
    v(op.editPostmortem, "PUT", [...base, inc, "postmortems", pm], buildEditPostmortemHandler(ctx)),
    v(
      op.reviewPostmortem,
      "POST",
      [...base, inc, "postmortems", pm, "review"],
      buildReviewPostmortemHandler(ctx),
    ),
    v(
      op.transitionPostmortem,
      "POST",
      [...base, inc, "postmortems", pm, "transition"],
      buildTransitionPostmortemHandler(ctx),
    ),
  ];
}
