"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useState, type ReactElement } from "react";

import { Badge } from "@/components/Badge";
import { IndustryPackPanel } from "@/components/IndustryPackPanel";
import { RoleWarnings } from "@/components/RoleWarnings";
import { Topbar } from "@/components/Topbar";
import { formatCell } from "@/lib/format";
import {
  getTenant,
  PlatformError,
  describeStarterChart,
  provisionStarterChart,
  setTenantStatus,
  type StarterChartReport,
  type Tenant,
  type TenantAction,
  tenantRegionLabel,
  tenantTierLabel,
} from "@/lib/platform";
import { detailNamesNoRoute, requestFailureSentence } from "@/lib/request-failure";
import {
  grantMembership,
  listMembers,
  MEMBERSHIP_ACTION_TARGET,
  MEMBERSHIP_STATUS_TRANSITIONS,
  MEMBERSHIP_STATUSES,
  setMembershipStatus,
  type GrantMembershipBody,
  type Membership,
  type MembershipAction,
  type MembershipStatus,
  type RoleWarnings as RoleWarningsValue,
} from "@/lib/users";
import { codeLabel, tr, trn, type MessageKey } from "@/lib/i18n";

/** The notice after a tenant status change, one sentence per action. */
const TENANT_ACTION_DONE: Readonly<Record<TenantAction, MessageKey>> = {
  suspend: "platformDetail.tenantSuspended",
  archive: "platformDetail.tenantArchived",
  reactivate: "platformDetail.tenantReactivated",
};

const FIELDS: ReadonlyArray<{ key: keyof Tenant; label: string; kind?: "date" }> = [
  { key: "slug", label: tr("common.slug") },
  { key: "name", label: tr("common.name") },
  { key: "tier", label: tr("common.tier") },
  { key: "region", label: tr("common.region") },
  { key: "schemaName", label: tr("platformDetail.schemaName") },
  { key: "searchLocale", label: tr("platformDetail.searchLocale") },
  { key: "id", label: tr("platformDetail.tenantId") },
  { key: "createdAt", label: tr("common.created"), kind: "date" },
  { key: "updatedAt", label: tr("common.updated"), kind: "date" },
];

// A total map, so a third `MembershipAction` is a compile error here rather than a row with a
// button that says nothing. The order is separate because it is a presentation choice.
const MEMBERSHIP_ACTION_LABELS: Readonly<
  Record<MembershipAction, { readonly idle: string; readonly busy: string; readonly done: string }>
> = Object.freeze({
  activate: { idle: tr("common.activate"), busy: tr("common.activating"), done: "activated" },
  revoke: { idle: tr("common.revoke"), busy: tr("platformDetail.revoking"), done: "revoked" },
});

const MEMBERSHIP_ACTION_ORDER: ReadonlyArray<MembershipAction> = ["activate", "revoke"];

/**
 * Read off the transition map rather than decided here, which is what keeps `revoked -> active`
 * offered: revoking is not terminal, because the unique key is `(user_id, tenant_id)` so there is
 * one row per membership and restoring re-grants that same row rather than making a second.
 */
function actionsFor(status: MembershipStatus): ReadonlyArray<MembershipAction> {
  return MEMBERSHIP_ACTION_ORDER.filter((a) =>
    MEMBERSHIP_STATUS_TRANSITIONS[status].includes(MEMBERSHIP_ACTION_TARGET[a]),
  );
}

const MEMBER_PAGE_LIMIT = 50;

/**
 * Deliberately laxer than the server's `z.string().uuid()`, so it can never refuse an id the grant
 * route would accept — the server stays authoritative. It exists at all because that route's 400
 * carries `parsed.error.issues`, an array rather than a sentence, so `throwProblem` falls through
 * to the raw body and an operator who mistyped an id would be shown a zod dump.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Guarded by the enum rather than cast, so a tampered option value cannot reach the body. */
