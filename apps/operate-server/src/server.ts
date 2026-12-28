import { randomBytes } from "node:crypto";

import {
  PROBLEM_TYPES,
  type ForwardedProto,
  type HttpMethod,
  type PipelineExecution,
} from "@crossengin/api-gateway";
import type {
  AbacBatchEvaluator,
  AbacEvaluator,
  RoleName,
  SensitiveFieldPolicy,
} from "@crossengin/auth";
import type {
  CursorSealer,
  EntityWriteAuditor,
  SubjectAccessOptions,
  UnusualEntriesOptions,
  BillExtractionOptions,
  OpenApiCoverageGap,
  OpenApiResidencyDeclaration,
  OpenApiTenantStatusDeclaration,
  PayrollSignInDirectory,
  UiUserIdentityResolver,
} from "@crossengin/operate-runtime";
// A value import, not a type-only one: `decideCursorDisclosure` and `surveySortableClassifiedFields`
// are called below, which is what makes the per-tenant survey possible. There is no cycle —
// `cursor-encryption.ts` references `server.js` zero times.
import { applyAgentAutonomyGate, agentOperationIndex } from "./agent-autonomy.js";
import { applyLapsedPackGate, type LapsedPackGateOptions } from "./industry-pack-gate.js";
import { withAgentCredentials, type AgentDirectory } from "./agent-identity.js";
import {
  buildAgentProposalRoutes,
  type AgentProposalGatewayFacts,
  type AgentProposalWiring,
} from "./agent-proposals.js";
import { buildBankStatementRoutes } from "./bank-statement-routes.js";
import { buildInventoryOpeningRoutes } from "./inventory-opening-routes.js";
import { buildCrmRoutes, crmRoutesWired } from "./crm-routes.js";
import { buildRecruitingRoutes, type RecruitingCareersWiring } from "./recruiting-routes.js";
import { buildEinvoiceRoutes, type EinvoiceRoutesWiring } from "./einvoice-routes.js";
import { buildTeamChatRoutes, type ChatNoticeSink } from "./team-chat-routes.js";
import {
  buildReportBuilder,
  type ReportBuilderGatewayFacts,
  type ReportBuilderRunner,
} from "./report-builder-routes.js";
import type { SavedReportStorePort } from "./report-builder-store.js";
import {
  buildRecordSearchRoutes,
  type RecordSearchGatewayFacts,
  type RecordSearchWiring,
} from "./record-search-routes.js";
import {
  buildReportScheduleRoutes,
  type ReportScheduleRoutesWiring,
} from "./report-schedule-routes.js";
import type { TeamChatStorePort } from "./team-chat-store.js";
import { buildOperationDispatcher, type OperationDispatcher } from "./operation-dispatch.js";
import {
  decideCursorDisclosure,
  surveySortableClassifiedFields,
  type CursorDisclosureDecision,
  type CursorSealingMode,
} from "./cursor-encryption.js";
import type {
  HmacKeyLookup,
  MtlsClientLookup,
  IdempotencyStore,
  RateLimitChecker,
} from "@crossengin/api-gateway-runtime";
import type { Manifest } from "@crossengin/kernel/manifest";
import type { Region } from "@crossengin/residency";
import { decideRegionRouting, type TenantResidencyDirectory } from "@crossengin/residency-runtime";
import {
  buildOperateGateway,
  type BillingPortalWiring,
  type EntitlementResolver,
  type EntityStore,
  type ExtraGatewayRoute,
  type FileService,
  type JobInvoker,
  type OperateServer,
  type ReportSurface,
  type SequenceAllocator,
  type SettingsStore,
  type SystemEntityAccess,
  type RecordImportOptions,
  type TaxRemittanceWiring,
  type UnusualEntriesScan,
  type StalePayrollSignInLinkReport,
  type RecordQuerySurface,
  type WriteEffect,
  type WriteGuard,
  type WriteMaskMode,
  bankLineMatchWired,
  entityAggregatorFor,
  inventoryOpeningWired,
  recruitingWired,
} from "@crossengin/operate-runtime";

import type { EdgeTrust } from "@crossengin/api-gateway-runtime";
import {
  residencyRefusal,
  withDefaultSecurityHeaders,
  type ProblemEnvelope,
} from "@crossengin/api-gateway-runtime";
import {
  parseMethod,
  rawToIncoming,
  splitTarget,
  type RawHttpRequest,
  type RawHttpResponse,
} from "./http.js";
import {
  buildPrincipalWiring,
  withForeignPlatformRolesDropped,
  type ForeignTokenScopePolicy,
  type ApiKeySpec,
  type HmacKeySpec,
  type MtlsClientSpec,
  type JwtVerifyConfig,
} from "./principals.js";
import {
  applyTenantStatusGate,
  tenantStatusOpenApiDeclaration,
  type TenantStatusGateOptions,
} from "./tenant-status-gate.js";
import { applyResidencyGate } from "./residency-gate.js";
import { preAuthLimitedResponse, type PreAuthLimiter } from "./pre-auth-limit.js";
import { preAuthAlreadyCounted } from "./tenant-gateway-cache.js";
import { AbacObligationsUnevaluable, checkAbacObligations } from "./abac-obligations.js";
import { surveySensitiveFields, type SensitiveFieldSurvey } from "./sensitive-field-policy.js";
import {
  withAbacAttributes,
  withMembershipRevocationCheck,
  type AbacAttributeDirectory,
} from "./abac-attributes.js";
import { withSessionStandingCheck, type SessionStandingCheckOptions } from "./session-standing.js";

// Random as well as ordered. Every 5xx body now tells the caller to quote this id and the log line
// keys on it, so it has to name one request across replicas and restarts: a time-plus-counter id
// repeated whenever two processes, or one restarted process, reached the same counter in the same
// millisecond.
function defaultRequestId(): string {
  return `req_${Date.now().toString(36)}${randomBytes(6).toString("hex")}`;
}

/**
 * One request that ended in a 5xx, for the operator. The caller's body names nothing but the request
 * id; the cause lives here, keyed by that id. `reason` is the recorded stage reason — for a stage or
 * handler that threw, the exception's message — and `cause` is the thrown value when dispatch itself
 * threw before or around the gateway.
 */
export interface ServerErrorEvent {
  readonly requestId: string;
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly operationId: string | null;
  readonly stage: string | null;
  readonly reason: string | null;
  readonly cause?: unknown;
}

// The registry's own URI, so a 500 the serving core answers before the gateway carries the same
// `type` as one the gateway answers (ADR-0457's one-shape rule, applied to the 500).
const INTERNAL_ERROR_TYPE = PROBLEM_TYPES.internal_server_error;
const INTERNAL_ERROR_DETAIL =
  "the request could not be completed; quote this response's x-request-id when reporting it";

/** The 500 a caller gets when the serving core itself threw: a fixed sentence and the id. */
export function internalErrorResponse(requestId: string): RawHttpResponse {
  const body = new TextEncoder().encode(
    JSON.stringify({
      type: INTERNAL_ERROR_TYPE,
      title: "Internal server error",
      status: 500,
      detail: INTERNAL_ERROR_DETAIL,
      extensions: { requestId },
    }),
  );
  return {
    status: 500,
    headers: {
      "content-type": "application/problem+json",
      "content-length": body.byteLength.toString(),
      "x-request-id": requestId,
    },
    body,
  };
}

/**
 * A pre-dispatch route handled directly (bypassing the gateway auth pipeline) — for
 * signature-authenticated ingress like Stripe webhooks, where the request is verified by
 * its signature, not an API key/JWT. Matched by exact method + path before the gateway runs.
 */
export interface WebhookRoute {
  readonly method: HttpMethod;
  readonly path: string;
  handle(body: Uint8Array | null, headers: RawHttpRequest["headers"]): Promise<RawHttpResponse>;
}

/** The pre-auth hint check's header when `RegionGuardConfig.tenantHeader` names none. */
export const DEFAULT_TENANT_HINT_HEADER = "x-tenant-id";

/**
 * Data-residency routing: this instance's `region` + a tenant→profile directory. Enforced on the
 * authenticated tenant by `applyResidencyGate`, with the tenant hint used only for advisory pre-auth
 * routing. It decides which instance answers a request — never where the rows are stored, which is
 * the database's region and so infrastructure (see `residency-gate.ts`).
 */
