import { describe, expect, it } from "vitest";
import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import {
  INCIDENT_COLUMN_NAMES,
  POSTMORTEM_COLUMN_NAMES,
  PersistentIncidentEngine,
  PostgresIncidentStore,
  PostgresPostmortemStore,
} from "@crossengin/incident-response-runtime-pg";
import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";

import {
  INCIDENT_COMMUNICATION_ATTESTED_OPERATION,
  INCIDENT_DECLARED_OPERATION,
  INCIDENT_REFUSED_OPERATION,
  INCIDENT_ROUTE_OPERATIONS as OP,
  INCIDENT_TRANSITIONED_OPERATION,
  buildIncidentRoutes,
  decodeIncidentCursor,
  type IncidentAuditEvent,
  type IncidentRoutesContext,
} from "./incident-routes.js";

const ALICE = "00000000-0000-4000-8000-0000000000a1";
const BOB = "00000000-0000-4000-8000-0000000000b2";
const CAROL = "00000000-0000-4000-8000-0000000000c3";
const AT = "2026-11-02T10:00:00.000Z";

/**
 * `meta.incidents` and `meta.incident_postmortems` in memory, behind the statements the real stores
 * issue — so these tests run the real `PersistentIncidentEngine`, both stores and the executor, and
 * only the database is a fake. It answers by statement shape and **throws** on anything else, so a
 * statement it does not model fails loudly rather than answering an empty result (ADR-0350).
 */
function memoryDb(): {
  conn: PgConnection;
  incidents: Map<string, Record<string, unknown>>;
  pms: Map<string, Record<string, unknown>>;
} {
  const incidents = new Map<string, Record<string, unknown>>();
  const pms = new Map<string, Record<string, unknown>>();
  const rowOf = (cols: readonly string[], params: readonly unknown[]): Record<string, unknown> => {
    const row: Record<string, unknown> = {};
    cols.forEach((c, i) => {
      row[c] = params[i];
    });
    return row;
  };
  const ok = (rows: Record<string, unknown>[] = [], rowCount = rows.length): PgQueryResult =>
    ({
      rows,
      rowCount,
    }) as PgQueryResult;
  const query = async (sql: string, params: readonly unknown[] = []): Promise<PgQueryResult> => {
    assertBindArity(sql, params);
    const s = sql.replace(/\s+/g, " ");
    if (s.startsWith("SELECT COALESCE(MAX(sequence_number)")) {
      const year = params[0];
      const max = Math.max(
        0,
        ...[...incidents.values()]
          .filter((r) => r["year"] === year)
          .map((r) => Number(r["sequence_number"])),
      );
      return ok([{ next: String(max + 1) }]);
    }
    if (s.startsWith("INSERT INTO meta.incidents")) {
      const row = rowOf(INCIDENT_COLUMN_NAMES, params);
      incidents.set(String(row["incident_id"]), row);
      return ok([], 1);
    }
    if (s.startsWith("UPDATE meta.incidents")) {
      const row = rowOf(INCIDENT_COLUMN_NAMES, params);
      const id = String(row["incident_id"]);
      const current = incidents.get(id);
      const expected = params[INCIDENT_COLUMN_NAMES.length];
      if (current === undefined || current["revision"] !== expected) return ok([], 0);
      incidents.set(id, row);
      return ok([], 1);
    }
    if (s.includes("FROM meta.incidents WHERE incident_id = $1")) {
      const row = incidents.get(String(params[0]));
      return ok(row === undefined ? [] : [row]);
    }
    if (s.includes("FROM meta.incidents WHERE ($1::text IS NULL OR status = $1)")) {
      const [status, severity, afterAt, afterId, limit] = params as [
        string | null,
        string | null,
        string | null,
        string | null,
        number,
      ];
      const rows = [...incidents.values()]
        .filter((r) => status === null || r["status"] === status)
        .filter((r) => severity === null || r["severity"] === severity)
        .sort(
          (a, b) =>
            String(b["declared_at"]).localeCompare(String(a["declared_at"])) ||
            String(b["incident_id"]).localeCompare(String(a["incident_id"])),
        )
        .filter(
          (r) =>
            afterAt === null ||
            String(r["declared_at"]) < afterAt ||
            (String(r["declared_at"]) === afterAt && String(r["incident_id"]) < String(afterId)),
        );
      return ok(rows.slice(0, limit));
    }
    if (s.startsWith("SELECT COALESCE(MAX(split_part(postmortem_id")) {
      const prefix = String(params[0]).replace("%", "");
      const max = Math.max(
        0,
        ...[...pms.keys()].filter((k) => k.startsWith(prefix)).map((k) => Number(k.split("-")[2])),
      );
      return ok([{ next: String(max + 1) }]);
    }
    if (s.startsWith("INSERT INTO meta.incident_postmortems")) {
      const row = rowOf(POSTMORTEM_COLUMN_NAMES, params);
      pms.set(String(row["postmortem_id"]), row);
      return ok([], 1);
    }
    if (s.startsWith("UPDATE meta.incident_postmortems")) {
      const row = rowOf(POSTMORTEM_COLUMN_NAMES, params);
      const id = String(row["postmortem_id"]);
      const current = pms.get(id);
      if (current === undefined || current["revision"] !== params[POSTMORTEM_COLUMN_NAMES.length])
        return ok([], 0);
      pms.set(id, row);
      return ok([], 1);
    }
    if (s.includes("FROM meta.incident_postmortems WHERE postmortem_id = $1")) {
      const row = pms.get(String(params[0]));
      return ok(row === undefined ? [] : [row]);
    }
    if (s.includes("FROM meta.incident_postmortems WHERE incident_id = $1")) {
      return ok([...pms.values()].filter((r) => r["incident_id"] === params[0]));
    }
    throw new Error(`memoryDb does not model: ${s.slice(0, 120)}`);
  };
  const conn: PgConnection = {
    query: query as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_key: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, incidents, pms };
}

