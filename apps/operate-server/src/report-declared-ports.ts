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

/** The deployment's object store, as `putObject` reaches it. */
export interface ObjectPutter {
  readonly bucket: string;
  putObject(key: string, body: string, contentType: string): Promise<void>;
  /** A 404 is "already gone" and resolves; the sweep relies on that (ADR-0637). */
  deleteObject(key: string): Promise<void>;
}

export function declaredStoragePort(objects: ObjectPutter, keyPrefix: string): DeclaredStoragePort {
  return {
    bucket: objects.bucket,
    keyPrefix,
    put: (key, body, contentType) => objects.putObject(key, body, contentType),
    remove: (key) => objects.deleteObject(key),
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
