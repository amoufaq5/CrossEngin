# ADR-0520: The application can move one level down, and a website takes the apex

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0357, ADR-0394, ADR-0447 |

## Context

The deployment served the application at `DOMAIN` and the API at `api.DOMAIN`, and nothing else.
The owner wants the application at `cloud.crossengin.com` and a public website at
`crossengin.com`, served from the same VM. Changing `DOMAIN` already moves the application; what was
missing is somewhere for the website to live and a way to move without breaking what pointed at the
old names.

Three things follow from changing `DOMAIN` on a running deployment, and the deploy documents said
none of them:

- the session token's issuer is `https://<DOMAIN>/`, so every session ends;
- links people saved to `crossengin.com/login` or `crossengin.com/e/…` would land on the website;
- integrations that call `api.crossengin.com` by name (Stripe's webhook endpoint, an OIDC client's
  redirect URI, a CRM's base URL) stop resolving to anything.

## Decision

Caddy gains three blocks, each addressed by an optional variable and each **inert when the variable
is unset**:

- **`SITE_DOMAIN`** serves static files from `/srv/site`, a read-only mount of `${SITE_ROOT:-./site}`
  (gitignored and excluded from the image's build context). Extensionless paths find `x.html` or
  `x/index.html`, a `404.html` is used when present, and a fixed set of response headers is sent
  (HSTS, `nosniff`, `Referrer-Policy`, `X-Frame-Options: DENY`). No CSP: it depends on what the
  website loads, and belongs to the website.
- The same block **redirects every top-level route of the console** (`/login`, `/api/*`, `/e/*`,
  `/platform`, …) to the same path on `DOMAIN` with 308, so a POST stays a POST. Everything else is
  the website's. The list is exact rather than a 404 fallback, so a mistyped website link is a 404
  and not an application sign-in.
- **`SITE_WWW_DOMAIN`** redirects to the apex.
- **`LEGACY_API_DOMAIN`** keeps the API's previous name answering while integrations are repointed.
  It proxies rather than redirects: Stripe does not follow redirects, and HTTP clients drop
  `Authorization` on a cross-host redirect, so a 308 would break exactly the callers it is for.

The API's upstream moved into one snippet, `(api_upstream)`, imported by `api.{$DOMAIN}` and by the
legacy alias, so the header strip ADR-0394 depends on cannot be present on one road to the API and
missing on the other.

**The fallback address is `http://<name>.invalid`**, not nothing. An empty `{$SITE_DOMAIN}` as a
site address is a parse error that stops Caddy (measured on 2.11.9); a fallback naming a real host
would request a certificate for it on every deployment. Plain HTTP for a `.invalid` host serves
nothing and asks Let's Encrypt for nothing.

`deploy/README.md` gains *Moving the application to a subdomain*: the DNS records, the `.env` lines,
the sign-out, the integrations to repoint, and the same-site note below.

## Same-site

`crossengin.com` and `cloud.crossengin.com` share a registrable domain, so they are same-site.
The session cookie is host-only (no `Domain` attribute) and the console's proxy admits only
same-origin writes (ADR-0447), so a page on the website cannot ride a session. That holds as long as
the website stays static: a third-party script on it would be a foothold one subdomain away. The
README says so.

## Verification

- Pinned Caddy 2.11.9 (the compose image's version, run as a binary because the registry rate-limited
  the image pull) validated the shipped file with no variables set and with all of them set.
- A local copy with TLS off served the site: `/` 200, `/about` from `about.html` 200, a missing path
  the custom 404; `/login`, `/e/invoices?x=1` and `POST /api/auth/token` 308 to the application with
  path and query kept; `/platformx` a 404 rather than a redirect; the legacy name reached the API
  upstream (502 with no API running); the four headers present.
- `deployment-defaults.test.ts` gains four tests: each new block has an inert `.invalid` fallback and
  a compose variable; both API addresses import the one snippet that strips the edge headers, and
  `reverse_proxy api:8787` appears once; the redirect list equals `apps/operate-web/app`'s top-level
  directories in both directions; the site is mounted read-only and gitignored. Removing `/bank` from
  the list and replacing the legacy block's import with a bare proxy each fail one test.
- Not run: certificate issuance and a real DNS cut-over, which only the owner's VM can do.

## Open questions

1. The redirect list is fenced against the web app's directories, but a route added to the console
   still needs a line here; the test fails until it is added, which is the intended order.
2. `try_files {path} {path}/ {path}.html` lets a directory without an `index.html` shadow a
   same-named `.html` file. Static generators emit one form or the other, so this is noted rather
   than handled.
3. The website gets no Content-Security-Policy from Caddy. When the website exists, its headers
   should be set in its own block or by the site build.
