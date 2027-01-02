import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { PAYROLL_MODULES, checkIrmarkOfText } from "@crossengin/payroll";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import type { EntityWriteAuditEvent, EntityWriteAuditor } from "./entity-audit.js";
import { routeFromSpec } from "./operations.js";
import {
  PAYROLL_EFFECT_STAMPS,
  PAYROLL_LIABILITY_SETTINGS,
  bookedReceivableFrom,
  deriveReceivableOutstanding,
  endOfServiceEntryNumber,
  repaymentReceivableClearing,
  crossCurrencyRepaymentUnits,
  payrollPeriodFor,
  payrollWired,
  SINGLE_FORM_OPENING_NOT_READ_WARNING,
  type PayrollSignIn,
  type PayrollSignInDirectory,
} from "./payroll.js";
import {
  PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID,
  PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID,
  PAYROLL_PAYMENT_FILE_OPERATION_ID,
  PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID,
  PAYROLL_STALE_SIGN_IN_LINKS_OPERATION_ID,
  payrollSignInLinkStanding,
} from "./payroll-handler.js";
import { InMemorySettingsStore, type TenantSettings } from "./settings.js";
import { InMemoryEntityStore, type EntityRecord } from "./store.js";

// Payroll (ADR-0606): calculation through @crossengin/payroll's modules, four-eyes approval, posting
// to the general ledger, payment, and the salary transfer file — all through the real handlers.

const TENANT = "00000000-0000-4000-8000-000000000001";
const NOW = "2026-12-24T09:00:00.000Z";
const OFFICER_A = "00000000-0000-4000-8000-0000000000a1";
const OFFICER_B = "00000000-0000-4000-8000-0000000000b2";
const EMPLOYEE_USER = "00000000-0000-4000-8000-0000000000e3";

const CODES: Record<string, [string, "asset" | "liability" | "expense"]> = {
  cashAccountCode: ["1000", "asset"],
  payrollNetPayAccountCode: ["2400", "liability"],
  payrollIncomeTaxAccountCode: ["2410", "liability"],
  payrollSocialInsuranceEmployeeAccountCode: ["2420", "liability"],
  payrollSocialInsuranceEmployerAccountCode: ["2421", "liability"],
  payrollPensionEmployeeAccountCode: ["2430", "liability"],
  payrollPensionEmployerAccountCode: ["2431", "liability"],
  payrollStudentLoanAccountCode: ["2440", "liability"],
  payrollOtherStatutoryAccountCode: ["2450", "liability"],
  payrollOtherDeductionsAccountCode: ["2460", "liability"],
  payrollEndOfServiceAccountCode: ["2470", "liability"],
  payrollSalaryExpenseAccountCode: ["6300", "expense"],
  payrollEmployerCostAccountCode: ["6310", "expense"],
  payrollEndOfServiceExpenseAccountCode: ["6320", "expense"],
  payrollEmployeeReceivableAccountCode: ["1150", "asset"],
  fxGainLossAccountCode: ["7100", "expense"],
};

/** The sign-ins the harness's directory knows (ADR-0617): id → email and standing in TENANT. */
const SIGN_INS: Record<string, PayrollSignIn> = {
  [EMPLOYEE_USER]: { email: "E1@Example.test", membership: "active" },
  [OFFICER_B]: { email: "officer.b@example.test", membership: "active" },
  "00000000-0000-4000-8000-0000000000e4": { email: "e4@example.test", membership: "inactive" },
  "00000000-0000-4000-8000-0000000000e5": { email: "e1@example.test", membership: "active" },
};

const SA_EMPLOYER = {
  destinationBankId: "RJHI",
  establishmentBankId: "1234567",
  establishmentIban: "SA0380000000608010167519",
  fileReference: "PAYDEC26",
  molEstablishmentId: "1-123456",
};

function principal(role: string, id: string): ResolvedPrincipal {
  return {
    principalId: id,
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [role],
    abacAttributes: {},
    mfaProofAgeSeconds: null,
    resolvedAt: NOW,
  };
}

type Opts = {
  params?: Record<string, string>;
  body?: Record<string, unknown>;
  role?: string;
  as?: string;
  query?: Record<string, string | readonly string[]>;
};

async function harness(
  functional: "GBP" | "SAR" | "AED" | "USD",
  options: {
    signIns?: PayrollSignInDirectory | null;
    store?: InMemoryEntityStore;
    entityAudit?: EntityWriteAuditor;
  } = {},
) {
  const store = options.store ?? new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  const finance = Object.fromEntries(Object.entries(CODES).map(([k, [code]]) => [k, code]));
  await settingsStore.put(TENANT, {
    defaults: { currency: functional },
    finance,
    payroll: { employerFacts: { SA: SA_EMPLOYER } },
  } as TenantSettings);
  const server = compileOperateServer(buildErpCorePack(), {
    store,
    clock: { now: () => new Date(NOW) },
    settingsStore,
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
    ...(options.entityAudit !== undefined ? { entityAudit: options.entityAudit } : {}),
    ...(options.signIns === null
      ? {}
      : {
          payrollSignIns:
            options.signIns ??
            (async (tenantId: string, userId: string) =>
              tenantId === TENANT ? (SIGN_INS[userId] ?? null) : null),
        }),
  });
  for (const [code, type] of Object.values(CODES)) {
    await store.create(TENANT, "LedgerAccount", {
      account_code: code,
      name: `Account ${code}`,
      account_type: type,
      status: "active",
      is_postable: true,
    });
  }
  const call = async (opId: string, opts: Opts = {}): Promise<HandlerOutput> => {
    const spec = server.routeSpecs.find((s) => s.operationId === opId);
    const route =
      spec !== undefined
        ? routeFromSpec(spec)
        : server.routes.list().find((r) => r.operationId === opId);
    if (route === undefined) throw new Error(`no route ${opId}`);
    const handler = server.handlers.resolve(opId);
    if (handler === undefined || handler === null) throw new Error(`no handler for ${opId}`);
    return handler({
      request: buildIncomingRequest({
        id: "req_pay000000001",
        receivedAt: NOW,
        method: route.method,
        path: "/v1/x",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
        ...(opts.query !== undefined ? { query: opts.query } : {}),
      }),
      route,
      principal: principal(opts.role ?? "payroll_officer", opts.as ?? OFFICER_A),
      params: opts.params ?? {},
      parsedBody: opts.body ?? null,
    });
  };
  const ok = async (opId: string, opts?: Opts): Promise<EntityRecord> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status >= 300) {
      throw new Error(
        `${opId} → ${out.kind === "json" ? `${out.status} ${JSON.stringify(out.body)}` : out.kind}`,
      );
    }
    return out.body as EntityRecord;
  };
  const refused = async (
    opId: string,
    opts?: Opts,
  ): Promise<{ status: number; error: string; body: Record<string, unknown> }> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status < 400)
      throw new Error(`${opId} was not refused: ${JSON.stringify(out)}`);
    const body = out.body as Record<string, unknown>;
    return { status: out.status, error: String(body["error"]), body };
  };
  const employee = async (n: number): Promise<string> =>
    String(
      (
        await store.create(TENANT, "Employee", {
          employee_number: `E${n.toString()}`,
          given_name: `Given${n.toString()}`,
          family_name: `Family${n.toString()}`,
          work_email: `e${n.toString()}@example.test`,
          hire_date: "2024-01-15",
          employment_type: "full_time",
          status: "active",
          currency: functional,
        })
      )["id"],
    );
  const component = async (
    code: string,
    kind: "earning" | "deduction",
    flags: Record<string, boolean>,
  ): Promise<string> =>
    String(
      (await ok("payComponent.create", { body: { code, label: code, kind, ...flags } }))["id"],
    );
  /** Net debit − credit per entry, in thousandths; zero when balanced. */
  const entryImbalance = async (entryId: string): Promise<number> => {
    let net = 0;
    for (const l of await store.list(TENANT, "JournalLine")) {
      if (l["journal_entry_id"] !== entryId) continue;
      net += Math.round(Number(l["debit"]) * 1000) - Math.round(Number(l["credit"]) * 1000);
    }
    return net;
  };
  const lines = async (entryId: string) =>
    (await store.list(TENANT, "JournalLine")).filter((l) => l["journal_entry_id"] === entryId);
  const get = async (entity: string, id: string) => (await store.get(TENANT, entity, id))!;
  const list = (entity: string) => store.list(TENANT, entity);
  const unsetSetting = async (key: string): Promise<void> => {
    const current = await settingsStore.get(TENANT);
    const nextFinance = { ...(current.finance ?? {}) } as Record<string, unknown>;
    delete nextFinance[key];
    await settingsStore.put(TENANT, { ...current, finance: nextFinance } as TenantSettings);
  };
  return {
    call,
    ok,
    refused,
    employee,
    component,
    entryImbalance,
    lines,
    get,
    list,
    store,
    unsetSetting,
    settingsStore,
  };
}

const GB_FACTS = { taxCode: "1257L", niCategory: "A" };
const GB_RTI = {
  nino: "AB123456C",
  gender: "F",
  hoursWorked: "C",
  address: { lines: ["1 High Street", "Leeds"], postcode: "LS1 1AA" },
};
const GB_EMPLOYER = {
  bacs: {
    serviceUserNumber: "123456",
    originatingSortCode: "200000",
    originatingAccountNumber: "55779911",
    originatingAccountName: "Example Ltd",
  },
  rti: { payeReference: "123/AB456", accountsOfficeReference: "123PA00045678" },
};

describe("payroll is wired on ERP Core", () => {
  it("serves the seven entities and stamps what the server computes", () => {
    expect(payrollWired(buildErpCorePack())).toBe(true);
    const stamped = PAYROLL_EFFECT_STAMPS.map((s) => `${s.entity}.${s.field}`);
    expect(stamped).toContain("PayrollRun.calculated_by");
    expect(stamped).toContain("PayrollRun.journal_entry_id");
    expect(stamped).toContain("GratuitySettlement.amount");
  });

  it("names a liability setting for every liability a payslip line can carry", () => {
    expect(Object.keys(PAYROLL_LIABILITY_SETTINGS).sort()).toEqual(
      [
        "end_of_service",
        "income_tax",
        "other_deduction",
        "other_statutory",
        "pension_employee",
        "pension_employer",
        "social_insurance_employee",
        "social_insurance_employer",
        "student_loan",
      ].sort(),
    );
  });

  it("numbers a GB tax month from the pay date and a Gulf month from the period", () => {
    expect(payrollPeriodFor("GB", "monthly", "2026-04-06", "2026-04-25")).toEqual({
      taxYear: "2026-27",
      periodNumber: 1,
    });
    expect(payrollPeriodFor("GB", "monthly", "2027-01-06", "2027-01-25")).toEqual({
      taxYear: "2026-27",
      periodNumber: 10,
    });
    expect(payrollPeriodFor("GB", "monthly", "2026-04-06", "2026-05-05")).toEqual({
      taxYear: "2026-27",
      periodNumber: 1,
    });
    expect(payrollPeriodFor("SA", "monthly", "2026-12-01", "2026-12-28")).toEqual({
      taxYear: "2026",
      periodNumber: 12,
    });
  });
});

describe("a payroll profile's facts are the jurisdiction module's to judge", () => {
  it("refuses facts the module rejects, naming the field and never its value", async () => {
    const h = await harness("GBP");
    const emp = await h.employee(1);
    const bad = await h.refused("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: { taxCode: "!!", niCategory: "Z" },
      },
    });
    expect(bad).toMatchObject({ status: 422, error: "payroll_facts_invalid" });
    expect(JSON.stringify(bad.body)).not.toContain("!!");
    const good = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: GB_FACTS,
      },
    });
    expect(good["jurisdiction"]).toBe("GB");
  });

  it("refuses a component in another currency than the profile's country pays in", async () => {
    const h = await harness("GBP");
    const emp = await h.employee(1);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: GB_FACTS,
      },
    });
    const basic = await h.component("basic", "earning", {
      taxable: true,
      insurable: true,
      pensionable: true,
      basic: true,
    });
    const wrong = await h.refused("employeePayComponent.create", {
      body: {
        profile_id: profile["id"],
        component_id: basic,
        amount: "1000.000",
        currency: "SAR",
        effective_from: "2026-01-01",
      },
    });
    expect(wrong.error).toBe("payroll_currency_mismatch");
  });
});

