/**
 * Whether the `/` at `at` opens a regex literal rather than being a division operator.
 *
 * The standard heuristic and the only one available without parsing: a regex may begin wherever an
 * *expression* may begin — after an operator, an opening bracket, a comma, a colon, a semicolon or
 * `return` — while division may only follow a value.
 *
 * Exported because `blankStringBodies` needs the identical question (ADR-0356) and two copies of
 * this heuristic would be two things to keep in step — the shape this directory has found wrong
 * four times. Measured: **19** of the scanned files put a quote inside a pattern, so both scanners
 * are reachable by the defect and only one of them had it.
 */
export function opensRegexLiteral(source: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && /\s/.test(source[i] ?? "")) i -= 1;
  if (i < 0) return true;
  const ch = source[i] ?? "";
  if ("=(,:[!&|?{};+-*%^~<>".includes(ch)) return true;
  return /\breturn$/.test(source.slice(Math.max(0, i - 7), i + 1));
}
