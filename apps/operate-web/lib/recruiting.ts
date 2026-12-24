// The recruiting pages' contract with the server (ADR-0564). Openings, applications, candidates and
// interviews are ordinary entity records, so every read and move goes through the entity routes as
// the signed-in person: a move the person may not make is the server's refusal, shown through the
// refusal catalog, and is never hidden here. The two acts that are more than one write — overriding
// the screening and hiring — are the recruiting routes, which run as the same person in one
// transaction. The public careers page reads and posts through this app's `/api/careers` handler,
// which forwards to the server's unauthenticated intake.
//
// The stage and transition vocabularies are compared with the pack's own source as text in
// `recruiting.test.ts`, because this app depends on no contract package.

import { listRecords } from "@/lib/api";
import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { codeLabel, tr, type MessageKey } from "@/lib/i18n";

export const OPENING_SLUG = "job-openings";
export const APPLICATION_SLUG = "job-applications";
export const CANDIDATE_SLUG = "candidates";
export const INTERVIEW_SLUG = "interviews";

/** The most records a recruiting page reads; past it the page says it stopped (ADR-0367's `declares` arm). */
export const RECRUITING_READ_CEILING = 2000;

export interface BoundedRecords {
  readonly records: ReadonlyArray<Record<string, unknown>>;
  /** False when the ceiling stopped the read before the last page. */
  readonly complete: boolean;
}

/** Reads every page of `slug?query` up to the ceiling, following the server's cursor. */
export async function listAllRecords(slug: string, query: string): Promise<BoundedRecords> {
  const records: Array<Record<string, unknown>> = [];
  let cursor: string | null = null;
  for (;;) {
    const parts = [
      query,
      "limit=200",
      cursor === null ? "" : `cursor=${encodeURIComponent(cursor)}`,
    ].filter((p) => p !== "");
    const page = await listRecords(slug, `?${parts.join("&")}`);
    records.push(...page.data);
    cursor = page.nextCursor;
    if (cursor === null) return { records, complete: true };
    if (records.length >= RECRUITING_READ_CEILING) return { records, complete: false };
  }
}

