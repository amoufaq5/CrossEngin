import { describe, expect, it } from "vitest";

import { XmlParseError, canonicalize, el, namespaceScopes, parseXml } from "./xml.js";

// The einvoicing package keeps its own suite over the behaviour it relies on; this one covers what
// single sign-on's signature verification added (ADR-0576): the `xml` prefix, `InclusiveNamespaces`,
// the empty default namespace at an apex, and the parser's refusals of untrusted input.

describe("canonicalize — additions for XML signatures", () => {
  it("sorts xml:lang by its namespace and never declares the xml prefix", () => {
    const tree = parseXml('<a:R xmlns:a="urn:a" xml:lang="en" z="1"><a:C/></a:R>');
    expect(canonicalize(tree, "exclusive")).toBe(
      '<a:R xmlns:a="urn:a" z="1" xml:lang="en"><a:C></a:C></a:R>',
    );
    expect(canonicalize(tree, "inclusive")).toBe(
      '<a:R xmlns:a="urn:a" z="1" xml:lang="en"><a:C></a:C></a:R>',
    );
  });

  it("renders an InclusiveNamespaces prefix that is in scope but not visibly used", () => {
    const tree = parseXml('<a:R xmlns:a="urn:a" xmlns:xs="urn:xs"><a:C>v</a:C></a:R>');
    const child = tree.children[0];
    if (child?.kind !== "element") throw new Error("fixture");
    const scope = namespaceScopes(tree).get(tree);
    expect(canonicalize(child, "exclusive", scope)).toBe('<a:C xmlns:a="urn:a">v</a:C>');
    expect(canonicalize(child, "exclusive", scope, { inclusivePrefixes: ["xs"] })).toBe(
      '<a:C xmlns:a="urn:a" xmlns:xs="urn:xs">v</a:C>',
    );
    // A prefix not in scope contributes nothing, and #default names the default namespace.
    expect(
      canonicalize(child, "exclusive", scope, { inclusivePrefixes: ["nope", "#default"] }),
    ).toBe('<a:C xmlns:a="urn:a">v</a:C>');
  });

  it('does not render xmlns="" at an apex, and does render it to undo an output ancestor\'s default', () => {
    expect(canonicalize(parseXml('<R xmlns=""><C/></R>'))).toBe("<R><C></C></R>");
    expect(canonicalize(parseXml('<R xmlns="urn:x"><C xmlns=""/></R>'))).toBe(
      '<R xmlns="urn:x"><C xmlns=""></C></R>',
    );
    expect(canonicalize(parseXml('<R xmlns="urn:x"><C xmlns=""/></R>'), "exclusive")).toBe(
      '<R xmlns="urn:x"><C xmlns=""></C></R>',
    );
  });

  it("leaves documents without these features byte-identical in both modes", () => {
    const tree = el("p:A", { "xmlns:p": "urn:p", b: "2", a: "1" }, el("p:B", null, "x & y"));
    expect(canonicalize(tree)).toBe('<p:A xmlns:p="urn:p" a="1" b="2"><p:B>x &amp; y</p:B></p:A>');
    expect(canonicalize(tree, "exclusive")).toBe(
      '<p:A xmlns:p="urn:p" a="1" b="2"><p:B>x &amp; y</p:B></p:A>',
    );
  });
});

describe("parseXml — refusals of untrusted input", () => {
  it("refuses a duplicate attribute rather than reading the first", () => {
    expect(() => parseXml('<R ID="a" ID="b"/>')).toThrow(XmlParseError);
  });

  it("refuses '<' inside an attribute value", () => {
    expect(() => parseXml('<R a="x<y"/>')).toThrow(XmlParseError);
  });

  it("refuses a DOCTYPE, a comment and a processing instruction", () => {
    expect(() => parseXml('<!DOCTYPE R [<!ENTITY e "x">]><R>&e;</R>')).toThrow(XmlParseError);
    expect(() => parseXml("<R><!-- c --></R>")).toThrow(XmlParseError);
    expect(() => parseXml("<R><?pi x?></R>")).toThrow(XmlParseError);
    expect(() => parseXml("<R>&e;</R>")).toThrow(XmlParseError);
  });

  it("bounds nesting when asked, counting the root as depth 1", () => {
    const nested = (n: number): string => "<a>".repeat(n) + "</a>".repeat(n);
    expect(() => parseXml(nested(3), { maxDepth: 3 })).not.toThrow();
    expect(() => parseXml(nested(4), { maxDepth: 3 })).toThrow(/nested deeper than 3/);
    expect(() => parseXml("<a><b/><b/><b/></a>", { maxDepth: 2 })).not.toThrow();
    // Unbounded, the parser recurses per level and a few thousand levels exhaust the stack — which
    // is why a reader of untrusted input passes a bound.
    expect(() => parseXml(nested(5000), { maxDepth: 64 })).toThrow(XmlParseError);
  });

  it("refuses a character XML does not allow, raw or by reference (ADR-0589)", () => {
    // A lone surrogate hashes as U+FFFD in UTF-8, so accepting one made two documents share a digest.
    expect(() => parseXml("<R>&#xD800;</R>")).toThrow(XmlParseError);
    expect(() => parseXml('<R a="&#55296;"/>')).toThrow(XmlParseError);
    expect(() => parseXml("<R>&#0;</R>")).toThrow(XmlParseError);
    expect(() => parseXml("<R>&#xFFFE;</R>")).toThrow(XmlParseError);
    expect(() => parseXml("<R>\u0001</R>")).toThrow(XmlParseError);
    expect(() => parseXml("<R>\uD800</R>")).toThrow(XmlParseError);
    // The characters XML does allow still read, a supplementary one included.
    expect(parseXml("<R>&#9;&#xA;&#x1F600;\u00e9\uD83D\uDE00</R>").children[0]).toEqual({
      kind: "text",
      value: "\t\n\u{1F600}\u00e9\u{1F600}",
    });
  });

  it("refuses a namespace declaration Namespaces in XML forbids (ADR-0589)", () => {
    expect(() => parseXml('<R xmlns:xml="urn:other"/>')).toThrow(/xml prefix/);
    expect(() => parseXml('<R xmlns:xmlns="urn:x"/>')).toThrow(/xmlns prefix/);
    expect(() => parseXml('<R xmlns:="urn:x"/>')).toThrow(/empty prefix/);
    expect(() => parseXml('<R xmlns:p=""/>')).toThrow(/undeclared/);
    expect(() => parseXml('<R xmlns:p="http://www.w3.org/XML/1998/namespace"/>')).toThrow(
      /reserved/,
    );
    expect(() => parseXml('<R xmlns="http://www.w3.org/2000/xmlns/"/>')).toThrow(/reserved/);
    expect(() =>
      parseXml('<R xmlns:xml="http://www.w3.org/XML/1998/namespace" xmlns=""/>'),
    ).not.toThrow();
  });
});
