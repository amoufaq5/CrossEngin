import { PROBLEM_TYPES, ProblemDetailsResponseSchema } from "@crossengin/api-gateway";
import { describe, expect, it } from "vitest";

import {
  AI_PROVIDER_RESIDENCY_REFUSALS,
  AI_PROVIDER_RESIDENCY_UNRESOLVED_DETAIL,
  aiProviderResidencyRefusal,
  authenticationRequired,
  forbidden,
  gatewayTimeout,
  idempotencyMismatch,
  internalServerError,
  methodNotAllowed,
  notFound,
  RESIDENCY_REFUSALS,
  RESIDENCY_UNRESOLVED_DETAIL,
  residencyRefusal,
  serviceUnavailable,
  sunsetEndpoint,
  tooManyRequests,
  unprocessableEntity,
  unsupportedMediaType,
  weakTlsRejected,
} from "./problems.js";

describe("authenticationRequired", () => {
  it("returns 401 + www-authenticate + schema-valid body", () => {
    const env = authenticationRequired({ reason: "missing bearer token" });
    expect(env.response.status).toBe(401);
    expect(env.response.headers["www-authenticate"]).toMatch(/^Bearer realm=/);
    expect(env.body.extensions["wwwAuthenticate"]).toBeDefined();
    expect(ProblemDetailsResponseSchema.parse(env.body)).toEqual(env.body);
  });

  it("respects a custom challenge", () => {
    const env = authenticationRequired({
      reason: "x",
      wwwAuthenticate: 'Bearer realm="custom", error="expired_token"',
    });
    expect(env.response.headers["www-authenticate"]).toContain("expired_token");
  });
});

describe("forbidden + insufficient_scope", () => {
  it("emits insufficient_scope problem type when requiredScope is supplied", () => {
    const env = forbidden({ reason: "missing scope", requiredScope: "tenants:write" });
    expect(env.body.type).toContain("insufficient-scope");
    expect(env.body.extensions["requiredScope"]).toBe("tenants:write");
    expect(env.response.status).toBe(403);
  });

  it("emits plain forbidden problem type when scope is omitted", () => {
    const env = forbidden({ reason: "blocked" });
    expect(env.body.type).toContain("forbidden");
  });
});

describe("notFound", () => {
  it("returns 404", () => {
    const env = notFound({ reason: "no route for /foo" });
    expect(env.response.status).toBe(404);
    expect(env.body.title).toBe("Not found");
  });
});

describe("methodNotAllowed", () => {
  it("returns 405 + allow header", () => {
    const env = methodNotAllowed({ allowedMethods: ["GET", "HEAD"] });
    expect(env.response.status).toBe(405);
    expect(env.response.headers["allow"]).toBe("GET, HEAD");
  });
});

describe("idempotencyMismatch", () => {
  it("returns 409", () => {
    const env = idempotencyMismatch({ reason: "same key, different body" });
    expect(env.response.status).toBe(409);
    expect(env.body.type).toContain("idempotency-mismatch");
  });
});

describe("unsupportedMediaType", () => {
  it("returns 415", () => {
    const env = unsupportedMediaType({ contentType: "application/xml" });
    expect(env.response.status).toBe(415);
    expect(env.body.detail).toContain("application/xml");
  });
});

describe("unprocessableEntity", () => {
  it("returns 422", () => {
    const env = unprocessableEntity({ reason: "schema validation failed" });
    expect(env.response.status).toBe(422);
  });
});

describe("tooManyRequests", () => {
  it("returns 429 + retry-after header + extension", () => {
    const env = tooManyRequests({ retryAfterSeconds: 60 });
    expect(env.response.status).toBe(429);
    expect(env.response.headers["retry-after"]).toBe("60");
    expect(env.body.extensions["retryAfterSeconds"]).toBe(60);
    expect(env.body.type).toContain("too-many-requests");
  });

  it("emits quota_exceeded type when quotaExceeded=true", () => {
    const env = tooManyRequests({ retryAfterSeconds: 600, quotaExceeded: true });
    expect(env.body.type).toContain("quota-exceeded");
  });

  it("rejects negative retryAfter", () => {
    expect(() => tooManyRequests({ retryAfterSeconds: -1 })).toThrow(/non-negative/);
  });

  it("rejects non-integer retryAfter", () => {
    expect(() => tooManyRequests({ retryAfterSeconds: 1.5 })).toThrow(/non-negative/);
  });
});

describe("serviceUnavailable + gatewayTimeout", () => {
  it("503 + 504 mappings", () => {
    expect(serviceUnavailable({ reason: "x" }).response.status).toBe(503);
    expect(gatewayTimeout({ reason: "x" }).response.status).toBe(504);
  });
});

