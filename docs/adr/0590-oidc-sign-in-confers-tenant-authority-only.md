# ADR-0590: An OIDC sign-in confers tenant authority only

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Deciders** | CrossEngin maintainers |
| **Supersedes** | — |
| **Superseded by** | — |

## Context

ADR-0589's independent review of SAML sign-in found that a tenant administrator could point the
tenant's identity provider at one they control, have it assert the platform operator's address, and
receive a session carrying the operator's membership roles in that tenant, `platform_admin`
included. It closed the hole for SAML by refusing a sign-in whose session would carry a
platform-authority role, and recorded that OIDC sign-in (ADR-0490) has the same gap.

The OIDC case differs in one respect and not in the one that matters. Configuring a tenant's OIDC
provider is a platform grant (`oidcAdminRoles` is `true` in `ROLE_OPTION_IS_PLATFORM_AUTHORITY`),
so a tenant administrator cannot repoint it. But the provider itself is the company's: its Entra,
Okta or Google Workspace administrators decide what addresses it asserts and marks verified. Whoever
runs it can assert the operator's address, and the sign-in then resolves to the operator's
membership like any other.

## Decision

An OIDC sign-in is refused with `platform_authority_not_federated` when the person's membership in
the tenant carries any role in `platformAuthorityRoles(options)`, as primary or secondary role. The
check runs on every sign-in, a subject linked earlier included, after the membership is read and
before the subject is linked or a session minted, so a refused first sign-in links nothing. It is a
refusal and not a stripping of roles, for SAML's reason: a session quietly missing roles its grant
names would look like a broken grant. The person does platform work after a password sign-in.

`platformAuthorityRoles` is a required field on the route's context, so no wiring can leave it out.
The refusal is logged like every other sign-in refusal; the browser sees the same 401.

## Consequences

- On the shipped stack the only platform role is `platform_admin`, so the operator signs in with
  the password in every tenant whose single sign-on is on. Ordinary members are unaffected.
- `deploy/README.md`'s OIDC section names the refusal.

## Verification

Unit tests in `oidc-login-route.test.ts`: the role as primary and as secondary refuses; a subject
linked before still refuses; a refused first sign-in links nothing and stamps nothing; the
declared-refusal list covers the new member. Not run live: the route, the store and the mint are the
ones ADR-0490 verified live, and the new step reads only the membership roles that path already
resolves.

## Open questions

- The rest of ADR-0589's open items apply to OIDC as well, chiefly that a first sign-in links by
  verified address, so a provider that lets users edit their own address allows takeover of another
  member of the same tenant.
