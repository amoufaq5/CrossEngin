# ADR-0576: SAML sign-in is a signed assertion exchanged for this deployment's own session

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin team |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0331, ADR-0335, ADR-0358, ADR-0369, ADR-0381, ADR-0400, ADR-0490, ADR-0495, ADR-0530 |

## Context

ADR-0490 served OIDC sign-in and left SAML out of scope. Many companies' identity providers (ADFS,
Shibboleth, older Okta and Entra applications, most public-sector IdPs) speak only SAML 2.0, so for
them single sign-on was still unavailable: `@crossengin/sso` held SAML contracts and nothing served
them, and `meta.sso_providers` was declared `unbuilt_subsystem` with SAML named as "the part it
would still serve".

SAML is harder to accept safely than OIDC in three ways that shaped this increment:

1. **The response is a bearer document.** An OIDC sign-in redeems a single-use code with PKCE, so a
   stolen callback is worthless. A SAML `Response` posted to the ACS *is* the credential; anything
   that captures it (a proxy log, a browser extension) can replay it until it expires. Replay has to
   be refused by the service provider.
2. **XML-DSig verification is where SAML libraries have broken for twenty years.** Signature
   wrapping (verify one element, read another), comment truncation inside a `NameID`, DTD and
   external entities, SHA-1, and trusting the `KeyInfo` certificate are each a known class.
3. **No XML library was in the workspace.** The one canonicaliser was `packages/einvoicing/src/xml.ts`,
   written for ZATCA's C14N 1.1 hash (ADR-0530) — inclusive only, no Exclusive C14N, no
   `InclusiveNamespaces`, no `xml:` attribute handling.

## Decision

**SAML 2.0, service-provider-initiated, is served behind `--saml-sso`, and a verified assertion is
exchanged for this deployment's own session through the login's mint, exactly as OIDC is.** Nobody
is provisioned by a sign-in, the identity provider is never trusted on the request path, and every
refusal is one identical 401 with its reason in the API's log.

1. **One XML layer, extracted, and a SAML profile over it.** `packages/einvoicing/src/xml.ts` moved
   to a new `@crossengin/xml` package and gained Exclusive C14N with an `InclusiveNamespaces`
   prefix list, correct `xml:` attribute handling, refusal of duplicate attributes and `<` in an
   attribute value, and a nesting-depth bound. `einvoicing`'s module re-exports it, so every old
   import works and the ZATCA hashes are byte-identical (its tests pass unchanged). The parser
   already refused DOCTYPE, comments, processing instructions and entity references, which closes
   XXE, entity expansion and comment truncation at parse time.
2. **A strict XML-DSig profile** (`packages/sso/src/saml-signature.ts`): one `Reference`, its URI a
   same-document `#ID` resolved through an index of unique IDs and required to name the signature's
   own parent (enveloped), transforms exactly `[enveloped-signature, exc-c14n]`, Exclusive C14N for
   `SignedInfo`, RSA-SHA256 or RSA-SHA512 with SHA-256/512 digests (SHA-1 refused), RSA keys of at
   least 2048 bits, constant-time digest comparison, and verification against the **configured**
   certificates only — `KeyInfo` is never read.
3. **Wrapping is closed structurally** (`saml-response.ts`): exactly one `saml:Assertion` in the
   whole document and it is a direct child of the root `Response`; every `ID`/`Id`/`id` value is
   unique; a `ds:Signature` may appear only as a child of the root or of that assertion, at most one
   each, and every one present must verify; the element whose contents are read is the same object
   the signature was verified over. An `EncryptedAssertion` anywhere is refused by name
   (`assertion_encrypted`).
4. **The claims checked after the signature**: `Destination` equals this tenant's ACS URL (required
   when only the `Response` is signed), `Issuer` equals the configured IdP entity ID, every
   `AudienceRestriction` names this tenant's SP entity ID, `NotBefore`/`NotOnOrAfter` with 60 seconds
   of skew, `IssueInstant` no older than 600 seconds, and a bearer `SubjectConfirmationData` naming
   this ACS URL, this request's ID, with no `NotBefore` and an unexpired `NotOnOrAfter`. A transient
   `NameID` is refused because it cannot be linked to a person.
