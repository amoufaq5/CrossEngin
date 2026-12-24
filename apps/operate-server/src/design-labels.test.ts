import { describe, expect, it } from "vitest";

import { ManifestSchema, resolveManifest, type Manifest } from "@crossengin/kernel/manifest";
import { buildErpCorePack } from "@crossengin/pack-erp-core";

import {
  DESIGN_EXAMPLE_MANIFEST,
  designExampleManifestFor,
  designParentPackOf,
} from "./ai-design.js";
import {
  ARABIC_LETTER,
  designLabelIssues,
  designLabelSpecLines,
  designParentLabelsOf,
  normalizeDesignI18n,
  designLabelCollisions,
  type DesignParentLabels,
} from "./design-labels.js";
import { BUILTIN_PACK_NAMES, loadBuiltinPack } from "./manifest-source.js";

const CORE = buildErpCorePack();
const CORE_LABELS = designParentLabelsOf(CORE);
const NO_GRAFT = { graftedRoles: [] } as const;

type Raw = Record<string, unknown> & {
  entities: {
    name: string;
    module?: string;
    fields: { name: string; type: Record<string, unknown> }[];
  }[];
  roles: Record<string, { label: Record<string, string> }>;
  i18n: { translations: Record<string, Record<string, string>> };
};

/** The worked example as a mutable clone, extending core when asked. */
function example(extendsCore = false): Raw {
  const source = extendsCore
    ? designExampleManifestFor(designParentPackOf(CORE, []))
    : DESIGN_EXAMPLE_MANIFEST;
  return JSON.parse(JSON.stringify(source)) as Raw;
}

function parse(raw: Record<string, unknown>): Manifest {
  return ManifestSchema.parse(normalizeDesignI18n(raw));
}

function issues(
  raw: Record<string, unknown>,
  parent: DesignParentLabels | null = null,
): readonly string[] {
  return designLabelIssues(parse(raw), { parent, ...NO_GRAFT });
}

describe("the worked example carries the labels it teaches", () => {
  it("passes standalone and as a child of erp-core", () => {
    expect(issues(example())).toEqual([]);
    expect(issues(example(true), CORE_LABELS)).toEqual([]);
  });

  it("passes as a child of every built-in pack, as the server serves each", async () => {
    for (const alias of BUILTIN_PACK_NAMES) {
      const pack = await loadBuiltinPack(alias);
      const child = designExampleManifestFor(designParentPackOf(pack, []));
      expect(
        designLabelIssues(parse(child), { parent: designParentLabelsOf(pack), ...NO_GRAFT }),
        alias,
      ).toEqual([]);
    }
  });

  it("reads in Arabic for the example's own records once merged with erp-core", async () => {
    const child = ManifestSchema.parse(designExampleManifestFor(designParentPackOf(CORE, [])));
    const merged = await resolveManifest(child, {
      registry: {
        getManifest: async (slug: string) => (slug === CORE.meta.slug ? CORE : null),
      } as never,
    });
    const ar = merged.i18n?.translations?.["ar"] ?? {};
    expect(ar["entity.ServiceVisit.field.title"]).toBe("عنوان الزيارة");
    // Core's own generic labels survive the merge untouched: the design restates none.
    expect(ar["field.title"]).toBe(CORE.i18n?.translations?.["ar"]?.["field.title"]);
    expect(ar["field.status"]).toBe(CORE.i18n?.translations?.["ar"]?.["field.status"]);
  });
});

