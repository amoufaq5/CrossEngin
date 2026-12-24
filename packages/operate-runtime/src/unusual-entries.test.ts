import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { RoleDefinition, RoleName } from "@crossengin/auth";
import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import type { HandlerFault } from "./handler-fault.js";
import { InMemorySettingsStore } from "./settings.js";
import { InMemoryEntityStore, type EntityStore } from "./store.js";
import { SHARED_AI_ROUTE_REFUSALS } from "./openapi.js";
import {
  buildUnusualEntriesHandler,
  buildUnusualEntriesNarrativeHandler,
  buildUnusualEntriesScan,
  calendarDay,
  detectCreditNotesExceedingInvoice,
  detectDuplicateBills,
  detectOffHoursManualJournals,
  detectOverpaidDocuments,
  detectRoundAmountManualJournals,
  isLargeRoundAmount,
  OVERPAID_SHAPES,
  UNUSUAL_ENTRIES_NARRATIVE_REFUSALS,
  UNUSUAL_ENTRIES_REFUSALS,
  UNUSUAL_ENTRY_DETECTOR_DESCRIPTIONS,
  UNUSUAL_ENTRY_DETECTOR_INPUTS,
  UNUSUAL_ENTRY_DETECTORS,
  type UnusualEntriesNarrator,
  type UnusualEntriesOptions,
  type UnusualEntriesReport,
} from "./unusual-entries.js";
import { buildClassifiedFieldIndex } from "./write-mask.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const PERSON = "00000000-0000-4000-8000-0000000000aa";

describe("the detector vocabulary", () => {
  it("gives every detector inputs and a description", () => {
    for (const d of UNUSUAL_ENTRY_DETECTORS) {
      expect(UNUSUAL_ENTRY_DETECTOR_INPUTS[d].length).toBeGreaterThan(0);
      expect(UNUSUAL_ENTRY_DETECTOR_DESCRIPTIONS[d].length).toBeGreaterThan(10);
    }
  });

  it("reads only fields erp-core declares, so every detector applies to the shipped pack", () => {
    const pack = buildErpCorePack();
    for (const d of UNUSUAL_ENTRY_DETECTORS) {
      for (const input of UNUSUAL_ENTRY_DETECTOR_INPUTS[d]) {
        const entity = pack.entities?.find((e) => e.name === input.entity);
        expect(entity, `${d} reads ${input.entity}`).toBeDefined();
        // Resolved, because `updated_at` is the `auditable` trait's and the served table has it.
        const names = new Set(resolvedFields(entity!, pack.traits ?? []).map((f) => f.name));
        for (const f of input.fields)
          expect(names.has(f), `${d} reads ${input.entity}.${f}`).toBe(true);
      }
    }
  });

  it("declares every refusal under a code of its own, the narrative route's a superset of the read route's", () => {
    const codes = UNUSUAL_ENTRIES_NARRATIVE_REFUSALS.map((r) => r.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const r of UNUSUAL_ENTRIES_REFUSALS) expect(codes).toContain(r.code);
    // Its own codes carry its prefix; the guarded model call's are the shared declaration's (ADR-0559).
    const shared = new Set<string>(Object.values(SHARED_AI_ROUTE_REFUSALS).map((r) => r.code));
    for (const code of codes)
      expect(code.startsWith("unusual_entries_") || shared.has(code), code).toBe(true);
    expect(codes).toEqual(
      expect.arrayContaining(["unusual_entries_request_invalid", "request_cost_ceiling"]),
    );
  });
});

describe("calendarDay", () => {
  it("reads a date and refuses a day that does not exist", () => {
    expect(calendarDay("2026-12-01")).toBe(calendarDay("2026-12-01T00:00:00.000Z"));
    expect(calendarDay("2026-02-30")).toBeNull();
    expect(calendarDay("soon")).toBeNull();
    expect(calendarDay(undefined)).toBeNull();
  });
});

