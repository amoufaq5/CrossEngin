import { describe, expect, it } from "vitest";
import type { Entity, EntityErasure, Field } from "@crossengin/types/meta-schema";
import { EntitySchema, ERASURE_RETENTION_OBLIGATIONS } from "@crossengin/types/meta-schema";

import {
  ERASURE_MARKER_TEXT_LENGTH,
  ERASURE_RETENTION_MAX_YEARS,
  ERASURE_RETENTION_PERIOD_YEARS,
  ERASURE_RETENTION_REVIEW_INTERVAL_YEARS,
  erasureCascadeConflicts,
  erasureRetentionEndsAfter,
  erasureRetentionEndsAt,
  erasureRetentionPeriodRefusal,
  erasureReviewDueAfter,
  erasureReviewDueAfterMonths,
  erasureReviewIntervalRefusal,
  ERASURE_REVIEW_INTERVAL_MAX_MONTHS,
  ERASURE_REVIEW_INTERVAL_MIN_MONTHS,
  isErasureRetentionObligation,
  erasureReplacementFor,
  erasureReplacementValue,
  subjectErasureEntities,
  validateErasureDeclarations,
} from "./erasure.js";
import { ManifestValidationError } from "./errors.js";
import type { Manifest } from "./types.js";
import { validateManifest } from "./validate.js";

const meta = { name: "T", slug: "t/erasure", version: "1.0.0" } as const;

function manifest(parts: Partial<Manifest>): Manifest {
  return { manifestVersion: "1.0", meta, ...parts };
}

const email: Field = {
  name: "email",
  type: { kind: "email" },
  classification: "pii",
  dataSubject: true,
};
const name: Field = {
  name: "name",
  type: { kind: "text", maxLength: 100 },
  required: true,
  classification: "pii",
};

function person(erasure?: EntityErasure, extra: Field[] = []): Entity {
  return {
    name: "Person",
    fields: [email, name, ...extra],
    ...(erasure !== undefined ? { erasure } : {}),
  };
}

function refusal(m: Manifest): string {
  try {
    validateErasureDeclarations(m);
  } catch (err) {
    expect(err).toBeInstanceOf(ManifestValidationError);
    return (err as ManifestValidationError).message;
  }
  throw new Error("expected the declaration to be refused");
}

describe("erasureReplacementFor", () => {
  it("clears an optional field of any kind", () => {
    expect(erasureReplacementFor({ name: "d", type: { kind: "date" } })).toBe("null");
    expect(erasureReplacementFor({ name: "p", type: { kind: "phone" } })).toBe("null");
  });
  it("marks a required text, long text or email field", () => {
    expect(erasureReplacementFor({ name: "n", type: { kind: "text" }, required: true })).toBe(
      "marker_text",
    );
    expect(erasureReplacementFor({ name: "n", type: { kind: "long_text" }, required: true })).toBe(
      "marker_text",
    );
    expect(erasureReplacementFor({ name: "e", type: { kind: "email" }, required: true })).toBe(
      "marker_email",
    );
  });
  it("refuses a required text column too short for the marker, and any other required kind", () => {
    const short = erasureReplacementFor({
      name: "n",
      type: { kind: "text", maxLength: ERASURE_MARKER_TEXT_LENGTH - 1 },
      required: true,
    });
    expect(typeof short).toBe("object");
    expect(
      typeof erasureReplacementFor({
        name: "n",
        type: { kind: "text", maxLength: ERASURE_MARKER_TEXT_LENGTH },
        required: true,
      }),
    ).toBe("string");
    expect(
      typeof erasureReplacementFor({ name: "d", type: { kind: "date" }, required: true }),
    ).toBe("object");
  });
  it("builds a marker that fits its own declared length", () => {
    expect(erasureReplacementValue("marker_text", "0123456789ab")).toHaveLength(
      ERASURE_MARKER_TEXT_LENGTH,
    );
    expect(erasureReplacementValue("marker_email", "0123456789ab")).toBe(
      "erased-0123456789ab@erased.invalid",
    );
    expect(erasureReplacementValue("null", "0123456789ab")).toBeNull();
  });
});

