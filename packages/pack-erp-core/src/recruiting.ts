import type { EntityPermissions, RoleDefinition } from "@crossengin/auth";
import type { JobDeclaration } from "@crossengin/jobs";
import type { EntityLifecycleWorkflow, Workflow } from "@crossengin/kernel/workflow";
import type { Entity, Relation } from "@crossengin/types/meta-schema";
import { ListViewSchema, type ListView, type ViewDeclaration } from "@crossengin/views";

/**
 * Recruiting (ADR-0564): an applicant tracking system inside the ERP, so a company publishes its
 * openings, takes applications on a public careers page, has them screened by rules it declares, and
 * keeps the applicants who do not fit an opening in a talent pool for later roles.
 *
 * Four entities. A **Candidate** is a person; a **JobApplication** is that person applying to one
 * **JobOpening**, carrying what they declared for that application (so a returning applicant's new
 * answers are screened without rewriting the profile a stranger who knows their address could
 * otherwise overwrite); an **Interview** is a meeting about one application. Screening is a write
 * effect in `@crossengin/operate-runtime`'s `recruiting.ts`, keyed on the field names below.
 *
 * Personal data is classified `pii` field by field with an explicit grant on each (ADR-0339 — an
 * ungranted classified field is readable by nobody), and the grants are the recruiting staff's:
 * `erp_viewer` may read an opening, never an applicant.
 */

const AUDITABLE = ["auditable"] as const;
export const RECRUITING_MODULE = "recruiting";

export const EMPLOYMENT_TYPES = [
  "full_time",
  "part_time",
  "contractor",
  "intern",
  "temporary",
] as const;
export const APPLICATION_SOURCES = [
  "careers_page",
  "referral",
  "agency",
  "manual",
  "talent_pool",
] as const;
export const APPLICATION_STAGES = [
  "new",
  "screening",
  "shortlisted",
  "interview",
  "offer",
  "hired",
  "rejected",
  "talent_pool",
] as const;
export const FIT_RESULTS = ["fit", "not_fit", "needs_review"] as const;
export const CANDIDATE_POOL_STATES = ["active", "pooled", "hired", "anonymised"] as const;

