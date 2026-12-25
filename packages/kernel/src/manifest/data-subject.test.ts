import { describe, expect, it } from "vitest";
import type { Entity, Field, Trait } from "@crossengin/types/meta-schema";

import { fieldDataSubjectChanges } from "./change-detail.js";
import {
  DATA_SUBJECT_EDGE_KINDS,
  DATA_SUBJECT_IDENTIFIER_KINDS,
  dataSubjectAssociations,
  dataSubjectEdges,
  dataSubjectIdentifiers,
} from "./data-subject.js";
import { ManifestValidationError } from "./errors.js";
import { manifestHash } from "./hash.js";
import { resolveManifest, type ManifestRegistry } from "./extends.js";
import type { Manifest } from "./types.js";
import { validateManifest } from "./validate.js";

const meta = { name: "T", slug: "t/subject", version: "1.0.0" } as const;

function manifest(parts: Partial<Manifest>): Manifest {
  return { manifestVersion: "1.0", meta, ...parts };
}

const email = (extra: Partial<Field> = {}): Field => ({
  name: "email",
  type: { kind: "email" },
  classification: "pii",
  dataSubject: true,
  ...extra,
});

function validationMessage(m: Manifest): string {
  try {
    validateManifest(m);
  } catch (err) {
    expect(err).toBeInstanceOf(ManifestValidationError);
    return (err as ManifestValidationError).message;
  }
  throw new Error("expected the manifest to be refused");
}

describe("dataSubjectIdentifiers", () => {
  it("lists every marked field, a trait's included", () => {
    const trait: Trait = {
      name: "contactable",
      fields: [
        { name: "alt_email", type: { kind: "email" }, classification: "pii", dataSubject: true },
      ],
    };
    const m = manifest({
      traits: [trait],
      entities: [
        {
          name: "Person",
          fields: [email(), { name: "nick", type: { kind: "text" } }],
          traits: ["contactable"],
        },
        { name: "Thing", fields: [{ name: "label", type: { kind: "text" } }] },
      ],
    });
    expect(dataSubjectIdentifiers(m)).toEqual([
      { entity: "Person", field: "email", kind: "email" },
      { entity: "Person", field: "alt_email", kind: "email" },
    ]);
  });
});

describe("dataSubjectEdges", () => {
  const m = manifest({
    entities: [
      { name: "Person", fields: [email()] },
      {
        name: "Visit",
        fields: [{ name: "person_id", type: { kind: "reference", target: "Person" } }],
      },
      { name: "Obs", fields: [{ name: "visit_id", type: { kind: "reference", target: "Visit" } }] },
      {
        name: "Task",
        fields: [
          { name: "assignee_id", type: { kind: "reference", target: "Person" } },
          {
            name: "watchers",
            type: { kind: "array", element: { kind: "reference", target: "Person" } },
          },
        ],
      },
    ],
    relations: [
      { kind: "one_to_many", from: "Person", field: "visits", to: "Visit", onDelete: "cascade" },
      { kind: "many_to_one", from: "Obs", field: "visit_id", to: "Visit", onDelete: "cascade" },
      {
        kind: "many_to_one",
        from: "Task",
        field: "assignee_id",
        to: "Person",
        onDelete: "restrict",
      },
    ],
  });

  it("reads a cascade from either relation shape as owned, and every other reference as a mention", () => {
    expect(dataSubjectEdges(m)).toEqual([
      { kind: "owned", entity: "Visit", field: "person_id", target: "Person" },
      { kind: "owned", entity: "Obs", field: "visit_id", target: "Visit" },
      { kind: "references", entity: "Task", field: "assignee_id", target: "Person" },
    ]);
  });

  it("is not fooled by a cascade declared the other way round", () => {
    const reversed = manifest({
      ...m,
      relations: [
        { kind: "one_to_many", from: "Visit", field: "people", to: "Person", onDelete: "cascade" },
      ],
    });
    expect(dataSubjectEdges(reversed).find((e) => e.entity === "Visit")?.kind).toBe("references");
  });

  it("names exactly two edge kinds", () => {
    expect(DATA_SUBJECT_EDGE_KINDS).toEqual(["owned", "references"]);
  });
});

