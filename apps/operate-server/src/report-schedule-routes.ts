import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute, OpenApiRouteRefusal } from "@crossengin/operate-runtime";
import type { z } from "zod";

import type { ReportBuilderRunner } from "./report-builder-routes.js";
import type { SavedReport, SavedReportStorePort } from "./report-builder-store.js";
import {
  ReportScheduleBodySchema,
  nextRunAfter,
  type ReportScheduleRule,
} from "./report-schedule-model.js";
import {
  ineligibleRecipients,
  runSavedReport,
  runView,
  type ReportPeoplePort,
  type ReportScheduleRunnerDeps,
} from "./report-schedule-runner.js";
import {
  decodeDeclaredDeliveryCursor,
  encodeDeclaredDeliveryCursor,
  type DeclaredDelivery,
  type DeclaredDeliverySummary,
  type DeclaredReportStorePort,
} from "./report-declared-store.js";
import type {
  ReportDeliverySummary,
  ReportSchedule,
  ReportScheduleStorePort,
} from "./report-schedule-store.js";

/**
 * The routes that schedule a saved report, run it now, and open what a run left for the caller
 * (ADR-0582), under `/v1/report-builder`.
 *
 * Only the report's **owner** sets, changes or removes its schedule, runs it now and reads its run
 * history; a recipient is chosen from the people who can already see the report under its sharing,
 * checked again at every run. A recipient opens **their own** deliveries only, and only while they may
 * still read the report and every column the delivery shows: a delivery is a snapshot taken under the
 * access they had when it ran, so an access that has narrowed since refuses it rather than showing it.
 */

export const REPORT_SCHEDULE_OPERATIONS = {
  readSchedule: "reportBuilder.readSchedule",
  saveSchedule: "reportBuilder.saveSchedule",
  deleteSchedule: "reportBuilder.deleteSchedule",
  runScheduleNow: "reportBuilder.runScheduleNow",
  scheduleCandidates: "reportBuilder.scheduleCandidates",
  runHistory: "reportBuilder.runHistory",
  openDelivery: "reportBuilder.openDelivery",
  exportDelivery: "reportBuilder.exportDelivery",
  listDeclaredDeliveries: "reportBuilder.listDeclaredDeliveries",
  openDeclaredDelivery: "reportBuilder.openDeclaredDelivery",
  exportDeclaredDelivery: "reportBuilder.exportDeclaredDelivery",
} as const;

export const REPORT_SCHEDULE_REFUSAL_CODES = [
  "report_schedule_not_found",
  "report_schedule_version_conflict",
  "report_schedule_recipient_ineligible",
  "report_run_already_running",
  "report_delivery_not_found",
  "report_delivery_access_narrowed",
  "report_audit_unavailable",
] as const;

/** Most people listed as possible recipients; a company larger than this names recipients by id. */
export const REPORT_SCHEDULE_CANDIDATE_LIMIT = 500;
const HISTORY_LIMIT = 50;
/** The most deliveries one page of a declared report's history carries (ADR-0647). */
export const DECLARED_DELIVERY_PAGE_MAX = 100;