interface Harness {
  readonly ctx: IncidentRoutesContext;
  readonly events: IncidentAuditEvent[];
  readonly db: ReturnType<typeof memoryDb>;
  call(
    op: string,
    who: ResolvedPrincipal | null,
    params?: Record<string, string>,
    body?: Record<string, unknown> | null,
    query?: Record<string, string>,
  ): Promise<HandlerOutput>;
}

function harness(
  opts: { readonly auditFails?: boolean; readonly roles?: readonly string[] } = {},
): Harness {
  const db = memoryDb();
  const events: IncidentAuditEvent[] = [];
  const store = new PostgresIncidentStore(db.conn);
  let tick = 0;
  const ctx: IncidentRoutesContext = {
    engine: new PersistentIncidentEngine({ conn: db.conn, store }),
    store,
    postmortems: new PostgresPostmortemStore(db.conn),
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
    roles: new Set(opts.roles ?? ["incident_manager"]),
    audit: async (e) => {
      if (opts.auditFails === true) throw new Error("emitter down");
      events.push(e);
    },
    // A clock that advances, so the timeline's instants are ordered the way a live run's are.
    clock: () => new Date(Date.parse(AT) + 60_000 * tick++),
  };
  const routes = buildIncidentRoutes(ctx);
  const handler = (op: string): Handler => {
    const found = routes.find((r) => r.route.operationId === op);
    if (found === undefined) throw new Error(`no route ${op}`);
    return found.handler;
  };
  return {
    ctx,
    events,
    db,
    call: async (op, who, params = {}, body = null, query = {}) =>
      Promise.resolve(
        handler(op)({
          principal: who,
          params,
          parsedBody: body,
          request: { query },
        } as unknown as HandlerInput),
      ),
  };
}

function person(id: string, role = "incident_manager"): ResolvedPrincipal {
  return {
    principalId: id,
    tenantId: "00000000-0000-4000-8000-000000000001",
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [role],
    mfaProofAgeSeconds: null,
    resolvedAt: AT,
  };
}

function bodyOf(out: HandlerOutput): Record<string, unknown> {
  if (out.kind !== "json") throw new Error("not json");
  return out.body as Record<string, unknown>;
}

function revisionOf(out: HandlerOutput): number {
  return Number(bodyOf(out)["revision"]);
}

async function declare(h: Harness, severity: string): Promise<{ id: string; revision: number }> {
  const out = await h.call(
    OP.declare,
    person(ALICE),
    {},
    {
      title: "Checkout failing",
      severity,
      category: "availability",
      detail: "5xx on checkout",
    },
  );
  expect(out.status).toBe(201);
  const incident = bodyOf(out)["incident"] as { id: string };
  return { id: incident.id, revision: revisionOf(out) };
}

const SEV1_ROLES = [
  "incident_commander",
  "scribe",
  "comms_lead",
  "technical_lead",
  "executive_sponsor",
] as const;

