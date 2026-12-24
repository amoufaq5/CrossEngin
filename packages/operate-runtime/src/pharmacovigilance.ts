import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";

import type { EffectStamp } from "./write-surface.js";
import type { EntityRecord, EntityStore, ListFilter } from "./store.js";
import type { WriteEffect, WriteEffectInput } from "./write-effects.js";
import type { WriteGuard, WriteGuardBlock, WriteGuardInput } from "./write-guards.js";

/**
 * Pharmacovigilance over `pack-erp-pharma`'s safety cases (ADR-0544): when each report is due, and
 * the rules that make the record one a regulator can rely on.
 *
 * **Deadlines** are calendar days from a clock start, which is the case's day zero for the initial
 * report and a significant follow-up's receipt for a follow-up report:
 *
 * - **SFDA** (GVP v4.1, VI.C.3): serious, expected or not — 15; non-serious unexpected — 15;
 *   non-serious expected — 90; product quality — "immediately (within 1 day)"; lack of efficacy — 15.
 * - **UAE EDE** (EDE Resolution No. 27 of 2026, the GVP guideline for medical products, as summarised
 *   by Clyde & Co; the text itself was not retrieved): serious — an initial report within 5 days and a
 *   final one within 15; non-serious — 90. The due date here is the initial report's.
 * - **Egypt EDA** (GVP v3, 2026, §6.2.2.2): serious — 15; non-serious — 90.
 * - **Any other authority**: ICH E2D's expedited 15 for serious, 90 for non-serious.
 *
 * An expectedness nobody has assessed is read as unexpected, the shorter deadline. To the marketing
 * authorisation holder the deadline is the safety data exchange agreement's, and it may not be longer
 * than the authority deadline it serves: the MAH's clock started when the distributor heard (SFDA
 * VI.B.6, EDA §6.2.2.2 — "any personnel of the MAH, including medical representatives and
 * contractors").
 *
 * **Lateness is recorded, never refused.** A submission marked submitted after its due date needs a
 * reason and is stamped late — the opposite of a schema that makes a late fact unstorable.
 */

export const PV_ENTITY = Object.freeze({
  case: "SafetyCase",
  followUp: "SafetyCaseFollowUp",
  submission: "SafetyCaseSubmission",
} as const);

export const PV_REFUSAL_STATUS = Object.freeze({
  pv_day_zero_in_future: 422,
  pv_date_invalid: 422,
  pv_patient_identity_not_recorded: 422,
  pv_lot_product_mismatch: 422,
  pv_case_locked: 409,
  pv_case_invalid: 409,
  pv_minimum_criteria_unmet: 422,
  pv_four_eyes: 422,
  pv_actor_unattributed: 422,
  pv_no_submission_planned: 409,
  pv_submissions_outstanding: 409,
  pv_reopen_needs_follow_up: 409,
  pv_recall_needs_quality_complaint: 422,
  pv_recall_needs_lot: 422,
  pv_recall_class_required: 422,
  pv_recall_already_raised: 409,
  pv_follow_up_mismatch: 422,
  pv_follow_up_locked: 409,
  pv_recipient_incomplete: 422,
  pv_exchange_days_exceed_authority: 422,
  pv_submission_duplicate: 409,
  pv_submission_locked: 409,
  pv_case_not_reviewed: 409,
  pv_submitted_on_required: 422,
  pv_late_reason_required: 422,
  pv_cancel_reason_required: 422,
} as const);

export type PvRefusal = keyof typeof PV_REFUSAL_STATUS;

function refuse(
  code: PvRefusal,
  detail: string,
  facts?: Readonly<Record<string, unknown>>,
): WriteGuardBlock {
  return facts === undefined
    ? { status: PV_REFUSAL_STATUS[code], error: code, detail }
    : { status: PV_REFUSAL_STATUS[code], error: code, detail, facts };
}

