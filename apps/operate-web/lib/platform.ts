// PLATFORM (super-admin) API helpers. Like lib/api.ts, every request goes to
// this Next app's /api proxy, which turns the caller's session cookie into the
// API's bearer token — so the browser never holds a readable credential and there
// are no CORS concerns. All paths hit /api/v1/platform/...

import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

/**
 * All five, which is what the server has had since ADR-0334 added `pending_deletion`.
 *
 * This was four, and the two consequences were live rather than cosmetic: the type was simply
 * **false about the wire**, so a tenant awaiting an Article 17 erasure rendered its raw status
 * through a `TenantStatus`-typed field that said it could not exist; and the list page's filter
 * offered the four it knew, so such a tenant was **unfindable** — the one state in which an
 * operator most wants to find a tenant is the one the console could not ask for.
 *
 * `pending_deletion` deliberately carries no action in the console. `TENANT_STATUS_TRANSITIONS` has
 * no set targeting it and `CONSOLE_ACTION` has three non-null entries for that reason: a tenant
 * reaches it through the deletion-request route and leaves it the same way, so a button here would
 * be a second route to a state machine that already has one.
 */
export const TENANT_STATUSES = [
  "active",
  "suspended",
  "archived",
  "pending_deletion",
  "deleted",
] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

// The tier and region vocabularies of apps/operate-server/src/platform-tenants.ts (TENANT_TIERS,
// TENANT_REGIONS): its body schema is `.strict()` over those enums, so these values are copied
// from the server rather than invented. Each carries the label a person reads.
export const TENANT_TIERS: ReadonlyArray<{ value: string; label: () => string }> = [
  { value: "small", label: () => tr("platformNew.small") },
  { value: "enterprise", label: () => tr("platformNew.enterprise") },
  { value: "regulated", label: () => tr("platformNew.regulated") },
  { value: "on-prem", label: () => tr("platformNew.prem") },
];

export const TENANT_REGIONS: ReadonlyArray<{ value: string; label: () => string }> = [
  { value: "eu", label: () => tr("platformNew.europe") },
  { value: "us", label: () => tr("platformNew.unitedStates") },
  { value: "me", label: () => tr("platformNew.middleEast") },
  { value: "ap", label: () => tr("platformNew.asiaPacific") },
  { value: "sa", label: () => tr("platformNew.southAmerica") },
];

/** A tenant's tier or region as a person reads it; a value this console does not know is shown as sent. */
export function tenantTierLabel(value: string): string {
  return TENANT_TIERS.find((t) => t.value === value)?.label() ?? value;
}
export function tenantRegionLabel(value: string): string {
  return TENANT_REGIONS.find((r) => r.value === value)?.label() ?? value;
}

export interface Tenant {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: TenantStatus;
  readonly tier: string;
  readonly region: string;
  readonly schemaName: string;
  readonly searchLocale: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TenantPage {
  readonly data: ReadonlyArray<Tenant>;
  readonly nextCursor: string | null;
}

/**
 * Derived from `TENANT_STATUSES` rather than hand-listed, because the hand-listed version named
 * four of the five and so had no figure for `pending_deletion` at all — the state ADR-0334 added to
 * the lifecycle and ADR-0363 made the request path enforce. The server's `TenantStatusCounts` is
 * `Readonly<Record<TenantStatus, number>> & {total}`, so it has always *sent* five, and the only
 * thing missing was a type that admitted the fifth and a tile that read it.
 */
export type TenantCounts = Readonly<Record<TenantStatus, number>> & { readonly total: number };

export type TenantAction = "suspend" | "archive" | "reactivate";

export interface CreateTenantBody {
  readonly slug: string;
  readonly name: string;
  readonly tier?: string;
  readonly region?: string;
}

/**
 * An error carrying the HTTP status + the parsed problem detail, so pages can
 * both branch on the status (e.g. a 409 duplicate slug or illegal transition)
 * and surface a human message inline.
 */
export class PlatformError extends Error {
  readonly status: number;
  /** The body's `error` code, when it carried one — what tells a role refusal from another 403. */
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = "PlatformError";
    this.status = status;
    this.code = code;
  }
}

function apiPath(suffix = ""): string {
  return `/api/v1/platform${suffix}`;
}

/**
 * Reads a non-2xx response body and extracts the best human message from an
 * RFC 9457 problem document ({ detail | title | message }), falling back to the
 * raw text or status line. Throws a PlatformError carrying the status.
 *
 * Exported because `lib/users.ts` reads the *same* problem documents from the same API through the
 * same proxy, and its routes answer the same `{error, detail}` shape. A second copy there would be
 * the one place the two could disagree about which key carries the human message — and the
 * 401-redirect side effect is the half that must not be forgotten, since a module that omitted it
 * would leave an expired session rendering "Request failed (401)" on every panel instead of
 * sending the viewer to the login.
 */
