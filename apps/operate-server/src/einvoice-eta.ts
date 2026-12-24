import { createHash, createPrivateKey, randomBytes, randomUUID } from "node:crypto";

import {
  buildEtaDocument,
  etaCanonical,
  EtaInputRefused,
  etaWithSignature,
  renderEtaJson,
  signEtaCades,
  validateEtaDocument,
  verifyEtaCades,
} from "@crossengin/einvoicing";

import type { FetchLike } from "./einvoice-clients.js";
import { EtaClient, type EtaStatusAnswer } from "./einvoice-eta-client.js";
import { mapEtaDocument } from "./einvoice-eta-mapping.js";
import { EinvoiceRefused, type EinvoiceSourceRecords } from "./einvoice-mapping.js";
import {
  openEinvoiceSecret,
  type EinvoiceDocument,
  type EinvoiceDocumentStatus,
  type EinvoiceMessage,
  type EinvoiceUnit,
} from "./einvoice-model.js";
import type { EinvoiceStorePort } from "./einvoice-store.js";

/**
 * Egypt's half of the e-invoicing service (ADR-0545): issue a signed ETA document for an ERP invoice,
 * credit note or debit note; submit it; follow ETA's asynchronous validation to `valid` or `invalid`;
 * and cancel it. The service (`einvoice-service.ts`) hands an Egyptian unit's work here, so the Saudi
 * and UAE paths are untouched by it.
 *
 * **ETA validates after it accepts.** A submission is answered at once with the document's UUID (or a
 * structural refusal), and the document is then validated in the background — usually in seconds —
 * to `Valid` or `Invalid`. So an Egyptian document passes through `submitted` before it is decided, and
 * the ERP invoice is sent only once it is `valid`: an invalid e-document is not an invoice, and sending
 * (which posts the receivable) before ETA has said so would post one that may have to be re-issued.
 *
 * **There is no hash chain.** ETA keeps no previous-document hash and no counter, so the unit's chain
 * head never moves; the document is signed before the unit's row lock is taken and only inserted under
 * it, which keeps a slow signing service from holding that lock.
 */

/** What an Egyptian unit's sealed production credential holds. */
export interface EtaUnitCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly identityUrl: string;
  /** A signing service beside the eSeal token, when the key is not in this process. */
  readonly signer?: { readonly url: string; readonly token: string };
}

/** Signs ETA's canonical string; answers the CAdES-BES value (base64). */
export interface EtaSigner {
  sign(canonical: string, at: Date): Promise<string>;
}

/** The key in this process (sealed in the unit's `private_key_sealed`). */
export class SoftwareEtaSigner implements EtaSigner {
  constructor(
    private readonly privateKeyPem: string,
    private readonly certificateBase64: string,
  ) {}

  sign(canonical: string, at: Date): Promise<string> {
    return Promise.resolve(
      signEtaCades(
        canonical,
        {
          privateKey: createPrivateKey(this.privateKeyPem),
          certificate: new Uint8Array(Buffer.from(this.certificateBase64, "base64")),
        },
        at,
      ),
    );
  }
}

/**
 * A signing service next to the hardware token (ADR-0545's production signer). The protocol is this
 * platform's, as the UAE ASP adapter's is: `POST {url}` with `Authorization: Bearer <token>` and
 * `{"canonical": <ETA's canonical string>, "sha256": <its hex digest>}`, answered `200 {"signature":
 * <CAdES-BES base64>}`. Whatever comes back is verified against the canonical string before it is used,
 * so a service that signed something else is refused rather than submitted.
 */
export class RemoteEtaSigner implements EtaSigner {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetch: FetchLike,
  ) {}

  async sign(canonical: string): Promise<string> {
    let res;
    try {
      res = await this.fetch(this.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          canonical,
          sha256: createHash("sha256").update(canonical, "utf8").digest("hex"),
        }),
      });
    } catch {
      throw new EinvoiceRefused(
        503,
        "einvoice_signer_unreachable",
        "the signing service could not be reached; ask again when it is up",
      );
    }
    const text = await res.text();
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      body =
        typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
    if (res.status !== 200 || typeof body?.["signature"] !== "string") {
      throw new EinvoiceRefused(
        503,
        "einvoice_signer_unreachable",
        `the signing service answered ${res.status.toString()} without a signature`,
      );
    }
    return body["signature"];
  }
}

/** ETA's own endpoints for a unit's environment (preproduction is the unit's `sandbox`). */
export const ETA_ENDPOINTS: Readonly<
  Record<
    "sandbox" | "production",
    { readonly api: string; readonly identity: string; readonly portal: string }
  >
