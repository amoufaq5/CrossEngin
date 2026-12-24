import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { memoryScimGroupStore } from "./test-scim-group-fakes.js";
import { GroupGraph, userGroupsOf, type MemberRoles } from "./scim-groups.js";
import type { ScimMember, ScimUserFilter } from "./scim-protocol.js";
import {
  buildScimInterceptor,
  isScimPath,
  type ScimAuditEvent,
  type ScimInterceptorContext,
} from "./scim-route.js";
import {
  mintScimToken,
  ScimUniquenessConflict,
  type ScimConnection,
  type ScimWritePlan,
} from "./scim-store.js";

const TENANT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TENANT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

interface FakeUser {
  id: string;
  email: string;
  displayName: string | null;
  status: string;
}
interface FakeMembership {
  status: string;
  role: string;
  secondary?: string[];
}
interface FakeLink {
  userName: string;
  externalId: string | null;
  givenName: string | null;
  familyName: string | null;
  groupRoles?: string[];
}

/** An in-memory store with the visibility rule and the unique keys the Postgres one has. */
class World {
  users = new Map<string, FakeUser>();
  memberships = new Map<string, FakeMembership>(); // `${tenant}:${user}`
  links = new Map<string, FakeLink>(); // `${tenant}:${user}`
  connections = new Map<string, ScimConnection>();
  audits: ScimAuditEvent[] = [];
  auditFails = false;
  sessionEnds: string[] = [];
  /** The roles the company is served. */
  servedRoles = new Set(["employee", "erp_admin", "platform_admin"]);
  /** The users whose cached session standing the route asked this process to drop. */
  standingForgotten: string[] = [];
  /** Group state for one tenant at a time: the tests below provision groups in company A. */
  groupTenant = TENANT_A;
  readonly groupStore = memoryScimGroupStore({
    visible: (ids) => {
      const out = new Map<string, { linked: boolean; email: string }>();
      for (const id of ids) {
        const m = this.toMember(this.groupTenant, id);
        if (m !== null) out.set(id, { linked: m.linked, email: m.email });
      }
      return out;
    },
    roles: (ids) => {
      const out = new Map<string, MemberRoles>();
      for (const id of ids) {
        const m = this.memberships.get(`${this.groupTenant}:${id}`);
        if (m === undefined) continue;
        const link = this.links.get(`${this.groupTenant}:${id}`);
        out.set(id, {
          primaryRole: m.role,
          secondaryRoles: m.secondary ?? [],
          groupRoles: link?.groupRoles ?? [],
        });
      }
      return out;
    },
    setRoles: (id, roles) => {
      const m = this.memberships.get(`${this.groupTenant}:${id}`)!;
      m.secondary = [...roles.secondaryRoles];
      const link = this.links.get(`${this.groupTenant}:${id}`);
      if (link !== undefined) link.groupRoles = [...roles.groupRoles];
    },
    link: (id, userName) => {
      if (!this.links.has(`${this.groupTenant}:${id}`)) {
        this.links.set(`${this.groupTenant}:${id}`, {
          userName,
          externalId: null,
          givenName: null,
          familyName: null,
        });
      }
    },
    endSessions: (id) => {
      this.sessionEnds.push(id);
    },
  });

