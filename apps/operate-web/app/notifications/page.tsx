"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";

import { Topbar } from "@/components/Topbar";
import {
  decidedAtOf,
  decisionOf,
  describeReadStateFailure,
  extendPartitionOnto,
  fetchUnreadPartitionCovering,
  isDigest,
  listNotifications,
  markNoticeRead,
  markReadThrough,
  noticeReadState,
  noticeReadStateTitle,
  partitionPagesAfter,
  readStateFailureHeading,
  readStateWriteFailure,
  reportUnreadBadgeCount,
  unreadCountLabel,
  READ_STATE_MAY_MARK,
  type NoticeReadState,
  type ReadStateFailure,
  type ReadStateKind,
  type TenantNotification,
  type UnreadPartition,
} from "@/lib/notifications";
import { codeLabel, tr, trn, uiIntlTag } from "@/lib/i18n";

/**
 * The page the unread badge points at, and the reason it exists.
 *
 * The badge used to hang off "AI Studio". Its accurate figure — the server's per-viewer unread
 * count over every in-app notice — was a *superset* of what `/setup` shows, which is review
 * decisions and digests; its degraded figure happened to be exactly that union, so while the
 * read-state routes were unmounted the badge equalled the items behind the link and nobody noticed.
 * Measured live on three delivered notices — a review decision, a digest with no rendered copy and
 * an `invoice.overdue` — mounting them made the badge read 3 where `/setup` renders 1, with no
 * surface anywhere for the other two. So the deployment default was withheld on the absence of this
 * page, and the page's one job is that its subject **is** the badge's subject: every `in_app`
 * notice, read state shown, read state clearable.
 */

/**
 * One page of the list, and the size of the partition window read beside it. The unread count is
 * exact and depends on no window (ADR-0476); the per-row read state comes from the partition, which
 * pages over the same listing ordering (`ORDER BY queued_at DESC, dispatch_id`) with the same cursor,
 * so this page extends the partition every time it loads more of the list and every loaded row has
 * an answer (ADR-0478). It used to read one 200-notice window and mark everything past it Unknown.
 */
const PAGE_LIMIT = 50;

const CHANNEL = "in_app";

/** Where a digest's rendered body and a decision's notes are shown. */
const STUDIO_PATH = "/setup";

/**
 * How each read state *draws*. A total map so a fourth state cannot inherit whichever branch an
 * `if`-chain happened to end on — and the three are deliberately not two shades of one thing:
 * `unexamined` is "nobody looked", which must not be drawn as the reassuring one.
 *
 * The dot and the label only. The row's **sentence** comes from `noticeReadStateTitle`, because for
 * `unexamined` it depends on *why* there is no answer and that is not a property of the row: one
 * sentence here used to serve all four causes and it ended "Refresh to re-ask", which is a remedy
 * that cannot work when the routes are unmounted or the role is ungranted.
 */
const READ_STATE_STYLE: Readonly<
  Record<NoticeReadState, { readonly dot: string; readonly label: string }>
> = Object.freeze({
  unread: { dot: "bg-brand", label: tr("notifications.unread") },
  read: { dot: "bg-transparent ring-1 ring-line", label: tr("notifications.read") },
  unexamined: { dot: "bg-ink-faint/40", label: tr("notifications.unknown") },
});

/** A one-line description of a notice, from whichever of its three sources is populated. */
function summarise(n: TenantNotification): string {
  const automationTitle = n.automation?.title ?? "";
  if (automationTitle !== "") return automationTitle;
  const digestTitle = n.digest?.title?.trim() ?? "";
  if (digestTitle !== "") return digestTitle;
  const name = n.proposal?.name?.trim() ?? "";
  if (name !== "") return name;
  // The template id is the only thing every dispatch carries. Rendered rather than hidden: a notice
  // this build has no copy for is still a notice the viewer received.
  return n.templateId === ""
    ? tr("notifications.notice")
    : codeLabel(n.templateId.replace(/[._]/g, " "));
}

function timeLabel(at: string): string {
  return Number.isNaN(Date.parse(at)) ? at : new Date(at).toLocaleString(uiIntlTag());
}

