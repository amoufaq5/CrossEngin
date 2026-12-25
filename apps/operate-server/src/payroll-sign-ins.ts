import type { PayrollSignIn, PayrollSignInDirectory } from "@crossengin/operate-runtime";

import type { MembershipRecord, UserRecord } from "./platform-users.js";

/** The two reads of {@link PostgresUserStore} a payroll profile's sign-in check needs. */
export interface PayrollSignInSource {
  getById(id: string): Promise<UserRecord | null>;
  membershipFor(tenantId: string, userId: string): Promise<MembershipRecord | null>;
}

/**
 * The directory a payroll profile's `user_id` is checked against (ADR-0617): the sign-in's own email,
 * and whether it is an **active member of this tenant**. A sign-in whose own status is not `active`
 * (suspended, deleted) answers `inactive` whatever its membership says, since it cannot sign in to
 * read a payslip either. A failed read **throws**, which the guard answers with a 503 — never "no
 * such person" — and nothing is cached, so a membership revoked a moment ago is refused at once.
 */
export function payrollSignInsFromStore(source: PayrollSignInSource): PayrollSignInDirectory {
  return async (tenantId, userId): Promise<PayrollSignIn | null> => {
    const user = await source.getById(userId);
    if (user === null) return null;
    const membership = await source.membershipFor(tenantId, userId);
    const standing: PayrollSignIn["membership"] =
      membership === null
        ? "none"
        : membership.status === "active" && user.status === "active"
          ? "active"
          : "inactive";
    return { email: user.email, membership: standing };
  };
}
