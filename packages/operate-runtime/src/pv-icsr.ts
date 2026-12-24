import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { computeClassifiedFieldRedaction, rbacCheck } from "@crossengin/auth";
import { sha256 } from "@crossengin/crypto";

import { authPrincipal, type HandlerContext } from "./handlers.js";
import { isQualityCase, isSeriousCase, PV_ENTITY } from "./pharmacovigilance.js";
import type { EntityRecord, EntityStore } from "./store.js";

/**
 * An ICH E2B(R3) Individual Case Safety Report for one planned submission (ADR-0544).
 *
 * The message is the HL7 v3 ICSR the ICH E2B(R3) implementation guide specifies — an
 * `MCCI_IN200100UV01` batch holding one `PORR_IN049016UV` message — with the element paths, codes and
 * OIDs taken from the guide's code lists as the FDA's published E2B(R3) example instances use them.
 * It is **schema-shaped and well-formed; it is not validated** against the ICH XSDs or any gateway's
 * business rules here, and three things a gateway will want are deliberately left to the sender:
 *
 * - **MedDRA.** E.i.2.1b (the reaction's MedDRA code) is mandatory at a gateway. MedDRA is licensed,
 *   so the code is the case's own `meddra_llt_code` when somebody with a licence entered it, and the
 *   reaction as reported (E.i.1.1a) otherwise — which a gateway refuses.
 * - **The patient is masked.** D.1 carries `nullFlavor="MSK"`; the case holds no patient identity by
 *   design (ADR-0544), only D.5 sex and D.2.3 age group.
 * - **Identifiers.** N.2.r.2 / N.2.r.3 are the submission's `sender_identifier` and
 *   `recipient_identifier`, which the gateway operator assigns.
 */

export const PV_ICSR_OPERATION_ID = "pharma.safety_submission.icsr";
/** The path, `/v1/pharma/safety-submissions/{id}/icsr`; `{id}` is the submission's record id. */
export const PV_ICSR_PATH = "/v1/pharma/safety-submissions/{id}/icsr";

/** The ICH OIDs this export uses, by the E2B(R3) data element they code. */
export const E2B_OID = Object.freeze({
  batchNumber: "2.16.840.1.113883.3.989.2.1.3.22",
  messageNumber: "2.16.840.1.113883.3.989.2.1.3.1",
  senderId: "2.16.840.1.113883.3.989.2.1.3.11",
  receiverId: "2.16.840.1.113883.3.989.2.1.3.12",
  batchSenderId: "2.16.840.1.113883.3.989.2.1.3.13",
  batchReceiverId: "2.16.840.1.113883.3.989.2.1.3.14",
  safetyReportId: "2.16.840.1.113883.3.989.2.1.3.1",
  worldwideCaseId: "2.16.840.1.113883.3.989.2.1.3.2",
  authorisationNumber: "2.16.840.1.113883.3.989.2.1.3.4",
  messageType: "2.16.840.1.113883.3.989.2.1.1.1",
  reportType: "2.16.840.1.113883.3.989.2.1.1.2",
  senderType: "2.16.840.1.113883.3.989.2.1.1.7",
  qualification: "2.16.840.1.113883.3.989.2.1.1.6",
  ageGroup: "2.16.840.1.113883.3.989.2.1.1.9",
  outcome: "2.16.840.1.113883.3.989.2.1.1.11",
  drugRole: "2.16.840.1.113883.3.989.2.1.1.13",
  observation: "2.16.840.1.113883.3.989.2.1.1.19",
  organizer: "2.16.840.1.113883.3.989.2.1.1.20",
  investigationCharacteristic: "2.16.840.1.113883.3.989.2.1.1.23",
  relatedInvestigation: "2.16.840.1.113883.3.989.2.1.1.22",
  sex: "1.0.5218",
  country: "1.0.3166.1.2.2",
  meddra: "2.16.840.1.113883.6.163",
} as const);

const QUALIFICATION_CODE: Readonly<Record<string, string>> = {
  physician: "1",
  pharmacist: "2",
  other_health_professional: "3",
  lawyer: "4",
  consumer: "5",
};

