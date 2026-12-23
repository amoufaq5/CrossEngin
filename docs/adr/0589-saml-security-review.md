# ADR-0589: An independent security review of SAML sign-in and logout

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0576, ADR-0581, ADR-0490, ADR-0448, H-04 (`platform-authority.ts`), ADR-0575 |

## Context

ADR-0576 (SAML sign-in) and ADR-0581 (encrypted assertions and Single Logout) were each reviewed
only by the agents that wrote them. This is a review by someone who did not write the code, in
scope:

- `packages/xml` — the parser, inclusive and Exclusive C14N;
- `packages/sso` — the response verifier (`saml-response.ts`, `saml-signature.ts`, `saml-xml.ts`),
  encrypted-assertion decryption (`saml-encryption.ts`), logout messages (`saml-logout.ts`),
  metadata and the certificate encoder;
- `apps/operate-server/src/saml-*.ts` — the start, ACS, metadata and logout interceptors, the admin
  routes, the provider store, `SAML_SSO_SECRET`, the sealed service-provider keys, and the session
  revocation (`session_epoch`) logout uses;
- `packages/crypto/src/key-derivation.ts`'s SAML sealing-key derivation.

The rule for the review: every finding is proven or refuted by a test that attacks the real code.
A finding's test failed before its fix and passes after; a check found safe has a test showing the
refusal. The tests are `packages/sso/src/saml-security-review.test.ts`, two new blocks in
`packages/xml/src/xml.test.ts`, and two `SAML security review (ADR-0589)` blocks in
`apps/operate-server/src/saml-login-route.test.ts`.

## Decision

Three findings, all fixed; everything else checked and found safe, each with a test.

### Finding 1 (high): a tenant administrator could sign in as a platform operator

`--saml-admin-role` is a tenant-scoped grant (erp_admin on the shipped compose), and
`ROLE_OPTION_IS_PLATFORM_AUTHORITY` records it as such on the stated ground that whoever controls a
tenant's identity provider "can sign in as any member of that tenant, which is a tenant-scoped
power". That ground held only if no member of a tenant carries a platform authority in their
membership — and the documented bootstrap gives the operator exactly that (`platform_admin` primary,
`erp_admin` secondary, in their own tenant).

The attack, needing no secret: any `erp_admin` of that tenant `PUT`s `/v1/admin/saml-provider` with an
identity provider they control and lists the operator's email domain in `allowedEmailDomains` (the
list is free text). Their provider asserts the operator's address; the ACS finds the operator by that
address, links the NameID, and mints a session carrying the operator's membership roles — including
`platform_admin`. Tenant administration became tenant provisioning and deletion. Measured live on
PG 16 as `crossengin_app` against a server built without the fix: the forged sign-in answered **200**
and that session answered **200** on `GET /v1/platform/tenants`. With the fix the same sign-in is
**401**, logged as `platform_authority_not_federated`.

The fix: `SamlLoginRouteContext.platformAuthorityRoles` (required, the deployment's
`platformAuthorityRoles(options)`), and a SAML sign-in whose session would carry any of those roles is
refused — on **every** sign-in, a linked NameID included, because whoever controls the provider can
assert a NameID a member linked earlier as easily as an address. It runs after the membership is
read and before the link is written, so a refused attempt links nothing, records no session and
mints nothing. Refused rather than stripped: a session silently missing roles the membership grants
reads as a broken grant, and the person signs in with their password for platform work.

Tests: `FIXED: refuses a sign-in whose session would carry a platform authority, linking nobody and
minting nothing` (three memberships, plus a tenant-roles-only control that still signs in), and
`refuses an already-linked NameID too, once the member holds a platform authority`.

### Finding 2 (low): two different NameIDs under one signature

`decodeEntities` accepted a character reference to any code point, `&#xD800;` included, which decodes
to a lone surrogate. The digest is taken over the canonical form encoded as UTF-8, and Node encodes a
lone surrogate as U+FFFD — so a signature over a NameID ending in U+FFFD also verified for the same
document with that character replaced by `&#xD800;`, a different string. Proven by the test: the
swapped document verified (`ok`) before the fix. Not practically exploitable (an identity provider
would have to sign a NameID containing U+FFFD, and a lone surrogate cannot be stored as a link), but
it is a signature malleability in the canonicaliser e-invoicing also signs with.

