import { describe, expect, it } from "vitest";

import { objectLiteralFields } from "./pg-column-bindings.js";
import {
  clauseOf,
  foldStringConcatenations,
  matchBracket,
  splitTopLevel,
  untilTemplateEnd,
} from "./pg-column-coverage.js";
import { bodyEnd } from "./pg-unreadable-rows.js";

/*
 * The bracket counters and splitters the workspace rules use, each read through `source-lexer.ts`
 * (ADR-0665). Every case here is one the local span-skippers they replaced got wrong: they paired
 * quotes flatly and did not know a regex, so a template nested in an interpolation closed the outer
 * one and a quote inside a pattern opened a string.
 */
describe("the rules' span skippers read through the one lexer", () => {
  it("matches a bracket past a template nested in an interpolation", () => {
    const text = '(a, `${x ? `)` : "y"}`, b) + rest';
    expect(text.slice(matchBracket(text, 0))).toBe(" + rest");
  });

  it("matches a body's brace past a regex holding a brace and a quote", () => {
    const text = 'function f() { const r = /[{"]/; return r; } tail';
    const open = text.indexOf("{");
    expect(text.slice(bodyEnd(text, open))).toBe(" tail");
  });

  it("does not split on a comma inside a regex or a nested template", () => {
    expect(splitTopLevel("a, /,/g, `${`,`}`, b")).toEqual(["a", "/,/g", "`${`,`}`", "b"]);
  });

  it("keeps an object literal's later fields after a value whose regex holds a quote", () => {
    // The live case: `GbRtiFactsSchema`'s `title` carries `/^[A-Za-z][A-Za-z\- .']{0,34}$/`, and the
    // fields after it were invisible to the value-set rules.
    const fields = objectLiteralFields(
      'title: z.string().regex(/^[A-Z .\']{0,3}$/), gender: z.enum(["M", "F"])',
    );
    expect([...fields.keys()]).toEqual(["title", "gender"]);
  });

  it("ends a SQL template at its own backtick, not a nested one", () => {
    const tail = " (a, b) ${cond ? `x` : `y`} RETURNING id`, [params]";
    expect(untilTemplateEnd(tail)).toBe(" (a, b) ${cond ? `x` : `y`} RETURNING id");
    expect(clauseOf(" a = $1, b = ${p ? `c` : `d`}` WHERE x")).toBe(
      " a = $1, b = ${p ? `c` : `d`}",
    );
  });

  it("folds a concatenation across lines into one template the lexer can still read", () => {
    // The fold carries the separators' newlines into the body, and a `'`/`"` string cannot hold one,
    // so the joined literal is written as a template.
    const code = 'q(`INSERT INTO ${t}` +\n  " (a," +\n  " b)", []);';
    const folded = foldStringConcatenations(code);
    expect(folded).toBe("q(`INSERT INTO ${t}\n (a,\n b)`, []);");
    expect(folded.split("\n").length).toBe(code.split("\n").length);
  });

  it("leaves a pair unfolded when a plain half would break a template", () => {
    const code = '"a `b`" +\n "c"';
    expect(foldStringConcatenations(code)).toBe(code);
  });
});
