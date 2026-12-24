import { scalarText, type EinvoiceMessage, type ZatcaCsidCredentials } from "./einvoice-model.js";

/**
 * The two outside parties an e-invoice is sent to: ZATCA's FATOORA API (ADR-0530) and a UAE accredited
 * service provider (ADR-0531). Both take an injectable `fetch`, so the tests and the live verification
 * run against local fakes; **nothing here was exercised against ZATCA or a real ASP**.
 *
 * Every answer is one of three kinds, and the split is the whole contract: `accepted` and `rejected`
 * are the authority's decision about the document, while `unreachable` is a fact about the transport —
 * a timeout, a 5xx, a 429, or credentials the authority refused — after which the document stays
 * pending and is submitted again unchanged. A 401 is in the third kind and not the second on purpose:
 * it says nothing about the invoice, and rejecting the invoice for it would make the seller issue a
 * credit note for a configuration fault.
 */

export type SubmissionAnswer =
  | {
      readonly kind: "accepted";
      readonly messages: readonly EinvoiceMessage[];
      /** ZATCA's cleared document (base64-decoded XML text), for a clearance; null otherwise. */
      readonly authorityXml: string | null;
    }
  | { readonly kind: "rejected"; readonly messages: readonly EinvoiceMessage[] }
  | { readonly kind: "unreachable"; readonly failure: string; readonly retryable: boolean }
  /** ZATCA answered 303: clearance is switched off, so the document must be reported instead. */
  | { readonly kind: "clearance_deactivated" };

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  readonly status: number;
  text(): Promise<string>;
}>;

const ZATCA_ACCEPT_VERSION = "V2";

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

