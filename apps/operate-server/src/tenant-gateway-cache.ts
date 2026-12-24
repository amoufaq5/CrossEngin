import { API_KEY_HEADER } from "@crossengin/api-gateway";
import {
  canonicalTenantId,
  DEFAULT_JWT_CLOCK_SKEW_SECONDS,
  verifyBearerJwt,
} from "@crossengin/api-gateway-runtime";
import {
  ManifestSchema,
  resolveManifest,
  tryValidateManifest,
  type Manifest,
} from "@crossengin/kernel/manifest";

import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import { preAuthLimitedResponse, type PreAuthLimiter } from "./pre-auth-limit.js";
import type { ApiKeySpec, JwtVerifyConfig } from "./principals.js";
import type { OperateHttpServer } from "./server.js";
import type { TenantServing } from "./industry-packs.js";
import { permittedParentSentence, type TenantManifestLineage } from "./tenant-manifest-lineage.js";

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_REFUSAL_RETRY_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 1_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GATEWAY_UNAVAILABLE_TYPE = "https://crossengin.io/problems/tenant-gateway-unavailable";

function headerValue(headers: RawHttpRequest["headers"], name: string): string | null {
  const lower = name.toLowerCase();
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value !== undefined && value !== "") return value;
  }
  return null;
}

/**
 * The Bearer token the gateway will authenticate, by the gateway's own rule: `parseAuthHeader`
 * takes `Authorization` first and reads a Bearer only where the trimmed value starts with
 * `bearer ` and a literal space. Routing has to pick the credential the gateway will pick, or a
 * request is compiled under one tenant's manifest and authenticated as another — measured, an
 * `x-api-key` for one tenant beside a valid session for a second was served the first tenant's
 * gateway with a 200 as the second. A looser match (`\s+`, which admits a tab) would reopen it the
 * other way round, since the gateway reads `Bearer<TAB>…` as no Bearer and falls to the api key.
 */
function bearerToken(raw: RawHttpRequest): string | null {
  const auth = headerValue(raw.headers, "authorization");
  if (auth === null) return null;
  const trimmed = auth.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return null;
  const token = trimmed.slice(7).trim();
  return token === "" ? null : token;
}

/**
 * What a Bearer credential establishes about the tenant a request belongs to.
 *
 * `verified` carries the token's own `tenant_id` claim, or `null` when the token names no tenant —
 * which is a different fact from `unverified`, and the routing below treats them differently: a
 * verified token naming no tenant may still pick one with `x-tenant-id` (the gateway's own rule,
 * ADR-0098), while an unverified one routes nowhere.
 */
export type BearerTenantVerdict =
  | { readonly kind: "verified"; readonly tenantId: string | null }
  | { readonly kind: "unverified" };

export type BearerTenantVerifier = (token: string) => Promise<BearerTenantVerdict>;

/**
 * Verifies a Bearer JWT with the **same** `JwtVerifyConfig` the tenant's gateway authenticates it
 * with — the same JWKS provider object, issuer, audience and required claims — so the tenant a
 * request is routed by is a fact the routing has checked rather than a claim it read.
 *
 * Why verify here rather than route by the principal after authentication: authentication is one of
 * the seventeen stages *inside* a compiled gateway, and which gateway's pipeline a request enters is
 * the decision being made, so there is no authenticated principal yet and no seam for re-entering
 * another gateway's pipeline at stage six. Verifying twice costs one more Ed25519 verify per request
 * against one shared key set; the chosen gateway's verification stays authoritative, and the two can
 * disagree only when a clock tick or a JWKS change lands between two calls microseconds apart. Not
 * only in the safe direction: an `exp` passing in between leaves the tenant's gateway refusing a
 * token the routing accepted, but an `nbf` arriving, or a key the remote provider fetches only on
 * the gateway's call, has the routing refuse a token the deployment's gateway then accepts — that
 * one request served the deployment's manifest, which is this function's defect for the width of
 * the window rather than a new one.
 *
 * A throw from the JWKS provider reads as `unverified`, which sends the request to the deployment's
 * gateway where the same provider is consulted again; it throws there too unless it has recovered,
 * which is the window above.
 */
