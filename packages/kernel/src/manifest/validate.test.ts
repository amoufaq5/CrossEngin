import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { RESERVED_ENTITY_FIELD_NAMES } from "../ddl/resolution.js";
import { ManifestSchema, type Manifest } from "./types.js";
import { ManifestValidationError } from "./errors.js";
import { manifestClassifiedFields, validateManifest } from "./validate.js";

const baseMetaC = { name: "Test", slug: "test", version: "1.0.0" } as const;

describe("validateManifest — data classification", () => {
  it("accepts a phi field on an auditable entity", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMetaC,
      entities: [
        {
          name: "Observation",
          traits: ["auditable"],
          fields: [{ name: "value_text", type: { kind: "long_text" }, classification: "phi" }],
        },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("rejects a phi field on a non-auditable entity", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMetaC,
      entities: [
        {
          name: "Observation",
          fields: [{ name: "value_text", type: { kind: "long_text" }, classification: "phi" }],
        },
      ],
    };
    expect(() => validateManifest(m)).toThrow(/auditable/);
  });

  // The whole invariant was bypassable by moving the declaration one level out: the identical
  // field was refused on `entity.fields` and accepted on a trait, while the served table carried
  // the same column either way. A validation rule whose predicate is narrower than the artifact it
  // constrains is a spelling convention, not a rule.
  it("rejects a phi field a TRAIT contributes to a non-auditable entity", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMetaC,
      traits: [
        {
          name: "clinical",
          fields: [{ name: "value_text", type: { kind: "long_text" }, classification: "phi" }],
        },
      ],
      entities: [
        {
          name: "Observation",
          traits: ["clinical"],
          fields: [{ name: "label", type: { kind: "text" } }],
        },
      ],
    };
    expect(() => validateManifest(m)).toThrow(/auditable/);
  });

  it("names the trait path and both remedies, because a trait is shared and this entity is not", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMetaC,
      traits: [
        {
          name: "clinical",
          fields: [
            { name: "mrn", type: { kind: "text", maxLength: 32 }, classification: "regulated" },
          ],
        },
      ],
      entities: [
        {
          name: "Chart",
          traits: ["clinical"],
          fields: [{ name: "label", type: { kind: "text" } }],
        },
      ],
    };
    try {
      validateManifest(m);
      throw new Error("expected a refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestValidationError);
      const e = err as ManifestValidationError;
      expect(e.path).toBe("entities[0].traits");
      // Ordered, so a message that merely contains the words in another arrangement fails.
      expect(e.message).toMatch(
        /'Chart\.mrn' arrives from a trait.*'regulated'.*add 'auditable'.*or drop the classification from the trait.*changes every entity carrying it/s,
      );
    }
  });

  it("accepts a trait-contributed phi field once the entity carries 'auditable'", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMetaC,
      traits: [
        {
          name: "clinical",
          fields: [{ name: "value_text", type: { kind: "long_text" }, classification: "phi" }],
        },
      ],
      entities: [
        {
          name: "Observation",
          traits: ["clinical", "auditable"],
          fields: [{ name: "label", type: { kind: "text" } }],
        },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("allows a trait-contributed pii field on a non-auditable entity, as for an own field", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMetaC,
      traits: [
        {
          name: "contact_bearing",
          fields: [{ name: "personal_email", type: { kind: "email" }, classification: "pii" }],
        },
      ],
      entities: [
        {
          name: "Contact",
          traits: ["contact_bearing"],
          fields: [{ name: "label", type: { kind: "text" } }],
        },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  // The own-field arm must still win for an own field, so the two loops cannot be collapsed into
  // the trait one: the path and the remedy differ by where the declaration is.
  it("still reports an own field at its fields[] index rather than at the trait path", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMetaC,
      traits: [{ name: "clinical", fields: [{ name: "note", type: { kind: "long_text" } }] }],
      entities: [
        {
          name: "Observation",
          traits: ["clinical"],
          fields: [
            { name: "label", type: { kind: "text" } },
            { name: "value_text", type: { kind: "long_text" }, classification: "phi" },
          ],
        },
      ],
    };
    try {
      validateManifest(m);
      throw new Error("expected a refusal");
    } catch (err) {
      expect((err as ManifestValidationError).path).toBe("entities[0].fields[1].classification");
    }
  });

  it("allows a pii field on a non-auditable entity (no audit requirement)", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMetaC,
      entities: [
        {
          name: "Lead",
          fields: [{ name: "email", type: { kind: "email" }, classification: "pii" }],
        },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("inventories every classified field via manifestClassifiedFields", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMetaC,
      entities: [
        {
          name: "Patient",
          traits: ["auditable"],
          fields: [
            { name: "mrn", type: { kind: "text" }, classification: "phi" },
            { name: "given_name", type: { kind: "text" }, classification: "pii" },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
    };
    expect(manifestClassifiedFields(m)).toEqual([
      { entity: "Patient", field: "mrn", classification: "phi" },
      { entity: "Patient", field: "given_name", classification: "pii" },
    ]);
  });
});

const baseMeta = { name: "Test", slug: "test", version: "1.0.0" } as const;

describe("validateManifest — entities", () => {
  it("accepts an empty manifest", () => {
    const m: Manifest = { manifestVersion: "1.0", meta: baseMeta };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws on duplicate entity names", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        { name: "Patient", fields: [{ name: "a", type: { kind: "text" } }] },
        { name: "Patient", fields: [{ name: "b", type: { kind: "text" } }] },
      ],
    };
    expect(() => validateManifest(m)).toThrow(ManifestValidationError);
  });

  it("accepts entities with reference to a known entity", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        { name: "Patient", fields: [{ name: "a", type: { kind: "text" } }] },
        {
          name: "Prescription",
          fields: [{ name: "patient", type: { kind: "reference", target: "Patient" } }],
        },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws on reference to an unknown entity", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [{ name: "patient", type: { kind: "reference", target: "Patient" } }],
        },
      ],
    };
    expect(() => validateManifest(m)).toThrow(/Patient/);
  });
});

