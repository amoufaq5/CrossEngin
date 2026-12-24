import { describe, expect, it } from "vitest";
import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Manifest } from "@crossengin/kernel/manifest";
import { buildErpCorePack } from "@crossengin/pack-erp-core";

import { buildUiSchema, buildUiSchemaHandler, localizeUiSchema } from "./ui-schema.js";
import type { UiUserIdentity, UiViewer } from "./ui-schema.js";

const schema = buildUiSchema(buildErpCorePack(), new Date("2026-06-20T00:00:00Z"));

function entity(name: string) {
  const e = schema.entities.find((x) => x.name === name);
  if (e === undefined) throw new Error(`no entity ${name}`);
  return e;
}

describe("buildUiSchema", () => {
  it("covers every manifest entity", () => {
    expect(schema.entities.length).toBe((buildErpCorePack().entities ?? []).length);
  });

  it("surfaces m2m associations on the owning entity (both directions)", () => {
    const m = {
      entities: [
        { name: "Tag", fields: [{ name: "label", type: { kind: "text" } }] },
        { name: "Product", fields: [{ name: "name", type: { kind: "text" } }] },
      ],
      relations: [{ kind: "many_to_many", left: "Tag", right: "Product" }],
    } as unknown as Manifest;
    const s = buildUiSchema(m, new Date("2026-06-20T00:00:00Z"));
    const tag = s.entities.find((e) => e.name === "Tag")!;
    const product = s.entities.find((e) => e.name === "Product")!;
    expect(tag.associations).toEqual([
      { relatedEntity: "Product", relatedSlug: "products", relatedLabel: "Products" },
    ]);
    expect(product.associations.map((a) => a.relatedEntity)).toEqual(["Tag"]);
  });

  it("has an empty associations list for an entity with no m2m relations", () => {
    expect(entity("Invoice").associations).toEqual([]);
  });

  it("derives kebab-plural slugs", () => {
    expect(entity("SalesOrder").slug).toBe("sales-orders");
    expect(entity("Invoice").slug).toBe("invoices");
  });

  it("maps field input types from kernel field kinds", () => {
    const invoice = entity("Invoice");
    const total = invoice.fields.find((f) => f.name === "total");
    expect(total?.input).toBe("number");
    const state = invoice.fields.find((f) => f.name === "state");
    expect(state?.input).toBe("select");
    expect(state?.enumValues).toContain("draft");
    const acct = invoice.fields.find((f) => f.name === "account_id");
    expect(acct?.input).toBe("reference");
    expect(acct?.referenceTarget).toBe("Account");
  });

  it("maps a file field to the upload input and leaves an array of files a text input (ADR-0584)", () => {
    const m = {
      entities: [
        {
          name: "Claim",
          fields: [
            { name: "receipt", type: { kind: "file" } },
            { name: "photos", type: { kind: "array", element: { kind: "file" } } },
          ],
        },
      ],
    } as unknown as Manifest;
    const fields = buildUiSchema(m, new Date("2026-06-20T00:00:00Z")).entities[0]!.fields;
    expect(fields.find((f) => f.name === "receipt")?.input).toBe("file");
    expect(fields.find((f) => f.name === "photos")?.input).toBe("text");
  });

  it("serves the core pack's one file field, Expense.receipt, as the upload input", () => {
    expect(entity("Expense").fields.find((f) => f.name === "receipt")?.input).toBe("file");
  });

  it("flags sequence-defaulted fields read-only", () => {
    const num = entity("Invoice").fields.find((f) => f.name === "invoice_number");
    expect(num?.readOnly).toBe(true);
  });

  it("carries field classifications", () => {
    const lead = entity("Lead");
    expect(lead.fields.find((f) => f.name === "email")?.classification).toBe("pii");
  });

  it("exposes lifecycle transitions with operationIds", () => {
    const so = entity("SalesOrder");
    expect(so.stateField).toBe("state");
    const confirm = so.transitions.find((t) => t.name === "confirm");
    expect(confirm?.operationId).toBe("salesOrder.confirm");
    expect(confirm?.from).toContain("draft");
    expect(confirm?.to).toBe("confirmed");
  });

  it("provides CRUD operationIds", () => {
    expect(entity("Quote").operationIds.create).toBe("quote.create");
    expect(entity("Quote").operationIds.list).toBe("quote.list");
  });

  it("groups entities by department module", () => {
    expect(entity("Invoice").module).toBe("Finance");
    expect(entity("LedgerAccount").module).toBe("Accounting & GL");
    expect(entity("Employee").module).toBe("Human Resources");
    expect(entity("Vendor").module).toBe("Procurement");
    for (const e of schema.entities) expect(e.module.length).toBeGreaterThan(0);
  });

  it("picks a bounded set of list columns", () => {
    for (const e of schema.entities) {
      expect(e.listColumns.length).toBeGreaterThan(0);
      expect(e.listColumns.length).toBeLessThanOrEqual(7);
    }
  });

  it("draws a list view's visible columns, in declared order, rather than the name heuristic", () => {
    const m = {
      entities: [
        {
          name: "Rental",
          fields: [
            { name: "title", type: { kind: "text" } },
            { name: "status", type: { kind: "text" } },
            { name: "customer", type: { kind: "text" } },
            { name: "notes", type: { kind: "text" } },
          ],
        },
        {
          name: "Bike",
          fields: [
            { name: "title", type: { kind: "text" } },
            { name: "notes", type: { kind: "text" } },
          ],
        },
      ],
      views: {
        "rental.list": {
          kind: "list",
          entity: "Rental",
          columns: [
            { field: "customer" },
            { field: "notes", hidden: true, sortable: false, filterable: false },
            { field: "title" },
          ],
        },
      },
    } as unknown as Manifest;
    const s = buildUiSchema(m, new Date("2026-06-20T00:00:00Z"));
    // `customer` matches no heuristic pattern, so only the view can put it first; the hidden one stays out.
    expect(s.entities.find((e) => e.name === "Rental")?.listColumns).toEqual(["customer", "title"]);
    // No view: the heuristic still answers.
    expect(s.entities.find((e) => e.name === "Bike")?.listColumns).toEqual(["title"]);
  });

  it("exposes per-entity access roles from manifest permissions", () => {
    const inv = entity("Invoice");
    expect(inv.access.read).toContain("erp_admin");
    // A cashier-style role must not appear on a finance entity it can't see.
    expect(inv.access.read).not.toContain("warehouse_clerk");
    const tax = entity("TaxReturn");
    expect(tax.access.create).toContain("tax_manager");
  });

  it("carries the roles catalog with labels", () => {
    const tax = schema.roles.find((r) => r.name === "tax_manager");
    expect(tax?.label).toBe("Tax Manager");
    expect(schema.roles.length).toBe(Object.keys(buildErpCorePack().roles ?? {}).length);
  });

  it("tags each lifecycle transition with the roles that may fire it", () => {
    const file = entity("TaxReturn").transitions.find((t) => t.name === "file");
    expect(file?.roles).toContain("tax_manager");
  });

  it("exposes the lifecycle state field as filterable even without a list view (inbox pushdown)", () => {
    // TaxReturn has a lifecycle but no list view; SalesOrder likewise in core.
    expect(entity("TaxReturn").filterableFields).toContain("state");
    expect(entity("SalesOrder").filterableFields).toContain("state");
    // Invoice has a list view AND a lifecycle — still filterable on state.
    expect(entity("Invoice").filterableFields).toContain("state");
  });

  it("marks server-defaulted fields (literal/sequence defaults) as defaulted, not plain required ones", () => {
    const invoice = entity("Invoice");
    const field = (name: string) => invoice.fields.find((f) => f.name === name);
    // Invoice.status has a literal default → defaulted; invoice_number is sequence → defaulted + readOnly.
    const status = field("status");
    if (status !== undefined) expect(status.defaulted).toBe(true);
    const seq = invoice.fields.find((f) => f.readOnly === true);
    if (seq !== undefined) expect(seq.defaulted).toBe(true);
    // A required field with no default is NOT flagged defaulted.
    const undefaulted = invoice.fields.find((f) => f.required && f.defaulted !== true);
    if (undefaulted !== undefined) expect(undefaulted.defaulted).toBeUndefined();
  });

  it("marks a defaulted lifecycle state field read-only, since only a transition may move it", () => {
    expect(entity("Bill").fields.find((f) => f.name === "state")?.readOnly).toBe(true);
    expect(entity("Opportunity").fields.find((f) => f.name === "stage")?.readOnly).toBe(true);
    // An entity with no lifecycle keeps its status editable: a plain update is its only route.
    expect(entity("FiscalYear").fields.find((f) => f.name === "status")?.readOnly).toBeUndefined();
    expect(entity("FiscalPeriod").fields.find((f) => f.name === "status")?.readOnly).toBe(true);
  });

  it("leaves a lifecycle state field with no default editable, so a create can name the initial state", () => {
    const m = {
      entities: [
        {
          name: "Ticket",
          fields: [{ name: "state", type: { kind: "enum", values: ["new", "done"] } }],
        },
      ],
      workflows: {
        t: {
          kind: "entityLifecycle",
          entity: "Ticket",
          stateField: "state",
          initialState: "new",
          transitions: [],
        },
      },
    } as unknown as Manifest;
    const t = buildUiSchema(m, new Date("2026-06-20T00:00:00Z")).entities.find(
      (e) => e.name === "Ticket",
    );
    expect(t?.fields.find((f) => f.name === "state")?.readOnly).toBeUndefined();
  });

  it("exposes searchableFields as text-like fields (never enum/number/state)", () => {
    for (const e of schema.entities) {
      for (const name of e.searchableFields) {
        const field = e.fields.find((f) => f.name === name);
        expect(field).toBeDefined();
        expect(["text", "textarea", "email"]).toContain(field!.input);
      }
    }
    // The Account entity carries a text name field → searchable.
    const account = schema.entities.find((x) => x.name === "Account");
    if (account !== undefined) expect(account.searchableFields.length).toBeGreaterThan(0);
  });
});