function basic(cred: ZatcaCsidCredentials): string {
  return `Basic ${Buffer.from(`${cred.binarySecurityToken}:${cred.secret}`).toString("base64")}`;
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

/** ZATCA's `validationResults` as messages: errors, then warnings, then information. */
export function zatcaMessages(body: Record<string, unknown> | null): EinvoiceMessage[] {
  const results = (body?.["validationResults"] ?? null) as Record<string, unknown> | null;
  const out: EinvoiceMessage[] = [];
  const take = (key: string, level: EinvoiceMessage["level"]): void => {
    const list = results?.[key];
    if (!Array.isArray(list)) return;
    for (const m of list) {
      const o = (m ?? {}) as Record<string, unknown>;
      out.push({
        level,
        code: scalarText(o["code"] ?? o["category"], "unstated").slice(0, 120),
        message: scalarText(o["message"]).slice(0, 2000),
      });
    }
  };
  take("errorMessages", "error");
  take("warningMessages", "warning");
  take("infoMessages", "info");
  // A 4xx answered with a bare error body (no validationResults) still names its reason.
  if (out.length === 0 && Array.isArray(body?.["errors"])) {
    for (const e of body["errors"] as unknown[]) {
      const o = (e ?? {}) as Record<string, unknown>;
      out.push({
        level: "error",
        code: scalarText(o["code"], "unstated"),
        message: scalarText(o["message"]),
      });
    }
  }
  return out;
}

export interface ZatcaInvoiceSubmission {
  readonly invoiceHash: string;
  readonly uuid: string;
  /** The signed document, as UTF-8 XML text; base64-encoded for the wire here. */
  readonly xml: string;
}

export interface CsidIssued {
  readonly credentials: ZatcaCsidCredentials;
  /** The certificate the token carries, base64 DER — ZATCA's token is base64 of that text. */
  readonly certificate: string;
}

export class ZatcaApiRefused extends Error {
  constructor(
    readonly status: number,
    readonly messages: readonly EinvoiceMessage[],
  ) {
    super(
      `ZATCA refused the request (${status.toString()})${messages.length > 0 ? `: ${messages.map((m) => m.code).join(", ")}` : ""}`,
    );
    this.name = "ZatcaApiRefused";
  }
}

/**
 * ZATCA's e-invoicing API (Developer Portal "FATOORA" API, version V2), as this platform understood it
 * from ZATCA's published Developer Portal manual and the XML implementation standard: the compliance
 * and production CSID calls, the compliance check, reporting and clearance. The base URL is the unit's
 * `endpoint`, so each portal environment is a different base and never a flag.
 */
export class ZatcaClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetch: FetchLike,
  ) {}

  private headers(extra: Record<string, string>): Record<string, string> {
    return {
      "Accept-Version": ZATCA_ACCEPT_VERSION,
      "Accept-Language": "en",
      "Content-Type": "application/json",
      Accept: "application/json",
      ...extra,
    };
  }

  /** `POST /compliance`: a compliance CSID for a CSR, authorised by a one-time password from the portal. */
  async complianceCsid(csrBase64: string, otp: string): Promise<CsidIssued> {
    const res = await this.fetch(joinUrl(this.baseUrl, "/compliance"), {
      method: "POST",
      headers: this.headers({ OTP: otp }),
      body: JSON.stringify({ csr: csrBase64 }),
    });
    return this.csid(res.status, await res.text());
  }

  /** `POST /production/csids`: the production CSID, authorised by the compliance CSID. */
  async productionCsid(compliance: ZatcaCsidCredentials): Promise<CsidIssued> {
    const res = await this.fetch(joinUrl(this.baseUrl, "/production/csids"), {
      method: "POST",
      headers: this.headers({ Authorization: basic(compliance) }),
      body: JSON.stringify({ compliance_request_id: compliance.requestId ?? "" }),
    });
    return this.csid(res.status, await res.text());
  }

  /**
   * `PATCH /production/csids`: a **renewed** production CSID for a new CSR (ADR-0539), authorised by
   * the unit's current production CSID and a fresh one-time password from the portal. Built from the
   * flow ZATCA's portal manual describes and the shape other integrations use (the current PCSID as
   * Basic auth, `OTP` as a header, `{csr}` as the body); **not exercised against ZATCA**. The answer
   * has the production CSID's shape, so it is read by the same parser.
   */
  async renewProductionCsid(
    current: ZatcaCsidCredentials,
    csrBase64: string,
    otp: string,
  ): Promise<CsidIssued> {
    const res = await this.fetch(joinUrl(this.baseUrl, "/production/csids"), {
      method: "PATCH",
      headers: this.headers({ Authorization: basic(current), OTP: otp }),
      body: JSON.stringify({ csr: csrBase64 }),
    });
    return this.csid(res.status, await res.text());
  }

  private csid(status: number, text: string): CsidIssued {
    const body = parseJson(text);
    if (status !== 200 || body === null) throw new ZatcaApiRefused(status, zatcaMessages(body));
    const token = body["binarySecurityToken"];
    const secret = body["secret"];
    if (typeof token !== "string" || typeof secret !== "string")
      throw new ZatcaApiRefused(status, []);
    const requestId = body["requestID"];
    return {
      credentials: {
        binarySecurityToken: token,
        secret,
        requestId:
          typeof requestId === "string" || typeof requestId === "number" ? String(requestId) : null,
      },
      certificate: Buffer.from(token, "base64").toString("utf8").trim(),
    };
  }

  /** `POST /compliance/invoices`: one of the sample documents a unit must pass before going live. */
  async complianceCheck(
    cred: ZatcaCsidCredentials,
    doc: ZatcaInvoiceSubmission,
  ): Promise<SubmissionAnswer> {
    return this.submit("/compliance/invoices", cred, doc, {});
  }

  /** `POST /invoices/reporting/single`: a simplified document, within 24 hours of issue. */
  async report(cred: ZatcaCsidCredentials, doc: ZatcaInvoiceSubmission): Promise<SubmissionAnswer> {
    return this.submit("/invoices/reporting/single", cred, doc, { "Clearance-Status": "0" });
  }

  /** `POST /invoices/clearance/single`: a standard document, before it is given to the buyer. */
  async clear(cred: ZatcaCsidCredentials, doc: ZatcaInvoiceSubmission): Promise<SubmissionAnswer> {
    return this.submit("/invoices/clearance/single", cred, doc, { "Clearance-Status": "1" });
  }

  private async submit(
    path: string,
    cred: ZatcaCsidCredentials,
    doc: ZatcaInvoiceSubmission,
    extra: Record<string, string>,
  ): Promise<SubmissionAnswer> {
    let res: { readonly status: number; text(): Promise<string> };
    try {
      res = await this.fetch(joinUrl(this.baseUrl, path), {
        method: "POST",
        headers: this.headers({ Authorization: basic(cred), ...extra }),
        body: JSON.stringify({
          invoiceHash: doc.invoiceHash,
          uuid: doc.uuid,
          invoice: Buffer.from(doc.xml, "utf8").toString("base64"),
        }),
      });
    } catch {
      return { kind: "unreachable", failure: "transport_error", retryable: true };
    }
    const text = await res.text().catch(() => "");
    const body = parseJson(text);
    if (res.status === 303) return { kind: "clearance_deactivated" };
    if (res.status === 200 || res.status === 202) {
      const cleared = body?.["clearedInvoice"];
      const status = scalarText(body?.["clearanceStatus"] ?? body?.["reportingStatus"]);
      if (status === "NOT_CLEARED" || status === "NOT_REPORTED")
        return { kind: "rejected", messages: zatcaMessages(body) };
      return {
        kind: "accepted",
        messages: zatcaMessages(body),
        authorityXml:
          typeof cleared === "string" ? Buffer.from(cleared, "base64").toString("utf8") : null,
      };
    }
    if (res.status === 400) return { kind: "rejected", messages: zatcaMessages(body) };
    if (res.status === 401 || res.status === 403)
      return {
        kind: "unreachable",
        failure: `authority_unauthorized_${res.status.toString()}`,
        retryable: false,
      };
    return {
      kind: "unreachable",
      failure: `authority_http_${res.status.toString()}`,
      retryable: res.status >= 500 || res.status === 429,
    };
  }
}

