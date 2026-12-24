import type { EntityPermissions, RoleDefinition } from "@crossengin/auth";
import type { JobDeclaration } from "@crossengin/jobs";
import type { Workflow } from "@crossengin/kernel/workflow";
import type { Entity, Relation } from "@crossengin/types/meta-schema";
import { ListViewSchema, type ViewDeclaration } from "@crossengin/views";

import { lifecycle } from "./workflows.js";

/*
 * Pharmacovigilance at a distributor (ADR-0544): the adverse-event and product-quality reports a
 * distributor or a marketing authorisation holder's local agent receives, and what it owes to whom
 * and by when.
 *
 * **The clock starts at the distributor.** SFDA GVP v4.1 VI.B.6 and the EDA GVP v3 (2026) §6.2.2.2
 * both start the reporting clock when the minimum information reaches "any personnel of the MAH,
 * including medical representatives and contractors" — so a distributor under a safety data exchange
 * agreement is spending the MAH's 15 days, and a case's `day_zero` is the date anybody here first had
 * it, not the date the safety officer opened it.
 *
 * **The patient is never identified, by design.** SFDA GVP v4.1 VI.B.2 accepts an "identifiable
 * patient" characterised by age group or gender alone, and an E2B(R3) message carries the patient's
 * name masked (`nullFlavor="MSK"`). So the case holds the patient's sex and age group and nothing
 * else about who they are — no name, no initials, no date of birth, no record number — and a reporter
 * who *is* the patient is recorded by qualification and country only (`reporter_is_patient`), which
 * SFDA VI.B.2 accepts where the report was confirmed with them. That is what lets the pack carry no
 * `phi` field and stay sellable on the shipped `--store pg` (ADR-0523); the health facts and the
 * reporter's contact are `pii`, readable by the pharmacovigilance roles only. ADR-0544 measures the
 * alternative and states what this leaves.
 */

const AUDITABLE = ["auditable"] as const;

/** What a report is about. A quality complaint with no adverse event is not an ICSR. */
export const PV_CASE_KINDS = [
  "adverse_event",
  "adverse_event_with_quality_defect",
  "quality_complaint",
  "lack_of_efficacy",
] as const;

/** E2B(R3) C.2.r.4 qualification, in code order 1–5. */
export const PV_REPORTER_QUALIFICATIONS = [
  "physician",
  "pharmacist",
  "other_health_professional",
  "lawyer",
  "consumer",
] as const;

/** E2B(R3) D.2.3 patient age group, in code order 0–6, plus unknown. */
export const PV_PATIENT_AGE_GROUPS = [
  "foetus",
  "neonate",
  "infant",
  "child",
  "adolescent",
  "adult",
  "elderly",
  "unknown",
] as const;

/** E2B(R3) E.i.7 outcome; `unknown` is code 0. */
export const PV_OUTCOMES = [
  "recovered",
  "recovering",
  "not_recovered",
  "recovered_with_sequelae",
  "fatal",
  "unknown",
] as const;

/** The authorities a submission goes to. `ede` is the UAE's Emirates Drug Establishment. */
export const PV_AUTHORITIES = ["sfda", "ede", "eda", "other"] as const;

/** A case's states. `invalid` is a case that never met the minimum criteria for an ICSR. */
export const PV_CASE_STATES = [
  "received",
  "triaged",
  "reviewed",
  "submitted",
  "closed",
  "invalid",
] as const;

/** A submission's states. */
export const PV_SUBMISSION_STATES = ["due", "submitted", "acknowledged", "cancelled"] as const;

const PII = "pii" as const;

