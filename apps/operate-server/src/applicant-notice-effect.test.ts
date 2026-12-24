import type { PgConnection } from "@crossengin/kernel-pg";
import {
  recruitingEffects,
  resolveManifestScopedEffects,
  runWriteEffects,
  type EntityStore,
  type TenantSettings,
  type WriteEffectInput,
} from "@crossengin/operate-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { applicantNoticeEffect, planApplicantNotice } from "./applicant-notice-effect.js";
import { APPLICANT_NOTICE_TEMPLATES, parseDecision, parseInterview } from "./applicant-notices.js";
import type { DispatchInput } from "./notification-store.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const RECRUITER = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-21T09:00:00.000Z");
const FUTURE = "2026-12-24T10:00:00.000Z";

type Row = Record<string, unknown>;

function storeOf(rows: Record<string, Row>): EntityStore {
  return {
    get: async (_t: string, entity: string, id: string) => rows[`${entity}:${id}`] ?? null,
  } as unknown as EntityStore;
}

const OPENING: Row = { id: "rec_open1", title: "Warehouse supervisor" };
const APPLICATION: Row = {
  id: "rec_app1",
  candidate_id: "rec_cand1",
  opening_id: "rec_open1",
  source: "careers_page",
  stage: "screening",
};

function baseRows(extra: Record<string, Row> = {}): Record<string, Row> {
  return { "JobOpening:rec_open1": OPENING, "JobApplication:rec_app1": APPLICATION, ...extra };
}

function input(
  partial: Partial<WriteEffectInput> & Pick<WriteEffectInput, "operation" | "entity">,
  rows = baseRows(),
): WriteEffectInput {
  return {
    tenantId: TENANT,
    id: "rec_app1",
    before: null,
    after: {},
    store: storeOf(rows),
    ...partial,
  };
}

describe("planApplicantNotice: the acknowledgement", () => {
  it("is planned for an application the public intake writes from the careers page", async () => {
    const p = await planApplicantNotice(
      input({
        operation: "create",
        entity: "JobApplication",
        after: { ...APPLICATION, created_by: null },
      }),
      NOW,
    );
    expect(p?.templateId).toBe(APPLICANT_NOTICE_TEMPLATES.acknowledgement);
    expect(p?.candidateId).toBe("rec_cand1");
    expect(p?.correlationId).toContain("rec_app1:");
  });

  it("is not planned when a person typed the application in, or it came another way", async () => {
    expect(
      await planApplicantNotice(
        input({
          operation: "create",
          entity: "JobApplication",
          after: { ...APPLICATION, created_by: RECRUITER },
        }),
        NOW,
      ),
    ).toBeNull();
    expect(
      await planApplicantNotice(
        input({
          operation: "create",
          entity: "JobApplication",
          after: { ...APPLICATION, source: "referral", created_by: null },
        }),
        NOW,
      ),
    ).toBeNull();
  });
});

