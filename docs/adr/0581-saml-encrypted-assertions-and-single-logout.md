# ADR-0581: SAML encrypted assertions and Single Logout

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0576, ADR-0490, ADR-0530, ADR-0301, ADR-0448, ADR-0450, ADR-0335 |

## Context

ADR-0576 shipped SAML sign-in with two gaps it named. It refused every encrypted assertion
(`assertion_encrypted`), and many identity providers are configured to encrypt, some by policy.
And sign-out stayed inside this application: signing out here left the person signed in at the
identity provider, and signing out at the identity provider left every session here open until it
expired.

Both need something ADR-0576 deliberately did not have: a service-provider private key. Decrypting
an assertion needs a key the identity provider encrypts to; a logout message in the HTTP-Redirect
binding is signed, and an identity provider checks the signature against a certificate it imported
from this service provider's metadata.

The signature rules are where encrypted SAML goes wrong. An `EncryptedAssertion` can arrive in two
shapes: an assertion signed and then encrypted (the signature sits inside the ciphertext), or an
unsigned assertion encrypted and the Response signed over the ciphertext. The service provider's
encryption certificate is public, so anyone can encrypt anything to it: **encryption proves nothing
about who wrote the assertion.** And XML Encryption has known oracle attacks: a padding oracle against
CBC content (Jager and Somorovsky, 2011) and Bleichenbacher's against RSA PKCS #1 v1.5 key transport.

## Decision

**Encrypted assertions.** `packages/sso/src/saml-encryption.ts` decrypts with `node:crypto` only:
RSA-OAEP key transport (`rsa-oaep-mgf1p`, and XML Encryption 1.1 `rsa-oaep` with a separately named
digest and MGF; SHA-1 and SHA-256), and AES-128-GCM, AES-256-GCM or AES-256-CBC content. Node cannot
combine an OAEP digest with a different MGF digest, so OAEP is decoded by hand over
`privateDecrypt(RSA_NO_PADDING)`; a decoding failure substitutes a random content key rather than
answering early, so the error and timing do not reveal which half failed. `rsa-1_5`, 3DES, AES-128-CBC,
`OAEPparams` and a `RetrievalMethod` to anything but the sibling key are refused by name.

Which signature covers what is decided once:

- A Response signature is verified over the document **as received**, over the ciphertext, before
  anything is decrypted.
- An assertion signature inside the ciphertext is verified over the decrypted assertion.
- An encrypted assertion covered by **neither** signature is refused (`signature_absent`): encryption
  alone authenticates nothing.
- **CBC is accepted only when the Response signature has already verified the ciphertext**
  (`encryption_unauthenticated` otherwise), so no unauthenticated ciphertext reaches the CBC padding
  check. GCM authenticates itself.
- The plaintext is parsed in the `EncryptedAssertion`'s namespace scope, spliced in place, the document
  is re-serialized and re-parsed, and **every ADR-0576 structure check runs again**: exactly one
  `Assertion` or `EncryptedAssertion` in total, unique IDs, signatures only where allowed. So a
  decrypted payload that is two assertions, an assertion beside a plaintext one, or a wrapping attempt
  is refused as before.

A tenant may require encryption (`require_encrypted_assertions`); an assertion sent in the clear is
then `assertion_not_encrypted`. Requiring it is refused until the tenant holds a key
(`encryption_key_absent`), and the database refuses the combination too.

**Service-provider keys.** Each tenant generates **two** RSA-3072 keys — one signing, one
encryption — with self-signed certificates valid 1825 days, from
`POST /v1/admin/saml-provider/sp-keys`. The private keys are sealed (AES-256-GCM, a key derived per
tenant by HKDF from `SAML_SSO_SECRET`, associated data naming the tenant **and the use**, so a sealed
signing key copied into the encryption column does not open there) and stored on the tenant's
provider row. A rotation moves the current encryption key to a previous slot, which keeps decrypting
until `DELETE /v1/admin/saml-provider/sp-keys/previous` retires it; the signing key changes at once.
The certificates — never a key — are published in the tenant's metadata (`KeyDescriptor use="signing"`
and `use="encryption"` with its `EncryptionMethod` list) and shown on the admin page.

