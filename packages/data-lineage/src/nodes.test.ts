import { describe, expect, it } from "vitest";
import {
  DATA_CLASSIFICATIONS as FIELD_CLASSIFICATIONS,
  AUDIT_REQUIRED_DATA_CLASSIFICATIONS,
} from "@crossengin/types/meta-schema";
import {
  CLASSIFICATION_SENSITIVITY,
  DATA_CLASSIFICATIONS,
  FIELD_CLASSIFICATION_OF_LINEAGE_CLASSIFICATION,
  LINEAGE_CLASSIFICATION_OF_FIELD_CLASSIFICATION,
  LINEAGE_NODE_KINDS,
  LineageNodeSchema,
  NODE_LIFECYCLE_STATUSES,
  NODE_LIFECYCLE_TRANSITIONS,
  REGULATED_CLASSIFICATIONS,
  canTransitionNode,
  isHigherSensitivity,
  isRegulatedNode,
  isWithinRetention,
  maxSensitivityOf,
  type LineageNode,
} from "./nodes.js";

const baseNode: LineageNode = {
  id: "lng_userstable",
  tenantId: "11111111-1111-1111-1111-111111111111",
  kind: "source_table",
  label: "Users table",
  status: "active",
  classification: "pii_personal",
  rowCount: 10_000,
  columnCount: 20,
  sizeBytes: 1_000_000,
  contentSha256: "a".repeat(64),
  storageUri: "postgres://meta/users",
  externalRef: null,
  sourcePackage: "@crossengin/migration",
  createdAt: "2026-05-16T10:00:00.000Z",
  createdByUserId: "22222222-2222-2222-2222-222222222222",
  createdBySystem: null,
  frozenAt: null,
  frozenSha256: null,
  purgedAt: null,
  tombstonedAt: null,
  retentionUntil: "2032-05-16T10:00:00.000Z",
  minimumKAnonymity: null,
};

describe("constants", () => {
  it("has 14 node kinds", () => {
    expect(LINEAGE_NODE_KINDS).toHaveLength(14);
  });
  it("has 6 data classifications", () => {
    expect(DATA_CLASSIFICATIONS).toHaveLength(6);
  });
  it("has 5 lifecycle statuses", () => {
    expect(NODE_LIFECYCLE_STATUSES).toHaveLength(5);
  });
  it("REGULATED includes pii/phi/financial", () => {
    expect(REGULATED_CLASSIFICATIONS.has("pii_personal")).toBe(true);
    expect(REGULATED_CLASSIFICATIONS.has("phi_protected")).toBe(true);
    expect(REGULATED_CLASSIFICATIONS.has("regulated_financial")).toBe(true);
    expect(REGULATED_CLASSIFICATIONS.has("public")).toBe(false);
  });
  it("sensitivity ordering: phi > financial > pii > confidential > internal > public", () => {
    expect(CLASSIFICATION_SENSITIVITY.phi_protected).toBeGreaterThan(
      CLASSIFICATION_SENSITIVITY.regulated_financial,
    );
    expect(CLASSIFICATION_SENSITIVITY.regulated_financial).toBeGreaterThan(
      CLASSIFICATION_SENSITIVITY.pii_personal,
    );
    expect(CLASSIFICATION_SENSITIVITY.public).toBe(0);
  });
});

describe("canTransitionNode", () => {
  it("allows active → frozen", () => {
    expect(canTransitionNode("active", "frozen")).toBe(true);
  });
  it("blocks active → active (no self-transition)", () => {
    expect(canTransitionNode("active", "active")).toBe(false);
  });
  it("tombstoned is terminal", () => {
    expect(NODE_LIFECYCLE_TRANSITIONS.tombstoned).toEqual([]);
  });
});

describe("LineageNodeSchema", () => {
  it("accepts an active source_table", () => {
    expect(() => LineageNodeSchema.parse(baseNode)).not.toThrow();
  });

  it("rejects neither user nor system actor", () => {
    expect(() =>
      LineageNodeSchema.parse({
        ...baseNode,
        createdByUserId: null,
      }),
    ).toThrow(/either createdByUserId or createdBySystem/);
  });

  it("rejects frozen without frozenAt + frozenSha256", () => {
    expect(() =>
      LineageNodeSchema.parse({ ...baseNode, status: "frozen" }),
    ).toThrow(/frozen node requires frozenAt \+ frozenSha256/);
  });

  it("rejects purged without purgedAt", () => {
    expect(() =>
      LineageNodeSchema.parse({ ...baseNode, status: "purged" }),
    ).toThrow(/purgedAt/);
  });

  it("rejects aggregation_result without minimumKAnonymity", () => {
    expect(() =>
      LineageNodeSchema.parse({
        ...baseNode,
        kind: "aggregation_result",
      }),
    ).toThrow(/k-anonymity floor/);
  });

  it("rejects redacted_view classified as pii_personal (must downgrade)", () => {
    expect(() =>
      LineageNodeSchema.parse({ ...baseNode, kind: "redacted_view" }),
    ).toThrow(/redacted_view classification must downgrade/);
  });

  it("rejects tenant_export without tenantId", () => {
    expect(() =>
      LineageNodeSchema.parse({
        ...baseNode,
        kind: "tenant_export",
        tenantId: null,
      }),
    ).toThrow(/tenant_export requires tenantId/);
  });
});