export async function throwProblem(res: Response): Promise<never> {
  // The single error path of every request in this module and in lib/users.ts.
  handleUnauthorized(res);
  let message = res.statusText || tr("common.requestFailed", { status: res.status });
  let code: string | null = null;
  try {
    const text = await res.text();
    if (text !== "") {
      try {
        const body = JSON.parse(text) as {
          detail?: unknown;
          title?: unknown;
          message?: unknown;
          error?: unknown;
        };
        if (typeof body.error === "string" && body.error.trim() !== "") code = body.error;
        const picked = body.detail ?? body.title ?? body.message ?? body.error;
        message = typeof picked === "string" && picked.trim() !== "" ? picked : text;
      } catch {
        message = text;
      }
    }
  } catch {
    // keep the status-line fallback
  }
  throw new PlatformError(res.status, message, code);
}

async function getJson<T>(suffix: string): Promise<T> {
  const res = await fetch(apiPath(suffix), { headers: { accept: "application/json" } });
  if (!res.ok) await throwProblem(res);
  return (await res.json()) as T;
}

export async function listTenants(
  params: { status?: string; limit?: number; cursor?: string } = {},
): Promise<TenantPage> {
  const p = new URLSearchParams();
  if (params.status && params.status !== "all") p.set("status", params.status);
  if (params.limit !== undefined) p.set("limit", String(params.limit));
  if (params.cursor) p.set("cursor", params.cursor);
  const qs = p.toString();
  const json = await getJson<{ data?: Tenant[]; page?: { nextCursor?: string | null } }>(
    `/tenants${qs ? `?${qs}` : ""}`,
  );
  return { data: json.data ?? [], nextCursor: json.page?.nextCursor ?? null };
}

export async function getTenant(id: string): Promise<Tenant> {
  const json = await getJson<{ tenant: Tenant }>(`/tenants/${encodeURIComponent(id)}`);
  return json.tenant;
}

export async function createTenant(body: CreateTenantBody): Promise<Tenant> {
  const res = await fetch(apiPath("/tenants"), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) await throwProblem(res);
  const json = (await res.json()) as { tenant: Tenant };
  return json.tenant;
}

/**
 * `reason` is required by the server (a non-empty string, max 500) and the body is parsed
 * `.strict()`, so it is sent alone. It lands in the tenant's permanent lifecycle trail as why the
 * tenant's access changed, which is why the caller must supply it rather than this helper
 * defaulting one.
 */
export async function setTenantStatus(
  id: string,
  action: TenantAction,
  reason: string,
): Promise<Tenant> {
  const res = await fetch(apiPath(`/tenants/${encodeURIComponent(id)}/${action}`), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ reason }),
  });
  if (!res.ok) await throwProblem(res);
  const json = (await res.json()) as { tenant: Tenant };
  return json.tenant;
}

export async function platformStats(): Promise<TenantCounts> {
  const json = await getJson<{ counts: TenantCounts }>("/stats");
  return json.counts;
}

/** The server's `StarterChartReport` (ADR-0465), field for field. */
export interface StarterChartReport {
  readonly outcome: StarterChartOutcome;
  readonly version: string;
  readonly created: readonly string[];
  readonly existing: readonly string[];
  readonly refused: ReadonlyArray<{
    readonly code: string;
    readonly status: number;
    readonly error: string;
  }>;
  readonly settingsFilled: readonly string[];
  readonly settingsSkipped: ReadonlyArray<{
    readonly key: string;
    readonly code: string;
    readonly reason: StarterSettingSkipReason;
  }>;
  /** `null` when the check could not run, which is not the same as having found none. */
  readonly settingsDangling: ReadonlyArray<{ readonly key: string; readonly code: string }> | null;
  /**
   * What the run did about `finance.taxRemittancePosting` (ADR-0467). Optional because a server
   * that predates that ADR sends nothing; `null` means nothing was decided.
   */
  readonly remittancePosting?: StarterRemittancePosting | null;
  /** The error's name when the settings could not be written. */
  readonly settingsError?: string;
}

export type StarterRemittancePosting =
  | "filled"
  | "already_set"
  | "skipped_existing_tenant"
  | "skipped_returns_outstanding"
  | "skipped_functional_currency_undeclared"
  | "skipped_unwired";

const REMITTANCE_POSTING_SENTENCE: Record<StarterRemittancePosting, string> = {
  filled: tr("platform.taxReturnsNowPostTheir"),
  already_set: tr("platform.taxRemittancePostingWasAlready"),
  skipped_existing_tenant: tr("platform.taxRemittancePostingWasLeft"),
  skipped_returns_outstanding: tr("platform.taxRemittancePostingWasLeft2"),
  skipped_functional_currency_undeclared: tr("platform.taxRemittancePostingWasLeft3"),
  skipped_unwired: tr("platform.taxRemittancePostingNotAvailable"),
};

export type StarterChartOutcome =
  | "complete"
  | "partial"
  | "refused"
  | "not_served"
  | "duplicates_present"
  | "settings_unwritten";

export type StarterSettingSkipReason =
  | "type_mismatch"
  | "archived"
  | "not_postable"
  | "duplicated"
  | "absent";

