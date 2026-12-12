import {
  IncidentRecordSchema,
  activeAssignmentFor,
  pagedTimelineMessage,
  pagedTimelineMetadata,
  type IncidentCategory,
  type IncidentRecord,
  type IncidentRole,
  type PagedTimelineFacts,
  type Severity,
  type TimelineEntry,
} from "@crossengin/incident-response";

import { SystemClock, type Clock } from "./clock.js";
import {
  transitionIncident,
  type TransitionIncidentInput,
} from "./transitions.js";

/** Timeline kinds a caller may append freely; the rest are stamped by the operation itself. */
export const NOTE_KINDS = [
  "observation",
  "action_taken",
  "comms_sent",
  "runbook_invoked",
] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export class RoleNotAssignedError extends Error {
  constructor(readonly role: IncidentRole) {
    super(`no active assignment for role '${role}'`);
    this.name = "RoleNotAssignedError";
  }
}

export interface DeclareIncidentInput {
  readonly id: string;
  readonly title: string;
  readonly severity: Severity;
  readonly category: IncidentCategory;
  readonly declaredBy: string;
  readonly detail: string;
  readonly declaredAt?: string;
  readonly affectedTenantIds?: readonly string[];
  readonly affectedRegions?: readonly string[];
  readonly securityIncident?: boolean;
  readonly breachDataClasses?: readonly string[];
  /** The automated signal this declaration is for; null for a human declaration. */
  readonly autoDeclaredFor?: string | null;
  readonly metadata?: Record<string, unknown>;
}

export interface AssignRoleInput {
  readonly role: IncidentRole;
  readonly userId: string;
  readonly actorUserId: string;
  readonly at?: string;
  readonly message?: string;
}

export interface HandOffRoleInput {
  readonly role: IncidentRole;
  readonly toUserId: string;
  readonly reason: string;
  readonly actorUserId: string;
  readonly at?: string;
  readonly message?: string;
}

export interface ChangeSeverityInput {
  readonly severity: Severity;
  readonly reason: string;
  readonly actorUserId: string;
  readonly at?: string;
}

export interface NoteInput {
  readonly kind: NoteKind;
  readonly message: string;
  readonly actorUserId: string;
  readonly at?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface NotePageInput {
  readonly facts: PagedTimelineFacts;
  readonly actorUserId: string;
  readonly at?: string;
}

export interface AttachPostmortemInput {
  readonly postmortemId: string;
  readonly actorUserId: string;
  readonly at?: string;
}

export interface AttestExternalCommunicationInput {
  /** Where it was communicated: a status-page URL or a ticket key an auditor can follow. */
  readonly reference: string;
  /** The person attesting. A route takes this from the credential and never from the body. */
  readonly actorUserId: string;
  readonly at?: string;
}

/**
 * Attesting twice is refused rather than overwriting: the attestation is a record of a past act, and
 * replacing it would lose who made the first claim. A later update to customers is a `comms_sent`
 * note, which is what the timeline already has for it.
 */
export class ExternalCommunicationAlreadyAttestedError extends Error {
  constructor(
    readonly incidentId: string,
    readonly attestedBy: string,
  ) {
    super(`incident '${incidentId}' was already attested as communicated externally by '${attestedBy}'`);
    this.name = "ExternalCommunicationAlreadyAttestedError";
  }
}

export interface IncidentExecutorOptions {
  readonly clock?: Clock;
}

/**
 * Drives one incident's lifecycle as a pure function of its current record.
 *
 * Every operation returns a fresh `IncidentRecord` parsed by the contract schema and appends
 * exactly one timeline entry, so the timeline is a complete account of how the record reached
 * its current shape — which is what lets a persistence layer treat it as an append-only log and
 * re-derive the projection from it.
 */
export class IncidentExecutor {
  private readonly clock: Clock;

  constructor(opts: IncidentExecutorOptions = {}) {
    this.clock = opts.clock ?? new SystemClock();
  }

  declare(input: DeclareIncidentInput): IncidentRecord {
    const at = input.declaredAt ?? this.clock.nowIso();
    return IncidentRecordSchema.parse({
      id: input.id,
      title: input.title,
      severity: input.severity,
      category: input.category,
      status: "declared",
      affectedTenantIds: [...(input.affectedTenantIds ?? [])],
      affectedRegions: [...(input.affectedRegions ?? [])],
      securityIncident: input.securityIncident ?? false,
      breachDataClasses: [...(input.breachDataClasses ?? [])],
      autoDeclaredFor: input.autoDeclaredFor ?? null,
      declaredAt: at,
      declaredBy: input.declaredBy,
      timeline: [
        {
          occurredAt: at,
          actorUserId: input.declaredBy,
          kind: "declared",
          message: input.detail,
          metadata: input.metadata ?? {},
        },
      ],
    });
  }

  assignRole(record: IncidentRecord, input: AssignRoleInput): IncidentRecord {
    const at = input.at ?? this.clock.nowIso();
    return this.withEntry(
      {
        ...record,
        roleAssignments: [
          ...record.roleAssignments,
          {
            role: input.role,
            userId: input.userId,
            assignedAt: at,
            handedOffAt: null,
            handedOffToUserId: null,
          },
        ],
      },
      {
        occurredAt: at,
        actorUserId: input.actorUserId,
        kind: "role_assigned",
        message: input.message ?? `${input.role} assigned to ${input.userId}`,
        metadata: { role: input.role, userId: input.userId },
      },
    );
  }

