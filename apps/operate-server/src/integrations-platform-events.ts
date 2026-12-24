import type { PgConnection } from "@crossengin/kernel-pg";
import type { SubscriptionUpsertRow } from "@crossengin/operate-runtime-pg";

import type { OutboundEvent, ProducedPlatformEvent } from "./integrations-model.js";
import type { IntegrationService } from "./integrations-service.js";
import type { TenantTransition } from "./platform-admin.js";
import type { MembershipRecord } from "./platform-users.js";
import type { TenantManifestRecord } from "./tenant-manifests.js";

/**
 * The platform events this deployment produces (ADR-0567, ADR-0574), each built here from the act
 * that caused it and queued in that act's own transaction. Every body names things by id, status and
 * the company's own labels — never a person's email or name, never a free-text reason an operator
 * typed, never a link a holder could use (a Stripe hosted-invoice URL is a bearer link). Every summary
 * is written in English and Arabic, because the receiving channel is shown in the tenant's language.
 */

/* ---------------------------------------------------------------- user.* (memberships) */

/**
 * A membership is a person's standing in one tenant, so its events are that tenant's: granted as
 * `invited` is `user.invited`, granted or moved to `active` is `user.activated`, moved to `revoked` is
 * `user.deactivated` — deactivated *in this workspace*, which is the only thing a tenant's subscriber
 * can be told about. A grant straight to `revoked` produces nothing, since nothing changed that a
 * subscriber acts on.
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
  const what =
    event === "user.invited"
      ? { en: "was invited to this workspace", ar: "— تمت الدعوة إلى مساحة العمل هذه" }
      : event === "user.activated"
        ? {
            en: "can now sign in to this workspace",
            ar: "— يمكنه الآن تسجيل الدخول إلى مساحة العمل هذه",
          }
        : {
            en: "can no longer sign in to this workspace",
            ar: "— لم يعد بإمكانه تسجيل الدخول إلى مساحة العمل هذه",
          };
  return {
    event,
    occurredAt,
    tenantId: membership.tenantId,
    sourceEntity: null,
    sourceId: membership.userId,
    summary: {
      title: `User (${membership.primaryRole})`,
      recordLabel: null,
      what: what.en,
      path: null,
      ar: { title: `مستخدم (${membership.primaryRole})`, what: what.ar },
    },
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
): (
  tx: PgConnection,
  membership: MembershipRecord,
  change: "granted" | "transitioned",
) => Promise<void> {
  return async (tx, membership, change) => {
    const event = membershipEvent(membership, change, now().toISOString());
    if (event !== null) await service.publish(event, tx);
  };
}

/* ---------------------------------------------------------------- tenant.* (console status changes) */

const TENANT_STATUS_WHAT: Readonly<Record<string, { readonly en: string; readonly ar: string }>> = {
  suspended: { en: "was suspended", ar: "— تم التعليق" },
  archived: { en: "was archived", ar: "— تمت الأرشفة" },
  active: { en: "was reactivated", ar: "— أُعيد التفعيل" },
};

/**
 * A console transition of the company's own row (ADR-0574). The subscriber is the company itself, so
 * it is told what happened to its workspace — the new status and the one it left — and nothing the
 * platform operator wrote: the console's `reason` is the operator's own note, often about the
 * customer, and is kept in the lifecycle trail rather than sent to the customer's channel. A move to
 * `suspended` is `tenant.suspended`; archiving and reactivating are `tenant.updated`.
 */
export function tenantStatusEvent(transition: TenantTransition, occurredAt: string): OutboundEvent {
  const tenant = transition.tenant;
  const event: ProducedPlatformEvent =
    tenant.status === "suspended" ? "tenant.suspended" : "tenant.updated";
  const what = TENANT_STATUS_WHAT[tenant.status] ?? {
    en: `is now ${tenant.status}`,
    ar: `— الحالة الآن: ${tenant.status}`,
  };
  return {
    event,
    occurredAt,
    tenantId: tenant.id,
    sourceEntity: null,
    sourceId: tenant.id,
    summary: {
      title: "Workspace",
      recordLabel: tenant.name,
      what: what.en,
      path: null,
      ar: { title: "مساحة العمل", what: what.ar },
    },
    data: {
      tenantId: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      status: tenant.status,
      previousStatus: transition.previousStatus,
    },
  };
}

