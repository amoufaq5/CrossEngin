import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import type { ScimMember, ScimUserFilter } from "./scim-protocol.js";
import { buildScimInterceptor, isScimPath, type ScimAuditEvent, type ScimInterceptorContext } from "./scim-route.js";
import { mintScimToken, ScimUniquenessConflict, type ScimConnection, type ScimWritePlan } from "./scim-store.js";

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
}
interface FakeLink {
  userName: string;
  externalId: string | null;
  givenName: string | null;
  familyName: string | null;
}

/** An in-memory store with the visibility rule and the unique keys the Postgres one has. */
class World {
  users = new Map<string, FakeUser>();
  memberships = new Map<string, FakeMembership>(); // `${tenant}:${user}`
  links = new Map<string, FakeLink>(); // `${tenant}:${user}`
  connections = new Map<string, ScimConnection>();
  audits: ScimAuditEvent[] = [];
  auditFails = false;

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
    for (const [t, s] of Object.entries(memberships)) this.memberships.set(`${t}:${id}`, { status: s, role: "manual" });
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
      linked: link !== undefined,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastModified: "2026-01-01T00:00:00.000Z",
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
      if (m !== undefined) m.status = "revoked";
      this.links.delete(`${tenantId}:${plan.userId}`);
      return { userId: plan.userId, activated: false };
    }
    const d = plan.desired;
    for (const [key, l] of this.links) {
      if (key.startsWith(`${tenantId}:`) && l.userName === d.userName && key !== `${tenantId}:${plan.kind === "adopt" ? plan.userId : ""}`) {
        throw new ScimUniquenessConflict("userName", "taken");
      }
    }
    let userId: string;
    let activated = false;
    if (plan.kind === "create_user") {
      if ([...this.users.values()].some((u) => u.email === d.email)) throw new ScimUniquenessConflict("email", "taken");
      userId = randomUUID();
      this.users.set(userId, { id: userId, email: d.email, displayName: d.displayName, status: "active" });
      this.memberships.set(`${tenantId}:${userId}`, { status: d.active ? "active" : "revoked", role: plan.role });
      activated = d.active;
    } else {
      userId = plan.userId;
      const key = `${tenantId}:${userId}`;
      if (plan.grantRole !== null) {
        this.memberships.set(key, { status: d.active ? "active" : "revoked", role: plan.grantRole });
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
      listMembers: async (t, filter, offset, limit) => {
        const all = world.members(t, filter);
        return { total: all.length, members: all.slice(offset, offset + limit) };
      },
      member: async (t, u) => world.toMember(t, u),
      memberByUserName: async (t, n) => world.members(t, { attribute: "userName", value: n })[0] ?? null,
      userByEmail: async (email) => {
        const u = [...world.users.values()].find((x) => x.email === email);
        return u === undefined ? null : { id: u.id, status: u.status };
      },
      membership: async (t, u) => {
        const m = world.memberships.get(`${t}:${u}`);
        return m === undefined ? null : ({ status: m.status } as never);
      },
      apply: async (t, plan) => world.apply(t, plan),
    },
    tenantStatus: async (t) => status.get(t) ?? null,
    blocksWrites: (s) => s !== "active",
    blocksReads: (s) => s === "deleted",
    rolesFor: async () => new Set(["employee", "erp_admin", "platform_admin"]),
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
    ...over,
  };
  const scim = buildScimInterceptor(ctx);
  const call = async (
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> | null; headers: Record<string, string> }> => {
    const raw: RawHttpRequest = {
      method,
      url: path,
      headers: { host: "api.example.com", ...(token !== null ? { authorization: `Bearer ${token}` } : {}) },
    };
    const res = await scim(raw, body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)));
    if (res === null) throw new Error("not intercepted");
    return {
      status: res.status,
      headers: res.headers,
      body: res.body === null ? null : (JSON.parse(new TextDecoder().decode(res.body)) as Record<string, unknown>),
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
    const empty = await h.call("GET", `/scim/v2/Users?filter=${encodeURIComponent('userName eq "nobody@example.com"')}`, token);
    expect(empty.status).toBe(200);
    expect(empty.body?.["totalResults"]).toBe(0);

    const created = await h.call("POST", "/scim/v2/Users", token, createBody("ada@example.com"));
    expect(created.status).toBe(201);
    const id = created.body?.["id"] as string;
    expect(created.headers["location"]).toBe(`https://api.example.com/scim/v2/Users/${id}`);
    expect(created.body?.["active"]).toBe(true);
    expect(h.world.memberships.get(`${TENANT_A}:${id}`)).toEqual({ status: "active", role: "employee" });
    expect(h.activated).toEqual([TENANT_A]);
    expect(h.world.audits.map((a) => a.operation)).toEqual(["scim.user_provisioned"]);

    const found = await h.call("GET", `/scim/v2/Users?filter=${encodeURIComponent('userName eq "ADA@example.com"')}`, token);
    expect(found.body?.["totalResults"]).toBe(1);

    const off = await h.call("PATCH", `/scim/v2/Users/${id}`, token, {
      schemas: [PATCH],
      Operations: [{ op: "Replace", path: "active", value: "False" }],
    });
    expect(off.status).toBe(200);
    expect(off.body?.["active"]).toBe(false);
    expect(h.world.memberships.get(`${TENANT_A}:${id}`)?.status).toBe("revoked");

    const put = await h.call("PUT", `/scim/v2/Users/${id}`, token, createBody("ada@example.com", { displayName: "Ada King" }));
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
      (await h.call("PATCH", `/scim/v2/Users/${id}`, tokenA, { schemas: [PATCH], Operations: [{ op: "replace", value: { active: false } }] }))
        .status,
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
    const found = await h.call("GET", `/scim/v2/Users?filter=${encodeURIComponent('userName eq "cleo@example.com"')}`, token);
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
    const userId = h.world.addUser("finn@example.com", { [TENANT_A]: "active", [TENANT_B]: "active" });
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
    expect((await h.call("POST", "/scim/v2/Users", token, createBody("h@example.com"))).status).toBe(409);
    const t2 = h.world.connect(TENANT_A, "platform_admin");
    expect((await h.call("POST", "/scim/v2/Users", t2, createBody("h@example.com"))).status).toBe(409);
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
    expect((await h.call("POST", "/scim/v2/Users", token, createBody("j@example.com"))).status).toBe(403);
    expect((await h.call("GET", "/scim/v2/Users", token)).status).toBe(200);
  });

  it("answers groups and unknown endpoints with a SCIM 404, and a bad filter with invalidFilter", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    const groups = await h.call("GET", "/scim/v2/Groups", token);
    expect(groups.status).toBe(404);
    expect(String(groups.body?.["detail"])).toContain("groups are not provisioned");
    const bad = await h.call("GET", `/scim/v2/Users?filter=${encodeURIComponent('userName co "a"')}`, token);
    expect(bad.body?.["scimType"]).toBe("invalidFilter");
  });

  it("serves the discovery documents", async () => {
    const h = harness();
    const token = h.world.connect(TENANT_A);
    expect((await h.call("GET", "/scim/v2/ServiceProviderConfig", token)).body?.["patch"]).toEqual({ supported: true });
    expect((await h.call("GET", "/scim/v2/ResourceTypes", token)).body?.["totalResults"]).toBe(1);
    expect((await h.call("GET", "/scim/v2/Schemas", token)).body?.["totalResults"]).toBe(1);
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
