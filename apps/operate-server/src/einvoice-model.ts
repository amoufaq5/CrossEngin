import { X509Certificate } from "node:crypto";

import {
  aeadOpen,
  aeadSeal,
  ColumnSecretRefused,
  deriveEinvoiceSealingKey,
  parseEinvoiceSecret,
} from "@crossengin/crypto";

/**
 * The vocabulary of e-invoicing (ADR-0530 for Saudi Arabia, ADR-0531 for the UAE), shared by the
 * store, the service, the routes and the guard, and named by the catalog's CHECKs through
 * `pg-value-set-domains.ts` — so the table and the code cannot come to admit different values.
 */

export const EINVOICE_JURISDICTIONS = ["SA", "AE", "EG"] as const;
export type EinvoiceJurisdiction = (typeof EINVOICE_JURISDICTIONS)[number];

/**
 * Which ZATCA portal environment a Saudi unit is onboarded against — `sandbox` (developer portal),
 * `simulation` (the taxpayer's own simulation portal) or `production`. A UAE unit names its ASP's.
 * Each Saudi environment issues certificates under a different template (`TSTZATCA-` / `PREZATCA-` /
 * `ZATCA-Code-Signing`), so a unit cannot move between them: it is re-onboarded.
 */
export const EINVOICE_ENVIRONMENTS = ["sandbox", "simulation", "production"] as const;
export type EinvoiceEnvironment = (typeof EINVOICE_ENVIRONMENTS)[number];

/** `onboarding` holds a compliance CSID only; `active` a production CSID (or, in the UAE, an ASP). */
export const EINVOICE_UNIT_STATUSES = ["onboarding", "active", "retired"] as const;
export type EinvoiceUnitStatus = (typeof EINVOICE_UNIT_STATUSES)[number];

/** `eta` is an Egyptian Tax Authority e-document (ADR-0545). */
export const EINVOICE_DOCUMENT_KINDS = [
  "zatca_standard",
  "zatca_simplified",
  "pint_ae",
  "eta",
] as const;
export type EinvoiceDocumentKind = (typeof EINVOICE_DOCUMENT_KINDS)[number];

/** `debit_note`: ZATCA type 383 (ADR-0539) and ETA type D (ADR-0545), both from `Invoice.document_type`. */
export const EINVOICE_DOCUMENT_TYPES = ["invoice", "credit_note", "debit_note"] as const;
export type EinvoiceDocumentType = (typeof EINVOICE_DOCUMENT_TYPES)[number];

/**
 * Where one e-invoice stands. `pending` is built (and, in Saudi Arabia, signed and chained) and not
 * yet answered by its authority — clearance unreachable, reporting not yet due, or the ASP not yet
 * reached. The three accepting outcomes are named by what the authority did, because what the buyer
 * may be given differs: a cleared standard invoice is the authority's document, a reported simplified
 * one is this platform's.
 *
 * Egypt (ADR-0545) adds three: `submitted` (ETA accepted the document for validation and assigned its
 * UUID; validation is asynchronous), `valid` (ETA validated it) and `cancelled` (the issuer cancelled it
 * at ETA inside the cancellation window). ETA's `invalid`, and a submission ETA refused outright, are
 * `rejected`, as an authority's refusal is everywhere else.
 */
export const EINVOICE_DOCUMENT_STATUSES = [
  "pending",
  "cleared",
  "reported",
  "accepted",
  "rejected",
  "submitted",
  "valid",
  "cancelled",
] as const;
export type EinvoiceDocumentStatus = (typeof EINVOICE_DOCUMENT_STATUSES)[number];

/**
 * Whether an e-invoice in this status lets its ERP document be sent to the buyer. The rule ZATCA's
 * clearance model is: a standard invoice is not an invoice until it is cleared, so only `cleared`
 * admits one; a simplified invoice is issued at signing and reported afterwards, and a UAE invoice is
 * issued and then transmitted, so every status but `rejected` admits those.
 */
export function statusAdmitsSending(
  kind: EinvoiceDocumentKind,
  status: EinvoiceDocumentStatus,
): boolean {
  if (status === "rejected") return false;
  if (kind === "zatca_standard") return status === "cleared";
  // An Egyptian document is an invoice once ETA has validated it (ADR-0545); `submitted` is ETA's
  // validation still running, and `cancelled` is a document the issuer withdrew.
  if (kind === "eta") return status === "valid";
  return true;
}

