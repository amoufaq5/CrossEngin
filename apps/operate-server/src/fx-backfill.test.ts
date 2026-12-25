import { describe, expect, it } from "vitest";

import type {
  EntityRecord,
  SystemWriteResult,
  TenantEntityAccess,
} from "@crossengin/operate-runtime";

import { CliUsageError } from "./cli.js";
import { recordFxRates } from "./erp-job-handlers.js";
import {
  ECB_HISTORY_90D_REACH_DAYS,
  ecbHistoryUrlFor,
  formatFxBackfill,
  fxBackfillCommand,
  fxBackfillFailed,
  parseFxBackfillArgs,
  snapshotsInRange,
  type FxBackfillOptions,
  type FxBackfillReport,
} from "./fx-backfill.js";
import {
  ECB_HISTORY_90D_URL,
  ECB_HISTORY_FULL_URL,
  FxRatesUnavailable,
  composeUsdPegs,
  fetchEcbHistory,
  parseEcbHistory,
  parseUsdPegSpec,
} from "./fx-rates.js";

const TODAY = "2026-12-17";
const TENANT = "11111111-1111-4111-8111-111111111111";

/** An ECB history document: one dated set per entry, newest first, as the ECB publishes it. */
const HISTORY = (sets: ReadonlyArray<readonly [string, string]>, extra = ""): string =>
  `<?xml version="1.0" encoding="UTF-8"?><gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><gesmes:subject>Reference rates</gesmes:subject><Cube>${extra}${sets
    .map(([date, cubes]) => `<Cube time="${date}">${cubes}</Cube>`)
    .join("")}</Cube></gesmes:Envelope>`;

const SETS: ReadonlyArray<readonly [string, string]> = [
  ["2026-12-16", '<Cube currency="USD" rate="1.0711"/><Cube currency="GBP" rate="0.83848"/>'],
  ["2026-12-15", '<Cube currency="USD" rate="1.0700"/><Cube currency="GBP" rate="0.84"/>'],
  ["2026-12-12", '<Cube currency="USD" rate="1.0690"/>'],
];

describe("parseEcbHistory (ADR-0537)", () => {
  it("reads every dated set, oldest first, each with its own rates", () => {
    const sets = parseEcbHistory(HISTORY(SETS));
    expect(sets.map((s) => s.date)).toEqual(["2026-12-12", "2026-12-15", "2026-12-16"]);
    expect(sets[2]?.rates.get("GBP")).toEqual({ units: 83848n, scale: 5 });
    expect(sets[0]?.rates.has("GBP")).toBe(false);
    expect(sets.every((s) => s.source === "ecb" && s.base === "EUR")).toBe(true);
  });

  it.each([
    [
      "an element neither a dated set nor a rate",
      HISTORY(SETS).replace(
        '<Cube currency="GBP" rate="0.84"/>',
        '<Cube currency="GBP" value="0.84"/>',
      ),
      /neither a dated set nor a rate/,
    ],
    [
      "a rate before the first date",
      HISTORY(SETS, '<Cube currency="USD" rate="1.1"/>'),
      /before its first date/,
    ],
    [
      "a date that is not a calendar day",
      HISTORY([["2026-02-30", '<Cube currency="USD" rate="1"/>']]),
      /not a calendar date/,
    ],
    ["a day twice", HISTORY([SETS[0]!, SETS[0]!]), /twice/],
    ["a day quoting nothing", HISTORY([["2026-12-16", ""]]), /quotes no currency/],
    [
      "one unreadable rate",
      HISTORY(SETS).replace('rate="1.0700"', 'rate="1,07"'),
      /not a positive decimal/,
    ],
    [
      "the euro against itself",
      HISTORY(SETS).replace('currency="GBP" rate="0.84"', 'currency="EUR" rate="1"'),
      /euro against itself/,
    ],
    ["no dated set at all", HISTORY([]), /no dated rate set/],
  ])("refuses the whole document for %s", (_label, xml, message) => {
    expect(() => parseEcbHistory(xml)).toThrow(FxRatesUnavailable);
    expect(() => parseEcbHistory(xml)).toThrow(message);
  });

  it("reads it over HTTP with the same bounds as the daily document, refusing a non-loopback http URL", async () => {
    const seen: string[] = [];
    const fake = (async (url: string) => {
      seen.push(url);
      return new Response(HISTORY(SETS), { status: 200 });
    }) as unknown as typeof fetch;
    const sets = await fetchEcbHistory({ url: "http://127.0.0.1:9/hist.xml", fetch: fake });
    expect(sets).toHaveLength(3);
    expect(seen).toEqual(["http://127.0.0.1:9/hist.xml"]);
    await expect(
      fetchEcbHistory({ url: "http://example.test/hist.xml", fetch: fake }),
    ).rejects.toThrow(/must be https/);
    const failing = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    await expect(fetchEcbHistory({ url: ECB_HISTORY_90D_URL, fetch: failing })).rejects.toThrow(
      /HTTP 503/,
    );
  });
});