export function bearerTenantVerifier(
  jwt: JwtVerifyConfig,
  now: () => number = Date.now,
): BearerTenantVerifier {
  return async (token: string): Promise<BearerTenantVerdict> => {
    try {
      const result = await verifyBearerJwt({
        token,
        jwks: jwt.jwksProvider,
        opts: {
          expectedIssuer: jwt.issuer,
          expectedAudience: jwt.audience,
          requiredClaims: jwt.requiredClaims,
          // The runtime's own constant, imported (ADR-0473, closing ADR-0434 Q5): it used to be
          // restated here at 30 because the runtime did not export it, and a stricter copy would
          // route a token the gateway accepts to the deployment's manifest.
          clockSkewSeconds: DEFAULT_JWT_CLOCK_SKEW_SECONDS,
          nowSeconds: Math.floor(now() / 1000),
        },
      });
      if (result.outcome !== "authenticated" || result.jwt === undefined)
        return { kind: "unverified" };
      // The runtime's own reading of the claim (`typeof … === "string"`), so a token the gateway
      // treats as naming no tenant is treated so here too.
      const claim: unknown = result.jwt.payload.tenant_id;
      return { kind: "verified", tenantId: typeof claim === "string" ? claim : null };
    } catch {
      return { kind: "unverified" };
    }
  };
}

/**
 * Resolves the tenant an incoming raw request belongs to, from facts this process has checked.
 *
 * The credential is the one the gateway will authenticate (`bearerToken`): a Bearer when there is
 * one, else `x-api-key`. A registered API key token resolves to its bound tenant — in the Bearer
 * position too, though the gateway reads every Bearer as a JWT and refuses that one 401, so the
 * routing there only decides which gateway says so. Any other Bearer credential is verified as a JWT with the deployment's own key set
 * (`verifyBearer`), and a verified token resolves to its `tenant_id` claim — or, when it carries
 * none, to the `x-tenant-id` header, which is the gateway's own rule for such a token.
 *
 * It used to answer `null` for every JWT that did not also send `x-tenant-id`, which is every
 * browser session: `operate-web`'s proxy deliberately sends no tenant header because the token's
 * claim is authoritative. So under per-tenant manifests — on the shipped compose, where
 * `--ai-design` implies them — a tenant's own users were served the **deployment's** manifest while
 * an api-key caller for the same tenant was served the tenant's. And the header it did honour was
 * honoured for a Bearer nothing had verified, so an unauthenticated caller could aim the manifest
 * source and the gateway cache at any tenant, and read a refused tenant's 503 where everyone else
 * got a 401.
 *
 * `verifyBearer` is required and `null` means *no JWT verifier is configured*: then no Bearer that
 * is not an api key can authenticate anywhere, so none is routed. The header is read only as a
 * canonical UUID, so a flood of random values never reaches the manifest source.
 */
export async function resolveRequestTenant(
  raw: RawHttpRequest,
  apiKeys: readonly ApiKeySpec[],
  verifyBearer: BearerTenantVerifier | null,
): Promise<string | null> {
  const bearer = bearerToken(raw);
  if (bearer === null) {
    // No Bearer, so the gateway authenticates `x-api-key` if anything — and only then.
    const apiKey = headerValue(raw.headers, API_KEY_HEADER);
    const tenant =
      apiKey === null ? undefined : apiKeys.find((k) => k.key === apiKey.trim())?.tenantId;
    return tenant === undefined ? null : canonicalTenantId(tenant);
  }
  // Canonical, the gateway's own spelling (ADR-0473): a spec naming an uppercase uuid used to route
  // by the spec's spelling while the gateway keyed the request on it verbatim too — agreeing only by
  // accident, and disagreeing the moment either side lowercased.
  const spec = apiKeys.find((k) => k.key === bearer);
  if (spec !== undefined) return canonicalTenantId(spec.tenantId);
  if (verifyBearer === null) return null;
  const verdict = await verifyBearer(bearer);
  if (verdict.kind === "unverified") return null;
  const tenant = verdict.tenantId ?? headerValue(raw.headers, "x-tenant-id");
  if (tenant === null || !UUID_RE.test(tenant)) return null;
  return canonicalTenantId(tenant);
}

/**
 * Why a tenant's own manifest parsed and still could not be served: either its `meta.extends`
 * lineage could not be resolved, or the resolved manifest validated and would not compile.
 *
 * `unknown` is a member rather than a fall-through, so the map below has no hole: a throw this
 * module does not recognise has to be *classified* somewhere, and naming it makes the
 * classification visible instead of leaving it to whichever branch a condition ended on.
 */
