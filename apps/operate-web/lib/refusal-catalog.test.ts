import { describe, expect, it } from "vitest";

import { REFUSAL_CATALOG, type RefusalFields } from "./refusal-catalog";
import { explainRefusal, explainRequestBody, refusalFacts } from "./refusal-explain";
import { ApiError } from "./request-failure";

const render = (t: string | ((f: RefusalFields) => string), f: RefusalFields): string => (typeof t === "string" ? t : t(f));

// The catalog's totality against what the server emits is the workspace rule
// `packages/testing/src/strategy/refusal-codes.ts`; this file checks what each entry says.
describe("every catalog entry", () => {
  const entries = Object.entries(REFUSAL_CATALOG);
  const shapes: readonly RefusalFields[] = [
    {},
    { field: "tax_id", referencedBy: "Invoice", allowedFrom: ["draft"], reference: { target: "LedgerAccount" } },
    { field: 7, allowedFrom: "draft", reference: null },
  ];

  it("is non-trivial", () => {
    expect(entries.length).toBeGreaterThan(350);
  });

  it.each(entries)("%s renders a sentence and a remedy for any body shape", (_code, entry) => {
    for (const fields of shapes) {
      const what = render(entry.what, fields);
      const fix = render(entry.fix, fields);
      expect(what.trim().length).toBeGreaterThan(10);
      expect(fix.trim().length).toBeGreaterThan(5);
      expect(what).toMatch(/[.?]$/);
      expect(fix).toMatch(/[.?]$/);
      // Plain language: no bare snake_case token outside a quoted field name, and no
      // "undefined"/"null" leaking from a missing field.
      for (const text of [what, fix]) {
        expect(text.replace(/“[^”]*”/g, "")).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
        expect(text).not.toMatch(/\b(undefined|null|NaN)\b/);
      }
    }
  });
});

describe("explainRefusal", () => {
  it("is null for an error that names nothing the catalog knows, which is what offers the model", () => {
    expect(explainRefusal(new ApiError(500, JSON.stringify({ error: "a_code_nobody_declared" })))).toBeNull();
    expect(explainRefusal(new ApiError(502, "<html>bad gateway</html>"))).toBeNull();
    expect(explainRefusal(new TypeError("fetch failed"))).toBeNull();
  });

  it("does not treat an inherited property name as a code", () => {
    expect(explainRefusal(new ApiError(400, JSON.stringify({ error: "constructor" })))).toBeNull();
    expect(explainRefusal(new ApiError(400, JSON.stringify({ error: "toString" })))).toBeNull();
  });

  it("reads a class without fields by its code alone", () => {
    const err = Object.assign(new Error("x"), { status: 422, code: "period_locked" });
    const explained = explainRefusal(err);
    expect(explained?.code).toBe("period_locked");
    expect(explained?.status).toBe(422);
    expect(refusalFacts(err)?.fields).toEqual({});
  });
});

describe("explainRequestBody", () => {
  it("asks nothing about a catalogued refusal or about a request that got no answer", () => {
    expect(explainRequestBody(new ApiError(422, JSON.stringify({ error: "period_locked", detail: "x" })))).toBeNull();
    expect(explainRequestBody(new TypeError("fetch failed"))).toBeNull();
  });

  it("sends the code, the status, a well-formed operation and the message for an uncatalogued refusal", () => {
    const err = new ApiError(502, JSON.stringify({ error: "a_code_nobody_declared", detail: "the upstream said no" }));
    expect(explainRequestBody(err, "POST /v1/invoices/rec_1/send")).toEqual({
      code: "a_code_nobody_declared",
      status: 502,
      operation: "POST /v1/invoices/rec_1/send",
      detail: "the upstream said no",
    });
    // A malformed operation is dropped rather than sent, and a proxy's page has no code.
    const page = explainRequestBody(new ApiError(504, "<html>gateway timeout</html>"), "post nowhere");
    expect(page).toEqual({ code: null, status: 504, detail: "<html>gateway timeout</html>" });
  });
});
