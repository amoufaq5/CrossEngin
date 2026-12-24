"use client";

// GDPR Article 17 deletion requests (ADR-0584 over ADR-0321, ADR-0322, ADR-0387, ADR-0453/0458).
//
// The page an operator works the queue from: submit a request for a data subject, have a different
// person verify it, reject it, or extend its Article 12(3) deadline once; resolve a request a failed
// run left `in_progress` from the evidence; and run the audit of completed requests whose proof no
// longer stands up. Every list here is a privileged read the server records, which is why the
// stranded list and the audit are loaded on request rather than on every visit.

import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";

import { Badge } from "@/components/Badge";
import { DeletionRequestActions } from "@/components/DeletionRequestActions";
import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import {
  DEADLINE_STANDINGS,
  auditUnproven,
  listPending,
  listStranded,
  newSubmissionKey,
  readRequest,
  reconcileRequest,
  submitRequest,
  type DeletionRequestHandle,
  type PendingPage,
  type StrandedPage,
  type UnprovenPage,
} from "@/lib/deletion-requests";
import { formatCell } from "@/lib/format";
import { codeLabel, tr, trn } from "@/lib/i18n";
import { listTenants, type Tenant } from "@/lib/platform";
import { useSchema } from "@/lib/schema";

const STANDING_FILTERS = ["all", ...DEADLINE_STANDINGS.slice(0, 3)] as const;

/** A standing an operator must act on is shown in the warning colours; the rest neutrally. */
function standingTone(standing: string | undefined): string {
  if (standing === "breached") return "bg-red-50 text-red-700";
  if (standing === "approaching") return "bg-amber-50 text-amber-800";
  return "bg-surface-soft text-ink-muted";
}

function Failure({ err, operation }: { err: unknown; operation: string }) {
  return (
    <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
      <RefusalNotice error={err} operation={operation} />
    </div>
  );
}