describe("validateManifest — a unique scope", () => {
  // `UniqueHintSchema` is `boolean | {scope: string[]}` and has been since it was written, while
  // nothing read either form until now. These rules are validation errors and not boot refusals on
  // ADR-0348's split: both are properties of the manifest alone, so they are decidable by a pack
  // author, by `crossengin validate`, by the pack's own suite and by the reviewer approving what
  // the Architect designed — and a rule checkable earlier should be.
  const scoped = (scope: readonly string[], extra: readonly string[] = []): Manifest => ({
    manifestVersion: "1.0",
    meta: baseMeta,
    entities: [
      {
        name: "Employee",
        fields: [
          ...extra.map((n) => ({ name: n, type: { kind: "text" } }) as const),
          { name: "staff_no", type: { kind: "text" }, unique: { scope: [...scope] } },
        ],
      },
    ],
  });

  it("accepts a scope naming a sibling field", () => {
    expect(() => validateManifest(scoped(["dept"], ["dept"]))).not.toThrow();
  });

  it("accepts the unscoped boolean form", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        { name: "Employee", fields: [{ name: "staff_no", type: { kind: "text" }, unique: true }] },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws on a scope naming a field the entity does not have", () => {
    expect(() => validateManifest(scoped(["dept"]))).toThrow(ManifestValidationError);
    expect(() => validateManifest(scoped(["dept"]))).toThrow(/'dept'/);
  });

  it("names the entity in the refusal, because a field name may be declared on several", () => {
    expect(() => validateManifest(scoped(["dept"]))).toThrow(/Employee\.staff_no/);
  });

  it("throws on a scope naming the field itself", () => {
    // Self-scoping degenerates to the unscoped form, so it is not wrong so much as a declaration
    // that does not say what its author thinks — the same class as the rule above, same remedy.
    expect(() => validateManifest(scoped(["staff_no"]))).toThrow(/unique: true/);
  });

  it("accepts a scope naming a TRAIT-supplied field", () => {
    // Over `resolvedFields`, not `entity.fields`: a unique field and the field its scope names can
    // both arrive from a trait, and a rule reading the raw list while the emitter resolves traits
    // is a divergence this repo keeps finding.
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Visit",
          traits: ["auditable"],
          fields: [{ name: "ref", type: { kind: "text" }, unique: { scope: ["created_by"] } }],
        },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("checks a unique field CONTRIBUTED by a trait", () => {
    // The negative control for the sentence above: if the rule read `entity.fields` this manifest
    // would pass, because the only declaration is on the trait.
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      traits: [
        {
          name: "coded",
          fields: [{ name: "code", type: { kind: "text" }, unique: { scope: ["nope"] } }],
        },
      ],
      entities: [
        {
          name: "Thing",
          traits: ["coded"],
          fields: [{ name: "label", type: { kind: "text" } }],
        },
      ],
    };
    expect(() => validateManifest(m)).toThrow(/'nope'/);
  });
});

describe("validateManifest — traits", () => {
  it("throws on duplicate custom trait names", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      traits: [
        { name: "geocoded", fields: [] },
        { name: "geocoded", fields: [] },
      ],
    };
    expect(() => validateManifest(m)).toThrow(ManifestValidationError);
  });

  it("throws when a custom trait shadows a built-in", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      traits: [{ name: "auditable", fields: [] }],
    };
    expect(() => validateManifest(m)).toThrow(/built-in/);
  });

  it("accepts entities referencing a built-in trait", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Patient",
          fields: [{ name: "a", type: { kind: "text" } }],
          traits: ["auditable"],
        },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("accepts entities referencing a custom trait declared in manifest", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Patient",
          fields: [{ name: "a", type: { kind: "text" } }],
          traits: ["geocoded"],
        },
      ],
      traits: [
        {
          name: "geocoded",
          fields: [{ name: "lat", type: { kind: "decimal", precision: 10, scale: 6 } }],
        },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  /**
   * A reserved field name is a property of the manifest alone — decidable by a pack author, by
   * `crossengin validate` and by the reviewer approving what the Architect designed — so it is a
   * validation error and not a boot refusal (ADR-0348's split).
   *
   * Measured before adding it: across the seven built-in packs, **69 entities, 556 own fields, 0
   * custom traits and 0 trait fields**; and across the four compliance packs — the only source of
   * a custom trait in the workspace, which `resolveCompliancePacks` merges into `manifest.traits` —
   * **3 traits and 9 trait fields**. `id` is declared **0** times in all of it, and every pack still
   * validates resolved. So it refuses nothing that ships, which is the cheapest moment it will ever
   * have, and the trait half is not vacuous for long: the compliance packs are one wiring step from
   * putting the first custom trait into a served manifest. The cost of *not* having it
   * is not a stylistic one: `columnPlanForEntity` happily plans the column and
   * `emitEntityTableDdl` then writes `"id" TEXT NOT NULL` for the implicit key **and** `"id" TEXT`
   * for the declaration in one `CREATE TABLE`, which Postgres refuses `42701 column "id" specified
   * more than once` — so the manifest parsed, validated and could not be served at all.
   */
  it.each(RESERVED_ENTITY_FIELD_NAMES)(
    "rejects an own field named `%s`, which the store emits itself",
    (name) => {
      const m: Manifest = {
        manifestVersion: "1.0",
        meta: baseMeta,
        entities: [{ name: "Patient", fields: [{ name, type: { kind: "text" } }] }],
      };
      expect(() => validateManifest(m)).toThrow(ManifestValidationError);
      try {
        validateManifest(m);
      } catch (e) {
        expect(e).toBeInstanceOf(ManifestValidationError);
        const err = e as ManifestValidationError;
        expect(err.path).toBe("entities[0].fields[0].name");
        expect(err.message).toMatch(/reserved/);
      }
    },
  );

  /**
   * Driven from the constant rather than listing the names, because `tenant_id` got here by the
   * set's own justification being false: this module's doc comment said it was "refused earlier as
   * a reserved prefix", there is no such refusal, and driven through `validateManifest` it was
   * accepted and emitted the same duplicate `CREATE TABLE` column as `id`. A hand-written list
   * would let the third member arrive the same way.
   *
   * The negative half is the one that keeps the set honest: `created_at` and `updated_at` are two
   * more columns the emitter writes and they are **not** reserved, because `auditable` supplies
   * exactly those names — so the emitter overrides them instead of duplicating, which is a real
   * defect (register P2.12c) and not one a name refusal can fix.
   */
  /**
   * This test previously asserted the **defect** — its title was "and not the ones it overrides"
   * and its body required `validateManifest` to accept an own `created_at: text`, which is the
   * shape this run keeps finding: the defect written down as a specification (ADR-0372's class).
   * ADR-0402 measured the three claims behind it and refuted them; what survives, and is pinned
   * below, is that the two mechanisms are different and the **message** must say which.
   */
  it("holds all four emitted columns, with the right reason for each mechanism", () => {
    expect([...RESERVED_ENTITY_FIELD_NAMES].sort()).toEqual([
      "created_at",
      "id",
      "tenant_id",
      "updated_at",
    ]);
    for (const [name, phrase] of [
      ["id", "duplicate column"],
      ["tenant_id", "duplicate column"],
      ["created_at", "silently replaces"],
      ["updated_at", "silently replaces"],
    ] as const) {
      const m: Manifest = {
        manifestVersion: "1.0",
        meta: baseMeta,
        entities: [{ name: "Patient", fields: [{ name, type: { kind: "text" } }] }],
      };
      try {
        validateManifest(m);
        throw new Error(`expected validateManifest to refuse an own ${name}`);
      } catch (e) {
        expect(e, name).toBeInstanceOf(ManifestValidationError);
        expect((e as ManifestValidationError).message, name).toContain(phrase);
      }
    }
  });

  /**
   * The cost of reserving the two timestamp names, asserted rather than assumed: the argument for
   * leaving them out was that `auditable` supplies exactly those names, so adding them would refuse
   * every entity carrying the trait. It does not — this set is never evaluated against a built-in
   * trait's fields — and 68 of the seven packs' 69 entities are `auditable`.
   */
  it("does not refuse an entity that carries `auditable`", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Patient",
          traits: ["auditable"],
          fields: [{ name: "label", type: { kind: "text" } }],
        },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  /**
   * The half `checkEntityFieldNames` can never reach: it refuses an **own** field, deliberately, so
   * that a trait-contributed field keeps its provenance (see `DiffContext.oldCustomTraits`). A
   * trait's own declaration therefore has to be refused here, where the trait has an index to point
   * at and the remedy can say that renaming it changes every entity carrying it.
   */
  it("rejects a trait supplying a field named `id`, at the trait's own path", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      traits: [{ name: "stamped", fields: [{ name: "id", type: { kind: "text" } }] }],
      entities: [
        {
          name: "Patient",
          traits: ["stamped"],
          fields: [{ name: "label", type: { kind: "text" } }],
        },
      ],
    };
    try {
      validateManifest(m);
      throw new Error("expected validateManifest to refuse");
    } catch (e) {
      expect(e).toBeInstanceOf(ManifestValidationError);
      const err = e as ManifestValidationError;
      expect(err.path).toBe("traits[0].fields[0].name");
      expect(err.message).toMatch(/reserved.*rename it in the trait.*every entity carrying it/s);
    }
  });

  it("rejects a trait supplying `id` even when no entity carries the trait", () => {
    // The trait's declaration is wrong on its own: every entity that later adopts it is unserveable,
    // so the refusal does not wait for one to.
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      traits: [{ name: "stamped", fields: [{ name: "id", type: { kind: "text" } }] }],
      entities: [{ name: "Patient", fields: [{ name: "label", type: { kind: "text" } }] }],
    };
    expect(() => validateManifest(m)).toThrow(ManifestValidationError);
  });

  it("throws on an unknown trait reference", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Patient",
          fields: [{ name: "a", type: { kind: "text" } }],
          traits: ["mystery"],
        },
      ],
    };
    expect(() => validateManifest(m)).toThrow(/mystery/);
  });

  it("checks trait field references against entity set", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [{ name: "Patient", fields: [{ name: "a", type: { kind: "text" } }] }],
      traits: [
        {
          name: "with_owner",
          fields: [{ name: "owner", type: { kind: "reference", target: "Owner" } }],
        },
      ],
    };
    expect(() => validateManifest(m)).toThrow(/Owner/);
  });
});

