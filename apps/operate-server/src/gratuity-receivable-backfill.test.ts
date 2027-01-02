import { describe, expect, it } from "vitest";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import {
  EntityAuditUnrecorded,
  InMemoryEntityStore,
  type EntityRecord,
  type EntityWriteAuditEvent,
  type EntityWriteAuditor,
} from "@crossengin/operate-runtime";
import type { Manifest } from "@crossengin/kernel";
import {
  RECEIVABLE_BACKFILL_TENANT_REFUSALS,
  RECEIVABLE_BACKFILL_TENANT_REFUSAL_REMEDY,
  RECEIVABLE_SETTLEMENT_REFUSAL_REMEDY,
  backfillTenantReceivables,
  formatGratuityReceivableBackfill,
  gratuityReceivableBackfillCommand,
  parseGratuityReceivableBackfillArgs,
  receivableBackfillRefusedAnything,
  receivableStampedFor,
  receivableTenantScope,
  type GratuityReceivableBackfillReport,
  type SettlementBackfillOutcome,
  type TenantReceivableBackfillInput,
} from "./gratuity-receivable-backfill.js";
import type { TenantServing } from "./industry-packs.js";
import { buildTenantManifestLineage } from "./tenant-manifest-lineage.js";

const TENANT = "00000000-0000-4000-8000-00000000000a";

interface Seed {
  readonly settlement?: Partial<EntityRecord>;
  readonly entryLines?: readonly EntityRecord[];
  readonly repayments?: readonly Partial<EntityRecord>[];
}

/**
 * A settlement reversed to the receivable before ADR-0645: an award of 1000.000 SAR with no
 * calculation facts (so the award reads from amount and currency), no `receivable_outstanding`, and
 * the entry `postPaymentAsReceivable` wrote, debiting the award to the receivable account.
 */
async function seeded(store: InMemoryEntityStore, seed: Seed = {}): Promise<void> {
  await store.create(TENANT, "GratuitySettlement", {
    id: "gs_1",
    status: "reversed",
    reversal_recovery: "receivable",
    payment_reversal_entry_id: "je_rcv",
    amount: "1000.000",
    currency: "SAR",
    ...seed.settlement,
  });
  const lines = seed.entryLines ?? [
    {
      id: "jl_rcv",
      journal_entry_id: "je_rcv",
      ledger_account_id: "acc_1150",
      currency: "SAR",
      debit: "1000.000",
      credit: "0",
      functional_debit: "1000.000",
      functional_credit: "0",
    },
    {
      id: "jl_cash",
      journal_entry_id: "je_rcv",
      ledger_account_id: "acc_cash",
      currency: "SAR",
      debit: "0",
      credit: "1000.000",
      functional_debit: "0",
      functional_credit: "1000.000",
    },
  ];
  for (const l of lines) await store.create(TENANT, "JournalLine", l);
  let n = 0;
  for (const r of seed.repayments ?? []) {
    n += 1;
    await store.create(TENANT, "GratuityRepayment", {
      id: `gr_${n.toString()}`,
      settlement_id: "gs_1",
      currency: "SAR",
      status: "posted",
      ...r,
    });
  }
}

class RecordingAuditor implements EntityWriteAuditor {
  readonly events: EntityWriteAuditEvent[] = [];
  async record(event: EntityWriteAuditEvent): Promise<void> {
    this.events.push(event);
  }
}

class RefusingAuditor implements EntityWriteAuditor {
  async record(): Promise<void> {
    throw new EntityAuditUnrecorded("the sink refused the row");
  }
}

function input(
  store: InMemoryEntityStore,
  overrides: Partial<TenantReceivableBackfillInput> = {},
): TenantReceivableBackfillInput {
  let n = 0;
  return {
    store,
    tenantId: TENANT,
    plan: false,
    auditor: new RecordingAuditor(),
    origin: { kind: "maintenance", operation: "gratuity_receivable_backfill", runId: "run_test" },
    classified: [],
    now: () => new Date("2026-12-29T10:00:00.000Z"),
    newRequestId: () => {
      n += 1;
      return `req_maint_run_test_${n.toString()}`;
    },
    ...overrides,
  };
}