/**
 * How a UAE document reaches the buyer's corner of the Peppol network: through the seller's accredited
 * service provider (ADR-0531). The FTA does not define one ASP API — each provider publishes its own —
 * so this is an adapter seam, and `ReferenceAspTransport` is the one adapter this repository ships: a
 * small documented protocol the local fake implements, which a real ASP's adapter replaces.
 */
export interface AspTransport {
  submit(input: {
    readonly documentUuid: string;
    readonly documentNumber: string;
    readonly xml: string;
    readonly token: string;
  }): Promise<SubmissionAnswer>;
}

/**
 * The reference protocol: `POST {endpoint}/documents` with the PINT AE XML as the body, a bearer token,
 * and the document's UUID in `Idempotency-Key` so a retry after a lost answer is not a second document.
 * 200/201/202 accepted; 400/422 rejected with `{messages:[{code,message}]}`; anything else retried.
 */
export class ReferenceAspTransport implements AspTransport {
  constructor(
    private readonly endpoint: string,
    private readonly fetch: FetchLike,
  ) {}

  async submit(input: {
    readonly documentUuid: string;
    readonly documentNumber: string;
    readonly xml: string;
    readonly token: string;
  }): Promise<SubmissionAnswer> {
    let res: { readonly status: number; text(): Promise<string> };
    try {
      res = await this.fetch(joinUrl(this.endpoint, "/documents"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.token}`,
          "Content-Type": "application/xml",
          Accept: "application/json",
          "Idempotency-Key": input.documentUuid,
          "X-Document-Number": input.documentNumber,
        },
        body: input.xml,
      });
    } catch {
      return { kind: "unreachable", failure: "transport_error", retryable: true };
    }
    const body = parseJson(await res.text().catch(() => ""));
    const messages: EinvoiceMessage[] = Array.isArray(body?.["messages"])
      ? (body["messages"] as unknown[]).map((m) => {
          const o = (m ?? {}) as Record<string, unknown>;
          const level = o["level"] === "warning" || o["level"] === "info" ? o["level"] : "error";
          return {
            level,
            code: scalarText(o["code"], "unstated").slice(0, 120),
            message: scalarText(o["message"]).slice(0, 2000),
          };
        })
      : [];
    if (res.status >= 200 && res.status < 300)
      return { kind: "accepted", messages, authorityXml: null };
    if (res.status === 400 || res.status === 422) return { kind: "rejected", messages };
    if (res.status === 401 || res.status === 403)
      return {
        kind: "unreachable",
        failure: `asp_unauthorized_${res.status.toString()}`,
        retryable: false,
      };
    return {
      kind: "unreachable",
      failure: `asp_http_${res.status.toString()}`,
      retryable: res.status >= 500 || res.status === 429,
    };
  }
}
