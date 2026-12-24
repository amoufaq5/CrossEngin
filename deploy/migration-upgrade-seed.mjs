#!/usr/bin/env node
// The migration upgrade test's generic seeder (ADR-0596): one row in every catalogued table it can
// reach, derived from the database the BASE ref's `crossengin apply` just built, so the current
// `apply` meets a populated table everywhere rather than in the five deploy/migration-upgrade-seed.sql
// fills by hand.
//
// It reads the live catalog (pg_catalog), not a copy of META_TABLES: the database IS the base
// catalog applied, so the seed fits whatever base the test runs against, and no list here goes stale
// when a table is added. For each table, in foreign-key order (a parent before its children, which is
// the order META_TABLES declares them in):
//
//   - a column with a default takes the default's value (evaluated, so a CHECK can be tested on it);
//   - a foreign key takes a parent row's key, preferring the seed tenant's row;
//   - `tenant_id` is the seed tenant, and on a table under row-level security the insert runs with
//     `app.current_tenant_id` set to it — this connection is the owner and would bypass the policy
//     anyway, but the row is then one a tenant session could have written;
//   - a NOT NULL column with no default takes the first candidate value its type and its CHECKs admit:
//     the candidates are generated from the type and from the CHECK expressions themselves (their
//     quoted literals, their numbers, a sample of each regular expression), then filtered by asking
//     Postgres which ones are valid input for the column's type;
//   - a CHECK the row violates is SOLVED rather than guessed: the columns it references are varied
//     over their candidates and Postgres evaluates the expression over every combination in one
//     query (`coalesce(expr, true)` over a VALUES list, ADR-0352's way of asking rather than
//     parsing), and the first combination that passes is taken.
//
// A table it cannot fill is SKIPPED WITH ITS REASON and the test goes on, because a seeder that
// stopped at the first awkward table would seed nothing. Every skip is printed.
//
//   node deploy/migration-upgrade-seed.mjs seed <summary.json>
//   node deploy/migration-upgrade-seed.mjs snapshot <snapshot.json>
//   node deploy/migration-upgrade-seed.mjs compare <snapshot.json>
//
// `snapshot` records every table's row count and a digest of its rows; `compare`, run after the
// upgrade, requires every table still to hold exactly those rows — an upgrade that converged by
// emptying or rewriting a table is not one. The digest covers the columns that exist with the same
// type on both sides, so a column the upgrade adds (filled by its default) or renames is not counted
// as a change to the rows. Connection settings come from the usual PG* variables.
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// `pg` is a dependency of kernel-pg, not of the workspace root; resolve it from there.
const { Client } = createRequire(join(here, "../packages/kernel-pg/package.json"))("pg");

const META = "meta";
// Where `--store pg-columns` keeps the boot manifest's entity tables, and the shape of a company's
// own schema (operate-runtime-pg's `tenantSchemaName`: `t_` and the tenant id's 32 hex digits). The
// seed and the comparison cover all three (ADR-0609); on `--store pg` the last two hold nothing.
const ENTITY_SCHEMA = "public";
const COMPANY_SCHEMA_RE = /^t_[0-9a-f]{32}$/;
const companySchemaOf = (tenantId) => `t_${tenantId.replace(/-/g, "").toLowerCase()}`;
// Bookkeeping the applier creates for itself, not a catalogued table (it already holds rows).
const NOT_CATALOGUED = new Set(["meta._meta_migrations"]);
const MAX_ATTEMPTS = 40;
const MAX_COMBINATIONS = 2000;

const q = (ident) => `"${String(ident).replace(/"/g, '""')}"`;
/** A table's qualified, quoted name. */
const qt = (t) => `${q(t.schema)}.${q(t.relname)}`;

async function connect() {
  const client = new Client();
  await client.connect();
  return client;
}

// ----------------------------------------------------------------------------------- introspect