describe("a GB run: calculate, approve by a second person, post, pay", () => {
  async function gbRun(
    h: Awaited<ReturnType<typeof harness>>,
    extraDeduction = false,
    files?: { readonly period: readonly [string, string, string] },
  ) {
    const emp = await h.employee(1);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        // Month 10 with no earlier payslip: taxed on the month 1 basis, as a new starter's code is.
        jurisdiction_facts:
          files === undefined ? GB_FACTS : { ...GB_FACTS, taxCode: "1257L M1", rti: GB_RTI },
        user_id: EMPLOYEE_USER,
        ...(files === undefined
          ? {}
          : {
              birth_date: "1985-06-15",
              bank_facts: { sortCode: "404784", accountNumber: "70872490" },
            }),
      },
    });
    const basic = await h.component("basic", "earning", {
      taxable: true,
      insurable: true,
      pensionable: true,
      basic: true,
    });
    await h.ok("employeePayComponent.create", {
      body: {
        profile_id: profile["id"],
        component_id: basic,
        amount: "3000.000",
        currency: "GBP",
        effective_from: "2026-01-01",
      },
    });
    if (extraDeduction) {
      const loan = await h.component("staff_loan", "deduction", {});
      await h.ok("employeePayComponent.create", {
        body: {
          profile_id: profile["id"],
          component_id: loan,
          amount: "9000.000",
          currency: "GBP",
          effective_from: "2026-01-01",
        },
      });
    }
    const run = await h.ok("payrollRun.create", {
      body: {
        jurisdiction: "GB",
        pay_frequency: "monthly",
        period_start: files?.period[0] ?? "2026-04-06",
        period_end: files?.period[1] ?? "2026-05-05",
        pay_date: files?.period[2] ?? "2026-04-25",
      },
    });
    return { runId: String(run["id"]), profileId: String(profile["id"]), employeeId: emp };
  }

  it("calculates 1257L category A, refuses self-approval, and posts a balanced entry", async () => {
    const h = await harness("GBP");
    const { runId } = await gbRun(h);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    const run = await h.get("PayrollRun", runId);
    expect(run).toMatchObject({
      status: "calculated",
      payslip_count: 1,
      refused_count: 0,
      calculated_by: OFFICER_A,
      currency: "GBP",
      tax_year: "2026-27",
      period_number: 1,
    });
    const [slip] = await h.list("Payslip");
    expect(slip).toMatchObject({
      status: "calculated",
      gross: "3000.000",
      rule_set_id: "GB-2026-27",
    });
    const slipLines = (await h.list("PayslipLine")).filter((l) => l["payslip_id"] === slip!["id"]);
    // 1257L month 1 on £3,000: £3,000 − £1,048.25 free pay = £1,951.75, taken down to £1,951 at 20% = £390.20.
    expect(slipLines.find((l) => l["liability"] === "income_tax")?.["amount"]).toBe("390.200");

    // The person who calculated may not approve.
    const self = await h.refused("payrollRun.approve", { params: { id: runId } });
    expect(self).toMatchObject({ status: 422, error: "payroll_four_eyes" });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    expect((await h.get("PayrollRun", runId))["approved_by"]).toBe(OFFICER_B);

    await h.ok("payrollRun.post", { params: { id: runId }, as: OFFICER_B });
    const posted = await h.get("PayrollRun", runId);
    const entryId = String(posted["journal_entry_id"]);
    expect(await h.entryImbalance(entryId)).toBe(0);
    const entry = await h.get("JournalEntry", entryId);
    expect(entry).toMatchObject({
      state: "posted",
      source: "payroll",
      entry_number: expect.stringMatching(/^PAY-/),
    });
    const salary = (await h.lines(entryId))
      .filter((l) => Number(l["debit"]) > 0)
      .map((l) => Number(l["debit"]));
    expect(salary).toContain(3000);
    expect((await h.list("Payslip"))[0]!["status"]).toBe("posted");

    await h.ok("payrollRun.pay", { params: { id: runId }, as: OFFICER_B });
    const paid = await h.get("PayrollRun", runId);
    expect(paid["status"]).toBe("paid");
    expect(await h.entryImbalance(String(paid["payment_entry_id"]))).toBe(0);
    expect((await h.list("Payslip"))[0]!["status"]).toBe("paid");
  });

  it("downloads a Bacs Standard 18 file and an RTI FPS document for an approved run", async () => {
    const h = await harness("GBP");
    // Tax month 10, paid on a Friday in the future, so the Bacs processing day has not passed.
    const { runId, employeeId } = await gbRun(h, false, {
      period: ["2027-01-06", "2027-02-05", "2027-01-29"],
    });
    await h.store.update(TENANT, "Employee", employeeId, {
      given_name: "Jane",
      family_name: "O'Neill",
    });
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });

    // No employer facts for GB yet: refused by name before any file is built.
    const unset = await h.refused(PAYROLL_PAYMENT_FILE_OPERATION_ID, { params: { id: runId } });
    expect(unset).toMatchObject({ status: 422, error: "payroll_employer_facts_unset" });

    const current = await h.settingsStore.get(TENANT);
    await h.settingsStore.put(TENANT, {
      ...current,
      payroll: { employerFacts: { ...current.payroll?.employerFacts, GB: GB_EMPLOYER } },
    } as TenantSettings);

    const bacs = await h.call(PAYROLL_PAYMENT_FILE_OPERATION_ID, { params: { id: runId } });
    expect(bacs.kind).toBe("bytes");
    if (bacs.kind !== "bytes") return;
    expect(bacs.headers?.["x-crossengin-payroll-format"]).toBe("bacs_standard18");
    const lines = new TextDecoder()
      .decode(bacs.bodyBytes)
      .split("\r\n")
      .filter((l) => l !== "");
    expect(lines.map((l) => l.slice(0, 4))).toEqual([
      "VOL1",
      "HDR1",
      "HDR2",
      "UHL1",
      expect.any(String),
      expect.any(String),
      "EOF1",
      "EOF2",
      "UTL1",
    ]);
    const credit = lines[4]!;
    expect(credit).toHaveLength(100);
    expect(credit.slice(0, 14)).toBe("40478470872490");
    expect(credit.slice(15, 17)).toBe("99");
    expect(credit.slice(82, 100).trimEnd()).toBe("JANE O NEILL"); // the Bacs character set has no apostrophe;
    expect(lines[5]!.slice(15, 17)).toBe("17");

    const fps = await h.call(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "rti_fps" },
    });
    expect(fps.kind).toBe("bytes");
    if (fps.kind !== "bytes") return;
    expect(fps.headers?.["content-type"]).toBe("application/xml");
    expect(fps.headers?.["x-crossengin-payroll-format"]).toBe("rti_fps");
    const xml = new TextDecoder().decode(fps.bodyBytes);
    expect(xml).toContain("<NINO>AB123456C</NINO>");
    expect(xml).toContain("<MonthNo>10</MonthNo>");
    expect(xml).toContain("<TaxablePay>3000.00</TaxablePay>");
    expect(xml).toContain('<TaxCode BasisNonCumulative="yes">1257L</TaxCode>');
    expect(xml).not.toContain("IRmark");
    expect(xml).toContain("<Sur>O&apos;Neill</Sur>");

    // ADR-0653: the same FPS in its GovTalk envelope with its IRmark, once the GovTalk facts are set.
    const noGovTalk = await h.refused(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "rti_fps_govtalk" },
    });
    expect(noGovTalk).toMatchObject({ status: 422, error: "payroll_payment_facts_invalid" });
    expect(String(noGovTalk.body["detail"])).toContain("payroll.employerFacts.GB.govTalk");
    const withGb = await h.settingsStore.get(TENANT);
    await h.settingsStore.put(TENANT, {
      ...withGb,
      payroll: {
        employerFacts: {
          ...withGb.payroll?.employerFacts,
          GB: {
            ...GB_EMPLOYER,
            govTalk: {
              vendorId: "1234",
              productName: "CrossEngin",
              productVersion: "0.4.0",
              gatewayTest: true,
            },
          },
        },
      },
    } as TenantSettings);
    // The Bacs file still builds with the GovTalk facts beside it.
    expect((await h.call(PAYROLL_PAYMENT_FILE_OPERATION_ID, { params: { id: runId } })).kind).toBe(
      "bytes",
    );
    const env = await h.call(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "rti_fps_govtalk" },
    });
    expect(env.kind).toBe("bytes");
    if (env.kind !== "bytes") return;
    expect(env.headers?.["x-crossengin-payroll-format"]).toBe("rti_fps_govtalk");
    const envXml = new TextDecoder().decode(env.bodyBytes);
    expect(envXml).toContain("<Class>HMRC-PAYE-RTI-FPS</Class>");
    expect(envXml).toContain("<GatewayTest>1</GatewayTest>");
    expect(envXml).not.toContain("SenderDetails");
    const { computed, stated } = checkIrmarkOfText(envXml);
    expect(env.headers?.["x-crossengin-irmark"]).toBe(computed.base32);
    expect(stated).toBe(computed.base64);

    const unknown = await h.refused(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "eps" },
    });
    expect(unknown).toMatchObject({ status: 400, error: "payroll_file_format_unknown" });
    expect(unknown.body["formats"]).toEqual(["rti_fps", "rti_fps_govtalk"]);
    const twice = await h.refused(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: ["rti_fps", "rti_fps"] },
    });
    expect(twice).toMatchObject({ status: 400, error: "invalid_request" });
  });

  it("refuses an FPS when the employee's RTI facts are missing, naming the field and never a value", async () => {
    const h = await harness("GBP");
    const { runId } = await gbRun(h);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    const current = await h.settingsStore.get(TENANT);
    await h.settingsStore.put(TENANT, {
      ...current,
      payroll: { employerFacts: { ...current.payroll?.employerFacts, GB: GB_EMPLOYER } },
    } as TenantSettings);
    const out = await h.refused(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "rti_fps" },
    });
    expect(out).toMatchObject({ status: 422, error: "payroll_facts_invalid" });
    expect(String(out.body["detail"])).toContain("rti.gender");
  });

  it("stores a module refusal on the payslip and refuses to approve the run while it stands", async () => {
    const h = await harness("GBP");
    const { runId } = await gbRun(h, true);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    const [slip] = await h.list("Payslip");
    expect(slip).toMatchObject({ status: "refused", refusal_code: "negative_net_pay" });
    expect((await h.get("PayrollRun", runId))["refused_count"]).toBe(1);
    const blocked = await h.refused("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    expect(blocked.error).toBe("payroll_run_has_refused_payslips");
  });

  it("keeps payslips read-only and one open run per period", async () => {
    const h = await harness("GBP");
    const { runId } = await gbRun(h);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    const [slip] = await h.list("Payslip");
    const write = await h.call("payslip.update", {
      params: { id: String(slip!["id"]) },
      body: { gross: "1.000" },
    });
    expect(write.kind === "json" && write.status).toBeGreaterThanOrEqual(400);
    const second = await h.refused("payrollRun.create", {
      body: {
        jurisdiction: "GB",
        pay_frequency: "monthly",
        period_start: "2026-04-10",
        period_end: "2026-05-05",
        pay_date: "2026-04-28",
      },
    });
    expect(second).toMatchObject({ status: 409, error: "payroll_run_exists" });
  });

  it("lets the employee read their own posted payslip and nobody else without the grant", async () => {
    const h = await harness("GBP");
    const { runId } = await gbRun(h);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    const slipId = String((await h.list("Payslip"))[0]!["id"]);
    // Not yet posted: the employee sees nothing.
    expect(
      (
        await h.refused(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, {
          params: { id: slipId },
          role: "erp_viewer",
          as: EMPLOYEE_USER,
        })
      ).status,
    ).toBe(404);
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    await h.ok("payrollRun.post", { params: { id: runId }, as: OFFICER_B });
    const own = await h.ok(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, {
      params: { id: slipId },
      role: "erp_viewer",
      as: EMPLOYEE_USER,
    });
    expect(own["viewer"]).toBe("employee");
    const stranger = await h.refused(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, {
      params: { id: slipId },
      role: "erp_viewer",
      as: OFFICER_B,
    });
    expect(stranger.status).toBe(404);
  });

  it("ADR-0635: withholds an own payslip once the sign-in's email is no longer the employee's", async () => {
    const directory: Record<string, PayrollSignIn> = {
      [EMPLOYEE_USER]: { email: "e1@example.test", membership: "active" },
      [OFFICER_B]: { email: "officer.b@example.test", membership: "active" },
    };
    let failing = false;
    const h = await harness("GBP", {
      signIns: async (tenantId, userId) => {
        if (failing) throw new Error("directory down");
        return tenantId === TENANT ? (directory[userId] ?? null) : null;
      },
    });
    const { runId } = await gbRun(h);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    await h.ok("payrollRun.post", { params: { id: runId }, as: OFFICER_B });
    const slipId = String((await h.list("Payslip"))[0]!["id"]);
    const asEmployee = { params: { id: slipId }, role: "erp_viewer", as: EMPLOYEE_USER };
    expect((await h.ok(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, asEmployee))["viewer"]).toBe(
      "employee",
    );
    // An identity provider renames the sign-in to somebody else's address.
    directory[EMPLOYEE_USER] = { email: "someone.else@example.test", membership: "active" };
    const stale = await h.refused(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, asEmployee);
    expect(stale).toMatchObject({ status: 403, error: "payroll_user_link_stale" });
    expect(JSON.stringify(stale.body)).not.toContain("someone.else");
    // Payroll staff still read it, unaffected.
    const staff = await h.ok(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, {
      params: { id: slipId },
      as: OFFICER_B,
    });
    expect(staff["viewer"]).toBe("payroll_staff");
    // A membership that is not active is refused the same way.
    directory[EMPLOYEE_USER] = { email: "e1@example.test", membership: "inactive" };
    expect((await h.refused(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, asEmployee)).error).toBe(
      "payroll_user_link_stale",
    );
    // A directory that cannot be read is a 503, never the payslip.
    directory[EMPLOYEE_USER] = { email: "e1@example.test", membership: "active" };
    failing = true;
    expect(await h.refused(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, asEmployee)).toMatchObject({
      status: 503,
      error: "payroll_user_unverifiable",
    });
    failing = false;
    // Put right (the sign-in's email back to the employee's), it is shown again.
    expect((await h.ok(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, asEmployee))["viewer"]).toBe(
      "employee",
    );
  });

  it("reverses a posted run with a mirrored entry", async () => {
    const h = await harness("GBP");
    const { runId } = await gbRun(h);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    await h.ok("payrollRun.post", { params: { id: runId }, as: OFFICER_B });
    await h.ok("payrollRun.reverse", { params: { id: runId }, as: OFFICER_B });
    const run = await h.get("PayrollRun", runId);
    expect(run["status"]).toBe("reversed");
    const original = await h.lines(String(run["journal_entry_id"]));
    const mirror = await h.lines(String(run["reversal_entry_id"]));
    expect(mirror).toHaveLength(original.length);
    expect(await h.entryImbalance(String(run["reversal_entry_id"]))).toBe(0);
    expect((await h.get("JournalEntry", String(run["journal_entry_id"])))["state"]).toBe(
      "reversed",
    );
  });

  it("ADR-0625: stores the filing facts and each line's treatment, and the FPS reads the snapshot", async () => {
    const h = await harness("GBP");
    const { runId, profileId, employeeId } = await gbRun(h, false, {
      period: ["2027-01-06", "2027-02-05", "2027-01-29"],
    });
    await h.store.update(TENANT, "Employee", employeeId, {
      given_name: "Jane",
      family_name: "Doe",
    });
    const loan = await h.component("staff_loan", "deduction", {});
    await h.ok("employeePayComponent.create", {
      body: {
        profile_id: profileId,
        component_id: loan,
        amount: "90.000",
        currency: "GBP",
        effective_from: "2026-01-01",
      },
    });
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    const [slip] = await h.list("Payslip");
    expect(slip!["filing_facts"]).toMatchObject({
      v: 1,
      taxCode: "1257L M1",
      niCategory: "A",
      starter: false,
      rehire: false,
      niLetters: { known: true, inPeriod: [{ letter: "A" }] },
    });
    const lines = (await h.list("PayslipLine")).filter((l) => l["payslip_id"] === slip!["id"]);
    expect(lines.find((l) => l["code"] === "basic")).toMatchObject({
      taxable: true,
      insurable: true,
    });
    // An entered deduction flagged neither: taken from net pay, outside tax and NI.
    expect(lines.find((l) => l["code"] === "staff_loan")).toMatchObject({
      taxable: false,
      insurable: false,
    });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    const current = await h.settingsStore.get(TENANT);
    await h.settingsStore.put(TENANT, {
      ...current,
      payroll: { employerFacts: { ...current.payroll?.employerFacts, GB: GB_EMPLOYER } },
    } as TenantSettings);

    // The profile changes after the calculation; the FPS still files what was calculated.
    const profile = await h.get("PayrollProfile", profileId);
    await h.store.update(TENANT, "PayrollProfile", profileId, {
      jurisdiction_facts: {
        ...(profile["jurisdiction_facts"] as Record<string, unknown>),
        taxCode: "BR",
      },
    });
    const fps = await h.call(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "rti_fps" },
    });
    expect(fps.kind).toBe("bytes");
    if (fps.kind !== "bytes") return;
    const xml = new TextDecoder().decode(fps.bodyBytes);
    expect(xml).toContain('<TaxCode BasisNonCumulative="yes">1257L</TaxCode>');
    expect(xml).not.toContain(">BR<");
    expect(xml).toContain("<DednsFromNetPay>90.00</DednsFromNetPay>");

    // A payslip calculated before the snapshot existed is refused by name.
    await h.store.update(TENANT, "Payslip", String(slip!["id"]), { filing_facts: null });
    const legacy = await h.refused(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "rti_fps" },
    });
    expect(legacy).toMatchObject({ status: 422, error: "payroll_filing_facts_missing" });
  });

  it("ADR-0625: a re-hire in the same tax year starts a new employment's figures and needs a new payroll ID", async () => {
    const h = await harness("GBP");
    const { runId, profileId } = await gbRun(h);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    await h.ok("payrollRun.post", { params: { id: runId }, as: OFFICER_B });

    // Re-hired in July: the hire date moves past the posted April payslip.
    const profile = await h.get("PayrollProfile", profileId);
    await h.store.update(TENANT, "PayrollProfile", profileId, { hire_date: "2026-07-01" });
    const first = String(
      (
        await h.ok("payrollRun.create", {
          body: {
            jurisdiction: "GB",
            pay_frequency: "monthly",
            period_start: "2026-07-06",
            period_end: "2026-08-05",
            pay_date: "2026-07-25",
          },
        })
      )["id"],
    );
    await h.ok("payrollRun.calculate", { params: { id: first } });
    const refusedSlip = (await h.list("Payslip")).find((p) => p["run_id"] === first);
    expect(refusedSlip!["status"]).toBe("refused");
    expect(String(refusedSlip!["refusal_detail"] ?? refusedSlip!["detail"] ?? "")).toContain(
      "payrollId",
    );

    await h.store.update(TENANT, "PayrollProfile", profileId, {
      jurisdiction_facts: {
        ...(profile["jurisdiction_facts"] as Record<string, unknown>),
        payrollId: "EMP-1-B",
      },
    });
    // Calculating again replaces the refused payslip.
    await h.ok("payrollRun.calculate", { params: { id: first } });
    const slip = (await h.list("Payslip")).find((p) => p["run_id"] === first);
    expect(slip!["status"]).toBe("calculated");
    expect(slip!["filing_facts"]).toMatchObject({
      payrollId: "EMP-1-B",
      starter: true,
      rehire: true,
    });
    const figures = (slip!["year_to_date"] as { figures: Record<string, number> }).figures;
    // This employment's pay restarts; the earlier employment's is carried as previous pay.
    expect(figures["taxable_pay"]).toBe(300000);
    expect(figures["previous_employment_taxable_pay"]).toBe(300000);
  });

  async function nextRun(
    h: Awaited<ReturnType<typeof harness>>,
    period: readonly [string, string, string],
  ): Promise<string> {
    const run = await h.ok("payrollRun.create", {
      body: {
        jurisdiction: "GB",
        pay_frequency: "monthly",
        period_start: period[0],
        period_end: period[1],
        pay_date: period[2],
      },
    });
    return String(run["id"]);
  }

  it("ADR-0634: a payroll ID changed within the employment is frozen as the change, once", async () => {
    const h = await harness("GBP");
    const { runId, profileId } = await gbRun(h);
    const profile = await h.get("PayrollProfile", profileId);
    const facts = profile["jurisdiction_facts"] as Record<string, unknown>;
    await h.store.update(TENANT, "PayrollProfile", profileId, {
      jurisdiction_facts: { ...facts, payrollId: "EMP-1" },
    });
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    await h.ok("payrollRun.post", { params: { id: runId }, as: OFFICER_B });

    await h.store.update(TENANT, "PayrollProfile", profileId, {
      jurisdiction_facts: { ...facts, payrollId: "EMP-1-NEW" },
    });
    const may = await nextRun(h, ["2026-05-06", "2026-06-05", "2026-05-25"]);
    await h.ok("payrollRun.calculate", { params: { id: may } });
    const slip = (await h.list("Payslip")).find((p) => p["run_id"] === may);
    expect(slip!["status"]).toBe("calculated");
    expect(slip!["filing_facts"]).toMatchObject({
      payrollId: "EMP-1-NEW",
      payrollIdChangedFrom: "EMP-1",
      starter: false,
      rehire: false,
    });
    // Not a new employment: the figures run on.
    const figures = (slip!["year_to_date"] as { figures: Record<string, number> }).figures;
    expect(figures["employment_payments"]).toBe(2);
    await h.ok("payrollRun.approve", { params: { id: may }, as: OFFICER_B });
    await h.ok("payrollRun.post", { params: { id: may }, as: OFFICER_B });

    const june = await nextRun(h, ["2026-06-06", "2026-07-05", "2026-06-25"]);
    await h.ok("payrollRun.calculate", { params: { id: june } });
    const next = (await h.list("Payslip")).find((p) => p["run_id"] === june);
    expect(next!["filing_facts"]).toMatchObject({
      payrollId: "EMP-1-NEW",
      payrollIdChangedFrom: null,
    });

    // Removing the payroll ID the employment was reported under is refused by name.
    await h.store.update(TENANT, "PayrollProfile", profileId, { jurisdiction_facts: facts });
    await h.ok("payrollRun.calculate", { params: { id: june } });
    const removed = (await h.list("Payslip")).find((p) => p["run_id"] === june);
    expect(removed!["status"]).toBe("refused");
    expect(String(removed!["refusal_detail"])).toContain("cannot be removed");
  });

  it("ADR-0634: opening figures per employment open a re-hire and name the earlier employment", async () => {
    const h = await harness("GBP");
    const emp = await h.employee(1);
    const earlierFigures = {
      gross_pay: 900000,
      taxable_pay: 900000,
      tax_paid: 54000,
      employment_payments: 3,
    };
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2026-09-01",
        jurisdiction_facts: { ...GB_FACTS, payrollId: "OLD-1" },
        user_id: EMPLOYEE_USER,
        // The first employment ran on the previous software and ended before this one began.
        opening_year_to_date: {
          taxYear: "2026-27",
          employments: [{ hireDate: "2026-04-06", payrollId: "OLD-1", figures: earlierFigures }],
        },
      },
    });
    const profileId = String(profile["id"]);
    const basic = await h.component("basic", "earning", {
      taxable: true,
      insurable: true,
      pensionable: true,
      basic: true,
    });
    await h.ok("employeePayComponent.create", {
      body: {
        profile_id: profileId,
        component_id: basic,
        amount: "3000.000",
        currency: "GBP",
        effective_from: "2026-01-01",
      },
    });
    const run = await nextRun(h, ["2026-09-06", "2026-10-05", "2026-09-25"]);
    await h.ok("payrollRun.calculate", { params: { id: run } });
    // The earlier employment's payroll ID came from its opening entry: reusing it is refused.
    const reused = (await h.list("Payslip")).find((p) => p["run_id"] === run);
    expect(reused!["status"]).toBe("refused");
    expect(String(reused!["refusal_detail"])).toContain("new payroll ID");

    await h.store.update(TENANT, "PayrollProfile", profileId, {
      jurisdiction_facts: { ...GB_FACTS, payrollId: "NEW-2" },
    });
    await h.ok("payrollRun.calculate", { params: { id: run } });
    const slip = (await h.list("Payslip")).find((p) => p["run_id"] === run);
    expect(slip!["status"]).toBe("calculated");
    expect(slip!["filing_facts"]).toMatchObject({
      payrollId: "NEW-2",
      starter: true,
      rehire: true,
      payrollIdChangedFrom: null,
    });
    const figures = (slip!["year_to_date"] as { figures: Record<string, number> }).figures;
    // The second employment starts at nought, with the first carried as previous employment.
    expect(figures["taxable_pay"]).toBe(300000);
    expect(figures["previous_employment_taxable_pay"]).toBe(900000);
    expect(figures["previous_employment_tax_paid"]).toBe(54000);
    expect(figures["employment_payments"]).toBe(1);
  });

  it("ADR-0634: an employment's own opening entry opens it, and its old payroll ID is reported as changed", async () => {
    const h = await harness("GBP");
    const emp = await h.employee(1);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: { ...GB_FACTS, payrollId: "NEW-7" },
        user_id: EMPLOYEE_USER,
        // Moving from other software in month 6: that software reported this employment as OLD-7.
        opening_year_to_date: {
          taxYear: "2026-27",
          employments: [
            {
              hireDate: "2024-01-15",
              payrollId: "OLD-7",
              figures: {
                gross_pay: 1500000,
                taxable_pay: 1500000,
                tax_paid: 174600,
                employment_payments: 5,
              },
            },
          ],
        },
      },
    });
    const profileId = String(profile["id"]);
    const basic = await h.component("basic", "earning", {
      taxable: true,
      insurable: true,
      pensionable: true,
      basic: true,
    });
    await h.ok("employeePayComponent.create", {
      body: {
        profile_id: profileId,
        component_id: basic,
        amount: "3000.000",
        currency: "GBP",
        effective_from: "2026-01-01",
      },
    });
    const run = await nextRun(h, ["2026-09-06", "2026-10-05", "2026-09-25"]);
    await h.ok("payrollRun.calculate", { params: { id: run } });
    const slip = (await h.list("Payslip")).find((p) => p["run_id"] === run);
    expect(slip!["status"]).toBe("calculated");
    expect(slip!["filing_facts"]).toMatchObject({
      payrollId: "NEW-7",
      payrollIdChangedFrom: "OLD-7",
      starter: false,
      rehire: false,
    });
    const figures = (slip!["year_to_date"] as { figures: Record<string, number> }).figures;
    expect(figures["taxable_pay"]).toBe(1800000);
    expect(figures["employment_payments"]).toBe(6);
  });

  /** A GB profile hired in 2024 whose opening figures for 2026-27 are in the single form. */
  async function singleFormProfile(
    h: Awaited<ReturnType<typeof harness>>,
    facts: Record<string, unknown> = GB_FACTS,
  ): Promise<string> {
    const emp = await h.employee(1);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: facts,
        user_id: EMPLOYEE_USER,
        opening_year_to_date: {
          taxYear: "2026-27",
          figures: {
            gross_pay: 1500000,
            taxable_pay: 1500000,
            tax_paid: 174600,
            employment_payments: 5,
          },
        },
      },
    });
    const profileId = String(profile["id"]);
    const basic = await h.component("basic", "earning", {
      taxable: true,
      insurable: true,
      pensionable: true,
      basic: true,
    });
    await h.ok("employeePayComponent.create", {
      body: {
        profile_id: profileId,
        component_id: basic,
        amount: "3000.000",
        currency: "GBP",
        effective_from: "2026-01-01",
      },
    });
    return profileId;
  }

  it("ADR-0644: converts single-form opening figures to the per-employment form, through the audited profile update, reading the same", async () => {
    const recorded: EntityWriteAuditEvent[] = [];
    const h = await harness("GBP", {
      entityAudit: {
        record: async (event) => {
          recorded.push(event);
        },
      },
    });
    const profileId = await singleFormProfile(h, { ...GB_FACTS, payrollId: "NEW-7" });
    const run = await nextRun(h, ["2026-09-06", "2026-10-05", "2026-09-25"]);
    await h.ok("payrollRun.calculate", { params: { id: run } });
    const before = (await h.list("Payslip")).find((p) => p["run_id"] === run)!;
    expect(before["status"]).toBe("calculated");

    const converted = await h.ok(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, {
      params: { id: profileId },
      body: {},
    });
    expect(converted["opening_year_to_date"]).toEqual({
      taxYear: "2026-27",
      employments: [
        {
          hireDate: "2024-01-15",
          figures: {
            gross_pay: 1500000,
            taxable_pay: 1500000,
            tax_paid: 174600,
            employment_payments: 5,
          },
        },
      ],
    });
    // The write was the profile's own update, so it left that update's audit row.
    expect(
      recorded.some(
        (e) =>
          e.entity === "PayrollProfile" &&
          e.operationId === "payrollProfile.update" &&
          e.recordId === profileId,
      ),
    ).toBe(true);
    // The same employment is opened by the same figures: the recalculation reads the same.
    await h.ok("payrollRun.calculate", { params: { id: run } });
    const after = (await h.list("Payslip")).find((p) => p["run_id"] === run)!;
    expect(after["year_to_date"]).toEqual(before["year_to_date"]);
    expect(after["filing_facts"]).toEqual(before["filing_facts"]);
    // A second conversion has nothing to do.
    expect(
      await h.refused(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, { params: { id: profileId } }),
    ).toMatchObject({ status: 409, error: "payroll_opening_already_per_employment" });
  });

  it("ADR-0644: a conversion may name the payroll ID the employment was last reported under, reported then as changed", async () => {
    const h = await harness("GBP");
    const profileId = await singleFormProfile(h, { ...GB_FACTS, payrollId: "NEW-7" });
    expect(
      await h.refused(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, {
        params: { id: profileId },
        body: { payrollId: "x".repeat(36) },
      }),
    ).toMatchObject({ status: 400, error: "invalid_request" });
    await h.ok(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, {
      params: { id: profileId },
      body: { payrollId: "OLD-7" },
    });
    const run = await nextRun(h, ["2026-09-06", "2026-10-05", "2026-09-25"]);
    await h.ok("payrollRun.calculate", { params: { id: run } });
    const slip = (await h.list("Payslip")).find((p) => p["run_id"] === run)!;
    expect(slip["filing_facts"]).toMatchObject({
      payrollId: "NEW-7",
      payrollIdChangedFrom: "OLD-7",
    });
  });

  it("ADR-0644: refuses converting where the forms would read differently, and warns the re-hire's calculation", async () => {
    const h = await harness("GBP");
    const { runId, profileId } = await gbRun(h);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    await h.ok("payrollRun.post", { params: { id: runId }, as: OFFICER_B });
    // Re-hired in September, with the single form still on the profile.
    await h.store.update(TENANT, "PayrollProfile", profileId, {
      hire_date: "2026-09-01",
      jurisdiction_facts: { ...GB_FACTS, payrollId: "NEW-2" },
      opening_year_to_date: { taxYear: "2026-27", figures: { taxable_pay: 100, tax_paid: 0 } },
    });
    const run = await nextRun(h, ["2026-09-06", "2026-10-05", "2026-09-25"]);
    await h.ok("payrollRun.calculate", { params: { id: run } });
    const slip = (await h.list("Payslip")).find((p) => p["run_id"] === run)!;
    expect(slip["status"]).toBe("calculated");
    expect(slip["warnings"] as string[]).toContain(SINGLE_FORM_OPENING_NOT_READ_WARNING);
    expect(
      await h.refused(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, { params: { id: profileId } }),
    ).toMatchObject({ status: 409, error: "payroll_opening_conversion_ambiguous" });
    // The profile was not touched.
    expect((await h.get("PayrollProfile", profileId))["opening_year_to_date"]).toEqual({
      taxYear: "2026-27",
      figures: { taxable_pay: 100, tax_paid: 0 },
    });
  });

  it("ADR-0644: no warning while the single form is read, and the conversion's other refusals", async () => {
    const h = await harness("GBP");
    const profileId = await singleFormProfile(h);
    const run = await nextRun(h, ["2026-09-06", "2026-10-05", "2026-09-25"]);
    await h.ok("payrollRun.calculate", { params: { id: run } });
    const slip = (await h.list("Payslip")).find((p) => p["run_id"] === run)!;
    expect(slip["warnings"] as string[]).not.toContain(SINGLE_FORM_OPENING_NOT_READ_WARNING);
    // A role that may not read the profile is told nothing about it.
    expect(
      await h.refused(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, {
        params: { id: profileId },
        role: "erp_viewer",
      }),
    ).toMatchObject({ status: 404 });
    expect(
      await h.refused(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, { params: { id: "nope" } }),
    ).toMatchObject({ status: 404 });
    await h.store.update(TENANT, "PayrollProfile", profileId, { opening_year_to_date: null });
    expect(
      await h.refused(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, { params: { id: profileId } }),
    ).toMatchObject({ status: 409, error: "payroll_opening_absent" });
    const emp = await h.employee(2);
    const sa = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2026-04-06",
        jurisdiction_facts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2026-04-06",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
        opening_year_to_date: { taxYear: "2026", figures: { gross_pay: 1 } },
      },
    });
    expect(
      await h.refused(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, {
        params: { id: String(sa["id"]) },
      }),
    ).toMatchObject({ status: 422, error: "payroll_opening_single_set" });
  });

  it("ADR-0634: opening figures per employment are refused where the figures run through the year", async () => {
    const h = await harness("GBP");
    const emp = await h.employee(1);
    const perEmployment = {
      taxYear: "2026-27",
      employments: [{ hireDate: "2026-04-06", figures: { gross_pay: 1 } }],
    };
    const sa = await h.refused("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2026-04-06",
        jurisdiction_facts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2026-04-06",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
        opening_year_to_date: perEmployment,
      },
    });
    expect(sa).toMatchObject({ status: 422, error: "payroll_profile_invalid" });
    expect(String(sa.body["detail"])).toContain("one set");
    const twice = await h.refused("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2026-04-06",
        jurisdiction_facts: GB_FACTS,
        opening_year_to_date: {
          taxYear: "2026-27",
          employments: [
            { hireDate: "2026-04-06", figures: {} },
            { hireDate: "2026-04-06", figures: {} },
          ],
        },
      },
    });
    expect(twice).toMatchObject({ status: 422, error: "payroll_profile_invalid" });
  });
});

