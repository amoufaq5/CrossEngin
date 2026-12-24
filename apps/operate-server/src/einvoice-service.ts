import { randomBytes, randomUUID } from "node:crypto";

import {
  advance,
  at as xmlAt,
  buildPintAeDocument,
  buildZatcaCsr,
  buildZatcaInvoice,
  csrForZatcaApi,
  encodeQr,
  generateZatcaKeyPair,
  loadEcPrivateKey,
  nextLink,
  parseXml,
  readStampCertificate,
  serializeDocument,
  stampZatcaInvoice,
  textOf,
  validatePintAeDocument,
  validateZatcaInvoice,
  ZatcaCsrRefused,
  ZatcaInputRefused,
  PintAeInputRefused,
  all as xmlAll,
  type ZatcaCsrInput,
  type ZatcaDocumentType,
  type ZatcaInvoiceInput,
} from "@crossengin/einvoicing";
import type { TenantSettings } from "@crossengin/operate-runtime";

import {
  ReferenceAspTransport,
  ZatcaApiRefused,
  ZatcaClient,
  type AspTransport,
  type FetchLike,
  type SubmissionAnswer,
} from "./einvoice-clients.js";
import { EtaFlow, type EtaSigner } from "./einvoice-eta.js";
import {
  EinvoiceRefused,
  mapEinvoiceDocument,
  type EinvoiceSourceRecords,
} from "./einvoice-mapping.js";
import {
  EINVOICE_CERTIFICATE_WARN_DAYS,
  einvoiceCertificateStanding,
  openEinvoiceSecret,
  sealEinvoiceSecret,
  statusAdmitsSending,
  type EinvoiceCertificateStanding,
  type AspCredentials,
  type EinvoiceDocument,
  type EinvoiceDocumentStatus,
  type EinvoiceEnvironment,
  type EinvoiceMessage,
  type EinvoiceUnit,
  type ZatcaCsidCredentials,
} from "./einvoice-model.js";
import type { EinvoiceOutcome, EinvoiceStorePort } from "./einvoice-store.js";

/**
 * E-invoicing's work, between the ERP's records and the authority (ADR-0530, ADR-0531): issue a
 * document on a unit, submit what is pending, and onboard a unit. Holds no route and no transaction of
 * its own beyond the store's; the routes decide who may ask, and the job decides when to retry.
 */

/** How long ZATCA allows between a simplified invoice's issue and its reporting (XIS: within 24 hours). */
export const ZATCA_REPORTING_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Most pending documents one job run submits per tenant; the rest wait for the next run. */
export const EINVOICE_SUBMIT_BATCH = 100;

export interface EinvoiceServiceDeps {
  readonly store: EinvoiceStorePort;
  /** `EINVOICE_SECRET`, validated. */
  readonly secret: Uint8Array;
  readonly fetch: FetchLike;
  readonly now?: () => Date;
  /** How a UAE unit's documents are transmitted; defaults to the reference adapter at the unit's endpoint. */
  readonly aspTransport?: (unit: EinvoiceUnit) => AspTransport;
  /** Told once per document the authority rejected, so the tenant's administrators can be notified. */
  readonly onRejected?: (doc: EinvoiceDocument) => void;
  /** Egypt (ADR-0545): a signer override (tests) and how long an issue waits for ETA's validation. */
  readonly etaSignerFor?: (unit: EinvoiceUnit) => EtaSigner;
  readonly etaValidationPolls?: number;
  readonly etaValidationPollDelayMs?: number;
}

export interface IssueRequest {
  readonly tenantId: string;
  readonly sourceId: string;
  readonly records: EinvoiceSourceRecords;
  /** Who asked, as a principal reference; recorded, never trusted for authority. */
  readonly createdBy: string | null;
}

function eid(): string {
  return `edoc_${randomBytes(16).toString("hex")}`;
}

function iso(d: Date): string {
  return d.toISOString();
}

/** `YYYY-MM-DD` in Arabia Standard Time (UTC+3), which BR-KSA-04 reads "today" in. */
function riyadhToday(at: Date): string {
  return new Date(at.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);
}

/** `YYYY-MM-DDThh:mm:ss` signing time, in UTC — SFIS states the signing time without an offset. */
function signingTime(at: Date): string {
  return at.toISOString().slice(0, 19);
}

