import type { PgConnection } from "@crossengin/kernel-pg";
import type { WriteEffect } from "@crossengin/operate-runtime";
import {
  SUBSCRIPTION_TENANT_METADATA_KEYS,
  type SubscriptionUpsertRow,
} from "@crossengin/operate-runtime-pg";

import type { AmbientTransactions } from "./ambient-transaction.js";
import { integrationsEffect } from "./integrations-effect.js";
import {
  INTEGRATIONS_SECRET_VAR,
  PRODUCED_PLATFORM_EVENTS,
  resolveIntegrationsSecret,
  type UrlPolicy,
} from "./integrations-model.js";
import {
  evidenceSealedPublisher,
  integrityCompromisePublisher,
  manifestEventPublishers,
  membershipEventPublisher,
  stripeInvoiceEvent,
  subscriptionChangedEvent,
  tenantStatusEventPublisher,
  type CompromisedVerdictFacts,
  type SealedEvidenceFacts,
} from "./integrations-platform-events.js";
import {
  DEFAULT_DELIVERY_RETENTION_DAYS,
  IntegrationService,
  type DeliveryOriginTrace,
  type DrainReport,
  type EventRetentionDays,
  type SweepReport,
} from "./integrations-service.js";
import { PostgresIntegrationStore } from "./integrations-store.js";
import { nodeOutboundSender, type OutboundSender } from "./integrations-transport.js";
import type { PlatformAdminContext } from "./platform-admin.js";
import type { PostgresUserStoreOptions } from "./platform-users.js";
import type { PostgresTenantManifestStoreOptions } from "./tenant-manifests.js";

/**
 * `--integrations` (ADR-0567): the store, the service, the write effect that queues record events in
 * the entity write's own transaction, the membership hook that queues the three user events, and the
 * drain. Refuses to build without `WEBHOOK_SECRET`, because a stored signing secret or Slack URL
 * cannot be opened without it and a deployment that asked for integrations must not boot into one
 * that silently never delivers.
 */
export interface IntegrationsWiring {
  readonly store: PostgresIntegrationStore;
  readonly service: IntegrationService;
  readonly secret: Uint8Array;
  readonly policy: UrlPolicy;
  readonly effect: WriteEffect;
  readonly onMembershipWritten: NonNullable<PostgresUserStoreOptions["onMembershipWritten"]>;
  /** The console transition hook: `tenant.suspended` / `tenant.updated` (ADR-0574). */
  readonly onTenantStatusChanged: NonNullable<PlatformAdminContext["onStatusChanged"]>;
  /** The design store's hooks: `manifest.proposed` / `manifest.applied` (ADR-0574). */
  readonly manifestHooks: Required<
    Pick<PostgresTenantManifestStoreOptions, "onProposed" | "onActivated">
  >;
  /** In the Stripe webhook's subscription transaction: `billing.subscription_changed` (ADR-0574). */
  readonly onSubscriptionWritten: (
    tx: PgConnection,
    row: SubscriptionUpsertRow,
    eventId: string | null,
  ) => Promise<void>;
  /** A verified Stripe event that is not a subscription event: the three `billing.invoice_*` (ADR-0574). */
  readonly onStripeEvent: (event: Readonly<Record<string, unknown>>) => Promise<void>;
  /** In a verdict row's transaction: `audit.high_severity_event` (ADR-0641). */
  readonly onIntegrityCompromise: (
    tx: PgConnection,
    facts: CompromisedVerdictFacts,
  ) => Promise<void>;
  /** In an evidence pack's seal transaction: `compliance.attestation_recorded` (ADR-0641). */
  readonly onEvidenceSealed: (tx: PgConnection, evidence: SealedEvidenceFacts) => Promise<void>;
  readonly scheduler: IntegrationsDrainScheduler;
}

export class IntegrationsUnavailable extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "IntegrationsUnavailable";
  }
}