export interface RegionGuardConfig {
  readonly region: Region;
  readonly directory: TenantResidencyDirectory;
  /** Header carrying the tenant hint used for pre-auth routing (default `x-tenant-id`). */
  readonly tenantHeader?: string;
}

export interface OperateHttpServerOptions {
  readonly gateway: OperateServer;
  readonly webhookRoute?: WebhookRoute;
  readonly regionGuard?: RegionGuardConfig;
  /**
   * Whether to believe a request's forwarded facts. **Required**, and passed unconditionally.
   *
   * Required on both this interface and `BuildOperateHttpServerOptions` because the literal that
   * forwards between them is a conditional spread, which bypasses TypeScript's excess-property
   * check — so an optional field dropped there typechecks, and ADR-0391 measured exactly that
   * shape silently disarming a whole increment while `tsc` exited 0. Required at both ends, the
   * drop is a compile error at the literal.
   */
  readonly edgeTrust: EdgeTrust;
  readonly defaultScheme?: ForwardedProto;
  readonly idGenerator?: () => string;
  readonly now?: () => Date;
  /**
   * Invoked with the `PipelineExecution` of every gateway-dispatched request
   * (after the response is produced). The SLO request observer subscribes here
   * to feed the live request stream into the enforcement engines. Never throws
   * out of dispatch — an observer error is swallowed so observation can't break
   * serving.
   */
  readonly onExecution?: (execution: PipelineExecution) => void;
  /**
   * Every request that ended in a 5xx, with its cause. Absent, a 5xx is logged to stderr — which is
   * what the deployed binary relied on and did not have: a handler's 500 left no line anywhere, so
   * the request id a caller quoted named nothing an operator could find.
   */
  readonly onServerError?: (event: ServerErrorEvent) => void;
  /**
   * A bound on requests checked before authentication, keyed on address and credential shape.
   * Absent ⇒ no pre-auth bound, which is the default and is said at boot (see `pre-auth-limit.ts`).
   */
  readonly preAuthLimiter?: PreAuthLimiter;
  /**
   * What an agent's proposals and runs read about this gateway (ADR-0502): its own manifest, its
   * operations and a dispatcher over its decorated handlers. Built by `buildOperateHttpServer`.
   */
  readonly agentFacts?: AgentProposalGatewayFacts;
  /** This gateway's report engine (ADR-0582), for scheduled runs. Built by `buildOperateHttpServer`. */
  readonly reportBuilderRunner?: ReportBuilderRunner;
}

// The registry's entry (ADR-0473's review): this spelled `/problems/method-not-allowed`, the one 405
// in the binary on a different base from the login's, which already used the registry's.
const METHOD_NOT_ALLOWED_TYPE = PROBLEM_TYPES.method_not_allowed;

/**
 * The framework-agnostic serving core: turns a `RawHttpRequest` + body into a
 * `RawHttpResponse` by mapping it to a gateway `IncomingRequest`, running the
 * full pipeline, and projecting the `OutgoingResponse` back out. Binds no
 * socket, so it is unit-tested offline; the Node `http` adapter is a thin shell
 * over `dispatch`.
 */
export class OperateHttpServer {
  private readonly gateway: OperateServer;
  private readonly webhookRoute: WebhookRoute | null;
  private readonly regionGuard: RegionGuardConfig | null;
  private readonly scheme: ForwardedProto;
  private readonly edgeTrust: EdgeTrust;
  private readonly idGenerator: () => string;
  private readonly now: () => Date;
  private readonly onExecution: ((execution: PipelineExecution) => void) | null;
  private readonly onServerError: (event: ServerErrorEvent) => void;
  private readonly preAuthLimiter: PreAuthLimiter | null;
  /** Responses whose 5xx the gateway path already reported, so `dispatch` does not report twice. */
  private readonly reported = new WeakSet<RawHttpResponse>();

  constructor(opts: OperateHttpServerOptions) {
    this.gateway = opts.gateway;
    this.agentFactsValue = opts.agentFacts ?? null;
    this.reportBuilderRunnerValue = opts.reportBuilderRunner ?? null;
    this.webhookRoute = opts.webhookRoute ?? null;
    this.regionGuard = opts.regionGuard ?? null;
    this.scheme = opts.defaultScheme ?? "http";
    this.edgeTrust = opts.edgeTrust;
    this.idGenerator = opts.idGenerator ?? defaultRequestId;
    this.now = opts.now ?? (() => new Date());
    this.onExecution = opts.onExecution ?? null;
    this.onServerError = opts.onServerError ?? logServerError;
    this.preAuthLimiter = opts.preAuthLimiter ?? null;
  }

  /**
   * In-process work's way into this server's entity layer, through the same handlers a request is
   * served by. Exposed so a background job for a tenant serving its **own** activated
   * manifest writes through that tenant's gateway — its guards, its grants, its schema — and not
   * through the deployment's.
   */
  get systemEntityAccess(): SystemEntityAccess {
    return this.gateway.systemEntityAccess;
  }

  private readonly agentFactsValue: AgentProposalGatewayFacts | null;
  private readonly reportBuilderRunnerValue: ReportBuilderRunner | null;

  /**
   * This gateway's saved-report engine (ADR-0582), for the reason `agentFacts` is exposed: a scheduled
   * run for a tenant serving its own activated manifest plans and reads through that tenant's gateway.
   */
  get reportBuilderRunner(): ReportBuilderRunner | null {
    return this.reportBuilderRunnerValue;
  }

  /**
   * This gateway's facts for agent proposals and runs (ADR-0502), for the same reason as
   * `systemEntityAccess`: an agent working for a tenant that serves its own activated manifest acts
   * through that tenant's gateway, its grants and its schema.
   */
  get agentFacts(): AgentProposalGatewayFacts | null {
    return this.agentFactsValue;
  }

  /** The tax-remittance wiring this server's manifest compiled to (ADR-0467), for the same reason. */
  get taxRemittance(): TaxRemittanceWiring | null {
    return this.gateway.taxRemittance;
  }

  /** What the plain-English record query may offer on this server's manifest (ADR-0496), for the same reason. */
  get recordQuery(): RecordQuerySurface {
    return this.gateway.recordQuery;
  }

  /** The scheduled unusual-entries scan on this server's manifest (ADR-0500), for the same reason; null when unmounted. */
  get unusualEntriesScan(): UnusualEntriesScan | null {
    return this.gateway.unusualEntriesScan;
  }

  /** The stale payroll sign-in link check on this server's manifest (ADR-0645), for the same reason; null when payroll has no directory. */
  get payrollStaleLinkScan(): ((tenantId: string) => Promise<StalePayrollSignInLinkReport>) | null {
    return this.gateway.payrollStaleLinkScan;
  }

  /**
   * Never throws. Before this a throw anywhere here — a target `new URL` refuses, a residency lookup,
   * a webhook handler — escaped to the transport, which wrote the exception's own message into a 500
   * body an unauthenticated caller could provoke. The id is minted first so a fault before the
   * gateway still has one to quote.
   */
  async dispatch(raw: RawHttpRequest, body: Uint8Array | null): Promise<RawHttpResponse> {
    const requestId = this.idGenerator();
    try {
      const response = await this.dispatchUnguarded(raw, body, requestId);
      if (response.status >= 500) {
        if (!response.headers["x-request-id"]) response.headers["x-request-id"] = requestId;
        // The gateway path reports its own with the stage it ended at. Anything else that answers a
        // 5xx here — the signature-verified webhook, which never enters the gateway — did not, and
        // "every 5xx is logged under the id the caller was given" has no exception for it.
        if (!this.reported.has(response)) {
          this.reportServerError({
            requestId,
            status: response.status,
            method: raw.method,
            path: safePath(raw.url),
            operationId: null,
            stage: "pre_gateway",
            reason: null,
          });
        }
      }
      return response;
    } catch (err) {
      this.reportServerError({
        requestId,
        status: 500,
        method: raw.method,
        path: safePath(raw.url),
        operationId: null,
        stage: "dispatch",
        reason: err instanceof Error ? err.message.slice(0, 480) : "non_error_thrown",
        cause: err,
      });
      return internalErrorResponse(requestId);
    }
  }

