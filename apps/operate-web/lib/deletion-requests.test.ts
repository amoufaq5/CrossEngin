import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ARTICLE_12_MAX_DEADLINE_MS,
  DEADLINE_STANDINGS,
  VERIFICATION_METHODS,
  defaultExtensionDay,
  deletionRequestsReachable,
  extensionCeilingDay,
  extensionInstant,
  reconcileRequest,
  rowActions,
  submitRequest,
  viewerSubmitted,
} from "./deletion-requests";
import { AR } from "./i18n/messages/ar";
import { EN } from "./i18n/messages/en";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CONTRACT = "packages/tenant-lifecycle/src/gdpr-deletion.ts";

function declaredMembers(relativePath: string, name: string): readonly string[] {
  const source = readFileSync(`${REPO}${relativePath}`, "utf8");
  const match = new RegExp(`export const ${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as const`).exec(
    source,
  );
  if (match === null) throw new Error(`${name} not found in ${relativePath}`);
  const body = (match[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
}

describe("the vocabularies this page holds match the contract's own", () => {
  it.each([
    ["VERIFICATION_METHODS", VERIFICATION_METHODS],
    ["DEADLINE_STANDINGS", DEADLINE_STANDINGS],
  ] as const)("%s", (name, local) => {
    const server = declaredMembers(CONTRACT, name);
    expect(server.length).toBeGreaterThan(0);
    expect([...local]).toEqual(server);
  });

  it("states Article 12(3)'s ceiling exactly as the contract does", () => {
    const source = readFileSync(`${REPO}${CONTRACT}`, "utf8");
    expect(source).toContain("export const ARTICLE_12_MAX_DEADLINE_MS = 30 * 86_400_000 * 3.1;");
    expect(ARTICLE_12_MAX_DEADLINE_MS).toBe(30 * 86_400_000 * 3.1);
  });
});

describe("the moves a row offers", () => {
  it("verifies only a submitted request", () => {
    expect(rowActions({ status: "submitted" }).verify).toBe(true);
    for (const s of ["verified", "in_progress", "deferred", "completed", "rejected"]) {
      expect(rowActions({ status: s }).verify, s).toBe(false);
    }
  });

  it("never offers rejecting a request the runner may be executing", () => {
    expect(rowActions({ status: "in_progress" }).reject).toBe(false);
    expect(rowActions({ status: "verified" }).reject).toBe(true);
    expect(rowActions({ status: "completed" }).reject).toBe(false);
  });

  it("extends an unanswered request once, and nothing answered", () => {
    expect(rowActions({ status: "verified", deadlineExtendedAt: null }).extend).toBe(true);
    expect(
      rowActions({ status: "verified", deadlineExtendedAt: "2026-12-01T00:00:00.000Z" }).extend,
    ).toBe(false);
    expect(rowActions({ status: "completed" }).extend).toBe(false);
    expect(rowActions({ status: "rejected" }).extend).toBe(false);
  });
});

describe("who submitted it", () => {
  it("compares the viewer's id with the submitter, case-insensitively, and knows nothing without one", () => {
    const handle = { submittedBy: "0193F3A2-7C1E-7D4B-8A2F-1C2D3E4F5A6B" };
    expect(viewerSubmitted(handle, "0193f3a2-7c1e-7d4b-8a2f-1c2d3e4f5a6b")).toBe(true);
    expect(viewerSubmitted(handle, "00000000-0000-4000-8000-000000000001")).toBe(false);
    expect(viewerSubmitted(handle, null)).toBe(false);
  });
});

describe("the extension dates", () => {
  const submittedAt = "2026-12-01T09:00:00.000Z";

  it("offers no day past the contract's ceiling from submission, as a whole UTC day that fits", () => {
    const ceiling = extensionCeilingDay(submittedAt);
    expect(ceiling).toBe("2027-03-03");
    const sent = extensionInstant(ceiling ?? "");
    expect(sent).not.toBeNull();
    expect(Date.parse(sent ?? "") - Date.parse(submittedAt)).toBeLessThanOrEqual(
      ARTICLE_12_MAX_DEADLINE_MS,
    );
  });

  it("starts two months after the deadline, or at the ceiling when that is sooner", () => {
    expect(defaultExtensionDay({ submittedAt, deadlineAt: "2026-12-31T09:00:00.000Z" })).toBe(
      "2027-03-01",
    );
    expect(defaultExtensionDay({ submittedAt, deadlineAt: "2027-02-20T09:00:00.000Z" })).toBe(
      "2027-03-03",
    );
  });

  it("refuses what it cannot read", () => {
    expect(extensionCeilingDay("not a date")).toBeNull();
    expect(defaultExtensionDay({ submittedAt, deadlineAt: "soon" })).toBeNull();
    expect(extensionInstant("2027-3-1")).toBeNull();
    expect(extensionInstant("2027-03-01")).toBe("2027-03-01T23:59:59.000Z");
  });
});

describe("the requests", () => {
  afterEach(() => vi.unstubAllGlobals());

  function respond(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  it("submits with the idempotency key the route requires", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        seen.push(init);
        return respond(201, { requestId: "dreq_abcdefgh" });
      }),
    );
    await submitRequest({ tenantId: "t", subjectIdentifier: "alice@example.com" }, "dreq-submit-1");
    expect((seen[0]?.headers as Record<string, string>)["idempotency-key"]).toBe("dreq-submit-1");
  });

  it("reads a reconcile 409 as an answer that wrote nothing, not as a failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        respond(409, {
          requestId: "dreq_abcdefgh",
          reconciliation: { verdict: "never_committed", applied: false },
        }),
      ),
    );
    const result = await reconcileRequest("dreq_abcdefgh", false);
    expect(result.reconciliation.applied).toBe(false);
  });

  it("shows the sidebar link when the read route answers the handler's not_found, and not for the matcher's", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => respond(404, { error: "not_found" })),
    );
    expect(await deletionRequestsReachable()).toBe(true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/pending")
          ? respond(404, {
              type: "about:blank",
              status: 404,
              detail: "no route for GET /v1/platform/deletion-requests/pending",
            })
          : respond(404, {
              type: "about:blank",
              status: 404,
              detail: "no route for GET /v1/platform/deletion-requests/x",
            }),
      ),
    );
    expect(await deletionRequestsReachable()).toBe(false);
  });

  it("asks the pending list when a handle cannot be read, so a reconcile-only operator still gets the link", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/pending")
          ? respond(200, { data: [] })
          : respond(403, { error: "forbidden" }),
      ),
    );
    expect(await deletionRequestsReachable()).toBe(true);
  });
});

