import { opensRegexLiteral } from "./regex-literal.js";

/**
 * The one lexer the workspace rules read TypeScript source through (ADR-0660).
 *
 * Every rule in this directory reads source as text, and most of them first remove comments and
 * then blank string contents so a word inside prose or a SQL literal cannot read as code. Both
 * passes have to know where a literal ends, and until ADR-0660 each of them answered that by
 * pairing quotes flatly: a backtick opened a template and the next backtick closed it. That is
 * wrong exactly where this workspace writes the most templates — inside another template's `${…}`:
 *
 * ```ts
 * `refused: ${ok ? `payroll profile ${e.subject}'s link` : "none"} …`
 * ```
 *
 * Read flatly, the inner backtick closes the outer template, `payroll profile ${e.subject}` becomes
 * code, and the apostrophe opens a single-quoted string that runs to the next `'` anywhere in the
 * file. Everything between is misread — comments kept as code, code blanked as a string — and
 * `pg-unreachable-stores.ts` lost every `new Postgres…(` after that line in `node.ts` (ADR-0645).
 *
 * This lexer keeps a stack instead: a template's `${` enters code, that code counts its own braces,
 * and the matching `}` returns to the template. A quote or a comment inside an interpolation is
 * read as code reads it, so a nested template ends where TypeScript says it ends.
 *
 * A `'` or `"` string also ends at an unescaped newline, which is where TypeScript ends it (an
 * unterminated string literal is a syntax error, so no compiling file carries one). That bounds the
 * damage any mistake here can do to one line, and it is what stops an apostrophe in `.tsx` text
 * (`<p>don't</p>`) from swallowing the lines after it.
 */
export interface SourceLexOptions {
  /** `strip` removes comments (block comments keep their newlines); `keep` copies them. */
  readonly comments: "strip" | "keep";
  /** `blank` replaces string and template contents with spaces, keeping quotes and newlines. */
  readonly literals: "keep" | "blank";
  /**
   * What a template's `${…}` becomes: `code` lexes it as code (comments stripped as requested,
   * nested literals treated by `literals`); `blank` lexes it — so the outer template still ends in
   * the right place — and blanks all of it, including the `${` and `}`.
   */
  readonly interpolations: "code" | "blank";
}

const blankChar = (c: string): string => (c === "\n" ? "\n" : " ");

export function lexSource(source: string, options: SourceLexOptions): string {
  const n = source.length;
  let out = "";
  let i = 0;

  const emit = (text: string, blank: boolean): void => {
    if (!blank) {
      out += text;
      return;
    }
    for (const c of text) out += blankChar(c);
  };

  /** A regex literal starting at `i`, bounded by its line; copied verbatim unless blanked. */
  const regex = (blank: boolean): void => {
    const start = i;
    i += 1;
    let inClass = false;
    while (i < n) {
      const c = source[i] ?? "";
      if (c === "\n") break;
      i += 1;
      if (c === "\\") {
        if (i < n && source[i] !== "\n") i += 1;
        continue;
      }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
    }
    emit(source.slice(start, i), blank);
  };

  /** A `'` or `"` string starting at `i`. */
  const quoted = (blankAll: boolean): void => {
    const quote = source[i] ?? "";
    const blankBody = blankAll || options.literals === "blank";
    emit(quote, blankAll);
    i += 1;
    while (i < n) {
      const c = source[i] ?? "";
      if (c === "\n") return;
      i += 1;
      if (c === "\\") {
        const escaped = source[i] ?? "";
        emit(c, blankBody);
        if (i < n) {
          emit(escaped, blankBody);
          i += 1;
        }
        continue;
      }
      if (c === quote) {
        emit(c, blankAll);
        return;
      }
      emit(c, blankBody);
    }
  };

  /** A template starting at `i` (the backtick). */
  const template = (blankAll: boolean): void => {
    const blankBody = blankAll || options.literals === "blank";
    const blankInterpolation = blankAll || options.interpolations === "blank";
    emit("`", blankAll);
    i += 1;
    while (i < n) {
      const c = source[i] ?? "";
      if (c === "\\") {
        emit(source.slice(i, i + 2), blankBody);
        i += 2;
        continue;
      }
      if (c === "`") {
        emit(c, blankAll);
        i += 1;
        return;
      }
      if (c === "$" && source[i + 1] === "{") {
        emit("${", blankInterpolation);
        i += 2;
        code(true, blankInterpolation);
        if (i < n) {
          emit("}", blankInterpolation);
          i += 1;
        }
        continue;
      }
      emit(c, blankBody);
      i += 1;
    }
  };

  /**
   * Code until end of input, or — inside an interpolation — until the `}` that closes it, which is
   * left unconsumed for the template to read.
   */
  const code = (interpolation: boolean, blankAll: boolean): void => {
    let depth = 0;
    while (i < n) {
      const ch = source[i] ?? "";
      const next = source[i + 1] ?? "";
      if (ch === "/" && next === "/") {
        const end = source.indexOf("\n", i);
        const stop = end === -1 ? n : end;
        if (options.comments === "keep") emit(source.slice(i, stop), blankAll);
        i = stop;
        continue;
      }
      if (ch === "/" && next === "*") {
        const close = source.indexOf("*/", i + 2);
        const stop = close === -1 ? n : close + 2;
        const body = source.slice(i, stop);
        if (options.comments === "keep") emit(body, blankAll);
        else out += body.replace(/[^\n]/g, "");
        i = stop;
        continue;
      }
      if (ch === "/" && opensRegexLiteral(source, i)) {
        regex(blankAll);
        continue;
      }
      if (ch === '"' || ch === "'") {
        quoted(blankAll);
        continue;
      }
      if (ch === "`") {
        template(blankAll);
        continue;
      }
      if (interpolation && ch === "{") depth += 1;
      else if (interpolation && ch === "}") {
        if (depth === 0) return;
        depth -= 1;
      }
      emit(ch, blankAll);
      i += 1;
    }
  };

  code(false, false);
  return out;
}

/** Comments removed; string, template and regex contents untouched. */
export function stripSourceComments(source: string): string {
  return lexSource(source, { comments: "strip", literals: "keep", interpolations: "code" });
}

/**
 * String and template contents blanked, interpolations included, quotes and positions kept;
 * regex literals copied, because a pattern is code. Comments, if any remain, are copied.
 */
export function blankSourceLiterals(source: string): string {
  return lexSource(source, { comments: "keep", literals: "blank", interpolations: "blank" });
}