describe("detectDuplicateBills", () => {
  const bill = (
    id: string,
    vendor: string,
    total: string,
    date: string,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    vendor_id: vendor,
    total,
    currency: "USD",
    bill_date: date,
    state: "approved",
    bill_number: `BILL-${id}`,
    ...extra,
  });

  it("flags one vendor billing one total twice within the window", () => {
    const out = detectDuplicateBills([
      bill("a", "v1", "1200.00", "2026-12-01"),
      bill("b", "v1", "1200", "2026-12-04"),
    ]);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]!.records.map((r) => r.number)).toEqual(["BILL-a", "BILL-b"]);
    expect(out.findings[0]!.summary).toContain("1200.00 USD");
  });

  it("does not flag a normal pair: a different total, a different vendor, or a different currency", () => {
    expect(
      detectDuplicateBills([
        bill("a", "v1", "1200.00", "2026-12-01"),
        bill("b", "v1", "1250.00", "2026-12-02"),
      ]).findings,
    ).toEqual([]);
    expect(
      detectDuplicateBills([
        bill("a", "v1", "1200.00", "2026-12-01"),
        bill("b", "v2", "1200.00", "2026-12-02"),
      ]).findings,
    ).toEqual([]);
    expect(
      detectDuplicateBills([
        bill("a", "v1", "1200.00", "2026-12-01"),
        bill("b", "v1", "1200.00", "2026-12-02", { currency: "EUR" }),
      ]).findings,
    ).toEqual([]);
  });

  it("does not flag two bills further apart than the window, and excludes a void bill", () => {
    expect(
      detectDuplicateBills([
        bill("a", "v1", "1200.00", "2026-11-01"),
        bill("b", "v1", "1200.00", "2026-12-01"),
      ]).findings,
    ).toEqual([]);
    expect(
      detectDuplicateBills([
        bill("a", "v1", "1200.00", "2026-12-01"),
        bill("b", "v1", "1200.00", "2026-12-02", { state: "void" }),
      ]).findings,
    ).toEqual([]);
  });

  it("chains a run of bills into one finding, and counts an unreadable date", () => {
    const out = detectDuplicateBills([
      bill("a", "v1", "50.00", "2026-12-01"),
      bill("b", "v1", "50.00", "2026-12-10"),
      bill("c", "v1", "50.00", "2026-12-20"),
      bill("d", "v1", "50.00", "not a date"),
    ]);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]!.records).toHaveLength(3);
    expect(out.unreadable).toBe(1);
    expect(out.examined).toBe(4);
  });

  it("tags each fact with its field's classification", () => {
    const out = detectDuplicateBills(
      [bill("a", "v1", "10.00", "2026-12-01"), bill("b", "v1", "10.00", "2026-12-01")],
      (entity, field) => (entity === "Bill" && field === "total" ? "commercial_sensitive" : null),
    );
    const total = out.findings[0]!.facts.find((f) => f.field === "total")!;
    expect(total.classification).toBe("commercial_sensitive");
    expect(out.findings[0]!.facts.find((f) => f.field === "currency")!.classification).toBeNull();
  });
});

describe("detectOffHoursManualJournals", () => {
  const entry = (id: string, postedAt: string, extra: Record<string, unknown> = {}) => ({
    id,
    entry_number: `JE-${id}`,
    source: "manual",
    state: "posted",
    posted_at: postedAt,
    ...extra,
  });

  it("flags a weekend posting and an out-of-hours one, and not one in business hours", () => {
    const out = detectOffHoursManualJournals(
      [
        entry("sat", "2026-12-12T10:00:00.000Z"), // Saturday
        entry("late", "2026-12-08T22:30:00.000Z"), // Tuesday 22:30
        entry("ok", "2026-12-08T10:00:00.000Z"), // Tuesday 10:00
      ],
      "UTC",
    );
    expect(out.findings.map((f) => f.records[0]!.number)).toEqual(["JE-sat", "JE-late"]);
    expect(out.findings[0]!.summary).toContain("on a weekend");
    expect(out.findings[1]!.summary).toContain("outside business hours");
  });

  it("reads the hour in the tenant's zone: 03:00 UTC is midday in Tokyo", () => {
    const e = [entry("x", "2026-12-08T03:00:00.000Z")];
    expect(detectOffHoursManualJournals(e, "UTC").findings).toHaveLength(1);
    expect(detectOffHoursManualJournals(e, "Asia/Tokyo").findings).toHaveLength(0);
  });

  it("reads a manual entry's posting write when it carries no posted_at, and prefers posted_at when it does", () => {
    const noStamp = {
      id: "m",
      entry_number: "JE-m",
      source: "manual",
      state: "posted",
      updated_at: "2026-12-12T10:00:00.000Z",
    };
    const out = detectOffHoursManualJournals([noStamp], "UTC");
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]!.facts.find((f) => f.field === "updated_at")).toBeDefined();
    // A Tuesday posted_at wins over a Saturday updated_at.
    expect(
      detectOffHoursManualJournals([{ ...noStamp, posted_at: "2026-12-08T10:00:00.000Z" }], "UTC")
        .findings,
    ).toEqual([]);
  });

  it("ignores an entry a system wrote and one that is not posted, and counts an unreadable time", () => {
    const out = detectOffHoursManualJournals(
      [
        entry("sys", "2026-12-12T10:00:00.000Z", { source: "invoice" }),
        entry("draft", "2026-12-12T10:00:00.000Z", { state: "draft" }),
        entry("bad", "whenever"),
      ],
      "UTC",
    );
    expect(out.findings).toEqual([]);
    expect(out.examined).toBe(1);
    expect(out.unreadable).toBe(1);
  });
});