/** A text field of a record, or the empty string. */
export function text(r: Readonly<Record<string, unknown>> | null | undefined, k: string): string {
  const v = r?.[k];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

/** A person's name as a candidate record holds it. */
export function candidateName(c: Readonly<Record<string, unknown>> | null | undefined): string {
  return [text(c, "given_name"), text(c, "family_name")].filter((s) => s !== "").join(" ");
}

/** The board's columns, in the order an application moves through them. */
export const APPLICATION_STAGES = [
  "new",
  "screening",
  "shortlisted",
  "interview",
  "offer",
  "hired",
  "talent_pool",
  "rejected",
] as const;
export type ApplicationStage = (typeof APPLICATION_STAGES)[number];

export function isApplicationStage(v: unknown): v is ApplicationStage {
  return typeof v === "string" && (APPLICATION_STAGES as readonly string[]).includes(v);
}

export const STAGE_LABEL_KEY: Readonly<Record<ApplicationStage, MessageKey>> = {
  new: "recruiting.stageNew",
  screening: "recruiting.stageScreening",
  shortlisted: "recruiting.stageShortlisted",
  interview: "recruiting.stageInterview",
  offer: "recruiting.stageOffer",
  hired: "recruiting.stageHired",
  talent_pool: "recruiting.stageTalentPool",
  rejected: "recruiting.stageRejected",
};

/**
 * The transitions of `job_application_lifecycle`, each with the stages it starts from and the one it
 * reaches. `hire` is here for completeness and is offered through the hire form, because a hire also
 * creates the employee.
 */
export const APPLICATION_TRANSITIONS: Readonly<
  Record<string, { readonly from: readonly ApplicationStage[]; readonly to: ApplicationStage }>
> = {
  begin_review: { from: ["new", "talent_pool", "rejected"], to: "screening" },
  shortlist: { from: ["new", "screening", "talent_pool", "rejected"], to: "shortlisted" },
  schedule_interview: { from: ["shortlisted"], to: "interview" },
  make_offer: { from: ["shortlisted", "interview"], to: "offer" },
  hire: { from: ["offer"], to: "hired" },
  reject: {
    from: ["new", "screening", "shortlisted", "interview", "offer", "talent_pool"],
    to: "rejected",
  },
  move_to_pool: {
    from: ["new", "screening", "shortlisted", "interview", "offer", "rejected"],
    to: "talent_pool",
  },
};

/** The transition that moves an application from one stage to another, or null when none does. */
export function transitionBetween(from: ApplicationStage, to: ApplicationStage): string | null {
  for (const [name, t] of Object.entries(APPLICATION_TRANSITIONS)) {
    if (t.to === to && t.from.includes(from)) return name;
  }
  return null;
}

/** The stages a card may be moved to from where it is, excluding the hire (which has its own form). */
export function movesFrom(from: ApplicationStage): readonly ApplicationStage[] {
  return APPLICATION_STAGES.filter(
    (to) => to !== from && to !== "hired" && transitionBetween(from, to) !== null,
  );
}

export const FIT_RESULTS = ["fit", "needs_review", "not_fit"] as const;
export type FitResult = (typeof FIT_RESULTS)[number];

export const FIT_LABEL_KEY: Readonly<Record<FitResult, MessageKey>> = {
  fit: "recruiting.fitFit",
  needs_review: "recruiting.fitNeedsReview",
  not_fit: "recruiting.fitNotFit",
};

export const SCREENING_CHECKS = [
  "knockout",
  "required_answer",
  "experience",
  "work_authorization",
  "location",
  "skills",
  "rules",
] as const;
export type ScreeningCheck = (typeof SCREENING_CHECKS)[number];

export const CHECK_LABEL_KEY: Readonly<Record<ScreeningCheck, MessageKey>> = {
  knockout: "recruiting.checkKnockout",
  required_answer: "recruiting.checkRequiredAnswer",
  experience: "recruiting.checkExperience",
  work_authorization: "recruiting.checkWorkAuthorization",
  location: "recruiting.checkLocation",
  skills: "recruiting.checkSkills",
  rules: "recruiting.checkRules",
};

export interface FitReason {
  readonly check: ScreeningCheck;
  readonly outcome: "pass" | "fail" | "unknown";
  readonly key: string | null;
  readonly missing: readonly string[];
  readonly detail: string;
}

/** The screening's reasons as stored on the application; a reason this page cannot read is skipped. */
export function readFitReasons(raw: unknown): readonly FitReason[] {
  if (!Array.isArray(raw)) return [];
  const out: FitReason[] = [];
  for (const r of raw as readonly unknown[]) {
    if (r === null || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const check = o["check"];
    const outcome = o["outcome"];
    if (!(SCREENING_CHECKS as readonly unknown[]).includes(check)) continue;
    if (outcome !== "pass" && outcome !== "fail" && outcome !== "unknown") continue;
    out.push({
      check: check as ScreeningCheck,
      outcome,
      key: typeof o["key"] === "string" ? o["key"] : null,
      missing: Array.isArray(o["missing"])
        ? (o["missing"] as unknown[]).filter((m): m is string => typeof m === "string")
        : [],
      detail: typeof o["detail"] === "string" ? o["detail"] : "",
    });
  }
  return out;
}

/** A screening question as an opening stores it (`screening_questions`). */
export interface ScreeningQuestion {
  readonly key: string;
  readonly question: string;
  readonly questionAr?: string;
  readonly kind: "yes_no" | "number" | "text" | "choice";
  readonly required?: boolean;
  readonly options?: readonly string[];
  readonly knockout?:
    | { readonly equals: boolean }
    | { readonly min: number }
    | { readonly oneOf: readonly string[] };
}

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * The questions an editor typed as JSON, checked as far as this page can before the server decides:
 * a parse error or a question without a key or a kind is said here, and the server's own schema is
 * the authority (`recruiting_screening_rules_invalid`).
 */
export function parseQuestionsJson(
  text: string,
):
  | { readonly ok: true; readonly questions: readonly ScreeningQuestion[] }
  | { readonly ok: false; readonly message: string } {
  if (text.trim() === "") return { ok: true, questions: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: tr("recruiting.questionsNotJson") };
  }
  if (!Array.isArray(raw)) return { ok: false, message: tr("recruiting.questionsNotList") };
  const seen = new Set<string>();
  for (const q of raw as readonly unknown[]) {
    const o = q !== null && typeof q === "object" ? (q as Record<string, unknown>) : {};
    const key = o["key"];
    if (
      typeof key !== "string" ||
      !KEY_RE.test(key) ||
      typeof o["question"] !== "string" ||
      o["question"] === ""
    ) {
      return { ok: false, message: tr("recruiting.questionNeedsKey") };
    }
    if (!["yes_no", "number", "text", "choice"].includes(String(o["kind"]))) {
      return { ok: false, message: tr("recruiting.questionNeedsKind", { key }) };
    }
    if (seen.has(key)) return { ok: false, message: tr("recruiting.questionKeyRepeated", { key }) };
    seen.add(key);
  }
  return { ok: true, questions: raw as ScreeningQuestion[] };
}

/** The public apply link for a workspace's careers page, from the server's answer. */
export function careersPageUrl(origin: string, path: string | null): string | null {
  return path === null ? null : `${origin.replace(/\/$/, "")}${path}`;
}

async function readError(res: Response): Promise<never> {
  const text = await res.text().catch(() => "");
  throw new ApiError(res.status, text);
}

async function postJson(url: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (handleUnauthorized(res)) return {};
  if (!res.ok) return readError(res);
  return (await res.json()) as Record<string, unknown>;
}

export const OVERRIDE_PATH = (id: string): string =>
  `/api/v1/recruiting/applications/${encodeURIComponent(id)}/override`;
export const HIRE_PATH = (id: string): string =>
  `/api/v1/recruiting/applications/${encodeURIComponent(id)}/hire`;

/** Records a person's decision against the screening and moves the application where it sends it. */
export function overrideScreening(
  id: string,
  decision: "fit" | "not_fit",
  reason: string,
): Promise<Record<string, unknown>> {
  return postJson(OVERRIDE_PATH(id), { decision, reason });
}

export interface HireInput {
  readonly employeeNumber: string;
  readonly workEmail: string;
  readonly hireDate: string;
  readonly positionId?: string;
  readonly departmentId?: string;
}

/** Hires an offer: the application moves to hired and the employee is created, in one transaction. */
export function hireApplication(id: string, input: HireInput): Promise<Record<string, unknown>> {
  return postJson(HIRE_PATH(id), input);
}

export interface CareersLink {
  readonly served: boolean;
  readonly slug: string | null;
  readonly path: string | null;
}

/** The workspace's careers link, or null when this server does not answer the route. */
export async function fetchCareersLink(): Promise<CareersLink | null> {
  const res = await fetch("/api/v1/recruiting/careers", {
    headers: { accept: "application/json" },
  });
  if (handleUnauthorized(res)) return null;
  if (res.status === 404) return null;
  if (!res.ok) return readError(res);
  const body = (await res.json()) as Record<string, unknown>;
  return {
    served: body["served"] === true,
    slug: typeof body["slug"] === "string" ? body["slug"] : null,
    path: typeof body["path"] === "string" ? body["path"] : null,
  };
}

// ---- the public careers page ---------------------------------------------------------------------

const WORK_MODE_KEY: Readonly<Record<string, MessageKey>> = {
  on_site: "careers.workModeOnSite",
  hybrid: "careers.workModeHybrid",
  remote: "careers.workModeRemote",
};

const EMPLOYMENT_TYPE_KEY: Readonly<Record<string, MessageKey>> = {
  full_time: "careers.employmentFullTime",
  part_time: "careers.employmentPartTime",
  contractor: "careers.employmentContractor",
  intern: "careers.employmentIntern",
  temporary: "careers.employmentTemporary",
};

/**
 * A job's work mode and employment type in the visitor's language. The public page has no session and
 * so no schema to read the pack's labels from; a value this page does not know reads as the code.
 */
export function workModeLabel(value: string): string {
  const key = WORK_MODE_KEY[value];
  return key === undefined ? codeLabel(value) : tr(key);
}

export function employmentTypeLabel(value: string): string {
  const key = EMPLOYMENT_TYPE_KEY[value];
  return key === undefined ? codeLabel(value) : tr(key);
}

export interface PublicJob {
  readonly id: string;
  readonly title: string;
  readonly location: string | null;
  readonly workMode: string | null;
  readonly employmentType: string | null;
  readonly department: string | null;
  readonly closesOn: string | null;
  readonly postedAt: string | null;
}

export interface PublicQuestion {
  readonly key: string;
  readonly question: string;
  readonly questionAr?: string;
  readonly kind: "yes_no" | "number" | "text" | "choice";
  readonly required?: boolean;
  readonly options?: readonly string[];
}

export interface PublicJobDetail extends PublicJob {
  readonly description: string | null;
  readonly questions: readonly PublicQuestion[];
  readonly requiresWorkAuthorization: boolean;
}

export interface CareersListing {
  readonly company: { readonly name: string; readonly slug: string };
  readonly intro: string | null;
  readonly jobs: readonly PublicJob[];
}

export interface CareersJob {
  readonly company: { readonly name: string; readonly slug: string };
  readonly job: PublicJobDetail;
  readonly cvUpload: {
    readonly accepted: boolean;
    readonly maxBytes?: number;
    readonly contentTypes?: readonly string[];
  };
  readonly talentPoolMonths: number;
}

export type CareersRead<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "not_found" }
  | { readonly kind: "failed" };

