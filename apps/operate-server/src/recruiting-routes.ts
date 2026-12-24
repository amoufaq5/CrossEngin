import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { z } from "zod";

import { careersWithdrawalPath } from "./careers-consent.js";
import { refusalOf, writtenRecordId, type OperationDispatcher } from "./operation-dispatch.js";

/**
 * The recruiting acts that are more than one write (ADR-0564), each dispatched **as the caller**
 * through the gateway's own handlers in one transaction (ADR-0511): what a recruiter may do here is
 * exactly what their roles let them do by hand, and either every write lands or none does.
 *
 * - **override** records a person's decision against the screening — the decision and why — and
 *   moves the application where that decision sends it (a fit one to the shortlist, a misfit to the
 *   talent pool). The screening's own verdict stays on the record beside it.
 * - **hire** moves an offer to hired, creates the employee from the candidate and the opening, and
 *   links the two. The employee is the caller's own `employee.create`, so a recruiter without HR's
 *   grant is refused it and nothing is hired.
 * - **careers** answers the workspace's careers link, so the console can offer "copy apply link".
 * - **withdrawal link** answers the signed link an applicant follows to take back their consent and
 *   have their details anonymised (ADR-0570), so a recruiter can send it to somebody who asked by
 *   other means. Answered to exactly who may read the candidate.
 */

export const RECRUITING_OPERATIONS = {
  override: "recruiting.applications.override",
  hire: "recruiting.applications.hire",
  careers: "recruiting.careers",
  withdrawalLink: "recruiting.candidates.withdrawal_link",
} as const;

/** Why no withdrawal link can be given for a candidate; each has a sentence in the console. */
export const WITHDRAWAL_LINK_UNAVAILABLE = [
  "careers_not_served",
  "links_not_signed",
  "workspace_has_no_slug",
  "candidate_anonymised",
] as const;
export type WithdrawalLinkUnavailable = (typeof WITHDRAWAL_LINK_UNAVAILABLE)[number];

export interface RecruitingCareersWiring {
  /** The workspace's slug, or null when it cannot be read. */
  readonly resolveSlug: (tenantId: string) => Promise<string | null>;
  /** Whether this deployment serves the public careers page at all (`--careers`). */
  readonly served: boolean;
  /**
   * Signs a consent-withdrawal token for one tenant's candidate (ADR-0570), or null when this
   * deployment holds no credential pepper to sign with — then no link can be given and none verified.
   */
  readonly withdrawalToken: ((tenantId: string, candidateId: string) => string) | null;
}

export interface RecruitingRoutesWiring {
  readonly now?: () => Date;
  readonly careers?: RecruitingCareersWiring;
}

type Rec = Readonly<Record<string, unknown>>;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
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

