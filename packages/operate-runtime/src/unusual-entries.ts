import { principalUserId } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import {
  computeClassifiedFieldRedaction,
  computeClassifiedFieldRedactionForRecords,
  isAbacDeferred,
  rbacCheck,
  rbacCheckForRecords,
  type ClassifiedField,
  type Principal,
} from "@crossengin/auth";
import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";
import type { DataClassification } from "@crossengin/types/meta-schema";

import { reportHandlerFault } from "./handler-fault.js";
import type { HandlerContext } from "./handlers.js";
import { SHARED_AI_ROUTE_REFUSALS, type OpenApiRouteRefusal } from "./openapi.js";
import { authPrincipal } from "./handlers.js";
import { drainList } from "./list-drain.js";
import { moneyUnits, renderMoney } from "./money.js";
import {
  ListSurfaceUnserveable,
  type EntityRecord,
  type EntityStore,
  type ListFilter,
  type ListPage,
} from "./store.js";
import {
  PAYMENT_DIRECTION,
  paymentSettlementSpecOf,
  readAppliedPayments,
  type PaymentSettlementSpec,
} from "./write-guards.js";

/*
 * Unusual entries for a person to review (ADR-0499). Deterministic detectors over the tenant's own
 * records, read as the signed-in person: every row and every field a detector sees is one that
 * person's ordinary list reads would have shown them. Read-only — a finding is a lead for review and
 * nothing here writes, flags or holds a record.
 *
 * The model is used for one thing only, on request: a plain-English summary written from the
 * findings (`anomaly_narrative`). Which records are flagged, and why, is decided here and never by it.
 */

export const UNUSUAL_ENTRIES_OPERATION_ID = "meta.unusualEntries.read";
export const UNUSUAL_ENTRIES_PATH_SEGMENTS = ["v1", "meta", "unusual-entries"] as const;
export const UNUSUAL_ENTRIES_NARRATIVE_OPERATION_ID = "meta.unusualEntries.narrate";
export const UNUSUAL_ENTRIES_NARRATIVE_PATH_SEGMENTS = [
  "v1",
  "meta",
  "unusual-entries",
  "narrative",
] as const;

/**
 * Rows one entity read takes at most, per request. A report position (`READ_CEILING_EFFECT.report`):
 * past it the detectors that read that entity answer over a prefix and the response names the read
 * in `bounded` rather than truncating in silence.
 */
export const DEFAULT_UNUSUAL_ENTRIES_CEILING = 20_000;
export const MIN_UNUSUAL_ENTRIES_CEILING = 100;
export const MAX_UNUSUAL_ENTRIES_CEILING = 100_000;

export function isUnusualEntriesCeilingInRange(n: number): boolean {
  return (
    Number.isInteger(n) && n >= MIN_UNUSUAL_ENTRIES_CEILING && n <= MAX_UNUSUAL_ENTRIES_CEILING
  );
}

// The thresholds. Named rather than inline, and echoed in every response, so a person reading a
// finding can see the rule that produced it.

/** Two bills from one vendor for one total, dated at most this many days apart, are a likely duplicate. */
export const DUPLICATE_BILL_WINDOW_DAYS = 14;
/** Local business hours, `[start, end)` in whole hours. A manual entry posted outside them is flagged. */
export const BUSINESS_HOURS_START = 7;
export const BUSINESS_HOURS_END = 19;
/** Days of the week (0 = Sunday) on which any manual posting is flagged. A Saturday–Sunday weekend. */
export const WEEKEND_DAYS: readonly number[] = [0, 6];
/** A manual journal line at or above this amount (transaction currency) that is a whole multiple of the step. */
export const LARGE_ROUND_AMOUNT_MIN = "10000.00";
export const ROUND_AMOUNT_STEP = "1000.00";

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export const UNUSUAL_ENTRY_DETECTORS = [
  "duplicate_bills",
  "off_hours_manual_journal",
  "round_amount_manual_journal",
  "overpaid_invoices",
  "overpaid_bills",
  "credit_notes_exceed_invoice",
] as const;
export type UnusualEntryDetector = (typeof UNUSUAL_ENTRY_DETECTORS)[number];

interface DetectorInput {
  readonly entity: string;
  readonly fields: readonly string[];
}

/**
 * What each detector reads. A total map, so a seventh detector is a compile error until it says which
 * fields it needs — the list that decides, per person, whether it may run at all.
 */
export const UNUSUAL_ENTRY_DETECTOR_INPUTS: Readonly<
  Record<UnusualEntryDetector, readonly DetectorInput[]>
> = {
  duplicate_bills: [
    {
      entity: "Bill",
      fields: ["vendor_id", "total", "currency", "bill_date", "state", "bill_number"],
    },
  ],
  off_hours_manual_journal: [
    {
      entity: "JournalEntry",
      fields: ["source", "state", "posted_at", "updated_at", "entry_number"],
    },
  ],
  round_amount_manual_journal: [
    { entity: "JournalEntry", fields: ["source", "state", "entry_number"] },
    { entity: "JournalLine", fields: ["journal_entry_id", "debit", "credit", "currency"] },
  ],
  overpaid_invoices: [
    {
      entity: "Invoice",
      fields: [
        "total",
        "withholding_total",
        "state",
        "invoice_number",
        "document_type",
        "currency",
      ],
    },
    { entity: "Payment", fields: ["state", "amount", PAYMENT_DIRECTION.field, "invoice_id"] },
  ],
  overpaid_bills: [
    { entity: "Bill", fields: ["total", "withholding_total", "state", "bill_number", "currency"] },
    { entity: "Payment", fields: ["state", "amount", PAYMENT_DIRECTION.field, "bill_id"] },
  ],
  credit_notes_exceed_invoice: [
    {
      entity: "Invoice",
      fields: ["document_type", "credit_note_of", "total", "state", "invoice_number", "currency"],
    },
  ],
};

export const UNUSUAL_ENTRY_DETECTOR_DESCRIPTIONS: Readonly<Record<UnusualEntryDetector, string>> = {
  duplicate_bills: `Bills from the same vendor for the same total and currency, dated at most ${DUPLICATE_BILL_WINDOW_DAYS.toString()} days apart (void bills excluded).`,
  off_hours_manual_journal:
    `Posted manual journal entries whose posting time (posted_at, else the posting write's updated_at), in the tenant's timezone, is on a weekend or outside ` +
    `${String(BUSINESS_HOURS_START).padStart(2, "0")}:00–${String(BUSINESS_HOURS_END).padStart(2, "0")}:00.`,
  round_amount_manual_journal: `Posted manual journal entries with a line of at least ${LARGE_ROUND_AMOUNT_MIN} that is a whole multiple of ${ROUND_AMOUNT_STEP} (transaction currency).`,
  overpaid_invoices:
    "Invoices whose completed inbound payments exceed the amount due (total less withholding); void invoices and credit notes excluded.",
  overpaid_bills:
    "Bills whose completed outbound payments exceed the amount due (total less withholding); void bills excluded.",
  credit_notes_exceed_invoice:
    "Invoices whose non-void credit notes add up to more than the invoice's total.",
};

