import { describe, expect, it } from "vitest";
import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerInput } from "@crossengin/api-gateway-runtime";
import type { PgConnection, RowRead } from "@crossengin/kernel-pg";
import { PostgresLifecycleEventStore } from "@crossengin/tenant-lifecycle-pg";

import { tenantWideErasureHonours, tenantWideErasureRefusal } from "@crossengin/tenant-lifecycle";
import {
  DELETABLE_TOMBSTONE_KINDS,
  ROUTE_TOMBSTONE_KINDS,
  DeleteTenantInputSchema,
  TENANT_DELETED_OPERATION,
  TENANT_DELETE_REFUSED_OPERATION,
  TENANT_TOMBSTONES_READ_OPERATION,
  buildTenantDeletionRoutes,
  lifecycleReceipt,
  newTombstoneId,
  tombstoneReceipt,
  type ApprovingRequestLike,
  type DeletionOutcomeLike,
  type StoredTombstoneLike,
  type TenantDeletionEvent,
  type TenantDeletionRoutesContext,
} from "./tenant-deletion-routes.js";

const TENANT = "3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8";
const CALLER = "11111111-1111-1111-1111-111111111111";
const APPROVER = "22222222-2222-2222-2222-222222222222";
const AT = "2026-10-03T13:00:00.000Z";
const TOMB = "tomb_aaaabbbbccccdddd";
const HASH = "f".repeat(64);
const REQ = "dreq_abcdefgh1234";

/** A v4 declaration: typed per-entity relations, so it names the schema they are in (ADR-0351). */
const RECORD_STORAGE: NonNullable<StoredTombstoneLike["record"]["recordStorage"]> = {
  model: "typed_tables",
  schema: "clinic",
  relationCount: 54,
};

/**
 * Everything beyond the digests a v4 receipt's holder needs to recompute `contentManifestSha256`.
 *
 * A named list rather than five loose assertions, because the receipt has fallen behind the signed
 * bytes at every previous tag and each time it was one field nobody had written down.
 */
const V4_RECEIPT_FIELDS = [
  "proofVersion",
  "capabilityDeclaration",
  "retainedObligations",
  "retainedDataReference",
  "recordStorage",
] as const;

function principal(over: Partial<ResolvedPrincipal> = {}): ResolvedPrincipal {
  return {
    principalId: CALLER,
    tenantId: null,
    principalKind: "user",
    authScheme: "api_key_header",
    grantedScopes: [],
    mfaProofAgeSeconds: null,
    resolvedAt: AT,
    ...over,
  };
}

function storedOf(over: Partial<StoredTombstoneLike["record"]> = {}): StoredTombstoneLike {
  return {
    record: {
      id: TOMB,
      kind: "tenant_deletion",
      tenantId: TENANT,
      deletedAt: AT,
      scope: { schemas: ["t_abc"], tables: ["t_abc.invoice"], rowCount: 26 },
      contentManifestSha256: "a".repeat(64),
      proofSha256: "b".repeat(64),
      anchors: [{ kind: "internal_audit_log", reference: HASH }],
      ...over,
    },
    attestations: [
      { subsystem: "tenant_schema", outcome: "erased", attestedBy: "pipeline", attestedAt: AT },
    ],
    chainEntryHash: HASH,
    chainSequenceNumber: 42,
  };
}

const OK_OUTCOME: DeletionOutcomeLike = {
  ok: true,
  stored: storedOf(),
  erased: {
    schema: "t_abc",
    tables: ["t_abc.invoice"],
    rowCount: 26,
    storageBytes: 65536,
    alreadyAbsent: false,
  },
  // The second performed subsystem (ADR-0329): the tenant's rows in the platform's own shared
  // `meta` tables. Reported separately rather than summed into `erased`, because the two are
  // different claims over different scopes and the tombstone carries them as two attestations.
  erasedSharedTables: {
    schema: "meta",
    tables: ["meta.operate_entity_records", "meta.events"],
    rowCount: 8,
    storageBytes: 4096,
    examinedTables: ["meta.operate_entity_records", "meta.events", "meta.operate_sequences"],
    retainedTables: ["meta.audit_log", "meta.tenant_tombstones", "meta.invoices"],
    // ADR-0330: what is lawfully still there, and why. No count — a figure on the retained side
    // could be read as part of the erasure.
    statutoryRetained: {
      obligations: ["tax_records_7y"],
      dataReference: "meta.invoices; meta.tenant_credits",
    },
  },
  // `transitionLegal: false` is the honest value here and not a broken fixture: this route deletes
  // straight from `active`, and `active -> deleted` is not in `TENANT_LIFECYCLE_TRANSITIONS` —
  // ADR-0334 moved the tenant to `pending_deletion` on the asynchronous route's verify only.
  lifecycleEvent: {
    id: "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
    fromState: "active",
    toState: "deleted",
    transitionLegal: false,
  },
};

const EVENT_ID = "4f1e2d3c-5b6a-4978-8a9b-0c1d2e3f4a5b";

/** A connection that records each statement and can be told to refuse every one. */
function recordingPg(throws = false): {
  readonly conn: PgConnection;
  readonly statements: Array<{ sql: string; params: readonly unknown[] }>;
} {
  const statements: Array<{ sql: string; params: readonly unknown[] }> = [];
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]) => {
      statements.push({ sql, params: params ?? [] });
      if (throws) throw new Error("relation does not exist");
      return { rows: [], rowCount: 1 };
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, statements };
}

interface Harness {
  readonly ctx: TenantDeletionRoutesContext;
  readonly events: TenantDeletionEvent[];
  readonly deleteCalls: Array<Record<string, unknown>>;
  readonly retireCalls: string[];
  readonly requestMoves: Array<{ to: string; fields: Record<string, unknown> }>;
}

/** The verified request a deletion executes under: its verifier is the approver (H-05). */
function approvingOf(over: Partial<ApprovingRequestLike> = {}): ApprovingRequestLike {
  return {
    id: REQ,
    tenantId: TENANT,
    status: "verified",
    verifiedBy: APPROVER,
    verifiedAt: "2026-09-01T13:00:00.000Z",
    deadlineAt: "2026-10-31T13:00:00.000Z",
    ...over,
  };
}

