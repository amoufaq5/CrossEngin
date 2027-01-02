/**
 * `operate-server backfill-gratuity-receivables` — fills in what a leaver still owes on an
 * end-of-service settlement reversed to the employee receivable before ADR-0645 (ADR-0655).
 *
 * ADR-0645 stamps `GratuitySettlement.receivable_outstanding` when a paid settlement is reversed with
 * `reversal_recovery: receivable`, and restamps it whenever a repayment is posted or reversed. A
 * settlement reversed before that change carries no figure until its first repayment posts, so the
 * console shows nothing owed for a leaver who owes the whole award. This pass stamps the figure the
 * running server would have: the award as the reversal reads it (`paidAmount`), less every posted
 * repayment of it ({@link deriveReceivableOutstanding}).
 *
 * Nothing is guessed. A settlement whose award does not read, whose posted repayments do not read, or
 * are in another currency and carry no `settlement_amount` saying what they repaid in the award's
 * (ADR-0661), whose repayments add up to more than the award, or whose receivable entry
 * does not record the award against one account, is refused by name and left alone. A settlement
 * already carrying the figure the derivation gives is left alone, and one carrying a different
 * figure is refused rather than overwritten: the running server maintains that stamp, so a
 * disagreement is something to look at, not something to correct blind.
 *
 * Each settlement is stamped in its own transaction, under the lock every repayment posting of it
 * takes (so a repayment posted while the pass runs decides after it, against the stamp), with its
 * row locked and one `meta.audit_log` row in the same transaction; if the row cannot be written the
 * stamp rolls back.
 *
 * A company is read through the manifest it is served (ADR-0661): its industry pack or its own
 * activated design, resolved as the API's gateway resolves it, over the store that manifest puts its
 * records in. Before that change such a company was refused and left unstamped.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { ClassifiedField } from "@crossengin/auth";
import { resolvedClassifiedFields, resolvedFields } from "@crossengin/kernel";
import type { Manifest } from "@crossengin/kernel/manifest";
import {
  columnKeyRefFor,
  createNodePgConnection,
  parsePgEnvConfig,
  type PgConnection,
} from "@crossengin/kernel-pg";
import {
  END_OF_SERVICE_REPAYMENT_CEILING,
  bookedReceivableFrom,
  decimalFieldIndexFromManifest,
  deriveReceivableOutstanding,
  drainList,
  endOfServiceRepaymentLockKey,
  entityAuditPayloads,
  isEntityAuditUnrecorded,
  ledgerUnits,
  payrollWired,
  renderLedgerUnits,
  systemRequestId,
  temporalFieldIndexFromManifest,
  withDatetimeWireType,
  withDecimalWireType,
  type EntityRecord,
  type EntityStore,
  type EntityWriteAuditor,
  type ReceivableBackfillRefusal,
  type SystemWriteOrigin,
  type TransactionalEntityStore,
} from "@crossengin/operate-runtime";
import {
  COLUMN_STORE_DEFAULT_SCHEMA,
  ColumnMappedEntityStore,
  PostgresEntityStore,
  columnPlansForManifest,
  tenantSchemaName,
  verifyColumnSchema,
} from "@crossengin/operate-runtime-pg";

import { AmbientTransactions } from "./ambient-transaction.js";
import { auditChainStore } from "./audit-chain.js";
import { formatAuditChain, loadAuditChainFile, resolveAuditChain } from "./audit-chain-env.js";
import { PostgresAuditEmitter } from "./audit-log-store.js";
import { CliUsageError } from "./cli.js";
import { buildEntityAuditRecorder } from "./entity-audit-recorder.js";
import { PostgresIndustryPackStore } from "./industry-pack-store.js";
import {
  IndustryPackUnservable,
  buildIndustryPackCatalog,
  type TenantServing,
} from "./industry-packs.js";
import {
  BUILTIN_PACK_NAMES,
  builtinPackAncestry,
  builtinPackSlug,
  loadBuiltinPack,
  loadManifestFromJson,
} from "./manifest-source.js";
import { PostgresTenantSource } from "./scheduler.js";
import { buildTenantManifestLineage } from "./tenant-manifest-lineage.js";
import { PostgresTenantManifestStore } from "./tenant-manifests.js";
import { buildTenantServingResolver } from "./tenant-serving.js";

/** The entity and field this pass stamps, the ones ADR-0645's reversal and repayments stamp. */
export const RECEIVABLE_ENTITY = "GratuitySettlement";
export const RECEIVABLE_STAMP_FIELD = "receivable_outstanding";

/** The entities the pass reads or writes, so a pg-columns check asks about nothing else. */
const RECEIVABLE_BACKFILL_ENTITIES = [
  "GratuitySettlement",
  "GratuityRepayment",
  "JournalEntry",
  "JournalLine",
] as const;

/** How many reversed settlements one tenant may hold before it is refused rather than half-read. */
export const TENANT_SETTLEMENT_CEILING = 100_000;

/** How many lines the receivable entry may carry before its read is refused rather than truncated. */
const RECEIVABLE_ENTRY_LINE_CEILING = 100;

