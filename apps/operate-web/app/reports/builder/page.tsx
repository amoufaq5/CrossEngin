"use client";

// Saved reports (ADR-0578): the ones this person owns and the ones shared with them, and beside them
// the reports this system's design declares (ADR-0598), listed when they do not run too, with why.
// Every report runs under the viewer's own grants, so a colleague's report may show this person less
// than it showed its owner, and the report page says what was withheld.

import Link from "next/link";
import { useEffect, useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { formatCell } from "@/lib/format";
import { currentLocale, tr } from "@/lib/i18n";
import {
  declaredReportName,
  isDeclaredNotRunnableReason,
  listReports,
  type DeclaredReport,
  type SavedReport,
} from "@/lib/report-builder";
import { entityByName, useSchema } from "@/lib/schema";

export default function SavedReportsPage() {
  const { schema } = useSchema();
  const [reports, setReports] = useState<readonly SavedReport[] | null>(null);
  const [declared, setDeclared] = useState<readonly DeclaredReport[]>([]);
  const [failure, setFailure] = useState<unknown>(null);

  useEffect(() => {
    let alive = true;
    listReports()
      .then((r) => {
        if (!alive) return;
        setReports(r.saved);
        setDeclared(r.declared);
      })
      .catch((e: unknown) => {
        if (alive) setFailure(e);
      });
    return () => {
      alive = false;
    };
  }, []);

  return (
    <>
      <Topbar title={tr("reportBuilder.title")} subtitle={tr("reportBuilder.subtitle")} />
      <div className="px-4 py-6 md:px-8">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-2xl text-sm text-ink-muted">{tr("reportBuilder.intro")}</p>
          <Link
            href="/reports/builder/new"
            className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700"
          >
            {tr("reportBuilder.newReport")}
          </Link>
        </div>
        {failure !== null ? (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            <RefusalNotice
              error={failure}
              operation="GET /v1/report-builder/reports"
              fallback={tr("reportBuilder.notAvailable")}
            />
          </div>
        ) : reports === null ? (
          <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
        ) : reports.length === 0 ? (
          <p className="text-sm text-ink-muted">{tr("reportBuilder.noneSaved")}</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-line bg-white">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-faint">
                  <th className="px-4 py-2 text-start font-medium">{tr("reportBuilder.name")}</th>
                  <th className="px-4 py-2 text-start font-medium">
                    {tr("reportBuilder.recordType")}
                  </th>
                  <th className="px-4 py-2 text-start font-medium">
                    {tr("reportBuilder.sharing")}
                  </th>
                  <th className="px-4 py-2 text-start font-medium">
                    {tr("reportBuilder.updated")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {reports.map((r) => (
                  <tr key={r.id} className="border-b border-line/60 last:border-0">
                    <td className="px-4 py-2">
                      <Link
                        href={`/reports/builder/${r.id}`}
                        className="font-medium text-brand-700 hover:underline"
                      >
                        {r.name}
                      </Link>
                      {r.canEdit ? null : (
                        <span className="ms-2 text-xs text-ink-faint">
                          {tr("reportBuilder.sharedWithYou")}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-ink-muted">
                      {entityByName(schema, r.entity)?.label ?? r.entity}
                    </td>
                    <td className="px-4 py-2 text-ink-muted">
                      {tr(`reportBuilder.sharing.${r.sharing}`)}
                    </td>
                    <td className="px-4 py-2 text-ink-muted">
                      {formatCell(r.updatedAt.slice(0, 10), "date")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {failure === null && declared.length > 0 && (
          <DeclaredReports schema={schema} reports={declared} />
        )}
      </div>
    </>
  );
}

function DeclaredReports({
  schema,
  reports,
}: {
  readonly schema: ReturnType<typeof useSchema>["schema"];
  readonly reports: readonly DeclaredReport[];
}) {
  const locale = currentLocale();
  return (
    <section className="mt-8">
      <h2 className="mb-1 text-sm font-semibold text-ink">{tr("reportBuilder.builtInTitle")}</h2>
      <p className="mb-3 max-w-2xl text-sm text-ink-muted">{tr("reportBuilder.builtInHint")}</p>
      <div className="overflow-x-auto rounded-xl border border-line bg-white">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-faint">
              <th className="px-4 py-2 text-start font-medium">{tr("reportBuilder.name")}</th>
              <th className="px-4 py-2 text-start font-medium">{tr("reportBuilder.recordType")}</th>
              <th className="px-4 py-2 text-start font-medium">
                {tr("reportBuilder.description")}
              </th>
            </tr>
          </thead>
          <tbody>
            {reports.map((r) => (
              <tr key={r.id} className="border-b border-line/60 last:border-0">
                <td className="px-4 py-2">
                  {r.runnable ? (
                    <Link
                      href={`/reports/builder/declared/${encodeURIComponent(r.id)}`}
                      className="font-medium text-brand-700 hover:underline"
                    >
                      {declaredReportName(r, locale)}
                    </Link>
                  ) : (
                    <span className="font-medium text-ink">{declaredReportName(r, locale)}</span>
                  )}
                  <span className="ms-2 text-xs text-ink-faint">{tr("reportBuilder.builtIn")}</span>
                </td>
                <td className="px-4 py-2 text-ink-muted">
                  {entityByName(schema, r.entity)?.label ?? r.entity}
                </td>
                <td className="px-4 py-2 text-ink-muted">
                  {r.runnable ? (
                    (r.description ?? "")
                  ) : (
                    <span>
                      <span className="font-medium text-ink">
                        {tr("reportBuilder.notRunnable")}
                      </span>
                      {" — "}
                      {isDeclaredNotRunnableReason(r.reason)
                        ? tr(`reportBuilder.notRunnableReason.${r.reason}`)
                        : r.detail}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
