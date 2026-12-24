"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { boundedReadNotice } from "@/lib/bounded-read";
import { ApiError, requestFailureSentence } from "@/lib/request-failure";
import { entityByName, useSchema } from "@/lib/schema";
import {
  DETECTOR_TITLE,
  detectorStatusSentence,
  fetchUnusualEntries,
  narrativeRefusalMeaning,
  requestNarrative,
  type UnusualEntriesNarrative,
  type UnusualEntriesReport,
  type UnusualEntryRecordRef,
} from "@/lib/unusual-entries";
import { formatCount } from "@/lib/format";
import { tr, trn, uiIntlTag } from "@/lib/i18n";

export default function UnusualEntriesPage() {
  const { schema } = useSchema();
  const [report, setReport] = useState<UnusualEntriesReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [narrative, setNarrative] = useState<UnusualEntriesNarrative | null>(null);
  const [narrating, setNarrating] = useState(false);
  const [narrativeError, setNarrativeError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetchUnusualEntries()
      .then((r) => {
        if (!alive) return;
        setReport(r);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setError(refusalSentence(e));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const narrate = () => {
    setNarrating(true);
    setNarrativeError(null);
    requestNarrative()
      .then((r) => {
        // The narrative is written from a fresh scan; show that scan, so text and list agree.
        setReport(r);
        setNarrative(r.narrative);
        if (r.narrative === null) setNarrativeError(tr("review.nothingWasFlaggedSoThere"));
      })
      .catch((e: unknown) => setNarrativeError(narrativeRefusalMeaning(e) ?? refusalSentence(e)))
      .finally(() => setNarrating(false));
  };

  const link = (ref: UnusualEntryRecordRef) => {
    const label = ref.number ?? `${ref.entity} ${ref.id}`;
    const entity = entityByName(schema, ref.entity);
    return entity === undefined ? (
      <span>{label}</span>
    ) : (
      <Link
        href={`/e/${entity.slug}/${encodeURIComponent(ref.id)}`}
        className="text-brand-700 hover:underline"
      >
        {label}
      </Link>
    );
  };

  return (
    <>
      <Topbar
        title={tr("common.unusualEntries")}
        subtitle={tr("review.leadsReviewFoundFixedRules")}
      />
      <div className="px-8 py-6">
        {loading && <p className="text-sm text-ink-muted">{tr("review.checkingYourRecords")}</p>}
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {trn("review.couldNotCheckUnusualEntries", { error })}
          </div>
        )}

        {report && (
          <div className="space-y-8">
            {boundedReadNotice(report, "records") !== null && (
              <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                <span className="font-semibold">{tr("review.partialCheck")}</span>
                {boundedReadNotice(report, "records")}
              </div>
            )}

            <section>
              <div className="mb-3 flex flex-wrap items-center gap-3">
                <h2 className="text-sm font-bold uppercase tracking-wide text-ink">
                  {trn("review.flagged", {
                    span: (
                      <span className="text-ink-faint">{formatCount(report.findings.length)}</span>
                    ),
                  })}
                </h2>
                <button
                  type="button"
                  onClick={narrate}
                  disabled={narrating || report.findings.length === 0}
                  className="ms-auto rounded-lg border border-line bg-white px-3 py-1.5 text-sm text-ink hover:bg-surface-soft disabled:opacity-50"
                >
                  {narrating ? tr("review.writingSummary") : tr("review.writeSummaryAi")}
                </button>
              </div>

              {narrativeError && (
                <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                  {narrativeError}
                </div>
              )}
              {narrative && (
                <div className="mb-4 rounded-xl border border-line bg-surface-soft px-4 py-3">
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                    {trn("review.aiWrittenSummaryCheckAgainst", { provider: narrative.provider })}
                  </div>
                  <p className="whitespace-pre-wrap text-sm text-ink">{narrative.text}</p>
                </div>
              )}

              {report.findings.length === 0 ? (
                <div className="rounded-xl border border-line bg-surface-soft px-4 py-8 text-center text-sm text-ink-muted">
                  {tr("review.nothingFlaggedRulesYouCan")}
                </div>
              ) : (
                <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-white">
                  {report.findings.map((f, i) => (
                    <li key={`${f.detector}-${String(i)}`} className="px-4 py-3 text-sm">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                        {DETECTOR_TITLE[f.detector]}
                      </div>
                      <div className="mt-0.5 text-ink">{f.summary}</div>
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                        {f.records.map((r) => (
                          <span key={`${r.entity}:${r.id}`}>{link(r)}</span>
                        ))}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h2 className="mb-3 text-sm font-bold uppercase tracking-wide text-ink">
                {tr("review.rules")}
              </h2>
              <ul className="space-y-2">
                {report.detectors.map((d) => (
                  <li
                    key={d.detector}
                    className="rounded-lg border border-line bg-white px-4 py-2.5 text-sm"
                  >
                    <div className="font-medium text-ink">{DETECTOR_TITLE[d.detector]}</div>
                    <div className="text-xs text-ink-muted">{d.description}</div>
                    <div
                      className={`mt-1 text-xs ${d.status === "ran" ? "text-ink" : "text-amber-800"}`}
                    >
                      {detectorStatusSentence(d)}
                    </div>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-xs text-ink-faint">
                {trn("review.checked", {
                  v0: new Date(report.generatedAt).toLocaleString(uiIntlTag()),
                  v1:
                    report.timezone !== null &&
                    tr("review.postingHoursRead", {
                      zone: report.timezone.zone,
                      v0:
                        report.timezone.source === "default_utc"
                          ? tr("review.noWorkspaceTimezoneSet")
                          : "",
                    }),
                  v2: tr("review.mostRecordsPerKind", { v0: String(report.ceiling) }),
                })}
              </p>
            </section>

            {report.notChecked.length > 0 && (
              <section>
                <h2 className="mb-2 text-sm font-bold uppercase tracking-wide text-ink">
                  {tr("review.notChecked")}
                </h2>
                <ul className="list-disc space-y-1 ps-5 text-xs text-ink-muted">
                  {report.notChecked.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </div>
    </>
  );
}

/** The route's own role and person refusals first, then the app's shared reading of a failure. */
function refusalSentence(err: unknown): string {
  if (err instanceof ApiError && err.code === "unusual_entries_role_required") {
    return tr("review.yourRoleNotOneDeployment");
  }
  if (err instanceof ApiError && err.code === "unusual_entries_needs_person") {
    return tr("review.checkRunsSignedPersonNot");
  }
  return requestFailureSentence(err);
}
