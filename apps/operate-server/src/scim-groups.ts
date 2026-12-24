import {
  SCIM_BASE_PATH,
  SCIM_SCHEMA,
  scimError,
  type ScimError,
  type ScimUserGroup,
} from "./scim-protocol.js";

/**
 * SCIM 2.0 Groups, and the one thing a group does here: carry a role (ADR-0580).
 *
 * A company's identity provider pushes its groups to `/scim/v2/Groups` and keeps their members in
 * step. A group grants nothing on its own. A company administrator **maps** a group — by the
 * provider's `externalId` or by its `displayName` — to one role the company is served, holds
 * themselves, and that is not a platform authority (the three rules ADR-0575 put on the default
 * role). A person in a mapped group then holds that role as a **secondary** role on their membership
 * in this company, and only this company.
 *
 * ## The rules this module decides, so the route and the store cannot disagree about them
 *
 *  - **Which role a group carries.** A mapping by `externalId` wins over a mapping by `displayName`:
 *    the provider's identifier is stable and a display name can be renamed, so when both name one
 *    group the identifier is the administrator's more precise decision. A display-name match ignores
 *    case (ADR-0602): both sides go through `displayNameKey`, the same fold the catalog's uniqueness
 *    on `meta.scim_groups.display_name_key` is enforced over, so a provider that changes a group's
 *    capitalisation keeps its mapping, and a group whose name differs from another's only in case
 *    cannot be created (a pair stored before ADR-0602 keeps the older with a key and the newer without).
 *    An `externalId` match stays exact: it is an identifier, not a name.
 *  - **Two groups, one role.** A role is held while **at least one** of the person's groups maps to
 *    it. Leaving one of two such groups changes nothing; leaving the last removes it.
 *  - **What a group may take away.** Only what groups gave. A person's membership records which of
 *    its secondary roles provisioning added (`meta.scim_users.group_roles`). A role an operator
 *    granted by hand stays when the person leaves every group, and a group mapped to a role the
 *    person already held by hand does not take ownership of it — so leaving that group does not
 *    remove a grant somebody else made. The default (primary) role is never touched: a person
 *    removed from every group keeps the default role and any role granted by hand.
 *  - **A mapping that can no longer be granted grants nothing.** A mapped role is checked again at
 *    each recalculation against the company's served roles and the platform authorities, as the
 *    default role is (ADR-0575 item 5): if the company's manifest drops the role, the next
 *    recalculation removes it from everyone who held it through a group.
 *  - **Groups inside groups (ADR-0592).** A group may be a member of another group. A person holds
 *    the role of every group they are in directly and of every group those sit inside, at any depth;
 *    taking a group out of another takes away what that link gave. A link that would put a group
 *    inside itself is refused by name (`cycle`), and so is one past the depth or reach bounds in
 *    `SCIM_GROUP_LIMITS` (`too_deep`, `too_wide`): the graph is never flattened or truncated.
 *
 * Nothing here reads a store or a clock: `applyGroupChange` runs against a `ScimGroupTx`, which the
 * Postgres store implements inside one locked transaction, and which a test implements in memory.
 */

export const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";

/** How a mapping names a group. Stored in `meta.scim_group_roles.match_kind`. */
export const SCIM_GROUP_MATCH_KINDS = ["external_id", "display_name"] as const;
export type ScimGroupMatchKind = (typeof SCIM_GROUP_MATCH_KINDS)[number];

export const SCIM_GROUP_LIMITS = {
  displayName: 256,
  externalId: 512,
  /** Mappings per company; a directory with more mapped groups than this is a design to revisit. */
  mappings: 200,
  /** Member ids one request may name, across all its operations. */
  membersPerRequest: 5000,
  patchOperations: 100,
  /**
   * The longest chain of groups inside groups, counted in links (ADR-0592): 8 links is 9 levels. A
   * request that would make a longer chain is refused; nothing is ever flattened past the bound.
   */
  nestingDepth: 8,
  /**
   * The groups one new nesting brings into reach: the inner group with every group inside it, plus
   * the outer group with every group it sits inside, counted together.
   */
  nestedGroupsReached: 500,
  /** The people one request's new nestings move under an outer group's roles, all nestings together. */
  nestedPeopleReached: 10000,
  /**
   * The most people one transaction recalculates for a mapping change (ADR-0602). A mapping that
   * would grant across more people than this is refused (`mapping_too_wide`); removing one that
   * reaches more is done in transactions of at most this many people each.
   */
  peoplePerRecalculation: 2000,
  /** The groups one page of the admin overview lists, and its default (ADR-0602). */
  overviewPageMax: 500,
  overviewPageDefault: 200,
} as const;

/**
 * The key a group's display name is compared and kept unique by (ADR-0602): Unicode NFC, then a full
 * case fold approximated by upper- then lower-casing, which folds `ß` to `ss` and the final sigma to
 * one form, then NFC again. Locale-independent: the same name gives the same key on every host. It
 * is stored in `meta.scim_groups.display_name_key` with a per-company unique constraint, so the
 * uniqueness the database enforces and the matching this module does are one function.
 */
