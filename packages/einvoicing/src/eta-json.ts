/**
 * The JSON an Egyptian Tax Authority (ETA) e-document is written in, and ETA's canonical serialisation
 * of it (ADR-0545).
 *
 * ETA signs a document by hashing a **canonical string**, not the JSON text: every property name
 * upper-cased and quoted, every simple value quoted, an object's members in document order, and an
 * array written as its property name followed, for each element, by the name again and the element
 * (the SDK's "Document Serialization Approach"). Two facts about it decide this module's shape:
 *
 * - **A number keeps the text it was written with.** ETA's own sample serialises `120.00` as
 *   `"120.00"` and `14.0` as `"14.0"`, so a document whose numbers went through a JavaScript `number`
 *   would hash differently from the JSON that carries them. Numbers are therefore held as their literal
 *   text ({@link EtaNumber}) from the builder to the wire, and the parser below keeps it too.
 * - **Member order is the document's order**, so an object is an ordered list of entries rather than a
 *   JavaScript object (whose key order is not a property anyone should rest a signature on).
 *
 * A string value is written as a JSON string literal (quoted and escaped), which is what ETA's .NET
 * reference does (`JsonConvert.ToString`) and what the SDK means by "JSON already escapes quotes in
 * string values"; for the values an invoice carries the two readings agree.
 */

export interface EtaNumber {
  readonly kind: "number";
  /** The literal, exactly as it is written in the JSON text. */
  readonly text: string;
}

export interface EtaObject {
  readonly kind: "object";
  readonly entries: readonly (readonly [string, EtaJson])[];
}

export type EtaJson = string | boolean | null | EtaNumber | EtaObject | readonly EtaJson[];

const NUMBER_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

/** A number written exactly as `text`; refused when `text` is not a JSON number literal. */
export function etaNumber(text: string): EtaNumber {
  if (!NUMBER_RE.test(text)) throw new Error(`not a JSON number literal: ${JSON.stringify(text)}`);
  return { kind: "number", text };
}

/** An object from entries in the order they are given; an entry whose value is `undefined` is left out. */
export function etaObject(entries: readonly (readonly [string, EtaJson | undefined])[]): EtaObject {
  const kept: (readonly [string, EtaJson])[] = [];
  for (const [k, v] of entries) if (v !== undefined) kept.push([k, v]);
  return { kind: "object", entries: kept };
}

function isNumber(v: EtaJson): v is EtaNumber {
  return (
    typeof v === "object" && v !== null && !Array.isArray(v) && (v as EtaNumber).kind === "number"
  );
}

function isObject(v: EtaJson): v is EtaObject {
  return (
    typeof v === "object" && v !== null && !Array.isArray(v) && (v as EtaObject).kind === "object"
  );
}

/** The member `name` of an object, or undefined. */
export function etaMember(o: EtaJson | undefined, name: string): EtaJson | undefined {
  if (o === undefined || !isObject(o)) return undefined;
  for (const [k, v] of o.entries) if (k === name) return v;
  return undefined;
}

/** A member as text: a string as it is, a number as its literal; otherwise null. */
export function etaText(o: EtaJson | undefined, name: string): string | null {
  const v = etaMember(o, name);
  if (typeof v === "string") return v;
  if (v !== undefined && isNumber(v)) return v.text;
  return null;
}

/** An object with `name` replaced (or appended when absent). */
export function etaWith(o: EtaObject, name: string, value: EtaJson): EtaObject {
  let found = false;
  const entries = o.entries.map(([k, v]) => {
    if (k !== name) return [k, v] as const;
    found = true;
    return [k, value] as const;
  });
  return { kind: "object", entries: found ? entries : [...entries, [name, value]] };
}

/** An object with `name` removed. */
export function etaWithout(o: EtaObject, name: string): EtaObject {
  return { kind: "object", entries: o.entries.filter(([k]) => k !== name) };
}

// ── JSON text ────────────────────────────────────────────────────────────────────────────────────

