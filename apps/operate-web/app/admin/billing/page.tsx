"use client";

import { useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  createBillingPortalSession,
  fetchEntitlement,
  fetchModuleBilling,
  fetchUsage,
} from "@/lib/api";
import type { EntityUsage, TenantEntitlement, TenantUsage } from "@/lib/entitlement";
import {
  accessSentence,
  aiSentence,
  bandLabel,
  industryPackLineSentence,
  formatDate,
  intervalLabel,
  overBandSentence,
  trialStartSentence,
  userCountLabel,
  type ModuleBillingSummary,
} from "@/lib/module-billing";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { formatCount } from "@/lib/format";
import { localizeDigits, tr, trn, uiIntlTag } from "@/lib/i18n";

type Badge = { label: string; className: string };

function statusBadge(status: string | null): Badge {
  if (status === null)
    return {
      label: tr("adminBilling.noSubscription"),
      className: "bg-surface-soft text-ink-muted",
    };
  switch (status) {
    case "active":
    case "trialing":
      return { label: status, className: "bg-emerald-50 text-emerald-700" };
    case "past_due":
      return { label: status, className: "bg-amber-50 text-amber-700" };
    default:
      return { label: status, className: "bg-red-50 text-red-700" };
  }
}

function usageLabel(u: EntityUsage, cap: number | null): string {
  const used = u.overflow ? `${formatCount(u.used)}+` : formatCount(u.used);
  return cap === null
    ? tr("adminBilling.usedRecords", { used })
    : tr("adminBilling.usedOfCap", { used, cap: formatCount(cap) });
}