describe("a Saudi run and its WPS file", () => {
  it("calculates GOSI, posts, pays, and downloads a WPS file", async () => {
    const h = await harness("SAR");
    const emp = await h.employee(2);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2020-03-01",
        jurisdiction_facts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2020-03-01",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
        bank_facts: { account: "SA4420000001234567891234" },
      },
    });
    const basic = await h.component("basic", "earning", { insurable: true, basic: true });
    const housing = await h.component("housing", "earning", { insurable: true });
    for (const [c, amount] of [
      [basic, "10000.000"],
      [housing, "2500.000"],
    ] as const) {
      await h.ok("employeePayComponent.create", {
        body: {
          profile_id: profile["id"],
          component_id: c,
          amount,
          currency: "SAR",
          effective_from: "2026-01-01",
        },
      });
    }
    const run = await h.ok("payrollRun.create", {
      body: {
        jurisdiction: "SA",
        pay_frequency: "monthly",
        period_start: "2026-12-01",
        period_end: "2026-12-31",
        pay_date: "2026-12-28",
      },
    });
    const runId = String(run["id"]);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    const [slip] = await h.list("Payslip");
    expect(slip).toMatchObject({ status: "calculated", gross: "12500.000", currency: "SAR" });
    expect(slip!["rule_set_verified"]).toEqual(expect.any(Boolean));
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    const out = await h.call(PAYROLL_PAYMENT_FILE_OPERATION_ID, { params: { id: runId } });
    expect(out.kind).toBe("bytes");
    if (out.kind === "bytes") {
      const text = new TextDecoder().decode(out.bodyBytes);
      expect(text).toContain("SA4420000001234567891234");
      expect(text).toContain("1012345678");
    }
    // ADR-0643: the payslip froze the worker's identity and GOSI coverage at calculation, and the WPS
    // file reads that, not the profile: a correction to the profile afterwards does not rewrite
    // whose wage the file reports.
    expect(slip!["filing_facts"]).toMatchObject({
      v: 1,
      nationality: "SA",
      iqamaOrNationalId: "1012345678",
      gosiCoverage: "annuities_saned_hazards",
      annuityScheme: "legacy",
    });
    const profileId = String(profile["id"]);
    const stored = await h.get("PayrollProfile", profileId);
    await h.store.update(TENANT, "PayrollProfile", profileId, {
      jurisdiction_facts: {
        ...(stored["jurisdiction_facts"] as Record<string, unknown>),
        iqamaOrNationalId: "1099999999",
      },
    });
    const later = await h.call(PAYROLL_PAYMENT_FILE_OPERATION_ID, { params: { id: runId } });
    expect(later.kind).toBe("bytes");
    if (later.kind === "bytes") {
      const text = new TextDecoder().decode(later.bodyBytes);
      expect(text).toContain("\t1012345678\t");
      expect(text).not.toContain("1099999999");
    }
    // A payslip with no snapshot is refused by name rather than read from the profile.
    const slipId = String(slip!["id"]);
    const frozen = slip!["filing_facts"];
    await h.store.update(TENANT, "Payslip", slipId, { filing_facts: null });
    const legacy = await h.refused(PAYROLL_PAYMENT_FILE_OPERATION_ID, { params: { id: runId } });
    expect(legacy).toMatchObject({ status: 422, error: "payroll_filing_facts_missing" });
    await h.store.update(TENANT, "Payslip", slipId, { filing_facts: frozen });
    await h.ok("payrollRun.post", { params: { id: runId }, as: OFFICER_B });
    const posted = await h.get("PayrollRun", runId);
    expect(await h.entryImbalance(String(posted["journal_entry_id"]))).toBe(0);
    await h.ok("payrollRun.pay", { params: { id: runId }, as: OFFICER_B });
    expect((await h.get("PayrollRun", runId))["status"]).toBe("paid");
  });
});