async function introspect(db, schemas) {
  const tables = (
    await db.query(
      `SELECT c.oid, c.relname, c.relrowsecurity, n.nspname AS schema, n.nspname || '.' || c.relname AS qname
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1::text[]) AND c.relkind = 'r'
        ORDER BY n.nspname, c.relname`,
      [schemas],
    )
  ).rows.filter((t) => !NOT_CATALOGUED.has(t.qname));
  const byOid = new Map(tables.map((t) => [t.oid, { ...t, columns: [], fks: [], checks: [], uniques: [] }]));
  const cols = await db.query(
    `SELECT a.attrelid, a.attnum, a.attname, a.attnotnull, a.attgenerated, a.attidentity,
            format_type(a.atttypid, a.atttypmod) AS type,
            t.typname, t.typcategory, et.typname AS elemname,
            pg_get_expr(d.adbin, d.adrelid) AS default_expr
       FROM pg_attribute a
       JOIN pg_type t ON t.oid = a.atttypid
       LEFT JOIN pg_type et ON et.oid = t.typelem AND t.typcategory = 'A'
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attrelid, a.attnum`,
    [[...byOid.keys()]],
  );
  for (const c of cols.rows) byOid.get(c.attrelid)?.columns.push(c);
  const cons = await db.query(
    `SELECT conrelid, conname, contype, conkey, confrelid, confkey, pg_get_expr(conbin, conrelid) AS expr
       FROM pg_constraint WHERE conrelid = ANY($1::oid[]) AND contype IN ('f','c','u','p')`,
    [[...byOid.keys()]],
  );
  for (const c of cons.rows) {
    const t = byOid.get(c.conrelid);
    if (!t) continue;
    const names = (keys) => (keys ?? []).map((k) => t.columns.find((col) => col.attnum === k)?.attname);
    if (c.contype === "f") {
      const target = byOid.get(c.confrelid);
      if (!target) continue;
      t.fks.push({
        name: c.conname,
        columns: names(c.conkey),
        target: target.qname,
        targetColumns: (c.confkey ?? []).map((k) => target.columns.find((col) => col.attnum === k)?.attname),
      });
    } else if (c.contype === "c") {
      t.checks.push({ name: c.conname, columns: names(c.conkey), expr: c.expr });
    } else {
      t.uniques.push({ name: c.conname, columns: names(c.conkey) });
    }
  }
  // Unique indexes that are not constraints (partial or expression ones included by name only).
  const idx = await db.query(
    `SELECT i.indrelid, ic.relname AS name, i.indkey::int2[] AS keys
       FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE i.indrelid = ANY($1::oid[]) AND i.indisunique AND NOT i.indisprimary`,
    [[...byOid.keys()]],
  );
  for (const r of idx.rows) {
    const t = byOid.get(r.indrelid);
    if (!t || t.uniques.some((u) => u.name === r.name)) continue;
    t.uniques.push({ name: r.name, columns: r.keys.filter((k) => k > 0).map((k) => t.columns.find((c) => c.attnum === k)?.attname) });
  }
  return [...byOid.values()];
}

// Parents before children; a self-reference is ignored (its column is left NULL), and a cycle the
// graph cannot order falls back to name order for its members.
function fkOrder(tables) {
  const byName = new Map(tables.map((t) => [t.qname, t]));
  const deps = new Map(tables.map((t) => [t.qname, new Set(t.fks.map((f) => f.target).filter((n) => n !== t.qname && byName.has(n)))]));
  const out = [];
  const done = new Set();
  while (out.length < tables.length) {
    const ready = [...deps.entries()].filter(([n, d]) => !done.has(n) && [...d].every((x) => done.has(x))).map(([n]) => n).sort();
    // `tenants` as soon as it can go, so every tenant_id after it is the seed tenant — several
    // tables carry a tenant_id with no foreign key (ADR-0335) and would otherwise sort before it.
    if (ready.includes("meta.tenants")) ready.splice(0, ready.length, "meta.tenants");
    const next = ready.length > 0 ? ready : [[...deps.keys()].filter((n) => !done.has(n)).sort()[0]];
    for (const n of next) {
      done.add(n);
      out.push(byName.get(n));
    }
  }
  return out;
}

// ----------------------------------------------------------------------------------- candidates

