/**
 * `operate-server card-reference-survey` (ADR-0649): finds the card payments recorded on a refunded
 * card payment's reference before ADR-0639 refused that write, so finance can decide what each one is.
 *
 * ADR-0639 made a live payment carrying the reference of a refunded card payment — same direction,
 * either of the two recorded as a card payment — a `409 payment_reference_refunded`. Payments written
 * before that rule landed are not touched by it: they are still in the books, the payment-gateway sync
 * leaves a re-recorded one out of the charge it reads (ADR-0639), and nothing else says they are there.
 * Each is one of two things a program cannot tell apart — the customer really paid again under the old
 * charge id (rare: a new charge has a new id), or the money was recorded twice — so this pass only
 * reports them. It writes nothing, opens no write transaction, and takes no lock.
 *
 * The same rule as the guard, read the other way: every refunded payment with a non-empty reference is
 * listed, and every other payment carrying that reference in the same direction, in a live state
 * (draft, pending or completed), where either of the pair is a card payment, is a finding.
 */
import { readFile } from "node:fs/promises";

import {
  columnKeyRefFor,
  createNodePgConnection,
  parsePgEnvConfig,
  type PgConnection,
} from "@crossengin/kernel-pg";
import type { Manifest } from "@crossengin/kernel/manifest";
import {
  PAYMENT_REFERENCE_LIVE_STATES,
  type EntityRecord,
  type EntityStore,
} from "@crossengin/operate-runtime";
import {
  COLUMN_STORE_DEFAULT_SCHEMA,
  ColumnMappedEntityStore,
  PostgresEntityStore,
  columnPlansForManifest,
  verifyColumnSchema,
} from "@crossengin/operate-runtime-pg";

import { CliUsageError } from "./cli.js";
import { PostgresIndustryPackStore } from "./industry-pack-store.js";
import { BUILTIN_PACK_NAMES, loadBuiltinPack, loadManifestFromJson } from "./manifest-source.js";
import { PostgresTenantSource } from "./scheduler.js";
import { PostgresTenantManifestStore } from "./tenant-manifests.js";

const TENANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A tenant still holding books: a deleted one's records are gone or retained elsewhere. */
const SURVEY_TENANT_STATUSES = ["active", "suspended", "archived"] as const;
/** The raising key reference over a setting nothing sets: the pass reads no encrypted column. */
const SURVEY_NO_COLUMN_KEY_REF = columnKeyRefFor(
  "app.card_reference_survey_reads_no_encrypted_column",
);
const PAGE = 500;
/** Refunded payments read per tenant before the survey says it stopped short. */
export const CARD_REFERENCE_SURVEY_CEILING = 50_000;
/** Payments read per reference; more than this many sharing one reference is reported as such. */
const PER_REFERENCE = 50;

export interface CardReferenceSurveyOptions {
  readonly pack: string | null;
  readonly manifestPath: string | null;
  readonly store: "pg" | "pg-columns";
  readonly schema: string | null;
  readonly tenantId: string | null;
  readonly allTenants: boolean;
  readonly format: "human" | "json";
  readonly help: boolean;
}

export interface CardReferenceFinding {
  /** The payment recorded on a refunded payment's reference — the one finance looks at. */
  readonly paymentId: string;
  readonly state: string;
  readonly method: string | null;
  readonly amount: string | null;
  readonly currency: string | null;
  readonly createdAt: string | null;
  readonly reference: string;
  readonly direction: string | null;
  /** The refunded payment whose reference it carries. */
  readonly refundedPaymentId: string;
  readonly refundedMethod: string | null;
}

export type CardReferenceSurveyTenantRefusal =
  | "tenant_manifest_unsupported"
  | "tenant_industry_pack_unsupported"
  | "tenant_unreadable";

export interface CardReferenceSurveyTenantReport {
  readonly tenantId: string;
  readonly refusal: {
    readonly reason: CardReferenceSurveyTenantRefusal;
    readonly detail: string;
  } | null;
  readonly refundedPaymentsRead: number;
  /** False when the ceiling stopped the read: a clean answer then covers only what was read. */
  readonly complete: boolean;
  /** References carried by more payments than one read takes: named, not judged. */
  readonly referencesTooBusy: readonly string[];
  readonly findings: readonly CardReferenceFinding[];
}

export type CardReferenceSurveyRunRefusal =
  | "payment_not_declared"
  | "schema_not_provisioned"
  | "encrypted_column_unsupported";

export interface CardReferenceSurveyReport {
  readonly store: "pg" | "pg-columns";
  readonly refusal: {
    readonly reason: CardReferenceSurveyRunRefusal;
    readonly detail: string;
  } | null;
  readonly tenants: readonly CardReferenceSurveyTenantReport[];
  /** True only when every tenant was read in full and nothing was found. */
  readonly ok: boolean;
}