describe("an end-of-service settlement", () => {
  it("computes the Saudi award, refuses self-approval and a GB leaver", async () => {
    const h = await harness("SAR");
    const emp = await h.employee(3);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2016-01-01",
        jurisdiction_facts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2016-01-01",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
      },
    });
    const eos = await h.ok("gratuitySettlement.create", {
      body: {
        profile_id: profile["id"],
        termination_date: "2026-12-31",
        reason: "termination_by_employer",
        last_basic_monthly: "10000.000",
        last_monthly_wage: "12500.000",
        currency: "SAR",
      },
    });
    const id = String(eos["id"]);
    await h.ok("gratuitySettlement.calculate", { params: { id } });
    const calculated = await h.get("GratuitySettlement", id);
    expect(calculated).toMatchObject({
      status: "calculated",
      calculated_by: OFFICER_A,
      rule_set_id: expect.stringMatching(/^SA-/),
    });
    expect(Number(calculated["amount"])).toBeGreaterThan(0);
    expect((await h.refused("gratuitySettlement.approve", { params: { id } })).error).toBe(
      "payroll_four_eyes",
    );
    await h.ok("gratuitySettlement.approve", { params: { id }, as: OFFICER_B });
    expect((await h.get("GratuitySettlement", id))["approved_by"]).toBe(OFFICER_B);

    // ADR-0617: posting recognises the award, paying settles it, both balanced.
    const amount = Number((await h.get("GratuitySettlement", id))["amount"]);
    await h.ok("gratuitySettlement.post", { params: { id }, as: OFFICER_B });
    const posted = await h.get("GratuitySettlement", id);
    expect(posted["status"]).toBe("posted");
    const entryId = String(posted["journal_entry_id"]);
    expect(await h.entryImbalance(entryId)).toBe(0);
    expect(await h.get("JournalEntry", entryId)).toMatchObject({
      state: "posted",
      source: "payroll",
      entry_number: endOfServiceEntryNumber(id, ""),
      entry_date: "2026-12-31",
    });
    const accountOf = async (ledgerId: unknown) =>
      String((await h.get("LedgerAccount", String(ledgerId)))["account_code"]);
    const postedLines = await h.lines(entryId);
    expect(postedLines).toHaveLength(2);
    for (const l of postedLines) {
      if (Number(l["debit"]) > 0) {
        expect(await accountOf(l["ledger_account_id"])).toBe("6320");
        expect(Number(l["debit"])).toBe(amount);
      } else {
        expect(await accountOf(l["ledger_account_id"])).toBe("2470");
        expect(Number(l["credit"])).toBe(amount);
      }
    }
    // Fixed once posted: only its transitions move it.
    const edit = await h.refused("gratuitySettlement.update", {
      params: { id },
      body: { unpaid_leave_days: 3 },
    });
    expect(edit.error).toBe("payroll_end_of_service_fixed");
    await h.ok("gratuitySettlement.pay", { params: { id }, as: OFFICER_B });
    const paid = await h.get("GratuitySettlement", id);
    expect(paid["status"]).toBe("paid");
    expect(paid["paid_at"]).toBe(NOW);
    const paymentId = String(paid["payment_entry_id"]);
    expect(await h.entryImbalance(paymentId)).toBe(0);
    for (const l of await h.lines(paymentId)) {
      expect(await accountOf(l["ledger_account_id"])).toBe(
        Number(l["debit"]) > 0 ? "2470" : "1000",
      );
    }
    // A paid award is not reversed in one step: a reversal is asked for first (ADR-0626).
    expect((await h.call("gratuitySettlement.reverse", { params: { id } })).kind).toBe("json");
    expect((await h.get("GratuitySettlement", id))["status"]).toBe("paid");

    const g = await harness("GBP");
    const gEmp = await g.employee(4);
    const gProfile = await g.ok("payrollProfile.create", {
      body: {
        employee_id: gEmp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: GB_FACTS,
      },
    });
    const leaver = await g.ok("gratuitySettlement.create", {
      body: {
        profile_id: gProfile["id"],
        termination_date: "2026-12-31",
        reason: "resignation",
        last_basic_monthly: "3000.000",
        last_monthly_wage: "3000.000",
        currency: "GBP",
      },
    });
    const none = await g.refused("gratuitySettlement.calculate", {
      params: { id: String(leaver["id"]) },
    });
    expect(none.error).toBe("payroll_end_of_service_not_supported");
  });
});

describe("ADR-0617: one open run per period, under a lock", () => {
  const RUN_BODY = {
    jurisdiction: "GB",
    pay_frequency: "monthly",
    period_start: "2026-06-06",
    period_end: "2026-07-05",
    pay_date: "2026-06-25",
  };

  it("lets exactly one of many concurrent creates for one period through", async () => {
    const h = await harness("GBP");
    const outs = await Promise.all(
      Array.from({ length: 8 }, () => h.call("payrollRun.create", { body: { ...RUN_BODY } })),
    );
    const statuses = outs.map((o) => (o.kind === "json" ? o.status : 0));
    expect(statuses.filter((st) => st === 201)).toHaveLength(1);
    expect(statuses.filter((st) => st === 409)).toHaveLength(7);
    for (const o of outs) {
      if (o.kind === "json" && o.status === 409) {
        expect((o.body as Record<string, unknown>)["error"]).toBe("payroll_run_exists");
      }
    }
    expect(await h.list("PayrollRun")).toHaveLength(1);
  });

  it("lets two concurrent creates for different frequencies or countries both through", async () => {
    const h = await harness("GBP");
    const outs = await Promise.all([
      h.call("payrollRun.create", { body: { ...RUN_BODY } }),
      h.call("payrollRun.create", { body: { ...RUN_BODY, pay_frequency: "weekly" } }),
      h.call("payrollRun.create", {
        body: {
          jurisdiction: "SA",
          pay_frequency: "monthly",
          period_start: "2026-06-01",
          period_end: "2026-06-30",
          pay_date: "2026-06-28",
        },
      }),
    ]);
    expect(outs.map((o) => (o.kind === "json" ? o.status : 0))).toEqual([201, 201, 201]);
  });

  it("refuses rather than running unlocked on a store with no key lock", async () => {
    const plain = new InMemoryEntityStore();
    const noLock = Object.assign(Object.create(plain) as InMemoryEntityStore, {
      lockKey: undefined,
    });
    const h = await harness("GBP", { store: noLock });
    const out = await h.refused("payrollRun.create", { body: { ...RUN_BODY } });
    expect(out).toMatchObject({ status: 503, error: "payroll_lock_unavailable" });
  });
});

describe("ADR-0617: a profile's user_id is the employee's own sign-in", () => {
  async function profileFor(
    h: Awaited<ReturnType<typeof harness>>,
    employeeId: string,
    userId?: string,
  ) {
    return h.call("payrollProfile.create", {
      body: {
        employee_id: employeeId,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: GB_FACTS,
        ...(userId !== undefined ? { user_id: userId } : {}),
      },
    });
  }
  const errorOf = (o: HandlerOutput): [number, string] =>
    o.kind === "json"
      ? [o.status, String((o.body as Record<string, unknown>)["error"] ?? "")]
      : [0, o.kind];

  it("accepts the employee's own sign-in, matching the email case-insensitively", async () => {
    const h = await harness("GBP");
    const out = await profileFor(h, await h.employee(1), EMPLOYEE_USER);
    expect(errorOf(out)[0]).toBe(201);
  });

  it("refuses a sign-in that is unknown, not an active member, or another person's", async () => {
    const h = await harness("GBP");
    const emp = await h.employee(1);
    expect(errorOf(await profileFor(h, emp, "00000000-0000-4000-8000-0000000000ff"))).toEqual([
      422,
      "payroll_user_unknown",
    ]);
    expect(errorOf(await profileFor(h, emp, "00000000-0000-4000-8000-0000000000e4"))).toEqual([
      422,
      "payroll_user_not_member",
    ]);
    expect(errorOf(await profileFor(h, emp, OFFICER_B))).toEqual([
      422,
      "payroll_user_not_employee",
    ]);
    expect(await h.list("PayrollProfile")).toHaveLength(0);
  });

  it("refuses a sign-in another profile already names", async () => {
    const h = await harness("GBP");
    expect(errorOf(await profileFor(h, await h.employee(1), EMPLOYEE_USER))[0]).toBe(201);
    // A second employee record carrying the same address (a rehire, a duplicate).
    const twin = String(
      (
        await h.store.create(TENANT, "Employee", {
          employee_number: "E9",
          given_name: "Twin",
          family_name: "Record",
          work_email: "e1@example.test",
          hire_date: "2024-01-15",
          employment_type: "full_time",
          status: "active",
        })
      )["id"],
    );
    const out = await profileFor(h, twin, EMPLOYEE_USER);
    expect(errorOf(out)).toEqual([409, "payroll_user_linked"]);
  });

  it("refuses to link anybody where no directory can be asked, or when it cannot be read", async () => {
    const none = await harness("GBP", { signIns: null });
    expect(errorOf(await profileFor(none, await none.employee(1), EMPLOYEE_USER))).toEqual([
      503,
      "payroll_user_unverifiable",
    ]);
    // A profile naming nobody is unaffected.
    expect(errorOf(await profileFor(none, await none.employee(2)))[0]).toBe(201);
    const down = await harness("GBP", {
      signIns: () => Promise.reject(new Error("connection refused")),
    });
    const out = await profileFor(down, await down.employee(1), EMPLOYEE_USER);
    expect(errorOf(out)).toEqual([503, "payroll_user_unverifiable"]);
    expect(JSON.stringify(out)).not.toContain("connection refused");
  });

  it("does not re-ask the directory on an edit that leaves the sign-in and employee alone", async () => {
    let asked = 0;
    const h = await harness("GBP", {
      signIns: async (_t, userId) => {
        asked += 1;
        return SIGN_INS[userId] ?? null;
      },
    });
    const created = await profileFor(h, await h.employee(1), EMPLOYEE_USER);
    const id = String((created.kind === "json" ? (created.body as EntityRecord) : {})["id"]);
    expect(asked).toBe(1);
    await h.ok("payrollProfile.update", { params: { id }, body: { nationality: "IE" } });
    expect(asked).toBe(1);
  });
});

describe("ADR-0617: a deduction is never part of basic wage", () => {
  it("refuses a deduction component flagged basic, and accepts it otherwise", async () => {
    const h = await harness("GBP");
    const bad = await h.refused("payComponent.create", {
      body: { code: "loan", label: "Loan", kind: "deduction", basic: true },
    });
    expect(bad).toMatchObject({ status: 422, error: "payroll_component_flags_invalid" });
    await h.ok("payComponent.create", {
      body: { code: "sacrifice", label: "Sacrifice", kind: "deduction", insurable: true },
    });
  });
});

describe("ADR-0617: reversing a posted end of service settlement", () => {
  it("posts the mirror, refuses an unset expense account by name, and numbers a long id by digest", async () => {
    const h = await harness("SAR");
    const emp = await h.employee(7);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2016-01-01",
        jurisdiction_facts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2016-01-01",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
      },
    });
    const eos = await h.ok("gratuitySettlement.create", {
      body: {
        profile_id: profile["id"],
        termination_date: "2026-11-30",
        reason: "end_of_fixed_term",
        last_basic_monthly: "8000.000",
        last_monthly_wage: "10000.000",
        currency: "SAR",
      },
    });
    const id = String(eos["id"]);
    // Posting needs an approved award.
    const early = await h.call("gratuitySettlement.post", { params: { id }, as: OFFICER_B });
    expect(early.kind === "json" && early.status).toBeGreaterThanOrEqual(400);
    await h.ok("gratuitySettlement.calculate", { params: { id } });
    await h.ok("gratuitySettlement.approve", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.post", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.reverse", { params: { id }, as: OFFICER_B });
    const reversed = await h.get("GratuitySettlement", id);
    expect(reversed["status"]).toBe("reversed");
    const original = await h.lines(String(reversed["journal_entry_id"]));
    const mirror = await h.lines(String(reversed["reversal_entry_id"]));
    expect(mirror).toHaveLength(original.length);
    expect(await h.entryImbalance(String(reversed["reversal_entry_id"]))).toBe(0);
    for (const m of mirror) {
      const twin = original.find((o) => o["ledger_account_id"] === m["ledger_account_id"])!;
      expect(m["debit"]).toBe(twin["credit"]);
      expect(m["credit"]).toBe(twin["debit"]);
    }
    expect(await h.get("JournalEntry", String(reversed["journal_entry_id"]))).toMatchObject({
      state: "reversed",
    });
    expect(
      (await h.get("JournalEntry", String(reversed["reversal_entry_id"])))["entry_number"],
    ).toBe(`${endOfServiceEntryNumber(id, "")}-REV`);

    expect(endOfServiceEntryNumber("rec_1", "-PAID")).toBe("EOS-rec_1-PAID");
    const long = endOfServiceEntryNumber("x".repeat(60), "-PAID");
    expect(long).toMatch(/^EOS-[0-9a-f]{24}-PAID$/);
    expect(long.length + 4).toBeLessThanOrEqual(50);
  });

  it("refuses to post when the end of service expense account is not set", async () => {
    const h = await harness("SAR");
    const emp = await h.employee(8);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2016-01-01",
        jurisdiction_facts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2016-01-01",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
      },
    });
    const eos = await h.ok("gratuitySettlement.create", {
      body: {
        profile_id: profile["id"],
        termination_date: "2026-11-30",
        reason: "end_of_fixed_term",
        last_basic_monthly: "8000.000",
        last_monthly_wage: "10000.000",
        currency: "SAR",
      },
    });
    const id = String(eos["id"]);
    await h.ok("gratuitySettlement.calculate", { params: { id } });
    await h.ok("gratuitySettlement.approve", { params: { id }, as: OFFICER_B });
    await h.unsetSetting("payrollEndOfServiceExpenseAccountCode");
    const out = await h.refused("gratuitySettlement.post", { params: { id }, as: OFFICER_B });
    expect(out).toMatchObject({ status: 422, error: "payroll_account_unset" });
    expect((await h.get("GratuitySettlement", id))["status"]).toBe("approved");
    expect(await h.list("JournalEntry")).toHaveLength(0);
  });
});