/** A sample string matching a regular expression, for the subset the catalog writes. */
function sampleRegex(pattern, variant) {
  let src = pattern.startsWith("^") ? pattern.slice(1) : pattern;
  if (src.endsWith("$") && !src.endsWith("\\$")) src = src.slice(0, -1);
  let i = 0;
  const out = [];
  function atom() {
    const c = src[i];
    if (c === "(") {
      i++;
      if (src.startsWith("?:", i)) i += 2;
      const alts = [[]];
      while (i < src.length && src[i] !== ")") {
        if (src[i] === "|") {
          alts.push([]);
          i++;
          continue;
        }
        alts[alts.length - 1].push(piece());
      }
      i++;
      const pick = alts[Math.min(variant, alts.length - 1)];
      return () => pick.map((p) => p()).join("");
    }
    if (c === "[") {
      i++;
      let neg = false;
      if (src[i] === "^") {
        neg = true;
        i++;
      }
      const chars = [];
      let first = true;
      while (i < src.length && (src[i] !== "]" || first)) {
        first = false;
        let ch = src[i];
        if (ch === "\\") {
          i++;
          ch = { d: "0", w: "a", s: " " }[src[i]] ?? src[i];
        } else if (ch === "[" && src.startsWith("[:", i)) {
          const end = src.indexOf(":]", i);
          const cls = src.slice(i + 2, end);
          ch = { alnum: "a", alpha: "a", digit: "0", lower: "a", upper: "A", xdigit: "a", space: " " }[cls] ?? "a";
          i = end + 1;
        }
        if (src[i + 1] === "-" && src[i + 2] !== "]" && src[i + 2] !== undefined) {
          chars.push(ch);
          i += 3;
          continue;
        }
        chars.push(ch);
        i++;
      }
      i++;
      if (neg) {
        const pick = ["a", "b", "x", "0", "Z"].find((x) => !chars.includes(x)) ?? "q";
        return () => pick;
      }
      const pick = chars[Math.min(variant, chars.length - 1)] ?? "a";
      return () => pick;
    }
    if (c === "\\") {
      i++;
      const e = src[i++];
      const map = { d: "0", w: "a", s: " ", D: "a", W: "-", S: "a" };
      const v = map[e] ?? e;
      return () => v;
    }
    if (c === ".") {
      i++;
      return () => "a";
    }
    i++;
    return () => c;
  }
  function piece() {
    const a = atom();
    let min = 1;
    let max = 1;
    const c = src[i];
    if (c === "*") [min, max] = [0, 0];
    else if (c === "+") [min, max] = [1, 1];
    else if (c === "?") [min, max] = [0, 0];
    if (c === "*" || c === "+" || c === "?") {
      i++;
      if (variant > 0 && c !== "?") max = min = c === "*" ? 1 : 2;
    } else if (c === "{") {
      const end = src.indexOf("}", i);
      const [lo, hi] = src.slice(i + 1, end).split(",");
      min = Number(lo);
      max = hi === undefined ? min : hi === "" ? min : Number(hi);
      if (variant > 0) min = Math.max(min, Math.min(max, min + 1));
      i = end + 1;
    }
    if (src[i] === "?") i++; // lazy quantifier
    return () => {
      let s = "";
      for (let k = 0; k < min; k++) s += a();
      return s;
    };
  }
  try {
    while (i < src.length) {
      if (src[i] === "|") break;
      out.push(piece()());
    }
    return out.join("");
  } catch {
    return null;
  }
}

/** The quoted literals, numbers and regular expressions in the CHECKs that mention this column. */
function hintsFor(table, column) {
  const literals = [];
  const numbers = [];
  const regexes = [];
  for (const check of table.checks) {
    if (!check.columns.includes(column)) continue;
    for (const m of check.expr.matchAll(/~\*?\s*'((?:[^']|'')*)'/g)) regexes.push(m[1].replace(/''/g, "'"));
    for (const m of check.expr.matchAll(/'((?:[^']|'')*)'/g)) literals.push(m[1].replace(/''/g, "'"));
    for (const m of check.expr.matchAll(/(?<![\w.'])(-?\d+(?:\.\d+)?)(?![\w'])/g)) numbers.push(Number(m[1]));
  }
  return { literals, numbers, regexes };
}

const INSTANTS = ["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z", "2026-06-01T00:00:00Z", "2025-12-01T00:00:00Z", "2027-01-01T00:00:00Z"];
const DATES = ["2026-01-01", "2026-01-02", "2026-06-01", "2025-12-01", "2027-01-01"];

function scalarCandidates(typname, category, table, column, suffix) {
  const { literals, numbers, regexes } = hintsFor(table, column);
  const fromNumbers = numbers.flatMap((n) => [n, n + 1, n - 1]).map(String);
  switch (typname) {
    case "uuid":
      return [randomUUID(), randomUUID()];
    case "bool":
      return ["true", "false"];
    case "int2":
    case "int4":
    case "int8":
    case "numeric":
    case "float4":
    case "float8":
      return [...new Set(["1", "0", "2", "10", "100", "1000", ...fromNumbers, "0.5", "-1"])];
    case "timestamptz":
    case "timestamp":
      return [...INSTANTS];
    case "date":
      return [...DATES];
    case "time":
    case "timetz":
      return ["09:00:00", "17:00:00"];
    case "interval":
      return ["1 hour", "1 day"];
    case "jsonb":
    case "json":
      return ["{}", "[]", '[{"seed":true}]', '[{"seed":true},{"seed":true}]', '["seed"]', '{"seed":true}', '"seed"', "1", "true"];
    case "bytea":
      return ["\\x00", "\\x0102"];
    case "inet":
    case "cidr":
      return ["127.0.0.1"];
    case "tsvector":
      return ["'seed'"];
    default:
      break;
  }
  if (category === "S" || typname === "citext") {
    const samples = regexes.flatMap((r) => [sampleRegex(r, 0), sampleRegex(r, 1)]).filter((s) => s !== null && s !== "");
    return [
      ...new Set([
        ...literals,
        ...samples,
        `seed-${suffix}`,
        "seed",
        "x",
        "SEED",
        `seed-${suffix}@example.test`,
        `https://example.test/${suffix}`,
        "0".repeat(64),
        "0".repeat(32),
        "2026-01-01T00:00:00.000Z",
        "USD",
        "en",
        "+15555550100",
        "a".repeat(40),
      ]),
    ];
  }
  return ["1", "seed"];
}

