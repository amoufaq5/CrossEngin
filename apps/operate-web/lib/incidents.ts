// The incident console's contract with `/v1/platform/incidents` (ADR-0486). Every request goes
// through this Next app's /api proxy, which turns the session cookie into the API's bearer token.
//
// What the record may do next is **sent**, not mirrored: the detail route answers
// `allowedTransitions` and the contract's own `transitionBlockers` for each, so this module holds no
// copy of `INCIDENT_TRANSITIONS` to drift (ADR-0388's rule that a copy removed cannot drift where a
// copy fenced can). The four vocabularies it does hold are the ones a form needs before any record
// is loaded — a filter, a declaration, a role picker, a note kind — and `incidents.test.ts` compares
// each against the server's source as text.

import { handleUnauthorized } from "@/lib/unauthorized";

export const INCIDENT_STATUSES = [
  "declared",
  "triaged",
  "mitigating",
  "mitigated",
  "resolved",
  "postmortem_pending",
  "closed",
  "cancelled",
] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const SEVERITIES = ["sev1", "sev2", "sev3", "sev4", "sev5"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const INCIDENT_CATEGORIES = [
  "availability",
  "performance",
  "data_integrity",
  "security",
  "compliance",
  "billing",
  "dependency_failure",
  "human_error",
  "scheduled_change_impact",
] as const;

export const INCIDENT_ROLES = [
  "incident_commander",
  "scribe",
  "comms_lead",
  "technical_lead",
  "subject_matter_expert",
  "executive_sponsor",
  "customer_liaison",
] as const;

export const NOTE_KINDS = ["observation", "action_taken", "comms_sent", "runbook_invoked"] as const;

export const POSTMORTEM_STATUSES = ["drafting", "review", "published", "amended"] as const;
export type PostmortemStatus = (typeof POSTMORTEM_STATUSES)[number];

/** The postmortem moves the console offers; a mirror of the contract's map, fenced in the test. */
export const POSTMORTEM_TRANSITIONS: Readonly<Record<PostmortemStatus, ReadonlyArray<PostmortemStatus>>> = {
  drafting: ["review"],
  review: ["drafting", "published"],
  published: ["amended"],
  amended: ["published"],
};

export interface TimelineEntry {
  readonly occurredAt: string;
  readonly actorUserId: string;
  readonly kind: string;
  readonly message: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface RoleAssignment {
  readonly role: string;
  readonly userId: string;
  readonly assignedAt: string;
  readonly handedOffAt: string | null;
}

export interface Incident {
  readonly id: string;
  readonly title: string;
  readonly severity: Severity;
  readonly category: string;
  readonly status: IncidentStatus;
  readonly publiclyVisible: boolean;
  readonly externalCommunication: {
    readonly reference: string;
    readonly attestedBy: string;
    readonly attestedAt: string;
  } | null;
  readonly declaredAt: string;
  readonly declaredBy: string;
  readonly rootCause?: string;
  readonly roleAssignments: ReadonlyArray<RoleAssignment>;
  readonly timeline: ReadonlyArray<TimelineEntry>;
  readonly postmortemId: string | null;
  readonly autoDeclaredFor: string | null;
}

export interface StoredIncident {
  readonly incident: Incident;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface Postmortem {
  readonly id: string;
  readonly incidentId: string;
  readonly title: string;
  readonly status: PostmortemStatus;
  readonly authorUserId: string;
  readonly reviewers: ReadonlyArray<string>;
  readonly publishedAt: string | null;
  readonly summary: string;
}

export interface StoredPostmortem {
  readonly postmortem: Postmortem;
  readonly revision: number;
}

export interface UnreadableRow {
  readonly identity: string | null;
  readonly detail: string;
}

export interface IncidentDetail extends StoredIncident {
  readonly postmortems: ReadonlyArray<StoredPostmortem>;
  readonly unreadablePostmortems: ReadonlyArray<UnreadableRow>;
  readonly allowedTransitions: ReadonlyArray<IncidentStatus>;
  readonly transitionBlockers: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly postmortemRequired: boolean;
}

export interface IncidentPage {
  readonly data: ReadonlyArray<StoredIncident>;
  readonly unreadable: ReadonlyArray<UnreadableRow>;
  readonly nextCursor: string | null;
}

/**
 * A refused incident request. `status`, `code` and `detail` are what `classifyRequestFailure` reads
 * structurally; `blockers` and `issues` are this surface's own, because a transition refusal is a
 * list of what is missing and a page that showed only its first sentence would hide the rest.
 */
export class IncidentError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly detail: string;
  readonly blockers: ReadonlyArray<string>;
  constructor(status: number, code: string | null, detail: string, blockers: ReadonlyArray<string>) {
    super(detail);
    this.name = "IncidentError";
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.blockers = blockers;
  }
}

/**
 * The refusal body as one error. `detail` is a sentence on most refusals and an array of
 * `{path, message}` issues on a 400/422 from a body or the contract, which is rendered into the
 * blocker list rather than shown as raw JSON.
 */
export function incidentErrorFrom(status: number, text: string): IncidentError {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new IncidentError(status, null, text.trim() || `Request failed (${status})`, []);
  }
  const obj = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const code = typeof obj["error"] === "string" ? obj["error"] : null;
  const issues = Array.isArray(obj["detail"])
    ? obj["detail"].flatMap((i: unknown) => {
        if (typeof i !== "object" || i === null) return [];
        const r = i as Record<string, unknown>;
        const path = typeof r["path"] === "string" && r["path"] !== "" ? `${r["path"]}: ` : "";
        return typeof r["message"] === "string" ? [`${path}${r["message"]}`] : [];
      })
    : [];
  const blockers = Array.isArray(obj["blockers"])
    ? obj["blockers"].filter((b): b is string => typeof b === "string")
    : issues;
  const detail =
    typeof obj["detail"] === "string" && obj["detail"].trim() !== ""
      ? obj["detail"]
      : (code ?? `Request failed (${status})`);
  return new IncidentError(status, code, detail, blockers);
}

async function refuse(res: Response): Promise<never> {
  handleUnauthorized(res);
  throw incidentErrorFrom(res.status, await res.text().catch(() => ""));
}

const BASE = "/api/v1/platform/incidents";

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: "application/json" } });
  if (!res.ok) await refuse(res);
  return (await res.json()) as T;
}