export const SAFETY_CASE_ENTITY: Entity = {
  name: "SafetyCase",
  erasure: {
    action: "anonymise",
    reason:
      "A safety case is a regulatory record kept for the medicine; the reporter's name and contact are cleared, which ICH E2B allows.",
    obligation: "pharmacovigilance_records",
    anonymiseFields: ["reporter_name", "reporter_contact"],
  },
  traits: [...AUDITABLE],
  fields: [
    {
      name: "case_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.pharma_safety_case",
        format: "PV-{YYYY}-{SEQ:5}",
        resetPeriod: "yearly",
      },
    },
    {
      name: "case_kind",
      type: { kind: "enum", values: [...PV_CASE_KINDS] },
      required: true,
      indexed: true,
    },
    // The first day anybody in the company — a sales rep, a warehouse clerk, the switchboard — had
    // the minimum information. Every deadline counts from it.
    { name: "day_zero", type: { kind: "date" }, required: true, indexed: true },
    {
      name: "received_via",
      type: {
        kind: "enum",
        values: [
          "phone",
          "email",
          "field_representative",
          "customer",
          "website",
          "literature",
          "other",
        ],
      },
      required: true,
      default: { kind: "literal", value: "phone" },
    },
    {
      name: "country_of_occurrence",
      type: { kind: "country_code" },
      required: true,
      indexed: true,
    },
    {
      name: "reporter_qualification",
      type: { kind: "enum", values: [...PV_REPORTER_QUALIFICATIONS] },
      required: true,
    },
    // A consumer reporting their own reaction: their name and contact would identify the patient,
    // so the guard refuses both and the case keeps the qualification and country only.
    {
      name: "reporter_is_patient",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "reporter_name",
      type: { kind: "text", maxLength: 200 },
      classification: PII,
      dataSubject: true,
    },
    {
      name: "reporter_contact",
      type: { kind: "text", maxLength: 200 },
      classification: PII,
      dataSubject: true,
    },
    { name: "reporter_country", type: { kind: "country_code" } },
    {
      name: "patient_sex",
      type: { kind: "enum", values: ["male", "female", "unknown"] },
      required: true,
      default: { kind: "literal", value: "unknown" },
      classification: PII,
    },
    {
      name: "patient_age_group",
      type: { kind: "enum", values: [...PV_PATIENT_AGE_GROUPS] },
      required: true,
      default: { kind: "literal", value: "unknown" },
      classification: PII,
    },
    {
      name: "pharma_product_id",
      type: { kind: "reference", target: "PharmaProduct" },
      required: true,
      indexed: true,
    },
    { name: "pharma_lot_id", type: { kind: "reference", target: "PharmaLot" }, indexed: true },
    // The batch number as the reporter gave it, when it names no batch this distributor holds.
    { name: "reported_lot_number", type: { kind: "text", maxLength: 64 } },
    // E2B(R3) E.i.1.1a, the reaction (or the complaint) as reported.
    {
      name: "event_description",
      type: { kind: "text", maxLength: 2000 },
      required: true,
      classification: PII,
    },
    // E2B(R3) H.1. Never the patient's identity: the console says so beside the field.
    { name: "narrative", type: { kind: "text", maxLength: 10000 }, classification: PII },
    { name: "event_onset_on", type: { kind: "date" } },
    // E2B(R3) E.i.2.1a/b. MedDRA is licensed; a tenant without a licence leaves these empty and the
    // export says so (ADR-0544).
    { name: "meddra_version", type: { kind: "text", maxLength: 8 } },
    { name: "meddra_llt_code", type: { kind: "text", maxLength: 8 } },
    // E2B(R3) E.i.3.2a–f. A case is serious when any of them holds.
    {
      name: "results_in_death",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "life_threatening",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "hospitalisation",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "disability",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "congenital_anomaly",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "other_medically_important",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    // Unknown is read as unexpected wherever a deadline turns on it.
    {
      name: "expectedness",
      type: { kind: "enum", values: ["expected", "unexpected", "unknown"] },
      required: true,
      default: { kind: "literal", value: "unknown" },
    },
    {
      name: "outcome",
      type: { kind: "enum", values: [...PV_OUTCOMES] },
      required: true,
      default: { kind: "literal", value: "unknown" },
    },
    // A qualified person's assessment of a quality complaint. `recall_required` raises a draft recall
    // of the case's batch through the distribution pack's own recall flow.
    {
      name: "quality_assessment",
      type: {
        kind: "enum",
        values: ["not_assessed", "no_defect", "defect_confirmed", "recall_required"],
      },
      default: { kind: "literal", value: "not_assessed" },
      indexed: true,
    },
    {
      name: "proposed_recall_class",
      type: { kind: "enum", values: ["class_i", "class_ii", "class_iii"] },
    },
    // Stamped by the server, never by a client: who triaged and who reviewed, which the four-eyes
    // rule reads, and the recall a quality complaint raised.
    { name: "triaged_by", type: { kind: "uuid" } },
    { name: "reviewed_by", type: { kind: "uuid" } },
    { name: "recall_id", type: { kind: "reference", target: "Recall" }, indexed: true },
    {
      name: "state",
      type: { kind: "enum", values: [...PV_CASE_STATES] },
      required: true,
      default: { kind: "literal", value: "received" },
      indexed: true,
    },
  ],
  indexes: [{ fields: ["state", "day_zero"] }],
};

