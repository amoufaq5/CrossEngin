"use client";

// A payslip to read and print (ADR-0606). The server decides who may read it — payroll staff with
// every figure readable, or the employee whose profile names them once the run is posted — and this
// page lays out what it was given. The print stylesheet hides the console's chrome.

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { localizeDigits, tr, type MessageKey } from "@/lib/i18n";
import {
  fetchPayslipDocument,
  money,
  type PayslipDocument,
  type PayslipLineView,
} from "@/lib/payroll";
import { text } from "@/lib/recruiting";
import { ApiError, requestFailureSentence } from "@/lib/request-failure";

const SECTIONS: ReadonlyArray<{ kind: string; key: MessageKey }> = [
  { kind: "earning", key: "payroll.earnings" },
  { kind: "deduction", key: "payroll.deductions" },
  { kind: "employer_contribution", key: "payroll.employerContributions" },
  { kind: "information", key: "payroll.information" },
];

export default function PayslipPage() {
  const params = useParams<{ id: string }>();
  const id = typeof params?.id === "string" ? params.id : "";
  const [doc, setDoc] = useState<PayslipDocument | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (id === "") return;
    void (async () => {
      try {
        setDoc(await fetchPayslipDocument(id));
      } catch (e: unknown) {
        setError(
          e instanceof ApiError && e.status === 404
            ? tr("payroll.notFound")
            : requestFailureSentence(e),
        );
      }
    })();
  }, [id]);

  const slip = doc?.payslip ?? {};
  const currency = text(slip, "currency");
  const amount = (v: unknown): string => localizeDigits(`${money(v)} ${currency}`.trim());

  return (
    <>
      <div className="print:hidden">
        <Topbar
          title={tr("payroll.payslipTitle")}
          subtitle={
            doc ? tr("payroll.payslipSubtitle", { date: text(slip, "pay_date").slice(0, 10) }) : ""
          }
        />
      </div>
      <div className="mx-auto max-w-3xl space-y-4 px-4 py-6">
        <div className="flex gap-3 print:hidden">
          <Link className="text-sm text-brand-700 underline" href="/payroll">
            {tr("payroll.back")}
          </Link>
          {doc && (
            <button
              type="button"
              onClick={() => window.print()}
              className="rounded-lg border border-line px-3 py-1 text-sm hover:bg-surface-soft"
            >
              {tr("payroll.print")}
            </button>
          )}
        </div>
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}
        {doc && (
          <article className="space-y-4 rounded-xl border border-line bg-white p-6 print:border-0 print:p-0">
            <header className="flex flex-wrap justify-between gap-4 border-b border-line pb-3">
              <div>
                <h1 className="text-lg font-semibold text-ink">{tr("payroll.payslipTitle")}</h1>
                {doc.company.name !== null && (
                  <p className="text-sm text-ink-muted">
                    {tr("payroll.company")}: {doc.company.name}
                  </p>
                )}
              </div>
              <dl className="text-sm">
                <div>
                  {tr("payroll.employee")}:{" "}
                  <span className="font-medium">{doc.employee.name ?? ""}</span>
                </div>
                {doc.employee.employeeNumber !== null && (
                  <div>
                    {tr("payroll.employeeNumber")}: {localizeDigits(doc.employee.employeeNumber)}
                  </div>
                )}
                <div>
                  {tr("payroll.period")}:{" "}
                  {localizeDigits(
                    `${text(slip, "period_start").slice(0, 10)} – ${text(slip, "period_end").slice(0, 10)}`,
                  )}
                </div>
                <div>
                  {tr("payroll.payDate")}: {localizeDigits(text(slip, "pay_date").slice(0, 10))}
                </div>
                <div>
                  {tr("payroll.taxYear")}: {localizeDigits(text(slip, "tax_year"))}
                </div>
              </dl>
            </header>
            {SECTIONS.map(({ kind, key }) => {
              const rows = doc.lines.filter((l: PayslipLineView) => l.kind === kind);
              if (rows.length === 0) return null;
              return (
                <section key={kind}>
                  <h2 className="mb-1 text-sm font-semibold text-ink">{tr(key)}</h2>
                  <table className="w-full text-sm">
                    <tbody>
                      {rows.map((l, i) => (
                        <tr key={`${l.code ?? ""}-${String(i)}`} className="border-t border-line">
                          <td className="py-1">{l.label ?? l.code ?? ""}</td>
                          <td className="py-1 text-end tabular-nums">{amount(l.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              );
            })}
            <section className="border-t border-line pt-3 text-sm">
              <div className="flex justify-between">
                <span>{tr("payroll.totalGross")}</span>
                <span className="tabular-nums">{amount(slip["gross"])}</span>
              </div>
              <div className="flex justify-between">
                <span>{tr("payroll.totalDeductions")}</span>
                <span className="tabular-nums">{amount(slip["deductions_total"])}</span>
              </div>
              <div className="flex justify-between text-base font-semibold">
                <span>{tr("payroll.netPay")}</span>
                <span className="tabular-nums">{amount(slip["net"])}</span>
              </div>
              <div className="flex justify-between text-ink-muted">
                <span>{tr("payroll.employerCost")}</span>
                <span className="tabular-nums">{amount(slip["employer_cost"])}</span>
              </div>
            </section>
            {doc.ruleSet !== null && (
              <footer className="border-t border-line pt-3 text-xs text-ink-muted">
                <p>{tr("payroll.ruleSetLine", { id: doc.ruleSet.id })}</p>
                {!doc.ruleSet.verified && (
                  <p className="text-amber-700">{tr("payroll.ruleSetUnverified")}</p>
                )}
                {doc.ruleSet.sources !== undefined && doc.ruleSet.sources.length > 0 && (
                  <p className="print:hidden">
                    {tr("payroll.sources")}:{" "}
                    {doc.ruleSet.sources.map((src, i) => (
                      <a
                        key={src.url}
                        href={src.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="me-2 underline"
                      >
                        {src.title}
                        {i < (doc.ruleSet?.sources?.length ?? 0) - 1 ? "," : ""}
                      </a>
                    ))}
                  </p>
                )}
              </footer>
            )}
          </article>
        )}
      </div>
    </>
  );
}