function harness(
  over: Partial<TenantDeletionRoutesContext> = {},
  behaviour: {
    readonly outcome?: DeletionOutcomeLike;
    readonly deleteThrows?: unknown;
    readonly retireThrows?: boolean;
    readonly retires?: boolean;
    readonly listThrows?: boolean;
    readonly listUnreadable?: readonly {
      readonly identity: string | null;
      readonly detail: string;
    }[];
    readonly recordThrows?: boolean;
    readonly request?: ApprovingRequestLike | null;
    readonly requestReadThrows?: boolean;
    readonly claimReturnsNull?: boolean;
    readonly rejectReturnsNull?: boolean;
    readonly releaseThrows?: boolean;
  } = {},
): Harness {
  const events: TenantDeletionEvent[] = [];
  const deleteCalls: Array<Record<string, unknown>> = [];
  const retireCalls: string[] = [];
  const requestMoves: Array<{ to: string; fields: Record<string, unknown> }> = [];
  const ctx: TenantDeletionRoutesContext = {
    requests: {
      read: async (): Promise<ApprovingRequestLike | null> => {
        if (behaviour.requestReadThrows === true) throw new Error("row no longer parses");
        return behaviour.request === undefined ? approvingOf() : behaviour.request;
      },
      transition: async (_id, to, fields): Promise<ApprovingRequestLike | null> => {
        requestMoves.push({ to, fields: { ...fields } });
        if (to === "in_progress" && behaviour.claimReturnsNull === true) return null;
        if (to === "rejected" && behaviour.rejectReturnsNull === true) return null;
        if (to === "verified" && behaviour.releaseThrows === true)
          throw new Error("release refused");
        return approvingOf({ status: to });
      },
    },
    deleter: {
      delete: async (input): Promise<DeletionOutcomeLike> => {
        deleteCalls.push({ ...input });
        if (behaviour.deleteThrows !== undefined) throw behaviour.deleteThrows;
        return behaviour.outcome ?? OK_OUTCOME;
      },
      retire: async (tenantId): Promise<boolean> => {
        retireCalls.push(tenantId);
        if (behaviour.retireThrows === true) throw new Error("retire exploded");
        return behaviour.retires ?? true;
      },
      tombstonesFor: async (): Promise<RowRead<StoredTombstoneLike>> => {
        // Still throws when asked to: the 503 arm survives as the backstop for a failure of the
        // read itself, which is a different condition from a row the contract refuses.
        if (behaviour.listThrows === true) throw new Error("the read itself failed");
        return { records: [storedOf()], unreadable: behaviour.listUnreadable ?? [] };
      },
    },
    principalRoles: (p) => ({
      primaryRole: p === null ? "anonymous" : "platform_admin",
      secondaryRoles: [],
    }),
    deleteRoles: new Set(["platform_admin"]),
    recordAction: async (event): Promise<void> => {
      if (behaviour.recordThrows === true) throw new Error("audit unreachable");
      events.push(event);
    },
    newTombstoneId: () => TOMB,
    clock: () => new Date(AT),
    ...over,
  };
  return { ctx, events, deleteCalls, retireCalls, requestMoves };
}

const DELETE = "platform.tenants.delete";
const LIST = "platform.tenants.tombstones";
const BODY = { confirmTenantId: TENANT, relatedDeletionRequestId: REQ };

function handlerFor(ctx: TenantDeletionRoutesContext, op: string): Handler {
  const found = buildTenantDeletionRoutes(ctx).find((r) => r.route.operationId === op);
  if (found === undefined) throw new Error(`no route for ${op}`);
  return found.handler;
}

async function call(
  ctx: TenantDeletionRoutesContext,
  op: string,
  over: Partial<HandlerInput> = {},
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const out = await handlerFor(
    ctx,
    op,
  )({
    request: {} as HandlerInput["request"],
    route: {} as HandlerInput["route"],
    principal: principal(),
    params: { id: TENANT },
    parsedBody: null,
    ...over,
  });
  if (out.kind !== "json") throw new Error(`expected json, got ${out.kind}`);
  return { status: out.status, body: out.body as Record<string, unknown> };
}

describe("the route declarations", () => {
  it("are a POST delete and a GET tombstones", () => {
    const routes = buildTenantDeletionRoutes(harness().ctx);
    expect(
      routes.map((r) => ({
        method: r.route.method,
        path: r.route.pathSegments
          .map((s) =>
            s.kind === "literal" ? s.value : s.kind === "parameter" ? `:${s.name}` : "*",
          )
          .join("/"),
      })),
    ).toEqual([
      { method: "POST", path: "v1/platform/tenants/:id/delete" },
      { method: "GET", path: "v1/platform/tenants/:id/tombstones" },
    ]);
  });

  it("requires an idempotency key on the delete and not on the read", () => {
    const routes = buildTenantDeletionRoutes(harness().ctx);
    // A retried delete generates a new tombstone id, erases nothing the second time, and the
    // assembler refuses scope_empty — a 409 for a request that already succeeded.
    expect(routes.find((r) => r.route.operationId === DELETE)?.route.idempotencyRequired).toBe(
      true,
    );
    expect(routes.find((r) => r.route.operationId === LIST)?.route.idempotencyRequired).toBe(false);
  });
});

describe("newTombstoneId", () => {
  it("produces an id the contract accepts", () => {
    expect(newTombstoneId("3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8")).toBe(
      "tomb_3f2a1b4c5d6e4f708192a3b4c5d6e7f8",
    );
  });

  it("throws rather than returning something the contract would refuse downstream", () => {
    expect(() => newTombstoneId("short")).toThrow(/invalid/);
  });
});

