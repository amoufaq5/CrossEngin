import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { recordEvent, entityEventShapes } from "./integrations-effect.js";
import {
  canonicalJson,
  checkEndpointUrl,
  isForbiddenAddress,
  openIntegrationValue,
  PRODUCED_PLATFORM_EVENTS,
  resolveIntegrationsSecret,
  sealIntegrationValue,
  slackMessage,
  teamsMessage,
  type OutboundEvent,
} from "./integrations-model.js";
import { membershipEvent } from "./integrations-platform-events.js";
import { buildIntegrationRoutes, INTEGRATION_ROUTE_REFUSALS } from "./integrations-routes.js";
import { IntegrationService, PREVIOUS_SIGNATURE_HEADER_NAME } from "./integrations-service.js";
import type { WebhookDelivery, WebhookEndpoint } from "./integrations-store.js";
import { safeLookup, type OutboundRequest, type OutboundResult } from "./integrations-transport.js";

const SECRET = new TextEncoder().encode("integration-test-deployment-secret-0123456789abcdefXYZ");
const T = "00000000-0000-4000-8000-000000000001";
const STRICT = { allowLoopback: false };
const DEV = { allowLoopback: true };

describe("the SSRF fence", () => {
  it.each([
    ["127.0.0.1", true],
    ["10.1.2.3", true],
    ["172.16.0.1", true],
    ["172.32.0.1", false],
    ["192.168.1.1", true],
    ["169.254.169.254", true],
    ["100.64.0.1", true],
    ["0.0.0.0", true],
    ["224.0.0.1", true],
    ["8.8.8.8", false],
    ["::1", true],
    ["::", true],
    ["fe80::1", true],
    ["fd00::1", true],
    ["::ffff:10.0.0.1", true],
    ["::ffff:8.8.8.8", false],
    ["64:ff9b::a9fe:a9fe", true],
    ["2606:4700::1111", false],
  ])("judges %s forbidden=%s", (ip, forbidden) => {
    expect(isForbiddenAddress(ip, STRICT)).toBe(forbidden);
  });

  it("admits loopback only under the development flag", () => {
    expect(isForbiddenAddress("127.0.0.1", DEV)).toBe(false);
    expect(isForbiddenAddress("::1", DEV)).toBe(false);
    expect(isForbiddenAddress("10.0.0.1", DEV)).toBe(true);
  });

  it("refuses non-https, credentials, private literals and internal names", () => {
    const code = (u: string, kind: "webhook" | "slack" | "teams" = "webhook", p = STRICT): string => {
      const r = checkEndpointUrl(kind, u, p);
      return r.ok ? "ok" : r.code;
    };
    expect(code("http://example.com/hook")).toBe("url_not_https");
    expect(code("https://user:pw@example.com/hook")).toBe("url_has_credentials");
    expect(code("https://169.254.169.254/latest/meta-data")).toBe("url_address_forbidden");
    expect(code("https://[::1]/x")).toBe("url_address_forbidden");
    expect(code("https://localhost/x")).toBe("url_host_forbidden");
    expect(code("https://metadata.google.internal/x")).toBe("url_host_forbidden");
    expect(code("https://intranet/x")).toBe("url_host_forbidden");
    expect(code("not a url")).toBe("url_malformed");
    expect(code("https://example.com/hook")).toBe("ok");
    expect(code("http://127.0.0.1:9999/hook", "webhook", DEV)).toBe("ok");
    expect(code("http://10.0.0.5/hook", "webhook", DEV)).toBe("url_not_https");
  });

  it("holds Slack and Teams to their own hosts", () => {
    expect(checkEndpointUrl("slack", "https://hooks.slack.com/services/T0/B0/xyz", STRICT).ok).toBe(true);
    expect(checkEndpointUrl("slack", "https://example.com/services/T0", STRICT)).toMatchObject({ code: "url_not_slack_webhook" });
    expect(checkEndpointUrl("teams", "https://prod-01.westus.logic.azure.com/workflows/abc", STRICT).ok).toBe(true);
    expect(checkEndpointUrl("teams", "https://acme.webhook.office.com/webhookb2/x", STRICT).ok).toBe(true);
    expect(checkEndpointUrl("teams", "https://hooks.slack.com/services/x", STRICT)).toMatchObject({ code: "url_not_teams_webhook" });
  });

  it("refuses a name when any address it resolves to is forbidden, at connection time", async () => {
    const fakeResolve = ((_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) =>
      cb(null, [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.7", family: 4 },
      ])) as unknown as Parameters<typeof safeLookup>[1];
    const lookup = safeLookup(STRICT, fakeResolve);
    const err = await new Promise<Error | null>((resolve) =>
      (lookup as unknown as (h: string, o: object, cb: (e: Error | null) => void) => void)("rebind.example", {}, (e) => resolve(e)),
    );
    expect(err?.message).toMatch(/10\.0\.0\.7/);
  });
});