async function send<T>(method: "POST" | "PUT", path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) await refuse(res);
  return (await res.json()) as T;
}

export async function listIncidents(params: {
  readonly status?: string;
  readonly severity?: string;
  readonly cursor?: string;
  readonly limit?: number;
}): Promise<IncidentPage> {
  const p = new URLSearchParams();
  if (params.status && params.status !== "all") p.set("status", params.status);
  if (params.severity && params.severity !== "all") p.set("severity", params.severity);
  if (params.cursor) p.set("cursor", params.cursor);
  if (params.limit !== undefined) p.set("limit", String(params.limit));
  const qs = p.toString();
  const json = await getJson<{
    data: StoredIncident[];
    unreadable?: UnreadableRow[];
    page?: { nextCursor?: string | null };
  }>(`${BASE}${qs ? `?${qs}` : ""}`);
  return { data: json.data, unreadable: json.unreadable ?? [], nextCursor: json.page?.nextCursor ?? null };
}

export function getIncident(id: string): Promise<IncidentDetail> {
  return getJson<IncidentDetail>(`${BASE}/${encodeURIComponent(id)}`);
}

export function declareIncident(body: {
  readonly title: string;
  readonly severity: Severity;
  readonly category: string;
  readonly detail: string;
}): Promise<StoredIncident> {
  return send("POST", BASE, body);
}

function act<T = StoredIncident>(id: string, suffix: string, body: unknown, method: "POST" | "PUT" = "POST"): Promise<T> {
  return send<T>(method, `${BASE}/${encodeURIComponent(id)}/${suffix}`, body);
}

export const assignRole = (id: string, body: { revision: number; role: string; userId: string; reason?: string }) =>
  act(id, "roles", body);
export const changeSeverity = (id: string, body: { revision: number; severity: Severity; reason: string }) =>
  act(id, "severity", body);
export const transitionIncident = (
  id: string,
  body: { revision: number; to: IncidentStatus; rootCause?: string; cancelledReason?: string; message?: string },
) => act(id, "transition", body);
export const addNote = (id: string, body: { revision: number; kind: string; message: string }) =>
  act(id, "notes", body);
export const attestExternalCommunication = (id: string, body: { revision: number; reference: string }) =>
  act(id, "external-communication", body);
export const attachPostmortem = (id: string, body: { revision: number; postmortemId: string }) =>
  act(id, "postmortem", body);
export const draftPostmortem = (id: string, body: Record<string, unknown>) =>
  act<StoredPostmortem>(id, "postmortems", body);