export function displayNameKey(name: string): string {
  return name.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

/** The longest a key can be: the fold can lengthen a name (`ß` → `ss`), so it is not 256. */
export const DISPLAY_NAME_KEY_MAX = 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* --------------------------------------------------------------------------------- the model */

export interface StoredScimGroup {
  readonly id: string;
  readonly displayName: string;
  readonly externalId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ScimGroupRoleMapping {
  readonly id: string;
  readonly match: ScimGroupMatchKind;
  readonly value: string;
  readonly role: string;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /**
   * Set while a removal too wide for one transaction is in progress (ADR-0602). A mapping being
   * removed grants nothing to anyone recalculated, so the batches that follow cannot be undone by a
   * concurrent change re-granting the role; the row is deleted by the batch that finishes.
   */
  readonly removingSince: string | null;
}

/** What `mappedRoleOf` reads from a mapping. */
export type MappingLike = Pick<ScimGroupRoleMapping, "match" | "value" | "role"> & {
  readonly removingSince?: string | null;
};

/** A person's membership roles here, as the recalculation reads them (locked). */
export interface MemberRoles {
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
  /** The secondary roles provisioning added, which only provisioning may take away. */
  readonly groupRoles: readonly string[];
}

/**
 * One person whose roles a change moves; what the audit row names before the write. A change that
 * removes a role also ends the person's sessions (see `ScimGroupTx.endSessions`).
 */
export interface RoleChange {
  readonly userId: string;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly secondaryRoles: readonly string[];
  readonly groupRoles: readonly string[];
}

/**
 * The role a group carries under these mappings, or `null`. `externalId` first, then `displayName`.
 * Whether the role can still be granted is not this function's question; see `grantableRoleOf`.
 */
export function mappedRoleOf(
  group: Pick<StoredScimGroup, "displayName" | "externalId">,
  mappings: readonly MappingLike[],
): { readonly role: string; readonly match: ScimGroupMatchKind } | null {
  // A mapping being removed (ADR-0602) grants nothing: it is on its way out.
  const live = mappings.filter((m) => (m.removingSince ?? null) === null);
  if (group.externalId !== null) {
    const byId = live.find((m) => m.match === "external_id" && m.value === group.externalId);
    if (byId !== undefined) return { role: byId.role, match: "external_id" };
  }
  const key = displayNameKey(group.displayName);
  const byName = live.find((m) => m.match === "display_name" && displayNameKey(m.value) === key);
  return byName === undefined ? null : { role: byName.role, match: "display_name" };
}

/** Whether a mapping names this group (the groups a mapping change must recalculate). */
export function mappingNamesGroup(
  mapping: Pick<ScimGroupRoleMapping, "match" | "value">,
  group: Pick<StoredScimGroup, "displayName" | "externalId">,
): boolean {
  return mapping.match === "external_id"
    ? group.externalId === mapping.value
    : displayNameKey(group.displayName) === displayNameKey(mapping.value);
}

/**
 * Whether two mappings name the same thing: the same kind, and an exact `externalId` or a
 * display name with the same key (ADR-0602). A new mapping replaces every stored one it is the same
 * as, so a display name is never mapped twice under two capitalisations.
 */
export function sameMappingTarget(
  a: Pick<ScimGroupRoleMapping, "match" | "value">,
  b: Pick<ScimGroupRoleMapping, "match" | "value">,
): boolean {
  if (a.match !== b.match) return false;
  return a.match === "external_id"
    ? a.value === b.value
    : displayNameKey(a.value) === displayNameKey(b.value);
}

/**
 * The secondary roles a person should hold, and which of them provisioning owns, given the roles
 * their groups grant. Pure; the precedence rules in the module comment are all here.
 */
export function recalculateRoles(
  current: MemberRoles,
  granted: ReadonlySet<string>,
): Omit<RoleChange, "userId"> {
  const owned = new Set(current.groupRoles);
  // A role on the membership that provisioning did not add was granted by somebody else.
  const handHeld = current.secondaryRoles.filter((r) => !owned.has(r));
  const handSet = new Set(handHeld);
  const desired = [...granted].filter((r) => r !== current.primaryRole).sort();
  const newOwned = desired.filter((r) => !handSet.has(r));
  const secondaryRoles = [...handHeld, ...newOwned];
  const before = new Set(current.secondaryRoles);
  const after = new Set(secondaryRoles);
  return {
    added: [...after].filter((r) => !before.has(r)).sort(),
    removed: [...before].filter((r) => !after.has(r)).sort(),
    secondaryRoles,
    groupRoles: newOwned,
  };
}

/* ------------------------------------------------------------------------- reading a request */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(
  value: unknown,
  max: number,
  what: string,
  required: boolean,
): string | null | ScimError {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return required ? scimError(400, "invalidValue", `${what} is required`) : null;
  }
  if (typeof value !== "string") return scimError(400, "invalidValue", `${what} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max)
    return scimError(400, "invalidValue", `${what} is longer than ${max.toString()} characters`);
  return trimmed;
}

function isError(v: unknown): v is ScimError {
  return isRecord(v) && "status" in v && "scimType" in v && "detail" in v;
}

/** What a member entry says it is: a person, a group, or nothing (resolved by id, ADR-0592). */
export type ScimMemberType = "User" | "Group";

/**
 * One member a request names. `type` is what the entry declared — by its `type` or by a `$ref`
 * pointing at `/Users/` or `/Groups/` — and `null` when it declared neither, which is how Entra ID
 * and Okta both send a member (`{"value":"<id>"}`). An undeclared member is resolved against the
 * company's groups inside the change's transaction, by `applyGroupChange`.
 *
 * `unrecognisedType` is set when the entry carried a `type` that is neither `User` nor `Group`
 * (ADR-0602). Such a member is resolved by its id: as a person this provider may see in the company
 * first, then as one of the company's groups, and refused only when it is neither. The order is the
 * one a provider naming some other kind of principal most plausibly means; ids are random, so an id
 * that is both a person and a group does not occur.
 */
export interface ScimMemberRef {
  readonly id: string;
  readonly type: ScimMemberType | null;
  readonly unrecognisedType?: true;
}

interface DeclaredType {
  readonly type: ScimMemberType | null;
  readonly unrecognised: boolean;
}

function declaredType(entry: Record<string, unknown>): DeclaredType | ScimError {
  const t = entry["type"];
  let byType: ScimMemberType | null = null;
  let unrecognised = false;
  if (t !== undefined && t !== null) {
    if (typeof t !== "string")
      return scimError(400, "invalidValue", "a member's type must be a string");
    const lower = t.trim().toLowerCase();
    if (lower === "user") byType = "User";
    else if (lower === "group") byType = "Group";
    // Any other type is not refused but resolved by id (ADR-0602); an empty one says nothing.
    else if (lower !== "") unrecognised = true;
  }
  const ref = entry["$ref"];
  let byRef: ScimMemberType | null = null;
  if (typeof ref === "string") {
    if (/\/Groups\/[^/]+\/?$/i.test(ref)) byRef = "Group";
    else if (/\/Users\/[^/]+\/?$/i.test(ref)) byRef = "User";
  }
  if (byType !== null && byRef !== null && byType !== byRef) {
    return scimError(400, "invalidValue", "a member's type and its $ref disagree");
  }
  // A `$ref` that names a kind settles an unrecognised `type`: the reference is the more specific.
  const type = byType ?? byRef;
  return { type, unrecognised: type === null && unrecognised };
}

/**
 * A members array, `[{"value":"<id>","type":"User"|"Group"}]`, into member references (ADR-0592).
 * A value that is not a uuid names nobody here and is refused; an id named twice is kept once (with
 * a declared type winning over none, and two different declared types refused).
 */
export function readMemberRefs(value: unknown): readonly ScimMemberRef[] | ScimError {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  const out = new Map<string, DeclaredType>();
  for (const entry of list) {
    const raw: unknown = isRecord(entry) ? entry["value"] : entry;
    if (typeof raw !== "string" || !UUID_RE.test(raw.trim())) {
      return scimError(400, "invalidValue", `${JSON.stringify(raw)} is not a member id`);
    }
    const id = raw.trim().toLowerCase();
    const declared = isRecord(entry) ? declaredType(entry) : { type: null, unrecognised: false };
    if (isError(declared)) return declared;
    const prior = out.get(id);
    if (
      prior !== undefined &&
      prior.type !== null &&
      declared.type !== null &&
      prior.type !== declared.type
    ) {
      return scimError(400, "invalidValue", `${id} is named both as a User and as a Group`);
    }
    const type = prior?.type ?? declared.type;
    out.set(id, {
      type,
      unrecognised: type === null && ((prior?.unrecognised ?? false) || declared.unrecognised),
    });
  }
  return [...out].map(([id, d]) =>
    d.unrecognised ? { id, type: null, unrecognisedType: true as const } : { id, type: d.type },
  );
}

/** Member ids only, for a removal: removing an id takes it out whichever kind of member it is. */
export function readMemberIds(value: unknown): readonly string[] | ScimError {
  const refs = readMemberRefs(value);
  return isError(refs) ? refs : refs.map((r) => r.id);
}

export interface ScimGroupDesired {
  readonly displayName: string;
  readonly externalId: string | null;
  /**
   * The full member list a create or replace names, people and groups (absent on the wire means
   * none, RFC 7644 §3.5.1).
   */
  readonly members: readonly ScimMemberRef[];
}

export function readGroupBody(body: unknown): ScimGroupDesired | ScimError {
  if (!isRecord(body))
    return scimError(400, "invalidSyntax", "the request body must be a SCIM Group object");
  const displayName = text(body["displayName"], SCIM_GROUP_LIMITS.displayName, "displayName", true);
  if (isError(displayName)) return displayName;
  const externalId = text(body["externalId"], SCIM_GROUP_LIMITS.externalId, "externalId", false);
  if (isError(externalId)) return externalId;
  const members = readMemberRefs(body["members"]);
  if (isError(members)) return members;
  if (members.length > SCIM_GROUP_LIMITS.membersPerRequest) {
    return scimError(
      400,
      "invalidValue",
      `a request may name at most ${SCIM_GROUP_LIMITS.membersPerRequest.toString()} members`,
    );
  }
  return { displayName: displayName as string, externalId, members };
}

export type GroupPatchOp =
  | { readonly kind: "add_members"; readonly refs: readonly ScimMemberRef[] }
  | { readonly kind: "remove_members"; readonly ids: readonly string[] | null }
  | { readonly kind: "replace_members"; readonly refs: readonly ScimMemberRef[] }
  | { readonly kind: "set_display_name"; readonly value: string }
  | { readonly kind: "set_external_id"; readonly value: string | null };

/** `members[value eq "…"]`, Okta's way of removing one member by path. */
const MEMBER_FILTER_PATH = /^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i;

function canonical(path: string): string {
  const p = path.trim();
  const prefix = `${SCIM_GROUP_SCHEMA}:`;
  return p.toLowerCase().startsWith(prefix.toLowerCase()) ? p.slice(prefix.length) : p;
}

function attributeOp(
  kind: "add" | "replace" | "remove",
  attr: string,
  value: unknown,
): GroupPatchOp | ScimError | null {
  switch (attr.toLowerCase()) {
    case "members": {
      if (kind === "remove") {
        if (value === undefined || value === null) return { kind: "remove_members", ids: null };
        const ids = readMemberIds(value);
        return isError(ids) ? ids : { kind: "remove_members", ids };
      }
      const refs = readMemberRefs(value);
      if (isError(refs)) return refs;
      return kind === "add" ? { kind: "add_members", refs } : { kind: "replace_members", refs };
    }
    case "displayname": {
      if (kind === "remove") return scimError(400, "mutability", "displayName cannot be removed");
      const v = text(value, SCIM_GROUP_LIMITS.displayName, "displayName", true);
      return isError(v) ? v : { kind: "set_display_name", value: v as string };
    }
    case "externalid": {
      if (kind === "remove") return { kind: "set_external_id", value: null };
      const v = text(value, SCIM_GROUP_LIMITS.externalId, "externalId", false);
      return isError(v) ? v : { kind: "set_external_id", value: v };
    }
    default:
      // An attribute this service does not keep is ignored, as for a User (ADR-0575 item 8).
      return null;
  }
}

/**
 * A SCIM PATCH on a Group, read into operations. Both forms providers send are read:
 *
 *  - Microsoft Entra ID: `{"op":"Add","path":"members","value":[{"value":"<id>"}]}`, `"Remove"` with
 *    the same value, `{"op":"Replace","path":"displayName","value":"…"}` — capitalised ops.
 *  - Okta: `{"op":"remove","path":"members[value eq \"<id>\"]"}`, `{"op":"add","path":"members",…}`,
 *    `{"op":"replace","path":"members","value":[…]}` (the whole list), and a path-less
 *    `{"op":"replace","value":{"id":"…","displayName":"…"}}`.
 */
export function readGroupPatch(body: unknown): readonly GroupPatchOp[] | ScimError {
  if (!isRecord(body))
    return scimError(400, "invalidSyntax", "the request body must be a SCIM PatchOp");
  const schemas = body["schemas"];
  if (!Array.isArray(schemas) || !schemas.includes(SCIM_SCHEMA.patchOp)) {
    return scimError(
      400,
      "invalidSyntax",
      `a PATCH body must name the schema ${SCIM_SCHEMA.patchOp}`,
    );
  }
  const ops = body["Operations"] ?? body["operations"];
  if (!Array.isArray(ops) || ops.length === 0)
    return scimError(400, "invalidSyntax", "a PATCH body needs at least one operation");
  if (ops.length > SCIM_GROUP_LIMITS.patchOperations) {
    return scimError(
      400,
      "invalidSyntax",
      `a PATCH may carry at most ${SCIM_GROUP_LIMITS.patchOperations.toString()} operations`,
    );
  }
  const out: GroupPatchOp[] = [];
  let named = 0;
  for (const raw of ops) {
    if (!isRecord(raw)) return scimError(400, "invalidSyntax", "an operation must be an object");
    const kind = typeof raw["op"] === "string" ? raw["op"].toLowerCase() : "";
    if (kind !== "add" && kind !== "replace" && kind !== "remove") {
      return scimError(400, "invalidSyntax", "an operation's op must be add, replace or remove");
    }
    const path = raw["path"];
    const value = raw["value"];
    if (path === undefined || path === null || path === "") {
      if (kind === "remove") return scimError(400, "noTarget", "a remove operation needs a path");
      if (!isRecord(value))
        return scimError(400, "invalidValue", "an operation with no path needs an object value");
      for (const [key, v] of Object.entries(value)) {
        const op = attributeOp(kind, canonical(key), v);
        if (op === null) continue;
        if (isError(op)) return op;
        out.push(op);
      }
      continue;
    }
    if (typeof path !== "string")
      return scimError(400, "invalidPath", `${JSON.stringify(path)} is not an attribute path`);
    const p = canonical(path);
    const filtered = MEMBER_FILTER_PATH.exec(p);
    if (filtered !== null) {
      if (kind !== "remove") {
        return scimError(
          400,
          "invalidPath",
          "a member filter path is supported for remove only; add members by value",
        );
      }
      const id = (filtered[1] as string).trim();
      if (!UUID_RE.test(id))
        return scimError(400, "invalidValue", `${JSON.stringify(id)} is not a member id`);
      out.push({ kind: "remove_members", ids: [id.toLowerCase()] });
      continue;
    }
    if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(p))
      return scimError(400, "invalidPath", `${JSON.stringify(path)} is not an attribute path`);
    const op = attributeOp(kind, p, value);
    if (op === null) continue;
    if (isError(op)) return op;
    out.push(op);
  }
  for (const op of out) {
    if (op.kind === "add_members" || op.kind === "replace_members") named += op.refs.length;
    if (op.kind === "remove_members" && op.ids !== null) named += op.ids.length;
  }
  if (named > SCIM_GROUP_LIMITS.membersPerRequest) {
    return scimError(
      400,
      "invalidValue",
      `a request may name at most ${SCIM_GROUP_LIMITS.membersPerRequest.toString()} members`,
    );
  }
  return out;
}

export interface GroupState {
  readonly displayName: string;
  readonly externalId: string | null;
  /** The people directly in the group. */
  readonly members: ReadonlySet<string>;
  /** The groups directly inside the group (ADR-0592). */
  readonly groups: ReadonlySet<string>;
}

/** What each named member is, once resolved: every reference in a request maps to exactly one. */
export type MemberKindOf = (ref: ScimMemberRef) => ScimMemberType;

/**
 * Applies read operations to a group's current state, in order. A removal by id takes the id out of
 * both kinds of member, since an id names one thing and a provider removing it does not say which.
 */
export function applyGroupPatch(
  current: GroupState,
  ops: readonly GroupPatchOp[],
  kindOf: MemberKindOf,
): GroupState {
  let displayName = current.displayName;
  let externalId = current.externalId;
  const members = new Set(current.members);
  const groups = new Set(current.groups);
  const add = (ref: ScimMemberRef): void => {
    if (kindOf(ref) === "Group") groups.add(ref.id);
    else members.add(ref.id);
  };
  for (const op of ops) {
    switch (op.kind) {
      case "add_members":
        for (const ref of op.refs) add(ref);
        break;
      case "remove_members":
        if (op.ids === null) {
          members.clear();
          groups.clear();
        } else {
          for (const id of op.ids) {
            members.delete(id);
            groups.delete(id);
          }
        }
        break;
      case "replace_members":
        members.clear();
        groups.clear();
        for (const ref of op.refs) add(ref);
        break;
      case "set_display_name":
        displayName = op.value;
        break;
      case "set_external_id":
        externalId = op.value;
        break;
    }
  }
  return { displayName, externalId, members, groups };
}

/** Every member reference a change names, so they can be resolved before the change is decided. */
export function namedMemberRefs(change: ScimGroupChange): readonly ScimMemberRef[] {
  switch (change.kind) {
    case "create":
    case "replace":
      return change.desired.members;
    case "patch":
      return change.ops.flatMap((op) =>
        op.kind === "add_members" || op.kind === "replace_members" ? op.refs : [],
      );
    default:
      return [];
  }
}

/* --------------------------------------------------------------------------- nesting (ADR-0592) */

/** One group inside another: `childGroupId` is a member of `parentGroupId`. */
export interface GroupEdge {
  readonly parentGroupId: string;
  readonly childGroupId: string;
}

/**
 * The company's groups-inside-groups, as adjacency both ways. Every walk keeps a visited set, so a
 * cycle — which this module refuses to create, but which a hand-edited database could hold — is
 * walked once and never looped on.
 */
export class GroupGraph {
  private constructor(
    private readonly down: ReadonlyMap<string, ReadonlySet<string>>,
    private readonly up: ReadonlyMap<string, ReadonlySet<string>>,
  ) {}

  static of(edges: readonly GroupEdge[]): GroupGraph {
    const down = new Map<string, Set<string>>();
    const up = new Map<string, Set<string>>();
    for (const e of edges) {
      if (!down.has(e.parentGroupId)) down.set(e.parentGroupId, new Set());
      down.get(e.parentGroupId)!.add(e.childGroupId);
      if (!up.has(e.childGroupId)) up.set(e.childGroupId, new Set());
      up.get(e.childGroupId)!.add(e.parentGroupId);
    }
    return new GroupGraph(down, up);
  }

  edges(): GroupEdge[] {
    const out: GroupEdge[] = [];
    for (const [parentGroupId, children] of this.down)
      for (const childGroupId of children) out.push({ parentGroupId, childGroupId });
    return out;
  }

  childrenOf(group: string): ReadonlySet<string> {
    return this.down.get(group) ?? new Set();
  }

  parentsOf(group: string): ReadonlySet<string> {
    return this.up.get(group) ?? new Set();
  }

  /** The graph with `group`'s children replaced by `children`; its parents are untouched. */
  withChildren(group: string, children: ReadonlySet<string>): GroupGraph {
    return GroupGraph.of([
      ...this.edges().filter((e) => e.parentGroupId !== group),
      ...[...children].map((childGroupId) => ({ parentGroupId: group, childGroupId })),
    ]);
  }

  /** The graph with every edge touching `group` gone, as deleting the group leaves it. */
  without(group: string): GroupGraph {
    return GroupGraph.of(
      this.edges().filter((e) => e.parentGroupId !== group && e.childGroupId !== group),
    );
  }

  /** `roots` and every group inside any of them, at any depth. */
  descendants(roots: Iterable<string>): Set<string> {
    return this.closure(roots, this.down);
  }

  /** `roots` and every group any of them sits inside, at any depth. */
  ancestors(roots: Iterable<string>): Set<string> {
    return this.closure(roots, this.up);
  }

  /** A path of groups from `from` down to `to` (both ends included), or `null` when there is none. */
  pathDown(from: string, to: string): string[] | null {
    const prev = new Map<string, string | null>([[from, null]]);
    const queue = [from];
    while (queue.length > 0) {
      const at = queue.shift() as string;
      if (at === to) {
        const path: string[] = [];
        for (let n: string | null = at; n !== null; n = prev.get(n) ?? null) path.unshift(n);
        return path;
      }
      for (const next of this.down.get(at) ?? []) {
        if (!prev.has(next)) {
          prev.set(next, at);
          queue.push(next);
        }
      }
    }
    return null;
  }

  /** The most links below `group` (0 for a group with nothing inside), or `null` on a cycle. */
  heightBelow(group: string): number | null {
    return this.longest(group, this.down);
  }

  /** The most links above `group` (0 for a group inside nothing), or `null` on a cycle. */
  heightAbove(group: string): number | null {
    return this.longest(group, this.up);
  }

  private closure(
    roots: Iterable<string>,
    next: ReadonlyMap<string, ReadonlySet<string>>,
  ): Set<string> {
    const seen = new Set<string>();
    const stack = [...roots];
    while (stack.length > 0) {
      const at = stack.pop() as string;
      if (seen.has(at)) continue;
      seen.add(at);
      for (const n of next.get(at) ?? []) if (!seen.has(n)) stack.push(n);
    }
    return seen;
  }

  private longest(start: string, next: ReadonlyMap<string, ReadonlySet<string>>): number | null {
    const memo = new Map<string, number>();
    const onPath = new Set<string>();
    const visit = (node: string): number | null => {
      const known = memo.get(node);
      if (known !== undefined) return known;
      if (onPath.has(node)) return null;
      onPath.add(node);
      let best = 0;
      for (const n of next.get(node) ?? []) {
        const below = visit(n);
        if (below === null) return null;
        best = Math.max(best, below + 1);
      }
      onPath.delete(node);
      memo.set(node, best);
      return best;
    };
    return visit(start);
  }
}

/** Why a nesting was refused, by name: the refusal says which and the detail names the groups. */
export type NestingRefusal = "cycle" | "too_deep" | "too_wide";

/**
 * Checks the groups a change newly puts inside `parent` against the after-state graph: no group may
 * end up inside itself, no chain may pass `nestingDepth` links, and one request's new nestings may
 * reach at most `nestedGroupsReached` groups per nesting and `nestedPeopleReached` people in all.
 * `peopleUnder` counts the distinct people directly in any of the given groups.
 */
export async function checkNesting(
  parent: string,
  added: readonly string[],
  after: GroupGraph,
  peopleUnder: (groups: readonly string[]) => Promise<number>,
): Promise<{ readonly refusal: NestingRefusal; readonly error: ScimError } | null> {
  if (added.length === 0) return null;
  const refuse = (refusal: NestingRefusal, detail: string) => ({
    refusal,
    error: scimError(400, "invalidValue", detail),
  });
  for (const child of [...added].sort()) {
    if (child === parent)
      return refuse(
        "cycle",
        `nesting refused (cycle): group ${parent} cannot be a member of itself`,
      );
    const loop = after.pathDown(child, parent);
    if (loop !== null) {
      return refuse(
        "cycle",
        `nesting refused (cycle): group ${child} already contains group ${parent} (${loop.join(" > ")}), so it cannot also be inside it`,
      );
    }
  }
  const above = after.heightAbove(parent);
  if (above === null)
    return refuse("cycle", `nesting refused (cycle): the groups above ${parent} contain a cycle`);
  const upward = after.ancestors([parent]);
  const reachedDown = new Set<string>();
  for (const child of [...added].sort()) {
    const below = after.heightBelow(child);
    if (below === null)
      return refuse("cycle", `nesting refused (cycle): the groups inside ${child} contain a cycle`);
    const depth = above + 1 + below;
    if (depth > SCIM_GROUP_LIMITS.nestingDepth) {
      return refuse(
        "too_deep",
        `nesting refused (too deep): putting group ${child} inside group ${parent} makes a chain of ${depth.toString()} links; at most ${SCIM_GROUP_LIMITS.nestingDepth.toString()} are allowed`,
      );
    }
    const inside = after.descendants([child]);
    const reached = new Set([...inside, ...upward]).size;
    if (reached > SCIM_GROUP_LIMITS.nestedGroupsReached) {
      return refuse(
        "too_wide",
        `nesting refused (too many groups): putting group ${child} inside group ${parent} brings ${reached.toString()} groups into reach; at most ${SCIM_GROUP_LIMITS.nestedGroupsReached.toString()} are allowed`,
      );
    }
    for (const g of inside) reachedDown.add(g);
  }
  const people = await peopleUnder([...reachedDown]);
  if (people > SCIM_GROUP_LIMITS.nestedPeopleReached) {
    return refuse(
      "too_wide",
      `nesting refused (too many people): this request moves ${people.toString()} people under group ${parent}'s roles; at most ${SCIM_GROUP_LIMITS.nestedPeopleReached.toString()} are allowed in one request`,
    );
  }
  return null;
}