/** Tenant statuses `--all-tenants` walks: a leaver can still repay a suspended or archived tenant. */
const RECEIVABLE_BACKFILL_TENANT_STATUSES = ["active", "suspended", "archived"] as const;

/** A key reference over a setting nothing sets: an encrypted column read through it raises. */
const RECEIVABLE_BACKFILL_NO_COLUMN_KEY_REF = columnKeyRefFor(
  "app.receivable_backfill_reads_no_encrypted_column",
);

const TENANT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GratuityReceivableBackfillOptions {
  readonly pack: string | null;
  readonly manifestPath: string | null;
  readonly store: "pg" | "pg-columns";
  readonly schema: string | null;
  readonly tenantId: string | null;
  readonly allTenants: boolean;
  readonly plan: boolean;
  readonly auditChainConfig: string | null;
  readonly format: "human" | "json";
  readonly help: boolean;
}

/**
 * Parses the argv after the `backfill-gratuity-receivables` token. `--store` and the scope have no
 * default: each decides which rows are read and written, and a wrong default does not fail — it reads
 * the wrong store's tables and reports nothing to stamp (ADR-0328's rule).
 */
export function parseGratuityReceivableBackfillArgs(
  argv: readonly string[],
): GratuityReceivableBackfillOptions {
  let pack: string | null = null;
  let manifestPath: string | null = null;
  let store: "pg" | "pg-columns" | null = null;
  let schema: string | null = null;
  let tenantId: string | null = null;
  let allTenants = false;
  let plan = false;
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
          `invalid --store: ${raw} (pg|pg-columns; the in-memory store holds no settlement)`,
        );
      }
      store = raw;
    } else if (flag === "--schema") schema = value();
    else if (flag === "--tenant") tenantId = value();
    else if (flag === "--all-tenants") allTenants = true;
    else if (flag === "--plan") plan = true;
    else if (flag === "--audit-chain-config") auditChainConfig = value();
    else if (flag === "--format") {
      const raw = value();
      if (raw !== "human" && raw !== "json")
        throw new CliUsageError(`invalid --format: ${raw} (human|json)`);
      format = raw;
    } else throw new CliUsageError(`backfill-gratuity-receivables: unknown argument '${arg}'`);
  }

  if (!help) {
    if ((pack === null) === (manifestPath === null)) {
      throw new CliUsageError(
        "exactly one of --pack or --manifest is required: the pack the serving API runs",
      );
    }
    if (store === null) {
      throw new CliUsageError(
        "backfill-gratuity-receivables requires --store pg|pg-columns: the store the API serves from",
      );
    }
    if ((tenantId === null) === !allTenants) {
      throw new CliUsageError(
        "backfill-gratuity-receivables requires exactly one of --tenant <uuid> or --all-tenants",
      );
    }
    if (tenantId !== null && !TENANT_UUID_RE.test(tenantId))
      throw new CliUsageError(`invalid --tenant: ${tenantId}`);
  }
  return {
    pack,
    manifestPath,
    store: store ?? "pg",
    schema,
    tenantId,
    allTenants,
    plan,
    auditChainConfig,
    format,
    help,
  };
}

/** Why the whole run did nothing. */
export const RECEIVABLE_BACKFILL_RUN_REFUSALS = [
  "not_stamped_here",
  "schema_not_provisioned",
  "encrypted_column_unsupported",
] as const;
export type ReceivableBackfillRunRefusal = (typeof RECEIVABLE_BACKFILL_RUN_REFUSALS)[number];

/** Why one tenant was skipped; the run goes on to the next. */
export const RECEIVABLE_BACKFILL_TENANT_REFUSALS = [
  "tenant_manifest_unreadable",
  "tenant_manifest_unresolvable",
  "tenant_industry_pack_unservable",
  "tenant_schema_not_provisioned",
  "tenant_encrypted_column_unsupported",
  "settlements_unreadable",
] as const;
export type ReceivableBackfillTenantRefusal = (typeof RECEIVABLE_BACKFILL_TENANT_REFUSALS)[number];

/** Why one settlement was not stamped: the derivation's reasons, and the pass's own. */
export type ReceivableSettlementRefusal =
  | ReceivableBackfillRefusal
  | "settlement_absent"
  | "settlement_unreadable"
  | "repayments_unreadable"
  | "audit_unrecorded";

/**
 * What to do about each refused settlement. A total map, so a new refusal is a compile error until it
 * says what an operator should do.
 */
export const RECEIVABLE_SETTLEMENT_REFUSAL_REMEDY: Readonly<
  Record<ReceivableSettlementRefusal, string>
> = {
  not_receivable:
    "the settlement changed since it was listed and is no longer owed back; nothing to do",
  award_unreadable:
    "the settlement's award does not read (the detail names the refusal); check its amount, currency and calculation facts by hand",
  repayment_unreadable:
    "a posted repayment carries no readable positive amount; correct that repayment's row, then re-run",
  repayment_currency_mismatch:
    "a posted repayment is in another currency than the award and carries no settlement_amount saying what it repaid in the award's currency; check it by hand",
  repaid_exceeds_award:
    "posted repayments add up to more than the award; reverse the repayment posted in error, then re-run",
  receivable_entry_unreadable:
    "the entry that recorded the award as owed back does not debit the award to one account; check it by hand",
  stamp_disagrees:
    "the settlement already carries a different figure than its award less its posted repayments; check the settlement and its repayments by hand (the running server maintains this stamp)",
  settlement_absent: "the settlement was removed after it was listed; nothing to do",
  settlement_unreadable:
    "the settlement could not be read, locked or written (the detail names the error class and SQLSTATE); correct the cause, then re-run",
  repayments_unreadable:
    "the settlement's repayments or its receivable entry could not be read in full; check them by hand",
  audit_unrecorded:
    "the audit row could not be written, so the stamp was rolled back; fix the audit table and re-run",
};

