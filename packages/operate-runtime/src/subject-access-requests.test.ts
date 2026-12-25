import { createHash } from "node:crypto";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { RoleDefinition, RoleName } from "@crossengin/auth";
import {
  SubjectAccessRequestSchema,
  type SubjectAccessRequest,
  type SubjectAccessStatus,
} from "@crossengin/data-lineage";
import type { Manifest } from "@crossengin/kernel/manifest";
import { beforeEach, describe, expect, it } from "vitest";

import type { SubjectAccessExportEvent } from "./subject-access.js";
import {
  buildSubjectAccessRequestRoutes,
  SUBJECT_ACCESS_REQUEST_DESCRIPTIONS,
  SUBJECT_ACCESS_REQUEST_OPERATION_IDS,
  SUBJECT_ACCESS_REQUEST_REFUSALS,
  type SubjectAccessRequestActEvent,
  type SubjectAccessRequestChange,
  type SubjectAccessRequestExtension,
  type SubjectAccessRequestStore,
  type SubjectAccessRequestSubmission,
} from "./subject-access-requests.js";
import { InMemoryEntityStore } from "./store.js";
import { buildClassifiedFieldIndex } from "./write-mask.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";
const ALICE = "00000000-0000-4000-8000-0000000000aa";
const BOB = "00000000-0000-4000-8000-0000000000bb";

const MANIFEST: Manifest = {
  manifestVersion: "1.0",
  meta: { name: "Requests test", slug: "test/requests", version: "1.0.0" },
  entities: [
    {
      name: "Person",
      fields: [
        { name: "email", type: { kind: "email" }, classification: "pii", dataSubject: true },
        { name: "full_name", type: { kind: "text" }, classification: "pii" },
      ],
    },
  ],
  roles: { dpo: { name: "dpo" as RoleName }, clerk: { name: "clerk" as RoleName } },
  permissions: {
    Person: {
      read: { roles: ["dpo"] },
      fields: { email: { read: { roles: ["dpo"] } }, full_name: { read: { roles: ["dpo"] } } },
    },
  },
};

/** A store that keeps rows in a map and honours each write's precondition, as the Postgres one does. */
class MemoryRequestStore implements SubjectAccessRequestStore {
  readonly rows = new Map<string, SubjectAccessRequest>();
  failNextWrite = false;
  /** As the Postgres store with an extension-notice recorder: a contact on file is told (ADR-0600). */
  queuesNotices = false;

  private put(r: Record<string, unknown>): SubjectAccessRequest {
    const parsed = SubjectAccessRequestSchema.parse(r);
    this.rows.set(`${parsed.tenantId}/${parsed.id}`, parsed);
    return parsed;
  }

  async submit(input: SubjectAccessRequestSubmission): Promise<SubjectAccessRequest> {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error("insert refused");
    }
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
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    });
  }

  async read(tenantId: string, requestId: string): Promise<SubjectAccessRequest | null> {
    return this.rows.get(`${tenantId}/${requestId}`) ?? null;
  }

  async list(
    tenantId: string,
    opts: { readonly statuses: readonly SubjectAccessStatus[] | null; readonly limit: number },
  ): Promise<{ readonly records: readonly SubjectAccessRequest[]; readonly unreadable: number }> {
    const records = [...this.rows.values()]
      .filter(
        (r) =>
          r.tenantId === tenantId && (opts.statuses === null || opts.statuses.includes(r.status)),
      )
      .slice(0, opts.limit);
    return { records, unreadable: 0 };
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
    if (r === null || r.deadlineExtendedAt !== null || r.deadlineAt !== e.expectedDeadlineAt)
      return null;
    const { expectedDeadlineAt: _expected, ...rest } = e;
    const queued =
      this.queuesNotices && r.submittedByContact !== null ? e.deadlineExtendedAt : null;
    return this.put({ ...r, ...rest, extensionNoticeQueuedAt: queued });
  }
}

function principal(
  id: string,
  roles: readonly string[],
  kind: ResolvedPrincipal["principalKind"] = "user",
): ResolvedPrincipal {
  return {
    principalId: id,
    tenantId: TENANT,
    principalKind: kind,
    authScheme: "bearer_jwt",
    grantedScopes: [...roles],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
  };
}

