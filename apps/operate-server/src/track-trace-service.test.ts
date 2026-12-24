import { randomBytes } from "node:crypto";

import type { SupplyChainEvent } from "@crossengin/operate-runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startFakeAuthority, type FakeAuthority } from "./track-trace-fakes.js";
import {
  sealTrackTraceCredentials,
  TRACK_TRACE_MAX_ATTEMPTS,
  type TrackTraceAuthority,
  type TrackTraceConnection,
  trackTraceSubmissionOrder,
  type TrackTraceEvent,
} from "./track-trace-model.js";
import { buildTrackTraceRoutes, TRACK_TRACE_OPERATIONS } from "./track-trace-routes.js";
import { TrackTraceService, UNENCODABLE_CONTENT_TYPE } from "./track-trace-service.js";
import type {
  TrackTraceCount,
  TrackTraceEventInsert,
  TrackTraceOutcome,
  TrackTraceStorePort,
} from "./track-trace-store.js";
import {
  classifyHttpStatus,
  messagesFromJson,
  referenceTransports,
  rsdEnvelope,
} from "./track-trace-transports.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const SECRET = randomBytes(32);

/** The outbox in memory, with the store's rules: dedupe, claim tokens, requeue only from a final failure. */
class MemoryStore implements TrackTraceStorePort {
  readonly conns = new Map<string, TrackTraceConnection>();
  readonly rows = new Map<string, TrackTraceEvent & { claimToken: string | null }>();
  now = Date.parse("2026-12-17T10:00:00Z");

  connect(
    authority: TrackTraceAuthority,
    endpoint: string,
    credentials: Record<string, string>,
  ): void {
    const at = new Date(this.now).toISOString();
    this.conns.set(authority, {
      tenantId: TENANT,
      authority,
      environment: "test",
      endpoint,
      senderGln: "6291100000098",
      credentialsSealed: sealTrackTraceCredentials(SECRET, TENANT, authority, credentials),
      status: "active",
      createdBy: null,
      createdAt: at,
      updatedAt: at,
    });
  }
  async upsertConnection(): Promise<TrackTraceConnection> {
    throw new Error("unused");
  }
  async connection(_t: string, a: TrackTraceAuthority) {
    return this.conns.get(a) ?? null;
  }
  async connections() {
    return [...this.conns.values()];
  }
  async setConnectionStatus(_t: string, a: TrackTraceAuthority, status: "active" | "disabled") {
    const c = this.conns.get(a);
    if (c === undefined) return null;
    const next = { ...c, status };
    this.conns.set(a, next);
    return next;
  }
  async activeConnections() {
    return new Map(
      [...this.conns.values()]
        .filter((c) => c.status === "active")
        .map((c) => [c.authority, c.senderGln] as const),
    );
  }
  async enqueue(_t: string, events: readonly TrackTraceEventInsert[]) {
    let n = 0;
    for (const e of events) {
      if (
        [...this.rows.values()].some(
          (r) => r.authority === e.authority && r.dedupeKey === e.dedupeKey,
        )
      )
        continue;
      const at = new Date(this.now).toISOString();
      this.rows.set(e.eventId, {
        ...e,
        status: e.status,
        messages: e.messages,
        attempts: 0,
        nextAttemptAt: at,
        lastAttemptAt: null,
        authorityReference: null,
        createdAt: at,
        claimToken: null,
      });
      n += 1;
    }
    return n;
  }
  /** The store's rule (ADR-0562): per authority, only the run from the oldest pending event, in order. */
  async claimDue(_t: string, limit: number) {
    const token = randomBytes(16).toString("hex");
    const claimable = (r: TrackTraceEvent & { claimToken: string | null }) =>
      Date.parse(r.nextAttemptAt) <= this.now && r.claimToken === null;
    const pending = [...this.rows.values()]
      .filter((r) => r.status === "pending")
      .sort(trackTraceSubmissionOrder);
    const due = pending
      .filter(
        (e) =>
          claimable(e) &&
          !pending.some(
            (p) =>
              p.authority === e.authority && trackTraceSubmissionOrder(p, e) < 0 && !claimable(p),
          ),
      )
      .slice(0, limit);
    for (const r of due) r.claimToken = token;
    return due.map((event) => ({ event, claimToken: token }));
  }
  readonly released: string[] = [];
  async releaseClaims(_t: string, ids: readonly string[], token: string) {
    let n = 0;
    for (const id of ids) {
      const r = this.rows.get(id);
      if (r === undefined || r.claimToken !== token) continue;
      r.claimToken = null;
      this.released.push(id);
      n += 1;
    }
    return n;
  }
  async recordOutcome(_t: string, id: string, token: string, o: TrackTraceOutcome) {
    const r = this.rows.get(id);
    if (r === undefined || r.claimToken !== token) return null;
    const next = {
      ...r,
      status: o.status,
      attempts: o.attempts,
      messages: o.messages,
      authorityReference: o.authorityReference ?? r.authorityReference,
      lastAttemptAt: new Date(this.now).toISOString(),
      nextAttemptAt:
        o.status === "pending"
          ? new Date(this.now + o.nextAttemptInMs).toISOString()
          : r.nextAttemptAt,
      claimToken: null,
    };
    this.rows.set(id, next);
    return next;
  }
  async events(_t: string, f: { status?: string; authority?: string; limit: number }) {
    return [...this.rows.values()]
      .filter(
        (r) =>
          (f.status === undefined || r.status === f.status) &&
          (f.authority === undefined || r.authority === f.authority),
      )
      .slice(0, f.limit);
  }
  async event(_t: string, id: string) {
    return this.rows.get(id) ?? null;
  }
  async counts(): Promise<readonly TrackTraceCount[]> {
    const m = new Map<string, TrackTraceCount>();
    for (const r of this.rows.values()) {
      const k = `${r.authority}:${r.status}`;
      m.set(k, { authority: r.authority, status: r.status, count: (m.get(k)?.count ?? 0) + 1 });
    }
    return [...m.values()];
  }
  async requeue(_t: string, id: string) {
    const r = this.rows.get(id);
    if (r === undefined || (r.status !== "rejected" && r.status !== "dead")) return null;
    const next = {
      ...r,
      status: "pending" as const,
      attempts: 0,
      nextAttemptAt: new Date(this.now).toISOString(),
      claimToken: null,
    };
    this.rows.set(id, next);
    return next;
  }
  async tenantIds() {
    return [TENANT];
  }
}

