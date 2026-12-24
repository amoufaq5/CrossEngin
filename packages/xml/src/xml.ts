/**
 * The XML this package writes and reads, and the canonical form its hashes are taken over.
 *
 * Two e-invoicing regimes hash or sign XML: ZATCA's invoice hash is SHA-256 over the C14N 1.1 form
 * of the document with three elements removed, and its signed-properties digest is taken over one
 * subtree. Both are only reproducible by the platform that verifies them if the bytes hashed here
 * are the bytes its canonicaliser produces from the document actually sent. So the tree is the one
 * representation: the document is built as a tree, serialised **from** the tree, hashed **from**
 * the tree, and a response is parsed back **into** a tree — never assembled as a string and then
 * patched, which is how a whitespace difference between "what was hashed" and "what was sent"
 * comes about (and how third-party ZATCA clients came to carry indentation workarounds).
 *
 * What the canonical serialiser covers is exactly what this package can produce and parse: elements,
 * attributes, namespace declarations and text. No comments, processing instructions, DTDs or CDATA
 * — the parser refuses those rather than dropping them, because a node silently dropped is a node
 * the verifier would hash and this would not.
 */

export interface XmlElement {
  readonly kind: "element";
  /** The qualified name as written: `cbc:ID`, or `Invoice` for the default namespace. */
  readonly name: string;
  /** Attributes in document order, namespace declarations (`xmlns`, `xmlns:p`) included. */
  readonly attributes: readonly XmlAttribute[];
  readonly children: readonly XmlNode[];
}

export interface XmlAttribute {
  readonly name: string;
  readonly value: string;
}

export interface XmlText {
  readonly kind: "text";
  readonly value: string;
}

export type XmlNode = XmlElement | XmlText;

/** An element; `children` may mix elements, text nodes and plain strings (text). */
export function el(
  name: string,
  attributes: Readonly<Record<string, string | undefined>> | null,
  ...children: readonly (
    | XmlNode
    | string
    | null
    | undefined
    | false
    | readonly (XmlNode | string | null | undefined | false)[]
  )[]
): XmlElement {
  const attrs: XmlAttribute[] = [];
  for (const [k, v] of Object.entries(attributes ?? {})) {
    if (v !== undefined) attrs.push({ name: k, value: v });
  }
  const kids: XmlNode[] = [];
  const push = (c: XmlNode | string | null | undefined | false): void => {
    if (c === null || c === undefined || c === false) return;
    kids.push(typeof c === "string" ? { kind: "text", value: c } : c);
  };
  for (const c of children) {
    if (Array.isArray(c))
      for (const x of c as readonly (XmlNode | string | null | undefined | false)[]) push(x);
    else push(c as XmlNode | string | null | undefined | false);
  }
  return { kind: "element", name, attributes: attrs, children: kids };
}

/** A leaf element holding text, or nothing when the value is absent (so optional fields stay out). */
export function leaf(
  name: string,
  value: string | null | undefined,
  attributes?: Readonly<Record<string, string | undefined>>,
): XmlElement | null {
  if (value === null || value === undefined) return null;
  return el(name, attributes ?? null, value);
}

// ---- canonical serialisation -------------------------------------------------------------------

function prefixOf(qname: string): string {
  const i = qname.indexOf(":");
  return i < 0 ? "" : qname.slice(0, i);
}

function localOf(qname: string): string {
  const i = qname.indexOf(":");
  return i < 0 ? qname : qname.slice(i + 1);
}

function isNsDecl(a: XmlAttribute): boolean {
  return a.name === "xmlns" || a.name.startsWith("xmlns:");
}

function declPrefix(a: XmlAttribute): string {
  return a.name === "xmlns" ? "" : a.name.slice("xmlns:".length);
}

/** Text escaping per Canonical XML: `&`, `<`, `>` and CR. */
export function escapeText(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#xD;");
}

/** Attribute-value escaping per Canonical XML: `&`, `<`, `"`, TAB, LF and CR. */
export function escapeAttribute(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/"/g, "&quot;")
    .replace(/\t/g, "&#x9;")
    .replace(/\n/g, "&#xA;")
    .replace(/\r/g, "&#xD;");
}

type Scope = ReadonlyMap<string, string>;

