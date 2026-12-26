import type { PgConnection } from "@crossengin/kernel-pg";
import { listTenantsWithDueWork } from "@crossengin/workflow-runtime-pg";

import type { TenantSource } from "./scheduler.js";

/**
 * The notification drain's tenant list, narrowed to the tenants with notification work due (ADR-0632).
 *
 * The drain visited every active tenant on every pass: four short transactions per tenant (digest
 * assembly, the dispatch claim, the due retries, the unsettled `sending` dispatches) every
 * `--notification-drain-ms`, which at 2,000 tenants and the shipped 15 seconds is about 32,000 commits a
 * minute for a deployment with nothing to send. `meta.ce_tenants_with_due_work('notification', now)`
 * answers which tenants hold a queued or claimed dispatch, a due retry, a settled-but-unreconciled
 * `sending` dispatch, or a digest whose window has closed — a superset of what the four reads take, pinned
 * against the stores' SQL by `notification-due-work.test.ts` — and the drain visits only those.
 *
 * **Narrowing, never widening.** The answer is intersected with the drain's own tenant source (the
 * active tenants), so the probe can only remove tenants from the list, in the source's order. A tenant
 * the source would skip (suspended, archived) stays skipped.
 *
 * **A probe that fails is a slow pass, never a skipped one.** On any error the pass visits every tenant
 * the source lists, as before, and `onProbeFailed` says so.
 */
export interface DueNotificationTenantSourceOptions {
  readonly conn: PgConnection;
  /** The drain's own list (`PostgresTenantSource`): which tenants it may visit at all. */
  readonly base: TenantSource;
  /** Required: a deployment paying the slow path on every pass must be able to hear why. */
  readonly onProbeFailed: (error: unknown) => void;
  readonly now?: () => Date;
}

export function dueNotificationTenantSource(
  options: DueNotificationTenantSourceOptions,
): TenantSource {
  const now = options.now ?? ((): Date => new Date());
  return {
    async activeTenantIds(): Promise<readonly string[]> {
      const at = now().toISOString();
      const [active, due] = await Promise.all([
        options.base.activeTenantIds(),
        listTenantsWithDueWork(options.conn, "notification", at).then(
          (ids) => ({ ok: true as const, ids }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
      ]);
      if (!due.ok) {
        options.onProbeFailed(due.error);
        return active;
      }
      const wanted = new Set(due.ids);
      return active.filter((id) => wanted.has(id));
    },
  };
}