export default function NotificationsPage(): ReactElement {
  const [notices, setNotices] = useState<ReadonlyArray<TenantNotification>>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [partition, setPartition] = useState<UnreadPartition | null>(null);
  const [readStateFailure, setReadStateFailure] = useState<ReadStateFailure | null>(null);
  const [busy, setBusy] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);

  /**
   * The same guard the user registry carries, for the same reason: "Mark all read" refreshes, so two
   * loads can overlap, and a superseded one resolving last would append its rows and overwrite the
   * cursor with a position in a set this caller was never shown.
   */
  const generation = useRef(0);
  /**
   * The partition's own guard: a re-read after "Mark all read" and an extension after "Load more"
   * can be in flight together, and the extension, built on the older partition, must not land last.
   */
  const partitionGeneration = useRef(0);
  /**
   * The partition as last committed, read synchronously. An extension starts from it and lands onto
   * it, and React state cannot serve either: a closure holds the partition of the render that made
   * it, so an extension built from that copy and landing after "Mark all read" or a per-row mark
   * would lay a pre-mark answer over the post-mark one (ADR-0478 review). Every write goes through
   * `commitPartition`, so the ref and the state cannot disagree.
   */
  const partitionRef = useRef<UnreadPartition | null>(null);
  /** Whether a full re-read is in flight; an extension then defers to a re-read of its own. */
  const fullReadInFlight = useRef(false);
  /** Extensions run one after another, so each starts from where the previous one ended. */
  const extensionChain = useRef<Promise<void>>(Promise.resolve());

  const commitPartition = useCallback((next: UnreadPartition | null) => {
    partitionRef.current = next;
    setPartition(next);
  }, []);

  /** Reads the partition afresh, covering at least `atLeast` notices of the listing. */
  const loadPartition = useCallback(
    (atLeast: number) => {
      const mine = ++partitionGeneration.current;
      fullReadInFlight.current = true;
      fetchUnreadPartitionCovering(CHANNEL, atLeast)
        .then((p) => {
          if (partitionGeneration.current !== mine) return;
          fullReadInFlight.current = false;
          commitPartition(p);
          setReadStateFailure(null);
        })
        .catch((e: unknown) => {
          if (partitionGeneration.current !== mine) return;
          fullReadInFlight.current = false;
          commitPartition(null);
          setReadStateFailure(describeReadStateFailure(e));
        });
    },
    [commitPartition],
  );

  const load = useCallback(() => {
    const mine = ++generation.current;
    setBusy(true);
    setError(null);
    setNextCursor(null);
    listNotifications({ channel: CHANNEL, limit: PAGE_LIMIT })
      .then((page) => {
        if (generation.current !== mine) return;
        setNotices(page.data);
        setNextCursor(page.nextCursor);
      })
      .catch((e: unknown) => {
        if (generation.current !== mine) return;
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (generation.current !== mine) return;
        setBusy(false);
      });
  }, []);

  // Two requests and two independent outcomes, which is the whole shape of this page: the list needs
  // no read-state route, so a deployment that mounts none still gets its notifications. Only the
  // affordances degrade, and the banner below names what is missing.
  useEffect(() => load(), [load]);
  useEffect(() => loadPartition(PAGE_LIMIT), [loadPartition]);

  // The nav badge reads one number and this is where it is written: whenever this page holds the
  // server's unread figure, the badge is told. One rule and one call site rather than a report
  // beside each of the three writers (the initial load, a per-notice mark, a mark-all re-read),
  // which is how two of them come to disagree — and `reportUnreadBadgeCount` is a no-op on a
  // repeat, so an effect over the partition costs nothing when the figure has not moved.
  //
  // `partition === null` publishes NOTHING, deliberately: on the degraded arm this page has no
  // authoritative figure, and the badge's own fallback is a better answer than a zero that would
  // read as "you are up to date".
  useEffect(() => {
    if (partition !== null) reportUnreadBadgeCount(partition.unread);
  }, [partition]);

  // Both conjuncts are load-bearing and neither implies the other. The map answers *may a viewer in
  // this state be offered a control*, which is what a fifth failure kind has to declare rather than
  // inherit; `partition !== null` answers *is there an answer yet*, which covers the first render,
  // where there is no failure and no partition either.
  const readState: ReadStateKind = readStateFailure === null ? "available" : readStateFailure.kind;
  const mayMark = READ_STATE_MAY_MARK[readState] && partition !== null;

  function loadMore(): void {
    const cursor = nextCursor;
    if (cursor === null || loadingMore) return;
    const mine = generation.current;
    setLoadingMore(true);
    listNotifications({ channel: CHANNEL, limit: PAGE_LIMIT, cursor })
      .then((page) => {
        if (generation.current !== mine) return;
        setNotices((prev) => [...prev, ...page.data]);
        setNextCursor(page.nextCursor);
        extendPartition(notices.length + page.data.length);
      })
      .catch((e: unknown) => {
        if (generation.current !== mine) return;
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setLoadingMore(false));
  }

  /**
   * Extends the partition to cover the rows just loaded. A failure here keeps the partition the page
   * already has rather than discarding it: the rows it covered still have their answer, and the new
   * ones say Unknown, which is true of them.
   */
  function extendPartition(atLeast: number): void {
    extensionChain.current = extensionChain.current.then(async () => {
      const from = partitionRef.current;
      // No partition yet (the first read has not landed, or failed) or a re-read in flight: read the
      // whole covering range afresh instead, which supersedes the narrower read in flight.
      if (from === null || fullReadInFlight.current) {
        loadPartition(atLeast);
        return;
      }
      if (from.examined >= atLeast || from.nextCursor === null) return;
      const mine = partitionGeneration.current;
      try {
        const added = await fetchUnreadPartitionCovering(
          CHANNEL,
          atLeast - from.examined,
          partitionPagesAfter(from),
        );
        if (partitionGeneration.current !== mine) return;
        commitPartition(extendPartitionOnto(partitionRef.current, from, added));
      } catch {
        // kept: see above
      }
    });
  }

  async function markOne(n: TenantNotification): Promise<void> {
    setBusyId(n.dispatchId);
    setActionError(null);
    setNotice(null);
    try {
      const result = await markNoticeRead(n.dispatchId);
      // The server's own answer about this one notice, so moving the id is not a guess: `inserted`
      // and `already_read` both mean it is read, and the second is how an `unexamined` row reveals
      // that it already was. Deriving the WHOLE partition from a watermark would be a second
      // implementation of `isUnread` — see `UnreadPartition` — so a mark-all re-reads instead.
      //
      // One consequence worth knowing before reading it as a defect: an `unexamined` row moved here
      // renders **Read** immediately and goes back to **Unknown** on the next Refresh. Both answers
      // are honest and neither is the other's bug — this one is the server's reply about this
      // notice, and that one is the server's partition, which can only speak about ids inside the
      // examined window. The row is written either way; only what the page can be told differs.
      const p = partitionRef.current;
      commitPartition(
        p === null
          ? p
          : {
              ...p,
              readIds: new Set([...p.readIds, n.dispatchId]),
              unreadIds: new Set([...p.unreadIds].filter((id) => id !== n.dispatchId)),
              unread: p.unreadIds.has(n.dispatchId) ? Math.max(0, p.unread - 1) : p.unread,
            },
      );
      setNotice(
        result.outcome === "already_read"
          ? tr("notifications.alreadyRead", {
              v0: result.readAt === null ? "" : ` — ${timeLabel(result.readAt)}`,
            })
          : tr("notifications.markedRead"),
      );
    } catch (e) {
      setActionError(readStateWriteFailure(e));
    } finally {
      setBusyId(null);
    }
  }

  async function markAll(): Promise<void> {
    setMarkingAll(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await markReadThrough();
      // Re-read rather than derive. The watermark decides read-ness through `isUnread`, which also
      // consults the per-notice rows and fails OPEN on an unparseable `queuedAt` — so computing the
      // new partition here would disagree with the server exactly on the notices it is most
      // important not to hide.
      loadPartition(Math.max(PAGE_LIMIT, notices.length));
      setNotice(
        result.clamped
          ? tr("notifications.markedEverythingUpServerS")
          : tr("notifications.markedEverythingRead"),
      );
    } catch (e) {
      setActionError(readStateWriteFailure(e));
    } finally {
      setMarkingAll(false);
    }
  }

  const unreadLabel = partition === null ? null : unreadCountLabel(partition);

  return (
    <>
      <Topbar
        title={tr("notifications.notifications")}
        subtitle={tr("notifications.everythingDeploymentHasDeliveredYou")}
      />
      <div className="px-8 py-6">
        <div className="mb-5 flex flex-wrap items-center gap-3">
          <span className="text-sm text-ink-muted">
            {busy && notices.length === 0
              ? tr("common.loading")
              : tr("notifications.nNotices", { count: notices.length })}
          </span>
          {unreadLabel !== null && <span className="chip">{unreadLabel}</span>}
          <div className="ms-auto flex gap-2">
            {mayMark && (
              <button
                onClick={() => void markAll()}
                disabled={markingAll}
                className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-surface-soft disabled:opacity-60"
              >
                {markingAll ? tr("notifications.marking") : tr("notifications.markAllRead")}
              </button>
            )}
            <button
              onClick={() => {
                load();
                loadPartition(PAGE_LIMIT);
              }}
              className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-surface-soft"
            >
              {tr("common.refresh")}
            </button>
          </div>
        </div>

        {notice && (
          <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
            {notice}
          </div>
        )}
        {actionError && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {actionError}
          </div>
        )}
        {error && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {trn("notifications.couldNotLoadYourNotifications", { error })}
          </div>
        )}

        {/* The degraded arm. The list above renders either way — `listNotifications` needs no
            read-state route — so this says what is missing and names the flag, rather than leaving
            an operator with an inert page or twenty disabled buttons each repeating one sentence. */}
        {readStateFailure !== null && (
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {trn("notifications.yourNoticesListedBelowNothing", {
              span: (
                <span className="font-semibold">{readStateFailureHeading(readStateFailure)}</span>
              ),
              detail: readStateFailure.detail,
            })}
          </div>
        )}

        {!busy && notices.length === 0 && error === null && (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            {tr("notifications.nothingHasBeenDeliveredYou")}
          </div>
        )}

        {notices.length > 0 && (
          <div className="card divide-y divide-line">
            {notices.map((n) => {
              const state: NoticeReadState =
                partition === null ? "unexamined" : noticeReadState(n.dispatchId, partition);
              const style = READ_STATE_STYLE[state];
              // `readState` and not a constant: with no partition every row is `unexamined`, and
              // the cause is the deployment's rather than the row's, so the sentence has to name
              // the real one. Refreshing cannot mount a route or grant a role.
              const title = noticeReadStateTitle(state, readState);
              const decision = decisionOf(n);
              const digest = isDigest(n) ? n.digest : null;
              // A digest's rendered body and a decision's review notes are shown in AI Studio, which
              // is the one place in this app that renders server-rendered notice HTML. Linking there
              // beats a second `dangerouslySetInnerHTML` site.
              // A notice raised by background work names where its remedy is (settings, or the
              // review page), and says it in a sentence of its own under the title.
              const automation = n.automation ?? null;
              const detailHref =
                automation !== null
                  ? automation.href
                  : decision !== null || digest != null
                    ? STUDIO_PATH
                    : null;
              return (
                <div
                  key={n.dispatchId}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3"
                >
                  <span
                    role="img"
                    title={title}
                    aria-label={style.label}
                    className={`h-2.5 w-2.5 shrink-0 rounded-full ${style.dot}`}
                  />
                  <span
                    className={`min-w-0 flex-1 truncate text-sm ${
                      state === "unread" ? "font-semibold text-ink" : "text-ink-muted"
                    }`}
                  >
                    {summarise(n)}
                  </span>
                  {automation !== null && automation.detail !== "" && (
                    <p className="order-last w-full ps-5 text-sm text-ink-muted">
                      {automation.detail}
                    </p>
                  )}
                  {digest != null && (
                    <span className="chip">
                      {trn("notifications.grouped", { v0: digest.itemCount.toString() })}
                    </span>
                  )}
                  {decision !== null && <span className="chip">{decision}</span>}
                  {n.category !== "" && <span className="chip">{codeLabel(n.category)}</span>}
                  <span
                    title={`${style.label} · ${n.templateId}`}
                    className="text-xs tabular-nums text-ink-faint"
                  >
                    {timeLabel(decidedAtOf(n))}
                  </span>
                  {detailHref !== null && (
                    <Link
                      href={detailHref}
                      className="text-sm font-medium text-brand-600 hover:text-brand-700"
                    >
                      {tr("common.open2")}
                    </Link>
                  )}
                  {/* Offered for `unexamined` as well as `unread`: the POST is per dispatch id and
                      independent of the examined window, it is idempotent, and its `already_read`
                      answer is how an unknown row tells you what it actually was. */}
                  {mayMark && state !== "read" && (
                    <button
                      onClick={() => void markOne(n)}
                      disabled={busyId === n.dispatchId}
                      className="rounded-lg bg-brand-50 px-3 py-1 text-sm font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-60"
                    >
                      {busyId === n.dispatchId ? "…" : tr("notifications.markRead")}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {nextCursor !== null && (
          <div className="mt-4">
            <button onClick={loadMore} disabled={loadingMore} className="btn-ghost">
              {loadingMore ? tr("common.loading") : tr("common.loadMore")}
            </button>
          </div>
        )}

        <p className="mt-6 text-xs text-ink-faint">{tr("notifications.listPerRecipientWhatWas")}</p>
      </div>
    </>
  );
}