const AGE_GROUP_CODE: Readonly<Record<string, string>> = {
  foetus: "0",
  neonate: "1",
  infant: "2",
  child: "3",
  adolescent: "4",
  adult: "5",
  elderly: "6",
};

const OUTCOME_CODE: Readonly<Record<string, string>> = {
  unknown: "0",
  recovered: "1",
  recovering: "2",
  not_recovered: "3",
  recovered_with_sequelae: "4",
  fatal: "5",
};

/** E.i.3.2a–f: the case's seriousness field and its observation code. */
const SERIOUSNESS_CODES: ReadonlyArray<readonly [string, string, string]> = [
  ["results_in_death", "34", "resultsInDeath"],
  ["life_threatening", "21", "isLifeThreatening"],
  ["hospitalisation", "33", "requiresInpatientHospitalization"],
  ["disability", "35", "resultsInPersistentOrSignificantDisability"],
  ["congenital_anomaly", "12", "congenitalAnomalyBirthDefect"],
  ["other_medically_important", "26", "otherMedicallyImportantCondition"],
];

export function escapeXml(v: string): string {
  return (
    v
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;")
      // Characters XML 1.0 cannot carry at all; a reporter's text pasted from elsewhere can hold them.
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
  );
}

function s(r: EntityRecord | null | undefined, f: string): string | null {
  const v = r?.[f];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** A UUID-shaped instance identifier derived from a seed, so one input always gives one document. */
export function instanceUuid(seed: string): string {
  const h = sha256(seed).slice(0, 32);
  // Version 5 and the RFC 4122 variant, so a validator reading the root as a UUID accepts it; the
  // id is name-based (the same seed gives the same id on a re-export), which is what version 5 means.
  const variant = ((parseInt(h[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function hl7Date(isoDay: string | null): string | null {
  return isoDay === null ? null : isoDay.slice(0, 10).replace(/-/g, "");
}

function hl7Time(at: Date): string {
  return at.toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

export interface IcsrInput {
  readonly batchId: string;
  readonly messageId: string;
  readonly createdAt: Date;
  readonly senderId: string;
  readonly receiverId: string;
  readonly safetyCase: EntityRecord;
  readonly product: EntityRecord | null;
  readonly lot: EntityRecord | null;
  /** The marketing authorisation in the receiver's market, for G.k.3. */
  readonly registration: EntityRecord | null;
  readonly followUps: readonly EntityRecord[];
  /** The follow-up this report carries, or null for the initial report. */
  readonly followUp: EntityRecord | null;
}

/** The E2B(R3) message, as UTF-8 XML text. Pure: every value it prints comes from the input. */
export function buildIcsrXml(input: IcsrInput): string {
  const c = input.safetyCase;
  const x = escapeXml;
  const out: string[] = [];
  const p = (line: string): void => {
    out.push(line);
  };
  const caseNumber = s(c, "case_number") ?? String(c["id"] ?? "");
  const country = s(c, "country_of_occurrence") ?? "";
  // C.1.1 / C.1.8.1: country of the primary source, sender, case number — the guide's convention.
  const caseId = `${country}-${input.senderId}-${caseNumber}`;
  const dayZero = hl7Date(s(c, "day_zero"));
  const latest = [
    s(c, "day_zero"),
    ...(input.followUp !== null ? [s(input.followUp, "received_on")] : []),
  ]
    .filter((v): v is string => v !== null)
    .sort()
    .at(-1);
  const created = hl7Time(input.createdAt);
  const serious = isSeriousCase(c);
  const narrativeParts = [s(c, "narrative") ?? s(c, "event_description") ?? ""];
  for (const f of input.followUps) {
    const at = s(f, "received_on");
    if (input.followUp !== null && at !== null && at > (s(input.followUp, "received_on") ?? ""))
      continue;
    narrativeParts.push(`Follow-up received ${at ?? "?"}: ${s(f, "information") ?? ""}`);
  }
  const productName = [
    s(input.product, "generic_name"),
    s(input.product, "strength"),
    s(input.product, "dosage_form"),
  ]
    .filter((v): v is string => v !== null)
    .join(" ");

  p(`<?xml version="1.0" encoding="UTF-8"?>`);
  p(
    `<MCCI_IN200100UV01 ITSVersion="XML_1.0" xmlns="urn:hl7-org:v3" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="urn:hl7-org:v3 MCCI_IN200100UV01.xsd">`,
  );
  p(`<id extension="${x(input.batchId)}" root="${E2B_OID.batchNumber}"/>`);
  p(`<creationTime value="${created}"/>`);
  p(`<responseModeCode code="D"/>`);
  p(`<interactionId extension="MCCI_IN200100UV01" root="2.16.840.1.113883.1.6"/>`);
  p(`<name code="1" displayName="ichicsr" codeSystem="${E2B_OID.messageType}"/>`);
  p(`<PORR_IN049016UV>`);
  p(`<id extension="${x(input.messageId)}" root="${E2B_OID.messageNumber}"/>`);
  p(`<creationTime value="${created}"/>`);
  p(`<interactionId extension="PORR_IN049016UV" root="2.16.840.1.113883.1.6"/>`);
  p(`<processingCode code="P"/>`);
  p(`<processingModeCode code="T"/>`);
  p(`<acceptAckCode code="AL"/>`);
  p(
    `<receiver typeCode="RCV"><device classCode="DEV" determinerCode="INSTANCE"><id extension="${x(input.receiverId)}" root="${E2B_OID.receiverId}"/></device></receiver>`,
  );
  p(
    `<sender typeCode="SND"><device classCode="DEV" determinerCode="INSTANCE"><id extension="${x(input.senderId)}" root="${E2B_OID.senderId}"/></device></sender>`,
  );
  p(`<controlActProcess classCode="CACT" moodCode="EVN">`);
  p(`<code code="PORR_TE049016UV" codeSystem="2.16.840.1.113883.1.18"/>`);
  p(`<effectiveTime value="${created}"/>`);
  p(`<subject typeCode="SUBJ">`);
  p(`<investigationEvent classCode="INVSTG" moodCode="EVN">`);
  p(`<id extension="${x(caseId)}" root="${E2B_OID.safetyReportId}"/>`);
  p(`<id extension="${x(caseId)}" root="${E2B_OID.worldwideCaseId}"/>`);
  p(`<code code="PAT_ADV_EVNT" codeSystem="2.16.840.1.113883.5.4"/>`);
  p(`<text>${x(narrativeParts.filter((t) => t !== "").join("\n\n"))}</text>`);
  p(`<statusCode code="active"/>`);
  p(`<effectiveTime><low value="${dayZero ?? ""}"/></effectiveTime>`);
  p(`<availabilityTime value="${hl7Date(latest ?? null) ?? ""}"/>`);
  p(`<component typeCode="COMP">`);
  p(`<adverseEventAssessment classCode="INVSTG" moodCode="EVN">`);
  p(`<subject1 typeCode="SBJ">`);
  p(`<primaryRole classCode="INVSBJ">`);
  p(`<player1 classCode="PSN" determinerCode="INSTANCE">`);
  // D.1: masked — the case holds no patient identity (ADR-0544).
  p(`<name nullFlavor="MSK"/>`);
  const sex = s(c, "patient_sex");
  p(
    sex === "male" || sex === "female"
      ? `<administrativeGenderCode code="${sex === "male" ? "1" : "2"}" codeSystem="${E2B_OID.sex}"/>`
      : `<administrativeGenderCode nullFlavor="UNK"/>`,
  );
  p(`</player1>`);
  const ageCode = AGE_GROUP_CODE[s(c, "patient_age_group") ?? ""];
  if (ageCode !== undefined) {
    p(`<subjectOf2 typeCode="SBJ"><observation classCode="OBS" moodCode="EVN">`);
    p(`<code code="4" codeSystem="${E2B_OID.observation}" displayName="ageGroup"/>`);
    p(`<value xsi:type="CE" code="${ageCode}" codeSystem="${E2B_OID.ageGroup}"/>`);
    p(`</observation></subjectOf2>`);
  }
  // E.i: the reaction.
  p(`<subjectOf2 typeCode="SBJ"><observation classCode="OBS" moodCode="EVN">`);
  p(`<id root="${instanceUuid(`${String(c["id"] ?? caseNumber)}:reaction`)}"/>`);
  p(`<code code="29" codeSystem="${E2B_OID.observation}" displayName="reaction"/>`);
  const onset = hl7Date(s(c, "event_onset_on"));
  if (onset !== null) p(`<effectiveTime xsi:type="IVL_TS"><low value="${onset}"/></effectiveTime>`);
  const meddra = s(c, "meddra_llt_code");
  const asReported = x(s(c, "event_description") ?? "");
  p(
    meddra !== null
      ? `<value xsi:type="CE" code="${x(meddra)}" codeSystem="${E2B_OID.meddra}" codeSystemVersion="${x(s(c, "meddra_version") ?? "")}"><originalText>${asReported}</originalText></value>`
      : `<value xsi:type="CE" nullFlavor="NI"><originalText>${asReported}</originalText></value>`,
  );
  for (const [field, code, name] of SERIOUSNESS_CODES) {
    p(`<outboundRelationship2 typeCode="PERT"><observation classCode="OBS" moodCode="EVN">`);
    p(`<code code="${code}" codeSystem="${E2B_OID.observation}" displayName="${name}"/>`);
    p(
      c[field] === true
        ? `<value xsi:type="BL" value="true"/>`
        : `<value xsi:type="BL" nullFlavor="NI"/>`,
    );
    p(`</observation></outboundRelationship2>`);
  }
  p(`<outboundRelationship2 typeCode="PERT"><observation classCode="OBS" moodCode="EVN">`);
  p(`<code code="27" codeSystem="${E2B_OID.observation}" displayName="outcome"/>`);
  p(
    `<value xsi:type="CE" code="${OUTCOME_CODE[s(c, "outcome") ?? "unknown"] ?? "0"}" codeSystem="${E2B_OID.outcome}"/>`,
  );
  p(`</observation></outboundRelationship2>`);
  p(`</observation></subjectOf2>`);
  // G.k: the suspect product, its authorisation and the batch.
  const productUse = instanceUuid(`${String(c["id"] ?? caseNumber)}:product`);
  p(`<subjectOf2 typeCode="SBJ"><organizer classCode="CATEGORY" moodCode="EVN">`);
  p(`<code code="4" codeSystem="${E2B_OID.organizer}" displayName="drugInformation"/>`);
  p(`<component typeCode="COMP"><substanceAdministration classCode="SBADM" moodCode="EVN">`);
  p(`<id root="${x(productUse)}"/>`);
  p(`<consumable typeCode="CSM"><instanceOfKind classCode="INST">`);
  p(`<kindOfProduct classCode="MMAT" determinerCode="KIND">`);
  p(`<name>${x(productName === "" ? caseNumber : productName)}</name>`);
  const authorisation = s(input.registration, "registration_number");
  const holder = s(input.product, "marketing_authorisation_holder");
  if (authorisation !== null || holder !== null) {
    p(
      `<asManufacturedProduct classCode="MANU"><subjectOf typeCode="SBJ"><approval classCode="CNTRCT" moodCode="EVN">`,
    );
    if (authorisation !== null)
      p(`<id extension="${x(authorisation)}" root="${E2B_OID.authorisationNumber}"/>`);
    if (holder !== null)
      p(
        `<holder typeCode="HLD"><role classCode="HLD"><playingOrganization classCode="ORG" determinerCode="INSTANCE"><name>${x(holder)}</name></playingOrganization></role></holder>`,
      );
    const market = s(input.registration, "market");
    if (market !== null) {
      p(
        `<author typeCode="AUT"><territorialAuthority classCode="TERR"><territory classCode="NAT" determinerCode="INSTANCE"><code code="${x(market)}" codeSystem="${E2B_OID.country}"/></territory></territorialAuthority></author>`,
      );
    }
    p(`</approval></subjectOf></asManufacturedProduct>`);
  }
  p(`</kindOfProduct>`);
  p(`</instanceOfKind></consumable>`);
  const lotNumber = s(input.lot, "lot_number") ?? s(c, "reported_lot_number");
  if (lotNumber !== null) {
    // G.k.4.r.7, batch / lot number, on the dosage information.
    p(
      `<outboundRelationship2 typeCode="COMP"><substanceAdministration classCode="SBADM" moodCode="EVN">`,
    );
    p(
      `<consumable typeCode="CSM"><instanceOfKind classCode="INST"><productInstanceInstance classCode="MMAT" determinerCode="INSTANCE"><lotNumberText>${x(lotNumber)}</lotNumberText></productInstanceInstance><kindOfProduct classCode="MMAT" determinerCode="KIND"/></instanceOfKind></consumable>`,
    );
    p(`</substanceAdministration></outboundRelationship2>`);
  }
  p(`</substanceAdministration></component>`);
  p(`</organizer></subjectOf2>`);
  p(`</primaryRole>`);
  p(`</subject1>`);
  // G.k.1: the product is the suspect.
  p(`<component typeCode="COMP"><causalityAssessment classCode="OBS" moodCode="EVN">`);
  p(
    `<code code="20" codeSystem="${E2B_OID.observation}" displayName="interventionCharacterization"/>`,
  );
  p(`<value xsi:type="CE" code="1" codeSystem="${E2B_OID.drugRole}"/>`);
  p(
    `<subject2 typeCode="SUBJ"><productUseReference classCode="SBADM" moodCode="EVN"><id root="${x(productUse)}"/></productUseReference></subject2>`,
  );
  p(`</causalityAssessment></component>`);
  p(`</adverseEventAssessment>`);
  p(`</component>`);
  // C.1.6.1, C.1.7.
  p(
    `<component typeCode="COMP"><observationEvent classCode="OBS" moodCode="EVN"><code code="1" codeSystem="${E2B_OID.observation}" displayName="additionalDocumentsAvailable"/><value xsi:type="BL" value="false"/></observationEvent></component>`,
  );
  p(
    `<component typeCode="COMP"><observationEvent classCode="OBS" moodCode="EVN"><code code="23" codeSystem="${E2B_OID.observation}" displayName="localCriteriaForExpedited"/><value xsi:type="BL" value="${serious || isQualityCase(s(c, "case_kind") ?? "") ? "true" : "false"}"/></observationEvent></component>`,
  );
  // C.2.r: the primary source. Name and telecom only where the case holds them.
  p(
    `<outboundRelationship typeCode="SPRT"><priorityNumber value="1"/><relatedInvestigation classCode="INVSTG" moodCode="EVN">`,
  );
  p(`<code code="2" codeSystem="${E2B_OID.relatedInvestigation}" displayName="sourceReport"/>`);
  p(
    `<subjectOf2 typeCode="SUBJ"><controlActEvent classCode="CACT" moodCode="EVN"><author typeCode="AUT"><assignedEntity classCode="ASSIGNED">`,
  );
  const contact = s(c, "reporter_contact");
  if (contact !== null)
    p(`<telecom value="${x(contact.includes("@") ? `mailto:${contact}` : `tel:${contact}`)}"/>`);
  p(`<assignedPerson classCode="PSN" determinerCode="INSTANCE">`);
  const reporterName = s(c, "reporter_name");
  p(
    reporterName !== null
      ? `<name><family>${x(reporterName)}</family></name>`
      : `<name nullFlavor="MSK"/>`,
  );
  const qual = QUALIFICATION_CODE[s(c, "reporter_qualification") ?? ""];
  if (qual !== undefined)
    p(
      `<asQualifiedEntity classCode="QUAL"><code code="${qual}" codeSystem="${E2B_OID.qualification}"/></asQualifiedEntity>`,
    );
  const reporterCountry = s(c, "reporter_country") ?? country;
  if (reporterCountry !== "") {
    p(
      `<asLocatedEntity classCode="LOCE"><location classCode="COUNTRY" determinerCode="INSTANCE"><code code="${x(reporterCountry)}" codeSystem="${E2B_OID.country}"/></location></asLocatedEntity>`,
    );
  }
  p(`</assignedPerson>`);
  p(`</assignedEntity></author></controlActEvent></subjectOf2>`);
  p(`</relatedInvestigation></outboundRelationship>`);
  // C.3.1: sender type 1, a pharmaceutical company (a licensed distributor or the MAH's local agent).
  p(
    `<subjectOf1 typeCode="SUBJ"><controlActEvent classCode="CACT" moodCode="EVN"><author typeCode="AUT"><assignedEntity classCode="ASSIGNED"><code code="1" codeSystem="${E2B_OID.senderType}"/></assignedEntity></author></controlActEvent></subjectOf1>`,
  );
  // C.1.3: spontaneous report.
  p(
    `<subjectOf2 typeCode="SUBJ"><investigationCharacteristic classCode="OBS" moodCode="EVN"><code code="1" codeSystem="${E2B_OID.investigationCharacteristic}" displayName="ichReportType"/><value xsi:type="CE" code="1" codeSystem="${E2B_OID.reportType}"/></investigationCharacteristic></subjectOf2>`,
  );
  p(
    `<subjectOf2 typeCode="SUBJ"><investigationCharacteristic classCode="OBS" moodCode="EVN"><code code="2" codeSystem="${E2B_OID.investigationCharacteristic}" displayName="otherCaseIds"/><value xsi:type="BL" nullFlavor="NI"/></investigationCharacteristic></subjectOf2>`,
  );
  p(`</investigationEvent>`);
  p(`</subject>`);
  p(`</controlActProcess>`);
  p(`</PORR_IN049016UV>`);
  p(
    `<receiver typeCode="RCV"><device classCode="DEV" determinerCode="INSTANCE"><id extension="${x(input.receiverId)}" root="${E2B_OID.batchReceiverId}"/></device></receiver>`,
  );
  p(
    `<sender typeCode="SND"><device classCode="DEV" determinerCode="INSTANCE"><id extension="${x(input.senderId)}" root="${E2B_OID.batchSenderId}"/></device></sender>`,
  );
  p(`</MCCI_IN200100UV01>`);
  return `${out.join("\n")}\n`;
}

// ---- the route ----------------------------------------------------------------------------------

export interface PvIcsrHandlerContext {
  readonly ctx: HandlerContext;
  readonly store: EntityStore;
  readonly clock?: { now(): Date };
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

/** The receiver id when the submission names none: the authority's code, or the holder's name. */
function defaultReceiver(sub: EntityRecord): string {
  return (
    s(sub, "recipient_identifier") ??
    (s(sub, "recipient_kind") === "authority"
      ? (s(sub, "authority") ?? "authority").toUpperCase()
      : (s(sub, "mah_name") ?? "MAH"))
  );
}

/**
 * `GET /v1/pharma/safety-submissions/{id}/icsr`. The XML carries the case's personal data — the
 * reporter's identity, the patient's sex and age group, the narrative — so it is served only to a
 * caller who may read **every** classified field of the case and its follow-ups. A caller who may
 * read the case but not those fields is refused rather than sent a document with them dropped: an
 * ICSR with the narrative silently missing is a wrong report, and the response leaves the gateway as
 * bytes its JSON redaction does not touch (ADR-0488's refuse-don't-withhold rule).
 */
export function buildPvIcsrHandler(input: PvIcsrHandlerContext): Handler {
  const { ctx, store } = input;
  return async ({ principal, params }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const p = authPrincipal(principal, ctx.principalRoles);
    const id = params["id"];
    if (id === undefined || id === "")
      return json(400, { error: "invalid_request", detail: "a submission id is required" });
    const can = (entity: string, record: EntityRecord | null): boolean =>
      rbacCheck({
        principal: p,
        permissions: ctx.permissions,
        roles: ctx.roles,
        entity,
        operation: "read",
        ...(record !== null ? { record } : {}),
        ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
      }).allowed;
    const fullRead = (entity: string, record: EntityRecord): boolean => {
      const classified = ctx.classifiedFields?.get(entity) ?? [];
      if (classified.length === 0) return true;
      const r = computeClassifiedFieldRedaction(
        p,
        ctx.permissions[entity] ?? {},
        ctx.roles,
        classified,
        ctx.policyForEntity?.(entity),
        {
          entity,
          record,
          ...(ctx.abacEvaluator !== undefined ? { evaluator: ctx.abacEvaluator } : {}),
        },
      );
      return r.redacted.length === 0;
    };
    if (!can(PV_ENTITY.submission, null))
      return json(403, {
        error: "forbidden",
        detail: "exporting a safety report needs the right to read safety report submissions",
      });
    const sub = await store.get(tenantId, PV_ENTITY.submission, id);
    if (sub === null || !can(PV_ENTITY.submission, sub))
      return json(404, { error: "not_found", detail: "no such safety report submission" });
    if (s(sub, "state") === "cancelled")
      return json(409, {
        error: "pv_submission_cancelled",
        detail: "a cancelled submission is not exported",
      });
    const c = await store.get(tenantId, PV_ENTITY.case, s(sub, "case_id") ?? "");
    if (c === null || !can(PV_ENTITY.case, c))
      return json(404, { error: "not_found", detail: "the submission's case is not readable" });
    const followUpsPage = await store.listPage(tenantId, PV_ENTITY.followUp, {
      limit: 200,
      cursor: null,
      sort: [],
      filters: [{ field: "case_id", op: "eq", value: String(c["id"]) }],
    });
    const followUps = followUpsPage.records;
    if (!fullRead(PV_ENTITY.case, c) || followUps.some((f) => !fullRead(PV_ENTITY.followUp, f))) {
      return json(403, {
        error: "pv_export_needs_full_read",
        detail:
          "a safety report carries the case's personal data, and this role may not read all of it; ask the pharmacovigilance officer to export it",
      });
    }
    if (followUpsPage.nextCursor !== null) {
      return json(409, {
        error: "pv_export_too_many_follow_ups",
        detail: "this case has more than 200 follow-ups; the export does not truncate them",
      });
    }
    const product = await store.get(tenantId, "PharmaProduct", s(c, "pharma_product_id") ?? "");
    const lot =
      s(c, "pharma_lot_id") !== null
        ? await store.get(tenantId, "PharmaLot", s(c, "pharma_lot_id") ?? "")
        : null;
    const country = s(c, "country_of_occurrence");
    const registration =
      product === null || country === null
        ? null
        : ((
            await store.listPage(tenantId, "ProductRegistration", {
              limit: 1,
              cursor: null,
              sort: [],
              filters: [
                { field: "pharma_product_id", op: "eq", value: String(product["id"]) },
                { field: "market", op: "eq", value: country },
              ],
            })
          ).records[0] ?? null);
    const followUpId = s(sub, "follow_up_id");
    const followUp =
      followUpId === null ? null : (followUps.find((f) => f["id"] === followUpId) ?? null);
    const now = input.clock?.now() ?? new Date();
    const xml = buildIcsrXml({
      batchId: `${id}-${now.getTime().toString(36)}`,
      messageId: `${id}-${now.getTime().toString(36)}`,
      createdAt: now,
      senderId: s(sub, "sender_identifier") ?? tenantId,
      receiverId: defaultReceiver(sub),
      safetyCase: c,
      product,
      lot,
      registration,
      followUps,
      followUp,
    });
    const name = (s(c, "case_number") ?? id).replace(/[^A-Za-z0-9._-]/g, "_");
    return {
      kind: "bytes",
      status: 200,
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "content-disposition": `attachment; filename="${name}-${id.replace(/[^A-Za-z0-9._-]/g, "_")}.xml"`,
        "cache-control": "no-store",
      },
      bodyBytes: new TextEncoder().encode(xml),
    };
  };
}
