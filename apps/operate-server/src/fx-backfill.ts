/**
 * `operate-server fx-backfill` — records the European Central Bank's reference rates for **past**
 * dates (ADR-0537), which the daily refresh (ADR-0503, ADR-0529) can only record for the day it runs.
 *
 * A deployment that turned `--fx-rates-source ecb` on today has no rate for yesterday, so a foreign
 * document dated last month is refused `exchange_rate_unresolved` until somebody types the rates in.
 * The ECB publishes the same reference rates for every working day since 4 January 1999, in the same
 * Cube format the daily document uses, so this pass reads that history and writes, for each ECB date
 * in `[--from, --to]`, **exactly the rows the daily job would have written that day**: the same
 * `fxRateTargets` decides which pairs a tenant has, the same `recordFxRates` decides each figure and
 * whether to write it, and every write is dispatched through the gateway's own create handler as the
 * job's is, so the row meets the grants, the guards and an audit row in its own transaction. Only the
 * audit origin differs (`maintenance:fx_rate_backfill run:<id>`), so a reader can tell a backfilled
 * rate from one the job recorded.
 *
 * Precedence is the daily job's: a date already holding a rate of equal or higher rank
 * (manual > market > peg) is left alone, so a rate a person typed in is never overwritten, and a
 * re-run writes nothing twice.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import {
  columnKeyRefFor,
  createNodePgConnection,
  parsePgEnvConfig,
  type PgConnection,
} from "@crossengin/kernel-pg";
import type { Manifest } from "@crossengin/kernel/manifest";
import {
  compileOperateServer,
  TenantNotWritable,
  TenantStandingUnknown,
  type TransactionalEntityStore,
} from "@crossengin/operate-runtime";
import {
  COLUMN_STORE_DEFAULT_SCHEMA,
  ColumnMappedEntityStore,
  PostgresEntityStore,
  PostgresSettingsStore,
  columnPlansForManifest,
  verifyColumnSchema,
} from "@crossengin/operate-runtime-pg";

import { AmbientTransactions } from "./ambient-transaction.js";
import { auditChainStore } from "./audit-chain.js";
import { formatAuditChain, loadAuditChainFile, resolveAuditChain } from "./audit-chain-env.js";
import { PostgresAuditEmitter } from "./audit-log-store.js";
import { CliUsageError } from "./cli.js";
import { buildEntityAuditRecorder } from "./entity-audit-recorder.js";
import { fxRateTargets, recordFxRates, type FxRateTally } from "./erp-job-handlers.js";
import {
  ECB_HISTORY_90D_URL,
  ECB_HISTORY_FULL_URL,
  FxRatesUnavailable,
  composeUsdPegs,
  fetchEcbHistory,
  isCalendarDate,
  parseUsdPegSpec,
  type FxRatesSnapshot,
  type UsdPeg,
} from "./fx-rates.js";
import { PostgresIndustryPackStore } from "./industry-pack-store.js";
import { tenantStandingFromDirectory } from "./job-tenant-standing.js";
import { BUILTIN_PACK_NAMES, loadBuiltinPack, loadManifestFromJson } from "./manifest-source.js";
import { PostgresTenantStore } from "./platform-admin.js";
import { principalRolesFromScopes } from "./principals.js";
import { PostgresTenantSource } from "./scheduler.js";
import { PostgresTenantManifestStore } from "./tenant-manifests.js";
import { tenantStatusDirectoryFromStore } from "./tenant-status-gate.js";

/** The first day the ECB published reference rates for. */
export const ECB_FIRST_RATE_DATE = "1999-01-04";

/**
 * How far back the ninety-day document is trusted to reach. It holds the last ninety calendar days'
 * working days (on 2026-12-17 its first date was 2026-09-21, 87 days back), so a range starting within
 * 80 days is read from it and anything older from the full history (about 8 MB). A range the chosen
 * document does not reach is reported, never silently shortened.
 */
export const ECB_HISTORY_90D_REACH_DAYS = 80;

