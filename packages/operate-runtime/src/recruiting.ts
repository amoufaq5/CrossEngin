import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";
import { z } from "zod";

import type { SettingsStore } from "./settings.js";
import type { EntityRecord, EntityStore, ListFilter } from "./store.js";
import type { EffectStamp } from "./write-surface.js";
import type { WriteEffect, WriteEffectInput } from "./write-effects.js";
import type { WriteGuard, WriteGuardBlock } from "./write-guards.js";

/**
 * Recruiting (ADR-0564): screening an application against the rules its opening declares, and the
 * talent pool an applicant who does not fit is kept in.
 *
 * **Screening is deterministic.** An opening declares what it needs — knockout questions with the
 * answer they require, a minimum of years' experience, skills, accepted locations, a work
 * authorisation — and every application is checked against exactly those, each check answering
 * `pass`, `fail` or `unknown` with a sentence a recruiter reads. Any `fail` makes the application
 * `not_fit`; otherwise any `unknown` makes it `needs_review`; only an application that passed every
 * declared check is `fit`. An opening declaring nothing screens nobody as fit: it answers
 * `needs_review` with a reason saying so, because "fit against no rules" is a claim nothing checked.
 *
 * **The outcome sorts, it does not decide.** A fit application is shortlisted, one needing review is
 * put in screening, and one that does not fit is moved to the talent pool — never rejected — so a
 * person can still take it up. A recruiter overrides by moving it, and the screening's verdict stays
 * on the record beside the decision a person made against it.
 *
 * **The pool keeps people only with their consent, and only for as long as they agreed.** An
 * application entering the pool pools its candidate when the candidate consented to being kept,
 * until today plus the tenant's `recruiting.talentPoolMonths` (12 when unset); the daily
 * `erp-core-talent-pool-expiry` job anonymises a candidate whose consent has run out.
 */

export const RECRUITING_ENTITY = Object.freeze({
  opening: "JobOpening",
  candidate: "Candidate",
  application: "JobApplication",
  interview: "Interview",
} as const);

/** The fields the rules read; a manifest lacking one is not wired over it. */
export const RECRUITING_REQUIREMENTS = Object.freeze({
  JobOpening: [
    "title",
    "status",
    "work_mode",
    "auto_screening",
    "min_years_experience",
    "required_skills",
    "accepted_locations",
    "requires_work_authorization",
    "screening_questions",
    "published_at",
  ],
  Candidate: [
    "given_name",
    "family_name",
    "email",
    "phone",
    "location",
    "headline",
    "years_experience",
    "skills",
    "cv_text",
    "cv_file",
    "pool_status",
    "pool_consent",
    "pool_consent_expires_on",
    "pooled_at",
    "anonymised_at",
  ],
  JobApplication: [
    "opening_id",
    "candidate_id",
    "stage",
    "years_experience",
    "skills",
    "location",
    "has_work_authorization",
    "answers",
    "cover_letter",
    "cv_text",
    "cv_file",
    "fit_result",
    "fit_score",
    "fit_reasons",
    "screened_at",
    "override_reason",
  ],
  Interview: ["application_id", "notes"],
} satisfies Record<string, readonly string[]>);

export function recruitingWired(manifest: Pick<Manifest, "entities" | "traits">): boolean {
  const fieldsOf = new Map<string, Set<string>>();
  for (const e of manifest.entities ?? []) {
    fieldsOf.set(e.name, new Set(resolvedFields(e, manifest.traits ?? []).map((f) => f.name)));
  }
  return Object.entries(RECRUITING_REQUIREMENTS).every(([entity, fields]) => {
    const present = fieldsOf.get(entity);
    return present !== undefined && (fields as readonly string[]).every((f) => present.has(f));
  });
}

/** What the effects below stamp: server-owned, refused from a client body (ADR-0421). */
export const RECRUITING_EFFECT_STAMPS: readonly EffectStamp[] = Object.freeze([
  { entity: RECRUITING_ENTITY.opening, field: "published_at" },
  { entity: RECRUITING_ENTITY.application, field: "fit_result" },
  { entity: RECRUITING_ENTITY.application, field: "fit_score" },
  { entity: RECRUITING_ENTITY.application, field: "fit_reasons" },
  { entity: RECRUITING_ENTITY.application, field: "screened_at" },
  { entity: RECRUITING_ENTITY.candidate, field: "pool_consent_expires_on" },
  { entity: RECRUITING_ENTITY.candidate, field: "pooled_at" },
  { entity: RECRUITING_ENTITY.candidate, field: "anonymised_at" },
]);