function event(market: string, over: Partial<SupplyChainEvent> = {}): SupplyChainEvent {
  return {
    kind: "dispatch",
    dedupeKey: `dispatch:Shipment:shp_${market}`,
    occurredAt: "2026-12-17T09:30:00.000Z",
    sourceEntity: "Shipment",
    sourceId: `shp_${market}`,
    reference: "SHP-1",
    warehouseId: "wh_1",
    location: { gln: "6291100000005", companyPrefixLength: 7, market },
    partner: { gln: "6291100000012", companyPrefixLength: 7 },
    decommissionReason: null,
    packs: [
      {
        gtin: "06291100012343",
        companyPrefixLength: 7,
        serial: "SN1",
        lotNumber: "L1",
        expiresOn: "2028-01-31",
      },
    ],
    ...over,
  };
}

let fakes: Record<TrackTraceAuthority, FakeAuthority>;
let store: MemoryStore;
let service: TrackTraceService;

beforeEach(async () => {
  fakes = {
    rsd: await startFakeAuthority({ authority: "rsd", secret: "rsd-pw" }),
    tatmeen: await startFakeAuthority({ authority: "tatmeen", secret: "ttm-key" }),
    eda: await startFakeAuthority({ authority: "eda", secret: "eda-token" }),
  };
  store = new MemoryStore();
  store.connect("rsd", fakes.rsd.url, { username: "dist", password: "rsd-pw" });
  store.connect("tatmeen", `${fakes.tatmeen.url}/capture`, { apiKey: "ttm-key" });
  store.connect("eda", `${fakes.eda.url}/masar-service/api/v1/epcis`, { token: "eda-token" });
  service = new TrackTraceService({
    store,
    secret: SECRET,
    transports: referenceTransports((url, init) => fetch(url, init)),
  });
});

afterEach(async () => {
  await Promise.all(Object.values(fakes).map((f) => f.close()));
});