describe("EntitySchema.erasure", () => {
  it("accepts a declaration and refuses an unknown key or obligation", () => {
    expect(
      EntitySchema.safeParse(person({ action: "delete", reason: "kept for nothing" })).success,
    ).toBe(true);
    expect(
      EntitySchema.safeParse(
        person({ action: "delete", reason: "x", extra: 1 } as unknown as EntityErasure),
      ).success,
    ).toBe(false);
    expect(
      EntitySchema.safeParse(
        person({
          action: "retain",
          reason: "x",
          obligation: "forever",
        } as unknown as EntityErasure),
      ).success,
    ).toBe(false);
    expect(ERASURE_RETENTION_OBLIGATIONS).not.toContain("none");
  });
});

describe("validateErasureDeclarations", () => {
  it("accepts each action in its own shape", () => {
    const declarations: readonly EntityErasure[] = [
      { action: "delete", reason: "nothing keeps it" },
      { action: "retain", reason: "tax", obligation: "tax_records_7y" },
      { action: "anonymise", reason: "referenced", anonymiseFields: ["email", "name"] },
    ];
    for (const e of declarations) {
      expect(() => validateErasureDeclarations(manifest({ entities: [person(e)] }))).not.toThrow();
    }
  });

  it("refuses a retain with no obligation", () => {
    expect(refusal(manifest({ entities: [person({ action: "retain", reason: "kept" })] }))).toMatch(
      /legal obligation/,
    );
  });

  it("refuses fields on delete and retain, and an obligation on delete", () => {
    expect(
      refusal(
        manifest({
          entities: [person({ action: "delete", reason: "x", anonymiseFields: ["email"] })],
        }),
      ),
    ).toMatch(/anonymiseFields is for anonymise/);
    expect(
      refusal(
        manifest({
          entities: [person({ action: "delete", reason: "x", obligation: "tax_records_7y" })],
        }),
      ),
    ).toMatch(/names no obligation/);
  });

  it("refuses an anonymise that names no fields, an unknown field, a duplicate, or one it cannot replace", () => {
    expect(refusal(manifest({ entities: [person({ action: "anonymise", reason: "x" })] }))).toMatch(
      /names the fields/,
    );
    expect(
      refusal(
        manifest({
          entities: [
            person({ action: "anonymise", reason: "x", anonymiseFields: ["email", "nope"] }),
          ],
        }),
      ),
    ).toMatch(/'nope', which is not a field/);
    expect(
      refusal(
        manifest({
          entities: [
            person({ action: "anonymise", reason: "x", anonymiseFields: ["email", "email"] }),
          ],
        }),
      ),
    ).toMatch(/twice/);
    const dob: Field = { name: "dob", type: { kind: "date" }, required: true };
    expect(
      refusal(
        manifest({
          entities: [
            person({ action: "anonymise", reason: "x", anonymiseFields: ["email", "dob"] }, [dob]),
          ],
        }),
      ),
    ).toMatch(/no neutral replacement/);
  });

  it("refuses an anonymise that leaves a dataSubject identifier in place", () => {
    expect(
      refusal(
        manifest({
          entities: [person({ action: "anonymise", reason: "x", anonymiseFields: ["name"] })],
        }),
      ),
    ).toMatch(/add email to anonymiseFields/);
  });

  it("refuses an owned child that keeps its records while its parent is deleted", () => {
    const child: Entity = {
      name: "Visit",
      fields: [
        { name: "person_id", type: { kind: "reference", target: "Person" }, required: true },
      ],
      erasure: { action: "retain", reason: "x", obligation: "medical_records_10y" },
    };
    const m = manifest({
      entities: [person({ action: "delete", reason: "x" }), child],
      relations: [
        {
          kind: "many_to_one",
          from: "Visit",
          field: "person_id",
          to: "Person",
          onDelete: "cascade",
        },
      ],
    });
    expect(erasureCascadeConflicts(m)).toEqual([
      { child: "Visit", field: "person_id", parent: "Person", childAction: "retain" },
    ]);
    expect(refusal(m)).toMatch(/records go with their parent/);
    expect(subjectErasureEntities(m)).toEqual(["Person", "Visit"]);
  });

  it("is part of validateManifest", () => {
    expect(() =>
      validateManifest(manifest({ entities: [person({ action: "retain", reason: "x" })] })),
    ).toThrow(ManifestValidationError);
  });
});