describe("buildUiSchema — decimal declarations", () => {
  it("advertises precision and scale on a decimal field, keeping a numeric input", () => {
    const total = entity("Invoice").fields.find((f) => f.name === "total")!;
    expect(total.input).toBe("number");
    // ADR-0528: a money column is stored at three decimals and says which currency it is in, so a
    // client formats it at that currency's minor unit rather than at the stored scale.
    expect(total.decimal).toEqual({ precision: 15, scale: 3, money: "transaction" });
  });

  it("sends every ISO currency's minor unit, so a client never formats a KWD amount at two places", () => {
    const schema = buildUiSchema(buildErpCorePack(), new Date("2026-01-01T00:00:00Z"));
    expect(schema.currencyMinorUnits["KWD"]).toBe(3);
    expect(schema.currencyMinorUnits["USD"]).toBe(2);
    expect(schema.currencyMinorUnits["JPY"]).toBe(0);
  });

  it("leaves an integer field without the marker, so a client can still post it as a number", () => {
    const m = {
      entities: [
        {
          name: "Widget",
          fields: [
            { name: "qty", type: { kind: "integer" } },
            { name: "price", type: { kind: "decimal", precision: 12, scale: 3 } },
            { name: "sku", type: { kind: "text" } },
          ],
        },
      ],
    } as unknown as Manifest;
    const fields = buildUiSchema(m, new Date("2026-06-20T00:00:00Z")).entities[0]!.fields;
    expect(fields.find((f) => f.name === "qty")).toMatchObject({ input: "number" });
    expect(fields.find((f) => f.name === "qty")?.decimal).toBeUndefined();
    expect(fields.find((f) => f.name === "price")?.decimal).toEqual({ precision: 12, scale: 3 });
    expect(fields.find((f) => f.name === "sku")?.decimal).toBeUndefined();
  });

  it("marks every decimal field the core pack declares", () => {
    const declared = (buildErpCorePack().entities ?? []).flatMap((e) =>
      e.fields.filter((f) => f.type.kind === "decimal").map((f) => `${e.name}.${f.name}`),
    );
    const advertised = schema.entities.flatMap((e) =>
      e.fields.filter((f) => f.decimal !== undefined).map((f) => `${e.name}.${f.name}`),
    );
    expect([...advertised].sort()).toEqual([...declared].sort());
    expect(declared.length).toBeGreaterThan(0);
  });
});

