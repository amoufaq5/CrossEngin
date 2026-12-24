// Finds English a person would read that is written into this app's source instead of a catalog.
//
// The test beside the catalogs (`messages.test.ts`) runs this over every console source file and
// fails on any finding, so a new screen cannot ship a sentence that stays English in Arabic. It is
// a TypeScript syntax walk rather than a regular expression, because the question is about
// *positions* — a word inside JSX text, a `title=` attribute, a string handed to a state setter —
// and a pattern over text cannot tell `className="flex"` from `title="Flex"`.
//
// What counts as human text is decided by `isHumanText`, and where it is looked for by the
// exclusions in `technicalContext`. Both lean towards reporting: a technical string mistaken for
// prose costs one `// i18n-exempt: <reason>` comment, while prose mistaken for a code would ship
// English to an Arabic reader with nothing saying so.
//
// Imported by the test and by nothing the app bundles; it needs `typescript`, a dev dependency.

import ts from "typescript";

export type FindingKind =
  | "jsx_text"
  | "jsx_attribute"
  | "string_literal"
  | "template_literal"
  | "jsx_arrow";

/**
 * A bare `←` or `→` in JSX text points one way in both languages, so in Arabic a forward arrow
 * points back. It is a finding unless its own element mirrors it (`rtl:-scale-x-100`); otherwise
 * `forwardArrow()` / `backArrow()` from `lib/i18n` say which way the reading direction runs.
 */
const BARE_ARROW = /[\u2190\u2192]/;

function mirroredByItsElement(node: ts.Node): boolean {
  const el = node.parent;
  if (el === undefined || !ts.isJsxElement(el)) return false;
  for (const attr of el.openingElement.attributes.properties) {
    if (
      ts.isJsxAttribute(attr) &&
      attr.name.getText() === "className" &&
      attr.initializer !== undefined &&
      ts.isStringLiteral(attr.initializer)
    ) {
      if (/(^|\s)rtl:-?scale-x-100/.test(attr.initializer.text)) return true;
    }
  }
  return false;
}

export interface LiteralFinding {
  readonly kind: FindingKind;
  readonly text: string;
  readonly line: number;
  readonly start: number;
  readonly end: number;
}

/** JSX attributes whose string value is never shown as prose. */
export const TECHNICAL_ATTRIBUTES: ReadonlySet<string> = new Set([
  "className",
  "href",
  "id",
  "key",
  "type",
  "name",
  "htmlFor",
  "role",
  "method",
  "action",
  "autoComplete",
  "inputMode",
  "rel",
  "target",
  "src",
  "accept",
  "pattern",
  "step",
  "min",
  "max",
  "value",
  "defaultValue",
  "dir",
  "lang",
  "enterKeyHint",
  "encType",
  "spellCheck",
  "form",
  "tone",
  "variant",
  "kind",
  "size",
  "mode",
  "field",
  "entity",
  "slug",
  "operationId",
  "format",
  "currency",
  "align",
  "width",
  "height",
  "viewBox",
  "fill",
  "stroke",
  "d",
  "points",
  "strokeWidth",
  "strokeLinecap",
  "strokeLinejoin",
  "xmlns",
  "transform",
  "style",
]);

/** Call targets whose string arguments are protocol, storage or string-operation values. */
const TECHNICAL_CALLEES: ReadonlySet<string> = new Set([
  "fetch",
  "encodeURIComponent",
  "decodeURIComponent",
  "get",
  "set",
  "has",
  "append",
  "delete",
  "getItem",
  "setItem",
  "removeItem",
  "addEventListener",
  "removeEventListener",
  "querySelector",
  "querySelectorAll",
  "getAttribute",
  "setAttribute",
  "startsWith",
  "endsWith",
  "includes",
  "indexOf",
  "lastIndexOf",
  "split",
  "replace",
  "replaceAll",
  "join",
  "match",
  "test",
  "push",
  "replaceState",
  "pushState",
  "redirect",
  "createElement",
  "useState",
  "padStart",
  "padEnd",
  "toLocaleString",
  "toLocaleDateString",
  "toLocaleTimeString",
  "localeCompare",
  "log",
  "warn",
  "error",
  "info",
  "debug",
  "classify",
  "badgeTone",
  "formatCell",
  "featureEnabled",
  "entityByName",
  "entityBySlug",
  "canAccess",
  "slugForEntityName",
  "postJson",
  "putJson",
  "patchJson",
  "getJson",
  "deleteJson",
  "apiFetch",
  "request",
  "sumMoney",
  "isoDate",
  "t",
  "tr",
  "trn",
]);