/** The one filter shape a provider sends to find a group, which this service answers. */
export type ScimGroupFilter =
  | { readonly attribute: "displayName"; readonly value: string }
  | { readonly attribute: "externalId"; readonly value: string }
  | { readonly attribute: "id"; readonly value: string };

/**
 * `displayName eq "…"`, `externalId eq "…"` or `id eq "…"`. Anything else is `invalidFilter` rather
 * than ignored, for the reason `readUserFilter` gives (ADR-0359: an ignored filter answers with every
 * row, which is the rows the caller asked to exclude).
 */
export function readGroupFilter(raw: string | null): ScimGroupFilter | null | ScimError {
  if (raw === null || raw.trim() === "") return null;
  const clause = /^(\S+)\s+eq\s+"((?:[^"\\]|\\.)*)"$/i.exec(raw.trim());
  if (clause === null)
    return scimError(
      400,
      "invalidFilter",
      'only a single `attribute eq "value"` filter is supported',
    );
  const attr = canonical(clause[1] as string).toLowerCase();
  const value = (clause[2] as string).replace(/\\(.)/g, "$1");
  switch (attr) {
    case "displayname":
      return { attribute: "displayName", value };
    case "externalid":
      return { attribute: "externalId", value };
    case "id":
      return { attribute: "id", value: UUID_RE.test(value) ? value.toLowerCase() : "" };
    default:
      return scimError(
        400,
        "invalidFilter",
        `filtering groups on ${clause[1] as string} is not supported`,
      );
  }
}