/**
 * The namespace URI each prefix resolves to at `node`, given the scope of its parent. A prefix used
 * by an element or attribute and declared nowhere is a document this package must not emit, so it
 * throws rather than producing XML no verifier could resolve.
 */
function scopeAt(node: XmlElement, parent: Scope): Map<string, string> {
  const scope = new Map(parent);
  for (const a of node.attributes) if (isNsDecl(a)) scope.set(declPrefix(a), a.value);
  return scope;
}

function attrSortKey(a: XmlAttribute, scope: Scope): [string, string] {
  const p = prefixOf(a.name);
  if (p === "") return ["", a.name];
  const uri = scope.get(p);
  if (uri === undefined) throw new Error(`attribute ${a.name} uses an undeclared prefix`);
  return [uri, localOf(a.name)];
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type CanonicalMode = "inclusive" | "exclusive";

/** The namespace the `xml` prefix is bound to by definition, and is never declared (Namespaces in XML §3). */
export const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";

export interface CanonicalizeOptions {
  /**
   * Exclusive C14N's `InclusiveNamespaces PrefixList`: prefixes rendered by the inclusive rule — at
   * the first output element where they are in scope and differ from what an output ancestor
   * rendered — whether or not the element visibly uses them. `#default` names the default namespace.
   * Ignored in inclusive mode, where every declaration is already rendered that way.
   */
  readonly inclusivePrefixes?: readonly string[];
}

/**
 * Canonical form of an element subtree.
 *
 * `inclusive` (C14N 1.0/1.1 over a whole document, which is what ZATCA's invoice hash takes): every
 * namespace declaration present in the tree is rendered at the element that carries it, unless an
 * output ancestor already rendered the same prefix with the same URI. `exclusive` (Exclusive C14N,
 * which is what a subtree digest such as ZATCA's signed properties takes): a declaration is rendered
 * at the element that first *visibly uses* its prefix — in its own name or an attribute's — and
 * nowhere else. For a whole document built here the two differ only where a declaration is placed
 * above the element that uses it.
 *
 * Attribute order: namespace declarations first, by prefix (default first); then attributes by
 * namespace URI and local name. Empty elements are written as a start and an end tag.
 */
export function canonicalize(
  root: XmlElement,
  mode: CanonicalMode = "inclusive",
  inherited?: Scope,
  options: CanonicalizeOptions = {},
): string {
  const out: string[] = [];
  const inclusivePrefixes = (options.inclusivePrefixes ?? []).map((p) =>
    p === "#default" ? "" : p,
  );
  const walk = (node: XmlElement, docScope: Scope, rendered: Scope): void => {
    const scope = scopeAt(node, docScope);
    const toRender = new Map<string, string>();
    // Whether rendering `uri` for `p` here would say something no output ancestor already said. The
    // default namespace's absence and its empty declaration are one fact, so `xmlns=""` is rendered
    // only to undo a non-empty default an output ancestor rendered — never at an apex on its own.
    const differs = (p: string, uri: string): boolean =>
      p === "" ? (rendered.get("") ?? "") !== uri : rendered.get(p) !== uri;
    if (mode === "inclusive") {
      // A subtree's apex renders the declarations it inherits (C14N's document-subset rule), so the
      // canonical form of a subtree does not depend on where in its document it sits.
      if (node === root && inherited !== undefined) {
        for (const [p, uri] of inherited) if (p !== "xml" && differs(p, uri)) toRender.set(p, uri);
      }
      for (const a of node.attributes) {
        if (!isNsDecl(a)) continue;
        const p = declPrefix(a);
        if (p !== "xml" && differs(p, a.value)) toRender.set(p, a.value);
      }
    } else {
      const used = new Set<string>([prefixOf(node.name)]);
      for (const a of node.attributes)
        if (!isNsDecl(a) && prefixOf(a.name) !== "") used.add(prefixOf(a.name));
      for (const p of used) {
        if (p === "xml") continue;
        const uri = scope.get(p);
        if (uri === undefined) {
          if (p === "") continue; // no default namespace in scope: nothing to declare
          throw new Error(`element ${node.name} uses undeclared prefix ${p}`);
        }
        if (differs(p, uri)) toRender.set(p, uri);
      }
      for (const p of inclusivePrefixes) {
        if (p === "xml") continue;
        const uri = scope.get(p);
        if (uri !== undefined && differs(p, uri)) toRender.set(p, uri);
      }
    }
    if (!scope.has(prefixOf(node.name)) && prefixOf(node.name) !== "") {
      throw new Error(`element ${node.name} uses an undeclared prefix`);
    }
    const nextRendered = new Map(rendered);
    for (const [p, uri] of toRender) nextRendered.set(p, uri);
    out.push("<", node.name);
    for (const p of [...toRender.keys()].sort(compareCodeUnits)) {
      out.push(
        " ",
        p === "" ? "xmlns" : `xmlns:${p}`,
        '="',
        escapeAttribute(toRender.get(p) ?? ""),
        '"',
      );
    }
    const attrs = node.attributes.filter((a) => !isNsDecl(a));
    const keyed = attrs.map((a) => ({ a, k: attrSortKey(a, scope) }));
    keyed.sort((x, y) => compareCodeUnits(x.k[0], y.k[0]) || compareCodeUnits(x.k[1], y.k[1]));
    for (const { a } of keyed) out.push(" ", a.name, '="', escapeAttribute(a.value), '"');
    out.push(">");
    for (const c of node.children) {
      if (c.kind === "text") out.push(escapeText(c.value));
      else walk(c, scope, nextRendered);
    }
    out.push("</", node.name, ">");
  };
  // The `xml` prefix is in scope everywhere and declared nowhere, so `xml:lang` resolves for sorting
  // and is never rendered as a declaration.
  const base = new Map(inherited ?? []);
  base.set("xml", XML_NAMESPACE);
  walk(root, base, new Map());
  return out.join("");
}

/**
 * The document as it is sent: an XML declaration and the canonical body. Emitting the canonical form
 * as the transmitted form is deliberate — it makes "the document hashed" and "the document sent"
 * differ only by the elements the hash's transforms remove, with no whitespace anywhere for a
 * re-serialisation to disturb.
 */
export function serializeDocument(root: XmlElement): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${canonicalize(root, "inclusive")}`;
}

// ---- tree utilities -----------------------------------------------------------------------------

export function childElements(node: XmlElement, name?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const c of node.children)
    if (c.kind === "element" && (name === undefined || c.name === name)) out.push(c);
  return out;
}

export function firstChild(node: XmlElement, name: string): XmlElement | null {
  return childElements(node, name)[0] ?? null;
}

/** The element at a `/`-separated path of qualified names below `node`, first match at each step. */
export function at(node: XmlElement | null, path: string): XmlElement | null {
  let cur: XmlElement | null = node;
  for (const step of path.split("/")) {
    if (cur === null) return null;
    cur = firstChild(cur, step);
  }
  return cur;
}

/** Every element at a path, fanning out at each step. */
export function all(node: XmlElement, path: string): XmlElement[] {
  let level: XmlElement[] = [node];
  for (const step of path.split("/")) {
    const next: XmlElement[] = [];
    for (const n of level) next.push(...childElements(n, step));
    level = next;
  }
  return level;
}

/** The concatenated text content of an element (direct and descendant text). */
export function textOf(node: XmlElement | null): string | null {
  if (node === null) return null;
  const parts: string[] = [];
  const walk = (n: XmlElement): void => {
    for (const c of n.children) {
      if (c.kind === "text") parts.push(c.value);
      else walk(c);
    }
  };
  walk(node);
  return parts.join("");
}

export function attr(node: XmlElement | null, name: string): string | null {
  if (node === null) return null;
  for (const a of node.attributes) if (a.name === name) return a.value;
  return null;
}

/** A copy of the tree without every element `drop` answers true for (descendants of the root). */
export function without(
  root: XmlElement,
  drop: (node: XmlElement, parent: XmlElement) => boolean,
): XmlElement {
  const walk = (node: XmlElement): XmlElement => ({
    ...node,
    children: node.children
      .filter((c) => c.kind === "text" || !drop(c, node))
      .map((c) => (c.kind === "text" ? c : walk(c))),
  });
  return walk(root);
}

/** A copy of the tree with the first element matching `match` replaced by `replacement`. */
export function replaceFirst(
  root: XmlElement,
  match: (node: XmlElement) => boolean,
  replacement: XmlElement,
): XmlElement {
  let done = false;
  const walk = (node: XmlElement): XmlElement => ({
    ...node,
    children: node.children.map((c) => {
      if (done || c.kind === "text") return c;
      if (match(c)) {
        done = true;
        return replacement;
      }
      return walk(c);
    }),
  });
  return walk(root);
}

/** Every element in document order, the root first. */
export function descendants(root: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (n: XmlElement): void => {
    out.push(n);
    for (const c of n.children) if (c.kind === "element") walk(c);
  };
  walk(root);
  return out;
}

/** The namespace declarations in scope at each element, keyed by the element object. */
export function namespaceScopes(root: XmlElement): Map<XmlElement, Map<string, string>> {
  const out = new Map<XmlElement, Map<string, string>>();
  const walk = (n: XmlElement, parent: Scope): void => {
    const scope = scopeAt(n, parent);
    out.set(n, scope);
    for (const c of n.children) if (c.kind === "element") walk(c, scope);
  };
  walk(root, new Map([["xml", XML_NAMESPACE]]));
  return out;
}

// ---- parsing ------------------------------------------------------------------------------------

/** A document this parser does not read faithfully, refused rather than read lossily. */
export class XmlParseError extends Error {
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(`${message} (at offset ${offset.toString()})`);
    this.name = "XmlParseError";
  }
}

const NAME_RE = /^[A-Za-z_][\w.\-:]*/;

/**
 * XML 1.0's `Char` production (§2.2): TAB, LF, CR, and everything from U+0020 except the surrogates,
 * U+FFFE and U+FFFF. A character reference to anything else is not well-formed, and refusing it is
 * not pedantry: a lone surrogate is encoded as U+FFFD when the canonical form is hashed as UTF-8, so
 * two different documents would have one digest — a signature over one would verify the other
 * (ADR-0589).
 */
function isXmlChar(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/** A raw character outside `Char`: C0 controls other than TAB/LF/CR, U+FFFE/U+FFFF, a lone surrogate. */
const NON_XML_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDFFF]/u;

/** Namespaces in XML §3: the two reserved namespace names, which no other prefix may be bound to. */
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";

function decodeEntities(s: string, offset: number): string {
  if (/&(?!(#x[0-9A-Fa-f]+|#\d+|amp|lt|gt|quot|apos);)/.test(s)) {
    throw new XmlParseError("bare ampersand or unknown entity", offset);
  }
  return s.replace(/&(#x[0-9A-Fa-f]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e === "amp") return "&";
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    const cp = e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    if (!Number.isFinite(cp) || !isXmlChar(cp))
      throw new XmlParseError("character reference to a character XML does not allow", offset);
    return String.fromCodePoint(cp);
  });
}

/**
 * A namespace declaration Namespaces in XML forbids (§3): `xml` bound to anything but its own name,
 * `xmlns` declared at all, either reserved name bound to another prefix, an empty prefix after
 * `xmlns:`, and a prefix undeclared to the empty string. Refused rather than read, because the
 * canonical forms never render an `xml` declaration — so a rebinding could be added to a signed
 * document without changing its digest while changing what its `xml:` names resolve to (ADR-0589).
 */
function namespaceDeclarationRefusal(name: string, value: string): string | null {
  if (name === "xmlns") {
    return value === XML_NAMESPACE || value === XMLNS_NAMESPACE
      ? "the default namespace may not be a reserved name"
      : null;
  }
  if (!name.startsWith("xmlns:")) return null;
  const prefix = name.slice("xmlns:".length);
  if (prefix === "") return "a namespace declaration with an empty prefix";
  if (prefix === "xmlns") return "the xmlns prefix may not be declared";
  if (prefix === "xml")
    return value === XML_NAMESPACE ? null : "the xml prefix may not be bound to another namespace";
  if (value === "") return `prefix ${prefix} may not be undeclared`;
  if (value === XML_NAMESPACE || value === XMLNS_NAMESPACE)
    return `prefix ${prefix} may not be bound to a reserved namespace`;
  return null;
}

/**
 * Parses the XML this package exchanges: one root element, attributes, text, entity and character
 * references. Line endings are normalised to LF and attribute whitespace (TAB/LF/CR) to spaces, as
 * an XML processor must, so a parsed document canonicalises the way the verifier's does. Comments,
 * processing instructions (other than the declaration), DTDs and CDATA are refused, and so are a
 * character outside XML's `Char` production (raw or by reference) and a namespace declaration
 * Namespaces in XML forbids.
 */
export interface ParseXmlOptions {
  /**
   * The deepest element nesting accepted, the root being depth 1. Absent is unbounded; a reader of
   * untrusted input passes one so a deeply nested document is a refusal rather than a stack overflow.
   */
  readonly maxDepth?: number;
}

export function parseXml(input: string, options: ParseXmlOptions = {}): XmlElement {
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  let depth = 0;
  const src = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const badChar = NON_XML_CHAR_RE.exec(src);
  if (badChar !== null) throw new XmlParseError("a character XML does not allow", badChar.index);
  let i = 0;
  const skipWs = (): void => {
    while (i < src.length && /\s/.test(src[i] ?? "")) i++;
  };
  skipWs();
  if (src.startsWith("<?xml", i)) {
    const end = src.indexOf("?>", i);
    if (end < 0) throw new XmlParseError("unterminated declaration", i);
    i = end + 2;
  }
  skipWs();
  const parseElement = (): XmlElement => {
    if (src[i] !== "<") throw new XmlParseError("expected an element", i);
    if (src.startsWith("<!--", i) || src.startsWith("<!", i) || src.startsWith("<?", i)) {
      throw new XmlParseError("comments, DTDs, CDATA and processing instructions are not read", i);
    }
    i++;
    depth++;
    if (depth > maxDepth)
      throw new XmlParseError(`elements nested deeper than ${maxDepth.toString()}`, i);
    const m = NAME_RE.exec(src.slice(i));
    if (m === null) throw new XmlParseError("bad element name", i);
    const name = m[0];
    i += name.length;
    const attributes: XmlAttribute[] = [];
    for (;;) {
      skipWs();
      if (src.startsWith("/>", i)) {
        i += 2;
        depth--;
        return { kind: "element", name, attributes, children: [] };
      }
      if (src[i] === ">") {
        i++;
        break;
      }
      const am = NAME_RE.exec(src.slice(i));
      if (am === null) throw new XmlParseError("bad attribute name", i);
      i += am[0].length;
      skipWs();
      if (src[i] !== "=") throw new XmlParseError("expected =", i);
      i++;
      skipWs();
      const q = src[i];
      if (q !== '"' && q !== "'") throw new XmlParseError("expected a quoted value", i);
      const end = src.indexOf(q, i + 1);
      if (end < 0) throw new XmlParseError("unterminated attribute", i);
      const raw = src.slice(i + 1, end).replace(/[\t\n]/g, " ");
      // Not well-formed XML, and refused rather than read as "the first one wins": a reader that
      // took the first and a canonicaliser that rendered both would disagree about one element.
      if (raw.includes("<")) throw new XmlParseError(`'<' in the value of ${am[0]}`, i);
      if (attributes.some((a) => a.name === am[0])) {
        throw new XmlParseError(`duplicate attribute ${am[0]} on ${name}`, i);
      }
      const value = decodeEntities(raw, i);
      const nsRefusal = namespaceDeclarationRefusal(am[0], value);
      if (nsRefusal !== null) throw new XmlParseError(nsRefusal, i);
      attributes.push({ name: am[0], value });
      i = end + 1;
    }
    const children: XmlNode[] = [];
    for (;;) {
      if (i >= src.length) throw new XmlParseError(`unterminated element ${name}`, i);
      if (src.startsWith("</", i)) {
        const end = src.indexOf(">", i);
        // With no `>`, `slice(i + 2, -1)` would read to the input's end and `end + 1` would restart
        // the scan at 0 (ADR-0577).
        if (end < 0) throw new XmlParseError(`unterminated end tag for ${name}`, i);
        const closing = src.slice(i + 2, end).trim();
        if (closing !== name)
          throw new XmlParseError(`mismatched end tag ${closing} for ${name}`, i);
        i = end + 1;
        depth--;
        return { kind: "element", name, attributes, children };
      }
      if (src[i] === "<") {
        children.push(parseElement());
        continue;
      }
      const next = src.indexOf("<", i);
      const end = next < 0 ? src.length : next;
      children.push({ kind: "text", value: decodeEntities(src.slice(i, end), i) });
      i = end;
    }
  };
  const root = parseElement();
  skipWs();
  if (i < src.length) throw new XmlParseError("content after the root element", i);
  return root;
}
