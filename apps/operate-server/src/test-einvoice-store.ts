import type { PgConnection } from "@crossengin/kernel-pg";

import type { EinvoiceDocument, EinvoiceDocumentStatus, EinvoiceUnit } from "./einvoice-model.js";
import type {
  ChainedIssue,
  EinvoiceDocumentInsert,
  EinvoiceGuardFacts,
  EinvoiceOutcome,
  EinvoiceStorePort,
  EtaAcceptance,
  EinvoiceUnitCredentialUpdate,
  EinvoiceUnitInsert,
  EinvoiceUnitRenewal,
} from "./einvoice-store.js";

/** The rows the live-source index excludes (ADR-0545 adds `cancelled`). */
function isLive(d: EinvoiceDocument): boolean {
  return d.status !== "rejected" && d.status !== "cancelled";
}

const GENESIS =
  "NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==";

/**
 * **Test double**: the e-invoicing store's rows in memory, with the two properties the Postgres store
 * gets from the database reproduced — the unit lock serialises `issueOnChain`, and at most one live
 * (non-rejected) document per source exists — so a concurrency test exercises the same contract.
 */
export class InMemoryEinvoiceStore implements EinvoiceStorePort {
  readonly units = new Map<string, EinvoiceUnit>();
  readonly documents = new Map<string, EinvoiceDocument>();
  private lock: Promise<void> = Promise.resolve();
  private clock = 0;

  private key(tenantId: string, id: string): string {
    return `${tenantId}/${id}`;
  }

  private stamp(): string {
    this.clock += 1;
    return new Date(Date.UTC(2026, 11, 1) + this.clock * 1000).toISOString();
  }

  async createUnit(u: EinvoiceUnitInsert): Promise<EinvoiceUnit | null> {
    const k = this.key(u.tenantId, u.unitId);
    if (this.units.has(k)) return null;
    const at = this.stamp();
    const unit: EinvoiceUnit = {
      ...u,
      certificate: null,
      complianceTokenSealed: null,
      productionTokenSealed: null,
      lastIcv: 0,
      lastInvoiceHash: GENESIS,
      createdAt: at,
      updatedAt: at,
    };
    this.units.set(k, unit);
    return unit;
  }

  async getUnit(tenantId: string, unitId: string): Promise<EinvoiceUnit | null> {
    return this.units.get(this.key(tenantId, unitId)) ?? null;
  }

  async activeUnit(tenantId: string): Promise<EinvoiceUnit | null> {
    return (
      [...this.units.values()].find((u) => u.tenantId === tenantId && u.status === "active") ?? null
    );
  }

  async updateUnitCredentials(
    tenantId: string,
    unitId: string,
    update: EinvoiceUnitCredentialUpdate,
  ): Promise<EinvoiceUnit | null> {
    const k = this.key(tenantId, unitId);
    const u = this.units.get(k);
    if (u === undefined) return null;
    const next = { ...u, ...update, updatedAt: this.stamp() };
    this.units.set(k, next);
    return next;
  }