describe("internalServerError", () => {
  it("returns 500 with the internal-server-error problem type", () => {
    const env = internalServerError({ reason: "the request could not be completed" });
    expect(env.response.status).toBe(500);
    expect(env.body.status).toBe(500);
    expect(env.body.type).toContain("internal-server-error");
    expect(env.body.title).toBe("Internal server error");
  });

  it("is a distinct type and status from gatewayTimeout, which it replaced on the throw path", () => {
    const five = internalServerError({ reason: "x" });
    const timeout = gatewayTimeout({ reason: "x" });
    expect(five.body.type).not.toBe(timeout.body.type);
    expect(five.response.status).not.toBe(timeout.response.status);
  });

  it("threads the correlationId, which is the caller's only handle on this path", () => {
    const env = internalServerError({ reason: "x", correlationId: "corr-abc" });
    expect(env.body.correlationId).toBe("corr-abc");
  });

  it("omits correlationId entirely when none was supplied", () => {
    // Not the empty string: `x-correlation-id` is client-supplied, so absent must stay absent
    // rather than becoming a field whose value says nothing.
    expect(internalServerError({ reason: "x" }).body.correlationId).toBeUndefined();
  });

  it("serves application/problem+json like every other helper", () => {
    const env = internalServerError({ reason: "x" });
    expect(env.response.headers["content-type"]).toBe("application/problem+json");
  });

  it("produces a schema-valid body with no extensions", () => {
    const env = internalServerError({ reason: "x" });
    expect(env.body.extensions).toEqual({});
    expect(ProblemDetailsResponseSchema.parse(env.body)).toEqual(env.body);
  });
});

describe("sunsetEndpoint", () => {
  it("returns 410 + sunset header + sunsetAt extension", () => {
    const env = sunsetEndpoint({
      sunsetAt: "2027-01-01T00:00:00.000Z",
      successorOperationId: "tenants.create.v2",
    });
    expect(env.response.status).toBe(410);
    expect(env.response.headers["sunset"]).toBe("2027-01-01T00:00:00.000Z");
    expect(env.body.extensions["sunsetAt"]).toBe("2027-01-01T00:00:00.000Z");
    expect(env.body.extensions["successorOperationId"]).toBe("tenants.create.v2");
  });
});

describe("weakTlsRejected", () => {
  it("returns 400 mentioning the offending TLS version", () => {
    const env = weakTlsRejected({ tlsVersion: "tls_1_0" });
    expect(env.response.status).toBe(400);
    expect(env.body.detail).toContain("tls_1_0");
  });
});

describe("correlationId threading", () => {
  it("appears in the body when supplied", () => {
    const env = authenticationRequired({
      reason: "x",
      correlationId: "corr-1234567890",
    });
    expect(env.body.correlationId).toBe("corr-1234567890");
  });
});

describe("schema validation", () => {
  it("every helper produces a body that passes ProblemDetailsResponseSchema", () => {
    const envelopes = [
      authenticationRequired({ reason: "x" }),
      forbidden({ reason: "x" }),
      forbidden({ reason: "x", requiredScope: "y" }),
      notFound({ reason: "x" }),
      methodNotAllowed({ allowedMethods: ["GET"] }),
      idempotencyMismatch({ reason: "x" }),
      unsupportedMediaType({ contentType: "x" }),
      unprocessableEntity({ reason: "x" }),
      tooManyRequests({ retryAfterSeconds: 30 }),
      tooManyRequests({ retryAfterSeconds: 60, quotaExceeded: true }),
      internalServerError({ reason: "x" }),
      serviceUnavailable({ reason: "x" }),
      gatewayTimeout({ reason: "x" }),
      sunsetEndpoint({ sunsetAt: "2027-01-01T00:00:00.000Z" }),
      weakTlsRejected({ tlsVersion: "tls_1_0" }),
    ];
    for (const env of envelopes) {
      expect(() => ProblemDetailsResponseSchema.parse(env.body)).not.toThrow();
    }
  });
});

