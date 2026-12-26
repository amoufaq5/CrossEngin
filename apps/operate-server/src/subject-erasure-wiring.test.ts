import type { PgConnection } from "@crossengin/kernel-pg";
import type {
  SubjectAccessRequestChange,
  SubjectErasureProofInput,
  SubjectErasureScheduledDeletion,
} from "@crossengin/operate-runtime";
import {
  TombstoneRecordSchema,
  verifyTombstoneHashes,
  type TombstoneRecord,
} from "@crossengin/tenant-lifecycle";
import { describe, expect, it } from "vitest";

import { buildSubjectErasureWiring } from "./subject-erasure-wiring.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const PROOF: SubjectErasureProofInput = {
  tenantId: TENANT,
  requestId: "sar_abcdefgh12",
  executedAt: "2026-03-02T10:00:00.000Z",
  executedBy: "00000000-0000-4000-8000-0000000000bb",
  approvedBy: "00000000-0000-4000-8000-0000000000aa",
  subject: {
    identifiers: [{ entity: "Contact", field: "email" }],
    identifierDigest: "ab".repeat(32),
    digestKeyVersion: 1,
  },
  entries: [
    { entity: "Contact", recordId: "c1", relation: "subject", outcome: "deleted" },
    {
      entity: "Staff",
      recordId: "s1",
      relation: "subject",
      outcome: "anonymised",
      fields: ["given_name"],
      obligation: "financial_transactions_7y",
    },
  ],
  referencing: [{ entity: "Claim", recordId: "k1", via: "staff_id -> Staff" }],
  linksRemoved: [],
};

const NO_RETENTIONS = { scheduleWithin: async () => undefined };

const TX = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PgConnection;

describe("buildSubjectErasureWiring (ADR-0615)", () => {
  it("writes the proof and completes the request in the erasure's own transaction", async () => {
    const written: { tx: PgConnection; record: TombstoneRecord }[] = [];
    const moved: { tx: PgConnection; change: SubjectAccessRequestChange }[] = [];
    const scheduled: { tx: PgConnection; rows: readonly SubjectErasureScheduledDeletion[] }[] = [];
    const wiring = buildSubjectErasureWiring({
      retentions: {
        scheduleWithin: async (tx, _t, _r, rows) => {
          scheduled.push({ tx, rows });
        },
      },
      tombstones: {
        writeWithin: async (tx, record) => {
          written.push({ tx, record });
          return { chainSequenceNumber: 12 };
        },
      },
      requests: {
        transitionWithin: async (tx, _t, _r, _from, change) => {
          moved.push({ tx, change });
          return null;
        },
      },
      currentTransaction: () => TX,
    });
    const described = wiring.describe(PROOF);
    const rows: readonly SubjectErasureScheduledDeletion[] = [
      {
        action: "delete",
        entity: "Patient",
        recordId: "p1",
        obligation: "medical_records_10y",
        retainUntil: "2037-03-02T10:00:00.000Z",
        depth: 0,
      },
    ];
    const out = await wiring.finishWithin({
      proof: PROOF,
      scheduled: rows,
      from: ["verified"],
      completedAt: PROOF.executedAt,
      completedBy: PROOF.executedBy,
    });
    expect(out.chainSequenceNumber).toBe(12);
    expect(written[0]?.tx).toBe(TX);
    expect(moved[0]?.tx).toBe(TX);
    // The schedule commits with the proof or not at all (ADR-0621).
    expect(scheduled[0]?.tx).toBe(TX);
    expect(scheduled[0]?.rows).toEqual(rows);
    const record = TombstoneRecordSchema.parse(written[0]?.record);
    expect(record.kind).toBe("data_subject_erasure");
    expect(record.id).toBe(described.tombstoneId);
    expect(record.relatedDeletionRequestId).toBe(PROOF.requestId);
    expect(record.executedBy).toBe(PROOF.executedBy);
    expect(record.approvedBy).toBe(PROOF.approvedBy);
    expect(record.retainedDataReference).toContain(described.manifestSha256);
    expect(verifyTombstoneHashes(record).proofOk).toBe(true);
    expect(moved[0]?.change).toEqual({
      to: "complete",
      completedAt: PROOF.executedAt,
      completedBy: PROOF.executedBy,
      bundleSha256: described.manifestSha256,
    });
  });

  it("refuses to write the proof outside a transaction", async () => {
    const wiring = buildSubjectErasureWiring({
      tombstones: { writeWithin: async () => ({ chainSequenceNumber: 1 }) },
      requests: { transitionWithin: async () => null },
      retentions: NO_RETENTIONS,
      currentTransaction: () => undefined,
    });
    await expect(
      wiring.finishWithin({
        proof: PROOF,
        scheduled: [],
        from: ["verified"],
        completedAt: PROOF.executedAt,
        completedBy: PROOF.executedBy,
      }),
    ).rejects.toThrow(/inside the erasure's own transaction/);
  });

  it("refuses a proof the chain did not anchor", async () => {
    const wiring = buildSubjectErasureWiring({
      tombstones: { writeWithin: async () => ({ chainSequenceNumber: null }) },
      requests: { transitionWithin: async () => null },
      retentions: NO_RETENTIONS,
      currentTransaction: () => TX,
    });
    await expect(
      wiring.finishWithin({
        proof: PROOF,
        scheduled: [],
        from: ["verified"],
        completedAt: PROOF.executedAt,
        completedBy: PROOF.executedBy,
      }),
    ).rejects.toThrow(/without a chain anchor/);
  });
});
