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
  /**
   * What a regex literal becomes: `keep` copies it (a pattern is code); `blank` replaces it with
   * spaces, for a pass that reads the result as structure and cannot afford a bracket or a quote
   * inside a pattern. Defaults to `keep`.
   */
  readonly regexes?: "keep" | "blank";
}

const blankChar = (c: string): string => (c === "\n" ? "\n" : " ");

/**
 * The cursor every entry point shares. One set of decisions — where a comment, a string, a
 * template, an interpolation and a regex begin and end — answered once, so `lexSource`,
 * `skipNonCode` and `templateBodyEnd` cannot disagree about where a literal ends (ADR-0665).
 */
class Lexer {
  i = 0;
  private out = "";

  constructor(
    private readonly source: string,
    private readonly options: SourceLexOptions,
    /** `false` walks without building output, for the span skippers. */
    private readonly emitting: boolean,
  ) {}

  result(): string {
    return this.out;
  }

  private emit(text: string, blank: boolean): void {
    if (!this.emitting) return;
    if (!blank) {
      this.out += text;
      return;
    }
    for (const c of text) this.out += blankChar(c);
  }

  /** A regex literal starting at `i`, bounded by its line. */
  regex(blank: boolean): void {
    const { source } = this;
    const n = source.length;
    const start = this.i;
    this.i += 1;
    let inClass = false;
    while (this.i < n) {
      const c = source[this.i] ?? "";
      if (c === "\n") break;
      this.i += 1;
      if (c === "\\") {
        if (this.i < n && source[this.i] !== "\n") this.i += 1;
        continue;
      }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
    }
    // A pattern's flags are identifier characters and lex as code either way.
    this.emit(source.slice(start, this.i), blank || this.options.regexes === "blank");
  }

  /** A `'` or `"` string starting at `i`; it ends at its quote or before an unescaped newline. */
  quoted(blankAll: boolean): void {
    const { source } = this;
    const n = source.length;
    const quote = source[this.i] ?? "";
    const blankBody = blankAll || this.options.literals === "blank";
    this.emit(quote, blankAll);
    this.i += 1;
    while (this.i < n) {
      const c = source[this.i] ?? "";
      if (c === "\n") return;
      this.i += 1;
      if (c === "\\") {
        const escaped = source[this.i] ?? "";
        this.emit(c, blankBody);
        if (this.i < n) {
          this.emit(escaped, blankBody);
          this.i += 1;
        }
        continue;
      }
      if (c === quote) {
        this.emit(c, blankAll);
        return;
      }
      this.emit(c, blankBody);
    }
  }

  /** A template starting at `i` (the backtick). */
  template(blankAll: boolean): void {
    this.emit("`", blankAll);
    this.i += 1;
    this.templateBody(blankAll);
  }

  /**
   * A template's text from `i` to and including its closing backtick, interpolations lexed as code
   * with their own braces counted. Answers whether the closing backtick was reached.
   */
  templateBody(blankAll: boolean): boolean {
    const { source } = this;
    const n = source.length;
    const blankBody = blankAll || this.options.literals === "blank";
    const blankInterpolation = blankAll || this.options.interpolations === "blank";
    while (this.i < n) {
      const c = source[this.i] ?? "";
      if (c === "\\") {
        this.emit(source.slice(this.i, this.i + 2), blankBody);
        this.i += 2;
        continue;
      }
      if (c === "`") {
        this.emit(c, blankAll);
        this.i += 1;
        return true;
      }
      if (c === "$" && source[this.i + 1] === "{") {
        this.emit("${", blankInterpolation);
        this.i += 2;
        this.code(true, blankInterpolation);
        if (this.i < n) {
          this.emit("}", blankInterpolation);
          this.i += 1;
        }
        continue;
      }
      this.emit(c, blankBody);
      this.i += 1;
    }
    return false;
  }