const PERSON_ID = "11111111-1111-4111-8111-111111111111";
/** `apps/operate-server`'s shared placeholder for a bare `--api-key key:role:tenant`. */
const PLACEHOLDER_ID = "00000000-0000-4000-8000-0000000000aa";

function principalOf(over: Partial<ResolvedPrincipal>): ResolvedPrincipal {
  return {
    principalId: PERSON_ID,
    tenantId: "22222222-2222-4222-8222-222222222222",
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-06-20T00:00:00.000Z",
    ...over,
  };
}

async function viewerFor(
  principal: ResolvedPrincipal | null,
  userIdentity?: (userId: string) => Promise<UiUserIdentity | null>,
): Promise<{ status: number; viewer: UiViewer | undefined }> {
  const handler = buildUiSchemaHandler({
    schema,
    principalRoles: () => ({ primaryRole: "erp_admin", secondaryRoles: ["hr_manager"] }),
    ...(userIdentity !== undefined ? { userIdentity } : {}),
  });
  const out = await handler({
    request: { query: {} } as never,
    route: {} as never,
    principal,
    params: {},
    parsedBody: null,
  });
  if (out.kind !== "json") throw new Error(`expected json, got ${out.kind}`);
  const body = out.body as { viewer?: UiViewer };
  return { status: out.status, viewer: body.viewer };
}