export const GATEWAY_BUILD_REFUSAL_KINDS = [
  "abac_obligation_unevaluable",
  "column_encryption_unavailable",
  "industry_pack_unservable",
  "lineage_cycle",
  "lineage_override_undeclared",
  "lineage_parent_unknown",
  "tenant_schema_privilege_refused",
  "tenant_schema_stranded",
  "unknown",
] as const;

export type GatewayBuildRefusalKind = (typeof GATEWAY_BUILD_REFUSAL_KINDS)[number];

/**
 * Whether each refusal is permanent, and so whether it may be memoised.
 *
 * A total map rather than a predicate over the caught error, so a fourth refusal kind is a compile
 * error here instead of silently inheriting one of the two answers — the repo's
 * `PHI_VERDICT_MAY_SERVE` / `CURSOR_DISCLOSURE_MAY_SERVE` idiom.
 *
 * Both permanent members are refusals this repo built *deliberately*: `AbacObligationsUnevaluable`
 * is thrown by `buildOperateHttpServer` for a manifest declaring an obligation this deployment
 * cannot discharge (ADR-0340), and `ColumnEncryptionUnavailable` by `ColumnMappedEntityStore`'s
 * constructor for a classified field with no key (ADR-0338). Neither clears without an operator
 * changing the *deployment*, so rebuilding on every request buys nothing but the work.
 *
 * The genuinely degradable cause never arrives here at all: `UndecidedColumnTypeError` is converted
 * by `applyTenantManifestSchema` into a *returned* refusal that the store registry memoises
 * (ADR-0314). So the one cause the old "a provisioning failure is usually transient" reading would
 * have been right about is the one already handled a layer down, and `unknown` — which is what is
 * left of that reading — stays uncached precisely because nothing is known about it.
 */
export const GATEWAY_BUILD_REFUSALS: Record<
  GatewayBuildRefusalKind,
  { readonly permanent: boolean }
> = {
  abac_obligation_unevaluable: { permanent: true },
  column_encryption_unavailable: { permanent: true },
  // A stored assignment naming a pack this deployment does not sell (ADR-0523): it clears only when
  // an operator reassigns or restores the pack, and the poller invalidates the entry on a reassignment.
  industry_pack_unservable: { permanent: true },
  // The three lineage refusals are permanent for a reason the other two do not share: they are
  // properties of the *stored manifest* read against this deployment's permitted parent, and
  // neither half can change under a running process — an operator who changes `--pack` restarts
  // it, and a tenant who edits their manifest has to re-activate, which `ManifestActivationPoller`
  // answers by invalidating the entry outright.
  lineage_cycle: { permanent: true },
  lineage_override_undeclared: { permanent: true },
  lineage_parent_unknown: { permanent: true },
  // Permanent for the two build refusals' reason: it clears only when an operator runs the SQL the
  // schema refusal reported or re-activates the manifest that built the tables, and the activation
  // poller invalidates the entry on either.
  // A refused privilege on the tenant's own schema (ADR-0561): identified by SQLSTATE, a fact about
  // the deployment, and cleared only by an operator changing a grant or `TENANT_SCHEMA_OWNER` — so
  // memoised for the refusal window, which is what picks the fix up, rather than re-running a failing
  // DDL transaction on every request as `unknown` did.
  tenant_schema_privilege_refused: { permanent: true },
  tenant_schema_stranded: { permanent: true },
  unknown: { permanent: false },
};

/** `Error.name` → refusal kind. The only mapping; see `refusalKindOf`. */
const REFUSAL_BY_ERROR_NAME: Readonly<Record<string, GatewayBuildRefusalKind>> = {
  AbacObligationsUnevaluable: "abac_obligation_unevaluable",
  ColumnEncryptionUnavailable: "column_encryption_unavailable",
  IndustryPackUnservable: "industry_pack_unservable",
  ExtendsCycleError: "lineage_cycle",
  UndeclaredEntityOverrideError: "lineage_override_undeclared",
  UnknownParentManifestError: "lineage_parent_unknown",
  TenantSchemaPrivilegeRefused: "tenant_schema_privilege_refused",
  TenantSchemaStranded: "tenant_schema_stranded",
};

/**
 * Whether a refusal's logged detail carries the permitted-parent clause.
 *
 * A total map rather than a test for a `lineage_` name prefix, so a seventh kind has to say
 * whether the clause is true of it instead of inheriting an answer from how it was spelled.
 * `unknown` is `false` because nothing is known about it — a resolve throw that is not one of the
 * three classifies there, and naming a permitted parent beside a cause nobody identified would
 * assert a diagnosis.
 */
