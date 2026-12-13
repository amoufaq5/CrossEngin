import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { parseDecimal, type ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { z } from "zod";

import {
  BANK_STATEMENT_FORMATS,
  BankStatementUnreadable,
  parseBankStatement,
  type ParsedBankLine,
} from "./bank-statements.js";
import { refusalOf, writtenRecordId, type OperationDispatcher } from "./operation-dispatch.js";

/**
 * Bank statement import and matching (ADR-0504).
 *
 * Four routes, every one of which reads and writes **as the caller**, through the gateway's own
 * handlers: an import is that person's `bankStatementLine.create` per line, a match is their
 * `payment.create` then `submit` then `complete`. So the grants, the write guards (a payment that
 * does not move the line's money is refused by `bankLineMatchGuard`), segregation of duties and the
 * audit rows are the ones a person meets doing the same by hand, and nothing here can do what the
 * caller could not. None of the four is an entity route, so an agent is refused them by the autonomy
 * rule (ADR-0501); an agent reconciles by reading lines and filing `payment.create` requests that
 * name a line, which a person approves.
 */

export const BANK_STATEMENT_OPERATIONS = {
  importStatement: "bankStatements.import",
  reconciliation: "bankStatements.reconciliation",
  candidates: "bankStatements.candidates",
  match: "bankStatements.match",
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
] as const;

/** Most rows a route reads of one entity before refusing rather than answering from a prefix. */
export const BANK_READ_CEILING = 5_000;
/** Most candidates a line is answered with. */
export const BANK_CANDIDATE_LIMIT = 20;

type Rec = Readonly<Record<string, unknown>>;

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

function cents(value: unknown): bigint | null {
  const d = parseDecimal(value);
  if (d === null) return null;
  let u = d.units;
  if (d.scale < 2) u *= 10n ** BigInt(2 - d.scale);
  else if (d.scale > 2) u /= 10n ** BigInt(d.scale - 2);
  return d.negative ? -u : u;
}

function renderCents(c: bigint): string {
  const neg = c < 0n;
  const abs = neg ? -c : c;
  return `${neg ? "-" : ""}${(abs / 100n).toString()}.${(abs % 100n).toString().padStart(2, "0")}`;
}

function str(r: Rec | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** A refusal from a read the route made as the caller, passed back as it was answered. */
class Answered extends Error {
  constructor(readonly output: HandlerOutput) {
    super("answered");
  }
}

export interface BankStatementRoutesWiring {
  readonly now?: () => Date;
}

export function buildBankStatementRoutes(
  wiring: BankStatementRoutesWiring,
  dispatcherOf: () => OperationDispatcher | null,
): readonly ExtraGatewayRoute[] {
  const now = wiring.now ?? (() => new Date());

  interface Caller {
    readonly principal: ResolvedPrincipal;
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
    return { principal, dispatcher, requestId };
  };

  const call = async (
    c: Caller,
    operationId: string,
    params: Record<string, string>,
    body: Rec | null,
    query?: Record<string, string>,
  ) => {
    const r = await c.dispatcher.dispatch({
      operationId,
      principal: c.principal,
      params,
      body,
      ...(query !== undefined ? { query } : {}),
      requestId: c.requestId,
      at: now(),
    });
    if (r.kind === "not_served") {
      throw new Answered(
        refuse(503, "bank_statements_unavailable", `this deployment does not serve ${operationId}`),
      );
    }
    return r.output;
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
  ): Promise<Rec[]> => {
    const rows: Rec[] = [];
    let cursor: string | null = null;
    for (;;) {
      const out = await call(c, `${entity}.list`, {}, null, {
        ...query,
        limit: "500",
        ...(cursor !== null ? { cursor } : {}),
      });
      if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
      const body = out.body as { data?: Rec[]; page?: { nextCursor?: string | null } };
      rows.push(...(body.data ?? []));
      if (rows.length > BANK_READ_CEILING) {
        throw new Answered(
          refuse(
            422,
            "read_ceiling_exceeded",
            `more than ${BANK_READ_CEILING.toString()} rows for ${computing}; narrow it rather than be answered from part of them`,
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
    const accountCurrency = String(account["currency"] ?? "").toUpperCase();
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
    const wrongCurrency = [parsed.currency, ...parsed.lines.map((l) => l.currency)].filter(
      (x): x is string => x !== null && x.toUpperCase() !== accountCurrency,
    );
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
    return json(refused.length === 0 ? 200 : 207, {
      format: parsed.format,
      lines: parsed.lines.length,
      imported,
      alreadyImported,
      refused,
      skippedNotBooked: parsed.skippedNotBooked,
      duplicatesInFile: parsed.duplicatesInFile,
    });
  });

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
    const byLine = new Map<string, Rec>();
    const ids = lines.map((l) => str(l, "id")).filter((x): x is string => x !== null);
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const payments = await listAll(
        c,
        "payment",
        { "bank_statement_line_id[in]": chunk.join(",") },
        "the payments recording statement lines",
      );
      for (const p of payments) {
        const lineId = str(p, "bank_statement_line_id");
        if (lineId !== null) byLine.set(lineId, p);
      }
    }
    const rows = lines
      .map((l): Rec & { readonly matchedPayment: Rec | null } => {
        const p = byLine.get(String(l["id"]));
        return {
          ...l,
          matchedPayment:
            p === undefined
              ? null
              : {
                  id: p["id"],
                  paymentNumber: p["payment_number"] ?? null,
                  state: p["state"] ?? null,
                },
        };
      })
      .filter((r) => status === "all" || (status === "matched") === (r.matchedPayment !== null))
      .sort((a, b) =>
        String(b["booking_date"] ?? "").localeCompare(String(a["booking_date"] ?? "")),
      );
    return json(200, {
      data: rows,
      totals: {
        lines: lines.length,
        matched: lines.filter((l) => byLine.has(String(l["id"]))).length,
      },
    });
  });

  // ---- candidates ------------------------------------------------------------------------------

  interface Candidate {
    readonly documentType: "invoice" | "bill";
    readonly documentId: string;
    readonly number: string | null;
    readonly outstanding: string;
    readonly dueDate: string | null;
    readonly state: string | null;
    readonly referenceMatches: boolean;
  }

  const OPEN = { invoice: ["sent", "overdue"], bill: ["approved", "overdue"] } as const;

  const candidatesFor = async (c: Caller, line: Rec): Promise<Candidate[]> => {
    const amount = cents(line["amount"]);
    if (amount === null || amount === 0n) return [];
    const documentType = amount > 0n ? "invoice" : "bill";
    const magnitude = amount > 0n ? amount : -amount;
    const currency = String(line["currency"] ?? "").toUpperCase();
    const entity = documentType;
    const docs = (
      await listAll(
        c,
        entity,
        { "state[in]": OPEN[documentType].join(",") },
        `the open ${documentType}s`,
      )
    ).filter(
      (d) =>
        String(d["currency"] ?? "").toUpperCase() === currency &&
        (documentType === "bill" || (d["document_type"] ?? "invoice") !== "credit_note"),
    );
    if (docs.length === 0) return [];
    const refField = documentType === "invoice" ? "invoice_id" : "bill_id";
    const applied = new Map<string, bigint>();
    const payments = await listAll(
      c,
      "payment",
      { state: "completed", direction: documentType === "invoice" ? "inbound" : "outbound" },
      "the completed payments",
    );
    for (const p of payments) {
      const ref = str(p, refField);
      const a = cents(p["amount"]);
      if (ref !== null && a !== null && a > 0n) applied.set(ref, (applied.get(ref) ?? 0n) + a);
    }
    const haystack =
      `${String(line["reference"] ?? "")} ${String(line["description"] ?? "")}`.toUpperCase();
    const numberField = documentType === "invoice" ? "invoice_number" : "bill_number";
    const out: Candidate[] = [];
    for (const d of docs) {
      const id = str(d, "id");
      const total = cents(d["total"]);
      if (id === null || total === null) continue;
      const withholding = cents(d["withholding_total"]) ?? 0n;
      const outstanding = total - withholding - (applied.get(id) ?? 0n);
      if (outstanding !== magnitude) continue;
      const number = str(d, numberField);
      out.push({
        documentType,
        documentId: id,
        number,
        outstanding: renderCents(outstanding),
        dueDate: str(d, "due_date"),
        state: str(d, "state"),
        referenceMatches: number !== null && haystack.includes(number.toUpperCase()),
      });
    }
    out.sort(
      (a, b) =>
        Number(b.referenceMatches) - Number(a.referenceMatches) ||
        String(a.dueDate).localeCompare(String(b.dueDate)),
    );
    return out.slice(0, BANK_CANDIDATE_LIMIT);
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

  const matchedPaymentOf = async (c: Caller, lineId: string): Promise<Rec | null> => {
    const rows = await listAll(
      c,
      "payment",
      { bank_statement_line_id: lineId },
      "the payment recording this line",
    );
    return rows[0] ?? null;
  };

  const candidates: Handler = guarded(async ({ principal, params, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const l = await lineFor(c, params["lineId"]);
    const existing = await matchedPaymentOf(c, String(l["id"]));
    return json(200, {
      line: l,
      matchedPayment: existing,
      candidates: existing === null ? await candidatesFor(c, l) : [],
    });
  });

  // ---- match -----------------------------------------------------------------------------------

  const MatchBody = z
    .object({
      documentType: z.enum(["invoice", "bill"]),
      documentId: z.string().min(1).max(64),
    })
    .strict();

  const match: Handler = guarded(async ({ principal, params, parsedBody, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const body = MatchBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const l = await lineFor(c, params["lineId"]);
    const lineId = String(l["id"]);
    const existing = await matchedPaymentOf(c, lineId);
    if (existing !== null) {
      return refuse(
        409,
        "bank_line_already_matched",
        `this line is already recorded by payment ${String(existing["payment_number"] ?? existing["id"])}`,
      );
    }
    const amount = cents(l["amount"]);
    if (amount === null || amount === 0n)
      return refuse(422, "bank_match_amount_differs", "the line has no amount to match");
    const inbound = amount > 0n;
    if ((body.data.documentType === "invoice") !== inbound) {
      return refuse(
        422,
        "bank_match_amount_differs",
        inbound
          ? "money in settles an invoice, not a bill"
          : "money out settles a bill, not an invoice",
      );
    }
    const doc = await read(c, body.data.documentType, body.data.documentId);
    if (doc === null)
      return refuse(
        404,
        "bank_match_document_unknown",
        `no ${body.data.documentType} with that id is visible to you`,
      );
    const owed = (await candidatesFor(c, l)).find((x) => x.documentId === body.data.documentId);
    if (owed === undefined) {
      return refuse(
        422,
        "bank_match_amount_differs",
        `the ${body.data.documentType} is not open in the line's currency with exactly the line's amount outstanding; record a part payment by hand`,
      );
    }
    const magnitude = renderCents(inbound ? amount : -amount);
    const created = await call(
      c,
      "payment.create",
      {},
      {
        direction: inbound ? "inbound" : "outbound",
        method: "bank_transfer",
        amount: magnitude,
        currency: String(l["currency"] ?? "").toUpperCase(),
        [body.data.documentType === "invoice" ? "invoice_id" : "bill_id"]: body.data.documentId,
        ...(body.data.documentType === "invoice" && str(doc, "account_id") !== null
          ? { account_id: str(doc, "account_id") }
          : {}),
        bank_statement_line_id: lineId,
        ...(str(l, "reference") !== null ? { reference: str(l, "reference") } : {}),
      },
    );
    const paymentId = writtenRecordId(created);
    if (paymentId === null) return created;
    // Submit and complete as the same person. A refusal at either step (segregation of duties, a
    // closed period) leaves the payment where it stopped and says so: the line is still matched,
    // because the payment names it, and a person finishes it from the payment itself.
    let state = "draft";
    for (const step of ["submit", "complete"] as const) {
      const out = await call(c, `payment.${step}`, { id: paymentId }, {});
      const r = refusalOf(out);
      if (r !== null) {
        return json(201, { paymentId, state, stoppedAt: step, refusal: r });
      }
      state = step === "submit" ? "pending" : "completed";
    }
    return json(201, { paymentId, state });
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
  ];
}
