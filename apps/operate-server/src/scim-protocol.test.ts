import { describe, expect, it } from "vitest";

import {
  applyScimPatch,
  desiredFromMember,
  memberIsActive,
  readPage,
  readUserBody,
  readUserFilter,
  renderScimUser,
  scimBoolean,
  scimErrorBody,
  serviceProviderConfig,
  userGroupsExcluded,
  userLevelChanges,
  userSchema,
  type ScimDesired,
  type ScimMember,
} from "./scim-protocol.js";

const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

const member = (over: Partial<ScimMember> = {}): ScimMember => ({
  userId: "11111111-1111-4111-8111-111111111111",
  email: "ada@example.com",
  displayName: "Ada Lovelace",
  userStatus: "active",
  membershipStatus: "active",
  userName: "ada@example.com",
  externalId: "ext-1",
  givenName: "Ada",
  familyName: "Lovelace",
  groupRoles: [],
  linked: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastModified: "2026-01-02T00:00:00.000Z",
  ...over,
});

const isError = (v: unknown): v is { status: number; scimType: string | null } =>
  typeof v === "object" && v !== null && "status" in v && "detail" in v;

describe("readUserBody", () => {
  it("reads Entra's create body, taking the address from the work email", () => {
    const out = readUserBody({
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: "Ada@Example.com",
      externalId: "ada",
      name: { givenName: "Ada", familyName: "Lovelace" },
      emails: [{ value: "ADA.L@example.com", type: "work", primary: true }],
      active: true,
      title: "Engineer",
    });
    expect(out).toEqual({
      userName: "ada@example.com",
      email: "ada.l@example.com",
      displayName: "Ada Lovelace",
      givenName: "Ada",
      familyName: "Lovelace",
      externalId: "ada",
      active: true,
    });
  });

  it("falls back to a userName that is an address, and defaults active to true", () => {
    const out = readUserBody({ userName: "bob@example.com" });
    expect(isError(out)).toBe(false);
    if (isError(out)) return;
    expect(out.email).toBe("bob@example.com");
    expect(out.active).toBe(true);
  });

  it("refuses a user with no address at all", () => {
    const out = readUserBody({ userName: "bob" });
    expect(isError(out) && out.scimType).toBe("invalidValue");
  });

  it("refuses a missing userName and a non-boolean active", () => {
    expect(isError(readUserBody({ emails: [{ value: "a@b.co" }] }))).toBe(true);
    expect(isError(readUserBody({ userName: "a@b.co", active: "maybe" }))).toBe(true);
  });

  it("accepts Entra's string booleans", () => {
    const out = readUserBody({ userName: "a@b.co", active: "False" });
    expect(!isError(out) && out.active).toBe(false);
  });
});