The fix, in `packages/xml`'s parser: XML 1.0's `Char` production is enforced, for character
references and for raw characters (C0 controls other than TAB/LF/CR, U+FFFE/U+FFFF, lone surrogates).
A raw NUL or a `&#0;` also reached Postgres as a NameID, which TEXT refuses, as an unavailable 503.
Test: `FIXED: refuses a character reference to a non-XML character`, and the parser's own
`refuses a character XML does not allow, raw or by reference`.

### Finding 3 (low): the reserved `xml` prefix could be rebound under a signature

Both canonical forms deliberately never render an `xml` declaration, but the namespace scope used to
resolve names honoured `xmlns:xml="…"`. So `xmlns:xml` could be added to a signed Response without
changing its digest while changing what an `xml:`-prefixed name resolves to. Not exploitable here —
identity providers write no `xml:`-prefixed elements, and the change can only make the first pass see
more — but Namespaces in XML forbids it and the gap is exactly the kind a later reader would build on.

The fix: the parser refuses the declarations Namespaces in XML §3 forbids — `xml` bound to anything but
its own namespace, `xmlns` declared at all, either reserved namespace bound to another prefix or as the
default, an empty prefix after `xmlns:`, and undeclaring a prefix to the empty string. Tests:
`FIXED: refuses a rebinding of the reserved xml prefix`, and the parser's
`refuses a namespace declaration Namespaces in XML forbids`.

### Checked and found safe, each with its test

Signature wrapping (`review: XML signature wrapping, every known form`):

| Attack | Outcome | Test |
|---|---|---|
| Signed assertion moved into a forged assertion's `Advice` | `assertion_count` | refuses the signed assertion nested in a forged assertion's Advice |
| Signed Response wrapped inside an attacker's outer Response, with or without a forged assertion | `assertion_count` | refuses a signed Response wrapped inside an attacker's outer Response |
| Forged assertion carrying the original signature, original removed or kept in `Extensions` | `reference_invalid` / `assertion_count` | refuses a forged assertion carrying the original's signature |
| Forged assertion taking over the signed one's ID and signature | `digest_mismatch` | refuses a forged assertion that takes over the signed one's ID |
| Signed assertion moved into `Extensions`, duplicate IDs (existing ADR-0576 tests) | `assertion_count` / `duplicate_id` | `verifySamlResponse — signature wrapping` |
| Response signature whose Reference names the Assertion | `reference_invalid` | refuses a Response signature whose Reference names the Assertion |
| Reference URI without `#`, empty, XPointer, with a leading space | `reference_invalid` | refuses a Reference URI without '#' … |
| XPath, XSLT, third and with-comments transforms; inclusive C14N of SignedInfo | `transform_refused` / `canonicalization_refused` | refuses an XPath, an XSLT … |
| Two signatures on one assertion; a forged default-namespace assertion beside the signed one | `signature_misplaced` / `assertion_count` | refuses two signatures on one assertion … |
| Assertion prefix rebound to SAML 1.1 | `assertion_count` | is not fooled by an Assertion whose prefix the attacker rebinds |

Canonicalisation and parsing (`review: canonicalisation and parser differentials`): comment injection
(`user@example.test<!---->.evil.test`), CDATA and processing instructions in a NameID are refused at
parse (`xml_malformed`); DTDs and entities were already refused; a character reference is read as the
character it names, so rewriting `@` as `&#64;` changes no identity; attribute reordering, single
quotes and self-closing are canonically equal and verify, while added whitespace is `digest_mismatch`;
a prefix redeclared to another namespace inside the signed assertion is refused, and one redeclared to
the same namespace is invisible.

Algorithms and keys (`review: algorithms and keys`): HMAC (the public certificate as a shared secret),
DSA, ECDSA and RSA-SHA1 signature methods are `signature_algorithm_refused`, MD5 digests
`digest_algorithm_refused`; a `KeyInfo` carrying the attacker's own certificate is never read
(`signature_invalid` unless the tenant configured that certificate); with several certificates the one
that verifies is accepted, and a key under 2048 bits never verifies anything even when configured.