describe("designLabelIssues — coverage", () => {
  it("names every key an unlabelled design lacks, one issue per entity", () => {
    const raw = example();
    delete (raw as Partial<Raw>).i18n;
    const found = issues(raw);
    const visit = found.find((i) => i.startsWith("ServiceVisit:"));
    expect(visit).toContain("entity.ServiceVisit, entity.ServiceVisit.singular");
    expect(visit).toContain("entity.ServiceVisit.field.title");
    expect(visit).toContain("entity.ServiceVisit.field.status.value.in_progress");
    expect(visit).toContain("entity.ServiceVisit.transition.close");
    expect(found.find((i) => i.startsWith("Customer:"))).toContain(
      "entity.Customer.field.contact_email",
    );
    expect(found.find((i) => i.startsWith("roles:"))).toContain("role.app_admin.description");
  });

  it("names the one field a design forgot", () => {
    const raw = example();
    delete raw.i18n.translations["ar"]!["entity.ServiceVisit.field.title"];
    expect(issues(raw)).toEqual([
      "ServiceVisit: no Arabic label for entity.ServiceVisit.field.title — add each key to i18n.translations.ar, written in Arabic",
    ]);
  });

  it("does not count the parent's generic label as the design's: its meaning may differ", () => {
    // Core's `field.title` is an employee's job title; a ServiceVisit's title is not.
    const raw = example(true);
    delete raw.i18n.translations["ar"]!["entity.ServiceVisit.field.title"];
    expect(CORE.i18n?.translations?.["ar"]?.["field.title"]).toBeDefined();
    expect(issues(raw, CORE_LABELS).join("\n")).toContain("entity.ServiceVisit.field.title");
  });

  it("accepts a generic key on a standalone design, which relabels nothing but its own", () => {
    const raw = example();
    const ar = raw.i18n.translations["ar"]!;
    ar["field.status"] = ar["entity.ServiceVisit.field.status"]!;
    delete ar["entity.ServiceVisit.field.status"];
    expect(issues(raw)).toEqual([]);
  });

  it("takes a department's label from the parent, whose word means the same thing", () => {
    const raw = example(true);
    raw.entities[0]!.module = "Sales & CRM";
    expect(issues(raw, CORE_LABELS)).toEqual([]);
    raw.entities[0]!.module = "Field Service";
    expect(issues(raw, CORE_LABELS).join("\n")).toContain("module.field-service");
    raw.i18n.translations["ar"]!["module.field-service"] = "الخدمة الميدانية";
    expect(issues(raw, CORE_LABELS)).toEqual([]);
  });

  it("requires every role the model wrote to carry label.ar, and excuses a grafted one", () => {
    const raw = example();
    delete raw.roles["app_user"]!.label["ar"];
    const found = issues(raw);
    expect(found.join("\n")).toContain("roles.app_user.label.ar");
    expect(designLabelIssues(parse(raw), { parent: null, graftedRoles: ["app_user"] })).toEqual([]);
  });
});

describe("designLabelIssues — what is refused besides a gap", () => {
  it("refuses an Arabic label written in another script, or in Arabic digits alone", () => {
    const raw = example();
    raw.i18n.translations["ar"]!["entity.ServiceVisit.field.status"] = "Status";
    raw.i18n.translations["ar"]!["entity.ServiceVisit.field.currency"] = "١٢٣";
    raw.roles["app_user"]!.label["ar"] = "Staff";
    const notArabic = issues(raw).find((i) => i.startsWith("not written in Arabic"));
    expect(notArabic).toContain(
      'i18n.translations.ar["entity.ServiceVisit.field.status"] ("Status")',
    );
    expect(notArabic).toContain("entity.ServiceVisit.field.currency");
    expect(notArabic).toContain('roles.app_user.label.ar ("Staff")');
  });

  it("refuses a generic key the parent already carries, which would relabel the parent's records", () => {
    const raw = example(true);
    raw.i18n.translations["ar"]!["field.status"] = "حالة الزيارة";
    const found = issues(raw, CORE_LABELS);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("field.status: already labelled by the parent pack");
    // The same key in the English bundle relabels the parent's English as surely.
    const en = example(true);
    en.i18n.translations["en"]!["transition.close"] = "Close visit";
    en.i18n.translations["ar"]!["transition.close"] = "إغلاق";
    expect(issues(en, CORE_LABELS).join("\n")).toContain(
      "transition.close: already labelled by the parent pack",
    );
  });

  it("refuses a key naming nothing the design declares", () => {
    const raw = example(true);
    raw.i18n.translations["ar"]!["entity.Invoice.field.total"] = "الإجمالي";
    raw.i18n.translations["ar"]!["entity.ServiceVisit.field.ghost"] = "شبح";
    raw.i18n.translations["ar"]!["role.erp_admin.description"] = "مدير";
    const found = issues(raw, CORE_LABELS);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("entity.Invoice.field.total");
    expect(found[0]).toContain("entity.ServiceVisit.field.ghost");
    expect(found[0]).toContain("role.erp_admin.description");
    expect(found[0]).toContain("names nothing this manifest declares");
  });

  it("allows a label for a trait's field on the design's own entity", () => {
    const raw = example(true);
    raw.i18n.translations["ar"]!["entity.ServiceVisit.field.created_at"] = "تاريخ الإنشاء";
    expect(issues(raw, CORE_LABELS)).toEqual([]);
  });
});

