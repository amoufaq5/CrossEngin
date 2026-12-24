"use client";

import { Fragment, useCallback, useEffect, useState } from "react";

import { Badge } from "@/components/Badge";
import { DesignSummaryPanel } from "@/components/DesignSummary";
import { DiffView } from "@/components/DiffView";
import { RevisionNotice } from "@/components/RevisionNotice";
import { SchemaView } from "@/components/SchemaView";
import { Topbar } from "@/components/Topbar";
import { requestFailureSentence } from "@/lib/request-failure";
import {
  approveReview,
  designedByLabel,
  getReview,
  listReviews,
  rejectReview,
  ReviewConflictError,
  reviewStats,
  type ReviewCounts,
  type ReviewDecision,
  type ReviewDetail,
  type LabelCollision,
  type ReviewListItem,
  type RiskFinding,
  type RiskLevel,
} from "@/lib/reviews";
import { tr, trn, uiIntlTag } from "@/lib/i18n";

const STATUS_FILTERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "all", label: tr("common.all") },
  { value: "pending", label: tr("platformReviews.pending") },
  { value: "approved", label: tr("platformReviews.approved") },
  { value: "rejected", label: tr("platformReviews.rejected") },
];

const NOTES_MAX = 2000;

const RISK_LABEL: Record<RiskLevel, string> = {
  high: tr("platformReviews.high"),
  medium: tr("platformReviews.medium"),
  low: tr("platformReviews.low"),
};

const RISK_CHIP: Record<RiskLevel, string> = {
  high: "bg-brand text-white ring-1 ring-brand-700",
  medium: "bg-amber-50 text-amber-700 ring-1 ring-amber-600/30",
  low: "bg-surface-sunken text-ink-muted ring-1 ring-line",
};

function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(uiIntlTag());
}