/** The hook the console's transition handler runs inside the transition's transaction. */
export function tenantStatusEventPublisher(
  service: IntegrationService,
  now: () => Date = () => new Date(),
): (tx: PgConnection, transition: TenantTransition) => Promise<void> {
  return async (tx, transition) => {
    await service.publish(tenantStatusEvent(transition, now().toISOString()), tx);
  };
}

/* ---------------------------------------------------------------- manifest.* (designs) */

/**
 * A design stored (`manifest.proposed`) or made live (`manifest.applied`). The body carries the
 * design's id, name, hash, source, review standing and the design it revises — not the manifest
 * itself, which can be large and is read through the API by whoever needs it.
 */
export function manifestEvent(
  record: TenantManifestRecord,
  event: "manifest.proposed" | "manifest.applied",
  occurredAt: string,
): OutboundEvent {
  const what =
    event === "manifest.proposed"
      ? { en: "was proposed", ar: "— تم الاقتراح" }
      : { en: "is now live", ar: "— أصبح مفعّلاً" };
  return {
    event,
    occurredAt,
    tenantId: record.tenantId,
    sourceEntity: null,
    sourceId: record.id,
    summary: {
      title: "Design",
      recordLabel: record.name,
      what: what.en,
      path: "/setup",
      ar: { title: "تصميم", what: what.ar },
    },
    data: {
      manifestId: record.id,
      name: record.name,
      manifestHash: record.manifestHash,
      status: record.status,
      source: record.source,
      reviewStatus: record.reviewStatus,
      revisesId: record.revisesId,
      designedBy: record.designedBy,
      activatedAt: record.activatedAt,
    },
  };
}

export function manifestEventPublishers(
  service: IntegrationService,
  now: () => Date = () => new Date(),
): {
  readonly onProposed: (tx: PgConnection, record: TenantManifestRecord) => Promise<void>;
  readonly onActivated: (tx: PgConnection, record: TenantManifestRecord) => Promise<void>;
} {
  return {
    onProposed: async (tx, record) => {
      await service.publish(manifestEvent(record, "manifest.proposed", now().toISOString()), tx);
    },
    onActivated: async (tx, record) => {
      await service.publish(manifestEvent(record, "manifest.applied", now().toISOString()), tx);
    },
  };
}

/* ---------------------------------------------------------------- billing.* (Stripe) */

const BILLING_PATH = "/admin/billing";

/**
 * The stored Stripe subscription changed (`billing.subscription_changed`), queued in the transaction
 * that wrote the row and only when it was written. Stripe retries an event it got no 2xx for, so the
 * Stripe event id is the idempotency key: a retried event names the delivery the first one queued.
 */
export function subscriptionChangedEvent(
  row: SubscriptionUpsertRow,
  stripeEventId: string | null,
  occurredAt: string,
): OutboundEvent {
  return {
    event: "billing.subscription_changed",
    occurredAt,
    tenantId: row.tenantId,
    sourceEntity: null,
    sourceId: row.stripeSubscriptionId,
    summary: {
      title: "Subscription",
      recordLabel: null,
      what: `changed: now ${row.status}`,
      path: BILLING_PATH,
      ar: { title: "الاشتراك", what: `— تغيّر، والحالة الآن: ${row.status}` },
    },
    data: {
      subscriptionId: row.stripeSubscriptionId,
      status: row.status,
      planId: row.planId,
      currentPeriodEnd: row.currentPeriodEnd,
      trialEnd: row.trialEnd,
      lines: (row.lines ?? []).map((l) => ({
        kind: l.kind,
        module: l.module,
        band: l.band,
        interval: l.interval,
        quantity: l.quantity,
        pack: l.pack ?? null,
      })),
    },
    ...(stripeEventId !== null ? { idempotencyKey: `stripe:${stripeEventId}` } : {}),
  };
}

/** The three Stripe invoice events and the platform event each becomes. */
export const STRIPE_INVOICE_EVENTS: Readonly<
  Record<string, "billing.invoice_issued" | "billing.invoice_paid" | "billing.invoice_failed">