export const reviewPostmortem = (id: string, pmId: string, body: { revision: number }) =>
  act<StoredPostmortem>(id, `postmortems/${encodeURIComponent(pmId)}/review`, body);
export const transitionPostmortem = (id: string, pmId: string, body: { revision: number; to: PostmortemStatus }) =>
  act<StoredPostmortem>(id, `postmortems/${encodeURIComponent(pmId)}/transition`, body);

/**
 * The inputs a transition needs from the operator, beyond the revision — read off the blockers the
 * server sent rather than decided here, so a field is asked for exactly when the contract names it.
 * Only the two the transition body can carry are offered as fields; a blocker naming roles, an
 * attestation or a postmortem is satisfied by another action, which the page shows instead.
 */
export function transitionInputsNeeded(blockers: ReadonlyArray<string>): {
  readonly rootCause: boolean;
  readonly cancelledReason: boolean;
  readonly otherBlockers: ReadonlyArray<string>;
} {
  const rootCause = blockers.some((b) => b.startsWith("rootCause"));
  const cancelledReason = blockers.some((b) => b.startsWith("cancelledReason"));
  return {
    rootCause,
    cancelledReason,
    otherBlockers: blockers.filter((b) => !b.startsWith("rootCause") && !b.startsWith("cancelledReason")),
  };
}

/** Roles held now — assignments not handed off, which is what the contract counts toward triage. */
export function activeRoles(assignments: ReadonlyArray<RoleAssignment>): ReadonlyArray<RoleAssignment> {
  return assignments.filter((a) => a.handedOffAt === null);
}

/** The sentence a refused action renders, keyed on the code this surface answers. */
export function incidentFailureSentence(err: unknown): string {
  if (!(err instanceof IncidentError)) return err instanceof Error ? err.message : String(err);
  switch (err.code) {
    case "revision_conflict":
      return "Somebody changed this incident since you loaded it. Reload, check what changed, and try again.";
    case "principal_names_no_person":
      return "This credential names no person, and every incident change is attributed to one. Sign in as a user.";
    case "audit_unavailable":
      return "The change could not be recorded, so it was refused rather than made unaudited. This is retryable.";
    case "already_attested":
      return "External communication is already attested for this incident; record a later update as a 'comms sent' note.";
    case "postmortem_unpublished":
      return `${err.detail}. Publish the postmortem (two reviewers, neither its author) before closing.`;
    case "author_cannot_review":
      return "You wrote this postmortem, so you cannot review it; two other people must.";
    default:
      return err.detail;
  }
}

export interface PostmortemDraftForm {
  readonly title: string;
  readonly summary: string;
  readonly rootCause: string;
  readonly detection: string;
  readonly response: string;
  readonly impact: string;
  readonly timelineSummary: string;
  /** One entry per line; blank lines are dropped. */
  readonly whatWentWrong: string;
  readonly lessonsLearned: string;
  readonly confidentialityClass: string;
  readonly actionItemTitle: string;
  readonly actionItemOwner: string;
  /** `YYYY-MM-DD`. */
  readonly actionItemDue: string;
}

function lines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

/**
 * The body the draft route takes, built from the console's form. Lists are one entry per line; an
 * action item is included only when its title is filled, because a sev1 postmortem must carry one
 * and a lower grade need not — the server copies the incident's severity and the contract decides,
 * so this function asks nothing about severity. `blamelessAttested` is sent as the literal the
 * route requires: the form's checkbox gates the submit button, so the body is never built without it.
 */
export function postmortemDraftBody(form: PostmortemDraftForm, now: Date): Record<string, unknown> {
  const body: Record<string, unknown> = {
    title: form.title.trim(),
    summary: form.summary.trim(),
    rootCause: form.rootCause.trim(),
    detection: form.detection.trim(),
    response: form.response.trim(),
    impact: form.impact.trim(),
    timelineSummary: form.timelineSummary.trim(),
    whatWentWrong: lines(form.whatWentWrong),
    lessonsLearned: lines(form.lessonsLearned),
    confidentialityClass: form.confidentialityClass,
    blamelessAttested: true,
  };
  if (form.actionItemTitle.trim() !== "") {
    body["actionItems"] = [
      {
        id: `ai-${now.getUTCFullYear()}-0001`,
        title: form.actionItemTitle.trim(),
        description: form.actionItemTitle.trim(),
        owner: form.actionItemOwner.trim(),
        priority: "high",
        status: "open",
        createdAt: now.toISOString(),
        dueAt: `${form.actionItemDue}T23:59:59.000Z`,
      },
    ];
  }
  return body;
}