function arrayLiteral(elements) {
  return `{${elements.map((e) => `"${e.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

function candidatesFor(table, column, suffix) {
  if (column.typcategory === "A") {
    const inner = scalarCandidates(column.elemname, "S", table, column.attname, suffix).slice(0, 6);
    // Every literal the CHECKs name, together: `'openid' = ANY (scopes) AND 'email' = ANY (scopes)`
    // is satisfied by no one-element array.
    const { literals } = hintsFor(table, column.attname);
    const together = literals.length > 1 ? [arrayLiteral([...new Set(literals)])] : [];
    return ["{}", ...inner.map((v) => arrayLiteral([v])), ...together];
  }
  return scalarCandidates(column.typname, column.typcategory, table, column.attname, suffix);
}

/** The candidates Postgres accepts as input for the column's declared type, in order. */
async function validCandidates(db, column, values) {
  if (values.length === 0) return values;
  try {
    const r = await db.query(
      `SELECT v FROM unnest($1::text[]) WITH ORDINALITY AS u(v, n) WHERE pg_input_is_valid(v, $2) ORDER BY n`,
      [values, column.type],
    );
    return r.rows.map((x) => x.v);
  } catch {
    // Before Postgres 16 there is no pg_input_is_valid; the insert then decides.
    return values;
  }
}

// --------------------------------------------------------------------------------------- seeding

async function firstRow(db, table, columns, tenantId, hasTenant) {
  const where = hasTenant ? `ORDER BY ("tenant_id" = $1) DESC NULLS LAST LIMIT 1` : "LIMIT 1";
  const sql = `SELECT ${columns.map((c) => `${q(c)}::text AS ${q(c)}`).join(", ")} FROM ${qt(table)} ${where}`;
  const r = await db.query(sql, hasTenant ? [tenantId] : []);
  return r.rows[0] ?? null;
}

async function seedTable(db, table, tables, tenantId) {
  const byName = new Map(tables.map((t) => [t.qname, t]));
  const insertable = table.columns.filter((c) => c.attgenerated === "" && c.attidentity !== "a");
  const suffix = `${table.relname.slice(0, 20)}-${randomUUID().slice(0, 8)}`;
  const row = new Map();
  const cand = new Map();
  const fkColumns = new Set();
  const isTenantColumn = (c) => c.attname === "tenant_id" && c.typname === "uuid";

  for (const fk of table.fks) {
    if (fk.target === table.qname) continue; // a self-reference stays NULL
    const target = byName.get(fk.target);
    if (!target) continue;
    let parent = await firstRow(db, target, fk.targetColumns, tenantId, target.columns.some((c) => c.attname === "tenant_id"));
    // A composite key that carries tenant_id names a parent of THIS tenant: another tenant's row (the
    // only one there, as on the second pass through a reference cycle) is no parent at all. A key of
    // tenant_id alone points at meta.tenants, where the tenant's own row is what gets written below.
    const tenantAt = fk.columns.indexOf("tenant_id");
    if (parent !== null && tenantAt >= 0 && fk.columns.length > 1 && tenantId !== null && parent[fk.targetColumns[tenantAt]] !== tenantId) {
      parent = null;
    }
    // A composite key is not checked while any of its columns is NULL (MATCH SIMPLE), so it can be
    // left unset when a column other than tenant_id may be — which is every `--store pg-columns`
    // reference, `(tenant_id, x_id)` with `x_id` nullable, and what breaks a reference cycle such
    // as employee ⟷ department.
    const own = fk.columns.filter((name) => name !== "tenant_id");
    const nullable = (own.length > 0 ? own : fk.columns).some(
      (name) => !table.columns.find((c) => c.attname === name)?.attnotnull,
    );
    if (parent === null) {
      if (nullable) continue;
      return { skipped: `its parent ${fk.target} holds no row (foreign key ${fk.name})` };
    }
    fk.columns.forEach((name, i) => {
      // tenant_id is the seed tenant everywhere; a parent row of another tenant would break that.
      const v = parent[fk.targetColumns[i]];
      if (name === "tenant_id" && v !== tenantId && tenantId !== null) return;
      row.set(name, v);
      fkColumns.add(name);
    });
  }

  for (const c of insertable) {
    let values = fkColumns.has(c.attname) ? [row.get(c.attname)] : isTenantColumn(c) && tenantId !== null ? [tenantId] : candidatesFor(table, c, suffix);
    if (!fkColumns.has(c.attname) && !isTenantColumn(c)) values = await validCandidates(db, c, values);
    if (!c.attnotnull) values = [...values, null];
    if (row.has(c.attname)) {
      cand.set(c.attname, values);
      continue;
    }
    if (isTenantColumn(c) && tenantId !== null) {
      row.set(c.attname, tenantId);
    } else if (c.default_expr !== null) {
      try {
        const r = await db.query(`SELECT (${c.default_expr})::text AS v`);
        row.set(c.attname, r.rows[0].v);
        values = [r.rows[0].v, ...values];
      } catch {
        row.set(c.attname, values[0] ?? null);
      }
    } else if (c.attnotnull) {
      if (values.length === 0 || values[0] === null) return { skipped: `no valid value for NOT NULL ${c.attname} (${c.type})` };
      row.set(c.attname, values[0]);
    } else {
      row.set(c.attname, null);
    }
    cand.set(c.attname, values);
  }

  const columns = insertable.map((c) => c.attname);
  const typeOf = new Map(insertable.map((c) => [c.attname, c.type]));
  const insertSql = `INSERT INTO ${qt(table)} (${columns.map(q).join(", ")}) VALUES (${columns.map((c, i) => `$${i + 1}::${typeOf.get(c)}`).join(", ")})`;
  let lastError = "";
  await db.query("BEGIN");
  try {
    if (table.relrowsecurity && tenantId !== null) {
      await db.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    }
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      await db.query("SAVEPOINT seed");
      try {
        await db.query(insertSql, columns.map((c) => row.get(c)));
        await db.query("RELEASE SAVEPOINT seed");
        await db.query("COMMIT");
        return { seeded: true, attempts: attempt + 1 };
      } catch (err) {
        await db.query("ROLLBACK TO SAVEPOINT seed");
        lastError = `${err.code ?? "?"} ${err.message}`;
        if (err.code === "23514") {
          const check = table.checks.find((x) => x.name === err.constraint);
          if (!check || !(await solveCheck(db, check, row, cand, typeOf))) {
            return rollback(db, `CHECK ${err.constraint}: no candidate combination satisfies it`);
          }
        } else if (err.code === "23502" && err.column && cand.get(err.column)?.[0] !== null && cand.get(err.column)?.length) {
          row.set(err.column, cand.get(err.column)[0]);
        } else if (err.code === "23505") {
          const unique = table.uniques.find((u) => u.name === err.constraint);
          const free = (unique?.columns ?? []).filter((c) => !fkColumns.has(c) && c !== "tenant_id" && cand.has(c));
          if (free.length === 0) return rollback(db, `unique ${err.constraint} cannot be varied (${lastError})`);
          for (const c of free) {
            const list = cand.get(c).filter((v) => v !== null);
            const at = list.indexOf(row.get(c));
            const next = list[at + 1] ?? (typeOf.get(c) === "uuid" ? randomUUID() : `${row.get(c)}-${attempt}`);
            row.set(c, next);
          }
        } else if (/^22/.test(err.code ?? "") && !err.column) {
          // A CHECK can raise rather than fail: `jsonb_array_length` on an object is 22023. Find the
          // one the row breaks, by evaluating each on its own, and solve that one.
          const culprit = await failingCheck(db, table.checks, row, cand, typeOf);
          if (!culprit || !(await solveCheck(db, culprit, row, cand, typeOf))) {
            return rollback(db, lastError);
          }
        } else {
          return rollback(db, lastError);
        }
      }
    }
    return rollback(db, `gave up after ${MAX_ATTEMPTS} attempts (last: ${lastError})`);
  } catch (err) {
    return rollback(db, `${err.code ?? "?"} ${err.message}`);
  }
}