/** How long a pooled candidate is kept when the tenant has not said (`recruiting.talentPoolMonths`). */
export const DEFAULT_TALENT_POOL_MONTHS = 12;
/** Most questions an opening may ask; the careers form renders every one. */
export const MAX_SCREENING_QUESTIONS = 20;

// ---- screening questions ----------------------------------------------------------------------

const KnockoutSchema = z.union([
  z.object({ equals: z.boolean() }).strict(),
  z.object({ min: z.number().finite() }).strict(),
  z.object({ oneOf: z.array(z.string().min(1).max(100)).min(1).max(20) }).strict(),
]);

export const ScreeningQuestionSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
    question: z.string().trim().min(1).max(300),
    /** The question in Arabic, shown on the careers page to a reader in Arabic. */
    questionAr: z.string().trim().min(1).max(300).optional(),
    kind: z.enum(["yes_no", "number", "text", "choice"]),
    required: z.boolean().optional(),
    options: z.array(z.string().trim().min(1).max(100)).min(1).max(20).optional(),
    /** The answer the opening requires; an answer outside it makes the application `not_fit`. */
    knockout: KnockoutSchema.optional(),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (q.kind === "choice" && q.options === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["options"],
        message: "a choice question lists its options",
      });
    }
    if (q.kind !== "choice" && q.options !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["options"],
        message: "only a choice question has options",
      });
    }
    const k = q.knockout;
    if (k === undefined) return;
    const fits =
      (q.kind === "yes_no" && "equals" in k) ||
      (q.kind === "number" && "min" in k) ||
      (q.kind === "choice" &&
        "oneOf" in k &&
        k.oneOf.every((o) => q.options?.includes(o) === true));
    if (!fits) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["knockout"],
        message:
          "a yes/no question knocks out by `equals`, a number by `min`, a choice by `oneOf` among its options; a text question cannot knock out",
      });
    }
  });

export type ScreeningQuestion = z.infer<typeof ScreeningQuestionSchema>;

export const ScreeningQuestionsSchema = z
  .array(ScreeningQuestionSchema)
  .max(MAX_SCREENING_QUESTIONS)
  .superRefine((qs, ctx) => {
    const seen = new Set<string>();
    qs.forEach((q, i) => {
      if (seen.has(q.key))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, "key"],
          message: "each question has its own key",
        });
      seen.add(q.key);
    });
  });

/** An opening's questions, or `[]` when it declares none. Throws on a malformed declaration. */
export function screeningQuestionsOf(opening: EntityRecord): readonly ScreeningQuestion[] {
  const raw = opening["screening_questions"];
  if (raw === null || raw === undefined) return [];
  return ScreeningQuestionsSchema.parse(raw);
}

/** The questions an applicant is shown: everything but the answer a knockout requires. */
export function publicScreeningQuestions(
  opening: EntityRecord,
): readonly Omit<ScreeningQuestion, "knockout">[] {
  let questions: readonly ScreeningQuestion[];
  try {
    questions = screeningQuestionsOf(opening);
  } catch {
    return [];
  }
  return questions.map(({ knockout: _knockout, ...rest }) => rest);
}

// ---- screening --------------------------------------------------------------------------------

export const SCREENING_CHECKS = [
  "rules",
  "knockout",
  "required_answer",
  "experience",
  "work_authorization",
  "location",
  "skills",
] as const;
export type ScreeningCheckKind = (typeof SCREENING_CHECKS)[number];
export type ScreeningCheckOutcome = "pass" | "fail" | "unknown";
export type FitResult = "fit" | "not_fit" | "needs_review";

export interface ScreeningReason {
  readonly check: ScreeningCheckKind;
  readonly outcome: ScreeningCheckOutcome;
  /** The question's key, for a check about one question. */
  readonly key?: string;
  /** The skills the application did not show, for the skills check. */
  readonly missing?: readonly string[];
  /** English, for a reader with no catalog; the console renders the check and outcome itself. */
  readonly detail: string;
}

export interface ScreeningOutcome {
  readonly result: FitResult;
  /** The share of the declared checks that passed, 0–100. */
  readonly score: number;
  readonly reasons: readonly ScreeningReason[];
}

