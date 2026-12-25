import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { RoleDefinition, RoleName } from "@crossengin/auth";
import { validateManifest, type Manifest } from "@crossengin/kernel/manifest";
import { beforeEach, describe, expect, it } from "vitest";

import {
  buildSubjectAccessHandler,
  SUBJECT_ACCESS_EXPORT_FORMAT,
  type SubjectAccessExport,
  type SubjectAccessExportEvent,
  type SubjectAccessOptions,
} from "./subject-access.js";
import {
  InMemoryEntityStore,
  ListSurfaceUnserveable,
  type EntityStore,
  type ListPage,
  type ListQuery,
} from "./store.js";
import { buildClassifiedFieldIndex } from "./write-mask.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";
const ADMIN_ID = "00000000-0000-4000-8000-0000000000aa";

const read = (...roles: string[]) => ({ roles });

const MANIFEST: Manifest = {
  manifestVersion: "1.0",
  meta: { name: "Subject test", slug: "test/subject", version: "1.0.0" },
  entities: [
    {
      name: "Person",
      fields: [
        { name: "email", type: { kind: "email" }, classification: "pii", dataSubject: true },
        { name: "national_id", type: { kind: "text" }, classification: "pii", dataSubject: true },
        { name: "full_name", type: { kind: "text" }, classification: "pii" },
        { name: "manager_id", type: { kind: "reference", target: "Person" } },
        { name: "note", type: { kind: "text" } },
      ],
    },
    {
      name: "Visit",
      fields: [
        { name: "person_id", type: { kind: "reference", target: "Person" } },
        { name: "reason", type: { kind: "text" } },
      ],
    },
    {
      name: "Observation",
      fields: [
        { name: "visit_id", type: { kind: "reference", target: "Visit" } },
        { name: "value", type: { kind: "text" } },
      ],
    },
    {
      name: "Task",
      fields: [
        { name: "assignee_id", type: { kind: "reference", target: "Person" } },
        { name: "title", type: { kind: "text" } },
      ],
    },
    {
      name: "Ledger",
      fields: [{ name: "memo", type: { kind: "text" }, classification: "commercial_sensitive" }],
    },
  ],
  relations: [
    { kind: "one_to_many", from: "Person", field: "visits", to: "Visit", onDelete: "cascade" },
    {
      kind: "many_to_one",
      from: "Observation",
      field: "visit_id",
      to: "Visit",
      onDelete: "cascade",
    },
    { kind: "many_to_one", from: "Task", field: "assignee_id", to: "Person", onDelete: "set_null" },
  ],
  roles: {
    dpo: { name: "dpo" as RoleName },
    clerk: { name: "clerk" as RoleName },
  },
  permissions: {
    Person: {
      read: read("dpo", "clerk"),
      fields: {
        email: { read: read("dpo", "clerk") },
        national_id: { read: read("dpo") },
        full_name: { read: read("dpo", "clerk") },
      },
    },
    Visit: { read: read("dpo") },
    Observation: { read: read("dpo") },
    Task: { read: read("dpo", "clerk") },
    Ledger: { read: read("dpo") },
  },
};

function principal(
  roles: readonly string[],
  kind: ResolvedPrincipal["principalKind"] = "user",
  tenant = TENANT,
): ResolvedPrincipal {
  return {
    principalId: ADMIN_ID,
    tenantId: tenant,
    principalKind: kind,
    authScheme: "bearer_jwt",
    grantedScopes: [...roles],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
  };
}

const principalRoles = (p: ResolvedPrincipal | null) => ({
  primaryRole: p?.grantedScopes[0] ?? "anonymous",
  secondaryRoles: p?.grantedScopes.slice(1) ?? [],
});

interface Harness {
  readonly store: EntityStore;
  readonly events: SubjectAccessExportEvent[];
  handler: (input: {
    principal: ResolvedPrincipal | null;
    body: Record<string, unknown> | null;
  }) => Promise<HandlerOutput>;
}

