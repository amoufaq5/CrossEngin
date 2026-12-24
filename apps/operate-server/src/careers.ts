import { createHash, randomUUID } from "node:crypto";

import {
  DEFAULT_TALENT_POOL_MONTHS,
  publicScreeningQuestions,
  RECRUITING_ENTITY,
  type EntityRecord,
  type SettingsStore,
  type SystemWriteResult,
  type TenantEntityAccess,
} from "@crossengin/operate-runtime";
import { z } from "zod";

import type { SubmissionWindow } from "./access-requests.js";
import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import { normalizeEmail } from "./platform-users.js";

/**
 * A company's public careers page (ADR-0564): its open jobs, one job, and an application to it,
 * served to a visitor with no account.
 *
 * In front of the gateway for the login's and the access request's reason (ADR-0464):
 * `authenticate` runs before `match_route`, so a gateway route is behind a credential and an
 * applicant has none. The company is named by its workspace slug, and a workspace is listed **only**
 * when it published its careers page (`recruiting.careersPage`) — an unknown slug, an unpublished
 * page and a workspace that is not active answer one 404, so the route is not a directory of
 * workspaces.
 *
 * An application is written **through the gateway's own handlers** as a system actor of origin
 * `intake` (the system writer, ADR-0430), so the screening effect, the guards and the audit row are
 * the ones a recruiter's own entry meets. The answer to every submission the intake accepts or
 * absorbs — a new application, a repeat of one already made, a honeypot hit — is one 202 body, so
 * the route is not an oracle for who has applied.
 *
 * A returning applicant (the same address) is attached to their existing candidate record and the
 * record is **not** rewritten: anybody who knows an address could otherwise overwrite that person's
 * profile. What they submitted this time travels on the new application, which is what is screened.
 */

export const CAREERS_PATH_PREFIX = "/v1/public/careers/";
/** A body with no CV. */
export const CAREERS_MAX_BODY_BYTES = 64 * 1024;
/** A CV carried in the body, base64, is at most this many decoded bytes. */
export const CAREERS_MAX_CV_BYTES = 2 * 1024 * 1024;
/** The body cap when a CV may ride in it: the base64 of the CV plus the rest. */
export const CAREERS_MAX_BODY_BYTES_WITH_CV =
  Math.ceil((CAREERS_MAX_CV_BYTES * 4) / 3) + CAREERS_MAX_BODY_BYTES;
/**
 * The process-wide ceiling on public submissions a minute — applications and consent withdrawals
 * together. It bounds the server's write load; it is not what keeps one company's flood from
 * refusing another's applicants, which is the per-company window below (ADR-0570).
 */
export const CAREERS_SUBMISSIONS_PER_MINUTE = 60;
/**
 * The most public submissions one company's page takes a minute. A third of the ceiling, so a flood
 * aimed at one company leaves two thirds of the ceiling to every other; the ceiling still binds when
 * three or more companies are flooded at once, which is the price of keeping one.
 */
export const CAREERS_SUBMISSIONS_PER_MINUTE_PER_COMPANY = 20;
/** The most companies the per-company window remembers at once; see `CompanySubmissionWindows`. */
export const CAREERS_COMPANY_WINDOWS_MAX = 10_000;
/** Most open jobs a listing shows; a careers page is not a search engine. */
export const CAREERS_LISTING_LIMIT = 200;
export const CAREERS_CV_CONTENT_TYPES: readonly string[] = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
];

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface CareersTenant {
  readonly tenantId: string;
  readonly name: string;
  /**
   * Whether the workspace is active. Required: the job pages answer only an active workspace, while
   * a consent withdrawal must be heard for a workspace whatever its state (ADR-0570) — an applicant
   * does not stop being owed their withdrawal because the company was suspended.
   */
  readonly active: boolean;
}

/**
 * One window per company slug, so a flood of one company's page is refused at that company and not
 * at every company (ADR-0570). Keyed by the **slug in the path**, before the slug is resolved: keying
 * by tenant would cost a database read per flooded request, and an unknown slug counting the same as
 * a known one keeps the limit from being an oracle for which slugs exist.
 *
 * Bounded: a window is only remembered once the process ceiling has also admitted its request, so a
 * flood of invented slugs adds at most the ceiling's worth of entries a minute, and entries whose
 * minute has passed are dropped before the map may grow past `maxKeys`. Past it even then, the
 * request is refused rather than the map grown — the ceiling would have been exhausted anyway.
 */