  private reportServerError(event: ServerErrorEvent): void {
    try {
      this.onServerError(event);
    } catch {
      // A reporter that throws must not turn a logged 500 into a lost response.
    }
  }

  private async dispatchUnguarded(
    raw: RawHttpRequest,
    body: Uint8Array | null,
    requestId: string,
  ): Promise<RawHttpResponse> {
    const method = parseMethod(raw.method);
    if (method === null) {
      return problem(
        405,
        METHOD_NOT_ALLOWED_TYPE,
        "Method not allowed",
        `unsupported method ${raw.method}`,
      );
    }
    // Before the webhook and the gateway alike: both verify a credential, which is the work this
    // bound exists to cap, and neither has run yet.
    // Skipped when the per-tenant router already spent this request's decision before verifying its
    // Bearer (ADR-0473): one request, one decision.
    if (this.preAuthLimiter !== null && !preAuthAlreadyCounted(raw)) {
      const decision = this.preAuthLimiter.check(raw);
      if (!decision.allowed) {
        return preAuthLimitedResponse(decision.retryAfterSeconds);
      }
    }
    // Signature-authenticated webhook ingress bypasses the gateway auth pipeline.
    if (
      this.webhookRoute !== null &&
      method === this.webhookRoute.method &&
      splitTarget(raw.url).path === this.webhookRoute.path
    ) {
      return this.webhookRoute.handle(body, raw.headers);
    }
    // Data-residency edge routing (pre-auth): route/deny by the request's tenant hint before dispatch.
    const residency = await this.checkResidency(raw, requestId);
    if (residency !== null) return residency;
    // `x-forwarded-proto` is read **only from a trusted edge**, which is the fifth member of the
    // same class as the certificate and the TLS version: it is a caller-settable header, and before
    // the trust declaration existed this line let any caller tell the gateway its own connection was
    // https. Untrusted, the configured `defaultScheme` is what this process knows — the scheme it
    // was told it is serving on — which is the honest answer rather than a caller's claim.
    const forwardedProto =
      this.edgeTrust === "trusted" ? (headerScheme(raw) ?? this.scheme) : this.scheme;
    const incoming = rawToIncoming(raw, body, {
      method,
      scheme: forwardedProto,
      id: requestId,
      receivedAt: this.now().toISOString(),
      edgeTrust: this.edgeTrust,
    });
    const { response, execution } = await this.gateway.runtime.handleRequest(incoming);
    if (this.onExecution !== null) {
      try {
        this.onExecution(execution);
      } catch {
        // Observation must never break serving.
      }
    }
    if (response.status >= 500) {
      const last = execution.stages[execution.stages.length - 1];
      this.reportServerError({
        requestId,
        status: response.status,
        method: raw.method,
        path: incoming.path,
        operationId: execution.routeOperationId,
        stage: last?.stage ?? null,
        reason: last?.reason ?? null,
      });
    }
    const out: RawHttpResponse = {
      status: response.status,
      headers: { ...response.headers },
      body: response.bodyBytes,
    };
    if (response.status >= 500) this.reported.add(out);
    return out;
  }

  /**
   * Advisory residency routing on the (unverified) tenant hint header, before authentication: it can
   * send a well-behaved client to its home region a round trip early, and can only misdirect the
   * sender's own request. It is **not** the residency decision — a request with no hint, or a hint
   * naming a tenant with no profile, passes here whatever the credential's tenant requires. The
   * decision is `applyResidencyGate` (`residency-gate.ts`), on the authenticated tenant.
   */
  private async checkResidency(
    raw: RawHttpRequest,
    requestId: string,
  ): Promise<RawHttpResponse | null> {
    if (this.regionGuard === null) return null;
    const header = this.regionGuard.tenantHeader ?? DEFAULT_TENANT_HINT_HEADER;
    const raw0 = raw.headers[header];
    const hint = Array.isArray(raw0) ? raw0[0] : raw0;
    if (hint === undefined || hint === "") return null;
    // Advisory, so a directory that cannot answer is no answer here: the request goes on to the
    // post-auth gate, which is the residency decision and refuses an unreadable profile with its own
    // retryable 503. Throwing here made the same condition a 500 for a caller who sent the hint and a
    // 503 for one who did not.
    let profile: Awaited<ReturnType<TenantResidencyDirectory["resolve"]>>;
    try {
      profile = await this.regionGuard.directory.resolve(hint);
    } catch {
      return null;
    }
    if (profile === null) return null;
    const decision = decideRegionRouting(profile, this.regionGuard.region);
    if (decision.action === "redirect") {
      return preAuthResidencyResponse(
        residencyRefusal({
          decision: "misdirected",
          detail: decision.reason,
          correctRegion: decision.region,
        }),
        requestId,
      );
    }
    if (decision.action === "deny") {
      return preAuthResidencyResponse(
        residencyRefusal({ decision: "forbidden", detail: decision.reason }),
        requestId,
      );
    }
    return null;
  }
}

/** The path without its query, which can carry a credential (`?api_key=`) a log must not hold. */
function safePath(url: string): string {
  const q = url.indexOf("?");
  return (q === -1 ? url : url.slice(0, q)).slice(0, 512);
}

/** The default sink: one structured line per 5xx, keyed by the id the caller was told to quote. */
export function logServerError(event: ServerErrorEvent): void {
  const { cause, ...fields } = event;
  console.error(`[5xx] ${JSON.stringify(fields)}`);
  if (cause instanceof Error && cause.stack !== undefined) {
    console.error(`[5xx] ${event.requestId} ${cause.stack}`);
  }
}

/**
 * The stack of a stage or handler that threw, under the id the caller was told to quote.
 *
 * Tagged by what the caller got. `[5xx]` pairs with `logServerError`'s line for the same request;
 * `[post-commit]` is a failure the gateway swallowed after the handler succeeded, so the caller has a
 * 2xx and there is no 5xx to pair with — filing it as one would send an operator looking for a failed
 * handler on a write that committed, when what failed is the replay record that stops a retry.
 */
export function logGatewayInternalError(
  err: unknown,
  at: {
    readonly requestId: string;
    readonly stage: string;
    readonly answered: "500" | "503" | "success";
  },
): void {
  const detail = err instanceof Error ? (err.stack ?? err.message) : "non_error_thrown";
  if (at.answered === "success") {
    console.error(
      `[post-commit] ${at.requestId} ${at.stage} answered 2xx, but completing the idempotency record` +
        ` failed: a retry with the same key is answered 409 until the reservation lease lapses, then` +
        ` may run again: ${detail}`,
    );
    return;
  }
  // A "503" is a principal directory that could not be read (ADR-0473): the same line, because the
  // caller holds the same id and the cause is the operator's to read.
  console.error(`[5xx] ${at.requestId} ${at.stage} ${detail}`);
}

/**
 * The pre-auth residency refusal on the wire. The body and the residency headers come from
 * `residencyRefusal`, the function the post-auth gate also calls (ADR-0457); the security headers
 * and `x-request-id` are added here because this answer never enters the gateway, which is what adds
 * them to the gate's — so the two refusals carry the same header set as well as the same bytes.
 */
function preAuthResidencyResponse(env: ProblemEnvelope, requestId: string): RawHttpResponse {
  const secured = withDefaultSecurityHeaders(env.response);
  return {
    status: secured.status,
    headers: { ...secured.headers, "x-request-id": requestId },
    body: secured.bodyBytes,
  };
}

function headerScheme(raw: RawHttpRequest): ForwardedProto | null {
  const v = raw.headers["x-forwarded-proto"];
  const proto = Array.isArray(v) ? v[0] : v;
  return proto === "https" || proto === "http" ? proto : null;
}

function problem(status: number, type: string, title: string, detail: string): RawHttpResponse {
  const body = new TextEncoder().encode(
    JSON.stringify({ type, title, status, detail, extensions: {} }),
  );
  return {
    status,
    headers: {
      "content-type": "application/problem+json",
      "content-length": body.byteLength.toString(),
    },
    body,
  };
}