describe("DeleteTenantInputSchema", () => {
  it("defaults the kind and the optional lists", () => {
    const parsed = DeleteTenantInputSchema.parse(BODY);
    expect(parsed.kind).toBe("tenant_deletion");
    // The field is gone from the body: a remote caller cannot narrow the proof's reach, and an
    // omitted field cannot make it cover nothing (ADR-0328).
    expect("requiredSubsystems" in parsed).toBe(false);
    expect(parsed.attestations).toEqual([]);
  });

  it("rejects unknown keys and a non-uuid confirmation", () => {
    expect(DeleteTenantInputSchema.safeParse({ ...BODY, extra: 1 }).success).toBe(false);
    expect(DeleteTenantInputSchema.safeParse({ ...BODY, confirmTenantId: "nope" }).success).toBe(
      false,
    );
  });

  it("offers only the kind a tenant-wide erasure can truthfully perform", () => {
    // This assertion read `["tenant_deletion", "data_subject_erasure"]` and its title said "the two
    // kinds a tenant-scoped delete can produce" — which was the defect written down as the intended
    // behaviour: the pipeline destroys every table carrying the tenant's id and drops its schema, so
    // it cannot produce one data subject's erasure at all.
    expect([...DELETABLE_TOMBSTONE_KINDS]).toEqual(["tenant_deletion"]);
    expect(DeleteTenantInputSchema.safeParse({ ...BODY, kind: "scheduled_purge" }).success).toBe(
      false,
    );
    expect(
      DeleteTenantInputSchema.safeParse({ ...BODY, kind: "data_subject_erasure" }).success,
    ).toBe(false);
  });

  it("is this route's remit minus the kinds the contracts map refuses, in both directions", () => {
    // The literal above is written down rather than derived through a cast — `filter` types as the
    // full union, and a cast standing in for a check is ADR-0362's class. So the derivation is
    // asserted here instead (`pg-record-retention.ts`'s both-ways idiom): the contracts map stopping
    // agreeing with the literal fails here, naming the kind, rather than quietly recompiling.
    expect([...DELETABLE_TOMBSTONE_KINDS]).toEqual(
      ROUTE_TOMBSTONE_KINDS.filter((k) => tenantWideErasureHonours(k)),
    );
    // And the other direction: nothing this route offers may be a kind the pipeline refuses.
    for (const kind of DELETABLE_TOMBSTONE_KINDS) {
      expect(tenantWideErasureRefusal(kind), kind).toBeNull();
    }
    // Non-vacuous: the route's remit really is wider than what it offers, so the filter removed
    // something. Without this the pair above passes if ROUTE_TOMBSTONE_KINDS is ever narrowed to
    // match by hand, which would retire the fence while keeping its assertions green.
    expect(ROUTE_TOMBSTONE_KINDS.length).toBeGreaterThan(DELETABLE_TOMBSTONE_KINDS.length);
  });

  /**
   * Attestations are parsed by the contract, not by a loose mirror of it (ADR-0329).
   *
   * The mirror took `subsystem: z.string().min(1)` and `outcome: z.string().min(1)`, so a typo
   * reached `assembleTombstone` and came back as a refusal naming a subsystem that does not exist —
   * a bad request reading as a platform bug. It fails closed either way; what changes is who is
   * told, and what they can do about it.
   */
  const attested = (over: Record<string, unknown>): Record<string, unknown> => ({
    ...BODY,
    attestations: [
      {
        subsystem: "shared_tables",
        outcome: "erased",
        attestedBy: "system:deletion",
        attestedAt: "2026-10-05T00:00:00.000Z",
        ...over,
      },
    ],
  });

  it("refuses a misspelled subsystem at the edge rather than at the assembler", () => {
    expect(
      DeleteTenantInputSchema.safeParse(attested({ subsystem: "objekt_storage" })).success,
    ).toBe(false);
  });

  it("refuses a misspelled outcome, which used to read as a missing attestation", () => {
    // `erazed` is not in `ATTESTATION_OUTCOMES`, so the subsystem would have been in scope and
    // unsatisfied — indistinguishable from nobody attesting at all.
    expect(DeleteTenantInputSchema.safeParse(attested({ outcome: "erazed" })).success).toBe(false);
  });

  it("refuses an `erased` attestation that reports nothing it destroyed", () => {
    // The loose mirror accepted this, and it is the one shape ADR-0317 cares about most: an
    // `erased` outcome with no figures is a claim with nothing behind it.
    expect(DeleteTenantInputSchema.safeParse(attested({})).success).toBe(false);
  });

  it("accepts a well-formed attestation for a real subsystem", () => {
    const parsed = DeleteTenantInputSchema.parse(
      attested({
        scope: { tables: ["meta.operate_entity_records"], rowCount: 9, storageBytes: 128 },
      }),
    );
    expect(parsed.attestations[0]?.subsystem).toBe("shared_tables");
    expect(parsed.attestations[0]?.outcome).toBe("erased");
  });

  it("still refuses an unknown key inside an attestation", () => {
    expect(DeleteTenantInputSchema.safeParse(attested({ rowCount: 9 })).success).toBe(false);
  });

  it("accepts a `nothing_to_erase` attestation with no figures, which is its whole point", () => {
    const parsed = DeleteTenantInputSchema.parse(attested({ outcome: "nothing_to_erase" }));
    expect(parsed.attestations[0]?.outcome).toBe("nothing_to_erase");
    // ADR-0317's rule in the other direction: a `nothing_to_erase` that *could* carry figures
    // would smuggle numbers into the proof.
    expect(parsed.attestations[0]?.scope).toBeUndefined();
  });
});

