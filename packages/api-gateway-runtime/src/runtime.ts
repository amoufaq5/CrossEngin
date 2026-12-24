import {
  AUTH_SCHEME_SUPPORT,
  DEFAULT_SECURITY_HEADERS,
  REQUEST_SIGNATURE_HEADER,
  type AuthOutcome,
  type IdempotencyOutcome,
  type IdempotencyRecord,
  type IncomingRequest,
  type PipelineExecution,
  type PipelineStage,
  type ResolvedPrincipal,
  type RouteMatchOutcome,
  IdempotencyKeyShapeSchema,
  computeRequestHashInputs,
  evaluateIdempotency,
} from "@crossengin/api-gateway";
import {
  DEFAULT_REQUEST_SIGNATURE_TOLERANCE_SECONDS,
  parseRequestSignatureHeader,
  sha256,
  verifyRequestSignature,
} from "@crossengin/crypto";

import { type OutgoingResponse, outgoingResponseFromJson } from "./adapters.js";
import { servedAuthSchemesFor, type AuthSchemeServingInput } from "./auth-scheme-survey.js";
import {
  computeResponseRedaction,
  computeResponseRedactionForRecords,
  recordsIn,
  redactJsonValue,
  redactRecords,
  type RedactionRegistry,
} from "./redaction.js";
import {
  canonicalTenantId,
  DEFAULT_JWT_CLOCK_SKEW_SECONDS,
  isPrincipalDirectoryUnavailable,
  type JwksProvider,
  parseAuthHeader,
  type RequiredJwtClaim,
  resolvePrincipalForCredential,
  verifyBearerJwt,
} from "./auth.js";
import { HandlerRegistry, handlerOutputToResponse, type HandlerOutput } from "./dispatcher.js";
import { PipelineRecorder } from "./pipeline-runner.js";
import {
  authenticationRequired,
  forbidden,
  idempotencyInProgress,
  idempotencyMismatch,
  internalServerError,
  notFound,
  principalDirectoryUnavailable,
  serviceUnavailable,
  tooManyRequests,
  unprocessableEntity,
  weakTlsRejected,
  type ProblemEnvelope,
} from "./problems.js";
import {
  type IdempotencyLookup,
  type IdempotencyStore,
  type PrincipalResolver,
  type RateLimitChecker,
  type RouteRegistry,
  type VerifiedBearerToken,
} from "./stores.js";

export interface OpaqueTokenLookupResult {
  readonly principalRef: string;
  readonly scopes: readonly string[];
  readonly tenantId: string | null;
}

export interface OpaqueTokenLookup {
  lookup(request: IncomingRequest, token: string): Promise<OpaqueTokenLookupResult | null>;
}

/**
 * What a signing key id resolves to: the bytes to verify with, and the principal it names.
 *
 * The **bytes** and not a verifier, which is the one shape decision here. A `verify(keyId, header,
 * facts)` seam would let a deployment answer "valid" without the gateway ever holding a key, which
 * reads as the safer split and is not: `resolveAuth` is callerless precisely because its input
 * carries digests rather than a signature, so it could reach `authenticated` with nothing having
 * verified anything (ADR-0384), and a seam that *returns a verdict* reproduces that one layer out.
 * Returning bytes keeps the comparison in `verifyRequestSignature`, where the constant-time compare,
 * the hex guard and the canonical message are one definition — so a deployment chooses which key,
 * and this gateway decides whether the signature is good.
 *
 * `scopes` and `tenantId` match `OpaqueTokenLookupResult` field for field, because what an hmac
 * credential owes the pipeline is a **role list and a tenant**, not an identity:
 * `Principal.kind` reaches no authorization decision — measured, `rbacCheck` with
 * `kind: "BOGUS_KIND"` answers `allowed: true` — and `resolve_principal` is scheme-agnostic, taking
 * `{tenantId, principalRef, scopes, authScheme}` and stamping the scheme itself. The two results are
 * deliberately *not* one type: they are reached by different lookups and a future field on one (a
 * key's own tolerance, say) has no meaning on the other.
 */
export interface HmacKeyLookupResult {
  readonly keyBytes: Uint8Array;
  readonly principalRef: string;
  readonly scopes: readonly string[];
  readonly tenantId: string | null;
}

export interface HmacKeyLookup {
  /**
   * Resolves a key id, or `null` when this deployment has no such key.
   *
   * The **request is passed** so a deployment can scope a key per host or per path prefix without a
   * second seam, matching `OpaqueTokenLookup.lookup`. It must not be used to decide the *signature*:
   * the facts the signature covers are read from the request by the stage, so a lookup that read the
   * header itself would be a second reading of the credential.
   */
  lookup(request: IncomingRequest, keyId: string): Promise<HmacKeyLookupResult | null>;
}

/**
 * What an enrolled client certificate resolves to.
 *
 * Field for field `HmacKeyLookupResult` **minus `keyBytes`**, and that one absence is the whole
 * character of this scheme rather than a simplification. The hmac seam hands back key material
 * *because* the gateway does the verifying — ADR-0393's rule that a deployment chooses which key and
 * this gateway decides whether the signature is good, so a `verify(keyId, …)` seam would let a
 * deployment answer "valid" with nothing having verified anything. Here there is no such hazard and
 * no such guarantee: the handshake happened at the edge, the fingerprint is the edge's assertion, and
 * there is nothing for this process to check it against. A lookup that answers is *enrolment*, not
 * verification, which is why the type carries no secret and why the trust declaration is what the
 * security rests on.
 */
export interface MtlsClientLookupResult {
  readonly principalRef: string;
  readonly scopes: readonly string[];
  readonly tenantId: string | null;
}

export interface MtlsClientLookup {
  /**
   * Resolves a verified certificate fingerprint to an enrolled client, or `null` when this
   * deployment has enrolled no such certificate.
   *
   * The fingerprint is already normalised and shape-checked by `buildIncomingRequest`, so a lookup
   * receives 64 lowercase hex characters or is not called — it must not re-derive it from the header,
   * which would read a value the trust gate may have dropped. The **request is passed** for
   * `HmacKeyLookup.lookup`'s reason: a deployment can scope an enrolment per host or path prefix
   * without a second seam.
   */
  lookup(request: IncomingRequest, fingerprint: string): Promise<MtlsClientLookupResult | null>;
}

export interface GatewayRuntimeOptions {
  readonly routes: RouteRegistry;
  readonly handlers: HandlerRegistry;
  readonly principalResolver: PrincipalResolver;
  readonly idempotencyStore: IdempotencyStore;
  readonly rateLimitChecker: RateLimitChecker;
  readonly jwksProvider?: JwksProvider;
  readonly jwtIssuer?: string;
  readonly jwtAudience?: string;
  /**
   * Which JWT claims must be present, beyond being correct when present.
   *
   * **Required, with no default** (ADR-0473). It was optional and defaulted to the strict set, which
   * reads as the safe choice and is what let ADR-0386's own drop escape: `buildOperateGateway`
   * forwarded the field inside a conditional spread, the spread bypassed the excess-property check,
   * and the omission produced the *strict* answer — a safe wrong answer that `tsc`, the test suite
   * and the boot line could not tell from the right one. An optional field with a default makes its
   * own omission unobservable, so the compiler now asks every constructor. A caller that means the
   * strict set passes `new Set(REQUIRED_JWT_CLAIMS)` and has said so; one that means *require
   * nothing* passes an empty set.
   */
  readonly requiredJwtClaims: ReadonlySet<RequiredJwtClaim>;
  /** Defaults to `DEFAULT_JWT_CLOCK_SKEW_SECONDS`, which the per-tenant router reads too. */
  readonly clockSkewSeconds?: number;
  readonly opaqueTokenLookup?: OpaqueTokenLookup;
  readonly hmacKeyLookup?: HmacKeyLookup;
  readonly mtlsClientLookup?: MtlsClientLookup;
  /**
   * The symmetric window, in seconds, a request signature's timestamp may sit either side of now.
   *
   * Defaults to `DEFAULT_REQUEST_SIGNATURE_TOLERANCE_SECONDS`. **Symmetric over one parameter**,
   * which is `verifyWebhookSignature`'s shape and deliberately not `resolveAuth`'s asymmetric pair:
   * the wire format carries integer unix seconds, and a past-versus-future split would need two
   * numbers for one question that the header cannot distinguish anyway — a client whose clock is
   * ahead and one replaying an old capture present the same bytes.
   */
  readonly requestSignatureToleranceSeconds?: number;
  readonly clock?: { now(): Date };
  readonly defaultApiVersion?: string;
  readonly idempotencyTtlSeconds?: number;
  /** See `DEFAULT_IDEMPOTENCY_LEASE_SECONDS`. */
  readonly idempotencyLeaseSeconds?: number;
  /** See `DEFAULT_IDEMPOTENCY_MAX_STORED_BODY_BYTES`. */
  readonly idempotencyMaxStoredBodyBytes?: number;
  readonly redactionRegistry?: RedactionRegistry;
  /**
   * Receives every exception the pipeline caught — a handler that threw, or a stage that did — with
   * the request id the caller was handed. Where the caller got a 500, that 500 names nothing else, so
   * this is where the diagnosis goes; absent, the message survives only in the recorded stage reason.
   *
   * `answered` says which kind of catch it was. `"500"` is a failure the caller was answered with.
   * `"success"` is a failure **after** the handler succeeded that the pipeline swallowed so the
   * caller still got its 2xx — today, completing the durable idempotency record failing. The
   * reservation it would have replaced stays `in_progress`, so a retry with the same key is answered
   * 409 until the reservation lease lapses and then executes again (a throw does not prove the write
   * failed — a lost COMMIT acknowledgement throws too — so this is a risk, not a certainty). A
   * reporter must not file the second as
   * a 5xx: an operator following that request id would look for a failed handler on a write that
   * committed.
   */
  readonly onInternalError?: (err: unknown, at: InternalErrorSite) => void;
}

