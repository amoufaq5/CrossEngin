import { describe, expect, it } from "vitest";

import {
  derivedEnglishLabel,
  entityPluralWords,
  pluralEnglishWord,
  IRREGULAR_ENGLISH_PLURALS,
  regularEnglishPlural,
  fieldLabelKeys,
  manifestLabel,
  manifestLabelKeys,
  moduleLabelKey,
  pickManifestLocale,
  valueLabelKeys,
} from "./labels.js";
import type { Manifest } from "./types.js";

const i18n = {
  defaultLocale: "en",
  supportedLocales: ["en", "ar"],
  rtlLocales: ["ar"],
  defaultCurrency: "USD",
  defaultTimezone: "UTC",
  translations: {
    en: { "field.status": "Status", "entity.Invoice.field.status": "Invoice status" },
    ar: {
      "field.status": "الحالة",
      "entity.Invoice.field.status": "حالة الفاتورة",
      "value.draft": "مسودة",
    },
  },
} as unknown as Manifest["i18n"];

describe("label keys", () => {
  it("look up the entity-specific key before the generic one", () => {
    expect(fieldLabelKeys("Invoice", "status")).toEqual([
      "entity.Invoice.field.status",
      "field.status",
    ]);
    expect(valueLabelKeys("Invoice", "status", "draft")).toEqual([
      "entity.Invoice.field.status.value.draft",
      "value.draft",
    ]);
    expect(manifestLabel({ i18n }, "ar", fieldLabelKeys("Invoice", "status"), "Status")).toBe(
      "حالة الفاتورة",
    );
    expect(manifestLabel({ i18n }, "ar", fieldLabelKeys("Bill", "status"), "Status")).toBe(
      "الحالة",
    );
  });

  it("fall back to the derived English, never another language or the key", () => {
    expect(manifestLabel({ i18n }, "ar", fieldLabelKeys("Bill", "due_date"), "Due Date")).toBe(
      "Due Date",
    );
    expect(manifestLabel({ i18n }, "fr", ["field.status"], "Status")).toBe("Status");
    expect(manifestLabel({ i18n: undefined }, "ar", ["field.status"], "Status")).toBe("Status");
  });

  it("derive the English the console always showed", () => {
    expect(derivedEnglishLabel("entity.PurchaseOrder")).toBe(entityPluralWords("PurchaseOrder"));
    expect(derivedEnglishLabel("entity.PurchaseOrder.singular")).toBe("Purchase Order");
    expect(derivedEnglishLabel("field.due_date")).toBe("Due Date");
    expect(derivedEnglishLabel("entity.Invoice.transition.mark_paid")).toBe("Mark Paid");
    expect(derivedEnglishLabel("module.sales-crm")).toBeNull();
    expect(moduleLabelKey("Sales & CRM")).toBe("module.sales-crm");
  });

  it("pluralise an entity the way its route slug is pluralised (ADR-0546)", () => {
    expect(entityPluralWords("PurchaseOrder")).toBe("Purchase Orders");
    expect(entityPluralWords("Currency")).toBe("Currencies");
    expect(entityPluralWords("JournalEntry")).toBe("Journal Entries");
    expect(entityPluralWords("Opportunity")).toBe("Opportunities");
    expect(entityPluralWords("BillOfMaterials")).toBe("Bills Of Materials");
    expect(entityPluralWords("TrackTraceParty")).toBe("Track Trace Parties");
    expect(entityPluralWords("TaxCode")).toBe("Tax Codes");
    expect(entityPluralWords("Payday")).toBe("Paydays");
    expect(pluralEnglishWord("tax")).toBe("taxes");
    expect(pluralEnglishWord("Batch")).toBe("Batches");
  });
});

describe("irregular plurals (ADR-0560)", () => {
  it("pluralise an irregular word in its own case, and leave every other word to the regular rules", () => {
    expect(pluralEnglishWord("person")).toBe("people");
    expect(pluralEnglishWord("Person")).toBe("People");
    expect(pluralEnglishWord("PERSON")).toBe("PEOPLE");
    expect(pluralEnglishWord("Equipment")).toBe("Equipment");
    expect(entityPluralWords("ContactPerson")).toBe("Contact People");
    expect(entityPluralWords("ShelfLife")).toBe("Shelf Lives");
    expect(entityPluralWords("Personnel")).toBe("Personnel");
    expect(pluralEnglishWord("Salesperson")).toBe("Salespersons");
    expect(pluralEnglishWord("constructor")).toBe("constructors");
  });

  it("hold only words whose one earlier spelling is the name plus `s`, which the deprecated alias serves", () => {
    for (const [singular, plural] of Object.entries(IRREGULAR_ENGLISH_PLURALS)) {
      expect(singular, singular).toMatch(/^[a-z]+$/);
      expect(plural, singular).toMatch(/^[a-z]+$/);
      expect(regularEnglishPlural(singular), singular).toBe(`${singular}s`);
    }
  });
});

describe("pickManifestLocale", () => {
  it("answers exactly, then by base language, then the default", () => {
    expect(pickManifestLocale({ i18n }, "ar")).toBe("ar");
    expect(pickManifestLocale({ i18n }, "ar-AE")).toBe("ar");
    expect(pickManifestLocale({ i18n }, "fr")).toBe("en");
    expect(pickManifestLocale({ i18n }, undefined)).toBe("en");
    expect(pickManifestLocale({ i18n: undefined }, "ar")).toBe("en");
  });
});

describe("manifestLabelKeys", () => {
  it("names every entity, field, enum value, transition, department and role", () => {
    const manifest = {
      entities: [
        {
          name: "Invoice",
          module: "Finance",
          fields: [
            { name: "status", type: { kind: "enum", values: ["draft", "sent"] } },
            { name: "total", type: { kind: "decimal", precision: 18, scale: 2 } },
          ],
        },
      ],
      workflows: { w: { kind: "entityLifecycle", transitions: [{ name: "send" }] } },
      roles: { clerk: {} },
    } as unknown as Manifest;
    expect(manifestLabelKeys(manifest)).toEqual([
      "entity.Invoice",
      "entity.Invoice.singular",
      "field.status",
      "field.total",
      "module.finance",
      "role.clerk.description",
      "transition.send",
      "value.draft",
      "value.sent",
    ]);
  });
});