async function rollback(db, reason) {
  await db.query("ROLLBACK").catch(() => {});
  return { skipped: reason.replace(/\s+/g, " ").slice(0, 300) };
}

// The columns a CHECK references, varied over their candidates (the current value first); Postgres
// evaluates the expression over every combination at once and the first that passes is kept.
async function solveCheck(db, check, row, cand, typeOf) {
  const cols = check.columns.filter((c) => cand.has(c));
  if (cols.length === 0) return false;
  const per = Math.max(2, Math.floor(MAX_COMBINATIONS ** (1 / cols.length)));
  const lists = cols.map((c) => {
    const all = [row.get(c), ...cand.get(c)];
    return [...new Set(all.map((v) => (v === null ? "\u0000null" : v)))].slice(0, per).map((v) => (v === "\u0000null" ? null : v));
  });
  const combos = [];
  const walk = (k, acc) => {
    if (combos.length >= MAX_COMBINATIONS) return;
    if (k === lists.length) {
      combos.push(acc);
      return;
    }
    for (const v of lists[k]) walk(k + 1, [...acc, v]);
  };
  walk(0, []);
  const params = [];
  const valuesSql = combos
    .map((combo, i) => {
      const cells = [`${i}`, ...combo.map((v, j) => {
        params.push(v);
        return `$${params.length}::${typeOf.get(cols[j])}`;
      })];
      return `(${cells.join(", ")})`;
    })
    .join(", ");
  const sql = `SELECT __i FROM (VALUES ${valuesSql}) AS v(__i, ${cols.map(q).join(", ")}) WHERE coalesce((${check.expr}), true) ORDER BY __i LIMIT 1`;
  await db.query("SAVEPOINT solve");
  try {
    const r = await db.query(sql, params);
    await db.query("RELEASE SAVEPOINT solve");
    if (r.rows.length === 0) return false;
    const pick = combos[r.rows[0].__i];
    cols.forEach((c, j) => row.set(c, pick[j]));
    return true;
  } catch {
    await db.query("ROLLBACK TO SAVEPOINT solve");
  }
  // The expression raised for some combination (a jsonb_array_length over an object), which fails
  // the whole batch; ask about the combinations one at a time instead, each in its own savepoint.
  for (const combo of combos.slice(0, 300)) {
    if ((await evaluate(db, check, cols, combo, typeOf)) === true) {
      cols.forEach((c, j) => row.set(c, combo[j]));
      return true;
    }
  }
  return false;
}

