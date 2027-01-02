import {
  BILL_EXTRACTION_REFUSALS,
  JOB_INVOKE_REFUSALS,
  RECORD_IMPORT_REFUSALS,
  SHARED_AI_ROUTE_REFUSALS,
  SHARED_ROUTE_REFUSALS,
  UNUSUAL_ENTRIES_NARRATIVE_REFUSALS,
  UNUSUAL_ENTRIES_REFUSALS,
  adminSettingsUpdateRefusals,
  OPENAPI_ROUTE_REFUSAL_STATUSES,
  type OpenApiRouteRefusal,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";
import {
  DESIGN_JOB_CREATE_ROUTE_REFUSALS,
  DESIGN_JOB_GET_ROUTE_REFUSALS,
  DESIGN_ROUTE_REFUSALS,
  MANIFEST_ACTIVATE_ROUTE_REFUSALS,
  MANIFEST_ARCHIVE_ROUTE_REFUSALS,
  MANIFEST_GET_ROUTE_REFUSALS,
  MANIFEST_LIST_ROUTE_REFUSALS,
  REVISE_ROUTE_REFUSALS,
} from "./ai-design-routes.js";
import { BANK_FEED_OPERATIONS, bankFeedRouteRefusals } from "./bank-feed-routes.js";
import { OPERATOR_CREDENTIAL_TAKEOVER_REFUSALS } from "./credential-routes.js";
import {
  REVIEWER_NARRATIVE_REFUSALS,
  TENANT_NARRATIVE_REFUSALS,
} from "./design-change-narrative.js";
import { INDUSTRY_PACK_ROUTE_REFUSALS } from "./industry-pack-routes.js";
import { BILLING_SUMMARY_REFUSALS } from "./module-billing.js";
import { RECORD_QUERY_ROUTE_REFUSALS } from "./record-query-routes.js";
import { REPORT_BUILDER_ROUTE_REFUSALS } from "./report-builder-routes.js";
import { REPORT_SCHEDULE_ROUTE_REFUSALS } from "./report-schedule-routes.js";
import { REFUSAL_EXPLANATION_REFUSALS } from "./refusal-explanation-route.js";
import {
  SCIM_GROUP_READ_ROUTE_REFUSALS,
  SCIM_GROUP_ROLE_ROUTE_REFUSALS,
} from "./scim-admin-routes.js";

// The API description has one component per refusal code, so two routes declaring one code with two
// bodies make `buildOpenApiDocument` refuse the whole document (`declared_refusal_conflict`) — and
// only on a deployment that mounts both, which no unit test of either route can see. Three AI
// routes did exactly that with `ai_unavailable` when they were merged (ADR-0492's batch). This reads
// every route-level declaration together and asserts each code has one body.
const DECLARATIONS: Readonly<Record<string, readonly OpenApiRouteRefusal[]>> = {
  design: DESIGN_ROUTE_REFUSALS,
  designJobCreate: DESIGN_JOB_CREATE_ROUTE_REFUSALS,
  designJobGet: DESIGN_JOB_GET_ROUTE_REFUSALS,
  manifestList: MANIFEST_LIST_ROUTE_REFUSALS,
  manifestGet: MANIFEST_GET_ROUTE_REFUSALS,
  manifestActivate: MANIFEST_ACTIVATE_ROUTE_REFUSALS,
  manifestArchive: MANIFEST_ARCHIVE_ROUTE_REFUSALS,
  revise: REVISE_ROUTE_REFUSALS,
  refusalExplanation: REFUSAL_EXPLANATION_REFUSALS,
  jobInvoke: JOB_INVOKE_REFUSALS,
  industryPack: INDUSTRY_PACK_ROUTE_REFUSALS,
  billingSummary: BILLING_SUMMARY_REFUSALS,
  operatorCredential: OPERATOR_CREDENTIAL_TAKEOVER_REFUSALS,
  recordQuery: RECORD_QUERY_ROUTE_REFUSALS,
  // The bank-feed routes share `audit_unavailable` with the record-query route (ADR-0664).
  ...Object.fromEntries(
    (Object.keys(BANK_FEED_OPERATIONS) as (keyof typeof BANK_FEED_OPERATIONS)[]).map((k) => [
      `bankFeeds.${k}`,
      bankFeedRouteRefusals(k),
    ]),
  ),
  importAnalyze: RECORD_IMPORT_REFUSALS.analyze,
  importSuggest: RECORD_IMPORT_REFUSALS.suggest,
  importPreview: RECORD_IMPORT_REFUSALS.preview,
  unusualEntries: UNUSUAL_ENTRIES_REFUSALS,
  unusualEntriesNarrative: UNUSUAL_ENTRIES_NARRATIVE_REFUSALS,
  billExtraction: BILL_EXTRACTION_REFUSALS,
  reviewerNarrative: REVIEWER_NARRATIVE_REFUSALS,
  tenantNarrative: TENANT_NARRATIVE_REFUSALS,
  scimGroupsRead: SCIM_GROUP_READ_ROUTE_REFUSALS,
  scimGroupRoles: SCIM_GROUP_ROLE_ROUTE_REFUSALS,
  // The 422 is the wider of the two declarations, so it is the one read (ADR-0553).
  settingsUpdate: adminSettingsUpdateRefusals({ jurisdictionsChecked: true }),
  // The report builder and its schedules share `report_not_found` and three more codes; the two
  // disagreed on its sentence until ADR-0624, which made `/v1/meta/openapi` a 500 on the compose.
  ...Object.fromEntries(
    Object.entries(REPORT_BUILDER_ROUTE_REFUSALS).map(([op, r]) => [`reportBuilder.${op}`, r]),
  ),
  ...Object.fromEntries(
    Object.entries(REPORT_SCHEDULE_ROUTE_REFUSALS).map(([op, r]) => [`reportSchedule.${op}`, r]),
  ),
};

describe("route-level refusal declarations agree", () => {
  it("declares each code with one status, sentence and body across every route", () => {
    const seen = new Map<string, { readonly route: string; readonly body: string }>();
    const conflicts: string[] = [];
    for (const [route, refusals] of Object.entries(DECLARATIONS)) {
      for (const refusal of refusals) {
        const body = JSON.stringify([
          refusal.status,
          refusal.sentence,
          refusal.properties ?? null,
          refusal.withoutDetail ?? null,
        ]);
        const prior = seen.get(refusal.code);
        if (prior !== undefined && prior.body !== body)
          conflicts.push(`${refusal.code}: ${prior.route} vs ${route}`);
        if (prior === undefined) seen.set(refusal.code, { route, body });
      }
    }
    expect(conflicts).toEqual([]);
  });

  it("is not vacuous: the shared AI refusals really are declared by more than one route", () => {
    const declaring = (code: string): number =>
      Object.values(DECLARATIONS).filter((refusals) => refusals.some((r) => r.code === code))
        .length;
    expect(declaring(SHARED_AI_ROUTE_REFUSALS.aiUnavailable.code)).toBeGreaterThanOrEqual(3);
    expect(declaring(SHARED_AI_ROUTE_REFUSALS.principalNamesNoPerson.code)).toBeGreaterThanOrEqual(
      3,
    );
    expect(declaring(SHARED_AI_ROUTE_REFUSALS.aiActionUnrecorded.code)).toBeGreaterThanOrEqual(2);
    // ADR-0559's shared declarations, each answered by more than one route.
    expect(declaring(SHARED_AI_ROUTE_REFUSALS.requestCostCeiling.code)).toBeGreaterThanOrEqual(5);
    expect(declaring(SHARED_AI_ROUTE_REFUSALS.providerUnpriced.code)).toBeGreaterThanOrEqual(5);
    expect(declaring(SHARED_ROUTE_REFUSALS.invalidRequest.code)).toBeGreaterThanOrEqual(4);
    expect(declaring(SHARED_ROUTE_REFUSALS.tenantRequired.code)).toBeGreaterThanOrEqual(5);
  });

  it("declares every refusal at a status a declaration may carry", () => {
    for (const [route, refusals] of Object.entries(DECLARATIONS)) {
      for (const r of refusals) {
        expect(
          (OPENAPI_ROUTE_REFUSAL_STATUSES as readonly string[]).includes(r.status),
          `${route} ${r.code}`,
        ).toBe(true);
      }
    }
  });
});