describe("buildUiSchemaHandler — the viewer's identity", () => {
  it("carries the signed-in person's id, which the handler held all along and discarded", async () => {
    const { status, viewer } = await viewerFor(principalOf({}));
    expect(status).toBe(200);
    expect(viewer?.userId).toBe(PERSON_ID);
    expect(viewer?.principalKind).toBe("user");
  });

  it("withholds the id from a service account, so a bare api-key's shared placeholder is not a person", async () => {
    // Every bare `--api-key key:role:tenant` resolves to one `DEFAULT_PRINCIPAL_ID`, so an
    // unconditional `principalId` would hand every service credential in the deployment the same
    // "identity" — and a console would offer to open its record (ADR-0331's class, in a label).
    const { viewer } = await viewerFor(
      principalOf({ principalId: PLACEHOLDER_ID, principalKind: "service_account" }),
    );
    expect(viewer?.userId).toBeNull();
    expect(viewer?.principalKind).toBe("service_account");
  });

  it("still names the role for a machine credential, which is what the console showed before", async () => {
    const { viewer } = await viewerFor(principalOf({ principalKind: "system" }));
    expect(viewer?.userId).toBeNull();
    expect(viewer?.primaryRole).toBe("erp_admin");
    expect(viewer?.roles).toEqual(["erp_admin", "hr_manager"]);
  });

  it("resolves the name and email when a directory is wired", async () => {
    const seen: string[] = [];
    const { viewer } = await viewerFor(principalOf({}), async (id) => {
      seen.push(id);
      return { displayName: "Ada Lovelace", email: "ada@example.test" };
    });
    expect(seen).toEqual([PERSON_ID]);
    expect(viewer?.displayName).toBe("Ada Lovelace");
    expect(viewer?.email).toBe("ada@example.test");
  });

  it("leaves both keys ABSENT with no directory, which is not the same fact as a row carrying no name", async () => {
    const { viewer } = await viewerFor(principalOf({}));
    // Absent, not null: `displayName: null` is the claim that the row has no name, and a consumer
    // keying on `?? email` must be able to tell that from "nobody looked" (ADR-0331).
    expect(viewer).not.toHaveProperty("displayName");
    expect(viewer).not.toHaveProperty("email");
  });

  it("distinguishes a row with no display name from an unresolved one", async () => {
    const { viewer } = await viewerFor(principalOf({}), async () => ({
      displayName: null,
      email: "noname@example.test",
    }));
    expect(viewer).toHaveProperty("displayName");
    expect(viewer?.displayName).toBeNull();
    expect(viewer?.email).toBe("noname@example.test");
  });

  it("never consults the directory for a credential that names no person", async () => {
    let calls = 0;
    const { viewer } = await viewerFor(
      principalOf({ principalId: PLACEHOLDER_ID, principalKind: "service_account" }),
      async () => {
        calls += 1;
        return { displayName: "should not be read", email: "x@example.test" };
      },
    );
    expect(calls).toBe(0);
    expect(viewer).not.toHaveProperty("displayName");
  });

  it("withholds the id when the principal's id is not uuid-shaped", async () => {
    // `ResolvedPrincipalSchema` has no parse site anywhere in the workspace, so the uuid half of
    // `principalUserId` is the only thing between a resolver that minted `key:hmac-1` and a client
    // issuing `GET /v1/platform/users/key:hmac-1`.
    const { viewer } = await viewerFor(principalOf({ principalId: "hmac-key-1" }));
    expect(viewer?.userId).toBeNull();
    expect(viewer?.principalKind).toBe("user");
  });

  it("answers 401 with no tenant, before any identity read", async () => {
    let calls = 0;
    const { status } = await viewerFor(principalOf({ tenantId: null }), async () => {
      calls += 1;
      return null;
    });
    expect(status).toBe(401);
    expect(calls).toBe(0);
  });
});