describe("queueing", () => {
  it("queues one row per event for the authority of its market, built in that authority's format", async () => {
    const n = await service.queue(
      TENANT,
      [event("SA"), event("AE"), event("EG"), event("JO")],
      undefined,
    );
    expect(n).toBe(3);
    const rows = [...store.rows.values()];
    expect(rows.map((r) => [r.authority, r.contentType]).sort()).toEqual([
      ["eda", "application/xml"],
      ["rsd", "application/soap+xml"],
      ["tatmeen", "application/ld+json"],
    ]);
  });

  it("queues a unit's packing for the EDA and Tatmeen and not for RSD, whose services carry no case (ADR-0555)", async () => {
    const packing = (market: string): SupplyChainEvent =>
      event(market, {
        kind: "aggregate",
        dedupeKey: `aggregate:LogisticUnit:lu_${market}:t1`,
        sourceEntity: "LogisticUnit",
        sourceId: `lu_${market}`,
        partner: null,
        aggregations: [
          {
            sscc: "062911000000000207",
            companyPrefixLength: 7,
            level: "case",
            parentSscc: null,
            packKeys: ["06291100012343|SN1"],
            childSsccs: [],
          },
        ],
      });
    expect(
      await service.queue(TENANT, [packing("SA"), packing("AE"), packing("EG")], undefined),
    ).toBe(2);
    expect(
      [...store.rows.values()].map((r) => [r.authority, r.eventKind, r.status]).sort(),
    ).toEqual([
      ["eda", "aggregate", "pending"],
      ["tatmeen", "aggregate", "pending"],
    ]);
    // Drained like any other event: each fake authority accepts the document it reads.
    const report = await service.drainTenant(TENANT);
    expect([report.claimed, report.accepted]).toEqual([2, 2]);
  });

  it("submits a claimed batch in the order it was queued, whatever order the claim answers in (ADR-0555)", async () => {
    const kinds: Array<SupplyChainEvent["kind"]> = ["receive", "aggregate", "dispatch"];
    for (const [i, kind] of kinds.entries()) {
      store.now += 1000;
      await service.queue(
        TENANT,
        [
          event("EG", {
            kind,
            dedupeKey: `${kind}:x:${String(i)}`,
            ...(kind === "dispatch" ? {} : { partner: null }),
            ...(kind === "aggregate"
              ? {
                  aggregations: [
                    {
                      sscc: "062911000000000207",
                      companyPrefixLength: 7,
                      level: "case",
                      parentSscc: null,
                      packKeys: ["06291100012343|SN1"],
                      childSsccs: [],
                    },
                  ],
                }
              : {}),
          }),
        ],
        undefined,
      );
    }
    // A database answers an UPDATE … RETURNING in heap order, not in the subquery's: model that by reversing.
    const claimDue = store.claimDue.bind(store);
    store.claimDue = async (t: string, limit: number) => [...(await claimDue(t, limit))].reverse();
    await service.drainTenant(TENANT);
    const sent = fakes.eda.requests.map((r) =>
      r.body.includes("bizstep:receiving")
        ? "receive"
        : r.body.includes("bizstep:packing")
          ? "aggregate"
          : "dispatch",
    );
    expect(sent).toEqual(["receive", "aggregate", "dispatch"]);
  });

  it("queues nothing for an authority the tenant has not connected or has disabled", async () => {
    await store.setConnectionStatus(TENANT, "eda", "disabled");
    expect(await service.queue(TENANT, [event("EG")], undefined)).toBe(0);
  });

  it("absorbs a replay of the same document's event", async () => {
    await service.queue(TENANT, [event("EG")], undefined);
    expect(await service.queue(TENANT, [event("EG")], undefined)).toBe(0);
    expect(store.rows.size).toBe(1);
  });

  it("queues an event it cannot encode as rejected, so a person sees it, and never sends it", async () => {
    await service.queue(TENANT, [event("EG", { partner: null })], undefined);
    const [row] = [...store.rows.values()];
    expect(row!.status).toBe("rejected");
    expect(row!.contentType).toBe(UNENCODABLE_CONTENT_TYPE);
    expect(row!.messages[0]!.code).toBe("payload_unencodable");
    expect((await service.drainTenant(TENANT)).claimed).toBe(0);
  });
});