async function onlyOutcome(
  store: InMemoryEntityStore,
  overrides: Partial<TenantReceivableBackfillInput> = {},
): Promise<SettlementBackfillOutcome> {
  const report = await backfillTenantReceivables(input(store, overrides));
  expect(report.refusal).toBeNull();
  expect(report.settlements).toHaveLength(1);
  return report.settlements[0]!;
}

async function stamp(store: InMemoryEntityStore): Promise<unknown> {
  return (await store.get(TENANT, "GratuitySettlement", "gs_1"))?.["receivable_outstanding"];
}

describe("backfillTenantReceivables", () => {
  it("stamps the award less every posted repayment, and writes one audit row with the stamp", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store, {
      repayments: [
        { amount: "250.000" },
        { amount: "100.000", status: "draft" },
        { amount: "40.000", status: "reversed" },
      ],
    });
    const auditor = new RecordingAuditor();
    const outcome = await onlyOutcome(store, { auditor });
    expect(outcome).toEqual({
      kind: "stamped",
      settlementId: "gs_1",
      outstanding: "750.000",
      award: "1000.000",
      repaid: "250.000",
      postedRepayments: 1,
      written: true,
    });
    expect(await stamp(store)).toBe("750.000");
    expect(auditor.events).toHaveLength(1);
    const event = auditor.events[0]!;
    expect(event).toMatchObject({
      action: "update",
      entity: "GratuitySettlement",
      tenantId: TENANT,
      recordId: "gs_1",
      actorUserId: null,
      inTransaction: true,
      origin: { kind: "maintenance", operation: "gratuity_receivable_backfill", runId: "run_test" },
    });
    expect(event.after).toEqual({ receivable_outstanding: "750.000" });
  });

  it("stamps the whole award when nothing has been repaid", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store);
    expect(await onlyOutcome(store)).toMatchObject({ kind: "stamped", outstanding: "1000.000" });
    expect(await stamp(store)).toBe("1000.000");
  });

  it("under --plan reports the stamp and writes nothing, no audit row either", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store, { repayments: [{ amount: "250.000" }] });
    const auditor = new RecordingAuditor();
    expect(await onlyOutcome(store, { plan: true, auditor })).toMatchObject({
      kind: "stamped",
      outstanding: "750.000",
      written: false,
    });
    expect(await stamp(store)).toBeUndefined();
    expect(auditor.events).toHaveLength(0);
  });

  it("is idempotent: a second run finds the stamp already there and writes nothing", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store, { repayments: [{ amount: "250.000" }] });
    await onlyOutcome(store);
    const auditor = new RecordingAuditor();
    expect(await onlyOutcome(store, { auditor })).toEqual({
      kind: "already_stamped",
      settlementId: "gs_1",
      outstanding: "750.000",
    });
    expect(auditor.events).toHaveLength(0);
  });

  it("refuses a stamp that disagrees with the derivation and never overwrites it", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store, {
      settlement: { receivable_outstanding: "600.000" },
      repayments: [{ amount: "250.000" }],
    });
    const outcome = await onlyOutcome(store);
    expect(outcome).toMatchObject({ kind: "refused", reason: "stamp_disagrees" });
    expect(await stamp(store)).toBe("600.000");
  });

  it("refuses rather than guessing when repayments add up to more than the award", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store, { repayments: [{ amount: "700.000" }, { amount: "400.000" }] });
    expect(await onlyOutcome(store)).toMatchObject({
      kind: "refused",
      reason: "repaid_exceeds_award",
    });
    expect(await stamp(store)).toBeUndefined();
  });

  it("refuses a posted repayment in another currency, and one whose amount does not read", async () => {
    const foreign = new InMemoryEntityStore();
    await seeded(foreign, { repayments: [{ amount: "100.000", currency: "USD" }] });
    expect(await onlyOutcome(foreign)).toMatchObject({
      kind: "refused",
      reason: "repayment_currency_mismatch",
    });
    const unreadable = new InMemoryEntityStore();
    await seeded(unreadable, { repayments: [{ amount: "n/a" }] });
    expect(await onlyOutcome(unreadable)).toMatchObject({
      kind: "refused",
      reason: "repayment_unreadable",
    });
  });

  it("refuses when the receivable entry does not record the award against one account", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store, {
      entryLines: [
        {
          id: "jl_rcv",
          journal_entry_id: "je_rcv",
          ledger_account_id: "acc_1150",
          currency: "SAR",
          debit: "900.000",
          credit: "0",
        },
      ],
    });
    expect(await onlyOutcome(store)).toMatchObject({
      kind: "refused",
      reason: "receivable_entry_unreadable",
    });
    expect(await stamp(store)).toBeUndefined();
  });

  it("leaves a settlement reversed as repaid alone, since nothing is owed back", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store, { settlement: { reversal_recovery: "repaid" } });
    expect(await onlyOutcome(store)).toEqual({ kind: "not_receivable", settlementId: "gs_1" });
    expect(await stamp(store)).toBeUndefined();
  });

  it("does not list a settlement that is not reversed", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store, { settlement: { status: "paid" } });
    const report = await backfillTenantReceivables(input(store));
    expect(report).toEqual({ tenantId: TENANT, refusal: null, settlements: [] });
  });

  it("rolls the stamp back when its audit row cannot be written", async () => {
    const store = new InMemoryEntityStore();
    await seeded(store, { repayments: [{ amount: "250.000" }] });
    expect(await onlyOutcome(store, { auditor: new RefusingAuditor() })).toMatchObject({
      kind: "refused",
      reason: "audit_unrecorded",
    });
    expect(await stamp(store)).toBeUndefined();
  });
});