describe("applyScimPatch", () => {
  const current: ScimDesired = desiredFromMember(member());

  it("applies Entra's capitalised per-attribute ops, including a string boolean", () => {
    const out = applyScimPatch(current, {
      schemas: [PATCH],
      Operations: [
        { op: "Replace", path: "active", value: "False" },
        { op: "Add", path: "displayName", value: "Ada King" },
        { op: "Replace", path: 'emails[type eq "work"].value', value: "ada.king@example.com" },
        { op: "Replace", path: "name.familyName", value: "King" },
        { op: "Add", path: "title", value: "ignored" },
        {
          op: "Add",
          path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department",
          value: "x",
        },
      ],
    });
    expect(out).toEqual({
      ...current,
      active: false,
      displayName: "Ada King",
      email: "ada.king@example.com",
      familyName: "King",
    });
  });

  it("applies Okta's path-less replace", () => {
    const out = applyScimPatch(current, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    expect(!isError(out) && out.active).toBe(false);
  });

  it("removes externalId and refuses removing userName", () => {
    const removed = applyScimPatch(current, {
      schemas: [PATCH],
      Operations: [{ op: "remove", path: "externalId" }],
    });
    expect(!isError(removed) && removed.externalId).toBe(null);
    const refused = applyScimPatch(current, {
      schemas: [PATCH],
      Operations: [{ op: "remove", path: "userName" }],
    });
    expect(isError(refused) && refused.scimType).toBe("mutability");
  });

  it("refuses a body without the PatchOp schema, an unknown op and a malformed path", () => {
    expect(
      isError(
        applyScimPatch(current, { Operations: [{ op: "add", path: "active", value: true }] }),
      ),
    ).toBe(true);
    expect(
      isError(
        applyScimPatch(current, { schemas: [PATCH], Operations: [{ op: "move", path: "active" }] }),
      ),
    ).toBe(true);
    const bad = applyScimPatch(current, {
      schemas: [PATCH],
      Operations: [{ op: "add", path: "a b c", value: 1 }],
    });
    expect(isError(bad) && bad.scimType).toBe("invalidPath");
  });
});

describe("readUserFilter", () => {
  it("reads the lookups providers send", () => {
    expect(readUserFilter('userName eq "Ada@Example.com"')).toEqual({
      attribute: "userName",
      value: "ada@example.com",
    });
    expect(readUserFilter('externalId eq "Ab-1"')).toEqual({
      attribute: "externalId",
      value: "Ab-1",
    });
    expect(readUserFilter('emails[type eq "work"].value eq "A@b.co"')).toEqual({
      attribute: "email",
      value: "a@b.co",
    });
    expect(readUserFilter('id eq "not-a-uuid"')).toEqual({ attribute: "id", value: "" });
    expect(readUserFilter(null)).toBe(null);
  });

  it("refuses compound filters and other operators rather than ignoring them", () => {
    for (const f of [
      'userName eq "a" and active eq true',
      'userName co "a"',
      'title eq "x"',
      'userName eq "a" or userName eq "b"',
    ]) {
      const out = readUserFilter(f);
      expect(isError(out) && out.scimType, f).toBe("invalidFilter");
    }
  });
});

describe("rendering", () => {
  it("renders a member as a SCIM User with an absolute location", () => {
    const out = renderScimUser(member(), "https://api.example.com");
    expect(out["id"]).toBe("11111111-1111-4111-8111-111111111111");
    expect(out["active"]).toBe(true);
    expect((out["meta"] as { location: string }).location).toBe(
      "https://api.example.com/scim/v2/Users/11111111-1111-4111-8111-111111111111",
    );
  });

  it("is inactive for a revoked membership, and for a person the platform suspended", () => {
    expect(memberIsActive(member({ membershipStatus: "revoked" }))).toBe(false);
    expect(memberIsActive(member({ userStatus: "suspended" }))).toBe(false);
  });

  it("an unlinked member's userName is their address", () => {
    expect(renderScimUser(member({ linked: false, userName: null }), "x")["userName"]).toBe(
      "ada@example.com",
    );
  });

  it("writes the error body with a string status", () => {
    expect(scimErrorBody({ status: 409, scimType: "uniqueness", detail: "d" })).toEqual({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
      status: "409",
      scimType: "uniqueness",
      detail: "d",
    });
  });

  it("declares patch and filter, and no bulk or etag; groups is a read-only User attribute (ADR-0602)", () => {
    const cfg = serviceProviderConfig("https://x");
    expect(cfg["patch"]).toEqual({ supported: true });
    expect((cfg["bulk"] as { supported: boolean }).supported).toBe(false);
    expect((cfg["etag"] as { supported: boolean }).supported).toBe(false);
    const names = (userSchema("https://x")["attributes"] as { name: string }[]).map((a) => a.name);
    expect(names).toEqual([
      "userName",
      "externalId",
      "name",
      "displayName",
      "emails",
      "active",
      "groups",
    ]);
  });
});

describe("userLevelChanges", () => {
  it("names the address and the display name, and nothing on the link row", () => {
    const m = member();
    expect(
      userLevelChanges(m, { ...desiredFromMember(m), externalId: "other", givenName: "A" }),
    ).toEqual([]);
    expect(
      userLevelChanges(m, { ...desiredFromMember(m), email: "x@y.co", displayName: "X" }),
    ).toEqual(["email", "displayName"]);
  });
});

describe("small readers", () => {
  it("clamps the page", () => {
    expect(readPage(null, null)).toEqual({ startIndex: 1, count: 100 });
    expect(readPage("0", "500")).toEqual({ startIndex: 1, count: 200 });
    expect(readPage("3", "0")).toEqual({ startIndex: 3, count: 0 });
  });

  it("reads a boolean or nothing", () => {
    expect(scimBoolean("TRUE")).toBe(true);
    expect(scimBoolean(false)).toBe(false);
    expect(scimBoolean("yes")).toBe(null);
  });
});

describe("a User's read-only groups (ADR-0602)", () => {
  it("renders direct and indirect groups with references, and leaves an empty or unread list out", () => {
    const out = renderScimUser(
      member({
        groups: [
          { id: "g1", display: "Inner", type: "direct" },
          { id: "g2", display: "Outer", type: "indirect" },
        ],
      }),
      "https://api.example.com",
    );
    expect(out["groups"]).toEqual([
      {
        value: "g1",
        $ref: "https://api.example.com/scim/v2/Groups/g1",
        display: "Inner",
        type: "direct",
      },
      {
        value: "g2",
        $ref: "https://api.example.com/scim/v2/Groups/g2",
        display: "Outer",
        type: "indirect",
      },
    ]);
    expect(renderScimUser(member({ groups: [] }), "x")["groups"]).toBeUndefined();
    expect(renderScimUser(member(), "x")["groups"]).toBeUndefined();
  });

  it("knows when groups were excluded, by excludedAttributes or an attributes list", () => {
    expect(userGroupsExcluded(new URLSearchParams(""))).toBe(false);
    expect(userGroupsExcluded(new URLSearchParams("excludedAttributes=groups"))).toBe(true);
    expect(userGroupsExcluded(new URLSearchParams("excludedAttributes=emails,Groups"))).toBe(true);
    expect(userGroupsExcluded(new URLSearchParams("attributes=userName"))).toBe(true);
    expect(userGroupsExcluded(new URLSearchParams("attributes=userName,groups"))).toBe(false);
    expect(
      userGroupsExcluded(
        new URLSearchParams("excludedAttributes=urn:ietf:params:scim:schemas:core:2.0:User:groups"),
      ),
    ).toBe(true);
  });

  it("refuses a PATCH aimed at groups as mutability, and ignores it in a path-less replace", () => {
    const current = desiredFromMember(member());
    const aimed = applyScimPatch(current, {
      schemas: [PATCH],
      Operations: [{ op: "add", path: "groups", value: [{ value: "g" }] }],
    });
    expect(isError(aimed) && aimed.scimType).toBe("mutability");
    const filtered = applyScimPatch(current, {
      schemas: [PATCH],
      Operations: [{ op: "remove", path: 'groups[value eq "g"]' }],
    });
    expect(isError(filtered) && filtered.scimType).toBe("mutability");
    const pathless = applyScimPatch(current, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { groups: [], active: false } }],
    });
    expect(isError(pathless)).toBe(false);
  });
});
