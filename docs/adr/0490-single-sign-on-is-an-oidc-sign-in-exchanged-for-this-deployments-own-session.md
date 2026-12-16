# ADR-0490: Single sign-on is an OIDC sign-in exchanged for this deployment's own session

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-12 |
| **Authors** | CrossEngin team |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0331, ADR-0335, ADR-0358, ADR-0369, ADR-0381, ADR-0417, ADR-0447, ADR-0448 |

## Context

Register P1.9: SAML, OIDC and SCIM were contracts only. `@crossengin/sso` had zero importers, its
five tables were declared `unbuilt_subsystem`, and ADR-0417 had to correct `deploy/README.md`, which
offered `--jwks-url` as the route to "real end-users" — a route that does not boot beside
`--credential-login` and would refuse every RS256 token an ordinary identity provider issues. So a
tenant whose people already have an identity provider had no way to let them use it. The owner
decided to build OIDC sign-in (authorization code + PKCE) and leave SAML and SCIM out of scope.

Measured before designing:

- **`meta.sso_providers` cannot hold an OIDC client this deployment uses.** It keeps
  `client_secret_sha256` — a digest is what you keep of a secret you only *compare*, and a
  confidential client must *present* its secret to the token endpoint. Its `created_by` is
  `UUID NOT NULL REFERENCES meta.users ON DELETE RESTRICT`, which is ADR-0335's actor-column class
  (the actor becomes undeletable for having acted), and removing that reference on an existing
  deployment needs `--allow-loosening`. `OidcProviderConfigSchema` stores the endpoints statically
  and requires a JIT policy, while the owner's decision is discovery plus *no* JIT. So the new
  tables are new, and the second model of one concept is recorded (register P3.2) rather than
  hidden — `meta.sso_providers` is still the SAML-shaped declaration, and its storeless note now
  says where OIDC lives.
- **The existing `OidcDiscoveryDocSchema` would refuse real providers.** Its
  `token_endpoint_auth_methods_supported` is a closed enum without RFC 8705's `tls_client_auth`, so
  a provider advertising that method fails the parse even though this client never uses it. The
  discovery reader here reads the fields it needs and nothing else.
- **The gateway must not learn to trust a provider's token.** `verifyBearerJwt` accepts EdDSA only
  and every authorization decision in the gateway is keyed on this deployment's own claims
  (ADR-0369's `scope`, ADR-0381's session epoch). An IdP token on the request path would be a second
  principal model.

## Decision

**An identity provider is asked who a person is, once, at sign-in; the API verifies the answer and
mints its own session token through the password login's mint.** Nothing on the request path ever
sees a provider token, and `verifyBearerJwt` is unchanged.