describe("validateManifest — relations", () => {
  it("accepts many_to_one with known entities", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        { name: "Patient", fields: [{ name: "a", type: { kind: "text" } }] },
        {
          name: "Prescription",
          fields: [
            { name: "a", type: { kind: "text" } },
            { name: "patient", type: { kind: "reference", target: "Patient" } },
          ],
        },
      ],
      relations: [{ kind: "many_to_one", from: "Prescription", field: "patient", to: "Patient" }],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws on many_to_one whose field does not exist on the 'from' entity", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        { name: "Patient", fields: [{ name: "a", type: { kind: "text" } }] },
        { name: "Prescription", fields: [{ name: "a", type: { kind: "text" } }] },
      ],
      relations: [{ kind: "many_to_one", from: "Prescription", field: "patient", to: "Patient" }],
    };
    expect(() => validateManifest(m)).toThrow(/unknown field 'patient' on entity 'Prescription'/);
  });

  it("does not require a one_to_many's field to be a column — it names the inverse collection", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        { name: "Patient", fields: [{ name: "a", type: { kind: "text" } }] },
        { name: "Prescription", fields: [{ name: "a", type: { kind: "text" } }] },
      ],
      relations: [
        { kind: "one_to_many", from: "Patient", field: "prescriptions", to: "Prescription" },
      ],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("does not check fields on many_to_many, which has none", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        { name: "Patient", fields: [{ name: "a", type: { kind: "text" } }] },
        { name: "Prescription", fields: [{ name: "a", type: { kind: "text" } }] },
      ],
      relations: [{ kind: "many_to_many", left: "Patient", right: "Prescription" }],
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws on many_to_one with unknown 'to'", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [{ name: "Prescription", fields: [{ name: "a", type: { kind: "text" } }] }],
      relations: [{ kind: "many_to_one", from: "Prescription", field: "patient", to: "Patient" }],
    };
    expect(() => validateManifest(m)).toThrow(/Patient/);
  });

  it("throws on many_to_many with unknown 'left'", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [{ name: "Specialty", fields: [{ name: "a", type: { kind: "text" } }] }],
      relations: [{ kind: "many_to_many", left: "Doctor", right: "Specialty" }],
    };
    expect(() => validateManifest(m)).toThrow(/Doctor/);
  });
});

describe("validateManifest — roles", () => {
  it("accepts a manifest with a flat role set", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      roles: {
        staff: { name: "staff" },
        pharmacist: { name: "pharmacist", inherits: ["staff"] },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws when role.name doesn't match its record key", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      roles: {
        staff: { name: "pharmacist" },
      },
    };
    expect(() => validateManifest(m)).toThrow(/does not match record key/);
  });

  it("throws on a role inheritance cycle", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      roles: {
        a: { name: "a", inherits: ["b"] },
        b: { name: "b", inherits: ["a"] },
      },
    };
    expect(() => validateManifest(m)).toThrow(/inheritance cycle/);
  });

  it("throws when inherits references an unknown role", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      roles: {
        pharmacist: { name: "pharmacist", inherits: ["mystery"] },
      },
    };
    expect(() => validateManifest(m)).toThrow(/unknown role 'mystery'/);
  });
});

describe("validateManifest — permissions", () => {
  const baseRoles = {
    pharmacist: { name: "pharmacist" as const },
    manager: { name: "manager" as const, inherits: ["pharmacist"] },
  };

  it("accepts permissions for declared entities with declared roles", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      roles: baseRoles,
      permissions: {
        Prescription: {
          read: { roles: ["pharmacist", "manager"] },
          update: { roles: ["pharmacist"] },
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws on a permission entry for an unknown entity", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      roles: baseRoles,
      permissions: {
        NonExistent: { read: { roles: ["pharmacist"] } },
      },
    };
    expect(() => validateManifest(m)).toThrow(/unknown entity 'NonExistent'/);
  });

  it("throws when an operation grant references an unknown role", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      roles: baseRoles,
      permissions: {
        Prescription: { read: { roles: ["mystery"] } },
      },
    };
    expect(() => validateManifest(m)).toThrow(/role 'mystery'/);
  });

  it("throws when a transition grant references an unknown role", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      workflows: {
        lifecycle: {
          kind: "entityLifecycle",
          entity: "Prescription",
          stateField: "status",
          states: [{ name: "pending" }, { name: "done", category: "terminal" }],
          initialState: "pending",
          transitions: [{ name: "verify", from: "pending", to: "done" }],
        },
      },
      roles: baseRoles,
      permissions: {
        Prescription: {
          transitions: { verify: { roles: ["mystery"] } },
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/role 'mystery'/);
  });

  it("throws on a field-level permission for an unknown field", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      roles: baseRoles,
      permissions: {
        Prescription: {
          fields: { mystery_field: { read: { roles: ["pharmacist"] } } },
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/unknown field 'mystery_field'/);
  });

  it("accepts a field-level permission for a trait-supplied field (e.g. auditable's created_at)", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [{ name: "qty", type: { kind: "integer" } }],
          traits: ["auditable"],
        },
      ],
      roles: baseRoles,
      permissions: {
        Prescription: {
          fields: { created_at: { read: { roles: ["pharmacist"] } } },
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws when a field-level grant references an unknown role", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      roles: baseRoles,
      permissions: {
        Prescription: {
          fields: { qty: { read: { roles: ["mystery"] } } },
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/role 'mystery'/);
  });
});

