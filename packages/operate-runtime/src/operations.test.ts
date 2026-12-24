import { RouteDefinitionSchema } from "@crossengin/api-gateway";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";
import {
  entityRouteSpecs,
  isPathAliasRoute,
  manifestRouteSpecs,
  routeFromSpec,
  slugAliasMap,
  slugAliasRoutes,
} from "./operations.js";

const core = buildErpCorePack();
const invoice = (core.entities ?? []).find((e) => e.name === "Invoice")!;

describe("entityRouteSpecs", () => {
  it("derives the five CRUD operations per entity", () => {
    const specs = entityRouteSpecs(invoice, []);
    expect(specs.map((s) => s.action)).toEqual(["list", "create", "read", "update", "delete"]);
  });

  it("maps CRUD to the right HTTP methods + paths", () => {
    const specs = entityRouteSpecs(invoice, []);
    const list = specs.find((s) => s.action === "list")!;
    expect(list.method).toBe("GET");
    expect(list.pathSegments).toEqual([
      { kind: "literal", value: "v1" },
      { kind: "literal", value: "invoices" },
    ]);
    const read = specs.find((s) => s.action === "read")!;
    expect(read.pathSegments.at(-1)).toEqual({ kind: "parameter", name: "id", pattern: null });
  });

  it("adds a transition route per lifecycle transition", () => {
    const specs = entityRouteSpecs(invoice, [
      {
        name: "send",
        stateField: "state",
        toState: "sent",
        fromStates: ["draft"],
        initialState: "draft",
      },
    ]);
    const send = specs.find((s) => s.action === "transition")!;
    expect(send.operationId).toBe("invoice.send");
    expect(send.method).toBe("POST");
    expect(send.pathSegments.at(-1)).toEqual({ kind: "literal", value: "send" });
    expect(send.authOperation).toEqual({ kind: "transition", name: "send" });
  });
});

describe("manifestRouteSpecs + routeFromSpec", () => {
  it("includes the Invoice lifecycle transitions from the core workflow", () => {
    const specs = manifestRouteSpecs(core);
    const invoiceTransitions = specs.filter(
      (s) => s.entity === "Invoice" && s.action === "transition",
    );
    expect(invoiceTransitions.map((s) => s.transition?.name).sort()).toEqual([
      "mark_overdue",
      "mark_paid",
      "send",
      "void",
    ]);
  });

  it("every derived route is a valid RouteDefinition", () => {
    for (const spec of manifestRouteSpecs(core)) {
      expect(RouteDefinitionSchema.safeParse(routeFromSpec(spec)).success).toBe(true);
    }
  });
});

describe("deprecated slug aliases (ADR-0546)", () => {
  it("maps exactly erp-core's four misspelled collections, and ADR-0565's Activity, to their old spelling", () => {
    const map = slugAliasMap((core.entities ?? []).map((e) => e.name));
    expect(Object.fromEntries(map)).toEqual({
      "bills-of-materials": "bill-of-materialss",
      currencies: "currencys",
      "journal-entries": "journal-entrys",
      opportunities: "opportunitys",
      // ADR-0565's Activity was never served as `activitys`; the alias is derived, not recorded.
      activities: "activitys",
    });
  });

  it("drops an alias that another entity's canonical slug takes", () => {
    // `Partie`'s old spelling `parties` is `Party`'s canonical one: an alias there would shadow a real
    // collection, so it is dropped while `Party`'s own alias (`partys`) stays.
    expect(Object.fromEntries(slugAliasMap(["Party", "Partie"]))).toEqual({ parties: "partys" });
  });

  it("serves every route of an aliased collection at the old spelling, as the same deprecated operation", () => {
    const currency = (core.entities ?? []).find((e) => e.name === "Currency")!;
    const canonical = entityRouteSpecs(currency, []).map(routeFromSpec);
    const aliases = slugAliasRoutes(canonical, slugAliasMap(["Currency"]), [1]);
    expect(
      aliases.map((r) => [
        r.method,
        r.pathSegments
          .map((s) =>
            s.kind === "literal" ? s.value : s.kind === "parameter" ? `{${s.name}}` : "*",
          )
          .join("/"),
        r.operationId,
      ]),
    ).toEqual([
      ["GET", "v1/currencys", "currency.list"],
      ["POST", "v1/currencys", "currency.create"],
      ["GET", "v1/currencys/{id}", "currency.read"],
      ["PATCH", "v1/currencys/{id}", "currency.update"],
      ["DELETE", "v1/currencys/{id}", "currency.delete"],
    ]);
    for (const r of aliases) {
      expect(RouteDefinitionSchema.safeParse(r).success).toBe(true);
      expect(isPathAliasRoute(r)).toBe(true);
    }
    expect(canonical.some(isPathAliasRoute)).toBe(false);
  });

  it("rewrites slug positions only, never a transition name that spells one", () => {
    const route = routeFromSpec(
      entityRouteSpecs((core.entities ?? []).find((e) => e.name === "Currency")!, [
        {
          name: "currencies",
          stateField: "state",
          toState: "x",
          fromStates: ["a"],
          initialState: "a",
        },
      ]).find((s) => s.action === "transition")!,
    );
    const [alias] = slugAliasRoutes([route], slugAliasMap(["Currency"]), [1]);
    expect(alias!.pathSegments.map((s) => (s.kind === "literal" ? s.value : "{}"))).toEqual([
      "v1",
      "currencys",
      "{}",
      "currencies",
    ]);
  });

  it("gives an association route every old/new combination but the canonical one", () => {
    const route = {
      ...routeFromSpec(
        entityRouteSpecs((core.entities ?? []).find((e) => e.name === "Currency")!, [])[2]!,
      ),
      pathSegments: [
        { kind: "literal" as const, value: "v1" },
        { kind: "literal" as const, value: "currencies" },
        { kind: "parameter" as const, name: "id", pattern: null },
        { kind: "literal" as const, value: "opportunities" },
      ],
    };
    const aliases = slugAliasRoutes([route], slugAliasMap(["Currency", "Opportunity"]), [1, 3]);
    expect(
      aliases
        .map((r) => [1, 3].map((i) => (r.pathSegments[i] as { value: string }).value).join("|"))
        .sort(),
    ).toEqual(["currencies|opportunitys", "currencys|opportunities", "currencys|opportunitys"]);
  });
});
