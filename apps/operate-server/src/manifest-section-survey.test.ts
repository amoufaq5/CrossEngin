import type { Manifest } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import { formatManifestSectionSurvey, surveyManifestSections } from "./manifest-section-survey.js";
import { BUILTIN_PACK_NAMES, loadBuiltinPack } from "./manifest-source.js";

describe("surveyManifestSections", () => {
  it("names all six unserved sections from the kernel's map, not three hand-picked ones", async () => {
    const survey = surveyManifestSections(await loadBuiltinPack("erp-core"));
    // A literal on purpose: comparing the survey against the same map it reads would pass whatever
    // the map said. This is the measured reach as committed. `i18n` left this list in ADR-0532,
    // when the console's UI schema began serving its labels, and `reports` in ADR-0598, when the
    // report builder began running a manifest's declared reports.
    expect(survey.unservedSections).toEqual([
      "integrations",
      "files",
      "dashboards",
      "customWidgets",
      "theme",
      "search",
    ]);
  });

  it("does not read a present-and-empty section as a declaration, which every extending pack carries", async () => {
    // A resolved extending pack carries five of them as own keys holding `undefined`; key presence
    // would report five unserved declarations there, all false. An authored `{}` is checked too.
    const retail = await loadBuiltinPack("erp-retail");
    expect("dashboards" in retail).toBe(true);
    expect(retail.dashboards).toBeUndefined();
    expect(
      surveyManifestSections({ ...retail, dashboards: {}, theme: {} } as unknown as Manifest)
        .declared,
    ).toEqual([]);
    for (const name of BUILTIN_PACK_NAMES) {
      expect(surveyManifestSections(await loadBuiltinPack(name)).declared).toEqual([]);
    }
  });

  it("finds a declared unserved section, with its member count (positive control)", async () => {
    const core = await loadBuiltinPack("erp-core");
    const declaring = {
      ...core,
      dashboards: { d1: { name: "D1" }, d2: { name: "D2" } },
      theme: { primaryColor: "#000000" },
    } as unknown as Manifest;
    expect(surveyManifestSections(declaring).declared).toEqual([
      { section: "dashboards", reach: "validated_only", members: 2 },
      { section: "theme", reach: "unread", members: 1 },
    ]);
  });

  it("never counts a served section, however much it declares", async () => {
    const core = await loadBuiltinPack("erp-core");
    expect((core.entities ?? []).length).toBeGreaterThan(0);
    expect(surveyManifestSections(core).declared.some((d) => d.section === "entities")).toBe(false);
    // `reports` is served since ADR-0598, so a declared report is not an unserved declaration.
    const declaring = { ...core, reports: { r1: { kind: "tabular" } } } as unknown as Manifest;
    expect(surveyManifestSections(declaring).declared).toEqual([]);
  });
});

describe("formatManifestSectionSurvey", () => {
  it("says the census when nothing unserved is declared", async () => {
    const line = formatManifestSectionSurvey(
      surveyManifestSections(await loadBuiltinPack("erp-core")),
    );
    expect(line).toBe(
      "[manifest] 6 of 17 manifest sections are read by no request path in this binary" +
        " (validated_only: integrations, files, dashboards, search; unread: customWidgets," +
        " theme) — this manifest declares a member in none of them",
    );
  });

  it("names each declared one with the kernel's own sentence for its reach", async () => {
    const core = await loadBuiltinPack("erp-core");
    const line = formatManifestSectionSurvey(
      surveyManifestSections({
        ...core,
        dashboards: { d1: { name: "D1" } },
      } as unknown as Manifest),
    );
    expect(line).toContain(
      "this manifest declares 1 of them: dashboards (1 member(s)): validated for coherence;",
    );
    expect(line.includes("\n")).toBe(false);
  });
});