describe("draining against local fake authorities", () => {
  it("submits each event with its scheme's credential and records the authority's reference", async () => {
    await service.queue(TENANT, [event("SA"), event("AE"), event("EG")], undefined);
    const r = await service.drainTenant(TENANT);
    expect(r).toMatchObject({ claimed: 3, accepted: 3 });
    const refs = [...store.rows.values()].map((x) => x.authorityReference ?? "");
    expect(refs.some((x) => x.startsWith("rsd-"))).toBe(true);
    expect(refs.some((x) => x.startsWith("/capture/ttm-"))).toBe(true);
    expect(refs.some((x) => x.startsWith("eda-msg-"))).toBe(true);
    expect(fakes.rsd.requests[0]!.path).toBe("/DispatchService");
    expect(fakes.eda.requests[0]!.headers["authorization"]).toBe("Bearer eda-token");
    expect(fakes.tatmeen.requests[0]!.headers["x-api-key"]).toBe("ttm-key");
  });

  it("records a content refusal as rejected with the authority's own message", async () => {
    fakes.eda.mode = "reject";
    await service.queue(TENANT, [event("EG")], undefined);
    expect(await service.drainTenant(TENANT)).toMatchObject({ rejected: 1 });
    const [row] = [...store.rows.values()];
    expect(row!.messages[0]).toEqual({
      level: "error",
      code: "EPCIS-VAL-001",
      message: "readPoint must equal the shipment destination GLN",
    });
  });

  it("reads an RSD SOAP Sender fault as rejected", async () => {
    fakes.rsd.mode = "reject";
    await service.queue(TENANT, [event("SA")], undefined);
    expect(await service.drainTenant(TENANT)).toMatchObject({ rejected: 1 });
  });

  it("retries an unavailable authority with backoff, then marks the event dead", async () => {
    fakes.tatmeen.mode = "unavailable";
    await service.queue(TENANT, [event("AE")], undefined);
    expect(await service.drainTenant(TENANT)).toMatchObject({ retried: 1 });
    const [first] = [...store.rows.values()];
    expect(first!.status).toBe("pending");
    expect(Date.parse(first!.nextAttemptAt) - store.now).toBe(60_000);
    expect((await service.drainTenant(TENANT)).claimed).toBe(0);
    for (let i = 1; i < TRACK_TRACE_MAX_ATTEMPTS; i += 1) {
      store.now += 7 * 60 * 60_000;
      await service.drainTenant(TENANT);
    }
    const [last] = [...store.rows.values()];
    expect(last!.status).toBe("dead");
    expect(last!.attempts).toBe(TRACK_TRACE_MAX_ATTEMPTS);
    expect(last!.messages.at(-1)!.code).toBe("retries_exhausted");
  });

  it("retries when the stored credentials do not open, and says why", async () => {
    const c = store.conns.get("eda")!;
    store.conns.set("eda", {
      ...c,
      credentialsSealed: sealTrackTraceCredentials(randomBytes(32), TENANT, "eda", {
        token: "eda-token",
      }),
    });
    await service.queue(TENANT, [event("EG")], undefined);
    expect(await service.drainTenant(TENANT)).toMatchObject({ retried: 1 });
    expect([...store.rows.values()][0]!.messages[0]!.code).toBe("credentials_unopenable");
    expect(fakes.eda.requests).toHaveLength(0);
  });

  it("never submits a later event of an authority while an earlier one waits on its backoff (ADR-0562)", async () => {
    fakes.eda.mode = "unavailable";
    await service.queue(
      TENANT,
      [event("EG", { kind: "receive", dedupeKey: "receive:x:1", partner: null })],
      undefined,
    );
    expect(await service.drainTenant(TENANT)).toMatchObject({ retried: 1 });
    // A later event, queued while the first waits, and the authority answering again.
    store.now += 1000;
    fakes.eda.mode = "accept";
    await service.queue(
      TENANT,
      [event("EG", { kind: "dispatch", dedupeKey: "dispatch:x:2" })],
      undefined,
    );
    await service.queue(
      TENANT,
      [event("AE", { kind: "dispatch", dedupeKey: "dispatch:y:3" })],
      undefined,
    );
    // Another authority carries on; this one's later event waits behind the earlier one.
    expect(await service.drainTenant(TENANT)).toMatchObject({ claimed: 1, accepted: 1 });
    expect(fakes.eda.requests).toHaveLength(1);
    store.now += 61_000;
    expect(await service.drainTenant(TENANT)).toMatchObject({ claimed: 2, accepted: 2 });
    const sent = fakes.eda.requests.map((r) =>
      r.body.includes("bizstep:receiving") ? "receive" : "dispatch",
    );
    expect(sent).toEqual(["receive", "receive", "dispatch"]);
  });

  it("gives back the rest of an authority's run when an earlier event in it goes back to waiting", async () => {
    await service.queue(
      TENANT,
      [event("EG", { kind: "receive", dedupeKey: "receive:x:1", partner: null })],
      undefined,
    );
    store.now += 1000;
    await service.queue(
      TENANT,
      [event("EG", { kind: "dispatch", dedupeKey: "dispatch:x:2" })],
      undefined,
    );
    fakes.eda.mode = "unavailable";
    const r = await service.drainTenant(TENANT);
    expect(r).toMatchObject({ claimed: 2, retried: 1, held: 1 });
    expect(fakes.eda.requests).toHaveLength(1);
    const later = [...store.rows.values()].find((x) => x.eventKind === "dispatch")!;
    expect([later.status, later.attempts, later.claimToken]).toEqual(["pending", 0, null]);
    expect(store.released).toEqual([later.eventId]);
  });

  it("lets an authority's later events go once an earlier one is dead, which waits for a person", async () => {
    fakes.eda.mode = "unavailable";
    await service.queue(
      TENANT,
      [event("EG", { kind: "receive", dedupeKey: "receive:x:1", partner: null })],
      undefined,
    );
    for (let i = 0; i < TRACK_TRACE_MAX_ATTEMPTS; i += 1) {
      await service.drainTenant(TENANT);
      store.now += 7 * 60 * 60_000;
    }
    fakes.eda.mode = "accept";
    await service.queue(
      TENANT,
      [event("EG", { kind: "dispatch", dedupeKey: "dispatch:x:2" })],
      undefined,
    );
    expect(await service.drainTenant(TENANT)).toMatchObject({ claimed: 1, accepted: 1 });
    expect([...store.rows.values()].map((x) => [x.eventKind, x.status]).sort()).toEqual([
      ["dispatch", "accepted"],
      ["receive", "dead"],
    ]);
  });

  it("does not overwrite a row whose claim it lost", async () => {
    await service.queue(TENANT, [event("EG")], undefined);
    const realRecord = store.recordOutcome.bind(store);
    store.recordOutcome = async (t, id, _token, o) => realRecord(t, id, "0".repeat(32), o);
    expect(await service.drainTenant(TENANT)).toMatchObject({ claimed: 1, lost: 1 });
  });
});