  connect(tenantId: string, defaultRole = "employee"): string {
    const minted = mintScimToken(tenantId);
    this.connections.set(tenantId, {
      id: randomUUID(),
      tenantId,
      tokenSha256: minted.sha256,
      tokenIssuedAt: "2026-01-01T00:00:00.000Z",
      tokenRevokedAt: null,
      defaultRole,
      lastUsedAt: null,
      createdBy: "x",
      updatedBy: "x",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    return minted.token;
  }

  addUser(email: string, memberships: Record<string, string> = {}, status = "active"): string {
    const id = randomUUID();
    this.users.set(id, { id, email, displayName: null, status });
    for (const [t, s] of Object.entries(memberships))
      this.memberships.set(`${t}:${id}`, { status: s, role: "manual" });
    return id;
  }

  toMember(tenantId: string, userId: string): ScimMember | null {
    const m = this.memberships.get(`${tenantId}:${userId}`);
    const u = this.users.get(userId);
    if (m === undefined || u === undefined) return null;
    const link = this.links.get(`${tenantId}:${userId}`);
    if (link === undefined && m.status === "revoked") return null;
    return {
      userId,
      email: u.email,
      displayName: u.displayName,
      userStatus: u.status,
      membershipStatus: m.status,
      userName: link?.userName ?? null,
      externalId: link?.externalId ?? null,
      givenName: link?.givenName ?? null,
      familyName: link?.familyName ?? null,
      groupRoles: link?.groupRoles ?? [],
      linked: link !== undefined,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastModified: "2026-01-01T00:00:00.000Z",
    };
  }

  /** The person's groups as the Postgres store reads them (ADR-0602), from the group fake's state. */
  withGroups(member: ScimMember | null, wanted: boolean): ScimMember | null {
    if (member === null || !wanted) return member;
    const st = this.groupStore.state;
    const direct = [...st.members.entries()]
      .filter(([, set]) => set.has(member.userId))
      .map(([gid]) => gid);
    const graph = GroupGraph.of(
      [...st.children.entries()].flatMap(([p, set]) =>
        [...set].map((c) => ({ parentGroupId: p, childGroupId: c })),
      ),
    );
    const names = new Map([...st.groups.values()].map((g) => [g.id, g.displayName]));
    return {
      ...member,
      groups:
        userGroupsOf(new Map([[member.userId, direct]]), graph, names).get(member.userId) ?? [],
    };
  }

  members(tenantId: string, filter: ScimUserFilter | null): ScimMember[] {
    const out: ScimMember[] = [];
    for (const key of this.memberships.keys()) {
      const [t, u] = key.split(":") as [string, string];
      if (t !== tenantId) continue;
      const m = this.toMember(t, u);
      if (m === null) continue;
      if (filter !== null) {
        const v =
          filter.attribute === "userName"
            ? (m.userName ?? m.email)
            : filter.attribute === "externalId"
              ? m.externalId
              : filter.attribute === "email"
                ? m.email
                : m.userId;
        if (v !== filter.value) continue;
      }
      out.push(m);
    }
    return out;
  }

  apply(tenantId: string, plan: ScimWritePlan): { userId: string; activated: boolean } {
    if (plan.kind === "deprovision") {
      const m = this.memberships.get(`${tenantId}:${plan.userId}`);
      const owned = new Set(this.links.get(`${tenantId}:${plan.userId}`)?.groupRoles ?? []);
      if (m !== undefined) m.secondary = (m.secondary ?? []).filter((r) => !owned.has(r));
      for (const set of this.groupStore.state.members.values()) set.delete(plan.userId);
      if (m !== undefined) m.status = "revoked";
      this.links.delete(`${tenantId}:${plan.userId}`);
      return { userId: plan.userId, activated: false };
    }
    const d = plan.desired;
    for (const [key, l] of this.links) {
      if (
        key.startsWith(`${tenantId}:`) &&
        l.userName === d.userName &&
        key !== `${tenantId}:${plan.kind === "adopt" ? plan.userId : ""}`
      ) {
        throw new ScimUniquenessConflict("userName", "taken");
      }
    }
    let userId: string;
    let activated = false;
    if (plan.kind === "create_user") {
      if ([...this.users.values()].some((u) => u.email === d.email))
        throw new ScimUniquenessConflict("email", "taken");
      userId = randomUUID();
      this.users.set(userId, {
        id: userId,
        email: d.email,
        displayName: d.displayName,
        status: "active",
      });
      this.memberships.set(`${tenantId}:${userId}`, {
        status: d.active ? "active" : "revoked",
        role: plan.role,
      });
      activated = d.active;
    } else {
      userId = plan.userId;
      const key = `${tenantId}:${userId}`;
      if (plan.grantRole !== null) {
        this.memberships.set(key, {
          status: d.active ? "active" : "revoked",
          role: plan.grantRole,
        });
        activated = d.active;
      } else {
        const m = this.memberships.get(key)!;
        const to = d.active ? "active" : "revoked";
        if (m.status !== to && !(to === "revoked" && m.status === "revoked")) {
          activated = to === "active";
          m.status = to;
        }
      }
      if (plan.writeUserFields) {
        const u = this.users.get(userId)!;
        u.email = d.email;
        u.displayName = d.displayName;
      }
    }
    this.links.set(`${tenantId}:${userId}`, {
      userName: d.userName,
      externalId: d.externalId,
      givenName: d.givenName,
      familyName: d.familyName,
    });
    return { userId, activated };
  }
}

function harness(over: Partial<ScimInterceptorContext> = {}) {
  const world = new World();
  const status = new Map<string, string>([
    [TENANT_A, "active"],
    [TENANT_B, "active"],
  ]);
  const activated: string[] = [];
  const ctx: ScimInterceptorContext = {
    store: {
      connection: async (t) => world.connections.get(t) ?? null,
      touch: async () => undefined,
      listMembers: async (t, filter, offset, limit, withGroups = true) => {
        const all = world.members(t, filter);
        return {
          total: all.length,
          members: all
            .slice(offset, offset + limit)
            .map((m) => world.withGroups(m, withGroups) as ScimMember),
        };
      },
      member: async (t, u, withGroups = true) => world.withGroups(world.toMember(t, u), withGroups),
      memberByUserName: async (t, n) =>
        world.members(t, { attribute: "userName", value: n })[0] ?? null,
      userByEmail: async (email) => {
        const u = [...world.users.values()].find((x) => x.email === email);
        return u === undefined ? null : { id: u.id, status: u.status };
      },
      membership: async (t, u) => {
        const m = world.memberships.get(`${t}:${u}`);
        return m === undefined ? null : ({ status: m.status } as never);
      },
      apply: async (t, plan) => world.apply(t, plan),
      inGroupTransaction: (t, fn) => world.groupStore.inGroupTransaction(t, fn),
      listGroups: (t, filter, offset, limit, withMembers) =>
        world.groupStore.listGroups(t, filter, offset, limit, withMembers),
      group: (t, id, withMembers) => world.groupStore.group(t, id, withMembers),
    },
    tenantStatus: async (t) => status.get(t) ?? null,
    blocksWrites: (s) => s !== "active",
    blocksReads: (s) => s === "deleted",
    rolesFor: async () => new Set(world.servedRoles),
    platformAuthorityRoles: new Set(["platform_admin"]),
    otherCompanyMemberships: async (userId, tenantId) => {
      const tenants = new Set<string>();
      for (const key of world.memberships.keys()) {
        const [t, u] = key.split(":") as [string, string];
        if (u === userId && t !== tenantId) tenants.add(t);
      }
      return tenants.size;
    },
    audit: async (event) => {
      if (world.auditFails) throw new Error("audit down");
      world.audits.push(event);
    },
    scheme: "https",
    onMembershipActivated: (t) => activated.push(t),
    onSessionsEnded: (u) => world.standingForgotten.push(u),
    ...over,
  };
  const scim = buildScimInterceptor(ctx);
  const call = async (
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
  ): Promise<{
    status: number;
    body: Record<string, unknown> | null;
    headers: Record<string, string>;
  }> => {
    const raw: RawHttpRequest = {
      method,
      url: path,
      headers: {
        host: "api.example.com",
        ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      },
    };
    const res = await scim(
      raw,
      body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)),
    );
    if (res === null) throw new Error("not intercepted");
    return {
      status: res.status,
      headers: res.headers,
      body:
        res.body === null
          ? null
          : (JSON.parse(new TextDecoder().decode(res.body)) as Record<string, unknown>),
    };
  };
  return { world, status, activated, call };
}