`SAML_SSO_SECRET` comes from the environment only (ADR-0301) and is **optional**, unlike
`OIDC_SSO_SECRET`: ADR-0576's sign-in needs no secret, so a deployment without it keeps working
exactly as before. Absent, no tenant can generate keys, an encrypted assertion is refused and sign-out
stays local, and the boot line says so; set but weak, the boot is refused.

**Single Logout, HTTP-Redirect binding only.**

- *Service-provider initiated.* The web app's sign-out first calls `POST /v1/account/saml-logout`.
  Where the person's tenant has an identity provider with a logout URL, keys and the secret, and the
  person has signed in through it, the route opens the signing key, **ends every session the person
  holds** (`session_epoch`, the password routes' mechanism), and answers a signed `LogoutRequest` URL
  naming the NameID, format and session index the latest sign-in asserted (recorded on the subject
  link at sign-in). The browser goes there. Anywhere else the route ends nothing and says why, and the
  ordinary sign-out runs.
- *The identity provider's `LogoutResponse`* comes back to the tenant's SingleLogoutService and is
  read and reported. The sessions ended before the browser left, so an identity provider that refuses
  or never answers costs a confirmation, never an open session.
- *Identity-provider initiated.* A `LogoutRequest` arriving at the SingleLogoutService must be signed
  by a configured identity-provider certificate, over the received octets, with RSA-SHA256 or SHA-512,
  naming this tenant's logout URL as `Destination`, within clock bounds. The linked person's sessions
  end, the act is audited, and a signed `LogoutResponse` (Success, echoing RelayState) is returned for
  the browser to carry back. A NameID linked to nobody here also answers Success: there is no session here to
  end, and a refusal would tell the sender which NameIDs are linked. Every refusal is one 401.

`/v1/auth/saml/slo/{tenantId}` is served ahead of the gateway like the other SAML paths, counted by
the pre-authentication limiter, and declared in `served-surface.ts`. The web app's
`/api/auth/saml/slo/[tenant]` relays the query byte for byte (the Redirect binding signs the encoded
octets) and clears the cookie only on a message the API accepted, so a link on another site cannot
sign visitors out.

## Alternatives considered

- **Operator-supplied certificate and key.** The usual SAML product shape.
  - **Pros:** fits an organisation that issues its own certificates.
  - **Cons:** a private key pasted into a web form travels through the browser, the proxy and logs;
    it needs PEM and PKCS#12 parsing and a key/certificate match check; identity providers commonly do
    not validate the chain of a service-provider certificate at all, so a CA-issued one buys nothing.
  - **Why not:** generating on the server means the private key never exists outside it unsealed.
    Node cannot mint a certificate, so `packages/sso/src/saml-certificate.ts` encodes the minimal
    self-signed X.509 the test IdP already used, moved into production code.
- **One key for both signing and encryption.**
  - **Why not:** rotating the signing key after a suspected leak would also strand every assertion
    in flight to the old encryption key, and some identity providers reject one key for both uses.
- **A new table for the keys.**
  - **Why not:** the keys belong to exactly one provider row and die with it; a separate table adds
    a join and a cascade for nothing. The stated cost is that removing a provider removes its keys.
- **Accepting unauthenticated CBC.** Several products do.
  - **Why not:** it is the padding oracle. GCM, or a signed Response over CBC, covers every identity
    provider we know of.
- **POST and SOAP bindings for logout.** Out of scope: Redirect is what the common identity providers
  send, and supporting POST needs the web app to accept a cross-site form post on a second route.
- **Ending only this tenant's or this session index's sessions.** `session_epoch` is a per-person
  counter, so a logout ends every session the person holds, everywhere — the cost the password sign-out
  already states. A per-session revocation list is a different mechanism.

## Consequences

- **Positive:** identity providers that encrypt can be used, and a tenant can refuse plaintext.
  Signing out reaches the identity provider, and the identity provider's logout reaches every session
  here at once. No private key is ever shown or logged; the database holds only sealed values.
- **Negative:** changing `SAML_SSO_SECRET` makes every tenant's keys unopenable; each tenant then
  generates new keys and gives its identity provider the new metadata. Key generation blocks the event
  loop for the RSA-3072 generation (an admin act, rare). A logout ends the person's sessions in every
  tenant.
- **Neutral:** ADR-0576's `assertion_encrypted` now means "encrypted, and this tenant has no key to
  open it" rather than "encrypted".
- **Reversibility:** the columns are nullable or defaulted; dropping the routes leaves ADR-0576's
  behaviour. A tenant can stop requiring encryption at any time.

## Implementation notes

- Catalog: `meta.tenant_saml_providers` gains `require_encrypted_assertions BOOLEAN NOT NULL DEFAULT
  false`, `slo_url`, three certificate columns and three sealed-key columns (pattern and length CHECKs),
  `sp_keys_generated_at`, and two table CHECKs (`…_sp_key_pairs_check`: each certificate with its key,
  signing with encryption, the previous slot only beside a current key; `…_encryption_needs_key_check`).
  `meta.tenant_saml_subjects` gains `name_id_format`, `session_index`, `last_signed_in_at`. No new table.
- **Found live:** `INSERT … ON CONFLICT DO UPDATE` setting `require_encrypted_assertions = true` was
  refused by `…_encryption_needs_key_check` on a tenant that held keys, because Postgres checks a table
  CHECK against the proposed insert row before resolving the conflict (ADR-0450's lesson). The store
  now updates in place and inserts only when there is no row, and its test fake models the rule. Also
  found live: the first certificate common name (the entity ID) exceeded X.509's 64 characters.
- Store fields are named after their columns (`spSigningCertificate`, …) so the record-reads and
  binding-names workspace rules agree without declarations.
- `verifySamlResponse` takes **required** `decryptionKeys` and `requireEncryptedAssertion`, so no caller
  can forget either.
- Audit: `admin.tenant_saml_sp_keys_generated`, `admin.tenant_saml_sp_previous_key_retired` (before the
  write; 503 if it cannot be recorded) and `auth.logout_saml` (after the sessions end, best-effort).
- Verified live on PostgreSQL 16 with the API as `crossengin_app`, the shipped compose command plus
  `--saml-sso --saml-sp-base-url --saml-admin-role erp_admin`, and an independent Python identity
  provider (lxml and `cryptography`, sharing no code with the TypeScript): keys generated, metadata
  publishing both certificates and the SingleLogoutService; sign-in with AES-256-GCM and with AES-256-CBC
  under a signed Response; an unencrypted assertion refused once encryption was required; our
  `LogoutRequest` verified by the Python IdP and the session token then 401; the IdP's `LogoutResponse`
  reported; a `LogoutRequest` signed by another key refused with the session intact; the IdP's
  `LogoutRequest` ending the sessions, our `LogoutResponse` verified by the IdP with RelayState echoed,
  and the old token then 401. The database held 3,350-character sealed values and no PEM.
- Not verified: `next build` of the web app (it fetches a font over the network, unavailable here);
  the web changes are covered by `tsc`, the app's tests and the literal-scan fence.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Logout requests this service provider sends are not recorded, so a `LogoutResponse`'s `InResponseTo` is checked for shape only and a replayed one re-shows the "signed out" page. Record them like `AuthnRequest`s? | CrossEngin engineering | 2027-03-31 |
| POST binding for logout messages, and logout from other tenants' sessions only. | CrossEngin engineering | 2027-06-30 |
| `sp_keys_generated_at` and `last_signed_in_at` carry no instant-range CHECK (ADR-0402's rule); the first is read only for display. | CrossEngin engineering | 2027-03-31 |
| No certificate-expiry warning: a service-provider certificate expires after five years with nothing said at boot. | CrossEngin engineering | 2027-06-30 |
| The SingleLogoutService is published only when keys and the secret exist, so changing the secret silently withdraws it from metadata until keys are regenerated. | CrossEngin engineering | 2027-03-31 |

## References

- SAML 2.0 Core §3.7 (Single Logout), Bindings §3.4 (HTTP-Redirect), Metadata §2.4.
- W3C XML Encryption 1.0 and 1.1; RFC 8017 §7.1 (RSAES-OAEP).
- T. Jager, J. Somorovsky, "How To Break XML Encryption", CCS 2011.
- ADR-0576 (SAML sign-in), ADR-0490 (OIDC sealing), ADR-0530 (e-invoicing key sealing),
  ADR-0301 (secrets from the environment), ADR-0450 (CHECK against the proposed insert row).