function UsageMeter({ usage }: { usage: TenantUsage }) {
  const cap = usage.maxRecordsPerEntity;
  const rows = [...usage.entities].sort((a, b) => b.used - a.used);
  return (
    <div className="rounded-xl border border-line bg-white p-5">
      <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
        {tr("adminBilling.usage")}
      </div>
      {rows.length === 0 ? (
        <div className="mt-2 text-sm text-ink-muted">{tr("adminBilling.noEntitiesReport")}</div>
      ) : (
        <div className="mt-3 space-y-3">
          {rows.map((u) => {
            const pct =
              cap !== null && cap > 0 ? Math.min(100, Math.round((u.used / cap) * 100)) : null;
            const barColor = u.atLimit
              ? "bg-red-500"
              : pct !== null && pct >= 80
                ? "bg-amber-500"
                : "bg-brand-500";
            return (
              <div key={u.entity}>
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium text-ink">{u.entity}</span>
                  <span className={u.atLimit ? "font-medium text-red-600" : "text-ink-muted"}>
                    {usageLabel(u, cap)}
                  </span>
                </div>
                {pct !== null && (
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-soft">
                    <div
                      className={`h-full rounded-full ${barColor}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ADR-0525: the company's module lines, each band against the ERP user count, the trial's end, the
// read-only grace and the month's AI use. Shown only when the API bills by module.
function ModuleSubscription({ summary }: { summary: ModuleBillingSummary }) {
  const access = accessSentence(summary);
  const trialStart = trialStartSentence(summary.trialStart);
  return (
    <div className="rounded-xl border border-line bg-white p-5">
      <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
        {tr("adminBilling.modules")}
      </div>
      {access !== null && (
        <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {access}
        </div>
      )}
      {trialStart !== null && (
        <div className="mt-2 rounded-lg border border-line bg-surface-soft px-3 py-2 text-sm text-ink-muted">
          {trialStart}
        </div>
      )}
      {summary.modules.length === 0 ? (
        <div className="mt-2 text-sm text-ink-muted">
          {tr("adminBilling.noModuleOnSubscription")}
        </div>
      ) : (
        <div className="mt-3 divide-y divide-line">
          {summary.modules.map((m) => {
            const over = overBandSentence(m, summary.status);
            return (
              <div key={`${m.module ?? m.name}`} className="py-3">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium text-ink">{m.name}</span>
                  <span className={m.overBand ? "font-medium text-amber-700" : "text-ink-muted"}>
                    {userCountLabel(m)}
                  </span>
                </div>
                <div className="mt-0.5 text-xs text-ink-muted">
                  {bandLabel(m.band, m.maxUsers)}
                  {intervalLabel(m.interval) !== "" ? ` · ${intervalLabel(m.interval)}` : ""}
                  {m.currentPeriodEnd !== null
                    ? tr("adminBilling.renewsOn", { date: formatDate(m.currentPeriodEnd) })
                    : ""}
                </div>
                {industryPackLineSentence(m) !== null && (
                  <div className="mt-1 text-xs text-ink-muted">{industryPackLineSentence(m)}</div>
                )}
                {over !== null && <div className="mt-1 text-xs text-amber-700">{over}</div>}
              </div>
            );
          })}
        </div>
      )}
      <div className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <div className="text-xs text-ink-faint">{tr("adminBilling.trialEnds")}</div>
          <div className="text-ink">
            {summary.status === "trialing" ? formatDate(summary.trialEnd) : "—"}
          </div>
        </div>
        <div>
          <div className="text-xs text-ink-faint">{tr("adminBilling.activeErpUsers")}</div>
          <div className="text-ink">
            {localizeDigits(summary.activeUsers.toLocaleString("en-US"))}
          </div>
        </div>
      </div>
      <div className="mt-3 border-t border-line pt-3 text-sm text-ink-muted">
        <span className="text-xs font-medium uppercase tracking-wide text-ink-faint">
          {tr("adminBilling.ai")}
        </span>
        <div className="mt-1">{aiSentence(summary.ai, summary.status)}</div>
      </div>
    </div>
  );
}

export default function BillingPage() {
  const [data, setData] = useState<TenantEntitlement | null>(null);
  const [usage, setUsage] = useState<TenantUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [inactive, setInactive] = useState(false);
  const [unserved, setUnserved] = useState(false);
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalError, setPortalError] = useState<string | null>(null);
  const [moduleSummary, setModuleSummary] = useState<ModuleBillingSummary | null>(null);
  const [moduleError, setModuleError] = useState<string | null>(null);

  const openBillingPortal = () => {
    setPortalBusy(true);
    setPortalError(null);
    createBillingPortalSession()
      .then(({ url }) => {
        window.location.href = url;
      })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        // 409 = the tenant has no Stripe customer (offline/manual); explain rather than fail loudly.
        setPortalError(
          msg.startsWith("409")
            ? tr("adminBilling.noBillingAccountLinkedWorkspace")
            : tr("adminBilling.couldNotOpenBillingPortal"),
        );
        setPortalBusy(false);
      });
  };

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setInactive(false);
    setUnserved(false);
    setUsage(null);
    // Independent of the entitlement route: module billing can be on while no gate is armed.
    fetchModuleBilling()
      .then((m) => alive && setModuleSummary(m))
      .catch((e: unknown) => alive && setModuleError(requestFailureSentence(e)));
    fetchEntitlement()
      .then((res) => {
        if (!alive) return;
        setData(res);
        setLoading(false);
        // Usage is best-effort — a failure here must not blank the plan card.
        fetchUsage()
          .then((u) => alive && setUsage(u))
          .catch(() => undefined);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        const msg = e instanceof Error ? e.message : String(e);
        // The endpoint is ungated, so this shouldn't normally happen — but be defensive. Only a
        // 402 is the subscription gate's answer; a 403 here is a tenant-state or gateway refusal,
        // and calling it an inactive subscription would be a diagnosis nothing supports.
        if (msg.startsWith("402")) setInactive(true);
        // The entitlement routes are registered only when the API has a subscription source (a
        // licence or the Stripe webhook), so on a deployment with neither the gateway's matcher
        // answers 404 — the shipped stack's state, not an outage.
        else if (classifyRequestFailure(e).kind === "not_served") setUnserved(true);
        else setError(requestFailureSentence(e));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const badge = data ? statusBadge(data.status) : null;

  return (
    <>
      <Topbar
        title={tr("adminBilling.billingPlan")}
        subtitle={tr("adminBilling.yourWorkspaceSubscription")}
      />
      <div className="px-8 py-6">
        {loading && (
          <p className="text-sm text-ink-muted">{tr("adminBilling.loadingSubscription")}</p>
        )}

        {inactive && (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            {tr("adminBilling.workspaceSSubscriptionInactiveContact")}
          </div>
        )}

        {/* Names no flag on purpose: this page is shown to every signed-in user, none of whom can
            act on one, and the Stripe source gates every request of a tenant with no subscription
            row — a remedy this sentence must not invite. */}
        {unserved && (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            {tr("adminBilling.deploymentHasNoSubscriptionSource")}
          </div>
        )}

        {moduleSummary !== null && (
          <div className="mb-6 max-w-2xl">
            <ModuleSubscription summary={moduleSummary} />
          </div>
        )}
        {moduleError !== null && (
          <div className="mb-6 max-w-2xl rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {tr("adminBilling.couldNotLoadModuleSubscription", { error: moduleError })}
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {trn("adminBilling.couldNotLoadYourSubscription", { error })}
          </div>
        )}

        {data && !inactive && !error && badge && (
          <div className="max-w-2xl space-y-6">
            <div className="rounded-xl border border-line bg-white p-5">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
                    {tr("common.status")}
                  </div>
                  <span
                    className={`mt-1 inline-block rounded-full px-2.5 py-0.5 text-sm font-medium capitalize ${badge.className}`}
                  >
                    {badge.label}
                  </span>
                </div>
                <div className="flex flex-col items-end gap-1">
                  <button
                    type="button"
                    onClick={openBillingPortal}
                    disabled={portalBusy}
                    className="rounded-lg border border-line bg-surface-soft px-3 py-1.5 text-sm font-medium text-ink-muted hover:text-ink disabled:opacity-60"
                  >
                    {portalBusy ? tr("adminBilling.opening") : tr("common.manageBilling")}
                  </button>
                  {portalError && <span className="text-xs text-red-600">{portalError}</span>}
                </div>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="rounded-xl border border-line bg-white p-5">
                <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
                  {tr("adminBilling.plan")}
                </div>
                <div className="mt-1 text-base font-bold text-ink">{data.planId ?? "—"}</div>
              </div>
              <div className="rounded-xl border border-line bg-white p-5">
                <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
                  {tr("adminBilling.recordsPerEntity")}
                </div>
                <div className="mt-1 text-base font-bold text-ink">
                  {data.maxRecordsPerEntity === null
                    ? tr("adminBilling.unlimited")
                    : data.maxRecordsPerEntity.toLocaleString(uiIntlTag())}
                </div>
              </div>
            </div>

            {usage && <UsageMeter usage={usage} />}

            <div className="rounded-xl border border-line bg-white p-5">
              <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
                {tr("adminBilling.features")}
              </div>
              {data.features.length === 0 ? (
                <div className="mt-2 text-sm text-ink-muted">
                  {tr("adminBilling.noPlanFeaturesListed")}
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap gap-2">
                  {data.features.map((f) => (
                    <span
                      key={f}
                      className="rounded-full bg-surface-soft px-2.5 py-0.5 text-xs font-medium text-ink-muted"
                    >
                      {f}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
}
