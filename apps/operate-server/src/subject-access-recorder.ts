import { randomUUID } from "node:crypto";

import type { AuditLogEntry } from "@crossengin/auth";
import {
  deriveSubjectAccessIdentifierKey,
  hmacSha256Hex,
  type PepperRing,
} from "@crossengin/crypto";
import {
  DEFAULT_SUBJECT_ACCESS_CEILING,
  type SubjectAccessExportEvent,
  type SubjectAccessOptions,
  type SubjectAccessRequestActEvent,
  type SubjectAccessRequestStore,
  type SubjectAccessSupplementSource,
  type SubjectErasureWiring,
} from "@crossengin/operate-runtime";

import { auditActor, auditEntry } from "./audit-log-store.js";

/** The `meta.audit_log` operation an export files under. */
export const SUBJECT_ACCESS_EXPORTED_OPERATION = "subject_access.exported";

export interface SubjectAccessWiring {
  readonly roles: readonly string[];
  readonly ceiling: number | null;
  /** The credential pepper ring; the current pepper keys the identifier digest. */
  readonly pepper: PepperRing;
  readonly emit: (entry: AuditLogEntry) => Promise<void>;
  /** What the export holds beside the records (ADR-0573): an applicant's emails, record discussions. */
  readonly supplements?: SubjectAccessSupplementSource;
  /** The request lifecycle (ADR-0595); absent, only the export is mounted. */
  readonly requests?: {
    readonly store: SubjectAccessRequestStore;
    readonly warningDays: number;
    /** The tenant's `defaults.timezone`, for the receipt day (ADR-0600). */
    readonly timeZoneFor?: (tenantId: string) => Promise<string | null | undefined>;
    /** Whether an extension records the subject's notice (ADR-0600). */
    readonly queuesExtensionNotices?: boolean;
    /** A person's erasure (ADR-0615): the proof's writer. Absent, an erasure request is refused. */
    readonly erasure?: SubjectErasureWiring;
  };
}

/** The `meta.audit_log` operation one request act files under: `subject_access.request_<act>`. */
export function subjectAccessRequestOperation(act: SubjectAccessRequestActEvent["act"]): string {
  return `subject_access.request_${act}`;
}

/**
 * The export's record and digest, as the runtime's `SubjectAccessOptions` (ADR-0488).
 *
 * Each export, and since ADR-0595 each act on a request, is recorded in `meta.audit_log`, which the
 * Article 17 erasure retains and fences against a tenant `DELETE` (ADR-0400). The request table itself
 * is fenced against a tenant `DELETE` too since ADR-0595, but is in neither retention set — it is the
 * tenant's working record and goes with the tenant — so the trail of what was asked and answered is
 * this log. The row files the identifier as an HMAC under a per-tenant key from the pepper, with the
 * pepper's version beside it so a later reader knows which key, and never the value: the log outlives
 * the person's erasure.
 */
export function buildSubjectAccessOptions(wiring: SubjectAccessWiring): SubjectAccessOptions {
  const pepperBytes = new TextEncoder().encode(wiring.pepper.pepper);
  // A request digested before a pepper rotation is checked under the key it was digested with, which
  // the ring still holds as retired; a version the ring no longer holds answers `null`, and the route
  // refuses by name rather than comparing against the wrong key.
  const pepperAt = (version: number): Uint8Array | null => {
    if (version === wiring.pepper.version) return pepperBytes;
    const retired = wiring.pepper.retired.get(version);
    return retired === undefined ? null : new TextEncoder().encode(retired);
  };
  const digestUnder = (
    key: Uint8Array,
    tenantId: string,
    entity: string,
    field: string,
    value: string,
  ): string =>
    hmacSha256Hex(deriveSubjectAccessIdentifierKey(key, tenantId), `${entity}.${field}\n${value}`);
  return {
    ...(wiring.requests !== undefined
      ? {
          requests: {
            store: wiring.requests.store,
            warningDays: wiring.requests.warningDays,
            ...(wiring.requests.timeZoneFor !== undefined
              ? { timeZoneFor: wiring.requests.timeZoneFor }
              : {}),
            ...(wiring.requests.queuesExtensionNotices !== undefined
              ? { queuesExtensionNotices: wiring.requests.queuesExtensionNotices }
              : {}),
            ...(wiring.requests.erasure !== undefined ? { erasure: wiring.requests.erasure } : {}),
            digestKeyVersion: wiring.pepper.version,
            digestIdentifierAt: (version, tenantId, entity, field, value) => {
              const key = pepperAt(version);
              return key === null ? null : digestUnder(key, tenantId, entity, field, value);
            },
            // Each act, before it is written. The row names the request, the act, the status it moves
            // to and the deadline in force, plus facts that name nobody; never the identifier and never
            // a free-text reason, because this log outlives an Article 17 erasure.
            recordAct: async (event: SubjectAccessRequestActEvent): Promise<void> => {
              await wiring.emit(
                auditEntry({
                  id: randomUUID(),
                  tenantId: event.tenantId,
                  occurredAt: event.at,
                  actor: auditActor({ userId: event.actorUserId }),
                  operation: subjectAccessRequestOperation(event.act),
                  entity: "SubjectAccessRequest",
                  entityId: event.requestId,
                  after: {
                    legalBasis: event.legalBasis,
                    status: event.status,
                    deadlineAt: event.deadlineAt,
                    ...(event.facts !== undefined ? event.facts : {}),
                  },
                }),
              );
            },
          },
        }
      : {}),
    ...(wiring.supplements !== undefined ? { supplements: wiring.supplements } : {}),
    roles: new Set(wiring.roles),
    ceiling: wiring.ceiling ?? DEFAULT_SUBJECT_ACCESS_CEILING,
    digestIdentifier: (tenantId, entity, field, value) =>
      digestUnder(pepperBytes, tenantId, entity, field, value),
    record: async (event: SubjectAccessExportEvent): Promise<void> => {
      await wiring.emit(
        auditEntry({
          id: randomUUID(),
          tenantId: event.tenantId,
          occurredAt: event.at,
          actor: auditActor({ userId: event.actorUserId }),
          operation: SUBJECT_ACCESS_EXPORTED_OPERATION,
          entity: event.entity,
          after: {
            field: event.field,
            identifierDigest: event.identifierDigest,
            digestKeyVersion: wiring.pepper.version,
            recordCount: event.recordCount,
            complete: event.complete,
            sections: event.sections,
            ...(event.supplements !== undefined ? { supplements: event.supplements } : {}),
          },
        }),
      );
    },
  };
}