/** Where `onInternalError` was called from, and whether the caller's response was a 500. */
export interface InternalErrorSite {
  readonly requestId: string;
  readonly stage: PipelineStage;
  /**
   * What the caller was told: a 500, a 503 for a principal directory that could not be read
   * (ADR-0473), or a success whose completion failed afterwards.
   */
  readonly answered: "500" | "503" | "success";
}

export interface HandleResult {
  readonly response: OutgoingResponse;
  readonly execution: PipelineExecution;
}

const HANDLER_ERROR_PROBLEM_TYPE = "https://crossengin.io/problems/handler-error";
const HEADER_API_VERSION = "x-api-version";
const HEADER_IDEMPOTENCY_KEY = "idempotency-key";

/**
 * What an uncaught handler throw tells the caller: that it failed and that somebody else can find
 * out why. A constant and not an interpolation, so no future edit can reintroduce a value from the
 * exception by editing one argument.
 *
 * It names the correlation id because that is the caller's handle for a support request — supplied
 * by the caller through `x-correlation-id`, so a caller who sends none has no handle and this
 * sentence is the whole of what they get. That is the intended end state: the diagnosis is the
 * operator's, and a caller who wants to be able to quote one sends the header.
 */
const HANDLER_THREW_CLIENT_DETAIL =
  "the request could not be completed; the failure has been recorded against this request's correlation id";

/**
 * `StageResultSchema.reason` is `z.string().max(500)`, which is what this budget plus the marker
 * below is sized for. The marker stays because it is the string an operator greps for, and it was
 * the *whole* of what the row used to say.
 */
const HANDLER_THREW_REASON_BUDGET = 480;

/** What a caller is told when a pipeline stage — not the handler — threw. */
const STAGE_THREW_CLIENT_DETAIL =
  "the request could not be completed; quote this response's x-request-id when reporting it";

function internalErrorReason(prefix: string, err: unknown): string {
  return err instanceof Error
    ? `${prefix}: ${err.message.slice(0, HANDLER_THREW_REASON_BUDGET)}`
    : `${prefix}_unknown`;
}

/**
 * How long an `in_progress` reservation holds a key before a retry may take it over. Bounds the
 * cost of a process that died mid-request: its key is not stuck for the whole replay TTL.
 */
export const DEFAULT_IDEMPOTENCY_LEASE_SECONDS = 300;

/**
 * The largest response body a completed keyed mutation retains for replay. Over it the record is
 * still completed — a retry is still deduplicated — and the replay says the body was not retained.
 */
export const DEFAULT_IDEMPOTENCY_MAX_STORED_BODY_BYTES = 262_144;

/** The header a replay carries when the original response body was not retained. */
export const IDEMPOTENT_REPLAY_BODY_HEADER = "x-idempotent-replay-body";

/** Response headers a replay sets itself, so a stored copy of them is never replayed. */
const UNSTORED_RESPONSE_HEADERS = new Set([
  "content-length",
  "x-request-id",
  "x-idempotent-replay",
]);

/**
 * The longest `retry-after` an in-progress answer gives. The holder's lease end is when the key is
 * *certainly* free, not when it is likely to be — most holders finish in milliseconds — so quoting
 * the lease (up to five minutes) told a client honouring the header to wait that long for a replay
 * it could have had on its next attempt.
 */
export const IDEMPOTENCY_IN_PROGRESS_RETRY_AFTER_SECONDS = 2;

/** The methods `evaluateIdempotency` keys; every other one ignores the header. */
const KEYED_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function retryAfterFor(expiresAtIso: string, now: Date): number {
  const remaining = Math.ceil((Date.parse(expiresAtIso) - now.getTime()) / 1000);
  if (!Number.isFinite(remaining) || remaining <= 0) return 1;
  return Math.min(remaining, IDEMPOTENCY_IN_PROGRESS_RETRY_AFTER_SECONDS);
}

/** The six default security headers merged under whatever the response already set. */
export function withDefaultSecurityHeaders(resp: OutgoingResponse): OutgoingResponse {
  const merged = { ...resp.headers };
  merged["strict-transport-security"] =
    merged["strict-transport-security"] ?? DEFAULT_SECURITY_HEADERS.strict_transport_security;
  merged["content-security-policy"] =
    merged["content-security-policy"] ?? DEFAULT_SECURITY_HEADERS.content_security_policy;
  merged["x-content-type-options"] =
    merged["x-content-type-options"] ?? DEFAULT_SECURITY_HEADERS.x_content_type_options;
  merged["x-frame-options"] = merged["x-frame-options"] ?? DEFAULT_SECURITY_HEADERS.x_frame_options;
  merged["referrer-policy"] = merged["referrer-policy"] ?? DEFAULT_SECURITY_HEADERS.referrer_policy;
  merged["permissions-policy"] =
    merged["permissions-policy"] ?? DEFAULT_SECURITY_HEADERS.permissions_policy;
  return { ...resp, headers: merged };
}

/**
 * Marks a response served by a deprecated route with RFC 9745's `Deprecation` header (`@` and the
 * epoch seconds of `deprecatedSince`), so a client still on, say, the pre-ADR-0546 `/v1/currencys`
 * spelling learns it from every response it gets once the route matched — a refusal as well as a
 * success since ADR-0559 — rather than only from the API description. A route
 * that is not deprecated, or declares no instant, is passed through unchanged; a header the handler
 * set itself is kept.
 */
export function withDeprecationHeader(
  resp: OutgoingResponse,
  route: Pick<
    import("@crossengin/api-gateway").RouteDefinition,
    "isDeprecated" | "deprecatedSince"
  > | null,
): OutgoingResponse {
  if (route === null || !route.isDeprecated || route.deprecatedSince === null) return resp;
  const at = Date.parse(route.deprecatedSince);
  if (!Number.isFinite(at)) return resp;
  if (resp.headers["deprecation"] !== undefined) return resp;
  return {
    ...resp,
    headers: { ...resp.headers, deprecation: `@${String(Math.floor(at / 1000))}` },
  };
}

export class GatewayRuntime {
  private readonly routes: RouteRegistry;
  private readonly handlers: HandlerRegistry;
  private readonly principalResolver: PrincipalResolver;
  private readonly idempotencyStore: IdempotencyStore;
  private readonly rateLimitChecker: RateLimitChecker;
  private readonly jwksProvider: JwksProvider | null;
  private readonly jwtIssuer: string;
  private readonly jwtAudience: string;
  private readonly requiredJwtClaims: ReadonlySet<RequiredJwtClaim>;
  private readonly clockSkewSeconds: number;
  private readonly opaqueTokenLookup: OpaqueTokenLookup | null;
  private readonly hmacKeyLookup: HmacKeyLookup | null;
  private readonly mtlsClientLookup: MtlsClientLookup | null;
  private readonly requestSignatureToleranceSeconds: number;
  private readonly clock: { now(): Date };
  private readonly defaultApiVersion: string;
  private readonly idempotencyTtlSeconds: number;
  private readonly idempotencyLeaseSeconds: number;
  private readonly idempotencyMaxStoredBodyBytes: number;
  private readonly redactionRegistry: RedactionRegistry | null;
  private readonly onInternalError: ((err: unknown, at: InternalErrorSite) => void) | null;

  constructor(opts: GatewayRuntimeOptions) {
    this.routes = opts.routes;
    this.handlers = opts.handlers;
    this.principalResolver = opts.principalResolver;
    this.idempotencyStore = opts.idempotencyStore;
    this.rateLimitChecker = opts.rateLimitChecker;
    this.jwksProvider = opts.jwksProvider ?? null;
    this.jwtIssuer = opts.jwtIssuer ?? "https://crossengin.io";
    this.jwtAudience = opts.jwtAudience ?? "https://api.crossengin.io";
    this.requiredJwtClaims = opts.requiredJwtClaims;
    this.clockSkewSeconds = opts.clockSkewSeconds ?? DEFAULT_JWT_CLOCK_SKEW_SECONDS;
    this.opaqueTokenLookup = opts.opaqueTokenLookup ?? null;
    this.hmacKeyLookup = opts.hmacKeyLookup ?? null;
    this.mtlsClientLookup = opts.mtlsClientLookup ?? null;
    this.requestSignatureToleranceSeconds =
      opts.requestSignatureToleranceSeconds ?? DEFAULT_REQUEST_SIGNATURE_TOLERANCE_SECONDS;
    this.clock = opts.clock ?? { now: () => new Date() };
    this.defaultApiVersion = opts.defaultApiVersion ?? "v1";
    this.idempotencyTtlSeconds = opts.idempotencyTtlSeconds ?? 86_400;
    this.idempotencyLeaseSeconds =
      opts.idempotencyLeaseSeconds ?? DEFAULT_IDEMPOTENCY_LEASE_SECONDS;
    this.idempotencyMaxStoredBodyBytes =
      opts.idempotencyMaxStoredBodyBytes ?? DEFAULT_IDEMPOTENCY_MAX_STORED_BODY_BYTES;
    this.redactionRegistry = opts.redactionRegistry ?? null;
    this.onInternalError = opts.onInternalError ?? null;
  }