const createBody = (userName: string, extra: Record<string, unknown> = {}) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
  userName,
  name: { givenName: "Ada", familyName: "Lovelace" },
  emails: [{ value: userName, type: "work", primary: true }],
  active: true,
  externalId: "ext-ada",
  ...extra,
});

describe("isScimPath", () => {
  it("claims only the SCIM base", () => {
    expect(isScimPath("/scim/v2/Users?filter=x")).toBe(true);
    expect(isScimPath("/scim/v2")).toBe(true);
    expect(isScimPath("/scim/v20/Users")).toBe(false);
    expect(isScimPath("/v1/invoices")).toBe(false);
  });
});

describe("authentication", () => {
  it("refuses no token, a malformed one, a revoked one and another company's", async () => {
    const h = harness();
    const tokenA = h.world.connect(TENANT_A);
    expect((await h.call("GET", "/scim/v2/Users", null)).status).toBe(401);
    expect((await h.call("GET", "/scim/v2/Users", "nonsense")).status).toBe(401);
    // A token shaped for company B but carrying A's secret: the digest covers the whole token.
    const forged = tokenA.replace(TENANT_A, TENANT_B);
    h.world.connect(TENANT_B);
    expect((await h.call("GET", "/scim/v2/Users", forged)).status).toBe(401);
    h.world.connections.set(TENANT_A, { ...h.world.connections.get(TENANT_A)!, tokenSha256: null });
    const res = await h.call("GET", "/scim/v2/Users", tokenA);
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toContain("Bearer");
    expect(res.body?.["schemas"]).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);
  });

  it("sends the limiter's answer instead of the 401 when it has one", async () => {
    const h = harness({ onAuthFailure: () => ({ status: 429, headers: {}, body: null }) });
    expect((await h.call("GET", "/scim/v2/Users", null)).status).toBe(429);
  });

  it("treats a deleted company's token as no token", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    h.status.set(TENANT_A, "deleted");
    expect((await h.call("GET", "/scim/v2/Users", token)).status).toBe(401);
  });
});

describe("the provider's flow", () => {
  it("creates a person, finds them by userName, deactivates and reactivates them, and deletes them", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    // Entra's connection test: a lookup that finds nobody.
    const empty = await h.call(
      "GET",
      `/scim/v2/Users?filter=${encodeURIComponent('userName eq "nobody@example.com"')}`,
      token,
    );
    expect(empty.status).toBe(200);
    expect(empty.body?.["totalResults"]).toBe(0);

    const created = await h.call("POST", "/scim/v2/Users", token, createBody("ada@example.com"));
    expect(created.status).toBe(201);
    const id = created.body?.["id"] as string;
    expect(created.headers["location"]).toBe(`https://api.example.com/scim/v2/Users/${id}`);
    expect(created.body?.["active"]).toBe(true);
    expect(h.world.memberships.get(`${TENANT_A}:${id}`)).toEqual({
      status: "active",
      role: "employee",
    });
    expect(h.activated).toEqual([TENANT_A]);
    expect(h.world.audits.map((a) => a.operation)).toEqual(["scim.user_provisioned"]);

    const found = await h.call(
      "GET",
      `/scim/v2/Users?filter=${encodeURIComponent('userName eq "ADA@example.com"')}`,
      token,
    );
    expect(found.body?.["totalResults"]).toBe(1);

    const off = await h.call("PATCH", `/scim/v2/Users/${id}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "Replace", path: "active", value: "False" }],
    });
    expect(off.status).toBe(200);
    expect(off.body?.["active"]).toBe(false);
    expect(h.world.memberships.get(`${TENANT_A}:${id}`)?.status).toBe("revoked");

    const put = await h.call(
      "PUT",
      `/scim/v2/Users/${id}`,
      token,
      createBody("ada@example.com", { displayName: "Ada King" }),
    );
    expect(put.status).toBe(200);
    expect(put.body?.["active"]).toBe(true);
    expect(put.body?.["displayName"]).toBe("Ada King");

    const deleted = await h.call("DELETE", `/scim/v2/Users/${id}`, token);
    expect(deleted.status).toBe(204);
    expect((await h.call("GET", `/scim/v2/Users/${id}`, token)).status).toBe(404);
    // The person is still a person: deprovisioning revoked this company's membership only.
    expect(h.world.users.has(id)).toBe(true);
    expect(h.world.audits.map((a) => a.operation)).toEqual([
      "scim.user_provisioned",
      "scim.user_deactivated",
      "scim.user_reactivated",
      "scim.user_deprovisioned",
    ]);
  });

  it("a token from company A cannot see or change company B's people", async () => {
    const h = harness();
    const tokenA = h.world.connect(TENANT_A);
    const tokenB = h.world.connect(TENANT_B);
    const created = await h.call("POST", "/scim/v2/Users", tokenB, createBody("bea@example.com"));
    const id = created.body?.["id"] as string;
    expect((await h.call("GET", `/scim/v2/Users/${id}`, tokenA)).status).toBe(404);
    expect(
      (
        await h.call("PATCH", `/scim/v2/Users/${id}`, tokenA, {
          schemas: [PATCH],
          Operations: [{ op: "replace", value: { active: false } }],
        })
      ).status,
    ).toBe(404);
    expect((await h.call("GET", "/scim/v2/Users", tokenA)).body?.["totalResults"]).toBe(0);
  });

  it("refuses a second create of one userName with uniqueness", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    await h.call("POST", "/scim/v2/Users", token, createBody("ada@example.com"));
    const again = await h.call("POST", "/scim/v2/Users", token, createBody("ada@example.com"));
    expect(again.status).toBe(409);
    expect(again.body?.["scimType"]).toBe("uniqueness");
  });

  it("adopts a member the company added by hand, without granting a second membership", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const userId = h.world.addUser("cleo@example.com", { [TENANT_A]: "active" });
    const found = await h.call(
      "GET",
      `/scim/v2/Users?filter=${encodeURIComponent('userName eq "cleo@example.com"')}`,
      token,
    );
    expect(found.body?.["totalResults"]).toBe(1);
    const patched = await h.call("PATCH", `/scim/v2/Users/${userId}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "Add", path: "externalId", value: "cleo-1" }],
    });
    expect(patched.status).toBe(200);
    expect(patched.body?.["externalId"]).toBe("cleo-1");
    expect(h.world.memberships.get(`${TENANT_A}:${userId}`)?.role).toBe("manual");
    expect(h.world.audits.map((a) => a.operation)).toEqual(["scim.user_linked"]);
  });
});