async function assignAll(
  h: Harness,
  id: string,
  revision: number,
  roles: readonly string[],
): Promise<number> {
  let rev = revision;
  for (const role of roles) {
    const out = await h.call(
      OP.assignRole,
      person(ALICE),
      { id },
      { revision: rev, role, userId: `holder-${role}` },
    );
    expect(out.status).toBe(200);
    rev = revisionOf(out);
  }
  return rev;
}

async function transition(
  h: Harness,
  id: string,
  revision: number,
  to: string,
  extra: Record<string, unknown> = {},
): Promise<HandlerOutput> {
  return h.call(OP.transition, person(ALICE), { id }, { revision, to, ...extra });
}

const POSTMORTEM_BODY = {
  title: "Checkout failing",
  summary: "Checkout returned 5xx for 20 minutes.",
  rootCause: "A pool exhausted under a retry storm.",
  detection: "Burn-rate alert.",
  response: "Raised the pool and added a breaker.",
  impact: "Three tenants could not check out.",
  whatWentWrong: ["retries were unbounded"],
  lessonsLearned: ["bound every retry"],
  timelineSummary: "10:00 declared, 10:20 mitigated.",
  confidentialityClass: "internal_only",
  blamelessAttested: true,
  actionItems: [
    {
      id: "ai-2026-0001",
      title: "Bound retries",
      description: "Cap retries in the checkout client",
      owner: "sre",
      priority: "high",
      status: "open",
      createdAt: AT,
      dueAt: "2026-12-01T00:00:00.000Z",
    },
  ],
};

describe("authorisation", () => {
  it("401s nobody, 403s a role outside the grant, and 403s a write by a credential naming no person", async () => {
    const h = harness();
    expect((await h.call(OP.list, null)).status).toBe(401);
    const stranger = await h.call(OP.list, person(ALICE, "erp_admin"));
    expect(stranger.status).toBe(403);
    expect(bodyOf(stranger)["error"]).toBe("forbidden");
    const service = { ...person(ALICE), principalKind: "service_account" as const };
    const out = await h.call(
      OP.declare,
      service,
      {},
      { title: "t", severity: "sev3", category: "availability", detail: "d" },
    );
    expect(out.status).toBe(403);
    expect(bodyOf(out)["error"]).toBe("principal_names_no_person");
    expect(h.events).toEqual([]);
  });

  it("refuses to build with no role, since every request would be refused", () => {
    expect(() => harness({ roles: [] })).toThrow(/--incident-role/);
  });
});

describe("a sev3 from declaration to closed", () => {
  it("walks triaged -> mitigating -> resolved -> closed, recording each act before it lands", async () => {
    const h = harness();
    const { id, revision } = await declare(h, "sev3");
    expect(h.events[0]).toMatchObject({
      operation: INCIDENT_DECLARED_OPERATION,
      incidentId: null,
      principalId: ALICE,
    });
    let rev = await assignAll(h, id, revision, ["incident_commander", "scribe", "comms_lead"]);
    for (const to of ["triaged", "mitigating", "resolved"]) {
      const out = await transition(h, id, rev, to);
      expect(out.status, to).toBe(200);
      rev = revisionOf(out);
    }
    const blocked = await transition(h, id, rev, "closed");
    expect(blocked.status).toBe(422);
    expect(bodyOf(blocked)["error"]).toBe("transition_blocked");
    expect(String(bodyOf(blocked)["blockers"])).toContain("rootCause");
    const closed = await transition(h, id, rev, "closed", { rootCause: "pool exhausted" });
    expect(closed.status).toBe(200);
    expect((bodyOf(closed)["incident"] as { status: string }).status).toBe("closed");
    const transitions = h.events.filter((e) => e.operation === INCIDENT_TRANSITIONED_OPERATION);
    expect(transitions.map((e) => e.detail["to"])).toEqual([
      "triaged",
      "mitigating",
      "resolved",
      "closed",
    ]);
    expect(transitions.every((e) => e.incidentId === id)).toBe(true);
  });

  it("answers an illegal edge 409 naming the legal ones, and records nothing for it", async () => {
    const h = harness();
    const { id, revision } = await declare(h, "sev3");
    const before = h.events.length;
    const out = await transition(h, id, revision, "resolved");
    expect(out.status).toBe(409);
    expect(bodyOf(out)).toMatchObject({
      error: "illegal_transition",
      allowed: ["triaged", "cancelled"],
    });
    expect(h.events.length).toBe(before);
  });
});

