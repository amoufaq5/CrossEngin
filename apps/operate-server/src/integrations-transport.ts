import { createHash } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";

import { isForbiddenAddress, type UrlPolicy } from "./integrations-model.js";

/**
 * The one place an outbound integration request leaves the process (ADR-0567).
 *
 * `node:http(s)` rather than `fetch`, for two properties `fetch` does not give without a dependency:
 * the **lookup is ours**, so every address a name resolves to is checked *at connection time* — a name
 * that resolved somewhere public when the endpoint was saved and somewhere private now (DNS
 * rebinding) is refused at the moment it would be connected to, with no window between the check and
 * the connect — and **redirects are never followed**, because a 3xx is just an answer here: a receiver
 * redirecting to `http://169.254.169.254/` reaches nothing.
 */
export interface OutboundRequest {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type OutboundResult =
  | { readonly kind: "answered"; readonly status: number; readonly bodySha256: string }
  | { readonly kind: "refused_address"; readonly detail: string }
  | { readonly kind: "network_error"; readonly detail: string };

export type OutboundSender = (req: OutboundRequest) => Promise<OutboundResult>;

class ForbiddenAddressError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "ForbiddenAddressError";
  }
}

/** A `lookup` that resolves every address and refuses the connection if **any** is forbidden. */
export function safeLookup(
  policy: UrlPolicy,
  resolve: typeof dnsLookup = dnsLookup,
): LookupFunction {
  return ((
    hostname: string,
    options: { all?: boolean; family?: number },
    callback: (...args: unknown[]) => void,
  ) => {
    resolve(
      hostname,
      { all: true, verbatim: true },
      (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => {
        if (err !== null) {
          callback(err);
          return;
        }
        if (addresses.length === 0) {
          callback(new ForbiddenAddressError(`${hostname} resolved to no address`));
          return;
        }
        const bad = addresses.find((a) => isForbiddenAddress(a.address, policy));
        if (bad !== undefined) {
          callback(
            new ForbiddenAddressError(
              `${hostname} resolves to ${bad.address}, a private, loopback, link-local or reserved address`,
            ),
          );
          return;
        }
        if (options.all === true) callback(null, addresses);
        else callback(null, addresses[0]?.address, addresses[0]?.family);
      },
    );
  }) as unknown as LookupFunction;
}

const MAX_RESPONSE_BYTES = 64 * 1024;

export function nodeOutboundSender(policy: UrlPolicy, timeoutMs = 10_000): OutboundSender {
  const lookup = safeLookup(policy);
  return (req) =>
    new Promise<OutboundResult>((resolveResult) => {
      const make = req.url.protocol === "https:" ? httpsRequest : httpRequest;
      const hash = createHash("sha256");
      let received = 0;
      let settled = false;
      const settle = (r: OutboundResult): void => {
        if (settled) return;
        settled = true;
        resolveResult(r);
      };
      const r = make(
        req.url,
        {
          method: "POST",
          headers: { ...req.headers, "content-length": Buffer.byteLength(req.body).toString() },
          lookup,
          timeout: timeoutMs,
        },
        (res) => {
          res.on("data", (chunk: Buffer) => {
            received += chunk.length;
            if (received <= MAX_RESPONSE_BYTES) hash.update(chunk);
            else res.destroy();
          });
          // `end` and `close` both fire on an ordinary answer; the digest may be taken once, so the
          // second call must return before touching it — a second `digest()` throws, outside any
          // promise, and takes the process down (found live).
          const done = (): void => {
            if (settled) return;
            settle({
              kind: "answered",
              status: res.statusCode ?? 0,
              bodySha256: hash.digest("hex"),
            });
          };
          res.on("end", done);
          res.on("close", done);
          res.on("error", done);
        },
      );
      r.on("timeout", () => {
        r.destroy(new Error(`no answer within ${String(timeoutMs)} ms`));
      });
      r.on("error", (err: Error) => {
        if (err instanceof ForbiddenAddressError || err.name === "ForbiddenAddressError") {
          settle({ kind: "refused_address", detail: err.message });
        } else {
          settle({ kind: "network_error", detail: err.message.slice(0, 300) });
        }
      });
      r.end(req.body);
    });
}
