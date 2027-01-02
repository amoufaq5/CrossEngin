import { describe, expect, it } from "vitest";

import {
  READABLE_FOLD_TABLE,
  containsFolded,
  foldReadable,
  probeReadableFold,
} from "./search-readable-fold.js";

describe("the readable accent fold (ADR-0664)", () => {
  it("maps each precomposed Latin letter to its one ASCII letter, and the dotless i to i", () => {
    expect(READABLE_FOLD_TABLE.get("é")).toBe("e");
    expect(READABLE_FOLD_TABLE.get("Ç")).toBe("C");
    expect(READABLE_FOLD_TABLE.get("ş")).toBe("s");
    expect(READABLE_FOLD_TABLE.get("ğ")).toBe("g");
    expect(READABLE_FOLD_TABLE.get("İ")).toBe("I");
    expect(READABLE_FOLD_TABLE.get("ı")).toBe("i");
    expect(READABLE_FOLD_TABLE.get("ệ")).toBe("e");
    // Not a letter plus marks: a ligature, a stroked letter, a sharp s are left alone.
    expect(READABLE_FOLD_TABLE.has("Æ")).toBe(false);
    expect(READABLE_FOLD_TABLE.has("ø")).toBe(false);
    expect(READABLE_FOLD_TABLE.has("ß")).toBe(false);
    for (const [from, to] of READABLE_FOLD_TABLE) {
      expect([...from]).toHaveLength(1);
      expect(to).toMatch(/^[A-Za-z]$/);
    }
    // The size the live check compared (PostgreSQL 16's shipped rules agree on every one).
    expect(READABLE_FOLD_TABLE.size).toBeGreaterThan(400);
  });

  it("keeps length, folds ASCII case except I, and never joins I with i", () => {
    expect(foldReadable("Café Crème")).toBe("cafe creme");
    expect(foldReadable("İSTANBUL")).toBe("Istanbul");
    expect(foldReadable("İ")).toBe("I");
    expect(foldReadable("ı")).toBe("i");
    expect(foldReadable("I")).toBe("I");
    for (const s of ["Café", "İıIi", "Ωmega", "straße", "naïve"])
      expect([...foldReadable(s)]).toHaveLength([...s].length);
  });

  it("matches across accents and ASCII case, and nowhere it should not", () => {
    expect(containsFolded("Café Operating", "cafe")).toBe(true);
    expect(containsFolded("CAFE", "café")).toBe(true);
    expect(containsFolded("Crème brûlée", "BRULEE")).toBe(true);
    expect(containsFolded("Ankara İstanbul", "Istanbul")).toBe(true);
    expect(containsFolded("kırmızı", "kirmizi")).toBe(true);
    // I and i stay apart: a Turkish collation lowers I to ı.
    expect(containsFolded("ISTANBUL", "istanbul")).toBe(false);
    expect(containsFolded("Straße", "strasse")).toBe(false);
    expect(containsFolded("anything", "")).toBe(false);
  });

  /**
   * The soundness property against a model of the store's match: `S(x) = lower(unaccent(x))`, where
   * `unaccent` applies the table (the boot check's premise) and `lower` is the Turkish lowering,
   * the collation that treats `I`/`i` differently. A folded match must imply a store match.
   */
  it("never matches where a Turkish-collated store would not", () => {
    const unaccent = (s: string) => [...s].map((c) => READABLE_FOLD_TABLE.get(c) ?? c).join("");
    const S = (s: string) => unaccent(s).toLocaleLowerCase("tr");
    const alphabet = ["a", "A", "é", "É", "I", "i", "İ", "ı", "ç", "C", "s", "ş", "Ş", " "];
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const word = (len: number) =>
      Array.from({ length: len }, () => alphabet[rand(alphabet.length)]).join("");
    let checked = 0;
    for (let k = 0; k < 20000; k += 1) {
      const v = word(1 + rand(6));
      const t = word(1 + rand(3));
      if (containsFolded(v, t)) {
        checked += 1;
        expect(S(v).includes(S(t)), `${v} / ${t}`).toBe(true);
      }
    }
    expect(checked).toBeGreaterThan(100);
  });
});

describe("the boot check (ADR-0664)", () => {
  const inputs = () => [...READABLE_FOLD_TABLE.keys()];

  function conn(answer: (xs: readonly string[]) => readonly unknown[] | Error) {
    const calls: { sql: string; params: readonly unknown[] }[] = [];
    return {
      calls,
      async query<R>(sql: string, params: readonly unknown[] = []) {
        calls.push({ sql, params });
        const xs = params[0] as string[];
        const out = answer(xs);
        if (out instanceof Error) throw out;
        return { rows: out.map((folded) => ({ folded })) as R[], rowCount: out.length };
      },
    };
  }
  const faithful = (xs: readonly string[]) => xs.map((x) => READABLE_FOLD_TABLE.get(x) ?? x);

  it("folds only when the database answers every character as the table does", async () => {
    const c = conn(faithful);
    const got = await probeReadableFold(c, (a) => `public.ce_unaccent(${a})`);
    expect(got.mode).toBe("accent_folded");
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]!.sql).toMatch(
      /SELECT public\.ce_unaccent\(u\.x\) AS folded FROM unnest\(\$1::text\[\]\) WITH ORDINALITY/,
    );
    const sent = c.calls[0]!.params[0] as string[];
    expect(sent.slice(0, inputs().length)).toEqual(inputs());
    // Every ASCII letter is asked too: the proof needs them left alone.
    expect(sent).toContain("A");
    expect(sent).toContain("z");
  });

  it("keeps the comparison as written on one differing character, naming it", async () => {
    const got = await probeReadableFold(
      conn((xs) => xs.map((x) => (x === "ı" ? "ı" : (READABLE_FOLD_TABLE.get(x) ?? x)))),
      (a) => a,
    );
    expect(got.mode).toBe("as_written");
    expect(got.reason).toContain("U+0131");
  });

  it("keeps the comparison as written when an ASCII letter is changed", async () => {
    const got = await probeReadableFold(
      conn((xs) => xs.map((x) => (x === "q" ? "k" : (READABLE_FOLD_TABLE.get(x) ?? x)))),
      (a) => a,
    );
    expect(got.mode).toBe("as_written");
  });

  it("keeps the comparison as written when the probe fails or answers short", async () => {
    expect(
      (
        await probeReadableFold(
          conn(() => new Error("function does not exist")),
          (a) => a,
        )
      ).mode,
    ).toBe("as_written");
    expect(
      (
        await probeReadableFold(
          conn((xs) => faithful(xs).slice(1)),
          (a) => a,
        )
      ).mode,
    ).toBe("as_written");
  });
});
