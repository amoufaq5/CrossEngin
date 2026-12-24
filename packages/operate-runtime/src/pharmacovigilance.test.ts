import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { resolveManifest, type Manifest } from "@crossengin/kernel/manifest";
import { ERP_CORE_PACK_SLUG, buildErpCorePack } from "@crossengin/pack-erp-core";
import { buildErpPharmaPack } from "@crossengin/pack-erp-pharma";
import { beforeAll, describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  pvAddDays,
  authorityDeadline,
  authorityForCountry,
  deadlineStanding,
  missingMinimumCriteria,
  PV_REFUSAL_STATUS,
  pharmacovigilanceWired,
  submissionDeadline,
} from "./pharmacovigilance.js";
import { PV_ICSR_OPERATION_ID } from "./pv-icsr.js";
import { InMemorySettingsStore } from "./settings.js";
import { InMemoryEntityStore, type EntityRecord } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const AT = "2026-06-15T12:00:00.000Z";

const PEOPLE = {
  rep: "00000000-0000-4000-8000-0000000000b1",
  pvo: "00000000-0000-4000-8000-0000000000b2",
  pvo2: "00000000-0000-4000-8000-0000000000b3",
  qp: "00000000-0000-4000-8000-0000000000b4",
  ra: "00000000-0000-4000-8000-0000000000b5",
  admin: "00000000-0000-4000-8000-0000000000b6",
  clerk: "00000000-0000-4000-8000-0000000000b7",
} as const;
type Person = keyof typeof PEOPLE;

const ROLE_OF: Readonly<Record<Person, string>> = {
  rep: "sales_rep",
  pvo: "pharmacovigilance_officer",
  pvo2: "pharmacovigilance_officer",
  qp: "qualified_person",
  ra: "regulatory_affairs",
  admin: "erp_admin",
  clerk: "warehouse_clerk",
};

let manifest: Manifest;
beforeAll(async () => {
  const core = buildErpCorePack();
  manifest = await resolveManifest(buildErpPharmaPack(), {
    registry: { getManifest: async (id) => (id === ERP_CORE_PACK_SLUG ? core : null) },
  });
});

function principal(who: Person): ResolvedPrincipal {
  return {
    principalId: PEOPLE[who],
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [ROLE_OF[who]],
    abacAttributes: {},
    mfaProofAgeSeconds: null,
    resolvedAt: AT,
  };
}

interface Opts {
  readonly as?: Person;
  readonly params?: Record<string, string>;
  readonly body?: Record<string, unknown>;
}

function harness() {
  const store = new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  void settingsStore.put(TENANT, {});
  const server = compileOperateServer(manifest, {
    store,
    clock: { now: () => new Date(AT) },
    settingsStore,
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
  });
  const call = async (opId: string, opts: Opts = {}): Promise<HandlerOutput> => {
    const route = server.routes.list().find((r) => r.operationId === opId);
    if (route === undefined) throw new Error(`no route ${opId}`);
    const handler = server.handlers.resolve(opId);
    if (handler === null) throw new Error(`no handler for ${opId}`);
    return handler({
      request: buildIncomingRequest({
        id: "req_pv00000000001",
        receivedAt: AT,
        method: route.method,
        path: "/v1/x",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      }),
      route,
      principal: principal(opts.as ?? "admin"),
      params: opts.params ?? {},
      parsedBody: opts.body ?? null,
    });
  };
  const ok = async (opId: string, opts?: Opts): Promise<EntityRecord> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status >= 300) {
      throw new Error(
        `${opId} → ${out.kind === "json" ? `${out.status.toString()} ${JSON.stringify(out.body)}` : out.kind}`,
      );
    }
    return out.body as EntityRecord;
  };
  const refused = async (
    opId: string,
    opts?: Opts,
  ): Promise<{ status: number; error: string; body: Record<string, unknown> }> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status < 400)
      throw new Error(`${opId} was not refused: ${JSON.stringify(out)}`);
    const body = out.body as Record<string, unknown>;
    return { status: out.status, error: String(body["error"]), body };
  };
  const get = async (entity: string, id: string): Promise<EntityRecord> => {
    const r = await store.get(TENANT, entity, id);
    if (r === null) throw new Error(`no ${entity} ${id}`);
    return r;
  };
  return { store, call, ok, refused, get };
}