/** The QR a cleared document carries (ZATCA adds its own to a cleared standard invoice). */
export function qrOfDocument(xml: string): string | null {
  try {
    const doc = parseXml(xml);
    for (const ref of xmlAll(doc, "cac:AdditionalDocumentReference")) {
      if (textOf(xmlAt(ref, "cbc:ID")) === "QR") {
        return textOf(xmlAt(ref, "cac:Attachment/cbc:EmbeddedDocumentBinaryObject"));
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** The QR as module rows ('1' dark, '0' light), for a page to draw without an image. */
export function qrModuleRows(qr: string): readonly string[] {
  const code = encodeQr(qr, { errorCorrection: "M" });
  return code.modules.map((row) => row.map((m) => (m ? "1" : "0")).join(""));
}

export class EinvoiceService {
  private readonly now: () => Date;
  /** Egypt's issue, submission, validation and cancellation (ADR-0545). */
  readonly eta: EtaFlow;

  constructor(private readonly deps: EinvoiceServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.eta = new EtaFlow({
      store: deps.store,
      secret: deps.secret,
      fetch: deps.fetch,
      now: this.now,
      ...(deps.onRejected !== undefined ? { onRejected: deps.onRejected } : {}),
      ...(deps.etaSignerFor !== undefined ? { signerFor: deps.etaSignerFor } : {}),
      ...(deps.etaValidationPolls !== undefined
        ? { validationPolls: deps.etaValidationPolls }
        : {}),
      ...(deps.etaValidationPollDelayMs !== undefined
        ? { validationPollDelayMs: deps.etaValidationPollDelayMs }
        : {}),
    });
  }

  private open(
    unit: EinvoiceUnit,
    field: "private_key" | "compliance_token" | "production_token" | "asp_credentials",
    sealed: string | null,
  ): string {
    if (sealed === null)
      throw new EinvoiceRefused(
        409,
        "einvoice_unit_not_ready",
        `e-invoicing unit ${unit.unitId} holds no ${field.replace("_", " ")}; finish onboarding it`,
      );
    return openEinvoiceSecret(this.deps.secret, unit.tenantId, unit.unitId, field, sealed);
  }

  private csid(unit: EinvoiceUnit, which: "compliance" | "production"): ZatcaCsidCredentials {
    const sealed = which === "production" ? unit.productionTokenSealed : unit.complianceTokenSealed;
    return JSON.parse(
      this.open(unit, which === "production" ? "production_token" : "compliance_token", sealed),
    ) as ZatcaCsidCredentials;
  }

  /**
   * Builds, validates and (in Saudi Arabia) signs one document on the tenant's active unit, inside the
   * unit's chain lock. A refusal of any kind — the mapping, the builder, this platform's own rule check
   * — throws before anything is stored, so the chain does not move for a document the authority will
   * never see.
   */
  async issue(req: IssueRequest): Promise<EinvoiceDocument> {
    const unit = await this.deps.store.activeUnit(req.tenantId);
    if (unit === null) {
      throw new EinvoiceRefused(
        409,
        "einvoice_unit_absent",
        "this workspace has no active e-invoicing unit; onboard one first",
      );
    }
    if (unit.jurisdiction === "EG") return this.eta.issue({ ...req, unit });
    const mapped = mapEinvoiceDocument(unit.jurisdiction, req.records);
    if (
      mapped.jurisdiction === "AE" &&
      mapped.input.billingReference !== undefined &&
      mapped.type === "invoice"
    ) {
      await this.requireIssuedPreceding(req.tenantId, req.records.original);
    }
    const number = String(req.records.invoice["invoice_number"]);
    const at = req.records.at;
    try {
      return await this.deps.store.issueOnChain(req.tenantId, unit.unitId, (locked) =>
        // Synchronous: the build signs and validates in memory under the unit lock, so a throw is a
        // rejection of the promise the store awaits, exactly as an async body's would be.
        Promise.resolve().then(() => {
          const uuid = randomUUID();
          if (mapped.jurisdiction === "SA") {
            if (locked.status !== "active" || locked.certificate === null) {
              throw new EinvoiceRefused(
                409,
                "einvoice_unit_not_ready",
                `unit ${locked.unitId} holds no production CSID`,
              );
            }
            const link = nextLink({ lastIcv: locked.lastIcv, lastHash: locked.lastInvoiceHash });
            const input: ZatcaInvoiceInput = {
              ...mapped.input,
              uuid,
              icv: link.icv,
              previousInvoiceHash: link.previousInvoiceHash,
            };
            const { document } = buildZatcaInvoice(input);
            const privateKey = loadEcPrivateKey(
              this.open(locked, "private_key", locked.privateKeySealed),
            );
            const stamped = stampZatcaInvoice({
              document,
              privateKey,
              certificate: readStampCertificate(locked.certificate),
              signingTime: signingTime(at),
              simplified: mapped.kind === "zatca_simplified",
            });
            // Checked on the stamped document: a simplified invoice is not valid without its stamp
            // (BR-KSA-60), and a refusal here still spends nothing — the lock's transaction rolls back.
            const findings = validateZatcaInvoice(stamped.document, {
              today: riyadhToday(at),
              requireStamp: true,
            });
            if (findings.length > 0) {
              throw new EinvoiceRefused(
                422,
                "einvoice_invalid",
                "the document breaks the authority's rules this platform checks",
                {
                  findings: findings.map((f) => ({ rule: f.rule, message: f.message })),
                },
              );
            }
            return {
              document: {
                tenantId: req.tenantId,
                documentId: eid(),
                unitId: locked.unitId,
                sourceId: req.sourceId,
                sourceNumber: number,
                documentKind: mapped.kind,
                documentType: mapped.type,
                icv: link.icv,
                documentUuid: uuid,
                previousInvoiceHash: link.previousInvoiceHash,
                invoiceHash: stamped.invoiceHash,
                documentXml: serializeDocument(stamped.document),
                qr: stamped.qr,
                reportDeadlineAt:
                  mapped.kind === "zatca_simplified"
                    ? iso(new Date(at.getTime() + ZATCA_REPORTING_WINDOW_MS))
                    : null,
                createdBy: req.createdBy,
              },
              nextHead: (() => {
                const head = advance(
                  { lastIcv: locked.lastIcv, lastHash: locked.lastInvoiceHash },
                  link,
                  stamped.invoiceHash,
                );
                return { lastIcv: head.lastIcv, lastInvoiceHash: head.lastHash };
              })(),
            };
          }
          const { document } = buildPintAeDocument({ ...mapped.input, uuid });
          const findings = validatePintAeDocument(document);
          if (findings.length > 0) {
            throw new EinvoiceRefused(
              422,
              "einvoice_invalid",
              "the document breaks the PINT AE rules this platform checks",
              {
                findings: findings.map((f) => ({ rule: f.rule, message: f.message })),
              },
            );
          }
          return {
            document: {
              tenantId: req.tenantId,
              documentId: eid(),
              unitId: locked.unitId,
              sourceId: req.sourceId,
              sourceNumber: number,
              documentKind: "pint_ae",
              documentType: mapped.type,
              icv: null,
              documentUuid: uuid,
              previousInvoiceHash: null,
              invoiceHash: null,
              documentXml: serializeDocument(document),
              qr: null,
              reportDeadlineAt: null,
              createdBy: req.createdBy,
            },
            nextHead: null,
          };
        }),
      );
    } catch (err) {
      if (err instanceof ZatcaInputRefused || err instanceof PintAeInputRefused) {
        throw new EinvoiceRefused(422, "einvoice_invalid", err.message);
      }
      // Two issues of one invoice at once: the partial unique index on (tenant, source) admits one live
      // document, and the loser's insert is refused — its chain link rolled back with it.
      if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505") {
        throw new EinvoiceRefused(
          409,
          "einvoice_issue_in_progress",
          "this invoice is being issued by another request; ask again",
        );
      }
      throw err;
    }
  }

  /**
   * ADR-0556. A UAE invoice states the invoice it follows as its preceding invoice reference, which
   * the buyer reads as a link to a tax invoice they already hold. So when that invoice was e-invoiced,
   * one of its documents must still stand: one the authority rejected, and nothing since, is a document
   * the buyer never received. An invoice with no document at all was issued before this workspace's
   * unit existed, and its number and date still identify it to the buyer, so it is admitted.
   */
  private async requireIssuedPreceding(
    tenantId: string,
    preceding: Readonly<Record<string, unknown>> | null,
  ): Promise<void> {
    const id = preceding?.["id"];
    if (typeof id !== "string" || id.length === 0) return;
    const documents = await this.deps.store.documentsForSource(tenantId, id);
    if (
      documents.length > 0 &&
      !documents.some((d) => statusAdmitsSending(d.documentKind, d.status))
    ) {
      throw new EinvoiceRefused(
        409,
        "einvoice_preceding_invoice_not_issued",
        "the invoice this one follows (preceding_invoice_id) has no e-invoice that still stands — the authority rejected it; issue that invoice's e-invoice again first",
        { precedingInvoiceId: id },
      );
    }
  }

  /** Submits one pending document to its authority and records what came back. */
  async submit(
    doc: EinvoiceDocument,
    opts: { readonly awaitValidation?: boolean } = {},
  ): Promise<EinvoiceDocument> {
    if (doc.documentKind === "eta") {
      if (doc.status !== "pending" && doc.status !== "submitted") return doc;
      const etaUnit = await this.deps.store.getUnit(doc.tenantId, doc.unitId);
      if (etaUnit === null)
        throw new Error(`the unit ${doc.unitId} of document ${doc.documentId} does not exist`);
      if (opts.awaitValidation === true)
        return doc.status === "pending"
          ? this.eta.submitAndSettle(etaUnit, doc)
          : this.eta.refresh(etaUnit, doc);
      return doc.status === "pending"
        ? this.eta.submit(etaUnit, doc)
        : this.eta.refresh(etaUnit, doc);
    }
    if (doc.status !== "pending") return doc;
    const unit = await this.deps.store.getUnit(doc.tenantId, doc.unitId);
    if (unit === null)
      throw new Error(`the unit ${doc.unitId} of document ${doc.documentId} does not exist`);
    const answer = await this.answer(unit, doc);
    const outcome = this.outcomeOf(doc, answer);
    const recorded =
      (await this.deps.store.recordOutcome(doc.tenantId, doc.documentId, outcome)) ??
      (await this.deps.store.documentById(doc.tenantId, doc.documentId)) ??
      doc;
    if (recorded.status === "rejected" && doc.status === "pending" && outcome.status === "rejected")
      this.deps.onRejected?.(recorded);
    return recorded;
  }

  private async answer(unit: EinvoiceUnit, doc: EinvoiceDocument): Promise<SubmissionAnswer> {
    if (doc.documentKind === "pint_ae") {
      const creds = JSON.parse(
        this.open(unit, "asp_credentials", unit.aspCredentialsSealed),
      ) as AspCredentials;
      const transport =
        this.deps.aspTransport?.(unit) ?? new ReferenceAspTransport(unit.endpoint, this.deps.fetch);
      return transport.submit({
        documentUuid: doc.documentUuid,
        documentNumber: doc.sourceNumber,
        xml: doc.documentXml,
        token: creds.token,
      });
    }
    const client = new ZatcaClient(unit.endpoint, this.deps.fetch);
    const submission = {
      invoiceHash: doc.invoiceHash ?? "",
      uuid: doc.documentUuid,
      xml: doc.documentXml,
    };
    const creds = this.csid(unit, "production");
    if (doc.documentKind === "zatca_standard") {
      const cleared = await client.clear(creds, submission);
      // Clearance switched off by ZATCA: the standard document is reported instead, as the API states.
      return cleared.kind === "clearance_deactivated" ? client.report(creds, submission) : cleared;
    }
    return client.report(creds, submission);
  }

  private outcomeOf(doc: EinvoiceDocument, answer: SubmissionAnswer): EinvoiceOutcome {
    if (answer.kind === "accepted") {
      const status: EinvoiceDocumentStatus =
        doc.documentKind === "pint_ae"
          ? "accepted"
          : doc.documentKind === "zatca_standard" && answer.authorityXml !== null
            ? "cleared"
            : doc.documentKind === "zatca_standard"
              ? "cleared"
              : "reported";
      return {
        status,
        messages: answer.messages,
        authorityXml: answer.authorityXml,
        qr: answer.authorityXml !== null ? qrOfDocument(answer.authorityXml) : null,
        lastFailure: null,
      };
    }
    if (answer.kind === "rejected") {
      const messages: EinvoiceMessage[] =
        answer.messages.length > 0
          ? [...answer.messages]
          : [
              {
                level: "error",
                code: "rejected_without_reason",
                message: "the authority rejected the document and stated no reason",
              },
            ];
      return { status: "rejected", messages, authorityXml: null, qr: null, lastFailure: null };
    }
    if (answer.kind === "clearance_deactivated") {
      return {
        status: "pending",
        messages: doc.messages,
        authorityXml: null,
        qr: null,
        lastFailure: "clearance_deactivated",
      };
    }
    return {
      status: "pending",
      messages: doc.messages,
      authorityXml: null,
      qr: null,
      lastFailure: answer.failure,
    };
  }

  /** Every pending document of one tenant, oldest first, up to {@link EINVOICE_SUBMIT_BATCH}. */
  async submitPending(tenantId: string): Promise<{
    readonly examined: number;
    readonly byStatus: Readonly<Record<string, number>>;
    readonly overdue: number;
  }> {
    const pending = await this.deps.store.pendingDocuments(tenantId, EINVOICE_SUBMIT_BATCH);
    const byStatus: Record<string, number> = {};
    let overdue = 0;
    const nowMs = this.now().getTime();
    for (const doc of pending) {
      const after = await this.submit(doc);
      byStatus[after.status] = (byStatus[after.status] ?? 0) + 1;
      if (
        after.status === "pending" &&
        after.reportDeadlineAt !== null &&
        Date.parse(after.reportDeadlineAt) < nowMs
      )
        overdue += 1;
    }
    // Egyptian documents ETA is still validating (ADR-0545): one status read each, so a document whose
    // issue answered 202 is decided by the next run even if nobody asks again.
    const awaiting = await this.deps.store.documentsAwaitingValidation(
      tenantId,
      EINVOICE_SUBMIT_BATCH,
    );
    for (const doc of awaiting) {
      const after = await this.submit(doc);
      byStatus[after.status] = (byStatus[after.status] ?? 0) + 1;
    }
    return { examined: pending.length + awaiting.length, byStatus, overdue };
  }

  // ── Onboarding ───────────────────────────────────────────────────────────────────────────────────

  /**
   * Onboards a ZATCA EGS unit end to end (Developer Portal manual §2.3): a fresh key and CSR, the
   * compliance CSID for the portal's one-time password, the compliance check of one sample document of
   * every type the unit is registered for, then the production CSID. The key never leaves this process
   * unsealed. Each step is stored as it lands, so a run interrupted after the compliance CSID resumes
   * from it rather than spending another OTP.
   */
  async onboardZatcaUnit(input: {
    readonly tenantId: string;
    readonly unitId: string;
    readonly environment: EinvoiceEnvironment;
    readonly endpoint: string;
    readonly otp: string;
    readonly settings: TenantSettings;
    readonly csr: Omit<ZatcaCsrInput, "environment" | "vatNumber" | "organizationName" | "country">;
    readonly createdBy: string | null;
  }): Promise<{
    readonly unit: EinvoiceUnit;
    readonly checks: readonly { readonly document: string; readonly result: string }[];
  }> {
    const s = input.settings.einvoicing ?? {};
    const orgName =
      s.sellerName ?? input.settings.company?.legalName ?? input.settings.company?.name;
    if (s.vatNumber === undefined || orgName === undefined) {
      throw new EinvoiceRefused(
        422,
        "einvoice_seller_incomplete",
        "set the seller's e-invoicing VAT number and name before onboarding",
      );
    }
    const client = new ZatcaClient(input.endpoint, this.deps.fetch);
    let unit = await this.deps.store.getUnit(input.tenantId, input.unitId);
    if (unit === null) {
      const keys = generateZatcaKeyPair();
      unit = await this.deps.store.createUnit({
        tenantId: input.tenantId,
        unitId: input.unitId,
        jurisdiction: "SA",
        environment: input.environment,
        status: "onboarding",
        endpoint: input.endpoint,
        egsSerial: input.csr.serialNumber,
        privateKeySealed: sealEinvoiceSecret(
          this.deps.secret,
          input.tenantId,
          input.unitId,
          "private_key",
          keys.privateKeyPem,
        ),
        aspCredentialsSealed: null,
        createdBy: input.createdBy,
      });
      if (unit === null)
        throw new Error(`unit ${input.unitId} was created by another run; run again`);
    }
    if (unit.jurisdiction !== "SA")
      throw new EinvoiceRefused(
        409,
        "einvoice_unit_jurisdiction",
        `unit ${unit.unitId} is not a Saudi unit`,
      );
    if (unit.status === "active") return { unit, checks: [] };
    const privateKey = loadEcPrivateKey(this.open(unit, "private_key", unit.privateKeySealed));
    if (unit.complianceTokenSealed === null) {
      let csrPem: string;
      try {
        csrPem = buildZatcaCsr(
          {
            ...input.csr,
            environment: input.environment,
            vatNumber: s.vatNumber,
            organizationName: orgName,
            country: "SA",
          },
          privateKey,
        );
      } catch (err) {
        if (err instanceof ZatcaCsrRefused)
          throw new EinvoiceRefused(422, "einvoice_csr_invalid", err.message);
        throw err;
      }
      const issued = await this.csidCall(() =>
        client.complianceCsid(csrForZatcaApi(csrPem), input.otp),
      );
      unit =
        (await this.deps.store.updateUnitCredentials(input.tenantId, input.unitId, {
          status: "onboarding",
          certificate: issued.certificate,
          complianceTokenSealed: sealEinvoiceSecret(
            this.deps.secret,
            input.tenantId,
            input.unitId,
            "compliance_token",
            JSON.stringify(issued.credentials),
          ),
          productionTokenSealed: null,
        })) ?? unit;
    }
    const compliance = this.csid(unit, "compliance");
    const certificate = readStampCertificate(unit.certificate ?? "");
    const checks: { document: string; result: string }[] = [];
    let head = { lastIcv: 0, lastHash: unit.lastInvoiceHash };
    for (const sample of complianceSamples(input.csr.invoiceTypes)) {
      const link = nextLink(head);
      const zInput = sampleInput(
        input.settings,
        orgName,
        s.vatNumber,
        sample.kind,
        sample.type,
        link.icv,
        link.previousInvoiceHash,
        this.now(),
      );
      const { document } = buildZatcaInvoice(zInput);
      const stamped = stampZatcaInvoice({
        document,
        privateKey,
        certificate,
        signingTime: signingTime(this.now()),
        simplified: sample.kind === "simplified",
      });
      const answer = await client.complianceCheck(compliance, {
        invoiceHash: stamped.invoiceHash,
        uuid: zInput.uuid,
        xml: serializeDocument(stamped.document),
      });
      checks.push({ document: `${sample.kind} ${sample.type}`, result: answer.kind });
      if (answer.kind !== "accepted") {
        const reasons =
          answer.kind === "rejected"
            ? answer.messages.map((m) => `${m.code}: ${m.message}`).join("; ")
            : answer.kind === "unreachable"
              ? answer.failure
              : "clearance deactivated";
        throw new EinvoiceRefused(
          422,
          "einvoice_compliance_check_failed",
          `ZATCA's compliance check refused the sample ${sample.kind} ${sample.type}: ${reasons}`,
          { checks },
        );
      }
      head = advance(head, link, stamped.invoiceHash);
    }
    const production = await this.csidCall(() => client.productionCsid(compliance));
    const active = await this.deps.store.updateUnitCredentials(input.tenantId, input.unitId, {
      status: "active",
      certificate: production.certificate,
      complianceTokenSealed: unit.complianceTokenSealed,
      productionTokenSealed: sealEinvoiceSecret(
        this.deps.secret,
        input.tenantId,
        input.unitId,
        "production_token",
        JSON.stringify(production.credentials),
      ),
    });
    if (active === null) throw new Error(`unit ${input.unitId} disappeared during onboarding`);
    return { unit: active, checks };
  }

  /** Where the tenant's active unit's certificate stands (ADR-0539); null with no unit or no certificate. */
  async certificateStanding(
    tenantId: string,
    warnDays: number = EINVOICE_CERTIFICATE_WARN_DAYS,
  ): Promise<{
    readonly unit: EinvoiceUnit;
    readonly standing: EinvoiceCertificateStanding;
  } | null> {
    const unit = await this.deps.store.activeUnit(tenantId);
    if (unit === null) return null;
    const standing = einvoiceCertificateStanding(unit.certificate, this.now(), warnDays);
    return standing === null ? null : { unit, standing };
  }

  /**
   * Renews an active Saudi unit's production CSID (ADR-0539): a fresh key and CSR, the renewal call
   * authorised by the current production CSID and the portal's one-time password, and the new
   * certificate, key and CSID stored together — all under the unit's chain lock, so no document is
   * signed with one half of the old identity and one half of the new. The chain head is not touched:
   * the first document after the renewal takes the next ICV and chains from the last document issued
   * under the old certificate.
   *
   * Refused while documents signed under the current certificate are still pending and that
   * certificate is still valid: submitting them is the operator's next step (`submit-pending`), and
   * renewing first would leave documents signed by a certificate the renewal just retired. Once the
   * certificate has expired that order is no longer available — nothing can be submitted with it — so
   * the renewal proceeds and says how many are left to submit under the new CSID.
   */
  async renewZatcaUnit(input: {
    readonly tenantId: string;
    readonly otp: string;
    readonly settings: TenantSettings;
    readonly csr: Omit<
      ZatcaCsrInput,
      "environment" | "vatNumber" | "organizationName" | "country" | "serialNumber"
    > & {
      readonly serialNumber?: string;
    };
  }): Promise<{
    readonly unit: EinvoiceUnit;
    readonly previous: EinvoiceCertificateStanding | null;
    readonly current: EinvoiceCertificateStanding | null;
    readonly pendingUnderOldCertificate: number;
  }> {
    const active = await this.deps.store.activeUnit(input.tenantId);
    if (active === null) {
      throw new EinvoiceRefused(
        409,
        "einvoice_unit_absent",
        "this workspace has no active e-invoicing unit to renew",
      );
    }
    if (active.jurisdiction !== "SA") {
      throw new EinvoiceRefused(
        409,
        "einvoice_unit_jurisdiction",
        `unit ${active.unitId} is not a Saudi unit; a UAE unit holds no CSID to renew`,
      );
    }
    if (active.productionTokenSealed === null || active.certificate === null) {
      throw new EinvoiceRefused(
        409,
        "einvoice_unit_not_ready",
        `unit ${active.unitId} holds no production CSID; finish onboarding it`,
      );
    }
    const serial = input.csr.serialNumber ?? active.egsSerial;
    if (serial === null)
      throw new EinvoiceRefused(
        422,
        "einvoice_csr_invalid",
        `unit ${active.unitId} records no EGS serial; pass --serial`,
      );
    if (active.egsSerial !== null && serial !== active.egsSerial) {
      throw new EinvoiceRefused(
        422,
        "einvoice_csr_invalid",
        `unit ${active.unitId} was onboarded as EGS ${active.egsSerial}; a renewal names the same device`,
      );
    }
    const s = input.settings.einvoicing ?? {};
    const orgName =
      s.sellerName ?? input.settings.company?.legalName ?? input.settings.company?.name;
    if (s.vatNumber === undefined || orgName === undefined) {
      throw new EinvoiceRefused(
        422,
        "einvoice_seller_incomplete",
        "set the seller's e-invoicing VAT number and name before renewing",
      );
    }
    const previous = einvoiceCertificateStanding(active.certificate, this.now());
    // Asked twice: once here so a refusal costs no lock, and again under the unit's lock, because
    // issuance takes the same lock to sign — so a document signed between this read and the renewal
    // is seen by the second read rather than left pending under a certificate about to be replaced.
    const pendingUnder = async (unitId: string): Promise<number> =>
      (await this.deps.store.pendingDocuments(input.tenantId, EINVOICE_SUBMIT_BATCH)).filter(
        (d) => d.unitId === unitId,
      ).length;
    const refusePending = (count: number, unitId: string): void => {
      if (count > 0 && previous?.state !== "expired") {
        throw new EinvoiceRefused(
          409,
          "einvoice_renewal_documents_pending",
          `${count.toString()} document(s) signed under unit ${unitId}'s current certificate are still pending; ` +
            "submit them first ('operate-server einvoice submit-pending'), then renew",
        );
      }
    };
    let pending = await pendingUnder(active.unitId);
    refusePending(pending, active.unitId);
    const client = new ZatcaClient(active.endpoint, this.deps.fetch);
    const unit = await this.deps.store.renewUnitCredentials(
      input.tenantId,
      active.unitId,
      async (locked) => {
        if (locked.status !== "active" || locked.productionTokenSealed === null) {
          throw new EinvoiceRefused(
            409,
            "einvoice_unit_not_ready",
            `unit ${locked.unitId} is no longer active`,
          );
        }
        pending = await pendingUnder(locked.unitId);
        refusePending(pending, locked.unitId);
        const current = this.csid(locked, "production");
        const keys = generateZatcaKeyPair();
        let csrPem: string;
        try {
          csrPem = buildZatcaCsr(
            {
              ...input.csr,
              serialNumber: serial,
              environment: locked.environment,
              vatNumber: s.vatNumber!,
              organizationName: orgName,
              country: "SA",
            },
            loadEcPrivateKey(keys.privateKeyPem),
          );
        } catch (err) {
          if (err instanceof ZatcaCsrRefused)
            throw new EinvoiceRefused(422, "einvoice_csr_invalid", err.message);
          throw err;
        }
        const renewed = await this.csidCall(() =>
          client.renewProductionCsid(current, csrForZatcaApi(csrPem), input.otp),
        );
        return {
          certificate: renewed.certificate,
          privateKeySealed: sealEinvoiceSecret(
            this.deps.secret,
            locked.tenantId,
            locked.unitId,
            "private_key",
            keys.privateKeyPem,
          ),
          productionTokenSealed: sealEinvoiceSecret(
            this.deps.secret,
            locked.tenantId,
            locked.unitId,
            "production_token",
            JSON.stringify(renewed.credentials),
          ),
        };
      },
    );
    return {
      unit,
      previous,
      current: einvoiceCertificateStanding(unit.certificate, this.now()),
      pendingUnderOldCertificate: pending,
    };
  }

  private async csidCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ZatcaApiRefused) {
        throw new EinvoiceRefused(502, "einvoice_csid_refused", err.message, {
          messages: err.messages,
        });
      }
      throw err;
    }
  }

  /** Registers a UAE unit: the tenant's ASP endpoint and its credential, sealed (ADR-0531). */
  async registerAspUnit(input: {
    readonly tenantId: string;
    readonly unitId: string;
    readonly environment: EinvoiceEnvironment;
    readonly endpoint: string;
    readonly token: string;
    readonly createdBy: string | null;
  }): Promise<EinvoiceUnit> {
    const unit = await this.deps.store.createUnit({
      tenantId: input.tenantId,
      unitId: input.unitId,
      jurisdiction: "AE",
      environment: input.environment,
      status: "active",
      endpoint: input.endpoint,
      egsSerial: null,
      privateKeySealed: null,
      aspCredentialsSealed: sealEinvoiceSecret(
        this.deps.secret,
        input.tenantId,
        input.unitId,
        "asp_credentials",
        JSON.stringify({ token: input.token } satisfies AspCredentials),
      ),
      createdBy: input.createdBy,
    });
    if (unit === null)
      throw new EinvoiceRefused(409, "einvoice_unit_exists", `unit ${input.unitId} already exists`);
    return unit;
  }
}

