# ADR-0614: The ERP and the pharma CRM run together on one VM, with local AI

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | CrossEngin maintainers |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0301, ADR-0306, ADR-0364, ADR-0376, ADR-0424, ADR-0501, ADR-0520, ADR-0552; CRM ADR-0001, ADR-0002, ADR-0006, ADR-0007 |

## Context

The owner wants the ERP and the pharma CRM running together on one Oracle Cloud Always Free Ampere A1
machine (ARM64, 4 OCPU, 24 GB), with a free language model on the same machine, and a way onto
phones.

What existed:

- The ERP ships a single-VM compose stack (`deploy/docker-compose.yml`) with Postgres, a chain of
  one-shot database steps, the API, the console, a backup service and Caddy, plus an overlay
  (`docker-compose.ai.yml`) that runs Ollama beside it.
- The CRM ships its own compose stack in its own repository. It must live in the ERP's database
  (CRM ADR-0001 option b): its first migration refuses a database with no `meta` schema. But its
  compose file says it "does not start the CrossEngin ERP" and leaves the operator to merge the two
  by hand: delete its `db`, re-point its variables, and run a second Caddy, which cannot share ports
  80 and 443 with the ERP's.
- Nothing documented the combined layout, the order of the two systems' migrations, how the CRM's
  scheduler reaches the ERP on the same machine, the memory budget, or how either app reaches a
  phone store. The ERP console is an installable web app (ADR-0552) but had no route to the Play
  Store; a Trusted Web Activity needs the site to serve `/.well-known/assetlinks.json`, which nothing
  served.

Two facts measured while doing this shaped the design. The CRM reads the ERP only over HTTP and its
runtime role has no privilege on `meta` (its migration 0001 revokes it), so the combined stack works
on either ERP store; the CRM's deploy README still says otherwise. And the CRM's scheduler runs as
uid 10001, so a key file installed `0600` by root, as the CRM's guide shows, is unreadable to it.

## Decision

Ship an overlay, `deploy/with-crm/`, that runs the CRM inside the ERP's compose project, and a guide,
`deploy/ERP-AND-CRM.md`, that takes the owner from an empty Oracle account to both systems serving.

1. **One Postgres.** No second `db`. The CRM's services reach the ERP's `db` by name.
2. **Ordering is declared, not remembered.** `crm-migrate` waits for `db` to be healthy and for every
   ERP one-shot the ERP API itself waits for (`migrate`, `app-role`, `column-schema`, `eraser-role`,
   `document-indexes`), with `!override` so the CRM file's own narrower `depends_on` does not stand
   beside it. The CRM API and scheduler wait for `crm-migrate`; the scheduler also waits for the ERP
   API to be healthy. Caddy deliberately does **not** wait for the CRM: one Caddy serves both, so a
   CRM fault must not take the ERP's sites down. The CRM's own rule that a misconfigured API takes no
   traffic (its compose file gates its Caddy on `service_healthy`) is kept by an active health check
   on `/healthz` instead, which makes Caddy answer 503 for the CRM's API paths while it fails.
3. **Two runtime identities that never mix.** The ERP API stays on `crossengin_app`; the CRM API and
   scheduler connect as `crm_app`, which the CRM's migration creates NOSUPERUSER NOBYPASSRLS. Only
   the two migrate steps get the owner's credentials. `PGUSER: crm_app` is restated in the overlay,
   although the CRM's file already hardcodes it, so a fence in this repository can see it.
4. **The CRM is built from its own checkout and its services are extended, not copied.** `CRM_REPO`
   is the CRM checkout's absolute path; `crm-migrate`, `crm-api` and `crm-scheduler` use `extends`
   on the CRM's own `deploy/docker-compose.yml`, so every environment variable the CRM adds to a
   service arrives without an edit here. The overlay overrides only what the shared layout changes:
   the dependency order, the database connection, `ERP_BASE_URL` (`http://api:8787`, the ERP API on
   the compose network), the secrets mount and memory ceilings.
5. **One edge.** The ERP's Caddy serves the CRM too. `with-crm/Caddyfile` imports `deploy/Caddyfile`
   (mounted under another name) and adds the CRM's site, which keeps the CRM's one-origin rule: the
   field app and its `/v1` API on one host, so the web app needs no CORS. A one-shot, `crm-web-files`,
   copies the bundle out of the CRM's own `web` image target into a volume Caddy serves, on every
   `up`, so a new API is never served beside an old app.