/** One request: its facts, and the moves it offers. */
function RequestCard({
  handle,
  tenantName,
  viewerUserId,
  onChanged,
}: {
  handle: DeletionRequestHandle;
  tenantName: string | null;
  viewerUserId: string | null;
  onChanged: (next: DeletionRequestHandle, act: "verify" | "reject" | "extend") => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-line bg-white p-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-mono text-xs text-ink-muted">{handle.requestId}</div>
          <div className="mt-0.5 text-sm font-semibold text-ink">
            {tenantName ?? handle.tenantId}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-muted">
            <Badge value={handle.status} label={codeLabel(handle.status)} />
            <span>
              {tr("deletionRequests.deadline", { at: formatCell(handle.deadlineAt, "date") })}
            </span>
            {handle.standing !== undefined && (
              <span
                className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${standingTone(handle.standing)}`}
              >
                {codeLabel(handle.standing)}
              </span>
            )}
            {(handle.deadlineExtendedAt ?? null) !== null && (
              <span>{tr("deletionRequests.extendedOnce")}</span>
            )}
          </div>
        </div>
        <button
          className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
        >
          {open ? tr("deletionRequests.hideActions") : tr("deletionRequests.actOnRequest")}
        </button>
      </div>
      <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
        <dt className="text-ink-faint">{tr("deletionRequests.submitted")}</dt>
        <dd className="text-ink">{formatCell(handle.submittedAt, "date")}</dd>
        {handle.verifiedAt !== null && (
          <>
            <dt className="text-ink-faint">{tr("deletionRequests.verified")}</dt>
            <dd className="text-ink">
              {formatCell(handle.verifiedAt, "date")}
              {handle.verificationMethod !== null && ` · ${codeLabel(handle.verificationMethod)}`}
            </dd>
          </>
        )}
        {handle.executeNotBefore !== null && (
          <>
            <dt className="text-ink-faint">{tr("deletionRequests.runsNoEarlierThan")}</dt>
            <dd className="text-ink">{formatCell(handle.executeNotBefore, "date")}</dd>
          </>
        )}
        {handle.lastAttemptRefusal !== null && (
          <>
            <dt className="text-ink-faint">{tr("deletionRequests.lastAttemptRefused")}</dt>
            <dd className="font-mono text-amber-800">{handle.lastAttemptRefusal}</dd>
          </>
        )}
        {handle.lastAttemptRefusalWithheld === true && (
          <>
            <dt className="text-ink-faint">{tr("deletionRequests.lastAttemptRefused")}</dt>
            <dd className="text-amber-800">{tr("deletionRequests.refusalWithheld")}</dd>
          </>
        )}
        {handle.retryNotBefore !== null && (
          <>
            <dt className="text-ink-faint">{tr("deletionRequests.retryNotBefore")}</dt>
            <dd className="text-ink">
              {formatCell(handle.retryNotBefore, "date")}
              {handle.releaseCount !== null &&
                ` · ${tr("deletionRequests.releasedTimes", { count: handle.releaseCount })}`}
            </dd>
          </>
        )}
        {handle.tombstoneId !== null && (
          <>
            <dt className="text-ink-faint">{tr("deletionRequests.proof")}</dt>
            <dd className="font-mono text-ink">{handle.tombstoneId}</dd>
          </>
        )}
        {handle.tenantReadOnly === false && (
          <dd className="text-amber-800 sm:col-span-2">
            {tr("deletionRequests.tenantNotReadOnly")}
          </dd>
        )}
        {handle.tenantRestored === false && (
          <dd className="text-amber-800 sm:col-span-2">
            {tr("deletionRequests.tenantNotRestored")}
          </dd>
        )}
      </dl>
      {open && (
        <div className="mt-4 border-t border-line pt-4">
          <DeletionRequestActions
            handle={handle}
            viewerUserId={viewerUserId}
            onChanged={onChanged}
          />
        </div>
      )}
    </div>
  );
}

export default function DeletionRequestsPage(): ReactElement {
  const { schema } = useSchema();
  const viewerUserId = typeof schema?.viewer?.userId === "string" ? schema.viewer.userId : null;

  const [tenants, setTenants] = useState<ReadonlyArray<Tenant> | null>(null);
  const tenantName = useMemo(() => {
    const byId = new Map((tenants ?? []).map((t) => [t.id, t.name] as const));
    return (id: string): string | null => byId.get(id) ?? null;
  }, [tenants]);
  useEffect(() => {
    listTenants({ limit: 200 })
      .then((page) => setTenants(page.data))
      .catch(() => setTenants([]));
  }, []);

  // The submit form.
  const [tenantId, setTenantId] = useState("");
  const [subject, setSubject] = useState("");
  const [notes, setNotes] = useState("");
  // One key per intended submission: a retry of the same form reuses it, so the server answers the
  // request it already opened rather than opening a second one for the same subject.
  const [submissionKey, setSubmissionKey] = useState(() => newSubmissionKey());
  const [submitting, setSubmitting] = useState(false);
  const [submitFailure, setSubmitFailure] = useState<unknown>(null);
  const [submitted, setSubmitted] = useState<DeletionRequestHandle | null>(null);

  // The pending list.
  const [standing, setStanding] = useState<string>("all");
  const [pending, setPending] = useState<PendingPage | null>(null);
  const [pendingFailure, setPendingFailure] = useState<unknown>(null);
  const [pendingBusy, setPendingBusy] = useState(true);

  // Requests acted on or looked up here, keyed by id, newest answer wins.
  const [seen, setSeen] = useState<ReadonlyArray<DeletionRequestHandle>>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const [lookupId, setLookupId] = useState("");
  const [lookupFailure, setLookupFailure] = useState<unknown>(null);

  const [stranded, setStranded] = useState<StrandedPage | null>(null);
  const [strandedFailure, setStrandedFailure] = useState<unknown>(null);
  const [strandedBusy, setStrandedBusy] = useState(false);
  const [acceptNeverCommitted, setAcceptNeverCommitted] = useState<Record<string, boolean>>({});
  const [reconcileFailure, setReconcileFailure] = useState<{ id: string; err: unknown } | null>(
    null,
  );

  const [unproven, setUnproven] = useState<UnprovenPage | null>(null);
  const [unprovenFailure, setUnprovenFailure] = useState<unknown>(null);
  const [unprovenBusy, setUnprovenBusy] = useState(false);

  const loadPending = useCallback(() => {
    setPendingBusy(true);
    setPendingFailure(null);
    listPending(standing === "all" ? undefined : standing)
      .then(setPending)
      .catch((e: unknown) => {
        setPending(null);
        setPendingFailure(e);
      })
      .finally(() => setPendingBusy(false));
  }, [standing]);
  useEffect(() => loadPending(), [loadPending]);

  function remember(handle: DeletionRequestHandle): void {
    setSeen((list) => [handle, ...list.filter((h) => h.requestId !== handle.requestId)]);
  }

  function changed(next: DeletionRequestHandle, act: "verify" | "reject" | "extend"): void {
    remember(next);
    setNotice(
      act === "verify"
        ? tr("deletionRequests.verifiedNotice", { id: next.requestId })
        : act === "reject"
          ? tr("deletionRequests.rejectedNotice", { id: next.requestId })
          : tr("deletionRequests.extendedNotice", {
              id: next.requestId,
              at: formatCell(next.deadlineAt, "date"),
            }),
    );
    loadPending();
  }

  async function submit(): Promise<void> {
    setSubmitting(true);
    setSubmitFailure(null);
    setSubmitted(null);
    try {
      const handle = await submitRequest(
        {
          tenantId: tenantId.trim(),
          subjectIdentifier: subject.trim(),
          ...(notes.trim() !== "" ? { notes: notes.trim() } : {}),
        },
        submissionKey,
      );
      setSubmitted(handle);
      remember(handle);
      setSubject("");
      setNotes("");
      setSubmissionKey(newSubmissionKey());
      loadPending();
    } catch (e) {
      setSubmitFailure(e);
    } finally {
      setSubmitting(false);
    }
  }

  async function lookup(): Promise<void> {
    setLookupFailure(null);
    try {
      remember(await readRequest(lookupId.trim()));
    } catch (e) {
      setLookupFailure(e);
    }
  }

  async function loadStranded(): Promise<void> {
    setStrandedBusy(true);
    setStrandedFailure(null);
    try {
      setStranded(await listStranded());
    } catch (e) {
      setStranded(null);
      setStrandedFailure(e);
    } finally {
      setStrandedBusy(false);
    }
  }

  async function reconcile(id: string): Promise<void> {
    setReconcileFailure(null);
    try {
      const result = await reconcileRequest(id, acceptNeverCommitted[id] === true);
      remember(result);
      setNotice(
        result.reconciliation.applied
          ? tr("deletionRequests.reconciledNotice", {
              id,
              verdict: codeLabel(result.reconciliation.verdict),
            })
          : tr("deletionRequests.reconcileNeedsOperator", {
              id,
              verdict: codeLabel(result.reconciliation.verdict),
            }),
      );
      await loadStranded();
      loadPending();
    } catch (e) {
      setReconcileFailure({ id, err: e });
    }
  }

  async function runAudit(): Promise<void> {
    setUnprovenBusy(true);
    setUnprovenFailure(null);
    try {
      setUnproven(await auditUnproven());
    } catch (e) {
      setUnproven(null);
      setUnprovenFailure(e);
    } finally {
      setUnprovenBusy(false);
    }
  }

  const pendingIds = new Set((pending?.data ?? []).map((h) => h.requestId));
  const elsewhere = seen.filter((h) => !pendingIds.has(h.requestId));

  return (
    <>
      <Topbar title={tr("common.deletionRequests")} subtitle={tr("deletionRequests.subtitle")} />
      <div className="space-y-8 px-8 py-6">
        {notice !== null && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            {notice}
          </div>
        )}

        <section className="rounded-xl border border-line bg-white p-6">
          <h2 className="text-sm font-bold tracking-tight text-ink">
            {tr("deletionRequests.submitTitle")}
          </h2>
          <p className="mt-1 text-sm text-ink-muted">{tr("deletionRequests.submitHelp")}</p>
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <label className="label" htmlFor="dreq-tenant">
                {tr("deletionRequests.workspace")}
              </label>
              {tenants !== null && tenants.length > 0 ? (
                <select
                  id="dreq-tenant"
                  className="field"
                  value={tenantId}
                  onChange={(e) => setTenantId(e.target.value)}
                >
                  <option value="">{tr("deletionRequests.chooseWorkspace")}</option>
                  {tenants.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="dreq-tenant"
                  className="field font-mono"
                  placeholder={tr("deletionRequests.workspaceIdPlaceholder")}
                  value={tenantId}
                  onChange={(e) => setTenantId(e.target.value)}
                />
              )}
            </div>
            <div>
              <label className="label" htmlFor="dreq-subject">
                {tr("deletionRequests.subject")}
              </label>
              <input
                id="dreq-subject"
                className="field"
                maxLength={500}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
              />
              <p className="mt-1 text-[11px] text-ink-faint">
                {tr("deletionRequests.subjectHelp")}
              </p>
            </div>
            <div className="md:col-span-2">
              <label className="label" htmlFor="dreq-notes">
                {tr("deletionRequests.notes")}
              </label>
              <textarea
                id="dreq-notes"
                className="field"
                rows={2}
                maxLength={2000}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
              <p className="mt-1 text-[11px] text-ink-faint">{tr("deletionRequests.notesHelp")}</p>
            </div>
          </div>
          {submitFailure !== null && (
            <div className="mt-3">
              <Failure err={submitFailure} operation="POST /v1/platform/deletion-requests" />
            </div>
          )}
          {submitted !== null && (
            <p className="mt-3 text-sm text-emerald-800">
              {tr("deletionRequests.submittedNotice", {
                id: submitted.requestId,
                at: formatCell(submitted.deadlineAt, "date"),
              })}
            </p>
          )}
          <button
            className="mt-4 rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
            disabled={submitting || tenantId.trim() === "" || subject.trim() === ""}
            onClick={() => void submit()}
          >
            {submitting ? tr("deletionRequests.submitting") : tr("deletionRequests.submit")}
          </button>
        </section>

        <section>
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-bold tracking-tight text-ink">
              {tr("deletionRequests.pendingTitle")}
            </h2>
            <select
              className="field ms-auto w-auto"
              value={standing}
              onChange={(e) => setStanding(e.target.value)}
              aria-label={tr("deletionRequests.standing")}
            >
              {STANDING_FILTERS.map((s) => (
                <option key={s} value={s}>
                  {s === "all" ? tr("deletionRequests.allStandings") : codeLabel(s)}
                </option>
              ))}
            </select>
            <button
              className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft"
              onClick={loadPending}
            >
              {tr("deletionRequests.refresh")}
            </button>
          </div>
          {pending !== null && (
            <p className="mb-3 text-xs text-ink-muted">
              {tr("deletionRequests.pendingHelp", { days: pending.warningDays })}
            </p>
          )}
          {pendingFailure !== null && (
            <Failure err={pendingFailure} operation="GET /v1/platform/deletion-requests/pending" />
          )}
          {pending !== null && pending.unreadable.length > 0 && (
            <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              {tr("deletionRequests.unreadableRows", {
                count: pending.unreadable.length,
                ids: pending.unreadable
                  .map((u) => u.requestId ?? tr("deletionRequests.noId"))
                  .join(", "),
              })}
            </div>
          )}
          {pending !== null && !pending.complete && (
            <p className="mb-3 text-xs text-amber-800">
              {tr("deletionRequests.pendingIncomplete")}
            </p>
          )}
          <div className="space-y-3">
            {pendingBusy && pending === null && pendingFailure === null ? (
              <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
            ) : pending !== null && pending.data.length === 0 ? (
              <p className="text-sm text-ink-muted">{tr("deletionRequests.noPending")}</p>
            ) : (
              (pending?.data ?? []).map((h) => (
                <RequestCard
                  key={h.requestId}
                  handle={h}
                  tenantName={tenantName(h.tenantId)}
                  viewerUserId={viewerUserId}
                  onChanged={changed}
                />
              ))
            )}
          </div>
        </section>

        <section>
          <h2 className="mb-2 text-sm font-bold tracking-tight text-ink">
            {tr("deletionRequests.lookupTitle")}
          </h2>
          <p className="mb-3 text-xs text-ink-muted">{tr("deletionRequests.lookupHelp")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              className="field w-80 font-mono"
              placeholder={tr("deletionRequests.lookupPlaceholder")}
              value={lookupId}
              onChange={(e) => setLookupId(e.target.value)}
              aria-label={tr("deletionRequests.lookupTitle")}
            />
            <button
              className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft disabled:opacity-60"
              disabled={lookupId.trim() === ""}
              onClick={() => void lookup()}
            >
              {tr("deletionRequests.open")}
            </button>
          </div>
          {lookupFailure !== null && (
            <div className="mt-3">
              <Failure err={lookupFailure} operation="GET /v1/platform/deletion-requests/{id}" />
            </div>
          )}
          {elsewhere.length > 0 && (
            <div className="mt-3 space-y-3">
              {elsewhere.map((h) => (
                <RequestCard
                  key={h.requestId}
                  handle={h}
                  tenantName={tenantName(h.tenantId)}
                  viewerUserId={viewerUserId}
                  onChanged={changed}
                />
              ))}
            </div>
          )}
        </section>

        <section>
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-bold tracking-tight text-ink">
              {tr("deletionRequests.strandedTitle")}
            </h2>
            <button
              className="ms-auto rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft disabled:opacity-60"
              disabled={strandedBusy}
              onClick={() => void loadStranded()}
            >
              {strandedBusy ? tr("common.loading") : tr("deletionRequests.loadStranded")}
            </button>
          </div>
          <p className="mb-3 text-xs text-ink-muted">{tr("deletionRequests.strandedHelp")}</p>
          {strandedFailure !== null && (
            <Failure
              err={strandedFailure}
              operation="GET /v1/platform/deletion-requests/stranded"
            />
          )}
          {stranded !== null && stranded.unreadable.length > 0 && (
            <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              {tr("deletionRequests.unreadableRows", {
                count: stranded.unreadable.length,
                ids: stranded.unreadable
                  .map((u) => u.requestId ?? tr("deletionRequests.noId"))
                  .join(", "),
              })}
            </div>
          )}
          {stranded !== null && stranded.data.length === 0 && stranded.unreadable.length === 0 && (
            <p className="text-sm text-ink-muted">{tr("deletionRequests.noStranded")}</p>
          )}
          <div className="space-y-3">
            {(stranded?.data ?? []).map((row) => (
              <div
                key={row.requestId}
                className="rounded-xl border border-line bg-white p-4 text-sm"
              >
                <div className="font-mono text-xs text-ink-muted">{row.requestId}</div>
                <div className="mt-0.5 font-semibold text-ink">
                  {tenantName(row.tenantId) ?? row.tenantId}
                </div>
                <p className="mt-1 text-xs text-ink-muted">
                  {tr("deletionRequests.verdict", {
                    verdict: codeLabel(row.reconciliation.verdict),
                  })}
                  {row.reconciliation.detail !== null && ` · ${row.reconciliation.detail}`}
                </p>
                {row.reconciliation.verdict === "never_committed" && (
                  <label className="mt-2 flex items-center gap-2 text-xs text-ink">
                    <input
                      type="checkbox"
                      checked={acceptNeverCommitted[row.requestId] === true}
                      onChange={(e) =>
                        setAcceptNeverCommitted((m) => ({
                          ...m,
                          [row.requestId]: e.target.checked,
                        }))
                      }
                    />
                    {tr("deletionRequests.acceptNeverCommitted")}
                  </label>
                )}
                <button
                  className="mt-2 rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft"
                  onClick={() => void reconcile(row.requestId)}
                >
                  {tr("deletionRequests.reconcile")}
                </button>
                {reconcileFailure?.id === row.requestId && (
                  <div className="mt-2">
                    <Failure
                      err={reconcileFailure.err}
                      operation="POST /v1/platform/deletion-requests/{id}/reconcile"
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>

        <section>
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-bold tracking-tight text-ink">
              {tr("deletionRequests.auditTitle")}
            </h2>
            <button
              className="ms-auto rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft disabled:opacity-60"
              disabled={unprovenBusy}
              onClick={() => void runAudit()}
            >
              {unprovenBusy ? tr("common.loading") : tr("deletionRequests.runAudit")}
            </button>
          </div>
          <p className="mb-3 text-xs text-ink-muted">{tr("deletionRequests.auditHelp")}</p>
          {unprovenFailure !== null && (
            <Failure
              err={unprovenFailure}
              operation="GET /v1/platform/deletion-requests/unproven"
            />
          )}
          {unproven !== null && unproven.clean && (
            <p className="text-sm text-emerald-800">{tr("deletionRequests.auditClean")}</p>
          )}
          {unproven !== null && !unproven.clean && (
            <ul className="space-y-2">
              {unproven.findings.map((f) => (
                <li
                  key={`${f.requestId}:${f.tombstoneId}`}
                  className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
                >
                  {trn("deletionRequests.auditFinding", {
                    id: <span className="font-mono">{f.requestId}</span>,
                    proof: <span className="font-mono">{f.tombstoneId}</span>,
                  })}
                  <div className="mt-1 text-xs">{f.detail}</div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
