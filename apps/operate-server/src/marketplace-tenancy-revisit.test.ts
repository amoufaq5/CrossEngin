import type { PackInstallation } from "@crossengin/marketplace";
import { describe, expect, it } from "vitest";

import { AUTOMATION_NOTICE_TEMPLATES, automationNoticeContent } from "./automation-notices.js";
import type { PackCatalog, PackCatalogEntry } from "./marketplace-admin.js";
import {
  PackTenancyRevisit,
  dedicatedInstallStanding,
  dedicatedInstallsOf,
  findPlatformAdminAudiences,
  formatPackTenancyRevisit,
  type PackTenancyRevisitOptions,
  type PackTenancyRevisitReport,
} from "./marketplace-tenancy-revisit.js";
import type { DispatchInput } from "./notification-store.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const NOW = new Date("2026-12-24T10:00:00.000Z");

function entry(
  packId: string,
  version: string,
  requiresDedicatedTenant: boolean,
): PackCatalogEntry {
  return {
    pack: { id: packId } as PackCatalogEntry["pack"],
    version,
    bundleSha256: "0".repeat(64),
    signature: {} as PackCatalogEntry["signature"],
    compatibility: {
      minPlatformVersion: "0.0.0",
      allowedRegions: [],
      blockedRegions: [],
      requiredCompliancePacks: [],
      requiresDedicatedTenant,
    },
    securityReviewStatus: "passed",
  };
}

function catalogOf(entries: readonly PackCatalogEntry[]): PackCatalog {
  return {
    get: (packId, version) => entries.find((e) => e.pack.id === packId && e.version === version),
    list: () => entries,
  };
}

function install(
  tenantId: string,
  packId: string,
  status: PackInstallation["status"] = "installed",
  id = `inst_${packId}`,
): PackInstallation {
  return {
    id,
    tenantId,
    packId,
    installedVersion: status === "installed" || status === "updating" ? "1.0.0" : null,
    pinnedVersion: null,
    status,
    updatePolicy: "manual",
    config: {},
    permissionGrants: [],
    requestedAt: NOW.toISOString(),
    requestedBy: "u",
    installedAt: status === "installed" || status === "updating" ? NOW.toISOString() : null,
    installedBy: status === "installed" || status === "updating" ? "u" : null,
    lastUpdatedAt: null,
    uninstalledAt: null,
    uninstalledBy: null,
  } as PackInstallation;
}

const CATALOG = catalogOf([
  entry("acme.dedicated", "1.0.0", true),
  entry("acme.plain", "1.0.0", false),
]);

function harness(
  over: Partial<PackTenancyRevisitOptions> & {
    live?: string[];
    installs?: Record<string, PackInstallation[]>;
  },
) {
  const reports: PackTenancyRevisitReport[] = [];
  const recorded: DispatchInput[] = [];
  const keys = new Set<string>();
  let live = over.live ?? [A];
  const revisit = new PackTenancyRevisit({
    catalog: CATALOG,
    tenancy: "dedicated",
    liveTenantIds: async () => live,
    installations: async (t) => over.installs?.[t] ?? [],
    platformAdminAudiences: async () => [{ tenantId: A, roleSlug: "platform_admin" }],
    notices: () => ({
      record: async (d) => {
        const k = `${d.tenantId}|${d.idempotencyKey}`;
        if (keys.has(k)) return false;
        keys.add(k);
        recorded.push(d);
        return true;
      },
    }),
    now: () => NOW,
    onReport: (r) => reports.push(r),
    onError: (err) => {
      throw err;
    },
    ...over,
  });
  return {
    revisit,
    reports,
    recorded,
    setLive: (ids: string[]) => {
      live = ids;
    },
  };
}

