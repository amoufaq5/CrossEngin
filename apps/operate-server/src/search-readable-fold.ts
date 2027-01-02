import type { PgConnection } from "@crossengin/kernel-pg";

/**
 * The server-side accent fold `match=readable` compares readable fields with (ADR-0664), and the
 * boot check that makes it sound for the database in front of it.
 *
 * Readable-mode search keeps a row from the store's own `?q=` list only where a readable field
 * contains the term by a comparison done here (ADR-0659). That comparison must be **no wider** than
 * the store's match on the field, or a row the list returned because a hidden field matched would
 * pass as a readable match. ADR-0659 compared as written, which is narrow by construction and misses
 * `café` for `cafe`. This fold widens it by exactly the accents the store's own fold is checked to
 * remove, and no further.
 *
 * **The proof.** Write `S(x) = lower(unaccent(x))` for the Postgres stores' match (`unaccent` through
 * the pinned `public.unaccent` dictionary, then `ILIKE`'s lowering in the column's collation), and
 * `W(x) = ascii(F(x))` for this fold: `F` maps each character in {@link READABLE_FOLD_TABLE} to one
 * ASCII letter and every other character to itself, and `ascii` lowers ASCII letters other than
 * `I`/`i`. Both are applied one character at a time, and `W` keeps length.
 *
 * If `W(v)` contains `W(t)`, then `S(v)` contains `S(t)`. Align the window: `W(vₖ) = W(tₖ)` for each
 * `k`. Two characters with one image under `W` are equal, or `F` maps both to ASCII letters that are
 * equal or differ only in case — and never `I` against `i`, which `ascii` leaves apart. The boot check
 * establishes `unaccent(c) = F(c)` for every `c` in the table and `unaccent(a) = a` for every ASCII
 * letter, so `unaccent(vₖ)` and `unaccent(tₖ)` are equal, or are ASCII letters differing only in case
 * and neither `I` nor `i` — and every collation lowers those to one letter (the Turkish and Azeri
 * rules touch only `I`/`i`; the C collation lowers ASCII too; Lithuanian may add a dot after a `j`
 * followed by an accent, which adds a character after the letter and leaves the letter as it is). So
 * `S(vₖ)` begins with `S(tₖ)` for each `k`, and because `unaccent` and `lower` are
 * character-at-a-time, `S` of the window contains `S(t)`. The term is
 * bound into `ILIKE` with its `%` and `_` unescaped, so a literal containment is a match there too; a
 * term with a backslash (`ILIKE`'s escape) is not compared (`termComparableAsWritten`).
 *
 * The premises, each stated rather than assumed silently:
 *
 * - **Checked at boot** ({@link probeReadableFold}): the dictionary maps each table character to the
 *   table's letter and leaves ASCII letters alone. Any mismatch, or a probe that cannot run, keeps
 *   the comparison as written.
 * - **Single-character rules**: the dictionary's rules have one-character sources, so `unaccent` is a
 *   character-at-a-time map. True of the rules file PostgreSQL ships (0 multi-character sources of
 *   1,650 in PostgreSQL 16); a hand-edited rules file with longer sources is outside the proof.
 * - **Lowering changes no letter by its context**, except Greek sigma, whose final form an ICU
 *   collation picks from context: a term holding one is not compared at all
 *   (`termComparableAsWritten`). A context rule that only adds a mark after a letter (Lithuanian)
 *   keeps the containment, as above.
 *
 * The in-memory store folds nothing but case, so this fold would be wider than its match there;
 * `--store memory` keeps the comparison as written.
 */

/** Which comparison readable-mode search uses for a field the list cannot filter by (ADR-0659, ADR-0664). */
export type ReadableFoldMode = "as_written" | "accent_folded";

/** The Unicode ranges the table is built from: Latin-1 Supplement, Latin Extended-A and -B, and Extended Additional. */
const FOLD_RANGES: readonly (readonly [number, number])[] = [
  [0x00c0, 0x024f],
  [0x1e00, 0x1eff],
];