/** What a chart report says, in words. One reader for the approval banner and the tenant panel, so the two cannot disagree. */
export interface StarterChartDescription {
  readonly complete: boolean;
  readonly headline: string;
  readonly counts: string;
  readonly details: readonly string[];
}

const SKIP_REASON_SENTENCE: Readonly<Record<StarterSettingSkipReason, (code: string) => string>> = {
  type_mismatch: (code) => tr("platform.existingAccountDifferentTypeThan", { code }),
  archived: (code) => tr("platform.existingAccountArchived", { code }),
  not_postable: (code) => tr("platform.existingAccountNotPostable", { code }),
  duplicated: (code) => tr("platform.moreThanOneAccountCarries", { code }),
  absent: (code) => tr("platform.accountWasRemovedWhileChart", { code }),
};

export function describeStarterChart(report: StarterChartReport): StarterChartDescription {
  const counts = tr("platform.createdAlreadyPresentRefusedFinance", {
    length: report.created.length,
    length2: report.existing.length,
    length3: report.refused.length,
    length4: report.settingsFilled.length,
  });
  const refusedLine =
    report.refused.length === 0
      ? []
      : [
          tr("platform.refused", {
            v0: report.refused.map((r) => `${r.code} (${r.status} ${r.error})`).join(", "),
          }),
        ];
  const allForbidden =
    report.refused.length > 0 &&
    report.refused.every((r) => r.status === 403 && r.error === "forbidden");
  // A per-account 403 is the write path refusing the role the chart is written as, not the
  // operator: the route itself already admitted them.
  const forbiddenCause = tr("platform.roleDeploymentWritesChartJob");
  const skipped = report.settingsSkipped.map(
    (s) =>
      `${s.key} left unset: ${SKIP_REASON_SENTENCE[s.reason](s.code)}, so the setting was left for you to choose.`,
  );
  const dangling =
    report.settingsDangling === null
      ? [tr("platform.whetherEveryFinanceSettingNames")]
      : report.settingsDangling.map((d) =>
          tr("platform.namesAccountWhichDoesNot", { key: d.key, code: d.code }),
        );
  const inPlace = report.created.length + report.existing.length;
  const remittance =
    report.remittancePosting === undefined || report.remittancePosting === null
      ? []
      : [REMITTANCE_POSTING_SENTENCE[report.remittancePosting]];

  switch (report.outcome) {
    case "complete":
      return {
        complete: true,
        headline: tr("platform.ledgerAccountsPlaceFinanceSettings", { inPlace }),
        counts,
        details: remittance,
      };
    case "partial":
      return {
        complete: false,
        headline:
          report.refused.length > 0
            ? tr("platform.chartOnlyPartlyPlaceAccounts", { inPlace })
            : report.settingsSkipped.length === 0 && report.settingsDangling === null
              ? tr("platform.ledgerAccountsPlaceWhetherEvery", { inPlace })
              : tr("platform.ledgerAccountsPlaceSomeFinance", { inPlace }),
        counts,
        details: [
          ...refusedLine,
          ...(allForbidden ? [forbiddenCause] : []),
          ...skipped,
          ...dangling,
          ...remittance,
        ],
      };
    case "refused":
      return {
        complete: false,
        headline: tr("platform.noAccountWasCreatedEvery"),
        counts,
        details: allForbidden
          ? [tr("platform.untilThenSecondRunGives", { forbiddenCause })]
          : refusedLine,
      };
    case "not_served":
      return {
        complete: false,
        headline: tr("platform.nothingWasCreatedDeploymentDoes"),
        counts,
        details: [],
      };
    case "duplicates_present":
      return {
        complete: false,
        headline: tr("platform.moreThan1000Accounts", {
          v0:
            report.created.length > 0
              ? tr("platform.accountsWereCreatedThenNo", { length: report.created.length })
              : tr("platform.nothingWasWritten"),
        }),
        counts,
        details: [],
      };
    case "settings_unwritten":
      return {
        complete: false,
        headline:
          report.settingsError === "SettingsRowUnreadable"
            ? tr("platform.accountsPlaceWorkspaceSStored", { inPlace })
            : tr("platform.accountsPlaceFinanceSettingsCould", {
                inPlace,
                v0: report.settingsError ?? tr("common.unknownLower"),
              }),
        counts,
        details: refusedLine,
      };
  }
}

export interface StarterChartProvisioning {
  readonly tenantId: string;
  readonly provisioningId: string;
  readonly starterChart: StarterChartReport;
}

/**
 * Creates the starter chart of accounts the tenant lacks and points its unset finance account codes
 * at it (ADR-0465). Idempotent on the server, so it is also how a partly refused chart is finished.
 * The body must be `{}`: the server parses it `.strict()` and the chart takes no options. A tenant
 * that is not active is a 409 `tenant_not_active`, which the caller names rather than retries.
 */
export async function provisionStarterChart(id: string): Promise<StarterChartProvisioning> {
  const res = await fetch(apiPath(`/tenants/${encodeURIComponent(id)}/starter-chart`), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) await throwProblem(res);
  return (await res.json()) as StarterChartProvisioning;
}