/** One message an authority (or this platform's own validation) returned about a document. */
export interface EinvoiceMessage {
  readonly level: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
}

export interface EinvoiceUnit {
  readonly tenantId: string;
  readonly unitId: string;
  readonly jurisdiction: EinvoiceJurisdiction;
  readonly environment: EinvoiceEnvironment;
  readonly status: EinvoiceUnitStatus;
  readonly endpoint: string;
  readonly egsSerial: string | null;
  /** The issued certificate, base64 DER — public. */
  readonly certificate: string | null;
  readonly privateKeySealed: string | null;
  readonly complianceTokenSealed: string | null;
  readonly productionTokenSealed: string | null;
  readonly aspCredentialsSealed: string | null;
  readonly lastIcv: number;
  readonly lastInvoiceHash: string;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EinvoiceDocument {
  readonly tenantId: string;
  readonly documentId: string;
  readonly unitId: string;
  readonly sourceId: string;
  readonly sourceNumber: string;
  readonly documentKind: EinvoiceDocumentKind;
  readonly documentType: EinvoiceDocumentType;
  readonly icv: number | null;
  readonly documentUuid: string;
  readonly previousInvoiceHash: string | null;
  readonly invoiceHash: string | null;
  readonly documentXml: string;
  readonly authorityXml: string | null;
  readonly qr: string | null;
  readonly status: EinvoiceDocumentStatus;
  readonly messages: readonly EinvoiceMessage[];
  readonly attempts: number;
  readonly lastAttemptAt: string | null;
  readonly lastFailure: string | null;
  readonly reportDeadlineAt: string | null;
  readonly decidedAt: string | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  /** ETA's own UUID for the document, once ETA accepted it (ADR-0545); null otherwise. */
  readonly authorityUuid: string | null;
  readonly authorityLongId: string | null;
  readonly submissionId: string | null;
}

/** ZATCA's credential pair for one CSID: the certificate token and the API secret (Basic auth). */
export interface ZatcaCsidCredentials {
  readonly binarySecurityToken: string;
  readonly secret: string;
  /** The compliance request id ZATCA returns, which the production CSID request names. */
  readonly requestId: string | null;
}

/** An ASP's API credential (ADR-0531): a bearer token, as the reference adapter presents it. */
export interface AspCredentials {
  readonly token: string;
}

// ── Certificate expiry (ADR-0539) ────────────────────────────────────────────────────────────────

/** How many days before a unit's certificate expires the platform starts saying so. */
export const EINVOICE_CERTIFICATE_WARN_DAYS = 30;

export type EinvoiceCertificateState = "valid" | "expiring" | "expired";

export interface EinvoiceCertificateStanding {
  /** The certificate's `notAfter`, as an ISO instant. */
  readonly notAfter: string;
  /** Whole days from `now` to `notAfter`, rounded down; negative once it has passed. */
  readonly daysLeft: number;
  readonly state: EinvoiceCertificateState;
}

/**
 * When a unit's certificate stops being usable, read from the certificate itself — never from a
 * column, because the one fact that decides it is inside the document ZATCA issued. `null` for a unit
 * with no certificate (a UAE unit, or one still onboarding) and for one that cannot be parsed: an
 * unreadable certificate has no expiry to report, and the stamp that needs it refuses on its own.
 */
export function einvoiceCertificateStanding(
  certificate: string | null,
  now: Date,
  warnDays: number = EINVOICE_CERTIFICATE_WARN_DAYS,
): EinvoiceCertificateStanding | null {
  if (certificate === null) return null;
  let notAfterMs: number;
  try {
    const body = certificate.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
    notAfterMs = Date.parse(new X509Certificate(Buffer.from(body, "base64")).validTo);
  } catch {
    return null;
  }
  if (!Number.isFinite(notAfterMs)) return null;
  const daysLeft = Math.floor((notAfterMs - now.getTime()) / 86_400_000);
  const state: EinvoiceCertificateState =
    notAfterMs <= now.getTime() ? "expired" : daysLeft < warnDays ? "expiring" : "valid";
  return { notAfter: new Date(notAfterMs).toISOString(), daysLeft, state };
}

// ── Sealing ─────────────────────────────────────────────────────────────────────────────────────

export const EINVOICE_SECRET_VAR = "EINVOICE_SECRET";

/** The fields that are sealed, each its own associated-data label. */
export const EINVOICE_SEALED_FIELDS = [
  "private_key",
  "compliance_token",
  "production_token",
  "asp_credentials",
] as const;
export type EinvoiceSealedField = (typeof EINVOICE_SEALED_FIELDS)[number];

const AAD_TAG = "crossengin.einvoice-secret.v1";

/**
 * The associated data binds a sealed value to its tenant, its unit **and its field**, so a private key
 * copied into another unit's row, or into the token column, does not open there.
 */
function aadFor(tenantId: string, unitId: string, field: EinvoiceSealedField): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([AAD_TAG, tenantId, unitId, field]));
}