const careersApi = (path: string): string => `/api/careers/${path}`;

async function readPublic<T>(path: string): Promise<CareersRead<T>> {
  try {
    const res = await fetch(careersApi(path), { headers: { accept: "application/json" } });
    if (res.status === 404) return { kind: "not_found" };
    if (!res.ok) return { kind: "failed" };
    return { kind: "ok", value: (await res.json()) as T };
  } catch {
    return { kind: "failed" };
  }
}

export function fetchCareersListing(slug: string): Promise<CareersRead<CareersListing>> {
  return readPublic(encodeURIComponent(slug));
}

export function fetchCareersJob(slug: string, jobId: string): Promise<CareersRead<CareersJob>> {
  return readPublic(`${encodeURIComponent(slug)}/jobs/${encodeURIComponent(jobId)}`);
}

export interface ApplicationSubmission {
  readonly givenName: string;
  readonly familyName: string;
  readonly email: string;
  readonly phone?: string;
  readonly location?: string;
  readonly headline?: string;
  readonly yearsExperience?: number;
  readonly skills?: string;
  readonly cvText?: string;
  readonly coverLetter?: string;
  readonly workAuthorization?: boolean;
  readonly answers?: Readonly<Record<string, string | number | boolean>>;
  readonly consentToProcess: true;
  readonly keepInPool: boolean;
  readonly cv?: {
    readonly filename: string;
    readonly contentType: string;
    readonly dataBase64: string;
  };
  readonly ce_hp_extra?: string;
}

