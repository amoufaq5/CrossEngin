"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { fetchAccessRequestCounts } from "@/lib/access-requests";
import { listAgentRequests } from "@/lib/agent-requests";
import { deletionRequestsReachable } from "@/lib/deletion-requests";
import { FINANCE_ROLES } from "@/lib/aging";
import { useInbox } from "@/lib/inbox";
import {
  fetchUnreadCount,
  listNotifications,
  recentNoticeCount,
  reportUnreadBadgeCount,
  useUnreadBadgeCount,
} from "@/lib/notifications";
import {
  accessibleEntities,
  entityByName,
  featureEnabled,
  groupByModule,
  roleLabel,
  useSchema,
  viewerIsPerson,
  viewerLabel,
  viewerName,
} from "@/lib/schema";
import { canAccess } from "@/lib/schema";
import { ChatNavLink } from "@/components/ChatNavLink";
import { formatCount } from "@/lib/format";
import { tr, trn } from "@/lib/i18n";

/**
 * The Platform group's links, declared rather than written out three times.
 *
 * The active state used to be *"on /platform and not on /platform/reviews"*, which is a maintained
 * list of siblings written as an exclusion — so the moment a third page landed under `/platform`,
 * "Tenants" lit up for it and nothing said so. `activePlatformHref` resolves by **longest matching
 * prefix** over this array instead, which makes a fourth entry one line and cannot be forgotten.
 */
const PLATFORM_LINKS: ReadonlyArray<{ href: string; label: string }> = [
  { href: "/platform", label: tr("sidebar.tenants") },
  { href: "/platform/users", label: tr("common.users") },
  { href: "/platform/reviews", label: tr("common.designReviews") },
  { href: "/platform/access-requests", label: tr("common.accessRequests") },
  { href: "/platform/incidents", label: tr("common.incidents") },
  { href: "/platform/deletion-requests", label: tr("common.deletionRequests") },
];

/**
 * Shown only when the deletion-request routes answer this person (ADR-0584): a deployment without
 * `--deletion-request-routes` does not mount them, and a role granted none of them is refused, and
 * neither should lead to a page that can only fail.
 */
const DELETION_REQUESTS_HREF = "/platform/deletion-requests";

/** The one platform link that carries a count: the requests a customer is waiting on. */
const ACCESS_REQUESTS_HREF = "/platform/access-requests";

/** The longest declared prefix the path is under, or null when it is under none. */
function activePlatformHref(pathname: string): string | null {
  let best: string | null = null;
  for (const { href } of PLATFORM_LINKS) {
    if (pathname === href || pathname.startsWith(`${href}/`)) {
      if (best === null || href.length > best.length) best = href;
    }
  }
  return best;
}