describe("the delete route", () => {
  it("deletes, retires the tenant, and returns the receipt", async () => {
    const h = harness();
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(200);
    expect(res.body["deleted"]).toBe(true);
    expect(res.body["tenantRetired"]).toBe(true);
    const receipt = res.body["tombstone"] as Record<string, unknown>;
    // Not a bare "deleted": the receipt is the only thing that can later establish what was
    // destroyed.
    expect(receipt["tombstoneId"]).toBe(TOMB);
    expect(receipt["chainEntryHash"]).toBe(HASH);
    expect(receipt["proofSha256"]).toBe("b".repeat(64));
    expect(h.retireCalls).toEqual([TENANT]);
  });

  it("retires the tenant AFTER the pipeline, never before", async () => {
    const order: string[] = [];
    const h = harness({
      deleter: {
        delete: async (): Promise<DeletionOutcomeLike> => {
          order.push("pipeline");
          return OK_OUTCOME;
        },
        retire: async (): Promise<boolean> => {
          order.push("retire");
          return true;
        },
        tombstonesFor: async (): Promise<RowRead<StoredTombstoneLike>> => ({
          records: [],
          unreadable: [],
        }),
      },
    });
    await call(h.ctx, DELETE, { parsedBody: BODY });
    // ADR-0316's ordering: the tombstone's anchor references meta.tenants, so retiring first makes
    // the deletion unrecordable.
    expect(order).toEqual(["pipeline", "retire"]);
  });

  it("still reports the deletion when retiring the tenant row fails", async () => {
    const seen: string[] = [];
    const h = harness({ onRetireError: (_e, t) => seen.push(t) }, { retireThrows: true });
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    // The data is gone and proven gone; a failure to retire leaves a visible, recoverable mismatch
    // and must not read as "the deletion failed".
    expect(res.status).toBe(200);
    expect(res.body["deleted"]).toBe(true);
    expect(res.body["tenantRetired"]).toBe(false);
    expect(seen).toEqual([TENANT]);
  });

  it("refuses an executor who verified the request (four-eyes between two credentials)", async () => {
    const h = harness({}, { request: approvingOf({ verifiedBy: CALLER }) });
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(403);
    expect(res.body["error"]).toBe("four_eyes_required");
    expect(h.deleteCalls).toEqual([]);
    expect(h.requestMoves).toEqual([]);
  });

  it("refuses a body that names an approver, rather than trusting or ignoring it (H-05)", async () => {
    for (const approvedBy of [APPROVER, CALLER]) {
      const h = harness();
      const res = await call(h.ctx, DELETE, { parsedBody: { ...BODY, approvedBy } });
      expect(res.status).toBe(400);
      expect(res.body["error"]).toBe("approver_is_the_verifier");
      expect(h.deleteCalls).toEqual([]);
    }
  });

  it("refuses without a verified request for this tenant, before anything is claimed", async () => {
    const cases: Array<[Parameters<typeof harness>[1], number, string]> = [
      [{ request: null }, 404, "deletion_request_not_found"],
      [
        { request: approvingOf({ tenantId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }) },
        409,
        "deletion_request_for_another_tenant",
      ],
      [
        { request: approvingOf({ status: "submitted", verifiedBy: null }) },
        409,
        "deletion_request_not_verified",
      ],
      [{ requestReadThrows: true }, 503, "deletion_request_unreadable"],
    ];
    for (const [behaviour, status, error] of cases) {
      const h = harness({}, behaviour);
      const res = await call(h.ctx, DELETE, { parsedBody: BODY });
      expect([res.status, res.body["error"]]).toEqual([status, error]);
      expect(h.deleteCalls).toEqual([]);
      expect(h.requestMoves).toEqual([]);
    }
    const missing = harness();
    const res = await call(missing.ctx, DELETE, { parsedBody: { confirmTenantId: TENANT } });
    expect(res.status).toBe(400);
  });

  it("waits out the declared grace period, naming when it ends", async () => {
    const h = harness(
      { graceMs: 7 * 86_400_000 },
      { request: approvingOf({ verifiedAt: "2026-10-01T13:00:00.000Z" }) },
    );
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(409);
    expect(res.body["error"]).toBe("grace_period_running");
    expect(res.body["executeNotBefore"]).toBe("2026-10-08T13:00:00.000Z");
    expect(h.deleteCalls).toEqual([]);
    // Elapsed: the default request was verified a month before AT.
    expect(
      (await call(harness({ graceMs: 7 * 86_400_000 }).ctx, DELETE, { parsedBody: BODY })).status,
    ).toBe(200);
  });

  it("claims the request before the drop and completes it with the proof after", async () => {
    const h = harness();
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(200);
    expect(h.requestMoves.map((m) => m.to)).toEqual(["in_progress", "completed"]);
    expect(h.requestMoves[1]?.fields).toMatchObject({
      tombstoneId: TOMB,
      completionSha256: "b".repeat(64),
    });
    expect(res.body["deletionRequest"]).toEqual({
      id: REQ,
      status: "completed",
      approvedBy: APPROVER,
    });
  });

  it("deletes nothing when another caller claimed the request first", async () => {
    const h = harness({}, { claimReturnsNull: true });
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(409);
    expect(res.body["error"]).toBe("concurrent_modification");
    expect(h.deleteCalls).toEqual([]);
  });

  it("leaves the request in_progress when whether the deletion committed is unknown", async () => {
    const h = harness({}, { deleteThrows: new Error("connection terminated") });
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(500);
    expect(res.body["error"]).toBe("deletion_outcome_unknown");
    expect(res.body["requestStatus"]).toBe("in_progress");
    expect(h.requestMoves.map((m) => m.to)).toEqual(["in_progress"]);
  });

  it("passes the authenticated principal as executedBy", async () => {
    const h = harness();
    await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(h.deleteCalls[0]?.["executedBy"]).toBe(CALLER);
    // The verifier of the named request, never a body field.
    expect(h.deleteCalls[0]?.["approvedBy"]).toBe(APPROVER);
  });

  it("requires the body to confirm the tenant in the path", async () => {
    const h = harness();
    const res = await call(h.ctx, DELETE, {
      parsedBody: { ...BODY, confirmTenantId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    });
    expect(res.status).toBe(400);
    expect(h.deleteCalls).toEqual([]);
  });

  /*
   * Two tests stood here and both asserted the defect as the intended behaviour — the shape
   * ADR-0372 found five times over. One checked that a `data_subject_erasure` with no deletion
   * request was refused *before the drop*, and the other that one naming its request was **accepted
   * with a 200**: a signed claim that one person's data had been erased, over a `DELETE` of every
   * table carrying the tenant's id and a `DROP SCHEMA`. They are replaced by their complement.
   */
  it("refuses a data_subject_erasure outright, whether or not it names a request", async () => {
    for (const body of [
      { ...BODY, kind: "data_subject_erasure" },
      { ...BODY, kind: "data_subject_erasure", relatedDeletionRequestId: REQ },
    ]) {
      const h = harness();
      const res = await call(h.ctx, DELETE, { parsedBody: body });
      // 400 from the body schema rather than a hand-written guard: the kind is no longer in
      // DELETABLE_TOMBSTONE_KINDS, so there is one refusal and it is the parse.
      expect(res.status).toBe(400);
      expect(h.deleteCalls).toEqual([]);
    }
  });

  it("still carries a deletion request reference on the kind it does offer", async () => {
    // The reference is not what was wrong — a tenant deletion performed in answer to a subject's
    // request should say so, and the request holds the subject. What was wrong is claiming the
    // erasure reached only them.
    const h = harness();
    const res = await call(h.ctx, DELETE, {
      parsedBody: { ...BODY, kind: "tenant_deletion" },
    });
    expect(res.status).toBe(200);
    expect(h.deleteCalls[0]?.["relatedDeletionRequestId"]).toBe(REQ);
    expect(h.deleteCalls[0]?.["kind"]).toBe("tenant_deletion");
  });

  it("reports a rolled-back pipeline as 409, saying the tenant is unchanged", async () => {
    // `duplicate_attestation` is the caller's own body, so the refusal is final and the request is
    // closed. This test used `subsystem_unattested` before ADR-0453, which is a deployment
    // declaration and now releases the request instead — that arm has its own tests below.
    const aborted = Object.assign(new Error("rolled back"), {
      name: "DeletionPipelineAborted",
      refusals: [{ stage: "assemble", reason: "duplicate_attestation", detail: "backups twice" }],
    });
    const h = harness({}, { deleteThrows: aborted });
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    // Not a 500: nothing is broken. The deletion was refused after the drop and correctly undone.
    expect(res.status).toBe(409);
    expect(res.body["error"]).toBe("deletion_rolled_back");
    expect(res.body["refusals"]).toEqual(["assemble/duplicate_attestation"]);
    expect(h.retireCalls).toEqual([]);
    // The rollback is proven and the cause is final, so the request is closed rather than stranded.
    expect(h.requestMoves.map((m) => m.to)).toEqual(["in_progress", "rejected"]);
    expect(res.body["requestStatus"]).toBe("rejected");
    expect(res.body["retryable"]).toBe(false);
  });

  describe("a retryable proven refusal releases the request (ADR-0453)", () => {
    // Found live on the confined role: `rls_would_confine_this_session` rejected the verified request
    // for good, so fixing the deployment still left the data subject to resubmit. The cause is the
    // deployment's, the rollback is proven, so the request goes back to `verified` with the reason
    // recorded, and a retry needs no new verification.
    const RLS = [{ stage: "erase", reason: "rls_would_confine_this_session", detail: "meta.x" }];
    for (const [arm, behaviour, error] of [
      [
        "a returned refusal",
        { outcome: { ok: false as const, refusals: RLS } },
        "deletion_refused",
      ],
      [
        "a proven rollback",
        {
          deleteThrows: Object.assign(new Error("rolled back"), {
            name: "DeletionPipelineAborted",
            refusals: RLS,
          }),
        },
        "deletion_rolled_back",
      ],
    ] as const) {
      it(`moves in_progress -> verified with the refusal recorded, on ${arm}`, async () => {
        const h = harness({}, behaviour);
        const res = await call(h.ctx, DELETE, { parsedBody: BODY });
        expect(res.status).toBe(409);
        expect(res.body["error"]).toBe(error);
        expect(h.requestMoves.map((m) => m.to)).toEqual(["in_progress", "verified"]);
        expect(h.requestMoves[1]?.fields).toEqual({
          at: AT,
          lastAttemptRefusal: "erase/rls_would_confine_this_session",
        });
        // No rejection reason is written onto a request that was not rejected.
        expect(h.requestMoves[1]?.fields["rejectedReason"]).toBeUndefined();
        expect(res.body["requestStatus"]).toBe("verified");
        expect(res.body["retryable"]).toBe(true);
        expect(h.retireCalls).toEqual([]);
      });
    }

    it("rejects when any one refusal is final, even beside a retryable one", async () => {
      const h = harness(
        {},
        {
          outcome: {
            ok: false,
            refusals: [
              ...RLS,
              { stage: "assemble", reason: "scope_empty", detail: "nothing erased" },
            ],
          },
        },
      );
      const res = await call(h.ctx, DELETE, { parsedBody: BODY });
      expect(h.requestMoves.map((m) => m.to)).toEqual(["in_progress", "rejected"]);
      expect(res.body["retryable"]).toBe(false);
    });

    it("rejects a rollback carrying one malformed refusal beside a retryable one", async () => {
      // Dropping the malformed entry would leave the retryable one to answer `retry` for a refusal
      // nobody could read; one unreadable entry makes the whole list unclassifiable, which is final.
      const h = harness(
        {},
        {
          deleteThrows: Object.assign(new Error("rolled back"), {
            name: "DeletionPipelineAborted",
            refusals: [...RLS, { stage: "erase" }],
          }),
        },
      );
      const res = await call(h.ctx, DELETE, { parsedBody: BODY });
      expect(h.requestMoves.map((m) => m.to)).toEqual(["in_progress", "rejected"]);
      expect(res.body["retryable"]).toBe(false);
    });

    it("does not call a refusal retryable when its release did not commit", async () => {
      // The request is then still `in_progress`, where a retry is refused deletion_request_not_verified,
      // so telling the caller to retry would send them to a refusal.
      const h = harness({}, { outcome: { ok: false, refusals: RLS }, releaseThrows: true });
      const res = await call(h.ctx, DELETE, { parsedBody: BODY });
      expect(res.status).toBe(409);
      expect(res.body["requestStatus"]).toBe("in_progress");
      expect(res.body["retryable"]).toBe(false);
    });

    it("rejects a rollback whose refusals are not shaped as stage/reason pairs", async () => {
      // An unclassifiable refusal keeps the answer it had before ADR-0453.
      const h = harness(
        {},
        {
          deleteThrows: Object.assign(new Error("rolled back"), {
            name: "DeletionPipelineAborted",
          }),
        },
      );
      const res = await call(h.ctx, DELETE, { parsedBody: BODY });
      expect(h.requestMoves.map((m) => m.to)).toEqual(["in_progress", "rejected"]);
      expect(res.body["retryable"]).toBe(false);
    });
  });

  it("reports a returned refusal as 409 without retiring the tenant", async () => {
    const h = harness(
      {},
      {
        outcome: {
          ok: false,
          refusals: [{ stage: "erase", reason: "table_missing", detail: "meta.x" }],
        },
      },
    );
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(409);
    expect(res.body["error"]).toBe("deletion_refused");
    // A missing table is the deployment's to fix, and the shared erasure finds it before it deletes
    // anything, so the request is released rather than consumed.
    expect(res.body["requestStatus"]).toBe("verified");
    expect(h.retireCalls).toEqual([]);
    expect(h.events[0]?.operation).toBe(TENANT_DELETE_REFUSED_OPERATION);
  });

  describe("restoring the tenant after a finally refused deletion", () => {
    // A final refusal closes the verified request for good, and the tenant the verify route made
    // read-only would sit in `pending_deletion` with nothing left holding it. The reject route
    // restores through the same mover and records the move in the trail, so this path does both.
    // These arms used `rls_would_confine_this_session` before ADR-0453; that cause now releases the
    // request and keeps the tenant read-only (the last test here), so a final cause stands in.
    const FINAL = [{ stage: "assemble", reason: "scope_empty", detail: "nothing of the tenant's" }];
    const RETURNED = { outcome: { ok: false as const, refusals: FINAL } };
    const THROWN = {
      deleteThrows: Object.assign(new Error("rolled back"), {
        name: "DeletionPipelineAborted",
        refusals: FINAL,
      }),
    };

    function wired(
      opts: {
        readonly restoreThrows?: boolean;
        readonly moved?: boolean;
        readonly trailThrows?: boolean;
        readonly noTrail?: boolean;
      } = {},
    ): {
      readonly over: Partial<TenantDeletionRoutesContext>;
      readonly restored: string[];
      readonly restoreErrors: string[];
      readonly statements: Array<{ sql: string; params: readonly unknown[] }>;
    } {
      const restored: string[] = [];
      const restoreErrors: string[] = [];
      const pg = recordingPg(opts.trailThrows === true);
      const over: Partial<TenantDeletionRoutesContext> = {
        tenantState: {
          markPendingDeletion: async () => ({ moved: false, fromState: null }),
          restore: async (id: string) => {
            restored.push(id);
            if (opts.restoreThrows === true) throw new Error("tenants unreachable");
            return opts.moved === false
              ? { moved: false, fromState: null }
              : { moved: true, fromState: "pending_deletion" as const };
          },
        },
        onRestoreError: (_err, id) => restoreErrors.push(id),
        ...(opts.noTrail === true
          ? {}
          : {
              lifecycleEvents: new PostgresLifecycleEventStore(pg.conn),
              newEventId: () => EVENT_ID,
            }),
      };
      return { over, restored, restoreErrors, statements: pg.statements };
    }

    const trailInsert = (statements: Array<{ sql: string; params: readonly unknown[] }>) =>
      statements.filter((s) => s.sql.includes("INSERT INTO meta.tenant_lifecycle_events"));

    for (const [arm, behaviour, error] of [
      ["a returned refusal", RETURNED, "deletion_refused"],
      ["a proven rollback", THROWN, "deletion_rolled_back"],
    ] as const) {
      it(`restores the path tenant and records the move, on ${arm}`, async () => {
        const w = wired();
        const h = harness(w.over, behaviour);
        const res = await call(h.ctx, DELETE, { parsedBody: BODY });
        expect(res.status).toBe(409);
        expect(res.body["error"]).toBe(error);
        expect(res.body["requestStatus"]).toBe("rejected");
        expect(res.body["tenantRestored"]).toBe(true);
        expect(res.body["lifecycleRecorded"]).toBe(true);
        expect(w.restored).toEqual([TENANT]);
        const inserts = trailInsert(w.statements);
        expect(inserts).toHaveLength(1);
        // The trail's last word must be the restore, from `pending_deletion` to `active`.
        expect(inserts[0]?.params).toContain("restore");
        expect(inserts[0]?.params).toContain("pending_deletion");
        expect(inserts[0]?.params).toContain(EVENT_ID);
      });
    }

    it("records nothing when the restore matched no row, and still claims the request let go", async () => {
      const w = wired({ moved: false });
      const res = await call(harness(w.over, RETURNED).ctx, DELETE, { parsedBody: BODY });
      expect(res.body["tenantRestored"]).toBe(true);
      // `false`, not `null`: a trail is kept and this transition is not in it, because none happened.
      expect(res.body["lifecycleRecorded"]).toBe(false);
      expect(trailInsert(w.statements)).toEqual([]);
    });

    it("reports a restore that threw, and writes no trail for it", async () => {
      const w = wired({ restoreThrows: true });
      const res = await call(harness(w.over, THROWN).ctx, DELETE, { parsedBody: BODY });
      expect(res.status).toBe(409);
      expect(res.body["tenantRestored"]).toBe(false);
      expect(res.body["lifecycleRecorded"]).toBe(false);
      expect(w.restoreErrors).toEqual([TENANT]);
      expect(trailInsert(w.statements)).toEqual([]);
    });

    it("reports a trail that could not be written without failing the refusal", async () => {
      const w = wired({ trailThrows: true });
      const res = await call(harness(w.over, RETURNED).ctx, DELETE, { parsedBody: BODY });
      expect(res.status).toBe(409);
      expect(res.body["tenantRestored"]).toBe(true);
      expect(res.body["lifecycleRecorded"]).toBe(false);
    });

    it("does not restore when the request did not reach rejected", async () => {
      // Someone else moved the request first: it no longer reads `rejected`, so this refusal has no
      // standing to restore the tenant, and the response claims neither a restore nor a trail entry.
      const w = wired();
      const res = await call(
        harness(w.over, { ...RETURNED, rejectReturnsNull: true }).ctx,
        DELETE,
        {
          parsedBody: BODY,
        },
      );
      expect(res.status).toBe(409);
      expect(res.body["requestStatus"]).not.toBe("rejected");
      expect(res.body["tenantRestored"]).toBeNull();
      expect(res.body["lifecycleRecorded"]).toBeNull();
      expect(w.restored).toEqual([]);
    });

    it("does not restore on an unproven failure, whose outcome is unknown", async () => {
      const w = wired();
      const res = await call(
        harness(w.over, { deleteThrows: new Error("connection reset") }).ctx,
        DELETE,
        {
          parsedBody: BODY,
        },
      );
      expect(res.status).toBe(500);
      expect(w.restored).toEqual([]);
      expect(trailInsert(w.statements)).toEqual([]);
    });

    it("keeps the tenant pending_deletion when the refusal releases the request", async () => {
      // Restoring here would reopen writes into data a retry is about to destroy (ADR-0334's
      // reason `pending_deletion` exists), so the released request keeps holding the tenant.
      const w = wired();
      const rls = [{ stage: "erase", reason: "rls_would_confine_this_session", detail: "meta.x" }];
      for (const behaviour of [
        { outcome: { ok: false as const, refusals: rls } },
        {
          deleteThrows: Object.assign(new Error("rolled back"), {
            name: "DeletionPipelineAborted",
            refusals: rls,
          }),
        },
      ]) {
        const res = await call(harness(w.over, behaviour).ctx, DELETE, { parsedBody: BODY });
        expect(res.status).toBe(409);
        expect(res.body["requestStatus"]).toBe("verified");
        expect(res.body["tenantRestored"]).toBeNull();
        expect(res.body["lifecycleRecorded"]).toBeNull();
      }
      expect(w.restored).toEqual([]);
      expect(trailInsert(w.statements)).toEqual([]);
    });

    it("claims nothing with no mover wired, and null for the trail with none kept", async () => {
      const bare = await call(harness({}, RETURNED).ctx, DELETE, { parsedBody: BODY });
      expect(bare.body["tenantRestored"]).toBeNull();
      expect(bare.body["lifecycleRecorded"]).toBeNull();
      const w = wired({ noTrail: true });
      const untrailed = await call(harness(w.over, RETURNED).ctx, DELETE, { parsedBody: BODY });
      expect(untrailed.body["tenantRestored"]).toBe(true);
      expect(untrailed.body["lifecycleRecorded"]).toBeNull();
    });
  });

  it("records the deletion with its tombstone and chain hash", async () => {
    const h = harness();
    await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      operation: TENANT_DELETED_OPERATION,
      tombstoneId: TOMB,
      chainEntryHash: HASH,
      // 26 schema rows **plus** 8 shared-table rows (ADR-0329). The audit row has one figure and it
      // means "rows this deletion destroyed", so reporting only the schema half understated it by
      // every tenant-scoped row in the platform's own tables. The per-subsystem breakdown is in the
      // tombstone's attestations, where a claim about which subsystem destroyed what belongs.
      rowCount: 34,
      tenantRetired: true,
      approvedBy: APPROVER,
    });
  });

  it("returns both erasures separately, never summed, in the receipt", async () => {
    const h = harness();
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(200);
    const body = res.body as {
      readonly erased: { readonly rowCount: number; readonly schema: string };
      readonly erasedSharedTables: {
        readonly rowCount: number;
        readonly schema: string;
        readonly retainedTables: readonly string[];
      };
    };
    // Two scopes, two figures. A single total would make the receipt unable to say which erasure a
    // number came from, which is the thing composing a scope from per-subsystem reports exists for.
    expect(body.erased).toMatchObject({ schema: "t_abc", rowCount: 26 });
    expect(body.erasedSharedTables).toMatchObject({ schema: "meta", rowCount: 8 });
    // And the retention set is visible, because a reader of an Article 17 receipt needs to know
    // what was deliberately left in place as much as what was destroyed.
    expect(body.erasedSharedTables.retainedTables).toContain("meta.tenant_tombstones");
  });

  it("names what is lawfully retained, with no figure beside it", async () => {
    // ADR-0330. This is the sentence an operator sends: everything was destroyed except these
    // rows, held under this obligation. A count on the retained side could be read as part of the
    // erasure, which is ADR-0317's subject, so there is deliberately no field for one.
    const h = harness();
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    const body = res.body as {
      readonly erasedSharedTables: {
        readonly statutoryRetained: {
          readonly obligations: readonly string[];
          readonly dataReference: string;
        } | null;
      };
    };
    expect(body.erasedSharedTables.statutoryRetained?.obligations).toEqual(["tax_records_7y"]);
    expect(body.erasedSharedTables.statutoryRetained?.dataReference).toContain("meta.invoices");
    expect(Object.keys(body.erasedSharedTables.statutoryRetained ?? {})).toEqual([
      "obligations",
      "dataReference",
    ]);
  });

  it("does not fail the request when the audit record cannot be written", async () => {
    const seen: string[] = [];
    const h = harness({ onRecordError: (_e, op) => seen.push(op) }, { recordThrows: true });
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    // Unlike the erasure's recorder, a deletion already has a stored anchored tombstone by here, so
    // a missing audit line is a gap in the operational trail and not in the proof.
    expect(res.status).toBe(200);
    expect(seen).toEqual([TENANT_DELETED_OPERATION]);
  });

  it("401s with no principal, 403s an ungranted role and an empty grant", async () => {
    expect((await call(harness().ctx, DELETE, { principal: null, parsedBody: BODY })).status).toBe(
      401,
    );
    const cashier = harness({
      principalRoles: () => ({ primaryRole: "cashier", secondaryRoles: [] }),
    });
    expect((await call(cashier.ctx, DELETE, { parsedBody: BODY })).status).toBe(403);
    expect(cashier.deleteCalls).toEqual([]);
    const ungranted = harness({ deleteRoles: new Set() });
    expect((await call(ungranted.ctx, DELETE, { parsedBody: BODY })).status).toBe(403);
  });
});