5. **Replay is refused by a server-side request record.** `meta.tenant_saml_requests` holds each
   issued `AuthnRequest` ID with the browser binding's hash, the provider's fingerprint and a 10-minute
   expiry. The relay state is the request ID (41 bytes, inside SAML's 80-byte limit), and the ACS
   consumes it with a conditional `UPDATE … WHERE consumed_at IS NULL AND expires_at > now()` **after
   the signature verifies** — so only a valid answer can spend a request, two posts of one response
   race to one winner, and a replay answers `request_used` whatever its signature says. An unsolicited
   (IdP-initiated) response has no request to answer and is refused.
6. **Per-tenant service-provider identity.** Each tenant's SP entity ID is
   `<--saml-sp-base-url>/api/auth/saml/metadata/<tenantId>` and its ACS
   `<base>/api/auth/saml/acs/<tenantId>`. An assertion is therefore addressed to one tenant: two
   tenants that configure the same identity provider and certificate cannot use each other's
   responses, because the audience and recipient differ.
7. **Browser binding (login CSRF)**, as ADR-0490 has it, with one difference: the identity provider
   returns the browser by a **cross-site POST**, which a `SameSite=Lax` cookie does not accompany, so
   the SAML binding cookie (`operate_saml`) is `SameSite=None; Secure; HttpOnly`, scoped to
   `/api/auth/saml`, and carries only the binding and the destination. The session cookie itself is
   unchanged (`SameSite=Strict`), set by the web ACS route on a same-site continue page.
8. **The person.** The NameID links to a user on the first sign-in (`meta.tenant_saml_subjects`,
   unique on `(tenant, idp, name_id)` and on `(tenant, idp, user_id)`); later sign-ins follow the
   link. The asserted address (an email `NameID` or a single-valued email attribute) must be present
   and in the provider's allowed domains, the user must exist and be active, hold an active
   membership in the tenant, and carry scope-safe roles; an address that moved to a different
   identity-provider account does not move the account (`subject_conflict`). The session is minted by
   the login's mint, the success is audited as `auth.login_saml` (503 and no session if it cannot be
   recorded), and the user's last sign-in is stamped.
9. **Each company configures its own provider.** `GET/PUT/DELETE /v1/admin/saml-provider` and
   `GET /v1/admin/saml-provider/service-provider` are tenant-scoped, behind `--saml-admin-role`
   (fail-closed: no role, no routes), for a signed-in person only. `PUT` accepts the IdP's metadata
   XML (parsed for its entity ID, HTTP-Redirect SSO URL and signing certificates) or those three
   facts by hand, refuses an expired or short certificate, a plain-http SSO URL and unreadable
   metadata, and is audited in the tenant's trail **before** it is written. A tenant-scoped grant,
   not OIDC's platform-scoped one, because the person who knows the IdP is the company's own
   administrator — with the risk stated below.

## Alternatives considered

- **Use `meta.sso_providers`.** It models SAML and OIDC together.
  - **Why not:** its `created_by` is `UUID NOT NULL REFERENCES meta.users ON DELETE RESTRICT`
    (ADR-0335's actor class), its contract requires a JIT policy this sign-in refuses by construction,
    and it has nowhere to record an issued request, which replay prevention needs. It stays declared
    storeless, now as a model no protocol uses.
- **A replay cache in memory** keyed by assertion ID.
  - **Why not:** it forgets on restart and is per replica, so a response captured on one replica is
    accepted on another. The row costs one insert per sign-in start and one update per sign-in, and is
    swept by the next start once a day old.
- **A native XML security library** (`xml-crypto`, `xmlsec1`).
  - **Why not:** the workspace has no runtime dependencies for this kind of code (every client is
    written against `fetch` with zero deps), these libraries are exactly where the wrapping history
    lives, and their permissive defaults (KeyInfo trust, multiple references, any transform) are the
    opposite of a profile. A strict profile is smaller than configuring one safely. Interop is
    evidenced instead: a response signed independently by libxml2's Exclusive C14N (Python `lxml`
    plus `cryptography`) verifies, as a committed fixture and in the live run.