/** What to do about each refused tenant. */
export const RECEIVABLE_BACKFILL_TENANT_REFUSAL_REMEDY: Readonly<
  Record<ReceivableBackfillTenantRefusal, string>
> = {
  tenant_manifest_unreadable:
    "the tenant's activated-manifest or industry-pack row could not be read; check the role's grants, then re-run",
  tenant_manifest_unresolvable:
    "the tenant's activated design does not resolve against its parent, so the API refuses to serve it too; correct or replace the design, then re-run",
  tenant_industry_pack_unservable:
    "the tenant holds an industry pack this deployment's manifest does not sell; re-run with the --pack or --manifest the API serves, or reassign the pack",
  tenant_schema_not_provisioned:
    "on --store pg-columns the tenant's own schema lacks what its served manifest needs; the API provisions it when the company is first served, so serve the company once, then re-run",
  tenant_encrypted_column_unsupported:
    "the tenant's served manifest encrypts a column of the four entities this pass reads, and this pass holds no column key; its settlements stay unstamped until a repayment posts",
  settlements_unreadable:
    "the tenant's settlements could not be listed in full (the detail names the cause); check the role's privileges, then re-run",
};

export type SettlementBackfillOutcome =
  | {
      readonly kind: "stamped";
      readonly settlementId: string;
      readonly outstanding: string;
      readonly award: string;
      readonly repaid: string;
      readonly postedRepayments: number;
      /** False under `--plan`: what would be written, nothing written. */
      readonly written: boolean;
    }
  | {
      readonly kind: "already_stamped";
      readonly settlementId: string;
      readonly outstanding: string;
    }
  | { readonly kind: "not_receivable"; readonly settlementId: string }
  | {
      readonly kind: "refused";
      readonly settlementId: string;
      readonly reason: ReceivableSettlementRefusal;
      readonly detail: string;
    };

export interface ReceivableTenantReport {
  readonly tenantId: string;
  readonly refusal: {
    readonly reason: ReceivableBackfillTenantRefusal;
    readonly detail: string;
  } | null;
  /**
   * Where this tenant's settlements were read (ADR-0661): the deployment's store, or the store its
   * own served manifest — its industry pack or its activated design — puts its records in. Absent on
   * a tenant refused before that was decided.
   */
  readonly servedFrom?: ReceivableTenantScopeKind;
  /**
   * Set when the tenant's served manifest keeps no `receivable_outstanding` (it wires no payroll, or
   * its settlement declares no such field): nothing to stamp, which is not a refusal.
   */
  readonly notStamped?: true;
  readonly settlements: readonly SettlementBackfillOutcome[];
}

/** Where a tenant's settlements live, as its served manifest puts them (ADR-0661). */
export type ReceivableTenantScopeKind = "deployment" | "served_manifest";

/**
 * Where one tenant's settlements are read, decided from what the API would serve it (ADR-0661,
 * closing ADR-0655's open question): nothing of its own → the deployment's store; an industry pack
 * or an activated design → that manifest, over the shared document table on `--store pg` (where a
 * company's records stay whatever it is served) or its own `t_<hex>` schema on `--store pg-columns`
 * (where serving it moved them, ADR-0314 and ADR-0523). Pure, so the rule is checked without a
 * database; a design that does not resolve is refused, as the gateway refuses it.
 */
export type ReceivableTenantScope =
  | { readonly kind: "deployment" }
  | {
      readonly kind: "served_manifest";
      readonly manifest: Manifest;
      /** The schema its records live in on `--store pg-columns`; null on `--store pg`. */
      readonly columnSchema: string | null;
    }
  | { readonly kind: "not_stamped" }
  | {
      readonly kind: "refused";
      readonly reason: ReceivableBackfillTenantRefusal;
      readonly detail: string;
    };

export function receivableTenantScope(input: {
  readonly tenantId: string;
  readonly store: "pg" | "pg-columns";
  readonly serving: TenantServing;
  readonly manifest: Manifest | null;
}): ReceivableTenantScope {
  if (input.serving.stored === null) return { kind: "deployment" };
  if (input.manifest === null) {
    return {
      kind: "refused",
      reason: "tenant_manifest_unresolvable",
      detail: "this tenant's activated design does not resolve against its parent",
    };
  }
  if (!receivableStampedFor(input.manifest)) return { kind: "not_stamped" };
  return {
    kind: "served_manifest",
    manifest: input.manifest,
    columnSchema: input.store === "pg-columns" ? tenantSchemaName(input.tenantId) : null,
  };
}