/** Where each screening result sends the application (ADR-0564): never to `rejected`. */
export const SCREENING_STAGE: Readonly<Record<FitResult, string>> = Object.freeze({
  fit: "shortlisted",
  needs_review: "screening",
  not_fit: "talent_pool",
});

function text(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.trim().length > 0 ? v : null;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function bool(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["yes", "true", "y", "1", "نعم"].includes(s)) return true;
    if (["no", "false", "n", "0", "لا"].includes(s)) return false;
  }
  return null;
}

/** The entries of a comma, semicolon or newline separated list, trimmed, lower-cased, de-duplicated. */
export function listEntries(value: string | null): readonly string[] {
  if (value === null) return [];
  return [
    ...new Set(
      value
        .split(/[,;\n]/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0),
    ),
  ];
}

function mentions(haystack: string, keyword: string): boolean {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "u").test(haystack);
}

/** The answers object an application carries, or `{}`. */
function answersOf(application: EntityRecord): Readonly<Record<string, unknown>> {
  const a = application["answers"];
  return a !== null && typeof a === "object" && !Array.isArray(a)
    ? (a as Record<string, unknown>)
    : {};
}

/**
 * Screens one application against its opening's declared rules. Pure: the same three records give
 * the same answer, so a recruiter reading the reasons sees exactly why.
 *
 * What the application declared is read first and the candidate's profile only where the
 * application is silent — a returning applicant's new answers are what this application is about.
 */
