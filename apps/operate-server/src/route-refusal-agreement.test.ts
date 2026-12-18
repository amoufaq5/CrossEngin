import {
  BILL_EXTRACTION_REFUSALS,
  RECORD_IMPORT_REFUSALS,
  SHARED_AI_ROUTE_REFUSALS,
  UNUSUAL_ENTRIES_NARRATIVE_REFUSALS,
  UNUSUAL_ENTRIES_REFUSALS,
  adminSettingsUpdateRefusals,
  type OpenApiRouteRefusal,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";
import { REVISE_ROUTE_REFUSALS } from "./ai-design-routes.js";
import { OPERATOR_CREDENTIAL_TAKEOVER_REFUSALS } from "./credential-routes.js";
import { DESIGN_NARRATIVE_REFUSALS } from "./design-change-narrative.js";
import { RECORD_QUERY_ROUTE_REFUSALS } from "./record-query-routes.js";

// The API description has one component per refusal code, so two routes declaring one code with two
// bodies make `buildOpenApiDocument` refuse the whole document (`declared_refusal_conflict`) — and
// only on a deployment that mounts both, which no unit test of either route can see. Three AI
// routes did exactly that with `ai_unavailable` when they were merged (ADR-0492's batch). This reads
// every route-level declaration together and asserts each code has one body.
const DECLARATIONS: Readonly<Record<string, readonly OpenApiRouteRefusal[]>> = {
  revise: REVISE_ROUTE_REFUSALS,
  operatorCredential: OPERATOR_CREDENTIAL_TAKEOVER_REFUSALS,
  recordQuery: RECORD_QUERY_ROUTE_REFUSALS,
  importAnalyze: RECORD_IMPORT_REFUSALS.analyze,
  importSuggest: RECORD_IMPORT_REFUSALS.suggest,
  importPreview: RECORD_IMPORT_REFUSALS.preview,
  unusualEntries: UNUSUAL_ENTRIES_REFUSALS,
  unusualEntriesNarrative: UNUSUAL_ENTRIES_NARRATIVE_REFUSALS,
  billExtraction: BILL_EXTRACTION_REFUSALS,
  designNarrative: DESIGN_NARRATIVE_REFUSALS,
  // The 422 is the wider of the two declarations, so it is the one read (ADR-0553).
  settingsUpdate: adminSettingsUpdateRefusals({ jurisdictionsChecked: true }),
};

describe("route-level refusal declarations agree", () => {
  it("declares each code with one status, sentence and body across every route", () => {
    const seen = new Map<string, { readonly route: string; readonly body: string }>();
    const conflicts: string[] = [];
    for (const [route, refusals] of Object.entries(DECLARATIONS)) {
      for (const refusal of refusals) {
        const body = JSON.stringify([refusal.status, refusal.sentence, refusal.properties ?? null]);
        const prior = seen.get(refusal.code);
        if (prior !== undefined && prior.body !== body) conflicts.push(`${refusal.code}: ${prior.route} vs ${route}`);
        if (prior === undefined) seen.set(refusal.code, { route, body });
      }
    }
    expect(conflicts).toEqual([]);
  });

  it("is not vacuous: the shared AI refusals really are declared by more than one route", () => {
    const declaring = (code: string): number =>
      Object.values(DECLARATIONS).filter((refusals) => refusals.some((r) => r.code === code)).length;
    expect(declaring(SHARED_AI_ROUTE_REFUSALS.aiUnavailable.code)).toBeGreaterThanOrEqual(3);
    expect(declaring(SHARED_AI_ROUTE_REFUSALS.principalNamesNoPerson.code)).toBeGreaterThanOrEqual(3);
    expect(declaring(SHARED_AI_ROUTE_REFUSALS.aiActionUnrecorded.code)).toBeGreaterThanOrEqual(2);
  });
});
