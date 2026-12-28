import { createHash } from "node:crypto";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { RoleName } from "@crossengin/auth";
import {
  SubjectAccessRequestSchema,
  type SubjectAccessRequest,
  type SubjectAccessStatus,
} from "@crossengin/data-lineage";
import type { Manifest } from "@crossengin/kernel/manifest";
import { beforeEach, describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import type { EntityWriteAuditEvent } from "./entity-audit.js";
import {
  SUBJECT_ACCESS_REQUEST_OPERATION_IDS,
  type SubjectAccessRequestActEvent,
  type SubjectAccessRequestChange,
  type SubjectAccessRequestExtension,
  type SubjectAccessRequestStore,
  type SubjectAccessRequestSubmission,
} from "./subject-access-requests.js";
import {
  anonymiseBody,
  auditPersonalFieldIndex,
  scheduledDeletionsOf,
  type SubjectErasureRedatePreview,
  type SubjectErasureRedateResult,
  type SubjectErasureRetentionPeriod,
  type SubjectErasureRetentionPeriodEvent,
  type SubjectErasureReviewIntervalEvent,
  type SubjectErasureScheduleEntry,
  type SubjectErasureScheduleEvent,
  type SubjectErasureScheduleSource,
  type SubjectErasureScheduleStatus,
  subjectErasureToken,
  type SubjectErasurePlan,
  type SubjectErasureProofInput,
  type SubjectErasureScheduledDeletion,
  type SubjectErasureWiring,
} from "./subject-erasure.js";
import { InMemoryEntityStore } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const ALICE = "00000000-0000-4000-8000-0000000000aa";
const BOB = "00000000-0000-4000-8000-0000000000bb";
const ALL = ["dpo"];

const grant = { roles: ALL };
const MANIFEST: Manifest = {
  manifestVersion: "1.0",
  meta: { name: "Erasure test", slug: "test/erasure", version: "1.0.0" },
  entities: [
    {
      name: "Contact",
      erasure: { action: "delete", reason: "a contact is only the person's details" },
      fields: [
        { name: "email", type: { kind: "email" }, classification: "pii", dataSubject: true },
        { name: "full_name", type: { kind: "text" }, required: true },
      ],
    },
    {
      name: "Note",
      erasure: { action: "delete", reason: "a note about the contact goes with it" },
      fields: [
        { name: "contact_id", type: { kind: "reference", target: "Contact" }, required: true },
        { name: "body", type: { kind: "long_text" } },
      ],
    },
    {
      name: "Staff",
      erasure: {
        action: "anonymise",
        reason: "payroll history is kept; the person is not",
        obligation: "financial_transactions_7y",
        anonymiseFields: ["work_email", "given_name"],
      },
      fields: [
        { name: "work_email", type: { kind: "email" }, classification: "pii", dataSubject: true },
        { name: "given_name", type: { kind: "text" }, required: true },
        { name: "grade", type: { kind: "text" } },
      ],
    },
    {
      name: "Claim",
      fields: [
        { name: "staff_id", type: { kind: "reference", target: "Staff" }, required: true },
        { name: "amount", type: { kind: "integer" } },
      ],
    },
    {
      name: "Activity",
      fields: [
        { name: "contact_id", type: { kind: "reference", target: "Contact" } },
        { name: "subject", type: { kind: "text" } },
      ],
    },
  ],
  relations: [
    { kind: "many_to_one", from: "Note", field: "contact_id", to: "Contact", onDelete: "cascade" },
    { kind: "many_to_one", from: "Claim", field: "staff_id", to: "Staff", onDelete: "restrict" },
    {
      kind: "many_to_one",
      from: "Activity",
      field: "contact_id",
      to: "Contact",
      onDelete: "set_null",
    },
  ],
  roles: { dpo: { name: "dpo" as RoleName }, clerk: { name: "clerk" as RoleName } },
  permissions: Object.fromEntries(
    ["Contact", "Note", "Staff", "Claim", "Activity"].map((e) => [
      e,
      {
        list: grant,
        read: grant,
        create: grant,
        update: grant,
        delete: grant,
        ...(e === "Contact" || e === "Staff"
          ? {
              fields: {
                [e === "Contact" ? "email" : "work_email"]: { read: grant, update: grant },
              } as Record<string, { read: typeof grant; update: typeof grant }>,
            }
          : {}),
      },
    ]),
  ),
};

class MemoryRequestStore implements SubjectAccessRequestStore {
  readonly rows = new Map<string, SubjectAccessRequest>();
  private put(r: Record<string, unknown>): SubjectAccessRequest {
    const parsed = SubjectAccessRequestSchema.parse(r);
    this.rows.set(`${parsed.tenantId}/${parsed.id}`, parsed);
    return parsed;
  }
  async submit(input: SubjectAccessRequestSubmission): Promise<SubjectAccessRequest> {
    return this.put({
      id: input.requestId,
      tenantId: input.tenantId,
      subjectId: null,
      subjectEntity: input.subjectEntity,
      subjectField: input.subjectField,
      subjectIdentifierDigest: input.subjectIdentifierDigest,
      digestKeyVersion: input.digestKeyVersion,
      legalBasis: input.legalBasis,
      status: "submitted",
      submittedAt: input.submittedAt,
      submittedBy: input.submittedBy,
      submittedByContact: input.submittedByContact ?? null,
      deadlineAt: input.deadlineAt,
      deadlineTimeZone: input.deadlineTimeZone,
      extensionNoticeQueuedAt: null,
      deadlineExtendedAt: null,
      deadlineExtendedBy: null,
      deadlineExtensionReason: null,
      verifiedAt: null,
      verifiedBy: null,
      inProgressAt: null,
      completedAt: null,
      completedBy: null,
      rejectedAt: null,
      rejectedBy: null,
      rejectedReason: null,
      deferredUntil: null,
      deferralReason: null,
      requestedFormat: "json",
      includeDerivedData: false,
      nodeCount: 0,
      edgeCount: 0,
      bytesProduced: null,
      bundleSha256: null,
      bundleStorageUri: null,
      bundleEncryptionKeyFingerprint: null,
      deliveredAt: null,
    });
  }
  async read(tenantId: string, requestId: string): Promise<SubjectAccessRequest | null> {
    return this.rows.get(`${tenantId}/${requestId}`) ?? null;
  }
  async list(
    tenantId: string,
  ): Promise<{ readonly records: readonly SubjectAccessRequest[]; readonly unreadable: number }> {
    return {
      records: [...this.rows.values()].filter((r) => r.tenantId === tenantId),
      unreadable: 0,
    };
  }
  async transition(
    tenantId: string,
    requestId: string,
    from: readonly SubjectAccessStatus[],
    change: SubjectAccessRequestChange,
  ): Promise<SubjectAccessRequest | null> {
    const r = await this.read(tenantId, requestId);
    if (r === null || !from.includes(r.status)) return null;
    const { to, ...rest } = change;
    return this.put({ ...r, ...rest, status: to });
  }
  async extend(
    tenantId: string,
    requestId: string,
    e: SubjectAccessRequestExtension,
  ): Promise<SubjectAccessRequest | null> {
    const r = await this.read(tenantId, requestId);
    if (r === null) return null;
    const { expectedDeadlineAt: _e, ...rest } = e;
    return this.put({ ...r, ...rest });
  }
}

function person(id: string, roles: readonly string[] = ALL): ResolvedPrincipal {
  return {
    principalId: id,
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [...roles],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
  };
}

interface Harness {
  readonly entities: InMemoryEntityStore;
  readonly scheduled: (readonly SubjectErasureScheduledDeletion[])[];
  readonly requests: MemoryRequestStore;
  readonly acts: SubjectAccessRequestActEvent[];
  readonly audits: EntityWriteAuditEvent[];
  readonly proofs: SubjectErasureProofInput[];
  failFinish: boolean;
  call(
    route: keyof typeof SUBJECT_ACCESS_REQUEST_OPERATION_IDS,
    who: ResolvedPrincipal,
    opts?: {
      id?: string;
      body?: Record<string, unknown>;
      params?: Record<string, string>;
      query?: Record<string, string>;
    },
  ): Promise<HandlerOutput>;
}

function harness(
  manifest: Manifest = MANIFEST,
  erasure = true,
  entities: InMemoryEntityStore = new InMemoryEntityStore(),
  extras: Pick<SubjectErasureWiring, "schedule" | "retentionPeriods"> = {},
): Harness {
  const scheduled: (readonly SubjectErasureScheduledDeletion[])[] = [];
  const requests = new MemoryRequestStore();
  const acts: SubjectAccessRequestActEvent[] = [];
  const audits: EntityWriteAuditEvent[] = [];
  const proofs: SubjectErasureProofInput[] = [];
  let seq = 0;
  const wiring: SubjectErasureWiring = {
    describe: (proof) => ({
      manifestSha256: "ab".repeat(32),
      tombstoneId: `tomb_${proof.requestId}`,
    }),
    finishWithin: async ({ proof, from, completedAt, completedBy, scheduled: deletions }) => {
      if (h.failFinish) throw new Error("the proof could not be anchored");
      proofs.push(proof);
      scheduled.push(deletions);
      const request = await requests.transition(proof.tenantId, proof.requestId, from, {
        to: "complete",
        completedAt,
        completedBy,
        bundleSha256: "ab".repeat(32),
      });
      return { request, chainSequenceNumber: 7 };
    },
    ...extras,
  };
  const compiled = compileOperateServer(manifest, {
    store: entities,
    principalRoles: (p) => ({
      primaryRole: p?.grantedScopes[0] ?? "anonymous",
      secondaryRoles: p?.grantedScopes.slice(1) ?? [],
    }),
    clock: { now: () => new Date("2026-03-02T10:00:00.000Z") },
    entityAudit: {
      record: async (event) => {
        audits.push(event);
      },
    },
    subjectAccess: {
      roles: new Set(["dpo"]),
      ceiling: 1000,
      digestIdentifier: (t, e, f, v) => `digest(${t}|${e}.${f}|${v})`,
      record: async () => undefined,
      requests: {
        store: requests,
        recordAct: async (event) => {
          acts.push(event);
        },
        digestKeyVersion: 1,
        digestIdentifierAt: (version, t, e, f, v) =>
          version === 1 ? createHash("sha256").update(`${t}|${e}.${f}|${v}`).digest("hex") : null,
        warningDays: 7,
        newRequestId: () => {
          seq += 1;
          return `sar_erase${seq.toString().padStart(7, "0")}`;
        },
        ...(erasure ? { erasure: wiring } : {}),
      },
    },
  });
  const h: Harness = {
    entities,
    scheduled,
    requests,
    acts,
    audits,
    proofs,
    failFinish: false,
    async call(route, who, opts = {}) {
      const handler = compiled.handlers.resolve(SUBJECT_ACCESS_REQUEST_OPERATION_IDS[route]);
      if (handler === null) throw new Error(`no route ${route}`);
      const request = buildIncomingRequest({
        id: "req_erasure000000001",
        receivedAt: "2026-03-02T10:00:00.000Z",
        method: "POST",
        path: "/v1/meta/subject-access/requests",
        ...(opts.query !== undefined ? { query: opts.query } : {}),
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      });
      return handler({
        request,
        route: {} as never,
        principal: who,
        params: { ...(opts.id !== undefined ? { id: opts.id } : {}), ...opts.params },
        parsedBody: opts.body ?? null,
      });
    },
  };
  return h;
}

function json(out: HandlerOutput): { status: number; body: Record<string, unknown> } {
  if (out.kind !== "json") throw new Error(`expected json, got ${out.kind}`);
  return { status: out.status, body: out.body as Record<string, unknown> };
}

const VALUE = "Ann@Example.test";
const ALSO = [{ entity: "Staff", field: "work_email" }];

async function seed(
  h: Harness,
): Promise<{ contact: string; note: string; staff: string; claim: string; activity: string }> {
  const contact = String(
    (
      await h.entities.create(TENANT, "Contact", {
        email: "ann@example.test",
        full_name: "Ann Lee",
      })
    )["id"],
  );
  const note = String(
    (
      await h.entities.create(TENANT, "Note", { contact_id: contact, body: "called about renewal" })
    )["id"],
  );
  const staff = String(
    (
      await h.entities.create(TENANT, "Staff", {
        work_email: "ANN@example.test",
        given_name: "Ann",
        grade: "B2",
      })
    )["id"],
  );
  const claim = String(
    (await h.entities.create(TENANT, "Claim", { staff_id: staff, amount: 120 }))["id"],
  );
  const activity = String(
    (await h.entities.create(TENANT, "Activity", { contact_id: contact, subject: "renewal call" }))[
      "id"
    ],
  );
  // Somebody else, who must be untouched.
  await h.entities.create(TENANT, "Contact", { email: "bo@example.test", full_name: "Bo Diaz" });
  return { contact, note, staff, claim, activity };
}

async function verifiedErasure(h: Harness): Promise<string> {
  const submitted = json(
    await h.call("submit", person(ALICE), {
      body: { right: "erasure", entity: "Contact", field: "email", value: VALUE },
    }),
  );
  expect(submitted.status).toBe(201);
  const request = submitted.body["request"] as Record<string, unknown>;
  expect(request["right"]).toBe("erasure");
  const id = String(request["id"]);
  const verified = json(await h.call("verify", person(BOB), { id }));
  expect(verified.status).toBe(200);
  return id;
}

describe("per-person erasure (ADR-0615)", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("plans every record the walk reaches, deciding each from its entity's declaration", async () => {
    const ids = await seed(h);
    const id = await verifiedErasure(h);
    const out = json(
      await h.call("erasurePlan", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: ALSO },
      }),
    );
    expect(out.status).toBe(200);
    const plan = out.body["plan"] as Record<string, unknown>;
    const entries = plan["entries"] as Record<string, unknown>[];
    expect(entries.map((e) => `${String(e["entity"])}:${String(e["outcome"])}`).sort()).toEqual([
      "Contact:deleted",
      "Note:deleted",
      "Staff:anonymised",
    ]);
    const referencing = plan["referencing"] as Record<string, unknown>[];
    expect(referencing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entity: "Claim",
          recordId: ids.claim,
          afterErasure: "unchanged",
        }),
        expect.objectContaining({
          entity: "Activity",
          recordId: ids.activity,
          afterErasure: "reference_cleared",
        }),
      ]),
    );
    expect(String(plan["planSha256"])).toMatch(/^[0-9a-f]{64}$/);
    // The plan carries no value.
    expect(JSON.stringify(out.body)).not.toContain("ann@example.test");
    expect(h.acts.map((a) => a.act)).toContain("erasure_planned");
  });

  it("erases exactly the plan as the verifier, leaves everyone else alone, and completes the request", async () => {
    const ids = await seed(h);
    const id = await verifiedErasure(h);
    const plan = json(
      await h.call("erasurePlan", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: ALSO },
      }),
    ).body["plan"] as Record<string, unknown>;
    const out = json(
      await h.call("erase", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: ALSO, planSha256: plan["planSha256"] },
      }),
    );
    expect(out.status).toBe(200);
    expect((out.body["request"] as Record<string, unknown>)["status"]).toBe("complete");
    expect((out.body["erasure"] as Record<string, unknown>)["tombstoneId"]).toBe(`tomb_${id}`);

    expect(await h.entities.get(TENANT, "Contact", ids.contact)).toBeNull();
    expect(await h.entities.get(TENANT, "Note", ids.note)).toBeNull();
    const staff = await h.entities.get(TENANT, "Staff", ids.staff);
    expect(staff?.["grade"]).toBe("B2");
    expect(staff?.["given_name"]).toBe(
      `erased-${subjectErasureToken(TENANT, "Staff", ids.staff, "given_name")}`,
    );
    // An optional identifier is cleared rather than marked.
    expect(staff?.["work_email"] ?? null).toBeNull();
    expect(await h.entities.get(TENANT, "Claim", ids.claim)).not.toBeNull();
    expect((await h.entities.list(TENANT, "Contact")).map((c) => c["full_name"])).toEqual([
      "Bo Diaz",
    ]);

    // The proof lists every record and no value.
    expect(h.proofs).toHaveLength(1);
    const proof = h.proofs[0]!;
    expect(proof.executedBy).toBe(BOB);
    expect(proof.approvedBy).toBe(ALICE);
    expect(proof.entries.map((e) => e.entity).sort()).toEqual(["Contact", "Note", "Staff"]);
    expect(JSON.stringify(proof)).not.toContain("example.test");

    // Every write left its audit row, with the person's values withheld.
    const rows = h.audits.filter((a) => a.requestId === "req_erasure000000001");
    expect(rows.map((r) => `${r.entity}:${r.action}`).sort()).toEqual([
      "Contact:delete",
      "Note:delete",
      "Staff:update",
    ]);
    const text = JSON.stringify(rows);
    expect(text).not.toContain("example.test");
    expect(text).not.toContain("Ann Lee");
    expect(text).not.toContain("called about renewal");
    expect(text).toContain("subject_erasure");
  });

  it("refuses an erase whose digest is not the reviewed plan's, writing nothing", async () => {
    const ids = await seed(h);
    const id = await verifiedErasure(h);
    const out = json(
      await h.call("erase", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: ALSO, planSha256: "0".repeat(64) },
      }),
    );
    expect(out.status).toBe(409);
    expect(out.body["error"]).toBe("subject_erasure_plan_changed");
    expect(await h.entities.get(TENANT, "Contact", ids.contact)).not.toBeNull();
  });

  it("rolls everything back when the proof cannot be written", async () => {
    const ids = await seed(h);
    const id = await verifiedErasure(h);
    const plan = json(
      await h.call("erasurePlan", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: ALSO },
      }),
    ).body["plan"] as Record<string, unknown>;
    h.failFinish = true;
    await expect(
      h.call("erase", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: ALSO, planSha256: plan["planSha256"] },
      }),
    ).rejects.toThrow("the proof could not be anchored");
    expect(await h.entities.get(TENANT, "Contact", ids.contact)).not.toBeNull();
    expect(await h.entities.get(TENANT, "Note", ids.note)).not.toBeNull();
    expect((await h.entities.get(TENANT, "Staff", ids.staff))?.["given_name"]).toBe("Ann");
    expect((await h.requests.read(TENANT, id))?.status).toBe("verified");
    expect(h.acts.map((a) => a.act)).toContain("act_not_applied");
  });

  it("refuses the submitter as the executor: the verifier erases", async () => {
    await seed(h);
    const id = await verifiedErasure(h);
    const out = json(await h.call("erasurePlan", person(ALICE), { id, body: { value: VALUE } }));
    expect(out.status).toBe(403);
    expect(out.body["error"]).toBe("subject_erasure_executor_not_verifier");
  });

  it("refuses a value that is not the one submitted", async () => {
    await seed(h);
    const id = await verifiedErasure(h);
    const out = json(
      await h.call("erasurePlan", person(BOB), { id, body: { value: "someone@else.test" } }),
    );
    expect(out.status).toBe(422);
    expect(out.body["error"]).toBe("subject_identifier_mismatch");
  });

  it("refuses by name an entity among the person's records that declares nothing", async () => {
    const undeclared: Manifest = {
      ...MANIFEST,
      entities: (MANIFEST.entities ?? []).map((e) => {
        if (e.name !== "Note") return e;
        const { erasure: _dropped, ...rest } = e;
        return rest;
      }),
    };
    h = harness(undeclared);
    const ids = await seed(h);
    const id = await verifiedErasure(h);
    const out = json(await h.call("erasurePlan", person(BOB), { id, body: { value: VALUE } }));
    expect(out.status).toBe(422);
    expect(out.body["error"]).toBe("subject_erasure_undeclared");
    expect(out.body["entities"]).toEqual(["Note"]);
    expect(await h.entities.get(TENANT, "Note", ids.note)).not.toBeNull();
  });

  it("refuses a deletion a restrict reference would block, before writing anything", async () => {
    const deleteStaff: Manifest = {
      ...MANIFEST,
      entities: (MANIFEST.entities ?? []).map((e) =>
        e.name === "Staff" ? { ...e, erasure: { action: "delete" as const, reason: "test" } } : e,
      ),
    };
    h = harness(deleteStaff);
    const ids = await seed(h);
    const id = await verifiedErasure(h);
    const out = json(
      await h.call("erasurePlan", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: ALSO },
      }),
    );
    expect(out.status).toBe(409);
    expect(out.body["error"]).toBe("subject_erasure_delete_restricted");
    expect(out.body["references"]).toEqual([
      { entity: "Claim", recordId: ids.claim, via: "staff_id -> Staff" },
    ]);
  });

  it("refuses an erasure request on a deployment that does not run them", async () => {
    h = harness(MANIFEST, false);
    const out = json(
      await h.call("submit", person(ALICE), {
        body: { right: "erasure", entity: "Contact", field: "email", value: VALUE },
      }),
    );
    expect(out.status).toBe(422);
    expect(out.body["error"]).toBe("subject_erasure_not_served");
  });

  it("refuses fulfilling an erasure request as an export", async () => {
    await seed(h);
    const id = await verifiedErasure(h);
    const out = json(await h.call("fulfil", person(BOB), { id, body: { value: VALUE } }));
    expect(out.status).toBe(409);
    expect(out.body["error"]).toBe("subject_access_request_right_mismatch");
  });
});