function asMembershipStatus(value: string): MembershipStatus | "" {
  return (MEMBERSHIP_STATUSES as readonly string[]).includes(value)
    ? (value as MembershipStatus)
    : "";
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * A 404 listing members cannot mean "no such membership" — the path names no user. It means the
 * route family was never mounted, which is a deployment flag and not something to retry.
 */
function describeMemberListFailure(e: unknown): {
  readonly unmounted: boolean;
  readonly message: string;
} {
  if (e instanceof PlatformError) {
    if (e.status === 404) {
      return { unmounted: true, message: tr("common.deploymentDoesNotServeUser") };
    }
    if (e.status === 403) {
      return {
        unmounted: false,
        message: tr("platformDetail.yourRoleDoesNotGrant"),
      };
    }
  }
  return { unmounted: false, message: messageOf(e) };
}

/**
 * The comma-separated secondary-role input, as a list.
 *
 * One function because the validation and the request body must read the field the same way — two
 * splits are two chances for the pre-check to pass a value the body then sends. Empties are
 * dropped because the server's element schema is `z.string().min(1)`, so a trailing comma would
 * otherwise become a 400 carrying a zod issue array.
 */
function secondaryRolesFrom(raw: string): readonly string[] {
  return raw
    .split(",")
    .map((r) => r.trim())
    .filter((r) => r !== "");
}

/**
 * No `illegal_transition` branch: a grant creates a row rather than moving one, so that 409 is not
 * reachable here. The duplicate is, and it is the one worth naming — the unique key is
 * `(user_id, tenant_id)`, so re-granting an existing membership is a conflict and not a second row.
 */
function describeGrantFailure(e: unknown): string {
  if (!(e instanceof PlatformError)) return messageOf(e);
  switch (e.status) {
    case 409:
      return tr("platformDetail.userAlreadyHoldsMembershipTenant");
    case 422:
      return tr("platformDetail.registryHasNeverHeardId");
    case 400:
      // The server's detail is a zod issue array, so it is described rather than shown — and this
      // sentence has to enumerate every cause, which is exactly how it went wrong once. It read
      // "the user id must be a uuid, and a role must not be empty" and ADR-0369 added a third
      // refusal (whitespace in a role name) whose cause the enumeration therefore RULED OUT: both
      // listed clauses were satisfied, no field was highlighted, and the operator had no way to
      // learn that the space was the problem. Describing a zod issue array means owning this list.
      return tr("platformDetail.registryRejectedTheseDetailsUser");
    case 403:
      return tr("platformDetail.yourRoleDoesNotGrant2");
    case 404:
      return tr("common.deploymentDoesNotServeUser2");
    case 503:
      return tr("platformDetail.grantCouldNotRecordedSo");
    default:
      return e.message;
  }
}

/**
 * The server answers two different 409s here — `illegal_transition` when the move was never legal
 * from the stored status, and `status_changed` when the row moved between its read and its write
 * — and they are deliberately **not** split. Buttons are offered only where the transition allows
 * one, so either 409 says the same thing: the status on screen is not the stored one. Two sentences
 * claiming different remedies would be inventing a distinction the operator cannot act on.
 */
function describeMembershipActionFailure(e: unknown, action: MembershipAction): string {
  if (!(e instanceof PlatformError)) return messageOf(e);
  switch (e.status) {
    case 409:
      return tr("platformDetail.membershipNoLongerStateShown", { message: e.message });
    case 404:
      // All ten registry routes mount together, so a row cannot be clickable unless this one is
      // mounted: the only remaining reading is that the membership itself went away.
      return tr("platformDetail.membershipNoLongerExistsRefresh");
    case 403:
      return tr("platformDetail.refusedSessionHoldsNoRole", { action });
    case 503:
      return tr("platformDetail.changeCouldNotRecordedSo");
    default:
      return e.message;
  }
}

export default function TenantDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): ReactElement {
  const { id } = use(params);
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Which 404 the read answered, and not a boolean: "no row" and "no route" send an operator to
  // different places, and only one of them is about this id. Without --platform-admin-role the
  // gateway's matcher answers its own 404 for every tenant, which a boolean renders as "no tenant
  // found" — a sentence about the id, for a cause the id has nothing to do with. The users console
  // draws the same distinction with the same predicate (`routeNotMounted` there).
  const [absent, setAbsent] = useState<"row" | "route" | null>(null);
  const [acting, setActing] = useState<TenantAction | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Required by the server and recorded in the tenant's permanent lifecycle trail, so there is no
  // default: every action button stays disabled until an operator has typed one.
  const [reason, setReason] = useState("");

  const [members, setMembers] = useState<ReadonlyArray<Membership>>([]);
  const [memberCursor, setMemberCursor] = useState<string | null>(null);
  const [membersBusy, setMembersBusy] = useState(false);
  const [loadingMoreMembers, setLoadingMoreMembers] = useState(false);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [registryUnmounted, setRegistryUnmounted] = useState(false);
  const [memberNotice, setMemberNotice] = useState<string | null>(null);
  // Beside the notice rather than inside its sentence, because the two say different things: the
  // notice is about the write, a warning is about the roles it accepted, and `Activate`/`Revoke`
  // name no role at all. `[]` is the empty state and renders nothing, so it is also what the two
  // actions reset it to — a grant's warnings left standing under "Membership revoked." would be
  // about a role that action never touched.
  const [grantWarnings, setGrantWarnings] = useState<RoleWarningsValue>([]);
  // Keyed `userId:action`, so only the clicked button shows its own progress.
  const [memberActing, setMemberActing] = useState<string | null>(null);

  const [grantOpen, setGrantOpen] = useState(false);
  const [grantUserId, setGrantUserId] = useState("");
  const [grantPrimaryRole, setGrantPrimaryRole] = useState("");
  const [grantSecondary, setGrantSecondary] = useState("");
  // No default. `invited` promises access and `active` grants it, and only an active membership
  // resolves as a notification recipient — so the choice is the operator's to make, not a value
  // applied to their silence.
  const [grantStatus, setGrantStatus] = useState<MembershipStatus | "">("");
  const [granting, setGranting] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);
  const [grantFieldErrors, setGrantFieldErrors] = useState<{
    userId?: string;
    primaryRole?: string;
    secondaryRoles?: string;
    status?: string;
  }>({});

  const load = useCallback(() => {
    setBusy(true);
    setError(null);
    setAbsent(null);
    getTenant(id)
      .then((t) => setTenant(t))
      .catch((e: unknown) => {
        if (e instanceof PlatformError && e.status === 404) {
          // `throwProblem` keeps `detail` over `error`, so the gateway's own
          // `no route for <method> <path>` is what arrives when nothing is mounted.
          setAbsent(detailNamesNoRoute(e.message) ? "route" : "row");
        } else setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setBusy(false));
  }, [id]);

  useEffect(() => load(), [load]);

  const loadMembers = useCallback(() => {
    setMembersBusy(true);
    setMembersError(null);
    setRegistryUnmounted(false);
    listMembers(id, { limit: MEMBER_PAGE_LIMIT })
      .then((page) => {
        setMembers(page.data);
        setMemberCursor(page.nextCursor);
      })
      .catch((e: unknown) => {
        const d = describeMemberListFailure(e);
        setRegistryUnmounted(d.unmounted);
        setMembersError(d.message);
      })
      .finally(() => setMembersBusy(false));
  }, [id]);

  // Gated on the tenant having loaded, so a 404 for the tenant is not followed by a second failure
  // about its members. A boolean rather than `tenant` itself: the record's identity changes on
  // every lifecycle action, and re-reading the members list is not part of suspending a tenant.
  const tenantLoaded = tenant !== null;
  useEffect(() => {
    if (!tenantLoaded) return;
    loadMembers();
  }, [tenantLoaded, loadMembers]);

  const loadMoreMembers = useCallback(() => {
    if (memberCursor === null) return;
    setLoadingMoreMembers(true);
    listMembers(id, { limit: MEMBER_PAGE_LIMIT, cursor: memberCursor })
      .then((page) => {
        setMembers((prev) => [...prev, ...page.data]);
        setMemberCursor(page.nextCursor);
      })
      .catch((e: unknown) => setMembersError(describeMemberListFailure(e).message))
      .finally(() => setLoadingMoreMembers(false));
  }, [id, memberCursor]);

  async function runMemberAction(member: Membership, action: MembershipAction): Promise<void> {
    setMemberActing(`${member.userId}:${action}`);
    setMembersError(null);
    setMemberNotice(null);
    setGrantWarnings([]);
    try {
      const updated = await setMembershipStatus(id, member.userId, action);
      // Replaced in place rather than reloading: `(userId, tenantId)` is the natural key and this
      // panel is scoped to one tenant, so a reload would only discard the pages already loaded.
      setMembers((prev) => prev.map((m) => (m.userId === updated.userId ? updated : m)));
      setMemberNotice(
        tr("platformDetail.membership", { done: MEMBERSHIP_ACTION_LABELS[action].done }),
      );
    } catch (e) {
      setMembersError(describeMembershipActionFailure(e, action));
    } finally {
      setMemberActing(null);
    }
  }

  async function submitGrant(): Promise<void> {
    const userId = grantUserId.trim();
    const primaryRole = grantPrimaryRole.trim();
    const errs: {
      userId?: string;
      primaryRole?: string;
      secondaryRoles?: string;
      status?: string;
    } = {};
    if (userId === "") errs.userId = tr("platformDetail.userIdRequired");
    else if (!UUID_RE.test(userId)) {
      errs.userId = tr("platformDetail.notUuidCopyIdFrom");
    }
    if (primaryRole === "") errs.primaryRole = tr("platformDetail.primaryRoleRequired");
    else if (/\s/.test(primaryRole)) {
      errs.primaryRole = tr("platformDetail.roleNameCannotContainSpace");
    }
    // Checked client-side as well as server-side because the 400 arm can only *describe* a zod
    // issue array, so a refusal that reaches it highlights no field. The server is still the
    // authority (`roleNameIsScopeSafe`); this is what puts the message next to the input.
    const spacedSecondary = secondaryRolesFrom(grantSecondary).find((r) => /\s/.test(r));
    if (spacedSecondary !== undefined) {
      errs.secondaryRoles = tr("platformDetail.secondaryRoleCannotContainSpace", {
        v0: JSON.stringify(spacedSecondary),
      });
    }
    if (grantStatus === "") errs.status = tr("platformDetail.chooseWhetherGrantsAccessNow");
    // The unchosen status leads the disjunction so that the body below is typed by this guard
    // rather than by a second check beside it that could drift from it.
    if (
      grantStatus === "" ||
      errs.userId !== undefined ||
      errs.primaryRole !== undefined ||
      errs.secondaryRoles !== undefined
    ) {
      setGrantFieldErrors(errs);
      setGrantError(tr("common.pleaseFixHighlightedFields"));
      return;
    }

    setGranting(true);
    setGrantError(null);
    setGrantFieldErrors({});
    setMemberNotice(null);
    setGrantWarnings([]);
    try {
      const secondaryRoles = secondaryRolesFrom(grantSecondary);
      const body: GrantMembershipBody =
        secondaryRoles.length === 0
          ? { userId, primaryRole, status: grantStatus }
          : { userId, primaryRole, status: grantStatus, secondaryRoles };
      const granted = await grantMembership(id, body);
      setGrantUserId("");
      setGrantPrimaryRole("");
      setGrantSecondary("");
      setGrantStatus("");
      setGrantOpen(false);
      setMemberNotice(
        tr("platformDetail.granted", {
          primaryRole: granted.membership.primaryRole,
          userId: granted.membership.userId,
          status: granted.membership.status,
        }),
      );
      // Beside the success notice and not instead of it: the grant landed either way, because the
      // fence reports and never refuses — under per-tenant manifests a role this deployment cannot
      // see may be one the tenant's own manifest declares.
      setGrantWarnings(granted.roleWarnings);
      loadMembers();
    } catch (e) {
      setGrantError(describeGrantFailure(e));
    } finally {
      setGranting(false);
    }
  }

  async function runAction(action: TenantAction) {
    const trimmed = reason.trim();
    if (trimmed === "") return;
    if (action === "archive") {
      if (!confirm(tr("platformDetail.archiveTenantItsWorkspaceBecomes"))) return;
    }
    setActing(action);
    setError(null);
    setNotice(null);
    try {
      const updated = await setTenantStatus(id, action, trimmed);
      setTenant(updated);
      setReason("");
      setNotice(tr(TENANT_ACTION_DONE[action]));
    } catch (e) {
      if (e instanceof PlatformError && e.status === 409) {
        // Illegal transition for the current status — explain rather than fail loudly.
        setError(e.message || tr("platformDetail.cannotTenantItsCurrentState", { action }));
      } else if (e instanceof PlatformError && e.status === 404) {
        setError(tr("platformDetail.tenantNoLongerExists"));
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setActing(null);
    }
  }

  const status = tenant?.status;
  const canSuspend = status === "active";
  const canReactivate = status === "suspended";
  const canArchive = status === "active" || status === "suspended";
  const hasActions = canSuspend || canReactivate || canArchive;
  const reasonGiven = reason.trim() !== "";

  return (
    <>
      <Topbar title={tr("common.tenant")} subtitle={tenant?.name ?? id} />
      <div className="px-8 py-6">
        <div className="mb-4 flex items-center gap-3">
          <Link href="/platform" className="text-sm text-ink-muted hover:text-ink">
            {tr("common.platform")}
          </Link>
          {tenant && <Badge value={tenant.status} />}
        </div>

        {notice && (
          <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
            {notice}
          </div>
        )}
        {error && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}

        {busy && tenant === null ? (
          <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
        ) : absent !== null ? (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            {absent === "route" ? (
              <>
                {trn("platformDetail.deploymentServesNoTenantRegistry", {
                  span: <span className="font-mono">{tr("platformDetail.platformAdmin")}</span>,
                  span2: (
                    <span className="font-mono">{tr("platformDetail.platformAdminRole")}</span>
                  ),
                })}
              </>
            ) : (
              <>{tr("platformDetail.noTenantFoundId")}</>
            )}
          </div>
        ) : tenant === null ? (
          <p className="text-sm text-ink-muted">{tr("common.notFound")}</p>
        ) : (
          <>
            {hasActions && (
              <div className="mb-5 flex flex-wrap items-center gap-2 rounded-xl border border-line bg-white p-4">
                <span className="text-xs font-semibold uppercase tracking-wide text-ink-faint">
                  {tr("common.actions")}
                </span>
                <input
                  aria-label={tr("platformDetail.reasonChange")}
                  className="field w-72"
                  maxLength={500}
                  placeholder={tr("platformDetail.reasonRequiredRecordedPermanently")}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  disabled={acting !== null}
                />
                {canSuspend && (
                  <button
                    onClick={() => void runAction("suspend")}
                    disabled={acting !== null || !reasonGiven}
                    className="rounded-lg bg-brand-50 px-3 py-1.5 text-sm font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-60"
                  >
                    {acting === "suspend" ? tr("common.suspending") : tr("common.suspend")}
                  </button>
                )}
                {canReactivate && (
                  <button
                    onClick={() => void runAction("reactivate")}
                    disabled={acting !== null || !reasonGiven}
                    className="rounded-lg bg-emerald-50 px-3 py-1.5 text-sm font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-60"
                  >
                    {acting === "reactivate" ? tr("common.reactivating") : tr("common.reactivate")}
                  </button>
                )}
                {canArchive && (
                  <button
                    onClick={() => void runAction("archive")}
                    disabled={acting !== null || !reasonGiven}
                    className="ms-auto rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
                  >
                    {acting === "archive" ? tr("platformDetail.archiving") : tr("common.archive")}
                  </button>
                )}
              </div>
            )}

            <div className="rounded-xl border border-line bg-white p-6">
              <dl className="grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
                {FIELDS.map((f) => (
                  <div key={f.key}>
                    <dt className="mb-1 text-xs font-medium uppercase tracking-wide text-ink-faint">
                      {f.label}
                    </dt>
                    <dd>
                      {f.key === "id" || f.key === "schemaName" ? (
                        <span className="font-mono text-sm text-ink">{String(tenant[f.key])}</span>
                      ) : f.key === "tier" || f.key === "region" ? (
                        <span className="text-ink">
                          {(f.key === "tier" ? tenantTierLabel : tenantRegionLabel)(
                            String(tenant[f.key]),
                          )}
                        </span>
                      ) : (
                        <span className="text-ink">{formatCell(tenant[f.key], f.kind)}</span>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>

            <StarterChartPanel tenantId={tenant.id} status={tenant.status} />

            <IndustryPackPanel tenantId={tenant.id} />

            <div className="mt-5 rounded-xl border border-line bg-white p-6">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex-1">
                  <h2 className="text-sm font-bold tracking-tight text-ink">
                    {tr("platformDetail.members")}
                  </h2>
                  <p className="mt-1 text-sm text-ink-muted">
                    {tr("platformDetail.whoHoldsAccessInsideTenant")}
                  </p>
                </div>
                <button
                  onClick={loadMembers}
                  disabled={membersBusy || registryUnmounted}
                  className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink-muted hover:bg-surface-soft disabled:opacity-60"
                >
                  {membersBusy ? tr("common.loading") : tr("common.refresh")}
                </button>
                <button
                  onClick={() => {
                    setGrantOpen((open) => !open);
                    setGrantError(null);
                    setGrantFieldErrors({});
                  }}
                  aria-expanded={grantOpen}
                  disabled={registryUnmounted}
                  className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
                >
                  {grantOpen ? tr("common.cancel") : tr("platformDetail.grantMembership")}
                </button>
              </div>

              {memberNotice && (
                <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
                  {memberNotice}
                </div>
              )}
              {/* Under the success notice and above the error slot, because it is neither: the
                  grant succeeded and the roles it accepted may still grant nothing. */}
              <RoleWarnings warnings={grantWarnings} />
              {membersError && (
                <div className="mt-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
                  {membersError}
                  {registryUnmounted && (
                    <span>
                      {trn("common.start", {
                        span: <span className="font-mono">{tr("common.operateServer")}</span>,
                        span2: <span className="font-mono">{tr("common.platformUserRoutes")}</span>,
                        span3: <span className="font-mono">{tr("common.platformUserRole")}</span>,
                      })}
                    </span>
                  )}
                </div>
              )}

              {grantOpen && (
                <div className="mt-4 rounded-xl border border-line bg-surface-soft p-5">
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <div>
                      <label htmlFor="grant-user-id" className="label">
                        {trn("platformDetail.userId", {
                          span: <span className="text-brand-600">*</span>,
                        })}
                      </label>
                      <input
                        id="grant-user-id"
                        className="field font-mono"
                        autoComplete="off"
                        placeholder={tr("platformDetail.pasteFromPlatformUsers")}
                        value={grantUserId}
                        disabled={granting}
                        aria-invalid={grantFieldErrors.userId !== undefined}
                        onChange={(e) => {
                          setGrantUserId(e.target.value);
                          setGrantFieldErrors((p) => ({ ...p, userId: undefined }));
                        }}
                      />
                      {grantFieldErrors.userId ? (
                        <p className="mt-1 text-xs text-brand-600">{grantFieldErrors.userId}</p>
                      ) : (
                        <p className="mt-1 text-xs text-ink-faint">
                          {trn("platformDetail.principalIdExistingUserFind", {
                            link: (
                              <Link
                                href="/platform/users"
                                className="font-medium text-ink hover:underline"
                              >
                                {tr("platformDetail.openRegistry")}
                              </Link>
                            ),
                          })}
                        </p>
                      )}
                    </div>
                    <div>
                      <label htmlFor="grant-status" className="label">
                        {trn("platformDetail.status", {
                          span: <span className="text-brand-600">*</span>,
                        })}
                      </label>
                      <select
                        id="grant-status"
                        className="field"
                        value={grantStatus}
                        disabled={granting}
                        aria-invalid={grantFieldErrors.status !== undefined}
                        onChange={(e) => {
                          setGrantStatus(asMembershipStatus(e.target.value));
                          setGrantFieldErrors((p) => ({ ...p, status: undefined }));
                        }}
                      >
                        <option value="" disabled>
                          {tr("common.choose")}
                        </option>
                        {MEMBERSHIP_STATUSES.map((s) => (
                          <option key={s} value={s}>
                            {codeLabel(s)}
                          </option>
                        ))}
                      </select>
                      {grantFieldErrors.status ? (
                        <p className="mt-1 text-xs text-brand-600">{grantFieldErrors.status}</p>
                      ) : (
                        <p className="mt-1 text-xs text-ink-faint">
                          {trn("platformDetail.nothingPreselectedPromisesAccessGrants", {
                            span: (
                              <span className="font-medium">{tr("platformDetail.invited")}</span>
                            ),
                            span2: <span className="font-medium">{tr("common.active")}</span>,
                          })}
                        </p>
                      )}
                    </div>
                    <div>
                      <label htmlFor="grant-primary-role" className="label">
                        {trn("platformDetail.primaryRole", {
                          span: <span className="text-brand-600">*</span>,
                        })}
                      </label>
                      <input
                        id="grant-primary-role"
                        className="field"
                        autoComplete="off"
                        placeholder="erp_admin"
                        value={grantPrimaryRole}
                        disabled={granting}
                        aria-invalid={grantFieldErrors.primaryRole !== undefined}
                        onChange={(e) => {
                          setGrantPrimaryRole(e.target.value);
                          setGrantFieldErrors((p) => ({ ...p, primaryRole: undefined }));
                        }}
                      />
                      {/*
                        The helper text below used to say "Free text, because no route serves the
                        list", and that was FALSE: `GET /v1/meta/schema` is registered with no flag
                        and returns every declared role with its label, and this app already has a
                        cached fetcher for it. What is true is narrower and is why the control is
                        still free text — that route answers for the CALLER'S tenant, and a platform
                        operator administering someone else's tenant would be offered their own
                        roles. Since an activated manifest now merges over the boot pack rather than
                        replacing it (ADR-0368), the caller's set is usually a subset of what is
                        valid here, but "usually" is not a property, and a picker that grows more
                        wrong as per-tenant manifests become more common is the wrong direction. The
                        honest fix is a platform route over the directory `membership-role-fence.ts`
                        already builds, answering for the ADMINISTERED tenant; until then the server
                        answers reactively, below.

                        This comment sits here and not inside the ternary because a parenthesised
                        ternary branch holds exactly ONE expression, so a comment plus a `<p>` there
                        is a syntax error — which `next build` caught and `tsc --noEmit` would not
                        have, since the web app is outside the vitest workspace.
                      */}
                      {grantFieldErrors.primaryRole ? (
                        <p className="mt-1 text-xs text-brand-600">
                          {grantFieldErrors.primaryRole}
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-ink-faint">
                          {trn("platformDetail.mustNameRoleTenantS", {
                            em: <em>{tr("platformDetail.your")}</em>,
                          })}
                        </p>
                      )}
                    </div>
                    <div>
                      <label htmlFor="grant-secondary-roles" className="label">
                        {tr("platformDetail.secondaryRoles")}
                      </label>
                      <input
                        id="grant-secondary-roles"
                        className="field"
                        autoComplete="off"
                        placeholder={tr("platformDetail.hrManagerErpViewer")}
                        value={grantSecondary}
                        disabled={granting}
                        aria-invalid={grantFieldErrors.secondaryRoles !== undefined}
                        onChange={(e) => setGrantSecondary(e.target.value)}
                      />
                      {grantFieldErrors.secondaryRoles ? (
                        <p className="mt-1 text-xs text-brand-600">
                          {grantFieldErrors.secondaryRoles}
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-ink-faint">
                          {tr("platformDetail.optionalCommaSeparatedSameRule")}
                        </p>
                      )}
                    </div>
                  </div>

                  {grantError && <p className="mt-4 text-sm text-brand-600">{grantError}</p>}

                  <div className="mt-5 flex gap-3">
                    <button
                      onClick={() => void submitGrant()}
                      disabled={granting}
                      className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
                    >
                      {granting ? tr("platformDetail.granting") : tr("platformDetail.grant")}
                    </button>
                    <button
                      onClick={() => {
                        setGrantOpen(false);
                        setGrantError(null);
                        setGrantFieldErrors({});
                      }}
                      disabled={granting}
                      className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink-muted hover:bg-surface-soft disabled:opacity-60"
                    >
                      {tr("common.cancel")}
                    </button>
                  </div>
                </div>
              )}

              <div className="mt-4 overflow-hidden rounded-xl border border-line">
                <table className="w-full text-sm">
                  <thead className="bg-surface-soft text-start text-xs uppercase tracking-wide text-ink-faint">
                    <tr>
                      <th className="px-4 py-2.5 font-semibold">{tr("common.userId")}</th>
                      <th className="px-4 py-2.5 font-semibold">{tr("common.primaryRole")}</th>
                      <th className="px-4 py-2.5 font-semibold">
                        {tr("platformDetail.secondaryRoles")}
                      </th>
                      <th className="px-4 py-2.5 font-semibold">{tr("common.status")}</th>
                      <th className="px-4 py-2.5 font-semibold">{tr("common.created")}</th>
                      <th className="px-4 py-2.5" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {membersBusy && members.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-4 py-8 text-center text-ink-faint">
                          {tr("common.loading")}
                        </td>
                      </tr>
                    )}
                    {!membersBusy && members.length === 0 && membersError === null && (
                      <tr>
                        <td colSpan={6} className="px-4 py-10 text-center">
                          <p className="text-sm font-medium text-ink-muted">
                            {tr("platformDetail.nobodyHoldsMembershipTenant")}
                          </p>
                          <p className="mx-auto mt-1.5 max-w-lg text-xs text-ink-faint">
                            {tr("platformDetail.tenantCanProvisionedServedNo")}
                          </p>
                        </td>
                      </tr>
                    )}
                    {members.map((m) => {
                      const available = actionsFor(m.status);
                      return (
                        <tr key={m.id} className="transition hover:bg-surface-soft/60">
                          <td className="px-4 py-2.5">
                            <Link
                              href={`/platform/users/${encodeURIComponent(m.userId)}`}
                              className="font-mono text-sm font-medium text-brand-600 hover:text-brand-700"
                            >
                              {m.userId}
                            </Link>
                          </td>
                          <td className="px-4 py-2.5 text-ink">{m.primaryRole}</td>
                          <td className="px-4 py-2.5 text-ink-muted">
                            {m.secondaryRoles.length === 0 ? "—" : m.secondaryRoles.join(", ")}
                          </td>
                          <td className="px-4 py-2.5">
                            <Badge value={m.status} />
                          </td>
                          <td className="px-4 py-2.5 text-ink-muted">
                            {formatCell(m.createdAt, "date")}
                          </td>
                          <td className="px-4 py-2.5">
                            <div className="flex items-center justify-end gap-2">
                              {available.map((a) => (
                                <button
                                  key={a}
                                  onClick={() => void runMemberAction(m, a)}
                                  disabled={memberActing !== null}
                                  className={
                                    a === "activate"
                                      ? "rounded-lg bg-emerald-50 px-3 py-1.5 text-sm font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-60"
                                      : "rounded-lg bg-brand-50 px-3 py-1.5 text-sm font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-60"
                                  }
                                >
                                  {memberActing === `${m.userId}:${a}`
                                    ? MEMBERSHIP_ACTION_LABELS[a].busy
                                    : MEMBERSHIP_ACTION_LABELS[a].idle}
                                </button>
                              ))}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="mt-3 flex items-center gap-3">
                <p className="text-xs text-ink-faint">
                  {trn("common.shown", {
                    length: members.length,
                    v0: memberCursor !== null ? tr("common.moreAvailable") : "",
                  })}
                </p>
                {memberCursor !== null && (
                  <button
                    onClick={loadMoreMembers}
                    disabled={loadingMoreMembers}
                    className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink-muted hover:bg-surface-soft disabled:opacity-60"
                  >
                    {loadingMoreMembers ? tr("common.loading") : tr("common.loadMore")}
                  </button>
                )}
              </div>

              <p className="mt-4 max-w-2xl text-xs text-ink-faint">
                {tr("platformDetail.revokingNotEndMembershipThere")}
              </p>
            </div>
          </>
        )}
      </div>
    </>
  );
}

/**
 * The starter chart of accounts as an act on this workspace (ADR-0465): for a tenant created here or
 * by `deploy/onboard-tenant.sh`, one approved before the chart existed, or one whose chart was partly
 * refused. Idempotent on the server, so running it on a workspace that already has the chart changes
 * nothing and says so — which is why it is always offered rather than hidden once done.
 */
function StarterChartPanel({
  tenantId,
  status,
}: {
  tenantId: string;
  status: string;
}): ReactElement {
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<StarterChartReport | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  async function run(): Promise<void> {
    setRunning(true);
    setFailure(null);
    setReport(null);
    try {
      const result = await provisionStarterChart(tenantId);
      setReport(result.starterChart);
    } catch (e) {
      setFailure(describeStarterChartFailure(e));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="mt-5 rounded-xl border border-line bg-white p-6">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex-1">
          <h2 className="text-sm font-bold tracking-tight text-ink">
            {tr("platformDetail.chartAccounts")}
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            {tr("platformDetail.creates21StarterLedgerAccounts")}
          </p>
        </div>
        <button
          onClick={() => void run()}
          disabled={running || status !== "active"}
          className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
        >
          {running ? tr("common.creating") : tr("platformDetail.createStarterChartAccounts")}
        </button>
      </div>
      {status !== "active" && (
        <p className="mt-3 text-sm text-ink-muted">
          {trn("platformDetail.onlyActiveWorkspaceCanGiven", { status })}
        </p>
      )}
      {failure !== null && (
        <div
          className="mt-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700"
          role="alert"
        >
          {failure}
        </div>
      )}
      {report !== null && <StarterChartReportView report={report} />}
    </div>
  );
}

function describeStarterChartFailure(e: unknown): string {
  if (!(e instanceof PlatformError))
    return tr("platformDetail.chartWasNotCreated", { v0: requestFailureSentence(e) });
  switch (e.code) {
    case "tenant_not_active":
      return tr("platformDetail.chartWasNotCreated2", { message: e.message });
    case "tenant_not_found":
      return tr("platformDetail.tenantNoLongerExists");
    case "forbidden":
      return tr("platformDetail.creatingChartAccountsNeedsPlatform");
    case "audit_unavailable":
      return tr("platformDetail.chartWasNotCreatedBecause");
    case "starter_chart_failed":
      return tr("platformDetail.chartWasNotFinished", { message: e.message });
    default:
      if (e.status === 404 && detailNamesNoRoute(e.message)) {
        return tr("platformDetail.apiDoesNotServeStarter");
      }
      return tr("platformDetail.chartWasNotCreated", { v0: requestFailureSentence(e) });
  }
}

function StarterChartReportView({ report }: { report: StarterChartReport }): ReactElement {
  const d = describeStarterChart(report);
  const tone = d.complete
    ? "border-emerald-200 bg-emerald-50 text-emerald-700"
    : "border-amber-200 bg-amber-50 text-amber-800";
  return (
    <div className={`mt-4 rounded-lg border px-4 py-3 text-sm ${tone}`}>
      <p className="font-medium">{d.headline}</p>
      <p className="mt-1">{d.counts}</p>
      {d.details.length > 0 && (
        <ul className="mt-2 list-disc ps-5 text-xs">
          {d.details.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <p className="mt-1 text-xs">
        {trn("platformDetail.chartVersion", { version: report.version })}
      </p>
    </div>
  );
}
