import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  SHARED_ROUTE_REFUSALS,
  type ExtraGatewayRoute,
  type OpenApiRouteRefusal,
} from "@crossengin/operate-runtime";
import { z } from "zod";

import {
  BANK_FEED_PROVIDERS,
  BANK_FEED_SYNC_INTERVAL_MAX_MINUTES,
  BANK_FEED_SYNC_INTERVAL_MIN_MINUTES,
  type BankFeedProvider,
} from "./bank-feed-model.js";
import { BankFeedRefusal, type BankFeedService } from "./bank-feed-service.js";

/**
 * The bank-feed routes (ADR-0616): connect a source, finish its consent, list what it reaches, link
 * one of its accounts to a bank account, sync now, and disconnect. Every one needs a person holding a
 * `--bank-feed-admin-role` role: a feed writes statement lines into the company's books on a schedule,
 * which is the bank-statement import's privilege held standing, so an api-key or an agent is refused.
 * Every route that changes something is recorded in the company's audit trail before it is made
 * (`BANK_FEED_AUDITED_OPERATIONS`, ADR-0660).
 */

export const BANK_FEED_OPERATIONS = {
  overview: "bankFeeds.overview",
  connect: "bankFeeds.connect",
  complete: "bankFeeds.complete",
  accounts: "bankFeeds.accounts",
  reconnect: "bankFeeds.reconnect",
  disconnect: "bankFeeds.disconnect",
  stopRevocation: "bankFeeds.stopRevocation",
  refreshConsent: "bankFeeds.refreshConsent",
  link: "bankFeeds.link",
  unlink: "bankFeeds.unlink",
  sync: "bankFeeds.sync",
  interval: "bankFeeds.interval",
} as const;

/**
 * What each route is recorded under (ADR-0660), a total map so a new route has to say. Every route
 * that changes something is recorded **before** the change and refused 503 when it cannot be, the
 * rule every other privileged route here follows (ADR-0313): a feed writes statement lines into the
 * books on a schedule and hands a bank's consent to a provider, and a change to that with no record
 * of who made it is the thing an audit trail exists to prevent. The two reads are `null`.
 *
 * A row carries the act, the person, and ids this system minted (a connection, a link, a bank
 * account) or the provider's name — never an account number, a sort code, a token, a consent or the
 * body a provider was given, because the trail outlives the connection and is read by people the
 * bank never authorised.
 */
export const BANK_FEED_AUDITED_OPERATIONS: Readonly<
  Record<keyof typeof BANK_FEED_OPERATIONS, string | null>
> = {
  overview: null,
  accounts: null,
  connect: "finance.bank_feed.connect_requested",
  complete: "finance.bank_feed.consent_completed",
  reconnect: "finance.bank_feed.reconnect_requested",
  disconnect: "finance.bank_feed.disconnect_requested",
  stopRevocation: "finance.bank_feed.revocation_stopped",
  refreshConsent: "finance.bank_feed.consent_checked",
  link: "finance.bank_feed.account_linked",
  unlink: "finance.bank_feed.account_unlinked",
  sync: "finance.bank_feed.sync_requested",
  interval: "finance.bank_feed.interval_set",
};

/**
 * The refusals each route declares in the API description (ADR-0664): `audit_unavailable` on exactly
 * the routes {@link BANK_FEED_AUDITED_OPERATIONS} records before acting, derived from it so a route
 * that starts recording declares the refusal with it, and a read declares none.
 */
export function bankFeedRouteRefusals(
  key: keyof typeof BANK_FEED_OPERATIONS,
): readonly OpenApiRouteRefusal[] {
  return BANK_FEED_AUDITED_OPERATIONS[key] === null ? [] : [SHARED_ROUTE_REFUSALS.auditUnavailable];
}

/** One recorded bank-feed act. `detail` holds only the values named in each route, never a body. */
export interface BankFeedAuditEvent {
  readonly tenantId: string;
  readonly personId: string;
  readonly operation: string;
  readonly entity: "BankFeedConnection" | "BankFeedLink";
  /** A connection or link id; for `connect`, which has no connection yet, the provider's name. */
  readonly entityId: string;
  readonly detail: Readonly<Record<string, string | number | null>>;
  readonly at: string;
}

export interface BankFeedRoutesContext {
  readonly service: BankFeedService;
  readonly providers: readonly BankFeedProvider[];
  readonly adminRoles: ReadonlySet<string>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** The bank account as the system reads it, for comparing its identifier with the provider's. */
  readonly readBankAccount: (
    tenantId: string,
    id: string,
  ) => Promise<Readonly<Record<string, unknown>> | null>;
  /** Records an act before it is made; throws when it cannot, and the act is then refused 503. */
  readonly audit: (event: BankFeedAuditEvent) => Promise<void>;
  readonly now?: () => Date;
}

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
      : { kind: "parameter", name: s.param, pattern: "[a-z0-9_]{1,64}" },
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

const ConnectBody = z
  .object({
    provider: z.enum(BANK_FEED_PROVIDERS),
    input: z.record(z.unknown()).default({}),
  })
  .strict();

