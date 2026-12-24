import { describe, expect, it } from "vitest";

import { buildIcsrXml, escapeXml, instanceUuid, type IcsrInput } from "./pv-icsr.js";

/** Every element opened is closed in order; a self-closing tag needs nothing. Not a validator. */
function balanced(xml: string): { ok: boolean; stack: string[] } {
  const stack: string[] = [];
  for (const m of xml
    .replace(/<\?xml[^>]*\?>/, "")
    .matchAll(/<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>/g)) {
    const [, close, name, , selfClose] = m;
    if (selfClose === "/") continue;
    if (close === "/") {
      if (stack.pop() !== name) return { ok: false, stack };
    } else stack.push(name ?? "");
  }
  return { ok: stack.length === 0, stack };
}

const base: IcsrInput = {
  batchId: "b1",
  messageId: "m1",
  createdAt: new Date("2026-06-15T12:34:56.000Z"),
  senderId: "DIST-01",
  receiverId: "SFDA",
  safetyCase: {
    id: "rec_case1",
    case_number: "PV-2026-00001",
    case_kind: "adverse_event",
    day_zero: "2026-06-10",
    country_of_occurrence: "SA",
    reporter_qualification: "consumer",
    patient_sex: "unknown",
    patient_age_group: "elderly",
    event_description: "dizziness",
    results_in_death: false,
    life_threatening: true,
    outcome: "fatal",
  },
  product: { id: "p1", generic_name: "Amlodipine", strength: "5 mg", dosage_form: "tablet" },
  lot: null,
  registration: null,
  followUps: [
    { id: "f1", received_on: "2026-06-12", information: "first" },
    { id: "f2", received_on: "2026-06-14", information: "later" },
  ],
  followUp: { id: "f1", received_on: "2026-06-12", information: "first" },
};

describe("buildIcsrXml", () => {
  it("is balanced, declares UTF-8 and the HL7 v3 namespace", () => {
    const xml = buildIcsrXml(base);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('xmlns="urn:hl7-org:v3"');
    expect(balanced(xml)).toEqual({ ok: true, stack: [] });
  });

  it("masks the patient and codes only sex and age group", () => {
    const xml = buildIcsrXml(base);
    expect(xml).toContain('<name nullFlavor="MSK"/>');
    expect(xml).toContain('<administrativeGenderCode nullFlavor="UNK"/>');
    expect(xml).toContain(
      '<value xsi:type="CE" code="6" codeSystem="2.16.840.1.113883.3.989.2.1.1.9"/>',
    );
    expect(xml).not.toContain("birthTime");
  });

  it("codes seriousness true or NI, never false, and the outcome", () => {
    const xml = buildIcsrXml(base);
    expect(xml).toContain('displayName="isLifeThreatening"/>\n<value xsi:type="BL" value="true"/>');
    expect(xml).toContain('displayName="resultsInDeath"/>\n<value xsi:type="BL" nullFlavor="NI"/>');
    expect(xml).not.toMatch(/BL" value="false"\/>\n<\/observation><\/outboundRelationship2>/);
    expect(xml).toContain(
      '<value xsi:type="CE" code="5" codeSystem="2.16.840.1.113883.3.989.2.1.1.11"/>',
    );
  });

  it("carries the reaction as reported with no MedDRA code when none was entered, and the code when it was", () => {
    expect(buildIcsrXml(base)).toContain(
      '<value xsi:type="CE" nullFlavor="NI"><originalText>dizziness</originalText></value>',
    );
    const coded = buildIcsrXml({
      ...base,
      safetyCase: { ...base.safetyCase, meddra_llt_code: "10013573", meddra_version: "27.1" },
    });
    expect(coded).toContain(
      'code="10013573" codeSystem="2.16.840.1.113883.6.163" codeSystemVersion="27.1"',
    );
  });

  it("dates the report by its most recent information up to the follow-up it carries", () => {
    const xml = buildIcsrXml(base);
    expect(xml).toContain('<low value="20260610"/>');
    expect(xml).toContain('<availabilityTime value="20260612"/>');
    expect(xml).toContain("Follow-up received 2026-06-12: first");
    expect(xml).not.toContain("later");
    expect(xml).toContain('<creationTime value="20260615123456"/>');
  });

  it("escapes text and drops characters XML cannot carry", () => {
    expect(escapeXml(`a<b>&"'\u0001`)).toBe("a&lt;b&gt;&amp;&quot;&apos;");
    expect(instanceUuid("x")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(instanceUuid("x")).toBe(instanceUuid("x"));
  });
});
