import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  AGENT_STATUS_TRANSITIONS,
  AGENT_STATUSES,
  AGENT_TASK_BOUNDS,
  grantKey,
  summariseAutonomy,
} from "./agents";

const SERVER = fileURLToPath(
  new URL("../../operate-server/src/agent-identity.ts", import.meta.url),
);

describe("the agents console's mirrors", () => {
  const source = readFileSync(SERVER, "utf8");

  it("holds the server's status vocabulary", () => {
    const m = /export const AGENT_STATUSES = \[([^\]]*)\]/.exec(source);
    expect(m).not.toBeNull();
    const server = [...(m?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((x) => x[1]);
    expect([...AGENT_STATUSES]).toEqual(server);
  });

  it("holds the server's status transitions", () => {
    for (const status of AGENT_STATUSES) {
      const m = new RegExp(`\\n  ${status}: \\[([^\\]]*)\\],`).exec(source);
      expect(m, status).not.toBeNull();
      const server = [...(m?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((x) => x[1]);
      expect([...AGENT_STATUS_TRANSITIONS[status]], status).toEqual(server);
    }
  });

  it("holds the server's task bounds", () => {
    const m = /export const AGENT_TASK_BOUNDS = (\{[\s\S]*?\n\}) as const;/.exec(source);
    expect(m).not.toBeNull();
    const literal = (m?.[1] ?? "")
      .replace(/_/g, "")
      .replace(/(\w+):/g, '"$1":')
      .replace(/,(\s*[}\]])/g, "$1");
    expect(JSON.parse(literal)).toEqual(AGENT_TASK_BOUNDS);
  });
});

describe("helpers", () => {
  it("spells a grant the way the server checks it", () => {
    expect(grantKey("Bill", "create")).toBe("Bill.create");
  });

  it("counts each level", () => {
    expect(
      summariseAutonomy([
        { operationId: "a", entity: "A", action: "list", level: "automatic" },
        { operationId: "b", entity: "A", action: "create", level: "approval" },
        { operationId: "c", entity: "A", action: "delete", level: "approval" },
      ]),
    ).toEqual({ automatic: 1, approval: 2, person_only: 0 });
  });
});