interface Harness {
  readonly store: MemoryRequestStore;
  readonly acts: SubjectAccessRequestActEvent[];
  readonly exports: SubjectAccessExportEvent[];
  clock: { now: () => Date };
  setNow(iso: string): void;
  failRecord: boolean;
  call(
    route: keyof typeof SUBJECT_ACCESS_REQUEST_OPERATION_IDS,
    who: ResolvedPrincipal | null,
    opts?: { id?: string; body?: Record<string, unknown> | null; query?: Record<string, string> },
  ): Promise<HandlerOutput>;
}

function harness(
  opts: { readonly timeZone?: () => Promise<string | null>; readonly queuesNotices?: boolean } = {},
): Harness {
  const store = new MemoryRequestStore();
  store.queuesNotices = opts.queuesNotices === true;
  const acts: SubjectAccessRequestActEvent[] = [];
  const exports: SubjectAccessExportEvent[] = [];
  const entities = new InMemoryEntityStore();
  let current = new Date("2026-01-31T10:00:00.000Z");
  let seq = 0;
  const h: Harness = {
    store,
    acts,
    exports,
    clock: { now: () => current },
    setNow(iso) {
      current = new Date(iso);
    },
    failRecord: false,
    async call(route, who, opts = {}) {
      const def = routes.find((r) => r.operationId === SUBJECT_ACCESS_REQUEST_OPERATION_IDS[route]);
      if (def === undefined) throw new Error(`no route ${route}`);
      const request = buildIncomingRequest({
        id: "req_requests00000001",
        receivedAt: current.toISOString(),
        method: def.method,
        path: "/v1/meta/subject-access/requests",
        query: opts.query ?? {},
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      });
      return def.handler({
        request,
        route: {} as never,
        principal: who,
        params: opts.id !== undefined ? { id: opts.id } : {},
        parsedBody: opts.body ?? null,
      });
    },
  };
  const routes = buildSubjectAccessRequestRoutes({
    store: entities,
    permissions: MANIFEST.permissions ?? {},
    roles: new Map(Object.entries(MANIFEST.roles ?? {})) as ReadonlyMap<RoleName, RoleDefinition>,
    principalRoles: (p) => ({
      primaryRole: p?.grantedScopes[0] ?? "anonymous",
      secondaryRoles: p?.grantedScopes.slice(1) ?? [],
    }),
    classifiedFields: buildClassifiedFieldIndex(MANIFEST),
    clock: h.clock,
    manifest: MANIFEST,
    options: {
      roles: new Set(["dpo"]),
      ceiling: 1000,
      digestIdentifier: (t, e, f, v) => `digest(${t}|${e}.${f}|${v})`,
      record: async (event) => {
        exports.push(event);
      },
    },
    requests: {
      store,
      recordAct: async (event) => {
        if (h.failRecord) throw new Error("audit down");
        acts.push(event);
      },
      digestKeyVersion: 1,
      digestIdentifierAt: (version, t, e, f, v) =>
        version === 1 ? createHash("sha256").update(`${t}|${e}.${f}|${v}`).digest("hex") : null,
      warningDays: 7,
      ...(opts.timeZone !== undefined ? { timeZoneFor: opts.timeZone } : {}),
      ...(opts.queuesNotices !== undefined ? { queuesExtensionNotices: opts.queuesNotices } : {}),
      newRequestId: () => {
        seq += 1;
        return `sar_test${seq.toString().padStart(8, "0")}`;
      },
    },
  });
  return h;
}

function body(out: HandlerOutput): Record<string, unknown> {
  if (out.kind !== "json") throw new Error("expected json");
  return out.body as Record<string, unknown>;
}
function status(out: HandlerOutput): number {
  if (out.kind !== "json") throw new Error("expected json");
  return out.status;
}
function req(out: HandlerOutput): Record<string, unknown> {
  return body(out)["request"] as Record<string, unknown>;
}
function deadline(out: HandlerOutput): Record<string, unknown> {
  return req(out)["deadline"] as Record<string, unknown>;
}

const DPO_ALICE = principal(ALICE, ["dpo"]);
const DPO_BOB = principal(BOB, ["dpo"]);

