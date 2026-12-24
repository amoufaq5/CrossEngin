#!/bin/bash
# The migration upgrade test (ADR-0588): does `crossengin apply` take a database that holds the
# PREVIOUS catalog, with rows in it, to the current one — and leave nothing behind it did not
# document?
#
# Two databases in one throwaway cluster:
#   fresh    — the current catalog applied to an empty database; the re-plan must be empty.
#   upgrade  — the base ref's own `crossengin apply` run first (built from a git worktree of that
#              ref), rows seeded, then the current `crossengin apply`; the re-plan after it must
#              hold no statement, no uncompared expression, and no unreconciled difference that
#              deploy/migration-upgrade-allowed.txt does not name, and every row seeded must still
#              be there, column for column.
#
# The seed is two passes (ADR-0596): deploy/migration-upgrade-seed.sql writes a handful of realistic
# rows by hand (tenants, users, memberships, document-store records, audit rows), and then
# deploy/migration-upgrade-seed.mjs puts one row in every other catalogued table it can, derived from
# the live base catalog — values its types and CHECKs admit, foreign keys in parent-first order,
# tenant context set for tables under row-level security — and names every table it skips and why.
#
# It also covers `--store pg-columns` and a second tenant (ADR-0609). Before the seed, the base
# ref's own column-store code (deploy/migration-upgrade-columns.mjs: `column-schema`'s
# ensureSchema without the rest of the serving binary) creates the boot manifest's entity tables in
# `public` (MIGRATION_COLUMN_PACK, erp-core) and a company's own schema for the SECOND seeded tenant
# (`t_<hex>`, MIGRATION_COMPANY_PACK, erp-pharma — the shape an industry pack gives a company on that
# store). The generic seed then fills them too, a row per tenant in every shared table that carries a
# tenant_id and the company's rows in its own schema; after the current `apply`, this tree's
# column-store code migrates both schemas as the compose one-shot does, and the comparison checks
# every table's rows per tenant, so a migration that breaks one company's schema or moves a row
# between tenants fails by name. MIGRATION_SKIP_COLUMN_STORE=1 leaves this stage out.
#
# The base ref is the first argument, else MIGRATION_BASE_REF, else the pull request's target
# branch in CI (GITHUB_BASE_REF), else the commit before HEAD — on a push to main, the previous
# main. A shallow clone is deepened or fetched as needed.
#
# CI runs it as one step (`.github/workflows/ci.yml`, job `migration-upgrade`); locally:
#   bash deploy/ci-migration-upgrade.sh [base-ref]
# from the repo root, after `pnpm install`. It builds what it runs: the current architect CLI's
# closure here, the base's in a worktree it removes. Postgres is a throwaway cluster from the newest
# /usr/lib/postgresql/*/bin (or MIGRATION_PG_BIN), listening on a socket in a temporary directory
# only, on MIGRATION_PGPORT (55433) — which initdb refuses to create as root. To use a server you
# already run instead, set MIGRATION_USE_PGENV=1 and the usual PGHOST/PGPORT/PGUSER/PGPASSWORD: the
# script creates and drops databases named migration_fresh and migration_upgrade there and nothing
# else. MIGRATION_BASE_TREE names a checkout of the base ref that is already installed and built,
# and MIGRATION_SKIP_HEAD_BUILD=1 trusts this tree's build — both for running it again locally
# without paying for two builds; CI sets neither.
#
# `uuid_generate_v7()` is created from deploy/supabase/00-uuidv7.sql rather than the pg_uuidv7
# extension, because no stock Postgres carries the extension and the applier accepts either.
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo"
work="$(mktemp -d)"
port="${MIGRATION_PGPORT:-55433}"
pg_bin="${MIGRATION_PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n1)}"
allowed_file="$repo/deploy/migration-upgrade-allowed.txt"
base_tree="${MIGRATION_BASE_TREE:-}"
own_base_tree=0
if [ -z "$base_tree" ]; then base_tree="$work/base"; own_base_tree=1; fi

