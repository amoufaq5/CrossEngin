import { describe, expect, it } from "vitest";

import { blankSourceLiterals, lexSource, stripSourceComments } from "./source-lexer.js";

/** The shape that lost every construction after it in `node.ts` (ADR-0645). */
const NESTED = [
  'const message = `refused: ${ok ? `payroll profile ${e.subject}\'s link` : "none"} done`;',
  "// a comment after it",
  "const store = new PostgresWidgetStore(conn);",
].join("\n");

describe("lexSource", () => {
  it("ends a template nested in an interpolation where TypeScript ends it", () => {
    // Flat quote pairing closed the outer template at the inner backtick and read the apostrophe as
    // opening a string — which kept the comment and blanked the construction below it.
    const stripped = stripSourceComments(NESTED);
    expect(stripped).not.toContain("a comment after it");
    expect(stripped).toContain("new PostgresWidgetStore(conn)");

    const blanked = blankSourceLiterals(stripped);
    expect(blanked).toContain("const store = new PostgresWidgetStore(conn);");
    expect(blanked).not.toContain("payroll");
    expect(blanked).not.toContain("subject");
  });

  it("keeps every offset and newline, so a reported line still names the real line", () => {
    for (const source of [NESTED, 'const a = "one\\ntwo";\nconst b = `x\n${y}\nz`;']) {
      const blanked = blankSourceLiterals(source);
      expect(blanked.length).toBe(source.length);
      expect(blanked.split("\n").length).toBe(source.split("\n").length);
    }
    const stripped = stripSourceComments("a; /* one\ntwo */ b; // three\nc;");
    expect(stripped.split("\n").length).toBe(3);
  });

  it("counts an object literal's braces inside an interpolation", () => {
    const source = "const s = `${fn({ a: { b: 1 } })}'`;\nconst x = new PostgresWidgetStore(c);";
    expect(blankSourceLiterals(source)).toContain("const x = new PostgresWidgetStore(c);");
  });

  it("strips a comment inside an interpolation and keeps a `//` inside template text", () => {
    const source = "const s = `https://host/${id /* the id */}`;";
    const stripped = stripSourceComments(source);
    expect(stripped).toContain("https://host/");
    expect(stripped).not.toContain("the id");
  });

  it("skips a regex literal that holds a quote", () => {
    // The old blanking pass had no regex arm, so `/"/g` opened a string and inverted the pairing of
    // every quote after it — which hid three in-memory stores and their Postgres siblings.
    const source = 'const v = s.replace(/"/g, "");\nconst x = new PostgresWidgetStore(c);';
    expect(blankSourceLiterals(source)).toContain("const x = new PostgresWidgetStore(c);");
  });

  it("ends a quoted string at a newline, so a stray apostrophe costs one line", () => {
    // `.tsx` text (`<p>don't</p>`) is the live case: no compiling file has an unterminated string,
    // so a quote that reaches a newline was never a string.
    const source = "const el = <p>don't</p>;\nconst x = new PostgresWidgetStore(c);";
    expect(blankSourceLiterals(source)).toContain("const x = new PostgresWidgetStore(c);");
  });

  it("blanks an interpolation whole when asked, `${` and `}` included", () => {
    const blanked = lexSource("`a${b}c`", {
      comments: "keep",
      literals: "blank",
      interpolations: "blank",
    });
    expect(blanked).toBe(`\`${" ".repeat(6)}\``);
  });

  it("lexes an interpolation as code when asked", () => {
    const out = lexSource("`a${b + 'c'}d`", {
      comments: "strip",
      literals: "blank",
      interpolations: "code",
    });
    expect(out).toBe("` ${b + ' '} `");
  });
});