describe("detectRoundAmountManualJournals", () => {
  const entries = [
    { id: "m1", entry_number: "JE-1", source: "manual", state: "posted" },
    { id: "s1", entry_number: "JE-2", source: "invoice", state: "posted" },
  ];

  it("flags a large round line on a manual entry", () => {
    const out = detectRoundAmountManualJournals(entries, [
      { id: "l1", journal_entry_id: "m1", debit: "25000.00", credit: "0", currency: "USD" },
      { id: "l2", journal_entry_id: "m1", debit: "0", credit: "25000.00", currency: "USD" },
    ]);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]!.records.map((r) => r.entity)).toEqual([
      "JournalEntry",
      "JournalLine",
      "JournalLine",
    ]);
  });

  it("does not flag an amount that is not round, one that is small, or a line on a system entry", () => {
    const out = detectRoundAmountManualJournals(entries, [
      { id: "l1", journal_entry_id: "m1", debit: "25000.50", credit: "0" },
      { id: "l2", journal_entry_id: "m1", debit: "9000.00", credit: "0" },
      { id: "l3", journal_entry_id: "s1", debit: "50000.00", credit: "0" },
    ]);
    expect(out.findings).toEqual([]);
    // Ledger units are thousandths (ADR-0528): 10,000.000 is large and round, 9,999.000 is not.
    expect(isLargeRoundAmount(10_000_000n)).toBe(true);
    expect(isLargeRoundAmount(9_999_000n)).toBe(false);
    expect(isLargeRoundAmount(10_000_500n)).toBe(false);
  });
});

describe("detectOverpaidDocuments", () => {
  const inv = (id: string, total: string, extra: Record<string, unknown> = {}) => ({
    id,
    invoice_number: `INV-${id}`,
    total,
    currency: "USD",
    state: "sent",
    document_type: "invoice",
    ...extra,
  });

  it("flags payments above the amount due, which is the total less withholding", () => {
    const out = detectOverpaidDocuments(
      OVERPAID_SHAPES.overpaid_invoices,
      [inv("a", "100.00"), inv("b", "100.00", { withholding_total: "10.00" })],
      new Map([
        ["a", 150],
        ["b", 95],
      ]),
    );
    expect(out.findings.map((f) => f.records[0]!.number)).toEqual(["INV-a", "INV-b"]);
    expect(out.findings[0]!.summary).toContain("exceed the 100.00 USD due by 50.00 USD");
  });

  it("does not flag a document paid exactly, a void one, or a credit note", () => {
    const out = detectOverpaidDocuments(
      OVERPAID_SHAPES.overpaid_invoices,
      [
        inv("a", "100.00"),
        inv("v", "100.00", { state: "void" }),
        inv("c", "10.00", { document_type: "credit_note" }),
      ],
      new Map([
        ["a", 100],
        ["v", 200],
        ["c", 50],
      ]),
    );
    expect(out.findings).toEqual([]);
  });
});

describe("detectCreditNotesExceedingInvoice", () => {
  const original = {
    id: "o",
    invoice_number: "INV-1",
    total: "100.00",
    currency: "USD",
    state: "sent",
    document_type: "invoice",
  };
  const cn = (id: string, total: string, extra: Record<string, unknown> = {}) => ({
    id,
    invoice_number: `INV-1-${id}`,
    total,
    state: "sent",
    document_type: "credit_note",
    credit_note_of: "o",
    ...extra,
  });

  it("flags credit notes that together exceed the invoice", () => {
    const out = detectCreditNotesExceedingInvoice([original, cn("x", "60.00"), cn("y", "50.00")]);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]!.summary).toContain("credited 110.00 USD");
  });

  it("does not flag a full credit, ignores a void credit note, and counts one whose original is not visible", () => {
    const out = detectCreditNotesExceedingInvoice([
      original,
      cn("x", "100.00"),
      cn("v", "80.00", { state: "void" }),
      cn("lost", "5.00", { credit_note_of: "elsewhere" }),
    ]);
    expect(out.findings).toEqual([]);
    expect(out.unreadable).toBe(1);
  });
});

