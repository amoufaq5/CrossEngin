import { principalUserId } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { computeClassifiedFieldRedaction, rbacCheck, type Principal } from "@crossengin/auth";
import {
  PAYROLL_JURISDICTIONS,
  PAYROLL_MODULES,
  PayrollRefusal,
  PAY_LINE_KINDS,
  PAYROLL_LIABILITIES,
  type PaymentFileEntry,
  type PayrollEmployeeFacts,
  type PayrollFilingEntry,
  type PayLineKind,
  type PayrollLiability,
  type PayrollJurisdiction,
} from "@crossengin/payroll";

import { frozenEmployee, readSettlementFacts } from "./end-of-service-facts.js";
import { authPrincipal, type HandlerContext } from "./handlers.js";
import {
  minorUnitsOf,
  payrollPeriodFor,
  PAYROLL_ENTITY,
  type PayrollSignInDirectory,
} from "./payroll.js";
import type { EntityRecord, EntityStore } from "./store.js";

/**
 * Two payroll documents (ADR-0606), each a route rather than an entity read because each spans a
 * run's records.
 *
 * `GET /v1/payroll/runs/{id}/payment-file` is the salary transfer file a bank takes — the Saudi WPS
 * wages file, the Emirati WPS SIF — built by the jurisdiction's module from an approved run's
 * payslips, its employees' bank facts and the employer facts in the company's
 * `payroll.employerFacts`, and the UK Bacs Standard 18 credit file (ADR-0618). A jurisdiction whose
 * module has no file (Egypt) is refused by name. `?format=<name>` asks instead for one of the
 * module's other documents (the UK `rti_fps`, the run's RTI Full Payment Submission, ADR-0618):
 * a document to download, never something sent anywhere. The file carries every employee's net
 * pay and account, so it is served only to a caller who may read **all** of those fields — never a
 * file with some silently dropped (ADR-0488's rule). A filing's identity facts (National Insurance
 * number, birth date, address) come from the payroll profile, which the same rule already requires
 * be read in full; the employee's name is taken as the transfer file takes it. The facts a filing
 * reports the payment under (tax code, NI letter, RTI facts) are the ones the payslip froze at
 * calculation (ADR-0625), and each entered line's stored tax and NI treatment goes with it.
 *
 * `GET /v1/payroll/payslips/{id}/document` is one payslip as its printable view shows it: the
 * payslip, its lines, whose it is and the rule set behind it. Payroll staff read any payslip they
 * may read in full; the employee reads their own — the profile's `user_id` is their sign-in — once
 * the run is posted, and only that: a calculated payslip is not yet a fact to show anybody but the
 * people checking it. The link is re-checked on that read (ADR-0635): the sign-in's own email must
 * still be the employee's work or personal email, as it had to be when the profile was linked
 * (ADR-0617). A sign-in's email can change in `meta.users` (an identity provider renaming a person
 * through SCIM is the one writer), and that write is platform-wide and blind to every company's
 * payroll, so it is not refused there; the payslip is withheld here instead, by name, until payroll
 * updates the employee's email or the profile's sign-in.
 */
export const PAYROLL_PAYMENT_FILE_OPERATION_ID = "payroll.runs.payment_file";
export const PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID = "payroll.payslips.document";

export interface PayrollHandlerContext {
  readonly ctx: HandlerContext;
  readonly store: EntityStore;
  readonly clock?: { now(): Date };
  /**
   * Where the employee's own read re-checks their sign-in (ADR-0635); the same directory a profile's
   * link is checked against when it is made. Absent, no profile can name a sign-in, so an own read
   * cannot arise; one that does is refused 503 rather than served unchecked.
   */
  readonly signIns?: PayrollSignInDirectory;
}

/** An address as a sign-in compares it: trimmed and case-folded. */
function foldEmail(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim().toLowerCase() : null;
}

/**
 * Whether the caller's own sign-in still links them to the employee (ADR-0635): an active member of
 * this company whose email is the employee's work or personal email. Null when it does; the refusal
 * otherwise. Never says what the sign-in's email or the employee's emails are.
 */