/** Compact JSON text, every number written with its own literal. */
export function renderEtaJson(v: EtaJson): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v === null) return "null";
  if (Array.isArray(v)) return `[${v.map(renderEtaJson).join(",")}]`;
  if (isNumber(v)) return v.text;
  const o = v as EtaObject;
  return `{${o.entries.map(([k, x]) => `${JSON.stringify(k)}:${renderEtaJson(x)}`).join(",")}}`;
}

// ── Canonical serialisation ──────────────────────────────────────────────────────────────────────

function quoteName(name: string): string {
  // Culture-invariant upper case: `toUpperCase` (not `toLocaleUpperCase`), which is locale-independent.
  return `"${name.toUpperCase()}"`;
}

function canonicalValue(v: EtaJson): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "boolean") return `"${v ? "true" : "false"}"`;
  if (v === null) return `""`;
  if (isNumber(v)) return `"${v.text}"`;
  if (Array.isArray(v))
    throw new Error("ETA canonical form: an array must be the value of a named member");
  return canonicalObject(v as EtaObject);
}

function canonicalObject(o: EtaObject): string {
  let out = "";
  for (const [name, value] of o.entries) {
    if (Array.isArray(value)) {
      out += quoteName(name);
      for (const item of value as readonly EtaJson[]) out += quoteName(name) + canonicalValue(item);
    } else {
      out += quoteName(name) + canonicalValue(value);
    }
  }
  return out;
}

/**
 * ETA's canonical form of one document — the object enclosing the document's attributes, not the
 * submission around it. A `signatures` member is part of what is serialised if present, so the issuer
 * signs a document *before* adding it (the builder never puts one there).
 */
export function etaCanonical(document: EtaObject): string {
  return canonicalObject(document);
}

// ── Parsing (number literals kept) ───────────────────────────────────────────────────────────────

export class EtaJsonSyntaxError extends Error {
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(`${message} at offset ${offset.toString()}`);
    this.name = "EtaJsonSyntaxError";
  }
}

/**
 * Parses JSON text into {@link EtaJson}, keeping each number's literal and each object's member order —
 * so a stored or received document can be re-serialised to the bytes its signature was made over. A
 * leading byte-order mark is skipped (ETA's own sample files carry one).
 */
export function parseEtaJson(text: string): EtaJson {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const ws = (): void => {
    while (i < text.length && " \t\n\r".includes(text[i]!)) i++;
  };
  const value = (): EtaJson => {
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const entries: [string, EtaJson][] = [];
      ws();
      if (text[i] === "}") {
        i++;
        return { kind: "object", entries };
      }
      for (;;) {
        ws();
        if (text[i] !== '"') throw new EtaJsonSyntaxError("expected a member name", i);
        const k = str();
        ws();
        if (text[i] !== ":") throw new EtaJsonSyntaxError("expected ':'", i);
        i++;
        entries.push([k, value()]);
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return { kind: "object", entries };
        }
        throw new EtaJsonSyntaxError("expected ',' or '}'", i);
      }
    }
    if (c === "[") {
      i++;
      const items: EtaJson[] = [];
      ws();
      if (text[i] === "]") {
        i++;
        return items;
      }
      for (;;) {
        items.push(value());
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return items;
        }
        throw new EtaJsonSyntaxError("expected ',' or ']'", i);
      }
    }
    if (c === '"') return str();
    if (text.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return null;
    }
    const m = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (m === null) throw new EtaJsonSyntaxError("unexpected character", i);
    i += m[0].length;
    return { kind: "number", text: m[0] };
  };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") i++;
      i++;
    }
    if (i >= text.length) throw new EtaJsonSyntaxError("unterminated string", start);
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const v = value();
  ws();
  if (i !== text.length) throw new EtaJsonSyntaxError("trailing content", i);
  return v;
}

/** Parses a document's JSON text and requires an object. */
export function parseEtaDocument(text: string): EtaObject {
  const v = parseEtaJson(text);
  if (!isObject(v)) throw new EtaJsonSyntaxError("an ETA document is a JSON object", 0);
  return v;
}
