import type {
  TrackTraceAuthority,
  TrackTraceConnection,
  TrackTraceCredentials,
  TrackTraceEvent,
  TrackTraceMessage,
} from "./track-trace-model.js";
import { RSD_SERVICE_FOR_KIND } from "./track-trace-epcis.js";

/**
 * One submission to one national track-and-trace system (ADR-0543), behind a seam so the drain
 * does not know which scheme it is talking to and the tests and the live run can stand a fake
 * authority in front of it.
 *
 * **None of the three reference transports has been verified against the real authority.** What
 * each is built from:
 *
 * - **EDA (Egypt)** — the EDA's published *XML Commissioning, Packing, and Shipping in Masar B2B
 *   EPCIS Events* (EDREX:NP.CIP.011/2026) documents the dashboard upload: `POST` the EPCIS XML with
 *   `Authorization: Bearer <token>` and `Content-Type: application/xml`, answered `202` with
 *   `{messageId, status: "RECEIVED"}`. This transport does exactly that to the configured endpoint.
 *   The document's B2B gateway wraps the same XML in SOAP 1.2 and its address is not published.
 * - **Tatmeen (UAE)** — no public specification. Integrators describe EPCIS events submitted with an
 *   API key and a user name and password issued in Tatmeen; this transport sends EPCIS 2.0 JSON-LD
 *   to the configured endpoint as the GS1 EPCIS 2.0 capture interface takes it (`202` and a
 *   `Location` for the capture job), with the API key in `x-api-key` and basic credentials.
 * - **RSD (Saudi Arabia)** — SFDA's DTTS integration guide (v2.1) describes SOAP 1.2 services
 *   authenticated by user name and password; its WSDLs are issued only to registered stakeholders.
 *   This transport posts a SOAP 1.2 envelope with a WS-Security `UsernameToken` to
 *   `<endpoint>/<Service>`, and reads a SOAP fault as the authority's refusal.
 *
 * A transport never logs, never puts a credential in a message, and answers one of three things:
 * the authority **accepted** the event, **rejected** its content (retrying will not help), or was
 * **not reached** / answered with a transient failure (the drain retries with backoff).
 */
export type TrackTraceSubmission =
  | {
      readonly kind: "accepted";
      readonly reference: string | null;
      readonly messages: readonly TrackTraceMessage[];
    }
  | { readonly kind: "rejected"; readonly messages: readonly TrackTraceMessage[] }
  | { readonly kind: "retry"; readonly messages: readonly TrackTraceMessage[] };

export interface TrackTraceSubmitInput {
  readonly connection: TrackTraceConnection;
  readonly credentials: TrackTraceCredentials;
  readonly event: TrackTraceEvent;
}

export interface TrackTraceTransport {
  readonly authority: TrackTraceAuthority;
  /** Whether this transport's request shape is taken from a published specification. */
  readonly specification: "published" | "unpublished";
  submit(input: TrackTraceSubmitInput): Promise<TrackTraceSubmission>;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

const TIMEOUT_MS = 30_000;
const MAX_MESSAGE = 500;

function clip(s: string): string {
  return s.length > MAX_MESSAGE ? `${s.slice(0, MAX_MESSAGE)}…` : s;
}

/** An HTTP status, read as the drain's three answers: 408, 429 and 5xx are worth retrying. */
export function classifyHttpStatus(status: number): "accepted" | "rejected" | "retry" {
  if (status >= 200 && status < 300) return "accepted";
  if (status === 408 || status === 429 || status >= 500) return "retry";
  return "rejected";
}

/** The authority's own messages from a JSON body, if it has any (`errors`, `messages`, `message`). */
export function messagesFromJson(
  body: string,
  level: TrackTraceMessage["level"],
): readonly TrackTraceMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object") return [];
  const o = parsed as Record<string, unknown>;
  const list = Array.isArray(o["errors"])
    ? o["errors"]
    : Array.isArray(o["messages"])
      ? o["messages"]
      : null;
  if (list !== null) {
    return list.slice(0, 50).map((m: unknown) => {
      const e = (m ?? {}) as Record<string, unknown>;
      return {
        level,
        code: clip(
          typeof e["code"] === "string" || typeof e["code"] === "number"
            ? String(e["code"])
            : "authority",
        ),
        message: clip(typeof e["message"] === "string" ? e["message"] : JSON.stringify(m)),
      };
    });
  }
  if (typeof o["message"] === "string")
    return [
      {
        level,
        code: typeof o["code"] === "string" ? clip(o["code"]) : "authority",
        message: clip(o["message"]),
      },
    ];
  return [];
}