/** What `--report-builder` hands each gateway (ADR-0578): the company's saved-report catalog. */
export interface ReportBuilderServerWiring {
  readonly store: SavedReportStorePort;
  /** Scheduled runs (ADR-0582): the routes that set a schedule, run it now and open a delivery. */
  readonly schedules?: ReportScheduleRoutesWiring;
  /**
   * `false` computes every report record by record, never in the database (ADR-0591,
   * `--report-builder-in-memory`). Absent means the database path where it is certain.
   */
  readonly pushdown?: boolean;
}

/** What `--team-chat` hands each gateway (ADR-0566). */
export interface TeamChatServerWiring {
  readonly store: TeamChatStorePort;
  readonly notices?: ChatNoticeSink;
  readonly log?: (line: string) => void;
}

export interface BuildOperateHttpServerOptions {
  readonly manifest: Manifest;
  readonly store: EntityStore;
  readonly apiKeys: readonly ApiKeySpec[];
  /** Optional production identity: verify Bearer JWTs against a JWKS. */
  readonly jwt?: JwtVerifyConfig;
  /**
   * Who is privileged for each sensitive data class, for **both** the response redaction and the
   * write mask (ADR-0339).
   *
   * Absent until this option existed, which is why 39 of the 46 classified fields in the packs
   * were unreadable by every role: the redaction policy was `{}`, so `privilegedForClass` answered
   * false for everyone and only a field with an explicit per-field `read` grant came back. One
   * policy reaches both directions deliberately — `privilegedForClass` has one definition so that a
   * role cannot end up able to write a class it may not read (ADR-0329), and two policy sources
   * would have made that property unenforceable.
   */
  readonly policyForEntity?: (entity: string) => SensitiveFieldPolicy | undefined;
  /**
   * `explicit_only` (the default) enforces a per-field `update` grant the manifest declares;
   * `classified` adds the classification default. See `--classified-write-mask` for why the second
   * is opt-in and refuses at boot.
   */
  readonly writeMaskMode?: WriteMaskMode;
  /**
   * Accepts knowingly that a document may be marked settled while completed payments do not cover
   * its total. Default (absent) builds the coverage guard. See `--allow-uncovered-settlement`.
   */
  readonly allowUncoveredSettlement?: boolean;
  /**
   * Refuse an approve-class transition fired by the record's own creator. Default (absent) is off.
   * See `--segregation-of-duties`.
   */
  readonly segregationOfDuties?: boolean;
  /**
   * Where every entity write's record goes — one `meta.audit_log` row per create, update, delete,
   * transition, link and unlink, written in the write's own transaction. Absent, nothing is
   * recorded (`--store memory`, which has no audit table); present, a write whose record cannot be
   * made is refused with a 503 rather than reported as done.
   */
  readonly entityAudit?: EntityWriteAuditor;
  /**
   * The GDPR Article 15/20 export (ADR-0488). Passed at both gateway sites so a tenant serving its
   * own activated manifest is answered from that manifest's identifiers and store.
   */
  readonly subjectAccess?: SubjectAccessOptions;
  /**
   * Unusual entries for review (ADR-0499). Passed at both gateway sites so a tenant serving its own
   * activated manifest is read through that manifest's grants.
   */
  readonly unusualEntries?: UnusualEntriesOptions;
  /**
   * The spreadsheet import routes (ADR-0497). Passed at both gateway sites so a tenant serving its
   * own activated manifest previews against that manifest.
   */
  readonly recordImport?: RecordImportOptions;
  /**
   * Reading a supplier bill into a proposed Bill (ADR-0498). Passed at both gateway sites, like
   * `subjectAccess`, so a tenant's own activated manifest decides which fields are proposed.
   */
  readonly billExtraction?: BillExtractionOptions;
  /**
   * File storage (ADR-0487): present, `/v1/files` is mounted on this server and a `file` field may
   * name a completed upload; absent, a file value is refused. One service serves every tenant's
   * gateway — the authorisation is the compiled manifest's, the storage the deployment's.
   */
  readonly files?: FileService;
  /** Allocates document numbers for sequence-defaulted fields on create. */
  readonly allocator?: SequenceAllocator;
  /**
   * Absences in this deployment's API description that only this app knows — the paths it
   * serves ahead of route matching. A thunk, read on the first request, because three of the
   * four such mounts happen after this function returns.
   */
  readonly openApiCoverage?: () => readonly OpenApiCoverageGap[];
  /** Backs the `/v1/admin/settings` endpoints + runtime numbering overrides. */
  readonly settingsStore?: SettingsStore;
  /** Resolves the signed-in person's own name and email for the UI-schema viewer. */
  readonly userIdentity?: UiUserIdentityResolver;
  /** Checks a payroll profile's `user_id` against the employee's own sign-in (ADR-0617). */
  readonly payrollSignIns?: PayrollSignInDirectory;
  /** Roles permitted to manage tenant settings. */
  readonly adminRoles?: readonly string[];
  /** Optional subscription gate: denies a lapsed tenant (past_due → read-only). */
  readonly entitlementResolver?: EntitlementResolver;
  /** Optional Stripe Billing Portal route (POST /v1/meta/billing-portal). */
  readonly billingPortal?: BillingPortalWiring;
  /** Optional signature-authenticated webhook route handled ahead of the gateway. */
  readonly webhookRoute?: WebhookRoute;
  /** Optional data-residency edge guard: routes/denies by tenant home region before dispatch. */
  readonly regionGuard?: RegionGuardConfig;
  /** Extra after-write effects appended to the defaults (e.g. entity-event → job emission). */
  readonly additionalWriteEffects?: readonly WriteEffect[];
  /** Extra write guards appended to the defaults (e.g. e-invoicing's send rule, ADR-0530). */
  readonly additionalWriteGuards?: readonly WriteGuard[];
  /** Optional on-demand job invocation route (POST /v1/meta/jobs/invoke). */
  readonly jobInvoker?: JobInvoker;
  /** Roles permitted to call the job-invoke route; omit to leave it open to any tenant principal. */
  readonly jobInvokeRoles?: readonly string[];
  /** Per-action role overrides for the job-invoke route ({action → roles}). */
  readonly jobInvokeActionRoles?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Deployment-injected admin routes (e.g. marketplace pack install), registered ungated. */
  readonly extraRoutes?: readonly ExtraGatewayRoute[];
  /** Whether to believe a request's forwarded facts. Required — see `OperateHttpServerOptions`. */
  readonly edgeTrust: EdgeTrust;
  readonly defaultScheme?: ForwardedProto;
  readonly now?: () => Date;
  readonly idGenerator?: () => string;
  /** Optional live-request observer sink (e.g. the SLO request observer). */
  readonly onExecution?: (execution: PipelineExecution) => void;
  /**
   * The process's one pre-authentication bound — one instance, so a per-tenant gateway counts
   * against the same budget as the deployment's (the resource it protects is this process's auth
   * stage, not one tenant's).
   */
  readonly preAuthLimiter?: PreAuthLimiter;
  /**
   * Enforce the caller tenant's lifecycle state on every request (ADR-0334). Absent ⇒ no gate, which
   * is what every deployment had: `meta.tenants.status` was a column nothing on the request path
   * read, so a `pending_deletion` tenant went on accepting writes into data about to be destroyed.
   */
  readonly tenantStatusGate?: TenantStatusGateOptions;
  /**
   * Agent identities (ADR-0501): the directory that authenticates `cea_` tokens and answers what an
   * agent may do on its own. Absent ⇒ no agent token is accepted, and the autonomy rule — which is
   * applied either way — refuses any agent principal that reaches a handler.
   */
  readonly agents?: AgentDirectory;
  /**
   * A lapsed industry pack's contributed entities, whose writes this gateway refuses (ADR-0523). Set
   * only on a per-tenant gateway for a company whose pack was removed while it held those records.
   */
  readonly lapsedIndustryPack?: LapsedPackGateOptions;
  /**
   * The approval inbox (ADR-0502). Its routes are built **per gateway**, because approving a proposal
   * runs it through this gateway's own handlers and is checked against this gateway's own manifest.
   */
  readonly agentProposals?: AgentProposalWiring;
  /**
   * E-invoicing's routes (ADR-0530, ADR-0531), built per gateway for the bank routes' reason: they
   * read and send as the caller through *this* gateway's handlers. Absent when `--einvoicing` is off.
   */
  readonly einvoicing?: EinvoiceRoutesWiring;
  /**
   * Team chat (ADR-0566): channels, direct conversations, threads and record discussions under
   * `/v1/chat`. Built per gateway, because a record discussion's visibility is answered by running
   * the record's `read` through *this* gateway's handlers.
   */
  readonly teamChat?: TeamChatServerWiring;
  /**
   * The report builder (ADR-0578): saved, shared tabular reports under `/v1/report-builder`. Built per
   * gateway, because a run reads as the viewer through *this* gateway's list handlers and redaction.
   */
  readonly reportBuilder?: ReportBuilderServerWiring;
  /**
   * Searching across the records a person may read (ADR-0642): `GET /v1/search`, each entity searched
   * by its own list handler as the caller. Built per gateway, for the report builder's reason.
   */
  readonly recordSearch?: RecordSearchWiring;
  /**
   * Recruiting's careers link (ADR-0564): the workspace's slug and whether this deployment serves the
   * public careers page. The override and hire routes are built per gateway from the manifest alone.
   */
  readonly recruitingCareers?: RecruitingCareersWiring;
  /**
   * The per-request rate-limit decision maker. Absent ⇒ `buildOperateGateway` installs
   * `InMemoryRateLimitChecker` at 10,000/window, which is today's behaviour and persists nothing:
   * `meta.rate_limit_decisions` had a store and no caller, so no deployment has ever written a row.
   */
  readonly rateLimitChecker?: RateLimitChecker;
  /**
   * The gateway's replay guard. Absent ⇒ `buildOperateGateway` installs `InMemoryIdempotencyStore`,
   * which is today's behaviour and is **per process**: a retried `POST` landing on another replica,
   * or on this one after a restart, is not deduplicated — including on the tenant-deletion route,
   * the one route here that requires an idempotency key precisely because a retry mints a second
   * tombstone.
   */
  readonly idempotencyStore?: IdempotencyStore;
  /**
   * Seals the keyset cursors entity lists hand back (ADR-0346), and the mode the boot check is told.
   *
   * Grouped for `abac`'s reason: the sealer and the mode must agree, and they are silently wrong if
   * formed apart — a sealer with mode `absent` would seal cursors while the check refused the boot
   * for not sealing them, and a mode of `sealed` with no sealer would pass the check while serving
   * the disclosure it exists to prevent. `resolveCursorSealing` is the one producer of the pair.
   */
  readonly cursorSealing?: {
    readonly mode: CursorSealingMode;
    readonly sealer: CursorSealer | null;
  };
  /**
   * Where the two **reporting** surveys of this manifest go. Optional, and the absence is a
   * coherent state rather than a drop: a caller that only wants a gateway need not read them.
   *
   * It exists because `TenantGatewayCache` had no channel for a report. Its two callbacks,
   * `onInvalidManifest` and `onBuildRefused`, are both failure-only, which is why ADR-0340's
   * obligation check reaches an operator at all — it **throws**, and the throw is classified into
   * `GATEWAY_BUILD_REFUSAL_KINDS`. A finding that must not refuse had nowhere to be sent, so the
   * sensitive-field and cursor-disclosure surveys stayed at boot and answered for the boot pack
   * only. Both are reachable on every store now.
   *
   * Called **once per compiled manifest**, which is once at boot and once per tenant whose
   * activated manifest is built or rebuilt — not per request. The cache memoises on the manifest
   * hash, so a tenant's report is emitted when their design is activated rather than repeatedly.
   */
  readonly onSurvey?: (report: {
    readonly sensitive: SensitiveFieldSurvey;
    readonly cursorDisclosure: CursorDisclosureDecision;
    /** The compiled gateway's report surfaces, so the per-tenant report survey reads what was mounted (ADR-0472). */
    readonly reportSurfaces: readonly ReportSurface[];
  }) => void;
  /**
   * The deployment's ABAC policy layer, or absent for none — in which case a manifest declaring an
   * obligation is refused below (ADR-0340).
   *
   * One object rather than three options, because the three must agree and two of the pairings are
   * silently wrong if they can be formed separately. An `evaluator` without its `answerableKeys`
   * leaves this function unable to check that the manifest's obligations are ones the layer can
   * answer, which is the per-key gap ADR-0341 made the boot refusal ask about; and an evaluator
   * without an `attributeDirectory` refuses every obligation, since `dischargeAbac` treats an
   * unresolved attribute set as unanswerable. So `answerableKeys` is required beside the evaluator
   * and the directory is the one genuinely optional member — a policy over no attributes at all
   * (`present` on nothing) is expressible, if useless.
   *
   * `recordBearingKeys` joined them for the same reason: without it this function cannot tell a
   * policy that compares against the record from one that does not, so a manifest putting a record
   * policy on a `create` would compile and deny that grant at every request.
   *
   * `evaluateBatch` is the **second** genuinely optional member, beside the directory, and for the
   * opposite reason to the two required ones: absent, every obligation is still enforced through
   * one call per question, which is what every deployment did before it existed. It can only make
   * the asking cheaper, never the answer different — so there is nothing for its absence to break
   * and nothing to refuse at boot.
   */
  readonly abac?: {
    readonly evaluator: AbacEvaluator;
    /** The policy keys `evaluator` can answer. Checked against the manifest's obligations. */
    readonly answerableKeys: ReadonlySet<string>;
    /** Of those, the keys whose comparison references a field of the record. */
    readonly recordBearingKeys: ReadonlySet<string>;
    /** Answers a whole set of questions at once, for the per-record redaction pass (ADR-0344). */
    readonly evaluateBatch?: AbacBatchEvaluator;
    readonly attributeDirectory?: AbacAttributeDirectory;
  };
  /**
   * Re-consult a session's membership on every request, so revoking one takes effect in seconds
   * rather than at the next login.
   *
   * Supplied iff this deployment mints its own sessions (`--credential-login`), which is **mutually
   * exclusive with `--jwks-url`** — so every Bearer session reaching the check was minted here from
   * a membership this deployment read, which is what makes an absent row a revocation rather than a
   * foreign subject. Its own field and not a member of `abac` above, because the two arrive under
   * different declarations: a deployment with a login and no ABAC policy must still get the check,
   * and that is the shipped compose.
   */
  readonly sessionRevocation?: {
    readonly directory: AbacAttributeDirectory;
    readonly onRefused?: (tenantId: string, userId: string) => void;
  };
  /**
   * The per-person half the membership check cannot answer: `meta.users.status` and the session
   * generation (`session-standing.ts`). A separate field because it reads a different row, keyed on
   * the user alone, and it is composed outermost so a person who may not act is refused whatever
   * their membership says.
   */
  readonly sessionStanding?: SessionStandingCheckOptions;
  /**
   * Removes platform-authority roles from a bearer token this deployment's own key did not sign
   * (H-04). Absent under `--idp-platform-roles`, which is the hatch, and on a deployment with no
   * bearer path, where there is nothing to remove.
   */
  readonly foreignTokenScopes?: ForeignTokenScopePolicy;
  /**
   * The HMAC signing-key lookup, present exactly when this deployment declared `--hmac-key` and
   * holds a usable `REQUEST_SIGNING_SECRET`.
   *
   * Grouped with its tolerance rather than offered as two sibling options, which is ADR-0342's
   * rule: a tolerance with no lookup is a policy over a scheme this deployment does not serve, and
   * the pair is formed from one resolution so it cannot be stated half way. `toleranceSeconds` is
   * optional *within* the group because its absence has a correct answer
   * (`DEFAULT_REQUEST_SIGNATURE_TOLERANCE_SECONDS`) where the lookup's does not.
   */
  /**
   * The enrolled client-certificate registry, present exactly when this deployment declared
   * `--mtls-client` **and** `--trusted-edge-client-cert`.
   *
   * Grouped like `requestSigning` and for its reason: the lookup answers *which principal this
   * certificate is* and the specs are what lets the resolver answer one stage later, so a lookup
   * without the specs is a 401 for a credential that was just accepted. There is no tolerance
   * sibling here because there is nothing to time — the credential is the connection, not a
   * timestamped message.
   */
  readonly mtlsClients?: {
    readonly lookup: MtlsClientLookup;
    readonly clients: readonly MtlsClientSpec[];
  };
  readonly requestSigning?: {
    readonly lookup: HmacKeyLookup;
    /**
     * The specs behind that lookup, so the principal resolver can register who each key is.
     *
     * Both halves in one group rather than two options, because a lookup without the specs is the
     * defect a live run found: the signature verifies, `authPrincipalRef` is set, and
     * `resolve_principal` answers nothing — a 401 one stage after the credential was accepted.
     * Grouped, that state does not typecheck.
     */
    readonly keys: readonly HmacKeySpec[];
    readonly toleranceSeconds?: number;
  };
}