/** The fields the rules read; a manifest lacking one is not wired over it. */
export const PHARMACOVIGILANCE_REQUIREMENTS = Object.freeze({
  SafetyCase: [
    "case_number",
    "case_kind",
    "day_zero",
    "country_of_occurrence",
    "reporter_qualification",
    "reporter_is_patient",
    "reporter_name",
    "reporter_contact",
    "patient_sex",
    "patient_age_group",
    "pharma_product_id",
    "pharma_lot_id",
    "event_description",
    "results_in_death",
    "life_threatening",
    "hospitalisation",
    "disability",
    "congenital_anomaly",
    "other_medically_important",
    "expectedness",
    "quality_assessment",
    "proposed_recall_class",
    "triaged_by",
    "reviewed_by",
    "recall_id",
    "state",
  ],
  SafetyCaseFollowUp: ["case_id", "received_on", "significant"],
  SafetyCaseSubmission: [
    "case_id",
    "follow_up_id",
    "recipient_kind",
    "authority",
    "mah_name",
    "exchange_agreement_days",
    "clock_start_on",
    "due_on",
    "deadline_basis",
    "submitted_on",
    "submitted_late",
    "late_reason",
    "cancel_reason",
    "state",
  ],
  PharmaLot: ["pharma_product_id"],
  Recall: ["recall_number", "recall_class", "depth", "reason", "state"],
  RecallLot: ["recall_id", "pharma_lot_id"],
} satisfies Record<string, readonly string[]>);

export function pharmacovigilanceWired(manifest: Manifest): boolean {
  const fieldsOf = new Map<string, Set<string>>();
  for (const e of manifest.entities ?? []) {
    fieldsOf.set(e.name, new Set(resolvedFields(e, manifest.traits ?? []).map((f) => f.name)));
  }
  return Object.entries(PHARMACOVIGILANCE_REQUIREMENTS).every(([entity, fields]) => {
    const present = fieldsOf.get(entity);
    return present !== undefined && (fields as readonly string[]).every((f) => present.has(f));
  });
}

/** The fields the effects below stamp: server-owned, refused from a client body (ADR-0421). */
export const PV_EFFECT_STAMPS: readonly EffectStamp[] = Object.freeze([
  { entity: PV_ENTITY.case, field: "triaged_by" },
  { entity: PV_ENTITY.case, field: "reviewed_by" },
  { entity: PV_ENTITY.case, field: "recall_id" },
  { entity: PV_ENTITY.submission, field: "clock_start_on" },
  { entity: PV_ENTITY.submission, field: "due_on" },
  { entity: PV_ENTITY.submission, field: "deadline_basis" },
  { entity: PV_ENTITY.submission, field: "submitted_late" },
]);

// ---- deadlines ----------------------------------------------------------------------------------

export type PvAuthority = "sfda" | "ede" | "eda" | "other";

/** The authority a case occurring in a country reports to, for the markets this pack serves first. */
export const PV_COUNTRY_AUTHORITY: Readonly<Record<string, PvAuthority>> = Object.freeze({
  SA: "sfda",
  AE: "ede",
  EG: "eda",
});

export function authorityForCountry(country: string | null): PvAuthority {
  return (country !== null ? PV_COUNTRY_AUTHORITY[country.toUpperCase()] : undefined) ?? "other";
}

export interface PvCaseFacts {
  readonly caseKind: string;
  readonly serious: boolean;
  readonly expectedness: string;
}

export interface PvDeadline {
  readonly days: number;
  readonly basis: string;
}

const SERIOUSNESS_FIELDS = [
  "results_in_death",
  "life_threatening",
  "hospitalisation",
  "disability",
  "congenital_anomaly",
  "other_medically_important",
] as const;

export function isSeriousCase(c: EntityRecord): boolean {
  return SERIOUSNESS_FIELDS.some((f) => c[f] === true);
}

export function caseFacts(c: EntityRecord): PvCaseFacts {
  return {
    caseKind: text(c, "case_kind") ?? "adverse_event",
    serious: isSeriousCase(c),
    expectedness: text(c, "expectedness") ?? "unknown",
  };
}

const QUALITY_KINDS: ReadonlySet<string> = new Set([
  "quality_complaint",
  "adverse_event_with_quality_defect",
]);

/** Whether a case reports a product quality defect, which the recall flow and SFDA's one day read. */
export function isQualityCase(caseKind: string): boolean {
  return QUALITY_KINDS.has(caseKind);
}