export function Sidebar({ open = false }: { open?: boolean } = {}) {
  const pathname = usePathname();
  const { schema } = useSchema();
  const [q, setQ] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const groups = useMemo(() => {
    const all = accessibleEntities(schema);
    const needle = q.trim().toLowerCase();
    const filtered =
      needle === ""
        ? all
        : all.filter(
            (e) =>
              e.label.toLowerCase().includes(needle) ||
              (e.moduleLabel ?? e.module).toLowerCase().includes(needle),
          );
    return groupByModule(filtered);
  }, [schema, q]);

  const searching = q.trim() !== "";
  const primaryRole = schema?.viewer?.primaryRole;
  const viewerRoleList = schema?.viewer?.roles;
  // Gate on holding a finance role, and an *unresolved* viewer is not a pass. The old
  // `viewerRoleList === undefined ||` arm was labelled "no viewer (dev) → show", but
  // `roles === undefined` is exactly the unauthenticated state — so the one browser holding no
  // session at all was the one shown the finance navigation. Absent roles hide.
  const showReports =
    viewerRoleList !== undefined && viewerRoleList.some((r) => FINANCE_ROLES.includes(r));
  const hasWht = entityByName(schema, "WhtCertificate") !== undefined;
  const inboxEnabled = featureEnabled(schema, "approvals_inbox", true);
  const { items: inboxItems } = useInbox(inboxEnabled ? schema : null);
  const inboxCount = inboxItems.length;

  // The badge asks "how many notices have you not seen", and the server can answer it: per-user read
  // state (rows + a watermark) scoped to the calling credential. The recency approximation stays as
  // the fallback and is not dead code — a deployment that has not mounted the read-state routes
  // answers 404, and a nav badge must degrade rather than disappear.
  //
  // What moved is WHICH LINK it hangs off, and that was the defect rather than either figure. It
  // used to sit on "AI Studio" → /setup, which renders review decisions and digests; the server's
  // figure counts every unread in-app notice, a strict superset. Measured live on three delivered
  // notices (a review decision, a digest with no rendered copy, an `invoice.overdue`): the badge
  // read **3** and /setup rendered **1**, with no surface anywhere for the other two. The fallback
  // concealed it, because `recentDecisionCount` skipped exactly the notices /setup does not render,
  // so it also read 1 — the approximate badge equalled the items behind the link and the accurate
  // one did not.
  //
  // Now it points at /notifications, which lists every in_app notice and can clear them, so the
  // badge's subject IS the page's subject on both paths. The fallback counts every recent notice for
  // the same reason — a floor over the right subject, where the old narrow count would read zero for
  // a tenant whose only notices are not decisions.
  //
  // The figure is READ from a module-level store and not held here, because this component does not
  // remount: `AppChrome` renders it in the root layout, so the effect below runs once per document
  // load and a count in component state could only ever go up within a session. Marking everything
  // read left the page showing 0 beside a badge still showing the old number — the badge disagreeing
  // with the page it points at. `/notifications` publishes the server's figure whenever it has one,
  // so there is one number rather than two. See `useUnreadBadgeCount`.
  const publishedUnread = useUnreadBadgeCount();
  const unreadCount = publishedUnread ?? 0;

  useEffect(() => {
    let alive = true;
    fetchUnreadCount("in_app")
      .then((count) => alive && reportUnreadBadgeCount(count.unread))
      .catch(() =>
        listNotifications({ channel: "in_app", limit: 50 })
          .then((page) => alive && reportUnreadBadgeCount(recentNoticeCount(page.data)))
          // A failed fetch renders no badge — never an error in the nav.
          .catch(() => alive && reportUnreadBadgeCount(0)),
      );
    return () => {
      alive = false;
    };
  }, []);

  // Read once per document load, like the unread badge. A viewer without the platform-admin grant
  // gets a 403, and a deployment that does not mount the queue a 404; both render no badge, because
  // a nav link must degrade rather than show an error. `null` is "not known", which renders nothing,
  // and is kept apart from 0, which also renders nothing but is a fact.
  const [pendingRequests, setPendingRequests] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    fetchAccessRequestCounts()
      .then((counts) => alive && setPendingRequests(counts.pending))
      .catch(() => alive && setPendingRequests(null));
    return () => {
      alive = false;
    };
  }, []);

  // Agent requests waiting for this person (ADR-0502). The link is shown only when the route answers:
  // a deployment with no agents does not mount it (404) and a credential naming no person is refused
  // (403), and neither should lead to an error page. The server decides which requests this person
  // sees, so the count is theirs.
  const [agentRequests, setAgentRequests] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    listAgentRequests("pending")
      .then((r) => alive && setAgentRequests(r.length))
      .catch(() => alive && setAgentRequests(null));
    return () => {
      alive = false;
    };
  }, []);

  const [deletionRequestsShown, setDeletionRequestsShown] = useState(false);
  useEffect(() => {
    let alive = true;
    deletionRequestsReachable()
      .then((shown) => alive && setDeletionRequestsShown(shown))
      .catch(() => alive && setDeletionRequestsShown(false));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <aside
      className={`${open ? "fixed inset-y-0 start-0 top-14 z-40 flex bg-white shadow-xl" : "hidden"} h-[calc(100vh-3.5rem)] w-64 shrink-0 flex-col border-e border-line md:sticky md:top-14 md:z-auto md:flex md:bg-white/60 md:shadow-none md:backdrop-blur`}
    >
      {primaryRole ? (
        <div className="px-5 pt-4 pb-1">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
            {tr("common.signed")}
          </div>
          {/*
            The person when the server resolves one, else the role — which is what this showed
            before `UiViewer` carried an identity, and is still the right answer for a machine
            credential and for a deployment with no user directory.
          */}
          <Link
            href="/account"
            className={`block text-sm font-bold transition ${
              pathname === "/account" ? "text-brand-700" : "text-ink hover:text-brand-700"
            }`}
            title={tr("common.yourAccount")}
          >
            {viewerLabel(schema)}
          </Link>
          {viewerName(schema) !== null && (
            <div className="text-[11px] text-ink-faint">{roleLabel(schema, primaryRole)}</div>
          )}
          {/* A person's own notification settings (ADR-0569). A credential naming nobody has none. */}
          {viewerIsPerson(schema) && (
            <Link
              href="/account/notifications"
              className={`mt-1 block text-[11px] font-medium transition ${
                pathname === "/account/notifications"
                  ? "text-brand-700"
                  : "text-ink-faint hover:text-brand-700"
              }`}
            >
              {tr("sidebar.notificationSettings")}
            </Link>
          )}
        </div>
      ) : (
        <div className="px-5 pt-4 pb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
          {tr("sidebar.navigation")}
        </div>
      )}

      <div className="px-3 pt-2 pb-2">
        <Link
          href="/"
          className={`mb-1 block rounded-lg px-3 py-2 text-sm font-semibold transition ${
            pathname === "/"
              ? "border-s-2 border-brand bg-brand-50 text-brand-700"
              : "text-ink-muted hover:bg-surface-soft hover:text-ink"
          }`}
        >
          {tr("common.dashboard")}
        </Link>
        {inboxEnabled && (
          <Link
            href="/inbox"
            className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
              pathname === "/inbox"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {trn("sidebar.myInbox", {
              v0: inboxCount > 0 && (
                <span className="ms-auto rounded-full bg-ink px-2 py-0.5 text-[11px] font-semibold text-white">
                  {formatCount(inboxCount)}
                </span>
              ),
            })}
          </Link>
        )}
        {/* Not behind `inboxEnabled`: that flag gates the APPROVALS inbox, which is entity records
            awaiting a workflow transition — a different subject that shares no code and no table
            with the notification stack. Gating this on it would hide a person's notices because a
            tenant turned off approvals. */}
        <Link
          href="/notifications"
          className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
            pathname === "/notifications"
              ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
              : "text-ink-muted hover:bg-surface-soft hover:text-ink"
          }`}
        >
          {trn("sidebar.notifications", {
            v0: unreadCount > 0 && (
              <span className="ms-auto rounded-full bg-ink px-2 py-0.5 text-[11px] font-semibold text-white">
                {formatCount(unreadCount)}
              </span>
            ),
          })}
        </Link>
        {agentRequests !== null && (
          <Link
            href="/agent-requests"
            className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
              pathname === "/agent-requests"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {trn("sidebar.agentRequests", {
              v0: agentRequests > 0 && (
                <span className="ms-auto rounded-full bg-amber-500 px-2 py-0.5 text-[11px] font-semibold text-white">
                  {formatCount(agentRequests)}
                </span>
              ),
            })}
          </Link>
        )}
        <ChatNavLink pathname={pathname} />
        {/* Bank statements (ADR-0504): offered when this workspace's manifest has statement lines
            and the viewer may list them. */}
        {schema !== null &&
          schema.entities.some(
            (e) => e.name === "BankStatementLine" && canAccess(schema, e, "list"),
          ) && (
            <Link
              href="/bank"
              className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
                pathname === "/bank"
                  ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft hover:text-ink"
              }`}
            >
              {tr("common.bankStatements")}
            </Link>
          )}
        {/* Sales forecast (ADR-0565): offered when the viewer may list opportunities; the page says
            so when their role may not see the amounts it is built from. */}
        {schema !== null &&
          schema.entities.some((e) => e.name === "Opportunity" && canAccess(schema, e, "list")) && (
            <Link
              href="/reports/forecast"
              className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
                pathname === "/reports/forecast"
                  ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft hover:text-ink"
              }`}
            >
              {tr("crm.salesForecast")}
            </Link>
          )}
        {/* Recruiting (ADR-0564): offered when this workspace has job openings and the viewer may list them. */}
        {schema !== null &&
          schema.entities.some((e) => e.name === "JobOpening" && canAccess(schema, e, "list")) && (
            <Link
              href="/recruiting"
              className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
                pathname === "/recruiting" || pathname.startsWith("/recruiting/")
                  ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft hover:text-ink"
              }`}
            >
              {tr("recruiting.navLabel")}
            </Link>
          )}
        {/* Payroll (ADR-0606): offered when the viewer may list payroll runs. */}
        {schema !== null &&
          schema.entities.some((e) => e.name === "PayrollRun" && canAccess(schema, e, "list")) && (
            <Link
              href="/payroll"
              className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
                pathname === "/payroll" || pathname.startsWith("/payroll/")
                  ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft hover:text-ink"
              }`}
            >
              {tr("payroll.navLabel")}
            </Link>
          )}
        {/* Pharma distribution (ADR-0533): offered when this workspace holds the pharma pack's
            batches and the viewer may list them. */}
        {schema !== null &&
          schema.entities.some((e) => e.name === "PharmaLot" && canAccess(schema, e, "list")) && (
            <Link
              href="/pharma"
              className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
                pathname === "/pharma"
                  ? "border-l-2 border-brand bg-brand-50 font-semibold text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft hover:text-ink"
              }`}
            >
              {tr("sidebar.pharmaDistribution")}
            </Link>
          )}
        {/* Drug track-and-trace reporting (ADR-0543): offered when this workspace records pack serials.
            Who may read the outbox is --track-trace-role, so a viewer without it meets the page's 403. */}
        {schema !== null && schema.entities.some((e) => e.name === "PackSerial") && (
          <Link
            href="/pharma/track-trace"
            className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
              pathname === "/pharma/track-trace"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("sidebar.trackTrace")}
          </Link>
        )}
        {/* Pharmacovigilance (ADR-0544): offered when this workspace holds safety cases and the
            viewer may list them. */}
        {schema !== null &&
          schema.entities.some((e) => e.name === "SafetyCase" && canAccess(schema, e, "list")) && (
            <Link
              href="/pharmacovigilance"
              className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
                pathname === "/pharmacovigilance"
                  ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft hover:text-ink"
              }`}
            >
              {tr("sidebar.pharmacovigilance")}
            </Link>
          )}
        {/* Spreadsheet import (ADR-0497): offered when the viewer may create some entity, since the
            rows are written by the viewer's own creates. A deployment without --record-import answers
            the page's first request with the route matcher's 404, which the page says in its words. */}
        {schema !== null && schema.entities.some((e) => canAccess(schema, e, "create")) && (
          <Link
            href="/import"
            className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
              pathname === "/import"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("common.import")}
          </Link>
        )}
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={tr("sidebar.search")}
          className="w-full rounded-lg border border-line px-3 py-1.5 text-sm outline-none focus:border-brand"
        />
      </div>

      <nav className="flex-1 overflow-y-auto px-3 pb-6">
        {groups.map((group) => {
          const open = searching || collapsed[group.module] !== true;
          return (
            <div key={group.module} className="mt-3">
              <button
                onClick={() =>
                  setCollapsed((c) => ({ ...c, [group.module]: !(c[group.module] !== true) }))
                }
                className="flex w-full items-center gap-1.5 px-2 py-1 text-start text-[11px] font-semibold uppercase tracking-wider text-ink-faint hover:text-ink-muted"
              >
                <span className={`transition ${open ? "rotate-90" : ""}`}>›</span>
                <span>{group.label}</span>
                <span className="ms-auto text-ink-faint/70">
                  {formatCount(group.entities.length)}
                </span>
              </button>
              {open &&
                group.entities.map((e) => {
                  const href = `/e/${e.slug}`;
                  const active = pathname === href || pathname.startsWith(`${href}/`);
                  return (
                    <Link
                      key={e.slug}
                      href={href}
                      className={`block rounded-lg px-3 py-1.5 text-sm transition ${
                        active
                          ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                          : "text-ink-muted hover:bg-surface-soft hover:text-ink"
                      }`}
                    >
                      {e.label}
                    </Link>
                  );
                })}
            </div>
          );
        })}

        {(showReports || viewerRoleList !== undefined) && (
          <div className="mt-5 border-t border-line pt-3">
            <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
              {tr("sidebar.reports")}
            </div>
            {/* The report builder (ADR-0578) is for anyone signed in: a report runs under the reader's
                own grants, so the link widens nothing. The finance reports below stay finance's. */}
            <Link
              href="/reports/builder"
              className={`block rounded-lg px-3 py-1.5 text-sm transition ${
                pathname.startsWith("/reports/builder")
                  ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft hover:text-ink"
              }`}
            >
              {tr("reportBuilder.navLink")}
            </Link>
            {showReports && (
              <>
                <Link
                  href="/reports/aging"
                  className={`block rounded-lg px-3 py-1.5 text-sm transition ${
                    pathname === "/reports/aging"
                      ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                      : "text-ink-muted hover:bg-surface-soft hover:text-ink"
                  }`}
                >
                  {tr("common.aging")}
                </Link>
                <Link
                  href="/reports/period-close"
                  className={`block rounded-lg px-3 py-1.5 text-sm transition ${
                    pathname === "/reports/period-close"
                      ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                      : "text-ink-muted hover:bg-surface-soft hover:text-ink"
                  }`}
                >
                  {tr("common.periodClose")}
                </Link>
                {/* Shown to the finance roles beside the reports; the scan itself reads through the viewer's
                own grants, and a role the deployment did not grant it is told so on the page. */}
                <Link
                  href="/review"
                  className={`block rounded-lg px-3 py-1.5 text-sm transition ${
                    pathname === "/review"
                      ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                      : "text-ink-muted hover:bg-surface-soft hover:text-ink"
                  }`}
                >
                  {tr("common.unusualEntries")}
                </Link>
                {hasWht && (
                  <Link
                    href="/reports/wht"
                    className={`block rounded-lg px-3 py-1.5 text-sm transition ${
                      pathname === "/reports/wht"
                        ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                        : "text-ink-muted hover:bg-surface-soft hover:text-ink"
                    }`}
                  >
                    {tr("sidebar.withholdingTax")}
                  </Link>
                )}
              </>
            )}
          </div>
        )}

        <div className="mt-5 border-t border-line pt-3">
          <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
            {tr("sidebar.administration")}
          </div>
          <Link
            href="/admin/settings"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/admin/settings"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("sidebar.settings")}
          </Link>
          <Link
            href="/admin/billing"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/admin/billing"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("sidebar.billing")}
          </Link>
          <Link
            href="/admin/agents"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/admin/agents"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("common.agents")}
          </Link>
          <Link
            href="/admin/integrations"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/admin/integrations"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("integrations.title")}
          </Link>
          <Link
            href="/admin/message-sender"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/admin/message-sender"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("adminMessageSender.title")}
          </Link>
          <Link
            href="/admin/payment-gateway"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/admin/payment-gateway"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("adminPaymentGateway.title")}
          </Link>
          <Link
            href="/admin/scim"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/admin/scim"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("adminScim.title")}
          </Link>
          <Link
            href="/admin/saml"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/admin/saml"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("adminSaml.title")}
          </Link>
          <Link
            href="/admin/subject-access"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/admin/subject-access"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("subjectAccess.nav")}
          </Link>
          {/* No badge here any more. /setup renders review decisions and digests — its own
              content — and a count of every unread in-app notice was never a count of those. */}
          <Link
            href="/setup"
            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
              pathname === "/setup"
                ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                : "text-ink-muted hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {tr("common.aiStudio")}
          </Link>
        </div>

        <div className="mt-5 border-t border-line pt-3">
          <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
            {tr("common.platform2")}
          </div>
          {PLATFORM_LINKS.filter(
            (link) => link.href !== DELETION_REQUESTS_HREF || deletionRequestsShown,
          ).map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className={`flex items-center rounded-lg px-3 py-1.5 text-sm transition ${
                activePlatformHref(pathname) === link.href
                  ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft hover:text-ink"
              }`}
            >
              {link.label}
              {link.href === ACCESS_REQUESTS_HREF &&
                pendingRequests !== null &&
                pendingRequests > 0 && (
                  <span className="ms-auto rounded-full bg-ink px-2 py-0.5 text-[11px] font-semibold text-white">
                    {pendingRequests}
                  </span>
                )}
            </Link>
          ))}
        </div>
      </nav>
    </aside>
  );
}