function text(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

/**
 * The pure half: among `payments` (every payment carrying `refunded`'s reference), those a person must
 * look at. Keyed on the trimmed reference, as the guard is.
 */
export function refundedReferenceReuses(
  refunded: EntityRecord,
  payments: readonly EntityRecord[],
): CardReferenceFinding[] {
  const reference = text(refunded["reference"]);
  const refundedId = text(refunded["id"]);
  if (reference === null || refundedId === null || text(refunded["state"]) !== "refunded")
    return [];
  const direction = text(refunded["direction"]);
  const refundedIsCard = text(refunded["method"]) === "card";
  const out: CardReferenceFinding[] = [];
  for (const p of payments) {
    const id = text(p["id"]);
    if (id === null || id === refundedId) continue;
    if (text(p["reference"]) !== reference) continue;
    if (text(p["direction"]) !== direction) continue;
    const state = text(p["state"]) ?? "draft";
    if (!PAYMENT_REFERENCE_LIVE_STATES.includes(state)) continue;
    const method = text(p["method"]);
    if (!refundedIsCard && method !== "card") continue;
    out.push({
      paymentId: id,
      state,
      method,
      amount: text(p["amount"]),
      currency: text(p["currency"]),
      createdAt: text(p["created_at"]),
      reference,
      direction,
      refundedPaymentId: refundedId,
      refundedMethod: text(refunded["method"]),
    });
  }
  return out;
}

/** One tenant, read through `store` alone; no write is issued. */
export async function surveyTenantCardReferences(
  store: Pick<EntityStore, "listPage">,
  tenantId: string,
  ceiling: number = CARD_REFERENCE_SURVEY_CEILING,
): Promise<Omit<CardReferenceSurveyTenantReport, "refusal">> {
  const refunded: EntityRecord[] = [];
  let cursor: string | null = null;
  let complete = true;
  for (;;) {
    const page = await store.listPage(tenantId, "Payment", {
      limit: PAGE,
      cursor,
      sort: [],
      filters: [{ field: "state", value: "refunded" }],
    });
    for (const r of page.records) refunded.push(r);
    if (page.nextCursor === null) break;
    if (refunded.length >= ceiling) {
      complete = false;
      break;
    }
    cursor = page.nextCursor;
  }
  const findings: CardReferenceFinding[] = [];
  const tooBusy: string[] = [];
  const asked = new Set<string>();
  for (const r of refunded) {
    const reference = text(r["reference"]);
    if (reference === null) continue;
    const sameRef = await store.listPage(tenantId, "Payment", {
      limit: PER_REFERENCE,
      cursor: null,
      sort: [],
      filters: [{ field: "reference", value: reference }],
    });
    if (sameRef.nextCursor !== null && !asked.has(reference)) tooBusy.push(reference);
    asked.add(reference);
    for (const f of refundedReferenceReuses(r, sameRef.records)) {
      // A payment sharing a reference with two refunded ones is one finding, under the first.
      if (findings.some((x) => x.paymentId === f.paymentId)) continue;
      findings.push(f);
    }
  }
  return {
    tenantId,
    refundedPaymentsRead: refunded.length,
    complete,
    referencesTooBusy: tooBusy,
    findings,
  };
}

export function parseCardReferenceSurveyArgs(argv: readonly string[]): CardReferenceSurveyOptions {
  let pack: string | null = null;
  let manifestPath: string | null = null;
  let store: "pg" | "pg-columns" | null = null;
  let schema: string | null = null;
  let tenantId: string | null = null;
  let allTenants = false;
  let format: "human" | "json" = "human";
  let help = false;
  const value = (arg: string, next: string | undefined, name: string): [string, number] => {
    if (arg.startsWith(`${name}=`)) return [arg.slice(name.length + 1), 0];
    if (next === undefined || next.startsWith("--"))
      throw new CliUsageError(`${name} needs a value`);
    return [next, 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const next = argv[i + 1];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--all-tenants") allTenants = true;
    else if (arg === "--pack" || arg.startsWith("--pack=")) {
      const [v, n] = value(arg, next, "--pack");
      pack = v;
      i += n;
    } else if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      const [v, n] = value(arg, next, "--manifest");
      manifestPath = v;
      i += n;
    } else if (arg === "--store" || arg.startsWith("--store=")) {
      const [v, n] = value(arg, next, "--store");
      if (v !== "pg" && v !== "pg-columns")
        throw new CliUsageError(
          `invalid --store: ${v} (pg|pg-columns; the in-memory store holds no payment)`,
        );
      store = v;
      i += n;
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      const [v, n] = value(arg, next, "--schema");
      schema = v;
      i += n;
    } else if (arg === "--tenant" || arg.startsWith("--tenant=")) {
      const [v, n] = value(arg, next, "--tenant");
      tenantId = v;
      i += n;
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      const [v, n] = value(arg, next, "--format");
      if (v !== "human" && v !== "json")
        throw new CliUsageError(`invalid --format: ${v} (human|json)`);
      format = v;
      i += n;
    } else throw new CliUsageError(`unknown argument: ${arg}`);
  }
  if (!help) {
    if ((pack === null) === (manifestPath === null))
      throw new CliUsageError(
        "exactly one of --pack or --manifest is required: the pack the serving API runs",
      );
    if (store === null)
      throw new CliUsageError(
        "card-reference-survey requires --store pg|pg-columns: the store the API serves from",
      );
    if ((tenantId === null) === !allTenants)
      throw new CliUsageError(
        "card-reference-survey requires exactly one of --tenant <uuid> or --all-tenants",
      );
    if (tenantId !== null && !TENANT_ID_RE.test(tenantId))
      throw new CliUsageError(`invalid --tenant: ${tenantId}`);
  }
  return { pack, manifestPath, store: store ?? "pg", schema, tenantId, allTenants, format, help };
}

export const cardReferenceSurveyHelpText = `operate-server card-reference-survey — find payments recorded on a refunded card payment's reference

Usage:
  operate-server card-reference-survey --pack <name> --store pg|pg-columns --tenant <uuid> [options]
  operate-server card-reference-survey --pack <name> --store pg|pg-columns --all-tenants [options]

Why: since ADR-0639 a live payment may not carry the reference of a refunded card payment in the same
direction (409 payment_reference_refunded), because a card payment's reference is the processor's
transaction id and the processor gave that charge's money back. Payments recorded that way before the
rule landed are still in the books, and the payment-gateway sync leaves them out of the charge it
reads. This lists them, each beside the refunded payment whose reference it carries, so a person can
decide whether the customer really paid again or the money was recorded twice.

It only reads. It changes no payment, posts nothing and writes no audit row. Exit status is 0 when
every tenant was read in full and nothing was found, and 1 otherwise (a finding, a tenant this pass
could not read, or a tenant whose refunded payments passed the read ceiling of
${CARD_REFERENCE_SURVEY_CEILING.toString()}).

Required:
  --pack <name>            Built-in vertical pack the API serves: ${BUILTIN_PACK_NAMES.join(", ")}
  --manifest <file>        ...or a resolved manifest JSON document (exactly one of the two)
  --store pg|pg-columns    The store the API serves from (no default: the wrong store reads the
                           wrong rows and reports nothing)
  --tenant <uuid>          One tenant, or
  --all-tenants            every tenant in meta.tenants that is active, suspended or archived

Options:
  --schema <name>          The --schema the API runs with
  --format human|json      Output format (default human)
`;

export function formatCardReferenceSurvey(report: CardReferenceSurveyReport): string {
  const lines = [`[card-reference-survey] store ${report.store}`];
  if (report.refusal !== null) {
    lines.push(`  refused: ${report.refusal.reason} — ${report.refusal.detail}`);
    return lines.join("\n");
  }
  for (const t of report.tenants) {
    if (t.refusal !== null) {
      lines.push(`  tenant ${t.tenantId}: not read — ${t.refusal.reason}: ${t.refusal.detail}`);
      continue;
    }
    lines.push(
      `  tenant ${t.tenantId}: ${t.refundedPaymentsRead.toString()} refunded payment(s) read, ${t.findings.length.toString()} finding(s)` +
        (t.complete
          ? ""
          : ` — stopped at the read ceiling of ${CARD_REFERENCE_SURVEY_CEILING.toString()}; the rest was not read`),
    );
    for (const f of t.findings)
      lines.push(
        `    payment ${f.paymentId} (${f.state}, ${f.method ?? "no method"}, ${f.amount ?? "?"} ${f.currency ?? ""}) carries reference ${f.reference}` +
          ` of refunded payment ${f.refundedPaymentId}`,
      );
    for (const r of t.referencesTooBusy)
      lines.push(
        `    reference ${r} is carried by more than ${PER_REFERENCE.toString()} payments: look at it by hand`,
      );
  }
  return lines.join("\n");
}

export interface CardReferenceSurveyDeps {
  readonly connect?: () => PgConnection;
}

/** The runner: builds the store the API serves from, as the role the API serves as, and reads only. */
export async function runCardReferenceSurvey(
  options: CardReferenceSurveyOptions,
  deps: CardReferenceSurveyDeps = {},
): Promise<CardReferenceSurveyReport> {
  const manifest: Manifest =
    options.manifestPath !== null
      ? loadManifestFromJson(await readFile(options.manifestPath, "utf8"))
      : await loadBuiltinPack(options.pack ?? "");
  const refused = (
    reason: CardReferenceSurveyRunRefusal,
    detail: string,
  ): CardReferenceSurveyReport => ({
    store: options.store,
    refusal: { reason, detail },
    tenants: [],
    ok: false,
  });
  if (!(manifest.entities ?? []).some((e) => e.name === "Payment"))
    return refused("payment_not_declared", "this manifest declares no Payment");
  const schemaOpt = options.schema !== null ? { schema: options.schema } : {};
  const conn = (deps.connect ?? (() => createNodePgConnection(parsePgEnvConfig())))();
  try {
    let store: EntityStore;
    if (options.store === "pg-columns") {
      const plans = columnPlansForManifest(manifest, {
        schema: options.schema ?? COLUMN_STORE_DEFAULT_SCHEMA,
      });
      const wanted = new Map([...plans].filter(([entity]) => entity === "Payment"));
      const encrypted = [...wanted].flatMap(([entity, plan]) =>
        plan.columns.filter((c) => c.encryptAtRest).map((c) => `${entity}.${c.field}`),
      );
      if (encrypted.length > 0)
        return refused(
          "encrypted_column_unsupported",
          `${encrypted.join(", ")} is encrypted at rest, and this pass holds no column key`,
        );
      const shortfalls = (await verifyColumnSchema(conn, wanted, [])).filter(
        (s) => s.kind !== "search_function_absent" && s.kind !== "extension_absent",
      );
      if (shortfalls.length > 0)
        return refused(
          "schema_not_provisioned",
          `${shortfalls.length.toString()} shortfall(s): ${shortfalls
            .slice(0, 8)
            .map((s) => `${s.kind} ${s.object}`)
            .join("; ")} — run 'operate-server column-schema' as the schema's owner first`,
        );
      store = new ColumnMappedEntityStore(conn, manifest, {
        ...schemaOpt,
        encryptionKeyRef: SURVEY_NO_COLUMN_KEY_REF,
      });
    } else {
      store = new PostgresEntityStore(conn, { ...schemaOpt, manifest });
    }
    const tenantIds =
      options.tenantId !== null
        ? [options.tenantId]
        : await new PostgresTenantSource(conn, {
            ...schemaOpt,
            statuses: SURVEY_TENANT_STATUSES,
          }).activeTenantIds();
    const ownManifests = new PostgresTenantManifestStore(conn, schemaOpt);
    const packs = new PostgresIndustryPackStore(conn, schemaOpt);
    const tenants: CardReferenceSurveyTenantReport[] = [];
    for (const tenantId of tenantIds) {
      const notRead = (reason: CardReferenceSurveyTenantRefusal, detail: string): void => {
        tenants.push({
          tenantId,
          refusal: { reason, detail },
          refundedPaymentsRead: 0,
          complete: false,
          referencesTooBusy: [],
          findings: [],
        });
      };
      try {
        if ((await ownManifests.activeManifestFor(tenantId)) !== null) {
          notRead("tenant_manifest_unsupported", "this tenant serves its own activated manifest");
          continue;
        }
        if (options.store === "pg-columns") {
          const assignment = await packs.get(tenantId);
          if (assignment !== null && assignment.status !== "removed") {
            notRead(
              "tenant_industry_pack_unsupported",
              `this tenant holds the ${assignment.pack} pack, whose records live in its own schema on --store pg-columns`,
            );
            continue;
          }
        }
        tenants.push({ refusal: null, ...(await surveyTenantCardReferences(store, tenantId)) });
      } catch (err) {
        notRead("tenant_unreadable", err instanceof Error ? err.name : "unknown error");
      }
    }
    const ok = tenants.every(
      (t) =>
        t.refusal === null &&
        t.complete &&
        t.findings.length === 0 &&
        t.referencesTooBusy.length === 0,
    );
    return { store: options.store, refusal: null, tenants, ok };
  } finally {
    await conn.close();
  }
}

export interface CardReferenceSurveyCommandDeps {
  readonly run: (options: CardReferenceSurveyOptions) => Promise<CardReferenceSurveyReport>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export async function cardReferenceSurveyCommand(
  argv: readonly string[],
  deps: CardReferenceSurveyCommandDeps,
): Promise<number> {
  let options: CardReferenceSurveyOptions;
  try {
    options = parseCardReferenceSurveyArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      deps.stderr(`error: ${err.message}\n\n${cardReferenceSurveyHelpText}`);
      return 2;
    }
    throw err;
  }
  if (options.help) {
    deps.stdout(cardReferenceSurveyHelpText);
    return 0;
  }
  const report = await deps.run(options);
  deps.stdout(
    options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${formatCardReferenceSurvey(report)}\n`,
  );
  return report.ok ? 0 : 1;
}