describe("erasure helpers", () => {
  it("indexes identifiers and anonymised fields as personal for the audit trail", () => {
    const index = auditPersonalFieldIndex(MANIFEST);
    expect([...(index.get("Contact") ?? [])]).toEqual(["email"]);
    expect([...(index.get("Staff") ?? [])].sort()).toEqual(["given_name", "work_email"]);
  });

  it("replaces each field deterministically from the declaration alone", () => {
    const a = anonymiseBody(MANIFEST, TENANT, "Staff", "s1", ["work_email", "given_name"]);
    const b = anonymiseBody(MANIFEST, TENANT, "Staff", "s1", ["work_email", "given_name"]);
    expect(a).toEqual(b);
    expect(a["work_email"]).toBeNull();
    expect(String(a["given_name"])).toMatch(/^erased-[0-9a-f]{12}$/);
  });
});

/** The in-memory store with many-to-many links, which `InMemoryEntityStore` lacks. */
class LinkingStore extends InMemoryEntityStore {
  readonly links: { tenant: string; left: string; right: string; leftId: string; rightId: string }[] =
    [];
  async listLinks(
    tenantId: string,
    left: string,
    right: string,
    opts: { readonly leftId?: string; readonly rightId?: string },
  ): Promise<ReadonlyArray<{ leftId: string; rightId: string }>> {
    return this.links
      .filter(
        (l) =>
          l.tenant === tenantId &&
          l.left === left &&
          l.right === right &&
          (opts.leftId === undefined || l.leftId === opts.leftId) &&
          (opts.rightId === undefined || l.rightId === opts.rightId),
      )
      .map((l) => ({ leftId: l.leftId, rightId: l.rightId }));
  }
  async link(t: string, left: string, right: string, leftId: string, rightId: string): Promise<void> {
    this.links.push({ tenant: t, left, right, leftId, rightId });
  }
  async unlink(
    t: string,
    left: string,
    right: string,
    leftId: string,
    rightId: string,
  ): Promise<boolean> {
    const i = this.links.findIndex(
      (l) =>
        l.tenant === t &&
        l.left === left &&
        l.right === right &&
        l.leftId === leftId &&
        l.rightId === rightId,
    );
    if (i < 0) return false;
    this.links.splice(i, 1);
    return true;
  }
}