describe("sealing", () => {
  it("round-trips under the tenant and endpoint it was sealed for, and nowhere else", () => {
    const sealed = sealIntegrationValue(SECRET, T, "whk_abcdefgh", "url", "https://hooks.slack.com/services/x");
    expect(sealed).not.toContain("hooks.slack.com");
    expect(openIntegrationValue(SECRET, T, "whk_abcdefgh", "url", sealed)).toBe("https://hooks.slack.com/services/x");
    expect(openIntegrationValue(SECRET, T, "whk_other000", "url", sealed)).toBeNull();
    expect(openIntegrationValue(SECRET, T, "whk_abcdefgh", "secret", sealed)).toBeNull();
    expect(openIntegrationValue(SECRET, "00000000-0000-4000-8000-000000000002", "whk_abcdefgh", "url", sealed)).toBeNull();
  });

  it("refuses to build with no or a weak WEBHOOK_SECRET", () => {
    expect(resolveIntegrationsSecret({}).ok).toBe(false);
    expect(resolveIntegrationsSecret({ WEBHOOK_SECRET: "short" }).ok).toBe(false);
    expect(resolveIntegrationsSecret({ WEBHOOK_SECRET: "integration-test-deployment-secret-0123456789abcdefXYZ" }).ok).toBe(true);
  });
});

const manifest = {
  entities: [
    {
      name: "Invoice",
      fields: [
        { name: "invoice_number", type: { kind: "text" } },
        { name: "customer_tax_id", type: { kind: "text" }, classification: "pii" },
        { name: "margin", type: { kind: "decimal" }, classification: "commercial_sensitive" },
        { name: "total", type: { kind: "decimal" } },
      ],
    },
    { name: "Patient", fields: [{ name: "name", type: { kind: "text" }, classification: "phi" }] },
  ],
} as never;

describe("a record event carries no sensitive value", () => {
  const shapes = entityEventShapes(manifest);
  it("names the record by an unclassified number and withholds classified fields", () => {
    const e = recordEvent(
      {
        operation: "transition",
        transitionTo: "sent",
        entity: "Invoice",
        tenantId: T,
        id: "inv_1",
        before: null,
        after: { id: "inv_1", invoice_number: "INV-0042", customer_tax_id: "123-45", margin: "0.4", total: "100.000" },
        store: {} as never,
      },
      shapes.get("Invoice"),
      "2026-12-21T00:00:00.000Z",
    );
    expect(e.event).toBe("invoice.sent");
    expect(e.summary).toMatchObject({ title: "Invoice", recordLabel: "INV-0042", path: "/e/invoices/inv_1" });
    const text = JSON.stringify(e);
    expect(text).not.toContain("123-45");
    expect(text).not.toContain("0.4");
    expect(e.data).toMatchObject({ record: { invoice_number: "INV-0042", total: "100.000" } });
  });

  it("never labels a record by a classified field", () => {
    const e = recordEvent(
      { operation: "create", entity: "Patient", tenantId: T, id: null, before: null, after: { id: "p1", name: "Jane Roe" }, store: {} as never },
      shapes.get("Patient"),
      "2026-12-21T00:00:00.000Z",
    );
    expect(e.summary.recordLabel).toBeNull();
    expect(JSON.stringify(e)).not.toContain("Jane Roe");
  });
});

describe("the three platform events", () => {
  const m = (status: string) => ({ userId: "u1", tenantId: T, primaryRole: "ap_clerk", secondaryRoles: [], status }) as never;
  it("maps a membership write to the event a subscriber acts on", () => {
    expect(membershipEvent(m("invited"), "granted", "x")?.event).toBe("user.invited");
    expect(membershipEvent(m("active"), "granted", "x")?.event).toBe("user.activated");
    expect(membershipEvent(m("active"), "transitioned", "x")?.event).toBe("user.activated");
    expect(membershipEvent(m("revoked"), "transitioned", "x")?.event).toBe("user.deactivated");
    expect(membershipEvent(m("revoked"), "granted", "x")).toBeNull();
    expect(PRODUCED_PLATFORM_EVENTS).toEqual(["user.invited", "user.activated", "user.deactivated"]);
  });
});