- **One ACS URL for every tenant**, with the tenant named in the relay state.
  - **Why not:** then one SP entity ID serves every tenant, and an IdP trusted by two tenants could
    have one tenant's assertion accepted at the other. Per-tenant URLs make the audience the boundary.
- **Decrypt encrypted assertions.**
  - **Why not:** it needs a per-tenant private key this deployment would hold, rotate and publish in
    metadata, with its own secret management. Transport is TLS and the assertion is signed; refusing
    by name tells an administrator exactly what to switch off. Recorded as an open question.
- **IdP-initiated SSO.**
  - **Why not:** an unsolicited response has no request to bind to the browser or to spend, so it is
    the replay and login-CSRF shape this design exists to refuse.

## Consequences

- **Positive:** a company with a SAML-only identity provider can sign its people in, configured by
  its own administrator, with replay, wrapping, XXE, SHA-1 and cross-tenant reuse refused, and the
  same no-provisioning and membership rules as every other login.
- **Positive:** `@crossengin/xml` is one canonicaliser for both the e-invoicing hashes and XML-DSig,
  so a fix to one is a fix to both.
- **Negative:** **whoever controls a tenant's configured identity provider can sign in as any member
  of that tenant whose address it asserts**, including members holding more powerful roles than the
  administrator who configured it. That is inherent to federation and is why configuring it is a
  separate grant; it is an in-tenant power, which is why `samlAdminRoles` is not a platform
  authority.
- **Negative:** the binding cookie must be `SameSite=None`, so a browser that blocks third-party
  cookies on top-level cross-site POSTs (none of the major ones today) would answer `expired`.
- **Neutral:** three tables (164 in the catalog), three out-of-registry surfaces (fifteen), seven
  interceptors.
- **Reversibility:** off by default; removing `--saml-sso` unmounts every route, and the tables
  hold nothing another feature reads.

## Implementation notes

- **Flags:** `--saml-sso` (requires `--credential-login`), `--saml-sp-base-url <url>` (required with
  it, refused when repeated, https or http only to loopback, no query or fragment),
  `--saml-admin-role <role>` (repeatable; requires `--saml-sso`). No secret: nothing is sealed.