describe("dedicatedInstallStanding — the install-time rule, read again", () => {
  it("still admits a dedicated deployment holding only the company", () => {
    expect(dedicatedInstallStanding("dedicated", [A], A)).toBeNull();
  });
  it("is disproven once another company is on a deployment declared dedicated", () => {
    expect(dedicatedInstallStanding("dedicated", [A, B], A)).toBe("disproven");
  });
  it("is shared_declared once the operator declares shared", () => {
    expect(dedicatedInstallStanding("shared", [A], A)).toBe("shared_declared");
  });
  it("is undeclared, not refused, with no declaration", () => {
    expect(dedicatedInstallStanding(null, [A], A)).toBe("undeclared");
  });
});

describe("dedicatedInstallsOf", () => {
  it("keeps only admitted installs of a catalog version that requires a dedicated tenant", () => {
    const kept = dedicatedInstallsOf(CATALOG, [
      install(A, "acme.dedicated"),
      install(A, "acme.plain"),
      install(A, "acme.dedicated", "failed", "inst_failed"),
      install(A, "acme.dedicated", "uninstalled", "inst_gone"),
      { ...install(A, "acme.dedicated", "installed", "inst_old"), installedVersion: "0.9.0" },
      install(A, "acme.dedicated", "installing", "inst_pending"),
      install(A, "acme.dedicated", "permission_pending", "inst_grants"),
      install(A, "acme.plain", "installing", "inst_plain_pending"),
    ]);
    expect(kept.map((i) => i.id)).toEqual(["inst_acme.dedicated", "inst_pending", "inst_grants"]);
  });

  it("reports an install no installer completed against the pack, with no version", async () => {
    const h = harness({
      live: [A, B],
      installs: { [A]: [install(A, "acme.dedicated", "installing")] },
    });
    const r = await h.revisit.runOnce();
    expect(r?.findings.map((f) => [f.version, f.installedAt])).toEqual([[null, NOW.toISOString()]]);
    const content = automationNoticeContent(
      AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed,
      h.recorded[0]?.correlationId ?? null,
      () => null,
    );
    expect(content?.detail).toContain(`Company ${A} has acme.dedicated installed`);
  });
});