/** Constructors whose string arguments are not prose. */
const TECHNICAL_CONSTRUCTORS: ReadonlySet<string> = new Set([
  "URL",
  "URLSearchParams",
  "RegExp",
  "Headers",
  "Date",
  "Blob",
  "File",
  "Request",
  "Response",
  "Set",
  "Map",
]);

/** Variable and property names whose string values are codes, classes or addresses. */
const TECHNICAL_NAME =
  /^(className|class|cls|classes|tone|tones|href|path|pathname|url|key|id|code|codes|type|kind|variant|status|method|operationId|slug|field|fields|entity|format|currency|accept|mime|mimeType|contentType|cookie|header|headers|param|query|sort|filter|ring|chip|badge|color|style|icon|role|roles|grant|scope|channel|source|pattern|regex|selector|testId|fill|stroke|d|viewBox|sample)$/i;

/** Words that are Tailwind utilities on their own (`"hidden"`, `"truncate"`), never prose in this app. */
const CSS_WORDS: ReadonlySet<string> = new Set([
  "flex",
  "grid",
  "block",
  "inline",
  "hidden",
  "contents",
  "table",
  "truncate",
  "italic",
  "underline",
  "uppercase",
  "lowercase",
  "capitalize",
  "relative",
  "absolute",
  "fixed",
  "sticky",
  "static",
  "border",
  "rounded",
  "shadow",
  "ring",
  "transition",
  "grow",
  "shrink",
  "invisible",
  "visible",
  "antialiased",
  "outline",
  "container",
  "isolate",
]);

const CSS_TOKEN = /^!?[a-z0-9:[\]/._%#()&>~*+,=-]+$/;

/**
 * Whether a template reads as prose: its literal text passes {@link isHumanText}, or a piece of it
 * is a word set off by a space beside a substitution (`after ${n} days`), which a lowercase single
 * word alone would not show.
 */
export function isHumanTemplate(node: ts.TemplateExpression): boolean {
  const pieces = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)];
  const head = node.head.text.trim();
  if (
    /^(https?:|\/|\.\/|@\/|#|\?|&)/.test(head) ||
    /^(GET|POST|PUT|PATCH|DELETE|HEAD) \//.test(head)
  )
    return false;
  // A class list with a substitution in it.
  const words = pieces
    .join(" ")
    .split(/\s+/)
    .filter((w) => w !== "");
  if (
    words.length > 0 &&
    words.every((w) => CSS_TOKEN.test(w)) &&
    words.some((w) => /[-:[\]/0-9]/.test(w))
  )
    return false;
  if (isHumanText(pieces.join(" "))) return true;
  return pieces.some(
    (p) =>
      /[A-Za-z]{2,}\s|\s[A-Za-z]{2,}/.test(p) &&
      !p.split(/\s+/).every((w) => w === "" || /[-:[\]/0-9]/.test(w)),
  );
}