  /**
   * Whatever is not code starting at `i` — a comment, a string, a template or a regex — consumed,
   * answering `true`; `false` (and `i` unmoved) when code starts at `i`.
   */
  nonCode(blankAll: boolean): boolean {
    const { source } = this;
    const n = source.length;
    const ch = source[this.i] ?? "";
    const next = source[this.i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", this.i);
      const stop = end === -1 ? n : end;
      if (this.options.comments === "keep") this.emit(source.slice(this.i, stop), blankAll);
      this.i = stop;
      return true;
    }
    if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", this.i + 2);
      const stop = close === -1 ? n : close + 2;
      const body = source.slice(this.i, stop);
      if (this.options.comments === "keep") this.emit(body, blankAll);
      else if (this.emitting) this.out += body.replace(/[^\n]/g, "");
      this.i = stop;
      return true;
    }
    if (ch === "/" && opensRegexLiteral(source, this.i)) {
      this.regex(blankAll);
      return true;
    }
    if (ch === '"' || ch === "'") {
      this.quoted(blankAll);
      return true;
    }
    if (ch === "`") {
      this.template(blankAll);
      return true;
    }
    return false;
  }

  /**
   * Code until end of input, or — inside an interpolation — until the `}` that closes it, which is
   * left unconsumed for the template to read.
   */
  code(interpolation: boolean, blankAll: boolean): void {
    const { source } = this;
    const n = source.length;
    let depth = 0;
    while (this.i < n) {
      if (this.nonCode(blankAll)) continue;
      const ch = source[this.i] ?? "";
      if (interpolation && ch === "{") depth += 1;
      else if (interpolation && ch === "}") {
        if (depth === 0) return;
        depth -= 1;
      }
      this.emit(ch, blankAll);
      this.i += 1;
    }
  }
}

const WALK: SourceLexOptions = { comments: "keep", literals: "keep", interpolations: "code" };

export function lexSource(source: string, options: SourceLexOptions): string {
  const lexer = new Lexer(source, options, true);
  lexer.code(false, false);
  return lexer.result();
}

/**
 * The index just past the comment, string, template or regex literal that begins at `at`, or `-1`
 * when code begins there.
 *
 * The one span-skipper every rule's bracket counter uses (ADR-0665). Before it, a dozen rules each
 * carried a local `skipString` that paired quotes flatly, so a template nested in an interpolation
 * closed the outer one early and an apostrophe in the inner text opened a string that ran on — the
 * defect ADR-0660 fixed in the passes and left in the counters that read their output. A `'` or
 * `"` string that reaches a newline stops before it (the index of the newline), as `lexSource`
 * does. A `/` is a regex exactly where `opensRegexLiteral` says so; a counter handed a fragment
 * that begins with one reads it as a regex, which is the conservative answer for a bracket count.
 */
export function skipNonCode(code: string, at: number): number {
  const lexer = new Lexer(code, WALK, false);
  lexer.i = at;
  return lexer.nonCode(false) ? lexer.i : -1;
}

/**
 * The index of the backtick closing the template whose text `from` is inside, or `-1` when the
 * text ends first. For a caller holding a position in a SQL template — the rest of the statement
 * is the rest of the template, and a nested template inside one of its `${…}` does not end it.
 */
export function templateBodyEnd(text: string, from = 0): number {
  const lexer = new Lexer(text, WALK, false);
  lexer.i = from;
  return lexer.templateBody(false) ? lexer.i - 1 : -1;
}

/**
 * The literal text between a template literal's interpolations, when `text` is exactly one template
 * literal; `null` otherwise. An interpolation is skipped as code, so one holding a brace, a string or
 * another template does not split the text in the wrong place.
 */
export function templateLiteralParts(text: string): readonly string[] | null {
  if (text[0] !== "`") return null;
  const parts: string[] = [];
  const lexer = new Lexer(text, WALK, false);
  lexer.i = 1;
  let segment = 1;
  while (lexer.i < text.length) {
    const c = text[lexer.i];
    if (c === "\\") {
      lexer.i += 2;
      continue;
    }
    if (c === "`") {
      parts.push(text.slice(segment, lexer.i));
      return lexer.i === text.length - 1 ? parts : null;
    }
    if (c === "$" && text[lexer.i + 1] === "{") {
      parts.push(text.slice(segment, lexer.i));
      lexer.i += 2;
      lexer.code(true, false);
      lexer.i += 1;
      segment = lexer.i;
      continue;
    }
    lexer.i += 1;
  }
  return null;
}

/** Comments removed; string, template and regex contents untouched. */
export function stripSourceComments(source: string): string {
  return lexSource(source, { comments: "strip", literals: "keep", interpolations: "code" });
}

/**
 * String and template contents blanked, quotes and positions kept; regex literals copied, because
 * a pattern is code. A template's `${…}` is lexed as code and left visible, with its own literals
 * blanked, because an expression inside a placeholder is code a rule has to see (ADR-0665): a
 * construction, a column read or a refusal body written there is as real as one written outside.
 * Comments, if any remain, are copied.
 */
export function blankSourceLiterals(source: string): string {
  return lexSource(source, { comments: "keep", literals: "blank", interpolations: "code" });
}