export interface BuiltOperateHttpServer {
  readonly httpServer: OperateHttpServer;
  readonly gateway: OperateServer;
}

/**
 * Composes a resolved manifest + an entity store + an API-key set into a ready
 * `OperateHttpServer`: builds the gateway (routes + handlers + redaction from
 * the manifest) wired to the auth resolver derived from the API keys.
 */
export function buildOperateHttpServer(
  options: BuildOperateHttpServerOptions,
): BuiltOperateHttpServer {
  // Before anything is compiled, and here rather than in `node.ts`, because this function is also
  // what compiles a *per-tenant* activated manifest — the same placement that gives a per-tenant
  // gateway the tenant-status gate (ADR-0334). A tenant whose own manifest declares an obligation
  // this deployment cannot discharge gets no gateway, which is the fail-closed answer: ADR-0314's
  // degradation to the JSONB fallback is right for a schema it cannot apply and wrong for an
  // authorization rule it cannot enforce, because serving the rule unenforced is the defect.
  const obligations = checkAbacObligations({
    manifest: options.manifest,
    answerableKeys: options.abac?.answerableKeys ?? new Set(),
    recordBearingKeys: options.abac?.recordBearingKeys ?? new Set(),
    // `absent` when the caller supplied nothing, which is the refusing value: a caller that forgot
    // to resolve the mode must not be read as having sealed the cursors.
    cursorSealing: options.cursorSealing?.mode ?? "absent",
  });
  if (obligations.refusal !== null) throw new AbacObligationsUnevaluable(obligations);

  /*
   * The two surveys that were boot-only, run here for the same reason the obligation check is here:
   * this function is what compiles a **tenant's own activated manifest**, so a check that lives in
   * `serve()` answers for the boot pack and for nothing a tenant ever authored (ADR-0314).
   *
   * The register prescribed `applyTenantManifestSchema` for the sensitive-field half, and that is
   * refuted by measurement: its only caller is built solely under `--store pg-columns`, while the
   * shipped compose is `--store pg`, so the check would have been dark on the deployment that
   * ships. `buildOperateHttpServer` is reached on every store.
   *
   * They **report and never refuse**, which is the one way they differ from the obligation check
   * above, and the asymmetry is the same one those surveys already draw at boot:
   *
   *   - a write-open/read-closed classified field is a *capability* answer — the field is withheld
   *     from readers and writable by whoever holds entity `update` — so a tenant whose manifest
   *     has one still gets a working gateway, and refusing it would take a tenant's whole
   *     deployment away over a declaration they can fix (ADR-0348's split: a property of the
   *     manifest alone belongs to validation, and activation validates);
   *   - a plaintext cursor is `CURSOR_DISCLOSURE_MAY_SERVE`-true on every verdict by construction.
   *
   * `onSurvey` is therefore a **non-failure** channel, which `TenantGatewayCache` did not have:
   * it carried `onInvalidManifest` and `onBuildRefused` and nothing else, both failure-only, so
   * ADR-0340's check only reaches an operator because it *throws*. A report had nowhere to go.
   */
  let pendingSurvey: {
    sensitive: SensitiveFieldSurvey;
    cursorDisclosure: CursorDisclosureDecision;
  } | null = null;
  if (options.onSurvey !== undefined) {
    // Computed only when something reads them, which is `--abac-policy`'s rule (ADR-0341: the
    // producer exists exactly when a consumer does). Not a micro-optimisation: `serve()` surveys
    // the boot manifest itself, before this function is reached, because
    // `--classified-write-mask`'s refusal has to fire before anything is mounted — so running
    // them here unconditionally would survey the boot pack twice and report it once.
    const sensitive = surveySensitiveFields({
      manifest: options.manifest,
      // `?? (() => undefined)` is the empty policy, not a skip: with no declaration every
      // sensitive field is unreadable by every role, which is exactly the state ADR-0339 measured
      // on 39 of 46 and is the finding worth reporting rather than a reason to report nothing.
      policyForEntity: options.policyForEntity ?? ((): undefined => undefined),
      roles: Object.keys(options.manifest.roles ?? {}),
      classifiedWriteMask: options.writeMaskMode === "classified",
    });
    const cursorDisclosure = decideCursorDisclosure({
      mode: options.cursorSealing?.mode ?? "absent",
      fields: surveySortableClassifiedFields(options.manifest),
    });
    // Emitted once the gateway is built, below: the report survey reads its compiled surfaces.
    pendingSurvey = { sensitive, cursorDisclosure };
  }

  // The hmac specs reach the wiring as well as the lookup, and the two halves are separate for a
  // stated reason: `requestSigning.lookup` answers *which key verifies this signature* and lives in
  // `request-signing.ts` beside the derivation, while the resolver answers *who that key is* and
  // belongs with every other principal. Passing only the first is the state a live run found —
  // signature verified, then 401 `principal_not_found` one stage later.
  const baseWiring = buildPrincipalWiring(options.apiKeys, {
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.requestSigning !== undefined ? { hmacKeys: options.requestSigning.keys } : {}),
    ...(options.mtlsClients !== undefined ? { mtlsClients: options.mtlsClients.clients } : {}),
  });
  // Agent tokens (ADR-0501) go in front of every other credential: a `cea_` value is only ever an
  // agent's, so it is answered by the directory and never reaches the api-key specs.
  const wiring =
    options.agents !== undefined ? withAgentCredentials(baseWiring, options.agents) : baseWiring;
  // Decorated here rather than inside `buildPrincipalWiring`: the directory needs a connection and
  // this is the seam that already takes deployment-supplied collaborators, so the api-key and JWT
  // paths both get attributes from one wrap instead of two.
  // Innermost: every decoration after this one reads the scopes, so a platform role an IdP asserted
  // must be gone before any of them looks.
  const scopesTrimmed =
    options.foreignTokenScopes !== undefined
      ? withForeignPlatformRolesDropped(wiring.principalResolver, options.foreignTokenScopes)
      : wiring.principalResolver;
  // ADR-0479: the revocation check runs **first** (innermost after the scope trim) and the
  // attribute decoration outside it, so a revoked principal is refused after one directory call and
  // is never handed attributes, and an active one costs two calls of which the second is a cache hit.
  const revocationChecked =
    options.sessionRevocation !== undefined
      ? withMembershipRevocationCheck(
          scopesTrimmed,
          options.sessionRevocation.directory,
          options.sessionRevocation.onRefused,
        )
      : scopesTrimmed;
  /*
   * The revocation check used to wrap **outside** the attribute decoration.
   *
   * **Both clauses of what this comment used to claim for that are false**, measured by running the
   * built modules and counting the directory calls (ADR-0398). It read *"so a refused principal is
   * refused before anything is attached to it — and the inner `attributesFor` it then never reaches
   * costs nothing"*. An outer wrapper's `resolve` calls the inner one **first**, so the attribute
   * decoration runs, `attributesFor` is called, the attributes are attached, and only then does the
   * revocation check look — and call `attributesFor` a second time. Shipped order: two calls, the
   * second a cache hit. Reversed: one. Nothing is "never reached"; it is reached first.
   *
   * Reversed in ADR-0479, which is the increment this paragraph asked for: the revocation check is
   * now inside, so a revoked principal costs one directory call and `withAbacAttributes`' refusal
   * pass-through arm is the live path for it. The ordering below is the shipped one.
   *
   * Two declarations and not one: the directory arrives under `--abac-policy` and the gate under
   * `--credential-login`, so a deployment can have either, both or neither. `sessionRevocation`
   * carries its own directory for that reason rather than reading `options.abac` — a deployment with
   * a login and no ABAC policy must still get the check, and that is the shipped compose.
   */
  const principalResolver =
    options.abac?.attributeDirectory !== undefined
      ? withAbacAttributes(revocationChecked, options.abac.attributeDirectory)
      : revocationChecked;
  const standingChecked =
    options.sessionStanding !== undefined
      ? withSessionStandingCheck(principalResolver, options.sessionStanding)
      : principalResolver;
  // What the region gate wrapped, filled below once it has run and read by the API description on
  // its first request (ADR-0462). Passed unconditionally rather than in a conditional spread, so the
  // forwarding cannot drop it: on a deployment with no gate it stays `null`, which is the claim the
  // document then makes.
  let residencyDeclaration: OpenApiResidencyDeclaration | null = null;
  // The tenant-status gate's counterpart (ADR-0471), filled from the set the gate returns.
  let tenantStatusDeclaration: OpenApiTenantStatusDeclaration | null = null;
  // The proposal routes read this gateway's facts at request time, through a cell filled once the
  // gateway exists: a route built from `options` alone would be shared by every gateway this function
  // builds, and must not dispatch into whichever one was built last.
  const agentFactsCell: { value: AgentProposalGatewayFacts | null } = { value: null };
  const agentProposalRoutes =
    options.agentProposals !== undefined
      ? buildAgentProposalRoutes(options.agentProposals, () => agentFactsCell.value)
      : [];
  // Bank statement import and matching (ADR-0504), on every gateway whose manifest declares the
  // entities and the payment's line reference. Read through a cell for the proposal routes' reason:
  // the routes dispatch as the caller into *this* gateway's handlers.
  const bankDispatcherCell: { value: OperationDispatcher | null } = { value: null };
  const bankStatementRoutes = bankLineMatchWired(options.manifest)
    ? buildBankStatementRoutes(
        {
          ...(options.now !== undefined ? { now: options.now } : {}),
          ...(options.settingsStore !== undefined ? { settings: options.settingsStore } : {}),
        },
        () => bankDispatcherCell.value,
      )
    : [];
  // Opening stock (ADR-0594), on every gateway whose manifest carries opening stock values; it
  // dispatches as the caller through the same cell.
  const inventoryOpeningRoutes = inventoryOpeningWired(options.manifest)
    ? buildInventoryOpeningRoutes(
        { ...(options.now !== undefined ? { now: options.now } : {}) },
        () => bankDispatcherCell.value,
      )
    : [];
  // Lead conversion and the pipeline forecast (ADR-0565), on every gateway whose manifest declares
  // the sales entities; they dispatch as the caller through the same cell.
  const crmRoutes = crmRoutesWired(options.manifest)
    ? buildCrmRoutes(
        {
          manifest: options.manifest,
          principalRoles: wiring.principalRoles,
          ...(options.now !== undefined ? { now: options.now } : {}),
        },
        () => bankDispatcherCell.value,
      )
    : [];
  // E-invoicing (ADR-0530, ADR-0531) ── begin
  const einvoiceRoutes =
    options.einvoicing !== undefined
      ? buildEinvoiceRoutes(options.einvoicing, () => bankDispatcherCell.value)
      : [];
  // E-invoicing ── end
  // Team chat (ADR-0566), reading this gateway's facts through the proposal routes' cell.
  const teamChatRoutes =
    options.teamChat !== undefined
      ? buildTeamChatRoutes({
          store: options.teamChat.store,
          gateway: () => agentFactsCell.value,
          ...(options.teamChat.notices !== undefined ? { notices: options.teamChat.notices } : {}),
          ...(options.teamChat.log !== undefined ? { log: options.teamChat.log } : {}),
          ...(options.now !== undefined ? { now: options.now } : {}),
        })
      : [];
  // The report builder (ADR-0578), reading this gateway's list handlers and redaction registry through
  // a cell filled once the gateway exists, for the proposal routes' reason.
  const reportFactsCell: { value: ReportBuilderGatewayFacts | null } = { value: null };
  const reportBuilderBuilt =
    options.reportBuilder !== undefined
      ? buildReportBuilder(
          {
            store: options.reportBuilder.store,
            manifest: options.manifest,
            principalRoles: wiring.principalRoles,
            ...(options.reportBuilder.pushdown !== undefined
              ? { pushdown: options.reportBuilder.pushdown }
              : {}),
            ...(options.now !== undefined ? { now: options.now } : {}),
          },
          () => reportFactsCell.value,
        )
      : null;
  // Scheduled runs of saved reports (ADR-0582), over this gateway's own report engine, so a tenant
  // serving its own activated manifest schedules and opens reports against that manifest.
  const reportBuilderRoutes =
    reportBuilderBuilt === null
      ? []
      : [
          ...reportBuilderBuilt.routes,
          ...(options.reportBuilder?.schedules !== undefined
            ? buildReportScheduleRoutes(options.reportBuilder.schedules, reportBuilderBuilt.runner)
            : []),
        ];
  // Record search (ADR-0642), reading this gateway's list handlers and redaction registry through a
  // cell filled once the gateway exists, for the proposal routes' reason.
  const recordSearchFactsCell: { value: RecordSearchGatewayFacts | null } = { value: null };
  const recordSearchRoutes =
    options.recordSearch !== undefined
      ? buildRecordSearchRoutes(options.recordSearch, () => recordSearchFactsCell.value)
      : [];
  // Recruiting (ADR-0564) ── begin: an override and a hire are several writes as the caller, so they
  // dispatch into this gateway's handlers through the same cell the bank routes read.
  const recruitingRoutes = recruitingWired(options.manifest)
    ? buildRecruitingRoutes(
        {
          ...(options.now !== undefined ? { now: options.now } : {}),
          ...(options.recruitingCareers !== undefined
            ? { careers: options.recruitingCareers }
            : {}),
        },
        () => bankDispatcherCell.value,
      )
    : [];
  // Recruiting ── end
  const extraRoutes =
    options.extraRoutes !== undefined ||
    agentProposalRoutes.length > 0 ||
    bankStatementRoutes.length > 0 ||
    inventoryOpeningRoutes.length > 0 ||
    crmRoutes.length > 0 ||
    einvoiceRoutes.length > 0 ||
    teamChatRoutes.length > 0 ||
    reportBuilderRoutes.length > 0 ||
    recordSearchRoutes.length > 0 ||
    recruitingRoutes.length > 0
      ? [
          ...(options.extraRoutes ?? []),
          ...agentProposalRoutes,
          ...bankStatementRoutes,
          ...inventoryOpeningRoutes,
          ...crmRoutes,
          ...einvoiceRoutes,
          ...teamChatRoutes,
          ...reportBuilderRoutes,
          ...recordSearchRoutes,
          ...recruitingRoutes,
        ]
      : undefined;
  const gateway = buildOperateGateway(options.manifest, {
    store: options.store,
    openApiResidency: () => residencyDeclaration,
    openApiTenantStatus: () => tenantStatusDeclaration,
    principalRoles: wiring.principalRoles,
    principalResolver: standingChecked,
    opaqueTokenLookup: wiring.opaqueTokenLookup,
    ...(options.mtlsClients !== undefined ? { mtlsClientLookup: options.mtlsClients.lookup } : {}),
    ...(options.requestSigning !== undefined
      ? {
          hmacKeyLookup: options.requestSigning.lookup,
          ...(options.requestSigning.toleranceSeconds !== undefined
            ? { requestSignatureToleranceSeconds: options.requestSigning.toleranceSeconds }
            : {}),
        }
      : {}),
    ...(options.jwt !== undefined
      ? {
          jwksProvider: options.jwt.jwksProvider,
          jwtIssuer: options.jwt.issuer,
          jwtAudience: options.jwt.audience,
          requiredJwtClaims: options.jwt.requiredClaims,
        }
      : {}),
    ...(options.allocator !== undefined ? { allocator: options.allocator } : {}),
    ...(options.openApiCoverage !== undefined ? { openApiCoverage: options.openApiCoverage } : {}),
    ...(options.settingsStore !== undefined ? { settingsStore: options.settingsStore } : {}),
    ...(options.userIdentity !== undefined ? { userIdentity: options.userIdentity } : {}),
    ...(options.payrollSignIns !== undefined ? { payrollSignIns: options.payrollSignIns } : {}),
    // `as readonly RoleName[]` and not `as never`: the widening from `readonly string[]` needs a
    // cast because `RoleName` is branded, and `as never` accepts *any* type at all — so it would
    // have validated nothing if this field's type ever changed, which is ADR-0362's
    // annotation-standing-in-for-a-check in the forwarding literal for precisely this field.
    ...(options.adminRoles !== undefined
      ? { adminRoles: options.adminRoles as readonly RoleName[] }
      : {}),
    ...(options.entitlementResolver !== undefined
      ? { entitlementResolver: options.entitlementResolver }
      : {}),
    ...(options.billingPortal !== undefined ? { billingPortal: options.billingPortal } : {}),
    ...(options.additionalWriteEffects !== undefined
      ? { additionalWriteEffects: options.additionalWriteEffects }
      : {}),
    ...(options.additionalWriteGuards !== undefined
      ? { additionalWriteGuards: options.additionalWriteGuards }
      : {}),
    ...(options.jobInvoker !== undefined ? { jobInvoker: options.jobInvoker } : {}),
    ...(options.jobInvokeRoles !== undefined
      ? { jobInvokeRoles: options.jobInvokeRoles as never }
      : {}),
    ...(options.jobInvokeActionRoles !== undefined
      ? { jobInvokeActionRoles: options.jobInvokeActionRoles }
      : {}),
    ...(extraRoutes !== undefined ? { extraRoutes } : {}),
    ...(options.rateLimitChecker !== undefined
      ? { rateLimitChecker: options.rateLimitChecker }
      : {}),
    ...(options.idempotencyStore !== undefined
      ? { idempotencyStore: options.idempotencyStore }
      : {}),
    // The gateway already reports a 5xx with the stage it ended at; this is the cause's stack,
    // keyed by the same request id, which a thrown handler otherwise left in no log.
    onInternalError: logGatewayInternalError,
    ...(options.policyForEntity !== undefined ? { policyForEntity: options.policyForEntity } : {}),
    ...(options.writeMaskMode !== undefined ? { writeMaskMode: options.writeMaskMode } : {}),
    ...(options.allowUncoveredSettlement !== undefined
      ? { allowUncoveredSettlement: options.allowUncoveredSettlement }
      : {}),
    ...(options.segregationOfDuties !== undefined
      ? { segregationOfDuties: options.segregationOfDuties }
      : {}),
    ...(options.entityAudit !== undefined ? { entityAudit: options.entityAudit } : {}),
    ...(options.subjectAccess !== undefined ? { subjectAccess: options.subjectAccess } : {}),
    ...(options.unusualEntries !== undefined ? { unusualEntries: options.unusualEntries } : {}),
    ...(options.recordImport !== undefined ? { recordImport: options.recordImport } : {}),
    ...(options.billExtraction !== undefined ? { billExtraction: options.billExtraction } : {}),
    // A supplier's e-invoice read into a proposed bill (ADR-0577), mounted with e-invoicing.
    ...(options.einvoicing?.received !== undefined
      ? {
          receivedEinvoices: {
            findReceived: options.einvoicing.received.store.find.bind(
              options.einvoicing.received.store,
            ),
          },
        }
      : {}),
    ...(options.files !== undefined ? { files: options.files } : {}),
    ...(options.abac !== undefined ? { abacEvaluator: options.abac.evaluator } : {}),
    ...(options.abac?.evaluateBatch !== undefined
      ? { abacBatchEvaluator: options.abac.evaluateBatch }
      : {}),
    ...(options.cursorSealing?.sealer != null
      ? { cursorSealer: options.cursorSealing.sealer }
      : {}),
    ...(options.now !== undefined ? { clock: { now: options.now } } : {}),
  });
  if (options.onSurvey !== undefined && pendingSurvey !== null) {
    options.onSurvey({ ...pendingSurvey, reportSurfaces: gateway.reportSurfaces });
  }
  // After every registration and before the first request. The gate goes on the registry rather than
  // on each `register` call because that is the only way it is *total*: `operationIds()` is the whole
  // surface — manifest CRUD, lifecycle transitions, associations, the meta routes and every injected
  // `extraRoutes` entry — and a decorator applied per call site covers the ones somebody remembered.
  // `GatewayRuntime` resolves a handler per request from this same registry, so replacing entries
  // after it was constructed takes effect.
  // The autonomy rule (ADR-0501), on every handler and **unconditionally**: it does nothing for a
  // principal that is not an agent, and with no directory it refuses every agent, so a gateway built
  // without the option cannot serve an agent unrestricted. Applied first, so it is the innermost
  // wrapper and the tenant-status and residency refusals are answered before it is asked.
  const agentOperations = agentOperationIndex(gateway.routeSpecs);
  applyAgentAutonomyGate(gateway.handlers, {
    index: agentOperations,
    policies: options.agents ?? null,
  });
  const agentFacts: AgentProposalGatewayFacts = {
    manifest: options.manifest,
    operations: agentOperations,
    dispatcher: buildOperationDispatcher({
      handlers: gateway.handlers,
      routeSpecs: gateway.routeSpecs,
      atomically: gateway.atomically,
    }),
    ...(options.policyForEntity !== undefined ? { policyForEntity: options.policyForEntity } : {}),
  };
  agentFactsCell.value = agentFacts;
  // A lapsed pack's read-only retention (ADR-0523), inside the status and residency gates so a
  // request they refuse is answered first, and outside nothing else that writes.
  if (options.lapsedIndustryPack !== undefined) {
    applyLapsedPackGate(gateway.handlers, gateway.routeSpecs, options.lapsedIndustryPack);
  }
  bankDispatcherCell.value = agentFacts.dispatcher;
  reportFactsCell.value = {
    dispatcher: agentFacts.dispatcher,
    redaction: gateway.redactionRegistry,
    recordQuery: gateway.recordQuery,
    // The store this gateway serves from, so a tenant's own manifest and its own schema are what a
    // database-computed report totals (ADR-0591).
    aggregator: entityAggregatorFor(options.store, options.manifest),
    // One read-only snapshot over the same store, so a run's statements read one moment (ADR-0620).
    readSnapshot: gateway.readSnapshot,
  };
  recordSearchFactsCell.value = {
    dispatcher: agentFacts.dispatcher,
    redaction: gateway.redactionRegistry,
    recordQuery: gateway.recordQuery,
  };
  if (options.tenantStatusGate !== undefined) {
    tenantStatusDeclaration = tenantStatusOpenApiDeclaration(
      applyTenantStatusGate(gateway.handlers, options.tenantStatusGate),
      options.tenantStatusGate.writeObligationOperationIds,
    );
  }
  // After the status gate, so it wraps outermost: a request the tenant's residency forbids is refused
  // before anything — including the status lookup — is asked about the tenant on this instance. The
  // pre-auth `checkResidency` below stays as advisory routing on the unverified hint; this is the
  // check on the tenant the auth stage verified.
  if (options.regionGuard !== undefined) {
    const gated = applyResidencyGate(gateway.handlers, {
      region: options.regionGuard.region,
      directory: options.regionGuard.directory,
    });
    residencyDeclaration = {
      gatedOperationIds: new Set(gated),
      tenantHintHeader: options.regionGuard.tenantHeader ?? DEFAULT_TENANT_HINT_HEADER,
    };
  }
  const httpServer = new OperateHttpServer({
    gateway,
    edgeTrust: options.edgeTrust,
    ...(options.webhookRoute !== undefined ? { webhookRoute: options.webhookRoute } : {}),
    ...(options.regionGuard !== undefined ? { regionGuard: options.regionGuard } : {}),
    ...(options.defaultScheme !== undefined ? { defaultScheme: options.defaultScheme } : {}),
    ...(options.idGenerator !== undefined ? { idGenerator: options.idGenerator } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.onExecution !== undefined ? { onExecution: options.onExecution } : {}),
    ...(options.preAuthLimiter !== undefined ? { preAuthLimiter: options.preAuthLimiter } : {}),
    agentFacts,
    ...(reportBuilderBuilt !== null ? { reportBuilderRunner: reportBuilderBuilt.runner } : {}),
  });
  return { httpServer, gateway };
}