// ── The routes, over the real erp-core pack ──────────────────────────────────────────────────

const PACK: Manifest = buildErpCorePack();

function principal(
  roles: readonly string[],
  kind: ResolvedPrincipal["principalKind"] = "user",
  id = PERSON,
): ResolvedPrincipal {
  return {
    principalId: id,
    tenantId: TENANT,
    principalKind: kind,
    authScheme: "bearer_jwt",
    grantedScopes: [...roles],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-12T00:00:00.000Z",
  };
}

const principalRoles = (p: ResolvedPrincipal | null) => ({
  primaryRole: p?.grantedScopes[0] ?? "anonymous",
  secondaryRoles: p?.grantedScopes.slice(1) ?? [],
});

interface Harness {
  readonly faults: HandlerFault[];
  read: (p: ResolvedPrincipal | null) => Promise<HandlerOutput>;
  narrate: (
    p: ResolvedPrincipal | null,
    body?: Record<string, unknown> | null,
  ) => Promise<HandlerOutput>;
}

function harness(
  store: EntityStore,
  overrides: Partial<UnusualEntriesOptions> = {},
  manifest: Manifest = PACK,
  settings = new InMemorySettingsStore(),
): Harness {
  const faults: HandlerFault[] = [];
  const ctx = {
    store,
    permissions: manifest.permissions ?? {},
    roles: new Map(Object.entries(manifest.roles ?? {})) as ReadonlyMap<RoleName, RoleDefinition>,
    principalRoles,
    classifiedFields: buildClassifiedFieldIndex(manifest),
    clock: { now: () => new Date("2026-12-12T10:00:00.000Z") },
    settingsStore: settings,
    reportFault: (f: HandlerFault) => {
      faults.push(f);
    },
    manifest,
    options: {
      roles: new Set(["erp_admin", "hr_manager", "controller"]),
      ceiling: 1000,
      ...overrides,
    },
  };
  const request = (method: "GET" | "POST") =>
    buildIncomingRequest({
      id: "req_unusual0000001",
      receivedAt: "2026-12-12T10:00:00.000Z",
      method,
      path: "/v1/meta/unusual-entries",
      headers: {},
      host: "api.example.com",
      scheme: "https",
      bodyBytes: null,
      clientIp: "203.0.113.1",
      edgeTrust: "untrusted",
    });
  const read = buildUnusualEntriesHandler(ctx);
  const narrate = buildUnusualEntriesNarrativeHandler(ctx);
  return {
    faults,
    read: async (p) =>
      read({
        request: request("GET"),
        route: {} as never,
        principal: p,
        params: {},
        parsedBody: null,
      }),
    narrate: async (p, body = null) =>
      narrate({
        request: request("POST"),
        route: {} as never,
        principal: p,
        params: {},
        parsedBody: body,
      }),
  };
}

function reportOf(out: HandlerOutput): UnusualEntriesReport & Record<string, unknown> {
  if (out.kind !== "json" || out.status !== 200)
    throw new Error(`expected 200, got ${JSON.stringify(out)}`);
  return out.body as UnusualEntriesReport & Record<string, unknown>;
}

function errorOf(out: HandlerOutput): { status: number; error: string } {
  if (out.kind !== "json") throw new Error("expected json");
  return { status: out.status, error: String((out.body as Record<string, unknown>)["error"]) };
}

async function seedBills(store: InMemoryEntityStore): Promise<void> {
  const base = { currency: "USD", state: "approved", subtotal: "1200.00", tax_total: "0.00" };
  await store.create(TENANT, "Bill", {
    id: "b1",
    bill_number: "BILL-1",
    vendor_id: "v1",
    total: "1200.00",
    bill_date: "2026-12-01",
    ...base,
  });
  await store.create(TENANT, "Bill", {
    id: "b2",
    bill_number: "BILL-2",
    vendor_id: "v1",
    total: "1200.00",
    bill_date: "2026-12-03",
    ...base,
  });
  // A normal pair: one vendor, two different totals.
  await store.create(TENANT, "Bill", {
    id: "b3",
    bill_number: "BILL-3",
    vendor_id: "v2",
    total: "300.00",
    bill_date: "2026-12-01",
    ...base,
  });
  await store.create(TENANT, "Bill", {
    id: "b4",
    bill_number: "BILL-4",
    vendor_id: "v2",
    total: "450.00",
    bill_date: "2026-12-02",
    ...base,
  });
}

