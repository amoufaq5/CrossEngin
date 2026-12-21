import type { PgConnection } from "@crossengin/kernel-pg";

import type { OutboundEvent, ProducedPlatformEvent } from "./integrations-model.js";
import type { IntegrationService } from "./integrations-service.js";
import type { MembershipRecord } from "./platform-users.js";

/**
 * The three platform events this deployment produces (ADR-0567), each from the transaction of the
 * membership write that caused it. A membership is a person's standing in one tenant, so its events
 * are that tenant's: granted as `invited` is `user.invited`, granted or moved to `active` is
 * `user.activated`, moved to `revoked` is `user.deactivated` — deactivated *in this workspace*, which
 * is the only thing a tenant's subscriber can be told about. A grant straight to `revoked` produces
 * nothing, since nothing changed that a subscriber acts on.
 *
 * The body names the person by id and role and never by email or name: those are a person's contact
 * details, and a channel or a third-party receiver is not where they belong.
 */
export function membershipEvent(
  membership: MembershipRecord,
  change: "granted" | "transitioned",
  occurredAt: string,
): OutboundEvent | null {
  let event: ProducedPlatformEvent | null;
  if (membership.status === "invited") event = "user.invited";
  else if (membership.status === "active") event = "user.activated";
  else event = change === "transitioned" ? "user.deactivated" : null;
  if (event === null) return null;
  const what = event === "user.invited" ? "was invited to this workspace" : event === "user.activated" ? "can now sign in to this workspace" : "can no longer sign in to this workspace";
  return {
    event,
    occurredAt,
    tenantId: membership.tenantId,
    sourceEntity: null,
    sourceId: membership.userId,
    summary: { title: `User (${membership.primaryRole})`, recordLabel: null, what, path: null },
    data: {
      userId: membership.userId,
      primaryRole: membership.primaryRole,
      secondaryRoles: membership.secondaryRoles,
      status: membership.status,
    },
  };
}

/** The hook `PostgresUserStore` calls inside the membership's transaction. */
export function membershipEventPublisher(
  service: IntegrationService,
  now: () => Date = () => new Date(),
): (tx: PgConnection, membership: MembershipRecord, change: "granted" | "transitioned") => Promise<void> {
  return async (tx, membership, change) => {
    const event = membershipEvent(membership, change, now().toISOString());
    if (event !== null) await service.publish(event, tx);
  };
}
