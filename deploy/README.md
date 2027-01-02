# Deploying CrossEngin on a VM with Docker Compose

This brings up the whole platform on a single Linux VM: **Postgres** (with the
`pg_uuidv7` extension), a one-shot **schema migration**, the **operate-server** API,
the **operate-web** admin UI (including the `/platform` tenant-management console),
and **Caddy** for automatic HTTPS.

## Prerequisites

- A Linux VM (2 vCPU / 4 GB RAM is a comfortable start) with **Docker Engine + the
  Compose plugin** installed, and **ports 80 and 443** open to the internet.
- A **domain** you control, with two DNS records pointing at the VM's public IP:
  - `erp.example.com` → the UI
  - `api.erp.example.com` → the API
- Outbound internet during the build (the images fetch npm packages and the
  `pg_uuidv7` release).

## First launch

```bash
git clone <your-fork-url> crossengin && cd crossengin/deploy

cp .env.example .env
# Edit .env: set POSTGRES_PASSWORD, POSTGRES_APP_PASSWORD (the role the API
# connects as -- see "The database roles"), DOMAIN, ACME_EMAIL, a strong token in
# OPERATE_ADMIN_API_KEY, the two login secrets (CREDENTIAL_PEPPER and
# OPERATE_TOKEN_SIGNING_KEY), CURSOR_ENCRYPTION_SECRET and
# AUDIT_CHAIN_SIGNING_KEY -- five secrets, one generator line each in
# .env.example. The cursor one is not optional on this
# pack: unsealed, `?sort=work_email` hands that field's plaintext back in
# `nextCursor` to a caller the body redacts it from. The chain one is what makes
# the audit trail tamper-evident: without it every audited row is written
# UNANCHORED and the two hourly chain passes print one warn line each and skip.
# Back it up -- it is the only thing that can verify the entries written under
# it; to rotate it see "Rotating the audit-chain key". The UI has a login now, so
# you create the first tenant and user yourself -- five curl calls, no shell in
# the container; see "The UI has a login" below.

docker compose up -d --build          # build images + start everything
docker compose logs -f migrate        # watch the schema apply, then exit 0
```

When `migrate` has exited successfully and `caddy` has obtained certificates
(`docker compose logs -f caddy`), open:

- **UI:** `https://erp.example.com` — the admin console; tenant management is at `/platform`
- **API:** `https://api.erp.example.com`

