import { MANIFEST_SECTION_NAMES, type Manifest } from "@crossengin/kernel/manifest";
import { ERP_CORE_PACK_SLUG, buildErpCorePack } from "@crossengin/pack-erp-core";
import { DATA_CLASSIFICATIONS } from "@crossengin/types/meta-schema";
import { describe, expect, it } from "vitest";

import {
  CLASSIFICATION_WORDS,
  classifiedFieldsOf,
  DIFF_VIEW_COVERAGE,
  FIELD_CHANGE_WEIGHT,
  SUMMARY_FACT_KINDS,
  SUMMARY_SECTION_DESCRIBED,
  WARNING_RENDERING,
  operationWords,
  reviewerChangeSummary,
  summarizeDesignChanges,
  tenantChangeSummary,
  type DesignChangeSummary,
  type SummaryFact,
  type SummaryFactKind,
} from "./design-change-summary.js";
import { diffFragment, type ManifestDiffViewLike } from "./design-review-routes.js";
import { assessManifestRisk } from "./design-review.js";
import {
  EMPTY_DIFF_VIEW,
  buildDiffLineage,
  diffManifests,
  type DiffWarningCode,
  type FieldChange,
  type ManifestDiffView,
} from "./manifest-diff.js";
import { projectManifestView } from "./manifest-view.js";
import { buildTenantManifestLineage } from "./tenant-manifest-lineage.js";

type AssertNever<T extends never> = T;
// A key on the real view the summary's coverage map does not name is a compile error here.
export type ViewKeysCovered = AssertNever<
  Exclude<keyof ManifestDiffView, keyof typeof DIFF_VIEW_COVERAGE>
>;
export type CoverageNamesOnlyViewKeys = AssertNever<
  Exclude<keyof typeof DIFF_VIEW_COVERAGE, keyof ManifestDiffView>
>;

const TENANT = "00000000-0000-4000-8000-000000000001";
const BOOT = buildErpCorePack();
const LINEAGE = buildTenantManifestLineage({ slug: ERP_CORE_PACK_SLUG, manifest: BOOT });
const DIFF_LINEAGE = buildDiffLineage(BOOT, LINEAGE.registry);

const ALL = { roles: ["erp_admin", "rental_agent"] };
const ADMIN = { roles: ["erp_admin"] };

/** A tenant design extending the shipped `erp-core` pack: three record types of its own. */
function rentals(): Manifest {
  return {
    manifestVersion: "1.0",
    meta: {
      name: "Rentals",
      slug: "tenant/rentals",
      version: "1.0.0",
      extends: [ERP_CORE_PACK_SLUG],
    },
    entities: [
      {
        name: "Rental",
        traits: ["auditable"],
        fields: [
          { name: "customer_name", type: { kind: "text" }, required: true },
          {
            name: "deposit",
            type: { kind: "decimal", precision: 12, scale: 2 },
            classification: "commercial_sensitive",
          },
          { name: "contact_email", type: { kind: "email" }, classification: "pii" },
          { name: "notes", type: { kind: "long_text" } },
          { name: "state", type: { kind: "enum", values: ["draft", "approved"] } },
        ],
      },
      { name: "Asset", fields: [{ name: "tag", type: { kind: "text" } }] },
      { name: "MaintenanceVisit", fields: [{ name: "summary", type: { kind: "long_text" } }] },
    ],
    roles: { rental_agent: { name: "rental_agent" } },
    permissions: {
      Rental: {
        list: ALL,
        read: ALL,
        create: ALL,
        update: ADMIN,
        delete: ADMIN,
        transitions: { approve: ADMIN },
      },
      Asset: { list: ALL, read: ALL, create: ADMIN, update: ADMIN, delete: ADMIN },
      MaintenanceVisit: { list: ALL, read: ALL, create: ALL, update: ALL, delete: ADMIN },
    },
    workflows: {
      rental_lifecycle: {
        kind: "entityLifecycle",
        entity: "Rental",
        stateField: "state",
        initialState: "draft",
        states: [{ name: "draft" }, { name: "approved" }],
        transitions: [{ name: "approve", from: "draft", to: "approved" }],
      },
    },
  } as Manifest;
}

