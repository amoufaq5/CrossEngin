# ADR-0592: SCIM groups inside groups

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0335, ADR-0369, ADR-0448, ADR-0575, ADR-0580 |

## Context

ADR-0580 served `/scim/v2/Groups` and let a company administrator map a group to a role. It refused
a group as a member of another group (`400 invalidValue`, "nested groups are not supported"), on the
stated ground that silently flattening one would grant its members a role nobody mapped for them.

That refusal also blocked the ordinary case. Directories are nested: "Finance" contains "AP
clerks", and the access an administrator maps to "Finance" is meant for the clerks too. A provider
that pushes the nesting got a 400 and the company had to map every leaf group by hand.

What was missing, concretely:

- **Storage.** `meta.scim_group_members.user_id` holds person ids only. There was no place for a
  group id, and putting one in that column would make one column mean two things.
- **Reading the member's kind.** Entra ID and Okta both send a member as `{"value": "<id>"}` with no
  `type`. The old reader accepted any such id as a person and refused only an explicit
  `"type": "Group"`.
- **Recalculation.** A person's roles came from their direct groups only.
- **Bounds.** With nesting, one change can reach every person below a group, and a link can close a
  loop. Nothing bounded either.

## Decision

**A group may be a member of another group. A person holds the role of every group they are in
directly and of every group those sit inside, at any depth.** The ADR-0580 rules are unchanged:
a group grants nothing until a company administrator maps it, a mapped role must be one the company
declares and is never a platform role, and nothing crosses companies.

- **Storage.** A new table, `meta.scim_group_children` (`tenant_id`, `parent_group_id`,
  `child_group_id`), separate from `meta.scim_group_members`, so a user id and a group id never
  share a column. Both group columns reference `meta.scim_groups(id)` with `ON DELETE CASCADE`. A
  table CHECK refuses a group inside itself. It has tenant-isolation row security, and it is erased
  with the company.
- **What a member is.** `readMemberRefs` reads each member as an id plus the kind it declared: by
  `type` (`User` or `Group`, case-insensitive) or by a `$ref` ending in `/Users/<id>` or
  `/Groups/<id>`. A member that declares neither is resolved inside the change's transaction: it is
  a group if it names one of **this company's** groups, otherwise a person, who must be visible in
  this company as before. A member typed `Group` that is not one of this company's groups is
  `400 invalidValue`, "no such group in this company", so another company's group id is refused,
  not linked. Other `type` values, and a `type` that disagrees with `$ref`, are refused.
  A removal by id (Entra's `Remove` with a value list, Okta's `members[value eq "<id>"]`) takes the
  id out of both kinds of member.
- **Both providers' shapes.** Entra's capitalised `Add`/`Remove` with a `members` path and Okta's
  `add`, `remove` by filter path, path-less `replace`, whole-list `replace` and PUT all carry group
  members. GET (one group and the list) serves people as `type: "User"` with a `/Users/` `$ref` and
  nested groups as `type: "Group"` with a `/Groups/` `$ref` (RFC 7643 §4.2), people first, each
  sorted. The Group schema's `members.type` now lists `User` and `Group`.
- **Recalculation.** `applyGroupChange` reads the company's whole group graph under the lock,
  builds the after-state graph, and expands each affected person's direct groups to every group
  above them (`expandMembership`). Everyone whose roles may move is recalculated:
  - who joined or left the group directly;
  - everyone below a group put inside or taken out of this one;
  - everyone below this group when it is renamed or deleted;
  - everyone below the groups a mapping change names.

  "Below" is read in both the before and the after graph, so a removed link and an added link are
  both followed to the people they reach. A role a person still reaches by another path is kept.
- **Revocation.** Taking a group out of another, deleting a group, or unmapping an outer group
  removes what the link gave. As in ADR-0580, a removed role advances the person's `session_epoch`
  in the same transaction and drops this process's cached session standing.