const FOLLOW_UPS: Manifest = {
  manifestVersion: "1.0",
  meta: { name: "Erasure follow-ups", slug: "test/erasure-follow-ups", version: "1.0.0" },
  entities: [
    {
      name: "Contact",
      erasure: { action: "delete", reason: "a contact is only the person's details" },
      fields: [
        { name: "email", type: { kind: "email" }, classification: "pii", dataSubject: true },
        { name: "full_name", type: { kind: "text" } },
      ],
    },
    { name: "Course", fields: [{ name: "title", type: { kind: "text" } }] },
    {
      name: "Booking",
      fields: [
        {
          name: "contact_id",
          type: { kind: "reference", target: "Contact" },
          erasure: "clear",
        },
        { name: "room", type: { kind: "text" } },
      ],
    },
    {
      name: "Receipt",
      erasure: {
        action: "retain",
        reason: "a receipt is a tax record",
        obligation: "tax_records_7y",
      },
      fields: [
        {
          name: "payer_email",
          type: { kind: "email" },
          classification: "pii",
          dataSubject: true,
        },
        { name: "amount", type: { kind: "integer" } },
      ],
    },
  ],
  relations: [
    { kind: "many_to_many", left: "Course", right: "Contact" },
    { kind: "many_to_one", from: "Booking", field: "contact_id", to: "Contact", onDelete: "restrict" },
  ],
  roles: { dpo: { name: "dpo" as RoleName } },
  permissions: Object.fromEntries(
    ["Contact", "Course", "Booking", "Receipt"].map((e) => [
      e,
      {
        list: grant,
        read: grant,
        create: grant,
        update: grant,
        delete: grant,
        ...(e === "Contact" || e === "Receipt"
          ? {
              fields: {
                [e === "Contact" ? "email" : "payer_email"]: { read: grant, update: grant },
              } as Record<string, { read: typeof grant; update: typeof grant }>,
            }
          : {}),
      },
    ]),
  ),
};

