#!/usr/bin/env node
// The migration upgrade test's column-store step (ADR-0609): applies `--store pg-columns`' entity
// tables for a built-in pack into one schema, with the code of the tree it is given — the base ref's
// for the schema an existing deployment holds, this tree's for the upgrade over it.
//
//   node deploy/migration-upgrade-columns.mjs <tree> <pack> [<schema>]
//
// It is `operate-server column-schema` without the rest of the serving binary: the same
// `resolveManifest` over the built-in packs that `loadBuiltinPack` runs, and the same
// `ColumnMappedEntityStore.ensureSchema()` that `runColumnSchema` calls, as the connecting role (the
// owner). It exists so the test builds three packages more than the architect CLI's closure
// (operate-runtime-pg and the two packs) rather than the forty-odd the serving binary needs, which
// kept the job inside the fast CI budget; what it does not run — the grants and the index-plan line
// `column-schema` prints — changes no table and no row. A pack is a `pack-erp-<name>` package of
// the tree, resolved over every built-in pack package that tree has. Connection from the PG* variables.
import { readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [treeArg, alias, schema] = process.argv.slice(2);
if (!treeArg || !alias || !/^erp-[a-z]+$/.test(alias) || (schema !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema))) {
  console.error("usage: migration-upgrade-columns.mjs <tree> <erp-pack> [<schema>]");
  process.exit(2);
}
const tree = resolve(treeArg);
const load = (rel) => import(pathToFileURL(join(tree, rel)).href);

const { resolveManifest, tryValidateManifest } = await load("packages/kernel/dist/manifest/index.js");
const { createNodePgConnection, parsePgEnvConfig } = await load("packages/kernel-pg/dist/src/index.js");
const { ColumnMappedEntityStore } = await load("packages/operate-runtime-pg/dist/index.js");

// Every built-in pack package this tree has, keyed by its slug, so lineage resolves as it does in
// the serving binary (pharma → core, grocery → retail → core). Only packs whose dist is built are
// readable; the test builds core and the pack it asks for.
const builders = new Map();
let wanted = null;
for (const dir of readdirSync(join(tree, "packages"))) {
  if (!dir.startsWith("pack-erp-")) continue;
  const entry = join("packages", dir, "dist/index.js");
  if (!existsSync(join(tree, entry))) continue;
  const mod = await load(entry);
  const build = Object.entries(mod).find(([k, v]) => /^buildErp[A-Za-z]+Pack$/.test(k) && typeof v === "function")?.[1];
  const slug = Object.entries(mod).find(([k, v]) => /^ERP_[A-Z_]+_PACK_SLUG$/.test(k) && typeof v === "string")?.[1];
  if (!build || !slug) continue;
  builders.set(slug, build);
  if (dir === `pack-${alias}`) wanted = build;
}
if (wanted === null) {
  console.error(`migration-upgrade-columns: no built pack-${alias} in ${tree}`);
  process.exit(2);
}
const registry = { getManifest: async (id) => builders.get(id)?.() ?? null };
const manifest = await resolveManifest(wanted(), { registry });
const valid = tryValidateManifest(manifest);
if (!valid.ok) {
  console.error(`migration-upgrade-columns: pack '${alias}' failed validation: ${valid.errors.map((e) => e.message).join("; ")}`);
  process.exit(1);
}

const conn = createNodePgConnection(parsePgEnvConfig());
try {
  const refusals = [];
  const store = new ColumnMappedEntityStore(conn, manifest, {
    ...(schema !== undefined ? { schema } : {}),
    encryptionKey: () => {
      throw new Error("the column-store step applies DDL and reads no column-encryption key");
    },
    onUniqueIndexRefused: (entity, _sql, detail) => refusals.push(`${entity}: ${detail}`),
  });
  const ensured = await store.ensureSchema();
  if (ensured.mode === "verified") {
    console.error(`migration-upgrade-columns: role '${ensured.role ?? "?"}' cannot apply DDL to '${ensured.schema ?? "?"}'; run as the owner`);
    process.exit(1);
  }
  for (const r of refusals) console.log(`migration-upgrade-columns: unique index not built — ${r}`);
  console.log(`migration-upgrade-columns: ${alias} applied to schema ${ensured.schema ?? schema ?? "public"} (${refusals.length} unique index(es) not built)`);
} finally {
  await conn.close();
}