describe("a sev1 needs its attestation and a published postmortem", () => {
  it("refuses triage until external communication is attested, then closes on a published postmortem only", async () => {
    const h = harness();
    const { id, revision } = await declare(h, "sev1");
    let rev = await assignAll(h, id, revision, SEV1_ROLES);
    const unattested = await transition(h, id, rev, "triaged");
    expect(unattested.status).toBe(422);
    expect(String(bodyOf(unattested)["blockers"])).toContain("publiclyVisible");

    const attested = await h.call(
      OP.attestCommunication,
      person(BOB),
      { id },
      { revision: rev, reference: "https://status.example.test/1" },
    );
    expect(attested.status).toBe(200);
    const incident = bodyOf(attested)["incident"] as {
      publiclyVisible: boolean;
      externalCommunication: { attestedBy: string };
    };
    expect(incident.publiclyVisible).toBe(true);
    // The attester is the credential, and the body had no field for it.
    expect(incident.externalCommunication.attestedBy).toBe(BOB);
    expect(h.events.at(-1)).toMatchObject({
      operation: INCIDENT_COMMUNICATION_ATTESTED_OPERATION,
      principalId: BOB,
    });
    rev = revisionOf(attested);
    const again = await h.call(
      OP.attestCommunication,
      person(CAROL),
      { id },
      { revision: rev, reference: "TICKET-2" },
    );
    expect(again.status).toBe(409);
    expect(bodyOf(again)["error"]).toBe("already_attested");

    for (const to of ["triaged", "mitigating", "resolved"]) {
      const out = await transition(h, id, rev, to);
      expect(out.status, to).toBe(200);
      rev = revisionOf(out);
    }
    const noPm = await transition(h, id, rev, "closed", { rootCause: "x" });
    expect(noPm.status).toBe(422);
    expect(String(bodyOf(noPm)["blockers"])).toContain("postmortemId");

    const drafted = await h.call(OP.draftPostmortem, person(ALICE), { id }, POSTMORTEM_BODY);
    expect(drafted.status).toBe(201);
    const pm = bodyOf(drafted)["postmortem"] as {
      id: string;
      severity: string;
      authorUserId: string;
    };
    expect(pm.id).toBe("PM-2026-0001");
    expect(pm.severity).toBe("sev1");
    expect(pm.authorUserId).toBe(ALICE);
    let pmRev = revisionOf(drafted);

    const attach = await h.call(
      OP.attachPostmortem,
      person(ALICE),
      { id },
      { revision: rev, postmortemId: pm.id },
    );
    expect(attach.status).toBe(200);
    rev = revisionOf(attach);
    const draftClose = await transition(h, id, rev, "closed", { rootCause: "x" });
    expect(draftClose.status).toBe(422);
    expect(bodyOf(draftClose)["error"]).toBe("postmortem_unpublished");

    const toReview = await h.call(
      OP.transitionPostmortem,
      person(ALICE),
      { id, postmortemId: pm.id },
      { revision: pmRev, to: "review" },
    );
    expect(toReview.status).toBe(200);
    pmRev = revisionOf(toReview);
    const selfReview = await h.call(
      OP.reviewPostmortem,
      person(ALICE),
      { id, postmortemId: pm.id },
      { revision: pmRev },
    );
    expect(selfReview.status).toBe(403);
    expect(bodyOf(selfReview)["error"]).toBe("author_cannot_review");
    for (const reviewer of [BOB, CAROL]) {
      const out = await h.call(
        OP.reviewPostmortem,
        person(reviewer),
        { id, postmortemId: pm.id },
        { revision: pmRev },
      );
      expect(out.status).toBe(200);
      pmRev = revisionOf(out);
    }
    const published = await h.call(
      OP.transitionPostmortem,
      person(BOB),
      { id, postmortemId: pm.id },
      { revision: pmRev, to: "published" },
    );
    expect(published.status).toBe(200);

    const closed = await transition(h, id, rev, "closed", { rootCause: "pool exhausted" });
    expect(closed.status).toBe(200);
    expect(
      (bodyOf(closed)["incident"] as { status: string; postmortemId: string }).postmortemId,
    ).toBe(pm.id);
  });

  it("refuses to publish a postmortem with fewer than two reviewers", async () => {
    const h = harness();
    const { id } = await declare(h, "sev3");
    const drafted = await h.call(OP.draftPostmortem, person(ALICE), { id }, POSTMORTEM_BODY);
    const pm = bodyOf(drafted)["postmortem"] as { id: string };
    const review = await h.call(
      OP.transitionPostmortem,
      person(ALICE),
      { id, postmortemId: pm.id },
      { revision: 1, to: "review" },
    );
    const one = await h.call(
      OP.reviewPostmortem,
      person(BOB),
      { id, postmortemId: pm.id },
      { revision: revisionOf(review) },
    );
    const out = await h.call(
      OP.transitionPostmortem,
      person(BOB),
      { id, postmortemId: pm.id },
      { revision: revisionOf(one), to: "published" },
    );
    expect(out.status).toBe(422);
    expect(bodyOf(out)["error"]).toBe("contract_refused");
  });

  it("refuses to attach a postmortem that does not exist or belongs to another incident", async () => {
    const h = harness();
    const a = await declare(h, "sev2");
    const b = await declare(h, "sev2");
    const missing = await h.call(
      OP.attachPostmortem,
      person(ALICE),
      { id: a.id },
      { revision: a.revision, postmortemId: "PM-2026-0099" },
    );
    expect(missing.status).toBe(404);
    const drafted = await h.call(OP.draftPostmortem, person(ALICE), { id: b.id }, POSTMORTEM_BODY);
    const pmId = (bodyOf(drafted)["postmortem"] as { id: string }).id;
    const other = await h.call(
      OP.attachPostmortem,
      person(ALICE),
      { id: a.id },
      { revision: a.revision, postmortemId: pmId },
    );
    expect(other.status).toBe(409);
    expect(bodyOf(other)["error"]).toBe("postmortem_of_another_incident");
  });
});