export const SAFETY_CASE_FOLLOW_UP_ENTITY: Entity = {
  name: "SafetyCaseFollowUp",
  erasure: {
    action: "retain",
    reason: "Follow-up information is part of the safety case and is kept with it.",
    obligation: "pharmacovigilance_records",
  },
  traits: [...AUDITABLE],
  fields: [
    {
      name: "case_id",
      type: { kind: "reference", target: "SafetyCase" },
      required: true,
      indexed: true,
    },
    // A significant follow-up starts the clock again for a follow-up report (SFDA GVP VI.B.6).
    { name: "received_on", type: { kind: "date" }, required: true },
    { name: "significant", type: { kind: "boolean" }, required: true },
    {
      name: "information",
      type: { kind: "text", maxLength: 5000 },
      required: true,
      classification: PII,
    },
    { name: "source", type: { kind: "text", maxLength: 200 } },
  ],
};

export const SAFETY_CASE_SUBMISSION_ENTITY: Entity = {
  name: "SafetyCaseSubmission",
  erasure: {
    action: "retain",
    reason: "A submission to an authority is a regulatory record kept with its safety case.",
    obligation: "pharmacovigilance_records",
  },
  traits: [...AUDITABLE],
  fields: [
    {
      name: "case_id",
      type: { kind: "reference", target: "SafetyCase" },
      required: true,
      indexed: true,
    },
    // Absent for the initial report; set for a follow-up report, whose clock starts at its receipt.
    {
      name: "follow_up_id",
      type: { kind: "reference", target: "SafetyCaseFollowUp" },
      indexed: true,
    },
    {
      name: "recipient_kind",
      type: { kind: "enum", values: ["marketing_authorisation_holder", "authority"] },
      required: true,
    },
    { name: "authority", type: { kind: "enum", values: [...PV_AUTHORITIES] } },
    { name: "mah_name", type: { kind: "text", maxLength: 200 } },
    // The safety data exchange agreement's forwarding time to the MAH, in calendar days.
    { name: "exchange_agreement_days", type: { kind: "integer", min: 0, max: 90 } },
    // E2B(R3) N.2.r.3, the receiver's identifier on the gateway.
    { name: "recipient_identifier", type: { kind: "text", maxLength: 100 } },
    // E2B(R3) N.2.r.2, ours on that gateway.
    { name: "sender_identifier", type: { kind: "text", maxLength: 100 } },
    // Stamped by the server from the case and the recipient: the clock's start, the due date and
    // the rule that decided it. A client never writes them.
    { name: "clock_start_on", type: { kind: "date" } },
    { name: "due_on", type: { kind: "date" }, indexed: true },
    { name: "deadline_basis", type: { kind: "text", maxLength: 300 } },
    { name: "submitted_on", type: { kind: "date" } },
    // Stamped when the submission is marked submitted after its due date.
    { name: "submitted_late", type: { kind: "boolean" } },
    // A late submission is recorded, never refused: with the reason it was late.
    { name: "late_reason", type: { kind: "text", maxLength: 1000 } },
    { name: "submission_reference", type: { kind: "text", maxLength: 200 } },
    { name: "acknowledged_on", type: { kind: "date" } },
    { name: "acknowledgement_reference", type: { kind: "text", maxLength: 200 } },
    { name: "cancel_reason", type: { kind: "text", maxLength: 500 } },
    {
      name: "state",
      type: { kind: "enum", values: [...PV_SUBMISSION_STATES] },
      required: true,
      default: { kind: "literal", value: "due" },
      indexed: true,
    },
  ],
  indexes: [{ fields: ["state", "due_on"] }],
};

const MODULE = "Pharmacovigilance";

export const ERP_PHARMA_PV_ENTITIES: readonly Entity[] = [
  SAFETY_CASE_ENTITY,
  SAFETY_CASE_FOLLOW_UP_ENTITY,
  SAFETY_CASE_SUBMISSION_ENTITY,
].map((e) => ({ ...e, module: MODULE }));

export const ERP_PHARMA_PV_RELATIONS: readonly Relation[] = [
  // A follow-up and a submission mean nothing without their case; a case is never deleted (it is
  // invalidated), so the cascade is for an administrator removing test data.
  {
    kind: "one_to_many",
    from: "SafetyCase",
    field: "pv_follow_ups",
    to: "SafetyCaseFollowUp",
    onDelete: "cascade",
  },
  {
    kind: "one_to_many",
    from: "SafetyCase",
    field: "pv_submissions",
    to: "SafetyCaseSubmission",
    onDelete: "cascade",
  },
];