describe("ADR-0626: one live settlement per profile, and a paid one reversed by two people", () => {
  const SA_FACTS = {
    gosiNumber: "123456789",
    gosiRegistrationDate: "2016-01-01",
    housingAllowanceInContributoryWage: true,
    iqamaOrNationalId: "1012345678",
  };
  async function saProfile(h: Awaited<ReturnType<typeof harness>>, n: number): Promise<string> {
    const emp = await h.employee(n);
    const p = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2016-01-01",
        jurisdiction_facts: SA_FACTS,
      },
    });
    return String(p["id"]);
  }
  const SETTLEMENT = {
    termination_date: "2026-11-30",
    reason: "end_of_fixed_term",
    last_basic_monthly: "8000.000",
    last_monthly_wage: "10000.000",
    currency: "SAR",
  };

  it("lets exactly one of many concurrent creates for one profile through", async () => {
    const h = await harness("SAR");
    const profileId = await saProfile(h, 11);
    const outs = await Promise.all(
      Array.from({ length: 6 }, () =>
        h.call("gratuitySettlement.create", { body: { ...SETTLEMENT, profile_id: profileId } }),
      ),
    );
    const statuses = outs.map((o) => (o.kind === "json" ? o.status : 0));
    expect(statuses.filter((st) => st === 201)).toHaveLength(1);
    expect(statuses.filter((st) => st === 409)).toHaveLength(5);
    for (const o of outs) {
      if (o.kind === "json" && o.status === 409) {
        expect((o.body as Record<string, unknown>)["error"]).toBe("payroll_end_of_service_exists");
      }
    }
    expect(await h.list("GratuitySettlement")).toHaveLength(1);
    // Another profile is unaffected.
    const other = await saProfile(h, 12);
    await h.ok("gratuitySettlement.create", { body: { ...SETTLEMENT, profile_id: other } });
  });

  it("frees the profile when a draft is deleted or a posted settlement reversed", async () => {
    const h = await harness("SAR");
    const profileId = await saProfile(h, 13);
    const first = await h.ok("gratuitySettlement.create", {
      body: { ...SETTLEMENT, profile_id: profileId },
    });
    const deleted = await h.call("gratuitySettlement.delete", {
      params: { id: String(first["id"]) },
    });
    expect(deleted.kind).toBe("empty");
    const second = await h.ok("gratuitySettlement.create", {
      body: { ...SETTLEMENT, profile_id: profileId },
    });
    const id = String(second["id"]);
    await h.ok("gratuitySettlement.calculate", { params: { id } });
    await h.ok("gratuitySettlement.approve", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.post", { params: { id }, as: OFFICER_B });
    const blocked = await h.refused("gratuitySettlement.create", {
      body: { ...SETTLEMENT, profile_id: profileId },
    });
    expect(blocked).toMatchObject({ status: 409, error: "payroll_end_of_service_exists" });
    expect(blocked.body["endOfServiceId"]).toBe(id);
    await h.ok("gratuitySettlement.reverse", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.create", { body: { ...SETTLEMENT, profile_id: profileId } });
  });

  it("refuses moving a draft onto a profile that already has a live settlement", async () => {
    const h = await harness("SAR");
    const a = await saProfile(h, 14);
    const b = await saProfile(h, 15);
    await h.ok("gratuitySettlement.create", { body: { ...SETTLEMENT, profile_id: a } });
    const draft = await h.ok("gratuitySettlement.create", {
      body: { ...SETTLEMENT, profile_id: b },
    });
    const moved = await h.refused("gratuitySettlement.update", {
      params: { id: String(draft["id"]) },
      body: { profile_id: a },
    });
    expect(moved.error).toBe("payroll_end_of_service_exists");
  });

  it("reverses a paid award in two steps by two people, mirroring the payment and the award", async () => {
    const h = await harness("SAR");
    const profileId = await saProfile(h, 16);
    const eos = await h.ok("gratuitySettlement.create", {
      body: { ...SETTLEMENT, profile_id: profileId },
    });
    const id = String(eos["id"]);
    await h.ok("gratuitySettlement.calculate", { params: { id } });
    await h.ok("gratuitySettlement.approve", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.post", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.pay", { params: { id }, as: OFFICER_B });
    // The leaver has paid it back (ADR-0635), so the reversal returns it to cash.
    await h.ok("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "repaid" },
    });

    // Ask, then withdraw: back to paid, and nothing is paid twice.
    await h.ok("gratuitySettlement.request_reversal", { params: { id } });
    expect(await h.get("GratuitySettlement", id)).toMatchObject({
      status: "reversal_requested",
      reversal_requested_by: OFFICER_A,
      reversal_requested_at: NOW,
    });
    const entriesBefore = (await h.list("JournalEntry")).length;
    await h.ok("gratuitySettlement.withdraw_reversal", { params: { id }, as: OFFICER_B });
    const withdrawn = await h.get("GratuitySettlement", id);
    expect(withdrawn["status"]).toBe("paid");
    expect(withdrawn["reversal_requested_by"] ?? null).toBeNull();
    expect(withdrawn["reversal_requested_at"] ?? null).toBeNull();
    expect(await h.list("JournalEntry")).toHaveLength(entriesBefore);

    // Ask again; the asker may not carry it out.
    await h.ok("gratuitySettlement.request_reversal", { params: { id } });
    const self = await h.refused("gratuitySettlement.reverse", { params: { id } });
    expect(self).toMatchObject({ status: 422, error: "payroll_four_eyes" });
    expect((await h.get("GratuitySettlement", id))["status"]).toBe("reversal_requested");
    await h.ok("gratuitySettlement.reverse", { params: { id }, as: OFFICER_B });

    const done = await h.get("GratuitySettlement", id);
    expect(done["status"]).toBe("reversed");
    const accountOf = async (ledgerId: unknown) =>
      String((await h.get("LedgerAccount", String(ledgerId)))["account_code"]);
    // Each original entry has its mirror and is marked reversed.
    for (const [original, mirror] of [
      [done["payment_entry_id"], done["payment_reversal_entry_id"]],
      [done["journal_entry_id"], done["reversal_entry_id"]],
    ] as const) {
      expect(await h.entryImbalance(String(mirror))).toBe(0);
      expect((await h.get("JournalEntry", String(original)))["state"]).toBe("reversed");
      const o = await h.lines(String(original));
      const m = await h.lines(String(mirror));
      expect(m).toHaveLength(o.length);
      for (const line of m) {
        const twin = o.find((x) => x["ledger_account_id"] === line["ledger_account_id"])!;
        expect(line["debit"]).toBe(twin["credit"]);
        expect(line["credit"]).toBe(twin["debit"]);
      }
    }
    // The provision, the expense and cash each net to nothing across the four entries.
    const net = new Map<string, number>();
    for (const entry of [
      done["journal_entry_id"],
      done["payment_entry_id"],
      done["reversal_entry_id"],
      done["payment_reversal_entry_id"],
    ]) {
      for (const l of await h.lines(String(entry))) {
        const code = await accountOf(l["ledger_account_id"]);
        net.set(
          code,
          (net.get(code) ?? 0) +
            Math.round(Number(l["debit"]) * 1000) -
            Math.round(Number(l["credit"]) * 1000),
        );
      }
    }
    expect([...net.keys()].sort()).toEqual(["1000", "2470", "6320"]);
    for (const v of net.values()) expect(v).toBe(0);
    expect(
      (await h.get("JournalEntry", String(done["payment_reversal_entry_id"])))["entry_number"],
    ).toBe(`${endOfServiceEntryNumber(id, "-PAID")}-REV`);

    // The profile may be settled again.
    await h.ok("gratuitySettlement.create", { body: { ...SETTLEMENT, profile_id: profileId } });
  });

  /** A settlement for a new leaver, calculated, approved, posted and paid. */
  async function paidSettlement(
    h: Awaited<ReturnType<typeof harness>>,
    n: number,
  ): Promise<string> {
    const profileId = await saProfile(h, n);
    const eos = await h.ok("gratuitySettlement.create", {
      body: { ...SETTLEMENT, profile_id: profileId },
    });
    const id = String(eos["id"]);
    await h.ok("gratuitySettlement.calculate", { params: { id } });
    await h.ok("gratuitySettlement.approve", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.post", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.pay", { params: { id }, as: OFFICER_B });
    return id;
  }

  it("ADR-0635: refuses a reversal request that has not said how the award is recovered", async () => {
    const h = await harness("SAR");
    const id = await paidSettlement(h, 21);
    const out = await h.refused("gratuitySettlement.request_reversal", { params: { id } });
    expect(out).toMatchObject({ status: 422, error: "payroll_reversal_recovery_unset" });
    expect(out.body["field"]).toBe("reversal_recovery");
    expect((await h.get("GratuitySettlement", id))["status"]).toBe("paid");
  });

  it("ADR-0635: lets a paid settlement change its recovery and nothing else, and freezes it once asked", async () => {
    const h = await harness("SAR");
    const id = await paidSettlement(h, 22);
    const other = await h.refused("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "receivable", unpaid_leave_days: 3 },
    });
    expect(other).toMatchObject({ status: 409, error: "payroll_end_of_service_fixed" });
    const bad = await h.call("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "forgiven" },
    });
    expect(bad.kind === "json" && bad.status).toBe(422);
    await h.ok("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "repaid" },
    });
    await h.ok("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "receivable" },
    });
    await h.ok("gratuitySettlement.request_reversal", { params: { id } });
    const frozen = await h.refused("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "repaid" },
    });
    expect(frozen).toMatchObject({ status: 409, error: "payroll_end_of_service_fixed" });
    // Withdrawn, it may be changed again; the next request is a new decision.
    await h.ok("gratuitySettlement.withdraw_reversal", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "repaid" },
    });
    expect((await h.get("GratuitySettlement", id))["reversal_recovery"]).toBe("repaid");
  });

  it("ADR-0635: reverses an award the leaver has not repaid to the employee receivable, leaving the payment standing", async () => {
    const h = await harness("SAR");
    const id = await paidSettlement(h, 23);
    await h.ok("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "receivable" },
    });
    await h.ok("gratuitySettlement.request_reversal", { params: { id } });
    await h.ok("gratuitySettlement.reverse", { params: { id }, as: OFFICER_B });
    const done = await h.get("GratuitySettlement", id);
    expect(done["status"]).toBe("reversed");
    const accountOf = async (ledgerId: unknown) =>
      String((await h.get("LedgerAccount", String(ledgerId)))["account_code"]);
    const recv = String(done["payment_reversal_entry_id"]);
    const recvEntry = await h.get("JournalEntry", recv);
    expect(recvEntry).toMatchObject({ state: "posted", source: "payroll" });
    expect(recvEntry["entry_number"]).toBe(`${endOfServiceEntryNumber(id, "-PAID")}-RCV`);
    expect(await h.entryImbalance(recv)).toBe(0);
    // The money really left the bank, so the payment entry is not marked reversed.
    expect((await h.get("JournalEntry", String(done["payment_entry_id"])))["state"]).toBe("posted");
    expect((await h.get("JournalEntry", String(done["journal_entry_id"])))["state"]).toBe(
      "reversed",
    );
    const sides: Record<string, [string, string]> = {};
    for (const l of await h.lines(recv)) {
      sides[await accountOf(l["ledger_account_id"])] = [String(l["debit"]), String(l["credit"])];
    }
    expect(Object.keys(sides).sort()).toEqual(["1150", "2470"]);
    const amount = String(done["amount"]);
    expect(Number(sides["1150"]![0])).toBe(Number(amount));
    expect(Number(sides["2470"]![1])).toBe(Number(amount));
    // Across the four entries the provision and the expense net to nothing; cash is down by the
    // award and the leaver owes exactly that back.
    const net = new Map<string, number>();
    for (const entry of [
      done["journal_entry_id"],
      done["payment_entry_id"],
      done["reversal_entry_id"],
      recv,
    ]) {
      for (const l of await h.lines(String(entry))) {
        const code = await accountOf(l["ledger_account_id"]);
        net.set(
          code,
          (net.get(code) ?? 0) +
            Math.round(Number(l["debit"]) * 1000) -
            Math.round(Number(l["credit"]) * 1000),
        );
      }
    }
    const units = Math.round(Number(amount) * 1000);
    expect(Object.fromEntries(net)).toEqual({
      "1000": -units,
      "1150": units,
      "2470": 0,
      "6320": 0,
    });
  });

  it("ADR-0635: refuses a receivable reversal by name when the receivable account is unset, writing nothing", async () => {
    const h = await harness("SAR");
    const id = await paidSettlement(h, 24);
    await h.ok("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "receivable" },
    });
    await h.ok("gratuitySettlement.request_reversal", { params: { id } });
    await h.unsetSetting("payrollEmployeeReceivableAccountCode");
    const entries = (await h.list("JournalEntry")).length;
    const out = await h.refused("gratuitySettlement.reverse", { params: { id }, as: OFFICER_B });
    expect(out).toMatchObject({ status: 422, error: "payroll_account_unset" });
    expect(out.body["setting"]).toBe("finance.payrollEmployeeReceivableAccountCode");
    expect((await h.get("GratuitySettlement", id))["status"]).toBe("reversal_requested");
    expect(await h.list("JournalEntry")).toHaveLength(entries);
  });

  it("ADR-0635: refuses to reverse a request made before the recovery was declared", async () => {
    const h = await harness("SAR");
    const id = await paidSettlement(h, 25);
    // As an upgraded deployment holds it: asked for before the field existed.
    await h.store.update(TENANT, "GratuitySettlement", id, {
      status: "reversal_requested",
      reversal_requested_by: OFFICER_A,
      reversal_requested_at: NOW,
    });
    const out = await h.refused("gratuitySettlement.reverse", { params: { id }, as: OFFICER_B });
    expect(out).toMatchObject({ status: 422, error: "payroll_reversal_recovery_unset" });
    expect((await h.get("GratuitySettlement", id))["status"]).toBe("reversal_requested");
  });

  // ---- repayments of a receivable (ADR-0645) ----

  async function receivableSettlement(
    h: Awaited<ReturnType<typeof harness>>,
    n: number,
  ): Promise<{ id: string; amount: string }> {
    const id = await paidSettlement(h, n);
    await h.ok("gratuitySettlement.update", {
      params: { id },
      body: { reversal_recovery: "receivable" },
    });
    await h.ok("gratuitySettlement.request_reversal", { params: { id } });
    await h.ok("gratuitySettlement.reverse", { params: { id }, as: OFFICER_B });
    return { id, amount: String((await h.get("GratuitySettlement", id))["amount"]) };
  }
  const REPAYMENT = { currency: "SAR", repaid_on: "2026-12-20", method: "bank_transfer" };
  const units = (v: unknown): number => Math.round(Number(v) * 1000);
  const render = (u: number): string => (u / 1000).toFixed(3);
  /** One SAR halala, in thousandths: a repayment is a whole number of the currency's minor unit. */
  const HALALA = 10;
  const halalas = (u: number): number => Math.floor(u / HALALA) * HALALA;
  async function netByAccount(
    h: Awaited<ReturnType<typeof harness>>,
  ): Promise<Map<string, number>> {
    const net = new Map<string, number>();
    for (const l of await h.list("JournalLine")) {
      const code = String(
        (await h.get("LedgerAccount", String(l["ledger_account_id"])))["account_code"],
      );
      net.set(code, (net.get(code) ?? 0) + units(l["debit"]) - units(l["credit"]));
    }
    return net;
  }

  it("ADR-0645: stamps the whole award as outstanding when the reversal posts to the receivable", async () => {
    const h = await harness("SAR");
    const { id, amount } = await receivableSettlement(h, 31);
    expect(units((await h.get("GratuitySettlement", id))["receivable_outstanding"])).toBe(
      units(amount),
    );
  });

  it("ADR-0645: posts a partial repayment by a second person (Dr cash, Cr receivable) and lowers what is owed", async () => {
    const h = await harness("SAR");
    const { id, amount } = await receivableSettlement(h, 32);
    const part = render(halalas(units(amount) / 3));
    const rec = await h.ok("gratuityRepayment.create", {
      body: { ...REPAYMENT, settlement_id: id, amount: part, reference: "TRX-1" },
    });
    const rid = String(rec["id"]);
    expect(rec["status"]).toBe("draft");
    // Recorded by A, so A may not post it.
    expect(await h.refused("gratuityRepayment.post", { params: { id: rid } })).toMatchObject({
      status: 422,
      error: "payroll_four_eyes",
    });
    await h.ok("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    const posted = await h.get("GratuityRepayment", rid);
    expect(posted).toMatchObject({ status: "posted", posted_by: OFFICER_B });
    const entryId = String(posted["journal_entry_id"]);
    const entry = await h.get("JournalEntry", entryId);
    expect(entry).toMatchObject({ state: "posted", source: "payroll", entry_date: "2026-12-20" });
    expect(await h.entryImbalance(entryId)).toBe(0);
    const outstanding = units(amount) - units(part);
    expect(units((await h.get("GratuitySettlement", id))["receivable_outstanding"])).toBe(
      outstanding,
    );
    const net = await netByAccount(h);
    // The leaver now owes the rest; cash is down by the award less what came back.
    expect(net.get("1150")).toBe(outstanding);
    expect(net.get("1000")).toBe(-outstanding);
    expect(net.get("2470")).toBe(0);
    expect(net.get("6320")).toBe(0);
  });

  it("ADR-0645: refuses a repayment of more than is owed, at recording and at posting", async () => {
    const h = await harness("SAR");
    const { id, amount } = await receivableSettlement(h, 33);
    const over = await h.refused("gratuityRepayment.create", {
      body: { ...REPAYMENT, settlement_id: id, amount: render(units(amount) + HALALA) },
    });
    expect(over).toMatchObject({ status: 409, error: "payroll_repayment_exceeds_outstanding" });
    expect(over.body["outstanding"]).toBe(render(units(amount)));
    // Two drafts that each fit, but not together: the second post is refused.
    const half = render(halalas(units(amount) / 2) + HALALA);
    const a = String(
      (
        await h.ok("gratuityRepayment.create", {
          body: { ...REPAYMENT, settlement_id: id, amount: half },
        })
      )["id"],
    );
    const b = String(
      (
        await h.ok("gratuityRepayment.create", {
          body: { ...REPAYMENT, settlement_id: id, amount: half },
        })
      )["id"],
    );
    await h.ok("gratuityRepayment.post", { params: { id: a }, as: OFFICER_B });
    const second = await h.refused("gratuityRepayment.post", { params: { id: b }, as: OFFICER_B });
    expect(second).toMatchObject({ status: 409, error: "payroll_repayment_exceeds_outstanding" });
    expect((await h.get("GratuityRepayment", b))["status"]).toBe("draft");
  });

  it("ADR-0645: lets only one of two concurrent posts that together exceed the balance through", async () => {
    const h = await harness("SAR");
    const { id, amount } = await receivableSettlement(h, 34);
    const most = render(units(amount) - HALALA);
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      ids.push(
        String(
          (
            await h.ok("gratuityRepayment.create", {
              body: { ...REPAYMENT, settlement_id: id, amount: most },
            })
          )["id"],
        ),
      );
    }
    const outs = await Promise.all(
      ids.map((rid) => h.call("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B })),
    );
    const statuses = outs.map((o) => (o.kind === "json" ? o.status : 0));
    expect(statuses.filter((st) => st === 200)).toHaveLength(1);
    expect(statuses.filter((st) => st === 409)).toHaveLength(3);
    expect(units((await h.get("GratuitySettlement", id))["receivable_outstanding"])).toBe(HALALA);
  });

  it("ADR-0645: reverses a posted repayment by a third person, mirroring it and restoring what is owed", async () => {
    const h = await harness("SAR");
    const { id, amount } = await receivableSettlement(h, 35);
    const all = render(units(amount));
    const rid = String(
      (
        await h.ok("gratuityRepayment.create", {
          body: { ...REPAYMENT, settlement_id: id, amount: all },
        })
      )["id"],
    );
    await h.ok("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    expect(units((await h.get("GratuitySettlement", id))["receivable_outstanding"])).toBe(0);
    // A posted repayment is changed only by reversing it.
    expect(
      await h.refused("gratuityRepayment.update", {
        params: { id: rid },
        body: { reference: "x" },
      }),
    ).toMatchObject({ status: 409, error: "payroll_repayment_fixed" });
    expect(
      await h.refused("gratuityRepayment.reverse", { params: { id: rid }, as: OFFICER_B }),
    ).toMatchObject({ status: 422, error: "payroll_four_eyes" });
    await h.ok("gratuityRepayment.reverse", { params: { id: rid } });
    const reversed = await h.get("GratuityRepayment", rid);
    expect(reversed).toMatchObject({ status: "reversed", reversed_by: OFFICER_A });
    expect((await h.get("JournalEntry", String(reversed["journal_entry_id"])))["state"]).toBe(
      "reversed",
    );
    expect(await h.entryImbalance(String(reversed["reversal_entry_id"]))).toBe(0);
    expect(units((await h.get("GratuitySettlement", id))["receivable_outstanding"])).toBe(
      units(amount),
    );
    expect((await netByAccount(h)).get("1150")).toBe(units(amount));
  });

  it("ADR-0645: refuses a repayment against a settlement reversed as repaid, or one not reversed", async () => {
    const h = await harness("SAR");
    const paid = await paidSettlement(h, 36);
    expect(
      await h.refused("gratuityRepayment.create", {
        body: { ...REPAYMENT, settlement_id: paid, amount: "1.000" },
      }),
    ).toMatchObject({ status: 409, error: "payroll_repayment_not_receivable" });
    await h.ok("gratuitySettlement.update", {
      params: { id: paid },
      body: { reversal_recovery: "repaid" },
    });
    await h.ok("gratuitySettlement.request_reversal", { params: { id: paid } });
    await h.ok("gratuitySettlement.reverse", { params: { id: paid }, as: OFFICER_B });
    expect((await h.get("GratuitySettlement", paid))["receivable_outstanding"] ?? null).toBeNull();
    expect(
      await h.refused("gratuityRepayment.create", {
        body: { ...REPAYMENT, settlement_id: paid, amount: "1.000" },
      }),
    ).toMatchObject({ status: 409, error: "payroll_repayment_not_receivable" });
  });

  it("ADR-0645: refuses a repayment of nothing, or finer than the currency (ADR-0661 records one in another currency)", async () => {
    const h = await harness("SAR");
    const { id } = await receivableSettlement(h, 37);
    // Recorded: a repayment in another currency is converted, and checked against what is owed, at
    // posting (ADR-0661).
    const other = await h.ok("gratuityRepayment.create", {
      body: { ...REPAYMENT, currency: "USD", settlement_id: id, amount: "1.000" },
    });
    expect(other["status"]).toBe("draft");
    expect(
      await h.refused("gratuityRepayment.create", {
        body: { ...REPAYMENT, currency: "JPY", settlement_id: id, amount: "1.500" },
      }),
    ).toMatchObject({ status: 422, error: "amount_finer_than_currency" });
    expect(
      await h.refused("gratuityRepayment.create", {
        body: { ...REPAYMENT, settlement_id: id, amount: "0.000" },
      }),
    ).toMatchObject({ status: 422 });
  });

  it("ADR-0645: refuses to post when the cash account is unset, writing nothing", async () => {
    const h = await harness("SAR");
    const { id } = await receivableSettlement(h, 38);
    const rid = String(
      (
        await h.ok("gratuityRepayment.create", {
          body: { ...REPAYMENT, settlement_id: id, amount: "10.000" },
        })
      )["id"],
    );
    const entries = (await h.list("JournalEntry")).length;
    await h.unsetSetting("cashAccountCode");
    const out = await h.refused("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    expect(out).toMatchObject({ status: 422, error: "payroll_account_unset" });
    expect(out.body["setting"]).toBe("finance.cashAccountCode");
    expect((await h.get("GratuityRepayment", rid))["status"]).toBe("draft");
    expect(await h.list("JournalEntry")).toHaveLength(entries);
  });

  it("ADR-0655: credits the account the receivable was booked to, whatever the receivable setting says now", async () => {
    const h = await harness("SAR");
    const { id, amount } = await receivableSettlement(h, 39);
    await h.store.create(TENANT, "LedgerAccount", {
      account_code: "1160",
      name: "Account 1160",
      account_type: "asset",
      status: "active",
      is_postable: true,
    });
    const current = await h.settingsStore.get(TENANT);
    await h.settingsStore.put(TENANT, {
      ...current,
      finance: { ...current.finance, payrollEmployeeReceivableAccountCode: "1160" },
    } as TenantSettings);
    const rid = String(
      (
        await h.ok("gratuityRepayment.create", {
          body: { ...REPAYMENT, settlement_id: id, amount: render(units(amount)) },
        })
      )["id"],
    );
    await h.ok("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    const net = await netByAccount(h);
    expect(net.get("1150")).toBe(0);
    expect(net.get("1160") ?? 0).toBe(0);
  });

  // ---- a repayment in a currency other than the functional one (ADR-0655) ----

  const RATE_AT_PAYMENT = "0.2666666667";
  async function usdTenant(): Promise<{
    h: Awaited<ReturnType<typeof harness>>;
    rate: (date: string, value: string) => Promise<void>;
  }> {
    const h = await harness("USD");
    const usd = await h.store.create(TENANT, "Currency", { code: "USD", name: "US Dollar" });
    const sar = await h.store.create(TENANT, "Currency", { code: "SAR", name: "Saudi Riyal" });
    const rate = async (date: string, value: string): Promise<void> => {
      await h.store.create(TENANT, "ExchangeRate", {
        from_currency_id: String(sar["id"]),
        to_currency_id: String(usd["id"]),
        rate: value,
        rate_date: date,
      });
    };
    // In force when the award is posted (30 November), paid and reversed (24 December).
    await rate("2026-11-01", RATE_AT_PAYMENT);
    return { h, rate };
  }
  /** Transaction and functional nets per account code, in thousandths. */
  async function netsByAccount(
    h: Awaited<ReturnType<typeof harness>>,
  ): Promise<Map<string, { units: number; functional: number }>> {
    const net = new Map<string, { units: number; functional: number }>();
    for (const l of await h.list("JournalLine")) {
      const code = String(
        (await h.get("LedgerAccount", String(l["ledger_account_id"])))["account_code"],
      );
      const n = net.get(code) ?? { units: 0, functional: 0 };
      n.units += units(l["debit"]) - units(l["credit"]);
      n.functional += units(l["functional_debit"]) - units(l["functional_credit"]);
      net.set(code, n);
    }
    return net;
  }
  async function balancedInBothCurrencies(
    h: Awaited<ReturnType<typeof harness>>,
    entryId: string,
  ): Promise<[number, number]> {
    let t = 0;
    let f = 0;
    for (const l of await h.lines(entryId)) {
      t += units(l["debit"]) - units(l["credit"]);
      f += units(l["functional_debit"]) - units(l["functional_credit"]);
    }
    return [t, f];
  }
  async function repay(
    h: Awaited<ReturnType<typeof harness>>,
    settlementId: string,
    amount: string,
    repaidOn: string,
  ): Promise<string> {
    const rid = String(
      (
        await h.ok("gratuityRepayment.create", {
          body: { ...REPAYMENT, settlement_id: settlementId, amount, repaid_on: repaidOn },
        })
      )["id"],
    );
    await h.ok("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    return rid;
  }

  it("ADR-0655: clears a foreign-currency receivable to zero in both currencies, booking the difference as realized FX", async () => {
    const { h, rate } = await usdTenant();
    const { id, amount } = await receivableSettlement(h, 41);
    const booked = (await netsByAccount(h)).get("1150")!;
    expect(booked.units).toBe(units(amount));
    // The riyal strengthens, then weakens: one repayment at a gain, the rest at a loss.
    await rate("2026-12-25", "0.2700000000");
    await rate("2026-12-27", "0.2600000000");
    const third = render(halalas(units(amount) / 3));
    const first = await repay(h, id, third, "2026-12-25");
    const rest = render(units(amount) - units(third));
    const second = await repay(h, id, rest, "2026-12-27");
    for (const rid of [first, second]) {
      const entryId = String((await h.get("GratuityRepayment", rid))["journal_entry_id"]);
      expect(await balancedInBothCurrencies(h, entryId)).toEqual([0, 0]);
    }
    const net = await netsByAccount(h);
    expect(net.get("1150")).toEqual({ units: 0, functional: 0 });
    expect(units((await h.get("GratuitySettlement", id))["receivable_outstanding"])).toBe(0);
    // The cash that came back, valued at each day's rate, against what the receivable carried.
    const cashIn =
      Math.round((units(third) * 0.27) / 10) * 10 + Math.round((units(rest) * 0.26) / 10) * 10;
    expect(net.get("7100")!.units).toBe(0);
    expect(net.get("7100")!.functional).toBe(booked.functional - cashIn);
    // Every entry the settlement wrote balances in both currencies.
    for (const e of await h.list("JournalEntry")) {
      expect(await balancedInBothCurrencies(h, String(e["id"]))).toEqual([0, 0]);
    }
  });

  it("ADR-0655: a reversed repayment puts back what it cleared, and the rest still clears to zero", async () => {
    const { h, rate } = await usdTenant();
    const { id, amount } = await receivableSettlement(h, 42);
    await rate("2026-12-25", "0.2700000000");
    const half = render(halalas(units(amount) / 2));
    const first = await repay(h, id, half, "2026-12-25");
    await h.ok("gratuityRepayment.reverse", { params: { id: first } });
    await rate("2026-12-28", "0.2500000000");
    const quarter = render(halalas(units(amount) / 4));
    await repay(h, id, quarter, "2026-12-28");
    await repay(h, id, render(units(amount) - units(quarter)), "2026-12-28");
    const net = await netsByAccount(h);
    expect(net.get("1150")).toEqual({ units: 0, functional: 0 });
    for (const e of await h.list("JournalEntry")) {
      expect(await balancedInBothCurrencies(h, String(e["id"]))).toEqual([0, 0]);
    }
  });

  it("ADR-0655: posts no exchange line when nothing moved, and refuses an unset gain/loss account by name when something did", async () => {
    const { h, rate } = await usdTenant();
    const { id, amount } = await receivableSettlement(h, 43);
    // Repaid at the rate it was booked at: two lines, as before.
    const same = await repay(h, id, render(halalas(units(amount) / 2)), "2026-12-24");
    const sameEntry = String((await h.get("GratuityRepayment", same))["journal_entry_id"]);
    expect(await h.lines(sameEntry)).toHaveLength(2);
    await rate("2026-12-26", "0.2800000000");
    await h.unsetSetting("fxGainLossAccountCode");
    const rid = String(
      (
        await h.ok("gratuityRepayment.create", {
          body: { ...REPAYMENT, settlement_id: id, amount: "100.000", repaid_on: "2026-12-26" },
        })
      )["id"],
    );
    const entries = (await h.list("JournalEntry")).length;
    const out = await h.refused("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    expect(out).toMatchObject({ status: 422, error: "payroll_account_unset" });
    expect(out.body["setting"]).toBe("finance.fxGainLossAccountCode");
    expect((await h.get("GratuityRepayment", rid))["status"]).toBe("draft");
    expect(await h.list("JournalEntry")).toHaveLength(entries);
  });

  it("ADR-0655: refuses to post when a posted repayment's entry no longer agrees with what it repaid", async () => {
    const h = await harness("SAR");
    const { id, amount } = await receivableSettlement(h, 44);
    const first = await repay(h, id, render(halalas(units(amount) / 3)), "2026-12-20");
    const rid = String(
      (
        await h.ok("gratuityRepayment.create", {
          body: { ...REPAYMENT, settlement_id: id, amount: "10.000" },
        })
      )["id"],
    );
    // Something rewrote the posted repayment's amount after its entry was written: it no longer
    // agrees with what its posting stamped it repaid (ADR-0661), or with its entry.
    await h.store.update(TENANT, "GratuityRepayment", first, { amount: "1.000" });
    const out = await h.refused("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    expect(out).toMatchObject({ status: 409, error: "payroll_repayment_receivable_unreadable" });
    expect((await h.get("GratuityRepayment", rid))["status"]).toBe("draft");
    // And a new one is refused at recording too, rather than counted against a figure that is wrong.
    expect(
      await h.refused("gratuityRepayment.create", {
        body: { ...REPAYMENT, settlement_id: id, amount: "10.000" },
      }),
    ).toMatchObject({ status: 409, error: "payroll_repayment_receivable_unreadable" });
    // With the stamp gone too, the entry still disagrees with what the repayment says it repaid.
    await h.store.update(TENANT, "GratuityRepayment", first, { settlement_amount: null });
    const again = await h.refused("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    expect(again).toMatchObject({ status: 409, error: "payroll_repayment_receivable_unreadable" });
  });

  // ---- a repayment in a currency other than the settlement's (ADR-0661) ----

  /** A USD-functional tenant with SAR→USD and EUR→USD rates; the award is in SAR. */
  async function threeCurrencyTenant(): Promise<{
    h: Awaited<ReturnType<typeof harness>>;
    rate: (from: "SAR" | "EUR", date: string, value: string) => Promise<void>;
  }> {
    const { h } = await usdTenant();
    const currencies = await h.list("Currency");
    const id = (code: string): string =>
      String(currencies.find((c) => c["code"] === code)?.["id"] ?? "");
    const eur = await h.store.create(TENANT, "Currency", { code: "EUR", name: "Euro" });
    const rate = async (from: "SAR" | "EUR", date: string, value: string): Promise<void> => {
      await h.store.create(TENANT, "ExchangeRate", {
        from_currency_id: from === "EUR" ? String(eur["id"]) : id("SAR"),
        to_currency_id: id("USD"),
        rate: value,
        rate_date: date,
      });
    };
    return { h, rate };
  }
  async function repayIn(
    h: Awaited<ReturnType<typeof harness>>,
    settlementId: string,
    currency: string,
    amount: string,
    repaidOn: string,
  ): Promise<string> {
    return String(
      (
        await h.ok("gratuityRepayment.create", {
          body: {
            ...REPAYMENT,
            settlement_id: settlementId,
            currency,
            amount,
            repaid_on: repaidOn,
          },
        })
      )["id"],
    );
  }
  /** Net per transaction currency of one entry, in thousandths: each must be zero. */
  async function perCurrency(
    h: Awaited<ReturnType<typeof harness>>,
    entryId: string,
  ): Promise<Map<string, number>> {
    const by = new Map<string, number>();
    for (const l of await h.lines(entryId)) {
      const c = String(l["currency"]);
      by.set(c, (by.get(c) ?? 0) + units(l["debit"]) - units(l["credit"]));
    }
    return by;
  }

  it("ADR-0661: a repayment in a third currency repays its worth at the day's rates, and the rest clears to zero in both currencies", async () => {
    const { h, rate } = await threeCurrencyTenant();
    const { id, amount } = await receivableSettlement(h, 51);
    const booked = (await netsByAccount(h)).get("1150")!;
    // On 26 December a euro is 1.0800 USD and a riyal 0.2700 USD: 100.00 EUR is worth 400.00 SAR.
    await rate("EUR", "2026-12-26", "1.0800000000");
    await rate("SAR", "2026-12-26", "0.2700000000");
    const rid = await repayIn(h, id, "EUR", "100.000", "2026-12-26");
    await h.ok("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    const rep = await h.get("GratuityRepayment", rid);
    expect(rep["settlement_amount"]).toBe("400.000");
    expect(units((await h.get("GratuitySettlement", id))["receivable_outstanding"])).toBe(
      units(amount) - 400_000,
    );
    const entryId = String(rep["journal_entry_id"]);
    // Each currency balances on its own, and the functional amounts balance over the entry.
    for (const [, net] of await perCurrency(h, entryId)) expect(net).toBe(0);
    expect(await balancedInBothCurrencies(h, entryId)).toEqual([0, 0]);
    // The cash is in euros at the euro's rate; the receivable is credited in riyals.
    const lines = await h.lines(entryId);
    const cash = lines.find(
      (l) => l["description"] === "End of service award repaid by the leaver",
    )!;
    expect(cash).toMatchObject({ currency: "EUR", debit: "100.000", functional_debit: "108.000" });
    const net = await netsByAccount(h);
    expect(net.get("1150")!.units).toBe(units(amount) - 400_000);
    // The rest, in riyals on 28 December: the receivable is then zero in both currencies, and the
    // realized FX account carries exactly the cash's value against what the receivable was booked at.
    await rate("SAR", "2026-12-28", "0.2600000000");
    const rest = render(units(amount) - 400_000);
    await repay(h, id, rest, "2026-12-28");
    const after = await netsByAccount(h);
    expect(after.get("1150")).toEqual({ units: 0, functional: 0 });
    expect(units((await h.get("GratuitySettlement", id))["receivable_outstanding"])).toBe(0);
    const cashIn = 108_000 + Math.round((units(rest) * 0.26) / 10) * 10;
    expect(after.get("7100")!.functional).toBe(booked.functional - cashIn);
    for (const e of await h.list("JournalEntry")) {
      expect(await balancedInBothCurrencies(h, String(e["id"]))).toEqual([0, 0]);
      for (const [, n] of await perCurrency(h, String(e["id"]))) expect(n).toBe(0);
    }
  });

  it("ADR-0661: a repayment in the functional currency needs only the settlement currency's rate", async () => {
    const { h, rate } = await threeCurrencyTenant();
    const { id } = await receivableSettlement(h, 52);
    await rate("SAR", "2026-12-26", "0.2500000000");
    const rid = await repayIn(h, id, "USD", "25.000", "2026-12-26");
    await h.ok("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    expect((await h.get("GratuityRepayment", rid))["settlement_amount"]).toBe("100.000");
  });

  it("ADR-0661: refuses by name when a rate is missing, when the functional currency is undeclared, and when it repays more than is owed — writing nothing", async () => {
    const { h, rate } = await threeCurrencyTenant();
    const { id, amount } = await receivableSettlement(h, 53);
    const entries = (await h.list("JournalEntry")).length;
    // No EUR rate at all.
    const noRate = await repayIn(h, id, "EUR", "10.000", "2026-12-26");
    expect(
      await h.refused("gratuityRepayment.post", { params: { id: noRate }, as: OFFICER_B }),
    ).toMatchObject({ status: 409, error: "exchange_rate_unresolved" });
    // Worth more than is owed once converted.
    await rate("EUR", "2026-12-26", "1.0000000000");
    await rate("SAR", "2026-12-26", "0.2500000000");
    const tooMuch = await repayIn(
      h,
      id,
      "EUR",
      render(Math.ceil(units(amount) / 4 / 10) * 10 + 1000),
      "2026-12-26",
    );
    const over = await h.refused("gratuityRepayment.post", {
      params: { id: tooMuch },
      as: OFFICER_B,
    });
    expect(over).toMatchObject({ status: 409, error: "payroll_repayment_exceeds_outstanding" });
    expect(over.body["currency"]).toBe("SAR");
    expect(typeof over.body["repaysInSettlementCurrency"]).toBe("string");
    // With no declared functional currency the lookup would answer rate 1: refused instead.
    const current = await h.settingsStore.get(TENANT);
    await h.settingsStore.put(TENANT, { ...current, defaults: {} } as TenantSettings);
    const undeclared = await repayIn(h, id, "EUR", "10.000", "2026-12-26");
    expect(
      await h.refused("gratuityRepayment.post", { params: { id: undeclared }, as: OFFICER_B }),
    ).toMatchObject({ status: 409, error: "functional_currency_undeclared" });
    for (const rid of [noRate, tooMuch, undeclared]) {
      expect((await h.get("GratuityRepayment", rid))["status"]).toBe("draft");
    }
    expect(await h.list("JournalEntry")).toHaveLength(entries);
  });

  it("ADR-0661: a reversed cross-currency repayment puts its riyals back, and the rest still clears to zero", async () => {
    const { h, rate } = await threeCurrencyTenant();
    const { id, amount } = await receivableSettlement(h, 54);
    await rate("EUR", "2026-12-26", "1.0800000000");
    await rate("SAR", "2026-12-26", "0.2700000000");
    const rid = await repayIn(h, id, "EUR", "100.000", "2026-12-26");
    await h.ok("gratuityRepayment.post", { params: { id: rid }, as: OFFICER_B });
    await h.ok("gratuityRepayment.reverse", { params: { id: rid } });
    expect(units((await h.get("GratuitySettlement", id))["receivable_outstanding"])).toBe(
      units(amount),
    );
    await repay(h, id, render(units(amount)), "2026-12-26");
    const net = await netsByAccount(h);
    expect(net.get("1150")).toEqual({ units: 0, functional: 0 });
    for (const e of await h.list("JournalEntry")) {
      expect(await balancedInBothCurrencies(h, String(e["id"]))).toEqual([0, 0]);
      for (const [, n] of await perCurrency(h, String(e["id"]))) expect(n).toBe(0);
    }
  });

  // ---- the backfill's derivation (ADR-0655) ----

  it("ADR-0655: derives what a receivable settlement still owes from its award and posted repayments, and refuses what it cannot", async () => {
    const h = await harness("SAR");
    const { id, amount } = await receivableSettlement(h, 45);
    const settlement = await h.get("GratuitySettlement", id);
    const part = render(halalas(units(amount) / 3));
    const rid = await repay(h, id, part, "2026-12-20");
    const draft = await h.ok("gratuityRepayment.create", {
      body: { ...REPAYMENT, settlement_id: id, amount: "5.000" },
    });
    const repayments = await h.list("GratuityRepayment");
    const derived = deriveReceivableOutstanding(settlement, repayments);
    expect(derived).toMatchObject({ kind: "derived", postedRepayments: 1 });
    if (derived.kind !== "derived") throw new Error("not derived");
    expect(Number(derived.outstanding)).toBe(units(amount) - units(part));
    expect(draft["status"]).toBe("draft");
    // A posted repayment whose amount does not read is refused, never counted as nothing.
    const broken = repayments.map((r) => (r["id"] === rid ? { ...r, amount: "n/a" } : r));
    expect(deriveReceivableOutstanding(settlement, broken)).toMatchObject({
      kind: "refused",
      reason: "repayment_unreadable",
    });
    // Posting stamps what it repaid in the settlement's currency (ADR-0661) …
    const posted = repayments.find((r) => r["id"] === rid)!;
    expect(units(posted["settlement_amount"])).toBe(units(part));
    // … a repayment in another currency with that stamp counts what it repaid …
    const converted = repayments.map((r) => (r["id"] === rid ? { ...r, currency: "USD" } : r));
    expect(deriveReceivableOutstanding(settlement, converted)).toMatchObject({ kind: "derived" });
    // … and one without it is refused: nothing says how much of the award it repaid.
    const foreign = repayments.map((r) =>
      r["id"] === rid ? { ...r, currency: "USD", settlement_amount: null } : r,
    );
    expect(deriveReceivableOutstanding(settlement, foreign)).toMatchObject({
      kind: "refused",
      reason: "repayment_currency_mismatch",
    });
    // In the settlement's own currency, a stamp disagreeing with the amount is refused too.
    const edited = repayments.map((r) =>
      r["id"] === rid ? { ...r, settlement_amount: "1.000" } : r,
    );
    expect(deriveReceivableOutstanding(settlement, edited)).toMatchObject({
      kind: "refused",
      reason: "repayment_unreadable",
    });
    const over = repayments.map((r) =>
      r["id"] === rid
        ? {
            ...r,
            amount: render(units(amount) + HALALA),
            settlement_amount: render(units(amount) + HALALA),
          }
        : r,
    );
    expect(deriveReceivableOutstanding(settlement, over)).toMatchObject({
      kind: "refused",
      reason: "repaid_exceeds_award",
    });
    expect(deriveReceivableOutstanding({ ...settlement, status: "paid" }, [])).toMatchObject({
      kind: "refused",
      reason: "not_receivable",
    });
    expect(
      deriveReceivableOutstanding({ ...settlement, calculation_facts: { bad: true } }, []),
    ).toMatchObject({ kind: "refused", reason: "award_unreadable" });
    // The receivable entry it is checked against reads back the award, in both currencies.
    const recvLines = await h.lines(String(settlement["payment_reversal_entry_id"]));
    const booked = bookedReceivableFrom(settlement, recvLines);
    expect(booked).toMatchObject({ units: BigInt(units(amount)) });
    expect(bookedReceivableFrom(settlement, [])).toHaveProperty("refused");
  });
});

describe("ADR-0626: an employee's email change re-checks a linked payroll sign-in", () => {
  async function linked(h: Awaited<ReturnType<typeof harness>>) {
    const emp = await h.employee(1);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: GB_FACTS,
        user_id: EMPLOYEE_USER,
      },
    });
    return { emp, profileId: String(profile["id"]) };
  }

  it("refuses a change that takes away the linking email, naming the profile", async () => {
    const h = await harness("GBP");
    const { emp, profileId } = await linked(h);
    const out = await h.refused("employee.update", {
      params: { id: emp },
      body: { work_email: "someone.else@example.test" },
      role: "erp_admin",
    });
    expect(out).toMatchObject({ status: 409, error: "payroll_user_link_broken" });
    expect(out.body["payrollProfileId"]).toBe(profileId);
    expect((await h.get("Employee", emp))["work_email"]).toBe("e1@example.test");
  });

  it("allows a change that keeps the linking email, and one made after the link is cleared", async () => {
    const h = await harness("GBP");
    const { emp, profileId } = await linked(h);
    // The sign-in's email moves to the personal address while the work address changes: still linked.
    await h.ok("employee.update", {
      params: { id: emp },
      body: { work_email: "new.work@example.test", personal_email: "E1@example.TEST" },
      role: "erp_admin",
    });
    await h.ok("payrollProfile.update", { params: { id: profileId }, body: { user_id: null } });
    await h.ok("employee.update", {
      params: { id: emp },
      body: { personal_email: "gone@example.test" },
      role: "erp_admin",
    });
  });

  it("refuses rather than guesses when no directory can be asked", async () => {
    const h = await harness("GBP");
    const { emp } = await linked(h);
    const none = await harness("GBP", { signIns: null, store: h.store });
    const out = await none.refused("employee.update", {
      params: { id: emp },
      body: { work_email: "x@example.test" },
      role: "erp_admin",
    });
    expect(out).toMatchObject({ status: 503, error: "payroll_user_unverifiable" });
  });

  it("does not ask anybody when no email changes", async () => {
    let asked = 0;
    const h = await harness("GBP", {
      signIns: async (_t, userId) => {
        asked += 1;
        return SIGN_INS[userId] ?? null;
      },
    });
    const { emp } = await linked(h);
    asked = 0;
    await h.ok("employee.update", {
      params: { id: emp },
      body: { given_name: "Renamed", work_email: "E1@EXAMPLE.test" },
      role: "erp_admin",
    });
    expect(asked).toBe(0);
  });
});

describe("ADR-0645: payroll staff see which sign-in links have gone stale", () => {
  async function linkedProfile(directory: Map<string, PayrollSignIn>) {
    const h = await harness("GBP", {
      signIns: async (tenantId, userId) =>
        tenantId === TENANT ? (directory.get(userId) ?? null) : null,
    });
    const emp = await h.employee(1);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: GB_FACTS,
        user_id: EMPLOYEE_USER,
      },
    });
    // A profile naming no sign-in is not checked.
    await h.ok("payrollProfile.create", {
      body: {
        employee_id: await h.employee(2),
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: GB_FACTS,
      },
    });
    return { h, emp, profileId: String(profile["id"]) };
  }

  it("reports nothing while the link holds, and the reason once it does not, naming no address", async () => {
    const directory = new Map<string, PayrollSignIn>([
      [EMPLOYEE_USER, { email: "e1@example.test", membership: "active" }],
    ]);
    const { h, emp, profileId } = await linkedProfile(directory);
    const read = async (role = "payroll_officer") =>
      (await h.ok(PAYROLL_STALE_SIGN_IN_LINKS_OPERATION_ID, { role })) as unknown as {
        checked: number;
        stale: { profileId: string; employeeId: string; standing: string }[];
      };
    expect(await read()).toEqual({ checked: 1, stale: [] });
    directory.set(EMPLOYEE_USER, { email: "renamed@example.test", membership: "active" });
    const stale = await read("hr_manager");
    expect(stale.stale).toEqual([
      {
        profileId,
        employeeId: emp,
        employeeNumber: "E1",
        userId: EMPLOYEE_USER,
        standing: "email_mismatch",
      },
    ]);
    expect(JSON.stringify(stale)).not.toContain("@");
    directory.set(EMPLOYEE_USER, { email: "e1@example.test", membership: "inactive" });
    expect((await read()).stale[0]?.standing).toBe("membership_inactive");
    directory.delete(EMPLOYEE_USER);
    expect((await read()).stale[0]?.standing).toBe("sign_in_missing");
  });

  it("refuses a role that may not list payroll profiles, and an unreadable directory", async () => {
    const directory = new Map<string, PayrollSignIn>([
      [EMPLOYEE_USER, { email: "e1@example.test", membership: "active" }],
    ]);
    const { h } = await linkedProfile(directory);
    expect(
      await h.refused(PAYROLL_STALE_SIGN_IN_LINKS_OPERATION_ID, { role: "erp_viewer" }),
    ).toMatchObject({ status: 403, error: "forbidden" });
    const down = await harness("GBP", {
      store: h.store,
      signIns: () => Promise.reject(new Error("pool exhausted")),
    });
    expect(await down.refused(PAYROLL_STALE_SIGN_IN_LINKS_OPERATION_ID)).toMatchObject({
      status: 503,
      error: "payroll_user_unverifiable",
    });
    const none = await harness("GBP", { store: h.store, signIns: null });
    expect(await none.refused(PAYROLL_STALE_SIGN_IN_LINKS_OPERATION_ID)).toMatchObject({
      status: 503,
      error: "payroll_user_unverifiable",
    });
  });

  it("decides a link exactly as the employee's own read does", () => {
    const employee = { work_email: "A@x.test", personal_email: "b@x.test" };
    expect(payrollSignInLinkStanding({ email: "a@X.test ", membership: "active" }, employee)).toBe(
      "linked",
    );
    expect(payrollSignInLinkStanding({ email: "b@x.test", membership: "active" }, employee)).toBe(
      "linked",
    );
    expect(payrollSignInLinkStanding({ email: "c@x.test", membership: "active" }, employee)).toBe(
      "email_mismatch",
    );
    expect(payrollSignInLinkStanding({ email: "a@x.test", membership: "none" }, employee)).toBe(
      "membership_inactive",
    );
    expect(payrollSignInLinkStanding(null, employee)).toBe("sign_in_missing");
    expect(payrollSignInLinkStanding({ email: "a@x.test", membership: "active" }, null)).toBe(
      "email_mismatch",
    );
  });
});

describe("ADR-0653: internal contribution schedules for an approved run", () => {
  it("serves GOSI for an approved Saudi run, refuses one not approved, and needs no employer facts", async () => {
    const h = await harness("SAR");
    const current = await h.settingsStore.get(TENANT);
    await h.settingsStore.put(TENANT, {
      ...current,
      payroll: { employerFacts: {} },
    } as TenantSettings);
    const emp = await h.employee(20);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2020-03-01",
        jurisdiction_facts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2020-03-01",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
      },
    });
    const basic = await h.component("basic", "earning", { insurable: true, basic: true });
    await h.ok("employeePayComponent.create", {
      body: {
        profile_id: profile["id"],
        component_id: basic,
        amount: "10000.000",
        currency: "SAR",
        effective_from: "2026-01-01",
      },
    });
    const run = await h.ok("payrollRun.create", {
      body: {
        jurisdiction: "SA",
        pay_frequency: "monthly",
        period_start: "2026-12-01",
        period_end: "2026-12-31",
        pay_date: "2026-12-28",
      },
    });
    const runId = String(run["id"]);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    const early = await h.refused(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "gosi_contribution_schedule" },
    });
    expect(early).toMatchObject({ status: 409, error: "payroll_run_not_approved" });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    const out = await h.call(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "gosi_contribution_schedule" },
    });
    expect(out.kind).toBe("bytes");
    if (out.kind !== "bytes") return;
    expect(out.headers?.["content-type"]).toBe("text/csv; charset=utf-8");
    const text = new TextDecoder().decode(out.bodyBytes);
    expect(text.split("\r\n")[0]).toContain("Internal GOSI contribution schedule");
    expect(text).toContain("NOT a GOSI file or upload format");
    expect(text).toContain("1012345678");
    expect(text).toContain("10000.00");
    // The WPS transfer file, by contrast, still needs the employer facts.
    const wps = await h.refused(PAYROLL_PAYMENT_FILE_OPERATION_ID, { params: { id: runId } });
    expect(wps.error).toBe("payroll_employer_facts_unset");
  });

  it("serves NOSI for an Egyptian run with the national ID the payslip froze", async () => {
    const h = await harness("SAR");
    const emp = await h.employee(21);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "EG",
        nationality: "EG",
        hire_date: "2022-01-01",
        birth_date: "1990-01-01",
        jurisdiction_facts: {
          insurable: true,
          insuranceNumber: "12345678",
          nationalId: "29001010112345",
          taxRegistrationNumber: "123-456-789",
        },
      },
    });
    const basic = await h.component("basic", "earning", {
      taxable: true,
      insurable: true,
      basic: true,
    });
    await h.ok("employeePayComponent.create", {
      body: {
        profile_id: profile["id"],
        component_id: basic,
        amount: "10000.000",
        currency: "EGP",
        effective_from: "2026-01-01",
      },
    });
    const run = await h.ok("payrollRun.create", {
      body: {
        jurisdiction: "EG",
        pay_frequency: "monthly",
        period_start: "2026-12-01",
        period_end: "2026-12-31",
        pay_date: "2026-12-28",
      },
    });
    const runId = String(run["id"]);
    await h.ok("payrollRun.calculate", { params: { id: runId } });
    const [slip] = await h.list("Payslip");
    expect(slip!["filing_facts"]).toMatchObject({
      nationalId: "29001010112345",
      taxRegistrationNumber: "123456789",
      contributionBaseMinor: expect.any(Number),
    });
    await h.ok("payrollRun.approve", { params: { id: runId }, as: OFFICER_B });
    // A later correction to the profile does not rewrite the schedule.
    const profileId = String(profile["id"]);
    const stored = await h.get("PayrollProfile", profileId);
    await h.store.update(TENANT, "PayrollProfile", profileId, {
      jurisdiction_facts: {
        ...(stored["jurisdiction_facts"] as Record<string, unknown>),
        nationalId: "29001010112346",
      },
    });
    const out = await h.call(PAYROLL_PAYMENT_FILE_OPERATION_ID, {
      params: { id: runId },
      query: { format: "nosi_contribution_schedule" },
    });
    expect(out.kind).toBe("bytes");
    if (out.kind !== "bytes") return;
    const text = new TextDecoder().decode(out.bodyBytes);
    expect(text).toContain("Internal NOSI contribution schedule");
    expect(text).toContain("29001010112345");
    expect(text).not.toContain("29001010112346");
  });

  it("refuses a malformed Egyptian national ID on the profile, naming the field and never the value", async () => {
    const h = await harness("SAR");
    const emp = await h.employee(22);
    const out = await h.refused("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "EG",
        nationality: "EG",
        hire_date: "2022-01-01",
        jurisdiction_facts: { insurable: true, nationalId: "29013010112345" },
      },
    });
    expect(out.status).toBe(422);
    expect(JSON.stringify(out.body)).toContain("nationalId");
    expect(JSON.stringify(out.body)).not.toContain("29013010112345");
  });
});

