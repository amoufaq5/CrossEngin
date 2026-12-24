import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";
import {
  moneyUnits,
  parseDecimal,
  type ExtraGatewayRoute,
  type OpenApiRouteRefusal,
} from "@crossengin/operate-runtime";
import { z } from "zod";

import { refusalOf, writtenRecordId, type OperationDispatcher } from "./operation-dispatch.js";

/**
 * The sales routes beside the entity CRUD (ADR-0565): converting a qualified lead into a customer
 * account, a contact and an opportunity, and the weighted pipeline forecast.
 *
 * Both read and write **as the caller**, through the gateway's own handlers (the dispatcher of
 * ADR-0502), so the grants, the write mask, the guards and the audit rows are the ones a person meets
 * doing the same by hand, and neither route can do what its caller could not. Neither is an entity
 * route, so an agent is refused them by the autonomy rule (ADR-0501).
 *
 * The one thing the dispatcher does not do is the gateway's response redaction: a handler's body comes
 * back with every field. So each route asks the manifest whether the caller may read a field before
 * using it — the conversion copies a lead's name, email and phone into the records it creates, and
 * the forecast sums opportunity amounts — and a field the caller may not read is not copied, or the
 * forecast refuses, rather than leaking it through a record or a total.
 */

export const CRM_OPERATIONS = {
  convertLead: "crm.convertLead",
  forecast: "crm.forecast",
} as const;

export const CRM_REFUSAL_CODES = [
  "crm_unavailable",
  "crm_convert_invalid",
  "crm_lead_not_found",
  "crm_lead_not_qualified",
  "crm_lead_already_converted",
  "crm_account_not_found",
  "crm_contact_not_found",
  "crm_contact_other_account",
  "crm_forecast_invalid",
  "crm_forecast_amount_not_readable",
] as const;

/** Most opportunities the forecast reads before refusing rather than answering from part of them. */
export const CRM_FORECAST_READ_CEILING = 10_000;

/**
 * The probability an open stage stands for when an opportunity carries none (`probability_pct` 0, the
 * field's default). A forecast weighting every new opportunity at zero would say the pipeline is
 * worth nothing until someone types a figure, so the stage speaks for it — and the answer says how
 * many opportunities were weighted that way.
 */
export const STAGE_DEFAULT_PROBABILITY_PCT: Readonly<Record<string, number>> = Object.freeze({
  prospecting: 10,
  qualification: 25,
  proposal: 50,
  negotiation: 75,
});

const OPEN_STAGES: ReadonlySet<string> = new Set(Object.keys(STAGE_DEFAULT_PROBABILITY_PCT));

/** The lead fields a conversion copies, and where each lands. */
const COPIED_LEAD_FIELDS = ["full_name", "company", "email", "phone"] as const;

/** Classifications a field reads as withheld when no per-field grant names the caller (ADR-0339). */
const SENSITIVE_CLASSES: ReadonlySet<string> = new Set([
  "pii",
  "phi",
  "commercial_sensitive",
  "regulated",
  "confidential",
]);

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

function str(r: Rec | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.trim().length > 0 ? v : null;
}

/** Whether the manifest declares what the CRM routes read and write. */
export function crmRoutesWired(manifest: Manifest): boolean {
  const names = new Set((manifest.entities ?? []).map((e) => e.name));
  const lead = (manifest.entities ?? []).find((e) => e.name === "Lead");
  const leadFields = new Set(
    lead === undefined ? [] : resolvedFields(lead, manifest.traits ?? []).map((f) => f.name),
  );
  return (
    ["Lead", "Account", "Contact", "Opportunity"].every((n) => names.has(n)) &&
    ["converted_account_id", "converted_contact_id", "converted_opportunity_id"].every((f) =>
      leadFields.has(f),
    )
  );
}

/**
 * Whether a role set may read one field of an entity, by the manifest alone: a per-field `read` grant
 * names the roles, an obligation-carrying grant is read as not granted (nothing here discharges it),
 * and a sensitive-classified field with no grant is withheld — the classification default with no
 * deployment policy in hand, which is the stricter of the two answers a deployment could give.
 */