export function buildIntegrations(deps: {
  readonly conn: PgConnection | undefined;
  readonly schemaOpt: { readonly schema?: string };
  readonly ambient: AmbientTransactions | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly drainMs: number;
  /** Days a finished delivery stays in the log (ADR-0574); the default when omitted. */
  readonly retentionDays?: number;
  /** Events kept for fewer days than `retentionDays` (ADR-0637). */
  readonly eventRetentionDays?: EventRetentionDays;
  readonly allowLoopback: boolean;
  readonly consoleUrl: string | null;
  readonly send?: OutboundSender;
  /** Wraps the sender, e.g. to add a W3C `traceparent` (ADR-0603). */
  readonly wrapSend?: (send: OutboundSender) => OutboundSender;
  /**
   * The trace a delivery was queued under, stored on its row and continued when the drain sends it
   * (ADR-0632). Absent, deliveries carry no origin and are sent in whatever trace the drain is in.
   */
  readonly originTrace?: DeliveryOriginTrace;
  readonly log?: (line: string) => void;
}): IntegrationsWiring {
  if (deps.conn === undefined || deps.ambient === undefined) {
    throw new IntegrationsUnavailable("--integrations needs a Postgres store");
  }
  const secret = resolveIntegrationsSecret(deps.env);
  if (!secret.ok) throw new IntegrationsUnavailable(`--integrations: ${secret.detail}`);
  const log = deps.log ?? ((line: string): void => console.error(line));
  const policy: UrlPolicy = { allowLoopback: deps.allowLoopback };
  const store = new PostgresIntegrationStore(deps.conn, {
    ...deps.schemaOpt,
    onUnreadable: (row) =>
      log(
        `[integrations] a stored row ${row.identity ?? "(unidentified)"} could not be read: ${row.detail}`,
      ),
  });
  const service = new IntegrationService({
    store,
    secret: secret.secret,
    send: (deps.wrapSend ?? ((x: OutboundSender) => x))(deps.send ?? nodeOutboundSender(policy)),
    policy,
    consoleUrl: deps.consoleUrl,
    ...(deps.originTrace !== undefined ? { originTrace: deps.originTrace } : {}),
  });
  const ambient = deps.ambient;
  return {
    store,
    service,
    secret: secret.secret,
    policy,
    effect: integrationsEffect(service, () => ambient.current()),
    onMembershipWritten: membershipEventPublisher(service),
    onTenantStatusChanged: tenantStatusEventPublisher(service),
    manifestHooks: manifestEventPublishers(service),
    onSubscriptionWritten: async (tx, row, eventId) => {
      await service.publish(subscriptionChangedEvent(row, eventId, new Date().toISOString()), tx);
    },
    onStripeEvent: async (event) => {
      const outbound = stripeInvoiceEvent(event, SUBSCRIPTION_TENANT_METADATA_KEYS, new Date());
      if (outbound !== null) await service.publish(outbound, undefined);
    },
    onIntegrityCompromise: integrityCompromisePublisher(service),
    onEvidenceSealed: evidenceSealedPublisher(service),
    scheduler: new IntegrationsDrainScheduler(
      service,
      deps.drainMs,
      log,
      deps.retentionDays ?? DEFAULT_DELIVERY_RETENTION_DAYS,
      deps.eventRetentionDays ?? {},
    ),
  };
}

/** How often finished deliveries older than the retention are swept (ADR-0574). */
export const DELIVERY_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The drain, on a timer, and the retention sweep on another. One pass of each at a time; each row is
 * held by a claim token, so replicas send each delivery once, and a sweep only deletes finished rows,
 * so two replicas sweeping at once delete nothing twice.
 */