describe("planApplicantNotice: a decision", () => {
  const transition = (stage: string, actor: string | null, rows = baseRows()): WriteEffectInput =>
    input(
      {
        operation: "transition",
        entity: "JobApplication",
        before: APPLICATION,
        after: { ...APPLICATION, stage, updated_by: actor },
      },
      rows,
    );

  it("tells the applicant a person rejected the application", async () => {
    const p = await planApplicantNotice(transition("rejected", RECRUITER), NOW);
    expect(parseDecision(p?.correlationId ?? null)?.decision).toBe("not_selected");
  });

  it("tells them of an offer, and keys each decision kind once", async () => {
    const p = await planApplicantNotice(transition("offer", RECRUITER), NOW);
    expect(parseDecision(p?.correlationId ?? null)?.decision).toBe("offer");
    expect(p?.idempotencyKey).toBe(`${APPLICANT_NOTICE_TEMPLATES.decision}:rec_app1:offer`);
  });

  it("says they are kept until the day the pool's consent runs out — only when they are kept", async () => {
    const pooled = baseRows({
      "Candidate:rec_cand1": { pool_status: "pooled", pool_consent_expires_on: "2027-12-21" },
    });
    const p = await planApplicantNotice(transition("talent_pool", RECRUITER, pooled), NOW);
    expect(parseDecision(p?.correlationId ?? null)).toMatchObject({
      decision: "pooled",
      keptUntil: "2027-12-21",
    });
    const notKept = baseRows({ "Candidate:rec_cand1": { pool_status: "active" } });
    expect(
      parseDecision(
        (await planApplicantNotice(transition("talent_pool", RECRUITER, notKept), NOW))
          ?.correlationId ?? null,
      )?.decision,
    ).toBe("not_selected");
  });

  it("says nothing for the system writer, for hired, or for a stage it did not just enter", async () => {
    expect(await planApplicantNotice(transition("rejected", null), NOW)).toBeNull();
    expect(await planApplicantNotice(transition("hired", RECRUITER), NOW)).toBeNull();
    expect(
      await planApplicantNotice(
        input({
          operation: "transition",
          entity: "JobApplication",
          before: { ...APPLICATION, stage: "rejected" },
          after: { ...APPLICATION, stage: "rejected", updated_by: RECRUITER },
        }),
        NOW,
      ),
    ).toBeNull();
  });

  it("says nothing for an update: the intake's screening writes the stage by update, never by transition", async () => {
    expect(
      await planApplicantNotice(
        input({
          operation: "update",
          entity: "JobApplication",
          before: { ...APPLICATION, stage: "new" },
          after: { ...APPLICATION, stage: "talent_pool", updated_by: null },
        }),
        NOW,
      ),
    ).toBeNull();
  });
});

