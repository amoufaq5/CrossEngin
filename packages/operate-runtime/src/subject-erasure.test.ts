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
  type SubjectErasureRetentionPeriod,
  type SubjectErasureRetentionPeriodEvent,
  type SubjectErasureScheduleEntry,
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
  async set(
    tenantId: string,
    obligation: SubjectErasureRetentionPeriod["obligation"],
    years: number | null,
    setBy: string,
    at: string,
  ): Promise<void> {
    const key = `${tenantId}/${obligation}`;
    if (years === null) this.rows.delete(key);
    else this.rows.set(key, { obligation, years, setBy, setAt: at });
  }
  async record(event: SubjectErasureRetentionPeriodEvent): Promise<void> {
    if (this.failRecord) throw new Error("no audit");
    this.events.push(event);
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
    expect(periods.rows.size).toBe(0);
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
  });

  it("lists the schedule, filtered by status, and counts unreadable rows", async () => {
    const seen: unknown[] = [];
    const h = harness(FOLLOW_UPS, true, new InMemoryEntityStore(), {
      schedule: {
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