/** Whether a string, as written, is something a person reads. */
export function isHumanText(raw: string): boolean {
  const s = raw.replace(/\s+/g, " ").trim();
  if (!/[A-Za-z]/.test(s)) return false;
  if (/^(https?:|mailto:|tel:|data:|\/|\.\/|\.\.\/|@\/|#|\?|&)/.test(s)) return false;
  // A request line (`GET /v1/…`) or a sequence-format token (`{YYYY}`).
  if (/^(GET|POST|PUT|PATCH|DELETE|HEAD) \//.test(s)) return false;
  if (/^\{[A-Z0-9:]+\}$/.test(s)) return false;
  // An identifier, a code, a path or a key: lowercase, no spaces.
  if (/^[a-z0-9_.:/#@?=&%+*$|<>!-]+$/.test(s)) return false;
  // A dotted identifier path — a catalog key, an operation id (`platformDetail.tenantArchived`).
  if (/^[a-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/.test(s)) return false;
  // A constant, an HTTP method, a currency or a status code: all capitals.
  if (/^[A-Z0-9_.:/-]+$/.test(s)) return false;
  // camelCase or PascalCase single tokens that carry a lowercase-uppercase seam (an identifier).
  if (/^[a-z]+[A-Z][A-Za-z0-9]*$/.test(s)) return false;
  if (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+$/.test(s)) return false;
  // A MIME type, a header name, a BCP 47 tag.
  if (/^[A-Za-z0-9-]+\/[A-Za-z0-9.+-]+$/.test(s)) return false;
  if (/^[A-Z][a-z]+(?:-[A-Z][a-z]+)+$/.test(s)) return false;
  if (/^[a-z]{2,3}(?:-[A-Z]{2}|-[A-Za-z]{4})?$/.test(s)) return false;
  // A Tailwind class list: every token is a utility, and at least one carries a utility's shape.
  const tokens = s.split(" ");
  if (tokens.every((tok) => CSS_TOKEN.test(tok))) {
    if (tokens.some((tok) => /[-:[\]/0-9]/.test(tok)) || tokens.every((tok) => CSS_WORDS.has(tok)))
      return false;
  }
  return true;
}

/** The exempting comment: `// i18n-exempt: <reason>` (or the same inside a JSX block comment). A reason is required. */
export const EXEMPT_MARKER = /(\/\/|\/\*)\s*i18n-exempt:\s*\S/;

/**
 * React's JSX text rule: lines are trimmed, blank lines dropped, the rest joined by one space;
 * whitespace touching the first or last line survives only where no newline is involved.
 */
export function cleanJsxText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  let lastNonEmpty = 0;
  for (let i = 0; i < lines.length; i++) if (/[^ \t]/.test(lines[i]!)) lastNonEmpty = i;
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\t/g, " ");
    const isFirst = i === 0;
    const isLast = i === lines.length - 1;
    let trimmed = line;
    if (!isFirst) trimmed = trimmed.replace(/^ +/, "");
    if (!isLast) trimmed = trimmed.replace(/ +$/, "");
    if (trimmed) {
      if (i !== lastNonEmpty) trimmed += " ";
      out += trimmed;
    }
  }
  return decodeEntities(out);
}

const ENTITIES: Readonly<Record<string, string>> = {
  apos: "'",
  quot: '"',
  amp: "&",
  lt: "<",
  gt: ">",
  nbsp: "\u00a0",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  middot: "·",
  rarr: "→",
  larr: "←",
  times: "×",
  copy: "©",
};

export function decodeEntities(s: string): string {
  return s
    .replace(/&([a-z]+);/g, (m, name: string) => ENTITIES[name] ?? m)
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, code: string) => String.fromCodePoint(parseInt(code, 16)));
}

function calleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function nameOf(node: ts.Node | undefined): string | null {
  if (node === undefined) return null;
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isPrivateIdentifier(node))
    return node.text;
  return null;
}