/** true / false / null (the expression raised) for one assignment of a CHECK's columns. */
async function evaluate(db, check, cols, values, typeOf) {
  const sql = `SELECT coalesce((${check.expr}), true) AS ok FROM (VALUES (${cols.map((c, j) => `$${j + 1}::${typeOf.get(c)}`).join(", ")})) AS v(${cols.map(q).join(", ")})`;
  await db.query("SAVEPOINT probe");
  try {
    const r = await db.query(sql, values);
    await db.query("RELEASE SAVEPOINT probe");
    return r.rows[0].ok === true;
  } catch {
    await db.query("ROLLBACK TO SAVEPOINT probe");
    return null;
  }
}

/** The first CHECK the current row does not pass, or raises on. */
async function failingCheck(db, checks, row, cand, typeOf) {
  for (const check of checks) {
    const cols = check.columns.filter((c) => cand.has(c));
    if (cols.length === 0) continue;
    if ((await evaluate(db, check, cols, cols.map((c) => row.get(c)), typeOf)) !== true) return check;
  }
  return null;
}

const isTenantColumnOf = (t) => t.columns.some((c) => c.attname === "tenant_id" && c.typname === "uuid");

async function countRows(db, table, tenantId) {
  const sql =
    tenantId === null
      ? `SELECT count(*)::int AS n FROM ${qt(table)}`
      : `SELECT count(*)::int AS n FROM ${qt(table)} WHERE "tenant_id" = $1::uuid`;
  return Number((await db.query(sql, tenantId === null ? [] : [tenantId])).rows[0].n);
}

async function tenantIds(db) {
  return (await db.query(`SELECT id::text AS id FROM ${q(META)}."tenants" ORDER BY id LIMIT 2`)).rows.map((r) => r.id);
}

/**
 * Two passes (ADR-0609). The first puts a row for the first tenant in every catalogued table and, on
 * `--store pg-columns`, every boot-schema entity table. The second puts a row for a SECOND tenant in
 * every one of those that carries a `tenant_id`, and fills the second tenant's own company schema
 * (`t_<hex>`, when the test created one) — a schema that holds that company's rows and nobody
 * else's. With two tenants' rows side by side, an upgrade that moves a row from one tenant to the
 * other, or rewrites one company's schema, changes a per-tenant count or digest `compare` reads.
 */