export interface GratuityReceivableBackfillReport {
  readonly runId: string;
  readonly plan: boolean;
  readonly store: "pg" | "pg-columns";
  /** Whether the audit rows are anchored into the chain; meaningless under `--plan`. */
  readonly anchored: boolean;
  readonly refusal: {
    readonly reason: ReceivableBackfillRunRefusal;
    readonly detail: string;
  } | null;
  readonly tenants: readonly ReceivableTenantReport[];
  /** True only when nothing was refused at any level: a refused settlement must not exit 0. */
  readonly ok: boolean;
}

/**
 * Whether this manifest's running server stamps a settlement's outstanding receivable: payroll is
 * wired and `GratuitySettlement` declares the field.
 */
export function receivableStampedFor(manifest: Manifest): boolean {
  if (!payrollWired(manifest)) return false;
  const entity = (manifest.entities ?? []).find((e) => e.name === RECEIVABLE_ENTITY);
  return (
    entity !== undefined &&
    resolvedFields(entity, manifest.traits ?? []).some((f) => f.name === RECEIVABLE_STAMP_FIELD)
  );
}

export interface TenantReceivableBackfillInput {
  readonly store: TransactionalEntityStore;
  readonly tenantId: string;
  readonly plan: boolean;
  readonly auditor: EntityWriteAuditor;
  readonly origin: Extract<SystemWriteOrigin, { kind: "maintenance" }>;
  /** The settlement's classified fields, so a classified stamp is redacted in the audit row. */
  readonly classified: readonly ClassifiedField[];
  readonly now: () => Date;
  readonly newRequestId: () => string;
}

/** A name and a SQLSTATE and never a message: a driver message can quote a value from the row. */
function describeError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? `${err.name} ${code}` : err.name;
  }
  return "unknown error";
}

async function readAll(
  store: EntityStore,
  tenantId: string,
  entity: string,
  field: string,
  value: string,
  ceiling: number,
): Promise<EntityRecord[] | null> {
  const out: EntityRecord[] = [];
  const outcome = await drainList(
    store,
    tenantId,
    entity,
    { sort: [], filters: [{ field, op: "eq", value }] },
    { ceiling },
    (rows) => {
      for (const r of rows) if (String(r[field] ?? "") === value) out.push(r);
    },
  );
  return outcome.complete ? out : null;
}

/**
 * One tenant's pass: every reversed settlement, each in its own transaction under its repayment
 * lock and its row lock, so a refused settlement costs only itself and a stamp commits with its audit
 * row or not at all.
 */
export async function backfillTenantReceivables(
  input: TenantReceivableBackfillInput,
): Promise<ReceivableTenantReport> {
  const ids: string[] = [];
  try {
    const listed = await drainList(
      input.store,
      input.tenantId,
      RECEIVABLE_ENTITY,
      { sort: [], filters: [{ field: "status", op: "eq", value: "reversed" }] },
      { ceiling: TENANT_SETTLEMENT_CEILING },
      (rows) => {
        for (const r of rows) if (r["status"] === "reversed") ids.push(String(r["id"]));
      },
    );
    if (!listed.complete) {
      return {
        tenantId: input.tenantId,
        refusal: {
          reason: "settlements_unreadable",
          detail: `more than ${TENANT_SETTLEMENT_CEILING.toString()} reversed settlements; nothing was stamped rather than a prefix`,
        },
        settlements: [],
      };
    }
  } catch (err) {
    return {
      tenantId: input.tenantId,
      refusal: { reason: "settlements_unreadable", detail: describeError(err) },
      settlements: [],
    };
  }
  const settlements: SettlementBackfillOutcome[] = [];
  for (const id of ids) settlements.push(await backfillOneSettlement(input, id));
  return { tenantId: input.tenantId, refusal: null, settlements };
}