describe("Slack and Teams messages", () => {
  const summary = { title: "Invoice", recordLabel: "INV-<42>&", what: "moved to sent", path: "/e/invoices/inv_1" };
  it("escapes mrkdwn and links back to the console", () => {
    const s = slackMessage(summary, "invoice.sent", "https://app.example.com/");
    const text = JSON.stringify(s);
    expect(text).toContain("INV-&lt;42&gt;&amp;");
    expect(text).toContain("<https://app.example.com/e/invoices/inv_1|Open in CrossEngin>");
  });
  it("is an Adaptive Card envelope for Teams, with no link when no console URL is set", () => {
    const t = teamsMessage(summary, "invoice.sent", null) as { attachments: { contentType: string; content: Record<string, unknown> }[] };
    expect(t.attachments[0]?.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(t.attachments[0]?.content["actions"]).toBeUndefined();
  });
});

function endpoint(over: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  const id = over.endpointId ?? "whk_abcdefgh";
  return {
    endpointId: id,
    tenantId: T,
    kind: "webhook",
    url: "https://receiver.example.com/hook",
    urlSealed: null,
    events: ["invoice.sent"],
    signingSecretSha256: "a".repeat(64),
    secretSealed: sealIntegrationValue(SECRET, T, id, "secret", "ce_whs_current_0123456789"),
    previousSecretSealed: null,
    previousSecretUntil: null,
    secretRotatedAt: null,
    enabled: true,
    description: null,
    createdAt: "2026-12-21T00:00:00.000Z",
    createdBy: "u1",
    updatedAt: "2026-12-21T00:00:00.000Z",
    lastDeliveredAt: null,
    lastFailureAt: null,
    consecutiveFailures: 0,
    disabledReason: null,
    ...over,
  };
}

function delivery(over: Partial<WebhookDelivery> = {}): WebhookDelivery {
  return {
    deliveryId: "whd_" + "0".repeat(32),
    tenantId: T,
    endpointId: "whk_abcdefgh",
    event: "invoice.sent",
    payload: { b: 1, a: 2 },
    payloadSha256: "0".repeat(64),
    sourceEntity: "Invoice",
    sourceId: "inv_1",
    isTest: false,
    signature: null,
    signedAt: null,
    status: "delivering",
    attempt: 0,
    maxAttempts: 3,
    responseStatus: null,
    createdAt: "2026-12-21T00:00:00.000Z",
    deliveredAt: null,
    failedAt: null,
    failureReason: null,
    nextRetryAt: null,
    droppedReason: null,
    ...over,
  };
}

function service(answer: OutboundResult | ((req: OutboundRequest) => OutboundResult), seen: OutboundRequest[] = []): IntegrationService {
  return new IntegrationService({
    store: {} as never,
    secret: SECRET,
    send: async (req) => {
      seen.push(req);
      return typeof answer === "function" ? answer(req) : answer;
    },
    policy: STRICT,
    consoleUrl: null,
    now: () => new Date("2026-12-21T10:00:00.000Z"),
  });
}

describe("one delivery attempt", () => {
  it("signs the canonical body with the sdk header the receiver verifies", async () => {
    const seen: OutboundRequest[] = [];
    const out = await service({ kind: "answered", status: 204, bodySha256: "b".repeat(64) }, seen).attempt(delivery(), endpoint());
    expect(out.status).toBe("delivered");
    const req = seen[0];
    expect(req?.body).toBe(canonicalJson({ b: 1, a: 2 }));
    const header = req?.headers["CrossEngin-Signature"] ?? "";
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header) ?? [];
    expect(createHmac("sha256", "ce_whs_current_0123456789").update(`${t ?? ""}.${req?.body ?? ""}`).digest("hex")).toBe(v1);
    expect(req?.headers[PREVIOUS_SIGNATURE_HEADER_NAME]).toBeUndefined();
  });

  it("signs with the previous secret too during a rotation's overlap", async () => {
    const seen: OutboundRequest[] = [];
    const ep = endpoint({ previousSecretSealed: sealIntegrationValue(SECRET, T, "whk_abcdefgh", "secret", "ce_whs_previous_0123456789"), previousSecretUntil: "2026-12-22T00:00:00.000Z" });
    await service({ kind: "answered", status: 200, bodySha256: "b".repeat(64) }, seen).attempt(delivery(), ep);
    const prev = seen[0]?.headers[PREVIOUS_SIGNATURE_HEADER_NAME] ?? "";
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(prev) ?? [];
    expect(createHmac("sha256", "ce_whs_previous_0123456789").update(`${t ?? ""}.${seen[0]?.body ?? ""}`).digest("hex")).toBe(v1);
  });

  it("retries a 5xx, then fails once the attempts are spent", async () => {
    const s = service({ kind: "answered", status: 503, bodySha256: "b".repeat(64) });
    const first = await s.attempt(delivery({ attempt: 0 }), endpoint());
    expect(first).toMatchObject({ status: "retrying", nextRetryAt: "2026-12-21T10:00:01.000Z" });
    const last = await s.attempt(delivery({ attempt: 2 }), endpoint());
    expect(last.status).toBe("failed");
    expect(last.failureReason).toMatch(/gave up after 3 attempts/);
  });

  it("does not retry a 4xx, follows no redirect, and refuses a forbidden address", async () => {
    expect((await service({ kind: "answered", status: 400, bodySha256: "" }).attempt(delivery(), endpoint())).status).toBe("failed");
    expect((await service({ kind: "answered", status: 302, bodySha256: "" }).attempt(delivery(), endpoint())).failureReason).toMatch(/redirect/);
    const refused = await service({ kind: "refused_address", detail: "resolves to 10.0.0.1" }).attempt(delivery(), endpoint());
    expect(refused).toMatchObject({ status: "failed" });
  });

  it("drops a delivery for a disabled or removed endpoint without sending", async () => {
    const seen: OutboundRequest[] = [];
    const s = service({ kind: "answered", status: 200, bodySha256: "" }, seen);
    expect((await s.attempt(delivery(), endpoint({ enabled: false }))).status).toBe("dropped");
    expect((await s.attempt(delivery(), null)).status).toBe("dropped");
    expect(seen).toEqual([]);
  });

  it("opens a Slack URL from its seal and sends the stored message unsigned", async () => {
    const seen: OutboundRequest[] = [];
    const url = "https://hooks.slack.com/services/T0/B0/xyz";
    const ep = endpoint({ kind: "slack", url: "https://hooks.slack.com/…", urlSealed: sealIntegrationValue(SECRET, T, "whk_abcdefgh", "url", url), secretSealed: null });
    await service({ kind: "answered", status: 200, bodySha256: "" }, seen).attempt(delivery(), ep);
    expect(seen[0]?.url.toString()).toBe(url);
    expect(seen[0]?.headers["CrossEngin-Signature"]).toBeUndefined();
  });
});

