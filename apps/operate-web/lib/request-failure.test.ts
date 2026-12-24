import { describe, expect, it } from "vitest";

import {
  ApiError,
  REQUEST_FAILURE_KINDS,
  UPSTREAM_UNREACHABLE,
  classifyRequestFailure,
  detailNamesNoRoute,
  requestFailureSentence,
  type RequestFailureKind,
} from "./request-failure";

/** The structural shape every `lib/` error class carries: a message, a status and maybe a code. */
function statusError(status: number, message: string, code: string | null = null): Error {
  return Object.assign(new Error(message), { status, code });
}

/** What `await res.json()` throws on a 2xx whose body is not JSON — the class, not a lookalike. */
function malformedBody(): unknown {
  try {
    JSON.parse("<!DOCTYPE html><html>");
  } catch (e) {
    return e;
  }
  throw new Error("JSON.parse accepted HTML");
}

describe("classifyRequestFailure", () => {
  const cases: ReadonlyArray<readonly [string, unknown, RequestFailureKind]> = [
    ["a failed fetch (TypeError)", new TypeError("fetch failed"), "unreachable"],
    ["a thrown string", "boom", "unreachable"],
    ["status 0, setup's non-HTTP wrapper", statusError(0, "network"), "unreachable"],
    [
      "the proxy's own 502",
      new ApiError(
        502,
        JSON.stringify({ error: UPSTREAM_UNREACHABLE, detail: "the API could not be reached" }),
      ),
      "unreachable",
    ],
    ["a malformed 2xx body (SyntaxError)", malformedBody(), "malformed_response"],
    [
      "a role refusal",
      new ApiError(403, JSON.stringify({ error: "forbidden", detail: "insufficient role" })),
      "role_refused",
    ],
    [
      "an unmounted route",
      new ApiError(404, JSON.stringify({ error: "not_found", detail: "no route for GET /v1/x" })),
      "not_served",
    ],
    [
      "the tenant-status gate's 403",
      new ApiError(
        403,
        JSON.stringify({ error: "tenant_unavailable", detail: "Workspace unavailable" }),
      ),
      "refused",
    ],
    [
      "another 502 (the billing portal)",
      statusError(502, "provider down", "billing_portal_unavailable"),
      "refused",
    ],
    [
      "a handler 404 about a row",
      new ApiError(404, JSON.stringify({ error: "not_found", detail: "no such invoice" })),
      "refused",
    ],
    [
      "a 422",
      new ApiError(422, JSON.stringify({ error: "validation_failed", detail: "bad" })),
      "refused",
    ],
  ];

  it.each(cases)("reads %s as its kind", (_name, err, kind) => {
    expect(classifyRequestFailure(err).kind).toBe(kind);
  });

  it("reaches every declared kind, so no kind is a judgement with no producer", () => {
    const reached = new Set(cases.map(([, err]) => classifyRequestFailure(err).kind));
    expect([...reached].sort()).toEqual([...REQUEST_FAILURE_KINDS].sort());
  });

  it("keeps a TypeError unreachable, the one class a failed fetch throws", () => {
    expect(classifyRequestFailure(new TypeError("Failed to fetch")).kind).toBe("unreachable");
  });

  it("does not read a SyntaxError that carries a status as malformed", () => {
    // A status is a server answer with its own meaning; only the status-less parse failure is the
    // 2xx-with-a-bad-body case.
    const err = Object.assign(new SyntaxError("x"), { status: 403, code: "forbidden" });
    expect(classifyRequestFailure(err).kind).toBe("role_refused");
  });

  it("matches the gateway's no-route prose by prefix only", () => {
    expect(detailNamesNoRoute("no route for POST /v1/a")).toBe(true);
    expect(detailNamesNoRoute("there is no route for this")).toBe(false);
  });
});