/** The deadline an authority sets for a case, in calendar days from the clock's start. */
export function authorityDeadline(authority: PvAuthority, facts: PvCaseFacts): PvDeadline {
  const expected = facts.expectedness === "expected";
  switch (authority) {
    case "sfda":
      if (isQualityCase(facts.caseKind))
        return {
          days: 1,
          basis: "SFDA GVP v4.1 VI.C.3: product quality — immediately (within 1 day)",
        };
      if (facts.caseKind === "lack_of_efficacy")
        return { days: 15, basis: "SFDA GVP v4.1 VI.C.3: lack of efficacy — 15 days" };
      if (facts.serious) return { days: 15, basis: "SFDA GVP v4.1 VI.C.3: serious — 15 days" };
      return expected
        ? { days: 90, basis: "SFDA GVP v4.1 VI.C.3: non-serious expected — 90 days" }
        : {
            days: 15,
            basis: "SFDA GVP v4.1 VI.C.3: non-serious unexpected (or not assessed) — 15 days",
          };
    case "ede":
      return facts.serious || isQualityCase(facts.caseKind)
        ? {
            days: 5,
            basis:
              "EDE Resolution 27/2026 GVP: serious — initial report within 5 days, final within 15",
          }
        : { days: 90, basis: "EDE Resolution 27/2026 GVP: non-serious — 90 days" };
    case "eda":
      return facts.serious || isQualityCase(facts.caseKind)
        ? { days: 15, basis: "EDA GVP v3 (2026) §6.2.2.2: serious — 15 calendar days" }
        : { days: 90, basis: "EDA GVP v3 (2026) §6.2.2.2: non-serious — 90 calendar days" };
    case "other":
      return facts.serious || isQualityCase(facts.caseKind)
        ? { days: 15, basis: "ICH E2D: expedited — 15 calendar days" }
        : { days: 90, basis: "non-serious — 90 calendar days" };
  }
}

export interface PvSubmissionDeadlineInput {
  readonly recipientKind: string;
  readonly authority: string | null;
  readonly exchangeAgreementDays: number | null;
  readonly countryOfOccurrence: string | null;
  readonly facts: PvCaseFacts;
}

/**
 * A submission's deadline, or null when the submission does not say enough to have one (an MAH
 * submission without its agreement's days; an authority submission naming no authority).
 */
export function submissionDeadline(input: PvSubmissionDeadlineInput): PvDeadline | null {
  if (input.recipientKind === "authority") {
    if (input.authority === null || !isAuthority(input.authority)) return null;
    return authorityDeadline(input.authority, input.facts);
  }
  if (input.exchangeAgreementDays === null) return null;
  return {
    days: input.exchangeAgreementDays,
    basis: `safety data exchange agreement with the marketing authorisation holder — ${input.exchangeAgreementDays.toString()} calendar days`,
  };
}

/** The deadline a case faces before anything is planned: its country's authority's. */
export function unplannedCaseDeadline(c: EntityRecord): PvDeadline {
  return authorityDeadline(authorityForCountry(text(c, "country_of_occurrence")), caseFacts(c));
}

function isAuthority(v: string): v is PvAuthority {
  return v === "sfda" || v === "ede" || v === "eda" || v === "other";
}

export const PV_DUE_SOON_DAYS = 2;

export type PvDeadlineStanding = "overdue" | "due_soon" | "pending";

/** Where a due date stands on a day: past due, due within two days (today included), or later. */
export function deadlineStanding(
  dueOn: string,
  today: string,
  soonDays = PV_DUE_SOON_DAYS,
): PvDeadlineStanding {
  if (dueOn < today) return "overdue";
  if (dueOn <= pvAddDays(today, soonDays)) return "due_soon";
  return "pending";
}

// ---- readers ------------------------------------------------------------------------------------

export interface PharmacovigilanceConfig {
  readonly clock?: { now(): Date };
}

function text(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function day(v: unknown): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
  return v.slice(0, 10);
}

function int(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) ? n : null;
}

function todayOf(config: PharmacovigilanceConfig): string {
  return (config.clock?.now() ?? new Date()).toISOString().slice(0, 10);
}

