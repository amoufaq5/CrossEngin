import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import {
  computeResponseRedaction,
  type Handler,
  type HandlerOutput,
  type PrincipalRoles,
  type RedactionRegistry,
} from "@crossengin/api-gateway-runtime";
import {
  fieldLabelKeys,
  manifestLabel,
  pickManifestLocale,
  titleCaseIdentifier,
  type Manifest,
} from "@crossengin/kernel/manifest";
import {
  AggregateDeclined,
  keepingUnreadableStoredValues,
  operationId,
  ReadSnapshotUnavailable,
  type EntityAggregator,
  type ExtraGatewayRoute,
  type OpenApiRouteRefusal,
  type ReadSnapshotRunner,
  type RecordQuerySurface,
} from "@crossengin/operate-runtime";
import { z } from "zod";

import { entityEventShapes } from "./integrations-effect.js";
import type { OperationDispatcher } from "./operation-dispatch.js";
import {
  REPORT_HOP_READ_CEILING,
  REPORT_READ_CEILING,
  ReportDefinitionSchema,
  SAVED_REPORT_SHARINGS,
  attachHops,
  computeReport,
  planReport,
  reportCsv,
  reportFields,
  type AggregateValue,
  type ComputedReport,
  type CsvHeadings,
  type FinishedReport,
  type HopAnswer,
  type HopLabels,
  type ReportDefinition,
  type ReportPlan,
  type ReportWithheld,
} from "./report-builder-model.js";
import { parseStoredReportBody } from "./report-stored-body.js";
import {
  SAVED_REPORT_CATALOG_LIMIT,
  type SavedReport,
  type SavedReportStorePort,
} from "./report-builder-store.js";
import {
  declaredReportAdmits,
  declaredReports,
  type DeclaredCohort,
  type DeclaredFunnel,
  type DeclaredKpi,
  type DeclaredPivot,
  type DeclaredReport,
  type DeclaredSchedule,
} from "./report-declared.js";
import {
  COHORT_MAX_ROWS,
  bucketBound,
  cohortOf as cohortTableOf,
  funnelSteps,
  funnelWindowStart,
  pivotOf,
} from "./report-analytics.js";
import {
  comparisonWindows,
  kpiChanges,
  kpiThresholdStatus,
  sparklineBuckets,
  type KpiWindow,
} from "./report-kpi.js";
import {
  detailFromAggregate,
  listSortParams,
  memoryReasonForDecline,
  pushdownFor,
  REPORT_GROUP_CEILING,
  reportFromAggregate,
  totalsOfGroup,
  type PushdownPlan,
  type ReportAggregation,
  type ReportMemoryReason,
} from "./report-pushdown.js";

/**
 * The report builder's routes (ADR-0578): preview a definition, keep it as a saved report, share it,
 * run it and export it as CSV.
 *
 * **Every run reads as the viewer**, through this gateway's own list and read handlers (the
 * dispatcher of ADR-0502): the entity grant, row filtering and the tenant are the viewer's, and a
 * saved report shared with a colleague is answered from what *the colleague* may see, never from what
 * its owner saw when it was saved. The dispatcher does not run the gateway's response redaction, so
 * the routes ask the gateway's own redaction registry which fields the viewer is not shown — the same
 * spec `GET /v1/<entity>` redacts with — and the model withholds or refuses by that set.
 *
 * A grouped report and a report of totals are computed by the database where that is certain to be
 * the same answer (ADR-0591, `report-pushdown.ts`): the entity's list handler is first run as the
 * viewer for one row, so their grant and every gate on the list answer as before, and the store then
 * groups and totals in one statement under the viewer's tenant. Everything else — a detail report, an
 * entity whose list a record policy filters, a ciphertext column, a store that does not aggregate —
 * is computed here over the records the viewer's list read returned, drained to a declared ceiling,
 * and the answer says which path it took and why.
 */

export const REPORT_BUILDER_OPERATIONS = {
  preview: "reportBuilder.preview",
  listSaved: "reportBuilder.listSaved",
  save: "reportBuilder.save",
  readSaved: "reportBuilder.readSaved",
  editSaved: "reportBuilder.editSaved",
  deleteSaved: "reportBuilder.deleteSaved",
  runSaved: "reportBuilder.runSaved",
  exportSaved: "reportBuilder.exportSaved",
  runDeclared: "reportBuilder.runDeclared",
  exportDeclared: "reportBuilder.exportDeclared",
} as const;

export const REPORT_BUILDER_REFUSAL_CODES = [
  "report_builder_unavailable",
  "report_request_invalid",
  "report_entity_not_listable",
  "report_not_found",
  "report_not_owner",
  "report_version_conflict",
  "report_catalog_full",
  "report_sharing_invalid",
  "report_person_required",
  "report_not_runnable",
] as const;

type Rec = Readonly<Record<string, unknown>>;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}
function refuse(status: number, error: string, detail: string): HandlerOutput {
  return json(status, { error, detail });
}