describe("the tombstones route", () => {
  it("lists receipts for a tenant", async () => {
    const h = harness();
    const res = await call(h.ctx, LIST);
    expect(res.status).toBe(200);
    const data = res.body["data"] as Array<Record<string, unknown>>;
    expect(data).toHaveLength(1);
    expect(data[0]?.["tombstoneId"]).toBe(TOMB);
    expect(h.events[0]?.operation).toBe(TENANT_TOMBSTONES_READ_OPERATION);
  });

  it("503s a failure of the read itself rather than returning an empty list", async () => {
    const h = harness({}, { listThrows: true });
    const res = await call(h.ctx, LIST);
    // Reachable now only for the connection, the policy or the elevation — a single row the
    // contract refuses no longer escapes the store's mapping. An empty list would read as "this
    // tenant was never deleted", which is the opposite of true.
    expect(res.status).toBe(503);
    expect(String(res.body["detail"])).toContain("do not treat this as an absence");
  });

  it("answers 200 with the readable receipts and names every refused row", async () => {
    // The change this read is about: the old 503 withheld the *readable* receipts too and wrote no
    // audit row at all, so the one read whose subject is a stored proof answered a tamper by
    // telling the operator nothing and recording nothing.
    const h = harness(
      {},
      { listUnreadable: [{ identity: "tmb_bad1", detail: "scope: invalid_type" }] },
    );
    const res = await call(h.ctx, LIST);
    expect(res.status).toBe(200);
    expect(res.body["data"]).toHaveLength(1);
    expect(res.body["unreadable"]).toEqual([
      { identity: "tmb_bad1", detail: "scope: invalid_type" },
    ]);
    // And it is recorded, with the two figures apart rather than summed.
    expect(h.events[0]?.rowCount).toBe(1);
    expect(h.events[0]?.unreadableCount).toBe(1);
  });

  it("always carries `unreadable`, because an absent field reads as none", async () => {
    const h = harness();
    const res = await call(h.ctx, LIST);
    expect(res.body["unreadable"]).toEqual([]);
    expect(h.events[0]?.unreadableCount).toBe(0);
  });

  it("falls back to the delete grant when no read grant is configured", async () => {
    const h = harness({ readRoles: undefined });
    expect((await call(h.ctx, LIST)).status).toBe(200);
  });

  it("honours a separate read grant, so an auditor can read without deleting", async () => {
    const h = harness({
      deleteRoles: new Set(["platform_admin"]),
      readRoles: new Set(["auditor"]),
      principalRoles: () => ({ primaryRole: "auditor", secondaryRoles: [] }),
    });
    expect((await call(h.ctx, LIST)).status).toBe(200);
    // …and that auditor may not delete.
    expect((await call(h.ctx, DELETE, { parsedBody: BODY })).status).toBe(403);
  });
});