const ADMIN = principal(["erp_admin"]);

describe("GET /v1/meta/unusual-entries", () => {
  it("flags the duplicate bills and not the normal pair, for a person who can read bills", async () => {
    const store = new InMemoryEntityStore();
    await seedBills(store);
    const report = reportOf(await harness(store).read(ADMIN));
    const dup = report.findings.filter((f) => f.detector === "duplicate_bills");
    expect(dup).toHaveLength(1);
    expect(dup[0]!.records.map((r) => r.number)).toEqual(["BILL-1", "BILL-2"]);
    const status = report.detectors.find((d) => d.detector === "duplicate_bills")!;
    expect(status).toMatchObject({ status: "ran", examined: 4, findings: 1, complete: true });
    expect(report.complete).toBe(true);
    expect(report.thresholds.duplicateBillWindowDays).toBe(14);
    expect(report.notChecked.length).toBeGreaterThan(0);
  });

  it("skips, and does not run empty, a detector over an entity the person cannot list", async () => {
    const store = new InMemoryEntityStore();
    await seedBills(store);
    const report = reportOf(await harness(store).read(principal(["hr_manager"])));
    expect(report.detectors.find((d) => d.detector === "duplicate_bills")).toMatchObject({
      status: "skipped",
      reason: "entity_list_not_granted",
      entity: "Bill",
    });
    expect(
      report.detectors.find((d) => d.detector === "duplicate_bills")!.findings,
    ).toBeUndefined();
    expect(report.findings).toEqual([]);
  });

  it("skips a detector whose field the person's grants redact", async () => {
    const store = new InMemoryEntityStore();
    await seedBills(store);
    const bill = PACK.entities!.find((e) => e.name === "Bill")!;
    const manifest: Manifest = {
      ...PACK,
      entities: PACK.entities!.map((e) =>
        e.name === "Bill"
          ? {
              ...bill,
              fields: bill.fields.map((f) =>
                f.name === "total" ? { ...f, classification: "commercial_sensitive" as const } : f,
              ),
            }
          : e,
      ),
      permissions: {
        ...PACK.permissions,
        Bill: {
          ...PACK.permissions!["Bill"]!,
          fields: { total: { read: { roles: ["erp_admin" as RoleName] } } },
        },
      },
    };
    const controller = reportOf(await harness(store, {}, manifest).read(principal(["controller"])));
    expect(controller.detectors.find((d) => d.detector === "duplicate_bills")).toMatchObject({
      status: "skipped",
      reason: "field_not_readable",
      fields: ["total"],
    });
    // The control: the role holding the read grant runs it, over the same rows.
    const admin = reportOf(await harness(store, {}, manifest).read(ADMIN));
    expect(admin.findings.filter((f) => f.detector === "duplicate_bills")).toHaveLength(1);
    expect(admin.findings[0]!.facts.find((f) => f.field === "total")!.classification).toBe(
      "commercial_sensitive",
    );
  });

  it("refuses a credential that names no person, and a role it was not granted to", async () => {
    const h = harness(new InMemoryEntityStore());
    expect(errorOf(await h.read(principal(["erp_admin"], "service_account")))).toEqual({
      status: 403,
      error: "unusual_entries_needs_person",
    });
    expect(errorOf(await h.read(principal(["sales_rep"])))).toEqual({
      status: 403,
      error: "unusual_entries_role_required",
    });
    expect(errorOf(await h.read(null))).toEqual({ status: 401, error: "tenant_required" });
  });

  it("names a read that stopped at the ceiling", async () => {
    const store = new InMemoryEntityStore();
    await seedBills(store);
    const report = reportOf(await harness(store, { ceiling: 2 }).read(ADMIN));
    expect(report.complete).toBe(false);
    expect(report.bounded).toContain("Bill");
    expect(report.detectors.find((d) => d.detector === "duplicate_bills")!.complete).toBe(false);
  });

  it("reports a read that fails as that detector's, and runs the rest", async () => {
    const inner = new InMemoryEntityStore();
    await inner.create(TENANT, "JournalEntry", {
      id: "je1",
      entry_number: "JE-1",
      source: "manual",
      state: "posted",
      posted_at: "2026-12-12T10:00:00.000Z",
    });
    const store: EntityStore = {
      ...inner,
      create: inner.create.bind(inner),
      get: inner.get.bind(inner),
      update: inner.update.bind(inner),
      remove: inner.remove.bind(inner),
      listPage: async (tenantId, entity, query) => {
        if (entity === "Bill") throw new Error("bill table unreadable");
        return inner.listPage(tenantId, entity, query);
      },
    } as EntityStore;
    const h = harness(store);
    const report = reportOf(await h.read(ADMIN));
    expect(report.detectors.find((d) => d.detector === "duplicate_bills")).toMatchObject({
      status: "read_failed",
      entity: "Bill",
    });
    expect(report.detectors.find((d) => d.detector === "off_hours_manual_journal")).toMatchObject({
      status: "ran",
      findings: 1,
    });
    expect(h.faults.map((f) => f.entity)).toContain("Bill");
    expect(JSON.stringify(report)).not.toContain("bill table unreadable");
  });

  it("reads the hour in the tenant's timezone setting, and skips the detector when the zone is unresolvable", async () => {
    const store = new InMemoryEntityStore();
    await store.create(TENANT, "JournalEntry", {
      id: "je1",
      entry_number: "JE-1",
      source: "manual",
      state: "posted",
      posted_at: "2026-12-08T03:00:00.000Z",
    });
    const utc = reportOf(await harness(store).read(ADMIN));
    expect(utc.timezone).toEqual({ zone: "UTC", source: "default_utc" });
    expect(utc.findings.filter((f) => f.detector === "off_hours_manual_journal")).toHaveLength(1);

    const tokyo = new InMemorySettingsStore();
    await tokyo.put(TENANT, { defaults: { timezone: "Asia/Tokyo" } });
    const inTokyo = reportOf(await harness(store, {}, PACK, tokyo).read(ADMIN));
    expect(inTokyo.timezone).toEqual({ zone: "Asia/Tokyo", source: "setting" });
    expect(inTokyo.findings.filter((f) => f.detector === "off_hours_manual_journal")).toHaveLength(
      0,
    );

    const bad = new InMemorySettingsStore();
    await bad.put(TENANT, { defaults: { timezone: "Mars/Olympus" } });
    const unresolvable = reportOf(await harness(store, {}, PACK, bad).read(ADMIN));
    expect(
      unresolvable.detectors.find((d) => d.detector === "off_hours_manual_journal"),
    ).toMatchObject({
      status: "skipped",
      reason: "timezone_unresolvable",
    });
  });

  it("flags an overpaid bill through the settlement fold, counting only completed outbound payments", async () => {
    const store = new InMemoryEntityStore();
    await store.create(TENANT, "Bill", {
      id: "b1",
      bill_number: "BILL-1",
      vendor_id: "v1",
      total: "100.00",
      currency: "USD",
      state: "approved",
      bill_date: "2026-12-01",
    });
    await store.create(TENANT, "Payment", {
      id: "p1",
      direction: "outbound",
      bill_id: "b1",
      amount: "80.00",
      state: "completed",
    });
    await store.create(TENANT, "Payment", {
      id: "p2",
      direction: "outbound",
      bill_id: "b1",
      amount: "70.00",
      state: "completed",
    });
    // Neither of these settles the bill, so neither counts.
    await store.create(TENANT, "Payment", {
      id: "p3",
      direction: "outbound",
      bill_id: "b1",
      amount: "500.00",
      state: "draft",
    });
    await store.create(TENANT, "Payment", {
      id: "p4",
      direction: "inbound",
      bill_id: "b1",
      amount: "500.00",
      state: "completed",
    });
    const report = reportOf(await harness(store).read(ADMIN));
    const overpaid = report.findings.filter((f) => f.detector === "overpaid_bills");
    expect(overpaid).toHaveLength(1);
    expect(overpaid[0]!.summary).toContain(
      "completed payments of 150.00 USD exceed the 100.00 USD due",
    );
  });
});