  async renewUnitCredentials(
    tenantId: string,
    unitId: string,
    renew: (unit: EinvoiceUnit) => Promise<EinvoiceUnitRenewal>,
  ): Promise<EinvoiceUnit> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise((r) => (release = r));
    await previous;
    try {
      const k = this.key(tenantId, unitId);
      const unit = this.units.get(k);
      if (unit === undefined) throw new Error(`no unit ${unitId}`);
      const next = await renew(unit);
      const renewed = { ...this.units.get(k)!, ...next, updatedAt: this.stamp() };
      this.units.set(k, renewed);
      return renewed;
    } finally {
      release();
    }
  }

  async issueOnChain(
    tenantId: string,
    unitId: string,
    build: (unit: EinvoiceUnit, tx: PgConnection) => Promise<ChainedIssue>,
  ): Promise<EinvoiceDocument> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise((r) => (release = r));
    await previous;
    try {
      const k = this.key(tenantId, unitId);
      const unit = this.units.get(k);
      if (unit === undefined) throw new Error(`no unit ${unitId}`);
      const issue = await build(unit, {} as PgConnection);
      const d: EinvoiceDocumentInsert = issue.document;
      for (const existing of this.documents.values()) {
        if (
          existing.tenantId === tenantId &&
          existing.sourceId === d.sourceId &&
          isLive(existing)
        ) {
          throw Object.assign(new Error("duplicate key value violates unique constraint"), {
            code: "23505",
          });
        }
      }
      const doc: EinvoiceDocument = {
        ...d,
        authorityXml: null,
        status: "pending",
        messages: [],
        attempts: 0,
        lastAttemptAt: null,
        lastFailure: null,
        decidedAt: null,
        createdAt: this.stamp(),
        authorityUuid: null,
        authorityLongId: null,
        submissionId: null,
      };
      this.documents.set(this.key(tenantId, d.documentId), doc);
      if (issue.nextHead !== null)
        this.units.set(k, {
          ...unit,
          lastIcv: issue.nextHead.lastIcv,
          lastInvoiceHash: issue.nextHead.lastInvoiceHash,
        });
      return doc;
    } finally {
      release();
    }
  }

  async liveDocument(tenantId: string, sourceId: string): Promise<EinvoiceDocument | null> {
    return (
      [...this.documents.values()].find(
        (d) => d.tenantId === tenantId && d.sourceId === sourceId && isLive(d),
      ) ?? null
    );
  }

  async documentsForSource(
    tenantId: string,
    sourceId: string,
  ): Promise<readonly EinvoiceDocument[]> {
    return [...this.documents.values()]
      .filter((d) => d.tenantId === tenantId && d.sourceId === sourceId)
      .reverse();
  }

  async documentById(tenantId: string, documentId: string): Promise<EinvoiceDocument | null> {
    return this.documents.get(this.key(tenantId, documentId)) ?? null;
  }

  async pendingDocuments(tenantId: string, limit: number): Promise<readonly EinvoiceDocument[]> {
    return [...this.documents.values()]
      .filter((d) => d.tenantId === tenantId && d.status === "pending")
      .slice(0, limit);
  }

  async recordOutcome(
    tenantId: string,
    documentId: string,
    o: EinvoiceOutcome,
    from: EinvoiceDocumentStatus = "pending",
  ): Promise<EinvoiceDocument | null> {
    const k = this.key(tenantId, documentId);
    const d = this.documents.get(k);
    if (d === undefined || d.status !== from) return null;
    const next: EinvoiceDocument = {
      ...d,
      status: o.status,
      messages: o.messages,
      authorityXml: o.authorityXml ?? d.authorityXml,
      qr: o.qr ?? d.qr,
      lastFailure: o.lastFailure,
      attempts: d.attempts + 1,
      lastAttemptAt: this.stamp(),
      decidedAt: o.status === "pending" || o.status === "submitted" ? null : this.stamp(),
    };
    this.documents.set(k, next);
    return next;
  }

  async recordEtaAcceptance(
    tenantId: string,
    documentId: string,
    a: EtaAcceptance,
  ): Promise<EinvoiceDocument | null> {
    const k = this.key(tenantId, documentId);
    const d = this.documents.get(k);
    if (d === undefined || d.status !== "pending") return null;
    const next: EinvoiceDocument = {
      ...d,
      status: "submitted",
      authorityUuid: a.authorityUuid,
      authorityLongId: a.authorityLongId,
      submissionId: a.submissionId,
      lastFailure: null,
      attempts: d.attempts + 1,
      lastAttemptAt: this.stamp(),
    };
    this.documents.set(k, next);
    return next;
  }

  async documentsAwaitingValidation(
    tenantId: string,
    limit: number,
  ): Promise<readonly EinvoiceDocument[]> {
    return [...this.documents.values()]
      .filter((d) => d.tenantId === tenantId && d.status === "submitted")
      .slice(0, limit);
  }

  async guardFacts(tenantId: string, sourceId: string | null): Promise<EinvoiceGuardFacts> {
    const unit = await this.activeUnit(tenantId);
    const activeUnit = unit !== null;
    const activeJurisdiction = unit?.jurisdiction ?? null;
    if (sourceId === null) return { activeUnit, activeJurisdiction, live: null };
    const live = await this.liveDocument(tenantId, sourceId);
    return {
      activeUnit,
      activeJurisdiction,
      live:
        live === null
          ? null
          : { documentId: live.documentId, documentKind: live.documentKind, status: live.status },
    };
  }
}
