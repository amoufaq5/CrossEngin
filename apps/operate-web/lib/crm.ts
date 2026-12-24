// The sales pipeline in the console (ADR-0565): the kanban board's grouping and its move rule, the
// activity timeline's links, lead conversion and the weighted forecast. The rules here decide only
// what the console *offers*; every move, write and figure is decided by the server, as the person.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import type { UiBoardSchema, UiEntitySchema, UiSchema, UiTransitionSchema } from "@/lib/schema";

type Rec = Readonly<Record<string, unknown>>;

/** The board's records by column, in the board's column order; a record in no column is counted, not dropped silently. */
export function groupIntoColumns(
  board: UiBoardSchema,
  records: readonly Rec[],
): { readonly columns: ReadonlyMap<string, readonly Rec[]>; readonly outside: number } {
  const columns = new Map<string, Rec[]>(board.columns.map((c) => [c.state, []]));
  let outside = 0;
  for (const r of records) {
    const state = r[board.stateField];
    const list = typeof state === "string" ? columns.get(state) : undefined;
    if (list === undefined) outside += 1;
    else list.push(r);
  }
  return { columns, outside };
}

export type MoveDecision =
  | { readonly kind: "same" }
  | { readonly kind: "transition"; readonly transition: UiTransitionSchema }
  /** No transition the board offers leads from the card's column to this one. */
  | { readonly kind: "no_path" }
  /** One leads there, and the viewer's roles are not among those its grant names. */
  | { readonly kind: "not_permitted"; readonly transition: UiTransitionSchema };

/**
 * What dropping a card from `from` onto `to` would do. A transition the board does not name is not
 * offered even when the lifecycle declares it — a board leaves out a move that must happen elsewhere
 * (a lead's conversion). With no viewer roles known (a credential naming nobody), the server decides.
 */
export function decideMove(
  entity: UiEntitySchema,
  board: UiBoardSchema,
  from: string,
  to: string,
  roles: readonly string[],
): MoveDecision {
  if (from === to) return { kind: "same" };
  const offered = new Set(board.transitions);
  const candidates = entity.transitions.filter(
    (t) => offered.has(t.name) && t.from.includes(from) && t.to === to,
  );
  if (candidates.length === 0) return { kind: "no_path" };
  const permitted = candidates.find(
    (t) => roles.length === 0 || t.roles.some((r) => roles.includes(r)),
  );
  return permitted !== undefined
    ? { kind: "transition", transition: permitted }
    : { kind: "not_permitted", transition: candidates[0]! };
}

/** The columns a card in `from` can be moved to by the viewer. */
export function moveTargets(
  entity: UiEntitySchema,
  board: UiBoardSchema,
  from: string,
  roles: readonly string[],
): readonly string[] {
  return board.columns
    .map((c) => c.state)
    .filter((to) => decideMove(entity, board, from, to, roles).kind === "transition");
}

// ---- activities ---------------------------------------------------------------------------------

/** Which activity field links to a record of each entity; the same map the pack declares. */
export const ACTIVITY_LINK_FIELDS: Readonly<Record<string, string>> = Object.freeze({
  Lead: "lead_id",
  Opportunity: "opportunity_id",
  Account: "account_id",
  Contact: "contact_id",
  Quote: "quote_id",
});

/** The Activity entity and the field linking it to `entityName`, when this deployment serves both. */
export function activityLinkFor(
  schema: UiSchema | null,
  entityName: string,
): { readonly activity: UiEntitySchema; readonly field: string } | null {
  const field = ACTIVITY_LINK_FIELDS[entityName];
  const activity = schema?.entities.find((e) => e.name === "Activity");
  if (field === undefined || activity === undefined) return null;
  return activity.fields.some((f) => f.name === field) ? { activity, field } : null;
}

/**
 * The other links a new activity logged from `record` carries, so a call logged on an opportunity is
 * also on its account: the record's own link plus the account (and opportunity, for a quote) it names.
 */
export function activityLinksFrom(
  entityName: string,
  id: string,
  record: Rec | null,
): Readonly<Record<string, string>> {
  const own = ACTIVITY_LINK_FIELDS[entityName];
  const links: Record<string, string> = own !== undefined ? { [own]: id } : {};
  const carry = (field: string) => {
    const v = record?.[field];
    if (typeof v === "string" && v !== "" && links[field] === undefined) links[field] = v;
  };
  if (entityName !== "Lead") carry("account_id");
  if (entityName === "Quote") carry("opportunity_id");
  return links;
}

/** An `<input type="datetime-local">` value (local time, minutes) as an ISO instant, or null. */
export function localInputToIso(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// ---- lead conversion ----------------------------------------------------------------------------

export interface ConvertLeadRequest {
  readonly accountId?: string;
  readonly account?: Record<string, unknown>;
  readonly contact?: Record<string, unknown> | null;
  readonly opportunity?: Record<string, unknown> | null;
}

export interface ConvertLeadResult {
  readonly leadId: string;
  readonly account: { readonly id: string; readonly created: boolean } | null;
  readonly contact: { readonly id: string; readonly created: boolean } | null;
  readonly opportunity: { readonly id: string } | null;
}

async function failure(res: Response): Promise<never> {
  handleUnauthorized(res);
  let text = "";
  try {
    text = await res.text();
  } catch {
    text = res.statusText;
  }
  throw new ApiError(res.status, text);
}

export async function convertLead(
  leadId: string,
  body: ConvertLeadRequest,
): Promise<ConvertLeadResult> {
  const res = await fetch(`/api/v1/crm/leads/${encodeURIComponent(leadId)}/convert`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) return failure(res);
  return (await res.json()) as ConvertLeadResult;
}

// ---- forecast -----------------------------------------------------------------------------------

export interface ForecastFigures {
  readonly openCount: number;
  readonly pipeline: string;
  readonly weighted: string;
  readonly won: string;
}

export interface ForecastResponse {
  readonly currencies: readonly (ForecastFigures & { readonly currency: string })[];
  readonly byMonth: readonly (ForecastFigures & {
    readonly currency: string;
    readonly month: string;
  })[];
  readonly byOwner: readonly (ForecastFigures & {
    readonly currency: string;
    readonly ownerId: string | null;
  })[];
  readonly stageDefaultedCount: number;
  readonly stageDefaults: Readonly<Record<string, number>>;
  readonly unreadableCount: number;
}

export async function fetchForecast(params: {
  readonly from?: string;
  readonly to?: string;
  readonly owner?: string;
}): Promise<ForecastResponse> {
  const q = new URLSearchParams();
  if (params.from) q.set("from", params.from);
  if (params.to) q.set("to", params.to);
  if (params.owner) q.set("owner", params.owner);
  const query = q.toString();
  const res = await fetch(`/api/v1/crm/forecast${query ? `?${query}` : ""}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) return failure(res);
  return (await res.json()) as ForecastResponse;
}

/** Whether a forecast holds anything at all. */
export function forecastIsEmpty(f: ForecastResponse): boolean {
  return f.currencies.length === 0;
}