// ADR-0532: the manifest's `i18n` bundle localizes the schema per request.
describe("localizeUiSchema", () => {
  const manifest = buildErpCorePack();
  const ar = localizeUiSchema(schema, manifest, "ar");
  const arEntity = (name: string) => ar.entities.find((e) => e.name === name)!;

  it("answers in Arabic for an Arabic request, and says which locales the manifest carries", () => {
    expect(ar.locale).toBe("ar");
    expect(ar.labelLocales).toEqual(expect.arrayContaining(["en", "ar"]));
    expect(localizeUiSchema(schema, manifest, "ar-AE").locale).toBe("ar");
    expect(localizeUiSchema(schema, manifest, "fr").locale).toBe("en");
  });

  it("translates what a person reads and leaves every identifier alone", () => {
    const invoice = arEntity("Invoice");
    expect(invoice.label).toBe("الفواتير");
    expect(invoice.singular).toBe("فاتورة");
    expect(invoice.name).toBe("Invoice");
    expect(invoice.slug).toBe("invoices");
    expect(invoice.module).toBe(entity("Invoice").module);
    expect(invoice.moduleLabel).toMatch(/[\u0600-\u06FF]/);
    const state = invoice.fields.find((f) => f.name === "state")!;
    expect(state.label).toMatch(/[\u0600-\u06FF]/);
    expect(state.enumValues).toEqual(
      entity("Invoice").fields.find((f) => f.name === "state")!.enumValues,
    );
    expect(state.enumLabels?.["draft"]).toBe("مسودة");
    for (const t of invoice.transitions) expect(t.label, t.name).toMatch(/[\u0600-\u06FF]/);
  });

  it("labels every role in Arabic", () => {
    for (const role of ar.roles) expect(role.label, role.name).toMatch(/[\u0600-\u06FF]/);
    expect(ar.roles.map((r) => r.name).sort()).toEqual(schema.roles.map((r) => r.name).sort());
  });

  it("keeps the built schema for English and for a manifest with no bundle", () => {
    const en = localizeUiSchema(schema, manifest, "en");
    expect(en.entities.find((e) => e.name === "Invoice")?.label).toBe(entity("Invoice").label);
    const bare = { ...manifest, i18n: undefined } as Manifest;
    const plain = buildUiSchema(bare, new Date("2026-06-20T00:00:00Z"));
    expect(localizeUiSchema(plain, bare, "ar").entities).toEqual(plain.entities);
  });

  it("falls back to the derived English for a key the bundle lacks, never to the key", () => {
    const m = {
      ...manifest,
      i18n: { ...manifest.i18n!, translations: { en: {}, ar: { "entity.Invoice": "الفواتير" } } },
    } as Manifest;
    const out = localizeUiSchema(schema, m, "ar");
    const invoice = out.entities.find((e) => e.name === "Invoice")!;
    expect(invoice.label).toBe("الفواتير");
    expect(invoice.singular).toBe(entity("Invoice").singular);
  });

  it("is what the handler serves for ?locale=ar", async () => {
    const handler = buildUiSchemaHandler({
      schema,
      manifest,
      principalRoles: () => ({ primaryRole: "erp_admin", secondaryRoles: [] }),
    });
    const principal = {
      principalId: "00000000-0000-4000-8000-000000000001",
      principalKind: "user",
      tenantId: "00000000-0000-4000-8000-000000000002",
      grantedScopes: ["erp_admin"],
    } as unknown as ResolvedPrincipal;
    const call = (query: Record<string, string>) =>
      handler({
        request: { query } as never,
        route: {} as never,
        principal,
        params: {},
        parsedBody: null,
      });
    const out = await call({ locale: "ar" });
    expect(out.kind).toBe("json");
    const body = (out as { body: { locale: string; entities: { name: string; label: string }[] } })
      .body;
    expect(body.locale).toBe("ar");
    expect(body.entities.find((e) => e.name === "Invoice")?.label).toBe("الفواتير");
    const en = (await call({})) as { body: { locale: string } };
    expect(en.body.locale).toBe("en");
  });
});