> = {
  sandbox: {
    api: "https://api.preprod.invoicing.eta.gov.eg",
    identity: "https://id.preprod.eta.gov.eg",
    portal: "https://preprod.invoicing.eta.gov.eg",
  },
  production: {
    api: "https://api.invoicing.eta.gov.eg",
    identity: "https://id.eta.gov.eg",
    portal: "https://invoicing.eta.gov.eg",
  },
};

export interface EtaFlowDeps {
  readonly store: EinvoiceStorePort;
  readonly secret: Uint8Array;
  readonly fetch: FetchLike;
  readonly now: () => Date;
  readonly onRejected?: (doc: EinvoiceDocument) => void;
  /** Overrides the signer a unit's stored material selects (tests). */
  readonly signerFor?: (unit: EinvoiceUnit) => EtaSigner;
  /** How many times, and how far apart, an issue waits for ETA's validation before answering 202. */
  readonly validationPolls?: number;
  readonly validationPollDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function eid(): string {
  return `edoc_${randomBytes(16).toString("hex")}`;
}

export class EtaFlow {
  private readonly clients = new Map<
    string,
    { readonly key: string; readonly client: EtaClient }
  >();

  constructor(private readonly deps: EtaFlowDeps) {}

  credentialsOf(unit: EinvoiceUnit): EtaUnitCredentials {
    if (unit.productionTokenSealed === null) {
      throw new EinvoiceRefused(
        409,
        "einvoice_unit_not_ready",
        `e-invoicing unit ${unit.unitId} holds no ETA credentials; onboard it with 'operate-server einvoice onboard-eta'`,
      );
    }
    return JSON.parse(
      openEinvoiceSecret(
        this.deps.secret,
        unit.tenantId,
        unit.unitId,
        "production_token",
        unit.productionTokenSealed,
      ),
    ) as EtaUnitCredentials;
  }

  /** One client per unit, kept while its credentials are unchanged, so the bearer token is reused. */
  clientFor(unit: EinvoiceUnit): EtaClient {
    const id = `${unit.tenantId}:${unit.unitId}`;
    const key = `${unit.endpoint}|${unit.productionTokenSealed ?? ""}`;
    const cached = this.clients.get(id);
    if (cached !== undefined && cached.key === key) return cached.client;
    const creds = this.credentialsOf(unit);
    const client = new EtaClient(
      unit.endpoint,
      creds.identityUrl,
      { clientId: creds.clientId, clientSecret: creds.clientSecret },
      this.deps.fetch,
      () => this.deps.now().getTime(),
    );
    this.clients.set(id, { key, client });
    return client;
  }

  signerFor(unit: EinvoiceUnit): EtaSigner {
    if (this.deps.signerFor !== undefined) return this.deps.signerFor(unit);
    if (unit.privateKeySealed !== null && unit.certificate !== null) {
      return new SoftwareEtaSigner(
        openEinvoiceSecret(
          this.deps.secret,
          unit.tenantId,
          unit.unitId,
          "private_key",
          unit.privateKeySealed,
        ),
        unit.certificate,
      );
    }
    const remote = this.credentialsOf(unit).signer;
    if (remote !== undefined) return new RemoteEtaSigner(remote.url, remote.token, this.deps.fetch);
    throw new EinvoiceRefused(
      409,
      "einvoice_unit_not_ready",
      `e-invoicing unit ${unit.unitId} has neither a signing key nor a signing service`,
    );
  }