const REFUSAL_NAMES_PERMITTED_PARENT: Record<GatewayBuildRefusalKind, boolean> = {
  abac_obligation_unevaluable: false,
  column_encryption_unavailable: false,
  industry_pack_unservable: false,
  lineage_cycle: true,
  lineage_override_undeclared: true,
  lineage_parent_unknown: true,
  tenant_schema_privilege_refused: false,
  tenant_schema_stranded: false,
  unknown: false,
};

/**
 * The refusal kind a caught build failure belongs to.
 *
 * **This is the weak link in the mechanism, which is why it sits in exactly one place.** The
 * classification is by `Error.name` and not `instanceof`: both classes set `this.name` in their
 * constructors, while an `instanceof` across a package boundary is defeated by two resolutions of
 * one module through `dist/` — an ordinary condition in this workspace rather than a corner case.
 * The containment is the *direction* of the failure it can have: renaming either class
 * reclassifies its refusal as `unknown`, and `unknown` is transient, so a missed match costs a
 * rebuild per request and can never produce a memoised wrong answer.
 */
function refusalKindOf(err: unknown): GatewayBuildRefusalKind {
  const name = err instanceof Error ? err.name : "";
  return REFUSAL_BY_ERROR_NAME[name] ?? "unknown";
}

/**
 * What this cache can answer about one tenant. The three arms exist because `null` meant two
 * different things and they must not share an answer: *this tenant has no manifest of their own*
 * is the per-tenant-manifest feature working, and *this tenant's manifest cannot be served* is a
 * refusal. Collapsed into one value, the second was served as the first.
 */
export type GatewayResolution =
  | { readonly kind: "server"; readonly server: OperateHttpServer }
  | { readonly kind: "none" }
  | {
      readonly kind: "refused";
      readonly reason: GatewayBuildRefusalKind;
      /** Seconds to advertise as `Retry-After` — this cache's own refusal window, not a guess. */
      readonly retryAfterSeconds: number;
    };

/**
 * What a tenant is served, read once per build (ADR-0523): the manifest to compile, the lineage it
 * resolves against, and the entities whose writes are refused. One read rather than a source and a
 * lineage read separately, because an industry-pack assignment decides both — two reads could see an
 * assignment change between them and resolve a design against a pack the tenant no longer has.
 */
export interface TenantServingSource {
  servingFor(tenantId: string): Promise<TenantServing>;
}

/** A store of designs and one deployment-wide lineage, as a serving source with no industry packs. */
export function staticServingSource(
  source: { activeManifestFor(tenantId: string): Promise<Record<string, unknown> | null> },
  lineage: TenantManifestLineage,
): TenantServingSource {
  return {
    async servingFor(tenantId) {
      return {
        stored: await source.activeManifestFor(tenantId),
        lineage,
        pack: null,
        readOnlyEntities: new Set(),
      };
    },
  };
}

export type TenantGatewayCacheOptions = TenantGatewayCacheCommonOptions &
  (
    | {
        source: { activeManifestFor(tenantId: string): Promise<Record<string, unknown> | null> };
        lineage: TenantManifestLineage;
        serving?: never;
      }
    | {
        /** Per-tenant serving, which an industry-pack assignment makes differ by tenant. */
        serving: TenantServingSource;
        source?: never;
        lineage?: never;
      }
  );

