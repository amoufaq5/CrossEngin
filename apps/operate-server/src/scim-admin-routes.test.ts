import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import { assignableScimRoles, buildScimAdminRoutes, type ScimAdminAuditEvent, type ScimAdminRoutesContext } from "./scim-admin-routes.js";
import { memoryScimGroupStore } from "./test-scim-group-fakes.js";
import type { MemberRoles } from "./scim-groups.js";
import { parseScimToken, scimTokenDigest, type ScimConnection } from "./scim-store.js";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PERSON = "11111111-1111-4111-8111-111111111111";
const MEMBER = "22222222-2222-4222-8222-222222222222";

function principal(roles: readonly string[], kind: "user" | "service_account" = "user"): ResolvedPrincipal {
  return {
    principalId: PERSON,
    principalKind: kind,
    tenantId: TENANT,
    grantedScopes: [...roles],
  } as unknown as ResolvedPrincipal;
}

function harness(over: Partial<ScimAdminRoutesContext> = {}) {
  let connection: ScimConnection | null = null;
  const audits: ScimAdminAuditEvent[] = [];
  // Two people in the company, for the group mappings: their membership roles and group-given roles.
  const people = new Map<string, MemberRoles>([
    [MEMBER, { primaryRole: "employee", secondaryRoles: [], groupRoles: [] }],
  ]);
  const ended: string[] = [];
  const forgotten: string[] = [];
  const groups = memoryScimGroupStore({
    visible: (ids) => new Map(ids.filter((id) => people.has(id)).map((id) => [id, { linked: true, email: `${id}@x.test` }])),
    roles: (ids) => new Map(ids.flatMap((id) => (people.has(id) ? [[id, people.get(id)!] as const] : []))),
    setRoles: (id, roles) => {
      people.set(id, { ...people.get(id)!, secondaryRoles: [...roles.secondaryRoles], groupRoles: [...roles.groupRoles] });
    },
    link: () => undefined,
    endSessions: (id) => {
      ended.push(id);
    },
  });
  groups.state.connected = false;
  const ctx: ScimAdminRoutesContext = {
    store: {
      connection: async () => connection,
      saveSettings: async (input) => {
        groups.state.connected = true;
        connection = {
          id: "c1",
          tenantId: input.tenantId,
          tokenSha256: connection?.tokenSha256 ?? null,
          tokenIssuedAt: connection?.tokenIssuedAt ?? null,
          tokenRevokedAt: connection?.tokenRevokedAt ?? null,
          defaultRole: input.defaultRole,
          lastUsedAt: null,
          createdBy: input.createdBy,
          updatedBy: input.updatedBy,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
        return connection;
      },
      issueToken: async (input) => {
        if (connection === null) return null;
        connection = { ...connection, tokenSha256: input.tokenSha256, tokenIssuedAt: "2026-01-02T00:00:00.000Z" };
        return connection;
      },
      revokeToken: async () => {
        if (connection?.tokenSha256 == null) return null;
        connection = { ...connection, tokenSha256: null, tokenRevokedAt: "2026-01-03T00:00:00.000Z" };
        return connection;
      },
      linkedCount: async () => 0,
      inGroupTransaction: (t, fn) => groups.inGroupTransaction(t, fn),
      groupOverview: async () => groups.groupOverview(),
    },
    adminRoles: new Set(["erp_admin"]),
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous", secondaryRoles: p?.grantedScopes.slice(1) ?? [] }),
    rolesFor: async () => new Set(["erp_admin", "employee", "controller", "platform_admin"]),
    platformAuthorityRoles: new Set(["platform_admin"]),
    audit: async (e) => {
      audits.push(e);
    },
    onSessionsEnded: (u) => forgotten.push(u),
    ...over,
  };
  const routes = buildScimAdminRoutes(ctx);
  const byOp = new Map<string, Handler>(routes.map((r) => [r.route.operationId, r.handler]));
  const call = async (op: string, p: ResolvedPrincipal | null, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const out = (await byOp.get(op)!({ principal: p, parsedBody: body, params: {} } as never)) as HandlerOutput & {
      status: number;
      body: Record<string, unknown>;
    };
    return { status: out.status, body: out.body };
  };
  return { call, audits, connection: () => connection, groups, people, ended, forgotten };
}

describe("Settings → SCIM", () => {
  it("chooses a role, issues a token shown once, and revokes it", async () => {
    const h = harness();
    const admin = principal(["erp_admin", "employee"]);
    const initial = await h.call("admin.scim.read", admin);
    expect(initial.body["configured"]).toBe(false);
    expect(initial.body["assignableRoles"]).toEqual(["employee", "erp_admin"]);
    expect(initial.body["endpointPath"]).toBe("/scim/v2");

    expect((await h.call("admin.scim.issue_token", admin)).body["error"]).toBe("scim_not_configured");
    const saved = await h.call("admin.scim.save", admin, { defaultRole: "employee" });
    expect(saved.status).toBe(200);
    const issued = await h.call("admin.scim.issue_token", admin);
    expect(issued.status).toBe(200);
    const token = issued.body["token"] as string;
    expect(parseScimToken(token)).toEqual({ tenantId: TENANT });
    expect(h.connection()?.tokenSha256).toBe(scimTokenDigest(token));
    expect((await h.call("admin.scim.read", admin)).body["token"]).toBeUndefined();

    expect((await h.call("admin.scim.revoke_token", admin)).body["tokenActive"]).toBe(false);
    expect((await h.call("admin.scim.revoke_token", admin)).body["error"]).toBe("scim_token_absent");
    expect(h.audits.map((a) => a.operation)).toEqual([
      "admin.scim_settings_changed",
      "admin.scim_token_issued",
      "admin.scim_token_revoked",
    ]);
  });

  it("refuses a role the company does not declare, a platform role, and one the admin does not hold", async () => {
    const h = harness();
    const admin = principal(["erp_admin", "platform_admin"]);
    expect((await h.call("admin.scim.save", admin, { defaultRole: "ghost" })).body["error"]).toBe("scim_role_not_declared");
    expect((await h.call("admin.scim.save", admin, { defaultRole: "platform_admin" })).body["error"]).toBe("scim_role_platform");
    expect((await h.call("admin.scim.save", admin, { defaultRole: "controller" })).body["error"]).toBe("scim_role_escalation");
    expect(h.audits).toEqual([]);
  });

  it("is a person's act, by a person holding an admin role", async () => {
    const h = harness();
    expect((await h.call("admin.scim.read", principal(["erp_admin"], "service_account"))).status).toBe(403);
    expect((await h.call("admin.scim.read", principal(["employee"]))).status).toBe(403);
    expect((await h.call("admin.scim.read", null)).status).toBe(401);
  });

  it("makes no change it cannot record", async () => {
    const h = harness({
      audit: async () => {
        throw new Error("down");
      },
    });
    const res = await h.call("admin.scim.save", principal(["erp_admin", "employee"]), { defaultRole: "employee" });
    expect(res.status).toBe(503);
    expect(h.connection()).toBe(null);
  });
});

describe("assignableScimRoles", () => {
  it("is null when the company's roles cannot be read", async () => {
    expect(await assignableScimRoles({ rolesFor: async () => null, platformAuthorityRoles: new Set() }, TENANT, ["x"])).toBe(null);
  });
});

describe("Settings → SCIM: group mappings (ADR-0580)", () => {
  const admin = principal(["erp_admin", "employee", "controller"]);
  const seedGroup = (h: ReturnType<typeof harness>, displayName: string, externalId: string | null): void => {
    const id = `g-${displayName}`;
    h.groups.state.groups.set(id, { id, displayName, externalId, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    h.groups.state.members.set(id, new Set([MEMBER]));
  };

  it("maps a group to a role, which its members gain at once, and unmapping takes it away", async () => {
    const h = harness();
    await h.call("admin.scim.save", admin, { defaultRole: "employee" });
    seedGroup(h, "Controllers", "aad-77");
    const mapped = await h.call("admin.scim.group_roles.map", admin, { match: "external_id", value: "aad-77", role: "controller" });
    expect(mapped.status).toBe(200);
    expect(mapped.body["rolesChanged"]).toBe(1);
    expect(h.people.get(MEMBER)?.secondaryRoles).toEqual(["controller"]);
    const view = mapped.body["groups"] as { displayName: string; role: string | null; mappedBy: string | null; memberCount: number }[];
    expect(view).toEqual([expect.objectContaining({ displayName: "Controllers", role: "controller", mappedBy: "external_id", memberCount: 1 })]);
    expect(h.audits.map((a) => a.operation)).toEqual([
      "admin.scim_settings_changed",
      "admin.scim_group_role_mapped",
      "scim.user_roles_changed",
    ]);
    expect(h.audits[2]?.subjectUserId).toBe(MEMBER);

    const unmapped = await h.call("admin.scim.group_roles.unmap", admin, { match: "external_id", value: "aad-77" });
    expect(unmapped.status).toBe(200);
    expect(h.people.get(MEMBER)?.secondaryRoles).toEqual([]);
    expect(h.ended).toEqual([MEMBER]);
    expect(h.forgotten).toEqual([MEMBER]);
    expect((await h.call("admin.scim.group_roles.unmap", admin, { match: "external_id", value: "aad-77" })).body["error"]).toBe(
      "scim_group_mapping_absent",
    );
  });

  it("maps an outer group, which a person in an inner group gains through nesting (ADR-0592)", async () => {
    const h = harness();
    await h.call("admin.scim.save", admin, { defaultRole: "employee" });
    seedGroup(h, "Inner", null);
    h.groups.state.groups.set("g-Outer", { id: "g-Outer", displayName: "Outer", externalId: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    h.groups.state.children.set("g-Outer", new Set(["g-Inner"]));
    const mapped = await h.call("admin.scim.group_roles.map", admin, { match: "display_name", value: "Outer", role: "controller" });
    expect(mapped.status).toBe(200);
    expect(mapped.body["rolesChanged"]).toBe(1);
    expect(h.people.get(MEMBER)?.secondaryRoles).toEqual(["controller"]);
    const view = mapped.body["groups"] as { displayName: string; parentGroupIds: string[]; childGroupIds: string[]; inheritedRoles: string[] }[];
    expect(view.find((g) => g.displayName === "Inner")).toEqual(
      expect.objectContaining({ parentGroupIds: ["g-Outer"], childGroupIds: [], inheritedRoles: ["controller"] }),
    );
    expect(view.find((g) => g.displayName === "Outer")).toEqual(expect.objectContaining({ childGroupIds: ["g-Inner"], inheritedRoles: [] }));
    const unmapped = await h.call("admin.scim.group_roles.unmap", admin, { match: "display_name", value: "Outer" });
    expect(unmapped.status).toBe(200);
    expect(h.people.get(MEMBER)?.secondaryRoles).toEqual([]);
    expect(h.ended).toEqual([MEMBER]);
  });

  it("holds a mapped role to the default role's three rules", async () => {
    const h = harness();
    await h.call("admin.scim.save", admin, { defaultRole: "employee" });
    const map = (role: string) => h.call("admin.scim.group_roles.map", admin, { match: "display_name", value: "Any", role });
    expect((await map("ghost")).body["error"]).toBe("scim_role_not_declared");
    expect((await map("platform_admin")).body["error"]).toBe("scim_role_platform");
    const narrow = principal(["erp_admin"]);
    expect(
      (await h.call("admin.scim.group_roles.map", narrow, { match: "display_name", value: "Any", role: "controller" })).body["error"],
    ).toBe("scim_role_escalation");
    expect((await h.call("admin.scim.group_roles.map", admin, { match: "group", value: "Any", role: "employee" })).body["error"]).toBe(
      "invalid_request",
    );
    expect(h.groups.state.mappings).toEqual([]);
  });

  it("needs SCIM set up first, and caps the mappings", async () => {
    const h = harness();
    const before = await h.call("admin.scim.group_roles.map", admin, { match: "display_name", value: "A", role: "employee" });
    expect(before.status).toBe(409);
    expect(before.body["error"]).toBe("scim_not_configured");
    await h.call("admin.scim.save", admin, { defaultRole: "employee" });
    for (let i = 0; i < 200; i += 1) {
      h.groups.state.mappings.push({
        id: `m${i.toString()}`,
        match: "display_name",
        value: `G${i.toString()}`,
        role: "employee",
        createdBy: PERSON,
        updatedBy: PERSON,
        createdAt: "x",
        updatedAt: "x",
      });
    }
    const full = await h.call("admin.scim.group_roles.map", admin, { match: "display_name", value: "One more", role: "employee" });
    expect(full.status).toBe(409);
    expect(full.body["error"]).toBe("scim_group_mappings_full");
    // Changing an existing mapping's role is not a new mapping.
    expect((await h.call("admin.scim.group_roles.map", admin, { match: "display_name", value: "G0", role: "controller" })).status).toBe(200);
  });

  it("lists groups and mappings, naming a mapping that can no longer be granted", async () => {
    const h = harness({ rolesFor: async () => new Set(["erp_admin", "employee"]) });
    await h.call("admin.scim.save", principal(["erp_admin", "employee"]), { defaultRole: "employee" });
    h.groups.state.mappings.push({
      id: "m",
      match: "display_name",
      value: "Old",
      role: "retired_role",
      createdBy: PERSON,
      updatedBy: PERSON,
      createdAt: "x",
      updatedAt: "x",
    });
    seedGroup(h, "Old", null);
    const view = await h.call("admin.scim.groups.read", principal(["erp_admin"]));
    expect(view.status).toBe(200);
    expect((view.body["mappings"] as { grantable: boolean; matchedGroups: number }[])[0]).toEqual(
      expect.objectContaining({ grantable: false, matchedGroups: 1 }),
    );
    expect((view.body["groups"] as { roleGrantable: boolean }[])[0]?.roleGrantable).toBe(false);
  });

  it("makes no mapping change it cannot record", async () => {
    const h = harness();
    await h.call("admin.scim.save", admin, { defaultRole: "employee" });
    const failing = harness({
      audit: async () => {
        throw new Error("down");
      },
    });
    failing.groups.state.connected = true;
    const res = await failing.call("admin.scim.group_roles.map", admin, { match: "display_name", value: "A", role: "employee" });
    expect(res.status).toBe(503);
    expect(failing.groups.state.mappings).toEqual([]);
  });
});
