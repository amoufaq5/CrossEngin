import { describe, expect, it } from "vitest";

import type { OutboundEvent } from "./integrations-model.js";
import type { WebhookEndpoint } from "./integrations-store.js";
import {
  DECLARED_VERSIONING_PROBE_TTL_MS,
  declaredStoragePort,
  declaredWebhookPort,
} from "./report-declared-ports.js";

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

  it("writes storage through the deployment's object store, and deletes in the row's own bucket", async () => {
    const calls: string[] = [];
    const bucket = (name: string, versioning: "unversioned" | "enabled" | "suspended") => ({
      bucket: name,
      versioning: () => {
        calls.push(`probe ${name}`);
        return Promise.resolve(versioning);
      },
      deleteObject: (key: string) => {
        calls.push(`delete ${name} ${key}`);
        return Promise.resolve();
      },
      deleteAllVersions: (key: string) => {
        calls.push(`versions ${name} ${key}`);
        return Promise.resolve(2);
      },
    });
    let clock = 0;
    const s = declaredStoragePort(
      {
        ...bucket("exports", "unversioned"),
        putObject: (key, _body, type) => {
          calls.push(`put ${key} ${type}`);
          return Promise.resolve();
        },
      },
      "pre/",
      {
        previousBuckets: [bucket("exports-old", "suspended")],
        previousKeyPrefixes: ["", "older/"],
        now: () => clock,
      },
    );
    expect(s.bucket).toBe("exports");
    expect(s.keyPrefix).toBe("pre/");
    expect(s.removableBuckets).toEqual(["exports", "exports-old"]);
    expect(s.previousKeyPrefixes).toEqual(["", "older/"]);
    await s.put("pre/k.csv", "a", "text/csv");
    expect(await s.remove({ bucket: "exports", key: "pre/k.csv" })).toBe("deleted");
    // A suspended bucket still holds versions, so every one is deleted.
    expect(await s.remove({ bucket: "exports-old", key: "older/k.csv" })).toBe("versions_deleted");
    // The probe is cached per bucket, and asked again once its answer is an hour old.
    await s.remove({ bucket: "exports", key: "pre/j.csv" });
    clock += DECLARED_VERSIONING_PROBE_TTL_MS;
    await s.remove({ bucket: "exports", key: "pre/i.csv" });
    expect(calls).toEqual([
      "put pre/k.csv text/csv",
      "probe exports",
      "delete exports pre/k.csv",
      "probe exports-old",
      "versions exports-old older/k.csv",
      "delete exports pre/j.csv",
      "probe exports",
      "delete exports pre/i.csv",
    ]);
    await expect(s.remove({ bucket: "elsewhere", key: "k" })).rejects.toThrow(/does not declare/);
  });

  it("fails a delete whose versioning probe fails, rather than guessing the bucket unversioned", async () => {
    const deleted: string[] = [];
    const s = declaredStoragePort(
      {
        bucket: "exports",
        versioning: () => Promise.reject(new Error("AccessDenied")),
        deleteObject: (k) => {
          deleted.push(k);
          return Promise.resolve();
        },
        deleteAllVersions: () => Promise.resolve(0),
        putObject: () => Promise.resolve(),
      },
      "",
    );
    await expect(s.remove({ bucket: "exports", key: "k" })).rejects.toThrow(/AccessDenied/);
    expect(deleted).toEqual([]);
  });
});