describe("receivableStampedFor", () => {
  it("is true for erp-core, which wires payroll and declares the field", async () => {
    expect(receivableStampedFor(buildErpCorePack())).toBe(true);
  });

  it("is false for a manifest whose settlement declares no receivable_outstanding", () => {
    const core = buildErpCorePack();
    const without: Manifest = {
      ...core,
      entities: (core.entities ?? []).map((e) =>
        e.name === "GratuitySettlement"
          ? { ...e, fields: e.fields.filter((f) => f.name !== "receivable_outstanding") }
          : e,
      ),
    };
    expect(receivableStampedFor(without)).toBe(false);
  });
});

describe("receivableTenantScope (ADR-0661): a company is read through the manifest it is served", () => {
  const core = buildErpCorePack();
  const serving = (stored: Record<string, unknown> | null): TenantServing => ({
    stored,
    lineage: buildTenantManifestLineage({ slug: core.meta.slug, manifest: core }),
    pack: null,
    readOnlyEntities: new Set(),
  });

  it("reads a company served nothing of its own through the deployment's store", () => {
    expect(
      receivableTenantScope({
        tenantId: TENANT,
        store: "pg-columns",
        serving: serving(null),
        manifest: core,
      }),
    ).toEqual({ kind: "deployment" });
  });

  it("reads a company with a pack or a design through that manifest, in its own schema on pg-columns", () => {
    const columns = receivableTenantScope({
      tenantId: TENANT,
      store: "pg-columns",
      serving: serving({ design: true }),
      manifest: core,
    });
    if (columns.kind !== "served_manifest") throw new Error("not served");
    expect(columns.columnSchema).toBe(`t_${TENANT.replace(/-/g, "")}`);
    expect(columns.manifest).toBe(core);
    // On the document store a company's records stay in the shared table whatever it is served.
    expect(
      receivableTenantScope({
        tenantId: TENANT,
        store: "pg",
        serving: serving({ design: true }),
        manifest: core,
      }),
    ).toMatchObject({ kind: "served_manifest", columnSchema: null });
  });

  it("refuses a design that does not resolve, and leaves alone a served manifest keeping no figure", () => {
    expect(
      receivableTenantScope({
        tenantId: TENANT,
        store: "pg",
        serving: serving({ design: true }),
        manifest: null,
      }),
    ).toMatchObject({ kind: "refused", reason: "tenant_manifest_unresolvable" });
    const noPayroll: Manifest = {
      ...core,
      entities: (core.entities ?? []).filter((e) => e.name !== "GratuitySettlement"),
    };
    expect(
      receivableTenantScope({
        tenantId: TENANT,
        store: "pg",
        serving: serving({ design: true }),
        manifest: noPayroll,
      }),
    ).toEqual({ kind: "not_stamped" });
  });
});