/** A key reference over a setting nothing sets: an encrypted column read through it raises. */
const FX_BACKFILL_NO_COLUMN_KEY_REF = columnKeyRefFor("app.fx_backfill_reads_no_encrypted_column");

/** The entities the pass reads or writes, so a pg-columns check asks about nothing else. */
const FX_BACKFILL_ENTITIES = ["Currency", "ExchangeRate"] as const;

export interface FxBackfillOptions {
  readonly pack: string | null;
  readonly manifestPath: string | null;
  readonly store: "pg" | "pg-columns";
  readonly schema: string | null;
  readonly tenantId: string | null;
  readonly allTenants: boolean;
  readonly from: string;
  readonly to: string;
  readonly plan: boolean;
  /** An explicit history document; null picks the ninety-day or the full one by `from`. */
  readonly historyUrl: string | null;
  readonly usdPegsBuiltin: boolean;
  readonly usdPegs: readonly UsdPeg[];
  /** The role the writes are authorized as: the deployment's `--job-actor-role`. */
  readonly actorRole: string;
  readonly auditChainConfig: string | null;
  readonly format: "human" | "json";
  readonly help: boolean;
}

const TENANT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE_RE = /^[a-z][a-z0-9_]{0,63}$/;

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Parses the argv after the `fx-backfill` token. `--store`, the scope and the range have **no
 * default**: each decides which rows are written, and a wrong default does not fail — it writes into
 * the wrong store's tables or over the wrong days (ADR-0328's rule).
 */
export function parseFxBackfillArgs(argv: readonly string[], today: string): FxBackfillOptions {
  let pack: string | null = null;
  let manifestPath: string | null = null;
  let store: "pg" | "pg-columns" | null = null;
  let schema: string | null = null;
  let tenantId: string | null = null;
  let allTenants = false;
  let from: string | null = null;
  let to: string | null = null;
  let plan = false;
  let historyUrl: string | null = null;
  let usdPegsBuiltin = false;
  const usdPegs: UsdPeg[] = [];
  let actorRole = "erp_admin";
  let auditChainConfig: string | null = null;
  let format: "human" | "json" = "human";
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const eq = arg.indexOf("=");
    const flag = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    const inline = arg.startsWith("--") && eq > 0 ? arg.slice(eq + 1) : null;
    const value = (): string => {
      if (inline !== null) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--"))
        throw new CliUsageError(`${flag} requires a value`);
      i += 1;
      return next;
    };
    if (flag === "--help" || flag === "-h") help = true;
    else if (flag === "--pack") pack = value();
    else if (flag === "--manifest") manifestPath = value();
    else if (flag === "--store") {
      const raw = value();
      if (raw !== "pg" && raw !== "pg-columns") {
        throw new CliUsageError(
          `invalid --store: ${raw} (pg|pg-columns; the in-memory store holds no rate)`,
        );
      }
      store = raw;
    } else if (flag === "--schema") schema = value();
    else if (flag === "--tenant") tenantId = value();
    else if (flag === "--all-tenants") allTenants = true;
    else if (flag === "--from") from = value();
    else if (flag === "--to") to = value();
    else if (flag === "--plan") plan = true;
    else if (flag === "--ecb-history-url") historyUrl = value();
    else if (flag === "--fx-usd-pegs") {
      const raw = value();
      if (raw !== "builtin") throw new CliUsageError(`invalid --fx-usd-pegs: ${raw} (builtin)`);
      usdPegsBuiltin = true;
    } else if (flag === "--fx-usd-peg") {
      try {
        usdPegs.push(parseUsdPegSpec(value()));
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
      }
    } else if (flag === "--job-actor-role") {
      const raw = value();
      if (!ROLE_RE.test(raw)) throw new CliUsageError(`invalid --job-actor-role: ${raw}`);
      actorRole = raw;
    } else if (flag === "--audit-chain-config") auditChainConfig = value();
    else if (flag === "--format") {
      const raw = value();
      if (raw !== "human" && raw !== "json")
        throw new CliUsageError(`invalid --format: ${raw} (human|json)`);
      format = raw;
    } else throw new CliUsageError(`fx-backfill: unknown argument '${arg}'`);
  }

  if (!help) {
    if ((pack === null) === (manifestPath === null)) {
      throw new CliUsageError(
        "exactly one of --pack or --manifest is required: the pack the serving API runs",
      );
    }
    if (store === null)
      throw new CliUsageError(
        "fx-backfill requires --store pg|pg-columns: the store the API serves from",
      );
    if ((tenantId === null) === !allTenants) {
      throw new CliUsageError(
        "fx-backfill requires exactly one of --tenant <uuid> or --all-tenants",
      );
    }
    if (tenantId !== null && !TENANT_UUID_RE.test(tenantId))
      throw new CliUsageError(`invalid --tenant: ${tenantId}`);
    if (from === null || to === null)
      throw new CliUsageError("fx-backfill requires --from YYYY-MM-DD and --to YYYY-MM-DD");
    if (!isCalendarDate(from))
      throw new CliUsageError(`invalid --from: ${from} (a calendar date, YYYY-MM-DD)`);
    if (!isCalendarDate(to))
      throw new CliUsageError(`invalid --to: ${to} (a calendar date, YYYY-MM-DD)`);
    if (from > to) throw new CliUsageError(`--from ${from} is after --to ${to}`);
    if (to > today)
      throw new CliUsageError(
        `--to ${to} is after today (${today}); no rate is published for a future day`,
      );
  }
  return {
    pack,
    manifestPath,
    store: store ?? "pg",
    schema,
    tenantId,
    allTenants,
    from: from ?? today,
    to: to ?? today,
    plan,
    historyUrl,
    usdPegsBuiltin,
    usdPegs,
    actorRole,
    auditChainConfig,
    format,
    help,
  };
}