use_env="${MIGRATION_USE_PGENV:-0}"
if [ -z "$pg_bin" ] || [ ! -x "$pg_bin/psql" ]; then
  echo "migration-upgrade: no Postgres binaries found; set MIGRATION_PG_BIN to a directory holding psql (and initdb)" >&2
  exit 2
fi
if [ "$use_env" != 1 ]; then
  if [ ! -x "$pg_bin/initdb" ]; then
    echo "migration-upgrade: $pg_bin has no initdb; set MIGRATION_PG_BIN, or MIGRATION_USE_PGENV=1 to use a running server" >&2
    exit 2
  fi
  if [ "$(id -u)" = 0 ]; then
    echo "migration-upgrade: initdb refuses to run as root; run this as an ordinary user, or set MIGRATION_USE_PGENV=1" >&2
    exit 2
  fi
fi
db_fresh=migration_fresh
db_upgrade=migration_upgrade

cleanup() {
  status=$?
  if [ "$use_env" = 1 ]; then
    for db in "$db_fresh" "$db_upgrade"; do
      "$pg_bin/psql" -X -q -d postgres -c "DROP DATABASE IF EXISTS $db" >/dev/null 2>&1 || true
    done
  else
    "$pg_bin/pg_ctl" -D "$work/pg" -m immediate stop >/dev/null 2>&1 || true
  fi
  if [ "$own_base_tree" = 1 ] && [ -d "$base_tree" ]; then
    git worktree remove --force "$base_tree" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

# ------------------------------------------------------------------------------------ base ref
base_ref="${1:-${MIGRATION_BASE_REF:-}}"
if [ -z "$base_ref" ] && [ -n "${GITHUB_BASE_REF:-}" ]; then
  git fetch --no-tags --depth=1 origin "$GITHUB_BASE_REF"
  base_ref=FETCH_HEAD
fi
if [ -z "$base_ref" ]; then
  if ! git rev-parse --verify --quiet 'HEAD^' >/dev/null; then
    git fetch --no-tags --deepen=1 origin >/dev/null 2>&1 || true
  fi
  base_ref='HEAD^'
fi
if ! base_sha="$(git rev-parse --verify --quiet "$base_ref^{commit}")"; then
  git fetch --no-tags --depth=1 origin "$base_ref"
  base_sha="$(git rev-parse --verify FETCH_HEAD^{commit})"
fi
echo "migration-upgrade: base $base_sha ($base_ref), head $(git rev-parse HEAD)"

# ------------------------------------------------------------------------------------- builds
column_store=1
[ "${MIGRATION_SKIP_COLUMN_STORE:-0}" = 1 ] && column_store=0
column_pack="${MIGRATION_COLUMN_PACK:-erp-core}"
company_pack="${MIGRATION_COMPANY_PACK:-erp-pharma}"
build_cli() {
  # The architect CLI and what it imports (the catalog, the applier), and — for the pg-columns
  # stage — the column store and the two packs, three packages beyond it.
  local -a filters=(--filter "@crossengin/architect-cli...")
  if [ "$column_store" = 1 ]; then
    filters+=(--filter "@crossengin/operate-runtime-pg..." --filter "@crossengin/pack-$column_pack..."
      --filter "@crossengin/pack-$company_pack...")
  fi
  (cd "$1" && pnpm "${filters[@]}" build >"$work/build-$2.log" 2>&1) || {
    tail -40 "$work/build-$2.log" >&2
    echo "migration-upgrade: building the $2 CLI failed" >&2
    exit 1
  }
}
if [ "${MIGRATION_SKIP_HEAD_BUILD:-0}" != 1 ]; then build_cli "$repo" head; fi
if [ "$own_base_tree" = 1 ]; then
  git worktree add --detach "$base_tree" "$base_sha" >/dev/null
  (cd "$base_tree" && pnpm install --frozen-lockfile --prefer-offline >"$work/install-base.log" 2>&1) || {
    tail -40 "$work/install-base.log" >&2
    echo "migration-upgrade: installing the base ref failed" >&2
    exit 1
  }
  build_cli "$base_tree" base
elif [ "$(git -C "$base_tree" rev-parse HEAD)" != "$base_sha" ]; then
  echo "migration-upgrade: MIGRATION_BASE_TREE is at $(git -C "$base_tree" rev-parse HEAD), not the base $base_sha" >&2
  exit 2
fi
head_cli="$repo/apps/architect-cli/dist/bin/crossengin.js"
base_cli="$base_tree/apps/architect-cli/dist/bin/crossengin.js"
columns_step="$repo/deploy/migration-upgrade-columns.mjs"

# ----------------------------------------------------------------------------------- database
if [ "$use_env" != 1 ]; then
  "$pg_bin/initdb" -D "$work/pg" -U crossengin --auth=trust >/dev/null
  "$pg_bin/pg_ctl" -D "$work/pg" -o "-p $port -k $work -c listen_addresses=''" -l "$work/pg.log" -w start >/dev/null
  # A socket in a private directory: there is no TLS to negotiate, and saying so keeps the pool's
  # fallback notice off the stdout the JSON is read from.
  export PGHOST="$work" PGPORT="$port" PGUSER=crossengin PGSSLMODE=disable
fi
psql() { "$pg_bin/psql" -X -q -v ON_ERROR_STOP=1 "$@"; }
for db in "$db_fresh" "$db_upgrade"; do
  psql -d postgres -c "DROP DATABASE IF EXISTS $db"
  psql -d postgres -c "CREATE DATABASE $db"
  psql -d "$db" -f "$repo/deploy/supabase/00-uuidv7.sql" >/dev/null
done

apply_json() { # cli db -> JSON payload on stdout; exits non-zero if the apply did
  PGDATABASE="$2" node "$1" apply --confirm --format json
}

# Every finding as one line: the plan has statements left, an expression it could not compare, or an
# unreconciled difference not in the allowed list. Prints nothing when the plan converged.
judge() {
  node -e '
    const fs = require("fs");
    const raw = fs.readFileSync(0, "utf8");
    // The JSON payload, from its first line that opens an object: a connection notice may precede it.
    const payload = JSON.parse(raw.slice(raw.search(/^\{/m)));
    const allowed = new Set(fs.readFileSync(process.argv[1], "utf8").split("\n")
      .map((l) => l.replace(/#.*/, "").trim()).filter(Boolean));
    const out = [];
    if (payload.failures && payload.failures.length > 0) {
      for (const f of payload.failures) out.push(`failed statement ${f.index}: ${f.errorMessage ?? ""} :: ${String(f.excerpt ?? "").slice(0, 200)}`);
    }
    const r = payload.remaining;
    if (r === null || r === undefined) {
      out.push("no re-plan: the apply did not finish cleanly");
    } else {
      for (const s of r.statements) out.push(`still to apply: ${s.slice(0, 200)}`);
      for (const u of r.uncompared ?? []) out.push(`uncompared: ${JSON.stringify(u).slice(0, 200)}`);
      for (const u of r.unreconciled) {
        const id = `${u.reason} ${u.table} ${u.target}`;
        if (!allowed.has(id)) out.push(`unreconciled (not in migration-upgrade-allowed.txt): ${id} — ${u.detail}`);
      }
    }
    for (const line of out) console.log(line);
  ' "$allowed_file"
}

check_converged() { # label json-file
  local findings
  findings="$(judge < "$2")"
  if [ -n "$findings" ]; then
    echo "migration-upgrade: $1 did not converge:" >&2
    printf '  %s\n' "$findings" >&2
    exit 1
  fi
  echo "ok: $1 converged ($(node -e 'const r=require("fs").readFileSync(0,"utf8"); const p=JSON.parse(r.slice(r.search(/^\{/m))); console.log(p.report.executed+" statement(s) executed, "+p.remaining.unreconciled.length+" documented unreconciled")' < "$2"))"
}

# --------------------------------------------------------------------------------------- fresh
apply_json "$head_cli" "$db_fresh" > "$work/fresh.json" || { cat "$work/fresh.json" >&2; exit 1; }
check_converged "fresh database" "$work/fresh.json"

# ------------------------------------------------------------------------------------- upgrade
PGDATABASE="$db_upgrade" node "$base_cli" apply --confirm --format json > "$work/base.json" \
  || { echo "migration-upgrade: the base ref's own apply failed" >&2; tail -c 4000 "$work/base.json" >&2; exit 1; }
psql -d "$db_upgrade" -f "$repo/deploy/migration-upgrade-seed.sql"

# column_schema TREE LABEL: the entity tables `--store pg-columns` serves from, as the compose
# one-shot applies them (as the owner), with that tree's code: in `public` for the boot pack and in
# the second tenant's own schema for the company pack. The current tree's run must build every unique
# index too — one a seeded row prevents is a migration that did not converge.
column_schema() {
  local log
  for target in "public:$column_pack" "$company_schema:$company_pack"; do
    log="$work/column-schema-$2-${target%%:*}.log"
    if [ "${target%%:*}" = public ]; then
      PGDATABASE="$db_upgrade" node "$columns_step" "$1" "${target#*:}" >"$log" 2>&1 || {
        tail -40 "$log" >&2; echo "migration-upgrade: the $2 column store for ${target#*:} in public failed" >&2; exit 1; }
    else
      PGDATABASE="$db_upgrade" node "$columns_step" "$1" "${target#*:}" "${target%%:*}" >"$log" 2>&1 || {
        tail -40 "$log" >&2; echo "migration-upgrade: the $2 column store for ${target#*:} in ${target%%:*} failed" >&2; exit 1; }
    fi
    if [ "$2" = head ] && ! grep -q '(0 unique index(es) not built)' "$log"; then
      cat "$log" >&2; echo "migration-upgrade: the current column store left a unique index unbuilt in ${target%%:*}" >&2; exit 1
    fi
  done
}
if [ "$column_store" = 1 ]; then
  second_tenant="$(psql -At -d "$db_upgrade" -c "SELECT id FROM meta.tenants ORDER BY id OFFSET 1 LIMIT 1")"
  [ -n "$second_tenant" ] || { echo "migration-upgrade: the seed made no second tenant to give a company schema" >&2; exit 1; }
  company_schema="t_$(printf '%s' "$second_tenant" | tr -d '-')"
  column_schema "$base_tree" base
  echo "ok: base column store created ($column_pack in public, $company_pack in $company_schema for tenant $second_tenant)"
fi
# The generic pass runs against the BASE catalog the database now holds, from this tree's script (it
# reads pg_catalog, not either tree's META_TABLES, so it fits whichever base it is given).
seeder="$repo/deploy/migration-upgrade-seed.mjs"
PGDATABASE="$db_upgrade" node "$seeder" seed "$work/seed.json"
PGDATABASE="$db_upgrade" node "$seeder" snapshot "$work/snapshot.json"
echo "ok: base catalog applied and seeded ($(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(`${s.seeded + s.held} of ${s.total} tables hold rows for the first tenant, ${s.skipped} skipped; ${s.second.seeded + s.second.held} of ${s.second.total} for the second, ${s.second.skipped} skipped`)' "$work/seed.json"))"
apply_json "$head_cli" "$db_upgrade" > "$work/upgrade.json" || { tail -c 4000 "$work/upgrade.json" >&2; exit 1; }
check_converged "upgrade from $base_sha" "$work/upgrade.json"
if [ "$column_store" = 1 ]; then
  column_schema "$repo" head
  echo "ok: the current column store migrated public and $company_schema over their rows"
fi
# The rows the seed wrote are still there, in every table: an upgrade that converged by emptying or
# rewriting a table is not one.
PGDATABASE="$db_upgrade" node "$seeder" compare "$work/snapshot.json"
echo "migration-upgrade: passed"
