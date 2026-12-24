# The ERP and the pharma CRM on one free Oracle VM, with local AI

This guide puts CrossEngin (the ERP) and the pharma CRM on **one** Oracle Cloud Always Free Ampere A1
virtual machine, with a language model running on the same machine so that no AI request leaves it.
It is the single-VM stack in [`README.md`](./README.md) plus the files in `deploy/with-crm/`
(ADR-0614). Where another guide already covers a step, this one points at it rather than repeating
it, so the two cannot drift apart: [`ORACLE.md`](./ORACLE.md) for the VM, [`GO-LIVE.md`](./GO-LIVE.md)
for the first operator and the first customer, and the CRM repository's own `deploy/README.md` for
the CRM's internals.

## What you end up with

| Address | What answers |
|---|---|
| `https://cloud.<your domain>` | the ERP console (installable as an app, ADR-0552) |
| `https://api.cloud.<your domain>` | the ERP API, for integrations |
| `https://crm.<your domain>` | the CRM field web app **and** its API under `/v1`, on one origin |
| `https://<your domain>` (optional) | a static website, with `www.` redirected to it (ADR-0520) |

On the VM, one `docker compose` project runs:

- **One Postgres.** The CRM keeps its tables in a `crm` schema inside the ERP's database; it does not
  get a database of its own (CRM ADR-0001, option b). Every CRM read of ERP data goes over the ERP's
  HTTP API; the CRM's database role has no privilege on the ERP's `meta` schema at all.