export default function DesignReviewsPage() {
  const [counts, setCounts] = useState<ReviewCounts | null>(null);
  const [items, setItems] = useState<ReadonlyArray<ReviewListItem>>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [reviewStatus, setReviewStatus] = useState<string>("pending");
  const [tenantInput, setTenantInput] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [busy, setBusy] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [acting, setActing] = useState<ReviewDecision | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);

  const load = useCallback(() => {
    setBusy(true);
    setError(null);
    listReviews({ reviewStatus, tenantId, limit: 50 })
      .then((page) => {
        setItems(page.data);
        setNextCursor(page.nextCursor);
      })
      .catch((e: unknown) => setError(requestFailureSentence(e)))
      .finally(() => setBusy(false));
  }, [reviewStatus, tenantId]);

  useEffect(() => load(), [load]);

  const refreshStats = useCallback(() => {
    reviewStats()
      .then((c) => setCounts(c))
      .catch(() => undefined);
  }, []);

  useEffect(() => refreshStats(), [refreshStats]);

  const loadMore = useCallback(() => {
    if (nextCursor === null) return;
    setLoadingMore(true);
    listReviews({ reviewStatus, tenantId, limit: 50, cursor: nextCursor })
      .then((page) => {
        setItems((prev) => [...prev, ...page.data]);
        setNextCursor(page.nextCursor);
      })
      .catch((e: unknown) => setError(requestFailureSentence(e)))
      .finally(() => setLoadingMore(false));
  }, [reviewStatus, tenantId, nextCursor]);

  const openDetail = useCallback((id: string) => {
    setDetail(null);
    setDetailError(null);
    setConflict(null);
    setNotes("");
    setDetailBusy(true);
    getReview(id)
      .then((d) => setDetail(d))
      .catch((e: unknown) => setDetailError(e instanceof Error ? e.message : String(e)))
      .finally(() => setDetailBusy(false));
  }, []);

  function toggleRow(id: string) {
    setNotice(null);
    if (openId === id) {
      setOpenId(null);
      setDetail(null);
      return;
    }
    setOpenId(id);
    openDetail(id);
  }

  async function decide(id: string, decision: ReviewDecision) {
    setActing(decision);
    setConflict(null);
    setNotice(null);
    setDetailError(null);
    try {
      const review = await (decision === "approve"
        ? approveReview(id, notes)
        : rejectReview(id, notes));
      setDetail((prev) =>
        prev === null ? prev : { ...prev, review: { ...prev.review, ...review } },
      );
      setNotice(
        `${decision === "approve" ? tr("platformReviews.approved") : tr("platformReviews.rejected")} “${review.name}”.`,
      );
      setNotes("");
      load();
      refreshStats();
    } catch (e) {
      if (e instanceof ReviewConflictError) {
        // Another operator decided first — show it inline and pull the fresh row.
        setConflict(e.message);
        openDetail(id);
        load();
        refreshStats();
      } else {
        setDetailError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setActing(null);
    }
  }

  const highCount = items.filter((r) => r.risk.level === "high").length;

  return (
    <>
      <Topbar
        title={tr("common.designReviews")}
        subtitle={tr("platformReviews.aiGeneratedSystemsAwaitingPlatform")}
      />
      <div className="px-8 py-6">
        <section className="mb-8 grid grid-cols-2 gap-4 lg:grid-cols-4">
          <Stat
            label={tr("platformReviews.pending")}
            value={counts ? counts.pending : null}
            accent={(counts?.pending ?? 0) > 0}
          />
          <Stat label={tr("platformReviews.approved")} value={counts ? counts.approved : null} />
          <Stat label={tr("platformReviews.rejected")} value={counts ? counts.rejected : null} />
          <Stat label={tr("platformReviews.total")} value={counts ? counts.total : null} />
        </section>

        <div className="mb-4 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 rounded-lg border border-line bg-white p-1">
            {STATUS_FILTERS.map((f) => (
              <button
                key={f.value}
                onClick={() => setReviewStatus(f.value)}
                className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                  reviewStatus === f.value
                    ? "bg-brand text-white"
                    : "text-ink-muted hover:bg-surface-soft hover:text-ink"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              setTenantId(tenantInput.trim());
            }}
            className="flex items-center gap-2"
          >
            <input
              value={tenantInput}
              onChange={(e) => setTenantInput(e.target.value)}
              placeholder={tr("platformReviews.filterTenantId")}
              aria-label={tr("platformReviews.tenantId")}
              className="w-56 rounded-lg border border-line bg-white px-3 py-2 font-mono text-xs text-ink outline-none placeholder:font-sans placeholder:text-ink-faint focus:border-brand"
            />
            {tenantId !== "" && (
              <button
                type="button"
                onClick={() => {
                  setTenantInput("");
                  setTenantId("");
                }}
                className="rounded-lg border border-line px-3 py-2 text-sm text-ink-muted hover:bg-surface-soft"
              >
                {tr("common.clear")}
              </button>
            )}
          </form>

          <button
            onClick={() => {
              load();
              refreshStats();
            }}
            className="rounded-lg border border-line px-3 py-2 text-sm text-ink-muted hover:bg-surface-soft"
          >
            {tr("common.refresh")}
          </button>

          {highCount > 0 && (
            <span className="ms-auto inline-flex items-center gap-2 rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white shadow-tile">
              {trn("platformReviews.highRiskView", { count: highCount })}
            </span>
          )}
        </div>

        {notice && (
          <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
            {notice}
          </div>
        )}
        {error && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {trn("platformReviews.couldNotLoadDesignReviews", { error })}
          </div>
        )}

        <div className="overflow-hidden rounded-xl border border-line bg-white">
          <table className="data-table">
            <thead>
              <tr>
                <th>{tr("platformReviews.proposal")}</th>
                <th>{tr("common.tenant")}</th>
                <th>{tr("platformReviews.risk")}</th>
                <th>{tr("common.provider")}</th>
                <th>{tr("common.created")}</th>
                <th>{tr("common.review")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {busy && items.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-ink-faint">
                    {tr("common.loading")}
                  </td>
                </tr>
              )}
              {!busy && items.length === 0 && !error && (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-ink-faint">
                    {tr("platformReviews.nothingAwaitingReview")}
                  </td>
                </tr>
              )}
              {items.map((r) => {
                const high = r.risk.level === "high";
                const open = openId === r.id;
                return (
                  <Fragment key={r.id}>
                    <tr>
                      <td
                        className={
                          high ? "border-s-4 border-s-brand" : "border-s-4 border-s-transparent"
                        }
                      >
                        <div className="max-w-[24rem]">
                          <div className="truncate font-semibold text-ink" title={r.name}>
                            {r.name}
                          </div>
                          <div className="truncate text-xs text-ink-faint" title={r.description}>
                            {r.description || "—"}
                          </div>
                        </div>
                      </td>
                      <td>
                        <span
                          className="block max-w-[10rem] truncate font-mono text-xs text-ink-muted"
                          title={r.tenantId}
                        >
                          {r.tenantId}
                        </span>
                      </td>
                      <td>
                        <RiskChip level={r.risk.level} findings={r.risk.findings.length} />
                      </td>
                      <td className="text-ink-muted">{r.providerLabel ?? "—"}</td>
                      <td className="whitespace-nowrap text-ink-muted">
                        {formatWhen(r.createdAt)}
                      </td>
                      <td>
                        <Badge value={r.reviewStatus} />
                      </td>
                      <td className="text-end">
                        <button
                          onClick={() => toggleRow(r.id)}
                          className="text-sm font-semibold text-brand-600 hover:text-brand-700"
                        >
                          {open ? tr("common.close") : tr("common.review")}
                        </button>
                      </td>
                    </tr>
                    {open && (
                      <tr>
                        <td colSpan={7}>
                          <div
                            className={`-mx-3 -my-2 bg-white px-6 py-5 ${high ? "border-s-4 border-s-brand" : ""}`}
                          >
                            {detailBusy && detail === null && (
                              <p className="text-sm text-ink-muted">
                                {tr("platformReviews.loadingRiskReport")}
                              </p>
                            )}
                            {detailError && (
                              <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
                                {detailError}
                              </div>
                            )}
                            {conflict && (
                              <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800">
                                {conflict}
                              </div>
                            )}
                            {detail !== null && (
                              <DetailPanel
                                detail={detail}
                                notes={notes}
                                onNotes={setNotes}
                                acting={acting}
                                onDecide={(d) => void decide(r.id, d)}
                              />
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex items-center gap-3">
          <p className="text-xs text-ink-faint">
            {trn("common.shown", {
              length: items.length,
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

function DetailPanel({
  detail,
  notes,
  onNotes,
  acting,
  onDecide,
}: {
  detail: ReviewDetail;
  notes: string;
  onNotes: (v: string) => void;
  acting: ReviewDecision | null;
  onDecide: (d: ReviewDecision) => void;
}) {
  const { review, risk, schema, diff, revision } = detail;
  const decided = review.reviewStatus === "approved" || review.reviewStatus === "rejected";
  const high = risk.level === "high";

  return (
    <div className="space-y-5">
      <div
        className={`flex flex-wrap items-center gap-3 rounded-xl px-4 py-3 ${
          high
            ? "bg-brand-50 ring-1 ring-brand-200"
            : risk.level === "medium"
              ? "bg-amber-50 ring-1 ring-amber-200"
              : "bg-surface-soft ring-1 ring-line"
        }`}
      >
        <RiskChip level={risk.level} findings={risk.findings.length} />
        <span className={`text-sm font-semibold ${high ? "text-brand-700" : "text-ink"}`}>
          {high
            ? tr("platformReviews.highRiskWorkThroughEvery")
            : risk.level === "medium"
              ? tr("platformReviews.mediumRiskCheckFindingsBelow")
              : tr("platformReviews.lowRiskNoBlockingIssues")}
        </span>
        <span className="ms-auto font-mono text-[11px] text-ink-faint" title={review.manifestHash}>
          {review.manifestHash.slice(0, 16)}
        </span>
      </div>

      <div>
        <div className="label">{tr("platformReviews.findings")}</div>
        {risk.findings.length === 0 ? (
          <p className="text-sm text-ink-muted">
            {tr("platformReviews.automatedCheckRaisedNoFindings")}
          </p>
        ) : (
          <ul className="divide-y divide-line rounded-xl border border-line">
            {risk.findings.map((f, i) => (
              <FindingRow key={`${f.code}-${i}`} finding={f} />
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <CountPill label={tr("common.entities")} value={risk.counts.entities} />
        <CountPill label={tr("common.fields")} value={risk.counts.fields} />
        <CountPill label={tr("common.roles")} value={risk.counts.roles} />
        <CountPill label={tr("common.relations")} value={risk.counts.relations} />
        <CountPill
          label={tr("common.sensitiveFields")}
          value={risk.counts.sensitiveFields}
          accent={risk.counts.sensitiveFields > 0}
        />
      </div>

      {revision !== undefined && (
        <div>
          <div className="label">{tr("platformReviews.revision")}</div>
          <RevisionNotice revision={revision} />
        </div>
      )}

      {detail.changeSummary !== undefined && (
        <div>
          <div className="label">{tr("common.plainLanguage")}</div>
          <DesignSummaryPanel
            summary={detail.changeSummary}
            audience="reviewer"
            proposalId={review.id}
          />
        </div>
      )}

      {detail.labelCollisions !== undefined && detail.labelCollisions.length > 0 && (
        <LabelCollisions collisions={detail.labelCollisions} />
      )}

      {diff !== undefined && (
        <div>
          <div className="label">{tr("common.changesActivation")}</div>
          <p className="mb-3 text-sm text-ink-muted">
            {tr("platformReviews.whatApprovingProposalWillDo")}
          </p>
          <DiffView diff={diff} />
        </div>
      )}

      {schema !== undefined && (
        <div>
          <div className="label">{tr("common.designedSchema")}</div>
          {/* Keyed by review: collapse state must not leak between proposals. */}
          <SchemaView key={review.id} schema={schema} />
        </div>
      )}

      {decided ? (
        <div className="rounded-xl border border-line bg-surface-soft px-4 py-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Badge value={review.reviewStatus} />
            <span className="text-ink-muted">
              {trn("platformReviews.by", {
                v0: review.reviewedBy ?? "—",
                v1: review.reviewedAt ? ` · ${formatWhen(review.reviewedAt)}` : "",
                v2:
                  designedByLabel(review) !== null
                    ? tr("platformReviews.designed2", { v0: designedByLabel(review) ?? "" })
                    : "",
              })}
            </span>
          </div>
          {review.reviewNotes && <p className="mt-2 text-ink">{review.reviewNotes}</p>}
        </div>
      ) : (
        <div className="space-y-2">
          {designedByLabel(review) !== null && (
            <p className="text-sm text-ink-muted">
              {trn("platformReviews.designed", { v0: designedByLabel(review) })}
            </p>
          )}
          <label className="label" htmlFor={`notes-${review.id}`}>
            {tr("platformReviews.reviewNotes")}
          </label>
          <textarea
            id={`notes-${review.id}`}
            value={notes}
            maxLength={NOTES_MAX}
            rows={3}
            onChange={(e) => onNotes(e.target.value.slice(0, NOTES_MAX))}
            placeholder={tr("platformReviews.whyDecisionRecordedReview")}
            className="field font-normal"
          />
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-[11px] text-ink-faint">
              {notes.length} / {NOTES_MAX}
            </span>
            <div className="ms-auto flex items-center gap-2">
              <button
                onClick={() => onDecide("reject")}
                disabled={acting !== null}
                className="btn-danger"
              >
                {acting === "reject" ? tr("common.rejecting") : tr("common.reject")}
              </button>
              <button
                onClick={() => onDecide("approve")}
                disabled={acting !== null}
                className="btn-primary"
              >
                {acting === "approve" ? tr("common.approving") : tr("common.approve")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function FindingRow({ finding }: { finding: RiskFinding }) {
  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3">
      <span
        className={`mt-0.5 inline-flex shrink-0 items-center rounded-md px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide ${RISK_CHIP[finding.level]}`}
      >
        {RISK_LABEL[finding.level]}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-ink">{finding.message}</p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[11px] text-ink-faint">{finding.code}</span>
          {finding.entities.map((e) => (
            <span key={e} className="chip">
              {e}
            </span>
          ))}
        </div>
      </div>
    </li>
  );
}

function RiskChip({ level, findings }: { level: RiskLevel; findings: number }) {
  const suffix =
    findings === 0
      ? tr("platformReviews.noFindings")
      : tr("platformReviews.nFindings", { count: findings });
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-bold ${RISK_CHIP[level]}`}
    >
      {trn("platformReviews.risk2", {
        v0: RISK_LABEL[level],
        span: (
          <span className={`font-medium ${level === "high" ? "text-white/80" : "opacity-70"}`}>
            · {suffix}
          </span>
        ),
      })}
    </span>
  );
}

function CountPill({ label, value, accent }: { label: string; value: number; accent?: boolean }) {
  return (
    <div
      className={`rounded-lg border px-3 py-1.5 ${
        accent ? "border-brand-200 bg-brand-50" : "border-line bg-surface-soft"
      }`}
    >
      <div className={`text-sm font-black ${accent ? "text-brand-700" : "text-ink"}`}>
        {value.toLocaleString(uiIntlTag())}
      </div>
      <div className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">{label}</div>
    </div>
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

/**
 * The fields a design labels identically in one language (ADR-0560). Not a refusal: a person filling
 * in the form cannot tell such fields apart, which a reviewer should see before approving.
 */
function LabelCollisions({ collisions }: { collisions: readonly LabelCollision[] }) {
  return (
    <div>
      <div className="label">{tr("diffView.labelCollisions")}</div>
      <p className="mb-2 text-sm text-ink-muted">{tr("diffView.labelCollisionsExplain")}</p>
      <ul className="divide-y divide-line rounded-xl border border-amber-200 bg-amber-50">
        {collisions.map((c) => (
          <li
            key={`${c.entity}-${c.locale}-${c.fields.join("-")}`}
            className="px-3 py-2 text-sm text-ink"
          >
            {trn("diffView.labelCollisionRow", {
              entity: <code className="font-mono text-xs">{c.entity}</code>,
              locale: <code className="font-mono text-xs">{c.locale}</code>,
              label: <bdi className="font-semibold">{c.label}</bdi>,
              fields: (
                <span className="inline-flex flex-wrap gap-1">
                  {c.fields.map((f) => (
                    <code key={f} className="rounded bg-surface-soft px-1 font-mono text-xs">
                      {f}
                    </code>
                  ))}
                </span>
              ),
            })}
          </li>
        ))}
      </ul>
    </div>
  );
}
