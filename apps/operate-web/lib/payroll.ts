// Payroll (ADR-0606): the routes the console's payroll pages read beyond the entity routes — the
// salary transfer file and a payslip's printable document. Every figure on screen comes from the
// server's answer, after the server's own access checks.

import type { MessageKey } from "@/lib/i18n";
import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export const PAYROLL_RUN_SLUG = "payroll-runs";
export const PAYSLIP_SLUG = "payslips";
export const PAYROLL_PROFILE_SLUG = "payroll-profiles";
export const PAY_COMPONENT_SLUG = "pay-components";
export const EMPLOYEE_PAY_COMPONENT_SLUG = "employee-pay-components";
export const GRATUITY_SETTLEMENT_SLUG = "gratuity-settlements";
export const GRATUITY_REPAYMENT_SLUG = "gratuity-repayments";

export const PAYROLL_JURISDICTIONS = ["GB", "EG", "SA", "AE"] as const;
export type PayrollJurisdiction = (typeof PAYROLL_JURISDICTIONS)[number];

/** The run transitions the runs table offers, in the order a run moves through them. */
export const RUN_ACTIONS = ["calculate", "approve", "post", "pay", "reopen", "reverse"] as const;
export type RunAction = (typeof RUN_ACTIONS)[number];

/** Which states a transition starts from: the manifest's lifecycle, mirrored so a button is offered only when it can work. */
export const RUN_ACTION_FROM: Readonly<Record<RunAction, readonly string[]>> = {
  calculate: ["draft", "calculated"],
  approve: ["calculated"],
  post: ["approved"],
  pay: ["posted"],
  reopen: ["calculated", "approved"],
  reverse: ["posted"],
};

/** A salary transfer file is produced for a run that is approved or later. */
export const PAYMENT_FILE_STATES: readonly string[] = ["approved", "posted", "paid"];

/**
 * A run's other documents by country (ADR-0618, ADR-0653): the UK FPS bare and in its GovTalk
 * envelope, and the internal contribution schedules — none of them sent anywhere, and the schedules
 * not an authority's upload format.
 */
export const RUN_DOCUMENTS: Readonly<
  Record<
    string,
    readonly {
      readonly format: string;
      readonly labelKey: MessageKey;
      readonly notice: MessageKey;
    }[]
  >
> = {
  GB: [
    { format: "rti_fps", labelKey: "payroll.downloadFps", notice: "payroll.fpsDownloaded" },
    {
      format: "rti_fps_govtalk",
      labelKey: "payroll.downloadFpsGovTalk",
      notice: "payroll.fpsGovTalkDownloaded",
    },
  ],
  SA: [
    {
      format: "gosi_contribution_schedule",
      labelKey: "payroll.downloadGosiSchedule",
      notice: "payroll.scheduleDownloaded",
    },
  ],
  AE: [
    {
      format: "gpssa_contribution_schedule",
      labelKey: "payroll.downloadGpssaSchedule",
      notice: "payroll.scheduleDownloaded",
    },
  ],
  EG: [
    {
      format: "nosi_contribution_schedule",
      labelKey: "payroll.downloadNosiSchedule",
      notice: "payroll.scheduleDownloaded",
    },
  ],
};

export interface PayslipLineView {
  readonly line_number?: number;
  readonly code?: string;
  readonly label?: string;
  readonly kind?: string;
  readonly amount?: string;
  readonly statutory?: boolean;
  readonly liability?: string;
  readonly basis?: string;
}

export interface PayslipDocument {
  readonly payslip: Record<string, unknown>;
  readonly lines: readonly PayslipLineView[];
  readonly run: Record<string, unknown> | null;
  readonly employee: { readonly name: string | null; readonly employeeNumber: string | null };
  readonly company: { readonly name: string | null };
  readonly ruleSet: {
    readonly id: string;
    readonly verified: boolean;
    readonly effectiveFrom?: string;
    readonly sources?: ReadonlyArray<{ readonly title: string; readonly url: string }>;
  } | null;
  readonly viewer: "payroll_staff" | "employee";
}

async function failure(res: Response): Promise<never> {
  handleUnauthorized(res);
  let text = res.statusText;
  try {
    text = await res.text();
  } catch {
    // keep the status text
  }
  throw new ApiError(res.status, text);
}

export async function fetchPayslipDocument(id: string): Promise<PayslipDocument> {
  const res = await fetch(`/api/v1/payroll/payslips/${encodeURIComponent(id)}/document`);
  if (!res.ok) return failure(res);
  return (await res.json()) as PayslipDocument;
}

/**
 * The run's salary transfer file, or with `format` one of its country's other documents (the UK
 * `rti_fps`, ADR-0618) — a document to keep or hand to payroll software, never sent anywhere.
 */
export async function downloadPaymentFile(runId: string, format?: string): Promise<void> {
  const query = format === undefined ? "" : `?format=${encodeURIComponent(format)}`;
  await downloadFrom(
    `/api/v1/payroll/runs/${encodeURIComponent(runId)}/payment-file${query}`,
    `payroll-${runId}.txt`,
  );
}

/**
 * The salary transfer file that pays a posted end-of-service award (ADR-0653): the Saudi WPS file
 * or the Emirati SIF with one entry, or the server's refusal (a country with no such file, unset
 * employer facts, a settlement calculated before its facts were kept). `payDate` is the value date;
 * absent, the server uses today.
 */