export function screenApplication(input: {
  readonly opening: EntityRecord;
  readonly application: EntityRecord;
  readonly candidate: EntityRecord | null;
}): ScreeningOutcome {
  const { opening, application, candidate } = input;
  const reasons: ScreeningReason[] = [];
  const answers = answersOf(application);

  let questions: readonly ScreeningQuestion[] = [];
  try {
    questions = screeningQuestionsOf(opening);
  } catch {
    reasons.push({
      check: "rules",
      outcome: "unknown",
      detail: "the opening's screening questions are malformed, so none was checked",
    });
  }
  for (const q of questions) {
    const raw = answers[q.key];
    const answered =
      raw !== undefined && raw !== null && !(typeof raw === "string" && raw.trim() === "");
    if (q.knockout !== undefined) {
      if (!answered) {
        reasons.push({
          check: "knockout",
          outcome: "unknown",
          key: q.key,
          detail: `"${q.question}" was not answered`,
        });
        continue;
      }
      const k = q.knockout;
      let ok: boolean | null;
      if ("equals" in k) {
        const b = bool(raw);
        ok = b === null ? null : b === k.equals;
      } else if ("min" in k) {
        const n = num(raw);
        ok = n === null ? null : n >= k.min;
      } else {
        ok = typeof raw === "string" ? k.oneOf.includes(raw) : null;
      }
      reasons.push(
        ok === null
          ? {
              check: "knockout",
              outcome: "unknown",
              key: q.key,
              detail: `the answer to "${q.question}" could not be read`,
            }
          : ok
            ? {
                check: "knockout",
                outcome: "pass",
                key: q.key,
                detail: `"${q.question}" was answered as the opening requires`,
              }
            : {
                check: "knockout",
                outcome: "fail",
                key: q.key,
                detail: `"${q.question}" was not answered as the opening requires`,
              },
      );
    } else if (q.required === true) {
      reasons.push(
        answered
          ? {
              check: "required_answer",
              outcome: "pass",
              key: q.key,
              detail: `"${q.question}" was answered`,
            }
          : {
              check: "required_answer",
              outcome: "unknown",
              key: q.key,
              detail: `"${q.question}" is required and was not answered`,
            },
      );
    }
  }

  const minYears = num(opening["min_years_experience"]);
  if (minYears !== null && minYears > 0) {
    const years = num(application["years_experience"]) ?? num(candidate?.["years_experience"]);
    reasons.push(
      years === null
        ? {
            check: "experience",
            outcome: "unknown",
            detail: `the opening asks for ${minYears.toString()} years' experience and none was stated`,
          }
        : years >= minYears
          ? {
              check: "experience",
              outcome: "pass",
              detail: `${years.toString()} years' experience meets the ${minYears.toString()} asked for`,
            }
          : {
              check: "experience",
              outcome: "fail",
              detail: `${years.toString()} years' experience is below the ${minYears.toString()} asked for`,
            },
    );
  }

  if (opening["requires_work_authorization"] === true) {
    const has = bool(application["has_work_authorization"]);
    reasons.push(
      has === null
        ? {
            check: "work_authorization",
            outcome: "unknown",
            detail: "the opening requires a work authorisation and the applicant did not say",
          }
        : has
          ? {
              check: "work_authorization",
              outcome: "pass",
              detail: "the applicant has the work authorisation the opening requires",
            }
          : {
              check: "work_authorization",
              outcome: "fail",
              detail: "the applicant does not have the work authorisation the opening requires",
            },
    );
  }

  const accepted = listEntries(text(opening, "accepted_locations"));
  if (accepted.length > 0 && !accepted.includes("anywhere") && !accepted.includes("*")) {
    const where =
      (text(application, "location") ?? text(candidate, "location"))?.toLowerCase() ?? null;
    reasons.push(
      where === null
        ? {
            check: "location",
            outcome: "unknown",
            detail: "the opening accepts some locations and the applicant gave none",
          }
        : accepted.some((a) => where.includes(a))
          ? {
              check: "location",
              outcome: "pass",
              detail: "the applicant's location is one the opening accepts",
            }
          : {
              check: "location",
              outcome: "fail",
              detail: "the applicant's location is not one the opening accepts",
            },
    );
  }

  const skills = listEntries(text(opening, "required_skills"));
  if (skills.length > 0) {
    const haystack = [
      text(application, "skills"),
      text(application, "cv_text"),
      text(application, "cover_letter"),
      text(candidate, "skills"),
      text(candidate, "cv_text"),
      text(candidate, "headline"),
    ]
      .filter((s): s is string => s !== null)
      .join("\n")
      .toLowerCase();
    if (haystack.trim() === "") {
      reasons.push({
        check: "skills",
        outcome: "unknown",
        missing: skills,
        detail: "the applicant gave no skills or CV text to check",
      });
    } else {
      const missing = skills.filter((s) => !mentions(haystack, s));
      reasons.push(
        missing.length === 0
          ? {
              check: "skills",
              outcome: "pass",
              detail: "every skill the opening asks for is mentioned",
            }
          : missing.length * 2 > skills.length
            ? {
                check: "skills",
                outcome: "fail",
                missing,
                detail: `most of the skills the opening asks for are not mentioned: ${missing.join(", ")}`,
              }
            : {
                check: "skills",
                outcome: "unknown",
                missing,
                detail: `some skills the opening asks for are not mentioned: ${missing.join(", ")}`,
              },
      );
    }
  }

  if (reasons.length === 0) {
    return {
      result: "needs_review",
      score: 0,
      reasons: [
        {
          check: "rules",
          outcome: "unknown",
          detail: "the opening declares no screening rules, so a person decides",
        },
      ],
    };
  }
  const passed = reasons.filter((r) => r.outcome === "pass").length;
  const result: FitResult = reasons.some((r) => r.outcome === "fail")
    ? "not_fit"
    : reasons.some((r) => r.outcome === "unknown")
      ? "needs_review"
      : "fit";
  return { result, score: Math.round((100 * passed) / reasons.length), reasons };
}

// ---- refusals ---------------------------------------------------------------------------------

