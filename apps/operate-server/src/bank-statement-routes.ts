import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import {
  BANK_LINE_HOLDING_STATES,
  currencyMinorUnits,
  functionalCurrencyOf,
  moneyFinerThanLedger,
  moneyUnits,
  PAYMENT_FEE_FIELD,
  parseDecimal,
  paymentNetCents,
  renderMoney,
  type ExtraGatewayRoute,
  type SettingsStore,
} from "@crossengin/operate-runtime";
import { z } from "zod";

import {
  BANK_STATEMENT_FORMATS,
  BankStatementUnreadable,
  parseBankStatement,
  type ParsedBankLine,
  type ParsedStatementBalance,
} from "./bank-statements.js";
import {
  documentNamedBy,
  renderCents,
  suggestBankMatches,
  type BankDocumentType,
  type OpenDocument,
} from "./bank-match-suggestions.js";
import {
  BANK_SPREAD_LINE_WINDOW_DAYS,
  BANK_SPREAD_STANDARD_LIMITS,
  BANK_SPREAD_WIDE_LIMITS,
  suggestPaymentSpreads,
  type SpreadLine,
  type SpreadPayment,
  type SpreadSearchLimits,
} from "./bank-spread-suggestions.js";
import {
  BANK_COMBINE_STANDARD_LIMITS,
  BANK_COMBINE_WIDE_LIMITS,
  suggestPaymentCombinations,
  type CombinePayment,
  type CombineSearchLimits,
} from "./bank-combine-suggestions.js";
import {
  inUncoveredDays,
  statementChain,
  type StatementLink,
} from "./bank-statement-continuity.js";
import { refusalOf, writtenRecordId, type OperationDispatcher } from "./operation-dispatch.js";

/**
 * Bank statement import and matching (ADR-0504), splits and fees (ADR-0505), linking a payment
 * already recorded by hand (ADR-0507), one payment spread over several lines (ADR-0508), suggesting
 * and recording such a spread in one go (ADR-0509), and several recorded payments making up one line
 * (ADR-0510).
 *
 * Seven routes, every one of which reads and writes **as the caller**, through the gateway's own
 * handlers: an import is that person's `bankStatementLine.create` per line, a match is their
 * `payment.create` then `submit` then `complete`, a link is their `payment.update` or
 * `paymentBankLine.create`, a spread is one `paymentBankLine.create` per line, and a combine is one
 * link per payment. So the grants, the write guards (a payment that does not move the line's money is
 * refused by `bankLineMatchGuard`), segregation of duties and the audit rows are the ones a person
 * meets doing the same by hand, and nothing here can do what the caller could not. None of the seven
 * is an entity route, so an agent is refused them by the autonomy
 * rule (ADR-0501); an agent reconciles by reading lines and filing `payment.create` requests that
 * name a line, which a person approves.
 */

export const BANK_STATEMENT_OPERATIONS = {
  importStatement: "bankStatements.import",
  reconciliation: "bankStatements.reconciliation",
  candidates: "bankStatements.candidates",
  match: "bankStatements.match",
  link: "bankStatements.link",
  spread: "bankStatements.spread",
  combine: "bankStatements.combine",
  ledgerReconciliation: "bankStatements.ledgerReconciliation",
  statements: "bankStatements.statements",
} as const;

export const BANK_STATEMENT_REFUSAL_CODES = [
  "bank_statements_unavailable",
  "bank_statement_unreadable",
  "bank_account_unknown",
  "bank_account_mismatch",
  "bank_statement_currency_mismatch",
  "bank_line_not_found",
  "bank_line_already_matched",
  "bank_match_document_unknown",
  "bank_match_amount_differs",
  "bank_allocation_invalid",
  "bank_allocation_exceeds_line",
  "bank_link_payment_unknown",
  "bank_payment_already_linked",
  "bank_link_payment_released",
  "bank_shares_not_served",
  "bank_spread_invalid",
  "bank_spread_exceeds_payment",
  "bank_combine_invalid",
  "bank_statement_unknown",
] as const;

/** Most rows a route reads of one entity before refusing rather than answering from a prefix. */
export const BANK_READ_CEILING = 5_000;
/**
 * Most journal lines the ledger reconciliation reads on one bank account's ledger account (ADR-0594),
 * and so most journal entries it reads one by one to learn their state and date. Past it the answer is
 * refused rather than given from part of the ledger.
 */
export const BANK_LEDGER_LINE_CEILING = 20_000;
/**
 * Journal entries read per `id[in]` list by the ledger reconciliation (ADR-0599). Below the list's
 * page size of 500, so a batch is one page; a hundred ids keep the query string short.
 */
export const BANK_LEDGER_ENTRY_BATCH = 100;
/** Most items each cause of a ledger difference lists; the totals always cover every item. */
export const BANK_LEDGER_CAUSE_ITEM_LIMIT = 50;
/** Most candidates a line is answered with. */
export const BANK_CANDIDATE_LIMIT = 20;
/** Most open documents a line's split editor is offered, earliest due first. */
export const BANK_OPEN_DOCUMENT_LIMIT = 100;
/** Most documents one split records. */
export const BANK_ALLOCATION_LIMIT = 20;
/** Most recorded payments a line is offered to link, and the most recent ones read to find them. */
export const BANK_EXISTING_PAYMENT_LIMIT = 20;
export const BANK_EXISTING_PAYMENT_SCAN = 200;
/** Most other lines read around a line's booking date to look for a spread at the standard depth (ADR-0509). */
export const BANK_SPREAD_LINE_SCAN = 1_000;
/**
 * How far a candidates request searches (ADR-0515). `standard` is every request's; `wide` is what a
 * person asks for on one line when a search said it stopped short, and reads more recent payments
 * and more lines around the date (ADR-0516), and searches more lines and payments with a larger
 * combination budget. Both are bounded, so asking cannot make one request unbounded.
 */
export const BANK_SEARCH_DEPTHS: Readonly<
  Record<
    "standard" | "wide",
    {
      readonly existingPaymentScan: number;
      /** Other lines read around the line's booking date to look for a spread. */
      readonly spreadLineScan: number;
      readonly spread: SpreadSearchLimits;
      readonly combine: CombineSearchLimits;
    }
  >
> = {
  standard: {
    existingPaymentScan: BANK_EXISTING_PAYMENT_SCAN,
    spreadLineScan: BANK_SPREAD_LINE_SCAN,
    spread: BANK_SPREAD_STANDARD_LIMITS,
    combine: BANK_COMBINE_STANDARD_LIMITS,
  },
  wide: {
    existingPaymentScan: 1_000,
    spreadLineScan: 5_000,
    spread: BANK_SPREAD_WIDE_LIMITS,
    combine: BANK_COMBINE_WIDE_LIMITS,
  },
};
export type BankSearchDepth = keyof typeof BANK_SEARCH_DEPTHS;

/** Most lines one spread records. */
export const BANK_SPREAD_LINE_LIMIT = 20;
/** Most payments one combine records on a line (ADR-0510). */
export const BANK_COMBINE_PAYMENT_LIMIT = 20;

type Rec = Readonly<Record<string, unknown>>;

/** The statement list's page size when none is asked for, and the most one page may hold (ADR-0624). */
export const BANK_STATEMENT_PAGE_DEFAULT = 50;
export const BANK_STATEMENT_PAGE_MAX = 200;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}
function refuse(status: number, error: string, detail: string): HandlerOutput {
  return json(status, { error, detail });
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: "[a-zA-Z0-9_-]{1,64}" },
  );
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

/**
 * A money value in ledger units (thousandths, ADR-0528), or null when it is no decimal or is finer
 * than the ledger holds — refused rather than truncated, which is what this did at two decimals.
 */
function cents(value: unknown): bigint | null {
  if (parseDecimal(value) === null || moneyFinerThanLedger(value)) return null;
  return moneyUnits(value);
}

/** How many of a bank account's newest interim readings the statement list returns. */
const INTERIM_READINGS_SHOWN = 20;

/** Rows read past a page to find the closing statement its oldest statement chains to. */
const OLDER_STATEMENT_PROBE = 10;