const RECEIPT_TOO = [{ entity: "Receipt", field: "payer_email" }];

async function seedFollowUps(
  h: Harness,
  store: LinkingStore,
): Promise<{ contact: string; course: string; booking: string; receipt: string }> {
  const contact = String(
    (await h.entities.create(TENANT, "Contact", { email: "ann@example.test", full_name: "Ann" }))[
      "id"
    ],
  );
  const course = String((await h.entities.create(TENANT, "Course", { title: "First aid" }))["id"]);
  const other = String((await h.entities.create(TENANT, "Course", { title: "Other" }))["id"]);
  const booking = String(
    (await h.entities.create(TENANT, "Booking", { contact_id: contact, room: "B2" }))["id"],
  );
  const receipt = String(
    (await h.entities.create(TENANT, "Receipt", { payer_email: "ann@example.test", amount: 40 }))[
      "id"
    ],
  );
  await store.link(TENANT, "Course", "Contact", course, contact);
  // A link nobody erases: another contact's.
  const bo = String(
    (await h.entities.create(TENANT, "Contact", { email: "bo@example.test" }))["id"],
  );
  await store.link(TENANT, "Course", "Contact", other, bo);
  return { contact, course, booking, receipt };
}

describe("per-person erasure follow-ups (ADR-0621)", () => {
  it("plans the links, the declared reference clear and the scheduled deletion, then does exactly that", async () => {
    const store = new LinkingStore();
    const h = harness(FOLLOW_UPS, true, store);
    const ids = await seedFollowUps(h, store);
    const id = await verifiedErasure(h);
    const planned = json(
      await h.call("erasurePlan", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: RECEIPT_TOO },
      }),
    );
    expect(planned.status).toBe(200);
    const plan = planned.body["plan"] as SubjectErasurePlan;
    expect(plan.linked).toEqual([
      expect.objectContaining({
        association: "Course-Contact",
        ownEntity: "Contact",
        ownId: ids.contact,
        linkedEntity: "Course",
        linkedId: ids.course,
        afterErasure: "link_removed",
      }),
    ]);
    expect(plan.referencing).toEqual([
      expect.objectContaining({
        entity: "Booking",
        recordId: ids.booking,
        afterErasure: "reference_cleared_by_erasure",
        target: { entity: "Contact", recordId: ids.contact },
        targetOutcome: "deleted",
      }),
    ]);
    const receipt = plan.entries.find((e) => e.entity === "Receipt");
    expect(receipt).toMatchObject({ outcome: "retained", retentionPeriodYears: 7 });
    expect(plan.counts).toMatchObject({
      deleted: 1,
      retained: 1,
      referencesCleared: 1,
      linked: 1,
      linksRemoved: 1,
      deletionsScheduled: 1,
    });
    // The deletion is shown as it would be scheduled now, outside the digest.
    expect(planned.body["scheduledDeletionsIfErasedNow"]).toEqual([
      expect.objectContaining({ entity: "Receipt", recordId: ids.receipt }),
    ]);

    const out = json(
      await h.call("erase", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: RECEIPT_TOO, planSha256: plan.planSha256 },
      }),
    );
    expect(out.status).toBe(200);
    expect(await h.entities.get(TENANT, "Contact", ids.contact)).toBeNull();
    expect((await h.entities.get(TENANT, "Booking", ids.booking))?.["contact_id"] ?? null).toBe(
      null,
    );
    expect(await h.entities.get(TENANT, "Receipt", ids.receipt)).not.toBeNull();
    expect(store.links.map((l) => l.leftId)).not.toContain(ids.course);
    expect(store.links).toHaveLength(1);

    const proof = h.proofs[0]!;
    expect(proof.linksRemoved).toEqual([
      expect.objectContaining({ association: "Course-Contact", leftId: ids.course }),
    ]);
    expect(proof.referencing).toEqual([
      expect.objectContaining({ entity: "Booking", afterErasure: "reference_cleared_by_erasure" }),
    ]);
    expect(proof.entries.find((e) => e.entity === "Receipt")?.retainUntil).toBe(
      "2034-03-02T10:00:00.000Z",
    );
    expect(h.scheduled).toEqual([
      [
        {
          action: "delete",
          entity: "Receipt",
          recordId: ids.receipt,
          obligation: "tax_records_7y",
          retainUntil: "2034-03-02T10:00:00.000Z",
          depth: expect.any(Number) as number,
          periodYears: 7,
        },
      ],
    ]);
    const rows = h.audits.filter((a) => a.requestId === "req_erasure000000001");
    expect(rows.map((r) => `${r.entity}:${r.action}`).sort()).toEqual([
      "Booking:update",
      "Contact:delete",
      "Contact:unlink",
    ]);
    expect(JSON.stringify(rows)).not.toContain("example.test");
  });

  it("refuses the plan by name when the link cannot be removed by the executor", async () => {
    const store = new LinkingStore();
    const noUpdate: Manifest = {
      ...FOLLOW_UPS,
      permissions: {
        ...FOLLOW_UPS.permissions,
        Contact: {
          list: grant,
          read: grant,
          create: grant,
          delete: grant,
          fields: { email: { read: grant } },
        },
      },
    };
    const h = harness(noUpdate, true, store);
    const ids = await seedFollowUps(h, store);
    const id = await verifiedErasure(h);
    const out = json(
      await h.call("erasurePlan", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: RECEIPT_TOO },
      }),
    );
    expect(out.status).toBe(403);
    expect(out.body["refusals"]).toEqual([
      { entity: "Contact", reason: "association_unlink_not_granted" },
    ]);
    expect(store.links).toHaveLength(2);
    expect(await h.entities.get(TENANT, "Contact", ids.contact)).not.toBeNull();
  });

  it("refuses a restrict reference with no declared clear, naming the declaration that would fix it", async () => {
    const store = new LinkingStore();
    const undeclared: Manifest = {
      ...FOLLOW_UPS,
      entities: (FOLLOW_UPS.entities ?? []).map((e) =>
        e.name === "Booking"
          ? {
              ...e,
              fields: e.fields.map((f) =>
                f.name === "contact_id" ? { name: f.name, type: f.type } : f,
              ),
            }
          : e,
      ),
    };
    const h = harness(undeclared, true, store);
    await seedFollowUps(h, store);
    const id = await verifiedErasure(h);
    const out = json(
      await h.call("erasurePlan", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: RECEIPT_TOO },
      }),
    );
    expect(out.status).toBe(409);
    expect(JSON.stringify(out.body)).toContain('erasure: \\"clear\\"');
  });
});

