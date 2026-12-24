import { describe, expect, it } from "vitest";

import {
  accessSentence,
  aiSentence,
  bandLabel,
  formatDate,
  industryPackLineSentence,
  overBandSentence,
  trialStartSentence,
  userCountLabel,
  type ModuleBillingLine,
} from "./module-billing";

const core: ModuleBillingLine = {
  module: "erp_core",
  name: "ERP Core",
  band: "u10",
  interval: "month",
  maxUsers: 10,
  countedHere: true,
  users: 11,
  overBand: true,
  currentPeriodEnd: "2027-01-01T00:00:00.000Z",
};

const ai = {
  byok: false,
  allowanceUsd: 10,
  usedUsd: 12.5,
  overageBilledUsd: 3,
  ceilingUsd: 210,
  billsOverage: true,
  markup: 0.2,
};

describe("module billing sentences", () => {
  it("names a band by its cap", () => {
    expect(bandLabel("u25", 25)).toBe("Up to 25 users");
    expect(bandLabel("quoted", null)).toBe("Quoted plan");
    expect(bandLabel(null, null)).toBe("No band");
  });

  it("counts only the modules this ERP counts", () => {
    expect(userCountLabel(core)).toBe("11 of 10 users");
    expect(userCountLabel({ ...core, module: "crm_pharma", countedHere: false, users: null })).toBe(
      "Users counted by that product",
    );
  });

  it("says a trial over its cap moves at conversion, and a paid line moves now", () => {
    expect(overBandSentence(core, "trialing")).toContain("when the trial converts");
    expect(overBandSentence(core, "active")).toContain("moves up at once");
    expect(overBandSentence({ ...core, band: "u200", maxUsers: 200 }, "active")).toContain(
      "quoted plan",
    );
    expect(overBandSentence({ ...core, overBand: false }, "active")).toBeNull();
  });

  it("says the read-only grace and its end, and nothing when access is full", () => {
    expect(accessSentence({ access: "full", status: "active", graceEndsAt: null })).toBeNull();
    expect(
      accessSentence({
        access: "read_only",
        status: "past_due",
        graceEndsAt: "2027-01-15T00:00:00.000Z",
      }),
    ).toContain("read-only until 2027-01-15");
    expect(accessSentence({ access: "blocked", status: "canceled", graceEndsAt: null })).toContain(
      "read-only period has ended",
    );
  });

  it("describes AI use against the allowance, the trial cap and the BYOK case", () => {
    expect(aiSentence(ai, "active")).toBe(
      "$12.50 of the $10.00 monthly allowance used. Use past the allowance is billed at cost plus 20%, up to $210.00 in total this month. $3.00 has been billed so far.",
    );
    expect(aiSentence(ai, "trialing")).toContain("stops at the allowance");
    expect(aiSentence({ ...ai, byok: true }, "active")).toContain("own AI provider key");
  });

  it("reports a trial that has not started, and nothing once it has", () => {
    expect(trialStartSentence(null)).toBeNull();
    expect(
      trialStartSentence({ status: "started", attempts: 1, lastError: null, nextAttemptAt: null }),
    ).toBeNull();
    expect(
      trialStartSentence({
        status: "pending",
        attempts: 2,
        lastError: "unreachable",
        nextAttemptAt: "2026-12-16T10:00:00.000Z",
      }),
    ).toContain("(2 attempts)");
  });

  it("formats an unreadable date as a dash", () => {
    expect(formatDate("not a date")).toBe("—");
    expect(formatDate(null)).toBe("—");
  });
});

describe("industryPackLineSentence (ADR-0527)", () => {
  const pack: ModuleBillingLine = {
    ...core,
    module: "erp_industry_pack",
    name: "Industry pack add-on",
  };

  it("names the pack the line switches on, and says it moves band with ERP Core", () => {
    const s = industryPackLineSentence({ ...pack, pack: "erp-retail" });
    expect(s).toContain("erp-retail");
    expect(s).toContain("moves band with ERP Core");
  });

  it("says a line naming no pack switches nothing on", () => {
    expect(industryPackLineSentence({ ...pack, pack: null })).toContain("names no industry pack");
  });

  it("says nothing about the pack for an older server, and nothing for another module", () => {
    expect(industryPackLineSentence(pack)).not.toContain("names no");
    expect(industryPackLineSentence({ ...core, pack: null })).toBeNull();
  });
});
