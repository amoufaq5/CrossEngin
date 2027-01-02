import { describe, expect, it } from "vitest";

import {
  blankSourceLiterals,
  lexSource,
  skipNonCode,
  stripSourceComments,
  templateBodyEnd,
  templateLiteralParts,
} from "./source-lexer.js";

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
    expect(blanked).not.toContain("refused");
    // The interpolations are code and stay visible (ADR-0665); only the template text is blanked.
    expect(blanked).toContain("${ok ?");
    expect(blanked).toContain("${e.subject}");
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

  it("shows interpolation code to the blanking pass, with the literals inside it blanked", () => {
    // Until ADR-0665 a construction written inside a placeholder was invisible to every rule.
    const source = "const s = `id: ${new PostgresWidgetStore(c).name('x')}`;";
    const blanked = blankSourceLiterals(source);
    expect(blanked).toContain("new PostgresWidgetStore(c).name(' ')");
    expect(blanked).not.toContain("id:");
    expect(blanked.length).toBe(source.length);
  });

  it("blanks a regex literal when asked, slashes included; its flags lex as code", () => {
    const out = lexSource('a = /[{"]/g;', {
      comments: "keep",
      literals: "blank",
      interpolations: "code",
      regexes: "blank",
    });
    expect(out).toBe(`a = ${" ".repeat(6)}g;`);
  });
});

describe("skipNonCode", () => {
  it("answers -1 where code begins", () => {
    expect(skipNonCode("a + b", 0)).toBe(-1);
    expect(skipNonCode("a / b", 2)).toBe(-1);
  });

  it("skips a template whose interpolation holds another template and an apostrophe", () => {
    const text = "`a ${x ? `b's` : '}'} c` + rest";
    const end = skipNonCode(text, 0);
    expect(text.slice(end)).toBe(" + rest");
  });

  it("skips a regex that holds a quote and a brace, and a comment", () => {
    expect(skipNonCode('(/["{]/g)', 1)).toBe(7);
    expect(skipNonCode("// note ] )\nx", 0)).toBe(11);
    expect(skipNonCode("/* ] */x", 0)).toBe(7);
  });

  it("stops a quoted string before the newline it reaches", () => {
    expect(skipNonCode("'don\nt'", 0)).toBe(4);
  });
});

describe("templateBodyEnd", () => {
  it("finds the backtick that closes the template, past a nested one in an interpolation", () => {
    const tail = " (a, b) ${cond ? `x` : `y`} RETURNING id` , [params]";
    expect(tail.slice(templateBodyEnd(tail))).toBe("` , [params]");
  });

  it("answers -1 when the text ends first", () => {
    expect(templateBodyEnd("no close ${a}")).toBe(-1);
    expect(templateBodyEnd("an escaped one \\`")).toBe(-1);
  });
});

describe("templateLiteralParts", () => {
  it("splits on interpolations that hold braces and templates", () => {
    expect(templateLiteralParts("`a_${f({ k: `${b}` })}_z`")).toEqual(["a_", "_z"]);
  });

  it("answers null for anything but exactly one template literal", () => {
    expect(templateLiteralParts('"a"')).toBeNull();
    expect(templateLiteralParts("`a` + b")).toBeNull();
  });
});
