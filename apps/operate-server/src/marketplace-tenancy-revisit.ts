import type { PackInstallation } from "@crossengin/marketplace";

import {
  buildPackTenancyLapsedDispatch,
  type NoticeRecorder,
  type PackTenancyLapsedStanding,
} from "./automation-notices.js";
import type { IntervalHandle, IntervalScheduler } from "./jwks.js";
import type { PackCatalog } from "./marketplace-admin.js";
import { dedicatedTenantFact, type MarketplaceTenancy } from "./marketplace-tenant-context.js";

/*
 * Revisiting installs admitted only because the deployment was dedicated (ADR-0601).
 *
 * A pack whose compatibility envelope says `requiresDedicatedTenant` is admitted when the deployment
 * is declared dedicated and holds no other company (ADR-0593). That fact is read per install, so an
 * install admitted on Monday stays installed when a second company is provisioned on Tuesday, or when
 * the operator restarts with `--marketplace-tenancy shared`. This module finds those installs and
 * **reports** them — a boot line and a notice to the platform's administrators — and never
 * uninstalls one: removing a company's pack is a decision about that company's work, and a revisit
 * that made it on its own would act on a fact the operator may be about to correct.
 */

/** How often the live tenant set is compared with the last one revisited. */
export const PACK_TENANCY_REVISIT_INTERVAL_MS = 5 * 60_000;
export const MIN_MARKETPLACE_TENANCY_REVISIT_MS = 1_000;
export const MAX_MARKETPLACE_TENANCY_REVISIT_MS = 60 * 60_000;

/**
 * An installation in these states was admitted by the compatibility gate. Nothing in this repository
 * runs a pack installer, so an admitted install sits in `installing` or `permission_pending` for good
 * (`UNINSTALL_PATH`'s own note); counting only `installed` would revisit nothing a deployment holds.
 * A request not yet decided, a failure and an uninstall are not admitted installs.
 */
export const PACK_TENANCY_ADMITTED_STATUSES: readonly PackInstallation["status"][] = [
  "permission_pending",
  "installing",
  "installed",
  "updating",
];

/** Why an admitted install is no longer admitted by the deployment's tenancy, or that it cannot be told. */
export type DedicatedInstallStanding = PackTenancyLapsedStanding | "undeclared";

export interface DedicatedInstallFinding {
  readonly tenantId: string;
  readonly installationId: string;
  readonly packId: string;
  /**
   * The installed version, or null for an install no installer completed: the record carries no
   * version until then, so the finding is about the pack, not one of its versions.
   */
  readonly version: string | null;
  /** When the pack was installed, else when it was requested: a reinstall is a new install. */
  readonly installedAt: string | null;
  readonly standing: DedicatedInstallStanding;
}

/** The tenant and role a platform administrator's notice is dispatched into. */
export interface PlatformAdminAudience {
  readonly tenantId: string;
  readonly roleSlug: string;
}

export interface PackTenancyRevisitReport {
  /** Whether this is the first revisit this process has made; the boot line is the first report. */
  readonly first: boolean;
  /** Whether any catalogued pack requires a dedicated tenant. When none does, nothing is read. */
  readonly catalogRequiresDedicated: boolean;
  readonly tenancy: MarketplaceTenancy | null;
  readonly tenantsExamined: number;
  /** Tenants whose installations could not be read; the next tick revisits them. */
  readonly unreadableTenants: readonly string[];
  readonly findings: readonly DedicatedInstallFinding[];
  /** Where the platform's administrators were found; empty means the notice reached nobody. */
  readonly audiences: number;
  readonly noticesQueued: number;
}

export interface PackTenancyRevisitOptions {
  readonly catalog: PackCatalog;
  readonly tenancy: MarketplaceTenancy | null;
  /** Every tenant that is not `deleted`, as the install-time fact reads them. */
  readonly liveTenantIds: () => Promise<readonly string[]>;
  /** One tenant's installations, read under that tenant's own context. */
  readonly installations: (tenantId: string) => Promise<readonly PackInstallation[]>;
  /**
   * Where the platform's administrators are: each tenant whose active members hold one of the
   * platform-admin roles. Asked only when there is something to tell.
   */
  readonly platformAdminAudiences: (
    tenantIds: readonly string[],
  ) => Promise<readonly PlatformAdminAudience[]>;
  /**
   * The notice store, asked when there is something to tell: read late because the store is built
   * after the marketplace. Null when this deployment writes no notice; the boot line still reports.
   */
  readonly notices: () => NoticeRecorder | null;
  readonly now?: () => Date;
  readonly intervalMs?: number;
  readonly scheduler?: IntervalScheduler;
  /** Required: the report is the whole output on a deployment that writes no notice. */
  readonly onReport: (report: PackTenancyRevisitReport) => void;
  readonly onError: (err: unknown) => void;
}