describe("parseFxBackfillArgs (ADR-0537)", () => {
  const base = [
    "--pack",
    "erp-core",
    "--store",
    "pg",
    "--tenant",
    TENANT,
    "--from",
    "2026-11-01",
    "--to",
    "2026-12-16",
  ];

  it("reads the range, the scope and the options", () => {
    const o = parseFxBackfillArgs(
      [
        ...base,
        "--plan",
        "--fx-usd-pegs",
        "builtin",
        "--fx-usd-peg",
        "AED=3.6725",
        "--format=json",
      ],
      TODAY,
    );
    expect(o).toMatchObject({
      pack: "erp-core",
      store: "pg",
      tenantId: TENANT,
      from: "2026-11-01",
      to: "2026-12-16",
      plan: true,
      usdPegsBuiltin: true,
      actorRole: "erp_admin",
      format: "json",
    });
    expect(o.usdPegs.map((p) => p.code)).toEqual(["AED"]);
  });

  it.each([
    [
      ["--store", "pg", "--tenant", TENANT, "--from", "2026-11-01", "--to", "2026-11-02"],
      /--pack or --manifest/,
    ],
    [
      ["--pack", "erp-core", "--tenant", TENANT, "--from", "2026-11-01", "--to", "2026-11-02"],
      /--store/,
    ],
    [
      ["--pack", "erp-core", "--store", "pg", "--from", "2026-11-01", "--to", "2026-11-02"],
      /--tenant <uuid> or --all-tenants/,
    ],
    [
      [
        "--pack",
        "erp-core",
        "--store",
        "pg",
        "--tenant",
        TENANT,
        "--all-tenants",
        "--from",
        "2026-11-01",
        "--to",
        "2026-11-02",
      ],
      /exactly one/,
    ],
    [
      [
        "--pack",
        "erp-core",
        "--store",
        "pg",
        "--tenant",
        "not-a-uuid",
        "--from",
        "2026-11-01",
        "--to",
        "2026-11-02",
      ],
      /invalid --tenant/,
    ],
    [
      ["--pack", "erp-core", "--store", "pg", "--tenant", TENANT, "--to", "2026-11-02"],
      /--from YYYY-MM-DD/,
    ],
    [
      [
        "--pack",
        "erp-core",
        "--store",
        "pg",
        "--tenant",
        TENANT,
        "--from",
        "2026-02-30",
        "--to",
        "2026-03-02",
      ],
      /invalid --from/,
    ],
    [
      [
        "--pack",
        "erp-core",
        "--store",
        "pg",
        "--tenant",
        TENANT,
        "--from",
        "2026-11-03",
        "--to",
        "2026-11-02",
      ],
      /after --to/,
    ],
    [
      [
        "--pack",
        "erp-core",
        "--store",
        "pg",
        "--tenant",
        TENANT,
        "--from",
        "2026-11-03",
        "--to",
        "2026-12-18",
      ],
      /after today/,
    ],
    [
      [
        "--pack",
        "erp-core",
        "--store",
        "memory",
        "--tenant",
        TENANT,
        "--from",
        "2026-11-01",
        "--to",
        "2026-11-02",
      ],
      /invalid --store/,
    ],
    [
      [
        ...[
          "--pack",
          "erp-core",
          "--store",
          "pg",
          "--tenant",
          TENANT,
          "--from",
          "2026-11-01",
          "--to",
          "2026-11-02",
        ],
        "--fx-usd-peg",
        "USD=1",
      ],
      /USD/,
    ],
    [
      [
        ...[
          "--pack",
          "erp-core",
          "--store",
          "pg",
          "--tenant",
          TENANT,
          "--from",
          "2026-11-01",
          "--to",
          "2026-11-02",
        ],
        "--bogus",
      ],
      /unknown argument/,
    ],
  ])("refuses %j", (argv, message) => {
    expect(() => parseFxBackfillArgs(argv, TODAY)).toThrow(CliUsageError);
    expect(() => parseFxBackfillArgs(argv, TODAY)).toThrow(message);
  });
});