export const JOB_OPENING_ENTITY: Entity = {
  name: "JobOpening",
  module: RECRUITING_MODULE,
  traits: [...AUDITABLE],
  fields: [
    { name: "title", type: { kind: "text", maxLength: 200 }, required: true, indexed: true },
    { name: "department_id", type: { kind: "reference", target: "Department" }, indexed: true },
    { name: "position_id", type: { kind: "reference", target: "Position" }, indexed: true },
    { name: "hiring_manager_id", type: { kind: "reference", target: "Employee" }, indexed: true },
    { name: "location", type: { kind: "text", maxLength: 200 } },
    {
      name: "work_mode",
      type: { kind: "enum", values: ["on_site", "hybrid", "remote"] },
      required: true,
      default: { kind: "literal", value: "on_site" },
    },
    {
      name: "employment_type",
      type: { kind: "enum", values: [...EMPLOYMENT_TYPES] },
      required: true,
      default: { kind: "literal", value: "full_time" },
    },
    { name: "description", type: { kind: "long_text" } },
    {
      name: "status",
      type: { kind: "enum", values: ["draft", "open", "paused", "closed"] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    { name: "closes_on", type: { kind: "date" } },
    // The screening rules (ADR-0564), read by the screening effect and never by a model.
    {
      name: "auto_screening",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: true },
    },
    { name: "min_years_experience", type: { kind: "integer", min: 0, max: 60 } },
    { name: "required_skills", type: { kind: "long_text" } },
    { name: "accepted_locations", type: { kind: "long_text" } },
    {
      name: "requires_work_authorization",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    { name: "screening_questions", type: { kind: "json" } },
    // Stamped when the opening is first published; the careers page dates a job by it.
    { name: "published_at", type: { kind: "datetime" } },
  ],
  indexes: [{ fields: ["status"] }],
};

export const CANDIDATE_ENTITY: Entity = {
  name: "Candidate",
  erasure: {
    action: "delete",
    reason:
      "An applicant's record exists only for recruiting; nothing obliges keeping it once they ask for it to be erased.",
  },
  module: RECRUITING_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "given_name",
      type: { kind: "text", maxLength: 100 },
      required: true,
      classification: "pii",
    },
    {
      name: "family_name",
      type: { kind: "text", maxLength: 100 },
      required: true,
      indexed: true,
      classification: "pii",
    },
    {
      name: "email",
      type: { kind: "email" },
      indexed: true,
      classification: "pii",
      dataSubject: true,
    },
    { name: "phone", type: { kind: "phone" }, classification: "pii" },
    { name: "location", type: { kind: "text", maxLength: 200 }, classification: "pii" },
    { name: "headline", type: { kind: "text", maxLength: 200 } },
    { name: "years_experience", type: { kind: "decimal", precision: 4, scale: 1, min: 0 } },
    { name: "skills", type: { kind: "long_text" } },
    { name: "cv_text", type: { kind: "long_text" }, classification: "pii" },
    { name: "cv_file", type: { kind: "file" }, classification: "pii" },
    {
      name: "pool_status",
      type: { kind: "enum", values: [...CANDIDATE_POOL_STATES] },
      required: true,
      default: { kind: "literal", value: "active" },
      indexed: true,
    },
    // What the person agreed to: being kept for other roles, which is what puts them in the pool.
    {
      name: "pool_consent",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    { name: "pool_consent_expires_on", type: { kind: "date" }, indexed: true },
    { name: "pooled_at", type: { kind: "datetime" } },
    { name: "anonymised_at", type: { kind: "datetime" } },
  ],
  indexes: [{ fields: ["pool_status"] }, { fields: ["email"] }],
};

export const JOB_APPLICATION_ENTITY: Entity = {
  name: "JobApplication",
  erasure: {
    action: "delete",
    reason: "An application is the applicant's own record and goes with them.",
  },
  module: RECRUITING_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "opening_id",
      type: { kind: "reference", target: "JobOpening" },
      required: true,
      indexed: true,
    },
    {
      name: "candidate_id",
      type: { kind: "reference", target: "Candidate" },
      required: true,
      indexed: true,
    },
    {
      name: "stage",
      type: { kind: "enum", values: [...APPLICATION_STAGES] },
      required: true,
      default: { kind: "literal", value: "new" },
      indexed: true,
    },
    {
      name: "source",
      type: { kind: "enum", values: [...APPLICATION_SOURCES] },
      required: true,
      default: { kind: "literal", value: "manual" },
    },
    // What the applicant declared for this application, screened as declared.
    { name: "years_experience", type: { kind: "decimal", precision: 4, scale: 1, min: 0 } },
    { name: "skills", type: { kind: "long_text" } },
    { name: "location", type: { kind: "text", maxLength: 200 }, classification: "pii" },
    { name: "has_work_authorization", type: { kind: "boolean" } },
    { name: "answers", type: { kind: "json" }, classification: "pii" },
    { name: "cover_letter", type: { kind: "long_text" }, classification: "pii" },
    { name: "cv_text", type: { kind: "long_text" }, classification: "pii" },
    { name: "cv_file", type: { kind: "file" }, classification: "pii" },
    {
      name: "consent_to_process",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    // The screening outcome, stamped by the screening effect and refused from a client.
    { name: "fit_result", type: { kind: "enum", values: [...FIT_RESULTS] }, indexed: true },
    { name: "fit_score", type: { kind: "integer", min: 0, max: 100 } },
    { name: "fit_reasons", type: { kind: "json" } },
    { name: "screened_at", type: { kind: "datetime" } },
    // A person's decision against the screening, with why.
    { name: "override_decision", type: { kind: "enum", values: ["fit", "not_fit"] } },
    { name: "override_reason", type: { kind: "long_text" }, classification: "pii" },
    { name: "employee_id", type: { kind: "reference", target: "Employee" }, indexed: true },
  ],
  indexes: [{ fields: ["opening_id", "stage"] }, { fields: ["candidate_id"] }],
};