async function backfillOneSettlement(
  input: TenantReceivableBackfillInput,
  settlementId: string,
): Promise<SettlementBackfillOutcome> {
  const refuse = (
    reason: ReceivableSettlementRefusal,
    detail: string,
  ): SettlementBackfillOutcome => ({ kind: "refused", settlementId, reason, detail });
  try {
    return await input.store.withTransaction(input.tenantId, async (tx) => {
      if (!input.plan) {
        // The lock a repayment's post and reversal take, so a repayment posted while the pass runs
        // restamps after this stamp, never before it under a figure this pass then overwrites.
        if (tx.lockKey === undefined) {
          return refuse(
            "settlement_unreadable",
            "this store cannot take the settlement's repayment lock",
          );
        }
        await tx.lockKey(input.tenantId, endOfServiceRepaymentLockKey(settlementId));
      }
      const settlement = input.plan
        ? await tx.get(input.tenantId, RECEIVABLE_ENTITY, settlementId)
        : await tx.getLocked(input.tenantId, RECEIVABLE_ENTITY, settlementId, "exclusive");
      if (settlement === null) return refuse("settlement_absent", "no such settlement");
      if (settlement["status"] !== "reversed" || settlement["reversal_recovery"] !== "receivable") {
        return { kind: "not_receivable", settlementId };
      }
      const repayments = await readAll(
        tx,
        input.tenantId,
        "GratuityRepayment",
        "settlement_id",
        settlementId,
        END_OF_SERVICE_REPAYMENT_CEILING,
      );
      if (repayments === null) {
        return refuse(
          "repayments_unreadable",
          `more than ${END_OF_SERVICE_REPAYMENT_CEILING.toString()} repayments`,
        );
      }
      const derived = deriveReceivableOutstanding(settlement, repayments);
      if (derived.kind === "refused") return refuse(derived.reason, derived.detail);
      const entryId = String(settlement["payment_reversal_entry_id"] ?? "");
      const lines = await readAll(
        tx,
        input.tenantId,
        "JournalLine",
        "journal_entry_id",
        entryId,
        RECEIVABLE_ENTRY_LINE_CEILING,
      );
      if (lines === null) {
        return refuse(
          "repayments_unreadable",
          `the receivable entry carries more than ${RECEIVABLE_ENTRY_LINE_CEILING.toString()} lines`,
        );
      }
      const booked = bookedReceivableFrom(settlement, lines);
      if ("refused" in booked) return refuse("receivable_entry_unreadable", booked.refused);
      if (booked.units !== derived.award) {
        return refuse(
          "receivable_entry_unreadable",
          `the receivable entry records ${renderLedgerUnits(booked.units)} owed back and the award reads ${renderLedgerUnits(derived.award)}`,
        );
      }
      const outstanding = renderLedgerUnits(derived.outstanding);
      const stored = settlement[RECEIVABLE_STAMP_FIELD];
      if (stored !== undefined && stored !== null) {
        // An unreadable stored figure disagrees rather than reading as absent: absent would let this
        // pass overwrite a figure it cannot read.
        return ledgerUnits(stored) === derived.outstanding
          ? { kind: "already_stamped", settlementId, outstanding }
          : refuse(
              "stamp_disagrees",
              `the settlement carries ${ledgerUnits(stored) === null ? "an unreadable figure" : renderLedgerUnits(ledgerUnits(stored)!)} and its award less its posted repayments is ${outstanding}`,
            );
      }
      if (!input.plan) {
        const written = await tx.update(input.tenantId, RECEIVABLE_ENTITY, settlementId, {
          [RECEIVABLE_STAMP_FIELD]: outstanding,
          updated_at: input.now().toISOString(),
        });
        if (written === null)
          return refuse("settlement_absent", "the settlement vanished under its own lock");
        const payloads = entityAuditPayloads(
          { [RECEIVABLE_STAMP_FIELD]: null },
          { [RECEIVABLE_STAMP_FIELD]: outstanding },
          input.classified,
        );
        // Thrown out of the transaction on failure, so the stamp rolls back with the row it lacks.
        await input.auditor.record({
          requestId: input.newRequestId(),
          operationId: "gratuitySettlement.receivable_outstanding_backfill",
          action: "update",
          entity: RECEIVABLE_ENTITY,
          tenantId: input.tenantId,
          recordId: settlementId,
          actorUserId: null,
          detail: `award less ${derived.postedRepayments.toString()} posted repayment(s); receivable entry ${entryId}`,
          origin: input.origin,
          before: payloads.before,
          after: payloads.after,
          diff: payloads.diff,
          inTransaction: true,
        });
      }
      return {
        kind: "stamped",
        settlementId,
        outstanding,
        award: renderLedgerUnits(derived.award),
        repaid: renderLedgerUnits(derived.repaid),
        postedRepayments: derived.postedRepayments,
        written: !input.plan,
      };
    });
  } catch (err) {
    if (isEntityAuditUnrecorded(err)) return refuse("audit_unrecorded", err.message);
    return refuse("settlement_unreadable", describeError(err));
  }
}

/** Whether anything at any level was refused, which is what a non-zero exit means. */
export function receivableBackfillRefusedAnything(
  report: Pick<GratuityReceivableBackfillReport, "refusal" | "tenants">,
): boolean {
  return (
    report.refusal !== null ||
    report.tenants.some(
      (t) => t.refusal !== null || t.settlements.some((s) => s.kind === "refused"),
    )
  );
}

/** The column store this pass reads through, or the reason it cannot build one. */
function receivableColumnStore(
  conn: PgConnection,
  manifest: Manifest,
  schema: string | null,
):
  | { readonly kind: "store"; readonly store: ColumnMappedEntityStore }
  | { readonly kind: "refused"; readonly detail: string } {
  const plans = columnPlansForManifest(manifest, { schema: schema ?? COLUMN_STORE_DEFAULT_SCHEMA });
  const encrypted = [...plans]
    .filter(([entity]) => (RECEIVABLE_BACKFILL_ENTITIES as readonly string[]).includes(entity))
    .flatMap(([entity, plan]) =>
      plan.columns.filter((c) => c.encryptAtRest).map((c) => `${entity}.${c.field}`),
    );
  if (encrypted.length > 0) {
    return {
      kind: "refused",
      detail: `${encrypted.join(", ")} is encrypted at rest, and this pass holds no column key`,
    };
  }
  return {
    kind: "store",
    store: new ColumnMappedEntityStore(conn, manifest, {
      ...(schema !== null ? { schema } : {}),
      encryptionKeyRef: RECEIVABLE_BACKFILL_NO_COLUMN_KEY_REF,
    }),
  };
}

