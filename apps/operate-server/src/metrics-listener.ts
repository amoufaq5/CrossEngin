import { createServer, type Server } from "node:http";
import { isIP } from "node:net";

import { METRICS_PATH, PROMETHEUS_CONTENT_TYPE } from "./metrics.js";

/**
 * The metrics listener: a second HTTP server, separate from the API's, serving one path (ADR-0597).
 *
 * ## Why a separate listener and not a token on the API port
 *
 * - **Nothing to steal.** A token on the public port is a credential that must be minted, carried in
 *   every scrape config and rotated, and whose leak exposes the endpoint to the internet. A listener
 *   bound to loopback has no credential because it has no remote caller.
 * - **Not on the request path.** A `/metrics` route on the API would run the 17-stage pipeline per
 *   scrape and count itself in the very figures it reports; this listener never touches the gateway.
 * - **Not on the public surface.** The API port is published through Caddy; a metrics route there
 *   would be one routing mistake from the internet, where this port is never proxied at all.
 *
 * The cost is one more port, and a scraper must run where it can reach the address — on the host for
 * the loopback default, or on a private network when `--metrics-host` names a non-loopback address,
 * which the boot line warns about by name.
 *
 * The listener answers `GET` and `HEAD` on `/metrics` (any query string ignored) and nothing else:
 * 404 for another path, 405 for another method. It has its own tight timeouts and connection cap, so
 * a slow or abusive client of the metrics port cannot hold sockets the API needs.
 */

export interface MetricsResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export function handleMetricsRequest(
  method: string,
  url: string,
  render: () => string,
): MetricsResponse {
  const path = url.split("?")[0] ?? url;
  if (path !== METRICS_PATH) {
    return {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: "not found\n",
    };
  }
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "HEAD") {
    return {
      status: 405,
      headers: { "content-type": "text/plain; charset=utf-8", allow: "GET, HEAD" },
      body: "method not allowed\n",
    };
  }
  let body: string;
  try {
    body = render();
  } catch {
    return {
      status: 500,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: "render failed\n",
    };
  }
  return {
    status: 200,
    headers: { "content-type": PROMETHEUS_CONTENT_TYPE, "cache-control": "no-store" },
    body: m === "HEAD" ? "" : body,
  };
}

/** True for an address only this host can reach. */
export function isLoopbackHost(host: string): boolean {
  if (host === "localhost") return true;
  if (isIP(host) === 4) return host.startsWith("127.");
  if (isIP(host) === 6) return host === "::1";
  return false;
}

export const DEFAULT_METRICS_HOST = "127.0.0.1";

export interface RunningMetricsListener {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  close(): Promise<void>;
}

export async function startMetricsListener(input: {
  readonly host: string;
  readonly port: number;
  readonly render: () => string;
}): Promise<RunningMetricsListener> {
  const server = createServer((req, res) => {
    const response = handleMetricsRequest(req.method ?? "GET", req.url ?? "/", input.render);
    res.writeHead(response.status, response.headers);
    res.end(response.body);
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 64;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.port, input.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : input.port;
  return {
    server,
    host: input.host,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

export function formatMetricsListener(
  listener: { host: string; port: number },
  declaredOperations: number,
): string {
  const where = `${listener.host.includes(":") ? `[${listener.host}]` : listener.host}:${String(listener.port)}`;
  return (
    `serving ${METRICS_PATH} on ${where} (separate from the API port, no credential), ` +
    `${String(declaredOperations)} declared operationId label(s) plus unmatched/before_route/outside_gateway/other` +
    (isLoopbackHost(listener.host)
      ? ""
      : ` — ${listener.host} is NOT a loopback address, so anything that can route to it can read the metrics; publish it only on a private network`)
  );
}