function harness(
  store: EntityStore,
  overrides: Partial<SubjectAccessOptions> = {},
  manifest: Manifest = MANIFEST,
): Harness {
  const events: SubjectAccessExportEvent[] = [];
  const handler = buildSubjectAccessHandler({
    store,
    permissions: manifest.permissions ?? {},
    roles: new Map(Object.entries(manifest.roles ?? {})) as ReadonlyMap<RoleName, RoleDefinition>,
    principalRoles,
    classifiedFields: buildClassifiedFieldIndex(manifest),
    clock: { now: () => new Date("2026-12-12T10:00:00.000Z") },
    manifest,
    options: {
      roles: new Set(["dpo", "clerk"]),
      ceiling: 1000,
      digestIdentifier: (tenantId, entity, field, value) =>
        `digest(${tenantId}|${entity}.${field}|${value.length.toString()})`,
      record: async (event) => {
        events.push(event);
      },
      ...overrides,
    },
  });
  return {
    store,
    events,
    handler: async ({ principal: p, body }) => {
      const request = buildIncomingRequest({
        id: "req_subject00000001",
        receivedAt: "2026-12-12T10:00:00.000Z",
        method: "POST",
        path: "/v1/meta/subject-access/export",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      });
      return handler({ request, route: {} as never, principal: p, params: {}, parsedBody: body });
    },
  };
}

function exportOf(out: HandlerOutput): SubjectAccessExport {
  if (out.kind !== "json" || out.status !== 200)
    throw new Error(`expected 200, got ${JSON.stringify(out)}`);
  return out.body as SubjectAccessExport;
}

function errorOf(out: HandlerOutput): {
  status: number;
  error: string;
  body: Record<string, unknown>;
} {
  if (out.kind !== "json") throw new Error("expected json");
  const body = out.body as Record<string, unknown>;
  return { status: out.status, error: String(body["error"]), body };
}

const DPO = principal(["dpo"]);

async function seed(store: InMemoryEntityStore): Promise<void> {
  await store.create(TENANT, "Person", {
    id: "p_alice",
    email: "Alice@Example.test",
    national_id: "N-1",
    full_name: "Alice",
    note: "x",
  });
  await store.create(TENANT, "Person", {
    id: "p_bob",
    email: "bob@example.test",
    national_id: "N-2",
    full_name: "Bob",
    manager_id: "p_alice",
  });
  await store.create(TENANT, "Person", {
    id: "p_carol",
    email: "carol@example.test",
    national_id: "N-3",
    full_name: "Carol",
  });
  await store.create(TENANT, "Visit", { id: "v_a1", person_id: "p_alice", reason: "checkup" });
  await store.create(TENANT, "Visit", { id: "v_c1", person_id: "p_carol", reason: "carol's" });
  await store.create(TENANT, "Observation", { id: "o_a1", visit_id: "v_a1", value: "120/80" });
  await store.create(TENANT, "Observation", { id: "o_c1", visit_id: "v_c1", value: "carol obs" });
  await store.create(TENANT, "Task", { id: "t_a1", assignee_id: "p_alice", title: "file" });
  await store.create(TENANT, "Task", { id: "t_c1", assignee_id: "p_carol", title: "carol task" });
  await store.create(TENANT, "Ledger", { id: "l_1", memo: "unrelated" });
  // Another tenant holding a record with the same identifier: must never appear.
  await store.create(OTHER_TENANT, "Person", {
    id: "p_alice_other",
    email: "alice@example.test",
    national_id: "N-1",
    full_name: "Other Alice",
  });
}

function ids(e: SubjectAccessExport): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const s of e.sections)
    out[`${s.entity}:${s.relation}`] = s.records.map((r) => String(r.id)).sort();
  return out;
}

describe("the manifest the tests run against", () => {
  it("is a valid manifest, so the identifiers are ones validation admits", () => {
    expect(() => validateManifest(MANIFEST)).not.toThrow();
  });
});