/** The ninety-day document for a range starting within its reach, else the full history. */
export function ecbHistoryUrlFor(from: string, today: string): string {
  return from >= addDays(today, -ECB_HISTORY_90D_REACH_DAYS)
    ? ECB_HISTORY_90D_URL
    : ECB_HISTORY_FULL_URL;
}

/** The ECB dates in `[from, to]`, oldest first. Weekends and TARGET holidays have no set. */
export function snapshotsInRange(
  history: readonly FxRatesSnapshot[],
  from: string,
  to: string,
): readonly FxRatesSnapshot[] {
  return history
    .filter((s) => s.date >= from && s.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date));
}

export const FX_BACKFILL_RUN_REFUSALS = [
  "history_unavailable",
  "history_does_not_reach",
  "exchange_rate_not_served",
  "schema_not_provisioned",
  "encrypted_column_unsupported",
] as const;
export type FxBackfillRunRefusal = (typeof FX_BACKFILL_RUN_REFUSALS)[number];

export const FX_BACKFILL_TENANT_REFUSALS = [
  "tenant_manifest_unreadable",
  "tenant_manifest_unsupported",
  "tenant_industry_pack_unsupported",
  "tenant_not_writable",
  "tenant_standing_unknown",
  "functional_currency_unset",
  "functional_currency_unrecorded",
] as const;
export type FxBackfillTenantRefusal = (typeof FX_BACKFILL_TENANT_REFUSALS)[number];

export interface FxBackfillDateReport {
  readonly date: string;
  readonly recorded: number;
  readonly wouldRecord: number;
  readonly alreadyRecorded: number;
  readonly outrankedLowerSource: number;
  readonly bySource: Readonly<Record<string, number>>;
  readonly unquoted: readonly string[];
  /** Set when nothing quotes the tenant's functional currency on that date; nothing was written then. */
  readonly functionalUnquoted: boolean;
  /** Writes the gateway refused, by pair and code — never by value. */
  readonly refused: readonly {
    readonly where: string;
    readonly status: number;
    readonly error: string;
  }[];
}

