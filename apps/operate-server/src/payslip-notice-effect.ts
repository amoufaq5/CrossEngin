import type { PgConnection } from "@crossengin/kernel-pg";
import {
  drainList,
  manifestScopedEffect,
  PAYROLL_ENTITY,
  payrollWired,
  type EntityRecord,
  type WriteEffect,
} from "@crossengin/operate-runtime";

import { buildPayslipReadyDispatch } from "./automation-notices.js";
import type { DispatchInput } from "./notification-store.js";

/*
 * Tells each employee their payslip is ready when a payroll run is paid (ADR-0606). Recorded in the
 * run's own transaction, so a pay transition that rolls back tells nobody, and keyed per payslip, so
 * a retried transition tells nobody twice.
 *
 * Only an employee whose payroll profile names a `meta.users` id is told; everyone else reads their
 * payslip from whoever runs payroll. The notice is a link and a pay date — no figure — and the page
 * behind it checks again that the reader is the employee.
 */

export interface PayslipNoticeRecorder {
  recordWithin(tx: PgConnection, input: DispatchInput): Promise<boolean>;
  record(input: DispatchInput): Promise<boolean>;
}

export interface PayslipNoticeEffectDeps {
  readonly notices: PayslipNoticeRecorder;
  readonly currentTransaction: () => PgConnection | undefined;
  readonly clock?: () => Date;
  readonly onRecorded?: (tenantId: string, count: number) => void;
}

/** The most payslips one run's notices are read for; a run is bounded well below this by the calculation. */
const PAYSLIP_NOTICE_CEILING = 100_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function text(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

export function payslipNoticeEffect(deps: PayslipNoticeEffectDeps): WriteEffect {
  const clock = deps.clock ?? ((): Date => new Date());
  const effect: WriteEffect = async (input) => {
    if (
      input.entity !== PAYROLL_ENTITY.run ||
      input.operation !== "transition" ||
      input.id === null
    )
      return;
    if (input.before?.["status"] === "paid" || input.after["status"] !== "paid") return;
    const payDate = (text(input.after, "pay_date") ?? "").slice(0, 10);
    const payslips: EntityRecord[] = [];
    await drainList(
      input.store,
      input.tenantId,
      PAYROLL_ENTITY.payslip,
      { sort: [], filters: [{ field: "run_id", op: "eq", value: input.id }] },
      { ceiling: PAYSLIP_NOTICE_CEILING },
      (rows) => payslips.push(...rows),
    );
    const now = clock().toISOString();
    const tx = deps.currentTransaction();
    let recorded = 0;
    const profiles = new Map<string, EntityRecord | null>();
    for (const slip of payslips) {
      if (text(slip, "status") !== "paid") continue;
      const slipId = text(slip, "id");
      const profileId = text(slip, "profile_id");
      if (slipId === null || profileId === null) continue;
      if (!profiles.has(profileId)) {
        profiles.set(
          profileId,
          await input.store.get(input.tenantId, PAYROLL_ENTITY.profile, profileId),
        );
      }
      const userId = text(profiles.get(profileId), "user_id")?.toLowerCase() ?? null;
      if (userId === null || !UUID.test(userId)) continue;
      const dispatch = buildPayslipReadyDispatch(
        input.tenantId,
        { payslipId: slipId, payDate, userId },
        now,
      );
      const isNew =
        tx !== undefined
          ? await deps.notices.recordWithin(tx, dispatch)
          : await deps.notices.record(dispatch);
      if (isNew) recorded += 1;
    }
    if (recorded > 0) deps.onRecorded?.(input.tenantId, recorded);
  };
  return manifestScopedEffect((manifest) => (payrollWired(manifest) ? effect : null));
}