export class CompanySubmissionWindows {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly maxKeys = CAREERS_COMPANY_WINDOWS_MAX,
  ) {}

  /** `null` when the company may take one more now, else the seconds until its window rolls. */
  peek(key: string, nowMs: number): number | null {
    const w = this.windows.get(key);
    if (w === undefined || nowMs - w.start >= this.windowMs || w.count < this.limit) return null;
    return Math.max(1, Math.ceil((w.start + this.windowMs - nowMs) / 1000));
  }

  /** Counts one admitted submission; `false` when the map is full and the request must be refused. */
  commit(key: string, nowMs: number): boolean {
    const w = this.windows.get(key);
    if (w !== undefined && nowMs - w.start < this.windowMs) {
      w.count += 1;
      return true;
    }
    if (w === undefined && this.windows.size >= this.maxKeys) {
      for (const [k, v] of this.windows)
        if (nowMs - v.start >= this.windowMs) this.windows.delete(k);
      if (this.windows.size >= this.maxKeys) return false;
    }
    this.windows.set(key, { start: nowMs, count: 1 });
    return true;
  }

  /** How many companies are remembered now; for tests and the boot line. */
  get size(): number {
    return this.windows.size;
  }
}

/** What the intake's own write is doing, which the audit row names (`intake:<operation>`). */
export type CareersIntakeOperation = "job_application" | "consent_withdrawal";

/** A new application the public page wrote, for the recruiters' notice (ADR-0570). */
export interface CareersApplicationReceived {
  readonly tenantId: string;
  readonly applicationId: string;
  readonly openingId: string;
  readonly openingTitle: string | null;
}

/**
 * The consent-withdrawal link's half of the intake (ADR-0570). `null` when this deployment cannot
 * verify a link — it has no credential pepper — and then the withdrawal route answers 503.
 */
export interface CareersWithdrawalWiring {
  readonly verify: (tenantId: string, candidateId: string, token: string) => boolean;
}

/** Stores a CV an applicant sent and answers the file id an entity's `file` field names. */
export interface CvStorage {
  readonly maxBytes: number;
  readonly contentTypes: ReadonlySet<string>;
  store(input: {
    readonly tenantId: string;
    readonly filename: string;
    readonly contentType: string;
    readonly bytes: Uint8Array;
    readonly intakeId: string;
  }): Promise<{ readonly fileId: string } | { readonly refused: string }>;
}

export interface CareersIntakeContext {
  /** An **active** tenant by slug, or null; never says why a slug is not answered. */
  readonly resolveTenant: (slug: string) => Promise<CareersTenant | null>;
  readonly settings: Pick<SettingsStore, "get">;
  /** The system writer bound to the tenant as the intake's actor, or null when it cannot serve it. */
  readonly access: (
    tenantId: string,
    intakeId: string,
    operation: CareersIntakeOperation,
  ) => Promise<TenantEntityAccess | null>;
  /** Null when this deployment has no object storage: an application is taken without a file. */
  readonly cvStorage: CvStorage | null;
  /** The process-wide ceiling. */
  readonly window: SubmissionWindow;
  /** One window per company, checked first, so one company's flood cannot spend the ceiling alone. */
  readonly companyWindows: CompanySubmissionWindows;
  /**
   * Told of each **new** application the page wrote, awaited before the 202 so the notice is in the
   * ledger when the applicant is told their application was received; a failure is reported through
   * `onError` and never changes the answer. Required and nullable: a deployment with no notification
   * store passes `null` and says so at boot, rather than a default that quietly tells nobody.
   */
  readonly onApplicationReceived: ((event: CareersApplicationReceived) => Promise<void>) | null;
  readonly withdrawal: CareersWithdrawalWiring | null;
  readonly clock?: () => Date;
  /** Called with the tenant and the outcome; never with an applicant's name or address. */
  readonly onSubmitted?: (
    tenantId: string,
    outcome: "applied" | "absorbed",
    applicationId: string | null,
  ) => void;
  /**
   * Called when a withdrawal link was honoured, with the tenant and what was done; never with the
   * candidate's id, which would let a log reader link the withdrawal to the application it ended.
   */
  readonly onWithdrawn?: (
    tenantId: string,
    outcome: "anonymised" | "pool_consent_withdrawn",
  ) => void;
  readonly onError?: (err: unknown) => void;
}

function careersJson(
  status: number,
  body: unknown,
  extra: Readonly<Record<string, string>> = {},
): RawHttpResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

const RECEIVED = { status: "received" } as const;
const NOT_FOUND = {
  error: "careers_not_found",
  detail: "there is no published careers page or open job at this address",
} as const;