export interface TenantGatewayCacheCommonOptions {
  /**
   * The parent manifest a tenant's `meta.extends` may name, and the slug a refusal may report.
   *
   * **Required, not optional.** `meta.extends` on a stored manifest was parsed and never followed
   * for the whole life of the per-tenant-manifest feature, so an activated design *replaced* the
   * deployment's pack for that tenant rather than extending it — the inheritance mechanism was
   * applied at boot, to the built-in packs whose lineage is known at build time, and withheld from
   * the only input whose lineage is a runtime question. An optional option defaulting to "do not
   * resolve" would keep that answer as the default, reachable by anyone who forgets the argument.
   *
   * Resolution runs unconditionally: a manifest with no `extends` resolves to itself with zero
   * registry lookups, so there is nothing to gate on and no flag to get wrong.
   */
  /**
   * Compiles the tenant's gateway. It receives the tenant id, and may be async, because a build
   * can have to *provision* before it can serve: the per-tenant column store applies this
   * manifest's DDL to that tenant's own schema first. A build that throws yields a `refused`
   * resolution, which the caller answers rather than papering over — see `GATEWAY_BUILD_REFUSALS`
   * for which refusals are then memoised.
   */
  build: (
    manifest: Manifest,
    tenantId: string,
    serving: TenantServing,
  ) => OperateHttpServer | Promise<OperateHttpServer>;
  ttlMs?: number;
  now?: () => number;
  /** A stored manifest that fails `ManifestSchema` or kernel cross-validation. */
  onInvalidManifest?: (tenantId: string, issues: readonly string[]) => void;
  /**
   * A manifest that passed both gates and could not be compiled. Separate from
   * `onInvalidManifest` because the old shared callback's sentence was *false* for this case —
   * the manifest is valid — and so was its implied remedy: nothing about the manifest needs
   * editing, the deployment needs configuring. `detail` carries the thrown message for the log
   * and must never reach a response; see `gatewayUnavailableProblem`.
   */
  onBuildRefused?: (tenantId: string, kind: GatewayBuildRefusalKind, detail: string) => void;
  /**
   * How long a permanent build refusal is remembered before the build is retried (default 60s).
   * Copied from `TenantColumnStoreRegistry`, including the figure, because it answers the same
   * question about the same tenant one layer up: a refusal is memoised at all so a tenant whose
   * deployment cannot serve their manifest does not re-run a DDL application and a full compile on
   * every request, and it *expires* so an operator who fixes the deployment is picked up without a
   * restart. What is deliberately **not** copied is that registry's `POSITIVE_INFINITY` for a
   * success: a compiled gateway here still expires on `ttlMs`, which is how an activation on
   * another replica is noticed at all.
   */
  refusalRetryMs?: number;
  /** Hard cap on cached entries; the oldest entry is evicted at capacity (default 1000). */
  maxEntries?: number;
}

interface CacheEntry {
  readonly resolution: GatewayResolution;
  readonly expiresAt: number;
}

/**
 * A TTL cache of per-tenant compiled `OperateHttpServer`s built from each tenant's stored active
 * manifest, answering a three-way `GatewayResolution` per tenant.
 *
 * A tenant with no stored manifest, or one whose *resolved* form fails `ManifestSchema` or kernel
 * cross-validation, resolves `none` and is cached until ttl expiry — the caller falls back to the
 * deployment's gateway, which is the per-tenant-manifest feature behaving as designed. A manifest
 * whose `meta.extends` lineage cannot be resolved against this deployment's permitted parent, and
 * one that passes both gates and cannot be *compiled*, resolve `refused`, which the caller answers
 * rather than falling back: serving a tenant the deployment's entities, roles and permissions is
 * not a degraded form of serving their own, and on the shipped `--store pg` the fallback store is
 * the same object holding the same `(tenant_id, entity, record_id)` rows, so it is the tenant's
 * own data under somebody else's rules.
 *
 * A source throw resolves `none` for that call only and is NOT cached, so the next request retries
 * the source: unlike a build refusal there is nothing in hand to refuse *from* — whether this
 * tenant even has a manifest is unknown.
 */
export class TenantGatewayCache {
  private readonly serving: TenantServingSource;
  private readonly build: TenantGatewayCacheOptions["build"];
  private readonly ttlMs: number;
  private readonly refusalRetryMs: number;
  private readonly now: () => number;
  private readonly onInvalidManifest:
    | ((tenantId: string, issues: readonly string[]) => void)
    | null;
  private readonly onBuildRefused:
    | ((tenantId: string, kind: GatewayBuildRefusalKind, detail: string) => void)
    | null;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry>();

