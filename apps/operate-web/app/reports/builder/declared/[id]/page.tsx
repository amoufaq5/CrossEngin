"use client";

// A report this system's design declares (ADR-0598, register P1.12): run under the viewer's own
// grants exactly as a saved report is, and read-only — a company changes it by changing its design.
// Opened from a scheduled notice (`?delivery=<id>`, ADR-0628) it shows what the slot sent the reader,
// which the server opens only for them and only while they may still read every column it shows.

import Link from "next/link";
import { use, useEffect, useState, type ReactElement } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { ReportAnalyticsView } from "@/components/ReportAnalyticsView";
import { ReportResultView } from "@/components/ReportResultView";
import { Topbar } from "@/components/Topbar";
import { backArrow, currentLocale, tr, uiIntlTag } from "@/lib/i18n";
import {
  declaredExportHref,
  declaredReportName,
  isDeclaredOmittedPart,
  openDeclaredDelivery,
  runDeclaredReport,
  type DeclaredDeliveryView,
  type DeclaredRunResult,
} from "@/lib/report-builder";
import { entityByName, useSchema } from "@/lib/schema";

export default function DeclaredReportPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): ReactElement {
  const { id } = use(params);
  const { schema } = useSchema();
  const [result, setResult] = useState<DeclaredRunResult | null>(null);
  const [failure, setFailure] = useState<{ error: unknown; operation: string } | null>(null);
  const [delivery, setDelivery] = useState<DeclaredDeliveryView | null>(null);
  const [live, setLive] = useState(false);
  const [fromDelivery, setFromDelivery] = useState(false);

  // A delivery is a record of one run, so only a live run pages to earlier cohorts (ADR-0636).
  function showCohorts(before: string | null): void {
    runDeclaredReport(id, before ?? undefined)
      .then(setResult)
      .catch((error: unknown) =>
        setFailure({ error, operation: `GET /v1/report-builder/declared/${id}/run` }),
      );
  }

  useEffect(() => {
    let alive = true;
    // `window.location` rather than `useSearchParams()`, as the saved report's schedule panel reads it.
    const wanted = live ? null : new URLSearchParams(window.location.search).get("delivery");
    setResult(null);
    setFailure(null);
    if (wanted !== null && wanted !== "") {
      setFromDelivery(true);
      openDeclaredDelivery(wanted)
        .then((d) => {
          if (!alive) return;
          setDelivery(d.delivery);
          setResult(d.result);
        })
        .catch((error: unknown) => {
          if (alive)
            setFailure({
              error,
              operation: `GET /v1/report-builder/declared-deliveries/${wanted}`,
            });
        });
    } else {
      setDelivery(null);
      runDeclaredReport(id)
        .then((r) => {
          if (alive) setResult(r);
        })
        .catch((error: unknown) => {
          if (alive) setFailure({ error, operation: `GET /v1/report-builder/declared/${id}/run` });
        });
    }
    return () => {
      alive = false;
    };
  }, [id, live]);

  const when = (iso: string): string =>
    new Date(iso).toLocaleString(uiIntlTag(), { dateStyle: "medium", timeStyle: "short" });

  const report = result?.report;
  const omitted =
    report !== undefined && report.runnable ? report.omitted.filter(isDeclaredOmittedPart) : [];

  return (
    <>
      <Topbar
        title={
          report === undefined
            ? tr("reportBuilder.builtInTitle")
            : declaredReportName(report, currentLocale())
        }
        subtitle={
          report === undefined
            ? tr("reportBuilder.subtitle")
            : (entityByName(schema, report.entity)?.label ?? report.entity)
        }
      />
      <div className="space-y-4 px-4 py-6 md:px-8">
        <Link href="/reports/builder" className="text-sm text-brand-700 hover:underline">
          {tr("reportBuilder.back", { arrow: backArrow() })}
        </Link>
        <p className="text-sm text-ink-muted">{tr("reportBuilder.builtInNote")}</p>
        {report?.description !== undefined && report.description !== null && (
          <p className="text-sm text-ink">{report.description}</p>
        )}
        {omitted.length > 0 && (
          <p className="text-sm text-ink-muted">
            {tr("reportBuilder.omitted", {
              parts: omitted.map((p) => tr(`reportBuilder.omittedPart.${p}`)).join(", "),
            })}
          </p>
        )}
        {delivery !== null && (
          <div className="space-y-2 rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink">
            <p>
              {result !== null
                ? tr("reportBuilder.deliveredFrom", {
                    when: when(delivery.slot),
                    until: when(delivery.expiresAt),
                  })
                : delivery.status === "too_large"
                  ? tr("reportBuilder.deliveredNothingKept", { when: when(delivery.slot) })
                  : tr("reportBuilder.deliveredNothingSent", { when: when(delivery.slot) })}
            </p>
            <button
              type="button"
              onClick={() => setLive(true)}
              className="text-sm font-semibold text-brand-700 hover:underline"
            >
              {tr("reportBuilder.runNow")}
            </button>
          </div>
        )}
        {result !== null && delivery === null && (
          <a
            href={declaredExportHref(id, currentLocale())}
            className="inline-block rounded-lg border border-line bg-white px-4 py-2 text-sm font-semibold text-ink hover:bg-surface-soft"
          >
            {tr("reportBuilder.exportCsv")}
          </a>
        )}
        {failure !== null && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            <RefusalNotice error={failure.error} operation={failure.operation} />
            {fromDelivery && !live && (
              <button
                type="button"
                onClick={() => setLive(true)}
                className="mt-2 block text-sm font-semibold text-brand-700 hover:underline"
              >
                {tr("reportBuilder.runNow")}
              </button>
            )}
          </div>
        )}
        {result === null && failure === null && delivery === null && (
          <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
        )}
        {result !== null && (
          <ReportAnalyticsView
            schema={schema}
            result={result}
            onCohortsBefore={delivery === null ? showCohorts : undefined}
          />
        )}
        {result !== null && <ReportResultView schema={schema} result={result} />}
      </div>
    </>
  );
}