1. **Per-tenant configuration**, in `meta.tenant_oidc_providers` (one row per tenant: issuer, client
   id, sealed client secret or NULL for a public client, allowed email domains, scopes, enabled,
   `updated_by` TEXT with no reference — ADR-0335's rule). `GET/PUT/DELETE
   /v1/platform/tenants/{id}/oidc-provider` behind `--oidc-admin-role` (a platform authority), every
   write audited **before** it lands and refused 503 if it cannot be recorded (ADR-0313). `PUT`
   fetches the issuer's discovery document first, so a typo is a 422 rather than a broken sign-in.
   A body that omits `clientSecret` keeps the stored one only for the same issuer and client id.
2. **The client secret is sealed, never stored in the clear and never on argv.** AES-256-GCM under
   `HKDF(OIDC_SSO_SECRET, salt = tenantId, info = "crossengin.oidc-client-secret.v1")` with the
   tenant id in the associated data, so a sealed value copied to another tenant's row does not open.
   `OIDC_SSO_SECRET` is environment-only and refused at boot if weak or a placeholder
   (`parseOidcSsoSecret`, the `refuseWeakSecret` idiom).
3. **The flow.** `GET /v1/auth/oidc/start?tenant=<slug>&binding_hash=…` (an out-of-registry
   interceptor, declared in `served-surface.ts`) returns the authorization URL with a sealed,
   10-minute state carrying the nonce, the PKCE verifier, a hash of a browser binding and a
   fingerprint of the provider; the state key is a second HKDF label, so it is per tenant too.
   `POST /v1/auth/oidc/callback {code, state, binding}` opens the state, checks the binding (login
   CSRF: a code minted for one browser cannot be finished in another), re-reads the tenant and the
   provider, exchanges the code, verifies the ID token, and maps the person.
4. **The ID token verifier is pure** (`packages/sso/src/id-token-verify.ts`): RS256, ES256 and
   EdDSA through `node:crypto` (a total map refuses everything else, `none` and `HS*` included;
   RSA under 2048 bits refused), the signature checked before any claim is believed, then `iss`
   exactly, `aud` containing the client id with the `azp` rule, `exp`/`nbf`/`iat` with skew and a
   maximum age, the nonce, and `at_hash` when an access token came back. 17 named refusals.
   Discovery and JWKS are cached (1 h) and the JWKS is re-fetched on an unknown `kid`, at most once
   a minute.
5. **Mapping is matching, never provisioning.** The address must be marked `email_verified: true`
   (a string `"true"` or an absent claim is refused) and its domain must be in the tenant's list.
   The person must already hold a `meta.users` row and an active membership in the tenant; a sign-in
   creates nothing (`user_unknown`, by name). On the first sign-in the `(tenant, issuer, subject)` is
   linked to the user in `meta.tenant_oidc_subjects`, and from then on the **subject** decides the
   user, so an address reassigned at the provider cannot hand over the account
   (`subject_conflict`). The link is written last, after every other check admitted the person.
6. **Refusal uniformity.** Every callback refusal is one identical 401 body; the 16 reasons go to the
   log. Start answers one identical 404 for an unknown workspace, one with no provider and one in a
   state that blocks reads. The tenant-state predicate is the password login's own function
   (`loginTenantBlocksAccess`), not a second spelling of it.
7. **Same mint, same audit rule.** The callback's success is the login's `LoginOutcome` and the
   login's mint; a success is recorded as `auth.login_oidc` and refused 503 if it cannot be
   (the password login's rule: a session nobody can account for is not handed out). Only
   `last_login_at` is stamped (`recordFederatedLogin`), not the password lockout's columns. Both
   paths go through the pre-authentication limiter, and the callback admits at most 16 concurrent
   code exchanges.
8. **operate-web.** `/login` gains *Sign in with single sign-on* (workspace slug). `POST
   /api/auth/oidc/start` applies the proxy's provenance check, mints the binding, keeps it in a
   `SameSite=Lax` cookie scoped to `/api/auth/oidc`, and returns the URL; `GET
   /api/auth/oidc/callback` finishes the exchange and sets the **same** `httpOnly`,
   `SameSite=Strict` session cookie as the password login. Because that cookie is Strict and the
   callback arrives as a cross-site navigation, the callback answers a small HTML page that
   meta-refreshes to the destination, so the follow-up request is same-site. The post-login path is
   sanitized twice (start and callback, ADR-0447).

**SAML and SCIM are not built**, and the docs say so.

## Alternatives considered

- **Reuse `meta.sso_providers` and `OidcProviderConfigSchema`.**
  - **Why not:** measured above — a digest cannot be presented, the actor reference is ADR-0335's
    class and needs `--allow-loosening` to remove, and the schema stores what discovery should
    supply and demands a JIT policy the decision refuses.
- **Let the gateway accept the provider's ID token.**
  - **Why not:** a second principal model on every request; revocation, `scope` roles and the
    session epoch are all this deployment's claims, and an IdP token carries none of them.
- **Store the state server-side (a replay table) instead of sealing it.**
  - **Why not:** the code is single-use at the provider and PKCE binds it to the verifier only this
    server holds, so a replayed state cannot be finished; a table would add a write per sign-in and a
    sweep for nothing the seal does not already give. Measured live: replaying a code answers the
    uniform 401 (`code_refused: invalid_grant`).
- **Just-in-time provisioning.**
  - **Why not:** the owner's decision, and the reason is real: a sign-in would then decide who is a
    member, and `allowedEmailDomains` is a much weaker statement than a membership an operator
    granted. Refused by name instead.
- **Trust an unverified address, or a provider that omits `email_verified`.**
  - **Why not:** matching by address is the whole mapping, so an address nobody verified is an
    account takeover. The cost is stated: Microsoft Entra ID does not carry the claim by default and
    is refused until configured.
- **A regex length bound on the sealed column** (`'^[A-Za-z0-9_-]{40,4096}$'`), which was the first
  version and passed every offline test and the bootstrap.
  - **Why not:** measured live — Postgres caps a repetition bound at 255 (`RE_DUP_MAX`) and compiles
    the pattern when the CHECK is *evaluated*, so the table applied cleanly and the first `PUT` was an
    unclassified 500 (`invalid regular expression: invalid repetition count(s)`). The CHECK is
    `char_length(...) BETWEEN 40 AND 4096` plus an unbounded character class now, and a meta-schema
    fence refuses any catalogued CHECK with a bound above 255 (with a non-vacuity assertion that the
    detector sees the old pattern). It was the only such bound in the catalog.

## Consequences

- **Positive:** a tenant's people can sign in with their own provider; the gateway's trust model is
  unchanged; the client secret is useless without the deployment secret; an address that moves
  between provider accounts does not move the account.
- **Negative:** a second model of "an SSO provider" now exists beside `meta.sso_providers`; Entra ID
  needs configuration before it works; rotating `OIDC_SSO_SECRET` means re-entering every tenant's
  client secret.
- **Neutral:** off by default. The compose forwards `OIDC_SSO_SECRET` and passes no `--oidc-*` flag.
- **Reversibility:** drop the flags and the two tables are inert; the subject links are the only
  state a reversal would discard.

## Implementation notes

- Catalog: `META_TENANT_OIDC_PROVIDERS` and `META_TENANT_OIDC_SUBJECTS` appended at the end of
  `META_TABLES` (147 → 149), both `tenant_id`-scoped with an isolation policy and `TENANT_FK`; the
  subject link's `user_id` is `USER_OWNED_FK` (cascade), and two unique keys enforce one user per
  subject and one subject per user per issuer. Every store call runs under `withTenantContext`.
- Flags: `--oidc-login` (requires `--credential-login`, and so `--store pg`), `--oidc-redirect-uri`
  (required; `https`, or `http` on a loopback host; refused when given twice), `--oidc-admin-role`
  (repeatable, a platform authority).
- Crypto: `parseOidcSsoSecret`, `deriveOidcClientSecretKey`, `deriveOidcStateKey` in
  `key-derivation.ts`, with known-answer tests against `hkdfSync` and separation from the column,
  cursor and request-signing keys.
- Docs: `deploy/README.md` gains *Single sign-on (OIDC)* (secret, three flags, provider registration,
  the `PUT`, refusals, Google/Okta/Entra notes stated as untested); the "federated login is not
  available" sentences in README, GO-LIVE, VERCEL-SUPABASE and the root README are replaced, and
  `deployment-defaults.test.ts` fences each new claim against the code that makes it true.

### Verified live

PG 16 on a throwaway cluster, catalog applied by the owner (1001 statements), the API as
`crossengin_app` (`NOSUPERUSER NOBYPASSRLS`, owning nothing) on `--store pg`, against a local
OIDC provider written for the run (RS256, PKCE, single-use codes, `at_hash`, a discovery document
advertising `tls_client_auth`; not shipped).

- `PUT` the provider → 201; `GET` shows it without the secret; the column holds a 67-character
  sealed value in which the client secret does not occur. A `PUT` to an unreachable issuer → 422
  `discovery_failed`. No credential → 401.
- Full sign-in → 200 with a session token; that token on `GET /v1/accounts` → **200**; the same
  request with no credential → 401 (control). One subject link and one `auth.login_oidc` audit row
  per success; `last_login_at` stamped and `credential_failed_attempts` untouched.
- Refusals, each the identical 401 body with the reason only in the log: replayed code
  (`code_refused`), wrong nonce, wrong `aud`, expired, `email_verified: false`, `email_verified:
  "true"` (a string), a user with no membership, an address nobody holds (no JIT), a domain outside
  the list, a different provider subject asserting an already-linked address (`subject_conflict`), a
  tampered state, a binding mismatch. A control sign-in after them succeeded. Refused attempts left
  no link and no audit row.
- Start: unknown slug and a tenant with no provider answer byte-identical 404s (same md5); a tenant
  set to `deleted` → the same 404; `suspended` and `archived` admit the sign-in, as they admit the
  password login (`blocksReads` is true of `deleted` alone).
- Browser path through `next start`: start → provider → web callback sets the session cookie
  (`HttpOnly; SameSite=strict`), clears the binding cookie and answers the meta-refresh page; the
  proxied `GET /api/v1/accounts` with that cookie → 200. `next=//evil.example/x` lands on `/`; a
  dropped binding cookie → `/login?sso=expired`; an unverified address → `/login?sso=refused`; a
  cross-site start → 403.
- `crossengin apply --plan` after the CHECK fix: one `replace_column_check`, applied, re-plan clean.

Not exercised live: a public (PKCE-only) client and the `client_secret_post` arm (unit-tested), a
real hosted provider, and `--store pg-columns`.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A `PUT` whose write fails after its audit row is recorded leaves a `platform.tenant_oidc_provider_set` row for a change that did not land (measured live with the regex CHECK). That is ADR-0313's record-before-write shape; should the event be named as a request rather than a fact? | platform | 2027-01-31 |
| A link written by a sign-in whose success audit then fails stays (the link is a true identity statement, and the sign-in returned 503). Acceptable, or roll the link back? | platform | 2027-01-31 |
| No route lists or removes a subject link, so an operator who needs to re-link a person (provider account replaced) has only SQL. | platform | 2027-02-28 |
| The uniform 401 hides the reason from a caller, but timing differs slightly between `user_unknown` and the membership check (one query vs two). The caller must hold a verified address in an allowed domain, so the population is the tenant's own organisation; not equalised. | security | 2027-02-28 |
| `meta.sso_providers` (SAML-shaped, storeless) and `meta.tenant_oidc_providers` model one concept twice; SAML, when built, should decide whether to fold them. | platform | when SAML is scoped |
| Entra ID's ID tokens lack `email_verified` by default; whether to accept Entra's `xms_edov` or a per-provider "the provider verifies addresses" declaration is a trust decision, not taken here. | security | 2027-02-28 |
| `next start` builds the callback's 303 `Location` from `req.url`, which named `localhost` when the request was to `127.0.0.1` (the middleware's existing idiom). Harmless for a query-only redirect; worth checking behind Caddy. | web | 2027-01-31 |

## References

- OpenID Connect Core 1.0 §3.1 (authorization code flow, ID token validation, `at_hash`), Discovery 1.0.
- RFC 7636 (PKCE), RFC 8414 (authorization server metadata), RFC 8705 (`tls_client_auth`).
- ADR-0313 (audit before write), ADR-0331 (an actor names no person), ADR-0335 (actor columns carry
  no reference), ADR-0358 (credential login and its mint), ADR-0369 (the scope claim), ADR-0381
  (session revocation), ADR-0417 (the docs that offered a JWKS route), ADR-0447 (open redirects).
