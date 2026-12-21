import type { PgConnection } from "@crossengin/kernel-pg";
import { DELIVERY_HEADER_NAME, EVENT_HEADER_NAME, signWebhookDelivery } from "@crossengin/sdk";

import {
  canonicalJson,
  checkEndpointUrl,
  isRetryableStatus,
  newDeliveryId,
  openIntegrationValue,
  retryDelayMs,
  sha256Hex,
  slackMessage,
  TEST_EVENT,
  teamsMessage,
  webhookBody,
  type EventSummary,
  type OutboundEvent,
  type UrlPolicy,
} from "./integrations-model.js";
import type { OutboundSender } from "./integrations-transport.js";
import type {
  PostgresIntegrationStore,
  WebhookDelivery,
  WebhookDeliveryInsert,
  WebhookDeliveryOutcome,
  WebhookEndpoint,
} from "./integrations-store.js";

/** The header a delivery also carries, during a rotation's overlap, signed with the previous secret. */
export const PREVIOUS_SIGNATURE_HEADER_NAME = "CrossEngin-Signature-Previous";

export const DEFAULT_MAX_ATTEMPTS = 8;

export type IntegrationStorePort = Pick<
  PostgresIntegrationStore,
  | "subscribers"
  | "enqueue"
  | "claimDue"
  | "recordOutcome"
  | "endpoint"
  | "tenantIds"
>;

export interface DrainReport {
  readonly tenantId: string;
  readonly claimed: number;
  readonly delivered: number;
  readonly retrying: number;
  readonly failed: number;
  readonly dropped: number;
}

/**
 * Fan-out and delivery (ADR-0567).
 *
 * **Fan-out** turns one event into one outbox row per enabled endpoint subscribed to it, in the
 * caller's transaction: the stored payload for a webhook is the exact body that will be sent (key
 * sorted, so its SHA-256 is the bytes on the wire), and for Slack and Teams it is the message already
 * formatted, so a retry after a restart sends the same message.
 *
 * **Delivery** opens the endpoint's sealed secret or URL with the deployment secret, re-checks the
 * URL's static rules (an endpoint saved before a rule tightened is not grandfathered), signs a
 * webhook body with the sdk's `t=…,v1=…` header — and, during a rotation's overlap, a second header
 * under the previous secret — and records the answer against its claim.
 */
export class IntegrationService {
  private readonly now: () => Date;

  constructor(
    private readonly deps: {
      readonly store: IntegrationStorePort;
      readonly secret: Uint8Array;
      readonly send: OutboundSender;
      readonly policy: UrlPolicy;
      readonly consoleUrl: string | null;
      readonly maxAttempts?: number;
      readonly now?: () => Date;
    },
  ) {
    this.now = deps.now ?? ((): Date => new Date());
  }

  /** Builds the rows for one event and every endpoint subscribed to it. Pure: no store call. */
  rowsFor(e: OutboundEvent, endpoints: readonly WebhookEndpoint[], isTest = false): readonly WebhookDeliveryInsert[] {
    return endpoints.map((ep) => {
      const deliveryId = newDeliveryId();
      const payload = this.payloadFor(ep, deliveryId, e);
      return {
        tenantId: e.tenantId,
        deliveryId,
        endpointId: ep.endpointId,
        event: e.event,
        payload,
        payloadSha256: sha256Hex(canonicalJson(payload)),
        sourceEntity: e.sourceEntity,
        sourceId: e.sourceId,
        isTest,
        maxAttempts: this.deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      };
    });
  }

  private payloadFor(ep: WebhookEndpoint, deliveryId: string, e: OutboundEvent): Record<string, unknown> {
    if (ep.kind === "slack") return slackMessage(e.summary, e.event, this.deps.consoleUrl);
    if (ep.kind === "teams") return teamsMessage(e.summary, e.event, this.deps.consoleUrl);
    return webhookBody(deliveryId, e);
  }

  /**
   * Queues an event for its subscribers in the caller's transaction. Answers the rows inserted —
   * zero, cheaply, when nothing subscribes, which is every write on a tenant with no endpoint.
   */
  async publish(e: OutboundEvent, tx: PgConnection | undefined): Promise<number> {
    const endpoints = await this.deps.store.subscribers(e.tenantId, e.event, tx);
    if (endpoints.length === 0) return 0;
    return this.deps.store.enqueue(this.rowsFor(e, endpoints), e.tenantId, tx);
  }

  /** The test event for one endpoint, queued like any other so it shows in the delivery log. */
  async queueTest(endpoint: WebhookEndpoint, principalId: string): Promise<string> {
    const summary: EventSummary = { title: "Test message", recordLabel: null, what: "from CrossEngin: this connection works.", path: null };
    const e: OutboundEvent = {
      event: TEST_EVENT,
      occurredAt: this.now().toISOString(),
      tenantId: endpoint.tenantId,
      sourceEntity: null,
      sourceId: null,
      summary,
      data: { requestedBy: principalId },
    };
    const rows = this.rowsFor(e, [endpoint], true);
    await this.deps.store.enqueue(rows, endpoint.tenantId, undefined);
    return rows[0]?.deliveryId ?? "";
  }