export const INTERVIEW_ENTITY: Entity = {
  name: "Interview",
  erasure: {
    action: "delete",
    reason: "An interview belongs to the application it was held for and goes with it.",
  },
  module: RECRUITING_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "application_id",
      type: { kind: "reference", target: "JobApplication" },
      required: true,
      indexed: true,
    },
    { name: "interview_at", type: { kind: "datetime" }, required: true, indexed: true },
    { name: "interviewer_id", type: { kind: "reference", target: "Employee" }, indexed: true },
    {
      name: "interview_mode",
      type: { kind: "enum", values: ["in_person", "video", "phone_call"] },
      required: true,
      default: { kind: "literal", value: "video" },
    },
    {
      name: "interview_status",
      type: { kind: "enum", values: ["scheduled", "completed", "cancelled", "missed"] },
      required: true,
      default: { kind: "literal", value: "scheduled" },
    },
    // Where it happens (ADR-0573), and the one place the applicant's emails say so: an address for
    // an in-person interview, an https link for a video call, neither for a phone call — the
    // recruiting guard refuses the other combinations and a link that is not https. The company's
    // own premises or meeting room, so unclassified; `notes` stays the only private field here.
    { name: "location", type: { kind: "text", maxLength: 300 } },
    { name: "meeting_link", type: { kind: "url" } },
    { name: "rating", type: { kind: "integer", min: 1, max: 5 } },
    { name: "notes", type: { kind: "long_text" }, classification: "pii" },
  ],
  indexes: [{ fields: ["application_id"] }],
};

export const ERP_CORE_RECRUITING_ENTITIES: readonly Entity[] = [
  JOB_OPENING_ENTITY,
  CANDIDATE_ENTITY,
  JOB_APPLICATION_ENTITY,
  INTERVIEW_ENTITY,
];

function m2o(
  from: string,
  field: string,
  to: string,
  onDelete: "restrict" | "cascade" | "set_null",
): Relation {
  return { kind: "many_to_one", from, field, to, onDelete };
}

export const ERP_CORE_RECRUITING_RELATIONS: readonly Relation[] = [
  m2o("JobOpening", "department_id", "Department", "set_null"),
  m2o("JobOpening", "position_id", "Position", "set_null"),
  m2o("JobOpening", "hiring_manager_id", "Employee", "set_null"),
  m2o("JobApplication", "opening_id", "JobOpening", "restrict"),
  m2o("JobApplication", "candidate_id", "Candidate", "cascade"),
  m2o("JobApplication", "employee_id", "Employee", "set_null"),
  m2o("Interview", "application_id", "JobApplication", "cascade"),
  m2o("Interview", "interviewer_id", "Employee", "set_null"),
];

export const ROLE_RECRUITER: RoleDefinition = {
  name: "recruiter",
  label: { en: "Recruiter", ar: "مسؤول التوظيف" },
  description:
    "Publishes job openings, screens applicants, runs interviews and keeps the talent pool.",
};

// ---- permissions ------------------------------------------------------------------------------

/** Who works with applicants: their records are personal data, so no observer role is among them. */
const REC_STAFF = ["erp_admin", "hr_manager", "recruiter"];
/** Who may remove a person's records outright, beside the recruiting flow's own anonymisation. */
const REC_DELETERS = ["erp_admin", "hr_manager"];
/** Who turns an offer into an employee: the HR roles that may create one. */
const HIRERS = ["erp_admin", "hr_manager"];

const STAFF_PERSONAL = { read: { roles: REC_STAFF }, update: { roles: REC_STAFF } };

export const JOB_OPENING_PERMISSIONS: EntityPermissions = {
  list: { roles: [...REC_STAFF, "erp_viewer"] },
  read: { roles: [...REC_STAFF, "erp_viewer"] },
  create: { roles: REC_STAFF },
  update: { roles: REC_STAFF },
  delete: { roles: REC_DELETERS },
  transitions: {
    publish: { roles: REC_STAFF },
    pause: { roles: REC_STAFF },
    resume: { roles: REC_STAFF },
    close: { roles: REC_STAFF },
    reopen: { roles: REC_STAFF },
  },
};

export const CANDIDATE_PERMISSIONS: EntityPermissions = {
  list: { roles: REC_STAFF },
  read: { roles: REC_STAFF },
  create: { roles: REC_STAFF },
  update: { roles: REC_STAFF },
  delete: { roles: REC_DELETERS },
  transitions: {
    add_to_pool: { roles: REC_STAFF },
    remove_from_pool: { roles: REC_STAFF },
    mark_hired: { roles: HIRERS },
    anonymise: { roles: REC_STAFF },
  },
  fields: {
    given_name: STAFF_PERSONAL,
    family_name: STAFF_PERSONAL,
    email: STAFF_PERSONAL,
    phone: STAFF_PERSONAL,
    location: STAFF_PERSONAL,
    cv_text: STAFF_PERSONAL,
    cv_file: STAFF_PERSONAL,
  },
};

