import type { PgConnection } from "@crossengin/kernel-pg";
import type {
  SubjectAccessRequestChange,
  SubjectErasureProofInput,
  SubjectErasureScheduledDeletion,
  SubjectErasureWiring,
} from "@crossengin/operate-runtime";
import type { SubjectAccessRequest, SubjectAccessStatus } from "@crossengin/data-lineage";
import {
  buildSubjectErasureTombstone,
  SUBJECT_ERASURE_MANIFEST_FORMAT,
  subjectErasureManifestSha256,
  subjectErasureTombstoneId,
  type SubjectErasureManifest,
  type TombstoneRecord,
} from "@crossengin/tenant-lifecycle";

/** What the wiring writes through: the proof store and the request store, each inside a caller's transaction. */
export interface SubjectErasureWiringDeps {
  readonly tombstones: {
    writeWithin(
      tx: PgConnection,
      record: TombstoneRecord,
    ): Promise<{ readonly chainSequenceNumber: number | null }>;
  };
  readonly requests: {
    transitionWithin(
      tx: PgConnection,
      tenantId: string,
      requestId: string,
      from: readonly SubjectAccessStatus[],
      change: SubjectAccessRequestChange,
    ): Promise<SubjectAccessRequest | null>;
  };
  /**
   * Where the retained records whose obligation ends are scheduled for deletion (ADR-0621), in the
   * erasure's own transaction: a record kept with no schedule would be kept for ever by default.
   */
  readonly retentions: {
    scheduleWithin(
      tx: PgConnection,
      tenantId: string,
      requestId: string,
      rows: readonly SubjectErasureScheduledDeletion[],
    ): Promise<void>;
  };
  /**
   * The transaction the erasure's unit of work is running inside. Every entity write the erasure
   * made is in it, and so must the proof and the request's completion be, or a failure between them
   * would leave the records erased with no proof — or a proof of an erasure that rolled back.
   */
  readonly currentTransaction: () => PgConnection | undefined;
}

function manifestOf(proof: SubjectErasureProofInput): SubjectErasureManifest {
  return {
    format: SUBJECT_ERASURE_MANIFEST_FORMAT,
    tenantId: proof.tenantId,
    requestId: proof.requestId,
    executedAt: proof.executedAt,
    executedBy: proof.executedBy,
    subject: proof.subject,
    entries: proof.entries,
    referencing: proof.referencing,
    linksRemoved: proof.linksRemoved,
  };
}

/**
 * The deployment's half of a per-person erasure (ADR-0615): the signed proof — a
 * `data_subject_erasure` tombstone whose id and `retainedDataReference` commit to the digest of the
 * erasure's manifest — anchored in the tenant's audit chain, and the request moved to `complete`,
 * both in the transaction the records were erased in.
 */
export function buildSubjectErasureWiring(deps: SubjectErasureWiringDeps): SubjectErasureWiring {
  return {
    describe(proof) {
      const manifestSha256 = subjectErasureManifestSha256(manifestOf(proof));
      return { manifestSha256, tombstoneId: subjectErasureTombstoneId(manifestSha256) };
    },
    async finishWithin({ proof, scheduled, from, completedAt, completedBy }) {
      const tx = deps.currentTransaction();
      if (tx === undefined) {
        // Outside a transaction the proof would commit on its own, whatever happened to the records.
        throw new Error(
          "a per-person erasure's proof must be written inside the erasure's own transaction",
        );
      }
      const manifest = manifestOf(proof);
      const record = buildSubjectErasureTombstone({ manifest, approvedBy: proof.approvedBy });
      const stored = await deps.tombstones.writeWithin(tx, record);
      if (stored.chainSequenceNumber === null) {
        throw new Error("the erasure's proof was stored without a chain anchor");
      }
      await deps.retentions.scheduleWithin(tx, proof.tenantId, proof.requestId, scheduled);
      const request = await deps.requests.transitionWithin(
        tx,
        proof.tenantId,
        proof.requestId,
        from,
        {
          to: "complete",
          completedAt,
          completedBy,
          // What answered the request: the digest of the erasure's manifest, as an export's bundle digest is.
          bundleSha256: subjectErasureManifestSha256(manifest),
        },
      );
      return { request, chainSequenceNumber: stored.chainSequenceNumber };
    },
  };
}