describe("validateManifest — workflows", () => {
  it("accepts a manifest with workflow + entity + permissions all consistent", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      workflows: {
        lifecycle: {
          kind: "entityLifecycle",
          entity: "Prescription",
          stateField: "status",
          states: [
            { name: "pending", category: "active" },
            { name: "verified", category: "active" },
            { name: "done", category: "terminal" },
          ],
          initialState: "pending",
          transitions: [
            { name: "verify", from: "pending", to: "verified" },
            { name: "complete", from: "verified", to: "done" },
          ],
        },
      },
      roles: { pharmacist: { name: "pharmacist" } },
      permissions: {
        Prescription: {
          transitions: {
            verify: { roles: ["pharmacist"] },
            complete: { roles: ["pharmacist"] },
          },
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws when workflow.entity is not a declared entity", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      workflows: {
        lifecycle: {
          kind: "entityLifecycle",
          entity: "Mystery",
          stateField: "status",
          states: [{ name: "x", category: "terminal" }],
          initialState: "x",
          transitions: [],
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/unknown entity 'Mystery'/);
  });

  it("agrees with the gateway's own literal-segment regex, read as text", () => {
    // The two spellings cannot be one import — see `PATH_SAFE_TRANSITION_NAME`'s own comment for
    // why, which is NOT the cycle one would assume — so the agreement is pinned the way
    // `manifest-event-names.ts` pins its grammar: by reading the other file.
    const routes = readFileSync(
      new URL("../../../api-gateway/src/routes.ts", import.meta.url),
      "utf8",
    );
    const here = readFileSync(new URL("./validate.ts", import.meta.url), "utf8");
    const mine = /const PATH_SAFE_TRANSITION_NAME = (\/\^.*\$\/);/.exec(here)?.[1];
    expect(mine).toBe("/^[a-zA-Z0-9._-]+$/");
    // The gateway's literal segment, in `PathSegmentSchema`.
    expect(routes).toContain(`z.literal("literal"), value: z.string().regex(${String(mine)})`);
  });

  it("refuses a transition name that cannot be a URL path segment", () => {
    // A transition's name becomes a literal path segment of its own route, and nothing constrained
    // its characters: `TransitionSchema.name` is `z.string().min(1)` and `entityRouteSpecs` does
    // `lit(t.name)`. `RouteDefinitionSchema` declares the right regex for a literal segment and is
    // parsed NOWHERE — two hits in the workspace, its own declaration and a `z.infer` — so the
    // refinement is one nobody runs (ADR-0362's class).
    //
    // Measured on a deep copy of the real `erp-core`, all four of these cross-validated before:
    // `a/b` renders `/v1/invoices/{id}/a/b`, a four-component template the matcher cannot serve;
    // `{id}` renders `/v1/invoices/{id}/{id}`, two template expressions against one Parameter
    // Object, which OAS 3.1 forbids; and the other two render a raw space and an unencoded
    // non-ASCII segment.
    for (const name of ["a/b", "{id}", "has space", "ün", "a?b", "a#b", ""]) {
      const m: Manifest = {
        manifestVersion: "1.0",
        meta: baseMeta,
        entities: [
          {
            name: "Prescription",
            fields: [
              { name: "qty", type: { kind: "integer" } },
              { name: "status", type: { kind: "text" } },
            ],
          },
        ],
        workflows: {
          lifecycle: {
            kind: "entityLifecycle",
            entity: "Prescription",
            stateField: "status",
            states: [{ name: "pending" }, { name: "done", category: "terminal" }],
            initialState: "pending",
            transitions: [{ name, from: ["pending"], to: "done", trigger: { kind: "userAction" } }],
          },
        },
      };
      expect(() => validateManifest(m), JSON.stringify(name)).toThrow(
        /not usable as a URL path segment|at least 1|too_small/,
      );
    }
  });

  it("accepts the shapes every shipped transition name uses — the negative control", () => {
    // 107 declared transitions over 59 distinct names across the seven source packs, every one
    // matching, with `[a-y_]` the entire character set in use. So the refusal above costs nothing
    // today, which is exactly when it is cheapest to be right.
    for (const name of ["send", "mark_paid", "void", "submit-for-review", "v2.approve", "x1"]) {
      const m: Manifest = {
        manifestVersion: "1.0",
        meta: baseMeta,
        entities: [
          {
            name: "Prescription",
            fields: [
              { name: "qty", type: { kind: "integer" } },
              { name: "status", type: { kind: "text" } },
            ],
          },
        ],
        workflows: {
          lifecycle: {
            kind: "entityLifecycle",
            entity: "Prescription",
            stateField: "status",
            states: [{ name: "pending" }, { name: "done", category: "terminal" }],
            initialState: "pending",
            transitions: [{ name, from: ["pending"], to: "done", trigger: { kind: "userAction" } }],
          },
        },
      };
      expect(() => validateManifest(m), name).not.toThrow();
    }
  });

  it("propagates workflow validation errors with the workflow path", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      workflows: {
        lifecycle: {
          kind: "entityLifecycle",
          entity: "Prescription",
          stateField: "status",
          states: [{ name: "pending" }],
          initialState: "mystery",
          transitions: [],
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/workflows\.lifecycle\.initialState/);
  });

  it("throws when permissions.transitions references a transition not in any workflow", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      workflows: {
        lifecycle: {
          kind: "entityLifecycle",
          entity: "Prescription",
          stateField: "status",
          states: [{ name: "pending" }, { name: "done", category: "terminal" }],
          initialState: "pending",
          transitions: [{ name: "complete", from: "pending", to: "done" }],
        },
      },
      roles: { pharmacist: { name: "pharmacist" } },
      permissions: {
        Prescription: {
          transitions: { verify: { roles: ["pharmacist"] } },
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(
      /transition 'verify' is not declared in any workflow/,
    );
  });

  it("accepts a transition declared by a workflow even if no permission entry exists", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [
        {
          name: "Prescription",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "status", type: { kind: "text" } },
          ],
        },
      ],
      workflows: {
        lifecycle: {
          kind: "entityLifecycle",
          entity: "Prescription",
          stateField: "status",
          states: [{ name: "pending" }, { name: "done", category: "terminal" }],
          initialState: "pending",
          transitions: [{ name: "complete", from: "pending", to: "done" }],
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  // The state field has to exist, and until this check it did not have to: `stateField` was
  // `z.string().min(1)` and the only test on an `entityLifecycle` was that its *entity* resolves.
  // One live member, in `erp-construction`, whose `WorkOrder` replaced core's with one whose column
  // is `status` while core's inherited lifecycle still named `state` — and the damage landed on the
  // list surface, where `withLifecycleStateFilter` turns the state field into a filterable column
  // unconditionally.
  it("throws when a lifecycle names a state field the entity does not have", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [{ name: "Prescription", fields: [{ name: "qty", type: { kind: "integer" } }] }],
      workflows: {
        lifecycle: {
          kind: "entityLifecycle",
          entity: "Prescription",
          stateField: "state",
          states: [{ name: "pending" }, { name: "done", category: "terminal" }],
          initialState: "pending",
          transitions: [{ name: "complete", from: "pending", to: "done" }],
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/state field 'state' is not a field of entity/);
  });

  it("accepts a state field contributed by a trait", () => {
    // Through `fieldsByEntity`, which is `resolvedFields` + `id` — so a trait-supplied state field
    // is accepted, because the served table really does have a column for it. A name check against
    // `entity.fields` alone would have refused this.
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      traits: [{ name: "stateful", fields: [{ name: "state", type: { kind: "text" } }] }],
      entities: [
        {
          name: "Prescription",
          traits: ["stateful"],
          fields: [{ name: "qty", type: { kind: "integer" } }],
        },
      ],
      workflows: {
        lifecycle: {
          kind: "entityLifecycle",
          entity: "Prescription",
          stateField: "state",
          states: [{ name: "pending" }, { name: "done", category: "terminal" }],
          initialState: "pending",
          transitions: [{ name: "complete", from: "pending", to: "done" }],
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("does not reach the state-field check for an unknown entity", () => {
    // Ordering: the entity check fires first, so an operator is told the entity does not exist
    // rather than being told its state field is missing — which would be true and useless.
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [{ name: "Prescription", fields: [{ name: "qty", type: { kind: "integer" } }] }],
      workflows: {
        lifecycle: {
          kind: "entityLifecycle",
          entity: "Ghost",
          stateField: "state",
          states: [{ name: "pending" }, { name: "done", category: "terminal" }],
          initialState: "pending",
          transitions: [{ name: "complete", from: "pending", to: "done" }],
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/references unknown entity 'Ghost'/);
  });
});

describe("validateManifest — integrations", () => {
  it("accepts a manifest with valid integrations", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      integrations: {
        stripe: {
          kind: "outbound.http",
          auth: { kind: "bearer", token: { vault: "stripe.key" } },
          endpoint: "https://api.stripe.com/v1",
          operations: [
            { name: "createCustomer", method: "POST", path: "/customers" },
            { name: "createInvoice", method: "POST", path: "/invoices" },
          ],
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("throws on duplicate operation names within an outbound.http integration", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      integrations: {
        stripe: {
          kind: "outbound.http",
          auth: { kind: "none" },
          endpoint: "https://api.example.com",
          operations: [
            { name: "createCustomer", method: "POST", path: "/customers" },
            { name: "createCustomer", method: "PUT", path: "/customers" },
          ],
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/duplicate operation name 'createCustomer'/);
  });

  it("throws on duplicate operation names within an outbound.graphql integration", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      integrations: {
        gql: {
          kind: "outbound.graphql",
          auth: { kind: "none" },
          endpoint: "https://api.example.com/graphql",
          operations: [
            { name: "fetchUser", operationType: "query", document: "query { user { id } }" },
            { name: "fetchUser", operationType: "query", document: "query { user { name } }" },
          ],
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/duplicate operation name 'fetchUser'/);
  });

  it("does not enforce operation-name uniqueness across different integrations", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      integrations: {
        a: {
          kind: "outbound.http",
          auth: { kind: "none" },
          endpoint: "https://a.example.com",
          operations: [{ name: "lookup", method: "GET", path: "/" }],
        },
        b: {
          kind: "outbound.http",
          auth: { kind: "none" },
          endpoint: "https://b.example.com",
          operations: [{ name: "lookup", method: "GET", path: "/" }],
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });
});

describe("validateManifest — jobs", () => {
  it("accepts a manifest with valid jobs", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      jobs: {
        "notify-patient": {
          id: "notify-patient",
          name: "Notify Patient",
          trigger: { kind: "event", eventName: "prescription.verified" },
          onFailure: { strategy: "alert-and-dead-letter" },
          idempotent: true,
          inputDataClass: "phi",
          outputDataClass: "internal",
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("rejects jobs whose id doesn't match the record key", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      jobs: {
        "notify-patient": {
          id: "different-id",
          name: "Notify Patient",
          trigger: { kind: "event", eventName: "prescription.verified" },
          onFailure: { strategy: "dead-letter" },
          idempotent: true,
          inputDataClass: "internal",
          outputDataClass: "internal",
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/does not match its record key/);
  });

  it("rejects workflow-triggered jobs whose workflow isn't declared", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      jobs: {
        runStep: {
          id: "runStep",
          name: "Run Step",
          trigger: { kind: "workflow", workflow: "missing_wf", step: "humanTask" },
          onFailure: { strategy: "dead-letter" },
          idempotent: true,
          inputDataClass: "internal",
          outputDataClass: "internal",
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/unknown workflow 'missing_wf'/);
  });

  it("accepts workflow-triggered jobs when the workflow is declared", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [{ name: "Prescription", fields: [{ name: "status", type: { kind: "text" } }] }],
      workflows: {
        prescription_lifecycle: {
          kind: "entityLifecycle",
          entity: "Prescription",
          stateField: "status",
          states: [
            { name: "draft", category: "active" },
            { name: "done", category: "terminal" },
          ],
          initialState: "draft",
          transitions: [{ name: "complete", from: "draft", to: "done" }],
        },
      },
      jobs: {
        runStep: {
          id: "runStep",
          name: "Run Step",
          trigger: {
            kind: "workflow",
            workflow: "prescription_lifecycle",
            step: "humanTask",
          },
          onFailure: { strategy: "dead-letter" },
          idempotent: true,
          inputDataClass: "internal",
          outputDataClass: "internal",
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("accepts a userInvoked job whose invokeRoles are all declared", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      roles: { ops_admin: { name: "ops_admin" }, catalog_admin: { name: "catalog_admin" } },
      jobs: {
        "reindex-catalog": {
          id: "reindex-catalog",
          name: "Reindex Catalog",
          trigger: { kind: "userInvoked", action: "reindex-catalog" },
          onFailure: { strategy: "dead-letter" },
          idempotent: true,
          inputDataClass: "internal",
          outputDataClass: "internal",
          invokeRoles: ["ops_admin", "catalog_admin"],
        },
      },
    };
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("rejects invokeRoles that reference an undeclared role", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      roles: { ops_admin: { name: "ops_admin" } },
      jobs: {
        "reindex-catalog": {
          id: "reindex-catalog",
          name: "Reindex Catalog",
          trigger: { kind: "userInvoked", action: "reindex-catalog" },
          onFailure: { strategy: "dead-letter" },
          idempotent: true,
          inputDataClass: "internal",
          outputDataClass: "internal",
          invokeRoles: ["ghost_role"],
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/invokeRoles references role 'ghost_role'/);
  });

  it("rejects invokeRoles on a non-userInvoked job", () => {
    const m: Manifest = {
      manifestVersion: "1.0",
      meta: baseMeta,
      roles: { ops_admin: { name: "ops_admin" } },
      jobs: {
        "nightly-report": {
          id: "nightly-report",
          name: "Nightly Report",
          trigger: { kind: "scheduled", cron: "0 0 * * *" },
          onFailure: { strategy: "dead-letter" },
          idempotent: true,
          inputDataClass: "internal",
          outputDataClass: "internal",
          invokeRoles: ["ops_admin"],
        },
      },
    };
    expect(() => validateManifest(m)).toThrow(/only meaningful on a 'userInvoked'-trigger job/);
  });
});

/**
 * `validateFiles` replaced a loop that could not fire, so these are its first assertions of any
 * kind — the function had none, and was the only member of `validateManifest`'s sequence in that
 * state. The two rules it enforces now each had a declaration site and no reader: `FileTypeIdSchema`
 * occurred exactly once in the workspace (its own definition) while `manifest.files` keys on a bare
 * `z.string()`, and `retention.compliancePackOverride` is a free string nothing compared against
 * `meta.compliancePacks`.
 *
 * Both complements are asserted, which is the floor that matters here: a blanket refusal would pass
 * the two rejection tests and is what the previous body effectively was from the other direction.
 */
describe("validateManifest — files", () => {
  const fileFixture: NonNullable<Manifest["files"]>[string] = {
    allowedMimeTypes: ["application/pdf"],
    maxSize: "20MB",
    storage: { bucket: "b", prefix: "p" },
    virusScan: true,
    ocr: { enabled: false, language: "eng" },
    embedding: { enabled: false, scope: "tenant", chunkTokens: 1024, chunkOverlapTokens: 128 },
    retention: { minYears: 0 },
    lifecycle: [{ phase: "hot", durationDays: 180 }],
    signedUrl: { defaultExpiry: "PT15M", maxExpiry: "P1D" },
    dataClass: "internal",
    generatedOnly: false,
  };

  const withFiles = (files: Manifest["files"], compliancePacks?: string[]): Manifest => ({
    manifestVersion: "1.0",
    meta: compliancePacks === undefined ? baseMetaC : { ...baseMetaC, compliancePacks },
    files,
  });

  it("accepts a camelCase file type id", () => {
    expect(() => validateManifest(withFiles({ patientRecord: fileFixture }))).not.toThrow();
  });

  it("rejects a file type id that is not camelCase", () => {
    // `FileTypeIdSchema` is *called* rather than its regex respelled, so the rule and the message
    // cannot drift from the declaration.
    expect(() => validateManifest(withFiles({ "Patient Record": fileFixture }))).toThrow(
      /must be camelCase/,
    );
    expect(() => validateManifest(withFiles({ Patient: fileFixture }))).toThrow(
      /must be camelCase/,
    );
    expect(() => validateManifest(withFiles({ patient_record: fileFixture }))).toThrow(
      /must be camelCase/,
    );
  });

  it("rejects a retention override naming an undeclared compliance pack", () => {
    const files = {
      patientRecord: {
        ...fileFixture,
        retention: { minYears: 7, compliancePackOverride: "hipaa" },
      },
    };
    expect(() => validateManifest(withFiles(files))).toThrow(/not declared in manifest.meta/);
    expect(() => validateManifest(withFiles(files, ["pci"]))).toThrow(
      /not declared in manifest.meta/,
    );
  });

  it("accepts a retention override naming a declared compliance pack", () => {
    const files = {
      patientRecord: {
        ...fileFixture,
        retention: { minYears: 7, compliancePackOverride: "hipaa" },
      },
    };
    expect(() => validateManifest(withFiles(files, ["hipaa"]))).not.toThrow();
  });

  it("is vacuous on every shipped pack, which is why refusing cost nothing", () => {
    // Measured: `files` is absent — not empty — on all seven packs, so both refusals have a
    // population of zero today (ADR-0348's rule: that is exactly when they are free to add).
    expect(validateManifest(withFiles(undefined))).toBeUndefined();
    expect(validateManifest(withFiles({}))).toBeUndefined();
  });
});

describe("validateManifest — reports + dashboards", () => {
  const entityFixture = {
    name: "Prescription",
    fields: [
      { name: "qty", type: { kind: "integer" as const } },
      { name: "status", type: { kind: "text" as const } },
    ],
  };

  it("accepts a manifest with valid reports + dashboards", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      reports: {
        todayDispensed: {
          kind: "kpi",
          entity: "Prescription",
          measure: { name: "count", kind: "count" },
        },
      },
      dashboards: {
        managerDaily: {
          cells: [
            {
              x: 0,
              y: 0,
              w: 4,
              h: 2,
              widget: { kind: "kpi", report: "todayDispensed" },
            },
          ],
        },
      },
    });
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("rejects a report referencing an unknown entity", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      reports: {
        bad: {
          kind: "tabular",
          entity: "Missing",
        },
      },
    });
    expect(() => validateManifest(m)).toThrow(/'Missing' is not declared/);
  });

  it("rejects a dashboard widget pointing to an unknown report", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      reports: {
        actual: { kind: "kpi", entity: "Prescription", measure: { name: "n", kind: "count" } },
      },
      dashboards: {
        broken: {
          cells: [
            {
              x: 0,
              y: 0,
              w: 4,
              h: 2,
              widget: { kind: "kpi", report: "phantom" },
            },
          ],
        },
      },
    });
    expect(() => validateManifest(m)).toThrow(/unknown report 'phantom'/);
  });
});

describe("validateManifest — views", () => {
  const entityFixture = {
    name: "Prescription",
    fields: [
      { name: "qty", type: { kind: "integer" as const } },
      { name: "status", type: { kind: "text" as const } },
    ],
  };

  it("accepts a list view referencing a record view + workflow transition", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      workflows: {
        prescriptionLifecycle: {
          kind: "entityLifecycle",
          entity: "Prescription",
          stateField: "status",
          states: [
            { name: "pending", category: "active" },
            { name: "verified", category: "terminal" },
          ],
          initialState: "pending",
          transitions: [{ name: "verify", from: "pending", to: "verified" }],
        },
      },
      views: {
        prescriptionDetail: {
          kind: "record",
          entity: "Prescription",
          sections: [{ id: "main", label: { en: "Main" }, fields: ["qty"] }],
        },
        prescriptionInbox: {
          kind: "list",
          entity: "Prescription",
          columns: [{ field: "qty" }],
          rowAction: { kind: "openRecord", view: "prescriptionDetail" },
          bulkActions: [{ kind: "workflow", name: "verify", label: { en: "Verify" } }],
        },
      },
    });
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("rejects a view referencing an unknown entity", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      views: {
        bad: { kind: "list", entity: "Missing", columns: [{ field: "x" }] },
      },
    });
    expect(() => validateManifest(m)).toThrow(/'Missing' is not declared/);
  });

  it("rejects a row-action targeting a missing view", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      views: {
        inbox: {
          kind: "list",
          entity: "Prescription",
          columns: [{ field: "qty" }],
          rowAction: { kind: "openRecord", view: "missingDetail" },
        },
      },
    });
    expect(() => validateManifest(m)).toThrow(/unknown view 'missingDetail'/);
  });

  it("rejects a dashboard-kind view referencing a missing dashboard", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      views: {
        view1: {
          kind: "dashboard",
          entity: "Prescription",
          dashboardRef: "phantomDashboard",
        },
      },
    });
    expect(() => validateManifest(m)).toThrow(/unknown dashboard 'phantomDashboard'/);
  });

  it("rejects a workflow transition not declared on the entity", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      views: {
        inbox: {
          kind: "list",
          entity: "Prescription",
          columns: [{ field: "qty" }],
          rowAction: { kind: "workflow", name: "verify" },
        },
      },
    });
    expect(() => validateManifest(m)).toThrow(
      /transition 'verify' not declared on entity 'Prescription'/,
    );
  });
});