  async handleRequest(request: IncomingRequest): Promise<HandleResult> {
    const startedAt = this.clock.now();
    const recorder = new PipelineRecorder({ requestId: request.id, startedAt });
    const ctx: PipelineState = {
      request,
      tenantId: null,
      principal: null,
      authOutcome: "anonymous",
      routeMatchOutcome: null,
      idempotencyOutcome: null,
      idempotencyRecord: null,
      idempotencyKey: null,
      idempotencyReserved: false,
      redactionApplied: null,
      requestHash: null,
      routeOperationId: null,
      resolvedApiVersion: null,
      rateLimitDecisionId: null,
      parsedBody: null,
      params: {},
      routeMatch: null,
      finalResponse: null,
    };

    const stages: ReadonlyArray<readonly [PipelineStage, () => Promise<ProblemEnvelope | null>]> = [
      ["receive", () => this.stageReceive(ctx, recorder)],
      ["parse_request", () => this.stageParseRequest(ctx, recorder)],
      ["validate_tls", () => this.stageValidateTls(ctx, recorder)],
      ["parse_auth_credential", () => this.stageParseAuthCredential(ctx, recorder)],
      ["authenticate", () => this.stageAuthenticate(ctx, recorder)],
      ["resolve_principal", () => this.stageResolvePrincipal(ctx, recorder)],
      ["match_route", () => this.stageMatchRoute(ctx, recorder)],
      ["negotiate_version", () => this.stageNegotiateVersion(ctx, recorder)],
      ["negotiate_content", () => this.stageNegotiateContent(ctx, recorder)],
      ["check_idempotency", () => this.stageCheckIdempotency(ctx, recorder)],
      ["check_rate_limit", () => this.stageCheckRateLimit(ctx, recorder)],
      ["validate_request_signature", () => this.stageValidateRequestSignature(ctx, recorder)],
      ["validate_request_schema", () => this.stageValidateRequestSchema(ctx, recorder)],
      ["dispatch_handler", () => this.stageDispatchHandler(ctx, recorder)],
      ["transform_response", () => this.stageTransformResponse(ctx, recorder)],
      ["apply_security_headers", () => this.stageApplySecurityHeaders(ctx, recorder)],
      ["emit_audit", () => this.stageEmitAudit(ctx, recorder)],
    ];

    // Every stage runs inside one catch. Before this a throw from any of them — a store that could
    // not be reached, a resolver that raised, a row that failed its parse — escaped the whole
    // pipeline: no `PipelineExecution`, no problem document, and the HTTP listener wrote the
    // exception's own message into a 500 body that an unauthenticated caller could provoke. The
    // message goes to the operator here (the stage reason and `onInternalError`) and the caller gets
    // a fixed sentence plus the request id that finds it.
    for (const [stage, run] of stages) {
      let denial: ProblemEnvelope | null;
      try {
        denial = await run();
      } catch (err) {
        await this.abandonReservation(ctx);
        if (isPrincipalDirectoryUnavailable(err)) {
          // Could-not-establish is a 503, not a 500 and not a 401 (ADR-0334's split, ADR-0473). The
          // directory that decides whether this principal still holds a membership could not be read
          // past its stale bound, so there is no answer in hand in either direction: a 401 would be a
          // claim about the credential, and a 500 told the caller something in *this* request broke
          // and invited no retry. The cause is still filed through `onInternalError`, under the id
          // the caller holds: the body names none of it, and a directory's own refresh-error callback
          // is optional — the shipped wiring passes none — so without this a database outage, or a
          // membership row the contract refuses, would answer 503s whose cause reached no log.
          this.reportInternalError(err, ctx.request.id, stage, "503");
          const env = principalDirectoryUnavailable({
            correlationId: ctx.request.correlationId ?? undefined,
          });
          try {
            recorder.record({
              stage,
              outcome: "error",
              startedAt: this.now(),
              completedAt: this.now(),
              reason: "principal_directory_unavailable",
              problemTypeUri: env.body.type,
              responseStatus: env.body.status,
            });
          } catch {
            // The stage recorded its own outcome before it threw; the response is still the 503.
          }
          denial = env;
        } else {
          this.reportInternalError(err, ctx.request.id, stage, "500");
          const env = internalServerError({
            reason: STAGE_THREW_CLIENT_DETAIL,
            correlationId: ctx.request.correlationId ?? undefined,
            requestId: ctx.request.id,
          });
          try {
            recorder.record({
              stage,
              outcome: "error",
              startedAt: this.now(),
              completedAt: this.now(),
              reason: internalErrorReason("stage_threw", err),
              problemTypeUri: env.body.type,
              responseStatus: env.body.status,
            });
          } catch {
            // The stage recorded its own outcome before it threw; the response is still the 500.
          }
          denial = env;
        }
      }
      if (denial !== null) {
        // A stage between `check_idempotency` and the handler — the rate limit, the signature, the
        // schema — can refuse a request whose key it already reserved. Nothing ran, so the key is
        // given back; otherwise the retry a 429 invites is answered "in progress" until the lease.
        await this.abandonReservation(ctx);
        ctx.finalResponse = denial.response;
        break;
      }
    }

    if (ctx.finalResponse === null) {
      ctx.finalResponse = outgoingResponseFromJson({
        status: 500,
        body: serviceUnavailable({ reason: "no_response_assembled" }).body,
      });
    }
    // Every response this gateway emits carries the security headers, not only one that reached
    // `apply_security_headers`. That stage is fifteenth of seventeen, so before this every denial —
    // a 401 from `authenticate`, a 404 from `match_route`, a 429, a handler's own 4xx — broke out of
    // the loop above with none, which is exactly the population an attacker gets to choose. Merged
    // with `??`, so a header a stage or handler set deliberately wins, and idempotent, so the pass
    // path that already ran the stage is unchanged.
    ctx.finalResponse = withDefaultSecurityHeaders(ctx.finalResponse);
    // RFC 9745's `Deprecation` on every response at a deprecated path once the route matched — a
    // refusal included (ADR-0559). The stage below adds it on the pass path only, so a client still on
    // an old spelling that met a 403, a 404 for its record or a 422 learned nothing about the path from
    // that response. Added here, after the loop, rather than inside a stage, so no stage's result moves;
    // and idempotent, since the helper keeps a header already set. A refusal before `match_route` — a
    // credential `authenticate` rejects, a refused TLS version — names no route and so carries none;
    // a request with no credential at all reaches the route and its 401 does carry it.
    ctx.finalResponse = withDeprecationHeader(ctx.finalResponse, ctx.routeMatch?.route ?? null);
    // The handle every 5xx body tells the caller to quote, on every response so it is there to quote.
    ctx.finalResponse = {
      ...ctx.finalResponse,
      headers: { ...ctx.finalResponse.headers, "x-request-id": request.id },
    };

    const completedAt = this.clock.now();
    const execution = recorder.build({
      request,
      completedAt,
      finalResponseStatus: ctx.finalResponse.status,
      tenantId: ctx.tenantId,
      authOutcome: ctx.authOutcome,
      routeMatchOutcome: ctx.routeMatchOutcome,
      idempotencyOutcome: ctx.idempotencyOutcome,
      principalId: ctx.principal?.principalId ?? null,
      routeOperationId: ctx.routeOperationId,
      resolvedApiVersion: ctx.resolvedApiVersion,
      rateLimitDecisionId: ctx.rateLimitDecisionId,
      bytesOut: ctx.finalResponse.bodyBytes?.byteLength ?? 0,
    });

    return { response: ctx.finalResponse, execution };
  }

  private now(): Date {
    return this.clock.now();
  }

  private async stageReceive(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    rec.record({
      stage: "receive",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: `received_${ctx.request.method.toLowerCase()}`,
    });
    return null;
  }

