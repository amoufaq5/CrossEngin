import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest } from "@crossengin/api-gateway-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { ManifestSchema, type Manifest } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  RECORD_QUERY_MAX_PARAMS,
  RECORD_QUERY_REFUSALS,
  RECORD_QUERY_UNSERVED_REFUSAL,
  recordQueryPrompt,
  resolveRecordQueryClock,
  resolveRelativeDate,
  startOfDayInstant,
  validateRecordQueryAnswer,
  type RecordQueryEntity,
  type ResolvedRecordQueryClock,
} from "./record-query.js";
import { InMemoryEntityStore } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const PERSON = "00000000-0000-4000-8000-0000000000aa";

function principal(role: string): ResolvedPrincipal {
  return {
    principalId: PERSON,
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [role],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
  };
}

const server = compileOperateServer(buildErpCorePack(), {
  store: new InMemoryEntityStore(),
  principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous", secondaryRoles: [] }),
});
const admin = server.recordQuery.listableFor(principal("erp_admin"));
const hr = server.recordQuery.listableFor(principal("hr_manager"));
const TICKETS: Manifest = ManifestSchema.parse({
  manifestVersion: "1.0",
  meta: { name: "Tickets", slug: "test/tickets", version: "1.0.0" },
  entities: [
    {
      name: "Ticket",
      fields: [
        { name: "title", type: { kind: "text" } },
        { name: "opened_at", type: { kind: "datetime" } },
        { name: "payload", type: { kind: "json" } },
      ],
    },
  ],
  roles: { agent: { name: "agent" } },
  permissions: { Ticket: { list: { roles: ["agent"] } } },
  views: {
    tickets: {
      kind: "list",
      entity: "Ticket",
      columns: [{ field: "title" }, { field: "opened_at" }, { field: "payload" }],
    },
  },
});
const tickets = compileOperateServer(TICKETS, {
  store: new InMemoryEntityStore(),
  principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous", secondaryRoles: [] }),
}).recordQuery.listableFor(principal("agent"));
const CLOCK: ResolvedRecordQueryClock = {
  today: "2026-12-13",
  timezone: "UTC",
  timezoneSource: "unset",
};

function translate(
  answer: unknown,
  opts: {
    readonly offers?: readonly RecordQueryEntity[];
    readonly question?: string;
    readonly clock?: ResolvedRecordQueryClock;
  } = {},
) {
  return validateRecordQueryAnswer({
    text: typeof answer === "string" ? answer : JSON.stringify(answer),
    question: opts.question ?? "unpaid invoices over 90 days from German customers",
    offers: opts.offers ?? admin,
    clock: opts.clock ?? CLOCK,
  });
}

function refusalOf(answer: unknown, opts?: Parameters<typeof translate>[1]): string {
  const out = translate(answer, opts);
  if (out.ok) throw new Error(`expected a refusal, got ${out.query}`);
  return out.refusal;
}

describe("recordQueryCatalog", () => {
  it("offers every erp-core entity with a list route, at the path its list route serves", () => {
    expect(server.recordQuery.catalog.size).toBe(68);
    const invoice = server.recordQuery.catalog.get("Invoice")!;
    expect(invoice.path).toBe("/v1/invoices");
    expect(invoice.slug).toBe("invoices");
    expect([...invoice.fields.keys()].sort()).toEqual(
      [
        "account_id",
        "credit_note_of",
        "currency",
        "debit_note_of",
        "due_date",
        "invoice_number",
        "preceding_invoice_id",
        "state",
        "total",
      ].sort(),
    );
    expect(invoice.fields.get("state")!.enumValues).toEqual([
      "draft",
      "sent",
      "paid",
      "overdue",
      "void",
    ]);
    expect(invoice.fields.get("account_id")!.target).toBe("Account");
  });
});