const DEFAULT_SCHEDULER: IntervalScheduler = {
  setInterval(handler, ms) {
    const h = setInterval(handler, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clearInterval(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

/** The standing of one admitted install, or null when the deployment still admits it. */
export function dedicatedInstallStanding(
  tenancy: MarketplaceTenancy | null,
  liveTenantIds: readonly string[],
  tenantId: string,
): DedicatedInstallStanding | null {
  const dedicated = dedicatedTenantFact(tenancy, liveTenantIds, tenantId);
  if (dedicated === true) return null;
  if (dedicated === null) return "undeclared";
  return tenancy === "shared" ? "shared_declared" : "disproven";
}

/**
 * The admitted installs in one tenant whose catalog entry requires a dedicated tenant.
 *
 * An install with a recorded version is checked against that version's entry, and one whose version
 * the catalog no longer lists is skipped: whether it required a dedicated tenant is not known here.
 * An install no installer completed records no version, so it is reported when **any** catalogued
 * version of its pack requires a dedicated tenant — the admitted version is one of them or it is not,
 * and a report about a pack that might not need it costs a reader a look, where silence about one
 * that does is the defect this module exists to end.
 */
export function dedicatedInstallsOf(
  catalog: PackCatalog,
  installations: readonly PackInstallation[],
): readonly PackInstallation[] {
  return installations.filter((i) => {
    if (!PACK_TENANCY_ADMITTED_STATUSES.includes(i.status)) return false;
    if (i.installedVersion !== null) {
      return (
        catalog.get(i.packId, i.installedVersion)?.compatibility.requiresDedicatedTenant === true
      );
    }
    return catalog
      .list()
      .some((e) => e.pack.id === i.packId && e.compatibility.requiresDedicatedTenant);
  });
}

export class PackTenancyRevisit {
  private handle: { readonly value: IntervalHandle } | null = null;
  private inFlight = false;
  private first = true;
  /** The tenant set and tenancy last revisited completely; an unchanged set is not revisited again. */
  private lastKey: string | null = null;
  private readonly catalogRequiresDedicated: boolean;

  constructor(private readonly options: PackTenancyRevisitOptions) {
    this.catalogRequiresDedicated = options.catalog
      .list()
      .some((e) => e.compatibility.requiresDedicatedTenant);
  }

  start(): void {
    if (this.handle !== null) return;
    void this.runOnce();
    const scheduler = this.options.scheduler ?? DEFAULT_SCHEDULER;
    this.handle = {
      value: scheduler.setInterval(
        () => void this.runOnce(),
        this.options.intervalMs ?? PACK_TENANCY_REVISIT_INTERVAL_MS,
      ),
    };
  }

  stop(): void {
    if (this.handle === null) return;
    (this.options.scheduler ?? DEFAULT_SCHEDULER).clearInterval(this.handle.value);
    this.handle = null;
  }

  /** One revisit. Returns the report it made, or null when nothing changed or a pass was in flight. */
  async runOnce(): Promise<PackTenancyRevisitReport | null> {
    if (this.inFlight) return null;
    this.inFlight = true;
    try {
      return await this.pass();
    } catch (err) {
      this.options.onError(err);
      return null;
    } finally {
      this.inFlight = false;
    }
  }

  private async pass(): Promise<PackTenancyRevisitReport | null> {
    const { tenancy } = this.options;
    if (!this.catalogRequiresDedicated) {
      if (!this.first) return null;
      return this.report({
        tenantsExamined: 0,
        unreadableTenants: [],
        findings: [],
        audiences: 0,
        noticesQueued: 0,
      });
    }
    const live = (await this.options.liveTenantIds()).map((id) => id.toLowerCase());
    const key = `${tenancy ?? "-"}|${[...live].sort().join(",")}`;
    if (key === this.lastKey) return null;
    const findings: DedicatedInstallFinding[] = [];
    const unreadable: string[] = [];
    for (const tenantId of live) {
      let installs: readonly PackInstallation[];
      try {
        installs = dedicatedInstallsOf(
          this.options.catalog,
          await this.options.installations(tenantId),
        );
      } catch {
        unreadable.push(tenantId);
        continue;
      }
      if (installs.length === 0) continue;
      const standing = dedicatedInstallStanding(tenancy, live, tenantId);
      if (standing === null) continue;
      for (const i of installs) {
        findings.push({
          tenantId,
          installationId: i.id,
          packId: i.packId,
          version: i.installedVersion,
          installedAt: i.installedAt ?? i.requestedAt,
          standing,
        });
      }
    }
    // An undeclared tenancy cannot say the install is no longer admitted, only that it cannot be
    // checked; that is a boot line, not something to wake an administrator for.
    const toTell = findings.filter(
      (f): f is DedicatedInstallFinding & { standing: PackTenancyLapsedStanding } =>
        f.standing !== "undeclared",
    );
    let audiences = 0;
    let noticesQueued = 0;
    const notices = toTell.length > 0 ? this.options.notices() : null;
    if (notices !== null) {
      const where = await this.options.platformAdminAudiences(live);
      audiences = where.length;
      const now = (this.options.now?.() ?? new Date()).toISOString();
      for (const audience of where) {
        for (const f of toTell) {
          const dispatch = buildPackTenancyLapsedDispatch(
            audience,
            {
              affectedTenantId: f.tenantId,
              installationId: f.installationId,
              packId: f.packId,
              version: f.version,
              installedAt: f.installedAt,
              standing: f.standing,
            },
            now,
          );
          if (await notices.record(dispatch)) noticesQueued += 1;
        }
      }
    }
    // A tenant whose installations could not be read is revisited on the next tick, by leaving the
    // key unset; a complete pass is not repeated until the tenant set or the tenancy changes.
    if (unreadable.length === 0) this.lastKey = key;
    const changed = this.first || findings.length > 0 || unreadable.length > 0;
    const report = {
      tenantsExamined: live.length,
      unreadableTenants: unreadable,
      findings,
      audiences,
      noticesQueued,
    };
    return changed ? this.report(report) : null;
  }

  private report(
    body: Omit<PackTenancyRevisitReport, "first" | "catalogRequiresDedicated" | "tenancy">,
  ): PackTenancyRevisitReport {
    const report: PackTenancyRevisitReport = {
      ...body,
      first: this.first,
      catalogRequiresDedicated: this.catalogRequiresDedicated,
      tenancy: this.options.tenancy,
    };
    this.first = false;
    this.options.onReport(report);
    return report;
  }
}

const STANDING_WORDS: Readonly<Record<DedicatedInstallStanding, string>> = Object.freeze({
  shared_declared: "the deployment is declared shared",
  disproven: "the deployment is declared dedicated and holds another company",
  undeclared:
    "no --marketplace-tenancy is declared, so whether the deployment is dedicated cannot be checked",
});

/** The `[marketplace]` lines a revisit prints: one headline, then one line per finding. */
export function formatPackTenancyRevisit(
  report: PackTenancyRevisitReport,
): readonly { level: "info" | "warn"; line: string }[] {
  if (!report.catalogRequiresDedicated) {
    return [
      {
        level: "info",
        line: "[marketplace] dedicated-tenancy installs: no catalogued pack requires a dedicated tenant, so none is revisited",
      },
    ];
  }
  const out: { level: "info" | "warn"; line: string }[] = [];
  const unread =
    report.unreadableTenants.length > 0
      ? `; ${report.unreadableTenants.length.toString()} tenant(s) could not be read and are revisited on the next tick`
      : "";
  if (report.findings.length === 0) {
    out.push({
      level: report.unreadableTenants.length > 0 ? "warn" : "info",
      line: `[marketplace] dedicated-tenancy installs: ${report.tenantsExamined.toString()} tenant(s) examined, every install requiring a dedicated tenant is still admitted${unread}`,
    });
    return out;
  }
  const told = report.findings.filter((f) => f.standing !== "undeclared").length;
  const reach =
    told === 0
      ? ""
      : report.audiences === 0
        ? " No platform administrator was found to notify (no active member holds a --platform-admin-role)."
        : ` ${report.noticesQueued.toString()} new notice(s) queued to platform administrators in ${report.audiences.toString()} place(s).`;
  out.push({
    level: "warn",
    line:
      `[marketplace] dedicated-tenancy installs: ${report.findings.length.toString()} installed pack(s) require a dedicated tenant this deployment no longer admits;` +
      ` nothing is uninstalled.${reach}${unread}`,
  });
  for (const f of report.findings) {
    out.push({
      level: "warn",
      line: `[marketplace]   tenant ${f.tenantId}: ${f.packId}@${f.version ?? "(no installed version)"} (installation ${f.installationId}) — ${STANDING_WORDS[f.standing]}`,
    });
  }
  return out;
}

/**
 * Where the platform's administrators are: for each tenant, each platform-admin role at least one
 * active member holds. A notice is dispatched into the tenant where its reader signs in, so it lands
 * in the inbox they already read.
 */
export async function findPlatformAdminAudiences(
  tenantIds: readonly string[],
  roles: readonly string[],
  holders: (tenantId: string, roleSlug: string) => Promise<number>,
): Promise<readonly PlatformAdminAudience[]> {
  const out: PlatformAdminAudience[] = [];
  for (const tenantId of tenantIds) {
    for (const roleSlug of new Set(roles)) {
      // One tenant that cannot be read must not cost every other tenant's administrators their notice.
      try {
        if ((await holders(tenantId, roleSlug)) > 0) out.push({ tenantId, roleSlug });
      } catch {
        continue;
      }
    }
  }
  return out;
}