export const JOB_APPLICATION_PERMISSIONS: EntityPermissions = {
  list: { roles: REC_STAFF },
  read: { roles: REC_STAFF },
  create: { roles: REC_STAFF },
  update: { roles: REC_STAFF },
  delete: { roles: REC_DELETERS },
  transitions: {
    begin_review: { roles: REC_STAFF },
    shortlist: { roles: REC_STAFF },
    schedule_interview: { roles: REC_STAFF },
    make_offer: { roles: REC_STAFF },
    hire: { roles: HIRERS },
    reject: { roles: REC_STAFF },
    move_to_pool: { roles: REC_STAFF },
  },
  fields: {
    location: STAFF_PERSONAL,
    answers: STAFF_PERSONAL,
    cover_letter: STAFF_PERSONAL,
    cv_text: STAFF_PERSONAL,
    cv_file: STAFF_PERSONAL,
    override_reason: STAFF_PERSONAL,
    // Linked by the hire, which creates the employee: only the roles that may create one set it.
    employee_id: { read: { roles: REC_STAFF }, update: { roles: HIRERS } },
  },
};

export const INTERVIEW_PERMISSIONS: EntityPermissions = {
  list: { roles: REC_STAFF },
  read: { roles: REC_STAFF },
  create: { roles: REC_STAFF },
  update: { roles: REC_STAFF },
  delete: { roles: REC_STAFF },
  fields: { notes: STAFF_PERSONAL },
};

export const ERP_CORE_RECRUITING_PERMISSIONS: Readonly<Record<string, EntityPermissions>> = {
  JobOpening: JOB_OPENING_PERMISSIONS,
  Candidate: CANDIDATE_PERMISSIONS,
  JobApplication: JOB_APPLICATION_PERMISSIONS,
  Interview: INTERVIEW_PERMISSIONS,
};

// ---- lifecycles -------------------------------------------------------------------------------

const permit = (entity: string, transition: string) => [
  { kind: "permission" as const, permission: `${entity}.transition.${transition}` },
];

export const JOB_OPENING_LIFECYCLE_WORKFLOW: EntityLifecycleWorkflow = {
  kind: "entityLifecycle",
  entity: "JobOpening",
  stateField: "status",
  initialState: "draft",
  states: [
    { name: "draft", label: { en: "Draft" }, category: "active" },
    { name: "open", label: { en: "Open" }, category: "active" },
    { name: "paused", label: { en: "Paused" }, category: "active" },
    { name: "closed", label: { en: "Closed" }, category: "active" },
  ],
  transitions: [
    {
      name: "publish",
      from: "draft",
      to: "open",
      trigger: { kind: "userAction" },
      guards: permit("JobOpening", "publish"),
    },
    {
      name: "pause",
      from: "open",
      to: "paused",
      trigger: { kind: "userAction" },
      guards: permit("JobOpening", "pause"),
    },
    {
      name: "resume",
      from: "paused",
      to: "open",
      trigger: { kind: "userAction" },
      guards: permit("JobOpening", "resume"),
    },
    {
      name: "close",
      from: ["open", "paused"],
      to: "closed",
      trigger: { kind: "userAction" },
      guards: permit("JobOpening", "close"),
    },
    {
      name: "reopen",
      from: "closed",
      to: "open",
      trigger: { kind: "userAction" },
      guards: permit("JobOpening", "reopen"),
    },
  ],
};