type H = ReturnType<typeof harness>;
const id = (r: EntityRecord): string => String(r["id"]);

async function catalogue(h: H) {
  const item = id(
    await h.ok("item.create", {
      body: { sku: "AMOX-500", name: "Amoxicillin 500mg", tracking: "lot", expiry_tracked: true },
    }),
  );
  const product = id(
    await h.ok("pharmaProduct.create", {
      as: "ra",
      body: {
        item_id: item,
        gtin: "06291100012343",
        generic_name: "Amoxicillin",
        strength: "500 mg",
        dosage_form: "capsule",
        marketing_authorisation_holder: "Gulf Generics",
      },
    }),
  );
  const lot = id(
    await h.ok("pharmaLot.create", {
      as: "clerk",
      body: {
        pharma_product_id: product,
        item_id: item,
        lot_number: "A123",
        expires_on: "2027-06-30",
      },
    }),
  );
  const otherItem = id(
    await h.ok("item.create", {
      body: { sku: "PARA-500", name: "Paracetamol 500mg", tracking: "lot", expiry_tracked: true },
    }),
  );
  const otherProduct = id(
    await h.ok("pharmaProduct.create", {
      as: "ra",
      body: { item_id: otherItem, gtin: "06291100012350", dosage_form: "tablet" },
    }),
  );
  await h.ok("productRegistration.create", {
    as: "ra",
    body: {
      pharma_product_id: product,
      authority: "sfda",
      market: "SA",
      registration_number: "SFDA-123",
      expires_on: "2028-01-01",
    },
  });
  return { product, lot, otherProduct };
}

/** A serious, unexpected adverse event in Saudi Arabia, taken in by a sales rep on 2026-06-10. */
async function seriousCase(
  h: H,
  product: string,
  lot: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  return id(
    await h.ok("safetyCase.create", {
      as: "rep",
      body: {
        case_kind: "adverse_event",
        day_zero: "2026-06-10",
        received_via: "field_representative",
        country_of_occurrence: "SA",
        reporter_qualification: "pharmacist",
        reporter_name: "Pharmacist Huda",
        reporter_contact: "huda@pharmacy.example",
        patient_sex: "female",
        pharma_product_id: product,
        pharma_lot_id: lot,
        event_description: "Generalised urticaria two hours after the first dose",
        hospitalisation: true,
        ...extra,
      },
    }),
  );
}

