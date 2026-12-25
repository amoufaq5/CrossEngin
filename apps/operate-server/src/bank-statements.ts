import { createHash } from "node:crypto";

import { parseCsv } from "@crossengin/migration";
import {
  currencyMinorUnits,
  isWholeQuantum,
  moneyUnits,
  quantumOfCurrency,
  renderMoney,
} from "@crossengin/operate-runtime";

/**
 * Bank statement files (ADR-0504): the three forms a bank exports a statement in, read into one
 * line shape the import writes as `BankStatementLine` records.
 *
 * - **CAMT.053** (ISO 20022 `BkToCstmrStmt`), the format European and most Gulf banks export.
 * - **MT940** (SWIFT), the older text format nearly every bank still offers.
 * - **CSV**, with a header row naming the columns. Dates must be `YYYY-MM-DD` and amounts must use a
 *   dot for decimals: `03/04/2026` and `1.234,56` each have two readings, and a statement read the
 *   wrong way posts money on the wrong day or in the wrong amount with nothing to say so.
 *
 * Every parser is strict in the same way: a line it cannot read refuses the **whole file**, naming
 * the line, because a statement imported in part looks complete and leaves a gap the reconciliation
 * then reports as missing money.
 */

export const BANK_STATEMENT_FORMATS = ["camt053", "mt940", "csv"] as const;
export type BankStatementFormat = (typeof BANK_STATEMENT_FORMATS)[number];

/** One booked line, the amount signed: positive is money in, negative is money out. */
export interface ParsedBankLine {
  /** The bank's own id for the line, or a fingerprint of its content when the file gives none. */
  readonly externalId: string;
  readonly bookingDate: string;
  readonly valueDate: string | null;
  /** A signed decimal at two places, `"-12.50"`. */
  readonly amount: string;
  readonly currency: string | null;
  readonly description: string | null;
  readonly counterparty: string | null;
  readonly reference: string | null;
}

/**
 * One statement's booked balances, as the file states them (ADR-0594): what the account held when
 * the statement opened and when it closed. CAMT.053 states them as `Bal` entries (`OPBD` or `PRCD`
 * opening, `CLBD` closing), MT940 as `:60F:`/`:60M:` and `:62F:`/`:62M:`. A CSV export states none.
 */
export interface ParsedStatementBalance {
  /** The bank's id for the statement (CAMT `Stmt/Id`, MT940 `:20:` and `:28C:`), or a fingerprint. */
  readonly statementReference: string;
  readonly openingDate: string | null;
  /**
   * How the file dated the opening balance (ADR-0624): `opening_day` for CAMT `OPBD` (the
   * statement's own first day), `previous_closing` for CAMT `PRCD` (the previous statement's closing
   * date); null when no opening balance was stated, and for MT940, whose `:60F:`/`:60M:` date banks
   * fill both ways, so the continuity check keeps its one-day tolerance there.
   */
  readonly openingBasis: StatementOpeningBasis | null;
  /** Signed, at the currency's places: negative is an overdrawn account. */
  readonly openingBalance: string | null;
  readonly closingDate: string;
  readonly closingBalance: string;
  readonly currency: string | null;
  /** The booked lines this statement holds in the file, summed (signed). */
  readonly linesNet: string;
  readonly linesCount: number;
  /**
   * Whether opening plus the statement's booked lines equals its closing balance; null when the file
   * states no opening balance. Reported, never refused: the file is readable, and a statement that
   * does not tie is a fact the reconciliation then shows rather than a reason to lose the import.
   */
  readonly addsUp: boolean | null;
}

export interface ParsedStatement {
  readonly format: BankStatementFormat;
  /** The account the file says it is for (IBAN or account number), when it says. */
  readonly accountIdentifier: string | null;
  readonly currency: string | null;
  readonly lines: readonly ParsedBankLine[];
  /** Lines present in the file and deliberately not imported (a CAMT entry not yet booked). */
  readonly skippedNotBooked: number;
  /** Lines whose bank id appeared earlier in the same file. */
  readonly duplicatesInFile: number;
  /** Each statement's stated balances, in file order; empty when the format states none (CSV). */
  readonly balances: readonly ParsedStatementBalance[];
}