describe("validateManifest — view field references", () => {
  const entityFixture = {
    name: "Prescription",
    traits: ["auditable"],
    fields: [
      { name: "qty", type: { kind: "integer" as const } },
      { name: "status", type: { kind: "text" as const } },
      { name: "filled_on", type: { kind: "date" as const } },
      { name: "site", type: { kind: "geo_point" as const } },
      { name: "account_id", type: { kind: "reference" as const, target: "Prescription" } },
    ],
  };

  const withView = (view: unknown): Manifest =>
    ({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      views: { v: view },
    }) as Manifest;

  it("accepts a list view whose columns, sort and filters all resolve", () => {
    const m = withView({
      kind: "list",
      entity: "Prescription",
      columns: [{ field: "qty" }, { field: "status" }],
      sort: [{ field: "filled_on", direction: "desc" }],
      filters: [{ field: "status", operator: "eq", value: "filled" }],
    });
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("rejects a list column naming a field the entity does not have", () => {
    const m = withView({
      kind: "list",
      entity: "Prescription",
      columns: [{ field: "qty" }, { field: "dosage" }],
    });
    expect(() => validateManifest(m)).toThrow(/unknown field 'dosage' on entity 'Prescription'/);
  });

  it("names the exact location of the offending column", () => {
    const m = withView({
      kind: "list",
      entity: "Prescription",
      columns: [{ field: "qty" }, { field: "status" }, { field: "dosage" }],
    });
    expect(() => validateManifest(m)).toThrow(/views\.v\.columns\[2\]\.field/);
  });

  it("rejects an unknown sort field", () => {
    const m = withView({
      kind: "list",
      entity: "Prescription",
      columns: [{ field: "qty" }],
      sort: [{ field: "prescribed_on", direction: "asc" }],
    });
    expect(() => validateManifest(m)).toThrow(/views\.v\.sort\[0\]\.field/);
  });

  it("rejects an unknown filter field", () => {
    const m = withView({
      kind: "list",
      entity: "Prescription",
      columns: [{ field: "qty" }],
      filters: [{ field: "pharmacy", operator: "eq", value: "x" }],
    });
    expect(() => validateManifest(m)).toThrow(/views\.v\.filters\[0\]\.field/);
  });

  it("rejects an unknown field inside a column group", () => {
    const m = withView({
      kind: "list",
      entity: "Prescription",
      columns: [{ field: "qty" }],
      columnGroups: [{ label: { en: "More" }, columns: [{ field: "dosage" }] }],
    });
    expect(() => validateManifest(m)).toThrow(/views\.v\.columnGroups\[0\]\.columns\[0\]\.field/);
  });

  it("rejects an unknown field in a record section", () => {
    const m = withView({
      kind: "record",
      entity: "Prescription",
      sections: [{ id: "main", label: { en: "Main" }, fields: ["qty", "dosage"] }],
    });
    expect(() => validateManifest(m)).toThrow(/views\.v\.sections\[0\]\.fields\[1\]/);
  });

  it("rejects an unknown field in a form step", () => {
    const m = withView({
      kind: "form",
      entity: "Prescription",
      steps: [{ id: "s1", label: { en: "Details" }, fields: [{ field: "dosage" }] }],
    });
    expect(() => validateManifest(m)).toThrow(/views\.v\.steps\[0\]\.fields\[0\]\.field/);
  });

  it("rejects an unknown kanban stateField and cardField", () => {
    const base = {
      kind: "kanban",
      entity: "Prescription",
      columns: [{ state: "pending", label: { en: "Pending" } }],
      cardFields: ["qty"],
    };
    expect(() => validateManifest(withView({ ...base, stateField: "phase" }))).toThrow(
      /views\.v\.stateField/,
    );
    expect(() =>
      validateManifest(withView({ ...base, stateField: "status", cardFields: ["dosage"] })),
    ).toThrow(/views\.v\.cardFields\[0\]/);
  });

  it("rejects an unknown calendar date field", () => {
    const m = withView({
      kind: "calendar",
      entity: "Prescription",
      startField: "dispensed_on",
      titleField: "status",
    });
    expect(() => validateManifest(m)).toThrow(/views\.v\.startField/);
  });

  it("rejects an unknown map geo field", () => {
    const m = withView({
      kind: "map",
      entity: "Prescription",
      geoField: "location",
      layers: [{ id: "l", label: { en: "L" }, kind: "markers" }],
    });
    expect(() => validateManifest(m)).toThrow(/views\.v\.geoField/);
  });

  it("rejects an unknown field in a map layer filter", () => {
    const m = withView({
      kind: "map",
      entity: "Prescription",
      geoField: "site",
      layers: [
        {
          id: "l",
          label: { en: "L" },
          kind: "markers",
          filters: [{ field: "pharmacy", operator: "eq", value: "x" }],
        },
      ],
    });
    expect(() => validateManifest(m)).toThrow(/views\.v\.layers\[0\]\.filters\[0\]\.field/);
  });

  it("accepts a column on a trait-supplied field", () => {
    const m = withView({
      kind: "list",
      entity: "Prescription",
      columns: [{ field: "created_at" }, { field: "updated_by" }],
    });
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("accepts a column on the implicit id primary key", () => {
    const m = withView({
      kind: "list",
      entity: "Prescription",
      columns: [{ field: "id" }],
    });
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("resolves only the root segment of a dotted path, which traverses a reference", () => {
    // `account_id.name` belongs to the target entity; the check stops at `account_id`.
    expect(() =>
      validateManifest(
        withView({
          kind: "list",
          entity: "Prescription",
          columns: [{ field: "account_id.name" }],
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateManifest(
        withView({
          kind: "list",
          entity: "Prescription",
          columns: [{ field: "prescriber_id.name" }],
        }),
      ),
    ).toThrow(/unknown field 'prescriber_id\.name'/);
  });

  it("checks no fields on a dashboard or pivot view, which declare none", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      reports: {
        r: { kind: "kpi", entity: "Prescription", measure: { name: "n", kind: "count" } },
      },
      views: {
        v: { kind: "pivot", entity: "Prescription", reportRef: "r" },
      },
    });
    expect(() => validateManifest(m)).not.toThrow();
  });
});

describe("validateManifest — view permissions and states", () => {
  const entityFixture = {
    name: "Prescription",
    fields: [
      { name: "qty", type: { kind: "integer" as const } },
      { name: "status", type: { kind: "text" as const } },
    ],
  };

  const lifecycle = {
    prescriptionLifecycle: {
      kind: "entityLifecycle" as const,
      entity: "Prescription",
      stateField: "status",
      states: [
        { name: "pending", category: "active" as const },
        { name: "verified", category: "terminal" as const },
      ],
      initialState: "pending",
      transitions: [{ name: "verify", from: "pending", to: "verified" }],
    },
  };

  it("rejects a view granting a role that is not declared", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      roles: { pharmacist: { name: "pharmacist" } },
      views: {
        v: {
          kind: "list",
          entity: "Prescription",
          columns: [{ field: "qty" }],
          permissions: { roles: ["auditor"] },
        },
      },
    });
    expect(() => validateManifest(m)).toThrow(
      /views\.v\.permissions\.roles.*'auditor' which is not declared/s,
    );
  });

  it("accepts a view granting a declared role", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      roles: { pharmacist: { name: "pharmacist" } },
      views: {
        v: {
          kind: "list",
          entity: "Prescription",
          columns: [{ field: "qty" }],
          permissions: { roles: ["pharmacist"] },
        },
      },
    });
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("rejects a kanban column pinned to a state no workflow declares", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      workflows: lifecycle,
      views: {
        v: {
          kind: "kanban",
          entity: "Prescription",
          stateField: "status",
          cardFields: ["qty"],
          columns: [
            { state: "pending", label: { en: "Pending" } },
            { state: "dispensed", label: { en: "Dispensed" } },
          ],
        },
      },
    });
    expect(() => validateManifest(m)).toThrow(
      /state 'dispensed' not declared in any workflow for entity 'Prescription'/,
    );
  });

  it("accepts a kanban board whose columns are all declared states", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      workflows: lifecycle,
      views: {
        v: {
          kind: "kanban",
          entity: "Prescription",
          stateField: "status",
          cardFields: ["qty"],
          columns: [
            { state: "pending", label: { en: "Pending" } },
            { state: "verified", label: { en: "Verified" } },
          ],
        },
      },
    });
    expect(() => validateManifest(m)).not.toThrow();
  });
});

