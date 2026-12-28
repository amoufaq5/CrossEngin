import {
  ManifestSchema,
  computeManifestDiff,
  manifestHash,
  tryValidateManifest,
} from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import { ACCOUNT_ENTITY, INVOICE_ENTITY } from "./entities.js";
import { ERP_CORE_PACK_SLUG, ERP_CORE_PACK_VERSION, buildErpCorePack } from "./pack.js";

describe("buildErpCorePack — manifest shape", () => {
  it("parses against the kernel ManifestSchema", () => {
    const m = buildErpCorePack();
    expect(() => ManifestSchema.parse(m)).not.toThrow();
  });

  it("uses the documented slug and version", () => {
    const m = buildErpCorePack();
    expect(m.meta.slug).toBe(ERP_CORE_PACK_SLUG);
    expect(m.meta.version).toBe(ERP_CORE_PACK_VERSION);
  });

  it("threads compliancePacks when supplied", () => {
    const m = buildErpCorePack({
      compliancePacks: ["gdpr", "soc2"],
    });
    expect(m.meta.compliancePacks).toEqual(["gdpr", "soc2"]);
  });

  it("threads custom description when supplied", () => {
    const m = buildErpCorePack({ description: "custom" });
    expect(m.meta.description).toBe("custom");
  });
});

describe("buildErpCorePack — full kernel cross-validation", () => {
  it("passes tryValidateManifest (entities, roles, workflows, permissions, views all resolve)", () => {
    const m = buildErpCorePack();
    const result = tryValidateManifest(m);
    if (!result.ok) {
      throw new Error(`tryValidateManifest failed: ${JSON.stringify(result.errors)}`);
    }
    expect(result.ok).toBe(true);
  });

  it("returns deterministic hash across two builds", () => {
    expect(manifestHash(buildErpCorePack())).toBe(manifestHash(buildErpCorePack()));
  });

  it("two empty diffs against itself returns no changes", () => {
    const diff = computeManifestDiff(buildErpCorePack(), buildErpCorePack());
    expect(diff.addedEntities).toHaveLength(0);
    expect(diff.removedEntities).toHaveLength(0);
    expect(diff.modifiedEntities).toHaveLength(0);
  });
});

describe("buildErpCorePack — counts", () => {
  it("has 69 entities", () => {
    // 51 until ADR-0504 added BankAccount and BankStatementLine; ADR-0565's Activity and ADR-0564's
    // recruiting four; ADR-0594's BankStatementBalance and InventoryOpeningBalance; ADR-0606's seven
    // payroll entities; ADR-0645's GratuityRepayment.
    expect(buildErpCorePack().entities).toHaveLength(69);
  });

  it("has 114 relations", () => {
    // +8 with ADR-0565 (three lead-conversion links, five activity links), +16 with ADR-0564, +4 with
    // ADR-0594 (a statement's account; an opening stock value's item, warehouse and entry), +11 with
    // ADR-0606's payroll, +3 with ADR-0617's end of service settlement entries, +1 with ADR-0626's
    // payment reversal entry, +3 with ADR-0645's repayment (its settlement and its two entries).
    expect(buildErpCorePack().relations).toHaveLength(114);
  });

  it("has 17 roles", () => {
    // ADR-0606's payroll_officer is the seventeenth.
    expect(Object.keys(buildErpCorePack().roles ?? {})).toHaveLength(17);
  });

  it("grants every entity it declares, by name", () => {
    // Was `toHaveLength(50)` against 51 entities, which pinned the gap as the specification
    // (ADR-0372's class): `WhtCertificate` had no entry, so all five of its CRUD routes answered
    // 403 to every declared role while `whtCertificateClearingEffect` wrote the records through the
    // store, which runs no RBAC. A bare count cannot see which one is missing and reads as
    // deliberate, so the assertion is now the *relation* — every entity is granted — and names the
    // offenders when it fails. A 52nd entity with no grant fails here rather than in production.
    const pack = buildErpCorePack();
    const entities = pack.entities ?? [];
    // Non-vacuity floor: `Manifest.entities` is optional, so an empty list would satisfy both
    // assertions below while examining nothing.
    expect(entities.length).toBeGreaterThan(0);
    const granted = new Set(Object.keys(pack.permissions ?? {}));
    const ungranted = entities.map((e) => e.name).filter((n) => !granted.has(n));
    expect(ungranted).toEqual([]);
    expect(granted.size).toBe(entities.length);
  });

  it("has 27 workflows", () => {
    // ADR-0606 adds the payroll run's and the end of service settlement's; ADR-0645 the repayment's.
    expect(Object.keys(buildErpCorePack().workflows ?? {})).toHaveLength(27);
  });

  it("has 16 jobs", () => {
    expect(Object.keys(buildErpCorePack().jobs ?? {})).toHaveLength(16);
  });

  it("has 35 views", () => {
    // ADR-0606 adds one list view per payroll entity; ADR-0624 one for bank statements; ADR-0645 one
    // for end-of-service repayments.
    expect(Object.keys(buildErpCorePack().views ?? {})).toHaveLength(35);
  });
});

describe("Account entity — shape spot-checks", () => {
  it("requires billing_email", () => {
    const f = ACCOUNT_ENTITY.fields.find((f) => f.name === "billing_email");
    expect(f?.required).toBe(true);
    expect(f?.type.kind).toBe("email");
  });

  it("has a status enum with 4 values", () => {
    const f = ACCOUNT_ENTITY.fields.find((f) => f.name === "status");
    if (f?.type.kind !== "enum") {
      throw new Error("status field is not an enum");
    }
    expect(f.type.values).toEqual(["prospect", "active", "suspended", "churned"]);
  });
});

describe("Invoice entity — shape spot-checks", () => {
  it("invoice_number is unique", () => {
    const f = INVOICE_ENTITY.fields.find((f) => f.name === "invoice_number");
    expect(f?.unique).toBe(true);
  });

  it("state enum has 5 values matching workflow states", () => {
    const f = INVOICE_ENTITY.fields.find((f) => f.name === "state");
    if (f?.type.kind !== "enum") {
      throw new Error("state field is not an enum");
    }
    expect(f.type.values.sort()).toEqual(["draft", "overdue", "paid", "sent", "void"].sort());
  });

  it("decimal fields have correct precision/scale", () => {
    const totalField = INVOICE_ENTITY.fields.find((f) => f.name === "total");
    if (totalField?.type.kind !== "decimal") {
      throw new Error("total is not a decimal");
    }
    // ADR-0528: three places so a fils of KWD fits, one more digit so no integer digit is lost.
    expect(totalField.type.precision).toBe(15);
    expect(totalField.type.scale).toBe(3);
    expect(totalField.type.money).toBe("transaction");
  });
});
