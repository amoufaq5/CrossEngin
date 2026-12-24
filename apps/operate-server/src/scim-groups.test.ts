import { describe, expect, it } from "vitest";

import {
  applyGroupChange,
  applyGroupPatch,
  checkNesting,
  continueMappingRemoval,
  displayNameKey,
  sameMappingTarget,
  userGroupsOf,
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
  type ApplyGroupChangeOptions,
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
  it("prefers the externalId mapping, matches a display name ignoring case (ADR-0602), and answers null when unmapped", () => {
    const mappings = [
      { match: "display_name" as const, value: "Finance", role: "accountant" },
      { match: "external_id" as const, value: "aad-1", role: "controller" },
    ];
    expect(mappedRoleOf(group({ externalId: "aad-1" }), mappings)).toEqual({
      role: "controller",
      match: "external_id",
    });
    expect(mappedRoleOf(group(), mappings)).toEqual({ role: "accountant", match: "display_name" });
    expect(mappedRoleOf(group({ displayName: "FINANCE" }), mappings)).toEqual({
      role: "accountant",
      match: "display_name",
    });
    // An externalId stays an exact identifier.
    expect(mappedRoleOf(group({ displayName: "Other", externalId: "AAD-1" }), mappings)).toBe(null);
    expect(mappedRoleOf(group({ displayName: "Other", externalId: "aad-2" }), mappings)).toBe(null);
  });

  it("grants only a role that can still be granted, and unions over a person's groups", () => {
    const groups = [
      group(),
      group({ id: "g2", displayName: "Root" }),
      group({ id: "g3", displayName: "Fin2" }),
    ];
    const mappings = [
      { match: "display_name" as const, value: "Finance", role: "accountant" },
      { match: "display_name" as const, value: "Root", role: "platform_admin" },
      { match: "display_name" as const, value: "Fin2", role: "accountant" },
    ];
    const granted = grantedRolesFor(
      [U1],
      new Map([[U1, ["g1", "g2", "g3"]]]),
      groups,
      mappings,
      new Set(["accountant"]),
    );
    expect([...(granted.get(U1) ?? [])]).toEqual(["accountant"]);
  });
});

describe("recalculateRoles", () => {
  it("adds a granted role and records that groups own it", () => {
    expect(
      recalculateRoles(
        { primaryRole: "employee", secondaryRoles: [], groupRoles: [] },
        new Set(["controller"]),
      ),
    ).toEqual({
      added: ["controller"],
      removed: [],
      secondaryRoles: ["controller"],
      groupRoles: ["controller"],
    });
  });

  it("removes only what groups gave, and never the primary role", () => {
    const next = recalculateRoles(
      {
        primaryRole: "employee",
        secondaryRoles: ["hand", "controller"],
        groupRoles: ["controller"],
      },
      new Set(["employee"]),
    );
    expect(next).toEqual({
      added: [],
      removed: ["controller"],
      secondaryRoles: ["hand"],
      groupRoles: [],
    });
  });

  it("does not take ownership of a role somebody granted by hand", () => {
    const next = recalculateRoles(
      { primaryRole: "employee", secondaryRoles: ["controller"], groupRoles: [] },
      new Set(["controller"]),
    );
    expect(next).toEqual({
      added: [],
      removed: [],
      secondaryRoles: ["controller"],
      groupRoles: [],
    });
  });
});

