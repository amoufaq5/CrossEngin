import type { EntityRecord, EntityStore, ListQuery } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import {
  cardReferenceSurveyCommand,
  parseCardReferenceSurveyArgs,
  refundedReferenceReuses,
  surveyTenantCardReferences,
  type CardReferenceSurveyReport,
} from "./card-reference-survey.js";

const TENANT = "00000000-0000-4000-8000-000000000001";

function pay(over: Record<string, unknown>): EntityRecord {
  return {
    direction: "inbound",
    method: "card",
    amount: "120.000",
    currency: "USD",
    created_at: "2026-03-01T00:00:00.000Z",
    ...over,
  } as EntityRecord;
}

/** A read-only store over a fixed list: every write would throw, so the survey cannot write. */
function readOnlyStore(rows: readonly EntityRecord[], pageSize = 2): Pick<EntityStore, "listPage"> {
  return {
    async listPage(_t: string, entity: string, q: ListQuery) {
      expect(entity).toBe("Payment");
      const matching = rows.filter((r) =>
        q.filters.every(
          (f) =>
            (f as { field: string; value: unknown }).value === r[(f as { field: string }).field],
        ),
      );
      const start = q.cursor === null ? 0 : Number(q.cursor);
      const limit = Math.min(q.limit, pageSize);
      const slice = matching.slice(start, start + limit);
      return {
        records: slice,
        nextCursor: start + limit < matching.length ? String(start + limit) : null,
      };
    },
  };
}

describe("card-reference-survey (ADR-0649)", () => {
  const refunded = pay({ id: "p_ref", reference: "ch_1", state: "refunded" });

  it("finds a live payment on a refunded card payment's reference in the same direction, and nothing else", () => {
    const found = refundedReferenceReuses(refunded, [
      refunded,
      pay({ id: "p_again", reference: "ch_1", state: "completed" }),
      pay({ id: "p_draft", reference: " ch_1 ", state: "draft", method: "bank_transfer" }),
      pay({ id: "p_failed", reference: "ch_1", state: "failed" }),
      pay({ id: "p_out", reference: "ch_1", state: "completed", direction: "outbound" }),
      pay({ id: "p_other", reference: "ch_2", state: "completed" }),
      pay({ id: "p_ref2", reference: "ch_1", state: "refunded" }),
    ]);
    expect(found.map((f) => [f.paymentId, f.state])).toEqual([
      ["p_again", "completed"],
      ["p_draft", "draft"],
    ]);
    expect(found[0]).toMatchObject({
      refundedPaymentId: "p_ref",
      reference: "ch_1",
      amount: "120.000",
    });
  });

  it("leaves two bank transfers sharing remittance text alone, as the guard does", () => {
    const bank = pay({
      id: "b_ref",
      reference: "INV-1",
      state: "refunded",
      method: "bank_transfer",
    });
    expect(
      refundedReferenceReuses(bank, [
        pay({ id: "b2", reference: "INV-1", state: "completed", method: "bank_transfer" }),
      ]),
    ).toEqual([]);
    expect(
      refundedReferenceReuses(bank, [
        pay({ id: "c2", reference: "INV-1", state: "completed", method: "card" }),
      ]),
    ).toHaveLength(1);
  });

  it("reads every page of refunded payments and says when the ceiling stopped it", async () => {
    const rows = [
      refunded,
      pay({ id: "p_ref_b", reference: "ch_b", state: "refunded" }),
      pay({ id: "p_ref_c", reference: "ch_c", state: "refunded" }),
      pay({ id: "p_again", reference: "ch_1", state: "completed" }),
      pay({ id: "p_c", reference: "ch_c", state: "pending" }),
    ];
    const full = await surveyTenantCardReferences(readOnlyStore(rows), TENANT);
    expect(full).toMatchObject({ refundedPaymentsRead: 3, complete: true });
    expect(full.findings.map((f) => f.paymentId)).toEqual(["p_again", "p_c"]);
    const cut = await surveyTenantCardReferences(readOnlyStore(rows), TENANT, 2);
    expect(cut).toMatchObject({ refundedPaymentsRead: 2, complete: false });
  });

  it("requires the store and the scope, and exits 1 on a finding and 0 when clean", async () => {
    expect(() => parseCardReferenceSurveyArgs(["--pack", "erp-core", "--all-tenants"])).toThrow(
      /--store/,
    );
    expect(() => parseCardReferenceSurveyArgs(["--pack", "erp-core", "--store", "pg"])).toThrow(
      /--tenant/,
    );
    expect(() =>
      parseCardReferenceSurveyArgs(["--pack", "erp-core", "--store", "pg", "--tenant", "x"]),
    ).toThrow(/invalid --tenant/);
    const out: string[] = [];
    const report = (findings: number): CardReferenceSurveyReport => ({
      store: "pg",
      refusal: null,
      tenants: [
        {
          tenantId: TENANT,
          refusal: null,
          refundedPaymentsRead: 1,
          complete: true,
          referencesTooBusy: [],
          findings:
            findings === 0
              ? []
              : refundedReferenceReuses(refunded, [
                  pay({ id: "p2", reference: "ch_1", state: "completed" }),
                ]),
        },
      ],
      ok: findings === 0,
    });
    const argv = ["--pack", "erp-core", "--store", "pg", "--tenant", TENANT];
    const deps = (n: number) => ({
      run: async () => report(n),
      stdout: (t: string) => out.push(t),
      stderr: () => {},
    });
    expect(await cardReferenceSurveyCommand(argv, deps(1))).toBe(1);
    expect(out.join("")).toContain(
      "payment p2 (completed, card, 120.000 USD) carries reference ch_1 of refunded payment p_ref",
    );
    expect(await cardReferenceSurveyCommand(argv, deps(0))).toBe(0);
    expect(await cardReferenceSurveyCommand(["--bogus"], deps(0))).toBe(2);
  });
});
