import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  REFUSAL_CATALOG_FILE,
  REFUSAL_CODE_SOURCES,
  blankStrings,
  compareRefusalCatalog,
  readRefusalCatalogKeys,
  readRefusalProducers,
  resolveRefusalCensus,
  scanRefusalCodes,
  scanRefusalSites,
  type ProducerSource,
} from "./refusal-codes.js";
import { REPO_ROOT } from "./workspace-sql-scan.js";

const producers = readRefusalProducers();
const scan = scanRefusalCodes(producers);
const census = resolveRefusalCensus(scan, producers);
const catalogKeys = readRefusalCatalogKeys(
  readFileSync(join(REPO_ROOT, REFUSAL_CATALOG_FILE), "utf8"),
);

describe("the refusal census over the workspace", () => {
  it("reads enough of the tree for a clean answer to mean something", () => {
    // Floors, not equalities: a scan that stopped matching would report zero findings and pass.
    expect(scan.filesScanned).toBeGreaterThan(250);
    expect(scan.sites.length).toBeGreaterThan(500);
    expect(census.codes.length).toBeGreaterThan(300);
    expect(census.problemTypes.length).toBeGreaterThan(30);
    expect(census.codes).toEqual(
      expect.arrayContaining([
        "server_reference_unresolved",
        "lifecycle_state_not_writable",
        "period_locked",
        "exchange_rate_unresolved",
        "maker_cannot_approve",
        "invoice_locked",
        "upstream_unreachable",
      ]),
    );
  });

  it("accounts for every computed refusal code, in both directions", () => {
    expect(census.findings).toEqual([]);
  });

  it("has a catalog entry for every code the server can answer, and none for a code it no longer does", () => {
    expect(compareRefusalCatalog(census, catalogKeys)).toEqual({
      missing: [],
      stale: [],
      duplicated: [],
    });
  });
});

describe("the census fails on the edits it exists for", () => {
  const file = "packages/operate-runtime/src/zz-new.ts";

  it("reports a new computed code nobody declared", () => {
    const extra: ProducerSource = {
      file,
      text: "export const h = () => json(409, { error: whichever(), detail: 'x' });",
    };
    const all = [...producers, extra];
    const found = resolveRefusalCensus(scanRefusalCodes(all), all).findings.map(
      (f) => `${f.kind} ${f.key}`,
    );
    expect(found).toEqual([`undeclared_site ${file}::whichever()`]);
  });

  it("reports a new literal code the catalog does not explain", () => {
    const extra: ProducerSource = {
      file,
      text: 'export const h = () => json(422, { error: "brand_new_refusal", detail: "x" });',
    };
    const all = [...producers, extra];
    expect(
      compareRefusalCatalog(resolveRefusalCensus(scanRefusalCodes(all), all), catalogKeys).missing,
    ).toEqual(["brand_new_refusal"]);
  });

  it("reports a stale entry and a declaration whose site is gone", () => {
    expect(compareRefusalCatalog(census, [...catalogKeys, "no_longer_emitted"]).stale).toEqual([
      "no_longer_emitted",
    ]);
    const findings = resolveRefusalCensus(scan, producers, {
      ...REFUSAL_CODE_SOURCES,
      [`${file}::gone`]: { occurrences: 1, sources: [{ kind: "forwarded", reason: "x" }] },
    }).findings;
    expect(findings.map((f) => f.kind)).toEqual(["declaration_unused"]);
  });

  it("reports a second site added beside a declared one", () => {
    const key = "packages/operate-runtime/src/write-guards.ts::lockedError";
    const declared = REFUSAL_CODE_SOURCES[key];
    expect(declared).toBeDefined();
    const findings = resolveRefusalCensus(scan, producers, {
      ...REFUSAL_CODE_SOURCES,
      [key]: { occurrences: (declared?.occurrences ?? 0) + 1, sources: declared?.sources ?? [] },
    }).findings;
    expect(findings.map((f) => f.kind)).toEqual(["occurrences_mismatch"]);
  });

  it("reports a vocabulary that is no longer a readable constant", () => {
    const key = "apps/operate-server/src/ai-assist.ts::result.refusal";
    const findings = resolveRefusalCensus(scan, producers, {
      ...REFUSAL_CODE_SOURCES,
      [key]: {
        occurrences: 1,
        sources: [
          {
            kind: "vocabulary",
            file: "apps/operate-server/src/ai-assist.ts",
            constant: "NO_SUCH_THING",
            take: "members",
          },
        ],
      },
    }).findings;
    expect(findings.map((f) => f.kind)).toEqual(["vocabulary_unreadable"]);
  });
});

describe("what the scanner reads as a refusal body", () => {
  const sites = (text: string) => scanRefusalSites("f.ts", text);

  it("reads a literal, a ternary of literals and a computed value", () => {
    expect(sites('json(400, { error: "a_b", detail: "x" })')[0]?.codes).toEqual(["a_b"]);
    expect(sites('json(400, { error: ok ? "a" : "b" })')[0]?.codes).toEqual(["a", "b"]);
    expect(sites("json(400, { error: code, detail })")[0]?.codes).toBeNull();
    expect(sites("return { status: 422, error, detail };")[0]?.expression).toBe("error");
  });

  it("ignores a type literal, a destructuring pattern, a log record and a ternary branch", () => {
    expect(sites("interface X { readonly error: string; readonly detail: string }")).toEqual([]);
    expect(sites("const { error, detail } = refusal;")).toEqual([]);
    expect(sites('return { outcome: "failed", error };')).toEqual([]);
    expect(sites('const s = typeof error === "string" ? error : `x`;')).toEqual([]);
  });

  it("does not read a key inside a string or a template, even one with a nested template", () => {
    expect(sites('const t = `{ error: "x", detail: ${a ? `}` : "{"} }`;')).toEqual([]);
    expect(blankStrings('a("{x}")')).toBe('a("   ")');
  });
});