describe("tombstoneReceipt", () => {
  it("carries the digests, the anchor and who attested", () => {
    const receipt = tombstoneReceipt(storedOf());
    expect(receipt["contentManifestSha256"]).toBe("a".repeat(64));
    expect(receipt["chainSequenceNumber"]).toBe(42);
    expect(receipt["attestedBy"]).toEqual(["tenant_schema:pipeline"]);
    expect(receipt["retainedReason"]).toBeUndefined();
  });

  it("includes the retention prose when something was lawfully kept", () => {
    const receipt = tombstoneReceipt(storedOf({ retainedReason: "retained under tax_records_7y" }));
    expect(receipt["retainedReason"]).toContain("tax_records_7y");
  });

  it("names the proof version, defaulting to v1 rather than inferring one", () => {
    // Read, never inferred from whether a claim is attached: an inference would read a *deleted*
    // declaration as an older record, the tamper that covers its own tracks (ADR-0329).
    expect(tombstoneReceipt(storedOf())["proofVersion"]).toBe("v1");
    expect(tombstoneReceipt(storedOf({ proofVersion: "v3" }))["proofVersion"]).toBe("v3");
  });

  it("carries what a caller needs to recompute the digest itself", () => {
    // ADR-0320's whole argument for a receipt is that a bare "deleted" would be ADR-0317's defect in
    // response form. Without these a holder cannot reconstruct the bytes, so the digests in the
    // receipt are unverifiable figures rather than a proof — which regressed at v2, got one field
    // worse at v3, and would have at v4 without `recordStorage`. Asserted as the **whole** set and
    // from a named list, because each regression was one field nobody listed.
    const receipt = tombstoneReceipt(
      storedOf({
        proofVersion: "v4",
        capabilityDeclaration: { tenant_schema: "erases", shared_tables: "erases" },
        retainedObligations: ["tax_records_7y"],
        retainedDataReference: "meta.invoices, meta.tenant_credits",
        recordStorage: RECORD_STORAGE,
      }),
    );
    for (const key of V4_RECEIPT_FIELDS) expect(receipt, key).toHaveProperty(key);
    expect(receipt["proofVersion"]).toBe("v4");
    expect(receipt["capabilityDeclaration"]).toMatchObject({ shared_tables: "erases" });
    expect(receipt["retainedObligations"]).toEqual(["tax_records_7y"]);
    expect(receipt["retainedDataReference"]).toContain("meta.invoices");
    expect(receipt["recordStorage"]).toEqual(RECORD_STORAGE);
  });

  it("omits recordStorage entirely when the record carries none", () => {
    // Absent, not null: a v1/v2/v3 record's bytes do not cover a record-storage declaration, and a
    // `null` would be a key a holder could try to hash — the inference ADR-0329 refused, which reads
    // a *deleted* declaration as an older record.
    expect(tombstoneReceipt(storedOf())).not.toHaveProperty("recordStorage");
  });

  it("emits recordStorage when the count is zero, which is the claim v4 exists to make", () => {
    // A column store serving a manifest that declares no entity: legitimate where every tenant
    // activates its own manifest, and the signature of the wrong pack having loaded otherwise. A key
    // present only for a non-zero count would hide exactly that case.
    const receipt = tombstoneReceipt(
      storedOf({
        proofVersion: "v4",
        recordStorage: { model: "typed_tables", schema: "public", relationCount: 0 },
      }),
    );
    expect(receipt).toHaveProperty("recordStorage");
    expect(receipt["recordStorage"]).toEqual({
      model: "typed_tables",
      schema: "public",
      relationCount: 0,
    });
  });

  it("emits an EMPTY obligation list, because that is the signed claim that nothing was kept", () => {
    // The one distinction v3 exists to make. Omitting the key on `[]` would put the pre-v3
    // "cannot say" back into the response.
    const receipt = tombstoneReceipt(storedOf({ proofVersion: "v3", retainedObligations: [] }));
    expect(receipt).toHaveProperty("retainedObligations");
    expect(receipt["retainedObligations"]).toEqual([]);
  });
});