function buildTable(): ReadonlyMap<string, string> {
  const table = new Map<string, string>();
  for (const [from, to] of FOLD_RANGES) {
    for (let cp = from; cp <= to; cp += 1) {
      const c = String.fromCodePoint(cp);
      const d = c.normalize("NFD");
      const base = d.charAt(0);
      // A letter whose canonical decomposition is one ASCII letter and combining marks: the fold
      // removes the marks. Anything else (a ligature, a stroked letter) is left as it is.
      if (d.length > 1 && /^[A-Za-z]$/.test(base) && /^\p{M}+$/u.test(d.slice(1)))
        table.set(c, base);
    }
  }
  // The dotless i has no decomposition; the dictionary maps it to `i`, and the check confirms it.
  table.set("ı", "i");
  return table;
}

/**
 * Each character the fold maps, to the one ASCII letter it maps to: the precomposed Latin letters
 * whose canonical decomposition is an ASCII letter and combining marks, plus the dotless `ı`. Built
 * from the runtime's Unicode data (canonical decompositions are stable by Unicode's policy), and
 * checked against the database at boot before it is used.
 */
export const READABLE_FOLD_TABLE: ReadonlyMap<string, string> = buildTable();

/** ASCII letters lowered except `I`, the one whose lowering differs between collations (ADR-0659). */
function lowerAsciiExceptI(s: string): string {
  return s.replace(/[A-HJ-Z]/g, (c) => c.toLowerCase());
}

/** `W(x)`: the table's letter for each mapped character, then ASCII case except `I`/`i`. */
export function foldReadable(s: string): string {
  let out = "";
  for (const ch of s) out += READABLE_FOLD_TABLE.get(ch) ?? ch;
  return lowerAsciiExceptI(out);
}

/** Whether `value` contains `term` under {@link foldReadable}; only meaningful once the probe passed. */
export function containsFolded(value: string, term: string): boolean {
  if (term === "") return false;
  return foldReadable(value).includes(foldReadable(term));
}

/** What the boot check found. */
export interface ReadableFoldProbe {
  readonly mode: ReadableFoldMode;
  /** Why the mode is what it is, for the boot line. */
  readonly reason: string;
}

const ASCII_LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"];

/**
 * Asks the database what its fold does to every character the table maps and to every ASCII letter,
 * through the store's own fold expression (`fold`, e.g. `public.ce_unaccent(...)`), and answers
 * `accent_folded` only when each answer is the table's (ADR-0664). One statement, read-only. A
 * mismatch or an error answers `as_written`, naming why; the search still works, narrower.
 */
export async function probeReadableFold(
  conn: Pick<PgConnection, "query">,
  fold: (argSql: string) => string,
): Promise<ReadableFoldProbe> {
  const inputs = [...READABLE_FOLD_TABLE.keys(), ...ASCII_LETTERS];
  const expected = [...READABLE_FOLD_TABLE.values(), ...ASCII_LETTERS];
  let folded: readonly unknown[];
  try {
    const r = await conn.query<{ folded: unknown }>(
      `SELECT ${fold("u.x")} AS folded FROM unnest($1::text[]) WITH ORDINALITY AS u(x, o) ORDER BY u.o`,
      [inputs],
    );
    folded = r.rows.map((row) => row.folded);
  } catch (err) {
    return {
      mode: "as_written",
      reason: `the database's accent fold could not be asked (${err instanceof Error ? err.message.slice(0, 160) : "error"})`,
    };
  }
  if (folded.length !== inputs.length)
    return {
      mode: "as_written",
      reason: `the database answered ${String(folded.length)} of ${String(inputs.length)} characters`,
    };
  const differing: string[] = [];
  for (let i = 0; i < inputs.length; i += 1)
    if (folded[i] !== expected[i]) differing.push(inputs[i] as string);
  if (differing.length > 0)
    return {
      mode: "as_written",
      reason: `the database's accent fold differs from the server's on ${String(differing.length)} character(s) (first: U+${(differing[0] as string).codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")})`,
    };
  return {
    mode: "accent_folded",
    reason: `the database's accent fold agrees with the server's on all ${String(READABLE_FOLD_TABLE.size)} accented letters`,
  };
}