describe("validateManifest — search", () => {
  const entityFixture = {
    name: "Prescription",
    fields: [
      { name: "drug", type: { kind: "text" as const } },
      { name: "status", type: { kind: "text" as const } },
    ],
  };

  it("accepts a search section that references declared fields", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      search: {
        entities: {
          Prescription: {
            indexedFields: [{ field: "drug", weight: "A" }],
            facets: ["status"],
          },
        },
        defaultDictionary: "simple",
      },
    });
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("rejects a search entry for an unknown entity", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      search: {
        entities: {
          Missing: { indexedFields: [{ field: "x" }] },
        },
        defaultDictionary: "simple",
      },
    });
    expect(() => validateManifest(m)).toThrow(/'Missing'/);
  });

  it("rejects an indexed field whose root is not declared on the entity", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      search: {
        entities: {
          Prescription: {
            indexedFields: [{ field: "patient.name", weight: "A" }],
          },
        },
        defaultDictionary: "simple",
      },
    });
    expect(() => validateManifest(m)).toThrow(
      /indexed field 'patient.name' has no matching root field/,
    );
  });

  it("accepts indexing a trait-supplied field, which the entity resolves to", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [{ ...entityFixture, traits: ["auditable"] }],
      search: {
        entities: {
          Prescription: {
            indexedFields: [{ field: "drug", weight: "A" }],
            facets: ["created_at"],
          },
        },
        defaultDictionary: "simple",
      },
    });
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("rejects a facet path whose root is not declared on the entity", () => {
    const m = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: baseMeta,
      entities: [entityFixture],
      search: {
        entities: {
          Prescription: {
            indexedFields: [{ field: "drug" }],
            facets: ["unknown_facet"],
          },
        },
        defaultDictionary: "simple",
      },
    });
    expect(() => validateManifest(m)).toThrow(/facet 'unknown_facet' has no matching root field/);
  });
});

