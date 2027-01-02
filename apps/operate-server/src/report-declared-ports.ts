import { declaredReportSlotText, declaredReportSlotWhen } from "./automation-notices.js";
import type { OutboundEvent } from "./integrations-model.js";
import type { IntegrationService } from "./integrations-service.js";
import type { WebhookEndpoint } from "./integrations-store.js";
import { declaredWebhookUrlKey } from "./report-declared.js";
import {
  DECLARED_REPORT_WEBHOOK_EVENT,
  type DeclaredStoragePort,
  type DeclaredWebhookEndpoint,
  type DeclaredWebhookPort,
} from "./report-declared-schedule.js";

/**
 * The two destinations a declared report's schedule writes to besides a person (ADR-0628), each built
 * from the deployment's own wiring: its object storage (ADR-0487) and its outbound webhook layer
 * (ADR-0567). Neither holds anybody's grant, so neither is reached unless the deployment configured
 * it, and the schedule runner refuses by name when it did not.
 */

/** One bucket of the deployment's object store, as a declared report's delivery reaches it. */
export interface DeclaredObjectBucket {
  readonly bucket: string;
  /**
   * `GetBucketVersioning`: whether a delete must remove every version (ADR-0647). Each of the three
   * takes a `signal` that aborts its requests, so the sweep can bound a delete (ADR-0663).
   */
  versioning(options?: {
    readonly signal?: AbortSignal;
  }): Promise<"unversioned" | "enabled" | "suspended">;
  /** A 404 is "already gone" and resolves; the sweep relies on that (ADR-0637). */
  deleteObject(key: string, options?: { readonly signal?: AbortSignal }): Promise<void>;
  /** Every version and delete marker of exactly this key (ADR-0647). */
  deleteAllVersions(key: string, options?: { readonly signal?: AbortSignal }): Promise<number>;
}

/** The configured bucket, which a delivery also writes to. */
export interface ObjectPutter extends DeclaredObjectBucket {
  putObject(
    key: string,
    body: string,
    contentType: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
}

/**
 * How long a bucket's versioning answer is trusted. Versioning can be turned on while the process
 * runs, and a bucket answering "unversioned" from a stale probe would have its expired objects only
 * hidden behind delete markers, so the answer is asked again on this cadence; it is cheap (one GET
 * per bucket per hour) next to the deletes it decides.
 */
export const DECLARED_VERSIONING_PROBE_TTL_MS = 60 * 60 * 1000;

export interface DeclaredStoragePortOptions {
  /** Earlier buckets on the same endpoint and credentials, whose objects the sweep may still delete. */
  readonly previousBuckets?: readonly DeclaredObjectBucket[];
  /** Earlier `OBJECT_STORAGE_KEY_PREFIX` values; `""` for a deployment that once had none. */
  readonly previousKeyPrefixes?: readonly string[];
  readonly now?: () => number;
}

export function declaredStoragePort(
  objects: ObjectPutter,
  keyPrefix: string,
  options: DeclaredStoragePortOptions = {},
): DeclaredStoragePort {
  const byBucket = new Map<string, DeclaredObjectBucket>([[objects.bucket, objects]]);
  for (const b of options.previousBuckets ?? [])
    if (!byBucket.has(b.bucket)) byBucket.set(b.bucket, b);
  const now = options.now ?? ((): number => Date.now());
  const probed = new Map<string, { readonly versioned: boolean; readonly at: number }>();
  const versioned = async (b: DeclaredObjectBucket, signal?: AbortSignal): Promise<boolean> => {
    const cached = probed.get(b.bucket);
    if (cached !== undefined && now() - cached.at < DECLARED_VERSIONING_PROBE_TTL_MS)
      return cached.versioned;
    // A probe that fails throws: the delete is then counted failed and its row kept, rather than
    // guessing "unversioned" and leaving every version behind.
    const state = await b.versioning(signal !== undefined ? { signal } : {});
    // A suspended bucket still holds every version written while versioning was on.
    const answer = state !== "unversioned";
    probed.set(b.bucket, { versioned: answer, at: now() });
    return answer;
  };
  return {
    bucket: objects.bucket,
    keyPrefix,
    previousKeyPrefixes: [...(options.previousKeyPrefixes ?? [])],
    removableBuckets: [...byBucket.keys()],
    put: (key, body, contentType, signal) =>
      objects.putObject(key, body, contentType, signal !== undefined ? { signal } : {}),
    remove: async (ref, signal) => {
      const b = byBucket.get(ref.bucket);
      if (b === undefined)
        throw new Error("the object is in a bucket this deployment does not declare");
      const options = signal !== undefined ? { signal } : {};
      if (await versioned(b, signal)) {
        await b.deleteAllVersions(ref.key, options);
        return "versions_deleted";
      }
      await b.deleteObject(ref.key, options);
      return "deleted";
    },
  };
}

export function declaredWebhookPort(
  store: {
    endpointsOf(tenantId: string): Promise<readonly WebhookEndpoint[]>;
    endpoint(tenantId: string, endpointId: string): Promise<WebhookEndpoint | null>;
  },
  service: Pick<IntegrationService, "queueTo">,
  now: () => Date = () => new Date(),
): DeclaredWebhookPort {
  return {
    endpointFor: async (tenantId, url): Promise<DeclaredWebhookEndpoint> => {
      // The URL as an endpoint stores it, so a declaration and a registration compare equal; the same
      // reading the schedule's duplicate check uses (ADR-0637).
      const want = declaredWebhookUrlKey(url);
      if (want === null) return { kind: "not_registered" };
      const matching = (await store.endpointsOf(tenantId)).filter(
        (e) => e.kind === "webhook" && e.url === want,
      );
      if (matching.length === 0) return { kind: "not_registered" };
      // An administrator opts an endpoint in to receiving reports; a URL match alone is not consent.
      const ready = matching.find(
        (e) => e.enabled && e.events.includes(DECLARED_REPORT_WEBHOOK_EVENT),
      );
      return ready === undefined
        ? { kind: "not_subscribed" }
        : { kind: "endpoint", endpointId: ready.endpointId, ownerId: ready.createdBy };
    },
    queue: async (tenantId, endpointId, e): Promise<void> => {
      const endpoint = await store.endpoint(tenantId, endpointId);
      if (endpoint === null)
        throw new Error("the webhook endpoint was removed while the report ran");
      const slot = declaredReportSlotText(e.slot);
      const when = declaredReportSlotWhen(slot);
      const event: OutboundEvent = {
        event: DECLARED_REPORT_WEBHOOK_EVENT,
        occurredAt: now().toISOString(),
        tenantId,
        sourceEntity: null,
        sourceId: null,
        summary: {
          title: "Scheduled report",
          recordLabel: e.reportId,
          what: `ran for its schedule at ${when}`,
          path: `/reports/builder/declared/${e.reportId}`,
          ar: { title: "تقرير مجدول", what: `شُغّل وفق جدوله في ${when}` },
        },
        data: {
          reportId: e.reportId,
          slot: e.slot.toISOString(),
          format: e.format,
          rowsTotal: e.rowsTotal,
          result: e.payload,
        },
        // One delivery per endpoint per report per slot, whichever replica or retake queues it.
        idempotencyKey: `declared-report:${e.reportId}:${slot}:${e.format}`,
      };
      await service.queueTo(event, endpoint);
    },
  };
}