describe("deadlines", () => {
  it("is wired on the resolved pack and not on core alone", () => {
    expect(pharmacovigilanceWired(manifest)).toBe(true);
    expect(pharmacovigilanceWired(buildErpCorePack())).toBe(false);
    for (const status of Object.values(PV_REFUSAL_STATUS)) expect([409, 422]).toContain(status);
  });

  it("applies each authority's published timeline", () => {
    const f = (caseKind: string, serious: boolean, expectedness = "unknown") => ({
      caseKind,
      serious,
      expectedness,
    });
    expect(authorityDeadline("sfda", f("adverse_event", true)).days).toBe(15);
    expect(authorityDeadline("sfda", f("adverse_event", false, "expected")).days).toBe(90);
    // Not assessed is read as unexpected, the shorter one.
    expect(authorityDeadline("sfda", f("adverse_event", false)).days).toBe(15);
    expect(authorityDeadline("sfda", f("quality_complaint", false)).days).toBe(1);
    expect(authorityDeadline("sfda", f("lack_of_efficacy", false, "expected")).days).toBe(15);
    expect(authorityDeadline("ede", f("adverse_event", true)).days).toBe(5);
    expect(authorityDeadline("ede", f("adverse_event", false)).days).toBe(90);
    expect(authorityDeadline("eda", f("adverse_event", true)).days).toBe(15);
    expect(authorityDeadline("eda", f("adverse_event", false)).days).toBe(90);
    expect(authorityDeadline("other", f("adverse_event", true)).basis).toContain("ICH E2D");
    expect(authorityForCountry("SA")).toBe("sfda");
    expect(authorityForCountry("ae")).toBe("ede");
    expect(authorityForCountry("EG")).toBe("eda");
    expect(authorityForCountry("JO")).toBe("other");
  });

  it("takes the MAH's deadline from the exchange agreement, and has none without it", () => {
    const facts = { caseKind: "adverse_event", serious: true, expectedness: "unknown" };
    expect(
      submissionDeadline({
        recipientKind: "marketing_authorisation_holder",
        authority: null,
        exchangeAgreementDays: 1,
        countryOfOccurrence: "SA",
        facts,
      })?.days,
    ).toBe(1);
    expect(
      submissionDeadline({
        recipientKind: "marketing_authorisation_holder",
        authority: null,
        exchangeAgreementDays: null,
        countryOfOccurrence: "SA",
        facts,
      }),
    ).toBeNull();
    expect(
      submissionDeadline({
        recipientKind: "authority",
        authority: null,
        exchangeAgreementDays: null,
        countryOfOccurrence: "SA",
        facts,
      }),
    ).toBeNull();
  });

  it("stands a due date overdue, due soon or pending", () => {
    expect(deadlineStanding("2026-06-14", "2026-06-15")).toBe("overdue");
    expect(deadlineStanding("2026-06-15", "2026-06-15")).toBe("due_soon");
    expect(deadlineStanding("2026-06-17", "2026-06-15")).toBe("due_soon");
    expect(deadlineStanding("2026-06-18", "2026-06-15")).toBe("pending");
    expect(pvAddDays("2026-12-25", 15)).toBe("2027-01-09");
  });

  it("names what a report lacks before it is an ICSR", () => {
    expect(
      missingMinimumCriteria({
        event_description: "x",
        pharma_product_id: "p",
        reporter_qualification: "consumer",
        case_kind: "adverse_event",
        patient_sex: "unknown",
        patient_age_group: "unknown",
      }),
    ).toEqual(["patient_sex_or_age_group"]);
    // A quality complaint with no adverse event has no patient.
    expect(
      missingMinimumCriteria({
        event_description: "x",
        pharma_product_id: "p",
        reporter_qualification: "pharmacist",
        case_kind: "quality_complaint",
      }),
    ).toEqual([]);
  });
});