describe("PackTenancyRevisit", () => {
  it("reports at boot that nothing is revisited when no catalogued pack requires a dedicated tenant", async () => {
    let read = false;
    const h = harness({
      catalog: catalogOf([entry("acme.plain", "1.0.0", false)]),
      liveTenantIds: async () => {
        read = true;
        return [A];
      },
    });
    const r = await h.revisit.runOnce();
    expect(r?.catalogRequiresDedicated).toBe(false);
    expect(read).toBe(false);
    expect(await h.revisit.runOnce()).toBeNull();
  });

  it("says at boot that a still-dedicated deployment admits every such install, and writes no notice", async () => {
    const h = harness({ installs: { [A]: [install(A, "acme.dedicated")] } });
    const r = await h.revisit.runOnce();
    expect(r?.first).toBe(true);
    expect(r?.findings).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  it("reports and notifies once when a second company arrives on a dedicated deployment, and uninstalls nothing", async () => {
    const installs = { [A]: [install(A, "acme.dedicated"), install(A, "acme.plain")] };
    const h = harness({ installs });
    await h.revisit.runOnce();
    h.setLive([A, B]);
    const r = await h.revisit.runOnce();
    expect(r?.findings).toEqual([
      {
        tenantId: A,
        installationId: "inst_acme.dedicated",
        packId: "acme.dedicated",
        version: "1.0.0",
        installedAt: NOW.toISOString(),
        standing: "disproven",
      },
    ]);
    expect(r?.noticesQueued).toBe(1);
    expect(h.recorded[0]?.templateId).toBe(AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed);
    expect(h.recorded[0]?.audienceJson).toEqual({
      kind: "role_in_tenant",
      tenantId: A,
      roleSlug: "platform_admin",
    });
    // The installation itself is untouched: the revisit holds no writer for it.
    expect(installs[A]?.[0]?.status).toBe("installed");
    // An unchanged tenant set is not revisited again.
    expect(await h.revisit.runOnce()).toBeNull();
  });

  it("does not notify twice for one install when the tenant set changes again", async () => {
    const h = harness({ live: [A, B], installs: { [A]: [install(A, "acme.dedicated")] } });
    await h.revisit.runOnce();
    const third = "00000000-0000-4000-8000-00000000000c";
    h.setLive([A, B, third]);
    const r = await h.revisit.runOnce();
    expect(r?.findings).toHaveLength(1);
    expect(r?.noticesQueued).toBe(0);
    expect(h.recorded).toHaveLength(1);
  });

  it("reports shared_declared after a restart with --marketplace-tenancy shared", async () => {
    const h = harness({ tenancy: "shared", installs: { [A]: [install(A, "acme.dedicated")] } });
    const r = await h.revisit.runOnce();
    expect(r?.findings.map((f) => f.standing)).toEqual(["shared_declared"]);
    expect(h.recorded).toHaveLength(1);
  });

  it("reports an undeclared tenancy in the boot line and wakes nobody", async () => {
    const h = harness({ tenancy: null, installs: { [A]: [install(A, "acme.dedicated")] } });
    const r = await h.revisit.runOnce();
    expect(r?.findings.map((f) => f.standing)).toEqual(["undeclared"]);
    expect(h.recorded).toEqual([]);
  });

  it("revisits an unreadable tenant on the next tick rather than calling the pass complete", async () => {
    let fail = true;
    const h = harness({
      live: [A, B],
      installations: async (t) => {
        if (t === B && fail) throw new Error("down");
        return t === A ? [install(A, "acme.dedicated")] : [];
      },
    });
    const first = await h.revisit.runOnce();
    expect(first?.unreadableTenants).toEqual([B]);
    fail = false;
    const second = await h.revisit.runOnce();
    expect(second?.unreadableTenants).toEqual([]);
    expect(second?.findings).toHaveLength(1);
  });

  it("still reports when no platform administrator can be found, and says so", async () => {
    const h = harness({
      live: [A, B],
      installs: { [A]: [install(A, "acme.dedicated")] },
      platformAdminAudiences: async () => [],
    });
    const r = await h.revisit.runOnce();
    expect(r?.audiences).toBe(0);
    const lines = formatPackTenancyRevisit(r!)
      .map((l) => l.line)
      .join("\n");
    expect(lines).toContain("No platform administrator was found to notify");
    expect(lines).toContain("nothing is uninstalled");
  });

  it("reports with no notice store, as a deployment that writes no notices does", async () => {
    const h = harness({
      live: [A, B],
      installs: { [A]: [install(A, "acme.dedicated")] },
      notices: () => null,
    });
    const r = await h.revisit.runOnce();
    expect(r?.findings).toHaveLength(1);
    expect(r?.noticesQueued).toBe(0);
  });
});

describe("the notice a platform administrator reads", () => {
  it("names the company, the pack, why, and that nothing was uninstalled", () => {
    const content = automationNoticeContent(
      AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed,
      `${A}:acme.dedicated:1.0.0:disproven`,
      () => null,
    );
    expect(content?.title).toContain("acme.dedicated");
    expect(content?.detail).toContain(A);
    expect(content?.detail).toContain("holds another company");
    expect(content?.detail).toContain("Nothing was uninstalled");
    expect(content?.href).toBe(`/platform/${A}`);
  });

  it("refuses a correlation id it cannot read", () => {
    expect(
      automationNoticeContent(
        AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed,
        "x:y:z:disproven",
        () => null,
      ),
    ).toBeNull();
    expect(
      automationNoticeContent(
        AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed,
        `${A}:acme.dedicated:1.0.0:unknown`,
        () => null,
      ),
    ).toBeNull();
  });
});

describe("findPlatformAdminAudiences", () => {
  it("names each tenant and role with a holder, and skips a tenant that cannot be read", async () => {
    const out = await findPlatformAdminAudiences(
      [A, B],
      ["platform_admin", "platform_admin", "ops"],
      async (t, role) => {
        if (t === B) throw new Error("down");
        return role === "platform_admin" ? 1 : 0;
      },
    );
    expect(out).toEqual([{ tenantId: A, roleSlug: "platform_admin" }]);
  });
});