  /**
   * Closes the active assignment for a role and opens a new one in the same step. Split across
   * two calls it would pass through a state where a required role has no holder, which the schema
   * rejects for a triaged incident — so the handoff is one transition, not two.
   */
  handOffRole(record: IncidentRecord, input: HandOffRoleInput): IncidentRecord {
    const at = input.at ?? this.clock.nowIso();
    const active = activeAssignmentFor(record.roleAssignments, input.role);
    if (active === null) throw new RoleNotAssignedError(input.role);
    const assignments = record.roleAssignments.map((a) =>
      a === active
        ? {
            ...a,
            handedOffAt: at,
            handedOffToUserId: input.toUserId,
            handedOffReason: input.reason,
          }
        : a,
    );
    return this.withEntry(
      {
        ...record,
        roleAssignments: [
          ...assignments,
          {
            role: input.role,
            userId: input.toUserId,
            assignedAt: at,
            handedOffAt: null,
            handedOffToUserId: null,
          },
        ],
      },
      {
        occurredAt: at,
        actorUserId: input.actorUserId,
        kind: "role_handed_off",
        message:
          input.message ??
          `${input.role} handed from ${active.userId} to ${input.toUserId}: ${input.reason}`,
        metadata: { role: input.role, fromUserId: active.userId, toUserId: input.toUserId },
      },
    );
  }

  /**
   * A severity change can make an already-legal record illegal: sev1 demands five active roles
   * and a status page where sev3 demands neither, so an upgrade of a triaged incident is refused
   * until those are in place. That refusal is the point — it is the same rule the transition into
   * `triaged` would have enforced.
   */
  changeSeverity(record: IncidentRecord, input: ChangeSeverityInput): IncidentRecord {
    const at = input.at ?? this.clock.nowIso();
    return this.withEntry(
      { ...record, severity: input.severity },
      {
        occurredAt: at,
        actorUserId: input.actorUserId,
        kind: "severity_changed",
        message: `severity ${record.severity} -> ${input.severity}: ${input.reason}`,
        metadata: { from: record.severity, to: input.severity, reason: input.reason },
      },
    );
  }

  note(record: IncidentRecord, input: NoteInput): IncidentRecord {
    const at = input.at ?? this.clock.nowIso();
    return this.withEntry(record, {
      occurredAt: at,
      actorUserId: input.actorUserId,
      kind: input.kind,
      message: input.message,
      metadata: input.metadata ?? {},
    });
  }

  /**
   * Records that somebody was paged, or that a page was closed, on the incident's own timeline.
   *
   * Appends and changes nothing else: a page is a fact about the incident, not a step in its
   * lifecycle, so it must not move the status, stamp a timestamp or touch the severity. ADR-0326
   * made a page's delivery evidence by writing an audit row; this is the half an incident review
   * actually opens. It was for a time the *only* witness for a platform-scope page, because
   * `meta.audit_log.tenant_id` was NOT NULL and an SLO surface is never a tenant; ADR-0331 made
   * that row expressible, so the two are now a pair rather than a fallback — and this one still
   * lands when the emitter is unreachable, which is the condition a compromise finding escalates
   * for in the first place.
   *
   * Callable on an incident in **any** status, `closed` and `cancelled` included. A resolve's note
   * arrives after the close-out by construction, so refusing on a terminal status would drop
   * precisely the note that says the alert was closed.
   */
  notePage(record: IncidentRecord, input: NotePageInput): IncidentRecord {
    const at = input.at ?? this.clock.nowIso();
    return this.withEntry(record, {
      occurredAt: at,
      actorUserId: input.actorUserId,
      kind: "paged",
      message: pagedTimelineMessage(input.facts),
      metadata: pagedTimelineMetadata(input.facts),
    });
  }

  /**
   * Records that the incident was communicated outside the platform, which is what
   * `publiclyVisible` means (ADR-0486). It used to be a boolean any caller could pass on a
   * transition or a severity change; the contract demands it for sev1/sev2 before triage, so a
   * severe incident's lifecycle was gated on a claim nobody made. It is set here and nowhere else,
   * with the reference and the attester beside it, and the contract holds the two equal.
   */
  attestExternalCommunication(
    record: IncidentRecord,
    input: AttestExternalCommunicationInput,
  ): IncidentRecord {
    if (record.externalCommunication !== null) {
      throw new ExternalCommunicationAlreadyAttestedError(
        record.id,
        record.externalCommunication.attestedBy,
      );
    }
    const at = input.at ?? this.clock.nowIso();
    return this.withEntry(
      {
        ...record,
        publiclyVisible: true,
        externalCommunication: {
          reference: input.reference,
          attestedBy: input.actorUserId,
          attestedAt: at,
        },
      },
      {
        occurredAt: at,
        actorUserId: input.actorUserId,
        kind: "comms_sent",
        message: `communicated externally: ${input.reference}`,
        metadata: { reference: input.reference, attestation: true },
      },
    );
  }

  attachPostmortem(record: IncidentRecord, input: AttachPostmortemInput): IncidentRecord {
    const at = input.at ?? this.clock.nowIso();
    return this.withEntry(
      { ...record, postmortemId: input.postmortemId },
      {
        occurredAt: at,
        actorUserId: input.actorUserId,
        kind: "action_taken",
        message: `postmortem ${input.postmortemId} attached`,
        metadata: { postmortemId: input.postmortemId },
      },
    );
  }

  transition(record: IncidentRecord, input: TransitionIncidentInput): IncidentRecord {
    return transitionIncident(record, input);
  }

  private withEntry(draft: IncidentRecord, entry: TimelineEntry): IncidentRecord {
    return IncidentRecordSchema.parse({
      ...draft,
      timeline: [...draft.timeline, entry],
    });
  }
}