describe("normalizeDesignI18n", () => {
  /** The bundles in the order JSONB stores them: `ar` before `en`. */
  function asStored(raw: Record<string, unknown>): Record<string, unknown> {
    const copy = JSON.parse(JSON.stringify(raw)) as Raw;
    const t = copy.i18n.translations;
    copy.i18n.translations = Object.fromEntries(
      Object.keys(t)
        .sort()
        .map((k) => [k, t[k]!]),
    );
    return copy;
  }

  it("completes English, and the stored row parses in JSONB's key order with or without it", () => {
    // Found live (ADR-0558): the example's one-key `en` beside an 18-key `ar` validated in the designer
    // and was refused by every read of the stored row, because JSONB puts `ar` first and the schema
    // checked every bundle against the first one. ADR-0560 made the schema compare against the declared
    // default locale, so the un-normalized row reads back too: storage order decides nothing.
    expect(ManifestSchema.safeParse(DESIGN_EXAMPLE_MANIFEST).success).toBe(true);
    expect(ManifestSchema.safeParse(asStored(DESIGN_EXAMPLE_MANIFEST)).success).toBe(true);
    const normalized = normalizeDesignI18n(DESIGN_EXAMPLE_MANIFEST) as Raw;
    expect(ManifestSchema.safeParse(asStored(normalized)).success).toBe(true);
    const en = normalized.i18n.translations["en"]!;
    expect(Object.keys(en).sort()).toEqual(Object.keys(normalized.i18n.translations["ar"]!).sort());
    // What the model wrote stands; the rest is the English the console derives anyway.
    expect(en["entity.ServiceVisit.transition.start"]).toBe("Start visit");
    expect(en["entity.ServiceVisit.field.quoted_price"]).toBe("Quoted Price");
    expect(en["entity.ServiceVisit"]).toBe("Service Visits");
    expect(en["role.app_admin.description"]).toBe("Full access to every entity.");
  });

  it("derives a department's English from the module name the design uses", () => {
    const raw = example();
    raw.entities[0]!.module = "Field Service";
    raw.i18n.translations["ar"]!["module.field-service"] = "الخدمة الميدانية";
    expect((normalizeDesignI18n(raw) as Raw).i18n.translations["en"]!["module.field-service"]).toBe(
      "Field Service",
    );
  });

  it("gives an Arabic-only bundle the English bundle the schema requires, first", () => {
    const raw = example();
    raw.i18n = { translations: { ar: raw.i18n.translations["ar"]! } };
    expect(ManifestSchema.safeParse(raw).success).toBe(false);
    const normalized = normalizeDesignI18n(raw) as Raw;
    expect(Object.keys(normalized.i18n.translations)).toEqual(["en", "ar"]);
    expect(ManifestSchema.safeParse(normalized).success).toBe(true);
  });

  it("leaves a manifest with no i18n section alone", () => {
    const raw = { entities: [] };
    expect(normalizeDesignI18n(raw)).toBe(raw);
  });
});