- **Routes:** out of registry, mounted by `buildSamlLoginInterceptor` and fronted by the pre-auth
  limiter: `GET /v1/auth/saml/start?tenant=&binding_hash=`, `POST /v1/auth/saml/acs` (JSON
  `{tenantId, samlResponse, relayState, binding}` from the web app), `GET /v1/auth/saml/metadata/<tenantId>`.
  Registry: `admin.saml_provider.read|set|remove|service_provider`. Web: `POST /api/auth/saml/start`,
  `POST /api/auth/saml/acs/[tenant]` (the IdP's form post), `GET /api/auth/saml/metadata/[tenant]`,
  the login page's *Sign in with SAML*, and Settings → SAML sign-in (`/admin/saml`), in English and
  Arabic.
- **Tables:** `meta.tenant_saml_providers`, `meta.tenant_saml_subjects`, `meta.tenant_saml_requests`,
  each tenant-isolated by RLS only, `TENANT_FK` cascade (erased with the tenant), the actor column
  TEXT with no reference. **An upgraded database needs `crossengin apply`** (the shipped compose's
  `migrate` step runs it on every `up`), and `app-role` then grants the serving role DML on them.
- **Refusal codes:** sign-in (logged, never returned): `malformed_request`, `tenant_unknown`,
  `tenant_blocks_access`, `provider_absent`, `request_unknown`, `request_expired`, `request_used`,
  `binding_mismatch`, `provider_changed`, `certificate_unusable`, `response_refused` (carrying one of
  30 document refusals), `email_absent`, `email_domain_not_allowed`, `user_unknown`,
  `user_not_active`, `subject_conflict`, `no_active_membership`, `membership_role_unusable`; the
  client sees `sso-refused` (401) or `sso-not-available` (404). Admin: `tenant_required`,
  `principal_names_no_person`, `forbidden`, `invalid_request`, `provider_absent`,
  `metadata_unreadable`, `certificate_unusable`, `sso_url_not_acceptable`, `unrecordable` — the
  three new ones in both refusal catalogs.
- **Verified live** on PostgreSQL 16.15 in compose order (`crossengin apply` 1,069 statements,
  `app-role` DML on 139 of 164 tables, `column-schema`, `eraser-role`, `document-indexes`), the API
  connecting as the confined `crossengin_app` with the shipped compose `command:` plus `--saml-sso
  --saml-sp-base-url http://127.0.0.1:3155 --saml-admin-role erp_admin`, driven by an independent
  Python identity provider (libxml2 Exclusive C14N, `cryptography` RSA), 19 of 19 checks: the
  tenant's admin configured the provider from IdP metadata over its own session, the SP metadata
  was served, start redirected with a deflated AuthnRequest naming the per-tenant ACS, a signed
  assertion was exchanged for a session accepted on `/v1/meta/schema`, a Response-level RSA-SHA512
  signature was accepted, and the replay, a tampered response, another key, an unsigned response,
  a wrapped response, a disallowed domain and another browser's binding were each refused with the
  logged reason; `auth.login_saml` rows and one NameID link were stored. The web app was then run
  with `next start` in front of the same API and driven as a browser would be, 7 of 7: the SP
  metadata through the web route, `POST /api/auth/saml/start` answering the IdP URL and setting the
  `SameSite=None; Secure` binding cookie, the IdP's cross-site form post to
  `/api/auth/saml/acs/<tenant>` answering the continue page with the session cookie, that cookie
  reaching the API through the proxy, the same form post replayed sent back to `/login?sso=refused`,
  and a post with no binding cookie sent back as `expired`. The live run also lost its first
  PostgreSQL cluster mid-way to a permissions change on the shared temporary directory, unrelated to
  this code; the cluster was moved and restarted and both drivers re-run green.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Decrypt encrypted assertions, which needs a per-tenant SP key pair published in metadata. | CrossEngin team | 2027-03-31 |
| Single Logout, and signing the AuthnRequest (some IdPs require it). | CrossEngin team | 2027-03-31 |
| Certificate rollover from the IdP's metadata URL, refreshed on a schedule, rather than a paste. | CrossEngin team | 2027-03-31 |
| ECDSA and RSA-PSS signatures, which some newer IdPs use. | CrossEngin team | 2027-03-31 |
| The metadata route answers 200 for any existing tenant id, so it confirms a guessed uuid exists. | CrossEngin team | 2027-03-31 |
| `meta.sso_providers` / `sso_logins` / `sso_sessions` are now a model no protocol uses: delete them or give SAML Single Logout a reason to. | CrossEngin team | 2027-03-31 |
| Whether a SAML sign-in should also be offered to a platform operator for a tenant (OIDC's grant shape). | CrossEngin team | 2027-03-31 |
| `GET /v1/auth/saml/start` is unauthenticated and writes one request row per call. It is bounded by the pre-authentication limiter, which behind the proxy sees one client address, and swept a day after expiry; a per-tenant cap on open requests would bound it properly. | CrossEngin team | 2027-03-31 |

## References

- SAML 2.0 Core, Bindings (HTTP-Redirect, HTTP-POST) and Profiles (Web Browser SSO, §4.1.4).
- W3C XML Signature Syntax and Processing; Exclusive XML Canonicalization 1.0.
- Somorovsky et al., *On Breaking SAML: Be Whoever You Want to Be* (USENIX Security 2012).
- ADR-0490 (OIDC sign-in), ADR-0530 (the canonicaliser this extracts).