- **Cycles.** A link that would put a group inside itself is refused before any write:
  `400 invalidValue`, with a detail that starts "nesting refused (cycle)" and names the path that
  already exists. A group naming itself is the same refusal. Every graph walk keeps a visited set,
  so a cycle in a hand-edited database is walked once and never looped on; the depth check reports
  such a cycle as a cycle refusal.
- **Bounds.** Refused past the bound, never truncated, and checked only for a change that **adds**
  nesting (`SCIM_GROUP_LIMITS`):
  - `nestingDepth` 8: the longest chain of links through any new link (9 levels);
  - `nestedGroupsReached` 500: the groups one new link brings into reach (the inner group and
    everything inside it, plus the outer group and everything it sits inside);
  - `nestedPeopleReached` 10,000: the people one request's new links move under the outer group.

  The refusals say "too deep", "too many groups" or "too many people" with the figures. A removal,
  a deletion or a mapping change is never refused for size and is always computed in full: refusing
  a revocation would leave access in place.
- **Same transaction, and why no update can be lost.** The recalculation and its writes happen in
  the change's own transaction. Every act that can change a person's group-derived roles takes the
  company's SCIM connection row lock (`SELECT … FOR UPDATE`) **before** reading anything. That covers
  a group create, PUT, PATCH or DELETE, an administrator's map or unmap, and a person's
  deprovisioning. Each act then reads the graph, the memberships, the mappings and the person's roles
  after it holds the lock, so it reads what the previous holder committed, and writes the result
  before releasing. Two changes are therefore applied one after the other, each against the other's
  committed result. The membership rows are also read `FOR UPDATE OF m`, so a console edit to the
  same membership waits as well. Nothing is deferred to a later job that could fail.
- **The audit plan** gains counts of groups added and removed (and, for a delete, how many groups
  contained it). It is recorded before any write and still carries no display names.
- **Defence in depth.** The store writes a link with an `INSERT … SELECT` that joins both ends to
  this company's groups and throws if it inserted fewer rows than asked. A foreign-key check does
  not apply row security, so the references alone would accept another company's group id.
- **Settings → SCIM.** `GET /v1/admin/scim/groups` adds `parentGroupIds`, `childGroupIds` and
  `inheritedRoles` (grantable roles from every group above) per group. The console shows how many
  groups a group contains and what its people inherit, in English and Arabic.

## Alternatives considered

- **Keep refusing nested groups.**
  - **Pros:** no graph, no bounds.
  - **Cons:** every leaf group has to be mapped by hand, and a provider's nesting is a 400.
  - **Why not:** the refusal's stated reason, that flattening grants a role nobody mapped, does not
    hold. The administrator mapped the outer group, and inheritance is what the directory says that
    mapping means.
- **Flatten nesting into `meta.scim_group_members`.**
  - **Pros:** no new table.
  - **Cons:** a removed link would have to know which flattened rows it created; the provider's GET
    of a group would show members it never sent.
  - **Why not:** it loses what the provider pushed, so it cannot be served back.
- **Store group members in `scim_group_members` with a kind column.**
  - **Pros:** one table.
  - **Cons:** `user_id` would hold group ids, and deleting a child group would not cascade.
  - **Why not:** one column meaning two things.
- **Recompute roles in a background job after each change.**
  - **Pros:** a large change returns at once.
  - **Cons:** between the change and the job a removed role keeps working, and a failed job loses
    the revocation.
  - **Why not:** ADR-0580 recalculates in the change's transaction, and nesting does not change why.
- **Bound every change, including removals.**
  - **Pros:** a hard ceiling on one request's cost.
  - **Cons:** a large group could not be taken out of another.
  - **Why not:** access would stay in place because revoking it was too big.

## Consequences

- An upgraded database needs `crossengin apply` once more, for one table. The catalog has
  179 tables.
- A provider that already pushed nesting and got 400s will succeed on its next push.
- Taking a nested group out of a mapped group signs its people out at once on this replica, as
  leaving a group does.
- A mapping change on a group with many people below it is computed in full in one request.

## Implementation notes

