import { afterEach, describe, expect, it, vi } from "vitest";

import { explainRefusal } from "./refusal-explain";
import {
  convertOpeningToPerEmployment,
  downloadEndOfServicePaymentFile,
  isSingleFormOpening,
  readOpeningPerEmployment,
  settlementPaymentFileAvailability,
} from "./payroll";
import { ApiError } from "./request-failure";

afterEach(() => {
  vi.unstubAllGlobals();
});

function refuse(status: number, error: string, detail: string): Response {
  return new Response(JSON.stringify({ error, detail }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("the opening year to date's two forms (ADR-0644, offered by ADR-0654)", () => {
  it("offers the conversion only for the single form", () => {
    expect(isSingleFormOpening({ taxYear: "2026-27", figures: { taxable_pay: 1000 } })).toBe(true);
    expect(
      isSingleFormOpening({
        taxYear: "2026-27",
        employments: [{ hireDate: "2026-05-01", figures: {} }],
      }),
    ).toBe(false);
    expect(isSingleFormOpening(null)).toBe(false);
    expect(isSingleFormOpening(undefined)).toBe(false);
    expect(isSingleFormOpening("{}")).toBe(false);
    expect(isSingleFormOpening({ taxYear: "2026-27", figures: [] })).toBe(false);
    expect(isSingleFormOpening({ taxYear: "2026-27", figures: {}, extra: 1 })).toBe(false);
  });

  it("reads the per-employment form back for what changed, and nothing else", () => {
    expect(
      readOpeningPerEmployment({
        taxYear: "2026-27",
        employments: [
          { hireDate: "2026-05-01", figures: { a: 1, b: 2 }, payrollId: "P-7" },
          { hireDate: "2026-09-01", figures: {} },
        ],
      }),
    ).toEqual({
      taxYear: "2026-27",
      employments: [
        { hireDate: "2026-05-01", payrollId: "P-7", figureCount: 2 },
        { hireDate: "2026-09-01", payrollId: null, figureCount: 0 },
      ],
    });
    expect(readOpeningPerEmployment({ taxYear: "2026-27", figures: {} })).toBeNull();
    expect(readOpeningPerEmployment(undefined)).toBeNull();
    expect(readOpeningPerEmployment({ taxYear: "x", employments: [{ figures: {} }] })).toBeNull();
  });
});

describe("the end-of-service payment file (ADR-0653, offered by ADR-0654)", () => {
  it("asks the settlement's route with the value date, and says a refusal through the catalog", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        refuse(
          422,
          "payroll_employer_facts_unset",
          "set payroll.employerFacts.SA in the company settings",
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const err = await downloadEndOfServicePaymentFile("rec_set 1", "2027-01-31").catch(
      (e: unknown) => e,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/payroll/end-of-service/rec_set%201/payment-file?payDate=2027-01-31",
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("payroll_employer_facts_unset");
    expect(explainRefusal(err)).not.toBeNull();
  });

  it("sends no value date when none is given, so the server uses today", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(refuse(409, "payroll_end_of_service_not_payable", "draft")),
    );
    vi.stubGlobal("fetch", fetchMock);
    await downloadEndOfServicePaymentFile("rec_s", "").catch(() => undefined);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/payroll/end-of-service/rec_s/payment-file");
  });
});

describe("the opening conversion (ADR-0644, offered by ADR-0654)", () => {
  it("posts an empty body, or the payroll ID, and answers the updated profile", async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init: RequestInit) => {
        calls.push({ url, body: String(init.body) });
        return Promise.resolve(
          new Response(JSON.stringify({ id: "rec_p", opening_year_to_date: { taxYear: "x" } }), {
            status: 200,
          }),
        );
      }),
    );
    await convertOpeningToPerEmployment("rec_p");
    const updated = await convertOpeningToPerEmployment("rec_p", "P-7");
    expect(calls).toEqual([
      { url: "/api/v1/payroll/profiles/rec_p/opening-year-to-date/per-employment", body: "{}" },
      {
        url: "/api/v1/payroll/profiles/rec_p/opening-year-to-date/per-employment",
        body: '{"payrollId":"P-7"}',
      },
    ]);
    expect(updated["id"]).toBe("rec_p");
  });

  it("throws the server's named refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          refuse(409, "payroll_opening_conversion_ambiguous", "an earlier employment is posted"),
        ),
      ),
    );
    const err = await convertOpeningToPerEmployment("rec_p").catch((e: unknown) => e);
    expect((err as ApiError).code).toBe("payroll_opening_conversion_ambiguous");
    expect(explainRefusal(err)).not.toBeNull();
  });
});

describe("whether a settlement's payment file is offered (ADR-0661)", () => {
  it("offers the file for a Saudi or UAE award", () => {
    expect(settlementPaymentFileAvailability({ jurisdiction: "SA" })).toEqual({ kind: "offered" });
    expect(settlementPaymentFileAvailability({ jurisdiction: "AE" })).toEqual({ kind: "offered" });
  });

  it("names the country of an award whose country has no file", () => {
    expect(settlementPaymentFileAvailability({ jurisdiction: "GB" })).toEqual({
      kind: "none",
      jurisdiction: "GB",
    });
    expect(settlementPaymentFileAvailability({ jurisdiction: "EG" })).toEqual({
      kind: "none",
      jurisdiction: "EG",
    });
  });

  it("leaves the answer to the server when the facts are absent or unreadable", () => {
    for (const facts of [
      undefined,
      null,
      "[withheld]",
      {},
      { jurisdiction: 7 },
      { jurisdiction: "" },
    ]) {
      expect(settlementPaymentFileAvailability(facts)).toEqual({ kind: "unknown" });
    }
  });
});
