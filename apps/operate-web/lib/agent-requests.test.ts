import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { describeRequest, displayValue } from "./agent-requests";

const SERVER = fileURLToPath(
  new URL("../../operate-server/src/agent-proposals.ts", import.meta.url),
);

describe("the agent requests client", () => {
  it("holds the server's status and action vocabularies", () => {
    const source = readFileSync(SERVER, "utf8");
    const statuses = /export const AGENT_PROPOSAL_STATUSES = \[([^\]]*)\]/.exec(source);
    const actions = /export const AGENT_PROPOSAL_ACTIONS = \[([^\]]*)\]/.exec(source);
    const words = (m: RegExpExecArray | null): string[] =>
      [...(m?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((x) => x[1] ?? "");
    expect(words(statuses)).toEqual([
      "pending",
      "approved",
      "failed",
      "rejected",
      "withdrawn",
      "expired",
    ]);
    expect(words(actions)).toEqual(["create", "update", "delete", "transition"]);
  });

  it("names what the agent asked for", () => {
    expect(describeRequest({ action: "create", transition: null, params: {} }, "Bill")).toBe(
      "create a Bill",
    );
    expect(
      describeRequest({ action: "update", transition: null, params: { id: "b1" } }, "Bill"),
    ).toBe("change Bill b1");
    expect(
      describeRequest(
        { action: "transition", transition: "approve", params: { id: "b1" } },
        "Bill",
      ),
    ).toBe("approve Bill b1");
    expect(
      describeRequest({ action: "delete", transition: null, params: { id: "b1" } }, "Bill"),
    ).toBe("delete Bill b1");
  });

  it("shows a value on one line", () => {
    expect(displayValue(null)).toBe("—");
    expect(displayValue("x")).toBe("x");
    expect(displayValue(12.5)).toBe("12.5");
    expect(displayValue({ a: 1 })).toBe('{"a":1}');
  });
});
