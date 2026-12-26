import type {
  Entity,
  EntityErasure,
  ErasureRetentionObligation,
  Field,
} from "@crossengin/types/meta-schema";
import { resolvedFields } from "../ddl/resolution.js";
import { dataSubjectEdges, dataSubjectIdentifiers } from "./data-subject.js";
import { ManifestValidationError } from "./errors.js";
import type { Manifest } from "./types.js";

/*
 * What a per-person GDPR Article 17 erasure does to each entity (ADR-0615).
 *
 * The declaration lives on the entity (`Entity.erasure`) and is checked here for what the manifest
 * alone can decide — ADR-0348's split: an author, `crossengin validate` and a reviewer approving an
 * Architect design all see a malformed declaration, where a deployment would otherwise discover it
 * the day somebody asks to be forgotten.
 *
 * Whether every entity an erasure *reaches* declares one is deliberately not a validation rule: an
 * authored manifest that declares nothing is a valid manifest whose erasures refuse by name, which is
 * the honest answer for a deployment that has not decided. The shipped packs are held to full coverage
 * by a test instead.
 */

/**
 * How one anonymised field is replaced. `null` for a field that is not required; a marker made from
 * the record's id for a required text or email field, so the record stays valid and a unique column
 * stays unique without anybody's data in it.
 */
export const ERASURE_REPLACEMENTS = ["null", "marker_text", "marker_email"] as const;
export type ErasureReplacement = (typeof ERASURE_REPLACEMENTS)[number];

/** The marker's own length: `erased-` and 12 hex characters. A shorter text column cannot hold it. */
export const ERASURE_MARKER_TEXT_LENGTH = 19;
/** The domain an email marker uses: `.invalid` is reserved by RFC 2606 and resolves nowhere. */
export const ERASURE_MARKER_EMAIL_DOMAIN = "erased.invalid";

/** The replacement a field takes, or the sentence that says why it cannot be anonymised. */
export function erasureReplacementFor(
  field: Field,
): ErasureReplacement | { readonly refused: string } {
  if (field.required !== true) return "null";
  switch (field.type.kind) {
    case "email":
      return "marker_email";
    case "long_text":
      return "marker_text";
    case "text": {
      const max = field.type.maxLength;
      if (max !== undefined && max < ERASURE_MARKER_TEXT_LENGTH) {
        return {
          refused: `is required text of at most ${max.toString()} characters, too short for the ${ERASURE_MARKER_TEXT_LENGTH.toString()}-character marker that replaces it`,
        };
      }
      return "marker_text";
    }
    default:
      return {
        refused:
          `is a required '${field.type.kind}' field, which has no neutral replacement; make it optional ` +
          `so anonymising clears it, or declare the entity delete or retain`,
      };
  }
}

/** The replacement value for a field given its kind and a per-record token of 12 hex characters. */
export function erasureReplacementValue(
  replacement: ErasureReplacement,
  token: string,
): string | null {
  switch (replacement) {
    case "null":
      return null;
    case "marker_text":
      return `erased-${token}`;
    case "marker_email":
      return `erased-${token}@${ERASURE_MARKER_EMAIL_DOMAIN}`;
  }
}

/**
 * The entities a per-person erasure acts on: every entity carrying a `dataSubject` identifier, and
 * every entity owned by one of those over a cascade relation, transitively — the export's `subject`
 * and `owned` relations (ADR-0488). Sorted, so a census over it is stable.
 */
export function subjectErasureEntities(manifest: Manifest): readonly string[] {
  const edges = dataSubjectEdges(manifest);
  const out = new Set<string>(dataSubjectIdentifiers(manifest).map((i) => i.entity));
  let frontier = [...out];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const edge of edges) {
      if (edge.kind !== "owned" || out.has(edge.entity) || !frontier.includes(edge.target))
        continue;
      out.add(edge.entity);
      next.push(edge.entity);
    }
    frontier = next;
  }
  return [...out].sort();
}

/**
 * Where a declaration contradicts its parent's: an entity owned over a cascade by one whose erasure
 * deletes it, while its own declaration keeps the record. The database would delete the child with
 * its parent whatever the child declared, so the declaration would be a promise nothing keeps.
 */
export interface ErasureCascadeConflict {
  readonly child: string;
  readonly field: string;
  readonly parent: string;
  readonly childAction: EntityErasure["action"];
}

export function erasureCascadeConflicts(manifest: Manifest): readonly ErasureCascadeConflict[] {
  const byName = new Map((manifest.entities ?? []).map((e) => [e.name, e] as const));
  const out: ErasureCascadeConflict[] = [];
  for (const edge of dataSubjectEdges(manifest)) {
    if (edge.kind !== "owned") continue;
    const parent = byName.get(edge.target)?.erasure;
    const child = byName.get(edge.entity)?.erasure;
    if (parent?.action === "delete" && child !== undefined && child.action !== "delete") {
      out.push({
        child: edge.entity,
        field: edge.field,
        parent: edge.target,
        childAction: child.action,
      });
    }
  }
  return out;
}