function firstQueryValue(value: string | readonly string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  const first = typeof value === "string" ? value : value[0];
  return first === undefined || first.length === 0 ? undefined : first;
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

// One sentence per code across every route, matching the report builder's own where a code is shared.
const UNAVAILABLE: OpenApiRouteRefusal = {
  status: "503",
  code: "report_builder_unavailable",
  sentence: "This gateway is not ready to answer.",
};
const REQUEST_INVALID: OpenApiRouteRefusal = {
  status: "400",
  code: "report_request_invalid",
  sentence: "The request is not what this route takes.",
};
const NOT_FOUND: OpenApiRouteRefusal = {
  status: "404",
  code: "report_not_found",
  // The builder's sentence, word for word: ADR-0598 widened it for declared reports, and one code
  // with two bodies makes the API description refuse to build (ADR-0624 found it on the compose).
  sentence: "No report with this id is shared with the caller.",
};
const NOT_OWNER: OpenApiRouteRefusal = {
  status: "403",
  code: "report_not_owner",
  sentence: "Only the report's owner changes or deletes it.",
};
const PERSON: OpenApiRouteRefusal = {
  status: "403",
  code: "report_person_required",
  sentence: "Only a signed-in person may keep a saved report.",
};
const SCHEDULE_NOT_FOUND: OpenApiRouteRefusal = {
  status: "404",
  code: "report_schedule_not_found",
  sentence: "The report has no schedule.",
};
const AUDIT: OpenApiRouteRefusal = {
  status: "503",
  code: "report_audit_unavailable",
  sentence: "The change could not be recorded in the audit trail, so it was not made.",
};
const DELIVERY_NOT_FOUND: OpenApiRouteRefusal = {
  status: "404",
  code: "report_delivery_not_found",
  sentence: "No delivery with this id was left for the caller.",
};
const NARROWED: OpenApiRouteRefusal = {
  status: "403",
  code: "report_delivery_access_narrowed",
  sentence:
    "The caller's access has narrowed since the delivery ran, so it shows something they may no longer read.",
};

export const REPORT_SCHEDULE_ROUTE_REFUSALS: Readonly<
  Record<keyof typeof REPORT_SCHEDULE_OPERATIONS, readonly OpenApiRouteRefusal[]>
> = {
  readSchedule: [UNAVAILABLE, NOT_FOUND, NOT_OWNER, SCHEDULE_NOT_FOUND],
  saveSchedule: [
    UNAVAILABLE,
    REQUEST_INVALID,
    NOT_FOUND,
    NOT_OWNER,
    PERSON,
    AUDIT,
    {
      status: "400",
      code: "report_schedule_recipient_ineligible",
      sentence: "A recipient is not an active person who can see the report under its sharing.",
    },
    {
      status: "409",
      code: "report_schedule_version_conflict",
      sentence: "The schedule was changed since the caller loaded it.",
    },
  ],
  deleteSchedule: [UNAVAILABLE, NOT_FOUND, NOT_OWNER, SCHEDULE_NOT_FOUND, AUDIT],
  runScheduleNow: [
    UNAVAILABLE,
    NOT_FOUND,
    NOT_OWNER,
    PERSON,
    SCHEDULE_NOT_FOUND,
    AUDIT,
    {
      status: "409",
      code: "report_run_already_running",
      sentence: "The report is already running.",
    },
  ],
  scheduleCandidates: [UNAVAILABLE, NOT_FOUND, NOT_OWNER],
  runHistory: [UNAVAILABLE, NOT_FOUND],
  openDelivery: [UNAVAILABLE, DELIVERY_NOT_FOUND, NARROWED],
  exportDelivery: [UNAVAILABLE, DELIVERY_NOT_FOUND, NARROWED],
  listDeclaredDeliveries: [
    UNAVAILABLE,
    NOT_FOUND,
    {
      status: "400",
      code: "cursor_unreadable",
      sentence: "The cursor is not one this list issued.",
    },
    {
      status: "400",
      code: "limit_not_an_integer",
      sentence: "The page size is not a decimal integer.",
    },
  ],
  openDeclaredDelivery: [UNAVAILABLE, DELIVERY_NOT_FOUND, NARROWED],
  exportDeclaredDelivery: [UNAVAILABLE, DELIVERY_NOT_FOUND, NARROWED],
};

export interface ReportScheduleRoutesWiring {
  readonly reports: SavedReportStorePort;
  readonly schedules: ReportScheduleStorePort;
  readonly people: ReportPeoplePort;
  /** The run machinery the scheduler uses, so a run started by hand is the same run. */
  readonly run: Omit<ReportScheduleRunnerDeps, "runnerFor">;
  /** Whether a scheduler runs schedules on this deployment; a schedule is kept either way and said so. */
  readonly schedulerRunning: boolean;
  /**
   * What a declared report's scheduled slots left (ADR-0628). Present, the caller's own deliveries of a
   * declared report are listed and opened; absent, those two routes are not mounted.
   */
  readonly declared?: DeclaredReportStorePort;
  readonly now?: () => Date;
}

function declaredDeliveryView(d: DeclaredDeliverySummary): Record<string, unknown> {
  return {
    id: d.id,
    reportId: d.reportId,
    slot: d.slot,
    status: d.status,
    reason: d.reason,
    rowsTotal: d.rowsTotal,
    truncated: d.truncated,
    columnsShown: d.columnsShown,
    columnsWithheld: d.columnsWithheld,
    locale: d.locale,
    createdAt: d.createdAt,
    expiresAt: d.expiresAt,
  };
}

/** A refusal answered part-way through a handler. */
class Answered extends Error {
  constructor(readonly output: HandlerOutput) {
    super("answered");
  }
}

function scheduleView(s: ReportSchedule, schedulerRunning: boolean): Record<string, unknown> {
  return {
    id: s.id,
    reportId: s.reportId,
    rule: s.rule,
    recipients: s.recipients,
    enabled: s.enabled,
    nextRunAt: s.nextRunAt,
    lastRunAt: s.lastRunAt,
    version: s.version,
    updatedAt: s.updatedAt,
    updatedBy: s.updatedBy,
    schedulerRunning,
  };
}

function deliveryView(d: ReportDeliverySummary): Record<string, unknown> {
  return {
    id: d.id,
    runId: d.runId,
    reportId: d.reportId,
    status: d.status,
    skipReason: d.skipReason,
    rowsTotal: d.rowsTotal,
    truncated: d.truncated,
    columnsShown: d.columnsShown,
    columnsWithheld: d.columnsWithheld,
    locale: d.locale,
    createdAt: d.createdAt,
    expiresAt: d.expiresAt,
  };
}

function ruleText(rule: ReportScheduleRule): Record<string, unknown> {
  return {
    frequency: rule.frequency,
    weekday: rule.weekday ?? null,
    dayOfMonth: rule.dayOfMonth ?? null,
    localTime: rule.localTime,
    timeZone: rule.timeZone,
  };
}

function issues(err: z.ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
    .join("; ");
}

export function buildReportScheduleRoutes(
  wiring: ReportScheduleRoutesWiring,
  runner: ReportBuilderRunner,
): readonly ExtraGatewayRoute[] {
  const now = wiring.now ?? wiring.run.now ?? ((): Date => new Date());

  interface Caller {
    readonly principal: ResolvedPrincipal;
    readonly tenantId: string;
    readonly userId: string | null;
  }

  const callerOf = (principal: ResolvedPrincipal | null): Caller => {
    if (principal === null || principal.tenantId === null)
      throw new Answered(refuse(401, "tenant_required", "request principal has no tenant"));
    return { principal, tenantId: principal.tenantId, userId: principalUserId(principal) };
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

  /** The saved report this caller may open, or the 404 that does not say whether it exists. */
  const visible = async (c: Caller, id: string): Promise<SavedReport> => {
    const r = await wiring.reports.get(c.tenantId, id);
    if (r === null)
      throw new Answered(
        refuse(404, "report_not_found", "no saved report with this id is shared with you"),
      );
    const may = runner.canView(c.principal, r);
    if (may === null)
      throw new Answered(
        refuse(503, "report_builder_unavailable", "this gateway is not ready to answer"),
      );
    if (!may)
      throw new Answered(
        refuse(404, "report_not_found", "no saved report with this id is shared with you"),
      );
    return r;
  };

  const owned = async (c: Caller, id: string): Promise<SavedReport> => {
    const r = await visible(c, id);
    if (c.userId === null || r.ownerId !== c.userId)
      throw new Answered(refuse(403, "report_not_owner", "only the report's owner schedules it"));
    return r;
  };

  const audited = async (
    event: Parameters<ReportScheduleRunnerDeps["audit"]>[0],
  ): Promise<void> => {
    try {
      await wiring.run.audit(event);
    } catch {
      throw new Answered(
        refuse(
          503,
          "report_audit_unavailable",
          "the change could not be recorded in the audit trail, so it was not made",
        ),
      );
    }
  };

  const readSchedule: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const r = await owned(c, input.params["reportId"] ?? "");
    const s = await wiring.schedules.get(c.tenantId, r.id);
    if (s === null) return refuse(404, "report_schedule_not_found", "this report has no schedule");
    return json(200, scheduleView(s, wiring.schedulerRunning));
  });

  const saveSchedule: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const r = await owned(c, input.params["reportId"] ?? "");
    if (c.userId === null)
      return refuse(
        403,
        "report_person_required",
        "a schedule belongs to a person; this credential names nobody",
      );
    const parsed = ReportScheduleBodySchema.safeParse(input.parsedBody ?? {});
    if (!parsed.success) return refuse(400, "report_request_invalid", issues(parsed.error));
    const body = parsed.data;
    const ineligible = await ineligibleRecipients(
      { people: wiring.people, now },
      runner,
      c.tenantId,
      r,
      body.recipients,
    );
    if (ineligible.length > 0) {
      return json(400, {
        error: "report_schedule_recipient_ineligible",
        detail: `not an active person who can see this report under its sharing: ${ineligible.join(", ")}`,
        recipients: ineligible,
      });
    }
    const recipients = body.recipients.filter(
      (id, i, all) => id !== c.userId && all.indexOf(id) === i,
    );
    const next = body.enabled ? nextRunAfter(body.rule, now()) : null;
    await audited({
      operation: "report.schedule_changed",
      tenantId: c.tenantId,
      reportId: r.id,
      runId: null,
      personId: c.userId,
      after: {
        rule: ruleText(body.rule),
        recipients: recipients.length,
        enabled: body.enabled && next !== null,
      },
      at: now().toISOString(),
    });
    const saved = await wiring.schedules.put(
      c.tenantId,
      r.id,
      c.userId,
      {
        rule: body.rule,
        recipients,
        enabled: body.enabled && next !== null,
        nextRunAt: next === null ? null : next.toISOString(),
      },
      body.expectedVersion ?? null,
    );
    if (saved.kind === "version_conflict") {
      return json(409, {
        error: "report_schedule_version_conflict",
        detail:
          saved.currentVersion === null
            ? "the schedule was removed since you loaded it"
            : `the schedule is at version ${saved.currentVersion.toString()}; reload it and save again`,
        currentVersion: saved.currentVersion,
      });
    }
    return json(200, scheduleView(saved.schedule, wiring.schedulerRunning));
  });

  const deleteSchedule: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const r = await owned(c, input.params["reportId"] ?? "");
    const existing = await wiring.schedules.get(c.tenantId, r.id);
    if (existing === null)
      return refuse(404, "report_schedule_not_found", "this report has no schedule");
    await audited({
      operation: "report.schedule_changed",
      tenantId: c.tenantId,
      reportId: r.id,
      runId: null,
      personId: c.userId,
      after: { removed: true },
      at: now().toISOString(),
    });
    await wiring.schedules.remove(c.tenantId, r.id);
    return { kind: "empty", status: 204 };
  });

  const runScheduleNow: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const r = await owned(c, input.params["reportId"] ?? "");
    if (c.userId === null)
      return refuse(
        403,
        "report_person_required",
        "a run belongs to a person; this credential names nobody",
      );
    const s = await wiring.schedules.get(c.tenantId, r.id);
    if (s === null)
      return refuse(404, "report_schedule_not_found", "this report has no schedule to run");
    const outcome = await runSavedReport(
      { ...wiring.run, runnerFor: () => Promise.resolve({ kind: "runner", runner }) },
      {
        tenantId: c.tenantId,
        reportId: r.id,
        trigger: "manual",
        scheduledFor: now().toISOString(),
        requestedBy: c.userId,
        recipients: s.recipients,
      },
    );
    if (outcome.kind === "already_running")
      return refuse(
        409,
        "report_run_already_running",
        "this report is already running; wait for it to finish",
      );
    if (outcome.kind === "audit_unavailable") {
      return refuse(
        503,
        "report_audit_unavailable",
        "the run's start could not be recorded in the audit trail, so it did not run",
      );
    }
    if (outcome.kind === "report_gone")
      return refuse(404, "report_not_found", "no saved report with this id is shared with you");
    return json(200, outcome);
  });

  const scheduleCandidates: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const r = await owned(c, input.params["reportId"] ?? "");
    const members = await wiring.people.activeMembers(
      c.tenantId,
      REPORT_SCHEDULE_CANDIDATE_LIMIT + 1,
    );
    const truncated = members.length > REPORT_SCHEDULE_CANDIDATE_LIMIT;
    const eligible: Record<string, unknown>[] = [];
    for (const m of members.slice(0, REPORT_SCHEDULE_CANDIDATE_LIMIT)) {
      if (m.userId === r.ownerId) continue;
      const principal: ResolvedPrincipal = {
        principalId: m.userId,
        tenantId: c.tenantId,
        principalKind: "user",
        authScheme: "anonymous",
        grantedScopes: [m.primaryRole, ...m.secondaryRoles.filter((x) => x !== m.primaryRole)],
        mfaProofAgeSeconds: null,
        resolvedAt: now().toISOString(),
      };
      if (runner.canView(principal, r) === true) {
        eligible.push({ userId: m.userId, displayName: m.displayName, email: m.email });
      }
    }
    return json(200, { data: eligible, truncated });
  });

  const runHistory: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const r = await visible(c, input.params["reportId"] ?? "");
    const isOwner = c.userId !== null && r.ownerId === c.userId;
    const runs = isOwner ? await wiring.schedules.runs(c.tenantId, r.id, HISTORY_LIMIT) : [];
    const mine =
      c.userId === null
        ? []
        : await wiring.schedules.deliveriesOf(c.tenantId, r.id, c.userId, HISTORY_LIMIT);
    return json(200, { runs: runs.map(runView), deliveries: mine.map(deliveryView), isOwner });
  });

  /** The caller's delivery, still theirs to read: the report still shown to them, every column still readable. */
  const openable = async (c: Caller, deliveryId: string) => {
    const notFound = (): never => {
      throw new Answered(
        refuse(404, "report_delivery_not_found", "no delivery with this id was left for you"),
      );
    };
    if (c.userId === null) return notFound();
    const d = await wiring.schedules.delivery(c.tenantId, deliveryId);
    if (d === null || d.recipientId !== c.userId) return notFound();
    const r = await wiring.reports.get(c.tenantId, d.reportId);
    if (r === null) return notFound();
    const shown = runner.shownNow(c.principal, r);
    if (shown.kind === "unavailable")
      throw new Answered(
        refuse(503, "report_builder_unavailable", "this gateway is not ready to answer"),
      );
    if (shown.kind === "refused") {
      if (shown.code === "report_not_found") return notFound();
      throw new Answered(
        refuse(
          403,
          "report_delivery_access_narrowed",
          `the report no longer runs for you (${shown.code}); run it yourself to see what you may read now`,
        ),
      );
    }
    const lost = d.columnsShown.filter((k) => !shown.keys.has(k));
    if (lost.length > 0) {
      throw new Answered(
        refuse(
          403,
          "report_delivery_access_narrowed",
          `this delivery shows ${lost.length.toString()} column(s) you may no longer read; run the report yourself to see what you may read now`,
        ),
      );
    }
    return { d, r };
  };

  const openDelivery: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const { d, r } = await openable(c, input.params["deliveryId"] ?? "");
    return json(200, {
      delivery: deliveryView(d),
      report: { id: r.id, name: r.name, entity: r.entity },
      csv: d.status === "delivered" ? d.csvBody : null,
    });
  });

  const exportDelivery: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const { d, r } = await openable(c, input.params["deliveryId"] ?? "");
    if (d.status !== "delivered" || d.csvBody === null) {
      return refuse(
        404,
        "report_delivery_not_found",
        "this delivery kept no result; run the report yourself",
      );
    }
    const fileName = `${
      r.name
        .replace(/[^A-Za-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 50) || "report"
    }-${d.createdAt.slice(0, 10)}.csv`;
    return {
      kind: "bytes",
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${fileName}"`,
        "cache-control": "no-store",
      },
      bodyBytes: new TextEncoder().encode(`\uFEFF${d.csvBody}`),
    };
  });

  // ---- a declared report's deliveries (ADR-0628) --------------------------------------------------

  const declaredStore = wiring.declared;

  /**
   * The caller's own deliveries of a declared report, newest first, one page at a time (ADR-0647):
   * `?limit=` (1..100, 50 by default) and `?cursor=` from the previous page's `nextCursor`, which is
   * null on the last page. A report not shown to them is 404.
   */
  const listDeclaredDeliveries: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    if (declaredStore === undefined)
      return refuse(503, "report_builder_unavailable", "this gateway is not ready to answer");
    const cursorRaw = firstQueryValue(input.request.query["cursor"]);
    const after = cursorRaw === undefined ? null : decodeDeclaredDeliveryCursor(cursorRaw);
    if (cursorRaw !== undefined && after === null)
      return refuse(400, "cursor_unreadable", "not a cursor this list issued");
    const limitRaw = firstQueryValue(input.request.query["limit"]);
    if (limitRaw !== undefined && !/^\d{1,6}$/.test(limitRaw))
      return refuse(
        400,
        "limit_not_an_integer",
        `'?limit=${limitRaw.slice(0, 20)}' is not a decimal integer`,
      );
    const limit = Math.min(
      DECLARED_DELIVERY_PAGE_MAX,
      Math.max(1, limitRaw === undefined ? HISTORY_LIMIT : Number.parseInt(limitRaw, 10)),
    );
    const reportId = input.params["reportId"] ?? "";
    const shown = runner.declaredShownNow(c.principal, reportId);
    if (shown.kind === "unavailable")
      return refuse(503, "report_builder_unavailable", "this gateway is not ready to answer");
    if (shown.kind === "refused" && shown.code === "report_not_found")
      return refuse(404, "report_not_found", "no report with this id is shared with you");
    // One more than the page, so the last page is known to be last without a second request.
    const read =
      c.userId === null
        ? []
        : await declaredStore.deliveriesOf(c.tenantId, reportId, c.userId, limit + 1, after);
    const page = read.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      read.length > limit && last !== undefined
        ? encodeDeclaredDeliveryCursor({ createdAt: last.createdAt, id: last.id })
        : null;
    return json(200, { deliveries: page.map(declaredDeliveryView), nextCursor });
  });

  /**
   * The caller's own delivery of a declared report, opened only by its recipient and only while the
   * report still runs for them and every column it shows is one they may read now. A narrower access
   * refuses it rather than showing it, as a saved report's does. Shared by opening it and by its CSV
   * (ADR-0637), so the download can never be laxer than the page.
   */
  const declaredOpenable = async (c: Caller, deliveryId: string): Promise<DeclaredDelivery> => {
    const notFound = (): never => {
      throw new Answered(
        refuse(404, "report_delivery_not_found", "no delivery with this id was left for you"),
      );
    };
    if (declaredStore === undefined)
      throw new Answered(
        refuse(503, "report_builder_unavailable", "this gateway is not ready to answer"),
      );
    if (c.userId === null) return notFound();
    const d = await declaredStore.delivery(c.tenantId, deliveryId);
    if (d === null || d.channel !== "person" || d.recipientId !== c.userId) return notFound();
    const shown = runner.declaredShownNow(c.principal, d.reportId);
    if (shown.kind === "unavailable")
      throw new Answered(
        refuse(503, "report_builder_unavailable", "this gateway is not ready to answer"),
      );
    if (shown.kind === "refused") {
      if (shown.code === "report_not_found") return notFound();
      throw new Answered(
        refuse(
          403,
          "report_delivery_access_narrowed",
          `the report no longer runs for you (${shown.code}); run it yourself to see what you may read now`,
        ),
      );
    }
    const lost = d.columnsShown.filter((k) => !shown.keys.has(k));
    if (lost.length > 0) {
      throw new Answered(
        refuse(
          403,
          "report_delivery_access_narrowed",
          `this delivery shows ${lost.length.toString()} column(s) you may no longer read; run the report yourself to see what you may read now`,
        ),
      );
    }
    return d;
  };

  /** The stored answer of a delivered declared delivery, or null when the slot kept none. */
  const storedResult = (d: DeclaredDelivery): unknown => {
    if (d.status !== "delivered" || d.resultJson === null) return null;
    try {
      return JSON.parse(d.resultJson) as unknown;
    } catch {
      return null;
    }
  };

  /** The run's answer as it was at the slot. */
  const openDeclaredDelivery: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const d = await declaredOpenable(c, input.params["deliveryId"] ?? "");
    return json(200, { delivery: declaredDeliveryView(d), result: storedResult(d) });
  });

  /**
   * The CSV of what the slot sent (ADR-0637): the stored body written by the export route's own writer,
   * headed in `?locale` — never the report run again as the reader is now.
   */
  const exportDeclaredDelivery: Handler = guarded(async (input) => {
    const c = callerOf(input.principal);
    const d = await declaredOpenable(c, input.params["deliveryId"] ?? "");
    const raw = input.request.query["locale"];
    const requested = Array.isArray(raw) ? raw[0] : raw;
    const result = storedResult(d);
    const csv =
      result === null
        ? null
        : runner.declaredDeliveryCsv(result, typeof requested === "string" ? requested : null);
    if (csv === null) {
      return refuse(
        404,
        "report_delivery_not_found",
        "this delivery kept no result; run the report yourself",
      );
    }
    const fileName = `${
      d.reportId
        .replace(/[^A-Za-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 50) || "report"
    }-${d.slot.slice(0, 10)}.csv`;
    return {
      kind: "bytes",
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${fileName}"`,
        "cache-control": "no-store",
      },
      bodyBytes: new TextEncoder().encode(`\uFEFF${csv}`),
    };
  });

  const O = REPORT_SCHEDULE_OPERATIONS;
  const R = REPORT_SCHEDULE_ROUTE_REFUSALS;
  const base = ["v1", "report-builder"] as const;
  const report = [...base, "reports", { param: "reportId" }] as const;
  const declaredRoutes: readonly ExtraGatewayRoute[] =
    declaredStore === undefined
      ? []
      : [
          {
            route: route(O.listDeclaredDeliveries, "GET", [
              ...base,
              "declared",
              { param: "reportId" },
              "deliveries",
            ]),
            handler: listDeclaredDeliveries,
            refusals: R.listDeclaredDeliveries,
          },
          {
            route: route(O.openDeclaredDelivery, "GET", [
              ...base,
              "declared-deliveries",
              { param: "deliveryId" },
            ]),
            handler: openDeclaredDelivery,
            refusals: R.openDeclaredDelivery,
          },
          {
            route: route(O.exportDeclaredDelivery, "GET", [
              ...base,
              "declared-deliveries",
              { param: "deliveryId" },
              "csv",
            ]),
            handler: exportDeclaredDelivery,
            refusals: R.exportDeclaredDelivery,
          },
        ];
  return [
    ...declaredRoutes,
    {
      route: route(O.readSchedule, "GET", [...report, "schedule"]),
      handler: readSchedule,
      refusals: R.readSchedule,
    },
    {
      route: route(O.saveSchedule, "PUT", [...report, "schedule"]),
      handler: saveSchedule,
      refusals: R.saveSchedule,
    },
    {
      route: route(O.deleteSchedule, "DELETE", [...report, "schedule"]),
      handler: deleteSchedule,
      refusals: R.deleteSchedule,
    },
    {
      route: route(O.runScheduleNow, "POST", [...report, "schedule", "run"]),
      handler: runScheduleNow,
      refusals: R.runScheduleNow,
    },
    {
      route: route(O.scheduleCandidates, "GET", [...report, "schedule", "candidates"]),
      handler: scheduleCandidates,
      refusals: R.scheduleCandidates,
    },
    {
      route: route(O.runHistory, "GET", [...report, "runs"]),
      handler: runHistory,
      refusals: R.runHistory,
    },
    {
      route: route(O.openDelivery, "GET", [...base, "deliveries", { param: "deliveryId" }]),
      handler: openDelivery,
      refusals: R.openDelivery,
    },
    {
      route: route(O.exportDelivery, "GET", [
        ...base,
        "deliveries",
        { param: "deliveryId" },
        "csv",
      ]),
      handler: exportDelivery,
      refusals: R.exportDelivery,
    },
  ];
}
