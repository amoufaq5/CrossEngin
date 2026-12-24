import { describe, expect, it } from "vitest";

import {
  canonicalize,
  el,
  leaf,
  parseXml,
  serializeDocument,
  textOf,
  at,
  XmlParseError,
} from "./xml.js";

describe("xml", () => {
  it("escapes text and attributes as C14N requires", () => {
    const e = el("a", { b: 'x"<&\t' }, 'y<>&"\r');
    expect(canonicalize(e)).toBe('<a b="x&quot;&lt;&amp;&#x9;">y&lt;&gt;&amp;"&#xD;</a>');
  });

  it("writes empty elements as start and end tags and sorts attributes", () => {
    expect(canonicalize(el("r", { z: "1", a: "2" }))).toBe('<r a="2" z="1"></r>');
  });

  it("renders namespace declarations first, sorted, and only where in scope for exclusive C14N", () => {
    const doc = el(
      "p:r",
      { "xmlns:p": "urn:p", "xmlns:q": "urn:q" },
      el("p:c", null, leaf("q:d", "1")),
    );
    expect(canonicalize(doc)).toBe(
      '<p:r xmlns:p="urn:p" xmlns:q="urn:q"><p:c><q:d>1</q:d></p:c></p:r>',
    );
    const child = at(doc, "p:c");
    expect(child).not.toBeNull();
    if (child === null) return;
    expect(
      canonicalize(
        child,
        "exclusive",
        new Map([
          ["p", "urn:p"],
          ["q", "urn:q"],
        ]),
      ),
    ).toBe('<p:c xmlns:p="urn:p"><q:d xmlns:q="urn:q">1</q:d></p:c>');
    expect(
      canonicalize(
        child,
        "inclusive",
        new Map([
          ["p", "urn:p"],
          ["q", "urn:q"],
        ]),
      ),
    ).toBe('<p:c xmlns:p="urn:p" xmlns:q="urn:q"><q:d>1</q:d></p:c>');
  });

  it("round-trips a document through parse and serialise", () => {
    const doc = el("r", { xmlns: "urn:x" }, leaf("a", "A&B"), el("b", { c: "1" }));
    const text = serializeDocument(doc);
    expect(text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    const back = parseXml(text);
    expect(canonicalize(back)).toBe(canonicalize(doc));
    expect(textOf(at(back, "a"))).toBe("A&B");
  });

  it("refuses comments, processing instructions, DTDs and stray ampersands", () => {
    for (const bad of [
      "<a><!-- c --></a>",
      "<a><?pi x?></a>",
      "<!DOCTYPE a><a/>",
      "<a>x & y</a>",
      "<a>&nbsp;</a>",
    ]) {
      expect(() => parseXml(bad)).toThrow(XmlParseError);
    }
  });
});