/**
 * How many years each retention obligation keeps a record (ADR-0621), or `null` when the obligation
 * states no fixed period. A record a person's erasure keeps under an obligation with a period is
 * scheduled for deletion when the period ends; one kept under `pharmacovigilance_records` (as long as
 * the medicine's marketing authorisation, and after) is kept until a person decides.
 *
 * Each figure is the obligation's own name, read as the law it names states it (see
 * `RETENTION_OBLIGATIONS` in `@crossengin/tenant-lifecycle` for the citations). A total map, so a new
 * obligation is a compile error here until somebody says how long it keeps a record.
 */
export const ERASURE_RETENTION_PERIOD_YEARS: Readonly<
  Record<ErasureRetentionObligation, number | null>
> = Object.freeze({
  tax_records_7y: 7,
  medical_records_10y: 10,
  audit_logs_3y: 3,
  financial_transactions_7y: 7,
  anti_money_laundering_5y: 5,
  ksa_vat_einvoices_6y: 6,
  uae_tax_records_5y: 5,
  egy_tax_records_5y: 5,
  pharmacovigilance_records: null,
});

/**
 * The extra year a scheduled deletion waits beyond the obligation's own period (ADR-0621).
 *
 * The period is counted from the erasure, which is the latest moment the platform can vouch for: it
 * does not know when a record's tax period, financial year or last treatment ended. Most obligations
 * run from the end of such a period, and a period that contains the erasure can end up to a year
 * after it (an annual tax year, a financial year). Counting from the erasure plus one year therefore
 * never deletes a record before the law allows for any period of a year or less; it may keep a record
 * for up to two years longer than strictly required, which is the safe direction.
 */
export const ERASURE_RETENTION_MARGIN_YEARS = 1;

/**
 * When a record kept under `obligation` by an erasure at `executedAt` may be deleted, or `null` when
 * the obligation has no fixed period. Calendar years in UTC: 29 February rolls to 1 March.
 */
export function erasureRetentionEndsAt(
  obligation: ErasureRetentionObligation,
  executedAt: string,
): string | null {
  const years = ERASURE_RETENTION_PERIOD_YEARS[obligation];
  if (years === null) return null;
  return erasureRetentionEndsAfter(years, executedAt);
}

/**
 * The deletion date for a record kept `years` from `executedAt`, plus the margin
 * ({@link ERASURE_RETENTION_MARGIN_YEARS}). `years` is the period in force for the company, which is
 * the statutory one or a longer one the company chose (ADR-0629); the caller has already checked it.
 */
export function erasureRetentionEndsAfter(years: number, executedAt: string): string {
  return addUtcYears(executedAt, years + ERASURE_RETENTION_MARGIN_YEARS, "erasure time");
}

function addUtcYears(from: string, years: number, what: string): string {
  const at = new Date(from);
  if (Number.isNaN(at.getTime())) throw new Error(`${what} is not an instant: ${from}`);
  const end = new Date(at.getTime());
  end.setUTCFullYear(end.getUTCFullYear() + years);
  return end.toISOString();
}

/** Whether a string names one of the retention obligations an erasure may keep a record under. */
export function isErasureRetentionObligation(o: string): o is ErasureRetentionObligation {
  return Object.prototype.hasOwnProperty.call(ERASURE_RETENTION_PERIOD_YEARS, o);
}

/**
 * How often a record kept under an obligation **with no fixed period** is put in front of a person
 * for review (ADR-0629), in years; `null` for an obligation that has a period, because that record is
 * deleted when the period ends instead.
 *
 * `pharmacovigilance_records` lasts as long as the medicine is marketed and for a period after its
 * authorisation ends, which the platform cannot know, so nothing may delete the record on a date. What
 * the platform can do is not let it be forgotten: once a year the pharmacovigilance officer is told
 * which records are still kept and decides whether the obligation still holds. One year is a
 * judgement — the yearly cadence of a periodic safety report review — and not a figure the law
 * states. The two maps are complements: every obligation has exactly one of a period or a review
 * interval, which a test holds.
 */
export const ERASURE_RETENTION_REVIEW_INTERVAL_YEARS: Readonly<
  Record<ErasureRetentionObligation, number | null>
> = Object.freeze({
  tax_records_7y: null,
  medical_records_10y: null,
  audit_logs_3y: null,
  financial_transactions_7y: null,
  anti_money_laundering_5y: null,
  ksa_vat_einvoices_6y: null,
  uae_tax_records_5y: null,
  egy_tax_records_5y: null,
  pharmacovigilance_records: 1,
});