function doc(m: Manifest): Record<string, unknown> {
  return JSON.parse(JSON.stringify(m)) as Record<string, unknown>;
}

/** The diff the routes compute: lineage-composed, against the live manifest or the deployment's. */
async function diffOf(active: Manifest | null, next: Manifest): Promise<ManifestDiffViewLike> {
  const fragment = await diffFragment(
    diffManifests,
    { activeManifestFor: async () => (active === null ? null : doc(active)) },
    TENANT,
    doc(next),
    DIFF_LINEAGE,
  );
  const diff = fragment.diff;
  if (diff === undefined) throw new Error("no diff");
  // A probe whose manifest did not parse reads as an unchanged one with every count zero; the
  // assertion below is what separates "nothing changed" from "the probe never ran".
  expect(diff.comparable).toBe(true);
  return diff;
}

function kinds(facts: readonly SummaryFact[]): SummaryFactKind[] {
  return facts.map((f) => f.kind);
}

function sentences(summary: DesignChangeSummary): string {
  return [
    summary.headline,
    ...summary.leads.map((f) => f.sentence),
    ...summary.changes.map((f) => f.sentence),
    ...summary.notCovered.map((n) => n.sentence),
  ].join("\n");
}

/** Every `source` path resolves to something the inputs really carry. */
function resolveSource(path: string, inputs: Record<string, unknown>): unknown {
  let cursor: unknown = inputs;
  for (const part of path.split(".")) {
    const m = /^([A-Za-z]+)(?:\[(\d+)\])?$/.exec(part);
    if (m === null) return undefined;
    cursor = (cursor as Record<string, unknown> | undefined)?.[m[1] ?? ""];
    if (m[2] !== undefined) cursor = (cursor as unknown[] | undefined)?.[Number(m[2])];
  }
  return cursor;
}

function expectTraceable(summary: DesignChangeSummary, inputs: Record<string, unknown>): void {
  const all = [...summary.leads, ...summary.changes, ...summary.risks, ...summary.notCovered];
  for (const item of all) {
    expect(item.source.length, item.sentence).toBeGreaterThan(0);
    for (const path of item.source) {
      expect(resolveSource(path, inputs), `${path} for "${item.sentence}"`).not.toBeUndefined();
    }
  }
}

describe("totality", () => {
  it("names every key the real diff view carries, in both directions", () => {
    expect(Object.keys(DIFF_VIEW_COVERAGE).sort()).toEqual(Object.keys(EMPTY_DIFF_VIEW).sort());
  });

  it("weighs every field change kind and places every warning code", () => {
    const fieldKinds: readonly FieldChange["change"][] = [
      "added",
      "removed",
      "type_changed",
      "required_added",
      "required_removed",
      "classification_changed",
      "default_changed",
      "data_subject_changed",
    ];
    expect(Object.keys(FIELD_CHANGE_WEIGHT).sort()).toEqual([...fieldKinds].sort());
    const codes: readonly DiffWarningCode[] = Object.keys(WARNING_RENDERING) as DiffWarningCode[];
    expect(codes).toContain("lineage_unresolved");
    expect(WARNING_RENDERING.lineage_unresolved).toBe("message");
  });

  it("says every classification in words and answers every section", () => {
    expect(Object.keys(CLASSIFICATION_WORDS).sort()).toEqual([...DATA_CLASSIFICATIONS].sort());
    expect(Object.keys(SUMMARY_SECTION_DESCRIBED)).toEqual([...MANIFEST_SECTION_NAMES]);
  });

  it("renders an unknown field-change kind and an unknown warning code rather than dropping them", () => {
    const view: ManifestDiffViewLike = {
      ...EMPTY_DIFF_VIEW,
      comparable: true,
      impact: "breaking",
      baseline: "active_manifest",
      fieldChanges: [
        { entity: "Invoice", field: "total", change: "moved_to_mars", from: null, to: null },
      ],
      warnings: [
        {
          code: "something_new",
          impact: "breaking",
          message: "A newer differ said this.",
          entities: [],
        },
      ],
    };
    const summary = summarizeDesignChanges({ diff: view });
    expect(summary.notCovered.map((n) => n.sentence).join(" ")).toContain("Invoice.total");
    expect(summary.notCovered[0]?.mayWithhold).toBe(true);
    expect(kinds(summary.leads)).toEqual(["warning"]);
    expect(summary.leads[0]?.sentence).toBe("A newer differ said this.");
  });
});