describe("the remedies and the exit code", () => {
  it("names a remedy for every tenant refusal", () => {
    for (const reason of RECEIVABLE_BACKFILL_TENANT_REFUSALS) {
      expect(RECEIVABLE_BACKFILL_TENANT_REFUSAL_REMEDY[reason].length).toBeGreaterThan(20);
    }
    for (const remedy of Object.values(RECEIVABLE_SETTLEMENT_REFUSAL_REMEDY)) {
      expect(remedy.length).toBeGreaterThan(20);
    }
  });

  function report(
    settlements: readonly SettlementBackfillOutcome[],
  ): GratuityReceivableBackfillReport {
    const r = {
      runId: "run_test",
      plan: false,
      store: "pg" as const,
      anchored: true,
      refusal: null,
      tenants: [{ tenantId: TENANT, refusal: null, settlements }],
      ok: true,
    };
    return { ...r, ok: !receivableBackfillRefusedAnything(r) };
  }

  it("is not ok when any settlement was refused, and says so", () => {
    const refused = report([
      { kind: "refused", settlementId: "gs_1", reason: "repaid_exceeds_award", detail: "x" },
    ]);
    expect(refused.ok).toBe(false);
    expect(formatGratuityReceivableBackfill(refused)).toContain("REFUSED repaid_exceeds_award");
    const fine = report([{ kind: "already_stamped", settlementId: "gs_1", outstanding: "1.000" }]);
    expect(fine.ok).toBe(true);
    expect(formatGratuityReceivableBackfill(fine)).toContain("verdict: OK");
  });

  it("maps a usage error to 2, a clean run to 0 and any refusal to 1", async () => {
    const out: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => out.push(t) };
    const clean = report([]);
    const refused = report([
      { kind: "refused", settlementId: "gs_1", reason: "stamp_disagrees", detail: "x" },
    ]);
    const argv = ["--pack", "erp-core", "--store", "pg", "--all-tenants"];
    expect(
      await gratuityReceivableBackfillCommand(["--store", "pg"], { ...io, run: async () => clean }),
    ).toBe(2);
    expect(await gratuityReceivableBackfillCommand(argv, { ...io, run: async () => clean })).toBe(
      0,
    );
    expect(await gratuityReceivableBackfillCommand(argv, { ...io, run: async () => refused })).toBe(
      1,
    );
    expect(
      await gratuityReceivableBackfillCommand(["--help"], { ...io, run: async () => clean }),
    ).toBe(0);
  });

  it("has no default store and no default scope, and refuses a malformed tenant id", () => {
    expect(() =>
      parseGratuityReceivableBackfillArgs(["--pack", "erp-core", "--all-tenants"]),
    ).toThrow(/--store/);
    expect(() =>
      parseGratuityReceivableBackfillArgs(["--pack", "erp-core", "--store", "pg"]),
    ).toThrow(/--tenant/);
    expect(() =>
      parseGratuityReceivableBackfillArgs([
        "--pack",
        "erp-core",
        "--store",
        "pg",
        "--tenant",
        "not-a-uuid",
      ]),
    ).toThrow(/invalid --tenant/);
    expect(
      parseGratuityReceivableBackfillArgs([
        "--pack",
        "erp-core",
        "--store",
        "pg-columns",
        "--tenant",
        TENANT,
        "--plan",
      ]),
    ).toMatchObject({ store: "pg-columns", tenantId: TENANT, plan: true, allTenants: false });
  });
});
