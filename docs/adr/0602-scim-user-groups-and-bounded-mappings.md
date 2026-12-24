# ADR-0602: SCIM follow-ups — a person's groups, bounded mapping changes, a paged overview, and case-blind group names

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0575, ADR-0580, ADR-0592 |

## Context

ADR-0592 left five open questions about SCIM groups, and two of them were also open in ADR-0580 and
ADR-0575.

1. **A provider reading a person did not see their groups.** RFC 7643 §4.1.2 defines `groups` on the
   User resource: read-only, multi-valued, each entry naming a group and saying whether the person is
   in it directly or through a group inside it. We did not serve it, so a provider or tool reading a
   person could not see which groups put them where they are.
2. **A mapping change was unbounded.** Mapping a group to a role, or removing that mapping,
   recalculated everyone below the groups it named in one transaction, however many people that was.
   With nested groups (ADR-0592) one mapping can reach a whole directory.
3. **The admin overview read at most 1,000 groups.** A group whose ancestor was not among the first
   1,000 showed no inherited role, and a mapping's "groups matched" count was taken from the same
   truncated page.
4. **A member entry with a `type` other than `User` or `Group` was refused.** RFC 7643 lets a
   provider send any string there; the id alone decides what it names.
5. **Display-name matching was case-sensitive** (ADR-0580). A mapping to "Finance" did not reach a
   group the provider pushed as "FINANCE", while two groups "Finance" and "finance" could both exist,
   which no provider means.

## Decision

**1. `groups` on the User resource.** `GET /scim/v2/Users/{id}` and every list response carry each
person's groups in this company: the groups they belong to directly (`type: "direct"`) and every
group above those through groups inside groups (`type: "indirect"`), each with `value`, `$ref` and
`display`, direct first, then by display name. A group in another company can never appear: the read
is under the company's tenant context and carries `tenant_id = $1` in every statement. A person in no
group has no `groups` key. It is omitted when the request excludes it (`excludedAttributes=groups`),
and not computed then. Writing it is refused `400 mutability` for an explicit `groups` path in a
PATCH (RFC 7644 §3.5.2); a path-less replace that carries it is ignored, because providers send
their whole resource back that way. The schema endpoint lists the attribute as `readOnly`.

**2. A mapping change is bounded at 2,000 people** (`SCIM_GROUP_LIMITS.peoplePerRecalculation`).
Before any person's roles are read or locked, the change counts the distinct people below the groups
the mapping names, reading at most one past the ceiling.

- **Mapping** a group to a role over the ceiling is **refused**: `409 scim_group_mapping_too_wide`,
  nothing written. A grant is a new privilege; refusing it costs nothing, and the administrator can
  map a narrower group.
- **Removing** a mapping is **never refused for size**, because refusing a revocation leaves people
  holding a role somebody tried to take away. Over the ceiling, the mapping row is marked
  `removing_since` and recorded in the audit trail in the first transaction. From that commit on it
  grants nothing to anyone recalculated for any reason. Then the route runs `continueMappingRemoval`
  in separate transactions of at most 2,000 people each, by user id, each under the company's SCIM
  lock and each recording that batch's role changes. The batch that reaches the end of the list
  deletes the row. The answer carries `batches` and `peopleBelow`.
- If a batch fails, the answer is `503 scim_group_mapping_removal_incomplete`. The mark stays, so the
  role is already withheld from everyone recalculated after it, and sending the same removal again
  resumes from the start of the list (people already recalculated get no change). Re-mapping the
  group clears the mark.
- The console says when a removal ran in steps and shows a mapping still being removed.

We chose refusal for grants and batching for revocations rather than one policy for both. A queue was
not needed: the work is driven by the request and resumed by repeating it, so there is no worker and
no table of pending work to keep consistent.

**3. The overview is paged.** `GET /v1/admin/scim/groups?limit=&cursor=` returns up to `limit` groups
(1 to 500, default 200) in display-name order, keyset-paged on `(display_name, id)`, and `nextCursor`
when there are more. Each page also carries the groups above its groups that are not on it, so a
group's inherited role is resolved whatever page its ancestor is on, and each mapping's "groups
matched" is counted over the whole company in SQL, not over the page. A bad cursor or limit is
`400 invalid_request`. The console shows "Show more groups".

**4. An unrecognised member `type` is resolved by id.** A member entry whose `type` is neither `User`
nor `Group` (and whose `$ref`, if any, does not say) is looked up as a person visible to this
company, then as a group in this company. It is refused only when it is neither:
`400 invalidValue`, "no such user or group in this company". A `$ref` naming `Users` or `Groups`
still settles the kind.