export function pvAddDays(isoDay: string, days: number): string {
  const d = new Date(`${isoDay}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function all(
  store: EntityStore,
  tenantId: string,
  entity: string,
  filters: readonly ListFilter[],
): Promise<EntityRecord[]> {
  const out: EntityRecord[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 100; pages++) {
    const page = await store.listPage(tenantId, entity, { limit: 200, cursor, sort: [], filters });
    out.push(...page.records);
    if (page.nextCursor === null || page.nextCursor === cursor) return out;
    cursor = page.nextCursor;
  }
  return out;
}

const eq = (field: string, value: string): ListFilter => ({ field, op: "eq", value });

async function get(
  store: EntityStore,
  tenantId: string,
  entity: string,
  id: string | null,
): Promise<EntityRecord | null> {
  return id === null ? null : store.get(tenantId, entity, id);
}

/** The submissions of a case that still count: every one not cancelled. */
async function liveSubmissions(
  store: EntityStore,
  tenantId: string,
  caseId: string,
): Promise<EntityRecord[]> {
  return (await all(store, tenantId, PV_ENTITY.submission, [eq("case_id", caseId)])).filter(
    (s) => text(s, "state") !== "cancelled",
  );
}

// ---- the case -----------------------------------------------------------------------------------

/** The fields that make up what is reported. Changed only before the second person's review. */
export const PV_CASE_CONTENT_FIELDS = [
  "case_kind",
  "day_zero",
  "received_via",
  "country_of_occurrence",
  "reporter_qualification",
  "reporter_is_patient",
  "reporter_name",
  "reporter_contact",
  "reporter_country",
  "patient_sex",
  "patient_age_group",
  "pharma_product_id",
  "pharma_lot_id",
  "reported_lot_number",
  "event_description",
  "narrative",
  "event_onset_on",
  "meddra_version",
  "meddra_llt_code",
  ...SERIOUSNESS_FIELDS,
  "expectedness",
  "outcome",
] as const;

const LOCKED_CASE_STATES: ReadonlySet<string> = new Set([
  "reviewed",
  "submitted",
  "closed",
  "invalid",
]);

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** What an E2B(R3) ICSR needs that this case lacks; empty when it meets the minimum criteria. */
export function missingMinimumCriteria(c: EntityRecord): string[] {
  const missing: string[] = [];
  if (text(c, "event_description") === null) missing.push("event_description");
  if (text(c, "pharma_product_id") === null) missing.push("pharma_product_id");
  if (text(c, "reporter_qualification") === null) missing.push("reporter_qualification");
  // A quality complaint with no adverse event has no patient; an ICSR does (SFDA GVP VI.B.2: initials,
  // id, date of birth, age, age group or gender — this case records only the last two).
  if ((text(c, "case_kind") ?? "") !== "quality_complaint") {
    const sex = text(c, "patient_sex");
    const age = text(c, "patient_age_group");
    if ((sex === null || sex === "unknown") && (age === null || age === "unknown"))
      missing.push("patient_sex_or_age_group");
  }
  return missing;
}

function fourEyes(
  input: WriteGuardInput,
  forbidden: readonly (string | null)[],
  act: string,
): WriteGuardBlock | null {
  const actor = text(input.after, "updated_by");
  if (actor === null) {
    return refuse(
      "pv_actor_unattributed",
      `${act} must be done by a named person, so that it can be shown to be a second person`,
    );
  }
  if (forbidden.some((f) => f !== null && f === actor)) {
    return refuse(
      "pv_four_eyes",
      `${act} must be done by someone other than whoever entered, triaged or last changed the case`,
    );
  }
  return null;
}

function caseGuard(config: PharmacovigilanceConfig): WriteGuard {
  return async (input) => {
    if (input.entity !== PV_ENTITY.case || input.operation === "delete") return null;
    const a = input.after;
    const b = input.before;
    const today = todayOf(config);

    if (input.operation === "create" || input.operation === "update") {
      if (b !== null && LOCKED_CASE_STATES.has(text(b, "state") ?? "")) {
        const changed = PV_CASE_CONTENT_FIELDS.filter((f) => !same(a[f], b[f]));
        if (text(b, "state") === "invalid" || changed.length > 0) {
          return refuse(
            "pv_case_locked",
            text(b, "state") === "invalid"
              ? "a case found not to be valid is kept as it was"
              : "a reviewed case's reported content is fixed; record new information as a follow-up and reopen the case",
            { fields: changed },
          );
        }
      }
      const dayZero = day(a["day_zero"]);
      if (dayZero !== null && dayZero > today)
        return refuse(
          "pv_day_zero_in_future",
          "day zero is the day the report was first received, which cannot be after today",
        );
      const onset = day(a["event_onset_on"]);
      if (onset !== null && onset > today)
        return refuse("pv_date_invalid", "the event cannot have started after today");
      if (
        a["reporter_is_patient"] === true &&
        (text(a, "reporter_name") !== null || text(a, "reporter_contact") !== null)
      ) {
        return refuse(
          "pv_patient_identity_not_recorded",
          "a reporter who is the patient is recorded by qualification and country only: their name or contact would identify the patient",
        );
      }
      const lotId = text(a, "pharma_lot_id");
      if (
        lotId !== null &&
        (b === null ||
          lotId !== text(b, "pharma_lot_id") ||
          text(a, "pharma_product_id") !== text(b, "pharma_product_id"))
      ) {
        const lot = await get(input.store, input.tenantId, "PharmaLot", lotId);
        if (lot !== null && text(lot, "pharma_product_id") !== text(a, "pharma_product_id")) {
          return refuse(
            "pv_lot_product_mismatch",
            "the batch named is not a batch of the product named",
          );
        }
      }
      const assessment = text(a, "quality_assessment");
      if (
        b !== null &&
        text(b, "recall_id") !== null &&
        assessment !== "recall_required" &&
        text(b, "quality_assessment") === "recall_required"
      ) {
        return refuse(
          "pv_recall_already_raised",
          "a recall has been raised from this case; decide it on the recall itself",
        );
      }
      if (
        assessment === "recall_required" &&
        (b === null || text(b, "quality_assessment") !== "recall_required")
      ) {
        if (!isQualityCase(text(a, "case_kind") ?? ""))
          return refuse(
            "pv_recall_needs_quality_complaint",
            "only a case reporting a quality defect raises a recall",
          );
        if (lotId === null)
          return refuse(
            "pv_recall_needs_lot",
            "name the batch (pharma_lot_id) the defect is in before requiring a recall",
          );
        if (text(a, "proposed_recall_class") === null)
          return refuse(
            "pv_recall_class_required",
            "set the proposed recall class before requiring a recall",
          );
        if (text(b, "state") === "invalid")
          return refuse("pv_case_invalid", "a case found not to be valid raises nothing");
      }
      return null;
    }

    // transitions
    if (b === null) return null;
    const to = text(a, "state");
    const id = input.id;
    if (to === "triaged" && text(b, "state") === "received") {
      const missing = missingMinimumCriteria(a);
      if (missing.length > 0) {
        return refuse(
          "pv_minimum_criteria_unmet",
          "the case does not yet hold the minimum information for a report; invalidate it or complete it",
          { missing },
        );
      }
      return null;
    }
    if (to === "reviewed" && id !== null) {
      const eyes = fourEyes(
        input,
        [text(b, "created_by"), text(b, "triaged_by"), text(b, "updated_by")],
        "Reviewing a safety case",
      );
      if (eyes !== null) return eyes;
      if ((await liveSubmissions(input.store, input.tenantId, id)).length === 0) {
        return refuse(
          "pv_no_submission_planned",
          "plan the case's submissions (to the marketing authorisation holder, the authority, or both) before reviewing it",
        );
      }
      return null;
    }
    if (to === "submitted" && id !== null) {
      const live = await liveSubmissions(input.store, input.tenantId, id);
      const outstanding = live.filter((s) => text(s, "state") === "due").map((s) => s["id"]);
      if (live.length === 0 || outstanding.length > 0) {
        return refuse(
          "pv_submissions_outstanding",
          "every planned submission must be submitted before the case is",
          { outstanding },
        );
      }
      return null;
    }
    if (
      to === "triaged" &&
      (text(b, "state") === "submitted" || text(b, "state") === "closed") &&
      id !== null
    ) {
      const followUps = (
        await all(input.store, input.tenantId, PV_ENTITY.followUp, [eq("case_id", id)])
      ).filter((f) => f["significant"] === true);
      const covered = new Set(
        (await liveSubmissions(input.store, input.tenantId, id)).map((s) =>
          text(s, "follow_up_id"),
        ),
      );
      if (!followUps.some((f) => !covered.has(text(f, "id")))) {
        return refuse(
          "pv_reopen_needs_follow_up",
          "a case is reopened for a significant follow-up that no submission yet carries; record the follow-up first",
        );
      }
      return null;
    }
    return null;
  };
}

// ---- follow-ups -----------------------------------------------------------------------------------

function followUpGuard(config: PharmacovigilanceConfig): WriteGuard {
  return async (input) => {
    if (
      input.entity !== PV_ENTITY.followUp ||
      input.operation === "delete" ||
      input.operation === "transition"
    )
      return null;
    const a = input.after;
    const c = await get(input.store, input.tenantId, PV_ENTITY.case, text(a, "case_id"));
    if (c === null) return null;
    if (text(c, "state") === "invalid")
      return refuse("pv_case_invalid", "a case found not to be valid takes no follow-up");
    if (input.before !== null && text(input.before, "case_id") !== text(a, "case_id")) {
      return refuse("pv_follow_up_mismatch", "a follow-up stays with the case it was recorded for");
    }
    const received = day(a["received_on"]);
    const dayZero = day(c["day_zero"]);
    if (
      received !== null &&
      (received > todayOf(config) || (dayZero !== null && received < dayZero))
    ) {
      return refuse(
        "pv_date_invalid",
        "a follow-up is received on or after the case's day zero, and not after today",
      );
    }
    if (input.before !== null && input.id !== null) {
      const carried = (
        await liveSubmissions(input.store, input.tenantId, text(c, "id") ?? "")
      ).some((s) => text(s, "follow_up_id") === input.id);
      if (carried)
        return refuse(
          "pv_follow_up_locked",
          "a follow-up a submission carries is fixed; record a further follow-up instead",
        );
    }
    return null;
  };
}

// ---- submissions --------------------------------------------------------------------------------

/** What a submission may still change once it is submitted. */
const AFTER_SUBMISSION_FIELDS: ReadonlySet<string> = new Set([
  "acknowledged_on",
  "acknowledgement_reference",
  "updated_at",
  "updated_by",
]);

function submissionGuard(config: PharmacovigilanceConfig): WriteGuard {
  return async (input) => {
    if (input.entity !== PV_ENTITY.submission || input.operation === "delete") return null;
    const a = input.after;
    const b = input.before;
    const today = todayOf(config);
    const c = await get(input.store, input.tenantId, PV_ENTITY.case, text(a, "case_id"));

    if (input.operation === "create" || input.operation === "update") {
      if (b !== null) {
        const state = text(b, "state") ?? "due";
        if (state !== "due") {
          const changed = Object.keys(a).filter(
            (k) => !AFTER_SUBMISSION_FIELDS.has(k) && !same(a[k], b[k]),
          );
          if (state !== "submitted" || changed.length > 0) {
            return refuse(
              "pv_submission_locked",
              "a submitted, acknowledged or cancelled submission is fixed; only its acknowledgement may be recorded",
              { fields: changed },
            );
          }
          return null;
        }
        if (text(b, "case_id") !== text(a, "case_id"))
          return refuse("pv_follow_up_mismatch", "a submission stays with its case");
      }
      if (c === null) return null;
      if (b === null && (text(c, "state") === "invalid" || text(c, "state") === "closed")) {
        return refuse("pv_case_invalid", "a submission is planned for an open case");
      }
      const followUpId = text(a, "follow_up_id");
      if (followUpId !== null) {
        const f = await get(input.store, input.tenantId, PV_ENTITY.followUp, followUpId);
        if (f !== null && text(f, "case_id") !== text(c, "id"))
          return refuse("pv_follow_up_mismatch", "the follow-up named belongs to another case");
      }
      const kind = text(a, "recipient_kind");
      const facts = caseFacts(c);
      if (kind === "authority") {
        if (text(a, "authority") === null)
          return refuse(
            "pv_recipient_incomplete",
            "name the authority a submission to an authority goes to",
          );
      } else if (kind === "marketing_authorisation_holder") {
        const days = int(a["exchange_agreement_days"]);
        if (text(a, "mah_name") === null || days === null) {
          return refuse(
            "pv_recipient_incomplete",
            "a submission to the marketing authorisation holder names the holder and the exchange agreement's days",
          );
        }
        const ceiling = authorityDeadline(
          authorityForCountry(text(c, "country_of_occurrence")),
          facts,
        );
        if (days > ceiling.days) {
          return refuse(
            "pv_exchange_days_exceed_authority",
            `the holder's own clock started when this case was received, and its deadline is ${ceiling.days.toString()} days (${ceiling.basis}); an agreement giving more leaves it nothing`,
            { authorityDays: ceiling.days },
          );
        }
      }
      if (b === null) {
        const dup = (await liveSubmissions(input.store, input.tenantId, text(c, "id") ?? "")).some(
          (s) =>
            text(s, "follow_up_id") === followUpId &&
            text(s, "recipient_kind") === kind &&
            (kind === "authority"
              ? text(s, "authority") === text(a, "authority")
              : text(s, "mah_name") === text(a, "mah_name")),
        );
        if (dup)
          return refuse(
            "pv_submission_duplicate",
            "this report to this recipient is already planned",
          );
      }
      return null;
    }

    if (b === null) return null;
    const to = text(a, "state");
    if (to === "submitted") {
      if (c !== null && text(c, "state") !== "reviewed" && text(c, "state") !== "submitted") {
        return refuse(
          "pv_case_not_reviewed",
          "a report is submitted only after a second person has reviewed the case",
        );
      }
      const submittedOn = day(a["submitted_on"]);
      if (submittedOn === null)
        return refuse(
          "pv_submitted_on_required",
          "set the date the report was sent (submitted_on) before marking it submitted",
        );
      const clockStart = day(b["clock_start_on"]);
      if (submittedOn > today || (clockStart !== null && submittedOn < clockStart)) {
        return refuse(
          "pv_date_invalid",
          "a report is sent on or after its clock started, and not after today",
        );
      }
      const due = day(b["due_on"]);
      const reason = text(a, "late_reason");
      if (due !== null && submittedOn > due && (reason === null || reason.length < 10)) {
        return refuse(
          "pv_late_reason_required",
          `this report was due on ${due}; record why it was late (late_reason) and it is recorded as late`,
          { dueOn: due },
        );
      }
      return null;
    }
    if (to === "cancelled" && (text(a, "cancel_reason") ?? "").length < 5) {
      return refuse(
        "pv_cancel_reason_required",
        "record why this submission is not needed (cancel_reason)",
      );
    }
    return null;
  };
}