  constructor(opts: TenantGatewayCacheOptions) {
    this.serving =
      opts.serving !== undefined ? opts.serving : staticServingSource(opts.source, opts.lineage);
    this.build = opts.build;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.refusalRetryMs = opts.refusalRetryMs ?? DEFAULT_REFUSAL_RETRY_MS;
    this.now = opts.now ?? Date.now;
    this.onInvalidManifest = opts.onInvalidManifest ?? null;
    this.onBuildRefused = opts.onBuildRefused ?? null;
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  async serverFor(tenantId: string): Promise<GatewayResolution> {
    const cached = this.entries.get(tenantId);
    if (cached !== undefined && cached.expiresAt > this.now()) return cached.resolution;

    let serving: TenantServing;
    try {
      serving = await this.serving.servingFor(tenantId);
    } catch (err) {
      /*
       * A source failure is transient *and* leaves nothing to refuse from — it is not known
       * whether this tenant has a manifest at all. It used to answer `{kind:"none"}`, which
       * **falls back to the deployment's gateway**: on `--store pg` that is the same store object,
       * so the tenant was served their own data under the boot manifest's rules, with their field
       * grants, classification and any obligation absent (ADR-0359's finding, which fixed the two
       * *validation* fallbacks and left this one). A read that did not happen is not evidence that
       * a tenant has no manifest.
       *
       * It refuses now, and the register's prescription — *"the honest answer is a third
       * disposition"* — is **refuted**: `GATEWAY_BUILD_REFUSAL_KINDS` already carries `unknown`
       * with `permanent: false`, which is exactly a refusal that cannot be memoised. So this needs
       * no fourth `GatewayResolution` arm and no new member; it needs the existing one. `remember`
       * holds the permanence decision, so a non-permanent refusal is returned **unremembered** and
       * the next request re-asks the source — the property this arm's old comment wanted and got
       * by falling back instead of by refusing.
       *
       * Reported through `reportBuildRefused`, which it was not: a source failure logged nothing,
       * so a deployment whose manifest store was down served every tenant the wrong manifest in
       * silence.
       */
      //
      // A named throw keeps its name (ADR-0523): an assignment naming a pack this deployment does not
      // sell is a fact about the tenant, not a read that failed, and `unknown` would retry it forever.
      const kind = refusalKindOf(err);
      this.reportBuildRefused(tenantId, kind, this.detailFor(kind, err, null));
      return this.remember(tenantId, this.refusal(kind));
    }
    const stored = serving.stored;
    const lineage = serving.lineage;
    if (stored === null) return this.remember(tenantId, { kind: "none" });

    const parsed = ManifestSchema.safeParse(stored);
    if (!parsed.success) {
      this.reportInvalid(
        tenantId,
        parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      );
      return this.remember(tenantId, { kind: "none" });
    }
    // POSITION, which is the whole point of this step: it sits between the schema parse and
    // cross-validation because an unresolved child referencing a parent's entity *fails*
    // standalone validation — a relation to an inherited `Patient` reads as
    // `relation references unknown entity 'Patient'`. Validating first would send every
    // legitimately-extending manifest down the `reportInvalid` path, which is precisely how the
    // unresolved behaviour stayed invisible: it looked like the tenant's manifest being wrong.
    let resolved: Manifest;
    try {
      resolved = await resolveManifest(parsed.data, { registry: lineage.registry });
    } catch (err) {
      // A lineage failure is `refused`, never the `none` fallback, and that is a decision rather
      // than a convenience. `none` serves this tenant the *deployment's* gateway, so a tenant
      // whose activated manifest cannot be interpreted would be served the base pack with nothing
      // saying their activation did nothing — ADR-0314's "their data is in a different place than
      // they think". Both of the outcomes this manifest used to get are wrong: silent replacement
      // of the pack it meant to extend, or silent fallback to the pack it meant to replace. A
      // named 503 is the only honest one.
      const reason = refusalKindOf(err);
      this.reportBuildRefused(tenantId, reason, this.detailFor(reason, err, lineage));
      return this.remember(tenantId, this.refusal(reason));
    }

    const validated = tryValidateManifest(resolved);
    if (!validated.ok) {
      this.reportInvalid(
        tenantId,
        validated.errors.map((err) => `${err.path}: ${err.message}`),
      );
      return this.remember(tenantId, { kind: "none" });
    }
    let built: OperateHttpServer;
    try {
      // The resolved manifest and not `parsed.data`: handing the unresolved child to the builder
      // is the original defect restated, since the inherited entities, roles, workflows and
      // transitions would be absent from the gateway that is actually compiled.
      built = await this.build(resolved, tenantId, serving);
    } catch (err) {
      // ORDERING, which is the one thing here that must not be got wrong: the refusal above —
      // `refused` instead of a fallback — has to land *before* or *with* this memo, never after.
      // Memoising a refusal while the caller still falls back extends the wrong answer from one
      // request to a whole retry window, which is exactly what the previous "not cached, because a
      // provisioning failure is usually transient" comment was protecting against. In that narrow
      // sense the uncached version was the lesser of the two bugs, and the memo is only safe
      // because the caller now refuses.
      const reason = refusalKindOf(err);
      this.reportBuildRefused(tenantId, reason, this.detailFor(reason, err, lineage));
      return this.remember(tenantId, this.refusal(reason));
    }
    return this.remember(tenantId, { kind: "server", server: built });
  }

  invalidate(tenantId: string): void {
    this.entries.delete(tenantId);
  }

  invalidateAll(): void {
    this.entries.clear();
  }

  /**
   * The log detail for a refusal: the thrown message, plus what this deployment permitted where
   * that is the fact an operator is missing. One method and not a composition at each catch, so
   * the two call sites cannot report one cause two ways.
   */
  private detailFor(
    kind: GatewayBuildRefusalKind,
    err: unknown,
    lineage: TenantManifestLineage | null,
  ): string {
    const message = err instanceof Error ? err.message : String(err);
    if (!REFUSAL_NAMES_PERMITTED_PARENT[kind] || lineage === null) return message;
    return `${message} — ${permittedParentSentence(lineage.permittedParentSlug)}`;
  }

  /** A refusal carrying the window this cache will actually hold it for. */
  private refusal(reason: GatewayBuildRefusalKind): GatewayResolution {
    return {
      kind: "refused",
      reason,
      retryAfterSeconds: Math.max(1, Math.ceil(this.refusalRetryMs / 1_000)),
    };
  }

  private remember(tenantId: string, resolution: GatewayResolution): GatewayResolution {
    // The permanence decision lives here and nowhere else, so no call site can memoise a refusal
    // it was not entitled to: a transient one is returned unremembered, on the source-throw arm's
    // rule that nothing known about *why* means the next request must re-ask rather than inherit a
    // guess.
    if (resolution.kind === "refused" && !GATEWAY_BUILD_REFUSALS[resolution.reason].permanent) {
      return resolution;
    }
    if (!this.entries.has(tenantId) && this.entries.size >= this.maxEntries) {
      const nowMs = this.now();
      for (const [key, entry] of this.entries) {
        if (entry.expiresAt <= nowMs) this.entries.delete(key);
      }
      if (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
    }
    // Derived from the resolution rather than passed in, for the same reason: a refusal cannot end
    // up stored under the serving TTL, which would make the retry window depend on the call site.
    const lifetimeMs = resolution.kind === "refused" ? this.refusalRetryMs : this.ttlMs;
    this.entries.set(tenantId, { resolution, expiresAt: this.now() + lifetimeMs });
    return resolution;
  }

  private reportInvalid(tenantId: string, issues: readonly string[]): void {
    if (this.onInvalidManifest !== null) this.onInvalidManifest(tenantId, issues);
  }

  private reportBuildRefused(
    tenantId: string,
    kind: GatewayBuildRefusalKind,
    detail: string,
  ): void {
    if (this.onBuildRefused !== null) this.onBuildRefused(tenantId, kind, detail);
  }
}

/**
 * The 503 for a tenant whose own gateway could not be built.
 *
 * **503 and not 403.** ADR-0334 settled this split for `--tenant-status-gate`: a state that
 * *forbids* the request is 403, a state that could not be *established* is 503, because a 403 is a
 * claim about the tenant and there is none in hand. Here there is no authorization answer of any
 * kind — the gateway that would produce one does not exist. Not 404, which would say this route is
 * not served while the tenant's own manifest says it is. Not 500, because nothing failed in *this*
 * request.
 *
 * The status deliberately does not encode permanence, and permanent and transient get the same
 * one: the client's correct action is identical either way, the remedy is an operator action
 * picked up with no client change, and `ManifestActivationPoller` can invalidate mid-flight — so
 * "retry shortly" is frequently true even for a cause that is permanent right now.
 *
 * The body names the tenant and the refusal **kind** and nothing else; `err.message` must never
 * reach it. `AbacObligationsUnevaluable` names entities, fields and policy keys and
 * `ColumnEncryptionUnavailable` enumerates classified column labels, so the detail that makes the
 * log useful is exactly the detail a caller may not have — it goes to `onBuildRefused` instead.
 *
 * Constructed here rather than through the pipeline, as `server.ts`' pre-auth residency refusal is
 * (`preAuthResidencyResponse`): there is no compiled gateway to route this through.
 */
function gatewayUnavailableProblem(
  tenantId: string,
  refusal: Extract<GatewayResolution, { kind: "refused" }>,
): RawHttpResponse {
  const body = new TextEncoder().encode(
    JSON.stringify({
      type: GATEWAY_UNAVAILABLE_TYPE,
      title: "Workspace gateway unavailable",
      status: 503,
      detail:
        "This workspace's own configuration could not be served, and the request was not run. " +
        "No substitute configuration was used.",
      tenantId,
      reason: refusal.reason,
    }),
  );
  return {
    status: 503,
    headers: {
      "content-type": "application/problem+json",
      "content-length": body.byteLength.toString(),
      // One number, taken from the cache's own refusal window, so the client's backoff and the
      // server's retry are not two independent guesses. For a *transient* refusal nothing is
      // cached and the very next request rebuilds, so the server retries sooner than this
      // advertises — the safe direction for a hint, since over-stating it cannot produce a hot
      // loop and under-stating it can (ADR-0327's `Retry-After: 0` floor, one layer out).
      "retry-after": refusal.retryAfterSeconds.toString(),
    },
    body,
  };
}

/**
 * Requests a pre-authentication decision has already been spent on, by object identity.
 *
 * A `WeakSet` and not a header, because a header is something a caller can send: `x-pre-auth-counted`
 * on an inbound request would skip the limiter. The raw object this process built is the one thing
 * a caller cannot forge, and the set holds no request past its own lifetime.
 */
const PRE_AUTH_COUNTED = new WeakSet<RawHttpRequest>();

export function markPreAuthCounted(raw: RawHttpRequest): void {
  PRE_AUTH_COUNTED.add(raw);
}

/** Whether an outer layer already spent this request's pre-authentication decision. */
export function preAuthAlreadyCounted(raw: RawHttpRequest): boolean {
  return PRE_AUTH_COUNTED.has(raw);
}

/**
 * Wraps a default dispatch with per-tenant routing: the request's tenant is resolved
 * (`resolveRequestTenant`), that tenant's resolution is looked up in the cache, and the request
 * dispatches to their own compiled server.
 *
 * It falls back to the default dispatch for `none` — no tenant resolved, or this tenant has no
 * manifest of their own — and **refuses** a `refused` resolution, because the two are not degrees
 * of one thing. A tenant with no manifest of their own is correctly served the deployment's; a
 * tenant whose manifest cannot be compiled would be served somebody else's *rules* over their own
 * rows, with their field grants, their classification and redaction, and the very ABAC obligation
 * that caused the refusal all simply absent. `server.ts` already calls that out as the defect for
 * the obligation case — "serving the rule unenforced is the defect" — and this is where the word
 * is kept.
 */
export function buildPerTenantDispatch(opts: {
  defaultDispatch: (raw: RawHttpRequest, body: Uint8Array | null) => Promise<RawHttpResponse>;
  cache: TenantGatewayCache;
  apiKeys: readonly ApiKeySpec[];
  /**
   * Required, `null` when no JWT verifier is configured. Optional would let a call site drop it with
   * the type still valid and route every session to the deployment's manifest again, which is the
   * defect this parameter closes.
   */
  verifyBearer: BearerTenantVerifier | null;
  /**
   * Checked **before** `resolveRequestTenant`, which is what verifies a Bearer's Ed25519 signature
   * (ADR-0473, closing ADR-0449 Q6). The limiter used to run only inside whichever server the
   * request reached, so under per-tenant manifests — implied by `--ai-design`, which the shipped
   * compose passes — every unauthenticated request paid a signature verification before anything
   * throttled it. Optional because a deployment with no limiter has nothing to check; when it is
   * given, the request is marked counted so the server it reaches does not spend a second decision.
   */
  preAuthLimiter?: PreAuthLimiter;
}): (raw: RawHttpRequest, body: Uint8Array | null) => Promise<RawHttpResponse> {
  return async (raw: RawHttpRequest, body: Uint8Array | null): Promise<RawHttpResponse> => {
    if (opts.preAuthLimiter !== undefined && !preAuthAlreadyCounted(raw)) {
      const decision = opts.preAuthLimiter.check(raw);
      markPreAuthCounted(raw);
      if (!decision.allowed) return preAuthLimitedResponse(decision.retryAfterSeconds);
    }
    const tenantId = await resolveRequestTenant(raw, opts.apiKeys, opts.verifyBearer);
    if (tenantId === null) return opts.defaultDispatch(raw, body);
    const resolved = await opts.cache.serverFor(tenantId);
    // Switched rather than tested for a sentinel, so a fourth resolution arm fails to compile here
    // instead of taking whichever branch the chain ended on — which, for `null`, was the fallback.
    switch (resolved.kind) {
      case "server":
        return resolved.server.dispatch(raw, body);
      case "refused":
        return gatewayUnavailableProblem(tenantId, resolved);
      case "none":
        return opts.defaultDispatch(raw, body);
    }
  };
}
