# ADR-0580: SCIM groups map to roles

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0335, ADR-0369, ADR-0372, ADR-0448, ADR-0575 |

## Context

ADR-0575 served SCIM 2.0 user provisioning per company and left groups out on purpose: a role is
this workspace's decision, so everyone the identity provider created got one default role and the
administrator changed roles by hand. `/scim/v2/Groups` answered 404 and the discovery documents
listed only User.

That is where most companies run access from. In Entra ID and Okta, access is a group: put a person
in "Finance" and they get the finance tools; take them out and they lose them. Without groups, every
role beyond the default was a manual step in the console, and the provider could not take a role
away when someone changed teams.

The constraint ADR-0575 stated still holds: the provider must never decide a role by itself. A group
name arriving over SCIM is the provider's data; which role it carries is this company's decision.

## Decision

**`/scim/v2/Groups` is served, and a group grants a role only once a company administrator maps it
to one.**

- **The resource.** Create (201 with `Location`), get, list with `filter=displayName eq "…"` (also
  `externalId eq` and `id eq`), `excludedAttributes=members`, PATCH, PUT and DELETE. PATCH reads both
  providers' shapes: Entra's capitalised `Add`/`Remove`/`Replace` with a `members` path and a value
  list, and Okta's `remove` with `members[value eq "<id>"]` and a path-less `replace`. A rename is a
  PATCH of `displayName` or `externalId`. PATCH and DELETE answer 204, PUT 200.
  `ServiceProviderConfig`, `ResourceTypes` (now User and Group) and `Schemas` describe Groups.
- **Groups are stored, mappings are separate.** `meta.scim_groups` holds what the provider pushed
  (display name unique per company, so a second group with one name is `409 uniqueness`);
  `meta.scim_group_members` holds its members; `meta.scim_group_roles` holds the company's
  mappings. A mapping names the group by its ID in the provider (`external_id`) or by its display
  name (`display_name`) and names one role. It can be made before the provider sends the group. An
  unmapped group grants nothing. At most 200 mappings per company.
- **The same role rules as the default role.** A mapped role must be one the company declares and
  one the mapping administrator holds, and never a platform role (`scim_role_not_declared`,
  `scim_role_escalation`, `scim_role_platform`), checked when the mapping is made. Because a company
  may change its manifest later, every recalculation also re-checks that the role is still declared
  and is not a platform role; one that is not grants nothing (the console says so).
- **What a group does to a person.** A mapped group's role is added as a **secondary** role on that
  person's membership **in this company only**. The default (primary) role never moves. A person in
  no mapped group holds only the default role and whatever an administrator granted by hand.
- **Precedence, stated:**
  - Two groups mapping one role: the role stays while **any** group the person is in still maps to
    it. Leaving one of them changes nothing.
  - One group named by two mappings (one by ID, one by name): the mapping by ID wins, because a
    display name can be renamed in the provider and an ID cannot.
  - Display-name matching is exact and case-sensitive, because SCIM display names are.
  - A group only removes what groups added. `meta.scim_users.group_roles` records, per linked
    person, the roles their groups gave them; a role an administrator granted by hand is not in it
    and survives every group change, even if a group also grants it and is later removed.
- **Removing a role ends sessions.** A session carries the roles minted at sign-in (ADR-0369), so
  taking one away would otherwise keep working until the session expired. Every change that removes
  a role advances the person's `session_epoch` (ADR-0448) in the same transaction, and drops this
  process's cached session standing, so the old session is refused on its next request. A role
  added takes effect at the person's next sign-in.