/** One application per candidate per opening, an open opening, a living candidate, and its links fixed. */
function applicationGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== RECRUITING_ENTITY.application) return null;
    if (input.operation === "update") {
      for (const field of ["opening_id", "candidate_id"]) {
        if (input.before !== null && input.after[field] !== input.before[field]) {
          return {
            status: 409,
            error: "recruiting_application_fixed",
            detail: `an application's ${field} is fixed when it is made; apply the candidate to the other opening instead`,
          };
        }
      }
      return null;
    }
    if (input.operation !== "create") return null;
    const openingId = text(input.after, "opening_id");
    const candidateId = text(input.after, "candidate_id");
    const opening =
      openingId === null
        ? null
        : await input.store.get(input.tenantId, RECRUITING_ENTITY.opening, openingId);
    if (opening === null) {
      return {
        status: 422,
        error: "recruiting_opening_unknown",
        detail: "the application names no opening this workspace has",
      };
    }
    const status = text(opening, "status");
    if (status !== "open" && status !== "paused") {
      return {
        status: 409,
        error: "recruiting_opening_not_open",
        detail: `the opening is ${status ?? "in no state"}; applications are taken while it is open or paused`,
      };
    }
    const candidate =
      candidateId === null
        ? null
        : await input.store.get(input.tenantId, RECRUITING_ENTITY.candidate, candidateId);
    if (candidate === null) {
      return {
        status: 422,
        error: "recruiting_candidate_unknown",
        detail: "the application names no candidate this workspace has",
      };
    }
    if (text(candidate, "pool_status") === "anonymised") {
      return {
        status: 409,
        error: "recruiting_candidate_anonymised",
        detail: "this candidate's details were anonymised and they can no longer be put forward",
      };
    }
    const existing = await input.store.listPage(input.tenantId, RECRUITING_ENTITY.application, {
      limit: 1,
      cursor: null,
      sort: [],
      filters: [
        { field: "candidate_id", op: "eq", value: candidateId! },
        { field: "opening_id", op: "eq", value: openingId! },
      ],
    });
    if (existing.records.length > 0) {
      return {
        status: 409,
        error: "recruiting_duplicate_application",
        detail: "this candidate has already applied to this opening",
        facts: { applicationId: existing.records[0]!["id"] },
      };
    }
    return null;
  };
}

/** An opening's screening questions must be ones the screening and the careers form can read. */
function openingGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== RECRUITING_ENTITY.opening) return null;
    if (input.operation !== "create" && input.operation !== "update") return null;
    const raw = input.after["screening_questions"];
    if (raw === null || raw === undefined) return null;
    const parsed = ScreeningQuestionsSchema.safeParse(raw);
    if (parsed.success) return null;
    const first = parsed.error.issues[0];
    return {
      status: 422,
      error: "recruiting_screening_rules_invalid",
      detail: `screening_questions${first !== undefined && first.path.length > 0 ? `[${first.path.join("].[")}]` : ""}: ${first?.message ?? "malformed"}`,
    };
  };
}

/** A candidate is pooled only with their consent, and an anonymised one is not edited back to life. */
function candidateGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== RECRUITING_ENTITY.candidate) return null;
    if (input.operation === "update" && text(input.before, "pool_status") === "anonymised") {
      return {
        status: 409,
        error: "recruiting_candidate_anonymised",
        detail: "this candidate's details were anonymised; their record is kept only as a count",
      };
    }
    if (
      input.operation === "transition" &&
      text(input.after, "pool_status") === "pooled" &&
      input.after["pool_consent"] !== true
    ) {
      return {
        status: 409,
        error: "recruiting_pool_consent_required",
        detail:
          "a candidate is kept in the talent pool only when they agreed to be kept for other roles",
      };
    }
    return null;
  };
}

/** The longest meeting link accepted: a URL is sent in an email, and a mail client wraps past this. */
export const MAX_MEETING_LINK_LENGTH = 2048;

/**
 * Where an interview happens follows how (ADR-0573): an address for an in-person interview, a link for
 * a video call, neither for a phone call. A place the mode does not use is refused rather than kept,
 * because the applicant's email writes the place the mode names and a stored one it ignores would be a
 * value the recruiter believes was sent and was not.
 */
export const INTERVIEW_PLACE_FIELD_BY_MODE = Object.freeze({
  in_person: "location",
  video: "meeting_link",
  phone_call: null,
} as const satisfies Readonly<Record<string, "location" | "meeting_link" | null>>);

/**
 * Whether a meeting link is one an applicant can be sent: an absolute `https:` URL with a host and no
 * credentials in it. Exported for the tests and the console's own pre-check.
 */
export function meetingLinkProblem(value: string): string | null {
  if (value.length > MAX_MEETING_LINK_LENGTH)
    return `at most ${MAX_MEETING_LINK_LENGTH.toString()} characters`;
  if (/\s/.test(value)) return "a link holds no spaces";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "an absolute https:// link is required";
  }
  if (url.protocol !== "https:") return "only an https:// link is sent to an applicant";
  if (url.hostname === "") return "the link names no host";
  if (url.username !== "" || url.password !== "")
    return "a link carrying a user name or password is refused";
  return null;
}