describe("planApplicantNotice: an interview", () => {
  const SCHEDULED: Row = {
    application_id: "rec_app1",
    interview_at: FUTURE,
    interview_mode: "in_person",
    interview_status: "scheduled",
    notes: "secret",
  };
  const iv = (
    partial: Partial<WriteEffectInput> & Pick<WriteEffectInput, "operation">,
  ): WriteEffectInput => input({ entity: "Interview", id: "rec_int1", ...partial });

  it("invites for a future interview a person schedules", async () => {
    const p = await planApplicantNotice(
      iv({ operation: "create", after: { ...SCHEDULED, created_by: RECRUITER } }),
      NOW,
    );
    expect(parseInterview(p?.correlationId ?? null)).toMatchObject({
      stage: "invited",
      mode: "in_person",
    });
    expect(p?.correlationId).not.toContain("secret");
  });

  it("tells of a new time, once per time, and of a cancellation or a delete", async () => {
    const moved = await planApplicantNotice(
      iv({
        operation: "update",
        before: SCHEDULED,
        after: { ...SCHEDULED, interview_at: "2026-12-25T11:00:00.000Z", updated_by: RECRUITER },
      }),
      NOW,
    );
    expect(parseInterview(moved?.correlationId ?? null)?.stage).toBe("moved");
    expect(moved?.idempotencyKey).toContain(
      `moved:${Date.parse("2026-12-25T11:00:00.000Z").toString()}`,
    );
    const cancelled = await planApplicantNotice(
      iv({
        operation: "update",
        before: SCHEDULED,
        after: { ...SCHEDULED, interview_status: "cancelled", updated_by: RECRUITER },
      }),
      NOW,
    );
    expect(parseInterview(cancelled?.correlationId ?? null)?.stage).toBe("cancelled");
    const deleted = await planApplicantNotice(
      iv({ operation: "delete", before: SCHEDULED, after: SCHEDULED }),
      NOW,
    );
    expect(parseInterview(deleted?.correlationId ?? null)?.stage).toBe("cancelled");
  });

  it("invites again, under a new key, when a cancelled interview is booked again", async () => {
    const cancelled = { ...SCHEDULED, interview_status: "cancelled" };
    const p = await planApplicantNotice(
      iv({
        operation: "update",
        before: cancelled,
        after: { ...SCHEDULED, updated_by: RECRUITER },
      }),
      NOW,
    );
    expect(parseInterview(p?.correlationId ?? null)?.stage).toBe("invited");
    expect(p?.idempotencyKey).toBe(
      `${APPLICANT_NOTICE_TEMPLATES.interview}:rec_int1:invited:${Date.parse(FUTURE).toString()}`,
    );
  });

  it("says nothing of a past interview, a note change, or a recorded outcome", async () => {
    expect(
      await planApplicantNotice(
        iv({
          operation: "create",
          after: { ...SCHEDULED, interview_at: "2026-12-01T10:00:00.000Z", created_by: RECRUITER },
        }),
        NOW,
      ),
    ).toBeNull();
    expect(
      await planApplicantNotice(
        iv({
          operation: "update",
          before: SCHEDULED,
          after: { ...SCHEDULED, notes: "other", updated_by: RECRUITER },
        }),
        NOW,
      ),
    ).toBeNull();
    expect(
      await planApplicantNotice(
        iv({
          operation: "update",
          before: SCHEDULED,
          after: { ...SCHEDULED, interview_status: "completed", updated_by: RECRUITER },
        }),
        NOW,
      ),
    ).toBeNull();
  });

  it("tells of a changed place once per place, and never of a place changed with the time as two (ADR-0573)", async () => {
    const VIDEO: Row = { ...SCHEDULED, interview_mode: "video" };
    const linked = await planApplicantNotice(
      iv({
        operation: "update",
        before: VIDEO,
        after: { ...VIDEO, meeting_link: "https://meet.example.com/a", updated_by: RECRUITER },
      }),
      NOW,
    );
    expect(parseInterview(linked?.correlationId ?? null)).toMatchObject({
      stage: "updated",
      mode: "video",
    });
    expect(linked?.idempotencyKey).toMatch(/:rec_int1:updated:[0-9a-f]{16}$/);
    const relinked = await planApplicantNotice(
      iv({
        operation: "update",
        before: { ...VIDEO, meeting_link: "https://meet.example.com/a" },
        after: { ...VIDEO, meeting_link: "https://meet.example.com/b", updated_by: RECRUITER },
      }),
      NOW,
    );
    expect(relinked?.idempotencyKey).not.toBe(linked?.idempotencyKey);
    // The link itself never enters the correlation id: the drain reads it from the record when it sends.
    expect(linked?.correlationId).not.toContain("meet.example.com");
    const both = await planApplicantNotice(
      iv({
        operation: "update",
        before: VIDEO,
        after: {
          ...VIDEO,
          interview_at: "2026-12-25T11:00:00.000Z",
          meeting_link: "https://meet.example.com/a",
          updated_by: RECRUITER,
        },
      }),
      NOW,
    );
    expect(parseInterview(both?.correlationId ?? null)?.stage).toBe("moved");
    const same = await planApplicantNotice(
      iv({
        operation: "update",
        before: { ...VIDEO, meeting_link: "https://x.example/a" },
        after: { ...VIDEO, meeting_link: " https://x.example/a ", updated_by: RECRUITER },
      }),
      NOW,
    );
    expect(same).toBeNull();
  });

  it("says nothing for an application that did not come through the careers page", async () => {
    const rows = baseRows({ "JobApplication:rec_app1": { ...APPLICATION, source: "agency" } });
    expect(
      await planApplicantNotice(
        input(
          {
            entity: "Interview",
            id: "rec_int1",
            operation: "create",
            after: { ...SCHEDULED, created_by: RECRUITER },
          },
          rows,
        ),
        NOW,
      ),
    ).toBeNull();
  });
});