describe("buildUiSchema — kanban boards (ADR-0565)", () => {
  const core = buildErpCorePack();
  const built = buildUiSchema(core, new Date("2026-01-01T00:00:00Z"));
  const boardsOf = (name: string) => built.entities.find((e) => e.name === name)?.boards ?? [];

  it("serves the opportunity pipeline by stage with its columns in the view's order", () => {
    const [board] = boardsOf("Opportunity");
    expect(board?.key).toBe("opportunity.pipeline");
    expect(board?.stateField).toBe("stage");
    expect(board?.columns.map((c) => c.state)).toEqual([
      "prospecting",
      "qualification",
      "proposal",
      "negotiation",
      "won",
      "lost",
    ]);
    expect(board?.transitions).toContain("win");
  });

  it("does not offer the lead's convert transition, which the conversion route performs", () => {
    const [board] = boardsOf("Lead");
    expect(board?.transitions).toEqual(["start_working", "qualify", "disqualify"]);
  });

  it("answers [] for an entity with no board", () => {
    expect(boardsOf("Invoice")).toEqual([]);
  });

  it("leaves out a board naming a transition its lifecycle does not declare", () => {
    const views = {
      ...core.views,
      "lead.bad": { ...core.views!["lead.board"]!, allowedTransitions: ["nope"] },
    } as Manifest["views"];
    const schema = buildUiSchema({ ...core, views } as Manifest, new Date("2026-01-01T00:00:00Z"));
    expect(schema.entities.find((e) => e.name === "Lead")?.boards?.map((b) => b.key)).toEqual([
      "lead.board",
    ]);
  });

  it("localizes the board and column labels", () => {
    const ar = localizeUiSchema(built, core, "ar");
    const board = ar.entities.find((e) => e.name === "Opportunity")?.boards?.[0];
    expect(board?.label).toBe("مسار المبيعات");
    expect(board?.columns[4]?.label).toBe("مكسوبة");
  });
});
