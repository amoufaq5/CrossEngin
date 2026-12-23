import { randomUUID } from "node:crypto";

import type { AuditLogEntry } from "@crossengin/auth";
import { deriveSubjectAccessIdentifierKey, hmacSha256Hex, type PepperRing } from "@crossengin/crypto";
import {
  DEFAULT_SUBJECT_ACCESS_CEILING,
  type SubjectAccessExportEvent,
  type SubjectAccessOptions,
  type SubjectAccessSupplementSource,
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
}

/**
 * The export's record and digest, as the runtime's `SubjectAccessOptions` (ADR-0488).
 *
 * Recorded in `meta.audit_log` and deliberately not in `meta.subject_access_requests`: the audit log
 * is retained by the Article 17 erasure and fenced against a tenant `DELETE` (ADR-0400), while that
 * table is in neither retention set and carries no fence, so the first store written for it would
 * keep the record of an answered request exactly as long as the tenant chose to. The row files the
 * identifier as an HMAC under a per-tenant key from the pepper, with the pepper's version beside it
 * so a later reader knows which key, and never the value: the log outlives the person's erasure.
 */
export function buildSubjectAccessOptions(wiring: SubjectAccessWiring): SubjectAccessOptions {
  const pepperBytes = new TextEncoder().encode(wiring.pepper.pepper);
  return {
    ...(wiring.supplements !== undefined ? { supplements: wiring.supplements } : {}),
    roles: new Set(wiring.roles),
    ceiling: wiring.ceiling ?? DEFAULT_SUBJECT_ACCESS_CEILING,
    digestIdentifier: (tenantId, entity, field, value) =>
      hmacSha256Hex(deriveSubjectAccessIdentifierKey(pepperBytes, tenantId), `${entity}.${field}\n${value}`),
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
