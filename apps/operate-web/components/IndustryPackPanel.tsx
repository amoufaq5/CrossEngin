"use client";

import { useCallback, useEffect, useState, type ReactElement } from "react";

import {
  assignIndustryPack,
  assignmentConsequences,
  describeChange,
  describeStatus,
  getTenantIndustryPack,
  listIndustryPacks,
  REMOVAL_CONSEQUENCES,
  removeIndustryPack,
  type AssignmentView,
  type IndustryPackCatalogView,
} from "@/lib/industry-packs";
import { PlatformError } from "@/lib/platform";
import { detailNamesNoRoute, requestFailureSentence } from "@/lib/request-failure";
import { tr, trn } from "@/lib/i18n";

/**
 * A company's industry pack on the platform tenant page (ADR-0523): what it holds, and the two acts on
 * it behind a confirmation that names the consequences before anything is sent. The server decides
 * whether a removal detaches the pack or lets it lapse, so the confirmation describes both and the
 * answer says which happened.
 */
export function IndustryPackPanel({ tenantId }: { tenantId: string }): ReactElement {
  const [catalog, setCatalog] = useState<IndustryPackCatalogView | null>(null);
  const [view, setView] = useState<AssignmentView | null>(null);
  const [unmounted, setUnmounted] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choice, setChoice] = useState("");
  const [confirming, setConfirming] = useState<"assign" | "remove" | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [c, v] = await Promise.all([listIndustryPacks(), getTenantIndustryPack(tenantId)]);
      setCatalog(c);
      setView(v);
    } catch (e) {
      if (e instanceof PlatformError && e.status === 404 && detailNamesNoRoute(e.message))
        setUnmounted(true);
      else
        setLoadError(tr("industryPackPanel.industryPackCouldNotRead", { v0: failureSentence(e) }));
    }
  }, [tenantId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit(): Promise<void> {
    if (confirming === null) return;
    setBusy(true);
    setFailure(null);
    setNotice(null);
    try {
      const change =
        confirming === "assign"
          ? await assignIndustryPack(tenantId, choice, reason.trim())
          : await removeIndustryPack(tenantId, reason.trim());
      setView(change);
      setNotice(describeChange(change));
      setConfirming(null);
      setReason("");
    } catch (e) {
      setFailure(failureSentence(e));
    } finally {
      setBusy(false);
    }
  }

  if (unmounted) {
    return (
      <div className="mt-5 rounded-xl border border-line bg-white p-6 text-sm text-ink-muted">
        <h2 className="text-sm font-bold tracking-tight text-ink">
          {tr("industryPackPanel.industryPack")}
        </h2>
        <p className="mt-1">{tr("industryPackPanel.apiDoesNotAssignIndustry")}</p>
      </div>
    );
  }

  const selected = catalog?.packs.find((p) => p.pack === choice) ?? null;
  const current = view?.assignment ?? null;
  const holdsPack = current !== null && current.status !== "removed";

  return (
    <div className="mt-5 rounded-xl border border-line bg-white p-6">
      <h2 className="text-sm font-bold tracking-tight text-ink">
        {tr("industryPackPanel.industryPack")}
      </h2>
      {loadError !== null && (
        <p className="mt-2 text-sm text-brand-700" role="alert">
          {loadError}
        </p>
      )}
      {view !== null && <p className="mt-1 text-sm text-ink">{describeStatus(view)}</p>}
      {current?.reason != null && holdsPack && (
        <p className="mt-1 text-xs text-ink-muted">
          {trn("industryPackPanel.reason", { reason: current.reason })}
        </p>
      )}

      {catalog !== null && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <select
            value={choice}
            onChange={(e) => {
              setChoice(e.target.value);
              setConfirming(null);
            }}
            className="rounded-lg border border-line px-2 py-1.5 text-sm"
            aria-label={tr("industryPackPanel.industryPack")}
          >
            <option value="">{tr("industryPackPanel.choosePack")}</option>
            {catalog.packs.map((p) => (
              <option key={p.pack} value={p.pack}>
                {p.pack}
              </option>
            ))}
          </select>
          <button
            onClick={() => setConfirming("assign")}
            disabled={choice === "" || busy}
            className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
          >
            {tr("industryPackPanel.assign")}
          </button>
          {holdsPack && (
            <button
              onClick={() => setConfirming("remove")}
              disabled={busy}
              className="rounded-lg border border-line px-3 py-1.5 text-sm font-semibold text-ink hover:bg-surface disabled:opacity-60"
            >
              {tr("industryPackPanel.remove")}
            </button>
          )}
        </div>
      )}

      {confirming !== null && (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <p className="font-medium">
            {confirming === "assign"
              ? tr("industryPackPanel.assignCompany", { choice })
              : tr("industryPackPanel.remove2", { v0: current?.pack ?? tr("common.pack") })}
          </p>
          <ul className="mt-2 list-disc ps-5 text-xs">
            {(confirming === "assign" && selected !== null
              ? assignmentConsequences(selected)
              : REMOVAL_CONSEQUENCES
            ).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <label className="mt-3 block text-xs font-medium">
            {trn("industryPackPanel.reasonRecordedAuditLog", {
              input: (
                <input
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={500}
                  className="mt-1 block w-full rounded-lg border border-line bg-white px-2 py-1.5 text-sm text-ink"
                />
              ),
            })}
          </label>
          <div className="mt-3 flex gap-2">
            <button
              onClick={() => void submit()}
              disabled={busy || reason.trim() === ""}
              className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
            >
              {busy
                ? tr("common.working")
                : confirming === "assign"
                  ? tr("common.assign")
                  : tr("common.remove")}
            </button>
            <button
              onClick={() => setConfirming(null)}
              disabled={busy}
              className="rounded-lg px-3 py-1.5 text-sm"
            >
              {tr("common.cancel")}
            </button>
          </div>
        </div>
      )}

      {notice !== null && (
        <p className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
          {notice}
        </p>
      )}
      {failure !== null && (
        <p
          className="mt-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700"
          role="alert"
        >
          {failure}
        </p>
      )}
    </div>
  );
}

function failureSentence(e: unknown): string {
  if (!(e instanceof PlatformError)) return requestFailureSentence(e);
  if (e.code === "forbidden") return tr("industryPackPanel.changingCompanySIndustryPack");
  return e.message;
}
