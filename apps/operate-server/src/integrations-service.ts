import type { PgConnection } from "@crossengin/kernel-pg";
import { DELIVERY_HEADER_NAME, EVENT_HEADER_NAME, signWebhookDelivery } from "@crossengin/sdk";

import {
  canonicalJson,
  checkEndpointUrl,
  idempotentDeliveryId,
  isRetryableStatus,
  messageLanguageOf,
  newDeliveryId,
  openIntegrationValue,
  retryDelayMs,
  sha256Hex,
  slackMessage,
  TEST_EVENT,
  teamsMessage,
  webhookBody,
  type EventSummary,
  type MessageLanguage,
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

/**
 * How a webhook delivery carries trace context from the request that queued it to the drain pass that
 * sends it (ADR-0632). `current` is the `traceparent` to store when queuing; `continue` runs the send
 * inside the stored trace. The serving process backs both with its `RequestTracing`.
 */
export interface DeliveryOriginTrace {
  current(): string | null;
  continue<T>(traceparent: string | null, fn: () => Promise<T>): Promise<T>;
}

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
  | "tenantLocale"
  | "releaseClaims"
  | "sweepFinished"
>;

/** How long a finished delivery (delivered, failed, dropped) stays in the log by default (ADR-0574). */
export const DEFAULT_DELIVERY_RETENTION_DAYS = 30;
/** The floor: a Stripe event Stripe retries for up to three days must still find its row to stay one delivery. */
export const MIN_DELIVERY_RETENTION_DAYS = 7;
export const MAX_DELIVERY_RETENTION_DAYS = 3650;
/** Rows one sweep statement deletes, and the most batches one tenant is given per pass. */
export const SWEEP_BATCH = 1000;
export const SWEEP_MAX_BATCHES_PER_TENANT = 50;

/**
 * Events whose finished deliveries are kept for fewer days than the log's own retention (ADR-0637).
 * A longer figure than the log's is ignored: an event never outlives the rest of the log.
 */
export type EventRetentionDays = Readonly<Record<string, number>>;

export interface SweepReport {
  readonly tenantId: string;
  readonly deleted: number;
  /** True when the per-pass batch ceiling stopped the sweep with more to delete; the next pass continues. */
  readonly more: boolean;
}

export interface DrainReport {
  readonly tenantId: string;
  readonly claimed: number;
  readonly delivered: number;
  readonly retrying: number;
  readonly failed: number;
  readonly dropped: number;
  /** Claimed with an earlier delivery to the same endpoint that went back to waiting, so given back unsent. */
  readonly held: number;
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
      /** ADR-0632: stamps each queued delivery with its trace, and continues it when sending. */
      readonly originTrace?: DeliveryOriginTrace;
    },
  ) {
    this.now = deps.now ?? ((): Date => new Date());
  }

  /**
   * Builds the rows for one event and every endpoint subscribed to it, a Slack or Teams message in
   * `language`. Pure: no store call. An event carrying an idempotency key gets derived delivery ids,
   * so a repeat of it queues nothing.
   */
  rowsFor(
    e: OutboundEvent,
    endpoints: readonly WebhookEndpoint[],
    isTest = false,
    language: MessageLanguage = "en",
  ): readonly WebhookDeliveryInsert[] {
    return endpoints.map((ep) => {
      const deliveryId =
        e.idempotencyKey !== undefined
          ? idempotentDeliveryId(e.tenantId, ep.endpointId, e.event, e.idempotencyKey)
          : newDeliveryId();
      const payload = this.payloadFor(ep, deliveryId, e, language);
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
        originTraceparent: this.deps.originTrace?.current() ?? null,
      };
    });
  }

  private payloadFor(
    ep: WebhookEndpoint,
    deliveryId: string,
    e: OutboundEvent,
    language: MessageLanguage,
  ): Record<string, unknown> {
    if (ep.kind === "slack")
      return slackMessage(e.summary, e.event, this.deps.consoleUrl, language);
    if (ep.kind === "teams")
      return teamsMessage(e.summary, e.event, this.deps.consoleUrl, language);
    return webhookBody(deliveryId, e);
  }

  /**
   * The language a message to these endpoints is written in: read only when one of them is a Slack or
   * Teams connection (a webhook body is English), from the tenant's settings in the same transaction.
   */
  private async languageFor(
    tenantId: string,
    endpoints: readonly WebhookEndpoint[],
    tx: PgConnection | undefined,
  ): Promise<MessageLanguage> {
    if (!endpoints.some((ep) => ep.kind !== "webhook")) return "en";
    return messageLanguageOf(await this.deps.store.tenantLocale(tenantId, tx));
  }

  /**
   * Queues an event for its subscribers in the caller's transaction. Answers the rows inserted —
   * zero, cheaply, when nothing subscribes, which is every write on a tenant with no endpoint.
   */
  async publish(e: OutboundEvent, tx: PgConnection | undefined): Promise<number> {
    const endpoints = await this.deps.store.subscribers(e.tenantId, e.event, tx);
    if (endpoints.length === 0) return 0;
    const language = await this.languageFor(e.tenantId, endpoints, tx);
    return this.deps.store.enqueue(this.rowsFor(e, endpoints, false, language), e.tenantId, tx);
  }

  /**
   * One event for one endpoint the caller already chose (ADR-0628: a declared report's scheduled
   * webhook delivery, sent to the endpoint registered for its URL). Queued like any other, signed and
   * retried by the drain; an event carrying an idempotency key queues nothing the second time.
   */
  async queueTo(e: OutboundEvent, endpoint: WebhookEndpoint): Promise<number> {
    return this.deps.store.enqueue(this.rowsFor(e, [endpoint], false, "en"), e.tenantId, undefined);
  }

  /** The test event for one endpoint, queued like any other so it shows in the delivery log. */
  async queueTest(endpoint: WebhookEndpoint, principalId: string): Promise<string> {
    const summary: EventSummary = {
      title: "Test message",
      recordLabel: null,
      what: "from CrossEngin: this connection works.",
      path: null,
      ar: { title: "رسالة اختبار", what: "من CrossEngin: هذا الاتصال يعمل." },
    };
    const e: OutboundEvent = {
      event: TEST_EVENT,
      occurredAt: this.now().toISOString(),
      tenantId: endpoint.tenantId,
      sourceEntity: null,
      sourceId: null,
      summary,
      data: { requestedBy: principalId },
    };
    const rows = this.rowsFor(
      e,
      [endpoint],
      true,
      await this.languageFor(endpoint.tenantId, [endpoint], undefined),
    );
    await this.deps.store.enqueue(rows, endpoint.tenantId, undefined);
    return rows[0]?.deliveryId ?? "";
  }

  /** One attempt for one claimed delivery: what to record. Never throws. */
  async attempt(
    d: WebhookDelivery,
    endpoint: WebhookEndpoint | null,
  ): Promise<WebhookDeliveryOutcome> {
    const base = {
      signature: null,
      signedAt: null,
      responseStatus: null,
      responseBodySha256: null,
      failureReason: null,
      nextRetryAt: null,
      droppedReason: null,
    };
    if (endpoint === null)
      return { ...base, status: "dropped", droppedReason: "the endpoint was removed" };
    if (!endpoint.enabled)
      return { ...base, status: "dropped", droppedReason: "the endpoint is disabled" };
    const sealed = endpoint.kind === "webhook" ? null : endpoint.urlSealed;
    const rawUrl =
      endpoint.kind === "webhook"
        ? endpoint.url
        : sealed === null
          ? null
          : openIntegrationValue(
              this.deps.secret,
              endpoint.tenantId,
              endpoint.endpointId,
              "url",
              sealed,
            );
    if (rawUrl === null)
      return {
        ...base,
        status: "failed",
        failureReason: "the stored URL does not open with this deployment's WEBHOOK_SECRET",
      };
    const checked = checkEndpointUrl(endpoint.kind, rawUrl, this.deps.policy);
    if (!checked.ok)
      return { ...base, status: "failed", failureReason: `${checked.code}: ${checked.detail}` };
    const body = canonicalJson(d.payload);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "CrossEngin-Webhooks/1",
    };
    let signature: string | null = null;
    let signedAt: string | null = null;
    if (endpoint.kind === "webhook") {
      const current =
        endpoint.secretSealed === null
          ? null
          : openIntegrationValue(
              this.deps.secret,
              endpoint.tenantId,
              endpoint.endpointId,
              "secret",
              endpoint.secretSealed,
            );
      if (current === null)
        return {
          ...base,
          status: "failed",
          failureReason: "the signing secret does not open with this deployment's WEBHOOK_SECRET",
        };
      const now = this.now();
      const ts = Math.floor(now.getTime() / 1000);
      const signed = signWebhookDelivery({
        secretBytes: new TextEncoder().encode(current),
        body,
        timestampSeconds: ts,
      });
      Object.assign(headers, signed.headers);
      headers[EVENT_HEADER_NAME] = d.event;
      headers[DELIVERY_HEADER_NAME] = d.deliveryId;
      signature = signed.signatureValue;
      signedAt = now.toISOString();
      const overlap =
        endpoint.previousSecretSealed !== null &&
        endpoint.previousSecretUntil !== null &&
        Date.parse(endpoint.previousSecretUntil) > now.getTime();
      if (overlap && endpoint.previousSecretSealed !== null) {
        const previous = openIntegrationValue(
          this.deps.secret,
          endpoint.tenantId,
          endpoint.endpointId,
          "secret",
          endpoint.previousSecretSealed,
        );
        if (previous !== null) {
          headers[PREVIOUS_SIGNATURE_HEADER_NAME] = signWebhookDelivery({
            secretBytes: new TextEncoder().encode(previous),
            body,
            timestampSeconds: ts,
          }).signatureValue;
        }
      }
    }
    // Sent as part of the trace that queued it (ADR-0632): the receiver's `traceparent` names the
    // request that caused the event, and the client span is that request's child, not a stray root.
    const send = (): ReturnType<OutboundSender> =>
      this.deps.send({ url: checked.url, headers, body });
    const origin = this.deps.originTrace;
    const result = await (origin !== undefined
      ? origin.continue(d.originTraceparent, send)
      : send());
    const made = d.attempt + 1;
    const retryOrFail = (
      reason: string,
      status: number | null,
      bodySha: string | null,
    ): WebhookDeliveryOutcome =>
      made >= d.maxAttempts
        ? {
            ...base,
            signature,
            signedAt,
            responseStatus: status,
            responseBodySha256: bodySha,
            status: "failed",
            failureReason: `${reason}; gave up after ${String(made)} attempts`,
          }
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
      return {
        ...base,
        signature,
        signedAt,
        status: "failed",
        failureReason: `url_address_forbidden: ${result.detail}`,
      };
    }
    if (result.kind === "network_error")
      return retryOrFail(`no answer: ${result.detail}`, null, null);
    if (result.status >= 200 && result.status < 300) {
      return {
        ...base,
        signature,
        signedAt,
        responseStatus: result.status,
        responseBodySha256: result.bodySha256,
        status: "delivered",
      };
    }
    if (result.status >= 300 && result.status < 400) {
      return {
        ...base,
        signature,
        signedAt,
        responseStatus: result.status,
        responseBodySha256: result.bodySha256,
        status: "failed",
        failureReason: `the receiver answered ${String(result.status)}, a redirect, which is never followed`,
      };
    }
    if (isRetryableStatus(result.status))
      return retryOrFail(
        `the receiver answered ${String(result.status)}`,
        result.status,
        result.bodySha256,
      );
    return {
      ...base,
      signature,
      signedAt,
      responseStatus: result.status,
      responseBodySha256: result.bodySha256,
      status: "failed",
      failureReason: `the receiver answered ${String(result.status)}, which is not retried`,
    };
  }

  /**
   * One pass over a tenant's due deliveries, **in order per endpoint** (ADR-0574). The claim takes each
   * endpoint's run from its oldest owed delivery; within the pass, once a delivery goes back to waiting
   * (retried, or its claim lost to another drainer), the later deliveries to that endpoint claimed with
   * it are given back unsent, with no attempt counted. A delivered, failed or dropped one holds back
   * nothing.
   */
  async drainTenant(tenantId: string, limit = 50, leaseMs = 60_000): Promise<DrainReport> {
    const claims = await this.deps.store.claimDue(tenantId, limit, leaseMs);
    const report = {
      tenantId,
      claimed: claims.length,
      delivered: 0,
      retrying: 0,
      failed: 0,
      dropped: 0,
      held: 0,
    };
    const endpoints = new Map<string, WebhookEndpoint | null>();
    const waiting = new Set<string>();
    const giveBack = new Map<string, string[]>();
    for (const { delivery, claimToken } of claims) {
      if (waiting.has(delivery.endpointId)) {
        const ids = giveBack.get(claimToken) ?? [];
        ids.push(delivery.deliveryId);
        giveBack.set(claimToken, ids);
        report.held += 1;
        continue;
      }
      if (!endpoints.has(delivery.endpointId))
        endpoints.set(
          delivery.endpointId,
          await this.deps.store.endpoint(tenantId, delivery.endpointId),
        );
      const outcome = await this.attempt(delivery, endpoints.get(delivery.endpointId) ?? null);
      const recorded = await this.deps.store.recordOutcome(
        tenantId,
        delivery.deliveryId,
        claimToken,
        outcome,
      );
      if (!recorded || outcome.status === "retrying") waiting.add(delivery.endpointId);
      if (
        recorded &&
        (outcome.status === "delivered" ||
          outcome.status === "retrying" ||
          outcome.status === "failed" ||
          outcome.status === "dropped")
      ) {
        report[outcome.status] += 1;
      }
    }
    for (const [claimToken, ids] of giveBack)
      await this.deps.store.releaseClaims(tenantId, ids, claimToken);
    return report;
  }

  /**
   * Deletes a tenant's finished deliveries older than the retention, in batches, at most
   * {@link SWEEP_MAX_BATCHES_PER_TENANT} per pass so one tenant's backlog cannot hold the others.
   */
  async sweepTenant(
    tenantId: string,
    retentionDays: number,
    eventRetentionDays: EventRetentionDays = {},
  ): Promise<SweepReport> {
    const cutoffOf = (days: number): string =>
      new Date(this.now().getTime() - days * 86_400_000).toISOString();
    let deleted = 0;
    let batches = 0;
    // An event kept for less than the log's retention is swept first, on the same batch ceiling.
    for (const [event, days] of Object.entries(eventRetentionDays)) {
      if (!(days < retentionDays)) continue;
      const cutoff = cutoffOf(days);
      for (;;) {
        if (batches >= SWEEP_MAX_BATCHES_PER_TENANT) return { tenantId, deleted, more: true };
        batches += 1;
        const n = await this.deps.store.sweepFinished(tenantId, cutoff, SWEEP_BATCH, event);
        deleted += n;
        if (n < SWEEP_BATCH) break;
      }
    }
    const cutoff = cutoffOf(retentionDays);
    while (batches < SWEEP_MAX_BATCHES_PER_TENANT) {
      batches += 1;
      const n = await this.deps.store.sweepFinished(tenantId, cutoff, SWEEP_BATCH);
      deleted += n;
      if (n < SWEEP_BATCH) return { tenantId, deleted, more: false };
    }
    return { tenantId, deleted, more: true };
  }

  /**
   * `only` (ADR-0650) narrows the sweep to the tenants the due-work probe lists — one holding a finished
   * delivery past the shortest retention — so an idle tenant costs the hourly sweep nothing; `null` or
   * absent sweeps every tenant, which is what a probe that could not answer gets.
   */
  async sweepAll(
    retentionDays: number,
    onError: (tenantId: string, err: unknown) => void,
    eventRetentionDays: EventRetentionDays = {},
    only: ReadonlySet<string> | null = null,
  ): Promise<readonly SweepReport[]> {
    const reports: SweepReport[] = [];
    for (const tenantId of await this.deps.store.tenantIds()) {
      if (only !== null && !only.has(tenantId)) continue;
      try {
        const r = await this.sweepTenant(tenantId, retentionDays, eventRetentionDays);
        if (r.deleted > 0) reports.push(r);
      } catch (err) {
        onError(tenantId, err);
      }
    }
    return reports;
  }

  /**
   * `only` (ADR-0640) narrows the pass to the tenants the due-work probe lists — one with a delivery
   * whose time has come — so an idle tenant costs the drain nothing; `null` or absent visits every
   * tenant, which is what a probe that could not answer gets.
   */
  async drainAll(
    onError: (tenantId: string, err: unknown) => void,
    only: ReadonlySet<string> | null = null,
  ): Promise<readonly DrainReport[]> {
    const reports: DrainReport[] = [];
    for (const tenantId of await this.deps.store.tenantIds()) {
      if (only !== null && !only.has(tenantId)) continue;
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
