"use client";

// Two payroll actions the server already serves, offered on the record they act on (ADR-0654): an
// end-of-service settlement's salary transfer file (ADR-0653), and a GB profile's opening year to
// date converted to the per-employment form (ADR-0644). Each is the signed-in person's own request,
// so the server decides — it checks the reader's grants, the settlement's state, the country and the
// employer facts — and a refusal is said through the refusal catalog.

import { useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { localizeDigits, tr } from "@/lib/i18n";
import {
  convertOpeningToPerEmployment,
  downloadEndOfServicePaymentFile,
  isSingleFormOpening,
  readOpeningPerEmployment,
  settlementPaymentFileAvailability,
  type OpeningPerEmployment,
} from "@/lib/payroll";

/** The states an end-of-service award can be paid from: owed (posted), or paid and re-downloaded. */
export const SETTLEMENT_PAYMENT_FILE_STATES: readonly string[] = ["posted", "paid"];

export function EndOfServicePaymentFilePanel({
  settlementId,
  calculationFacts,
  countryLabel,
}: {
  readonly settlementId: string;
  /** The settlement's `calculation_facts`, whose country decides whether a file exists (ADR-0661). */
  readonly calculationFacts?: unknown;
  /** The country's name as the schema labels it; the code when the caller has none. */
  readonly countryLabel?: (code: string) => string;
}) {
  const [payDate, setPayDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [done, setDone] = useState(false);

  async function download(): Promise<void> {
    setBusy(true);
    setFailure(null);
    setDone(false);
    try {
      await downloadEndOfServicePaymentFile(settlementId, payDate);
      setDone(true);
    } catch (err: unknown) {
      setFailure(err);
    } finally {
      setBusy(false);
    }
  }

  const availability = settlementPaymentFileAvailability(calculationFacts);
  if (availability.kind === "none") {
    // No file exists for this country: say so rather than offer a button whose only answer is the
    // server's refusal. The refusal still stands behind it for anybody who asks the route.
    return (
      <section className="mt-5 rounded-xl border border-line bg-white p-6">
        <h2 className="mb-1 text-sm font-semibold text-ink">
          {tr("payroll.settlementFileHeading")}
        </h2>
        <p className="text-sm text-ink-muted">
          {tr("payroll.settlementFileNone", {
            country: countryLabel?.(availability.jurisdiction) ?? availability.jurisdiction,
          })}
        </p>
      </section>
    );
  }

  return (
    <section className="mt-5 rounded-xl border border-line bg-white p-6">
      <h2 className="mb-1 text-sm font-semibold text-ink">{tr("payroll.settlementFileHeading")}</h2>
      <p className="mb-3 text-sm text-ink-muted">{tr("payroll.settlementFileHint")}</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col text-xs font-medium text-ink-muted">
          {tr("payroll.settlementFilePayDate")}
          <input
            type="date"
            value={payDate}
            onChange={(e) => setPayDate(e.target.value)}
            className="mt-1 rounded-lg border border-line px-3 py-1.5 text-sm text-ink"
          />
        </label>
        <button
          type="button"
          onClick={() => void download()}
          disabled={busy}
          className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-60"
        >
          {tr("payroll.settlementFileDownload")}
        </button>
      </div>
      {done && (
        <p className="mt-3 rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink">
          {tr("payroll.settlementFileDownloaded")}
        </p>
      )}
      {failure !== null && (
        <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          <RefusalNotice
            error={failure}
            operation="GET /v1/payroll/end-of-service/{id}/payment-file"
          />
        </div>
      )}
    </section>
  );
}

/**
 * Offered while the profile's opening year to date is in the single form; it stays on screen after
 * a conversion (the reloaded profile is no longer in that form) so the person sees what was written.
 */
export function OpeningConversionPanel({
  profileId,
  opening,
  onChanged,
}: {
  readonly profileId: string;
  /** The profile's `opening_year_to_date` as this reader was served it. */
  readonly opening: unknown;
  readonly onChanged: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [payrollId, setPayrollId] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [converted, setConverted] = useState<OpeningPerEmployment | null>(null);
  const [unreadable, setUnreadable] = useState(false);

  if (!isSingleFormOpening(opening) && converted === null && !unreadable && failure === null) {
    return null;
  }

  async function convert(): Promise<void> {
    setBusy(true);
    setFailure(null);
    try {
      const updated = await convertOpeningToPerEmployment(profileId, payrollId.trim());
      const read = readOpeningPerEmployment(updated["opening_year_to_date"]);
      setConverted(read);
      setUnreadable(read === null);
      setConfirming(false);
      onChanged();
    } catch (err: unknown) {
      setFailure(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-5 rounded-xl border border-line bg-white p-6">
      <div className="mb-1 flex items-center gap-3">
        <h2 className="text-sm font-semibold text-ink">{tr("payroll.openingHeading")}</h2>
        {!confirming && converted === null && !unreadable && (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            disabled={busy}
            className="ms-auto rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft disabled:opacity-60"
          >
            {tr("payroll.openingConvert")}
          </button>
        )}
      </div>
      <p className="mb-3 text-sm text-ink-muted">{tr("payroll.openingHint")}</p>
      {confirming && (
        <div className="flex flex-col gap-2 rounded-lg border border-line px-4 py-3 text-sm">
          <p className="text-ink">{tr("payroll.openingConfirmText")}</p>
          <label
            className="text-xs font-medium text-ink-muted"
            htmlFor={`opening-payroll-id-${profileId}`}
          >
            {tr("payroll.openingPayrollIdLabel")}
          </label>
          <input
            id={`opening-payroll-id-${profileId}`}
            value={payrollId}
            maxLength={35}
            onChange={(e) => setPayrollId(e.target.value)}
            className="rounded-lg border border-line px-3 py-1.5"
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void convert()}
              disabled={busy}
              className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-60"
            >
              {tr("payroll.openingConfirm")}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={busy}
              className="rounded-lg border border-line px-3 py-1.5 text-sm"
            >
              {tr("payroll.openingKeep")}
            </button>
          </div>
        </div>
      )}
      {converted !== null && (
        <div className="rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink">
          <p className="mb-2">
            {tr("payroll.openingConverted", { taxYear: localizeDigits(converted.taxYear) })}
          </p>
          <ul className="list-disc space-y-1 ps-5">
            {converted.employments.map((e) => (
              <li key={e.hireDate}>
                {tr("payroll.openingEmploymentLine", {
                  hireDate: localizeDigits(e.hireDate),
                  count: localizeDigits(String(e.figureCount)),
                  payrollId: e.payrollId === null ? tr("payroll.openingNoPayrollId") : e.payrollId,
                })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {unreadable && (
        <p className="rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink">
          {tr("payroll.openingConvertedUnreadable")}
        </p>
      )}
      {failure !== null && (
        <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          <RefusalNotice
            error={failure}
            operation="POST /v1/payroll/profiles/{id}/opening-year-to-date/per-employment"
          />
        </div>
      )}
    </section>
  );
}