Bindings (`review: the assertion's bindings`): an IdP-initiated response (no `InResponseTo`) is
`subject_confirmation_invalid` whether the assertion or the Response is signed; a bearer confirmation
for another Recipient, carrying a `NotBefore`, expired, or holder-of-key is refused; a second
`AudienceRestriction` for another SP is `audience_mismatch` (they are ANDed); a tenant's response posted
for another tenant fails on `Destination`, and without one on the audience; a signed Response must
name its `Destination`. Replay was already closed by the one-use request (`refuses a replay of the
same response`), and an assertion cannot answer a different request because `InResponseTo` is bound.

Encrypted assertions (`review: encrypted assertions`, plus ADR-0581's own suite): decrypted content
carrying a DOCTYPE, a comment or a second assertion is refused (with an unaltered control accepted);
an `EncryptedKey` swapped under a Response signature (CBC) is `digest_mismatch`; an unsigned
`EncryptedAssertion` is `signature_absent` even under GCM (anyone can encrypt to the published
certificate); an encrypted assertion signed by an unconfigured key is `signature_invalid`; an
encrypted assertion answering another request is refused. CBC is decrypted only under a verified
Response signature, RSA PKCS#1 v1.5 key transport is refused, an `EncryptedAssertion` beside a
plaintext one is `assertion_count`, and a signature inside the decrypted assertion over anything but
it is refused — each already tested in `saml-encryption.test.ts` and read again here.

Logout (`SAML security review (ADR-0589)` in the route tests, plus ADR-0581's): an unsigned, wrongly
signed or misaddressed LogoutRequest ends nothing; a `SigAlg` swapped to RSA-SHA1 or a dropped
`RelayState` breaks the binding signature; `RelayState` is echoed only into a signed redirect to the
tenant's configured logout URL, so an absolute URL in it is not an open redirect; a LogoutRequest
replayed after its ten-minute window is refused. A LogoutRequest can only name a NameID linked in that
tenant (the store reads `WHERE tenant_id = $1 AND idp_entity_id = $2 AND name_id = $3` under the
tenant's context).

Secrets: a sealed service-provider key does not open as another tenant's or under the other use, and
the refusal names `SAML_SSO_SECRET` as the remedy and quotes neither the sealed value nor a key
(`does not open a tenant's sealed key as another tenant's`); the admin description carries
certificates only (ADR-0581's test); every ACS refusal is one 401 body that quotes nothing from the
posted document (`answers every ACS refusal with one body`), and the logged detail is a JSON string,
so a newline in an attacker's Issuer cannot forge a log line. The derivation (HKDF-SHA256, salt the
tenant id, its own info label and its own deployment secret) was read and has no finding.

## Alternatives considered

- **Finding 1, strip platform roles from a SAML session instead of refusing.**
  - **Pros:** the operator could still use their own tenant's SAML for ERP work.
  - **Cons:** a session missing roles the membership grants looks like a broken grant, and which
    roles were stripped would have to be explained somewhere the person sees.
  - **Why not:** a refusal names its reason in the log and the person has a working path (the
    password); quiet partial authority is harder to reason about.
- **Finding 1, make `--saml-admin-role` a platform authority (as `--oidc-admin-role` is).**
  - **Pros:** only platform-level people could configure an identity provider.
  - **Cons:** takes SAML self-service away from every tenant, which is the feature, and still leaves
    a compromised *legitimate* identity provider able to assert the operator.
  - **Why not:** the refusal closes both, and keeps the grant tenant-scoped as ADR-0576 intended.
- **Finding 1, refuse at first linking only.**
  - **Why not:** the attacker controls the provider and can assert a NameID linked earlier.
- **Findings 2 and 3, fix in `saml-xml.ts` rather than `packages/xml`.**
  - **Why not:** the canonicaliser is shared with e-invoicing; a parser that admits a document whose
    canonical bytes cannot round-trip is wrong for every caller. The e-invoicing suite (90 tests) and
    the operate-server suite pass with the stricter parser.

## Consequences

- **Positive:** a tenant's identity provider can confer only that tenant's authority, which is the
  property `ROLE_OPTION_IS_PLATFORM_AUTHORITY` claimed for `samlAdminRoles`; the canonicaliser has no
  known collision left; the attack list above is executable.
- **Negative:** a person whose membership carries a platform-authority role cannot sign in through
  that tenant's SAML at all, and must use the password. On the shipped compose the only such role is
  `platform_admin`.
- **Neutral:** the parser refuses documents XML already declared not well-formed.
- **Reversibility:** one predicate and one required context field; trivial to change.

## Implementation notes

- `apps/operate-server/src/saml-login-route.ts`: `platform_authority_not_federated` added to
  `SAML_SIGNIN_REFUSALS` (a logged reason only; the client sees the one 401, so it is not a refusal
  catalog entry), `platformAuthorityRoles` on the context, the check in `decideAcs`.
- `apps/operate-server/src/node.ts`: `platformAuthorityRoles: platformAuthorityRoles(options)`.
- `apps/operate-server/src/platform-authority.ts`: the `samlAdminRoles` comment now says why the grant
  stays tenant-scoped.
- `packages/xml/src/xml.ts`: `isXmlChar`, `NON_XML_CHAR_RE`, `namespaceDeclarationRefusal`.
- Live, on PG 16.15 in compose order (1,122 migration statements, `crossengin_app` with DML on 151 of
  177 meta tables), the API as `crossengin_app` with the shipped compose command plus `--saml-sso
  --saml-sp-base-url http://127.0.0.1:3000 --saml-admin-role erp_admin` and `SAML_SSO_SECRET` set: a
  tenant with an operator (`platform_admin` + `erp_admin`) and an `erp_admin` attacker; the attacker
  configured an identity provider of their own with the operator's domain allowed (201). Without the
  fix (a build with the one check disabled, on another port, against the same database): the forged
  operator sign-in 200, its session 200 on `GET /v1/platform/tenants`. With the fix: 401
  (`platform_authority_not_federated`), while the attacker's sign-in as themself 200 and that session
  403 on the platform route. Through the real ACS with the fix: a lone-surrogate character reference
  401, an `xmlns:xml` rebinding 401, a comment-injected NameID 401, the same signed response posted
  twice 200 then 401; on the logout endpoint an unsigned LogoutRequest 401, a signed one naming the
  operator's NameID 200 with `sessionsEnded: false` (the refused sign-in linked nothing) and the
  operator's session still 200, and one naming the attacker 200 with `sessionsEnded: true`.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| **A tenant-minted SAML session reaches person-global routes.** A member of two tenants signed in through tenant A's identity provider can change their own phone number and language (`/v1/account/phone`, `/v1/account/language` — no current-password proof, and `meta.users` has no tenant), and so redirect texts tenant B sends them. Read, not exploited live. The same is true of OIDC. Restricting person-global writes to a password-proved session, or refusing a tenant-IdP sign-in for a person with memberships elsewhere (ADR-0575's SCIM rule), is a product decision. | Product | 2027-03-31 |
| **Email-based first linking trusts any identity provider that lets a user set their own address.** Within one tenant, such a user can take over another member's account at first sign-in; the allowed-domain list is the only control. Now bounded to tenant authority by finding 1. Verifying ownership (a link only by an already-signed-in person, or only for a NameID of email format equal to the address) is a design choice. | Product | 2027-03-31 |
| **A captured LogoutRequest can be replayed within its ten-minute window** to end the named person's sessions again; message IDs are not recorded. Needs a one-time table. | Engineering | 2027-03-31 |
| **An IdP's LogoutResponse is not bound to a logout this SP issued** (only the request-ID shape is checked), so a captured one can be replayed as a link within ten minutes to clear the visitor's cookie in the web app. Clears a cookie only; no session ends. | Engineering | 2027-03-31 |
| **A NameID linked before its member gained a platform role** can still be named by that tenant's identity provider in a LogoutRequest, ending all of the operator's sessions. Sign-in is refused (finding 1); logout is not, by ADR-0581's rule that ending a session is never refused. | Engineering | 2027-03-31 |
| **OIDC has the same exposure as finding 1** if a configured provider is compromised: `oidcAdminRoles` is a platform authority, so a tenant administrator cannot configure one, but nothing refuses an OIDC sign-in carrying a platform role. Out of this review's scope. | Engineering | 2027-03-31 |

## References

- W3C XML Signature Syntax and Processing; Exclusive XML Canonicalization 1.0; XML 1.0 §2.2 (`Char`);
  Namespaces in XML 1.0 §3.
- Somorovsky et al., *On Breaking SAML: Be Whoever You Want to Be* (USENIX Security 2012) — the
  wrapping forms.
- Jager and Somorovsky, *How to Break XML Encryption* (CCS 2011).
- ADR-0576, ADR-0581, ADR-0490, ADR-0448, ADR-0575.