**5. Group names match ignoring case.** `displayNameKey(name)` is NFC, then upper case, then lower
case, then NFC again, which folds `ß`/`SS`/`ss` and the Greek final sigma together. It is computed in
one place, the server, and stored. It is stored in a new nullable column
`meta.scim_groups.display_name_key` with a per-tenant unique constraint, so two groups whose names
differ only in case cannot both exist (`409 uniqueness`, "names are compared ignoring case"). A
`displayName eq` filter, a display-name mapping, and the overview's matched counts all compare keys.
A new mapping replaces any existing mapping whose value folds to the same key, and a removal removes
all of them.

**Migration.** Both new columns are nullable with no default, so the reconciler adds them to a
populated table (`add_column`, no backfill in SQL). Rows written before them are given a key on the
company's next SCIM group write, under the company's SCIM lock: oldest first, and a later group whose
name folds to a key already held stays without one. Until then, a row with no key is still found by
`lower(display_name)` in the filter and in the matched counts, which is right for ASCII names and
close for the rest.

## Alternatives considered

- **Refuse every change over the ceiling, removals included.**
  - **Pros:** one transaction per change, nothing to resume.
  - **Why not:** a removal refused for size leaves people holding a role an administrator tried to
    revoke, which is the wrong failure.
- **A background queue for wide changes.**
  - **Pros:** the request returns at once.
  - **Why not:** a worker, a pending-work table and its retry state, for a change an administrator
    makes rarely and is waiting on. The request-driven batches finish in the same request and are
    resumable by repeating it.
- **Case-insensitive matching with `lower()` only, no stored key.**
  - **Pros:** no column.
  - **Why not:** `lower()` in Postgres follows the database's collation and Node's `toLowerCase` does
    not, so the two sides could disagree on non-ASCII names, and no index or unique constraint can
    enforce the rule. A stored key computed in one place cannot disagree with itself.
- **Backfill the key in the migration.**
  - **Why not:** the reconciler does not run data changes, and a SQL fold would be `lower()` again.
    Backfilling under the company's lock, on its next write, uses the one fold.
- **A larger page size instead of paging.**
  - **Why not:** it moves the limit without removing it.

## Consequences

- **Positive:** providers see a person's groups; one mapping change can no longer hold a lock over an
  unbounded number of people; the console shows every group and the right inherited role; a provider
  sending an unusual member type works; group names behave the way providers and administrators
  expect.
- **Negative:** a wide removal leaves a window, between its batches, in which people not yet
  recalculated still hold the role; a stalled removal stays marked until someone repeats it;
  legacy case-twin groups keep one group without a key until renamed; mapping a group with more than
  2,000 people below it to a role is no longer possible and has to be done through narrower groups.

## Implementation notes

- `apps/operate-server/src/scim-groups.ts`: `displayNameKey`, `SCIM_GROUP_LIMITS`
  (`peoplePerRecalculation`, `overviewPageMax`, `overviewPageDefault`), `userGroupsOf`, the unrecognised
  member resolution, the bounded mapping block in `applyGroupChange`, and `continueMappingRemoval`.
- `apps/operate-server/src/scim-protocol.ts`: the `groups` attribute in the User schema and rendering,
  `userGroupsExcluded`, and the PATCH refusal.
- `apps/operate-server/src/scim-store.ts`: `userGroupsWithin` (one read of direct memberships and the
  company's group edges), `backfillDisplayNameKeys`, `membersOfGroupsPage`, `countMembersOfGroups`,
  `markMappingsRemoving`, `groupsByIdWithin`, and the paged `groupOverview`.
- `apps/operate-server/src/scim-admin-routes.ts`: the paged read, the two new refusals declared in the
  API description, and the batch loop.
- `packages/kernel/src/bootstrap/meta-schema.ts`: `meta.scim_groups.display_name_key` (CHECK length
  1..1024, unique per tenant) and `meta.scim_group_roles.removing_since`.
- Console: `apps/operate-web/app/admin/scim/page.tsx`, `lib/scim.ts`, both catalogs and both refusal
  catalogs.

## Verification

Offline: the operate-server SCIM tests (118, five files) cover the fold, the `groups` rendering and
exclusion, the PATCH refusal, unrecognised types both ways, the bounded map refusal, a removal run in
batches and resumed, fold-equal mappings, the paged overview with an ancestor off the page, and the
store's SQL (the key on insert and update, the backfill under the lock, the page and count reads, the
legacy fallback in the filter, the paged overview query). Kernel, kernel-pg, testing,
tenant-lifecycle-pg and operate-web suites pass with the catalog change.