describe("the lifecycle receipt", () => {
  it("carries the recorded transition on the 200, beside tenantRetired", async () => {
    const h = harness();
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(200);
    expect(res.body["lifecycleEvent"]).toEqual({
      recorded: true,
      id: "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
      fromState: "active",
      toState: "deleted",
      // Reported, never enforced: this route deletes straight from `active`, and the flag is how a
      // reader learns the gap instead of the record being refused or silently recorded as fine.
      transitionLegal: false,
    });
  });

  it("says a trail was not recorded rather than omitting the field", async () => {
    const h = harness(
      {},
      { outcome: { ...OK_OUTCOME, lifecycleEvent: null } as DeletionOutcomeLike },
    );
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    expect(res.status).toBe(200);
    const receipt = res.body["lifecycleEvent"] as Record<string, unknown>;
    // The distinction the table exists to make: an absent trail has to be *stated*, because a
    // missing key reads identically to a response written before the field existed.
    expect(receipt["recorded"]).toBe(false);
    expect(String(receipt["detail"])).toContain("no tenant lifecycle trail");
  });

  it("the deletion still succeeds when no trail was written", async () => {
    const h = harness(
      {},
      { outcome: { ...OK_OUTCOME, lifecycleEvent: null } as DeletionOutcomeLike },
    );
    const res = await call(h.ctx, DELETE, { parsedBody: BODY });
    // The tombstone is the proof; the trail is the index to it. One missing does not unmake the other.
    expect(res.body["deleted"]).toBe(true);
    expect((res.body["tombstone"] as Record<string, unknown>)["tombstoneId"]).toBe(TOMB);
  });

  it("lifecycleReceipt always answers with a recorded flag", () => {
    expect(lifecycleReceipt(null)["recorded"]).toBe(false);
    expect(
      lifecycleReceipt({
        id: "x",
        fromState: "pending_deletion",
        toState: "deleted",
        transitionLegal: true,
      }),
    ).toEqual({
      recorded: true,
      id: "x",
      fromState: "pending_deletion",
      toState: "deleted",
      transitionLegal: true,
    });
  });
});