export interface GratuityReceivableBackfillDeps {
  readonly connect?: () => PgConnection;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * The runner: builds the store the API serves from, as the role the API serves as, and stamps each
 * tenant's reversed settlements through {@link backfillTenantReceivables}. It writes only
 * `receivable_outstanding` and `updated_at` plus the audit row (and that row's chain entry when
 * anchored), per settlement, in one transaction each, and applies no DDL.
 */
export async function runGratuityReceivableBackfill(
  options: GratuityReceivableBackfillOptions,
  deps: GratuityReceivableBackfillDeps = {},
): Promise<GratuityReceivableBackfillReport> {
  const manifest: Manifest =
    options.manifestPath !== null
      ? loadManifestFromJson(await readFile(options.manifestPath, "utf8"))
      : await loadBuiltinPack(options.pack ?? "");
  const runId = randomUUID();
  const refused = (
    reason: ReceivableBackfillRunRefusal,
    detail: string,
    anchored: boolean,
  ): GratuityReceivableBackfillReport => ({
    runId,
    plan: options.plan,
    store: options.store,
    anchored,
    refusal: { reason, detail },
    tenants: [],
    ok: false,
  });
  if (!receivableStampedFor(manifest)) {
    return refused(
      "not_stamped_here",
      "this manifest does not wire payroll, or its GratuitySettlement declares no receivable_outstanding, so the serving API would neither read nor keep the figure",
      false,
    );
  }
  const auditChain = resolveAuditChain({
    env: deps.env ?? process.env,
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
    // The store a manifest's records are read through: the document table on `--store pg`, or the
    // typed tables of `schema` on `--store pg-columns`, checked to be what the manifest needs.
    const storeFor = async (
      served: Manifest,
      schema: string | null,
    ): Promise<
      | { readonly kind: "store"; readonly store: TransactionalEntityStore }
      | {
          readonly kind: "refused";
          readonly reason: "encrypted" | "not_provisioned";
          readonly detail: string;
        }
    > => {
      let base: TransactionalEntityStore;
      if (options.store === "pg-columns") {
        const built = receivableColumnStore(conn, served, schema);
        if (built.kind === "refused")
          return { kind: "refused", reason: "encrypted", detail: built.detail };
        const plans = columnPlansForManifest(served, {
          schema: schema ?? COLUMN_STORE_DEFAULT_SCHEMA,
        });
        const wanted = new Map(
          [...plans].filter(([entity]) =>
            (RECEIVABLE_BACKFILL_ENTITIES as readonly string[]).includes(entity),
          ),
        );
        // The search wrapper and pgcrypto serve requests this pass never issues.
        const shortfalls = (await verifyColumnSchema(conn, wanted, [])).filter(
          (s) => s.kind !== "search_function_absent" && s.kind !== "extension_absent",
        );
        if (shortfalls.length > 0) {
          const shown = shortfalls.slice(0, 8).map((s) => `${s.kind} ${s.object}`);
          return {
            kind: "refused",
            reason: "not_provisioned",
            detail: `${shortfalls.length.toString()} shortfall(s): ${shown.join("; ")}`,
          };
        }
        base = built.store;
      } else {
        base = new PostgresEntityStore(conn, { ...schemaOpt, manifest: served });
      }
      return {
        kind: "store",
        store: withDatetimeWireType(
          withDecimalWireType(base, decimalFieldIndexFromManifest(served)),
          temporalFieldIndexFromManifest(served),
        ),
      };
    };
    const deploymentStore = await storeFor(manifest, options.schema);
    if (deploymentStore.kind === "refused") {
      return deploymentStore.reason === "encrypted"
        ? refused("encrypted_column_unsupported", deploymentStore.detail, anchored)
        : refused(
            "schema_not_provisioned",
            `${deploymentStore.detail} — run 'operate-server column-schema' as the schema's owner, then run this as the serving role`,
            anchored,
          );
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
          `[backfill-gratuity-receivables] audit row for GratuitySettlement ${event.recordId ?? "?"} (tenant ${event.tenantId}) could not be written: ${reason} — the stamp was rolled back`,
        ),
    });
    const classifiedOf = (served: Manifest): ClassifiedField[] => {
      const entity = (served.entities ?? []).find((e) => e.name === RECEIVABLE_ENTITY);
      return entity === undefined
        ? []
        : resolvedClassifiedFields(entity, served.traits ?? []).map((f) => ({
            name: f.field,
            classification: f.classification,
          }));
    };
    const tenantIds =
      options.tenantId !== null
        ? [options.tenantId]
        : await new PostgresTenantSource(conn, {
            ...schemaOpt,
            statuses: RECEIVABLE_BACKFILL_TENANT_STATUSES,
          }).activeTenantIds();
    // What each company is served (ADR-0661): the resolver the API's gateway reads, built from the
    // same catalog (the built-in packs whose ancestry contains this deployment's) and the stored
    // assignments and designs. A deployment manifest that is no built-in pack sells none.
    const catalog = await buildIndustryPackCatalog({
      deploymentManifest: manifest,
      aliases: BUILTIN_PACK_NAMES,
      slugOf: builtinPackSlug,
      ancestryOf: builtinPackAncestry,
      load: loadBuiltinPack,
    });
    const serving = buildTenantServingResolver({
      deploymentManifest: manifest,
      deploymentLineage: buildTenantManifestLineage({ slug: manifest.meta.slug, manifest }),
      catalog,
      assignments: new PostgresIndustryPackStore(conn, schemaOpt),
      designs: new PostgresTenantManifestStore(conn, schemaOpt),
      // Read only by a designer's parent, which this pass never asks for.
      runnableJobsOf: () => [],
    });
    const origin = {
      kind: "maintenance",
      operation: "gratuity_receivable_backfill",
      runId,
    } as const;
    let n = 0;
    const tenants: ReceivableTenantReport[] = [];
    for (const tenantId of tenantIds) {
      const tenantRefused = (
        reason: ReceivableBackfillTenantRefusal,
        detail: string,
        servedFrom?: ReceivableTenantScopeKind,
      ): void => {
        tenants.push({
          tenantId,
          refusal: { reason, detail },
          ...(servedFrom !== undefined ? { servedFrom } : {}),
          settlements: [],
        });
      };
      let scope: ReceivableTenantScope;
      try {
        const served = await serving.servedManifestFor(tenantId);
        scope = receivableTenantScope({
          tenantId,
          store: options.store,
          serving: served.serving,
          manifest: served.manifest,
        });
      } catch (err) {
        if (err instanceof IndustryPackUnservable) {
          tenantRefused(
            "tenant_industry_pack_unservable",
            `this tenant holds the ${err.pack} pack, which this deployment's manifest does not sell`,
          );
        } else {
          tenantRefused("tenant_manifest_unreadable", describeError(err));
        }
        continue;
      }
      if (scope.kind === "refused") {
        tenantRefused(scope.reason, scope.detail, "served_manifest");
        continue;
      }
      if (scope.kind === "not_stamped") {
        tenants.push({
          tenantId,
          refusal: null,
          servedFrom: "served_manifest",
          notStamped: true,
          settlements: [],
        });
        continue;
      }
      let store: TransactionalEntityStore = deploymentStore.store;
      let classified = classifiedOf(manifest);
      if (scope.kind === "served_manifest") {
        let built: Awaited<ReturnType<typeof storeFor>>;
        try {
          built = await storeFor(scope.manifest, scope.columnSchema ?? options.schema);
        } catch (err) {
          tenantRefused("settlements_unreadable", describeError(err), "served_manifest");
          continue;
        }
        if (built.kind === "refused") {
          tenantRefused(
            built.reason === "encrypted"
              ? "tenant_encrypted_column_unsupported"
              : "tenant_schema_not_provisioned",
            built.detail,
            "served_manifest",
          );
          continue;
        }
        store = built.store;
        classified = classifiedOf(scope.manifest);
      }
      const report = await backfillTenantReceivables({
        store,
        tenantId,
        plan: options.plan,
        auditor,
        origin,
        classified,
        now: () => new Date(),
        newRequestId: () => {
          n += 1;
          return systemRequestId(origin, n);
        },
      });
      tenants.push({ ...report, servedFrom: scope.kind });
    }
    const report: GratuityReceivableBackfillReport = {
      runId,
      plan: options.plan,
      store: options.store,
      anchored,
      refusal: null,
      tenants,
      ok: true,
    };
    return { ...report, ok: !receivableBackfillRefusedAnything(report) };
  } finally {
    await pooled.close();
  }
}

