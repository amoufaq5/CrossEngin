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
  REPORT_ROW_LIMIT_MAX,
  SAVED_REPORT_SHARINGS,
  attachHops,
  bucketValue,
  compareGroupKeys,
  computeReport,
  planReport,
  reportCsv,
  reportFields,
  tableDefinitionOf,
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
import { analysisGridCsv } from "./report-grid-csv.js";
import { parseStoredReportBody } from "./report-stored-body.js";
import {
  SAVED_REPORT_CATALOG_LIMIT,
  type SavedReport,
  type SavedReportStorePort,
} from "./report-builder-store.js";
import {
  analysisOfDefinition,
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
  bucketKeyStart,
  cohortOf as cohortTableOf,
  funnelSteps,
  funnelWindowStart,
  pivotKeyId,
  pivotMarginNeeds,
  pivotOf,
  readMarginPages,
  type MarginStop,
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

/**
 * Groups one page of a pivot margin grouping reads (ADR-0656): the group ceiling one database
 * statement reads (ADR-0646).
 */
export const PIVOT_MARGIN_PAGE_SIZE = REPORT_GROUP_CEILING;

/**
 * Groups one pivot margin grouping reads at most across its pages (ADR-0656), five pages. A grouping
 * stops paging as soon as it has found every margin a shown cell needs, so a pivot whose shown
 * columns rank among the first 20,000 still costs one statement per margin; only one whose shown
 * columns rank further pays for more pages, each a full re-aggregation. Past this ceiling a shown
 * column keeps no margin and `marginsComplete` says so. The cost is measured in ADR-0656.
 */
export const PIVOT_MARGIN_GROUP_CEILING = 100_000;

/**
 * A reading a run makes beside its own figures (ADR-0636): a pivot's margins, a funnel's steps, a
 * cohort's periods. On the database path it is read inside the run's own snapshot, so it and the
 * report's figures describe one moment; `database` answering null hands it to `memory` instead. On
 * the record path `memory` is given the records the run drained, when it drained them.
 */
interface RunExtra<T> {
  /**
   * `run` is the report's own figures, read just before — in the same snapshot when the store offers
   * one: a pivot's margins page until they have found every margin its shown cells need (ADR-0656).
   */
  readonly database: (
    agg: EntityAggregator,
    snapshot: boolean,
    run: ComputedReport,
  ) => Promise<T | null>;
  readonly memory: (drained: {
    /** The run's own records, or null when the run was computed by the database. */
    readonly records: readonly Rec[] | null;
    readonly complete: boolean;
    /** Why the run itself was computed record by record, or null when it was not. */
    readonly reason: ReportMemoryReason | null;
    /**
     * True when every read `memory` makes runs inside one read-only snapshot, the run's own drain
     * among them (ADR-0646). Only a reading that asked for one (`oneMoment`) is ever given true.
     */
    readonly snapshot: boolean;
  }) => Promise<T>;
  /**
   * The record path reads this extra and the run's own records in one read-only snapshot when the
   * store offers one (ADR-0646): a funnel's steps and a cohort's activity drain the list more than
   * once, and separate drains are separate moments.
   */
  readonly oneMoment?: boolean;
}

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

/** How a cohort period is spelled, by bucket, for a refusal naming the expected shape (ADR-0636). */
const COHORT_KEY_SHAPE: Readonly<Record<"day" | "month" | "year", string>> = {
  day: "YYYY-MM-DD",
  month: "YYYY-MM",
  year: "YYYY",
};

/** One sentence per code across every route: the API description holds one body per code. */
const REQUEST_INVALID: OpenApiRouteRefusal = {
  status: "400",
  code: "report_request_invalid",
  sentence: "The request is not what this route takes.",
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
  runSaved: [REQUEST_INVALID, NOT_FOUND, ...RUN_REFUSALS],
  exportSaved: [REQUEST_INVALID, NOT_FOUND, ...RUN_REFUSALS],
  runDeclared: [REQUEST_INVALID, NOT_FOUND, NOT_RUNNABLE, ...RUN_REFUSALS],
  exportDeclared: [REQUEST_INVALID, NOT_FOUND, NOT_RUNNABLE, ...RUN_REFUSALS],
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
    subtotal: "Subtotal",
    step: "Step",
    fromPrevious: "% of previous step",
    fromFirst: "% of first step",
    cohort: "Cohort",
    size: "Size",
    period: "Period {n}",
    periodPercent: "Period {n} %",
    beforeCohort: "Before the cohort",
    beyondWindow: "Beyond the periods shown",
    withoutEvent: "Without the activity",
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
    subtotal: "المجموع الفرعي",
    step: "الخطوة",
    fromPrevious: "٪ من الخطوة السابقة",
    fromFirst: "٪ من الخطوة الأولى",
    cohort: "المجموعة",
    size: "الحجم",
    period: "الفترة {n}",
    periodPercent: "الفترة {n} ٪",
    beforeCohort: "قبل المجموعة",
    beyondWindow: "بعد الفترات المعروضة",
    withoutEvent: "دون النشاط",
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
  const plan = (
    c: Caller,
    d: ReportDefinition,
    reading: { readonly pivotMargin?: boolean } = {},
  ): ReportPlan | HandlerOutput => {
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
      ...(reading.pivotMargin === true ? { pivotMargin: true } : {}),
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
  const pushedDown = async <T>(
    c: Caller,
    p: ReportPlan,
    extra: RunExtra<T> | undefined,
  ): Promise<
    | {
        readonly computed: ComputedReport;
        readonly recordsRead: number;
        readonly aggregation: ReportAggregation;
        /** The labels read through a hop, read inside the same snapshot as the figures (ADR-0628). */
        readonly answers: HopLabels["answers"];
        /** The run's extra reading, read inside the same snapshot (ADR-0636), or null when it declined. */
        readonly extra: { readonly value: T } | null;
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
      const answers = await readHops(c, figures.computed);
      // And the run's extra reading (ADR-0636) — a pivot's margins, a funnel's steps, a cohort's
      // periods — so it describes the moment the report's own figures do.
      const read =
        extra === undefined ? null : await extra.database(agg, snapshot, figures.computed);
      return { ...figures, answers, extra: read === null ? null : { value: read } };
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
   * Runs `fn` with every entity read it makes for the tenant — list pages through the handlers among
   * them — inside one read-only snapshot when the gateway's store offers one (ADR-0646), with
   * `snapshot` true; otherwise as separate reads, with `snapshot` false, so the caller does not claim
   * one moment.
   */
  const inOneReadSnapshot = async <T>(
    c: Caller,
    fn: (snapshot: boolean) => Promise<T>,
  ): Promise<T> => {
    const snap = c.facts.readSnapshot ?? null;
    if (snap === null) return fn(false);
    try {
      return await snap(c.tenantId, () => fn(true));
    } catch (err) {
      if (err instanceof ReadSnapshotUnavailable) return fn(false);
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
  const run = <T = never>(c: Caller, p: ReportPlan, extra?: RunExtra<T>) =>
    keepingUnreadableStoredValues(() => runKeeping(c, p, extra));

  /** One run's answer, whatever reading it made beside its figures. */
  type RunResult = Awaited<ReturnType<typeof runKeeping<unknown>>>;

  const runKeeping = async <T = never>(c: Caller, p: ReportPlan, extra?: RunExtra<T>) => {
    const pushed = await pushedDown(c, p, extra);
    let computed: ComputedReport;
    let recordsRead: number;
    let complete: boolean;
    let aggregation: ReportAggregation;
    let extraValue: T | undefined;
    if ("memory" in pushed) {
      const reason = pushed.memory;
      const recordPath = async (snapshot: boolean) => {
        const drained = await drain(c, p);
        const value =
          extra === undefined
            ? undefined
            : await extra.memory({
                records: drained.records,
                complete: drained.complete,
                reason,
                snapshot,
              });
        return { drained, value };
      };
      // A reading that drains more than once reads with the run's own drain in one snapshot when the
      // store offers one (ADR-0646), so its figures and the report's describe one moment.
      const read =
        extra?.oneMoment === true
          ? await inOneReadSnapshot(c, recordPath)
          : await recordPath(false);
      computed = computeReport(p, read.drained.records);
      recordsRead = read.drained.records.length;
      complete = read.drained.complete;
      aggregation = { path: "memory", reason, field: pushed.field };
      extraValue = read.value;
    } else {
      ({ computed, recordsRead, aggregation } = pushed);
      // Every matching record was totalled; a cut in the groups is said by `aggregation` and `truncated`.
      complete = true;
      if (extra !== undefined)
        extraValue =
          pushed.extra !== null
            ? pushed.extra.value
            : extra.oneMoment === true
              ? await inOneReadSnapshot(c, (snapshot) =>
                  extra.memory({ records: null, complete: false, reason: null, snapshot }),
                )
              : await extra.memory({
                  records: null,
                  complete: false,
                  reason: null,
                  snapshot: false,
                });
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
      extra: extraValue,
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

  /** A plan for a definition derived from a report, refused exactly as the report's own. */
  const derivedPlan = (
    c: Caller,
    d: ReportDefinition,
    reading: { readonly pivotMargin?: boolean } = {},
  ): ReportPlan => {
    const p = plan(c, d, reading);
    if ("kind" in p) throw new Answered(p);
    return p;
  };

  /** A part of an analysis that is not computed, and why. */
  const notComputed = (reason: string, detail: string) => ({ computed: false, reason, detail });

  /**
   * The records a plan's list returns as the viewer, for a reading the record path makes beside a run
   * (ADR-0636), or why they could not be read: a filter the list does not serve is the reading's own
   * refusal rather than the report's, and a read the ceiling cut is not counted from.
   */
  const drainForReading = async (
    c: Caller,
    p: ReportPlan,
  ): Promise<
    { readonly records: readonly Rec[] } | { readonly refused: Record<string, unknown> }
  > => {
    try {
      const d = await drain(c, p);
      if (!d.complete)
        return {
          refused: notComputed(
            "read_ceiling",
            `more than ${REPORT_READ_CEILING.toString()} records would have to be read one by one to count this`,
          ),
        };
      return { records: d.records };
    } catch (err) {
      if (err instanceof Answered && err.output.kind === "json" && err.output.status === 400)
        return {
          refused: notComputed(
            "filter_not_served",
            "the list does not serve this condition, so it is not counted record by record",
          ),
        };
      throw err;
    }
  };

  /**
   * One margin grouping as read: its groups, how many it read of how many there were, and why it
   * stopped (ADR-0662) — so a grouping that read fewer than there were says whether it had every
   * margin it needed or was cut.
   */
  interface MarginGrouping {
    readonly groups: ComputedReport["groupedRows"];
    readonly read: number;
    readonly total: number;
    readonly stopped: MarginStop;
  }

  /** One subtotal level's groupings as read (ADR-0656): by its prefix and the columns, and by it alone. */
  interface SubtotalLevelRead {
    readonly level: number;
    readonly cells: MarginGrouping;
    readonly totals: MarginGrouping;
  }

  /** What a pivot's margins read: the row and column groupings, and where they were computed. */
  interface PivotMarginsRead {
    readonly rows: MarginGrouping;
    readonly columns: MarginGrouping;
    /** With two or more row fields (ADR-0646, ADR-0656): one entry per leading prefix of the row fields. */
    readonly subtotals: readonly SubtotalLevelRead[] | null;
    readonly path: "database" | "memory";
    readonly snapshot: boolean;
  }

  /**
   * A pivot's margins (ADR-0636): the same report grouped by its row fields alone and by its column
   * fields alone, read beside the cells — inside the run's own snapshot on the database path, and over
   * the run's own records on the record path — so a margin is that grouping's own figure and never a
   * sum of cells. With two or more row fields the subtotals at each leading prefix of the row fields
   * are two more groupings each, read the same way (ADR-0646, ADR-0656). Every plan is derived from the
   * viewer's report before anything is read, so it is refused exactly as the report is.
   *
   * On the database path a margin grouping reads in pages of `PIVOT_MARGIN_PAGE_SIZE` groups, in key
   * order, and stops as soon as it has found every margin the run's shown cells need — so a shown
   * column ranking past the first page still gets its margin — or when the groups run out, or at
   * `PIVOT_MARGIN_GROUP_CEILING` (ADR-0656). Each page after the first starts after the last group of
   * the one before (a keyset, ADR-0662), so it groups only the rows past that group rather than every
   * row again, and it can neither repeat a group nor skip one that existed throughout — inside the
   * run's snapshot or outside one, though outside one (`snapshot: false`) the pages' figures describe
   * different moments, which the answer already says. The record path groups at most
   * `REPORT_READ_CEILING` records, so its margins are never cut.
   */
  const pivotExtra = (
    c: Caller,
    p: ReportPlan,
    d: ReportDefinition,
    pv: DeclaredPivot,
  ): RunExtra<PivotMarginsRead> => {
    const table = tableDefinitionOf(d);
    const rows = pv.rowKeys.length;
    const marginPlan = (groupBy: ReportDefinition["groupBy"]): ReportPlan => ({
      // Planned as a pivot's margin, so a prefix of the row fields and the column fields together
      // (up to four) is not refused by a saved table's group limit (ADR-0656).
      ...derivedPlan(
        c,
        { ...table, groupBy, sort: [], limit: REPORT_ROW_LIMIT_MAX },
        { pivotMargin: true },
      ),
      // Past the row limit a saved definition may name: a margin is read to the group ceiling.
      limit: PIVOT_MARGIN_GROUP_CEILING,
    });
    const rowPlan = marginPlan(d.groupBy.slice(0, rows));
    const colPlan = marginPlan(d.groupBy.slice(rows));
    const subPlans: { level: number; cells: ReportPlan; totals: ReportPlan }[] = [];
    for (let level = 1; level < rows; level += 1) {
      subPlans.push({
        level,
        cells: marginPlan([...d.groupBy.slice(0, level), ...d.groupBy.slice(rows)]),
        totals: marginPlan(d.groupBy.slice(0, level)),
      });
    }
    return {
      database: async (agg, snapshot, run) => {
        const entry = c.facts.recordQuery.catalog.get(p.entity);
        if (entry === undefined) return null;
        const needs = pivotMarginNeeds({
          rowKeys: pv.rowKeys,
          columnKeys: pv.columnKeys,
          groups: run.groupedRows,
        });
        /**
         * One margin grouping, read page by page (ADR-0656) until every id in `needed` was read (the
         * margins the shown cells need, keyed over `keys`), the groups run out, or the ceiling.
         */
        const read = async (
          mp: ReportPlan,
          keys: readonly string[],
          needed: ReadonlySet<string>,
        ): Promise<MarginGrouping | null> => {
          const out = await readMarginPages({
            needed,
            idOf: (g) => pivotKeyId(g, keys),
            pageSize: PIVOT_MARGIN_PAGE_SIZE,
            ceiling: PIVOT_MARGIN_GROUP_CEILING,
            fetch: async (after: readonly (string | null)[] | null, limit) => {
              const pagePlan = { ...mp, limit };
              const dec = pushdownFor(pagePlan, manifest, entry.listConfig, limit);
              if (dec.kind === "memory") return null;
              const res = await agg.aggregateRecords(c.tenantId, mp.entity, {
                ...dec.query,
                ...(after !== null ? { groupAfter: after } : {}),
              });
              return {
                groups: reportFromAggregate(pagePlan, dec, res, null, snapshot).computed
                  .groupedRows,
                returned: res.groups.length,
                groupCount: res.groupCount,
                // The store's own keys, not the report's rendering of them: the next page's cursor
                // is compared with exactly what the store ordered by.
                after: res.groups[res.groups.length - 1]?.keys ?? null,
              };
            },
          });
          return out === null
            ? null
            : { groups: out.groups, read: out.read, total: out.total, stopped: out.stopped };
        };
        const rowFields = pv.rowKeys;
        const r = await read(rowPlan, rowFields, needs.rows);
        const col = await read(colPlan, pv.columnKeys, needs.columns);
        if (r === null || col === null) return null;
        const subtotals: SubtotalLevelRead[] = [];
        for (const sp of subPlans) {
          const prefix = rowFields.slice(0, sp.level);
          const cells = await read(
            sp.cells,
            [...prefix, ...pv.columnKeys],
            needs.subtotalCells.get(sp.level) ?? new Set(),
          );
          const totals = await read(
            sp.totals,
            prefix,
            needs.subtotalTotals.get(sp.level) ?? new Set(),
          );
          if (cells === null || totals === null) return null;
          subtotals.push({ level: sp.level, cells, totals });
        }
        return {
          rows: r,
          columns: col,
          subtotals: subPlans.length === 0 ? null : subtotals,
          path: "database",
          snapshot,
        };
      },
      memory: async ({ records }) => {
        const recs = records ?? (await drain(c, p)).records;
        const grouping = (mp: ReportPlan): MarginGrouping => {
          const computed = computeReport(mp, recs);
          const total = Math.max(computed.rowsTotal, computed.groupedRows.length);
          return {
            groups: computed.groupedRows,
            read: computed.groupedRows.length,
            total,
            stopped: computed.groupedRows.length >= total ? "all_groups_read" : "ceiling",
          };
        };
        return {
          rows: grouping(rowPlan),
          columns: grouping(colPlan),
          subtotals:
            subPlans.length === 0
              ? null
              : subPlans.map((sp) => ({
                  level: sp.level,
                  cells: grouping(sp.cells),
                  totals: grouping(sp.totals),
                })),
          path: "memory",
          snapshot: false,
        };
      },
    };
  };

  /**
   * A pivot (ADR-0627, ADR-0636): the report's own grouped run, by its row fields then its column
   * fields, laid out as a table with its margins. The run is the report builder's, on either path, so
   * the viewer's grant, withholding and refusals are exactly a grouped report's, and a measure they may
   * not read is withheld in every cell, every margin and the grand total, and named in `withheld`.
   */
  const pivotTableOf = (
    pv: DeclaredPivot,
    result: Awaited<ReturnType<typeof runKeeping<PivotMarginsRead>>>,
  ): Record<string, unknown> => {
    const margins = result.extra!;
    const reads = (g: MarginGrouping) => ({ read: g.read, total: g.total, stopped: g.stopped });
    return {
      computed: true,
      path: margins.path,
      // The cells, the margins and the grand total read one moment only on the database path inside
      // the store's snapshot; the record path reads them from one drain, which is many reads.
      snapshot: margins.snapshot,
      ...pivotOf({
        rowKeys: pv.rowKeys,
        columnKeys: pv.columnKeys,
        measureKeys: pv.measureKeys,
        groups: result.finished.groupedRows,
        groupsTotal: result.computed.rowsTotal,
        margins: {
          rows: margins.rows.groups,
          columns: margins.columns.groups,
          grand: result.computed.totals,
          subtotals:
            margins.subtotals === null
              ? null
              : margins.subtotals.map((l) => ({
                  level: l.level,
                  cells: l.cells.groups,
                  totals: l.totals.groups,
                })),
        },
      }),
      // How far each margin grouping looked (ADR-0646, ADR-0656): a grouping that read fewer groups
      // than there were stopped once it had every margin a shown cell needs, or at the ceiling — the
      // second leaves a shown row or column without its margin, which `marginsComplete` says — and
      // `stopped` names which (ADR-0662).
      marginReads: {
        ceiling: PIVOT_MARGIN_GROUP_CEILING,
        pageSize: PIVOT_MARGIN_PAGE_SIZE,
        rows: reads(margins.rows),
        columns: reads(margins.columns),
        ...(margins.subtotals === null || margins.subtotals[0] === undefined
          ? {}
          : {
              subtotalCells: reads(margins.subtotals[0].cells),
              subtotalTotals: reads(margins.subtotals[0].totals),
              subtotalLevels: margins.subtotals.map((l) => ({
                level: l.level,
                cells: reads(l.cells),
                totals: reads(l.totals),
              })),
            }),
      },
    };
  };

  /**
   * A funnel's steps (ADR-0627, ADR-0636). Step `n` counts the records meeting the report's own
   * filters, the window, and the conditions of steps `1 .. n` together.
   *
   * On the database path that is one aggregate statement per step, read inside the report's own
   * snapshot, so the steps and the report's own total describe one moment. On the record path each
   * step is the viewer's own list with every condition up to it, drained and counted, all of them and
   * the run's own drain inside one read-only snapshot (ADR-0646); a store that cannot open one gets
   * `steps_not_one_moment` rather than counts read at different moments. The window is applied to the
   * records' own window field (`created_at` unless the report names another date), compared as the
   * canonical value the list serves. A step read the ceiling cut is not counted from.
   *
   * Each step's condition is first planned as a filter of this viewer's report, so a step on a field
   * they may not read, or one the list does not filter by, refuses the run exactly as the report's own
   * filter would.
   */
  const funnelExtra = (
    c: Caller,
    p: ReportPlan,
    d: ReportDefinition,
    f: DeclaredFunnel,
  ): RunExtra<Record<string, unknown>> => {
    const table = tableDefinitionOf(d);
    for (const st of f.steps) derivedPlan(c, { ...table, filters: st.filters });
    const at = now();
    let window: { declared: string; field: string; from: string; to: string } | null = null;
    let refused: Record<string, unknown> | null = null;
    if (f.window !== null && f.windowField !== null) {
      const use = timeFieldUse(c, p.entity, f.windowField);
      if (!use.ok) refused = notComputed(use.reason, use.detail);
      else {
        const start = funnelWindowStart(at, f.window).toISOString();
        window = {
          declared: f.window.declared,
          field: f.windowField,
          from: use.kind === "datetime" ? start : start.slice(0, 10),
          to: at.toISOString(),
        };
      }
    }
    return {
      database: async (agg, snapshot) => {
        if (refused !== null) return refused;
        const ready = databaseReadiness(c, p);
        const entry = c.facts.recordQuery.catalog.get(p.entity);
        if (!ready.ok || entry === undefined) return null;
        const stepFilters: (typeof ready.decision.query.filters)[] = [];
        for (const st of f.steps) {
          const sp = derivedPlan(c, { ...table, filters: st.filters });
          const dec = pushdownFor(sp, manifest, entry.listConfig);
          if (dec.kind === "memory") return null;
          stepFilters.push(dec.query.filters);
        }
        const filters = [...ready.decision.query.filters];
        if (window !== null) filters.push({ field: window.field, op: "gte", value: window.from });
        try {
          const counts: { name: string; count: number }[] = [];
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
          return { computed: true, path: "database", window, steps: funnelSteps(counts), snapshot };
        } catch (err) {
          if (err instanceof AggregateDeclined) return null;
          throw err;
        }
      },
      memory: async ({ reason, snapshot }) => {
        if (refused !== null) return refused;
        // Each step is a drain of its own, and a write between two drains would let a later step count
        // a record an earlier one did not (ADR-0646). The steps are read in one snapshot or not at all.
        if (!snapshot)
          return notComputed(
            "steps_not_one_moment",
            "this store cannot read the steps at one moment, so they are not counted record by record",
          );
        const counts: { name: string; count: number }[] = [];
        const conditions: ReportDefinition["filters"][number][] = [...table.filters];
        for (const st of f.steps) {
          conditions.push(...st.filters);
          const sp = plan(c, { ...table, filters: [...conditions] });
          if ("kind" in sp) {
            return notComputed(
              "filter_not_served",
              "the steps' conditions together are not one list query, so they are not counted record by record",
            );
          }
          const read = await drainForReading(c, sp);
          if ("refused" in read) return read.refused;
          const from = window?.from ?? null;
          counts.push({
            name: st.name,
            count:
              from === null
                ? read.records.length
                : read.records.filter((r) => {
                    const v = r[window!.field];
                    return typeof v === "string" && v >= from;
                  }).length,
          });
        }
        return {
          computed: true,
          path: "memory",
          memoryReason: reason,
          window,
          steps: funnelSteps(counts),
          snapshot: true,
        };
      },
      oneMoment: true,
    };
  };

  /** A cohort range as the run route reads it (ADR-0636): only cohorts before this period are shown. */
  interface CohortRange {
    readonly before: string | null;
  }

  /**
   * A cohort (ADR-0627, ADR-0636): each cohort's size and how many of its records had their activity
   * in each period after it, as the viewer. The latest `COHORT_MAX_ROWS` cohorts are shown, oldest
   * first, or the latest before `range.before` when the reader asks for an earlier range; the activity
   * reading is bounded to the cohorts shown.
   *
   * On the database path that is two aggregate statements inside the report's own snapshot. On the
   * record path the cohorts are cut from the run's own records by the builder's own bucket, and the
   * activity reading is the viewer's list with the retention condition, drained and placed the same
   * way. The activity reading is planned as this viewer's own grouped report first, so a retention
   * condition or an activity date they may not read refuses the run as grouping by it would.
   */
  const cohortExtra = (
    c: Caller,
    p: ReportPlan,
    co: DeclaredCohort,
    range: CohortRange,
  ): RunExtra<Record<string, unknown>> => {
    const activityPlan = derivedPlan(c, co.activityDefinition);
    const single = co.activityField === co.cohortField;
    const beforeBound =
      range.before === null ? null : bucketBound(range.before, co.bucket, co.cohortKind);
    const finish = (
      sizes: readonly { cohort: string; size: number }[],
      cohortsTotal: number,
      withoutCohortDate: number | null,
      pairs: readonly { cohort: string | null; activity: string | null; count: number }[],
      pairsComplete: boolean,
      extra: Record<string, unknown>,
    ) => {
      const table = cohortTableOf({
        bucket: co.bucket,
        retentionBuckets: co.retentionBuckets,
        sizes,
        pairs,
      });
      return {
        computed: true,
        ...extra,
        cohortField: co.cohortField,
        activityField: co.activityField,
        ...table,
        range: { before: range.before },
        cohortsShown: sizes.length,
        cohortsTotal: Math.max(cohortsTotal, sizes.length),
        // Cohorts exist before the oldest one shown, which an earlier range would show.
        earlier: cohortsTotal > sizes.length,
        withoutCohortDate,
        truncated: cohortsTotal > sizes.length || !pairsComplete,
      };
    };
    return {
      database: async (agg, snapshot) => {
        const ready = databaseReadiness(c, p);
        const entry = c.facts.recordQuery.catalog.get(p.entity);
        if (!ready.ok || entry === undefined) return null;
        const activity = pushdownFor(activityPlan, manifest, entry.listConfig);
        if (activity.kind === "memory") return null;
        const bounded =
          beforeBound === null
            ? []
            : [{ field: co.cohortField, op: "lt" as const, value: beforeBound }];
        try {
          // The latest cohorts: key descending, one more than shown so a cohort of records with no
          // cohort date (which sorts among them) never takes a shown cohort's place.
          const sizes = await agg.aggregateRecords(c.tenantId, p.entity, {
            ...ready.decision.query,
            filters: [...ready.decision.query.filters, ...bounded],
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
                ...bounded,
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
          return finish(
            cohorts,
            cohortGroupsTotal,
            // A bounded range excludes the records with no cohort date, so it does not count them.
            beforeBound === null ? withoutCohortDate : null,
            pairs,
            pairsComplete,
            { path: "database", snapshot },
          );
        } catch (err) {
          if (err instanceof AggregateDeclined) return null;
          throw err;
        }
      },
      memory: async ({ records, complete, reason, snapshot }) => {
        let recs = records;
        if (recs === null) {
          const read = await drainForReading(c, p);
          if ("refused" in read) return read.refused;
          recs = read.records;
        } else if (!complete) {
          return notComputed(
            "read_ceiling",
            `more than ${REPORT_READ_CEILING.toString()} records would have to be read one by one to count this`,
          );
        }
        const keyOf = (r: Rec, field: string) => bucketValue(r[field], co.bucket);
        const inRange = (k: string) => range.before === null || k < range.before;
        const sizesByKey = new Map<string, number>();
        let withoutCohortDate = 0;
        for (const r of recs) {
          const k = keyOf(r, co.cohortField);
          if (k === null) withoutCohortDate += 1;
          else if (inRange(k)) sizesByKey.set(k, (sizesByKey.get(k) ?? 0) + 1);
        }
        const keys = [...sizesByKey.keys()].sort(compareGroupKeys);
        const shownKeys = keys.slice(Math.max(0, keys.length - COHORT_MAX_ROWS));
        const shown = new Set(shownKeys);
        let activityRecs: readonly Rec[] = recs;
        if (co.retentionFilters.length > 0) {
          const read = await drainForReading(c, activityPlan);
          if ("refused" in read) return read.refused;
          activityRecs = read.records;
        }
        const pairCounts = new Map<string, { cohort: string; activity: string; count: number }>();
        for (const r of activityRecs) {
          const ck = keyOf(r, co.cohortField);
          const ak = keyOf(r, co.activityField);
          if (ck === null || ak === null || !shown.has(ck)) continue;
          const id = `${ck}\u0000${ak}`;
          const cur = pairCounts.get(id) ?? { cohort: ck, activity: ak, count: 0 };
          pairCounts.set(id, { ...cur, count: cur.count + 1 });
        }
        return finish(
          shownKeys.map((k) => ({ cohort: k, size: sizesByKey.get(k)! })),
          keys.length,
          range.before === null ? withoutCohortDate : null,
          [...pairCounts.values()],
          true,
          // Its sizes and its activity reading are separate drains, read in one snapshot when the store
          // offers one (ADR-0646) and said otherwise.
          { path: "memory", memoryReason: reason, snapshot },
        );
      },
      oneMoment: true,
    };
  };

  /** The layout a report's kind adds, as the run route answers it beside the body. */
  interface Analysed {
    readonly pivot: Record<string, unknown> | null;
    readonly funnel: Record<string, unknown> | null;
    readonly cohort: Record<string, unknown> | null;
  }

  /**
   * Runs a planned definition as the viewer with the reading its kind adds (ADR-0636), in one run:
   * a pivot's margins, a funnel's steps or a cohort's periods are read inside the report's own
   * snapshot on the database path and over its own records on the record path. A definition of no
   * analysed kind is the plain run.
   */
  const runAnalysed = async (
    c: Caller,
    p: ReportPlan,
    d: ReportDefinition,
    layout: ReturnType<typeof analysisOfDefinition>,
    range: CohortRange,
  ): Promise<{ readonly result: RunResult; readonly analysed: Analysed }> => {
    const none: Analysed = { pivot: null, funnel: null, cohort: null };
    if (layout.pivot !== null) {
      const result = await run(c, p, pivotExtra(c, p, d, layout.pivot));
      return { result, analysed: { ...none, pivot: pivotTableOf(layout.pivot, result) } };
    }
    if (layout.funnel !== null) {
      const result = await run(c, p, funnelExtra(c, p, d, layout.funnel));
      return { result, analysed: { ...none, funnel: result.extra ?? null } };
    }
    if (layout.cohort !== null) {
      const result = await run(c, p, cohortExtra(c, p, layout.cohort, range));
      return { result, analysed: { ...none, cohort: result.extra ?? null } };
    }
    return { result: await run(c, p), analysed: none };
  };

  /** The answer fields a report's kind adds beside its body. */
  const analysedFields = (a: Analysed): Record<string, unknown> => ({
    ...(a.pivot !== null ? { pivot: a.pivot } : {}),
    ...(a.funnel !== null ? { funnel: a.funnel } : {}),
    ...(a.cohort !== null ? { cohort: a.cohort } : {}),
  });

  /**
   * The cohort range a run route was asked for (ADR-0636), or the refusal: `cohortsBefore` names a
   * period of the report's own cohort bucket, and only a cohort report takes one.
   */
  const cohortRangeOf = (
    raw: unknown,
    cohort: DeclaredCohort | null,
  ): CohortRange | HandlerOutput => {
    const value: unknown = Array.isArray(raw) ? (raw as readonly unknown[])[0] : raw;
    if (value === undefined || value === null || value === "") return { before: null };
    if (typeof value !== "string" || (Array.isArray(raw) && raw.length > 1))
      return refuse(400, "report_request_invalid", "cohortsBefore names one period");
    if (cohort === null)
      return refuse(400, "report_request_invalid", "only a cohort report takes cohortsBefore");
    if (bucketKeyStart(value, cohort.bucket) === null)
      return refuse(
        400,
        "report_request_invalid",
        `cohortsBefore is a ${cohort.bucket} period of this report's cohorts (${COHORT_KEY_SHAPE[cohort.bucket]})`,
      );
    return { before: value };
  };

  // ---- handlers ----------------------------------------------------------------------------------

  const preview: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const parsed = PreviewBody.safeParse(input.parsedBody ?? {});
    if (!parsed.success) return refuse(400, "report_request_invalid", issues(parsed.error));
    const d = parsed.data.definition;
    const p = plan(c, d);
    if ("kind" in p) return p;
    const { result, analysed } = await runAnalysed(c, p, d, analysisOfDefinition(d, manifest), {
      before: null,
    });
    return json(200, { ...result.body, ...analysedFields(analysed) });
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
    const range = cohortRangeOf(input.request.query["cohortsBefore"], r.cohort);
    if ("kind" in range) return range;
    const p = plan(c, r.definition);
    if ("kind" in p) return p;
    const { result, analysed } = await runAnalysed(
      c,
      p,
      r.definition,
      { pivot: r.pivot, funnel: r.funnel, cohort: r.cohort },
      range,
    );
    const { body } = result;
    const kpi = r.kpi === null ? null : await kpiOf(c, p, r.kpi, body.totals);
    return json(200, {
      ...body,
      report: declaredView(r),
      ...(kpi !== null ? { kpi } : {}),
      ...analysedFields(analysed),
    });
  });

  const exportDeclared: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const r = runnableDeclared(c, input.params["reportId"] ?? "");
    const range = cohortRangeOf(input.request.query["cohortsBefore"], r.cohort);
    if ("kind" in range) return range;
    const p = plan(c, r.definition);
    if ("kind" in p) return p;
    // The grid the run route lays out (ADR-0646), not the long form of the run underneath it.
    const { result, analysed } = await runAnalysed(
      c,
      p,
      r.definition,
      { pivot: r.pivot, funnel: r.funnel, cohort: r.cohort },
      range,
    );
    const raw = input.request.query["locale"];
    const requested = Array.isArray(raw) ? raw[0] : raw;
    return csvResponse(
      csvOf(p, result, typeof requested === "string" ? requested : null, analysed),
      r.id,
    );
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
    const layout = analysisOfDefinition(saved.definition, manifest);
    const range = cohortRangeOf(input.request.query["cohortsBefore"], layout.cohort);
    if ("kind" in range) return range;
    const p = plan(c, saved.definition);
    if ("kind" in p) return p;
    const { result, analysed } = await runAnalysed(c, p, saved.definition, layout, range);
    return json(200, { ...result.body, report: view(c, saved), ...analysedFields(analysed) });
  });

  /**
   * The CSV of one run, headed in `requestedLocale` (the manifest's default when it names none it
   * carries). A pivot, funnel or cohort that was computed is written as its grid (ADR-0646), the
   * report a person built; a table, or an analysis the run could not compute, as the long form.
   */
  const csvOf = (
    p: Pick<ReportPlan, "entity" | "mode" | "columns" | "groups" | "aggregates">,
    result: {
      readonly finished: Pick<FinishedReport, "detailRows" | "groupedRows">;
      readonly computed: { readonly totals: Readonly<Record<string, AggregateValue>> };
    },
    requestedLocale: string | null,
    analysed?: { readonly pivot?: unknown; readonly funnel?: unknown; readonly cohort?: unknown },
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
    if (analysed !== undefined) {
      const grid = analysisGridCsv(p, analysed, {
        group: headings.group,
        aggregate: headings.aggregate,
        currency: headings.currency,
        total: headings.total,
        functionalCurrency: headings.functionalCurrency,
        subtotal: words["subtotal"]!,
        step: words["step"]!,
        count: words["count"]!,
        fromPrevious: words["fromPrevious"]!,
        fromFirst: words["fromFirst"]!,
        cohort: words["cohort"]!,
        size: words["size"]!,
        period: (n) => words["period"]!.replace("{n}", String(n)),
        periodPercent: (n) => words["periodPercent"]!.replace("{n}", String(n)),
        beforeCohort: words["beforeCohort"]!,
        beyondWindow: words["beyondWindow"]!,
        withoutEvent: words["withoutEvent"]!,
      });
      if (grid !== null) return grid;
    }
    return reportCsv(p, result.finished, result.computed.totals, headings);
  };

  const exportSaved: Handler = guarded(async (input) => {
    const c = callerOf(input.principal, input.request.id);
    if ("kind" in c) return c;
    const saved = await visible(c, input.params["reportId"] ?? "");
    const layout = analysisOfDefinition(saved.definition, manifest);
    const range = cohortRangeOf(input.request.query["cohortsBefore"], layout.cohort);
    if ("kind" in range) return range;
    const p = plan(c, saved.definition);
    if ("kind" in p) return p;
    // The grid the run route lays out (ADR-0646), not the long form of the run underneath it.
    const { result, analysed } = await runAnalysed(c, p, saved.definition, layout, range);
    const raw = input.request.query["locale"];
    const requested = Array.isArray(raw) ? raw[0] : raw;
    return csvResponse(
      csvOf(p, result, typeof requested === "string" ? requested : null, analysed),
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
    result: RunResult,
    body: Readonly<Record<string, unknown>>,
    locale: string | null,
    analysed: Analysed,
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
      // The grid (ADR-0646): a pivot's every cell, margin and subtotal without the measures left out;
      // a funnel's steps and a cohort's periods are counts and carry no field's value.
      ...analysedFields({ ...analysed, pivot: withoutMeasures(analysed.pivot, aggs) }),
    };
    return {
      kind: "ok",
      json,
      csv: `${csvOf(machinePlan, result, locale, analysed)}\r\n`,
      sensitiveWithheld: left,
    };
  };

  /** A pivot answer with the given measures taken out of every cell, margin, subtotal and grand total. */
  const withoutMeasures = (
    pivot: Record<string, unknown> | null,
    drop: ReadonlySet<string>,
  ): Record<string, unknown> | null => {
    if (pivot === null || drop.size === 0) return pivot;
    // A measure key always names its field (`sum:total`), so it cannot collide with a key of the
    // answer's own structure; `count` is never dropped, since it reads no field.
    const stripRecord = (o: object): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(o)) if (!drop.has(k)) out[k] = strip(x);
      return out;
    };
    const strip = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(strip) : typeof v === "object" && v !== null ? stripRecord(v) : v;
    const { measureKeys, ...rest } = pivot;
    return {
      ...stripRecord(rest),
      measureKeys: Array.isArray(measureKeys)
        ? measureKeys.filter((m) => typeof m === "string" && !drop.has(m))
        : measureKeys,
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
        // A pivot, funnel or cohort is delivered as its grid (ADR-0646), as its export is written.
        const { result, analysed } = await runAnalysed(
          c,
          p,
          saved.definition,
          analysisOfDefinition(saved.definition, manifest),
          { before: null },
        );
        return {
          kind: "ran",
          csv: `${csvOf(p, result, locale, analysed)}\r\n`,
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
        : `${csvOf(b.plan, { finished: b.finished, computed: { totals: b.totals } }, locale, b.analysed)}\r\n`;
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
        const { result, analysed } = await runAnalysed(
          c,
          p,
          r.definition,
          { pivot: r.pivot, funnel: r.funnel, cohort: r.cohort },
          { before: null },
        );
        const kpi = r.kpi === null ? null : await kpiOf(c, p, r.kpi, result.body.totals);
        // Exactly what `GET …/declared/{id}/run` answers this person — its pivot, funnel or cohort
        // among it (ADR-0646) — so a stored delivery opens as the report as it ran at the slot rather
        // than as it is when opened, and its CSV is written from that grid.
        const body = {
          ...result.body,
          report: declaredView(r),
          ...(kpi !== null ? { kpi } : {}),
          ...analysedFields(analysed),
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
          csv: (locale) => `${csvOf(p, result, locale, analysed)}\r\n`,
          machine: (locale) => machineOf(p, result, body, locale, analysed),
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