export interface FxBackfillTenantReport {
  readonly tenantId: string;
  readonly refusal: { readonly reason: FxBackfillTenantRefusal; readonly detail: string } | null;
  /** Null when there was nothing to rate (one currency, or none). */
  readonly functional: string | null;
  readonly dates: readonly FxBackfillDateReport[];
}

export interface FxBackfillReport {
  readonly runId: string;
  readonly plan: boolean;
  readonly store: "pg" | "pg-columns";
  /** Whether the audit rows are anchored into the chain; meaningless under `--plan`. */
  readonly anchored: boolean;
  readonly range: { readonly from: string; readonly to: string };
  readonly document: {
    readonly url: string;
    readonly firstDate: string | null;
    readonly lastDate: string | null;
    /** ECB dates in the range; calendar days with no set (weekends, TARGET holidays) are not counted. */
    readonly datesInRange: number;
  } | null;
  readonly pegs: readonly string[];
  readonly refusal: { readonly reason: FxBackfillRunRefusal; readonly detail: string } | null;
  readonly tenants: readonly FxBackfillTenantReport[];
  readonly ok: boolean;
}

/** A refusal at any level, or a refused write, or a date whose functional currency nothing quoted. */
export function fxBackfillFailed(report: Pick<FxBackfillReport, "refusal" | "tenants">): boolean {
  if (report.refusal !== null) return true;
  return report.tenants.some(
    (t) => t.refusal !== null || t.dates.some((d) => d.refused.length > 0 || d.functionalUnquoted),
  );
}

class DateTally implements FxRateTally {
  readonly counts: Record<string, number> = {};
  readonly refused: { where: string; status: number; error: string }[] = [];
  count(key: string, n = 1): void {
    this.counts[key] = (this.counts[key] ?? 0) + n;
  }
  refuse(where: string, r: { readonly status: number; readonly error: string }): void {
    this.refused.push({ where, status: r.status, error: r.error });
  }
}