  /** One attempt for one claimed delivery: what to record. Never throws. */
  async attempt(d: WebhookDelivery, endpoint: WebhookEndpoint | null): Promise<WebhookDeliveryOutcome> {
    const base = { signature: null, signedAt: null, responseStatus: null, responseBodySha256: null, failureReason: null, nextRetryAt: null, droppedReason: null };
    if (endpoint === null) return { ...base, status: "dropped", droppedReason: "the endpoint was removed" };
    if (!endpoint.enabled) return { ...base, status: "dropped", droppedReason: "the endpoint is disabled" };
    const sealed = endpoint.kind === "webhook" ? null : endpoint.urlSealed;
    const rawUrl = endpoint.kind === "webhook" ? endpoint.url : sealed === null ? null : openIntegrationValue(this.deps.secret, endpoint.tenantId, endpoint.endpointId, "url", sealed);
    if (rawUrl === null) return { ...base, status: "failed", failureReason: "the stored URL does not open with this deployment's WEBHOOK_SECRET" };
    const checked = checkEndpointUrl(endpoint.kind, rawUrl, this.deps.policy);
    if (!checked.ok) return { ...base, status: "failed", failureReason: `${checked.code}: ${checked.detail}` };
    const body = canonicalJson(d.payload);
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "CrossEngin-Webhooks/1" };
    let signature: string | null = null;
    let signedAt: string | null = null;
    if (endpoint.kind === "webhook") {
      const current = endpoint.secretSealed === null ? null : openIntegrationValue(this.deps.secret, endpoint.tenantId, endpoint.endpointId, "secret", endpoint.secretSealed);
      if (current === null) return { ...base, status: "failed", failureReason: "the signing secret does not open with this deployment's WEBHOOK_SECRET" };
      const now = this.now();
      const ts = Math.floor(now.getTime() / 1000);
      const signed = signWebhookDelivery({ secretBytes: new TextEncoder().encode(current), body, timestampSeconds: ts });
      Object.assign(headers, signed.headers);
      headers[EVENT_HEADER_NAME] = d.event;
      headers[DELIVERY_HEADER_NAME] = d.deliveryId;
      signature = signed.signatureValue;
      signedAt = now.toISOString();
      const overlap = endpoint.previousSecretSealed !== null && endpoint.previousSecretUntil !== null && Date.parse(endpoint.previousSecretUntil) > now.getTime();
      if (overlap && endpoint.previousSecretSealed !== null) {
        const previous = openIntegrationValue(this.deps.secret, endpoint.tenantId, endpoint.endpointId, "secret", endpoint.previousSecretSealed);
        if (previous !== null) {
          headers[PREVIOUS_SIGNATURE_HEADER_NAME] = signWebhookDelivery({ secretBytes: new TextEncoder().encode(previous), body, timestampSeconds: ts }).signatureValue;
        }
      }
    }
    const result = await this.deps.send({ url: checked.url, headers, body });
    const made = d.attempt + 1;
    const retryOrFail = (reason: string, status: number | null, bodySha: string | null): WebhookDeliveryOutcome =>
      made >= d.maxAttempts
        ? { ...base, signature, signedAt, responseStatus: status, responseBodySha256: bodySha, status: "failed", failureReason: `${reason}; gave up after ${String(made)} attempts` }
        : {
            ...base,
            signature,
            signedAt,
            responseStatus: status,
            responseBodySha256: bodySha,
            status: "retrying",
            failureReason: reason,
            nextRetryAt: new Date(this.now().getTime() + retryDelayMs(made)).toISOString(),
          };
    if (result.kind === "refused_address") {
      return { ...base, signature, signedAt, status: "failed", failureReason: `url_address_forbidden: ${result.detail}` };
    }
    if (result.kind === "network_error") return retryOrFail(`no answer: ${result.detail}`, null, null);
    if (result.status >= 200 && result.status < 300) {
      return { ...base, signature, signedAt, responseStatus: result.status, responseBodySha256: result.bodySha256, status: "delivered" };
    }
    if (result.status >= 300 && result.status < 400) {
      return { ...base, signature, signedAt, responseStatus: result.status, responseBodySha256: result.bodySha256, status: "failed", failureReason: `the receiver answered ${String(result.status)}, a redirect, which is never followed` };
    }
    if (isRetryableStatus(result.status)) return retryOrFail(`the receiver answered ${String(result.status)}`, result.status, result.bodySha256);
    return { ...base, signature, signedAt, responseStatus: result.status, responseBodySha256: result.bodySha256, status: "failed", failureReason: `the receiver answered ${String(result.status)}, which is not retried` };
  }

  async drainTenant(tenantId: string, limit = 50, leaseMs = 60_000): Promise<DrainReport> {
    const claims = await this.deps.store.claimDue(tenantId, limit, leaseMs);
    const report = { tenantId, claimed: claims.length, delivered: 0, retrying: 0, failed: 0, dropped: 0 };
    const endpoints = new Map<string, WebhookEndpoint | null>();
    for (const { delivery, claimToken } of claims) {
      if (!endpoints.has(delivery.endpointId)) endpoints.set(delivery.endpointId, await this.deps.store.endpoint(tenantId, delivery.endpointId));
      const outcome = await this.attempt(delivery, endpoints.get(delivery.endpointId) ?? null);
      const recorded = await this.deps.store.recordOutcome(tenantId, delivery.deliveryId, claimToken, outcome);
      if (recorded && (outcome.status === "delivered" || outcome.status === "retrying" || outcome.status === "failed" || outcome.status === "dropped")) {
        report[outcome.status] += 1;
      }
    }
    return report;
  }

  async drainAll(onError: (tenantId: string, err: unknown) => void): Promise<readonly DrainReport[]> {
    const reports: DrainReport[] = [];
    for (const tenantId of await this.deps.store.tenantIds()) {
      try {
        const r = await this.drainTenant(tenantId);
        if (r.claimed > 0) reports.push(r);
      } catch (err) {
        onError(tenantId, err);
      }
    }
    return reports;
  }
}