Live, on PostgreSQL 16 in compose order (`crossengin apply`, `app-role.sql`, `eraser-role.sql`,
`document-indexes`), with the API connecting as `crossengin_app` (boot line: confined on all 145
policied tables) and `--scim --scim-admin-role erp_admin` beside the compose command's request-path
flags (the AI, workflow-worker, scheduler, FX, agent-run and chain flags were left out: they need
keys or background work this check does not use). A Python client sent Entra-shaped and Okta-shaped
requests:

- Controls: `ServiceProviderConfig` 200; a bad token 401; another company's token reading the first
  company's person 404, and adding them to its group with an unknown `type` 400.
- An Entra-shaped user create (no `type` on later member adds) and an Okta-shaped one (with
  `"groups": []` in the body) both 201, with no `groups` key. After an Entra `Add members` to
  Platform and an Okta `add` nesting Platform in Engineering, `GET /Users/{id}` carried Platform as
  `direct` and Engineering as `indirect`, each `$ref` ending `/scim/v2/Groups/{id}`;
  `excludedAttributes=groups` left it out; a `userName eq` list response carried both. A PATCH with
  `path: "groups"` was `400 mutability`; Entra's path-less `Replace` with `groups: []` in its value
  was 200 and changed nothing. The User schema lists `groups` read-only.
- "ENGINEERING" beside "Engineering" was `409 uniqueness`; "STRASSE" beside "Straße" was 409;
  `displayName eq "engineering"` found Engineering. Mapping `PLATFORM` (another case) granted the
  role to Platform's member; re-mapping as `platform` left one row; removing as `Platform` worked.
- A member with `type: "Person"` was added as a person, one with `type: "Team"` as a group, and an
  unknown id with `type: "Thing"` was 400.
- With `limit=2`, the overview paged through all eight groups across four pages with no repeats, and
  Platform, on a later page than Engineering, showed the role inherited from Engineering. A bad cursor
  and `limit=0` were 400.
- With 2,001 people seeded below a group, mapping it was `409 scim_group_mapping_too_wide` and wrote
  nothing. Removing an existing mapping of a 2,001-person group answered 200 with `batches: 2` and
  `peopleBelow: 2001`; none of the 2,001 kept the role and the mapping row was gone. Then a removal
  left mid-way was simulated (the row marked, the role put back on all 2,001): the overview showed the
  mapping as being removed, and sending the removal again answered `batches: 2`, `rolesChanged: 2001`,
  with no one left holding the role.
- Upgrade: with both new columns dropped from a populated database (11 groups), `crossengin apply
  --plan` showed three steps (two `add_column`, one guarded unique constraint) and nothing
  unreconciled; applying ran 3 of 3 and the re-plan was clean. A legacy twin ("platform" beside
  "Platform", newer) was inserted. Before any write a `displayName eq` filter still found a key-less
  group by `lower()`. The first group write gave every row a key except the newer twin, left the other
  company's key-less row alone, and refused a new case twin of a backfilled name.
- Found by review after that run and fixed: updating the key-less twin (a member PATCH that did not
  change its name) would have written its key and failed on the unique constraint. On a fresh cluster
  the same PATCH answered 200 with the twin still key-less, and renaming it to a free name gave it its
  key.

The cluster was deleted afterwards.

## Open questions

- **A provider's own group change is still unbounded.** Adding a group with 50,000 people below it
  under a mapped parent recalculates all of them in one transaction. The ceiling covers the
  administrator's mapping changes only; a provider change cannot be refused without the provider
  retrying it for ever, and batching it means the provider's request is answered before its effect.
- **The window during a wide removal.** People below the group but not yet reached keep the role until
  their batch commits. The batches run back to back in the same request, so the window is the length
  of the request, not of a schedule.
- **A stalled removal waits for a person.** If the process stops mid-removal, the mark stays and
  nothing resumes it until the administrator sends the removal again. The console shows the mapping
  as being removed, but nothing reminds anyone.
- **Legacy case-twins.** A company that already held "Finance" and "finance" keeps a key on the older
  one only. The newer is found by `lower()` until renamed (a `displayName eq` filter then returns
  both), and a new group cannot take its name.
- **Fold-uniqueness of mappings is enforced by the application,** not by a database constraint on the
  mapping table: a map replaces every fold-equal row under the company's lock.
- **The fallback `lower()` is approximate for non-ASCII names** until a row has its key.

## References

- RFC 7643 §4.1.2 (User `groups`, `direct` and `indirect`), §2.2 (`caseExact`), §4.2 (Group members).
- RFC 7644 §3.4.2.5 (`attributes`/`excludedAttributes`), §3.5.2 (PATCH, `mutability`).
- Microsoft Entra ID and Okta SCIM 2.0 provisioning documentation (request shapes used in the live
  check).