> = Object.freeze({
  "invoice.finalized": "billing.invoice_issued",
  "invoice.paid": "billing.invoice_paid",
  "invoice.payment_failed": "billing.invoice_failed",
});

const INVOICE_WHAT: Readonly<
  Record<
    "billing.invoice_issued" | "billing.invoice_paid" | "billing.invoice_failed",
    { readonly en: string; readonly ar: string }
  >
> = {
  "billing.invoice_issued": { en: "was issued", ar: "— صدرت" },
  "billing.invoice_paid": { en: "was paid", ar: "— تم الدفع" },
  "billing.invoice_failed": { en: "could not be paid", ar: "— تعذّر الدفع" },
};

function rec(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}
function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * The company a Stripe invoice is for, by the subscription metadata keys a subscription event is read
 * by (`tenant_id`, `erp_tenant_id`, `crm_tenant_id`), looked up where Stripe puts a subscription's
 * metadata on its invoice — `parent.subscription_details.metadata` (the 2025 API),
 * `subscription_details.metadata` (earlier), then the invoice's own `metadata`. `null` when none names
 * a company, or two keys name different ones: an invoice is then not reported to anybody, rather than
 * to a guessed company.
 */
export function invoiceTenantId(
  invoice: Readonly<Record<string, unknown>>,
  metadataKeys: readonly string[],
): string | null {
  const sources = [
    rec(rec(rec(invoice["parent"])?.["subscription_details"])?.["metadata"]),
    rec(rec(invoice["subscription_details"])?.["metadata"]),
    rec(invoice["metadata"]),
  ];
  for (const meta of sources) {
    if (meta === null) continue;
    const named = new Set(
      metadataKeys
        .map((k) => str(meta[k]))
        .filter((v): v is string => v !== null)
        .map((v) => v.toLowerCase()),
    );
    if (named.size === 1) {
      const id = [...named][0] ?? null;
      return id !== null &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
        ? id
        : null;
    }
    if (named.size > 1) return null;
  }
  return null;
}

/**
 * A verified Stripe `invoice.*` event as the platform event it is, or `null` for any other event and
 * for an invoice no company is named on. The body carries the invoice's Stripe id, number, status,
 * currency and amounts in Stripe's minor units — the company's own bill — and **not** the hosted
 * invoice URL or PDF link, which open the invoice for anyone who holds them.
 */
export function stripeInvoiceEvent(
  stripeEvent: Readonly<Record<string, unknown>>,
  metadataKeys: readonly string[],
  now: Date,
): OutboundEvent | null {
  const type = str(stripeEvent["type"]);
  const event = type === null ? undefined : STRIPE_INVOICE_EVENTS[type];
  if (event === undefined) return null;
  const invoice = rec(rec(stripeEvent["data"])?.["object"]);
  if (invoice === null) return null;
  const tenantId = invoiceTenantId(invoice, metadataKeys);
  if (tenantId === null) return null;
  const created = num(stripeEvent["created"]);
  const number = str(invoice["number"]);
  const what = INVOICE_WHAT[event];
  const subscriptionId =
    str(rec(rec(invoice["parent"])?.["subscription_details"])?.["subscription"]) ??
    str(invoice["subscription"]);
  const stripeEventId = str(stripeEvent["id"]);
  return {
    event,
    occurredAt: (created !== null && created > 0 ? new Date(created * 1000) : now).toISOString(),
    tenantId,
    sourceEntity: null,
    sourceId: str(invoice["id"]),
    summary: {
      title: "CrossEngin invoice",
      recordLabel: number,
      what: what.en,
      path: BILLING_PATH,
      ar: { title: "فاتورة CrossEngin", what: what.ar },
    },
    data: {
      invoiceId: str(invoice["id"]),
      number,
      status: str(invoice["status"]),
      currency: str(invoice["currency"]),
      amountDue: num(invoice["amount_due"]),
      amountPaid: num(invoice["amount_paid"]),
      amountRemaining: num(invoice["amount_remaining"]),
      attemptCount: num(invoice["attempt_count"]),
      subscriptionId,
    },
    ...(stripeEventId !== null ? { idempotencyKey: `stripe:${stripeEventId}` } : {}),
  };
}
