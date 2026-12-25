import { describe, expect, it } from "vitest";

import { payrollSignInsFromStore, type PayrollSignInSource } from "./payroll-sign-ins.js";
import type { MembershipRecord, UserRecord } from "./platform-users.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const USER = "00000000-0000-4000-8000-0000000000e3";
const AT = "2026-12-25T09:00:00.000Z";

function user(status: UserRecord["status"]): UserRecord {
  return {
    id: USER,
    email: "e1@example.test",
    displayName: null,
    phoneE164: null,
    status,
    createdAt: AT,
    updatedAt: AT,
    lastLoginAt: null,
  };
}

function membership(tenantId: string, status: MembershipRecord["status"]): MembershipRecord {
  return {
    id: "00000000-0000-4000-8000-0000000000f1",
    userId: USER,
    tenantId,
    primaryRole: "erp_viewer",
    secondaryRoles: [],
    status,
    abacAttributes: {},
    createdAt: AT,
    updatedAt: AT,
  };
}

function source(u: UserRecord | null, m: MembershipRecord | null): PayrollSignInSource {
  return {
    getById: async () => u,
    membershipFor: async (tenantId) => (m !== null && m.tenantId === tenantId ? m : null),
  };
}

describe("payrollSignInsFromStore (ADR-0617)", () => {
  it("answers the email and an active membership in this tenant", async () => {
    const dir = payrollSignInsFromStore(source(user("active"), membership(TENANT, "active")));
    expect(await dir(TENANT, USER)).toEqual({ email: "e1@example.test", membership: "active" });
  });

  it("answers no membership for a member of another tenant only", async () => {
    const dir = payrollSignInsFromStore(source(user("active"), membership(OTHER, "active")));
    expect(await dir(TENANT, USER)).toEqual({ email: "e1@example.test", membership: "none" });
  });

  it("answers inactive for a revoked membership or a suspended sign-in", async () => {
    expect(
      await payrollSignInsFromStore(source(user("active"), membership(TENANT, "revoked")))(
        TENANT,
        USER,
      ),
    ).toMatchObject({ membership: "inactive" });
    expect(
      await payrollSignInsFromStore(source(user("suspended"), membership(TENANT, "active")))(
        TENANT,
        USER,
      ),
    ).toMatchObject({ membership: "inactive" });
  });

  it("answers null for no such sign-in, and lets a failed read throw", async () => {
    expect(await payrollSignInsFromStore(source(null, null))(TENANT, USER)).toBeNull();
    const down: PayrollSignInSource = {
      getById: () => Promise.reject(new Error("down")),
      membershipFor: async () => null,
    };
    await expect(payrollSignInsFromStore(down)(TENANT, USER)).rejects.toThrow("down");
  });
});
