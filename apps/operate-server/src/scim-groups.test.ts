import { describe, expect, it } from "vitest";

import {
  applyGroupPatch,
  grantedRolesFor,
  mappedRoleOf,
  membersExcluded,
  readGroupBody,
  readGroupFilter,
  readGroupPatch,
  readMemberIds,
  recalculateRoles,
  renderScimGroup,
  SCIM_GROUP_MATCH_KINDS,
  type StoredScimGroup,
} from "./scim-groups.js";

const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const isError = (v: unknown): v is { status: number; scimType: string | null; detail: string } =>
  typeof v === "object" && v !== null && "status" in v && "detail" in v;

const group = (over: Partial<StoredScimGroup> = {}): StoredScimGroup => ({
  id: "g1",
  displayName: "Finance",
  externalId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

describe("which role a group carries", () => {
  it("prefers the externalId mapping, matches a display name exactly, and answers null when unmapped", () => {
    const mappings = [
      { match: "display_name" as const, value: "Finance", role: "accountant" },
      { match: "external_id" as const, value: "aad-1", role: "controller" },
    ];
    expect(mappedRoleOf(group({ externalId: "aad-1" }), mappings)).toEqual({ role: "controller", match: "external_id" });
    expect(mappedRoleOf(group(), mappings)).toEqual({ role: "accountant", match: "display_name" });
    expect(mappedRoleOf(group({ displayName: "finance" }), mappings)).toBe(null);
    expect(mappedRoleOf(group({ displayName: "Other", externalId: "aad-2" }), mappings)).toBe(null);
  });

  it("grants only a role that can still be granted, and unions over a person's groups", () => {
    const groups = [group(), group({ id: "g2", displayName: "Root" }), group({ id: "g3", displayName: "Fin2" })];
    const mappings = [
      { match: "display_name" as const, value: "Finance", role: "accountant" },
      { match: "display_name" as const, value: "Root", role: "platform_admin" },
      { match: "display_name" as const, value: "Fin2", role: "accountant" },
    ];
    const granted = grantedRolesFor([U1], new Map([[U1, ["g1", "g2", "g3"]]]), groups, mappings, new Set(["accountant"]));
    expect([...(granted.get(U1) ?? [])]).toEqual(["accountant"]);
  });
});

describe("recalculateRoles", () => {
  it("adds a granted role and records that groups own it", () => {
    expect(recalculateRoles({ primaryRole: "employee", secondaryRoles: [], groupRoles: [] }, new Set(["controller"]))).toEqual({
      added: ["controller"],
      removed: [],
      secondaryRoles: ["controller"],
      groupRoles: ["controller"],
    });
  });

  it("removes only what groups gave, and never the primary role", () => {
    const next = recalculateRoles(
      { primaryRole: "employee", secondaryRoles: ["hand", "controller"], groupRoles: ["controller"] },
      new Set(["employee"]),
    );
    expect(next).toEqual({ added: [], removed: ["controller"], secondaryRoles: ["hand"], groupRoles: [] });
  });

  it("does not take ownership of a role somebody granted by hand", () => {
    const next = recalculateRoles({ primaryRole: "employee", secondaryRoles: ["controller"], groupRoles: [] }, new Set(["controller"]));
    expect(next).toEqual({ added: [], removed: [], secondaryRoles: ["controller"], groupRoles: [] });
  });
});

describe("reading a group request", () => {
  it("reads a body, refusing a missing name, a nested group and a non-uuid member", () => {
    expect(readGroupBody({ displayName: " Sales ", externalId: "x", members: [{ value: U1.toUpperCase() }, { value: U1 }] })).toEqual({
      displayName: "Sales",
      externalId: "x",
      members: [U1],
    });
    expect(isError(readGroupBody({}))).toBe(true);
    expect(isError(readMemberIds([{ value: U1, type: "Group" }]))).toBe(true);
    expect(isError(readMemberIds([{ value: "bob" }]))).toBe(true);
  });

  it("reads Entra's and Okta's PATCH shapes", () => {
    const entra = readGroupPatch({
      schemas: [PATCH],
      Operations: [
        { op: "Add", path: "members", value: [{ value: U1 }] },
        { op: "Remove", path: "members", value: [{ value: U2 }] },
        { op: "Replace", path: "displayName", value: "New" },
      ],
    });
    expect(entra).toEqual([
      { kind: "add_members", ids: [U1] },
      { kind: "remove_members", ids: [U2] },
      { kind: "set_display_name", value: "New" },
    ]);
    const okta = readGroupPatch({
      schemas: [PATCH],
      Operations: [
        { op: "remove", path: `members[value eq "${U1}"]` },
        { op: "replace", value: { id: "ignored", displayName: "Renamed" } },
        { op: "replace", path: "members", value: [{ value: U2 }] },
        { op: "remove", path: "members" },
      ],
    });
    expect(okta).toEqual([
      { kind: "remove_members", ids: [U1] },
      { kind: "set_display_name", value: "Renamed" },
      { kind: "replace_members", ids: [U2] },
      { kind: "remove_members", ids: null },
    ]);
    expect(isError(readGroupPatch({ schemas: [PATCH], Operations: [{ op: "add", path: `members[value eq "${U1}"]` }] }))).toBe(true);
    expect(isError(readGroupPatch({ schemas: [PATCH], Operations: [{ op: "remove", path: "displayName" }] }))).toBe(true);
    expect(isError(readGroupPatch({ Operations: [] }))).toBe(true);
  });

  it("applies operations in order", () => {
    const next = applyGroupPatch({ displayName: "A", externalId: null, members: new Set([U1]) }, [
      { kind: "add_members", ids: [U2] },
      { kind: "remove_members", ids: [U1] },
      { kind: "set_external_id", value: "e" },
    ]);
    expect([...next.members]).toEqual([U2]);
    expect(next.externalId).toBe("e");
  });

  it("answers the three lookup filters and refuses anything else", () => {
    expect(readGroupFilter('displayName eq "Sales \\"EU\\""')).toEqual({ attribute: "displayName", value: 'Sales "EU"' });
    expect(readGroupFilter('externalId eq "x"')).toEqual({ attribute: "externalId", value: "x" });
    expect(readGroupFilter('id eq "nope"')).toEqual({ attribute: "id", value: "" });
    expect(isError(readGroupFilter('displayName sw "S"'))).toBe(true);
    expect(isError(readGroupFilter('displayName eq "a" and externalId eq "b"'))).toBe(true);
    expect(readGroupFilter(null)).toBe(null);
  });

  it("knows when members were excluded", () => {
    expect(membersExcluded(new URLSearchParams("excludedAttributes=members"))).toBe(true);
    expect(membersExcluded(new URLSearchParams("attributes=displayName"))).toBe(true);
    expect(membersExcluded(new URLSearchParams("attributes=displayName,members"))).toBe(false);
    expect(membersExcluded(new URLSearchParams(""))).toBe(false);
  });
});

describe("rendering", () => {
  it("renders members with references, or leaves them out", () => {
    const g = renderScimGroup(group({ externalId: "e" }), [U1], "https://api.example.com");
    expect(g["members"]).toEqual([{ value: U1, $ref: `https://api.example.com/scim/v2/Users/${U1}`, type: "User" }]);
    expect(renderScimGroup(group(), null, "https://x")["members"]).toBeUndefined();
  });

  it("names the two ways a mapping matches a group", () => {
    expect(SCIM_GROUP_MATCH_KINDS).toEqual(["external_id", "display_name"]);
  });
});