describe("which history document a range reads (ADR-0537)", () => {
  it("reads the ninety-day document within its reach and the full history beyond it", () => {
    expect(ecbHistoryUrlFor("2026-12-01", TODAY)).toBe(ECB_HISTORY_90D_URL);
    const edge = new Date(
      Date.parse(`${TODAY}T00:00:00Z`) - ECB_HISTORY_90D_REACH_DAYS * 86_400_000,
    )
      .toISOString()
      .slice(0, 10);
    expect(ecbHistoryUrlFor(edge, TODAY)).toBe(ECB_HISTORY_90D_URL);
    expect(ecbHistoryUrlFor("2026-01-01", TODAY)).toBe(ECB_HISTORY_FULL_URL);
  });

  it("keeps the ECB dates in the range, oldest first", () => {
    const sets = parseEcbHistory(HISTORY(SETS));
    expect(snapshotsInRange(sets, "2026-12-13", "2026-12-16").map((s) => s.date)).toEqual([
      "2026-12-15",
      "2026-12-16",
    ]);
    expect(snapshotsInRange(sets, "2026-12-13", "2026-12-14")).toEqual([]);
  });
});

/**
 * A tenant's entity layer as the backfill sees it: currencies and rates in memory, every create
 * recorded. Enough to prove the shared `recordFxRates` decides per date and honours precedence.
 */
function fakeAccess(rates: EntityRecord[]): {
  access: TenantEntityAccess;
  created: Record<string, unknown>[];
} {
  const created: Record<string, unknown>[] = [];
  const access: TenantEntityAccess = {
    tenantId: TENANT,
    assertWritable: async () => undefined,
    async create(entity, body): Promise<SystemWriteResult> {
      created.push({ entity, ...body });
      rates.push({ id: `r${rates.length.toString()}`, ...body });
      return { kind: "written", status: 201, record: null };
    },
    update: async () => ({ kind: "written", status: 200, record: null }),
    transition: async () => ({ kind: "written", status: 200, record: null }),
    delete: async () => ({ kind: "written", status: 204, record: null }),
    read: async () => null,
    async readAll(entity, query) {
      if (entity !== "ExchangeRate") return [];
      return rates.filter((r) => (query.filters ?? []).every((f) => r[f.field] === f.value));
    },
  };
  return { access, created };
}

describe("recording a backfilled date (ADR-0537)", () => {
  const targets = {
    kind: "ready" as const,
    functional: "USD",
    functionalId: "cur-usd",
    foreign: [
      ["AED", "cur-aed"],
      ["EUR", "cur-eur"],
      ["GBP", "cur-gbp"],
    ] as const,
  };
  const sets = parseEcbHistory(HISTORY(SETS));
  const tally = () => {
    const counts: Record<string, number> = {};
    return {
      counts,
      count: (k: string, n = 1) => void (counts[k] = (counts[k] ?? 0) + n),
      refuse: () => undefined,
    };
  };

  it("writes the ECB's date and figure, lists an unquoted currency, and writes nothing twice", async () => {
    const { access, created } = fakeAccess([]);
    const t = tally();
    const out = await recordFxRates({
      access,
      targets,
      snapshots: [sets[2]!],
      pegs: new Map(),
      plan: false,
      tally: t,
    });
    expect(out).toEqual({ kind: "recorded", bySource: { ecb: 2 }, unquoted: ["AED"] });
    expect(
      created.map((c) => [c["from_currency_id"], c["rate_date"], c["rate"], c["source"]]),
    ).toEqual([
      ["cur-eur", "2026-12-16", "1.0711000000", "ecb"],
      ["cur-gbp", "2026-12-16", "1.2774305887", "ecb"],
    ]);
    const again = tally();
    await recordFxRates({
      access,
      targets,
      snapshots: [sets[2]!],
      pegs: new Map(),
      plan: false,
      tally: again,
    });
    expect(again.counts).toEqual({ already_recorded: 2 });
    expect(created).toHaveLength(2);
  });

  it("never overwrites a rate a person entered for the day, and adds a market rate beside a peg's", async () => {
    const { access, created } = fakeAccess([
      {
        id: "m",
        from_currency_id: "cur-eur",
        to_currency_id: "cur-usd",
        rate_date: "2026-12-15",
        source: "manual",
      },
      {
        id: "p",
        from_currency_id: "cur-gbp",
        to_currency_id: "cur-usd",
        rate_date: "2026-12-15",
        source: "peg",
      },
    ]);
    const t = tally();
    await recordFxRates({
      access,
      targets,
      snapshots: [sets[1]!],
      pegs: new Map(),
      plan: false,
      tally: t,
    });
    expect(t.counts).toEqual({ already_recorded: 1, recorded: 1, outranked_lower_source: 1 });
    expect(created.map((c) => c["from_currency_id"])).toEqual(["cur-gbp"]);
  });

  it("derives a pegged currency through that day's dollar rate only when a peg is passed", async () => {
    const { access, created } = fakeAccess([]);
    const pegs = composeUsdPegs(false, [parseUsdPegSpec("AED=3.6725")]);
    const t = tally();
    const out = await recordFxRates({
      access,
      targets,
      snapshots: [sets[0]!],
      pegs,
      plan: false,
      tally: t,
    });
    expect(out).toMatchObject({ kind: "recorded", unquoted: ["GBP"] });
    const aed = created.find((c) => c["from_currency_id"] === "cur-aed");
    expect(aed).toMatchObject({ rate_date: "2026-12-12", source: "peg", rate: "0.2722940776" });
  });

  it("writes nothing under --plan and counts what it would", async () => {
    const { access, created } = fakeAccess([]);
    const t = tally();
    await recordFxRates({
      access,
      targets,
      snapshots: [sets[2]!],
      pegs: new Map(),
      plan: true,
      tally: t,
    });
    expect(created).toEqual([]);
    expect(t.counts).toEqual({ would_record: 2 });
  });
});

