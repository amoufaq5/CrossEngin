import { dataSubjectEdges } from "@crossengin/kernel/manifest";
import type { SubjectAccessSection } from "@crossengin/operate-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import {
  APPLICANT_NOTICE_TEMPLATES,
  decisionCorrelation,
  interviewCorrelation,
} from "./applicant-notices.js";
import {
  buildSubjectAccessSupplements,
  ownRecordIds,
  SUBJECT_ACCESS_SUPPLEMENT_ITEM_CAP,
  type ApplicantDispatch,
  type DeliveryAttempt,
  type DiscussionChannel,
  type DiscussionMessage,
  type SubjectAccessSupplementReads,
  type SupplementRead,
} from "./subject-access-supplements.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const AUTHOR = "22222222-2222-4222-8222-222222222222";

function section(
  entity: string,
  relation: SubjectAccessSection["relation"],
  ids: readonly string[],
): SubjectAccessSection {
  return {
    entity,
    relation,
    via: { field: "x", target: null },
    complete: true,
    containsOtherDataSubjects: false,
    records: ids.map((id) => ({ id })),
  };
}

const SECTIONS: readonly SubjectAccessSection[] = [
  section("Candidate", "subject", ["cand_1"]),
  section("JobApplication", "owned", ["app_1"]),
  section("Interview", "owned", ["int_1"]),
  // Another person's record that names the subject: never followed.
  section("Employee", "references", ["emp_9"]),
];

function dispatch(
  id: string,
  templateId: string,
  correlationId: string,
  extra: Partial<ApplicantDispatch> = {},
): ApplicantDispatch {
  return {
    id,
    dispatchId: `disp_${id}`,
    templateId,
    locale: "en",
    channel: "email",
    correlationId,
    candidateId: "cand_1",
    status: "completed",
    queuedAt: "2026-12-21T09:00:00.000Z",
    completedAt: "2026-12-21T09:00:05.000Z",
    ...extra,
  };
}

function reads(input: {
  readonly dispatches?: readonly ApplicantDispatch[];
  readonly attempts?: readonly DeliveryAttempt[];
  readonly channels?: readonly DiscussionChannel[];
  readonly messages?: readonly DiscussionMessage[];
  readonly unreadableMessages?: number;
  readonly calls?: string[];
}): SubjectAccessSupplementReads {
  const ok = <T>(rows: readonly T[], unreadable = 0): SupplementRead<T> => ({ rows, unreadable });
  return {
    applicantDispatches: async (_t, candidateIds, limit) => {
      input.calls?.push(`dispatches:${candidateIds.join(",")}`);
      return ok(
        (input.dispatches ?? [])
          .filter((d) => candidateIds.includes(d.candidateId))
          .slice(0, limit),
      );
    },
    deliveryAttempts: async (_t, ids) =>
      ok((input.attempts ?? []).filter((a) => ids.includes(a.dispatchId))),
    discussionChannels: async (_t, entity, ids) => {
      input.calls?.push(`channels:${entity}:${ids.join(",")}`);
      return ok(
        (input.channels ?? []).filter((c) => c.recordEntity === entity && ids.includes(c.recordId)),
      );
    },
    discussionMessages: async (_t, ids, limit) =>
      ok(
        (input.messages ?? []).filter((m) => ids.includes(m.channelId)).slice(0, limit),
        input.unreadableMessages ?? 0,
      ),
  };
}

const RENDER = { companyName: async () => "Acme Trading", timeZone: async () => "Asia/Dubai" };

describe("the subject's own records", () => {
  it("are the subject and owned sections, never a reference", () => {
    expect(Object.fromEntries(ownRecordIds(SECTIONS))).toEqual({
      Candidate: ["cand_1"],
      JobApplication: ["app_1"],
      Interview: ["int_1"],
    });
  });

  it("reach an applicant's applications and interviews on ERP Core, as owned edges (ADR-0573)", () => {
    const owned = dataSubjectEdges(buildErpCorePack())
      .filter((e) => e.kind === "owned")
      .map((e) => `${e.entity}.${e.field} -> ${e.target}`);
    expect(owned).toContain("JobApplication.candidate_id -> Candidate");
    expect(owned).toContain("Interview.application_id -> JobApplication");
  });
});