describe("a rejection that cancels booked interviews (ADR-0573)", () => {
  it("is one decision naming the cancelled interviews, and no cancellation of its own", async () => {
    const interviews: Row[] = [
      {
        id: "rec_int1",
        application_id: "rec_app1",
        interview_at: FUTURE,
        interview_status: "scheduled",
        interview_mode: "video",
      },
      {
        id: "rec_int2",
        application_id: "rec_app1",
        interview_at: "2026-12-01T10:00:00.000Z",
        interview_status: "scheduled",
        interview_mode: "video",
      },
    ];
    const updates: Array<{ entity: string; id: string; patch: Row }> = [];
    const store = {
      get: async (_t: string, entity: string, id: string) => baseRows()[`${entity}:${id}`] ?? null,
      listPage: async (_t: string, entity: string) => ({
        records: entity === "Interview" ? interviews : [],
        nextCursor: null,
      }),
      update: async (_t: string, entity: string, id: string, patch: Row) => {
        updates.push({ entity, id, patch });
        return { id, ...patch };
      },
    } as unknown as EntityStore;
    const write: WriteEffectInput = {
      tenantId: TENANT,
      id: "rec_app1",
      operation: "transition",
      entity: "JobApplication",
      before: APPLICATION,
      after: { ...APPLICATION, stage: "rejected", updated_by: RECRUITER },
      store,
    };
    await runWriteEffects(recruitingEffects({ clock: { now: () => NOW } }), write);
    expect(updates).toEqual([
      {
        entity: "Interview",
        id: "rec_int1",
        patch: { interview_status: "cancelled", updated_by: RECRUITER },
      },
    ]);
    const p = await planApplicantNotice(write, NOW);
    expect(parseDecision(p?.correlationId ?? null)).toMatchObject({
      decision: "not_selected",
      interviewsCancelled: 1,
    });
    // The key is the decision's own, so the same decision told again is still told once.
    expect(p?.idempotencyKey).toBe(`${APPLICANT_NOTICE_TEMPLATES.decision}:rec_app1:not_selected`);
  });
});

describe("applicantNoticeEffect", () => {
  const manifest = buildErpCorePack();

  function harness(settings: TenantSettings, tx: PgConnection | undefined) {
    const within: DispatchInput[] = [];
    const outside: DispatchInput[] = [];
    const settingsReads: string[] = [];
    const [effect] = resolveManifestScopedEffects(
      [
        applicantNoticeEffect({
          notices: {
            recordWithin: async (_tx, d) => {
              within.push(d);
              return true;
            },
            record: async (d) => {
              outside.push(d);
              return true;
            },
          },
          settingsWithin: async () => {
            settingsReads.push("within");
            return settings;
          },
          settings: async () => {
            settingsReads.push("pool");
            return settings;
          },
          currentTransaction: () => tx,
          clock: () => NOW,
        }),
      ],
      manifest,
    );
    if (effect === undefined) throw new Error("the effect resolved to nothing for erp-core");
    return { effect, within, outside, settingsReads };
  }

  const create = input({
    operation: "create",
    entity: "JobApplication",
    after: { ...APPLICATION, created_by: null },
  });
  const TX = {} as PgConnection;

  it("records on the held transaction and reads the settings there, never on the pool", async () => {
    const h = harness(
      { recruiting: { applicantEmails: true }, defaults: { locale: "ar-AE" } } as TenantSettings,
      TX,
    );
    await h.effect(create);
    expect(h.within).toHaveLength(1);
    expect(h.outside).toHaveLength(0);
    expect(h.settingsReads).toEqual(["within"]);
    expect(h.within[0]?.locale).toBe("ar");
    expect(h.within[0]?.channel).toBe("email");
  });

  it("records nothing while the company has not turned applicant emails on", async () => {
    const off = harness({ recruiting: { careersPage: true } } as TenantSettings, TX);
    await off.effect(create);
    expect(off.within).toHaveLength(0);
  });

  it("reads nothing at all for a write that plans no message", async () => {
    const h = harness({ recruiting: { applicantEmails: true } } as TenantSettings, TX);
    await h.effect(input({ operation: "update", entity: "Candidate", id: "rec_cand1", after: {} }));
    expect(h.settingsReads).toEqual([]);
  });

  it("is not served for a manifest without recruiting", () => {
    const scoped = applicantNoticeEffect({
      notices: { recordWithin: async () => true, record: async () => true },
      settingsWithin: async () => ({}) as TenantSettings,
      settings: async () => ({}) as TenantSettings,
      currentTransaction: () => undefined,
    });
    expect(
      resolveManifestScopedEffects([scoped], {
        ...manifest,
        entities: (manifest.entities ?? []).filter((e) => e.name !== "Interview"),
      }),
    ).toEqual([]);
  });
});