export class IntegrationsDrainScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private sweeping = false;

  constructor(
    private readonly service: IntegrationService,
    private readonly intervalMs: number,
    private readonly log: (line: string) => void,
    readonly retentionDays: number = DEFAULT_DELIVERY_RETENTION_DAYS,
    readonly eventRetentionDays: EventRetentionDays = {},
    /**
     * The tenants with a delivery due (ADR-0640), from the due-work probe; `null` when it could not
     * answer. Absent, every tenant is visited on every pass, as before. Settable after construction
     * because the probe's availability is known only once the server has asked the catalog.
     */
    public dueTenants: (() => Promise<ReadonlySet<string> | null>) | null = null,
    /**
     * The tenants holding a finished delivery older than `cutoff` (ADR-0650), from the due-work probe;
     * `null` when it could not answer. Absent, every tenant is swept, as before. Settable after
     * construction for `dueTenants`' reason.
     */
    public dueSweepTenants: ((cutoff: string) => Promise<ReadonlySet<string> | null>) | null = null,
    private readonly nowMs: () => number = Date.now,
  ) {}

  /**
   * The instant the sweep's probe compares against (ADR-0650): now minus the **shortest** retention any
   * event is kept for — the widest set of rows any of the sweep's deletes reaches — plus a minute, so the
   * probe's clock running slightly ahead of the service's can only widen the list.
   */
  sweepProbeCutoff(): string {
    let days = this.retentionDays;
    for (const d of Object.values(this.eventRetentionDays)) if (d < days) days = d;
    return new Date(this.nowMs() - days * 86_400_000 + 60_000).toISOString();
  }

  async sweepOnce(): Promise<readonly SweepReport[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    try {
      let only: ReadonlySet<string> | null = null;
      if (this.dueSweepTenants !== null) {
        try {
          only = await this.dueSweepTenants(this.sweepProbeCutoff());
        } catch (err) {
          this.log(
            `[integrations] due-work probe failed; this sweep visits every tenant: ${err instanceof Error ? err.message : String(err)}`,
          );
          only = null;
        }
      }
      const reports = await this.service.sweepAll(
        this.retentionDays,
        (tenantId, err) =>
          this.log(
            `[integrations] delivery-log sweep failed for tenant ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        this.eventRetentionDays,
        only,
      );
      for (const r of reports) {
        console.info(
          `[integrations] tenant ${r.tenantId}: ${String(r.deleted)} finished deliveries older than ${String(this.retentionDays)} days deleted${r.more ? "; more remain for the next sweep" : ""}`,
        );
      }
      return reports;
    } catch (err) {
      this.log(
        `[integrations] delivery-log sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    } finally {
      this.sweeping = false;
    }
  }

  async runOnce(): Promise<readonly DrainReport[]> {
    if (this.running) return [];
    this.running = true;
    try {
      let only: ReadonlySet<string> | null = null;
      if (this.dueTenants !== null) {
        try {
          only = await this.dueTenants();
        } catch (err) {
          this.log(
            `[integrations] due-work probe failed; this pass visits every tenant: ${err instanceof Error ? err.message : String(err)}`,
          );
          only = null;
        }
      }
      const reports = await this.service.drainAll(
        (tenantId, err) =>
          this.log(
            `[integrations] drain failed for tenant ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        only,
      );
      for (const r of reports) {
        console.info(
          `[integrations] tenant ${r.tenantId}: ${String(r.claimed - r.held)} sent — delivered ${String(r.delivered)}, retrying ${String(r.retrying)}, failed ${String(r.failed)}, dropped ${String(r.dropped)}` +
            (r.held > 0
              ? `; ${String(r.held)} held back behind an earlier delivery to the same endpoint`
              : ""),
        );
      }
      return reports;
    } catch (err) {
      this.log(
        `[integrations] drain pass failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref();
    this.sweepTimer = setInterval(() => void this.sweepOnce(), DELIVERY_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.timer = null;
    this.sweepTimer = null;
  }
}

/** The surfaces whose acts produce platform events. */
export interface PlatformEventSurfaces {
  readonly tenantConsole: boolean;
  readonly designs: boolean;
  readonly stripeWebhook: boolean;
  /** The integrity proof, recording its verdicts (ADR-0641). */
  readonly integrityProof: boolean;
  /** The access-review campaigns, which seal evidence packs (ADR-0641). */
  readonly accessReviews: boolean;
}

/**
 * Which surface performs the act each produced event reports — a total map, so a new produced event
 * is a compile error until it names its surface, rather than one subscribable whether or not anything
 * here can fire it. `null` is the membership family, produced wherever a Postgres store is.
 */
const PLATFORM_EVENT_SURFACE: Readonly<
  Record<(typeof PRODUCED_PLATFORM_EVENTS)[number], keyof PlatformEventSurfaces | null>
> = {
  "user.invited": null,
  "user.activated": null,
  "user.deactivated": null,
  "tenant.updated": "tenantConsole",
  "tenant.suspended": "tenantConsole",
  "manifest.proposed": "designs",
  "manifest.applied": "designs",
  "billing.subscription_changed": "stripeWebhook",
  "billing.invoice_issued": "stripeWebhook",
  "billing.invoice_paid": "stripeWebhook",
  "billing.invoice_failed": "stripeWebhook",
  "audit.high_severity_event": "integrityProof",
  "compliance.attestation_recorded": "accessReviews",
};

/**
 * Which platform events this deployment's wiring can produce (ADR-0574): the membership events always
 * (a Postgres store has the user store), and each other family only when the surface that performs
 * its act is mounted — so a tenant cannot subscribe to an event that cannot fire here.
 */
export function producedPlatformEventsFor(mounted: PlatformEventSurfaces): ReadonlySet<string> {
  return new Set(
    PRODUCED_PLATFORM_EVENTS.filter((e) => {
      const surface = PLATFORM_EVENT_SURFACE[e];
      return surface === null || mounted[surface];
    }),
  );
}

/** The boot line: what is connected, and what is not. */
export function formatIntegrations(
  drainMs: number,
  roles: readonly string[],
  allowLoopback: boolean,
  consoleUrl: string | null,
  retentionDays: number = DEFAULT_DELIVERY_RETENTION_DAYS,
  eventRetentionDays: EventRetentionDays = {},
): string {
  const shorter = Object.entries(eventRetentionDays).filter(([, d]) => d < retentionDays);
  return (
    `[integrations] outbound webhooks, Slack and Microsoft Teams on: record events and the platform events of the mounted surfaces (user, tenant status, designs, Stripe billing, audit integrity, access-review evidence) are queued in the act's own transaction, drained every ${String(drainMs)} ms, in order per endpoint;` +
    ` finished deliveries kept ${String(retentionDays)} days` +
    (shorter.length === 0
      ? ";"
      : ` (${shorter.map(([e, d]) => `${e} ${String(d)} days`).join(", ")});`) +
    ` routes /v1/admin/integrations for ${roles.join(", ")}; secrets sealed by ${INTEGRATIONS_SECRET_VAR}.` +
    (consoleUrl === null
      ? " No --console-url, so Slack and Teams messages carry no link back to the record."
      : ` Links point at ${consoleUrl}.`) +
    (allowLoopback
      ? " --integrations-allow-loopback is ON: http and loopback receivers are admitted — development only."
      : "")
  );
}
