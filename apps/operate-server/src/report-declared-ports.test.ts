import { describe, expect, it } from "vitest";

import type { OutboundEvent } from "./integrations-model.js";
import type { WebhookEndpoint } from "./integrations-store.js";
import { declaredStoragePort, declaredWebhookPort } from "./report-declared-ports.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const OWNER = "00000000-0000-4000-8000-0000000000c7";

function endpoint(over: Partial<WebhookEndpoint>): WebhookEndpoint {
  return {
    endpointId: "whe_1",
    tenantId: TENANT,
    kind: "webhook",
    url: "https://hooks.example.com/r",
    events: ["report.delivered"],
    createdBy: OWNER,
    enabled: true,
    ...over,
  } as WebhookEndpoint;
}

function port(endpoints: WebhookEndpoint[]) {
  const queued: { event: OutboundEvent; endpointId: string }[] = [];
  const p = declaredWebhookPort(
    {
      endpointsOf: () => Promise.resolve(endpoints),
      endpoint: (_t, id) => Promise.resolve(endpoints.find((e) => e.endpointId === id) ?? null),
    },
    {
      queueTo: (event: OutboundEvent, ep: WebhookEndpoint) => {
        queued.push({ event, endpointId: ep.endpointId });
        return Promise.resolve(1);
      },
    } as never,
    () => new Date("2026-12-21T02:10:00.000Z"),
  );
  return { p, queued };
}

describe("a declared report's webhook and storage ports (ADR-0628)", () => {
  it("finds the company's enabled endpoint registered for exactly the declared URL", async () => {
    const { p } = port([endpoint({ url: "https://hooks.example.com/r" })]);
    expect(await p.endpointFor(TENANT, "https://HOOKS.example.com/r")).toEqual({
      kind: "endpoint",
      endpointId: "whe_1",
      ownerId: OWNER,
    });
    expect(await p.endpointFor(TENANT, "https://hooks.example.com/other")).toEqual({
      kind: "not_registered",
    });
    expect(await p.endpointFor(TENANT, "not a url")).toEqual({ kind: "not_registered" });
  });

  it("treats a URL match that is disabled, or not subscribed to report.delivered, as not consent", async () => {
    expect(
      await port([endpoint({ enabled: false })]).p.endpointFor(
        TENANT,
        "https://hooks.example.com/r",
      ),
    ).toEqual({ kind: "not_subscribed" });
    expect(
      await port([endpoint({ events: ["invoice.created"] })]).p.endpointFor(
        TENANT,
        "https://hooks.example.com/r",
      ),
    ).toEqual({ kind: "not_subscribed" });
    expect(
      await port([endpoint({ kind: "slack" as never })]).p.endpointFor(
        TENANT,
        "https://hooks.example.com/r",
      ),
    ).toEqual({ kind: "not_registered" });
  });

  it("queues one event per report, slot and format, carrying the result", async () => {
    const { p, queued } = port([endpoint({})]);
    await p.queue(TENANT, "whe_1", {
      reportId: "bankLines",
      slot: new Date("2026-12-21T02:00:00.000Z"),
      format: "json",
      payload: { rows: [] },
      rowsTotal: 0,
    });
    expect(queued).toHaveLength(1);
    expect(queued[0]!.event).toMatchObject({
      event: "report.delivered",
      tenantId: TENANT,
      idempotencyKey: "declared-report:bankLines:20261221T0200Z:json",
      data: { reportId: "bankLines", format: "json", rowsTotal: 0, result: { rows: [] } },
    });
    await expect(
      p.queue(TENANT, "whe_gone", {
        reportId: "bankLines",
        slot: new Date(),
        format: "json",
        payload: {},
        rowsTotal: 0,
      }),
    ).rejects.toThrow("removed");
  });

  it("writes storage through the deployment's object store", async () => {
    const puts: string[] = [];
    const s = declaredStoragePort(
      {
        bucket: "exports",
        putObject: (key, _body, type) => {
          puts.push(`${key} ${type}`);
          return Promise.resolve();
        },
        deleteObject: (key) => {
          puts.push(`delete ${key}`);
          return Promise.resolve();
        },
      },
      "pre/",
    );
    expect(s.bucket).toBe("exports");
    expect(s.keyPrefix).toBe("pre/");
    await s.put("pre/k.csv", "a", "text/csv");
    await s.remove("pre/k.csv");
    expect(puts).toEqual(["pre/k.csv text/csv", "delete pre/k.csv"]);
  });
});
