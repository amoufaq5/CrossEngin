import {
  XmlParseError,
  descendants,
  namespaceScopes,
  parseXml,
  type XmlElement,
} from "@crossengin/xml";

/**
 * A parsed SAML document with the two facts every check needs and a plain tree does not carry: the
 * namespace each element is in, and each element's parent (ADR-0576).
 *
 * SAML and XML Signature are namespace-qualified vocabularies, and a prefix is the sender's choice:
 * `saml:Assertion`, `saml2:Assertion` and an unprefixed `Assertion` under a default namespace are one
 * element. So nothing here matches on a qualified name as written — every lookup is by
 * `(namespace URI, local name)` — and an element whose prefix resolves to nothing is a refusal, not a
 * guess.
 */

export const SAML_NS = {
  protocol: "urn:oasis:names:tc:SAML:2.0:protocol",
  assertion: "urn:oasis:names:tc:SAML:2.0:assertion",
  metadata: "urn:oasis:names:tc:SAML:2.0:metadata",
  dsig: "http://www.w3.org/2000/09/xmldsig#",
  excC14n: "http://www.w3.org/2001/10/xml-exc-c14n#",
} as const;

/** The deepest nesting a SAML message or metadata document is read to. Real ones are under 15. */
export const SAML_MAX_XML_DEPTH = 48;

export interface SamlDocument {
  readonly root: XmlElement;
  /** Every element in document order. */
  readonly elements: readonly XmlElement[];
  namespaceOf(node: XmlElement): string;
  localOf(node: XmlElement): string;
  parentOf(node: XmlElement): XmlElement | null;
  /** The in-scope declarations of a node's parent — the `inherited` scope a subtree is canonicalised with. */
  inheritedScopeOf(node: XmlElement): ReadonlyMap<string, string>;
}

/** A document a SAML reader must not read: malformed, or using a prefix it never declared. */
export class SamlXmlRefused extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = "SamlXmlRefused";
  }
}

function prefixOf(qname: string): string {
  const i = qname.indexOf(":");
  return i < 0 ? "" : qname.slice(0, i);
}

function localPart(qname: string): string {
  const i = qname.indexOf(":");
  return i < 0 ? qname : qname.slice(i + 1);
}

/**
 * Parses with the strict reader (no DTD, no entity beyond the five predefined, no comment, no
 * processing instruction, no duplicate attribute, bounded depth) and resolves every element's
 * namespace up front, so a document using an undeclared prefix is refused before anything reads it.
 */
export function parseSamlDocument(xml: string): SamlDocument {
  let root: XmlElement;
  try {
    root = parseXml(xml, { maxDepth: SAML_MAX_XML_DEPTH });
  } catch (err) {
    if (err instanceof XmlParseError || err instanceof RangeError) {
      throw new SamlXmlRefused(`the XML could not be read: ${err.message}`);
    }
    throw err;
  }
  const scopes = namespaceScopes(root);
  const parents = new Map<XmlElement, XmlElement | null>([[root, null]]);
  const walk = (n: XmlElement): void => {
    for (const c of n.children) {
      if (c.kind !== "element") continue;
      parents.set(c, n);
      walk(c);
    }
  };
  walk(root);
  const namespaces = new Map<XmlElement, string>();
  for (const node of descendants(root)) {
    const scope = scopes.get(node);
    const p = prefixOf(node.name);
    const uri = scope?.get(p);
    if (uri === undefined) {
      if (p !== "") throw new SamlXmlRefused(`element ${node.name} uses an undeclared prefix`);
      namespaces.set(node, "");
    } else {
      namespaces.set(node, uri);
    }
    for (const a of node.attributes) {
      const ap = prefixOf(a.name);
      if (ap === "" || ap === "xmlns" || a.name === "xmlns") continue;
      if (scope?.get(ap) === undefined)
        throw new SamlXmlRefused(`attribute ${a.name} uses an undeclared prefix`);
    }
  }
  return {
    root,
    elements: descendants(root),
    namespaceOf: (node) => namespaces.get(node) ?? "",
    localOf: (node) => localPart(node.name),
    parentOf: (node) => parents.get(node) ?? null,
    inheritedScopeOf: (node) => {
      const parent = parents.get(node) ?? null;
      return parent === null ? new Map() : (scopes.get(parent) ?? new Map());
    },
  };
}

/** Whether `node` is `{ns}local`. */
export function isElement(doc: SamlDocument, node: XmlElement, ns: string, local: string): boolean {
  return doc.localOf(node) === local && doc.namespaceOf(node) === ns;
}

/** The element children of `node` that are `{ns}local`, in document order. */
export function childrenNamed(
  doc: SamlDocument,
  node: XmlElement,
  ns: string,
  local: string,
): XmlElement[] {
  const out: XmlElement[] = [];
  for (const c of node.children)
    if (c.kind === "element" && isElement(doc, c, ns, local)) out.push(c);
  return out;
}

/** The one child `{ns}local`, `null` when absent; two is a refusal, because "the first" is a guess. */
export function onlyChild(
  doc: SamlDocument,
  node: XmlElement,
  ns: string,
  local: string,
): XmlElement | null {
  const found = childrenNamed(doc, node, ns, local);
  if (found.length > 1)
    throw new SamlXmlRefused(
      `${local} appears ${found.length.toString()} times where one is allowed`,
    );
  return found[0] ?? null;
}

/** An unqualified attribute's value. SAML's own attributes are all unqualified. */
export function attribute(node: XmlElement, name: string): string | null {
  for (const a of node.attributes) if (a.name === name) return a.value;
  return null;
}

/** The text directly inside `node` (no element children allowed), or `null` when it has some. */
export function simpleText(node: XmlElement): string | null {
  let text = "";
  for (const c of node.children) {
    if (c.kind === "element") return null;
    text += c.value;
  }
  return text;
}