6. **No secret on a command line.** Every credential is an environment interpolation; the one
   overlay `command:` (a placeholder guard on `crm-migrate`) uses `$$`, so argv carries the
   variable's name. The CRM's runner would accept `REPLACE_WITH_…` as `crm_app`'s password, so that
   guard refuses it; the CRM already refuses its own placeholders for the session key and pepper.
7. **One command.** `deploy/with-crm/compose` passes `--env-file .env --env-file with-crm/.env` and
   the three compose files in order (base, AI, CRM), with `WITH_AI=0` to leave the model out. It
   refuses to start while either env file assigns a `REPLACE_WITH_` value on an uncommented line,
   naming the variables and never their values; `config` is exempt so the examples render.
8. **Local AI.** The existing AI overlay, with the model named exactly:
   `qwen2.5:7b-instruct-q4_K_M` (Qwen2.5 7B instruct, 4-bit, about 4.7 GB; Arabic and English), the
   same weights as the overlay's default tag. The CRM does not call a model.
9. **Android asset links, in the base Caddyfile.** The console's `{$DOMAIN}` block answers
   `/.well-known/assetlinks.json` from `TWA_PACKAGE_NAME` and `TWA_SHA256_CERT_FINGERPRINT` (plus an
   optional second fingerprint), read at request time from Caddy's environment. Unset, or any value
   not of the expected shape (an Android package name; 32 upper-case hex pairs), answers 404, so a
   mistyped fingerprint is a visible 404 rather than JSON Android rejects in silence, and the values
   cannot inject into the JSON. It is in the base file because a Play listing for the console does
   not depend on the CRM.
10. **A fence.** `apps/operate-server/src/deployment-with-crm.test.ts` reads the overlay, its env
   example, both Caddyfiles, the wrapper and the guide as text, and asserts the points above.

## Alternatives considered

- **Run the two compose projects separately, the CRM's against the ERP's database.**
  - **Pros:** no overlay; each repository's compose file used as shipped.
  - **Cons:** two Caddys cannot both bind 80 and 443; the CRM's file assumes its own `db` and its own
    `migrate` service name; nothing orders the CRM's migrate after the ERP's chain across projects.
  - **Why not:** it needs hand edits to the CRM's file on the VM, which the next pull overwrites.

- **Copy the CRM's service definitions into this repository.**
  - **Pros:** no dependency on another file at a path.
  - **Cons:** the CRM's services carry about forty environment variables; a copy would fall behind the
    first time the CRM adds one, exactly as `docker-compose.ai.yml` fell ten flags behind the base
    before ADR-0364 removed its copy of the command.
  - **Why not:** `extends` keeps one definition. The cost is that the overlay depends on the CRM's
    service names (`migrate`, `api`, `scheduler`); a rename fails `config` loudly.

- **Keep the CRM's own Caddy as an internal static file server behind the ERP's Caddy.**
  - **Pros:** serves the CRM's bundle exactly as its image does.
  - **Cons:** a second TLS-capable process, a second Caddyfile to keep in step, and a hop.
  - **Why not:** copying the bundle into a volume is simpler and leaves one edge.

- **Serve assetlinks from a file the operator writes.**
  - **Pros:** any JSON, any number of fingerprints.
  - **Cons:** a file on the host is outside every fence, and a malformed one is served as is.
  - **Why not:** two variables cover the Play case (the app signing key, plus an upload key), and the
    shape check makes a mistake a 404.

- **Qwen3 8B instead of Qwen2.5 7B.**
  - **Why not:** its thinking mode emits reasoning text ahead of the answer, which the ERP's design
    path parses as JSON; not tried here, and the overlay's default is already Qwen2.5.

## Consequences

- **Positive:** both systems come up with one command in the right order, as the right roles, behind
  one edge; the CRM's configuration surface is the CRM's own; the console can be listed in the Play
  Store without a code change.
- **Negative:** the overlay depends on the CRM's compose service names and on Docker Compose 2.24 or
  later (`extends` from another directory and `!override`). The ERP's Caddyfile now has a handle
  structure on the console's site where it had one `reverse_proxy`.
- **Neutral:** the ERP-only stack gains three empty Caddy variables and serves 404 at
  `/.well-known/assetlinks.json`, which it did not route before (the console answered it).
