"use client";

// A workspace's public careers page (ADR-0564): its open jobs, for anybody, with no account. The list
// is read through this app's `/api/careers` handler from the server's unauthenticated intake, which
// answers only when the workspace has published its page.

import Link from "next/link";
import { use, useEffect, useState } from "react";

import { LanguageSwitch } from "@/components/LanguageSwitch";
import { forwardArrow, localizeDigits, tr } from "@/lib/i18n";
import {
  fetchCareersListing,
  workModeLabel,
  type CareersListing,
  type CareersRead,
} from "@/lib/recruiting";

export default function CareersListingPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const [read, setRead] = useState<CareersRead<CareersListing> | null>(null);

  useEffect(() => {
    void fetchCareersListing(slug).then(setRead);
  }, [slug]);

  return (
    <div className="min-h-screen bg-surface-soft">
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-4">
          <h1 className="text-lg font-extrabold text-ink">
            {read?.kind === "ok" ? read.value.company.name : tr("careers.careers")}
          </h1>
          <LanguageSwitch />
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-4 py-6">
        {read === null && <p className="text-sm text-ink-muted">{tr("common.loading")}</p>}
        {read?.kind === "not_found" && (
          <p className="text-sm text-ink-muted">{tr("careers.notFound")}</p>
        )}
        {read?.kind === "failed" && (
          <p className="text-sm text-ink-muted">{tr("careers.tryAgain")}</p>
        )}
        {read?.kind === "ok" && (
          <>
            {read.value.intro !== null && (
              <p className="mb-6 whitespace-pre-wrap text-ink">{read.value.intro}</p>
            )}
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-ink-faint">
              {tr("careers.openJobs", { count: read.value.jobs.length })}
            </h2>
            {read.value.jobs.length === 0 && (
              <p className="text-sm text-ink-muted">{tr("careers.noJobs")}</p>
            )}
            <ul className="space-y-3">
              {read.value.jobs.map((job) => (
                <li key={job.id}>
                  <Link
                    href={`/careers/${encodeURIComponent(slug)}/${encodeURIComponent(job.id)}`}
                    className="block rounded-xl border border-line bg-white p-4 transition hover:border-brand"
                  >
                    <div className="font-semibold text-ink">{job.title}</div>
                    <div className="mt-1 text-sm text-ink-muted">
                      {[
                        job.location,
                        job.workMode !== null ? workModeLabel(job.workMode) : null,
                        job.department,
                      ]
                        .filter((s): s is string => s !== null && s !== "")
                        .join(" · ")}
                    </div>
                    {job.closesOn !== null && (
                      <div className="mt-1 text-xs text-ink-faint">
                        {tr("careers.closesOn", { date: localizeDigits(job.closesOn) })}
                      </div>
                    )}
                    <div className="mt-2 text-sm font-medium text-brand-700">
                      {tr("careers.viewAndApply")} {forwardArrow()}
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
      </main>
    </div>
  );
}