describe("reading a group request", () => {
  it("reads a body, refusing a missing name and a non-uuid member", () => {
    expect(
      readGroupBody({
        displayName: " Sales ",
        externalId: "x",
        members: [{ value: U1.toUpperCase() }, { value: U1 }],
      }),
    ).toEqual({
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
    expect(readMemberRefs([{ value: G1 }, { value: G1, type: "group" }])).toEqual([
      { id: G1, type: "Group" },
    ]);
    // An unrecognised type is resolved by id (ADR-0602), unless a $ref already names the kind.
    expect(readMemberRefs([{ value: G1, type: "Device" }])).toEqual([
      { id: G1, type: null, unrecognisedType: true },
    ]);
    expect(readMemberRefs([{ value: G1, type: "Device", $ref: `https://x/Groups/${G1}` }])).toEqual(
      [{ id: G1, type: "Group" }],
    );
    expect(
      readMemberRefs([
        { value: G1, type: "Device" },
        { value: G1, type: "User" },
      ]),
    ).toEqual([{ id: G1, type: "User" }]);
    expect(
      isError(readMemberRefs([{ value: G1, type: "User", $ref: `https://x/Groups/${G1}` }])),
    ).toBe(true);
    expect(
      isError(
        readMemberRefs([
          { value: G1, type: "User" },
          { value: G1, type: "Group" },
        ]),
      ),
    ).toBe(true);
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
    expect(
      isError(
        readGroupPatch({
          schemas: [PATCH],
          Operations: [{ op: "add", path: `members[value eq "${U1}"]` }],
        }),
      ),
    ).toBe(true);
    expect(
      isError(
        readGroupPatch({ schemas: [PATCH], Operations: [{ op: "remove", path: "displayName" }] }),
      ),
    ).toBe(true);
    expect(isError(readGroupPatch({ Operations: [] }))).toBe(true);
  });

  it("applies operations in order, sorting people from groups and removing an id of either kind", () => {
    const kindOf = (r: { id: string; type: "User" | "Group" | null }) =>
      r.type ?? (r.id === G1 ? "Group" : "User");
    const next = applyGroupPatch(
      { displayName: "A", externalId: null, members: new Set([U1]), groups: new Set([G2]) },
      [
        {
          kind: "add_members",
          refs: [
            { id: U2, type: null },
            { id: G1, type: null },
          ],
        },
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
    expect(readGroupFilter('displayName eq "Sales \\"EU\\""')).toEqual({
      attribute: "displayName",
      value: 'Sales "EU"',
    });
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
    const g = renderScimGroup(
      group({ externalId: "e" }),
      { users: [U1], groups: [G1] },
      "https://api.example.com",
    );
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
  const linear = (ids: readonly string[]) =>
    GroupGraph.of(
      ids.slice(1).map((child, i) => ({ parentGroupId: ids[i] as string, childGroupId: child })),
    );

  it("walks a cycle once instead of looping", () => {
    const g = GroupGraph.of([
      { parentGroupId: "a", childGroupId: "b" },
      { parentGroupId: "b", childGroupId: "c" },
      { parentGroupId: "c", childGroupId: "a" },
    ]);
    expect([...g.descendants(["a"])].sort()).toEqual(["a", "b", "c"]);
    expect([...g.ancestors(["a"])].sort()).toEqual(["a", "b", "c"]);
    expect(g.heightBelow("a")).toBe(null);
    expect(
      expandMembership(new Map([[U1, ["b"]]]), g)
        .get(U1)
        ?.sort(),
    ).toEqual(["a", "b", "c"]);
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
    const granted = grantedRolesFor(
      [U1],
      membership,
      groups,
      mappings,
      new Set(["employee", "engineer", "sales_rep"]),
    );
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
    expect(
      await checkNesting(ok[depth - 1] as string, [ok[depth] as string], linear(ok), async () => 0),
    ).toBe(null);
    const deep = chain(depth + 2);
    const refused = await checkNesting(
      deep[depth] as string,
      [deep[depth + 1] as string],
      linear(deep),
      async () => 0,
    );
    expect(refused?.refusal).toBe("too_deep");
    expect(refused?.error.detail).toContain(`${(depth + 1).toString()} links`);
  });

  it("refuses a nesting that reaches too many groups or too many people", async () => {
    const wide = Array.from({ length: SCIM_GROUP_LIMITS.nestedGroupsReached }, (_, i) => ({
      parentGroupId: "inner",
      childGroupId: `leaf${i.toString()}`,
    }));
    const graph = GroupGraph.of([...wide, { parentGroupId: "outer", childGroupId: "inner" }]);
    expect((await checkNesting("outer", ["inner"], graph, async () => 0))?.refusal).toBe(
      "too_wide",
    );
    const small = GroupGraph.of([{ parentGroupId: "outer", childGroupId: "inner" }]);
    const crowd = await checkNesting(
      "outer",
      ["inner"],
      small,
      async () => SCIM_GROUP_LIMITS.nestedPeopleReached + 1,
    );
    expect(crowd?.refusal).toBe("too_wide");
    expect(crowd?.error.detail).toContain("people");
    expect(
      await checkNesting(
        "outer",
        ["inner"],
        small,
        async () => SCIM_GROUP_LIMITS.nestedPeopleReached,
      ),
    ).toBe(null);
  });
});

describe("applyGroupChange with nested groups (ADR-0592)", () => {
  const roles = new Map<string, MemberRoles>();
  const people = {
    visible: (ids: readonly string[]) =>
      new Map(
        ids.filter((id) => roles.has(id)).map((id) => [id, { linked: true, email: `${id}@x` }]),
      ),
    roles: (ids: readonly string[]) =>
      new Map(ids.filter((id) => roles.has(id)).map((id) => [id, roles.get(id) as MemberRoles])),
    setRoles: (
      id: string,
      r: { secondaryRoles: readonly string[]; groupRoles: readonly string[] },
    ) => {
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
    const run = (change: Parameters<typeof applyGroupChange>[1]) =>
      store.inGroupTransaction("t", (tx) => applyGroupChange(tx, change, opts));
    await run({
      kind: "map",
      match: "display_name",
      value: "Outer",
      role: "controller",
      actor: "admin",
    });
    const inner = await run({
      kind: "create",
      id: G1,
      desired: { displayName: "Inner", externalId: null, members: [{ id: U1, type: null }] },
    });
    expect(inner.ok).toBe(true);
    expect(roles.get(U1)?.secondaryRoles).toEqual([]);
    const outer = await run({
      kind: "create",
      id: G2,
      desired: { displayName: "Outer", externalId: null, members: [{ id: G1, type: null }] },
    });
    expect(outer.ok && outer.members).toEqual({ users: [], groups: [G1] });
    expect(roles.get(U1)?.secondaryRoles).toEqual(["controller"]);
    const removed = await run({
      kind: "patch",
      groupId: G2,
      ops: [{ kind: "remove_members", ids: [G1] }],
    });
    expect(removed.ok && removed.roleChanges.map((c) => c.removed)).toEqual([["controller"]]);
    expect(roles.get(U1)?.secondaryRoles).toEqual([]);
  });

  it("refuses a cycle and writes nothing", async () => {
    roles.clear();
    const store = memoryScimGroupStore(people);
    const run = (change: Parameters<typeof applyGroupChange>[1]) =>
      store.inGroupTransaction("t", (tx) => applyGroupChange(tx, change, opts));
    await run({
      kind: "create",
      id: G1,
      desired: { displayName: "A", externalId: null, members: [] },
    });
    await run({
      kind: "create",
      id: G2,
      desired: { displayName: "B", externalId: null, members: [{ id: G1, type: "Group" }] },
    });
    const loop = await run({
      kind: "patch",
      groupId: G1,
      ops: [{ kind: "add_members", refs: [{ id: G2, type: null }] }],
    });
    expect(loop.ok).toBe(false);
    expect(!loop.ok && loop.reason).toBe("nesting");
    expect(store.state.children.get(G1)?.size ?? 0).toBe(0);
  });
});

describe("display names compared ignoring case (ADR-0602)", () => {
  it("folds case, compatibility forms and the German sharp s to one key", () => {
    expect(displayNameKey("Finance")).toBe(displayNameKey("FINANCE"));
    expect(displayNameKey("Straße")).toBe(displayNameKey("STRASSE"));
    expect(displayNameKey("Ärzte")).toBe(displayNameKey("ärzte"));
    // NFC: a precomposed and a decomposed letter are one name.
    expect(displayNameKey("\u00e9quipe")).toBe(displayNameKey("e\u0301quipe"));
    expect(displayNameKey("Finance")).not.toBe(displayNameKey("Finances"));
    expect(
      sameMappingTarget(
        { match: "display_name", value: "Ops" },
        { match: "display_name", value: "OPS" },
      ),
    ).toBe(true);
    expect(
      sameMappingTarget({ match: "external_id", value: "a" }, { match: "external_id", value: "A" }),
    ).toBe(false);
    expect(
      sameMappingTarget(
        { match: "external_id", value: "Ops" },
        { match: "display_name", value: "Ops" },
      ),
    ).toBe(false);
  });

  it("refuses a second group whose name differs only in case, and lets a group change its own case", async () => {
    const store = memoryScimGroupStore({
      visible: () => new Map(),
      roles: () => new Map(),
      setRoles: () => undefined,
      link: () => undefined,
      endSessions: () => undefined,
    });
    const run = (change: Parameters<typeof applyGroupChange>[1]) =>
      store.inGroupTransaction("t", (tx) =>
        applyGroupChange(tx, change, { grantable: new Set(), audit: async () => undefined }),
      );
    expect(
      (
        await run({
          kind: "create",
          id: G1,
          desired: { displayName: "Finance", externalId: null, members: [] },
        })
      ).ok,
    ).toBe(true);
    const twin = await run({
      kind: "create",
      id: G2,
      desired: { displayName: "FINANCE", externalId: null, members: [] },
    });
    expect(!twin.ok && twin.error.status).toBe(409);
    const recase = await run({
      kind: "patch",
      groupId: G1,
      ops: [{ kind: "set_display_name", value: "FINANCE" }],
    });
    expect(recase.ok && recase.group?.displayName).toBe("FINANCE");
  });
});

describe("a person's groups, direct and indirect (ADR-0602)", () => {
  it("lists direct groups first, then every group above them, each sorted, and drops an unnamed group", () => {
    const graph = GroupGraph.of([
      { parentGroupId: "outer", childGroupId: "inner" },
      { parentGroupId: "top", childGroupId: "outer" },
    ]);
    const names = new Map([
      ["inner", "Inner"],
      ["outer", "Outer"],
      ["top", "Top"],
      ["side", "A side group"],
    ]);
    const out = userGroupsOf(
      new Map([
        [U1, ["inner", "side"]],
        [U2, []],
        ["u3", ["gone"]],
      ]),
      graph,
      names,
    );
    expect(out.get(U1)).toEqual([
      { id: "side", display: "A side group", type: "direct" },
      { id: "inner", display: "Inner", type: "direct" },
      { id: "outer", display: "Outer", type: "indirect" },
      { id: "top", display: "Top", type: "indirect" },
    ]);
    expect(out.get(U2)).toEqual([]);
    expect(out.get("u3")).toEqual([]);
  });
});

describe("member types a provider names some other way (ADR-0602)", () => {
  const people = {
    visible: (ids: readonly string[]) =>
      new Map(ids.filter((id) => id === U1).map((id) => [id, { linked: true, email: "u1@x" }])),
    roles: () => new Map<string, MemberRoles>(),
    setRoles: () => undefined,
    link: () => undefined,
    endSessions: () => undefined,
  };
  const opts = { grantable: new Set<string>(), audit: async () => undefined };

  it("resolves an unrecognised type as a person, then a group, and refuses an id that is neither", async () => {
    const store = memoryScimGroupStore(people);
    const run = (change: Parameters<typeof applyGroupChange>[1]) =>
      store.inGroupTransaction("t", (tx) => applyGroupChange(tx, change, opts));
    await run({
      kind: "create",
      id: G1,
      desired: { displayName: "Inner", externalId: null, members: [] },
    });
    const outer = await run({
      kind: "create",
      id: G2,
      desired: {
        displayName: "Outer",
        externalId: null,
        members: [
          { id: U1, type: null, unrecognisedType: true },
          { id: G1, type: null, unrecognisedType: true },
        ],
      },
    });
    expect(outer.ok && outer.members).toEqual({ users: [U1], groups: [G1] });
    const neither = await run({
      kind: "patch",
      groupId: G2,
      ops: [{ kind: "add_members", refs: [{ id: U2, type: null, unrecognisedType: true }] }],
    });
    expect(!neither.ok && neither.error.detail).toContain("no such user or group");
  });
});

describe("bounded mapping changes (ADR-0602)", () => {
  const roles = new Map<string, MemberRoles>();
  const people = {
    visible: (ids: readonly string[]) =>
      new Map(
        ids.filter((id) => roles.has(id)).map((id) => [id, { linked: true, email: `${id}@x` }]),
      ),
    roles: (ids: readonly string[]) =>
      new Map(ids.filter((id) => roles.has(id)).map((id) => [id, roles.get(id) as MemberRoles])),
    setRoles: (
      id: string,
      r: { secondaryRoles: readonly string[]; groupRoles: readonly string[] },
    ) => {
      roles.set(id, { primaryRole: "employee", ...r });
    },
    link: () => undefined,
    endSessions: () => undefined,
  };
  const ids = Array.from(
    { length: 7 },
    (_, i) => `00000000-0000-4000-8000-00000000000${i.toString()}`,
  );

  it("refuses a mapping that would recalculate more people than the ceiling, writing nothing", async () => {
    roles.clear();
    for (const id of ids)
      roles.set(id, { primaryRole: "employee", secondaryRoles: [], groupRoles: [] });
    const store = memoryScimGroupStore(people);
    const opts = {
      grantable: new Set(["controller"]),
      audit: async () => undefined,
      peoplePerRecalculation: 3,
    };
    const run = (change: Parameters<typeof applyGroupChange>[1]) =>
      store.inGroupTransaction("t", (tx) => applyGroupChange(tx, change, opts));
    await run({
      kind: "create",
      id: G1,
      desired: {
        displayName: "Big",
        externalId: null,
        members: ids.map((id) => ({ id, type: "User" as const })),
      },
    });
    const refused = await run({
      kind: "map",
      match: "display_name",
      value: "big",
      role: "controller",
      actor: "admin",
    });
    expect(!refused.ok && refused.reason).toBe("mapping_too_wide");
    expect(store.state.mappings).toEqual([]);
    expect([...roles.values()].every((r) => r.secondaryRoles.length === 0)).toBe(true);
  });

  it("removes a wide mapping in bounded batches, never re-granting meanwhile, and deletes it at the end", async () => {
    roles.clear();
    for (const id of ids)
      roles.set(id, { primaryRole: "employee", secondaryRoles: [], groupRoles: [] });
    const store = memoryScimGroupStore(people);
    const wide = {
      grantable: new Set(["controller"]),
      audit: async () => undefined,
      peoplePerRecalculation: 10,
    };
    const run = (
      change: Parameters<typeof applyGroupChange>[1],
      o: ApplyGroupChangeOptions = wide,
    ) => store.inGroupTransaction("t", (tx) => applyGroupChange(tx, change, o));
    await run({
      kind: "create",
      id: G1,
      desired: {
        displayName: "Big",
        externalId: null,
        members: ids.map((id) => ({ id, type: "User" as const })),
      },
    });
    expect(
      (
        await run({
          kind: "map",
          match: "display_name",
          value: "Big",
          role: "controller",
          actor: "admin",
        })
      ).ok,
    ).toBe(true);
    expect([...roles.values()].every((r) => r.secondaryRoles.includes("controller"))).toBe(true);

    const plans: { event: unknown; people: number }[] = [];
    const narrow = {
      grantable: new Set(["controller"]),
      audit: async (p: { event: unknown; roleChanges: readonly unknown[] }) => {
        plans.push({ event: p.event, people: p.roleChanges.length });
      },
      peoplePerRecalculation: 3,
    };
    const started = await run({ kind: "unmap", match: "display_name", value: "BIG" }, narrow);
    expect(started.ok && started.removal).toEqual({
      match: "display_name",
      values: ["Big"],
      peopleBelow: 7,
    });
    expect(store.state.mappings[0]?.removingSince).not.toBe(null);
    // While the removal is in progress, a change that recalculates a person does not re-grant.
    const someone = ids[6] as string;
    await run(
      { kind: "patch", groupId: G1, ops: [{ kind: "set_external_id", value: "ext-1" }] },
      narrow,
    );
    expect(roles.get(someone)?.secondaryRoles).toEqual([]);

    let after: string | null = null;
    const steps: number[] = [];
    for (;;) {
      const step = await store.inGroupTransaction("t", (tx) =>
        continueMappingRemoval(tx, { match: "display_name", values: ["Big"], after }, narrow),
      );
      if (!step.ok) throw new Error("not configured");
      steps.push(step.step.roleChanges.length);
      if (step.step.done) break;
      after = step.step.after;
    }
    expect(steps.every((n) => n <= 3)).toBe(true);
    expect(store.state.mappings).toEqual([]);
    expect([...roles.values()].every((r) => r.secondaryRoles.length === 0)).toBe(true);
    expect(plans[0]?.event).toMatchObject({
      kind: "admin.scim_group_role_unmapped",
      after: { batched: true },
    });
  });

  it("removes a narrow mapping in one transaction, as before", async () => {
    roles.clear();
    roles.set(ids[0] as string, { primaryRole: "employee", secondaryRoles: [], groupRoles: [] });
    const store = memoryScimGroupStore(people);
    const opts = {
      grantable: new Set(["controller"]),
      audit: async () => undefined,
      peoplePerRecalculation: 3,
    };
    const run = (change: Parameters<typeof applyGroupChange>[1]) =>
      store.inGroupTransaction("t", (tx) => applyGroupChange(tx, change, opts));
    await run({
      kind: "create",
      id: G1,
      desired: {
        displayName: "Small",
        externalId: null,
        members: [{ id: ids[0] as string, type: "User" }],
      },
    });
    await run({
      kind: "map",
      match: "display_name",
      value: "Small",
      role: "controller",
      actor: "admin",
    });
    const removed = await run({ kind: "unmap", match: "display_name", value: "small" });
    expect(removed.ok && removed.removal).toBe(undefined);
    expect(store.state.mappings).toEqual([]);
    expect(roles.get(ids[0] as string)?.secondaryRoles).toEqual([]);
  });

  it("replaces a mapping of the same name in another case rather than keeping both", async () => {
    roles.clear();
    const store = memoryScimGroupStore(people);
    const opts = { grantable: new Set(["controller", "engineer"]), audit: async () => undefined };
    const run = (change: Parameters<typeof applyGroupChange>[1]) =>
      store.inGroupTransaction("t", (tx) => applyGroupChange(tx, change, opts));
    await run({
      kind: "map",
      match: "display_name",
      value: "Ops",
      role: "controller",
      actor: "admin",
    });
    await run({
      kind: "map",
      match: "display_name",
      value: "OPS",
      role: "engineer",
      actor: "admin",
    });
    expect(store.state.mappings.map((m) => [m.value, m.role])).toEqual([["OPS", "engineer"]]);
  });
});
