import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  INCIDENT_CATEGORIES,
  INCIDENT_ROLES,
  INCIDENT_STATUSES,
  IncidentError,
  NOTE_KINDS,
  POSTMORTEM_STATUSES,
  POSTMORTEM_TRANSITIONS,
  SEVERITIES,
  incidentErrorFrom,
  incidentFailureSentence,
  postmortemDraftBody,
  transitionInputsNeeded,
} from "./incidents";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

/** The members of `export const NAME = [ ... ] as const` in a server source file, read as text. */
function declaredMembers(relativePath: string, name: string): readonly string[] {
  const source = readFileSync(`${REPO}${relativePath}`, "utf8");
  const match = new RegExp(`export const ${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as const`).exec(
    source,
  );
  if (match === null) throw new Error(`${name} not found in ${relativePath}`);
  return [...(match[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
}

describe("the vocabularies this console holds match the server's own", () => {
  // The console cannot import the contract packages (it depends on none), so each copy is compared
  // against the declaration it copies — read as text, the way the workspace rules read the catalog.
  it.each([
    ["packages/incident-response/src/incidents.ts", "INCIDENT_STATUSES", INCIDENT_STATUSES],
    ["packages/incident-response/src/incidents.ts", "INCIDENT_CATEGORIES", INCIDENT_CATEGORIES],
    ["packages/incident-response/src/severities.ts", "SEVERITIES", SEVERITIES],
    ["packages/incident-response/src/roles.ts", "INCIDENT_ROLES", INCIDENT_ROLES],
    ["packages/incident-response/src/postmortems.ts", "POSTMORTEM_STATUSES", POSTMORTEM_STATUSES],
    ["packages/incident-response-runtime/src/executor.ts", "NOTE_KINDS", NOTE_KINDS],
  ] as const)("%s %s", (path, name, local) => {
    const server = declaredMembers(path, name);
    expect(server.length).toBeGreaterThan(0);
    expect([...local]).toEqual(server);
  });
});

describe("the postmortem transitions the console offers", () => {
  it("are the contract's map, read as text", () => {
    const source = readFileSync(`${REPO}packages/incident-response/src/postmortems.ts`, "utf8");
    const body =
      /POSTMORTEM_TRANSITIONS[\s\S]*?Object\.freeze\(\{([\s\S]*?)\}\)/.exec(source)?.[1] ?? "";
    const server: Record<string, string[]> = {};
    for (const m of body.matchAll(/(\w+):\s*\[([^\]]*)\]/g)) {
      server[m[1] ?? ""] = [...(m[2] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1] ?? "");
    }
    expect(Object.keys(server).length).toBe(POSTMORTEM_STATUSES.length);
    expect(
      Object.fromEntries(Object.entries(POSTMORTEM_TRANSITIONS).map(([k, v]) => [k, [...v]])),
    ).toEqual(server);
  });
});

describe("incidentErrorFrom", () => {
  it("keeps a transition refusal's blockers as a list", () => {
    const err = incidentErrorFrom(
      422,
      JSON.stringify({
        error: "transition_blocked",
        detail: "'declared' -> 'triaged' is refused until each blocker is cleared",
        blockers: [
          "roleAssignments: status 'triaged' requires roles: scribe",
          "publiclyVisible: needs attestation",
        ],
      }),
    );
    expect(err.status).toBe(422);
    expect(err.code).toBe("transition_blocked");
    expect(err.blockers).toHaveLength(2);
  });

  it("renders a contract issue array into blockers rather than showing JSON", () => {
    const err = incidentErrorFrom(
      422,
      JSON.stringify({
        error: "contract_refused",
        detail: [{ path: "reviewers", message: "needs 2" }],
      }),
    );
    expect(err.blockers).toEqual(["reviewers: needs 2"]);
    expect(err.detail).toBe("contract_refused");
  });

  it("survives a body that is not JSON", () => {
    const err = incidentErrorFrom(502, "bad gateway");
    expect(err.code).toBeNull();
    expect(err.detail).toBe("bad gateway");
  });
});

describe("transitionInputsNeeded", () => {
  it("asks for a field only when the contract names it, and leaves the rest as blockers", () => {
    const needed = transitionInputsNeeded([
      "rootCause: closed incidents must declare rootCause",
      "postmortemId: severity 'sev1' requires a postmortemId before closing",
    ]);
    expect(needed.rootCause).toBe(true);
    expect(needed.cancelledReason).toBe(false);
    expect(needed.otherBlockers).toHaveLength(1);
  });
});

describe("incidentFailureSentence", () => {
  it("names the remedy for a stale revision and for an unrecordable change", () => {
    expect(incidentFailureSentence(new IncidentError(409, "revision_conflict", "x", []))).toContain(
      "Reload",
    );
    expect(incidentFailureSentence(new IncidentError(503, "audit_unavailable", "x", []))).toContain(
      "retryable",
    );
  });
});

describe("postmortemDraftBody", () => {
  const form = {
    title: " Outage ",
    summary: "s",
    rootCause: "r",
    detection: "d",
    response: "resp",
    impact: "i",
    timelineSummary: "t",
    whatWentWrong: "one\n\n two \n",
    lessonsLearned: "lesson",
    confidentialityClass: "internal_only",
    actionItemTitle: "",
    actionItemOwner: "",
    actionItemDue: "",
  };
  const now = new Date("2026-12-01T10:00:00.000Z");

  it("splits list fields one entry per line and drops blank lines", () => {
    const body = postmortemDraftBody(form, now);
    expect(body["whatWentWrong"]).toEqual(["one", "two"]);
    expect(body["title"]).toBe("Outage");
    expect(body["blamelessAttested"]).toBe(true);
  });

  it("omits action items when none is named, so the server's default applies", () => {
    expect("actionItems" in postmortemDraftBody(form, now)).toBe(false);
  });

  it("builds one action item in the contract's id shape when a title is given", () => {
    const body = postmortemDraftBody(
      {
        ...form,
        actionItemTitle: "Add a guard",
        actionItemOwner: "u-1",
        actionItemDue: "2026-12-20",
      },
      now,
    );
    expect(body["actionItems"]).toEqual([
      expect.objectContaining({
        id: "ai-2026-0001",
        owner: "u-1",
        dueAt: "2026-12-20T23:59:59.000Z",
        status: "open",
      }),
    ]);
  });
});