const CompleteBody = z.object({ returned: z.record(z.string().max(4096)).default({}) }).strict();

const LinkBody = z
  .object({
    connectionId: z.string().regex(/^bfc_[0-9a-f]{32}$/),
    providerAccountId: z.string().min(1).max(200),
    bankAccountId: z.string().min(1).max(64),
  })
  .strict();

/** `minutes`: the least time between two scheduled syncs, or null for every run (ADR-0619). */
const IntervalBody = z
  .object({
    minutes: z
      .number()
      .int()
      .min(BANK_FEED_SYNC_INTERVAL_MIN_MINUTES)
      .max(BANK_FEED_SYNC_INTERVAL_MAX_MINUTES)
      .nullable(),
  })
  .strict();

export function buildBankFeedRoutes(ctx: BankFeedRoutesContext): readonly ExtraGatewayRoute[] {
  const admit = (
    principal: ResolvedPrincipal | null,
  ): { tenantId: string; personId: string } | HandlerOutput => {
    const tenantId = principal?.tenantId ?? null;
    if (principal === null || tenantId === null)
      return refuse(401, "tenant_required", "request principal has no tenant");
    const personId = principalUserId(principal);
    if (personId === null)
      return refuse(403, "principal_names_no_person", "only a person may manage bank feeds");
    const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
    if (![primaryRole, ...(secondaryRoles ?? [])].some((r) => ctx.adminRoles.has(r))) {
      return refuse(403, "forbidden", "managing bank feeds needs a --bank-feed-admin-role role");
    }
    return { tenantId, personId };
  };

  const handle =
    (
      fn: (
        input: Parameters<Handler>[0],
        who: { tenantId: string; personId: string },
      ) => Promise<HandlerOutput>,
    ): Handler =>
    async (input) => {
      const who = admit(input.principal);
      if ("kind" in who) return who;
      try {
        return await fn(input, who);
      } catch (err) {
        if (err instanceof BankFeedRefusal) return refuse(err.status, err.code, err.detail);
        throw err;
      }
    };

  const param = (input: Parameters<Handler>[0], name: string): string => input.params[name] ?? "";

  const now = ctx.now ?? (() => new Date());
  /** Null when the act is recorded; otherwise the 503 to answer instead of making it. */
  const record = async (
    key: keyof typeof BANK_FEED_OPERATIONS,
    who: { tenantId: string; personId: string },
    entity: BankFeedAuditEvent["entity"],
    entityId: string,
    detail: BankFeedAuditEvent["detail"] = {},
  ): Promise<HandlerOutput | null> => {
    const operation = BANK_FEED_AUDITED_OPERATIONS[key];
    if (operation === null) return null;
    try {
      await ctx.audit({
        tenantId: who.tenantId,
        personId: who.personId,
        operation,
        entity,
        entityId,
        detail,
        at: now().toISOString(),
      });
      return null;
    } catch {
      return refuse(
        503,
        "audit_unavailable",
        "the bank-feed change could not be recorded, so it was not made",
      );
    }
  };

  const overview = handle(async (_input, who) =>
    json(200, {
      providers: ctx.providers.map((p) => ({ name: p.name, environment: p.environment })),
      ...(await ctx.service.overview(who.tenantId)),
    }),
  );

  const connect = handle(async (input, who) => {
    const body = ConnectBody.safeParse(input.parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    // The provider's input is not recorded: for some sources it carries an account identifier.
    const refused = await record("connect", who, "BankFeedConnection", body.data.provider, {
      provider: body.data.provider,
    });
    if (refused !== null) return refused;
    return json(
      201,
      await ctx.service.connect(who.tenantId, body.data.provider, body.data.input, who.personId),
    );
  });

  const complete = handle(async (input, who) => {
    const body = CompleteBody.safeParse(input.parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    // What the bank returned (a code, a consent token) is a credential and is not recorded.
    const refused = await record(
      "complete",
      who,
      "BankFeedConnection",
      param(input, "connectionId"),
    );
    if (refused !== null) return refused;
    return json(200, {
      connection: await ctx.service.complete(
        who.tenantId,
        param(input, "connectionId"),
        body.data.returned,
      ),
    });
  });

  const accounts = handle(async (input, who) =>
    json(200, { accounts: await ctx.service.accounts(who.tenantId, param(input, "connectionId")) }),
  );

  const reconnect = handle(async (input, who) => {
    const id = param(input, "connectionId");
    const refused = await record("reconnect", who, "BankFeedConnection", id);
    if (refused !== null) return refused;
    return json(200, await ctx.service.reconnect(who.tenantId, id));
  });

  // The answer names what the provider did, so a revocation that failed is seen by the person who asked.
  const disconnect = handle(async (input, who) => {
    const id = param(input, "connectionId");
    const refused = await record("disconnect", who, "BankFeedConnection", id);
    if (refused !== null) return refused;
    return json(200, await ctx.service.disconnect(who.tenantId, id));
  });

  // Stops retrying a revocation that failed at disconnect and forgets what was kept for it (ADR-0631).
  const stopRevocation = handle(async (input, who) => {
    const id = param(input, "connectionId");
    const refused = await record("stopRevocation", who, "BankFeedConnection", id);
    if (refused !== null) return refused;
    return json(200, { connection: await ctx.service.stopRevocation(who.tenantId, id) });
  });

  // Asks the provider for the consent's dates now, for a date the console calls unconfirmed (ADR-0652).
  const refreshConsent = handle(async (input, who) => {
    const id = param(input, "connectionId");
    const refused = await record("refreshConsent", who, "BankFeedConnection", id);
    if (refused !== null) return refused;
    return json(200, { connection: await ctx.service.refreshConsent(who.tenantId, id) });
  });

  const interval = handle(async (input, who) => {
    const body = IntervalBody.safeParse(input.parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const refused = await record("interval", who, "BankFeedLink", param(input, "linkId"), {
      minutes: body.data.minutes,
    });
    if (refused !== null) return refused;
    return json(200, {
      link: await ctx.service.setSyncInterval(
        who.tenantId,
        param(input, "linkId"),
        body.data.minutes,
      ),
    });
  });

  const link = handle(async (input, who) => {
    const body = LinkBody.safeParse(input.parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const bankAccount = await ctx.readBankAccount(who.tenantId, body.data.bankAccountId);
    if (bankAccount === null)
      return refuse(404, "bank_account_unknown", "no bank account with that id is visible to you");
    // The provider's account id is not recorded: for some sources it is the account number itself.
    const refused = await record("link", who, "BankFeedConnection", body.data.connectionId, {
      bankAccountId: body.data.bankAccountId,
    });
    if (refused !== null) return refused;
    const view = await ctx.service.link({
      tenantId: who.tenantId,
      connectionId: body.data.connectionId,
      providerAccountId: body.data.providerAccountId,
      bankAccount,
      bankAccountId: body.data.bankAccountId,
      createdBy: who.personId,
    });
    return json(201, { link: view });
  });

  const unlink = handle(async (input, who) => {
    const id = param(input, "linkId");
    const refused = await record("unlink", who, "BankFeedLink", id);
    if (refused !== null) return refused;
    await ctx.service.unlink(who.tenantId, id);
    return json(200, { unlinked: true });
  });

  const sync = handle(async (input, who) => {
    const id = param(input, "linkId");
    const refused = await record("sync", who, "BankFeedLink", id);
    if (refused !== null) return refused;
    return json(200, { link: await ctx.service.syncNow(who.tenantId, id) });
  });

  const O = BANK_FEED_OPERATIONS;
  const conn = { param: "connectionId" } as const;
  const lnk = { param: "linkId" } as const;
  const keyOf = new Map(
    (Object.keys(O) as (keyof typeof BANK_FEED_OPERATIONS)[]).map((k) => [O[k] as string, k]),
  );
  const routes: readonly ExtraGatewayRoute[] = [
    { route: route(O.overview, "GET", ["v1", "bank-feeds"]), handler: overview },
    { route: route(O.connect, "POST", ["v1", "bank-feeds", "connections"]), handler: connect },
    {
      route: route(O.complete, "POST", ["v1", "bank-feeds", "connections", conn, "complete"]),
      handler: complete,
    },
    {
      route: route(O.accounts, "GET", ["v1", "bank-feeds", "connections", conn, "accounts"]),
      handler: accounts,
    },
    {
      route: route(O.reconnect, "POST", ["v1", "bank-feeds", "connections", conn, "reconnect"]),
      handler: reconnect,
    },
    {
      route: route(O.disconnect, "POST", ["v1", "bank-feeds", "connections", conn, "disconnect"]),
      handler: disconnect,
    },
    {
      route: route(O.stopRevocation, "POST", [
        "v1",
        "bank-feeds",
        "connections",
        conn,
        "stop-revocation",
      ]),
      handler: stopRevocation,
    },
    {
      route: route(O.refreshConsent, "POST", [
        "v1",
        "bank-feeds",
        "connections",
        conn,
        "refresh-consent",
      ]),
      handler: refreshConsent,
    },
    { route: route(O.link, "POST", ["v1", "bank-feeds", "links"]), handler: link },
    {
      route: route(O.unlink, "POST", ["v1", "bank-feeds", "links", lnk, "unlink"]),
      handler: unlink,
    },
    { route: route(O.sync, "POST", ["v1", "bank-feeds", "links", lnk, "sync"]), handler: sync },
    {
      route: route(O.interval, "POST", ["v1", "bank-feeds", "links", lnk, "interval"]),
      handler: interval,
    },
  ];
  return routes.map((r) => {
    const key = keyOf.get(r.route.operationId);
    if (key === undefined)
      throw new Error(`bank-feed route ${r.route.operationId} has no operation key`);
    const refusals = bankFeedRouteRefusals(key);
    return refusals.length === 0 ? r : { ...r, refusals };
  });
}