describe("other companies' people", () => {
  it("does not take over an address held by a person in another company", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    h.world.addUser("dana@example.com", { [TENANT_B]: "active" });
    const res = await h.call("POST", "/scim/v2/Users", token, createBody("dana@example.com"));
    expect(res.status).toBe(409);
    expect(res.body?.["scimType"]).toBe("uniqueness");
    expect(h.world.audits).toEqual([]);
  });

  it("links an address no company holds", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const userId = h.world.addUser("eve@example.com", {});
    const res = await h.call("POST", "/scim/v2/Users", token, createBody("eve@example.com"));
    expect(res.status).toBe(201);
    expect(res.body?.["id"]).toBe(userId);
    expect(h.world.memberships.get(`${TENANT_A}:${userId}`)?.role).toBe("employee");
  });

  it("will not rename a person who also belongs to another company, and will still deactivate them", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const userId = h.world.addUser("finn@example.com", {
      [TENANT_A]: "active",
      [TENANT_B]: "active",
    });
    const rename = await h.call("PATCH", `/scim/v2/Users/${userId}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "Replace", path: "displayName", value: "Someone Else" }],
    });
    expect(rename.status).toBe(403);
    expect(h.world.users.get(userId)?.displayName).toBe(null);
    const off = await h.call("PATCH", `/scim/v2/Users/${userId}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    expect(off.status).toBe(200);
    expect(h.world.memberships.get(`${TENANT_B}:${userId}`)?.status).toBe("active");
  });

  it("will not switch on a person the platform operator suspended", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const userId = h.world.addUser("gus@example.com", { [TENANT_A]: "invited" }, "suspended");
    const res = await h.call("PATCH", `/scim/v2/Users/${userId}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "replace", path: "active", value: true }],
    });
    expect(res.status).toBe(403);
  });
});

describe("guards", () => {
  it("refuses to grant a default role the company no longer declares, or a platform role", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A, "gone_role");
    expect(
      (await h.call("POST", "/scim/v2/Users", token, createBody("h@example.com"))).status,
    ).toBe(409);
    const t2 = h.world.connect(TENANT_A, "platform_admin");
    expect((await h.call("POST", "/scim/v2/Users", t2, createBody("h@example.com"))).status).toBe(
      409,
    );
  });

  it("makes no change it cannot record", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    h.world.auditFails = true;
    const res = await h.call("POST", "/scim/v2/Users", token, createBody("i@example.com"));
    expect(res.status).toBe(503);
    expect(h.world.users.size).toBe(0);
  });

  it("refuses writes for a read-only company and still answers reads", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    h.status.set(TENANT_A, "suspended");
    expect(
      (await h.call("POST", "/scim/v2/Users", token, createBody("j@example.com"))).status,
    ).toBe(403);
    expect((await h.call("GET", "/scim/v2/Users", token)).status).toBe(200);
  });

  it("answers unknown endpoints with a SCIM 404, and a bad filter with invalidFilter", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    expect((await h.call("GET", "/scim/v2/Bulk", token)).status).toBe(404);
    const bad = await h.call(
      "GET",
      `/scim/v2/Users?filter=${encodeURIComponent('userName co "a"')}`,
      token,
    );
    expect(bad.body?.["scimType"]).toBe("invalidFilter");
  });

  it("serves the discovery documents", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    expect((await h.call("GET", "/scim/v2/ServiceProviderConfig", token)).body?.["patch"]).toEqual({
      supported: true,
    });
    expect((await h.call("GET", "/scim/v2/ResourceTypes", token)).body?.["totalResults"]).toBe(2);
    expect((await h.call("GET", "/scim/v2/Schemas", token)).body?.["totalResults"]).toBe(2);
    expect((await h.call("GET", "/scim/v2/ResourceTypes/Group", token)).body?.["endpoint"]).toBe(
      "/Groups",
    );
    expect(
      (await h.call("GET", "/scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:Group", token))
        .body?.["name"],
    ).toBe("Group");
    expect((await h.call("POST", "/scim/v2/ServiceProviderConfig", token, {})).status).toBe(405);
  });
});

describe("a malformed path", () => {
  it("is a SCIM 404, not a 500", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    expect((await h.call("GET", "/scim/v2/Users/%E0%A4%A", token)).status).toBe(404);
  });
});

describe("groups (ADR-0580)", () => {
  const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
  const map = (
    h: ReturnType<typeof harness>,
    match: "external_id" | "display_name",
    value: string,
    role: string,
  ): void => {
    h.world.groupStore.state.mappings.push({
      id: `m-${value}`,
      match,
      value,
      role,
      createdBy: "admin",
      updatedBy: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      removingSince: null,
    });
  };
  const provisioned = async (
    h: ReturnType<typeof harness>,
    token: string,
    email: string,
  ): Promise<string> => {
    const res = await h.call(
      "POST",
      "/scim/v2/Users",
      token,
      createBody(email, { externalId: `ext-${email}` }),
    );
    expect(res.status).toBe(201);
    return res.body?.["id"] as string;
  };
  const secondary = (h: ReturnType<typeof harness>, userId: string): string[] =>
    h.world.memberships.get(`${TENANT_A}:${userId}`)?.secondary ?? [];

  it("follows Entra ID's sequence: look up, create, add and remove members, and the mapped role follows", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "display_name", "Finance", "erp_admin");
    const ada = await provisioned(h, token, "ada@example.com");

    const lookup = await h.call(
      "GET",
      `/scim/v2/Groups?excludedAttributes=members&filter=${encodeURIComponent('displayName eq "Finance"')}`,
      token,
    );
    expect(lookup.body?.["totalResults"]).toBe(0);
    const created = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "Finance",
      externalId: "aad-1",
    });
    expect(created.status).toBe(201);
    expect(created.headers["location"]).toContain("/scim/v2/Groups/");
    const groupId = created.body?.["id"] as string;

    const add = await h.call("PATCH", `/scim/v2/Groups/${groupId}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "Add", path: "members", value: [{ value: ada }] }],
    });
    expect(add.status).toBe(204);
    expect(secondary(h, ada)).toEqual(["erp_admin"]);
    expect(h.world.links.get(`${TENANT_A}:${ada}`)?.groupRoles).toEqual(["erp_admin"]);
    expect(h.world.memberships.get(`${TENANT_A}:${ada}`)?.role).toBe("employee");
    const roleRow = h.world.audits.find((a) => a.operation === "scim.user_roles_changed");
    expect(roleRow?.userId).toBe(ada);
    expect(roleRow?.after["added"]).toEqual(["erp_admin"]);

    const found = await h.call("GET", `/scim/v2/Groups/${groupId}`, token);
    expect((found.body?.["members"] as { value: string }[]).map((m) => m.value)).toEqual([ada]);
    const lean = await h.call(
      "GET",
      `/scim/v2/Groups/${groupId}?excludedAttributes=members`,
      token,
    );
    expect(lean.body?.["members"]).toBeUndefined();

    const remove = await h.call("PATCH", `/scim/v2/Groups/${groupId}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "Remove", path: "members", value: [{ value: ada }] }],
    });
    expect(remove.status).toBe(204);
    expect(secondary(h, ada)).toEqual([]);
    // A role taken away ends the person's sessions, so it stops working at the next request.
    expect(h.world.sessionEnds).toEqual([ada]);
    // And this process's cached standing goes with it, so the old session stops here at once.
    expect(h.world.standingForgotten).toEqual([ada]);
  });

  it("follows Okta's sequence: create with members, remove by filter path, rename, replace and delete", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "display_name", "Sales", "erp_admin");
    const bob = await provisioned(h, token, "bob@example.com");
    const cy = await provisioned(h, token, "cy@example.com");
    const created = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "Sales",
      members: [{ value: bob, display: "bob" }, { value: cy }],
    });
    expect(created.status).toBe(201);
    const id = created.body?.["id"] as string;
    expect(secondary(h, bob)).toEqual(["erp_admin"]);
    expect(secondary(h, cy)).toEqual(["erp_admin"]);

    expect(
      (
        await h.call("PATCH", `/scim/v2/Groups/${id}`, token, {
          schemas: [PATCH],
          Operations: [{ op: "remove", path: `members[value eq "${cy}"]` }],
        })
      ).status,
    ).toBe(204);
    expect(secondary(h, cy)).toEqual([]);

    // A path-less rename: the group no longer matches the display-name mapping, so its role goes.
    await h.call("PATCH", `/scim/v2/Groups/${id}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { id, displayName: "Sales EMEA" } }],
    });
    expect(secondary(h, bob)).toEqual([]);

    const put = await h.call("PUT", `/scim/v2/Groups/${id}`, token, {
      schemas: [GROUP],
      displayName: "Sales",
      members: [{ value: cy }],
    });
    expect(put.status).toBe(200);
    expect(secondary(h, cy)).toEqual(["erp_admin"]);
    expect(secondary(h, bob)).toEqual([]);

    expect((await h.call("DELETE", `/scim/v2/Groups/${id}`, token)).status).toBe(204);
    expect(secondary(h, cy)).toEqual([]);
    expect((await h.call("GET", `/scim/v2/Groups/${id}`, token)).status).toBe(404);
  });

  it("keeps a role while any group maps to it, and never takes a role granted by hand", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "external_id", "g-a", "erp_admin");
    map(h, "external_id", "g-b", "erp_admin");
    const dee = await provisioned(h, token, "dee@example.com");
    const a = (
      await h.call("POST", "/scim/v2/Groups", token, {
        schemas: [GROUP],
        displayName: "A",
        externalId: "g-a",
        members: [{ value: dee }],
      })
    ).body?.["id"] as string;
    const b = (
      await h.call("POST", "/scim/v2/Groups", token, {
        schemas: [GROUP],
        displayName: "B",
        externalId: "g-b",
        members: [{ value: dee }],
      })
    ).body?.["id"] as string;
    expect(secondary(h, dee)).toEqual(["erp_admin"]);
    await h.call("DELETE", `/scim/v2/Groups/${a}`, token);
    expect(secondary(h, dee)).toEqual(["erp_admin"]);
    await h.call("DELETE", `/scim/v2/Groups/${b}`, token);
    expect(secondary(h, dee)).toEqual([]);

    // A role an operator granted by hand stays when the person leaves the group that also grants it.
    h.world.memberships.get(`${TENANT_A}:${dee}`)!.secondary = ["erp_admin"];
    const c = (
      await h.call("POST", "/scim/v2/Groups", token, {
        schemas: [GROUP],
        displayName: "C",
        externalId: "g-a",
        members: [{ value: dee }],
      })
    ).body?.["id"] as string;
    expect(h.world.links.get(`${TENANT_A}:${dee}`)?.groupRoles).toEqual([]);
    await h.call("DELETE", `/scim/v2/Groups/${c}`, token);
    expect(secondary(h, dee)).toEqual(["erp_admin"]);
  });

  it("prefers an externalId mapping over a displayName mapping, and grants no platform role", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "display_name", "Ops", "employee");
    map(h, "external_id", "x-ops", "erp_admin");
    map(h, "display_name", "Root", "platform_admin");
    const eve = await provisioned(h, token, "eve2@example.com");
    h.world.memberships.get(`${TENANT_A}:${eve}`)!.role = "viewer";
    await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "Ops",
      externalId: "x-ops",
      members: [{ value: eve }],
    });
    await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "Root",
      members: [{ value: eve }],
    });
    expect(secondary(h, eve)).toEqual(["erp_admin"]);
  });

  it("refuses an unknown member, a group that is not this company's and a taken display name, writing nothing", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const unknown = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "X",
      members: [{ value: "99999999-9999-4999-8999-999999999999" }],
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body?.["scimType"]).toBe("invalidValue");
    const nested = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "X",
      members: [{ value: "99999999-9999-4999-8999-999999999999", type: "Group" }],
    });
    expect(nested.status).toBe(400);
    expect(h.world.groupStore.state.groups.size).toBe(0);
    expect(
      (await h.call("POST", "/scim/v2/Groups", token, { schemas: [GROUP], displayName: "Dup" }))
        .status,
    ).toBe(201);
    const dup = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "Dup",
    });
    expect(dup.status).toBe(409);
    expect(dup.body?.["scimType"]).toBe("uniqueness");
    expect(
      (
        await h.call(
          "GET",
          `/scim/v2/Groups?filter=${encodeURIComponent('displayName co "D"')}`,
          token,
        )
      ).body?.["scimType"],
    ).toBe("invalidFilter");
  });

  it("makes no group change it cannot record", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    h.world.auditFails = true;
    const res = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "Quiet",
    });
    expect(res.status).toBe(503);
    expect(h.world.groupStore.state.groups.size).toBe(0);
  });

  it("adopts a member the company added by hand when the provider puts them in a group", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "display_name", "Hand", "erp_admin");
    const fay = h.world.addUser("fay@example.com", { [TENANT_A]: "active" });
    await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "Hand",
      members: [{ value: fay }],
    });
    expect(h.world.links.get(`${TENANT_A}:${fay}`)?.userName).toBe("fay@example.com");
    expect(secondary(h, fay)).toEqual(["erp_admin"]);
  });

  it("takes a deleted person out of every group and drops the roles groups gave them", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "display_name", "Gone", "erp_admin");
    const gil = await provisioned(h, token, "gil@example.com");
    const id = (
      await h.call("POST", "/scim/v2/Groups", token, {
        schemas: [GROUP],
        displayName: "Gone",
        members: [{ value: gil }],
      })
    ).body?.["id"] as string;
    expect((await h.call("DELETE", `/scim/v2/Users/${gil}`, token)).status).toBe(204);
    expect(secondary(h, gil)).toEqual([]);
    expect(h.world.groupStore.state.members.get(id)?.has(gil)).toBe(false);
    const deprovisioned = h.world.audits.find((a) => a.operation === "scim.user_deprovisioned");
    expect(deprovisioned?.after["rolesRemoved"]).toEqual(["erp_admin"]);
  });
  /* ------------------------------------------------------------------ nested groups (ADR-0592) */

  const newGroup = async (
    h: ReturnType<typeof harness>,
    token: string,
    body: Record<string, unknown>,
  ): Promise<string> => {
    const res = await h.call("POST", "/scim/v2/Groups", token, { schemas: [GROUP], ...body });
    expect(res.status).toBe(201);
    return res.body?.["id"] as string;
  };

  it("takes Entra ID's untyped group member as a nested group, serves it back typed, and grants through it", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "external_id", "aad-finance", "erp_admin");
    const ada = await provisioned(h, token, "ada-n@example.com");
    const inner = await newGroup(h, token, {
      displayName: "AP clerks",
      externalId: "aad-ap",
      members: [{ value: ada }],
    });
    const outer = await newGroup(h, token, { displayName: "Finance", externalId: "aad-finance" });
    expect(secondary(h, ada)).toEqual([]);

    // Entra: capitalised Add with a member that carries no type.
    const add = await h.call("PATCH", `/scim/v2/Groups/${outer}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "Add", path: "members", value: [{ value: inner }] }],
    });
    expect(add.status).toBe(204);
    expect(secondary(h, ada)).toEqual(["erp_admin"]);
    const changed = h.world.audits.filter((a) => a.operation === "scim.user_roles_changed");
    expect(changed.at(-1)?.userId).toBe(ada);
    expect(
      h.world.audits.find((a) => a.operation === "scim.group_updated")?.after["groupsAdded"],
    ).toBe(1);

    const got = await h.call("GET", `/scim/v2/Groups/${outer}`, token);
    expect(got.body?.["members"]).toEqual([
      { value: inner, $ref: `https://api.example.com/scim/v2/Groups/${inner}`, type: "Group" },
    ]);

    // Entra: Remove with the same value list revokes what the link gave and ends the session.
    const remove = await h.call("PATCH", `/scim/v2/Groups/${outer}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "Remove", path: "members", value: [{ value: inner }] }],
    });
    expect(remove.status).toBe(204);
    expect(secondary(h, ada)).toEqual([]);
    expect(h.world.sessionEnds).toEqual([ada]);
  });

  it("follows Okta's shapes: a typed Group member, removal by filter path, and a PUT that drops the nested group", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "display_name", "Engineering", "erp_admin");
    const bo = await provisioned(h, token, "bo-n@example.com");
    const cy = await provisioned(h, token, "cy-n@example.com");
    const backend = await newGroup(h, token, { displayName: "Backend", members: [{ value: bo }] });
    const eng = await newGroup(h, token, {
      displayName: "Engineering",
      members: [
        { value: cy, type: "User" },
        { value: backend, type: "Group", display: "Backend" },
      ],
    });
    expect(secondary(h, bo)).toEqual(["erp_admin"]);
    expect(secondary(h, cy)).toEqual(["erp_admin"]);

    const removed = await h.call("PATCH", `/scim/v2/Groups/${eng}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "remove", path: `members[value eq "${backend}"]` }],
    });
    expect(removed.status).toBe(204);
    expect(secondary(h, bo)).toEqual([]);
    expect(secondary(h, cy)).toEqual(["erp_admin"]);

    // Okta's add by value, then a full PUT naming only the person: the nested group goes, and its role.
    await h.call("PATCH", `/scim/v2/Groups/${eng}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "add", path: "members", value: [{ value: backend }] }],
    });
    expect(secondary(h, bo)).toEqual(["erp_admin"]);
    const put = await h.call("PUT", `/scim/v2/Groups/${eng}`, token, {
      schemas: [GROUP],
      displayName: "Engineering",
      members: [{ value: cy }],
    });
    expect(put.status).toBe(200);
    expect(put.body?.["members"]).toEqual([
      { value: cy, $ref: `https://api.example.com/scim/v2/Users/${cy}`, type: "User" },
    ]);
    expect(secondary(h, bo)).toEqual([]);
  });

  it("grants every role up a chain, and deleting a group in the middle revokes what it carried down", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "display_name", "Top", "erp_admin");
    map(h, "display_name", "Middle", "employee_lead");
    h.world.servedRoles.add("employee_lead");
    const di = await provisioned(h, token, "di-n@example.com");
    const bottom = await newGroup(h, token, { displayName: "Bottom", members: [{ value: di }] });
    const middle = await newGroup(h, token, {
      displayName: "Middle",
      members: [{ value: bottom }],
    });
    await newGroup(h, token, { displayName: "Top", members: [{ value: middle }] });
    expect([...secondary(h, di)].sort()).toEqual(["employee_lead", "erp_admin"]);
    expect((await h.call("DELETE", `/scim/v2/Groups/${middle}`, token)).status).toBe(204);
    expect(secondary(h, di)).toEqual([]);
  });

  it("keeps a role a person also holds through another path when one path is removed", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    map(h, "display_name", "Outer", "erp_admin");
    const ed = await provisioned(h, token, "ed-n@example.com");
    const a = await newGroup(h, token, { displayName: "PathA", members: [{ value: ed }] });
    const b = await newGroup(h, token, { displayName: "PathB", members: [{ value: ed }] });
    const outer = await newGroup(h, token, {
      displayName: "Outer",
      members: [{ value: a }, { value: b }],
    });
    expect(secondary(h, ed)).toEqual(["erp_admin"]);
    await h.call("PATCH", `/scim/v2/Groups/${outer}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "remove", path: `members[value eq "${a}"]` }],
    });
    expect(secondary(h, ed)).toEqual(["erp_admin"]);
    expect(h.world.sessionEnds).toEqual([]);
  });

  it("refuses a cycle and a chain past the depth bound by name, writing nothing", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const a = await newGroup(h, token, { displayName: "A" });
    const b = await newGroup(h, token, { displayName: "B", members: [{ value: a }] });
    const self = await h.call("PATCH", `/scim/v2/Groups/${a}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "add", path: "members", value: [{ value: a }] }],
    });
    expect(self.status).toBe(400);
    expect(self.body?.["detail"]).toMatch(/cycle/);
    const loop = await h.call("PATCH", `/scim/v2/Groups/${a}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "Add", path: "members", value: [{ value: b, type: "Group" }] }],
    });
    expect(loop.status).toBe(400);
    expect(loop.body?.["scimType"]).toBe("invalidValue");
    expect(loop.body?.["detail"]).toMatch(/cycle/);
    expect(h.world.groupStore.state.children.get(a)?.size ?? 0).toBe(0);

    // A chain: g0 > g1 > … ; one link past the bound is refused.
    const ids: string[] = [];
    for (let i = 0; i <= 8; i++) {
      ids.push(
        await newGroup(h, token, {
          displayName: `chain-${i.toString()}`,
          members: i === 0 ? [] : [{ value: ids[i - 1] }],
        }),
      );
    }
    const tooDeep = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "chain-9",
      members: [{ value: ids[8] }],
    });
    expect(tooDeep.status).toBe(400);
    expect(tooDeep.body?.["detail"]).toMatch(/too deep/);
    expect(
      (
        await h.call(
          "GET",
          `/scim/v2/Groups?filter=${encodeURIComponent('displayName eq "chain-9"')}`,
          token,
        )
      ).body?.["totalResults"],
    ).toBe(0);
  });

  it("refuses a member typed as Group that is not one of this company's groups", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const ada = await provisioned(h, token, "ada-x@example.com");
    // A person's id named as a Group is not a group here.
    const res = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "Mixed",
      members: [{ value: ada, type: "Group" }],
    });
    expect(res.status).toBe(400);
    expect(res.body?.["detail"]).toMatch(/no such group in this company/);
    expect(h.world.groupStore.state.groups.size).toBe(0);
  });
  it("serves a person's groups on the User, direct and indirect, and leaves them out when excluded (ADR-0602)", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const ada = await provisioned(h, token, "ada-g@example.com");
    const inner = await newGroup(h, token, { displayName: "Inner", members: [{ value: ada }] });
    const outer = await newGroup(h, token, {
      displayName: "Outer",
      members: [{ value: inner, type: "Group" }],
    });
    const user = await h.call("GET", `/scim/v2/Users/${ada}`, token);
    expect(user.body?.["groups"]).toEqual([
      {
        value: inner,
        $ref: `https://api.example.com/scim/v2/Groups/${inner}`,
        display: "Inner",
        type: "direct",
      },
      {
        value: outer,
        $ref: `https://api.example.com/scim/v2/Groups/${outer}`,
        display: "Outer",
        type: "indirect",
      },
    ]);
    const listed = await h.call(
      "GET",
      `/scim/v2/Users?filter=${encodeURIComponent('userName eq "ada-g@example.com"')}`,
      token,
    );
    expect(
      ((listed.body?.["Resources"] as Record<string, unknown>[])[0]?.["groups"] as unknown[])
        .length,
    ).toBe(2);
    expect(
      (await h.call("GET", `/scim/v2/Users/${ada}?excludedAttributes=groups`, token)).body?.[
        "groups"
      ],
    ).toBeUndefined();
    expect(
      (await h.call("GET", `/scim/v2/Users/${ada}?attributes=userName`, token)).body?.["groups"],
    ).toBeUndefined();
    // Read-only: a write to it is `mutability`, and a PUT carrying it is ignored.
    const write = await h.call("PATCH", `/scim/v2/Users/${ada}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "add", path: "groups", value: [{ value: outer }] }],
    });
    expect(write.status).toBe(400);
    expect(write.body?.["scimType"]).toBe("mutability");
    const schema = await h.call(
      "GET",
      "/scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:User",
      token,
    );
    const attr = (schema.body?.["attributes"] as { name: string; mutability: string }[]).find(
      (a) => a.name === "groups",
    );
    expect(attr?.mutability).toBe("readOnly");
  });

  it("matches and keeps display names unique ignoring case (ADR-0602)", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    await newGroup(h, token, { displayName: "Finance" });
    const found = await h.call(
      "GET",
      `/scim/v2/Groups?filter=${encodeURIComponent('displayName eq "FINANCE"')}`,
      token,
    );
    expect(found.body?.["totalResults"]).toBe(1);
    const twin = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "finance",
    });
    expect(twin.status).toBe(409);
    expect(twin.body?.["scimType"]).toBe("uniqueness");
  });

  it("resolves a member with an unrecognised type by id, a person first, and refuses an id that is neither (ADR-0602)", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const ada = await provisioned(h, token, "ada-t@example.com");
    const inner = await newGroup(h, token, { displayName: "Inner T" });
    const outer = await h.call("POST", "/scim/v2/Groups", token, {
      schemas: [GROUP],
      displayName: "Outer T",
      members: [
        { value: ada, type: "Person" },
        { value: inner, type: "OrgUnit" },
      ],
    });
    expect(outer.status).toBe(201);
    const members = outer.body?.["members"] as { value: string; type: string }[];
    expect(members.map((m) => [m.value, m.type])).toEqual([
      [ada, "User"],
      [inner, "Group"],
    ]);
    const neither = await h.call(
      "PATCH",
      `/scim/v2/Groups/${outer.body?.["id"] as string}`,
      token,
      {
        schemas: [PATCH],
        Operations: [
          { op: "add", path: "members", value: [{ value: randomUUID(), type: "Device" }] },
        ],
      },
    );
    expect(neither.status).toBe(400);
    expect(neither.body?.["detail"]).toMatch(/no such user or group/);
  });
});