function placeValue(record: EntityRecord, field: string): string | null {
  const v = record[field];
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function interviewGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== RECRUITING_ENTITY.interview) return null;
    if (input.operation !== "create" && input.operation !== "update") return null;
    const link = placeValue(input.after, "meeting_link");
    if (link !== null) {
      const problem = meetingLinkProblem(link.trim());
      if (problem !== null) {
        return {
          status: 422,
          error: "recruiting_interview_link_invalid",
          detail: `meeting_link: ${problem}`,
        };
      }
    }
    const mode = text(input.after, "interview_mode") ?? "video";
    const wants =
      (INTERVIEW_PLACE_FIELD_BY_MODE as Readonly<Record<string, string | null>>)[mode] ?? null;
    for (const field of ["location", "meeting_link"]) {
      if (field !== wants && placeValue(input.after, field) !== null) {
        return {
          status: 422,
          error: "recruiting_interview_place_mismatch",
          detail:
            wants === null
              ? `a ${mode.replace("_", " ")} interview has no ${field.replace("_", " ")}; clear it`
              : `a ${mode.replace("_", " ")} interview's place is its ${wants.replace("_", " ")}, not a ${field.replace("_", " ")}; clear it`,
        };
      }
    }
    return null;
  };
}

export function recruitingGuards(): readonly WriteGuard[] {
  return [openingGuard(), applicationGuard(), candidateGuard(), interviewGuard()];
}

// ---- effects ----------------------------------------------------------------------------------

export interface RecruitingConfig {
  readonly clock?: { now(): Date };
  /** Where `recruiting.talentPoolMonths` is read; absent, every tenant keeps for the default. */
  readonly settingsStore?: Pick<SettingsStore, "get">;
}

function entered(input: WriteEffectInput, field: string, state: string): boolean {
  return (
    input.operation !== "delete" && input.before?.[field] !== state && input.after[field] === state
  );
}