function route(
  id: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: "[a-zA-Z0-9_-]{1,64}" },
  );
  return {
    id: `rt_${id.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId: id,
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

/** What a gateway hands its report routes once it is built, read through a cell (server.ts). */
export interface ReportBuilderGatewayFacts {
  readonly dispatcher: OperationDispatcher;
  readonly redaction: RedactionRegistry;
  readonly recordQuery: RecordQuerySurface;
  /** The gateway store's aggregate (ADR-0591), or null when it offers none. */
  readonly aggregator: EntityAggregator | null;
  /**
   * One read-only snapshot over the gateway's store (ADR-0620), so a database run's statements — a
   * detail report's totals and its list pages, a cut grouped report's groups and totals — read one
   * moment. Absent or null reads them separately, and the answer says so.
   */
  readonly readSnapshot?: ReadSnapshotRunner | null;
}

export interface ReportBuilderWiring {
  readonly store: SavedReportStorePort;
  readonly manifest: Manifest;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  readonly now?: () => Date;
  /**
   * `false` computes every report record by record, never in the database (`--report-builder-in-memory`,
   * ADR-0591): the operator's way to take the database path out without a rollback.
   */
  readonly pushdown?: boolean;
}

const PLAN_REFUSAL_DECLARATIONS: readonly OpenApiRouteRefusal[] = [
  {
    status: "400",
    code: "report_definition_invalid",
    sentence:
      "The definition is not one report: a column, group, total or sort is missing, repeated or mixed.",
  },
  {
    status: "400",
    code: "report_entity_unknown",
    sentence: "This deployment serves no list of the entity the report is over.",
  },
  {
    status: "400",
    code: "report_field_unknown",
    sentence: "The report names a field the entity does not declare.",
  },
  {
    status: "400",
    code: "report_field_not_reportable",
    sentence: "The report does with a field what its kind does not allow.",
  },
  {
    status: "400",
    code: "report_filter_not_served",
    sentence: "The entity's list does not filter by that field or operator.",
  },
  {
    status: "403",
    code: "report_field_not_readable",
    sentence: "The report filters, groups or sorts by a field the caller may not read.",
  },
  {
    status: "400",
    code: "report_money_currency_unknown",
    sentence: "A money total cannot be kept per currency because the entity carries no currency.",
  },
  {
    status: "400",
    code: "report_sort_key_unknown",
    sentence: "The report sorts by something it does not show.",
  },
];

const RUN_REFUSALS: readonly OpenApiRouteRefusal[] = [
  ...PLAN_REFUSAL_DECLARATIONS,
  {
    status: "403",
    code: "report_entity_not_listable",
    sentence: "The caller may not list the entity the report is over.",
  },
];

/** One sentence per code across every route: the API description holds one body per code. */
const REQUEST_INVALID: OpenApiRouteRefusal = {
  status: "400",
  code: "report_request_invalid",
  sentence: "The body is not what this route takes.",
};
const NOT_FOUND: OpenApiRouteRefusal = {
  status: "404",
  code: "report_not_found",
  sentence: "No report with this id is shared with the caller.",
};
const NOT_RUNNABLE: OpenApiRouteRefusal = {
  status: "409",
  code: "report_not_runnable",
  sentence: "The manifest declares a report this engine does not compute; its listing says why.",
};
const NOT_OWNER: OpenApiRouteRefusal = {
  status: "403",
  code: "report_not_owner",
  sentence: "Only the report's owner changes or deletes it.",
};
const SHARING_INVALID: OpenApiRouteRefusal = {
  status: "400",
  code: "report_sharing_invalid",
  sentence: "The sharing names no role, an undeclared role, or roles it does not use.",
};

export const REPORT_BUILDER_ROUTE_REFUSALS: Readonly<
  Record<keyof typeof REPORT_BUILDER_OPERATIONS, readonly OpenApiRouteRefusal[]>
> = {
  preview: [REQUEST_INVALID, ...RUN_REFUSALS],
  listSaved: [],
  save: [
    REQUEST_INVALID,
    SHARING_INVALID,
    {
      status: "403",
      code: "report_person_required",
      sentence: "Only a signed-in person may keep a saved report.",
    },
    {
      status: "409",
      code: "report_catalog_full",
      sentence: "The company keeps as many saved reports as it may.",
    },
    ...RUN_REFUSALS,
  ],
  readSaved: [NOT_FOUND],
  editSaved: [
    REQUEST_INVALID,
    SHARING_INVALID,
    NOT_OWNER,
    NOT_FOUND,
    {
      status: "409",
      code: "report_version_conflict",
      sentence: "The report was edited since the caller loaded it.",
    },
    ...RUN_REFUSALS,
  ],
  deleteSaved: [NOT_OWNER, NOT_FOUND],
  runSaved: [NOT_FOUND, ...RUN_REFUSALS],
  exportSaved: [NOT_FOUND, ...RUN_REFUSALS],
  runDeclared: [NOT_FOUND, NOT_RUNNABLE, ...RUN_REFUSALS],
  exportDeclared: [NOT_FOUND, NOT_RUNNABLE, ...RUN_REFUSALS],
};

/** A refusal answered by a handler the route dispatched to, passed back as it was answered. */
class Answered extends Error {
  constructor(readonly output: HandlerOutput) {
    super("answered");
  }
}

const SavedBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).nullable().optional(),
    sharing: z.enum(SAVED_REPORT_SHARINGS),
    sharedRoles: z.array(z.string().min(1).max(100)).max(50).optional(),
    definition: ReportDefinitionSchema,
  })
  .strict();
const EditBody = SavedBody.extend({ expectedVersion: z.number().int().min(1) }).strict();
const PreviewBody = z.object({ definition: ReportDefinitionSchema }).strict();

function issues(err: z.ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
    .join("; ");
}

/** The aggregate words a CSV heading is built with, in the two languages the console speaks. */
const AGGREGATE_WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  en: {
    count: "Count",
    sum: "Sum of {f}",
    min: "Lowest {f}",
    max: "Highest {f}",
    avg: "Average {f}",
    currency: "Totals currency",
    total: "Total",
    functional: "functional",
    id: "ID",
    day: "day",
    month: "month",
    year: "year",
    hour: "hour",
    minute: "hour and minute",
  },
  ar: {
    count: "العدد",
    sum: "مجموع {f}",
    min: "أدنى {f}",
    max: "أعلى {f}",
    avg: "متوسط {f}",
    currency: "عملة الإجماليات",
    total: "الإجمالي",
    functional: "العملة الوظيفية",
    id: "المعرّف",
    day: "اليوم",
    month: "الشهر",
    year: "السنة",
    hour: "الساعة",
    minute: "الساعة والدقيقة",
  },
};

/** A description of only whitespace is no description, which the catalog's length check would refuse. */
function blankToNull(value: string | null | undefined): string | null {
  return value === undefined || value === null || value.trim() === "" ? null : value.trim();
}

/**
 * What a run of a saved report left for one person (ADR-0582): its result as a CSV body, written in
 * their language, and the columns it shows and withheld — or the refusal that stopped it.
 */
export type ReportDeliveryRun =
  | {
      readonly kind: "ran";
      readonly csv: string;
      readonly rowsTotal: number;
      readonly truncated: boolean;
      readonly shownKeys: readonly string[];
      readonly withheldKeys: readonly string[];
    }
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly code: string;
      readonly detail: string;
    }
  | { readonly kind: "unavailable"; readonly detail: string };

/** Which columns a report shows a person now, or why it does not run for them now. */
export type ReportShownNow =
  | { readonly kind: "shown"; readonly keys: ReadonlySet<string> }
  | { readonly kind: "refused"; readonly code: string }
  | { readonly kind: "unavailable" };

/**
 * The report builder's engine for one gateway, as background work uses it (ADR-0582): the same
 * visibility rule, plan, list drain and CSV the routes answer with, for a principal the caller built.
 * A scheduled run reaches a tenant's own activated manifest through that tenant's gateway, so the
 * engine is exposed per gateway rather than built once for the deployment.
 */
export interface ReportBuilderRunner {
  readonly manifest: Manifest;
  /** Whether this principal, with the roles they hold now, may open the saved report; null before the gateway is built. */
  canView(principal: ResolvedPrincipal, saved: SavedReport): boolean | null;
  /** Runs the saved report as this principal and renders its CSV in `locale`. */
  runForDelivery(
    principal: ResolvedPrincipal,
    saved: SavedReport,
    requestId: string,
    locale: string | null,
  ): Promise<ReportDeliveryRun>;
  /** The keys the report shows this principal now: the planned columns, groups and totals. */
  shownNow(principal: ResolvedPrincipal, saved: SavedReport): ReportShownNow;
  /** The roles the deployment's principal wiring reads off a principal. */
  rolesOf(principal: ResolvedPrincipal): ReadonlySet<string>;
  /** The manifest's declared reports whose schedule this engine runs (ADR-0620). */
  declaredSchedules(): readonly DeclaredScheduleEntry[];
  /**
   * Runs a declared report as this principal (ADR-0620), refused exactly as its run route would
   * refuse them — the report's grant, the entity's list grant, the plan — and answering what the run
   * route would have answered them, so a stored delivery is that answer (ADR-0628).
   */
  runDeclaredForDelivery(
    principal: ResolvedPrincipal,
    reportId: string,
    requestId: string,
  ): Promise<DeclaredDeliveryRun>;
  /** The keys a declared report shows this principal now, or why it does not run for them now. */
  declaredShownNow(principal: ResolvedPrincipal, reportId: string): ReportShownNow;
  /**
   * The CSV of a declared report's stored delivery (ADR-0637), in `locale`: the body the slot kept,
   * written by the export route's own writer. Null when the stored JSON is not a body this binary wrote.
   */
  declaredDeliveryCsv(stored: unknown, locale: string | null): string | null;
}

/** A declared report with a schedule this engine runs. */
export interface DeclaredScheduleEntry {
  readonly reportId: string;
  readonly schedule: DeclaredSchedule;
}

/**
 * A declared report's result shaped for a destination that is not a person (ADR-0628): an object in
 * the deployment's storage or a webhook. It carries no value of a field the manifest classifies as
 * `pii`, `phi`, `regulated` or `commercial_sensitive` — the rule every outbound event already keeps
 * (ADR-0567) — and names what it left out. A report grouped by such a field cannot be stripped of it,
 * so it is refused instead.
 */
export type DeclaredMachineOutput =
  | {
      readonly kind: "ok";
      readonly json: Readonly<Record<string, unknown>>;
      readonly csv: string;
      /** The keys left out because a field they read is classified sensitive. */
      readonly sensitiveWithheld: readonly string[];
    }
  | { readonly kind: "refused"; readonly code: string; readonly detail: string };

export type DeclaredDeliveryRun =
  | {
      readonly kind: "ran";
      /** Rows for a detail report, groups for a grouped one; for totals, 0 exactly when nothing matched. */
      readonly rowsTotal: number;
      readonly mode: ReportPlan["mode"];
      readonly truncated: boolean;
      /** The run route's own response body for this person: the rows, totals, KPI and report. */
      readonly body: Readonly<Record<string, unknown>>;
      readonly shownKeys: readonly string[];
      readonly withheldKeys: readonly string[];
      /** The CSV the export route would answer, in `locale`. */
      csv(locale: string | null): string;
      machine(locale: string | null): DeclaredMachineOutput;
    }
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly code: string;
      readonly detail: string;
    }
  | { readonly kind: "unavailable"; readonly detail: string };

/**
 * The keys a plan shows its reader: the columns and totals not withheld from them, each group, and a
 * group's label (`<key>#label`) where the label read through its reference is not withheld.
 */
export function shownKeysOf(p: ReportPlan): readonly string[] {
  return [
    ...p.columns.filter((c) => c.withheld === null).map((c) => c.key),
    ...p.groups.flatMap((g) =>
      g.via !== null && g.labelWithheld === null ? [g.key, `${g.key}#label`] : [g.key],
    ),
    ...p.aggregates.filter((a) => a.withheld === null).map((a) => a.key),
  ];
}

export function buildReportBuilderRoutes(
  wiring: ReportBuilderWiring,
  factsOf: () => ReportBuilderGatewayFacts | null,
): readonly ExtraGatewayRoute[] {
  return buildReportBuilder(wiring, factsOf).routes;
}

export function buildReportBuilder(
  wiring: ReportBuilderWiring,
  factsOf: () => ReportBuilderGatewayFacts | null,
): { readonly routes: readonly ExtraGatewayRoute[]; readonly runner: ReportBuilderRunner } {
  const now = wiring.now ?? (() => new Date());
  const manifest = wiring.manifest;
  const declaredRoles = new Set(Object.keys(manifest.roles ?? {}));

  interface Caller {
    readonly principal: ResolvedPrincipal;
    readonly tenantId: string;
    readonly userId: string | null;
    readonly roles: ReadonlySet<string>;
    readonly facts: ReportBuilderGatewayFacts;
    readonly requestId: string;
  }

  const callerOf = (
    principal: ResolvedPrincipal | null,
    requestId: string,
  ): Caller | HandlerOutput => {
    if (principal === null || principal.tenantId === null)
      return refuse(401, "tenant_required", "request principal has no tenant");
    const facts = factsOf();
    if (facts === null)
      return refuse(503, "report_builder_unavailable", "this gateway is not ready to answer");
    const r = wiring.principalRoles(principal);
    return {
      principal,
      tenantId: principal.tenantId,
      userId: principalUserId(principal),
      roles: new Set<string>([r.primaryRole, ...(r.secondaryRoles ?? [])]),
      facts,
      requestId,
    };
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

  const listable = (c: Caller, entity: string): boolean =>
    c.facts.recordQuery.listableFor(c.principal).some((e) => e.entity === entity);

  /** The fields of an entity the gateway would not show this viewer on `opId`, deferred ones included. */
  const withheldOn = (c: Caller, entity: string, action: "list" | "read"): ReadonlySet<string> => {
    const spec = c.facts.redaction.specFor(operationId(entity, action));
    if (spec === null) return new Set();
    const r = computeResponseRedaction(spec, c.principal);
    // A field whose policy needs the record answers `deferred`; a report reads many records and
    // shows a column for all of them, so it is withheld rather than answered per row.
    return new Set([...r.redacted, ...r.deferred]);
  };

  const dispatch = async (
    c: Caller,
    opId: string,
    params: Record<string, string>,
    query?: Record<string, string>,
  ): Promise<HandlerOutput> => {
    const r = await c.facts.dispatcher.dispatch({
      operationId: opId,
      principal: c.principal,
      params,
      body: null,
      ...(query !== undefined ? { query } : {}),
      requestId: c.requestId,
      at: now(),
    });
    if (r.kind === "not_served")
      throw new Answered(
        refuse(503, "report_builder_unavailable", `this deployment does not serve ${opId}`),
      );
    return r.output;
  };

  /** A plan for this viewer, or the refusal that stops it. */
  const plan = (c: Caller, d: ReportDefinition): ReportPlan | HandlerOutput => {
    const entry = c.facts.recordQuery.catalog.get(d.entity);
    if (entry !== undefined && !listable(c, d.entity)) {
      return refuse(
        403,
        "report_entity_not_listable",
        `your roles may not list ${d.entity}, so no report over it runs for you`,
      );
    }
    const planned = planReport({
      definition: d,
      manifest,
      listConfig: entry?.listConfig ?? null,
      withheldFor: (entity) => withheldOn(c, entity, entity === d.entity ? "list" : "read"),
    });
    if (!planned.ok) return refuse(planned.status, planned.code, planned.detail);
    return planned;
  };

  /** The records the viewer's list returns, drained to the read ceiling, and whether it reached the end. */
  const drain = async (
    c: Caller,
    p: ReportPlan,
  ): Promise<{ readonly records: Rec[]; readonly complete: boolean }> => {
    const entry = c.facts.recordQuery.catalog.get(p.entity);
    const pageSize = Math.max(1, Math.min(500, entry?.listConfig.maxLimit ?? 100));
    const records: Rec[] = [];
    let cursor: string | null = null;
    // Set when the ceiling stops the read inside a page, so the page's own null cursor is not read as
    // "the read reached the end".
    let cutInsidePage = false;
    for (;;) {
      const out = await dispatch(
        c,
        operationId(p.entity, "list"),
        {},
        {
          ...p.listQuery,
          limit: String(pageSize),
          ...(cursor !== null ? { cursor } : {}),
        },
      );
      if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
      const page = out.body as { data?: Rec[]; page?: { nextCursor?: string | null } };
      for (const r of page.data ?? []) {
        if (records.length >= REPORT_READ_CEILING) {
          cutInsidePage = true;
          break;
        }
        records.push(r);
      }
      cursor = page.page?.nextCursor ?? null;
      if (cursor === null || records.length >= REPORT_READ_CEILING) break;
    }
    return { records, complete: cursor === null && !cutInsidePage };
  };

  /**
   * A detail report's rows, read through the entity's own list handler as the viewer in the list's
   * own order and cursor (ADR-0598), until the report's limit or the end. The list appends the id
   * tie-break and seals and opens its own cursor, so nothing about paging is re-implemented here.
   */
  const listRows = async (
    c: Caller,
    p: ReportPlan,
    sort: PushdownPlan["listSort"],
  ): Promise<Rec[]> => {
    const sortParams = sort === null || sort.length === 0 ? {} : listSortParams(sort);
    const entry = c.facts.recordQuery.catalog.get(p.entity);
    const pageSize = Math.max(1, Math.min(500, entry?.listConfig.maxLimit ?? 100));
    const rows: Rec[] = [];
    let cursor: string | null = null;
    for (;;) {
      const want = Math.min(pageSize, p.limit - rows.length);
      const out = await dispatch(
        c,
        operationId(p.entity, "list"),
        {},
        {
          ...p.listQuery,
          ...sortParams,
          limit: String(want),
          ...(cursor !== null ? { cursor } : {}),
        },
      );
      if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
      const page = out.body as { data?: Rec[]; page?: { nextCursor?: string | null } };
      for (const r of page.data ?? []) if (rows.length < p.limit) rows.push(r);
      cursor = page.page?.nextCursor ?? null;
      if (cursor === null || rows.length >= p.limit) return rows;
    }
  };

  /**
   * The report computed by the database (ADR-0591, ADR-0598), or why this report is computed record
   * by record. The list handler is run as the viewer for one row first, so a refusal it answers — the
   * entity grant, a gate on the list route, a filter the store cannot express — is this report's
   * answer exactly as it would be on the record path's first page.
   *
   * A grouped report and a report of totals are one aggregate statement. A detail report is its
   * totals and row count from that statement, and its rows from the entity's own list in the list's
   * order: the store never re-implements a cursor, and the figures cover every matching record.
   */
  const pushedDown = async (
    c: Caller,
    p: ReportPlan,
  ): Promise<
    | {
        readonly computed: ComputedReport;
        readonly recordsRead: number;
        readonly aggregation: ReportAggregation;
        /** The labels read through a hop, read inside the same snapshot as the figures (ADR-0628). */
        readonly answers: HopLabels["answers"];
      }
    | { readonly memory: ReportMemoryReason; readonly field: string | null }
  > => {
    if (wiring.pushdown === false) return { memory: "pushdown_disabled", field: null };
    const entry = c.facts.recordQuery.catalog.get(p.entity);
    const decision = entry === undefined ? null : pushdownFor(p, manifest, entry.listConfig);
    if (decision === null || decision.kind === "memory") {
      return {
        memory: decision?.reason ?? "store_does_not_aggregate",
        field: decision?.field ?? null,
      };
    }
    const aggregator = c.facts.aggregator;
    if (aggregator === null) return { memory: "store_does_not_aggregate", field: null };
    // Asked of the evaluator for this request (ADR-0598): only an obligation the list answers per
    // row drops rows, and a total in SQL would count the ones it drops. An obligation answered
    // without a record either serves every row or refuses the list whole, which the probe answers.
    if (c.facts.recordQuery.listDropsRowsFor(c.principal, p.entity))
      return { memory: "row_policy", field: null };
    const probe = await dispatch(
      c,
      operationId(p.entity, "list"),
      {},
      { ...p.listQuery, limit: "1" },
    );
    if (probe.kind !== "json" || probe.status >= 400) throw new Answered(probe);
    const compute = async (agg: EntityAggregator, snapshot: boolean) => {
      const figures = await (async () => {
        if (p.mode === "detail") {
          // The totals first: the store declines there when it cannot order a page by the sort field.
          const totals = await agg.aggregateRecords(c.tenantId, p.entity, decision.query);
          return detailFromAggregate(
            p,
            decision,
            totals,
            await listRows(c, p, decision.listSort),
            snapshot,
          );
        }
        const result = await agg.aggregateRecords(c.tenantId, p.entity, decision.query);
        const totals =
          result.groupCount > result.groups.length && decision.query.groups.length > 0
            ? await agg.aggregateRecords(c.tenantId, p.entity, {
                ...decision.query,
                groups: [],
                order: [],
              })
            : null;
        return reportFromAggregate(p, decision, result, totals, snapshot);
      })();
      // Read inside the snapshot too (ADR-0628), so a label a hop shows describes the same moment as
      // the rows and figures it sits beside, not a write that landed after the snapshot closed.
      return { ...figures, answers: await readHops(c, figures.computed) };
    };
    try {
      return await inOneSnapshot(c, aggregator, compute);
    } catch (err) {
      if (err instanceof AggregateDeclined)
        return { memory: memoryReasonForDecline(err.reason), field: err.field };
      throw err;
    }
  };

  /**
   * Runs `compute` with every read it makes in one read-only snapshot when the gateway's store offers
   * one (ADR-0620), so a database run's statements describe one moment; otherwise on the gateway's
   * own aggregator, with `snapshot` false so the answer does not claim it. A store routed per tenant
   * that cannot open one for this tenant says so before anything is read.
   */
  const inOneSnapshot = async <T>(
    c: Caller,
    aggregator: EntityAggregator,
    compute: (agg: EntityAggregator, snapshot: boolean) => Promise<T>,
  ): Promise<T> => {
    const snap = c.facts.readSnapshot ?? null;
    if (snap === null) return compute(aggregator, false);
    try {
      return await snap(c.tenantId, (agg) => compute(agg, true));
    } catch (err) {
      if (err instanceof ReadSnapshotUnavailable) return compute(aggregator, false);
      throw err;
    }
  };

  /**
   * The labels a computed report's rows name through a hop, read as the viewer through each target's
   * own read handler, at most `REPORT_HOP_READ_CEILING` of them. One refusal is the grant's answer for
   * every record of a target, so the rest are not asked.
   */
  const readHops = async (c: Caller, computed: ComputedReport): Promise<HopLabels["answers"]> => {
    const answers = new Map<string, Map<string, HopAnswer>>();
    let budget = REPORT_HOP_READ_CEILING;
    for (const [target, ids] of computed.hopIds) {
      const perTarget = new Map<string, HopAnswer>();
      answers.set(target, perTarget);
      for (const id of [...ids].sort()) {
        if (budget <= 0) break;
        budget -= 1;
        const out = await dispatch(c, operationId(target, "read"), { id });
        if (out.kind === "json" && out.status < 400) {
          perTarget.set(id, { kind: "found", record: out.body as Rec });
        } else if (out.kind === "json" && out.status === 403) {
          perTarget.set(id, { kind: "refused" });
          // One refusal is the grant's answer for every record of the target; asking again repeats it.
          for (const other of ids)
            if (!perTarget.has(other)) perTarget.set(other, { kind: "refused" });
          break;
        } else if (out.kind === "json" && out.status < 500) {
          perTarget.set(id, { kind: "absent" });
        } else {
          throw new Answered(out);
        }
      }
    }
    return answers;
  };

  /**
   * Runs a plan as the viewer: the groups and totals, then the labels read through a hop.
   *
   * Every read inside it keeps a stored value the serving contract cannot render as a marker the
   * arithmetic counts (ADR-0598), so both paths name an unreadable value in `unreadableValues`
   * rather than one counting it and the other refusing the report with `500 page_unreadable`.
   */
  const run = (c: Caller, p: ReportPlan) => keepingUnreadableStoredValues(() => runKeeping(c, p));

  const runKeeping = async (c: Caller, p: ReportPlan) => {
    const pushed = await pushedDown(c, p);
    let computed: ComputedReport;
    let recordsRead: number;
    let complete: boolean;
    let aggregation: ReportAggregation;
    if ("memory" in pushed) {
      const drained = await drain(c, p);
      computed = computeReport(p, drained.records);
      recordsRead = drained.records.length;
      complete = drained.complete;
      aggregation = { path: "memory", reason: pushed.memory, field: pushed.field };
    } else {
      ({ computed, recordsRead, aggregation } = pushed);
      // Every matching record was totalled; a cut in the groups is said by `aggregation` and `truncated`.
      complete = true;
    }
    // The database path read its labels inside its snapshot; the record path reads them now.
    const answers = "answers" in pushed ? pushed.answers : await readHops(c, computed);
    const finished = attachHops(p, computed, { answers });
    const withheld: ReportWithheld[] = [...p.withheld];
    for (const target of finished.targetsRefused) {
      for (const col of p.columns) {
        if (col.target === target && col.via !== null)
          withheld.push({
            key: col.key,
            entity: target,
            field: col.via,
            reason: "target_not_readable",
          });
      }
      for (const g of p.groups) {
        if (g.target === target && g.via !== null)
          withheld.push({
            key: g.key,
            entity: target,
            field: g.via,
            reason: "target_not_readable",
          });
      }
    }
    return {
      plan: p,
      finished,
      computed,
      body: {
        entity: p.entity,
        mode: p.mode,
        columns: p.columns,
        groups: p.groups,
        aggregates: p.aggregates,
        rows: p.mode === "detail" ? finished.detailRows : finished.groupedRows,
        totals: computed.totals,
        rowsShown:
          p.mode === "detail"
            ? finished.detailRows.length
            : p.mode === "grouped"
              ? finished.groupedRows.length
              : computed.rowsTotal,
        rowsTotal: computed.rowsTotal,
        truncated: computed.truncated,
        scan: { recordsRead, complete, ceiling: REPORT_READ_CEILING },
        aggregation,
        hops: { unread: finished.hopsUnread, ceiling: REPORT_HOP_READ_CEILING },
        withheld,
        unreadableValues: computed.unreadableValues,
        runAt: now().toISOString(),
      },
    };
  };

  const canView = (c: Caller, r: SavedReport): boolean =>
    (c.userId !== null && r.ownerId === c.userId) ||
    (r.sharing !== "private" &&
      listable(c, r.entity) &&
      (r.sharing === "entity_readers" || r.sharedRoles.some((role) => c.roles.has(role))));

  const view = (c: Caller, r: SavedReport) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    entity: r.entity,
    ownerId: r.ownerId,
    sharing: r.sharing,
    sharedRoles: r.sharedRoles,
    definition: r.definition,
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    updatedBy: r.updatedBy,
    canEdit: c.userId !== null && r.ownerId === c.userId,
  });

  const sharingRefusal = (sharing: string, roles: readonly string[]): HandlerOutput | null => {
    if (sharing === "roles" && roles.length === 0)
      return refuse(
        400,
        "report_sharing_invalid",
        "a report shared with roles names at least one role",
      );
    if (sharing !== "roles" && roles.length > 0)
      return refuse(
        400,
        "report_sharing_invalid",
        "roles are named only when the report is shared with roles",
      );
    const unknown = roles.filter((r) => !declaredRoles.has(r));
    if (unknown.length > 0)
      return refuse(
        400,
        "report_sharing_invalid",
        `this deployment declares no role ${unknown.join(", ")}`,
      );
    if (new Set(roles).size !== roles.length)
      return refuse(400, "report_sharing_invalid", "a role is named twice");
    return null;
  };

  /** A saved report this caller may open, or the 404 that does not say whether it exists. */
  const visible = async (c: Caller, id: string): Promise<SavedReport> => {
    const r = await wiring.store.get(c.tenantId, id);
    if (r === null || !canView(c, r))
      throw new Answered(
        refuse(404, "report_not_found", "no saved report with this id is shared with you"),
      );
    return r;
  };

  // ---- the manifest's own reports (ADR-0598) ------------------------------------------------------

  /** Translated once per gateway: the manifest is fixed for the gateway's life. */
  const declared = declaredReports(manifest);

  /** Who sees a declared report: one whose grant their roles satisfy and whose entity they may list. */
  const canViewDeclared = (c: Caller, r: DeclaredReport): boolean =>
    listable(c, r.entity) && declaredReportAdmits(manifest, r, c.roles);

  const declaredView = (r: DeclaredReport) => ({
    id: r.id,
    kind: r.kind,
    entity: r.entity,
    label: r.label,
    description: r.description,
    builtIn: true,
    canEdit: false,
    runnable: r.runnable,
    ...(r.runnable
      ? {
          definition: r.definition,
          omitted: r.omitted,
          omittedReasons: r.omittedReasons,
          // When and to how many people it is sent, never who (ADR-0620): the addresses are the
          // company's people, and one reader of the report need not learn who else receives it.
          schedule:
            r.schedule === null
              ? null
              : {
                  cron: r.schedule.cron,
                  timezone: r.schedule.timezone,
                  recipients: r.schedule.recipients.length,
                  // How many storage and webhook destinations, never where (ADR-0628).
                  storage: r.schedule.storage.length,
                  webhooks: r.schedule.webhooks.length,
                  channelsNotServed: r.schedule.channelsNotServed.map((x) => ({
                    kind: x.kind,
                    reason: x.reason,
                  })),
                },
          scheduleNotRun: r.scheduleNotRun,
        }
      : { reason: r.reason, detail: r.detail }),
  });

  /** A runnable declared report this caller may run, or the refusal. */
  const runnableDeclared = (c: Caller, id: string): Extract<DeclaredReport, { runnable: true }> => {
    const r = declared.find((x) => x.id === id);
    if (r === undefined || !canViewDeclared(c, r)) {
      throw new Answered(
        refuse(404, "report_not_found", "no report with this id is shared with you"),
      );
    }
    if (!r.runnable)
      throw new Answered(
        json(409, { error: "report_not_runnable", detail: r.detail, reason: r.reason }),
      );
    return r;
  };

  /**
   * A declared KPI's comparison period, sparkline and threshold (ADR-0620). Every window and every
   * sparkline bucket is the report's own aggregate statement with the time field bounded, computed in
   * the database in one snapshot, as the viewer: the plan already withheld what they may not read, the
   * report already ran their list once, and a time field they may not read is not bounded at all,
   * since the figures a window returns would disclose it. A part that cannot be computed here — the
   * store does not aggregate, the list drops rows per record, the measure is withheld — says why
   * rather than showing a figure computed some other way.
   */
  /** Why a declared report's database-only part is not computed for this viewer, or what computes it. */
  type DatabaseReadiness =
    | {
        readonly ok: true;
        readonly decision: PushdownPlan;
        readonly aggregator: EntityAggregator;
      }
    | { readonly ok: false; readonly reason: string; readonly detail: string };

  /**
   * Whether a part of a declared report that only the database computes — a KPI's periods (ADR-0620),
   * a funnel's steps and a cohort's periods (ADR-0627) — can be computed for this viewer: reports are
   * pushed down here, the plan's figures are expressible in SQL, the store aggregates, and the viewer's
   * list does not drop rows one at a time (an aggregate in SQL would count the rows it drops).
   */
  const databaseReadiness = (c: Caller, p: ReportPlan): DatabaseReadiness => {
    if (wiring.pushdown === false) {
      return {
        ok: false,
        reason: "pushdown_disabled",
        detail:
          "this deployment computes reports record by record, and this part is computed in the database",
      };
    }
    const entry = c.facts.recordQuery.catalog.get(p.entity);
    const decision = entry === undefined ? null : pushdownFor(p, manifest, entry.listConfig);
    const aggregator = c.facts.aggregator;
    if (decision === null || decision.kind === "memory" || aggregator === null) {
      return {
        ok: false,
        reason: decision?.kind === "memory" ? decision.reason : "store_does_not_aggregate",
        detail: "this report's figures are not computed by the database here",
      };
    }
    if (c.facts.recordQuery.listDropsRowsFor(c.principal, p.entity)) {
      return {
        ok: false,
        reason: "row_policy",
        detail: "your list of this entity drops rows one at a time",
      };
    }
    return { ok: true, decision, aggregator };
  };

  /**
   * A time field a database-only part bounds or buckets, or why it is not one this viewer may use: it
   * must be a date or an instant of the entity, and one the viewer may read, since figures bounded or
   * cut by a value disclose it.
   */
  const timeFieldUse = (
    c: Caller,
    entity: string,
    field: string,
  ):
    | { readonly ok: true; readonly kind: "date" | "datetime" }
    | { readonly ok: false; readonly reason: string; readonly detail: string } => {
    const info = reportFields(manifest, entity)?.get(field);
    if (info === undefined || (info.use !== "date" && info.use !== "datetime")) {
      return {
        ok: false,
        reason: "time_field_not_temporal",
        detail: `${field} is not a date or an instant of ${entity}`,
      };
    }
    if (withheldOn(c, entity, "list").has(field)) {
      return {
        ok: false,
        reason: "time_field_withheld",
        detail: `you may not read ${field}, and figures bounded by it would disclose it`,
      };
    }
    return { ok: true, kind: info.use };
  };

  /**
   * A declared KPI's comparison period, sparkline and threshold (ADR-0620). Every window and every
   * sparkline bucket is the report's own aggregate statement with the time field bounded, computed in
   * the database in one snapshot, as the viewer: the plan already withheld what they may not read, the
   * report already ran their list once, and a time field they may not read is not bounded at all,
   * since the figures a window returns would disclose it. A part that cannot be computed here — the
   * store does not aggregate, the list drops rows per record, the measure is withheld — says why
   * rather than showing a figure computed some other way. The comparison bounds its own time field
   * since ADR-0627, so each part checks the field it uses.
   */
  const kpiOf = async (
    c: Caller,
    p: ReportPlan,
    kpi: DeclaredKpi,
    totals: Readonly<Record<string, AggregateValue>>,
  ): Promise<Record<string, unknown>> => {
    const value = totals[kpi.measureKey] ?? null;
    const out: Record<string, unknown> = { measureKey: kpi.measureKey, value };
    if (kpi.threshold !== null) {
      out["threshold"] = {
        ...kpi.threshold,
        ...(value === null
          ? { computed: false, reason: "measure_withheld" }
          : kpiThresholdStatus(value, kpi.threshold)),
      };
    }
    if (kpi.comparison === null && kpi.sparkline === null) return out;
    let comparison = kpi.comparison;
    let sparkline = kpi.sparkline;
    const notComputed = (
      part: "comparison" | "sparkline",
      reason: string,
      detail: string,
    ): void => {
      if (part === "comparison" && kpi.comparison !== null) {
        out["comparison"] = { computed: false, declared: kpi.comparison.declared, reason, detail };
        comparison = null;
      }
      if (part === "sparkline" && kpi.sparkline !== null) {
        out["sparkline"] = { computed: false, reason, detail };
        sparkline = null;
      }
    };
    const both = (reason: string, detail: string): void => {
      notComputed("comparison", reason, detail);
      notComputed("sparkline", reason, detail);
    };
    const measure = p.aggregates.find((a) => a.key === kpi.measureKey);
    if (measure === undefined || measure.withheld !== null) {
      both("measure_withheld", "the total is not shown to you, so neither is its comparison");
      return out;
    }
    const ready = databaseReadiness(c, p);
    if (!ready.ok) {
      both(ready.reason, ready.detail);
      return out;
    }
    const comparisonUse =
      comparison === null ? null : timeFieldUse(c, p.entity, comparison.timeField);
    if (comparisonUse !== null && !comparisonUse.ok)
      notComputed("comparison", comparisonUse.reason, comparisonUse.detail);
    const sparklineUse = sparkline === null ? null : timeFieldUse(c, p.entity, sparkline.timeField);
    if (sparklineUse !== null && !sparklineUse.ok)
      notComputed("sparkline", sparklineUse.reason, sparklineUse.detail);
    if (comparison === null && sparkline === null) return out;
    const { decision, aggregator } = ready;
    const bounded = (field: string, w: KpiWindow) => [
      ...decision.query.filters,
      { field, op: "gte" as const, value: w.from },
      { field, op: "lt" as const, value: w.to },
    ];
    const at = now();
    const cmp = comparison;
    const spark = sparkline;
    try {
      await inOneSnapshot(c, aggregator, async (agg, snapshot) => {
        if (cmp !== null && comparisonUse !== null && comparisonUse.ok) {
          const windows = comparisonWindows(at, cmp.period, comparisonUse.kind);
          const read = async (w: KpiWindow) => {
            const r = await agg.aggregateRecords(c.tenantId, p.entity, {
              ...decision.query,
              filters: bounded(cmp.timeField, w),
            });
            return totalsOfGroup(p, decision, r.groups[0])[kpi.measureKey]!;
          };
          const current = await read(windows.current);
          const previous = await read(windows.previous);
          out["comparison"] = {
            computed: true,
            declared: cmp.declared,
            period: cmp.period,
            showAsPercent: cmp.showAsPercent,
            timeField: cmp.timeField,
            current: { ...windows.current, value: current },
            previous: { ...windows.previous, value: previous },
            changes: kpiChanges(current, previous),
          };
        }
        if (spark !== null && sparklineUse !== null && sparklineUse.ok) {
          const kind = sparklineUse.kind;
          const b = sparklineBuckets(at, spark.bucket, spark.points, kind);
          const r = await agg.aggregateRecords(c.tenantId, p.entity, {
            ...decision.query,
            filters: bounded(spark.timeField, b.window),
            groups: [{ field: spark.timeField, kind, bucket: spark.bucket }],
            order: [],
            groupCeiling: spark.points,
          });
          const byKey = new Map(r.groups.map((g) => [g.keys[0] ?? null, g] as const));
          out["sparkline"] = {
            computed: true,
            timeField: spark.timeField,
            bucket: spark.bucket,
            ...b.window,
            points: b.keys.map((key) => ({
              bucket: key,
              value: totalsOfGroup(p, decision, byKey.get(key))[kpi.measureKey]!,
            })),
          };
        }
        out["snapshot"] = snapshot;
      });
    } catch (err) {
      if (!(err instanceof AggregateDeclined)) throw err;
      both(memoryReasonForDecline(err.reason), "the store declined to compute these figures");
    }
    return out;
  };

  /**
   * A declared pivot (ADR-0627): the report's own grouped run, by its row field then its column
   * field, laid out as a table. The run is the report builder's, on either path, so the viewer's
   * grant, withholding and refusals are exactly a grouped report's, and a measure they may not read is
   * withheld in every cell and named in the answer's `withheld`.
   */
  const pivotTableOf = (
    pv: DeclaredPivot,
    result: Awaited<ReturnType<typeof run>>,
  ): Record<string, unknown> => ({
    computed: true,
    ...pivotOf({
      rowKey: pv.rowKey,
      columnKey: pv.columnKey,
      measureKeys: pv.measureKeys,
      groups: result.finished.groupedRows,
      groupsTotal: result.computed.rowsTotal,
    }),
  });

  /** A plan for a definition derived from a declared report, refused exactly as the report's own. */
  const derivedPlan = (c: Caller, d: ReportDefinition): ReportPlan => {
    const p = plan(c, d);
    if ("kind" in p) throw new Answered(p);
    return p;
  };

  /**
   * A declared funnel's steps (ADR-0627). Step `n` counts the records meeting the report's own
   * filters, the window, and the conditions of steps `1 .. n` together — one aggregate statement per
   * step, all in one snapshot, as the viewer. Each step's condition is first planned as a filter of
   * this viewer's report, so a step on a field they may not read, or one the list does not filter by,
   * refuses the run exactly as the report's own filter would.
   */
  const funnelOf = async (
    c: Caller,
    p: ReportPlan,
    f: DeclaredFunnel,
    r: Extract<DeclaredReport, { runnable: true }>,
  ): Promise<Record<string, unknown>> => {
    const stepPlans = f.steps.map((st) => derivedPlan(c, { ...r.definition, filters: st.filters }));
    const notComputed = (reason: string, detail: string) => ({ computed: false, reason, detail });
    const ready = databaseReadiness(c, p);
    if (!ready.ok) return notComputed(ready.reason, ready.detail);
    const entry = c.facts.recordQuery.catalog.get(p.entity);
    if (entry === undefined)
      return notComputed("store_does_not_aggregate", "no list of this entity");
    const stepFilters: (typeof ready.decision.query.filters)[] = [];
    for (const sp of stepPlans) {
      const d = pushdownFor(sp, manifest, entry.listConfig);
      if (d.kind === "memory")
        return notComputed(d.reason, `a step's condition is not computed by the database here`);
      stepFilters.push(d.query.filters);
    }
    const at = now();
    let window: Record<string, unknown> | null = null;
    const base = [...ready.decision.query.filters];
    if (f.window !== null && f.windowField !== null) {
      const use = timeFieldUse(c, p.entity, f.windowField);
      if (!use.ok) return notComputed(use.reason, use.detail);
      const from =
        use.kind === "datetime"
          ? funnelWindowStart(at, f.window).toISOString()
          : funnelWindowStart(at, f.window).toISOString().slice(0, 10);
      base.push({ field: f.windowField, op: "gte" as const, value: from });
      window = { declared: f.window.declared, field: f.windowField, from, to: at.toISOString() };
    }
    try {
      return await inOneSnapshot(c, ready.aggregator, async (agg, snapshot) => {
        const counts: { name: string; count: number }[] = [];
        const filters = [...base];
        for (let i = 0; i < f.steps.length; i += 1) {
          filters.push(...stepFilters[i]!);
          const res = await agg.aggregateRecords(c.tenantId, p.entity, {
            ...ready.decision.query,
            filters: [...filters],
          });
          const total = totalsOfGroup(p, ready.decision, res.groups[0])["count"];
          counts.push({
            name: f.steps[i]!.name,
            count: total !== undefined && "count" in total ? total.count : 0,
          });
        }
        return { computed: true, window, steps: funnelSteps(counts), snapshot };
      });
    } catch (err) {
      if (!(err instanceof AggregateDeclined)) throw err;
      return notComputed(
        memoryReasonForDecline(err.reason),
        "the store declined to compute these figures",
      );
    }
  };

  /**
   * A declared cohort (ADR-0627): each cohort's size and how many of its records had their activity
   * in each period after it, from two aggregate statements in one snapshot, as the viewer. The latest
   * `COHORT_MAX_ROWS` cohorts are shown, oldest first; the retention reading is bounded to them. The
   * activity reading is planned as this viewer's own grouped report first, so a retention condition
   * or an activity date they may not read refuses the run as grouping by it would.
   */
  const cohortOf = async (
    c: Caller,
    p: ReportPlan,
    co: DeclaredCohort,
  ): Promise<Record<string, unknown>> => {
    const activityPlan = derivedPlan(c, co.activityDefinition);
    const notComputed = (reason: string, detail: string) => ({ computed: false, reason, detail });
    const ready = databaseReadiness(c, p);
    if (!ready.ok) return notComputed(ready.reason, ready.detail);
    const entry = c.facts.recordQuery.catalog.get(p.entity);
    if (entry === undefined)
      return notComputed("store_does_not_aggregate", "no list of this entity");
    const activity = pushdownFor(activityPlan, manifest, entry.listConfig);
    if (activity.kind === "memory")
      return notComputed(
        activity.reason,
        "the retention reading is not computed by the database here",
      );
    const single = co.activityField === co.cohortField;
    try {
      return await inOneSnapshot(c, ready.aggregator, async (agg, snapshot) => {
        // The latest cohorts: key descending, one more than shown so a cohort of records with no
        // cohort date (which sorts among them) never takes a shown cohort's place.
        const sizes = await agg.aggregateRecords(c.tenantId, p.entity, {
          ...ready.decision.query,
          order: [{ by: "key", group: 0, direction: "desc" }],
          groupCeiling: COHORT_MAX_ROWS + 1,
        });
        let withoutCohortDate = 0;
        const cohorts: { cohort: string; size: number }[] = [];
        for (const g of sizes.groups) {
          const key = g.keys[0] ?? null;
          const size = g.parts.reduce((n, part) => n + part.count, 0);
          if (key === null) withoutCohortDate += size;
          else if (cohorts.length < COHORT_MAX_ROWS) cohorts.push({ cohort: key, size });
        }
        cohorts.reverse();
        const cohortGroupsTotal =
          sizes.groupCount - (sizes.groups.some((g) => (g.keys[0] ?? null) === null) ? 1 : 0);
        const earliest = cohorts[0]?.cohort ?? null;
        const bound = earliest === null ? null : bucketBound(earliest, co.bucket, co.cohortKind);
        let pairs: { cohort: string | null; activity: string | null; count: number }[] = [];
        let pairsComplete = true;
        if (bound !== null) {
          const res = await agg.aggregateRecords(c.tenantId, p.entity, {
            ...activity.query,
            filters: [
              ...activity.query.filters,
              { field: co.cohortField, op: "gte" as const, value: bound },
            ],
            groupCeiling: REPORT_GROUP_CEILING,
          });
          pairsComplete = res.groupCount <= res.groups.length;
          pairs = res.groups.map((g) => ({
            cohort: g.keys[0] ?? null,
            activity: single ? (g.keys[0] ?? null) : (g.keys[1] ?? null),
            count: g.parts.reduce((n, part) => n + part.count, 0),
          }));
        }
        const table = cohortTableOf({
          bucket: co.bucket,
          retentionBuckets: co.retentionBuckets,
          sizes: cohorts,
          pairs,
        });
        return {
          computed: true,
          cohortField: co.cohortField,
          activityField: co.activityField,
          ...table,
          cohortsShown: cohorts.length,
          cohortsTotal: Math.max(cohortGroupsTotal, cohorts.length),
          withoutCohortDate,
          truncated: cohortGroupsTotal > cohorts.length || !pairsComplete,
          snapshot,
        };
      });
    } catch (err) {
      if (!(err instanceof AggregateDeclined)) throw err;
      return notComputed(
        memoryReasonForDecline(err.reason),
        "the store declined to compute these figures",
      );
    }
  };

  // ---- handlers ----------------------------------------------------------------------------------

  const preview: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const parsed = PreviewBody.safeParse(input.parsedBody ?? {});
    if (!parsed.success) return refuse(400, "report_request_invalid", issues(parsed.error));
    const p = plan(c, parsed.data.definition);
    if ("kind" in p) return p;
    return json(200, (await run(c, p)).body);
  });

  const listSaved: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const all = await wiring.store.list(c.tenantId);
    return json(200, {
      data: all.filter((r) => canView(c, r)).map((r) => view(c, r)),
      // The manifest's own reports beside them (ADR-0598): read-only, run as the viewer like any saved
      // report, and listed when not runnable too, with the reason, so a declaration is never hidden.
      declared: declared.filter((r) => canViewDeclared(c, r)).map(declaredView),
    });
  });

  const runDeclared: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const r = runnableDeclared(c, input.params["reportId"] ?? "");
    const p = plan(c, r.definition);
    if ("kind" in p) return p;
    const result = await run(c, p);
    const { body } = result;
    const kpi = r.kpi === null ? null : await kpiOf(c, p, r.kpi, body.totals);
    const pivot = r.pivot === null ? null : pivotTableOf(r.pivot, result);
    const funnel = r.funnel === null ? null : await funnelOf(c, p, r.funnel, r);
    const cohort = r.cohort === null ? null : await cohortOf(c, p, r.cohort);
    return json(200, {
      ...body,
      report: declaredView(r),
      ...(kpi !== null ? { kpi } : {}),
      ...(pivot !== null ? { pivot } : {}),
      ...(funnel !== null ? { funnel } : {}),
      ...(cohort !== null ? { cohort } : {}),
    });
  });

  const exportDeclared: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const r = runnableDeclared(c, input.params["reportId"] ?? "");
    const p = plan(c, r.definition);
    if ("kind" in p) return p;
    const result = await run(c, p);
    const raw = input.request.query["locale"];
    const requested = Array.isArray(raw) ? raw[0] : raw;
    return csvResponse(csvOf(p, result, typeof requested === "string" ? requested : null), r.id);
  });

  const save: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    if (c.userId === null)
      return refuse(
        403,
        "report_person_required",
        "a saved report belongs to a person; this credential names nobody",
      );
    const parsed = SavedBody.safeParse(input.parsedBody ?? {});
    if (!parsed.success) return refuse(400, "report_request_invalid", issues(parsed.error));
    const body = parsed.data;
    const roles = body.sharedRoles ?? [];
    const bad = sharingRefusal(body.sharing, roles);
    if (bad !== null) return bad;
    // Saved only if it runs for its owner: a report its author cannot run is not a report.
    const p = plan(c, body.definition);
    if ("kind" in p) return p;
    if ((await wiring.store.count(c.tenantId)) >= SAVED_REPORT_CATALOG_LIMIT) {
      return refuse(
        409,
        "report_catalog_full",
        `the company keeps ${SAVED_REPORT_CATALOG_LIMIT.toString()} saved reports; delete one first`,
      );
    }
    const saved = await wiring.store.create(c.tenantId, c.userId, {
      name: body.name,
      description: blankToNull(body.description),
      sharing: body.sharing,
      sharedRoles: roles,
      definition: body.definition,
    });
    return json(201, view(c, saved));
  });

  const readSaved: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    return json(200, view(c, await visible(c, input.params["reportId"] ?? "")));
  });

  const editSaved: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const existing = await visible(c, input.params["reportId"] ?? "");
    if (c.userId === null || existing.ownerId !== c.userId)
      return refuse(403, "report_not_owner", "only the report's owner edits it");
    const parsed = EditBody.safeParse(input.parsedBody ?? {});
    if (!parsed.success) return refuse(400, "report_request_invalid", issues(parsed.error));
    const body = parsed.data;
    const roles = body.sharedRoles ?? [];
    const bad = sharingRefusal(body.sharing, roles);
    if (bad !== null) return bad;
    const p = plan(c, body.definition);
    if ("kind" in p) return p;
    const result = await wiring.store.update(
      c.tenantId,
      existing.id,
      body.expectedVersion,
      c.userId,
      {
        name: body.name,
        description: blankToNull(body.description),
        sharing: body.sharing,
        sharedRoles: roles,
        definition: body.definition,
      },
    );
    if (result.kind === "not_found")
      return refuse(404, "report_not_found", "no saved report with this id is shared with you");
    if (result.kind === "version_conflict") {
      return json(409, {
        error: "report_version_conflict",
        detail: `the report was edited since you loaded version ${body.expectedVersion.toString()}; it is at version ${result.currentVersion.toString()}`,
        currentVersion: result.currentVersion,
      });
    }
    return json(200, view(c, result.report));
  });

  const deleteSaved: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const existing = await visible(c, input.params["reportId"] ?? "");
    if (c.userId === null || existing.ownerId !== c.userId)
      return refuse(403, "report_not_owner", "only the report's owner deletes it");
    await wiring.store.remove(c.tenantId, existing.id);
    return { kind: "empty", status: 204 };
  });

  const runSaved: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const saved = await visible(c, input.params["reportId"] ?? "");
    const p = plan(c, saved.definition);
    if ("kind" in p) return p;
    const { body } = await run(c, p);
    return json(200, { ...body, report: view(c, saved) });
  });

  /** The CSV of one run, headed in `requestedLocale` (the manifest's default when it names none it carries). */
  const csvOf = (
    p: Pick<ReportPlan, "entity" | "mode" | "columns" | "groups" | "aggregates">,
    result: {
      readonly finished: Pick<FinishedReport, "detailRows" | "groupedRows">;
      readonly computed: { readonly totals: Readonly<Record<string, AggregateValue>> };
    },
    requestedLocale: string | null,
  ): string => {
    const locale = pickManifestLocale(manifest, requestedLocale);
    const words = AGGREGATE_WORDS[locale.toLowerCase().startsWith("ar") ? "ar" : "en"]!;
    const label = (entity: string, field: string): string =>
      field === "id"
        ? words["id"]!
        : manifestLabel(
            manifest,
            locale,
            fieldLabelKeys(entity, field),
            titleCaseIdentifier(field),
          );
    const headings: CsvHeadings = {
      column: (col) =>
        col.via === null
          ? label(p.entity, col.field)
          : `${label(p.entity, col.field)} › ${label(col.target ?? p.entity, col.via)}`,
      group: (g) =>
        `${label(p.entity, g.field)}${g.bucket === null ? "" : ` (${words[g.bucket]!})`}`,
      // The key column names the reference; the label beside it says which of its fields is shown.
      groupLabel: (g) =>
        `${label(p.entity, g.field)} › ${label(g.target ?? p.entity, g.via ?? g.field)}`,
      aggregate: (a) =>
        a.fn === "count"
          ? words["count"]!
          : words[a.fn]!.replace("{f}", label(p.entity, a.field ?? "")),
      currency: words["currency"]!,
      total: words["total"]!,
      functionalCurrency: words["functional"]!,
    };
    return reportCsv(p, result.finished, result.computed.totals, headings);
  };

  const exportSaved: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const saved = await visible(c, input.params["reportId"] ?? "");
    const p = plan(c, saved.definition);
    if ("kind" in p) return p;
    const result = await run(c, p);
    const raw = input.request.query["locale"];
    const requested = Array.isArray(raw) ? raw[0] : raw;
    return csvResponse(
      csvOf(p, result, typeof requested === "string" ? requested : null),
      saved.name,
    );
  });

  const csvResponse = (csv: string, name: string): HandlerOutput => {
    const fileName = `${
      name
        .replace(/[^A-Za-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60) || "report"
    }.csv`;
    return {
      kind: "bytes",
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${fileName}"`,
        "cache-control": "no-store",
      },
      // A byte-order mark so a spreadsheet reads the UTF-8 file — Arabic headings and names — as UTF-8.
      bodyBytes: new TextEncoder().encode(`\uFEFF${csv}\r\n`),
    };
  };

  // ---- the engine as background work uses it (ADR-0582) ------------------------------------------

  /** A caller for a principal background work built, with the refusal a request would have had. */
  const backgroundCaller = (principal: ResolvedPrincipal, requestId: string): Caller | null => {
    const c = callerOf(principal, requestId);
    return "kind" in c ? null : c;
  };

  const refusalOf = (out: HandlerOutput): { status: number; code: string; detail: string } => {
    const body =
      out.kind === "json" && typeof out.body === "object" && out.body !== null
        ? (out.body as Record<string, unknown>)
        : {};
    return {
      status: out.kind === "json" ? out.status : 500,
      code: typeof body["error"] === "string" ? body["error"] : "report_run_failed",
      detail: typeof body["detail"] === "string" ? body["detail"] : "the report did not run",
    };
  };

  /** The keys a plan shows this caller now: a hop's column only while its target is still listable. */
  const shownOf = (c: Caller, definition: ReportDefinition): ReportShownNow => {
    const p = plan(c, definition);
    if ("kind" in p) return { kind: "refused", code: refusalOf(p).code };
    // A column read through a reference is only shown while the target is still listable for them:
    // the snapshot holds the label the target answered at run time.
    const unreadableTargets = new Set([
      ...p.columns
        .filter((x) => x.via !== null && x.target !== null && !listable(c, x.target))
        .map((x) => x.key),
      ...p.groups
        .filter((x) => x.via !== null && x.target !== null && !listable(c, x.target))
        .map((x) => `${x.key}#label`),
    ]);
    return {
      kind: "shown",
      keys: new Set(shownKeysOf(p).filter((k) => !unreadableTargets.has(k))),
    };
  };

  /** Which fields of each entity an outbound body may carry: those no classification marks sensitive. */
  let shareableCache: ReturnType<typeof entityEventShapes> | null = null;
  const shareable = (entity: string, field: string): boolean => {
    shareableCache ??= entityEventShapes(manifest);
    return shareableCache.get(entity)?.shareable.has(field) ?? false;
  };

  /** A declared report's result for a storage object or a webhook (ADR-0628): no sensitive value. */
  const machineOf = (
    p: ReportPlan,
    result: Awaited<ReturnType<typeof runKeeping>>,
    body: Readonly<Record<string, unknown>>,
    locale: string | null,
  ): DeclaredMachineOutput => {
    const sensitiveGroup = p.groups.find((g) => !shareable(p.entity, g.field));
    if (sensitiveGroup !== undefined) {
      return {
        kind: "refused",
        code: "report_groups_by_sensitive_field",
        detail: `the report groups by ${sensitiveGroup.field}, which the manifest classifies as sensitive, and a group cannot be left out of its own rows`,
      };
    }
    const moneySensitive = p.currencyField !== null && !shareable(p.entity, p.currencyField);
    const cols = new Set(
      p.columns
        .filter(
          (x) =>
            !shareable(p.entity, x.field) ||
            (x.via !== null && (x.target === null || !shareable(x.target, x.via))),
        )
        .map((x) => x.key),
    );
    const labels = new Set(
      p.groups
        .filter((g) => g.via !== null && (g.target === null || !shareable(g.target, g.via)))
        .map((g) => g.key),
    );
    const aggs = new Set(
      p.aggregates
        .filter(
          (a) =>
            (a.field !== null && !shareable(p.entity, a.field)) ||
            (a.money === "transaction" && moneySensitive),
        )
        .map((a) => a.key),
    );
    const left = [...cols, ...[...labels].map((k) => `${k}#label`), ...aggs];
    const machinePlan: ReportPlan = {
      ...p,
      columns: p.columns.map((x) =>
        cols.has(x.key) && x.withheld === null ? { ...x, withheld: "field_not_readable" } : x,
      ),
      groups: p.groups.map((g) =>
        labels.has(g.key) && g.labelWithheld === null
          ? { ...g, labelWithheld: "target_field_not_readable" }
          : g,
      ),
      aggregates: p.aggregates.map((a) =>
        aggs.has(a.key) && a.withheld === null ? { ...a, withheld: "field_not_readable" } : a,
      ),
    };
    const omit = (o: Readonly<Record<string, unknown>>, drop: ReadonlySet<string>) =>
      Object.fromEntries(Object.entries(o).filter(([k]) => !drop.has(k)));
    const rows =
      p.mode === "detail"
        ? result.finished.detailRows.map((r) => ({ id: r.id, cells: omit(r.cells, cols) }))
        : result.finished.groupedRows.map((r) => ({
            keys: r.keys,
            labels: omit(r.labels, labels),
            values: omit(r.values, aggs),
          }));
    const json: Record<string, unknown> = {
      report: body["report"],
      entity: p.entity,
      mode: p.mode,
      columns: p.columns.filter((x) => !cols.has(x.key)),
      groups: p.groups,
      aggregates: p.aggregates.filter((a) => !aggs.has(a.key)),
      rows,
      totals: omit(result.computed.totals, aggs),
      rowsShown: body["rowsShown"],
      rowsTotal: body["rowsTotal"],
      truncated: body["truncated"],
      withheld: [
        ...result.body.withheld,
        ...left.map((key) => ({ key, reason: "sensitive_class_not_sent" })),
      ],
      runAt: body["runAt"],
      // A KPI's figures are over its aggregate, so it goes only where none was left out.
      ...(aggs.size === 0 && body["kpi"] !== undefined ? { kpi: body["kpi"] } : {}),
    };
    return {
      kind: "ok",
      json,
      csv: `${csvOf(machinePlan, result, locale)}\r\n`,
      sensitiveWithheld: left,
    };
  };

  const runner: ReportBuilderRunner = {
    manifest,
    canView: (principal, saved) => {
      const c = backgroundCaller(principal, "req_report_visibility");
      return c === null ? null : canView(c, saved);
    },
    runForDelivery: async (principal, saved, requestId, locale) => {
      const c = backgroundCaller(principal, requestId);
      if (c === null) return { kind: "unavailable", detail: "this gateway is not ready to answer" };
      if (!canView(c, saved))
        return {
          kind: "refused",
          status: 404,
          code: "report_not_found",
          detail: "the report is not shared with this person",
        };
      const p = plan(c, saved.definition);
      if ("kind" in p) return { kind: "refused", ...refusalOf(p) };
      try {
        const result = await run(c, p);
        return {
          kind: "ran",
          csv: `${csvOf(p, result, locale)}\r\n`,
          rowsTotal: result.computed.rowsTotal,
          truncated: result.computed.truncated || !result.body.scan.complete,
          // A target the reader may not read is found only by running, so its columns leave the shown set here.
          shownKeys: shownKeysOf(p).filter(
            (k) => !result.body.withheld.some((w) => w.key === k || `${w.key}#label` === k),
          ),
          withheldKeys: [...new Set(result.body.withheld.map((w) => w.key))],
        };
      } catch (err) {
        if (err instanceof Answered) return { kind: "refused", ...refusalOf(err.output) };
        throw err;
      }
    },
    shownNow: (principal, saved) => {
      const c = backgroundCaller(principal, "req_report_shown");
      if (c === null) return { kind: "unavailable" };
      if (!canView(c, saved)) return { kind: "refused", code: "report_not_found" };
      return shownOf(c, saved.definition);
    },
    declaredDeliveryCsv: (stored, locale) => {
      // The CSV of what the slot sent (ADR-0637), written from the stored body by the export route's
      // own writer and headed in the reader's language now; null for a body this binary did not write.
      const b = parseStoredReportBody(stored);
      return b === null
        ? null
        : `${csvOf(b.plan, { finished: b.finished, computed: { totals: b.totals } }, locale)}\r\n`;
    },
    declaredShownNow: (principal, reportId) => {
      const c = backgroundCaller(principal, "req_report_shown");
      if (c === null) return { kind: "unavailable" };
      const r = declared.find((x) => x.id === reportId);
      if (r === undefined || !canViewDeclared(c, r))
        return { kind: "refused", code: "report_not_found" };
      if (!r.runnable) return { kind: "refused", code: "report_not_runnable" };
      return shownOf(c, r.definition);
    },
    rolesOf: (principal) => {
      const r = wiring.principalRoles(principal);
      return new Set<string>([r.primaryRole, ...(r.secondaryRoles ?? [])]);
    },
    declaredSchedules: () =>
      declared.flatMap((r) =>
        r.runnable && r.schedule !== null ? [{ reportId: r.id, schedule: r.schedule }] : [],
      ),
    runDeclaredForDelivery: async (principal, reportId, requestId) => {
      const c = backgroundCaller(principal, requestId);
      if (c === null) return { kind: "unavailable", detail: "this gateway is not ready to answer" };
      try {
        const r = runnableDeclared(c, reportId);
        const p = plan(c, r.definition);
        if ("kind" in p) return { kind: "refused", ...refusalOf(p) };
        const result = await run(c, p);
        const kpi = r.kpi === null ? null : await kpiOf(c, p, r.kpi, result.body.totals);
        // Exactly what `GET …/declared/{id}/run` answers this person, so a stored delivery opens as
        // the report as it ran at the slot rather than as it is when opened.
        const body = {
          ...result.body,
          report: declaredView(r),
          ...(kpi !== null ? { kpi } : {}),
        };
        return {
          kind: "ran",
          rowsTotal: result.computed.rowsTotal,
          mode: p.mode,
          truncated: result.computed.truncated || !result.body.scan.complete,
          body,
          shownKeys: shownKeysOf(p).filter(
            (k) => !result.body.withheld.some((w) => w.key === k || `${w.key}#label` === k),
          ),
          withheldKeys: [...new Set(result.body.withheld.map((w) => w.key))],
          csv: (locale) => `${csvOf(p, result, locale)}\r\n`,
          machine: (locale) => machineOf(p, result, body, locale),
        };
      } catch (err) {
        if (err instanceof Answered) return { kind: "refused", ...refusalOf(err.output) };
        throw err;
      }
    },
  };

  const O = REPORT_BUILDER_OPERATIONS;
  const R = REPORT_BUILDER_ROUTE_REFUSALS;
  const base = ["v1", "report-builder"] as const;
  const routes: readonly ExtraGatewayRoute[] = [
    {
      route: route(O.preview, "POST", [...base, "preview"]),
      handler: preview,
      refusals: R.preview,
    },
    {
      route: route(O.listSaved, "GET", [...base, "reports"]),
      handler: listSaved,
      refusals: R.listSaved,
    },
    { route: route(O.save, "POST", [...base, "reports"]), handler: save, refusals: R.save },
    {
      route: route(O.readSaved, "GET", [...base, "reports", { param: "reportId" }]),
      handler: readSaved,
      refusals: R.readSaved,
    },
    {
      route: route(O.editSaved, "PUT", [...base, "reports", { param: "reportId" }]),
      handler: editSaved,
      refusals: R.editSaved,
    },
    {
      route: route(O.deleteSaved, "DELETE", [...base, "reports", { param: "reportId" }]),
      handler: deleteSaved,
      refusals: R.deleteSaved,
    },
    {
      route: route(O.runSaved, "GET", [...base, "reports", { param: "reportId" }, "run"]),
      handler: runSaved,
      refusals: R.runSaved,
    },
    {
      route: route(O.exportSaved, "GET", [...base, "reports", { param: "reportId" }, "export"]),
      handler: exportSaved,
      refusals: R.exportSaved,
    },
    {
      route: route(O.runDeclared, "GET", [...base, "declared", { param: "reportId" }, "run"]),
      handler: runDeclared,
      refusals: R.runDeclared,
    },
    {
      route: route(O.exportDeclared, "GET", [...base, "declared", { param: "reportId" }, "export"]),
      handler: exportDeclared,
      refusals: R.exportDeclared,
    },
  ];
  return { routes, runner };
}