function report(over: Partial<FxBackfillReport> = {}): FxBackfillReport {
  return {
    runId: "run-1",
    plan: false,
    store: "pg",
    anchored: true,
    range: { from: "2026-12-12", to: "2026-12-16" },
    document: {
      url: ECB_HISTORY_90D_URL,
      firstDate: "2026-09-21",
      lastDate: "2026-12-16",
      datesInRange: 3,
    },
    pegs: [],
    refusal: null,
    tenants: [
      {
        tenantId: TENANT,
        refusal: null,
        functional: "USD",
        dates: [
          {
            date: "2026-12-15",
            recorded: 2,
            wouldRecord: 0,
            alreadyRecorded: 0,
            outrankedLowerSource: 0,
            bySource: { ecb: 2 },
            unquoted: ["AED"],
            functionalUnquoted: false,
            refused: [],
          },
        ],
      },
    ],
    ok: true,
    ...over,
  };
}

describe("the backfill's report and exit code (ADR-0537)", () => {
  it("says what was recorded and which currencies the ECB does not quote", () => {
    const text = formatFxBackfill(report());
    expect(text).toContain(
      "2 recorded, 0 already recorded over 1 date(s); not quoted by the ECB: AED",
    );
    expect(text).toContain("anchored in the chain");
    expect(text).toContain("  ok");
  });

  it("fails on a refused write, a refused tenant, a run refusal, and a date whose functional currency nothing quoted", () => {
    const t = report().tenants[0]!;
    const d = t.dates[0]!;
    expect(fxBackfillFailed(report())).toBe(false);
    expect(
      fxBackfillFailed(report({ refusal: { reason: "history_unavailable", detail: "x" } })),
    ).toBe(true);
    expect(
      fxBackfillFailed(
        report({
          tenants: [{ ...t, refusal: { reason: "tenant_not_writable", detail: "suspended" } }],
        }),
      ),
    ).toBe(true);
    expect(
      fxBackfillFailed(
        report({
          tenants: [
            {
              ...t,
              dates: [{ ...d, refused: [{ where: "w", status: 503, error: "audit_unavailable" }] }],
            },
          ],
        }),
      ),
    ).toBe(true);
    expect(
      fxBackfillFailed(
        report({ tenants: [{ ...t, dates: [{ ...d, functionalUnquoted: true }] }] }),
      ),
    ).toBe(true);
  });

  it("maps argv to an exit code: 2 for a usage error, 0 for help, 1 for a report that is not ok", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (s: string) => void out.push(s),
      stderr: (s: string) => void err.push(s),
      today: TODAY,
    };
    let ran: FxBackfillOptions | null = null;
    expect(await fxBackfillCommand(["--bogus"], { ...io, run: async () => report() })).toBe(2);
    expect(await fxBackfillCommand(["--help"], { ...io, run: async () => report() })).toBe(0);
    const argv = [
      "--pack",
      "erp-core",
      "--store",
      "pg",
      "--all-tenants",
      "--from",
      "2026-12-01",
      "--to",
      "2026-12-16",
    ];
    expect(
      await fxBackfillCommand(argv, {
        ...io,
        run: async (o) => {
          ran = o;
          return report({ ok: false, refusal: { reason: "history_unavailable", detail: "down" } });
        },
      }),
    ).toBe(1);
    expect(ran).toMatchObject({ allTenants: true, from: "2026-12-01" });
    expect(
      await fxBackfillCommand([...argv, "--format", "json"], { ...io, run: async () => report() }),
    ).toBe(0);
    expect(JSON.parse(out[out.length - 1] ?? "{}")).toMatchObject({ ok: true });
  });
});