/** `day` plus `months` calendar months, as `YYYY-MM-DD`, the day clamped to the month's last. */
export function addMonths(day: string, months: number): string {
  const [y, m, d] = day.split("-").map((p) => Number(p)) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

async function talentPoolMonths(config: RecruitingConfig, tenantId: string): Promise<number> {
  if (config.settingsStore === undefined) return DEFAULT_TALENT_POOL_MONTHS;
  const months = (await config.settingsStore.get(tenantId)).recruiting?.talentPoolMonths;
  return months ?? DEFAULT_TALENT_POOL_MONTHS;
}

/** Pools a consenting candidate, or refreshes their consent window; a candidate without consent stays out. */
async function poolCandidate(
  config: RecruitingConfig,
  input: WriteEffectInput,
  candidateId: string | null,
): Promise<void> {
  if (candidateId === null) return;
  const candidate = await input.store.get(input.tenantId, RECRUITING_ENTITY.candidate, candidateId);
  if (candidate === null || candidate["pool_consent"] !== true) return;
  const status = text(candidate, "pool_status");
  if (status !== "active" && status !== "pooled") return;
  const now = config.clock?.now() ?? new Date();
  const months = await talentPoolMonths(config, input.tenantId);
  await input.store.update(input.tenantId, RECRUITING_ENTITY.candidate, candidateId, {
    pool_status: "pooled",
    ...(status === "active" ? { pooled_at: now.toISOString() } : {}),
    pool_consent_expires_on: addMonths(now.toISOString().slice(0, 10), months),
  });
}

/** Screens a new application and moves it to where its result sends it. */
function screeningEffect(config: RecruitingConfig): WriteEffect {
  return async (input) => {
    if (
      input.entity !== RECRUITING_ENTITY.application ||
      input.operation !== "create" ||
      input.id === null
    )
      return;
    if (text(input.after, "stage") !== "new") return;
    const opening = await input.store.get(
      input.tenantId,
      RECRUITING_ENTITY.opening,
      text(input.after, "opening_id") ?? "",
    );
    if (opening === null || opening["auto_screening"] === false) return;
    const candidateId = text(input.after, "candidate_id");
    const candidate =
      candidateId === null
        ? null
        : await input.store.get(input.tenantId, RECRUITING_ENTITY.candidate, candidateId);
    const outcome = screenApplication({ opening, application: input.after, candidate });
    const stage = SCREENING_STAGE[outcome.result];
    await input.store.update(input.tenantId, RECRUITING_ENTITY.application, input.id, {
      fit_result: outcome.result,
      fit_score: outcome.score,
      fit_reasons: outcome.reasons,
      screened_at: (config.clock?.now() ?? new Date()).toISOString(),
      stage,
    });
    if (stage === "talent_pool") await poolCandidate(config, input, candidateId);
  };
}

/** An application moved to the pool by hand pools its candidate; a hire takes the candidate out. */
function applicationStageEffect(config: RecruitingConfig): WriteEffect {
  return async (input) => {
    if (input.entity !== RECRUITING_ENTITY.application || input.operation !== "transition") return;
    const candidateId = text(input.after, "candidate_id");
    if (entered(input, "stage", "talent_pool")) await poolCandidate(config, input, candidateId);
    if (entered(input, "stage", "hired") && candidateId !== null) {
      const candidate = await input.store.get(
        input.tenantId,
        RECRUITING_ENTITY.candidate,
        candidateId,
      );
      const status = text(candidate, "pool_status");
      if (status === "active" || status === "pooled") {
        await input.store.update(input.tenantId, RECRUITING_ENTITY.candidate, candidateId, {
          pool_status: "hired",
        });
      }
    }
  };
}

/**
 * The interviews one write cancelled, by the write's own input (ADR-0573). Read by the applicant
 * notice effect, which runs after the recruiting effects on the same input object and folds the
 * cancellation into the decision it sends — so the applicant gets one email, not a decision and a
 * cancellation per interview. A `WeakMap`, so nothing outlives the write.
 */
const CANCELLED_BY_WRITE = new WeakMap<object, readonly string[]>();

/** The ids of the interviews this write's decision cancelled; empty when it cancelled none. */
export function interviewsCancelledBy(input: WriteEffectInput): readonly string[] {
  return CANCELLED_BY_WRITE.get(input) ?? [];
}

/** The application stages that end its interviews: it is no longer going forward for this opening. */
export const STAGES_ENDING_INTERVIEWS: readonly string[] = Object.freeze([
  "rejected",
  "talent_pool",
]);

/**
 * A person rejecting an application, or moving it to the talent pool, cancels every interview still
 * booked for it in the future, in the same transaction (ADR-0573). The applicant has been told they
 * are not going forward; an invitation left standing would contradict it and the interviewer would
 * keep a slot for nobody. A past interview still `scheduled` is left alone — whether it happened is
 * the recruiter's to record — and a reopened application gets its interviews booked again, which
 * sends a fresh invitation.
 *
 * Through the store, as the other recruiting effects write, so no interview write's own effects run:
 * the applicant's email for the decision says the interviews are cancelled, rather than a separate
 * cancellation following it. The cancelled interview is attributed to the person who decided.
 */
function interviewCancellationEffect(config: RecruitingConfig): WriteEffect {
  return async (input) => {
    if (
      input.entity !== RECRUITING_ENTITY.application ||
      input.operation !== "transition" ||
      input.id === null
    )
      return;
    if (!STAGES_ENDING_INTERVIEWS.some((stage) => entered(input, "stage", stage))) return;
    const now = (config.clock?.now() ?? new Date()).getTime();
    const actor = text(input.after, "updated_by");
    const cancelled: string[] = [];
    for (const interview of await allOf(input.store, input.tenantId, RECRUITING_ENTITY.interview, [
      { field: "application_id", op: "eq", value: input.id },
    ])) {
      const interviewId = text(interview, "id");
      if (interviewId === null || text(interview, "interview_status") !== "scheduled") continue;
      const at = Date.parse(text(interview, "interview_at") ?? "");
      if (!Number.isFinite(at) || at <= now) continue;
      await input.store.update(input.tenantId, RECRUITING_ENTITY.interview, interviewId, {
        interview_status: "cancelled",
        ...(actor !== null ? { updated_by: actor } : {}),
      });
      cancelled.push(interviewId);
    }
    if (cancelled.length > 0) CANCELLED_BY_WRITE.set(input, cancelled);
  };
}

/** An opening's first publication is its posting date. */
function openingEffect(config: RecruitingConfig): WriteEffect {
  return async (input) => {
    if (input.entity !== RECRUITING_ENTITY.opening || input.id === null) return;
    const opened = input.after["published_at"];
    if (!entered(input, "status", "open") || (opened !== null && opened !== undefined)) return;
    await input.store.update(input.tenantId, RECRUITING_ENTITY.opening, input.id, {
      published_at: (config.clock?.now() ?? new Date()).toISOString(),
    });
  };
}

/** The personal fields anonymisation blanks, per entity; what is left is a count and a shape. */
export const ANONYMISED_FIELDS = Object.freeze({
  Candidate: ["email", "phone", "location", "headline", "skills", "cv_text", "cv_file"],
  JobApplication: [
    "location",
    "skills",
    "answers",
    "cover_letter",
    "cv_text",
    "cv_file",
    "override_reason",
  ],
  Interview: ["notes"],
} as const);

async function allOf(
  store: EntityStore,
  tenantId: string,
  entity: string,
  filters: readonly ListFilter[],
): Promise<EntityRecord[]> {
  const out: EntityRecord[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 50; pages++) {
    const page = await store.listPage(tenantId, entity, { limit: 200, cursor, sort: [], filters });
    out.push(...page.records);
    if (page.nextCursor === null || page.nextCursor === cursor) return out;
    cursor = page.nextCursor;
  }
  throw new Error(
    `more than 10000 ${entity} records belong to one candidate; anonymisation refused rather than left partial`,
  );
}

function blanked(fields: readonly string[]): EntityRecord {
  return Object.fromEntries(fields.map((f) => [f, null]));
}

/**
 * Anonymising a candidate blanks their contact details, CV and every application's answers and
 * interview notes in the same transaction, and keeps the records as counts — so the pipeline's
 * figures survive and the person does not. The name becomes a placeholder because it is required.
 */
function anonymiseEffect(config: RecruitingConfig): WriteEffect {
  return async (input) => {
    if (input.entity !== RECRUITING_ENTITY.candidate || input.id === null) return;
    if (!entered(input, "pool_status", "anonymised")) return;
    await input.store.update(input.tenantId, RECRUITING_ENTITY.candidate, input.id, {
      ...blanked(ANONYMISED_FIELDS.Candidate),
      given_name: "Anonymised",
      family_name: "Candidate",
      pool_consent: false,
      pool_consent_expires_on: null,
      anonymised_at: (config.clock?.now() ?? new Date()).toISOString(),
    });
    const applications = await allOf(input.store, input.tenantId, RECRUITING_ENTITY.application, [
      { field: "candidate_id", op: "eq", value: input.id },
    ]);
    for (const a of applications) {
      const appId = text(a, "id");
      if (appId === null) continue;
      await input.store.update(
        input.tenantId,
        RECRUITING_ENTITY.application,
        appId,
        blanked(ANONYMISED_FIELDS.JobApplication),
      );
      for (const i of await allOf(input.store, input.tenantId, RECRUITING_ENTITY.interview, [
        { field: "application_id", op: "eq", value: appId },
      ])) {
        const interviewId = text(i, "id");
        if (interviewId !== null) {
          // A video call's link is blanked too when the record carries one (ADR-0573): a link a
          // scheduling service minted for this applicant can name them. Only when present, because a
          // manifest serving an older Interview declares no such field and the store would refuse it.
          const link = typeof i["meeting_link"] === "string" ? { meeting_link: null } : {};
          await input.store.update(input.tenantId, RECRUITING_ENTITY.interview, interviewId, {
            ...blanked(ANONYMISED_FIELDS.Interview),
            ...link,
          });
        }
      }
    }
  };
}

/** A candidate added to the pool by hand gets the same consent window an application gives. */
function manualPoolEffect(config: RecruitingConfig): WriteEffect {
  return async (input) => {
    if (
      input.entity !== RECRUITING_ENTITY.candidate ||
      input.operation !== "transition" ||
      input.id === null
    )
      return;
    if (!entered(input, "pool_status", "pooled")) return;
    const now = config.clock?.now() ?? new Date();
    const months = await talentPoolMonths(config, input.tenantId);
    await input.store.update(input.tenantId, RECRUITING_ENTITY.candidate, input.id, {
      pooled_at: now.toISOString(),
      pool_consent_expires_on: addMonths(now.toISOString().slice(0, 10), months),
    });
  };
}

export function recruitingEffects(config: RecruitingConfig = {}): readonly WriteEffect[] {
  return [
    screeningEffect(config),
    applicationStageEffect(config),
    interviewCancellationEffect(config),
    openingEffect(config),
    manualPoolEffect(config),
    anonymiseEffect(config),
  ];
}

/** A refusal block, typed for the tests that read a guard's answer. */
export type RecruitingRefusal = WriteGuardBlock;