/** What the server said to a submission: received, or a code and the fields to fix. */
export type SubmissionOutcome =
  | { readonly kind: "received" }
  | {
      readonly kind: "refused";
      readonly code: string;
      readonly fields: readonly string[];
      readonly retryAfter: number | null;
    };

export async function submitApplication(
  slug: string,
  jobId: string,
  body: ApplicationSubmission,
): Promise<SubmissionOutcome> {
  let res: Response;
  try {
    res = await fetch(
      careersApi(`${encodeURIComponent(slug)}/jobs/${encodeURIComponent(jobId)}/applications`),
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      },
    );
  } catch {
    return { kind: "refused", code: "upstream_unreachable", fields: [], retryAfter: null };
  }
  if (res.status === 202) return { kind: "received" };
  let doc: Record<string, unknown> = {};
  try {
    doc = (await res.json()) as Record<string, unknown>;
  } catch {
    doc = {};
  }
  const fields = Array.isArray(doc["fields"])
    ? (doc["fields"] as unknown[]).filter((f): f is string => typeof f === "string")
    : [];
  const retry = Number(res.headers.get("retry-after"));
  return {
    kind: "refused",
    code:
      typeof doc["error"] === "string"
        ? doc["error"]
        : res.status === 429
          ? "too_many_requests"
          : "unknown",
    fields,
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
  };
}

/** The sentence an applicant reads for a refusal code, in their language. */
export function submissionMessage(code: string): string {
  switch (code) {
    case "invalid_request":
      return tr("careers.fixHighlighted");
    case "too_many_requests":
      return tr("careers.tooMany");
    case "careers_application_too_large":
      return tr("careers.tooLarge");
    case "careers_cv_upload_unavailable":
      return tr("careers.cvNotAccepted");
    case "careers_not_found":
      return tr("careers.jobClosed");
    case "cross_site_request":
      return tr("careers.crossSite");
    default:
      return tr("careers.tryAgain");
  }
}

/** A file as base64, read in the browser. */
export async function fileAsBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

// ---- taking back consent (ADR-0570) ----------------------------------------------------------------

/** Why the server could give no withdrawal link, each with a sentence below. */
export const WITHDRAWAL_LINK_UNAVAILABLE = [
  "careers_not_served",
  "links_not_signed",
  "workspace_has_no_slug",
  "candidate_anonymised",
] as const;
export type WithdrawalLinkUnavailable = (typeof WITHDRAWAL_LINK_UNAVAILABLE)[number];

const WITHDRAWAL_LINK_UNAVAILABLE_KEY: Readonly<Record<WithdrawalLinkUnavailable, MessageKey>> = {
  careers_not_served: "recruiting.withdrawalLinkCareersNotServed",
  links_not_signed: "recruiting.withdrawalLinkNotSigned",
  workspace_has_no_slug: "recruiting.withdrawalLinkNoSlug",
  candidate_anonymised: "recruiting.withdrawalLinkAnonymised",
};