describe("the routes", () => {
  function fakeStore() {
    const rows = new Map<string, WebhookEndpoint>();
    return {
      rows,
      endpointsOf: async () => [...rows.values()],
      endpoint: async (_t: string, id: string) => rows.get(id) ?? null,
      insertEndpoint: async (i: Record<string, unknown>) => {
        const e = endpoint({ ...(i as Partial<WebhookEndpoint>) });
        rows.set(e.endpointId, e);
        return e;
      },
      patchEndpoint: async () => null,
      rotateSecret: async () => null,
      deleteEndpoint: async () => true,
      deliveriesOf: async () => [],
      requeue: async () => null,
    };
  }
  const principal = (userId: string | null) =>
    ({ principalId: userId ?? "00000000-0000-0000-0000-000000000000", principalKind: userId === null ? "service_account" : "user", tenantId: T, grantedScopes: ["erp_admin"] }) as never;
  const routes = (store = fakeStore(), audit: () => Promise<void> = async () => undefined) =>
    buildIntegrationRoutes({
      store: store as never,
      service: { queueTest: async () => "whd_x" },
      secret: SECRET,
      policy: STRICT,
      recordEvents: new Set(["invoice.sent"]),
      consoleUrl: null,
      principalRoles: () => ({ primaryRole: "erp_admin" }),
      roles: new Set(["erp_admin"]),
      audit,
    });
  const call = async (r: ReturnType<typeof routes>, op: string, body: unknown, p = principal("11111111-1111-4111-8111-111111111111")) => {
    const route = r.find((x) => x.route.operationId === op);
    return route?.handler({ principal: p, parsedBody: body, params: {}, request: { query: {} } } as never);
  };

  it("returns a webhook's signing secret once and a Slack URL never", async () => {
    const store = fakeStore();
    const r = routes(store);
    const web = (await call(r, "admin.integrations.create", { kind: "webhook", url: "https://receiver.example.com/h", events: ["invoice.sent"] })) as { status: number; body: Record<string, unknown> };
    expect(web.status).toBe(201);
    expect(String(web.body["signingSecret"])).toMatch(/^ce_whs_/);
    const slack = (await call(r, "admin.integrations.create", { kind: "slack", url: "https://hooks.slack.com/services/T/B/secret-token", events: ["user.invited"] })) as { body: Record<string, unknown> };
    expect(JSON.stringify(slack.body)).not.toContain("secret-token");
    const list = (await call(r, "admin.integrations.list", undefined)) as { body: Record<string, unknown> };
    expect(JSON.stringify(list.body)).not.toContain("secret-token");
    expect(JSON.stringify(list.body)).not.toContain("ce_whs_");
  });

  it("refuses an event no producer makes, a credential naming nobody, and an unrecordable change", async () => {
    const r = routes();
    expect(await call(r, "admin.integrations.create", { kind: "webhook", url: "https://r.example.com/h", events: ["billing.invoice_paid"] })).toMatchObject({ status: 422, body: { error: "integration_events_invalid" } });
    expect(await call(r, "admin.integrations.create", { kind: "webhook", url: "https://r.example.com/h", events: ["invoice.sent"] }, principal(null))).toMatchObject({ status: 403, body: { error: "principal_names_no_person" } });
    const failing = routes(fakeStore(), async () => {
      throw new Error("down");
    });
    expect(await call(failing, "admin.integrations.create", { kind: "webhook", url: "https://r.example.com/h", events: ["invoice.sent"] })).toMatchObject({ status: 503 });
  });

  it("answers every URL refusal with a declared status", async () => {
    const r = routes();
    const out = (await call(r, "admin.integrations.create", { kind: "webhook", url: "https://10.0.0.1/h", events: ["invoice.sent"] })) as { status: number; body: { error: string } };
    expect(out.body.error).toBe("url_address_forbidden");
    expect(out.status).toBe(INTEGRATION_ROUTE_REFUSALS.url_address_forbidden);
  });
});