describe("field erasure: clear (ADR-0621)", () => {
  const visit = (field: Field): Entity => ({
    name: "Visit",
    fields: [field],
    erasure: { action: "delete", reason: "a visit goes with the person" },
  });
  it("accepts an optional reference", () => {
    expect(() =>
      validateErasureDeclarations(
        manifest({
          entities: [
            person({ action: "delete", reason: "x" }),
            visit({ name: "person_id", type: { kind: "reference", target: "Person" }, erasure: "clear" }),
          ],
        }),
      ),
    ).not.toThrow();
  });
  it("refuses it on a required reference, and on a field that is not a reference", () => {
    expect(
      refusal(
        manifest({
          entities: [
            person({ action: "delete", reason: "x" }),
            visit({
              name: "person_id",
              type: { kind: "reference", target: "Person" },
              required: true,
              erasure: "clear",
            }),
          ],
        }),
      ),
    ).toMatch(/required/);
    expect(
      refusal(
        manifest({
          entities: [
            person({ action: "delete", reason: "x" }),
            visit({ name: "note", type: { kind: "text" }, erasure: "clear" }),
          ],
        }),
      ),
    ).toMatch(/reference/);
  });
});

describe("erasureRetentionEndsAt (ADR-0621)", () => {
  it("answers every obligation, and only pharmacovigilance has no end", () => {
    expect(Object.keys(ERASURE_RETENTION_PERIOD_YEARS).sort()).toEqual(
      [...ERASURE_RETENTION_OBLIGATIONS].sort(),
    );
    const open = Object.entries(ERASURE_RETENTION_PERIOD_YEARS).filter(([, y]) => y === null);
    expect(open.map(([k]) => k)).toEqual(["pharmacovigilance_records"]);
  });
  it("adds the obligation's years and one more, from the erasure", () => {
    expect(erasureRetentionEndsAt("medical_records_10y", "2026-03-02T10:00:00.000Z")).toBe(
      "2037-03-02T10:00:00.000Z",
    );
    // 29 February into a year that has none rolls forward, never back: later, not earlier.
    expect(erasureRetentionEndsAt("anti_money_laundering_5y", "2028-02-29T00:00:00.000Z")).toBe(
      "2034-03-01T00:00:00.000Z",
    );
    expect(erasureRetentionEndsAt("pharmacovigilance_records", "2026-03-02T10:00:00.000Z")).toBe(
      null,
    );
    expect(() => erasureRetentionEndsAt("tax_records_7y", "not a date")).toThrow();
  });
});