describe("buildSubjectAccessHandler — what one export holds", () => {
  let store: InMemoryEntityStore;
  beforeEach(async () => {
    store = new InMemoryEntityStore();
    await seed(store);
  });

  it("exports the subject, the owned closure and one plain hop, and nothing about the other subjects", async () => {
    const h = harness(store);
    const e = exportOf(
      await h.handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(e.format).toBe(SUBJECT_ACCESS_EXPORT_FORMAT);
    expect(ids(e)).toEqual({
      "Person:subject": ["p_alice"],
      "Visit:owned": ["v_a1"],
      // Two levels of ownership: the observation hangs from the visit, not from the person.
      "Observation:owned": ["o_a1"],
      "Task:references": ["t_a1"],
      // A direct report names the subject as manager; it is exported and flagged, not expanded.
      "Person:references": ["p_bob"],
    });
    const all = JSON.stringify(e);
    expect(all).not.toContain("p_carol");
    expect(all).not.toContain("carol");
    expect(all).not.toContain("p_alice_other");
    expect(all).not.toContain("l_1");
    expect(e.complete).toBe(true);
    expect(e.unreached).toEqual([]);
    expect(e.recordCount).toBe(5);
  });

  it("flags a section whose records are themselves about other data subjects", async () => {
    const e = exportOf(
      await harness(store).handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    const flags = Object.fromEntries(
      e.sections.map((s) => [`${s.entity}:${s.relation}`, s.containsOtherDataSubjects]),
    );
    expect(flags).toEqual({
      "Person:subject": false,
      "Visit:owned": false,
      "Observation:owned": false,
      "Task:references": false,
      "Person:references": true,
    });
  });

  it("matches an email case-insensitively and every other kind exactly", async () => {
    const h = harness(store);
    const byEmail = exportOf(
      await h.handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "ALICE@example.TEST" },
      }),
    );
    expect(byEmail.subject.matching).toBe("case_insensitive");
    expect(byEmail.sections[0]?.records.map((r) => r.id)).toEqual(["p_alice"]);
    const byIdWrongCase = exportOf(
      await h.handler({
        principal: DPO,
        body: { entity: "Person", field: "national_id", value: "n-1" },
      }),
    );
    expect(byIdWrongCase.subject.matching).toBe("exact");
    expect(byIdWrongCase.sections[0]?.records).toEqual([]);
    const byId = exportOf(
      await h.handler({
        principal: DPO,
        body: { entity: "Person", field: "national_id", value: "N-1" },
      }),
    );
    expect(byId.sections[0]?.records.map((r) => r.id)).toEqual(["p_alice"]);
  });

  it("does not match a different value that the case-folded pre-filter's superset admits", async () => {
    await store.create(TENANT, "Person", {
      id: "p_mal",
      email: "malice@example.test",
      national_id: "N-9",
      full_name: "M",
    });
    const e = exportOf(
      await harness(store).handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(e.sections[0]?.records.map((r) => r.id)).toEqual(["p_alice"]);
    // The superset row was read, so it counts toward how far the export looked.
    expect(e.rowsRead).toBeGreaterThan(e.recordCount);
  });

  it("answers an empty export for a person the tenant does not hold, complete and said so", async () => {
    const e = exportOf(
      await harness(store).handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "nobody@example.test" },
      }),
    );
    expect(e.sections).toHaveLength(1);
    expect(e.sections[0]?.records).toEqual([]);
    expect(e.recordCount).toBe(0);
    expect(e.complete).toBe(true);
  });

  it("is self-describing: manifest hash and version, the other identifiers, and what it did not follow", async () => {
    const e = exportOf(
      await harness(store).handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(e.manifest.slug).toBe("test/subject");
    expect(e.manifest.version).toBe("1.0.0");
    expect(e.manifest.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(e.otherIdentifiers).toEqual([{ entity: "Person", field: "national_id" }]);
    expect(e.notFollowed.join(" ")).toContain("audit trail");
    expect(e.notFollowed.join(" ")).not.toContain("many_to_many");
    expect(e.tenantId).toBe(TENANT);
  });
});