describe("scheduledDeletionsOf (ADR-0621)", () => {
  it("schedules a retained record with a period and leaves one with no end", () => {
    const plan = {
      entries: [
        {
          entity: "Receipt",
          recordId: "r1",
          relation: "subject",
          outcome: "retained",
          obligation: "tax_records_7y",
          retentionPeriodYears: 7,
          reason: "x",
        },
        {
          entity: "Case",
          recordId: "c1",
          relation: "subject",
          outcome: "retained",
          obligation: "pharmacovigilance_records",
          reason: "x",
        },
        { entity: "Contact", recordId: "k1", relation: "subject", outcome: "deleted", reason: "x" },
      ],
    } as unknown as SubjectErasurePlan;
    expect(
      scheduledDeletionsOf(plan, "2026-03-02T10:00:00.000Z", new Map([["Receipt:r1", 3]])),
    ).toEqual([
      {
        action: "delete",
        entity: "Receipt",
        recordId: "r1",
        obligation: "tax_records_7y",
        retainUntil: "2034-03-02T10:00:00.000Z",
        depth: 3,
        periodYears: 7,
      },
    ]);
  });

  it("schedules a review for a record with no period, and deletes at the company's longer period (ADR-0629)", () => {
    const plan = {
      entries: [
        {
          entity: "Receipt",
          recordId: "r1",
          relation: "subject",
          outcome: "retained",
          obligation: "tax_records_7y",
          retentionPeriodYears: 10,
          retentionPeriodSource: "company",
          reason: "x",
        },
        {
          entity: "Case",
          recordId: "c1",
          relation: "subject",
          outcome: "retained",
          obligation: "pharmacovigilance_records",
          reviewEveryYears: 1,
          reason: "x",
        },
      ],
    } as unknown as SubjectErasurePlan;
    expect(scheduledDeletionsOf(plan, "2026-03-02T10:00:00.000Z", new Map())).toEqual([
      {
        action: "delete",
        entity: "Receipt",
        recordId: "r1",
        obligation: "tax_records_7y",
        retainUntil: "2037-03-02T10:00:00.000Z",
        depth: 0,
        periodYears: 10,
      },
      {
        action: "review",
        entity: "Case",
        recordId: "c1",
        obligation: "pharmacovigilance_records",
        retainUntil: "2027-03-02T10:00:00.000Z",
        depth: 0,
      },
    ]);
  });
});

// ── ADR-0629: the schedule route, the company's periods, and reviews ──────────────────────────────

class MemoryPeriods {
  readonly rows = new Map<string, SubjectErasureRetentionPeriod>();
  readonly events: SubjectErasureRetentionPeriodEvent[] = [];
  failRecord = false;
  failRead = false;
  async read(tenantId: string): Promise<readonly SubjectErasureRetentionPeriod[]> {
    if (this.failRead) throw new Error("unreadable");
    return [...this.rows.entries()].filter(([k]) => k.startsWith(`${tenantId}/`)).map(([, v]) => v);
  }
  readonly redates: { obligation: string; statutoryYears: number }[] = [];
  readonly reviewEvents: SubjectErasureReviewIntervalEvent[] = [];
  async set(
    tenantId: string,
    obligation: SubjectErasureRetentionPeriod["obligation"],
    years: number | null,
    setBy: string,
    at: string,
    redate: { readonly statutoryYears: number } | null,
  ): Promise<SubjectErasureRedateResult> {
    const key = `${tenantId}/${obligation}`;
    const was = this.rows.get(key);
    if (years === null) {
      if (was !== undefined) this.rows.set(key, { ...was, years: null });
    } else {
      this.rows.set(key, { obligation, years, reviewEveryMonths: null, setBy, setAt: at });
    }
    if (redate !== null) this.redates.push({ obligation, statutoryYears: redate.statutoryYears });
    return { redated: redate === null ? 0 : 2, skippedClaimed: redate === null ? 0 : 1 };
  }
  async setReviewInterval(
    tenantId: string,
    obligation: SubjectErasureRetentionPeriod["obligation"],
    months: number | null,
    setBy: string,
    at: string,
  ): Promise<void> {
    const key = `${tenantId}/${obligation}`;
    const was = this.rows.get(key);
    if (months === null) {
      if (was !== undefined) this.rows.set(key, { ...was, reviewEveryMonths: null });
    } else {
      this.rows.set(key, { obligation, years: null, reviewEveryMonths: months, setBy, setAt: at });
    }
  }
  async record(event: SubjectErasureRetentionPeriodEvent): Promise<void> {
    if (this.failRecord) throw new Error("no audit");
    this.events.push(event);
  }
  async recordReviewInterval(event: SubjectErasureReviewIntervalEvent): Promise<void> {
    if (this.failRecord) throw new Error("no audit");
    this.reviewEvents.push(event);
  }
  readonly previews: { obligation: string; years: number; statutoryYears: number }[] = [];
  failPreview = false;
  async previewRedate(
    _tenantId: string,
    obligation: SubjectErasureRetentionPeriod["obligation"],
    years: number,
    statutoryYears: number,
  ): Promise<SubjectErasureRedatePreview> {
    if (this.failPreview) throw new Error("unreadable");
    this.previews.push({ obligation, years, statutoryYears });
    return {
      wouldMove: 3,
      skippedClaimed: 1,
      withoutRecordedPeriod: 2,
      byShift: [
        { years: years - 9, rows: 1 },
        { years: years - statutoryYears, rows: 2 },
      ],
    };
  }
}