describe("RecordQuerySurface.listableFor", () => {
  it("offers exactly the entities whose list handler serves the person", async () => {
    // The property the feature rests on: the model is told about an entity iff the person's own list
    // request for it would not be refused. Asked of the real handlers rather than restated.
    for (const role of ["erp_admin", "hr_manager", "ap_clerk", "erp_viewer", "nobody"]) {
      const offered = new Set(server.recordQuery.listableFor(principal(role)).map((e) => e.entity));
      for (const spec of server.routeSpecs.filter((s) => s.action === "list")) {
        const handler = server.handlers.resolve(spec.operationId)!;
        const out = await handler({
          request: buildIncomingRequest({
            id: "req_rq0000000001",
            receivedAt: "2026-12-13T00:00:00.000Z",
            method: "GET",
            path: `/v1/${spec.entity}`,
            headers: {},
            host: "localhost",
            scheme: "https",
            bodyBytes: null,
            clientIp: "127.0.0.1",
            edgeTrust: "untrusted",
          }),
          route: { operationId: spec.operationId } as never,
          principal: principal(role),
          params: {},
          parsedBody: null,
        });
        expect(
          offered.has(spec.entity),
          `${role} / ${spec.entity} answered ${String(out.status)}`,
        ).toBe(out.status !== 403);
      }
    }
  });

  it("offers nothing to a principal with no role and leaves an HR manager without invoices", () => {
    expect(server.recordQuery.listableFor(principal("nobody"))).toEqual([]);
    expect(hr.map((e) => e.entity)).not.toContain("Invoice");
    expect(hr.map((e) => e.entity)).toContain("Employee");
  });
});

describe("the clock", () => {
  it("is UTC when the workspace sets no timezone, and says so", () => {
    const c = resolveRecordQueryClock({
      now: new Date("2026-12-13T23:30:00Z"),
      timezoneSetting: null,
    });
    expect(c).toEqual({ today: "2026-12-13", timezone: "UTC", timezoneSource: "unset" });
  });

  it("reads today in the workspace's timezone", () => {
    const c = resolveRecordQueryClock({
      now: new Date("2026-12-13T23:30:00Z"),
      timezoneSetting: "Europe/Berlin",
    });
    expect(c).toEqual({
      today: "2026-12-14",
      timezone: "Europe/Berlin",
      timezoneSource: "setting",
    });
  });

  it("falls back to UTC for a setting this runtime cannot resolve, and names that", () => {
    const c = resolveRecordQueryClock({
      now: new Date("2026-12-13T12:00:00Z"),
      timezoneSetting: "Mars/Olympus",
    });
    expect(c.timezoneSource).toBe("setting_unresolvable");
    expect(c.timezone).toBe("UTC");
  });

  it("resolves relative dates on the calendar, clamping a month step to the month's end", () => {
    expect(resolveRelativeDate("@today", "2026-12-13")).toBe("2026-12-13");
    expect(resolveRelativeDate("@today-90d", "2026-12-13")).toBe("2026-09-14");
    expect(resolveRelativeDate("@today+2w", "2026-12-13")).toBe("2026-12-27");
    expect(resolveRelativeDate("@today-1m", "2026-03-31")).toBe("2026-02-28");
    expect(resolveRelativeDate("@today-1m", "2028-03-31")).toBe("2028-02-29");
    expect(resolveRelativeDate("@today-1y", "2028-02-29")).toBe("2027-02-28");
    expect(resolveRelativeDate("@today-90", "2026-12-13")).toBeNull();
    expect(resolveRelativeDate("@yesterday", "2026-12-13")).toBeNull();
    expect(resolveRelativeDate("@today-9999y", "2026-12-13")).toBeNull();
  });

  it("finds the instant a day begins across a daylight-saving change", () => {
    expect(startOfDayInstant("2026-12-13", "UTC")).toBe("2026-12-13T00:00:00.000Z");
    expect(startOfDayInstant("2026-12-13", "Europe/Berlin")).toBe("2026-12-12T23:00:00.000Z");
    expect(startOfDayInstant("2026-07-01", "Europe/Berlin")).toBe("2026-06-30T22:00:00.000Z");
    expect(startOfDayInstant("2026-03-29", "Europe/Berlin")).toBe("2026-03-28T23:00:00.000Z");
    expect(startOfDayInstant("2026-03-30", "Europe/Berlin")).toBe("2026-03-29T22:00:00.000Z");
    expect(startOfDayInstant("2026-12-13", "America/New_York")).toBe("2026-12-13T05:00:00.000Z");
  });
});

describe("recordQueryPrompt", () => {
  it("carries names and the question, and nothing about a record", () => {
    const { system, user } = recordQueryPrompt({
      question: "unpaid invoices",
      offers: hr,
      clock: CLOCK,
    });
    expect(system).toContain("never see records");
    expect(user).toContain("Today is 2026-12-13 (timezone UTC).");
    expect(user).toContain("- Employee:");
    expect(user).not.toContain("- Invoice:");
    expect(user.endsWith("Question: unpaid invoices")).toBe(true);
  });

  it("stays small enough for one bounded request over every erp-core entity", () => {
    const { system, user } = recordQueryPrompt({ question: "x", offers: admin, clock: CLOCK });
    // 16 000 until ADR-0564's recruiting entities took the catalog to 58 (17 590 measured); 20 000
    // until ADR-0606's seven payroll entities (21 364 measured).
    expect(system.length + user.length).toBeLessThan(24_000);
  });
});