- `apps/operate-server/src/scim-groups.ts`:
  - reading: `ScimMemberRef` and `readMemberRefs`;
  - patching: `applyGroupPatch(state, ops, kindOf)`, where `GroupState` gains `groups`;
  - the graph: `GroupGraph`, `checkNesting` and `expandMembership`;
  - `applyGroupChange` reads `groupEdges` and resolves untyped members with `groupsByIds`.
- `ScimGroupTx` gains `groupsByIds`, `groupEdges`, `addChildGroups` and `removeChildGroups`.
  `PostgresScimStore.deleteGroup` removes the group's links at both ends. `listGroups`/`group`
  return `{users, groups}`, and `groupOverview` returns the edges. `test-scim-group-fakes.ts` mirrors
  all of it.
- Count pins changed: tables 178 → 179; `meta.tenants.id` references 128 → 129; tenant-scoped
  tables 144 → 145; erasure examined tables 124 → 125 and 126 → 127; one new table-level constraint
  in `emit.test.ts`'s list. App-role DML is now 153 of 179 tables.

**Verified live** on PostgreSQL 16 in compose order: `crossengin apply` ran 1,132 statements, then
`app-role` (DML on 153 of 179 tables), `eraser-role` and `document-indexes`. The API ran as
`crossengin_app` with the shipped compose command plus `--scim --scim-admin-role erp_admin`, over two
companies, each with a SCIM token from Settings → SCIM. 35 of 35 checks passed:

- The Group schema lists `User` and `Group` member types.
- **Entra's sequence**: an untyped member that names a group is stored as nested. A person in the
  inner group gains the outer group's mapped role. GET serves the member as
  `{"value", "$ref": ".../Groups/<id>", "type": "Group"}`. Removing the nested group takes the role
  away and advances the person's session epoch.
- **Okta's sequence**: a create with a typed `Group` member grants through it; removal by
  `members[value eq]` revokes the nested person's role while a direct member keeps theirs.
- A chain of three grants through two links; deleting the middle group revokes the role, and its
  links cascade away.
- A cycle and a self-membership are refused `400 invalidValue` "cycle", with no link written. A
  chain of 8 links is accepted and the ninth is refused "too deep", with the group not created.
- **Cross-company**: company A naming company B's group, typed or untyped, is 400; A patching B's
  group is 404; no cross-company link exists.
- Settings → SCIM's overview shows the inherited role and the parent. Unmapping an outer group
  revokes the role from a person two levels below and ends their session.
- The audit rows carry no group display names.
- As `crossengin_app` with company A's context, inserting a link row for company B is refused by
  row security; with no context the table reads empty.

Tests: `scim-groups.test.ts` covers reading both kinds of member, ordered patching, the graph on a
cycle, expansion, the cycle, depth and reach bounds, and grant-and-revoke through the in-memory
store. `scim-route.test.ts` covers Entra's and Okta's shapes, a chain with the middle deleted, a role
kept through a second path, the cycle and depth refusals over HTTP, and a person's id typed as a
Group. `scim-store.test.ts` covers the confined link insert, its refusal, and deleting links at
both ends. `scim-admin-routes.test.ts` covers the inherited role in the overview and unmapping
through nesting.

## Open questions

- **The User resource's `groups` attribute** (RFC 7643 §4.1.2, direct and indirect) is not served.
  A provider reading a person does not see their groups.
- **A mapping change is unbounded.** It recalculates everyone below the groups it names, however
  many. That is the right direction for a revocation, but a very large directory makes one slow
  request.
- **The admin overview lists at most 1,000 groups**, so a group whose ancestor is outside that page
  shows no inherited role for it.
- **An unrecognised member `type`** (anything but `User` or `Group`) is refused rather than resolved
  by id. No provider we know sends one; if one does, its pushes will fail loudly.
- **Display-name matching** is still case-sensitive (ADR-0580).

## References

- RFC 7643 §4.2 (Group resource, `members` with `value`, `$ref` and `type`) and RFC 7644.
- Microsoft Entra ID and Okta SCIM 2.0 group provisioning documentation.