describe("requestFailureSentence", () => {
  it("gives the outage hint only to an unreachable API", () => {
    expect(requestFailureSentence(new TypeError("fetch failed"))).toContain(
      "Is operate-server running?",
    );
    for (const err of [
      malformedBody(),
      new ApiError(403, JSON.stringify({ error: "forbidden", detail: "insufficient role" })),
      new ApiError(
        403,
        JSON.stringify({ error: "tenant_unavailable", detail: "Workspace unavailable" }),
      ),
    ]) {
      expect(requestFailureSentence(err)).not.toContain("operate-server running");
    }
  });

  it("says a malformed answer is an answer, and names the parse error", () => {
    const sentence = requestFailureSentence(malformedBody());
    expect(sentence).toMatch(/^the API answered, but with a body this page could not read \(/);
    expect(sentence).toContain("Reload the page");
  });

  it("explains a catalogued refusal in plain words and keeps an uncatalogued one's own detail", () => {
    // ADR-0495: a code the catalog knows is told with its remedy, the code and the server's
    // sentence trailing for a developer; one it does not know falls back to the detail as before.
    expect(
      requestFailureSentence(
        new ApiError(403, JSON.stringify({ error: "forbidden", detail: "finance role required." })),
      ),
    ).toBe(
      "Your role does not allow this action. Ask a workspace administrator for a role that allows it. (forbidden: finance role required.)",
    );
    expect(
      requestFailureSentence(
        new ApiError(
          403,
          JSON.stringify({ error: "tenant_unavailable", detail: "Workspace unavailable" }),
        ),
      ),
    ).toBe("Workspace unavailable.");
  });

  it("says an unmounted route is not served, rather than repeating the matcher's prose", () => {
    expect(
      requestFailureSentence(
        new ApiError(404, JSON.stringify({ error: "not_found", detail: "no route for GET /v1/x" })),
      ),
    ).toBe("this deployment does not serve it.");
  });

  it("ends every sentence in its own punctuation", () => {
    for (const err of [
      new TypeError("fetch failed"),
      malformedBody(),
      statusError(409, "conflict!!"),
    ]) {
      expect(requestFailureSentence(err)).toMatch(/[.?]$/);
    }
  });
});

describe("requestFailureSentence with the refusal catalog", () => {
  it("names the settings remedy from the structured reference, not the prose", () => {
    const body = {
      error: "server_reference_unresolved",
      detail:
        "this write creates a 'JournalLine' whose 'ledger_account_id' must name an existing 'LedgerAccount'",
      reference: { entity: "JournalLine", field: "ledger_account_id", target: "LedgerAccount" },
    };
    const sentence = requestFailureSentence(new ApiError(409, JSON.stringify(body)));
    expect(sentence).toContain("Settings → Finance & tax");
    expect(sentence).toContain("(server_reference_unresolved: ");
    // The same code with another target names no settings page: the remedy follows the field.
    const other = requestFailureSentence(
      new ApiError(
        409,
        JSON.stringify({
          ...body,
          reference: { entity: "OrderLine", field: "product_id", target: "Product" },
        }),
      ),
    );
    expect(other).not.toContain("Finance & tax");
    expect(other).toContain("Product");
  });

  it("finds a gateway problem's code in extensions.error, and a code-less problem by its type", () => {
    const residency = new ApiError(
      403,
      JSON.stringify({
        type: "https://crossengin.io/errors/ai-provider-residency-forbidden",
        title: "AI provider not permitted by residency",
        detail: "x",
        extensions: { error: "ai_provider_residency_forbidden" },
      }),
    );
    expect(residency.code).toBe("ai_provider_residency_forbidden");
    expect(requestFailureSentence(residency)).toContain("data-residency rules");
    const quota = new ApiError(
      429,
      JSON.stringify({
        type: "https://crossengin.io/errors/too-many-requests",
        title: "Too many requests",
        detail: "rate",
      }),
    );
    expect(quota.code).toBeNull();
    expect(quota.problemType).toBe("https://crossengin.io/errors/too-many-requests");
    expect(requestFailureSentence(quota)).toMatch(/^Too many requests were sent/);
  });

  it("keeps the outage hint for an unreachable API even though the code is catalogued", () => {
    const err = new ApiError(
      502,
      JSON.stringify({ error: UPSTREAM_UNREACHABLE, detail: "the API could not be reached" }),
    );
    expect(requestFailureSentence(err)).toMatch(/Is operate-server running\?$/);
  });
});

describe("ApiError", () => {
  it("keeps the `<status>: <body>` message and parses the problem once", () => {
    const err = new ApiError(
      409,
      JSON.stringify({ error: "id_conflict", detail: "already exists" }),
    );
    expect(err.message).toBe(
      `409: ${JSON.stringify({ error: "id_conflict", detail: "already exists" })}`,
    );
    expect(err.code).toBe("id_conflict");
    expect(err.detail).toBe("already exists");
  });

  it("falls back to title, message, code and finally the raw text", () => {
    expect(new ApiError(400, JSON.stringify({ title: "Bad thing" })).detail).toBe("Bad thing");
    expect(new ApiError(400, JSON.stringify({ message: "msg" })).detail).toBe("msg");
    expect(new ApiError(400, JSON.stringify({ error: "only_code" })).detail).toBe("only_code");
    expect(new ApiError(500, "plain text").detail).toBe("plain text");
    expect(new ApiError(500, "  ").detail).toBe("Request failed (500)");
  });
});