describe("a safety case, from intake to submission", () => {
  it("records nobody's identity when the reporter is the patient", async () => {
    const h = harness();
    const { product } = await catalogue(h);
    const r = await h.refused("safetyCase.create", {
      as: "rep",
      body: {
        case_kind: "adverse_event",
        day_zero: "2026-06-10",
        country_of_occurrence: "SA",
        reporter_qualification: "consumer",
        reporter_is_patient: true,
        reporter_name: "Ahmed",
        pharma_product_id: product,
        event_description: "rash",
      },
    });
    expect(r.error).toBe("pv_patient_identity_not_recorded");
  });

  it("refuses a day zero after today and a batch of another product", async () => {
    const h = harness();
    const { product, otherProduct, lot } = await catalogue(h);
    expect(
      (
        await h.refused("safetyCase.create", {
          as: "rep",
          body: {
            case_kind: "adverse_event",
            day_zero: "2026-06-16",
            country_of_occurrence: "SA",
            reporter_qualification: "physician",
            pharma_product_id: product,
            event_description: "x",
          },
        })
      ).error,
    ).toBe("pv_day_zero_in_future");
    expect(
      (
        await h.refused("safetyCase.create", {
          as: "rep",
          body: {
            case_kind: "adverse_event",
            day_zero: "2026-06-10",
            country_of_occurrence: "SA",
            reporter_qualification: "physician",
            pharma_product_id: otherProduct,
            pharma_lot_id: lot,
            event_description: "x",
          },
        })
      ).error,
    ).toBe("pv_lot_product_mismatch");
  });

  it("triages only a valid case, plans deadlines from day zero, and needs a second person to review", async () => {
    const h = harness();
    const { product, lot } = await catalogue(h);
    const caseId = await seriousCase(h, product, lot, { patient_sex: "unknown" });
    const missing = await h.refused("safetyCase.triage", { as: "pvo", params: { id: caseId } });
    expect(missing.error).toBe("pv_minimum_criteria_unmet");
    expect(missing.body["missing"]).toEqual(["patient_sex_or_age_group"]);
    await h.ok("safetyCase.update", {
      as: "pvo",
      params: { id: caseId },
      body: { patient_age_group: "adult" },
    });
    await h.ok("safetyCase.triage", { as: "pvo", params: { id: caseId } });
    expect((await h.get("SafetyCase", caseId))["triaged_by"]).toBe(PEOPLE.pvo);

    // Nothing planned, nothing to review.
    expect(
      (await h.refused("safetyCase.approve", { as: "qp", params: { id: caseId } })).error,
    ).toBe("pv_no_submission_planned");

    // The MAH's clock started when the rep heard; an agreement longer than the SFDA's 15 days is refused.
    const tooLong = await h.refused("safetyCaseSubmission.create", {
      as: "pvo",
      body: {
        case_id: caseId,
        recipient_kind: "marketing_authorisation_holder",
        mah_name: "Gulf Generics",
        exchange_agreement_days: 20,
      },
    });
    expect(tooLong.error).toBe("pv_exchange_days_exceed_authority");
    const toMah = id(
      await h.ok("safetyCaseSubmission.create", {
        as: "pvo",
        body: {
          case_id: caseId,
          recipient_kind: "marketing_authorisation_holder",
          mah_name: "Gulf Generics",
          exchange_agreement_days: 1,
        },
      }),
    );
    const toSfda = id(
      await h.ok("safetyCaseSubmission.create", {
        as: "pvo",
        body: { case_id: caseId, recipient_kind: "authority", authority: "sfda" },
      }),
    );
    expect(
      (
        await h.refused("safetyCaseSubmission.create", {
          as: "pvo",
          body: { case_id: caseId, recipient_kind: "authority", authority: "sfda" },
        })
      ).error,
    ).toBe("pv_submission_duplicate");
    expect(await h.get("SafetyCaseSubmission", toMah)).toMatchObject({
      clock_start_on: "2026-06-10",
      due_on: "2026-06-11",
    });
    expect(await h.get("SafetyCaseSubmission", toSfda)).toMatchObject({
      clock_start_on: "2026-06-10",
      due_on: "2026-06-25",
    });
    expect(String((await h.get("SafetyCaseSubmission", toSfda))["deadline_basis"])).toContain(
      "SFDA GVP v4.1 VI.C.3",
    );

    // A client cannot write a due date.
    expect(
      (
        await h.refused("safetyCaseSubmission.update", {
          as: "pvo",
          params: { id: toSfda },
          body: { due_on: "2026-12-31" },
        })
      ).error,
    ).toBe("field_server_owned");

    // The triager cannot review; nor can whoever last changed the case.
    expect(
      (await h.refused("safetyCase.approve", { as: "pvo", params: { id: caseId } })).error,
    ).toBe("pv_four_eyes");
    await h.ok("safetyCase.update", {
      as: "pvo2",
      params: { id: caseId },
      body: { outcome: "recovering" },
    });
    expect(
      (await h.refused("safetyCase.approve", { as: "pvo2", params: { id: caseId } })).error,
    ).toBe("pv_four_eyes");

    // A submission is sent only after the review.
    await h.ok("safetyCaseSubmission.update", {
      as: "pvo",
      params: { id: toMah },
      body: { submitted_on: "2026-06-12" },
    });
    expect(
      (await h.refused("safetyCaseSubmission.submit", { as: "pvo", params: { id: toMah } })).error,
    ).toBe("pv_case_not_reviewed");

    await h.ok("safetyCase.approve", { as: "qp", params: { id: caseId } });
    expect((await h.get("SafetyCase", caseId))["reviewed_by"]).toBe(PEOPLE.qp);
    expect(
      (
        await h.refused("safetyCase.update", {
          as: "pvo",
          params: { id: caseId },
          body: { hospitalisation: false },
        })
      ).error,
    ).toBe("pv_case_locked");

    // Sent a day late: recorded, with the reason, and stamped late.
    const late = await h.refused("safetyCaseSubmission.submit", {
      as: "pvo",
      params: { id: toMah },
    });
    expect(late.error).toBe("pv_late_reason_required");
    expect(late.body["dueOn"]).toBe("2026-06-11");
    await h.ok("safetyCaseSubmission.update", {
      as: "pvo",
      params: { id: toMah },
      body: { late_reason: "The rep's report reached the safety inbox a day late" },
    });
    await h.ok("safetyCaseSubmission.submit", { as: "pvo", params: { id: toMah } });
    expect((await h.get("SafetyCaseSubmission", toMah))["submitted_late"]).toBe(true);
    expect(
      (
        await h.refused("safetyCaseSubmission.update", {
          as: "pvo",
          params: { id: toMah },
          body: { submitted_on: "2026-06-11" },
        })
      ).error,
    ).toBe("pv_submission_locked");
    await h.ok("safetyCaseSubmission.update", {
      as: "pvo",
      params: { id: toMah },
      body: { acknowledgement_reference: "MAH-ACK-77" },
    });

    expect(
      (await h.refused("safetyCase.record_submission", { as: "pvo", params: { id: caseId } }))
        .error,
    ).toBe("pv_submissions_outstanding");
    await h.ok("safetyCaseSubmission.update", {
      as: "pvo",
      params: { id: toSfda },
      body: { submitted_on: "2026-06-15" },
    });
    await h.ok("safetyCaseSubmission.submit", { as: "pvo", params: { id: toSfda } });
    expect((await h.get("SafetyCaseSubmission", toSfda))["submitted_late"]).toBe(false);
    await h.ok("safetyCase.record_submission", { as: "pvo", params: { id: caseId } });

    // Reopened only for a significant follow-up no submission carries yet; its report has its own clock.
    expect(
      (await h.refused("safetyCase.reopen", { as: "pvo", params: { id: caseId } })).error,
    ).toBe("pv_reopen_needs_follow_up");
    const fu = id(
      await h.ok("safetyCaseFollowUp.create", {
        as: "rep",
        body: {
          case_id: caseId,
          received_on: "2026-06-14",
          significant: true,
          information: "Admitted overnight",
        },
      }),
    );
    await h.ok("safetyCase.reopen", { as: "pvo", params: { id: caseId } });
    const followUpReport = id(
      await h.ok("safetyCaseSubmission.create", {
        as: "pvo",
        body: { case_id: caseId, follow_up_id: fu, recipient_kind: "authority", authority: "sfda" },
      }),
    );
    expect(await h.get("SafetyCaseSubmission", followUpReport)).toMatchObject({
      clock_start_on: "2026-06-14",
      due_on: "2026-06-29",
    });
  });

  it("recomputes a due submission's deadline when the case's seriousness changes", async () => {
    const h = harness();
    const { product, lot } = await catalogue(h);
    const caseId = await seriousCase(h, product, lot, {
      hospitalisation: false,
      expectedness: "expected",
    });
    const sub = id(
      await h.ok("safetyCaseSubmission.create", {
        as: "pvo",
        body: { case_id: caseId, recipient_kind: "authority", authority: "sfda" },
      }),
    );
    expect((await h.get("SafetyCaseSubmission", sub))["due_on"]).toBe("2026-09-08");
    await h.ok("safetyCase.update", {
      as: "pvo",
      params: { id: caseId },
      body: { life_threatening: true },
    });
    expect((await h.get("SafetyCaseSubmission", sub))["due_on"]).toBe("2026-06-25");
  });
});