describe("ADR-0653: an end-of-service settlement keeps the facts it was calculated from", () => {
  async function settled(h: Awaited<ReturnType<typeof harness>>, n: number) {
    const emp = await h.employee(n);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2016-01-01",
        jurisdiction_facts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2016-01-01",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
        bank_facts: { account: "SA4420000001234567891234" },
      },
    });
    const eos = await h.ok("gratuitySettlement.create", {
      body: {
        profile_id: profile["id"],
        termination_date: "2026-12-31",
        reason: "termination_by_employer",
        last_basic_monthly: "10000.000",
        last_monthly_wage: "12500.000",
        currency: "SAR",
      },
    });
    const id = String(eos["id"]);
    await h.ok("gratuitySettlement.calculate", { params: { id } });
    await h.ok("gratuitySettlement.approve", { params: { id }, as: OFFICER_B });
    return { id, profileId: String(profile["id"]) };
  }

  it("stores the snapshot, and the payment file reports the frozen identity after the profile changes", async () => {
    const h = await harness("SAR");
    const { id, profileId } = await settled(h, 30);
    const calculated = await h.get("GratuitySettlement", id);
    expect(calculated["calculation_facts"]).toMatchObject({
      v: 1,
      jurisdiction: "SA",
      currency: "SAR",
      employee: { jurisdictionFacts: { iqamaOrNationalId: "1012345678" } },
      award: { terminationDate: "2026-12-31", reason: "termination_by_employer" },
      filingFacts: { iqamaOrNationalId: "1012345678" },
    });
    // The snapshot is the server's: a client cannot write it.
    const write = await h.refused("gratuitySettlement.update", {
      params: { id },
      body: { calculation_facts: {} },
    });
    expect(write.status).toBe(422);

    const early = await h.refused(PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID, {
      params: { id },
    });
    expect(early).toMatchObject({ status: 409, error: "payroll_end_of_service_not_payable" });
    await h.ok("gratuitySettlement.post", { params: { id }, as: OFFICER_B });

    const stored = await h.get("PayrollProfile", profileId);
    await h.store.update(TENANT, "PayrollProfile", profileId, {
      jurisdiction_facts: {
        ...(stored["jurisdiction_facts"] as Record<string, unknown>),
        iqamaOrNationalId: "1099999999",
      },
    });
    const out = await h.call(PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID, {
      params: { id },
      query: { payDate: "2027-01-05" },
    });
    expect(out.kind).toBe("bytes");
    if (out.kind !== "bytes") return;
    const text = new TextDecoder().decode(out.bodyBytes);
    expect(text).toContain("SA4420000001234567891234");
    expect(text).toContain("1012345678");
    expect(text).not.toContain("1099999999");
    const bad = await h.refused(PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID, {
      params: { id },
      query: { payDate: "2027-02-30" },
    });
    expect(bad).toMatchObject({ status: 400, error: "invalid_request" });
  });

  it("refuses to post a settlement whose snapshot is missing or disagrees with its stamped award", async () => {
    const h = await harness("SAR");
    const missing = await settled(h, 31);
    await h.store.update(TENANT, "GratuitySettlement", missing.id, { calculation_facts: null });
    const none = await h.refused("gratuitySettlement.post", {
      params: { id: missing.id },
      as: OFFICER_B,
    });
    expect(none).toMatchObject({ status: 409, error: "payroll_end_of_service_facts_missing" });

    const h2 = await harness("SAR");
    const disagree = await settled(h2, 32);
    await h2.store.update(TENANT, "GratuitySettlement", disagree.id, { amount: "1.000" });
    const differs = await h2.refused("gratuitySettlement.post", {
      params: { id: disagree.id },
      as: OFFICER_B,
    });
    expect(differs).toMatchObject({ status: 409, error: "payroll_end_of_service_facts_disagree" });
    expect(await h2.list("JournalEntry")).toHaveLength(0);
  });

  it("builds a UAE SIF for a posted award, the award as variable income and the frozen person code", async () => {
    const h = await harness("AED");
    const current = await h.settingsStore.get(TENANT);
    await h.settingsStore.put(TENANT, {
      ...current,
      payroll: {
        employerFacts: {
          AE: { employerUniqueId: "0000000123456", employerBankRoutingCode: "802420101" },
        },
      },
    } as TenantSettings);
    const emp = await h.employee(34);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "AE",
        nationality: "IN",
        hire_date: "2018-01-01",
        jurisdiction_facts: {
          emirate: "dubai",
          pensionScheme: "none",
          pensionRegistrationDate: null,
          molPersonCode: "00915012345663",
        },
        bank_facts: { agentRoutingCode: "802420101", accountWithAgent: "AE250260001015023456701" },
      },
    });
    const eos = await h.ok("gratuitySettlement.create", {
      body: {
        profile_id: profile["id"],
        termination_date: "2026-12-31",
        reason: "termination_by_employer",
        last_basic_monthly: "10000.000",
        last_monthly_wage: "15000.000",
        currency: "AED",
      },
    });
    const id = String(eos["id"]);
    await h.ok("gratuitySettlement.calculate", { params: { id } });
    await h.ok("gratuitySettlement.approve", { params: { id }, as: OFFICER_B });
    await h.ok("gratuitySettlement.post", { params: { id }, as: OFFICER_B });
    const profileId = String(profile["id"]);
    const stored = await h.get("PayrollProfile", profileId);
    await h.store.update(TENANT, "PayrollProfile", profileId, {
      jurisdiction_facts: {
        ...(stored["jurisdiction_facts"] as Record<string, unknown>),
        molPersonCode: "00915012345699",
      },
    });
    const out = await h.call(PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID, {
      params: { id },
      query: { payDate: "2027-01-05" },
    });
    expect(out.kind).toBe("bytes");
    if (out.kind !== "bytes") return;
    const text = new TextDecoder().decode(out.bodyBytes);
    const amount = Number((await h.get("GratuitySettlement", id))["amount"]).toFixed(2);
    const edr = text.split("\n").find((l) => l.startsWith("EDR"));
    expect(edr).toBeDefined();
    expect(edr).toContain("00915012345663");
    expect(text).not.toContain("00915012345699");
    // Fixed income nothing, variable income the whole award.
    expect(edr).toContain(`,0.00,${amount},`);
  });

  it("pays an award posted before its facts were kept, from the amount it was posted at", async () => {
    const h = await harness("SAR");
    const { id } = await settled(h, 33);
    await h.ok("gratuitySettlement.post", { params: { id }, as: OFFICER_B });
    // An upgraded deployment: posted under the old binary, so no snapshot is stored.
    await h.store.update(TENANT, "GratuitySettlement", id, { calculation_facts: null });
    await h.ok("gratuitySettlement.pay", { params: { id }, as: OFFICER_B });
    const paid = await h.get("GratuitySettlement", id);
    expect(paid["status"]).toBe("paid");
    expect(await h.entryImbalance(String(paid["payment_entry_id"]))).toBe(0);
    // Its payment file still needs the facts the file reports, so it is refused by name.
    const file = await h.refused(PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID, {
      params: { id },
    });
    expect(file).toMatchObject({ status: 422, error: "payroll_filing_facts_missing" });
  });
});

