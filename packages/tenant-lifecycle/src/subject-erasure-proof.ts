import { sha256 } from "@crossengin/crypto";

import { canonicalStringify, populateTombstoneHashes } from "./tombstone-proof.js";
import { TombstoneRecordSchema, type TombstoneRecord } from "./tombstones.js";

/*
 * The proof one person's erasure writes (ADR-0615).
 *
 * Two artefacts, and the split is the design. The **manifest** lists every record the erasure acted
 * on — deleted, anonymised (with the fields replaced) or retained (with the obligation that keeps it) —
 * and every record that only referenced one of them and was left alone. It names records by entity and
 * id and fields by name, and **never a value**: the person's identifier appears only as the keyed
 * digest the request already stores. The **tombstone** is an ordinary `data_subject_erasure` record in
 * `meta.tenant_tombstones`, anchored in the tenant's forensic chain by the tombstone store like every
 * other, and it commits to the manifest twice: its id is the manifest's digest (so the proof bytes,
 * which commit to the id, commit to the manifest), and its `retainedDataReference` names the digest in
 * full. The manifest itself is recorded in the request's own audit row, which the audit chain anchors.
 *
 * Proof version `v1`, deliberately. v2 and later commit to a deployment's capability declaration and a
 * tenant-wide record-storage claim, which describe a tenant's deletion; neither says anything about one
 * person's records, and signing them here would put a company-wide claim on a per-person proof.
 */

export const SUBJECT_ERASURE_MANIFEST_FORMAT = "crossengin.subject-erasure.v1";
const MANIFEST_DOMAIN_TAG = "crossengin.subject-erasure.manifest.v1\n";

export const SUBJECT_ERASURE_OUTCOMES = ["deleted", "anonymised", "retained"] as const;
export type SubjectErasureOutcome = (typeof SUBJECT_ERASURE_OUTCOMES)[number];

/** One record the erasure acted on. `fields` for `anonymised`, `obligation` for `retained`. */
export interface SubjectErasureEntry {
  readonly entity: string;
  readonly recordId: string;
  /** How the record stood to the person: their own (`subject`) or owned by their own (`owned`). */
  readonly relation: "subject" | "owned";
  readonly outcome: SubjectErasureOutcome;
  readonly fields?: readonly string[];
  readonly obligation?: string;
}

/** A record that only referenced one of the person's records, and was left alone. */
export interface SubjectErasureReference {
  readonly entity: string;
  readonly recordId: string;
  /** `<field> -> <target entity>`. */
  readonly via: string;
}

export interface SubjectErasureManifest {
  readonly format: typeof SUBJECT_ERASURE_MANIFEST_FORMAT;
  readonly tenantId: string;
  readonly requestId: string;
  readonly executedAt: string;
  readonly executedBy: string;
  /** The identifiers searched (entity and field, never a value) and the keyed digest of the value. */
  readonly subject: {
    readonly identifiers: readonly { readonly entity: string; readonly field: string }[];
    readonly identifierDigest: string;
    readonly digestKeyVersion: number;
  };
  readonly entries: readonly SubjectErasureEntry[];
  readonly referencing: readonly SubjectErasureReference[];
}

function byKey<T extends { readonly entity: string; readonly recordId: string }>(
  a: T,
  b: T,
): number {
  return a.entity === b.entity
    ? a.recordId < b.recordId
      ? -1
      : a.recordId > b.recordId
        ? 1
        : 0
    : a.entity < b.entity
      ? -1
      : 1;
}

/** The manifest with every list in a fixed order, so equal manifests digest equally. */
export function normaliseSubjectErasureManifest(m: SubjectErasureManifest): SubjectErasureManifest {
  return {
    ...m,
    subject: {
      ...m.subject,
      identifiers: [...m.subject.identifiers].sort((a, b) =>
        a.entity === b.entity ? (a.field < b.field ? -1 : 1) : a.entity < b.entity ? -1 : 1,
      ),
    },
    entries: [...m.entries]
      .map((e) => (e.fields !== undefined ? { ...e, fields: [...e.fields].sort() } : e))
      .sort(byKey),
    referencing: [...m.referencing].sort(byKey),
  };
}

export function canonicalSubjectErasureManifest(m: SubjectErasureManifest): string {
  return canonicalStringify(normaliseSubjectErasureManifest(m));
}

export function subjectErasureManifestSha256(m: SubjectErasureManifest): string {
  return sha256(MANIFEST_DOMAIN_TAG + canonicalSubjectErasureManifest(m));
}

/** `tomb_` and the first 40 hex characters of the manifest's digest: the id the proof commits to. */
export function subjectErasureTombstoneId(manifestSha256: string): string {
  return `tomb_${manifestSha256.slice(0, 40)}`;
}

export interface SubjectErasureTombstoneInput {
  readonly manifest: SubjectErasureManifest;
  /** Who submitted the request, the second of the two people a tombstone names (four-eyes). */
  readonly approvedBy: string;
}

/**
 * The tombstone for one person's erasure, hashed and ready for `PostgresTombstoneStore.writeWithin`
 * (which replaces `anchors` with the chain entry it appends). Throws when the result fails the record
 * contract — a proof that cannot be stored must stop the erasure, which then rolls back.
 */
export function buildSubjectErasureTombstone(input: SubjectErasureTombstoneInput): TombstoneRecord {
  const m = normaliseSubjectErasureManifest(input.manifest);
  const manifestSha256 = subjectErasureManifestSha256(m);
  const destroyed = m.entries.filter((e) => e.outcome !== "retained");
  const retained = m.entries.filter((e) => e.outcome === "retained");
  const obligations = [...new Set(retained.map((e) => e.obligation ?? "unstated"))].sort();
  const hashed = populateTombstoneHashes({
    id: subjectErasureTombstoneId(manifestSha256),
    kind: "data_subject_erasure" as const,
    tenantId: m.tenantId,
    subjectIdentifier: `hmac-sha256:v${m.subject.digestKeyVersion.toString()}:${m.subject.identifierDigest}`,
    relatedDeletionRequestId: m.requestId,
    deletedAt: m.executedAt,
    executedBy: m.executedBy,
    approvedBy: input.approvedBy,
    scope: {
      schemas: [],
      tables: [...new Set(destroyed.map((e) => `entity:${e.entity}`))].sort(),
      objectStorageBuckets: [],
      backupGenerations: [],
      searchIndexes: [],
      cacheKeys: [],
      rowCount: destroyed.length,
      storageBytes: 0,
      fileCount: 0,
    },
    proofVersion: "v1" as const,
    // Always set: it is where the manifest is named, retained records or not.
    retainedDataReference: `subject-erasure-manifest:sha256:${manifestSha256}`,
    ...(retained.length > 0
      ? {
          retainedReason: `${retained.length.toString()} record(s) kept under ${obligations.join(", ")}`,
        }
      : {}),
    anchors: [
      // A placeholder the store replaces with the chain entry it appends; the contract needs one.
      {
        kind: "internal_audit_log" as const,
        reference: `pending:${manifestSha256}`,
        anchoredAt: m.executedAt,
      },
    ],
    invalidationOfPriorTombstoneId: null,
  });
  return TombstoneRecordSchema.parse(hashed);
}