/** The guards, wired by `compileOperateServer` when the pack's pharmacovigilance entities are present. */
export function pharmacovigilanceGuards(
  config: PharmacovigilanceConfig = {},
): readonly WriteGuard[] {
  return [caseGuard(config), followUpGuard(config), submissionGuard(config)];
}

// ---- effects ------------------------------------------------------------------------------------

function entered(input: WriteEffectInput, field: string, state: string): boolean {
  return (
    input.operation !== "delete" && input.before?.[field] !== state && input.after[field] === state
  );
}

async function stamp(
  input: WriteEffectInput,
  entity: string,
  id: string,
  patch: EntityRecord,
): Promise<void> {
  await input.store.update(input.tenantId, entity, id, patch);
}

/** The clock start and due date of one submission, from its case and its follow-up. */
async function deadlineStamp(
  store: EntityStore,
  tenantId: string,
  sub: EntityRecord,
  c: EntityRecord,
): Promise<EntityRecord> {
  const followUp = await get(store, tenantId, PV_ENTITY.followUp, text(sub, "follow_up_id"));
  const clockStart = day(followUp?.["received_on"]) ?? day(c["day_zero"]);
  const deadline = submissionDeadline({
    recipientKind: text(sub, "recipient_kind") ?? "",
    authority: text(sub, "authority"),
    exchangeAgreementDays: int(sub["exchange_agreement_days"]),
    countryOfOccurrence: text(c, "country_of_occurrence"),
    facts: caseFacts(c),
  });
  return {
    clock_start_on: clockStart,
    due_on: clockStart !== null && deadline !== null ? pvAddDays(clockStart, deadline.days) : null,
    deadline_basis: deadline?.basis ?? null,
  };
}

