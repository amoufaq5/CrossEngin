import type { AuditLogEntry } from "@crossengin/auth";
import { pepperRingOf } from "@crossengin/crypto";
import { dataSubjectIdentifiers } from "@crossengin/kernel/manifest";
import {
  DEFAULT_SUBJECT_ACCESS_CEILING,
  type SubjectAccessRequestStore,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { loadBuiltinPack } from "./manifest-source.js";
import {
  buildSubjectAccessOptions,
  SUBJECT_ACCESS_EXPORTED_OPERATION,
} from "./subject-access-recorder.js";

const PEPPER = pepperRingOf("pepper-for-the-subject-access-test-0123456789");
const TENANT_A = "01890a5d-ac96-774b-bcce-b302099a8057";
const TENANT_B = "01890a5d-ac96-774b-bcce-b302099a8058";
const ACTOR = "01890a5d-ac96-774b-bcce-b302099a80aa";

function wired(emitted: AuditLogEntry[]) {
  return buildSubjectAccessOptions({
    roles: ["erp_admin"],
    ceiling: null,
    pepper: PEPPER,
    emit: async (entry) => {
      emitted.push(entry);
    },
  });
}

describe("buildSubjectAccessOptions", () => {
  it("defaults the ceiling and carries the grant", () => {
    const o = wired([]);
    expect(o.ceiling).toBe(DEFAULT_SUBJECT_ACCESS_CEILING);
    expect([...o.roles]).toEqual(["erp_admin"]);
  });

  it("digests an identifier per tenant, keyed, and stably", () => {
    const o = wired([]);
    const a = o.digestIdentifier(TENANT_A, "Employee", "work_email", "alice@example.test");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(o.digestIdentifier(TENANT_A, "Employee", "work_email", "alice@example.test")).toBe(a);
    expect(o.digestIdentifier(TENANT_B, "Employee", "work_email", "alice@example.test")).not.toBe(
      a,
    );
    expect(o.digestIdentifier(TENANT_A, "Contact", "email", "alice@example.test")).not.toBe(a);
    const otherPepper = buildSubjectAccessOptions({
      roles: [],
      ceiling: null,
      pepper: pepperRingOf("another-pepper-for-the-subject-test-9876543210"),
      emit: async () => {},
    });
    expect(
      otherPepper.digestIdentifier(TENANT_A, "Employee", "work_email", "alice@example.test"),
    ).not.toBe(a);
  });

  it("records the digest, its key version and the counts, attributed to the person, and never the value", async () => {
    const emitted: AuditLogEntry[] = [];
    const o = wired(emitted);
    const digest = o.digestIdentifier(TENANT_A, "Employee", "work_email", "alice@example.test");
    await o.record({
      tenantId: TENANT_A,
      at: "2026-12-12T10:00:00.000Z",
      actorUserId: ACTOR,
      entity: "Employee",
      field: "work_email",
      identifierDigest: digest,
      recordCount: 3,
      complete: true,
      sections: [{ entity: "Employee", relation: "subject", records: 1 }],
    });
    expect(emitted).toHaveLength(1);
    const entry = emitted[0];
    expect(entry?.operation).toBe(SUBJECT_ACCESS_EXPORTED_OPERATION);
    expect(entry?.tenantId).toBe(TENANT_A);
    expect(entry?.actor.userId).toBe(ACTOR);
    expect(entry?.after).toMatchObject({
      field: "work_email",
      identifierDigest: digest,
      digestKeyVersion: PEPPER.version,
      recordCount: 3,
    });
    expect(JSON.stringify(entry)).not.toContain("alice");
  });
});

describe("the request wiring (ADR-0595)", () => {
  // Never called here: the wiring only carries it through.
  const store = {} as SubjectAccessRequestStore;

  it("digests under the current version, refuses a version the ring does not hold, and checks a retired one under its own key", () => {
    const current = pepperRingOf("pepper-for-the-subject-access-test-0123456789");
    const o = buildSubjectAccessOptions({
      roles: ["dpo"],
      ceiling: null,
      pepper: current,
      emit: async () => {},
      requests: { store, warningDays: 7 },
    });
    const r = o.requests!;
    expect(r.digestKeyVersion).toBe(current.version);
    const d = r.digestIdentifierAt(
      current.version,
      TENANT_A,
      "Employee",
      "work_email",
      "alice@example.test",
    );
    expect(d).toBe(o.digestIdentifier(TENANT_A, "Employee", "work_email", "alice@example.test"));
    expect(
      r.digestIdentifierAt(current.version + 5, TENANT_A, "Employee", "work_email", "x"),
    ).toBeNull();
  });

  it("records each act as an audit row naming the request and never the identifier", async () => {
    const emitted: AuditLogEntry[] = [];
    const o = buildSubjectAccessOptions({
      roles: ["dpo"],
      ceiling: null,
      pepper: PEPPER,
      emit: async (e) => {
        emitted.push(e);
      },
      requests: { store, warningDays: 7 },
    });
    await o.requests!.recordAct({
      tenantId: TENANT_A,
      at: "2026-12-12T10:00:00.000Z",
      actorUserId: ACTOR,
      requestId: "sar_test00000001",
      act: "verified",
      legalBasis: "gdpr_article_15",
      status: "verified",
      deadlineAt: "2027-01-12T23:59:59.999Z",
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.operation).toBe("subject_access.request_verified");
    expect(emitted[0]?.entityId).toBe("sar_test00000001");
    expect(emitted[0]?.actor.userId).toBe(ACTOR);
  });
});

describe("the shipped packs' data-subject identifiers (ADR-0488)", () => {
  it("are exactly the person-record identifiers, conservatively chosen, and every pack validates", async () => {
    const census: Record<string, string[]> = {};
    for (const pack of [
      "erp-core",
      "erp-healthcare",
      "erp-government",
      "erp-education",
      "erp-retail",
      "erp-grocery",
      "erp-construction",
    ]) {
      const manifest = await loadBuiltinPack(pack);
      census[pack] = dataSubjectIdentifiers(manifest).map((i) => `${i.entity}.${i.field}`);
    }
    // `Candidate.email` since ADR-0564: a candidate is a record about a person, found by the address they applied with.
    const core = [
      "Contact.email",
      "Employee.work_email",
      "Employee.personal_email",
      "Employee.national_id",
      "Lead.email",
      "Candidate.email",
    ];
    expect(census["erp-core"]).toEqual(core);
    expect(census["erp-healthcare"]).toEqual([...core, "Patient.mrn", "Patient.email"]);
    expect(census["erp-government"]).toEqual([
      ...core,
      "Citizen.national_id",
      "Citizen.contact_email",
    ]);
    expect(census["erp-education"]).toEqual([...core, "Student.student_email"]);
    // An order's customer email, a supplier's and a subcontractor's contact are mentions of a person
    // or a company's address, not a record *about* a person, so none is an identifier.
    expect(census["erp-retail"]).toEqual(core);
    expect(census["erp-grocery"]).toEqual(core);
    expect(census["erp-construction"]).toEqual(core);
  });
});
