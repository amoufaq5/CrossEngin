import { createServer, type IncomingMessage, type Server } from "node:http";

import type { TrackTraceAuthority } from "./track-trace-model.js";

/**
 * Local stand-ins for the three national track-and-trace systems (ADR-0543), for the tests and the
 * live verification. **They model what the reference transports send, not what the authorities
 * accept**: each checks the credential its transport presents and answers in the shape that
 * transport reads, which is exactly why a green run against them verifies the outbox and the drain
 * and says nothing about the real RSD, Tatmeen or EDA.
 */

export type FakeAuthorityMode = "accept" | "reject" | "unavailable";

export interface FakeAuthorityRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface FakeAuthority {
  readonly url: string;
  readonly requests: FakeAuthorityRequest[];
  mode: FakeAuthorityMode;
  close(): Promise<void>;
}

export interface FakeAuthorityOptions {
  readonly authority: TrackTraceAuthority;
  /** The credential the fake expects: a bearer token (EDA), an API key (Tatmeen), a password (RSD). */
  readonly secret: string;
  readonly port?: number;
}

function read(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

let counter = 0;

export async function startFakeAuthority(opts: FakeAuthorityOptions): Promise<FakeAuthority> {
  const requests: FakeAuthorityRequest[] = [];
  const state: { mode: FakeAuthorityMode } = { mode: "accept" };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await read(req);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
      requests.push({ method: req.method ?? "", path: req.url ?? "", headers, body });
      counter += 1;
      if (state.mode === "unavailable") {
        res
          .writeHead(503, { "content-type": "application/json" })
          .end(JSON.stringify({ message: "service unavailable" }));
        return;
      }
      if (opts.authority === "eda") {
        if (headers["authorization"] !== `Bearer ${opts.secret}`) {
          res
            .writeHead(401, { "content-type": "application/json" })
            .end(JSON.stringify({ message: "unauthorised" }));
          return;
        }
        if (state.mode === "reject" || !body.includes("urn:epcglobal:epcis:xsd:1")) {
          res.writeHead(400, { "content-type": "application/json" }).end(
            JSON.stringify({
              errors: [
                {
                  code: "EPCIS-VAL-001",
                  message: "readPoint must equal the shipment destination GLN",
                },
              ],
            }),
          );
          return;
        }
        res
          .writeHead(202, { "content-type": "application/json" })
          .end(JSON.stringify({ messageId: `eda-msg-${String(counter)}`, status: "RECEIVED" }));
        return;
      }
      if (opts.authority === "tatmeen") {
        if (headers["x-api-key"] !== opts.secret) {
          res
            .writeHead(401, { "content-type": "application/json" })
            .end(JSON.stringify({ message: "invalid API key" }));
          return;
        }
        if (state.mode === "reject" || !body.includes("EPCISDocument")) {
          res.writeHead(422, { "content-type": "application/json" }).end(
            JSON.stringify({
              errors: [{ code: "TTM-422", message: "unknown SGTIN for the declared GTIN" }],
            }),
          );
          return;
        }
        res.writeHead(202, { location: `/capture/ttm-${String(counter)}` }).end();
        return;
      }
      // RSD: SOAP 1.2, WS-Security UsernameToken.
      const fault = (code: string, text: string, status: number): void => {
        res
          .writeHead(status, { "content-type": "application/soap+xml" })
          .end(
            `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><soap:Fault>` +
              `<soap:Code><soap:Value>${code}</soap:Value></soap:Code><soap:Reason><soap:Text xml:lang="en">${text}</soap:Text></soap:Reason>` +
              `</soap:Fault></soap:Body></soap:Envelope>`,
          );
      };
      if (!body.includes(`<wsse:Password>${opts.secret}</wsse:Password>`)) {
        fault("soap:Sender", "authentication failed", 400);
        return;
      }
      if (state.mode === "reject") {
        fault("soap:Sender", "product is not in the sender's stock", 400);
        return;
      }
      res
        .writeHead(200, { "content-type": "application/soap+xml" })
        .end(
          `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><Response><NOTIFICATIONID>rsd-${String(counter)}</NOTIFICATIONID></Response></soap:Body></soap:Envelope>`,
        );
    })();
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests,
    get mode() {
      return state.mode;
    },
    set mode(m: FakeAuthorityMode) {
      state.mode = m;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