describe("subject access requests", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  async function submitted(): Promise<string> {
    const out = await h.call("submit", DPO_ALICE, {
      body: { right: "access", entity: "Person", field: "email", value: "Ann@Example.test" },
    });
    expect(status(out)).toBe(201);
    return String(req(out)["id"]);
  }

  it("computes the deadline from receipt, one calendar month, clamped to the month's last day", async () => {
    const out = await h.call("submit", DPO_ALICE, {
      body: { right: "access", entity: "Person", field: "email", value: "ann@example.test" },
    });
    expect(status(out)).toBe(201);
    expect(deadline(out)["at"]).toBe("2026-02-28T23:59:59.999Z");
    expect(req(out)["right"]).toBe("access");
    expect(req(out)["subject"]).toEqual({ entity: "Person", field: "email" });
  });

  it("records the submission before writing, with the digest and never the value", async () => {
    await submitted();
    expect(h.acts.map((a) => a.act)).toEqual(["submitted"]);
    const text = JSON.stringify(h.acts[0]);
    expect(text).not.toContain("ann@example.test");
    expect(text).not.toContain("Ann@Example.test");
    expect(h.acts[0]?.facts?.["identifierDigest"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("stores the digest of the comparison form, so case does not change it", async () => {
    const id = await submitted();
    const stored = await h.store.read(TENANT, id);
    const again = await h.call("submit", DPO_ALICE, {
      body: { right: "portability", entity: "Person", field: "email", value: "ann@example.test" },
    });
    const other = await h.store.read(TENANT, String(req(again)["id"]));
    expect(other?.subjectIdentifierDigest).toBe(stored?.subjectIdentifierDigest);
    expect(other?.legalBasis).toBe("gdpr_article_20");
  });

  it("refuses a body naming the submitter or the deadline", async () => {
    const out = await h.call("submit", DPO_ALICE, {
      body: {
        right: "access",
        entity: "Person",
        field: "email",
        value: "x",
        deadlineAt: "2030-01-01T00:00:00Z",
      },
    });
    expect(status(out)).toBe(400);
    expect(body(out)["error"]).toBe("subject_access_request_invalid");
  });

  it("refuses a field that is not a data subject identifier, naming the ones that are", async () => {
    const out = await h.call("submit", DPO_ALICE, {
      body: { right: "access", entity: "Person", field: "full_name", value: "Ann" },
    });
    expect(status(out)).toBe(422);
    expect(body(out)["identifiers"]).toEqual(["Person.email"]);
  });

  it("refuses a caller with no grant, and a credential naming no person", async () => {
    const clerk = await h.call("submit", principal(ALICE, ["clerk"]), {
      body: { right: "access" },
    });
    expect(body(clerk)["error"]).toBe("subject_access_role_required");
    for (const kind of ["service_account", "agent"] as const) {
      const out = await h.call("submit", principal(ALICE, ["dpo"], kind), {
        body: { right: "access", entity: "Person", field: "email", value: "x" },
      });
      expect(status(out)).toBe(403);
      expect(body(out)["error"]).toBe("subject_access_request_needs_person");
    }
    expect(h.store.rows.size).toBe(0);
  });

  it("refuses the submitter verifying their own request, in any letter case, and lets another person", async () => {
    const id = await submitted();
    const self = await h.call("verify", principal(ALICE.toUpperCase(), ["dpo"]), { id });
    expect(status(self)).toBe(403);
    expect(body(self)["error"]).toBe("subject_access_verifier_is_submitter");
    const other = await h.call("verify", DPO_BOB, { id });
    expect(status(other)).toBe(200);
    expect(req(other)["status"]).toBe("verified");
    expect(req(other)["verifiedBy"]).toBe(BOB);
    const twice = await h.call("verify", DPO_BOB, { id });
    expect(body(twice)["error"]).toBe("subject_access_request_transition_refused");
  });

  it("refuses fulfilling before verification", async () => {
    const id = await submitted();
    const out = await h.call("fulfil", DPO_BOB, { id, body: { value: "ann@example.test" } });
    expect(status(out)).toBe(409);
  });

  it("fulfils with the export, records its digest on the request, and refuses a different identifier", async () => {
    const id = await submitted();
    await h.call("verify", DPO_BOB, { id });
    const wrong = await h.call("fulfil", DPO_BOB, { id, body: { value: "someone@example.test" } });
    expect(status(wrong)).toBe(422);
    expect(body(wrong)["error"]).toBe("subject_identifier_mismatch");
    const out = await h.call("fulfil", DPO_BOB, { id, body: { value: "ANN@example.test" } });
    expect(status(out)).toBe(200);
    expect(req(out)["status"]).toBe("complete");
    const sha = body(out)["exportSha256"];
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect(req(out)["exportSha256"]).toBe(sha);
    expect(h.exports).toHaveLength(1);
    expect(h.acts.map((a) => a.act)).toEqual(["submitted", "verified", "fulfilled"]);
    expect(h.acts[2]?.facts?.["exportSha256"]).toBe(sha);
  });

  it("requires a reason to reject, and says when the refusal is past the deadline", async () => {
    const id = await submitted();
    const none = await h.call("reject", DPO_BOB, { id, body: { reason: "   " } });
    expect(status(none)).toBe(400);
    h.setNow("2026-03-02T00:00:00.000Z");
    const late = await h.call("reject", DPO_BOB, { id, body: { reason: "manifestly unfounded" } });
    expect(status(late)).toBe(200);
    expect(body(late)["answeredLate"]).toBe(true);
    expect(deadline(late)["standing"]).toBe("answered_late");
    expect(JSON.stringify(h.acts)).not.toContain("manifestly unfounded");
  });

  it("extends once, from receipt, with a reason, and refuses a second extension", async () => {
    const id = await submitted();
    const noReason = await h.call("extend", DPO_BOB, { id, body: { months: 2, reason: "" } });
    expect(body(noReason)["refusal"]).toBe("reason_not_stated");
    const tooMuch = await h.call("extend", DPO_BOB, { id, body: { months: 3, reason: "complex" } });
    expect(body(tooMuch)["refusal"]).toBe("extension_out_of_range");
    const out = await h.call("extend", DPO_BOB, {
      id,
      body: { months: 2, reason: "many systems to search" },
    });
    expect(status(out)).toBe(200);
    expect(deadline(out)["at"]).toBe("2026-04-30T23:59:59.999Z");
    expect(deadline(out)["extendable"]).toBe(false);
    const again = await h.call("extend", DPO_BOB, {
      id,
      body: { months: 1, reason: "still more" },
    });
    expect(status(again)).toBe(422);
    expect(body(again)["refusal"]).toBe("already_extended");
  });

  it("refuses an extension once the deadline has passed", async () => {
    const id = await submitted();
    h.setNow("2026-03-01T00:00:00.000Z");
    const out = await h.call("extend", DPO_BOB, { id, body: { months: 2, reason: "late" } });
    expect(body(out)["refusal"]).toBe("deadline_already_passed");
  });

  it("refuses an act it cannot record, writing nothing", async () => {
    h.failRecord = true;
    const out = await h.call("submit", DPO_ALICE, {
      body: { right: "access", entity: "Person", field: "email", value: "x@example.test" },
    });
    expect(status(out)).toBe(503);
    expect(body(out)["error"]).toBe("subject_access_unrecordable");
    expect(h.store.rows.size).toBe(0);
  });

  it("records that a recorded act was not applied when the write throws", async () => {
    h.store.failNextWrite = true;
    await expect(
      h.call("submit", DPO_ALICE, {
        body: { right: "access", entity: "Person", field: "email", value: "x@example.test" },
      }),
    ).rejects.toThrow("insert refused");
    expect(h.acts.map((a) => a.act)).toEqual(["submitted", "act_not_applied"]);
  });

  it("lists the tenant's requests with their standing, and filters to the unanswered", async () => {
    const id = await submitted();
    await submitted();
    await h.call("reject", DPO_BOB, { id, body: { reason: "duplicate" } });
    const all = await h.call("list", DPO_BOB);
    expect((body(all)["data"] as unknown[]).length).toBe(2);
    const open = await h.call("list", DPO_BOB, { query: { status: "unanswered" } });
    expect((body(open)["data"] as unknown[]).length).toBe(1);
    const bad = await h.call("list", DPO_BOB, { query: { status: "nope" } });
    expect(status(bad)).toBe(400);
  });

  it("does not find another tenant's request", async () => {
    const id = await submitted();
    const out = await h.call("read", { ...DPO_BOB, tenantId: OTHER_TENANT }, { id });
    expect(status(out)).toBe(404);
  });
});

describe("the controller's calendar and the extension notice (ADR-0600)", () => {
  const submit = (h: Harness, extra: Record<string, unknown> = {}) =>
    h.call("submit", DPO_ALICE, {
      body: {
        right: "access",
        entity: "Person",
        field: "email",
        value: "ann@example.test",
        ...extra,
      },
    });

  it("counts from the receipt day in the tenant's zone, and says which zone", async () => {
    const h = harness({ timeZone: async () => "Asia/Dubai" });
    h.setNow("2026-01-10T21:00:00.000Z"); // already the 11th in Dubai
    const out = await submit(h);
    expect(status(out)).toBe(201);
    expect(deadline(out)["at"]).toBe("2026-02-11T19:59:59.999Z");
    expect(deadline(out)["timeZone"]).toBe("Asia/Dubai");
    expect(body(out)["deadlineZone"]).toEqual({
      timeZone: "Asia/Dubai",
      source: "tenant_settings",
    });
  });

  it("falls back to UTC and names why: unset, unresolvable, unreadable", async () => {
    for (const [read, source] of [
      [async () => null, "utc_unset"],
      [async () => "Mars/Olympus", "utc_unresolvable"],
      [async () => Promise.reject(new Error("settings down")), "utc_unreadable"],
    ] as const) {
      const h = harness({ timeZone: read });
      h.setNow("2026-01-10T21:00:00.000Z");
      const out = await submit(h);
      expect(status(out), source).toBe(201);
      expect(deadline(out)["at"]).toBe("2026-02-10T23:59:59.999Z");
      expect(body(out)["deadlineZone"]).toEqual({ timeZone: "UTC", source });
    }
  });

  it("records a contact address it never returns, and refuses one that is not an address", async () => {
    const h = harness();
    const bad = await submit(h, { contactEmail: "not an address" });
    expect(status(bad)).toBe(400);
    const out = await submit(h, { contactEmail: " ann@example.test " });
    expect(status(out)).toBe(201);
    expect(req(out)["contactAddressOnFile"]).toBe(true);
    expect(JSON.stringify(body(out))).not.toContain("ann@example.test");
    expect((await h.store.read(TENANT, String(req(out)["id"])))?.submittedByContact).toBe(
      "ann@example.test",
    );
  });

  it("says on the extension whether the subject was told, and why not", async () => {
    const queued = harness({ queuesNotices: true });
    const withContact = String(
      req(await submit(queued, { contactEmail: "ann@example.test" }))["id"],
    );
    const told = await queued.call("extend", DPO_BOB, {
      id: withContact,
      body: { months: 1, reason: "complex" },
    });
    expect(status(told)).toBe(200);
    expect(body(told)["subjectNotice"]).toMatchObject({ queued: true, channel: "email" });
    expect(deadline(told)["extensionNoticeQueuedAt"]).not.toBeNull();

    const noContact = String(req(await submit(queued))["id"]);
    const untold = await queued.call("extend", DPO_BOB, {
      id: noContact,
      body: { months: 1, reason: "complex" },
    });
    expect(body(untold)["subjectNotice"]).toMatchObject({
      queued: false,
      reason: "no_contact_address",
    });

    const unwired = harness();
    const id = String(req(await submit(unwired, { contactEmail: "ann@example.test" }))["id"]);
    const off = await unwired.call("extend", DPO_BOB, {
      id,
      body: { months: 1, reason: "complex" },
    });
    expect(body(off)["subjectNotice"]).toMatchObject({
      queued: false,
      reason: "notices_not_recorded",
    });
  });
});

describe("the API description", () => {
  it("declares every route's refusals and description", () => {
    for (const route of Object.keys(
      SUBJECT_ACCESS_REQUEST_OPERATION_IDS,
    ) as (keyof typeof SUBJECT_ACCESS_REQUEST_OPERATION_IDS)[]) {
      expect(SUBJECT_ACCESS_REQUEST_REFUSALS[route].length).toBeGreaterThan(0);
      expect(SUBJECT_ACCESS_REQUEST_DESCRIPTIONS[route]).toBeDefined();
    }
  });

  // The document has one component per code, so a code declared twice must say one thing; two
  // sentences for one code refused the whole document on a deployment mounting the erasure routes
  // (found live by ADR-0621).
  it("declares each refusal code with one body across every route", () => {
    const seen = new Map<string, string>();
    for (const refusals of Object.values(SUBJECT_ACCESS_REQUEST_REFUSALS)) {
      for (const r of refusals) {
        const body = JSON.stringify({ sentence: r.sentence, properties: r.properties ?? null });
        expect(seen.get(r.code) ?? body, r.code).toBe(body);
        seen.set(r.code, body);
      }
    }
  });
});