> The `migrate` job runs on every `up` and is safe to: it compares the live schema with the
> catalog and applies only the difference, so on a converged database it changes nothing. That is
> where its idempotency comes from — not from `_meta_migrations`, which records what ran and is
> deliberately not consulted to skip anything (a statement whose object was later dropped is still
> recorded as run). On a fresh volume the difference is the whole meta-schema, applied before the
> API starts. What it does when the schema *has* changed is in
> [Before an upgrade that changes the schema](#before-an-upgrade-that-changes-the-schema).

### If `extensions` exits 2

```bash
docker compose logs extensions
```

Exit **2** is psql's code for *the connection to the server went bad* — it never ran the SQL. That
matters, because a failure **in** `00-extension.sql` would be exit **3** under `ON_ERROR_STOP=1`, and
only then is the extension the thing to look at. Two causes, and the log names which:

- **`connection to server at "db" … failed`** — the container could not reach Postgres. On a first
  `up` this was a race until the `db` healthcheck gained `-h 127.0.0.1`: without a host
  `pg_isready` probes the Unix socket, and the official entrypoint runs the init scripts against a
  temporary server started with `listen_addresses=''`, so the socket answers *accepting connections*
  while nothing is listening on 5432. `docker compose up -d` again succeeded, which is what made it
  look intermittent. Pull and rebuild if your compose file predates that flag; otherwise check the
  `db` container is up at all (`docker compose ps`).
- **`role "…" does not exist`** or **`password authentication failed for user "…"`** — `.env` is the
  problem and the database is fine. `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB` are read
  by *both* services: `db` creates that role at initdb time and `extensions` connects as it. Two
  causes, and this message cannot tell you which:

  **The value changed after the first `up`.** Postgres uses it once, to create the role in a fresh
  data directory, so a later edit does not change the role's password — the volume still holds a
  cluster made with the old one, which is why `db` reports healthy while nothing can connect. Put
  the old value back, or destroy just the database:

  ```bash
  docker compose down
  docker volume rm crossengin_db-data      # erases the database
  docker compose up -d --build
  ```

  Removing that one volume rather than `down -v` is deliberate: `-v` also takes `crossengin_caddy-data`,
  and re-issuing the certificate counts against Let's Encrypt's limit of 5 duplicate certificates
  per week — cycle a few times and you are rate-limited into plain HTTP, where the login silently
  cannot work.

  **Or `$` / `#` in the password.** Compose interpolates `$NAME` in `.env`, so `pa$$word` becomes
  `pa` plus two empty variables behind a "variable is not set" warning that scrolls past in a build
  log, and `#` starts a comment. `openssl rand -hex 24` avoids the question.

  To keep the database instead, set the role's password to match `.env`. A local socket connection
  inside the container is trusted, so this needs no password:

  ```bash
  docker compose exec db psql -U "$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)"     -d postgres -c "ALTER ROLE "$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)"     WITH PASSWORD '$(grep '^POSTGRES_PASSWORD=' .env | cut -d= -f2-)'"
  ```

Nothing downstream runs if this fails: `migrate` is gated on
`extensions: service_completed_successfully` and `api` on `migrate`, so a stack whose first service
could not connect reports exactly this one error and stops, rather than failing later somewhere less
obvious.

### If `migrate` exits 1

Read the reason first — it is printed, and there are only a few:

```bash
docker compose logs migrate
```

**`PRECONDITIONS FAILED — no statements were executed … [MISSING_EXTENSION]
uuid_generate_v7() is required but is neither an installed extension nor a defined function`**

The database has no `uuid_generate_v7()`. Every `meta.*` id defaults to it, so the applier refuses
before executing anything — nothing is half-applied.

It happens on a `db-data` volume that was created **before** the image could install the extension,
and the arm64 build defect guaranteed a population of those: `postgres/init/00-extension.sql` runs
from `/docker-entrypoint-initdb.d`, which the entrypoint fires **only on the first initialisation of
an empty data directory**, so fixing the image does not repair a database created before it. initdb
is skipped, `db` reports healthy, and `migrate` fails identically on every `up`.

The one-shot `extensions` service now issues `CREATE EXTENSION IF NOT EXISTS pg_uuidv7` on **every**
`up` for exactly this reason, so the repair is just:

```bash
git pull && docker compose up -d --build
```

If you are on a stack without that service, the same statement by hand (keeps all data):

```bash
docker compose exec db psql \
  -U "$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)" \
  -d "$(grep '^POSTGRES_DB=' .env | cut -d= -f2-)" \
  -c 'CREATE EXTENSION IF NOT EXISTS pg_uuidv7' \
  -c 'CREATE EXTENSION IF NOT EXISTS pgcrypto'
docker compose up -d
```

Those two `grep`s are the idiom from the password-repair step under
[If `extensions` exits 2](#if-extensions-exits-2) above, and the reason is the same: this command
used to read `"$POSTGRES_USER"` and
`"$POSTGRES_DB"`, which the **operator's** shell expands and where both are unset. They live only
in `deploy/.env`, and no step in this file sources it. So the repair ran as
`psql -U "" -d ""` against a cluster that has neither — it could not work, and it is the same
defect the backup command under [Day-2 operations](#day-2-operations) carried, much further down the
same document — so this file shipped one defect twice, and the copy on the recovery path is the one
an operator reaches at the moment it is needed.

If `CREATE EXTENSION` answers `extension "pg_uuidv7" is not available … Could not open extension
control file`, the **server** does not have the `.so` and the image needs rebuilding
(`docker compose build --no-cache db`) — that is the arm64 case, and it is a build defect rather
than a database one.

Starting over instead, **which destroys every row**:

```bash
docker compose down -v && docker compose up -d --build
```

Other reasons `migrate` exits 1, in rough order of likelihood: `.env` not present or
`POSTGRES_PASSWORD` disagreeing with the volume's stored password (the password is set at initdb and
changing `.env` afterwards does not change it); and individual statements failing, which the report
lists with an index and a message — the applier continues past a failure and re-runs it next time,
so a partial apply is recoverable.

### The database roles

The stack connects to Postgres as **two** roles, and the split is what makes the catalog's
row-level-security policies do anything.

- **`POSTGRES_USER`** (`crossengin`) is the image's initdb superuser. `extensions`, `migrate` and
  `app-role` run as it, because they create and alter the catalog, and it owns every table `migrate`
  creates. Backups run as it too, and must: `pg_dump` as a role the policies confine stops at the
  first policied table with `query would be affected by row-level security policy` and exits 1.
- **`POSTGRES_APP_USER`** (`crossengin_app`) is the role the **API** connects as: `NOSUPERUSER`,
  `NOBYPASSRLS`, owning no table, with `SELECT, INSERT, UPDATE, DELETE` on the catalog's tables and
  nothing on `meta._meta_migrations` (the applier's bookkeeping, which a role that could write it
  could use to make the next `apply` skip a statement).

Until this split the API connected as `POSTGRES_USER`, which is a superuser, holds `BYPASSRLS` and
owns every table — any one of the three makes every policy inert for the session. Tenant isolation
held anyway, because every store also filters on `tenant_id` itself; the policies are the second
belt, and a second belt no statement consults is a declaration rather than a control. The API says
which it got at boot, either way:

```text
[pg] row-level security: role crossengin_app is confined on all 115 policied table(s) in schema meta — …
[pg] row-level security: role crossengin BYPASSES the policies on 115 of 115 policied table(s) … — it is a superuser (115) …
```

The second is a **warning and never a refusal**: every deployment that predates this split connects
that way and answers correctly, so refusing would break a working deployment to protect the second
belt.

**The `app-role` service** is a one-shot `psql -f postgres/roles/app-role.sql` that runs as the owner
on every `up`, after `migrate` and before `api`, for the `extensions` service's reason —
`/docker-entrypoint-initdb.d` fires only on a volume's first initialisation, and before `meta`
exists. It creates the role if absent, re-asserts its attributes, sets its password from
`POSTGRES_APP_PASSWORD`, grants every table `migrate` has created, and sets default privileges for
one created later by the owner. It then takes `DELETE` back on every table the catalog fences
against a tenant delete (a restrictive `FOR DELETE USING (false)` policy), so such a `DELETE` from
the API is refused `42501 permission denied` by name instead of answering `DELETE 0`, which looks
exactly like an empty table. Its last line reads the result back from the catalog:

```text
app-role: crossengin_app is ready -- superuser=f bypassrls=f; DML on 122 of 146 catalog tables in meta (DELETE withheld on 24 fenced); owns 0 of them
```

It **refuses** — exit 3, and `api` does not start — when `POSTGRES_APP_PASSWORD` is empty, still the
`.env.example` placeholder, under 16 characters, or equal to the owner's password (which is what an
unset one falls back to), and when the role would bypass the policies anyway: it is a member of
`POSTGRES_USER` or owns a table in `meta`. Naming `POSTGRES_USER` itself is the opt-out below, not a
refusal. Each refusal is one
sentence naming the fix:

```bash
docker compose logs app-role
```

**An upgraded deployment lands on the opt-out, not on a refusal.** Its `.env` predates the split and
has neither line, and both compose services fall back to the owner (`${POSTGRES_APP_USER:-${POSTGRES_USER}}`,
and the same for the password), so `app-role` prints that the API connects as the catalog owner and
the API keeps answering as before — with `[pg] row-level security: … BYPASSES` on every boot. That
is deliberate: an earlier draft refused there, and since Compose recreates a changed container
before it waits on that container's dependencies, the refusing `up` would have replaced the running
API with one that never starts. To take the split, add the two lines `.env.example` carries
(`POSTGRES_APP_USER=crossengin_app`, and a password from `openssl rand -hex 24`) and run
`docker compose up -d` — no data changes and nothing is migrated. Setting the user and forgetting the
password is refused by name, because the password would fall back to the owner's and one secret would
then open both roles. Changing the password later and re-running `up` rotates it.

**Keeping the old behaviour** is a declared choice, made in `.env` and announced twice: set
`POSTGRES_APP_USER` to the same name as `POSTGRES_USER` and `POSTGRES_APP_PASSWORD` to the same value
as `POSTGRES_PASSWORD`. `app-role` then creates and grants nothing and prints that the API connects as
the catalog owner, and the API's boot line says `BYPASSES` on every start — which is the record that
the choice was made. It is the only spelling of the owner `app-role` accepts; any other route to an
RLS-bypassing role is one of its refusals above.

**What still needs the owner**, measured against a cluster shaped like this one:

- **Everything the shipped command mounts works as the app role** — the full first-tenant bootstrap
  below, entity reads and writes, `?q=` search, the hourly checkpoint and integrity passes (both
  write their rows), the notification drain, the idempotency store and `set-credential`.
- **`--store pg-columns`** is one variable: set `OPERATE_STORE=pg-columns` in `.env` (ADR-0547) and
  run `docker compose up -d`. Do not edit `--store` in the `api` command: four services read the
  variable, and a hand edit changes only one of them. On that store the API keeps its records in
  typed per-entity tables in `public`, which a role that owns nothing cannot create or alter, so the
  one-shot **`column-schema`** step creates and migrates them **as the owner** on every `up`
  (ADR-0440), after `app-role` and before `eraser-role`, and grants the app role DML on each. With
  `OPERATE_STORE` unset or `pg` the step prints that there is nothing to apply and exits 0. Its order
  is the point: the deletion role's grants on those tables are derived from the catalog, so a table
  created after `eraser-role` ran had none — measured, with `column-schema` run by hand after `up`
  as these notes used to say, the deletion role held `DELETE` on 0 of 54 entity tables until
  `eraser-role` was re-run. The API verifies the schema at boot and refuses, naming each missing
  column, when it does not match the pack it serves. **Switching stores moves no data**: the API on
  `--store pg` warns at boot (`[store] … schema public holds N table(s) --store pg-columns
  created …`) when this database holds the other store's tables, which is what an upgrade that kept a
  hand-edited `--store pg-columns` line out of the new compose file would look like.
  A company with an industry pack or its own activated design is served from **its own schema**
  (`t_<hex>`), which needs `CREATE` on the database — and the confined app role holds none
  (`42501 permission denied for database`, measured). So on `--store pg-columns` an unset
  **`TENANT_SCHEMA_OWNER` means `crossengin_tenant_schemas`** (ADR-0547): the `app-role` step
  provisions a `NOLOGIN` role that owns the per-tenant schemas and nothing else (`NOSUPERUSER`,
  `NOBYPASSRLS`, a member of no role, holding `CREATE` on the database and `USAGE` on `public`),
  grants it to the app role `WITH INHERIT FALSE, SET TRUE`, and moves any `t_<hex>` schema the app
  role already owns (with its tables) to it (ADR-0491); the API adopts that role after checking it
  carries the step's marker, and says so. On `--store pg`, which creates no per-tenant schema, unset
  means none, because the role would only give the app a `SET ROLE` to something that can create
  schemas. Setting the variable names another role (or the same one explicitly) on either store. The
  API `SET LOCAL ROLE`s to it for the one transaction that applies a tenant's DDL and grants itself
  `USAGE` and DML on the schema, so it serves a tenant's tables **without owning them** — row-level
  security confines it there too. The boot line `[tenant-schema] per-tenant schemas are created as
  and owned by …` asks Postgres whether the API can `SET ROLE` to it and whether it holds `CREATE`,
  rather than trusting the variable; with no owner and a confined role it warns that assigning a pack
  is refused, and the assignment answers **`503 tenant_schema_owner_unset`** naming the variable
  instead of the unclassified 500 it used to be. A tenant's **activated design** in the same
  configuration — or with an owner the API may not `SET ROLE` to, one that holds no `CREATE`, or one
  that does not exist — answers **`503 tenant_schema_privilege_refused`** on every request, with the
  cause and the remedy in the `[tenant-gateway]` log line (ADR-0561). It is **not** served from the
  JSONB fallback, which earlier versions of the boot line said; that fallback is only for a design
  whose schema change the API declines to make. The refusal is remembered for a minute, so a grant
  fixed by re-running `docker compose up` is picked up without restarting the API; a change to
  `TENANT_SCHEMA_OWNER` itself needs the restart that `up` gives it. The step refuses a name equal to the app role or the
  owner, a role it did not create, and one that has since gained a membership or a table in
  `meta`/`public`. It needs the app-role split: with `POSTGRES_APP_USER` naming the owner the step
  provisions nothing, and the API (a superuser then) creates and owns its schemas as before. A
  session that issues `SET ROLE` to it *is* the schemas' owner, so the confinement holds for the
  API's ordinary statements and not against one that can issue arbitrary SQL — the same reach the app
  role had when it owned the schemas itself. Unsetting the variable on `--store pg` later leaves the
  role and its schemas as they are; on Postgres before 16 a membership always carries `SET`, so the
  app role is made `NOINHERIT` instead.
  **A refused pack assignment leaves no schema behind** (ADR-0557). The company's schema is created
  by the same transaction that records the assignment and moves its rows, so a refusal raised in that
  transaction — `concurrent_change`, `industry_pack_records_not_relocatable`,
  `industry_pack_storage_not_permitted` on a row or the assignment, `industry_pack_storage_unavailable`
  — rolls the schema back with everything else, and *"nothing was changed"* in its detail is true.
  Before it, the schema was created in a transaction of its own first, and each of those refusals
  left a `t_<hex>` schema of empty tables (or a losing concurrent assignment's tables inside the
  winner's schema). An upgraded deployment may hold such leftovers: a `t_<hex>` schema for a company
  with no active or lapsed industry pack and no activated design, whose tables hold no rows. The API
  names them at boot (`[tenant-schema] N of M per-tenant schema(s) are leftovers — …`, or `none a
  leftover`; ADR-0561), reading only and dropping nothing, and a detached company's emptied schema is
  named with them. They are harmless to serving but make that company's later design read as
  *stranded* if it redefines an entity the leftover tables already carry; drop one as the database
  owner with `DROP SCHEMA "t_<hex>" CASCADE;` after checking its tables are empty. Detaching a pack is not a
  refusal and still leaves the company's emptied schema in place; a later re-assignment applies over it.
- **The Article 17 deletion pipeline** (run by `--tenant-deletion-routes` and `--deletion-runner-ms`)
  refuses every deletion on a confined session with `rls_would_confine_this_session`, by design: the
  shared-table erasure asks Postgres before it deletes anything, because a `DELETE` the policies
  confine reports zero rows while the rows remain, and it refuses rather than signing a proof over
  data that is still there. (`--tenant-erasure-routes` drops a tenant's own schema, which needs that
  schema's owner rather than an unconfined session; `--deletion-request-routes` only moves requests.)
  **Set `DELETION_PGUSER` and `DELETION_PGPASSWORD` in `.env`** and the deletion pipeline — every
  statement of the erasure, the tombstone and its chain anchor, and the tenant-erasure route's survey
  and drop — runs on a separate connection as that role, while every request, including the
  tombstone read route, stays on the confined app role (ADR-0453). Environment only, never a flag.
  The boot line `[deletion] Article 17 erasure runs as …` says which role, whether it is a superuser,
  and whether a deletion can complete there — by running the erasure's own probe, which also names a
  missing or unscoped target table, rather than trusting the variable.
  **Name the dedicated role, `crossengin_eraser`** (ADR-0458): set
  `DELETION_PGUSER=crossengin_eraser` and a `DELETION_PGPASSWORD` of its own (`openssl rand -hex 24`),
  and the one-shot `eraser-role` step provisions it on every `up` as `NOSUPERUSER BYPASSRLS`, owning
  nothing, a member of no role, and holding exactly what the pipeline's statements use: `SELECT` and
  `DELETE` on the tables an erasure empties (every tenant-scoped `meta` table the catalog does not
  fence against a tenant delete, the six it fences against a tenant but the erasure still empties —
  `meta.crypto_audit`, the three `dr_*` execution and readiness tables, `meta.notification_suppressions`
  and `meta.slo_enforcement_actions` — plus the boot schema's entity tables); `SELECT` on the two statutory
  tables it reads for its retention claim (`meta.invoices`, `meta.tenant_credits`), on `meta.tenants`
  and on `meta.forensic_chain_entries`; and `INSERT` on `meta.tenant_tombstones`,
  `meta.forensic_chain_entries` and `meta.tenant_lifecycle_events`. Nothing else: no `UPDATE`, no read
  of `meta.users` or of any other table, and no default privilege, so a table `migrate` adds later is
  ungranted until the step re-runs. `BYPASSRLS` takes the `DELETE` fences out of play for this role,
  which is why the absence of a grant is the only thing protecting the retained tables from it. It
  refuses, by name and before touching a role, a password that is empty, the placeholder, shorter
  than 16 characters or equal to another role's; a name equal to the app role; **any** membership the
  role holds (a member of a `SUPERUSER` role can `SET ROLE` to it, a member of the app role or of
  `pg_write_all_data` inherits `UPDATE` or `DELETE`); and any role that is a member of it (which could
  `SET ROLE` past row-level security). The grants are recomputed from the catalog on every `up`, so a
  table `migrate` added since is granted and one fenced since loses its `DELETE`; until that re-run
  the `[deletion]` boot line names the missing grant and a deletion is refused
  `table_privilege_missing` before anything is destroyed and handed back for a retry. Its line reads
  `a dedicated role` at info level, and a role holding more than this — a membership, an owned
  table, an `UPDATE`, a `DELETE` on a table the erasure retains — reads `broader than the erasure needs` at warning level.
  **It drops a per-tenant `t_<hex>` schema only through `TENANT_SCHEMA_OWNER`** (ADR-0491).
  `DROP SCHEMA` needs the schema's owner, so the one membership the step grants it is in that role,
  `WITH INHERIT TRUE, SET FALSE` — it can drop the schemas and cannot become the role that creates
  them — and only while that role is still the narrow one `app-role` made: any other membership is
  still refused, and so is this one once the owner holds more than the per-tenant schemas. It does
  inherit that role's `CREATE` on the database, which lets it create a schema and nothing in `meta`.
  The `[deletion]` line asks the same narrowness of Postgres and reads `a dedicated role` with it.
  Without `TENANT_SCHEMA_OWNER`, on a deployment with `--per-tenant-manifests` (which creates them,
  on `--store pg-columns`) or `--tenant-erasure-routes` the boot line says it can drop none, the
  schema-erasure routes answer `503 schema_not_droppable` for an existing schema rather than failing
  partway, and a deletion of such a tenant is released `preflight/schema_not_droppable` before
  anything is destroyed (ADR-0477). The owner (`POSTGRES_USER`) still works
  for all three surfaces and the step leaves it alone, but in the official image it is a
  **superuser**, so a compromise of the internet-facing `api` process then yields the whole database
  server (`COPY … TO PROGRAM` included); the boot line warns of it on every start.
  **Unsetting or renaming `DELETION_PGUSER` retires the role the step provisioned** rather than
  leaving a `LOGIN BYPASSRLS` credential behind: the step marks the role it creates, and on the next
  `up` any marked role the variable no longer names is made `NOLOGIN NOBYPASSRLS` with every grant
  revoked (not dropped, which is irreversible). Naming it again re-adopts it.
  Unset, a deletion refused for a cause the deployment can fix *before anything is destroyed* (a
  confined role, a missing table) releases its request back to `verified` — the refusal recorded in
  `last_attempt_refusal`, the deadline unchanged, the tenant still `pending_deletion` — so it is
  retried once the cause is fixed, without the data subject resubmitting — no sooner than the backoff
  in `retry_not_before` (one minute, doubling per release up to an hour, ADR-0458, and never past the
  point a day before the deadline), and ahead of any request with a later deadline once it has
  elapsed. The read route shows `lastAttemptRefusal`, `releaseCount` and `retryNotBefore`;
  `lastAttemptRefusal` is shown only when it is a list of refusal codes, and is otherwise withheld
  with `lastAttemptRefusalWithheld: true`. A refusal raised after the
  erasure has begun deleting is rejected, as before, because retrying it would repeat a full erasure
  and rollback on every runner tick. None of the deletion flags is on the shipped command.
- **The job fleet is on and needs no owner connection** (`--workflow-workers`, `--schedule-ms`,
  `--emit-entity-events`, all on the shipped command). The worker claims one tenant at a time under
  that tenant's own context (ADR-0440), so the confined `crossengin_app` role runs jobs; the boot
  line says so. Five of `erp-core`'s fourteen jobs run (overdue invoices, inventory reorder,
  depreciation, sales order → invoice, work order completion) and every write they make goes through
  the same grants, guards, ledger effects and audit row a person's does, as `--job-actor-role`
  (`erp_admin`). The timer and activity workers still print `no_definitions` and stay off, because
  no workflow definition is authored on a stock deployment, and `--workflow-cancel-role` is not on.
  A run that fails raises one inbox notice to the workspace's administrators naming the remedy, and
  `--unusual-entries-scan-hours 24` runs the Review page's rules daily and tells its reviewers about
  new findings (ADR-0500); both are delivered by `--notification-drain-ms`.
- **The `rekey` and `replay --all-tenants` subcommands** run as the owner by design — the first
  refuses a confined session, because a confined session would count zero rows to re-encrypt beside
  a key generation it is about to destroy, and the second is an owner-only diagnostic. Pass the
  owner's connection to that one command:

```bash
docker compose exec \
  -e PGUSER="$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)" \
  -e PGPASSWORD="$(grep '^POSTGRES_PASSWORD=' .env | cut -d= -f2-)" \
  api node apps/operate-server/dist/bin/operate-server.js rekey --plan --tenant <id> --confirm-tenant <id>
```

## Create your first tenant

Once up, use the platform console you just launched — which now needs a login, so do
**The UI has a login** below first. Via the API instead:

```bash
# The token half of OPERATE_ADMIN_API_KEY, i.e. everything before the first colon.
ADMIN_TOKEN=${OPERATE_ADMIN_API_KEY%%:*}

curl -sS -X POST https://api.erp.example.com/v1/platform/tenants \
  -H "x-api-key: $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"slug":"acme","name":"Acme Inc.","tier":"small","region":"eu"}'
```

The console can list / create / suspend / archive / reactivate tenants; the `schema_name`
is auto-derived from the slug. (Hard deletion is intentionally not exposed — that's the
audited GDPR flow.)

## Create your first user

An api-key spec is `token:role:tenant[:principalId]`, and the optional 4th field is what
makes the key a **person** rather than a service account:

- `token:platform_admin:<tenant-uuid>` — no principal named. Every such key shares one
  placeholder principal id, so it resolves as a `service_account`: the read-state and
  preference routes refuse it outright rather than handing two keys one shared identity,
  and the notification inbox is per-recipient so it comes back empty. This is the right
  shape for the bootstrap key in `.env.example`: an operator, not a tenant user.
- `token:ap_clerk:<tenant-uuid>:<user-uuid>` — names a principal, resolves as a `user`, and
  the per-person surfaces work. That `<user-uuid>` must be a real `meta.users.id`.

The registry that creates one is mounted: `--platform-user-routes --platform-user-role
platform_admin` is on the `api` command. It was *not*, for as long as this section has
existed — the compose file's own comment named the flag and the command did not pass it,
so every reader of this page was told to POST to a route their stack did not serve. The
grant is fail-closed, so with no `--platform-user-role` nothing is mounted at all and the
API says so at boot; it is deliberately a *different* grant from `--platform-admin-role`,
because the people who may create tenants need not be the people who may mint the
identities inside them. The calls below use the bootstrap key, which is why the shipped
value is `platform_admin`.

```bash
# Provision the principal and its tenant membership in one call. `id` is accepted — and is
# the point — because the id that needs a row is one the deployment has already committed
# to in an --api-key spec.
curl -sS -X POST https://api.erp.example.com/v1/platform/users \
  -H "x-api-key: $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"user":{"id":"<user-uuid>","email":"ana@acme.example","displayName":"Ana"},
       "membership":{"tenantId":"<tenant-uuid>","primaryRole":"ap_clerk","status":"active"}}'

# Or grant a membership to an existing principal (the tenant comes from the path, never
# the body). `status` has no default: "active" grants access now, "invited" only promises
# it, and only an active membership resolves as a notification recipient.
curl -sS -X POST https://api.erp.example.com/v1/platform/tenants/<tenant-uuid>/members \
  -H "x-api-key: $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"userId":"<user-uuid>","primaryRole":"ap_clerk","status":"active"}'
```

The rest of the surface is `GET /v1/platform/users` and `/users/{id}`,
`POST /users/{id}/suspend` / `/reactivate` / `/retire`,
`GET /v1/platform/tenants/{tenantId}/members`, and
`POST .../members/{userId}/activate` / `/revoke`. Every one of them is recorded in the
audit log before it lands; a change that cannot be recorded is refused with a 503 rather
than made quietly.

**What actually needs a row.** Most columns that used to demand one no longer do — the six
`created_by` / `requested_by` / `decided_by_user_id` references on `pack_installations`,
`notification_templates`, `access_review_campaigns`, `access_review_decisions`,
`workflow_definitions` and `gateway_routes` are plain TEXT now, so those stores record
whichever principal acted without a registry row existing first. What still needs one is
the set where the reference is right — a user's own per-viewer state, which must go when
the user does, and the two tables that are *about* the user:

`notification_digests`, `notification_preferences`, `notification_read_states`,
`notification_read_watermarks`, `user_tenant_membership`.

**The boot survey.** `operate-server` checks, at every boot, whether the principal ids its
own `--api-key` specs name have a `meta.users` row — unconditionally, because the writers of
those five tables fail at their first `INSERT` whether or not the registry is mounted:

```sh
docker compose logs api | grep '\[platform-users\]'
# [platform-users] meta.users readiness: readable — 1 of 1 principals have no meta.users row; ...
#   unprovisioned principal: 7f3a...
#   will raise 23503: notification_read_states.user_id
```

Nothing is printed when every named principal is provisioned. When it does fire, there are
two correct fixes and you pick per key: provision that exact id through the route above, or
drop the 4th field so the key is honestly a service account. Specs that name no principal
are deliberately *not* listed — provisioning the shared placeholder would make it satisfy
the per-person guards again, which is the whole thing those guards prevent.

The line also names three states that are *not* "not provisioned", and the difference
matters because none of them is fixed by creating a row: `unreadable` (the API's role has
no `SELECT` on `meta.users` — grant it, and note that without `INSERT` the registry routes
cannot fix anything either), `unreachable` (the database was not up yet) and `absent` (no
`meta.users` at all — the `migrate` job has not applied). JWT-authenticated
principals are outside the survey entirely: their ids come from the IdP's `sub` at request
time, so there is no set to check at boot.

## Going to production (auth)

**End users sign in with the credential login, and that is already on.** The shipped `api`
command passes `--credential-login` with `--jwt-issuer` and `--jwt-audience`: the API mints its own
EdDSA session token at `POST /v1/auth/token` and verifies it on every request, and the UI's
`/login` is that route. There is nothing to switch to for real end users — see
[The UI has a login](#the-ui-has-a-login). The bootstrap api-key stays what it is: the credential
the five bootstrap calls use.

**`--jwks-*` is not a federated-login route, and this section used to say it was.** It told you to
add `--jwks-url https://your-idp/.well-known/jwks.json` plus a second `--jwt-issuer` and
`--jwt-audience`, which does not boot beside `--credential-login`
(`--credential-login and --jwks-url are mutually exclusive`), and the duplicated issuer and audience
are last-wins on argv, so they silently change what the login's own tokens assert. What the three
JWKS flags actually are is a way for an **API client** holding its own Ed25519 key to call this API
with a token it signed itself, and they have preconditions a standard identity provider does not
meet:

- **EdDSA (Ed25519) only.** A token whose header says anything else — RS256, which OIDC makes the
  default — is refused `401 … credential_malformed` before any key is looked up, and a remote JWKS
  keeps only `kty: OKP, crv: Ed25519` entries, dropping RSA and EC keys without a word. Most hosted
  IdPs sign RS256, so pointed at one of them every request is a 401.
- **One issuer and one audience.** `iss` must equal `--jwt-issuer` and `aud` must equal
  `--jwt-audience` — the same pair the login mints with, since there is one of each on the command.
  A token naming another issuer is `issuer_mismatch`.
- **`sub` and `tenant_id` are required.** A token missing either, or carrying an empty one, is
  refused `401 … required_claim_absent`, like a missing `exp`, `iss` or `aud`. Without `sub` every
  such token resolved to one shared principal; without `tenant_id` the caller's own `x-tenant-id`
  header chose the tenant (ADR-0098's recorded decision, which is now opt-in). `--jwt-optional-claim
  sub` / `--jwt-optional-claim tenant_id` restore the old behaviour, and the boot line names what
  each relaxation costs.
- **`scope` is read as role names, except platform roles.** The first is the primary role and the
  rest are secondary, so an IdP's `openid profile` scopes are read as roles. A scope naming a role
  any platform `--*-role` flag grants (`platform_admin` on the shipped compose) is **removed** from a
  token this deployment's own login key did not sign, so an IdP cannot grant tenant provision or
  deletion; `--idp-platform-roles` lets it, and the boot line says which is in force.
- **`--jwks-url` cannot be combined with the login at all**, and `--jwks-key` / `--jwks-file` can —
  but then the login's revocation check stays on, and it refuses any token subject with no active
  membership. A key-holder's `sub` must therefore name a provisioned `meta.users` id with an active
  membership in the tenant it acts in, or every request is a 401.
- **The UI has no way to present a third-party token.** It signs people in with the
  email-and-password form or with single sign-on below, and both end in this deployment's own
  session token, so none of this changes how people log in.

### Single sign-on (OIDC)

**A tenant's people can sign in with their own identity provider over OpenID Connect** (ADR-0490).
The provider is asked who the person is, once; the API verifies the ID token it returns and then
mints **its own** session token through the same mint the password login uses, so nothing on the
request path ever trusts a provider's token. SAML is the next section and SCIM provisioning the one after; neither is
sign-up by SSO: a sign-in reaches only a person you have already provisioned with an active
membership (the five bootstrap calls), matched by the **verified** email address the provider
asserts. Off by default; three flags and one secret turn it on.

1. **The secret, in `deploy/.env`.** `OIDC_SSO_SECRET` seals each tenant's client secret at rest
   and the short-lived state a browser carries to the provider and back, under keys derived per
   tenant. 32+ random bytes, generated as `.env.example` shows; the compose file forwards it. A
   weak or placeholder value refuses boot by name. Changing it later makes every stored client
   secret unopenable, so re-`PUT` each tenant's provider after a rotation.
2. **The flags, on the `api` command**: `--oidc-login`, `--oidc-redirect-uri
   https://<your domain>/api/auth/oidc/callback` (the **web app's** URL — the `{$DOMAIN}` site, not
   `api.`; plain `http` is refused except on a loopback address), and `--oidc-admin-role
   platform_admin` for whoever may configure providers. `--oidc-login` needs `--credential-login`
   and `--store pg`, which the shipped command already has. The boot log says
   `[auth] oidc login: serving …` or names what is missing.
3. **Register the client at the provider** as a *web* application using the authorization-code
   flow, with exactly that redirect URI and the `openid email profile` scopes. A confidential
   client (with a secret) is the default; a public client (PKCE alone, no secret) works too.
4. **Configure the tenant**, with the bootstrap api-key or an operator session:

   ```bash
   curl -X PUT http://127.0.0.1:8787/v1/platform/tenants/<tenant-id>/oidc-provider \
     -H "x-api-key: <the token half of OPERATE_ADMIN_API_KEY>" \
     -H 'content-type: application/json' \
     -d '{"issuer":"https://login.example.com","clientId":"<client id>","clientSecret":"<client secret>","allowedEmailDomains":["example.com"]}'
   ```

   The API fetches the issuer's discovery document before saving, so a typo is a 422 now rather
   than a failed sign-in later. `clientSecret: null` makes the client public; leaving it out keeps
   the stored one, but only for the same issuer and client id. `GET` shows the configuration
   (never the secret); `DELETE` removes it. Every change is audited. Put the client secret in the
   request body, not on a command line anyone can read with `ps`: `-d @file` works.
5. **People sign in** on `/login` → *Sign in with single sign-on*, with the workspace slug.

What is refused, all with one identical 401 so the response says nothing about which step failed
(the reason is in the API's log): an ID token whose signature, issuer, audience, expiry, nonce or
`at_hash` does not verify — `none` and `HS*` included; an address the provider does not mark
`email_verified: true`; a domain not in `allowedEmailDomains`; a person with no `meta.users` row or
no active membership in that tenant (nobody is created by a sign-in); and a provider account that
asserts an address already linked to a **different** account at the same issuer, because an address
reassigned at the provider must not hand over the account. A person whose membership carries a
platform role (on the shipped stack, `platform_admin`) is refused too, every time: whoever runs the
company's identity provider could assert the operator's address, so single sign-on confers tenant
roles only and the operator signs in with their password (ADR-0590, the rule ADR-0589 set for SAML).
An unknown workspace, one with no provider, and a deleted one all answer the same 404 at the start.

Provider notes, from each one's documentation and **not tested against them here** — the live run
used a local provider:

- **Google** — issuer `https://accounts.google.com`, register an *OAuth client ID* of type *Web
  application*. Its ID tokens carry `email_verified`. A Google account can be made for any address
  its holder can receive mail at, so a sign-in proves control of the address and not membership of
  your organisation: list only domains you control in `allowedEmailDomains` (it is required), and
  remember the person must also be provisioned here before a sign-in reaches anything.
- **Okta** — issuer `https://<your-org>.okta.com` (or a custom authorization server's URL), an OIDC
  *Web Application* integration. `email_verified` arrives with the `email` scope.
- **Microsoft Entra ID** — issuer `https://login.microsoftonline.com/<tenant-id>/v2.0`. **Expect
  every sign-in to be refused until you check this**: Entra's ID tokens do not carry
  `email_verified` by default, and an address the provider does not say it verified is refused
  rather than trusted.

### Provisioning people from the company's directory (SCIM)

Off by default. Add `--scim --scim-admin-role erp_admin` to the `api` command (ADR-0575); an
upgraded database needs `crossengin apply` once for the two new tables. A workspace administrator
then opens **Settings → SCIM**, chooses the role a provisioned person is granted (one they hold
themselves, never a platform role), and generates a token, shown once.

In the identity provider (Entra ID *Enterprise application → Provisioning*, Okta *Provisioning →
SCIM 2.0*), the tenant URL is this deployment's API address followed by `/scim/v2`, for example
`https://api.<DOMAIN>/scim/v2`, and the secret token is the one just generated. Use the work email
as `userName`. What happens:

- a new address becomes a person with a membership in that company and the chosen role;
- a member the company added by hand is adopted on the provider's first write;
- an address that already belongs to a person in **another** company is refused (`409 uniqueness`):
  a platform operator grants them a membership here first, and the provider then manages it;
- turning a person off in the provider, or deleting them, revokes **this company's** membership only
  — nobody is deleted and no other company is touched;
- groups the provider pushes are stored and grant **nothing** until mapped (ADR-0580, below).

**Groups map to roles.** An upgrade from ADR-0575 needs `crossengin apply` once more, for three
group tables and one column. In **Settings → SCIM → Groups and roles** an administrator maps a
provider group, by its ID in the provider or by its display name, to one role the company declares
and they hold themselves (never a platform role). A person in a mapped group then holds that role
in this company **as well as** the default role; leaving every group that grants it takes it away,
and their sessions end at once so the removal bites. Two groups mapping one role: the role stays
while either still holds the person. A mapping by ID wins over one by name for the same group. A
role an administrator granted by hand is never taken away by a group, and the default role never
moves. Push groups only after creating their members, because a member the provider names that
this company does not have is refused (`400 invalidValue`). A role a group adds takes effect at the
person's next sign-in.

**Groups inside groups** (ADR-0592) need `crossengin apply` once more, for one table
(`meta.scim_group_children`). A group the provider names as a member of another group (Entra ID's
and Okta's untyped `{"value": "<id>"}`, or `"type": "Group"`) is stored as nested, and a person
inherits the role of every group above their own. Taking the inner group out, or deleting it, takes
the inherited role away and ends the person's sessions, as leaving a group does. A nesting that
would put a group inside itself is refused by name (`400 invalidValue`, "cycle"), and so is a chain
longer than 8 links or one nesting that reaches more than 500 groups or one request that moves more
than 10,000 people under a group's roles: nothing is flattened or cut short. Push the inner group
before the group that contains it. Settings → SCIM's group list shows how many groups each contains
and the roles its people inherit from above.

Every provisioning write is an audit row in the company's scope (`scim.user_*`, `scim.group_*`,
and `scim.user_roles_changed` for each person whose roles a group change moved), naming fields and
never addresses or group names. A provisioned person signs in through the company's single sign-on (above), which
needs exactly the membership provisioning creates, or with a password an operator sets.

### Single sign-on (SAML)

**A workspace can also sign its people in through a SAML 2.0 identity provider** (ADR-0576):
service-provider-initiated, the request sent by HTTP-Redirect and the response posted back by
HTTP-POST. As with OIDC, the API verifies the signed assertion and then mints **its own** session
token through the login's mint; nobody is created by a sign-in, and a person must already be
provisioned with an active membership. Off by default; no secret, two flags, and one optional grant.

1. **The flags, on the `api` command**: `--saml-sso` and `--saml-sp-base-url https://<your
   domain>` — the **web app's** origin, the `{$DOMAIN}` site and not `api.` (plain `http` only on a
   loopback address). Add `--saml-admin-role erp_admin` (or whichever tenant role should manage
   it) so each workspace's own administrator can configure its identity provider; with no role, no
   configuration route is mounted. `--saml-sso` needs `--credential-login`, which the shipped command
   has. The boot log says `[auth] saml login: serving …`.
2. **Give the identity provider the service provider's details.** Each workspace has its own:
   entity ID `https://<domain>/api/auth/saml/metadata/<tenant-id>` (also the metadata URL, which
   serves the SP metadata XML for import) and ACS URL `https://<domain>/api/auth/saml/acs/<tenant-id>`,
   HTTP-POST. Settings → **SAML sign-in** shows both. Ask the provider to **sign the assertion** with
   RSA-SHA256 (or SHA-512), to send a persistent or email-address NameID and an email attribute (or
   an email NameID), and **not to encrypt the assertion**.
3. **Configure the workspace's provider** on Settings → SAML sign-in, by pasting the provider's
   metadata XML or entering its entity ID, its HTTP-Redirect single sign-on URL and its signing
   certificate, plus the email domains allowed to sign in. Certificates that are expired or not RSA
   of at least 2048 bits are refused when saved and skipped when verifying. Every change is audited
   in the workspace's trail. Over the API: `GET`/`PUT`/`DELETE /v1/admin/saml-provider` with a
   session holding the granted role.
4. **People sign in** on `/login` → *Sign in with SAML*, with the workspace slug. The browser must
   accept a `SameSite=None; Secure` cookie on `/api/auth/saml` (it carries only the sign-in's browser
   binding, for ten minutes), because the identity provider returns the person with a cross-site POST.

What is refused, with one identical 401 (the reason is in the API's log): a response that is not
signed, signed with SHA-1 or a key the workspace did not configure, or whose signature covers
anything other than the one assertion it carries (signature-wrapping); a document carrying a
DOCTYPE, a comment or an entity; an encrypted assertion; a response that answers no request this
server issued, answers one already used or expired (ten minutes), or arrives in another browser; a
wrong `Destination`, `Recipient`, `Audience` or `Issuer`; an assertion outside its validity window
(60 seconds of clock skew) or issued more than ten minutes ago; a transient NameID; an address
outside the allowed domains, a person with no account or membership, and an identity-provider
account whose NameID differs from the one already linked to that person. **Whoever controls the
configured identity provider can sign in as any member of that workspace whose address it
asserts**, which is why configuring it is its own grant.

See `operate-server --help` for the full flag surface (SLO enforcement, audit chain,
checkpoints, billing, marketplace, etc.) — add the flags you want to the `api` command.

If you mount the pack marketplace (`--pack-catalog` with at least one `--pack-publisher-key`),
who may list, install and uninstall packs for their workspace under `/v1/admin/packs` is
`--pack-admin-role` (repeatable; `erp_admin` when not passed). It is deliberately separate from
`--admin-role`, which governs the workspace's own settings, and the boot line
`[marketplace] pack installs: … is granted to …` says which roles hold it. Any other caller
gets 403 `admin role required`.

A pack is checked against the installing company's facts (ADR-0593, ADR-0601), and the boot line
`[marketplace] tenant facts for pack compatibility` says where each comes from:

- **Platform version** — this build's own release, stamped from the repository's root
  `package.json` when the image is built. `--marketplace-platform-version <semver>` overrides it,
  and the boot line then says so.
- **Plan tier** — under `--module-billing`, `trial` while a company is trialing, otherwise the tier
  the module catalog grants its ERP Core band: up to 25 users `base`, 50 and 100 users
  `professional`, 200 users or a quoted plan `enterprise`. Without module billing it is unknown.
- **Compliance** — the regimes the company's served manifest declares in `meta.compliancePacks`
  (`hipaa`, `gdpr`, `uae-moh`, `soc2`, `iso-27001`, `pci`, `haccp`, `osha`, `ferpa`,
  `nist-800-53`). This is a declaration: nothing installs or enforces a regime's controls.
- **Dedicated tenancy** — `--marketplace-tenancy dedicated|shared`. A dedicated declaration reads
  false while another live company exists. When a second company is provisioned, or the
  deployment is restarted as `shared`, every install that needed a dedicated tenant is named in a
  `[marketplace] dedicated-tenancy installs` line and in one notice to the platform
  administrators (holders of `--platform-admin-role`). Nothing is uninstalled: a pack
  administrator of that company decides. The live tenant set is compared every five minutes
  (`--marketplace-tenancy-revisit-ms`).

A fact the deployment does not know refuses a pack that constrains it, as
`compatibility_fact_unknown` with the remedy.

Four things the boot log tells you about this deployment's exposure, which are worth
reading once after the first `up`:

- **`[auth] api-key specs: …`** — where the specs came from. A spec's token *is* a
  credential and argv is readable by anyone who can run `ps`, so the compose file passes
  them as `OPERATE_API_KEY_SPECS` in the `environment:` block. If this line names argv,
  something is still passing `--api-key`. Both sources are read and concatenated, so
  moving one does not lose the other.
- **`[pg] database channel: PGSSLMODE=…`** — what the database wire promises. It carries
  `app.current_tenant_id`, which is the whole tenant-isolation boundary, on every query.
  Inside this compose stack the hop is a private Docker network and the default `prefer`
  is reasonable — it offers TLS first and falls back to the clear once per pool, saying which
  in a `[pg] PGSSLMODE=prefer negotiated …` line on first use. The moment the database is
  anywhere else, `PGSSLMODE=verify-full` checks its certificate and that it names `PGHOST` —
  an IP address included, which node-postgres on its own checks against `localhost`;
  `verify-ca` checks the chain and not the hostname and needs `PGSSLROOTCERT`. Point
  `PGSSLROOTCERT` at your provider's root certificate file (a private root such as
  Supabase's or RDS's) and node then trusts **only** that root; leave it unset and
  `verify-full` uses node's bundled CA store. `require` encrypts and authenticates nothing,
  and ignores `PGSSLROOTCERT` (libpq would verify the chain there; this binding does not, and
  the boot line says so).
- **`[indexes] declared indexes on --store …`** and **`[indexes] declared index pass: …`** —
  the manifest's `field.indexed` and `entity.indexes`, built as indexes (`erp-core`: 158 on the
  JSONB table, each a partial index for its own entity; 159 on the column store, where a
  reference column is indexed whether or not it is declared, because a parent delete checks the
  child through it). The API owns no table, so on `--store pg` it only looks; `absent` means the
  `document-indexes` step has not run since the manifest changed. A missing lookup index changes
  how fast a list answers, never what it answers. Measured at 100k–200k rows: a filtered,
  sorted list went from 22 ms to 0.6 ms and a parent delete's foreign-key check from 13 ms to
  0.2 ms. A column-store table created before this keeps its old `idx_<table>_tenant` index,
  which the primary key `(tenant_id, id)` already serves; it is left in place, and
  `DROP INDEX CONCURRENTLY` removes it.
- **`[retention] …`** — whether the four operational tables that only grow are pruned:
  `job_runs`, `gateway_pipeline_executions`, `rate_limit_decisions`, `notification_dispatches`.
  Off unless `--retention-sweep` is passed, because it deletes rows a deployment keeps today (an
  in-app notice older than the period leaves its inbox). With it: hourly, per tenant, in batches,
  defaults 90/30/30/365 days, each changeable with `--retention <table>=<days|off>`. A job's newest
  run is never pruned (the cron scheduler reads it to avoid running the job twice), and nothing
  unfinished is. Platform-scope gateway and rate-limit rows are not pruned by the API's confined
  role — the line says `confined` — so on this stack they still grow; the owner can delete them.
- **`[cursor] cursor disclosure: …`** — whether a caller can read a classified field's
  value out of an entity-list cursor. The keyset cursor carries the plaintext of every
  declared sort key, and the response body's redaction is a different code path that does
  consult the caller's grants — so `?sort=<classified field>` returns in `nextCursor` what
  the same response just withheld. `erp-core` has one such field
  (`Employee.work_email`, `pii`), so this line says `plaintext_disclosing` until
  `CURSOR_ENCRYPTION_SECRET` is set, and names the field either way.
- **`[ai-design] tenant pseudonym: …`** — whether the AI Architect's model provider can
  tell tenants apart (only with `--ai-design`). `CURSOR_ENCRYPTION_SECRET` has a second
  purpose (ADR-0456): it keys the opaque per-tenant id sent as Anthropic `metadata.user_id`,
  as `safety_identifier` on `api.openai.com`, or as the `user` field on an OpenAI-compatible
  server (ADR-0461 — the line names which), so a vendor can attribute abuse to one tenant
  without learning the tenant id. `keyed` means it is sent; `absent` means the secret is
  unset and no tenant identifier is sent at all — never the raw id; `off` means
  `--ai-tenant-pseudonym off` was passed, which sends none while the secret goes on sealing
  cursors. Rotating the secret therefore also gives every tenant a new identity at the
  vendor, resetting its per-tenant abuse history, which is a cost beside the cursor 400 to
  weigh before rotating. When a vendor reports a flagged request by its `ctp_…` id,
  `docker compose exec api node apps/operate-server/dist/bin/operate-server.js
  ai-pseudonym-lookup <ctp_…>` names the tenant (it reads the secret from the container's
  environment and prints it nowhere).
- **`[read-state] per-viewer notification read state mounted for roles: …`** — who gets a
  real unread count. This is not an exposure line but a *silence* line, and it is here
  because the failure is invisible from the UI: the client catches a refusal and falls back
  to counting recent notices, so a role that is not on this line renders a plausible badge
  that cannot tell read from unread. The compose grants `erp_admin` and `platform_admin`: the
  role the bootstrap below actually hands out, and the erp-core role that same walkthrough names
  for somebody who is meant to *use* the ERP. A third needs another `--read-state-role`.

### The UI has a login

It did not until ADR-0358. `operate-web`'s proxy sent one fixed `OPERATE_WEB_API_KEY` on
every request, so **every browser that could reach `$DOMAIN` was that principal** — on the
shipped compose, a `platform_admin` who can provision and delete tenants — and Caddy
terminates TLS and forwards without checking a credential. That variable no longer exists.

What is there now: a `/login` form, an `httpOnly; Secure; SameSite=strict` session cookie,
a `middleware.ts` that redirects a cookie-less page request and answers a cookie-less
`/api/*` request with a 401, and a proxy that forwards **the viewer's own** token. The
cookie is only a hint — the API verifies the token on every request, so a forged or expired
one is a 401 from the API rather than something the browser layer decides.

Four things to know before you expose it.

**Set the two login secrets.** `CREDENTIAL_PEPPER` and `OPERATE_TOKEN_SIGNING_KEY` are
required, and `.env.example` says what each is for and how to generate it. The boot line is
`[auth] credential login: enabled (kid login-v1, public key …)`; if it says `refused`,
nobody can log in and the reason names the variable.

**And set the chain's.** `AUDIT_CHAIN_SIGNING_KEY` is the Ed25519 seed the forensic chain
signs with, and it is the only route to it: there is no flag, because a private key must not
travel on argv (ADR-0301) and a file in `deploy/` is baked into a pushable image layer. One
variable and not two — the public half is derived, because node builds a key from the private
half and silently discards an inconsistent public one, so a pair stated twice can be stated
wrongly and the only symptom is a signer that announces one fingerprint while signing under
another. The boot line is
`[audit-chain] audit chain: enabled (key <fingerprint>, …, from env_only)`; without the
variable the two hourly chain passes print one warn line each and skip, and every audited row
is written **unanchored**. **Back it up.** It is the only thing that can verify the entries
written under it, so losing it leaves a trail nothing can check; rotating it is possible and has
one step that cannot be skipped — see [Rotating the audit-chain key](#rotating-the-audit-chain-key).

**One boot line on a fresh stack is an error and is correct.** `--tenant-status-gate` is a
default now, and it surveys the tenants your api-key specs name before the first request:

```
[tenant-status] 1 configured API-key tenant(s) have no meta.tenants row and EVERY request
from them will be refused 403: 00000000-0000-4000-8000-000000000000
```

That is the placeholder uuid in `OPERATE_ADMIN_API_KEY`, and it has no row because the tenant
id is **minted by the server** — there is no way to name a tenant that does not exist yet. The
key is a platform-routes credential and `/v1/platform` is exempt from the gate, so the
bootstrap below still runs and the console still works. Do not read the line as the default
having broken the deployment; it goes away when a key points at a provisioned tenant. What the
gate buys is the other case: before it, an api-key naming a placeholder tenant *with an ERP
role* was served **200**, writing records under a `tenant_id` with no parent row.

**Create the first user by hand — but not with a shell.** There is no mail channel in a fresh
deployment, so there is no "forgot password" and no self-service sign-up: somebody has to make
the first account deliberately. `.env.example` has the five commands and every one of them is a
`curl` against `127.0.0.1:8787` — create the tenant, create the user, grant a membership (which
is what decides the role every session of theirs carries), set the password, log in.

This paragraph used to say the first password was a shell step, and gave the reason as: the
console sets a password over HTTP, and reaching that route needs a session, which needs a
password. **That reasoning expired when ADR-0364 shipped the operator route**, and it had been
false since: `POST /v1/platform/users/{id}/credential` is authorised by the
`--credential-admin-role` *grant*, which the shipped compose passes, and the credential that
satisfies it is `OPERATE_ADMIN_API_KEY` — an api-key, not a session. Measured on a stack holding
no password anywhere: that call answers 200 with `x-api-key` alone. `set-credential` remains the
answer for a deployment that grants no credential-admin role, and it is the only path that works
with the API refusing requests; it is no longer the only path for this one. The password comes
from the environment and never from argv either way; the subcommand refuses `--password` by name
and says why.

**Every user after the first is a console step** — see *The console* below. Until ADR-0364 that
was not true of any of them: `--platform-user-routes` mounted ten identity routes and the one act
that makes them usable had no route at all, so onboarding broke at step 3 of 4 and a
`docker compose exec` was mandatory per person.

**And the documented bootstrap was one step short of runnable until now.** Every version of it
omitted creating the tenant, so the membership call — step 3 of 5 — answered
`422 cannot grant a membership: meta.tenants has no row for the id this grant names` on every
fresh deployment, and there was no documented source for the `<tenant-uuid>` it wanted. The
tenant id is **minted by the server** (`POST /v1/platform/tenants` takes `{slug, name}` and
rejects an `id` key), which is also why `OPERATE_ADMIN_API_KEY`'s tenant uuid is a placeholder
that can never name a real tenant — and why `/v1/platform` is exempt from the tenant-status gate.

**What ends a session, and how fast.** The membership's primary role *and its secondary roles*
are read at login and stamped into the token, so *granting* or *changing* a role takes effect at
that person's next login. *Taking access away* does not wait for the token to expire: a
**revoked** membership stops working within **30 seconds** (the membership directory's cache,
ADR-0381), a **suspended** user's sessions end at once, and setting or changing a password ends
that user's other sessions (ADR-0448). If you need *every* session cut off now, rotate
`OPERATE_TOKEN_SIGNING_KEY`.

Secondary roles are additive and were inert before ADR-0369: the membership form accepted
them, stored them and showed them in the Members panel, and the session carried the primary
alone. A principal now holds the union of its roles, so the usual answer to "this person
administers tenants *and* works in the ERP" is one membership with
`primaryRole: platform_admin` and `secondaryRoles: ["erp_admin"]` — measured on `erp-core`,
that reaches 250 of 255 (entity, operation) pairs where `platform_admin` alone reaches 0.
Two consequences worth knowing. A role name may not contain a space (the token's scope claim
is space-delimited, so the grant is refused with that reason). And an **api-key** carries
exactly one role whatever the membership says — `--api-key key:role:tenant` has one role
field and names no person, so there is no membership to read a list from; if a key needs two
roles, declare a manifest role that inherits both.

A wrong password locks the account after `--login-lockout-attempts` tries (10 by default)
for `--login-lockout-seconds` (15 minutes). That bounds guessing against one account and
deliberately does **not** address credential stuffing — one password tried across many
accounts — for which there is no per-IP limit available here: behind Caddy every request
arrives from the same container address. It also means anyone who knows an email address can
lock that user out for the window, which is why the window lapses rather than being
permanent and why `set-credential` clears a lock.

### The console

Once you can log in, `https://$DOMAIN` is where the deployment is operated. What is reachable,
and what is not:

| Where | What you can do |
| --- | --- |
| **Platform → Tenants** | List, filter by status, create. Open one to see its record and to suspend / archive / reactivate it — each needs a typed **reason**, which lands in the tenant's permanent lifecycle trail. |
| **Platform → Tenants → one tenant** | Grant a membership (user id, primary role, optional secondary roles, and a status you must choose), activate or revoke one, and see every member of that tenant. The secondary roles are additive and take effect at that person's next login — they were accepted and inert before ADR-0369. **Create starter chart of accounts** gives an active tenant the ledger accounts of the 29-account chart it lacks (ADR-0521 added five sales and marketing expense accounts, 6210–6250, ADR-0522 added 5200 Inventory write-offs, and ADR-0594 added 3900 Opening balance equity; running it again on an older workspace adds just those) and points its unset finance account-code settings at them (ADR-0465). It never replaces an existing account or a chosen setting, and points a setting at an account the tenant already had only if that account has the chart's type and is active and postable; otherwise the report names the setting for the tenant's admin to choose. It is how a tenant created here or by `onboard-tenant.sh` with `NO_STARTER_CHART=1` gets a chart. It writes as `--job-actor-role`, which needs `LedgerAccount` create: a `403 forbidden` on every account means that flag, not your grant. |
| **Platform → Users** | List every `meta.users` row with a per-status census, filter by status or by exact email address, provision a new one, and open one to suspend / reactivate / retire it. |
| **Platform → Users → one user** | **Set their password.** This is the route that did not exist before ADR-0364 and the reason onboarding needed a shell. It cannot be aimed at yourself. |
| **Platform → Design Reviews** | Approve or reject a manifest the Architect designed, with a field-level diff. This page used to 404: the routes behind it mount on `--design-review`, which the compose did not pass. It does now, via `--require-design-review`. Five of the manifest's **seventeen** sections get an itemised layer; the other twelve — `jobs` and `views` among them, and both *are* served — appear in the section census instead, which says *that* they changed and grades it, without saying what inside them changed. |
| **Platform → Incidents** | List every declared incident (filter by status or severity), declare one by hand, and open one to assign the on-call roles, change its severity, add a note, move it through the lifecycle and close it. Each status the incident can move to is shown with what the contract still needs, so a button is disabled with its reason rather than answered with a 422. A **sev1 or sev2** incident needs two things first, and both are here: an **external-communication attestation** (a status-page URL or ticket, recorded with you as the attester — the platform runs no status page, so this is your statement that customers were told, not a page it publishes), and to close, a **postmortem** drafted, reviewed by two people who did not write it, published and attached. Before ADR-0486 no route existed, so an incident could only be cancelled automatically and a sev1 or sev2 one never closed. Needs `--incident-role`, which the compose passes for `platform_admin`. Every change is recorded in the audit trail at platform scope, and a change made against a stale copy is refused with a 409 — reload and look before trying again. |
| **AI Studio** (`/setup`) | Describe a business in prose and have the Architect design a manifest for it. Activating one **merges it over this deployment's pack** — before ADR-0368 it replaced the pack outright, so a design with four entities took the other forty-seven away from that tenant. Activation now requires a platform reviewer's approval. It does **not** create typed Postgres tables on `--store pg`; the new entities live in the shared JSONB record table. |
| **Notifications** (`/notifications`) | Every in-app notice this deployment delivered to you, each marked read, unread or **Unknown**, with per-notice and mark-all-read. The sidebar badge points here and nowhere else — it used to hang off AI Studio, which renders only review decisions and digests, so a badge counting every unread notice led to a page showing a subset of them. A digest's rendered body and a decision's notes are still read in AI Studio; this page links there. |
| **/account** | Change your own password. Needs the current one, so it is the one credential act that needs no grant. |
| **/account/notifications** | Choose which notices reach you in the app, by email and by text message, return any choice to its default, and set or remove the phone number text messages go to (ADR-0569), confirmed by a texted code or a call that reads it out (ADR-0583); a push column appears once push is on in a browser. Channels this server has no sender for are named as not set up yet; your choice is kept for when they are. |

Six things it does **not** do, so you know where the edges are — the first four by design, the
last two because the surface is unbuilt:

- **Email search is exact, not partial.** `?email=` is matched whole and case-folded, because
  `meta.users.email` is UNIQUE so an equality is one index lookup where a substring search is an
  unindexed scan of the table. You can find an address you know; you cannot find one you
  half-remember. Page, or open a user by id.
- **No "which tenants is this user in" view.** Memberships are reached from the tenant, never
  from the user, because that read has no tenant to scope by and would be correct as the
  table's owner and empty as anything else. The user page says so and links back.
- **No role dropdown when granting a membership.** The valid roles come from the tenant's
  resolved manifest and no route serves the list, so the field is free text — but the grant *is*
  checked against it, and a role the manifest does not declare comes back on the response named
  beside the ones it does, in the panel and in the audit trail. It is still accepted and stored,
  and it still grants nothing at serve time: a per-tenant manifest may declare roles the boot
  pack does not, so this warns rather than refusing. The warning now offers the declared names
  for a **secondary** role too, which it withheld before ADR-0369 because re-granting one with a
  declared name bought nothing.
- **No database browser and no SQL.** A tenant's records are served by that tenant's own
  compiled gateway, under that tenant's field grants, classification and redaction. A
  platform-level reader would be a second path to the same rows with none of that applied.
- **Spreadsheet import reads CSV, JSON Lines and Excel, and there is still no bulk write route.**
  With `--record-import` (passed by the shipped compose) the console's **Import** page reads a
  comma-separated file or a JSON Lines file (one object per line, up to 1 MiB) or an `.xlsx`
  workbook (up to 4 MiB, one sheet, which you pick; formulas are read as the values the spreadsheet
  last calculated, so save it from a spreadsheet program first), up to 2,000 rows each; an old `.xls`
  or a password-protected workbook is refused (ADR-0585). It proposes which column goes
  to which field, and previews every row through the create route's own checks before anything is
  written (ADR-0497). The rows are then written by **your own** `POST` per record, from the browser,
  each with an `Idempotency-Key` derived from the file and the row — so the hazards in
  [Loading existing records](#loading-existing-records) apply to it as to any script, and closing
  the page mid-import leaves the rows already posted. There is no server-side batch endpoint.
- **One file per `file` field.** With object storage configured, a `file` field (an expense's
  receipt, say) has an upload control on the record form: choose, replace or remove a file, and
  download it from the record (ADR-0584) — see [Object storage](#object-storage) for the two
  settings the browser upload needs. A field that holds a *list* of files is still a text box.

Setting someone's password needs `--credential-admin-role` on the `api` command; the shipped
compose grants it to `platform_admin`. Without it the panel says so and names
`set-credential` as the shell path, rather than failing as though the user were missing.

Three limits of that panel are worth knowing before you use it:

- **It cannot be aimed at the person using it** (403 `self_not_permitted`), because it does not ask
  for the current password — so aiming it at yourself would replace your own credential without
  proving you hold it, which is what a stolen browser session would do. Change your own at
  `/account`. One caveat, which is honest rather than reassuring: that check compares the caller's
  principal id to the target's, and the **bootstrap api key names no person** — a
  `token:role:tenant` spec resolves to a service account on a shared placeholder id — so for that
  credential there is no "yourself" to refuse, and nothing for the check to protect either, since a
  service account has no password to take over. It bites where it matters, which is a signed-in
  person using the console.
- **A retired user is refused** (403 `user_not_active`). `deleted` has no transition back to
  `active`, so a password set then could never be used by anybody.
- **A suspended user succeeds and says so.** The password is written and the response says logging
  in is still refused until you reactivate them — setting one ahead of a reactivation is a real
  workflow, and an unqualified "credential set" for an account the login rejects outright would be
  a success message for a password that does not work.

**The API also answers on `127.0.0.1:8787`** on the VM itself, which is where the bootstrap curls in
`.env.example` go. That publish is loopback-only on purpose: it is reachable by exactly the people
who can already run `docker compose exec`, and it means creating the first user does not wait on DNS
or on Caddy holding a certificate. The same API is at `https://api.$DOMAIN` from anywhere else.

### Installing the console on a phone or computer (ADR-0552)

The console can be installed as an app, from the browser, with nothing to download from a store.
It needs the deployment to be served over HTTPS (Caddy does this) and nothing else: no flag, no
variable.

- **Android (Chrome):** open `https://$DOMAIN`, then the menu, then **Install app** (some versions
  say **Add to Home screen**).
- **iPhone and iPad (Safari):** open `https://$DOMAIN`, tap **Share**, then **Add to Home Screen**.
  Apple offers no install prompt; this is the only route.
- **Windows, macOS, Linux (Chrome or Edge):** the install icon at the end of the address bar.

It opens in its own window with the CrossEngin icon, signs in exactly as the website does, and
shows the same pages. It is not an offline app: every page still comes from the server, and the
only thing kept on the device is a small offline page and the icons, so a person who loses the
connection sees "You are offline" rather than the browser's error, and nothing they looked at is
stored on the phone. The app's name and description follow the language chosen in the console
when it is installed. Push notifications to the phone are not part of it yet.

### Loading existing records

The console's import (`--record-import`, above) and a script are the same thing to the server: one
`POST` per record. What either meets, each measured against a running server
(`--store pg`, the shipped default, unless it says otherwise):

- **A re-run of a declared `unique` value is refused — once the `document-indexes` step has run.**
  On `--store pg` the indexes are built by that one-shot owner step before the API starts (the API
  owns no table, so it cannot build them itself), and from then on a second
  `POST /v1/warehouses` with the same `code` answers **409** `unique_violation` naming the field,
  exactly as `--store pg-columns` does (ADR-0423). Read the `[unique]` boot line before loading: it
  says `N of N enforced` when every index is in place, and when one is not it lists each field as
  `withheld (<reason>)` with its remedy — `index_not_owner` means the step has not run, and
  `existing_duplicates` means rows already in the table share a value. **A withheld field still
  duplicates**: both `POST`s answer **201**, and a duplicated invoice that is then sent posts to the
  general ledger **twice** — two journal entries carrying one entry number.
- **An `Idempotency-Key` protects a re-run for 24 hours and no longer.** Within that window a
  repeated key answers the original status and body with `x-idempotent-replay: true` — except a
  body over 256 KiB, which is not retained and is answered empty with
  `x-idempotent-replay-body: not-retained`. Only a success (below 400) is recorded: a refused or
  failed request frees the key, so its retry executes. A retry sent while the first is still running
  gets **409** with `retry-after`, and on a `POST`, `PUT`, `PATCH` or `DELETE` a key must be 8–255
  letters, digits, `_`, `.`, `:` or `-` (else **422**; on a read the header is ignored).
  The record expires after 86,400 seconds and no flag changes that, so a re-run a day later
  executes every create again.
- **A caller-supplied `id` is kept, and re-sending it is a 409.** That is the only way to preserve
  references between imported records. It must be 1–200 letters, digits, `_` or `-` (else **422**
  `record_id_malformed`), and a second `POST` with an `id` that already exists answers **409**
  `id_conflict` and leaves the first record untouched. Two concurrent `POST`s of one new `id` can
  both pass that check, and the loser answers **409** `id_conflict` too, from the database's
  refusal rather than the check (ADR-0474).
- **Only the entity's declared fields may be sent.** A key the manifest does not declare is **422**
  `field_not_declared`, and a field the server writes — `tenant_id`, `created_at`, `updated_at`,
  `created_by`/`updated_by` on an auditable entity, and a booking rate, withholding total or
  `paid_at` a posting stamps — is **422** `field_server_owned`. Timestamps from the source system
  cannot be preserved in those columns; carry them in a field the entity declares.
- **A caller-supplied sequence number is kept and the allocator does not move.** Importing
  `quote_number: QUO-2026-00010` while the allocator stands at `…00009` means the next quote created
  without a number is handed `…00010` again. Where the field's unique index is in place — on
  `--store pg-columns`, and on `--store pg` once `document-indexes` has run — that create answers
  **500** with the fixed body rather than **409**, because the clashing value was the allocator's and not the
  caller's (`write_failed` in the body, the cause in `docker compose logs api`); where the index is
  withheld it is a **silent duplicate**. No route moves an allocator, so import numbered history
  first and expect the clash, or leave the number unset and let the allocator assign it.
- **The bootstrap api-key cannot write a single record.** It carries `platform_admin`, which grants
  no operation on any entity — `GET` and `POST /v1/warehouses` with it are both **403**. Load as a
  signed-in user holding an ERP role (a session lasts one hour), or add a spec naming one —
  `<token>:erp_admin:<tenant-uuid>:<user-uuid>` — to `OPERATE_API_KEY_SPECS`.

## Industry packs per company (ADR-0523)

The compose passes `--industry-packs`, so one server sells retail, grocery, construction, education and
pharma distribution (and, see below, healthcare and government) as add-ons to ERP Core, **per company**. Nothing changes
for a company until it is given a pack.

- **Assign one** on the company's page in Platform (the *Industry pack* panel, under the
  platform-admin grant), or by API:
  `curl -X PUT http://127.0.0.1:8787/v1/platform/tenants/<tenant-uuid>/industry-pack -H "x-api-key: $KEY" -H 'content-type: application/json' -d '{"pack":"erp-retail","reason":"bought the retail add-on"}'`.
  The company is then served the pack's entities and roles; its members need one of the pack's roles
  (for retail `retail_admin`, `store_manager`, `cashier` or `retail_analyst`) to use them, granted as
  any membership is. Members already signed in see it within a minute (sooner with
  `--manifest-refresh-ms`). Every change is recorded in the audit log, before it is made.
- **A pack that redefines a core entity is refused while the company holds records in it**
  (`409 industry_pack_replaces_held_records`, naming the entity and the count): retail and grocery
  redefine `SalesOrder`, construction redefines `WorkOrder` and `Project`. Healthcare, government,
  education and pharma redefine nothing. A company keeps every record it already has in a core entity.
- **Removing a pack never deletes a record.** With no records in the pack's own entities and no
  active design extending it, it is removed and the company is served ERP Core. Otherwise it
  **lapses**: those records stay readable, writes to them are refused `409 industry_pack_lapsed`, and
  assigning the pack again reactivates it.
- **Healthcare and government declare `phi`/`regulated` fields**, so they are held to the same rule
  as a deployment's own manifest (ADR-0338). On the shipped `--store pg` they are listed at boot as
  *cannot be sold here* and an assignment is refused `422 industry_pack_not_assignable`, until you
  either pass `--allow-plaintext-phi` (stored in the clear) or serve `--store pg-columns` with
  `COLUMN_ENCRYPTION_SECRET` set (encrypted, with a key derived per company).
- **On `--store pg-columns`** (`OPERATE_STORE=pg-columns`) a company given a pack is served from its
  own schema, and its existing records **move there in the same transaction as the assignment** (and
  move back when the pack is detached). That needs a per-tenant schema owner, which the `app-role`
  step provisions by default on that store (see *The database roles*). Without one an assignment
  answers `503 tenant_schema_owner_unset` naming `TENANT_SCHEMA_OWNER`, and any other privilege the
  database withholds answers `503 industry_pack_storage_not_permitted`; either way nothing changes,
  and the server log names the cause under the response's `x-request-id`
  (`[industry-pack] req_… tenant_schema_owner_unset: error sqlstate=42501 (permission denied for database crossengin)`).
  Both used to be an unclassified 500 (ADR-0547).
- **A company's own design** (the AI Architect) now extends **its pack** when it has one, and a
  design naming any other parent is refused at activation.
- **A pack's `unique` fields are enforced on `--store pg` too** (ADR-0534): the `document-indexes`
  step builds the unique indexes of every pack this deployment can sell beside the deployment's own,
  so a second pharma product with the same GTIN is **409** `unique_violation` on both stores. The
  step prints each as `<pack>:<Entity>.<field>`, and the API's boot adds a `[unique] sellable
  industry packs declare N unique field(s) …; N enforced` line. A pack index is **withheld**, and
  named, where another manifest on the deployment carries the field without the same uniqueness,
  because the index covers every company's rows of that entity; none is withheld on an `erp-core`
  deployment. An existing deployment gets them on its next `up`, when the step runs again.
- **Pharma distribution** (`erp-pharma`, ADR-0533) adds batches, product registrations, customer
  licences, recalls, returns and cold-chain excursions beside core's items and shipments. Its roles
  are `qualified_person` (releases and rejects batches, approves controlled-drug sales) and
  `regulatory_affairs` (registrations, licences, price exceptions). Once a company holds it, a goods
  receipt cannot be posted until its batches are recorded (`ReceiptLot`), a shipment cannot ship
  until each line names a released batch (`ShipmentLot`, first-expiry-first-out refused otherwise),
  and a sale to a customer with no valid licence is refused. The console's *Pharma distribution* page
  holds the expiry dashboard, the QA queue and the recalls. Saudi RSD, UAE Tatmeen and Egypt EDA
  reporting are declared and **declined by name**: no client exists here. It declares no
  `phi`/`regulated` field, so it can be sold on `--store pg`.
- **Billing can switch it too** (ADR-0527), under `--module-billing`: a company's
  `erp_industry_pack` subscription line names its pack, and the pack follows the line — see *The
  industry pack line* under *Billing by module*. A pack an operator assigned here is the
  operator's: billing never removes it, and adopts it only when the line names that same pack.

## Agents (ADR-0501)

An agent is an automated worker with an identity of its own: its own token, its own roles, and every
write it makes recorded under its name. The compose passes `--agent-admin-role erp_admin`, so a
workspace administrator creates one at **Settings → Agents**:

1. Name it, choose its roles. You can only give it roles you hold yourself.
2. Tick the record types it may **create or update without a person's approval**. Leave a box
   unticked and that write is refused with `agent_approval_required`.
3. Copy the token (`cea_…`). It is shown once. The worker sends it as the `x-api-key` header.

What an agent may do is decided by the server for every request, not by the agent:

| The agent asks to | Answer |
|---|---|
| list or read records its roles allow | allowed |
| create or update a record type you ticked | allowed, attributed to the agent |
| create or update anything else | 403 `agent_approval_required` |
| delete a record, or approve, post, send, pay (any state change) | 403 `agent_approval_required`, always |
| anything outside records: settings, users, agents, passwords, reports, design review, the AI features | 403 `agent_person_only` |

An agent can call `GET /v1/agent/self` to see this table for itself, and `GET /v1/meta/openapi` to
see what it can call. Suspend, revoke or rotate a token from the same page: this server stops
accepting the token at once, and other replicas within 30 seconds. A revoked agent stays listed,
because its id is what the audit trail names.

To see what an agent did: its records carry its id in `created_by`, and each audit row's reason
starts `agent:<id>`.

### Agent requests and agent runs (ADR-0502)

A refused `agent_approval_required` answer names where to file instead: `POST /v1/agent/proposals`
with `{"operationId", "params", "body", "rationale"}`. The request waits at **Agent requests** in the
console. A person sees it only if their own roles allow that action, with any field their role may
not read shown as withheld. **Approve runs the request as that person**, through every check their own
request would meet, and the record and the audit row name the person; if a check refuses it, the
request is marked `failed` with the refusal. Requests expire after a week
(`--agent-proposal-ttl-hours`), an agent may have 50 waiting at once, and a request from an agent
that has since been suspended or revoked can be rejected but not approved.

An agent can also run on this server. At **Settings → Agents → Task and runs**, write what it should
do, how often (every 15 minutes at the least, or empty for "only when I press Run now"), how many
steps one run may take (at most 40) and its monthly AI budget. A run uses the AI model configured
for the deployment; each step is one model call, recorded as `ai.agent_step`, and reads or writes only
what the agent's own token could. A write it may not make alone becomes an agent request. A run stops
at its step limit, before a step that could pass the monthly budget, after three answers in a row the
server cannot read, or at the next step after the agent is suspended. At most one run per agent at a
time and 96 a day. The compose passes `--agent-runs`, so scheduled runs start; without it only Run now
does. With a hosted model, field values classified as personal or sensitive are withheld from the
model; a self-hosted one sees what the agent's roles allow.

## Daily exchange rates (ADR-0503)

The compose passes `--fx-rates-source ecb`. Every day at 04:00 UTC the `erp-core-fx-rate-refresh`
job reads the European Central Bank's reference rates (one public HTTPS document, no key) and records,
for each workspace, a `spot` rate from each active currency into the workspace's functional currency,
dated the ECB's own date. A foreign-currency invoice or bill then posts at the day's rate instead of
being refused `exchange_rate_unresolved`.

What a workspace needs:

- **A functional currency.** Set `defaults.currency` in Settings. With several currencies and none
  set, the run fails `functional_currency_unset` and the administrators get a notice.
- **A `Currency` record for each currency it uses**, active.

What the run will not do:

- Replace a rate someone already entered for that pair and date. Enter your own rate first and it
  wins.
- Derive a rate the ECB does not publish, unless you add the sources below. AED, SAR, QAR, KWD,
  BHD, OMR, JOD and EGP are among the currencies it does not quote; the run lists them in its output.
  If the functional currency itself is unquoted, the run fails `functional_currency_unquoted`.
- Fill in earlier dates. It records the latest published day only; `operate-server fx-backfill`
  (below) fills them.

To read the document through a proxy or a mirror, add `--fx-rates-url <https url>`. To turn the
feed off, remove `--fx-rates-source ecb`; the job is then declined by name at boot and never enqueued.

### Gulf and Middle East currencies (ADR-0529)

Two additions, both off by default, cover the currencies the ECB does not quote:

- **A second market source.** Add `--fx-rates-source openexchangerates` beside `ecb` (the flag is
  repeatable) and set `OPENEXCHANGERATES_APP_ID` in `.env` to your Open Exchange Rates app id. It is
  read from the environment only and sent in a request header, never in a URL; the server refuses to
  start with the flag and without the variable. This is what quotes KWD and EGP, which cannot be
  pegged. Your Open Exchange Rates plan's terms govern your use; check that it covers it.
  `--fx-rates-openexchangerates-url <https url>` points it at a mirror.
- **US-dollar pegs.** `--fx-usd-pegs builtin` adopts AED 3.6725, SAR 3.75, QAR 3.64, BHD 0.376,
  OMR 0.3845 and JOD 0.709 per dollar. **These figures were not confirmed against the issuing
  central banks when this was written (ADR-0529); confirm each before relying on it.** To change or
  add one, pass `--fx-usd-peg CODE=rate` (repeatable, one per currency), which also replaces a
  built-in figure if a peg is ever moved. `USD`, `KWD` and `EGP` are refused. Pegs need a market
  source to turn into rates.

Every rate the job writes says where it came from: `source` is `ecb`, `provider` or `peg`, and
`basis` lists the quotes and the peg it was computed from. **A rate you enter yourself always wins**;
then a market source's (the ECB's before Open Exchange Rates'); a peg's only where no market source
quotes the pair. A posting on a date with several rates takes them in that order. If any configured
source cannot be read, the whole run fails `rates_unavailable` and writes nothing. When a market
source also quotes a pegged currency, the run's output lists any peg more than 1% away as `pegDrift`.

On `--store pg-columns`, an upgraded deployment needs the new `basis` column added as the database
owner, which the compose's `column-schema` step does on the next `docker compose up` (ADR-0547);
the boot refuses, naming the column, only if that step did not run — for instance on a deployment
that still sets the store by editing `--store` in the command (see the ADR-0466 notes below).
`--store pg` needs nothing.

### Rates for past dates (ADR-0537)

The daily job records the latest day only, so a document dated before the feed was turned on is
refused `exchange_rate_unresolved`. `operate-server fx-backfill` records the ECB's rates for a range
of past dates, exactly as the daily job would have recorded them on each day:

```sh
docker compose exec api node apps/operate-server/dist/bin/operate-server.js fx-backfill \
  --pack erp-core --store pg --all-tenants --from 2026-01-01 --to 2026-06-30 --plan
```

Drop `--plan` to write. It runs as the serving role, through the same create handler and with an
audit row per rate (`maintenance:fx_rate_backfill`); a rate already present for a pair and date,
including one you typed in, is left alone, so it can be re-run. It reads the ECB's history document
first (the ninety-day one for recent ranges, the full history back to 1999 otherwise) and refuses the
whole document on one line it cannot read. Pegs are off unless you pass `--fx-usd-pegs builtin` or
`--fx-usd-peg CODE=rate`, and a peg is applied to every date as declared today, so pass one only for
a range over which it held. Open Exchange Rates' history is not read. On `--store pg-columns` a
company holding an industry pack is refused by name.

## Team chat (ADR-0566)

`--team-chat` (on in the compose) gives each company channels, direct messages, threads, @mentions
and a discussion panel on every record page, under **Chat** in the sidebar. It needs a Postgres
store and is refused under `--store memory`; there is no other setting.

- **Who can chat.** Only a signed-in person. A bare api-key, a service account and an agent are
  refused `chat_person_required`; chat is never something an agent does.
- **Who sees what.** A public channel is visible to everyone in the company; a private channel and a
  direct conversation only to their members (to anyone else the conversation answers 404, the same
  as one that does not exist). A record's discussion is visible to exactly the people who can read
  the record, asked again on every request through the record's own read permission, so losing
  access to the record loses its discussion.
- **Mentions.** An @mention sends the person one in-app notice per message, delivered by the
  notification drain (`--notification-drain-ms`, on in the compose) and shown in their inbox if
  they are granted `--read-state-role`. Mentioning someone who cannot read the conversation (not a
  member of a private one, or unable to read the record) is refused, and the message is not posted.
- **Delivery is polling.** The console asks for what changed every 4 seconds while a conversation
  is open and refreshes unread counts every 30 seconds; nothing holds a connection open, so it
  works behind any proxy.
- **Deleting a message** keeps a "deleted" placeholder in place of the text. Messages are the
  company's own data and are erased with the company.

Search reads the person's own conversations by substring and has no index; on a company with very
large channels it is a scan of those channels.

## The report builder (ADR-0578)

`--report-builder` (on in the compose) lets anyone signed in build a tabular report over one kind of
record — columns (one step through a reference, such as an invoice's customer name), the record
list's own filters, up to two groups (a date by day, month or year) and totals (count, sum, average,
lowest, highest) — preview it, save it, share it and export it as CSV, under **Reports → Report
builder**. It needs a Postgres store and is refused under `--store memory`; saved reports are kept in
`meta.saved_reports`, so an upgraded database needs `crossengin apply` once.

- **Every run reads as its viewer.** A report shared with a colleague is answered from what the
  colleague may see, through the same list the console uses: their entity grant, their row filtering
  and their field redaction. A field they may not read is left out and **named** ("Not shown to
  you"); a report cannot filter, group or sort by one, and says so. Sharing widens nothing.
- **Money is totalled per currency** and never converted, so a sum over invoices in three currencies
  is three figures.
- **A report says how far it looked.** It reads at most 20,000 records and says when it stopped, and
  it shows at most 5,000 rows (the totals still cover every record it read).
- **Sharing** is "only me", "everyone who can see these records" or named roles; only the owner edits
  or deletes a report, and an edit is refused when someone changed the report after you opened it.
- **Export** is CSV with headings in the reader's language; a cell a spreadsheet would run as a
  formula is made inert, and a column withheld from the reader is not in the file.

## Recruiting and the careers page (ADR-0564)

ERP Core includes an applicant tracking system: job openings with screening rules, applications
that move through new → screening → shortlisted → interview → offer → hired (or rejected, or the
talent pool), interviews, and a hire that creates the employee. It is under **Recruiting** in the
console for `erp_admin`, `hr_manager` and the new `recruiter` role.

The compose passes `--careers`, which serves each company's public careers page at
`https://<DOMAIN>/careers/<company-slug>`. Nothing is published by the flag: a company's page is
dark until an administrator ticks **Publish the careers page** on the Recruiting page's *Careers
page* tab, and an unknown or unpublished company answers the same 404. From then on every **open**
job is listed and takes applications:

- An application is answered `202` whatever happened to it (new applicant, returning applicant,
  honeypot), is rate-limited before authentication like the access-request form (60 a minute per
  process), and is capped at 64 KiB of text plus one CV file of up to 2 MiB.
- It is screened at once against the opening's rules: knockout answers, years of experience, the
  right to work, accepted locations and required skills. A fit applicant is shortlisted, a doubtful
  one waits in screening for a person, and one who is not a fit is moved to the talent-pool stage.
  The *person* joins the searchable talent pool **only if they agreed** to be kept; without that
  consent the application stays at that stage and they appear in no search. Nothing is rejected by
  the machine, and a recruiter can override the decision with a reason.
- A returning applicant (same email) is recognised and their stored details are never rewritten by a
  public form.
- CV files are taken only when `--file-routes` configures object storage (they are stored on the
  application, ADR-0487). Without it the form asks applicants to paste their CV as text and says so.
- Talent-pool consent lasts `recruiting.talentPoolMonths` (default 12, 1 to 36, set on the same tab).
  The job `erp-core-talent-pool-expiry` anonymises every pooled applicant whose consent has ended:
  name, contact details, CV and answers are blanked, and the applications are kept so the pipeline
  counts stay true. It runs only with the scheduler and the worker (`--schedule-ms`,
  `--workflow-workers`), which the compose passes.

Without `--careers` the console's **Copy apply link** says this server does not serve careers pages.

## Importing bank statements (ADR-0504)

There is no live bank feed. Instead, a person exports a statement from their bank and imports it on
the console's **Bank statements** page (`/bank`), or through `POST /v1/bank-statements/import`. The
page needs no flag; it appears when the pack declares bank accounts, which `erp-core` and every pack
extending it do.

1. Add a **Bank account** (Finance → Bank Accounts) with the currency it is held in, and optionally
   its IBAN or account number. A statement that names a different account is refused.
2. Export the statement as **CAMT.053** (ISO 20022 XML), **MT940**, or **CSV**. A CSV needs a header
   row with a date column in `YYYY-MM-DD`, and either an amount column (money out negative) or credit
   and debit columns. Dates written day-first or month-first are refused rather than guessed.
3. **Preview**, then **Import**. Importing the same statement again adds nothing. Only booked entries
   are imported, and one unreadable line refuses the whole file, naming the line.
4. For each line under **To match**, **Find match** lists the open invoices (money in) or bills
   (money out) that owe exactly that amount in that currency. **Record payment** creates, submits and
   completes the payment as you, which settles the document and posts the settlement.
5. When no single document owes the line, **Find match** also offers suggestions (ADR-0505): a
   **split** across several documents of one customer or supplier that add up to the line, a match
   **net of a bank fee** (the line is up to 3% short of a receipt, or over a payment out), or a
   **part payment** of documents the line's reference names. **Record** applies one as you;
   **Edit** loads it into **Split by hand**, where you choose any open documents, an amount each,
   and the fee. A line can be recorded in part and finished later; it shows what is left.
6. A payment someone already entered by hand is listed under **Already recorded by hand** (ADR-0507):
   draft, pending or completed payments naming no line, in the line's direction and currency, worth
   no more than what is left of it. **Link** records that the payment is this line, instead of
   recording the money a second time. Linking a completed payment moves its cash from the default
   cash account to the bank account's ledger account when it has one (a `-BANK` journal entry), and a
   refund later takes it back out of that account. A completed payment's line cannot be changed or
   cleared once set (`payment_locked`); a failed or refunded payment cannot be linked.
7. A payment the bank booked as **several lines** (two transfers for one invoice, one transfer split
   by the bank) is linked to each line in turn (ADR-0508): each line records a share of it, by
   default as much as both have left, and the offer says how much of the payment is still not on a
   line. A completed payment's shares cannot be changed or removed afterwards; refund it if it was
   spread wrongly.
8. When the other lines that make up such a payment are already imported, opening one of them lists
   the payment under **One payment over several lines** with every line it covers (ADR-0509): lines
   booked within 14 days of each other, in the same currency and direction, that add up to what is
   not yet on a line to the cent. **Spread over N lines** records all of them in one step, checked
   before anything is written.
9. The reverse: when a customer paid two invoices with one transfer and a payment was recorded for
   each by hand, opening the line lists them under **Several payments making up this line**
   (ADR-0510): two to four payments, dated within 14 days of the line, in its currency and
   direction, whose cash not yet on a line adds up to what is left of it to the cent. One
   customer's or supplier's payments are offered before a mix of several. **Record all N** records
   every payment on the line in one step, checked before anything is written.

Who can do it: `erp_admin`, `ap_clerk` and `erp_accountant` import and match; finance readers see the
lines. An agent cannot use these routes. It can read lines and file a payment request naming a line,
which a person approves.

The payments naming a line must be in its currency and direction (`bank_line_mismatch`), and their
cash between them may not exceed the line (`bank_line_overallocated`). A payment's cash is its amount
less its `fee_amount` on money in, and plus it on money out: the amount settles the document, the fee
is posted to the **bank charges** account (`finance.bankChargesAccountCode`; unset, the operating
expense account) and the net to cash. A line's amount, dates and currency cannot be edited after
import (`bank_line_fixed`).

**Each bank account can keep its own cash** (ADR-0506). Set a bank account's **Ledger account** to an
active, postable asset account (for example a new 1010 "Operating EUR"), and every payment recorded
from one of its statement lines posts its cash there instead of the default cash account (1000).
Leave it empty and nothing changes. Choosing a non-asset, archived or non-postable account is refused
(`bank_account_ledger_unusable`); if the account is archived later, matching a line leaves the payment
pending with that refusal until the account is fixed. Payments matched before you set it are not
moved: move their balance with a journal entry. A payment entered by hand and linked to a line later
is moved for you when it is linked.

The starter chart now includes **6100 Bank charges**. An existing workspace gets it, and the setting
pointed at it, by running the starter chart again (Platform → tenant → **Starter chart**), which adds
only what is missing; or set `bankChargesAccountCode` under Settings → Finance.

### Comparing a bank account's ledger with its statement (ADR-0594)

A CAMT.053 or MT940 statement states the balance the account opened and closed at, and the import
now records it as a **Bank statement balance** beside the lines: one per statement, named by the
statement's own id (CAMT `Stmt/Id`, MT940 `:20:` plus `:28C:`), so importing the file again records
nothing new. CAMT's booked opening (`OPBD`, else `PRCD`) and booked closing (`CLBD`) are read and other
balance codes are not; MT940's `:60F:`/`:60M:` and `:62F:`/`:62M:`. A balance that cannot be read
refuses the whole file, as an unreadable line does. A statement whose own lines do not carry its
opening balance to its closing one is still recorded and the import says so. A CSV export states no
balance and records none.

The **Ledger balance against the statement** panel on `/bank` (or
`GET /v1/bank-statements/ledger-reconciliation?bankAccountId=<id>&asOf=YYYY-MM-DD`) takes the latest
recorded closing balance on or before the date and compares it with the balance of the bank account's
**own ledger account** up to the statement's closing date, counting posted (and reversed) journal
entries only. Where they differ it lists what explains the difference:

- statement lines no payment records yet, or whose payment is not completed;
- postings to the ledger account that no statement line records (a payment entered by hand and never
  linked, or a manual journal entry);
- payments the statement records that were posted after its closing date, and the reverse;
- lines in another currency, which are listed and not counted.

What none of these explains is shown as unexplained; it is usually the balance the account held
before the first imported statement, which the ledger never had: post it with an opening journal
entry. The figures are in the bank account's currency at that currency's minor unit; a bank account in
a currency other than the workspace's functional currency is compared in its own currency. A bank
account with no ledger account of its own has nothing to compare (its cash is posted with every other
bank's), and the panel says so. It is read-only and read as you: a person who cannot read the journal
is refused, as they would be reading it by hand.

Since ADR-0599:

- **Choosing the statement.** `GET /v1/bank-statements/statements?bankAccountId=<id>` lists every
  recorded statement of the account, newest first, with its opening and closing balances and how it
  follows the one before it. The panel's statement picker uses it, and
  `…/ledger-reconciliation?bankAccountId=<id>&statementId=<id>` compares against that statement
  (`404 bank_statement_unknown` for one this account did not record; naming both `statementId` and
  `asOf` is a `400`). Without either, the latest statement on or before today is used, as before.
- **Breaks between statements.** A bank that states only the previous closing (`PRCD`) as each
  statement's opening is read the same as one that sends `OPBD`. When a statement's opening is not the
  previous statement's closing, the reconciliation names a **balance break** with the difference; when
  the balances agree but the dates leave whole days uncovered, it names a **date gap**, and only when a
  posting with no statement line is dated in those days (a weekend with nothing posted is not a gap).
  These are listed under their own heading and are not added into what is explained, because the
  postings a gap holds are already counted under the ledger postings without a line.
- **Where the unmatched ledger postings came from.** The ledger postings no line records are grouped:
  payments recorded by **another bank account on the same ledger account** (named), payments recording
  no statement line, hand journal entries, and each other posting source. If another account sharing
  the ledger account has too many lines to read, its payments are grouped as not checked against it
  and the account is named under `otherAccountsUnread`.
- The journal entries are read in batches of 100 with `id[in]` rather than one by one.

### Valuing stock that predates inventory posting (ADR-0594)

Stock typed into **Stock levels** before receipts and shipments posted their value (ADR-0431) has no
value in the ledger, so the inventory account is short of what is on hand. Each item and warehouse can
be given an **opening value** once: Dr inventory, Cr **opening balance equity**, at the item's standard
cost, for the quantity on hand less what the movements since already posted.

1. Make sure the setting `openingBalanceEquityAccountCode` names an equity account. The starter chart
   now includes **3900 Opening balance equity** and points the setting at it; an existing workspace
   gets it by running the starter chart again (Platform → tenant → **Starter chart**), which adds only
   what is missing, or by setting the code under Settings → Finance. `inventoryAccountCode` must be set
   too.
2. Give each stocked item a **standard cost**.
3. See what would be posted: `GET /v1/inventory/opening-balances/plan` lists every stock level with its
   opening quantity, value and status (`ready`, `posted`, `no_standard_cost`, `nothing_to_value`,
   `not_stocked`, `revalued`) and the total that would be posted per currency.
4. Post it: `POST /v1/inventory/opening-balances/post` with `{}` posts every `ready` pair, or with
   `{"pairs":[{"itemId":"…","warehouseId":"…"}]}` the ones named. Each is its own write, as you, through
   the same checks as any record: one `InventoryOpeningBalance` and one posted journal entry
   (`INV-OPEN-…`) per item and warehouse, each with an audit row naming you.
5. An item whose standard cost was changed after inventory posting began is `revalued`: the revaluation
   already valued at the new cost the stock that was there, so posting at today's cost would count it
   twice. Name the standard cost the item carried **before its first revaluation** —
   `{"pairs":[{"itemId":"…","warehouseId":"…","preRevaluationStandardCost":"10.0000"}]}` (at most four
   decimal places; ADR-0599) — and the opening value is posted at it. It is stored on the opening
   balance as `pre_revaluation_standard_cost`, recorded in its audit row (the figure withheld, as every
   commercially sensitive value is) and said in the entry's memo. The plan shows no value for a
   `revalued` pair, because the cost is yours to name; nothing checks the figure against history.

```bash
curl -s -H "x-api-key: <token>" https://api.example.com/v1/inventory/opening-balances/plan
curl -s -X POST -H "x-api-key: <token>" -H 'content-type: application/json' -d '{}' \
  https://api.example.com/v1/inventory/opening-balances/post
```

Only `erp_admin` may post (it is an admin route, not a job, so a person answers for the figure);
`controller` and `inventory_manager` may read the plan and the posted values. It is posted once: a
second attempt, or two at the same moment, is refused `409 inventory_opening_balance_exists` and posts
nothing more, and a posted value cannot be edited or deleted (`409 inventory_opening_balance_fixed`;
correct it with a journal entry). It is also refused by name when there is nothing to value
(`inventory_opening_nothing_to_value`), when the item is not a stocked item, has no standard cost or
was already revalued at a new standard cost and no pre-revaluation cost was named
(`inventory_opening_item_not_stocked`, `inventory_opening_standard_cost_unset`,
`inventory_opening_item_revalued`), when a pre-revaluation cost is named for an item never revalued or
is not a cost (`inventory_opening_cost_basis_not_applicable`, `inventory_opening_cost_basis_invalid`),
when either account
setting is unset or names no usable account (`inventory_opening_account_unset`,
`inventory_opening_account_unresolved`), and when today's period is closed (`period_locked`). A `207`
answer lists each pair refused beside those posted.

**Upgrading on `--store pg-columns`:** the two new tables and the new `Payment` columns
(`bank_statement_line_id`, and `fee_amount` from ADR-0505) are created by the `column-schema` step,
which `docker compose up` runs as the owner, before the API, whenever `OPERATE_STORE=pg-columns`
(ADR-0547) — nothing to run by hand. A deployment that still sets the store by editing `--store` in
the command runs it by hand as shown in the ADR-0466 notes below; until then the boot refuses, naming
what is missing. `--store pg` needs nothing: the
`document-indexes` step builds the unique index on statement lines on the next `up`. ADR-0508's
`PaymentBankLine` table is a third new table and is created the same way, by the same
`column-schema` run; on `--store pg` its one-share-per-line-per-payment index is built by
`document-indexes`.

**Upgrading a deployment that ran ADR-0504:** that increment declared `Payment.bank_statement_line_id`
unique, and a line may now be recorded by several payments, so its unique index must go: until it
does, the second payment of a split fails as a `500 write_failed` (the first one stands, and the line
shows what is left). Nothing drops an index for you. On `--store pg`
the `document-indexes` step names it as stale and prints the statement; it is, as the owner,
`DROP INDEX "meta"."operate_entity_records_rt_uq_fdfea9c8c451971b";` (the schema is `--schema`'s,
`meta` by default). On `--store pg-columns`, `DROP INDEX IF EXISTS "public"."payment_bank_statement_line_id_uniq";`.

## E-invoicing (Saudi Arabia and the UAE, ADR-0530, ADR-0531)

Off by default. With `--einvoicing` on the api command and `EINVOICE_SECRET` set, an invoice of a
workspace that has an **active e-invoicing unit** is sent only once its e-invoice allows it:

- **Saudi Arabia (ZATCA "FATOORA" Phase 2).** A buyer with a VAT number gets a *standard* tax invoice,
  which ZATCA must **clear** before the invoice is sent; the GL posts at that moment, as it always
  does at send. A buyer without one gets a *simplified* invoice, which is signed, sent and then
  **reported** to ZATCA (within 24 hours). Every document of a unit is one chain: a counter (ICV) and
  the previous document's hash, kept even across rejections.
- **UAE (PINT AE through an Accredited Service Provider).** The invoice is sent and its PINT AE XML
  is handed to your ASP, which delivers it over Peppol and reports it to the FTA.

On the invoice's page, **E-invoice → Issue e-invoice** does this (or `POST
/v1/einvoicing/invoices/{id}/issue`). It shows the result, ZATCA's or the ASP's messages when one is
rejected, the QR code a Saudi invoice must carry, and the submitted and cleared XML to download. A
rejected e-invoice is a visible state with the authority's messages, and the workspace's
administrators get a notice. A cleared or reported invoice cannot be voided or edited: correct it
with a credit note (Document type *Credit note*, *Credit note of* the original, the reason in
*Notes*), which is e-invoiced the same way. A further charge on an issued invoice is a debit note in
Saudi Arabia and Egypt (*Debit note of* the original); the UAE format has no debit note, so there it
is an ordinary invoice naming the original in *Preceding Invoice Id*, which its e-invoice states as
the preceding invoice reference (ADR-0556). A document ZATCA or the ASP could not be reached for is
kept pending and retried every 15 minutes by the `erp-core-einvoice-submission` job (on with
`--workflow-workers --schedule-ms … --schedule-all-tenants`, as in the shipped compose).

Before the first invoice, fill **Settings → E-invoicing** (`einvoicing` in `PUT /v1/admin/settings`,
which needs `If-Match` — see the ADR-0553 upgrade note):
the legal name (`company.legalName`), VAT number, and the address ZATCA or the FTA requires — for
Saudi Arabia the CRN (or other registration), street, 4-digit building number, district, city and
5-digit postal code; for the UAE the trade licence and its issuing authority, emirate and IBAN.
Customers need a VAT number and address on the account for a standard invoice, tax codes need a VAT
category (`S`, `Z`, `E`, `O`, and `AE` for UAE reverse charge) with an exemption code where the rate
is zero, and UAE goods lines need an HS code (`classification_code`).

The secret and the keys:

- `EINVOICE_SECRET` (32+ random bytes, environment only) seals each unit's private key, CSIDs and ASP
  token at rest under a key derived per tenant. Losing or changing it makes every sealed key
  unopenable, so each unit must be onboarded again with a new CSID. Back it up with the database
  backup's key material, not beside the dump.
- Nothing secret is ever on a command line: the one-time password comes from `ZATCA_OTP`, the ASP's
  token from `EINVOICE_ASP_TOKEN`.

### Going live in Saudi Arabia

1. Set `EINVOICE_SECRET` in `deploy/.env`, add `--einvoicing` to the api command, `docker compose up -d`.
   The boot line `[einvoicing] on: …` confirms it.
2. Fill the workspace's e-invoicing settings (above). The VAT number is the 15-digit number starting
   and ending with 3.
3. **Try it against ZATCA's developer portal (sandbox) first.** Its base URL is published on ZATCA's
   developer portal (it was `https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal`; check it
   there). The sandbox accepts its documented test OTP.
4. **Simulation, then production, need a real OTP:** sign in to the FATOORA portal
   (`https://fatoora.zatca.gov.sa`) with the taxpayer's ERAD credentials, choose *Onboard new
   solution unit/device*, and generate one OTP for this unit. It is valid for **one hour**.
5. From a shell on the host, within that hour:
   ```
   docker compose exec -e ZATCA_OTP=<the six digits> api node apps/operate-server/dist/bin/operate-server.js \
     einvoice onboard-zatca --tenant <tenant id> --unit egs-1 --environment simulation \
     --endpoint <the simulation base URL from the portal> --common-name EGS-1 \
     --serial "1-CrossEngin|2-ERP|3-<your serial>" --branch "<branch name or 10-digit group TIN>" \
     --invoice-types 1100 --location "<national short address>" --industry "<business category>"
   ```
   It generates the key, sends the CSR, passes ZATCA's six compliance checks (standard and
   simplified invoice, credit note and debit note) and obtains the production CSID. `--invoice-types
   1100` is both standard and simplified; `1000` standard only, `0100` simplified only. If a step
   fails it says which; run it again (with a fresh OTP if the compliance CSID step is the one that
   failed) and it resumes.
6. `… einvoice status --tenant <tenant id>` shows the unit and its chain head. Issue one invoice,
   check it in the FATOORA portal, then repeat steps 4–5 with `--environment production` and the
   production base URL for the unit that will issue real invoices. A unit's environment is fixed; a
   production unit is a separate onboarding.
7. A production CSID expires. Renew it in place before it does, with a fresh OTP in `ZATCA_OTP`:
   `… einvoice renew-zatca --tenant <tenant id>` (ADR-0539). The invoice counter and hash chain carry
   on. `einvoice status --warn-days 30` exits 1 when a certificate is close to expiry. The renewal
   call has not yet been tried against ZATCA itself.

### Going live in the UAE

1. **Choose an Accredited Service Provider** from the Ministry of Finance's published list. The
   Ministry's own guidance asks you to weigh: how long they have provided e-invoicing and Peppol
   services, whether the platform is their own, how they integrate (this ERP sends one PINT AE XML
   document per invoice over HTTPS), retention of your e-invoices, security certifications, support
   SLAs, and price — every ASP must include 100 free exchanges a year.
2. Dates (Ministerial Decision 244 of 2025 as amended by 66 of 2026): a business with revenue of AED
   50 million or more appoints an ASP by 30 October 2026 and goes live on 1 January 2027; a smaller
   business appoints by 31 March 2027 and goes live on 1 July 2027.
3. **The ASP's API is not standardised**, so this release speaks a reference protocol: `POST
   {endpoint}/documents` with the XML, `Authorization: Bearer <token>`, `Idempotency-Key: <document
   UUID>` and `X-Document-Number`, answering 2xx when accepted and 4xx with `{"messages": [...]}`
   when rejected. Ask your ASP whether they support it; if not, their API needs an adapter (one class
   implementing `AspTransport` in `apps/operate-server/src/einvoice-clients.ts`).
4. Register the unit:
   ```
   docker compose exec -e EINVOICE_ASP_TOKEN=<the ASP's API token> api node apps/operate-server/dist/bin/operate-server.js \
     einvoice register-asp --tenant <tenant id> --unit asp-1 --environment production --endpoint <the ASP's base URL>
   ```
5. Fill the workspace's settings (trade licence, emirate, IBAN), give customers a TRN and emirate,
   and give goods lines an HS code. Only invoices in AED are e-invoiced, and a buyer without a TRN is
   refused (B2C is not built).

`einvoice submit-pending --tenant <id>` retries pending documents now, as the job would.

## UK payroll: the Bacs reference tables (ADR-0635)

A UK payroll run's Bacs file checks every sort code and account number against Vocalink's modulus
table, and picks its processing day from the England and Wales bank holidays. Both tables ship with
the build, and the API's boot lines say which are in use:

```
[payroll] UK modulus table: Vocalink 9.20 (published 2026-11-04), shipped with this build — …
[payroll] England and Wales bank holidays known for 2025 to 2029 (GOV.UK, fetched 2026-12-26); …
```

**A newer modulus table, without a release.** Vocalink revises the table several times a year, and a
stale one can refuse a valid account at a sort code whose rule changed. Download `valacdos.txt` and
`scsubtab.txt` from Vocalink's modulus checking page, put them in a directory on the host under those
names, and mount it read-only into the `api` service with an override file beside
`docker-compose.yml` (the files are not secrets, so a mount is the right route):

```yaml
# docker-compose.override.yml
services:
  api:
    volumes:
      - ./modulus:/etc/crossengin/modulus:ro
    environment:
      GB_MODULUS_TABLE_DIR: /etc/crossengin/modulus
      GB_MODULUS_TABLE_VERSION: "9.30"   # the version Vocalink published these files as
```

Both variables are needed (the files do not say their version), the directory must be an absolute
path, and the boot line then reads `Vocalink 9.30 as declared, supplied from /etc/crossengin/modulus`
with the SHA-256 of each file. The API **refuses to start** rather than use a partial table: a missing
file, a file that is not plain ASCII text (for example one saved with a byte order mark), one
unreadable line (the message names it), rows out of Vocalink's order, a weight table with fewer than
half the shipped rows, or an empty substitution table. It warns, and starts, when the version you
declared is not newer than the shipped one or the table has fewer rows than the shipped one. To go
back to the shipped table, remove both variables.

**The bank holiday table** runs to the end of 2029, because GOV.UK's list did not yet go further
when it was taken. From one year before its last day the boot line is a warning saying how many days
are left; after it, a Bacs file for a later pay date is refused `payroll_bank_holidays_unknown`.
Once GOV.UK publishes the next year, supply its list without waiting for a release (ADR-0645):
save `https://www.gov.uk/bank-holidays.json` unchanged, mount it read-only and name it in
`GB_BANK_HOLIDAYS_FILE`:

```yaml
# docker-compose.override.yml
services:
  api:
    volumes:
      - ./bank-holidays.json:/etc/crossengin/bank-holidays.json:ro
    environment:
      GB_BANK_HOLIDAYS_FILE: /etc/crossengin/bank-holidays.json
```

The boot line then names the file, its SHA-256 and the years it added. The file is read whole or
the API **refuses to start**: it must be GOV.UK's JSON (the `england-and-wales` division), its dates
for 2025 to 2029 must be exactly the ones this build holds (a changed past year is a release's to
take), each later year must look complete (at least eight holidays, one in January, two in December, and
Good Friday and Easter Monday on the dates Easter gives) and the years must follow on from 2029 with no gap; no holiday may fall on a weekend. A file
that adds no year (today's download) starts the API with a warning saying so. Do not write the dates
by hand: one-off holidays are proclaimed, and GOV.UK's list is the only source this accepts.

## Webhooks, Slack and Microsoft Teams (ADR-0567)

Off by default. With `--integrations` on the api command and `WEBHOOK_SECRET` set, a tenant
administrator (any `--admin-role`) opens **Settings → Integrations** and connects the workspace to:

- **a webhook** — any public `https` address. Each request is a JSON `POST` signed with the sdk's
  header, `CrossEngin-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, beside
  `CrossEngin-Event` and `CrossEngin-Delivery` (the delivery id, also the body's `id`, so a receiver
  can drop a repeat). The signing secret is shown **once**, when the connection is saved or the secret
  rotated. After a rotation the old secret keeps signing a second header,
  `CrossEngin-Signature-Previous`, for 24 hours, so the receiver can be updated without missing a
  delivery.
- **a Slack channel** — paste the channel's incoming-webhook address (`https://hooks.slack.com/services/…`).
- **a Microsoft Teams channel** — create a Workflows flow "when a Teams webhook request is received,
  post to a channel" and paste its address (`*.logic.azure.com` or `*.powerplatform.com`; a legacy
  `*.webhook.office.com` connector address works too). The message is an Adaptive Card.

Slack and Teams addresses are credentials (anyone holding one can post into the channel), so they are
sealed at rest like the signing secrets and never shown again; the page shows only the host.

**What is sent.** An endpoint subscribes to events from two lists. *Records*: every
`<entity>.<verb>` this deployment's manifest produces — `invoice.created`, `invoice.sent`,
`payment.completed`, `salesorder.placed` and so on, one per transition target. *Platform*:
`user.invited`, `user.activated` and `user.deactivated`, from a membership being granted, turned on
or revoked; `tenant.suspended` and `tenant.updated` when the platform console suspends, archives or
reactivates the workspace (with `--platform-admin`); `manifest.proposed` and `manifest.applied` when a
design is stored or made live (with the design store); and `billing.subscription_changed`,
`billing.invoice_issued`, `billing.invoice_paid` and `billing.invoice_failed` from the Stripe webhook
(with `STRIPE_WEBHOOK_SECRET`; Stripe must send `invoice.finalized`, `invoice.paid` and
`invoice.payment_failed` to it, and the subscription's metadata must name the company as for
`customer.subscription.*`). An event a surface that is not mounted would produce cannot be subscribed
to. An event is queued in the **same transaction** as the act that caused it, so an act
that is refused or rolled back sends nothing, and one that commits is sent exactly once per
connection. A Slack or Teams message names the record by its number or name and links back to it
(set `--console-url https://<your console>` for the link); it never carries a field the manifest
classifies `pii`, `phi`, `regulated` or `commercial_sensitive`. It is written in the workspace's
language — Arabic when its settings' `defaults.locale` is Arabic, English otherwise — with the entity
and state names from the manifest's Arabic labels. A webhook body carries the record's other fields
under `data.record`, and stays English.

**Delivery.** The drain (`--integrations-drain-ms`, default 5 s) sends due deliveries, retries a
network error, a 408, a 429 or a 5xx after 1 s, 2 s, 4 s … and gives up after 8 attempts (shown as
*Failed*, and *Send again* queues it once more). Any other 4xx fails at once. A redirect is never
followed. Deliveries to one connection arrive **in the order they were queued**: one still waiting
on a retry holds back the later ones to that connection (and only that one) until it is delivered or
fails; a failed one holds back nothing. The delivery log on the page shows every attempt's answer;
*Send a test* queues a test message. Delivered, failed and dropped deliveries are deleted after
`--integrations-retention-days` (default 30, at least 7) by an hourly sweep; one still owed is never
deleted.

**Addresses that are refused**, when saved and again before every delivery: anything not `https`,
an address carrying a user name or password, a name that is not public (`localhost`, `*.internal`,
a single label), and any address — written as a number or resolved from the name at the moment of
connecting — that is private, loopback, link-local (including the cloud metadata service at
`169.254.169.254`), carrier-grade NAT, multicast or reserved, in IPv4 or IPv6. The check runs at
connection time, so a name that later resolves somewhere private is refused then.
`--integrations-allow-loopback` admits `http` and loopback receivers for local development only;
never pass it in production.

Steps:

1. Set `WEBHOOK_SECRET` in `deploy/.env` (32+ random bytes, e.g. `openssl rand -base64 48`).
2. Add `--integrations` and `--console-url https://${DOMAIN}` to the api command, `docker compose up -d`.
   The boot line `[integrations] outbound webhooks, Slack and Microsoft Teams on` confirms it; without
   the secret the API refuses to start and names it.
3. The API must be able to reach the receivers: open outbound `https` (443) from the VM if it is
   firewalled.

Changing `WEBHOOK_SECRET` makes every stored connection unopenable (deliveries then fail, naming the
secret); remove and add each connection again. A tenant's connections and delivery log are erased with
the tenant.

## Answering a subject access request (GDPR Articles 15 and 20)

Erasure is not the only data-subject right with a route. `--subject-access-role <role>` mounts
`POST /v1/meta/subject-access/export`, which a tenant's administrator calls to answer "what do you
hold about me" (Article 15) and "give me my data" (Article 20) in one machine-readable JSON document.
The tenant is the controller and answers its data subject; this route is its tool, not a route the
person calls. It needs `--credential-login` (a person's session runs it, and the recorded identifier
is keyed by the credential pepper) and a Postgres store. Nothing in the shipped compose passes it.

```bash
curl -sS -X POST https://api.erp.example.com/v1/meta/subject-access/export \
  -H "authorization: Bearer $SESSION_TOKEN" -H 'content-type: application/json' \
  -d '{"entity":"Employee","field":"work_email","value":"alice@example.com"}'
```

What it finds, and what it does not:

- **Only fields the manifest marks `dataSubject: true`** can be searched by — in `erp-core`,
  `Employee.work_email`, `.personal_email`, `.national_id`, `Contact.email` and `Lead.email`; the
  vertical packs add `Patient.mrn`/`.email`, `Citizen.national_id`/`.contact_email` and
  `Student.student_email`. Any other field is a 422 naming the ones that are. An email matches
  case-insensitively, everything else exactly. The export lists the manifest's *other* identifiers
  rather than guessing that the same person is also held under one of them — run it again for those.
- **It follows the subject's own records outward**: records owned through a cascade relation, to
  any depth (a patient's encounters and their observations), plus one hop of records that merely
  reference them (a timesheet naming an employee). It does not follow outbound references, many-to-many
  links or audit history. A section marked `containsOtherDataSubjects: true` holds other people's
  records too (a direct report naming the subject as manager) — review it before handing the export
  on (Article 15(4)).
- **It never withholds.** If your role cannot read an entity, or a classified field, the export would
  include, it refuses with 403 `subject_access_grant_insufficient` naming each one; grant the role (a
  secondary role on the membership is enough) and ask again. A healthcare or government deployment's
  `erp_admin` does not read `Patient` or `Citizen`, so its data-protection officer needs that role too.
- **It is bounded and says so.** It reads at most `--subject-access-ceiling` rows (default 10,000);
  past that `complete` is `false` and `unreached` names the edges it never read.
- **Each export is recorded in `meta.audit_log` before it is served**, as operation
  `subject_access.exported` with the identifier as a keyed digest and never the value — that log
  outlives an erasure. An export that cannot be recorded is 503 and serves nothing.

### Tracking the request and its deadline (ADR-0595)

The same flag mounts `/v1/meta/subject-access/requests`, which records the request and its Article
12(3) deadline, and the console's **Subject access** page under Settings drives it. With a Postgres
store and `--credential-login`:

- **Submit** with the right (`access` for Article 15, `portability` for Article 20), the identifying
  field and its value, and optionally the requester's email address. The deadline is computed by the
  server: one calendar month from the day of receipt, ending at the end of that day, clamped to the
  month's last day (31 January → 28 February). Since ADR-0600 the day is the company's: set the
  tenant setting `defaults.timezone` to an IANA zone (`Asia/Dubai`, `Europe/Berlin`). With none set, or
  one the runtime cannot resolve, the day is UTC, and the 201 says which (`deadlineZone.source`:
  `tenant_settings`, `utc_unset`, `utc_unresolvable`, `utc_unreadable`). A request received at
  21:00 UTC in Dubai is received the next day, and its deadline ends at 23:59:59 Dubai time. The
  settings page refuses a zone the runtime cannot resolve (`422 timezone_unresolvable`). The
  identifier value is stored only as a keyed digest; the email address is stored as written and used
  only for the extension notice below, and is not returned by any route.
- **Verify** the requester's identity. Another person must do it: the submitter is refused
  `subject_access_verifier_is_submitter`.
- **Fulfil** with the identifier value again (it is not stored). The value must match the digest
  (`subject_identifier_mismatch` otherwise); the export runs as above and its sha256 is recorded on
  the request. An incomplete export leaves the request `partial_complete`, fulfillable again.
- **Reject** with a reason (Article 12(4)). A refusal after the deadline is still a late answer, and
  is reported as one.
- **Extend** once, by one or two months, with a reason, before the deadline passes (Article 12(3)).
  You must tell the subject within the first month, with the reasons. When the request carries an
  email address and this deployment can send email (an email sender and `--notification-drain-ms`),
  the extension records that notice in its own transaction and the drain emails it, with the reason
  and the new deadline; the 200's `subjectNotice` says `queued: true`. Otherwise it says
  `queued: false` with why, and telling the subject is yours to do.

Each act is recorded in `meta.audit_log` before it is written (503 if it cannot be), naming the
request and never the identifier or the free-text reason. A shared api-key or an agent is refused:
each act names a person.

Once an hour the automation scheduler reads every company's open requests (including a suspended,
archived or pending-deletion one) and logs `[subject-access] … approaching` within seven days of the
deadline and `… breached` past it, plus answers recorded late. Since ADR-0600 it also sends each
holder of a `--subject-access-role` one in-app notice (and an email copy where email is configured)
when a request first becomes approaching and again when it becomes breached, never every hour. A
holder sees the notice only if they are granted the inbox (`--read-state-any-person`, on in the
compose). It pages nobody.

A suspended, archived or pending-deletion company can still submit, verify, fulfil, reject and
extend its access requests under `--tenant-status-gate` (ADR-0600): the obligation to answer outlives
a suspension. Every other write stays refused for those states, and a `deleted` company is refused
everything, these routes included. The request table is fenced against a tenant `DELETE` but is erased with the tenant
by Article 17; the audit rows recording each act are retained.

**Upgrading**: `crossengin apply` adds the new nullable columns and widens `legal_basis` on a populated
table with no manual step, and `eraser-role` must run again so the deletion role holds `DELETE` on the
table (the compose runs it on every `up`).

### Upgrading to local-day deadlines and extension notices (ADR-0600)

- **A deletion-request extension granted after the deadline is now refused** (`deadline_already_passed`),
  the rule access requests already had: Article 12(3) requires telling the subject of an extension
  within the original period, so an extension granted later cannot be lawful.
- **Deadlines count from the company's local day** where `defaults.timezone` is set, for access and
  deletion requests submitted after the upgrade. Requests already stored keep the deadline they were
  given.
- `crossengin apply` adds `deadline_time_zone` and `extension_notice_queued_at` to
  `meta.subject_access_requests` with no manual step. It also declares five table CHECKs pairing a
  request's status with the fields that status needs (extension, four-eyes verification, verified
  before an answer, the answer's fields, a named subject). On a table that holds rows the plan cannot
  prove they hold, so it **reports** each one with the SQL rather than running it: `crossengin apply
  --plan` prints `constraint_widening_unproven` with a `BEGIN; ALTER TABLE … ADD CONSTRAINT …; COMMIT;`
  block, or `constraint_violated_by_existing_rows` with a `SELECT` of the rows that break it. Every row
  the platform has written satisfies them, so on a healthy deployment run the printed blocks once;
  a violating row is one written outside the platform and should be looked at before adding the
  constraint. An empty table gets the constraints with no step.

### Repairing the erasure schedule and setting review intervals (ADR-0638)

With `--subject-erasure`, the schedule a person's erasure leaves behind can now be repaired, and the
console's **Subject access** page offers each act:

- **Try again** a deletion or review the sweep could not complete (`POST
  /v1/meta/subject-access/erasure-schedule/{id}/retry`). The row goes back to waiting and keeps its
  date, its count of attempts and its last refusal; only a `failed` row can be retried.
- **Close** a row with a reason (`POST …/erasure-schedule/{id}/close`, body `{"reason": "…"}`): a
  failed deletion the company has handled another way, or a review that has been done. The row records
  who closed it, when and why. Closing never deletes the record; if it should go, a person deletes it.
  A waiting deletion cannot be closed, and a row the sweep holds at that moment answers 409 and can be
  tried again.
- **Review interval**: for an obligation kept with no fixed end (pharmacovigilance records), a company
  may set how often the record is put up for review, 1 to 36 months (`PUT
  …/retention-periods/{obligation}/review-interval`, `{"months": 6}`, or `null` for the default of a
  year). It applies to the next review raised; a review already raised keeps its date.
- **Re-dating**: lengthening a period may move the deletions already scheduled under it later by the
  same amount, when the change asks for it (`"redateScheduled": true`). Without it they keep their
  dates, as before. A deletion is never moved earlier, and a row the sweep holds at that moment keeps its
  date and is counted in the answer (`redate.skippedClaimed`). Since ADR-0648 the same request with
  `"dryRun": true` is checked and refused exactly as the real one and answers what it would move —
  `preview.wouldMove`, `preview.byShift` (how many rows move by how many years),
  `preview.withoutRecordedPeriod` and `preview.skippedClaimed` — recording and writing nothing; the
  console asks it before you confirm a re-date.

Each act is recorded in `meta.audit_log` before it is written (503 if it cannot be), naming the row and
never the reason. The company's periods table is now fenced against a tenant `DELETE` like the schedule:
clearing a setting writes `NULL`, it never deletes the row.

**Upgrading**: `crossengin apply` adds the new columns, widens the two status CHECKs and adds the
`DELETE` fence with no manual step. Since ADR-0648 it also adds the two table CHECKs over the new
columns (`subject_erasure_retentions_closed_triple`, `subject_erasure_retention_periods_one_setting`)
on a populated table, as guarded steps: each names a column the same run adds and a column the table
already had, and Postgres proves from the table's own constraints that every row it admits satisfies
the CHECK once the added columns hold their defaults. A deployment that already ran ADR-0638's
`apply` without running the printed blocks still sees the two CHECKs reported as
`constraint_widening_unproven` with the `BEGIN; ALTER TABLE … ADD CONSTRAINT …; COMMIT;` block,
because its columns are no longer new; run those blocks once. `eraser-role` must run again so the
deletion role keeps `DELETE` on the fenced periods table (the compose runs it on every `up`).

Rows scheduled before ADR-0638 have no recorded period, and a re-date treats them as scheduled under
the statutory period, so a row scheduled after an earlier company lengthening (ADR-0629) would be
moved too far, later and never earlier. Record their periods from the audit trail once (ADR-0648):

```bash
docker compose exec api node apps/operate-server/dist/bin/operate-server.js \
  backfill-erasure-periods --all-tenants --plan   # then again without --plan
```

It records a row's period only when the erasure's own instant and that period produce the row's
date to the millisecond **and** the company's period changes in `meta.audit_log` say the same period
was in force; every other row stays as it was and is named with the reason, and the command exits 1
while any is left. Each tenant whose rows it fills gets one `subject_access.erasure_period_backfill`
row in `meta.audit_log` with the counts (ADR-0657), anchored in the chain when
`AUDIT_CHAIN_SIGNING_KEY` is set in the container's environment; if that row cannot be written the
tenant's fills are rolled back and the report says so. A row scheduled after ADR-0657 records which
request set its date (`retain_until_request_id`), so a record a second erasure re-scheduled is asked
about the right erasure; rows scheduled before it carry none and are asked about `request_id`.

## Rate limiting

Out of the box the gateway limits at 10,000 requests per 60s window, in memory — so the
window is per replica and per restart, and nothing is written down. Declare a real policy to
change both:

```
--rate-limit-policy rlp_conservativedefault:600:60
```

The spec is `<rlp_id>:<limit>:<windowSeconds>`, the id must match `rlp_` + 8–40 lowercase
alphanumerics, and the flag is repeatable. Declaring more than one requires
`--rate-limit-default-policy <rlp_id>` to say which governs a route that names none, and a
default naming a policy you did not declare is refused rather than falling back — a decision
row that names one policy while applying another's limit is the thing this avoids. Nothing
defaults the ceiling: which limit a deployment permits is not something silence may answer,
and switching an existing deployment from 10,000/60s on upgrade would refuse traffic that
works today. Needs a Postgres store, since the point is that every decision is written to
`meta.rate_limit_decisions` naming the policy whose terms were applied.

The window itself is still counted in each process, so with several `api` replicas the
effective ceiling is the limit times the replica count, and a restart starts a fresh window.
What the flag buys is the limit being *yours* and every decision being on the record. The boot
line `[rate-limit]` says this in so many words.

That limit runs **after** authentication, keyed on the principal it resolved, so a request that
fails to authenticate is never counted by it. `--pre-auth-rate-limit <requests>/<seconds>` is the
bound that runs first, keyed on (client address, kind of credential presented — never its value),
in front of the gateway and the login route — though under `--per-tenant-manifests`, which
`--ai-design` implies, the router that picks a tenant's gateway checks a Bearer token's signature
before it. It is **off by default**, and the boot line `[pre-auth]`
says so, because on this stack it would not do what it says: every API request reaches the server
from the Caddy container and every console request from the `web` container, so the "client
address" is one of two values for everybody, and the bound would be one shared budget that a single
noisy caller exhausts for all. `--trusted-edge-client-cert` makes the server believe Caddy's
`X-Forwarded-For` (the rightmost entry, the one Caddy appended), which separates callers that reach
the API through Caddy — but not console users, whose requests the `web` proxy makes server-side.
Repeated wrong passwords are bounded regardless: the login counts each attempt before it verifies
it, locks the account, and caps concurrent password checks.

## Object storage

Uploaded files — a receipt on an expense, a scanned invoice — live in one **S3-compatible bucket**
and a row in `meta.files` names each one (ADR-0487). Nothing here stores bytes in Postgres. Without
a bucket the deployment works as before, except that a `file` field refuses every value with
`422 file_storage_unavailable` and the boot line says so.

Configure it in `.env` (never on the command line — the key and secret are credentials):

| Variable | |
| --- | --- |
| `OBJECT_STORAGE_ENDPOINT` | The service's origin, no path. |
| `OBJECT_STORAGE_REGION` | The bucket's region (`auto` on R2). |
| `OBJECT_STORAGE_BUCKET` | The bucket name. |
| `OBJECT_STORAGE_ACCESS_KEY_ID` / `OBJECT_STORAGE_SECRET_ACCESS_KEY` | A key that can list, read, write and delete in that bucket and nothing else. |
| `OBJECT_STORAGE_ADDRESSING` | `path` (the default, works everywhere) or `virtual_host`. |
| `OBJECT_STORAGE_KEY_PREFIX` | Optional, e.g. `crossengin/`, when the bucket is shared. |
| `OBJECT_STORAGE_SESSION_TOKEN` | Only for a temporary credential. |
| `OBJECT_STORAGE_PREVIOUS_BUCKETS` / `OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES` | Optional, after moving: earlier buckets (same endpoint and key) and earlier prefixes (`none` for no prefix), comma-separated. The scheduled-report sweep then still deletes an expired object where it was written; without them it keeps that object's row and names it in a warning on every sweep (ADR-0647). An Article 17 deletion empties the tenant's prefix in **every** bucket and under every prefix declared here, and refuses before anything is destroyed if one of them cannot be read (ADR-0663). |

The first five are required together: a partial set **refuses to boot** and names what is missing,
because a half-configured bucket would boot, report storage as working and fail on the first
upload. Endpoints for the providers this was written against:

- **AWS S3:** `https://s3.<region>.amazonaws.com`.
- **Cloudflare R2:** `https://<account-id>.r2.cloudflarestorage.com`, region `auto`, with an R2 API
  token's access key id and secret.
- **Oracle Object Storage:** the S3 compatibility endpoint,
  `https://<namespace>.compat.objectstorage.<region>.oraclecloud.com`, with a **Customer Secret
  Key** (Profile → Customer secret keys) as the access key id and secret, and path-style addressing.
  The namespace is on the tenancy's details page. Buckets used this way live in the compartment the
  tenancy's S3 compatibility settings name.
- **MinIO:** its own origin, e.g. `http://minio:9000`; any region string.

Then add `--file-routes` to the `api` command to mount the upload API. It requires a Postgres store,
and three optional flags set the policy: `--file-max-bytes` (default `25mb`, at most `5gib` because
uploads are a single PUT), `--file-content-type` (repeatable; the default is PDF, JPEG, PNG, WebP,
CSV and plain text — deliberately nothing a browser runs, such as HTML or SVG), and
`--file-url-ttl-seconds` (default 300).

**How an upload works.** A client asks `POST /v1/files` for an upload naming the entity and field
it is for, the filename, the content type, the size and optionally a SHA-256; it gets back a file id
and a presigned `PUT` URL with headers it must send exactly (the length, the type and the checksum
are signed, so the bucket refuses anything else). It uploads the bytes straight to the bucket, then
calls `POST /v1/files/{id}/complete`, which checks the object's size and checksum. Only then is the
file `available` and only an available file of the caller's own tenant, uploaded for that field, can
be put in a record — anything else is `422 file_reference_invalid`. `GET /v1/files/{id}/download`
gives a short-lived URL that downloads as an attachment. Who may do each is the field's own grant:
uploading needs write access to the field, downloading needs read access to it. A field classified `phi` or `regulated` takes no upload (`422 file_classification_unsupported`): those fields are encrypted at rest under the tenant's key in Postgres, and a file in the bucket would be under the provider's encryption alone. Every upload,
completion, download URL and deletion is recorded in the audit trail before it happens, and refused
(503) if the record cannot be written — a presigned URL cannot be revoked once issued.

**Uploading from the console** (ADR-0584) sends the bytes from the browser straight to the bucket,
so two settings have to agree with each other and with the console's address:

- `OPERATE_WEB_FILE_STORAGE_ORIGIN` on the `web` service names the origin a presigned upload goes to
  — the endpoint for `path` addressing, `https://<bucket>.<host>` for `virtual_host`. It is added to
  the page's `connect-src` and nothing else; a wildcard, a path or plain `http` (except a loopback
  host) refuses to start. Unset, the console still shows the control but the browser blocks the
  upload, and the form says the file did not reach storage.
- The **bucket's CORS rule** must allow the console's origin (`https://$DOMAIN`) for `PUT` with the
  `content-type` and `x-amz-checksum-sha256` headers. A download is a plain navigation and needs no
  CORS rule.

**Tenant deletion empties the tenant's objects.** Objects live under `t_<tenant id>/` in the bucket,
and an Article 17 deletion lists and deletes that whole prefix and puts the count in the tombstone.
To make the proof say so, declare `--deletion-capability object_storage=erases`; with a bucket
configured, declaring it `absent` or `present_not_erased` refuses to boot, because the proof would
then claim no files exist. **This step cannot be undone and is not part of the database
transaction**: if a later step of the deletion fails, the database rolls back and the objects stay
deleted, and the retry finds nothing left and attests the same count of completed files (an object of an upload never completed is counted only by the attempt that saw it). The erasure asks the
bucket whether it keeps versions first: in a versioned (or suspended) bucket it deletes **every
version and delete marker** under the tenant's prefix, and the attestation in the tombstone says the
bucket was versioned and how many versions and markers it removed (ADR-0657). That needs
`s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` on the key; without
them the deletion is refused and released to be tried again. Replication and the provider's own
backups still keep copies this deletion does not reach.

Since ADR-0663 the deletion also empties the tenant's prefix in every earlier bucket and under every
earlier key prefix named by `OBJECT_STORAGE_PREVIOUS_BUCKETS` / `OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES`
(each bucket under each prefix, because nothing records which prefix was used in which bucket), and
the proof is a `v6` one that signs, for each of those locations, whether it was versioned and how many
objects, versions and delete markers it removed. Before the Postgres erasure starts, it reads each
location's versioning and one page of its listing; a location that answers an error refuses the
deletion by name (`object_storage_unreachable`) with nothing destroyed, and the request is released to
be tried again. So the key needs list and versioning rights on the earlier buckets too. A read cannot
prove the key may also delete there: a key that can read and not delete passes that check and then
fails in the object stage, which rolls the database erasure back but cannot restore objects it had
already removed from an earlier location — the state ADR-0487 already describes for one bucket
(fix the key and retry the deletion). An earlier location you no longer have
credentials for should be removed from the two variables, after emptying it by hand.

A scheduled report's stored copy (`r2` delivery) is different: when `--report-run-retention-days`
expires it, the sweep asks the bucket whether it is versioned and, if it is (or versioning is
suspended), deletes **every version** of that key, not only the current one (ADR-0647). That needs
the key to hold `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` as
well; without them the delete fails, the delivery row is kept, and the sweep tries again and warns.
Writing a stored copy is bounded to 60 s (ADR-0657): past it the request is aborted and the delivery
is recorded refused `r2_put_timed_out` — and since the store may still finish a write it had accepted,
that row's key is deleted when the row expires like any stored copy's (ADR-0663) — deleting one is
bounded to 60 s too, after which the sweep counts it failed, keeps the row and tries again, and a run or a sweep that waits more than 90 s for another's
hold on the same key records `r2_object_busy` (a run) or tries again next sweep (a sweep), so a store
that stops answering no longer holds a database connection and the slot for as long as it is silent.

## The listener, and stopping it

The API closes a request whose head takes longer than 60 s or whose whole exchange takes longer
than 300 s, keeps idle connections 125 s (longer than Caddy's 2-minute upstream idle, so Caddy
never reuses a socket the API is closing), and accepts at most 4,096 connections at once. On
`docker compose stop` it stops accepting, gives running requests 8 s to finish, closes the rest,
drains its background work and closes its database pool. Those 8 s plus a fixed 2 s drain allowance
are a 10 s deadline, which is exactly Docker's default stop timeout — so the `api` service sets
`stop_grace_period: 20s`, and the drain finishes before Docker sends `SIGKILL`. If you raise
`--shutdown-grace-ms`, raise `stop_grace_period` past it plus 2 s, or the drain is cut off. The
`--http-headers-timeout-ms`, `--http-request-timeout-ms`, `--http-keep-alive-timeout-ms`,
`--http-max-connections` and `--shutdown-grace-ms` flags change them; the `[http]` boot line prints
all five. A 5xx from a route carries only an `x-request-id`; the cause is the `[5xx]` line in
`docker compose logs api` with the same id. Three 503s are answered before any route and carry
none: `/readyz` while the database is unreachable, the login when it sheds load (not logged; it carries a
`retry-after`) or cannot reach its store, mint a session or record the sign-in (logged as
`[auth] login store failure`), and a tenant whose own
gateway cannot be built — that one is logged once per refusal as `[tenant-gateway]`, naming the
tenant and the cause.

## Metrics (Prometheus, ADR-0597)

The API can serve Prometheus metrics on a **second listener**, never on the API port:
`--metrics-port 9464` serves `GET /metrics` on `127.0.0.1:9464` with no credential, and
`--metrics-host <address>` changes the address it binds to (an IP literal or `localhost`; a
non-loopback address is warned about at boot). It is off unless the flag is given, and the shipped
`docker-compose.yml` does not pass it, because nothing in the stack scrapes it. The boot line
`[metrics] serving /metrics on …` says where it is.

No label names a tenant, a user, a record or a path. What it reports:

| Metric | What it is |
| --- | --- |
| `crossengin_http_requests_total{operation,status_class}` | Requests answered. `operation` is the matched route's operationId if the deployment's own manifest declared it; `before_route` for a refusal ahead of route matching (every 401); `unmatched` for no route (404, 405); `outside_gateway` for the health probes, the login, the webhooks, a pre-auth 429 or a 413; `other` for a route declared by nothing built in (a company's own design). The routes of every industry pack this deployment can sell are declared too (ADR-0603). |
| `crossengin_http_request_duration_seconds{operation}` | Histogram, from the first byte the listener reads to the response being ready. |
| `crossengin_gateway_denials_total{stage,outcome}` | Requests the gateway ended with `deny` or `error`, by the stage that ended it. |
| `crossengin_gateway_auth_outcomes_total{auth_outcome}` | Every request through the gateway, by its authentication outcome. |
| `crossengin_db_pool_connections{state}`, `_total`, `crossengin_db_pool_waiting`, `crossengin_db_pool_max` | The serving pool. `waiting` above zero for long means `--pg-pool-max` is too small. |
| `crossengin_job_runs{status}`, `crossengin_notification_dispatches{status}` | Job runs `pending`/`running`/`dead-lettered`, and dispatches still with the drain, read every 60 s. |
| `crossengin_queue_read_mode{mode}`, `crossengin_queue_read_complete`, `crossengin_queue_tenants_read` | How the two gauges above were read. As the confined `crossengin_app` role a plain count sees nothing, so each tenant is counted under its own context (`per_tenant`), walking every tenant in pages of 500 (ADR-0603). `crossengin_queue_read_duration_seconds` says what a read cost: two database round trips per tenant. If a read fails, the two gauges are withheld rather than shown as zero, and `crossengin_queue_read_errors_total` rises. |
| `crossengin_integrity_proof_scopes{verdict}` | With `--integrity-proof`: how many chain scopes the latest pass left `verified`, `unproven` or `compromised`. Counts only. A scope the latest pass no longer walks drops out (ADR-0603). |
| `crossengin_trace_spans_exported_total`, `_dropped_total`, `crossengin_trace_export_failures_total`, `crossengin_trace_spans_queued` | With `--otlp-endpoint`: what the span exporter delivered and dropped. |
| `crossengin_build_info{version}`, `crossengin_process_start_time_seconds`, `crossengin_process_uptime_seconds` | The version and the process's age. |

To scrape it from a Prometheus on the same VM, add to the `api` service in `docker-compose.yml`:

```yaml
    command:
      # … the existing flags, then:
      - --metrics-port
      - "9464"
      - --metrics-host
      - 0.0.0.0
    ports:
      - "127.0.0.1:8787:8787"
      - "127.0.0.1:9464:9464"
```

Inside the container the listener must bind `0.0.0.0` for Docker's port mapping to reach it, so it is
also reachable from the other containers on the compose network (no route through Caddy leads to
it). Publish it on `127.0.0.1` only, as above, and point Prometheus at `127.0.0.1:9464`:

```yaml
scrape_configs:
  - job_name: crossengin-api
    static_configs:
      - targets: ["127.0.0.1:9464"]
```

The figures are per process and reset when it restarts. A request served through the edge adapter
(Workers) is not counted, by decision: an edge isolate has no process to scrape (ADR-0603).

## Tracing (W3C trace context and OTLP, ADR-0603)

Every request runs in a W3C trace. A caller's valid `traceparent` header is continued; otherwise the
API starts a new trace. Three things follow, with no flag:

- every log line printed while a request is being served ends with `trace_id=… span_id=…`, so the
  lines of one request can be found together (lines printed outside a request carry none);
- every response carries `traceresponse: 00-<trace id>-<span id>-<flags>`, which names the API's span
  for that request; quote it when reporting a problem;
- every outbound HTTP call (AI providers, Stripe, email and SMS providers, webhooks and Slack/Teams,
  object storage) carries a `traceparent`, as a child of the request's span, or a fresh trace for a call made by a
  background job.

`tracestate` is neither read nor forwarded. To send the spans to an OpenTelemetry collector, add
`--otlp-endpoint http://collector:4318` (the base URL; `/v1/traces` is appended). A collector token
goes in `OTEL_EXPORTER_OTLP_HEADERS` (`Authorization=Bearer%20<token>`) in the `environment:` block,
never on the command line. Spans are queued in memory (2,048 at most) and sent in batches every five
seconds; a full queue or a failed batch drops spans and counts them, and never slows a request. A span
carries a trace and span id, the operation label the metrics use, the HTTP method and the status code,
and nothing else: no path, host, tenant, user or record. Roots are sampled when an exporter is
configured; an incoming `traceparent` decides for itself.

## Day-2 operations

- **Update to a new version:** `git pull && docker compose up -d --build`
  (the `migrate` job re-applies any new schema before the API restarts). Read
  [Before an upgrade that changes the schema](#before-an-upgrade-that-changes-the-schema) first —
  it is where the backup goes. After the upgrade
  that landed the user registry, read
  [Clearing the foreign-key drift](#clearing-the-foreign-key-drift-after-an-upgrade) once —
  until you do, `migrate` reports the same 29 findings on every `up`. The upgrade that split the
  database roles keeps the API on the owner until `.env` gains `POSTGRES_APP_USER` and
  `POSTGRES_APP_PASSWORD` — the boot line says `BYPASSES` until it does, and
  [The database roles](#the-database-roles) says what to add.
- **If `migrate` fails during an upgrade, the old API keeps serving a partly migrated schema.**
  `api` waits for `migrate` to complete successfully, so `up -d` stops before replacing it and the
  previous container stays up on the previous image. But the applier does not stop at the first
  failed statement — it runs the rest and reports each one — so the database now holds whatever the
  new plan applied. An addition (a table, a column with a default or a nullable one, an index) is
  inert to the old binary, which names none of it; a replaced CHECK or a tightened constraint is not,
  and may refuse a write the old binary makes. Read `docker compose logs migrate` for the failed
  statements, fix their cause, and run `docker compose up -d` again — the plan is recomputed against
  what is there, so the second run applies only what is still missing.
- **Backups:** the data lives in the `db-data` volume. For an ad-hoc dump:

  ```sh
  docker compose exec -T db pg_dump \
    -U "$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)" \
    "$(grep '^POSTGRES_DB=' .env | cut -d= -f2-)" \
    > "$HOME/crossengin-$(date +%F-%H%M).sql"
  ```

  Four things in that command are deliberate, because the form this file shipped for four phases
  got the first three wrong. **`-T`**: without it `docker compose exec` allocates a TTY, which
  injects CR into the byte stream, so a dump that completes may still not restore. **The two
  `grep`s**: the earlier form read `"$POSTGRES_USER" "$POSTGRES_DB"`, which the *operator's* shell
  expands, and nothing in any of these documents sources `deploy/.env` into a shell — so both were
  empty and the command could not name the role and database the cluster was initialised with. The
  lookups are the same idiom as the extension repair above, and they are read from `.env` rather
  than written as the literal `crossengin` for a reason this file documents earlier:
  [If `extensions` exits 2](#if-extensions-exits-2) carries a whole `role "…" does not exist` bullet
  about an operator who changed `POSTGRES_USER`, so a literal is a remedy that fails for exactly the
  population most likely to need a backup. **A timestamped filename**: it was `> backup.sql`, a constant, and the
  shell truncates a redirect target *before* `pg_dump` runs, so re-running the documented command
  destroyed the previous backup before the new one was known to have succeeded. And **`$HOME`
  rather than the working directory**: you are standing in `deploy/`, which is inside the Docker
  build context (`context: ..`), and `.dockerignore` does not exclude a `.sql` — so a dump left
  here is baked into every later `docker compose up -d --build` and into any image you push. A
  plaintext dump holds `meta.users`' credential hashes.

  For the scheduled form — a script that verifies the dump before it prunes anything — see
  [ORACLE.md § 13 Back up](./ORACLE.md#13-back-up); it is the same stack. That script hardcodes the
  role, which is right there and wrong here: it is a file you author once for one VM, where the
  paths are hardcoded anyway, and it is not expanded by your interactive shell.
- **Logs:** `docker compose logs -f api` / `web` / `caddy` / `backup`. Every service writes
  through the `json-file` driver capped at 5 files of 10 MB each, so `api`'s log cannot fill the
  disk the database lives on; older lines are rotated away rather than kept for ever.
- **Stop / start:** `docker compose down` (keeps volumes) / `docker compose up -d`.
- **Scale the API:** the **request path** is stateless — run several `api` replicas behind Caddy and
  they share Postgres safely there (idempotency, advisory locks, RLS all hold). The **schedulers are
  not**, and they run in the same process: every replica runs its own copy of each one, so the work
  is duplicated rather than shared. Measured, **only four scheduler classes have an in-process
  overlap guard and none has a cross-process one** (`DeliveryScheduler`, `SloEvaluationScheduler`,
  `IntegrityProofScheduler`, `CheckpointScheduler`; the denominator depends on what counts as a
  scheduler — 13 classes named `*Scheduler`, 16 if you add the four periodic loops that are not,
  17 including the packages — so the four is the number to read). And the reason the duplication is
  unsafe is **not** that the three mechanisms above are request-path only: two of the three are used
  by scheduled work — every chain append takes a per-scope `pg_advisory_xact_lock`, which is how N
  replicas' concurrent appends stay linear, and every scheduler read goes through a tenant or
  platform scope so RLS confines it. The reason is narrower: neither mechanism guards a whole
  **pass**. The lock serialises one append, not one verification. What that costs today, with the two
  chain flags on by
  default: the audit-integrity proof's *verdict* is sound across replicas since ADR-0407, but each
  replica loads the whole chain once per pass and appends its own verdict entry, which permanently
  enlarges every later full fold. (It does **not** re-fold the whole chain per replica:
  `fromCheckpoint` defaults to `true`, so the shipped pass verifies only the suffix after the latest
  checkpoint and the per-replica cost is one whole-chain *load* — heap, not the 152 µs/entry of
  Ed25519 — unless a pass is forced into a full fold by `--integrity-proof-config` or by an anchor it
  cannot trust.) And the **platform** checkpoint anchor's `ON CONFLICT … DO NOTHING` never
  fires for `tenant_id IS NULL` (ADR-0371), so those rows grow linearly in replica count and the
  serving role cannot reclaim them. So scale the API for request throughput, and expect one
  replica's worth of scheduled work to become N replicas' worth of duplicated scheduled work.

### Moving the application to a subdomain (ADR-0520)

To put a website at the apex (`example.com`) and the application one level down
(`cloud.example.com`), both on this VM:

1. **DNS.** Add A/AAAA records for `cloud.example.com` and `api.cloud.example.com`. Keep
   `example.com` pointing here (it now serves the website), add `www.example.com` if wanted, and
   keep `api.example.com` for now if anything integrates with it.
2. **The website's files** go in `deploy/site/` (or wherever `SITE_ROOT` points): the static build,
   with an `index.html` and ideally a `404.html`. Caddy serves `/about` from `about.html` or
   `about/index.html`. Publishing a new version is copying files in; nothing restarts.
3. **`deploy/.env`:**
   ```
   DOMAIN=cloud.example.com
   SITE_DOMAIN=example.com
   SITE_WWW_DOMAIN=www.example.com       # optional
   LEGACY_API_DOMAIN=api.example.com     # optional, while integrations move
   ```
4. `docker compose up -d`. Caddy obtains a certificate for each name on first use.

What changes, and what to do about it:

- **Everybody is signed out once.** The session token's issuer is `https://<DOMAIN>/`, so tokens
  issued under the old domain are refused, and the session cookie belonged to the old host. Sign in
  again at `https://cloud.example.com/login`.
- **Old application links keep working.** A request to the apex for one of the console's routes
  (`/login`, `/e/…`, `/platform`, `/api/…` and the rest) is redirected with 308 to the same path on
  `DOMAIN`. Any other path the website does not have is the website's 404.
- **Integrations that call the API by name** must be repointed to `https://api.cloud.example.com`:
  the Stripe webhook endpoint, each tenant's OIDC client redirect URI and `--oidc-redirect-uri`,
  `--billing-portal-return-url`, any CRM or script holding the old base URL. `LEGACY_API_DOMAIN`
  keeps the old API name answering meanwhile — proxied, not redirected, because Stripe does not
  follow a redirect and an HTTP client drops `Authorization` on a cross-host one. Remove it when
  nothing calls it, and before enabling mutual TLS, which guards only `api.<DOMAIN>`.
- **`ACCESS_REQUEST_TERMS_URL` / `_PRIVACY_URL`** can now point at pages on the website.
- The website and the application are **same-site** (one registrable domain). The session cookie is
  host-only and the console's proxy admits only same-origin writes (ADR-0447), so a page on the
  website cannot ride a session — keep the website static, with no third-party script that could
  become a foothold one subdomain away.

### Backups

The stack ships a `backup` service. When the container starts and then every `BACKUP_INTERVAL_SECONDS`
(86400, a day) it dumps the database in Postgres's custom format, **restores the dump into a
scratch database** (`<POSTGRES_DB>_restore_check`), compares the table count with the source, drops
the scratch copy, and only then moves the dump into place and deletes dumps older than
`BACKUP_RETENTION_DAYS` (14). A run that fails anywhere leaves the previous dumps untouched, logs
`[backup] FAILED`, retries after `BACKUP_RETRY_SECONDS` (600), and leaves the service
**unhealthy** in `docker compose ps` within three health-check intervals and until a run succeeds:
the check fails while the latest run's failure marker (`/backups/.last-failed`) exists, and also
once the newest verified dump is two intervals old.

```sh
docker compose ps backup                       # healthy = a verified dump younger than two days
docker compose logs backup | tail -5           # "[backup] restore check passed: N tables"
docker compose exec backup ls -l /backups      # crossengin-<UTC timestamp>.dump
```

It connects as the **owner**, not the app role: a dump taken as a role the RLS policies confine
silently leaves out every tenant's rows (see [The database roles](#the-database-roles)). The
restore check doubles the database's read load for the duration of a run and needs free space
for one more copy of the database; on a database too large for that, set
`BACKUP_RESTORE_CHECK=0` and the service keeps only the `pg_restore --list` check, which proves
the archive is readable and not that it restores.

**The dumps are on this host's disk.** A lost or corrupted disk takes the database and every
dump with it, so a copy has to leave the host. The service makes that copy itself when you give it
a bucket (next section); otherwise set `BACKUP_DIR` in `.env` to a host path that is itself a mount
of remote storage (owned by uid 999, the container's `postgres` user), or copy the volume's newest
file off-host on your own schedule. Restore a local dump into a fresh stack with:

```sh
docker compose cp backup:/backups/crossengin-<timestamp>.dump ./restore.dump
docker compose exec -T db pg_restore --clean --if-exists --no-owner \
  -U "$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)" \
  -d "$(grep '^POSTGRES_DB=' .env | cut -d= -f2-)" < ./restore.dump
rm ./restore.dump    # it is inside the Docker build context; do not leave it there
```

#### The off-host copy

Set `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID` and
`BACKUP_S3_SECRET_ACCESS_KEY` in `.env` (the commented block at the end of `.env.example` lists every
variable) and run `docker compose up -d backup`. Any S3-compatible store works: AWS S3, Cloudflare
R2 (`BACKUP_S3_REGION=auto`), Oracle Object Storage's S3 API, Backblaze B2. After each dump has passed
its restore check, the service:

1. encrypts it with [age](https://age-encryption.org) when `BACKUP_ENCRYPTION_RECIPIENT` names a
   public key — the server holds only the public half, so neither it nor anyone who takes it over
   can read a copy in the bucket;
2. uploads it under `BACKUP_S3_PREFIX` (`crossengin/`) as `crossengin-<UTC timestamp>.dump` (or
   `.dump.age`), in one request up to `BACKUP_S3_PART_SIZE_MB` (64) and as a multipart upload above
   it, every request carrying a `Content-MD5` the store checks the body against
   (`BACKUP_S3_CHECKSUM=sha256` adds `x-amz-checksum-sha256`, for AWS S3 and R2). The dump is
   **streamed**: read once from the disk, through age, and cut into parts as it goes, so no
   encrypted copy is ever written. The one part in flight is held in a tmpfs the service mounts
   (`BACKUP_S3_BUFFER_DIR`, sized by `BACKUP_OFFSITE_BUFFER_SIZE`, 96m), and the service refuses
   to start if that directory is on disk or cannot hold a part;
3. reads the stored object back with a `HEAD` and compares its size, the digest it records as
   object metadata (the dump's SHA-256 — for an encrypted copy, the SHA-256 decrypting it must give
   back) and, where the store's ETag is an MD5, its ETag — a copy that does not match is deleted
   and the run fails;
4. deletes the oldest copies beyond `BACKUP_S3_KEEP` (30). It deletes only keys of its own naming
   pattern under the prefix, so other objects there are left alone.

A failed upload makes the service unhealthy exactly as a failed restore does, the dump stays on
the disk, and **only the upload** is retried every `BACKUP_RETRY_SECONDS` — not a fresh dump, so a
bucket that is down for a day does not fill the disk with copies of the database. With the four
variables unset the log's first line says `off-host copy: not configured`, and with some set and not
all the service refuses to start, naming the ones missing. Check it is working with:

```sh
docker compose logs backup | grep off-host    # "uploaded and verified crossengin/crossengin-….dump"
docker compose run --rm --no-deps --entrypoint crossengin-offsite backup list
```

Give the key permission to write, read, list and delete **in that bucket only**, and turn on the
store's own protection where it has one (versioning or object lock on S3 and B2, R2's bucket lock):
a key that can delete is a key that can delete every copy. With versioning on, the retention
deletes leave noncurrent versions, so add a lifecycle rule that expires them after the window you
want. An upload needs one part of memory (64 MiB by default) while it runs and no disk beyond the
dump itself; raise `BACKUP_OFFSITE_BUFFER_SIZE` with `BACKUP_S3_PART_SIZE_MB`, and keep both under
the service's `BACKUP_MEMORY_LIMIT`.

**A cold storage class** (ADR-0609): `BACKUP_S3_STORAGE_CLASS` is sent as `x-amz-storage-class` on
the request that creates each copy (the `PUT`, or `CreateMultipartUpload`); unset, the bucket's
default applies. On AWS S3 `STANDARD_IA` and `GLACIER_IR` both restore directly; on R2,
`STANDARD_IA`. `GLACIER` and `DEEP_ARCHIVE` are refused at start: a copy there cannot be read until a
separate `RestoreObject` request has finished (hours), and `fetch` — the restore below — reads the
copy directly, so the service would upload copies nobody can restore in a hurry. Any other name is
passed through for the store to accept or refuse; a refused upload fails the run like any other. Mind
the minimum storage durations: AWS bills `STANDARD_IA` for at least 30 days and `GLACIER_IR` for at
least 90, so with the default `BACKUP_S3_KEEP` of 30 daily copies the pruning pays `GLACIER_IR`'s
early-deletion charge on every copy. When the store reports a different class than the one asked
for, the log says so and the copy is kept (it is intact; only the bill differs). This has been
checked against a local stand-in, not against AWS or R2.

#### Verifying the copy against your provider

Run this once against a new provider, bucket or key before trusting it with a real backup
(ADR-0609):

```sh
docker compose run --rm --no-deps --entrypoint crossengin-offsite-verify backup --dry-run   # config only, no request
docker compose run --rm --no-deps --entrypoint crossengin-offsite-verify backup              # the real check
docker compose run --rm --no-deps --entrypoint crossengin-offsite-verify backup --both-checksums
```

It drives the same `crossengin-offsite` script the service runs, with 5 MiB parts, and uploads
random test bytes (never a dump of the database) three ways — smaller than one part (one `PUT`),
exactly one part (a multipart upload of one part), and two and a half parts (three parts, the last
short) — each plain and encrypted with age to a key pair made for the run, in the configured
checksum mode (with `--both-checksums`, md5 and sha256) and storage class. Each copy is fetched back
and compared byte for byte with what was sent; an encrypted one is decrypted with the run's key and
checked against the plaintext digest it recorded, as a restore does. Everything goes under a fresh
`<BACKUP_S3_PREFIX>verify-<UTC time>-<random>/` that nothing else writes, so the pruning each upload
runs can only see the run's own copies, and each is deleted once checked (the run names any it could
not delete). It moves about 30 MiB per checksum mode, and exits 0 only when every case passed.

What to expect per provider, from their documentation — **none of this has been run by the
project against the real service**; the script exists so that you can:

| Provider | Endpoint, region | Notes |
| --- | --- | --- |
| AWS S3 | `https://s3.<region>.amazonaws.com`, the bucket's region | `--both-checksums` should pass. With SSE-KMS the ETag is not an MD5, so the size and `Content-MD5` are what is checked, and an encrypted copy is checked on decryption. |
| Cloudflare R2 | `https://<account-id>.r2.cloudflarestorage.com`, `auto` | Supports `x-amz-checksum-sha256`; storage classes `STANDARD` and `STANDARD_IA` only. |
| Oracle Object Storage | `https://<namespace>.compat.objectstorage.<region>.oraclecloud.com`, the region | Use `BACKUP_S3_CHECKSUM=md5`. Multipart ETags are not MD5-shaped, so the ETag check is skipped and an encrypted copy is checked on decryption; a storage class header other than the bucket's tier may be refused. |
| Backblaze B2 | `https://s3.<region>.backblazeb2.com`, the region in that name | Use `BACKUP_S3_CHECKSUM=md5`, and leave `BACKUP_S3_STORAGE_CLASS` unset (B2 has one class). |

If a case fails, the line above the summary is the store's own error. Do not rely on the off-host
copy until every case passes.

Make the key pair once, on your own machine, and copy only the public key to the server:

```sh
age-keygen -o crossengin-backup.key    # prints "Public key: age1…" — that line goes in .env
```

Keep `crossengin-backup.key` somewhere that is not this server and not the bucket. Without it an
encrypted copy cannot be restored.

#### Restoring from the bucket

On a new host after a disaster: clone, write `.env` (the same `POSTGRES_*` and `BACKUP_S3_*`
values), then bring up the database alone and restore into it before anything else starts:

```sh
docker compose up -d db
# Newest copy into the backup volume, checked against the bucket's record: a plain copy by its
# SHA-256, an encrypted one by its size and ETag (age's authentication checks the rest on decryption).
docker compose run --rm --no-deps --entrypoint crossengin-offsite backup \
  fetch latest /backups/from-bucket.dump.age      # `.dump` if the copies are not encrypted
# Only if encrypted: the private key goes in on stdin and is never written inside the container,
# and the decrypted dump must have the SHA-256 the copy recorded (fetch wrote it beside the file).
docker compose run --rm --no-deps -T --entrypoint sh backup \
  -c 'age -d -i - -o /backups/from-bucket.dump /backups/from-bucket.dump.age &&
      echo "$(cat /backups/from-bucket.dump.age.plaintext-sha256)  /backups/from-bucket.dump" | sha256sum -c' \
  < crossengin-backup.key
docker compose run --rm --no-deps --entrypoint pg_restore backup \
  --clean --if-exists --no-owner --no-privileges --exit-on-error -d "$(grep '^POSTGRES_DB=' .env | cut -d= -f2-)" \
  /backups/from-bucket.dump
docker compose up -d                              # migrate reconciles; the roles are re-granted
```

`fetch` takes a key from `list` instead of `latest` to restore an older copy. An encrypted copy
uploaded before copies were streamed records the digest of its ciphertext instead, which `fetch`
checks itself; it writes no `.plaintext-sha256` file, so drop the `sha256sum -c` line for one. The backup service
connects as the database owner, so `pg_restore` writes as that role, and the dump stays in the
backup volume rather than in the Docker build context. `--no-privileges` because the app and
deletion roles do not exist yet on a new cluster — their grants would stop an `--exit-on-error`
restore — and the `app-role` and `eraser-role` steps grant them again on the `up` that follows.

### The image and the services' limits

The application image (`deploy/Dockerfile`) is two stages. The runtime stage holds only the
production dependencies of the three shipped apps — no TypeScript, no test runner, no linter, no
pnpm — and runs as the image's unprivileged `node` user with the code owned by root, so a
compromised process cannot rewrite what it runs; Next's cache directory is the one writable path.
`web` starts Next directly with `node`, and its health check (`GET /login`) is what Caddy waits on
along with the API's.

The binary carries its release either way: `operate-server`'s build writes the root
`package.json` version into its source before compiling, `operate-server --version` prints it,
and `[server] platform version …` says it at boot. To label the image too, set
`CROSSENGIN_VERSION` to that same version when building
(`CROSSENGIN_VERSION=$(node -p "require('../package.json').version") docker compose build`);
the build refuses a label that names another release.

Every long-running service has a memory limit, and every service rotates its log at 5 × 10 MB.
The limits are about ten times what each was measured using idle after light load on `erp-core`
(api 101 MiB, web 106 MiB, db 80 MiB) for the API, and five times for the rest:

| Service | Default | Override in `.env` |
| --- | --- | --- |
| `db` | `1g` | `DB_MEMORY_LIMIT` |
| `api` | `1g` | `API_MEMORY_LIMIT` |
| `web` | `512m` | `WEB_MEMORY_LIMIT` |
| `backup` | `512m` | `BACKUP_MEMORY_LIMIT` |
| `caddy` | `256m` | `CADDY_MEMORY_LIMIT` |

Raise `API_MEMORY_LIMIT` before anything else on a deployment with a long audit chain: the hourly
integrity proof loads a scope's whole chain into memory, and Node sizes its heap from this limit
(measured: 524 MiB under the `1g` default). A service that exceeds its limit is killed and
restarted by `restart: unless-stopped`, which `docker compose ps` shows as a restart count.

### Upgrading to withholding accounts (ADR-0465)

A withholding tax line used to post to the tax account when its `TaxCode` named no
`gl_account_code`: an invoice's debited output tax, and a bill's credited input tax. Both were
wrong, and they now post to the withholding accounts — so on an existing workspace with such a tax
code, **sending an invoice or approving a bill is refused `409 server_reference_unresolved`** until
the account is configured:

- **invoices** need `finance.whtReceivableAccountCode` (or an account coded `wht_receivable`);
- **bills** need `finance.whtPayableAccountCode`, a setting that is new, so no existing workspace
  has it.

Set both in Settings → Finance & tax (WHT receivable code, WHT payable code) to accounts that exist,
or give the tax code its own `gl_account_code`. A workspace with no chart of its own can instead be
given the starter chart (its tenant page in Platform, or
`POST /v1/platform/tenants/{id}/starter-chart`), which creates 1310 and 2210 and fills the two
settings if they are unset. Entries posted before the upgrade stay where they are: an invoice posted
then debited output tax, so confirming its WHT certificate now credits a receivable that was never
debited — correct it by manual journal.

**Rolling the binary back after this is not safe for settings.** The finance settings schema is
strict, so an older binary reading a row that carries `whtPayableAccountCode` refuses the whole
document and reads every finance setting as empty. Remove the key before rolling back.

### Upgrading to bill withholding settlement (ADR-0466)

`Bill` gains two fields, `withholding_total` (stamped when a bill with withholding is approved) and
`paid_at`. A bill is now owed, aged, revalued and settled at its total less the withholding, so
paying the supplier the net settles it.

- **On `--store pg-columns`, add the columns before the API boots as `crossengin_app`.** Since
  ADR-0547 the compose's `column-schema` step does it on every `up` when `OPERATE_STORE=pg-columns`,
  so every later note that mentions `column-schema` describes what `docker compose up` already
  runs. A deployment that switched store by editing `--store` in the `api` command instead must move
  to the variable first (*The database roles*), or run the step by hand as below, then re-run
  `eraser-role` so the deletion role is granted the new tables; otherwise the boot refuses, naming the
  missing column. `--store pg` needs nothing.

  ```sh
  docker compose run --rm --no-deps \
    -e PGUSER="$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)" \
    -e PGPASSWORD="$(grep '^POSTGRES_PASSWORD=' .env | cut -d= -f2-)" \
    api node apps/operate-server/dist/bin/operate-server.js \
    column-schema --pack erp-core --grant-to crossengin_app
  ```

  `run` rather than `exec`, because the API container is the one refusing to start.
- **Bills approved before the upgrade carry no stamp**, so they still cannot settle at the net. Stamp
  them from their own posted ledger entry:

  ```sh
  docker compose exec api node apps/operate-server/dist/bin/operate-server.js \
    backfill-bill-withholding --pack erp-core --store pg --all-tenants --plan
  docker compose exec api node apps/operate-server/dist/bin/operate-server.js \
    backfill-bill-withholding --pack erp-core --store pg --all-tenants
  ```

  Use the pack and store the API serves (`OPERATE_PACK`, and `--store pg-columns` if that is it). `--plan` writes nothing. The run takes
  the withheld amount from the bill's `<bill_number>-GL` entry (never from today's tax rates), stamps
  it under the bill's row lock with one audit row, refuses a bill whose entry does not add up by name
  and carries on, and reports which bills are now covered by what was paid. It never marks a bill
  paid: an already-paid-at-the-net bill reads `now_covered`, and `mark_paid` will now accept it.
  A bill already carrying a figure its entry does not support (a key a client wrote into the
  document before the field was server-owned) is overwritten with the ledger's figure, and the report
  and the audit row name what was replaced. It exits 1 if any bill or tenant was refused; a re-run
  writes nothing it has already stamped. A tenant serving its own activated manifest is refused on
  every run.
- **Bills whose withholding you entered by manual journal**, as `GO-LIVE.md` advised before this
  change, carry no withholding line in their `-GL` entry, so the backfill leaves them unstamped and
  they are still owed the gross: such a bill cannot be marked paid and stays in the AP aging at the
  withheld amount. Nothing in this release stamps them, because the field is server-owned and an
  approved bill is locked, and re-entering one is not clean either: voiding a bill that has payments
  applied is refused `document_partly_settled` until they are refunded, so you would refund the
  supplier payment, void, re-enter the bill and pay again, and reverse your manual journal. List
  such bills before upgrading. `--allow-uncovered-settlement` lets them be marked paid, but it turns
  the settlement check off for every document, not just these (ADR-0466 open question 8).
- **A tenant's own manifest whose `Bill` (or `Invoice`) does not declare `withholding_total`** now
  refuses approving a withheld bill (or sending a withheld invoice) `409 withholding_unrecorded`.
  For a bill this replaces a posting that could never settle (accounts payable credited at the net
  while every reader owed the gross). For an invoice it is stricter than before on `--store pg`,
  where the stamp used to land as an undeclared key and the invoice settled at the net; on
  `--store pg-columns` the stamp was dropped and such an invoice could never settle. Declare the
  field on the override to keep sending withheld invoices.

### Upgrading to tax remittance posting (ADR-0467)

`TaxReturn` gains four fields — `credit_disposition`, which the preparer sets, and three the server
stamps (`remitted_at`, `remittance_entry_number`, `remittance_count`) — and a `reverse_payment`
transition from `paid` back to `filed`. Marking a return paid can now post its remittance
(debit tax payable, credit input tax, credit cash; a withholding return debits WHT payable), but
**only for a tenant that turns it on**. A tenant's own manifest gets the posting only when its
`TaxReturn` declares those fields and a `reverse_payment` transition from `paid` to `filed`, so a
posted remittance always has its undo; the `[tax-remittance]` boot line says which it is.

- **On `--store pg-columns`, the columns are added before the API boots as `crossengin_app`** by the
  compose's `column-schema` step on the next `docker compose up` (ADR-0547; four new columns and an
  index on `remittance_entry_number`). Only a deployment that edited `--store` in the command runs it
  by hand, as for ADR-0466 above. `--store pg` needs nothing.
- **Nothing changes for an existing tenant until its admin sets the mode.** The setting is
  `finance.taxRemittancePosting` (Settings → Finance & tax → Tax return remittance, or
  `PUT /v1/admin/settings` with `If-Match`): absent or `manual_journal` posts nothing, which is how
  every return behaved before; `on_mark_paid` posts. Only a **new** workspace, created by approving an access
  request, can get `on_mark_paid` without its admin: the approval's starter chart sets it when the
  workspace declares a default currency and holds no filed or amended return and no paid return
  without a recorded remittance. The console's *Create starter chart of accounts* on an existing
  workspace never sets it (`remittancePosting: skipped_existing_tenant`), because that workspace
  may be journalling its remittances by hand. Either report says which (`remittancePosting`).
- **Before switching an existing tenant to `on_mark_paid`**, deal with every return in `filed` or
  `amended` whose remittance you already posted by manual journal, as `GO-LIVE.md` advised before
  this change: either mark it paid first, while the mode is still `manual_journal` (which posts
  nothing), or reverse that manual journal. Otherwise marking it paid posts the remittance a second
  time. Returns already `paid` are not affected: switching the mode posts nothing for them.
- **The return's currency must be the tenant's default currency.** `TaxReturn.currency` defaults to
  `USD`, so a tenant whose `defaults.currency` is anything else must set `currency` on each return,
  or marking it paid is refused `409 tax_return_currency_not_functional`. A tenant with no default
  currency is refused `409 functional_currency_undeclared` until one is set.
- **What a refusal means.** Every refusal is raised before anything is written, so the return stays
  where it was. In `on_mark_paid` mode the figure, currency and overlap checks run when the return
  is **filed** (`file`, `refile`) as well as when it is marked paid, so most refusals arrive while
  the return can still be corrected. Refused at `file`, edit the return and file it again; refused
  at `mark_paid`, `amend` it, correct it and `refile`.

  | Code | Status | Remedy |
  | --- | --- | --- |
  | `tax_return_figures_invalid`, `tax_return_figures_disagree`, `tax_return_withholding_negative`, `tax_return_period_invalid` | 422 | Correct the return's figures or period. For VAT, GST and consumption tax `net_payable = output_tax − input_tax`; for sales tax `input_tax` is 0; for withholding the amount is `net_payable` and the other two are 0. |
  | `tax_return_type_unsupported` | 422 | This `return_type` has no remittance posting. Keep the tenant on `manual_journal` while such a return is filed and paid, and record its remittance by manual journal. |
  | `tax_return_credit_disposition_required` / `_unexpected` | 422 | A return whose `net_payable` is negative needs `credit_disposition` (`refund_received` or `carried_forward`); any other return must not carry one. |
  | `tax_return_period_overlaps` | 409 | Another filed, amended or paid return of the same type for the same jurisdiction covers part of this period. A supplementary payment for a paid period is a manual journal. |
  | `functional_currency_undeclared`, `tax_return_currency_not_functional` | 409 | See the currency bullet above. |
  | `tax_remittance_account_unresolved` | 409 | Set the `finance.*` account code the message names to an account that exists. |
  | `tax_remittance_routing_unsupported` | 409 | The tenant routes tax by jurisdiction (`taxAccountsByJurisdiction`) or by tax code (`gl_account_code`), which one remittance cannot clear per account. Keep this tenant on `manual_journal`. |
  | `tax_remittance_exceeds_ledger` | 409 | The return clears more from a tax account than it holds: check the figures against the books, or post what is missing first. |
  | `tax_ledger_unconverted` | 409 | A foreign-currency line on a tax account has no functional amount; correct it by manual journal. |
  | `tax_remittance_number_taken` | 409 | Another journal entry already carries the return's next `-REMIT-n` number (usually a manual journal numbered like one). Delete that entry if it is still a draft; a posted entry keeps its number, so instead switch the tenant to `manual_journal`, mark the return paid, and journal its remittance by hand. |
  | `posting_ambiguous` | 409 | More than one journal entry carries the remittance's number, or more than one return names one entry, so which is meant is not established. Delete the duplicate drafts, or renumber them while they are drafts, before trying again. |
  | `tax_remittance_already_reversed` | 409 | On `reverse_payment`: the return's remittance entry is already reversed. The journal entry's own `reverse` is refused for a paid return's entry, so this means the entry was reversed outside this server. No route moves such a return out of `paid`; record any correction by manual journal. |
  | `tax_remittance_reverse_via_return` | 409 | Reverse a posted remittance with the return's `reverse_payment`, not with the journal entry's own `reverse`. |
  | `tax_remittance_reinstate_via_return` | 409 | That entry reverses a return's remittance. Record the payment again with the return's `mark_paid`, which posts a new remittance entry, rather than reversing the reversal. |
  | `tax_remittance_paid_outside_posting` | 409 | On `reverse_payment`: the return was marked paid with nothing posted here, so its remittance was a manual journal. Switch the tenant to `manual_journal`, reverse the return, and reverse that journal by hand. |
  | `period_locked` | 422 | The remittance posts into today's fiscal period, and that period is closed or locked. Reopen it, or mark the return paid once an open period covers today. |
  | `read_ceiling_exceeded` | 500 | A read the posting depends on (overlapping returns, tax codes, or a tax account's lines) exceeded its bound, so nothing was written. No setting raises the bound; keep this tenant on `manual_journal`. |

- **`reverse_payment` corrects a remittance recorded in error**: it posts the mirror entry
  (`…-REMIT-1-REV`), clears `remitted_at` and `remittance_entry_number`, and leaves the return
  `filed`, so the next `mark_paid` posts `…-REMIT-2`. A real additional payment for a period already
  paid is still a manual journal.
- **Rolling the binary back is not safe for settings**, for the reason given under ADR-0465: an
  older binary refuses a finance document carrying `taxRemittancePosting` and reads every finance
  setting as empty. Remove the key before rolling back.

### Upgrading to payment allocation checks (ADR-0468)

A completed payment now counts toward a document, and may name it, only when its amount is
positive, it names exactly one document, and its direction posts to that document's control
account: an **inbound** payment settles an invoice (it clears accounts receivable), an **outbound**
one settles a bill (it clears accounts payable). Before this change a payment could settle a
document its own posting never touched — an outbound payment naming an invoice marked it paid with
the receivable still on the ledger — and every such entry balanced, so nothing reported it. There is
no schema change and no flag; the `[payment-allocation]` boot line says whether the check is
mounted. `--allow-uncovered-settlement` does not waive it.

- **What is refused** (all `422`, on create, on an update that changes `direction`, `amount`,
  `currency`, `invoice_id` or `bill_id`, and on `complete`):

  | Code | Means |
  |---|---|
  | `payment_names_several_documents` | The payment names both `invoice_id` and `bill_id`. Record a separate payment for each. |
  | `payment_direction_mismatch` | An outbound payment (or one with no direction) names an invoice, or an inbound one names a bill — or the tenant's `Payment` cannot hold `inbound` at all, so no payment may name an invoice. |
  | `payment_amount_negative` | The amount is below zero. To take money back, refund the payment it reverses. |
  | `payment_currency_mismatch` | The payment is in a different currency from the document it names. The settlement posting clears the control account in the *payment's* currency, so a USD payment naming a EUR invoice marked it paid while its EUR receivable stayed open. Record it in the document's currency. |

  On `complete` the sentence ends *"— correct it by an update before completing it"*: a pending
  payment can still be edited. A zero amount is allowed and posts nothing.
- **Nothing stored is rewritten.** A completed payment already in one of these shapes stays as it
  is, and stays locked (`payment_locked`) like any completed payment. It is simply no longer counted
  toward a document it could not have settled.
- **Figures on open documents move at upgrade.** The aging report, the settlement coverage check, the
  bill-void check and the period-close FX revaluation all read the same sum of applied payments, and
  that sum now leaves out a wrong-direction row, the other side of a row naming both documents, and
  any negative row. Each open document's outstanding figure now matches what that document's own
  postings carried: one a wrong-direction or both-documents row was counted against shows **more**
  outstanding than before, and one a negative row was counted against shows **less**.
- **A legacy row whose posting hit the other control account now applies to no document.** An
  outbound payment that named an invoice debited accounts payable, so it shows up as unapplied cash on
  accounts payable; an inbound one that named a bill credited accounts receivable. Until it is
  refunded the aging total and the period-close FX revaluation for that control account differ from
  its ledger balance by its amount — and where such a row sits beside a row naming both documents, a
  document's aging can move further from the control-account balance rather than closer. The refund
  in the next bullet closes this too.
- **A document a negative row held short can now be fully covered and still open.** A document is
  marked paid only when a payment completes, so an invoice that a stored negative row kept below its
  total before the upgrade can read `sent` or `overdue` (a bill `approved` or `overdue`) with nothing
  outstanding. Nothing reopens or closes it automatically, and the overdue job will still move such an
  invoice to `overdue`. Settle it with `mark_paid`, which the settlement coverage check now admits —
  on `erp-core` that is the invoice's or bill's ordinary write grant — or leave it for the next
  payment.
- **A cross-currency row stored before the upgrade is still counted at face value.** The applied sum
  cannot see a document's currency, so a completed payment in another currency than the document it
  names keeps the document paid while its receivable or payable stays open in the document's
  currency. The remedy is the refund below, as for the other shapes.
- **A paid foreign-currency document can keep a cent of functional balance.** Each instalment clears
  the conversion of the running applied total less the conversion before it, which telescopes to
  exactly what was booked only when every instalment saw the same running total. Where a legacy
  negative or wrong-direction row sits ahead of an instalment completed before the upgrade, and later
  instalments complete after it, the functional control account can be left ±0.01 once the document
  is paid. Clear it with a manual journal.
- **A document already marked paid by such a row stays paid.** The upgrade does not reopen it. The
  remedy is to **refund the payment** (which posts the reversal of its settlement entry and reopens
  every document it was counted against) and **record it again** in the right shape. On `erp-core`
  the `refund` transition is granted to `erp_admin`, `ap_clerk` and `controller` — **not** to
  `erp_accountant`, who can create and complete payments — so an accountant who finds one needs one
  of those roles to undo it.
- **Paying out a customer's credit balance has no correct payment shape yet.** Refund-and-re-record
  covers an overpayment and a mis-sided row; it does not cover money returned against a credit note.
  A credit-note invoice is settled by inbound money like any invoice, so an outbound payment naming
  it is now refused, an outbound payment naming nothing posts to accounts payable, and an inbound one
  posts cash in, the opposite of a payout. Record such a payout as a manual journal (accounts
  receivable debit, cash credit) and leave the credit note open, and refund any payment that was
  recorded against it the old way.

- **To find the completed payments already in one of these shapes**, run the read-only query for
  your store as the database owner, from `deploy/`:
  `docker compose exec db psql -U "$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)" -d "$(grep '^POSTGRES_DB=' .env | cut -d= -f2-)"`
  (the host shell does not hold those two names, so they are read out of `.env`). Each row is a
  tenant and a payment to refund and record again; an empty result means there is nothing to do.
  Both were run against a database holding every shape, written by the previous release, and listed
  exactly those rows — and nothing once they were refunded.

  `--store pg` (the shipped default):

  ```sql
  SELECT p.tenant_id, p.record_id, p.document->>'payment_number' AS payment_number
  FROM meta.operate_entity_records p
  LEFT JOIN meta.operate_entity_records d
    ON d.tenant_id = p.tenant_id AND d.entity IN ('Invoice', 'Bill')
   AND d.record_id = coalesce(nullif(p.document->>'invoice_id', ''), nullif(p.document->>'bill_id', ''))
  WHERE p.entity = 'Payment' AND p.document->>'state' = 'completed'
    AND (   (coalesce(p.document->>'invoice_id', '') <> '' AND coalesce(p.document->>'bill_id', '') <> '')
         OR (coalesce(p.document->>'invoice_id', '') <> '' AND coalesce(p.document->>'direction', '') <> 'inbound')
         OR (coalesce(p.document->>'bill_id', '') <> '' AND p.document->>'direction' = 'inbound')
         OR p.document->>'amount' LIKE '-%'
         OR upper(d.document->>'currency') <> upper(p.document->>'currency'))
  ORDER BY 1, 3;
  ```

  `--store pg-columns` (with `--schema` other than `public`, change the three table names):

  ```sql
  SELECT p.tenant_id, p.id, p.payment_number
  FROM public.payment p
  LEFT JOIN public.invoice i ON i.tenant_id = p.tenant_id AND i.id = p.invoice_id
  LEFT JOIN public.bill b ON b.tenant_id = p.tenant_id AND b.id = p.bill_id
  WHERE p.state = 'completed'
    AND (   (p.invoice_id IS NOT NULL AND p.bill_id IS NOT NULL)
         OR (p.invoice_id IS NOT NULL AND p.direction IS DISTINCT FROM 'inbound')
         OR (p.bill_id IS NOT NULL AND p.direction = 'inbound')
         OR p.amount < 0
         OR upper(coalesce(i.currency, b.currency)) <> upper(p.currency))
  ORDER BY 1, 3;
  ```

### Upgrading to stock tracking and sample custody (ADR-0522)

`StockMovement` gains `lot_number`, `expiry_date`, `serial_numbers`, `transfer_out_movement_id`,
`destination_warehouse_id`, `recipient_reference`, `responsible_employee_id` and
`witness_employee_id`, and two movement types, `sample_disbursement` and `destruction`. `Item` gains
`expiry_tracked`, and `Warehouse` gains the `field_custody` type and `custodian_employee_id`.

- **On `--store pg-columns`, the compose's `column-schema` step adds the columns as the database owner
  on the next `docker compose up`, before the upgraded API boots** (ADR-0547): ten new columns, one of
  them `NOT NULL DEFAULT false`, which existing items are filled with. Only a deployment that edited
  `--store` in the command runs it by hand, as for ADR-0466 above; until it has run the boot refuses,
  naming each missing column.
  `--store pg` needs nothing, and neither store needs anything for the new movement and warehouse
  types (entity tables carry no enum CHECK).
- **A movement of a lot- or serial-tracked item must now name its lot or serials**, and an
  `expiry_tracked` item's must name its expiry. A client that wrote such movements without them is
  refused by name (`stock_lot_required`, `stock_serials_required`, `stock_expiry_required`). The
  work-order completion job writes no lot, so it now fails on a tracked item, and the failure notice
  says so. Items with `tracking: none` are unaffected.
- **Disbursements and destructions post when the item has a standard cost**: Dr
  `sampleDisbursementAccountCode` (else the operating expense code) or Dr
  `inventoryWriteOffAccountCode` (else the inventory variance code), Cr inventory. To give an existing
  workspace the new 5200 Inventory write-offs account and point both settings, run the starter chart
  again (Platform → tenant → **Starter chart**), or set the two codes under Settings → Finance.
- **Before a rollback**, remove `sampleDisbursementAccountCode` and `inventoryWriteOffAccountCode` from
  the tenant settings: the older binary's finance settings are strict and refuse the whole document.

### Upgrading to statement balances and opening stock (ADR-0594)

Two new entities, `BankStatementBalance` and `InventoryOpeningBalance`, and a finance setting,
`openingBalanceEquityAccountCode`.

- **On `--store pg-columns`, the compose's `column-schema` step creates the two tables as the owner on
  the next `docker compose up`** (ADR-0547); only a deployment that edited `--store` in the command
  runs it by hand. On `--store pg`, the `document-indexes` step builds their unique indexes (one
  balance per statement reference and bank account, one opening value per item and warehouse).
- Statements imported before the upgrade have no recorded balance; import the statement file again
  to record it, which adds no line twice.
- **Before a rollback**, remove `openingBalanceEquityAccountCode` from the tenant settings: the older
  binary's finance settings are strict and refuse the whole document.

### Upgrading to three-decimal currencies (ADR-0528)

Every money amount is now stored to three decimals and rounded to its **own** currency's ISO 4217
minor unit: a fils for KWD, BHD, OMR, JOD, IQD, LYD and TND, a cent for USD, EUR, AED or SAR, a whole
yen for JPY. The 53 money fields of the packs widen from `decimal(p, 2)` to `decimal(p + 1, 3)`.

- **On `--store pg-columns`, the compose's `column-schema` step widens the money columns as the
  database owner on the upgrade's `docker compose up`, before the upgraded API boots** (ADR-0547). It
  runs `ALTER COLUMN … TYPE NUMERIC(p + 1, 3)`, which keeps every value and cannot fail on any row, but
  rewrites each money table under an `ACCESS EXCLUSIVE` lock for as long as that takes, so run that
  `up` in a quiet window. A deployment that edited `--store` in the command runs the step by hand, as
  for ADR-0466 above. Until it has run, the boot refuses, naming each column
  (`NumericColumnsNarrowerThanPlanned`): serving a `NUMERIC(p, 2)` column would round a fils to
  a cent on every write, silently. A tenant serving its own activated manifest has its own schema
  widened by the per-tenant applier on its next activation or boot. `--store pg` needs nothing.
- **Every money field in an API response gains a third decimal**: `"100.50"` reads `"100.500"`. The
  value is the same; a client comparing amounts as strings must compare them as decimals. The OpenAPI
  document marks each such field `x-crossengin-money`, and the console formats it at its currency's
  own places.
- **An amount finer than its currency is refused, not rounded**: a USD amount of `10.005` or a JPY
  amount of `100.5` is `422 amount_finer_than_currency`. A stored JPY document carrying a fractional
  yen will refuse to post or be edited until the amount is corrected; on `--store pg-columns` find
  them with `SELECT id FROM public.invoice WHERE currency = 'JPY' AND total <> trunc(total)` (and
  likewise for bills and payments).
- **A `Currency` row must state ISO's decimal places.** Creating `KWD` with `decimal_places: 2`, or
  changing an existing row's places away from ISO, is `422 currency_precision_mismatch`; an existing
  row that disagrees is left alone and ignored — the platform rounds by ISO, not by the row.
- **A three-decimal functional currency needs no other setting**: set `defaults.currency` in Settings
  to `KWD` (or BHD, OMR, JOD). The starter chart is currency-agnostic. The ECB does not quote the Gulf
  dinars, so `--fx-rates-source ecb` reports them as unquoted and their rates are entered by hand.
- **Before a rollback on `--store pg-columns`**: the older binary plans `NUMERIC(p, 2)` and will not
  narrow a column, and narrowing it by hand is lossy once a fils is stored, so take a dump before
  upgrading.

### Upgrading to corrected collection paths and conditional settings saves (ADR-0546, ADR-0553)

Nothing to run on the server; a script that writes settings must change (below). Five collections
are now served under their correct English plural and still answer at the old spelling, as a
deprecated alias of the same operation (same handler, grants and audit), with a `Deprecation` header
on every success: `/v1/currencies` (was `/v1/currencys`),
`/v1/journal-entries` (`journal-entrys`), `/v1/opportunities` (`opportunitys`),
`/v1/bills-of-materials` (`bill-of-materialss`) and, on a pharma company, `/v1/track-trace-parties`
(`track-trace-partys`). Move integrations to the new paths; `/v1/meta/openapi` lists the old ones as
`deprecated`.

`GET /v1/admin/settings` answers an `ETag`. A `PUT` that sends it back in `If-Match` is refused
with **412 `settings_changed`** — nothing written — when the settings changed since that read, which
is what the console sends.

**A `PUT` must now send `If-Match` (ADR-0553).** One with no `If-Match` is refused with **428
`if_match_required`** and writes nothing, because a whole-document replacement built from no read is
exactly the save that erases another administrator's change or the starter chart's account codes.
A script that writes settings sends one of two things:

- **the `ETag` it read** — the safe form: read, edit, write back conditionally, and on a 412 read
  again and redo the edit:

  ```bash
  ETAG=$(curl -sS -D - -o settings.json -H "authorization: Bearer $TOKEN" \
    https://api.$DOMAIN/v1/admin/settings | awk 'tolower($1)=="etag:"{print $2}' | tr -d '\r')
  # … edit settings.json …
  curl -sS -X PUT https://api.$DOMAIN/v1/admin/settings -H "authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' -H "if-match: $ETAG" --data-binary @settings.json
  ```

- **`If-Match: *`** — an explicit unconditional replacement, for a script that really does own the
  whole document (it then erases whatever another administrator changed, as a bare `PUT` used to).

A malformed `If-Match` is **400 `invalid_if_match`**. `/v1/meta/openapi` declares the 400s, the 412
and the 428 on `admin.settings.update`. The console sends its tag already and needs nothing.

### Upgrading to SAML encrypted assertions and Single Logout (ADR-0581) with a provider configured

`meta.tenant_saml_providers` gained eight nullable columns and two table CHECKs
(`tenant_saml_providers_sp_key_pairs_check`, `tenant_saml_providers_encryption_needs_key_check`).
Both CHECKs name only those new columns.

**Upgrading straight from a version before ADR-0581 to this one (ADR-0609) or later needs nothing
by hand**: `migrate` adds the columns and then both CHECKs in the same run, even where some company
had configured a SAML provider. A new table CHECK over nothing but columns the same plan adds is
planned on a populated table, because every row then holds those columns' defaults or NULL and the
step counts the rows that break it before it adds the constraint (ADR-0609).

**A deployment that already ran `migrate` from a version between ADR-0581 and ADR-0609, with a
SAML provider configured, still lacks both CHECKs**: the columns exist by now, so a later plan
cannot tell that their only values are what the earlier `ADD COLUMN` wrote, and it reports both as
`constraint_widening_unproven` rather than deciding what the deployment accepts (ADR-0363). The
migration upgrade test found this by seeding that table (ADR-0596). Run this once as the owner:

```sql
BEGIN;
ALTER TABLE "meta"."tenant_saml_providers" ADD CONSTRAINT "tenant_saml_providers_sp_key_pairs_check" CHECK ((sp_signing_certificate IS NULL) = (sp_signing_key_sealed IS NULL) AND (sp_encryption_certificate IS NULL) = (sp_encryption_key_sealed IS NULL) AND (sp_previous_encryption_certificate IS NULL) = (sp_previous_encryption_key_sealed IS NULL) AND (sp_signing_certificate IS NULL) = (sp_encryption_certificate IS NULL) AND (sp_keys_generated_at IS NULL) = (sp_signing_certificate IS NULL) AND (sp_previous_encryption_certificate IS NULL OR sp_encryption_certificate IS NOT NULL));
ALTER TABLE "meta"."tenant_saml_providers" ADD CONSTRAINT "tenant_saml_providers_encryption_needs_key_check" CHECK (NOT require_encrypted_assertions OR sp_encryption_key_sealed IS NOT NULL);
COMMIT;
```

`crossengin apply --plan` names both while they are owed. Run it before anyone generates the new
service-provider keys, while every row still holds none: the two CHECKs then cannot refuse it, and
they are what stops a key being stored without its certificate. If either `ALTER` refuses, a row
already holds a key without its certificate; the plan's `constraint_violated_by_existing_rows` line
gives the query that finds it.

### Upgrading to rotatable cursor keys (ADR-0612)

Two behaviour changes on a deployment that sets `CURSOR_ENCRYPTION_SECRET`, and none on one that
does not.

- **Cursors are issued in a new envelope.** A `nextCursor` now starts `s2.<generation>.` where it
  started `s1.`. A client that treats the cursor as an opaque string, which is the contract, sees no
  difference. Cursors issued before the upgrade (`s1.`) are still opened, as generation 1, so a walk
  that spans the upgrade carries on.
- **An unsealed (plaintext) cursor is refused.** Before, a sealed deployment still opened a legacy
  base64url-JSON cursor so that turning sealing on did not break walks in flight. It now answers
  **400 `cursor_plaintext_refused`**. The only clients that can hold one are walks started before
  the secret was first set and clients that build cursors by hand; both start the walk again with no
  cursor. If you are turning `CURSOR_ENCRYPTION_SECRET` on for the first time on a busy deployment,
  pass `--accept-plaintext-cursors` for a day and then remove it. The `[cursor] cursor key ring:`
  boot line says which is in force.

No schema change; `migrate` has nothing to do.

### Upgrading to v6 deletion proofs (ADR-0663)

`meta.tenant_tombstones` gains a nullable `object_storage_coverage` column and its `proof_version`
CHECK widens to admit `'v6'`; `migrate` plans both, on a populated table too, because the new CHECK
admits everything the old one did. Until it has run, an API with `--deletion-capability` declared
refuses to start and prints the `ALTER`. A deletion signs `v6` only when object storage is declared
`erases` and configured; every other deletion signs `v5` as before, and stored proofs are unchanged.
If `OBJECT_STORAGE_PREVIOUS_BUCKETS` or `OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES` is set, give the key list
and versioning rights (and delete rights) on those locations before the next deletion, or it is refused
`object_storage_unreachable`.

### Upgrading to member erasure and v5 deletion proofs (ADR-0610)

A company deletion now also deletes (or, where an audit record still names them, anonymises) the
people whose only membership was in that company, retires the company row inside its own
transaction, and signs a `v5` proof naming every table it examined and retained. Three things move:

- `meta.tenant_tombstones` gains a nullable `erasure_coverage` column, which `migrate` adds, and its
  `proof_version` CHECK widens to admit `'v5'`, which `migrate` also plans (the new CHECK admits
  everything the old one did). Until it has run, an API with `--deletion-capability` declared
  refuses to start and prints the `ALTER`, rather than letting the proof's `INSERT` fail inside a
  deletion.
- The deletion role needs new column grants (`UPDATE (status, updated_at)` on `meta.tenants`, a
  narrow `SELECT`, `UPDATE` and `DELETE` on `meta.users`, and `SELECT (user_id), DELETE` on
  `meta.user_phone_verifications`). `eraser-role` grants them on the next `up`; a deletion that
  runs before that is refused `table_privilege_missing` with nothing destroyed, and released for
  retry.
- A deployment that served `--store pg-columns` and now serves `--store pg` has its old entity
  tables in `public` censused: a deletion is refused `boot_schema_table_undeclared` while they hold
  rows nothing erases. Serve `pg-columns` again, or move and drop those tables.

### Upgrading to a job run's due time (ADR-0611)

`meta.job_runs` gained `due_at`, the instant a run becomes claimable, and `started_at` now means
the instant its handler last began (empty until then). `migrate` does this by itself, on a populated
table too: it adds `due_at`, copies each existing row's `started_at` into it, then sets its default
and `NOT NULL`, in one guarded step that holds an `ACCESS EXCLUSIVE` lock on `meta.job_runs` for the
copy; it then drops `started_at`'s default and `NOT NULL` and rebuilds `idx_job_runs_due` on
`due_at`. On a large queue, run it in a quiet minute: job producers and workers wait on that lock.
Rows written before the upgrade keep their old `started_at`, which is their due time, not a handler
start. A `migrate` run as a role that row security confines reports the step with its SQL instead of
running it; run that SQL once as the owner.

### Upgrading to receivable reversals of end-of-service awards (ADR-0635)

Reversing a **paid** end-of-service settlement now needs one more fact: whether the leaver has paid
the award back. Set `reversal_recovery` on the paid settlement before asking for the reversal:
`receivable` (they have not; the reversal debits the employee receivable, and the payment entry
stays posted because the money did leave the bank) or `repaid` (it is back in the account it was paid
from; the reversal debits cash, as before). A request without it is refused
`422 payroll_reversal_recovery_unset`. A reversal already requested before the upgrade is refused the
same way when someone tries to carry it out: withdraw it, set the recovery, and ask again.

The receivable is a new finance setting, `payrollEmployeeReceivableAccountCode`. A new workspace's
starter chart (version `2026-12-7`, which also adds account 1050 for ADR-0639) gives it account 1150 *Amounts owed by employees*; rerunning the
starter chart on an existing workspace adds only that account and fills the setting if it is unset.
Until it is set, a `receivable` reversal is refused `422 payroll_account_unset` naming the setting,
and nothing is written. When the leaver later repays, record it as an ordinary journal entry
(Dr cash, Cr 1150).

An employee's own payslip is now also withheld when their sign-in's email has stopped being the
employee's work or personal email (an identity provider renamed them through SCIM): the employee gets
`403 payroll_user_link_stale` and payroll staff are unaffected. Update the employee's email, or the
payroll profile's sign-in, to show it again.

### Upgrading to card payments through the gateway clearing account (ADR-0649)

`finance.paymentGatewayClearingAccountCode` used to be read by one posting, a card dispute's fee
(ADR-0639). It now also decides where a **card** payment's money goes when the payment completes:
into that clearing account instead of cash, because a card processor pays out days later and in one
lump. The money moves from clearing to cash when the gateway says it was paid out — the
payment-gateway sync records the Stripe payout id (or `adyen-batch-<n>` for an Adyen settlement batch
that carries its `MerchantPayout` row) in the payment's new `payout_reference` field, and setting that
field posts a `-BANK` entry moving the payment's cash out of clearing. A refund or lost dispute
afterwards no longer reverses both entries since ADR-0658: see the next section. A company that leaves the setting unset sees no change, and the sync then reads no payouts at all.

What a company that **already set it** (for dispute fees) should know before upgrading:

- Every card payment completed from now on, including one a person records by hand, waits in
  clearing until its payout is known. For a card payment the sync did not record, a person records
  the payout by setting `payout_reference` on the completed payment (the one field a completed
  payment still accepts beside its bank line), or matches it to a bank statement line, which moves
  the money to that bank account's ledger account (or cash, when the bank account names none).
- Payments completed before the upgrade stay where they were posted (cash); recording a payout on
  one moves nothing, because nothing of it is in clearing.
- Stripe payouts are read only for automatic payouts, which are the ones Stripe ties to the charges
  they contain. A manual payout is named in the run's output (`payout_manual_not_traced:<po_…>`) and
  its payments stay in clearing until a person records it. A payout that is `pending` or `in_transit`
  holds the payout watermark until it is paid. An Adyen batch with no `MerchantPayout` row (its
  balance carried to the next batch) is named (`adyen_batch_without_payout:<n>`) and its payments stay
  in clearing.
- A Stripe dispute won after it was lost now also returns the dispute fee booked at the loss, in its
  own `[gateway-dispute-fee-return:…]` journal entry, once.

The new columns (`meta.tenant_payment_gateways.payouts_synced_through`, three on
`meta.payment_gateway_disputes`) are added by `crossengin apply` with no manual SQL; on
`--store pg-columns` run `column-schema` for `Payment.payout_reference`, as the compose order does.

### Upgrading to payouts that follow refunds and failures (ADR-0658)

For a company with `finance.paymentGatewayClearingAccountCode` set, four things change:

- **A refund or lost dispute after the payout stays out of cash until the payout that took it.** The
  card processor takes a refund from its balance and pays the company that much less later, so the
  ERP now leaves the cash the payout moved where it is and reverses the settlement into the clearing
  account, which reads negative (owed to the processor) until the payout that deducted the refund is
  traced. That sets the refunded payment's new `refund_payout_reference` field and posts a `-BANK-n`
  entry moving the refund out of cash. A part refund's replacement payment no longer copies the
  charge's payout: it waits in clearing and leaves with that same payout. A refund on a payment that
  was never paid out is netted, as before. A refund recorded by a person rather than the sync on a
  paid-out card payment also stays in clearing: set `refund_payout_reference` on the refunded payment
  to the payout that deducted it.
- **A Stripe payout that fails after it was paid is undone.** Payouts created up to 14 days before
  the payout watermark are read again; one now `failed` or `canceled` has `payout_reference` (and
  `refund_payout_reference`) cleared on every payment naming it, which moves their money back to
  clearing, and the later payout whose `payout_failure` balance transaction names it marks them again.
  A completed payment's `payout_reference` may now be cleared as well as filled once; changing it from
  one payout to another still needs clearing it first.
- **A charge a payout carried before the ERP recorded it is marked when it is recorded.** Such items,
  and refunds or disputes a payout deducted before the ERP applied them, are kept on the gateway
  connection (`meta.tenant_payment_gateways.payout_items_pending`, at most 1000, dropped after 180
  days, counted in the run's output as `payout_items_pending` / `_resolved` / `_expired` /
  `_dropped`) and looked at on every run. A payment a person records is marked on the next run.
- **An Adyen batch with no payout row is traced through the batch that paid its balance out**, when
  the settlement details report carries the optional `Modification Merchant Reference` column (Adyen
  writes `Balancetransfer from batch <n>` there). Add the column to the report in Adyen's Customer
  Area; without it such a batch is still named (`adyen_batch_without_payout:<n>`). A batch whose
  payout carries an earlier batch that cannot be downloaded holds the batch cursor before it.

The new column is added by `crossengin apply` with no manual SQL; on `--store pg-columns` run
`column-schema` for `Payment.refund_payout_reference`, as the compose order does. Cash read before
the upgrade is not restated: a refund reversed under ADR-0649 stays out of cash as it was posted.

**Finding payments recorded on a refunded card reference.** Since ADR-0639 a live payment may not
carry the reference of a refunded card payment (`409 payment_reference_refunded`). Payments written
that way before then are still there. List them, read-only, as the serving role:

```sh
docker compose exec api node apps/operate-server/dist/bin/operate-server.js \
  card-reference-survey --pack "$OPERATE_PACK" --store "$OPERATE_STORE" --all-tenants
```

It changes nothing; each finding names the payment and the refunded one whose reference it carries,
for finance to fail, refund or keep. Exit status 1 means something was found or not read.

**Rolling upgrades and the re-sync button.** Since ADR-0639 a re-sync is refused
`409 payment_gateway_sync_not_running` when no replica's job worker has written a heartbeat recently.
Replicas still running a binary from before ADR-0639 run the sync but write no heartbeat, so during a
rolling upgrade a re-sync asked of an upgraded replica that runs no worker of its own can be refused
even though an older replica is syncing. It clears once every replica runs the new binary; until then,
ask again later or ask a replica that runs the worker. Nothing is lost: the scheduled sync still runs.

### Before an upgrade that changes the schema

- **Take a dump, because there is no down-migration.** That is a property of how `migrate` works
  rather than a missing feature: it does not replay numbered migration files, it compares the live
  schema with the catalog the new binary carries and applies the difference (ADR-0290). The plan is
  computed at run time from what the database holds, so there is no stored step whose inverse could
  be written, and the one rollback that is always correct is the database as it was before. Run the
  ad-hoc dump above **before** `up -d --build`, check it finished
  (`tail -5 <file> | grep -q 'PostgreSQL database dump complete' && echo complete` — not `tail -1`,
  which on PG 16.15 is a blank line under a `\unrestrict` line), and keep it until the new
  version has served for a while. Rolling back is: the previous checkout, the dump restored into an
  empty `db-data` volume, `up -d --build`.
- **See the plan first.** `docker compose build migrate && docker compose run --rm migrate node
  apps/architect-cli/dist/bin/crossengin.js apply --plan` prints what the new version would run and
  runs none of it. It is safe beside live traffic: it reads the catalog, and the probe that asks
  Postgres how it renders a declared expression works on a session-private copy of each table, so it
  takes no lock a writer or a reader waits behind. (Before this, every plan and every `drift` added
  a `NOT VALID` constraint to the real table, which takes the strongest lock there is — measured on
  PG 16, a plain `SELECT` on `meta.audit_log` waited 6 s behind a plan.)
- **Every change to the catalog is upgrade-tested before it merges** (ADR-0588). CI's
  `migration-upgrade` job applies the previous main's catalog with its own CLI, writes rows into it
  (`deploy/migration-upgrade-seed.sql` by hand, then `deploy/migration-upgrade-seed.mjs` one row in
  every other catalogued table it can fill, naming each one it skips and why — ADR-0596), runs this
  version's `apply`, and fails unless the re-plan is empty — nothing left to apply, nothing it could
  not compare, and no unreconciled difference that `deploy/migration-upgrade-allowed.txt` does not
  name and explain — and every seeded row is still there, column for column. Since ADR-0609 it also
  creates `--store pg-columns`' entity tables in `public` and a company's own schema for a second
  tenant with the previous main's column-store code (what `column-schema` runs), seeds both
  tenants' rows, migrates both schemas with this version's, and compares every table per tenant, so a row moved from one
  company to another or a company schema the upgrade broke fails by name. To rehearse your own jump, from a
  checkout of the new version: `bash deploy/ci-migration-upgrade.sh <the commit you run today>`
  (as an ordinary user, with Postgres server binaries installed; it starts a throwaway cluster on a
  private socket; from a version older than the pharmaceutical pack, ADR-0533, set
  `MIGRATION_COMPANY_PACK=erp-retail` for the company schema). It proves the path on seeded rows, not on yours — the dump above is still the
  rollback.
- **It runs beside the API that is still serving.** Each schema statement waits at most **5 s** for
  its table's lock, is retried twice after 1 s and 2 s, and may then run for at most **10 minutes**
  holding it. Without the first bound a statement queued behind one long-running read holds its
  place in that table's lock queue and every query arriving after it waits too — measured, the same
  6 s. A statement that gives up changed nothing; `migrate` then exits 1 naming the table, and
  compose does not start the new `api`. Run `docker compose up -d` again when that table is quieter.
  `--lock-timeout-ms 0` restores waiting indefinitely and `--statement-timeout-ms 0` removes the run
  cap; both go on the `migrate` command, and neither is a default because each trades a failed
  upgrade for an outage.
- **An index added to a table that holds rows is built `CONCURRENTLY`**, outside any transaction,
  so writes continue while it builds. If such a build fails it leaves an invalid index Postgres uses
  for nothing; the next `migrate` drops and rebuilds it, concurrently too. An index whose
  *definition* changed is still replaced in one transaction, which blocks writes to that table for
  the length of the build — bounded by the statement timeout, and named in the plan as
  `replace_index`. The `document-indexes` step is separate and builds its indexes non-concurrently
  on purpose — `ensureDocumentUniqueIndexes` in `operate-runtime-pg` says why: `IF NOT EXISTS`
  would accept a failed concurrent build's invalid index as present. Its *lookup* indexes (the
  manifest's declared ones) are the exception and are built `CONCURRENTLY`: a lookup index that
  failed is found invalid by the next run and rebuilt, rather than trusted.

### If a credential was committed

- **Rotate it first.** Revoke the key at its provider and change the password in Postgres and in
  `.env`; anyone who cloned or fetched the branch already holds the old value, and nothing done to
  the repository takes it back.
- **Rewriting history is a separate decision.** It shortens how long the value is easy to find; it
  does not unpublish it, so it never substitutes for rotation, and it rewrites every clone's history.
- **The scanner only prevents the next one.** `packages/testing/src/strategy/secret-values.ts` runs
  in the pre-commit hook and in CI and refuses a key-shaped value in any tracked file, or a literal
  value for a secret-named variable in an env or YAML file. It reads files the index holds — a staged
  `.env` included — and never an untracked one, and it cannot see what is already in history.

### Rotating the audit-chain key

`AUDIT_CHAIN_SIGNING_KEY` can be replaced, and one step cannot be skipped: **the old key's public
half has to stay trusted**. Verification checks every chain entry and every checkpoint against a
pinned trust set — the public half derived from the current seed plus every key listed in
`AUDIT_CHAIN_TRUSTED_PUBLIC_KEYS` (ADR-0437). The key registry is no longer consulted, so a key you
rotated away from is trusted only if you list it. Leave it out and every entry the old key signed
reads `untrusted_key`, the integrity proof answers **compromised**, and with an escalation policy
that pages somebody — about a chain nothing tampered with.

1. **Record the current public half before you change anything.** It is derived from the seed, so
   it is not in `.env`; this prints it, reading the seed on stdin rather than argv:

   ```sh
   grep '^AUDIT_CHAIN_SIGNING_KEY=' .env | cut -d= -f2- | docker compose exec -T api node -e '
     const c = require("node:crypto"); let s = "";
     process.stdin.on("data", (d) => (s += d)).on("end", () => {
       const k = c.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"),
         Buffer.from(s.trim(), "base64")]), format: "der", type: "pkcs8" });
       console.log(c.createPublicKey(k).export({ format: "der", type: "spki" }).subarray(12).toString("base64"));
     });'
   ```

2. Generate a new seed exactly as `.env.example` says, and set `AUDIT_CHAIN_SIGNING_KEY` to it.
3. Set `AUDIT_CHAIN_TRUSTED_PUBLIC_KEYS` to the public half from step 1 (comma- or space-separated
   if you are carrying several), and `docker compose up -d api`.
4. Read the boot line: `chain trust: pinned to 2 key(s) […] (1 from AUDIT_CHAIN_TRUSTED_PUBLIC_KEYS)`.
   **Keep the old key listed for good** — the entries it signed are permanent, so its public half is
   needed for as long as they are verified. It is public material, so listing it discloses nothing.

The hourly proof folds only the suffix after a signed checkpoint, so an old entry is re-read only on
a full fold. `--integrity-proof-full-every <n>` sets how often that happens (every *n*th pass per
scope, default 24 — a day at the hourly interval), and the first pass after boot is a full fold
too, which is why a rotation that forgot step 3 is reported within one pass of the restart and not
at the next scheduled full fold. `0` turns both off — no first-pass fold and no periodic one. A
forgotten step 3 is still reported on the first pass for any scope holding a checkpoint the old
key signed, because every pass checks every checkpoint's signature (ADR-0437); what `0` gives up is
re-reading the old entries themselves. `verify-chain` folds in full by default.

### Rotating the column secret

`COLUMN_ENCRYPTION_SECRET` can be rotated **only in envelope mode** (`--column-key-mode envelope`).
There a row's column key is a stored data key wrapped by a key-encryption key derived from the
secret, so rotating the secret changes the wrapping and re-encrypts no column. In derived mode the
column keys are the secret itself, so a new value is a new key for every ciphertext and the API
refuses `COLUMN_ENCRYPTION_SECRET_PREVIOUS` and a `COLUMN_ENCRYPTION_SECRET_GENERATION` other than
1 by name; move to envelope mode first (its seeding keeps the existing ciphertext readable) and
rotate there.

1. Move the current value to `COLUMN_ENCRYPTION_SECRET_PREVIOUS`, set `COLUMN_ENCRYPTION_SECRET` to
   a new one, and raise `COLUMN_ENCRYPTION_SECRET_GENERATION` by one (it defaults to 1; the previous
   secret is always one generation back, so it is never stated twice). `docker compose up -d api`.
   Rows still naming the old generation open under the previous secret; every row written or
   re-wrapped from now on names the new one.
2. Re-wrap each tenant's data key under the new generation, as the owner (the
   [`rekey` pattern above](#the-database-roles)):
   `… rekey --rewrap-kek --tenant <id> --confirm-tenant <id>`. No column is re-encrypted and no write
   gate applies. Run `--plan` first if you want to see the tenant's generation before writing.
3. When every tenant has been re-wrapped, remove `COLUMN_ENCRYPTION_SECRET_PREVIOUS` and restart.
   The boot's column-key check refuses a ring that can no longer open a stored key, naming the
   condition, so removing it early is a refused boot rather than unreadable PHI.

A tenant whose data key was *seeded* from the derived key (the migration into envelope mode) is
still recomputable from the secret it was seeded under; `rekey` without `--rewrap-kek` moves it to a
random key, which is what makes destroying that key bound anything.

### Rotating the cursor secret

`CURSOR_ENCRYPTION_SECRET` seals the entity-list page cursor. Changing it only costs cursors in
flight, and a rotation can keep those working for a bounded window (ADR-0612):

1. Move the current value to `CURSOR_ENCRYPTION_SECRET_PREVIOUS`, set `CURSOR_ENCRYPTION_SECRET`
   to a new one, raise `CURSOR_ENCRYPTION_GENERATION` by one (it defaults to 1, so a first rotation
   sets it to 2), and set `CURSOR_ENCRYPTION_PREVIOUS_UNTIL` to when the old key should stop
   opening cursors: an ISO-8601 instant with an offset, such as `2027-01-07T00:00:00Z`, at most
   seven days after the restart. `docker compose up -d api`.
2. New cursors are sealed under the new generation. A cursor sealed under the previous one keeps
   opening until the instant you set, then answers **400 `cursor_key_retired`** and the client
   starts its walk again. The window closes in the running process; no restart is needed.
3. After the window, remove `CURSOR_ENCRYPTION_SECRET_PREVIOUS` and
   `CURSOR_ENCRYPTION_PREVIOUS_UNTIL` and restart (leave `CURSOR_ENCRYPTION_GENERATION` where it is).
   An expired window left in place is reported at boot as inert, not refused.

The API refuses to boot on a previous secret with no window, a window more than seven days away, or
a previous secret beside generation 1 (there is no generation 0 to hold it as), naming the
variable. The same secret also keys the AI tenant pseudonym (ADR-0456), so a rotation gives every
tenant a new identity at the model vendor; the previous secret does not change that.

### Rotating the login pepper

`CREDENTIAL_PEPPER` keys every stored password hash, and each hash records the pepper version that
keyed it. To rotate: move the current value to `CREDENTIAL_PEPPER_RETIRED_<its version>` (the
version is 1 if you never set one), set a new `CREDENTIAL_PEPPER`, and raise
`CREDENTIAL_PEPPER_VERSION` (1..9999). The compose file forwards `CREDENTIAL_PEPPER_RETIRED_1`
through `_3`. Each user's next successful sign-in re-keys their hash to the current pepper; a
retired variable can be removed once nobody's hash is keyed by it, and a user who has not signed in
by then needs a password set again. **Before raising the version, run `crossengin apply --plan`**
(see [Before an upgrade that changes the schema](#before-an-upgrade-that-changes-the-schema)):
a hash keyed above version 1 is stored as `scrypt$…$k<version>$…`, and a database whose
`credential_hash` CHECK predates the versioned form refuses that row with `23514`, so a sign-in
that re-keys a hash fails until the schema is current.

### Turning on the subscription gate

The gate refuses a tenant's entity requests on its subscription. It is off unless one of two sources
is configured, and the `[entitlement]` boot line says which one gates, read from the live resolver:

- **A license** (`--license <file>` with `--license-key`): only the tenant the license names is
  admitted; every other tenant's entity requests answer **402** `no_subscription`, and an expired or
  invalid license refuses that tenant too.
- **Stripe snapshots** (`--stripe-entitlement-gate`, on `--store pg`/`pg-columns`): a tenant with
  **no row** in `meta.billing_subscriptions` is refused **every** entity request — **reads
  included**, not only writes — with **402** `no_subscription`; `past_due`, `canceled` and `unpaid`
  keep reads and refuse writes for 14 days from the lapse, then refuse both (ADR-0524; see "Billing
  by module" below). The flag needs the webhook secret (the binary refuses to boot without it, since nothing
  else writes those rows) and is refused beside `--license`, which would decide instead.

Setting `STRIPE_WEBHOOK_SECRET` (or `--stripe-webhook-secret`) **gates nothing**. It mounts
`POST /v1/webhooks/stripe`, which writes each subscription event to `meta.billing_subscriptions`
keyed by the subscription's `metadata.tenant_id`. Until ADR-0485 the same variable also armed the
gate, so there was no order that avoided refusing every tenant whose first event had not arrived;
the two are separate now, and this is the order:

1. Give each tenant's Stripe subscription a `metadata.tenant_id` and point the Stripe endpoint at
   `https://api.<DOMAIN>/v1/webhooks/stripe`.
2. Set `STRIPE_WEBHOOK_SECRET` and restart. Nothing is refused.
3. Have Stripe deliver one subscription event per tenant (resending a recent
   `customer.subscription.*` event from the Stripe dashboard does it).
4. Restart and read the `[entitlement]` line: `Tenants without a subscription row: N of M`. It
   counts every tenant whose status still reads (all but `deleted`), and on the shipped
   `crossengin_app` role it asks each tenant under that tenant's own context, which is the read the
   gate makes per request. An `UNKNOWN` count is not zero.
5. When it reads **0**, add `--stripe-entitlement-gate` to the `api` command and restart.

The count is of tenants with **no row**; a tenant whose latest row is `canceled` or `unpaid` has a
row and is still refused once the gate is on. `STRIPE_API_KEY` alone gates nothing either: it feeds
the billing portal (`--billing-portal-return-url`) and usage sync (`--stripe-usage-sync-config`).
The schema and settings routes are not gated, so an administrator can still sign in and see what
happened.

### Billing by module (ADR-0524 – ADR-0526)

CrossEngin bills each company by module and user band. Everything below is off unless you pass
`--module-billing`; a deployment without it behaves as before, and the `[billing]` boot line says
which state it is in either way.

**The price list.** Monthly USD per company, by the users each module counts:

| Module | 1–10 | 11–25 | 26–50 | 51–100 | 101–200 | over 200 |
|---|---|---|---|---|---|---|
| ERP Core | 149 | 299 | 499 | 899 | 1,490 | quoted |
| Industry pack (add-on) | +99 | +179 | +249 | +399 | +590 | quoted |
| Pharma CRM | 199 | 399 | 699 | 1,199 | 1,990 | quoted |

Annual is ten months' price. A trial is 30 days, needs no card, and covers up to 10 users per
module. Non-profits get 30% off through a coupon. AI is included up to an allowance set by the ERP
Core band ($10 / $25 / $50 / $100 / $200 a month); use past it is billed at cost plus 20% on a
metered line and is not stopped, up to a ceiling you set.

**1. Create the Stripe objects — once, with the code, not by hand.**

```sh
# STRIPE_API_KEY set in .env. The first says what it would create; the second creates it.
docker compose exec api node apps/operate-server/dist/bin/operate-server.js stripe-catalog
docker compose exec api node apps/operate-server/dist/bin/operate-server.js stripe-catalog --apply
```

The key comes from `STRIPE_API_KEY` (or `STRIPE_SECRET_KEY`) in the environment, never from argv.
It creates four products (`crossengin_erp_core`, `crossengin_erp_industry_pack`,
`crossengin_crm_pharma`, `crossengin_ai_overage`), thirty prices with lookup keys
`crossengin_<module>_<band>_<month|year>`, the Billing Meter `crossengin_ai_overage` and its two
metered prices (`crossengin_ai_overage_month`/`_year`, one cent per unit), and two coupons:
`crossengin_nonprofit_30` (30% off every line, forever) and `crossengin_crm_pharma_first_month_free`
(100% off once, limited to the `crossengin_crm_pharma` product, so an ERP line on the same
subscription is still charged). A second run creates nothing. A price that already exists with another
amount, or a coupon with another percentage, duration, product restriction or catalogued metadata, is
reported and left alone, because Stripe cannot change a price's amount or a coupon's terms: archive
the price and run again, or delete the coupon, if the change is meant. A coupon's name and any
metadata key you add in the dashboard are not compared. The exit code is 1 when anything mismatches.
Run it in test mode first.

**2. Quoted bands** (over 200 users) are a price you write per company in Stripe. Give it the
metadata `crossengin_module` (`erp_core`, `erp_industry_pack` or `crm_pharma`),
`crossengin_band=quoted` and `crossengin_max_users=<the cap you sold>`, so the webhook can tell which
module it prices and what it covers. A price with none of these is recorded as `unknown` and gates
nothing.

**3. The webhook.** Point a Stripe endpoint at `https://api.<DOMAIN>/v1/webhooks/stripe` with the
`customer.subscription.created`, `.updated`, `.deleted` and `.trial_will_end` events, set
`STRIPE_WEBHOOK_SECRET`, and give every subscription `metadata.tenant_id` (and `erp_tenant_id`; the
trial does both). Each event records every module line — module, band, interval, quantity, period
end — so the ERP reads its modules from Stripe rather than from a single plan.

**4. The flags.** Add `--module-billing` to the `api` command, with `STRIPE_API_KEY` and
`STRIPE_WEBHOOK_SECRET` in the environment. `--ai-overage-ceiling-usd <n>` (default **200**, 0 to
100,000) is the hard monthly ceiling on AI spend past a company's allowance; it exists so one
runaway workspace cannot run up an unbounded bill, and 200 is one month of the largest listed ERP
Core allowance. `STRIPE_API_BASE_URL` (https, or http on loopback only) points every Stripe call at a
Stripe-compatible stand-in for testing; leave it unset in production. Add `--stripe-entitlement-gate` only after reading "Turning on the subscription gate"
above. `--plan-catalog <file>` may carry a `modules` section in place of the built-in price list; a
catalog with only `plans` keeps the built-in one.

What the deployment then does:

- **Bands move up at once.** When a membership turns active (and hourly, and at boot) each company's
  active ERP memberships are counted — invited, suspended and revoked memberships are not, nor are
  agents. Over the band, the ERP Core (and industry pack) line is moved to the right band's price
  with proration, the difference is invoiced at once, and the company's administrators get an
  in-app notice. Nobody is ever refused a membership. Moving down waits for renewal (it is applied
  in the last day of the period, with no proration). A trialing company is not moved — no card — and
  is told it is over the trial's cap; it moves at conversion. Over 200 users the administrators are
  told to ask for a quoted plan. Without `STRIPE_API_KEY` nothing is called and each move is logged
  as `move_up_not_configured`.
- **Approval starts a trial.** An approved access request creates a Stripe customer (metadata
  `erp_tenant_id`) and a 30-day trial subscription with the ERP Core 10-user line and the AI metered
  line, cancelled at the end if no payment method was added. **If the company already has a customer
  and a live subscription** — the Pharma CRM started its trial first, and found by `erp_tenant_id` or
  `crm_tenant_id` — the ERP adds its two lines to that subscription instead (no proration on a
  trialing or monthly one), so a company always has one customer and one subscription (ADR-0527).
  The webhook names the company by `tenant_id`, else `erp_tenant_id`, else `crm_tenant_id`, and does
  not apply a subscription whose keys name different companies (it logs a warning). The approval never waits on Stripe: if
  Stripe cannot be reached the step is kept in `meta.billing_trial_starts`, retried every minute
  with backoff up to an hour, and the `[billing]` line counts the companies still waiting.
- **AI past the allowance is billed.** Hourly, each company's AI cost past its allowance (plus 20%)
  is sent to the Billing Meter in cents; the meter event's identifier is the month's running total,
  so a retry is never billed twice. During a trial AI stops at the allowance. A company whose
  subscription metadata says `crossengin_ai=byok` gets no allowance and pays no AI charge; per-company
  provider keys are not built yet, so the deployment's provider and its monthly ceiling still apply.
- **A lapsed subscription is read-only for 14 days.** `past_due`, `canceled` and `unpaid` keep reads
  and refuse writes (`subscription_past_due` / `subscription_lapsed_read_only`) for 14 days from the
  moment access would otherwise stop, then refuse everything (`subscription_grace_expired`).
  **Upgrade note:** this applies to every Stripe-gated deployment once the webhook has recorded the
  lapse, with or without `--module-billing`: before it, `canceled` refused reads at once and
  `past_due` kept reads for ever. Rows written before the upgrade carry no lapse instant and keep
  the old rule until their next event.
- **The billing page** (`/admin/billing`) shows each module, its band, the user count against it,
  the trial's end, the status, the read-only grace and the month's AI use, beside the billing-portal
  link.

**The industry pack line** (ADR-0527). The add-on is one price per band, shared by every pack, so
the line names **which** pack in its own metadata — the subscription item's, not the price's:
`crossengin_pack=<pack alias>` (`erp-retail`, `erp-grocery`, `erp-construction`, `erp-education`,
`erp-healthcare`, `erp-government`; the `[industry-packs]` boot line lists the ones this deployment
sells). Set it when you add the line, or on the line later:

```sh
# Add the line to a company's subscription, naming the pack:
curl https://api.stripe.com/v1/subscriptions/<sub_id> -u "$STRIPE_API_KEY:" \
  -d "items[0][price]=<price id of crossengin_erp_industry_pack_u10_month>" \
  -d "items[0][metadata][crossengin_pack]=erp-retail" -d "proration_behavior=always_invoice"
# Change the pack an existing line sells:
curl https://api.stripe.com/v1/subscription_items/<si_id> -u "$STRIPE_API_KEY:" \
  -d "metadata[crossengin_pack]=erp-grocery"
```

On the line and not on the price because the band reconciler changes the line's price and keeps its
metadata, so the pack survives a band move, and because it leaves one place that says what was sold.
With `--industry-packs` as well, the server then reconciles each company's pack with its **stored**
subscription, after every webhook and on the hourly billing pass:

- **The line names a pack**: it is assigned (`source: billing`), or reactivated if it had lapsed.
  The ADR-0523 refusals apply unchanged — a pack redefining an entity the company holds records of,
  a PHI pack this deployment cannot encrypt, a design extending another parent — and are logged at
  warning (`[billing] industry pack for tenant …: … refused …`) with the subscription still recorded.
- **The line goes, or the subscription is canceled and its 14-day read-only grace has ended**: a
  pack billing assigned is removed — detached, or **lapsed** read-only while the company holds records
  in it, exactly as an operator's removal. A past-due or unpaid subscription keeps its pack.
- **The line names a different pack**: billing's old pack is removed and the new one assigned only if
  the old one detached; while it is retained read-only the new one is not assigned and the log says so.
- **A pack an operator assigned is the operator's.** Billing never removes it; if the line names
  another pack, nothing changes and the log says an operator must remove the assigned one first; if
  the line names that same pack, billing **adopts** it (an audited change of owner), so the line
  governs it from then on.
- **Ordering.** Stripe does not deliver events in order. The reconcile reads the stored row, which
  keeps the newest event (`stripe_event_at`), so a late older event re-reads the newer answer and
  changes nothing, and a replayed event changes nothing.
- A line with no `crossengin_pack`, or two lines naming different packs, change nothing and are
  logged at warning until fixed. `/admin/billing` shows which pack the line switches on.

**Annual plans by bank transfer.** Set the subscription's `collection_method` to
`send_invoice` with `days_until_due` in Stripe for a company that pays annual invoices by transfer;
the module lines are the same prices and nothing here changes. **Stripe Tax** is your decision: the
catalog creates prices with `tax_behavior` unset, so turn on Stripe Tax and set each price's tax
behaviour in Stripe if you collect tax there.

**Schema.** The upgrade adds four columns to `meta.billing_subscriptions` (`lines`, `lapsed_at`,
`stripe_event_at`, `ai_byok`), one to `meta.architect_tenant_cost` (`overage_billed_cents`) and one
table, `meta.billing_trial_starts`. `migrate` applies all of it; nothing is manual.

### Clearing the foreign-key drift after an upgrade

A **fresh** database is unaffected by this section: it gets the patched shape straight out of
the bootstrap SQL and reports nothing. An **existing** one will report the same drift on every
`up`, forever, until an operator clears it once.

What the drift is: the catalog stopped declaring **29 foreign keys** that your database is
still enforcing — **14** into `meta.users` and **15** into `meta.tenants`. Both removals are
deliberate, and each closed a live defect:

- A column recording *who performed an act* is a record of the past, and a `RESTRICT`
  reference on it made the actor undeletable as a consequence of having acted. Those nine
  actor columns are plain `TEXT` now, which is why the stores above can record whichever
  principal acted without a registry row existing first. Three references were *kept* and
  strengthened to `CASCADE` instead — a user's own per-viewer state, which must go when the
  user does.
- A table whose purpose is to outlive the tenant it describes cannot be a `CASCADE` child of
  that tenant's row. Fifteen of the sixteen tables the GDPR Article 17 erasure protects by
  name were exactly that, so retiring the `meta.tenants` row destroyed the platform's record
  of the deletion one statement after the erasure had carefully preserved it.

`migrate` reports all 29 and does not act, because the reconciliation planner will not drop a
foreign key unless it is told to. Each appears as an `unreconciled` finding with reason
`foreign_key_removed` and the SQL beside it. To see the list without touching anything:

```sh
docker compose run --rm migrate \
  node apps/architect-cli/dist/bin/crossengin.js apply --plan
```

To clear it, run the applier **once** with `--allow-loosening`:

```sh
docker compose run --rm migrate \
  node apps/architect-cli/dist/bin/crossengin.js apply --confirm --allow-loosening
```

It says so on stderr before anything runs: this is the one invocation that removes a
constraint the database is currently enforcing.

**Do not add `--allow-loosening` to the `migrate` command in `docker-compose.yml`.** It is a
one-time invocation on purpose. Left in place it converts every *future* undeclared-foreign-key
refusal into a silent drop, and that refusal is the only guardrail between a typo in the
catalog and a dropped constraint on a live database.

The nine actor columns also change type (`UUID` → `TEXT`). The planner changes a column's type
only on an **empty** table, under a guard that re-checks emptiness in its own transaction;
these tables are empty in every deployment today precisely because nothing could write them,
which is the cheapest moment this change will ever have. If one of yours is not empty, the plan
reports the `ALTER` rather than running it — the exact statements are in ADR-0335's
implementation notes (`docs/adr/0335-the-record-nobody-could-write.md`).

**One statement stays manual, forever.** `meta.rate_limit_decisions` also lost a *column* —
`quota_definition_id`, whose `rlq_` ids have no declaration site anywhere, so re-typing it to
`TEXT` would have been the same hole in a different type. `--allow-loosening` reaches foreign
keys only, by design: dropping a foreign key is the single loosening that cannot fail against
existing rows, which is what keeps every step in a plan expected to succeed. So `column_removed`
is never planned, with or without the flag, and the catalog will report that column as drift
until you run this once as the table owner:

```sql
ALTER TABLE meta.rate_limit_decisions DROP COLUMN IF EXISTS quota_definition_id;
```

`DROP COLUMN` takes `idx_rate_limit_decisions_quota_definition` with it, so the accompanying
`index_removed` finding needs no statement of its own.

## Sending email and SMS

Every notice is written **in-app** first, and email and SMS are produced in exactly three ways, all
only for a channel this deployment can send on — a registered sender (the SES or Twilio block below)
*and* a running drain. Neither is produced by configuring a provider alone:

- **Copies of the platform's own notices** (ADR-0568). A built-in in-app notice — a design-review
  decision, a failed job, a chat mention, a new application, and the rest — gets an email copy, and
  two kinds a text copy, recorded beside it in the same transaction. A notice a tenant authors gets
  none.
- **Emails to applicants** (ADR-0571), with `--careers` on and only for a company that turns on
  *Email applicants about their application* on its recruiting page (`recruiting.applicantEmails`,
  off unless it does): an acknowledgement when somebody applies through the careers page, an
  interview's time when a recruiter books, moves or cancels it, and a decision when a **person**
  rejects the application, keeps it in the talent pool or makes an offer. These go to the address
  the applicant gave, read from their candidate record when the message is sent — an applicant who
  has withdrawn their consent since is recorded `dropped` and sent nothing — and never to anybody
  who applied any other way. Since ADR-0573 an interview email says **where**: the address of an
  in-person interview or the `https://` link of a video call, read from the interview when the email
  is sent, and adding or changing either sends one "details of your interview" email. Rejecting an
  application or moving it to the talent pool cancels its interviews still booked in the future, and
  the decision email says so rather than a cancellation following it. The withdrawal link carries
  the candidate and the token after `#`, so neither reaches a proxy's or server's access log; a link
  sent before then, with `?c=…&t=…`, still works.
- **Emails to a data subject** (ADR-0600), with `--subject-access-role` on: when a person extends an
  access request's deadline and the request carries the requester's email address, the Article 12(3)
  notice — the reason and the new deadline — is recorded in the extension's own transaction and sent
  to that address, read from the request when the message is sent. Nothing else is ever sent to it.

The `[notify]` boot line says, per channel, which of these write on it, and the `[careers]` line
says whether applicant emails can be sent on this deployment at all.

One more text message is not a notification at all: setting a phone number under **Account →
Notification settings** sends a six-digit code to confirm a phone number (ADR-0572), straight
through the Twilio sender and never through the notification ledger. A number is texted nothing
else until that code is typed back — notices go only to a **confirmed** number — and a number on
record before this release is unconfirmed until its holder confirms it, so an SMS copy of a notice
reaches nobody until then. Confirming needs both the Twilio block below and `--credential-login`
(the code is hashed under the credential pepper); the `[preferences]` boot line says which is
missing when a number cannot be confirmed. Each person's emails and texts are also written in the
language they chose in the console (the workspace's language when they chose none), and a notice
email's `List-Unsubscribe` is an RFC 8058 one-click link for that person and that kind of notice
when `--console-url` and `--credential-login` are both set — the `[unsubscribe]` boot line says so.

A number that cannot receive texts — a landline, or a deployment with Twilio Voice and no SMS
sender — can be confirmed by a call instead (ADR-0583): set `TWILIO_VOICE_FROM_NUMBER` (a
voice-capable caller id; the SMS account and credential are shared unless the `TWILIO_VOICE_*`
ones name their own) and the page offers **Call me instead**, which reads the same six-digit code
out twice in the person's language. Saving a number never rings it by itself. Texts and calls share
one limit — one code a minute and five a day across both — and the `[preferences]` boot line names
the channels a code can go by. Where Web Push is configured (ADR-0579), the settings page also
shows a **Push notification** column once the person has turned push on in a browser, and a push
copy of a notice honours that column like the other three; security alerts and messages about
something the person did stay locked on.

This section used to promise the opposite twice: it showed an email-and-SMS channel line as the
check to run after configuring the providers, and it said an email or SMS dispatch made before a
channel was configured is retried until one is, so "configuring a channel later delivers the
backlog". Neither holds. Nothing records an email or SMS for a channel with no sender, so nothing
waits for one — configuring SES later sends what is produced from then on, not what came before —
and a dispatch that did reach a channel with no sender would not wait either: it is retried four
times, 30, 60, 120 and 240 seconds apart, and its fifth attempt is recorded `dropped` — about seven and a half minutes after it was queued, with no
flag that lengthens it.

The drain itself is on. `DeliveryScheduler` is the *only* delivery path in this binary, so without
`--notification-drain-ms` nothing is delivered on **any** channel, `in_app` included — and the
warning that was supposed to say so could not fire, because it was gated on more than one channel
being registered and this stack registers exactly one. The flag is now on the `api` command, and the
gate is the store rather than the channel count, so a deployment that removes it is told.

If you fill the SES and/or Twilio block in `.env` (see [`.env.example`](./.env.example)), they are
credentials, so they live in the
environment rather than in `command`: a process's argv is readable by anyone who can run `ps`. Read
what the boot made of them with:

```sh
docker compose logs api | grep '\[notify\]'
```

A channel you configured but that is missing from those lines is reported with what it still needs.
A half-configured channel is never guessed at.

**Read state and the inbox badge.** `--read-state-routes` plus `--read-state-role erp_admin`
and `--read-state-role platform_admin` are on the `api` command, so **Notifications** shows
each notice as read or unread and the sidebar badge is the server's real per-viewer unread
count. Without them the page still lists everything — the list needs no read-state route —
and it says what is missing, naming the flag; the badge falls back to counting notices from
the last seven days, which cannot tell read from unread.

Two properties of that count are stated rather than implied, because both read as bugs
otherwise. It is **per viewer and per recipient**: a credential naming no person resolves to
nobody, so an api-key without its fourth field sees an empty list and a 403 from the read-state
routes. And it is a **floor**: one answer examines the newest page of your notices rather than
the whole table, so it renders `N+` when there is more behind it, and notices past that window
are marked `Unknown` rather than assumed read. Marking one read works regardless — that request
names the notice directly.

The grant is per role and the boot line names the roles it was given, which is the thing to
check when somebody's badge **disagrees with the Notifications page**: a membership carrying a
role that is not on that line is silently on the approximation, and the page says so in a banner
while the badge cannot. It is *not* the thing to check for a badge that looks **out of date** —
the badge follows a mark-read within the session, because the page publishes the server's figure
and the nav reads that one number rather than keeping its own. The remaining way to see a number
behind the page is a notice **delivered** while the page is open: nothing polls, so a refresh is
what picks it up. The routes gate access to a principal's *own* row, so the roles
above are about who gets an answer rather than about who can read somebody else's;
`--read-state-backfill-role` is the one that grants something stronger (marking a whole backlog
read in one call) and is deliberately not a default.

**Per-user preferences and the SMS number (ADR-0569).** `--preference-routes` and
`--preference-any-person` are on the `api` command, so every signed-in person can open
**Account → Notification settings** and choose, per kind of notice, whether it reaches them in
the app, by email and by text message, and give the phone number a text message goes to. With
no stored choice a person keeps the built-in defaults, so turning the routes on changes no
delivery by itself; security alerts and messages about something the person did cannot be
switched off by anyone. `--preference-any-person` grants every principal that names a person,
whatever role it holds — a role list here would have to name every role any pack declares,
and somebody whose role was missing could not unsubscribe from anything — and is exclusive
with `--preference-role`, which remains for a deployment that wants to narrow it. A bare
api-key or an agent is refused, because a preference and a phone number belong to a person.

The routes are `GET /v1/notifications/preferences`,
`PUT`/`DELETE /v1/notifications/preferences/{category}/{channel}` and
`GET`/`PUT /v1/account/phone`, and the viewer is always the credential — a body naming
somebody else is refused rather than ignored. Every change is recorded in the audit trail;
setting a phone number is recorded **before** it lands (an unrecordable one is refused), and
the row never carries the number itself, because `meta.audit_log` outlives a tenant's
erasure. A number is used only once confirmed by a six-digit code sent to it by text or, where
Twilio Voice is configured, read out by a call (ADR-0572, ADR-0583); until then nothing is sent to
it, and the page says so.
`--preference-admin-role` is additive and mounts one further route
(`PUT /v1/notifications/preferences/users/{userId}/{category}/{channel}`) for support staff;
it is recorded before the write, so an unrecordable on-behalf change is refused, and it is
deliberately not on the shipped command.

**Bounces.** Add `--bounce-webhook` and set `NOTIFICATION_BOUNCE_SECRET` (32+ characters) to serve
`POST /v1/notifications/bounces/{tenantId}/{ses|twilio}`, which records a hard bounce or a
complaint as a suppression so the address stops receiving mail. This matters beyond tidiness:
providers throttle or pause a whole sending domain on bounce and complaint rates, so one dead
mailbox degrades every tenant's mail.

The route verifies **the platform's own HMAC**, not the provider's — whatever terminates the SNS or
Twilio callback must re-sign the byte-identical body with `signWebhookPayload` under the per-tenant
key `HMAC-SHA256(NOTIFICATION_BOUNCE_SECRET, "bounce-webhook:" + tenantId)`, so a signature captured
for one tenant cannot be replayed against another. Point `SES_CONFIGURATION_SET`'s event destination
and `TWILIO_STATUS_CALLBACK_URL` at it; without those, no bounce ever arrives and a dead address is
retried forever.

### A company's own email domain and SMS sender

By default every company's notices leave the platform's one SES address and one Twilio number. Add
`--message-senders` to the api command (it is not on the shipped one) and each company's
administrator (`--admin-role`) gets **Settings → Email and SMS sender** (ADR-0587):

- **Email from its own domain.** The administrator enters a domain and a From address at it; the
  platform creates the domain as an identity in **the platform's own SES account** and shows the
  three DKIM CNAME records to add. *Check now* asks SES; once it reports the domain verified, the
  administrator may switch to sending from it. The platform's own sending domain cannot be claimed,
  one domain belongs to one company, and a domain SES already holds that this company did not create
  is refused — release it in SES first. Removing a domain deletes its SES identity. Bounces still
  reach the platform's configuration set, carrying the `tenant_id` tag every send has.
- **SMS from a number assigned to it.** A platform operator assigns one of the platform Twilio
  account's own numbers with `PUT /v1/platform/tenants/{id}/message-sender/sms-number`
  `{"number":"+971…"}` (`--platform-admin-role`; `null` takes it back), and the administrator
  switches to it.
- **SMS from its own Twilio account.** The administrator enters the account SID, its auth token and a
  number the account owns; both are checked with Twilio before anything is saved. The token is sealed
  under `MESSAGE_SENDER_SECRET` (environment only) and is returned by no route; without that variable
  this option is refused.

**Nothing falls back silently.** A company still on the platform's sender is sent from it as before.
A company that switched to its own domain or account is never sent from the platform's instead: if
SES later reports the domain unverified, or the Twilio token no longer opens, that company's email or
texts fail with `tenant_sender_unverified` / `tenant_sender_unusable` and are retried, then dropped,
rather than going out under another name. Voice calls always use the platform's number. A
company-routed text's status callback is the platform's `TWILIO_STATUS_CALLBACK_URL` with
`crossengin_tenant=<id>` added; for a company's own Twilio account, Twilio signs that callback with the
**company's** auth token, which the edge that re-signs bounces does not hold, so such a company's
carrier failures do not reach the bounce webhook yet.

## Notes

- **`pg_uuidv7`:** the DB image (`deploy/postgres/Dockerfile`) compiles the extension in.
  The migration applier accepts *either* the `pg_uuidv7` extension *or* a pure-SQL
  `uuid_generate_v7()` function. If you use a **managed** Postgres, install whichever your
  provider allows and point `PGHOST`/… at it (drop the `db` service). For **Supabase**
  specifically (no C extensions), see [`VERCEL-SUPABASE.md`](./VERCEL-SUPABASE.md) — run
  `deploy/supabase/00-uuidv7.sql` once to define the pure-SQL function.
- **Supabase + Vercel:** for the managed-cloud path (Supabase DB + Vercel UI + a container
  host for the API) see [`VERCEL-SUPABASE.md`](./VERCEL-SUPABASE.md).
- **AI features are optional.** By default `operate-server` never calls an LLM at
  runtime. See [Running the model here too](#running-the-model-here-too) below.
  Without it, nothing calls a model; the dev-time `crossengin chat` CLI remains
  available either way.
- **API keys and the notification inbox.** The 4th field of an api-key spec
  (`token:role:tenant:user`) is the principal's `meta.users.id`, and a key without
  it is a service account whose notification inbox is empty by construction. That
  is correct for the platform-admin bootstrap key — it is an operator, not a tenant
  user — but a key belonging to a real person needs the field *and* a registry row:
  see [Create your first user](#create-your-first-user).

## Approving a tenant's design

A design is not live until **you** approve it. The compose passes
`--require-design-review`, so the flow has four parties and two of them are you:

1. The tenant's own `erp_admin` opens **AI Studio** and describes their business.
2. The Architect designs a manifest. It is stored as a proposal, enrolled as
   `pending`, and the tenant can read their own diff.
3. The tenant presses Activate and gets **403 `review_required`** carrying the
   proposal's `reviewStatus`. Nothing has changed for them.
4. You open **Platform → Design Reviews**, read the diff, and approve or reject. Only
   then does their Activate succeed.

**The person who requested a design cannot approve it.** The approval answers
**403 `designer_cannot_approve`**, and the boot log says so in a `[design-review] four-eyes`
line. If you run the deployment alone — one person holding both `erp_admin` and
`platform_admin`, which is what the documented bootstrap grants — every design you
request is one you cannot approve. Add `--allow-design-self-approval` to the `api`
command; the boot line then warns that four-eyes is off, and each approval you make of
your own design is answered `fourEyes: "self_approved"`. A design stored before this
check existed names no designer and stays approvable (`designer_unrecorded`).

Approve as a **signed-in person**, not with `OPERATE_ADMIN_API_KEY`: a key that names no
principal is the same shared placeholder for every caller, so whether its holder requested the
design cannot be established, and the approval answers **403 `four_eyes_unverifiable`** (an
api-key spec naming its principal is fine). Rejecting a design the tenant is already **served**
is **409 `manifest_active`** — to take it out of service, approve and activate a replacement. And
the tenant's Activate is checked before anything is written: a design this deployment could not
serve (extending a parent other than the one it runs, a lineage cycle, an inherited entity
redeclared without `overrides: true`, an ABAC obligation no `--abac-policy` answers, or one that
does not validate) is **422 `activation_unservable`** naming the `kind`, and the tenant keeps
being served what it was served. Two concurrent decisions on one design land once; the other is
a **409** with `concurrent: true`.

Three things to know before the first one arrives.

**Approval is the only gate, so read the diff rather than the summary.** Five of the
manifest's **seventeen** sections get an itemised layer — entities, relations, roles,
permissions and workflows — and a lifecycle the Architect added **is** shown
(`lifecycle added with 3 states`), with narrowing an existing one flagged **breaking**.

**The other twelve are named but not itemised, and that is the line to hold in your
head.** There is still no `jobs` layer and no `views` layer, so the page cannot tell
you *which* job went or *which* column a view lost — but it does not go quiet about
them either. Measured on the real `erp-core`: deleting a job reads
`impact: breaking` with a `jobs` section change and every itemised count zero, and
narrowing a view from five columns to one reads the same with `views`. So the thing
to distrust is the counts, not the verdict: a zero-count `breaking` means a section
changed in a way nothing here can enumerate, and the proposal's own JSON is where
you read what it was.

**`meta.extends` is in the census now, and this section used to say it was not.**
Measured on a pair that differs on `meta` alone: `sectionChanges` carries
`{section: "meta", added: ["extends"]}`, graded additive. The old claim — *zero counts
and zero warnings* — is still literally true of the five itemised layers, which is
how it survived: the five are blind to it and the census is not. Lineage was never a
trust question anyway (a tenant may extend only this deployment's own pack, and
anything else is refused at build time), so what changed is that the page now shows
you a fact that was previously only enforced.

**An activated manifest merges over this deployment's pack; it does not replace it.**
That is new in ADR-0368. Before it, `meta.extends` on a stored manifest was parsed
and never followed, so activating a four-entity design took the other forty-seven
entities, fifteen roles and nineteen workflows away from that tenant. A tenant may
extend **only the pack this deployment serves** — naming anything else is refused at
build time with `lineage_parent_unknown` and the tenant is served a 503 rather than
quietly being given the base pack.

**Turning the gate off later does not un-gate old proposals, and turning it on
stranded the ones minted before it.** The activation gate denies `not_required` as
well as `rejected`, so any proposal created before this flag went live must be
designed again. If you had drafts on this deployment before upgrading, that is why.

## Running the model here too

The compose file above runs the database, API, UI and TLS on one box. The **model**
is the one piece that is not in it, because where it runs is a real decision rather
than a default:

| | Model runs | Machine | Rough cost |
|---|---|---|---|
| **A. Hosted API** | Anthropic / OpenAI | any 2-4 vCPU VM | VM + per-token usage |
| **B. Self-hosted** | this box | **GPU**, 12+ GB VRAM for a useful model | 10-20x the VM |

**A is the right default.** The AI Architect runs once per tenant onboarding, not
per request, so hosted tokens cost very little. Choose **B** only when "no third
party sees our tenants' business descriptions" is a hard requirement — a data
residency or procurement constraint, not a preference.

### A — hosted model

`--ai-design` is already on the `api` command. Put `ANTHROPIC_API_KEY` (or
`OPENAI_API_KEY`) in `.env` and `docker compose up -d`. Until one of them is set the
routes still mount and `POST /v1/ai/design` answers **503** — deliberately, so a
missing key is not a failed boot.

**Any OpenAI-compatible host works the same way, all from `.env`** — Groq, OpenRouter, Together,
a vLLM box: set `OPENAI_API_KEY`, `OPENAI_BASE_URL` (the prefix *before* `/v1`, because the client
appends `/v1/chat/completions` — `https://api.groq.com/openai`, `https://openrouter.ai/api`) and
`OPERATE_AI_MODEL`. Such a model has no catalogue price, so the boot **refuses** until you declare
one in `OPERATE_AI_MODEL_PRICE` as `<input>:<output>` USD per million tokens (`0:0` for a
genuinely free tier — which leaves the monthly ceiling bounding nothing). Free tiers usually cap
output tokens per request, so `OPERATE_AI_MAX_OUTPUT_TOKENS=4096` (default 8192) keeps a design
inside the cap. Read the provider's data-use terms first: a tenant's business description is what
is sent.

### B — self-hosted model, all on this VM

No edits needed. Bring the stack up with the AI overlay:

```bash
docker compose -f docker-compose.yml -f docker-compose.ai.yml up -d --build

# On a GPU host (NVIDIA Container Toolkit installed):
docker compose -f docker-compose.yml -f docker-compose.ai.yml \
               -f docker-compose.ai-gpu.yml up -d --build
```

That adds two services: `ollama`, which is never published and is reachable only by
the API over the compose network, and a one-shot `ai-pull` that fetches
`OPERATE_AI_MODEL` into a named volume before the API starts. Re-running `up` is a
no-op once the model is present.

Set `OPERATE_AI_MODEL` in `.env` to any Ollama tag. Two things matter more than
raw speed:

- **It must emit strict JSON.** The Architect's output is parsed into a manifest and
  cross-validated; a model that drifts out of JSON fails the design, however quickly
  it fails. Instruction-tuned 14B-class models hold up best; the overlay defaults to
  `qwen2.5:7b-instruct` because a 14B one (~9 GB) does not fit beside the database,
  API and UI on a 12 GB VM such as Oracle's Always Free shape.
- **It must fit in memory.** ~10-12 GB for a 14B at 4-bit, ~6 GB for a 7-8B. The overlay
  caps the `ollama` container at `OLLAMA_MEMORY_LIMIT` (8g) and sets a 16k context
  (`OLLAMA_CONTEXT_LENGTH`), because Ollama's small default window truncates a design.

Without a GPU this still runs, but a design takes minutes instead of seconds — tens of
minutes for a 7B on two Ampere cores, which is why the overlay raises
`OPERATE_AI_PROVIDER_TIMEOUT_MS` to 15 minutes. Fine to try, not fine to put in front of
tenants.

## Which host to run this on

Everything above needs one thing that rules most platforms out: **a long-running
process**. `operate-server` runs its schedulers in-process — cron jobs, the dangling-
link prune, the notification drain, JWKS refresh, manifest-activation polling,
chain checkpoints. Serverless and edge runtimes stop the process between requests, so
those never fire. Vercel and friends can host `operate-web`, never the API.

| Path | Provider | Best when |
|---|---|---|
| One VM, everything, **free** | **Oracle Cloud** Always Free (Ampere A1) | You want the whole stack running at zero cost. Step-by-step: [`ORACLE.md`](./ORACLE.md) |
| One VM, everything | **Hetzner Cloud** (CCX + volume) | Pre-revenue, cost matters. Runs this compose file unchanged |
| Managed database, less ops | **Railway** / **Render** | You would rather not run Postgres yourself |
| Room to grow | **Fly.io** (apps + Managed Postgres + GPU machines) | Multi-region later — see the `residency` package |
| Regulated buyers | **AWS** / **GCP** / **Azure** | You need a signed BAA or DPA. Hetzner will not sign one |

Two notes that matter more than price:

- **Take managed Postgres earlier than feels necessary.** Point `PGHOST` at it and
  drop the `db` service — this compose file already supports that. Backups and PITR
  are the last thing you want to be writing yourself, and the `dr` package's RPO/RTO
  targets are aspirational without them.
- **Managed Postgres usually forbids C extensions**, so `pg_uuidv7` is unavailable.
  That is already handled: run `supabase/00-uuidv7.sql` once to define the pure-SQL
  `uuid_generate_v7()`. The migration applier accepts either.

## On Oracle Cloud (Always Free)

**A complete step-by-step runbook is [`ORACLE.md`](./ORACLE.md).** What follows is the summary and
the one architectural thing that is different there.

Of the free options this is the only one that can host the **whole** stack, and the
reason is the sentence above: the API needs a long-running process, and Always Free
gives you a real VM rather than a function. Vercel's free tier cannot host
`operate-server` at any price point — not a quota problem, a runtime-model one — so a
"free" Vercel deployment is always a partial one. Here nothing is split.

What the tier gives you, with one caveat worth checking before you plan around it:

| | Always Free |
|---|---|
| Compute | **Ampere A1 (arm64)**, 1–4 instances sharing the quota |
| | Oracle cut that quota from 4 OCPU / 24 GB to **2 OCPU / 12 GB** in June 2026 with no announcement, and reports of enforcement are inconsistent — check Oracle's [Always Free Resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm) page, not this table |
| | Also 2× AMD `E2.1.Micro` (1 OCPU / 1 GB). **Ignore these**: `pnpm -r build` across 87 packages plus `next build` will not complete in 1 GB |
| Block storage | 200 GB total, boot volumes included; 47 GB is the per-instance minimum |
| Egress | 10 TB/month |

**2 OCPU / 12 GB runs this comfortably.** The heaviest moment is the image build, not
serving.

### The one thing that is different on Oracle

Always Free compute is **arm64**, and until this commit `deploy/postgres/Dockerfile`
could not produce a working database image on it. It installed `pg_uuidv7` from the
project's GitHub release, which ships a single prebuilt `.so` built for x86_64 only —
and because installing it is a file copy, the build *succeeded* and produced an image
whose `CREATE EXTENSION` then failed at `initdb` time with a wrong-ELF-class error.
`ON_ERROR_STOP=1` turns that into an aborted initialisation, so the `db` container
never came up and nothing in the output pointed at the architecture.

It now installs `postgresql-$PG_MAJOR-pg-uuidv7` from the PGDG apt repository, which
publishes amd64 and arm64 and which the official `postgres` image already leaves
configured. No architecture is named anywhere, so the same Dockerfile builds on your
laptop and on the A1. The other three images (`node:22.23.5-bookworm-slim`, `caddy:2.11.9`,
`postgres:16.16-bookworm`) are already multi-arch, and each is pinned to an exact release, so a
rebuild on the A1 next month is the image this repository tested.

### Step by step

**1 — Account and region.** Sign up at `cloud.oracle.com`. A card is required for
identity verification and Always Free resources are not billed against it. Pick your
home region carefully: it cannot be changed, and A1 capacity varies by region.

**2 — Network.** *Networking → Virtual Cloud Networks → Start VCN Wizard → VCN with
Internet Connectivity.* Accept the defaults. This gives you a public subnet, an
internet gateway and a route table, which is all this needs.

**3 — Instance.** *Compute → Instances → Create instance.*

- Image: **Canonical Ubuntu 24.04** — make sure you pick the **aarch64** build.
- Shape: *Change shape → Ampere → `VM.Standard.A1.Flex`* → 2 OCPU, 12 GB.
- Networking: the VCN and public subnet from step 2, **assign a public IPv4 address**.
- Boot volume: raise it to **50 GB** (the 47 GB default leaves little room for images).
- Add your SSH public key.

If you get **"Out of host capacity"** you have not done anything wrong — A1 is heavily
subscribed. Try another availability domain, then retry on a loop; capacity is released
continuously.

**4 — Open 80 and 443, in both places.** This is the step that catches everyone,
because Oracle filters twice and fixing one half looks like the fix having failed.

*Networking:* open the subnet's security list and add two ingress rules — source
`0.0.0.0/0`, protocol TCP, destination port 80, then the same for 443.

*On the instance:* Oracle's Ubuntu images ship with `iptables` rules that reject
everything else, and they persist across reboots:

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80  -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

**5 — Docker.**

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl git
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER" && exec sg docker newgrp
```

**6 — Swap, if you took the 12 GB shape and want the build to be dull.** The image
build is the only memory-hungry step; 4 GB of swap means it cannot be the thing that
fails.

```bash
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

**7 — DNS.** Point two A records at the instance's public IP: `yourdomain.com` and
`api.yourdomain.com`. Both are needed — the `Caddyfile` serves the UI on the apex and
the API on `api.`, and Let's Encrypt will not issue until they resolve.

**8 — Bring it up.** Exactly the [First launch](#first-launch) steps above; nothing
here is Oracle-specific.

```bash
git clone <your fork> crossengin && cd crossengin/deploy
cp .env.example .env    # then set POSTGRES_PASSWORD, POSTGRES_APP_PASSWORD,
                        # DOMAIN, ACME_EMAIL,
                        # OPERATE_ADMIN_API_KEY, CREDENTIAL_PEPPER,
                        # OPERATE_TOKEN_SIGNING_KEY, CURSOR_ENCRYPTION_SECRET
                        # and AUDIT_CHAIN_SIGNING_KEY
docker compose up -d --build
docker compose logs -f api
```

The first build takes 10–20 minutes on 2 A1 cores. Then read the boot lines the
[Going to production (auth)](#going-to-production-auth) section lists — `[auth]` twice,
`[audit-chain]`, `[pg]`, `[cursor]` and `[read-state]` — and create your first tenant and user with
[Create your first tenant](#create-your-first-tenant) and
[Create your first user](#create-your-first-user). There is no sign-up page and no
forgot-password, so you create the first account yourself — five `curl` calls against
`127.0.0.1:8787` and no shell in the container, since the compose grants
`--credential-admin-role`; [The UI has a login](#the-ui-has-a-login) explains why.

**9 — Backups.** *Block Volume → your boot volume → Create Backup Policy.* Always Free
includes 5 volume backups, which is a snapshot story and not a PITR one. A volume
snapshot of a running Postgres is crash-consistent rather than transaction-consistent,
so pair it with a logical dump. Ad hoc, right now:

```bash
docker compose exec -T db pg_dump \
  -U "$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)" \
  "$(grep '^POSTGRES_DB=' .env | cut -d= -f2-)" \
  > "$HOME/crossengin-$(date +%F-%H%M).sql"
```

**For the scheduled one, follow [ORACLE.md § 13 Back up](./ORACLE.md#13-back-up) rather
than this section.** This walkthrough is an abridgement of that runbook, and what the
abridgement dropped is exactly the part that makes a dump a recovery point: the script,
the crontab line, the retention sweep and the verification — and this section pointing at
it, rather than holding a second copy of it, is deliberate: the sentence it used to end with
named a cron line that four paragraphs of abridgement had already removed. The stack's own
scheduler is the `backup` service under [Backups](#backups), which writes a
restored-and-verified dump every day into a volume on this host; keep the cron script or a
volume snapshot as the copy that leaves the disk.

### Should the UI go on Vercel instead?

You can: `operate-web` is a Next.js app and Vercel hosts it happily. On Oracle there is
little reason to, and two reasons not to.

What splitting costs you: the browser → UI → API hop stops being a private Docker
network and crosses the public internet, so it needs its own TLS and its own thinking
about who may reach `api.yourdomain.com`; and you lose the compose dependency that
makes `web` wait for the API's `/readyz`, which is what currently stops Caddy serving
502s from a UI pointed at an API that refused to boot.

What it buys you: a CDN edge and preview deployments. The UI is 15 pages of which 11
are statically prerendered, so the edge wins little, and every page is a proxy call to
the API on the Oracle box regardless.

So: **all on Oracle.** Put the UI on Vercel only if you want preview deployments for
UI work, and then set `OPERATE_API_URL` to `https://api.yourdomain.com` and keep the
API where it is.