describe("buildSubjectAccessHandler — the ceiling is declared, never a silent truncation", () => {
  it("stops at the ceiling, says which sections stopped and which edges it never reached", async () => {
    const store = new InMemoryEntityStore();
    await seed(store);
    for (let i = 0; i < 30; i += 1) {
      await store.create(TENANT, "Task", {
        id: `t_bulk${i.toString().padStart(2, "0")}`,
        assignee_id: "p_alice",
        title: "bulk",
      });
    }
    const e = exportOf(
      await harness(store, { ceiling: 10 }).handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(e.complete).toBe(false);
    expect(e.ceiling).toBe(10);
    expect(e.rowsRead).toBeLessThanOrEqual(10);
    const stopped = e.sections.filter((s) => !s.complete).map((s) => s.entity);
    // Every edge either stopped inside its section or is named as never reached.
    expect([...stopped, ...e.unreached].length).toBeGreaterThan(0);
    expect(e.sections.every((s) => s.complete) && e.unreached.length === 0).toBe(false);
  });

  it("is complete at exactly the size it needs", async () => {
    const store = new InMemoryEntityStore();
    await seed(store);
    const big = exportOf(
      await harness(store).handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(big.complete).toBe(true);
  });
});

describe("buildSubjectAccessHandler — refusals", () => {
  let store: InMemoryEntityStore;
  beforeEach(async () => {
    store = new InMemoryEntityStore();
    await seed(store);
  });

  it("401 without a tenant", async () => {
    expect(errorOf(await harness(store).handler({ principal: null, body: {} }))).toMatchObject({
      status: 401,
      error: "tenant_required",
    });
  });

  it("403 for a role the grant does not name, before reading anything", async () => {
    let reads = 0;
    const counting: EntityStore = Object.assign(Object.create(store) as EntityStore, {
      listPage: async (t: string, e: string, q: ListQuery): Promise<ListPage> => {
        reads += 1;
        return store.listPage(t, e, q);
      },
    });
    const out = await harness(counting).handler({
      principal: principal(["visitor"]),
      body: { entity: "Person", field: "email", value: "x" },
    });
    expect(errorOf(out)).toMatchObject({ status: 403, error: "subject_access_role_required" });
    expect(reads).toBe(0);
  });

  it("403 for a credential that names no person", async () => {
    const out = await harness(store).handler({
      principal: principal(["dpo"], "service_account"),
      body: { entity: "Person", field: "email", value: "x" },
    });
    expect(errorOf(out)).toMatchObject({ status: 403, error: "principal_names_no_person" });
  });

  it.each([
    [null, "a JSON body"],
    [{ entity: "Person", field: "email" }, "value must be"],
    [{ entity: "Person", field: "email", value: "   " }, "value must be"],
    [{ entity: "Person", field: "email", value: "x".repeat(1025) }, "at most 1024"],
    [{ entity: "Person", field: "email", value: "x", extra: 1 }, "unknown key"],
  ])("400 for a malformed body %#", async (body, detail) => {
    const out = errorOf(
      await harness(store).handler({
        principal: DPO,
        body: body as Record<string, unknown> | null,
      }),
    );
    expect(out).toMatchObject({ status: 400, error: "subject_access_request_invalid" });
    expect(String(out.body["detail"])).toContain(detail);
  });

  it("400 for a field the manifest does not declare", async () => {
    const out = await harness(store).handler({
      principal: DPO,
      body: { entity: "Person", field: "shoe_size", value: "x" },
    });
    expect(errorOf(out)).toMatchObject({ status: 400, error: "subject_identifier_unknown" });
  });

  it("422 for a declared field that is not a dataSubject identifier, naming the ones that are", async () => {
    const out = errorOf(
      await harness(store).handler({
        principal: DPO,
        body: { entity: "Person", field: "full_name", value: "Alice" },
      }),
    );
    expect(out).toMatchObject({ status: 422, error: "field_not_a_subject_identifier" });
    expect(out.body["identifiers"]).toEqual(["Person.email", "Person.national_id"]);
  });

  it("refuses rather than withholds when the role cannot read a classified field it would include", async () => {
    const out = errorOf(
      await harness(store).handler({
        principal: principal(["clerk"]),
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(out).toMatchObject({ status: 403, error: "subject_access_grant_insufficient" });
    const refusals = out.body["refusals"] as {
      entity: string;
      reason: string;
      fields?: string[];
    }[];
    // The clerk reads Person but not national_id, and reads neither Visit nor Observation.
    expect(refusals).toContainEqual({
      entity: "Person",
      reason: "classified_fields_not_readable",
      fields: ["national_id"],
    });
    expect(refusals).toContainEqual({ entity: "Visit", reason: "entity_read_not_granted" });
    expect(refusals).toContainEqual({ entity: "Observation", reason: "entity_read_not_granted" });
  });

  it("records nothing and serves nothing when the grant check refuses", async () => {
    const h = harness(store);
    await h.handler({
      principal: principal(["clerk"]),
      body: { entity: "Person", field: "email", value: "alice@example.test" },
    });
    expect(h.events).toEqual([]);
  });

  it("a role refused only on entities that hold no record for this subject is not refused", async () => {
    // The clerk reads neither Visit nor Observation, and Dan holds no record in either, so the
    // refusal is over what the export would disclose and not over the manifest's whole reach.
    const narrow: Manifest = {
      ...MANIFEST,
      permissions: {
        ...MANIFEST.permissions,
        Person: {
          read: read("clerk"),
          fields: {
            email: { read: read("clerk") },
            national_id: { read: read("clerk") },
            full_name: { read: read("clerk") },
          },
        },
      },
    };
    const lone = new InMemoryEntityStore();
    await lone.create(TENANT, "Person", {
      id: "p_dan",
      email: "dan@example.test",
      national_id: "N-4",
      full_name: "Dan",
    });
    const e = exportOf(
      await harness(lone, {}, narrow).handler({
        principal: principal(["clerk"]),
        body: { entity: "Person", field: "email", value: "dan@example.test" },
      }),
    );
    expect(e.recordCount).toBe(1);
  });

  it("503 and no body when the export cannot be recorded", async () => {
    const out = await harness(store, {
      record: async () => {
        throw new Error("audit down");
      },
    }).handler({
      principal: DPO,
      body: { entity: "Person", field: "email", value: "alice@example.test" },
    });
    const e = errorOf(out);
    expect(e).toMatchObject({ status: 503, error: "subject_access_unrecordable" });
    expect(JSON.stringify(e.body)).not.toContain("p_alice");
  });
});

describe("buildSubjectAccessHandler — the record", () => {
  it("files the digest of the comparison form and the counts, and never the identifier", async () => {
    const store = new InMemoryEntityStore();
    await seed(store);
    const h = harness(store);
    await h.handler({
      principal: DPO,
      body: { entity: "Person", field: "email", value: "ALICE@example.test" },
    });
    expect(h.events).toHaveLength(1);
    const event = h.events[0];
    expect(event?.actorUserId).toBe(ADMIN_ID);
    expect(event?.identifierDigest).toBe(`digest(${TENANT}|Person.email|18)`);
    expect(event?.recordCount).toBe(5);
    expect(JSON.stringify(event)).not.toMatch(/alice/i);
  });
});

describe("buildSubjectAccessHandler — a store that declines to filter a column", () => {
  it("reads the entity and compares, so an encrypted identifier is never silently unmatched", async () => {
    const base = new InMemoryEntityStore();
    await seed(base);
    let declined = 0;
    const encrypting: EntityStore = Object.assign(Object.create(base) as EntityStore, {
      listPage: async (t: string, e: string, q: ListQuery): Promise<ListPage> => {
        if (e === "Person" && q.filters.some((f) => f.field === "national_id")) {
          declined += 1;
          throw new ListSurfaceUnserveable("Person", [
            { surface: "filter", field: "national_id", reason: "encrypted_at_rest" },
          ]);
        }
        return base.listPage(t, e, q);
      },
    });
    const e = exportOf(
      await harness(encrypting).handler({
        principal: DPO,
        body: { entity: "Person", field: "national_id", value: "N-1" },
      }),
    );
    expect(declined).toBe(1);
    expect(e.sections[0]?.records.map((r) => r.id)).toEqual(["p_alice"]);
    expect(e.complete).toBe(true);
  });
});

describe("buildSubjectAccessHandler — supplements (ADR-0573)", () => {
  let store: InMemoryEntityStore;
  beforeEach(async () => {
    store = new InMemoryEntityStore();
    await seed(store);
  });

  it("hands the deployment the sections, carries what it answers, and records the counts", async () => {
    const asked: string[][] = [];
    const h = harness(store, {
      supplements: async ({ sections }) => {
        asked.push(sections.map((s) => `${s.entity}:${s.relation}`));
        return [
          {
            kind: "applicant_messages",
            description: "d",
            complete: true,
            containsOtherDataSubjects: false,
            items: [{ subject: "x" }],
          },
        ];
      },
    });
    const e = exportOf(
      await h.handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(asked[0]).toContain("Person:subject");
    expect(e.supplements).toEqual([
      {
        kind: "applicant_messages",
        description: "d",
        complete: true,
        containsOtherDataSubjects: false,
        items: [{ subject: "x" }],
      },
    ]);
    expect(e.complete).toBe(true);
    expect(h.events[0]?.supplements).toEqual([
      { kind: "applicant_messages", items: 1, complete: true },
    ]);
  });

  it("says an incomplete supplement makes the export incomplete, and a failing one is carried rather than thrown", async () => {
    const partial = harness(store, {
      supplements: async () => [
        {
          kind: "record_discussions",
          description: "d",
          complete: false,
          containsOtherDataSubjects: true,
          items: [],
        },
      ],
    });
    expect(
      exportOf(
        await partial.handler({
          principal: DPO,
          body: { entity: "Person", field: "email", value: "alice@example.test" },
        }),
      ).complete,
    ).toBe(false);
    const failing = harness(store, {
      supplements: async () => {
        throw new Error("down");
      },
    });
    const e = exportOf(
      await failing.handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(e.complete).toBe(false);
    expect(e.supplements).toMatchObject([
      { kind: "supplements_unavailable", complete: false, items: [] },
    ]);
  });

  it("is never asked when the grant check refuses the export", async () => {
    let asked = 0;
    const h = harness(store, {
      supplements: async () => {
        asked += 1;
        return [];
      },
    });
    const out = await h.handler({
      principal: principal(["clerk"]),
      body: { entity: "Person", field: "email", value: "alice@example.test" },
    });
    expect(errorOf(out).error).toBe("subject_access_grant_insufficient");
    expect(asked).toBe(0);
  });

  it("answers an empty list when no source is wired, under the current format", async () => {
    const e = exportOf(
      await harness(store).handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(e.supplements).toEqual([]);
    expect(e.format).toBe("crossengin.subject-access.v3");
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
}

describe("buildSubjectAccessHandler — many-to-many links (ADR-0621)", () => {
  const linked: Manifest = {
    ...MANIFEST,
    entities: [
      ...(MANIFEST.entities ?? []),
      { name: "Course", fields: [{ name: "title", type: { kind: "text" } }] },
    ],
    relations: [
      ...(MANIFEST.relations ?? []),
      { kind: "many_to_many", left: "Course", right: "Person" },
    ],
    permissions: { ...MANIFEST.permissions, Course: { read: read("dpo") } },
  };

  it("exports the records the person is linked to, with the links, and only theirs", async () => {
    const store = new LinkingStore();
    await seed(store);
    await store.create(TENANT, "Course", { id: "c_1", title: "First aid" });
    await store.create(TENANT, "Course", { id: "c_2", title: "Carol only" });
    store.links.push(
      { tenant: TENANT, left: "Course", right: "Person", leftId: "c_1", rightId: "p_alice" },
      { tenant: TENANT, left: "Course", right: "Person", leftId: "c_2", rightId: "p_carol" },
    );
    expect(() => validateManifest(linked)).not.toThrow();
    const e = exportOf(
      await harness(store, {}, linked).handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    const section = e.sections.find((x) => x.relation === "linked");
    expect(section?.entity).toBe("Course");
    expect(section?.records.map((r) => r.id)).toEqual(["c_1"]);
    expect(section?.links).toEqual([
      {
        association: "Course-Person",
        left: "Course",
        right: "Person",
        leftId: "c_1",
        rightId: "p_alice",
        ownSide: "right",
      },
    ]);
    expect(JSON.stringify(e)).not.toContain("c_2");
  });

  it("adds no linked section on a store that holds no links at all", async () => {
    const store = new InMemoryEntityStore();
    await seed(store);
    const e = exportOf(
      await harness(store, {}, linked).handler({
        principal: DPO,
        body: { entity: "Person", field: "email", value: "alice@example.test" },
      }),
    );
    expect(e.sections.some((x) => x.relation === "linked")).toBe(false);
  });
});