describe("residencyRefusal", () => {
  it("answers 421 with the home region in the extension and the header, under the registry's type", () => {
    const env = residencyRefusal({
      decision: "misdirected",
      detail: "tenant's home region is eu-central",
      correctRegion: "eu-central",
    });
    expect(env.response.status).toBe(421);
    expect(env.body.type).toBe(PROBLEM_TYPES.residency_misdirected);
    expect(env.body.type.startsWith("https://crossengin.io/errors/")).toBe(true);
    expect(env.body.extensions).toEqual({
      reason: "residency_misdirected",
      correctRegion: "eu-central",
    });
    expect(env.response.headers["x-crossengin-region"]).toBe("eu-central");
    expect(env.response.headers["content-type"]).toBe("application/problem+json");
    expect(ProblemDetailsResponseSchema.parse(env.body)).toEqual(env.body);
    // The wire bytes are the body: a second serialization cannot drift from it.
    expect(new TextDecoder().decode(env.response.bodyBytes ?? new Uint8Array())).toBe(
      JSON.stringify(env.body),
    );
  });

  it("answers 403 naming no region, because the profile allows none it could name", () => {
    const env = residencyRefusal({ decision: "forbidden", detail: "region not allowed" });
    expect(env.response.status).toBe(403);
    expect(env.body.type).toBe(PROBLEM_TYPES.residency_violation);
    expect(env.body.extensions).toEqual({ reason: "residency_forbidden" });
    expect(env.response.headers["x-crossengin-region"]).toBeUndefined();
    expect(ProblemDetailsResponseSchema.parse(env.body)).toEqual(env.body);
  });

  it("answers 503 with a fixed sentence and a retry-after in both places", () => {
    const env = residencyRefusal({ decision: "unresolved" });
    expect(env.response.status).toBe(503);
    expect(env.body.detail).toBe(RESIDENCY_UNRESOLVED_DETAIL);
    expect(env.body.extensions).toEqual({ reason: "residency_unresolved", retryAfterSeconds: 5 });
    expect(env.response.headers["retry-after"]).toBe("5");
    expect(env.response.headers["x-crossengin-region"]).toBeUndefined();
    expect(ProblemDetailsResponseSchema.parse(env.body)).toEqual(env.body);
  });

  it("declares one status, type and reason per decision, each distinct", () => {
    const specs = Object.values(RESIDENCY_REFUSALS);
    expect(new Set(specs.map((s) => s.status)).size).toBe(specs.length);
    expect(new Set(specs.map((s) => s.key)).size).toBe(specs.length);
    expect(new Set(specs.map((s) => s.reason)).size).toBe(specs.length);
  });
});

describe("aiProviderResidencyRefusal", () => {
  it("answers 403 under its own type, with the old error code as an extension", () => {
    const env = aiProviderResidencyRefusal({
      decision: "forbidden",
      detail: "profile 'eu-only' does not permit it",
    });
    expect(env.response.status).toBe(403);
    expect(env.body.type).toBe(PROBLEM_TYPES.ai_provider_residency_forbidden);
    expect(env.body.extensions).toEqual({ error: "ai_provider_residency_forbidden" });
    expect(env.response.headers["content-type"]).toBe("application/problem+json");
    expect(env.response.headers["x-crossengin-region"]).toBeUndefined();
    expect(ProblemDetailsResponseSchema.parse(env.body)).toEqual(env.body);
  });

  it("separates an undeclared provider from a forbidden one by type, not only by code", () => {
    const env = aiProviderResidencyRefusal({
      decision: "undeclared",
      detail: "no --ai-provider-ref",
    });
    expect(env.response.status).toBe(403);
    expect(env.body.type).toBe(PROBLEM_TYPES.ai_provider_residency_undeclared);
    expect(env.body.extensions).toEqual({ error: "ai_provider_residency_undeclared" });
  });

  it("answers 503 with a fixed sentence and the gate's retry-after", () => {
    const env = aiProviderResidencyRefusal({ decision: "unresolved" });
    expect(env.response.status).toBe(503);
    expect(env.body.type).toBe(PROBLEM_TYPES.ai_provider_residency_unresolved);
    expect(env.body.detail).toBe(AI_PROVIDER_RESIDENCY_UNRESOLVED_DETAIL);
    expect(env.body.extensions).toEqual({ error: "ai_residency_unresolved", retryAfterSeconds: 5 });
    expect(env.response.headers["retry-after"]).toBe("5");
    expect(ProblemDetailsResponseSchema.parse(env.body)).toEqual(env.body);
  });

  it("never answers with a region-routing type or status", () => {
    // The provider is a deployment-wide choice, so a 421 would send a client to a region that
    // refuses it the same way; and a region type would name the wrong question.
    const regionTypes = new Set<string>(
      Object.values(RESIDENCY_REFUSALS).map((s) => PROBLEM_TYPES[s.key]),
    );
    for (const spec of Object.values(AI_PROVIDER_RESIDENCY_REFUSALS)) {
      expect(spec.status).not.toBe(421);
      expect(regionTypes.has(PROBLEM_TYPES[spec.key])).toBe(false);
    }
    const keys = Object.values(AI_PROVIDER_RESIDENCY_REFUSALS).map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