describe("concurrency and the record", () => {
  it("answers a stale revision 409 before recording anything", async () => {
    const h = harness();
    const { id, revision } = await declare(h, "sev3");
    await h.call(
      OP.note,
      person(ALICE),
      { id },
      { revision, kind: "observation", message: "first" },
    );
    const before = h.events.length;
    const stale = await h.call(
      OP.note,
      person(BOB),
      { id },
      { revision, kind: "observation", message: "second" },
    );
    expect(stale.status).toBe(409);
    expect(bodyOf(stale)["error"]).toBe("revision_conflict");
    expect(h.events.length).toBe(before);
  });

  it("records a refusal row when a write it recorded is overtaken at the store", async () => {
    const h = harness();
    const { id, revision } = await declare(h, "sev3");
    // Another writer advances the row between prepare and commit: the audit callback is that window.
    const ctx = h.ctx;
    let raced = false;
    const racing: IncidentRoutesContext = {
      ...ctx,
      audit: async (e) => {
        await ctx.audit(e);
        if (!raced && e.operation !== INCIDENT_REFUSED_OPERATION) {
          raced = true;
          const row = h.db.incidents.get(id);
          if (row !== undefined) row["revision"] = Number(row["revision"]) + 1;
        }
      },
    };
    const note = buildIncidentRoutes(racing).find((r) => r.route.operationId === OP.note);
    const out = await Promise.resolve(
      note!.handler({
        principal: person(ALICE),
        params: { id },
        parsedBody: { revision, kind: "observation", message: "m" },
        request: { query: {} },
      } as unknown as HandlerInput),
    );
    expect(out.status).toBe(409);
    expect(h.events.at(-1)).toMatchObject({
      operation: INCIDENT_REFUSED_OPERATION,
      detail: { refusal: "revision_conflict" },
    });
  });

  it("503s an act it cannot record and writes nothing", async () => {
    const h = harness({ auditFails: true });
    const out = await h.call(
      OP.declare,
      person(ALICE),
      {},
      { title: "t", severity: "sev3", category: "availability", detail: "d" },
    );
    expect(out.status).toBe(503);
    expect(h.db.incidents.size).toBe(0);
  });

  it("refuses a declaration the contract refuses without recording it", async () => {
    const h = harness();
    const out = await h.call(
      OP.declare,
      person(ALICE),
      {},
      {
        title: "t",
        severity: "sev3",
        category: "availability",
        detail: "d",
        breachDataClasses: ["pii"],
      },
    );
    expect(out.status).toBe(422);
    expect(h.events).toEqual([]);
  });
});

