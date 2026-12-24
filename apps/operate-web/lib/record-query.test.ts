import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  LIST_FILTER_OPS,
  consoleListHref,
  describeListFilter,
  listFilterField,
} from "./record-query";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

describe("the list filter grammar the console forwards", () => {
  it("names exactly the operators the API serves", () => {
    const source = readFileSync(`${REPO}packages/operate-runtime/src/store.ts`, "utf8");
    const match = /export const FILTER_OPS\s*=\s*\[([^\]]*)\]\s*as const/.exec(source);
    expect(match).not.toBeNull();
    const served = [...(match![1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(served.length).toBeGreaterThan(0);
    expect([...LIST_FILTER_OPS]).toEqual(served);
  });

  it("forwards a filterable field with or without a served operator, and nothing else", () => {
    const filterable = ["state", "due_date"];
    expect(listFilterField("state", filterable)).toBe("state");
    expect(listFilterField("due_date[lt]", filterable)).toBe("due_date");
    expect(listFilterField("due_date[regex]", filterable)).toBeNull();
    expect(listFilterField("total[gt]", filterable)).toBeNull();
    expect(listFilterField("limit", filterable)).toBeNull();
    expect(listFilterField("state]&limit=5", filterable)).toBeNull();
  });
});

describe("consoleListHref", () => {
  it("opens the console's list page with the translated filters, search and sort", () => {
    expect(
      consoleListHref({
        slug: "invoices",
        filters: [
          { key: "state[in]", field: "state", op: "in", value: "sent,overdue" },
          { key: "due_date[lt]", field: "due_date", op: "lt", value: "2026-09-14" },
        ],
        sort: { field: "due_date", order: "desc" },
        search: null,
      }),
    ).toBe(
      "/e/invoices?fl_state%5Bin%5D=sent%2Coverdue&fl_due_date%5Blt%5D=2026-09-14&sort=due_date&order=desc",
    );
    expect(consoleListHref({ slug: "accounts", filters: [], sort: null, search: "acme" })).toBe(
      "/e/accounts?q=acme",
    );
    expect(consoleListHref({ slug: "accounts", filters: [], sort: null, search: null })).toBe(
      "/e/accounts",
    );
  });

  it("round-trips through the list page's own reading of the URL", () => {
    const href = consoleListHref({
      slug: "invoices",
      filters: [{ key: "due_date[lt]", field: "due_date", op: "lt", value: "2026-09-14" }],
      sort: null,
      search: null,
    });
    const params = new URLSearchParams(href.split("?")[1]);
    const keys = [...params.keys()].filter((k) => k.startsWith("fl_")).map((k) => k.slice(3));
    expect(keys.map((k) => listFilterField(k, ["due_date"]))).toEqual(["due_date"]);
  });
});

describe("describeListFilter", () => {
  it("words a chip from the key, value and the field's label", () => {
    const label = (f: string): string => f.replace(/_/g, " ");
    expect(describeListFilter("due_date[lt]", "2026-09-14", label)).toBe(
      "due date is less than / before 2026-09-14",
    );
    expect(describeListFilter("state[in]", "sent,overdue", label)).toBe(
      "state is one of sent, overdue",
    );
    expect(describeListFilter("state", "draft", label)).toBe("state is draft");
  });
});