describe("validateManifest — a dataSubject marker", () => {
  it("accepts a classified identifier of every admitted kind", () => {
    for (const kind of DATA_SUBJECT_IDENTIFIER_KINDS) {
      const type = { kind } as Field["type"];
      expect(() =>
        validateManifest(
          manifest({
            entities: [
              {
                name: "Person",
                fields: [{ name: "key", type, classification: "pii", dataSubject: true }],
              },
            ],
          }),
        ),
      ).not.toThrow();
    }
  });

  it("refuses a kind that cannot identify a person by equality, naming the admitted kinds", () => {
    const m = manifest({
      entities: [
        { name: "Account", fields: [{ name: "label", type: { kind: "text" } }] },
        {
          name: "Person",
          fields: [
            {
              name: "account_id",
              type: { kind: "reference", target: "Account" },
              classification: "pii",
              dataSubject: true,
            },
          ],
        },
      ],
    });
    const message = validationMessage(m);
    expect(message).toContain("Person.account_id");
    expect(message).toContain("'reference'");
    expect(message).toContain("text, email, phone, uuid, integer");
  });

  it("refuses an identifier that is not classified as personal data", () => {
    expect(
      validationMessage(
        manifest({
          entities: [{ name: "Person", fields: [email({ classification: undefined })] }],
        }),
      ),
    ).toContain("classified 'none'");
    expect(
      validationMessage(
        manifest({
          entities: [
            { name: "Person", fields: [email({ classification: "commercial_sensitive" })] },
          ],
        }),
      ),
    ).toContain("classified 'commercial_sensitive'");
  });

  it("refuses a bad marker arriving from a trait, saying the trait is shared", () => {
    const trait: Trait = {
      name: "keyed",
      fields: [{ name: "code", type: { kind: "json" }, classification: "pii", dataSubject: true }],
    };
    const message = validationMessage(
      manifest({
        traits: [trait],
        entities: [
          { name: "Person", fields: [{ name: "x", type: { kind: "text" } }], traits: ["keyed"] },
        ],
      }),
    );
    expect(message).toContain("arrives from a trait");
    expect(message).toContain("every entity carrying it");
  });

  it("accepts `dataSubject: false` on anything, which is the absence of a claim", () => {
    expect(() =>
      validateManifest(
        manifest({
          entities: [
            {
              name: "Person",
              fields: [{ name: "blob", type: { kind: "json" }, dataSubject: false }],
            },
          ],
        }),
      ),
    ).not.toThrow();
  });
});

describe("the marker travels with the manifest", () => {
  const person = (marked: boolean): Entity => ({
    name: "Person",
    fields: [email({ dataSubject: marked })],
  });

  it("is hashed: marking a field changes the manifest hash", () => {
    expect(manifestHash(manifest({ entities: [person(true)] }))).not.toBe(
      manifestHash(manifest({ entities: [person(false)] })),
    );
  });

  it("is inherited through meta.extends", async () => {
    const parent = manifest({
      meta: { name: "P", slug: "t/parent", version: "1.0.0" },
      entities: [person(true)],
    });
    const child = manifest({
      meta: { name: "C", slug: "t/child", version: "1.0.0", extends: ["t/parent"] },
      entities: [{ name: "Note", fields: [{ name: "body", type: { kind: "text" } }] }],
    });
    const registry: ManifestRegistry = {
      getManifest: async (slug) => (slug === "t/parent" ? parent : null),
    };
    const resolved = await resolveManifest(child, { registry });
    expect(dataSubjectIdentifiers(resolved)).toEqual([
      { entity: "Person", field: "email", kind: "email" },
    ]);
  });

  it("is reported to a reviewer in both directions", () => {
    const marked = manifest({ entities: [person(true)] });
    const unmarked = manifest({ entities: [person(false)] });
    expect(fieldDataSubjectChanges(unmarked, marked)).toEqual([
      { entity: "Person", field: "email", source: "own", marked: true },
    ]);
    expect(fieldDataSubjectChanges(marked, unmarked)).toEqual([
      { entity: "Person", field: "email", source: "own", marked: false },
    ]);
    expect(fieldDataSubjectChanges(marked, marked)).toEqual([]);
  });
});

describe("dataSubjectAssociations (ADR-0621)", () => {
  it("lists each many_to_many relation once, in declaration order", () => {
    const m = manifest({
      entities: [
        { name: "Person", fields: [email()] },
        { name: "Tag", fields: [{ name: "label", type: { kind: "text" } }] },
        { name: "Event", fields: [{ name: "title", type: { kind: "text" } }] },
      ],
      relations: [
        { kind: "many_to_many", left: "Person", right: "Tag" },
        { kind: "many_to_many", left: "Event", right: "Person" },
        { kind: "many_to_many", left: "Person", right: "Tag" },
      ],
    });
    expect(dataSubjectAssociations(m)).toEqual([
      { left: "Person", right: "Tag" },
      { left: "Event", right: "Person" },
    ]);
  });
});
