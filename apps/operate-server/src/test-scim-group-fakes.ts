import {
  displayNameKey,
  GroupGraph,
  ScimGroupNameTaken,
  type MemberRoles,
  type ScimGroupFilter,
  type ScimGroupMatchKind,
  type ScimGroupRoleMapping,
  type ScimGroupTx,
  type StoredScimGroup,
} from "./scim-groups.js";

/**
 * An in-memory stand-in for the group half of `PostgresScimStore` (ADR-0580), for tests: the same
 * `ScimGroupTx` contract over maps, with the unique display name the catalog enforces and a rollback
 * of the group state when the transaction's body throws. The person half — who is visible, their
 * membership roles, their sessions — is supplied by the caller, so a test that already models people
 * keeps one picture of them.
 */

export interface MemoryScimPeople {
  visible(
    userIds: readonly string[],
  ): ReadonlyMap<string, { readonly linked: boolean; readonly email: string }>;
  roles(userIds: readonly string[]): ReadonlyMap<string, MemberRoles>;
  setRoles(
    userId: string,
    roles: { readonly secondaryRoles: readonly string[]; readonly groupRoles: readonly string[] },
  ): void;
  link(userId: string, userName: string): void;
  endSessions(userId: string): void;
}

export interface MemoryScimGroupState {
  connected: boolean;
  groups: Map<string, StoredScimGroup>;
  /** groupId → member user ids. */
  members: Map<string, Set<string>>;
  /** parent groupId → the groups inside it (ADR-0592). */
  children: Map<string, Set<string>>;
  mappings: ScimGroupRoleMapping[];
}

const NOW = "2026-01-01T00:00:00.000Z";