describe("validateManifest — per-field grant coherence", () => {
  // The three ways a field grant can be incoherent with the entity grants beside it. Each was
  // reachable before this check existed and one of them *shipped*: `erp-government` declared
  // `Citizen.national_id` (required, regulated) with `update: ["gov_admin"]` while the entity's
  // `create` grant also named `case_worker`, so from ADR-0339 — which made an explicit grant
  // authoritative with no flag — `POST /v1/citizens` as `case_worker` answered 403
  // `explicit_update_grant`. Reproduced live before the fix.
  const citizen = (fields: Record<string, unknown>): Manifest =>
    ({
      manifestVersion: "1.0",
      meta: baseMeta,
      roles: {
        admin: { name: "admin" },
        clerk: { name: "clerk" },
        viewer: { name: "viewer" },
      },
      entities: [
        {
          name: "Citizen",
          traits: ["auditable"],
          fields: [
            { name: "ref", type: { kind: "text" }, required: true },
            {
              name: "national_id",
              type: { kind: "text" },
              required: true,
              classification: "regulated",
            },
            { name: "note", type: { kind: "text" }, classification: "pii" },
          ],
        },
      ],
      permissions: {
        Citizen: {
          read: { roles: ["admin", "clerk", "viewer"] },
          create: { roles: ["admin", "clerk"] },
          update: { roles: ["admin", "clerk"] },
          fields,
        },
      },
    }) as Manifest;

  it("refuses a required field whose write grant excludes a role holding the entity's create", () => {
    expect(() =>
      validateManifest(
        citizen({
          national_id: { read: { roles: ["admin", "clerk"] }, update: { roles: ["admin"] } },
        }),
      ),
    ).toThrow(/makes 'Citizen' uncreatable by 'clerk'/);
  });

  it("accepts that same grant once a create arm admits the creating role", () => {
    // The read and update lists are **unchanged** — only the third arm is added. That is the whole
    // point of the arm: a clerk may register a citizen without being able to change a national id
    // afterwards, which one list could not express.
    expect(() =>
      validateManifest(
        citizen({
          national_id: {
            read: { roles: ["admin", "clerk"] },
            update: { roles: ["admin"] },
            create: { roles: ["admin", "clerk"] },
          },
        }),
      ),
    ).not.toThrow();
  });

  it("refuses an update grant naming a role the read grant does not", () => {
    expect(() =>
      validateManifest(
        citizen({ note: { read: { roles: ["admin"] }, update: { roles: ["admin", "clerk"] } } }),
      ),
    ).toThrow(/lets 'clerk' change 'note' without reading it, which the read grant does not name/);
  });

  it("refuses an update grant with no read grant beside it, and says which case it is", () => {
    // An absent read grant is not a pass: the field falls to the classification default, which
    // withholds it from every unprivileged role, so this is the same blind overwrite expressed one
    // level away. The two messages differ because the remedies differ.
    expect(() => validateManifest(citizen({ note: { update: { roles: ["clerk"] } } }))).toThrow(
      /because no read grant is declared beside it/,
    );
  });

  it("does not constrain create against read, because supplying a value is not reading one", () => {
    // The asymmetry that earns the third arm. A principal typing in a value already knows it, so
    // writing it discloses nothing; changing a value you cannot read destroys one you cannot see.
    expect(() =>
      validateManifest(
        citizen({ note: { read: { roles: ["admin"] }, create: { roles: ["admin", "clerk"] } } }),
      ),
    ).not.toThrow();
  });

  it("refuses a field grant naming a role the matching entity grant does not", () => {
    // Checked first of the three, because the other two read as puzzling when the cause is a role
    // that cannot reach the record at all. Inert rather than dangerous — and it reads as working.
    expect(() =>
      validateManifest(
        citizen({ note: { read: { roles: ["admin"] }, create: { roles: ["admin", "viewer"] } } }),
      ),
    ).toThrow(/the entity's own create grant does not name/);
  });

  it("checks all three arms for declared roles, not only read and update", () => {
    expect(() => validateManifest(citizen({ note: { create: { roles: ["nobody"] } } }))).toThrow(
      /grants role 'nobody' which is not declared in manifest.roles/,
    );
  });
});