function str(r: Rec | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Whether a recorded balance is a statement's closing balance rather than a reading a bank feed
 * took during the day (ADR-0619). Absent is closing: every row written before the field existed,
 * and every statement import, is one. Only a closing balance starts or ends a statement in the
 * chain or is compared with the ledger; an interim reading is a different fact about a different
 * moment and would read as a break or a gap.
 */
export function isClosingBalance(r: Rec): boolean {
  const t = r["balance_type"];
  return t === undefined || t === null || t === "closing_booked";
}

/** A refusal from a read the route made as the caller, passed back as it was answered. */
class Answered extends Error {
  constructor(readonly output: HandlerOutput) {
    super("answered");
  }
}

/**
 * One write of a several-write act (a split, a spread or a combine) refused inside the act's
 * transaction; thrown so the transaction rolls back (ADR-0511, ADR-0512). `label` names what was
 * refused in the answer's sentence and `pointer` is the field a client reads to find it.
 */
class UnitRefused extends Error {
  constructor(
    readonly label: string,
    readonly pointer: Readonly<Record<string, string>>,
    readonly output: HandlerOutput,
    readonly refusal: { readonly code: string; readonly detail: string | null },
  ) {
    super("unit refused");
  }
}

export interface BankStatementRoutesWiring {
  readonly now?: () => Date;
  /**
   * Where the tenant's `finance.bankSpreadWindowDays` is read (ADR-0519). Absent, every tenant gets
   * {@link BANK_SPREAD_LINE_WINDOW_DAYS}.
   */
  readonly settings?: Pick<SettingsStore, "get">;
}

export function buildBankStatementRoutes(
  wiring: BankStatementRoutesWiring,
  dispatcherOf: () => OperationDispatcher | null,
): readonly ExtraGatewayRoute[] {
  const now = wiring.now ?? (() => new Date());

  /**
   * The tenant's spread window in days (ADR-0519), or a refusal when its settings cannot be read. A
   * failed read is not answered with the default: the person would be shown spreads over a window
   * their workspace did not choose, and the answer's `spreadWindowDays` would say so falsely.
   */
  const spreadWindowFor = async (tenantId: string): Promise<number | HandlerOutput> => {
    if (wiring.settings === undefined) return BANK_SPREAD_LINE_WINDOW_DAYS;
    try {
      const settings = await wiring.settings.get(tenantId);
      return settings.finance?.bankSpreadWindowDays ?? BANK_SPREAD_LINE_WINDOW_DAYS;
    } catch {
      return refuse(
        503,
        "bank_statements_unavailable",
        "this workspace's settings could not be read, so the window to search for spreads is unknown",
      );
    }
  };

  interface Caller {
    readonly principal: ResolvedPrincipal;
    /** The principal's tenant, established non-null by {@link callerOf}. */
    readonly tenantId: string;
    readonly dispatcher: OperationDispatcher;
    readonly requestId: string;
  }

  const callerOf = (
    principal: ResolvedPrincipal | null,
    requestId: string,
  ): Caller | HandlerOutput => {
    if (principal === null || principal.tenantId === null)
      return refuse(401, "tenant_required", "request principal has no tenant");
    const dispatcher = dispatcherOf();
    if (dispatcher === null)
      return refuse(503, "bank_statements_unavailable", "this gateway is not ready to answer");
    return { principal, tenantId: principal.tenantId, dispatcher, requestId };
  };

  /**
   * Runs several writes as one transaction (ADR-0511): `fn` throws a `UnitRefused` for the first write
   * refused, which rolls back every write before it, and the answer is that write's own status and
   * code, naming it, with nothing recorded. Returns `null` when every write landed. A store with no
   * transaction cannot promise that, so the act is refused rather than written piecemeal.
   */
  const inOneTransaction = async (
    c: Caller,
    act: string,
    fn: () => Promise<void>,
  ): Promise<HandlerOutput | null> => {
    const atomically = c.dispatcher.atomically;
    if (atomically === null) {
      return refuse(
        503,
        "bank_statements_unavailable",
        `this deployment's store cannot record a ${act} in one transaction`,
      );
    }
    try {
      await atomically(c.principal.tenantId!, fn);
      return null;
    } catch (err) {
      if (!(err instanceof UnitRefused)) throw err;
      return json(err.output.kind === "json" ? err.output.status : 500, {
        error: err.refusal.code,
        detail:
          `${err.label} was refused${err.refusal.detail !== null ? `: ${err.refusal.detail}` : ""}` +
          ` — nothing in this ${act} was recorded`,
        ...err.pointer,
      });
    }
  };

  const call = async (
    c: Caller,
    operationId: string,
    params: Record<string, string>,
    body: Rec | null,
    query?: Record<string, string>,
  ) => {
    const out = await callIfServed(c, operationId, params, body, query);
    if (out === null) {
      throw new Answered(
        refuse(503, "bank_statements_unavailable", `this deployment does not serve ${operationId}`),
      );
    }
    return out;
  };

  /** A dispatch, or null when this deployment does not serve the operation at all. */
  const callIfServed = async (
    c: Caller,
    operationId: string,
    params: Record<string, string>,
    body: Rec | null,
    query?: Record<string, string>,
  ): Promise<HandlerOutput | null> => {
    const r = await c.dispatcher.dispatch({
      operationId,
      principal: c.principal,
      params,
      body,
      ...(query !== undefined ? { query } : {}),
      requestId: c.requestId,
      at: now(),
    });
    return r.kind === "not_served" ? null : r.output;
  };

  const read = async (c: Caller, entity: string, id: string): Promise<Rec | null> => {
    const out = await call(c, `${entity}.read`, { id }, null);
    if (out.kind === "json" && out.status === 404) return null;
    if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
    return out.body as Rec;
  };

  /** Every row of a list the caller may see, paged to the end, or a refusal past the ceiling. */
  const listAll = async (
    c: Caller,
    entity: string,
    query: Record<string, string>,
    computing: string,
    ceiling: number = BANK_READ_CEILING,
  ): Promise<Rec[]> => {
    const rows = await listAllIfServed(c, entity, query, computing, ceiling);
    if (rows === null) {
      throw new Answered(
        refuse(503, "bank_statements_unavailable", `this deployment does not serve ${entity}.list`),
      );
    }
    return rows;
  };

  /** `listAll`, or null when the entity is not served here (a manifest with no shares, ADR-0508). */
  const listAllIfServed = async (
    c: Caller,
    entity: string,
    query: Record<string, string>,
    computing: string,
    ceiling: number = BANK_READ_CEILING,
  ): Promise<Rec[] | null> => {
    const rows: Rec[] = [];
    let cursor: string | null = null;
    for (;;) {
      const out = await callIfServed(c, `${entity}.list`, {}, null, {
        ...query,
        limit: "500",
        ...(cursor !== null ? { cursor } : {}),
      });
      if (out === null) return null;
      if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
      const body = out.body as { data?: Rec[]; page?: { nextCursor?: string | null } };
      rows.push(...(body.data ?? []));
      if (rows.length > ceiling) {
        throw new Answered(
          refuse(
            422,
            "read_ceiling_exceeded",
            `more than ${ceiling.toString()} rows for ${computing}; narrow it rather than be answered from part of them`,
          ),
        );
      }
      cursor = body.page?.nextCursor ?? null;
      if (cursor === null) return rows;
    }
  };

  const guarded =
    (fn: Handler): Handler =>
    async (input) => {
      try {
        return await fn(input);
      } catch (err) {
        if (err instanceof Answered) return err.output;
        throw err;
      }
    };

  // ---- import ----------------------------------------------------------------------------------

  const ImportBody = z
    .object({
      bankAccountId: z.string().min(1).max(64),
      format: z.enum(BANK_STATEMENT_FORMATS),
      content: z.string().min(1),
      dryRun: z.boolean().default(false),
    })
    .strict();

  const normalIdentifier = (s: string) => s.replace(/\s+/g, "").toUpperCase();

  const importStatement: Handler = guarded(async ({ principal, parsedBody, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const body = ImportBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const account = await read(c, "bankAccount", body.data.bankAccountId);
    if (account === null)
      return refuse(404, "bank_account_unknown", "no bank account with that id is visible to you");
    let parsed;
    try {
      parsed = parseBankStatement(body.data.format, body.data.content);
    } catch (err) {
      if (err instanceof BankStatementUnreadable)
        return refuse(422, "bank_statement_unreadable", err.message);
      throw err;
    }
    const accountCurrency = (str(account, "currency") ?? "").toUpperCase();
    const known = str(account, "account_identifier");
    if (
      parsed.accountIdentifier !== null &&
      known !== null &&
      normalIdentifier(parsed.accountIdentifier) !== normalIdentifier(known)
    ) {
      return refuse(
        422,
        "bank_account_mismatch",
        "the statement names a different account from the one it is being imported into",
      );
    }
    const wrongCurrency = [
      parsed.currency,
      ...parsed.lines.map((l) => l.currency),
      ...parsed.balances.map((b) => b.currency),
    ].filter((x): x is string => x !== null && x.toUpperCase() !== accountCurrency);
    if (wrongCurrency.length > 0) {
      return refuse(
        422,
        "bank_statement_currency_mismatch",
        `the account is in ${accountCurrency} and the statement has lines in ${[...new Set(wrongCurrency)].join(", ")}`,
      );
    }
    const preview = (l: ParsedBankLine) => ({ ...l, currency: accountCurrency });
    if (body.data.dryRun) {
      return json(200, {
        dryRun: true,
        format: parsed.format,
        lines: parsed.lines.map(preview),
        balances: parsed.balances.map((b) => ({ ...b, currency: accountCurrency })),
        skippedNotBooked: parsed.skippedNotBooked,
        duplicatesInFile: parsed.duplicatesInFile,
      });
    }
    // What this account already holds over the file's dates. The unique index on (account, bank id)
    // is the guarantee on Postgres and answers a race; this read is what makes a re-import a no-op on
    // every store, and bounds itself to the statement's own date range rather than the account's life.
    const dates = parsed.lines.map((l) => l.bookingDate).sort();
    const held = new Set<string>();
    if (dates.length > 0) {
      const existing = await listAll(
        c,
        "bankStatementLine",
        {
          bank_account_id: body.data.bankAccountId,
          "booking_date[gte]": dates[0] ?? "",
          "booking_date[lte]": dates[dates.length - 1] ?? "",
        },
        "the account's lines over the statement's dates",
      );
      for (const e of existing) {
        const id = str(e, "external_id");
        if (id !== null) held.add(id);
      }
    }
    let imported = 0;
    let alreadyImported = 0;
    const refused: { externalId: string; error: string }[] = [];
    for (const l of parsed.lines) {
      if (held.has(l.externalId)) {
        alreadyImported += 1;
        continue;
      }
      const out = await call(
        c,
        "bankStatementLine.create",
        {},
        {
          bank_account_id: body.data.bankAccountId,
          external_id: l.externalId,
          booking_date: l.bookingDate,
          ...(l.valueDate !== null ? { value_date: l.valueDate } : {}),
          amount: l.amount,
          currency: accountCurrency,
          ...(l.description !== null ? { description: l.description } : {}),
          ...(l.counterparty !== null ? { counterparty: l.counterparty } : {}),
          ...(l.reference !== null ? { reference: l.reference } : {}),
        },
      );
      const r = refusalOf(out);
      if (r === null) imported += 1;
      else if (r.code === "unique_violation") alreadyImported += 1;
      else {
        // Refused before anything landed for a reason every line shares: answer the refusal itself.
        if (imported === 0 && alreadyImported === 0 && out.kind === "json" && out.status === 403)
          return out;
        refused.push({ externalId: l.externalId, error: r.code });
        // The caller lacks the grant, the tenant is read-only, or the audit cannot be written: the
        // same answer for every line, so stop rather than repeat it a few thousand times.
        if (out.kind === "json" && (out.status === 403 || out.status >= 500)) break;
      }
    }
    const statements = await recordBalances(
      c,
      body.data.bankAccountId,
      accountCurrency,
      parsed.format,
      parsed.balances,
    );
    return json(refused.length === 0 && statements.refused.length === 0 ? 200 : 207, {
      format: parsed.format,
      lines: parsed.lines.length,
      imported,
      alreadyImported,
      refused,
      skippedNotBooked: parsed.skippedNotBooked,
      duplicatesInFile: parsed.duplicatesInFile,
      statements,
    });
  });

  /**
   * Records each statement's stated balances (ADR-0594) as the caller, after the lines: a balance is
   * what the reconciliation compares the ledger with, and the lines are what explain a difference, so
   * a balance recorded without its lines would read as money missing from the ledger. A statement
   * already recorded (by reference, per account) is left alone, which makes a re-import write nothing.
   * A manifest that declares no `BankStatementBalance` records none, and says so.
   */
  const recordBalances = async (
    c: Caller,
    bankAccountId: string,
    currency: string,
    format: string,
    balances: readonly ParsedStatementBalance[],
  ): Promise<{
    readonly stated: number;
    readonly recorded: number;
    readonly alreadyRecorded: number;
    readonly refused: readonly { statementReference: string; error: string }[];
    readonly served: boolean;
    readonly notAddingUp: readonly string[];
  }> => {
    const notAddingUp = balances.filter((b) => b.addsUp === false).map((b) => b.statementReference);
    if (balances.length === 0) {
      return { stated: 0, recorded: 0, alreadyRecorded: 0, refused: [], served: true, notAddingUp };
    }
    const existing = await listAllIfServed(
      c,
      "bankStatementBalance",
      { bank_account_id: bankAccountId },
      "the account's recorded statements",
    );
    if (existing === null) {
      return {
        stated: balances.length,
        recorded: 0,
        alreadyRecorded: 0,
        refused: [],
        served: false,
        notAddingUp,
      };
    }
    const held = new Set(
      existing.map((e) => str(e, "statement_reference")).filter((x): x is string => x !== null),
    );
    let recorded = 0;
    let alreadyRecorded = 0;
    const refused: { statementReference: string; error: string }[] = [];
    for (const b of balances) {
      if (held.has(b.statementReference)) {
        alreadyRecorded += 1;
        continue;
      }
      const row: Rec = {
        bank_account_id: bankAccountId,
        statement_reference: b.statementReference,
        file_format: format === "mt940" ? "mt940" : "camt053",
        ...(b.openingDate !== null ? { opening_date: b.openingDate } : {}),
        ...(b.openingBalance !== null ? { opening_balance: b.openingBalance } : {}),
        closing_date: b.closingDate,
        closing_balance: b.closingBalance,
        currency,
        ...(b.addsUp !== null ? { lines_add_up: b.addsUp } : {}),
      };
      let out = await call(
        c,
        "bankStatementBalance.create",
        {},
        b.openingBasis !== null ? { ...row, opening_balance_basis: b.openingBasis } : row,
      );
      // A tenant's own design extending an older pack may not declare the basis (ADR-0624); the
      // statement is recorded without it rather than refused, and its continuity is then read with
      // the one-day tolerance an unrecorded basis always had.
      if (b.openingBasis !== null && refusalOf(out)?.code === "field_not_declared") {
        out = await call(c, "bankStatementBalance.create", {}, row);
      }
      const r = refusalOf(out);
      if (r === null) {
        recorded += 1;
        held.add(b.statementReference);
      } else if (r.code === "unique_violation") alreadyRecorded += 1;
      else refused.push({ statementReference: b.statementReference, error: r.code });
    }
    return {
      stated: balances.length,
      recorded,
      alreadyRecorded,
      refused,
      served: true,
      notAddingUp,
    };
  };

  // ---- what a line already holds ---------------------------------------------------------------

  const HOLDING = BANK_LINE_HOLDING_STATES as readonly string[];
  const holds = (p: Rec) => HOLDING.includes(str(p, "state") ?? "");

  /**
   * One thing holding part of a line: a payment naming it by its own reference, which holds the
   * payment's net cash less what its shares hold elsewhere, or a payment's share of it (ADR-0508),
   * which holds the share's amount.
   */
  interface Holder {
    readonly payment: Rec;
    readonly recorded: bigint;
    readonly shareId: string | null;
  }

  interface LineStanding {
    readonly magnitude: bigint;
    readonly inbound: boolean;
    readonly holders: readonly Holder[];
    readonly allocated: bigint;
    readonly remaining: bigint;
  }

  const standingOf = (line: Rec, holders: readonly Holder[]): LineStanding => {
    const amount = cents(line["amount"]) ?? 0n;
    const magnitude = amount < 0n ? -amount : amount;
    const held = holders.filter((h) => holds(h.payment));
    const allocated = held.reduce((s, h) => s + h.recorded, 0n);
    return {
      magnitude,
      inbound: amount > 0n,
      holders: held,
      allocated,
      remaining: magnitude > allocated ? magnitude - allocated : 0n,
    };
  };

  const statusOf = (st: LineStanding): "matched" | "partial" | "unmatched" =>
    st.magnitude > 0n && st.remaining === 0n
      ? "matched"
      : st.allocated > 0n
        ? "partial"
        : "unmatched";

  const paymentSummary = (p: Rec) => ({
    id: p["id"],
    paymentNumber: p["payment_number"] ?? null,
    state: p["state"] ?? null,
    amount: p["amount"] ?? null,
    fee: p[PAYMENT_FEE_FIELD] ?? null,
    invoiceId: p["invoice_id"] ?? null,
    billId: p["bill_id"] ?? null,
  });

  const holderSummary = (h: Holder) => ({
    ...paymentSummary(h.payment),
    recorded: renderCents(h.recorded),
    shareId: h.shareId,
  });

  /** A chunked `[in]` read: ids a hundred at a time, so a long statement does not build one huge URL. */
  const listIn = async (
    c: Caller,
    entity: string,
    field: string,
    ids: readonly string[],
    computing: string,
  ): Promise<Rec[] | null> => {
    const out: Rec[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const rows = await listAllIfServed(
        c,
        entity,
        { [`${field}[in]`]: ids.slice(i, i + 100).join(",") },
        computing,
      );
      if (rows === null) return null;
      out.push(...rows);
    }
    return out;
  };

  /** What each payment's shares hold, summed by payment (ADR-0508). Empty where shares are not served. */
  const shareTotalsOf = async (
    c: Caller,
    paymentIds: readonly string[],
  ): Promise<Map<string, { total: bigint; lines: Set<string> }>> => {
    const totals = new Map<string, { total: bigint; lines: Set<string> }>();
    if (paymentIds.length === 0) return totals;
    const shares = await listIn(
      c,
      "paymentBankLine",
      "payment_id",
      paymentIds,
      "the bank line shares of payments",
    );
    for (const sh of shares ?? []) {
      const pid = str(sh, "payment_id");
      const a = cents(sh["amount"]);
      if (pid === null || a === null || a <= 0n) continue;
      const was = totals.get(pid) ?? { total: 0n, lines: new Set<string>() };
      was.total += a;
      const l = str(sh, "bank_statement_line_id");
      if (l !== null) was.lines.add(l);
      totals.set(pid, was);
    }
    return totals;
  };

  /** Everything that holds part of each of these lines: payments naming them and payments' shares of them. */
  const holdersOf = async (
    c: Caller,
    lineIds: readonly string[],
  ): Promise<Map<string, Holder[]>> => {
    const byLine = new Map<string, Holder[]>();
    const push = (lineId: string, h: Holder) =>
      byLine.set(lineId, [...(byLine.get(lineId) ?? []), h]);
    if (lineIds.length === 0) return byLine;
    const primaries =
      (await listIn(
        c,
        "payment",
        "bank_statement_line_id",
        lineIds,
        "the payments recording statement lines",
      )) ?? [];
    const shares =
      (await listIn(
        c,
        "paymentBankLine",
        "bank_statement_line_id",
        lineIds,
        "the bank line shares of statement lines",
      )) ?? [];
    const totals = await shareTotalsOf(
      c,
      primaries.map((p) => str(p, "id")).filter((x): x is string => x !== null),
    );
    for (const p of primaries) {
      const lineId = str(p, "bank_statement_line_id");
      const id = str(p, "id");
      if (lineId === null || id === null) continue;
      const net = paymentNetCents(p) ?? 0n;
      const own = net - (totals.get(id)?.total ?? 0n);
      push(lineId, { payment: p, recorded: own > 0n ? own : 0n, shareId: null });
    }
    const known = new Map(primaries.map((p) => [String(p["id"]), p] as const));
    for (const sh of shares) {
      const lineId = str(sh, "bank_statement_line_id");
      const pid = str(sh, "payment_id");
      const a = cents(sh["amount"]);
      if (lineId === null || pid === null || a === null || a <= 0n) continue;
      let payment = known.get(pid);
      if (payment === undefined) {
        const read1 = await read(c, "payment", pid);
        if (read1 === null) continue;
        payment = read1;
        known.set(pid, read1);
      }
      push(lineId, { payment, recorded: a, shareId: str(sh, "id") });
    }
    return byLine;
  };

  const holdersOfLine = async (c: Caller, lineId: string): Promise<Holder[]> =>
    (await holdersOf(c, [lineId])).get(lineId) ?? [];

  // ---- reconciliation view ---------------------------------------------------------------------

  const reconciliation: Handler = guarded(async ({ principal, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const accountId = request.query["bankAccountId"];
    const status = request.query["status"] ?? "all";
    if (typeof accountId !== "string" || accountId.length === 0) {
      return refuse(400, "invalid_request", "bankAccountId is required");
    }
    if (status !== "all" && status !== "matched" && status !== "unmatched") {
      return refuse(400, "invalid_request", "status is one of all, matched, unmatched");
    }
    const lines = await listAll(
      c,
      "bankStatementLine",
      { bank_account_id: accountId },
      "the account's statement lines",
    );
    const ids = lines.map((l) => str(l, "id")).filter((x): x is string => x !== null);
    const byLine = await holdersOf(c, ids);
    const all = lines.map((l): Rec & { readonly matchStatus: string } => {
      const st = standingOf(l, byLine.get(String(l["id"])) ?? []);
      return {
        ...l,
        matchStatus: statusOf(st),
        allocated: renderCents(st.allocated),
        remaining: renderCents(st.remaining),
        matchedPayments: st.holders.map(holderSummary),
      };
    });
    // "unmatched" is every line with something left to record, partly matched ones included.
    const rows = all
      .filter((r) => status === "all" || (status === "matched") === (r.matchStatus === "matched"))
      .sort((a, b) => (str(b, "booking_date") ?? "").localeCompare(str(a, "booking_date") ?? ""));
    return json(200, {
      data: rows,
      totals: {
        lines: lines.length,
        matched: all.filter((r) => r.matchStatus === "matched").length,
        partial: all.filter((r) => r.matchStatus === "partial").length,
      },
    });
  });

  // ---- the bank account's ledger balance against its statement (ADR-0594) ---------------------

  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
  /** The entry states whose lines are in an account's balance: a reversed entry stands beside its reversal. */
  const STANDING_ENTRY_STATES = new Set(["posted", "reversed"]);

  /**
   * Reads the entries, {@link BANK_LEDGER_ENTRY_BATCH} at a time, as the caller: one
   * `journalEntry.list?id[in]=…` per batch (ADR-0599), where it used to be one read per entry.
   *
   * An id a batch does not answer for is then read on its own, and that is what keeps the batch
   * honest rather than merely faster. A list answers with the rows the caller may see and drops the
   * rest — a record-level `list` policy withholds a row where `read` refuses it — so an entry silently
   * missing from a batch would leave its lines out of the ledger balance and the comparison would be
   * answered from part of the ledger. Read alone, a withheld entry is a refusal passed back as it was
   * answered, and one that is genuinely gone is skipped as it was before.
   */
  const entriesById = async (c: Caller, ids: readonly string[]): Promise<Map<string, Rec>> => {
    const out = new Map<string, Rec>();
    for (let i = 0; i < ids.length; i += BANK_LEDGER_ENTRY_BATCH) {
      const batch = ids.slice(i, i + BANK_LEDGER_ENTRY_BATCH);
      const rows = await listAll(
        c,
        "journalEntry",
        { "id[in]": batch.join(",") },
        "a batch of journal entries",
        BANK_LEDGER_ENTRY_BATCH,
      );
      const wanted = new Set(batch);
      for (const row of rows) {
        const id = str(row, "id");
        if (id !== null && wanted.has(id)) out.set(id, row);
      }
      for (const id of batch) {
        if (out.has(id)) continue;
        const row = await read(c, "journalEntry", id);
        if (row !== null) out.set(id, row);
      }
    }
    return out;
  };

  interface CauseItem {
    readonly amount: bigint;
    readonly item: Rec;
  }
  const cause = (items: readonly CauseItem[], render: (u: bigint) => string) => {
    const sorted = [...items].sort((a, b) => {
      const x = a.amount < 0n ? -a.amount : a.amount;
      const y = b.amount < 0n ? -b.amount : b.amount;
      return x === y ? 0 : x > y ? -1 : 1;
    });
    return {
      total: render(items.reduce((sum, i) => sum + i.amount, 0n)),
      count: items.length,
      items: sorted
        .slice(0, BANK_LEDGER_CAUSE_ITEM_LIMIT)
        .map((i) => ({ ...i.item, amount: render(i.amount) })),
    };
  };

  /** A payment's number keyed to what is known about it. */
  type PaymentIndex<T> = ReadonlyMap<string, T>;

  /**
   * The payment an entry belongs to. A payment's postings are numbered after it —
   * `PAY-2026-00001-SETTLE`, `-BANK`, `-BANK-2`, `-SETTLE-REFUND` — so an entry is a payment's when a
   * dash-delimited prefix of its number is one in `index`.
   */
  const paymentNamedBy = <T>(entryNumber: string, index: PaymentIndex<T>): string | null => {
    let candidate = entryNumber;
    for (;;) {
      if (index.has(candidate)) return candidate;
      const cut = candidate.lastIndexOf("-");
      if (cut <= 0) return null;
      candidate = candidate.slice(0, cut);
    }
  };

  interface OtherAccountRef {
    readonly bankAccountId: string;
    readonly bankAccountName: string | null;
  }

  /**
   * Payments that record a line of another bank account sharing this one's ledger account
   * (ADR-0599), keyed by the number their postings carry, and the accounts whose lines could not be
   * read in full. An account with more lines than a route reads is named rather than refusing this
   * account's reconciliation over somebody else's history.
   */
  const otherAccountPayments = async (
    c: Caller,
    accountId: string,
    ledgerAccountId: string,
  ): Promise<{
    readonly payments: Map<string, OtherAccountRef>;
    readonly unread: OtherAccountRef[];
  }> => {
    const payments = new Map<string, OtherAccountRef>();
    const unread: OtherAccountRef[] = [];
    const sharing = (
      await listAll(
        c,
        "bankAccount",
        { ledger_account_id: ledgerAccountId },
        "the bank accounts sharing this ledger account",
      )
    ).filter((a) => str(a, "id") !== accountId && str(a, "ledger_account_id") === ledgerAccountId);
    for (const other of sharing) {
      const ref = { bankAccountId: String(other["id"]), bankAccountName: str(other, "name") };
      let lines: Rec[];
      try {
        lines = await listAll(
          c,
          "bankStatementLine",
          { bank_account_id: ref.bankAccountId },
          "another bank account's statement lines",
        );
      } catch (err) {
        const out = err instanceof Answered ? err.output : null;
        const code =
          out !== null && out.kind === "json" ? (out.body as { error?: unknown }).error : null;
        if (code !== "read_ceiling_exceeded") throw err;
        unread.push(ref);
        continue;
      }
      const byLine = await holdersOf(
        c,
        lines.map((l) => str(l, "id")).filter((x): x is string => x !== null),
      );
      for (const holders of byLine.values()) {
        for (const h of holders) {
          const number = str(h.payment, "payment_number") ?? str(h.payment, "id");
          if (number !== null && !payments.has(number)) payments.set(number, ref);
        }
      }
    }
    return { payments, unread };
  };

  /**
   * Where a posting no line of this account explains came from (ADR-0599), so a person reading a
   * long list is told what kind of thing to look for: another bank account's cash posted to the same
   * ledger account, a payment that records no statement line, a hand journal, or the document or job
   * that posted it (`JournalEntry.source`).
   */
  const ledgerWithoutLineGroup = (
    source: string | null,
    otherAccount: boolean,
    someUnread: boolean,
  ): string => {
    if (otherAccount) return "other_bank_account";
    if (source === "payment") return someUnread ? "payment_unattributed" : "payment_without_line";
    if (source === null || source === "manual") return "manual_journal";
    return source;
  };

  /** The postings without a line summed per group, and per other bank account. */
  const groupBySource = (items: readonly CauseItem[], render: (u: bigint) => string) => {
    const groups = new Map<
      string,
      {
        group: string;
        bankAccountId: string | null;
        bankAccountName: string | null;
        total: bigint;
        count: number;
      }
    >();
    for (const i of items) {
      const group = typeof i.item["group"] === "string" ? i.item["group"] : "manual_journal";
      const bankAccountId =
        typeof i.item["bankAccountId"] === "string" ? i.item["bankAccountId"] : null;
      const key = `${group}\u0000${bankAccountId ?? ""}`;
      const was = groups.get(key) ?? {
        group,
        bankAccountId,
        bankAccountName:
          typeof i.item["bankAccountName"] === "string" ? i.item["bankAccountName"] : null,
        total: 0n,
        count: 0,
      };
      was.total += i.amount;
      was.count += 1;
      groups.set(key, was);
    }
    return [...groups.values()]
      .sort((a, b) => {
        const x = a.total < 0n ? -a.total : a.total;
        const y = b.total < 0n ? -b.total : b.total;
        return x === y ? a.group.localeCompare(b.group) : x > y ? -1 : 1;
      })
      .map((g) => ({ ...g, total: render(g.total) }));
  };

  /** A recorded statement as a link of the account's chain, or null when it carries no closing figure. */
  const statementLinkOf = (st: Rec): StatementLink | null => {
    const id = str(st, "id");
    const closingDate = str(st, "closing_date");
    const closingUnits = cents(st["closing_balance"]);
    if (id === null || closingDate === null || closingUnits === null) return null;
    const openingUnits =
      st["opening_balance"] === null || st["opening_balance"] === undefined
        ? null
        : cents(st["opening_balance"]);
    return {
      id,
      reference: str(st, "statement_reference"),
      openingDate: str(st, "opening_date"),
      openingBasis:
        st["opening_balance_basis"] === "opening_day" ||
        st["opening_balance_basis"] === "previous_closing"
          ? st["opening_balance_basis"]
          : null,
      openingUnits,
      closingDate,
      closingUnits,
      createdAt: str(st, "created_at"),
    };
  };

  /**
   * The bank account's ledger balance against the closing balance its latest statement (on or before
   * `asOf`) states, on that statement's closing date, with the likely causes of a difference:
   *
   * - statement lines booked by then whose cash no completed payment has put in the ledger
   *   (`unmatched`, or `awaiting_completion` when only a draft or pending payment holds it);
   * - cash in the ledger by then that no statement line explains: a posting to the account not made
   *   by a payment recording one of this account's lines (a payment with no line, a manual entry);
   * - and the two timing differences: a payment whose line is in the statement and whose posting is
   *   dated after it, and the reverse.
   *
   * What the causes do not explain is reported as `unexplained`: typically the balance the account
   * held before its first imported statement, which the ledger never had. Read-only, and read as the
   * caller, so a person who may not read the journal is refused, as they would be reading it by hand.
   *
   * Compared in the account's own currency. When that is the functional currency the ledger balance
   * is ADR-0467's: transaction amounts for lines in it and functional amounts for any other. When it
   * is another currency, only lines in that currency are summed, at their transaction amounts — a
   * foreign account's balance is its foreign amount — and lines in any other currency are listed.
   */
  const ledgerReconciliation: Handler = guarded(async ({ principal, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const accountId = request.query["bankAccountId"];
    const asOf = request.query["asOf"];
    const statementId = request.query["statementId"];
    if (typeof accountId !== "string" || accountId.length === 0) {
      return refuse(400, "invalid_request", "bankAccountId is required");
    }
    if (asOf !== undefined && (typeof asOf !== "string" || !ISO_DATE.test(asOf))) {
      return refuse(400, "invalid_request", "asOf is a YYYY-MM-DD date");
    }
    if (
      statementId !== undefined &&
      (typeof statementId !== "string" || statementId.length === 0)
    ) {
      return refuse(400, "invalid_request", "statementId names one recorded statement");
    }
    if (asOf !== undefined && statementId !== undefined) {
      // Two ways of naming one statement that can disagree; answering one of them would compare
      // against a statement the caller did not ask for.
      return refuse(
        400,
        "invalid_request",
        "name the statement by statementId or by asOf, not both",
      );
    }
    const account = await read(c, "bankAccount", accountId);
    if (account === null)
      return refuse(404, "bank_account_unknown", "no bank account with that id is visible to you");
    const currency = (str(account, "currency") ?? "").toUpperCase();
    const minor = currencyMinorUnits(currency);
    const render = (u: bigint) => renderMoney(u, minor);
    let functional: string | null = null;
    if (wiring.settings !== undefined) {
      try {
        functional = functionalCurrencyOf(await wiring.settings.get(c.tenantId));
      } catch {
        return refuse(
          503,
          "bank_statements_unavailable",
          "this workspace's settings could not be read, so its functional currency is unknown",
        );
      }
    }
    const comparedIn =
      functional === null || functional === currency ? "functional" : "transaction";
    const base = {
      bankAccount: { id: accountId, name: account["name"] ?? null, currency },
      currency,
      functionalCurrency: functional,
      comparedIn,
    };

    // The statement: the one named, or the latest closing balance on or before `asOf`.
    const statements =
      (
        await listAllIfServed(
          c,
          "bankStatementBalance",
          { bank_account_id: accountId },
          "the account's statements",
        )
      )?.filter(isClosingBalance) ?? null;
    let statement: Rec | null;
    if (typeof statementId === "string") {
      statement = (statements ?? []).find((st) => str(st, "id") === statementId) ?? null;
      if (statement === null) {
        return refuse(
          404,
          "bank_statement_unknown",
          "no recorded statement of this bank account with that id is visible to you",
        );
      }
    } else {
      const eligible = (statements ?? [])
        .filter((st) => {
          const d = str(st, "closing_date");
          return d !== null && (typeof asOf !== "string" || d <= asOf);
        })
        .sort((a, b) => {
          const d = (str(b, "closing_date") ?? "").localeCompare(str(a, "closing_date") ?? "");
          return d !== 0
            ? d
            : (str(b, "created_at") ?? "").localeCompare(str(a, "created_at") ?? "");
        });
      statement = eligible[0] ?? null;
    }
    const statementView =
      statement === null
        ? null
        : {
            id: statement["id"],
            reference: statement["statement_reference"] ?? null,
            openingDate: statement["opening_date"] ?? null,
            openingBalance: statement["opening_balance"] ?? null,
            closingDate: statement["closing_date"],
            closingBalance: statement["closing_balance"],
            linesAddUp: statement["lines_add_up"] ?? null,
          };
    const ledgerAccountId = str(account, "ledger_account_id");
    if (ledgerAccountId === null) {
      return json(200, {
        ...base,
        status: "no_ledger_account",
        statement: statementView,
        detail:
          "this bank account names no ledger account, so its cash is posted to the workspace's cash account " +
          "beside every other bank's; set the bank account's ledger account to compare it with its statement",
      });
    }
    const ledgerAccount = await read(c, "ledgerAccount", ledgerAccountId);
    const ledgerView = {
      id: ledgerAccountId,
      code: ledgerAccount?.["account_code"] ?? null,
      name: ledgerAccount?.["name"] ?? null,
    };
    if (statement === null) {
      return json(200, {
        ...base,
        status: "no_statement_balance",
        ledgerAccount: ledgerView,
        statement: null,
        statementsServed: statements !== null,
        detail:
          typeof asOf === "string"
            ? `no statement for this account states a closing balance on or before ${asOf}`
            : "no statement for this account states a closing balance; import a CAMT.053 or MT940 file, which states one",
      });
    }
    const closingDate = String(statement["closing_date"]);
    const statementUnits = cents(statement["closing_balance"]) ?? 0n;

    // The ledger: every line on the account, with its entry's state and date.
    const lines = await listAll(
      c,
      "journalLine",
      { ledger_account_id: ledgerAccountId },
      "the journal lines on the bank account's ledger account",
      BANK_LEDGER_LINE_CEILING,
    );
    const entryIds = [
      ...new Set(
        lines.map((l) => str(l, "journal_entry_id")).filter((x): x is string => x !== null),
      ),
    ];
    const entries = await entriesById(c, entryIds);

    // The statement lines, and the payments that record any of them.
    const bankLines = await listAll(
      c,
      "bankStatementLine",
      { bank_account_id: accountId },
      "the account's statement lines",
    );
    const byLine = await holdersOf(
      c,
      bankLines.map((l) => str(l, "id")).filter((x): x is string => x !== null),
    );
    /** Payment number → whether any line of this account it records is booked on or before the statement. */
    const paymentLines = new Map<string, { inStatement: boolean; payment: Rec }>();
    for (const l of bankLines) {
      const booked = (str(l, "booking_date") ?? "") <= closingDate;
      for (const h of byLine.get(String(l["id"])) ?? []) {
        // Numbered as the settlement posting numbers its entries: by the payment's number, or by its
        // id where the workspace allocates no payment numbers.
        const number = str(h.payment, "payment_number") ?? str(h.payment, "id");
        if (number === null) continue;
        const was = paymentLines.get(number);
        paymentLines.set(number, {
          inStatement: (was?.inStatement ?? false) || booked,
          payment: h.payment,
        });
      }
    }
    const paymentOf = (entryNumber: string): string | null =>
      paymentNamedBy(entryNumber, paymentLines);

    let ledgerUnits = 0n;
    const withoutLine: CauseItem[] = [];
    const postedAfter = new Map<string, bigint>();
    const postedBefore: CauseItem[] = [];
    const otherCurrency: CauseItem[] = [];
    for (const l of lines) {
      const entryId = str(l, "journal_entry_id");
      const entry = entryId === null ? undefined : entries.get(entryId);
      if (entry === undefined || !STANDING_ENTRY_STATES.has(str(entry, "state") ?? "")) continue;
      const lineCurrency = (str(l, "currency") ?? currency).toUpperCase();
      const d = cents(l["debit"]) ?? 0n;
      const cr = cents(l["credit"]) ?? 0n;
      const fd = cents(l["functional_debit"]) ?? 0n;
      const fc = cents(l["functional_credit"]) ?? 0n;
      const entryNumber = str(entry, "entry_number") ?? "";
      const entryDate = str(entry, "entry_date") ?? "";
      let units: bigint;
      if (comparedIn === "functional") {
        units = lineCurrency === currency ? d - cr : fd - fc;
      } else if (lineCurrency === currency) {
        units = d - cr;
      } else {
        if (entryDate <= closingDate) {
          otherCurrency.push({
            amount: fd - fc,
            item: {
              entryNumber,
              entryDate,
              currency: lineCurrency,
              description: l["description"] ?? null,
            },
          });
        }
        continue;
      }
      const payment = paymentOf(entryNumber);
      const linked = payment === null ? undefined : paymentLines.get(payment);
      if (entryDate > closingDate) {
        if (linked?.inStatement === true && payment !== null) {
          postedAfter.set(payment, (postedAfter.get(payment) ?? 0n) + units);
        }
        continue;
      }
      ledgerUnits += units;
      if (linked === undefined) {
        withoutLine.push({
          amount: -units,
          item: {
            entryNumber,
            entryDate,
            source: entry["source"] ?? null,
            kind: entry["source"] === "payment" ? "payment_without_line" : "entry_without_line",
            description: l["description"] ?? null,
          },
        });
      } else if (!linked.inStatement) {
        postedBefore.push({
          amount: -units,
          item: { entryNumber, entryDate, paymentNumber: payment },
        });
      }
    }

    const notInLedger: CauseItem[] = [];
    for (const l of bankLines) {
      if ((str(l, "booking_date") ?? "") > closingDate) continue;
      const amount = cents(l["amount"]) ?? 0n;
      const magnitude = amount < 0n ? -amount : amount;
      const holders = (byLine.get(String(l["id"])) ?? []).filter((h) => holds(h.payment));
      const posted = holders
        .filter((h) => str(h.payment, "state") === "completed")
        .reduce((sum, h) => sum + h.recorded, 0n);
      const missing = magnitude > posted ? magnitude - posted : 0n;
      if (missing === 0n) continue;
      notInLedger.push({
        amount: amount < 0n ? -missing : missing,
        item: {
          lineId: l["id"],
          bookingDate: l["booking_date"] ?? null,
          reference: l["reference"] ?? null,
          description: l["description"] ?? null,
          kind: holders.length === 0 ? "unmatched" : "awaiting_completion",
        },
      });
    }
    const after: CauseItem[] = [...postedAfter.entries()]
      .filter(([, u]) => u !== 0n)
      .map(([paymentNumber, u]) => ({ amount: u, item: { paymentNumber } }));

    // Where each posting with no line came from (ADR-0599). The other bank accounts whose cash goes
    // to the same ledger account are read only when a payment's posting is among them, so the
    // ordinary account — its own ledger account, no stray payment — pays for no extra read.
    const otherAccounts = withoutLine.some((w) => w.item["source"] === "payment")
      ? await otherAccountPayments(c, accountId, ledgerAccountId)
      : { payments: new Map<string, OtherAccountRef>(), unread: [] as OtherAccountRef[] };
    for (const w of withoutLine) {
      const entryNumber = String(w.item["entryNumber"] ?? "");
      const other =
        otherAccounts.payments.size === 0
          ? null
          : paymentNamedBy(entryNumber, otherAccounts.payments);
      const otherAccount = other === null ? undefined : otherAccounts.payments.get(other);
      const source = typeof w.item["source"] === "string" ? w.item["source"] : null;
      Object.assign(w.item, {
        group: ledgerWithoutLineGroup(
          source,
          otherAccount !== undefined,
          otherAccounts.unread.length > 0,
        ),
        ...(otherAccount !== undefined
          ? {
              bankAccountId: otherAccount.bankAccountId,
              bankAccountName: otherAccount.bankAccountName,
            }
          : {}),
      });
    }

    // The statement history up to this statement, and every hole in it (ADR-0599).
    const chain = statementChain(
      (statements ?? [])
        .map(statementLinkOf)
        .filter((st): st is StatementLink => st !== null)
        .filter((st) => st.closingDate <= closingDate),
    );
    const gaps: CauseItem[] = [];
    for (const link of chain) {
      if (link.continuity !== "balance_break" && link.continuity !== "date_gap") continue;
      const inGap = withoutLine.filter((w) =>
        inUncoveredDays(link, String(w.item["entryDate"] ?? "")),
      );
      const inGapUnits = inGap.reduce((sum, w) => sum + w.amount, 0n);
      // A date gap with nothing in the ledger dated inside it is most often a weekend between two
      // daily statements: the balances chain and no posting waits for a line, so it explains nothing.
      if (link.continuity === "date_gap" && inGap.length === 0) continue;
      gaps.push({
        amount: link.breakUnits ?? inGapUnits,
        item: {
          kind: link.continuity,
          previousStatementId: link.previous?.id ?? null,
          previousReference: link.previous?.reference ?? null,
          previousClosingDate: link.previous?.closingDate ?? null,
          previousClosingBalance:
            link.previous === null ? null : render(link.previous.closingUnits),
          statementId: link.statement.id,
          reference: link.statement.reference,
          openingDate: link.statement.openingDate,
          openingBalance:
            link.statement.openingUnits === null ? null : render(link.statement.openingUnits),
          uncoveredDays: link.uncoveredDays,
          uncoveredFrom: link.uncoveredFrom,
          uncoveredTo: link.uncoveredTo,
          postingsWithoutLineInGap: inGap.length,
          postingsWithoutLineInGapTotal: render(inGapUnits),
        },
      });
    }

    const difference = statementUnits - ledgerUnits;
    const explained =
      notInLedger.reduce((s2, i) => s2 + i.amount, 0n) +
      withoutLine.reduce((s2, i) => s2 + i.amount, 0n) +
      after.reduce((s2, i) => s2 + i.amount, 0n) +
      postedBefore.reduce((s2, i) => s2 + i.amount, 0n);
    return json(200, {
      ...base,
      status: difference === 0n ? "agrees" : "differs",
      ledgerAccount: ledgerView,
      statement: statementView,
      asOf: closingDate,
      statementBalance: render(statementUnits),
      ledgerBalance: render(ledgerUnits),
      difference: render(difference),
      causes: {
        linesNotInLedger: cause(notInLedger, render),
        ledgerWithoutLine: {
          ...cause(withoutLine, render),
          bySource: groupBySource(withoutLine, render),
          // Bank accounts sharing this ledger account whose lines were too many to read, so a payment
          // posting may be theirs and is grouped `payment_unattributed` rather than called one with no line.
          otherAccountsUnread: otherAccounts.unread,
        },
        postedAfterStatementDate: cause(after, render),
        postedBeforeStatementLine: cause(postedBefore, render),
        otherCurrencyLines: cause(otherCurrency, (u) =>
          renderMoney(u, functional === null ? undefined : currencyMinorUnits(functional)),
        ),
        // Not summed into `explained`: a missing statement's lines that the ledger holds are already
        // counted as postings without a line, so adding the gap too would count that money twice.
        // It says why those postings have no line, and how much moved that no imported line carries.
        statementGaps: cause(gaps, render),
      },
      explained: render(explained),
      unexplained: render(difference - explained),
    });
  });

  /**
   * The statements recorded for one bank account (ADR-0599), newest first, each with how it chains to
   * the one before it — so a person can pick which statement to compare the ledger against, and see
   * where the history has a hole before they do. Read as the caller, like every bank route; a
   * deployment whose manifest declares no `BankStatementBalance` answers an empty list and says so.
   *
   * **Paged** (ADR-0624, closing ADR-0599's open question): `?limit=` (1..200, default 50) and the
   * `page.nextCursor` the previous page answered as `?cursor=`. It read every statement of the account
   * before, up to the route's read ceiling, so an account with years of daily statements was refused
   * outright. The order is the list view's (closing date, then opening date, newest first), and a
   * page's oldest statement is chained to the one after the page — read as a one-row second call — so
   * its continuity is the same answer it would have had in one long list rather than `first`.
   */
  const statementList: Handler = guarded(async ({ principal, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const accountId = request.query["bankAccountId"];
    if (typeof accountId !== "string" || accountId.length === 0) {
      return refuse(400, "invalid_request", "bankAccountId is required");
    }
    const limitRaw = request.query["limit"];
    let limit = BANK_STATEMENT_PAGE_DEFAULT;
    if (limitRaw !== undefined) {
      const parsed =
        typeof limitRaw === "string" && /^\d{1,4}$/.test(limitRaw) ? Number(limitRaw) : NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > BANK_STATEMENT_PAGE_MAX) {
        return refuse(
          400,
          "invalid_request",
          `limit must be a whole number from 1 to ${BANK_STATEMENT_PAGE_MAX.toString()}`,
        );
      }
      limit = parsed;
    }
    const cursorRaw = request.query["cursor"];
    const cursor = typeof cursorRaw === "string" && cursorRaw.length > 0 ? cursorRaw : null;
    const account = await read(c, "bankAccount", accountId);
    if (account === null)
      return refuse(404, "bank_account_unknown", "no bank account with that id is visible to you");
    const currency = (str(account, "currency") ?? "").toUpperCase();
    const render = (u: bigint) => renderMoney(u, currencyMinorUnits(currency));
    const bankAccount = { id: accountId, name: account["name"] ?? null, currency };
    const pageOut = await callIfServed(c, "bankStatementBalance.list", {}, null, {
      bank_account_id: accountId,
      limit: String(limit),
      ...(cursor !== null ? { cursor } : {}),
    });
    if (pageOut === null) {
      return json(200, {
        bankAccount,
        served: false,
        data: [],
        interimReadings: [],
        page: { limit, nextCursor: null },
      });
    }
    // A refused page — a cursor not issued for this request, say — is the list's own answer.
    if (pageOut.kind !== "json" || pageOut.status >= 400) return pageOut;
    const body = pageOut.body as { data?: Rec[]; page?: { nextCursor?: string | null } };
    const pageRows = body.data ?? [];
    const nextCursor = body.page?.nextCursor ?? null;
    // A page holds closing balances and, since ADR-0619, a bank feed's interim readings, which are
    // kept out of the chain (`isClosingBalance`). Dropping them can leave a page short while
    // `nextCursor` is set, which is the list contract's own rule: the walk ends at a null cursor.
    const rows = pageRows.filter(isClosingBalance);
    const interim = pageRows
      .filter((r) => !isClosingBalance(r))
      .sort((x, y) => {
        const d = (str(y, "closing_date") ?? "").localeCompare(str(x, "closing_date") ?? "");
        return d !== 0 ? d : (str(y, "created_at") ?? "").localeCompare(str(x, "created_at") ?? "");
      })
      .slice(0, INTERIM_READINGS_SHOWN)
      .map((r) => {
        const units = cents(r["closing_balance"]);
        return {
          id: String(r["id"]),
          balanceType: r["balance_type"],
          date: str(r, "closing_date"),
          balance: units === null ? null : render(units),
        };
      });
    // The closing statement just older than this page, which its oldest statement chains to. Read a
    // few rows so an interim reading in between does not stand in for it.
    let older: Rec | null = null;
    if (nextCursor !== null && rows.length > 0) {
      const olderOut = await call(c, "bankStatementBalance.list", {}, null, {
        bank_account_id: accountId,
        limit: String(OLDER_STATEMENT_PROBE),
        cursor: nextCursor,
      });
      if (olderOut.kind !== "json" || olderOut.status >= 400) throw new Answered(olderOut);
      older = ((olderOut.body as { data?: Rec[] }).data ?? []).find(isClosingBalance) ?? null;
    }
    const links = [...rows, ...(older !== null ? [older] : [])]
      .map(statementLinkOf)
      .filter((st): st is StatementLink => st !== null);
    const chain = new Map(statementChain(links).map((link) => [link.statement.id, link] as const));
    return json(200, {
      bankAccount,
      served: true,
      data: rows.flatMap((row) => {
        const link = chain.get(String(row["id"]));
        if (link === undefined) return [];
        return [
          {
            id: link.statement.id,
            reference: link.statement.reference,
            fileFormat: row["file_format"] ?? null,
            openingDate: link.statement.openingDate,
            openingBasis: link.statement.openingBasis,
            openingBalance:
              link.statement.openingUnits === null ? null : render(link.statement.openingUnits),
            closingDate: link.statement.closingDate,
            closingBalance: render(link.statement.closingUnits),
            linesAddUp: row["lines_add_up"] ?? null,
            continuity: link.continuity,
            previousStatementId: link.previous?.id ?? null,
            breakAmount: link.breakUnits === null ? null : render(link.breakUnits),
            uncoveredDays: link.uncoveredDays,
            uncoveredFrom: link.uncoveredFrom,
            uncoveredTo: link.uncoveredTo,
          },
        ];
      }),
      interimReadings: interim,
      page: { limit, nextCursor },
    });
  });

  // ---- open documents, candidates and suggestions ----------------------------------------------

  interface Candidate {
    readonly documentType: BankDocumentType;
    readonly documentId: string;
    readonly number: string | null;
    readonly outstanding: string;
    readonly dueDate: string | null;
    readonly state: string | null;
    readonly referenceMatches: boolean;
  }

  const OPEN = { invoice: ["sent", "overdue"], bill: ["approved", "overdue"] } as const;

  interface OpenDocumentRow extends OpenDocument {
    readonly state: string | null;
  }

  /**
   * The open documents of the type the line's direction settles, in its currency, each with what is
   * owed and not yet claimed: total less withholding less every draft, pending or completed payment
   * of the settling direction. Counting the unfinished ones is what stops two people splitting their
   * lines onto the same invoice while one of them is still being approved.
   */
  const openDocumentsFor = async (c: Caller, line: Rec): Promise<OpenDocumentRow[]> => {
    const amount = cents(line["amount"]);
    if (amount === null || amount === 0n) return [];
    const documentType: BankDocumentType = amount > 0n ? "invoice" : "bill";
    const currency = (str(line, "currency") ?? "").toUpperCase();
    const docs = (
      await listAll(
        c,
        documentType,
        { "state[in]": OPEN[documentType].join(",") },
        `the open ${documentType}s`,
      )
    ).filter(
      (d) =>
        (str(d, "currency") ?? "").toUpperCase() === currency &&
        (documentType === "bill" || (d["document_type"] ?? "invoice") !== "credit_note"),
    );
    if (docs.length === 0) return [];
    const refField = documentType === "invoice" ? "invoice_id" : "bill_id";
    const claimed = new Map<string, bigint>();
    // Only the payments naming these documents, a hundred ids at a time: reading every payment the
    // tenant ever made would refuse past the ceiling on any tenant with a long history.
    const docIds = docs.map((d) => str(d, "id")).filter((x): x is string => x !== null);
    for (let i = 0; i < docIds.length; i += 100) {
      const payments = await listAll(
        c,
        "payment",
        {
          [`${refField}[in]`]: docIds.slice(i, i + 100).join(","),
          "state[in]": HOLDING.join(","),
          direction: documentType === "invoice" ? "inbound" : "outbound",
        },
        "the payments applied to open documents",
      );
      for (const p of payments) {
        if (!holds(p)) continue;
        const ref = str(p, refField);
        const a = cents(p["amount"]);
        if (ref !== null && a !== null && a > 0n) claimed.set(ref, (claimed.get(ref) ?? 0n) + a);
      }
    }
    const numberField = documentType === "invoice" ? "invoice_number" : "bill_number";
    const partyField = documentType === "invoice" ? "account_id" : "vendor_id";
    const out: OpenDocumentRow[] = [];
    for (const d of docs) {
      const id = str(d, "id");
      const total = cents(d["total"]);
      if (id === null || total === null) continue;
      const withholding = cents(d["withholding_total"]) ?? 0n;
      const outstanding = total - withholding - (claimed.get(id) ?? 0n);
      if (outstanding <= 0n) continue;
      out.push({
        documentType,
        documentId: id,
        number: str(d, numberField),
        outstandingCents: outstanding,
        dueDate: str(d, "due_date"),
        partyId: str(d, partyField),
        state: str(d, "state"),
      });
    }
    return out.sort((a, b) =>
      String(a.dueDate ?? "9999").localeCompare(String(b.dueDate ?? "9999")),
    );
  };

  const narrativeOf = (line: Rec) =>
    `${str(line, "reference") ?? ""} ${str(line, "description") ?? ""}`;

  /** Single documents owing exactly what is left of the line: the one-click matches. */
  const exactCandidates = (
    line: Rec,
    docs: readonly OpenDocumentRow[],
    remaining: bigint,
  ): Candidate[] => {
    const narrative = narrativeOf(line);
    return docs
      .filter((d) => d.outstandingCents === remaining)
      .map((d) => ({
        documentType: d.documentType,
        documentId: d.documentId,
        number: d.number,
        outstanding: renderCents(d.outstandingCents),
        dueDate: d.dueDate,
        state: d.state,
        referenceMatches: documentNamedBy(narrative, d),
      }))
      .sort(
        (a, b) =>
          Number(b.referenceMatches) - Number(a.referenceMatches) ||
          String(a.dueDate).localeCompare(String(b.dueDate)),
      )
      .slice(0, BANK_CANDIDATE_LIMIT);
  };

  /** One page of a list the caller may see, with whether there was more. */
  const listPage = async (c: Caller, entity: string, query: Record<string, string>) => {
    const out = await call(c, `${entity}.list`, {}, null, query);
    if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
    const body = out.body as { data?: Rec[]; page?: { nextCursor?: string | null } };
    return { rows: body.data ?? [], more: (body.page?.nextCursor ?? null) !== null };
  };

  /**
   * Payments already recorded by hand that this line could be (ADR-0507), or be part of (ADR-0508):
   * draft, pending or completed, in the line's direction and currency, naming no line of their own and
   * with cash their shares do not yet record. Read as two bounded pages rather than every payment the
   * tenant ever made — the ones whose amount is exactly what is left, and the most recent — because
   * this is an offer and not a decision; `existingPaymentsTruncated` says when the recent page was not
   * the whole set.
   */
  const existingPaymentsFor = async (c: Caller, line: Rec, st: LineStanding, scan: number) => {
    const lineId = String(line["id"]);
    const base = {
      direction: st.inbound ? "inbound" : "outbound",
      currency: str(line, "currency") ?? "",
      "state[in]": HOLDING.join(","),
    };
    const exact = await listPage(c, "payment", {
      ...base,
      amount: renderCents(st.remaining),
      limit: "50",
    });
    const recentRead = await listBounded(c, "payment", base, scan);
    const recent = { rows: recentRead.records, more: recentRead.more };
    const narrative = narrativeOf(line).toUpperCase();
    const named = (p: Rec) =>
      [str(p, "reference"), str(p, "payment_number")].some(
        (v) => v !== null && v.length >= 3 && narrative.includes(v.toUpperCase()),
      );
    const seen = new Set<string>();
    const unlinked: Rec[] = [];
    for (const p of [...exact.rows, ...recent.rows]) {
      const id = str(p, "id");
      if (id === null || seen.has(id)) continue;
      seen.add(id);
      if (holds(p) && str(p, "bank_statement_line_id") === null) unlinked.push(p);
    }
    const totals = await shareTotalsOf(
      c,
      unlinked.map((p) => String(p["id"])),
    );
    const offered: {
      readonly p: Rec;
      readonly net: bigint;
      readonly open: bigint;
      readonly named: boolean;
      readonly lines: ReadonlySet<string>;
    }[] = [];
    for (const p of unlinked) {
      const net = paymentNetCents(p);
      const share = totals.get(String(p["id"]));
      if (net === null || share?.lines.has(lineId) === true) continue;
      const open = net - (share?.total ?? 0n);
      if (open <= 0n) continue;
      offered.push({ p, net, open, named: named(p), lines: share?.lines ?? new Set<string>() });
    }
    // The customer or supplier each payment is with, so a set of them on one line can be told from a
    // coincidence of several parties' payments (ADR-0510): money in names the account; money out
    // names a bill, whose supplier is read.
    const billIds = [
      ...new Set(offered.map(({ p }) => str(p, "bill_id")).filter((x): x is string => x !== null)),
    ];
    const bills =
      billIds.length === 0
        ? []
        : ((await listIn(c, "bill", "id", billIds, "the bills of payments")) ?? []);
    const vendorOf = new Map(bills.map((b) => [String(b["id"]), str(b, "vendor_id")] as const));
    const partyOf = (p: Rec): string | null =>
      str(p, "account_id") ??
      (str(p, "bill_id") === null ? null : (vendorOf.get(String(p["bill_id"])) ?? null));
    offered.sort(
      (a, b) =>
        Number(b.open === st.remaining) - Number(a.open === st.remaining) ||
        Number(b.named) - Number(a.named) ||
        Number(b.open <= st.remaining) - Number(a.open <= st.remaining) ||
        (str(b.p, "paid_at") ?? "").localeCompare(str(a.p, "paid_at") ?? ""),
    );
    return {
      payments: offered.slice(0, BANK_EXISTING_PAYMENT_LIMIT).map(({ p, net, open, named: n }) => {
        const records = open < st.remaining ? open : st.remaining;
        return {
          ...paymentSummary(p),
          currency: p["currency"] ?? null,
          paidAt: p["paid_at"] ?? null,
          reference: p["reference"] ?? null,
          net: renderCents(net),
          // What no line records of it yet, and what linking it here would record by default.
          unrecorded: renderCents(open),
          wouldRecord: renderCents(records),
          fillsLine: records === st.remaining,
          spreads: open !== records || open !== net,
          referenceMatches: n,
        };
      }),
      truncated: recent.more || offered.length > BANK_EXISTING_PAYMENT_LIMIT,
      // Every payment read, not only the ones offered, for the spread search (ADR-0509).
      pool: offered.map(
        ({ p, open, lines }): SpreadPayment => ({
          paymentId: String(p["id"]),
          paymentNumber: str(p, "payment_number"),
          reference: str(p, "reference"),
          unrecordedCents: open,
          recordsLines: lines,
        }),
      ),
      // The same payments as candidates for a set making up this line (ADR-0510).
      combinePool: offered.map(
        ({ p, open, lines }): CombinePayment => ({
          paymentId: String(p["id"]),
          paymentNumber: str(p, "payment_number"),
          reference: str(p, "reference"),
          paidAt: str(p, "paid_at"),
          partyId: partyOf(p),
          unrecordedCents: open,
          recordsLines: lines,
        }),
      ),
    };
  };

  /** Up to `max` records of a list the caller may see, and whether there were more. */
  const listBounded = async (
    c: Caller,
    entity: string,
    query: Record<string, string>,
    max: number,
  ) => {
    const records: Rec[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await call(c, `${entity}.list`, {}, null, {
        ...query,
        // A page no larger than what is wanted, so a 200-row read asks for 200 (ADR-0515).
        limit: String(Math.min(500, max)),
        ...(cursor !== null ? { cursor } : {}),
      });
      if (page.kind !== "json" || page.status >= 400) throw new Answered(page);
      const body = page.body as { data?: Rec[]; page?: { nextCursor?: string | null } };
      records.push(...(body.data ?? []));
      cursor = body.page?.nextCursor ?? null;
      if (cursor === null) return { records: records.slice(0, max), more: records.length > max };
      if (records.length >= max) return { records: records.slice(0, max), more: true };
    }
  };

  const shiftDate = (date: string, days: number): string | null => {
    const t = Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
    return Number.isNaN(t) ? null : new Date(t + days * 86_400_000).toISOString().slice(0, 10);
  };

  const spreadLineOf = (line: Rec, remaining: bigint): SpreadLine => ({
    lineId: String(line["id"]),
    reference: str(line, "reference"),
    bookingDate: str(line, "booking_date"),
    bankAccountId: str(line, "bank_account_id"),
    remainingCents: remaining,
    narrative: narrativeOf(line),
  });

  /**
   * The other open lines a payment could be spread over with this one (ADR-0509): booked within
   * `windowDays` of it (the tenant's `finance.bankSpreadWindowDays`, else
   * {@link BANK_SPREAD_LINE_WINDOW_DAYS}; ADR-0519), in its currency and direction, with something
   * left to record. Read as a bounded window rather than every line the tenant holds, because this is
   * an offer; `truncated` says when the window held more than was read.
   *
   * The window is read **nearest the line's date first** (ADR-0517). One read sorted by the view's
   * default (`booking_date desc`) takes the newest dates first, so for a line early in a busy period
   * the later lines filled the read before the ones just before it. So it is two reads, each
   * walking away from the date — on or before it newest first, after it oldest first — and the
   * union is kept by distance. Each side reads up to `scan`: the nearest `scan` lines overall are a
   * nearest-first prefix of each side, so that is enough, at worst twice the rows of one read. If a
   * deployment's view made `booking_date` unsortable the server would fall back to its default
   * order, which picks other lines but cannot hide a cut: `more` is decided by the cursor, not by
   * the order.
   *
   * Both reads ask only for lines **going the same way** as this one (ADR-0518): `amount[gt]=0` for
   * money in, `amount[lt]=0` for money out. A spread is always one direction, so a line the other way
   * can never be part of one, and reading it spent a place in the scan that a candidate could have
   * had — on a busy account, where supplier payments fill the dates around a customer's receipts, the
   * cut could leave out exactly the lines that make a spread up. The filter after the read stays,
   * because it still has to drop this line itself and any line of zero.
   */
  const spreadLinesNear = async (
    c: Caller,
    line: Rec,
    st: LineStanding,
    scan: number,
    windowDays: number,
  ) => {
    const date = str(line, "booking_date")?.slice(0, 10) ?? null;
    const from = date === null ? null : shiftDate(date, -windowDays);
    const to = date === null ? null : shiftDate(date, windowDays);
    if (date === null || from === null || to === null)
      return { lines: [] as SpreadLine[], truncated: false };
    const currency = str(line, "currency") ?? "";
    const way: Record<string, string> = st.inbound ? { "amount[gt]": "0" } : { "amount[lt]": "0" };
    const before = await listBounded(
      c,
      "bankStatementLine",
      {
        currency,
        ...way,
        "booking_date[gte]": from,
        "booking_date[lte]": date,
        sort: "booking_date",
        order: "desc",
      },
      scan,
    );
    const after = await listBounded(
      c,
      "bankStatementLine",
      {
        currency,
        ...way,
        "booking_date[gt]": date,
        "booking_date[lte]": to,
        sort: "booking_date",
        order: "asc",
      },
      scan,
    );
    const day = (r: Rec): number => {
      const d = str(r, "booking_date");
      const t = d === null ? Number.NaN : Date.parse(`${d.slice(0, 10)}T00:00:00Z`);
      return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
    };
    const at = Date.parse(`${date}T00:00:00Z`);
    // Nearest first; at an equal distance the earlier date first, then the id, so the cut is stable.
    const merged = [...before.records, ...after.records].sort(
      (a, b) =>
        Math.abs(day(a) - at) - Math.abs(day(b) - at) ||
        day(a) - day(b) ||
        String(a["id"]).localeCompare(String(b["id"])),
    );
    const nearby = {
      records: merged.slice(0, scan),
      more: before.more || after.more || merged.length > scan,
    };
    const lineId = String(line["id"]);
    const sameWay = nearby.records.filter((r) => {
      const a = cents(r["amount"]);
      return str(r, "id") !== lineId && a !== null && a !== 0n && a > 0n === st.inbound;
    });
    const byLine = await holdersOf(
      c,
      sameWay.map((r) => String(r["id"])),
    );
    const lines: SpreadLine[] = [];
    for (const r of sameWay) {
      const rs = standingOf(r, byLine.get(String(r["id"])) ?? []);
      if (rs.remaining > 0n) lines.push(spreadLineOf(r, rs.remaining));
    }
    return { lines, truncated: nearby.more };
  };

  const lineFor = async (c: Caller, lineId: string | undefined): Promise<Rec> => {
    const line = lineId === undefined ? null : await read(c, "bankStatementLine", lineId);
    if (line === null) {
      throw new Answered(
        refuse(404, "bank_line_not_found", "no bank statement line with that id is visible to you"),
      );
    }
    return line;
  };

  const candidates: Handler = guarded(async ({ principal, params, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    // Checked before anything is read, so a mistyped depth is a refusal and never a standard search
    // the person believes was wide.
    const asked = request.query["search"] ?? "standard";
    if (asked !== "standard" && asked !== "wide") {
      return refuse(400, "invalid_request", "search is standard or wide");
    }
    const depth = BANK_SEARCH_DEPTHS[asked];
    const windowDays = await spreadWindowFor(c.tenantId);
    if (typeof windowDays !== "number") return windowDays;
    const l = await lineFor(c, params["lineId"]);
    const st = standingOf(l, await holdersOfLine(c, String(l["id"])));
    const base = {
      line: l,
      // Which depth answered, so a client offers a wider search only where one is left (ADR-0515).
      searchDepth: asked,
      // Days either side of the line's date searched for spreads: the workspace's setting (ADR-0519).
      spreadWindowDays: windowDays,
      matchStatus: statusOf(st),
      allocated: renderCents(st.allocated),
      remaining: renderCents(st.remaining),
      matchedPayments: st.holders.map(holderSummary),
    };
    if (st.remaining === 0n) {
      return json(200, {
        ...base,
        candidates: [],
        suggestions: [],
        openDocuments: [],
        searchExhausted: false,
        existingPayments: [],
        existingPaymentsTruncated: false,
        spreadSuggestions: [],
        spreadSearchExhausted: false,
        spreadLinesTruncated: false,
        spreadPoolCuts: [],
        combineSuggestions: [],
        combineSearchExhausted: false,
        combinePoolCut: null,
      });
    }
    const existing = await existingPaymentsFor(c, l, st, depth.existingPaymentScan);
    const near = existing.pool.some((p) => p.unrecordedCents > st.remaining)
      ? await spreadLinesNear(c, l, st, depth.spreadLineScan, windowDays)
      : { lines: [] as SpreadLine[], truncated: false };
    const spreads = suggestPaymentSpreads({
      line: spreadLineOf(l, st.remaining),
      otherLines: near.lines,
      payments: existing.pool,
      limits: depth.spread,
      windowDays,
    });
    const combines = suggestPaymentCombinations({
      line: {
        lineId: String(l["id"]),
        bookingDate: str(l, "booking_date"),
        remainingCents: st.remaining,
        narrative: narrativeOf(l),
      },
      payments: existing.combinePool,
      limits: depth.combine,
    });
    const docs = await openDocumentsFor(c, l);
    const suggested = suggestBankMatches({
      inbound: st.inbound,
      remainingCents: st.remaining,
      narrative: narrativeOf(l),
      documents: docs,
    });
    return json(200, {
      ...base,
      candidates: exactCandidates(l, docs, st.remaining),
      suggestions: suggested.suggestions,
      searchExhausted: suggested.searchExhausted,
      // What a person may split the line across by hand: the same open documents, earliest due first.
      openDocuments: docs.slice(0, BANK_OPEN_DOCUMENT_LIMIT).map((d) => ({
        documentType: d.documentType,
        documentId: d.documentId,
        number: d.number,
        outstanding: renderCents(d.outstandingCents),
        dueDate: d.dueDate,
        state: d.state,
        referenceMatches: documentNamedBy(narrativeOf(l), d),
      })),
      openDocumentsTruncated: docs.length > BANK_OPEN_DOCUMENT_LIMIT,
      existingPayments: existing.payments,
      existingPaymentsTruncated: existing.truncated,
      // One recorded payment over this line and others that together come to its cash (ADR-0509).
      spreadSuggestions: spreads.suggestions,
      spreadSearchExhausted: spreads.searchExhausted,
      spreadLinesTruncated: near.truncated,
      // Payments whose search looked at only the nearest BANK_SPREAD_LINE_POOL lines (ADR-0513).
      spreadPoolCuts: spreads.poolCuts,
      // Several recorded payments that together come to what is left of this line (ADR-0510).
      combineSuggestions: combines.suggestions,
      combineSearchExhausted: combines.searchExhausted,
      // Whether that search looked at only the nearest BANK_COMBINE_PAYMENT_POOL payments (ADR-0514).
      combinePoolCut: combines.poolCut,
    });
  });

  // ---- match -----------------------------------------------------------------------------------

  const Money = z
    .string()
    .regex(/^\d{1,14}(\.\d{1,2})?$/, "an amount is a positive decimal to the cent");

  // The first form records the whole line against one document owing exactly it (ADR-0504); the
  // second records any split of it, with the bank's fee (ADR-0505).
  const ExactBody = z
    .object({
      documentType: z.enum(["invoice", "bill"]),
      documentId: z.string().min(1).max(64),
    })
    .strict();
  const SplitBody = z
    .object({
      allocations: z
        .array(
          z
            .object({
              documentType: z.enum(["invoice", "bill"]),
              documentId: z.string().min(1).max(64),
              amount: Money,
            })
            .strict(),
        )
        .min(1)
        .max(BANK_ALLOCATION_LIMIT),
      fee: Money.optional(),
    })
    .strict();

  interface Allocation {
    readonly documentType: BankDocumentType;
    readonly documentId: string;
    readonly amount: bigint;
  }

  const invalid = (detail: string) => refuse(422, "bank_allocation_invalid", detail);

  /**
   * Records a split's payments (ADR-0505) — one per allocation, the fee on the largest — and then takes
   * each through submit and complete as the caller. The creates are what record the line (a draft
   * payment already holds its share of it), and since ADR-0512 several of them are one transaction: a
   * create refused part-way (another split took the line first, a document moved) rolls back the ones
   * before it and the answer is that refusal, with nothing recorded. Submit and complete are each
   * payment's own lifecycle and stay separate acts: a refusal there — segregation of duties, since
   * `Payment.complete` is approve-class and its creator may not complete it, or a closed period —
   * leaves that payment where it stopped, still recording its part of the line, and says so; a person
   * finishes it from the payment. Answers the refusal itself when a create was refused.
   */
  const recordAllocations = async (
    c: Caller,
    line: Rec,
    st: LineStanding,
    allocations: readonly Allocation[],
    fee: bigint,
  ): Promise<{ readonly results: readonly Record<string, unknown>[] } | HandlerOutput> => {
    const lineId = String(line["id"]);
    const currency = (str(line, "currency") ?? "").toUpperCase();
    // The fee rides on the largest allocation: on money in it must be less than that payment's
    // amount, and the largest is where it most certainly is.
    let feeIndex = 0;
    allocations.forEach((a, i) => {
      if (a.amount > (allocations[feeIndex]?.amount ?? 0n)) feeIndex = i;
    });
    const docs: (Rec | null)[] = [];
    for (const a of allocations) docs.push(await read(c, a.documentType, a.documentId));
    const bodyFor = (a: Allocation, i: number) => ({
      direction: st.inbound ? "inbound" : "outbound",
      method: "bank_transfer",
      amount: renderCents(a.amount),
      ...(i === feeIndex && fee > 0n ? { [PAYMENT_FEE_FIELD]: renderCents(fee) } : {}),
      currency,
      [a.documentType === "invoice" ? "invoice_id" : "bill_id"]: a.documentId,
      ...(a.documentType === "invoice" && str(docs[i], "account_id") !== null
        ? { account_id: str(docs[i], "account_id") }
        : {}),
      bank_statement_line_id: lineId,
      ...(str(line, "reference") !== null ? { reference: str(line, "reference") } : {}),
    });

    const created: string[] = [];
    if (allocations.length === 1) {
      // One write needs no transaction of its own: a refusal is the caller's, as the payment route gave it.
      const out = await call(c, "payment.create", {}, bodyFor(allocations[0]!, 0));
      if (refusalOf(out) !== null) return out;
      const id = writtenRecordId(out);
      if (id === null) throw new Error("payment.create answered with no record id");
      created.push(id);
    } else {
      const refused = await inOneTransaction(c, "split", async () => {
        for (const [i, a] of allocations.entries()) {
          const out = await call(c, "payment.create", {}, bodyFor(a, i));
          const refusal = refusalOf(out);
          if (refusal !== null) {
            const doc = docs[i];
            const number =
              str(doc, a.documentType === "invoice" ? "invoice_number" : "bill_number") ??
              a.documentId;
            throw new UnitRefused(
              `the payment for ${a.documentType} ${number}`,
              { documentId: a.documentId },
              out,
              refusal,
            );
          }
          const id = writtenRecordId(out);
          if (id === null) throw new Error("payment.create answered with no record id");
          created.push(id);
        }
      });
      if (refused !== null) return refused;
    }

    const results: Record<string, unknown>[] = [];
    for (const [i, paymentId] of created.entries()) {
      let state = "draft";
      let stopped: Record<string, unknown> = {};
      for (const step of ["submit", "complete"] as const) {
        const out = await call(c, `payment.${step}`, { id: paymentId }, {});
        const r = refusalOf(out);
        if (r !== null) {
          stopped = { stoppedAt: step, refusal: r };
          break;
        }
        state = step === "submit" ? "pending" : "completed";
      }
      results.push({ documentId: allocations[i]!.documentId, paymentId, state, ...stopped });
    }
    return { results };
  };

  const match: Handler = guarded(async ({ principal, params, parsedBody, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const raw = parsedBody ?? {};
    const exact = ExactBody.safeParse(raw);
    const split = exact.success ? null : SplitBody.safeParse(raw);
    if (!exact.success && (split === null || !split.success)) {
      const issue = (split?.success === false ? split.error : exact.error).issues[0];
      return refuse(400, "invalid_request", issue?.message ?? "invalid body");
    }
    const l = await lineFor(c, params["lineId"]);
    const st = standingOf(l, await holdersOfLine(c, String(l["id"])));
    if (st.magnitude === 0n)
      return refuse(422, "bank_match_amount_differs", "the line has no amount to match");
    if (st.remaining === 0n) {
      const first = st.holders[0]?.payment;
      return refuse(
        409,
        "bank_line_already_matched",
        `this line is already recorded in full${first !== undefined ? ` (payment ${String(first["payment_number"] ?? first["id"])})` : ""}`,
      );
    }
    const settles: BankDocumentType = st.inbound ? "invoice" : "bill";

    if (exact.success) {
      if (exact.data.documentType !== settles) {
        return refuse(
          422,
          "bank_match_amount_differs",
          st.inbound
            ? "money in settles an invoice, not a bill"
            : "money out settles a bill, not an invoice",
        );
      }
      const doc = await read(c, exact.data.documentType, exact.data.documentId);
      if (doc === null)
        return refuse(
          404,
          "bank_match_document_unknown",
          `no ${exact.data.documentType} with that id is visible to you`,
        );
      const owed = (await openDocumentsFor(c, l)).find(
        (d) => d.documentId === exact.data.documentId,
      );
      if (owed === undefined || owed.outstandingCents !== st.remaining) {
        return refuse(
          422,
          "bank_match_amount_differs",
          `the ${exact.data.documentType} is not open in the line's currency with exactly what is left of the line (${renderCents(st.remaining)}) outstanding; record a split instead`,
        );
      }
      const recorded = await recordAllocations(
        c,
        l,
        st,
        [{ documentType: settles, documentId: exact.data.documentId, amount: st.remaining }],
        0n,
      );
      if ("kind" in recorded) return recorded;
      const { documentId: _d, ...rest } = recorded.results[0] ?? {};
      return json(201, rest);
    }

    const body = split!.data!;
    const fee = body.fee === undefined ? 0n : (cents(body.fee) ?? 0n);
    const allocations: Allocation[] = [];
    const ids = new Set<string>();
    for (const a of body.allocations) {
      if (a.documentType !== settles) {
        return invalid(
          st.inbound
            ? "money in settles invoices, not bills"
            : "money out settles bills, not invoices",
        );
      }
      if (ids.has(a.documentId))
        return invalid("a document appears twice in the split; give it one amount");
      ids.add(a.documentId);
      const amount = cents(a.amount);
      if (amount === null || amount <= 0n) return invalid("every allocation's amount is positive");
      allocations.push({ documentType: a.documentType, documentId: a.documentId, amount });
    }
    const gross = allocations.reduce((s, a) => s + a.amount, 0n);
    const largest = allocations.reduce((m, a) => (a.amount > m ? a.amount : m), 0n);
    if (st.inbound && fee >= largest) {
      return invalid(
        "on money in the fee is what the bank kept from a payment, so it must be less than the largest allocation",
      );
    }
    const net = st.inbound ? gross - fee : gross + fee;
    if (net > st.remaining) {
      return refuse(
        422,
        "bank_allocation_exceeds_line",
        `the split records ${renderCents(net)} of cash and ${renderCents(st.remaining)} of the line is left`,
      );
    }
    const open = new Map((await openDocumentsFor(c, l)).map((d) => [d.documentId, d] as const));
    for (const a of allocations) {
      const d = open.get(a.documentId);
      if (d === undefined) {
        return refuse(
          404,
          "bank_match_document_unknown",
          `${a.documentId} is not an open ${a.documentType} in the line's currency visible to you`,
        );
      }
      if (a.amount > d.outstandingCents) {
        return invalid(
          `${d.number ?? a.documentId} has ${renderCents(d.outstandingCents)} outstanding and the split applies ${renderCents(a.amount)}`,
        );
      }
    }
    const recorded = await recordAllocations(c, l, st, allocations, fee);
    if ("kind" in recorded) return recorded;
    const after = standingOf(l, await holdersOfLine(c, String(l["id"])));
    return json(201, {
      payments: recorded.results,
      fee: renderCents(fee),
      allocated: renderCents(after.allocated),
      remaining: renderCents(after.remaining),
      matchStatus: statusOf(after),
    });
  });

  // ---- link an existing payment ---------------------------------------------------------------

  const LinkBody = z
    .object({ paymentId: z.string().min(1).max(64), amount: Money.optional() })
    .strict();

  /**
   * Records that a payment already entered by hand is this statement line (ADR-0507), or part of it,
   * or that this line is part of the payment (ADR-0508). A payment whose whole cash fits what is left
   * of the line, and that is not yet spread over other lines, gets the line as its own reference —
   * the caller's `payment.update`. Otherwise the line records a share of the payment — the caller's
   * `paymentBankLine.create` — of `amount`, or by default as much as both have left. The guards decide
   * the fit (direction, currency, no more than the line, no more than the payment), and a completed
   * payment's cash moves to the line's bank ledger account (`bankCashPlacementEffect`).
   */
  const link: Handler = guarded(async ({ principal, params, parsedBody, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const body = LinkBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const l = await lineFor(c, params["lineId"]);
    const lineId = String(l["id"]);
    const paymentId = body.data.paymentId;
    const payment = await read(c, "payment", paymentId);
    if (payment === null)
      return refuse(404, "bank_link_payment_unknown", "no payment with that id is visible to you");
    if (!holds(payment)) {
      return refuse(
        422,
        "bank_link_payment_released",
        `a ${str(payment, "state") ?? ""} payment moved no money, so it cannot record a bank statement line`,
      );
    }
    const shares = await listAllIfServed(
      c,
      "paymentBankLine",
      { payment_id: paymentId },
      "the payment's bank line shares",
    );
    const named = str(payment, "bank_statement_line_id");
    if (
      named === lineId ||
      (shares ?? []).some((sh) => str(sh, "bank_statement_line_id") === lineId)
    ) {
      return refuse(409, "bank_payment_already_linked", "this payment already records this line");
    }
    const st = standingOf(l, await holdersOfLine(c, lineId));
    if (st.magnitude > 0n && st.remaining === 0n) {
      return refuse(409, "bank_line_already_matched", "this line is already recorded in full");
    }
    const net = paymentNetCents(payment) ?? 0n;
    const shared = (shares ?? []).reduce((sum, sh) => sum + (cents(sh["amount"]) ?? 0n), 0n);
    const open = named === null ? net - shared : 0n;
    if (open <= 0n) {
      return refuse(
        409,
        "bank_payment_already_linked",
        named !== null
          ? "this payment already records another bank statement line, which holds what its shares leave; a payment's own line is set once"
          : "every part of this payment's cash is already recorded by other bank statement lines",
      );
    }
    const asked = body.data.amount === undefined ? null : cents(body.data.amount);
    const records = asked ?? (open < st.remaining ? open : st.remaining);
    let out: HandlerOutput;
    if ((shares ?? []).length === 0 && records === net) {
      out = await call(c, "payment.update", { id: paymentId }, { bank_statement_line_id: lineId });
    } else if (shares === null) {
      return refuse(
        422,
        "bank_shares_not_served",
        "this payment does not fit the line whole, and this deployment's manifest declares no PaymentBankLine to record part of it",
      );
    } else {
      out = await call(
        c,
        "paymentBankLine.create",
        {},
        { payment_id: paymentId, bank_statement_line_id: lineId, amount: renderCents(records) },
      );
    }
    if (refusalOf(out) !== null) return out;
    const after = standingOf(l, await holdersOfLine(c, lineId));
    return json(200, {
      payment: paymentSummary((await read(c, "payment", paymentId)) ?? payment),
      recorded: renderCents(records),
      allocated: renderCents(after.allocated),
      remaining: renderCents(after.remaining),
      matchStatus: statusOf(after),
    });
  });

  // ---- spread an existing payment over several lines ----------------------------------------

  const SpreadBody = z
    .object({
      lines: z
        .array(z.object({ lineId: z.string().min(1).max(64), amount: Money }).strict())
        .min(2, "a spread records at least two lines; link one line from the line itself")
        .max(BANK_SPREAD_LINE_LIMIT),
    })
    .strict();

  const spreadInvalid = (detail: string) => refuse(422, "bank_spread_invalid", detail);

  /**
   * Records one payment already entered by hand against several statement lines at once (ADR-0509),
   * as one `paymentBankLine.create` per line in the order given. Everything that can be checked is
   * checked before the first share is written — every line visible, in the payment's direction and
   * currency, not already recorded by it, each amount no more than what is left of its line, and the
   * total no more than the payment's unrecorded cash — so a refusal on those grounds records nothing.
   * The guards decide again as each share is written, and since ADR-0512 every share is inside one
   * transaction: a share refused there (another person took the line in between) rolls back the ones
   * before it, and the answer is that share's refusal with nothing recorded.
   */
  const spread: Handler = guarded(async ({ principal, params, parsedBody, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const body = SpreadBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const paymentId = params["paymentId"] ?? "";
    const payment = paymentId === "" ? null : await read(c, "payment", paymentId);
    if (payment === null)
      return refuse(404, "bank_link_payment_unknown", "no payment with that id is visible to you");
    if (!holds(payment)) {
      return refuse(
        422,
        "bank_link_payment_released",
        `a ${str(payment, "state") ?? ""} payment moved no money, so it cannot record a bank statement line`,
      );
    }
    if (str(payment, "bank_statement_line_id") !== null) {
      return refuse(
        409,
        "bank_payment_already_linked",
        "this payment already records a bank statement line as its own, which holds what its shares leave; it cannot be spread further",
      );
    }
    const shares = await listAllIfServed(
      c,
      "paymentBankLine",
      { payment_id: paymentId },
      "the payment's bank line shares",
    );
    if (shares === null) {
      return refuse(
        422,
        "bank_shares_not_served",
        "this deployment's manifest declares no PaymentBankLine, so a payment cannot be spread over several lines",
      );
    }
    const already = new Set(
      shares.map((sh) => str(sh, "bank_statement_line_id")).filter((x): x is string => x !== null),
    );
    const open =
      (paymentNetCents(payment) ?? 0n) -
      shares.reduce((sum, sh) => sum + (cents(sh["amount"]) ?? 0n), 0n);
    const inbound = (str(payment, "direction") ?? "") === "inbound";
    const currency = (str(payment, "currency") ?? "").toUpperCase();

    const asked: { readonly line: Rec; readonly amount: bigint }[] = [];
    const ids = new Set<string>();
    for (const item of body.data.lines) {
      if (ids.has(item.lineId))
        return spreadInvalid("a line appears twice in the spread; give it one amount");
      ids.add(item.lineId);
      const line = await lineFor(c, item.lineId);
      if (already.has(item.lineId))
        return refuse(
          409,
          "bank_payment_already_linked",
          `this payment already records line ${item.lineId}`,
        );
      const amount = cents(line["amount"]) ?? 0n;
      if (amount === 0n || amount > 0n !== inbound) {
        return spreadInvalid(
          inbound
            ? `line ${item.lineId} is money out and this payment is money in`
            : `line ${item.lineId} is money in and this payment is money out`,
        );
      }
      if ((str(line, "currency") ?? "").toUpperCase() !== currency) {
        return spreadInvalid(
          `line ${item.lineId} is in ${str(line, "currency") ?? ""} and this payment is in ${currency}`,
        );
      }
      const share = cents(item.amount);
      if (share === null || share <= 0n) return spreadInvalid("every line's amount is positive");
      asked.push({ line, amount: share });
    }
    const byLine = await holdersOf(c, [...ids]);
    for (const a of asked) {
      const st = standingOf(a.line, byLine.get(String(a.line["id"])) ?? []);
      if (a.amount > st.remaining) {
        return refuse(
          422,
          "bank_allocation_exceeds_line",
          `line ${String(a.line["id"])} has ${renderCents(st.remaining)} left and the spread records ${renderCents(a.amount)} of it`,
        );
      }
    }
    const total = asked.reduce((sum, a) => sum + a.amount, 0n);
    if (total > open) {
      return refuse(
        422,
        "bank_spread_exceeds_payment",
        `the spread records ${renderCents(total)} and ${renderCents(open > 0n ? open : 0n)} of the payment's cash is not yet on a line`,
      );
    }

    const written: {
      readonly line: Rec;
      readonly shareId: string | null;
      readonly amount: bigint;
    }[] = [];
    const refused = await inOneTransaction(c, "spread", async () => {
      for (const a of asked) {
        const lineId = String(a.line["id"]);
        const out = await call(
          c,
          "paymentBankLine.create",
          {},
          { payment_id: paymentId, bank_statement_line_id: lineId, amount: renderCents(a.amount) },
        );
        const refusal = refusalOf(out);
        if (refusal !== null)
          throw new UnitRefused(`the share on line ${lineId}`, { lineId }, out, refusal);
        written.push({ line: a.line, shareId: writtenRecordId(out), amount: a.amount });
      }
    });
    if (refused !== null) return refused;
    const after = await holdersOf(c, [...ids]);
    return json(201, {
      payment: paymentSummary((await read(c, "payment", paymentId)) ?? payment),
      lines: written.map((w) => {
        const lineId = String(w.line["id"]);
        const st = standingOf(w.line, after.get(lineId) ?? []);
        return {
          lineId,
          shareId: w.shareId,
          amount: renderCents(w.amount),
          remaining: renderCents(st.remaining),
          matchStatus: statusOf(st),
        };
      }),
      recorded: renderCents(total),
      unrecorded: renderCents(open - total),
    });
  });

  // ---- several existing payments making up one line ------------------------------------------

  const CombineBody = z
    .object({
      paymentIds: z
        .array(z.string().min(1).max(64))
        .min(2, "a combine records at least two payments; link one payment from the line itself")
        .max(BANK_COMBINE_PAYMENT_LIMIT),
    })
    .strict();

  const combineInvalid = (detail: string) => refuse(422, "bank_combine_invalid", detail);

  /**
   * Records several payments already entered by hand against one statement line at once (ADR-0510),
   * each with all of its cash no line records yet — the link of ADR-0507/0508 once per payment, in the
   * order given: a payment not spread over other lines gets the line as its own reference (the
   * caller's `payment.update`), one that is spread records a share (`paymentBankLine.create`).
   * Everything that can be checked is checked before the first write — every payment visible, holding
   * money, in the line's direction and currency, not already recording this line or a line of its own,
   * and the total no more than what is left of the line — so a refusal on those grounds records
   * nothing. The guards decide again as each is written, and since ADR-0511 every write is inside one
   * transaction: a payment refused there (another person took the line in between) rolls back the ones
   * before it, and the answer is that payment's refusal with nothing recorded.
   */
  const combine: Handler = guarded(async ({ principal, params, parsedBody, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const body = CombineBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const l = await lineFor(c, params["lineId"]);
    const lineId = String(l["id"]);
    const st = standingOf(l, await holdersOfLine(c, lineId));
    if (st.magnitude > 0n && st.remaining === 0n) {
      return refuse(409, "bank_line_already_matched", "this line is already recorded in full");
    }
    const currency = (str(l, "currency") ?? "").toUpperCase();

    interface Planned {
      readonly paymentId: string;
      readonly payment: Rec;
      readonly amount: bigint;
      /** Whether the line becomes the payment's own reference rather than a share of it. */
      readonly whole: boolean;
    }
    const planned: Planned[] = [];
    const seen = new Set<string>();
    for (const paymentId of body.data.paymentIds) {
      if (seen.has(paymentId))
        return combineInvalid(`payment ${paymentId} appears twice in the combine`);
      seen.add(paymentId);
      const payment = await read(c, "payment", paymentId);
      if (payment === null)
        return refuse(
          404,
          "bank_link_payment_unknown",
          `no payment ${paymentId} is visible to you`,
        );
      if (!holds(payment)) {
        return refuse(
          422,
          "bank_link_payment_released",
          `payment ${str(payment, "payment_number") ?? paymentId} is ${str(payment, "state") ?? ""} and moved no money, so it cannot record a bank statement line`,
        );
      }
      if (((str(payment, "direction") ?? "") === "inbound") !== st.inbound) {
        return combineInvalid(
          st.inbound
            ? `payment ${str(payment, "payment_number") ?? paymentId} is money out and this line is money in`
            : `payment ${str(payment, "payment_number") ?? paymentId} is money in and this line is money out`,
        );
      }
      if ((str(payment, "currency") ?? "").toUpperCase() !== currency) {
        return combineInvalid(
          `payment ${str(payment, "payment_number") ?? paymentId} is in ${str(payment, "currency") ?? ""} and this line is in ${currency}`,
        );
      }
      const shares = await listAllIfServed(
        c,
        "paymentBankLine",
        { payment_id: paymentId },
        "the payment's bank line shares",
      );
      const named = str(payment, "bank_statement_line_id");
      if (
        named !== null ||
        (shares ?? []).some((sh) => str(sh, "bank_statement_line_id") === lineId)
      ) {
        return refuse(
          409,
          "bank_payment_already_linked",
          named === lineId ||
            (shares ?? []).some((sh) => str(sh, "bank_statement_line_id") === lineId)
            ? `payment ${str(payment, "payment_number") ?? paymentId} already records this line`
            : `payment ${str(payment, "payment_number") ?? paymentId} already records another bank statement line as its own`,
        );
      }
      const net = paymentNetCents(payment) ?? 0n;
      const shared = (shares ?? []).reduce((sum, sh) => sum + (cents(sh["amount"]) ?? 0n), 0n);
      const open = net - shared;
      if (open <= 0n) {
        return refuse(
          409,
          "bank_payment_already_linked",
          `every part of payment ${str(payment, "payment_number") ?? paymentId}'s cash is already recorded by other bank statement lines`,
        );
      }
      // A payment with no shares links whole, which needs no PaymentBankLine; a deployment that
      // declares none can hold no shares, so the share arm is reached only where it is served.
      const whole = (shares ?? []).length === 0;
      planned.push({ paymentId, payment, amount: open, whole });
    }
    const total = planned.reduce((sum, p) => sum + p.amount, 0n);
    if (total > st.remaining) {
      return refuse(
        422,
        "bank_allocation_exceeds_line",
        `the payments' unrecorded cash comes to ${renderCents(total)} and ${renderCents(st.remaining)} of the line is left`,
      );
    }

    // One transaction for every write (ADR-0511): a refusal on any payment rolls back the ones
    // before it, so the line is recorded by the whole set or not at all.
    const refused = await inOneTransaction(c, "combine", async () => {
      for (const p of planned) {
        const out = p.whole
          ? await call(c, "payment.update", { id: p.paymentId }, { bank_statement_line_id: lineId })
          : await call(
              c,
              "paymentBankLine.create",
              {},
              {
                payment_id: p.paymentId,
                bank_statement_line_id: lineId,
                amount: renderCents(p.amount),
              },
            );
        const refusal = refusalOf(out);
        if (refusal !== null) {
          const number = str(p.payment, "payment_number") ?? p.paymentId;
          throw new UnitRefused(`payment ${number}`, { paymentId: p.paymentId }, out, refusal);
        }
      }
    });
    if (refused !== null) return refused;
    const after = standingOf(l, await holdersOfLine(c, lineId));
    return json(201, {
      payments: planned.map((p) => ({
        paymentId: p.paymentId,
        paymentNumber: p.payment["payment_number"] ?? null,
        amount: renderCents(p.amount),
        recordedAs: p.whole ? "reference" : "share",
        recorded: true,
      })),
      recorded: renderCents(total),
      allocated: renderCents(after.allocated),
      remaining: renderCents(after.remaining),
      matchStatus: statusOf(after),
      matchedPayments: after.holders.map(holderSummary),
    });
  });

  const O = BANK_STATEMENT_OPERATIONS;
  const lineParam = { param: "lineId" } as const;
  return [
    {
      route: route(O.importStatement, "POST", ["v1", "bank-statements", "import"]),
      handler: importStatement,
    },
    {
      route: route(O.reconciliation, "GET", ["v1", "bank-statements", "reconciliation"]),
      handler: reconciliation,
    },
    {
      route: route(O.ledgerReconciliation, "GET", [
        "v1",
        "bank-statements",
        "ledger-reconciliation",
      ]),
      handler: ledgerReconciliation,
    },
    {
      route: route(O.statements, "GET", ["v1", "bank-statements", "statements"]),
      handler: statementList,
    },
    {
      route: route(O.candidates, "GET", [
        "v1",
        "bank-statements",
        "lines",
        lineParam,
        "candidates",
      ]),
      handler: candidates,
    },
    {
      route: route(O.match, "POST", ["v1", "bank-statements", "lines", lineParam, "match"]),
      handler: match,
    },
    {
      route: route(O.link, "POST", ["v1", "bank-statements", "lines", lineParam, "link"]),
      handler: link,
    },
    {
      route: route(O.spread, "POST", [
        "v1",
        "bank-statements",
        "payments",
        { param: "paymentId" },
        "spread",
      ]),
      handler: spread,
    },
    {
      route: route(O.combine, "POST", ["v1", "bank-statements", "lines", lineParam, "combine"]),
      handler: combine,
    },
  ];
}
