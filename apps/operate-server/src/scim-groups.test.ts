import { describe, expect, it } from "vitest";

import {
  applyGroupChange,
  applyGroupPatch,
  checkNesting,
  expandMembership,
  GroupGraph,
  grantedRolesFor,
  mappedRoleOf,
  membersExcluded,
  readGroupBody,
  readGroupFilter,
  readGroupPatch,
  readMemberIds,
  readMemberRefs,
  recalculateRoles,
  renderScimGroup,
  SCIM_GROUP_LIMITS,
  SCIM_GROUP_MATCH_KINDS,
  type MemberRoles,
  type StoredScimGroup,
} from "./scim-groups.js";
import { memoryScimGroupStore } from "./test-scim-group-fakes.js";

const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const G1 = "aaaaaaaa-0000-4000-8000-000000000001";
const G2 = "aaaaaaaa-0000-4000-8000-000000000002";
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
  it("reads a body, refusing a missing name and a non-uuid member", () => {
    expect(readGroupBody({ displayName: " Sales ", externalId: "x", members: [{ value: U1.toUpperCase() }, { value: U1 }] })).toEqual({
      displayName: "Sales",
      externalId: "x",
      members: [{ id: U1, type: null }],
    });
    expect(isError(readGroupBody({}))).toBe(true);
    expect(isError(readMemberIds([{ value: "bob" }]))).toBe(true);
  });

  it("reads a member's kind from its type or its $ref, and leaves an undeclared one to be resolved", () => {
    expect(
      readMemberRefs([
        { value: U1, type: "Group" },
        { value: U2, $ref: `https://idp.example/scim/v2/Users/${U2}` },
        { value: G1 },
        { value: G2, $ref: `https://x/Groups/${G2}` },
      ]),
    ).toEqual([
      { id: U1, type: "Group" },
      { id: U2, type: "User" },
      { id: G1, type: null },
      { id: G2, type: "Group" },
    ]);
    // A declared type wins over an earlier undeclared mention of the same id.
    expect(readMemberRefs([{ value: G1 }, { value: G1, type: "group" }])).toEqual([{ id: G1, type: "Group" }]);
    expect(isError(readMemberRefs([{ value: G1, type: "Device" }]))).toBe(true);
    expect(isError(readMemberRefs([{ value: G1, type: "User", $ref: `https://x/Groups/${G1}` }]))).toBe(true);
    expect(isError(readMemberRefs([{ value: G1, type: "User" }, { value: G1, type: "Group" }]))).toBe(true);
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
      { kind: "add_members", refs: [{ id: U1, type: null }] },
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
      { kind: "replace_members", refs: [{ id: U2, type: null }] },
      { kind: "remove_members", ids: null },
    ]);
    expect(isError(readGroupPatch({ schemas: [PATCH], Operations: [{ op: "add", path: `members[value eq "${U1}"]` }] }))).toBe(true);
    expect(isError(readGroupPatch({ schemas: [PATCH], Operations: [{ op: "remove", path: "displayName" }] }))).toBe(true);
    expect(isError(readGroupPatch({ Operations: [] }))).toBe(true);
  });

  it("applies operations in order, sorting people from groups and removing an id of either kind", () => {
    const kindOf = (r: { id: string; type: "User" | "Group" | null }) => r.type ?? (r.id === G1 ? "Group" : "User");
    const next = applyGroupPatch(
      { displayName: "A", externalId: null, members: new Set([U1]), groups: new Set([G2]) },
      [
        { kind: "add_members", refs: [{ id: U2, type: null }, { id: G1, type: null }] },
        { kind: "remove_members", ids: [U1, G2] },
        { kind: "set_external_id", value: "e" },
      ],
      kindOf,
    );
    expect([...next.members]).toEqual([U2]);
    expect([...next.groups]).toEqual([G1]);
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
    const g = renderScimGroup(group({ externalId: "e" }), { users: [U1], groups: [G1] }, "https://api.example.com");
    expect(g["members"]).toEqual([
      { value: U1, $ref: `https://api.example.com/scim/v2/Users/${U1}`, type: "User" },
      { value: G1, $ref: `https://api.example.com/scim/v2/Groups/${G1}`, type: "Group" },
    ]);
    expect(renderScimGroup(group(), null, "https://x")["members"]).toBeUndefined();
  });

  it("names the two ways a mapping matches a group", () => {
    expect(SCIM_GROUP_MATCH_KINDS).toEqual(["external_id", "display_name"]);
  });
});