describe("ADR-0661: a repayment in one currency, as an amount of another", () => {
  const rate = (text: string) => {
    const [i, f = ""] = text.split(".");
    return { negative: false, units: BigInt(`${i}${f}`), scale: f.length };
  };
  it("converts exactly through the functional currency and rounds half away from zero to the minor unit", () => {
    // 100.00 EUR at 1.08 USD, a riyal at 0.27 USD: 400.00 SAR.
    expect(
      crossCurrencyRepaymentUnits({
        units: 100_000n,
        cashRate: rate("1.08"),
        settlementRate: rate("0.27"),
        quantum: 10n,
      }),
    ).toBe(400_000n);
    // 1.00 EUR at 1.0 against 0.3: 3.3333… SAR → 3.33; 2.00 → 6.6666… → 6.67.
    expect(
      crossCurrencyRepaymentUnits({
        units: 1_000n,
        cashRate: rate("1.0"),
        settlementRate: rate("0.3"),
        quantum: 10n,
      }),
    ).toBe(3_330n);
    expect(
      crossCurrencyRepaymentUnits({
        units: 2_000n,
        cashRate: rate("1.0"),
        settlementRate: rate("0.3"),
        quantum: 10n,
      }),
    ).toBe(6_670n);
    // Into a three-decimal currency: 1 fils.
    expect(
      crossCurrencyRepaymentUnits({
        units: 1_000n,
        cashRate: rate("1.0"),
        settlementRate: rate("3.0"),
        quantum: 1n,
      }),
    ).toBe(333n);
    expect(() =>
      crossCurrencyRepaymentUnits({
        units: 0n,
        cashRate: rate("1.0"),
        settlementRate: rate("1.0"),
        quantum: 10n,
      }),
    ).toThrow(RangeError);
  });
});