function str(r: Rec | null, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** A refusal from a dispatch made as the caller, carried out of the transaction so it rolls back. */
class Refused extends Error {
  constructor(readonly output: HandlerOutput) {
    super("refused");
  }
}

const OverrideBody = z
  .object({
    decision: z.enum(["fit", "not_fit"]),
    reason: z.string().trim().min(5).max(2000),
  })
  .strict();

const HireBody = z
  .object({
    employeeNumber: z.string().trim().min(1).max(32),
    workEmail: z.string().trim().max(254).email(),
    hireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    positionId: z.string().min(1).max(64).optional(),
    departmentId: z.string().min(1).max(64).optional(),
  })
  .strict();

/** Where an override decision sends an application, from each stage it can be in. */
const OVERRIDE_TRANSITION: Readonly<
  Record<"fit" | "not_fit", Readonly<Record<string, string | null>>>
> = {
  fit: {
    new: "shortlist",
    screening: "shortlist",
    talent_pool: "shortlist",
    rejected: "shortlist",
    shortlisted: null,
    interview: null,
    offer: null,
  },
  not_fit: {
    new: "move_to_pool",
    screening: "move_to_pool",
    shortlisted: "move_to_pool",
    interview: "move_to_pool",
    offer: "move_to_pool",
    rejected: "move_to_pool",
    talent_pool: null,
  },
};

export function buildRecruitingRoutes(
  wiring: RecruitingRoutesWiring,
  dispatcherOf: () => OperationDispatcher | null,
): readonly ExtraGatewayRoute[] {
  const now = wiring.now ?? (() => new Date());

  const callerOf = (
    principal: ResolvedPrincipal | null,
  ):
    | { principal: ResolvedPrincipal; tenantId: string; dispatcher: OperationDispatcher }
    | HandlerOutput => {
    if (principal === null || principal.tenantId === null) {
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    }
    const dispatcher = dispatcherOf();
    if (dispatcher === null)
      return json(503, {
        error: "recruiting_unavailable",
        detail: "this gateway is not ready to answer",
      });
    return { principal, tenantId: principal.tenantId, dispatcher };
  };

  const dispatchAs = async (
    c: { principal: ResolvedPrincipal; dispatcher: OperationDispatcher },
    requestId: string,
    operationId: string,
    params: Record<string, string>,
    body: Rec | null,
  ): Promise<Extract<HandlerOutput, { readonly kind: "json" }>> => {
    const r = await c.dispatcher.dispatch({
      operationId,
      principal: c.principal,
      params,
      body,
      requestId,
      at: now(),
    });
    if (r.kind === "not_served") {
      throw new Refused(
        json(503, {
          error: "recruiting_unavailable",
          detail: `this deployment does not serve ${operationId}`,
        }),
      );
    }
    if (r.output.kind !== "json" || r.output.status >= 400) throw new Refused(r.output);
    return r.output;
  };

  const inOneTransaction = async (
    c: { tenantId: string; dispatcher: OperationDispatcher },
    fn: () => Promise<HandlerOutput>,
  ): Promise<HandlerOutput> => {
    const atomically = c.dispatcher.atomically;
    if (atomically === null) {
      return json(503, {
        error: "recruiting_unavailable",
        detail: "this deployment's store cannot record this in one transaction",
      });
    }
    try {
      return await atomically(c.tenantId, fn);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      const refusal = refusalOf(err.output);
      const code = refusal?.code ?? "recruiting_refused";
      return json(err.output.kind === "json" ? err.output.status : 500, {
        error: code,
        detail: `${refusal?.detail ?? "a write was refused"} — nothing was recorded`,
      });
    }
  };

  const override: Handler = async (input) => {
    const c = callerOf(input.principal);
    if ("kind" in c) return c;
    const id = input.params["id"];
    const parsed = OverrideBody.safeParse(input.parsedBody ?? {});
    if (id === undefined || !parsed.success) {
      return json(400, {
        error: "invalid_request",
        detail: "send {decision: fit|not_fit, reason} with a reason of 5 to 2000 characters",
      });
    }
    const { decision, reason } = parsed.data;
    return inOneTransaction(c, async () => {
      const read = await dispatchAs(c, input.request.id, "jobApplication.read", { id }, null);
      const stage = str(read.body as Rec, "stage");
      const transition = stage === null ? undefined : OVERRIDE_TRANSITION[decision][stage];
      if (transition === undefined) {
        throw new Refused(
          json(409, {
            error: "recruiting_override_not_possible",
            detail: `an application that is ${stage ?? "in no stage"} cannot be overridden`,
          }),
        );
      }
      await dispatchAs(
        c,
        input.request.id,
        "jobApplication.update",
        { id },
        { override_decision: decision, override_reason: reason },
      );
      const out =
        transition === null
          ? null
          : await dispatchAs(c, input.request.id, `jobApplication.${transition}`, { id }, {});
      const after =
        out === null
          ? await dispatchAs(c, input.request.id, "jobApplication.read", { id }, null)
          : out;
      return json(200, { application: after.body, moved: transition !== null });
    });
  };

  const hire: Handler = async (input) => {
    const c = callerOf(input.principal);
    if ("kind" in c) return c;
    const id = input.params["id"];
    const parsed = HireBody.safeParse(input.parsedBody ?? {});
    if (id === undefined || !parsed.success) {
      const fields = parsed.success
        ? []
        : [...new Set(parsed.error.issues.map((i) => i.path.join(".")))];
      return json(400, {
        error: "invalid_request",
        detail:
          "send {employeeNumber, workEmail, hireDate} and optionally positionId and departmentId",
        fields,
      });
    }
    const body = parsed.data;
    return inOneTransaction(c, async () => {
      const application = (
        await dispatchAs(c, input.request.id, "jobApplication.read", { id }, null)
      ).body as Rec;
      if (str(application, "stage") !== "offer") {
        throw new Refused(
          json(409, {
            error: "recruiting_hire_needs_offer",
            detail: "only an application at the offer stage can be hired",
          }),
        );
      }
      const candidateId = str(application, "candidate_id");
      const openingId = str(application, "opening_id");
      if (candidateId === null || openingId === null) {
        throw new Refused(
          json(409, {
            error: "recruiting_hire_needs_offer",
            detail: "the application names no candidate or opening",
          }),
        );
      }
      const candidate = (
        await dispatchAs(c, input.request.id, "candidate.read", { id: candidateId }, null)
      ).body as Rec;
      const opening = (
        await dispatchAs(c, input.request.id, "jobOpening.read", { id: openingId }, null)
      ).body as Rec;
      await dispatchAs(c, input.request.id, "jobApplication.hire", { id }, {});
      const positionId = body.positionId ?? str(opening, "position_id");
      const departmentId = body.departmentId ?? str(opening, "department_id");
      const employmentType = str(opening, "employment_type");
      const employee = await dispatchAs(
        c,
        input.request.id,
        "employee.create",
        {},
        {
          employee_number: body.employeeNumber,
          given_name: str(candidate, "given_name"),
          family_name: str(candidate, "family_name"),
          work_email: body.workEmail,
          ...(str(candidate, "email") !== null ? { personal_email: str(candidate, "email") } : {}),
          ...(str(candidate, "phone") !== null ? { phone: str(candidate, "phone") } : {}),
          hire_date: body.hireDate,
          ...(positionId !== null ? { position_id: positionId } : {}),
          ...(departmentId !== null ? { department_id: departmentId } : {}),
          ...(employmentType !== null ? { employment_type: employmentType } : {}),
        },
      );
      const employeeId = writtenRecordId(employee);
      if (employeeId === null) {
        throw new Refused(
          json(500, {
            error: "recruiting_refused",
            detail: "the employee was written and answered with no id",
          }),
        );
      }
      await dispatchAs(
        c,
        input.request.id,
        "jobApplication.update",
        { id },
        { employee_id: employeeId },
      );
      return json(201, { applicationId: id, employeeId, candidateId, openingId });
    });
  };

  const careers: Handler = async (input) => {
    const c = callerOf(input.principal);
    if ("kind" in c) return c;
    // A read the caller may make anyway, so the link is answered to exactly who can manage openings.
    await dispatchAs(c, input.request.id, "jobOpening.list", {}, null);
    const slug = wiring.careers === undefined ? null : await wiring.careers.resolveSlug(c.tenantId);
    return json(200, {
      served: wiring.careers?.served === true,
      slug,
      path: slug === null ? null : `/careers/${slug}`,
    });
  };

  const withdrawalLink: Handler = async (input) => {
    const c = callerOf(input.principal);
    if ("kind" in c) return c;
    const id = input.params["id"];
    if (id === undefined)
      return json(400, { error: "invalid_request", detail: "the candidate id is missing" });
    // The caller's own read: a link is given to exactly who may read the candidate, and a candidate
    // they may not see answers what `candidate.read` answers them.
    const candidate = (await dispatchAs(c, input.request.id, "candidate.read", { id }, null))
      .body as Rec;
    const unavailable = (reason: WithdrawalLinkUnavailable): HandlerOutput =>
      json(200, { path: null, unavailable: reason });
    if (wiring.careers === undefined || !wiring.careers.served)
      return unavailable("careers_not_served");
    if (wiring.careers.withdrawalToken === null) return unavailable("links_not_signed");
    if (str(candidate, "pool_status") === "anonymised") return unavailable("candidate_anonymised");
    const slug = await wiring.careers.resolveSlug(c.tenantId);
    if (slug === null) return unavailable("workspace_has_no_slug");
    const token = wiring.careers.withdrawalToken(c.tenantId, id);
    return json(200, {
      path: careersWithdrawalPath(slug, id, token),
      unavailable: null,
    });
  };

  const guarded =
    (fn: Handler): Handler =>
    async (input) => {
      try {
        return await fn(input);
      } catch (err) {
        if (err instanceof Refused) return err.output;
        throw err;
      }
    };

  const O = RECRUITING_OPERATIONS;
  return [
    {
      route: route(O.override, "POST", [
        "v1",
        "recruiting",
        "applications",
        { param: "id" },
        "override",
      ]),
      handler: guarded(override),
    },
    {
      route: route(O.hire, "POST", ["v1", "recruiting", "applications", { param: "id" }, "hire"]),
      handler: guarded(hire),
    },
    { route: route(O.careers, "GET", ["v1", "recruiting", "careers"]), handler: guarded(careers) },
    {
      route: route(O.withdrawalLink, "GET", [
        "v1",
        "recruiting",
        "candidates",
        { param: "id" },
        "withdrawal-link",
      ]),
      handler: guarded(withdrawalLink),
    },
  ];
}