function changedStamp(rec: EntityRecord, next: EntityRecord): boolean {
  return Object.entries(next).some(([k, v]) => !same(rec[k], v));
}

/**
 * Who triaged and who reviewed, stamped on the case as it happens; the due date of every submission
 * still due, recomputed whenever the case or the submission changes what decides it; and a late
 * submission marked late.
 */
function stampEffect(): WriteEffect {
  return async (input) => {
    if (input.id === null) return;
    if (input.entity === PV_ENTITY.case) {
      const actor = text(input.after, "updated_by");
      if (
        input.operation === "transition" &&
        entered(input, "state", "triaged") &&
        text(input.before, "state") === "received"
      ) {
        await stamp(input, PV_ENTITY.case, input.id, { triaged_by: actor });
      }
      if (input.operation === "transition" && entered(input, "state", "reviewed")) {
        await stamp(input, PV_ENTITY.case, input.id, { reviewed_by: actor });
      }
      if (input.operation === "update") {
        for (const sub of await all(input.store, input.tenantId, PV_ENTITY.submission, [
          eq("case_id", input.id),
        ])) {
          if (text(sub, "state") !== "due") continue;
          const next = await deadlineStamp(input.store, input.tenantId, sub, input.after);
          if (changedStamp(sub, next))
            await stamp(input, PV_ENTITY.submission, String(sub["id"]), next);
        }
      }
      return;
    }
    if (input.entity === PV_ENTITY.submission) {
      if (
        input.operation === "create" ||
        (input.operation === "update" && text(input.after, "state") === "due")
      ) {
        const c = await get(
          input.store,
          input.tenantId,
          PV_ENTITY.case,
          text(input.after, "case_id"),
        );
        if (c === null) return;
        const next = await deadlineStamp(input.store, input.tenantId, input.after, c);
        if (changedStamp(input.after, next))
          await stamp(input, PV_ENTITY.submission, input.id, next);
        return;
      }
      if (input.operation === "transition" && entered(input, "state", "submitted")) {
        const due = day(input.after["due_on"]);
        const sent = day(input.after["submitted_on"]);
        await stamp(input, PV_ENTITY.submission, input.id, {
          submitted_late: due !== null && sent !== null && sent > due,
        });
      }
    }
  };
}