export function fieldReadableByRoles(
  manifest: Manifest,
  entity: string,
  field: string,
  roles: ReadonlySet<string>,
): boolean {
  const grant = manifest.permissions?.[entity]?.fields?.[field]?.read;
  if (grant !== undefined) {
    if (grant.abac !== undefined) return false;
    return (grant.roles ?? []).some((r) => roles.has(r));
  }
  const declared = (manifest.entities ?? [])
    .find((e) => e.name === entity)
    ?.fields.find((f) => f.name === field);
  const classification = declared?.classification;
  return classification === undefined || !SENSITIVE_CLASSES.has(classification);
}

/** "Mary Ann Jones" → ["Mary Ann", "Jones"]; one word is a family name with an empty given name. */
export function splitFullName(full: string): { readonly given: string; readonly family: string } {
  const parts = full
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0) return { given: "", family: "" };
  if (parts.length === 1) return { given: parts[0]!, family: parts[0]! };
  return { given: parts.slice(0, -1).join(" "), family: parts[parts.length - 1]! };
}

/** A weighted amount in ledger units: `amount × pct / 100`, rounded half away from zero. */
export function weightedUnits(amount: bigint, pctHundredths: bigint): bigint {
  const numerator = amount * pctHundredths;
  const denominator = 10_000n;
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const q = (abs + denominator / 2n) / denominator;
  return negative ? -q : q;
}

/** Ledger units (thousandths, ADR-0528) as a decimal string. */
export function renderLedgerUnits(u: bigint): string {
  const negative = u < 0n;
  const text = (negative ? -u : u).toString().padStart(4, "0");
  return `${negative ? "-" : ""}${text.slice(0, -3)}.${text.slice(-3)}`;
}

/** A probability as hundredths of a percent, or null when it is no decimal in 0..100. */
function pctHundredths(value: unknown): bigint | null {
  const d = parseDecimal(value);
  if (d === null || d.negative) return null;
  let u = d.units;
  if (d.scale < 2) u *= 10n ** BigInt(2 - d.scale);
  else if (d.scale > 2) u /= 10n ** BigInt(d.scale - 2);
  return u > 10_000n ? null : u;
}

export interface CrmRoutesWiring {
  readonly manifest: Manifest;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  readonly now?: () => Date;
}

/** A refusal from a read or write the route made as the caller, passed back as it was answered. */
class Answered extends Error {
  constructor(readonly output: HandlerOutput) {
    super("answered");
  }
}

/** One write of the conversion refused inside its transaction; thrown so the transaction rolls back. */
class StepRefused extends Error {
  constructor(
    readonly step: string,
    readonly output: HandlerOutput,
  ) {
    super("step refused");
  }
}

// `crm_unavailable` (503) is deliberately undeclared: every operation's 503 is described once, by the
// gateway's own unavailable component, and a route-own 503 would split that description per route.
export const CRM_ROUTE_REFUSALS: Readonly<
  Record<keyof typeof CRM_OPERATIONS, readonly OpenApiRouteRefusal[]>
> = {
  convertLead: [
    {
      status: "400",
      code: "crm_convert_invalid",
      sentence: "The body is not a conversion request.",
    },
    {
      status: "404",
      code: "crm_lead_not_found",
      sentence: "No lead with this id is visible to the caller.",
    },
    {
      status: "404",
      code: "crm_account_not_found",
      sentence: "The account to link to is not visible to the caller.",
    },
    {
      status: "404",
      code: "crm_contact_not_found",
      sentence: "The contact to link to is not visible to the caller.",
    },
    {
      status: "409",
      code: "crm_lead_not_qualified",
      sentence: "Only a qualified lead is converted.",
    },
    {
      status: "409",
      code: "crm_lead_already_converted",
      sentence: "The lead was converted already.",
    },
    {
      status: "422",
      code: "crm_contact_other_account",
      sentence: "The contact to link to belongs to another account.",
    },
  ],
  forecast: [
    {
      status: "400",
      code: "crm_forecast_invalid",
      sentence: "A query parameter is not a month or an id.",
    },
    {
      status: "403",
      code: "crm_forecast_amount_not_readable",
      sentence: "The caller may not read opportunity amounts.",
    },
  ],
};

