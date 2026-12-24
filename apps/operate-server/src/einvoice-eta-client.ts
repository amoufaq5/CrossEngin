import type { FetchLike } from "./einvoice-clients.js";
import { scalarText, type EinvoiceMessage } from "./einvoice-model.js";

/**
 * The Egyptian Tax Authority's e-invoicing API, as its SDK publishes it (ADR-0545): the identity
 * service's OAuth 2.0 client-credentials token, document submission, a document's raw record (its
 * status and validation results), cancellation, and the document search used to recognise a submission
 * whose answer was lost. Injectable `fetch`, like the ZATCA and ASP clients, so the tests and the live
 * verification run against a local fake. **Nothing here was exercised against ETA's preproduction or
 * production system** — the paths, bodies and status codes are the SDK's documentation and its Postman
 * collection, read, not observed.
 *
 * The three-way answer of `einvoice-clients.ts` holds here too: an authority's decision about the
 * document (`accepted` / `rejected`) is kept apart from a fact about the transport (`unreachable`), and
 * a 401 or 403 is the second kind, because a refused credential says nothing about the invoice.
 */

export type EtaSubmissionAnswer =
  | {
      readonly kind: "accepted";
      readonly uuid: string;
      readonly longId: string | null;
      readonly submissionId: string | null;
    }
  | { readonly kind: "rejected"; readonly messages: readonly EinvoiceMessage[] }
  | { readonly kind: "unreachable"; readonly failure: string; readonly retryable: boolean };

/** ETA's document statuses, lower-cased: the SDK writes them both ways ("Valid", "valid"). */
export const ETA_DOCUMENT_STATUSES = [
  "submitted",
  "valid",
  "invalid",
  "rejected",
  "cancelled",
] as const;
export type EtaDocumentStatus = (typeof ETA_DOCUMENT_STATUSES)[number];

export type EtaStatusAnswer =
  | {
      readonly kind: "status";
      readonly status: EtaDocumentStatus;
      readonly messages: readonly EinvoiceMessage[];
      readonly longId: string | null;
    }
  | { readonly kind: "unreachable"; readonly failure: string; readonly retryable: boolean };

export type EtaCancelAnswer =
  | { readonly kind: "cancelled" }
  /** ETA refused the state change: `OperationPeriodOver`, `IncorrectState`, `ActiveReferencingDocuments`… */
  | { readonly kind: "refused"; readonly code: string; readonly message: string }
  | { readonly kind: "unreachable"; readonly failure: string; readonly retryable: boolean };

export interface EtaFoundDocument {
  readonly uuid: string;
  readonly longId: string | null;
  readonly submissionId: string | null;
  readonly status: EtaDocumentStatus | null;
}

/** The identity service refused the ERP system's credentials (or answered nothing usable). */
export class EtaIdentityRefused extends Error {
  constructor(
    readonly failure: string,
    readonly retryable: boolean,
  ) {
    super(`ETA's identity service did not issue a token: ${failure}`);
    this.name = "EtaIdentityRefused";
  }
}

export interface EtaClientCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** ETA's standard error object (`{code, message, target, details[]}`) as messages, details included. */
export function etaErrorMessages(error: unknown): EinvoiceMessage[] {
  const out: EinvoiceMessage[] = [];
  const walk = (e: unknown, depth: number): void => {
    if (depth > 4 || typeof e !== "object" || e === null) return;
    const o = e as Record<string, unknown>;
    const code = scalarText(o["code"] ?? o["errorCode"], "unstated").slice(0, 120);
    const target = scalarText(o["target"] ?? o["propertyPath"]);
    const message = scalarText(o["message"] ?? o["error"]).slice(0, 2000);
    if (message !== "" || code !== "unstated")
      out.push({
        level: "error",
        code,
        message: target !== "" ? `${target}: ${message}` : message,
      });
    const details = o["details"] ?? o["innerError"];
    if (Array.isArray(details)) for (const d of details) walk(d, depth + 1);
    else if (details !== undefined) walk(details, depth + 1);
  };
  walk(error, 0);
  return out;
}

function statusOf(value: unknown): EtaDocumentStatus | null {
  const s = scalarText(value).toLowerCase();
  return (ETA_DOCUMENT_STATUSES as readonly string[]).includes(s) ? (s as EtaDocumentStatus) : null;
}

const TOKEN_SKEW_MS = 60_000;

export class EtaClient {
  private token: { readonly value: string; readonly expiresAt: number } | null = null;