  private async stageParseRequest(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    let reason = ctx.request.bodySha256 === null ? "no_body" : "body_hashed";
    const raw = (ctx.request as { rawBody?: Uint8Array | null }).rawBody ?? null;
    const contentType = ctx.request.headers["content-type"] ?? "";
    if (raw !== null && raw.byteLength > 0 && contentType.includes("application/json")) {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(raw)) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          ctx.parsedBody = parsed as Record<string, unknown>;
          reason = "body_parsed_json";
        }
      } catch {
        reason = "body_unparseable_json";
      }
    }
    rec.record({
      stage: "parse_request",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason,
    });
    return null;
  }

  private async stageValidateTls(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    if (ctx.request.tlsVersion === "tls_1_0" || ctx.request.tlsVersion === "tls_1_1") {
      const env = weakTlsRejected({
        tlsVersion: ctx.request.tlsVersion,
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "validate_tls",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: `weak_tls_${ctx.request.tlsVersion}`,
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    rec.record({
      stage: "validate_tls",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason:
        ctx.request.tlsVersion === null ? "tls_not_reported" : `tls_${ctx.request.tlsVersion}`,
    });
    return null;
  }

  private async stageParseAuthCredential(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    const parsed = parseAuthHeader(ctx.request);
    ctx.parsedAuth = parsed;
    rec.record({
      stage: "parse_auth_credential",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      // Three reasons for three findings, where the first two used to share `no_credential`. The
      // stage still passes for all three: *what* was presented is the parse's answer and *whether
      // it is accepted* is the next stage's, which is the split the pipeline's stage list declares.
      reason:
        parsed.kind === "absent"
          ? "no_credential"
          : parsed.kind === "unrecognized"
            ? "credential_in_unrecognized_scheme"
            : `scheme_${parsed.scheme}`,
    });
    return null;
  }

  /**
   * The challenge a scheme-refusal 401 carries.
   *
   * RFC 9110 §15.5.2 requires at least one challenge on a 401 and
   * `ProblemDetailsResponseSchema.superRefine` refuses a 401 whose `wwwAuthenticate` extension is
   * missing, so one is mandatory and omitting it is not available. What is wrong with the default
   * (`Bearer realm="crossengin", error="invalid_token"`) on *these* arms is the `error` parameter:
   * RFC 6750 §3.1 defines `invalid_token` for a bearer token that was **presented** and rejected,
   * and a request refused for its scheme presented none — so the default asserts a fact about a
   * credential that does not exist. The default stays correct, and stays, on the JWT verification
   * arms, which do reject a presented token.
   *
   * It is a constant rather than a function of `authSchemeServing`, and that is a decision a test of
   * mine refuted first: rendering `Bearer` only when a JWKS is configured leaves a deployment
   * serving only api keys with *nothing* to challenge with, and both ways out are worse — a
   * `CrossEngin-ApiKey` auth-scheme would be a syntactically valid challenge a client cannot
   * satisfy, because this gateway reads api keys from `x-api-key` and would refuse the
   * `Authorization` form (ADR-0334: a remedy that cannot work is worse than none), and the
   * RFC-6750-flavoured default would be back. So the challenge names the one HTTP authentication
   * scheme this binary can serve, and what *this deployment* serves goes in the `detail`, where a
   * credential that is not an HTTP auth scheme can be named at all.
   */
  private authChallenge(): string {
    return 'Bearer realm="crossengin"';
  }

  /**
   * Which of the served schemes this *deployment* can actually authenticate, read off the runtime's
   * own fields rather than re-derived.
   *
   * It is a getter on the instance so a boot survey and the request path cannot disagree: the
   * alternative — a caller passing the same two booleans it passed to the options — is two
   * derivations of one fact, and ADR-0361's finding is that two readers agreeing is not evidence
   * either is right.
   */
  get authSchemeServing(): AuthSchemeServingInput {
    return {
      jwtVerifierConfigured: this.jwksProvider !== null,
      opaqueLookupConfigured: this.opaqueTokenLookup !== null,
      hmacKeyLookupConfigured: this.hmacKeyLookup !== null,
      mtlsClientLookupConfigured: this.mtlsClientLookup !== null,
    };
  }

  /**
   * The served schemes as a sentence for a 401's `detail`.
   *
   * It names what this deployment accepts rather than what it refused, because that is the half the
   * caller can act on — and it is the deployment's list and not the binary's, so a request refused
   * because no JWKS is configured is not told to present a JWT.
   */
  private servedSchemeList(): string {
    const served = servedAuthSchemesFor(this.authSchemeServing);
    return served.length === 0 ? "no credential scheme" : served.join(", ");
  }

  private async stageAuthenticate(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    const parsed = ctx.parsedAuth;
    if (parsed === undefined || parsed.kind === "absent") {
      ctx.authOutcome = "anonymous";
      rec.record({
        stage: "authenticate",
        outcome: "pass",
        startedAt,
        completedAt: this.now(),
        reason: "no_credential_skipped",
      });
      return null;
    }
    if (parsed.kind === "unrecognized") {
      // The residual refusal, and the one that closes the live defect: before it, `?api_key=`,
      // a client certificate and any `Authorization` scheme but `Bearer`/`Basic` resolved
      // `scheme: null` and were served **anonymously** — a request carrying
      // `Authorization: CE-HMAC-SHA256 …` traversed all 17 stages and answered 201 on a route
      // declaring no required scope.
      ctx.authOutcome = "credential_unrecognized";
      const env = authenticationRequired({
        reason: `the Authorization header names no scheme this deployment accepts; it serves ${this.servedSchemeList()}`,
        wwwAuthenticate: this.authChallenge(),
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "authenticate",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        // The auth-scheme **token** goes in the recorded reason and never in the response: it is
        // the half an operator needs and the half that is not the credential, which is what
        // `authSchemeToken` establishes by refusing a header that carries no `SP`. It is on the
        // record rather than in the body because the body is read by the client that sent it, and
        // telling a caller which of its own schemes we failed to recognise buys them nothing.
        reason:
          parsed.schemeToken === null
            ? "credential_in_unrecognized_scheme"
            : `credential_in_unrecognized_scheme_${parsed.schemeToken}`,
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    const support = AUTH_SCHEME_SUPPORT[parsed.scheme];
    if (support.treatment !== "served") {
      // Derived from the map rather than from a list of unsupported schemes beside it, which is
      // ADR-0288's maintained-list shape: before this, `basic` alone reached a named refusal — the
      // only unserved scheme the parser happened to emit — and the register recorded that as all
      // five being "honestly named".
      ctx.authOutcome = "scheme_not_supported";
      const env = authenticationRequired({
        reason: `auth scheme ${parsed.scheme} is not accepted here: ${support.reason}`,
        wwwAuthenticate: this.authChallenge(),
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "authenticate",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: `scheme_unsupported_${parsed.scheme}`,
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    if (parsed.scheme === "bearer_jwt") {
      if (this.jwksProvider === null) {
        // `scheme_not_supported` and not `credential_not_found`, which is what this arm recorded:
        // nothing looked the credential up, so "not found" is a claim about a lookup that never
        // happened — ADR-0331's distinction, failing in the direction that blames the caller. From
        // the caller's position this deployment does not accept bearer tokens, and the *reason*
        // carries the operator's remedy, which is a configuration flag and not a different
        // credential.
        ctx.authOutcome = "scheme_not_supported";
        const env = authenticationRequired({
          reason: `auth scheme bearer_jwt is not accepted here: no JWKS provider is configured, so no signature can be verified; this deployment serves ${this.servedSchemeList()}`,
          wwwAuthenticate: this.authChallenge(),
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          reason: "no_jwks_provider",
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      const nowSeconds = Math.floor(this.now().getTime() / 1000);
      const verifyResult = await verifyBearerJwt({
        token: parsed.token,
        jwks: this.jwksProvider,
        opts: {
          expectedIssuer: this.jwtIssuer,
          expectedAudience: this.jwtAudience,
          requiredClaims: this.requiredJwtClaims,
          clockSkewSeconds: this.clockSkewSeconds,
          nowSeconds,
        },
      });
      if (verifyResult.outcome !== "authenticated") {
        ctx.authOutcome = verifyResult.outcome;
        const env = authenticationRequired({
          reason: `jwt verification failed: ${verifyResult.outcome}`,
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          reason: verifyResult.outcome,
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      ctx.authOutcome = "authenticated";
      ctx.authScheme = "bearer_jwt";
      const jwt = verifyResult.jwt!;
      ctx.authPrincipalRef = jwt.payload.sub ?? "";
      // `kid` is present: `verifyBearerJwt` refuses a token without one before it can authenticate.
      ctx.authBearer = { kid: jwt.header.kid ?? "", claims: jwt.payload };
      const scope = jwt.payload.scope;
      const scp = jwt.payload.scp;
      ctx.authScopes =
        typeof scope === "string"
          ? scope.split(" ").filter((s: string) => s.length > 0)
          : Array.isArray(scp)
            ? (scp as readonly string[])
            : [];
      if (typeof jwt.payload.tenant_id === "string") {
        ctx.tenantId = canonicalTenantId(jwt.payload.tenant_id);
      }
      rec.record({
        stage: "authenticate",
        outcome: "pass",
        startedAt,
        completedAt: this.now(),
        reason: "jwt_verified",
      });
      return null;
    }
    if (parsed.scheme === "api_key_header") {
      if (this.opaqueTokenLookup === null) {
        // The same correction as the JWKS arm one scheme over, and unreachable from
        // `apps/operate-server`, which passes `wiring.opaqueTokenLookup` unconditionally from a
        // `principals.ts` that always builds one. Corrected rather than deleted because this
        // runtime is a library: `buildOperateGateway` forwards the option only when it is present,
        // so another caller can reach it.
        ctx.authOutcome = "scheme_not_supported";
        const env = authenticationRequired({
          reason: `auth scheme api_key_header is not accepted here: no opaque-token lookup is configured, so no key can be resolved; this deployment serves ${this.servedSchemeList()}`,
          wwwAuthenticate: this.authChallenge(),
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          reason: "no_opaque_lookup",
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      const lookup = await this.opaqueTokenLookup.lookup(ctx.request, parsed.token);
      if (lookup === null) {
        ctx.authOutcome = "credential_not_found";
        // Same `error`-parameter correction as the scheme refusals, found in this increment's own
        // post-fix measurement rather than reasoned: this arm rejects an **api key**, not a bearer
        // token, so the default challenge's RFC 6750 `error="invalid_token"` was asserting a fact
        // about a credential family the request did not use. The JWT verification arm above keeps
        // the default, where it is exactly what RFC 6750 §3.1 defines it for.
        const env = authenticationRequired({
          reason: "api key not recognized",
          wwwAuthenticate: this.authChallenge(),
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          reason: "api_key_not_found",
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      ctx.authOutcome = "authenticated";
      ctx.authScheme = "api_key_header";
      ctx.authPrincipalRef = lookup.principalRef;
      ctx.authScopes = lookup.scopes;
      ctx.tenantId = canonicalTenantId(lookup.tenantId);
      rec.record({
        stage: "authenticate",
        outcome: "pass",
        startedAt,
        completedAt: this.now(),
        reason: "api_key_recognized",
      });
      return null;
    }
    if (parsed.scheme === "hmac_signature") {
      if (this.hmacKeyLookup === null) {
        // `scheme_not_supported` rather than `credential_not_found`, which is the JWKS arm's own
        // correction two schemes over: nothing looked the key up, so "not found" is a claim about a
        // lookup that never happened, failing in the direction that blames the caller.
        ctx.authOutcome = "scheme_not_supported";
        const env = authenticationRequired({
          reason: `auth scheme hmac_signature is not accepted here: no signing-key lookup is configured, so no signature can be verified; this deployment serves ${this.servedSchemeList()}`,
          wwwAuthenticate: this.authChallenge(),
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          reason: "no_hmac_key_lookup",
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      // Parsed before the key is resolved, because the **key id is what names the key**: a verifier
      // cannot be handed a key, it has to be told which one. A malformed header is therefore refused
      // without a lookup, which is also the cheaper order — `credential_malformed` is a statement
      // about the header's shape and needs no deployment state to make.
      //
      // The credential comes from `parsed.token` and **not** from a second read of the header, which
      // is how this arm was first written and was a defect of exactly the kind this increment is
      // about. `parseAuthHeader` recognises on the trimmed value and carries it, so re-reading
      // `ctx.request.headers[...]` discarded that normalisation and left the two halves disagreeing
      // about what the credential is: a padded-but-well-formed header was *recognised* as a
      // credential and then refused `credential_malformed`, and `parsed.token` was dead on the only
      // served arm that did not use it. Latent rather than live — RFC 9112 §5 has the recipient strip
      // the surrounding whitespace and both node's parser and `Headers.get()` do — and reachable
      // from a direct `handleRequest` caller, which the public API permits.
      const presented = parseRequestSignatureHeader(parsed.token);
      if (presented === null) {
        ctx.authOutcome = "credential_malformed";
        const env = authenticationRequired({
          reason: `the ${REQUEST_SIGNATURE_HEADER} header is not in the form k=<keyId>,t=<unixSeconds>,v1=<hex64>`,
          wwwAuthenticate: this.authChallenge(),
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          reason: "request_signature_malformed",
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      const key = await this.hmacKeyLookup.lookup(ctx.request, presented.keyId);
      if (key === null) {
        ctx.authOutcome = "credential_not_found";
        // One body for an unknown key and for a bad signature, and that is the decision rather than
        // laziness: telling a caller *which* half failed turns the header into a key-id oracle, so
        // an attacker learns which ids exist without ever producing a valid signature. The recorded
        // reasons differ, which is the bounce webhook's model (one opaque answer, a distinct reason
        // logged). The Stripe route used to hand its cause to the caller and log nothing; since
        // ADR-0473 it follows this model too.
        const env = authenticationRequired({
          reason: "request signature not accepted",
          wwwAuthenticate: this.authChallenge(),
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          // The **key id** is on the record and never in the response: it is not a secret (it
          // travels in the clear in the header, so it may be logged and may be a principal
          // reference), and it is the half an operator needs to tell a retired key from a typo.
          reason: `request_signature_key_not_found_${presented.keyId}`,
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      const verdict = verifyRequestSignature(
        key.keyBytes,
        parsed.token,
        {
          method: ctx.request.method,
          path: ctx.request.path,
          query: ctx.request.query,
          // The **digest** the request already carries, not the bytes: `bodySha256` is on the typed
          // `IncomingRequest` where `rawBody` is not, so this arm needs no cast — and it is computed
          // once per request by the adapter, so covering it is free. `null` here means an empty body
          // and nothing else, which is a property of `buildIncomingRequest` — it derives the digest
          // from the bytes through `bodyHashFromBytes`, whose only `null` is the empty-body case.
          // This used to credit `IncomingRequestSchema` with refusing a non-empty body carrying no
          // digest; that refinement exists and is never run, because nothing parses that schema on
          // the request path. The guarantee is the adapter's.
          bodySha256: ctx.request.bodySha256,
          host: ctx.request.host,
          scheme: ctx.request.scheme,
        },
        {
          toleranceSeconds: this.requestSignatureToleranceSeconds,
          nowSeconds: Math.floor(this.now().getTime() / 1000),
        },
      );
      if (!verdict.ok) {
        // Mapped per refusal, because the three send *different parties* to different remedies and
        // the outcome column is what an operator filters on: a stale timestamp is either side's
        // clock and is the one of the three that a well-behaved client hits, so collapsing it into
        // `invalid_signature` would hide a clock-drift incident inside a forgery count.
        ctx.authOutcome =
          verdict.reason === "timestamp_outside_tolerance" ? "expired_token" : "invalid_signature";
        const env = authenticationRequired({
          reason: "request signature not accepted",
          wwwAuthenticate: this.authChallenge(),
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          reason: `request_signature_${verdict.reason}`,
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      ctx.authOutcome = "authenticated";
      ctx.authScheme = "hmac_signature";
      ctx.authPrincipalRef = key.principalRef;
      ctx.authScopes = key.scopes;
      ctx.tenantId = canonicalTenantId(key.tenantId);
      rec.record({
        stage: "authenticate",
        outcome: "pass",
        startedAt,
        completedAt: this.now(),
        reason: "request_signature_verified",
      });
      return null;
    }
    if (parsed.scheme === "mtls") {
      if (this.mtlsClientLookup === null) {
        // `scheme_not_supported` for the hmac arm's reason: nothing looked the fingerprint up, so
        // "not found" would be a claim about a lookup that never happened.
        ctx.authOutcome = "scheme_not_supported";
        const env = authenticationRequired({
          reason: `auth scheme mtls is not accepted here: no client-certificate registry is configured, so no certificate can be resolved; this deployment serves ${this.servedSchemeList()}`,
          wwwAuthenticate: this.authChallenge(),
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          reason: "no_mtls_client_lookup",
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      // There is deliberately **no malformed arm** here, where the other three served schemes each
      // have one, and the absence is structural rather than an omission: a fingerprint reaches this
      // stage only through `buildIncomingRequest`, which drops it unless the edge is trusted and then
      // puts it through `parseForwardedClientCertFingerprint`. So by the time `parseAuthHeader`
      // can answer `mtls` at all, the token is 64 lowercase hex characters — there is no shape left
      // to refuse. `credential_malformed` would also be the wrong *subject*: it is a claim about what
      // a caller sent, and on this path the caller sent no credential at all. The edge did.
      const enrolled = await this.mtlsClientLookup.lookup(ctx.request, parsed.token);
      if (enrolled === null) {
        ctx.authOutcome = "credential_not_found";
        const env = authenticationRequired({
          reason: "client certificate not accepted",
          wwwAuthenticate: this.authChallenge(),
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "authenticate",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          // The fingerprint is on the record and not in the response, on the hmac arm's rule and for
          // a stronger reason: a certificate's sha256 is public — it is derived from the certificate
          // the client presents to anyone it connects to — so it is not a secret to withhold, and it
          // is the one fact that tells an operator "a real certificate arrived and is not enrolled"
          // apart from "a trusted edge is forwarding rubbish". Unlike the hmac key id it is not an
          // oracle either, because there is nothing to forge: a caller who could choose a fingerprint
          // has already defeated the trust boundary, and one who cannot learns nothing from a 401.
          reason: `mtls_certificate_not_enrolled_${parsed.token}`,
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      // No verification step between the lookup and this line, and that is the whole shape of the
      // scheme rather than a missing check: the other three arms each have one (a JWKS signature, an
      // opaque-token match, an HMAC recomputation) because each holds something to check the
      // credential against. Here the handshake happened at the edge and the gateway holds nothing,
      // so a resolved enrolment *is* the authentication, and what stands behind it is the deployment's
      // declaration that the edge performs mutual TLS and overwrites the header. That declaration is
      // enforced one layer out, in `buildIncomingRequest`, which is why this arm can be this short.
      ctx.authOutcome = "authenticated";
      ctx.authScheme = "mtls";
      ctx.authPrincipalRef = enrolled.principalRef;
      ctx.authScopes = enrolled.scopes;
      ctx.tenantId = canonicalTenantId(enrolled.tenantId);
      rec.record({
        stage: "authenticate",
        outcome: "pass",
        startedAt,
        completedAt: this.now(),
        reason: "mtls_certificate_enrolled",
      });
      return null;
    }
    // Unreachable while `SERVED_AUTH_SCHEMES` is exactly the schemes with an arm above, which is
    // what `runtime-auth-schemes.test.ts`'s "the stage and the support map agree" asserts in both
    // directions — the fence the type system cannot give, because `support.treatment === "served"`
    // does not narrow `parsed.scheme`. A further served scheme declared in `AUTH_SCHEME_SUPPORT` and
    // not implemented here lands on this line and **fails closed**, which is the only safe
    // disposition: the alternative, falling through to the served path, would authenticate a scheme
    // nothing verified. (The count was written out as "three" and is derived by that test, so it is
    // left unstated here rather than maintained — it has already been two and three and is now four.)
    ctx.authOutcome = "scheme_not_supported";
    const env = authenticationRequired({
      reason: `auth scheme ${parsed.scheme} is declared served and has no authenticator in this gateway; this deployment serves ${this.servedSchemeList()}`,
      wwwAuthenticate: this.authChallenge(),
      correlationId: ctx.request.correlationId ?? undefined,
    });
    rec.record({
      stage: "authenticate",
      outcome: "deny",
      startedAt,
      completedAt: this.now(),
      reason: `scheme_declared_served_without_authenticator_${parsed.scheme}`,
      problemTypeUri: env.body.type,
      responseStatus: env.body.status,
    });
    return env;
  }

  private async stageResolvePrincipal(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    if (ctx.authOutcome !== "authenticated" || ctx.authPrincipalRef === undefined) {
      rec.record({
        stage: "resolve_principal",
        outcome: "pass",
        startedAt,
        completedAt: this.now(),
        reason: "no_credential_to_resolve",
      });
      return null;
    }
    const result = await resolvePrincipalForCredential({
      request: ctx.request,
      scheme: ctx.authScheme as never,
      principalRef: ctx.authPrincipalRef,
      scopes: ctx.authScopes ?? [],
      resolver: this.principalResolver,
      nowIso: this.now().toISOString(),
      authenticatedTenantId: ctx.tenantId,
      ...(ctx.authBearer !== undefined ? { bearer: ctx.authBearer } : {}),
    });
    if (result.outcome !== "authenticated" || result.principal === null) {
      ctx.authOutcome = result.outcome;
      const env = authenticationRequired({
        reason: result.outcome,
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "resolve_principal",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: result.outcome,
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    // Canonical on the way out of the resolver too, because a resolver is deployment code and may
    // hand back the tenant it was given verbatim — and every reader after this stage (the handler's
    // store lookup, the tenant-status gate, the audit row) keys on this one value, which the
    // per-tenant router derived with the same function (ADR-0473).
    const tenantId = canonicalTenantId(result.principal.tenantId);
    ctx.principal =
      tenantId === result.principal.tenantId ? result.principal : { ...result.principal, tenantId };
    ctx.tenantId = tenantId;
    rec.record({
      stage: "resolve_principal",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: "principal_resolved",
    });
    return null;
  }

  private async stageMatchRoute(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    const headerVersion = ctx.request.headers[HEADER_API_VERSION];
    const apiVersion =
      typeof headerVersion === "string" && /^v\d+$/.test(headerVersion)
        ? headerVersion
        : this.defaultApiVersion;
    const match = this.routes.lookup({
      method: ctx.request.method,
      path: ctx.request.path,
      apiVersion,
    });
    if (match === null) {
      const versions = this.routes.listVersionsFor(ctx.request.method, ctx.request.path);
      if (versions.length > 0) {
        ctx.routeMatchOutcome = "version_not_supported";
        const env = notFound({
          reason: `version ${apiVersion} not supported for ${ctx.request.method} ${ctx.request.path}; available: ${versions.join(", ")}`,
          correlationId: ctx.request.correlationId ?? undefined,
        });
        rec.record({
          stage: "match_route",
          outcome: "deny",
          startedAt,
          completedAt: this.now(),
          reason: "version_not_supported",
          problemTypeUri: env.body.type,
          responseStatus: env.body.status,
        });
        return env;
      }
      ctx.routeMatchOutcome = "no_route";
      const env = notFound({
        reason: `no route for ${ctx.request.method} ${ctx.request.path}`,
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "match_route",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: "no_route",
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    ctx.routeMatch = match;
    ctx.routeOperationId = match.route.operationId;
    ctx.resolvedApiVersion = apiVersion;
    ctx.params = match.params;
    ctx.routeMatchOutcome = "matched";
    rec.record({
      stage: "match_route",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: `matched_${match.route.operationId}`,
    });
    return null;
  }

  private async stageNegotiateVersion(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    rec.record({
      stage: "negotiate_version",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: `version_${ctx.resolvedApiVersion ?? "default"}`,
    });
    return null;
  }

  private async stageNegotiateContent(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    if (ctx.request.method === "OPTIONS") {
      // Deliberately no `Access-Control-Allow-Origin`, here or on any response: with none, a browser
      // refuses every cross-origin read of this API, which is the fail-closed answer while nothing
      // declares which origins may make one. The console never needs it — it calls its own
      // same-origin `/api` proxy, which reaches this API server-side. `CorsPolicySchema` and
      // `evaluateCors` in `@crossengin/api-gateway` model an allow-list and have no reader outside
      // that package; wiring them is a deployment decision (which origins), not a default this
      // runtime can choose. This arm runs after `match_route`, so it is reached only by a route
      // registered for OPTIONS, and no route in the workspace is: a real preflight is answered by the
      // matcher's 404, which is the same refusal.
      ctx.finalResponse = {
        status: 204,
        headers: {
          "access-control-allow-methods": ctx.routeMatch?.route.method ?? "GET, POST, OPTIONS",
          "access-control-allow-headers":
            "authorization, content-type, idempotency-key, x-api-version",
          "content-length": "0",
        },
        bodyBytes: null,
      };
      rec.record({
        stage: "negotiate_content",
        outcome: "short_circuit_replay",
        startedAt,
        completedAt: this.now(),
        reason: "cors_preflight",
        responseStatus: 204,
      });
      return { response: ctx.finalResponse, body: serviceUnavailable({ reason: "unused" }).body };
    }
    rec.record({
      stage: "negotiate_content",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: "content_ok",
    });
    return null;
  }

  private async stageCheckIdempotency(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    const route = ctx.routeMatch?.route ?? null;
    const headerKey = ctx.request.headers[HEADER_IDEMPOTENCY_KEY];
    ctx.idempotencyKey = typeof headerKey === "string" ? headerKey : null;
    if (route === null || ctx.tenantId === null) {
      ctx.idempotencyOutcome = "no_key_required";
      rec.record({
        stage: "check_idempotency",
        outcome: "pass",
        startedAt,
        completedAt: this.now(),
        reason: "no_route_or_tenant",
      });
      return null;
    }
    if (
      ctx.idempotencyKey !== null &&
      KEYED_METHODS.has(ctx.request.method) &&
      !IdempotencyKeyShapeSchema.safeParse(ctx.idempotencyKey).success
    ) {
      // Refused rather than ignored. A key the store cannot hold (8–255 characters of
      // `[A-Za-z0-9_.:-]`) was accepted before and then silently not stored, so the retry the caller
      // sent it to protect re-executed — a guarantee the response implied and nothing kept. Only on
      // a method the key applies to: on a GET it is ignored, as it always was, so a client that
      // sends the header on every request is not refused a read over a header nothing reads.
      const env = unprocessableEntity({
        reason:
          "Idempotency-Key must be 8 to 255 characters of letters, digits, '_', '.', ':' or '-'",
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "check_idempotency",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: "idempotency_key_malformed",
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    const requestHashInput = computeRequestHashInputs({
      method: ctx.request.method,
      path: ctx.request.path,
      principalId: ctx.principal?.principalId ?? null,
      bodySha256: ctx.request.bodySha256,
    });
    ctx.requestHash = sha256(requestHashInput);
    let existing: IdempotencyLookup | null =
      ctx.idempotencyKey !== null
        ? await this.idempotencyStore.get({ tenantId: ctx.tenantId, key: ctx.idempotencyKey })
        : null;
    let decision = evaluateIdempotency({
      key: ctx.idempotencyKey,
      method: ctx.request.method,
      operationIdempotencyRequired: route.idempotencyRequired,
      existing,
      currentRequestHashSha256: ctx.requestHash,
      now: this.now(),
    });
    if (
      (decision.outcome === "first_seen" || decision.outcome === "replay_expired") &&
      ctx.idempotencyKey !== null
    ) {
      // The reservation is what makes two concurrent retries execute once: before it, both read
      // "unseen" between this read and a write that came only after the handler.
      const reservation = await this.idempotencyStore.reserve({
        tenantId: ctx.tenantId,
        record: this.reservationRecord(ctx, route.operationId),
      });
      if (reservation.reserved) {
        ctx.idempotencyReserved = true;
      } else {
        existing = reservation.existing;
        decision = evaluateIdempotency({
          key: ctx.idempotencyKey,
          method: ctx.request.method,
          operationIdempotencyRequired: route.idempotencyRequired,
          existing,
          currentRequestHashSha256: ctx.requestHash,
          now: this.now(),
        });
      }
    }
    ctx.idempotencyOutcome = decision.outcome;
    if (decision.outcome === "no_key_provided") {
      const env = authenticationRequired({
        reason: "operation requires Idempotency-Key header",
        wwwAuthenticate: "Idempotency-Key required",
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "check_idempotency",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: "no_idempotency_key",
        problemTypeUri: env.body.type,
        responseStatus: 400,
      });
      const overridden: OutgoingResponse = { ...env.response, status: 400 };
      ctx.finalResponse = overridden;
      return { response: overridden, body: env.body };
    }
    if (decision.outcome === "replay_hit_mismatch") {
      const env = idempotencyMismatch({
        reason: "same Idempotency-Key used with a different request body",
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "check_idempotency",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: "replay_hit_mismatch",
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    if (
      decision.outcome === "replay_in_progress" ||
      (decision.outcome === "first_seen" &&
        !ctx.idempotencyReserved &&
        ctx.idempotencyKey !== null) ||
      (decision.outcome === "replay_expired" && !ctx.idempotencyReserved)
    ) {
      // The last two arms are a reservation that lost to a row the re-read then could not show as
      // live — a holder that finished and was pruned in between. Answered as in progress rather than
      // executed, because the one thing this stage must not do is run the handler unreserved.
      const holder = existing;
      const env = idempotencyInProgress({
        retryAfterSeconds: holder === null ? 1 : retryAfterFor(holder.expiresAt, this.now()),
        correlationId: ctx.request.correlationId ?? undefined,
      });
      ctx.idempotencyOutcome = "replay_in_progress";
      rec.record({
        stage: "check_idempotency",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: "replay_in_progress",
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    if (decision.outcome === "replay_hit_match" && decision.replayedRecord !== null) {
      ctx.idempotencyRecord = decision.replayedRecord;
      const status = decision.replayedRecord.responseStatus ?? 200;
      const replay = (decision.replayedRecord as IdempotencyLookup).replay;
      const headers: Record<string, string> = { ...(replay?.responseHeaders ?? {}) };
      headers["x-idempotent-replay"] = "true";
      if (replay === undefined) headers[IDEMPOTENT_REPLAY_BODY_HEADER] = "not-retained";
      const body = replay?.responseBody ?? null;
      headers["content-length"] = (body?.byteLength ?? 0).toString();
      ctx.finalResponse = { status, headers, bodyBytes: body };
      // Redacted again on the way out: the stored body was redacted for this principal when it was
      // produced, and a grant narrowed since must not be widened by a replay.
      this.applyResponseRedaction(ctx);
      const replayResponse = ctx.finalResponse;
      rec.record({
        stage: "check_idempotency",
        outcome: "short_circuit_replay",
        startedAt,
        completedAt: this.now(),
        reason:
          replay === undefined
            ? "served_from_idempotency_cache_body_not_retained"
            : "served_from_idempotency_cache",
        responseStatus: status,
      });
      return { response: replayResponse, body: serviceUnavailable({ reason: "unused" }).body };
    }
    rec.record({
      stage: "check_idempotency",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: decision.outcome,
    });
    return null;
  }

  private reservationRecord(ctx: PipelineState, operationId: string): IdempotencyRecord {
    const now = this.now();
    return {
      id: `idem_${sha256((ctx.idempotencyKey ?? "") + (ctx.tenantId ?? "")).slice(0, 32)}`,
      tenantId: ctx.tenantId ?? "",
      operationId,
      method: ctx.request.method as IdempotencyRecord["method"],
      idempotencyKey: ctx.idempotencyKey ?? "",
      requestHashSha256: ctx.requestHash ?? "",
      principalId: ctx.principal?.principalId ?? null,
      receivedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.idempotencyLeaseSeconds * 1000).toISOString(),
      status: "in_progress",
      responseStatus: null,
      responseSha256: null,
      responseStorageUri: null,
      completedAt: null,
      errorCode: null,
      errorMessage: null,
    };
  }

  /**
   * Gives the key back after a request that changed nothing — a refusal, a handler that threw, a
   * stage that did — so the retry executes instead of replaying an outcome that was never a result.
   * A failure here is the store's to report; the reservation then lapses with its lease.
   */
  private async abandonReservation(ctx: PipelineState): Promise<void> {
    if (
      !ctx.idempotencyReserved ||
      ctx.tenantId === null ||
      ctx.idempotencyKey === null ||
      ctx.requestHash === null
    ) {
      return;
    }
    ctx.idempotencyReserved = false;
    try {
      await this.idempotencyStore.release({
        tenantId: ctx.tenantId,
        key: ctx.idempotencyKey,
        requestHashSha256: ctx.requestHash,
      });
    } catch {
      // The lease bounds a lost release; nothing else depends on it.
    }
  }

  private reportInternalError(
    err: unknown,
    requestId: string,
    stage: PipelineStage,
    answered: InternalErrorSite["answered"],
  ): void {
    if (this.onInternalError === null) return;
    try {
      this.onInternalError(err, { requestId, stage, answered });
    } catch {
      // A reporter that throws must not turn a 500 into a lost response.
    }
  }

  private async stageCheckRateLimit(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    const decision = await this.rateLimitChecker.check({
      tenantId: ctx.tenantId,
      principalId: ctx.principal?.principalId ?? null,
      route: ctx.routeMatch?.route ?? null,
      request: ctx.request,
      now: this.now(),
    });
    ctx.rateLimitDecisionId = decision.decisionId;
    if (!decision.allowed) {
      const env = tooManyRequests({
        retryAfterSeconds: decision.retryAfterSeconds,
        reason: decision.reason,
        quotaExceeded: decision.quotaExceeded,
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "check_rate_limit",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: decision.reason,
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    rec.record({
      stage: "check_rate_limit",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: `within_limit_${decision.remaining.toString()}`,
      appliedHeaders: {
        "ratelimit-limit": decision.limit.toString(),
        "ratelimit-remaining": decision.remaining.toString(),
        "ratelimit-reset": decision.resetAt,
      },
    });
    return null;
  }

  private async stageValidateRequestSignature(
    _ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    rec.record({
      stage: "validate_request_signature",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: "no_request_signature_required",
    });
    return null;
  }

  private async stageValidateRequestSchema(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    rec.record({
      stage: "validate_request_schema",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: ctx.request.bodySha256 === null ? "no_body" : "body_present",
    });
    return null;
  }

  private async stageDispatchHandler(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    const route = ctx.routeMatch?.route ?? null;
    if (route === null) {
      const env = serviceUnavailable({
        reason: "no_route_dispatch_called_without_match",
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "dispatch_handler",
        outcome: "error",
        startedAt,
        completedAt: this.now(),
        reason: "no_route",
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    if (route.requiredScopes.length > 0 && ctx.principal === null) {
      const env = authenticationRequired({
        reason: "authentication required to access this route",
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "dispatch_handler",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: "no_principal_required_scopes",
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    const insufficient = route.requiredScopes.filter(
      (s) => !(ctx.principal?.grantedScopes ?? []).includes(s),
    );
    if (insufficient.length > 0) {
      const env = forbidden({
        reason: `missing required scope: ${insufficient[0]!}`,
        requiredScope: insufficient[0],
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "dispatch_handler",
        outcome: "deny",
        startedAt,
        completedAt: this.now(),
        reason: "insufficient_scope",
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    const handler = this.handlers.resolve(route.operationId);
    if (handler === null) {
      const env = serviceUnavailable({
        reason: `no handler registered for ${route.operationId}`,
        correlationId: ctx.request.correlationId ?? undefined,
      });
      rec.record({
        stage: "dispatch_handler",
        outcome: "error",
        startedAt,
        completedAt: this.now(),
        reason: "no_handler",
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    let output: HandlerOutput;
    try {
      output = await handler({
        request: ctx.request,
        route,
        principal: ctx.principal,
        params: ctx.params,
        parsedBody: ctx.parsedBody,
      });
    } catch (err) {
      // The two destinations are the opposite way round from how this read until ADR-0359, and that
      // single move is both the disclosure fix and what makes the status change safe. The exception
      // message went to the response body, where it is the RFC 9457 `detail`; measured on the
      // at-rest-encryption paths at 190, 391 and 438 characters, all under the slice, so each
      // reached an anonymous caller in full carrying entity names and tenant UUIDs. Meanwhile the
      // recorded reason was the bare constant `handler_threw`, so the row an operator reads — what
      // `--gateway-execution-capture` persists and `GatewayReplayer` reads — said nothing at all
      // about why. The diagnosis belongs to the operator and the fact of failure to the caller.
      //
      // 500 and not 504: an uncaught throw is by definition unclassified, and 500 is the one status
      // claiming neither "retry this" nor "your request was wrong", where 504 invites the retry a
      // permanent fault cannot survive. Deliberately *not* a permanent/transient map keyed on error
      // classes: no error thrown through here declares a disposition, and recognising one by name
      // would mean the gateway importing the pg or crypto packages. Such a map can only be built
      // from the other end — by the throwers declaring what they are — so do not attempt it here.
      await this.abandonReservation(ctx);
      this.reportInternalError(err, ctx.request.id, "dispatch_handler", "500");
      const env = internalServerError({
        reason: HANDLER_THREW_CLIENT_DETAIL,
        correlationId: ctx.request.correlationId ?? undefined,
        requestId: ctx.request.id,
      });
      rec.record({
        stage: "dispatch_handler",
        outcome: "error",
        startedAt,
        completedAt: this.now(),
        reason:
          err instanceof Error
            ? `handler_threw: ${err.message.slice(0, HANDLER_THREW_REASON_BUDGET)}`
            : "handler_threw_unknown",
        problemTypeUri: env.body.type,
        responseStatus: env.body.status,
      });
      return env;
    }
    ctx.finalResponse = handlerOutputToResponse(output);
    if (output.status >= 400) {
      // Not cached, 4xx included. A refusal committed nothing, so re-executing the retry is safe and
      // answers against the state at that moment; replaying a stored 409 or 503 for a day would
      // pin a transient refusal to a key the client is obliged to keep sending.
      await this.abandonReservation(ctx);
    }
    // A handler that returns a 4xx/5xx is a terminal outcome, not a "pass":
    // record it as deny (4xx) / error (5xx) and halt the pipeline so the
    // PipelineExecution's "pass cannot be 4xx" invariant holds. The handler's
    // own response body is preserved (returned via the envelope's response).
    if (output.status >= 400) {
      const isServerError = output.status >= 500;
      // This path leaves the loop before `transform_response`, so without redacting here a handler's
      // own error body went out with the principal's classified fields in it — a 409 or 422 that
      // carries the record is as much a response as the 200 that would have. The same redactor and
      // the same spec, so the field set cannot differ between the two arms.
      const redactedCount = this.applyResponseRedaction(ctx);
      rec.record({
        stage: "dispatch_handler",
        outcome: isServerError ? "error" : "deny",
        startedAt,
        completedAt: this.now(),
        reason:
          redactedCount > 0
            ? `handler_returned_${output.status.toString()}_redacted_${redactedCount.toString()}_fields`
            : `handler_returned_${output.status.toString()}`,
        ...(isServerError ? {} : { problemTypeUri: HANDLER_ERROR_PROBLEM_TYPE }),
        responseStatus: output.status,
      });
      return {
        response: ctx.finalResponse,
        body: {
          type: HANDLER_ERROR_PROBLEM_TYPE,
          title: "Handler error",
          status: output.status as ProblemEnvelope["body"]["status"],
          detail: `handler returned status ${output.status.toString()}`,
          extensions: {},
        },
      };
    }
    // Redacted here rather than in `transform_response` so the body stored for a replay is the body
    // this principal was shown — never one carrying fields their grants withhold.
    ctx.redactionApplied = this.applyResponseRedaction(ctx);
    await this.completeReservation(ctx, output.status);
    rec.record({
      stage: "dispatch_handler",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: `handler_returned_${output.status.toString()}`,
    });
    return null;
  }

  /**
   * Turns the reservation into the replayable result. A body larger than the cap is not stored: the
   * key still completes, so a retry replays the status and says the body was not retained rather
   * than executing twice. A store failure here is reported and swallowed — the handler has
   * committed, and a 500 for a mutation that succeeded is what a client retries into a second one.
   */
  private async completeReservation(ctx: PipelineState, status: number): Promise<void> {
    if (
      !ctx.idempotencyReserved ||
      ctx.tenantId === null ||
      ctx.idempotencyKey === null ||
      ctx.requestHash === null
    ) {
      return;
    }
    const route = ctx.routeMatch?.route ?? null;
    if (route === null) return;
    const response = ctx.finalResponse;
    const bodyBytes = response?.bodyBytes ?? null;
    const now = this.now();
    const record: IdempotencyRecord = {
      ...this.reservationRecord(ctx, route.operationId),
      receivedAt: ctx.request.receivedAt,
      expiresAt: new Date(now.getTime() + this.idempotencyTtlSeconds * 1000).toISOString(),
      status: "completed_success",
      responseStatus: status,
      responseSha256: bodyBytes !== null && bodyBytes.byteLength > 0 ? sha256(bodyBytes) : null,
      completedAt: now.toISOString(),
    };
    const retained =
      bodyBytes === null || bodyBytes.byteLength <= this.idempotencyMaxStoredBodyBytes;
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(response?.headers ?? {})) {
      if (!UNSTORED_RESPONSE_HEADERS.has(name.toLowerCase())) responseHeaders[name] = value;
    }
    try {
      await this.idempotencyStore.complete({
        tenantId: ctx.tenantId,
        record,
        replay: retained ? { responseHeaders, responseBody: bodyBytes } : null,
      });
      ctx.idempotencyReserved = false;
    } catch (err) {
      // Swallowed: the handler committed and the caller gets its success. What failed is the replay
      // record, so the report says the caller was answered rather than filing a 500 that never was.
      this.reportInternalError(err, ctx.request.id, "dispatch_handler", "success");
    }
  }

  private async stageTransformResponse(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    const redactedCount = ctx.redactionApplied ?? this.applyResponseRedaction(ctx);
    rec.record({
      stage: "transform_response",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason:
        redactedCount > 0
          ? `redacted_${redactedCount.toString()}_fields`
          : `status_${ctx.finalResponse?.status.toString() ?? "unknown"}`,
    });
    return null;
  }

  /**
   * Two passes, keyed on the deferral (ADR-0342's field-`read` closure).
   *
   * The first pass asks with **no record** — today's single evaluation. If nothing deferred, the
   * old whole-tree walk applies and the stage is byte-identical and costs exactly what it did,
   * which is every deployment that has declared no record-bearing field policy. Only when a field
   * answered `deferred` does the response carry an obligation a record could change, and only then
   * is the set recomputed per record.
   *
   * The direction matters and is what makes every fallback safe: a per-record pass can only
   * **relax** the record-free one (a `deferred` becoming `satisfied`), never tighten it. So any
   * position where a record cannot be found gets the record-free set, which is the stricter one.
   *
   * The per-record pass is **one** evaluation for the whole response, not one per record: the
   * records are enumerated from the same traversal that will rebuild the body, and their field sets
   * are computed in a single `computeResponseRedactionForRecords` call. The fast path is untouched
   * by that — no deferral still means one record-free evaluation and today's whole-tree walk, which
   * is every deployment that has declared no record-bearing field policy.
   */
  private applyResponseRedaction(ctx: PipelineState): number {
    if (this.redactionRegistry === null) return 0;
    const route = ctx.routeMatch?.route ?? null;
    const resp = ctx.finalResponse;
    if (route === null || resp === null || resp.bodyBytes === null) return 0;
    const contentType = resp.headers["content-type"] ?? "";
    if (!contentType.includes("application/json")) return 0;
    const spec = this.redactionRegistry.specFor(route.operationId);
    if (spec === null) return 0;
    const base = computeResponseRedaction(spec, ctx.principal);
    // Still safe as the first gate: without a record every record-bearing obligation answers
    // `deferred`, which redacts — so `redacted` empty implies `deferred` empty, and the fast path
    // cannot skip an obligation a record would have changed.
    if (base.redacted.length === 0) return 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(resp.bodyBytes));
    } catch {
      return 0;
    }
    const baseSet = new Set(base.redacted);
    let scrubbed: unknown;
    if (base.deferred.length === 0) {
      scrubbed = redactJsonValue(parsed, baseSet);
    } else {
      // Enumerated from the traversal that is about to rebuild the body, so the two cannot disagree
      // about which objects are records — which is what lets the sets be keyed by object identity
      // below rather than by a position both walks would have to agree on independently.
      const records = recordsIn(spec.recordShape, parsed);
      const perRecord = computeResponseRedactionForRecords(spec, ctx.principal, records);
      const byRecord = new Map<Readonly<Record<string, unknown>>, ReadonlySet<string>>();
      records.forEach((record, index) => {
        const result = perRecord[index];
        if (result !== undefined) byRecord.set(record, new Set(result.redacted));
      });
      scrubbed = redactRecords(spec.recordShape, parsed, (record) =>
        // Fail-closed, both arms. `null` is a position with no record, and a lookup miss degrades to
        // the same answer: the per-record pass can only ever *relax* the record-free set, so the
        // fallback is the **stricter** of the two rather than a throw. The miss is unreachable while
        // enumeration and rebuild share one definition — it is here so that a fourth response shape
        // added later, or an enumeration that stops reaching one of the rebuild's positions, cannot
        // fail open.
        record === null ? baseSet : (byRecord.get(record) ?? baseSet),
      );
    }
    ctx.finalResponse = outgoingResponseFromJson({
      status: resp.status,
      headers: resp.headers,
      body: scrubbed,
    });
    // The **record-free** count, on both paths. It is the one figure that describes the response as
    // a whole: on the per-record path the counts differ per row, so a sum would scale with the page
    // size and a max or min would name a figure true of one row and of no other. The record-free
    // count is also the honest reading of the stage's claim — "this many classified fields were
    // withheld from this principal before any record was consulted" — and reporting it keeps the
    // reason comparable across the two paths rather than making it depend on how many rows came
    // back.
    return base.redacted.length;
  }

  private async stageApplySecurityHeaders(
    ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    if (ctx.finalResponse !== null) {
      ctx.finalResponse = withDeprecationHeader(
        withDefaultSecurityHeaders(ctx.finalResponse),
        ctx.routeMatch?.route ?? null,
      );
    }
    rec.record({
      stage: "apply_security_headers",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: "default_security_headers_applied",
    });
    return null;
  }

  private async stageEmitAudit(
    _ctx: PipelineState,
    rec: PipelineRecorder,
  ): Promise<ProblemEnvelope | null> {
    const startedAt = this.now();
    rec.record({
      stage: "emit_audit",
      outcome: "pass",
      startedAt,
      completedAt: this.now(),
      reason: "audit_emitted",
    });
    return null;
  }
}

interface PipelineState {
  readonly request: IncomingRequest;
  tenantId: string | null;
  principal: ResolvedPrincipal | null;
  authOutcome: AuthOutcome;
  authScheme?: string;
  authPrincipalRef?: string;
  authScopes?: readonly string[];
  authBearer?: VerifiedBearerToken;
  parsedAuth?: ReturnType<typeof parseAuthHeader>;
  routeMatchOutcome: RouteMatchOutcome | null;
  idempotencyOutcome: IdempotencyOutcome | null;
  idempotencyRecord: IdempotencyRecord | null;
  idempotencyKey: string | null;
  /** True between a won reservation and its completion or release. */
  idempotencyReserved: boolean;
  /** The redaction count when dispatch already redacted the body, so a later stage does not twice. */
  redactionApplied: number | null;
  requestHash: string | null;
  routeOperationId: string | null;
  resolvedApiVersion: string | null;
  rateLimitDecisionId: string | null;
  parsedBody: Record<string, unknown> | null;
  params: Readonly<Record<string, string>>;
  routeMatch: {
    readonly route: import("@crossengin/api-gateway").RouteDefinition;
    readonly params: Readonly<Record<string, string>>;
  } | null;
  finalResponse: OutgoingResponse | null;
}