describe("summarizeDesignChanges over erp-core-extending manifests", () => {
  it("adds: names the new record types, their sensitive fields and who may approve, and removes nothing", async () => {
    const next = rentals();
    const diff = await diffOf(null, next);
    const summary = reviewerChangeSummary(diff, doc(next));

    expect(diff.baseline).toBe("deployment_manifest");
    expect(summary.headline).toContain("Adds 3 record types (Rental, Asset, MaintenanceVisit)");
    expect(summary.headline.endsWith("removes nothing.")).toBe(true);
    expect(summary.removesNothing).toBe(true);
    expect(summary.leads).toEqual([]);
    // The view rates every first activation breaking on two gradings this summary does not share,
    // and the note names them from the diff rather than leaving the rating unexplained.
    expect(summary.impact).toBe("breaking");
    expect(summary.impactNote).toContain("a change or delete permission on a new record type");
    expect(summary.impactNote).toContain("a change to the system's own labels");
    const text = sentences(summary);
    expect(text).toContain("Rental.deposit is commercially sensitive");
    expect(text).toContain("Rental.contact_email is personal data");
    expect(text).toContain("only erp_admin may change, delete, approve");
    expect(text).toContain("Adds the role rental_agent.");
    expect(text).toContain("A Rental moves through 2 states: draft, approved.");
    // Grants on a type that does not exist yet take nothing from anyone, so nothing leads on them.
    expect(kinds(summary.leads)).not.toContain("new_entity_access");
    expectTraceable(summary, {
      diff,
      risk: assessManifestRisk(doc(next)),
      schema: projectManifestView(doc(next)),
      classified: Object.fromEntries(classifiedFieldsOf(doc(next)) ?? []),
    });
  });

  it("names a classified field a custom trait contributes to a new record type", async () => {
    // The schema projection reads an entity's own fields, so a trait field would be missing from a
    // sentence that tells the reader what data the new type holds (ADR-0361's narrow side).
    const next = rentals();
    next.traits = [
      {
        name: "contactable",
        fields: [{ name: "phone", type: { kind: "text" }, classification: "pii" }],
      },
    ];
    const rental = next.entities?.find((e) => e.name === "Rental");
    if (rental === undefined) throw new Error("no Rental");
    rental.traits = ["auditable", "contactable"];
    const summary = tenantChangeSummary(await diffOf(null, next), doc(next));
    expect(sentences(summary)).toContain("Rental.phone is personal data");
    expect(
      projectManifestView(doc(next))
        .entities.find((e) => e.name === "Rental")
        ?.fields.map((f) => f.name),
    ).not.toContain("phone");
  });

  it("the tenant's summary carries no risk findings, the reviewer's does", async () => {
    const next = rentals();
    const diff = await diffOf(null, next);
    expect(tenantChangeSummary(diff, doc(next)).risks).toEqual([]);
    expect(reviewerChangeSummary(diff, doc(next)).risks.length).toBeGreaterThan(0);
  });

  it("removes: a removed record type leads and 'removes nothing' is not claimed", async () => {
    const active = rentals();
    const next = rentals();
    next.entities = (next.entities ?? []).filter((e) => e.name !== "MaintenanceVisit");
    const { MaintenanceVisit: _gone, ...rest } = next.permissions ?? {};
    next.permissions = rest;
    const diff = await diffOf(active, next);
    const summary = tenantChangeSummary(diff, doc(next));
    expect(kinds(summary.leads)).toContain("entities_removed");
    expect(summary.leads[0]?.sentence).toContain("MaintenanceVisit");
    expect(summary.removesNothing).toBe(false);
    expect(summary.headline).not.toContain("removes nothing");
    // The removed type's permission block is described by the removal, not listed as undescribed.
    expect(summary.notCovered.map((n) => n.section)).not.toContain("permissions");
    expectTraceable(summary, { diff, schema: projectManifestView(doc(next)) });
  });

  it("retypes: a field type change leads", async () => {
    const active = rentals();
    const next = rentals();
    const rental = next.entities?.find((e) => e.name === "Rental");
    const notes = rental?.fields.find((f) => f.name === "notes");
    if (notes === undefined) throw new Error("no notes");
    (notes as { type: unknown }).type = { kind: "integer" };
    const diff = await diffOf(active, next);
    const summary = tenantChangeSummary(diff, doc(next));
    expect(kinds(summary.leads)).toContain("field_type_changed");
    expect(sentences(summary)).toContain("Rental.notes");
    expect(summary.impact).toBe("breaking");
    expectTraceable(summary, { diff });
  });

  it("weakens a classification: personal data to internal leads, and a raise that keeps plaintext follows", async () => {
    const active = rentals();
    const next = rentals();
    const fieldsOf = (m: Manifest) => m.entities?.find((e) => e.name === "Rental")?.fields ?? [];
    const email = fieldsOf(next).find((f) => f.name === "contact_email");
    const notes = fieldsOf(next).find((f) => f.name === "notes");
    if (email === undefined || notes === undefined) throw new Error("fields");
    (email as { classification?: string }).classification = "internal";
    (notes as { classification?: string }).classification = "pii";
    const deposit = fieldsOf(next).find((f) => f.name === "deposit");
    if (deposit === undefined) throw new Error("deposit");
    // Between two sensitive classes: who may read it moves with the class, so it leads too.
    (deposit as { classification?: string }).classification = "pii";
    const diff = await diffOf(active, next);
    const summary = tenantChangeSummary(diff, doc(next));
    expect(summary.leads.map((f) => f.sentence)).toContain(
      "Rental.contact_email moves from personal data to internal.",
    );
    const raised = summary.changes.find((f) => f.kind === "field_classification_changed");
    expect(raised?.sentence).toBe("Marks Rental.notes as personal data.");
    expect(summary.leads.map((f) => f.sentence)).toContain(
      "Rental.deposit moves from commercially sensitive to personal data.",
    );
    expectTraceable(summary, { diff });
  });

  it("narrows a grant: a revoked role leads and is a removal", async () => {
    const active = rentals();
    const next = rentals();
    const rental = next.permissions?.["Rental"];
    if (rental === undefined) throw new Error("no grant");
    next.permissions = { ...next.permissions, Rental: { ...rental, create: ADMIN } };
    const diff = await diffOf(active, next);
    const summary = tenantChangeSummary(diff, doc(next));
    expect(summary.leads.find((f) => f.kind === "permission_revoked")?.sentence).toBe(
      "The role rental_agent can no longer create Rental.",
    );
    expect(summary.removesNothing).toBe(false);
  });

  it("changes a view: the section is listed as not described, never omitted", async () => {
    const active = { ...rentals(), views: {} } as Manifest;
    const next = {
      ...rentals(),
      views: {
        rental_list: {
          kind: "list",
          entity: "Rental",
          label: { en: "Rentals" },
          permissions: "inherit",
          sort: [{ field: "customer_name", direction: "asc" }],
          columns: [{ field: "customer_name", label: { en: "Customer" } }],
          pageSize: 50,
        },
      },
    } as unknown as Manifest;
    const diff = await diffOf(active, next);
    const summary = tenantChangeSummary(diff, doc(next));
    const views = summary.notCovered.find((n) => n.section === "views");
    expect(views?.sentence).toContain("adds rental_list");
    expect(views?.sentence).toContain("does not describe");
    expect(summary.headline).toContain("change this summary does not describe");
    expectTraceable(summary, { diff });
  });

  it("removes a link and a role: both lead and both are removals", async () => {
    const withLink = (): Manifest => {
      const m = rentals();
      const rental = m.entities?.find((e) => e.name === "Rental");
      rental?.fields.push({ name: "asset", type: { kind: "reference", target: "Asset" } } as never);
      m.relations = [
        { kind: "many_to_one", from: "Rental", field: "asset", to: "Asset", onDelete: "restrict" },
      ] as never;
      return m;
    };
    const active = withLink();
    const next = withLink();
    next.relations = [];
    next.roles = {};
    const strip = (grant: { roles: string[] } | undefined) =>
      grant === undefined ? undefined : { roles: grant.roles.filter((r) => r !== "rental_agent") };
    next.permissions = Object.fromEntries(
      Object.entries(next.permissions ?? {}).map(([entity, p]) => [
        entity,
        Object.fromEntries(
          Object.entries(p).map(([op, g]) => [op, op === "transitions" ? g : strip(g as never)]),
        ),
      ]),
    ) as never;
    const diff = await diffOf(active, next);
    const summary = tenantChangeSummary(diff, doc(next));
    expect(kinds(summary.leads)).toEqual(
      expect.arrayContaining(["relation_removed", "role_removed", "permission_revoked"]),
    );
    expect(summary.leads.find((f) => f.kind === "relation_removed")?.sentence).toBe(
      "Removes the link Rental.asset → Asset.",
    );
    expect(summary.removesNothing).toBe(false);
    expectTraceable(summary, { diff });
  });

  it("changes how a link deletes: a modified link leads", async () => {
    const linked = (onDelete: string): Manifest => {
      const m = rentals();
      m.entities
        ?.find((e) => e.name === "Rental")
        ?.fields.push({ name: "asset", type: { kind: "reference", target: "Asset" } } as never);
      m.relations = [
        { kind: "many_to_one", from: "Rental", field: "asset", to: "Asset", onDelete },
      ] as never;
      return m;
    };
    const diff = await diffOf(linked("restrict"), linked("set_null"));
    const summary = tenantChangeSummary(diff, doc(linked("set_null")));
    expect(summary.leads.find((f) => f.kind === "relation_changed")?.sentence).toBe(
      "Changes the link Rental.asset → Asset (onDelete restrict → set_null).",
    );
  });

  it("a change inside a described section that no sentence covers is listed, not counted as covered", async () => {
    // The live designer's own output: it re-declares the inherited erp_admin with a description, a
    // `roles` change no layer reports, while `roles` is a section this summary does describe.
    const next = rentals();
    next.roles = {
      ...next.roles,
      erp_admin: { name: "erp_admin", description: "Deployment operator role (auto-granted)." },
    } as never;
    const summary = tenantChangeSummary(await diffOf(rentals(), next), doc(next));
    expect(summary.notCovered.find((n) => n.section === "roles")?.sentence).toContain(
      "changes erp_admin",
    );
  });

  it("a removal only the census sees still withholds 'removes nothing'", async () => {
    const view = {
      kind: "list",
      entity: "Rental",
      label: { en: "Rentals" },
      permissions: "inherit",
      sort: [{ field: "customer_name", direction: "asc" }],
      columns: [{ field: "customer_name", label: { en: "Customer" } }],
      pageSize: 50,
    };
    const active = { ...rentals(), views: { rental_list: view } } as unknown as Manifest;
    const next = { ...rentals(), views: {} } as Manifest;
    const summary = tenantChangeSummary(await diffOf(active, next), doc(next));
    expect(summary.notCovered.find((n) => n.section === "views")?.sentence).toContain(
      "removes rental_list",
    );
    expect(summary.removesNothing).toBe(false);
    expect(summary.headline).not.toContain("removes nothing");
  });

  it("an unchanged design says so", async () => {
    const diff = await diffOf(rentals(), rentals());
    const summary = tenantChangeSummary(diff, doc(rentals()));
    expect(summary.headline).toBe("Changes nothing the comparison can see.");
    expect(summary.leads).toEqual([]);
    expect(summary.removesNothing).toBe(true);
  });
});