/** When a record kept under `obligation` is next due for review after `from`, or `null` (a period applies). */
export function erasureReviewDueAfter(
  obligation: ErasureRetentionObligation,
  from: string,
): string | null {
  const years = ERASURE_RETENTION_REVIEW_INTERVAL_YEARS[obligation];
  if (years === null) return null;
  return addUtcYears(from, years, "review time");
}

/**
 * The shortest review interval a company may set (ADR-0638), in months. No law states a floor for how
 * often a record kept under an obligation with no fixed end is looked at — the kernel's one year is a
 * judgement — and a shorter interval only means more reminders, which is the safe direction. One
 * month is the floor because the sweep runs at most hourly and a review notice per record per day
 * would bury the officer it is meant to reach.
 */
export const ERASURE_REVIEW_INTERVAL_MIN_MONTHS = 1;

/**
 * The longest review interval a company may set (ADR-0638), in months. Not a legal figure: a longer
 * interval lets a record kept without an end go unlooked-at for longer, and three years is a bound so
 * a company cannot set a review it will in practice never meet.
 */
export const ERASURE_REVIEW_INTERVAL_MAX_MONTHS = 36;

/**
 * Why a company may not review records kept under `obligation` every `months` months, or `null` when
 * it may (ADR-0638). Only an obligation with no fixed period is reviewed; one with a period is deleted
 * when the period ends, and its period is set instead.
 */
export function erasureReviewIntervalRefusal(obligation: string, months: unknown): string | null {
  if (!isErasureRetentionObligation(obligation)) {
    return `'${obligation}' is not a retention obligation; the obligations are ${Object.keys(ERASURE_RETENTION_PERIOD_YEARS).join(", ")}`;
  }
  if (ERASURE_RETENTION_REVIEW_INTERVAL_YEARS[obligation] === null) {
    return `${obligation} has a fixed period, so its records are deleted when it ends rather than reviewed; set its period instead`;
  }
  if (typeof months !== "number" || !Number.isInteger(months)) {
    return "months must be a whole number of months";
  }
  if (months < ERASURE_REVIEW_INTERVAL_MIN_MONTHS) {
    return `a review interval is at least ${ERASURE_REVIEW_INTERVAL_MIN_MONTHS.toString()} month`;
  }
  if (months > ERASURE_REVIEW_INTERVAL_MAX_MONTHS) {
    return `a review interval is at most ${ERASURE_REVIEW_INTERVAL_MAX_MONTHS.toString()} months`;
  }
  return null;
}

/**
 * When a record is next due for review `months` after `from` (ADR-0638), for a company that set its
 * own interval. Calendar months in UTC: a day the target month lacks rolls into the next month (31
 * January plus one month is 3 March), which puts the review a few days later, never earlier.
 */
export function erasureReviewDueAfterMonths(months: number, from: string): string {
  if (!Number.isInteger(months) || months < 1) {
    throw new Error(`a review interval is a positive whole number of months: ${String(months)}`);
  }
  const at = new Date(from);
  if (Number.isNaN(at.getTime())) throw new Error(`review time is not an instant: ${from}`);
  const next = new Date(at.getTime());
  next.setUTCMonth(next.getUTCMonth() + months);
  return next.toISOString();
}

/**
 * The longest period a company may set for an obligation (ADR-0629). Not a legal figure: a bound so a
 * typing slip (700 for 7) is refused rather than keeping a person's data for centuries.
 */
export const ERASURE_RETENTION_MAX_YEARS = 50;

/**
 * Why a company may not keep records under `obligation` for `years`, or `null` when it may
 * (ADR-0629). A company may **lengthen** an obligation's period — a business that keeps tax records
 * for ten years where the law asks seven — and never shorten it below the period the obligation's own
 * name states, because a shorter period would delete a record the law still requires kept. An
 * obligation with no fixed period (pharmacovigilance) has nothing to lengthen and is reviewed instead.
 */
export function erasureRetentionPeriodRefusal(obligation: string, years: unknown): string | null {
  if (!isErasureRetentionObligation(obligation)) {
    return `'${obligation}' is not a retention obligation; the obligations are ${Object.keys(ERASURE_RETENTION_PERIOD_YEARS).join(", ")}`;
  }
  const statutory = ERASURE_RETENTION_PERIOD_YEARS[obligation];
  if (statutory === null) {
    return `${obligation} has no fixed period (it lasts as long as the obligation holds), so there is no period to lengthen; its records are put up for review every ${String(ERASURE_RETENTION_REVIEW_INTERVAL_YEARS[obligation])} year(s) instead`;
  }
  if (typeof years !== "number" || !Number.isInteger(years)) {
    return "years must be a whole number of years";
  }
  if (years < statutory) {
    return `${obligation} keeps a record for at least ${statutory.toString()} years, and a company may lengthen that but not shorten it`;
  }
  if (years > ERASURE_RETENTION_MAX_YEARS) {
    return `at most ${ERASURE_RETENTION_MAX_YEARS.toString()} years may be set`;
  }
  return null;
}