- **The ERP**: the migrate chain, `api`, `web` and `backup`, exactly as in the ERP-only stack.
- **The CRM**: `crm-migrate`, `crm-api`, `crm-scheduler`, and `crm-web-files` (a one-shot that copies
  the CRM's built web app into a volume).
- **One Caddy**, the ERP's, with the CRM's site added. It gets the certificates for every name.
- **Ollama** with a Qwen 7B model, from `docker-compose.ai.yml`. The ERP's AI features use it; the
  CRM does not call a model.

The files:

| File | Purpose |
|---|---|
| `with-crm/docker-compose.crm.yml` | the overlay: the CRM services, the shared database and edge |
| `with-crm/Caddyfile` | imports `deploy/Caddyfile` unchanged and adds the CRM's site |
| `with-crm/.env.example` | the CRM's settings; copy to `with-crm/.env` |
| `with-crm/compose` | runs `docker compose` with both env files and all three compose files |

### What was and was not verified

Verified while writing this, without a Docker daemon: `./with-crm/compose config` renders the merged
project from a real checkout of the CRM and the two example env files, with the dependency order,
database roles, mounts and environment described below; Caddy 2.11.9 (the pinned image's release)
accepts the combined Caddyfile, including the import of the ERP's file and its global options; and
the CRM site's routing and the Android asset-links responses were exercised with that Caddy binary
against a stand-in API and stand-in files.

**Not** done here: building the images (on arm64 or anywhere), pulling the model, starting the
stack, anything in Oracle's or Cloudflare's consoles, and building the phone apps. Treat the
timings and memory figures for the model as estimates; the ERP's own service figures are the ones
measured in `docker-compose.yml`'s comments.

## 1. The Oracle account

1. **Sign up** at `cloud.oracle.com`. The **home region cannot be changed later**, and Always Free
   resources exist only in it. Choose by where your data must live and by capacity:
   - **Saudi Arabia**: Jeddah (`me-jeddah-1`) or Riyadh (`me-riyadh-1`), if your Saudi customers'
     data must stay in the Kingdom.
   - **United Arab Emirates**: Dubai (`me-dubai-1`) or Abu Dhabi (`me-abudhabi-1`).
   - **Europe**: Frankfurt (`eu-frankfurt-1`) has three availability domains, which helps when one is
     out of Ampere capacity; the Middle East regions have one each.
2. **Convert the account to Pay As You Go** the same day (*Billing & Cost Management → Upgrade and
   Manage Payment*). Always Free resources stay free on a Pay As You Go account, and Oracle's
   reclamation of *idle* Always Free instances (very low CPU, network and memory use for a week)
   does not apply to it. That matters while the VM serves few users. Check Oracle's Always Free page
   for the current wording of both rules.
3. **Set a $1 budget** at once, because on Pay As You Go a mistake (a larger shape, an extra
   volume) bills you: *Billing & Cost Management → Budgets → Create Budget*, scope the root
   compartment, amount **1** in your currency, and an alert rule on **actual** spend at **1%** of it,
   sent to your email. Any charge at all then emails you.
4. **Create the network**: ORACLE.md §3 (*Start VCN Wizard → VCN with Internet Connectivity*).
5. **Create the instance**: shape `VM.Standard.A1.Flex`, image **Canonical Ubuntu 24.04 (aarch64)**,
   a public IPv4 address, your SSH key, and a **boot volume of 100 GB** (Always Free includes 200 GB
   of block storage in total; the default 47 GB is tight once three images, their build cache and a
   4.7 GB model are on it).
   - **OCPUs and memory: 4 OCPU / 24 GB** if your tenancy offers it. ORACLE.md §1 records that
     Oracle's page has said **2 OCPU / 12 GB** since June 2026, with inconsistent enforcement. Use
     what the console lets you create, and read "Memory" below for the 12 GB case.
   - **"Out of host capacity"** is normal for Ampere: try another availability domain, retry at
     another time of day, or create the instance smaller and resize it later (*Edit → Shape*).
     ORACLE.md §4 has more.
6. **Open ports 80 and 443 in both places**, the subnet's security list **and** the instance's own
   `iptables`: ORACLE.md §5, which has the exact rules and commands. Oracle filters twice, so opening
   only one looks like nothing worked. Do not open 5432, 8787 or 11434: nothing outside the VM needs
   the database, the API's loopback port or the model.
7. **Install Docker and add swap**: ORACLE.md §6 and §7. The overlay needs Docker Compose 2.24 or
   later (`docker compose version`), for `extends` from another directory and `!override`.

## 2. DNS on Cloudflare

In Cloudflare *DNS → Records*, add `A` records pointing at the VM's public IPv4 address, all with
**Proxy status: DNS only (grey cloud)**:

| Name | For |
|---|---|
| `cloud` | the ERP console |
| `api.cloud` | the ERP API |
| `crm` | the CRM |
| `@` and `www` (optional) | the website, only if you set `SITE_DOMAIN` |

Grey and not orange: Caddy obtains its own Let's Encrypt certificates on the VM, and the orange proxy
terminates TLS at Cloudflare first, which breaks the certificate challenge (ORACLE.md §8). Add no
`AAAA` record; the VM has no IPv6 address. Check from your laptop that
`dig +short crm.<your domain>` prints the VM's address before you start the stack.

## 3. The code

Two checkouts on the VM, side by side:

```bash
sudo mkdir -p /opt && sudo chown "$USER" /opt
git clone <your fork of CrossEngin> /opt/crossengin
git clone <your fork of the pharma CRM> /opt/crm-pharma
```

Check out the branch each project deploys (GO-LIVE.md §3 says which for the ERP). The overlay builds
the CRM's images from `/opt/crm-pharma`; nothing of the CRM is copied into the ERP's checkout.

## 4. Secrets and settings

There are two env files, both read by `./with-crm/compose`, the second winning where both set a
value:

```bash
cd /opt/crossengin/deploy
cp .env.example .env
cp with-crm/.env.example with-crm/.env
chmod 600 .env with-crm/.env
mkdir -p with-crm/secrets
```

**`deploy/.env`, the ERP's.** Fill it in as GO-LIVE.md §4 describes (the database passwords, the
bootstrap key and the four signing secrets, each with its own generator line in the file). Two values
are specific to this layout:

```bash
DOMAIN=cloud.example.com          # the ERP console; the API is api.cloud.example.com
ACME_EMAIL=you@example.com
#SITE_DOMAIN=example.com          # only if you serve a website at the apex
```

**`deploy/with-crm/.env`, the CRM's.**

| Variable | What to put |
|---|---|
| `CRM_REPO` | `/opt/crm-pharma` |
| `CRM_DOMAIN` | `crm.example.com` |
| `CRM_APP_PASSWORD` | `openssl rand -hex 24`: the password of `crm_app`, the CRM's runtime role |
| `CRM_SESSION_KEY` | `openssl rand -base64 32`: signs the CRM's own sign-in sessions |
| `CRM_PASSWORD_PEPPER` | `openssl rand -base64 32`, a different value: mixed into every rep's password hash |
| `ERP_AGENT_KEYS_FILE` | leave empty; step 7 sets it once the first key exists |

Every example placeholder starts with `REPLACE_WITH_`. `./with-crm/compose up` refuses to start while
either file still holds one on an uncommented line, naming the variables (never their values), and
`crm-migrate` refuses a placeholder `CRM_APP_PASSWORD` itself; the CRM refuses its own placeholders
for the session key and the pepper.

**Keep copies of both files in a password manager, never beside the backups.** Losing
`CRM_PASSWORD_PEPPER` or the ERP's `CREDENTIAL_PEPPER` locks every person out of that system; a folder
holding the dumps and the env files is a takeover of every company on the VM, not just a copy of
their data.

## 5. Start it

```bash
cd /opt/crossengin/deploy
./with-crm/compose config > /dev/null     # catches a typo in either env file, starts nothing
./with-crm/compose up -d --build
```

The first `up` builds the ERP image, the ERP's Postgres image and the CRM's two images, and pulls
the model; on four Ampere cores expect it to take a long while (it was not timed here). Compose then
starts things in this order, each step waiting for the one before it to finish or to be healthy:

1. `db`, then the ERP's one-shots: `extensions` → `migrate` → `app-role` → `column-schema` →
   `eraser-role` → `document-indexes`.
2. `crm-migrate`, after **all** of those: the CRM refuses to migrate into a database with no ERP in
   it. It connects as the database owner to create `crm_app` (NOSUPERUSER, NOBYPASSRLS, owning only
   the `crm` schema) and its extensions, then switches to `crm_app` for its own tables.
3. `ollama` → `ai-pull` → the ERP `api` (as `crossengin_app`) and `web`; `crm-api` (as `crm_app`) and
   `crm-web-files`.
4. `caddy`, once the ERP `api` and `web` are healthy. It does **not** wait for the CRM, so a CRM
   problem cannot take the ERP's sites down; instead Caddy checks the CRM API's `/healthz` every ten
   seconds and answers 503 for the CRM's API paths while that is not 200.
5. `crm-scheduler` (as `crm_app`), once the ERP `api` is healthy. **Until step 7 gives it an ERP agent
   key it refuses to start and restarts in a loop**, saying no ERP credential is configured; that is
   expected, and nothing else depends on it.

Check it:

```bash
./with-crm/compose ps
curl -fsS http://127.0.0.1:8787/readyz                 # the ERP API, from the VM
curl -fsS https://crm.example.com/healthz              # the CRM API, through Caddy
curl -fsSI https://cloud.example.com/login | head -1   # the ERP console
```

The CRM's `/healthz` also checks that it is connected as a role row-level security applies to; if it
answers 503 the CRM is connected as the wrong role (or not up yet), and Caddy answers 503 for every
CRM API path until it recovers. `./with-crm/compose logs crm-api` says which.

## 6. The first company and the first people

**In the ERP**, follow GO-LIVE.md §6 (your own operator account) and §7 (a customer): either the
sign-up request form or `deploy/onboard-tenant.sh`, which creates a company, its administrator and a
password in one command. Note the company's id (a uuid) from the output: the CRM uses the **same**
id for the same company.

**In the CRM**, a company is provisioned with four inserts that cannot be done over the API (the
first administrator cannot appoint themselves; that is the CRM's four-eyes rule). They are in the CRM
repository's `deploy/README.md`, section *Provisioning a tenant*; `tenant_id` there is the ERP
company's id. Open a database prompt as the owner, with the credentials the `db` container already
holds:

```bash
cd /opt/crossengin/deploy
./with-crm/compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

After that, the CRM administrator signs in at `https://crm.<your domain>` and creates the reps, each
with a first password shown once (the CRM's `README.md`, on the CRM signing its own people in).

## 7. Connecting the CRM to the ERP

The CRM talks to the ERP as an **agent** of each company: an identity the ERP's own autonomy rules
govern (ERP ADR-0501, CRM ADR-0002), whose writes the ERP can hold for a person to approve. The
shipped ERP command already passes `--agent-admin-role erp_admin`.

1. **In the ERP**, as a person who holds `erp_admin` **and every role the agent will hold** (an agent
   may hold only roles its creator holds), open *Settings → Agents* and create the agent. The roles the
   CRM's guide suggests, and why, are in its `deploy/README.md` section *Setting it up (per company)*:
   `erp_viewer` plus `warehouse_clerk`, `erp_accountant` and `controller`. **Never `erp_admin` or
   `platform_admin`**: the CRM refuses an agent holding either. The ERP shows the agent's `cea_…` token
   **once**; copy it, and note the agent's id.
2. **On the VM**, write the token into the key file, readable only by the user the CRM image runs as
   (uid 10001), and never on a command line:

   ```bash
   cd /opt/crossengin/deploy
   sudo install -m 0400 -o 10001 -g 10001 /dev/stdin with-crm/secrets/erp-agent-keys
   # paste the cea_… token, press Enter, then Ctrl-D
   ```

   One token per company, separated by whitespace or newlines. To add a company later, rewrite the
   file with all of them. Then, once, set `ERP_AGENT_KEYS_FILE` in `with-crm/.env` to
   `/run/secrets/erp-agent-keys`, the path the scheduler sees that file at (the host directory is
   `deploy/with-crm/secrets`, or whatever `CRM_SECRETS_DIR` names).
3. **In the CRM's database**, point the company at that agent (the CRM's guide, *Provisioning a
   tenant*, insert 3): one row in `crm.erp_service_principal` with `credential = 'agent_key'` and the
   agent's id.
4. **Restart the scheduler** and read its first lines:

   ```bash
   ./with-crm/compose up -d crm-scheduler
   ./with-crm/compose logs --tail 50 crm-scheduler
   ```

   It logs `{"type":"credential","agentKeys":[…]}` with the tenant and agent ids (never a key). The
   scheduler reaches the ERP at `http://api:8787` over the compose network, so the call never leaves
   the VM and nothing is published for it.

Rotating the key without a gap, and who approves the CRM's expense requests in the ERP, are in the
CRM's `deploy/README.md` (*The ERP credential*).

## 8. Local AI

`docker-compose.ai.yml` runs Ollama beside the ERP and points the ERP's AI provider at it, so a design
request, an import mapping or a reading of a supplier bill stays on the VM.

- **The model**: `qwen2.5:7b-instruct-q4_K_M` (`OPERATE_AI_MODEL` in `with-crm/.env`), Qwen2.5 7B
  instruct quantised to 4 bits, about 4.7 GB. Qwen2.5 was trained for Arabic as well as English, and
  this tag is the same weights as the overlay's default `qwen2.5:7b-instruct`, named exactly. **It was
  not pulled or run here.** `ai-pull` downloads it on the first `up`.
- **Speed on CPU**: an estimate, not a measurement. Four Ampere A1 cores generate roughly 4 to 8
  tokens a second with a 7B 4-bit model, and read a prompt at a few tens of tokens a second. An ERP
  design prompt is about 4,000 tokens and may ask for up to 8,000 back, so one design takes from
  several minutes to tens of minutes; the overlay already allows the provider 15 minutes of silence.
  Short tasks (explaining a refusal, a record question) take tens of seconds. It is fine to try and to
  run occasionally; it is slow for many people at once.
- **Faster or better answers**: a hosted key instead (GO-LIVE.md §8); a larger model needs more than
  the 8 GB `OLLAMA_MEMORY_LIMIT` and is slower still on CPU.
- **Without local AI**: run `WITH_AI=0 ./with-crm/compose up -d`, and comment out `OPERATE_AI_MODEL`
  in `with-crm/.env` (a hosted provider refuses a model id it does not have).

## 9. Memory

Ceilings (`mem_limit`, each overridable in `with-crm/.env`) on a 24 GB VM. A container that passes its
ceiling is killed and restarted rather than taking the database down with it.

| Service | Ceiling | Typical use |
|---|---|---|
| `db` (both systems) | 2 GB | the ERP alone measured 80 MiB idle |
| ERP `api` | 1 GB | measured 101 MiB idle |
| ERP `web` | 512 MB | measured 106 MiB idle |
| `backup` | 512 MB | a few MiB between runs; up to 96 MB while copying off-host |
| `caddy` | 256 MB | small |
| `crm-api` | 512 MB | not measured |
| `crm-scheduler` | 512 MB | not measured |
| `ollama` | 8 GB | about 5 to 6 GB while the model is loaded (estimate); unloaded after 5 idle minutes |
| **Total of ceilings** | **13.25 GB** | leaves about 10 GB for the system, Docker and image builds |

The ERP figures are the ones measured in `docker-compose.yml`'s comments; the one-shot services run
for seconds and carry no ceiling.

**On a 2 OCPU / 12 GB VM** the model does not fit beside everything else with room to spare. Either
use a hosted key and `WITH_AI=0`, or set `OPERATE_AI_MODEL=qwen2.5:3b-instruct` and
`OLLAMA_MEMORY_LIMIT=4g` (weaker answers and faster; also not tried here), and keep
`DB_MEMORY_LIMIT=1g`. Keep the 4 GB of swap from ORACLE.md §7 either way: the image builds are the
hungriest moment.

## 10. Backups

The ERP's `backup` service dumps the **whole database**, which holds both systems: the ERP's `meta`
schema and the CRM's `crm` schema, in one dump. Each dump is restored into a scratch database before
it is kept, and that check counts the tables in every schema, so the CRM's tables are part of it.
That check has not been run here with the CRM's schema in the database; read the first run's log
(`./with-crm/compose logs backup`) for `restore check passed`.
README.md *Backups* covers the schedule, retention, the off-host copy to an S3-compatible bucket
(`BACKUP_S3_*`, optionally encrypted to an `age` key) and a manual restore. Set the off-host copy up:
a backup on the same VM does not survive losing the VM or the account.

Two consequences of one database:

- **A restore rolls both systems back together.** The CRM's guide (*Operating it*) explains why a
  replayed CRM write to the ERP is safe: the CRM mints each ERP record's id itself.
- **Back up what is not in the database as well**: `deploy/.env`, `deploy/with-crm/.env` (above all
  the two peppers), and `deploy/with-crm/secrets/` (agent keys can be reissued in the ERP, at the cost
  of a reconnect). The model and the certificates can be fetched again.

Restore a dump onto a fresh VM once, end to end, before real customers depend on it.

## 11. Upgrades

```bash
cd /opt/crm-pharma && git pull
cd /opt/crossengin && git pull
cd deploy
./with-crm/compose build
./with-crm/compose run --rm crm-migrate node packages/db/dist/bin/migrate.js --dry-run
./with-crm/compose up -d
```

- Take a backup first; neither system has down-migrations.
- The ERP's `migrate` runs before the CRM's on every `up`, as on the first one. Read the ERP
  README's *Upgrading to …* sections for any upgrade that needs a step of its own.
- The CRM's dry run changes nothing and exits 1 if an already-applied migration file was edited.
- `crm-web-files` copies the CRM's web app again on every `up`, so the browser never gets an old
  app beside a new API.
- After changing either env file, `./with-crm/compose up -d` recreates the containers whose settings
  changed.

## 12. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `with-crm/compose: still the example placeholder` | fill in the named variables in `.env` or `with-crm/.env` |
| `set CRM_REPO in with-crm/.env …` | `with-crm/.env` is missing a required value; the message names it |
| `crm-migrate` exits with `schema "meta" was not found` | the ERP is not in this database; check `./with-crm/compose logs migrate` |
| `crm-migrate` exits naming `CRM_APP_PASSWORD` | generate a real one (`openssl rand -hex 24`) |
| `crm-api` stays unhealthy | `./with-crm/compose logs crm-api`: a weak session key or pepper is refused at boot by name, and a 503 from `/healthz` means the wrong database role |
| `caddy` does not start | it waits for the ERP `api` and `web` to be healthy; look at whichever is not |
| the CRM answers 503 with no body | Caddy's health check finds the CRM API unhealthy: `./with-crm/compose logs crm-api` |
| `crm-scheduler` restarts | before step 7 that is expected; after it, a permission error on the key file means it is not owned by uid 10001 |
| certificate errors, or the site never answers | DNS not pointing at the VM yet, the record is orange-clouded, or one of Oracle's two firewalls is closed |
| `ollama` keeps restarting | killed at its memory ceiling: raise `OLLAMA_MEMORY_LIMIT` or use a smaller model |
| the ERP `api` refuses its AI model at boot | a hosted key is set beside `OPERATE_AI_MODEL=qwen…`; comment one of them out |
| "Out of host capacity" | ORACLE.md §4 |

## 13. Phones

### The CRM app (Android and iOS)

The CRM's phone app is its field web app inside a Capacitor shell: the same code as the browser
version, with the camera, push notifications and the offline outbox. Everything about building it is
in the CRM repository's `apps/mobile/README.md` and its ADR-0006. In short:

- **One build per environment**, with `CRM_API_BASE_URL=https://crm.<your domain>` baked in (the API
  is on the CRM's own origin under `/v1`).
- **Set `CORS_ALLOW_NATIVE_APP=true`** in `with-crm/.env` and `./with-crm/compose up -d crm-api`: the
  app's WebView is another origin (`capacitor://localhost` on iOS, `https://localhost` on Android),
  which the CRM API refuses until this is set.
- **Android** builds on Linux, so on this VM or any Linux machine: Node 24 for the Capacitor CLI, a JDK
  21 and the Android SDK, then `./gradlew assembleDebug` for an APK to install by hand and
  `./gradlew bundleRelease` for the `.aab` the Play Store takes. Keep the upload keystore outside both
  repositories. A Google Play developer account is a **one-off fee** (USD 25 at the time of writing);
  check Play Console's current requirements for new personal accounts, which have included a closed
  test with a minimum number of testers before the first production release.
- **iOS** needs a Mac with a current Xcode and an **Apple Developer Program** membership (an annual
  fee) to sign and publish. It cannot be built on Linux.
- **Push notifications** go through Firebase Cloud Messaging for both platforms; the scheduler needs
  the service account key (`FCM_SERVICE_ACCOUNT_FILE`, mounted under `with-crm/secrets`).

### The ERP console as an installed app

The console is an installable web app (ERP ADR-0552): in Chrome or Edge on a phone or a computer,
open `https://cloud.<your domain>` and choose *Install app*; on an iPhone or iPad, *Share → Add to Home
Screen*. It opens in its own window with its own icon, and needs no store. This is the recommended way
to put the ERP on a phone.

### A Play Store listing for the ERP console (optional)

If you want the console in the Play Store, wrap it in a **Trusted Web Activity**: an Android app that
opens the site full screen in Chrome, with no browser bar, once the site proves it belongs to the app.

1. On a machine with Node and a JDK: `npm install -g @bubblewrap/cli`, then
   `bubblewrap init --manifest=https://cloud.example.com/manifest.webmanifest` (it reads the console's
   name, icons and colours) and `bubblewrap build`. You get an `.aab` for Play and an APK.
2. Upload the `.aab` to Play Console with **Play App Signing** on. On the app's *App integrity* page,
   copy the **SHA-256 certificate fingerprint of the app signing key** (upper-case, colon-separated).
3. Prove the site belongs to the app. In `deploy/.env`:

   ```bash
   TWA_PACKAGE_NAME=com.example.erp.twa            # the package id you gave Bubblewrap
   TWA_SHA256_CERT_FINGERPRINT=AB:CD:…              # the app signing key's fingerprint, 32 pairs
   #TWA_SHA256_CERT_FINGERPRINT_2=                  # optional: your upload key, for an APK installed by hand
   ```

   Then `./with-crm/compose up -d caddy` and check
   `curl -s https://cloud.example.com/.well-known/assetlinks.json`. Caddy serves that file from these
   variables. Unset, or with a value of the wrong shape, the path answers 404, so nothing is claimed
   for an app that does not exist and a mistyped fingerprint is a visible 404 rather than JSON Android
   silently rejects. The ERP-only stack serves it the same way; it is not specific to this overlay.

**Why not the App Store as well:** Apple's review guidelines (*4.2 Minimum Functionality*) reject apps
that are mainly a website in a wrapper, and an app showing the console in a web view with nothing of
its own is the usual example. On iPhones, *Add to Home Screen* is the honest route for the console.
The CRM app has a better case, because it does work a website cannot (camera capture, push, offline
visits), but that is Apple's judgement at review time.

## What this setup does not do

- **One company's erasure in the ERP does not reach the CRM's tables.** The ERP's Article 17 deletion
  erases the ERP's own tables; the CRM watches for the ERP's tombstone and runs its own erasure (the
  CRM's `README.md`). Check both before you answer a deletion request.
- **The CRM's own settings beyond the ones above** (password-reset mail, push, billing, single
  sign-on) are configured exactly as in the CRM's guide; put the variables in `with-crm/.env`.
- **No high availability.** One VM, one database. The off-host backup is the recovery plan.