describe("framing", () => {
  it("an incomparable diff claims nothing about removals", () => {
    const summary = summarizeDesignChanges({ diff: diffManifests(null, doc(rentals())) });
    expect(summary.comparable).toBe(false);
    expect(summary.removesNothing).toBe(false);
    expect(summary.headline).toContain("not known");
    expect(summary.basis).toBe("There was no live system to compare this proposal with.");
  });

  it("a breaking rating with nothing leading adds a lead rather than reading harmless", () => {
    const summary = summarizeDesignChanges({
      diff: {
        ...EMPTY_DIFF_VIEW,
        comparable: true,
        impact: "breaking",
        baseline: "active_manifest",
      },
    });
    expect(kinds(summary.leads)).toEqual(["impact_unattributed"]);
  });

  it("a lineage warning is said from its own message, as a lead", () => {
    const summary = summarizeDesignChanges({
      diff: {
        ...EMPTY_DIFF_VIEW,
        comparable: true,
        impact: "breaking",
        baseline: "active_manifest",
        warnings: [
          {
            code: "lineage_unresolved",
            impact: "breaking",
            message: "This proposal's lineage cannot be composed.",
            entities: [],
          },
        ],
      },
    });
    expect(summary.leads.map((f) => f.sentence)).toEqual([
      "This proposal's lineage cannot be composed.",
    ]);
  });

  it("reads operations in words", () => {
    expect(operationWords("read")).toBe("open");
    expect(operationWords("transitions.approve")).toBe("approve");
    expect(operationWords("fields.deposit.update")).toBe("change deposit");
    expect(operationWords("fields.deposit.create")).toBe("set deposit when creating");
  });

  it("every fact kind is a member of the closed vocabulary", async () => {
    const summary = reviewerChangeSummary(await diffOf(null, rentals()), doc(rentals()));
    for (const f of [...summary.leads, ...summary.changes, ...summary.risks]) {
      expect(SUMMARY_FACT_KINDS).toContain(f.kind);
    }
  });
});