export type CareersRoute =
  | { readonly kind: "listing"; readonly slug: string }
  | { readonly kind: "withdraw"; readonly slug: string }
  | { readonly kind: "job"; readonly slug: string; readonly jobId: string }
  | { readonly kind: "apply"; readonly slug: string; readonly jobId: string }
  | { readonly kind: "unknown" };

/** The careers route a path names, or `null` when it is not under the careers prefix at all. */
export function careersRouteOf(url: string): CareersRoute | null {
  const path = url.split("?")[0] ?? "";
  if (!path.startsWith(CAREERS_PATH_PREFIX)) return null;
  const parts = path.slice(CAREERS_PATH_PREFIX.length).split("/");
  const [slug, jobs, jobId, applications] = parts;
  if (slug === undefined || !SLUG_RE.test(slug)) return { kind: "unknown" };
  if (parts.length === 1) return { kind: "listing", slug };
  if (parts.length === 2 && jobs === CAREERS_WITHDRAWAL_SEGMENT) return { kind: "withdraw", slug };
  if (jobs !== "jobs" || jobId === undefined || !ID_RE.test(jobId)) return { kind: "unknown" };
  if (parts.length === 3) return { kind: "job", slug, jobId };
  if (parts.length === 4 && applications === "applications") return { kind: "apply", slug, jobId };
  return { kind: "unknown" };
}

export function isCareersApplyPath(url: string): boolean {
  return careersRouteOf(url)?.kind === "apply";
}

/** The path segment of the consent-withdrawal route: `POST /v1/public/careers/<slug>/consent-withdrawals`. */
export const CAREERS_WITHDRAWAL_SEGMENT = "consent-withdrawals";

/**
 * Whether a request is one of the careers page's public submissions — an application or a consent
 * withdrawal — which the pre-authentication limiter counts (ADR-0464's reason, ADR-0570).
 */
export function isCareersSubmissionPath(url: string): boolean {
  const kind = careersRouteOf(url)?.kind;
  return kind === "apply" || kind === "withdraw";
}