describe("a quality complaint", () => {
  it("raises a draft recall of its batch through the distribution pack's recall flow", async () => {
    const h = harness();
    const { product, lot } = await catalogue(h);
    const caseId = id(
      await h.ok("safetyCase.create", {
        as: "clerk",
        body: {
          case_kind: "quality_complaint",
          day_zero: "2026-06-15",
          country_of_occurrence: "SA",
          reporter_qualification: "pharmacist",
          pharma_product_id: product,
          pharma_lot_id: lot,
          event_description: "Capsules in blister are discoloured",
        },
      }),
    );
    // SFDA product quality: within one day.
    const sub = id(
      await h.ok("safetyCaseSubmission.create", {
        as: "pvo",
        body: { case_id: caseId, recipient_kind: "authority", authority: "sfda" },
      }),
    );
    expect((await h.get("SafetyCaseSubmission", sub))["due_on"]).toBe("2026-06-16");
    // A quality decision is the qualified person's.
    expect(
      (
        await h.call("safetyCase.update", {
          as: "pvo",
          params: { id: caseId },
          body: { quality_assessment: "recall_required" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.refused("safetyCase.update", {
          as: "qp",
          params: { id: caseId },
          body: { quality_assessment: "recall_required" },
        })
      ).error,
    ).toBe("pv_recall_class_required");
    await h.ok("safetyCase.update", {
      as: "qp",
      params: { id: caseId },
      body: { quality_assessment: "recall_required", proposed_recall_class: "class_ii" },
    });
    const recallId = String((await h.get("SafetyCase", caseId))["recall_id"]);
    const recall = await h.get("Recall", recallId);
    expect(recall).toMatchObject({ state: "draft", recall_class: "class_ii" });
    expect(String(recall["reason"])).not.toContain("discoloured");
    const links = await h.store.listPage(TENANT, "RecallLot", {
      limit: 10,
      cursor: null,
      sort: [],
      filters: [{ field: "recall_id", op: "eq", value: recallId }],
    });
    expect(links.records.map((r) => r["pharma_lot_id"])).toEqual([lot]);
    // The recall's own flow carries on unchanged: a qualified person initiates it and the batch is recalled.
    await h.ok("recall.initiate", { as: "qp", params: { id: recallId } });
    expect((await h.get("PharmaLot", lot))["qa_status"]).toBe("recalled");
    expect(
      (
        await h.refused("safetyCase.update", {
          as: "qp",
          params: { id: caseId },
          body: { quality_assessment: "no_defect" },
        })
      ).error,
    ).toBe("pv_recall_already_raised");
  });
});

describe("the E2B(R3) export", () => {
  it("serves a masked-patient ICSR to the officer and refuses a role that may not read the personal data", async () => {
    const h = harness();
    const { product, lot } = await catalogue(h);
    const caseId = await seriousCase(h, product, lot, {
      patient_age_group: "adult",
      narrative: "Urticaria <2h> & resolved",
    });
    const sub = id(
      await h.ok("safetyCaseSubmission.create", {
        as: "pvo",
        body: {
          case_id: caseId,
          recipient_kind: "authority",
          authority: "sfda",
          recipient_identifier: "SFDA-NPC",
          sender_identifier: "DIST-01",
        },
      }),
    );
    const out = await h.call(PV_ICSR_OPERATION_ID, { as: "pvo", params: { id: sub } });
    if (out.kind !== "bytes") throw new Error(JSON.stringify(out));
    expect(out.headers?.["content-type"]).toContain("application/xml");
    const xml = new TextDecoder().decode(out.bodyBytes);
    expect(xml).toContain('<name nullFlavor="MSK"/>');
    expect(xml).toContain('<administrativeGenderCode code="2" codeSystem="1.0.5218"/>');
    expect(xml).toContain("<lotNumberText>A123</lotNumberText>");
    expect(xml).toContain('<id extension="SFDA-123" root="2.16.840.1.113883.3.989.2.1.3.4"/>');
    expect(xml).toContain(
      'displayName="requiresInpatientHospitalization"/>\n<value xsi:type="BL" value="true"/>',
    );
    expect(xml).toContain("Urticaria &lt;2h&gt; &amp; resolved");
    expect(xml).toContain('<id extension="SFDA-NPC" root="2.16.840.1.113883.3.989.2.1.3.12"/>');
    expect(xml).toContain('<code code="2" codeSystem="2.16.840.1.113883.3.989.2.1.1.6"/>');

    const ra = await h.call(PV_ICSR_OPERATION_ID, { as: "ra", params: { id: sub } });
    expect(
      ra.kind === "json" ? [ra.status, (ra.body as Record<string, unknown>)["error"]] : ra.kind,
    ).toEqual([403, "pv_export_needs_full_read"]);
  });
});