export function sealEinvoiceSecret(
  secret: Uint8Array,
  tenantId: string,
  unitId: string,
  field: EinvoiceSealedField,
  plaintext: string,
): string {
  const sealed = aeadSeal(
    deriveEinvoiceSealingKey(secret, tenantId),
    new TextEncoder().encode(plaintext),
    aadFor(tenantId, unitId, field),
  );
  return Buffer.from(sealed).toString("base64url");
}

/**
 * A stored secret that does not open under the current `EINVOICE_SECRET`. A deployment fault — the
 * variable changed, or the row was edited — and never something the caller did; the message names the
 * remedy and never a value.
 */
export class EinvoiceSecretUnopenable extends Error {
  constructor(
    readonly tenantId: string,
    readonly unitId: string,
    readonly field: EinvoiceSealedField,
  ) {
    super(
      `e-invoicing unit ${unitId}'s ${field} does not open under the current ${EINVOICE_SECRET_VAR}; ` +
        "if the variable was changed, restore it, or onboard the unit again",
    );
    this.name = "EinvoiceSecretUnopenable";
  }
}

export function openEinvoiceSecret(
  secret: Uint8Array,
  tenantId: string,
  unitId: string,
  field: EinvoiceSealedField,
  sealed: string,
): string {
  const opened = aeadOpen(
    deriveEinvoiceSealingKey(secret, tenantId),
    Buffer.from(sealed, "base64url"),
    aadFor(tenantId, unitId, field),
  );
  if (opened === null) throw new EinvoiceSecretUnopenable(tenantId, unitId, field);
  return new TextDecoder().decode(opened);
}

export type EinvoiceSecretResolution =
  | { readonly ok: true; readonly secret: Uint8Array }
  | {
      readonly ok: false;
      readonly refusal: "secret_absent" | "secret_refused";
      readonly detail: string;
    };

/**
 * `EINVOICE_SECRET` from the environment only (ADR-0301: argv is readable by anyone who can run
 * `ps`). Required whenever `--einvoicing` is passed, because without it no signing key can be opened.
 */
export function resolveEinvoiceSecret(
  env: Readonly<Record<string, string | undefined>>,
): EinvoiceSecretResolution {
  const raw = env[EINVOICE_SECRET_VAR];
  if (raw === undefined || raw === "") {
    return {
      ok: false,
      refusal: "secret_absent",
      detail:
        `${EINVOICE_SECRET_VAR} is not set; generate one with ` +
        `node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))'`,
    };
  }
  try {
    return { ok: true, secret: parseEinvoiceSecret(raw) };
  } catch (err) {
    if (err instanceof ColumnSecretRefused)
      return { ok: false, refusal: "secret_refused", detail: err.message };
    throw err;
  }
}

/**
 * A scalar read out of a parsed body as text: a string as it is, a number or boolean written out,
 * anything else (an object, an array, absent) as the fallback. A body is untrusted, so an object
 * where a code was expected reads as no code rather than as "[object Object]".
 */
export function scalarText(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

/**
 * The UAE remedy for a further charge, said where the debit note is refused (ADR-0550). Since ADR-0556
 * the original is named in a field, `preceding_invoice_id`, which the e-invoice states as its preceding
 * invoice reference (IBG-03), instead of in free text.
 */
export const UAE_DEBIT_NOTE_REMEDY =
  "PINT AE 1.0.4 states invoices (type codes 380, 480) and credit notes (381, 81) and has no debit note (rule ibr-cl-01); " +
  "record the further charge as an invoice (document_type invoice) naming the original in preceding_invoice_id, " +
  "and e-invoice that as a tax invoice, which states the original as its preceding invoice reference (IBG-03)";