function unreached(err: unknown): TrackTraceSubmission {
  const name = err instanceof Error ? err.name : "Error";
  return {
    kind: "retry",
    messages: [
      {
        level: "error",
        code: "authority_unreachable",
        message:
          name === "AbortError" || name === "TimeoutError"
            ? "the authority did not answer in time"
            : "the authority could not be reached",
      },
    ],
  };
}

async function post(
  fetchFn: FetchLike,
  url: string,
  headers: Record<string, string>,
  body: string,
) {
  return fetchFn(url, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

function basic(credentials: TrackTraceCredentials): Record<string, string> {
  if (credentials.username === undefined || credentials.password === undefined) return {};
  return {
    authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`,
  };
}

function missing(what: string): TrackTraceSubmission {
  return {
    kind: "rejected",
    messages: [
      {
        level: "error",
        code: "credentials_incomplete",
        message: `the connection has no ${what}; connect the authority again`,
      },
    ],
  };
}

/** EDA: bare EPCIS 1.2 XML, bearer token, `202 {messageId}`. Shape published; endpoint not verified. */
export function edaTransport(fetchFn: FetchLike): TrackTraceTransport {
  return {
    authority: "eda",
    specification: "published",
    async submit({ connection, credentials, event }) {
      if (credentials.token === undefined) return missing("bearer token");
      try {
        const res = await post(
          fetchFn,
          connection.endpoint,
          {
            authorization: `Bearer ${credentials.token}`,
            "content-type": "application/xml",
            accept: "application/json",
          },
          event.payload,
        );
        const body = await res.text();
        const verdict = classifyHttpStatus(res.status);
        if (verdict === "accepted") {
          let reference: string | null = null;
          try {
            const j = JSON.parse(body) as Record<string, unknown>;
            if (typeof j["messageId"] === "string") reference = clip(j["messageId"]);
          } catch {
            reference = null;
          }
          return {
            kind: "accepted",
            reference,
            messages: [
              { level: "info", code: `http_${res.status}`, message: "received by the authority" },
            ],
          };
        }
        const messages = messagesFromJson(body, "error");
        return {
          kind: verdict,
          messages:
            messages.length > 0
              ? messages
              : [
                  {
                    level: "error",
                    code: `http_${res.status}`,
                    message: clip(body.trim()) || `the authority answered ${res.status}`,
                  },
                ],
        };
      } catch (err) {
        return unreached(err);
      }
    },
  };
}

/** Tatmeen: EPCIS 2.0 JSON-LD, API key plus basic credentials, `202` + `Location`. Unpublished. */
export function tatmeenTransport(fetchFn: FetchLike): TrackTraceTransport {
  return {
    authority: "tatmeen",
    specification: "unpublished",
    async submit({ connection, credentials, event }) {
      if (credentials.apiKey === undefined) return missing("API key");
      try {
        const res = await post(
          fetchFn,
          connection.endpoint,
          {
            "x-api-key": credentials.apiKey,
            ...basic(credentials),
            "content-type": "application/ld+json",
            "gs1-epcis-version": "2.0.0",
            accept: "application/json",
          },
          event.payload,
        );
        const body = await res.text();
        const verdict = classifyHttpStatus(res.status);
        if (verdict === "accepted") {
          const location = res.headers.get("location");
          return {
            kind: "accepted",
            reference: location === null ? null : clip(location),
            messages: [
              { level: "info", code: `http_${res.status}`, message: "captured by the authority" },
            ],
          };
        }
        const messages = messagesFromJson(body, "error");
        return {
          kind: verdict,
          messages:
            messages.length > 0
              ? messages
              : [
                  {
                    level: "error",
                    code: `http_${res.status}`,
                    message: clip(body.trim()) || `the authority answered ${res.status}`,
                  },
                ],
        };
      } catch (err) {
        return unreached(err);
      }
    },
  };
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Wraps an RSD operation in SOAP 1.2 with a WS-Security `UsernameToken`. Exported for the fakes. */
export function rsdEnvelope(operation: string, username: string, password: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"' +
    ' xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">' +
    `<soap:Header><wsse:Security><wsse:UsernameToken><wsse:Username>${xmlEscape(username)}</wsse:Username>` +
    `<wsse:Password>${xmlEscape(password)}</wsse:Password></wsse:UsernameToken></wsse:Security></soap:Header>` +
    `<soap:Body>${operation}</soap:Body></soap:Envelope>`
  );
}

function xmlText(body: string, localName: string): string | null {
  const m = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${localName}[^>]*>([^<]*)</(?:[A-Za-z0-9_-]+:)?${localName}>`,
  ).exec(body);
  return m === null ? null : m[1]!.trim();
}

/** RSD: SOAP 1.2, WS-Security user name and password. Request shape not verified against SFDA. */
export function rsdTransport(fetchFn: FetchLike): TrackTraceTransport {
  return {
    authority: "rsd",
    specification: "unpublished",
    async submit({ connection, credentials, event }) {
      if (credentials.username === undefined || credentials.password === undefined)
        return missing("user name and password");
      const service = RSD_SERVICE_FOR_KIND[event.eventKind];
      const url = `${connection.endpoint.replace(/\/+$/, "")}/${service}`;
      try {
        const res = await post(
          fetchFn,
          url,
          { "content-type": `application/soap+xml; charset=utf-8; action="${service}"` },
          rsdEnvelope(event.payload, credentials.username, credentials.password),
        );
        const body = await res.text();
        const fault = /<(?:[A-Za-z0-9_-]+:)?Fault[\s>]/.test(body);
        if (fault) {
          const code = xmlText(body, "Value") ?? "soap_fault";
          const reason = xmlText(body, "Text") ?? "the authority answered with a fault";
          // A SOAP 1.2 `Sender` fault is the content; a `Receiver` fault is the service.
          const kind =
            /Receiver/.test(code) || (res.status >= 500 && !/Sender/.test(code))
              ? "retry"
              : "rejected";
          return { kind, messages: [{ level: "error", code: clip(code), message: clip(reason) }] };
        }
        const verdict = classifyHttpStatus(res.status);
        if (verdict === "accepted") {
          const reference = xmlText(body, "NOTIFICATIONID") ?? xmlText(body, "NotificationId");
          return {
            kind: "accepted",
            reference,
            messages: [
              { level: "info", code: `http_${res.status}`, message: "accepted by the authority" },
            ],
          };
        }
        return {
          kind: verdict,
          messages: [
            {
              level: "error",
              code: `http_${res.status}`,
              message: `the authority answered ${res.status}`,
            },
          ],
        };
      } catch (err) {
        return unreached(err);
      }
    },
  };
}

/** The reference transports, one per authority: a total map. */
export function referenceTransports(
  fetchFn: FetchLike,
): Readonly<Record<TrackTraceAuthority, TrackTraceTransport>> {
  return {
    rsd: rsdTransport(fetchFn),
    tatmeen: tatmeenTransport(fetchFn),
    eda: edaTransport(fetchFn),
  };
}