export const JOB_APPLICATION_LIFECYCLE_WORKFLOW: EntityLifecycleWorkflow = {
  kind: "entityLifecycle",
  entity: "JobApplication",
  stateField: "stage",
  initialState: "new",
  states: [
    { name: "new", label: { en: "New" }, category: "active" },
    { name: "screening", label: { en: "Screening" }, category: "active" },
    { name: "shortlisted", label: { en: "Shortlisted" }, category: "active" },
    { name: "interview", label: { en: "Interview" }, category: "active" },
    { name: "offer", label: { en: "Offer" }, category: "active" },
    { name: "hired", label: { en: "Hired" }, category: "terminal" },
    // Neither is final: a recruiter can reconsider a rejected applicant or one parked in the pool.
    { name: "rejected", label: { en: "Rejected" }, category: "active" },
    { name: "talent_pool", label: { en: "Talent pool" }, category: "active" },
  ],
  transitions: [
    {
      name: "begin_review",
      from: ["new", "talent_pool", "rejected"],
      to: "screening",
      trigger: { kind: "userAction" },
      guards: permit("JobApplication", "begin_review"),
    },
    {
      name: "shortlist",
      from: ["new", "screening", "talent_pool", "rejected"],
      to: "shortlisted",
      trigger: { kind: "userAction" },
      guards: permit("JobApplication", "shortlist"),
    },
    {
      name: "schedule_interview",
      from: "shortlisted",
      to: "interview",
      trigger: { kind: "userAction" },
      guards: permit("JobApplication", "schedule_interview"),
    },
    {
      name: "make_offer",
      from: ["shortlisted", "interview"],
      to: "offer",
      trigger: { kind: "userAction" },
      guards: permit("JobApplication", "make_offer"),
    },
    {
      name: "hire",
      from: "offer",
      to: "hired",
      trigger: { kind: "userAction" },
      guards: permit("JobApplication", "hire"),
    },
    {
      name: "reject",
      from: ["new", "screening", "shortlisted", "interview", "offer", "talent_pool"],
      to: "rejected",
      trigger: { kind: "userAction" },
      guards: permit("JobApplication", "reject"),
    },
    {
      name: "move_to_pool",
      from: ["new", "screening", "shortlisted", "interview", "offer", "rejected"],
      to: "talent_pool",
      trigger: { kind: "userAction" },
      guards: permit("JobApplication", "move_to_pool"),
    },
  ],
};

export const CANDIDATE_LIFECYCLE_WORKFLOW: EntityLifecycleWorkflow = {
  kind: "entityLifecycle",
  entity: "Candidate",
  stateField: "pool_status",
  initialState: "active",
  states: [
    { name: "active", label: { en: "Active" }, category: "active" },
    { name: "pooled", label: { en: "In the talent pool" }, category: "active" },
    { name: "hired", label: { en: "Hired" }, category: "active" },
    { name: "anonymised", label: { en: "Anonymised" }, category: "terminal" },
  ],
  transitions: [
    {
      name: "add_to_pool",
      from: "active",
      to: "pooled",
      trigger: { kind: "userAction" },
      guards: permit("Candidate", "add_to_pool"),
    },
    {
      name: "remove_from_pool",
      from: "pooled",
      to: "active",
      trigger: { kind: "userAction" },
      guards: permit("Candidate", "remove_from_pool"),
    },
    // The hire effect moves a candidate here when one of their applications is hired; the
    // transition is the same move made by hand, for a person hired outside an application.
    {
      name: "mark_hired",
      from: ["active", "pooled"],
      to: "hired",
      trigger: { kind: "userAction" },
      guards: permit("Candidate", "mark_hired"),
    },
    {
      name: "anonymise",
      from: ["active", "pooled", "hired"],
      to: "anonymised",
      trigger: { kind: "userAction" },
      guards: permit("Candidate", "anonymise"),
    },
  ],
};

export const ERP_CORE_RECRUITING_WORKFLOWS: Readonly<Record<string, Workflow>> = {
  job_opening_lifecycle: JOB_OPENING_LIFECYCLE_WORKFLOW,
  job_application_lifecycle: JOB_APPLICATION_LIFECYCLE_WORKFLOW,
  candidate_lifecycle: CANDIDATE_LIFECYCLE_WORKFLOW,
};

// ---- views ------------------------------------------------------------------------------------

function listView(input: {
  entity: string;
  label: string;
  sortField: string;
  sortDir?: "asc" | "desc";
  columns: readonly { readonly field: string; readonly label: string }[];
}): ListView {
  return ListViewSchema.parse({
    kind: "list",
    entity: input.entity,
    label: { en: input.label },
    permissions: "inherit",
    sort: [{ field: input.sortField, direction: input.sortDir ?? "asc" }],
    columns: input.columns.map((c) => ({ field: c.field, label: { en: c.label } })),
    pageSize: 50,
    exportFormats: ["csv", "xlsx"],
  });
}