describe("the Arabic labels a design adds (ADR-0558)", () => {
  /** `rentals()` with Arabic for two of its three record types and for Rental's fields. */
  function labelledRentals(extra: Record<string, unknown> = {}): Manifest {
    const m = rentals();
    return {
      ...m,
      i18n: {
        translations: {
          en: {},
          ar: {
            "entity.Rental": "الإيجارات",
            "entity.Rental.singular": "إيجار",
            "entity.Rental.field.customer_name": "اسم العميل",
            "entity.Rental.field.deposit": "التأمين",
            "entity.Rental.field.contact_email": "البريد الإلكتروني",
            "entity.Rental.field.notes": "ملاحظات",
            "entity.Rental.field.state": "الحالة",
            "entity.Asset": "الأصول المؤجرة",
            "entity.Asset.singular": "أصل مؤجر",
          },
        },
        ...extra,
      },
    } as unknown as Manifest;
  }

  it("names each new record type's Arabic name and counts the labels still missing", async () => {
    const next = labelledRentals();
    const diff = await diffOf(null, next);
    const summary = reviewerChangeSummary(diff, doc(next));
    const labels = summary.changes.find((f) => f.kind === "labels_changed");
    expect(labels?.sentence).toContain("Rental: الإيجارات");
    expect(labels?.sentence).toContain("Asset: الأصول المؤجرة");
    // Asset.tag, MaintenanceVisit itself and MaintenanceVisit.summary have no Arabic.
    expect(labels?.sentence).toContain("3 of their labels have no Arabic");
    expect(labels?.sections).toEqual(["i18n"]);
    // The translations are described, so the i18n section is not listed as undescribed.
    expect(summary.notCovered.map((n) => n.section)).not.toContain("i18n");
    expectTraceable(summary, {
      diff,
      risk: assessManifestRisk(doc(next)),
      schema: projectManifestView(doc(next)),
      classified: Object.fromEntries(classifiedFieldsOf(doc(next)) ?? []),
    });
  });

  it("still lists an i18n change that is not a label, which the labels sentence does not cover", async () => {
    const next = labelledRentals({ timezone: "Asia/Dubai" });
    const diff = await diffOf(null, next);
    const summary = reviewerChangeSummary(diff, doc(next));
    const i18n = summary.notCovered.find((n) => n.section === "i18n");
    expect(i18n?.sentence).toContain("changes timezone");
    expect(i18n?.sentence).not.toContain("translations");
  });

  it("says nothing about labels for a design that carries none", async () => {
    const next = rentals();
    const summary = reviewerChangeSummary(await diffOf(null, next), doc(next));
    expect(kinds(summary.changes)).not.toContain("labels_changed");
  });
});