describe("validateRecordQueryAnswer — accepted", () => {
  it("turns the canonical question into a validated list query and a reading of it", () => {
    const out = translate({
      entity: "Invoice",
      params: {
        "state[in]": "sent,overdue",
        "due_date[lt]": "@today-90d",
        sort: "due_date",
        order: "desc",
      },
      unapplied: [
        {
          phrase: "from German customers",
          reason: "a customer's country is a field of Account, not Invoice",
        },
      ],
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.path).toBe("/v1/invoices");
    expect(out.query).toBe(
      "state%5Bin%5D=sent%2Coverdue&due_date%5Blt%5D=2026-09-14&sort=due_date&order=desc",
    );
    expect(out.reading).toBe(
      "Invoice records where state is one of sent or overdue and due date is before 2026-09-14, sorted by due date descending." +
        " Dates are relative to today, 2026-12-13 in UTC, because the workspace sets no timezone: @today-90d is 2026-09-14.",
    );
    expect(out.unapplied).toEqual([
      {
        phrase: "from German customers",
        reason: "a customer's country is a field of Account, not Invoice",
      },
    ]);
    expect(out.resolvedDates).toEqual([
      { field: "due_date", token: "@today-90d", value: "2026-09-14" },
    ]);
  });

  it("names the default order when the answer sets none", () => {
    const out = translate({ entity: "Invoice", params: { state: "draft" } });
    expect(out.ok && out.reading).toBe(
      "Invoice records where state is draft, in the list's default order (due date ascending).",
    );
  });

  it("accepts a fenced answer, numbers for a decimal, and an array for `in`", () => {
    const out = translate(
      "```json\n" +
        JSON.stringify({
          entity: "Invoice",
          params: { "total[gt]": 1000, "state[in]": ["sent", "paid"] },
        }) +
        "\n```",
    );
    expect(out.ok && out.query).toBe("total%5Bgt%5D=1000&state%5Bin%5D=sent%2Cpaid");
  });

  it("upper-cases a country code and reads the filter", () => {
    const out = translate({ entity: "Account", params: { country: "de" } });
    expect(out.ok && out.query).toBe("country=DE");
  });

  it("accepts a reference id the person typed, and only that", () => {
    const id = "0193a1b2-0000-7000-8000-000000000001";
    expect(
      translate(
        { entity: "Invoice", params: { account_id: id } },
        { question: `invoices for account ${id}` },
      ).ok,
    ).toBe(true);
    expect(refusalOf({ entity: "Invoice", params: { account_id: id } })).toBe(
      "value_not_in_question",
    );
  });

  it("resolves a relative date on a datetime field to the instant the day begins in the workspace's zone", () => {
    const clock = resolveRecordQueryClock({
      now: new Date("2026-12-13T10:00:00Z"),
      timezoneSetting: "Europe/Berlin",
    });
    const out = translate(
      { entity: "Ticket", params: { "opened_at[gte]": "@today-7d" } },
      { clock, offers: tickets },
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.resolvedDates).toEqual([
      { field: "opened_at", token: "@today-7d", value: "2026-12-05T23:00:00.000Z" },
    ]);
    expect(out.reading).toContain("opened at is on or after 2026-12-05T23:00:00.000Z");
    expect(out.reading).toContain("2026-12-13 in Europe/Berlin");
  });

  it("refuses equality on a datetime, which no sentence means", () => {
    expect(
      refusalOf(
        { entity: "Ticket", params: { opened_at: "2026-12-01T00:00:00Z" } },
        { offers: tickets },
      ),
    ).toBe("operator_not_for_field");
    expect(
      refusalOf(
        { entity: "Ticket", params: { "opened_at[gt]": "2026-12-01" } },
        { offers: tickets },
      ),
    ).toBe("value_invalid");
  });
});

describe("validateRecordQueryAnswer — refused by name", () => {
  it("refuses an answer that is not JSON, or not the expected shape", () => {
    expect(refusalOf("Sure! Here are your invoices.")).toBe("answer_malformed");
    expect(refusalOf({ entity: "Invoice", params: {}, sql: "select 1" })).toBe("answer_malformed");
    expect(refusalOf({ entity: "Invoice", params: { state: { $ne: null } } })).toBe(
      "answer_malformed",
    );
  });

  it("returns the model's reasons when no offered entity fits", () => {
    const out = translate({
      entity: null,
      unapplied: [{ phrase: "payroll", reason: "no payroll entity is offered" }],
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusal).toBe("question_not_expressible");
    expect(out.unapplied).toEqual([{ phrase: "payroll", reason: "no payroll entity is offered" }]);
  });

  it("refuses an entity the person may not list, even one the deployment has", () => {
    expect(refusalOf({ entity: "Invoice", params: {} }, { offers: hr })).toBe("entity_not_offered");
    expect(refusalOf({ entity: "Nonexistent", params: {} })).toBe("entity_not_offered");
  });

  it("refuses an unknown field rather than letting the list ignore it", () => {
    expect(refusalOf({ entity: "Invoice", params: { country: "DE" } })).toBe("field_unknown");
    expect(refusalOf({ entity: "Invoice", params: { "account.country": "DE" } })).toBe(
      "param_not_allowed",
    );
  });

  it("refuses a real field the list does not filter, and an operator the API does not serve", () => {
    expect(refusalOf({ entity: "Invoice", params: { document_type: "invoice" } })).toBe(
      "filter_not_served",
    );
    expect(refusalOf({ entity: "Invoice", params: { "total[regex]": "1.*" } })).toBe(
      "filter_operator_not_served",
    );
  });

  it("refuses an operator that does not apply to the field's type", () => {
    expect(refusalOf({ entity: "Invoice", params: { "due_date[contains]": "2026" } })).toBe(
      "operator_not_for_field",
    );
    expect(refusalOf({ entity: "Invoice", params: { "state[gt]": "draft" } })).toBe(
      "operator_not_for_field",
    );
  });

  it("refuses a value that is not of the field's type", () => {
    expect(refusalOf({ entity: "Invoice", params: { state: "unpaid" } })).toBe("value_invalid");
    expect(refusalOf({ entity: "Invoice", params: { "total[gt]": "a lot" } })).toBe(
      "value_invalid",
    );
    expect(refusalOf({ entity: "Invoice", params: { "due_date[lt]": "2026-02-30" } })).toBe(
      "value_invalid",
    );
    expect(refusalOf({ entity: "Invoice", params: { "due_date[lt]": "@yesterday" } })).toBe(
      "value_invalid",
    );
    expect(refusalOf({ entity: "Invoice", params: { "total[gt]": "@today" } })).toBe(
      "value_invalid",
    );
    expect(refusalOf({ entity: "Invoice", params: { state: ["sent", "paid"] } })).toBe(
      "value_invalid",
    );
    expect(refusalOf({ entity: "Invoice", params: { "state[in]": "sent,," } })).toBe(
      "value_invalid",
    );
  });

  it("refuses a hostile answer that tries to carry extra parameters", () => {
    for (const key of ["limit", "cursor", "fields"]) {
      expect(refusalOf({ entity: "Invoice", params: { [key]: "1" } }), key).toBe(
        "param_not_allowed",
      );
    }
    expect(refusalOf('{"entity":"Invoice","params":{"__proto__":"x"}}')).toBe("param_not_allowed");
    expect(refusalOf({ entity: "Invoice", params: { "state&limit=500": "sent" } })).toBe(
      "param_not_allowed",
    );
    expect(refusalOf({ entity: "Invoice", params: { State: "sent" } })).toBe("param_not_allowed");
    const many = Object.fromEntries(
      Array.from({ length: RECORD_QUERY_MAX_PARAMS + 1 }, (_, i) => [`f${String(i)}`, "x"]),
    );
    expect(refusalOf({ entity: "Invoice", params: many })).toBe("too_many_params");
  });

  it("refuses a sort the list would silently replace, a bad order, and a search the entity cannot serve", () => {
    expect(refusalOf({ entity: "Invoice", params: { sort: "credit_note_of" } })).toBe(
      "sort_not_served",
    );
    expect(refusalOf({ entity: "Invoice", params: { sort: "due_date", order: "newest" } })).toBe(
      "order_invalid",
    );
    expect(refusalOf({ entity: "Invoice", params: { order: "desc" } })).toBe("order_invalid");
    const unsearchable = admin.find((e) => e.listConfig.searchableFields.length === 0)!;
    expect(refusalOf({ entity: unsearchable.entity, params: { q: "x" } })).toBe(
      "search_not_served",
    );
  });
});

describe("the refusal vocabulary", () => {
  it("has a producer for every member but the parser-disagreement backstop", () => {
    // `parse_disagreement` answers the list parser reading a query differently from this module's
    // own checks, which every rule above is a stricter restatement of — so it is a backstop with no
    // input that reaches it today. `filter_too_many_values` is reached only through that same arbiter,
    // for an `id[in]` no translation is offered (ADR-0633). Both are left out here on purpose.
    const unsearchable = admin.find((e) => e.listConfig.searchableFields.length === 0)!;
    const produced = new Set([
      refusalOf("not json"),
      refusalOf({ entity: null }),
      refusalOf({ entity: "Nope" }),
      refusalOf({
        entity: "Invoice",
        params: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`f${String(i)}`, "x"])),
      }),
      refusalOf({ entity: "Invoice", params: { limit: "5" } }),
      refusalOf({ entity: "Invoice", params: { nope: "x" } }),
      refusalOf({ entity: "Invoice", params: { document_type: "x" } }),
      refusalOf({ entity: "Invoice", params: { "total[like]": "x" } }),
      refusalOf({ entity: "Invoice", params: { "state[gt]": "x" } }),
      refusalOf({ entity: "Invoice", params: { state: "x" } }),
      refusalOf({ entity: "Invoice", params: { account_id: "rec_nope" } }),
      refusalOf({ entity: "Invoice", params: { sort: "nope" } }),
      refusalOf({ entity: "Invoice", params: { order: "up" } }),
      refusalOf({ entity: unsearchable.entity, params: { q: "x" } }),
    ]);
    expect([...produced].sort()).toEqual(
      RECORD_QUERY_REFUSALS.filter(
        (r) => r !== "parse_disagreement" && r !== "filter_too_many_values",
      ).sort(),
    );
  });

  it("gives the list parser's too-many-values its own refusal, not the generic one (ADR-0633)", () => {
    expect(RECORD_QUERY_UNSERVED_REFUSAL.too_many_values).toBe("filter_too_many_values");
    expect(RECORD_QUERY_UNSERVED_REFUSAL.not_filterable).toBe("filter_not_served");
    expect(new Set(Object.values(RECORD_QUERY_UNSERVED_REFUSAL)).size).toBe(
      Object.keys(RECORD_QUERY_UNSERVED_REFUSAL).length,
    );
    for (const refusal of Object.values(RECORD_QUERY_UNSERVED_REFUSAL)) {
      expect(RECORD_QUERY_REFUSALS).toContain(refusal);
    }
  });
});

