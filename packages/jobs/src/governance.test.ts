import { describe, expect, it } from "vitest";

import {
  COMPANY_LIMIT_KEY,
  RATE_LIMIT_PERIOD_MS,
  invokeRoleRefusal,
  jobClaimLimit,
  jobClaimLimits,
} from "./governance.js";
import { JobDeclarationSchema, RateLimitDeclarationSchema, type JobDeclaration } from "./types.js";

function job(overrides: Partial<JobDeclaration> & { id: string }): JobDeclaration {
  return JobDeclarationSchema.parse({
    name: overrides.name ?? overrides.id,
    trigger: overrides.trigger ?? { kind: "userInvoked", action: "reindex" },
    onFailure: overrides.onFailure ?? { strategy: "dead-letter" },
    ...overrides,
  });
}

describe("RATE_LIMIT_PERIOD_MS", () => {
  it("answers every period the schema admits, and nothing else", () => {
    const periods = RateLimitDeclarationSchema.shape.period.options;
    expect(Object.keys(RATE_LIMIT_PERIOD_MS).sort()).toEqual([...periods].sort());
    expect(RATE_LIMIT_PERIOD_MS.sec).toBe(1_000);
    expect(RATE_LIMIT_PERIOD_MS.min).toBe(60_000);
    expect(RATE_LIMIT_PERIOD_MS.hour).toBe(3_600_000);
    expect(RATE_LIMIT_PERIOD_MS.day).toBe(86_400_000);
  });
});

describe("jobClaimLimit", () => {
  it("is null for a declaration that bounds nothing", () => {
    expect(jobClaimLimit(job({ id: "free" }))).toBeNull();
  });

  it("reads the concurrency limit, defaulting the key to the company", () => {
    const limit = jobClaimLimit(job({ id: "c", concurrency: { limit: 3 } as never }));
    expect(limit).toEqual({ jobId: "c", concurrency: 3, rate: null, keyFinerThanCompany: false });
  });

  it("reads the rate limit as a window length", () => {
    const limit = jobClaimLimit(
      job({ id: "r", rateLimit: { limit: 2, period: "hour", key: COMPANY_LIMIT_KEY } }),
    );
    expect(limit).toEqual({
      jobId: "r",
      concurrency: null,
      rate: { limit: 2, windowMs: 3_600_000 },
      keyFinerThanCompany: false,
    });
  });

  it("says when a key finer than the company is held at the company", () => {
    expect(
      jobClaimLimit(job({ id: "k", concurrency: { limit: 1, key: "event.data.warehouse_id" } }))
        ?.keyFinerThanCompany,
    ).toBe(true);
    expect(
      jobClaimLimit(
        job({ id: "k2", rateLimit: { limit: 1, period: "min", key: "event.data.order_id" } }),
      )?.keyFinerThanCompany,
    ).toBe(true);
  });
});

describe("jobClaimLimits", () => {
  it("keeps declaration order and skips the unbounded", () => {
    const limits = jobClaimLimits([
      job({ id: "a", concurrency: { limit: 1, key: COMPANY_LIMIT_KEY } }),
      job({ id: "b" }),
      job({ id: "c", rateLimit: { limit: 5, period: "day", key: COMPANY_LIMIT_KEY } }),
    ]);
    expect(limits.map((l) => l.jobId)).toEqual(["a", "c"]);
  });
});

describe("invokeRoleRefusal", () => {
  const restricted = job({ id: "reindex", invokeRoles: ["catalog_admin"] });
  const alsoRestricted = job({ id: "export", invokeRoles: ["analyst", "ops_admin"] });
  const open = job({ id: "free" });

  it("admits a caller holding one of the declared roles", () => {
    expect(invokeRoleRefusal([restricted], ["viewer", "catalog_admin"])).toBeNull();
  });

  it("refuses a caller holding none, naming the job and the roles that would admit it", () => {
    expect(invokeRoleRefusal([restricted], ["viewer"])).toEqual({
      jobIds: ["reindex"],
      requiredRoles: ["catalog_admin"],
    });
  });

  it("adds no requirement for a declaration with no invokeRoles", () => {
    expect(invokeRoleRefusal([open], [])).toBeNull();
  });

  it("is all or nothing: one job the caller may not start refuses the invocation", () => {
    expect(invokeRoleRefusal([open, restricted, alsoRestricted], ["analyst"])).toEqual({
      jobIds: ["reindex"],
      requiredRoles: ["catalog_admin"],
    });
    expect(invokeRoleRefusal([restricted, alsoRestricted], [])).toEqual({
      jobIds: ["reindex", "export"],
      requiredRoles: ["analyst", "catalog_admin", "ops_admin"],
    });
  });

  it("cannot be declared empty, so 'nobody may invoke' is not expressible", () => {
    expect(() => job({ id: "none", invokeRoles: [] as unknown as [string] })).toThrow();
  });
});