/** How a statement's opening balance is dated (ADR-0624); see `ParsedStatementBalance.openingBasis`. */
export const STATEMENT_OPENING_BASES = ["opening_day", "previous_closing"] as const;
export type StatementOpeningBasis = (typeof STATEMENT_OPENING_BASES)[number];

/** Largest file read, and most lines imported from one file. */
export const BANK_STATEMENT_MAX_BYTES = 5 * 1024 * 1024;
export const BANK_STATEMENT_MAX_LINES = 5_000;

export class BankStatementUnreadable extends Error {
  override readonly name = "BankStatementUnreadable";
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(d: string): boolean {
  if (!ISO_DATE.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

function date(raw: string, where: string): string {
  const d = raw.trim().slice(0, 10);
  if (!isCalendarDate(d))
    throw new BankStatementUnreadable(
      `${where}: '${raw.trim().slice(0, 20)}' is not a YYYY-MM-DD date`,
    );
  return d;
}

/**
 * An unsigned decimal with at most three places — a fils of KWD, BHD or OMR (ADR-0528) — as ledger
 * units (thousandths). Whether the places fit the line's own currency is `finish`'s question, asked
 * once the currency is known.
 */
function cents(raw: string, where: string): bigint {
  const m = /^(\d{1,15})(?:\.(\d{1,3}))?$/.exec(raw.trim());
  if (m === null)
    throw new BankStatementUnreadable(
      `${where}: the amount is not a decimal with at most three places`,
    );
  return BigInt(m[1] ?? "0") * 1000n + BigInt((m[2] ?? "").padEnd(3, "0"));
}

/**
 * Ledger units as the amount text a line carries: two places for a whole cent, three otherwise —
 * which keeps every two-decimal line spelled exactly as before, so a re-import of a line with no bank
 * reference reproduces the content fingerprint it was first stored under.
 */
function renderCents(c: bigint): string {
  return renderMoney(c);
}

function clean(text: string | null | undefined, max: number): string | null {
  if (text === null || text === undefined) return null;
  const t = text.replace(/\s+/g, " ").trim();
  return t.length === 0 ? null : t.slice(0, max);
}

function decodeXml(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number.parseInt(d, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The text of the first `<tag>…</tag>` in `xml`, any namespace prefix allowed. */
function tag(xml: string, name: string): string | null {
  const m = new RegExp(
    `<(?:[A-Za-z0-9_]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_]+:)?${name}>`,
  ).exec(xml);
  return m === null ? null : (m[1] ?? "");
}

function tags(xml: string, name: string): string[] {
  const re = new RegExp(
    `<(?:[A-Za-z0-9_]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_]+:)?${name}>`,
    "g",
  );
  return [...xml.matchAll(re)].map((m) => m[1] ?? "");
}

function text(xml: string | null, name: string): string | null {
  if (xml === null) return null;
  const inner = tag(xml, name);
  return inner === null ? null : decodeXml(inner).trim();
}

/** An id for a line the bank gave no id for: its content, and its position among identical lines. */
function fingerprinter(): (parts: readonly (string | null)[]) => string {
  const seen = new Map<string, number>();
  return (parts) => {
    const base = createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return `fp:${base}:${n.toString()}`;
  };
}

function finish(
  format: BankStatementFormat,
  accountIdentifier: string | null,
  currency: string | null,
  raw: readonly ParsedBankLine[],
  skippedNotBooked: number,
  balances: readonly ParsedStatementBalance[] = [],
): ParsedStatement {
  // A balance is held to its currency's minor unit as a line is: a stated balance finer than the
  // currency is a file the bank did not produce, and refused whole.
  for (const b of balances) {
    const ccy = b.currency ?? currency;
    if (ccy === null) continue;
    for (const [label, value] of [
      ["opening", b.openingBalance],
      ["closing", b.closingBalance],
    ] as const) {
      if (value === null) continue;
      const units = moneyUnits(value);
      if (units !== null && !isWholeQuantum(units, quantumOfCurrency(ccy))) {
        throw new BankStatementUnreadable(
          `statement ${b.statementReference}: the ${label} balance ${value} is finer than ${ccy}'s ` +
            `${currencyMinorUnits(ccy).toString()} decimal places`,
        );
      }
    }
  }
  const ids = new Set<string>();
  const lines: ParsedBankLine[] = [];
  let duplicatesInFile = 0;
  for (const [i, l] of raw.entries()) {
    // A line's amount must be a whole minor unit of its own currency (ADR-0528): a USD line of
    // 10.005 or a JPY line of 1.50 is a file the bank did not produce, and storing it would hand the
    // matching a figure no document in that currency can equal. Refused whole, as any unreadable line is.
    const lineCurrency = l.currency ?? currency;
    if (lineCurrency !== null) {
      const units = moneyUnits(l.amount);
      if (units !== null && !isWholeQuantum(units, quantumOfCurrency(lineCurrency))) {
        throw new BankStatementUnreadable(
          `line ${(i + 1).toString()}: the amount ${l.amount} is finer than ${lineCurrency}'s ` +
            `${currencyMinorUnits(lineCurrency).toString()} decimal places`,
        );
      }
    }
    if (ids.has(l.externalId)) {
      duplicatesInFile += 1;
      continue;
    }
    ids.add(l.externalId);
    lines.push(l);
  }
  if (lines.length > BANK_STATEMENT_MAX_LINES) {
    throw new BankStatementUnreadable(
      `the file has ${lines.length.toString()} lines; import at most ${BANK_STATEMENT_MAX_LINES.toString()} at a time`,
    );
  }
  return {
    format,
    accountIdentifier,
    currency,
    lines,
    skippedNotBooked,
    duplicatesInFile,
    balances,
  };
}

/** A statement's balances, with the check of whether its own lines carry opening to closing. */
function statementBalance(
  reference: string | null,
  fallbackParts: readonly (string | null)[],
  opening: { readonly date: string; readonly units: bigint } | null,
  openingBasis: StatementOpeningBasis | null,
  closing: { readonly date: string; readonly units: bigint },
  currency: string | null,
  linesNet: bigint,
  linesCount: number,
): ParsedStatementBalance {
  const ref =
    reference ??
    `fp:${createHash("sha256").update(JSON.stringify(fallbackParts)).digest("hex").slice(0, 32)}`;
  return {
    statementReference: ref.slice(0, 120),
    openingDate: opening?.date ?? null,
    openingBasis: opening === null ? null : openingBasis,
    openingBalance: opening === null ? null : renderCents(opening.units),
    closingDate: closing.date,
    closingBalance: renderCents(closing.units),
    currency,
    linesNet: renderCents(linesNet),
    linesCount,
    addsUp: opening === null ? null : opening.units + linesNet === closing.units,
  };
}

// ---- CAMT.053 -------------------------------------------------------------------------------------

export function parseCamt053(xml: string): ParsedStatement {
  if (!/BkToCstmrStmt/.test(xml))
    throw new BankStatementUnreadable("this is not a CAMT.053 statement (no BkToCstmrStmt)");
  const stmts = tags(xml, "Stmt");
  if (stmts.length === 0) throw new BankStatementUnreadable("the CAMT.053 file holds no statement");
  const fp = fingerprinter();
  const raw: ParsedBankLine[] = [];
  let skipped = 0;
  let accountIdentifier: string | null = null;
  let currency: string | null = null;
  const balances: ParsedStatementBalance[] = [];
  stmts.forEach((stmt, s) => {
    let stmtNet = 0n;
    let stmtCount = 0;
    const acct = tag(stmt, "Acct");
    const iban =
      text(acct, "IBAN") ??
      text(acct, "Othr")
        ?.replace(/<[^>]+>/g, "")
        .trim() ??
      null;
    if (iban !== null) {
      if (accountIdentifier !== null && accountIdentifier !== iban) {
        throw new BankStatementUnreadable(
          "the file holds statements for more than one account; import one account at a time",
        );
      }
      accountIdentifier = iban;
    }
    currency ??= clean(text(acct, "Ccy"), 3);
    tags(stmt, "Ntry").forEach((entry, i) => {
      const where = `statement ${(s + 1).toString()} entry ${(i + 1).toString()}`;
      const status = (text(entry, "Sts") ?? "").replace(/<[^>]+>/g, "").trim();
      if (status !== "" && status !== "BOOK") {
        skipped += 1;
        return;
      }
      const amtMatch = /<(?:[A-Za-z0-9_]+:)?Amt\s+Ccy\s*=\s*["']([A-Z]{3})["']\s*>([^<]*)</.exec(
        entry,
      );
      if (amtMatch === null) throw new BankStatementUnreadable(`${where}: no amount`);
      const indicator = text(entry, "CdtDbtInd");
      if (indicator !== "CRDT" && indicator !== "DBIT")
        throw new BankStatementUnreadable(`${where}: no credit/debit indicator`);
      const c = cents(amtMatch[2] ?? "", where);
      const bookg = tag(entry, "BookgDt");
      const bookingRaw = text(bookg, "Dt") ?? text(bookg, "DtTm");
      if (bookingRaw === null) throw new BankStatementUnreadable(`${where}: no booking date`);
      const valRaw = (() => {
        const v = tag(entry, "ValDt");
        return text(v, "Dt") ?? text(v, "DtTm");
      })();
      const details = tag(entry, "NtryDtls");
      const endToEnd = text(details, "EndToEndId");
      const structured = text(tag(details ?? "", "CdtrRefInf"), "Ref");
      const unstructured = tags(details ?? "", "Ustrd")
        .map((u) => decodeXml(u).trim())
        .filter((u) => u.length > 0);
      const extra = text(entry, "AddtlNtryInf");
      const partyTag = indicator === "CRDT" ? "Dbtr" : "Cdtr";
      const party = tag(details ?? "", partyTag);
      const counterparty = clean(text(party, "Nm"), 200);
      const reference =
        clean(structured, 140) ??
        clean(endToEnd !== null && endToEnd !== "NOTPROVIDED" ? endToEnd : null, 140) ??
        null;
      const description = clean([...unstructured, extra ?? ""].join(" "), 500);
      const bookingDate = date(bookingRaw, where);
      const amount = renderCents(indicator === "CRDT" ? c : -c);
      const bankId = clean(text(entry, "AcctSvcrRef"), 120) ?? clean(text(entry, "NtryRef"), 120);
      stmtNet += indicator === "CRDT" ? c : -c;
      stmtCount += 1;
      raw.push({
        externalId: bankId ?? fp([bookingDate, amount, description, reference, counterparty]),
        bookingDate,
        valueDate: valRaw === null ? null : date(valRaw, where),
        amount,
        currency: amtMatch[1] ?? null,
        description,
        counterparty,
        reference,
      });
    });
    const stated = camtBalances(stmt, `statement ${(s + 1).toString()}`);
    if (stated.closing !== null) {
      const rawId = text(stmt, "Id");
      const stmtId = rawId !== null && !rawId.includes("<") ? clean(rawId, 120) : null;
      balances.push(
        statementBalance(
          stmtId,
          [stated.closing.date, stated.closing.units.toString(), stated.opening?.date ?? null],
          stated.opening,
          stated.openingBasis,
          stated.closing,
          stated.currency ?? clean(text(acct, "Ccy"), 3),
          stmtNet,
          stmtCount,
        ),
      );
    }
  });
  return finish("camt053", accountIdentifier, currency, raw, skipped, balances);
}

/** The CAMT balance codes read: booked opening (or the previous statement's booked closing) and booked closing. */
const CAMT_OPENING_CODES = ["OPBD", "PRCD"] as const;
const CAMT_CLOSING_CODE = "CLBD";

interface StatedBalance {
  readonly date: string;
  readonly units: bigint;
}

/**
 * A statement's booked opening and closing balances. A balance of a code read here that cannot be
 * read (no amount, no indicator, no date) refuses the file, as an unreadable line does; balances of
 * other codes (available, interim, forward) are not read. Two booked closings in one statement are
 * refused, because which one the statement closed at is then a guess.
 */
function camtBalances(
  stmt: string,
  where: string,
): {
  opening: StatedBalance | null;
  openingBasis: StatementOpeningBasis;
  closing: StatedBalance | null;
  currency: string | null;
} {
  let opening: StatedBalance | null = null;
  let openingRank = Number.POSITIVE_INFINITY;
  let closing: StatedBalance | null = null;
  let currency: string | null = null;
  tags(stmt, "Bal").forEach((bal, i) => {
    const code = (text(tag(bal, "Tp"), "Cd") ?? "").replace(/<[^>]+>/g, "").trim();
    const openingIndex = (CAMT_OPENING_CODES as readonly string[]).indexOf(code);
    if (openingIndex < 0 && code !== CAMT_CLOSING_CODE) return;
    const at = `${where} balance ${(i + 1).toString()} (${code})`;
    const amt = /<(?:[A-Za-z0-9_]+:)?Amt\s+Ccy\s*=\s*["']([A-Z]{3})["']\s*>([^<]*)</.exec(bal);
    if (amt === null) throw new BankStatementUnreadable(`${at}: no amount`);
    const indicator = text(bal, "CdtDbtInd");
    if (indicator !== "CRDT" && indicator !== "DBIT")
      throw new BankStatementUnreadable(`${at}: no credit/debit indicator`);
    // `<Dt><Dt>…</Dt></Dt>` nests a same-named element, so the date is read as one pattern rather than
    // through `tag`, whose shortest match would stop at the inner closing tag.
    const dt =
      /<(?:[A-Za-z0-9_]+:)?Dt(?:\s[^>]*)?>\s*<(?:[A-Za-z0-9_]+:)?(?:Dt|DtTm)(?:\s[^>]*)?>([^<]*)</.exec(
        bal,
      );
    const dateRaw = dt === null ? null : decodeXml(dt[1] ?? "").trim();
    if (dateRaw === null) throw new BankStatementUnreadable(`${at}: no date`);
    const c = cents(amt[2] ?? "", at);
    const stated = { date: date(dateRaw, at), units: indicator === "CRDT" ? c : -c };
    currency ??= amt[1] ?? null;
    if (code === CAMT_CLOSING_CODE) {
      if (closing !== null)
        throw new BankStatementUnreadable(
          `${where}: the statement states two booked closing balances`,
        );
      closing = stated;
    } else if (openingIndex < openingRank) {
      opening = stated;
      openingRank = openingIndex;
    }
  });
  // The rank of the opening read decides its basis: `OPBD` (rank 0) is dated on the statement's own
  // first day, `PRCD` (rank 1) on the previous statement's closing date.
  return {
    opening,
    openingBasis: openingRank === 0 ? "opening_day" : "previous_closing",
    closing,
    currency,
  };
}

// ---- MT940 ----------------------------------------------------------------------------------------

const MT940_61 =
  /^(\d{2})(\d{2})(\d{2})(\d{4})?(RC|RD|C|D)([A-Z])?(\d{1,15}),(\d{0,3})([NFS][A-Z0-9]{3})([^/\r\n]*)(?:\/\/([^\r\n]*))?/;

function mt940Date(yymmdd: [string, string, string], where: string): string {
  const [yy, mm, dd] = yymmdd;
  return date(`20${yy}-${mm}-${dd}`, where);
}

export function parseMt940(input: string): ParsedStatement {
  const body = input.replace(/\r\n?/g, "\n");
  // Split into fields: a field starts at a line beginning with `:tag:` and runs to the next one.
  const fields: { tag: string; value: string }[] = [];
  for (const line of body.split("\n")) {
    const m = /^:(\d{2}[A-Z]?):(.*)$/.exec(line);
    if (m !== null) fields.push({ tag: m[1] ?? "", value: m[2] ?? "" });
    else if (fields.length > 0 && !/^-\}?$/.test(line.trim()) && !line.startsWith("{")) {
      const last = fields[fields.length - 1];
      if (last !== undefined) last.value += `\n${line}`;
    }
  }
  if (!fields.some((f) => f.tag === "61") && !fields.some((f) => f.tag === "20")) {
    throw new BankStatementUnreadable("this is not an MT940 statement (no :20: or :61: field)");
  }
  const fp = fingerprinter();
  const raw: ParsedBankLine[] = [];
  let accountIdentifier: string | null = null;
  let currency: string | null = null;
  let n = 0;
  // The statement being read: a `:20:` starts one, and `:62F:`/`:62M:` states its closing balance.
  const balances: ParsedStatementBalance[] = [];
  let block = {
    ref: null as string | null,
    number: null as string | null,
    opening: null as StatedBalance | null,
    net: 0n,
    count: 0,
  };
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f === undefined) continue;
    if (f.tag === "20") {
      block = { ref: clean(f.value, 35), number: null, opening: null, net: 0n, count: 0 };
    } else if (f.tag === "28C") {
      block.number = clean(f.value, 20);
    } else if (f.tag === "62F" || f.tag === "62M") {
      const closing = mt940Balance(f.value, `:${f.tag}:`);
      const reference =
        block.ref === null
          ? null
          : block.number === null
            ? block.ref
            : `${block.ref}/${block.number}`;
      balances.push(
        statementBalance(
          reference,
          [closing.date, closing.units.toString(), block.opening?.date ?? null],
          block.opening,
          // Not recorded: banks date MT940's `:60F:`/`:60M:` both on the previous statement's closing
          // date and on this statement's own first day, and the field does not say which.
          null,
          closing,
          closing.currency,
          block.net,
          block.count,
        ),
      );
      // An interim closing (`:62M:`) carries the statement on; the next page opens at it.
      block = { ...block, opening: null, net: 0n, count: 0 };
    } else if (f.tag === "25") {
      const acct = f.value.trim();
      if (accountIdentifier !== null && accountIdentifier !== acct) {
        throw new BankStatementUnreadable(
          "the file holds statements for more than one account; import one account at a time",
        );
      }
      accountIdentifier = acct;
    } else if (f.tag === "60F" || f.tag === "60M") {
      const opening = mt940Balance(f.value, `:${f.tag}:`);
      currency ??= opening.currency;
      block.opening = opening;
    } else if (f.tag === "61") {
      n += 1;
      const where = `:61: line ${n.toString()}`;
      const firstLine = f.value.split("\n")[0] ?? "";
      const m = MT940_61.exec(firstLine.trim());
      if (m === null) throw new BankStatementUnreadable(`${where}: not a statement line`);
      const valueDate = mt940Date([m[1] ?? "", m[2] ?? "", m[3] ?? ""], where);
      let bookingDate = valueDate;
      if (m[4] !== undefined) {
        const em = Number(m[4].slice(0, 2));
        const vm = Number(m[2]);
        let year = Number(valueDate.slice(0, 4));
        if (em === 12 && vm === 1) year -= 1;
        if (em === 1 && vm === 12) year += 1;
        bookingDate = date(`${year.toString()}-${m[4].slice(0, 2)}-${m[4].slice(2)}`, where);
      }
      const mark = m[5] ?? "";
      const credit = mark === "C" || mark === "RD";
      const c = BigInt(m[7] ?? "0") * 1000n + BigInt((m[8] ?? "").padEnd(3, "0"));
      const amount = renderCents(credit ? c : -c);
      block.net += credit ? c : -c;
      block.count += 1;
      const customerRef = (m[10] ?? "").trim();
      const bankRef = clean(m[11], 120);
      const next = fields[i + 1];
      const details = next !== undefined && next.tag === "86" ? next.value : null;
      const description = clean(details?.replace(/\?\d{2}/g, " ") ?? null, 500);
      const reference =
        customerRef === "" || customerRef === "NONREF" ? null : clean(customerRef, 140);
      raw.push({
        externalId: bankRef ?? fp([bookingDate, amount, description, reference]),
        bookingDate,
        valueDate,
        amount,
        currency,
        description,
        counterparty: null,
        reference,
      });
    }
  }
  return finish("mt940", accountIdentifier, currency, raw, 0, balances);
}

/**
 * An MT940 balance field (`:60F:`, `:62F:` and their interim forms): `C` or `D`, a YYMMDD date, the
 * currency and the amount with a decimal comma, `C261201EUR1000,00`. Unreadable is refused, as an
 * unreadable `:61:` line is.
 */
function mt940Balance(value: string, where: string): StatedBalance & { readonly currency: string } {
  const m = /^([CD])(\d{2})(\d{2})(\d{2})([A-Z]{3})(\d{1,15}),(\d{0,3})$/.exec(
    value.split("\n")[0]?.trim() ?? "",
  );
  if (m === null)
    throw new BankStatementUnreadable(`${where}: not a balance (C/D, YYMMDD, currency, amount)`);
  const c = BigInt(m[6] ?? "0") * 1000n + BigInt((m[7] ?? "").padEnd(3, "0"));
  return {
    date: mt940Date([m[2] ?? "", m[3] ?? "", m[4] ?? ""], where),
    units: m[1] === "C" ? c : -c,
    currency: m[5] ?? "",
  };
}

// ---- CSV ------------------------------------------------------------------------------------------

const CSV_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  bookingDate: ["date", "booking_date", "booking date", "transaction date", "posted"],
  valueDate: ["value_date", "value date"],
  amount: ["amount"],
  credit: ["credit", "money in", "paid in"],
  debit: ["debit", "money out", "paid out"],
  currency: ["currency"],
  description: ["description", "details", "narrative", "memo"],
  counterparty: ["counterparty", "payee", "payer", "name"],
  reference: ["reference", "ref"],
  externalId: ["id", "transaction_id", "transaction id", "bank_reference"],
});

export function parseBankCsv(input: string): ParsedStatement {
  const parsed = parseCsv(input);
  if (!parsed.ok)
    throw new BankStatementUnreadable(
      `the CSV could not be read: ${parsed.refusal}: ${parsed.detail}`,
    );
  const headers = parsed.headers.map((h) => h.trim().toLowerCase());
  const col = (key: string): number => {
    const names = CSV_COLUMNS[key] ?? [];
    return headers.findIndex((h) => names.includes(h));
  };
  const at = {
    bookingDate: col("bookingDate"),
    valueDate: col("valueDate"),
    amount: col("amount"),
    credit: col("credit"),
    debit: col("debit"),
    currency: col("currency"),
    description: col("description"),
    counterparty: col("counterparty"),
    reference: col("reference"),
    externalId: col("externalId"),
  };
  if (at.bookingDate < 0)
    throw new BankStatementUnreadable("the CSV has no date column (date or booking_date)");
  if (at.amount < 0 && (at.credit < 0 || at.debit < 0)) {
    throw new BankStatementUnreadable(
      "the CSV has no amount column, and no pair of credit and debit columns",
    );
  }
  const fp = fingerprinter();
  const raw: ParsedBankLine[] = [];
  parsed.rows.forEach((row) => {
    const cell = (k: number): string => (k < 0 ? "" : (row.cells[k] ?? "").trim());
    const where = `row ${row.rowNumber.toString()}`;
    const bookingDate = date(cell(at.bookingDate), where);
    let signed: bigint;
    if (at.amount >= 0) {
      const a = cell(at.amount).replace(/^\+/, "");
      const neg = a.startsWith("-");
      const c = cents(neg ? a.slice(1) : a, where);
      signed = neg ? -c : c;
    } else {
      const cr = cell(at.credit);
      const db = cell(at.debit);
      if ((cr === "") === (db === ""))
        throw new BankStatementUnreadable(
          `${where}: exactly one of credit and debit must be filled`,
        );
      signed = cr !== "" ? cents(cr, where) : -cents(db, where);
    }
    const amount = renderCents(signed);
    const description = clean(cell(at.description), 500);
    const reference = clean(cell(at.reference), 140);
    const counterparty = clean(cell(at.counterparty), 200);
    const id = clean(cell(at.externalId), 120);
    const currency = cell(at.currency).toUpperCase();
    if (currency !== "" && !/^[A-Z]{3}$/.test(currency))
      throw new BankStatementUnreadable(`${where}: the currency is not a three-letter code`);
    const vd = cell(at.valueDate);
    raw.push({
      externalId: id ?? fp([bookingDate, amount, description, reference, counterparty]),
      bookingDate,
      valueDate: vd === "" ? null : date(vd, where),
      amount,
      currency: currency === "" ? null : currency,
      description,
      counterparty,
      reference,
    });
  });
  return finish("csv", null, null, raw, 0);
}

export function parseBankStatement(format: BankStatementFormat, content: string): ParsedStatement {
  if (Buffer.byteLength(content, "utf8") > BANK_STATEMENT_MAX_BYTES) {
    throw new BankStatementUnreadable("the file is larger than 5 MB; split it");
  }
  switch (format) {
    case "camt053":
      return parseCamt053(content);
    case "mt940":
      return parseMt940(content);
    case "csv":
      return parseBankCsv(content);
  }
}