describe("the company's retention periods (ADR-0629)", () => {
  it("lists every obligation with its statutory period, and none of the company's at first", async () => {
    const periods = new MemoryPeriods();
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), { retentionPeriods: periods });
    const out = json(await h.call("retentionPeriods", person(BOB)));
    expect(out.status).toBe(200);
    const data = out.body["data"] as Record<string, unknown>[];
    const tax = data.find((d) => d["obligation"] === "tax_records_7y");
    expect(tax).toMatchObject({ statutoryYears: 7, companyYears: null, effectiveYears: 7 });
    const pv = data.find((d) => d["obligation"] === "pharmacovigilance_records");
    expect(pv).toMatchObject({ statutoryYears: null, reviewEveryYears: 1, effectiveYears: null });
    expect(out.body["marginYears"]).toBe(1);
  });

  it("lengthens a period, records it first, and refuses a shorter one, a non-obligation and no period", async () => {
    const periods = new MemoryPeriods();
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), { retentionPeriods: periods });
    const set = (obligation: string, body: Record<string, unknown>) =>
      h.call("retentionPeriodSet", person(BOB), { params: { obligation }, body });
    const longer = json(await set("tax_records_7y", { years: 10 }));
    expect(longer.status).toBe(200);
    expect(
      (longer.body["data"] as Record<string, unknown>[]).find(
        (d) => d["obligation"] === "tax_records_7y",
      ),
    ).toMatchObject({ companyYears: 10, effectiveYears: 10, setBy: BOB });
    expect(periods.events).toEqual([
      expect.objectContaining({
        obligation: "tax_records_7y",
        statutoryYears: 7,
        previousYears: null,
        years: 10,
        act: "retention_period_set",
        actorUserId: BOB,
      }),
    ]);
    expect(json(await set("tax_records_7y", { years: 6 })).body["error"]).toBe(
      "subject_erasure_retention_period_refused",
    );
    expect(json(await set("tax_records_7y", { years: 7.5 })).status).toBe(422);
    expect(json(await set("forever", { years: 9 })).status).toBe(422);
    expect(json(await set("pharmacovigilance_records", { years: 9 })).status).toBe(422);
    expect(json(await set("tax_records_7y", {})).status).toBe(400);
    expect(json(await set("tax_records_7y", { years: 10, why: "x" })).status).toBe(400);
    // Nothing the refusals touched changed.
    expect(periods.rows.get(`${TENANT}/tax_records_7y`)?.years).toBe(10);
    // null returns to the statutory period, and so does setting the statutory figure itself.
    expect(json(await set("tax_records_7y", { years: null })).status).toBe(200);
    expect(periods.rows.get(`${TENANT}/tax_records_7y`)?.years).toBeNull();
    expect(periods.events.at(-1)).toMatchObject({ previousYears: 10, years: null });
  });

  it("does not change a period it could not record", async () => {
    const periods = new MemoryPeriods();
    periods.failRecord = true;
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), { retentionPeriods: periods });
    const out = json(
      await h.call("retentionPeriodSet", person(BOB), {
        params: { obligation: "tax_records_7y" },
        body: { years: 10 },
      }),
    );
    expect(out.status).toBe(503);
    expect(out.body["error"]).toBe("subject_access_unrecordable");
    expect(periods.rows.size).toBe(0);
  });

  it("refuses a shared credential, a person without the role, and a deployment without erasure", async () => {
    const periods = new MemoryPeriods();
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), { retentionPeriods: periods });
    expect(json(await h.call("retentionPeriods", person(BOB, ["clerk"]))).status).toBe(403);
    expect(
      json(await h.call("retentionPeriods", { ...person(BOB), principalKind: "service_account" }))
        .body["error"],
    ).toBe("subject_access_request_needs_person");
    const none = harness(FOLLOW_UPS, false);
    expect(json(await none.call("retentionPeriods", person(BOB))).body["error"]).toBe(
      "subject_erasure_not_served",
    );
    expect(json(await none.call("erasureSchedule", person(BOB))).body["error"]).toBe(
      "subject_erasure_not_served",
    );
  });

  it("plans and schedules with the company's longer period, and refuses a plan when the periods are unreadable", async () => {
    const store = new LinkingStore();
    const periods = new MemoryPeriods();
    periods.rows.set(`${TENANT}/tax_records_7y`, {
      obligation: "tax_records_7y",
      years: 10,
      reviewEveryMonths: null,
      setBy: BOB,
      setAt: "2026-01-01T00:00:00.000Z",
    });
    const h = harness(FOLLOW_UPS, true, store, { retentionPeriods: periods });
    const ids = await seedFollowUps(h, store);
    const id = await verifiedErasure(h);
    const planned = json(
      await h.call("erasurePlan", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: RECEIPT_TOO },
      }),
    );
    expect(planned.status).toBe(200);
    const plan = planned.body["plan"] as SubjectErasurePlan;
    expect(plan.entries.find((e) => e.entity === "Receipt")).toMatchObject({
      retentionPeriodYears: 10,
      retentionPeriodSource: "company",
    });
    const out = json(
      await h.call("erase", person(BOB), {
        id,
        body: { value: VALUE, alsoIdentifiedBy: RECEIPT_TOO, planSha256: plan.planSha256 },
      }),
    );
    expect(out.status).toBe(200);
    expect(h.scheduled[0]).toEqual([
      expect.objectContaining({
        action: "delete",
        recordId: ids.receipt,
        retainUntil: "2037-03-02T10:00:00.000Z",
      }),
    ]);

    periods.failRead = true;
    const id2 = await verifiedErasure(h);
    const refused = json(
      await h.call("erasurePlan", person(BOB), { id: id2, body: { value: VALUE } }),
    );
    expect(refused.status).toBe(503);
    expect(refused.body["error"]).toBe("subject_erasure_retention_periods_unreadable");
  });
});

const unusedScheduleActs: Omit<SubjectErasureScheduleSource, "list"> = {
  read: async () => null,
  retry: async () => ({ kind: "changed" }),
  close: async () => ({ kind: "changed" }),
  record: async () => undefined,
};

describe("the erasure schedule route (ADR-0629)", () => {
  const entry = (status: SubjectErasureScheduleEntry["status"]): SubjectErasureScheduleEntry => ({
    id: `00000000-0000-4000-8000-${status.padStart(12, "0").slice(-12).replace(/[^0-9a-f]/g, "0")}`,
    requestId: "sar_erase0000001",
    entity: "Receipt",
    recordId: "r1",
    obligation: "tax_records_7y",
    action: "delete",
    retainUntil: "2034-03-02T10:00:00.000Z",
    status,
    attempts: 0,
    remindersSent: 0,
    lastError: null,
    completedAt: null,
    closedBy: null,
    closedAt: null,
    closeReason: null,
  });

  it("lists the schedule, filtered by status, and counts unreadable rows", async () => {
    const seen: unknown[] = [];
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), {
      schedule: {
        ...unusedScheduleActs,
        list: async (tenantId, opts) => {
          seen.push({ tenantId, ...opts });
          return { records: [entry("scheduled")], unreadable: 2 };
        },
      },
    });
    const out = json(
      await h.call("erasureSchedule", person(BOB), { query: { status: "scheduled,failed", limit: "9999" } }),
    );
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ unreadable: 2, limit: 500 });
    expect(seen).toEqual([{ tenantId: TENANT, statuses: ["scheduled", "failed"], limit: 500 }]);
    expect(
      json(await h.call("erasureSchedule", person(BOB), { query: { status: "lost" } })).status,
    ).toBe(400);
  });

  it("answers 503 rather than an empty list when the schedule cannot be read", async () => {
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), {
      schedule: {
        ...unusedScheduleActs,
        list: async () => {
          throw new Error("down");
        },
      },
    });
    const out = json(await h.call("erasureSchedule", person(BOB)));
    expect(out.status).toBe(503);
    expect(out.body["error"]).toBe("subject_erasure_schedule_unreadable");
  });
});

// ── ADR-0638: retry and close a schedule row, the review interval, and re-dating ──────────────────

class MemorySchedule implements SubjectErasureScheduleSource {
  readonly rows = new Map<string, SubjectErasureScheduleEntry>();
  readonly events: SubjectErasureScheduleEvent[] = [];
  readonly order: string[] = [];
  claimed = new Set<string>();
  failRecord = false;
  failRead = false;
  /** Moves a row behind the route's back between its read and its write. */
  sneak: ((row: SubjectErasureScheduleEntry) => SubjectErasureScheduleEntry) | null = null;

  async list(): Promise<{ records: SubjectErasureScheduleEntry[]; unreadable: number }> {
    return { records: [...this.rows.values()], unreadable: 0 };
  }
  async read(tenantId: string, id: string): Promise<SubjectErasureScheduleEntry | null> {
    if (this.failRead) throw new Error("unreadable");
    return tenantId === TENANT ? (this.rows.get(id) ?? null) : null;
  }
  private take(id: string): SubjectErasureScheduleEntry | undefined {
    const row = this.rows.get(id);
    if (row !== undefined && this.sneak !== null) {
      const moved = this.sneak(row);
      this.rows.set(id, moved);
      return moved;
    }
    return row;
  }
  async retry(_tenantId: string, id: string) {
    this.order.push("write");
    const row = this.take(id);
    if (row === undefined || row.status !== "failed") return { kind: "changed" as const };
    const entry = { ...row, status: "scheduled" as const };
    this.rows.set(id, entry);
    return { kind: "written" as const, entry };
  }
  async close(
    _tenantId: string,
    id: string,
    from: readonly SubjectErasureScheduleStatus[],
    by: string,
    at: string,
    reason: string,
  ) {
    this.order.push("write");
    const row = this.take(id);
    if (row === undefined || !from.includes(row.status)) return { kind: "changed" as const };
    if (this.claimed.has(id)) return { kind: "claimed" as const };
    const entry = {
      ...row,
      status: "closed" as const,
      closedBy: by,
      closedAt: at,
      closeReason: reason,
    };
    this.rows.set(id, entry);
    return { kind: "written" as const, entry };
  }
  async record(event: SubjectErasureScheduleEvent): Promise<void> {
    if (this.failRecord) throw new Error("no audit");
    this.order.push(`record:${event.act}`);
    this.events.push(event);
  }
}

