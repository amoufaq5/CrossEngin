import { isIP } from "node:net";

import {
  BANK_FEED_REVOCATION_SWEEP_MAX_MS,
  BANK_FEED_REVOCATION_SWEEP_MIN_MS,
  REVOCATION_SWEEP_INTERVAL_MS,
} from "./bank-feed-revocation-timers.js";
import { DEFAULT_METRICS_HOST } from "./metrics-listener.js";
import { DECLARED_SLOT_MIN_KEEP_DAYS } from "./report-declared-store.js";
import { DEFAULT_RECORD_SEARCH_RATE_LIMIT } from "./record-search-routes.js";
import {
  INCOMING_TRACEPARENT_POLICIES,
  OUTBOUND_TRACEPARENT_POLICIES,
  type IncomingTraceparentPolicy,
  type OutboundTraceparentPolicy,
} from "./trace-context.js";
import {
  DEFAULT_REPORT_RUN_RETENTION_DAYS,
  MAX_REPORT_RUN_RETENTION_DAYS,
  MIN_REPORT_RUN_RETENTION_DAYS,
  isReportRunRetentionDaysInRange,
} from "./report-schedule-model.js";
import { DOCUMENT_EXTRACTION_VENDOR_FLAG } from "./ai-document-extraction.js";
import {
  isUnusualEntriesScanHoursInRange,
  MAX_UNUSUAL_ENTRIES_SCAN_HOURS,
  MIN_UNUSUAL_ENTRIES_SCAN_HOURS,
  PAYROLL_LINK_REMINDER_DAYS,
} from "./automation-notices.js";
import { FLAG_ENVIRONMENTS, type FlagEnvironment } from "@crossengin/feature-flags";
import { AiFeatureCeilingInvalid, parseAiFeatureCeilings } from "./ai-assist.js";
import {
  RateLimitPolicyDeclarationError,
  declareRateLimitPolicies,
  parseRateLimitPolicySpec,
  type DeclaredRateLimitPolicy,
  type RateLimitPolicyDeclaration,
} from "@crossengin/api-gateway-pg";
import { REQUIRED_JWT_CLAIMS } from "@crossengin/api-gateway-runtime";
import {
  isSubjectAccessCeilingInRange,
  MAX_SUBJECT_ACCESS_CEILING,
  MIN_SUBJECT_ACCESS_CEILING,
} from "@crossengin/operate-runtime";
import {
  isUnusualEntriesCeilingInRange,
  MAX_UNUSUAL_ENTRIES_CEILING,
  MIN_UNUSUAL_ENTRIES_CEILING,
} from "@crossengin/operate-runtime";
import { REGIONS } from "@crossengin/residency";
import {
  PackCompatibilitySchema,
  PackPublisherRegistry,
  parsePackPublisherSpec,
} from "@crossengin/marketplace";
import {
  DEFAULT_DEADLINE_WARNING_DAYS,
  DEFAULT_DELETION_GRACE_DAYS,
  DELETION_SUBSYSTEMS,
  SUBSYSTEM_DISPOSITIONS,
} from "@crossengin/tenant-lifecycle";
import {
  parsePgPoolSetting,
  pgPoolSettingForFlag,
  type PgPoolSettings,
} from "@crossengin/kernel-pg";
import {
  SENSITIVE_DATA_CLASSIFICATIONS,
  type DataClassification,
} from "@crossengin/types/meta-schema";

import { COLUMN_ENCRYPTION_SECRET_VAR } from "./column-encryption.js";
import { DEFAULT_DEADLINE_DAYS } from "./deletion-request-routes.js";
import { MARKETPLACE_TENANCIES, type MarketplaceTenancy } from "./marketplace-tenant-context.js";
import {
  MAX_MARKETPLACE_TENANCY_REVISIT_MS,
  MIN_MARKETPLACE_TENANCY_REVISIT_MS,
} from "./marketplace-tenancy-revisit.js";
import {
  httpListenerSettingForFlag,
  parseHttpListenerSetting,
  resolveHttpListenerSettings,
  type HttpListenerSettings,
} from "./http-listener.js";
import {
  PRE_AUTH_LIMIT_FLAG,
  parsePreAuthLimitPolicy,
  type PreAuthLimitPolicy,
} from "./pre-auth-limit.js";
import {
  ACCEPT_PLAINTEXT_CURSORS_FLAG,
  ALLOW_CURSOR_DISCLOSURE_FLAG,
} from "./cursor-encryption.js";
import { ALLOW_UNCOVERED_SETTLEMENT_FLAG } from "./settlement-coverage-survey.js";
import type { DeclaredModelPrice } from "./ai-design.js";
import { AiModelPriceInvalid, parseDeclaredModelPrice } from "./ai-design-pricing.js";
import {
  AiSettingInvalid,
  parseAiMaxOutputTokens,
  parseAiProviderTimeoutMs,
} from "./ai-model-source.js";
import {
  AI_TENANT_PSEUDONYM_FLAG,
  AI_TENANT_PSEUDONYM_MODES,
  DEFAULT_AI_TENANT_PSEUDONYM_MODE,
  isAiTenantPseudonymMode,
  type AiTenantPseudonymMode,
} from "./ai-tenant-pseudonym.js";
import { parseAiProviderRef } from "./ai-provider-residency.js";
import {
  COLUMN_KEY_MODES,
  COLUMN_KEY_MODE_FLAG,
  COLUMN_KEY_TTL_BOUNDS,
  COLUMN_KEY_TTL_FLAG,
  DEFAULT_COLUMN_KEY_TTL_MS,
  type ColumnKeyMode,
} from "./data-key-envelope.js";
import {
  COLUMN_KEY_SURVEY_CEILING_BOUNDS,
  COLUMN_KEY_SURVEY_CEILING_FLAG,
  PER_TENANT_SURVEY_CEILING,
} from "./column-key-consistency.js";
import { ABAC_POLICY_FLAG } from "./abac-policy.js";
import { SENSITIVE_FIELD_CLASS_FLAG, SENSITIVE_FIELD_ROLE_FLAG } from "./sensitive-field-policy.js";
import {
  MIN_LOGIN_LOCKOUT_ATTEMPTS,
  MIN_LOGIN_LOCKOUT_SECONDS,
  DEFAULT_LOGIN_LOCKOUT_ATTEMPTS,
  DEFAULT_LOGIN_LOCKOUT_SECONDS,
} from "./auth-token-route.js";
import {
  MAX_SESSION_TOKEN_SECONDS,
  MIN_SESSION_TOKEN_SECONDS,
  DEFAULT_SESSION_TOKEN_SECONDS,
} from "./token-mint.js";
import { CREDENTIAL_PEPPER_VAR, TOKEN_SIGNING_KEY_VAR } from "./credential-auth-env.js";
import {
  DEFAULT_MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  MIN_MIN_PASSWORD_LENGTH,
} from "./credential-routes.js";
import type { SetCredentialOptions } from "./set-credential.js";
import { NEW_PASSWORD_VAR } from "./set-credential.js";
import { parseHmacKeySpec, parseJwksKeySpec, parseMtlsClientSpec } from "./principals.js";
import { BUILTIN_PACK_NAMES } from "./manifest-source.js";
import {
  RETENTION_FLAG,
  RetentionPolicyError,
  resolveRetentionPolicy,
  type RetentionPolicy,
} from "./operational-retention.js";
import { DEFAULT_ADMIN_ROLES } from "./recipient-resolver.js";
import { MIN_FAX_SUPPRESSION_THRESHOLD } from "@crossengin/notification-providers";
import { UNREAD_PARTITION_WINDOW_MAX } from "./read-state-routes.js";
import { parseRequestBodyLimit, parseRouteBodyLimits } from "./request-body-limit.js";
import type { RekeyOptions } from "./rekey.js";
import type { BillWithholdingBackfillOptions } from "./bill-withholding-backfill.js";
import { REPLAY_SUBSYSTEMS, type ReplaySubsystem } from "./replay.js";
import { DEFAULT_AI_OVERAGE_CEILING_USD } from "./module-billing.js";
import { OtlpConfigError, resolveOtlpTracesUrl } from "./otlp-exporter.js";
import {
  FX_RATES_SOURCES,
  parseUsdPegSpec,
  type FxRatesSourceName,
  type UsdPeg,
  validateFxRatesUrl,
} from "./fx-rates.js";
import {
  parseFileContentType,
  parseFileMaxBytes,
  parseFileUrlTtlSeconds,
} from "./file-route-options.js";
import {
  GatewayExecutionCaptureConfigSchema,
  type GatewayExecutionCaptureConfig,
} from "./gateway-execution-capture.js";

export type StoreKind = "memory" | "pg" | "pg-columns";

export interface ServeOptions {
  readonly port: number;
  /**
   * Prometheus metrics on a separate listener (ADR-0597), or `null` for none. Never the API port:
   * the metrics carry no credential and must not ride on the surface Caddy publishes.
   */
  readonly metricsPort: number | null;
  /** The metrics listener's bind address; loopback unless an operator names another. */
  readonly metricsHost: string;
  /**
   * The OTLP/HTTP collector base URL spans are exported to (ADR-0603), or `null` for none. Headers
   * (a collector token) come from `OTEL_EXPORTER_OTLP_HEADERS`, never argv.
   */
  readonly otlpEndpoint: string | null;
  /**
   * What an incoming `traceparent` is taken as (ADR-0623): `restart` (default) starts a new trace and
   * keeps the caller's as a span link; `honour` joins the caller's trace and sampling decision.
   */
  readonly incomingTraceparent: IncomingTraceparentPolicy;
  /** Whether outbound calls carry a `traceparent` (ADR-0623); `send` by default. */
  readonly outboundTraceparent: OutboundTraceparentPolicy;
  readonly pack: string | null;
  readonly manifestPath: string | null;
  readonly store: StoreKind;
  /**
   * Serve a manifest declaring `phi`/`regulated` fields from a store that cannot encrypt them.
   *
   * Off by default, and that default is a *refusal* rather than this repo's usual opt-in posture:
   * ADR-0334 left `--tenant-status-gate` opt-in because on-by-default would refuse requests of a
   * deployment that works today, and here the reasoning inverts — no deployment serves PHI
   * correctly today, so refusing breaks nothing that worked. `--store pg` and `--store memory`
   * hold a classified field as plaintext (verified live: `document->>'mrn'` reads back the value),
   * and a classification that silently means nothing is worse than one that refuses.
   *
   * It does not rescue `--store pg-columns` without a key: there the column is `BYTEA`, so the
   * write cannot succeed at all and "allow plaintext" would name an outcome that store cannot
   * produce.
   */
  readonly allowPlaintextPhi: boolean;
  /**
   * Accepts ADR-0345's cursor disclosure knowingly, when a `list` grant filters rows and no
   * `CURSOR_ENCRYPTION_SECRET` is set.
   *
   * `--allow-plaintext-phi`'s shape and not `obligation_unevaluable`'s: ADR-0340 refused an escape
   * hatch because serving a grant with its qualifier removed is the *opposite* of what the manifest
   * declares, while a plaintext cursor is degraded-but-coherent — the filter works, the rows are
   * withheld, and only their positions leak. An operator whose ids are opaque and whose sort key is
   * uninteresting may reasonably accept that; one who has not thought about it should be refused.
   *
   * It accepts a disclosure rather than requesting one, so it does **not** suppress sealing: a
   * deployment that sets the secret gets sealed cursors whether or not it also passes this.
   */
  readonly allowCursorDisclosure: boolean;
  /**
   * `--accept-plaintext-cursors` (ADR-0612): keep opening a legacy plaintext keyset cursor on a
   * deployment that seals. Off by default — a sealed deployment refuses one with
   * `cursor_plaintext_refused`, since an unsealed cursor carries no binding and a client can build
   * one. Meaningless without `CURSOR_ENCRYPTION_SECRET`, and said so at boot.
   */
  readonly acceptPlaintextCursors: boolean;
  /**
   * Accepts knowingly that a document may be marked settled while completed payments do not cover
   * its total — the state in which the aging subledger reports nothing open and the GL control
   * account still carries the residual, with nothing reconciling the two.
   *
   * `--allow-plaintext-phi`'s shape and deliberately not ADR-0340's no-hatch shape, and the
   * distinction is the same one `allowCursorDisclosure` draws two fields up: an unevaluated ABAC
   * obligation is the *opposite* of what the manifest declares and nothing a tenant does repairs
   * it, while an uncovered settlement is degraded-but-**recoverable** — record the payment and the
   * two views reconcile — so it is a state an operator may reasonably accept.
   *
   * It does not suppress the boot survey: a deployment that passes it is still told which of its
   * settleable documents are now unguarded, because the defect being closed was the silence.
   */
  readonly allowUncoveredSettlement: boolean;
  /**
   * Keeps `--store pg` storing a reference to a record that does not exist and deleting a record
   * others reference — the document store's behaviour before it enforced references.
   *
   * Off by default, on ADR-0338's rule read carefully: what the enforcement refuses is a write whose
   * reference names no record (the general ledger's fallback account code, measured to post journal
   * lines naming no account) and a delete that would leave references dangling, and neither of
   * those was a correct answer. But one of them is a workflow a deployment runs today — sending an
   * invoice before the tenant's ledger accounts are configured — so the old behaviour stays one
   * announced flag away. Uniqueness is not affected by it. Refused on any store but `pg`, because
   * the column store's foreign keys are DDL that no flag removes, and a flag that changed nothing
   * there would read as having done something.
   */
  readonly allowDanglingReferences: boolean;
  /**
   * Refuse an approve-class transition (approve, post, mark_paid, reimburse, Payment.complete)
   * fired by the person recorded as the record's creator. Off by default, because a single-user
   * tenant has nobody else to approve with — on there, every bill would be unapprovable.
   */
  readonly segregationOfDuties: boolean;
  /**
   * How the at-rest column key is obtained (ADR-0347): `derived` recomputes it from
   * `COLUMN_ENCRYPTION_SECRET` on demand and stores nothing, `envelope` stores a wrapped per-tenant
   * data key so it can be **destroyed**.
   *
   * `derived` stays the default because switching is one-way per tenant in practice — the first
   * request provisions a row, and a tenant seeded from the derived key keeps its ciphertext
   * readable while one provisioned at random does not go back. The mode is declared rather than
   * inferred from whether the table has rows, so a deployment cannot drift into the envelope by
   * accident.
   */
  readonly columnKeyMode: ColumnKeyMode;
  /**
   * How long a resolved per-tenant column key is served from memory, or `null` for the default.
   *
   * It exists because a **rekey** changes that key out of process. ADR-0347 cached it with no
   * expiry and argued the staleness was harmless; a rekey makes it reachable in the worse
   * direction, since a process still holding the previous key writes new ciphertext under it. The
   * TTL bounds the window and does not close it.
   */
  readonly columnKeyTtlMs: number | null;
  /**
   * How many tenants the boot column-key survey reads one by one on a confined session before it
   * reports the rest as unexamined (ADR-0455, ADR-0460). Defaulted at parse to
   * `PER_TENANT_SURVEY_CEILING`, so it is always a number here and the boot line can state it.
   */
  readonly columnKeySurveyCeiling: number;
  readonly schema: string | null;
  readonly apiKeys: readonly string[];
  /**
   * `--hmac-key keyId:role:tenant[:principalId]`, repeatable.
   *
   * On argv and **not** behind an environment variable, which is the one place in this file that
   * departs from ADR-0301 deliberately rather than by omission: the first field is a key *id*, not
   * a credential — it travels in the clear in every signed request's header — so publishing it via
   * `ps` discloses nothing. The secret it derives from is `REQUEST_SIGNING_SECRET`, read from the
   * environment by `request-signing.ts` and reachable through no flag at all.
   */
  readonly hmacKeys: readonly string[];
  /**
   * `--mtls-client fingerprint:role:tenant:principalId`, repeatable.
   *
   * Carries **nothing secret**, which is a stronger statement than `--hmac-key`'s and is why there
   * is no environment route beside it: a certificate's sha256 is derived from material the client
   * presents to everyone it connects to, so there is no value here `ps` could disclose.
   */
  readonly mtlsClients: readonly string[];
  /**
   * Whether the hop in front of this process performs mutual TLS and **overwrites**
   * `CrossEngin-Client-Cert-Sha256`, `CrossEngin-Tls-Version` and the `x-forwarded-*` headers.
   *
   * The declaration every forwarded fact is read under. It is a statement about the *network*, which
   * is why it is a flag and not something the gateway could establish: nothing in this process can
   * tell a header its edge set from one a caller set.
   */
  readonly trustedEdgeClientCert: boolean;
  readonly jwksKeys: readonly string[];
  readonly jwksFile: string | null;
  readonly jwksUrl: string | null;
  readonly jwksRefreshMs: number | null;
  readonly jwtIssuer: string | null;
  readonly jwtAudience: string | null;
  /**
   * JWT claims this deployment will accept a token **without**, declared per claim.
   *
   * The relaxation is what is declared, so the default is strict: before ADR-0386 every claim guard
   * was *present and wrong*, so a token carrying none of `exp`/`iss`/`aud` verified as
   * `authenticated`. Per claim and not one boolean because the three costs differ, and an operator
   * who must accept one absence has not thereby accepted the others.
   */
  readonly jwtOptionalClaims: readonly string[];
  /**
   * Mounts `POST /v1/auth/token`, which turns a password into a session token the gateway's own
   * JWKS stage verifies. Needs a Postgres store, `CREDENTIAL_PEPPER` and
   * `OPERATE_TOKEN_SIGNING_KEY` in the environment, and `--jwt-issuer` / `--jwt-audience` -- the
   * minted token has to assert exactly what the verifier beside it expects.
   */
  readonly credentialLogin: boolean;
  /** Session token lifetime in seconds. Also how long a revoked membership keeps its role. */
  readonly sessionTokenTtl: number | null;
  /** Consecutive failed passwords before an account locks. Refused below the floor, not clamped. */
  readonly loginLockoutAttempts: number | null;
  readonly loginLockoutSeconds: number | null;
  /**
   * The shortest password the credential routes and `set-credential` accept (H-07). Null is
   * `DEFAULT_MIN_PASSWORD_LENGTH`. Checked when a password is SET, never at login, so an existing
   * hash under a shorter password keeps working until its holder changes it.
   */
  readonly minPasswordLength: number | null;
  /**
   * Boot with an `--api-key` / `OPERATE_API_KEY_SPECS` token whose estimated entropy is under the
   * floor, which otherwise refuses the boot (M-28). Announced at boot; a short token is a guessable
   * credential, so the hatch exists for a deployment rotating keys rather than as a default.
   */
  readonly allowWeakApiKeys: boolean;
  /**
   * Let a bearer token signed by a key this deployment does not mint with carry a platform role
   * (H-04). Off, such a token has every platform-authority role removed from its scopes, so an
   * IdP's `scope` cannot grant tenant provision or deletion. Announced at boot either way.
   */
  readonly idpPlatformRoles: boolean;
  /** Path to an offline Ed25519 license token file (on-prem subscription entitlement). */
  readonly licenseFile: string | null;
  /** The licensor's Ed25519 public key (base64) used to verify the license. */
  readonly licenseKey: string | null;
  /** Stripe webhook signing secret — enables POST /v1/webhooks/stripe (needs a pg store). */
  readonly stripeWebhookSecret: string | null;
  /**
   * Whether the Stripe snapshots in `meta.billing_subscriptions` gate a tenant's entity routes
   * (ADR-0485). Separate from the webhook secret, which mounts only the route that writes those
   * rows: one variable doing both left no setup order without a 402 window for every tenant whose
   * first subscription event had not arrived yet.
   */
  readonly stripeEntitlementGate: boolean;
  /**
   * Module billing (ADR-0524 – ADR-0526): count a company's active memberships against its module
   * lines' user bands and move a line up through Stripe, start a trial on an approved sign-up, and
   * bill AI past the band's allowance. Needs a pg store.
   */
  readonly moduleBilling: boolean;
  /** The monthly AI a company may use past its allowance before it is stopped, in US dollars (ADR-0526). */
  readonly aiOverageCeilingUsd: number;
  /** Path to a plan-catalog JSON ({plans:[...]}) — resolves record caps for webhook events. */
  readonly planCatalogFile: string | null;
  /** Stripe secret API key (sk_…) — enables POST /v1/meta/billing-portal (needs a pg store). */
  readonly stripeApiKey: string | null;
  /** Where Stripe returns the customer after the Billing Portal (required with --stripe-api-key). */
  readonly billingPortalReturnUrl: string | null;
  /** Cron scheduler tick interval (ms) — enables in-process scheduled-job enqueue (needs a pg store). */
  readonly scheduleMs: number | null;
  /** Tenant ids the cron scheduler fires jobs for (repeatable; one of this or --schedule-all-tenants). */
  readonly scheduleTenants: readonly string[];
  /** Fire the cron scheduler for every active tenant in meta.tenants (DB-backed source). */
  readonly scheduleAllTenants: boolean;
  /** Dangling-link prune sweep interval (ms) — periodically prunes every active tenant's dangling m2m links (needs --store pg). */
  readonly pruneLinksMs: number | null;
  /** Notification delivery drain interval (ms) — sends every active tenant's queued dispatches (needs a pg store). */
  readonly notificationDrainMs: number | null;
  readonly bounceWebhook: boolean;
  readonly bounceTransientHours: number | null;
  /** Count consecutive Twilio `AnsweredBy=fax` verdicts per number in meta.notification_fax_observations. Counting only; suppression needs the threshold below. */
  readonly bounceFaxObservations: boolean;
  /**
   * Consecutive fax verdicts before a **permanent** voice_call hard_bounce is recorded.
   *
   * Null is the designed default — count, report, never suppress — not a degradation:
   * `AnsweredBy` is a detector's guess from a few hundred ms of audio, and ADR-0302's rule is that
   * a safety record never widens on an inference, so the one suppression derived from one is the
   * one a deployment asks for (`transientSuppressionHours`' precedent).
   *
   * Permanent rather than bounded for a mechanical reason: the suppression store's only conflict
   * action is `DO NOTHING` and its id commits to (tenant, channel, address, reason), so a bounded
   * row **cannot be renewed** — it would mean suppressed for N days and then never suppressible
   * again, carrying the full risk of being wrong and keeping none of the benefit.
   */
  readonly bounceFaxSuppressAfter: number | null;
  /** How long a run of fax verdicts stays one run (default 168h). A verdict arriving later restarts it at one: a number gets reassigned, and verdicts months apart are not evidence about the same device. */
  readonly bounceFaxWindowHours: number | null;
  /** Roles treated as a tenant's admins when resolving a `tenant_admins` notification audience. */
  readonly notificationAdminRoles: readonly string[];
  /** Roles permitted to read the whole tenant's notifications via `?scope=tenant`. */
  readonly notificationAuditRoles: readonly string[];
  /** Emit an entity-write event per create/update/delete/transition → event-triggered jobs (needs pg). */
  readonly emitEntityEvents: boolean;
  /** Optional namespace prefix for emitted entity-event names (e.g. `retail`). */
  readonly eventPrefix: string | null;
  /** Expose POST /v1/meta/jobs/invoke to run userInvoked jobs on demand (needs a pg store). */
  readonly enableJobInvoke: boolean;
  /** Roles permitted to call the job-invoke route (repeatable); empty ⇒ open to any tenant principal. */
  readonly jobInvokeRoles: readonly string[];
  /** Per-action role overrides for job-invoke as `action:role` specs (repeatable). */
  readonly jobInvokeActionRoles: readonly string[];
  /**
   * Roles permitted to cancel a workflow instance (repeatable); empty refuses everyone.
   *
   * Its **own** grant, deliberately not `--job-invoke-role`. The job-cancel route shares that one
   * on the argument that starting and stopping a job are one privilege over one queue, and that
   * does not transfer: a workflow instance is not a job run, and a `compensate` cancellation runs
   * reversing handlers over real GL postings (ADR-0329). Fail-closed on empty, like job-cancel.
   */
  readonly workflowCancelRoles: readonly string[];
  /**
   * Mount the three durable workers (timer / activity / job) that drive the workflow queues. The
   * engine has been present since ADR-0331 and nothing polled it, so a due timer never fired and
   * `--schedule-ms` enqueued job runs that nothing drained.
   */
  readonly workflowWorkers: boolean;
  /** Path to a `WorkflowWorkerConfig` JSON (batch limit, lease, poll cadence, drain budget). */
  readonly workflowWorkerConfig: string | null;
  /**
   * Leave a scheduled activity at rest for the activity worker instead of running its handler
   * inline. Only meaningful with `--workflow-workers`, and refused without it — see the refusal.
   */
  readonly workflowDeferActivities: boolean;
  /**
   * How often the workflow engine's definition map is refreshed from the database (ADR-0623), or
   * `null` (`--workflow-definition-reload-ms 0`) for never — the pre-ADR-0623 behaviour, where a
   * definition published after boot was not seen until a restart.
   */
  readonly workflowDefinitionReloadMs: number | null;
  /**
   * Enforce `meta.tenants.status` on the request path (ADR-0334): a `suspended` / `archived` /
   * `pending_deletion` tenant is read-only and a `deleted` one is refused outright.
   *
   * **On by default on a Postgres store**, with `--no-tenant-status-gate` as the announced hatch.
   * ADR-0334 left it opt-in because the gate refuses a credential whose tenant has no
   * `meta.tenants` row — and ADR-0376 measured what that "working" request was: a 200 writing
   * records under a `tenant_id` with no parent, while a suspended or `pending_deletion` tenant went
   * on writing into data about to be destroyed. Serving an unprovisioned tenant is not a correct
   * answer, so refusing it breaks nothing that worked (ADR-0338's rule); the shipped compose has
   * passed the flag since ADR-0376, so the binary default now agrees with the deployment. A boot
   * survey still names unprovisioned API-key tenants before the first request.
   */
  readonly tenantStatusGate: boolean;
  /** How the gate's setting was reached, so the boot line can say a default is a default. */
  readonly tenantStatusGateSource: "flag" | "default" | "disabled_by_flag" | "not_applicable";
  /** How long a resolved tenant status is cached (ms). Default 30s. */
  readonly tenantStatusTtlMs: number | null;
  /**
   * A per-process bound on requests before authentication, keyed on address and credential shape.
   * `null` is off, the default — on the shipped stack every caller reaches the API from the proxy's
   * one address, so a per-address bound is a single shared budget there (see `pre-auth-limit.ts`).
   */
  readonly preAuthRateLimit: PreAuthLimitPolicy | null;
  /**
   * Mount the platform **user registry** (`meta.users` + `meta.user_tenant_membership`).
   *
   * Neither table had a writer, while 50 catalogued columns carry a `NOT NULL ON DELETE RESTRICT`
   * reference into `meta.users` — ten of them on tables with a live writer, so ten stores could not
   * insert a row. `deploy/README.md` told operators to put a real `meta.users.id` into an
   * `--api-key` spec with no documented way to make one. And with one row provisioned,
   * `PostgresRecipientResolver` resolved a real audience for the first time: until then every
   * audience in every deployment resolved to `[]`, so the notification stack had never had a
   * recipient (ADR-0335).
   */
  /**
   * The rate-limit policies this deployment declares, or `null` for none — in which case the
   * gateway keeps `InMemoryRateLimitChecker`'s hardcoded 10,000/60s and persists nothing, as today.
   *
   * **Not** defaulted to `CONSERVATIVE_RATE_LIMIT_POLICY`: which limit a deployment permits is not
   * something silence may answer (ADR-0328's rule), and switching an existing deployment from
   * 10,000/60s to 600/60s on upgrade would refuse traffic that works today.
   */
  readonly rateLimitPolicies: RateLimitPolicyDeclaration | null;
  /**
   * `true` ⇒ the gateway's replay guard is `meta.gateway_idempotency_records`. Absent ⇒
   * `InMemoryIdempotencyStore`, which is today's behaviour and is **per process**: a retried `POST`
   * landing on another replica, or on this one after a restart, is not deduplicated — including on
   * `--tenant-deletion-routes`, the one route here that *requires* a key, because a retry mints a
   * second tombstone id and then answers `409 scope_empty` for a request that had succeeded.
   *
   * The guarantee it buys is bounded and stated rather than implied (`IDEMPOTENCY_GUARANTEE`):
   * the gateway reserves the key before the handler runs, so a concurrent retry is answered `409`
   * in progress across the fleet, and a handler outliving the reservation's lease is the bound.
   */
  readonly pgIdempotencyStore: boolean;
  /**
   * The operational-table retention policy, or `null` when `--retention-sweep` is absent and
   * nothing is pruned. Opt-in because the sweep deletes rows a working deployment keeps today —
   * an old in-app notice disappears from its reader's inbox — so it is an operator's decision and
   * not an upgrade's (ADR-0338's rule read the other way). The boot line says either way.
   */
  readonly retention: RetentionPolicy | null;
  /**
   * Persist this fraction of `PipelineExecution` rows — the writer
   * `meta.gateway_pipeline_executions` never had, and the only thing that gives `GatewayReplayer`
   * a row to read. `null` ⇒ nothing persisted, as today.
   *
   * The rate is **required** when the flag is given and has no `z.default()`: ≈2.1 KB a row
   * including indexes is ≈6.6 TB/year at 100 req/s and ≈66 TB/year at 1,000 req/s unsampled — the
   * same order as the figure that refused `meta.feature_flag_evaluations` a writer altogether — and
   * a write volume must not be chosen by silence (ADR-0328's rule).
   */
  readonly gatewayExecutionCapture: GatewayExecutionCaptureConfig | null;
  readonly platformUserRoutes: boolean;
  /**
   * Roles permitted to administer that registry. Fail-closed: empty ⇒ the routes refuse everything.
   *
   * Separate from `--platform-admin-role`, which administers *tenants*: a deployment may well want
   * the people who can create tenants to be a different set from the people who can create the
   * identities inside them.
   */
  readonly platformUserRoles: readonly string[];
  /**
   * Roles permitted to set **another** user's password, over
   * `POST /v1/platform/users/{id}/credential`.
   *
   * Separate from `--platform-user-role` for a reason stronger than the tenants/identities split
   * above: `meta.users` has no `tenant_id`, no RLS and no policies, so for a write to that table
   * the route's role check is the *entire* authorisation — there is no policy behind it that would
   * refuse a session which got past the handler, which is the belt every tenant-scoped write here
   * has. Provisioning a principal and taking over its credential are different privileges, and the
   * second has nothing underneath it.
   *
   * There is deliberately no `--credential-routes` boolean beside this. The **self**-service change
   * (`POST /v1/account/password`) mounts whenever `--credential-login` does, because a deployment
   * that can log in must be able to change the password it logs in with, and putting that behind a
   * second opt-in is a feature with a trap in it (`--idempotency-store`'s reaper argument).
   */
  readonly credentialAdminRoles: readonly string[];
  /**
   * Roles permitted to manage incidents under `/v1/platform/incidents` — declare, assign roles,
   * change severity, move the lifecycle, note, attest external communication, and write and attach
   * the postmortem a sev1/sev2 closes on (ADR-0486). Repeatable; the routes mount only when a role is
   * granted. A platform authority: `meta.incidents` is platform-wide, so the role check is the whole
   * authorisation with no tenant policy behind it.
   */
  readonly incidentRoles: readonly string[];
  /**
   * Mount OpenID Connect sign-in (ADR-0490): `GET /v1/auth/oidc/start` and
   * `POST /v1/auth/oidc/callback`, which exchange a verified IdP sign-in for this deployment's own
   * session token. Requires `--credential-login` (its mint, its session material and its user
   * store), `--oidc-redirect-uri`, and `OIDC_SSO_SECRET` in the environment.
   */
  readonly oidcLogin: boolean;
  /** The web app's callback URL every tenant's provider registers. Required with `--oidc-login`. */
  readonly oidcRedirectUri: string | null;
  /** Roles permitted to configure a tenant's provider. Fail-closed: empty mounts no route. */
  readonly oidcAdminRoles: readonly string[];
  /**
   * Mount SAML 2.0 sign-in (ADR-0576): `GET /v1/auth/saml/start`, `POST /v1/auth/saml/acs` and
   * `GET /v1/auth/saml/metadata/{tenantId}`, which exchange a verified signed assertion for this
   * deployment's own session token. Requires `--credential-login` and `--saml-sp-base-url`.
   */
  readonly samlSso: boolean;
  /** The web app's origin, from which every tenant's SP entity ID and ACS URL are derived. */
  readonly samlSpBaseUrl: string | null;
  /** Roles permitted to configure their own tenant's SAML provider. Fail-closed: empty mounts no route. */
  readonly samlAdminRoles: readonly string[];
  /**
   * Mount the public access-request intake and the operator's approval routes (ADR-0464). Refused
   * at parse without every grant an approval needs, because an approval creates a tenant,
   * provisions a user and sets a password, and a queue nobody can approve is a promise to customers
   * the deployment cannot keep.
   */
  readonly accessRequestRoutes: boolean;
  /**
   * Serve each company's public careers page (ADR-0564): `GET /v1/public/careers/<slug>` and one
   * job, and `POST …/applications`, unauthenticated, for a workspace that published its page in its
   * recruiting settings. Refused at parse without a Postgres store, which holds the tenant registry
   * the slug is read from.
   */
  readonly careers: boolean;
  /** Pending requests the intake accepts before answering 503 `queue_full` (1..10000). */
  readonly accessRequestMaxPending: number;
  /** Hours a pending request stays approvable (1..720). */
  readonly accessRequestTtlHours: number;
  /** Days a decided request is kept before the sweep deletes it (1..3650). */
  readonly accessRequestRetentionDays: number;
  /** The primary role an approved request's first user is granted unless the approver names one. */
  readonly accessRequestRole: string;
  /** Mount the per-user notification preference routes (`meta.notification_preferences`). */
  readonly preferenceRoutes: boolean;
  /** Roles permitted to read and set one's own preferences. Fail-closed on empty. */
  readonly preferenceRoles: readonly string[];
  /**
   * Grant the own-preference routes (and the own-phone route) to every principal that names a
   * person, whatever role it holds (ADR-0569). Mutually exclusive with `preferenceRoles`.
   */
  readonly preferenceAnyPerson: boolean;
  /** Additive grant for setting another user's preferences, recorded before the write. */
  readonly preferenceAdminRoles: readonly string[];
  /** Mount the feature-flag routes: evaluation, and (under `flagAdminRoles`) authoring (ADR-0489). */
  readonly flagRoutes: boolean;
  /** The environment this deployment evaluates flags in. Required with `flagRoutes`; no default. */
  readonly flagEnvironment: FlagEnvironment | null;
  /** Roles permitted to evaluate flags for their own context. Fail-closed on empty. */
  readonly flagEvaluateRoles: readonly string[];
  /** Platform grant for authoring flags, rules and kill switches. Empty ⇒ the routes are not mounted. */
  readonly flagAdminRoles: readonly string[];
  /**
   * Roles that may create and manage a tenant's agents at /v1/admin/agents (ADR-0501). Empty ⇒ no
   * agent can be created, and no agent token is accepted.
   */
  readonly agentAdminRoles: readonly string[];
  /**
   * Run agents' tasks on their schedules (ADR-0502). Off ⇒ a task runs only when a person presses Run.
   * Needs --agent-admin-role and an AI provider.
   */
  readonly agentRuns: boolean;
  /**
   * Team chat (ADR-0566): channels, direct conversations, threads, @mentions and record discussions
   * under /v1/chat, for signed-in people. Needs a Postgres store.
   */
  readonly teamChat: boolean;
  /**
   * SCIM 2.0 user provisioning (ADR-0575): `/scim/v2/Users` and its discovery documents, for a
   * company's identity provider presenting the company's SCIM token, plus Settings → SCIM under
   * `/v1/admin/scim`. Needs a Postgres store and at least one `--scim-admin-role`.
   */
  readonly scim: boolean;
  /** Roles that may choose a company's SCIM default role and issue or revoke its token (ADR-0575). */
  readonly scimAdminRoles: readonly string[];
  /**
   * The report builder (ADR-0578): saved, shared tabular reports under /v1/report-builder, run as
   * each viewer. Needs a Postgres store.
   */
  readonly reportBuilder: boolean;
  /**
   * Record search (ADR-0642): `GET /v1/search`, each entity searched by its own list as the caller.
   */
  readonly recordSearch: boolean;
  /**
   * The per-person search limit (ADR-0651): searches one principal may start in a window and may have
   * running at once. `--record-search-rate-limit <searches>:<windowSeconds>[:<concurrent>]`.
   */
  readonly recordSearchRateLimit: {
    readonly searches: number;
    readonly windowSeconds: number;
    readonly concurrent: number;
  };
  /**
   * The gateway rate-limit policy `GET /v1/search` names (ADR-0651), so the deployment's Postgres
   * limiter counts searches under their own terms. One of the declared `--rate-limit-policy` ids.
   */
  readonly recordSearchRateLimitPolicyId: string | null;
  /**
   * Computes every saved report record by record, never in the database (ADR-0591). Off by default:
   * a grouped report or a report of totals is computed by the database where that is certain.
   */
  readonly reportBuilderInMemory: boolean;
  /**
   * Runs saved reports on their schedules (ADR-0582): each due schedule runs as its owner and sends
   * each recipient a result computed under the recipient's own access. Needs --report-builder.
   */
  readonly reportSchedules: boolean;
  /** Days a scheduled report's delivery is kept before it is swept (ADR-0582). */
  readonly reportRunRetentionDays: number;
  /**
   * Days a declared report's `report.delivered` webhook body stays in the outbound delivery log
   * (ADR-0647); null keeps ADR-0637's rule, `--report-run-retention-days` (at least two days). Set,
   * it may be longer than that, up to `--integrations-retention-days`.
   */
  readonly reportWebhookRetentionDays: number | null;
  /** How often the report scheduler looks for due schedules, in ms; null is once a minute (ADR-0582). */
  readonly reportScheduleTickMs: number | null;
  /** Hours an agent's proposal waits for a person before it expires (ADR-0502). */
  readonly agentProposalTtlHours: number;
  /** Path to a marketplace pack-catalog JSON ({packs:[...]}) — enables the /v1/admin/packs routes (needs pg). */
  readonly packCatalogFile: string | null;
  /** Enable the third-party authoring routes (/v1/authoring/packs — submit/review/publish pack versions). Needs pg. */
  readonly marketplaceAuthoring: boolean;
  /**
   * The platform's pinned publisher keys, each `<namespace>:<authorKind>:<publicKeyBase64>`. A pack is
   * verified against the registered key its signature names, never a key supplied with it; both
   * marketplace surfaces refuse to mount with none.
   */
  readonly packPublisherKeys: readonly string[];
  /**
   * `--marketplace-platform-version`: overrides the platform version a pack's compatibility is
   * compared against. Absent, this build's stamped version is used (ADR-0601).
   */
  readonly marketplacePlatformVersion: string | null;
  /**
   * `--marketplace-tenancy`: whether this deployment serves one company (`dedicated`) or several
   * (`shared`) — a fact only the operator knows. Unknown when absent (ADR-0593).
   */
  readonly marketplaceTenancy: MarketplaceTenancy | null;
  /**
   * `--marketplace-tenancy-revisit-ms`: how often the live tenant set is compared with the one the
   * dedicated-tenancy revisit last read (ADR-0601). Null is the default, five minutes.
   */
  readonly marketplaceTenancyRevisitMs: number | null;
  /** Roles allowed to install and uninstall catalog packs for their tenant (default erp_admin). */
  readonly packAdminRoles: readonly string[];
  /** This instance's serving region id (from @crossengin/residency) — enables residency edge routing with --residency-file. */
  readonly region: string | null;
  /** Path to a residency file ({tenants:[{tenantId, profile}]}) — the tenant→region directory (requires --region). */
  readonly residencyFile: string | null;
  /** Use the Postgres tenant_residency_profiles table as the directory (requires --region + pg store). */
  readonly residencyStore: boolean;
  /** Path to a JSON SLO config ({alertPolicy, systemActorUserId, availability?, latency?}) — auto-enforces SLOs over the live request stream. */
  readonly sloConfig: string | null;
  /** Derive default availability + latency SLOs from the manifest (one per entity operation) — enforce without a hand-written config. Mutually exclusive with --slo-config. */
  readonly sloDefaults: boolean;
  /** Path to a partial SLO-defaults override ({alertPolicy?, systemActorUserId?, target tweaks, extra*?}) layered onto the derived defaults. Requires --slo-defaults. */
  readonly sloDefaultsOverride: string | null;
  /** Path to a JSON DR-readiness config ({tenantId?, intervalMs?, input:{runbooks,backups,replication}}) — periodically assesses + persists DR readiness (needs --store pg). */
  readonly drReadinessConfig: string | null;
  /** Path to a JSON access-reviews config ({systemActorUserId, campaigns, grants, principals}) — runs attestation campaigns on a schedule (needs --store pg). */
  readonly accessReviewsConfig: string | null;
  /** Source the review grants from this instance's configured API-key principals (their live role assignments) instead of the config's static grants. Requires --access-reviews-config. */
  readonly accessReviewsLiveGrants: boolean;
  /** Path to a JSON certification config ({tenantId?, intervalMs?, schema?, frameworks?, drReadiness?, accessReviews?, forensicChain?}) — periodically certifies each framework from live control-evidence and persists sealed reports (needs --store pg). */
  readonly certificationConfig: string | null;
  /** Path to a JSON audit-chain config ({schema?, actorReference?, privateKeyBase64, publicKeyBase64, outcomes?, operations?, sampleRate?, tenantOverrides?}) — appends a signed, hash-linked audit-log entry per request into the tamper-evident chain + registers its sealing key (needs --store pg). */
  readonly auditChainConfig: string | null;
  /** Path to a JSON checkpoint config ({schema?, intervalMs?, checkpointedBy?, tenants?, includePlatform?, allTenants?, tenantStatuses?}) — periodically anchors a chain checkpoint per tenant (or every active tenant when allTenants) so verification stays bounded (needs --store pg + --audit-chain-config). */
  readonly checkpointConfig: string | null;
  /**
   * Mount the checkpoint scheduler over `DEFAULT_CHECKPOINT_CONFIG` — the schema's own defaults
   * plus `allTenants` — with no file.
   *
   * A boolean rather than a documented `{}` because the file's natural content is a trap: an empty
   * config resolves to the platform chain alone, which on a deployment with no escalation flag is
   * empty, and an empty scope's report is discarded (ADR-0399) — so the pass anchors nothing,
   * verifies nothing and prints nothing. Mutually exclusive with `--checkpoint-config`.
   */
  readonly checkpoints: boolean;
  /** Path to a JSON integrity-proof config ({schema?, intervalMs?, verifiedBy?, tenants?, includePlatform?, allTenants?, tenantStatuses?, auditRowLimit?, fromCheckpoint?, recordVerdict?, escalation?}) — periodically runs BOTH halves of the audit-integrity proof (row↔anchor and the chain's own links + signatures) per tenant, records the verdict in the chain, and with `escalation` declares an incident + pages once per compromised episode (needs --store pg + --audit-chain-config). */
  readonly integrityProofConfig: string | null;
  /** `--checkpoints`' sibling for the integrity proof; same literal shape, same reason. */
  readonly integrityProof: boolean;
  /**
   * `--integrity-proof`'s `fullFoldEveryPasses` (H-18): fold the whole chain on the first pass and
   * every Nth, 0 never. Null keeps the default. The file route states it in the file.
   */
  readonly integrityProofFullEvery: number | null;
  /** Refresh interval (ms) for live per-tenant audit sampling read from meta.operate_tenant_settings; enables the live policy cache (needs --store pg + --audit-chain-config). Null disables it. */
  readonly auditSamplingRefreshMs: number | null;
  /** Expose the platform super-admin tenant-management routes under /v1/platform (list/create/suspend/archive/reactivate tenants + stats over meta.tenants; needs --store pg|pg-columns). */
  readonly platformAdmin: boolean;
  /** Roles allowed to call the platform-admin routes (repeatable; default platform_admin). */
  readonly platformAdminRoles: readonly string[];
  /**
   * Roles allowed to read and write this tenant's own settings (`/v1/admin/settings`), which
   * includes the document-numbering overrides and the formatting defaults the UI renders from.
   *
   * Deliberately NOT `platformAdminRoles`: that grant is cross-tenant and administers the tenant
   * *registry*, while this one is a tenant administering its own row — so a deployment can grant
   * one without the other, which is the split `--notification-admin-role` and
   * `--credential-admin-role` already draw. Repeatable; defaults to `erp_admin`, which is what
   * every deployment got when the role was hardcoded, so declaring nothing changes nothing.
   */
  readonly adminRoles: readonly string[];
  /**
   * The role(s) background jobs act as when they write — the primary first. A job's write goes
   * through the same handler a request is served by, so these roles are checked against the
   * manifest's own grants exactly as a person's are: a job may do what this role may do, and a
   * reviewer reads that off the manifest rather than out of handler code. Repeatable; defaults to
   * `erp_admin`, which every shipped pack declares and grants the writes the shipped handlers make.
   */
  readonly jobActorRoles: readonly string[];
  /**
   * The outside sources `erp-core-fx-rate-refresh` reads its daily rates from (ADR-0503, ADR-0529),
   * empty for none — in which case that job is declined by name and never enqueued. Repeatable; their
   * precedence is fixed (ecb, then openexchangerates), never the order they were passed in.
   */
  readonly fxRatesSources: readonly FxRatesSourceName[];
  /** Override of the ECB document's URL (https, or http to a loopback host). Null ⇒ the ECB's own. */
  readonly fxRatesUrl: string | null;
  /** Override of the Open Exchange Rates URL (same rule). Null ⇒ openexchangerates.org's `latest.json`. */
  readonly fxRatesOpenExchangeRatesUrl: string | null;
  /** `--fx-usd-pegs builtin`: adopt the built-in US-dollar peg table (ADR-0529). */
  readonly fxUsdPegsBuiltin: boolean;
  /** `--fx-usd-peg CODE=rate`, each overriding or adding to the built-in table. */
  readonly fxUsdPegs: readonly UsdPeg[];
  /** Expose the in-product AI Architect routes under /v1/ai — describe a business, get a validated manifest proposal, activate it (over meta.operate_tenant_manifests; needs --store pg|pg-columns; the designer needs ANTHROPIC_API_KEY or OPENAI_API_KEY [+ optional OPENAI_BASE_URL]). Implies per-tenant manifest serving. */
  readonly aiDesign: boolean;
  /** Roles allowed to call the AI-design routes (repeatable; default erp_admin + platform_admin). */
  readonly aiDesignRoles: readonly string[];
  /** Serve each tenant's activated custom manifest from meta.operate_tenant_manifests, falling back to the boot pack (needs --store pg|pg-columns). */
  readonly perTenantManifests: boolean;
  /**
   * Sell built-in industry packs per company on this deployment (ADR-0523): a platform operator — or
   * billing, through the same service — assigns a company a pack extending this deployment's
   * manifest, and the company is served the pack. Implies per-tenant manifest serving; needs a
   * Postgres store and `--platform-admin`, whose role grants the routes.
   */
  readonly industryPacks: boolean;
  /**
   * E-invoicing (ADR-0530 Saudi ZATCA, ADR-0531 UAE PINT AE) ── begin. Mounts the e-invoicing routes,
   * the send guard and the submission job's handler; a tenant is e-invoiced once it holds an active
   * unit (`operate-server einvoice onboard-zatca | register-asp`). Needs a Postgres store and
   * `EINVOICE_SECRET` in the environment. ── end
   */
  readonly einvoicing: boolean;
  /**
   * Drug track-and-trace reporting (ADR-0543) ── begin. Queues each pharma document's serialised
   * supply-chain events for the authority of its warehouse's market (RSD, Tatmeen, EDA) and drains
   * them every `trackTraceDrainMs`. Off by default; needs a Postgres store and `TRACK_TRACE_SECRET`.
   * `trackTraceRoles` gates the console routes. ── end
   */
  readonly trackTrace: boolean;
  readonly trackTraceRoles: readonly string[];
  readonly trackTraceDrainMs: number;
  /**
   * Outside connections for two declared jobs (ADR-0604) ── begin. `paymentGatewaySync` serves
   * `erp-core-payment-gateway-sync` (each company's own Stripe restricted key, sealed under
   * `PAYMENT_GATEWAY_SECRET`); `shipmentTracking` names the carriers `erp-core-shipment-tracking-sync`
   * asks (`dhl`, `fedex`, `ups`; ADR-0622), asking at most `shipmentTrackingPerRun` shipments a run. ── end
   */
  readonly paymentGatewaySync: boolean;
  readonly shipmentTracking: readonly ("dhl" | "fedex" | "ups")[];
  readonly shipmentTrackingPerRun: number;
  /**
   * Bank feeds (ADR-0616): Lean, TrueLayer, Yapily, Plaid, Tink and SFTP sources whose booked lines
   * become statement lines. Off by default; needs a Postgres store and `BANK_FEED_SECRET`, with each
   * provider's credentials from the environment. `bankFeedAdminRoles` may connect, link and sync.
   */
  readonly bankFeeds: boolean;
  readonly bankFeedAdminRoles: readonly string[];
  /**
   * How often the bank-feed revocation sweep visits the companies with a revocation due (ADR-0660),
   * `--bank-feed-revocation-sweep-ms`, 10 000..3 600 000; 60 000 when not passed.
   */
  readonly bankFeedRevocationSweepMs: number;
  /**
   * Outbound integrations (ADR-0567) ── begin. Webhooks, Slack and Microsoft Teams: record events and
   * three user events queued in the write's own transaction, drained every `integrationsDrainMs`.
   * Needs a Postgres store and `WEBHOOK_SECRET`. `integrationsAllowLoopback` admits http and loopback
   * receivers — development only. `consoleUrl` is where Slack/Teams links point, and the links in
   * an email or text copy of a notice (ADR-0568). ── end
   */
  readonly integrations: boolean;
  readonly integrationsDrainMs: number;
  /** Days a finished delivery stays in the log before the hourly sweep deletes it (ADR-0574). */
  readonly integrationsRetentionDays: number;
  readonly integrationsAllowLoopback: boolean;
  readonly consoleUrl: string | null;
  /**
   * A company's own email domain and SMS sender (ADR-0587): Settings → Email and SMS sender under
   * `--admin-role`, and the drain picking the sender per company. Needs a Postgres store;
   * `MESSAGE_SENDER_SECRET` only for a company's own Twilio subaccount.
   */
  readonly messageSenders: boolean;
  /** Model override for the AI designer (defaults per provider). */
  readonly aiModel: string | null;
  /** Poll interval (ms) for cross-replica manifest-activation invalidation of the per-tenant gateway cache; null disables it (TTL-only). */
  readonly manifestRefreshMs: number | null;
  /** Per-tenant monthly USD ceiling on AI design spend; null uses the built-in default. */
  readonly aiMaxUsdPerMonth: number | null;
  /** Expose the platform design-review queue under /v1/platform/design-reviews (needs --store pg|pg-columns). */
  readonly designReview: boolean;
  readonly integrityVerdictRoutes: boolean;
  readonly integrityVerdictPlatformRoles: readonly string[];
  readonly integrityVerdictTenantRoles: readonly string[];
  /** Roles permitted to decide design reviews (default platform_admin). */
  readonly designReviewRoles: readonly string[];
  /** Require platform approval before a tenant can activate an AI proposal. */
  readonly requireDesignReview: boolean;
  /** Let the principal that requested a design approve it (H-28's hatch; off by default). */
  readonly allowDesignSelfApproval: boolean;
  /** Path to a JSON metering config ({meter?, source?, tenantSubscriptions, countStatuses?, flushIntervalMs?}) — meters the live request stream into billing usage (needs --store pg). */
  readonly meteringConfig: string | null;
  /** Path to a JSON Stripe usage-sync config ({intervalMs?, tenants, subscriptionItems}) — periodically reports persisted usage records to Stripe (needs --store pg + --stripe-api-key). */
  readonly stripeUsageSyncConfig: string | null;
  /** Per-request USD ceiling on AI design spend; null leaves the per-request gate off (the monthly one still applies). */
  readonly aiMaxRequestDollars: number | null;
  /** Raw `<feature>=<usd>` per-request ceilings for the AI assist features (ADR-0492); parsed in `node.ts` by `parseAiFeatureCeilings`. */
  readonly aiFeatureCeilings: readonly string[];
  /** How long a provider call may go without sending a byte before it is aborted; null is the provider default. */
  readonly aiProviderTimeoutMs: number | null;
  /** `--ai-max-output-tokens`: each design attempt's output budget, or null for the default 8192. */
  readonly aiMaxOutputTokens: number | null;
  /** A declared per-token price for the configured model, which the ceilings are computed from. */
  readonly aiModelPrice: DeclaredModelPrice | null;
  /** Serve a model with no catalogue or declared price, whose ceilings then bound nothing. */
  readonly allowUnpricedModel: boolean;
  /**
   * `--ai-document-extraction-vendor`: the operator's declaration that a supplier document may be
   * sent whole to a model outside the deployment (ADR-0498). Without it a vendor endpoint refuses.
   */
  readonly aiDocumentExtractionVendor: boolean;
  /** Where the AI provider runs, as a residency profile's allowedLlmProviders names it. */
  readonly aiProviderRef: string | null;
  /** Whether AI design requests carry the keyed per-tenant pseudonym (ADR-0456) or none (ADR-0461). */
  readonly aiTenantPseudonym: AiTenantPseudonymMode;
  /** Expose the notification-template authoring routes under /v1/notification-templates (draft/review/approve/retire over meta.notification_templates; needs --store pg). */
  readonly notificationTemplateRoutes: boolean;
  /** Roles permitted to draft and submit a template (repeatable; default erp_admin). */
  readonly notificationTemplateAuthorRoles: readonly string[];
  /** Roles permitted to approve or reject a submitted template (repeatable; default platform_admin). Four-eyes: an approver may not approve their own draft. */
  readonly notificationTemplateApproverRoles: readonly string[];
  /** Roles permitted to author a template in a non-suppressible category (security_alert, transactional), which overrides a recipient's preferences and suppressions (repeatable; default none ⇒ nobody). */
  readonly notificationTemplateUnconditionalRoles: readonly string[];
  /** Expose the read-only audit-trail routes under /v1/audit (list + fetch entries with their anchors; needs --store pg + --audit-chain-config). */
  readonly auditReadRoutes: boolean;
  /** Roles permitted to read their own tenant's audit trail (repeatable; default erp_admin). */
  readonly auditReadTenantRoles: readonly string[];
  /** Roles permitted to read any tenant's audit trail (repeatable; default platform_admin). Elevates via app.platform_audit. */
  readonly auditReadPlatformRoles: readonly string[];
  /** Roles permitted to see pii/phi/regulated payload fields unredacted (repeatable; default none — everyone gets the redacted view). */
  readonly auditReadSensitiveRoles: readonly string[];
  /**
   * Per-class sensitive grants, as `<class>=<role>` repeated (ADR-0329).
   *
   * `--audit-read-sensitive-role` is wholesale: a role granted it reads pii *and* phi, so a HIPAA
   * deployment that wants support staff to see a customer's contact details had to expose patient
   * records too, or redact everything from them. A class named here is **authoritative for that
   * class** and the wholesale grant no longer reaches it, which is what makes "pii but not phi"
   * expressible at all — `--audit-read-sensitive-class phi=` (no role) withholds phi from everyone.
   */
  readonly auditReadSensitiveClasses: Readonly<Record<string, readonly string[]>>;
  /**
   * Roles privileged for every sensitive class on the **entity** routes (repeatable).
   *
   * The counterpart of `--audit-read-sensitive-role`, which governs the audit trail and nothing
   * else. `policyForEntity` has never had a producer, so entity responses have been redacted with
   * an empty policy — **39 of the 46 sensitive fields across the seven packs are unreadable by
   * every role in every deployment**, and only the 7 carrying an explicit per-field `read` grant
   * come back at all. This is the declaration that was missing, and it governs reads and writes
   * through the one `privilegedForClass` both sides already share.
   */
  readonly sensitiveFieldRoles: readonly string[];
  /**
   * The deployment's ABAC policies, as `<key>=<attribute>:<op>[:<value>]` repeated. These are what a
   * manifest grant's `abac` key resolves against, and declaring one is also what switches on the
   * membership-attribute directory — the producer is wired exactly when a consumer exists, so a
   * deployment with no policy pays no per-request lookup. Parsed in `node.ts`, like `--api-key`.
   */
  readonly abacPolicies: readonly string[];
  /**
   * Per-class entity grants, as `<class>=<role>` repeated — the same grammar and the same
   * authoritative-per-class rule as `--audit-read-sensitive-class` (ADR-0329), deliberately,
   * because two grant vocabularies that look alike and differ is worse than either.
   * `--sensitive-field-class phi=` withholds phi from everyone, wholesale grantees included.
   */
  readonly sensitiveFieldClasses: Readonly<Record<string, readonly string[]>>;
  /**
   * Enforce the **classification default** on writes: a sensitive field with no declared `update`
   * grant is writable only by a privileged role.
   *
   * Opt-in, and separate from the declaration above on purpose — the declaration fixes what a role
   * may *read*, this turns on write enforcement, and conflating them would mean a deployment fixing
   * its reads silently acquired a write refusal. An explicitly declared per-field `update` grant is
   * enforced either way, without this flag: honouring a declaration the manifest actually makes
   * needs no opt-in.
   *
   * It refuses at boot when the declaration would leave a *required* sensitive field writable by
   * nobody, because that makes its entity uncreatable — true of 12 fields across 7 entities in the
   * shipped packs today, so the refusal and its list are the migration guide.
   */
  readonly classifiedWriteMask: boolean;
  /** Expose the per-viewer notification read-state routes under /v1/notifications (mark read, read-through watermark, unread count; needs --store pg). */
  readonly readStateRoutes: boolean;
  /** Roles permitted to record their own read state and read their own unread count (repeatable; default none ⇒ the routes refuse everyone). */
  readonly readStateRoles: readonly string[];
  /**
   * Grant one's own read state, unread count and own-inbox list to every principal that names a
   * person, whatever role it holds (ADR-0572) — the preference routes' `--preference-any-person`, for
   * the inbox. Mutually exclusive with `readStateRoles`; mounts the read-state routes.
   */
  readonly readStateAnyPerson: boolean;
  /**
   * Roles permitted to assert `source=system_backfill` on the watermark route (repeatable; default
   * none ⇒ nobody).
   *
   * **Additive on top of `--read-state-role`, not a substitute** — a backfill role that is not also
   * granted there is refused by the base grant first, which is the fail-closed order. A backfill
   * marks an entire backlog read in one call, so it is in ADR-0313's class and is recorded before
   * the write; it therefore also requires an audit emitter, i.e. `--store pg`.
   */
  readonly readStateBackfillRoles: readonly string[];
  /**
   * Roles granted the GDPR Article 15/20 export, `POST /v1/meta/subject-access/export` (ADR-0488).
   * Repeatable; empty mounts nothing. Needs a Postgres store, because each export is recorded in
   * `meta.audit_log` before it is served, and `--credential-login`, because the recorded identifier is
   * a digest keyed by the credential pepper.
   */
  readonly subjectAccessRoles: readonly string[];
  /** Rows one export reads at most, `null` for the default. Refused outside 100..100000. */
  readonly subjectAccessCeiling: number | null;
  /**
   * Whether a subject access request may be an erasure (GDPR Art. 17, ADR-0615): one person's records
   * deleted, anonymised or retained as their entities declare, with a signed proof anchored in the
   * audit chain. Needs `--subject-access-role` (the same grant), and at boot an audit chain key.
   */
  readonly subjectErasure: boolean;
  /**
   * How often the sweep that deletes records an erasure kept under an obligation runs once the
   * obligation's period ends (ADR-0621), in milliseconds; `null` for the hourly default. Only with
   * `--subject-erasure`. At least 1000.
   */
  readonly subjectErasureRetentionSweepMs: number | null;
  /**
   * Roles granted the unusual-entries review, `GET /v1/meta/unusual-entries` and its AI narrative
   * (ADR-0499). Repeatable; empty mounts nothing. The grant is who may run the scan: every row it
   * reads is read through the caller's own entity and field grants, so it widens nothing.
   */
  readonly unusualEntriesRoles: readonly string[];
  /** Rows one entity read takes at most, `null` for the default. Refused outside 100..100000. */
  readonly unusualEntriesCeiling: number | null;
  /**
   * Hours between scheduled unusual-entries scans, `null` for none (ADR-0500). The scan reads as
   * `--job-actor-role` and notifies holders of the review roles once per set of findings.
   * Refused outside 1..168, without `--unusual-entries-role`, and without a Postgres store.
   */
  readonly unusualEntriesScanHours: number | null;
  /**
   * Days between reminders about a payroll sign-in link that stays stale (ADR-0661), `null` for the
   * default of 7. Refused outside 1..365.
   */
  readonly payrollLinkReminderDays: number | null;
  /**
   * Mount the spreadsheet import routes, `POST /v1/meta/import/{analyze,suggest,preview}`
   * (ADR-0497). None of them writes: rows are written by the person's own create requests.
   */
  readonly recordImport: boolean;
  /** Maximum queryable time range in days; null uses the route default. */
  readonly auditReadMaxRangeDays: number | null;
  /** Expose the tenant-schema survey and erasure under /v1/platform/tenants/{id} — the step that makes a tenant deletion true, since ADR-0314's per-tenant schema was never removed (needs --store pg + --audit-chain-config). */
  readonly tenantErasureRoutes: boolean;
  /** Roles permitted to survey and erase a tenant's schema (repeatable; default none ⇒ nobody). Four-eyes is enforced separately: the caller may not be the approver. */
  readonly tenantErasureRoles: readonly string[];
  /** Expose the GDPR Article 17 deletion flow under /v1/platform/tenants/{id}/delete — erase, attest, assemble, anchor and store a tombstone in ONE transaction, then retire the tenant row (needs --store pg + --audit-chain-config). The only route that reaches the `deleted` state. */
  readonly tenantDeletionRoutes: boolean;
  /** Roles permitted to delete a tenant (repeatable; default none ⇒ nobody). Separate from the erasure's grant: erasing a schema is a step this contains. */
  readonly tenantDeletionRoles: readonly string[];
  /** Roles permitted to read a tenant's tombstones (repeatable; defaults to the delete roles). Separable so an auditor can read receipts without being able to delete. */
  readonly tenantTombstoneReadRoles: readonly string[];
  /** Expose the GDPR deletion-request handle under /v1/platform/deletion-requests — submit, verify, reject and poll, so a caller holds a handle instead of an open connection while a large tenant's deletion runs (needs --store pg + --audit-chain-config). */
  readonly deletionRequestRoutes: boolean;
  /** Roles permitted to submit a deletion request (repeatable; default none ⇒ nobody). */
  readonly deletionRequestSubmitRoles: readonly string[];
  /** Roles permitted to verify or reject one (repeatable; default none ⇒ nobody). Separate from submitting: the verifier may not be the submitter. */
  readonly deletionRequestVerifyRoles: readonly string[];
  /** Roles permitted to poll a request handle (repeatable; defaults to the submit and verify roles together). */
  readonly deletionRequestReadRoles: readonly string[];
  /** Roles permitted to list stranded requests and reconcile one (repeatable; default none ⇒ nobody). Its own grant: the verdict comes from evidence, but authorising the inference from an absence of evidence is a judgement. */
  readonly deletionRequestReconcileRoles: readonly string[];
  /** How long a request must be `in_progress` before an absence of evidence is read as "never committed" (ms, default 3600000). Presence of evidence is conclusive at any age. */
  readonly deletionStrandedAfterMs: number | null;
  /** JSON escalation config ({severity?, category?, declaredBy?, severityByDefect?, alertPolicy}) — declares a sev1 and pages when a deletion proof does not verify, which is the one tamper the forensic chain cannot see. */
  readonly deletionEscalationConfig: string | null;
  /**
   * The deployment's `DeletionCapabilities`, as a JSON file (ADR-0328).
   *
   * Required by the deletion flow rather than defaulted, because every default is wrong: `absent`
   * for the unimplemented subsystems signs a proof that is silent about four places a tenant's data
   * may still be, and that silence is exactly what ADR-0317 refused. It replaced a field read from
   * the **request body** with `[]` as its default, so a remote caller chose how much of the
   * deployment the proof covered.
   */
  readonly deletionCapabilities: string | null;
  /**
   * The same six-value declaration, stated inline through repeatable `--deletion-capability`
   * `<subsystem>=<disposition>` pairs, or null when none was passed.
   *
   * A second route and not a replacement: the file keeps working and the two are mutually
   * exclusive, because two configs for one declaration is the precedence question again and this
   * declaration decides the reach of a cryptographic proof. The inline route exists because the
   * file had **no route at all** on a shipped deployment — the `api` service declares no
   * `volumes:` key, so the only way a file reached the container was a commit baked into an image
   * layer, which costs a full `pnpm install && pnpm -r build` to change one word. Inline, the
   * declaration is in `docker-compose.yml` where a diff shows it and
   * `deployment-defaults.test.ts` can fence it; a mounted file's content is outside every
   * workspace rule and every test by construction.
   */
  readonly deletionCapabilityDeclarations: Readonly<Record<string, string>> | null;
  /**
   * Whether a verified Article 17 request erases one data subject or the whole tenant.
   *
   * REQUIRED by the deletion runner, and there is no default because neither value is safe to
   * assume: `tenant` destroys every subject's data when one person asks, which is honest only where
   * a tenant is one subject, and the alternative is refused at parse because nothing can perform it.
   * Before this the runner hardcoded `data_subject_erasure` over a tenant-wide erasure, so the
   * question was answered — wrongly, and in the signed proof.
   */
  readonly deletionSubjectScope: "tenant" | null;
  /** Run the reverse-direction audit (completed requests whose proof no longer stands up) every Nth deletion-runner tick. Default 0 = never; it re-hashes every completed request's tombstone, so it is far more expensive than the forward pass. */
  readonly deletionAuditEveryTicks: number | null;
  /**
   * How many consecutive non-advancing tombstone-sweep attempts make a stall (default 3).
   *
   * `stallAfterAttempts` has existed on the scheduler since ADR-0329 with no flag reaching it, so
   * every deployment ran on the hardcoded default. Worth exposing now that a stall declares an
   * incident rather than only logging. The scheduler reads a malformed value as the **default, not
   * off** — the opposite of `deletionAuditEveryTicks`, because there "off" is the status quo and
   * here "off" is the silence this exists to end — so refusing it here is belt-and-braces.
   */
  readonly deletionSweepStallAfter: number | null;
  /**
   * How many days before an Article 12(3) deadline a still-unanswered request becomes a finding
   * (default 7, ADR-0387).
   *
   * The one policy in that increment nothing else can set: the cadence is derived from the runner's
   * interval and needs no flag, while this decides *which* requests the sweep reports and would
   * otherwise be a constant in a package an operator cannot edit. It moves the warning horizon
   * only — a breach is a breach at any setting — and every finding names the horizon it was judged
   * under, so a report read later cannot be ambiguous about which value produced it.
   */
  readonly deletionWarningDays: number | null;
  /** Days from submission to the Article 12(3) deadline (default 30, cap 90). Set per deployment rather than per request. */
  readonly deletionRequestDeadlineDays: number | null;
  /** Run verified deletion requests out of band every N ms (needs --tenant-deletion-routes' wiring). Off unless set; the first tick is one interval after boot, never at boot. */
  readonly deletionRunnerMs: number | null;
  /** The actor unattended deletions execute as (default `system:deletion-runner`). */
  readonly deletionRunnerExecutedBy: string | null;
  /**
   * Days a verified deletion request waits before the runner may execute it (default
   * `DEFAULT_DELETION_GRACE_DAYS`, 0 to run at the next tick). The wait is the window in which a
   * verify can still be rejected — the cancellation — and it yields to the Article 12(3) deadline,
   * so it can never cause a breach.
   */
  readonly deletionGraceDays: number;
  /** Requests the runner may take per tick (default 5). Each one is a whole tenant's data. */
  readonly deletionRunnerBatchSize: number | null;
  /**
   * Mount `/v1/files` over the object storage `OBJECT_STORAGE_*` configures (ADR-0487). Needs a
   * Postgres store. Without it a `file` field refuses every value, since no upload can exist.
   */
  readonly fileRoutes: boolean;
  /** The largest upload `/v1/files` presigns, in bytes (default `DEFAULT_FILE_MAX_BYTES`). */
  readonly fileMaxBytes: number | null;
  /** The content types `/v1/files` accepts; empty means `DEFAULT_FILE_CONTENT_TYPES`. */
  readonly fileContentTypes: readonly string[];
  /** How long a presigned upload or download URL lives (default `DEFAULT_FILE_URL_TTL_SECONDS`). */
  readonly fileUrlTtlSeconds: number | null;
  /** Maximum buffered request body, as bytes or a size like 25mb (default 10mb, floor 1kb, ceiling 1gb). */
  readonly maxRequestBodyBytes: number | null;
  /**
   * Overrides of the serving pool's bounds and per-session limits (`SERVING_POOL_SETTINGS` in
   * `@crossengin/kernel-pg`); a key absent here takes that default. Only the serving connection
   * reads these — migrate and the operator subcommands run unbounded on purpose.
   */
  readonly pgPool: Partial<PgPoolSettings>;
  /**
   * Overrides of the HTTP listener's bounds and the shutdown grace (`DEFAULT_HTTP_LISTENER_SETTINGS`
   * in `http-listener.ts`); a key absent here takes that default.
   */
  readonly httpListener: Partial<HttpListenerSettings>;
  /**
   * Per-route body-size overrides as `<path-prefix>=<size>` (repeatable), longest prefix winning.
   *
   * ADR-0312 left "a per-route or per-tenant request-body limit is unaddressed". The cost of one
   * number is that it must be the **largest legitimate body in the deployment**, which then applies
   * to every cheap endpoint — so the real point of this is that `--max-request-body` can finally be
   * set *small*, with the few large routes named. A **per-tenant** limit is deliberately not here:
   * the tenant comes from the credential and resolving one means verifying a JWT, which is a
   * gateway pipeline stage running after the body is read (ADR-0331).
   */
  readonly maxRequestBodyRoutes: readonly { readonly prefix: string; readonly bytes: number }[];
  readonly defaultScheme: "http" | "https";
  readonly help: boolean;
  readonly version: boolean;
}

export class CliUsageError extends Error {}

const DEFAULT_PORT = 8787;
/** ADR-0623: a definition published after boot is seen within a minute. */
export const DEFAULT_WORKFLOW_DEFINITION_RELOAD_MS = 60_000;

/** One of the `--access-request-*` integer bounds; out of range is refused, never clamped. */
export function parseBoundedAccessRequestInt(
  flag: string,
  raw: string,
  min: number,
  max: number,
): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !Number.isInteger(n) || n < min || n > max) {
    throw new CliUsageError(
      `invalid ${flag}: ${raw} (integer ${min.toString()}..${max.toString()}; refused rather than clamped)`,
    );
  }
  return n;
}

/**
 * Refused and never clamped (ADR-0332): a floor of 1 is the defect restated, and raising it for the
 * operator would leave the deployment believing it had configured something it had not.
 */
export function parseMinPasswordLength(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_MIN_PASSWORD_LENGTH || n > MAX_PASSWORD_LENGTH) {
    throw new CliUsageError(
      `invalid --min-password-length: ${raw} (integer ${MIN_MIN_PASSWORD_LENGTH.toString()}..` +
        `${MAX_PASSWORD_LENGTH.toString()}; a lower floor is refused rather than raised for you)`,
    );
  }
  return n;
}

function takeValue(arg: string, next: string | undefined, flag: string): string {
  if (arg.includes("=")) return arg.slice(arg.indexOf("=") + 1);
  if (next === undefined) throw new CliUsageError(`flag ${flag} requires a value`);
  return next;
}

function isInline(arg: string): boolean {
  return arg.includes("=");
}

/**
 * Parses `operate-server` argv into `ServeOptions`. Supports `--flag value` and
 * `--flag=value`; `--api-key` repeats. Validation of mutual requirements
 * (exactly one manifest source, port range) happens here so the bin is a thin
 * dispatcher.
 */
export function parseServeArgs(argv: readonly string[]): ServeOptions {
  let port = DEFAULT_PORT;
  let metricsPort: number | null = null;
  let metricsHost: string | null = null;
  let otlpEndpoint: string | null = null;
  let incomingTraceparent: IncomingTraceparentPolicy | null = null;
  let outboundTraceparent: OutboundTraceparentPolicy | null = null;
  let pack: string | null = null;
  let manifestPath: string | null = null;
  let store: StoreKind = "memory";
  let allowPlaintextPhi = false;
  let allowCursorDisclosure = false;
  let acceptPlaintextCursors = false;
  let allowUncoveredSettlement = false;
  let allowDanglingReferences = false;
  let segregationOfDuties = false;
  let columnKeyMode: ColumnKeyMode = "derived";
  let columnKeyTtlMs: number | null = null;
  let columnKeySurveyCeiling = PER_TENANT_SURVEY_CEILING;
  let schema: string | null = null;
  let defaultScheme: "http" | "https" = "http";
  const apiKeys: string[] = [];
  const hmacKeys: string[] = [];
  const mtlsClients: string[] = [];
  let trustedEdgeClientCert = false;
  const jwksKeys: string[] = [];
  let jwksFile: string | null = null;
  let jwksUrl: string | null = null;
  let jwksRefreshMs: number | null = null;
  let jwtIssuer: string | null = null;
  let jwtAudience: string | null = null;
  const jwtOptionalClaims: string[] = [];
  let credentialLogin = false;
  let sessionTokenTtl: number | null = null;
  let loginLockoutAttempts: number | null = null;
  let minPasswordLength: number | null = null;
  let allowWeakApiKeys = false;
  let idpPlatformRoles = false;
  let loginLockoutSeconds: number | null = null;
  let licenseFile: string | null = null;
  let licenseKey: string | null = null;
  let stripeWebhookSecret: string | null = null;
  let stripeEntitlementGate = false;
  // ADR-0524 – ADR-0526 (module billing).
  let moduleBilling = false;
  let aiOverageCeilingUsd: number | null = null;
  let planCatalogFile: string | null = null;
  let stripeApiKey: string | null = null;
  let billingPortalReturnUrl: string | null = null;
  let scheduleMs: number | null = null;
  const scheduleTenants: string[] = [];
  let scheduleAllTenants = false;
  let pruneLinksMs: number | null = null;
  let notificationDrainMs: number | null = null;
  let bounceWebhook = false;
  let bounceTransientHours: number | null = null;
  let bounceFaxObservations = false;
  let bounceFaxSuppressAfter: number | null = null;
  let bounceFaxWindowHours: number | null = null;
  const notificationAdminRoles: string[] = [];
  const notificationAuditRoles: string[] = [];
  let emitEntityEvents = false;
  let eventPrefix: string | null = null;
  let enableJobInvoke = false;
  const jobInvokeRoles: string[] = [];
  const workflowCancelRoles: string[] = [];
  let workflowWorkers = false;
  let workflowWorkerConfig: string | null = null;
  let workflowDeferActivities = false;
  let workflowDefinitionReloadMs: number | null | undefined;
  const rateLimitPolicySpecs: string[] = [];
  let rateLimitDefaultPolicyId: string | null = null;
  let idempotencyStoreKind: string | null = null;
  let retentionSweep = false;
  const retentionSpecs: string[] = [];
  let gatewayCaptureRate: string | null = null;
  const gatewayCaptureOperations: string[] = [];
  let platformUserRoutes = false;
  const platformUserRoles: string[] = [];
  const credentialAdminRoles: string[] = [];
  const incidentRoles: string[] = [];
  let oidcLogin = false;
  let oidcRedirectUri: string | null = null;
  const oidcAdminRoles: string[] = [];
  let samlSso = false;
  let samlSpBaseUrl: string | null = null;
  const samlAdminRoles: string[] = [];
  let accessRequestRoutes = false;
  let careers = false;
  let accessRequestMaxPending: number | null = null;
  let accessRequestTtlHours: number | null = null;
  let accessRequestRetentionDays: number | null = null;
  let accessRequestRole: string | null = null;
  let preferenceRoutes = false;
  const preferenceRoles: string[] = [];
  let preferenceAnyPerson = false;
  const preferenceAdminRoles: string[] = [];
  let flagRoutes = false;
  let flagEnvironment: ServeOptions["flagEnvironment"] = null;
  const flagEvaluateRoles: string[] = [];
  const flagAdminRoles: string[] = [];
  const agentAdminRoles: string[] = [];
  let agentRuns = false;
  let teamChat = false;
  let scim = false;
  const scimAdminRoles: string[] = [];
  let reportBuilder = false;
  let recordSearch = false;
  let recordSearchRateLimitSpec: string | null = null;
  let recordSearchRateLimitPolicyId: string | null = null;
  let reportBuilderInMemory = false;
  let reportSchedules = false;
  let reportRunRetentionDays: number | null = null;
  let reportWebhookRetentionDays: number | null = null; // ADR-0647
  let reportScheduleTickMs: number | null = null;
  let agentProposalTtlHours = 168;
  let tenantStatusGateFlag: "on" | "off" | null = null;
  let tenantStatusTtlMs: number | null = null;
  let preAuthRateLimit: PreAuthLimitPolicy | null = null;
  const jobInvokeActionRoles: string[] = [];
  let packCatalogFile: string | null = null;
  let marketplaceAuthoring = false;
  const packPublisherKeys: string[] = [];
  let marketplacePlatformVersion: string | null = null;
  let marketplaceTenancy: MarketplaceTenancy | null = null;
  let marketplaceTenancyRevisitMs: number | null = null;
  const packAdminRoles: string[] = [];
  let region: string | null = null;
  let residencyFile: string | null = null;
  let residencyStore = false;
  let sloConfig: string | null = null;
  let sloDefaults = false;
  let sloDefaultsOverride: string | null = null;
  let drReadinessConfig: string | null = null;
  let accessReviewsConfig: string | null = null;
  let accessReviewsLiveGrants = false;
  let certificationConfig: string | null = null;
  let auditChainConfig: string | null = null;
  let checkpointConfig: string | null = null;
  let integrityProofConfig: string | null = null;
  let checkpoints = false;
  let integrityProof = false;
  let integrityProofFullEvery: number | null = null;
  let auditSamplingRefreshMs: number | null = null;
  let platformAdmin = false;
  const platformAdminRoles: string[] = [];
  const adminRoles: string[] = [];
  const jobActorRoles: string[] = [];
  const fxRatesSources: FxRatesSourceName[] = [];
  let fxRatesUrl: string | null = null;
  let fxRatesOpenExchangeRatesUrl: string | null = null;
  let fxUsdPegsBuiltin = false;
  const fxUsdPegs: UsdPeg[] = [];
  let aiDesign = false;
  const aiDesignRoles: string[] = [];
  let perTenantManifests = false;
  let industryPacks = false;
  let einvoicing = false; // E-invoicing (ADR-0530, ADR-0531)
  let trackTrace = false; // Drug track-and-trace (ADR-0543)
  const trackTraceRoles: string[] = []; // Drug track-and-trace (ADR-0543)
  let trackTraceDrainMs = 60_000; // Drug track-and-trace (ADR-0543)
  let paymentGatewaySync = false; // ADR-0604
  const shipmentTracking: ("dhl" | "fedex" | "ups")[] = []; // ADR-0604, ADR-0622
  let shipmentTrackingPerRun: number | null = null; // ADR-0604
  let bankFeeds = false; // Bank feeds (ADR-0616)
  const bankFeedAdminRoles: string[] = []; // Bank feeds (ADR-0616)
  let bankFeedRevocationSweepMs: number | null = null; // ADR-0660
  let integrations = false; // Outbound integrations (ADR-0567)
  let messageSenders = false; // A company's own email domain and SMS sender (ADR-0587)
  let integrationsDrainMs = 5_000; // Outbound integrations (ADR-0567)
  let integrationsRetentionDays = 30; // Delivery-log retention (ADR-0574)
  let integrationsAllowLoopback = false; // Outbound integrations (ADR-0567)
  let consoleUrl: string | null = null; // Outbound integrations (ADR-0567)
  let aiModel: string | null = null;
  let manifestRefreshMs: number | null = null;
  let aiMaxUsdPerMonth: number | null = null;
  let designReview = false;
  let integrityVerdictRoutes = false;
  const integrityVerdictPlatformRoles: string[] = [];
  const integrityVerdictTenantRoles: string[] = [];
  const designReviewRoles: string[] = [];
  let requireDesignReview = false;
  let allowDesignSelfApproval = false;
  let meteringConfig: string | null = null;
  let stripeUsageSyncConfig: string | null = null;
  let aiMaxRequestDollars: number | null = null;
  const aiFeatureCeilings: string[] = [];
  let aiProviderTimeoutMs: number | null = null;
  let aiMaxOutputTokens: number | null = null;
  let aiModelPrice: DeclaredModelPrice | null = null;
  let allowUnpricedModel = false;
  let aiDocumentExtractionVendor = false;
  let aiProviderRef: string | null = null;
  let aiTenantPseudonym: AiTenantPseudonymMode = DEFAULT_AI_TENANT_PSEUDONYM_MODE;
  let aiTenantPseudonymGiven = false;
  let notificationTemplateRoutes = false;
  const notificationTemplateAuthorRoles: string[] = [];
  const notificationTemplateApproverRoles: string[] = [];
  const notificationTemplateUnconditionalRoles: string[] = [];
  let auditReadRoutes = false;
  const auditReadTenantRoles: string[] = [];
  const auditReadPlatformRoles: string[] = [];
  const auditReadSensitiveRoles: string[] = [];
  const auditReadSensitiveClasses: Record<string, string[]> = {};
  const sensitiveFieldRoles: string[] = [];
  const abacPolicies: string[] = [];
  const sensitiveFieldClasses: Record<string, string[]> = {};
  let classifiedWriteMask = false;
  let auditReadMaxRangeDays: number | null = null;
  let readStateRoutes = false;
  const readStateRoles: string[] = [];
  let readStateAnyPerson = false;
  const readStateBackfillRoles: string[] = [];
  const subjectAccessRoles: string[] = [];
  let subjectAccessCeiling: number | null = null;
  let subjectErasure = false;
  let subjectErasureRetentionSweepMs: number | null = null;
  const unusualEntriesRoles: string[] = [];
  let unusualEntriesCeiling: number | null = null;
  let unusualEntriesScanHours: number | null = null;
  let payrollLinkReminderDays: number | null = null;
  let recordImport = false;
  let tenantErasureRoutes = false;
  const tenantErasureRoles: string[] = [];
  let tenantDeletionRoutes = false;
  const tenantDeletionRoles: string[] = [];
  const tenantTombstoneReadRoles: string[] = [];
  let deletionRequestRoutes = false;
  const deletionRequestSubmitRoles: string[] = [];
  const deletionRequestVerifyRoles: string[] = [];
  const deletionRequestReadRoles: string[] = [];
  const deletionRequestReconcileRoles: string[] = [];
  let deletionStrandedAfterMs: number | null = null;
  let deletionEscalationConfig: string | null = null;
  let deletionCapabilities: string | null = null;
  const deletionCapabilityDeclarations: Record<string, string> = {};
  let deletionSubjectScope: "tenant" | null = null;
  let deletionAuditEveryTicks: number | null = null;
  let deletionWarningDays: number | null = null;
  let deletionSweepStallAfter: number | null = null;
  let deletionRequestDeadlineDays: number | null = null;
  let deletionRunnerMs: number | null = null;
  let deletionRunnerExecutedBy: string | null = null;
  let deletionGraceDays: number = DEFAULT_DELETION_GRACE_DAYS;
  let deletionRunnerBatchSize: number | null = null;
  let maxRequestBodyBytes: number | null = null;
  let fileRoutes = false;
  let fileMaxBytes: number | null = null;
  const fileContentTypes: string[] = [];
  let fileUrlTtlSeconds: number | null = null;
  const pgPool: { -readonly [K in keyof PgPoolSettings]?: number } = {};
  const httpListener: { -readonly [K in keyof HttpListenerSettings]?: number } = {};
  const maxRequestBodyRouteSpecs: string[] = [];
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    const consumed = (): number => (isInline(arg) ? 0 : 1);
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--version" || arg === "-v") {
      version = true;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const raw = takeValue(arg, next, "--port");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new CliUsageError(`invalid --port: ${raw}`);
      }
      port = n;
      i += consumed();
    } else if (arg === "--metrics-port" || arg.startsWith("--metrics-port=")) {
      const raw = takeValue(arg, next, "--metrics-port");
      const n = Number(raw);
      if (!/^[0-9]+$/.test(raw) || !Number.isInteger(n) || n > 65535) {
        throw new CliUsageError(`invalid --metrics-port: ${raw}`);
      }
      if (metricsPort !== null) throw new CliUsageError("--metrics-port given more than once");
      metricsPort = n;
      i += consumed();
    } else if (arg === "--metrics-host" || arg.startsWith("--metrics-host=")) {
      const raw = takeValue(arg, next, "--metrics-host");
      // An address literal or `localhost`, never a name to resolve: what the listener binds to must
      // be decided by the flag and not by whatever DNS answers at boot.
      if (raw !== "localhost" && isIP(raw) === 0) {
        throw new CliUsageError(
          `invalid --metrics-host: ${raw} (an IPv4 or IPv6 address, or localhost)`,
        );
      }
      if (metricsHost !== null) throw new CliUsageError("--metrics-host given more than once");
      metricsHost = raw;
      i += consumed();
    } else if (arg === "--otlp-endpoint" || arg.startsWith("--otlp-endpoint=")) {
      const raw = takeValue(arg, next, "--otlp-endpoint");
      try {
        resolveOtlpTracesUrl(raw);
      } catch (err) {
        throw new CliUsageError(
          err instanceof OtlpConfigError ? err.message : `invalid --otlp-endpoint`,
        );
      }
      if (otlpEndpoint !== null) throw new CliUsageError("--otlp-endpoint given more than once");
      otlpEndpoint = raw;
      i += consumed();
    } else if (arg === "--incoming-traceparent" || arg.startsWith("--incoming-traceparent=")) {
      const raw = takeValue(arg, next, "--incoming-traceparent");
      if (!(INCOMING_TRACEPARENT_POLICIES as readonly string[]).includes(raw))
        throw new CliUsageError(
          `invalid --incoming-traceparent: ${raw} (${INCOMING_TRACEPARENT_POLICIES.join(" | ")})`,
        );
      if (incomingTraceparent !== null)
        throw new CliUsageError("--incoming-traceparent given more than once");
      incomingTraceparent = raw as IncomingTraceparentPolicy;
      i += consumed();
    } else if (arg === "--outbound-traceparent" || arg.startsWith("--outbound-traceparent=")) {
      const raw = takeValue(arg, next, "--outbound-traceparent");
      if (!(OUTBOUND_TRACEPARENT_POLICIES as readonly string[]).includes(raw))
        throw new CliUsageError(
          `invalid --outbound-traceparent: ${raw} (${OUTBOUND_TRACEPARENT_POLICIES.join(" | ")})`,
        );
      if (outboundTraceparent !== null)
        throw new CliUsageError("--outbound-traceparent given more than once");
      outboundTraceparent = raw as OutboundTraceparentPolicy;
      i += consumed();
    } else if (arg === "--pack" || arg.startsWith("--pack=")) {
      pack = takeValue(arg, next, "--pack");
      i += consumed();
    } else if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      manifestPath = takeValue(arg, next, "--manifest");
      i += consumed();
    } else if (arg === "--store" || arg.startsWith("--store=")) {
      const raw = takeValue(arg, next, "--store");
      if (raw !== "memory" && raw !== "pg" && raw !== "pg-columns") {
        throw new CliUsageError(`invalid --store: ${raw} (memory|pg|pg-columns)`);
      }
      store = raw;
      i += consumed();
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      schema = takeValue(arg, next, "--schema");
      i += consumed();
    } else if (arg === "--scheme" || arg.startsWith("--scheme=")) {
      const raw = takeValue(arg, next, "--scheme");
      if (raw !== "http" && raw !== "https")
        throw new CliUsageError(`invalid --scheme: ${raw} (http|https)`);
      defaultScheme = raw;
      i += consumed();
    } else if (arg === "--api-key" || arg.startsWith("--api-key=")) {
      apiKeys.push(takeValue(arg, next, "--api-key"));
      i += consumed();
    } else if (arg === "--hmac-key" || arg.startsWith("--hmac-key=")) {
      {
        // Validated here as well as at boot, for `--jwks-key`'s stated reason: the parser can answer
        // with a usage error and the help text (exit 2) where `resolveRequestSigning` can only
        // report an absence, and `parseHmacKeySpec` is pure so there is nothing to defer.
        const spec = takeValue(arg, next, "--hmac-key");
        try {
          parseHmacKeySpec(spec);
        } catch (err) {
          throw new CliUsageError(err instanceof Error ? err.message : String(err));
        }
        hmacKeys.push(spec);
      }
      i += consumed();
    } else if (arg === "--mtls-client" || arg.startsWith("--mtls-client=")) {
      {
        // Validated here as well as at boot, for `--hmac-key`'s stated reason: the parser can answer
        // with a usage error and the help text (exit 2) where `resolveMtlsClients` can only report an
        // absence, and `parseMtlsClientSpec` is pure so there is nothing to defer. It is the one of
        // the three credential specs whose first field has a *shape* to check, so this is also where
        // an unmatchable enrolment is caught rather than accepted into a registry that cannot fire.
        const spec = takeValue(arg, next, "--mtls-client");
        try {
          parseMtlsClientSpec(spec);
        } catch (err) {
          throw new CliUsageError(err instanceof Error ? err.message : String(err));
        }
        mtlsClients.push(spec);
      }
      i += consumed();
    } else if (arg === "--trusted-edge-client-cert") {
      trustedEdgeClientCert = true;
    } else if (arg === "--jwks-key" || arg.startsWith("--jwks-key=")) {
      {
        // Validated here as well as at boot, and that is not redundancy: the parser can answer
        // with a usage error and the help text (exit 2), where `resolveJwtConfig` can only throw.
        // `parseJwksKeySpec` is pure, so there is no reason to defer it -- and until this
        // increment nothing validated the value at all, so a typo'd key booted cleanly and turned
        // every Bearer request into an `invalid_signature` 401 that names nothing.
        const spec = takeValue(arg, next, "--jwks-key");
        try {
          parseJwksKeySpec(spec);
        } catch (err) {
          throw new CliUsageError((err as Error).message);
        }
        jwksKeys.push(spec);
      }
      i += consumed();
    } else if (arg === "--jwks-file" || arg.startsWith("--jwks-file=")) {
      jwksFile = takeValue(arg, next, "--jwks-file");
      i += consumed();
    } else if (arg === "--jwks-url" || arg.startsWith("--jwks-url=")) {
      jwksUrl = takeValue(arg, next, "--jwks-url");
      i += consumed();
    } else if (arg === "--jwks-refresh-ms" || arg.startsWith("--jwks-refresh-ms=")) {
      const raw = takeValue(arg, next, "--jwks-refresh-ms");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000)
        throw new CliUsageError(`invalid --jwks-refresh-ms: ${raw} (>= 1000)`);
      jwksRefreshMs = n;
      i += consumed();
    } else if (arg === "--jwt-issuer" || arg.startsWith("--jwt-issuer=")) {
      jwtIssuer = takeValue(arg, next, "--jwt-issuer");
      i += consumed();
    } else if (arg === "--jwt-optional-claim" || arg.startsWith("--jwt-optional-claim=")) {
      jwtOptionalClaims.push(takeValue(arg, next, "--jwt-optional-claim"));
      i += consumed();
    } else if (arg === "--jwt-audience" || arg.startsWith("--jwt-audience=")) {
      jwtAudience = takeValue(arg, next, "--jwt-audience");
      i += consumed();
    } else if (arg === "--credential-login") {
      credentialLogin = true;
    } else if (arg === "--session-token-ttl" || arg.startsWith("--session-token-ttl=")) {
      const raw = takeValue(arg, next, "--session-token-ttl");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < MIN_SESSION_TOKEN_SECONDS || n > MAX_SESSION_TOKEN_SECONDS) {
        throw new CliUsageError(
          `invalid --session-token-ttl: ${raw} (${MIN_SESSION_TOKEN_SECONDS.toString()}..` +
            `${MAX_SESSION_TOKEN_SECONDS.toString()} seconds)`,
        );
      }
      sessionTokenTtl = n;
      i += consumed();
    } else if (arg === "--login-lockout-attempts" || arg.startsWith("--login-lockout-attempts=")) {
      const raw = takeValue(arg, next, "--login-lockout-attempts");
      const n = Number(raw);
      // Refused and never clamped, which is ADR-0332's rule: a threshold of 1 locks a real user
      // out on one typo, and silently raising it to the floor would leave the deployment believing
      // it had configured something it had not.
      if (!Number.isInteger(n) || n < MIN_LOGIN_LOCKOUT_ATTEMPTS) {
        throw new CliUsageError(
          `invalid --login-lockout-attempts: ${raw} (integer >= ` +
            `${MIN_LOGIN_LOCKOUT_ATTEMPTS.toString()}; a lower threshold locks a real user out on` +
            " a typo, so it is refused rather than raised for you)",
        );
      }
      loginLockoutAttempts = n;
      i += consumed();
    } else if (arg === "--login-lockout-seconds" || arg.startsWith("--login-lockout-seconds=")) {
      const raw = takeValue(arg, next, "--login-lockout-seconds");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < MIN_LOGIN_LOCKOUT_SECONDS) {
        throw new CliUsageError(
          `invalid --login-lockout-seconds: ${raw} (integer >= ` +
            `${MIN_LOGIN_LOCKOUT_SECONDS.toString()})`,
        );
      }
      loginLockoutSeconds = n;
      i += consumed();
    } else if (arg === "--min-password-length" || arg.startsWith("--min-password-length=")) {
      minPasswordLength = parseMinPasswordLength(takeValue(arg, next, "--min-password-length"));
      i += consumed();
    } else if (arg === "--allow-weak-api-keys") {
      allowWeakApiKeys = true;
    } else if (arg === "--idp-platform-roles") {
      idpPlatformRoles = true;
    } else if (arg === "--license" || arg.startsWith("--license=")) {
      licenseFile = takeValue(arg, next, "--license");
      i += consumed();
    } else if (arg === "--license-key" || arg.startsWith("--license-key=")) {
      licenseKey = takeValue(arg, next, "--license-key");
      i += consumed();
    } else if (arg === "--stripe-webhook-secret" || arg.startsWith("--stripe-webhook-secret=")) {
      stripeWebhookSecret = takeValue(arg, next, "--stripe-webhook-secret");
      i += consumed();
    } else if (arg === "--stripe-entitlement-gate") {
      stripeEntitlementGate = true;
    } else if (arg === "--module-billing") {
      moduleBilling = true;
    } else if (arg === "--ai-overage-ceiling-usd" || arg.startsWith("--ai-overage-ceiling-usd=")) {
      const raw = takeValue(arg, next, "--ai-overage-ceiling-usd");
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(n) || n < 0 || n > MAX_AI_OVERAGE_CEILING_USD) {
        throw new CliUsageError(
          `--ai-overage-ceiling-usd must be a number of US dollars from 0 to ${MAX_AI_OVERAGE_CEILING_USD.toString()}, got '${raw}'`,
        );
      }
      aiOverageCeilingUsd = n;
      i += consumed();
    } else if (arg === "--plan-catalog" || arg.startsWith("--plan-catalog=")) {
      planCatalogFile = takeValue(arg, next, "--plan-catalog");
      i += consumed();
    } else if (arg === "--stripe-api-key" || arg.startsWith("--stripe-api-key=")) {
      stripeApiKey = takeValue(arg, next, "--stripe-api-key");
      i += consumed();
    } else if (
      arg === "--billing-portal-return-url" ||
      arg.startsWith("--billing-portal-return-url=")
    ) {
      billingPortalReturnUrl = takeValue(arg, next, "--billing-portal-return-url");
      i += consumed();
    } else if (arg === "--schedule-ms" || arg.startsWith("--schedule-ms=")) {
      const raw = takeValue(arg, next, "--schedule-ms");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000)
        throw new CliUsageError(`invalid --schedule-ms: ${raw} (>= 1000)`);
      scheduleMs = n;
      i += consumed();
    } else if (arg === "--schedule-tenant" || arg.startsWith("--schedule-tenant=")) {
      scheduleTenants.push(takeValue(arg, next, "--schedule-tenant"));
      i += consumed();
    } else if (arg === "--schedule-all-tenants") {
      scheduleAllTenants = true;
    } else if (arg === "--prune-links-ms" || arg.startsWith("--prune-links-ms=")) {
      const raw = takeValue(arg, next, "--prune-links-ms");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000)
        throw new CliUsageError(`invalid --prune-links-ms: ${raw} (>= 1000)`);
      pruneLinksMs = n;
      i += consumed();
    } else if (arg === "--notification-drain-ms" || arg.startsWith("--notification-drain-ms=")) {
      const raw = takeValue(arg, next, "--notification-drain-ms");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000)
        throw new CliUsageError(`invalid --notification-drain-ms: ${raw} (>= 1000)`);
      notificationDrainMs = n;
      i += consumed();
    } else if (arg === "--bounce-webhook") {
      bounceWebhook = true;
    } else if (arg === "--bounce-transient-hours" || arg.startsWith("--bounce-transient-hours=")) {
      const raw = takeValue(arg, next, "--bounce-transient-hours");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1)
        throw new CliUsageError(`invalid --bounce-transient-hours: ${raw} (>= 1)`);
      bounceTransientHours = n;
      i += consumed();
    } else if (arg === "--bounce-fax-observations") {
      bounceFaxObservations = true;
    } else if (
      arg === "--bounce-fax-suppress-after" ||
      arg.startsWith("--bounce-fax-suppress-after=")
    ) {
      const raw = takeValue(arg, next, "--bounce-fax-suppress-after");
      const n = Number(raw);
      // Refused rather than clamped: a threshold of 1 is "suppress on a single detector sample",
      // which is the thing the count exists to avoid — and an operator who typed 1 believes they
      // asked for something supported, so silently raising it imposes a policy they did not choose.
      if (!Number.isInteger(n) || n < MIN_FAX_SUPPRESSION_THRESHOLD) {
        throw new CliUsageError(
          `invalid --bounce-fax-suppress-after: ${raw} (a whole number >= ` +
            `${MIN_FAX_SUPPRESSION_THRESHOLD.toString()}; 1 would suppress on a single detector sample)`,
        );
      }
      bounceFaxSuppressAfter = n;
      i += consumed();
    } else if (
      arg === "--bounce-fax-window-hours" ||
      arg.startsWith("--bounce-fax-window-hours=")
    ) {
      const raw = takeValue(arg, next, "--bounce-fax-window-hours");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new CliUsageError(`invalid --bounce-fax-window-hours: ${raw} (>= 1)`);
      }
      bounceFaxWindowHours = n;
      i += consumed();
    } else if (
      arg === "--notification-admin-role" ||
      arg.startsWith("--notification-admin-role=")
    ) {
      notificationAdminRoles.push(takeValue(arg, next, "--notification-admin-role"));
      i += consumed();
    } else if (
      arg === "--notification-audit-role" ||
      arg.startsWith("--notification-audit-role=")
    ) {
      notificationAuditRoles.push(takeValue(arg, next, "--notification-audit-role"));
      i += consumed();
    } else if (arg === "--emit-entity-events") {
      emitEntityEvents = true;
    } else if (arg === "--event-prefix" || arg.startsWith("--event-prefix=")) {
      eventPrefix = takeValue(arg, next, "--event-prefix");
      i += consumed();
    } else if (arg === "--enable-job-invoke") {
      enableJobInvoke = true;
    } else if (arg === "--job-invoke-role" || arg.startsWith("--job-invoke-role=")) {
      jobInvokeRoles.push(takeValue(arg, next, "--job-invoke-role"));
      i += consumed();
    } else if (arg === "--workflow-cancel-role" || arg.startsWith("--workflow-cancel-role=")) {
      workflowCancelRoles.push(takeValue(arg, next, "--workflow-cancel-role"));
      i += consumed();
    } else if (arg === "--allow-plaintext-phi") {
      allowPlaintextPhi = true;
    } else if (arg === ALLOW_CURSOR_DISCLOSURE_FLAG) {
      allowCursorDisclosure = true;
    } else if (arg === ACCEPT_PLAINTEXT_CURSORS_FLAG) {
      acceptPlaintextCursors = true;
    } else if (arg === ALLOW_UNCOVERED_SETTLEMENT_FLAG) {
      allowUncoveredSettlement = true;
    } else if (arg === "--allow-dangling-references") {
      allowDanglingReferences = true;
    } else if (arg === "--segregation-of-duties") {
      segregationOfDuties = true;
    } else if (arg === COLUMN_KEY_MODE_FLAG || arg.startsWith(`${COLUMN_KEY_MODE_FLAG}=`)) {
      const raw = takeValue(arg, next, COLUMN_KEY_MODE_FLAG);
      if (!(COLUMN_KEY_MODES as readonly string[]).includes(raw)) {
        throw new CliUsageError(
          `${COLUMN_KEY_MODE_FLAG} must be one of ${COLUMN_KEY_MODES.join(" | ")}, got '${raw}'`,
        );
      }
      columnKeyMode = raw as ColumnKeyMode;
      i += consumed();
    } else if (arg === COLUMN_KEY_TTL_FLAG || arg.startsWith(`${COLUMN_KEY_TTL_FLAG}=`)) {
      const raw = takeValue(arg, next, COLUMN_KEY_TTL_FLAG);
      const n = Number(raw);
      // Refused rather than clamped, out of band in either direction: below the floor the cache
      // stops collapsing a cold tenant's concurrent first writes into one provisioning, and above
      // the ceiling a rekey's stale-key window outlasts any plausible maintenance pause. Silently
      // moving it would make the deployment believe a window it did not choose.
      if (!Number.isInteger(n) || n < COLUMN_KEY_TTL_BOUNDS.min || n > COLUMN_KEY_TTL_BOUNDS.max) {
        throw new CliUsageError(
          `${COLUMN_KEY_TTL_FLAG} must be an integer between ${COLUMN_KEY_TTL_BOUNDS.min.toString()}` +
            ` and ${COLUMN_KEY_TTL_BOUNDS.max.toString()} ms, got '${raw}'`,
        );
      }
      columnKeyTtlMs = n;
      i += consumed();
    } else if (
      arg === COLUMN_KEY_SURVEY_CEILING_FLAG ||
      arg.startsWith(`${COLUMN_KEY_SURVEY_CEILING_FLAG}=`)
    ) {
      const raw = takeValue(arg, next, COLUMN_KEY_SURVEY_CEILING_FLAG);
      // `Number("")` is 0 and `Number("1e4")` is 10000, so the digits are required before the
      // number is read: a ceiling is a count an operator types, and a spelling that merely parses
      // is not one. Refused rather than clamped, either way out of band (ADR-0460): below the floor
      // a handful of tenants at the head of the id order decide a whole-deployment refusal, above
      // the ceiling the confined boot outlasts the healthcheck, and moving the value silently would
      // make the boot line state a ceiling the operator did not choose.
      const n = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
      if (
        !Number.isSafeInteger(n) ||
        n < COLUMN_KEY_SURVEY_CEILING_BOUNDS.min ||
        n > COLUMN_KEY_SURVEY_CEILING_BOUNDS.max
      ) {
        throw new CliUsageError(
          `${COLUMN_KEY_SURVEY_CEILING_FLAG} must be an integer between ` +
            `${COLUMN_KEY_SURVEY_CEILING_BOUNDS.min.toString()} and ` +
            `${COLUMN_KEY_SURVEY_CEILING_BOUNDS.max.toString()} tenants, got '${raw}'`,
        );
      }
      columnKeySurveyCeiling = n;
      i += consumed();
    } else if (arg === "--classified-write-mask") {
      classifiedWriteMask = true;
    } else if (
      arg === SENSITIVE_FIELD_ROLE_FLAG ||
      arg.startsWith(`${SENSITIVE_FIELD_ROLE_FLAG}=`)
    ) {
      sensitiveFieldRoles.push(takeValue(arg, next, SENSITIVE_FIELD_ROLE_FLAG));
      i += consumed();
    } else if (arg === ABAC_POLICY_FLAG || arg.startsWith(`${ABAC_POLICY_FLAG}=`)) {
      // Collected raw and parsed in `node.ts` alongside `--api-key`, so one module owns both the
      // grammar and the refusal text an operator reads.
      abacPolicies.push(takeValue(arg, next, ABAC_POLICY_FLAG));
      i += consumed();
    } else if (
      arg === SENSITIVE_FIELD_CLASS_FLAG ||
      arg.startsWith(`${SENSITIVE_FIELD_CLASS_FLAG}=`)
    ) {
      // Deliberately byte-for-byte the grammar of `--audit-read-sensitive-class`, including the
      // empty-role meaning and the refusal of an unknown class: these two declarations describe the
      // same privilege over the same classes on two surfaces, and a reader who learns one must not
      // have to re-learn the other.
      const raw = takeValue(arg, next, SENSITIVE_FIELD_CLASS_FLAG);
      const eq = raw.indexOf("=");
      if (eq < 1) {
        throw new CliUsageError(
          `invalid ${SENSITIVE_FIELD_CLASS_FLAG}: ${raw} (expected <class>=<role>, or <class>= to grant it to nobody)`,
        );
      }
      const cls = raw.slice(0, eq).trim();
      const role = raw.slice(eq + 1).trim();
      // Checked against the real set for the same reason the audit flag checks it: a typo'd class
      // would be accepted, apply to nothing, and leave the wholesale grant quietly reaching the
      // class the operator meant to withhold.
      if (!SENSITIVE_DATA_CLASSIFICATIONS.has(cls as DataClassification)) {
        throw new CliUsageError(
          `invalid ${SENSITIVE_FIELD_CLASS_FLAG}: unknown sensitive class '${cls}' (one of ` +
            `${[...SENSITIVE_DATA_CLASSIFICATIONS].sort().join(", ")})`,
        );
      }
      const bucket = sensitiveFieldClasses[cls] ?? [];
      if (role.length > 0) bucket.push(role);
      sensitiveFieldClasses[cls] = bucket;
      i += consumed();
      // And deliberately **not** `classifiedWriteMask = true`, which is where this parser departs
      // from the audit one (that flag implies `--audit-read-routes`). The declaration says who may
      // see a class; the mask says writes are enforced against it. A deployment declaring a grant
      // to make PHI readable by its clinicians must not silently acquire a write refusal on the 39
      // fields no manifest grants.
    } else if (arg === "--workflow-workers") {
      workflowWorkers = true;
    } else if (arg === "--workflow-worker-config" || arg.startsWith("--workflow-worker-config=")) {
      workflowWorkerConfig = takeValue(arg, next, "--workflow-worker-config");
      i += consumed();
    } else if (arg === "--workflow-defer-activities") {
      workflowDeferActivities = true;
    } else if (
      arg === "--workflow-definition-reload-ms" ||
      arg.startsWith("--workflow-definition-reload-ms=")
    ) {
      const raw = takeValue(arg, next, "--workflow-definition-reload-ms");
      if (workflowDefinitionReloadMs !== undefined)
        throw new CliUsageError("--workflow-definition-reload-ms given more than once");
      // 0 is the explicit "never"; anything else is a cadence of at least a second.
      workflowDefinitionReloadMs =
        raw.trim() === "0"
          ? null
          : parseBoundedAccessRequestInt("--workflow-definition-reload-ms", raw, 1_000, 86_400_000);
      i += consumed();
    } else if (arg === "--rate-limit-policy" || arg.startsWith("--rate-limit-policy=")) {
      rateLimitPolicySpecs.push(takeValue(arg, next, "--rate-limit-policy"));
      i += consumed();
    } else if (
      arg === "--rate-limit-default-policy" ||
      arg.startsWith("--rate-limit-default-policy=")
    ) {
      rateLimitDefaultPolicyId = takeValue(arg, next, "--rate-limit-default-policy");
      i += consumed();
    } else if (arg === "--file-routes") {
      fileRoutes = true;
    } else if (arg === "--file-max-bytes" || arg.startsWith("--file-max-bytes=")) {
      if (fileMaxBytes !== null) throw new CliUsageError("--file-max-bytes given more than once");
      try {
        fileMaxBytes = parseFileMaxBytes(takeValue(arg, next, "--file-max-bytes"));
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
      }
      i += consumed();
    } else if (arg === "--file-content-type" || arg.startsWith("--file-content-type=")) {
      try {
        fileContentTypes.push(parseFileContentType(takeValue(arg, next, "--file-content-type")));
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
      }
      i += consumed();
    } else if (arg === "--file-url-ttl-seconds" || arg.startsWith("--file-url-ttl-seconds=")) {
      if (fileUrlTtlSeconds !== null)
        throw new CliUsageError("--file-url-ttl-seconds given more than once");
      try {
        fileUrlTtlSeconds = parseFileUrlTtlSeconds(takeValue(arg, next, "--file-url-ttl-seconds"));
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
      }
      i += consumed();
    } else if (arg === "--idempotency-store" || arg.startsWith("--idempotency-store=")) {
      idempotencyStoreKind = takeValue(arg, next, "--idempotency-store");
      i += consumed();
    } else if (arg === "--retention-sweep") {
      retentionSweep = true;
    } else if (arg === RETENTION_FLAG || arg.startsWith(`${RETENTION_FLAG}=`)) {
      retentionSpecs.push(takeValue(arg, next, RETENTION_FLAG));
      i += consumed();
    } else if (
      arg === "--gateway-execution-capture" ||
      arg.startsWith("--gateway-execution-capture=")
    ) {
      gatewayCaptureRate = takeValue(arg, next, "--gateway-execution-capture");
      i += consumed();
    } else if (
      arg === "--gateway-execution-capture-operation" ||
      arg.startsWith("--gateway-execution-capture-operation=")
    ) {
      gatewayCaptureOperations.push(takeValue(arg, next, "--gateway-execution-capture-operation"));
      i += consumed();
    } else if (arg === "--platform-user-routes") {
      platformUserRoutes = true;
    } else if (arg === "--platform-user-role" || arg.startsWith("--platform-user-role=")) {
      platformUserRoles.push(takeValue(arg, next, "--platform-user-role"));
      i += consumed();
    } else if (arg === "--credential-admin-role" || arg.startsWith("--credential-admin-role=")) {
      credentialAdminRoles.push(takeValue(arg, next, "--credential-admin-role"));
      i += consumed();
    } else if (arg === "--incident-role" || arg.startsWith("--incident-role=")) {
      incidentRoles.push(takeValue(arg, next, "--incident-role"));
      i += consumed();
    } else if (arg === "--oidc-login") {
      oidcLogin = true;
    } else if (arg === "--oidc-redirect-uri" || arg.startsWith("--oidc-redirect-uri=")) {
      // Refused when repeated rather than last-wins: every tenant's provider registers this exact
      // URL, so which of two values the code exchange sends must not depend on argv order.
      if (oidcRedirectUri !== null) {
        throw new CliUsageError(
          "--oidc-redirect-uri was given twice; pass the web app's callback URL once",
        );
      }
      oidcRedirectUri = takeValue(arg, next, "--oidc-redirect-uri");
      i += consumed();
    } else if (arg === "--oidc-admin-role" || arg.startsWith("--oidc-admin-role=")) {
      oidcAdminRoles.push(takeValue(arg, next, "--oidc-admin-role"));
      i += consumed();
    } else if (arg === "--saml-sso") {
      samlSso = true;
    } else if (arg === "--saml-sp-base-url" || arg.startsWith("--saml-sp-base-url=")) {
      // Refused when repeated rather than last-wins: every tenant's identity provider is configured
      // with URLs derived from this value.
      if (samlSpBaseUrl !== null) {
        throw new CliUsageError(
          "--saml-sp-base-url was given twice; pass the web app's origin once",
        );
      }
      samlSpBaseUrl = takeValue(arg, next, "--saml-sp-base-url");
      i += consumed();
    } else if (arg === "--saml-admin-role" || arg.startsWith("--saml-admin-role=")) {
      samlAdminRoles.push(takeValue(arg, next, "--saml-admin-role"));
      i += consumed();
    } else if (arg === "--access-request-routes") {
      accessRequestRoutes = true;
    } else if (arg === "--careers") {
      careers = true;
    } else if (
      arg === "--access-request-max-pending" ||
      arg.startsWith("--access-request-max-pending=")
    ) {
      accessRequestMaxPending = parseBoundedAccessRequestInt(
        "--access-request-max-pending",
        takeValue(arg, next, "--access-request-max-pending"),
        1,
        10_000,
      );
      i += consumed();
    } else if (
      arg === "--access-request-ttl-hours" ||
      arg.startsWith("--access-request-ttl-hours=")
    ) {
      accessRequestTtlHours = parseBoundedAccessRequestInt(
        "--access-request-ttl-hours",
        takeValue(arg, next, "--access-request-ttl-hours"),
        1,
        720,
      );
      i += consumed();
    } else if (
      arg === "--access-request-retention-days" ||
      arg.startsWith("--access-request-retention-days=")
    ) {
      accessRequestRetentionDays = parseBoundedAccessRequestInt(
        "--access-request-retention-days",
        takeValue(arg, next, "--access-request-retention-days"),
        1,
        3650,
      );
      i += consumed();
    } else if (arg === "--access-request-role" || arg.startsWith("--access-request-role=")) {
      const role = takeValue(arg, next, "--access-request-role").trim();
      if (role === "" || /\s/.test(role)) {
        throw new CliUsageError(
          "invalid --access-request-role: a role name is non-empty and carries no whitespace",
        );
      }
      accessRequestRole = role;
      i += consumed();
    } else if (arg === "--preference-routes") {
      preferenceRoutes = true;
    } else if (arg === "--preference-any-person") {
      preferenceAnyPerson = true;
    } else if (arg === "--preference-role" || arg.startsWith("--preference-role=")) {
      preferenceRoles.push(takeValue(arg, next, "--preference-role"));
      i += consumed();
    } else if (arg === "--preference-admin-role" || arg.startsWith("--preference-admin-role=")) {
      preferenceAdminRoles.push(takeValue(arg, next, "--preference-admin-role"));
      i += consumed();
    } else if (arg === "--flag-routes") {
      flagRoutes = true;
    } else if (arg === "--flag-environment" || arg.startsWith("--flag-environment=")) {
      const value = takeValue(arg, next, "--flag-environment");
      const environment = FLAG_ENVIRONMENTS.find((e) => e === value);
      if (environment === undefined) {
        throw new CliUsageError(
          `--flag-environment must be one of ${FLAG_ENVIRONMENTS.join(", ")}; got ${JSON.stringify(value)}`,
        );
      }
      flagEnvironment = environment;
      i += consumed();
    } else if (arg === "--flag-evaluate-role" || arg.startsWith("--flag-evaluate-role=")) {
      flagEvaluateRoles.push(takeValue(arg, next, "--flag-evaluate-role"));
      i += consumed();
    } else if (arg === "--flag-admin-role" || arg.startsWith("--flag-admin-role=")) {
      flagAdminRoles.push(takeValue(arg, next, "--flag-admin-role"));
      i += consumed();
    } else if (arg === "--agent-admin-role" || arg.startsWith("--agent-admin-role=")) {
      agentAdminRoles.push(takeValue(arg, next, "--agent-admin-role"));
      i += consumed();
    } else if (arg === "--agent-runs") {
      agentRuns = true;
    } else if (arg === "--team-chat") {
      teamChat = true;
    } else if (arg === "--scim") {
      scim = true;
    } else if (arg === "--scim-admin-role" || arg.startsWith("--scim-admin-role=")) {
      scimAdminRoles.push(takeValue(arg, next, "--scim-admin-role"));
      i += consumed();
    } else if (arg === "--report-builder") {
      reportBuilder = true;
    } else if (arg === "--record-search") {
      recordSearch = true;
    } else if (
      arg === "--record-search-rate-limit" ||
      arg.startsWith("--record-search-rate-limit=")
    ) {
      recordSearchRateLimitSpec = takeValue(arg, next, "--record-search-rate-limit");
      i += consumed();
    } else if (
      arg === "--record-search-rate-limit-policy" ||
      arg.startsWith("--record-search-rate-limit-policy=")
    ) {
      recordSearchRateLimitPolicyId = takeValue(arg, next, "--record-search-rate-limit-policy");
      i += consumed();
    } else if (arg === "--report-builder-in-memory") {
      reportBuilderInMemory = true;
    } else if (arg === "--report-schedules") {
      reportSchedules = true;
    } else if (
      arg === "--report-run-retention-days" ||
      arg.startsWith("--report-run-retention-days=")
    ) {
      const raw = takeValue(arg, next, "--report-run-retention-days");
      const n = Number(raw);
      if (!isReportRunRetentionDaysInRange(n)) {
        throw new CliUsageError(
          `--report-run-retention-days must be an integer between ${MIN_REPORT_RUN_RETENTION_DAYS.toString()} and ${MAX_REPORT_RUN_RETENTION_DAYS.toString()}, got '${raw}'`,
        );
      }
      reportRunRetentionDays = n;
      i += consumed();
    } else if (
      arg === "--report-webhook-retention-days" ||
      arg.startsWith("--report-webhook-retention-days=")
    ) {
      const raw = takeValue(arg, next, "--report-webhook-retention-days"); // ADR-0647
      const n = Number(raw);
      // Two days is a slot row's own minimum: a retaken slot must still find the event it queued.
      if (!Number.isInteger(n) || n < DECLARED_SLOT_MIN_KEEP_DAYS || n > 3650) {
        throw new CliUsageError(
          `--report-webhook-retention-days must be an integer between ${DECLARED_SLOT_MIN_KEEP_DAYS.toString()} and 3650, got '${raw}'`,
        );
      }
      reportWebhookRetentionDays = n;
      i += consumed();
    } else if (
      arg === "--report-schedule-tick-ms" ||
      arg.startsWith("--report-schedule-tick-ms=")
    ) {
      const raw = takeValue(arg, next, "--report-schedule-tick-ms");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000 || n > 3_600_000) {
        throw new CliUsageError(
          `--report-schedule-tick-ms must be an integer between 1000 and 3600000, got '${raw}'`,
        );
      }
      reportScheduleTickMs = n;
      i += consumed();
    } else if (
      arg === "--agent-proposal-ttl-hours" ||
      arg.startsWith("--agent-proposal-ttl-hours=")
    ) {
      const raw = takeValue(arg, next, "--agent-proposal-ttl-hours");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 720) {
        throw new CliUsageError(
          `--agent-proposal-ttl-hours must be an integer between 1 and 720, got '${raw}'`,
        );
      }
      agentProposalTtlHours = n;
      i += consumed();
    } else if (arg === "--tenant-status-gate" || arg === "--no-tenant-status-gate") {
      const wanted = arg === "--tenant-status-gate" ? "on" : "off";
      if (tenantStatusGateFlag !== null && tenantStatusGateFlag !== wanted) {
        throw new CliUsageError(
          "--tenant-status-gate and --no-tenant-status-gate contradict each other; pass one",
        );
      }
      tenantStatusGateFlag = wanted;
    } else if (arg === PRE_AUTH_LIMIT_FLAG || arg.startsWith(`${PRE_AUTH_LIMIT_FLAG}=`)) {
      if (preAuthRateLimit !== null) {
        throw new CliUsageError(`${PRE_AUTH_LIMIT_FLAG} given twice; pass it once`);
      }
      const raw = takeValue(arg, next, PRE_AUTH_LIMIT_FLAG);
      try {
        preAuthRateLimit = parsePreAuthLimitPolicy(raw);
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
      }
      i += consumed();
    } else if (arg === "--tenant-status-ttl-ms" || arg.startsWith("--tenant-status-ttl-ms=")) {
      const raw = takeValue(arg, next, "--tenant-status-ttl-ms");
      const n = Number(raw);
      // A floor of a second and a ceiling of five minutes. The floor is because the gate runs on
      // every request and a sub-second TTL turns it into a per-request query; the ceiling is because
      // the value is how long a `pending_deletion` tenant goes on accepting writes after the state
      // changed, and a gate that lags by an hour is not enforcing much.
      if (!Number.isInteger(n) || n < 1000 || n > 300_000) {
        throw new CliUsageError(`invalid --tenant-status-ttl-ms: ${raw} (1000..300000)`);
      }
      tenantStatusTtlMs = n;
      i += consumed();
    } else if (arg === "--job-invoke-action-role" || arg.startsWith("--job-invoke-action-role=")) {
      jobInvokeActionRoles.push(takeValue(arg, next, "--job-invoke-action-role"));
      i += consumed();
    } else if (arg === "--pack-catalog" || arg.startsWith("--pack-catalog=")) {
      packCatalogFile = takeValue(arg, next, "--pack-catalog");
      i += consumed();
    } else if (arg === "--marketplace-authoring") {
      marketplaceAuthoring = true;
    } else if (arg === "--pack-publisher-key" || arg.startsWith("--pack-publisher-key=")) {
      const raw = takeValue(arg, next, "--pack-publisher-key");
      try {
        parsePackPublisherSpec(raw);
      } catch (err) {
        throw new CliUsageError(
          `invalid --pack-publisher-key: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      packPublisherKeys.push(raw);
      i += consumed();
    } else if (
      arg === "--marketplace-platform-version" ||
      arg.startsWith("--marketplace-platform-version=")
    ) {
      const raw = takeValue(arg, next, "--marketplace-platform-version");
      if (!PackCompatibilitySchema.safeParse({ minPlatformVersion: raw }).success) {
        throw new CliUsageError(
          `invalid --marketplace-platform-version: ${raw} (a semver such as 1.4.0)`,
        );
      }
      marketplacePlatformVersion = raw;
      i += consumed();
    } else if (
      arg === "--marketplace-tenancy-revisit-ms" ||
      arg.startsWith("--marketplace-tenancy-revisit-ms=")
    ) {
      const raw = takeValue(arg, next, "--marketplace-tenancy-revisit-ms");
      const ms = Number(raw);
      if (
        !Number.isInteger(ms) ||
        ms < MIN_MARKETPLACE_TENANCY_REVISIT_MS ||
        ms > MAX_MARKETPLACE_TENANCY_REVISIT_MS
      ) {
        throw new CliUsageError(
          `invalid --marketplace-tenancy-revisit-ms: ${raw} (an integer from ${MIN_MARKETPLACE_TENANCY_REVISIT_MS.toString()} to ${MAX_MARKETPLACE_TENANCY_REVISIT_MS.toString()})`,
        );
      }
      marketplaceTenancyRevisitMs = ms;
      i += consumed();
    } else if (arg === "--marketplace-tenancy" || arg.startsWith("--marketplace-tenancy=")) {
      const raw = takeValue(arg, next, "--marketplace-tenancy");
      const tenancy = MARKETPLACE_TENANCIES.find((t) => t === raw);
      if (tenancy === undefined) {
        throw new CliUsageError(
          `invalid --marketplace-tenancy: ${raw} (one of ${MARKETPLACE_TENANCIES.join(", ")})`,
        );
      }
      if (marketplaceTenancy !== null && marketplaceTenancy !== tenancy) {
        throw new CliUsageError("--marketplace-tenancy given twice with different values");
      }
      marketplaceTenancy = tenancy;
      i += consumed();
    } else if (arg === "--pack-admin-role" || arg.startsWith("--pack-admin-role=")) {
      packAdminRoles.push(takeValue(arg, next, "--pack-admin-role"));
      i += consumed();
    } else if (arg === "--region" || arg.startsWith("--region=")) {
      const raw = takeValue(arg, next, "--region");
      if (!(REGIONS as readonly string[]).includes(raw)) {
        throw new CliUsageError(`invalid --region: ${raw} (one of ${REGIONS.join(", ")})`);
      }
      region = raw;
      i += consumed();
    } else if (arg === "--residency-file" || arg.startsWith("--residency-file=")) {
      residencyFile = takeValue(arg, next, "--residency-file");
      i += consumed();
    } else if (arg === "--residency-store") {
      residencyStore = true;
    } else if (arg === "--slo-config" || arg.startsWith("--slo-config=")) {
      sloConfig = takeValue(arg, next, "--slo-config");
      i += consumed();
    } else if (arg === "--slo-defaults") {
      sloDefaults = true;
    } else if (arg === "--slo-defaults-override" || arg.startsWith("--slo-defaults-override=")) {
      sloDefaultsOverride = takeValue(arg, next, "--slo-defaults-override");
      i += consumed();
    } else if (arg === "--dr-readiness-config" || arg.startsWith("--dr-readiness-config=")) {
      drReadinessConfig = takeValue(arg, next, "--dr-readiness-config");
      i += consumed();
    } else if (arg === "--access-reviews-config" || arg.startsWith("--access-reviews-config=")) {
      accessReviewsConfig = takeValue(arg, next, "--access-reviews-config");
      i += consumed();
    } else if (arg === "--access-reviews-live-grants") {
      accessReviewsLiveGrants = true;
    } else if (arg === "--certification-config" || arg.startsWith("--certification-config=")) {
      certificationConfig = takeValue(arg, next, "--certification-config");
      i += consumed();
    } else if (arg === "--audit-chain-config" || arg.startsWith("--audit-chain-config=")) {
      auditChainConfig = takeValue(arg, next, "--audit-chain-config");
      i += consumed();
    } else if (arg === "--checkpoint-config" || arg.startsWith("--checkpoint-config=")) {
      checkpointConfig = takeValue(arg, next, "--checkpoint-config");
      i += consumed();
    } else if (arg === "--integrity-proof-config" || arg.startsWith("--integrity-proof-config=")) {
      integrityProofConfig = takeValue(arg, next, "--integrity-proof-config");
      i += consumed();
    } else if (arg === "--checkpoints") {
      checkpoints = true;
    } else if (arg === "--integrity-proof") {
      integrityProof = true;
    } else if (
      arg === "--integrity-proof-full-every" ||
      arg.startsWith("--integrity-proof-full-every=")
    ) {
      const raw = takeValue(arg, next, "--integrity-proof-full-every");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) {
        throw new CliUsageError(
          `invalid --integrity-proof-full-every: ${raw} (an integer >= 0; 0 never)`,
        );
      }
      integrityProofFullEvery = n;
      i += consumed();
    } else if (
      arg === "--audit-sampling-refresh-ms" ||
      arg.startsWith("--audit-sampling-refresh-ms=")
    ) {
      const raw = takeValue(arg, next, "--audit-sampling-refresh-ms");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000) {
        throw new CliUsageError(`invalid --audit-sampling-refresh-ms: ${raw} (>= 1000)`);
      }
      auditSamplingRefreshMs = n;
      i += consumed();
    } else if (arg === "--platform-admin") {
      platformAdmin = true;
    } else if (arg === "--platform-admin-role" || arg.startsWith("--platform-admin-role=")) {
      platformAdminRoles.push(takeValue(arg, next, "--platform-admin-role"));
      i += consumed();
    } else if (arg === "--admin-role" || arg.startsWith("--admin-role=")) {
      adminRoles.push(takeValue(arg, next, "--admin-role"));
      i += consumed();
    } else if (arg === "--job-actor-role" || arg.startsWith("--job-actor-role=")) {
      jobActorRoles.push(takeValue(arg, next, "--job-actor-role"));
      i += consumed();
    } else if (arg === "--fx-rates-source" || arg.startsWith("--fx-rates-source=")) {
      const raw = takeValue(arg, next, "--fx-rates-source");
      if (!(FX_RATES_SOURCES as readonly string[]).includes(raw)) {
        throw new CliUsageError(
          `--fx-rates-source must be one of ${FX_RATES_SOURCES.join(", ")}, got '${raw}'`,
        );
      }
      if ((fxRatesSources as string[]).includes(raw)) {
        throw new CliUsageError(`--fx-rates-source ${raw} is given twice`);
      }
      fxRatesSources.push(raw as FxRatesSourceName);
      i += consumed();
    } else if (arg === "--fx-rates-url" || arg.startsWith("--fx-rates-url=")) {
      const raw = takeValue(arg, next, "--fx-rates-url");
      try {
        validateFxRatesUrl(raw);
      } catch (err) {
        throw new CliUsageError((err as Error).message);
      }
      fxRatesUrl = raw;
      i += consumed();
    } else if (
      arg === "--fx-rates-openexchangerates-url" ||
      arg.startsWith("--fx-rates-openexchangerates-url=")
    ) {
      const raw = takeValue(arg, next, "--fx-rates-openexchangerates-url");
      try {
        validateFxRatesUrl(raw, "--fx-rates-openexchangerates-url");
      } catch (err) {
        throw new CliUsageError((err as Error).message);
      }
      fxRatesOpenExchangeRatesUrl = raw;
      i += consumed();
    } else if (arg === "--fx-usd-pegs" || arg.startsWith("--fx-usd-pegs=")) {
      const raw = takeValue(arg, next, "--fx-usd-pegs");
      if (raw !== "builtin")
        throw new CliUsageError(`--fx-usd-pegs must be 'builtin', got '${raw}'`);
      fxUsdPegsBuiltin = true;
      i += consumed();
    } else if (arg === "--fx-usd-peg" || arg.startsWith("--fx-usd-peg=")) {
      const raw = takeValue(arg, next, "--fx-usd-peg");
      let peg: UsdPeg;
      try {
        peg = parseUsdPegSpec(raw);
      } catch (err) {
        throw new CliUsageError((err as Error).message);
      }
      if (fxUsdPegs.some((p) => p.code === peg.code)) {
        throw new CliUsageError(
          `--fx-usd-peg ${peg.code} is given twice; which figure applies must not depend on argv order`,
        );
      }
      fxUsdPegs.push(peg);
      i += consumed();
    } else if (arg === "--ai-design") {
      aiDesign = true;
    } else if (arg === "--ai-design-role" || arg.startsWith("--ai-design-role=")) {
      aiDesignRoles.push(takeValue(arg, next, "--ai-design-role"));
      i += consumed();
    } else if (arg === "--per-tenant-manifests") {
      perTenantManifests = true;
    } else if (arg === "--industry-packs") {
      industryPacks = true;
    } else if (arg === "--einvoicing") {
      einvoicing = true; // E-invoicing (ADR-0530, ADR-0531)
    } else if (arg === "--bank-feeds") {
      bankFeeds = true; // Bank feeds (ADR-0616)
    } else if (arg === "--bank-feed-admin-role" || arg.startsWith("--bank-feed-admin-role=")) {
      bankFeedAdminRoles.push(takeValue(arg, next, "--bank-feed-admin-role")); // Bank feeds (ADR-0616)
      i += consumed();
    } else if (
      arg === "--bank-feed-revocation-sweep-ms" ||
      arg.startsWith("--bank-feed-revocation-sweep-ms=")
    ) {
      const raw = takeValue(arg, next, "--bank-feed-revocation-sweep-ms");
      const n = Number(raw);
      if (
        !Number.isInteger(n) ||
        n < BANK_FEED_REVOCATION_SWEEP_MIN_MS ||
        n > BANK_FEED_REVOCATION_SWEEP_MAX_MS
      ) {
        throw new CliUsageError(
          `--bank-feed-revocation-sweep-ms must be an integer from ${String(BANK_FEED_REVOCATION_SWEEP_MIN_MS)} to ${String(BANK_FEED_REVOCATION_SWEEP_MAX_MS)}, got '${raw}'`,
        );
      }
      bankFeedRevocationSweepMs = n;
      i += consumed();
    } else if (arg === "--track-trace") {
      trackTrace = true; // Drug track-and-trace (ADR-0543)
    } else if (arg === "--track-trace-role" || arg.startsWith("--track-trace-role=")) {
      trackTraceRoles.push(takeValue(arg, next, "--track-trace-role")); // Drug track-and-trace (ADR-0543)
      i += consumed();
    } else if (arg === "--track-trace-drain-ms" || arg.startsWith("--track-trace-drain-ms=")) {
      const raw = takeValue(arg, next, "--track-trace-drain-ms"); // Drug track-and-trace (ADR-0543)
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000 || n > 86_400_000) {
        throw new CliUsageError(`invalid --track-trace-drain-ms: ${raw} (1000..86400000)`);
      }
      trackTraceDrainMs = n;
      i += consumed();
    } else if (arg === "--payment-gateway-sync") {
      paymentGatewaySync = true; // ADR-0604
    } else if (arg === "--shipment-tracking" || arg.startsWith("--shipment-tracking=")) {
      const raw = takeValue(arg, next, "--shipment-tracking"); // ADR-0604
      if (raw !== "dhl" && raw !== "fedex" && raw !== "ups")
        throw new CliUsageError(
          `invalid --shipment-tracking: ${raw} (dhl, fedex or ups; repeat the flag for several)`,
        );
      if (shipmentTracking.includes(raw))
        throw new CliUsageError(`--shipment-tracking ${raw} is given twice`);
      shipmentTracking.push(raw);
      i += consumed();
    } else if (
      arg === "--shipment-tracking-per-run" ||
      arg.startsWith("--shipment-tracking-per-run=")
    ) {
      const raw = takeValue(arg, next, "--shipment-tracking-per-run"); // ADR-0604
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 500)
        throw new CliUsageError(`invalid --shipment-tracking-per-run: ${raw} (1..500)`);
      shipmentTrackingPerRun = n;
      i += consumed();
    } else if (arg === "--message-senders") {
      messageSenders = true; // ADR-0587
    } else if (arg === "--integrations") {
      integrations = true; // Outbound integrations (ADR-0567)
    } else if (arg === "--integrations-allow-loopback") {
      integrationsAllowLoopback = true; // Outbound integrations (ADR-0567)
    } else if (arg === "--integrations-drain-ms" || arg.startsWith("--integrations-drain-ms=")) {
      const raw = takeValue(arg, next, "--integrations-drain-ms"); // Outbound integrations (ADR-0567)
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000 || n > 3_600_000) {
        throw new CliUsageError(`invalid --integrations-drain-ms: ${raw} (1000..3600000)`);
      }
      integrationsDrainMs = n;
      i += consumed();
    } else if (
      arg === "--integrations-retention-days" ||
      arg.startsWith("--integrations-retention-days=")
    ) {
      const raw = takeValue(arg, next, "--integrations-retention-days"); // ADR-0574
      const n = Number(raw);
      // Seven days is the floor: a Stripe event retried for up to three days must still find the
      // delivery it queued, or its repeat would queue a second one.
      if (!Number.isInteger(n) || n < 7 || n > 3650) {
        throw new CliUsageError(`invalid --integrations-retention-days: ${raw} (7..3650)`);
      }
      integrationsRetentionDays = n;
      i += consumed();
    } else if (arg === "--console-url" || arg.startsWith("--console-url=")) {
      const raw = takeValue(arg, next, "--console-url"); // Outbound integrations (ADR-0567)
      let parsed: URL | null;
      try {
        parsed = new URL(raw);
      } catch {
        parsed = null;
      }
      if (
        parsed === null ||
        (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
        parsed.search !== "" ||
        parsed.hash !== ""
      ) {
        throw new CliUsageError(
          `invalid --console-url: ${raw} (an http(s) URL with no query or fragment)`,
        );
      }
      consoleUrl = raw.replace(/\/+$/, "");
      i += consumed();
    } else if (arg === "--ai-model" || arg.startsWith("--ai-model=")) {
      aiModel = takeValue(arg, next, "--ai-model");
      i += consumed();
    } else if (arg === "--audit-verdict-routes") {
      integrityVerdictRoutes = true;
    } else if (
      arg === "--audit-verdict-platform-role" ||
      arg.startsWith("--audit-verdict-platform-role=")
    ) {
      integrityVerdictPlatformRoles.push(takeValue(arg, next, "--audit-verdict-platform-role"));
      i += consumed();
      integrityVerdictRoutes = true;
    } else if (
      arg === "--audit-verdict-tenant-role" ||
      arg.startsWith("--audit-verdict-tenant-role=")
    ) {
      integrityVerdictTenantRoles.push(takeValue(arg, next, "--audit-verdict-tenant-role"));
      i += consumed();
      integrityVerdictRoutes = true;
    } else if (arg === "--design-review") {
      designReview = true;
    } else if (arg === "--design-review-role" || arg.startsWith("--design-review-role=")) {
      designReviewRoles.push(takeValue(arg, next, "--design-review-role"));
      i += consumed();
    } else if (arg === "--require-design-review") {
      requireDesignReview = true;
      designReview = true;
    } else if (arg === "--allow-design-self-approval") {
      allowDesignSelfApproval = true;
    } else if (arg === "--manifest-refresh-ms" || arg.startsWith("--manifest-refresh-ms=")) {
      const raw = takeValue(arg, next, "--manifest-refresh-ms");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000)
        throw new CliUsageError(`invalid --manifest-refresh-ms: ${raw} (>= 1000)`);
      manifestRefreshMs = n;
      i += consumed();
    } else if (arg === "--ai-max-usd-per-month" || arg.startsWith("--ai-max-usd-per-month=")) {
      const raw = takeValue(arg, next, "--ai-max-usd-per-month");
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0)
        throw new CliUsageError(`invalid --ai-max-usd-per-month: ${raw} (> 0)`);
      aiMaxUsdPerMonth = n;
      i += consumed();
    } else if (arg === "--ai-max-request-dollars" || arg.startsWith("--ai-max-request-dollars=")) {
      const raw = takeValue(arg, next, "--ai-max-request-dollars");
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) {
        throw new CliUsageError(`invalid --ai-max-request-dollars: ${raw} (> 0)`);
      }
      aiMaxRequestDollars = n;
      i += consumed();
    } else if (arg === "--ai-feature-ceiling" || arg.startsWith("--ai-feature-ceiling=")) {
      aiFeatureCeilings.push(takeValue(arg, next, "--ai-feature-ceiling"));
      // Validated as the list grows, so a malformed or repeated feature is a usage error naming the
      // flag rather than a boot failure later; `node.ts` parses the same list again to use it.
      try {
        parseAiFeatureCeilings(aiFeatureCeilings);
      } catch (err) {
        if (err instanceof AiFeatureCeilingInvalid) throw new CliUsageError(err.message);
        throw err;
      }
      i += consumed();
    } else if (arg === "--ai-provider-timeout-ms" || arg.startsWith("--ai-provider-timeout-ms=")) {
      const raw = takeValue(arg, next, "--ai-provider-timeout-ms");
      try {
        aiProviderTimeoutMs = parseAiProviderTimeoutMs(raw, "--ai-provider-timeout-ms");
      } catch (err) {
        if (err instanceof AiSettingInvalid) throw new CliUsageError(err.message);
        throw err;
      }
      i += consumed();
    } else if (arg === "--ai-max-output-tokens" || arg.startsWith("--ai-max-output-tokens=")) {
      const raw = takeValue(arg, next, "--ai-max-output-tokens");
      try {
        aiMaxOutputTokens = parseAiMaxOutputTokens(raw, "--ai-max-output-tokens");
      } catch (err) {
        if (err instanceof AiSettingInvalid) throw new CliUsageError(err.message);
        throw err;
      }
      i += consumed();
    } else if (arg === "--ai-model-price" || arg.startsWith("--ai-model-price=")) {
      const raw = takeValue(arg, next, "--ai-model-price");
      try {
        aiModelPrice = parseDeclaredModelPrice(raw);
      } catch (err) {
        if (err instanceof AiModelPriceInvalid) throw new CliUsageError(err.message);
        throw err;
      }
      i += consumed();
    } else if (arg === "--ai-allow-unpriced-model") {
      allowUnpricedModel = true;
    } else if (arg === DOCUMENT_EXTRACTION_VENDOR_FLAG) {
      aiDocumentExtractionVendor = true;
    } else if (arg === AI_TENANT_PSEUDONYM_FLAG || arg.startsWith(`${AI_TENANT_PSEUDONYM_FLAG}=`)) {
      const raw = takeValue(arg, next, AI_TENANT_PSEUDONYM_FLAG);
      if (!isAiTenantPseudonymMode(raw)) {
        throw new CliUsageError(
          `invalid ${AI_TENANT_PSEUDONYM_FLAG}: ${raw} (${AI_TENANT_PSEUDONYM_MODES.join("|")})`,
        );
      }
      aiTenantPseudonym = raw;
      aiTenantPseudonymGiven = true;
      i += consumed();
    } else if (arg === "--ai-provider-ref" || arg.startsWith("--ai-provider-ref=")) {
      const raw = takeValue(arg, next, "--ai-provider-ref");
      try {
        aiProviderRef = parseAiProviderRef(raw);
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
      }
      i += consumed();
    } else if (arg === "--notification-template-routes") {
      notificationTemplateRoutes = true;
    } else if (
      arg === "--notification-template-author-role" ||
      arg.startsWith("--notification-template-author-role=")
    ) {
      notificationTemplateAuthorRoles.push(
        takeValue(arg, next, "--notification-template-author-role"),
      );
      i += consumed();
      notificationTemplateRoutes = true;
    } else if (
      arg === "--notification-template-approver-role" ||
      arg.startsWith("--notification-template-approver-role=")
    ) {
      notificationTemplateApproverRoles.push(
        takeValue(arg, next, "--notification-template-approver-role"),
      );
      i += consumed();
      notificationTemplateRoutes = true;
    } else if (
      arg === "--notification-template-unconditional-role" ||
      arg.startsWith("--notification-template-unconditional-role=")
    ) {
      notificationTemplateUnconditionalRoles.push(
        takeValue(arg, next, "--notification-template-unconditional-role"),
      );
      i += consumed();
      notificationTemplateRoutes = true;
    } else if (arg === "--audit-read-routes") {
      auditReadRoutes = true;
    } else if (arg === "--audit-read-tenant-role" || arg.startsWith("--audit-read-tenant-role=")) {
      auditReadTenantRoles.push(takeValue(arg, next, "--audit-read-tenant-role"));
      i += consumed();
      auditReadRoutes = true;
    } else if (
      arg === "--audit-read-platform-role" ||
      arg.startsWith("--audit-read-platform-role=")
    ) {
      auditReadPlatformRoles.push(takeValue(arg, next, "--audit-read-platform-role"));
      i += consumed();
      auditReadRoutes = true;
    } else if (
      arg === "--audit-read-sensitive-role" ||
      arg.startsWith("--audit-read-sensitive-role=")
    ) {
      auditReadSensitiveRoles.push(takeValue(arg, next, "--audit-read-sensitive-role"));
      i += consumed();
    } else if (
      arg === "--audit-read-sensitive-class" ||
      arg.startsWith("--audit-read-sensitive-class=")
    ) {
      const raw = takeValue(arg, next, "--audit-read-sensitive-class");
      const eq = raw.indexOf("=");
      if (eq < 1) {
        throw new CliUsageError(
          `invalid --audit-read-sensitive-class: ${raw} (expected <class>=<role>, or <class>= to grant it to nobody)`,
        );
      }
      const cls = raw.slice(0, eq).trim();
      const role = raw.slice(eq + 1).trim();
      // Checked against the real set, not a copy of it: a typo'd class would otherwise be
      // accepted, apply to nothing, and leave the wholesale grant quietly reaching the class the
      // operator meant to withhold — a narrowing that silently does not narrow.
      if (!SENSITIVE_DATA_CLASSIFICATIONS.has(cls as DataClassification)) {
        throw new CliUsageError(
          `invalid --audit-read-sensitive-class: unknown sensitive class '${cls}' (one of ` +
            `${[...SENSITIVE_DATA_CLASSIFICATIONS].sort().join(", ")})`,
        );
      }
      // An empty role is the point, not an error: naming a class with no role is how a deployment
      // withholds it from everyone, including a wholesale `--audit-read-sensitive-role` grantee.
      const bucket = auditReadSensitiveClasses[cls] ?? [];
      if (role.length > 0) bucket.push(role);
      auditReadSensitiveClasses[cls] = bucket;
      i += consumed();
      auditReadRoutes = true;
    } else if (
      arg === "--audit-read-max-range-days" ||
      arg.startsWith("--audit-read-max-range-days=")
    ) {
      const raw = takeValue(arg, next, "--audit-read-max-range-days");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new CliUsageError(`invalid --audit-read-max-range-days: ${raw} (>= 1)`);
      }
      auditReadMaxRangeDays = n;
      i += consumed();
    } else if (arg === "--read-state-routes") {
      readStateRoutes = true;
    } else if (arg === "--unusual-entries-role" || arg.startsWith("--unusual-entries-role=")) {
      unusualEntriesRoles.push(takeValue(arg, next, "--unusual-entries-role"));
      i += consumed();
    } else if (
      arg === "--unusual-entries-ceiling" ||
      arg.startsWith("--unusual-entries-ceiling=")
    ) {
      const raw = takeValue(arg, next, "--unusual-entries-ceiling");
      const n = Number(raw);
      if (!isUnusualEntriesCeilingInRange(n)) {
        throw new CliUsageError(
          `--unusual-entries-ceiling must be an integer between ${MIN_UNUSUAL_ENTRIES_CEILING.toString()} ` +
            `and ${MAX_UNUSUAL_ENTRIES_CEILING.toString()}, got '${raw}'`,
        );
      }
      unusualEntriesCeiling = n;
      i += consumed();
    } else if (
      arg === "--unusual-entries-scan-hours" ||
      arg.startsWith("--unusual-entries-scan-hours=")
    ) {
      const raw = takeValue(arg, next, "--unusual-entries-scan-hours");
      const n = Number(raw);
      if (!isUnusualEntriesScanHoursInRange(n)) {
        throw new CliUsageError(
          `--unusual-entries-scan-hours must be an integer between ${MIN_UNUSUAL_ENTRIES_SCAN_HOURS.toString()} ` +
            `and ${MAX_UNUSUAL_ENTRIES_SCAN_HOURS.toString()}, got '${raw}'`,
        );
      }
      unusualEntriesScanHours = n;
      i += consumed();
    } else if (
      arg === "--payroll-link-reminder-days" ||
      arg.startsWith("--payroll-link-reminder-days=")
    ) {
      const raw = takeValue(arg, next, "--payroll-link-reminder-days");
      const n = Number(raw);
      if (
        !/^[0-9]+$/.test(raw) ||
        n < PAYROLL_LINK_REMINDER_DAYS.min ||
        n > PAYROLL_LINK_REMINDER_DAYS.max
      ) {
        throw new CliUsageError(
          `--payroll-link-reminder-days must be a whole number of days between ${PAYROLL_LINK_REMINDER_DAYS.min.toString()} ` +
            `and ${PAYROLL_LINK_REMINDER_DAYS.max.toString()}, got '${raw}'`,
        );
      }
      payrollLinkReminderDays = n;
      i += consumed();
    } else if (arg === "--subject-access-role" || arg.startsWith("--subject-access-role=")) {
      subjectAccessRoles.push(takeValue(arg, next, "--subject-access-role"));
      i += consumed();
    } else if (arg === "--subject-access-ceiling" || arg.startsWith("--subject-access-ceiling=")) {
      const raw = takeValue(arg, next, "--subject-access-ceiling");
      const n = Number(raw);
      // Refused rather than clamped: a ceiling is how far an Article 15 answer looks before it says
      // it stopped, and silently moving it would make the deployment believe a reach it did not choose.
      if (!isSubjectAccessCeilingInRange(n)) {
        throw new CliUsageError(
          `--subject-access-ceiling must be an integer between ${MIN_SUBJECT_ACCESS_CEILING.toString()} ` +
            `and ${MAX_SUBJECT_ACCESS_CEILING.toString()}, got '${raw}'`,
        );
      }
      subjectAccessCeiling = n;
      i += consumed();
    } else if (arg === "--subject-erasure") {
      subjectErasure = true;
    } else if (
      arg === "--subject-erasure-retention-sweep-ms" ||
      arg.startsWith("--subject-erasure-retention-sweep-ms=")
    ) {
      const raw = takeValue(arg, next, "--subject-erasure-retention-sweep-ms");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000) {
        throw new CliUsageError(
          `--subject-erasure-retention-sweep-ms must be an integer of at least 1000, got '${raw}'`,
        );
      }
      subjectErasureRetentionSweepMs = n;
      i += consumed();
    } else if (arg === "--record-import") {
      recordImport = true;
    } else if (arg === "--read-state-role" || arg.startsWith("--read-state-role=")) {
      readStateRoles.push(takeValue(arg, next, "--read-state-role"));
      i += consumed();
      readStateRoutes = true;
    } else if (arg === "--read-state-any-person") {
      readStateAnyPerson = true;
      readStateRoutes = true;
    } else if (
      arg === "--read-state-backfill-role" ||
      arg.startsWith("--read-state-backfill-role=")
    ) {
      readStateBackfillRoles.push(takeValue(arg, next, "--read-state-backfill-role"));
      i += consumed();
      readStateRoutes = true;
    } else if (arg === "--read-state-unread-scan" || arg.startsWith("--read-state-unread-scan=")) {
      // Removed by name rather than ignored (ADR-0476). It sized a page the unread count was read
      // from, and accepted 1..1000 while the store returns at most 200 — so 201..1000 did nothing.
      // The count is an exact store-side anti-join now and examines no page; silently accepting the
      // flag would tell an operator their setting still governs something.
      throw new CliUsageError(
        `--read-state-unread-scan was removed (ADR-0476): the unread count is exact and reads no ` +
          `page, and the partition window is GET /v1/notifications/unread?detail=partition&limit= ` +
          `(1-${UNREAD_PARTITION_WINDOW_MAX.toString()}, paged with &cursor=)`,
      );
    } else if (arg === "--tenant-erasure-routes") {
      tenantErasureRoutes = true;
    } else if (arg === "--tenant-erasure-role" || arg.startsWith("--tenant-erasure-role=")) {
      tenantErasureRoles.push(takeValue(arg, next, "--tenant-erasure-role"));
      i += consumed();
      tenantErasureRoutes = true;
    } else if (arg === "--tenant-deletion-routes") {
      tenantDeletionRoutes = true;
    } else if (arg === "--tenant-deletion-role" || arg.startsWith("--tenant-deletion-role=")) {
      tenantDeletionRoles.push(takeValue(arg, next, "--tenant-deletion-role"));
      i += consumed();
      tenantDeletionRoutes = true;
    } else if (
      arg === "--tenant-tombstone-read-role" ||
      arg.startsWith("--tenant-tombstone-read-role=")
    ) {
      tenantTombstoneReadRoles.push(takeValue(arg, next, "--tenant-tombstone-read-role"));
      i += consumed();
      tenantDeletionRoutes = true;
    } else if (arg === "--deletion-request-routes") {
      deletionRequestRoutes = true;
    } else if (
      arg === "--deletion-request-submit-role" ||
      arg.startsWith("--deletion-request-submit-role=")
    ) {
      deletionRequestSubmitRoles.push(takeValue(arg, next, "--deletion-request-submit-role"));
      i += consumed();
      deletionRequestRoutes = true;
    } else if (
      arg === "--deletion-request-verify-role" ||
      arg.startsWith("--deletion-request-verify-role=")
    ) {
      deletionRequestVerifyRoles.push(takeValue(arg, next, "--deletion-request-verify-role"));
      i += consumed();
      deletionRequestRoutes = true;
    } else if (
      arg === "--deletion-request-read-role" ||
      arg.startsWith("--deletion-request-read-role=")
    ) {
      deletionRequestReadRoles.push(takeValue(arg, next, "--deletion-request-read-role"));
      i += consumed();
      deletionRequestRoutes = true;
    } else if (
      arg === "--deletion-request-reconcile-role" ||
      arg.startsWith("--deletion-request-reconcile-role=")
    ) {
      deletionRequestReconcileRoles.push(takeValue(arg, next, "--deletion-request-reconcile-role"));
      i += consumed();
      deletionRequestRoutes = true;
    } else if (
      arg === "--deletion-stranded-after-ms" ||
      arg.startsWith("--deletion-stranded-after-ms=")
    ) {
      const raw = takeValue(arg, next, "--deletion-stranded-after-ms");
      const n = Number(raw);
      // A floor of a minute, because the whole point of the window is that it is far longer than any
      // pipeline run: a shorter one would read "still running" as "never committed".
      if (!Number.isInteger(n) || n < 60_000) {
        throw new CliUsageError(`invalid --deletion-stranded-after-ms: ${raw} (>= 60000)`);
      }
      deletionStrandedAfterMs = n;
      i += consumed();
    } else if (
      arg === "--deletion-request-deadline-days" ||
      arg.startsWith("--deletion-request-deadline-days=")
    ) {
      const raw = takeValue(arg, next, "--deletion-request-deadline-days");
      const n = Number(raw);
      // Article 12(3) caps the extension at three months, and the contract refuses a longer one — so
      // the flag refuses it here, where the message can say why.
      if (!Number.isInteger(n) || n < 1 || n > 90) {
        throw new CliUsageError(
          `invalid --deletion-request-deadline-days: ${raw} (1..90; GDPR Article 12(3) caps it)`,
        );
      }
      deletionRequestDeadlineDays = n;
      i += consumed();
    } else if (
      arg === "--deletion-escalation-config" ||
      arg.startsWith("--deletion-escalation-config=")
    ) {
      deletionEscalationConfig = takeValue(arg, next, "--deletion-escalation-config");
      i += consumed();
      deletionRequestRoutes = true;
    } else if (arg === "--deletion-capabilities" || arg.startsWith("--deletion-capabilities=")) {
      deletionCapabilities = takeValue(arg, next, "--deletion-capabilities");
      i += consumed();
    } else if (arg === "--deletion-capability" || arg.startsWith("--deletion-capability=")) {
      // Deliberately byte-for-byte the grammar of `--audit-read-sensitive-class`, including the
      // `eq < 1` test and the "expected <k>=<v>" wording, because an operator who has written one
      // of this binary's `k=v` flags has written them all. What differs is the three refusals
      // below, and each of them is a decision rather than validation hygiene.
      const raw = takeValue(arg, next, "--deletion-capability");
      const eq = raw.indexOf("=");
      if (eq < 1) {
        throw new CliUsageError(
          `invalid --deletion-capability: ${raw} (expected <subsystem>=<disposition>)`,
        );
      }
      const subsystem = raw.slice(0, eq).trim();
      const disposition = raw.slice(eq + 1).trim();
      // Checked against the REAL vocabularies, not copies: a typo'd subsystem would otherwise be
      // accepted, satisfy nothing, and leave the completeness check below refusing the subsystem
      // the operator believes they declared — while a typo'd disposition would silently answer a
      // different question about the same subsystem.
      if (!(DELETION_SUBSYSTEMS as readonly string[]).includes(subsystem)) {
        throw new CliUsageError(
          `invalid --deletion-capability: unknown subsystem '${subsystem}' (one of ` +
            `${[...DELETION_SUBSYSTEMS].sort().join(", ")})`,
        );
      }
      if (!(SUBSYSTEM_DISPOSITIONS as readonly string[]).includes(disposition)) {
        throw new CliUsageError(
          `invalid --deletion-capability: unknown disposition '${disposition}' for ${subsystem}` +
            ` (one of ${[...SUBSYSTEM_DISPOSITIONS].sort().join(", ")})`,
        );
      }
      // A repeated subsystem is REFUSED rather than accumulated, which is where this departs from
      // every other repeatable flag here: a role list is a set and a disposition is one decision,
      // so last-wins would let argv order decide what a signed Article 17 proof claims about a
      // subsystem (ADR-0357's refusal of precedence, one declaration across).
      const already = deletionCapabilityDeclarations[subsystem];
      if (already !== undefined) {
        throw new CliUsageError(
          `invalid --deletion-capability: ${subsystem} declared twice ('${already}' then` +
            ` '${disposition}') — a disposition is one decision, so state it once`,
        );
      }
      deletionCapabilityDeclarations[subsystem] = disposition;
      i += consumed();
    } else if (arg === "--deletion-subject-scope" || arg.startsWith("--deletion-subject-scope=")) {
      const raw = takeValue(arg, next, "--deletion-subject-scope");
      /*
       * `subject` is in the vocabulary and refused by name, rather than left out so the flag has one
       * legal value. An operator whose deployment really does need to erase one person has a
       * declaration to reach for and a refusal naming what is missing; leaving it out would make
       * them read the single legal value as the platform's position on the question.
       *
       * Refused at parse rather than at boot because nothing about the deployment changes the
       * answer: no code anywhere can scope an erasure to a subject, so the refusal is a property of
       * this binary (ADR-0340's shape, not ADR-0338's — there is no degraded-but-coherent version).
       */
      if (raw === "subject") {
        throw new CliUsageError(
          "--deletion-subject-scope subject: this platform cannot erase one data subject's data." +
            " Nothing scopes an erasure to a subject — the deletion pipeline destroys every table" +
            " carrying the tenant's id and drops its schema — so declaring it would make every" +
            " verified request refuse. Declare 'tenant' if a request here means the whole tenant," +
            " and see register P1.4 (GDPR Article 15/20 and per-subject erasure are unbuilt).",
        );
      }
      if (raw !== "tenant") {
        throw new CliUsageError(`invalid --deletion-subject-scope: ${raw} (tenant | subject)`);
      }
      deletionSubjectScope = raw;
      i += consumed();
    } else if (
      arg === "--deletion-audit-every-ticks" ||
      arg.startsWith("--deletion-audit-every-ticks=")
    ) {
      const raw = takeValue(arg, next, "--deletion-audit-every-ticks");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new CliUsageError(`invalid --deletion-audit-every-ticks: ${raw} (>= 1)`);
      }
      deletionAuditEveryTicks = n;
      i += consumed();
    } else if (arg === "--deletion-warning-days" || arg.startsWith("--deletion-warning-days=")) {
      const raw = takeValue(arg, next, "--deletion-warning-days");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new CliUsageError(`invalid --deletion-warning-days: ${raw} (>= 1)`);
      }
      deletionWarningDays = n;
      i += consumed();
    } else if (
      arg === "--deletion-sweep-stall-after" ||
      arg.startsWith("--deletion-sweep-stall-after=")
    ) {
      const raw = takeValue(arg, next, "--deletion-sweep-stall-after");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new CliUsageError(`invalid --deletion-sweep-stall-after: ${raw} (>= 1)`);
      }
      deletionSweepStallAfter = n;
      i += consumed();
    } else if (arg === "--deletion-runner-ms" || arg.startsWith("--deletion-runner-ms=")) {
      const raw = takeValue(arg, next, "--deletion-runner-ms");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1000) {
        throw new CliUsageError(`invalid --deletion-runner-ms: ${raw} (>= 1000)`);
      }
      deletionRunnerMs = n;
      i += consumed();
    } else if (
      arg === "--deletion-runner-executed-by" ||
      arg.startsWith("--deletion-runner-executed-by=")
    ) {
      deletionRunnerExecutedBy = takeValue(arg, next, "--deletion-runner-executed-by");
      i += consumed();
    } else if (
      arg === "--deletion-runner-approved-by" ||
      arg.startsWith("--deletion-runner-approved-by=")
    ) {
      // Refused by name rather than ignored (H-05): the approver of an unattended deletion is the
      // principal who verified the request, recorded when they did it. A configured string was a
      // claim that somebody approved, typed by the operator who started the binary.
      takeValue(arg, next, "--deletion-runner-approved-by");
      throw new CliUsageError(
        "--deletion-runner-approved-by is no longer accepted: the runner's approver is the " +
          "principal who verified each request, and the runner refuses a request whose verifier " +
          "is its own executor. Remove the flag",
      );
    } else if (arg === "--deletion-grace-days" || arg.startsWith("--deletion-grace-days=")) {
      const raw = takeValue(arg, next, "--deletion-grace-days");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 90) {
        throw new CliUsageError(`invalid --deletion-grace-days: ${raw} (0..90)`);
      }
      deletionGraceDays = n;
      i += consumed();
    } else if (
      arg === "--deletion-runner-batch-size" ||
      arg.startsWith("--deletion-runner-batch-size=")
    ) {
      const raw = takeValue(arg, next, "--deletion-runner-batch-size");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new CliUsageError(`invalid --deletion-runner-batch-size: ${raw} (1..100)`);
      }
      deletionRunnerBatchSize = n;
      i += consumed();
    } else if (arg === "--max-request-body-route" || arg.startsWith("--max-request-body-route=")) {
      maxRequestBodyRouteSpecs.push(takeValue(arg, next, "--max-request-body-route"));
      i += consumed();
    } else if (arg === "--max-request-body" || arg.startsWith("--max-request-body=")) {
      const raw = takeValue(arg, next, "--max-request-body");
      const parsed = parseRequestBodyLimit(raw);
      if (!parsed.ok) throw new CliUsageError(`invalid --max-request-body: ${parsed.reason}`);
      maxRequestBodyBytes = parsed.bytes;
      i += consumed();
    } else if (httpListenerSettingForFlag(arg.split("=")[0] ?? "") !== undefined) {
      const flag = arg.split("=")[0] ?? "";
      const key = httpListenerSettingForFlag(flag);
      const raw = takeValue(arg, next, flag);
      if (key === undefined) throw new CliUsageError(`unknown flag: ${flag}`);
      if (httpListener[key] !== undefined) throw new CliUsageError(`${flag} given more than once`);
      try {
        httpListener[key] = parseHttpListenerSetting(key, raw);
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
      }
      i += consumed();
    } else if (pgPoolSettingForFlag(arg.split("=")[0] ?? "") !== undefined) {
      const flag = arg.split("=")[0] ?? "";
      const key = pgPoolSettingForFlag(flag);
      const raw = takeValue(arg, next, flag);
      if (key === undefined) throw new CliUsageError(`unknown flag: ${flag}`);
      // Refused rather than last-wins: which of two values bounds every statement must not depend
      // on argv order.
      if (pgPool[key] !== undefined) throw new CliUsageError(`${flag} given more than once`);
      try {
        pgPool[key] = parsePgPoolSetting(key, raw);
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
      }
      i += consumed();
    } else if (arg === "--metering-config" || arg.startsWith("--metering-config=")) {
      meteringConfig = takeValue(arg, next, "--metering-config");
      i += consumed();
    } else if (
      arg === "--stripe-usage-sync-config" ||
      arg.startsWith("--stripe-usage-sync-config=")
    ) {
      stripeUsageSyncConfig = takeValue(arg, next, "--stripe-usage-sync-config");
      i += consumed();
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }

  if (licenseFile !== null && licenseKey === null) {
    throw new CliUsageError(
      "--license requires --license-key (the licensor's base64 Ed25519 public key)",
    );
  }
  if (allowDanglingReferences && store !== "pg") {
    throw new CliUsageError(
      `--allow-dangling-references applies to --store pg only: --store ${store} ` +
        (store === "pg-columns"
          ? "enforces references with foreign keys in its DDL, which no flag removes"
          : "keeps no durable records whose references could dangle"),
    );
  }
  if (platformAdmin && store === "memory") {
    throw new CliUsageError(
      "--platform-admin requires a Postgres store (--store pg or pg-columns)",
    );
  }
  // An assignment nothing serves is the inert flag this file refuses elsewhere: without a Postgres
  // store there is no table to record it in, and without `--platform-admin` no role reaches the
  // routes, so a company could be sold a pack only through code (ADR-0523).
  if (industryPacks && store === "memory") {
    throw new CliUsageError(
      "--industry-packs requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (industryPacks && !platformAdmin) {
    throw new CliUsageError(
      "--industry-packs requires --platform-admin: assigning a company's pack is a platform operator's act, under that grant",
    );
  }
  // SCIM provisioning (ADR-0575): the connection, the people and their memberships are tables, and
  // a token nobody can issue is a feature no provider can reach — while a grant with no --scim is a
  // flag that does nothing, which an operator would read as provisioning being on.
  if (scim && store === "memory") {
    throw new CliUsageError(
      "--scim requires --store pg or pg-columns: a provisioned person is a meta.users row and a membership, and the connection is meta.scim_connections",
    );
  }
  if (scim && scimAdminRoles.length === 0) {
    throw new CliUsageError(
      "--scim requires --scim-admin-role: with nobody able to choose the default role or issue a token, no identity provider could connect",
    );
  }
  if (!scim && scimAdminRoles.length > 0) {
    throw new CliUsageError("--scim-admin-role does nothing without --scim");
  }
  // E-invoicing (ADR-0530, ADR-0531): its units, documents and chain heads are tables.
  if (reportBuilder && store === "memory") {
    throw new CliUsageError(
      "--report-builder requires --store pg or pg-columns: saved reports are kept in meta.saved_reports",
    );
  }
  if (reportBuilderInMemory && !reportBuilder) {
    throw new CliUsageError("--report-builder-in-memory does nothing without --report-builder");
  }
  if (reportSchedules && !reportBuilder) {
    throw new CliUsageError(
      "--report-schedules does nothing without --report-builder: it runs saved reports",
    );
  }
  if (reportScheduleTickMs !== null && !reportSchedules) {
    throw new CliUsageError("--report-schedule-tick-ms does nothing without --report-schedules");
  }
  if (reportRunRetentionDays !== null && !reportSchedules) {
    throw new CliUsageError("--report-run-retention-days does nothing without --report-schedules");
  }
  if (reportWebhookRetentionDays !== null && !(reportSchedules && integrations)) {
    throw new CliUsageError(
      "--report-webhook-retention-days does nothing without --report-schedules and --integrations",
    );
  }
  // The outbound log keeps no row past its own retention, so a longer figure here would be a setting
  // that does nothing; it is refused, naming the flag that keeps them longer.
  if (
    reportWebhookRetentionDays !== null &&
    reportWebhookRetentionDays > integrationsRetentionDays
  ) {
    throw new CliUsageError(
      `--report-webhook-retention-days ${reportWebhookRetentionDays.toString()} is longer than --integrations-retention-days ${integrationsRetentionDays.toString()}; the delivery log keeps nothing longer, so raise --integrations-retention-days too`,
    );
  }
  if (teamChat && store === "memory") {
    throw new CliUsageError(
      "--team-chat requires --store pg or pg-columns: channels and messages are kept in meta.chat_channels and meta.chat_messages",
    );
  }
  if (einvoicing && store === "memory") {
    throw new CliUsageError("--einvoicing requires a Postgres store (--store pg or pg-columns)");
  }
  // Drug track-and-trace (ADR-0543): its connections and outbox are tables.
  if (trackTrace && store === "memory") {
    throw new CliUsageError("--track-trace requires a Postgres store (--store pg or pg-columns)");
  }
  if (messageSenders && store === "memory") {
    throw new CliUsageError(
      "--message-senders requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (integrations && store === "memory") {
    throw new CliUsageError("--integrations requires a Postgres store (--store pg or pg-columns)");
  }
  if (!integrations && integrationsAllowLoopback) {
    throw new CliUsageError("--integrations-allow-loopback needs --integrations");
  }
  if (!trackTrace && trackTraceRoles.length > 0) {
    throw new CliUsageError("--track-trace-role needs --track-trace");
  }
  // Outside connections (ADR-0604): the Stripe keys are a table; both jobs write through the queue.
  if (paymentGatewaySync && store === "memory") {
    throw new CliUsageError(
      "--payment-gateway-sync requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (shipmentTracking.length > 0 && store === "memory") {
    throw new CliUsageError(
      "--shipment-tracking requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (shipmentTracking.length === 0 && shipmentTrackingPerRun !== null) {
    throw new CliUsageError("--shipment-tracking-per-run needs --shipment-tracking");
  }
  // Bank feeds (ADR-0616): their connections and links are tables.
  if (bankFeeds && store === "memory") {
    throw new CliUsageError("--bank-feeds requires a Postgres store (--store pg or pg-columns)");
  }
  if (!bankFeeds && bankFeedAdminRoles.length > 0) {
    throw new CliUsageError("--bank-feed-admin-role needs --bank-feeds");
  }
  if (!bankFeeds && bankFeedRevocationSweepMs !== null) {
    throw new CliUsageError("--bank-feed-revocation-sweep-ms needs --bank-feeds");
  }
  if ((aiDesign || perTenantManifests) && store === "memory") {
    throw new CliUsageError(
      "--ai-design / --per-tenant-manifests require a Postgres store (--store pg or pg-columns)",
    );
  }
  // Both of these refuse a flag that would otherwise be SILENTLY INERT, which is the one thing
  // worse than not having it: an operator who asked for an approval gate and got none believes
  // their tenants' designs are reviewed. `--require-design-review` sets `designReview` too, so one
  // condition covers both spellings.
  //
  // The store arm: `reviewStore` is built only inside `options.designReview && conn !== undefined`,
  // so without Postgres the review routes do not mount, nothing enrols a proposal as `pending`,
  // and `reviewGate` is never passed to the design routes — the activation handler skips the check
  // entirely and every proposal activates unreviewed. It is reached only on a deployment that did
  // NOT pass `--ai-design`, because that flag's own store refusal above fires first and is the
  // better sentence there; it is kept as its own condition rather than left to that entailment, so
  // removing the producer arm below cannot silently take the store requirement with it.
  if (designReview && store === "memory") {
    throw new CliUsageError(
      "--design-review / --require-design-review require a Postgres store (--store pg or pg-columns)",
    );
  }
  // The producer arm: a review queue has exactly one thing that can fill it. `source: "ai"` in
  // `buildDesignRoutes` is the only proposal producer in the workspace — `MANIFEST_PROPOSAL_SOURCES`
  // declares `manual` and nothing writes it — so a reviewer without `--ai-design` is handed a
  // console over a queue that can never be non-empty, and "nothing pending" is indistinguishable
  // from "nothing to approve".
  // Nothing reads the mode without the Architect, so naming it there is a declaration that changes
  // nothing — and `off` would read as a privacy decision the deployment had taken.
  if (aiTenantPseudonymGiven && !aiDesign) {
    throw new CliUsageError(
      `${AI_TENANT_PSEUDONYM_FLAG} requires --ai-design: it decides what an AI design request ` +
        "carries, and without --ai-design no request is made",
    );
  }
  // The declaration governs a route mounted only with the Architect, so without it the flag would
  // read as a decision about where documents go and change nothing (ADR-0498).
  if (aiDocumentExtractionVendor && !aiDesign) {
    throw new CliUsageError(
      `${DOCUMENT_EXTRACTION_VENDOR_FLAG} requires --ai-design: it decides whether a supplier document ` +
        "may be sent to a vendor model, and without --ai-design no document is read",
    );
  }
  if (designReview && !aiDesign) {
    throw new CliUsageError(
      "--design-review / --require-design-review require --ai-design: the only producer of a" +
        " reviewable proposal is the Architect, so the queue would never be non-empty",
    );
  }
  // The hatch relaxes a rule only the review routes enforce, so without them it would be a flag
  // that reads as a decision and changes nothing.
  if (allowDesignSelfApproval && !designReview) {
    throw new CliUsageError(
      "--allow-design-self-approval requires --design-review or --require-design-review: it relaxes a" +
        " rule only the review routes enforce",
    );
  }
  if (tenantDeletionRoutes && store === "memory") {
    throw new CliUsageError(
      "--tenant-deletion-routes requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (tenantErasureRoutes && store === "memory") {
    throw new CliUsageError(
      "--tenant-erasure-routes requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if ((deletionRequestRoutes || deletionRunnerMs !== null) && store === "memory") {
    throw new CliUsageError(
      "--deletion-request-routes / --deletion-runner-ms require a Postgres store (--store pg or pg-columns)",
    );
  }
  if ((auditReadRoutes || notificationTemplateRoutes) && store === "memory") {
    // Refused here rather than warned about at boot, like every sibling above: both surfaces read and
    // write `meta.*` tables, so on the memory store they cannot work at all — and `--audit-read-routes`
    // in particular would otherwise start a server that silently serves none of what was asked for.
    throw new CliUsageError(
      "--audit-read-routes / --notification-template-routes require a Postgres store (--store pg or pg-columns)",
    );
  }
  if (readStateRoutes && store === "memory") {
    // Read state is a persisted per-viewer record and the store needs a `PgConnection`; on the
    // memory store the routes would mount and 503 on every call.
    throw new CliUsageError(
      "--read-state-routes requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (readStateAnyPerson && readStateRoles.length > 0) {
    // Refused rather than merged, as `--preference-any-person` is: a role list beside a grant to every
    // person narrows nothing, so it would read as a restriction this deployment does not have.
    throw new CliUsageError(
      "--read-state-any-person and --read-state-role are mutually exclusive: the first grants every" +
        " signed-in person their own inbox, so a role list beside it would restrict nothing",
    );
  }
  if (readStateBackfillRoles.length > 0 && !readStateAnyPerson) {
    // `buildReadStateRoutes` already throws without an auditor, but the message it can give names a
    // constructor argument rather than the flag the operator typed. A backfill marks a whole backlog
    // read in one call and is recorded *before* the write, so an unrecordable one is refused — which
    // would be a 503 the first time somebody used it rather than a refusal at boot.
    const notAlsoGranted = readStateBackfillRoles.filter((r) => !readStateRoles.includes(r));
    if (notAlsoGranted.length > 0) {
      // Additive, not a substitute: the base grant is checked first, so a backfill role missing from
      // it is refused by that check and the backfill grant never comes into play. Said at boot
      // rather than discovered as a 403 that looks like the backfill grant not working.
      throw new CliUsageError(
        `--read-state-backfill-role is additive on top of --read-state-role: ${notAlsoGranted
          .sort()
          .join(", ")} must also be granted with --read-state-role`,
      );
    }
  }
  if (subjectAccessRoles.length > 0 && store === "memory") {
    throw new CliUsageError(
      "--subject-access-role requires a Postgres store (--store pg or pg-columns): each export is " +
        "recorded in meta.audit_log before it is served, and an unrecordable export is refused",
    );
  }
  if (subjectAccessRoles.length > 0 && !credentialLogin) {
    throw new CliUsageError(
      "--subject-access-role requires --credential-login: the recorded subject identifier is an " +
        "HMAC under a key derived from the credential pepper, and the export is a tenant " +
        "administrator's act, which needs a person's session",
    );
  }
  if (subjectErasure && subjectAccessRoles.length === 0) {
    throw new CliUsageError(
      "--subject-erasure answers subject access requests no role is granted; pass --subject-access-role too",
    );
  }
  if (subjectErasureRetentionSweepMs !== null && !subjectErasure) {
    throw new CliUsageError(
      "--subject-erasure-retention-sweep-ms paces a sweep only --subject-erasure schedules work for; pass --subject-erasure too",
    );
  }
  if (subjectAccessCeiling !== null && subjectAccessRoles.length === 0) {
    throw new CliUsageError(
      "--subject-access-ceiling bounds an export no role is granted; pass --subject-access-role too",
    );
  }
  if (unusualEntriesCeiling !== null && unusualEntriesRoles.length === 0) {
    throw new CliUsageError(
      "--unusual-entries-ceiling bounds a scan no role is granted; pass --unusual-entries-role too",
    );
  }
  if (unusualEntriesScanHours !== null && unusualEntriesRoles.length === 0) {
    throw new CliUsageError(
      "--unusual-entries-scan-hours schedules a scan whose findings nobody may open; pass --unusual-entries-role too",
    );
  }
  if (unusualEntriesScanHours !== null && store === "memory") {
    throw new CliUsageError(
      "--unusual-entries-scan-hours notifies through the notification ledger, which needs a Postgres store (--store pg or pg-columns)",
    );
  }
  if (payrollLinkReminderDays !== null && store === "memory") {
    throw new CliUsageError(
      "--payroll-link-reminder-days sets how often a stale payroll sign-in link is notified again, through the notification ledger, which needs a Postgres store (--store pg or pg-columns)",
    );
  }
  if (stripeWebhookSecret !== null && store === "memory") {
    throw new CliUsageError(
      "--stripe-webhook-secret requires a Postgres store (--store pg or pg-columns)",
    );
  }
  // ADR-0485. The webhook-secret half of the requirement is decided at boot
  // (`stripeRequirementRefusal`), because the secret may arrive through STRIPE_WEBHOOK_SECRET, which
  // this parser cannot see; these two are visible here.
  if (stripeEntitlementGate && store === "memory") {
    throw new CliUsageError(
      "--stripe-entitlement-gate requires a Postgres store (--store pg or pg-columns): it reads" +
        " meta.billing_subscriptions, which the memory store does not have",
    );
  }
  if (moduleBilling && store === "memory") {
    throw new CliUsageError(
      "--module-billing requires a Postgres store (--store pg or pg-columns): it reads meta.billing_subscriptions" +
        " and counts meta.user_tenant_membership, which the memory store does not have",
    );
  }
  if (aiOverageCeilingUsd !== null && !moduleBilling) {
    throw new CliUsageError(
      "--ai-overage-ceiling-usd requires --module-billing: with no module billing there is no allowance to go past",
    );
  }
  if (stripeEntitlementGate && licenseFile !== null) {
    throw new CliUsageError(
      "--stripe-entitlement-gate and --license both arm the subscription gate and the license would" +
        " decide, so the Stripe gate would do nothing; pass one",
    );
  }
  // `--plan-catalog` without a webhook secret, and `--stripe-usage-sync-config` without an API key,
  // are refused at BOOT now (`stripeRequirementRefusal`), over the resolved secrets: the secret may
  // arrive through STRIPE_WEBHOOK_SECRET / STRIPE_API_KEY, which this parser cannot see by design.
  if (stripeApiKey !== null && billingPortalReturnUrl === null && stripeUsageSyncConfig === null) {
    throw new CliUsageError(
      "--stripe-api-key requires --billing-portal-return-url or --stripe-usage-sync-config (nothing would use the key)",
    );
  }
  if (stripeApiKey !== null && store === "memory") {
    throw new CliUsageError(
      "--stripe-api-key requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (scheduleMs !== null && store === "memory") {
    throw new CliUsageError("--schedule-ms requires a Postgres store (--store pg or pg-columns)");
  }
  if (scheduleMs !== null && scheduleTenants.length === 0 && !scheduleAllTenants) {
    throw new CliUsageError("--schedule-ms requires --schedule-tenant or --schedule-all-tenants");
  }
  if (scheduleTenants.length > 0 && scheduleAllTenants) {
    throw new CliUsageError("--schedule-tenant and --schedule-all-tenants are mutually exclusive");
  }
  if ((scheduleTenants.length > 0 || scheduleAllTenants) && scheduleMs === null) {
    throw new CliUsageError(
      "--schedule-tenant / --schedule-all-tenants require --schedule-ms (the tick interval)",
    );
  }
  if (pruneLinksMs !== null && store !== "pg") {
    throw new CliUsageError(
      "--prune-links-ms requires the JSONB Postgres store (--store pg); the column store cascades and can't dangle",
    );
  }
  if (notificationDrainMs !== null && store === "memory") {
    throw new CliUsageError(
      "--notification-drain-ms requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (bounceWebhook && store === "memory") {
    throw new CliUsageError(
      "--bounce-webhook requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (bounceTransientHours !== null && !bounceWebhook) {
    throw new CliUsageError("--bounce-transient-hours requires --bounce-webhook");
  }
  if (bounceFaxObservations && !bounceWebhook) {
    throw new CliUsageError("--bounce-fax-observations requires --bounce-webhook");
  }
  if (bounceFaxObservations && store === "memory") {
    // The counter is a table, so on the memory store it cannot work at all.
    throw new CliUsageError(
      "--bounce-fax-observations requires a Postgres store (--store pg or pg-columns)",
    );
  }
  // Both of these configure the counter, so neither means anything without it — and a threshold
  // that silently counts nothing is the shape of misconfiguration this whole family refuses.
  if (bounceFaxSuppressAfter !== null && !bounceFaxObservations) {
    throw new CliUsageError("--bounce-fax-suppress-after requires --bounce-fax-observations");
  }
  if (bounceFaxWindowHours !== null && !bounceFaxObservations) {
    throw new CliUsageError("--bounce-fax-window-hours requires --bounce-fax-observations");
  }
  if (notificationAdminRoles.length > 0 && notificationDrainMs === null) {
    throw new CliUsageError(
      "--notification-admin-role requires --notification-drain-ms (the drain interval)",
    );
  }
  if (emitEntityEvents && store === "memory") {
    throw new CliUsageError(
      "--emit-entity-events requires a Postgres store (--store pg or pg-columns)",
    );
  }
  // Refused at parse time, not at the first request: a spec that cannot match, or a duplicated
  // prefix where an operator believes both are in force, is a limit nobody configured (ADR-0331).
  const parsedRouteLimits = parseRouteBodyLimits(maxRequestBodyRouteSpecs);
  if (!parsedRouteLimits.ok) {
    throw new CliUsageError(
      `invalid --max-request-body-route: ${parsedRouteLimits.reasons.join("; ")}`,
    );
  }
  if (eventPrefix !== null && !emitEntityEvents) {
    throw new CliUsageError("--event-prefix requires --emit-entity-events");
  }
  if (enableJobInvoke && store === "memory") {
    throw new CliUsageError(
      "--enable-job-invoke requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (jobInvokeRoles.length > 0 && !enableJobInvoke) {
    throw new CliUsageError("--job-invoke-role requires --enable-job-invoke");
  }
  if (jobInvokeActionRoles.length > 0 && !enableJobInvoke) {
    throw new CliUsageError("--job-invoke-action-role requires --enable-job-invoke");
  }
  // The incident record lives in meta.incidents and its postmortems in meta.incident_postmortems,
  // neither of which the memory store has — a route answering 404 for every incident would read as
  // "no incidents" rather than "this server cannot hold one" (ADR-0486).
  if (incidentRoles.length > 0 && store === "memory") {
    throw new CliUsageError(
      "--incident-role requires a Postgres store (--store pg or pg-columns): incidents live in" +
        " meta.incidents and their postmortems in meta.incident_postmortems, which the memory store" +
        " does not have.",
    );
  }
  // ADR-0329 refused this flag outright, because the premise it names was true: the binary
  // instantiated no `WorkflowEngine` and `meta.workflow_definitions` had no writer, so there was no
  // source of definitions for one to be built from, and a route over an empty map would have
  // answered `unknown_instance` for every instance.
  //
  // There is a writer now (ADR-0331), so the refusal narrows to the one thing still required: the
  // definitions live in Postgres, so the memory store cannot serve them. Still a refusal rather
  // than a warning, for ADR-0329's reason — a cancellation route that cannot find any instance is
  // worse than one that is absent, because the 404 reads as "no such instance" rather than as
  // "this server has no engine".
  if (workflowCancelRoles.length > 0 && store === "memory") {
    throw new CliUsageError(
      "--workflow-cancel-role requires a Postgres store (--store pg or pg-columns): the engine's" +
        " definitions are loaded from meta.workflow_definitions and its instances are projected" +
        " into meta.workflow_instances, neither of which the memory store has.",
    );
  }
  // The workers claim from meta.workflow_timers / _activities / _job_runs, so the same refusal as
  // the cancellation route and for the same reason — three poll loops against tables that do not
  // exist is worse than no workers, because each claim throws on a cadence rather than once.
  if (workflowWorkers && store === "memory") {
    throw new CliUsageError(
      "--workflow-workers requires a Postgres store (--store pg or pg-columns): the workers claim" +
        " from meta.workflow_timers, meta.workflow_activities and meta.job_runs, none of which the" +
        " memory store has.",
    );
  }
  // A tuning block for a fleet that is not mounted is read, validated and then ignored, which is
  // the silence this family of flags keeps producing. Refused rather than warned, because the
  // operator who passed it believes they changed a lease or a batch size.
  if (workflowWorkerConfig !== null && !workflowWorkers) {
    throw new CliUsageError(
      "--workflow-worker-config has no effect without --workflow-workers: it tunes the worker" +
        " fleet, and no worker is mounted.",
    );
  }
  // The load-bearing refusal of the three. `deferActivities` makes the engine leave a scheduled
  // activity at rest *for a worker to claim*; with no worker claiming, every activity is scheduled
  // and never runs, so an instance stalls at its first activity with no error anywhere — strictly
  // worse than both alternatives. Mounting the workers is the only thing that makes deferral mean
  // anything, so it is required rather than assumed.
  // Refused rather than ignored, on this file's standing rule: a flag whose name asserts something
  // the deployment cannot do is worse than no flag. On `pg-columns` an encrypt-at-rest column is
  // genuinely `BYTEA`, so a plaintext write cannot succeed — the outcome is ciphertext or a boot
  // refusal for a missing key, never the plaintext this flag claims to authorise. Silently
  // accepting it would let an operator believe they had opted into something, which is the shape
  // `--gateway-execution-capture 0` and `--workflow-defer-activities` are both refused for.
  if (allowPlaintextPhi && store === "pg-columns") {
    throw new CliUsageError(
      "--allow-plaintext-phi is not applicable to --store pg-columns: a phi/regulated column is" +
        " BYTEA there, so the write is encrypted or refused for a missing" +
        ` ${COLUMN_ENCRYPTION_SECRET_VAR}, never stored as plaintext. Drop the flag.`,
    );
  }
  if (workflowDeferActivities && !workflowWorkers) {
    throw new CliUsageError(
      "--workflow-defer-activities requires --workflow-workers: deferring leaves every scheduled" +
        " activity at rest for a worker to claim, so with no worker mounted each instance stalls" +
        " at its first activity and nothing reports it.",
    );
  }
  let rateLimitPolicies: RateLimitPolicyDeclaration | null = null;
  if (rateLimitPolicySpecs.length > 0 || rateLimitDefaultPolicyId !== null) {
    // A default with no policies. The declaration needs exactly one policy for the routes that name
    // none — which today is every route — and picking one would be choosing the operator's ceiling.
    if (rateLimitPolicySpecs.length === 0) {
      throw new CliUsageError(
        "--rate-limit-default-policy requires at least one" +
          " --rate-limit-policy <rlp_id>:<limit>:<windowSeconds>",
      );
    }
    let parsedPolicies: readonly DeclaredRateLimitPolicy[];
    try {
      parsedPolicies = rateLimitPolicySpecs.map((spec) => parseRateLimitPolicySpec(spec));
    } catch (err) {
      throw new CliUsageError(
        `invalid --rate-limit-policy: ${err instanceof RateLimitPolicyDeclarationError ? err.message : String(err)}`,
      );
    }
    // With more than one policy the default must be named; with exactly one it is unambiguous, so
    // requiring the operator to say it twice would be ceremony.
    const defaultId =
      rateLimitDefaultPolicyId ??
      (parsedPolicies.length === 1 ? parsedPolicies[0]!.policyId : null);
    if (defaultId === null) {
      throw new CliUsageError(
        "--rate-limit-default-policy is required when more than one --rate-limit-policy is declared",
      );
    }
    const defaultPolicy = parsedPolicies.find((policy) => policy.policyId === defaultId);
    // A default naming a policy nobody declared. Falling back would apply terms the operator did not
    // write down, which is the defect being fixed.
    if (defaultPolicy === undefined) {
      throw new CliUsageError(
        `--rate-limit-default-policy ${defaultId} is not among the declared policies` +
          ` (${parsedPolicies.map((policy) => policy.policyId).join(", ")})`,
      );
    }
    try {
      rateLimitPolicies = declareRateLimitPolicies({ defaultPolicy, policies: parsedPolicies });
    } catch (err) {
      throw new CliUsageError(
        `invalid rate-limit declaration: ${err instanceof RateLimitPolicyDeclarationError ? err.message : String(err)}`,
      );
    }
    // The decision row is the point; under `--store memory` there is no
    // `meta.rate_limit_decisions` to write and the declaration would silently buy only a different
    // in-memory number (`--workflow-cancel-role`'s shape, ADR-0331).
    if (store === "memory") {
      throw new CliUsageError(
        "--rate-limit-policy requires a Postgres store (--store pg or pg-columns): a policy is" +
          " declared so the persisted decision can name it, and there is no" +
          " meta.rate_limit_decisions under --store memory",
      );
    }
  }
  // Record search's per-person limit and its gateway policy (ADR-0651).
  let recordSearchRateLimit = {
    searches: DEFAULT_RECORD_SEARCH_RATE_LIMIT.searches,
    windowSeconds: DEFAULT_RECORD_SEARCH_RATE_LIMIT.windowSeconds,
    concurrent: DEFAULT_RECORD_SEARCH_RATE_LIMIT.concurrent,
  };
  if (
    (recordSearchRateLimitSpec !== null || recordSearchRateLimitPolicyId !== null) &&
    !recordSearch
  ) {
    throw new CliUsageError(
      "--record-search-rate-limit and --record-search-rate-limit-policy require --record-search",
    );
  }
  if (recordSearchRateLimitSpec !== null) {
    const m = /^(\d{1,6}):(\d{1,6})(?::(\d{1,3}))?$/.exec(recordSearchRateLimitSpec);
    const searches = m === null ? 0 : Number(m[1]);
    const windowSeconds = m === null ? 0 : Number(m[2]);
    const concurrent =
      m === null
        ? 0
        : m[3] === undefined
          ? DEFAULT_RECORD_SEARCH_RATE_LIMIT.concurrent
          : Number(m[3]);
    if (
      searches < 1 ||
      windowSeconds < 1 ||
      windowSeconds > 86_400 ||
      concurrent < 1 ||
      concurrent > 100
    ) {
      throw new CliUsageError(
        "--record-search-rate-limit is <searches>:<windowSeconds>[:<concurrent>], whole numbers," +
          " each at least 1, the window at most 86400 seconds and at most 100 at once",
      );
    }
    recordSearchRateLimit = { searches, windowSeconds, concurrent };
  }
  if (recordSearchRateLimitPolicyId !== null) {
    // A policy nobody declared would make the gateway refuse every search (`policy_undeclared_…`),
    // so the name is checked against the declaration here rather than at the first search.
    if (rateLimitPolicies === null) {
      throw new CliUsageError(
        "--record-search-rate-limit-policy requires --rate-limit-policy declaring that policy",
      );
    }
    if (rateLimitPolicies.byPolicyId[recordSearchRateLimitPolicyId] === undefined) {
      throw new CliUsageError(
        `--record-search-rate-limit-policy ${recordSearchRateLimitPolicyId} is not among the declared` +
          ` policies (${Object.keys(rateLimitPolicies.byPolicyId).join(", ")})`,
      );
    }
  }
  let pgIdempotencyStore = false;
  if (idempotencyStoreKind !== null) {
    if (idempotencyStoreKind !== "memory" && idempotencyStoreKind !== "pg") {
      throw new CliUsageError(
        `--idempotency-store must be 'memory' or 'pg', got ${JSON.stringify(idempotencyStoreKind)}`,
      );
    }
    pgIdempotencyStore = idempotencyStoreKind === "pg";
    // There is no `meta.gateway_idempotency_records` under `--store memory`, so the flag would buy
    // a second in-memory Map — `--workflow-cancel-role`'s shape (ADR-0331).
    if (pgIdempotencyStore && store === "memory") {
      throw new CliUsageError(
        "--idempotency-store pg requires a Postgres store (--store pg or pg-columns): there is no" +
          " meta.gateway_idempotency_records under --store memory",
      );
    }
  }
  let retention: RetentionPolicy | null = null;
  if (retentionSpecs.length > 0 && !retentionSweep) {
    // The specs alone would be parsed and then read by nothing — an operator who wrote
    // `--retention job_runs=30` believes their queue is bounded.
    throw new CliUsageError(
      `${RETENTION_FLAG} requires --retention-sweep: the policy is read only by the sweep, so` +
        " without it nothing is pruned",
    );
  }
  if (retentionSweep) {
    if (store === "memory") {
      throw new CliUsageError(
        "--retention-sweep requires a Postgres store (--store pg or pg-columns): there are no" +
          " operational tables to prune under --store memory",
      );
    }
    try {
      retention = resolveRetentionPolicy(retentionSpecs);
    } catch (err) {
      if (err instanceof RetentionPolicyError) throw new CliUsageError(err.message);
      throw err;
    }
  }
  let gatewayExecutionCapture: GatewayExecutionCaptureConfig | null = null;
  if (gatewayCaptureRate !== null) {
    const rate = Number(gatewayCaptureRate);
    if (!Number.isFinite(rate)) {
      throw new CliUsageError(
        `invalid --gateway-execution-capture: ${gatewayCaptureRate} is not a number`,
      );
    }
    // 0 is refused rather than honoured: "capture nothing" is spelled by omitting the flag, and a
    // sink that is mounted and writes nothing is the surface-reports-success-and-records-nothing
    // class this increment exists to close, not a setting.
    if (rate <= 0 || rate > 1) {
      throw new CliUsageError(
        `--gateway-execution-capture must be in (0, 1], got ${gatewayCaptureRate}` +
          (rate === 0 ? " — omit the flag to capture nothing" : ""),
      );
    }
    if (store === "memory") {
      throw new CliUsageError(
        "--gateway-execution-capture requires a Postgres store (--store pg or pg-columns): there" +
          " is no meta.gateway_pipeline_executions under --store memory",
      );
    }
    gatewayExecutionCapture = GatewayExecutionCaptureConfigSchema.parse({
      sampleRate: rate,
      ...(gatewayCaptureOperations.length > 0 ? { operations: gatewayCaptureOperations } : {}),
    });
  } else if (gatewayCaptureOperations.length > 0) {
    // A narrowing with no surface mounted reads as configured and does nothing.
    throw new CliUsageError(
      "--gateway-execution-capture-operation requires --gateway-execution-capture <rate>",
    );
  }
  // A grant with no surface mounted reads as configured and does nothing — the same shape as
  // `--workflow-defer-activities` without `--workflow-workers` (ADR-0333).
  if (platformUserRoles.length > 0 && !platformUserRoutes) {
    throw new CliUsageError(
      "--platform-user-role requires --platform-user-routes: a registry grant with no registry" +
        " surface mounted is silently inert",
    );
  }
  // The same inert-grant rule one surface across, and the surface it names is `--credential-login`
  // rather than a routes flag: the credential routes are built from the material
  // `resolveCredentialAuth` returns, so without a login there is no pepper to hash under and the
  // grant would reach a route that was never mounted.
  // Single sign-on mints through the password login's own material and reads its user store, so
  // without the login there is nothing to exchange an IdP sign-in for (ADR-0490). The two satellite
  // flags are the inert-grant rule: each is silently meaningless without the routes it configures.
  if (oidcLogin && !credentialLogin) {
    throw new CliUsageError(
      "--oidc-login requires --credential-login: a single sign-on is exchanged for the session token" +
        " the login mints, under the login's signing key, for a user the login's store resolves",
    );
  }
  if (oidcLogin && oidcRedirectUri === null) {
    throw new CliUsageError(
      "--oidc-login requires --oidc-redirect-uri: the web app's callback URL, which every tenant's" +
        " identity provider registers and which is never taken from a request",
    );
  }
  if (!oidcLogin && oidcRedirectUri !== null) {
    throw new CliUsageError("--oidc-redirect-uri requires --oidc-login, or it configures nothing");
  }
  if (!oidcLogin && oidcAdminRoles.length > 0) {
    throw new CliUsageError(
      "--oidc-admin-role requires --oidc-login: a provider configured with no sign-in route mounted" +
        " would be a grant to change something nothing reads",
    );
  }
  // SAML sign-in is exchanged for the login's token exactly as OIDC is (ADR-0576), and its two
  // satellite flags configure nothing without it.
  if (samlSso && !credentialLogin) {
    throw new CliUsageError(
      "--saml-sso requires --credential-login: a SAML sign-in is exchanged for the session token the" +
        " login mints, for a user the login's store resolves",
    );
  }
  if (samlSso && samlSpBaseUrl === null) {
    throw new CliUsageError(
      "--saml-sso requires --saml-sp-base-url: the web app's origin, from which every tenant's SP entity" +
        " ID and ACS URL are derived and which is never taken from a request",
    );
  }
  if (!samlSso && samlSpBaseUrl !== null) {
    throw new CliUsageError("--saml-sp-base-url requires --saml-sso, or it configures nothing");
  }
  if (!samlSso && samlAdminRoles.length > 0) {
    throw new CliUsageError(
      "--saml-admin-role requires --saml-sso: a provider configured with no sign-in route mounted would" +
        " be a grant to change something nothing reads",
    );
  }
  if (credentialAdminRoles.length > 0 && !credentialLogin) {
    throw new CliUsageError(
      "--credential-admin-role requires --credential-login: the credential routes hash under the" +
        " same pepper the login verifies with, so a grant with no login mounted is silently inert",
    );
  }
  // The refusal that lets `mtlsClientLookupConfigured` be **one** gate key for a scheme that needs
  // two facts. Without the edge declaration `buildIncomingRequest` drops the forwarded fingerprint,
  // so no request can carry an mtls credential and a registry alone would report the scheme served
  // while nothing could authenticate — the falsely-true direction (ADR-0337). Refused at parse
  // rather than reported at boot because the remedy is a flag the operator is already typing, which
  // is where `--credential-admin-role`'s refusal above draws the same line.
  //
  // One-directional on purpose: `--trusted-edge-client-cert` **without** `--mtls-client` is
  // legitimate and not refused. The declaration governs every forwarded fact — `x-forwarded-for`,
  // `x-forwarded-proto`, `x-forwarded-host` and the TLS version — so a deployment behind a trusted
  // edge that serves no client certificates still wants its client IPs and its TLS floor believed.
  if (mtlsClients.length > 0 && !trustedEdgeClientCert) {
    throw new CliUsageError(
      "--mtls-client requires --trusted-edge-client-cert: a forwarded client-certificate" +
        " fingerprint is dropped unless the edge is declared trusted, so an enrolment with no" +
        " declaration is silently unmatchable",
    );
  }
  // A careers page names its company by the workspace slug in meta.tenants (ADR-0564).
  if (careers && store === "memory") {
    throw new CliUsageError(
      "--careers requires a Postgres store (--store pg or pg-columns): a careers page is found by its workspace's slug in meta.tenants",
    );
  }
  // Each refusal names the one missing flag, because an approval performs every act those flags
  // separately authorise and a queue nobody can approve is the inert-grant shape one surface out.
  if (accessRequestRoutes) {
    const missing: readonly (readonly [boolean, string])[] = [
      [
        store === "memory",
        "a Postgres store (--store pg or pg-columns): requests live in meta.access_requests",
      ],
      [
        !credentialLogin,
        "--credential-login: an approval sets the first user's password under the login's pepper",
      ],
      [
        !platformAdmin,
        "--platform-admin (and its --platform-admin-role): an approval creates a tenant",
      ],
      [
        !platformUserRoutes,
        "--platform-user-routes: an approval provisions a user and grants a membership",
      ],
      [
        credentialAdminRoles.length === 0,
        "--credential-admin-role: an approval sets another user's password",
      ],
    ];
    for (const [absent, what] of missing) {
      if (absent) throw new CliUsageError(`--access-request-routes requires ${what}`);
    }
  } else {
    for (const [flag, value] of [
      ["--access-request-max-pending", accessRequestMaxPending],
      ["--access-request-ttl-hours", accessRequestTtlHours],
      ["--access-request-retention-days", accessRequestRetentionDays],
      ["--access-request-role", accessRequestRole],
    ] as const) {
      if (value !== null) {
        throw new CliUsageError(`${flag} requires --access-request-routes`);
      }
    }
  }
  if (platformUserRoutes && store === "memory") {
    throw new CliUsageError(
      "--platform-user-routes requires a Postgres store (--store pg or pg-columns): the registry is" +
        " meta.users and meta.user_tenant_membership, which the memory store has no tables for",
    );
  }
  if (preferenceRoles.length > 0 && !preferenceRoutes) {
    throw new CliUsageError(
      "--preference-role requires --preference-routes: a grant with no surface mounted is silently" +
        " inert",
    );
  }
  if (preferenceAnyPerson && !preferenceRoutes) {
    throw new CliUsageError(
      "--preference-any-person requires --preference-routes: a grant with no surface mounted is" +
        " silently inert",
    );
  }
  if (preferenceAnyPerson && preferenceRoles.length > 0) {
    // Refused rather than merged: a role list beside a grant to every person narrows nothing, so it
    // would read as a restriction this deployment does not have.
    throw new CliUsageError(
      "--preference-any-person and --preference-role are mutually exclusive: the first grants every" +
        " signed-in person, so a role list beside it would restrict nothing",
    );
  }
  if (preferenceAdminRoles.length > 0 && !preferenceRoutes) {
    throw new CliUsageError(
      "--preference-admin-role requires --preference-routes: it is additive on --preference-role",
    );
  }
  if (preferenceRoutes && store === "memory") {
    throw new CliUsageError(
      "--preference-routes requires a Postgres store (--store pg or pg-columns):" +
        " meta.notification_preferences has no in-memory equivalent",
    );
  }
  // ADR-0489. Each refusal is a flag that would otherwise be silently inert, or — the environment —
  // one whose default would be a claim: a staging deployment defaulted to `production` would serve
  // every production-only flag as on.
  if (!flagRoutes) {
    for (const [given, name] of [
      [flagEnvironment !== null, "--flag-environment"],
      [flagEvaluateRoles.length > 0, "--flag-evaluate-role"],
      [flagAdminRoles.length > 0, "--flag-admin-role"],
    ] as const) {
      if (given) {
        throw new CliUsageError(
          `${name} requires --flag-routes: with no surface mounted it is silently inert`,
        );
      }
    }
  }
  if (fxRatesUrl !== null && !fxRatesSources.includes("ecb")) {
    throw new CliUsageError(
      "--fx-rates-url requires --fx-rates-source ecb: with no such source the URL is never read",
    );
  }
  if (fxRatesOpenExchangeRatesUrl !== null && !fxRatesSources.includes("openexchangerates")) {
    throw new CliUsageError(
      "--fx-rates-openexchangerates-url requires --fx-rates-source openexchangerates: with no such source the URL is never read",
    );
  }
  if ((fxUsdPegsBuiltin || fxUsdPegs.length > 0) && fxRatesSources.length === 0) {
    throw new CliUsageError(
      "--fx-usd-pegs and --fx-usd-peg require --fx-rates-source: a peg derives a rate from a market source's US-dollar quote, and with no source nothing reads it",
    );
  }
  if (agentRuns && agentAdminRoles.length === 0) {
    throw new CliUsageError(
      "--agent-runs requires --agent-admin-role: with nobody able to create an agent or give it a task," +
        " there is nothing for the scheduler to run",
    );
  }
  if (agentAdminRoles.length > 0 && store === "memory") {
    throw new CliUsageError(
      "--agent-admin-role requires a Postgres store (--store pg or pg-columns): agents live in" +
        " meta.agents, which the memory store has no table for",
    );
  }
  if (flagRoutes && store === "memory") {
    throw new CliUsageError(
      "--flag-routes requires a Postgres store (--store pg or pg-columns): flags, targeting rules and" +
        " kill switches live in meta.feature_flags*, which the memory store has no tables for",
    );
  }
  if (flagRoutes && flagEnvironment === null) {
    throw new CliUsageError(
      "--flag-routes requires --flag-environment <preview|staging|production|sandbox>: a flag is" +
        " declared per environment, and no default is safe — assuming production would serve every" +
        " production-only flag on a staging deployment",
    );
  }
  if (metricsHost !== null && metricsPort === null) {
    throw new CliUsageError(
      "--metrics-host needs --metrics-port: there is no metrics listener to bind",
    );
  }
  if (metricsPort !== null && metricsPort !== 0 && metricsPort === port) {
    throw new CliUsageError(
      `--metrics-port ${String(metricsPort)} is the API port: metrics are served on a separate listener` +
        " so they never sit on the public surface",
    );
  }
  // A pool bound with no pool is a setting read, validated and ignored, which reads to an operator
  // as tuned.
  try {
    resolveHttpListenerSettings(httpListener);
  } catch (err) {
    throw new CliUsageError(err instanceof Error ? err.message : String(err));
  }
  const pgPoolFlagsGiven = Object.keys(pgPool);
  if (pgPoolFlagsGiven.length > 0 && store === "memory") {
    throw new CliUsageError(
      "the --pg-* pool flags need a Postgres store (--store pg or pg-columns): --store memory " +
        "opens no database connection, so they would bound nothing.",
    );
  }
  // `meta.files` does not exist under `--store memory`, and the file sub-flags configure a surface
  // that is not there without `--file-routes` — both refused rather than left inert (ADR-0368).
  if (fileRoutes && store === "memory") {
    throw new CliUsageError(
      "--file-routes requires a Postgres store (--store pg or pg-columns): an upload's record lives in meta.files",
    );
  }
  if (
    !fileRoutes &&
    (fileMaxBytes !== null || fileContentTypes.length > 0 || fileUrlTtlSeconds !== null)
  ) {
    throw new CliUsageError(
      "--file-max-bytes, --file-content-type and --file-url-ttl-seconds configure --file-routes, which is not on",
    );
  }
  // The gate reads `meta.tenants`, which the memory store does not have — and unlike a scheduler
  // that would merely go quiet, a gate whose directory throws refuses *every* request with a 503.
  if (tenantStatusGateFlag === "on" && store === "memory") {
    throw new CliUsageError(
      "--tenant-status-gate requires a Postgres store (--store pg or pg-columns): the gate reads" +
        " meta.tenants, which the memory store has no registry for, so every request would be" +
        " refused 503 rather than gated.",
    );
  }
  // The memory store has no registry to gate on, so a default does not reach it; only an explicit
  // request is refused above.
  const tenantStatusGate =
    tenantStatusGateFlag === "on" || (tenantStatusGateFlag === null && store !== "memory");
  const tenantStatusGateSource: ServeOptions["tenantStatusGateSource"] =
    tenantStatusGateFlag === "on"
      ? "flag"
      : tenantStatusGateFlag === "off"
        ? "disabled_by_flag"
        : store === "memory"
          ? "not_applicable"
          : "default";
  // A TTL for a gate that is not mounted is the same silence as `--workflow-worker-config` without
  // workers: read, validated, ignored, and the operator believes they tuned something.
  if (tenantStatusTtlMs !== null && !tenantStatusGate) {
    throw new CliUsageError(
      "--tenant-status-ttl-ms has no effect without --tenant-status-gate: it tunes how long the" +
        " gate caches a tenant's status, and no gate is mounted (--no-tenant-status-gate, or a" +
        " memory store).",
    );
  }
  for (const spec of jobInvokeActionRoles) {
    const idx = spec.indexOf(":");
    if (idx <= 0 || idx === spec.length - 1) {
      throw new CliUsageError(`invalid --job-invoke-action-role: ${spec} (expected action:role)`);
    }
  }
  if (marketplaceAuthoring && store === "memory") {
    throw new CliUsageError(
      "--marketplace-authoring requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (packCatalogFile !== null && store === "memory") {
    throw new CliUsageError("--pack-catalog requires a Postgres store (--store pg or pg-columns)");
  }
  // Without a registered publisher key the only key a pack's signature could be checked against is
  // one supplied beside it, which proves nothing — so a marketplace surface with no key refuses
  // rather than verifying a signature against its own signer. The registry is also built here so an
  // overlapping or ambiguous set is refused at parse rather than at the first install.
  if ((packCatalogFile !== null || marketplaceAuthoring) && packPublisherKeys.length === 0) {
    throw new CliUsageError(
      `${packCatalogFile !== null ? "--pack-catalog" : "--marketplace-authoring"} requires at least one --pack-publisher-key <namespace>:<authorKind>:<publicKeyBase64>: a pack is verified against a key the platform registered, never one shipped with it`,
    );
  }
  // These configure a surface; given without one they would be read by nothing (ADR-0368's rule).
  if (packCatalogFile === null) {
    const inert = [
      ...(packAdminRoles.length > 0 ? ["--pack-admin-role"] : []),
      ...(marketplacePlatformVersion !== null ? ["--marketplace-platform-version"] : []),
      ...(marketplaceTenancy !== null ? ["--marketplace-tenancy"] : []),
      ...(marketplaceTenancyRevisitMs !== null ? ["--marketplace-tenancy-revisit-ms"] : []),
      ...(packPublisherKeys.length > 0 && !marketplaceAuthoring ? ["--pack-publisher-key"] : []),
    ];
    if (inert.length > 0) {
      throw new CliUsageError(
        `${inert.join(", ")} configure${inert.length === 1 ? "s" : ""} a marketplace surface and none is mounted: pass --pack-catalog${inert.includes("--pack-publisher-key") ? " or --marketplace-authoring" : ""}`,
      );
    }
  }
  if (packPublisherKeys.length > 0) {
    try {
      new PackPublisherRegistry(packPublisherKeys.map(parsePackPublisherSpec));
    } catch (err) {
      throw new CliUsageError(
        `invalid --pack-publisher-key set: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (residencyFile !== null && region === null) {
    throw new CliUsageError("--residency-file requires --region (this instance's serving region)");
  }
  if (residencyStore && region === null) {
    throw new CliUsageError("--residency-store requires --region (this instance's serving region)");
  }
  if (residencyStore && store === "memory") {
    throw new CliUsageError(
      "--residency-store requires a Postgres store (--store pg or pg-columns)",
    );
  }
  if (residencyStore && residencyFile !== null) {
    throw new CliUsageError("--residency-store and --residency-file are mutually exclusive");
  }
  if (sloDefaults && sloConfig !== null) {
    throw new CliUsageError("--slo-defaults and --slo-config are mutually exclusive");
  }
  if (sloDefaultsOverride !== null && !sloDefaults) {
    throw new CliUsageError("--slo-defaults-override requires --slo-defaults");
  }
  if (accessReviewsLiveGrants && accessReviewsConfig === null) {
    throw new CliUsageError("--access-reviews-live-grants requires --access-reviews-config");
  }

  // Two configs for one mount is the precedence question again, and here it decides what a
  // tamper-evidence pass covers — so it is refused rather than resolved by a rule nobody reads.
  if (checkpoints && checkpointConfig !== null) {
    throw new CliUsageError("--checkpoints and --checkpoint-config are mutually exclusive");
  }
  if (integrityProof && integrityProofConfig !== null) {
    throw new CliUsageError(
      "--integrity-proof and --integrity-proof-config are mutually exclusive",
    );
  }
  // Refused rather than ignored: on the file route the cadence is the file's `fullFoldEveryPasses`,
  // and with no proof mounted at all the flag would be inert while reading as configured.
  if (integrityProofFullEvery !== null && !integrityProof) {
    throw new CliUsageError(
      integrityProofConfig !== null
        ? "--integrity-proof-full-every applies to --integrity-proof; with --integrity-proof-config set fullFoldEveryPasses in the file"
        : "--integrity-proof-full-every needs --integrity-proof",
    );
  }

  const declaredCapabilities = Object.keys(deletionCapabilityDeclarations);
  if (declaredCapabilities.length > 0 && deletionCapabilities !== null) {
    throw new CliUsageError(
      "--deletion-capability and --deletion-capabilities are mutually exclusive (two declarations" +
        " of one proof's reach — state it once, inline or in the file)",
    );
  }
  if (declaredCapabilities.length > 0) {
    // An INCOMPLETE set is refused naming what is missing, which is what preserves ADR-0328's rule
    // that silence may not answer the reach of an Article 17 proof. `DeletionCapabilitiesSchema` is
    // a total `z.object` with all six keys required for exactly this reason, so a partial inline
    // set would be refused one layer in with six `invalid_type` issues naming neither the flag nor
    // the remedy — this says which subsystems are unanswered, at the layer the operator typed.
    const missing = DELETION_SUBSYSTEMS.filter(
      (s) => deletionCapabilityDeclarations[s] === undefined,
    );
    if (missing.length > 0) {
      throw new CliUsageError(
        `--deletion-capability: ${missing.length.toString()} of ` +
          `${DELETION_SUBSYSTEMS.length.toString()} subsystems undeclared ` +
          `(${[...missing].sort().join(", ")}) — the reach of an Article 17 proof is total or it` +
          " is nothing (ADR-0328), so every subsystem states its disposition",
      );
    }
  }

  if (
    (jwksKeys.length > 0 || jwksFile !== null || jwksUrl !== null) &&
    (jwtIssuer === null || jwtAudience === null)
  ) {
    throw new CliUsageError(
      "--jwt-issuer and --jwt-audience are required when a JWKS is configured",
    );
  }

  // ADR-0479. Silently inert is worse than absent: with no JWKS no foreign token is verified, so
  // there is no IdP scope for the flag to let through, and an operator who passed it believes an
  // IdP's platform roles are honoured.
  if (idpPlatformRoles && jwksKeys.length === 0 && jwksFile === null && jwksUrl === null) {
    throw new CliUsageError(
      "--idp-platform-roles requires a JWKS (--jwks-key, --jwks-file or --jwks-url): with none, no" +
        " foreign token is verified, so there is no IdP scope for it to let through",
    );
  }

  if (jwtOptionalClaims.length > 0) {
    // Refused for an unknown name rather than ignored, because the flag's whole effect is to
    // *remove* a check: a typo would be read as "relaxed nothing", which is the safe answer by
    // accident and silently not the one the operator asked for.
    const unknown = jwtOptionalClaims.filter(
      (c) => !(REQUIRED_JWT_CLAIMS as readonly string[]).includes(c),
    );
    if (unknown.length > 0) {
      throw new CliUsageError(
        `--jwt-optional-claim: unknown claim(s) ${unknown.join(", ")}; this binary can relax only ` +
          `${REQUIRED_JWT_CLAIMS.join(", ")} (nbf is never required, because its absence means valid from issuance)`,
      );
    }
    // Refused when nothing verifies a JWT at all, on the rule that a flag which is silently inert
    // is worse than absent: an operator who relaxed a claim believes they changed what is accepted.
    // Both token paths verify through the same guards -- `--credential-login` mints and verifies its
    // own, a JWKS verifies a foreign one -- so either makes the flag live.
    if (!credentialLogin && jwksKeys.length === 0 && jwksFile === null && jwksUrl === null) {
      throw new CliUsageError(
        "--jwt-optional-claim requires --credential-login or a JWKS (--jwks-key/--jwks-file/--jwks-url): " +
          "with neither, no JWT is verified and relaxing a claim changes nothing",
      );
    }
  }

  if (credentialLogin) {
    // The minted token asserts `iss` and `aud`, and the verifier beside it checks both. Without
    // them the runtime falls back to `https://crossengin.io` / `https://api.crossengin.io`, so a
    // minter using any other issuer would answer `issuer_mismatch` for a token it had just
    // signed -- a login that succeeds and whose token is refused on the next request.
    if (jwtIssuer === null || jwtAudience === null) {
      throw new CliUsageError(
        "--credential-login requires --jwt-issuer and --jwt-audience: the minted token asserts" +
          " both and the gateway verifies both, so they are one declaration",
      );
    }
    if (store === "memory") {
      throw new CliUsageError(
        "--credential-login requires a Postgres store (--store pg or pg-columns): the credential" +
          " lives in meta.users and there is no such table under --store memory",
      );
    }
    // `node.ts` branches on the URL and *discards* the static key specs, so the key derived from
    // OPERATE_TOKEN_SIGNING_KEY would never be registered and every minted token would come back
    // `invalid_signature`. Refused rather than warned: there is no degraded behaviour to protect,
    // and the failure lands at the gateway rather than at the mint, so the mint looks fine in
    // testing.
    if (jwksUrl !== null) {
      throw new CliUsageError(
        "--credential-login and --jwks-url are mutually exclusive: --jwks-url replaces the static" +
          " JWKS, so the key this deployment signs with would not be registered and every login's" +
          " token would be refused invalid_signature",
      );
    }
  } else {
    for (const [flag, value] of [
      ["--session-token-ttl", sessionTokenTtl],
      ["--login-lockout-attempts", loginLockoutAttempts],
      ["--login-lockout-seconds", loginLockoutSeconds],
      ["--min-password-length", minPasswordLength],
    ] as const) {
      if (value !== null) {
        throw new CliUsageError(`${flag} requires --credential-login`);
      }
    }
  }

  // ADR-0477: a warning horizon at or past the deadline window makes every pending request read
  // `approaching` from the moment it is submitted, so the sweep's warning says nothing.
  {
    const warning = deletionWarningDays ?? DEFAULT_DEADLINE_WARNING_DAYS;
    const deadline = deletionRequestDeadlineDays ?? DEFAULT_DEADLINE_DAYS;
    if (warning >= deadline - 1) {
      throw new CliUsageError(
        `--deletion-warning-days (${warning.toString()}) must be less than ` +
          `--deletion-request-deadline-days (${deadline.toString()}) minus 1, or every request ` +
          "reads approaching from submission",
      );
    }
  }

  if (!help && !version) {
    if (pack === null && manifestPath === null) {
      throw new CliUsageError("one of --pack or --manifest is required");
    }
    if (pack !== null && manifestPath !== null) {
      throw new CliUsageError("--pack and --manifest are mutually exclusive");
    }
  }

  return {
    port,
    metricsPort,
    metricsHost: metricsHost ?? DEFAULT_METRICS_HOST,
    otlpEndpoint,
    incomingTraceparent: incomingTraceparent ?? "restart",
    outboundTraceparent: outboundTraceparent ?? "send",
    pack,
    manifestPath,
    store,
    schema,
    apiKeys,
    hmacKeys,
    mtlsClients,
    trustedEdgeClientCert,
    jwksKeys,
    jwksFile,
    jwksUrl,
    jwksRefreshMs,
    jwtIssuer,
    jwtAudience,
    jwtOptionalClaims,
    credentialLogin,
    sessionTokenTtl,
    loginLockoutAttempts,
    loginLockoutSeconds,
    minPasswordLength,
    allowWeakApiKeys,
    idpPlatformRoles,
    licenseFile,
    licenseKey,
    stripeWebhookSecret,
    stripeEntitlementGate,
    moduleBilling,
    aiOverageCeilingUsd: aiOverageCeilingUsd ?? DEFAULT_AI_OVERAGE_CEILING_USD,
    planCatalogFile,
    stripeApiKey,
    billingPortalReturnUrl,
    scheduleMs,
    scheduleTenants,
    scheduleAllTenants,
    pruneLinksMs,
    notificationDrainMs,
    bounceWebhook,
    bounceTransientHours,
    bounceFaxObservations,
    bounceFaxSuppressAfter,
    bounceFaxWindowHours,
    notificationAdminRoles:
      notificationAdminRoles.length > 0 ? notificationAdminRoles : DEFAULT_ADMIN_ROLES,
    notificationAuditRoles,
    emitEntityEvents,
    eventPrefix,
    enableJobInvoke,
    jobInvokeRoles,
    workflowCancelRoles,
    allowPlaintextPhi,
    allowCursorDisclosure,
    acceptPlaintextCursors,
    allowUncoveredSettlement,
    allowDanglingReferences,
    segregationOfDuties,
    columnKeyMode,
    columnKeyTtlMs,
    columnKeySurveyCeiling,
    sensitiveFieldRoles,
    abacPolicies,
    sensitiveFieldClasses,
    classifiedWriteMask,
    workflowWorkers,
    workflowWorkerConfig,
    workflowDeferActivities,
    workflowDefinitionReloadMs:
      workflowDefinitionReloadMs === undefined
        ? DEFAULT_WORKFLOW_DEFINITION_RELOAD_MS
        : workflowDefinitionReloadMs,
    rateLimitPolicies,
    pgIdempotencyStore,
    retention,
    gatewayExecutionCapture,
    platformUserRoutes,
    platformUserRoles,
    credentialAdminRoles,
    incidentRoles,
    oidcLogin,
    oidcRedirectUri,
    oidcAdminRoles,
    samlSso,
    samlSpBaseUrl,
    samlAdminRoles,
    accessRequestRoutes,
    careers,
    accessRequestMaxPending: accessRequestMaxPending ?? 200,
    accessRequestTtlHours: accessRequestTtlHours ?? 72,
    accessRequestRetentionDays: accessRequestRetentionDays ?? 30,
    accessRequestRole: accessRequestRole ?? "erp_admin",
    preferenceRoutes,
    preferenceRoles,
    preferenceAnyPerson,
    preferenceAdminRoles,
    flagRoutes,
    flagEnvironment,
    flagEvaluateRoles,
    flagAdminRoles,
    agentAdminRoles,
    agentRuns,
    teamChat,
    scim,
    scimAdminRoles,
    reportBuilder,
    recordSearch,
    recordSearchRateLimit,
    recordSearchRateLimitPolicyId,
    reportBuilderInMemory,
    reportSchedules,
    reportRunRetentionDays: reportRunRetentionDays ?? DEFAULT_REPORT_RUN_RETENTION_DAYS,
    reportWebhookRetentionDays,
    reportScheduleTickMs,
    agentProposalTtlHours,
    tenantStatusGate,
    tenantStatusGateSource,
    tenantStatusTtlMs,
    preAuthRateLimit,
    jobInvokeActionRoles,
    packCatalogFile,
    marketplaceAuthoring,
    packPublisherKeys,
    marketplacePlatformVersion,
    marketplaceTenancy,
    marketplaceTenancyRevisitMs,
    packAdminRoles: packAdminRoles.length > 0 ? packAdminRoles : ["erp_admin"],
    region,
    residencyFile,
    residencyStore,
    sloConfig,
    sloDefaults,
    sloDefaultsOverride,
    drReadinessConfig,
    accessReviewsLiveGrants,
    accessReviewsConfig,
    certificationConfig,
    auditChainConfig,
    checkpointConfig,
    integrityProofConfig,
    checkpoints,
    integrityProof,
    integrityProofFullEvery,
    auditSamplingRefreshMs,
    platformAdmin,
    platformAdminRoles: platformAdminRoles.length > 0 ? platformAdminRoles : ["platform_admin"],
    // `erp_admin` is what `compileOperateServer`'s own default has always been, so a deployment
    // declaring nothing keeps exactly the grant it had. Widening it here would silently hand
    // `platform_admin` a tenant's settings on every deployment, which is a privilege decision
    // rather than a default.
    adminRoles: adminRoles.length > 0 ? adminRoles : ["erp_admin"],
    jobActorRoles: jobActorRoles.length > 0 ? jobActorRoles : ["erp_admin"],
    fxRatesSources,
    fxRatesUrl,
    fxRatesOpenExchangeRatesUrl,
    fxUsdPegsBuiltin,
    fxUsdPegs,
    aiDesign,
    aiDesignRoles: aiDesignRoles.length > 0 ? aiDesignRoles : ["erp_admin", "platform_admin"],
    perTenantManifests: perTenantManifests || aiDesign || industryPacks,
    industryPacks,
    einvoicing,
    trackTrace,
    trackTraceRoles:
      trackTraceRoles.length > 0
        ? trackTraceRoles
        : ["qualified_person", "regulatory_affairs", "erp_admin"],
    trackTraceDrainMs,
    paymentGatewaySync,
    shipmentTracking,
    // Five a run is 240 a day per company at the declared half-hourly cadence, inside the daily
    // quota DHL's developer portal documents for a free key (250); raise it with a paid key.
    shipmentTrackingPerRun: shipmentTrackingPerRun ?? 5,
    bankFeeds,
    bankFeedAdminRoles: bankFeedAdminRoles.length > 0 ? bankFeedAdminRoles : ["erp_admin"],
    bankFeedRevocationSweepMs: bankFeedRevocationSweepMs ?? REVOCATION_SWEEP_INTERVAL_MS,
    integrations,
    messageSenders,
    integrationsDrainMs,
    integrationsRetentionDays,
    integrationsAllowLoopback,
    consoleUrl,
    aiModel,
    manifestRefreshMs,
    aiMaxUsdPerMonth,
    designReview,
    integrityVerdictRoutes,
    integrityVerdictPlatformRoles,
    integrityVerdictTenantRoles,
    designReviewRoles: designReviewRoles.length > 0 ? designReviewRoles : ["platform_admin"],
    requireDesignReview,
    allowDesignSelfApproval,
    meteringConfig,
    stripeUsageSyncConfig,
    aiMaxRequestDollars,
    aiFeatureCeilings,
    aiProviderTimeoutMs,
    aiMaxOutputTokens,
    aiModelPrice,
    allowUnpricedModel,
    aiDocumentExtractionVendor,
    aiProviderRef,
    aiTenantPseudonym,
    notificationTemplateRoutes,
    notificationTemplateAuthorRoles:
      notificationTemplateAuthorRoles.length > 0 ? notificationTemplateAuthorRoles : ["erp_admin"],
    notificationTemplateApproverRoles:
      notificationTemplateApproverRoles.length > 0
        ? notificationTemplateApproverRoles
        : ["platform_admin"],
    // No default, deliberately: authoring in a category that ignores a recipient's opt-out is how a
    // marketing blast reaches someone who unsubscribed, so it is nobody's privilege until granted.
    notificationTemplateUnconditionalRoles,
    auditReadRoutes,
    auditReadTenantRoles: auditReadTenantRoles.length > 0 ? auditReadTenantRoles : ["erp_admin"],
    auditReadPlatformRoles:
      auditReadPlatformRoles.length > 0 ? auditReadPlatformRoles : ["platform_admin"],
    // No default: an empty list means every reader gets the redacted view, which is the correct
    // default for a surface whose whole point is that reading pii is a separate, granted privilege.
    auditReadSensitiveRoles,
    auditReadSensitiveClasses,
    auditReadMaxRangeDays,
    readStateRoutes,
    readStateRoles,
    readStateAnyPerson,
    readStateBackfillRoles,
    subjectAccessRoles,
    subjectAccessCeiling,
    subjectErasure,
    subjectErasureRetentionSweepMs,
    unusualEntriesRoles,
    unusualEntriesCeiling,
    unusualEntriesScanHours,
    payrollLinkReminderDays,
    recordImport,
    tenantErasureRoutes,
    // No default: irreversibly destroying a tenant's business data is nobody's privilege until it is
    // granted by name, not even the platform admin's by inheritance.
    tenantErasureRoles,
    tenantDeletionRoutes,
    // No default: this is the most destructive act the platform can perform, so it is nobody's
    // privilege until granted by name.
    tenantDeletionRoles,
    tenantTombstoneReadRoles,
    deletionRequestRoutes,
    // No defaults, for the same reason as the delete grant above: submitting a request for a tenant's
    // erasure, and attesting that the subject's identity was checked, are each granted by name.
    deletionRequestSubmitRoles,
    deletionRequestVerifyRoles,
    deletionRequestReadRoles,
    // No default: listing every tenant whose deletion is in doubt, and resolving one, is granted by
    // name like the rest of this flow.
    deletionRequestReconcileRoles,
    deletionStrandedAfterMs,
    deletionEscalationConfig,
    deletionCapabilities,
    deletionCapabilityDeclarations:
      Object.keys(deletionCapabilityDeclarations).length > 0
        ? deletionCapabilityDeclarations
        : null,
    deletionSubjectScope,
    deletionAuditEveryTicks,
    deletionWarningDays,
    deletionSweepStallAfter,
    deletionRequestDeadlineDays,
    deletionRunnerMs,
    deletionRunnerExecutedBy,
    deletionGraceDays,
    deletionRunnerBatchSize,
    maxRequestBodyBytes,
    fileRoutes,
    fileMaxBytes,
    fileContentTypes: [...new Set(fileContentTypes)],
    fileUrlTtlSeconds,
    pgPool,
    httpListener,
    maxRequestBodyRoutes: parsedRouteLimits.limits,
    defaultScheme,
    help,
    version,
  };
}

/**
 * Options for the `prune-links` maintenance subcommand — sweep a tenant's
 * dangling m2m association links from the JSONB store's `operate_entity_links`
 * table. Always runs against the JSONB store (the column store's join-table FKs
 * cascade, so it never dangles), so there is no `--store` flag.
 */
export interface PruneOptions {
  readonly pack: string | null;
  readonly manifestPath: string | null;
  readonly schema: string | null;
  readonly tenantId: string | null;
  /** Sweep every active tenant from meta.tenants (mutually exclusive with --tenant). */
  readonly allTenants: boolean;
  /** Report what would be pruned without deleting anything. */
  readonly dryRun: boolean;
  readonly help: boolean;
}

const TENANT_ID_RE = /^[0-9a-fA-F-]{1,64}$/;

/**
 * Parses the argv *after* the `prune-links` subcommand token into
 * `PruneOptions`. Shares the manifest-source + `--schema` flags with `serve`
 * and adds a required `--tenant`.
 */
export function parsePruneArgs(argv: readonly string[]): PruneOptions {
  let pack: string | null = null;
  let manifestPath: string | null = null;
  let schema: string | null = null;
  let tenantId: string | null = null;
  let allTenants = false;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    const consumed = (): number => (isInline(arg) ? 0 : 1);
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--pack" || arg.startsWith("--pack=")) {
      pack = takeValue(arg, next, "--pack");
      i += consumed();
    } else if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      manifestPath = takeValue(arg, next, "--manifest");
      i += consumed();
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      schema = takeValue(arg, next, "--schema");
      i += consumed();
    } else if (arg === "--tenant" || arg.startsWith("--tenant=")) {
      tenantId = takeValue(arg, next, "--tenant");
      i += consumed();
    } else if (arg === "--all-tenants") {
      allTenants = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }

  if (!help) {
    if (pack === null && manifestPath === null) {
      throw new CliUsageError("one of --pack or --manifest is required");
    }
    if (pack !== null && manifestPath !== null) {
      throw new CliUsageError("--pack and --manifest are mutually exclusive");
    }
    if (tenantId === null && !allTenants) {
      throw new CliUsageError("prune-links requires --tenant <uuid> or --all-tenants");
    }
    if (tenantId !== null && allTenants) {
      throw new CliUsageError("--tenant and --all-tenants are mutually exclusive");
    }
    if (tenantId !== null && !TENANT_ID_RE.test(tenantId)) {
      throw new CliUsageError(`invalid --tenant: ${tenantId}`);
    }
  }

  return { pack, manifestPath, schema, tenantId, allTenants, dryRun, help };
}

/**
 * Options for the `document-indexes` maintenance subcommand: build the JSONB store's per-manifest
 * unique indexes **as the table's owner**, before the API boots.
 *
 * It exists because of a measured interaction between two fixes. ADR-0423 enforces a declared
 * `unique` field on `--store pg` with one partial unique expression index per field on the shared
 * `meta.operate_entity_records`, created from the served manifest; ADR-0424 connects the API as a
 * confined role that owns nothing. Postgres refuses `CREATE INDEX` to a non-owner — and refuses
 * `CREATE INDEX IF NOT EXISTS` too, even when the index exists, because the ownership check comes
 * first. So on the shipped stack the API alone could never build one, and every declared unique
 * field read `index_not_owner` at boot. The owner already runs two one-shots before the API
 * (`migrate`, `app-role`); this is the third, and it is the only step that reads the manifest.
 */
export interface DocumentIndexesOptions {
  readonly pack: string | null;
  readonly manifestPath: string | null;
  readonly schema: string | null;
  readonly help: boolean;
}

/** Parses the argv *after* the `document-indexes` token. */
export function parseDocumentIndexesArgs(argv: readonly string[]): DocumentIndexesOptions {
  let pack: string | null = null;
  let manifestPath: string | null = null;
  let schema: string | null = null;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    const consumed = (): number => (isInline(arg) ? 0 : 1);
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--pack" || arg.startsWith("--pack=")) {
      pack = takeValue(arg, next, "--pack");
      i += consumed();
    } else if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      manifestPath = takeValue(arg, next, "--manifest");
      i += consumed();
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      schema = takeValue(arg, next, "--schema");
      i += consumed();
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }
  if (!help) {
    if (pack === null && manifestPath === null) {
      throw new CliUsageError("one of --pack or --manifest is required");
    }
    if (pack !== null && manifestPath !== null) {
      throw new CliUsageError("--pack and --manifest are mutually exclusive");
    }
  }
  return { pack, manifestPath, schema, help };
}

/** The largest per-company monthly AI overage ceiling the flag accepts (ADR-0526). */
export const MAX_AI_OVERAGE_CEILING_USD = 100_000;

export const documentIndexesHelpText = `operate-server document-indexes — build the JSONB store's unique indexes as the owner

Usage:
  operate-server document-indexes --pack <name> [--schema <name>]
  operate-server document-indexes --manifest <file.json> [--schema <name>]

Creates one partial unique index per declared unique field of the manifest on
meta.operate_entity_records, the table --store pg serves from. Run it as the
table's OWNER (the role that ran migrate), before the API boots: the API's own
role owns nothing, and Postgres refuses CREATE INDEX to a non-owner even when the
index already exists. Idempotent. Uses standard PG* env vars for the connection.

It also builds the unique indexes of every industry pack this deployment can sell
(the packs whose ancestry contains the manifest's slug, ADR-0534), because a company
given a pack under --industry-packs is served that pack's manifest from the same
table. A pack index is withheld, and named, where another manifest on the
deployment carries the field without the same uniqueness.

A field whose existing rows already hold duplicates is reported and skipped,
never fixed: deduplicate, then re-run. Exits 1 when an index could not be built
for a reason other than duplicates (most often: this is not the owner), 2 on a
usage error, 0 otherwise.

Options:
  --pack <name>        Built-in vertical pack: ${BUILTIN_PACK_NAMES.join(", ")}
  --manifest <file>    Path to a resolved manifest JSON document
  --schema <name>      Schema holding operate_entity_records (default meta)
  -h, --help           Show this help
`;

/**
 * Options for the `column-schema` maintenance subcommand: apply `--store pg-columns`' DDL **as the
 * schema's owner** and grant the serving role its DML, before the API boots.
 *
 * `document-indexes`' reason one store over (ADR-0423). Measured on PG 16 as the shipped serving
 * role, the column store's boot DDL raised at its first statement (`CREATE SCHEMA IF NOT EXISTS`,
 * `permission denied for database`), and every later statement is refused to a non-owner even when
 * its object exists — `CREATE TABLE IF NOT EXISTS` by schema privilege, `ADD COLUMN IF NOT EXISTS`
 * and `CREATE INDEX IF NOT EXISTS` by ownership — so the API cannot apply it and only verifies.
 */
export interface ColumnSchemaOptions {
  readonly pack: string | null;
  readonly manifestPath: string | null;
  readonly schema: string | null;
  /** Roles granted USAGE on the schema and the four DML privileges on every planned table. */
  readonly grantTo: readonly string[];
  /**
   * The store the API serves (ADR-0547), or `null` when not given. The compose runs this one-shot on
   * every `up` whatever the store, with `--store ${OPERATE_STORE:-pg}`, so that the `eraser-role`
   * step after it can grant on the tables it creates; on any store but `pg-columns` there are no
   * per-entity tables and the run is a named no-op rather than DDL for a store nobody serves.
   */
  readonly store: StoreKind | null;
  readonly help: boolean;
}

/** Why a `column-schema` run applies nothing, or `null` when it applies the pg-columns DDL. */
export function columnSchemaSkipReason(options: Pick<ColumnSchemaOptions, "store">): string | null {
  if (options.store === null || options.store === "pg-columns") return null;
  return options.store === "pg"
    ? "--store pg keeps every record in meta.operate_entity_records, so there are no per-entity tables to apply or grant; nothing done"
    : "--store memory keeps nothing in Postgres; nothing done";
}

const STORE_KINDS: readonly StoreKind[] = ["memory", "pg", "pg-columns"];

const ROLE_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

/** Parses the argv *after* the `column-schema` token. */
export function parseColumnSchemaArgs(argv: readonly string[]): ColumnSchemaOptions {
  let pack: string | null = null;
  let manifestPath: string | null = null;
  let schema: string | null = null;
  const grantTo: string[] = [];
  let store: StoreKind | null = null;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    const consumed = (): number => (isInline(arg) ? 0 : 1);
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--pack" || arg.startsWith("--pack=")) {
      pack = takeValue(arg, next, "--pack");
      i += consumed();
    } else if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      manifestPath = takeValue(arg, next, "--manifest");
      i += consumed();
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      schema = takeValue(arg, next, "--schema");
      i += consumed();
    } else if (arg === "--store" || arg.startsWith("--store=")) {
      const value = takeValue(arg, next, "--store");
      if (!(STORE_KINDS as readonly string[]).includes(value)) {
        throw new CliUsageError(
          `--store must be one of ${STORE_KINDS.join(", ")} (got '${value}'; OPERATE_STORE in deploy/.env)`,
        );
      }
      store = value as StoreKind;
      i += consumed();
    } else if (arg === "--grant-to" || arg.startsWith("--grant-to=")) {
      const role = takeValue(arg, next, "--grant-to");
      if (!ROLE_NAME.test(role)) {
        throw new CliUsageError(
          `--grant-to: '${role}' is not a role name (letters, digits, _ and $)`,
        );
      }
      if (!grantTo.includes(role)) grantTo.push(role);
      i += consumed();
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }
  if (!help) {
    if (pack === null && manifestPath === null) {
      throw new CliUsageError("one of --pack or --manifest is required");
    }
    if (pack !== null && manifestPath !== null) {
      throw new CliUsageError("--pack and --manifest are mutually exclusive");
    }
  }
  return { pack, manifestPath, schema, grantTo, store, help };
}

export const columnSchemaHelpText = `operate-server column-schema — apply --store pg-columns' tables as the owner

Usage:
  operate-server column-schema --pack <name> [--store <kind>] [--schema <name>] [--grant-to <role>]...
  operate-server column-schema --manifest <file.json> [--store <kind>] [--schema <name>] [--grant-to <role>]...

Creates and migrates the per-entity tables --store pg-columns serves from (the
same DDL the API applied at boot before it connected as a role that owns
nothing), then grants each --grant-to role USAGE on the schema and SELECT,
INSERT, UPDATE and DELETE on every planned table. Run it as the schema's OWNER
(the role that runs migrate), before the API boots, for the pack the API
serves: Postgres refuses CREATE TABLE IF NOT EXISTS and ADD COLUMN IF NOT EXISTS
to a non-owner even when the object exists, so the API only verifies the schema
and refuses at boot, naming what is missing, when it does not match the
manifest. Idempotent. Uses standard PG* env vars for the connection.

Exits 1 when the DDL or a grant fails, 2 on a usage error, 0 otherwise. A unique
index that existing duplicate rows prevent is reported and does not fail it.

Options:
  --pack <name>        Built-in vertical pack: ${BUILTIN_PACK_NAMES.join(", ")}
  --manifest <file>    Path to a resolved manifest JSON document
  --schema <name>      Schema holding the entity tables (default public)
  --grant-to <role>    A role to grant DML to (repeatable); none grants nothing
  --store <kind>       The store the API serves: pg-columns applies; pg and memory
                       are a no-op that exits 0 (the compose one-shot passes
                       OPERATE_STORE here on every up)
  -h, --help           Show this help
`;

export const pruneHelpText = `operate-server prune-links — remove a tenant's dangling m2m association links

Usage:
  operate-server prune-links --pack <name> --tenant <uuid> [--schema <name>]
  operate-server prune-links --manifest <file.json> --all-tenants [--dry-run]

Sweeps the JSONB store's operate_entity_links table, deleting links whose left
or right record no longer exists (the column store's join-table FKs cascade, so
this is JSONB-store-only). Reports pruned/kept per relation. Uses standard PG*
env vars for the connection.

Options:
  --pack <name>        Built-in vertical pack: ${BUILTIN_PACK_NAMES.join(", ")}
  --manifest <file>    Path to a resolved manifest JSON document
  --tenant <uuid>      Tenant to sweep (one of this or --all-tenants)
  --all-tenants        Sweep every active tenant in meta.tenants
                       (mutually exclusive with --tenant)
  --schema <name>      Postgres schema for the entity store (default meta)
  --dry-run            Report what would be pruned without deleting anything
  --help, -h           Show this help
`;

/**
 * Options for the `verify-chain` maintenance subcommand — read a scope's forensic audit chain (with a
 * signer-free reader) and verify hash-chain integrity + per-entry signatures against the crypto-pg key
 * registry. Read-only; uses standard PG* env vars.
 */
export interface VerifyChainOptions {
  readonly tenantId: string | null;
  /** Verify the platform (null-tenant) chain (mutually exclusive with --tenant). */
  readonly platform: boolean;
  readonly schema: string | null;
  readonly format: "human" | "json";
  /** Verify only the suffix after the latest persisted checkpoint (bounded), instead of from genesis. */
  readonly fromCheckpoint: boolean;
  readonly help: boolean;
}

/** Parses the argv *after* the `verify-chain` token. Requires exactly one of --tenant / --platform. */
export function parseVerifyChainArgs(argv: readonly string[]): VerifyChainOptions {
  let tenantId: string | null = null;
  let platform = false;
  let schema: string | null = null;
  let format: "human" | "json" = "human";
  let fromCheckpoint = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    const consumed = (): number => (isInline(arg) ? 0 : 1);
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--tenant" || arg.startsWith("--tenant=")) {
      tenantId = takeValue(arg, next, "--tenant");
      i += consumed();
    } else if (arg === "--platform") {
      platform = true;
    } else if (arg === "--from-checkpoint") {
      fromCheckpoint = true;
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      schema = takeValue(arg, next, "--schema");
      i += consumed();
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      const raw = takeValue(arg, next, "--format");
      if (raw !== "human" && raw !== "json")
        throw new CliUsageError(`invalid --format: ${raw} (human|json)`);
      format = raw;
      i += consumed();
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }

  if (!help) {
    if (tenantId === null && !platform) {
      throw new CliUsageError("verify-chain requires --tenant <uuid> or --platform");
    }
    if (tenantId !== null && platform) {
      throw new CliUsageError("--tenant and --platform are mutually exclusive");
    }
    if (tenantId !== null && !TENANT_ID_RE.test(tenantId)) {
      throw new CliUsageError(`invalid --tenant: ${tenantId}`);
    }
  }

  return { tenantId, platform, schema, format, fromCheckpoint, help };
}

export const verifyChainHelpText = `operate-server verify-chain — verify a forensic audit chain's integrity + signatures

Usage:
  operate-server verify-chain --tenant <uuid> [--schema <name>] [--format human|json]
  operate-server verify-chain --platform [--format json]

Reads the scope's meta.forensic_chain_entries with a signer-free reader, folds the
hash chain from genesis, and verifies each entry's Ed25519 signature against the
public key resolved from the crypto-pg key registry (meta.crypto_keys). Read-only.

It also audits the scope's whole anchor table, meta.forensic_chain_checkpoints, and
reports that beneath the chain's own verdict — every row, not the newest one, so a
checkpoint row the contract refuses is found wherever it sits (ADR-0375). Exits 0
only when the chain verifies AND that audit found nothing AND it read the whole
table; a scan the ceiling stopped did not read everything, and an exit code has no
third answer for that.

With --from-checkpoint, verifies only the suffix after the scope's latest persisted
checkpoint (bounded cost for long chains) — integrity anchored at the checkpoint's
root hash, signatures over just the suffix. It falls back to a full verify in four
cases, not one: no checkpoint for this scope yet, an anchor recording no verified
prefix, an anchor predating the provenance column, and an anchor this binary cannot
read. The header names which.

Whether a checkpoint's root hash is compared against the chain entry at its
sequence turns on one thing: was the prefix read? A fold from genesis reads it and
asks, so the full mode asks — and so do all four of the --from-checkpoint fallbacks
above, since each of them folds from genesis. The one path that does not ask is a
bounded verify over an anchor it admitted, which by definition did not read the
prefix. A full fold over a chain holding a row this binary cannot read does not ask
either, because a correspondence computed from an incomplete chain would blame the
wrong table (ADR-0375). The audit says which case it is on its own line rather than
going quiet.

Options:
  --tenant <uuid>      Tenant chain to verify (one of this or --platform)
  --platform           Verify the platform (null-tenant) chain
  --from-checkpoint    Verify only the suffix after the latest checkpoint (bounded)
  --schema <name>      Postgres schema for the chain (default meta)
  --format <fmt>       Output format: human (default) or json
  --help, -h           Show this help
`;

export const helpText = `operate-server — serve a resolved CrossEngin manifest as a live multi-tenant API

Usage:
  operate-server --pack <name> [options]
  operate-server --manifest <file.json> [options]

Subcommands (each takes --help):
  prune-links          Remove a tenant's dangling m2m links
  document-indexes     Build --store pg's unique indexes as the table owner (before the API)
  column-schema        Apply --store pg-columns' tables and grants as the owner (before the API)
  verify-chain         Verify the audit chain's links, signatures and anchors
  replay               Re-derive each subsystem's projections from its log and report drift
  rekey                Move one tenant's at-rest column key to a fresh random data key
  backfill-bill-withholding  Stamp legacy bills' withholding from their posted -GL entries
  backfill-erasure-periods  Record the period older scheduled erasure deletions were counted with
  backfill-gratuity-receivables  Stamp what leavers still owe on settlements reversed to the receivable
  fx-backfill          Record the ECB's reference rates for past dates, as the daily refresh would
  card-reference-survey  List payments recorded on a refunded card payment's reference (reads only)
  set-credential       Set a user's login password (the bootstrap path; no mail channel)
  ai-pseudonym-lookup  Name the tenant an AI provider's report means by its ctp_ pseudonym
  stripe-catalog       Create the Stripe products and prices module billing reads (STRIPE_API_KEY)
  einvoice             Onboard or renew a ZATCA unit, onboard an ETA unit, register a UAE ASP; submit pending e-invoices

Manifest source (exactly one):
  --pack <name>        Built-in vertical pack: ${BUILTIN_PACK_NAMES.join(", ")}
  --manifest <file>    Path to a resolved manifest JSON document

Options:
  --port <n>           Port to listen on (default 8787)
  --metrics-port <n>   Serve Prometheus metrics on a separate listener at this port (GET /metrics;
                       no credential, never the API port). Off unless given. No tenant, user,
                       record or path appears in any label (ADR-0597)
  --metrics-host <ip>  Address the metrics listener binds to (default 127.0.0.1); a non-loopback
                       address is warned about at boot. Needs --metrics-port
  --otlp-endpoint <url>
                       Export sampled request and outbound-call spans to an OpenTelemetry
                       collector over OTLP/HTTP JSON (<url>/v1/traces). Off unless given; headers
                       (a collector token) come from OTEL_EXPORTER_OTLP_HEADERS, never argv. No
                       tenant, user, record, path or host appears in a span (ADR-0603)
  --incoming-traceparent <restart|honour>
                       What a request's W3C traceparent is taken as (ADR-0623). restart (default):
                       every request starts a new trace and the caller's is kept as a span link,
                       so a caller chooses neither the trace id nor whether it is sampled. honour:
                       join the caller's trace — only behind an edge that sets or vets the header
  --outbound-traceparent <send|omit>
                       Whether outbound calls (AI providers, Stripe, mail, webhooks, ...) carry a
                       traceparent (default send). omit keeps the exported client span and
                       withholds the header from the third party (ADR-0623)
  --store <kind>       Entity store: memory | pg (JSONB) | pg-columns (typed
                       per-entity tables) (default memory)
  --allow-plaintext-phi
                       Serve a manifest with phi/regulated fields from a store
                       that cannot encrypt them (pg | memory). Off by default:
                       those stores hold a classified field as plaintext, so a
                       manifest declaring one is refused at boot unless this
                       says otherwise. Not applicable to pg-columns, which
                       encrypts (set COLUMN_ENCRYPTION_SECRET in the
                       environment -- never argv, which ps can read).
  --allow-dangling-references
                       On --store pg, keep storing a reference to a record that
                       does not exist and deleting a record others reference.
                       Off by default: such a write is refused 422 (or 500 when
                       the server wrote the reference), a restrict delete 409,
                       and cascade / set_null deletes apply as the column
                       store's foreign keys do. Declared unique fields stay
                       enforced either way.
  --allow-cursor-disclosure
                       Serve plaintext keyset cursors on a list whose abac
                       policy filters rows. Off by default: nextCursor is
                       base64url JSON derived from the last row the STORE
                       returned, which under filtering may be a row the caller
                       was never shown -- so it names withheld rows' positions,
                       and at limit=1 their ids. Set CURSOR_ENCRYPTION_SECRET in
                       the environment (never argv) to seal them instead; this
                       flag only accepts the disclosure, and does not suppress
                       sealing when a secret is set.
  --accept-plaintext-cursors
                       On a deployment that seals cursors, keep opening a
                       legacy unsealed one. Off by default: an unsealed cursor
                       is refused 400 cursor_plaintext_refused, because it is
                       bound to nothing and a client can build one. Pass it for
                       the length of a rollout that turns sealing on.
                       CURSOR_ENCRYPTION_SECRET_PREVIOUS (with
                       CURSOR_ENCRYPTION_PREVIOUS_UNTIL, at most seven days
                       ahead) keeps a rotated-out key opening cursors; raise
                       CURSOR_ENCRYPTION_GENERATION by one with each rotation.
  ${ALLOW_UNCOVERED_SETTLEMENT_FLAG}
                       Let a document be marked paid while completed payments do
                       not cover its total. Off by default: the aging report
                       drops a document that is not open, so it then shows
                       nothing owed while the GL control account still carries
                       the residual, and nothing reconciles the two. An
                       uncovered document is recoverable -- record the payment
                       and the two views agree -- which is why this is a flag
                       and not a refusal with no way past it. The boot survey
                       reports which documents are unguarded either way.
  --segregation-of-duties
                       Refuse an approve-class transition (approve, post,
                       mark_paid, reimburse, Payment.complete) fired by the
                       person recorded as the record's creator (422
                       maker_cannot_approve). A record with no recorded creator
                       -- created before creators were stamped, or by an api-key
                       naming no person -- is refused too, because nothing shows
                       a second person checked it. Off by default: a single-user
                       tenant has no second person.
  --column-key-mode <m>
                       How the at-rest column key is obtained: derived | envelope
                       (default derived). derived recomputes it per tenant from
                       COLUMN_ENCRYPTION_SECRET and stores nothing, so it cannot
                       be destroyed and an erased tenant's PHI stays recoverable
                       from any backup for as long as that secret exists.
                       envelope stores a wrapped per-tenant data key, so
                       destroying the row bounds recovery to backups taken
                       before it, until those expire. A tenant that already has
                       a schema is seeded from the derived key to keep its
                       ciphertext readable, and is then NOT shreddable; one
                       provisioned fresh gets a random key and is. Use
                       'operate-server rekey' to move a seeded tenant to a
                       random key, which is what makes a destruction mean
                       anything.
  --column-key-ttl-ms <n>  How long a resolved per-tenant column key is served
                       from memory (${COLUMN_KEY_TTL_BOUNDS.min.toString()}..${COLUMN_KEY_TTL_BOUNDS.max.toString()}, default ${DEFAULT_COLUMN_KEY_TTL_MS.toString()}). A rekey
                       changes that key out of process, so until the entry
                       expires this process's reads of the rekeyed tenant raise
                       'Wrong key or corrupt data' and its WRITES would store
                       new values under the old key. Lower it before a rekey,
                       or quiesce the tenant for the window.
  ${COLUMN_KEY_SURVEY_CEILING_FLAG} <n>
                       How many tenants the boot column-key survey reads one at
                       a time when this role is confined by row-level security
                       (${COLUMN_KEY_SURVEY_CEILING_BOUNDS.min.toString()}..${COLUMN_KEY_SURVEY_CEILING_BOUNDS.max.toString()}, default ${PER_TENANT_SURVEY_CEILING.toString()}). Past it the rest are
                       reported as unexamined, never as consistent, and the line
                       says where it stopped. Each tenant costs up to four round
                       trips (two for the key survey, two for the ciphertext
                       scan; ~3.5 s per 10,000 tenants on loopback), so raising
                       it lengthens every pg-columns boot.
  --schema <name>      Postgres schema for the entity store (default meta;
                       public for pg-columns)
  --scheme <proto>     Default request scheme: http | https (default http)
  --api-key <spec>     API key binding key:role:tenant[:principalId] (repeatable;
                       the token IS a credential and argv is readable via ps, so
                       prefer OPERATE_API_KEY_SPECS — newline/comma-separated)
  --hmac-key <spec>    HMAC request-signing key keyId:role:tenant:principalId
                       (repeatable; all four fields required). The key id is NOT
                       a credential — it travels in the clear in every signed
                       request — so argv is fine; the secret is
                       REQUEST_SIGNING_SECRET in the environment. Declaring a
                       key with no secret set refuses the boot. principalId must
                       be a provisioned meta.users UUID: unlike --api-key there
                       is no bare form and no shared placeholder principal.
  --mtls-client <spec> Enrolled client certificate
                       fingerprint:role:tenant:principalId (repeatable; all four
                       fields required). The fingerprint is the certificate's
                       sha256 as 64 hex chars — openssl x509 -outform der |
                       openssl dgst -sha256. Nothing here is secret, so there is
                       no environment route: a fingerprint is derived from what
                       the client presents to everyone. Requires
                       --trusted-edge-client-cert, without which the forwarded
                       fingerprint is dropped and the enrolment cannot match.
  --trusted-edge-client-cert
                       Believe this request's forwarded facts: the edge performs
                       mutual TLS and OVERWRITES CrossEngin-Client-Cert-Sha256,
                       CrossEngin-Tls-Version and x-forwarded-*. Without it those
                       headers are dropped, because a caller can set any of them.
                       Legitimate on its own: it governs client IPs and the TLS
                       floor whether or not any certificate is enrolled.
  --jwks-key <spec>    JWKS public key kid:base64-ed25519-pubkey (repeatable)
  --jwks-file <file>   JSON [{kid, publicKeyBase64}, ...] of the IdP's keys
  --jwks-url <url>     Remote JWKS endpoint (cached, refetched on kid rotation)
  --jwks-refresh-ms <n> Background JWKS refresh interval (with --jwks-url; >=1000)
  --jwt-issuer <iss>   Expected JWT issuer (required with a JWKS)
  --jwt-audience <aud> Expected JWT audience (required with a JWKS)
  --jwt-optional-claim <claim>
                       Accept a bearer token that OMITS this claim (repeatable; one of
                       ${REQUIRED_JWT_CLAIMS.join(", ")}). Every one is required by default, and a
                       present-but-unusable value is refused either way. The boot line
                       names what each relaxation costs. Needs --credential-login or a JWKS
  --credential-login   Mount POST /v1/auth/token, which turns a password into a session
                       token the gateway's own JWKS stage verifies. Needs a Postgres
                       store, --jwt-issuer, --jwt-audience, and ${CREDENTIAL_PEPPER_VAR}
                       plus ${TOKEN_SIGNING_KEY_VAR} in the environment (never argv --
                       ADR-0301). The token's public key is DERIVED from the signing
                       seed, so there is no second declaration to keep in step, which
                       is also why this is mutually exclusive with --jwks-url
  --session-token-ttl <n>
                       Session token lifetime in seconds (${MIN_SESSION_TOKEN_SECONDS.toString()}..${MAX_SESSION_TOKEN_SECONDS.toString()},
                       default ${DEFAULT_SESSION_TOKEN_SECONDS.toString()}). Also how long a revoked or downgraded
                       membership keeps its old role: the role is read at mint time and
                       frozen in the token, so this is the staleness window
  --login-lockout-attempts <n>
                       Consecutive wrong passwords before an account locks (>= ${MIN_LOGIN_LOCKOUT_ATTEMPTS.toString()},
                       default ${DEFAULT_LOGIN_LOCKOUT_ATTEMPTS.toString()}). A lower value is REFUSED rather than raised
                       for you: a threshold of 1 locks a real user out on one typo
  --login-lockout-seconds <n>
                       How long that lock lasts (>= ${MIN_LOGIN_LOCKOUT_SECONDS.toString()}, default ${DEFAULT_LOGIN_LOCKOUT_SECONDS.toString()})
  --min-password-length <n>
                       Shortest password a credential route or set-credential accepts
                       (${MIN_MIN_PASSWORD_LENGTH.toString()}..${MAX_PASSWORD_LENGTH.toString()}, default ${DEFAULT_MIN_PASSWORD_LENGTH.toString()}; requires --credential-login).
                       Checked when a password is set, never at login, so an
                       existing shorter password works until it is changed
  --allow-weak-api-keys
                       Boot although an api-key token's estimated entropy is under
                       the floor (refused otherwise; announced at boot)
  --idp-platform-roles Let a bearer token signed by a key this deployment does not
                       mint with (--jwks-key/--jwks-file/--jwks-url) carry a platform
                       role. Off, such a token's platform roles are removed, so an
                       IdP's scope cannot grant tenant provision or deletion
  --license <file>     Offline Ed25519 license token file (on-prem entitlement)
  --license-key <b64>  Licensor Ed25519 public key, base64 (required with --license)
  --stripe-webhook-secret <s>  Enable POST /v1/webhooks/stripe → billing_subscriptions
                       (needs --store pg|pg-columns). Writes snapshots and gates nothing;
                       see --stripe-entitlement-gate. Prefer STRIPE_WEBHOOK_SECRET in the
                       environment: argv is readable via ps. Both may be set only if they
                       agree
  --stripe-entitlement-gate  Gate every tenant's entity requests, reads included, on its
                       meta.billing_subscriptions row (402 no_subscription when absent).
                       Needs the webhook secret and a pg store, and not --license. Turn it
                       on once the [entitlement] boot line counts 0 tenants without a row
  --module-billing     Bill each company per module and user band through Stripe (ADR-0524):
                       count active memberships against the ERP lines' bands and move a line
                       up at once, prorated, notifying the administrators (a move down waits
                       for renewal); start a 30-day ERP Core trial on an approved sign-up; and
                       bill AI past the band's allowance at cost plus 20%. Needs a pg store;
                       with no STRIPE_API_KEY it calls nothing and reports what it would do
  --ai-overage-ceiling-usd <n>  The most AI a company may use past its allowance in a month,
                       in US dollars, before it is stopped (default ${DEFAULT_AI_OVERAGE_CEILING_USD.toString()}; needs --module-billing)
  --plan-catalog <file>  Plan-catalog JSON {plans:[...]} resolving webhook record caps
                       by plan/price id (requires a webhook secret, flag or environment)
  --stripe-api-key <sk>  Stripe secret key — enables POST /v1/meta/billing-portal
                       (needs --store pg|pg-columns + --billing-portal-return-url).
                       Prefer STRIPE_API_KEY in the environment, for the same reason
  --billing-portal-return-url <url>  Where Stripe returns the customer after the portal
  --schedule-ms <n>    Cron scheduler tick interval (ms, >=1000) — enqueues the
                       manifest's scheduled jobs into job_runs (needs --store pg|pg-columns)
  --schedule-tenant <uuid>  Tenant the scheduler fires jobs for (repeatable; one of this
                       or --schedule-all-tenants is required with --schedule-ms)
  --schedule-all-tenants  Fire the scheduler for every active tenant in meta.tenants
                       (DB-backed; mutually exclusive with --schedule-tenant)
  --prune-links-ms <n>  Dangling-link prune sweep interval (ms, >=1000) — periodically
                       prunes every active tenant's dangling m2m links (needs --store pg)
  --notification-drain-ms <n>  Notification delivery drain interval (ms, >=1000) — sends every
                       active tenant's queued dispatches, applying per-recipient preferences
                       and suppressions, and records an attempt per recipient
                       (needs --store pg|pg-columns)
  --bounce-webhook     Serve POST /v1/notifications/bounces/{tenantId}/{ses|twilio|twilio_voice},
                       which records provider bounces and complaints as suppressions. The
                       source is the path segment, not sniffed from the payload: a call
                       callback posted to /twilio would be parsed as a messaging one. Needs
                       NOTIFICATION_BOUNCE_SECRET in the environment (>=32 chars); the
                       per-tenant key is HMAC-SHA256(secret, "bounce-webhook:"+tenantId),
                       which the signing edge must derive the same way
                       (needs --store pg|pg-columns)
  --bounce-transient-hours <n>  How long a soft/transient bounce suppresses an address.
                       Omitted, a transient bounce suppresses nothing
                       (needs --bounce-webhook)
  --bounce-fax-observations
                       Count consecutive Twilio AnsweredBy=fax verdicts per number in
                       meta.notification_fax_observations. Counts only: suppression needs
                       --bounce-fax-suppress-after. One fax verdict is a detector's guess from a
                       few hundred ms of audio and must never suppress on its own. Needs
                       TWILIO_VOICE_MACHINE_DETECTION, or Twilio never reports AnsweredBy at all
                       (needs --bounce-webhook and --store pg)
  --bounce-fax-suppress-after <n>
                       Consecutive fax verdicts before a PERMANENT voice_call hard_bounce is
                       recorded. >= 2, refused rather than clamped. Unset means never suppress,
                       which is the default. Permanent rather than bounded because the suppression
                       store's only conflict action is DO NOTHING, so a bounded row cannot be
                       renewed - it would mean blocked for N days and then never blockable again
  --bounce-fax-window-hours <n>
                       How long a run of fax verdicts stays one run (default 168). A verdict
                       arriving later restarts the run at one: a number gets reassigned, and
                       verdicts months apart are not evidence about the same device
  --notification-admin-role <r>  Role treated as a tenant admin when resolving a
                       tenant_admins audience (repeatable; default erp_admin +
                       tenant_admin + platform_admin)
  --notification-audit-role <r>  Role permitted to read the whole tenant's notifications
                       via ?scope=tenant (repeatable; nobody by default — the inbox is
                       per-recipient)
  --emit-entity-events  Emit a domain event per entity create/update/delete/transition,
                       firing event-triggered jobs into job_runs (needs --store pg|pg-columns)
  --event-prefix <p>   Namespace prefix for emitted event names (with --emit-entity-events)
  --enable-job-invoke  Expose POST /v1/meta/jobs/invoke to run userInvoked jobs on demand
                       (needs --store pg|pg-columns)
  --job-invoke-role <role>  Restrict job invocation to this role (repeatable; with
                       --enable-job-invoke). Omit to allow any authenticated tenant principal.
                       A job's own declared invokeRoles apply as well, per company, and a caller
                       holding none of them is refused 403 job_invoke_role_required
  --job-invoke-action-role <action:role>  Per-action role override (repeatable); an action
                       listed here uses its own roles instead of --job-invoke-role and instead
                       of the jobs' declared invokeRoles
  --workflow-cancel-role <r>  Role permitted to cancel a workflow instance (repeatable). Mounts the
                       engine over meta.workflow_definitions. Fail-closed on empty. Needs --store pg
  --workflow-workers   Mount the three durable workers that DRIVE the workflow queues — timer,
                       activity and job. Without them the engine is present and nothing polls it,
                       so a due timer never fires and --schedule-ms enqueues runs nothing drains.
                       Each worker refuses for a named reason it prints (no_definitions,
                       activities_run_inline, no_job_handlers). Needs --store pg|pg-columns
  --workflow-worker-config <file>  WorkflowWorkerConfig JSON: batchLimit (1-200, default 20),
                       leaseMs (>=1000, default 30000), idlePollMs — the latency a due timer pays —
                       activePollMs, drainTimeoutMs, noticeIntervalMs (repeat-notice collapse
                       window). The renewal heartbeat is derived at leaseMs/3, not configured
  --workflow-definition-reload-ms <ms>  How often the workflow engine re-reads published
                       definitions (default 60000; 0 = never, the pre-ADR-0623 behaviour). With
                       meta.ce_workflow_definition_fingerprints (app-role.sql) one statement per
                       pass, and only the scopes that changed are re-read (ADR-0623)
  --workflow-defer-activities  Leave a scheduled activity at rest for the activity worker instead
                       of running its handler inline. REQUIRES --workflow-workers: with no worker
                       claiming, every instance stalls at its first activity and nothing says so
  --rate-limit-policy <rlp_id>:<limit>:<windowSeconds>  Declare a rate-limit policy (repeatable).
                       Until this existed, api-gateway-pg had ZERO importers: the checker, the
                       idempotency store, the route registry, the pipeline-execution store and the
                       replayer were all unreachable from this binary, and meta.rate_limit_decisions
                       had never held a row. A starting point: rlp_conservativedefault:600:60.
                       Needs --store pg|pg-columns
  --rate-limit-default-policy <rlp_id>  Which declared policy governs a route that names none
                       (required when more than one is declared; unambiguous with exactly one)
  --idempotency-store memory|pg  Where the gateway's replay guard lives. Default memory, which is
                       PER PROCESS: a retried POST landing on another replica, or on this one after
                       a restart, is not deduplicated -- including on --tenant-deletion-routes, the
                       one route that requires a key because a retry mints a second tombstone.
                       pg deduplicates a sequential retry fleet-wide; two CONCURRENT retries of one
                       key can still both execute (there is no reserve step). Needs --store pg or
                       pg-columns
  --file-routes        Mount /v1/files over the S3-compatible bucket OBJECT_STORAGE_* names: request
                       a presigned upload for an entity's file field, complete it, download, list,
                       delete. Authorised by that field's grants. Needs --store pg or pg-columns and
                       object storage configured; without it a file field refuses every value
  --file-max-bytes <size>  Largest upload presigned (default 25mb, ceiling 5gib)
  --file-content-type <type>  An accepted upload type; repeatable (default pdf, jpeg, png, webp,
                       csv, plain text)
  --file-url-ttl-seconds <n>  Lifetime of a presigned URL, 60..3600 (default 300)
  --retention-sweep    Prune operational tables hourly, per tenant, in batches: terminal job_runs
                       older than 90 days (the newest run of each job is kept: it is the cron
                       scheduler's memory), gateway_pipeline_executions and rate_limit_decisions
                       older than 30, and finished notification_dispatches older than 365 -- which
                       removes an old in-app notice from its reader's inbox, which is why this is
                       opt-in. Never touches a retained or audit table. Needs a Postgres store
  --retention <table>=<days|off>  Override one table's period (repeatable, 1..36500 days). Needs
                       --retention-sweep. rate_limit_decisions may not be pruned sooner than
                       gateway_pipeline_executions, which names its decision rows
  --gateway-execution-capture <rate>  Persist this fraction of PipelineExecution rows, which is what
                       gives GatewayReplayer anything to read. No default: ~2100 B/row incl. indexes
                       is ~6.6 TB/yr at 100 req/s and ~66 TB/yr at 1,000 req/s unsampled, so the
                       rate is required rather than assumed. 0 is refused -- omit the flag instead.
                       A uniform sample, not an outcome filter: pass_with_4xx_or_5xx is a drift code
                       about a row whose outcome disagrees with its status, so filtering on that
                       outcome discards exactly the rows where the claim is false. Needs --store pg
                       or pg-columns
  --gateway-execution-capture-operation <operationId>  Narrow the capture to these operations
                       (repeatable). Requires --gateway-execution-capture
  --platform-user-routes  Mount the platform user registry under /v1/platform/users — provision a
                       principal, grant it a membership in a tenant, retire it. NOTHING wrote
                       meta.users before this, while 42 catalogued columns reference it NOT NULL
                       ON DELETE RESTRICT (ten on tables with a live writer), and every notification
                       audience resolved to the empty set. Needs --store pg|pg-columns
  --platform-user-role <role>  Role permitted to administer the registry (repeatable, fail-closed).
                       Separate from --platform-admin-role, which administers tenants
  --credential-admin-role <role>  Role permitted to set ANOTHER user's password, over
                       POST /v1/platform/users/{id}/credential (repeatable, fail-closed: with no
                       role the route is not mounted at all). Until this existed, setting a password
                       needed shell access — 'set-credential' is a subcommand because there is no
                       mail channel, which is right about the FIRST password and does not generalise
                       past it, so onboarding broke at step 3 of 4. Its own grant and not
                       --platform-user-role's: meta.users has no RLS, so this route's role check is
                       the entire authorisation with no policy behind it. Requires
                       --credential-login. The route refuses being aimed at the caller — changing
                       your own password is POST /v1/account/password, which needs no grant and
                       mounts with --credential-login
  --incident-role <role>  Role permitted to manage incidents under /v1/platform/incidents (repeatable,
                       fail-closed: with no role the routes are not mounted). Declare, assign roles,
                       change severity, move the lifecycle, add notes, attest that an incident was
                       communicated externally (which is what publiclyVisible means, and the
                       attester is the credential), and draft, review, publish and attach the
                       postmortem a sev1/sev2 closes on. Every write is recorded in meta.audit_log
                       before it lands and needs a credential naming a person. Needs --store pg or
                       pg-columns
  --oidc-login         Mount OpenID Connect single sign-on (authorization code + PKCE):
                       GET /v1/auth/oidc/start and POST /v1/auth/oidc/callback. The IdP's ID token
                       (RS256, ES256 or EdDSA) is verified once at sign-in and exchanged for THIS
                       deployment's own session token, so the gateway still accepts only its own
                       tokens. Nobody is provisioned by a sign-in: the IdP subject must resolve to
                       an existing active user (by a recorded link, else by an email_verified
                       address in the tenant's allowed domains) with an active membership. Requires
                       --credential-login, --oidc-redirect-uri and OIDC_SSO_SECRET in the
                       environment (never argv). SAML is --saml-sso; SCIM is --scim
  --oidc-redirect-uri <url>  The web app's SSO callback, e.g.
                       https://app.example.com/api/auth/oidc/callback — register exactly this at
                       every tenant's IdP. https, or http only to a loopback host
  --oidc-admin-role <role>  Role permitted to configure a tenant's identity provider over
                       GET/PUT/DELETE /v1/platform/tenants/{id}/oidc-provider (repeatable,
                       fail-closed: with no role no route is mounted). Its own grant: whoever
                       controls a tenant's issuer can sign in as any member it vouches for.
                       Requires --oidc-login
  --saml-sso           Mount SAML 2.0 single sign-on (SP-initiated, HTTP-Redirect request,
                       HTTP-POST response): GET /v1/auth/saml/start, POST /v1/auth/saml/acs and
                       GET /v1/auth/saml/metadata/{tenantId}. A signed assertion (RSA-SHA256/512,
                       Exclusive C14N; SHA-1 and encrypted assertions refused) answering a request
                       this server issued is accepted once and exchanged for THIS deployment's own
                       session token. Nobody is provisioned by a sign-in. Requires
                       --credential-login and --saml-sp-base-url
  --saml-sp-base-url <url>  The web app's origin, e.g. https://app.example.com. Each tenant's SP
                       entity ID is <url>/api/auth/saml/metadata/<tenantId> and its ACS
                       <url>/api/auth/saml/acs/<tenantId>. https, or http only to a loopback host
  --saml-admin-role <role>  Role permitted to configure its OWN tenant's SAML identity provider
                       over GET/PUT/DELETE /v1/admin/saml-provider (repeatable, fail-closed: with
                       no role no route is mounted). Whoever controls the configured identity
                       provider can sign in as any member it vouches for. Requires --saml-sso
  --access-request-routes  Mount the public access-request intake (POST /v1/public/access-requests
                       and GET /v1/public/access-requests/terms, unauthenticated) and the operator's
                       routes under /v1/platform/access-requests. A request creates NOTHING; an
                       approval creates the tenant, its first user, the membership, the password and
                       the default settings in one transaction. Requires a Postgres store,
                       --credential-login, --platform-admin, --platform-user-routes and
                       --credential-admin-role, since an approval performs every act those grant.
                       The intake opens only when ACCESS_REQUEST_TERMS_URL,
                       ACCESS_REQUEST_PRIVACY_URL and ACCESS_REQUEST_TERMS_VERSION are all set in
                       the environment; none set keeps it closed, some set refuses the boot
  --careers            Serve each company's public careers page (ADR-0564): GET
                       /v1/public/careers/<slug> and GET …/jobs/<id>, and POST
                       …/jobs/<id>/applications, unauthenticated, for a workspace whose recruiting
                       settings publish it. An application is screened by the opening's own rules
                       and written as the --job-actor-role. A CV file is taken only with object
                       storage configured. Requires a Postgres store
  --access-request-max-pending <n>  Pending requests accepted before the intake answers 503
                       queue_full (1..10000; default 200)
  --access-request-ttl-hours <n>  Hours a pending request stays approvable before it expires
                       (1..720; default 72)
  --access-request-retention-days <n>  Days a decided request is kept before the hourly sweep
                       deletes it (1..3650; default 30). The accepted terms outlive it in the
                       tenant-creation audit row
  --access-request-role <role>  Primary role an approved request's first user is granted unless
                       the approver names one (default erp_admin); refused at approval unless the
                       deployment's manifest declares it
  --preference-routes  Mount the per-user notification preference routes. Without them every user's
                       preferences are the built-in defaults for ever, so the consent half of
                       computeDispatchEligibility was unreachable. Needs --store pg|pg-columns
  --preference-role <role>  Role permitted to read and set one's OWN preferences (repeatable,
                       fail-closed). A body naming another user is refused, not ignored
  --preference-any-person  Grant one's OWN preferences, and one's own phone number for SMS, to
                       every signed-in person whatever role they hold; a credential naming nobody
                       (a bare api-key, an agent) is still refused. Exclusive with --preference-role
  --preference-admin-role <role>  Additive on --preference-role: may set another user's preference,
                       recorded before the write so an unrecordable privileged write is refused
  --flag-routes        Mount the feature-flag routes (ADR-0489): POST /v1/meta/flags/evaluate, which
                       evaluates flag keys for the caller's own tenant and principal — the context
                       comes from the credential, never the body — and applies an active kill switch,
                       including one the SLO loop recorded. Needs --store pg|pg-columns and
                       --flag-environment. meta.feature_flag_evaluations is never written
  --flag-environment <env>  The environment this deployment evaluates in: preview, staging,
                       production or sandbox. Required with --flag-routes; no default
  --flag-evaluate-role <role>  Role permitted to evaluate flags for its own context (repeatable,
                       fail-closed: none ⇒ every evaluation is refused)
  --flag-admin-role <role>  Platform grant (repeatable) for /v1/platform/flags and
                       /v1/platform/kill-switches: author flags and targeting rules, change status,
                       arm, trigger and release kill switches. Every write is recorded in
                       meta.audit_log before it lands and refused when it cannot be. Absent ⇒ those
                       routes are not mounted
  --agent-admin-role <role>  Role (repeatable) that may create and manage a tenant's agents at
                       /v1/admin/agents (ADR-0501). An agent is an identity of its own with a token
                       (x-api-key: cea_…), roles no wider than its creator's, and a server-side
                       autonomy rule: reads run, creates and updates need a person's approval unless
                       granted per agent and per entity, deletes and transitions always need a person,
                       and every other route is person-only. Needs --store pg|pg-columns. Absent ⇒ no
                       agent can be created and no agent token is accepted. Also mounts the approval
                       inbox (/v1/approvals, ADR-0502): an agent files what it may not do alone, and a
                       person whose own roles allow it approves (it then runs as that person) or rejects
  --agent-runs         Run each agent's task on its schedule (ADR-0502): the server asks the AI model
                       for one action at a time and carries it out as the agent, within the agent's
                       step limit and monthly budget. Without it a task runs only when a person presses
                       Run. Needs --agent-admin-role and an AI provider (--ai-design)
  --team-chat          Team chat inside the ERP (ADR-0566): public and private channels, direct
                       conversations, threads, @mentions (an in-app notice to the person named) and
                       a discussion on any record, visible only to people who may read that record,
                       re-checked on every request. People only: an api key or an agent is refused.
                       Needs --store pg|pg-columns
  --scim               SCIM 2.0 provisioning (ADR-0575, ADR-0580): /scim/v2/Users, /scim/v2/Groups,
                       ServiceProviderConfig, Schemas and ResourceTypes, for a company's identity
                       provider (Entra ID, Okta, Google) presenting the company's SCIM token as a
                       bearer token. Creating a user creates or links the person and grants a
                       membership with the company's chosen role; active:false and DELETE revoke that
                       membership only. A group grants a role only once an administrator maps it to
                       one, as a secondary role in that company. Settings → SCIM is /v1/admin/scim.
                       Needs --store pg|pg-columns and --scim-admin-role
  --scim-admin-role <role>  Role that may choose a company's SCIM default role, map groups to roles
                       and issue or revoke its token (repeatable). Only a person, and only a role
                       they hold
  --report-builder     Saved, shared tabular reports (ADR-0578): one entity, columns (one step through
                       a reference), the list's own filters, up to two groups and totals — money summed
                       per currency, never across currencies — and CSV export. Every run reads as its
                       viewer, through the viewer's own grants: a field they may not read is withheld
                       and named, and a report cannot filter, group or sort by it. Needs --store
                       pg|pg-columns. A grouped report or a report of totals is computed by the
                       database (ADR-0591), unless a record policy filters the entity's list, a field
                       is ciphertext at rest or a group is a time of day; each answer says which
  --record-search      Search across the records a person may read (ADR-0642): GET /v1/search?q=… runs
                       each entity's own list as the caller with ?q=, so grants, record policies, field
                       redaction and the store's search refusals apply unchanged, and a hit shows only
                       fields the caller may read. Bounded per request (entities, hits, a time budget),
                       and every entity searched and refused, or not searched, is named. Hits are
                       ranked across entities; ?match=readable matches only fields the caller may
                       read; a continuation cursor searches past the entity cap (ADR-0651)
  --record-search-rate-limit <searches>:<windowSeconds>[:<concurrent>]
                       Searches one person may start per window and run at once, in this process
                       (default 30:60:2); past it a search is 429 with retry-after. Needs
                       --record-search
  --record-search-rate-limit-policy <rlp_id>
                       The --rate-limit-policy GET /v1/search names, so the gateway's rate limiter
                       counts searches under their own terms rather than the default policy's.
                       Must be a declared policy. Needs --record-search
  --report-builder-in-memory  Compute every saved report record by record, never in the database
                       (at most 20,000 records each). Needs --report-builder
  --report-schedules   Run saved reports on their schedules (ADR-0582): daily, weekly or monthly at a
                       local time in a time zone. Each run is its owner's, with the owner's roles at the
                       moment it runs — an owner who lost access gets a refused run and a notice, and
                       nothing is sent — and each recipient gets a result computed under their own
                       access, kept as a CSV and announced in their inbox. Needs --report-builder
  --report-run-retention-days <n>  Days a scheduled report's result is kept (1-365; default 30)
  --report-webhook-retention-days <n>  Days a declared report's report.delivered webhook body stays
                       in the outbound delivery log (2-3650, at most --integrations-retention-days;
                       default --report-run-retention-days, at least 2). Needs --report-schedules
                       and --integrations (ADR-0647)
  --report-schedule-tick-ms <n>  How often due schedules are looked for (1000-3600000 ms; default
                       60000). A slot is a minute, so a shorter tick only runs a due report sooner
  --agent-proposal-ttl-hours <n>  Hours an agent's proposal waits for a person before it expires
                       (1-720; default 168)
  --tenant-status-gate  Enforce meta.tenants.status on EVERY request: a suspended, archived or
                       pending_deletion tenant is read-only and a deleted one is refused outright.
                       Without it the status is a column nothing on the request path reads, so a
                       tenant whose Article 17 erasure is queued goes on accepting writes into data
                       about to be destroyed. /v1/platform routes are exempt — they act on the
                       deployment, not on the caller's tenant. ON by default on --store pg and
                       pg-columns: a credential whose tenant has no meta.tenants row is refused 403,
                       and a boot survey names those tenants before the first request. Explicitly
                       passing it under --store memory is refused
  --no-tenant-status-gate  Turn the gate off, announced at boot. Every tenant status is then
                       unenforced on the request path
  --tenant-status-ttl-ms <ms>  How long a resolved tenant status is cached (1000..300000, default
                       30000). This is how long a state change takes to bite; the floor keeps the
                       gate off the per-request query path. With --tenant-status-gate
  --pre-auth-rate-limit <requests>/<seconds>  Bound requests per (address, credential shape)
                       BEFORE authentication, the login route included, per process; over it is
                       429 with retry-after. Off by default: behind a proxy the address is the
                       proxy's unless --trusted-edge-client-cert is passed (then the rightmost
                       x-forwarded-for entry), so without it this is one budget shared by every
                       caller
  --pack-catalog <file>  Marketplace pack-catalog JSON ({packs:[...]}) — enables the admin pack
                       routes GET /v1/admin/packs, POST /v1/admin/packs/install,
                       POST /v1/admin/packs/{id}/uninstall (needs --store pg|pg-columns)
  --marketplace-authoring  Enable the third-party authoring routes under /v1/authoring/packs —
                       submit a signed pack version, review it, publish/withdraw (needs --store pg).
                       A submitted version is immutable: re-submitting one is 409 version_exists
  --pack-publisher-key <namespace>:<authorKind>:<publicKeyBase64>  A publisher key the platform
                       pins (repeatable; required by --pack-catalog and --marketplace-authoring).
                       A pack must be signed by a registered key whose namespace covers its id, and
                       its manifest may claim only the author kind registered with that key
  --marketplace-platform-version <semver>  Override the platform version pack compatibility is
                       checked against. Without it, this build's own version (stamped from the
                       repository root's package.json) is used; the boot line says which decides
  --marketplace-tenancy dedicated|shared  Whether this deployment serves one company or several,
                       for packs that require a dedicated tenant. Unknown without it, which refuses
                       such packs; dedicated reads false while another live tenant exists, and an
                       install it admitted is reported (never uninstalled) once it reads false
  --marketplace-tenancy-revisit-ms <ms>  How often installs that require a dedicated tenant are
                       revisited against the live tenant set (default 300000, 1000..3600000)
  --pack-admin-role <role>  Role allowed to install and uninstall catalog packs for its tenant
                       (repeatable; default erp_admin)
  --platform-admin     Expose the platform super-admin routes under /v1/platform — list/create/suspend/
                       archive/reactivate tenants + stats over meta.tenants (needs --store pg|pg-columns)
  --platform-admin-role <role>  Role allowed to call the /v1/platform routes (repeatable; default
                       platform_admin). Fail-closed: only these roles reach tenant management
  --admin-role <role>  Role allowed to read and write THIS tenant's settings at
                       GET/PUT /v1/admin/settings — the document-numbering overrides and the
                       formatting defaults the UI renders from (repeatable; default erp_admin,
                       which is the grant every deployment had when the role was hardcoded, so
                       declaring nothing changes nothing). Separate from --platform-admin-role,
                       which is cross-tenant and administers the tenant REGISTRY: a deployment can
                       grant either without the other. Fail-closed — a caller holding none of
                       these roles is 403 'admin role required' — and the settings routes are
                       mounted on every deployment and deliberately outside the subscription gate,
                       so a lapsed tenant can still open its billing screen. A declared role the
                       served manifest does not define is WARNED about at boot and not refused:
                       platform_admin is such a role on all seven packs and is a legitimate value
                       here, so a refusal would refuse a correct deployment
  --job-actor-role <role>  Role background job handlers act as when they write (repeatable, primary
                       first; default erp_admin). A job's write runs through the same handler a
                       request does — the manifest's grants, the write guards, the effects, the
                       lifecycle rule and the audit row — so this role is authorized exactly as a
                       person holding it would be; the audit row names the job run, never a person.
                       A role the served manifest does not declare registers no job handler at all,
                       said at boot. It is also the role the starter chart of accounts is written as
                       (an approved access request, or POST
                       /v1/platform/tenants/{id}/starter-chart), so it needs LedgerAccount create:
                       erp_admin or controller in the shipped packs
  --fx-rates-source <ecb|openexchangerates>
                       Record daily exchange rates for erp-core-fx-rate-refresh (ADR-0503,
                       ADR-0529), from each active currency into the tenant's functional currency
                       (defaults.currency), as spot rates dated the source's own date. Repeatable.
                       ecb: the European Central Bank's reference rates, no credential.
                       openexchangerates: Open Exchange Rates, for the currencies the ECB does not
                       quote (EGP, KWD, the Gulf currencies); needs OPENEXCHANGERATES_APP_ID in the
                       environment. A pair both answer is taken from ecb. A date that already has a
                       rate of equal or higher precedence (manual > market > peg) is left alone, and
                       a currency nothing quotes is reported, never guessed. Absent ⇒ that job has no
                       handler and is never enqueued
  --fx-rates-url <url>  Read the ECB document from this URL instead (https, or http to a loopback
                       host). Needs --fx-rates-source ecb
  --fx-rates-openexchangerates-url <url>
                       Read Open Exchange Rates from this URL instead (same rule). Needs
                       --fx-rates-source openexchangerates
  --fx-usd-pegs builtin  Derive the dollar-pegged currencies no market source quotes (AED 3.6725,
                       SAR 3.75, QAR 3.64, BHD 0.376, OMR 0.3845, JOD 0.709 per USD) from a market
                       source's USD quote, recorded with source peg and their inputs in basis. A
                       market quote for the same pair always wins. Needs --fx-rates-source
  --fx-usd-peg <CODE>=<rate>  Declare or override one peg, in units of CODE per US dollar
                       (repeatable; KWD and EGP are refused, being a basket peg and a float).
                       Needs --fx-rates-source
  --ai-design          Expose the in-product AI Architect under /v1/ai — POST a business description,
                       get a validated manifest proposal, activate it as the tenant's live system
                       (needs --store pg|pg-columns and a provider, tried in this order:
                       LOCAL_LLM_BASE_URL / OLLAMA_BASE_URL for a self-hosted model, then
                       ANTHROPIC_API_KEY, then OPENAI_API_KEY with optional OPENAI_BASE_URL for any
                       OpenAI-compatible host). Implies --per-tenant-manifests
  --ai-design-role <role>  Role allowed to call the /v1/ai routes (repeatable; default erp_admin +
                       platform_admin). Fail-closed
  --ai-model <id>      Model override for the AI designer (defaults per provider; passed through
                       verbatim to a self-hosted endpoint)
  --audit-verdict-routes  Enable GET /v1/audit-integrity/verdicts — the readable projection of each
                       audit-integrity pass (needs --store pg|pg-columns)
  --audit-verdict-platform-role <role>  Role granted the cross-tenant view, which includes the
                       platform chain's own verdicts (repeatable). Fail-closed: none ⇒ nobody
  --audit-verdict-tenant-role <role>  Role granted its OWN tenant's verdicts (repeatable).
                       Fail-closed: none ⇒ nobody
  --manifest-refresh-ms <n>  Poll interval (ms, >=1000) invalidating the per-tenant gateway
                       cache when another replica activates a manifest (default: TTL only)
  --ai-max-usd-per-month <n>  Per-tenant monthly USD ceiling on AI design spend
  --ai-max-request-dollars <n>  Per-REQUEST USD ceiling, refused before the call rather than
                       discovered after it. The monthly ceiling still applies; this bounds one
                       prompt. Off by default
  --ai-feature-ceiling <feature>=<usd>  Per-request USD ceiling for one AI assist feature
                       (design_summary, refusal_explanation, record_query, import_mapping,
                       document_extraction, anomaly_narrative, agent_step); repeatable. Each has a built-in
                       default well below a design's; this overrides one
  --ai-provider-timeout-ms <n>  Abort a provider call that sends nothing for this long (ms,
                       1000-3600000; default 120000; or OPERATE_AI_PROVIDER_TIMEOUT_MS). An
                       inactivity deadline, so a slow stream that keeps sending is never cut off
  --ai-max-output-tokens <n>  Output budget of each design attempt (1024-32768; default 8192; or
                       OPERATE_AI_MAX_OUTPUT_TOKENS). Lower it for a host whose per-minute token
                       allowance counts max tokens; a design that does not fit fails truncated_json
  --ai-model-price <in>:<out>[:<cachedIn>]  Declare the configured model's price, USD per million
                       tokens; both ceilings are computed from it. Needed for a model the built-in
                       catalogue does not price, and to correct a stale catalogue price (or
                       OPERATE_AI_MODEL_PRICE; 0:0 declares a free model)
  --ai-allow-unpriced-model  Serve a model with no catalogue or declared price. Its ceilings then
                       admit every request; refused at boot without this flag or --ai-model-price
  --ai-document-extraction-vendor  Declare that a supplier bill or receipt may be sent whole to the
                       AI model when it runs outside this deployment (a vendor API or an unplaced
                       base URL). Everything printed on it goes too: tax ids, bank details. Without
                       it, reading a document is refused unless the model is self-hosted
  --ai-provider-ref <provider:qualifier>  Where the AI provider runs, as a tenant residency
                       profile's allowedLlmProviders names it (e.g. anthropic:us). A tenant whose
                       profile does not list it is refused AI design; undeclared, every profiled
                       tenant is refused
  --ai-tenant-pseudonym keyed|off  What an AI design request carries to identify its tenant
                       (default keyed): an opaque per-tenant id derived from
                       CURSOR_ENCRYPTION_SECRET, or nothing. off keeps sealed cursors and lets the
                       provider see no per-tenant identifier; the raw tenant id is never sent
                       either way. Needs --ai-design
  --notification-template-routes  Expose template authoring under /v1/notification-templates —
                       draft, submit, approve/reject, retire (needs --store pg)
  --notification-template-author-role <r>  Role permitted to draft and submit (repeatable;
                       default erp_admin)
  --notification-template-approver-role <r>  Role permitted to approve or reject (repeatable;
                       default platform_admin). Four-eyes: nobody approves their own draft
  --notification-template-unconditional-role <r>  Role permitted to author a template in a
                       non-suppressible category (security_alert, transactional), which overrides a
                       recipient's preferences AND suppressions (repeatable). Default none
  --audit-read-routes  Expose the read-only audit trail under /v1/audit — list and fetch entries
                       with their chain anchors (needs --store pg + --audit-chain-config)
  --audit-read-tenant-role <r>  Role permitted to read its OWN tenant's trail (repeatable;
                       default erp_admin). Fail-closed
  --audit-read-platform-role <r>  Role permitted to read ANY tenant's trail (repeatable; default
                       platform_admin). Elevates via app.platform_audit, which is SELECT-only
  --audit-read-sensitive-role <r>  Role permitted to see pii/phi/regulated payload fields
                       unredacted (repeatable). Default none: every reader gets the redacted view
  --audit-read-sensitive-class <class>=<role>  Narrower: grants ONE class to a role. A class named
                       here is authoritative for that class and --audit-read-sensitive-role no
                       longer reaches it, which is what makes "pii but not phi" expressible;
                       "<class>=" with no role withholds it from everyone
  --audit-read-max-range-days <n>  Largest queryable time range in days (>=1)
  --sensitive-field-role <r>  The same grant, for the ENTITY routes rather than the audit trail
                       (repeatable). Default none, which is why 39 of the 46 classified fields in
                       the packs are unreadable by every role: only the 7 carrying an explicit
                       per-field read grant come back. Governs reads and writes through one rule
  --sensitive-field-class <class>=<role>  Per-class entity grant, same grammar and same
                       authoritative-per-class rule as --audit-read-sensitive-class;
                       "<class>=" withholds it from everyone. Does NOT imply the write mask below
  --abac-policy <key>=<attr>:<op>[:<operand>]  Declare an ABAC policy a manifest grant's abac key
                       resolves against (repeatable). The attribute is the PRINCIPAL's, read from
                       meta.user_tenant_membership.abac_attributes. Ops over a declared VALUE:
                       eq, ne, in (comma list), present — e.g. clinical_only=department:eq:clinical.
                       Ops over a field of the RECORD: eq_record, ne_record, in_record — e.g.
                       same_dept=department:eq_record:department, owns=user_id:eq_record:owner_id.
                       A per-field read grant is answered per record, so a list page can disclose
                       the field on one row and withhold it on the next. A record op is refused at
                       boot on an entity create or list grant, where no call site can supply one.
                       Declaring any policy also switches on the attribute directory, and needs a
                       Postgres store
  --classified-write-mask  Enforce the classification default on writes: a sensitive field with no
                       declared update grant is writable only by a privileged role. Off by default
                       because a declared per-field update grant is enforced either way, and
                       because the default alone would make 12 required fields across 7 entities
                       (Patient, Employee, Lead, Opportunity, FixedAsset, Student, Permit)
                       writable by nobody. Refuses at boot, naming them, rather than 403ing on
                       the first create
  --read-state-routes  Expose per-viewer notification read state: POST /v1/notifications/{id}/read,
                       POST /v1/notifications/read-through, GET /v1/notifications/unread. The viewer
                       is ALWAYS the credential — a body naming one is refused, not ignored. Closes
                       ADR-0309's gap, where the web badge stood in recency for unread. Needs --store pg
  --read-state-role <r>  Role permitted to record its own read state and read its own unread count
                       (repeatable). Default none ⇒ the routes refuse everyone. Also grants listing
                       one's OWN notices (GET /v1/meta/notifications), so the inbox and its badge
                       share one grant; with none given, that list falls back to --ai-design-role
                       and the boot line says so. The tenant-wide list stays --notification-audit-role
  --read-state-any-person  Grant one's OWN read state, unread count and own-inbox list to every
                       signed-in person whatever role they hold; a credential naming nobody (a bare
                       api-key, an agent) is still refused. Mounts the read-state routes. Exclusive
                       with --read-state-role. The tenant-wide list stays --notification-audit-role
  --read-state-backfill-role <r>  Role permitted to assert source=system_backfill on the watermark
                       route (repeatable). Default none ⇒ nobody. ADDITIVE on top of
                       --read-state-role, which is checked first. A backfill marks a whole backlog
                       read in one call, so it is recorded BEFORE the write and an unrecordable one
                       is refused. Watermark only: a row-wise backfill is unbounded
  --subject-access-role <r>  Role permitted to export everything this tenant holds about one data
                       subject (GDPR Art. 15 access / Art. 20 portability): POST
                       /v1/meta/subject-access/export {entity, field, value}, where the field is
                       marked dataSubject in the manifest. Repeatable; default none mounts nothing.
                       The export never withholds: it refuses, naming them, when the role cannot read
                       an entity or a classified field it would include. Needs --store pg or
                       pg-columns and --credential-login; each export is recorded first, with the
                       identifier as a keyed digest
  --subject-access-ceiling <n>  Rows one export reads before it stops and says so (100..100000,
                       default 10000)
  --subject-erasure    Let a subject access request be an erasure (GDPR Art. 17): the verifier plans
                       it, reviews the plan and executes it, and each of the person's records is
                       deleted, anonymised or retained as its entity declares, in one transaction,
                       with a signed proof anchored in the audit chain. Needs --subject-access-role
                       and AUDIT_CHAIN_SIGNING_KEY. A record kept under an obligation with a period
                       (tax 7y, medical 10y, ...) is scheduled for deletion when it ends, plus a year
  --subject-erasure-retention-sweep-ms <n>  How often those scheduled deletions are made, through
                       the entity's own delete as --job-actor-role (default hourly, at least 1000)
  --unusual-entries-role <r>  Role permitted to review unusual entries: GET /v1/meta/unusual-entries
                       runs fixed rules (likely duplicate bills, manual journals posted off-hours or
                       for large round amounts, overpaid invoices and bills, over-credited invoices)
                       over records read through the caller's own grants, and POST .../narrative
                       adds an AI-written summary (needs --ai-design). Read-only. Repeatable;
                       default none mounts nothing
  --unusual-entries-ceiling <n>  Rows one entity read takes before it stops and says so
                       (100..100000, default 20000)
  --unusual-entries-scan-hours <n>  Run the unusual-entries scan on its own every n hours
                       (1..168) as --job-actor-role, and send each holder of an
                       --unusual-entries-role one inbox notice per new set of findings; the notice
                       carries a count and links to the review page. Needs --unusual-entries-role
                       and a Postgres store; default none
  --payroll-link-reminder-days <n>  Days between reminders to payroll staff about an employee's
                       payroll sign-in link that stays stale and unedited (1..365; default 7).
                       Each person is told once, then reminded every n days from their first notice
  --record-import      Mount POST /v1/meta/import/{analyze,suggest,preview}: read a CSV (comma-
                       separated, up to 1 MiB), a JSON Lines file (one object per line, up to 1 MiB)
                       or an Excel .xlsx workbook (up to 4 MiB, sent base64; one sheet), each up to
                       2,000 rows, propose a column-to-field mapping, and preview every row through the create
                       handler's own checks. Nothing is written: the console posts each row as the
                       signed-in person's own create. suggest asks the AI model about unmapped
                       columns when --ai-design has a provider, and answers 503 otherwise
  --tenant-erasure-routes  Expose GET /v1/platform/tenants/{id}/schema and POST .../erase-schema —
                       survey exactly what a tenant's own schema holds, then drop it. ADR-0314 gave a
                       tenant its own schema and nothing removed it, so a GDPR Article 17 tombstone
                       was signed over data that survived. Needs --store pg + --audit-chain-config:
                       an erasure is recorded before it is reported, and an unrecorded one is refused
  --tenant-erasure-role <r>  Role permitted to survey and erase (repeatable). Default none ⇒ nobody.
                       Four-eyes is separate and not overridable: the caller may not be the approver
  --tenant-deletion-routes  Expose POST /v1/platform/tenants/{id}/delete and GET .../tombstones —
                       the GDPR Article 17 flow. Erase the tenant's schema, attest what was
                       destroyed, assemble and anchor a tombstone, store it: all in ONE transaction,
                       so no outcome destroys data without a proof of it. Then retire the tenant
                       row, in that order, because the anchor references meta.tenants. The only
                       route that reaches 'deleted'. Needs --store pg + --audit-chain-config
  --tenant-deletion-role <r>  Role permitted to delete a tenant (repeatable). Default none ⇒
                       nobody. Separate from --tenant-erasure-role: erasing a schema is a step this
                       contains. Four-eyes is not overridable — the caller may not be the approver
  --tenant-tombstone-read-role <r>  Role permitted to read a tenant's tombstones (repeatable;
                       defaults to the delete roles), so an auditor can read receipts without
                       being able to delete
  --deletion-request-routes  Expose the GDPR deletion-request handle under /v1/platform/
                       deletion-requests — POST to submit, POST .../verify, POST .../reject, GET
                       .../{id} to poll. The caller holds a handle instead of an open connection
                       while a large tenant's deletion runs (needs --store pg + --audit-chain-config)
  --deletion-request-submit-role <r>  Role permitted to submit a deletion request (repeatable).
                       Default none ⇒ every request refused
  --deletion-request-verify-role <r>  Role permitted to verify or reject one (repeatable). Default
                       none ⇒ refused. Separate from submitting: the verifier may not be the submitter
  --deletion-request-read-role <r>  Role permitted to poll a handle (repeatable; defaults to the
                       submit and verify roles together)
  --deletion-request-reconcile-role <r>  Role permitted to GET .../stranded and POST
                       .../{id}/reconcile — resolving a request a failed run left in_progress, from
                       the tombstone evidence (repeatable). Default none => nobody
  --deletion-stranded-after-ms <n>  How long a request must sit in_progress before an ABSENCE of
                       evidence is read as "never committed" (>=60000, default 3600000). A tombstone
                       naming the request is conclusive at any age; an absence never is
  --deletion-subject-scope <s>  tenant | subject. What a verified Article 17 request erases.
                       REQUIRED by --deletion-request-routes, with no default, because neither
                       value is safe to assume. "tenant" says a request here means the whole
                       tenant: every table carrying its id is emptied and its schema dropped, and
                       the proof says tenant_deletion referencing the request — honest only where a
                       tenant is one data subject, since otherwise one person's request destroys
                       everyone else's data. "subject" is REFUSED: nothing in this platform scopes
                       an erasure to a subject (register P1.4), so declaring it would make every
                       verified request refuse. Before this flag the runner hardcoded
                       data_subject_erasure over the tenant-wide erasure, so the question was
                       answered wrongly inside the signed proof
  --deletion-capabilities <file>  JSON: one of "erases" | "retains" | "absent" |
                       "present_not_erased" for every one of the six deletion subsystems. REQUIRED
                       by the deletion routes and the runner, because every default is wrong:
                       "absent" signs an Article 17 proof that is silent about a place the tenant's
                       data may still be, and that silence is the defect ADR-0317 was written for.
                       It replaced a field read from the request BODY with [] as its default, so a
                       remote caller chose the proof's reach.
                       "present_not_erased" is what a deployment holding BACKUPS should declare.
                       The other three forced it to lie: "erases" and "retains" keep the subsystem
                       in scope and nothing in this binary can attest for backups, so every
                       deletion refuses; "absent" is the only runnable value and it says "this
                       deployment does not take backups" inside a cryptographic proof. The fourth
                       leaves the attester requirement WITHOUT claiming the subsystem is not there,
                       which is ADR-0317 inverted rather than an instance of it: it is a positive
                       signed statement that the data is still held. Its horizon — "we hold it for
                       35 days" — is deliberately not expressible yet; see the boot line
  --deletion-capability <subsystem>=<disposition>  The same six-value declaration, inline and
                       repeatable, mutually exclusive with --deletion-capabilities. Exists because
                       the FILE had no route on a shipped deployment: the compose declares no
                       volumes: key, so the only way one reached the container was a commit baked
                       into an image layer, which costs a full install+build to change one word.
                       Inline, the declaration sits in docker-compose.yml where a diff shows it and
                       a test can fence it. All six or none — an incomplete set is refused naming
                       what is missing, because silence may not answer the reach of an Article 17
                       proof (ADR-0328) — and a repeated subsystem is refused rather than
                       last-wins, since a disposition is one decision and argv order must not
                       decide what a signed proof claims
  --deletion-escalation-config <file>  JSON ({severity?, category?, declaredBy?, alertPolicy}) —
                       declares an incident and pages when a deletion proof does not verify or two
                       tombstones name one request. These are the findings the forensic chain
                       CANNOT raise, because nothing in it commits to a tombstone's scope. One
                       incident per request, closed out when the finding resolves
  --deletion-request-deadline-days <n>  Days from submission to the Article 12(3) deadline
                       (default 30, max 90). Per deployment, not per request
  --deletion-runner-ms <n>  Run verified deletion requests out of band every n ms (>=1000). The
                       first tick is one interval AFTER boot, never at boot: the work is
                       irreversible and a boot is when a misconfiguration is most likely
  --deletion-runner-executed-by <a>  Actor unattended deletions execute as (default
                       system:deletion-runner)
  --deletion-grace-days <n>  Days a verified deletion request waits before the runner may
                       execute it (0..90, default ${DEFAULT_DELETION_GRACE_DAYS.toString()}). Rejecting the request inside the window
                       cancels it; the wait shortens itself so it can never cross the Article
                       12(3) deadline. The approver is the principal who verified the request
  --deletion-runner-batch-size <n>  Requests the runner may take per tick (1..100, default 5).
                       Each one is a whole tenant's data, and they run serially
  --max-request-body-route <prefix>=<size>  Per-route override, longest path prefix winning
                       (repeatable). Lets --max-request-body be set small, with the few routes that
                       legitimately take a large body named. Per-*tenant* is not expressible here:
                       the tenant comes from the credential and the limit is chosen before the body
                       is read
  --max-request-body <size>  Largest buffered request body — bytes or a size like 25mb (default
                       10mb, floor 1kb, ceiling 1gb). Not disableable; out-of-band values are
                       refused at boot rather than clamped
  --pg-pool-max <n>    Database connections the serving pool holds (1..1000, default 10)
  --pg-connect-timeout-ms <ms>  How long to wait to open a connection or for a free one in a full
                       pool (1000..600000, or 0 to wait for ever; default 30000)
  --pg-idle-timeout-ms <ms>  Close a pooled connection idle this long (1000..3600000, or 0 for
                       never; default 10000)
  --pg-statement-timeout-ms <ms>  Per-session statement_timeout (1000..86400000, or 0 to leave the
                       server's default; default 300000). An Article 17 erasure of a very large
                       tenant runs single DELETEs that can exceed it — raise it or set 0
  --pg-lock-timeout-ms <ms>  Per-session lock_timeout (100..86400000, or 0; default 60000)
  --pg-idle-in-transaction-timeout-ms <ms>  Per-session idle_in_transaction_session_timeout
                       (1000..86400000, or 0; default 60000). All six bound the serving connection
                       only and are printed at boot; migrate and the operator subcommands
                       (rekey, replay, verify-chain, prune-links, set-credential) run unbounded
  --http-headers-timeout-ms <ms>  How long a client may take to send the request head (1000..600000,
                       default 60000)
  --http-request-timeout-ms <ms>  How long a client may take to send the whole request (1000..3600000,
                       default 300000; must not be below the headers timeout)
  --http-keep-alive-timeout-ms <ms>  Idle keep-alive before the server closes a socket (1000..600000,
                       default 125000, longer than Caddy's 2-minute upstream idle so the proxy never
                       reuses a socket this server is closing)
  --http-max-connections <n>  Open sockets the listener accepts (1..1000000, default 4096)
  --shutdown-grace-ms <ms>  On SIGTERM, how long in-flight requests may finish before their sockets
                       are closed (0..300000, default 8000, inside Docker's 10 s stop timeout); the
                       database pool is closed after them. All five are printed at boot
  --design-review      Expose the platform design-review queue (/v1/platform/design-reviews)
  --design-review-role <r>  Role permitted to decide reviews (repeatable; default platform_admin)
  --require-design-review   Require platform approval before a tenant activates a proposal
                       (implies --design-review)
  --allow-design-self-approval  Let the principal that requested a design approve it. Off by
                       default: the requester is refused 403 designer_cannot_approve. For a
                       deployment run by one person; said at boot either way
  --per-tenant-manifests  Serve each tenant's activated custom manifest (meta.operate_tenant_manifests),
                       falling back to the boot pack for tenants without one (needs --store pg|pg-columns)
  --industry-packs     Sell built-in industry packs per company: an operator (or billing) assigns a
                       company a pack extending this deployment's manifest under /v1/platform/
                       tenants/{id}/industry-pack and the company is served it. Implies
                       --per-tenant-manifests; needs --platform-admin and a Postgres store
  --einvoicing         E-invoicing for Saudi Arabia (ZATCA FATOORA, clearance and reporting) and the
                       UAE (PINT AE through an accredited service provider): routes under
                       /v1/einvoicing, an invoice sent only once its e-invoice allows it, and the
                       erp-core-einvoice-submission job. Needs a Postgres store and EINVOICE_SECRET;
                       a tenant is onboarded with 'operate-server einvoice' (ADR-0530, ADR-0531)
  --track-trace        Drug track-and-trace reporting: each serialised pharma receipt, shipment,
                       return and decommission is queued for the authority of the warehouse's
                       market (Saudi RSD, UAE Tatmeen, Egypt EDA) and submitted with retries; console
                       routes under /v1/pharma/track-trace. Needs a Postgres store and
                       TRACK_TRACE_SECRET; a tenant connects with 'operate-server track-trace connect'.
                       The transports are reference shapes, not verified against the authorities
                       (ADR-0543)
  --track-trace-role <role>  May read the reporting outbox and queue a failed event again (repeatable;
                       default qualified_person, regulatory_affairs, erp_admin)
  --track-trace-drain-ms <ms>  How often due events are submitted (default 60000, 1000..86400000)
  --payment-gateway-sync  Serve erp-core-payment-gateway-sync (ADR-0604, ADR-0622): every 15 minutes,
                       record each company's settled Stripe charges and Adyen settled rows that name an
                       invoice as completed Payments against it, through the same guards and postings a
                       person's payment takes, and reverse them when the charge is refunded later. Each
                       company connects its own account with 'operate-server payment-gateway connect';
                       a person with an --admin-role role re-syncs a window from Settings. Needs a
                       Postgres store and PAYMENT_GATEWAY_SECRET; STRIPE_API_BASE_URL and
                       ADYEN_REPORTS_BASE_URL point it at stand-ins. Verified against stand-ins only,
                       not against Stripe or Adyen.
  --shipment-tracking <carrier>  Serve erp-core-shipment-tracking-sync (ADR-0604, ADR-0622) with this
                       carrier's tracking client (repeatable): dhl (DHL_API_KEY), fedex
                       (FEDEX_CLIENT_ID, FEDEX_CLIENT_SECRET) or ups (UPS_CLIENT_ID, UPS_CLIENT_SECRET);
                       DHL_API_BASE_URL, FEDEX_API_BASE_URL and UPS_API_BASE_URL point at stand-ins.
                       Every 30 minutes, each shipped shipment whose carrier names one of them gets its
                       tracking status, and a delivered one is moved to delivered. Needs a Postgres
                       store. Verified against stand-ins only, not against the carriers.
  --shipment-tracking-per-run <n>  Shipments asked about per company per run (default 5, 1..500), a
                       window that moves through them so each is asked in turn.
  --bank-feeds         Bank feeds: statement lines from Lean (Saudi Arabia, UAE), TrueLayer, Yapily,
                       Plaid and Tink (UK open banking) or an SFTP drop with a pinned host key, synced
                       hourly by erp-core-bank-statement-import and by Sync now on the Bank page,
                       written as the file import writes them. Needs a Postgres store and
                       BANK_FEED_SECRET; each provider's credentials come from the environment only
                       (LEAN_CLIENT_ID/SECRET, TRUELAYER_CLIENT_ID/SECRET, YAPILY_APPLICATION_KEY/
                       SECRET, PLAID_CLIENT_ID/PLAID_SECRET, TINK_CLIENT_ID/SECRET), and a redirect
                       provider needs --console-url (ADR-0616). PLAID_COUNTRY_CODES lists the
                       countries Plaid Link offers banks from (default GB); disconnecting revokes the
                       consent at the provider, and Lean and Tink webhook repeats are dropped
                       (ADR-0619)
  --bank-feed-admin-role <role>  May connect, link, sync and disconnect bank feeds, and is told when a
                       feed stops (repeatable; default erp_admin)
  --bank-feed-revocation-sweep-ms <ms>  How often any replica retries the bank-feed revocations that
                       are due (default 60000, 10000..3600000; needs the due-work probe). The hourly
                       job retries them regardless (ADR-0660)
  --message-senders    A company's own sender: email from its verified domain in the platform's SES
                       account, SMS from a platform number assigned to it or from its own Twilio
                       subaccount (Settings → Email and SMS sender, --admin-role; the operator assigns
                       numbers under --platform-admin-role). A subaccount token is sealed under
                       MESSAGE_SENDER_SECRET. Needs a Postgres store (ADR-0587)
  --integrations       Outbound integrations: signed webhooks, Slack and Microsoft Teams connections
                       under Settings → Integrations (/v1/admin/integrations, --admin-role). Record
                       events and the platform events (user, tenant status, designs, Stripe billing)
                       are queued in the act's own transaction and delivered in order per endpoint,
                       with retries. Needs a Postgres store and WEBHOOK_SECRET (ADR-0567, ADR-0574)
  --integrations-drain-ms <ms>  How often queued deliveries are sent (default 5000, 1000..3600000)
  --integrations-retention-days <n>  Days a delivered, failed or dropped delivery stays in the log
                       before the hourly sweep deletes it (default 30, 7..3650; ADR-0574)
  --integrations-allow-loopback  Development only: admit http and loopback receivers
  --console-url <url>  The console's public URL, for links in Slack and Teams messages and in the
                       email and text copies of notices (ADR-0568); unset, those carry no link
  --region <id>        This instance's serving region (e.g. eu-central) — with --residency-file,
                       enables data-residency edge routing (redirect/deny by tenant home region)
  --residency-file <file>  Residency directory JSON ({tenants:[{tenantId, profile}]}) mapping each
                       tenant to its residency profile (requires --region)
  --residency-store    Use the Postgres tenant_residency_profiles table as the residency directory
                       (requires --region + --store pg|pg-columns; alternative to --residency-file)
  --slo-config <file>  JSON SLO config ({alertPolicy, systemActorUserId, availability?, latency?}) —
                       auto-enforces availability/latency SLOs over the live request stream, declaring
                       incidents + paging + optional flag rollback on a burn/latency breach
  --slo-defaults       Derive default availability + latency SLOs from the manifest (one per entity
                       operation, read vs. write targets) and enforce them — no config file needed.
                       Mutually exclusive with --slo-config
  --slo-defaults-override <file>  Partial override layered onto --slo-defaults ({alertPolicy?,
                       systemActorUserId?, target/interval tweaks, extraAvailability?, extraLatency?}) —
                       real paging + tuning without re-declaring every SLO. Requires --slo-defaults
  --dr-readiness-config <file>  JSON DR-readiness config ({tenantId?, intervalMs?, input:{runbooks,
                       backups, replication}}) — periodically folds live failover/drill executions into
                       the declared infra, assesses readiness, and persists a snapshot (needs --store pg)
  --access-reviews-config <file>  JSON access-reviews config ({systemActorUserId, campaigns, grants,
                       principals}) — runs attestation campaigns on a schedule: starts due campaigns,
                       generates items from the live grants, auto-revokes lapsed access (needs --store pg)
  --access-reviews-live-grants  Source the review grants from this instance's configured API-key
                       principals (their live role assignments) instead of the config's static grants.
                       Requires --access-reviews-config
  --certification-config <file>  JSON certification config ({tenantId?, intervalMs?, schema?, frameworks?,
                       drReadiness?, accessReviews?, forensicChain?}) — periodically certifies each
                       framework (SOC 2 / HIPAA / …) from live control-evidence (encryption coverage, DR
                       readiness, sealed access reviews, tamper-evident audit chain) and persists a sealed
                       report per framework (needs --store pg)
  --audit-chain-config <file>  JSON audit-chain POLICY, with the keypair now optional ({schema?,
                       actorReference?, privateKeyBase64?, publicKeyBase64?, outcomes?, operations?,
                       sampleRate?, tenantOverrides?}) — appends a signed, hash-linked audit-log
                       entry per (sampled/filtered) request into the tamper-evident chain and
                       registers its sealing key in the key registry (needs --store pg).
                       The signing key's own route is the ENVIRONMENT: set AUDIT_CHAIN_SIGNING_KEY
                       to a base64 Ed25519 seed and the public half is derived, so there is one
                       value and not two and nothing can state the pair inconsistently. The
                       variable alone turns the chain on, so no file is needed for the defaults.
                       Until it existed this flag was the only route to the seed, and no shipped
                       compose could pass a file — so nothing was anchored anywhere. Both sources
                       may carry a key only if they state the SAME one (compared by fingerprint);
                       a disagreement is refused by name, because whichever won would decide the
                       fingerprint every entry announces
  --checkpoint-config <file>  JSON checkpoint config ({schema?, intervalMs?, checkpointedBy?, tenants?,
                       includePlatform?, allTenants?, tenantStatuses?}) — periodically anchors a chain
                       checkpoint per tenant (allTenants: every active tenant from the live registry,
                       tenantStatuses: which statuses to include) so verifying a long chain stays bounded.
                       includePlatform defaults to TRUE and is paired with the integrity proof's: the
                       proof's truncation check has no witness without a checkpoint
                       (needs --store pg + --audit-chain-config)
  --checkpoints        Mount the checkpoint scheduler with no file: the schema's own defaults plus
                       allTenants, over every tenant status rather than only 'active'. A boolean
                       rather than a documented empty file because an empty config resolves to the
                       PLATFORM chain alone — and on a deployment with no escalation flag that
                       chain is empty, so the pass anchors nothing, verifies nothing and prints
                       nothing. Measured live: 0 anchors / 0 verdicts / 0 log lines against
                       4 / 4 / 8 with allTenants. Mutually exclusive with --checkpoint-config
  --integrity-proof-config <file>  JSON integrity-proof config ({schema?, intervalMs?, verifiedBy?,
                       tenants?, includePlatform?, allTenants?, tenantStatuses?, auditRowLimit?,
                       fromCheckpoint?, recordVerdict?, escalation?}) — periodically runs BOTH
                       halves of the audit-integrity proof (each audit row against its anchor, and
                       the chain's own links + signatures), checks for chain truncation against the
                       latest checkpoint, and appends the verdict to the chain as a security_event.
                       With escalation ({severity?, category?, declaredBy?, alertPolicy}) a
                       compromised verdict declares an incident and pages once per episode.
                       includePlatform defaults to TRUE: three escalators write platform-scope rows,
                       so leaving it off meant writing rows nothing verified
                       (needs --store pg + --audit-chain-config)
  --integrity-proof    Mount the integrity proof with no file: --checkpoints' sibling, same
                       literal, same reason. No escalation block, so a deployment that wants a page
                       declares the alert policy itself. Mutually exclusive with
                       --integrity-proof-config
  --integrity-proof-full-every <n>  Fold the whole chain on the first pass after boot and every
                       Nth pass per scope, even where a signed checkpoint would keep the pass
                       bounded (default 24, a day at the hourly interval; 0 never). Needs
                       --integrity-proof; the config file's field is fullFoldEveryPasses
  --audit-sampling-refresh-ms <n>  Refresh interval (ms, >=1000) for live per-tenant audit sampling read
                       from meta.operate_tenant_settings (overrides the config map without a redeploy);
                       enables the live policy cache (needs --store pg + --audit-chain-config)
  --metering-config <file>  JSON metering config ({meter?, source?, tenantSubscriptions, countStatuses?,
                       flushIntervalMs?}) — meters each billable request into billing usage keyed by the
                       tenant's subscription, flushed to Postgres periodically (needs --store pg)
  --stripe-usage-sync-config <file>  JSON usage-sync config ({intervalMs?, tenants, subscriptionItems}) —
                       periodically reports persisted usage records to Stripe + marks them synced
                       (needs --store pg + --stripe-api-key)
  --help, -h           Show this help
  --version, -v        Print version

Auth: OPERATE_API_KEY_SPECS (or --api-key) for opaque tokens; --jwks-* + --jwt-*
to verify Bearer JWTs (EdDSA) against an IdP's public keys — the verified claims
(sub/scope/tenant_id) become the principal. Both api-key sources are read and
concatenated; a spec on argv is reported at boot because \`ps\` discloses it.
Postgres (--store pg): standard PG* env vars.
`;

/**
 * Options for the `replay` maintenance subcommand — re-derive each subsystem's projections from
 * their own logs and report where the two disagree. **Read-only**; uses standard PG* env vars.
 *
 * Six packages shipped a drift replayer and nothing constructed any of them, so this is the first
 * caller any of them has had. Two were bug-fixed in consecutive increments while nothing ran them.
 *
 * The scope flags mirror `prune-links` (`--tenant` / `--all-tenants`) rather than `verify-chain`
 * (`--tenant` / `--platform`) and add `--platform` as a third arm, because the subsystems do not
 * share one scoping story: two of the six read isolation-only tables where a non-owner with no
 * tenant context matches **zero** rows, so for those a tenant loop is the only complete mode. See
 * `REPLAY_SCOPE_SUPPORT` in `replay.ts` for the measurement.
 */
export interface ReplayOptions {
  readonly tenantId: string | null;
  /** Loop every active tenant from `meta.tenants` (mutually exclusive with --tenant/--platform). */
  readonly allTenants: boolean;
  /** Read the platform (null-tenant) scope (mutually exclusive with --tenant/--all-tenants). */
  readonly platform: boolean;
  /** Subsystems to replay; empty means every subsystem the chosen scope can serve. */
  readonly subsystems: readonly ReplaySubsystem[];
  readonly limit: number;
  readonly schema: string | null;
  readonly format: "human" | "json";
  readonly help: boolean;
}

/**
 * Parses the argv *after* the `replay` token.
 *
 * At most one scope flag, and **no default scope**: which rows a maintenance sweep examined is not
 * something silence may answer (ADR-0328's rule), and the unscoped read is an owner-only
 * diagnostic that returns 1 of 7 rows as a non-owner — so defaulting to it would make the most
 * misleading output the easiest one to produce.
 */
export function parseReplayArgs(argv: readonly string[]): ReplayOptions {
  let tenantId: string | null = null;
  let allTenants = false;
  let platform = false;
  const subsystems: ReplaySubsystem[] = [];
  let limit = 100;
  let schema: string | null = null;
  let format: "human" | "json" = "human";
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    const consumed = (): number => (isInline(arg) ? 0 : 1);
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--tenant" || arg.startsWith("--tenant=")) {
      tenantId = takeValue(arg, next, "--tenant");
      i += consumed();
    } else if (arg === "--all-tenants") {
      allTenants = true;
    } else if (arg === "--platform") {
      platform = true;
    } else if (arg === "--subsystem" || arg.startsWith("--subsystem=")) {
      const raw = takeValue(arg, next, "--subsystem");
      // Refused by name rather than ignored: a misspelled subsystem that silently selected nothing
      // would report "every selected subsystem found no drift" having run none of them.
      if (!(REPLAY_SUBSYSTEMS as readonly string[]).includes(raw)) {
        throw new CliUsageError(`unknown --subsystem: ${raw} (${REPLAY_SUBSYSTEMS.join(", ")})`);
      }
      subsystems.push(raw as ReplaySubsystem);
      i += consumed();
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      const raw = takeValue(arg, next, "--limit");
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new CliUsageError(`invalid --limit: ${raw} (>= 1)`);
      limit = n;
      i += consumed();
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      schema = takeValue(arg, next, "--schema");
      i += consumed();
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      const raw = takeValue(arg, next, "--format");
      if (raw !== "human" && raw !== "json") {
        throw new CliUsageError(`invalid --format: ${raw} (human|json)`);
      }
      format = raw;
      i += consumed();
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }

  if (!help) {
    const chosen = [tenantId !== null, allTenants, platform].filter(Boolean).length;
    if (chosen === 0) {
      throw new CliUsageError(
        "replay requires exactly one of --tenant <uuid>, --all-tenants or --platform:" +
          " two of the six subsystems read isolation-only tables where an unscoped read matches" +
          " zero rows as a non-owner, so a scopeless sweep would print no findings having read nothing",
      );
    }
    if (chosen > 1) {
      throw new CliUsageError("replay takes at most one of --tenant, --all-tenants and --platform");
    }
    if (tenantId !== null && !TENANT_ID_RE.test(tenantId)) {
      throw new CliUsageError(`invalid --tenant: ${tenantId}`);
    }
  }

  return { tenantId, allTenants, platform, subsystems, limit, schema, format, help };
}

export const replayHelpText = `operate-server replay — re-derive each subsystem's projections from its own log and report drift

Usage:
  operate-server replay --tenant <uuid> [--subsystem <name>]... [options]
  operate-server replay --all-tenants [--subsystem <name>]... [options]
  operate-server replay --platform [--subsystem <name>]... [options]

Read-only: nothing is written, and the repairing half of the workflow replayer is deliberately
not reachable from here (its repair is not transactional and writes a live worker queue).

Scope (exactly one, no default):
  --tenant <uuid>      One tenant's projections
  --all-tenants        Every active tenant from meta.tenants, one pass each, plus the platform
  --platform           The platform (null-tenant) scope only

Subsystems (repeatable; default is every wired subsystem the chosen scope can serve — an explicit --subsystem runs as asked):
  dr, slo, access_reviews, gateway, incidents, workflow

  Not every subsystem can serve every scope, and this is read off the catalog rather than chosen:
    access_reviews, workflow   tenant only -- their tables carry the isolation policy as their
                               ONLY arm, so an unscoped read matches zero rows as a non-owner
    dr, slo, gateway           tenant or platform -- isolation plus a platform SELECT arm
    incidents                  no scope -- meta.incidents has no tenant_id and no RLS, so a
                               scope flag is refused rather than ignored
  A subsystem the chosen scope cannot serve is reported NOT READ with the reason, not skipped.

Options:
  --limit <n>          Rows per subsystem (default 100). A truncated pass is marked TRUNCATED,
                       because "0 findings" over a cut window is not "nothing has drifted"
  --schema <name>      Meta-schema name (default meta)
  --format human|json  Output format (default human)

Exit: 0 when every selected subsystem was readable and found nothing; 1 when anything drifted
OR a subsystem could not be read -- an unread subsystem must not exit 0; 2 on a usage error.
`;

/**
 * Parses the argv *after* the `rekey` token.
 *
 * `--confirm-tenant` is required and must equal `--tenant`, following
 * `--tenant-erasure-routes`' `confirmTenantId` rule: the operation's last act is a `DELETE` of the
 * only copy of a key, and rekeying the **wrong** tenant rewrites every one of their PHI rows under a
 * key they were not previously under. There is no `--yes`, because a flag that means "I meant it"
 * can be pasted from a runbook without reading the tenant id, which is the thing being confirmed.
 *
 * Two schemas and not one, which is the flag this subcommand cannot avoid having twice: a single
 * `--schema` drives `PostgresDataKeyStore` (whose own default is `meta`) and
 * `ColumnMappedEntityStore` (whose default is `public`), so a tool taking one value would address
 * the wrapped key in the right place and the ciphertext in the wrong one for at least one
 * configuration — and finding no key where it looked, provision a second one.
 */
export function parseRekeyArgs(argv: readonly string[]): RekeyOptions {
  let tenantId: string | null = null;
  let confirmTenantId: string | null = null;
  let plan = false;
  let schema: string | null = null;
  let dataSchema: string | null = null;
  let allowLiveRekey = false;
  let rewrapKek = false;
  let columnKeyTtlMs: number | null = null;
  let format: "human" | "json" = "human";
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    const consumed = (): number => (isInline(arg) ? 0 : 1);
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--tenant" || arg.startsWith("--tenant=")) {
      tenantId = takeValue(arg, next, "--tenant");
      i += consumed();
    } else if (arg === "--confirm-tenant" || arg.startsWith("--confirm-tenant=")) {
      confirmTenantId = takeValue(arg, next, "--confirm-tenant");
      i += consumed();
    } else if (arg === "--plan") {
      plan = true;
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      schema = takeValue(arg, next, "--schema");
      i += consumed();
    } else if (arg === "--data-schema" || arg.startsWith("--data-schema=")) {
      dataSchema = takeValue(arg, next, "--data-schema");
      i += consumed();
    } else if (arg === "--allow-live-rekey") {
      allowLiveRekey = true;
    } else if (arg === "--rewrap-kek") {
      rewrapKek = true;
    } else if (arg === COLUMN_KEY_TTL_FLAG || arg.startsWith(`${COLUMN_KEY_TTL_FLAG}=`)) {
      const raw = takeValue(arg, next, COLUMN_KEY_TTL_FLAG);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < COLUMN_KEY_TTL_BOUNDS.min || n > COLUMN_KEY_TTL_BOUNDS.max) {
        throw new CliUsageError(
          `${COLUMN_KEY_TTL_FLAG} must be an integer between ${COLUMN_KEY_TTL_BOUNDS.min.toString()}` +
            ` and ${COLUMN_KEY_TTL_BOUNDS.max.toString()} ms, got '${raw}'`,
        );
      }
      columnKeyTtlMs = n;
      i += consumed();
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      const raw = takeValue(arg, next, "--format");
      if (raw !== "human" && raw !== "json") {
        throw new CliUsageError(`invalid --format: ${raw} (human|json)`);
      }
      format = raw;
      i += consumed();
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }

  if (!help) {
    if (tenantId === null) throw new CliUsageError("rekey requires --tenant <uuid>");
    if (!TENANT_ID_RE.test(tenantId)) throw new CliUsageError(`invalid --tenant: ${tenantId}`);
    // Required even under `--plan`, so the invocation an operator reviews is the invocation they
    // then re-run without the flag. A confirmation that appears only on the destructive run is one
    // they meet for the first time at the moment they are least likely to read it.
    if (confirmTenantId === null) {
      throw new CliUsageError(
        "rekey requires --confirm-tenant <uuid>: the tenant id is typed twice because rekeying" +
          " the wrong tenant rewrites every one of their encrypted rows under a new key",
      );
    }
    if (confirmTenantId.toLowerCase() !== tenantId.toLowerCase()) {
      throw new CliUsageError("--confirm-tenant must equal --tenant");
    }
    // A re-wrap changes no column key, so the hatch for a live rekey has nothing to admit there;
    // accepting it silently would let an operator believe the two runs are one.
    if (rewrapKek && allowLiveRekey) {
      throw new CliUsageError(
        "--rewrap-kek changes no column key, so --allow-live-rekey has nothing to allow; drop it",
      );
    }
  }

  return {
    tenantId: tenantId ?? "",
    confirmTenantId: confirmTenantId ?? "",
    plan,
    schema,
    dataSchema,
    allowLiveRekey,
    rewrapKek,
    columnKeyTtlMs,
    format,
    help,
  };
}

/**
 * Parses the argv *after* the `backfill-bill-withholding` token.
 *
 * `--store` and the scope have **no default**. Both decide which rows the pass examines, and a wrong
 * one does not fail: the document store's table and the column store's tables are both present on a
 * deployment that has switched, so the wrong store answers "no bill to stamp" having read the wrong
 * rows (ADR-0328's rule — silence must not decide what a maintenance pass covers).
 */
export function parseBillWithholdingBackfillArgs(
  argv: readonly string[],
): BillWithholdingBackfillOptions {
  let pack: string | null = null;
  let manifestPath: string | null = null;
  let store: "pg" | "pg-columns" | null = null;
  let schema: string | null = null;
  let tenantId: string | null = null;
  let allTenants = false;
  let plan = false;
  let auditChainConfig: string | null = null;
  let format: "human" | "json" = "human";
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    const consumed = (): number => (isInline(arg) ? 0 : 1);
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--pack" || arg.startsWith("--pack=")) {
      pack = takeValue(arg, next, "--pack");
      i += consumed();
    } else if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      manifestPath = takeValue(arg, next, "--manifest");
      i += consumed();
    } else if (arg === "--store" || arg.startsWith("--store=")) {
      const raw = takeValue(arg, next, "--store");
      if (raw !== "pg" && raw !== "pg-columns") {
        throw new CliUsageError(
          `invalid --store: ${raw} (pg|pg-columns; the in-memory store holds no legacy bill)`,
        );
      }
      store = raw;
      i += consumed();
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      schema = takeValue(arg, next, "--schema");
      i += consumed();
    } else if (arg === "--tenant" || arg.startsWith("--tenant=")) {
      tenantId = takeValue(arg, next, "--tenant");
      i += consumed();
    } else if (arg === "--all-tenants") {
      allTenants = true;
    } else if (arg === "--plan") {
      plan = true;
    } else if (arg === "--audit-chain-config" || arg.startsWith("--audit-chain-config=")) {
      auditChainConfig = takeValue(arg, next, "--audit-chain-config");
      i += consumed();
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      const raw = takeValue(arg, next, "--format");
      if (raw !== "human" && raw !== "json") {
        throw new CliUsageError(`invalid --format: ${raw} (human|json)`);
      }
      format = raw;
      i += consumed();
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }

  if (!help) {
    if (pack === null && manifestPath === null) {
      throw new CliUsageError(
        "one of --pack or --manifest is required: the pack the serving API runs",
      );
    }
    if (pack !== null && manifestPath !== null) {
      throw new CliUsageError("--pack and --manifest are mutually exclusive");
    }
    if (store === null) {
      throw new CliUsageError(
        "backfill-bill-withholding requires --store pg|pg-columns: the store the API serves from",
      );
    }
    if (tenantId === null && !allTenants) {
      throw new CliUsageError(
        "backfill-bill-withholding requires exactly one of --tenant <uuid> or --all-tenants",
      );
    }
    if (tenantId !== null && allTenants) {
      throw new CliUsageError("--tenant and --all-tenants are mutually exclusive");
    }
    if (tenantId !== null && !TENANT_ID_RE.test(tenantId)) {
      throw new CliUsageError(`invalid --tenant: ${tenantId}`);
    }
  }

  return {
    pack,
    manifestPath,
    store: store ?? "pg",
    schema,
    tenantId,
    allTenants,
    plan,
    auditChainConfig,
    format,
    help,
  };
}

export const billWithholdingBackfillHelpText = `operate-server backfill-bill-withholding — stamp legacy bills' withholding from their posted -GL entries

Usage:
  operate-server backfill-bill-withholding --pack <name> --store pg|pg-columns --tenant <uuid> [--plan] [options]
  operate-server backfill-bill-withholding --pack <name> --store pg|pg-columns --all-tenants [--plan] [options]

Why: bill recognition has always posted accounts payable net of withholding, and a bill approved
before the server stamped withholding_total records the withheld amount nowhere, so a bill paid at
the net never settles. The field is server-owned, so no client and no transition can supply it.
This pass reads each approved, overdue or paid bill's posted <bill_number>-GL entry and stamps
withholding_total = total - the accounts-payable control line, accepted only when that equals the
sum of the entry's "Withholding (...)" lines. Amounts are read in the bill's own currency (debit and
credit, never the functional columns), and lines are matched by description, never by account: an
older server posted uncoded withholding to the input-tax account.

Each bill is stamped in its own transaction under its row lock, with one meta.audit_log row in the
same transaction; if the row cannot be written the stamp rolls back. A refused bill is named with
the reason and the pass goes on. A bill already carrying the same figure is left alone, so re-running
is safe and catches bills approved while the upgrade rolled out. It never settles a bill: it reports
whether completed payments now cover what is owed, and mark_paid then does the rest.

Bills whose withholding was entered by a manual journal carry no "Withholding (...)" lines and are
left alone (reported as nothing to stamp, never stamped with a guess). So is a bill whose total is
zero, for which recognition posted nothing.

A payment completed while the pass runs is judged against the unstamped bill, because payment
application does not wait on the pass's row lock; re-run to re-check the coverage of bills paid
meanwhile.

Required:
  --pack <name>            Built-in vertical pack the API serves: ${BUILTIN_PACK_NAMES.join(", ")}
  --manifest <file>        ...or a resolved manifest JSON document (exactly one of the two)
  --store pg|pg-columns    The store the API serves from (no default: the wrong store reads the
                           wrong rows and reports nothing to stamp)
  --tenant <uuid>          One tenant, or
  --all-tenants            every tenant in meta.tenants that is active, suspended or archived

Options:
  --plan                   Report what would be stamped and write nothing
  --schema <name>          The --schema the API runs with (default: meta for the document store,
                           public for the column store, meta for the audit trail)
  --audit-chain-config <file>  The API's chain file, if it uses one; otherwise AUDIT_CHAIN_SIGNING_KEY
                           anchors the audit rows. With neither they are written unanchored and the
                           report says so
  --format human|json      Output format (default human)

Run it as the role the API serves as (crossengin_app): every read and write sets the bill's tenant
context. On --store pg-columns, run 'operate-server column-schema' as the owner first, or this
refuses schema_not_provisioned; a pack whose Bill, JournalEntry, JournalLine or Payment carries an
at-rest-encrypted column is refused encrypted_column_unsupported. A tenant serving its own activated manifest is refused rather
than read through the deployment's pack: those tenants are NOT covered by this pass, their legacy
bills stay unstamped, and they are refused on every run. Postgres: standard PG* env vars.

Exit: 0 when nothing was refused (a plan or a clean pass, including a re-run with nothing left to
do); 1 when the run, a tenant or any bill was refused, which includes every --all-tenants run on a
deployment with a tenant serving its own manifest (a --tenant run reports only the tenant it names);
2 on a usage error.
`;

/**
 * Parses the argv *after* the `set-credential` token.
 *
 * `--confirm-user` is required and must equal `--user`, following `rekey`'s `--confirm-tenant`:
 * this overwrites a credential, so naming the wrong user locks a real person out *and* hands their
 * account to whoever typed the password. The password itself is never an argument — it comes from
 * `OPERATE_NEW_PASSWORD` in the environment, because argv is readable by anyone who can run `ps`
 * (ADR-0301).
 */
export function parseSetCredentialArgs(argv: readonly string[]): SetCredentialOptions {
  let userId: string | null = null;
  let confirmUserId: string | null = null;
  let schema: string | null = null;
  let format: "human" | "json" = "human";
  let help = false;
  let minPasswordLength: number | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    const consumed = (): number => (isInline(arg) ? 0 : 1);
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--min-password-length" || arg.startsWith("--min-password-length=")) {
      minPasswordLength = parseMinPasswordLength(takeValue(arg, next, "--min-password-length"));
      i += consumed();
    } else if (arg === "--user" || arg.startsWith("--user=")) {
      userId = takeValue(arg, next, "--user");
      i += consumed();
    } else if (arg === "--confirm-user" || arg.startsWith("--confirm-user=")) {
      confirmUserId = takeValue(arg, next, "--confirm-user");
      i += consumed();
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      schema = takeValue(arg, next, "--schema");
      i += consumed();
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      const raw = takeValue(arg, next, "--format");
      if (raw !== "human" && raw !== "json") {
        throw new CliUsageError(`invalid --format: ${raw} (human|json)`);
      }
      format = raw;
      i += consumed();
    } else if (arg === "--password" || arg.startsWith("--password=")) {
      // Named explicitly so the refusal can say why, rather than falling through to "unknown
      // option" and leaving an operator to think they mistyped it.
      throw new CliUsageError(
        `--password is deliberately not an option: a password on argv is readable by anyone who` +
          ` can run 'ps'. Set ${NEW_PASSWORD_VAR} in the environment instead.`,
      );
    } else {
      throw new CliUsageError(`unknown option for set-credential: ${arg}`);
    }
  }

  if (help) return { userId, confirmUserId, schema, format, help: true };
  if (userId === null) {
    throw new CliUsageError("set-credential requires --user <uuid>");
  }
  if (confirmUserId === null) {
    throw new CliUsageError(
      "set-credential requires --confirm-user <uuid>: the user id is typed twice because this" +
        " overwrites a credential, so naming the wrong user both locks that person out and hands" +
        " their account to whoever typed the password",
    );
  }
  if (userId !== confirmUserId) {
    throw new CliUsageError(`--user and --confirm-user differ (${userId} vs ${confirmUserId})`);
  }
  return {
    userId,
    confirmUserId,
    schema,
    format,
    help: false,
    ...(minPasswordLength !== null ? { minPasswordLength } : {}),
  };
}

export const setCredentialCliHelpText = `operate-server set-credential — set a user's login password

Usage:
  operate-server set-credential --user <uuid> --confirm-user <uuid> [options]

The password is read from ${NEW_PASSWORD_VAR} in the environment and never from argv, because argv
is readable by anyone who can run 'ps' (ADR-0301). $${CREDENTIAL_PEPPER_VAR} must be set to the same
value the server runs with, or the credential will not verify.

This is the bootstrap path: there is no mail channel in a fresh deployment, so an operator with
shell access is the only principal that exists before the first password does.

Options:
  --user <uuid>          The meta.users row to set a password on
  --confirm-user <uuid>  The same id again (required; there is no --yes)
  --schema <name>        Meta-schema name (default meta)
  --min-password-length <n>
                         The floor the server's credential routes enforce (default
                         ${DEFAULT_MIN_PASSWORD_LENGTH.toString()}); pass the same value as the server's flag
  --format human|json    Output format (default human)

Exit: 0 when the credential was set; 1 when refused; 2 on a usage error.
`;

export const rekeyHelpText = `operate-server rekey — move one tenant's at-rest column key to a fresh random data key

Usage:
  operate-server rekey --tenant <uuid> --confirm-tenant <uuid> [--plan] [options]

Why: under --column-key-mode envelope, a tenant that already held ciphertext when the deployment
switched modes was SEEDED from the key derived from COLUMN_ENCRYPTION_SECRET, so its stored key is
still recomputable and destroying the row destroys nothing. A rekey re-encrypts that tenant's
encrypted columns under a freshly generated random data key and retires the old generation, which
is what makes a later destruction bound the recovery horizon.

One transaction per tenant: either the re-encrypted columns and the new key row both commit, or
neither does. Every refusal lands before the first UPDATE, and the rotation is confirmed to read
back under the new key before the transaction commits.

Required:
  --tenant <uuid>          The tenant to rekey
  --confirm-tenant <uuid>  The same id again. Rekeying the wrong tenant rewrites every one of
                           their encrypted rows under a key they were not under before.

Options:
  --plan                   Survey only: print the current generation, the provenance, the columns
                           and their row counts, and write nothing
  --schema <name>          Schema holding meta.tenant_data_keys (default meta)
  --data-schema <name>     Schema holding the encrypted entity tables (default public; a tenant
                           serving its own activated manifest uses t_<hex>)
  --column-key-ttl-ms <n>  The SERVING fleet's --column-key-ttl-ms, so the stale-key window this
                           prints is your value rather than the default. This process does not run
                           the gateway and cannot read it; unstated, the line says so.
  --allow-live-rekey       Proceed although meta.tenants says this tenant still accepts writes.
                           A serving process holding the previous key in cache would write new
                           values under it, splitting this tenant's data across two keys with
                           nothing recording which — the one outcome here that cannot be undone.
  --rewrap-kek             Re-wrap the tenant's current data key under the current
                           key-encryption-key generation instead of rekeying it: the secret-rotation
                           step. No column is re-encrypted and no write gate applies. Needs
                           COLUMN_ENCRYPTION_SECRET_PREVIOUS while rows still name the old one.
  --format human|json      Output format (default human)

The deployment secret is read from COLUMN_ENCRYPTION_SECRET (with COLUMN_ENCRYPTION_SECRET_PREVIOUS
and COLUMN_ENCRYPTION_SECRET_GENERATION during a rotation) and never from argv. Postgres: standard
PG* env vars; run as a role row-level security does not confine, because a confined session's
"0 rows re-encrypted" is indistinguishable from "this tenant holds no ciphertext".

Before anything else — on --plan and --rewrap-kek too — the boot's column-key check runs for this
tenant: a secret ring that cannot open its stored data key (or the ciphertext its first key would be
seeded from) is refused with the condition and its remedy, and nothing past it runs.

Exit: 0 on a completed rekey or a clean plan; 1 when the column-key check or the survey refuses;
2 on a usage error.
`;