  /**
   * Builds, checks and signs the document, then stores it under the unit's lock. Every refusal comes
   * before the insert, so nothing is stored for a document ETA will never see.
   */
  async issue(input: {
    readonly tenantId: string;
    readonly sourceId: string;
    readonly records: EinvoiceSourceRecords;
    readonly createdBy: string | null;
    readonly unit: EinvoiceUnit;
  }): Promise<EinvoiceDocument> {
    const { unit } = input;
    if (unit.status !== "active")
      throw new EinvoiceRefused(
        409,
        "einvoice_unit_not_ready",
        `unit ${unit.unitId} is not active`,
      );
    const mapped = mapEtaDocument(input.records);
    let references: string[] = [];
    if (mapped.referencesSourceId !== null) {
      const original = await this.deps.store.liveDocument(
        input.tenantId,
        mapped.referencesSourceId,
      );
      if (
        original === null ||
        original.documentKind !== "eta" ||
        original.status !== "valid" ||
        original.authorityUuid === null
      ) {
        throw new EinvoiceRefused(
          409,
          "einvoice_reference_not_valid",
          `the invoice this ${mapped.type.replace("_", " ")} adjusts has no e-document ETA has validated; a credit or debit note references the ETA UUID of a valid document`,
        );
      }
      references = [original.authorityUuid];
    }
    let built;
    try {
      built = buildEtaDocument({ ...mapped.input, references });
    } catch (err) {
      if (err instanceof EtaInputRefused)
        throw new EinvoiceRefused(422, "einvoice_invalid", err.message);
      throw err;
    }
    const findings = validateEtaDocument(built.document);
    if (findings.length > 0) {
      throw new EinvoiceRefused(
        422,
        "einvoice_invalid",
        "the document breaks the ETA rules this platform checks",
        {
          findings: findings.map((f) => ({ rule: f.rule, message: f.message })),
        },
      );
    }
    const canonical = etaCanonical(built.document);
    const signature = await this.signerFor(unit).sign(canonical, input.records.at);
    const check = verifyEtaCades(signature, canonical);
    const rin = mapped.input.issuer.id ?? "";
    if (!check.valid) {
      throw new EinvoiceRefused(
        502,
        "einvoice_signature_invalid",
        `the signature does not verify over this document (${check.problems.join(", ")})`,
      );
    }
    if (check.registrationNumber !== null && check.registrationNumber !== rin) {
      throw new EinvoiceRefused(
        409,
        "einvoice_signature_invalid",
        `the signing certificate names taxpayer ${check.registrationNumber}, not this seller's ${rin}`,
      );
    }
    if (unit.certificate !== null && check.certificate !== unit.certificate) {
      throw new EinvoiceRefused(
        409,
        "einvoice_signature_invalid",
        "the document was signed with a certificate other than the one this unit was onboarded with",
      );
    }
    const documentJson = renderEtaJson(etaWithSignature(built.document, signature));
    const hash = createHash("sha256").update(canonical, "utf8").digest("base64");
    return this.deps.store.issueOnChain(input.tenantId, unit.unitId, (locked) => {
      if (locked.status !== "active")
        throw new EinvoiceRefused(
          409,
          "einvoice_unit_not_ready",
          `unit ${locked.unitId} is not active`,
        );
      return Promise.resolve({
        document: {
          tenantId: input.tenantId,
          documentId: eid(),
          unitId: locked.unitId,
          sourceId: input.sourceId,
          sourceNumber: mapped.input.internalId,
          documentKind: "eta" as const,
          documentType: mapped.type,
          icv: null,
          documentUuid: randomUUID(),
          previousInvoiceHash: null,
          invoiceHash: hash,
          documentXml: documentJson,
          qr: null,
          reportDeadlineAt: null,
          createdBy: input.createdBy,
        },
        nextHead: null,
      });
    });
  }

  private async decided(
    doc: EinvoiceDocument,
    outcome: {
      status: EinvoiceDocumentStatus;
      messages: readonly EinvoiceMessage[];
      lastFailure: string | null;
    },
    from: EinvoiceDocumentStatus,
  ): Promise<EinvoiceDocument> {
    const recorded =
      (await this.deps.store.recordOutcome(
        doc.tenantId,
        doc.documentId,
        { ...outcome, authorityXml: null, qr: null },
        from,
      )) ??
      (await this.deps.store.documentById(doc.tenantId, doc.documentId)) ??
      doc;
    if (
      recorded.status === "rejected" &&
      doc.status !== "rejected" &&
      outcome.status === "rejected"
    )
      this.deps.onRejected?.(recorded);
    return recorded;
  }

  /**
   * Submits a pending document. A document submitted before (its earlier answer lost) is first looked
   * for at ETA by its internal ID, and adopted if ETA has it — a second submission of the same invoice
   * would otherwise be a second e-invoice.
   */
  async submit(unit: EinvoiceUnit, doc: EinvoiceDocument): Promise<EinvoiceDocument> {
    if (doc.status !== "pending") return doc;
    const client = this.clientFor(unit);
    if (doc.attempts > 0) {
      const now = this.deps.now();
      const found = await client.findSubmitted(
        doc.sourceNumber,
        new Date(Date.parse(doc.createdAt) - 3_600_000),
        new Date(now.getTime() + 300_000),
      );
      if (found === "unreachable") {
        return this.decided(
          doc,
          { status: "pending", messages: doc.messages, lastFailure: "eta_search_unreachable" },
          "pending",
        );
      }
      if (
        found !== null &&
        (found.status === "submitted" || found.status === "valid" || found.status === null)
      ) {
        const accepted = await this.deps.store.recordEtaAcceptance(doc.tenantId, doc.documentId, {
          authorityUuid: found.uuid,
          authorityLongId: found.longId,
          submissionId: found.submissionId,
        });
        return accepted === null
          ? ((await this.deps.store.documentById(doc.tenantId, doc.documentId)) ?? doc)
          : this.refresh(unit, accepted);
      }
    }
    const answer = await client.submit(doc.documentXml, doc.sourceNumber);
    if (answer.kind === "accepted") {
      const accepted = await this.deps.store.recordEtaAcceptance(doc.tenantId, doc.documentId, {
        authorityUuid: answer.uuid,
        authorityLongId: answer.longId,
        submissionId: answer.submissionId,
      });
      return accepted ?? (await this.deps.store.documentById(doc.tenantId, doc.documentId)) ?? doc;
    }
    if (answer.kind === "rejected")
      return this.decided(
        doc,
        { status: "rejected", messages: answer.messages, lastFailure: null },
        "pending",
      );
    return this.decided(
      doc,
      { status: "pending", messages: doc.messages, lastFailure: answer.failure },
      "pending",
    );
  }