- **One locked transaction, recorded first.** Every group change and every mapping change runs in
  one transaction under the company's SCIM connection row lock, computes the after-state, then
  writes the audit rows (one for the group or mapping act and one `scim.user_roles_changed` per
  person whose roles moved, naming the roles added and removed) **before** any write. If the audit
  cannot be written the whole change is refused (503) and nothing moves (ADR-0313's rule). Audit
  rows carry ids and role names, never group display names or addresses.
- **Members must be this company's people.** A member the provider names that is not a person in
  this company is `400 invalidValue`; a nested group is refused the same way. A person this company
  added by hand and the provider has not linked yet is linked on first appearance in a group, as
  ADR-0575 adopts them on a user write. Deprovisioning a person (`active:false` or DELETE) now also
  drops their group roles and removes them from every group.
- **The console.** Settings → SCIM gains a "Groups and roles" section in English and Arabic: map a
  group by ID or name to a role (from the roles the administrator may grant), list the mappings with
  how many pushed groups each matches and whether its role can still be granted, remove one (with a
  confirmation saying its people lose the role and are signed out), and list the groups the provider
  has sent with what each grants, with "Map this group" filling in the form.
- **Admin routes.** `GET /v1/admin/scim/groups`, `POST /v1/admin/scim/group-roles` and
  `POST /v1/admin/scim/group-roles/remove`, under `--scim-admin-role`, with their refusals declared
  in the API description. Two new refusal codes, `scim_group_mapping_absent` (404) and
  `scim_group_mappings_full` (409), are in both refusal catalogs.

## Alternatives considered

- **Take the group name as the role name.**
  - **Pros:** no mapping step.
  - **Cons:** the provider would decide roles, including a group named after a platform role.
  - **Why not:** ADR-0575's rule that a role is this workspace's decision.
- **Change the primary role from groups.**
  - **Pros:** a person in one group would have exactly one role.
  - **Cons:** the default role is what a provisioned person signs in with; a group change could
    leave someone with no usable role, and the order of two groups would decide the outcome.
  - **Why not:** secondary roles compose (ADR-0369), so adding them needs no ordering.
- **Recompute secondary roles from groups alone.**
  - **Pros:** simpler: no record of which roles groups added.
  - **Cons:** a role an administrator granted by hand would be taken away the first time any group
    changed.
  - **Why not:** that would make the console's own grants unreliable; `group_roles` keeps the two
    apart.
- **Leave sessions running until they expire.**
  - **Pros:** no session ends unexpectedly.
  - **Cons:** a person moved out of "Finance" keeps finance access for up to a session's lifetime.
  - **Why not:** removal is the point of the feature.

## Consequences

- An upgraded database needs `crossengin apply` once: three new tables and one column
  (`meta.scim_users.group_roles`). The catalog has 174 tables.
- Identity providers configured for ADR-0575 start pushing groups once their group provisioning is
  turned on; nothing changes for a company until it maps a group.
- Everyone a removed mapping or group change affects is signed out at once on this replica, and on
  other replicas within the session-standing cache's lifetime.

## Implementation notes

- `apps/operate-server/src/scim-groups.ts` is pure: body, patch and filter reading, rendering, the
  role recalculation (`recalculateRoles`), mapping precedence (`mappedRoleOf`) and
  `applyGroupChange`, which runs against a `ScimGroupTx` interface. `PostgresScimStore` implements it
  inside `inGroupTransaction`; `src/test-scim-group-fakes.ts` implements it in memory for tests.
- `scim-route.ts` serves the Group resource; `scim-admin-routes.ts` the three admin routes;
  `node.ts` wires the audit entity (`ScimGroup` / `User`) and the session-standing eviction.
- Count pins changed: tables 171 → 174; erasure examined tables 117 → 120 and 119 → 122;
  tenant-scoped tables 137 → 140; `meta.tenants.id` references 121 → 124; seven new CHECK columns in
  the admission census; one new value-set domain declaration (`scim_group_roles.match_kind` mirrors
  `SCIM_GROUP_MATCH_KINDS`); three record-read declarations in `pg-unreadable-rows.ts`.
- `deploy/README.md` describes the mapping and its precedence; its OIDC section no longer says SCIM
  is not built (ADR-0575 built it), and the test that pinned that sentence now pins its absence.

**Verified live** on PostgreSQL 16, compose order (apply 1108 statements, app role with DML on 148 of
174 tables, eraser role, document indexes), the API as `crossengin_app` with the shipped compose
command plus `--scim --scim-admin-role erp_admin`. 55 of 56 checks passed; the one failure was the
check's own header lookup (the `Location` header was present, in lower case):

- discovery lists User and Group; every mapping refusal (not configured, platform role, undeclared
  role, role the admin does not hold, bad match kind, unmapping an absent mapping);
- Entra's sequence: create a group with an ID and no members, look it up by display name with
  members excluded, add a member by PATCH (no role), map the ID to `controller` (one person
  changed, no session ended), rename the group (role kept, because the mapping is by ID);
- Okta's sequence: map "HR" by name before it exists, create it with a member (role granted), remove
  the member with `members[value eq]` (role removed, session epoch advanced), PUT two members;
- two groups mapping one role (leaving one keeps it; deleting the last takes it away); a member
  granted `hr_manager` by hand keeps it after leaving the group;
- duplicate display name 409, unknown member and nested group 400, unsupported filter 400, another
  company's token 404 on a group and 400 putting this company's person in its own group;
- unmapping changed two people and ended a session; deprovisioning dropped the group role and the
  group membership;
- a signed-in person's session carried the mapped role, was refused (401) as soon as their group
  was removed, and a fresh sign-in worked without that role;
- audit rows: 3 group created, 8 updated, 1 deleted, 3 mapped, 1 unmapped, 9 role changes, none
  carrying a group name or an address.

## Open questions

- **Display-name matching is case-sensitive.** A provider that changes a group's capitalisation
  breaks a by-name mapping; by-ID is the robust choice and the console says so.
- **No ETag or `If-Match`** on groups; a provider's concurrent writes are serialised by the lock and
  last writer wins.
- **Role additions wait for the next sign-in**; only removals end sessions.
- **Other replicas** stop a removed session within the session-standing cache's lifetime, not at
  once.
- **Subject-access exports** do not list a person's group memberships.
- **The admin overview lists at most 1,000 groups.**
- **The write audit's 503 (`audit_unavailable`) is not declared** on the two mapping routes, because
  the code is already declared elsewhere with a different sentence and the API description allows
  one body per code.
- **A group is not a team in the ERP**; it carries a role and nothing else.

## References

- RFC 7643 and RFC 7644 (SCIM 2.0 core schema and protocol).
- Microsoft Entra ID SCIM provisioning and Okta SCIM 2.0 group push documentation.
