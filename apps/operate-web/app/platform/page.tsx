"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { Badge } from "@/components/Badge";
import { Topbar } from "@/components/Topbar";
import { formatCell } from "@/lib/format";
import {
  TENANT_STATUSES,
  listTenants,
  platformStats,
  type Tenant,
  type TenantCounts,
  tenantRegionLabel,
  tenantTierLabel,
} from "@/lib/platform";
import { requestFailureSentence } from "@/lib/request-failure";
import { codeLabel, tr, trn, uiIntlTag } from "@/lib/i18n";

const STATUS_FILTERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "all", label: tr("common.all") },
  { value: "active", label: tr("platform.active") },
  { value: "suspended", label: tr("platform.suspended") },
  { value: "archived", label: tr("platform.archived") },
];

export default function PlatformConsolePage() {
  const [counts, setCounts] = useState<TenantCounts | null>(null);
  const [tenants, setTenants] = useState<ReadonlyArray<Tenant>>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("all");
  const [busy, setBusy] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setBusy(true);
    setError(null);
    listTenants({ status, limit: 50 })
      .then((page) => {
        setTenants(page.data);
        setNextCursor(page.nextCursor);
      })
      .catch((e: unknown) => setError(requestFailureSentence(e)))
      .finally(() => setBusy(false));
  }, [status]);

  useEffect(() => load(), [load]);

  useEffect(() => {
    let alive = true;
    platformStats()
      .then((c) => alive && setCounts(c))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const loadMore = useCallback(() => {
    if (nextCursor === null) return;
    setLoadingMore(true);
    listTenants({ status, limit: 50, cursor: nextCursor })
      .then((page) => {
        setTenants((prev) => [...prev, ...page.data]);
        setNextCursor(page.nextCursor);
      })
      .catch((e: unknown) => setError(requestFailureSentence(e)))
      .finally(() => setLoadingMore(false));
  }, [status, nextCursor]);

  return (
    <>
      <Topbar title={tr("common.platform2")} subtitle={tr("platform.tenantManagementSuperAdmin")} />
      <div className="px-8 py-6">
        {/*
          The per-status tiles are derived from `TENANT_STATUSES` rather than written out, so a
          status the lifecycle gains cannot leave its figure untiled. That is not hypothetical: the
          hand-written version named four of the five and `pending_deletion` — counted by the server
          on every request — was shown nowhere. `accent` names `active` rather than a position, for
          the same reason.
        */}
        <section className="mb-8 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label={tr("platform.totalTenants")} value={counts ? counts.total : null} accent />
          {TENANT_STATUSES.map((s) => (
            <Stat
              key={s}
              label={codeLabel(s)}
              value={counts ? counts[s] : null}
              accent={s === "active"}
            />
          ))}
        </section>

        <div className="mb-4 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 rounded-lg border border-line bg-white p-1">
            {STATUS_FILTERS.map((f) => (
              <button
                key={f.value}
                onClick={() => setStatus(f.value)}
                className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                  status === f.value
                    ? "bg-brand text-white"
                    : "text-ink-muted hover:bg-surface-soft hover:text-ink"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
          <button
            onClick={load}
            className="rounded-lg border border-line px-3 py-2 text-sm text-ink-muted hover:bg-surface-soft"
          >
            {tr("common.refresh")}
          </button>
          <Link href="/platform/new" className="btn-primary ms-auto">
            {tr("common.newTenant")}
          </Link>
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {trn("platform.couldNotLoadTenants", { error })}
          </div>
        )}

        <div className="overflow-hidden rounded-xl border border-line bg-white">
          <table className="w-full text-sm">
            <thead className="bg-surface-soft text-start text-xs uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-4 py-2.5 font-semibold">{tr("common.slug")}</th>
                <th className="px-4 py-2.5 font-semibold">{tr("common.name")}</th>
                <th className="px-4 py-2.5 font-semibold">{tr("common.status")}</th>
                <th className="px-4 py-2.5 font-semibold">{tr("common.tier")}</th>
                <th className="px-4 py-2.5 font-semibold">{tr("common.region")}</th>
                <th className="px-4 py-2.5 font-semibold">{tr("common.created")}</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {busy && tenants.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-ink-faint">
                    {tr("common.loading")}
                  </td>
                </tr>
              )}
              {!busy && tenants.length === 0 && !error && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-ink-faint">
                    {trn("platform.noTenants", {
                      v0: status !== "all" ? tr("platform.status", { status }) : "",
                    })}
                  </td>
                </tr>
              )}
              {tenants.map((t) => (
                <tr key={t.id} className="transition hover:bg-surface-soft/60">
                  <td className="px-4 py-2.5">
                    <Link
                      href={`/platform/${encodeURIComponent(t.id)}`}
                      className="font-mono text-sm font-medium text-brand-600 hover:text-brand-700"
                    >
                      {t.slug}
                    </Link>
                  </td>
                  <td className="px-4 py-2.5 text-ink">{t.name}</td>
                  <td className="px-4 py-2.5">
                    <Badge value={t.status} />
                  </td>
                  <td className="px-4 py-2.5 text-ink-muted">
                    {t.tier ? tenantTierLabel(t.tier) : "—"}
                  </td>
                  <td className="px-4 py-2.5 text-ink-muted">
                    {t.region ? tenantRegionLabel(t.region) : "—"}
                  </td>
                  <td className="px-4 py-2.5 text-ink-muted">{formatCell(t.createdAt, "date")}</td>
                  <td className="px-4 py-2.5 text-end">
                    <Link
                      href={`/platform/${encodeURIComponent(t.id)}`}
                      className="text-sm font-medium text-brand-600 hover:text-brand-700"
                    >
                      {tr("common.open")}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex items-center gap-3">
          <p className="text-xs text-ink-faint">
            {trn("common.shown", {
              length: tenants.length,
              v0: nextCursor !== null ? tr("common.moreAvailable") : "",
            })}
          </p>
          {nextCursor !== null && (
            <button
              onClick={loadMore}
              disabled={loadingMore}
              className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink-muted hover:bg-surface-soft disabled:opacity-60"
            >
              {loadingMore ? tr("common.loading") : tr("common.loadMore")}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

function Stat({ label, value, accent }: { label: string; value: number | null; accent?: boolean }) {
  return (
    <div className={`card p-4 ${accent ? "ring-1 ring-brand/20" : ""}`}>
      <div className={`text-2xl font-black ${accent ? "text-brand" : "text-ink"}`}>
        {value === null ? "—" : value.toLocaleString(uiIntlTag())}
      </div>
      <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">{label}</div>
    </div>
  );
}
