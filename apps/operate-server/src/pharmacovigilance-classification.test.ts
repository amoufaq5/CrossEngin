import type { Manifest } from "@crossengin/kernel";
import { describe, expect, it } from "vitest";

import { decidePhiStorage, surveyPhiFields } from "./column-encryption.js";
import { loadBuiltinPack } from "./manifest-source.js";

/*
 * ADR-0544's classification decision, measured rather than argued: a safety case identifies no
 * patient (sex and age group only, which SFDA GVP v4.1 VI.B.2 accepts as an identifiable patient)
 * and its health facts are `pii`, so the pharma pack declares no `phi` or `regulated` field and
 * stays sellable on the shipped `--store pg`. Classifying the same fields `phi` would refuse the
 * whole pack there (ADR-0523's `cannotServe`, which is this decision function) — this test pins both.
 */
describe("pharmacovigilance classification and the PHI gate", () => {
  it("leaves the pharma pack with no phi or regulated field, so --store pg can sell it", async () => {
    const pharma = await loadBuiltinPack("erp-pharma");
    expect(surveyPhiFields(pharma)).toEqual([]);
    expect(
      decidePhiStorage({
        store: "pg",
        phiFields: surveyPhiFields(pharma),
        secretPresent: false,
        allowPlaintextPhi: false,
      }).mayServe,
    ).toBe(true);
  });

  it("would refuse the whole pack on --store pg were the patient fields phi", async () => {
    const pharma = await loadBuiltinPack("erp-pharma");
    const asPhi: Manifest = {
      ...pharma,
      entities: (pharma.entities ?? []).map((e) =>
        e.name !== "SafetyCase"
          ? e
          : {
              ...e,
              fields: (e.fields ?? []).map((f) =>
                f.name === "patient_sex" || f.name === "patient_age_group" || f.name === "narrative"
                  ? { ...f, classification: "phi" as const }
                  : f,
              ),
            },
      ),
    };
    const fields = surveyPhiFields(asPhi);
    expect(fields.map((f) => `${f.entity}.${f.field}`).sort()).toEqual([
      "SafetyCase.narrative",
      "SafetyCase.patient_age_group",
      "SafetyCase.patient_sex",
    ]);
    expect(
      decidePhiStorage({
        store: "pg",
        phiFields: fields,
        secretPresent: false,
        allowPlaintextPhi: false,
      }).mayServe,
    ).toBe(false);
    expect(
      decidePhiStorage({
        store: "pg-columns",
        phiFields: fields,
        secretPresent: true,
        allowPlaintextPhi: false,
      }).mayServe,
    ).toBe(true);
  });
});
