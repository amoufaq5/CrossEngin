import { describe, expect, it } from "vitest";

import type { PgConnection } from "@crossengin/kernel-pg";

import {
  EinvoiceCommandUsage,
  einvoiceCommand,
  isAcceptableEinvoiceEndpoint,
  parseEinvoiceArgs,
} from "./einvoice-command.js";

const TENANT = "11111111-2222-4333-8444-555555555555";
const SECRET = "einvoice-test-secret-q7Hk2mZp9Xv4Lw8RtY3nB6cJ";

const onboard = [
  "onboard-zatca",
  "--tenant",
  TENANT,
  "--unit",
  "egs-1",
  "--environment",
  "sandbox",
  "--endpoint",
  "https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal",
  "--common-name",
  "EGS-1",
  "--serial",
  "1-CrossEngin|2-ERP|3-egs-1",
  "--branch",
  "Riyadh Branch",
  "--location",
  "RRRD2929",
  "--industry",
  "Supply activities",
];

/** A connection that refuses every statement: the paths under test must not reach the database. */
const noDatabase = (): PgConnection =>
  ({
    query: () => Promise.reject(new Error("no database in this test")),
    transaction: () => Promise.reject(new Error("no database in this test")),
    close: () => Promise.resolve(),
  }) as unknown as PgConnection;

function run(argv: readonly string[], env: Record<string, string | undefined>) {
  const out: string[] = [];
  const err: string[] = [];
  return einvoiceCommand(argv, {
    env,
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    connect: noDatabase,
  }).then((code) => ({
    code,
    out: out.join(""),
    err: err.join(""),
  }));
}

describe("operate-server einvoice — argument parsing (ADR-0530, ADR-0531)", () => {
  it("parses a complete onboarding invocation and lowercases the tenant", () => {
    const o = parseEinvoiceArgs([
      ...onboard.slice(0, 2),
      TENANT.toUpperCase(),
      ...onboard.slice(3),
    ]);
    expect(o).toMatchObject({
      action: "onboard-zatca",
      tenantId: TENANT,
      unitId: "egs-1",
      environment: "sandbox",
      invoiceTypes: "1100",
      format: "human",
    });
  });

  it("names every missing onboarding flag at once", () => {
    expect(() =>
      parseEinvoiceArgs(["onboard-zatca", "--tenant", TENANT, "--unit", "egs-1"]),
    ).toThrow(
      /--environment, --endpoint, --common-name, --serial, --branch, --location, --industry/,
    );
  });

  it("refuses an unknown action, an unknown flag, a bad environment and a non-uuid tenant", () => {
    expect(() => parseEinvoiceArgs(["onboard"])).toThrow(EinvoiceCommandUsage);
    expect(() => parseEinvoiceArgs(["status", "--tenant", TENANT, "--otp", "123456"])).toThrow(
      /unknown argument: --otp/,
    );
    expect(() =>
      parseEinvoiceArgs(["status", "--tenant", TENANT, "--environment", "live"]),
    ).toThrow(/sandbox, simulation or production/);
    expect(() => parseEinvoiceArgs(["status", "--tenant", "acme"])).toThrow(/--tenant <uuid>/);
  });

  it("refuses a plain-http endpoint unless it is loopback, and a unit id with capitals", () => {
    expect(isAcceptableEinvoiceEndpoint("https://example.test/api")).toBe(true);
    expect(isAcceptableEinvoiceEndpoint("http://127.0.0.1:45542")).toBe(true);
    expect(isAcceptableEinvoiceEndpoint("http://example.test/api")).toBe(false);
    expect(isAcceptableEinvoiceEndpoint("not a url")).toBe(false);
    const bad = [...onboard];
    bad[4] = "EGS_1";
    expect(() => parseEinvoiceArgs(bad)).toThrow(/lowercase/);
  });

  it("takes no secret from argv: there is no flag for the OTP, the ASP token or the sealing secret", () => {
    for (const flag of ["--otp", "--token", "--secret", "--einvoice-secret", "--asp-token"]) {
      expect(() => parseEinvoiceArgs(["status", "--tenant", TENANT, flag, "x"])).toThrow(
        /unknown argument/,
      );
    }
  });
});

describe("operate-server einvoice renew-zatca and status (ADR-0539)", () => {
  const renew = [
    "renew-zatca",
    "--tenant",
    TENANT,
    "--common-name",
    "EGS-1",
    "--branch",
    "Riyadh Branch",
    "--location",
    "RRRD2929",
    "--industry",
    "Supply activities",
  ];

  it("parses a renewal of the active unit, taking no unit, environment or endpoint", () => {
    expect(parseEinvoiceArgs(renew)).toMatchObject({
      action: "renew-zatca",
      tenantId: TENANT,
      unitId: null,
      serial: null,
      invoiceTypes: "1100",
    });
    for (const [flag, value] of [
      ["--unit", "egs-1"],
      ["--environment", "sandbox"],
      ["--endpoint", "https://example.test"],
    ] as const) {
      expect(() => parseEinvoiceArgs([...renew, flag, value])).toThrow(
        new RegExp(`${flag} is not taken`),
      );
    }
  });

  it("names every missing renewal flag at once", () => {
    expect(() => parseEinvoiceArgs(["renew-zatca", "--tenant", TENANT])).toThrow(
      /--common-name, --branch, --location, --industry/,
    );
  });

  it("takes the OTP from the environment only, and exits 2 without it", async () => {
    const r = await run(renew, { EINVOICE_SECRET: SECRET });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/ZATCA_OTP/);
  });

  it("reads --warn-days for status, defaulting to 30 and refusing a non-number", () => {
    expect(parseEinvoiceArgs(["status", "--tenant", TENANT]).warnDays).toBe(30);
    expect(parseEinvoiceArgs(["status", "--tenant", TENANT, "--warn-days", "60"]).warnDays).toBe(
      60,
    );
    expect(() => parseEinvoiceArgs(["status", "--tenant", TENANT, "--warn-days", "soon"])).toThrow(
      /--warn-days/,
    );
    expect(() => parseEinvoiceArgs(["status", "--tenant", TENANT, "--warn-days", "0"])).toThrow(
      /--warn-days/,
    );
  });

  it("documents the renewal in the help text", async () => {
    const r = await run([], {});
    expect(r.out).toMatch(/renew-zatca/);
    expect(r.out).toMatch(/--warn-days/);
  });
});

describe("operate-server einvoice — refusals before any database work", () => {
  it("exits 2 naming EINVOICE_SECRET when it is unset", async () => {
    const r = await run(["status", "--tenant", TENANT], {});
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/EINVOICE_SECRET/);
  });

  it("exits 2 when ZATCA_OTP is not six digits", async () => {
    const r = await run(onboard, { EINVOICE_SECRET: SECRET, ZATCA_OTP: "12345" });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/ZATCA_OTP/);
  });

  it("exits 2 when register-asp has no EINVOICE_ASP_TOKEN", async () => {
    const r = await run(
      [
        "register-asp",
        "--tenant",
        TENANT,
        "--unit",
        "asp-1",
        "--environment",
        "sandbox",
        "--endpoint",
        "https://asp.example/api",
      ],
      { EINVOICE_SECRET: SECRET },
    );
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/EINVOICE_ASP_TOKEN/);
  });

  it("prints the help text and exits 0 with no action", async () => {
    const r = await run([], {});
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/onboard-zatca/);
  });
});