/** Whether a request asked for the members to be left out (`excludedAttributes=members`), as Entra does. */
export function membersExcluded(params: URLSearchParams): boolean {
  const excluded = (params.get("excludedAttributes") ?? "")
    .split(",")
    .map((s) => canonical(s).toLowerCase());
  if (excluded.includes("members")) return true;
  const attributes = params.get("attributes");
  if (attributes === null || attributes.trim() === "") return false;
  return !attributes
    .split(",")
    .map((s) => canonical(s).toLowerCase())
    .includes("members");
}

/* --------------------------------------------------------------------------------- rendering */

/** A group's direct members as stored: people, and the groups inside it (ADR-0592). */
export interface ScimGroupMembers {
  readonly users: readonly string[];
  readonly groups: readonly string[];
}

/**
 * A group as SCIM renders it (RFC 7643 §4.2). Each member carries `value`, `$ref` and `type`: a
 * person is `type: "User"` with a `/Users/` reference, a group inside this one is `type: "Group"`
 * with a `/Groups/` reference. People come first, then groups, each sorted, so a response is stable.
 */
export function renderScimGroup(
  group: StoredScimGroup,
  members: ScimGroupMembers | null,
  origin: string,
): Record<string, unknown> {
  return {
    schemas: [SCIM_GROUP_SCHEMA],
    id: group.id,
    ...(group.externalId !== null ? { externalId: group.externalId } : {}),
    displayName: group.displayName,
    ...(members !== null
      ? {
          members: [
            ...[...members.users].sort().map((id) => ({
              value: id,
              $ref: `${origin}${SCIM_BASE_PATH}/Users/${id}`,
              type: "User",
            })),
            ...[...members.groups].sort().map((id) => ({
              value: id,
              $ref: `${origin}${SCIM_BASE_PATH}/Groups/${id}`,
              type: "Group",
            })),
          ],
        }
      : {}),
    meta: {
      resourceType: "Group",
      created: group.createdAt,
      lastModified: group.updatedAt,
      location: `${origin}${SCIM_BASE_PATH}/Groups/${group.id}`,
    },
  };
}