function settlementLine(outcome: SettlementBackfillOutcome, plan: boolean): string {
  const who = `settlement ${outcome.settlementId}`;
  switch (outcome.kind) {
    case "stamped":
      return (
        `${who}: ${plan ? "would stamp" : "stamped"} ${outcome.outstanding} still owed` +
        ` (award ${outcome.award} less ${outcome.repaid} in ${outcome.postedRepayments.toString()} posted repayment(s))`
      );
    case "already_stamped":
      return `${who}: already carries ${outcome.outstanding}`;
    case "not_receivable":
      return `${who}: reversed as repaid, so nothing is owed back`;
    case "refused":
      return `${who}: REFUSED ${outcome.reason} — ${outcome.detail}; ${RECEIVABLE_SETTLEMENT_REFUSAL_REMEDY[outcome.reason]}`;
  }
}

/** The human report. Prints ids, amounts and this module's own sentences; no row contents. */
export function formatGratuityReceivableBackfill(report: GratuityReceivableBackfillReport): string {
  const out: string[] = [];
  out.push(
    `[backfill-gratuity-receivables] run ${report.runId} (${report.plan ? "plan: nothing written" : "applied"}), store ${report.store}` +
      (report.plan
        ? ""
        : report.anchored
          ? ", audit rows anchored into the chain"
          : ", audit rows UNANCHORED (no AUDIT_CHAIN_SIGNING_KEY or --audit-chain-config)"),
  );
  if (report.refusal !== null) {
    out.push(`REFUSED ${report.refusal.reason}: ${report.refusal.detail}`);
    return out.join("\n");
  }
  if (report.tenants.length === 0) out.push("no tenant to examine");
  for (const tenant of report.tenants) {
    if (tenant.refusal !== null) {
      out.push(
        `tenant ${tenant.tenantId}: REFUSED ${tenant.refusal.reason} — ${tenant.refusal.detail};` +
          ` ${RECEIVABLE_BACKFILL_TENANT_REFUSAL_REMEDY[tenant.refusal.reason]}`,
      );
      continue;
    }
    if (tenant.notStamped === true) {
      out.push(
        `tenant ${tenant.tenantId}: nothing to stamp — its served manifest keeps no receivable_outstanding`,
      );
      continue;
    }
    const count = (kind: SettlementBackfillOutcome["kind"]): number =>
      tenant.settlements.filter((s) => s.kind === kind).length;
    const where =
      tenant.servedFrom === "served_manifest"
        ? " (read through the manifest this company is served: its industry pack or its design)"
        : "";
    out.push(
      `tenant ${tenant.tenantId}${where}: ${tenant.settlements.length.toString()} reversed settlement(s) examined — ` +
        `${count("stamped").toString()} ${report.plan ? "would be stamped" : "stamped"}, ` +
        `${count("already_stamped").toString()} already stamped, ` +
        `${count("not_receivable").toString()} not owed back, ` +
        `${count("refused").toString()} refused`,
    );
    for (const s of tenant.settlements) {
      if (s.kind === "not_receivable") continue;
      out.push(`  ${settlementLine(s, report.plan)}`);
    }
  }
  out.push(
    report.ok
      ? "verdict: OK"
      : "verdict: REFUSED — see the lines above; nothing refused was written",
  );
  return out.join("\n");
}