const ROW_FAILED = "00000000-0000-4000-8000-00000000f001";
const ROW_WAITING = "00000000-0000-4000-8000-00000000f002";
const ROW_REVIEW = "00000000-0000-4000-8000-00000000f003";

function scheduleRow(
  id: string,
  action: "delete" | "review",
  status: SubjectErasureScheduleStatus,
): SubjectErasureScheduleEntry {
  return {
    id,
    requestId: "sar_erase0000001",
    entity: action === "review" ? "Case" : "Receipt",
    recordId: id.slice(-4),
    obligation: action === "review" ? "pharmacovigilance_records" : "tax_records_7y",
    action,
    retainUntil: "2026-01-01T00:00:00.000Z",
    status,
    attempts: status === "failed" ? 1 : 0,
    remindersSent: 0,
    lastError: status === "failed" ? "document_locked: posted" : null,
    completedAt: null,
    closedBy: null,
    closedAt: null,
    closeReason: null,
  };
}

function scheduleHarness(): { h: Harness; schedule: MemorySchedule } {
  const schedule = new MemorySchedule();
  schedule.rows.set(ROW_FAILED, scheduleRow(ROW_FAILED, "delete", "failed"));
  schedule.rows.set(ROW_WAITING, scheduleRow(ROW_WAITING, "delete", "scheduled"));
  schedule.rows.set(ROW_REVIEW, scheduleRow(ROW_REVIEW, "review", "scheduled"));
  return { h: harness(FOLLOW_UPS, true, new InMemoryEntityStore(), { schedule }), schedule };
}

describe("retrying and closing a schedule row (ADR-0638)", () => {
  it("retries a failed row, recording the act before the write", async () => {
    const { h, schedule } = scheduleHarness();
    const out = json(
      await h.call("erasureScheduleRetry", person(BOB), { params: { scheduleId: ROW_FAILED } }),
    );
    expect(out.status).toBe(200);
    expect((out.body["entry"] as SubjectErasureScheduleEntry).status).toBe("scheduled");
    expect(schedule.order).toEqual(["record:retried", "write"]);
    expect(schedule.events[0]).toMatchObject({
      scheduleId: ROW_FAILED,
      fromStatus: "failed",
      toStatus: "scheduled",
      act: "retried",
      actorUserId: BOB,
      entity: "Receipt",
    });
  });

  it("refuses to retry a row that has not failed, and an unknown or malformed id", async () => {
    const { h, schedule } = scheduleHarness();
    const waiting = json(
      await h.call("erasureScheduleRetry", person(BOB), { params: { scheduleId: ROW_WAITING } }),
    );
    expect(waiting.status).toBe(409);
    expect(waiting.body).toMatchObject({
      error: "subject_erasure_schedule_transition_refused",
      status: "scheduled",
      action: "delete",
    });
    const unknown = json(
      await h.call("erasureScheduleRetry", person(BOB), {
        params: { scheduleId: "00000000-0000-4000-8000-00000000ffff" },
      }),
    );
    expect(unknown.body["error"]).toBe("subject_erasure_schedule_row_not_found");
    expect(
      json(await h.call("erasureScheduleRetry", person(BOB), { params: { scheduleId: "x" } }))
        .status,
    ).toBe(400);
    expect(
      json(
        await h.call("erasureScheduleRetry", person(BOB), {
          params: { scheduleId: ROW_FAILED },
          body: { force: true },
        }),
      ).status,
    ).toBe(400);
    expect(schedule.events).toEqual([]);
  });

  it("closes a failed deletion with a reason, and keeps the reason out of the record", async () => {
    const { h, schedule } = scheduleHarness();
    const out = json(
      await h.call("erasureScheduleClose", person(BOB), {
        params: { scheduleId: ROW_FAILED },
        body: { reason: "  deleted by hand after the lock was released  " },
      }),
    );
    expect(out.status).toBe(200);
    expect(out.body["entry"]).toMatchObject({
      status: "closed",
      closedBy: BOB,
      closeReason: "deleted by hand after the lock was released",
    });
    expect(schedule.order).toEqual(["record:closed", "write"]);
    expect(JSON.stringify(schedule.events)).not.toContain("lock was released");
  });

  it("refuses to close a waiting deletion, but closes a waiting review", async () => {
    const { h } = scheduleHarness();
    const close = (scheduleId: string) =>
      h.call("erasureScheduleClose", person(BOB), {
        params: { scheduleId },
        body: { reason: "the obligation ended" },
      });
    const waiting = json(await close(ROW_WAITING));
    expect(waiting.status).toBe(409);
    expect(waiting.body["error"]).toBe("subject_erasure_schedule_transition_refused");
    const review = json(await close(ROW_REVIEW));
    expect(review.status).toBe(200);
    expect((review.body["entry"] as SubjectErasureScheduleEntry).status).toBe("closed");
    const again = json(await close(ROW_REVIEW));
    expect(again.body).toMatchObject({ status: "closed", action: "review" });
  });

  it("requires a reason of 1 to 500 characters", async () => {
    const { h, schedule } = scheduleHarness();
    for (const body of [{}, { reason: "   " }, { reason: "x".repeat(501) }, { reason: 7 }]) {
      const out = json(
        await h.call("erasureScheduleClose", person(BOB), {
          params: { scheduleId: ROW_FAILED },
          body,
        }),
      );
      expect(out.status, JSON.stringify(body)).toBe(400);
    }
    expect(schedule.events).toEqual([]);
  });

  it("writes nothing it could not record, and says so when a row moved first or a sweep holds it", async () => {
    const { h, schedule } = scheduleHarness();
    schedule.failRecord = true;
    const unrecorded = json(
      await h.call("erasureScheduleRetry", person(BOB), { params: { scheduleId: ROW_FAILED } }),
    );
    expect(unrecorded.status).toBe(503);
    expect(unrecorded.body["error"]).toBe("subject_access_unrecordable");
    expect(schedule.rows.get(ROW_FAILED)?.status).toBe("failed");
    expect(schedule.order).toEqual([]);

    schedule.failRecord = false;
    schedule.sneak = (row) => ({ ...row, status: "scheduled" });
    const moved = json(
      await h.call("erasureScheduleRetry", person(BOB), { params: { scheduleId: ROW_FAILED } }),
    );
    expect(moved.status).toBe(409);
    expect(moved.body["error"]).toBe("subject_erasure_schedule_row_changed");
    expect(schedule.events.map((e) => e.act)).toEqual(["retried", "act_not_applied"]);

    schedule.sneak = null;
    schedule.claimed.add(ROW_REVIEW);
    const busy = json(
      await h.call("erasureScheduleClose", person(BOB), {
        params: { scheduleId: ROW_REVIEW },
        body: { reason: "ended" },
      }),
    );
    expect(busy.status).toBe(409);
    expect(busy.body["error"]).toBe("subject_erasure_schedule_row_busy");
    expect(schedule.events.at(-1)?.act).toBe("act_not_applied");
  });

  it("refuses a person without the role, a shared credential, an unreadable row and no erasure", async () => {
    const { h, schedule } = scheduleHarness();
    const call = (who: ResolvedPrincipal) =>
      h.call("erasureScheduleRetry", who, { params: { scheduleId: ROW_FAILED } });
    expect(json(await call(person(BOB, ["clerk"]))).body["error"]).toBe(
      "subject_access_role_required",
    );
    expect(
      json(await call({ ...person(BOB), principalKind: "service_account" })).body["error"],
    ).toBe("subject_access_request_needs_person");
    schedule.failRead = true;
    expect(json(await call(person(BOB))).body["error"]).toBe(
      "subject_erasure_schedule_unreadable",
    );
    const none = harness(FOLLOW_UPS, false);
    expect(
      json(
        await none.call("erasureScheduleClose", person(BOB), {
          params: { scheduleId: ROW_FAILED },
          body: { reason: "x" },
        }),
      ).body["error"],
    ).toBe("subject_erasure_not_served");
  });
});