function text(r: EntityRecord | null, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** An opening a visitor may see: open, and not past the day it closes. */
function isListed(opening: EntityRecord | null, today: string): opening is EntityRecord {
  if (opening === null || text(opening, "status") !== "open") return false;
  const closes = text(opening, "closes_on");
  return closes === null || closes >= today;
}

function jobSummary(opening: EntityRecord, departments: ReadonlyMap<string, string>) {
  const department = text(opening, "department_id");
  return {
    id: text(opening, "id"),
    title: text(opening, "title"),
    location: text(opening, "location"),
    workMode: text(opening, "work_mode"),
    employmentType: text(opening, "employment_type"),
    department: department === null ? null : (departments.get(department) ?? null),
    closesOn: text(opening, "closes_on"),
    postedAt: text(opening, "published_at"),
  };
}

const AnswerValue = z.union([z.string().max(2000), z.number().finite(), z.boolean()]);

const ApplicationBodySchema = z
  .object({
    givenName: z.string().trim().min(1).max(100),
    familyName: z.string().trim().min(1).max(100),
    email: z.string().trim().max(254).email(),
    phone: z
      .string()
      .trim()
      .max(32)
      .regex(/^\+?[0-9 ()-]{6,32}$/)
      .optional(),
    location: z.string().trim().max(200).optional(),
    headline: z.string().trim().max(200).optional(),
    yearsExperience: z.number().min(0).max(60).optional(),
    skills: z.string().max(2000).optional(),
    cvText: z.string().max(20_000).optional(),
    coverLetter: z.string().max(5000).optional(),
    workAuthorization: z.boolean().optional(),
    answers: z.record(z.string().max(40), AnswerValue).optional(),
    consentToProcess: z.literal(true),
    keepInPool: z.boolean(),
    cv: z
      .object({
        filename: z.string().trim().min(1).max(200),
        contentType: z.string().min(1).max(120),
        dataBase64: z.string().min(1),
      })
      .strict()
      .optional(),
    // The honeypot: a name no browser autofills, so a person leaves it empty and a form-filling bot does not.
    ce_hp_extra: z.string().max(500).optional(),
  })
  .strict();

/** A withdrawal carries two short strings; anything larger is not one. */
const WITHDRAWAL_MAX_BODY_BYTES = 2048;

const WithdrawalBodySchema = z
  .object({
    candidateId: z.string().regex(ID_RE),
    token: z.string().min(1).max(200),
  })
  .strict();

/** `undefined` and an all-blank string are the same absence; a field the form left empty is not a value. */
function present(v: string | undefined): string | undefined {
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

/**
 * The public careers interceptor. Answers `null` for a path outside the careers prefix so the
 * caller falls through to the gateway.
 */
export function buildCareersIntake(
  ctx: CareersIntakeContext,
): (raw: RawHttpRequest, body: Uint8Array | null) => Promise<RawHttpResponse | null> {
  const clock = ctx.clock ?? ((): Date => new Date());

  const publishedTenant = async (
    slug: string,
  ): Promise<{ tenant: CareersTenant; intro: string | null; poolMonths: number } | null> => {
    const tenant = await ctx.resolveTenant(slug);
    if (tenant === null || !tenant.active) return null;
    const settings = (await ctx.settings.get(tenant.tenantId)).recruiting;
    if (settings?.careersPage !== true) return null;
    return {
      tenant,
      intro: settings.careersIntro ?? null,
      poolMonths: settings.talentPoolMonths ?? DEFAULT_TALENT_POOL_MONTHS,
    };
  };

  /**
   * The per-company window first and the ceiling second, and the company counted only once the
   * ceiling admitted too — so a company over its own limit spends none of the ceiling, and a request
   * the ceiling refused leaves no entry behind.
   */
  const admitSubmission = (slug: string, nowMs: number, what: string): RawHttpResponse | null => {
    const refuse = (seconds: number): RawHttpResponse =>
      careersJson(
        429,
        { error: "too_many_requests", detail: `too many ${what} right now; try again shortly` },
        {
          "retry-after": seconds.toString(),
        },
      );
    const companyWait = ctx.companyWindows.peek(slug, nowMs);
    if (companyWait !== null) return refuse(companyWait);
    const ceilingWait = ctx.window.admit(nowMs);
    if (ceilingWait !== null) return refuse(ceilingWait);
    if (!ctx.companyWindows.commit(slug, nowMs)) return refuse(60);
    return null;
  };

  const departmentNames = async (
    access: TenantEntityAccess,
    openings: readonly EntityRecord[],
  ): Promise<Map<string, string>> => {
    const names = new Map<string, string>();
    for (const id of new Set(
      openings.map((o) => text(o, "department_id")).filter((d): d is string => d !== null),
    )) {
      const d = await access.read("Department", id);
      const name = text(d, "name");
      if (name !== null) names.set(id, name);
    }
    return names;
  };

  const listing = async (slug: string): Promise<RawHttpResponse> => {
    const page = await publishedTenant(slug);
    if (page === null) return careersJson(404, NOT_FOUND);
    const access = await ctx.access(page.tenant.tenantId, randomUUID(), "job_application");
    if (access === null)
      return careersJson(503, {
        error: "careers_unavailable",
        detail: "this careers page cannot be served right now",
      });
    const today = clock().toISOString().slice(0, 10);
    const open = (
      await access.readAll(
        RECRUITING_ENTITY.opening,
        { filters: [{ field: "status", op: "eq", value: "open" }] },
        { ceiling: CAREERS_LISTING_LIMIT * 5, computing: "the careers page's open jobs" },
      )
    )
      .filter((o) => isListed(o, today))
      .sort((a, b) => (text(b, "published_at") ?? "").localeCompare(text(a, "published_at") ?? ""))
      .slice(0, CAREERS_LISTING_LIMIT);
    const departments = await departmentNames(access, open);
    return careersJson(200, {
      company: { name: page.tenant.name, slug },
      intro: page.intro,
      jobs: open.map((o) => jobSummary(o, departments)),
    });
  };

  const job = async (slug: string, jobId: string): Promise<RawHttpResponse> => {
    const page = await publishedTenant(slug);
    if (page === null) return careersJson(404, NOT_FOUND);
    const access = await ctx.access(page.tenant.tenantId, randomUUID(), "job_application");
    if (access === null)
      return careersJson(503, {
        error: "careers_unavailable",
        detail: "this careers page cannot be served right now",
      });
    const opening = await access.read(RECRUITING_ENTITY.opening, jobId);
    if (!isListed(opening, clock().toISOString().slice(0, 10))) return careersJson(404, NOT_FOUND);
    const departments = await departmentNames(access, [opening]);
    return careersJson(200, {
      company: { name: page.tenant.name, slug },
      job: {
        ...jobSummary(opening, departments),
        description: text(opening, "description"),
        // Never the answer a knockout requires: only the question, its kind and its choices.
        questions: publicScreeningQuestions(opening),
        requiresWorkAuthorization: opening["requires_work_authorization"] === true,
      },
      cvUpload:
        ctx.cvStorage === null
          ? { accepted: false }
          : {
              accepted: true,
              maxBytes: Math.min(ctx.cvStorage.maxBytes, CAREERS_MAX_CV_BYTES),
              contentTypes: CAREERS_CV_CONTENT_TYPES.filter((t) =>
                ctx.cvStorage!.contentTypes.has(t),
              ),
            },
      talentPoolMonths: page.poolMonths,
    });
  };

  const apply = async (
    slug: string,
    jobId: string,
    body: Uint8Array | null,
  ): Promise<RawHttpResponse> => {
    const now = clock();
    const limited = admitSubmission(slug, now.getTime(), "applications");
    if (limited !== null) return limited;
    // Field paths and nothing else from the parse: an anonymous caller is told which field to fix and
    // never the validator's wording, which can quote what was sent.
    const cap = ctx.cvStorage === null ? CAREERS_MAX_BODY_BYTES : CAREERS_MAX_BODY_BYTES_WITH_CV;
    if (body !== null && body.byteLength > cap) {
      return careersJson(413, {
        error: "careers_application_too_large",
        detail: "the application is larger than this page accepts",
      });
    }
    let raw: unknown;
    try {
      const t = body === null ? "" : new TextDecoder().decode(body);
      raw = JSON.parse(t === "" ? "{}" : t);
    } catch {
      return careersJson(400, { error: "invalid_request", detail: "the application is not JSON" });
    }
    const parsed = ApplicationBodySchema.safeParse(raw);
    if (!parsed.success) {
      const fields = [
        ...new Set(parsed.error.issues.map((i) => i.path.join(".")).filter((p) => p !== "")),
      ];
      return careersJson(400, {
        error: "invalid_request",
        detail: "some fields need correcting",
        fields,
      });
    }
    const req = parsed.data;
    if (req.ce_hp_extra !== undefined && req.ce_hp_extra.trim() !== "")
      return careersJson(202, RECEIVED);

    const page = await publishedTenant(slug);
    if (page === null) return careersJson(404, NOT_FOUND);
    const intakeId = randomUUID();
    const access = await ctx.access(page.tenant.tenantId, intakeId, "job_application");
    if (access === null)
      return careersJson(503, {
        error: "careers_unavailable",
        detail: "applications cannot be taken right now",
      });
    const opening = await access.read(RECRUITING_ENTITY.opening, jobId);
    if (!isListed(opening, now.toISOString().slice(0, 10))) return careersJson(404, NOT_FOUND);

    // Answers to questions the opening does not ask are refused, and a required one must be there.
    const questions = publicScreeningQuestions(opening);
    const answers = req.answers ?? {};
    const declared = new Set(questions.map((q) => q.key));
    const badAnswers = [
      ...Object.keys(answers).filter((k) => !declared.has(k)),
      ...questions
        .filter((q) => q.required === true)
        .filter((q) => {
          const v = answers[q.key];
          return v === undefined || (typeof v === "string" && v.trim() === "");
        })
        .map((q) => q.key),
    ].map((k) => `answers.${k}`);
    if (badAnswers.length > 0) {
      return careersJson(400, {
        error: "invalid_request",
        detail: "some answers need correcting",
        fields: [...new Set(badAnswers)],
      });
    }

    let cvBytes: Uint8Array | null = null;
    if (req.cv !== undefined) {
      if (ctx.cvStorage === null) {
        return careersJson(400, {
          error: "careers_cv_upload_unavailable",
          detail: "this page takes applications without a CV file; paste the CV's text instead",
        });
      }
      const decoded = Buffer.from(req.cv.dataBase64, "base64");
      const max = Math.min(ctx.cvStorage.maxBytes, CAREERS_MAX_CV_BYTES);
      if (
        decoded.byteLength === 0 ||
        decoded.byteLength > max ||
        !CAREERS_CV_CONTENT_TYPES.includes(req.cv.contentType) ||
        !ctx.cvStorage.contentTypes.has(req.cv.contentType)
      ) {
        return careersJson(400, {
          error: "invalid_request",
          detail: "the CV file is too large or of a kind this page does not take",
          fields: ["cv"],
        });
      }
      cvBytes = new Uint8Array(decoded);
    }

    try {
      const email = normalizeEmail(req.email);
      // The same address applying again is the same person; an anonymised record is no one.
      const known = (
        await access.readAll(
          RECRUITING_ENTITY.candidate,
          { filters: [{ field: "email", op: "eq", value: email }] },
          { ceiling: 50, computing: "the candidates with this address" },
        )
      ).find((c) => text(c, "pool_status") !== "anonymised");
      let candidateId = known === undefined ? null : text(known, "id");
      if (candidateId !== null) {
        const prior = await access.readAll(
          RECRUITING_ENTITY.application,
          {
            filters: [
              { field: "candidate_id", op: "eq", value: candidateId },
              { field: "opening_id", op: "eq", value: jobId },
            ],
          },
          { ceiling: 10, computing: "this candidate's applications to the opening" },
        );
        if (prior.length > 0) {
          ctx.onSubmitted?.(page.tenant.tenantId, "absorbed", null);
          return careersJson(202, RECEIVED);
        }
      }

      let cvFile: string | null = null;
      if (cvBytes !== null && req.cv !== undefined) {
        const stored = await ctx.cvStorage!.store({
          tenantId: page.tenant.tenantId,
          filename: req.cv.filename,
          contentType: req.cv.contentType,
          bytes: cvBytes,
          intakeId,
        });
        if ("refused" in stored) {
          ctx.onError?.(new Error(`careers CV not stored: ${stored.refused}`));
          return careersJson(503, {
            error: "careers_unavailable",
            detail: "the CV could not be stored; try again shortly",
          });
        }
        cvFile = stored.fileId;
      }

      const declaredByApplicant = {
        ...(present(req.location) !== undefined ? { location: present(req.location) } : {}),
        ...(req.yearsExperience !== undefined ? { years_experience: req.yearsExperience } : {}),
        ...(present(req.skills) !== undefined ? { skills: present(req.skills) } : {}),
        ...(present(req.cvText) !== undefined ? { cv_text: present(req.cvText) } : {}),
      };
      if (candidateId === null) {
        const created = await access.create(RECRUITING_ENTITY.candidate, {
          given_name: req.givenName,
          family_name: req.familyName,
          email,
          ...(present(req.phone) !== undefined ? { phone: present(req.phone) } : {}),
          ...(present(req.headline) !== undefined ? { headline: present(req.headline) } : {}),
          ...declaredByApplicant,
          pool_consent: req.keepInPool,
        });
        candidateId = writtenId(created);
        if (candidateId === null) return refusedWrite(ctx, created);
      }
      const application = await access.create(RECRUITING_ENTITY.application, {
        opening_id: jobId,
        candidate_id: candidateId,
        source: "careers_page",
        ...declaredByApplicant,
        // On the application only: an uploaded file is bound to the one entity and field it was
        // uploaded for (ADR-0487), and the applicant's CV file belongs to this application.
        ...(cvFile !== null ? { cv_file: cvFile } : {}),
        ...(req.workAuthorization !== undefined
          ? { has_work_authorization: req.workAuthorization }
          : {}),
        ...(Object.keys(answers).length > 0 ? { answers } : {}),
        ...(present(req.coverLetter) !== undefined
          ? { cover_letter: present(req.coverLetter) }
          : {}),
        consent_to_process: true,
      });
      if (application.kind === "refused") {
        // A concurrent submission of the same application, or a job that closed in between: the first
        // is the answer the repeat would have had, the second the answer a visitor gets for any closed job.
        if (application.error === "recruiting_duplicate_application") {
          ctx.onSubmitted?.(page.tenant.tenantId, "absorbed", null);
          return careersJson(202, RECEIVED);
        }
        if (application.error === "recruiting_opening_not_open") return careersJson(404, NOT_FOUND);
        return refusedWrite(ctx, application);
      }
      const applicationId = writtenId(application);
      ctx.onSubmitted?.(page.tenant.tenantId, "applied", applicationId);
      if (applicationId !== null && ctx.onApplicationReceived !== null) {
        try {
          await ctx.onApplicationReceived({
            tenantId: page.tenant.tenantId,
            applicationId,
            openingId: jobId,
            openingTitle: text(opening, "title"),
          });
        } catch (err) {
          // The application is written and the applicant is owed the same answer as ever; a notice
          // that could not be recorded is the deployment's to hear about, not the applicant's.
          ctx.onError?.(err);
        }
      }
      return careersJson(202, RECEIVED);
    } catch (err) {
      ctx.onError?.(err);
      return careersJson(503, {
        error: "careers_unavailable",
        detail: "applications cannot be taken right now",
      });
    }
  };

  /**
   * An applicant taking back their consent through the signed link (ADR-0570). Every request the
   * route can parse is answered with the **same 202** whether the link was valid, the candidate was
   * found, or anything was done — so the route says nothing about who applied where. The one answer
   * that differs is reachable only with a valid link: a workspace that cannot be written right now
   * answers 503, because telling the holder of a genuine link "received" when nothing was removed
   * would be a false statement about their data, and a valid link proves they already know the rest.
   *
   * Not gated on the careers page being published: a company that unpublished its page still holds
   * the applicant's details, and the applicant is still owed their withdrawal.
   */
  const withdraw = async (slug: string, body: Uint8Array | null): Promise<RawHttpResponse> => {
    const now = clock();
    const limited = admitSubmission(slug, now.getTime(), "requests");
    if (limited !== null) return limited;
    if (body !== null && body.byteLength > WITHDRAWAL_MAX_BODY_BYTES) {
      return careersJson(413, {
        error: "careers_application_too_large",
        detail: "the request is larger than this page accepts",
      });
    }
    let raw: unknown;
    try {
      const t = body === null ? "" : new TextDecoder().decode(body);
      raw = JSON.parse(t === "" ? "{}" : t);
    } catch {
      return careersJson(400, { error: "invalid_request", detail: "the request is not JSON" });
    }
    const parsed = WithdrawalBodySchema.safeParse(raw);
    if (!parsed.success) {
      const fields = [
        ...new Set(parsed.error.issues.map((i) => i.path.join(".")).filter((p) => p !== "")),
      ];
      return careersJson(400, {
        error: "invalid_request",
        detail: "the link is incomplete; open it again from the message it came in",
        fields,
      });
    }
    if (ctx.withdrawal === null) {
      return careersJson(503, {
        error: "careers_withdrawal_unavailable",
        detail:
          "this server cannot check withdrawal links; write to the company to withdraw your consent",
      });
    }
    const { candidateId, token } = parsed.data;
    const tenant = await ctx.resolveTenant(slug);
    if (tenant === null || !ctx.withdrawal.verify(tenant.tenantId, candidateId, token))
      return careersJson(202, RECEIVED);
    const unavailable = careersJson(503, {
      error: "careers_unavailable",
      detail: "your request cannot be taken right now; try again later or write to the company",
    });
    if (!tenant.active) return unavailable;
    try {
      const access = await ctx.access(tenant.tenantId, randomUUID(), "consent_withdrawal");
      if (access === null) return unavailable;
      const candidate = await access.read(RECRUITING_ENTITY.candidate, candidateId);
      const status = text(candidate, "pool_status");
      if (candidate === null || status === null || status === "anonymised")
        return careersJson(202, RECEIVED);
      if (status === "hired") {
        // A hired candidate's application is the record of their hire, held under their employment
        // and not under the pool consent; what the consent covered — being kept for other roles — ends.
        if (candidate["pool_consent"] === true) {
          const r = await access.update(RECRUITING_ENTITY.candidate, candidateId, {
            pool_consent: false,
          });
          if (r.kind === "refused") return refusedWithdrawal(ctx, r, unavailable);
        }
        ctx.onWithdrawn?.(tenant.tenantId, "pool_consent_withdrawn");
        return careersJson(202, RECEIVED);
      }
      const r = await access.transition(RECRUITING_ENTITY.candidate, candidateId, "anonymise");
      // Anonymised in between by somebody else (the expiry job, a recruiter): what was asked for is done.
      if (r.kind === "refused" && r.status !== 409) return refusedWithdrawal(ctx, r, unavailable);
      if (r.kind === "written") ctx.onWithdrawn?.(tenant.tenantId, "anonymised");
      return careersJson(202, RECEIVED);
    } catch (err) {
      ctx.onError?.(err);
      return unavailable;
    }
  };

  return async (raw, body) => {
    const route = careersRouteOf(raw.url);
    if (route === null) return null;
    const method = raw.method.toUpperCase();
    try {
      switch (route.kind) {
        case "unknown":
          return careersJson(404, NOT_FOUND);
        case "listing":
          if (method !== "GET")
            return careersJson(
              405,
              { error: "method_not_allowed", detail: "this address is read with GET" },
              { allow: "GET" },
            );
          return await listing(route.slug);
        case "job":
          if (method !== "GET")
            return careersJson(
              405,
              { error: "method_not_allowed", detail: "this address is read with GET" },
              { allow: "GET" },
            );
          return await job(route.slug, route.jobId);
        case "apply":
          if (method !== "POST")
            return careersJson(
              405,
              { error: "method_not_allowed", detail: "an application is sent with POST" },
              { allow: "POST" },
            );
          return await apply(route.slug, route.jobId, body);
        case "withdraw":
          if (method !== "POST")
            return careersJson(
              405,
              { error: "method_not_allowed", detail: "a withdrawal is sent with POST" },
              { allow: "POST" },
            );
          return await withdraw(route.slug, body);
      }
    } catch (err) {
      ctx.onError?.(err);
      return careersJson(503, {
        error: "careers_unavailable",
        detail: "this careers page cannot be served right now",
      });
    }
  };
}

function writtenId(result: SystemWriteResult): string | null {
  if (result.kind !== "written") return null;
  const id = result.record?.["id"];
  return typeof id === "string" ? id : null;
}

/** A write the intake's own actor was refused: logged by code, answered as unavailable. */
function refusedWrite(ctx: CareersIntakeContext, result: SystemWriteResult): RawHttpResponse {
  if (result.kind === "refused") {
    ctx.onError?.(
      new Error(
        `careers intake write refused: ${result.operationId} ${result.status.toString()} ${result.error}`,
      ),
    );
  }
  return careersJson(503, {
    error: "careers_unavailable",
    detail: "applications cannot be taken right now",
  });
}

/** A withdrawal write the intake's actor was refused: logged by code, answered as unavailable. */
function refusedWithdrawal(
  ctx: CareersIntakeContext,
  result: SystemWriteResult,
  unavailable: RawHttpResponse,
): RawHttpResponse {
  if (result.kind === "refused") {
    ctx.onError?.(
      new Error(
        `careers consent withdrawal refused: ${result.operationId} ${result.status.toString()} ${result.error}`,
      ),
    );
  }
  return unavailable;
}

/** A content digest a stored CV is checked against, so a truncated upload is not accepted as whole. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The uploader recorded on a CV the careers page stored. `meta.files.uploaded_by` is a uuid shape
 * and an anonymous applicant is no `meta.users` row, so the file names this fixed id rather than a
 * person; the JobApplication beside it says whose CV it is, and the audit row names the intake.
 */
export const CAREERS_INTAKE_UPLOADER_ID = "00000000-0000-4000-8000-00000000ca5e";

interface CvFileService {
  readonly limits: { readonly maxBytes: number; readonly contentTypes: ReadonlySet<string> };
  requestUpload(input: {
    readonly tenantId: string;
    readonly actor: {
      readonly principalId: string | null;
      readonly userId: string | null;
      readonly roles: readonly string[];
      readonly requestId: string;
    };
    readonly entity: string;
    readonly field: string;
    readonly filename: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly checksumSha256: string | null;
    readonly dataClass: "pii";
  }): Promise<
    | {
        readonly ok: true;
        readonly file: { readonly id: string };
        readonly upload: {
          readonly url: string;
          readonly headers: Readonly<Record<string, string>>;
        };
      }
    | { readonly ok: false; readonly refusal: string; readonly detail: string }
  >;
  completeUpload(
    tenantId: string,
    file: { readonly id: string },
    actor: {
      readonly principalId: string | null;
      readonly userId: string | null;
      readonly roles: readonly string[];
      readonly requestId: string;
    },
  ): Promise<
    | { readonly ok: true; readonly file: { readonly id: string } }
    | { readonly ok: false; readonly refusal: string; readonly detail: string }
  >;
}

/**
 * A CV stored through the deployment's own object storage (ADR-0487), the way a signed-in upload
 * is: the file row and its audit record first, then the bytes PUT to the presigned URL, then the
 * completion that checks the size and the digest. The server performs the PUT itself because the
 * applicant has no session to hold a presigned URL with. A failure at any step answers `refused`
 * and the intake takes the application without its file rather than losing it.
 */
export function cvStorageFromFileService(
  files: CvFileService,
  fetchFn: (
    url: string,
    init: { method: string; headers: Record<string, string>; body: Uint8Array },
  ) => Promise<{ ok: boolean; status: number }>,
): CvStorage {
  const contentTypes = new Set(
    CAREERS_CV_CONTENT_TYPES.filter((t) => files.limits.contentTypes.has(t)),
  );
  return {
    maxBytes: Math.min(CAREERS_MAX_CV_BYTES, files.limits.maxBytes),
    contentTypes,
    store: async (input) => {
      const actor = {
        principalId: CAREERS_INTAKE_UPLOADER_ID,
        userId: null,
        roles: [],
        requestId: `req_intake_${input.intakeId}`,
      };
      const requested = await files.requestUpload({
        tenantId: input.tenantId,
        actor,
        entity: RECRUITING_ENTITY.application,
        field: "cv_file",
        filename: input.filename,
        contentType: input.contentType,
        sizeBytes: input.bytes.byteLength,
        checksumSha256: sha256Hex(input.bytes),
        dataClass: "pii",
      });
      if (!requested.ok) return { refused: requested.refusal };
      const put = await fetchFn(requested.upload.url, {
        method: "PUT",
        headers: { ...requested.upload.headers },
        body: input.bytes,
      });
      if (!put.ok) return { refused: `object_store_${put.status.toString()}` };
      const completed = await files.completeUpload(input.tenantId, requested.file, actor);
      if (!completed.ok) return { refused: completed.refusal };
      return { fileId: completed.file.id };
    },
  };
}