/** The sample documents ZATCA's compliance check expects for a unit's functionality map (`TSCZ`). */
export function complianceSamples(
  invoiceTypes: string,
): readonly { readonly kind: "standard" | "simplified"; readonly type: ZatcaDocumentType }[] {
  const out: { kind: "standard" | "simplified"; type: ZatcaDocumentType }[] = [];
  const types: ZatcaDocumentType[] = ["invoice", "credit_note", "debit_note"];
  if (invoiceTypes[0] === "1") for (const type of types) out.push({ kind: "standard", type });
  if (invoiceTypes[1] === "1") for (const type of types) out.push({ kind: "simplified", type });
  return out;
}

function sampleInput(
  settings: TenantSettings,
  orgName: string,
  vatNumber: string,
  kind: "standard" | "simplified",
  type: ZatcaDocumentType,
  icv: number,
  pih: string,
  at: Date,
): ZatcaInvoiceInput {
  const s = settings.einvoicing ?? {};
  const address = {
    street: s.street ?? "",
    buildingNumber: s.buildingNumber ?? "",
    district: s.district ?? "",
    city: s.city ?? "",
    postalCode: s.postalCode ?? "",
    country: "SA",
  };
  const day = riyadhToday(at);
  return {
    kind,
    type,
    id: `COMPLIANCE-${icv.toString()}`,
    uuid: randomUUID(),
    issueDate: day,
    issueTime: new Date(at.getTime() + 3 * 3_600_000).toISOString().slice(11, 19),
    ...(kind === "standard" ? { supplyDate: day } : {}),
    currency: "SAR",
    icv,
    previousInvoiceHash: pih,
    ...(type !== "invoice"
      ? { billingReference: "COMPLIANCE-1", reason: "Compliance check sample" }
      : {}),
    seller: {
      name: orgName,
      vatNumber,
      identification: {
        scheme: s.registrationScheme ?? "CRN",
        id: s.registrationId ?? "0000000000",
      },
      address,
    },
    buyer:
      kind === "standard"
        ? {
            name: "Compliance Sample Buyer",
            vatNumber: "399999999900003",
            address: {
              street: "Prince Sultan",
              buildingNumber: "2322",
              district: "Al-Murabba",
              city: "Riyadh",
              postalCode: "23333",
              country: "SA",
            },
          }
        : {},
    lines: [
      {
        id: "1",
        name: "Compliance sample",
        quantity: "1",
        unitPrice: "100.00",
        netAmount: "100.00",
        vat: { category: "S", rate: "15.00" },
      },
    ],
  };
}