- **Reversibility:** drop the third `-f` and the second `--env-file`; the CRM's `crm` schema stays in
  the database until removed by hand.

## Implementation notes

- Paths in the overlay are relative to `deploy/`, the first compose file's directory, which is how
  Compose resolves an overlay's paths. The scheduler's secrets mount is re-declared at the same
  target for that reason: the CRM file's relative path would resolve inside the CRM checkout.
- `crm-web-files` deletes the volume's contents and copies the bundle on every `up`; a request in
  that window can see a 404 for an asset.
- The guide contains no `pg_dump` invocation: backups are the ERP `backup` service's, which dumps
  the whole database and so both schemas, and `deployment-defaults.test.ts` fences the population of
  dump commands in `deploy/`.

### Verified

- `docker compose config` (Compose 5.7.1, no daemon) through the wrapper, with a real checkout of the
  CRM and both example env files: the merged project has 17 services; `crm-migrate` depends on `db`
  healthy and the five ERP one-shots completed; `crm-api` and `crm-scheduler` connect as `crm_app` to
  `db`; the scheduler has `ERP_BASE_URL=http://api:8787` and the secrets mount at `deploy/with-crm/secrets`;
  Caddy mounts both Caddyfiles and the `crm-web` volume and depends on nothing of the CRM's; with
  `WITH_AI=0` `ollama` and `ai-pull` are absent. The wrapper's placeholder refusal named the nine
  placeholder variables of the two example files and exited 2.
- Caddy 2.11.9 (the pinned image's release) validates the combined Caddyfile; `caddy adapt` shows the
  ERP's global `email` taken through the import and the three hosts on one server. The CRM site run
  against a stand-in API on a local port routed `/v1/me`, `/healthz` and `/.well-known/jwks.json` to
  the API, a deep link and `/` to `index.html`, and sent `Cache-Control: no-store` on `/config.json`.
  With the same health check settings against a stand-in whose `/healthz` answered 503, Caddy
  answered 503 for `/v1/me` from its first check and 200 once `/healthz` recovered, while the app's
  other paths kept answering.
- The console block's asset links, run the same way: 404 when unset; one and two fingerprints served
  as valid JSON; a malformed fingerprint, package name or second fingerprint, and a lower-case
  fingerprint, each 404; other paths still reach the upstream.
- `deployment-with-crm.test.ts`: 21 tests pass; five mutations (the scheduler connecting as the owner,
  a dropped ERP one-shot dependency, a secret interpolated into a command, the assetlinks 404 removed,
  the import removed) each fail it. `deployment-defaults.test.ts` passes with the new guide among the
  documents it reads.

Not verified: building any image or starting the stack (no Docker daemon), on arm64 or otherwise;
pulling or running the model; the backup service's restore check with the CRM's schema present;
Oracle's and Cloudflare's consoles; Bubblewrap and the phone builds.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Does the `backup` restore check (`pg_restore --exit-on-error --no-owner`) succeed with the CRM's schema, extensions and forced row security in the dump? First live run to confirm. | maintainers | first deploy |
| The CRM's `deploy/README.md` still says its migration grants itself `SELECT` on `meta.operate_entity_records` and that the key file is installed `0600` by root; both are wrong for the shipped CRM (0001 revokes the grant; the scheduler runs as uid 10001). A CRM change. | CRM maintainers | next CRM increment |
| An ERP Article 17 deletion does not reach `crm.*`; the CRM erases on seeing the ERP's tombstone. Should the ERP's deletion report name the CRM's tables when the CRM shares the database? | maintainers | open |
| Memory figures for `crm-api`, `crm-scheduler` and a loaded model are estimates; measure on the VM. | owner | first deploy |
| ORACLE.md records Always Free as 2 OCPU / 12 GB since June 2026; the guide gives a 12 GB variant (smaller model or hosted key), untried. | owner | first deploy |

## References

- `deploy/ERP-AND-CRM.md`, `deploy/with-crm/`.
- CRM repository: `deploy/README.md`, `deploy/docker-compose.yml`, `deploy/Caddyfile`,
  `apps/mobile/README.md`, `docs/ADR-0001-integration-architecture.md`, `docs/ADR-0006-the-phone-app.md`.
- Compose specification: `extends`, merge rules, `!override`.
- Android Digital Asset Links; Bubblewrap; Apple App Review Guidelines 4.2.
