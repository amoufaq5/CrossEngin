import type { PgConnection } from "@crossengin/kernel-pg";
import type { WriteEffect } from "@crossengin/operate-runtime";

import type { AmbientTransactions } from "./ambient-transaction.js";
import { integrationsEffect } from "./integrations-effect.js";
import { INTEGRATIONS_SECRET_VAR, resolveIntegrationsSecret, type UrlPolicy } from "./integrations-model.js";
import { membershipEventPublisher } from "./integrations-platform-events.js";
import { IntegrationService, type DrainReport } from "./integrations-service.js";
import { PostgresIntegrationStore } from "./integrations-store.js";
import { nodeOutboundSender, type OutboundSender } from "./integrations-transport.js";
import type { PostgresUserStoreOptions } from "./platform-users.js";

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
  readonly allowLoopback: boolean;
  readonly consoleUrl: string | null;
  readonly send?: OutboundSender;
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
    onUnreadable: (row) => log(`[integrations] a stored row ${row.identity ?? "(unidentified)"} could not be read: ${row.detail}`),
  });
  const service = new IntegrationService({ store, secret: secret.secret, send: deps.send ?? nodeOutboundSender(policy), policy, consoleUrl: deps.consoleUrl });
  const ambient = deps.ambient;
  return {
    store,
    service,
    secret: secret.secret,
    policy,
    effect: integrationsEffect(service, () => ambient.current()),
    onMembershipWritten: membershipEventPublisher(service),
    scheduler: new IntegrationsDrainScheduler(service, deps.drainMs, log),
  };
}

/** The drain, on a timer. One pass at a time; each row is held by a claim token, so replicas send each delivery once. */
export class IntegrationsDrainScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly service: IntegrationService,
    private readonly intervalMs: number,
    private readonly log: (line: string) => void,
  ) {}

  async runOnce(): Promise<readonly DrainReport[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const reports = await this.service.drainAll((tenantId, err) =>
        this.log(`[integrations] drain failed for tenant ${tenantId}: ${err instanceof Error ? err.message : String(err)}`),
      );
      for (const r of reports) {
        console.info(
          `[integrations] tenant ${r.tenantId}: ${String(r.claimed)} sent — delivered ${String(r.delivered)}, retrying ${String(r.retrying)}, failed ${String(r.failed)}, dropped ${String(r.dropped)}`,
        );
      }
      return reports;
    } catch (err) {
      this.log(`[integrations] drain pass failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}

/** The boot line: what is connected, and what is not. */
export function formatIntegrations(drainMs: number, roles: readonly string[], allowLoopback: boolean, consoleUrl: string | null): string {
  return (
    `[integrations] outbound webhooks, Slack and Microsoft Teams on: record events and user.invited/activated/deactivated are queued in the write's own transaction, drained every ${String(drainMs)} ms;` +
    ` routes /v1/admin/integrations for ${roles.join(", ")}; secrets sealed by ${INTEGRATIONS_SECRET_VAR}.` +
    (consoleUrl === null ? " No --console-url, so Slack and Teams messages carry no link back to the record." : ` Links point at ${consoleUrl}.`) +
    (allowLoopback ? " --integrations-allow-loopback is ON: http and loopback receivers are admitted — development only." : "")
  );
}