describe("groups inside groups (ADR-0592)", () => {
  const chain = (n: number) => Array.from({ length: n }, (_, i) => `g${i.toString()}`);
  const linear = (ids: readonly string[]) => GroupGraph.of(ids.slice(1).map((child, i) => ({ parentGroupId: ids[i] as string, childGroupId: child })));

  it("walks a cycle once instead of looping", () => {
    const g = GroupGraph.of([
      { parentGroupId: "a", childGroupId: "b" },
      { parentGroupId: "b", childGroupId: "c" },
      { parentGroupId: "c", childGroupId: "a" },
    ]);
    expect([...g.descendants(["a"])].sort()).toEqual(["a", "b", "c"]);
    expect([...g.ancestors(["a"])].sort()).toEqual(["a", "b", "c"]);
    expect(g.heightBelow("a")).toBe(null);
    expect(expandMembership(new Map([[U1, ["b"]]]), g).get(U1)?.sort()).toEqual(["a", "b", "c"]);
  });

  it("expands a person's groups to every group above them, and grants every carried role", () => {
    const g = GroupGraph.of([
      { parentGroupId: "all", childGroupId: "eng" },
      { parentGroupId: "eng", childGroupId: "backend" },
      { parentGroupId: "all", childGroupId: "sales" },
    ]);
    const groups = ["all", "eng", "backend", "sales"].map((id) => group({ id, displayName: id }));
    const mappings = [
      { match: "display_name" as const, value: "all", role: "employee" },
      { match: "display_name" as const, value: "eng", role: "engineer" },
      { match: "display_name" as const, value: "sales", role: "sales_rep" },
    ];
    const membership = expandMembership(new Map([[U1, ["backend"]]]), g);
    const granted = grantedRolesFor([U1], membership, groups, mappings, new Set(["employee", "engineer", "sales_rep"]));
    expect([...(granted.get(U1) ?? [])].sort()).toEqual(["employee", "engineer"]);
  });

  it("refuses a group inside itself, directly or round a loop, naming the cycle", async () => {
    const none = async () => 0;
    const self = await checkNesting("a", ["a"], GroupGraph.of([]), none);
    expect(self?.refusal).toBe("cycle");
    const after = GroupGraph.of([
      { parentGroupId: "a", childGroupId: "b" },
      { parentGroupId: "b", childGroupId: "c" },
      { parentGroupId: "c", childGroupId: "a" },
    ]);
    const loop = await checkNesting("c", ["a"], after, none);
    expect(loop?.refusal).toBe("cycle");
    expect(loop?.error.status).toBe(400);
    expect(loop?.error.detail).toContain("a > b > c");
  });

  it("allows a chain of exactly the depth bound and refuses one link more", async () => {
    const depth = SCIM_GROUP_LIMITS.nestingDepth;
    const ok = chain(depth + 1);
    expect(await checkNesting(ok[depth - 1] as string, [ok[depth] as string], linear(ok), async () => 0)).toBe(null);
    const deep = chain(depth + 2);
    const refused = await checkNesting(deep[depth] as string, [deep[depth + 1] as string], linear(deep), async () => 0);
    expect(refused?.refusal).toBe("too_deep");
    expect(refused?.error.detail).toContain(`${(depth + 1).toString()} links`);
  });

  it("refuses a nesting that reaches too many groups or too many people", async () => {
    const wide = Array.from({ length: SCIM_GROUP_LIMITS.nestedGroupsReached }, (_, i) => ({ parentGroupId: "inner", childGroupId: `leaf${i.toString()}` }));
    const graph = GroupGraph.of([...wide, { parentGroupId: "outer", childGroupId: "inner" }]);
    expect((await checkNesting("outer", ["inner"], graph, async () => 0))?.refusal).toBe("too_wide");
    const small = GroupGraph.of([{ parentGroupId: "outer", childGroupId: "inner" }]);
    const crowd = await checkNesting("outer", ["inner"], small, async () => SCIM_GROUP_LIMITS.nestedPeopleReached + 1);
    expect(crowd?.refusal).toBe("too_wide");
    expect(crowd?.error.detail).toContain("people");
    expect(await checkNesting("outer", ["inner"], small, async () => SCIM_GROUP_LIMITS.nestedPeopleReached)).toBe(null);
  });
});