describe("buildUnusualEntriesScan (ADR-0500)", () => {
  function scanCtx(store: EntityStore) {
    return {
      store,
      permissions: PACK.permissions ?? {},
      roles: new Map(Object.entries(PACK.roles ?? {})) as ReadonlyMap<RoleName, RoleDefinition>,
      principalRoles,
      classifiedFields: buildClassifiedFieldIndex(PACK),
      clock: { now: () => new Date("2026-12-12T10:00:00.000Z") },
      settingsStore: new InMemorySettingsStore(),
      reportFault: () => undefined,
      manifest: PACK,
      options: { roles: new Set(["erp_admin"]), ceiling: 1000 },
    };
  }

  it("runs the same rules as the route, reading through the roles it is given", async () => {
    const store = new InMemoryEntityStore();
    await seedBills(store);
    const scan = buildUnusualEntriesScan(scanCtx(store));
    const asAdmin = await scan({ tenantId: TENANT, roles: ["erp_admin"], requestId: "req_scan_1" });
    expect(asAdmin.findings.filter((f) => f.detector === "duplicate_bills")).toHaveLength(1);
    // The grant on the route is not consulted: authorization is the manifest's grants on the rows,
    // so a role that cannot list bills finds nothing there, exactly as the route would answer it.
    const asHr = await scan({ tenantId: TENANT, roles: ["hr_manager"], requestId: "req_scan_2" });
    expect(asHr.findings).toEqual([]);
    expect(asHr.detectors.find((d) => d.detector === "duplicate_bills")).toMatchObject({
      status: "skipped",
    });
  });

  it("refuses to run with no role at all", async () => {
    const scan = buildUnusualEntriesScan(scanCtx(new InMemoryEntityStore()));
    await expect(scan({ tenantId: TENANT, roles: [], requestId: "req_scan_3" })).rejects.toThrow(
      /at least one role/,
    );
  });
});