describe("ADR-0655: how much of the receivable's functional amount a repayment clears", () => {
  it("clears in proportion, rounded half away from zero, and the rest exactly on the last repayment", () => {
    // 1,000.000 owed, carried at 266.670 functional; cents of the functional currency are 10.
    const q = 10n;
    const first = repaymentReceivableClearing({
      remainingFunctional: 266_670n,
      outstanding: 1_000_000n,
      units: 333_330n,
      quantum: q,
    });
    expect(first).toBe(88_890n);
    const last = repaymentReceivableClearing({
      remainingFunctional: 266_670n - first,
      outstanding: 1_000_000n - 333_330n,
      units: 666_670n,
      quantum: q,
    });
    expect(first + last).toBe(266_670n);
    expect(
      repaymentReceivableClearing({
        remainingFunctional: -15n,
        outstanding: 2n,
        units: 1n,
        quantum: 10n,
      }),
    ).toBe(-10n);
  });
});

describe("ADR-0655: a pay component names the directorship its earnings are for", () => {
  async function gbProfile(
    h: Awaited<ReturnType<typeof harness>>,
    facts: Record<string, unknown>,
  ): Promise<string> {
    const emp = await h.employee(1);
    const profile = await h.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "GB",
        nationality: "GB",
        hire_date: "2024-01-15",
        jurisdiction_facts: { ...GB_FACTS, ...facts },
      },
    });
    return String(profile["id"]);
  }
  const EARNING = { taxable: true, insurable: true, pensionable: false, basic: false };
  async function payment(
    h: Awaited<ReturnType<typeof harness>>,
    profileId: string,
    componentId: string,
    amount: string,
    directorship?: number,
  ): Promise<void> {
    await h.ok("employeePayComponent.create", {
      body: {
        profile_id: profileId,
        component_id: componentId,
        amount,
        currency: "GBP",
        effective_from: "2026-01-01",
        ...(directorship === undefined ? {} : { directorship }),
      },
    });
  }
  async function calculatedSlip(h: Awaited<ReturnType<typeof harness>>): Promise<EntityRecord> {
    const run = await h.ok("payrollRun.create", {
      body: {
        jurisdiction: "GB",
        pay_frequency: "monthly",
        period_start: "2026-04-06",
        period_end: "2026-05-05",
        pay_date: "2026-04-25",
      },
    });
    await h.ok("payrollRun.calculate", { params: { id: String(run["id"]) } });
    const [slip] = await h.list("Payslip");
    return slip!;
  }

  it("refuses former directorship earnings entered under an ordinary code, so CA44 paragraph 35 decides them", async () => {
    const h = await harness("GBP");
    const profileId = await gbProfile(h, {
      director: true,
      directorships: [{ until: "2026-03-31" }],
    });
    const basic = await h.component("basic", "earning", { ...EARNING, basic: true });
    const bonus = await h.component("bonus", "earning", EARNING);
    await payment(h, profileId, basic, "3000.000");
    await payment(h, profileId, bonus, "5000.000", 1);
    const slip = await calculatedSlip(h);
    expect(slip).toMatchObject({
      status: "refused",
      refusal_code: "former_directorship_earnings_uncoded",
    });
  });

  it("refuses a line naming a directorship the facts do not list", async () => {
    const h = await harness("GBP");
    const profileId = await gbProfile(h, { director: true, directorSince: "2020-01-01" });
    const basic = await h.component("basic", "earning", { ...EARNING, basic: true });
    await payment(h, profileId, basic, "3000.000", 2);
    expect(await calculatedSlip(h)).toMatchObject({
      status: "refused",
      refusal_code: "directorship_span_unknown",
    });
  });

  it("calculates a line naming the directorship it is paid under exactly as one naming none", async () => {
    const h = await harness("GBP");
    const profileId = await gbProfile(h, { director: true, directorSince: "2020-01-01" });
    const basic = await h.component("basic", "earning", { ...EARNING, basic: true });
    await payment(h, profileId, basic, "3000.000", 1);
    const slip = await calculatedSlip(h);
    expect(slip["status"]).toBe("calculated");
  });

  it("refuses at writing a directorship on a deduction, or on a country that reads none", async () => {
    const h = await harness("GBP");
    const profileId = await gbProfile(h, { director: true, directorSince: "2020-01-01" });
    const loan = await h.component("staff_loan", "deduction", {});
    const deduction = await h.refused("employeePayComponent.create", {
      body: {
        profile_id: profileId,
        component_id: loan,
        amount: "10.000",
        currency: "GBP",
        effective_from: "2026-01-01",
        directorship: 1,
      },
    });
    expect(deduction).toMatchObject({
      status: 422,
      error: "payroll_component_directorship_invalid",
    });

    const sa = await harness("SAR");
    const emp = await sa.employee(2);
    const saProfile = await sa.ok("payrollProfile.create", {
      body: {
        employee_id: emp,
        jurisdiction: "SA",
        nationality: "SA",
        hire_date: "2016-01-01",
        jurisdiction_facts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2016-01-01",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
      },
    });
    const saBasic = await sa.component("basic", "earning", { ...EARNING, basic: true });
    const gulf = await sa.refused("employeePayComponent.create", {
      body: {
        profile_id: saProfile["id"],
        component_id: saBasic,
        amount: "8000.000",
        currency: "SAR",
        effective_from: "2026-01-01",
        directorship: 1,
      },
    });
    expect(gulf).toMatchObject({ status: 422, error: "payroll_component_directorship_invalid" });
  });
});

describe("the console offers a settlement's payment file only where one exists (ADR-0661)", () => {
  it("names exactly the countries whose module settles an award and writes a transfer file", () => {
    // The console cannot import @crossengin/payroll, so its list is a copy: read it as text and
    // compare it with the modules, in both directions.
    const path = fileURLToPath(
      new URL("../../../apps/operate-web/lib/payroll.ts", import.meta.url),
    );
    const text = readFileSync(path, "utf8");
    const match = /END_OF_SERVICE_PAYMENT_FILE_JURISDICTIONS:[^=]*=\s*\[([^\]]*)\]/.exec(text);
    expect(match).not.toBeNull();
    const consoleList = [...(match?.[1] ?? "").matchAll(/"([A-Z]{2})"/g)].map((m) => m[1]).sort();
    const modules = Object.entries(PAYROLL_MODULES)
      .filter(([, m]) => m.endOfService !== undefined && m.paymentFile !== undefined)
      .map(([code]) => code)
      .sort();
    expect(modules.length).toBeGreaterThan(0);
    expect(consoleList).toEqual(modules);
  });
});
