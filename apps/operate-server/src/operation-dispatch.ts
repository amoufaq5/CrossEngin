import type { IncomingRequest, ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerOutput, HandlerRegistry } from "@crossengin/api-gateway-runtime";
import { routeFromSpec, type RouteSpec } from "@crossengin/operate-runtime";

/**
 * Runs one entity operation **through the handler a request is served by**, as a given principal
 * (ADR-0502). It is the system writer's dispatch (ADR-0430) with the principal supplied rather than
 * minted, because the two callers that need it act for someone who is not a job:
 *
 *  - the approval inbox runs an agent's proposal **as the person approving it**, so every check that
 *    person's own request would meet applies — their roles, the write mask, the document locks,
 *    segregation of duties — and the write is theirs in the audit trail;
 *  - the agent run loop acts **as the agent**, so the autonomy rule decides what lands and what is
 *    refused for a person's approval, exactly as it does for the agent's own token.
 *
 * The handler is resolved from the registry **at call time**, so it is the decorated one: the
 * autonomy gate, the tenant-status gate and the residency gate all wrap it. What this does not re-run
 * is authentication — the caller already holds the principal — and the gateway's response stages,
 * which is why neither caller hands a handler's body to anybody unredacted.
 */

export interface OperationDispatchRequest {
  readonly operationId: string;
  readonly principal: ResolvedPrincipal;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>> | null;
  readonly query?: Readonly<Record<string, string | readonly string[]>>;
  /** The request id the write's audit row carries, so it joins to whatever caused it. */
  readonly requestId: string;
  readonly at: Date;
}

export type OperationDispatchResult =
  | { readonly kind: "answered"; readonly output: HandlerOutput }
  | { readonly kind: "not_served"; readonly operationId: string };

export interface OperationDispatcher {
  /** The route this server answers for an operation id, or `undefined`. */
  spec(operationId: string): RouteSpec | undefined;
  dispatch(request: OperationDispatchRequest): Promise<OperationDispatchResult>;
  /**
   * Runs `fn` so every dispatch it makes for the tenant commits together, rolled back when `fn`
   * throws (ADR-0511) — or `null` when this server's store cannot open a transaction, in which case a
   * caller that needs all-or-nothing must refuse rather than write piecemeal.
   */
  readonly atomically: (<T>(tenantId: string, fn: () => Promise<T>) => Promise<T>) | null;
}

export function buildOperationDispatcher(input: {
  readonly handlers: HandlerRegistry;
  readonly routeSpecs: readonly RouteSpec[];
  /** `CompiledOperateServer.atomically`; omitted means no unit of work is available. */
  readonly atomically?: (<T>(tenantId: string, fn: () => Promise<T>) => Promise<T>) | null;
}): OperationDispatcher {
  const specs = new Map(input.routeSpecs.map((s) => [s.operationId, s] as const));
  return {
    atomically: input.atomically ?? null,
    spec: (operationId) => specs.get(operationId),
    async dispatch(req) {
      const spec = specs.get(req.operationId);
      const handler = spec === undefined ? null : input.handlers.resolve(spec.operationId);
      if (spec === undefined || handler === null)
        return { kind: "not_served", operationId: req.operationId };
      const route = routeFromSpec(spec);
      const path = `/${route.pathSegments
        .map((s) =>
          s.kind === "literal"
            ? s.value
            : s.kind === "parameter"
              ? (req.params[s.name] ?? "")
              : "*",
        )
        .join("/")}`;
      const query: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(req.query ?? {}))
        query[k] = typeof v === "string" ? v : [...v];
      const request: IncomingRequest = {
        id: req.requestId,
        receivedAt: req.at.toISOString(),
        method: spec.method,
        path,
        query,
        headers: {},
        host: "localhost",
        scheme: "http",
        bodyBytes: 0,
        bodySha256: null,
        clientIp: "127.0.0.1",
        forwardedFor: [],
        forwardedProto: null,
        forwardedHost: null,
        userAgent: null,
        tlsVersion: null,
        tlsCipher: null,
        clientCertSha256: null,
        correlationId: null,
        traceparent: null,
        tenantHint: null,
        edgeRegion: null,
      };
      const output = await handler({
        request,
        route,
        principal: req.principal,
        params: { ...req.params },
        parsedBody: req.body === null ? null : { ...req.body },
      });
      return { kind: "answered", output };
    },
  };
}

/** The code (`error`) and detail a handler's JSON refusal carries, read rather than served. */
export function refusalOf(
  output: HandlerOutput,
): { readonly code: string; readonly detail: string | null } | null {
  if (output.kind !== "json" || output.status < 400) return null;
  const body = output.body;
  const fallback = `http_${output.status.toString()}`;
  if (typeof body !== "object" || body === null) return { code: fallback, detail: null };
  const b = body as {
    readonly error?: unknown;
    readonly detail?: unknown;
    readonly title?: unknown;
  };
  return {
    code: typeof b.error === "string" ? b.error : fallback,
    detail: typeof b.detail === "string" ? b.detail : typeof b.title === "string" ? b.title : null,
  };
}

/** The `id` of the record a successful write answered with, when it answered with one. */
export function writtenRecordId(output: HandlerOutput): string | null {
  if (output.kind !== "json" || output.status >= 400) return null;
  const body = output.body;
  if (typeof body !== "object" || body === null) return null;
  const id = (body as { readonly id?: unknown }).id;
  return typeof id === "string" ? id : null;
}
