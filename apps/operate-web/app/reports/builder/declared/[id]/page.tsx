"use client";

// A report this system's design declares (ADR-0598, register P1.12): run under the viewer's own
// grants exactly as a saved report is, and read-only — a company changes it by changing its design.
// Opened from a scheduled notice (`?delivery=<id>`, ADR-0628) it shows what the slot sent the reader,
// which the server opens only for them and only while they may still read every column it shows.
// The reader's own earlier deliveries are listed below it, each to open or download (ADR-0637).

import Link from "next/link";
import { use, useEffect, useRef, useState, type ReactElement } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { ReportAnalyticsView } from "@/components/ReportAnalyticsView";
import { ReportResultView } from "@/components/ReportResultView";
import { Topbar } from "@/components/Topbar";
import { backArrow, currentLocale, tr, uiIntlTag } from "@/lib/i18n";
import {
  declaredDeliveryCsvHref,
  declaredExportHref,
  declaredReportName,
  isDeclaredOmittedPart,
  listDeclaredDeliveries,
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
  // Moved on each pick from the list, so the same page reads the delivery the address now names.
  const [picked, setPicked] = useState(0);
  // Null until loaded, and left null when the server does not list them (no report schedules here).
  const [earlier, setEarlier] = useState<readonly DeclaredDeliveryView[] | null>(null);
  // The cursor for the next, older page of the list; null once the last page is shown (ADR-0647).
  const [earlierCursor, setEarlierCursor] = useState<string | null>(null);
  const [earlierMore, setEarlierMore] = useState<"idle" | "loading" | "failed">("idle");
  // Which report the list in state is for, so an older page that lands after the report changed is
  // dropped rather than appended to another report's list.
  const listFor = useRef(id);

  useEffect(() => {
    let alive = true;
    listFor.current = id;
    setEarlierCursor(null);
    setEarlierMore("idle");
    listDeclaredDeliveries(id)
      .then((page) => {
        if (!alive) return;
        setEarlier(page.deliveries);
        setEarlierCursor(page.nextCursor);
      })
      .catch(() => {
        // The list is a convenience beside the report; a deployment that serves no schedule answers
        // 404 for it, and the report itself still runs.
        if (alive) setEarlier(null);
      });
    return () => {
      alive = false;
    };
  }, [id]);

  const loadOlder = (): void => {
    if (earlierCursor === null || earlierMore === "loading") return;
    const from = earlierCursor;
    const forId = id;
    setEarlierMore("loading");
    listDeclaredDeliveries(forId, from)
      .then((page) => {
        // A page that landed after the report changed belongs to another list; drop it.
        if (listFor.current !== forId) return;
        setEarlier((prev) => {
          if (prev === null) return prev;
          const known = new Set(prev.map((d) => d.id));
          return [...prev, ...page.deliveries.filter((d) => !known.has(d.id))];
        });
        setEarlierCursor((cur) => (cur === from ? page.nextCursor : cur));
        setEarlierMore("idle");
      })
      .catch(() => {
        if (listFor.current === forId) setEarlierMore("failed");
      });
  };

  const pick = (deliveryId: string): void => {
    const url = new URL(window.location.href);
    url.searchParams.set("delivery", deliveryId);
    window.history.replaceState(null, "", url.toString());
    setLive(false);
    setPicked((n) => n + 1);
  };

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
  }, [id, live, picked]);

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
        {earlier !== null && (
          <section className="space-y-2 border-t border-line pt-4">
            <h2 className="text-sm font-semibold text-ink">
              {tr("reportBuilder.earlierDeliveries")}
            </h2>
            {earlier.length === 0 ? (
              <p className="text-sm text-ink-muted">{tr("reportBuilder.earlierDeliveriesEmpty")}</p>
            ) : (
              <>
                <p className="text-xs text-ink-muted">
                  {tr("reportBuilder.earlierDeliveriesHint")}
                </p>
                <ul className="space-y-1">
                  {earlier.map((d) => (
                    <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                      <span className="text-ink">{when(d.slot)}</span>
                      <span className="text-ink-muted">
                        {tr(`reportBuilder.earlierDeliveryStatus.${d.status}`)}
                      </span>
                      <span className="text-xs text-ink-muted">
                        {tr("reportBuilder.earlierDeliveryKeptUntil", { until: when(d.expiresAt) })}
                      </span>
                      {delivery?.id === d.id ? (
                        <span className="text-xs font-semibold text-ink">
                          {tr("reportBuilder.earlierDeliveryShowing")}
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => pick(d.id)}
                          className="text-sm text-brand-700 hover:underline"
                        >
                          {tr("reportBuilder.earlierDeliveryOpen")}
                        </button>
                      )}
                      {d.status === "delivered" && (
                        <a
                          href={declaredDeliveryCsvHref(d.id, currentLocale())}
                          className="text-sm text-brand-700 hover:underline"
                        >
                          {tr("reportBuilder.earlierDeliveryDownload")}
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
                {earlierCursor !== null && (
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={loadOlder}
                      disabled={earlierMore === "loading"}
                      className="text-sm text-brand-700 hover:underline disabled:text-ink-muted"
                    >
                      {earlierMore === "loading"
                        ? tr("reportBuilder.earlierDeliveriesMoreLoading")
                        : tr("reportBuilder.earlierDeliveriesMore")}
                    </button>
                    {earlierMore === "failed" && (
                      <span className="text-xs text-red-700">
                        {tr("reportBuilder.earlierDeliveriesMoreFailed")}
                      </span>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
        )}
      </div>
    </>
  );
}