// ---- roles and permissions ------------------------------------------------------------------------

export const ROLE_PHARMACOVIGILANCE_OFFICER: RoleDefinition = {
  name: "pharmacovigilance_officer",
  label: { en: "Pharmacovigilance officer", ar: "مسؤول اليقظة الدوائية" },
  description:
    "The local safety responsible person (the SFDA's and the EDA's local QPPV / LSR): triages and reviews adverse-event and quality reports, plans and records their submissions to the marketing authorisation holder and the authority, and is told before a deadline is missed.",
};

export const ERP_PHARMA_PV_ROLES: Readonly<Record<string, RoleDefinition>> = {
  pharmacovigilance_officer: ROLE_PHARMACOVIGILANCE_OFFICER,
};

const PVO = "pharmacovigilance_officer";
const QP = "qualified_person";
const ADMIN = "erp_admin";

/** Who may read the case's health facts and the reporter's identity. */
export const PV_SAFETY_READERS = [PVO, QP, ADMIN];
/** Who may take a report in: anybody a report reaches first. */
export const PV_INTAKE = [
  PVO,
  QP,
  ADMIN,
  "sales_rep",
  "sales_manager",
  "warehouse_clerk",
  "inventory_manager",
  "regulatory_affairs",
];
/** Who may see that a case exists and where it stands, without its personal data. */
const CASE_LISTERS = [...new Set([...PV_INTAKE, "regulatory_affairs"])];

const roles = (...r: readonly string[]): { roles: string[] } => ({ roles: [...new Set(r)] });

const personal = {
  read: roles(...PV_SAFETY_READERS),
  update: roles(...PV_SAFETY_READERS),
  create: roles(...PV_INTAKE),
};

export const ERP_PHARMA_PV_PERMISSIONS: Readonly<Record<string, EntityPermissions>> = {
  SafetyCase: {
    list: roles(...CASE_LISTERS),
    read: roles(...CASE_LISTERS),
    create: roles(...PV_INTAKE),
    update: roles(...PV_SAFETY_READERS),
    transitions: {
      triage: roles(PVO, QP),
      approve: roles(PVO, QP),
      rework: roles(PVO, QP),
      record_submission: roles(PVO),
      close: roles(PVO),
      invalidate: roles(PVO),
      reopen: roles(PVO, QP),
    },
    fields: {
      reporter_name: personal,
      reporter_contact: personal,
      patient_sex: personal,
      patient_age_group: personal,
      event_description: personal,
      narrative: personal,
      // A quality decision is the qualified person's.
      quality_assessment: { read: roles(...CASE_LISTERS), update: roles(QP, ADMIN) },
      proposed_recall_class: { read: roles(...CASE_LISTERS), update: roles(QP, ADMIN) },
    },
  },
  SafetyCaseFollowUp: {
    list: roles(...CASE_LISTERS),
    read: roles(...CASE_LISTERS),
    create: roles(...PV_INTAKE),
    update: roles(...PV_SAFETY_READERS),
    fields: { information: personal },
  },
  SafetyCaseSubmission: {
    list: roles(PVO, QP, "regulatory_affairs", ADMIN),
    read: roles(PVO, QP, "regulatory_affairs", ADMIN),
    create: roles(PVO, QP, ADMIN),
    update: roles(PVO, QP, ADMIN),
    transitions: { submit: roles(PVO), acknowledge: roles(PVO), cancel: roles(PVO, QP) },
  },
};

// ---- lifecycles -----------------------------------------------------------------------------------

/**
 * A case's lifecycle. `approve` is the second person's review before anything is submitted, and the
 * guard refuses it from whoever entered, triaged or last changed the case. `record_submission` is
 * reached only when every planned submission is submitted; `reopen` takes a submitted case back for
 * a significant follow-up, which then needs its own review.
 */
