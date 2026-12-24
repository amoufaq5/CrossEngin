import { describe, expect, it } from "vitest";

import {
  EXPIRY_BUCKETS,
  expiryBucket,
  expiryDashboard,
  lotsByRecall,
  monthsToExpiry,
  onHandByLot,
  summariseRecallImpacts,
  unitsHeld,
} from "./pharma";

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
    expect(rows.find((r) => r.bucket === "0-3")).toEqual({
      bucket: "0-3",
      lots: 1,
      quarantine: 1,
      released: 0,
      units: null,
    });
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

describe("stored batch balances (ADR-0542)", () => {
  it("sums a batch's units across warehouses and adds them to its expiry bucket", () => {
    const onHand = onHandByLot([
      { pharma_lot_id: "L1", quantity_on_hand: "5.000" },
      { pharma_lot_id: "L1", quantity_on_hand: "2.5" },
      { pharma_lot_id: "L2", quantity_on_hand: "10" },
      { pharma_lot_id: "L3", quantity_on_hand: "not a number" },
    ]);
    expect(onHand.get("L1")).toBe(75000n);
    expect(onHand.has("L3")).toBe(false);
    const { rows } = expiryDashboard(
      [
        { id: "L1", qa_status: "released", expires_on: "2027-01-10" },
        { id: "L2", qa_status: "recalled", expires_on: "2027-01-10" },
      ],
      "2026-12-17",
      onHand,
    );
    expect(rows.find((r) => r.bucket === "0-3")?.units).toBe("7.5");
    expect(rows.find((r) => r.bucket === "24+")?.units).toBe("0");
  });

  it("leaves the units column out when no balance was read", () => {
    const { rows } = expiryDashboard([], "2026-12-17");
    expect(rows.every((r) => r.units === null)).toBe(true);
  });

  it("names the units of a recall's batches still held, each batch once", () => {
    const onHand = onHandByLot([{ pharma_lot_id: "L1", quantity_on_hand: "4" }]);
    const byRecall = lotsByRecall([
      { recall_id: "R1", pharma_lot_id: "L1" },
      { recall_id: "R1", pharma_lot_id: "L1" },
      { recall_id: "R1", pharma_lot_id: "L9" },
    ]);
    expect(unitsHeld(byRecall.get("R1") ?? [], onHand)).toBe("4");
  });
});