export function groupResourceType(origin: string): Record<string, unknown> {
  return {
    schemas: [SCIM_SCHEMA.resourceType],
    id: "Group",
    name: "Group",
    endpoint: "/Groups",
    description:
      "A group in the company's directory; it grants a role only when an administrator maps it to one",
    schema: SCIM_GROUP_SCHEMA,
    meta: {
      resourceType: "ResourceType",
      location: `${origin}${SCIM_BASE_PATH}/ResourceTypes/Group`,
    },
  };
}

export function groupSchema(origin: string): Record<string, unknown> {
  const attr = (
    name: string,
    type: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    name,
    type,
    multiValued: false,
    required: false,
    caseExact: false,
    mutability: "readWrite",
    returned: "default",
    uniqueness: "none",
    ...extra,
  });
  return {
    schemas: [SCIM_SCHEMA.schema],
    id: SCIM_GROUP_SCHEMA,
    name: "Group",
    description:
      "The attributes this service keeps for a group; any other attribute a provider sends is ignored",
    attributes: [
      // Unique and matched ignoring case (ADR-0602), so caseExact is false.
      attr("displayName", "string", { required: true, uniqueness: "server", caseExact: false }),
      attr("externalId", "string", { caseExact: true }),
      attr("members", "complex", {
        multiValued: true,
        subAttributes: [
          attr("value", "string", { mutability: "immutable" }),
          attr("$ref", "reference", { mutability: "immutable", referenceTypes: ["User", "Group"] }),
          attr("type", "string", { mutability: "immutable", canonicalValues: ["User", "Group"] }),
        ],
      }),
    ],
    meta: {
      resourceType: "Schema",
      location: `${origin}${SCIM_BASE_PATH}/Schemas/${SCIM_GROUP_SCHEMA}`,
    },
  };
}

/* ------------------------------------------------------------------------ the change itself */