/**
 * A quality complaint a qualified person assesses `recall_required` raises a **draft** recall of the
 * case's batch, through the distribution pack's own recall flow (ADR-0533): its initiation, the batch
 * becoming `recalled` and the list of customers who received it are that flow's, unchanged. The
 * recall's number is the case's, because an effect has no sequence allocator; its reason names the
 * case and nothing from the complaint, which is personal data the recall's readers may not hold.
 */
function recallEffect(config: PharmacovigilanceConfig): WriteEffect {
  return async (input) => {
    if (input.entity !== PV_ENTITY.case || input.operation !== "update" || input.id === null)
      return;
    if (
      !entered(input, "quality_assessment", "recall_required") ||
      text(input.after, "recall_id") !== null
    )
      return;
    const lotId = text(input.after, "pharma_lot_id");
    const recallClass = text(input.after, "proposed_recall_class");
    if (lotId === null || recallClass === null) return;
    const now = (config.clock?.now() ?? new Date()).toISOString();
    const actor = text(input.after, "updated_by");
    const by = actor === null ? {} : { created_by: actor, updated_by: actor };
    const caseNumber = text(input.after, "case_number") ?? input.id;
    const recall = await input.store.create(input.tenantId, "Recall", {
      recall_number: `RCL-${caseNumber}`,
      recall_class: recallClass,
      depth: "retail",
      reason: `Product quality complaint ${caseNumber}, assessed as requiring a recall`,
      state: "draft",
      created_at: now,
      updated_at: now,
      ...by,
    });
    const recallId = text(recall, "id");
    if (recallId === null) return;
    await input.store.create(input.tenantId, "RecallLot", {
      recall_id: recallId,
      pharma_lot_id: lotId,
      created_at: now,
      updated_at: now,
      ...by,
    });
    await stamp(input, PV_ENTITY.case, input.id, { recall_id: recallId });
  };
}

export function pharmacovigilanceEffects(
  config: PharmacovigilanceConfig = {},
): readonly WriteEffect[] {
  return [stampEffect(), recallEffect(config)];
}