describe("list and get", () => {
  it("pages newest-first with a cursor it can read back, filters by status, and refuses what it cannot", async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) await declare(h, "sev3");
    const first = await h.call(OP.list, person(ALICE), {}, null, { limit: "2" });
    const page = bodyOf(first) as {
      data: { incident: { id: string } }[];
      page: { nextCursor: string | null };
    };
    expect(page.data.map((d) => d.incident.id)).toEqual(["INC-2026-0003", "INC-2026-0002"]);
    expect(page.page.nextCursor).not.toBeNull();
    expect(decodeIncidentCursor(page.page.nextCursor!)).toEqual({
      declaredAt: expect.any(String),
      incidentId: "INC-2026-0002",
    });
    const second = bodyOf(
      await h.call(OP.list, person(ALICE), {}, null, { limit: "2", cursor: page.page.nextCursor! }),
    ) as typeof page;
    expect(second.data.map((d) => d.incident.id)).toEqual(["INC-2026-0001"]);
    expect(second.page.nextCursor).toBeNull();
    expect((await h.call(OP.list, person(ALICE), {}, null, { status: "bogus" })).status).toBe(400);
    expect((await h.call(OP.list, person(ALICE), {}, null, { severity: "P1" })).status).toBe(400);
    expect((await h.call(OP.list, person(ALICE), {}, null, { cursor: "garbage" })).status).toBe(
      400,
    );
    expect((await h.call(OP.list, person(ALICE), {}, null, { limit: "abc" })).status).toBe(400);
    const declaredOnly = bodyOf(
      await h.call(OP.list, person(ALICE), {}, null, { status: "closed" }),
    ) as typeof page;
    expect(declaredOnly.data).toEqual([]);
  });

  it("lists an unreadable incident beside the page rather than dropping it", async () => {
    const h = harness();
    await declare(h, "sev3");
    const { id } = await declare(h, "sev3");
    const row = h.db.incidents.get(id);
    if (row !== undefined) row["publicly_visible"] = true;
    const out = bodyOf(await h.call(OP.list, person(ALICE))) as {
      data: unknown[];
      unreadable: { identity: string }[];
    };
    expect(out.data).toHaveLength(1);
    expect(out.unreadable.map((u) => u.identity)).toEqual([id]);
  });

  it("names that row on read and on write, without a stored value and without recording a write", async () => {
    const h = harness();
    const { id } = await declare(h, "sev3");
    const row = h.db.incidents.get(id);
    if (row !== undefined) row["publicly_visible"] = true;
    const before = h.events.length;
    for (const out of [
      await h.call(OP.get, person(ALICE), { id }),
      await h.call(
        OP.note,
        person(ALICE),
        { id },
        { revision: 1, kind: "observation", message: "m" },
      ),
    ]) {
      expect(out.status).toBe(500);
      const body = bodyOf(out) as { error: string; detail: string };
      expect(body.error).toBe("incident_unreadable");
      expect(body.detail).toContain("externalCommunication");
    }
    // A refusal of the stored row, not of the change: nothing was attempted, so nothing recorded.
    expect(h.events.length).toBe(before);
  });

  it("answers a record with its legal next statuses and what blocks each", async () => {
    const h = harness();
    const { id } = await declare(h, "sev1");
    const out = bodyOf(await h.call(OP.get, person(ALICE), { id })) as {
      allowedTransitions: string[];
      transitionBlockers: Record<string, string[]>;
      postmortemRequired: boolean;
    };
    expect(out.allowedTransitions).toEqual(["triaged", "cancelled"]);
    expect(out.transitionBlockers["cancelled"]?.join(" ")).toContain("cancelledReason");
    expect(out.transitionBlockers["triaged"]?.join(" ")).toContain("publiclyVisible");
    expect(out.postmortemRequired).toBe(true);
    expect((await h.call(OP.get, person(ALICE), { id: "INC-2026-0999" })).status).toBe(404);
  });
});

describe("roles", () => {
  it("hands a held role off only with a reason", async () => {
    const h = harness();
    const { id, revision } = await declare(h, "sev3");
    const rev = await assignAll(h, id, revision, ["incident_commander"]);
    const noReason = await h.call(
      OP.assignRole,
      person(ALICE),
      { id },
      { revision: rev, role: "incident_commander", userId: "next" },
    );
    expect(noReason.status).toBe(422);
    const handoff = await h.call(
      OP.assignRole,
      person(ALICE),
      { id },
      { revision: rev, role: "incident_commander", userId: "next", reason: "shift change" },
    );
    expect(handoff.status).toBe(200);
    expect(h.events.at(-1)?.operation).toBe("platform.incident_role_handed_off");
  });
});