export function memoryScimGroupStore(people: MemoryScimPeople, connected = true) {
  const state: MemoryScimGroupState = {
    connected,
    groups: new Map(),
    members: new Map(),
    children: new Map(),
    mappings: [],
  };

  const tx: ScimGroupTx = {
    lock: async () => state.connected,
    groupById: async (id) => state.groups.get(id) ?? null,
    backfillDisplayNameKeys: async () => undefined,
    groupMembers: async (id) => [...(state.members.get(id) ?? [])].sort(),
    insertGroup: async (input) => {
      if (
        [...state.groups.values()].some(
          (g) => displayNameKey(g.displayName) === displayNameKey(input.displayName),
        )
      ) {
        throw Object.assign(new Error("duplicate"), {
          code: "23505",
          constraint: "scim_groups_tenant_display_name_key",
        });
      }
      const g: StoredScimGroup = {
        id: input.id,
        displayName: input.displayName,
        externalId: input.externalId,
        createdAt: NOW,
        updatedAt: NOW,
      };
      state.groups.set(g.id, g);
      state.members.set(g.id, new Set());
      return g;
    },
    updateGroup: async (id, input) => {
      const prior = state.groups.get(id);
      if (prior === undefined) throw new Error("no such group");
      const g = { ...prior, ...input, updatedAt: "2026-01-02T00:00:00.000Z" };
      state.groups.set(id, g);
      return g;
    },
    deleteGroup: async (id) => {
      state.groups.delete(id);
      state.members.delete(id);
      state.children.delete(id);
      for (const set of state.children.values()) set.delete(id);
    },
    addMembers: async (id, ids) => {
      const set = state.members.get(id) ?? new Set<string>();
      for (const u of ids) set.add(u);
      state.members.set(id, set);
    },
    removeMembers: async (id, ids) => {
      const set = state.members.get(id);
      if (set !== undefined) for (const u of ids) set.delete(u);
    },
    groupsByIds: async (ids) => new Set(ids.filter((id) => state.groups.has(id))),
    groupEdges: async () =>
      [...state.children.entries()].flatMap(([parentGroupId, set]) =>
        [...set].map((childGroupId) => ({ parentGroupId, childGroupId })),
      ),
    addChildGroups: async (parent, ids) => {
      // As the Postgres store does: only this company's groups can be linked, and never to itself.
      if (!state.groups.has(parent) || ids.some((id) => !state.groups.has(id) || id === parent)) {
        throw new Error("a nested group link named a group that is not this company's");
      }
      const set = state.children.get(parent) ?? new Set<string>();
      for (const id of ids) set.add(id);
      state.children.set(parent, set);
    },
    removeChildGroups: async (parent, ids) => {
      const set = state.children.get(parent);
      if (set !== undefined) for (const id of ids) set.delete(id);
    },
    visibleMembers: async (ids) => people.visible(ids),
    linkMember: async (id, userName) => people.link(id, userName),
    allGroups: async () => [...state.groups.values()],
    groupsOf: async (ids) => {
      const out = new Map<string, string[]>();
      for (const u of ids) {
        out.set(
          u,
          [...state.members.entries()].filter(([, set]) => set.has(u)).map(([gid]) => gid),
        );
      }
      return out;
    },
    membersOfGroups: async (gids) => [
      ...new Set(gids.flatMap((g) => [...(state.members.get(g) ?? [])])),
    ],
    membersOfGroupsPage: async (gids, after, limit) =>
      [...new Set(gids.flatMap((g) => [...(state.members.get(g) ?? [])]))]
        .filter((u) => after === null || u > after)
        .sort()
        .slice(0, limit),
    countMembersOfGroups: async (gids) =>
      new Set(gids.flatMap((g) => [...(state.members.get(g) ?? [])])).size,
    markMappingsRemoving: async (match, values) => {
      state.mappings = state.mappings.map((m) =>
        m.match === match && values.includes(m.value)
          ? { ...m, removingSince: m.removingSince ?? NOW }
          : m,
      );
    },
    mappings: async () => [...state.mappings],
    upsertMapping: async (input) => {
      const existing = state.mappings.find(
        (m) => m.match === input.match && m.value === input.value,
      );
      const m: ScimGroupRoleMapping = {
        id: existing?.id ?? `map-${(state.mappings.length + 1).toString()}`,
        match: input.match,
        value: input.value,
        role: input.role,
        createdBy: existing?.createdBy ?? input.actor,
        updatedBy: input.actor,
        createdAt: existing?.createdAt ?? NOW,
        updatedAt: NOW,
        removingSince: null,
      };
      state.mappings = [...state.mappings.filter((x) => x !== existing), m];
      return m;
    },
    deleteMapping: async (match: ScimGroupMatchKind, value: string) => {
      const before = state.mappings.length;
      state.mappings = state.mappings.filter((m) => !(m.match === match && m.value === value));
      return state.mappings.length < before;
    },
    memberRoles: async (ids) => people.roles(ids),
    setMemberRoles: async (id, roles) => people.setRoles(id, roles),
    endSessions: async (id) => people.endSessions(id),
  };

  const snapshot = () => ({
    groups: new Map(state.groups),
    members: new Map([...state.members].map(([k, v]) => [k, new Set(v)])),
    children: new Map([...state.children].map(([k, v]) => [k, new Set(v)])),
    mappings: [...state.mappings],
  });

  const membersOf = (id: string) => ({
    users: [...(state.members.get(id) ?? [])].sort(),
    groups: [...(state.children.get(id) ?? [])].sort(),
  });

  const matches = (g: StoredScimGroup, filter: ScimGroupFilter | null): boolean =>
    filter === null ||
    (filter.attribute === "displayName"
      ? displayNameKey(g.displayName) === displayNameKey(filter.value)
      : filter.attribute === "externalId"
        ? g.externalId === filter.value
        : g.id === filter.value);

  return {
    state,
    inGroupTransaction: async <T>(
      _tenantId: string,
      fn: (t: ScimGroupTx) => Promise<T>,
    ): Promise<T> => {
      const saved = snapshot();
      try {
        return await fn(tx);
      } catch (err) {
        state.groups = saved.groups;
        state.members = saved.members;
        state.children = saved.children;
        state.mappings = saved.mappings;
        if (
          typeof err === "object" &&
          err !== null &&
          (err as { code?: unknown }).code === "23505"
        ) {
          throw new ScimGroupNameTaken();
        }
        throw err;
      }
    },
    listGroups: async (
      _tenantId: string,
      filter: ScimGroupFilter | null,
      offset: number,
      limit: number,
      withMembers: boolean,
    ) => {
      const all = [...state.groups.values()].filter((g) => matches(g, filter));
      return {
        total: all.length,
        groups: all.slice(offset, offset + limit).map((group) => ({
          group,
          members: withMembers ? membersOf(group.id) : null,
        })),
      };
    },
    group: async (_tenantId: string, id: string, withMembers: boolean) => {
      const group = state.groups.get(id);
      return group === undefined ? null : { group, members: withMembers ? membersOf(id) : null };
    },
    groupOverview: async (
      _tenantId: string,
      page: {
        readonly after: { readonly displayName: string; readonly id: string } | null;
        readonly limit: number;
      } = {
        after: null,
        limit: 200,
      },
    ) => {
      const ordered = [...state.groups.values()].sort((a, b) =>
        a.displayName === b.displayName
          ? a.id < b.id
            ? -1
            : 1
          : a.displayName < b.displayName
            ? -1
            : 1,
      );
      const after = page.after;
      const rest =
        after === null
          ? ordered
          : ordered.filter(
              (g) =>
                g.displayName > after.displayName ||
                (g.displayName === after.displayName && g.id > after.id),
            );
      const slice = rest.slice(0, page.limit);
      const edges = [...state.children.entries()].flatMap(([parentGroupId, set]) =>
        [...set].map((childGroupId) => ({ parentGroupId, childGroupId })),
      );
      const onPage = new Set(slice.map((g) => g.id));
      const related = [...GroupGraph.of(edges).ancestors(onPage)]
        .filter((id) => !onPage.has(id))
        .flatMap((id) => {
          const g = state.groups.get(id);
          return g === undefined ? [] : [g];
        });
      const matchedCounts = new Map(
        state.mappings.map((m) => [
          m.id,
          [...state.groups.values()].filter((g) =>
            m.match === "external_id"
              ? g.externalId === m.value
              : displayNameKey(g.displayName) === displayNameKey(m.value),
          ).length,
        ]),
      );
      const last = slice[slice.length - 1];
      return {
        groups: slice.map((group) => ({
          group,
          memberCount: state.members.get(group.id)?.size ?? 0,
        })),
        mappings: [...state.mappings],
        edges,
        related,
        matchedCounts,
        next:
          rest.length > page.limit && last !== undefined
            ? { displayName: last.displayName, id: last.id }
            : null,
      };
    },
  };
}