describe("fan-out", () => {
  it("builds one row per endpoint with the payload hash over the bytes it will send", () => {
    const s = service({ kind: "answered", status: 200, bodySha256: "" });
    const e: OutboundEvent = {
      event: "invoice.sent",
      occurredAt: "2026-12-21T00:00:00.000Z",
      tenantId: T,
      sourceEntity: "Invoice",
      sourceId: "inv_1",
      summary: { title: "Invoice", recordLabel: "INV-1", what: "moved to sent", path: null },
      data: {},
    };
    const rows = s.rowsFor(e, [endpoint(), endpoint({ endpointId: "whk_slack000", kind: "slack" })]);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.payload).toMatchObject({ event: "invoice.sent", id: rows[0]?.deliveryId });
    expect(rows[1]?.payload).toHaveProperty("blocks");
  });
});

describe("the node sender", () => {
  it("answers once for a real response and survives end and close both firing", async () => {
    const { createServer } = await import("node:http");
    const { nodeOutboundSender } = await import("./integrations-transport.js");
    const server = createServer((_req, res) => {
      res.statusCode = 202;
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const send = nodeOutboundSender({ allowLoopback: true });
    const first = await send({ url: new URL(`http://127.0.0.1:${String(port)}/x`), headers: {}, body: "{}" });
    const second = await send({ url: new URL(`http://127.0.0.1:${String(port)}/x`), headers: {}, body: "{}" });
    await new Promise((r) => setTimeout(r, 50));
    server.close();
    expect(first).toMatchObject({ kind: "answered", status: 202 });
    expect(second).toMatchObject({ kind: "answered", status: 202 });
    const refused = await nodeOutboundSender({ allowLoopback: false })({ url: new URL(`http://localhost:${String(port)}/x`), headers: {}, body: "{}" });
    expect(refused.kind).toBe("refused_address");
  });
});