describe("the company's review interval (ADR-0638)", () => {
  it("sets a review interval in months, records it first, and returns to the default", async () => {
    const periods = new MemoryPeriods();
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), { retentionPeriods: periods });
    const set = (obligation: string, body: Record<string, unknown>) =>
      h.call("reviewIntervalSet", person(BOB), { params: { obligation }, body });
    const six = json(await set("pharmacovigilance_records", { months: 6 }));
    expect(six.status).toBe(200);
    expect(
      (six.body["data"] as Record<string, unknown>[]).find(
        (d) => d["obligation"] === "pharmacovigilance_records",
      ),
    ).toMatchObject({ companyReviewEveryMonths: 6, effectiveReviewEveryMonths: 6, setBy: BOB });
    expect(six.body).toMatchObject({ reviewIntervalMinMonths: 1, reviewIntervalMaxMonths: 36 });
    expect(periods.reviewEvents).toEqual([
      expect.objectContaining({
        obligation: "pharmacovigilance_records",
        defaultMonths: 12,
        previousMonths: null,
        months: 6,
        act: "review_interval_set",
      }),
    ]);
    // The default itself is stored as no company interval.
    expect(json(await set("pharmacovigilance_records", { months: 12 })).status).toBe(200);
    expect(periods.rows.get(`${TENANT}/pharmacovigilance_records`)?.reviewEveryMonths).toBeNull();
    expect(periods.reviewEvents.at(-1)).toMatchObject({ previousMonths: 6, months: null });
  });

  it("refuses an interval out of bounds, a fraction, and one for an obligation with a period", async () => {
    const periods = new MemoryPeriods();
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), { retentionPeriods: periods });
    const set = async (obligation: string, body: Record<string, unknown>) =>
      json(await h.call("reviewIntervalSet", person(BOB), { params: { obligation }, body }));
    for (const months of [0, 37, 2.5, "6"]) {
      const out = await set("pharmacovigilance_records", { months });
      expect(out.status, String(months)).toBe(422);
      expect(out.body["error"]).toBe("subject_erasure_review_interval_refused");
    }
    expect((await set("tax_records_7y", { months: 6 })).status).toBe(422);
    expect((await set("tax_records_7y", { months: null })).status).toBe(422);
    expect((await set("pharmacovigilance_records", {})).status).toBe(400);
    expect(periods.reviewEvents).toEqual([]);
  });

  it("schedules the first review with the company's interval", () => {
    const plan = {
      entries: [
        {
          entity: "Case",
          recordId: "c1",
          relation: "subject",
          outcome: "retained",
          obligation: "pharmacovigilance_records",
          reviewEveryMonths: 3,
          reason: "x",
        },
      ],
    } as unknown as SubjectErasurePlan;
    expect(scheduledDeletionsOf(plan, "2026-03-02T10:00:00.000Z", new Map())).toEqual([
      expect.objectContaining({ action: "review", retainUntil: "2026-06-02T10:00:00.000Z" }),
    ]);
  });
});

describe("re-dating the deletions already scheduled (ADR-0638)", () => {
  it("re-dates only when asked, and only on a lengthening", async () => {
    const periods = new MemoryPeriods();
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), { retentionPeriods: periods });
    const set = async (body: Record<string, unknown>) =>
      json(
        await h.call("retentionPeriodSet", person(BOB), {
          params: { obligation: "tax_records_7y" },
          body,
        }),
      );
    const plain = await set({ years: 9 });
    expect(plain.status).toBe(200);
    expect(plain.body["redate"]).toBeNull();
    expect(periods.redates).toEqual([]);

    const longer = await set({ years: 12, redateScheduled: true });
    expect(longer.status).toBe(200);
    expect(longer.body["redate"]).toEqual({ redated: 2, skippedClaimed: 1 });
    expect(periods.redates).toEqual([{ obligation: "tax_records_7y", statutoryYears: 7 }]);
    expect(periods.events.at(-1)).toMatchObject({ years: 12, redateScheduled: true });

    const eventsBefore = periods.events.length;
    for (const body of [
      { years: 10, redateScheduled: true },
      { years: 12, redateScheduled: true },
      { years: null, redateScheduled: true },
    ]) {
      const out = await set(body);
      expect(out.status, JSON.stringify(body)).toBe(422);
      expect(out.body["error"]).toBe("subject_erasure_redate_not_lengthening");
    }
    expect((await set({ years: 13, redateScheduled: "yes" })).status).toBe(400);
    // Refused before anything was recorded or written.
    expect(periods.events.length).toBe(eventsBefore);
    expect(periods.rows.get(`${TENANT}/tax_records_7y`)?.years).toBe(12);
  });
});

describe("a dry run of a period change (ADR-0648)", () => {
  function setUp() {
    const periods = new MemoryPeriods();
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), { retentionPeriods: periods });
    const set = async (body: Record<string, unknown>) =>
      json(
        await h.call("retentionPeriodSet", person(BOB), {
          params: { obligation: "tax_records_7y" },
          body,
        }),
      );
    return { periods, set };
  }

  it("counts what a re-date would move, and records and writes nothing", async () => {
    const { periods, set } = setUp();
    const out = await set({ years: 11, redateScheduled: true, dryRun: true });
    expect(out.status).toBe(200);
    expect(out.body["dryRun"]).toBe(true);
    expect(out.body["proposed"]).toEqual({
      obligation: "tax_records_7y",
      statutoryYears: 7,
      previousYears: null,
      years: 11,
      effectiveYears: 11,
      redateScheduled: true,
    });
    expect(out.body["preview"]).toEqual({
      wouldMove: 3,
      skippedClaimed: 1,
      withoutRecordedPeriod: 2,
      byShift: [
        { years: 2, rows: 1 },
        { years: 4, rows: 2 },
      ],
    });
    expect(periods.previews).toEqual([{ obligation: "tax_records_7y", years: 11, statutoryYears: 7 }]);
    // Nothing recorded, nothing written, no re-date run: the obligations as they stand.
    expect(periods.events).toEqual([]);
    expect(periods.redates).toEqual([]);
    expect(periods.rows.size).toBe(0);
    const tax = (out.body["data"] as readonly Record<string, unknown>[]).find(
      (r) => r["obligation"] === "tax_records_7y",
    );
    expect(tax?.["companyYears"]).toBeNull();
  });

  it("asks no preview when no re-date is asked", async () => {
    const { periods, set } = setUp();
    const out = await set({ years: 11, dryRun: true });
    expect(out.status).toBe(200);
    expect(out.body["preview"]).toBeNull();
    expect(periods.previews).toEqual([]);
    expect(periods.events).toEqual([]);
  });

  it("refuses exactly what the real change refuses, before any count", async () => {
    const { periods, set } = setUp();
    const short = await set({ years: 5, redateScheduled: true, dryRun: true });
    expect(short.status).toBe(422);
    expect(short.body["error"]).toBe("subject_erasure_retention_period_refused");
    const notLonger = await set({ years: null, redateScheduled: true, dryRun: true });
    expect(notLonger.status).toBe(422);
    expect(notLonger.body["error"]).toBe("subject_erasure_redate_not_lengthening");
    expect((await set({ years: 9, dryRun: "yes" })).status).toBe(400);
    expect(periods.previews).toEqual([]);
  });

  it("answers 503 when the rows cannot be counted, rather than a zero", async () => {
    const { periods, set } = setUp();
    periods.failPreview = true;
    const out = await set({ years: 11, redateScheduled: true, dryRun: true });
    expect(out.status).toBe(503);
    expect(out.body["error"]).toBe("subject_erasure_retention_periods_unreadable");
  });
});