/**
 * What this route does not check, said rather than implied by the absence of a detector. Each was a
 * candidate and was measured out: the inputs it needs do not exist in what a person can read here.
 */
export const UNUSUAL_ENTRIES_NOT_CHECKED: readonly string[] = [
  "changes to a vendor's payment or bank details: erp-core's Vendor carries no bank-detail field, and this route does not read the audit trail (meta.audit_log)",
  "payments to a vendor shortly after its record changed, for the same reason",
  "the same bill entered under two different vendors (vendor de-duplication is not attempted)",
];

export const UNUSUAL_ENTRY_DETECTOR_STATUSES = [
  "ran",
  "skipped",
  "not_applicable",
  "read_failed",
] as const;
export type UnusualEntryDetectorStatus = (typeof UNUSUAL_ENTRY_DETECTOR_STATUSES)[number];

/** Why a detector did not run for this person. Each names a different remedy. */
export const UNUSUAL_ENTRY_SKIP_REASONS = [
  "entity_list_not_granted",
  "field_not_readable",
  "timezone_unresolvable",
  "timezone_unreadable",
] as const;
export type UnusualEntrySkipReason = (typeof UNUSUAL_ENTRY_SKIP_REASONS)[number];

export interface UnusualEntryRecordRef {
  readonly entity: string;
  readonly id: string;
  /** The record's document number, when it has one the person can read. */
  readonly number: string | null;
  readonly numberClassification: DataClassification | null;
}

/** One value a finding rests on, with the classification its field carries in this manifest. */
export interface UnusualEntryFact {
  readonly entity: string;
  readonly id: string;
  readonly field: string;
  readonly value: string;
  readonly classification: DataClassification | null;
}

export interface UnusualFinding {
  readonly detector: UnusualEntryDetector;
  /** For the person reading the page. Not sent to a model: the narrator builds its own lines from `facts`. */
  readonly summary: string;
  readonly records: readonly UnusualEntryRecordRef[];
  readonly facts: readonly UnusualEntryFact[];
}

export interface UnusualEntryDetectorReport {
  readonly detector: UnusualEntryDetector;
  readonly description: string;
  readonly status: UnusualEntryDetectorStatus;
  /** Set when `status` is `skipped`. */
  readonly reason?: UnusualEntrySkipReason;
  /** The entity a `skipped`, `not_applicable` or `read_failed` status is about. */
  readonly entity?: string;
  /** The fields a `field_not_readable` or `not_applicable` status names. */
  readonly fields?: readonly string[];
  /** Records the detector examined, after rows and fields the person cannot see were removed. */
  readonly examined?: number;
  /** Records removed because a policy withheld the row or a field the detector reads. */
  readonly withheld?: number;
  /** Records whose value the detector could not read as the type it needs (an unparseable date). */
  readonly unreadable?: number;
  /** False when a read behind this detector stopped at the ceiling. */
  readonly complete?: boolean;
  readonly findings?: number;
}

export interface UnusualEntriesTimezone {
  readonly zone: string;
  /** `setting`: the tenant's `defaults.timezone`; `default_utc`: none is set. */
  readonly source: "setting" | "default_utc";
}

export interface UnusualEntriesReport {
  readonly generatedAt: string;
  readonly ceiling: number;
  /** True iff every detector that ran read every row it asked for. */
  readonly complete: boolean;
  /** Entity reads that stopped at the ceiling. */
  readonly bounded: readonly string[];
  /** Null when no detector that needs one ran (the timezone could not be read or resolved). */
  readonly timezone: UnusualEntriesTimezone | null;
  readonly thresholds: {
    readonly duplicateBillWindowDays: number;
    readonly businessHours: { readonly start: number; readonly end: number };
    readonly weekendDays: readonly string[];
    readonly largeRoundAmountMin: string;
    readonly roundAmountStep: string;
  };
  readonly detectors: readonly UnusualEntryDetectorReport[];
  readonly findings: readonly UnusualFinding[];
  readonly notChecked: readonly string[];
}

/** What a narrator is handed: the findings and nothing the person's reads did not establish. */
export interface UnusualEntriesNarrationRequest {
  readonly tenantId: string;
  /** The signed-in person the narrative is written for. A narrative is never asked for by a credential naming nobody. */
  readonly principalUserId: string;
  readonly report: UnusualEntriesReport;
}

export type UnusualEntriesNarration =
  | {
      readonly ok: true;
      readonly text: string;
      readonly providerLabel: string;
      readonly model: string;
    }
  /** The response to answer instead, already built by the narrator (a refused call, an unrecordable one). */
  | { readonly ok: false; readonly output: HandlerOutput };

export type UnusualEntriesNarrator = (
  request: UnusualEntriesNarrationRequest,
) => Promise<UnusualEntriesNarration>;

export interface UnusualEntriesOptions {
  /** Roles granted the route. Empty grants nobody; the route is not mounted without one. */
  readonly roles: ReadonlySet<string>;
  readonly ceiling: number;
  /**
   * Writes the narrative, through the deployment's guarded model call. Absent on a deployment with
   * no AI provider, where the narrative route answers 503 `ai_unavailable` and the read route serves.
   */
  readonly narrator?: UnusualEntriesNarrator;
}

export type UnusualEntriesContext = Pick<
  HandlerContext,
  | "store"
  | "permissions"
  | "roles"
  | "principalRoles"
  | "policyForEntity"
  | "classifiedFields"
  | "abacEvaluator"
  | "abacBatchEvaluator"
  | "clock"
  | "settingsStore"
  | "reportFault"
> & {
  readonly manifest: Manifest;
  readonly options: UnusualEntriesOptions;
};

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

// ── Pure detectors ─────────────────────────────────────────────────────────────────────────────

/** A detector's output over records already filtered to what the person can see. */
export interface DetectorOutcome {
  readonly findings: readonly UnusualFinding[];
  readonly examined: number;
  readonly unreadable: number;
}

/** Field classification lookup for one manifest; `null` for an unclassified or unknown field. */
export type ClassificationOf = (entity: string, field: string) => DataClassification | null;