export interface FxBackfillDeps {
  readonly connect?: () => PgConnection;
  readonly fetch?: typeof fetch;
  readonly today?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * The runner: reads the history document once, builds the store the API serves from as the role the
 * API serves as, compiles the manifest so every write goes through the create handler a request is
 * served by, and records each tenant's dates in turn. Nothing is written under `--plan`; nothing at all
 * is written when the history document cannot be read in full.
 */
export async function runFxBackfill(
  options: FxBackfillOptions,
  deps: FxBackfillDeps = {},
): Promise<FxBackfillReport> {
  const runId = randomUUID();
  const today = deps.today ?? new Date().toISOString().slice(0, 10);
  const pegs = composeUsdPegs(options.usdPegsBuiltin, options.usdPegs);
  const base = {
    runId,
    plan: options.plan,
    store: options.store,
    range: { from: options.from, to: options.to },
    pegs: [...pegs.keys()].sort(),
  };
  const refused = (
    reason: FxBackfillRunRefusal,
    detail: string,
    document: FxBackfillReport["document"],
    anchored = false,
  ): FxBackfillReport => ({
    ...base,
    anchored,
    document,
    refusal: { reason, detail },
    tenants: [],
    ok: false,
  });

  // The history first: no connection is opened, and nothing written, for a document that cannot be read.
  const url = options.historyUrl ?? ecbHistoryUrlFor(options.from, today);
  let history: readonly FxRatesSnapshot[];
  try {
    history = await fetchEcbHistory({
      url,
      ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    });
  } catch (err) {
    if (err instanceof FxRatesUnavailable || err instanceof Error)
      return refused("history_unavailable", err.message, null);
    throw err;
  }
  const firstDate = history[0]?.date ?? null;
  const lastDate = history[history.length - 1]?.date ?? null;
  const inRange = snapshotsInRange(history, options.from, options.to);
  const document = { url, firstDate, lastDate, datesInRange: inRange.length };
  // A range starting before the document does is a range this document cannot answer in full; the
  // ECB's own first day is the one honest exception, since nothing earlier exists anywhere.
  if (firstDate !== null && options.from < firstDate && firstDate > ECB_FIRST_RATE_DATE) {
    return refused(
      "history_does_not_reach",
      `the document read (${url}) starts at ${firstDate}, after --from ${options.from}; pass --ecb-history-url ${ECB_HISTORY_FULL_URL}`,
      document,
    );
  }

  const manifest: Manifest =
    options.manifestPath !== null
      ? loadManifestFromJson(await readFile(options.manifestPath, "utf8"))
      : await loadBuiltinPack(options.pack ?? "");
  const env = deps.env ?? process.env;
  const auditChain = resolveAuditChain({
    env,
    file:
      options.auditChainConfig !== null ? await loadAuditChainFile(options.auditChainConfig) : null,
  });
  if (auditChain.kind === "refused") throw new Error(formatAuditChain(auditChain));
  const anchored = auditChain.kind === "resolved";
  const schemaOpt = options.schema !== null ? { schema: options.schema } : {};

  const ambient = new AmbientTransactions();
  const pooled = (deps.connect ?? (() => createNodePgConnection(parsePgEnvConfig())))();
  try {
    const conn = ambient.wrap(pooled);
    let store: TransactionalEntityStore;
    if (options.store === "pg-columns") {
      const plans = columnPlansForManifest(manifest, {
        schema: options.schema ?? COLUMN_STORE_DEFAULT_SCHEMA,
      });
      const wanted = new Map(
        [...plans].filter(([entity]) =>
          (FX_BACKFILL_ENTITIES as readonly string[]).includes(entity),
        ),
      );
      const encrypted = [...wanted].flatMap(([entity, plan]) =>
        plan.columns.filter((c) => c.encryptAtRest).map((c) => `${entity}.${c.field}`),
      );
      if (encrypted.length > 0) {
        return refused(
          "encrypted_column_unsupported",
          `${encrypted.join(", ")} is encrypted at rest, and this pass holds no column key`,
          document,
          anchored,
        );
      }
      // The search wrapper and pgcrypto serve requests this pass never issues.
      const shortfalls = (await verifyColumnSchema(conn, wanted, [])).filter(
        (s) => s.kind !== "search_function_absent" && s.kind !== "extension_absent",
      );
      if (shortfalls.length > 0) {
        const shown = shortfalls.slice(0, 8).map((s) => `${s.kind} ${s.object}`);
        return refused(
          "schema_not_provisioned",
          `${shortfalls.length.toString()} shortfall(s): ${shown.join("; ")} — run 'operate-server column-schema' as the schema's owner, then run this as the serving role`,
          document,
          anchored,
        );
      }
      // Built without `ensureSchema`: a maintenance pass applies no DDL the owner's one-shot owns. The
      // key reference is the raising form over a setting nothing sets, as the withholding backfill's
      // is: the store would otherwise refuse construction for any encrypting entity of the pack, and
      // the two entities this pass touches were checked above to encrypt nothing.
      store = new ColumnMappedEntityStore(conn, manifest, {
        ...(options.schema !== null ? { schema: options.schema } : {}),
        encryptionKeyRef: FX_BACKFILL_NO_COLUMN_KEY_REF,
      });
    } else {
      store = new PostgresEntityStore(conn, { ...schemaOpt, manifest });
    }

    const emitter = new PostgresAuditEmitter(conn, {
      ...schemaOpt,
      ...(anchored ? { chain: auditChainStore(conn, auditChain.material.config) } : {}),
    });
    const auditor = buildEntityAuditRecorder({
      sink: emitter,
      currentTransaction: () => ambient.current(),
      onRefused: (event, reason) =>
        console.error(
          `[fx-backfill] audit row for ExchangeRate (tenant ${event.tenantId}) could not be written: ${reason} — the write was rolled back`,
        ),
    });
    const settings = new PostgresSettingsStore(conn, options.schema ?? undefined);
    const compiled = compileOperateServer(manifest, {
      store,
      principalRoles: (principal) => principalRolesFromScopes(principal?.grantedScopes ?? []),
      settingsStore: settings,
      entityAudit: auditor,
    });
    const access = compiled.systemEntityAccess;
    if (!access.serves("ExchangeRate", "create")) {
      return refused(
        "exchange_rate_not_served",
        "this manifest declares no ExchangeRate a rate could be written to",
        document,
        anchored,
      );
    }
    const standing = tenantStandingFromDirectory(
      tenantStatusDirectoryFromStore(new PostgresTenantStore(conn, schemaOpt)),
    );
    const tenantIds =
      options.tenantId !== null
        ? [options.tenantId]
        : await new PostgresTenantSource(conn, {
            ...schemaOpt,
            statuses: ["active"],
          }).activeTenantIds();
    const ownManifests = new PostgresTenantManifestStore(conn, schemaOpt);
    const packs = new PostgresIndustryPackStore(conn, schemaOpt);
    const origin = { kind: "maintenance", operation: "fx_rate_backfill", runId } as const;

    const tenants: FxBackfillTenantReport[] = [];
    for (const tenantId of tenantIds) {
      const tenantRefused = (reason: FxBackfillTenantRefusal, detail: string): void => {
        tenants.push({ tenantId, refusal: { reason, detail }, functional: null, dates: [] });
      };
      // A tenant serving its own activated manifest is served by its own compiled gateway, whose
      // ExchangeRate and grants may differ; writing through the deployment's would apply the wrong
      // manifest's rules to its rows.
      try {
        if ((await ownManifests.activeManifestFor(tenantId)) !== null) {
          tenantRefused(
            "tenant_manifest_unsupported",
            "this tenant serves its own activated manifest",
          );
          continue;
        }
      } catch (err) {
        tenantRefused(
          "tenant_manifest_unreadable",
          err instanceof Error ? err.name : "unknown error",
        );
        continue;
      }
      // On the column store a company holding an industry pack has its records in its own schema
      // (ADR-0523); this pass's store addresses the boot schema, so it would write the rates where the
      // company's postings never read them.
      if (options.store === "pg-columns") {
        try {
          const assignment = await packs.get(tenantId);
          if (assignment !== null && assignment.status !== "removed") {
            tenantRefused(
              "tenant_industry_pack_unsupported",
              `this tenant holds the ${assignment.pack} pack, whose records live in its own schema on --store pg-columns`,
            );
            continue;
          }
        } catch (err) {
          tenantRefused(
            "tenant_manifest_unreadable",
            err instanceof Error ? err.name : "unknown error",
          );
          continue;
        }
      }
      const tenantAccess = access.forTenant(tenantId, {
        roles: [options.actorRole],
        origin,
        standing,
      });
      try {
        await tenantAccess.assertWritable();
      } catch (err) {
        if (err instanceof TenantNotWritable) tenantRefused("tenant_not_writable", err.message);
        else if (err instanceof TenantStandingUnknown)
          tenantRefused(
            "tenant_standing_unknown",
            "the tenant's lifecycle state could not be read",
          );
        else throw err;
        continue;
      }
      const targets = await fxRateTargets(tenantAccess, settings);
      if (targets.kind === "nothing_to_rate") {
        tenants.push({ tenantId, refusal: null, functional: null, dates: [] });
        continue;
      }
      if (targets.kind === "refused") {
        tenantRefused(targets.code, targets.message);
        continue;
      }
      const dates: FxBackfillDateReport[] = [];
      for (const snapshot of inRange) {
        const tally = new DateTally();
        let outcome;
        try {
          outcome = await recordFxRates({
            access: tenantAccess,
            targets,
            snapshots: [snapshot],
            pegs,
            plan: options.plan,
            tally,
          });
        } catch (err) {
          if (err instanceof TenantNotWritable) {
            tenantRefused("tenant_not_writable", err.message);
            break;
          }
          throw err;
        }
        dates.push({
          date: snapshot.date,
          recorded: tally.counts["recorded"] ?? 0,
          wouldRecord: tally.counts["would_record"] ?? 0,
          alreadyRecorded: tally.counts["already_recorded"] ?? 0,
          outrankedLowerSource: tally.counts["outranked_lower_source"] ?? 0,
          bySource: outcome.kind === "recorded" ? outcome.bySource : {},
          unquoted: outcome.kind === "recorded" ? outcome.unquoted : [],
          functionalUnquoted: outcome.kind === "functional_unquoted",
          refused: tally.refused,
        });
      }
      if (tenants.some((t) => t.tenantId === tenantId)) continue;
      tenants.push({ tenantId, refusal: null, functional: targets.functional, dates });
    }
    const report: FxBackfillReport = {
      ...base,
      anchored,
      document,
      refusal: null,
      tenants,
      ok: true,
    };
    return { ...report, ok: !fxBackfillFailed(report) };
  } finally {
    await pooled.close();
  }
}

/** The human report: one line per tenant with its totals, the dates that need a person named. */
export function formatFxBackfill(report: FxBackfillReport): string {
  const head = report.plan ? "fx-backfill --plan (nothing written)" : "fx-backfill";
  const lines: string[] = [
    `${head}: ${report.range.from}..${report.range.to}, run ${report.runId}`,
    report.document === null
      ? "  history: not read"
      : `  history: ${report.document.url} (${report.document.firstDate ?? "?"}..${report.document.lastDate ?? "?"}), ${report.document.datesInRange.toString()} ECB date(s) in range`,
    `  pegs: ${report.pegs.length === 0 ? "none (a currency the ECB does not quote is reported, never derived)" : report.pegs.join(", ")}`,
  ];
  if (!report.plan)
    lines.push(
      `  audit rows: ${report.anchored ? "anchored in the chain" : "written unanchored (no chain key configured)"}`,
    );
  if (report.refusal !== null) {
    lines.push(`  REFUSED ${report.refusal.reason}: ${report.refusal.detail}`);
    return lines.join("\n");
  }
  for (const t of report.tenants) {
    if (t.refusal !== null) {
      lines.push(`  tenant ${t.tenantId}: refused ${t.refusal.reason} — ${t.refusal.detail}`);
      continue;
    }
    if (t.functional === null) {
      lines.push(`  tenant ${t.tenantId}: nothing to rate (one currency or none)`);
      continue;
    }
    const sum = (
      k: keyof Pick<FxBackfillDateReport, "recorded" | "wouldRecord" | "alreadyRecorded">,
    ): number => t.dates.reduce((n, d) => n + d[k], 0);
    const unquoted = [...new Set(t.dates.flatMap((d) => d.unquoted))].sort();
    lines.push(
      `  tenant ${t.tenantId} (into ${t.functional}): ${report.plan ? `${sum("wouldRecord").toString()} would be recorded` : `${sum("recorded").toString()} recorded`}, ${sum("alreadyRecorded").toString()} already recorded over ${t.dates.length.toString()} date(s)` +
        (unquoted.length > 0 ? `; not quoted by the ECB: ${unquoted.join(", ")}` : ""),
    );
    const noFunctional = t.dates.filter((d) => d.functionalUnquoted).map((d) => d.date);
    if (noFunctional.length > 0) {
      lines.push(
        `    ${t.functional} is not quoted on ${noFunctional.length.toString()} date(s) (first ${noFunctional[0] ?? ""}): nothing written for those`,
      );
    }
    for (const d of t.dates)
      for (const r of d.refused)
        lines.push(`    refused ${r.where}: ${r.status.toString()} ${r.error}`);
  }
  lines.push(report.ok ? "  ok" : "  NOT ok: see the refusals above");
  return lines.join("\n");
}

export const fxBackfillHelpText = `operate-server fx-backfill — record the ECB's reference rates for past dates

Usage:
  operate-server fx-backfill --pack <name> --store pg|pg-columns --tenant <uuid> --from YYYY-MM-DD --to YYYY-MM-DD [--plan] [options]
  operate-server fx-backfill --pack <name> --store pg|pg-columns --all-tenants --from YYYY-MM-DD --to YYYY-MM-DD [--plan] [options]

Why: the daily erp-core-fx-rate-refresh job records today's rates only, so a document dated before the
job was turned on is refused exchange_rate_unresolved. The ECB publishes the same reference rates for
every working day since ${ECB_FIRST_RATE_DATE}. This pass reads that history and, for each ECB date in
the range, writes the rows the daily job would have written that day: one spot ExchangeRate per active
currency into the tenant's functional currency (defaults.currency), dated the ECB's date, source ecb,
its quotes in basis. Weekends and TARGET holidays have no ECB date and get no row; a posting on such a
day already takes the latest rate on or before it.

Precedence is the daily job's: a date already holding a rate of equal or higher rank (manual > market >
peg) is left alone, so a rate typed in by a person is never overwritten and a re-run writes nothing
twice. Every write goes through the create handler a request is served by, as --job-actor-role, with
one meta.audit_log row in the write's own transaction reading maintenance:fx_rate_backfill run:<id>.

The history document is read before anything else and refused whole on one line it cannot read, so a
partly read history never writes some days and silently skips others. A range starting within
${ECB_HISTORY_90D_REACH_DAYS.toString()} days is read from the ninety-day document, anything older from the full
history (about 8 MB). A currency the ECB does not quote is listed, never derived, unless a US-dollar
peg is passed; a peg is applied to every date in the range as declared today, so pass one only for a
range over which that peg held.

Required:
  --pack <name>            Built-in vertical pack the API serves: ${BUILTIN_PACK_NAMES.join(", ")}
  --manifest <file>        ...or a resolved manifest JSON document (exactly one of the two)
  --store pg|pg-columns    The store the API serves from (no default)
  --tenant <uuid>          One tenant, or
  --all-tenants            every active tenant in meta.tenants
  --from YYYY-MM-DD        First date (inclusive)
  --to YYYY-MM-DD          Last date (inclusive; not after today)

Options:
  --plan                   Report what would be recorded and write nothing
  --ecb-history-url <url>  Read this history document instead (https, or http on loopback)
  --fx-usd-pegs builtin    Derive the built-in US-dollar pegs (AED, SAR, QAR, BHD, OMR, JOD) through
                           each day's ECB dollar rate, as --fx-usd-pegs does for the daily job
  --fx-usd-peg CODE=rate   Declare or replace one peg (repeatable)
  --job-actor-role <role>  The role writes are authorized as (default erp_admin), as the job's
  --schema <name>          The --schema the API runs with
  --audit-chain-config <file>  The API's chain file, if it uses one; otherwise AUDIT_CHAIN_SIGNING_KEY
                           anchors the audit rows. With neither they are written unanchored and the
                           report says so
  --format human|json      Output format (default human)

Run it as the role the API serves as (crossengin_app). A tenant serving its own activated manifest is
refused, as is (on --store pg-columns) a company holding an industry pack, whose records live in its
own schema. Exit 0 when nothing was refused, 1 otherwise, 2 on a usage error.
`;

export interface FxBackfillCommandDeps {
  readonly run: (options: FxBackfillOptions) => Promise<FxBackfillReport>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly today?: string;
}

/** The subcommand from argv to exit code, with the runner injected so the mapping is testable. */
export async function fxBackfillCommand(
  argv: readonly string[],
  deps: FxBackfillCommandDeps,
): Promise<number> {
  let options: FxBackfillOptions;
  try {
    options = parseFxBackfillArgs(argv, deps.today ?? new Date().toISOString().slice(0, 10));
  } catch (err) {
    if (err instanceof CliUsageError) {
      deps.stderr(`error: ${err.message}\n\n${fxBackfillHelpText}`);
      return 2;
    }
    throw err;
  }
  if (options.help) {
    deps.stdout(fxBackfillHelpText);
    return 0;
  }
  const report = await deps.run(options);
  deps.stdout(
    options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${formatFxBackfill(report)}\n`,
  );
  return report.ok ? 0 : 1;
}