export const SAFETY_CASE_WORKFLOW = lifecycle(
  "SafetyCase",
  "state",
  "received",
  [
    { name: "received", label: "Received" },
    { name: "triaged", label: "Triaged" },
    { name: "reviewed", label: "Reviewed" },
    { name: "submitted", label: "Submitted" },
    // Not terminal: a follow-up can arrive at any time and reopens the case.
    { name: "closed", label: "Closed" },
    { name: "invalid", label: "Not a valid case", terminal: true },
  ],
  [
    { name: "triage", from: "received", to: "triaged" },
    { name: "approve", from: "triaged", to: "reviewed" },
    { name: "rework", from: "reviewed", to: "triaged" },
    { name: "record_submission", from: "reviewed", to: "submitted" },
    { name: "close", from: "submitted", to: "closed" },
    { name: "invalidate", from: ["received", "triaged"], to: "invalid" },
    { name: "reopen", from: ["submitted", "closed"], to: "triaged" },
  ],
);

export const SAFETY_CASE_SUBMISSION_WORKFLOW = lifecycle(
  "SafetyCaseSubmission",
  "state",
  "due",
  [
    { name: "due", label: "Due" },
    { name: "submitted", label: "Submitted" },
    { name: "acknowledged", label: "Acknowledged", terminal: true },
    { name: "cancelled", label: "Cancelled", terminal: true },
  ],
  [
    { name: "submit", from: "due", to: "submitted" },
    { name: "acknowledge", from: "submitted", to: "acknowledged" },
    { name: "cancel", from: "due", to: "cancelled" },
  ],
);

export const ERP_PHARMA_PV_WORKFLOWS: Readonly<Record<string, Workflow>> = {
  safety_case_lifecycle: SAFETY_CASE_WORKFLOW,
  safety_case_submission_lifecycle: SAFETY_CASE_SUBMISSION_WORKFLOW,
};

// ---- the deadline job -----------------------------------------------------------------------------

/**
 * Hourly: tells the pharmacovigilance officers when a planned submission is due within two days and,
 * with the administrators, when it is past due; and when a case has been in hand that long with no
 * submission planned at all. A deadline is a date, so the hour is how soon a new case is seen.
 */
export const PHARMA_PV_DEADLINES_JOB: JobDeclaration = {
  id: "erp-pharma-pv-deadlines",
  name: "Safety report deadlines",
  description:
    "Hourly: raises an inbox notice when a safety report to the marketing authorisation holder or an authority is due within two days or overdue, and when a case has no submission planned as its earliest deadline nears.",
  trigger: { kind: "scheduled", cron: "20 * * * *", timezone: "UTC" },
  concurrency: { limit: 1, key: "event.data.tenant_id" },
  retry: {
    maxAttempts: 3,
    backoff: { kind: "exponential", initialDelay: "PT1M", maxDelay: "PT30M", jitter: true },
  },
  onFailure: { strategy: "alert-and-dead-letter", alertChannel: "pharma-pv" },
  idempotent: true,
  inputDataClass: "internal",
  outputDataClass: "internal",
};

export const ERP_PHARMA_PV_JOBS: Readonly<Record<string, JobDeclaration>> = {
  [PHARMA_PV_DEADLINES_JOB.id]: PHARMA_PV_DEADLINES_JOB,
};

// ---- views ----------------------------------------------------------------------------------------

export const ERP_PHARMA_PV_VIEWS: Readonly<Record<string, ViewDeclaration>> = {
  "safety_case.list": ListViewSchema.parse({
    kind: "list",
    entity: "SafetyCase",
    label: { en: "Safety cases" },
    permissions: "inherit",
    sort: [{ field: "day_zero", direction: "desc" }],
    columns: [
      { field: "case_number", label: { en: "Case" } },
      { field: "case_kind", label: { en: "Kind" } },
      { field: "day_zero", label: { en: "Day zero" } },
      { field: "country_of_occurrence", label: { en: "Country" } },
      { field: "pharma_product_id", label: { en: "Product" } },
      { field: "state", label: { en: "State" } },
    ],
    pageSize: 100,
    exportFormats: ["csv"],
  }),
  "safety_case_submission.list": ListViewSchema.parse({
    kind: "list",
    entity: "SafetyCaseSubmission",
    label: { en: "Safety report submissions" },
    permissions: "inherit",
    sort: [{ field: "due_on", direction: "asc" }],
    columns: [
      { field: "case_id", label: { en: "Case" } },
      { field: "recipient_kind", label: { en: "To" } },
      { field: "authority", label: { en: "Authority" } },
      { field: "mah_name", label: { en: "MAH" } },
      { field: "due_on", label: { en: "Due" } },
      { field: "submitted_on", label: { en: "Submitted" } },
      { field: "submitted_late", label: { en: "Late" } },
      { field: "state", label: { en: "State" } },
    ],
    pageSize: 100,
    exportFormats: ["csv"],
  }),
};