export const gratuityReceivableBackfillHelpText = `operate-server backfill-gratuity-receivables — fill in what leavers still owe on settlements reversed to the receivable before ADR-0645

Usage:
  operate-server backfill-gratuity-receivables --pack <name> --store pg|pg-columns --tenant <uuid> [--plan] [options]
  operate-server backfill-gratuity-receivables --pack <name> --store pg|pg-columns --all-tenants [--plan] [options]

Why: a paid end-of-service settlement reversed with reversal_recovery receivable is owed back by the
leaver. Since ADR-0645 the reversal stamps GratuitySettlement.receivable_outstanding with the award and
each repayment restamps it; a settlement reversed before that carries no figure until its first
repayment posts. This pass stamps the figure the server would have: the award, as the reversal reads
it, less every posted repayment of it. It is checked against the entry that recorded the award as owed
back, which must debit exactly the award to one account.

Nothing is guessed: a settlement whose award, posted repayments or receivable entry do not read, whose
repayments are in another currency with no settlement_amount, or add up to more than the award, is
refused by name and left alone. A settlement already carrying the same figure is left alone, so re-running is safe; one
carrying a different figure is refused, never overwritten.

Each settlement is stamped in its own transaction, under the lock its repayments' postings take, with
one meta.audit_log row in the same transaction (maintenance:gratuity_receivable_backfill run:<id>); if
the row cannot be written the stamp rolls back.

Required:
  --pack <name>            Built-in vertical pack the API serves: ${BUILTIN_PACK_NAMES.join(", ")}
  --manifest <file>        ...or a resolved manifest JSON document (exactly one of the two)
  --store pg|pg-columns    The store the API serves from (no default)
  --tenant <uuid>          One tenant, or
  --all-tenants            every tenant in meta.tenants that is active, suspended or archived

Options:
  --plan                   Report what would be stamped and write nothing
  --schema <name>          The --schema the API runs with
  --audit-chain-config <file>  The API's chain file, if it uses one; otherwise AUDIT_CHAIN_SIGNING_KEY
                           anchors the audit rows. With neither they are written unanchored and the
                           report says so
  --format human|json      Output format (default human)

Run it as the role the API serves as (crossengin_app). A company holding an industry pack or serving
its own activated design is read through the manifest it is served, as the API resolves it: over the
shared document table on --store pg, and over its own t_<hex> schema on --store pg-columns. A company
whose design does not resolve, or whose pack this deployment does not sell, is refused by name; one
whose served manifest keeps no receivable_outstanding is reported and left alone. Exit 0 when nothing
was refused, 1 otherwise, 2 on a usage error.
`;

export interface GratuityReceivableBackfillCommandDeps {
  readonly run: (
    options: GratuityReceivableBackfillOptions,
  ) => Promise<GratuityReceivableBackfillReport>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** The subcommand from argv to exit code, with the runner injected so the mapping is testable. */
export async function gratuityReceivableBackfillCommand(
  argv: readonly string[],
  deps: GratuityReceivableBackfillCommandDeps,
): Promise<number> {
  let options: GratuityReceivableBackfillOptions;
  try {
    options = parseGratuityReceivableBackfillArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      deps.stderr(`error: ${err.message}\n\n${gratuityReceivableBackfillHelpText}`);
      return 2;
    }
    throw err;
  }
  if (options.help) {
    deps.stdout(gratuityReceivableBackfillHelpText);
    return 0;
  }
  const report = await deps.run(options);
  deps.stdout(
    options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${formatGratuityReceivableBackfill(report)}\n`,
  );
  return report.ok ? 0 : 1;
}