describe("bundles that disagree", () => {
  it("leaves an English label with no Arabic beside it to the schema, which names the Arabic gap", () => {
    const raw = example();
    raw.i18n.translations["en"]!["entity.Customer.field.created_at"] = "Joined";
    const parsed = ManifestSchema.safeParse(normalizeDesignI18n(raw));
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain(
      "locale 'ar' is missing key 'entity.Customer.field.created_at'",
    );
  });

  it("carries a third language's extra key into English, so the schema names the Arabic gap too", () => {
    const raw = example();
    raw.i18n.translations["fr"] = {
      ...raw.i18n.translations["ar"]!,
      "entity.Customer.field.created_at": "Inscrit",
    };
    const parsed = ManifestSchema.safeParse(normalizeDesignI18n(raw));
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain(
      "locale 'ar' is missing key 'entity.Customer.field.created_at'",
    );
  });
});

describe("the spec and the letter test", () => {
  it("teaches the entity-scoped keys, and says why only when a parent is in play", () => {
    const standalone = designLabelSpecLines(false).join("\n");
    const child = designLabelSpecLines(true).join("\n");
    expect(standalone).toContain("entity.<Entity>.field.<field>.value.<value>");
    expect(standalone).toContain("role.<role>.description");
    expect(standalone).toContain("give every role label { en, ar }");
    expect(standalone).not.toContain("relabel them");
    expect(child).toContain("relabel them");
  });

  it("counts letters and not the Arabic block's digits or punctuation", () => {
    expect(ARABIC_LETTER.test("الحالة")).toBe(true);
    expect(ARABIC_LETTER.test("١٢٣")).toBe(false);
    expect(ARABIC_LETTER.test("،؟")).toBe(false);
    expect(ARABIC_LETTER.test("Status")).toBe(false);
  });
});

describe("designLabelCollisions (ADR-0560)", () => {
  const manifest = (
    translations: Record<string, Record<string, string>>,
  ): Record<string, unknown> => ({
    entities: [
      { name: "Visit", fields: [{ name: "start_at" }, { name: "end_at" }, { name: "note" }] },
      { name: "Job", fields: [{ name: "start_at" }] },
    ],
    i18n: { translations },
  });

  it("names fields of one entity sharing a label, reading the entity-scoped key before the generic one", () => {
    const found = designLabelCollisions(
      manifest({
        en: { "field.start_at": "Start", "entity.Visit.field.end_at": "start" },
        ar: {
          "field.start_at": "البداية",
          "field.end_at": "النهاية",
          "entity.Visit.field.end_at": "البداية",
        },
      }),
    );
    expect(found).toEqual([
      { entity: "Visit", locale: "ar", label: "البداية", fields: ["end_at", "start_at"] },
      { entity: "Visit", locale: "en", label: "Start", fields: ["end_at", "start_at"] },
    ]);
  });

  it("counts no field the design does not label, and no pair across two entities", () => {
    expect(
      designLabelCollisions(
        manifest({ ar: { "entity.Visit.field.start_at": "س", "entity.Job.field.start_at": "س" } }),
      ),
    ).toEqual([]);
    expect(designLabelCollisions(manifest({ en: {} }))).toEqual([]);
  });

  it("never throws on a manifest that is not shaped like one", () => {
    expect(designLabelCollisions({})).toEqual([]);
    expect(designLabelCollisions({ entities: "x", i18n: { translations: [] } })).toEqual([]);
    expect(
      designLabelCollisions({ entities: [null, { name: 1 }], i18n: { translations: { ar: "x" } } }),
    ).toEqual([]);
  });

  it("finds none in the platform's own worked example", () => {
    expect(designLabelCollisions(normalizeDesignI18n(DESIGN_EXAMPLE_MANIFEST))).toEqual([]);
  });
});