describe("transport helpers", () => {
  it("classifies HTTP statuses", () => {
    expect([200, 202, 400, 401, 404, 408, 422, 429, 500, 503].map(classifyHttpStatus)).toEqual([
      "accepted",
      "accepted",
      "rejected",
      "rejected",
      "rejected",
      "retry",
      "rejected",
      "retry",
      "retry",
      "retry",
    ]);
  });

  it("reads the authority's messages and never echoes a credential into the envelope's text", () => {
    expect(messagesFromJson('{"errors":[{"code":"X","message":"m"}]}', "error")).toEqual([
      { level: "error", code: "X", message: "m" },
    ]);
    expect(messagesFromJson("not json", "error")).toEqual([]);
    expect(rsdEnvelope("<Op/>", "u&<", 'p"')).toContain(
      "<wsse:Username>u&amp;&lt;</wsse:Username>",
    );
  });
});

describe("console routes", () => {
  const principal = (
    role: string,
    userId: string | null = "33333333-3333-4333-8333-333333333333",
  ) => ({
    principalId: userId ?? "00000000-0000-0000-0000-000000000000",
    principalKind: userId === null ? "service_account" : "user",
    tenantId: TENANT,
    grantedScopes: [role],
  });

  function routes(audit: () => Promise<void> = async () => undefined) {
    const list = buildTrackTraceRoutes({
      store,
      transports: referenceTransports((url, init) => fetch(url, init)),
      principalRoles: (p) => ({
        primaryRole: (p as { grantedScopes: string[] } | null)?.grantedScopes[0] ?? "anonymous",
      }),
      roles: new Set(["qualified_person"]),
      audit,
    });
    const by = (op: string) => list.find((r) => r.route.operationId === op)!.handler;
    return {
      summary: by(TRACK_TRACE_OPERATIONS.summary),
      events: by(TRACK_TRACE_OPERATIONS.events),
      event: by(TRACK_TRACE_OPERATIONS.event),
      requeue: by(TRACK_TRACE_OPERATIONS.requeue),
    };
  }
  // The handler input the gateway builds, narrowed to what these routes read.
  const input = (
    p: unknown,
    params: Record<string, string> = {},
    query: Record<string, string> = {},
  ) => ({ principal: p, params, parsedBody: null, request: { id: "req", query } }) as never;

  it("refuses a role the deployment did not grant", async () => {
    const out = await routes().summary(input(principal("warehouse_clerk")));
    expect(out).toMatchObject({ status: 403 });
  });

  it("summarises every authority, connected or not, with its counts and whether its shape is published", async () => {
    await service.queue(TENANT, [event("EG")], undefined);
    const out = (await routes().summary(input(principal("qualified_person")))) as {
      status: number;
      body: {
        authorities: { authority: string; specification: string; counts: Record<string, number> }[];
      };
    };
    expect(out.status).toBe(200);
    expect(out.body.authorities.map((a) => [a.authority, a.specification])).toEqual([
      ["rsd", "unpublished"],
      ["tatmeen", "unpublished"],
      ["eda", "published"],
    ]);
    expect(out.body.authorities.find((a) => a.authority === "eda")!.counts["pending"]).toBe(1);
  });

  it("lists by status and refuses an unknown filter", async () => {
    fakes.eda.mode = "reject";
    await service.queue(TENANT, [event("EG")], undefined);
    await service.drainTenant(TENANT);
    const ok = (await routes().events(
      input(principal("qualified_person"), {}, { status: "rejected" }),
    )) as { body: { data: { messages: unknown[]; requeueable: boolean }[] } };
    expect(ok.body.data).toHaveLength(1);
    expect(ok.body.data[0]!.requeueable).toBe(true);
    expect(
      await routes().events(input(principal("qualified_person"), {}, { status: "lost" })),
    ).toMatchObject({ status: 400, body: { error: "track_trace_filter_invalid" } });
  });

  it("queues a rejected event again, recorded first, and refuses a pending one or a credential naming nobody", async () => {
    fakes.eda.mode = "reject";
    await service.queue(TENANT, [event("EG")], undefined);
    await service.drainTenant(TENANT);
    const id = [...store.rows.keys()][0]!;
    const audited: unknown[] = [];
    const r = routes(async () => {
      audited.push(1);
    });
    expect(await r.requeue(input(principal("qualified_person", null), { id }))).toMatchObject({
      status: 403,
      body: { error: "principal_names_no_person" },
    });
    expect(await r.requeue(input(principal("qualified_person"), { id }))).toMatchObject({
      status: 200,
      body: { status: "pending" },
    });
    expect(audited).toHaveLength(1);
    expect(await r.requeue(input(principal("qualified_person"), { id }))).toMatchObject({
      status: 409,
      body: { error: "track_trace_event_not_requeueable" },
    });
    fakes.eda.mode = "accept";
    expect(await service.drainTenant(TENANT)).toMatchObject({ accepted: 1 });
  });

  it("refuses to queue again when the act cannot be recorded, and never requeues an unencodable event", async () => {
    fakes.eda.mode = "reject";
    await service.queue(TENANT, [event("EG")], undefined);
    await service.drainTenant(TENANT);
    const id = [...store.rows.keys()][0]!;
    const failing = routes(async () => {
      throw new Error("audit down");
    });
    expect(await failing.requeue(input(principal("qualified_person"), { id }))).toMatchObject({
      status: 503,
    });
    expect(store.rows.get(id)!.status).toBe("rejected");
    await service.queue(TENANT, [event("AE", { partner: null })], undefined);
    const bad = [...store.rows.values()].find((x) => x.contentType === UNENCODABLE_CONTENT_TYPE)!;
    expect(
      await routes().requeue(input(principal("qualified_person"), { id: bad.eventId })),
    ).toMatchObject({ status: 409, body: { error: "track_trace_event_unencodable" } });
  });

  it("shows the payload on a single read and refuses an unknown id", async () => {
    await service.queue(TENANT, [event("EG")], undefined);
    const id = [...store.rows.keys()][0]!;
    const one = (await routes().event(input(principal("qualified_person"), { id }))) as {
      body: { payload: string };
    };
    expect(one.body.payload).toContain("EPCISDocument");
    expect(
      await routes().event(input(principal("qualified_person"), { id: `tte_${"f".repeat(32)}` })),
    ).toMatchObject({ status: 404 });
  });
});