describe("applicant messages", () => {
  it("renders each email as it was written, with its outcome, and never the withdrawal link", async () => {
    const source = buildSubjectAccessSupplements({
      reads: reads({
        dispatches: [
          dispatch(
            "d1",
            APPLICANT_NOTICE_TEMPLATES.interview,
            interviewCorrelation({
              interviewId: "int_1",
              stage: "invited",
              mode: "video",
              at: "2026-12-24T10:00:00.000Z",
              openingTitle: "Clerk",
            }),
          ),
          dispatch(
            "d2",
            APPLICANT_NOTICE_TEMPLATES.decision,
            decisionCorrelation({
              applicationId: "app_1",
              decision: "not_selected",
              keptUntil: null,
              openingTitle: "Clerk",
              interviewsCancelled: 1,
            }),
            { status: "failed" },
          ),
        ],
        attempts: [
          {
            dispatchId: "d1",
            attemptNumber: 1,
            outcome: "delivered",
            errorCode: null,
            sentAt: "2026-12-21T09:00:04.000Z",
          },
          { dispatchId: "d2", attemptNumber: 1, outcome: "failed", errorCode: "x", sentAt: null },
          {
            dispatchId: "d2",
            attemptNumber: 2,
            outcome: "dropped",
            errorCode: "applicant_anonymised",
            sentAt: null,
          },
        ],
      }),
      render: RENDER,
      chat: false,
    });
    const out = await source({ tenantId: TENANT, sections: SECTIONS });
    expect(out).toHaveLength(1);
    const [messages] = out;
    expect(messages).toMatchObject({
      kind: "applicant_messages",
      complete: true,
      containsOtherDataSubjects: false,
    });
    expect(messages?.items[0]).toMatchObject({
      message: "interview",
      subject: "Interview invitation: Clerk",
      candidateId: "cand_1",
    });
    expect(String(messages?.items[0]?.["body"])).toContain("(Asia/Dubai)");
    expect(messages?.items[1]).toMatchObject({
      message: "decision",
      status: "failed",
      delivery: { outcome: "dropped", errorCode: "applicant_anonymised", attempts: 2 },
    });
    expect(String(messages?.items[1]?.["body"])).toContain("is cancelled");
    // The bearer link is never re-signed into an export: no withdrawal path and no token.
    expect(JSON.stringify(out)).not.toMatch(/\/withdraw|[?#&]t=/);
  });

  it("is absent without a candidate, and incomplete for an id it cannot read", async () => {
    const calls: string[] = [];
    const none = buildSubjectAccessSupplements({
      reads: reads({ calls }),
      render: RENDER,
      chat: false,
    });
    expect(
      await none({ tenantId: TENANT, sections: [section("Employee", "subject", ["emp_1"])] }),
    ).toEqual([]);
    expect(calls).toEqual([]);
    const unreadable = buildSubjectAccessSupplements({
      reads: reads({
        dispatches: [dispatch("d1", APPLICANT_NOTICE_TEMPLATES.decision, "garbage")],
      }),
      render: RENDER,
      chat: false,
    });
    const [m] = await unreadable({ tenantId: TENANT, sections: SECTIONS });
    expect(m?.complete).toBe(false);
    expect(m?.items[0]).toMatchObject({ subject: null, body: null });
  });

  it("stops at its cap and says so", async () => {
    const many = Array.from({ length: SUBJECT_ACCESS_SUPPLEMENT_ITEM_CAP + 5 }, (_, i) =>
      dispatch(
        `d${i.toString()}`,
        APPLICANT_NOTICE_TEMPLATES.decision,
        decisionCorrelation({
          applicationId: "app_1",
          decision: "offer",
          keptUntil: null,
          openingTitle: null,
        }),
      ),
    );
    const [m] = await buildSubjectAccessSupplements({
      reads: reads({ dispatches: many }),
      render: RENDER,
      chat: false,
    })({
      tenantId: TENANT,
      sections: SECTIONS,
    });
    expect(m?.items).toHaveLength(SUBJECT_ACCESS_SUPPLEMENT_ITEM_CAP);
    expect(m?.complete).toBe(false);
  });
});

describe("record discussions", () => {
  const channels: DiscussionChannel[] = [
    { id: "ch_1", recordEntity: "JobApplication", recordId: "app_1" },
    { id: "ch_9", recordEntity: "Employee", recordId: "emp_9" },
  ];
  const messages: DiscussionMessage[] = [
    {
      id: "m1",
      channelId: "ch_1",
      authorId: AUTHOR,
      body: "Strong portfolio",
      threadParentId: null,
      editedAt: null,
      deletedAt: null,
      createdAt: "2026-12-20T10:00:00.000Z",
    },
    {
      id: "m2",
      channelId: "ch_1",
      authorId: AUTHOR,
      body: null,
      threadParentId: "m1",
      editedAt: null,
      deletedAt: "2026-12-20T11:00:00.000Z",
      createdAt: "2026-12-20T10:30:00.000Z",
    },
    {
      id: "m9",
      channelId: "ch_9",
      authorId: AUTHOR,
      body: "about someone else",
      threadParentId: null,
      editedAt: null,
      deletedAt: null,
      createdAt: "2026-12-20T10:00:00.000Z",
    },
  ];

  it("carries what staff wrote on the subject's own records, flagged as others' data too", async () => {
    const calls: string[] = [];
    const out = await buildSubjectAccessSupplements({
      reads: reads({ channels, messages, calls }),
      render: RENDER,
      chat: true,
    })({
      tenantId: TENANT,
      sections: SECTIONS,
    });
    const discussions = out.find((s) => s.kind === "record_discussions");
    expect(discussions).toMatchObject({ complete: true, containsOtherDataSubjects: true });
    expect(discussions?.items).toEqual([
      expect.objectContaining({
        recordEntity: "JobApplication",
        recordId: "app_1",
        messageId: "m1",
        authorUserId: AUTHOR,
        body: "Strong portfolio",
      }),
      expect.objectContaining({ messageId: "m2", deleted: true, body: null, inReplyTo: "m1" }),
    ]);
    expect(JSON.stringify(out)).not.toContain("about someone else");
    expect(calls).not.toContain("channels:Employee:emp_9");
  });

  it("is not read where team chat is not mounted, and is incomplete over an unreadable row", async () => {
    const calls: string[] = [];
    await buildSubjectAccessSupplements({
      reads: reads({ channels, messages, calls }),
      render: RENDER,
      chat: false,
    })({
      tenantId: TENANT,
      sections: SECTIONS,
    });
    expect(calls.some((c) => c.startsWith("channels:"))).toBe(false);
    const out = await buildSubjectAccessSupplements({
      reads: reads({ channels, messages, unreadableMessages: 1 }),
      render: RENDER,
      chat: true,
    })({ tenantId: TENANT, sections: SECTIONS });
    expect(out.find((s) => s.kind === "record_discussions")?.complete).toBe(false);
  });
});