  constructor(
    private readonly apiBase: string,
    private readonly identityBase: string,
    private readonly credentials: EtaClientCredentials,
    private readonly fetch: FetchLike,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * A bearer token, reused until a minute before it expires (ETA issues them for an hour). The client
   * id and secret are sent as the SDK's Postman collection sends them, in the form body.
   */
  async accessToken(): Promise<string> {
    if (this.token !== null && this.token.expiresAt - TOKEN_SKEW_MS > this.now())
      return this.token.value;
    let res;
    try {
      res = await this.fetch(joinUrl(this.identityBase, "/connect/token"), {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: this.credentials.clientId,
          client_secret: this.credentials.clientSecret,
          scope: "InvoicingAPI",
        }).toString(),
      });
    } catch {
      throw new EtaIdentityRefused("identity_transport_error", true);
    }
    const body = parseJson(await res.text());
    if (res.status === 200 && typeof body?.["access_token"] === "string") {
      const ttl = typeof body["expires_in"] === "number" ? body["expires_in"] * 1000 : 3_600_000;
      this.token = { value: body["access_token"], expiresAt: this.now() + ttl };
      return this.token.value;
    }
    if (res.status === 400 || res.status === 401) {
      throw new EtaIdentityRefused(
        `identity_${scalarText(body?.["error"], `http_${res.status.toString()}`)}`,
        false,
      );
    }
    throw new EtaIdentityRefused(
      `identity_http_${res.status.toString()}`,
      res.status >= 500 || res.status === 429,
    );
  }

  private async call(
    method: string,
    path: string,
    body?: string,
  ): Promise<
    | { readonly status: number; readonly text: string }
    | { readonly failure: string; readonly retryable: boolean }
  > {
    let token: string;
    try {
      token = await this.accessToken();
    } catch (err) {
      if (err instanceof EtaIdentityRefused)
        return { failure: err.failure, retryable: err.retryable };
      throw err;
    }
    try {
      const res = await this.fetch(joinUrl(this.apiBase, path), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "accept-language": "en",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      });
      const text = await res.text();
      // An expired token answers 401: forget it so the next call logs in again.
      if (res.status === 401) this.token = null;
      return { status: res.status, text };
    } catch {
      return { failure: "transport_error", retryable: true };
    }
  }

  /**
   * Submits one signed document. The document goes into the submission **as its own JSON text**, not
   * re-serialised, because its signature is over the canonical form of the numbers as written.
   */
  async submit(documentJson: string, internalId: string): Promise<EtaSubmissionAnswer> {
    const r = await this.call(
      "POST",
      "/api/v1.0/documentsubmissions",
      `{"documents":[${documentJson}]}`,
    );
    if ("failure" in r) return { kind: "unreachable", failure: r.failure, retryable: r.retryable };
    const body = parseJson(r.text);
    if (r.status === 202 || r.status === 200) {
      const accepted = Array.isArray(body?.["acceptedDocuments"])
        ? (body["acceptedDocuments"] as Record<string, unknown>[])
        : [];
      const mine =
        accepted.find((d) => scalarText(d?.["internalId"]) === internalId) ?? accepted[0];
      if (mine !== undefined && scalarText(mine["uuid"]) !== "") {
        return {
          kind: "accepted",
          uuid: scalarText(mine["uuid"]),
          longId: scalarText(mine["longId"]).replace(/\s+/g, "") || null,
          submissionId: scalarText(body?.["submissionId"] ?? body?.["submissionUUID"]) || null,
        };
      }
      const rejected = Array.isArray(body?.["rejectedDocuments"])
        ? (body["rejectedDocuments"] as Record<string, unknown>[])
        : [];
      const why = rejected.flatMap((d) => etaErrorMessages(d?.["error"]));
      return {
        kind: "rejected",
        messages:
          why.length > 0
            ? why
            : [
                {
                  level: "error",
                  code: "rejected_without_reason",
                  message: "ETA did not accept the document and stated no reason",
                },
              ],
      };
    }
    // An identical payload within ten minutes: ETA asks the caller to wait (Retry-After), not to change it.
    if (
      r.status === 422 &&
      scalarText(
        (body?.["error"] as Record<string, unknown> | undefined)?.["code"] ?? body?.["code"],
      ) === "DuplicateSubmission"
    ) {
      return { kind: "unreachable", failure: "eta_duplicate_submission", retryable: true };
    }
    if (r.status === 400) {
      const messages = etaErrorMessages(body?.["error"] ?? body);
      return {
        kind: "rejected",
        messages:
          messages.length > 0
            ? messages
            : [
                {
                  level: "error",
                  code: "BadStructure",
                  message: "ETA refused the submission's structure",
                },
              ],
      };
    }
    if (r.status === 401 || r.status === 403)
      return {
        kind: "unreachable",
        failure: `eta_unauthorized_${r.status.toString()}`,
        retryable: false,
      };
    return {
      kind: "unreachable",
      failure: `eta_http_${r.status.toString()}`,
      retryable: r.status >= 500 || r.status === 429,
    };
  }

  /** A document's current status and its validation results (`GET /documents/{uuid}/raw`). */
  async status(uuid: string): Promise<EtaStatusAnswer> {
    const r = await this.call("GET", `/api/v1.0/documents/${encodeURIComponent(uuid)}/raw`);
    if ("failure" in r) return { kind: "unreachable", failure: r.failure, retryable: r.retryable };
    if (r.status !== 200) {
      return {
        kind: "unreachable",
        failure: `eta_http_${r.status.toString()}`,
        retryable: r.status >= 500 || r.status === 429 || r.status === 404,
      };
    }
    const body = parseJson(r.text);
    const status = statusOf(body?.["status"]);
    if (status === null)
      return { kind: "unreachable", failure: "eta_status_unreadable", retryable: true };
    const messages: EinvoiceMessage[] = [];
    const results = body?.["validationResults"] as Record<string, unknown> | undefined;
    const steps = results?.["validationSteps"];
    if (Array.isArray(steps)) {
      for (const step of steps as Record<string, unknown>[]) {
        if (
          statusOf(step?.["status"]) !== "invalid" &&
          scalarText(step?.["status"]).toLowerCase() !== "invalid"
        )
          continue;
        const errs = etaErrorMessages(step?.["error"]);
        messages.push(
          ...(errs.length > 0
            ? errs
            : [
                {
                  level: "error" as const,
                  code: scalarText(step?.["name"], "validation"),
                  message: "this validation step failed",
                },
              ]),
        );
      }
    }
    if (status === "rejected")
      messages.push({
        level: "error",
        code: "receiver_rejected",
        message: scalarText(body?.["documentStatusReason"], "the receiver rejected the document"),
      });
    return {
      kind: "status",
      status,
      messages,
      longId: scalarText(body?.["longId"]).replace(/\s+/g, "") || null,
    };
  }

  /** Cancels a document the issuer submitted (`PUT /documents/state/{uuid}/state`). */
  async cancel(uuid: string, reason: string): Promise<EtaCancelAnswer> {
    const r = await this.call(
      "PUT",
      `/api/v1.0/documents/state/${encodeURIComponent(uuid)}/state`,
      JSON.stringify({ status: "cancelled", reason }),
    );
    if ("failure" in r) return { kind: "unreachable", failure: r.failure, retryable: r.retryable };
    if (r.status === 200 || r.status === 204) return { kind: "cancelled" };
    const body = parseJson(r.text);
    if (r.status === 400 || r.status === 403 || r.status === 422) {
      const m = etaErrorMessages(body?.["error"] ?? body)[0];
      return {
        kind: "refused",
        code: m?.code ?? `http_${r.status.toString()}`,
        message: m?.message ?? "ETA refused the cancellation",
      };
    }
    return {
      kind: "unreachable",
      failure: `eta_http_${r.status.toString()}`,
      retryable: r.status >= 500 || r.status === 429,
    };
  }

  /**
   * A document this taxpayer submitted with `internalId`, searched over the submission window
   * [`from`, `to`] — how a retry learns that an earlier submission whose answer was lost did arrive.
   * Null when there is none or the search could not be made (the caller then submits).
   */
  async findSubmitted(
    internalId: string,
    from: Date,
    to: Date,
  ): Promise<EtaFoundDocument | null | "unreachable"> {
    const q = new URLSearchParams({
      submissionDateFrom: from.toISOString().slice(0, 19),
      submissionDateTo: to.toISOString().slice(0, 19),
      direction: "Sent",
      internalID: internalId,
      pageSize: "10",
    });
    const r = await this.call("GET", `/api/v1.0/documents/search?${q.toString()}`);
    if ("failure" in r || r.status !== 200) return "unreachable";
    const body = parseJson(r.text);
    const list = Array.isArray(body?.["result"])
      ? (body["result"] as Record<string, unknown>[])
      : [];
    // An invalid one is not the document: a resubmission after ETA found it invalid is a new document.
    const hit = list.find(
      (d) => scalarText(d?.["internalId"]) === internalId && statusOf(d?.["status"]) !== "invalid",
    );
    if (hit === undefined) return null;
    return {
      uuid: scalarText(hit["uuid"]),
      longId: scalarText(hit["longId"]).replace(/\s+/g, "") || null,
      submissionId: scalarText(hit["submissionUUID"]) || null,
      status: statusOf(hit["status"]),
    };
  }
}
