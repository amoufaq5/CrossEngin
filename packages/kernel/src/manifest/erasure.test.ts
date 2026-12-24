import { describe, expect, it } from "vitest";
import type { Entity, EntityErasure, Field } from "@crossengin/types/meta-schema";
import { EntitySchema, ERASURE_RETENTION_OBLIGATIONS } from "@crossengin/types/meta-schema";

import {
  ERASURE_MARKER_TEXT_LENGTH,
  erasureCascadeConflicts,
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