export function buildCrmRoutes(
  wiring: CrmRoutesWiring,
  dispatcherOf: () => OperationDispatcher | null,
): readonly ExtraGatewayRoute[] {
  const now = wiring.now ?? (() => new Date());
  const manifest = wiring.manifest;

  interface Caller {
    readonly principal: ResolvedPrincipal;
    readonly tenantId: string;
    readonly roles: ReadonlySet<string>;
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
      return refuse(503, "crm_unavailable", "this gateway is not ready to answer");
    const r = wiring.principalRoles(principal);
    const roles = new Set<string>([r.primaryRole, ...(r.secondaryRoles ?? [])]);
    return { principal, tenantId: principal.tenantId, roles, dispatcher, requestId };
  };

  const dispatch = async (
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
    if (r.kind === "not_served")
      throw new Answered(
        refuse(503, "crm_unavailable", `this deployment does not serve ${operationId}`),
      );
    return r.output;
  };

  /** A record read as the caller, or null when it is not there for them. */
  const read = async (c: Caller, entity: string, id: string): Promise<Rec | null> => {
    const out = await dispatch(c, `${entity}.read`, { id }, null);
    if (out.kind === "json" && out.status === 404) return null;
    if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
    return out.body as Rec;
  };

  /** A write inside the conversion's transaction: its record's id, or a thrown refusal that rolls it back. */
  const write = async (
    c: Caller,
    step: string,
    operationId: string,
    params: Record<string, string>,
    body: Rec | null,
  ): Promise<string> => {
    const out = await dispatch(c, operationId, params, body);
    if (refusalOf(out) !== null) throw new StepRefused(step, out);
    const id = writtenRecordId(out);
    if (id === null)
      throw new StepRefused(
        step,
        refuse(503, "crm_unavailable", `${operationId} answered no record`),
      );
    return id;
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

  // ---- lead conversion -------------------------------------------------------------------------

  const Overrides = z.record(z.unknown());
  const ConvertBody = z
    .object({
      accountId: z.string().min(1).max(64).optional(),
      account: Overrides.optional(),
      contactId: z.string().min(1).max(64).optional(),
      contact: Overrides.nullable().optional(),
      opportunity: Overrides.nullable().optional(),
    })
    .strict()
    .refine((b) => !(b.accountId !== undefined && b.account !== undefined), {
      message: "name an existing account (accountId) or describe a new one (account), not both",
    })
    .refine((b) => !(b.contactId !== undefined && b.contact !== undefined && b.contact !== null), {
      message: "name an existing contact (contactId) or describe a new one (contact), not both",
    });

  const convertLead: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const parsed = ConvertBody.safeParse(input.parsedBody ?? {});
    if (!parsed.success) {
      return refuse(
        400,
        "crm_convert_invalid",
        parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
      );
    }
    const body = parsed.data;
    const leadId = input.params["leadId"] ?? "";
    const lead = await read(c, "lead", leadId);
    if (lead === null)
      return refuse(404, "crm_lead_not_found", "no lead with this id is visible to you");
    const state = str(lead, "state");
    if (state === "converted" || str(lead, "converted_account_id") !== null) {
      return refuse(409, "crm_lead_already_converted", "this lead was converted already");
    }
    if (state !== "qualified") {
      return refuse(
        409,
        "crm_lead_not_qualified",
        `only a qualified lead is converted; this one is ${state ?? "in no state"}`,
      );
    }

    // What the caller may see of the lead is what may travel into the records it creates.
    const copy = (f: (typeof COPIED_LEAD_FIELDS)[number]): string | null =>
      fieldReadableByRoles(manifest, "Lead", f, c.roles) ? str(lead, f) : null;
    const copied = {
      full_name: copy("full_name"),
      company: copy("company"),
      email: copy("email"),
      phone: copy("phone"),
    };

    let account: Rec | null = null;
    if (body.accountId !== undefined) {
      account = await read(c, "account", body.accountId);
      if (account === null)
        return refuse(404, "crm_account_not_found", "the account to link to is not visible to you");
    }
    let contact: Rec | null = null;
    if (body.contactId !== undefined) {
      contact = await read(c, "contact", body.contactId);
      if (contact === null)
        return refuse(404, "crm_contact_not_found", "the contact to link to is not visible to you");
      if (account === null || str(contact, "account_id") !== str(account, "id")) {
        return refuse(
          422,
          "crm_contact_other_account",
          "the contact to link to belongs to another account than the one this lead converts to",
        );
      }
    }

    const atomically = c.dispatcher.atomically;
    if (atomically === null) {
      return refuse(
        503,
        "crm_unavailable",
        "this deployment's store cannot convert a lead in one transaction",
      );
    }
    const displayName = copied.company ?? copied.full_name ?? null;
    const result: {
      account: { id: string; created: boolean } | null;
      contact: { id: string; created: boolean } | null;
      opportunity: { id: string } | null;
    } = {
      account: null,
      contact: null,
      opportunity: null,
    };
    try {
      await atomically(c.tenantId, async () => {
        const accountId =
          account !== null
            ? str(account, "id")!
            : await write(
                c,
                "the account",
                "account.create",
                {},
                {
                  ...(displayName !== null ? { name: displayName } : {}),
                  ...(copied.email !== null ? { billing_email: copied.email } : {}),
                  ...body.account,
                },
              );
        result.account = { id: accountId, created: account === null };
        if (contact !== null) {
          result.contact = { id: str(contact, "id")!, created: false };
        } else if (body.contact !== null) {
          const names = copied.full_name !== null ? splitFullName(copied.full_name) : null;
          const contactId = await write(
            c,
            "the contact",
            "contact.create",
            {},
            {
              account_id: accountId,
              ...(names !== null ? { given_name: names.given, family_name: names.family } : {}),
              ...(copied.email !== null ? { email: copied.email } : {}),
              ...(copied.phone !== null ? { phone: copied.phone } : {}),
              is_primary: true,
              ...(body.contact ?? {}),
            },
          );
          result.contact = { id: contactId, created: true };
        }
        if (body.opportunity !== null) {
          const ownerId = str(lead, "owner_id");
          const opportunityId = await write(
            c,
            "the opportunity",
            "opportunity.create",
            {},
            {
              ...(displayName !== null ? { name: displayName } : {}),
              account_id: accountId,
              ...(ownerId !== null ? { owner_id: ownerId } : {}),
              ...(body.opportunity ?? {}),
            },
          );
          result.opportunity = { id: opportunityId };
        }
        await write(
          c,
          "the lead",
          "lead.update",
          { id: leadId },
          {
            converted_account_id: accountId,
            ...(result.contact !== null ? { converted_contact_id: result.contact.id } : {}),
            ...(result.opportunity !== null
              ? { converted_opportunity_id: result.opportunity.id }
              : {}),
          },
        );
        await write(c, "the lead", "lead.convert", { id: leadId }, null);
      });
    } catch (err) {
      if (!(err instanceof StepRefused)) throw err;
      const out = err.output;
      const status = out.kind === "json" ? out.status : 500;
      const refused = refusalOf(out);
      const original =
        out.kind === "json" && typeof out.body === "object" && out.body !== null
          ? (out.body as Rec)
          : {};
      return json(status, {
        ...original,
        detail: `creating or updating ${err.step} was refused${refused?.detail ? `: ${refused.detail}` : ""} — nothing in this conversion was recorded`,
        step: err.step,
      });
    }
    return json(201, { leadId, ...result });
  });

  // ---- forecast ---------------------------------------------------------------------------------

  const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
  const ID = /^[A-Za-z0-9_-]{1,64}$/;

  const forecast: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const q = (name: string): string | null => {
      const v = input.request.query[name];
      const s = Array.isArray(v) ? v[0] : v;
      return typeof s === "string" && s.length > 0 ? s : null;
    };
    const from = q("from");
    const to = q("to");
    const owner = q("owner");
    if (
      (from !== null && !MONTH.test(from)) ||
      (to !== null && !MONTH.test(to)) ||
      (owner !== null && !ID.test(owner))
    ) {
      return refuse(
        400,
        "crm_forecast_invalid",
        "from and to are months (YYYY-MM) and owner is an employee id",
      );
    }
    if (!fieldReadableByRoles(manifest, "Opportunity", "amount", c.roles)) {
      return refuse(
        403,
        "crm_forecast_amount_not_readable",
        "your roles may not read opportunity amounts, so no forecast built from them is shown",
      );
    }
    const rows: Rec[] = [];
    let cursor: string | null = null;
    for (;;) {
      const out = await dispatch(c, "opportunity.list", {}, null, {
        limit: "500",
        ...(cursor !== null ? { cursor } : {}),
      });
      if (out.kind !== "json" || out.status >= 400) return out;
      const page = out.body as { data?: Rec[]; page?: { nextCursor?: string | null } };
      rows.push(...(page.data ?? []));
      if (rows.length > CRM_FORECAST_READ_CEILING) {
        return refuse(
          422,
          "read_ceiling_exceeded",
          `more than ${CRM_FORECAST_READ_CEILING.toString()} opportunities; narrow the forecast rather than be answered from part of them`,
        );
      }
      cursor = page.page?.nextCursor ?? null;
      if (cursor === null) break;
    }

    type Bucket = { count: number; pipeline: bigint; weighted: bigint; won: bigint };
    const blank = (): Bucket => ({ count: 0, pipeline: 0n, weighted: 0n, won: 0n });
    const byMonth = new Map<string, Bucket>();
    const byOwner = new Map<string, Bucket>();
    const totals = new Map<string, Bucket>();
    let stageDefaulted = 0;
    let unreadable = 0;
    for (const o of rows) {
      const stage = str(o, "stage");
      const isOpen = stage !== null && OPEN_STAGES.has(stage);
      if (!isOpen && stage !== "won") continue;
      const ownerId = str(o, "owner_id");
      if (owner !== null && ownerId !== owner) continue;
      const close = str(o, "expected_close_date")?.slice(0, 7) ?? null;
      if (close !== null && ((from !== null && close < from) || (to !== null && close > to)))
        continue;
      if (close === null && (from !== null || to !== null)) continue;
      const amount = moneyUnits(o["amount"]);
      const currency = str(o, "currency");
      if (amount === null || currency === null) {
        unreadable += 1;
        continue;
      }
      let weighted = 0n;
      if (isOpen) {
        let pct = pctHundredths(o["probability_pct"]);
        if (pct === null || pct === 0n) {
          pct = BigInt(STAGE_DEFAULT_PROBABILITY_PCT[stage] ?? 0) * 100n;
          stageDefaulted += 1;
        }
        weighted = weightedUnits(amount, pct);
      }
      const add = (map: Map<string, Bucket>, key: string): void => {
        const b = map.get(key) ?? blank();
        if (isOpen) {
          b.count += 1;
          b.pipeline += amount;
          b.weighted += weighted;
        } else {
          b.won += amount;
        }
        map.set(key, b);
      };
      add(byMonth, `${currency}|${close ?? "unscheduled"}`);
      add(byOwner, `${currency}|${ownerId ?? "unassigned"}`);
      add(totals, currency);
    }
    const render = (b: Bucket) => ({
      openCount: b.count,
      pipeline: renderLedgerUnits(b.pipeline),
      weighted: renderLedgerUnits(b.weighted),
      won: renderLedgerUnits(b.won),
    });
    const split = (key: string): [string, string] => {
      const i = key.indexOf("|");
      return [key.slice(0, i), key.slice(i + 1)];
    };
    return json(200, {
      // Amounts are summed per currency and never converted: a forecast at today's rate would claim
      // a precision it does not have, and a missing rate would otherwise be guessed.
      currencies: [...totals.keys()]
        .sort()
        .map((currency) => ({ currency, ...render(totals.get(currency)!) })),
      byMonth: [...byMonth.entries()]
        .map(([k, b]) => {
          const [currency, month] = split(k);
          return { currency, month, ...render(b) };
        })
        .sort((a, b) => a.currency.localeCompare(b.currency) || a.month.localeCompare(b.month)),
      byOwner: [...byOwner.entries()]
        .sort(
          ([ka, a], [kb, b]) =>
            split(ka)[0].localeCompare(split(kb)[0]) ||
            (b.weighted > a.weighted ? 1 : b.weighted < a.weighted ? -1 : 0),
        )
        .map(([k, b]) => {
          const [currency, ownerId] = split(k);
          return { currency, ownerId: ownerId === "unassigned" ? null : ownerId, ...render(b) };
        }),
      stageDefaultedCount: stageDefaulted,
      stageDefaults: STAGE_DEFAULT_PROBABILITY_PCT,
      unreadableCount: unreadable,
      from,
      to,
      owner,
    });
  });

  return [
    {
      route: route(CRM_OPERATIONS.convertLead, "POST", [
        "v1",
        "crm",
        "leads",
        { param: "leadId" },
        "convert",
      ]),
      handler: convertLead,
      refusals: CRM_ROUTE_REFUSALS.convertLead,
    },
    {
      route: route(CRM_OPERATIONS.forecast, "GET", ["v1", "crm", "forecast"]),
      handler: forecast,
      refusals: CRM_ROUTE_REFUSALS.forecast,
    },
  ];
}