const noClassification: ClassificationOf = () => null;

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A reference or id as text; anything else names no record. */
function idText(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function idOf(record: EntityRecord): string {
  return idText(record["id"]);
}

function ref(
  entity: string,
  record: EntityRecord,
  numberField: string,
  classOf: ClassificationOf,
): UnusualEntryRecordRef {
  return {
    entity,
    id: idOf(record),
    number: text(record[numberField]),
    numberClassification: classOf(entity, numberField),
  };
}

function fact(
  entity: string,
  record: EntityRecord,
  field: string,
  value: string,
  classOf: ClassificationOf,
): UnusualEntryFact {
  return { entity, id: idOf(record), field, value, classification: classOf(entity, field) };
}

/** Days since the epoch of a `YYYY-MM-DD` value (a calendar date, so no timezone applies), or null. */
export function calendarDay(value: unknown): number | null {
  const raw = value instanceof Date ? value.toISOString() : value;
  if (typeof raw !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (m === null) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const back = new Date(ms).toISOString().slice(0, 10);
  // Round-tripped, so 2026-02-30 is unreadable rather than silently 2 March.
  if (back !== `${m[1]}-${m[2]}-${m[3]}`) return null;
  return Math.round(ms / 86_400_000);
}

function dayText(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Likely duplicate bills: one vendor, one currency, one total, dated within the window. A cluster is
 * built by chaining bills whose dates are each within the window of the previous one, so three bills
 * a week apart are one finding and not three pairs.
 */
export function detectDuplicateBills(
  bills: readonly EntityRecord[],
  classOf: ClassificationOf = noClassification,
): DetectorOutcome {
  const groups = new Map<string, { record: EntityRecord; day: number }[]>();
  let examined = 0;
  let unreadable = 0;
  for (const bill of bills) {
    if (bill["state"] === "void") continue;
    examined += 1;
    const vendor = text(bill["vendor_id"]);
    const total = moneyUnits(bill["total"]);
    const day = calendarDay(bill["bill_date"]);
    if (vendor === null || total === null || day === null) {
      unreadable += 1;
      continue;
    }
    if (total <= 0n) continue;
    const key = JSON.stringify([vendor, text(bill["currency"]) ?? "", total.toString()]);
    const list = groups.get(key) ?? [];
    list.push({ record: bill, day });
    groups.set(key, list);
  }
  const findings: UnusualFinding[] = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.day - b.day || idOf(a.record).localeCompare(idOf(b.record)));
    let cluster = [list[0]!];
    const flush = (): void => {
      if (cluster.length >= 2) findings.push(duplicateFinding(cluster, classOf));
    };
    for (let i = 1; i < list.length; i += 1) {
      const item = list[i]!;
      if (item.day - cluster[cluster.length - 1]!.day <= DUPLICATE_BILL_WINDOW_DAYS)
        cluster.push(item);
      else {
        flush();
        cluster = [item];
      }
    }
    flush();
  }
  return { findings, examined, unreadable };
}

function duplicateFinding(
  cluster: readonly { record: EntityRecord; day: number }[],
  classOf: ClassificationOf,
): UnusualFinding {
  const first = cluster[0]!.record;
  const total = renderMoney(moneyUnits(first["total"]) ?? 0n);
  const currency = text(first["currency"]) ?? "";
  const numbers = cluster.map((c) => text(c.record["bill_number"]) ?? idOf(c.record));
  const dates = cluster.map((c) => dayText(c.day));
  return {
    detector: "duplicate_bills",
    summary:
      `${cluster.length.toString()} bills from the same vendor for ${total}${currency !== "" ? ` ${currency}` : ""} ` +
      `dated ${dates[0]!} to ${dates[dates.length - 1]!}: ${numbers.join(", ")}`,
    records: cluster.map((c) => ref("Bill", c.record, "bill_number", classOf)),
    facts: cluster.flatMap((c) => [
      fact("Bill", c.record, "vendor_id", text(c.record["vendor_id"]) ?? "", classOf),
      fact("Bill", c.record, "total", renderMoney(moneyUnits(c.record["total"]) ?? 0n), classOf),
      fact("Bill", c.record, "currency", text(c.record["currency"]) ?? "", classOf),
      fact("Bill", c.record, "bill_date", dayText(c.day), classOf),
    ]),
  };
}

function isPostedManual(entry: EntityRecord): boolean {
  return entry["source"] === "manual" && entry["state"] === "posted";
}

/** The local weekday (0 = Sunday) and hour of an instant in a zone, or null when the instant is unreadable. */
export function localWeekdayHour(
  value: unknown,
  zone: string,
): { readonly weekday: number; readonly hour: number; readonly minute: number } | null {
  const ms =
    value instanceof Date
      ? value.getTime()
      : typeof value === "string"
        ? Date.parse(value)
        : Number.NaN;
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const weekdayName = parts.find((p) => p.type === "weekday")?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekdayName);
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  const minute = Number(parts.find((p) => p.type === "minute")?.value);
  if (weekday < 0 || !Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  return { weekday, hour, minute };
}

/** Whether a zone name is one this runtime can resolve. */
export function isResolvableZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * When a posted entry was posted. `posted_at` when the entry carries it — every entry a write effect
 * creates does — and otherwise `updated_at`, because the `post` transition stamps no `posted_at` on a
 * manual entry (measured on the shipped pack: a manual entry posted through `post` holds none) and a
 * posted entry admits no later write, so the transition's own write is its last one. A `reversed`
 * entry was written again by its reversal, which is why only `posted` entries are examined.
 */
export function postingInstant(entry: EntityRecord): {
  readonly field: "posted_at" | "updated_at";
  readonly value: unknown;
} {
  const posted = entry["posted_at"];
  return posted !== undefined && posted !== null && posted !== ""
    ? { field: "posted_at", value: posted }
    : { field: "updated_at", value: entry["updated_at"] };
}

export function detectOffHoursManualJournals(
  entries: readonly EntityRecord[],
  zone: string,
  classOf: ClassificationOf = noClassification,
): DetectorOutcome {
  const findings: UnusualFinding[] = [];
  let examined = 0;
  let unreadable = 0;
  for (const entry of entries) {
    if (!isPostedManual(entry)) continue;
    examined += 1;
    const instant = postingInstant(entry);
    const local = localWeekdayHour(instant.value, zone);
    if (local === null) {
      unreadable += 1;
      continue;
    }
    const weekend = WEEKEND_DAYS.includes(local.weekday);
    const outside = local.hour < BUSINESS_HOURS_START || local.hour >= BUSINESS_HOURS_END;
    if (!weekend && !outside) continue;
    const at = `${WEEKDAY_NAMES[local.weekday]!} ${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
    const postedAt =
      instant.value instanceof Date ? instant.value.toISOString() : String(instant.value);
    findings.push({
      detector: "off_hours_manual_journal",
      summary:
        `Manual journal entry ${text(entry["entry_number"]) ?? idOf(entry)} was posted ${at} (${zone}), ` +
        (weekend ? "on a weekend" : "outside business hours"),
      records: [ref("JournalEntry", entry, "entry_number", classOf)],
      facts: [
        fact("JournalEntry", entry, instant.field, postedAt, classOf),
        fact("JournalEntry", entry, "source", "manual", classOf),
      ],
    });
  }
  return { findings, examined, unreadable };
}

const LARGE_ROUND_MIN_UNITS = moneyUnits(LARGE_ROUND_AMOUNT_MIN)!;
const ROUND_STEP_UNITS = moneyUnits(ROUND_AMOUNT_STEP)!;

/** Whether an amount is large and round by the thresholds above. */
export function isLargeRoundAmount(units: bigint): boolean {
  return units >= LARGE_ROUND_MIN_UNITS && units % ROUND_STEP_UNITS === 0n;
}

export function detectRoundAmountManualJournals(
  entries: readonly EntityRecord[],
  lines: readonly EntityRecord[],
  classOf: ClassificationOf = noClassification,
): DetectorOutcome {
  const manual = new Map<string, EntityRecord>();
  for (const entry of entries) if (isPostedManual(entry)) manual.set(idOf(entry), entry);
  const flagged = new Map<
    string,
    { line: EntityRecord; side: "debit" | "credit"; units: bigint }[]
  >();
  let unreadable = 0;
  for (const line of lines) {
    const entryId = text(line["journal_entry_id"]);
    if (entryId === null || !manual.has(entryId)) continue;
    const debit = moneyUnits(line["debit"]);
    const credit = moneyUnits(line["credit"]);
    if (debit === null && credit === null) {
      unreadable += 1;
      continue;
    }
    for (const [side, units] of [
      ["debit", debit],
      ["credit", credit],
    ] as const) {
      if (units !== null && isLargeRoundAmount(units)) {
        const list = flagged.get(entryId) ?? [];
        list.push({ line, side, units });
        flagged.set(entryId, list);
      }
    }
  }
  const findings: UnusualFinding[] = [];
  for (const [entryId, hits] of [...flagged].sort(([a], [b]) => a.localeCompare(b))) {
    const entry = manual.get(entryId)!;
    const amounts = hits.map(
      (h) =>
        `${h.side} ${renderMoney(h.units)}${text(h.line["currency"]) !== null ? ` ${text(h.line["currency"])!}` : ""}`,
    );
    findings.push({
      detector: "round_amount_manual_journal",
      summary: `Manual journal entry ${text(entry["entry_number"]) ?? entryId} has large round line amount(s): ${amounts.join(", ")}`,
      records: [
        ref("JournalEntry", entry, "entry_number", classOf),
        ...hits.map((h) => ({
          entity: "JournalLine",
          id: idOf(h.line),
          number: null,
          numberClassification: null,
        })),
      ],
      facts: hits.flatMap((h) => [
        fact("JournalLine", h.line, h.side, renderMoney(h.units), classOf),
        fact("JournalLine", h.line, "currency", text(h.line["currency"]) ?? "", classOf),
      ]),
    });
  }
  return { findings, examined: manual.size, unreadable };
}

export interface OverpaidDocumentShape {
  readonly detector: "overpaid_invoices" | "overpaid_bills";
  readonly entity: "Invoice" | "Bill";
  readonly numberField: string;
  readonly paymentRefField: string;
}

export const OVERPAID_SHAPES: Readonly<
  Record<"overpaid_invoices" | "overpaid_bills", OverpaidDocumentShape>
> = {
  overpaid_invoices: {
    detector: "overpaid_invoices",
    entity: "Invoice",
    numberField: "invoice_number",
    paymentRefField: "invoice_id",
  },
  overpaid_bills: {
    detector: "overpaid_bills",
    entity: "Bill",
    numberField: "bill_number",
    paymentRefField: "bill_id",
  },
};

/**
 * Documents whose completed payments on their settling side exceed what is due on them, which is
 * `total − withholding` — the figure the settlement coverage guard and the aging report owe (ADR-0466).
 * `applied` is in ledger units per document id, from `readAppliedPayments` so it counts exactly what
 * the settlement posting cleared (ADR-0468) and is not a second spelling of that fold.
 */
export function detectOverpaidDocuments(
  shape: OverpaidDocumentShape,
  documents: readonly EntityRecord[],
  applied: ReadonlyMap<string, number>,
  classOf: ClassificationOf = noClassification,
): DetectorOutcome {
  const findings: UnusualFinding[] = [];
  let examined = 0;
  let unreadable = 0;
  for (const doc of documents) {
    if (doc["state"] === "void") continue;
    if (doc["document_type"] === "credit_note") continue;
    examined += 1;
    const paid = applied.get(idOf(doc));
    if (paid === undefined) continue;
    const total = moneyUnits(doc["total"]);
    if (total === null) {
      unreadable += 1;
      continue;
    }
    const due = total - (moneyUnits(doc["withholding_total"]) ?? 0n);
    const paidUnits = moneyUnits(paid);
    if (paidUnits === null || paidUnits <= due) continue;
    const currency = text(doc["currency"]);
    const cur = currency !== null ? ` ${currency}` : "";
    findings.push({
      detector: shape.detector,
      summary:
        `${shape.entity} ${text(doc[shape.numberField]) ?? idOf(doc)}: completed payments of ${renderMoney(paidUnits)}${cur} ` +
        `exceed the ${renderMoney(due)}${cur} due by ${renderMoney(paidUnits - due)}${cur}`,
      records: [ref(shape.entity, doc, shape.numberField, classOf)],
      facts: [
        fact(shape.entity, doc, "total", renderMoney(total), classOf),
        fact(shape.entity, doc, "withholding_total", renderMoney(total - due), classOf),
        // Not a stored field: the sum of the completed payments the settlement posting cleared.
        fact(shape.entity, doc, "completed_payments", renderMoney(paidUnits), classOf),
        fact(shape.entity, doc, "currency", currency ?? "", classOf),
      ],
    });
  }
  return { findings, examined, unreadable };
}

/**
 * Invoices credited for more than their total. A credit note is an `Invoice` with `document_type`
 * `credit_note` naming its original in `credit_note_of`; its `total` is the credited amount, stored
 * positive. An original the person cannot see — withheld, or not in the read — cannot be compared, so
 * its credit notes are counted unreadable rather than guessed at.
 */
export function detectCreditNotesExceedingInvoice(
  invoices: readonly EntityRecord[],
  classOf: ClassificationOf = noClassification,
): DetectorOutcome {
  const byId = new Map<string, EntityRecord>();
  for (const inv of invoices) byId.set(idOf(inv), inv);
  const credits = new Map<string, EntityRecord[]>();
  let examined = 0;
  let unreadable = 0;
  for (const inv of invoices) {
    if (inv["document_type"] !== "credit_note" || inv["state"] === "void") continue;
    examined += 1;
    const original = text(inv["credit_note_of"]);
    if (original === null || !byId.has(original) || moneyUnits(inv["total"]) === null) {
      unreadable += 1;
      continue;
    }
    const list = credits.get(original) ?? [];
    list.push(inv);
    credits.set(original, list);
  }
  const findings: UnusualFinding[] = [];
  for (const [originalId, notes] of [...credits].sort(([a], [b]) => a.localeCompare(b))) {
    const original = byId.get(originalId)!;
    const total = moneyUnits(original["total"]);
    if (total === null) {
      unreadable += notes.length;
      continue;
    }
    const credited = notes.reduce((sum, n) => sum + (moneyUnits(n["total"]) ?? 0n), 0n);
    if (credited <= total) continue;
    const currency = text(original["currency"]);
    const cur = currency !== null ? ` ${currency}` : "";
    findings.push({
      detector: "credit_notes_exceed_invoice",
      summary:
        `Invoice ${text(original["invoice_number"]) ?? originalId} totals ${renderMoney(total)}${cur} and is credited ` +
        `${renderMoney(credited)}${cur} by ${notes.map((n) => text(n["invoice_number"]) ?? idOf(n)).join(", ")}`,
      records: [
        ref("Invoice", original, "invoice_number", classOf),
        ...notes.map((n) => ref("Invoice", n, "invoice_number", classOf)),
      ],
      facts: [
        fact("Invoice", original, "total", renderMoney(total), classOf),
        ...notes.map((n) =>
          fact("Invoice", n, "total", renderMoney(moneyUnits(n["total"]) ?? 0n), classOf),
        ),
      ],
    });
  }
  return { findings, examined, unreadable };
}

// ── Reading as the person ──────────────────────────────────────────────────────────────────────

type Access =
  | {
      readonly kind: "ok";
      readonly deferredRows: boolean;
      readonly deferredFields: ReadonlySet<string>;
      readonly strip: ReadonlySet<string>;
    }
  | { readonly kind: "not_applicable"; readonly fields: readonly string[] }
  | {
      readonly kind: "skipped";
      readonly reason: "entity_list_not_granted" | "field_not_readable";
      readonly fields?: readonly string[];
    };

interface ReadTally {
  withheld: number;
}

/**
 * The person's view of one request: which entities and fields they may list, and a `listPage` that
 * hands back only the rows and fields their own list reads would. Every detector reads through it,
 * including the payment fold, which is why it is a store-shaped wrapper rather than a helper.
 */
class PersonView {
  private readonly classified: ReadonlyMap<string, readonly ClassifiedField[]>;
  private readonly fieldsByEntity: ReadonlyMap<string, ReadonlySet<string>>;
  private readonly accessCache = new Map<string, Access>();
  /** Per entity, the union of fields the running detectors read; a row missing one is withheld. */
  readonly required = new Map<string, Set<string>>();
  readonly tallies = new Map<string, ReadTally>();

  constructor(
    private readonly ctx: UnusualEntriesContext,
    private readonly principal: Principal,
  ) {
    this.classified = ctx.classifiedFields ?? new Map();
    this.fieldsByEntity = new Map(
      (ctx.manifest.entities ?? []).map((e) => [
        e.name,
        new Set(["id", ...resolvedFields(e, ctx.manifest.traits ?? []).map((f) => f.name)]),
      ]),
    );
  }

  classificationOf: ClassificationOf = (entity, field) =>
    this.classified.get(entity)?.find((f) => f.name === field)?.classification ?? null;

  /** Record-free: may this person list `entity`, and read each of `fields`? */
  access(input: DetectorInput): Access {
    const known = this.fieldsByEntity.get(input.entity);
    if (known === undefined) return { kind: "not_applicable", fields: [] };
    const missing = input.fields.filter((f) => !known.has(f));
    if (missing.length > 0) return { kind: "not_applicable", fields: missing };

    const base = this.entityAccess(input.entity);
    if (base.kind !== "ok") return base;
    const blocked = input.fields.filter((f) => base.strip.has(f));
    if (blocked.length > 0)
      return { kind: "skipped", reason: "field_not_readable", fields: blocked };
    return base;
  }

  private entityAccess(entity: string): Access {
    const cached = this.accessCache.get(entity);
    if (cached !== undefined) return cached;
    const decision = rbacCheck({
      principal: this.principal,
      permissions: this.ctx.permissions,
      roles: this.ctx.roles,
      entity,
      operation: "list",
      ...(this.ctx.abacEvaluator !== undefined ? { abacEvaluator: this.ctx.abacEvaluator } : {}),
    });
    let access: Access;
    // A list grant whose obligation needs the row filters rows (ADR-0345): read, then ask per row.
    const deferredRows = !decision.allowed && isAbacDeferred(decision.abac);
    if (!decision.allowed && !deferredRows) {
      access = { kind: "skipped", reason: "entity_list_not_granted" };
    } else {
      const classified = this.classified.get(entity) ?? [];
      const redaction =
        classified.length === 0
          ? { redacted: [] as readonly string[], deferred: [] as readonly string[] }
          : computeClassifiedFieldRedaction(
              this.principal,
              this.ctx.permissions[entity] ?? {},
              this.ctx.roles,
              classified,
              this.ctx.policyForEntity?.(entity),
              {
                entity,
                ...(this.ctx.abacEvaluator !== undefined
                  ? { evaluator: this.ctx.abacEvaluator }
                  : {}),
              },
            );
      const deferredFields = new Set(redaction.deferred);
      access = {
        kind: "ok",
        deferredRows,
        deferredFields,
        // Refused outright, as opposed to refused pending the record a per-row pass may supply.
        strip: new Set(redaction.redacted.filter((f) => !deferredFields.has(f))),
      };
    }
    this.accessCache.set(entity, access);
    return access;
  }

  tally(entity: string): ReadTally {
    const t = this.tallies.get(entity) ?? { withheld: 0 };
    this.tallies.set(entity, t);
    return t;
  }

  /** What the person would see of one page: rows their grant admits, fields their grants let them read. */
  visiblePage(page: ListPage, entity: string): EntityRecord[] {
    const access = this.entityAccess(entity);
    if (access.kind !== "ok")
      throw new Error(`unusual entries: ${entity} read without a list grant`);
    let rows: readonly EntityRecord[] = page.records;
    const tally = this.tally(entity);
    if (access.deferredRows && rows.length > 0) {
      const decisions = rbacCheckForRecords(
        {
          principal: this.principal,
          permissions: this.ctx.permissions,
          roles: this.ctx.roles,
          entity,
          operation: "list",
          ...(this.ctx.abacEvaluator !== undefined
            ? { abacEvaluator: this.ctx.abacEvaluator }
            : {}),
          ...(this.ctx.abacBatchEvaluator !== undefined
            ? { abacBatchEvaluator: this.ctx.abacBatchEvaluator }
            : {}),
        },
        rows,
      );
      const kept = rows.filter((_, i) => decisions[i]!.allowed);
      tally.withheld += rows.length - kept.length;
      rows = kept;
    }
    const required = this.required.get(entity) ?? new Set<string>();
    let perRow: readonly (readonly string[])[] | null = null;
    if (access.deferredFields.size > 0 && rows.length > 0) {
      perRow = computeClassifiedFieldRedactionForRecords(
        this.principal,
        this.ctx.permissions[entity] ?? {},
        this.ctx.roles,
        this.classified.get(entity) ?? [],
        this.ctx.policyForEntity?.(entity),
        {
          entity,
          ...(this.ctx.abacEvaluator !== undefined ? { evaluator: this.ctx.abacEvaluator } : {}),
          ...(this.ctx.abacBatchEvaluator !== undefined
            ? { evaluateBatch: this.ctx.abacBatchEvaluator }
            : {}),
        },
        rows,
      ).map((r) => r.redacted);
    }
    const out: EntityRecord[] = [];
    rows.forEach((row, i) => {
      const redacted = new Set([...access.strip, ...(perRow?.[i] ?? [])]);
      if ([...required].some((f) => redacted.has(f))) {
        tally.withheld += 1;
        return;
      }
      const copy: EntityRecord = {};
      for (const [k, v] of Object.entries(row)) if (!redacted.has(k)) copy[k] = v;
      out.push(copy);
    });
    return out;
  }

  /** A `listPage` over the person's view, for a reader that takes a store. */
  storeFor(): Pick<EntityStore, "listPage"> {
    return {
      listPage: async (tenantId, entity, query) => {
        const page = await this.ctx.store.listPage(tenantId, entity, query);
        return { ...page, records: this.visiblePage(page, entity) };
      },
    };
  }
}

interface EntityRead {
  readonly records: readonly EntityRecord[];
  readonly complete: boolean;
}

/**
 * Drains `entity` through the person's view. A filter the store cannot express is retried unfiltered
 * and applied here (`keep` re-checks it either way), so the fallback is slower and never narrower.
 */
async function readVisible(
  view: PersonView,
  tenantId: string,
  entity: string,
  filters: readonly ListFilter[],
  keep: (record: EntityRecord) => boolean,
  ceiling: number,
): Promise<EntityRead> {
  const store = view.storeFor();
  const run = async (fs: readonly ListFilter[]): Promise<EntityRead> => {
    const records: EntityRecord[] = [];
    const outcome = await drainList(
      store,
      tenantId,
      entity,
      { sort: [], filters: fs },
      { ceiling },
      (page) => {
        for (const r of page) if (keep(r)) records.push(r);
      },
    );
    return { records, complete: outcome.complete };
  };
  if (filters.length === 0) return run([]);
  try {
    return await run(filters);
  } catch (err) {
    if (!(err instanceof ListSurfaceUnserveable)) throw err;
    return run([]);
  }
}

/** Ids per `in` filter, as the subject-access walk chunks them. */
const ID_CHUNK = 200;

// ── The handler ────────────────────────────────────────────────────────────────────────────────

type TimezoneResolution =
  | { readonly kind: "ok"; readonly timezone: UnusualEntriesTimezone }
  | { readonly kind: "skip"; readonly reason: "timezone_unresolvable" | "timezone_unreadable" };

async function resolveTimezone(
  ctx: UnusualEntriesContext,
  tenantId: string,
): Promise<TimezoneResolution> {
  if (ctx.settingsStore === undefined)
    return { kind: "ok", timezone: { zone: "UTC", source: "default_utc" } };
  let zone: string | undefined;
  try {
    zone = (await ctx.settingsStore.get(tenantId)).defaults?.timezone;
  } catch {
    // Flagging by a clock in the wrong zone would flag the wrong entries; not running says so.
    return { kind: "skip", reason: "timezone_unreadable" };
  }
  if (zone === undefined || zone.trim() === "")
    return { kind: "ok", timezone: { zone: "UTC", source: "default_utc" } };
  if (!isResolvableZone(zone)) return { kind: "skip", reason: "timezone_unresolvable" };
  return { kind: "ok", timezone: { zone, source: "setting" } };
}

/**
 * Builds the report as `principal` would see it. Exported so a narrator and a test run exactly what
 * the read route runs.
 */
export async function buildUnusualEntriesReport(
  ctx: UnusualEntriesContext,
  principal: Principal,
  tenantId: string,
  requestId: string,
): Promise<UnusualEntriesReport> {
  const view = new PersonView(ctx, principal);
  const ceiling = ctx.options.ceiling;
  const reports = new Map<UnusualEntryDetector, UnusualEntryDetectorReport>();
  const runnable: UnusualEntryDetector[] = [];

  for (const detector of UNUSUAL_ENTRY_DETECTORS) {
    const base = { detector, description: UNUSUAL_ENTRY_DETECTOR_DESCRIPTIONS[detector] };
    let blocked: UnusualEntryDetectorReport | null = null;
    for (const input of UNUSUAL_ENTRY_DETECTOR_INPUTS[detector]) {
      const access = view.access(input);
      if (access.kind === "not_applicable") {
        blocked = {
          ...base,
          status: "not_applicable",
          entity: input.entity,
          fields: access.fields,
        };
        break;
      }
      if (access.kind === "skipped") {
        blocked = {
          ...base,
          status: "skipped",
          reason: access.reason,
          entity: input.entity,
          ...(access.fields !== undefined ? { fields: access.fields } : {}),
        };
        break;
      }
    }
    if (blocked !== null) reports.set(detector, blocked);
    else runnable.push(detector);
  }

  const timezone = runnable.includes("off_hours_manual_journal")
    ? await resolveTimezone(ctx, tenantId)
    : null;
  if (timezone?.kind === "skip") {
    reports.set("off_hours_manual_journal", {
      detector: "off_hours_manual_journal",
      description: UNUSUAL_ENTRY_DETECTOR_DESCRIPTIONS.off_hours_manual_journal,
      status: "skipped",
      reason: timezone.reason,
    });
    runnable.splice(runnable.indexOf("off_hours_manual_journal"), 1);
  }

  for (const detector of runnable) {
    for (const input of UNUSUAL_ENTRY_DETECTOR_INPUTS[detector]) {
      const set = view.required.get(input.entity) ?? new Set<string>();
      for (const f of input.fields) set.add(f);
      view.required.set(input.entity, set);
    }
  }

  // Each entity is read once and shared by every detector that reads it.
  const reads = new Map<string, Promise<EntityRead>>();
  const read = (
    key: string,
    entity: string,
    filters: readonly ListFilter[],
    keep: (r: EntityRecord) => boolean,
  ): Promise<EntityRead> => {
    let p = reads.get(key);
    if (p === undefined) {
      p = readVisible(view, tenantId, entity, filters, keep, ceiling);
      reads.set(key, p);
    }
    return p;
  };
  const all = (): boolean => true;
  const bounded = new Set<string>();
  const findings: UnusualFinding[] = [];
  const classOf = view.classificationOf;

  const run = async (
    detector: UnusualEntryDetector,
  ): Promise<{ outcome: DetectorOutcome; complete: boolean; entities: readonly string[] }> => {
    switch (detector) {
      case "duplicate_bills": {
        const bills = await read("Bill", "Bill", [], all);
        if (!bills.complete) bounded.add("Bill");
        return {
          outcome: detectDuplicateBills(bills.records, classOf),
          complete: bills.complete,
          entities: ["Bill"],
        };
      }
      case "off_hours_manual_journal": {
        const entries = await manualEntries();
        return {
          outcome: detectOffHoursManualJournals(
            entries.records,
            timezone?.kind === "ok" ? timezone.timezone.zone : "UTC",
            classOf,
          ),
          complete: entries.complete,
          entities: ["JournalEntry"],
        };
      }
      case "round_amount_manual_journal": {
        const entries = await manualEntries();
        const ids = entries.records.map(idOf);
        const lines: EntityRecord[] = [];
        let complete = entries.complete;
        const idSet = new Set(ids);
        for (let i = 0; i < ids.length; i += ID_CHUNK) {
          const chunk = ids.slice(i, i + ID_CHUNK);
          const part = await readVisible(
            view,
            tenantId,
            "JournalLine",
            [{ field: "journal_entry_id", op: "in", value: chunk }],
            (r) => idSet.has(idText(r["journal_entry_id"])),
            ceiling,
          );
          lines.push(...part.records);
          if (!part.complete) {
            complete = false;
            bounded.add("JournalLine");
            break;
          }
        }
        return {
          outcome: detectRoundAmountManualJournals(entries.records, lines, classOf),
          complete,
          entities: ["JournalEntry", "JournalLine"],
        };
      }
      case "overpaid_invoices":
      case "overpaid_bills": {
        const shape = OVERPAID_SHAPES[detector];
        const spec: PaymentSettlementSpec | null = paymentSettlementSpecOf(shape.entity);
        if (spec === null) throw new Error(`no settlement spec for ${shape.entity}`);
        const docs = await read(shape.entity, shape.entity, [], all);
        if (!docs.complete) bounded.add(shape.entity);
        const payments = await readAppliedPayments(view.storeFor(), tenantId, [spec], { ceiling });
        if (!payments.complete) bounded.add("Payment");
        return {
          outcome: detectOverpaidDocuments(shape, docs.records, payments.applied[0]!, classOf),
          complete: docs.complete && payments.complete,
          entities: [shape.entity, "Payment"],
        };
      }
      case "credit_notes_exceed_invoice": {
        const invoices = await read("Invoice", "Invoice", [], all);
        if (!invoices.complete) bounded.add("Invoice");
        return {
          outcome: detectCreditNotesExceedingInvoice(invoices.records, classOf),
          complete: invoices.complete,
          entities: ["Invoice"],
        };
      }
    }
  };
  const manualEntries = async (): Promise<EntityRead> => {
    const entries = await read(
      "JournalEntry:manual",
      "JournalEntry",
      [
        { field: "source", op: "eq", value: "manual" },
        { field: "state", op: "eq", value: "posted" },
      ],
      isPostedManual,
    );
    if (!entries.complete) bounded.add("JournalEntry");
    return entries;
  };

  for (const detector of runnable) {
    const base = { detector, description: UNUSUAL_ENTRY_DETECTOR_DESCRIPTIONS[detector] };
    const withheldIn = (entities: readonly string[]): number =>
      entities.reduce((n, e) => n + (view.tallies.get(e)?.withheld ?? 0), 0);
    try {
      const { outcome, complete, entities } = await run(detector);
      findings.push(...outcome.findings);
      reports.set(detector, {
        ...base,
        status: "ran",
        examined: outcome.examined,
        withheld: withheldIn(entities),
        unreadable: outcome.unreadable,
        complete,
        findings: outcome.findings.length,
      });
    } catch (err) {
      // One entity that cannot be read costs the detectors that read it, not the report. The cause
      // goes to the operator under the request id the caller holds; the body names the entity only.
      const entity = UNUSUAL_ENTRY_DETECTOR_INPUTS[detector][0]!.entity;
      reportHandlerFault(ctx.reportFault, {
        kind: "page_unreadable",
        operationId: UNUSUAL_ENTRIES_OPERATION_ID,
        entity,
        requestId,
        error: err,
      });
      reports.set(detector, { ...base, status: "read_failed", entity });
    }
  }

  const detectors = UNUSUAL_ENTRY_DETECTORS.map((d) => reports.get(d)!);
  const boundedList = [...bounded].sort();
  return {
    generatedAt: (ctx.clock?.now() ?? new Date()).toISOString(),
    ceiling,
    complete: boundedList.length === 0,
    bounded: boundedList,
    timezone: timezone?.kind === "ok" ? timezone.timezone : null,
    thresholds: {
      duplicateBillWindowDays: DUPLICATE_BILL_WINDOW_DAYS,
      businessHours: { start: BUSINESS_HOURS_START, end: BUSINESS_HOURS_END },
      weekendDays: WEEKEND_DAYS.map((d) => WEEKDAY_NAMES[d]!),
      largeRoundAmountMin: LARGE_ROUND_AMOUNT_MIN,
      roundAmountStep: ROUND_AMOUNT_STEP,
    },
    detectors,
    findings: findings.sort(
      (a, b) =>
        UNUSUAL_ENTRY_DETECTORS.indexOf(a.detector) - UNUSUAL_ENTRY_DETECTORS.indexOf(b.detector) ||
        (a.records[0]?.id ?? "").localeCompare(b.records[0]?.id ?? ""),
    ),
    notChecked: UNUSUAL_ENTRIES_NOT_CHECKED,
  };
}

/**
 * The codes these routes refuse with. Their own, rather than the shared `principal_names_no_person`
 * and `ai_unavailable` other routes answer: the API description keeps one schema component per
 * declared code and refuses the whole document when two routes declare one code with different
 * bodies, so a shared code declared from here would tie this route's description to every other
 * route's wording of it.
 */
export const UNUSUAL_ENTRIES_ROLE_REQUIRED = "unusual_entries_role_required";
export const UNUSUAL_ENTRIES_NO_PERSON = "unusual_entries_needs_person";
export const UNUSUAL_ENTRIES_AI_UNAVAILABLE = "unusual_entries_ai_unavailable";
/** Built by the narrator, which records the model call before answering and refuses when it cannot. */
export const UNUSUAL_ENTRIES_NARRATIVE_UNRECORDABLE = "unusual_entries_narrative_unrecordable";

/** The refusals the read route answers, for the API description (ADR-0471, ADR-0485). */
export const UNUSUAL_ENTRIES_REFUSALS: readonly OpenApiRouteRefusal[] = [
  {
    status: "403",
    code: UNUSUAL_ENTRIES_ROLE_REQUIRED,
    sentence: "the caller holds no role granted by --unusual-entries-role.",
  },
  {
    status: "403",
    code: UNUSUAL_ENTRIES_NO_PERSON,
    sentence:
      "the credential names no person; unusual entries are reviewed from a person's session.",
  },
];

/**
 * The narrative route's: the read route's, its own, and the guarded model call's that a declaration
 * can carry — the per-request ceiling (422) and an unpriced provider (503), answered through
 * `aiAssistRefusalOutput` (ADR-0559). The month (402) and a provider failure (502) are statuses no
 * declaration carries yet; the handler answers them all the same.
 */
export const UNUSUAL_ENTRIES_NARRATIVE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  ...UNUSUAL_ENTRIES_REFUSALS,
  {
    status: "400",
    code: "unusual_entries_request_invalid",
    sentence:
      "This route takes no body fields; `detail` names the unknown ones. Nothing was sent to a model.",
  },
  SHARED_AI_ROUTE_REFUSALS.requestCostCeiling,
  SHARED_AI_ROUTE_REFUSALS.providerUnpriced,
  {
    status: "503",
    code: UNUSUAL_ENTRIES_AI_UNAVAILABLE,
    sentence:
      "no AI provider is configured; the findings are served by GET /v1/meta/unusual-entries.",
  },
  {
    status: "503",
    code: UNUSUAL_ENTRIES_NARRATIVE_UNRECORDABLE,
    sentence: "the model call could not be recorded, so its narrative was not served.",
  },
];

type Admitted =
  | { readonly ok: true; readonly tenantId: string; readonly userId: string }
  | { readonly ok: false; readonly output: HandlerOutput };

function admit(
  ctx: UnusualEntriesContext,
  principal: Parameters<Handler>[0]["principal"],
): Admitted {
  const tenantId = principal?.tenantId ?? null;
  if (tenantId === null) return { ok: false, output: json(401, { error: "tenant_required" }) };
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  const held = [primaryRole, ...(secondaryRoles ?? [])];
  if (!held.some((r) => ctx.options.roles.has(r))) {
    return {
      ok: false,
      output: json(403, {
        error: UNUSUAL_ENTRIES_ROLE_REQUIRED,
        detail: "reviewing unusual entries needs a role granted by --unusual-entries-role",
      }),
    };
  }
  // A review is a person's act on their own reads; a shared credential names nobody whose reads these are.
  const userId = principalUserId(principal);
  if (userId === null) {
    return {
      ok: false,
      output: json(403, {
        error: UNUSUAL_ENTRIES_NO_PERSON,
        detail: "unusual entries are reviewed from a person's session, not a shared credential",
      }),
    };
  }
  return { ok: true, tenantId, userId };
}

/** What the scheduled scan asks for: one tenant, read through these roles' grants. */
export interface UnusualEntriesScanInput {
  readonly tenantId: string;
  /** Primary role first; must be non-empty, because authorization is the manifest's grants. */
  readonly roles: readonly string[];
  readonly requestId: string;
}

export type UnusualEntriesScan = (input: UnusualEntriesScanInput) => Promise<UnusualEntriesReport>;

/**
 * The same report background work runs (ADR-0500), with no person signed in.
 *
 * The route stays person-only: `admit` refuses a credential naming nobody, because the page answers
 * "what may *I* review". A scheduled scan answers a different question, "is there anything here for
 * somebody to review", so it reads through a `system` principal holding the roles the deployment's
 * jobs act as. What it produces must therefore leave the process only as a count: the person a
 * notice reaches may hold narrower grants, and opens the page to see their own share of it.
 *
 * `abacAttributes` is `null`, so a record-bearing obligation answers `undischargeable` and the rows
 * it guards are not read: a system actor has no attributes, and the denying direction is the safe one.
 */
export function buildUnusualEntriesScan(ctx: UnusualEntriesContext): UnusualEntriesScan {
  return async ({ tenantId, roles, requestId }) => {
    const [primary, ...secondary] = roles;
    if (primary === undefined) {
      throw new Error(
        "an unusual-entries scan needs at least one role: authorization is the manifest's grants",
      );
    }
    const principal: Principal = {
      kind: "system",
      tenantId: tenantId as Principal["tenantId"],
      userId: null,
      primaryRole: primary,
      secondaryRoles: secondary,
      abacAttributes: null,
      mfaProofAgeSeconds: null,
    };
    return buildUnusualEntriesReport(ctx, principal, tenantId, requestId);
  };
}

/** `GET /v1/meta/unusual-entries` — the deterministic report, no model involved. */
export function buildUnusualEntriesHandler(ctx: UnusualEntriesContext): Handler {
  return async ({ principal, request }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    const report = await buildUnusualEntriesReport(
      ctx,
      authPrincipal(principal, ctx.principalRoles),
      admitted.tenantId,
      request.id,
    );
    return { kind: "json", status: 200, headers: { "cache-control": "no-store" }, body: report };
  };
}

/**
 * `POST /v1/meta/unusual-entries/narrative` — the same report, recomputed from the store rather than
 * taken from the request (a caller-supplied finding would let anything be narrated as a finding), and
 * a plain-English summary of it written by the model. The summary is labelled as AI-written; the
 * findings beside it are the deterministic ones.
 */
export function buildUnusualEntriesNarrativeHandler(ctx: UnusualEntriesContext): Handler {
  return async ({ principal, request, parsedBody }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    if (parsedBody !== null && Object.keys(parsedBody).length > 0) {
      return json(400, {
        error: "unusual_entries_request_invalid",
        detail: `this route takes no body fields; unknown key(s): ${Object.keys(parsedBody).sort().join(", ")}`,
      });
    }
    const narrator = ctx.options.narrator;
    if (narrator === undefined) {
      return json(503, {
        error: UNUSUAL_ENTRIES_AI_UNAVAILABLE,
        detail:
          "no AI provider is configured, so no narrative can be written; the findings are at GET /v1/meta/unusual-entries",
      });
    }
    const report = await buildUnusualEntriesReport(
      ctx,
      authPrincipal(principal, ctx.principalRoles),
      admitted.tenantId,
      request.id,
    );
    // Nothing to summarise is not a reason to spend the tenant's budget.
    if (report.findings.length === 0) {
      return {
        kind: "json",
        status: 200,
        headers: { "cache-control": "no-store" },
        body: { ...report, narrative: null, narrativeSkipped: "no_findings" },
      };
    }
    const narration = await narrator({
      tenantId: admitted.tenantId,
      principalUserId: admitted.userId,
      report,
    });
    if (!narration.ok) return narration.output;
    return {
      kind: "json",
      status: 200,
      headers: { "cache-control": "no-store" },
      body: {
        ...report,
        narrative: {
          text: narration.text,
          aiWritten: true,
          provider: narration.providerLabel,
          model: narration.model,
        },
      },
    };
  };
}