// A view's columns are what a list may be filtered by, so each carries the fields the recruiting
// pages filter on: an opening's applications by stage, the pool by consent expiry.
export const ERP_CORE_RECRUITING_VIEWS: Readonly<Record<string, ViewDeclaration>> = {
  "job_opening.list": listView({
    entity: "JobOpening",
    label: "Job openings",
    sortField: "title",
    columns: [
      { field: "title", label: "Title" },
      { field: "status", label: "Status" },
      { field: "department_id", label: "Department" },
      { field: "location", label: "Location" },
      { field: "employment_type", label: "Employment type" },
      { field: "closes_on", label: "Closes on" },
    ],
  }),
  "job_application.list": listView({
    entity: "JobApplication",
    label: "Job applications",
    sortField: "created_at",
    sortDir: "desc",
    columns: [
      { field: "candidate_id", label: "Candidate" },
      { field: "opening_id", label: "Opening" },
      { field: "stage", label: "Stage" },
      { field: "fit_result", label: "Fit" },
      { field: "fit_score", label: "Score" },
      { field: "source", label: "Source" },
    ],
  }),
  "candidate.list": listView({
    entity: "Candidate",
    label: "Candidates",
    sortField: "family_name",
    columns: [
      { field: "given_name", label: "First name" },
      { field: "family_name", label: "Last name" },
      { field: "headline", label: "Headline" },
      { field: "skills", label: "Skills" },
      { field: "pool_status", label: "Pool status" },
      { field: "pool_consent_expires_on", label: "Kept until" },
    ],
  }),
  "interview.list": listView({
    entity: "Interview",
    label: "Interviews",
    sortField: "interview_at",
    columns: [
      { field: "application_id", label: "Application" },
      { field: "interview_at", label: "When" },
      { field: "interviewer_id", label: "Interviewer" },
      { field: "interview_mode", label: "Mode" },
      { field: "interview_status", label: "Status" },
    ],
  }),
};

// ---- jobs -------------------------------------------------------------------------------------

/**
 * A pooled applicant kept past the consent they gave is anonymised: the talent pool is a promise to
 * the applicant with an end date, and this is what keeps it. Runs as `--job-actor-role` through the
 * candidate's own `anonymise` transition, so the write is guarded and audited like a person's.
 */
export const TALENT_POOL_EXPIRY_JOB: JobDeclaration = {
  id: "erp-core-talent-pool-expiry",
  name: "Talent pool expiry",
  description:
    "Daily sweep that anonymises every pooled candidate whose consent to be kept has run out, and their applications' personal answers, and reports how many it anonymised.",
  trigger: { kind: "scheduled", cron: "17 3 * * *", timezone: "UTC" },
  concurrency: { limit: 2, key: "event.data.tenant_id" },
  retry: {
    maxAttempts: 3,
    backoff: { kind: "exponential", initialDelay: "PT1M", maxDelay: "PT30M", jitter: true },
  },
  onFailure: { strategy: "dead-letter" },
  idempotent: true,
  inputDataClass: "internal",
  outputDataClass: "internal",
};

export const ERP_CORE_RECRUITING_JOBS: Readonly<Record<string, JobDeclaration>> = {
  "erp-core-talent-pool-expiry": TALENT_POOL_EXPIRY_JOB,
};

// ---- labels -----------------------------------------------------------------------------------

/**
 * The Arabic for every label key recruiting adds that ERP Core did not already carry. Keys core
 * already labels (`field.status`, `value.open`, `transition.close`, …) are deliberately absent, so
 * this bundle relabels nothing; where a generic word is wrong for a recruiting entity the key is
 * entity-scoped.
 */