describe("POST /v1/meta/unusual-entries/narrative", () => {
  it("answers 503 by name with no AI provider", async () => {
    const store = new InMemoryEntityStore();
    await seedBills(store);
    expect(errorOf(await harness(store).narrate(ADMIN))).toEqual({
      status: 503,
      error: "unusual_entries_ai_unavailable",
    });
  });

  it("hands the narrator the recomputed findings and labels its text as AI-written", async () => {
    const store = new InMemoryEntityStore();
    await seedBills(store);
    const asked: Parameters<UnusualEntriesNarrator>[0][] = [];
    const narrator: UnusualEntriesNarrator = async (req) => {
      asked.push(req);
      return {
        ok: true,
        text: "Two bills from one vendor look like a duplicate.",
        providerLabel: "fake",
        model: "fake-model",
      };
    };
    const out = reportOf(await harness(store, { narrator }).narrate(ADMIN));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.principalUserId).toBe(PERSON);
    expect(asked[0]!.report.findings.map((f) => f.detector)).toEqual(["duplicate_bills"]);
    expect(out["narrative"]).toEqual({
      text: "Two bills from one vendor look like a duplicate.",
      aiWritten: true,
      provider: "fake",
      model: "fake-model",
    });
  });

  it("does not call the model when there is nothing to summarise", async () => {
    let called = false;
    const narrator: UnusualEntriesNarrator = async () => {
      called = true;
      return { ok: true, text: "x", providerLabel: "fake", model: "m" };
    };
    const out = reportOf(await harness(new InMemoryEntityStore(), { narrator }).narrate(ADMIN));
    expect(called).toBe(false);
    expect(out["narrativeSkipped"]).toBe("no_findings");
  });

  it("answers the narrator's own refusal unchanged, refuses body fields, and refuses a credential naming no person", async () => {
    const store = new InMemoryEntityStore();
    await seedBills(store);
    const narrator: UnusualEntriesNarrator = async () => ({
      ok: false,
      output: {
        kind: "json",
        status: 402,
        body: { error: "monthly_budget_exhausted", detail: "spent" },
      },
    });
    const h = harness(store, { narrator });
    expect(errorOf(await h.narrate(ADMIN))).toEqual({
      status: 402,
      error: "monthly_budget_exhausted",
    });
    expect(errorOf(await h.narrate(ADMIN, { findings: [] }))).toEqual({
      status: 400,
      error: "unusual_entries_request_invalid",
    });
    expect(errorOf(await h.narrate(principal(["erp_admin"], "service_account")))).toEqual({
      status: 403,
      error: "unusual_entries_needs_person",
    });
  });
});