describe("applyGroupChange with nested groups (ADR-0592)", () => {
  const roles = new Map<string, MemberRoles>();
  const people = {
    visible: (ids: readonly string[]) => new Map(ids.filter((id) => roles.has(id)).map((id) => [id, { linked: true, email: `${id}@x` }])),
    roles: (ids: readonly string[]) => new Map(ids.filter((id) => roles.has(id)).map((id) => [id, roles.get(id) as MemberRoles])),
    setRoles: (id: string, r: { secondaryRoles: readonly string[]; groupRoles: readonly string[] }) => {
      roles.set(id, { primaryRole: "employee", ...r });
    },
    link: () => undefined,
    endSessions: () => undefined,
  };
  const opts = { grantable: new Set(["controller", "engineer"]), audit: async () => undefined };

  it("grants an outer group's role through an inner group, and revokes it when the link is removed", async () => {
    roles.clear();
    roles.set(U1, { primaryRole: "employee", secondaryRoles: [], groupRoles: [] });
    const store = memoryScimGroupStore(people);
    const run = (change: Parameters<typeof applyGroupChange>[1]) => store.inGroupTransaction("t", (tx) => applyGroupChange(tx, change, opts));
    await run({ kind: "map", match: "display_name", value: "Outer", role: "controller", actor: "admin" });
    const inner = await run({ kind: "create", id: G1, desired: { displayName: "Inner", externalId: null, members: [{ id: U1, type: null }] } });
    expect(inner.ok).toBe(true);
    expect(roles.get(U1)?.secondaryRoles).toEqual([]);
    const outer = await run({ kind: "create", id: G2, desired: { displayName: "Outer", externalId: null, members: [{ id: G1, type: null }] } });
    expect(outer.ok && outer.members).toEqual({ users: [], groups: [G1] });
    expect(roles.get(U1)?.secondaryRoles).toEqual(["controller"]);
    const removed = await run({ kind: "patch", groupId: G2, ops: [{ kind: "remove_members", ids: [G1] }] });
    expect(removed.ok && removed.roleChanges.map((c) => c.removed)).toEqual([["controller"]]);
    expect(roles.get(U1)?.secondaryRoles).toEqual([]);
  });

  it("refuses a cycle and writes nothing", async () => {
    roles.clear();
    const store = memoryScimGroupStore(people);
    const run = (change: Parameters<typeof applyGroupChange>[1]) => store.inGroupTransaction("t", (tx) => applyGroupChange(tx, change, opts));
    await run({ kind: "create", id: G1, desired: { displayName: "A", externalId: null, members: [] } });
    await run({ kind: "create", id: G2, desired: { displayName: "B", externalId: null, members: [{ id: G1, type: "Group" }] } });
    const loop = await run({ kind: "patch", groupId: G1, ops: [{ kind: "add_members", refs: [{ id: G2, type: null }] }] });
    expect(loop.ok).toBe(false);
    expect(!loop.ok && loop.reason).toBe("nesting");
    expect(store.state.children.get(G1)?.size ?? 0).toBe(0);
  });
});