async function seed(summaryPath) {
  const db = await connect();
  try {
    const tables = await introspect(db, [META, ENTITY_SCHEMA]);
    const results = [];
    let tenantId = null;
    for (const table of fkOrder(tables)) {
      const held = await countRows(db, table, null);
      let result;
      if (held > 0) {
        result = { table: table.qname, outcome: "held", rows: held };
      } else {
        const r = await seedTable(db, table, tables, tenantId);
        result = r.seeded ? { table: table.qname, outcome: "seeded", attempts: r.attempts } : { table: table.qname, outcome: "skipped", reason: r.skipped };
      }
      if (table.qname === "meta.tenants" && result.outcome !== "skipped") tenantId = (await tenantIds(db))[0] ?? null;
      results.push(result);
    }

    // ------------------------------------------------------------------ the second tenant
    let ids = await tenantIds(db);
    const tenantsTable = tables.find((t) => t.qname === "meta.tenants");
    if (ids.length < 2 && tenantsTable) {
      await seedTable(db, tenantsTable, tables, null);
      ids = await tenantIds(db);
    }
    const second = ids[1] ?? null;
    const secondResults = [];
    let companySchema = null;
    if (second !== null) {
      companySchema = companySchemaOf(second);
      const all = await introspect(db, [META, ENTITY_SCHEMA, companySchema]);
      if (!all.some((t) => t.schema === companySchema)) companySchema = null;
      for (const table of fkOrder(all)) {
        const company = table.schema === companySchema;
        if (!company && !isTenantColumnOf(table)) continue;
        // A company schema's tables belong to that company alone, so every row there counts; in a
        // shared table only the second tenant's.
        const held = await countRows(db, table, company && !isTenantColumnOf(table) ? null : second);
        let result;
        if (held > 0) {
          result = { table: table.qname, outcome: "held", rows: held };
        } else {
          const r = await seedTable(db, table, all, second);
          result = r.seeded ? { table: table.qname, outcome: "seeded", attempts: r.attempts } : { table: table.qname, outcome: "skipped", reason: r.skipped };
        }
        secondResults.push(result);
      }
    }

    const tally = (rs) => ({
      total: rs.length,
      seeded: rs.filter((r) => r.outcome === "seeded").length,
      held: rs.filter((r) => r.outcome === "held").length,
      skipped: rs.filter((r) => r.outcome === "skipped").length,
    });
    const first = tally(results);
    const secondTally = tally(secondResults);
    for (const r of results.filter((x) => x.outcome === "skipped")) console.log(`seed: skipped ${r.table}: ${r.reason}`);
    for (const r of secondResults.filter((x) => x.outcome === "skipped")) {
      console.log(`seed: skipped ${r.table} for the second tenant: ${r.reason}`);
    }
    const bySchema = (rs) =>
      Object.entries(
        rs.reduce((acc, r) => {
          const schema = r.table.slice(0, r.table.indexOf("."));
          acc[schema] = (acc[schema] ?? 0) + (r.outcome === "skipped" ? 0 : 1);
          return acc;
        }, {}),
      )
        .map(([k, v]) => `${k} ${v}`)
        .join(", ");
    console.log(
      `seed: first tenant — ${first.seeded + first.held} of ${first.total} tables hold rows (${bySchema(results)}; ` +
        `${first.seeded} seeded here, ${first.held} already held rows), ${first.skipped} skipped`,
    );
    console.log(
      second === null
        ? "seed: no second tenant could be made, so no table holds two tenants' rows"
        : `seed: second tenant ${second} — ${secondTally.seeded + secondTally.held} of ${secondTally.total} tables hold its rows ` +
            `(${bySchema(secondResults)}${companySchema === null ? "; no company schema" : `; company schema ${companySchema}`}), ` +
            `${secondTally.skipped} skipped`,
    );
    writeFileSync(
      summaryPath,
      JSON.stringify(
        {
          ...first,
          results,
          second: { tenantId: second, companySchema, ...secondTally, results: secondResults },
        },
        null,
        2,
      ),
    );
  } finally {
    await db.end();
  }
}

// ------------------------------------------------------------------------------------- survival

async function tableState(db) {
  const cols = await db.query(
    `SELECT n.nspname || '.' || c.relname AS qname, n.nspname AS schema, c.relname, a.attname,
            format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE (n.nspname = ANY($1::text[]) OR n.nspname ~ $2) AND c.relkind = 'r'
      ORDER BY n.nspname, c.relname, a.attnum`,
    [[META, ENTITY_SCHEMA], COMPANY_SCHEMA_RE.source],
  );
  const out = {};
  for (const r of cols.rows) {
    // The applier's own bookkeeping gains a row per statement the upgrade runs, by design.
    if (NOT_CATALOGUED.has(r.qname)) continue;
    (out[r.qname] ??= { schema: r.schema, relname: r.relname, columns: {} }).columns[r.attname] = r.type;
  }
  return out;
}

/**
 * A table's row count, a digest of its rows (each rendered over the given columns, sorted), one
 * digest per column of that column's values (sorted, NULL marked) — what still compares when a
 * column is renamed or retyped and the row digest no longer can — and, where the table carries a
 * `tenant_id`, the count and digest per tenant (ADR-0609), so a row that moved from one tenant to
 * another is named as that rather than as "the rows changed".
 */