/** The reads and writes a group change makes, inside one transaction holding the company's lock. */
export interface ScimGroupTx {
  /** Takes the company's provisioning lock (its connection row); `false` when it has no connection. */
  lock(): Promise<boolean>;
  groupById(id: string): Promise<StoredScimGroup | null>;
  /**
   * Fills `display_name_key` on any group stored before it existed (ADR-0602), under the lock. A
   * group whose key another group already holds keeps no key: the two names differ only in case and
   * were both accepted before the rule; matching still treats them as one name.
   */
  backfillDisplayNameKeys(): Promise<void>;
  groupMembers(groupId: string): Promise<readonly string[]>;
  insertGroup(input: {
    readonly id: string;
    readonly displayName: string;
    readonly externalId: string | null;
  }): Promise<StoredScimGroup>;
  updateGroup(
    id: string,
    input: { readonly displayName: string; readonly externalId: string | null },
  ): Promise<StoredScimGroup>;
  deleteGroup(id: string): Promise<void>;
  addMembers(groupId: string, userIds: readonly string[]): Promise<void>;
  removeMembers(groupId: string, userIds: readonly string[]): Promise<void>;
  /** Which of these ids name a group of this company; another company's group is never among them. */
  groupsByIds(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Every group-inside-group link of the company (ADR-0592). */
  groupEdges(): Promise<readonly GroupEdge[]>;
  addChildGroups(parentId: string, childIds: readonly string[]): Promise<void>;
  removeChildGroups(parentId: string, childIds: readonly string[]): Promise<void>;
  /**
   * Which of these ids name a person the provider may see in this company (adopted, or with a
   * membership that is not revoked), and whether each is adopted. Ids it omits name nobody here.
   */
  visibleMembers(
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, { readonly linked: boolean; readonly email: string }>>;
  /** Adopts a member the company added by hand, under their address, so their roles can be owned. */
  linkMember(userId: string, userName: string): Promise<void>;
  /** Every group of the company. */
  allGroups(): Promise<readonly StoredScimGroup[]>;
  /** The groups each of these people belongs to. */
  groupsOf(userIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>>;
  /** Every person directly in any of these groups. */
  membersOfGroups(groupIds: readonly string[]): Promise<readonly string[]>;
  /**
   * The people directly in any of these groups whose id sorts after `afterUserId` (all when null),
   * ascending and distinct, at most `limit` (ADR-0602): how a wide recalculation is read in pages.
   */
  membersOfGroupsPage(
    groupIds: readonly string[],
    afterUserId: string | null,
    limit: number,
  ): Promise<readonly string[]>;
  /** How many distinct people are directly in any of these groups, counted without reading them. */
  countMembersOfGroups(groupIds: readonly string[]): Promise<number>;
  mappings(): Promise<readonly ScimGroupRoleMapping[]>;
  /** Creates or replaces a mapping; a mapping being removed is no longer being removed after this. */
  upsertMapping(input: {
    readonly match: ScimGroupMatchKind;
    readonly value: string;
    readonly role: string;
    readonly actor: string;
  }): Promise<ScimGroupRoleMapping>;
  deleteMapping(match: ScimGroupMatchKind, value: string): Promise<boolean>;
  /** Marks these stored mappings (exact values) as being removed (ADR-0602). */
  markMappingsRemoving(match: ScimGroupMatchKind, values: readonly string[]): Promise<void>;
  /** The membership roles of these people, locked; a person with no membership here is omitted. */
  memberRoles(userIds: readonly string[]): Promise<ReadonlyMap<string, MemberRoles>>;
  setMemberRoles(
    userId: string,
    roles: { readonly secondaryRoles: readonly string[]; readonly groupRoles: readonly string[] },
  ): Promise<void>;
  /**
   * Ends every session the person holds (advances `meta.users.session_epoch`), so a role taken away
   * stops working at the next request rather than when their token expires: a session carries the
   * roles its sign-in read (ADR-0369), and nothing else re-reads them.
   */
  endSessions(userId: string): Promise<void>;
}

export type ScimGroupChange =
  | { readonly kind: "create"; readonly id: string; readonly desired: ScimGroupDesired }
  | { readonly kind: "replace"; readonly groupId: string; readonly desired: ScimGroupDesired }
  | { readonly kind: "patch"; readonly groupId: string; readonly ops: readonly GroupPatchOp[] }
  | { readonly kind: "delete"; readonly groupId: string }
  | {
      readonly kind: "map";
      readonly match: ScimGroupMatchKind;
      readonly value: string;
      readonly role: string;
      readonly actor: string;
    }
  | { readonly kind: "unmap"; readonly match: ScimGroupMatchKind; readonly value: string };

export type ScimGroupEventKind =
  | "scim.group_created"
  | "scim.group_updated"
  | "scim.group_deleted"
  | "admin.scim_group_role_mapped"
  | "admin.scim_group_role_unmapped";

/**
 * What a change is about to do, handed to the auditor **before** any write: the group-level act and
 * every person whose roles move. Group display names are left out — the audit log outlives an erasure
 * and a group can be named after a person — so the act names the group's id, counts and the role.
 */
export interface ScimGroupAuditPlan {
  /**
   * The group-level act; `null` for a batch of a mapping removal already recorded when it started
   * (ADR-0602), whose role changes are recorded on their own.
   */
  readonly event: {
    readonly kind: ScimGroupEventKind;
    readonly groupId: string | null;
    readonly after: Readonly<Record<string, unknown>>;
  } | null;
  readonly roleChanges: readonly RoleChange[];
}

/**
 * A mapping removal too wide for one transaction (ADR-0602): the stored rows (exact values) now
 * marked as being removed, which `continueMappingRemoval` finishes in bounded transactions.
 */
export interface MappingRemoval {
  readonly match: ScimGroupMatchKind;
  readonly values: readonly string[];
  /** How many people are below the groups the mapping names, read when the removal started. */
  readonly peopleBelow: number;
}

export type ScimGroupOutcome =
  | {
      readonly ok: true;
      readonly group: StoredScimGroup | null;
      readonly members: ScimGroupMembers;
      readonly roleChanges: readonly RoleChange[];
      /** Set when an unmap was too wide for one transaction and is being finished in batches. */
      readonly removal?: MappingRemoval;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "not_configured"
        | "not_found"
        | "mapping_absent"
        | "mappings_full"
        | "mapping_too_wide";
      readonly error: ScimError;
    }
  | { readonly ok: false; readonly reason: "invalid"; readonly error: ScimError }
  | {
      readonly ok: false;
      readonly reason: "nesting";
      readonly nesting: NestingRefusal;
      readonly error: ScimError;
    };

export interface ApplyGroupChangeOptions {
  /** The roles a group may grant right now: served by the company and not a platform authority. */
  readonly grantable: ReadonlySet<string>;
  /** Records the plan; a throw means it was not recorded and nothing must be written. */
  readonly audit: (plan: ScimGroupAuditPlan) => Promise<void>;
  /** The most people one transaction recalculates for a mapping change; defaults to the limit. */
  readonly peoplePerRecalculation?: number;
}

/** Thrown when the auditor refused: the transaction must roll back, and the caller answers 503. */
export class ScimGroupAuditRefused extends Error {
  constructor(readonly refusal: unknown) {
    super("the change could not be recorded");
    this.name = "ScimGroupAuditRefused";
  }
}

/** Thrown when a display name is taken by another group of the company; the route answers 409. */
export class ScimGroupNameTaken extends Error {
  constructor() {
    super("another group in this company already has this displayName");
    this.name = "ScimGroupNameTaken";
  }
}

/**
 * The groups each person is in once nesting is followed: their direct groups and every group any of
 * those sits inside, at any depth (ADR-0592). The walk keeps a visited set, so it ends on any graph.
 */
export function expandMembership(
  direct: ReadonlyMap<string, readonly string[]>,
  graph: GroupGraph,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [user, groups] of direct) out.set(user, [...graph.ancestors(groups)]);
  return out;
}

/**
 * Each person's groups as the User resource's `groups` attribute lists them (RFC 7643 §4.1.2,
 * ADR-0602): their direct groups as `direct`, and every group those sit inside, at any depth, as
 * `indirect`. `names` maps a group id to its display name; a group it does not name (it was deleted
 * between the reads) is left out rather than shown without a name. Direct first, then indirect, each
 * by display name then id, so a response is stable.
 */
export function userGroupsOf(
  direct: ReadonlyMap<string, readonly string[]>,
  graph: GroupGraph,
  names: ReadonlyMap<string, string>,
): Map<string, ScimUserGroup[]> {
  const order = (a: ScimUserGroup, b: ScimUserGroup): number =>
    a.display === b.display
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : a.display < b.display
        ? -1
        : 1;
  const out = new Map<string, ScimUserGroup[]>();
  for (const [user, groups] of direct) {
    const own = new Set(groups);
    const entry = (id: string, type: "direct" | "indirect"): ScimUserGroup[] => {
      const display = names.get(id);
      return display === undefined ? [] : [{ id, display, type }];
    };
    const directs = [...own].flatMap((id) => entry(id, "direct")).sort(order);
    const indirects = [...graph.ancestors(own)]
      .filter((id) => !own.has(id))
      .flatMap((id) => entry(id, "indirect"))
      .sort(order);
    out.set(user, [...directs, ...indirects]);
  }
  return out;
}

/**
 * The roles each person's groups grant, under the given mappings and grantable set. `membership`
 * must already include the groups reached through nesting (`expandMembership`).
 */
export function grantedRolesFor(
  userIds: readonly string[],
  membership: ReadonlyMap<string, readonly string[]>,
  groups: readonly StoredScimGroup[],
  mappings: readonly Pick<ScimGroupRoleMapping, "match" | "value" | "role">[],
  grantable: ReadonlySet<string>,
): Map<string, Set<string>> {
  const roleOfGroup = new Map<string, string>();
  for (const g of groups) {
    const mapped = mappedRoleOf(g, mappings);
    if (mapped !== null && grantable.has(mapped.role)) roleOfGroup.set(g.id, mapped.role);
  }
  const out = new Map<string, Set<string>>();
  for (const u of userIds) {
    const roles = new Set<string>();
    for (const gid of membership.get(u) ?? []) {
      const r = roleOfGroup.get(gid);
      if (r !== undefined) roles.add(r);
    }
    out.set(u, roles);
  }
  return out;
}

/**
 * Runs one group change: validates it against the company's current state, works out every person
 * whose roles move, hands the whole plan to the auditor, and only then writes. Runs inside the
 * transaction `tx` belongs to, after taking the company's lock, so two provider requests (or a
 * provider request and an administrator's mapping change) are decided one after the other, and the
 * second reads what the first committed.
 *
 * Nesting (ADR-0592): a person holds the role of every group they are in directly **and** of every
 * group those sit inside. So a change to which groups sit inside which recalculates everyone below
 * the link that moved, a rename or mapping change recalculates everyone below the group it names,
 * and the recalculation reads the after-state graph. Nothing is written until the plan is recorded.
 */
export async function applyGroupChange(
  tx: ScimGroupTx,
  change: ScimGroupChange,
  opts: ApplyGroupChangeOptions,
): Promise<ScimGroupOutcome> {
  if (!(await tx.lock())) {
    return {
      ok: false,
      reason: "not_configured",
      error: scimError(409, null, "SCIM is not set up for this company"),
    };
  }
  const notFound: ScimGroupOutcome = {
    ok: false,
    reason: "not_found",
    error: scimError(404, null, "no such group in this company"),
  };
  const invalid = (error: ScimError): ScimGroupOutcome => ({ ok: false, reason: "invalid", error });
  const ceiling = opts.peoplePerRecalculation ?? SCIM_GROUP_LIMITS.peoplePerRecalculation;

  await tx.backfillDisplayNameKeys();
  const graphBefore = GroupGraph.of(await tx.groupEdges());
  let groups = await tx.allGroups();

  // The group's state before and after, and who joined or left.
  let before: {
    group: StoredScimGroup;
    members: ReadonlySet<string>;
    groups: ReadonlySet<string>;
  } | null = null;
  let after: GroupState | null = null;
  if (change.kind === "replace" || change.kind === "patch" || change.kind === "delete") {
    const g = await tx.groupById(change.groupId);
    if (g === null) return notFound;
    before = {
      group: g,
      members: new Set(await tx.groupMembers(g.id)),
      groups: new Set(graphBefore.childrenOf(g.id)),
    };
  }

  // Which named members are groups. A member that says it is a Group must be one of this company's
  // groups (so another company's group is refused, not linked); one that says nothing is a group when
  // it names one of this company's groups, and otherwise a person, checked below. One with a type
  // that is neither (ADR-0602) is a person when this provider may see one by that id, otherwise a
  // group of this company, and refused when it is neither.
  const refs = namedMemberRefs(change);
  const askGroups = [...new Set(refs.filter((r) => r.type !== "User").map((r) => r.id))];
  const companyGroups = askGroups.length > 0 ? await tx.groupsByIds(askGroups) : new Set<string>();
  const missingGroups = refs
    .filter((r) => r.type === "Group" && !companyGroups.has(r.id))
    .map((r) => r.id);
  if (missingGroups.length > 0) {
    return invalid(
      scimError(
        400,
        "invalidValue",
        `no such group in this company: ${missingGroups.slice(0, 5).join(", ")}`,
      ),
    );
  }
  const unrecognised = [
    ...new Set(refs.filter((r) => r.unrecognisedType === true).map((r) => r.id)),
  ];
  const unrecognisedPeople =
    unrecognised.length > 0 ? await tx.visibleMembers(unrecognised) : new Map<string, unknown>();
  const neither = unrecognised.filter(
    (id) => !unrecognisedPeople.has(id) && !companyGroups.has(id),
  );
  if (neither.length > 0) {
    return invalid(
      scimError(
        400,
        "invalidValue",
        `no such user or group in this company: ${neither.slice(0, 5).join(", ")}`,
      ),
    );
  }
  const kindOf: MemberKindOf = (r) => {
    if (r.type !== null) return r.type;
    if (r.unrecognisedType === true) return unrecognisedPeople.has(r.id) ? "User" : "Group";
    return companyGroups.has(r.id) ? "Group" : "User";
  };

  if (change.kind === "create" || change.kind === "replace") {
    after = {
      displayName: change.desired.displayName,
      externalId: change.desired.externalId,
      members: new Set(change.desired.members.filter((r) => kindOf(r) === "User").map((r) => r.id)),
      groups: new Set(change.desired.members.filter((r) => kindOf(r) === "Group").map((r) => r.id)),
    };
  } else if (change.kind === "patch" && before !== null) {
    after = applyGroupPatch(
      {
        displayName: before.group.displayName,
        externalId: before.group.externalId,
        members: before.members,
        groups: before.groups,
      },
      change.ops,
      kindOf,
    );
  }

  // A new group's id is minted by the caller, so the audit row can name it before the insert.
  const pendingId = change.kind === "create" ? change.id : "";
  const groupId = before?.group.id ?? pendingId;

  let joined: string[] = [];
  let left: string[] = [];
  let addedGroups: string[] = [];
  let removedGroups: string[] = [];
  let toLink: { id: string; email: string }[] = [];
  let graphAfter = graphBefore;
  if (after !== null) {
    const prior = before?.members ?? new Set<string>();
    const priorGroups = before?.groups ?? new Set<string>();
    joined = [...after.members].filter((m) => !prior.has(m));
    left = [...prior].filter((m) => !after.members.has(m));
    addedGroups = [...after.groups].filter((g) => !priorGroups.has(g)).sort();
    removedGroups = [...priorGroups].filter((g) => !after.groups.has(g)).sort();
    graphAfter = graphBefore.withChildren(groupId, after.groups);
    if (joined.length > 0) {
      const visible = await tx.visibleMembers(joined);
      const unknown = joined.filter((id) => !visible.has(id));
      if (unknown.length > 0) {
        return invalid(
          scimError(
            400,
            "invalidValue",
            `no such user in this company: ${unknown.slice(0, 5).join(", ")}`,
          ),
        );
      }
      toLink = joined.flatMap((id) => {
        const v = visible.get(id);
        return v !== undefined && !v.linked ? [{ id, email: v.email }] : [];
      });
    }
    if (after.displayName !== before?.group.displayName) {
      // Case-insensitively (ADR-0602): the key the catalog's uniqueness is enforced over.
      const key = displayNameKey(after.displayName);
      const holder = groups.find(
        (g) => g.id !== before?.group.id && displayNameKey(g.displayName) === key,
      );
      if (holder !== undefined) {
        return invalid(
          scimError(
            409,
            "uniqueness",
            "another group in this company already has this displayName (names are compared ignoring case)",
          ),
        );
      }
    }
    const nesting = await checkNesting(
      groupId,
      addedGroups,
      graphAfter,
      async (gs) => (await tx.membersOfGroups(gs)).length,
    );
    if (nesting !== null)
      return { ok: false, reason: "nesting", nesting: nesting.refusal, error: nesting.error };
  }
  if (change.kind === "delete" && before !== null) {
    left = [...before.members];
    removedGroups = [...before.groups].sort();
    graphAfter = graphBefore.without(before.group.id);
  }

  // Mapping changes: which groups they reach, and the mapping set the recalculation must use. A
  // display-name mapping is the same target as any stored one whose name has the same key (ADR-0602),
  // so a new one replaces every such row and a removal takes them all.
  let mappings = await tx.mappings();
  let mappingTouches: string[] = [];
  let replacedMappings: readonly ScimGroupRoleMapping[] = [];
  if (change.kind === "map" || change.kind === "unmap") {
    const target = { match: change.match, value: change.value };
    replacedMappings = mappings.filter((m) => sameMappingTarget(m, target));
    const existing = replacedMappings.find((m) => m.value === change.value) ?? replacedMappings[0];
    if (change.kind === "unmap" && existing === undefined) {
      return {
        ok: false,
        reason: "mapping_absent",
        error: scimError(404, null, "no mapping names that group"),
      };
    }
    if (
      change.kind === "map" &&
      existing === undefined &&
      mappings.length >= SCIM_GROUP_LIMITS.mappings
    ) {
      return {
        ok: false,
        reason: "mappings_full",
        error: scimError(
          409,
          null,
          `a company may map at most ${SCIM_GROUP_LIMITS.mappings.toString()} groups`,
        ),
      };
    }
    mappingTouches = groups.filter((g) => mappingNamesGroup(target, g)).map((g) => g.id);

    // Bounded (ADR-0602): count the people below the groups this mapping names, reading at most one
    // past the ceiling, before any person's roles are read or locked.
    const below = [...graphBefore.descendants(mappingTouches)];
    const sample = below.length === 0 ? [] : await tx.membersOfGroupsPage(below, null, ceiling + 1);
    const wide = sample.length > ceiling;
    const alreadyRemoving = replacedMappings.some((m) => m.removingSince !== null);
    if (change.kind === "map" && wide) {
      return {
        ok: false,
        reason: "mapping_too_wide",
        error: scimError(
          409,
          null,
          `mapping refused (too many people): the groups this mapping names have more than ${ceiling.toString()} people` +
            " below them, the most one mapping change may recalculate; map a narrower group",
        ),
      };
    }
    if (change.kind === "unmap" && (wide || alreadyRemoving)) {
      // A revocation is never refused for size: it is marked here, so it grants nothing from now on to
      // anyone recalculated, and finished by `continueMappingRemoval` in transactions of at most
      // `ceiling` people each.
      const values = replacedMappings.map((m) => m.value);
      const peopleBelow = wide ? await tx.countMembersOfGroups(below) : sample.length;
      try {
        await opts.audit({
          event: {
            kind: "admin.scim_group_role_unmapped",
            groupId: null,
            after: {
              match: change.match,
              groupsMatched: mappingTouches.length,
              batched: true,
              peopleBelow,
              resumed: alreadyRemoving,
            },
          },
          roleChanges: [],
        });
      } catch (err) {
        throw new ScimGroupAuditRefused(err);
      }
      await tx.markMappingsRemoving(change.match, values);
      return {
        ok: true,
        group: null,
        members: { users: [], groups: [] },
        roleChanges: [],
        removal: { match: change.match, values, peopleBelow },
      };
    }
    mappings =
      change.kind === "map"
        ? [
            ...mappings.filter((m) => !sameMappingTarget(m, target)),
            {
              id: existing?.id ?? "",
              match: change.match,
              value: change.value,
              role: change.role,
              createdBy: existing?.createdBy ?? change.actor,
              updatedBy: change.actor,
              createdAt: existing?.createdAt ?? "",
              updatedAt: "",
              removingSince: null,
            },
          ]
        : mappings.filter((m) => !sameMappingTarget(m, target));
  }

  // The group list as it will be once the group-level write lands, for the recalculation.
  if (change.kind === "create" && after !== null) {
    groups = [
      ...groups,
      {
        id: pendingId,
        displayName: after.displayName,
        externalId: after.externalId,
        createdAt: "",
        updatedAt: "",
      },
    ];
  } else if (
    (change.kind === "replace" || change.kind === "patch") &&
    after !== null &&
    before !== null
  ) {
    groups = groups.map((g) =>
      g.id === before.group.id
        ? { ...g, displayName: after.displayName, externalId: after.externalId }
        : g,
    );
  } else if (change.kind === "delete" && before !== null) {
    groups = groups.filter((g) => g.id !== before.group.id);
  }

  // Everyone whose roles may move: who joined or left directly, and everyone below a group whose
  // place in the graph or whose carried role may have changed — a group put inside or taken out of
  // this one, this group itself when it is renamed or deleted, and the groups a mapping change names.
  // "Below" is read in both the before and the after graph, so a link removed and a link added are
  // both followed to the people they reach.
  const affected = new Set<string>([...joined, ...left]);
  const carriesChanged =
    after !== null &&
    before !== null &&
    (after.displayName !== before.group.displayName ||
      after.externalId !== before.group.externalId);
  const roots = new Set<string>([...addedGroups, ...removedGroups, ...mappingTouches]);
  if ((carriesChanged || change.kind === "delete") && before !== null) roots.add(before.group.id);
  if (roots.size > 0) {
    const below = new Set([...graphBefore.descendants(roots), ...graphAfter.descendants(roots)]);
    for (const m of await tx.membersOfGroups([...below])) affected.add(m);
  }

  // Each affected person's direct groups as they will be, so the recalculation reads the after-state
  // without having written yet: the auditor must see the plan before any write.
  const subjects = [...affected].sort();
  const currentRoles = await tx.memberRoles(subjects);
  const groupsNow = await tx.groupsOf(subjects);
  const directAfter = new Map<string, string[]>();
  for (const u of subjects) {
    const set = new Set(groupsNow.get(u) ?? []);
    if (change.kind === "delete") set.delete(groupId);
    else if (after !== null) {
      if (after.members.has(u)) set.add(groupId);
      else set.delete(groupId);
    }
    directAfter.set(u, [...set]);
  }
  const granted = grantedRolesFor(
    subjects,
    expandMembership(directAfter, graphAfter),
    groups,
    mappings,
    opts.grantable,
  );
  const roleChanges: RoleChange[] = [];
  for (const u of subjects) {
    const current = currentRoles.get(u);
    if (current === undefined) continue;
    const next = recalculateRoles(current, granted.get(u) ?? new Set());
    const ownedSame =
      next.groupRoles.length === current.groupRoles.length &&
      next.groupRoles.every((r) => current.groupRoles.includes(r));
    if (next.added.length === 0 && next.removed.length === 0 && ownedSame) continue;
    roleChanges.push({ userId: u, ...next });
  }

  const event = ((): ScimGroupAuditPlan["event"] => {
    switch (change.kind) {
      case "create":
        return {
          kind: "scim.group_created",
          groupId: change.id,
          after: {
            membersAdded: joined.length,
            groupsAdded: addedGroups.length,
            externalId: change.desired.externalId !== null,
            role: roleOf(after, mappings, opts.grantable),
          },
        };
      case "replace":
      case "patch":
        return {
          kind: "scim.group_updated",
          groupId: before?.group.id ?? null,
          after: {
            membersAdded: joined.length,
            membersRemoved: left.length,
            groupsAdded: addedGroups.length,
            groupsRemoved: removedGroups.length,
            renamed: carriesChanged && after?.displayName !== before?.group.displayName,
            externalIdChanged: after?.externalId !== before?.group.externalId,
            role: roleOf(after, mappings, opts.grantable),
          },
        };
      case "delete":
        return {
          kind: "scim.group_deleted",
          groupId: before?.group.id ?? null,
          after: {
            membersRemoved: left.length,
            groupsRemoved: removedGroups.length,
            containedIn: before === null ? 0 : graphBefore.parentsOf(before.group.id).size,
          },
        };
      case "map":
        return {
          kind: "admin.scim_group_role_mapped",
          groupId: null,
          after: { match: change.match, role: change.role, groupsMatched: mappingTouches.length },
        };
      case "unmap":
        return {
          kind: "admin.scim_group_role_unmapped",
          groupId: null,
          after: { match: change.match, groupsMatched: mappingTouches.length },
        };
    }
  })();

  try {
    await opts.audit({ event, roleChanges });
  } catch (err) {
    throw new ScimGroupAuditRefused(err);
  }

  // The writes, now that the plan is on record.
  let group: StoredScimGroup | null = before?.group ?? null;
  if (change.kind === "create" && after !== null) {
    group = await tx.insertGroup({
      id: change.id,
      displayName: after.displayName,
      externalId: after.externalId,
    });
  } else if (
    (change.kind === "replace" || change.kind === "patch") &&
    after !== null &&
    before !== null
  ) {
    if (
      after.displayName !== before.group.displayName ||
      after.externalId !== before.group.externalId
    ) {
      group = await tx.updateGroup(before.group.id, {
        displayName: after.displayName,
        externalId: after.externalId,
      });
    }
  } else if (change.kind === "delete" && before !== null) {
    // The store removes the group's member rows and every link it is an end of.
    await tx.deleteGroup(before.group.id);
    group = null;
  } else if (change.kind === "map") {
    // Another capitalisation of the same display name is replaced, not kept beside it (ADR-0602).
    for (const m of replacedMappings)
      if (m.value !== change.value) await tx.deleteMapping(m.match, m.value);
    await tx.upsertMapping({
      match: change.match,
      value: change.value,
      role: change.role,
      actor: change.actor,
    });
  } else if (change.kind === "unmap") {
    for (const m of replacedMappings) await tx.deleteMapping(m.match, m.value);
  }
  for (const l of toLink) await tx.linkMember(l.id, l.email);
  if (group !== null && change.kind !== "delete") {
    if (joined.length > 0) await tx.addMembers(group.id, joined);
    if (left.length > 0) await tx.removeMembers(group.id, left);
    if (addedGroups.length > 0) await tx.addChildGroups(group.id, addedGroups);
    if (removedGroups.length > 0) await tx.removeChildGroups(group.id, removedGroups);
  }
  for (const c of roleChanges) {
    await tx.setMemberRoles(c.userId, {
      secondaryRoles: c.secondaryRoles,
      groupRoles: c.groupRoles,
    });
    if (c.removed.length > 0) await tx.endSessions(c.userId);
  }

  const members: ScimGroupMembers =
    group === null
      ? { users: [], groups: [] }
      : {
          users: [...(after?.members ?? before?.members ?? [])].sort(),
          groups: [...(after?.groups ?? before?.groups ?? [])].sort(),
        };
  return { ok: true, group, members, roleChanges };
}

export interface MappingRemovalStep {
  /** No stored row is being removed any more: this batch deleted it, or another request did. */
  readonly done: boolean;
  /** Where the next batch starts; `null` once done. */
  readonly after: string | null;
  readonly roleChanges: readonly RoleChange[];
}

/**
 * One batch of a mapping removal too wide for one transaction (ADR-0602). Under the company's lock it
 * reads the stored rows still marked as being removed, takes the next `peoplePerRecalculation` people
 * (by id, after `after`) below the groups they name, recalculates them against the current mappings —
 * in which a mapping being removed grants nothing — records their role changes, and writes them. The
 * batch that finds no one left deletes the rows. Every batch reads what the previous committed, so a
 * concurrent change in between is decided against the current state; a re-mapping in between clears
 * the mark and ends the removal.
 */
export async function continueMappingRemoval(
  tx: ScimGroupTx,
  removal: {
    readonly match: ScimGroupMatchKind;
    readonly values: readonly string[];
    readonly after: string | null;
  },
  opts: ApplyGroupChangeOptions,
): Promise<
  | { readonly ok: true; readonly step: MappingRemovalStep }
  | { readonly ok: false; readonly reason: "not_configured"; readonly error: ScimError }
> {
  if (!(await tx.lock())) {
    return {
      ok: false,
      reason: "not_configured",
      error: scimError(409, null, "SCIM is not set up for this company"),
    };
  }
  const ceiling = opts.peoplePerRecalculation ?? SCIM_GROUP_LIMITS.peoplePerRecalculation;
  const mappings = await tx.mappings();
  const targets = mappings.filter(
    (m) =>
      m.match === removal.match && removal.values.includes(m.value) && m.removingSince !== null,
  );
  if (targets.length === 0) return { ok: true, step: { done: true, after: null, roleChanges: [] } };
  const groups = await tx.allGroups();
  const graph = GroupGraph.of(await tx.groupEdges());
  const touched = groups
    .filter((g) => targets.some((t) => mappingNamesGroup(t, g)))
    .map((g) => g.id);
  const below = [...graph.descendants(touched)];
  const slice =
    below.length === 0 ? [] : await tx.membersOfGroupsPage(below, removal.after, ceiling);
  const finishing = slice.length < ceiling;

  const currentRoles = await tx.memberRoles(slice);
  const direct = await tx.groupsOf(slice);
  const granted = grantedRolesFor(
    slice,
    expandMembership(direct, graph),
    groups,
    mappings,
    opts.grantable,
  );
  const roleChanges: RoleChange[] = [];
  for (const u of slice) {
    const current = currentRoles.get(u);
    if (current === undefined) continue;
    const next = recalculateRoles(current, granted.get(u) ?? new Set());
    const ownedSame =
      next.groupRoles.length === current.groupRoles.length &&
      next.groupRoles.every((r) => current.groupRoles.includes(r));
    if (next.added.length === 0 && next.removed.length === 0 && ownedSame) continue;
    roleChanges.push({ userId: u, ...next });
  }
  try {
    await opts.audit({ event: null, roleChanges });
  } catch (err) {
    throw new ScimGroupAuditRefused(err);
  }
  for (const c of roleChanges) {
    await tx.setMemberRoles(c.userId, {
      secondaryRoles: c.secondaryRoles,
      groupRoles: c.groupRoles,
    });
    if (c.removed.length > 0) await tx.endSessions(c.userId);
  }
  if (finishing) {
    for (const t of targets) await tx.deleteMapping(t.match, t.value);
    return { ok: true, step: { done: true, after: null, roleChanges } };
  }
  return {
    ok: true,
    step: { done: false, after: slice[slice.length - 1] ?? removal.after, roleChanges },
  };
}

function roleOf(
  state: GroupState | null,
  mappings: readonly ScimGroupRoleMapping[],
  grantable: ReadonlySet<string>,
): string | null {
  if (state === null) return null;
  const mapped = mappedRoleOf(state, mappings);
  return mapped !== null && grantable.has(mapped.role) ? mapped.role : null;
}
