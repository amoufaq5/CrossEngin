import { describe, expect, it } from "vitest";

import { EXPIRY_BUCKETS, expiryBucket, expiryDashboard, monthsToExpiry, summariseRecallImpacts } from "./pharma";

describe("monthsToExpiry", () => {
  // The same cases `pharma-distribution.test.ts` pins on the server's copy.
  it.each([
    ["2026-06-15", "2026-03-15", 3],
    ["2026-06-14", "2026-03-15", 2],
    ["2027-03-15", "2026-03-15", 12],
    ["2026-02-28", "2026-03-15", -1],
  ])("%s from %s is %i", (exp, on, m) => {
    expect(monthsToExpiry(exp, on)).toBe(m);
  });
});

describe("expiryDashboard", () => {
  const today = "2026-03-15";
  it("counts lots on the shelf by bucket, every bucket present", () => {
    const { rows, unreadable } = expiryDashboard(
      [
        { qa_status: "released", expires_on: "2026-03-01" },
        { qa_status: "quarantine", expires_on: "2026-05-01" },
        { qa_status: "released", expires_on: "2026-08-01" },
        { qa_status: "released", expires_on: "2029-01-01" },
        { qa_status: "recalled", expires_on: "2026-05-01" },
        { qa_status: "released" },
      ],
      today,
    );
    expect(rows.map((r) => r.bucket)).toEqual([...EXPIRY_BUCKETS]);
    expect(rows.find((r) => r.bucket === "expired")?.lots).toBe(1);
    expect(rows.find((r) => r.bucket === "0-3")).toEqual({ bucket: "0-3", lots: 1, quarantine: 1, released: 0 });
    expect(rows.find((r) => r.bucket === "3-6")?.released).toBe(1);
    expect(rows.find((r) => r.bucket === "24+")?.lots).toBe(1);
    expect(rows.find((r) => r.bucket === "12-24")?.lots).toBe(0);
    expect(unreadable).toBe(1);
  });

  it("treats a lot expiring today as not yet expired", () => {
    expect(expiryBucket(today, today)).toBe("0-3");
  });
});

describe("summariseRecallImpacts", () => {
  it("counts distinct customers, open rows, and sums quantities exactly", () => {
    expect(
      summariseRecallImpacts([
        { account_id: "a", status: "open", quantity: "10.5" },
        { account_id: "a", status: "returned", quantity: "0.25" },
        { account_id: "b", status: "open", quantity: 4 },
      ]),
    ).toEqual({ customers: 2, open: 2, quantity: "14.75" });
  });
});
