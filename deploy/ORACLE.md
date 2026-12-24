# Launching CrossEngin on Oracle Cloud Always Free

A complete runbook. Every command is meant to be pasted in order, and each step says what
success looks like so you can tell a problem from a pause.

**Why Oracle for this stack.** `operate-server` runs its schedulers in-process — cron jobs, the
notification drain, JWKS refresh, manifest-activation polling, chain checkpoints — so it needs a
process that stays alive. Oracle's Always Free tier gives you a real VM, which is the only free
tier that can host the API at all. Vercel's free tier can host `operate-web` and never the API;
that is a runtime-model limit, not a quota.

**Time:** about 45 minutes, of which 20 is the first image build.
**Cost:** nothing, if you stay inside the limits in step 1.

---

## 0. What you need before you start

- A credit or debit card. Oracle uses it for identity verification; Always Free resources are not
  billed against it. You will also verify a phone number.
- A domain name you control, with access to its DNS records. Caddy gets a Let's Encrypt
  certificate automatically, and that needs two DNS records pointing at the VM.
- An SSH key pair. If you do not have one: `ssh-keygen -t ed25519 -C "crossengin-oracle"`.

---

## 1. The free tier, and the one number that moved

Check [Oracle's own Always Free page](https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm)
rather than any blog, including this one — the compute allowance was cut in June 2026 and reports
of enforcement are inconsistent.

| | Always Free |
|---|---|
| Compute | **Ampere A1 (arm64)**, 1–4 instances sharing the quota. Officially **2 OCPU / 12 GB** since June 2026 (was 4 / 24) |
| | Also 2× AMD `E2.1.Micro` at 1 OCPU / 1 GB. **Ignore these** — `pnpm -r build` across 87 packages plus `next build` will not complete in 1 GB |
| Block storage | 200 GB total, boot volumes included; 47 GB is the per-instance minimum |
| Egress | 10 TB/month |

**2 OCPU / 12 GB runs this comfortably.** The heaviest moment is the image build, not serving.

### The one thing that is different on Oracle

Always Free compute is **arm64**. Until recently `deploy/postgres/Dockerfile` could not produce a
working database image on it: it installed `pg_uuidv7` from the project's GitHub release, and
[those releases are x86_64 only](https://github.com/fboulnois/pg_uuidv7/issues/24). Because
installing the extension was a file copy, the build *succeeded* and produced an image whose
`CREATE EXTENSION` then failed at `initdb` with a wrong-ELF-class error — and the entrypoint runs
init scripts with `ON_ERROR_STOP=1`, so the container never came up and nothing in the output
pointed at the architecture.

It now installs `postgresql-$PG_MAJOR-pg-uuidv7` from the PGDG apt repository, which publishes
arm64. **If you forked this repository before that change, pull it before you build.** The other
three images (`node:22.23.5-bookworm-slim`, `caddy:2.11.9`, `postgres:16.16-bookworm`) are already
multi-arch, and each is pinned to an exact release.

---

## 2. Create the account

1. Go to `cloud.oracle.com` and sign up.
2. **Choose your home region carefully.** It cannot be changed afterwards, and Ampere A1 capacity
   varies a lot between regions. Pick one geographically near you that is not one of the two or
   three most popular.
3. Verify your phone and card. Decline the upgrade to Pay As You Go if offered; Always Free works
   on the trial account and keeps working after the trial credits expire.

---

## 3. Create the network

*Networking → Virtual Cloud Networks → **Start VCN Wizard** → "VCN with Internet Connectivity"*.

Accept every default and create it. That gives you a VCN, a public subnet, an internet gateway and
a route table — which is all this needs.

**Success looks like:** a VCN whose subnet list shows one *public* subnet.

---

## 4. Create the instance

*Compute → Instances → Create instance.*

- **Name:** anything.
- **Image:** *Change image* → **Canonical Ubuntu 24.04**. Check the architecture says **aarch64**.
- **Shape:** *Change shape* → **Ampere** → `VM.Standard.A1.Flex` → **2 OCPUs, 12 GB memory**.
- **Networking:** the VCN and public subnet from step 3. **Assign a public IPv4 address: yes.**
- **Boot volume:** tick *Specify a custom boot volume size* and set **50 GB**. The 47 GB default
  leaves very little room for container images.
- **Add SSH keys:** paste your public key (`cat ~/.ssh/id_ed25519.pub`).

Create it, and note the **public IP address**.

### "Out of host capacity"

You have not done anything wrong — A1 is heavily subscribed. Options, in order of effort:

1. Change the *availability domain* in the create dialog and try again.
2. Retry on a loop. Capacity is released continuously, so a retry every few minutes often lands
   within an hour.
3. Try a different region (this means a new tenancy, since the home region is fixed).

**Success looks like:** the instance shows **Running** and a public IP.

---

## 5. Open ports 80 and 443 — in *both* places

This is the step that catches everyone, because Oracle filters twice and fixing one half looks
like the fix having failed.

### 5a. The subnet's security list

*Networking → Virtual Cloud Networks → your VCN → Subnets → your public subnet → Security Lists →
Default Security List → Add Ingress Rules.*

Add two rules:

| Source CIDR | IP Protocol | Destination Port Range |
|---|---|---|
| `0.0.0.0/0` | TCP | `80` |
| `0.0.0.0/0` | TCP | `443` |

### 5b. The instance's own firewall

Oracle's Ubuntu images ship with `iptables` rules that reject everything else, and they persist
across reboots. SSH in and open the two ports:

```bash
ssh ubuntu@<YOUR_PUBLIC_IP>

sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80  -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

**Success looks like:** `sudo iptables -L INPUT -n --line-numbers | head -12` shows your two
ACCEPT rules above the REJECT rule at the bottom.

---

## 6. Install Docker

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
exec sg docker newgrp          # or log out and back in
docker run --rm hello-world    # should print "Hello from Docker!"
```

---

## 7. Add swap

The image build is the only memory-hungry step. 4 GB of swap means it cannot be the thing that
fails on a 12 GB shape, and costs you nothing when it is not needed.

```bash
sudo fallocate -l 4G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h                        # Swap: should show 4.0Gi
```

---

## 8. Point DNS at the VM

At your registrar, create **two** A records pointing at the instance's public IP:

| Name | Type | Value |
|---|---|---|
| `yourdomain.com` (or `@`) | A | `<YOUR_PUBLIC_IP>` |
| `api.yourdomain.com` | A | `<YOUR_PUBLIC_IP>` |

Both are needed: the `Caddyfile` serves the UI on the apex and the API on `api.`, and Let's
Encrypt will not issue a certificate until the name resolves to this machine.

**On Cloudflare DNS (free), set both records to *DNS only* — the grey cloud, not the orange one.**
Caddy obtains its own certificates by answering Let's Encrypt's challenge on this VM. The
orange-cloud proxy terminates TLS at Cloudflare, so the TLS-ALPN challenge cannot reach Caddy, the
HTTP challenge reaches it only while Cloudflare's *Always Use HTTPS* is off, and once a certificate
exists you are running two TLS hops whose SSL mode must be *Full (strict)* or the hop to this VM is
unauthenticated. Grey cloud avoids all three: Cloudflare only answers DNS. (You can turn the proxy on
later, deliberately, once you have read what it changes.) Add no `AAAA` record either: the instance
has no IPv6 address unless you configured one, and a client preferring IPv6 would be sent nowhere.

**Success looks like:** `dig +short yourdomain.com` and `dig +short api.yourdomain.com` both
return your IP. Give DNS a few minutes.

**Wait for this before you try the UI in a browser.** The login cannot work over plain HTTP and
fails silently when it is attempted — step 12 says exactly how — and the API's own bootstrap does
not need DNS at all, because the compose file publishes it on `127.0.0.1:8787` on the VM itself.
So there is nothing to gain by reaching for the IP address while you wait.

---

## 9. Clone and configure

```bash
git clone <YOUR FORK OF THIS REPO> crossengin
cd crossengin
git log --oneline -1                     # which commit you are about to build
cd deploy
cp .env.example .env
```

**Check which branch you are on before you build, because steps 11–14 depend on it.** The login,
the user registry and the console's password panel landed on the working branch
`claude/eloquent-archimedes-bn69tr` and `main` is behind it. On `main` the `api` command passes
neither `--platform-user-routes` nor `--credential-admin-role` and publishes nothing on the host —
so the route step 12 posts to is not registered and answers **404**, `127.0.0.1:8787` refuses the
connection, and creating a user needs the compose edit this page no longer tells you to make. A
bare `git pull` on `main` does not fix that — it is a different branch, not a newer commit:

```bash
git log --oneline origin/main -1                    # has it been merged since?
git fetch origin && git checkout claude/eloquent-archimedes-bn69tr
```

If `git log origin/main` already shows that work, stay on `main`; the check is one command and the
alternative is finding out at step 12. The arm64 database fix in step 1 is on **both**, so a plain
`git pull` is enough for that one.

Generate the seven secrets. Run each line and paste the output into the matching `.env` key:

```bash
# POSTGRES_PASSWORD, then POSTGRES_APP_PASSWORD — two different values. The second is the role the
# API connects as, which is not the superuser the first belongs to (README.md, "The database roles").
openssl rand -hex 24
openssl rand -hex 24

# OPERATE_ADMIN_API_KEY — the format is token:role:tenant, and the token is the credential.
echo "$(openssl rand -hex 24):platform_admin:00000000-0000-4000-8000-000000000001"

# CREDENTIAL_PEPPER, OPERATE_TOKEN_SIGNING_KEY, CURSOR_ENCRYPTION_SECRET, AUDIT_CHAIN_SIGNING_KEY — one each
for v in CREDENTIAL_PEPPER OPERATE_TOKEN_SIGNING_KEY CURSOR_ENCRYPTION_SECRET AUDIT_CHAIN_SIGNING_KEY; do
  echo "$v=$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))' 2>/dev/null \
    || openssl rand -base64 32)"
done
```

Then set the two plain values:

```
DOMAIN=yourdomain.com
ACME_EMAIL=you@yourdomain.com
```

To serve a website at the apex and the application one level down (`cloud.yourdomain.com`), set
`DOMAIN` to that subdomain and add `SITE_DOMAIN=yourdomain.com`; README.md's *Moving the application
to a subdomain* has the DNS records and what moving an existing deployment changes.

What each secret does, so you know what rotating one costs:

| Key | What it protects | Cost of changing it |
|---|---|---|
| `POSTGRES_PASSWORD` | the database | must match the volume; change before first boot |
| `POSTGRES_APP_PASSWORD` | the role the API connects as (`POSTGRES_APP_USER`, `NOSUPERUSER NOBYPASSRLS`, owning nothing), which is what makes the row-level-security policies apply | none: `app-role` re-sets it on every `up`, so change it and run `docker compose up -d` |
| `OPERATE_ADMIN_API_KEY` | the platform-admin credential — it can provision and delete tenants | invalidates that key |
| `CREDENTIAL_PEPPER` | password hashes, which `meta.users` holds with no RLS | **replacing it outright stops every password verifying.** Rotate it instead: keep the old value as `CREDENTIAL_PEPPER_RETIRED_<version>` and raise `CREDENTIAL_PEPPER_VERSION`, and each sign-in re-keys that user's hash — [README → Rotating the login pepper](./README.md#rotating-the-login-pepper) |
| `OPERATE_TOKEN_SIGNING_KEY` | session tokens; the public half is derived from it | every session gets one 401 and a re-login |
| `CURSOR_ENCRYPTION_SECRET` | the keyset cursor, which otherwise carries a classified field's plaintext | cursors in flight get one 400 and a restarted page walk |
| `AUDIT_CHAIN_SIGNING_KEY` | the Ed25519 key every audit-chain entry is signed with; the public half is derived from it | entries already written stay verifiable only if the old key's public half is listed in `AUDIT_CHAIN_TRUSTED_PUBLIC_KEYS` — the verifier trusts that set and not the key registry (ADR-0437), so a rotation that omits it reads every old entry `untrusted_key` and the integrity proof answers compromised; see [README → Rotating the audit-chain key](./README.md#rotating-the-audit-chain-key) |

Generate these four as **base64**, as above, and not as hex: hex draws from only 16 characters,
and the boot's floor is 16 distinct byte values, so a hex string is refused as `too_uniform`
whenever it happens to miss one of them — roughly half the time at 48 characters.

**Leave `COLUMN_ENCRYPTION_SECRET` unset.** The default `erp-core` declares no `phi`/`regulated`
field, so nothing would use it. `erp-healthcare` and `erp-government` do declare them — and
switching `OPERATE_PACK` to either is **refused at boot on the shipped `--store pg` whether or not
this secret is set**, because the JSONB store cannot encrypt a column and would hold those fields in
the clear. Setting the secret alone does not get you there: serving one of those packs means
`OPERATE_STORE=pg-columns` in `.env` *and* this secret, and `deploy/docker-compose.yml`'s comment
above the `--pack` flag says what else that switch brings with it. Set the store in `.env` rather
than editing `--store` in the command: the `column-schema`, `app-role` and `eraser-role` steps read
the same variable, so `docker compose up` creates the per-entity tables as the owner, grants them to
the app and deletion roles in that order, and provisions the per-company schema owner an industry
pack needs on that store (ADR-0547) — with no step to run by hand.

---

## 10. Bring it up

```bash
docker compose up -d --build
docker compose logs -f api
```

The first build takes **10–20 minutes** on 2 A1 cores. Expect five one-shot steps to run and
exit 0 — `extensions`, `migrate`, `app-role`, `eraser-role` and `document-indexes` — then `api` to
boot, then `web`, `caddy` and `backup`. `docker compose ps -a` shows the one-shots as `Exited (0)`;
any other exit code stops `api` from starting, and `docker compose logs <step>` names why.

> **If `migrate` exits 1 here, this is the arm64 case and the most likely single failure on Oracle.**
> `docker compose logs migrate` will say `PRECONDITIONS FAILED — no statements were executed …
> [MISSING_EXTENSION] uuid_generate_v7() is required`. The earlier postgres image installed
> `pg_uuidv7` from a GitHub release whose only prebuilt `.so` is x86_64, so on an Ampere A1 shape
> `CREATE EXTENSION` failed at initdb — and because the entrypoint runs
> `/docker-entrypoint-initdb.d` **only** on the first initialisation of an empty data directory, a
> volume created then is never repaired by a later image. `git pull && docker compose up -d --build`
> fixes it without losing data: the image now installs the extension from PGDG (which publishes
> arm64), and the one-shot `extensions` service issues `CREATE EXTENSION IF NOT EXISTS pg_uuidv7` on
> every `up`. See *If `migrate` exits 1* in `deploy/README.md` for the by-hand form and the other
> reasons.

The boot is talkative — a dozen surveys report what this manifest and this store can and cannot
do — and these are the ones that tell you the deployment is *configured* rather than merely
running. They appear in this order, interleaved with the rest, and the four `[auth]` lines are
deliberately **not adjacent**: each is said at the point the thing it describes is actually wired,
so the first lands before the database is even opened and the last two after everything else has
mounted.

```
[auth] api-key specs: 0 from argv, 1 from OPERATE_API_KEY_SPECS — none on the command line
[pg] database channel: PGSSLMODE=prefer — the server may decline TLS …
[list] declared surfaces: all serveable on --store pg
[cursor] cursor sealing: sealed …
[cursor] cursor disclosure: sealed …
[auth] credential login: enabled (kid login-v1, public key …)
[auth] credential routes mounted: POST /v1/account/password (self) and POST /v1/platform/users/{id}/credential for roles: platform_admin
[auth] serving /v1/auth/token (session ttl 3600s, lockout after 10 failures for 900s)
```

Two further `[auth]` lines appear later and are **per-request rather than per-boot**, so do not look
for them at startup: `login refused <reason>: <detail>`, which is where a failed sign-in explains
itself to you and not to the caller, and `user <id> credential re-hashed at current scrypt
parameters`, the first time someone signs in after the cost floor has been raised.

Rather than scrolling the log for them:

```bash
docker compose logs api | grep -E '\[(auth|pg|cursor|list)\]'
```

What to do when one of them says something else:

- **`credential login: refused …`** names the variable it wants, and it is fatal rather than
  degraded: the API exits on it, so this line is followed by one `fatal:` line and nothing else.
  See *When it does not come up* below for why that does not read as `unhealthy`.
- **`credential routes mounted: … (self) only`** means `--credential-admin-role` is not granted, so
  setting *another* person's password still needs a shell. The shipped compose grants it to
  `platform_admin`; seeing this means you are on a commit that predates it (step 9).
- **`cursor disclosure: plaintext_disclosing`** means `CURSOR_ENCRYPTION_SECRET` is unset. It is the
  *disclosure* line that says so and not the sealing line, which reports `absent` for the same
  cause — two lines, because sealing is about this deployment's configuration and disclosure is
  about what the manifest you are serving actually exposes.

**Success looks like:** `docker compose ps` shows `api` **healthy** (not just *running* — the
healthcheck polls `/readyz`), and from the VM:

```bash
curl -s http://127.0.0.1:8787/readyz
# {"status":"ready","checks":[{"name":"postgres","outcome":"ready"}]}
```

That address rather than the public one because the compose file publishes the API on
`127.0.0.1:8787` — loopback only — so it answers before DNS has propagated and before Caddy holds
a certificate. Once both are in place the same check answers at `https://api.yourdomain.com/readyz`,
through Caddy.

### When it does not come up

```bash
docker compose ps                      # which service, and is it healthy?
docker compose logs api | tail -40     # the API's own refusals are explicit and named
docker compose logs db  | tail -20     # an init failure means the container never started
docker compose logs caddy | tail -20   # certificate problems live here
```

The API's boot refusals are deliberate and each names its remedy — a classified pack with no
`COLUMN_ENCRYPTION_SECRET`, an undischargeable ABAC obligation, `envelope` mode on a deployment
that encrypts nothing. They exit the process on purpose, which is why `web` waits on the API's
health rather than on its start.

**A refused boot does not show up as `unhealthy`, and that is worth knowing before you spend time
in `docker compose ps`.** A refusal throws; the binary's top-level handler writes one `fatal: …`
line to stderr and exits 1; and `api` is `restart: unless-stopped`, so compose respawns it
immediately. What you see is `api` restarting on a loop and a healthcheck that simply never passes
— no "unhealthy" anywhere, and nothing in `ps` naming a cause, because the process never lived long
enough to be probed. The log is the only place the reason exists:

```bash
docker compose logs api | grep 'fatal:'
```

---

## 11. Create your first tenant

The token half of `OPERATE_ADMIN_API_KEY` is everything before the first colon — read it out of
`.env` rather than retyping a credential:

```bash
# Run from crossengin/deploy, so .env is beside you.
ADMIN=$(grep '^OPERATE_ADMIN_API_KEY=' .env | cut -d= -f2- | cut -d: -f1)

# http://127.0.0.1:8787 and not https://api.yourdomain.com: the compose file publishes the API on
# the loopback interface for exactly this moment, when DNS may not have propagated and Caddy may
# hold no certificate yet. Both reach the same API; from anywhere but the VM, use the public name.
curl -sS -X POST http://127.0.0.1:8787/v1/platform/tenants \
  -H "x-api-key: $ADMIN" -H 'content-type: application/json' \
  -d '{"slug":"acme","name":"Acme Ltd","tier":"small","region":"eu"}'
```

Note the returned tenant `id`. The `schema_name` is derived from the slug. Hard deletion is
deliberately not on this surface — that is the audited GDPR flow behind
`--tenant-deletion-routes`.

---

## 12. Create your first user — two curl calls, no shell

There is no sign-up page and no forgot-password, because a fresh deployment has **no mail
channel**. So you make the first account deliberately — but not from inside the container.

This section used to say one password had to come from a shell, and gave the reason as: setting a
password in the console means being signed in to the console, which means already holding one.
That is true of the *console* and false of the *route*.
`POST /v1/platform/users/{id}/credential` is authorised by the `--credential-admin-role` grant,
which the shipped compose passes, and `$ADMIN` from step 11 satisfies it — measured on a stack
holding no password anywhere, that call answers 200 with `x-api-key` alone. `set-credential` is
still the right answer when the API is refusing requests or when a deployment grants no
credential-admin role, and it is below as the fallback. After the first account,
**Platform → Users** does the same thing in the browser and each person changes their own password
at `/account`.

**Nothing to mount.** The shipped `docker-compose.yml` already passes
`--platform-user-routes --platform-user-role platform_admin` (the registry) and
`--credential-admin-role platform_admin` (the password panel), so there is no compose edit to make
here — check with `grep platform-user docker-compose.yml` if you want to see it. Both grants are
deliberately *separate* from `--platform-admin-role`, because the people who may create tenants need
not be the people who may mint identities inside them or take one over; on a single-operator
deployment they are one person, which is why the shipped file points all three at `platform_admin`
— two of them written out and the third by default. A deployment that wants those populations to
differ changes one line each. Re-adding a flag that is already there is at best noise, and
hand-editing that list is where a neighbouring flag goes missing.

### Which role to grant, and why it is a fork

**A session carries every role its membership grants** — primary first, then the secondaries, all
of them in the token's `scope` and all of them read by the gateway. This section used to say the
opposite (*"the gateway takes `scope[0]` and `secondaryRoles` is populated by nothing anywhere"*),
which was true until ADR-0369 and is the reason the fork below used to end in advice to keep a
spare tenant for yourself. You do not need one. The two jobs still do not overlap, so the fork is
real — it is just answered by one membership now:

| Grant this | …and they reach |
|---|---|
| `platform_admin` | `/v1/platform/*` — **Platform → Tenants**, **Platform → Users** (including setting other people's passwords), **Platform → Design Reviews** |
| `erp_admin` | the ERP entity pages under `/e/…`, tenant settings at `/admin/settings`, and the **AI Studio** at `/setup` |

Neither reaches the other's surfaces, and in both directions it is a 403 rather than a missing
link — the sidebar shows every section to everyone and the API is what refuses. `platform_admin` is
not one of the fifteen roles `erp-core` declares, so a session carrying it has no entity permissions
at all and every ERP page comes back empty. The two exceptions are the AI Studio and tenant
settings: the shipped compose passes `--ai-design-role` and `--admin-role` **twice each**, naming
`erp_admin` and `platform_admin`, so an operator holding only `platform_admin` can still design and
configure. Going the other way, `/v1/platform/*` is guarded by `--platform-admin-role`, which
defaults to `platform_admin` alone, so a customer's own `erp_admin` never reaches the platform
console — including **Platform → Design Reviews**, which is why only the operator can approve a
design.

**One person doing both jobs is one membership with both roles.**
`meta.user_tenant_membership` is `UNIQUE (user_id, tenant_id)` — one *row* per person per tenant —
and that row carries `primaryRole` **and** `secondaryRoles`, every one of which reaches an
authorization decision since ADR-0369. So grant
`primaryRole: platform_admin, secondaryRoles: ["erp_admin"]` and you hold both columns of the table
above from one login: measured on `erp-core`, that reaches 250 of 255 (entity, operation) pairs
where `platform_admin` alone reaches 0. The primary is the one the sidebar shows under *Signed in
as* and the only one an api-key can express, which is the whole of why it still matters which is
which.

The commands below do exactly that. Two notes: a role name may not contain a space (the scope claim
is space-delimited, so the grant is refused saying so), and an undeclared role is warned about at
the grant rather than refused — `platform_admin` is deliberately not one of `erp-core`'s fifteen,
so that warning is expected here and names the catalog.

```bash
# Still on the VM, in crossengin/deploy, with $ADMIN set from step 11.
TENANT=<the tenant id from step 11>
USER_ID=$(cat /proc/sys/kernel/random/uuid)   # the kernel's own generator; needs no package

# 1. Provision the principal and its tenant membership in one call. Note the body is NESTED:
#    `user` and `membership` are separate objects and the schema is strict, so the flat form is a
#    400 every time. `id` is accepted because the id that needs a row is one the deployment may
#    already have committed to in an --api-key spec.
curl -sS -X POST http://127.0.0.1:8787/v1/platform/users \
  -H "x-api-key: $ADMIN" -H 'content-type: application/json' \
  -d "{\"user\":{\"id\":\"$USER_ID\",\"email\":\"you@yourdomain.com\",\"displayName\":\"You\"},
       \"membership\":{\"tenantId\":\"$TENANT\",\"primaryRole\":\"platform_admin\",
                       \"secondaryRoles\":[\"erp_admin\"],\"status\":\"active\"}}"

# 2. Set the password — over HTTP, with the same key. Authorised by --credential-admin-role, which
#    the shipped compose passes, so this needs no session and no shell. The route refuses the
#    caller's own id (`self_not_permitted`): changing your own password is /account, which proves
#    possession of the current one instead.
curl -sS -X POST "http://127.0.0.1:8787/v1/platform/users/$USER_ID/credential" \
  -H "x-api-key: $ADMIN" -H 'content-type: application/json' \
  -d "{\"confirmUserId\":\"$USER_ID\",\"password\":\"<a strong password>\"}"
```

**If that call is refused**, `set-credential` is the fallback and takes the password from the
ENVIRONMENT and never from argv, because argv is readable by anyone who can run `ps` — the
subcommand refuses `--password` by name. It runs inside the api container, which is where
`CREDENTIAL_PEPPER` and the `PG*` variables already are; run it anywhere else and you have to
supply them yourself, and a pepper that differs from the server's stores a hash no login can
verify.

```bash
docker compose exec -e OPERATE_NEW_PASSWORD='<a strong password>' api \
  node apps/operate-server/dist/bin/operate-server.js set-credential \
  --user "$USER_ID" --confirm-user "$USER_ID"
```

`status` has no default: `active` grants access now, `invited` only promises it, and only an
active membership resolves as a notification recipient. The user id is typed **twice** on both
forms deliberately — `confirmUserId` on the route, `--confirm-user` on the subcommand — because
this overwrites a credential, so naming the wrong user locks a real person out and hands their
account to whoever chose the password. There is no `--yes`, because a flag meaning "I meant it"
can be pasted from a runbook without reading the id.

**Log in over HTTPS, because over plain HTTP it fails silently.** The session cookie is set
`Secure` whenever `NODE_ENV=production`, which the compose file sets on `web` — so on a plain-http
path the browser *discards* the cookie the login just issued: the POST returns 200, the page does a
full reload, `middleware.ts` finds no cookie, and you land back on a freshly-mounted sign-in form
with no error on it, because the error state belongs to the page that navigated away. It reads
exactly like a wrong password, and an operator who tries this before DNS resolves will conclude the
password is wrong and re-run `set-credential`. Use `https://yourdomain.com`. Reaching the VM by IP
address does not show you this either — an IP matches neither site block in `deploy/Caddyfile`, so
Caddy answers it rather than the UI — so anything other than the sign-in form means DNS or the
certificate, not the credential.

**Success looks like:** `{"userId":"…","credentialSet":true,…}` from the route, or
`set-credential: ok` from the fallback. Then open `https://yourdomain.com`, type the
tenant's **slug** (`acme`) as the workspace, your email and the password, and you should land in
the console. From there on nobody needs a shell: **Platform → Users** provisions the next person
and sets their first password, **Platform → Tenants → one tenant** grants them a membership, and
they change their own password at `/account`.

---

## 13. Back up

Always Free includes 5 block-volume backups. Set a policy:

*Block Volume → your boot volume → Create Backup Policy → Bronze* (weekly full, monthly).

**That is a snapshot story, not a point-in-time one**, and a volume snapshot of a *running*
Postgres is crash-consistent rather than transaction-consistent. Pair it with a logical dump:

```bash
mkdir -p ~/backups
cat > ~/backups/dump.sh <<'SH'
#!/bin/bash
# `pipefail` is why this is six lines and not three, and leaving it out is how a backup
# story becomes a destroyed one. `pg_dump` is the NON-FINAL element of the pipe, so
# without it a dump that dies mid-stream still produces a VALID gzip of a PARTIAL dump:
# the pipeline exits 0, `set -e` never fires, cron says nothing, and the sweep at the end
# runs anyway. Measured on the form this section used to ship: ONE failing run, against a
# directory holding one dump older than the retention window, exits 0, prunes the good
# dump, and leaves a `gunzip -t`-valid gzip of a one-line partial in its place. It does
# not take fifteen quiet days — it takes one.
set -euo pipefail
# Everything this script says goes to one log, because the diagnosis must not be in the
# backup file (a truncated gzip says nothing useful) and must not depend on infrastructure
# this runbook does not install: cron mails a job's output only where an MTA is configured,
# and nothing below installs one or sets MAILTO. So a failure is RECORDED here rather than
# announced — strictly better than the void it used to go to, and still a file you have to
# read. If you want it pushed, set MAILTO and install an MTA, or point a monitor at this log.
# Bounded to its last 1000 lines first, because a nightly append with no rotation grows for as
# long as the VM lives. Through a temporary file and one rename, so a trim that fails leaves the
# old log whole rather than empty — and `|| true`, because a log that cannot be trimmed is no
# reason to skip tonight's backup.
log=/home/ubuntu/backups/dump.log
if [ -f "$log" ]; then
  { tail -n 1000 "$log" > "$log.trim" && mv -- "$log.trim" "$log"; } || rm -f -- "$log.trim" || true
fi
exec >> "$log" 2>&1
echo "=== $(date -Is)"
cd /home/ubuntu/crossengin/deploy
out="/home/ubuntu/backups/crossengin-$(date +%F-%H%M).sql.gz"
tmp="$out.partial"
# The invariant this buys: ~/backups holds verified dumps and nothing else. A run that
# fails anywhere leaves the directory exactly as it was, so a later reader never has to
# ask whether a file there is this minute's half-written one.
trap 'rm -f "$tmp"' EXIT
docker compose exec -T db pg_dump -U crossengin crossengin | gzip > "$tmp"
gunzip -t "$tmp"
mv -- "$tmp" "$out"
# Reachable only if everything above succeeded, which is the point: under `set -e` a
# failed dump or a failed verify never gets here, so the retention sweep cannot be the
# thing that leaves this deployment with nothing restorable. `*.partial` does not match
# `*.sql.gz`, so an in-flight dump is excluded by the glob rather than by a race.
find /home/ubuntu/backups -name 'crossengin-*.sql.gz' -mtime +14 -delete
SH
chmod +x ~/backups/dump.sh
( crontab -l 2>/dev/null; echo "17 3 * * * /home/ubuntu/backups/dump.sh" ) | crontab -
```

**Check the dumps now, while nothing depends on them.** An untested backup is a hope. And
`~/backups/dump.log` is where a failed run says why — read it, because nothing mails it to you:

```bash
gunzip -t ~/backups/crossengin-*.sql.gz                # 1. each WHOLE stream decompresses
gunzip -c ~/backups/crossengin-*.sql.gz | head -40     # 2. and it is SQL, not an error page
for f in ~/backups/crossengin-*.sql.gz; do             # 3. and `pg_dump` reached the end
  gunzip -c "$f" | tail -5 | grep -q 'PostgreSQL database dump complete' \
    || echo "INCOMPLETE: $f"
done
```

**That order is the whole of it, and step 2 alone — which is what this section used to
run — cannot fail for the thing step 1 catches.** A dump truncated at any later byte still
carries its preamble verbatim, and `head` closes the pipe before `gunzip` ever reaches the
trailing CRC, so the check came back clean on exactly the file you must not trust.
Measured: a gzip with its last 30 bytes removed prints its first three lines and exits 0
under step 2, and answers `unexpected end of file` with exit 1 under step 1.

**Step 3 is not a third opinion on the same question — steps 1 and 3 catch *disjoint*
failures, which is why both are here.** An *empty* input is a perfectly valid gzip: the
20-byte file the old script left behind on a dump that never started passes step 1 with
exit 0 and prints nothing under step 2, so neither of the first two can see it — and this
directory is exactly where those remnants are. Step 3 answers `0` on it. Conversely a
*late* truncation leaves the terminating line intact in the decompressible prefix, so step
3 passes and step 1 is the one that catches it. Measured both ways.

The `| tail -5 |` in the middle of step 3 is load-bearing rather than tidy. `tail` cannot
emit anything until the stream **ends**, so `gunzip` always runs to completion; written as
a bare `gunzip -c "$f" | grep -q …` the `grep` matches early, exits, and `gunzip` takes
SIGPIPE — measured at 200 non-zero exits in 200 trials over a 16,590-line dump, i.e. it
would report every good dump as broken, where the form above is 0 in 200.

**Be honest about what this is not.** Verifying the bytes is not restoring them: a real
restore test loads a dump into a scratch database and reads a row back, and nothing here
does that. These three commands tell you the file is a complete, decompressible SQL dump
that `pg_dump` finished writing — which is the failure mode a silent cron produces, and
not the only one there is.

The compose stack also runs a `backup` service of its own ([README → Backups](./README.md#backups)):
a custom-format dump every day that is **restored into a scratch database** and compared with the
source before it is kept, which is the restore test the three commands above are not. Its dumps
sit in a Docker volume on this VM's boot volume, so on their own they survive nothing that loses
the disk — which is what the next step is for.

### 13a. Copy every backup off the VM, into Object Storage

Always Free includes 20 GB of Object Storage, and the backup service can upload each verified dump
there itself through Oracle's S3 compatibility API ([README → The off-host copy](./README.md#the-off-host-copy)).
Four things to make in the console, then four lines in `.env`:

1. *Storage → Buckets → Create Bucket*, e.g. `crossengin-backups`, Standard tier, in your home
   region. Leave it private. Turn on **Object Versioning** if you want a deleted copy to be
   recoverable, and add a lifecycle rule that deletes previous versions after, say, 30 days.
2. Note the **namespace** on the bucket's page (or *Tenancy details → Object storage namespace*)
   and your region identifier (`eu-frankfurt-1`, `us-ashburn-1`, …).
3. *Profile → My profile → Customer secret keys → Generate secret key*. The secret is shown once;
   copy it then. The access key is the long ID in the list. This is the S3 credential pair. A user
   of its own, in a group whose policy allows only
   `manage objects in compartment <yours> where target.bucket.name='crossengin-backups'`, is the
   narrow form — the key can then write and delete that bucket's objects and nothing else.
4. On your own machine (not the VM), make the encryption key pair and keep the private half safe:
   `age-keygen -o crossengin-backup.key` (Ubuntu: `sudo apt install age`). The printed
   `Public key: age1…` goes in `.env`; the file stays with you.

```bash
cd ~/crossengin/deploy
cat >> .env <<'ENV'
BACKUP_S3_ENDPOINT=https://<namespace>.compat.objectstorage.<region>.oraclecloud.com
BACKUP_S3_REGION=<region>
BACKUP_S3_BUCKET=crossengin-backups
BACKUP_S3_ACCESS_KEY_ID=<the access key from step 3>
BACKUP_S3_SECRET_ACCESS_KEY=<the secret from step 3>
BACKUP_ENCRYPTION_RECIPIENT=<the age1… public key from step 4>
ENV
docker compose up -d backup
docker compose logs -f backup    # "[backup] off-host: uploaded and verified crossengin/crossengin-….dump.age"
```

Leave `BACKUP_S3_CHECKSUM` at `md5` here: Oracle checks every request's `Content-MD5` but its ETags
are not MD5 digests, so after the upload the service can check a stored copy only by its size (and
that the digest metadata it wrote is there), and says nothing about the ETag. Every part was
checked against its `Content-MD5` when Oracle accepted it, and a restore checks the decrypted
dump's SHA-256 against the one the copy records. A copy that fails that check is deleted and the
service turns **unhealthy** in `docker compose ps`, exactly as for a failed restore, retrying only
the upload every ten minutes. It keeps the newest 30 copies (`BACKUP_S3_KEEP`) — at a daily dump,
a month.

**Restore from the bucket** — the procedure for the day this VM is gone — is in
[README → Restoring from the bucket](./README.md#restoring-from-the-bucket): bring up `db` alone on
the new VM, `crossengin-offsite fetch latest`, decrypt with the key you kept, `pg_restore`, then
`docker compose up -d`. Try it once now on a second database, while nothing depends on it.

Keep `~/backups/dump.sh` and its crontab line anyway if `~/backups` is where you copy from to
somewhere else of your own — which is why its `pipefail` and its verify-before-prune are not
fussiness.

---

## 14. Turn the rest of the platform on

The shipped `docker-compose.yml` passes the request path, the login, the identity surface and the
AI Architect — `--platform-admin`, `--platform-user-routes`, `--credential-login`,
`--credential-admin-role`, `--idempotency-store pg` and `--ai-design` — plus **two** that used to be
rows in the table below and are now defaults: `--notification-drain-ms 15000` (nothing is delivered
without it, in-app notices included) and `--tenant-status-gate`.

A third is a default and was **never** in that table, which is worth saying rather than quietly
lumping with the other two:
`--read-state-routes --read-state-role erp_admin --read-state-role platform_admin` is what makes the
console's **Notifications** page and its unread badge show real per-viewer read state rather than a
count of recent notices. It was not an available flag you could have turned on and left off — it was
withheld, on the stated ground that the console had no page able to display what the badge counted,
so turning it on would have replaced a decaying approximation with a true number nothing could
reduce. That page exists now, so the flag is on. None of the three is in the table.

The read-state grant is per role and the boot line names the roles it was given — a membership
carrying a role that is not on that line falls back to the approximation silently, so add another
`--read-state-role` line for each role your people actually hold.

The AI assist features are on as well (ADR-0492 – ADR-0499): `--record-import` (the console's
**Import** page, which writes nothing itself) and `--unusual-entries-role erp_admin
--unusual-entries-role controller` (the read-only **Review** page), plus four that need nothing
beyond `--ai-design`: revising a design, the plain-language design summary, plain-English record
questions and explaining a refusal. With no AI provider configured they answer 503 and the
deterministic halves still work. All of them share the design's monthly ceiling. One is left off on
purpose: with a vendor model, reading a supplier bill sends the whole document to that vendor, so
`--ai-document-extraction-vendor` is a commented-out line for you to uncomment once you have decided
that is acceptable for your suppliers' data. With the self-hosted model it needs no flag.

Background jobs are on too: `--workflow-workers`, `--schedule-ms 60000 --schedule-all-tenants`,
`--emit-entity-events` and `--job-actor-role erp_admin`, which run the five `erp-core` jobs that
have handlers (see below). **They change what the books say** — depreciation posts journal entries,
past-due invoices move to `overdue`, the reorder job drafts purchase orders and a fulfilled sales
order raises an invoice — so read the paragraph below before the first month-end. What is still
off is the rest of the table. (Audit rows *are* anchored and verified by default once
`AUDIT_CHAIN_SIGNING_KEY` is set.)

| Flag | What it turns on | Needs |
|---|---|---|
| `--rate-limit-policy …` | your own post-authentication limit, every decision written to `meta.rate_limit_decisions` — counted per process, so not cross-replica | a `command:` line |
| `--workflow-workers` | the timer, activity and job workers — without this a due timer never fires | **passed already** — five jobs have handlers (see below) |
| `--schedule-ms 60000` | the manifest's scheduled jobs | **passed already**, with `--schedule-all-tenants` |
| `--checkpoints` | the periodic chain checkpoints the truncation check needs | **passed already** — ADR-0406 |
| `--integrity-proof` | the periodic audit-integrity verification | **passed already** — ADR-0406 |
| `--deletion-capability k=v` ×6 | GDPR Article 17 — `--tenant-deletion-routes` and the `--deletion-runner-ms` runner each refuse to mount without it (the other two deletion surfaces do not gate on it) | six `command:` lines, and six decisions (below) |
| `--deletion-subject-scope tenant` | the Article 17 **runner** — it does not mount without it | a `command:` line, and a decision (below) |
| `AUDIT_CHAIN_SIGNING_KEY` | the hash-chained audit trail | an **environment** line, and one generated secret |

The last column is the honest part, and **four of these rows changed in ADR-0406** — this table
used to read `a **file**` four times and `none of it is a command: line` underneath. Two of the four
are now passed by the shipped compose, the Article 17 declaration is six inline flags instead of a
file, and the chain's key is an environment variable instead of a file holding a private key. What
is left in that column is **five** flags wanting `command:` lines — ten lines, since the Article 17
declaration is six of them — and one `environment:` line, so the four **file**-taking flags this
section was written about are down to none.

**The route that exists for a config file is the image, and it is too expensive to use.** This
section used to say there was no route at all, in bold, and that was false. `deploy/Dockerfile:18`
is `COPY . .` under `WORKDIR /app`, the compose build context is the repository root, and
`.dockerignore` excludes `deploy/.env`, and none of its other patterns (`**/node_modules`,
`**/dist`, `**/.next`, `**/*.tsbuildinfo`, `**/*.log`, `**/coverage`, `.git`, `.github`) matches
anything under `deploy/` today — so a file you drop at
`deploy/checkpoint.json` is baked into the image at `/app/deploy/checkpoint.json` and
`--checkpoint-config deploy/checkpoint.json` reads it, with no `volumes:` key anywhere. It does not
even have to be committed: a build context is the working tree minus `.dockerignore`, not the git
index, which is why `.dockerignore` has to list `.git` explicitly.

Two things make it a gap even so, and they are different in kind:

- **The cost.** `COPY . .` sits immediately above
  `RUN pnpm install --frozen-lockfile && pnpm -r build` (which runs operate-web's `next build`),
  and the Dockerfile's own comment says that layer is deliberately coarse. So changing two bytes of
  JSON invalidates it and buys you a full `pnpm install`, a full workspace build and a `next build`
  — the first build is 10–20 minutes on two A1 cores, and a rebuild is most of it, because what the
  cache still holds above the `COPY` is the `node:22` and corepack layers rather than either of the
  two steps above. A route that costs that per edit is a route nobody uses twice.
- **What it cannot carry.** What is missing is a route for an *uncommitted, host-side* file, which
  is exactly the shape a credential needs — and baking one is strictly worse than not having the
  route. An Ed25519 private seed inside an image layer is in the local layer cache, in any
  `docker save` tarball, and in every registry the tag is pushed to, and a layer is not deletable
  from a tag that has been pulled. That **sharpens** ADR-0301's rule rather than weakening it:
  argv is readable by `ps`, and an image layer is readable by anyone who can pull.

**So the `volumes:` key is withheld, and that is now a measurement rather than a plan.** ADR-0406
gave all three of the flags this section was written about a fileless route — two booleans and six
inline `k=v` pairs — and the keypair an environment variable, so **nothing in the shipped set needs
a file any more.** The claim is deliberately narrow: a host mount is not unavailable, and this very
file uses one three times (`db` and `extensions` each mount `./postgres/init` read-only, `caddy`
mounts its `Caddyfile`). What those three carry is non-secret configuration. The eight *other*
file-taking flags (`--slo-config`, `--slo-defaults-override`, `--access-reviews-config`,
`--certification-config`, `--dr-readiness-config`, `--metering-config`,
`--stripe-usage-sync-config`, `--pack-catalog`) still want a file, so the key is withheld **for the
shipped set** and is not declared unnecessary for ever.

They are also not peers, and it is a three-way split rather than the two this section used to draw:

- **Two need no file at all now, and the `{}` this section used to recommend was a TRAP.** Both
  flags have a value-less sibling since ADR-0406 — `--checkpoints` and `--integrity-proof`, which
  the compose passes — and that is not a convenience: it is a correction. What was true was that
  `CheckpointConfigSchema.safeParse({})` and `IntegrityProofConfigSchema.safeParse({})` both
  succeed, so `{}` **parses**. What this section then said — that the useful defaults
  (`intervalMs: 3600000`, `includePlatform: true`) are ones you do not have to write — is **false
  about coverage**, and it is the one claim here that cost something.

  An empty config resolves to `{tenants: [], allTenants: false, includePlatform: true}`, so its
  scope set is `[null]`: **the platform chain alone, and not one tenant's.** On this stack the
  platform chain holds only escalation rows, and with no escalation flag passed it is empty — and an
  empty scope's report is discarded entirely (zero callbacks, no stored verdict, no finding). So a
  pass mounted over `{}` is a control that reports healthy over a population it never read.
  Measured live on one cluster at a two-second tick, three passes each, only the config differing:

  | config | anchors | verdicts | log lines |
  |---|---|---|---|
  | `{"intervalMs":2000}` — i.e. the `{}` this section recommended | 0 | 0 | **0** |
  | `{"intervalMs":2000,"allTenants":true}` | 4 | 4 | 8 |

  The tenant's chain held an entry throughout. You could not tell the first row from not having
  passed the flag at all, which is why `includePlatform: true` being named as the *useful* default
  was the sharpest part of the error: it is the field that makes the vacuous case look non-empty.

  `--checkpoints` and `--integrity-proof` mount the schema's own defaults plus `allTenants` — and
  over **every** tenant status rather than only `active`, which matters for the same reason: all
  four chain tables are retained by the Article 17 erasure precisely so an auditor can read them
  after the tenant is gone, so a pass skipping a suspended, archived, `pending_deletion` or
  `deleted` tenant skips the trail the retention rule exists to protect. Each prints what it will
  cover at boot (`[checkpoint] scope: every tenant with status …`), which is the line whose absence
  made all of this invisible: before ADR-0406 none of `[audit-chain]`, `[checkpoint]` or
  `[integrity-proof]` had an affirmative boot line at all.

  Use the file flags when you want a narrower scope, a different interval or an `escalation` block;
  they are mutually exclusive with the booleans. One correction to keep if you do: it is not that
  every field has a default. `tenantStatuses` on both, and `escalation` on the integrity proof, are
  optional with **no** default, which is why `{}` parses to 6 keys of 7 declared and 9 of 11.
  Optional-and-absent is not the same fact as defaulted, and an absent `escalation` means findings
  reach the callbacks and page nobody — a decision rather than a value you left blank.
- **The Article 17 declaration is six decisions, and `{}` is refused.** Since ADR-0406 it needs no
  file either: `--deletion-capability <subsystem>=<disposition>`, repeatable, six times. Paste this
  into `command:` (and read the *why each* paragraph below before you do — `backups` is the one to
  read twice):

  ```yaml
      - --deletion-capability
      - tenant_schema=erases
      - --deletion-capability
      - shared_tables=erases
      - --deletion-capability
      - object_storage=absent
      - --deletion-capability
      - backups=present_not_erased
      - --deletion-capability
      - search_indexes=absent
      - --deletion-capability
      - caches=absent
  ```

  **On this stack a declared deletion is refused until the deletion pipeline has a role that
  bypasses RLS.** The API connects as `POSTGRES_APP_USER`, which the policies confine, and the
  erasure refuses a confined session by name (`rls_would_confine_this_session`) because a confined
  `DELETE` reports zero rows while the rows remain. Set `DELETION_PGUSER=crossengin_eraser` and a
  `DELETION_PGPASSWORD` of its own (`openssl rand -hex 24`) in `.env`: the `eraser-role` step then
  provisions a dedicated `NOSUPERUSER BYPASSRLS` role holding only what an erasure uses, and the
  pipeline alone connects as it (ADR-0458). The `[deletion]` boot line says `a dedicated role` and
  whether a deletion can complete; README.md's "The database roles" has the grant set and the one
  thing it cannot do (drop a per-tenant schema).

  All six or none: an incomplete set is **refused naming what is missing**, because silence may not
  answer the reach of an Article 17 proof. A repeated subsystem is refused rather than last-wins,
  since a disposition is one decision and argv order must not decide what a signed proof claims. The
  flag is mutually exclusive with `--deletion-capabilities`; the file form below is unchanged and
  still works.

- **The file form, and why `{}` is refused for it.** Measured,
  `DeletionCapabilitiesSchema.safeParse({})` fails with **six** `Required` issues, one per
  subsystem — by design, because ADR-0328's rule is that a schema default is applied to *silence*
  and the reach of an Article 17 proof is not something silence may answer. `cli.ts`'s `--help` for
  the flag says it outright: *every default is wrong*. So there is nothing to paste and
  `CONSERVATIVE_DELETION_CAPABILITIES`, the one exported template, is all six `erases`, which keeps
  every subsystem in scope and therefore refuses every deletion. Write it out with a reason per
  value:

  ```json
  {
    "tenant_schema": "erases",
    "shared_tables": "erases",
    "object_storage": "absent",
    "backups": "present_not_erased",
    "search_indexes": "absent",
    "caches": "absent"
  }
  ```

  Why each: the first two are the two subsystems this binary actually **performs**, and they may
  not be declared `absent` at all. `object_storage`, `search_indexes` and `caches` are `absent`
  because this stack has none — no S3/GCS client, no Typesense, no Redis — and `absent` is a true
  statement here rather than a convenient one. **`backups` is the one to read twice.** If you
  followed § 13 you hold nightly dumps, so `absent` would put *"this deployment does not take
  backups"* inside a cryptographic proof; `erases` and `retains` both keep backups in scope and
  nothing in this binary can attest for them, so every deletion refuses. `present_not_erased` is
  the fourth disposition, added for exactly this: it drops the attester requirement **without**
  claiming the subsystem is not there — a positive signed statement that the data is still held.
  Its horizon — *"we hold it for 14 days"*, which is what `-mtime +14` means above — is not
  expressible yet, so the proof says the data is retained and not for how long.
- **The chain's signing key is `AUDIT_CHAIN_SIGNING_KEY`, and the flag no longer needs one.** This
  entry used to say `--audit-chain-config` *holds* a 32-byte Ed25519 private seed and that the flag
  "wants an env route for its keypair before it wants either a volume or the image bake above."
  ADR-0406 built that route, so: the variable holds the base64 **seed**, the public half is
  **derived** from it, and the variable alone turns the chain on — the compose passes it in
  `environment:` and no file is involved. Generate it with
  `node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))'`.

  One variable and not two is a correctness decision, not a convenience: node builds an Ed25519
  private key from `d` and silently discards an inconsistent `x`, so a pair stated twice can be
  stated wrongly with no error at all — the signer then announces one fingerprint while signing
  under another, and every entry it writes reads `bad_signature` for ever. There is a live instance
  of exactly that on file (ADR-0371 found a chain whose 323–325 were signed by a well-formed but
  mismatched pair, which on the full verification path is a paging `sev1` at a 100% false-positive
  rate). Derived, the two cannot disagree.

  `--audit-chain-config` still works and may now carry the chain's **policy** alone — sampling,
  actor reference, per-tenant overrides — with no key in it. If both carry a key they must state the
  **same** one: they are compared by fingerprint and a disagreement is refused by name, because
  whichever won would decide the fingerprint every entry announces. That also gives you a migration:
  set the variable to the seed the file already holds, boot, then delete the file. **Do not put the
  seed in a file under `deploy/`** — see the image-bake paragraph above; a layer is readable by
  anyone who can pull and is not deletable from a tag that has been pulled.

  Back it up with the database, not separately. Rotating the key does not invalidate the chain, but
  verification checks each entry against a **pinned trust set** — the current seed's public half and
  every key in `AUDIT_CHAIN_TRUSTED_PUBLIC_KEYS` — and not against the key registry (ADR-0437), so a
  rotated-away key's public half must be **listed there** or every entry it signed reads
  `untrusted_key` and the integrity proof answers compromised. Record it before you change the seed;
  [README → Rotating the audit-chain key](./README.md#rotating-the-audit-chain-key) has the command
  and the order. A chain whose key is lost cannot be proven intact, which is the one thing it exists
  for. `--integrity-proof-full-every <n>` (default 24 passes; 0 never) is how often the hourly proof
  re-reads the whole chain rather than the suffix after a signed checkpoint.

  **The chain key gates one of the three deletion *surfaces* and not all three, and the capability
  declaration gates a different two of the four flags** — so the two columns below do not agree, and
  reading one as a proxy for the other is how row 2 came to be wrong. The difference decides what you
  can turn on:

  | Surface | Without a chain key | Refuses to mount without the capability declaration? |
  |---|---|---|
  | `--tenant-deletion-routes` (writes the tombstone) | **skipped**, naming the key | yes |
  | `--deletion-request-routes` (the async handle) | **warns and mounts**, rows unanchored | **no — it mounts** |
  | `--deletion-runner-ms` (executes a verified request) | *(no chain gate of its own)* | yes |
  | `--tenant-erasure-routes` (`DROP SCHEMA`) | **warns and mounts** | **no gate at all** |

  Row 2 read *yes* until it was measured: the `--deletion-request-routes` mount block is 169 lines
  and names `deletionCapabilities` **zero** times, so the routes mount and a caller can submit and
  verify a request with no declaration anywhere. *Yes* is true of the **flow** and false of the
  **mounting** — without the declaration the runner never starts, so a verified request simply never
  executes — and since this table's other column is about mounting, the two columns have to agree on
  that axis. The flag that genuinely refuses is `--deletion-runner-ms`, which was missing from the
  table altogether; it is the row to read if you want to know why a verified request sits still.

  That last row is deliberate rather than an oversight: ADR-0316's rule is that an erasure which
  succeeds and cannot be *recorded* is refused, and without a chain it is still recorded and merely
  unanchored — so refusing would deny a working surface over a weaker guarantee. The consequence to
  know before you add a flag: **the chain key is not an interlock on destroying tenant data.** The
  surface that drops a tenant's schema mounts on `--store pg` plus a role, with neither the chain nor
  a capability declaration, and the integrity proof will later report its rows as unproven.

**`--deletion-subject-scope` is a decision, not a value to paste.** It is the only flag in the
table whose two legal-looking values are not a preference, and it has no default for that reason.

- **`tenant`** says that a verified Article 17 request, here, means the **whole tenant**: every table
  carrying its id is emptied and its schema is dropped. The proof then says `tenant_deletion`
  referencing the request, so it still records who asked — it no longer claims that only their data
  went. Honest where a tenant *is* one data subject, and over-deletion otherwise: one person's
  request destroys every other user in that tenant.
- **`subject`** is **refused at startup**, by name. Nothing in this platform scopes an erasure to a
  data subject, so declaring it would make every verified request refuse. The refusal names the
  real blocker rather than a flag to add.

Before this flag the runner answered the question by itself, and wrongly: it labelled every
scheduled deletion `data_subject_erasure` over that same tenant-wide erasure, so the signed proof
said one person's data had been erased while every person's had been. The deletion **pipeline** now
refuses that kind before it opens a transaction, so the runner cannot mount without saying which it
means. If you do not run the unattended runner, you do not need this flag.

**Erasure is not the only GDPR data-subject right with a route, but the other one is opt-in.**
`--subject-access-role <role>` mounts the Article 15 (access) and Article 20 (portability) export a
tenant's administrator runs for one person, found by a field the manifest marks `dataSubject` — see
`README.md`'s *Answering a subject access request*. Nothing passes it by default, so on a stack you
have not changed, answering "what do you hold about me" is still work you would do by hand. The same
flag mounts the request handle with its Article 12(3) clock (ADR-0595): submit, verify by a second
person, fulfil with the export, reject with a reason, extend once. What it is not: a per-subject
*erasure* (Article 17 here is still whole-tenant), or a search across identifiers it was not given.

**`--workflow-workers` and `--schedule-ms` run five of `erp-core`'s fourteen jobs, and both are on.**
The job worker has real handlers for overdue invoices (daily 06:00 UTC), reorder points (daily
02:00 UTC), depreciation (the 1st, 01:00 UTC), sales order → invoice and work order completion (both
on the event, which is what `--emit-entity-events` is for), written through the same guards and GL
effects an HTTP request goes through and recorded in the audit log as the `system` actor. The other
nine (the third-party integrations among them) are declined by name at boot, and the producers
enqueue only the five that can run. Four things to know:

- **Set Settings → Finance → default payment terms before a customer's order is fulfilled.** An
  account carries no payment terms, so that setting is the only due date an automatic invoice can
  have; without it the job writes nothing and the order stays `fulfilled`. The failed run now
  raises an inbox notice to the workspace's administrators naming this setting (ADR-0500), and the
  order is not retried, so raise its invoice by hand once the setting is in. The starter chart
  does not set it, because payment terms are your decision rather than something the chart can
  derive.
- **An order needs a delivered quantity.** A line's `fulfilled_quantity` is what is invoiced, and a
  line is locked once the order is confirmed, so record it before confirming (or through a
  shipment). An order fulfilled with none recorded fails `nothing_fulfilled` and invoices nothing.
- **Depreciation starts at the first run.** An asset gets a charge for the month before the run and
  catches up only after its latest posted charge, so an asset acquired before you deployed has its
  earlier months unposted — post those by hand once.
- **The overdue job moves the invoice and sends no email**: an account's billing address is not a
  notification recipient.
- **A job run that fails tells someone** (ADR-0500). Each `failed` or `dead-lettered` run becomes
  one notice in the inbox of the workspace's administrators (`--notification-admin-role`, by
  default `erp_admin`, `tenant_admin` and `platform_admin`), saying what to fix and whether the work
  will be retried. It is delivered by `--notification-drain-ms` like every other notice, so without
  the drain it is recorded and never shown. A failure older than a day when first seen is not
  announced.
- **The unusual-entries review also runs on its own**, once a day (`--unusual-entries-scan-hours
  24`), as the job role, and sends each holder of an `--unusual-entries-role` one notice per new set
  of findings: a count and a link to the Review page, never a figure from a record. The same
  findings on the next day raise nothing new.

The timer and activity workers still refuse `no_definitions`, because no workflow definition is
authored on a stock deployment; that is harmless and printed. Read the boot log after each
`docker compose up -d`: every one of these names what is missing.

### The self-hosted model, if you want one

`--ai-design` is already on, so the routes mount either way: with no provider configured the boot
log says `[ai-design] no AI provider configured …` and `POST /v1/ai/design` answers a 503
`ai_unavailable` rather than refusing the boot. Setting `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in
`.env` is the whole of the hosted path. For a model on this VM instead, bring the stack up with the
AI overlay:

```bash
docker compose -f docker-compose.yml -f docker-compose.ai.yml up -d --build
```

**There is no compose edit to make, and that is a recent change worth knowing about.** The overlay
no longer carries its own copy of the `api` `command:` — compose *replaces* a command rather than
merging it, so the copy it used to hold had to repeat every flag and had drifted ten behind the
base, including `--credential-login`, which meant this self-hosted path shipped with no login at
all. It passes the model through `environment:`, which compose *merges*, so the overlay now inherits
every flag and every variable the base declares.

On an Ampere A1 with no GPU this works and is slow: generating a manifest takes minutes rather than
seconds. Fine to try, not fine to put tenants in front of.

---

## Can I do this for you?

Not end to end, and it is worth being exact about why.

**I cannot:** this session has no Oracle Cloud credentials, no OCI CLI and no Oracle connector —
I checked. Account creation also requires a card and a phone verification that cannot be
automated, and the DNS change happens at your registrar.

**What would actually change that:** if you create an OCI API signing key (*Profile → User
Settings → API Keys*) and a VM, and you are willing to paste its config into a session, I can
drive `oci` for the infrastructure steps. I would still not take your SSH private key — you
should not paste that anywhere, including to me.

**The division that works well in practice:** you do steps 2–8, which are clicks and a registrar;
then paste me the output of any command that surprises you and I will read it. Steps 9–14 are all
copy-paste, and I wrote them to be read in order. If a build fails or a boot line says something
you did not expect, paste the log and I will tell you which refusal it is and what it wants —
every one of them is a deliberate check with a named remedy.

---

## Afterwards

- `deploy/README.md` — day-2 operations, the auth model, sending mail and SMS, running a model.
- `deploy/VERCEL-SUPABASE.md` — the managed-cloud path, if you outgrow one VM.
- `CLAUDE.md` → **What's actually left** — an honest register of what is and is not built.