async function ownLinkRefusal(
  input: PayrollHandlerContext,
  tenantId: string,
  userId: string,
  employee: EntityRecord | null,
): Promise<HandlerOutput | null> {
  if (input.signIns === undefined) {
    return json(503, {
      error: "payroll_user_unverifiable",
      detail:
        "this deployment has no directory of sign-ins to re-check that this payslip's profile is linked to you",
    });
  }
  let signIn;
  try {
    signIn = await input.signIns(tenantId, userId.toLowerCase());
  } catch {
    return json(503, {
      error: "payroll_user_unverifiable",
      detail:
        "your sign-in could not be looked up just now to show this payslip as yours; try again",
    });
  }
  const email = foldEmail(signIn?.email);
  const employeeEmails = [
    foldEmail(employee?.["work_email"]),
    foldEmail(employee?.["personal_email"]),
  ];
  if (
    signIn === null ||
    signIn.membership !== "active" ||
    email === null ||
    !employeeEmails.includes(email)
  ) {
    return json(403, {
      error: "payroll_user_link_stale",
      detail:
        "this payslip's payroll profile is linked to your sign-in, but your sign-in's email is no longer the employee's work or personal email, so it is not shown as yours; ask payroll to update the employee's email or the profile's sign-in",
    });
  }
  return null;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function s(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

function isJurisdiction(v: unknown): v is PayrollJurisdiction {
  return typeof v === "string" && (PAYROLL_JURISDICTIONS as readonly string[]).includes(v);
}

function canRead(
  ctx: HandlerContext,
  p: Principal,
  entity: string,
  record: EntityRecord | null,
): boolean {
  return rbacCheck({
    principal: p,
    permissions: ctx.permissions,
    roles: ctx.roles,
    entity,
    operation: "read",
    ...(record !== null ? { record } : {}),
    ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
  }).allowed;
}

function readsInFull(
  ctx: HandlerContext,
  p: Principal,
  entity: string,
  record: EntityRecord,
): boolean {
  const classified = ctx.classifiedFields?.get(entity) ?? [];
  if (classified.length === 0) return true;
  const r = computeClassifiedFieldRedaction(
    p,
    ctx.permissions[entity] ?? {},
    ctx.roles,
    classified,
    ctx.policyForEntity?.(entity),
    {
      entity,
      record,
      ...(ctx.abacEvaluator !== undefined ? { evaluator: ctx.abacEvaluator } : {}),
    },
  );
  return r.redacted.length === 0;
}

async function linesOf(
  store: EntityStore,
  tenantId: string,
  payslipId: string,
): Promise<EntityRecord[]> {
  const page = await store.listPage(tenantId, PAYROLL_ENTITY.line, {
    limit: 500,
    cursor: null,
    sort: [],
    filters: [{ field: "payslip_id", op: "eq", value: payslipId }],
  });
  return page.records
    .filter((l) => s(l, "payslip_id") === payslipId)
    .sort((a, b) => Number(a["line_number"] ?? 0) - Number(b["line_number"] ?? 0));
}

function displayName(employee: EntityRecord | null): string {
  return [s(employee, "given_name"), s(employee, "family_name")]
    .filter((v) => v !== null)
    .join(" ");
}

function safeName(v: string): string {
  return v.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function buildPayrollPaymentFileHandler(input: PayrollHandlerContext): Handler {
  const { ctx, store } = input;
  return async ({ principal, params, request }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const p = authPrincipal(principal, ctx.principalRoles);
    const id = params["id"];
    if (id === undefined || id === "")
      return json(400, { error: "invalid_request", detail: "a payroll run id is required" });
    const rawFormat = request.query["format"];
    if (Array.isArray(rawFormat))
      return json(400, { error: "invalid_request", detail: "give the format once" });
    const format = rawFormat === undefined || rawFormat === "" ? null : rawFormat;
    if (!canRead(ctx, p, PAYROLL_ENTITY.run, null)) {
      return json(403, {
        error: "forbidden",
        detail: "a salary transfer file needs the right to read payroll runs",
      });
    }
    const run = await store.get(tenantId, PAYROLL_ENTITY.run, id);
    if (run === null || !canRead(ctx, p, PAYROLL_ENTITY.run, run))
      return json(404, { error: "not_found", detail: "no such payroll run" });
    const status = s(run, "status");
    if (status !== "approved" && status !== "posted" && status !== "paid") {
      return json(409, {
        error: "payroll_run_not_approved",
        detail: `a salary transfer file is built from an approved run, and this run is ${status ?? "unknown"}`,
      });
    }
    const jurisdiction = run["jurisdiction"];
    if (!isJurisdiction(jurisdiction))
      return json(409, {
        error: "payroll_jurisdiction_invalid",
        detail: "the run names no payroll jurisdiction",
      });
    const module = PAYROLL_MODULES[jurisdiction];
    const filing = format === null ? null : (module.filings?.[format] ?? null);
    if (format !== null && filing === null) {
      const formats = Object.keys(module.filings ?? {});
      return json(400, {
        error: "payroll_file_format_unknown",
        detail:
          formats.length === 0
            ? `${jurisdiction} payroll has no document besides the payment file; ask without a format`
            : `${jurisdiction} payroll's documents besides the payment file are: ${formats.join(", ")}`,
        formats,
      });
    }
    const paymentFile = module.paymentFile;
    if (format === null && paymentFile === undefined) {
      return json(409, {
        error: "payroll_payment_file_not_supported",
        detail: `${jurisdiction} payroll has no salary transfer file in this build; pay the run's net amounts through your bank`,
      });
    }
    const settings = ctx.settingsStore !== undefined ? await ctx.settingsStore.get(tenantId) : {};
    // An internal schedule reads no employer facts (ADR-0653); every other document does.
    const needsEmployerFacts =
      format === null || !(module.filingsWithoutEmployerFacts ?? []).includes(format);
    const employerFacts =
      settings.payroll?.employerFacts?.[jurisdiction] ?? (needsEmployerFacts ? undefined : {});
    if (employerFacts === undefined) {
      return json(422, {
        error: "payroll_employer_facts_unset",
        detail: `set payroll.employerFacts.${jurisdiction} in the company settings to the employer facts the ${jurisdiction} transfer file carries`,
      });
    }
    const slips = await store.listPage(tenantId, PAYROLL_ENTITY.payslip, {
      limit: 5_001,
      cursor: null,
      sort: [],
      filters: [{ field: "run_id", op: "eq", value: id }],
    });
    if (slips.nextCursor !== null) {
      return json(409, {
        error: "payroll_run_too_large",
        detail: "this run has more payslips than one transfer file is built from",
      });
    }
    const payslips = slips.records.filter(
      (r) => s(r, "run_id") === id && s(r, "status") !== "refused",
    );
    const currency = s(run, "currency") ?? module.currency;
    const entries: PaymentFileEntry[] = [];
    const filingEntries: PayrollFilingEntry[] = [];
    for (const slip of payslips) {
      if (!readsInFull(ctx, p, PAYROLL_ENTITY.payslip, slip)) return needsFullRead();
      const profile = await store.get(
        tenantId,
        PAYROLL_ENTITY.profile,
        s(slip, "profile_id") ?? "",
      );
      if (profile === null)
        return json(409, {
          error: "payroll_profile_missing",
          detail: "a payslip of this run names a payroll profile that no longer exists",
        });
      if (!readsInFull(ctx, p, PAYROLL_ENTITY.profile, profile)) return needsFullRead();
      const employee = await store.get(
        tenantId,
        PAYROLL_ENTITY.employee,
        s(slip, "employee_id") ?? "",
      );
      const lines = await linesOf(store, tenantId, String(slip["id"]));
      if (lines.some((l) => !readsInFull(ctx, p, PAYROLL_ENTITY.line, l))) return needsFullRead();
      const minor = (v: unknown): number => minorUnitsOf(v, currency) ?? 0;
      const earnings = lines.filter((l) => s(l, "kind") === "earning");
      const basic = earnings
        .filter((l) => l["basic"] === true)
        .reduce((a, l) => a + minor(l["amount"]), 0);
      const gross = minor(slip["gross"]);
      const net = minor(slip["net"]);
      const housing = earnings
        .filter((l) => (s(l, "code") ?? "").startsWith("housing"))
        .reduce((a, l) => a + minor(l["amount"]), 0);
      const bankFacts: Record<string, unknown> = {
        ...(typeof profile["bank_facts"] === "object" && profile["bank_facts"] !== null
          ? (profile["bank_facts"] as Record<string, unknown>)
          : {}),
      };
      // The Saudi file reports the housing allowance apart; it is a fact of this payslip, not of the account.
      if (jurisdiction === "SA") bankFacts["housingAllowanceMinor"] = housing;
      const employeeFacts: PayrollEmployeeFacts = {
        employeeId: String(profile["employee_id"] ?? profile["id"]),
        jurisdiction,
        nationality: s(profile, "nationality") ?? "",
        birthDate: s(profile, "birth_date"),
        hireDate: s(profile, "hire_date") ?? "",
        terminationDate: s(profile, "termination_date"),
        jurisdictionFacts:
          typeof profile["jurisdiction_facts"] === "object" &&
          profile["jurisdiction_facts"] !== null
            ? (profile["jurisdiction_facts"] as Record<string, unknown>)
            : {},
      };
      // The facts as they were at calculation; a payslip from before they were kept has none, and a
      // filing or a transfer file that reports the worker's identity refuses it by name rather than
      // reading the employee's current facts (ADR-0625, ADR-0643).
      const filingFacts =
        typeof slip["filing_facts"] === "object" &&
        slip["filing_facts"] !== null &&
        !Array.isArray(slip["filing_facts"])
          ? (slip["filing_facts"] as Record<string, unknown>)
          : null;
      if (filing !== null) {
        const ytd = slip["year_to_date"];
        const figures =
          typeof ytd === "object" &&
          ytd !== null &&
          (ytd as { taxYear?: unknown }).taxYear === (s(run, "tax_year") ?? derivedTaxYear(run)) &&
          typeof (ytd as { figures?: unknown }).figures === "object" &&
          (ytd as { figures?: unknown }).figures !== null
            ? (ytd as { figures: Record<string, unknown> }).figures
            : {};
        filingEntries.push({
          employee: employeeFacts,
          givenName: s(employee, "given_name") ?? "",
          familyName: s(employee, "family_name") ?? "",
          grossMinor: gross,
          netMinor: net,
          lines: lines.map((l) => ({
            code: s(l, "code") ?? "",
            kind: lineKind(l["kind"]),
            amountMinor: minor(l["amount"]),
            statutory: l["statutory"] === true,
            liability: lineLiability(l["liability"]),
            treatment: lineTreatment(l),
          })),
          yearToDate: Object.fromEntries(
            Object.entries(figures).filter(
              (e): e is [string, number] => typeof e[1] === "number" && Number.isSafeInteger(e[1]),
            ),
          ),
          filingFacts,
        });
      }
      entries.push({
        employee: employeeFacts,
        displayName: displayName(employee),
        netMinor: net,
        basicMinor: basic,
        allowancesMinor: gross - basic,
        deductionsMinor: gross - net,
        daysOnLeave: 0,
        bankFacts,
        filingFacts,
      });
    }
    const start = s(run, "period_start") ?? "";
    const end = s(run, "period_end") ?? "";
    const payDate = s(run, "pay_date") ?? "";
    const frequency = (s(run, "pay_frequency") ?? "monthly") as "monthly";
    const derived = payrollPeriodFor(jurisdiction, frequency, start, payDate);
    const period = {
      frequency,
      periodStart: start,
      periodEnd: end,
      payDate,
      taxYear: s(run, "tax_year") ?? derived.taxYear,
      periodNumber:
        typeof run["period_number"] === "number" ? run["period_number"] : derived.periodNumber,
    };
    const createdAt = (input.clock?.now() ?? new Date()).toISOString();
    let file;
    try {
      const common = {
        period,
        currency,
        employerFacts: employerFacts as Record<string, unknown>,
        createdAt,
      };
      if (filing !== null) file = filing({ ...common, entries: filingEntries });
      else if (paymentFile !== undefined) file = paymentFile({ ...common, entries });
      else throw new Error("unreachable: no payment file and no filing");
    } catch (e) {
      if (!(e instanceof PayrollRefusal)) throw e;
      return json(422, { error: `payroll_${e.code}`, detail: e.message });
    }
    return {
      kind: "bytes",
      status: 200,
      headers: {
        "content-type": file.mediaType,
        "content-disposition": `attachment; filename="${safeName(file.fileName)}"`,
        "cache-control": "no-store",
        "x-crossengin-payroll-format": file.format,
        // The IRmark a person reads (base 32) for a document that carries one (ADR-0653).
        ...(file.irmark !== undefined ? { "x-crossengin-irmark": file.irmark.base32 } : {}),
      },
      bodyBytes: new TextEncoder().encode(file.content),
    };
  };
}

function derivedTaxYear(run: EntityRecord): string | null {
  const jurisdiction = run["jurisdiction"];
  const start = s(run, "period_start");
  const payDate = s(run, "pay_date");
  if (!isJurisdiction(jurisdiction) || start === null || payDate === null) return null;
  const frequency = (s(run, "pay_frequency") ?? "monthly") as "monthly";
  return payrollPeriodFor(jurisdiction, frequency, start, payDate).taxYear;
}

function lineKind(v: unknown): PayLineKind {
  return typeof v === "string" && (PAY_LINE_KINDS as readonly string[]).includes(v)
    ? (v as PayLineKind)
    : "information";
}

function lineLiability(v: unknown): PayrollLiability | null {
  return typeof v === "string" && (PAYROLL_LIABILITIES as readonly string[]).includes(v)
    ? (v as PayrollLiability)
    : null;
}

/** An entered line's stored tax and NI treatment; `null` for a statutory line or one stored before it was kept. */
function lineTreatment(l: EntityRecord): { taxable: boolean; insurable: boolean } | null {
  return typeof l["taxable"] === "boolean" && typeof l["insurable"] === "boolean"
    ? { taxable: l["taxable"], insurable: l["insurable"] }
    : null;
}

function needsFullRead(): HandlerOutput {
  return json(403, {
    error: "payroll_file_needs_full_read",
    detail:
      "a salary transfer file carries every employee's net pay and account, and this role may not read all of them",
  });
}

/** Payslip states an employee may see their own payslip in: once the run is posted. */
const SELF_VISIBLE = new Set(["posted", "paid"]);

export function buildPayslipDocumentHandler(input: PayrollHandlerContext): Handler {
  const { ctx, store } = input;
  return async ({ principal, params }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const id = params["id"];
    if (id === undefined || id === "")
      return json(400, { error: "invalid_request", detail: "a payslip id is required" });
    const p = authPrincipal(principal, ctx.principalRoles);
    const slip = await store.get(tenantId, PAYROLL_ENTITY.payslip, id);
    const notFound = json(404, { error: "not_found", detail: "no such payslip" });
    if (slip === null) return notFound;
    const profile = await store.get(tenantId, PAYROLL_ENTITY.profile, s(slip, "profile_id") ?? "");
    const lines = await linesOf(store, tenantId, id);
    const self = principalUserId(principal);
    const isOwn =
      self !== null &&
      profile !== null &&
      s(profile, "user_id")?.toLowerCase() === self.toLowerCase();
    const staff = canRead(ctx, p, PAYROLL_ENTITY.payslip, slip);
    if (staff) {
      if (
        !readsInFull(ctx, p, PAYROLL_ENTITY.payslip, slip) ||
        lines.some((l) => !readsInFull(ctx, p, PAYROLL_ENTITY.line, l))
      ) {
        return json(403, {
          error: "payroll_payslip_needs_full_read",
          detail: "a payslip shows every pay figure, and this role may not read all of them",
        });
      }
    } else if (!isOwn || !SELF_VISIBLE.has(s(slip, "status") ?? "")) {
      return notFound;
    }
    const employee = await store.get(
      tenantId,
      PAYROLL_ENTITY.employee,
      s(slip, "employee_id") ?? "",
    );
    if (!staff) {
      const stale = await ownLinkRefusal(input, tenantId, self ?? "", employee);
      if (stale !== null) return stale;
    }
    const run = await store.get(tenantId, PAYROLL_ENTITY.run, s(slip, "run_id") ?? "");
    const settings = ctx.settingsStore !== undefined ? await ctx.settingsStore.get(tenantId) : {};
    const jurisdiction = run?.["jurisdiction"];
    const ruleSet = isJurisdiction(jurisdiction)
      ? (PAYROLL_MODULES[jurisdiction].ruleSets.find((r) => r.id === s(slip, "rule_set_id")) ??
        null)
      : null;
    const pick = (r: EntityRecord, fields: readonly string[]): Record<string, unknown> =>
      Object.fromEntries(fields.filter((f) => r[f] !== undefined).map((f) => [f, r[f]]));
    return json(200, {
      payslip: pick(slip, [
        "id",
        "status",
        "refusal_code",
        "refusal_detail",
        "rule_set_id",
        "rule_set_verified",
        "currency",
        "gross",
        "deductions_total",
        "net",
        "employer_cost",
        "tax_year",
        "period_start",
        "period_end",
        "pay_date",
        "year_to_date",
        "warnings",
        "paid_at",
      ]),
      lines: lines.map((l) =>
        pick(l, [
          "line_number",
          "code",
          "label",
          "kind",
          "amount",
          "currency",
          "statutory",
          "liability",
          "basis",
        ]),
      ),
      run: run === null ? null : pick(run, ["id", "run_number", "jurisdiction", "status"]),
      employee: {
        name: displayName(employee),
        employeeNumber: s(employee, "employee_number"),
      },
      company: { name: settings.company?.legalName ?? settings.company?.name ?? null },
      ruleSet:
        ruleSet === null
          ? null
          : {
              id: ruleSet.id,
              verified: ruleSet.verified,
              effectiveFrom: ruleSet.effectiveFrom,
              sources: ruleSet.sources.map((src) => ({ title: src.title, url: src.url })),
            },
      viewer: staff ? "payroll_staff" : "employee",
    });
  };
}

/**
 * `GET /v1/payroll/end-of-service/{id}/payment-file` (ADR-0653): the salary transfer file that pays a
 * posted end-of-service award — the Saudi WPS wages file or the Emirati SIF, as for a run, with one
 * entry. The identity it reports (the WPS `[MOL-ID]`, the SIF person code) and the employee facts it
 * carries are the ones the settlement froze at calculation (`calculation_facts`), never the profile's
 * current ones; only the bank account is read as it is now, because a transfer pays the account the
 * money should reach today. The award is reported as allowances (other earnings), not basic wage,
 * because it is not a month's wage. `?payDate=YYYY-MM-DD` is the value date (default today); the
 * period is the termination month up to the termination date.
 *
 * Served for a `posted` award (owed) or a `paid` one (to re-download), and only to a caller who may
 * read the settlement and the profile in full.
 */
export const PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID =
  "payroll.end_of_service.payment_file";

const SETTLEMENT_PAYABLE = new Set(["posted", "paid"]);

export function buildEndOfServicePaymentFileHandler(input: PayrollHandlerContext): Handler {
  const { ctx, store } = input;
  return async ({ principal, params, request }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const p = authPrincipal(principal, ctx.principalRoles);
    const id = params["id"];
    if (id === undefined || id === "")
      return json(400, { error: "invalid_request", detail: "a settlement id is required" });
    const rawPayDate = request.query["payDate"];
    if (Array.isArray(rawPayDate))
      return json(400, { error: "invalid_request", detail: "give the payDate once" });
    if (rawPayDate !== undefined && rawPayDate !== "" && !isCalendarDate(rawPayDate)) {
      return json(400, { error: "invalid_request", detail: "payDate must be a YYYY-MM-DD date" });
    }
    if (!canRead(ctx, p, PAYROLL_ENTITY.endOfService, null)) {
      return json(403, {
        error: "forbidden",
        detail: "an end of service payment file needs the right to read settlements",
      });
    }
    const settlement = await store.get(tenantId, PAYROLL_ENTITY.endOfService, id);
    if (settlement === null || !canRead(ctx, p, PAYROLL_ENTITY.endOfService, settlement))
      return json(404, { error: "not_found", detail: "no such end of service settlement" });
    const status = s(settlement, "status");
    if (!SETTLEMENT_PAYABLE.has(status ?? "")) {
      return json(409, {
        error: "payroll_end_of_service_not_payable",
        detail: `an end of service payment file is built for a posted award, and this settlement is ${status ?? "unknown"}`,
      });
    }
    if (!readsInFull(ctx, p, PAYROLL_ENTITY.endOfService, settlement)) return needsFullRead();
    const frozen = readSettlementFacts(settlement["calculation_facts"]);
    if (!frozen.ok) {
      return frozen.why === "absent"
        ? json(422, {
            error: "payroll_filing_facts_missing",
            detail:
              "this settlement was calculated before its facts were kept, and the payment file reports the identity the award was calculated under; reverse it and settle again",
          })
        : json(422, {
            error: "payroll_payment_facts_invalid",
            detail: `this settlement's calculation facts are unreadable at ${frozen.paths.slice(0, 10).join(", ")}`,
          });
    }
    const facts = frozen.facts;
    const module = PAYROLL_MODULES[facts.jurisdiction];
    if (module.paymentFile === undefined) {
      return json(409, {
        error: "payroll_payment_file_not_supported",
        detail: `${facts.jurisdiction} payroll has no salary transfer file in this build; pay the award through your bank`,
      });
    }
    const settings = ctx.settingsStore !== undefined ? await ctx.settingsStore.get(tenantId) : {};
    const employerFacts = settings.payroll?.employerFacts?.[facts.jurisdiction];
    if (employerFacts === undefined) {
      return json(422, {
        error: "payroll_employer_facts_unset",
        detail: `set payroll.employerFacts.${facts.jurisdiction} in the company settings to the employer facts the ${facts.jurisdiction} transfer file carries`,
      });
    }
    const profile = await store.get(
      tenantId,
      PAYROLL_ENTITY.profile,
      s(settlement, "profile_id") ?? "",
    );
    if (profile === null)
      return json(409, {
        error: "payroll_profile_missing",
        detail: "the settlement names a payroll profile that no longer exists",
      });
    if (!readsInFull(ctx, p, PAYROLL_ENTITY.profile, profile)) return needsFullRead();
    const employee = await store.get(
      tenantId,
      PAYROLL_ENTITY.employee,
      s(profile, "employee_id") ?? "",
    );
    const amount = facts.award.amountMinor;
    const bankFacts: Record<string, unknown> = {
      ...(typeof profile["bank_facts"] === "object" && profile["bank_facts"] !== null
        ? (profile["bank_facts"] as Record<string, unknown>)
        : {}),
    };
    // The award is no month's housing allowance (the Saudi file reports that apart) and no fixed
    // salary (the UAE SIF's fixed/variable split): it goes as other income in both.
    if (facts.jurisdiction === "SA") bankFacts["housingAllowanceMinor"] = 0;
    if (facts.jurisdiction === "AE") bankFacts["variableIncomeMinor"] = amount;
    const now = input.clock?.now() ?? new Date();
    const payDate =
      rawPayDate === undefined || rawPayDate === "" ? now.toISOString().slice(0, 10) : rawPayDate;
    const termination = facts.award.terminationDate;
    const periodStart = `${termination.slice(0, 7)}-01`;
    const derived = payrollPeriodFor(facts.jurisdiction, "monthly", periodStart, payDate);
    let file;
    try {
      file = module.paymentFile({
        period: {
          frequency: "monthly",
          periodStart,
          periodEnd: termination,
          payDate,
          taxYear: derived.taxYear,
          periodNumber: derived.periodNumber,
        },
        currency: facts.currency,
        employerFacts: employerFacts as Record<string, unknown>,
        entries: [
          {
            employee: frozenEmployee(facts),
            displayName: displayName(employee),
            netMinor: amount,
            basicMinor: 0,
            allowancesMinor: amount,
            deductionsMinor: 0,
            daysOnLeave: 0,
            bankFacts,
            filingFacts: facts.filingFacts,
          },
        ],
        createdAt: now.toISOString(),
      });
    } catch (e) {
      if (!(e instanceof PayrollRefusal)) throw e;
      return json(422, { error: `payroll_${e.code}`, detail: e.message });
    }
    return {
      kind: "bytes",
      status: 200,
      headers: {
        "content-type": file.mediaType,
        "content-disposition": `attachment; filename="${safeName(`EOS-${id}-${file.fileName}`)}"`,
        "cache-control": "no-store",
        "x-crossengin-payroll-format": file.format,
      },
      bodyBytes: new TextEncoder().encode(file.content),
    };
  };
}

function isCalendarDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m === null) return false;
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return t.toISOString().slice(0, 10) === v;
}