/**
 * Every declaration's shape against the entity it sits on. Throws the first problem, as every other
 * rule in `validateManifest` does.
 */
export function validateErasureDeclarations(manifest: Manifest): void {
  const traits = manifest.traits ?? [];
  for (const [t, trait] of traits.entries()) {
    for (const [j, field] of trait.fields.entries()) {
      checkFieldErasure(`traits[${t}].fields[${j}].erasure`, `trait ${trait.name}`, field);
    }
  }
  const identifierFields = new Map<string, Set<string>>();
  for (const id of dataSubjectIdentifiers(manifest)) {
    const set = identifierFields.get(id.entity) ?? new Set<string>();
    set.add(id.field);
    identifierFields.set(id.entity, set);
  }
  for (const [i, entity] of (manifest.entities ?? []).entries()) {
    for (const [j, field] of entity.fields.entries()) {
      checkFieldErasure(`entities[${i}].fields[${j}].erasure`, entity.name, field);
    }
    const erasure = entity.erasure;
    if (erasure === undefined) continue;
    const path = `entities[${i}].erasure`;
    const fail = (detail: string): never => {
      throw new ManifestValidationError(path, `entity '${entity.name}' erasure: ${detail}`);
    };
    if (erasure.reason.trim().length === 0) fail("reason must say why, in one line");
    switch (erasure.action) {
      case "retain":
        if (erasure.obligation === undefined) {
          fail(
            "retain keeps a person's data after they asked for it to be erased, which needs a named legal obligation (Art. 17(3)(b))",
          );
        }
        if (erasure.anonymiseFields !== undefined)
          fail("anonymiseFields is for anonymise; retain keeps the record untouched");
        break;
      case "delete":
        if (erasure.obligation !== undefined)
          fail("a deleted record keeps nothing, so it names no obligation");
        if (erasure.anonymiseFields !== undefined)
          fail("anonymiseFields is for anonymise; delete removes the record");
        break;
      case "anonymise":
        checkAnonymiseFields(
          entity,
          erasure,
          resolvedFields(entity, traits),
          identifierFields.get(entity.name),
          fail,
        );
        break;
    }
  }
  const conflict = erasureCascadeConflicts(manifest)[0];
  if (conflict !== undefined) {
    const index = (manifest.entities ?? []).findIndex((e) => e.name === conflict.child);
    throw new ManifestValidationError(
      `entities[${index}].erasure`,
      `entity '${conflict.child}' erasure: declares ${conflict.childAction}, but it is owned by '${conflict.parent}'` +
        ` over a cascade (${conflict.child}.${conflict.field}) and '${conflict.parent}' declares delete, so its` +
        ` records go with their parent; declare delete, or change the parent's declaration`,
    );
  }
}

/** A field's `erasure: "clear"` must sit on an optional reference, which is what clearing can empty. */
function checkFieldErasure(path: string, owner: string, field: Field): void {
  if (field.erasure === undefined) return;
  if (field.type.kind !== "reference") {
    throw new ManifestValidationError(
      path,
      `field '${owner}.${field.name}' erasure: clear empties a reference to an erased person's record, and this field is a '${field.type.kind}', not a reference`,
    );
  }
  if (field.required === true) {
    throw new ManifestValidationError(
      path,
      `field '${owner}.${field.name}' erasure: clear sets the reference to null, which a required field cannot hold; make it optional or remove the declaration`,
    );
  }
}

function checkAnonymiseFields(
  entity: Entity,
  erasure: EntityErasure,
  fields: readonly Field[],
  identifiers: ReadonlySet<string> | undefined,
  fail: (detail: string) => never,
): void {
  const listed = erasure.anonymiseFields;
  if (listed === undefined) {
    fail("anonymise names the fields it replaces in anonymiseFields");
    return;
  }
  const byName = new Map(fields.map((f) => [f.name, f] as const));
  const seen = new Set<string>();
  for (const name of listed) {
    if (seen.has(name)) fail(`anonymiseFields names '${name}' twice`);
    seen.add(name);
    const field = byName.get(name);
    if (field === undefined)
      fail(`anonymiseFields names '${name}', which is not a field of ${entity.name}`);
    else {
      const replacement = erasureReplacementFor(field);
      if (typeof replacement !== "string") fail(`field '${name}' ${replacement.refused}`);
    }
  }
  const missing = [...(identifiers ?? [])].filter((f) => !seen.has(f)).sort();
  if (missing.length > 0) {
    fail(
      `anonymise keeps the record, so it must replace every dataSubject identifier on it, or the person` +
        ` stays findable by the very value that found them; add ${missing.join(", ")} to anonymiseFields`,
    );
  }
}