describe("every code the page shows has a label in both languages", () => {
  // The page shows a request's status, its deadline standing, the verification method and a
  // reconciliation verdict through `codeLabel`, which falls back to the raw code made readable — so an
  // unlabelled value would read as English on the Arabic page. The four vocabularies are read from the
  // server's own sources so a new member is caught here.
  const fromSource = (path: string, constant: string): string[] => {
    const text = readFileSync(`${REPO}${path}`, "utf8");
    const start = text.indexOf(`export const ${constant} = [`);
    expect(start).toBeGreaterThanOrEqual(0);
    const body = text.slice(start, text.indexOf("] as const", start));
    return [...body.matchAll(/^\s*"([a-z_]+)",/gm)].map((m) => m[1] as string);
  };
  const codes = [
    ...fromSource("packages/tenant-lifecycle/src/gdpr-deletion.ts", "DELETION_REQUEST_STATUSES"),
    ...fromSource(
      "packages/tenant-lifecycle-pg/src/deletion-reconciliation.ts",
      "RECONCILIATION_VERDICTS",
    ),
    ...DEADLINE_STANDINGS,
    ...VERIFICATION_METHODS,
  ];

  it("reads a real population", () => {
    expect(codes.length).toBeGreaterThanOrEqual(25);
  });

  it.each(codes)("code.%s", (code) => {
    expect(EN).toHaveProperty([`code.${code}`]);
    expect(AR).toHaveProperty([`code.${code}`]);
  });
});
