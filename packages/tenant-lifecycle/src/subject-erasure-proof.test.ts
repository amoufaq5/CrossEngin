import { describe, expect, it } from "vitest";

import {
  buildSubjectErasureTombstone,
  canonicalSubjectErasureManifest,
  subjectErasureManifestSha256,
  subjectErasureTombstoneId,
  type SubjectErasureManifest,
} from "./subject-erasure-proof.js";
import { verifyTombstoneHashes } from "./tombstone-proof.js";
import { TENANT_WIDE_ERASURE_HONOURS, tenantWideErasureRefusal } from "./tombstones.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const DIGEST = "a".repeat(64);

function manifest(over: Partial<SubjectErasureManifest> = {}): SubjectErasureManifest {
  return {
    format: "crossengin.subject-erasure.v2",
    tenantId: TENANT,
    requestId: "sar_abcdefgh12345678",
    executedAt: "2026-12-24T10:00:00.000Z",
    executedBy: "22222222-2222-4222-8222-222222222222",
    subject: {
      identifiers: [{ entity: "Contact", field: "email" }],
      identifierDigest: DIGEST,
      digestKeyVersion: 1,
    },
    entries: [
      { entity: "Contact", recordId: "rec_b", relation: "subject", outcome: "deleted" },
      {
        entity: "Employee",
        recordId: "rec_a",
        relation: "subject",
        outcome: "anonymised",
        fields: ["work_email", "given_name"],
      },
      {
        entity: "Patient",
        recordId: "rec_c",
        relation: "subject",
        outcome: "retained",
        obligation: "medical_records_10y",
      },
    ],
    referencing: [{ entity: "Expense", recordId: "rec_x", via: "employee_id -> Employee" }],
    linksRemoved: [],
    ...over,
  };
}

describe("the per-person erasure proof", () => {
  it("commits to a scheduled deletion, a cleared reference and a removed link (ADR-0621)", () => {
    const base = manifest();
    const sha = subjectErasureManifestSha256(base);
    const scheduled = manifest({
      entries: base.entries.map((e) =>
        e.outcome === "retained" ? { ...e, retainUntil: "2037-12-24T10:00:00.000Z" } : e,
      ),
    });
    const cleared = manifest({
      referencing: [
        {
          entity: "Activity",
          recordId: "rec_y",
          via: "contact_id -> Contact",
          afterErasure: "reference_cleared_by_erasure",
        },
      ],
    });
    const linked = manifest({
      linksRemoved: [{ association: "Contact-Project", leftId: "rec_b", rightId: "rec_p" }],
    });
    const digests = [sha, scheduled, cleared, linked].map((m) =>
      typeof m === "string" ? m : subjectErasureManifestSha256(m),
    );
    expect(new Set(digests).size).toBe(4);
    const twoLinks = [
      { association: "Contact-Project", leftId: "rec_b", rightId: "rec_q" },
      { association: "Contact-Project", leftId: "rec_b", rightId: "rec_p" },
    ];
    expect(subjectErasureManifestSha256(manifest({ linksRemoved: twoLinks }))).toBe(
      subjectErasureManifestSha256(manifest({ linksRemoved: [...twoLinks].reverse() })),
    );
  });

  it("digests the same manifest equally whatever order its lists arrive in", () => {
    const a = manifest();
    const b = manifest({ entries: [...a.entries].reverse() });
    expect(subjectErasureManifestSha256(a)).toBe(subjectErasureManifestSha256(b));
    expect(canonicalSubjectErasureManifest(a)).not.toContain("@");
  });

  it("builds a v1 data_subject_erasure whose id and reference commit to the manifest", () => {
    const m = manifest();
    const sha = subjectErasureManifestSha256(m);
    const t = buildSubjectErasureTombstone({
      manifest: m,
      approvedBy: "33333333-3333-4333-8333-333333333333",
    });
    expect(t.kind).toBe("data_subject_erasure");
    expect(t.proofVersion).toBe("v1");
    expect(t.id).toBe(subjectErasureTombstoneId(sha));
    expect(t.retainedDataReference).toBe(`subject-erasure-manifest:sha256:${sha}`);
    expect(t.relatedDeletionRequestId).toBe("sar_abcdefgh12345678");
    expect(t.subjectIdentifier).toBe(`hmac-sha256:v1:${DIGEST}`);
    expect(t.scope.tables).toEqual(["entity:Contact", "entity:Employee"]);
    expect(t.scope.rowCount).toBe(2);
    expect(t.scope.schemas).toEqual([]);
    expect(t.retainedReason).toBe("1 record(s) kept under medical_records_10y");
    expect(verifyTombstoneHashes(t)).toEqual({ contentManifestOk: true, proofOk: true });
  });

  it("moves the proof when the manifest changes", () => {
    const a = buildSubjectErasureTombstone({
      manifest: manifest(),
      approvedBy: "33333333-3333-4333-8333-333333333333",
    });
    const b = buildSubjectErasureTombstone({
      manifest: manifest({ referencing: [] }),
      approvedBy: "33333333-3333-4333-8333-333333333333",
    });
    expect(a.id).not.toBe(b.id);
    expect(a.proofSha256).not.toBe(b.proofSha256);
  });

  it("refuses the same person as executor and approver", () => {
    expect(() =>
      buildSubjectErasureTombstone({
        manifest: manifest(),
        approvedBy: "22222222-2222-4222-8222-222222222222",
      }),
    ).toThrow(/four-eyes/);
  });

  it("leaves the tenant-wide pipeline refusing this kind, pointing at the per-person erasure", () => {
    expect(TENANT_WIDE_ERASURE_HONOURS.data_subject_erasure).toBe(false);
    expect(tenantWideErasureRefusal("data_subject_erasure")).toMatch(/ADR-0615/);
  });
});