async function digest(db, table, columns) {
  const list = columns.map((c) => `${q(c)}::text`).join(", ");
  const perColumn = columns
    .map((c, i) => `md5(coalesce(string_agg(coalesce(${q(c)}::text, E'\\\\N'), E'\\n' ORDER BY coalesce(${q(c)}::text, E'\\\\N')), '')) AS c${i}`)
    .join(", ");
  const r = await db.query(
    `SELECT count(*)::int AS n, md5(coalesce(string_agg(ROW(${list})::text, E'\\n' ORDER BY ROW(${list})::text), '')) AS d
            ${perColumn ? `, ${perColumn}` : ""}
       FROM ${qt(table)}`,
  );
  const row = r.rows[0];
  let byTenant = null;
  if (columns.includes("tenant_id")) {
    const t = await db.query(
      `SELECT coalesce("tenant_id"::text, '-') AS t, count(*)::int AS n,
              md5(string_agg(ROW(${list})::text, E'\\n' ORDER BY ROW(${list})::text)) AS d
         FROM ${qt(table)} GROUP BY 1 ORDER BY 1`,
    );
    byTenant = Object.fromEntries(t.rows.map((x) => [x.t, { rows: x.n, digest: x.d }]));
  }
  return { rows: row.n, digest: row.d, byTenant, columnDigests: Object.fromEntries(columns.map((c, i) => [c, row[`c${i}`]])) };
}

async function snapshot(path) {
  const db = await connect();
  try {
    const state = await tableState(db);
    for (const t of Object.values(state)) Object.assign(t, await digest(db, t, Object.keys(t.columns)));
    writeFileSync(path, JSON.stringify(state));
    const populated = Object.values(state).filter((t) => t.rows > 0);
    const twoTenants = populated.filter((t) => t.byTenant !== null && Object.keys(t.byTenant).length >= 2).length;
    const schemas = [...new Set(populated.map((t) => t.schema))].sort().join(", ");
    console.log(
      `snapshot: ${populated.length} of ${Object.keys(state).length} tables hold rows (schemas ${schemas || "none"}), ` +
        `${twoTenants} of them two tenants' rows; their counts and digests recorded`,
    );
  } finally {
    await db.end();
  }
}

/** Per-tenant differences between two snapshots of one table, as findings. */
function tenantFindings(qname, before, now, compareDigests) {
  if (before === null || now === null) return [];
  const out = [];
  for (const tenant of [...new Set([...Object.keys(before), ...Object.keys(now)])].sort()) {
    const b = before[tenant] ?? { rows: 0, digest: null };
    const a = now[tenant] ?? { rows: 0, digest: null };
    if (b.rows !== a.rows) {
      out.push(`${qname}: tenant ${tenant} held ${b.rows} row(s) before the upgrade and ${a.rows} after`);
    } else if (compareDigests && b.digest !== a.digest) {
      out.push(`${qname}: tenant ${tenant}'s rows changed across the upgrade`);
    }
  }
  return out;
}

async function compare(path) {
  const before = JSON.parse(readFileSync(path, "utf8"));
  const db = await connect();
  const problems = [];
  let checked = 0;
  let twoTenants = 0;
  try {
    const after = await tableState(db);
    for (const [qname, b] of Object.entries(before)) {
      const a = after[qname];
      if (!a) {
        problems.push(`${qname} no longer exists`);
        continue;
      }
      const shared = Object.keys(b.columns).filter((c) => a.columns[c] === b.columns[c]);
      const now = await digest(db, a, shared);
      const wholeShape = shared.length === Object.keys(b.columns).length;
      // Per tenant first: a row moved between tenants leaves the table's count unchanged, and this
      // is the finding that names it.
      const perTenant = tenantFindings(qname, b.byTenant ?? null, now.byTenant, wholeShape);
      problems.push(...perTenant);
      if (now.rows !== b.rows) {
        problems.push(`${qname} held ${b.rows} row(s) before the upgrade and ${now.rows} after`);
      } else if (wholeShape) {
        // Every column is still there with its type (a column the upgrade ADDED is not in the
        // list): the rows themselves must be the same.
        if (now.digest !== b.digest && perTenant.length === 0) problems.push(`${qname}'s rows changed across the upgrade`);
      } else {
        // A column was renamed or retyped, so whole rows no longer compare; each column that
        // survived must still hold the same values.
        const changed = shared.filter((c) => now.columnDigests[c] !== b.columnDigests[c]);
        console.log(`compare: ${qname} changed shape (${Object.keys(b.columns).length - shared.length} column(s) renamed or retyped); its other ${shared.length} column(s) compared one by one`);
        if (changed.length > 0) problems.push(`${qname}'s values changed across the upgrade in ${changed.join(", ")}`);
      }
      if (b.rows > 0) checked++;
      if (b.byTenant && Object.keys(b.byTenant).length >= 2) twoTenants++;
    }
  } finally {
    await db.end();
  }
  for (const p of problems) console.log(`compare: ${p}`);
  if (problems.length > 0) process.exit(1);
  console.log(
    `compare: every row survived — ${checked} populated table(s) hold the same rows, column for column, ` +
      `and ${twoTenants} of them the same rows per tenant`,
  );
}

const [cmd, file] = process.argv.slice(2);
const run = { seed, snapshot, compare }[cmd];
if (!run || !file) {
  console.error("usage: migration-upgrade-seed.mjs seed|snapshot|compare <file>");
  process.exit(2);
}
await run(file);
