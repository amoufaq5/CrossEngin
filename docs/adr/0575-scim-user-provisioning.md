# ADR-0575: SCIM 2.0 user provisioning, per company

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0335, ADR-0364, ADR-0448, ADR-0490, ADR-0501 |

## Context

A company's people live in its identity provider (Microsoft Entra ID, Okta, Google). Until now nothing
could create, update or deactivate them here: a platform operator provisioned each `meta.users` row
and membership by hand (ADR-0335), and ADR-0490's OpenID Connect sign-in deliberately creates nobody —
it requires a person to already hold a row and an active membership. So a company using single sign-on
still had an operator in the loop for every joiner and every leaver, and a leaver kept their membership
until somebody remembered to revoke it.

`@crossengin/sso` has modelled SCIM since Phase 1 (filter parsing, PATCH and bulk schemas) with zero
importers, and the catalog carries two Phase-1 tables for it, `meta.scim_clients` and
`meta.scim_provisioning`, both declared writerless.

## Decision

`--scim` (off by default; requires a Postgres store and at least one `--scim-admin-role`) serves SCIM
2.0 (RFC 7643 / RFC 7644) user provisioning, one connection per company.

1. **A per-company bearer token.** Settings → SCIM (`/v1/admin/scim`, a person holding a
   `--scim-admin-role` role) chooses the default role and issues `ces_<tenant uuid>_<32 random bytes>`,
   shown once with `cache-control: no-store`, stored as the SHA-256 of the whole token in the new
   `meta.scim_connections` (one row per tenant), revocable, replaceable. This is ADR-0501's agent token
   for its reasons: the token names its tenant, so the lookup runs under that tenant's row-level
   context and the table needs no cross-tenant read arm; the digest covers the whole token, so a secret
   cannot be moved onto another tenant's id (a company-A secret relabelled as company B is a 401); and a
   plain digest because the input is uniformly random. One base URL (`<api>/scim/v2`) serves every
   company.

2. **The endpoints.** `/scim/v2/Users` (list with `filter=userName eq "…"`, also `externalId`, `id`
   and `emails.value` / `emails[type eq "work"].value`; `startIndex`/`count`), `Users/{id}` GET, PUT,
   PATCH and DELETE, `ServiceProviderConfig`, `Schemas`, `ResourceTypes`. Answers are
   `application/scim+json`, errors are RFC 7644 §3.12 bodies. They are an interceptor ahead of the
   gateway, because a provider presents the token as `Authorization: Bearer`, which the gateway's auth
   stage reads as a JWT; declared in `served-surface.ts` as the `scim` out-of-registry surface and so in
   the API description's coverage gaps. A request that fails to authenticate is counted by the login's
   per-client pre-authentication limiter; one that authenticates is not throttled by it. PATCH reads
   both forms providers send — Entra's one-operation-per-attribute with a capitalised `op` and string
   booleans (`"False"`), and Okta's path-less `{"op":"replace","value":{"active":false}}`.

3. **What a provisioned person is.** A `meta.users` row and a membership in this company with the
   default role, plus a `meta.scim_users` link row holding the provider's own values (`userName`,
   `externalId`, given and family names — `meta.users` keeps an address and a display name only). A
   provider that turns a person off (`active: false`) or deletes them **revokes this company's
   membership and nothing else**: the person, and every other company's membership, are untouched, and
   no row is deleted. A deleted person stops being a SCIM resource (the link goes) while the revoked
   membership stays as history; a deactivated one stays a resource with `active: false`. A person the
   company added by hand is visible to the provider's `userName` lookup and adopted on its first write.

4. **Linking an existing address — the rule, against ADR-0490.** ADR-0490 decided that a sign-in
   *matches* a person and never makes anyone a member, because an address match is much weaker than a
   grant an operator made. A SCIM token is a delegated grant, but only of **this company's** authority.
   So, for a create whose address already has a `meta.users` row:
   - the person holds a membership **here** → linked (the provider manages that membership from now);
   - the person holds **no** membership anywhere, in any status → linked and granted (no company holds
     them);
   - the person holds a membership in **another** company and none here → **409 `uniqueness`**:
     whether a person another company holds should also join this one is not this company's
     directory's to decide. An operator grants it; afterwards the provider adopts it;
   - the account is suspended or retired by the platform operator → 409.

   And for any update, a person who also belongs to another company **keeps their address and display
   name** (403): `meta.users` is one row per person, so changing it here changes how every other
   company sees them and the address they sign in with there. Activation and the link row's fields are
   always this company's. A person the platform operator suspended cannot be switched on (403).