describe("listDropsRowsFor (ADR-0598)", () => {
  const OWNED: Manifest = ManifestSchema.parse({
    ...TICKETS,
    permissions: { Ticket: { list: { roles: ["agent"], abac: "own_queue" } } },
  });
  const withAttrs = (role: string): ResolvedPrincipal => ({
    ...principal(role),
    abacAttributes: { queue: "billing" },
  });
  const surfaceWith = (outcome: (hasRecord: boolean) => "satisfied" | "denied" | "deferred") =>
    compileOperateServer(OWNED, {
      store: new InMemoryEntityStore(),
      principalRoles: (p) => ({
        primaryRole: p?.grantedScopes[0] ?? "anonymous",
        secondaryRoles: [],
      }),
      abacEvaluator: (input) => outcome(input.record !== undefined),
    }).recordQuery;

  it("is true exactly when the record-free check defers, which is when the list drops rows", () => {
    expect(
      surfaceWith((r) => (r ? "satisfied" : "deferred")).listDropsRowsFor(
        withAttrs("agent"),
        "Ticket",
      ),
    ).toBe(true);
  });

  it("is false when the obligation is answered without a record, either way", () => {
    // Satisfied: every row is served. Denied: the list refuses whole, which the caller's probe sees.
    expect(surfaceWith(() => "satisfied").listDropsRowsFor(withAttrs("agent"), "Ticket")).toBe(
      false,
    );
    expect(surfaceWith(() => "denied").listDropsRowsFor(withAttrs("agent"), "Ticket")).toBe(false);
  });

  it("is false with no obligation, and true for an entity it has never heard of", () => {
    const plain = compileOperateServer(TICKETS, {
      store: new InMemoryEntityStore(),
      principalRoles: (p) => ({
        primaryRole: p?.grantedScopes[0] ?? "anonymous",
        secondaryRoles: [],
      }),
    }).recordQuery;
    expect(plain.listDropsRowsFor(principal("agent"), "Ticket")).toBe(false);
    expect(plain.listDropsRowsFor(principal("agent"), "Nope")).toBe(true);
  });
});