describe("a company's retention periods and reviews (ADR-0629)", () => {
  it("gives every obligation exactly one of a period or a review interval", () => {
    expect(Object.keys(ERASURE_RETENTION_REVIEW_INTERVAL_YEARS).sort()).toEqual(
      [...ERASURE_RETENTION_OBLIGATIONS].sort(),
    );
    for (const o of ERASURE_RETENTION_OBLIGATIONS) {
      const period = ERASURE_RETENTION_PERIOD_YEARS[o];
      const review = ERASURE_RETENTION_REVIEW_INTERVAL_YEARS[o];
      expect(period === null, o).toBe(review !== null);
    }
  });
  it("counts a company's longer period from the erasure, with the same margin", () => {
    expect(erasureRetentionEndsAfter(10, "2026-03-02T10:00:00.000Z")).toBe(
      "2037-03-02T10:00:00.000Z",
    );
    expect(erasureRetentionEndsAfter(7, "2026-03-02T10:00:00.000Z")).toBe(
      erasureRetentionEndsAt("tax_records_7y", "2026-03-02T10:00:00.000Z"),
    );
  });
  it("puts a pharmacovigilance record up for review a year on, and nothing else", () => {
    expect(erasureReviewDueAfter("pharmacovigilance_records", "2026-03-02T10:00:00.000Z")).toBe(
      "2027-03-02T10:00:00.000Z",
    );
    expect(erasureReviewDueAfter("tax_records_7y", "2026-03-02T10:00:00.000Z")).toBeNull();
  });
  it("admits a longer period and refuses a shorter one, a fraction, past the ceiling, or no period", () => {
    expect(erasureRetentionPeriodRefusal("tax_records_7y", 7)).toBeNull();
    expect(erasureRetentionPeriodRefusal("tax_records_7y", 10)).toBeNull();
    expect(erasureRetentionPeriodRefusal("tax_records_7y", ERASURE_RETENTION_MAX_YEARS)).toBeNull();
    expect(erasureRetentionPeriodRefusal("tax_records_7y", 6)).toMatch(/at least 7 years/);
    expect(erasureRetentionPeriodRefusal("tax_records_7y", 7.5)).toMatch(/whole number/);
    expect(erasureRetentionPeriodRefusal("tax_records_7y", "10")).toMatch(/whole number/);
    expect(erasureRetentionPeriodRefusal("tax_records_7y", ERASURE_RETENTION_MAX_YEARS + 1)).toMatch(
      /at most/,
    );
    expect(erasureRetentionPeriodRefusal("pharmacovigilance_records", 20)).toMatch(/no fixed period/);
    expect(erasureRetentionPeriodRefusal("forever_records", 20)).toMatch(/not a retention obligation/);
    expect(isErasureRetentionObligation("audit_logs_3y")).toBe(true);
    expect(isErasureRetentionObligation("constructor")).toBe(false);
  });
});

describe("a company's review interval (ADR-0638)", () => {
  it("admits a whole number of months within the bounds, for an obligation with no period only", () => {
    expect(erasureReviewIntervalRefusal("pharmacovigilance_records", 6)).toBeNull();
    expect(
      erasureReviewIntervalRefusal("pharmacovigilance_records", ERASURE_REVIEW_INTERVAL_MIN_MONTHS),
    ).toBeNull();
    expect(
      erasureReviewIntervalRefusal("pharmacovigilance_records", ERASURE_REVIEW_INTERVAL_MAX_MONTHS),
    ).toBeNull();
    expect(erasureReviewIntervalRefusal("pharmacovigilance_records", 0)).toMatch(/at least/);
    expect(
      erasureReviewIntervalRefusal("pharmacovigilance_records", ERASURE_REVIEW_INTERVAL_MAX_MONTHS + 1),
    ).toMatch(/at most/);
    expect(erasureReviewIntervalRefusal("pharmacovigilance_records", 2.5)).toMatch(/whole number/);
    expect(erasureReviewIntervalRefusal("pharmacovigilance_records", "6")).toMatch(/whole number/);
    expect(erasureReviewIntervalRefusal("tax_records_7y", 6)).toMatch(/fixed period/);
    expect(erasureReviewIntervalRefusal("constructor", 6)).toMatch(/not a retention obligation/);
  });
  it("counts calendar months in UTC and never lands earlier than the month asked", () => {
    expect(erasureReviewDueAfterMonths(6, "2026-03-02T10:00:00.000Z")).toBe(
      "2026-09-02T10:00:00.000Z",
    );
    expect(erasureReviewDueAfterMonths(12, "2026-03-02T10:00:00.000Z")).toBe(
      erasureReviewDueAfter("pharmacovigilance_records", "2026-03-02T10:00:00.000Z"),
    );
    // 31 January plus one month rolls to 3 March: a few days late, never early.
    expect(erasureReviewDueAfterMonths(1, "2026-01-31T00:00:00.000Z")).toBe(
      "2026-03-03T00:00:00.000Z",
    );
    expect(() => erasureReviewDueAfterMonths(0, "2026-01-31T00:00:00.000Z")).toThrow();
    expect(() => erasureReviewDueAfterMonths(1, "not a time")).toThrow();
  });
});