describe("isRegulatedNode", () => {
  it("flags pii_personal as regulated", () => {
    expect(isRegulatedNode(baseNode)).toBe(true);
  });
  it("does not flag public", () => {
    expect(
      isRegulatedNode({ ...baseNode, classification: "public" }),
    ).toBe(false);
  });
});

describe("isHigherSensitivity", () => {
  it("phi > pii", () => {
    expect(isHigherSensitivity("phi_protected", "pii_personal")).toBe(true);
  });
  it("public !> internal", () => {
    expect(isHigherSensitivity("public", "internal")).toBe(false);
  });
});

describe("maxSensitivityOf", () => {
  it("returns public for empty list", () => {
    expect(maxSensitivityOf([])).toBe("public");
  });
  it("returns highest of inputs", () => {
    expect(
      maxSensitivityOf(["internal", "pii_personal", "confidential"]),
    ).toBe("pii_personal");
  });
});

describe("isWithinRetention", () => {
  it("returns true before retentionUntil", () => {
    expect(
      isWithinRetention(baseNode, new Date("2026-12-01T00:00:00Z")),
    ).toBe(true);
  });
  it("returns false past retentionUntil", () => {
    expect(
      isWithinRetention(baseNode, new Date("2033-01-01T00:00:00Z")),
    ).toBe(false);
  });
  it("returns true when retentionUntil is null (indefinite)", () => {
    expect(
      isWithinRetention(
        { ...baseNode, retentionUntil: null },
        new Date("2099-01-01T00:00:00Z"),
      ),
    ).toBe(true);
  });
});

describe("LINEAGE_CLASSIFICATION_OF_FIELD_CLASSIFICATION (ADR-0613)", () => {
  it("answers every field classification and nothing else", () => {
    expect(Object.keys(LINEAGE_CLASSIFICATION_OF_FIELD_CLASSIFICATION).sort()).toEqual(
      [...FIELD_CLASSIFICATIONS].sort(),
    );
  });

  it("is a bijection onto the lineage vocabulary, so the derived inverse is exact", () => {
    const images = Object.values(LINEAGE_CLASSIFICATION_OF_FIELD_CLASSIFICATION);
    expect(new Set(images).size).toBe(images.length);
    expect([...images].sort()).toEqual([...DATA_CLASSIFICATIONS].sort());
    for (const field of FIELD_CLASSIFICATIONS) {
      const lineage = LINEAGE_CLASSIFICATION_OF_FIELD_CLASSIFICATION[field];
      expect(FIELD_CLASSIFICATION_OF_LINEAGE_CLASSIFICATION[lineage]).toBe(field);
    }
  });

  it("is regulated here exactly when the field class is pii, phi or regulated", () => {
    const regulatedInKernel = new Set(["pii", "phi", "regulated"]);
    for (const field of FIELD_CLASSIFICATIONS) {
      expect(REGULATED_CLASSIFICATIONS.has(LINEAGE_CLASSIFICATION_OF_FIELD_CLASSIFICATION[field])).toBe(
        regulatedInKernel.has(field),
      );
    }
  });

  it("never ranks an audit-required field class below a class that does not require an audit", () => {
    const rank = (f: (typeof FIELD_CLASSIFICATIONS)[number]): number =>
      CLASSIFICATION_SENSITIVITY[LINEAGE_CLASSIFICATION_OF_FIELD_CLASSIFICATION[f]];
    const audited = FIELD_CLASSIFICATIONS.filter((f) => AUDIT_REQUIRED_DATA_CLASSIFICATIONS.has(f));
    const unaudited = FIELD_CLASSIFICATIONS.filter((f) => !AUDIT_REQUIRED_DATA_CLASSIFICATIONS.has(f));
    expect(audited.length).toBeGreaterThan(0);
    for (const a of audited) for (const u of unaudited) expect(rank(a)).toBeGreaterThan(rank(u));
  });
});