5. **Roles.** The default role must be one the company is served (its pack's or its own design's roles,
   through the same resolver the gateway cache builds with), must not be a platform authority (H-04,
   `platformAuthorityRoles`), and must be held by the administrator who chooses it
   (`scim_role_escalation`, ADR-0448's no-escalation rule): the token's every grant is that role. It is
   checked again at each grant, since the manifest may change; a role no longer grantable answers 409
   until an administrator chooses another. `--scim-admin-role` is a tenant-scoped grant in
   `ROLE_OPTION_IS_PLATFORM_AUTHORITY`.

6. **Groups are not provisioned.** `/scim/v2/Groups` answers a SCIM 404 and `ServiceProviderConfig`
   and `ResourceTypes` name only Users. A group-to-role mapping would let a third party's directory
   decide roles: the token would then carry the power to grant every role the mapping names, bounded by
   the roles of whoever set the mapping up *at the moment of use*, which means re-reading that person's
   grants on every group write and deciding what a revoked administrator's mapping still grants. Roles
   stay a decision made in this workspace (Platform → Users, or an operator).

7. **Audit, before the write.** Every SCIM write is recorded in `meta.audit_log` at the company's scope
   before it is made — `scim.user_provisioned`, `scim.user_linked`, `scim.user_updated`,
   `scim.user_deactivated`, `scim.user_reactivated`, `scim.user_deprovisioned`, actor `system`, reason
   `scim:<connection id>` — and an unrecordable one is a 503 with nothing written. The rows name *which*
   fields changed and never an address or a name, because the audit log outlives an Article 17 erasure.
   Settings changes are `admin.scim_settings_changed`, `admin.scim_token_issued`,
   `admin.scim_token_revoked`, by the person. A refusal changes nothing and is a log line.

8. **Ignored on purpose.** An attribute this service does not keep (`title`, `phoneNumbers`, the
   enterprise extension's `department`, …) is ignored rather than refused, because refusing fails every
   Entra user on its default mapping and RFC 7643 lets a provider not support an attribute; the
   `Schemas` document names exactly what is kept. A malformed path is still `invalidPath`. A `password`
   is ignored too: a provisioned person signs in through the company's OIDC provider, whose
   precondition (a row and an active membership) is exactly what provisioning supplies, or with a
   password an operator sets. A compound or non-`eq` filter is `invalidFilter`, never ignored, because
   ignoring a filter answers with every member (ADR-0359).

## Alternatives considered

- **Write `meta.scim_clients` / `meta.scim_provisioning`.**
  - **Why not:** `scim_clients.provider_id` is NOT NULL and references `meta.sso_providers`, which
    nothing writes (ADR-0490 measured why OIDC uses `meta.tenant_oidc_providers`), so a company could
    not provision without a provider row nobody creates; `created_by` / `revoked_by` reference
    `meta.users ON DELETE RESTRICT`, ADR-0335's actor class. `scim_provisioning` is a per-request log
    with NOT NULL keys into both. Both are now declared `superseded` by the new tables (and by
    `meta.audit_log` for the log).
- **Let the gateway authenticate the SCIM token** (an opaque-token lookup at stage 5).
  - **Why not:** `bearer_opaque` is `indistinguishable` in `AUTH_SCHEME_SUPPORT` — `Bearer` belongs to
    `bearer_jwt` — and SCIM providers send the token only as `Authorization: Bearer`. An interceptor that
    owns `/scim/v2` is the login's and the careers intake's existing shape.
- **Take over any existing address** (link and grant whoever holds it).
  - **Why not:** one company's directory would then decide that a person another company holds joins
    it, and later rename them everywhere. Refused by name instead (item 4).
- **Refuse unknown attributes.**
  - **Why not:** every Entra deployment sends attributes outside the kept set by default.
- **Map groups to roles.** Item 6.
- **A separate grant per act** (one role to choose the role, another to issue the token).
  - **Why not:** both are the same delegation; `--agent-admin-role` is the precedent for one grant.

## Consequences

- **Positive:** joiners and leavers flow from the company's directory; a leaver loses access to the
  company when the provider deactivates them, with an audit row. OIDC sign-in plus SCIM is the complete
  enterprise identity story for a company, without just-in-time provisioning.
- **Negative:** an existing address in another company is an oracle for the token holder (409 versus
  201) — the same one the operator's provisioning route has, bounded by the token being the company
  administrator's secret. A person in two companies gets a provider error on a rename until the names
  are aligned. Membership revocation takes effect on a live session within the membership directory's
  30-second window (ADR-0381), as an operator's revocation does.
- **Neutral:** two tenant-scoped tables (163 in the catalog), erased with the company and not fenced;
  one more out-of-registry surface (seven interceptors).
- **Reversibility:** drop `--scim`; the tables are inert, the memberships and users it created are
  ordinary rows.

## Implementation notes

- `apps/operate-server/src/scim-protocol.ts` (pure wire format), `scim-store.ts` (`PostgresScimStore`:
  connection, member view, one-transaction writes through `PostgresUserStore.provisionWithin` /
  `grantMembershipWithin` / the new `transitionMembershipStatusWithin`, so ADR-0567's membership
  outbox still fires), `scim-route.ts` (interceptor, auth, rules, audit), `scim-admin-routes.ts`.
- Visibility: a provider sees a member iff it has adopted them (a link row) or their membership is not
  revoked.
- Upgrade: the two tables are new, so an upgraded database needs `crossengin apply`; nothing else
  moves.
- Console: `/admin/scim` (Settings → SCIM) in English and Arabic.

## Verified live

On PostgreSQL 16 in compose order (`crossengin apply` 1,065 statements; `app-role` reporting DML on
138 of 163 tables; `column-schema`; `eraser-role`; `document-indexes`), the API as the confined
`crossengin_app` role with the shipped compose `command:` plus `--scim --scim-admin-role erp_admin`,
two companies each with an `erp_admin` signed in by password — 45 checks, all passing:

- Settings: the assignable roles name `erp_admin` and not `platform_admin`; issuing before a role is
  chosen is 409 `scim_not_configured`; a platform role and a role the admin does not hold are 422
  (`scim_role_platform` / `scim_role_escalation`); the token is returned once with `no-store` and not
  readable back; revoking it makes the next SCIM request a 401.
- Discovery: `ServiceProviderConfig` (`application/scim+json`, patch supported), `ResourceTypes`
  (User only), `Schemas`; `/Groups` a SCIM 404.
- Entra's flow: the connection-test lookup (0 results), its create body (enterprise extension, `title`
  ignored) → 201 with `Location`, the `userName eq` lookup finding it, `PATCH {"op":"Replace",
  "path":"active","value":"False"}` → `active: false` with the company-A membership `revoked` and the
  person still `active`; Okta's `PUT` (password ignored) reactivating and renaming; Okta's path-less
  `PATCH {"op":"replace","value":{"active":false}}`; DELETE → 204, then 404, the person kept.
- Isolation: company A's secret relabelled with company B's id is 401; B's token reading or
  deactivating A's person is 404; A cannot take over B's administrator, and B cannot claim a person A
  provisioned (409 `uniqueness`); a person in both companies cannot be renamed by A (403) and A's
  deactivation leaves B's membership active.
- A hand-added member is found by the lookup and adopted by a create naming them.
- `meta.audit_log` holds one `scim.user_*` row per write at the company's scope, actor `system`,
  reason `scim:<connection id>`, and no row mentions the person's name; with `INSERT` on the audit log
  revoked from the app role a create is 503 and no `meta.users` row exists; restored, 201.
- A suspended company's writes are 403 and its reads 200; as the app role with no tenant context
  `meta.scim_connections` reads 0 rows.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Groups → roles, bounded by the mapping author's roles at use, if a customer needs it. | platform | 2027-03-31 |
| `meta.scim_users` holds given and family names; the subject-access export (ADR-0488) does not read it yet. | platform | 2027-02-28 |
| A per-connection rate limit for an authenticated provider (today only failed authentication is counted). | platform | 2027-02-28 |
| Revoking a membership does not drop this replica's cached membership answer at once (30 s window). | platform | 2027-02-28 |
| The other-company check reads memberships one tenant at a time (`membershipsOfUser`, the confined role's only cross-tenant route to them), so a create costs one query per tenant on the deployment. | platform | 2027-03-31 |
| ETags and `If-Match` (RFC 7644 §3.14) are not supported; a concurrent operator edit and a provider write are last-writer-wins on the link fields. | platform | 2027-03-31 |

## References

- RFC 7643 (SCIM Core Schema), RFC 7644 (SCIM Protocol).
- Microsoft Entra ID SCIM provisioning guide; Okta SCIM 2.0 guide.
- ADR-0335, ADR-0364, ADR-0381, ADR-0448, ADR-0490, ADR-0501.