export const RECRUITING_ARABIC_LABELS: Readonly<Record<string, string>> = {
  "entity.JobOpening": "الوظائف الشاغرة",
  "entity.JobOpening.singular": "وظيفة شاغرة",
  "entity.Candidate": "المرشحون",
  "entity.Candidate.singular": "مرشح",
  "entity.JobApplication": "طلبات التوظيف",
  "entity.JobApplication.singular": "طلب توظيف",
  "entity.Interview": "المقابلات",
  "entity.Interview.singular": "مقابلة",
  "module.recruiting": "التوظيف",
  "role.recruiter.description":
    "ينشر الوظائف الشاغرة، ويفرز المتقدمين، ويجري المقابلات، ويحتفظ بمجموعة المواهب.",
  // fields
  "field.hiring_manager_id": "مدير التوظيف",
  "field.location": "الموقع",
  "field.work_mode": "نمط العمل",
  "field.closes_on": "يغلق في",
  "field.auto_screening": "الفرز التلقائي",
  "field.min_years_experience": "الحد الأدنى لسنوات الخبرة",
  "field.required_skills": "المهارات المطلوبة",
  "field.accepted_locations": "المواقع المقبولة",
  "field.requires_work_authorization": "يتطلب تصريح عمل",
  "field.screening_questions": "أسئلة الفرز",
  "field.published_at": "تاريخ النشر",
  "field.headline": "نبذة مختصرة",
  "field.years_experience": "سنوات الخبرة",
  "field.skills": "المهارات",
  "field.cv_text": "نص السيرة الذاتية",
  "field.cv_file": "ملف السيرة الذاتية",
  "field.pool_status": "حالة مجموعة المواهب",
  "field.pool_consent": "الموافقة على الاحتفاظ",
  "field.pool_consent_expires_on": "يُحتفظ به حتى",
  "field.pooled_at": "تاريخ الإضافة إلى المجموعة",
  "field.anonymised_at": "تاريخ إخفاء الهوية",
  "field.opening_id": "الوظيفة الشاغرة",
  "field.candidate_id": "المرشح",
  "field.has_work_authorization": "لديه تصريح عمل",
  "field.answers": "الإجابات",
  "field.cover_letter": "خطاب التقديم",
  "field.consent_to_process": "الموافقة على معالجة البيانات",
  "field.fit_result": "نتيجة الملاءمة",
  "field.fit_score": "درجة الملاءمة",
  "field.fit_reasons": "أسباب نتيجة الفرز",
  "field.screened_at": "تاريخ الفرز",
  "field.override_decision": "قرار التجاوز",
  "field.override_reason": "سبب التجاوز",
  "field.application_id": "طلب التوظيف",
  "field.interview_at": "الموعد",
  "field.interviewer_id": "المُحاوِر",
  "field.interview_mode": "طريقة المقابلة",
  "field.interview_status": "حالة المقابلة",
  "field.meeting_link": "رابط الاجتماع",
  "field.rating": "التقييم",
  // values
  "value.on_site": "في الموقع",
  "value.hybrid": "مختلط",
  "value.remote": "عن بُعد",
  "value.paused": "متوقف مؤقتًا",
  "value.careers_page": "صفحة الوظائف",
  "value.agency": "وكالة توظيف",
  "value.talent_pool": "مجموعة المواهب",
  "value.screening": "قيد الفرز",
  "value.shortlisted": "في القائمة المختصرة",
  "value.interview": "مقابلة",
  "value.offer": "عرض وظيفي",
  "value.hired": "تم التعيين",
  "value.fit": "ملائم",
  "value.not_fit": "غير ملائم",
  "value.needs_review": "يحتاج إلى مراجعة",
  "value.pooled": "في مجموعة المواهب",
  "value.anonymised": "مُخفى الهوية",
  "value.in_person": "حضوري",
  "value.video": "مكالمة مرئية",
  "value.phone_call": "هاتف",
  "value.missed": "لم يحضر",
  // transitions
  "transition.publish": "نشر",
  "transition.pause": "إيقاف مؤقت",
  "transition.begin_review": "بدء المراجعة",
  "transition.shortlist": "إضافة إلى القائمة المختصرة",
  "transition.schedule_interview": "جدولة مقابلة",
  "transition.make_offer": "تقديم عرض",
  "transition.hire": "تعيين",
  "transition.move_to_pool": "نقل إلى مجموعة المواهب",
  "transition.add_to_pool": "إضافة إلى مجموعة المواهب",
  "transition.remove_from_pool": "إزالة من مجموعة المواهب",
  "transition.mark_hired": "تسجيل كموظف معيّن",
  "transition.anonymise": "إخفاء الهوية",
};

export const RECRUITING_MODULE_ENGLISH = "Recruiting";