/** Why a string at this position is not prose, or null when it may be. */
export function technicalContext(node: ts.Node): string | null {
  let child: ts.Node = node;
  let parent: ts.Node | undefined = node.parent;
  while (parent !== undefined) {
    if (
      ts.isImportDeclaration(parent) ||
      ts.isExportDeclaration(parent) ||
      ts.isExternalModuleReference(parent)
    ) {
      return "module";
    }
    if (ts.isLiteralTypeNode(parent) || ts.isTypeNode(parent)) return "type";
    if (ts.isExpressionStatement(parent) && ts.isStringLiteral(child)) return "directive";
    if (ts.isPropertyAssignment(parent)) {
      if (parent.name === child) return "property_name";
      const name = nameOf(parent.name);
      if (name !== null && TECHNICAL_NAME.test(name)) return `property:${name}`;
      return null;
    }
    if (ts.isVariableDeclaration(parent)) {
      const name = nameOf(parent.name);
      if (name !== null && TECHNICAL_NAME.test(name)) return `variable:${name}`;
      return null;
    }
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === child)
      return "element_access";
    if (ts.isBinaryExpression(parent)) {
      const op = parent.operatorToken.kind;
      if (
        op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        op === ts.SyntaxKind.EqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsToken ||
        op === ts.SyntaxKind.InKeyword
      ) {
        return "comparison";
      }
    }
    if (ts.isCaseClause(parent) && parent.expression === child) return "case";
    if (ts.isCallExpression(parent) && parent.expression !== child) {
      const name = calleeName(parent.expression);
      if (name !== null && TECHNICAL_CALLEES.has(name)) return `call:${name}`;
      return null;
    }
    if (ts.isNewExpression(parent)) {
      const name = calleeName(parent.expression);
      if (name !== null && TECHNICAL_CONSTRUCTORS.has(name)) return `new:${name}`;
      return null;
    }
    if (ts.isJsxAttribute(parent)) {
      const name = ts.isIdentifier(parent.name) ? parent.name.text : parent.name.getText();
      if (
        TECHNICAL_ATTRIBUTES.has(name) ||
        /^(data-|aria-(?!label|description|placeholder|roledescription|valuetext))/.test(name)
      ) {
        return `attribute:${name}`;
      }
      return null;
    }
    // A string inside an array or a conditional keeps looking upward for its use.
    if (
      ts.isArrayLiteralExpression(parent) ||
      ts.isConditionalExpression(parent) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isJsxExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      ts.isTemplateSpan(parent) ||
      ts.isTemplateExpression(parent) ||
      (ts.isBinaryExpression(parent) &&
        (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          parent.operatorToken.kind === ts.SyntaxKind.PlusToken))
    ) {
      child = parent;
      parent = parent.parent;
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Whether a string is rendered as a child of a JSX element — `{done ? "field" : "fields"}` —
 * where even a single lowercase word is something a person reads. Walks up through conditionals,
 * `&&`/`||`/`??` and parentheses only.
 */
export function inJsxChildPosition(node: ts.Node): boolean {
  let child: ts.Node = node;
  for (let p: ts.Node | undefined = node.parent; p !== undefined; child = p, p = p.parent) {
    if (ts.isJsxExpression(p))
      return p.parent !== undefined && (ts.isJsxElement(p.parent) || ts.isJsxFragment(p.parent));
    if (ts.isConditionalExpression(p)) {
      if (p.condition === child) return false;
      continue;
    }
    if (ts.isParenthesizedExpression(p)) continue;
    if (
      ts.isBinaryExpression(p) &&
      p.right === child &&
      (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        p.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      continue;
    }
    return false;
  }
  return false;
}

/**
 * Whether a string is a value substituted into a catalog message — `tr(key, { unit: "days" })` —
 * which is shown as surely as the message around it.
 */
export function inTranslatorParams(node: ts.Node): boolean {
  let child: ts.Node = node;
  for (let p: ts.Node | undefined = node.parent; p !== undefined; child = p, p = p.parent) {
    if (ts.isConditionalExpression(p)) {
      if (p.condition === child) return false;
      continue;
    }
    if (ts.isParenthesizedExpression(p) || ts.isBinaryExpression(p)) continue;
    if (ts.isPropertyAssignment(p) && p.initializer === child) {
      const obj = p.parent;
      const call = obj.parent;
      return (
        call !== undefined &&
        ts.isCallExpression(call) &&
        ts.isIdentifier(call.expression) &&
        (call.expression.text === "tr" || call.expression.text === "trn") &&
        call.arguments[1] === obj
      );
    }
    return false;
  }
  return false;
}

/** The literal text of a template with every substitution blanked, for the prose test. */
export function templateText(node: ts.TemplateExpression): string {
  return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" ");
}

/**
 * Whether an `// i18n-exempt: <reason>` comment covers `node`: on its own line or the one above, or
 * on (or above) the first line of the statement that holds it — so one comment above a declaration
 * exempts the whole list it declares.
 */
export function isExemptNode(source: ts.SourceFile, node: ts.Node): boolean {
  const lines = source.text.split("\n");
  const covers = (pos: number): boolean => {
    const { line } = source.getLineAndCharacterOfPosition(pos);
    return EXEMPT_MARKER.test(lines[line] ?? "") || EXEMPT_MARKER.test(lines[line - 1] ?? "");
  };
  if (covers(node.getStart(source))) return true;
  for (
    let p: ts.Node | undefined = node.parent;
    p !== undefined && !ts.isSourceFile(p);
    p = p.parent
  ) {
    if (ts.isStatement(p) || ts.isPropertyAssignment(p)) {
      if (covers(p.getStart(source))) return true;
      if (ts.isStatement(p)) break;
    }
  }
  return false;
}

/**
 * Properties whose value is read by a person whatever it looks like. `isHumanText` declines a
 * single capitalised hyphenated word as a header name, which is right for `Content-Type` and wrong
 * for `{ label: "Asia-Pacific" }` — the one literal of that shape that reached a page.
 */
const PROSE_PROPERTIES: ReadonlySet<string> = new Set([
  "label",
  "title",
  "description",
  "placeholder",
  "hint",
  "message",
  "heading",
]);

function namedAsProse(node: ts.Node): boolean {
  // Through `x ? "a" : "b"`, `x ?? "a"` and parentheses, to the property the value lands in.
  let child: ts.Node = node;
  let p = node.parent;
  while (
    p !== undefined &&
    (ts.isParenthesizedExpression(p) ||
      (ts.isConditionalExpression(p) && p.condition !== child) ||
      (ts.isBinaryExpression(p) &&
        (p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          p.operatorToken.kind === ts.SyntaxKind.BarBarToken)))
  ) {
    child = p;
    p = p.parent;
  }
  if (p === undefined || !ts.isPropertyAssignment(p) || p.initializer !== child) return false;
  const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null;
  return name !== null && PROSE_PROPERTIES.has(name);
}

/** Every literal in `text` a person would read that is not drawn from a catalog. */
export function scanSource(fileName: string, text: string): LiteralFinding[] {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const out: LiteralFinding[] = [];
  const push = (k: FindingKind, value: string, node: ts.Node): void => {
    const start = node.getStart(source);
    if (isExemptNode(source, node)) return;
    out.push({
      kind: k,
      text: value,
      line: source.getLineAndCharacterOfPosition(start).line + 1,
      start,
      end: node.getEnd(),
    });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const cleaned = cleanJsxText(node.text);
      if (cleaned.trim() !== "" && /[A-Za-z]/.test(cleaned)) push("jsx_text", cleaned.trim(), node);
      else if (BARE_ARROW.test(cleaned) && !mirroredByItsElement(node))
        push("jsx_arrow", cleaned.trim(), node);
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const placed = inJsxChildPosition(node) || inTranslatorParams(node) || namedAsProse(node);
      const shown = isHumanText(node.text) || (placed && /[A-Za-z]/.test(node.text));
      if (shown && technicalContext(node) === null) {
        push(ts.isJsxAttribute(node.parent) ? "jsx_attribute" : "string_literal", node.text, node);
      }
      return;
    }
    if (ts.isTemplateExpression(node)) {
      const placed = inJsxChildPosition(node) || inTranslatorParams(node);
      const shown = isHumanTemplate(node) || (placed && /[A-Za-z]/.test(templateText(node)));
      if (shown && technicalContext(node) === null) {
        push("template_literal", node.getText(source), node);
      }
      // Substitutions may hold their own prose.
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}