  /** Asks ETA where a submitted document stands and records a decision. */
  async refresh(unit: EinvoiceUnit, doc: EinvoiceDocument): Promise<EinvoiceDocument> {
    if (doc.status !== "submitted" || doc.authorityUuid === null) return doc;
    const answer: EtaStatusAnswer = await this.clientFor(unit).status(doc.authorityUuid);
    if (answer.kind === "unreachable")
      return this.decided(
        doc,
        { status: "submitted", messages: doc.messages, lastFailure: answer.failure },
        "submitted",
      );
    switch (answer.status) {
      case "submitted":
        return doc;
      case "valid":
        return this.decided(
          doc,
          { status: "valid", messages: answer.messages, lastFailure: null },
          "submitted",
        );
      case "cancelled":
        return this.decided(
          doc,
          {
            status: "cancelled",
            messages: [
              ...answer.messages,
              {
                level: "info",
                code: "cancelled_at_eta",
                message: "the document was cancelled at ETA",
              },
            ],
            lastFailure: null,
          },
          "submitted",
        );
      case "invalid":
      case "rejected": {
        const messages =
          answer.messages.length > 0
            ? answer.messages
            : [
                {
                  level: "error" as const,
                  code: `eta_${answer.status}`,
                  message: `ETA reports the document ${answer.status}`,
                },
              ];
        return this.decided(doc, { status: "rejected", messages, lastFailure: null }, "submitted");
      }
    }
  }

  /** Submits, then waits a few seconds for ETA's validation — the issue route's wait. */
  async submitAndSettle(unit: EinvoiceUnit, doc: EinvoiceDocument): Promise<EinvoiceDocument> {
    let current = await this.submit(unit, doc);
    const polls = this.deps.validationPolls ?? 3;
    const delay = this.deps.validationPollDelayMs ?? 1000;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let i = 0; i < polls && current.status === "submitted"; i++) {
      await sleep(delay);
      current = await this.refresh(unit, current);
    }
    return current;
  }

  /**
   * Cancels a submitted or valid document at ETA, then records it `cancelled`. ETA decides the window
   * (`OperationPeriodOver`) and refuses a document a credit note still references
   * (`ActiveReferencingDocuments`); either is a 409 naming ETA's code.
   *
   * A refusal is checked against what ETA holds before it is believed (ADR-0550). ETA refuses to cancel a
   * document it has already cancelled, and that is exactly the answer a retry meets after an earlier
   * cancellation took effect at ETA and its answer was lost on the way back: without the check the
   * document stayed `valid` here while ETA held it cancelled, the invoice could be neither voided nor
   * cancelled, and the remedy the 503 named ("ask again") failed for ever. Measured live against the
   * local fake. A document cancelled at ETA by any route (the portal included) is recorded as such.
   */
  async cancel(
    unit: EinvoiceUnit,
    doc: EinvoiceDocument,
    reason: string,
  ): Promise<EinvoiceDocument> {
    if ((doc.status !== "valid" && doc.status !== "submitted") || doc.authorityUuid === null) {
      throw new EinvoiceRefused(
        409,
        "einvoice_state_unsupported",
        `an e-document in status ${doc.status} cannot be cancelled at ETA`,
      );
    }
    const client = this.clientFor(unit);
    const answer = await client.cancel(doc.authorityUuid, reason);
    if (answer.kind === "refused") {
      const held = await client.status(doc.authorityUuid);
      if (held.kind !== "unreachable" && held.status === "cancelled") {
        return this.decided(
          doc,
          {
            status: "cancelled",
            messages: [
              ...doc.messages,
              {
                level: "info",
                code: "cancelled_at_eta",
                message: `the document was already cancelled at ETA; recorded here (${reason})`,
              },
            ],
            lastFailure: null,
          },
          doc.status,
        );
      }
      throw new EinvoiceRefused(
        409,
        "einvoice_cancel_refused",
        `ETA refused the cancellation (${answer.code}): ${answer.message}`,
        { authorityCode: answer.code },
      );
    }
    if (answer.kind === "unreachable") {
      throw new EinvoiceRefused(
        503,
        "einvoice_authority_unreachable",
        `ETA could not be reached to cancel the document (${answer.failure}); ask again`,
      );
    }
    return this.decided(
      doc,
      {
        status: "cancelled",
        messages: [...doc.messages, { level: "info", code: "cancelled", message: reason }],
        lastFailure: null,
      },
      doc.status,
    );
  }
}