export async function downloadEndOfServicePaymentFile(
  settlementId: string,
  payDate?: string,
): Promise<void> {
  const query =
    payDate === undefined || payDate === "" ? "" : `?payDate=${encodeURIComponent(payDate)}`;
  await downloadFrom(
    `/api/v1/payroll/end-of-service/${encodeURIComponent(settlementId)}/payment-file${query}`,
    `end-of-service-${settlementId}.txt`,
  );
}

/**
 * The countries whose payroll builds a salary transfer file for an end-of-service award: those
 * that calculate an award and have a payment file (ADR-0653). A test in `@crossengin/operate-runtime`
 * compares this list with the jurisdiction modules both ways, so it cannot drift from the server.
 */
export const END_OF_SERVICE_PAYMENT_FILE_JURISDICTIONS: readonly string[] = ["SA", "AE"];

/**
 * Whether a settlement's payment-file button is worth offering (ADR-0661), read from the country its
 * award was calculated under — `calculation_facts.jurisdiction`, the value the server decides from,
 * so the two cannot disagree. `none` names a country with no such file, where the button would only
 * fetch the server's refusal; `unknown` (no facts kept, or a reader who may not see them) offers the
 * button and leaves the refusal, the server's, as the answer.
 */
export function settlementPaymentFileAvailability(calculationFacts: unknown):
  | { readonly kind: "offered" }
  | { readonly kind: "none"; readonly jurisdiction: string }
  | {
      readonly kind: "unknown";
    } {
  if (typeof calculationFacts !== "object" || calculationFacts === null) return { kind: "unknown" };
  const jurisdiction = (calculationFacts as Record<string, unknown>)["jurisdiction"];
  if (typeof jurisdiction !== "string" || !/^[A-Z]{2}$/.test(jurisdiction))
    return { kind: "unknown" };
  return END_OF_SERVICE_PAYMENT_FILE_JURISDICTIONS.includes(jurisdiction)
    ? { kind: "offered" }
    : { kind: "none", jurisdiction };
}

async function downloadFrom(path: string, fallbackName: string): Promise<void> {
  const res = await fetch(path);
  if (!res.ok) return failure(res);
  const disposition = res.headers.get("content-disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = match?.[1] ?? fallbackName;
  a.click();
  URL.revokeObjectURL(url);
}

/** One employment in a per-employment opening year to date (ADR-0644), as the server stores it. */
export interface OpeningEmployment {
  readonly hireDate: string;
  readonly payrollId: string | null;
  readonly figureCount: number;
}

export interface OpeningPerEmployment {
  readonly taxYear: string;
  readonly employments: readonly OpeningEmployment[];
}

/**
 * Whether a profile's opening year to date is the single form (`{taxYear, figures}`) the conversion
 * route takes. Anything else — the per-employment form, nothing, or a value this reader may not see —
 * is not offered the conversion.
 */
export function isSingleFormOpening(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  const v = value as Record<string, unknown>;
  return (
    keys.length === 2 &&
    keys[0] === "figures" &&
    keys[1] === "taxYear" &&
    typeof v["taxYear"] === "string" &&
    typeof v["figures"] === "object" &&
    v["figures"] !== null &&
    !Array.isArray(v["figures"])
  );
}

/** The per-employment form read back from a profile, or null when the value is not that form. */
export function readOpeningPerEmployment(value: unknown): OpeningPerEmployment | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const taxYear = v["taxYear"];
  const employments = v["employments"];
  if (typeof taxYear !== "string" || !Array.isArray(employments)) return null;
  const out: OpeningEmployment[] = [];
  for (const e of employments as unknown[]) {
    if (typeof e !== "object" || e === null) return null;
    const row = e as Record<string, unknown>;
    const hireDate = row["hireDate"];
    const figures = row["figures"];
    if (typeof hireDate !== "string" || typeof figures !== "object" || figures === null)
      return null;
    const payrollId = row["payrollId"];
    out.push({
      hireDate,
      payrollId: typeof payrollId === "string" ? payrollId : null,
      figureCount: Object.keys(figures).length,
    });
  }
  return { taxYear, employments: out };
}

/**
 * Converts a GB profile's single-form opening year to date to the per-employment form (ADR-0644),
 * through the server's own route — which writes it as the caller's ordinary edit of the profile.
 * Answers the updated profile, or throws the server's refusal.
 */
export async function convertOpeningToPerEmployment(
  profileId: string,
  payrollId?: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(
    `/api/v1/payroll/profiles/${encodeURIComponent(profileId)}/opening-year-to-date/per-employment`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payrollId === undefined || payrollId === "" ? {} : { payrollId }),
    },
  );
  if (!res.ok) return failure(res);
  return (await res.json()) as Record<string, unknown>;
}

/** One payroll profile whose sign-in link no longer holds (ADR-0645); no email is sent. */
export interface StaleSignInLink {
  readonly profileId: string;
  readonly employeeId: string;
  readonly employeeNumber: string | null;
  readonly userId: string;
  readonly standing: "sign_in_missing" | "membership_inactive" | "email_mismatch";
}

export interface StaleSignInLinkReport {
  readonly checked: number;
  readonly stale: readonly StaleSignInLink[];
}

/** The payroll profiles whose sign-in link has gone stale, as the signed-in person may list them. */
export async function fetchStaleSignInLinks(): Promise<StaleSignInLinkReport> {
  const res = await fetch("/api/v1/payroll/stale-sign-in-links");
  if (!res.ok) return failure(res);
  return (await res.json()) as StaleSignInLinkReport;
}

/** A money string at the ledger's three places, shown at the currency's two (every payroll currency has two). */
export function money(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return n.toFixed(2);
}