export function withdrawalLinkUnavailableSentence(reason: WithdrawalLinkUnavailable): string {
  return tr(WITHDRAWAL_LINK_UNAVAILABLE_KEY[reason]);
}

export type WithdrawalLink =
  | { readonly kind: "link"; readonly path: string }
  | { readonly kind: "unavailable"; readonly reason: WithdrawalLinkUnavailable };

/** The signed link a candidate follows to take back their consent, or why there is none. */
export async function fetchWithdrawalLink(candidateId: string): Promise<WithdrawalLink | null> {
  const res = await fetch(
    `/api/v1/recruiting/candidates/${encodeURIComponent(candidateId)}/withdrawal-link`,
    {
      headers: { accept: "application/json" },
    },
  );
  if (handleUnauthorized(res)) return null;
  if (!res.ok) return readError(res);
  const body = (await res.json()) as Record<string, unknown>;
  if (typeof body["path"] === "string") return { kind: "link", path: body["path"] };
  const reason = body["unavailable"];
  return (WITHDRAWAL_LINK_UNAVAILABLE as readonly unknown[]).includes(reason)
    ? { kind: "unavailable", reason: reason as WithdrawalLinkUnavailable }
    : null;
}

/**
 * What a withdrawal link carries, read from the page's query string: a candidate's record id and the
 * signed token. `null` when either is missing or not the shape the server signs, so the page says the
 * link is incomplete rather than posting something the server will refuse.
 */
export function withdrawalLinkParams(
  search: URLSearchParams,
): { readonly candidateId: string; readonly token: string } | null {
  const candidateId = search.get("c") ?? "";
  const token = search.get("t") ?? "";
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(candidateId) ||
    !/^[1-9][0-9]{0,5}\.[A-Za-z0-9_-]{43}$/.test(token)
  )
    return null;
  return { candidateId, token };
}

/**
 * What a withdrawal link carries, read from the page's address (ADR-0573): the fragment first —
 * `#c=…&t=…`, which a browser never sends to a server, so the token reaches no access log — then the
 * query, which is where ADR-0570's links put both and where links in emails already sent still do.
 * A fragment that names a complete link wins; an incomplete one falls back to the query.
 */
export function withdrawalLinkFromAddress(
  search: string,
  hash: string,
): { readonly candidateId: string; readonly token: string } | null {
  const fromFragment = withdrawalLinkParams(
    new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash),
  );
  return fromFragment ?? withdrawalLinkParams(new URLSearchParams(search));
}

/** Sends a withdrawal. The server answers one "received" whether or not the link named anybody. */
export async function submitConsentWithdrawal(
  slug: string,
  candidateId: string,
  token: string,
): Promise<SubmissionOutcome> {
  let res: Response;
  try {
    res = await fetch(careersApi(`${encodeURIComponent(slug)}/consent-withdrawals`), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ candidateId, token }),
    });
  } catch {
    return { kind: "refused", code: "upstream_unreachable", fields: [], retryAfter: null };
  }
  if (res.status === 202) return { kind: "received" };
  let doc: Record<string, unknown> = {};
  try {
    doc = (await res.json()) as Record<string, unknown>;
  } catch {
    doc = {};
  }
  const retry = Number(res.headers.get("retry-after"));
  return {
    kind: "refused",
    code:
      typeof doc["error"] === "string"
        ? doc["error"]
        : res.status === 429
          ? "too_many_requests"
          : "unknown",
    fields: [],
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
  };
}

/** The sentence an applicant reads when a withdrawal was not taken, in their language. */
export function withdrawalMessage(code: string): string {
  switch (code) {
    case "invalid_request":
      return tr("careers.withdrawIncomplete");
    case "too_many_requests":
      return tr("careers.withdrawTooMany");
    case "careers_withdrawal_unavailable":
      return tr("careers.withdrawUnavailable");
    case "cross_site_request":
      return tr("careers.crossSite");
    default:
      return tr("careers.withdrawTryAgain");
  }
}

/**
 * The place fields an interview is created with (ADR-0573): the address for an in-person interview,
 * the meeting link for a video call, nothing for a phone call or a blank entry. The server refuses the
 * other combinations; sending only the one the mode uses keeps a switched mode from carrying a stale value.
 */
export function interviewPlaceBody(mode: string, place: string): Record<string, string> {
  const value = place.trim();
  if (value === "") return {};
  if (mode === "in_person") return { location: value };
  if (mode === "video") return { meeting_link: value };
  return {};
}
