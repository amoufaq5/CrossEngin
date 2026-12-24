import {
  JOB_PRODUCERS,
  JobDeclarationSchema,
  type JobDeclaration,
  type JobProducer,
} from "@crossengin/jobs";
import { describe, expect, it } from "vitest";

import {
  JOB_HANDLER_BUILD_REFUSALS,
  JobHandlerBuildError,
  buildJobHandlerRegistry,
  type JobHandlerProvider,
} from "./job-handlers.js";
import type { JobHandler } from "./job-engine.js";

const handler: JobHandler = async () => ({ status: "completed" });
const other: JobHandler = async () => ({ status: "failed", error: { code: "x" } });

function job(
  id: string,
  trigger: JobDeclaration["trigger"],
  overrides: Record<string, unknown> = {},
): JobDeclaration {
  return JobDeclarationSchema.parse({
    id,
    name: id,
    trigger,
    onFailure: { strategy: "dead-letter" },
    ...overrides,
  });
}

const CRON: JobDeclaration["trigger"] = { kind: "scheduled", cron: "0 6 * * *" };
const EVENT: JobDeclaration["trigger"] = { kind: "event", eventName: "billing.payment_received" };

const sweep = job("sweep-invoices", CRON, {
  retry: {
    maxAttempts: 3,
    backoff: { kind: "exponential", initialDelay: "PT1M", maxDelay: "PT30M", jitter: true },
  },
});
const reorder = job("reorder-stock", CRON, { retry: { maxAttempts: 7 } });
const onPayment = job("on-payment", EVENT);

/**
 * `buildJobHandlerRegistry` with the emitter declared off and all three producers mounted.
 *
 * `producibleEventNames` is required on the real input (ADR-0362) so no deployment can forget to
 * say what its emitter can produce, and defaulting it here does not weaken that: `[]` is the
 * *claim* a deployment without `--emit-entity-events` makes, and it is the right fixture default
 * because none of these fixtures mounts an emitter. A default of "assume producible" would be the
 * pre-ADR-0362 answer reintroduced in the one place that would never notice.
 *
 * `mountedProducers` is required for the same reason and its fixture default points the **other**
 * way, which is worth stating because the two look like they should agree. These cases are about
 * handler *registration*, which is downstream of mounting: defaulting to "nothing mounted" would
 * make every one of them read `producer_unmounted` — the verdict that outranks every handler
 * question — and they would stop testing what they are about while still passing their own
 * assertions. So all three are mounted here, and the unmounted case is tested explicitly below.
 */
function buildWith(
  input: Omit<
    Parameters<typeof buildJobHandlerRegistry>[0],
    "producibleEventNames" | "mountedProducers" | "servedOnlyProducers" | "governanceFor"
  > & {
    readonly governanceFor?: Parameters<typeof buildJobHandlerRegistry>[0]["governanceFor"];
    readonly producibleEventNames?: Iterable<string>;
    readonly mountedProducers?: Iterable<JobProducer>;
    readonly servedOnlyProducers?: Iterable<JobProducer>;
  },
): ReturnType<typeof buildJobHandlerRegistry> {
  return buildJobHandlerRegistry({
    producibleEventNames: [],
    mountedProducers: JOB_PRODUCERS,
    servedOnlyProducers: [],
    governanceFor: null,
    ...input,
  });
}

describe("JOB_HANDLER_BUILD_REFUSALS", () => {
  it("has no duplicates", () => {
    expect(new Set(JOB_HANDLER_BUILD_REFUSALS).size).toBe(JOB_HANDLER_BUILD_REFUSALS.length);
  });

  it("every refusal is reachable", () => {
    const reached = new Set<string>();
    const attempts: readonly {
      jobs: readonly JobDeclaration[];
      providers: readonly JobHandlerProvider[];
    }[] = [
      { jobs: [sweep], providers: [{ serves: "job", jobId: "nope", handler }] },
      {
        jobs: [sweep],
        providers: [
          { serves: "job", jobId: "sweep-invoices", handler },
          { serves: "job", jobId: "sweep-invoices", handler: other },
        ],
      },
      { jobs: [sweep], providers: [{ serves: "kind", jobKind: "cdc", handler }] },
      {
        jobs: [sweep],
        providers: [
          {
            serves: "job",
            jobId: "sweep-invoices",
            handler,
            retry: { maxAttempts: 2 },
          } as unknown as JobHandlerProvider,
        ],
      },
    ];
    for (const attempt of attempts) {
      try {
        buildWith(attempt);
      } catch (err) {
        if (err instanceof JobHandlerBuildError) reached.add(err.code);
      }
    }
    expect([...reached].sort()).toEqual([...JOB_HANDLER_BUILD_REFUSALS].sort());
  });
});

describe("buildJobHandlerRegistry", () => {
  it("registers a job provider and resolves it by job id", () => {
    const build = buildWith({
      jobs: [sweep, onPayment],
      providers: [{ serves: "job", jobId: "sweep-invoices", handler }],
    });
    expect(build.registry.resolve("sweep-invoices", "scheduled")?.handler).toBe(handler);
    expect(build.servedJobIds).toEqual(["sweep-invoices"]);
  });

  it("takes the attempt ceiling from the declaration, never from the provider", () => {
    const build = buildWith({
      jobs: [reorder],
      providers: [{ serves: "job", jobId: "reorder-stock", handler }],
    });
    const registration = build.registry.resolve("reorder-stock", "scheduled");
    expect(registration?.retry?.maxAttempts).toBe(7);
    expect(registration?.maxAttempts).toBeUndefined();
  });

  it("sets maxAttempts 1 for a declaration with no retry policy, rather than leaving it implicit", () => {
    const build = buildWith({
      jobs: [onPayment],
      providers: [{ serves: "job", jobId: "on-payment", handler }],
    });
    const registration = build.registry.resolve("on-payment", "event");
    expect(registration?.maxAttempts).toBe(1);
    expect(registration?.retry).toBeUndefined();
  });

  it("carries the declaration's onFailure onto the registration", () => {
    const swallowing = job("quiet", CRON, {
      onFailure: { strategy: "swallow-and-log" },
      idempotent: true,
    });
    const build = buildWith({
      jobs: [swallowing],
      providers: [{ serves: "job", jobId: "quiet", handler }],
    });
    expect(build.registry.resolve("quiet", "scheduled")?.onFailure?.strategy).toBe(
      "swallow-and-log",
    );
  });

  it("attaches a jitter sampler only when the declared backoff asks for jitter", () => {
    const rng = (): number => 0.5;
    const build = buildWith({
      jobs: [sweep, reorder],
      providers: [{ serves: "kind", jobKind: "scheduled", handler }],
      jitterRng: rng,
    });
    // `sweep` declares `jitter: true`; `reorder` has a policy with no backoff at all.
    expect(build.registry.resolve("sweep-invoices", "scheduled")?.jitterRng).toBe(rng);
    expect(build.registry.resolve("reorder-stock", "scheduled")?.jitterRng).toBeUndefined();
  });

  it("expands a kind provider into one registration per matching declaration", () => {
    const build = buildWith({
      jobs: [sweep, reorder, onPayment],
      providers: [{ serves: "kind", jobKind: "scheduled", handler }],
    });
    expect(build.servedJobIds).toEqual(["sweep-invoices", "reorder-stock"]);
    // Each registration keeps its own declaration's ceiling — the reason the expansion exists.
    expect(build.registry.resolve("sweep-invoices", "scheduled")?.retry?.maxAttempts).toBe(3);
    expect(build.registry.resolve("reorder-stock", "scheduled")?.retry?.maxAttempts).toBe(7);
    expect(build.registry.resolve("on-payment", "event")).toBeUndefined();
  });

  it("leaves the registry's kind map empty, so an undeclared job id resolves to nothing", () => {
    const build = buildWith({
      jobs: [sweep],
      providers: [{ serves: "kind", jobKind: "scheduled", handler }],
    });
    // A stale row for a removed declaration must not be served by a catch-all: nothing is known
    // about its retry policy or data classes.
    expect(build.registry.resolve("a-job-that-was-deleted", "scheduled")).toBeUndefined();
  });

  it("lets a job provider win over a kind provider covering the same job", () => {
    const build = buildWith({
      jobs: [sweep, reorder],
      providers: [
        { serves: "kind", jobKind: "scheduled", handler },
        { serves: "job", jobId: "sweep-invoices", handler: other },
      ],
    });
    expect(build.registry.resolve("sweep-invoices", "scheduled")?.handler).toBe(other);
    expect(build.registry.resolve("reorder-stock", "scheduled")?.handler).toBe(handler);
  });

  it("does not cover a deprecated declaration with a kind provider", () => {
    const old = job("retired", CRON, { deprecated: true });
    const build = buildWith({
      jobs: [sweep, old],
      providers: [{ serves: "kind", jobKind: "scheduled", handler }],
    });
    expect(build.registry.resolve("retired", "scheduled")).toBeUndefined();
    expect(build.servedJobIds).toEqual(["sweep-invoices"]);
  });

  it("refuses a provider for an undeclared job, naming what is declared", () => {
    expect(() =>
      buildWith({
        jobs: [sweep],
        providers: [{ serves: "job", jobId: "sweap-invoices", handler }],
      }),
    ).toThrow(/undeclared|no job declaration holds/);
    try {
      buildWith({ jobs: [sweep], providers: [{ serves: "job", jobId: "typo", handler }] });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(JobHandlerBuildError);
      expect((err as JobHandlerBuildError).code).toBe("undeclared_job");
      expect((err as JobHandlerBuildError).message).toContain("sweep-invoices");
    }
  });

  it("refuses two job providers for one job id rather than silently picking one", () => {
    try {
      buildWith({
        jobs: [sweep],
        providers: [
          { serves: "job", jobId: "sweep-invoices", handler },
          { serves: "job", jobId: "sweep-invoices", handler: other },
        ],
      });
      expect.unreachable();
    } catch (err) {
      expect((err as JobHandlerBuildError).code).toBe("duplicate_provider");
    }
  });

  it("refuses two kind providers for one kind", () => {
    try {
      buildWith({
        jobs: [sweep],
        providers: [
          { serves: "kind", jobKind: "scheduled", handler },
          { serves: "kind", jobKind: "scheduled", handler: other },
        ],
      });
      expect.unreachable();
    } catch (err) {
      expect((err as JobHandlerBuildError).code).toBe("duplicate_provider");
    }
  });

  it("refuses a kind provider that covers no declaration", () => {
    try {
      buildWith({ jobs: [sweep], providers: [{ serves: "kind", jobKind: "event", handler }] });
      expect.unreachable();
    } catch (err) {
      expect((err as JobHandlerBuildError).code).toBe("kind_serves_nothing");
    }
  });

  it("refuses a kind provider covering only deprecated declarations", () => {
    const old = job("retired", EVENT, { deprecated: true });
    try {
      buildWith({ jobs: [old], providers: [{ serves: "kind", jobKind: "event", handler }] });
      expect.unreachable();
    } catch (err) {
      expect((err as JobHandlerBuildError).code).toBe("kind_serves_nothing");
    }
  });

  it("refuses a provider that restates the retry policy", () => {
    const sneaky = { serves: "job", jobId: "sweep-invoices", handler, retry: { maxAttempts: 99 } };
    try {
      buildWith({ jobs: [sweep], providers: [sneaky as unknown as JobHandlerProvider] });
      expect.unreachable();
    } catch (err) {
      expect((err as JobHandlerBuildError).code).toBe("provider_overrides_declared_retry");
    }
  });

  it("refuses a provider that restates maxAttempts", () => {
    const sneaky = { serves: "job", jobId: "sweep-invoices", handler, maxAttempts: 99 };
    try {
      buildWith({ jobs: [sweep], providers: [sneaky as unknown as JobHandlerProvider] });
      expect.unreachable();
    } catch (err) {
      expect((err as JobHandlerBuildError).code).toBe("provider_overrides_declared_retry");
    }
  });

  it("builds from no providers at all, and names a different reason per job", () => {
    const build = buildWith({ jobs: [sweep, onPayment], providers: [] });
    expect(build.servedJobIds).toEqual([]);
    expect(build.survey.unservable).toEqual(["sweep-invoices", "on-payment"]);
    // Both unservable, for reasons with different remedies (ADR-0362). The cron job really is
    // enqueued and really needs a handler; the event job's name can be emitted by nothing, so a
    // handler would change nothing — which is what this pair used to claim by calling both
    // `handler_missing`.
    expect(build.survey.findings.map((f) => f.verdict)).toEqual([
      "handler_missing",
      "event_unproducible",
    ]);
  });

  it("distinguishes the two unservable reasons on the SAME job by what the emitter can produce", () => {
    // The sharpest statement that the verdict is about the deployment and not the declaration:
    // one fixture, two emitter configurations, two reasons. With the name producible the remedy is
    // a handler; without it, the remedy is the declaration.
    const off = buildWith({ jobs: [onPayment], providers: [] });
    const on = buildWith({
      jobs: [onPayment],
      providers: [],
      producibleEventNames: ["billing.payment_received"],
    });
    expect(off.survey.findings.map((f) => f.verdict)).toEqual(["event_unproducible"]);
    expect(on.survey.findings.map((f) => f.verdict)).toEqual(["handler_missing"]);
  });

  it("says the producer is unmounted rather than that runs are accumulating", () => {
    // The defect this closes, on the shipped pack's own shape: with no producer mounted — which is
    // every compose file in `deploy/`, none of which passes `--schedule-ms`, `--emit-entity-events`
    // or `--enable-job-invoke` — `handler_missing` told an operator that `cron_scheduler` enqueues
    // the job "so every fire accumulates a pending run nothing can execute". Nothing was enqueueing
    // it, so the harm described was not happening and the remedy named was half of what is needed.
    const unmounted = buildWith({ jobs: [sweep], providers: [], mountedProducers: [] });
    expect(unmounted.survey.findings.map((f) => f.verdict)).toEqual(["producer_unmounted"]);
    expect(unmounted.survey.findings[0]?.detail).toContain("does not mount");
    expect(unmounted.survey.findings[0]?.detail).toContain("Both halves are the remedy");
    expect(unmounted.survey.unservable).toEqual(["sweep-invoices"]);

    // And mounting it alone does not make the job served — the other half of the same sentence.
    const mountedOnly = buildWith({
      jobs: [sweep],
      providers: [],
      mountedProducers: ["cron_scheduler"],
    });
    expect(mountedOnly.survey.findings.map((f) => f.verdict)).toEqual(["handler_missing"]);
  });

  it("passes the narrowed producers to the survey, so it does not claim runs accumulate", () => {
    const narrowed = buildWith({
      jobs: [sweep],
      providers: [],
      mountedProducers: ["cron_scheduler"],
      servedOnlyProducers: ["cron_scheduler"],
    });
    expect(narrowed.survey.findings.map((f) => f.verdict)).toEqual(["handler_missing"]);
    expect(narrowed.survey.findings[0]?.detail).toContain(
      "enqueues only the declarations this deployment serves",
    );
    expect(narrowed.survey.findings[0]?.detail).not.toContain("accumulates a pending run");
  });

  it("mounting one producer leaves the others' jobs unmounted", () => {
    // Per-producer and not a boolean: a deployment that passes `--schedule-ms` and not
    // `--emit-entity-events` is the ordinary case, and the two declarations must read differently.
    const build = buildWith({
      jobs: [sweep, onPayment],
      providers: [],
      mountedProducers: ["cron_scheduler"],
      producibleEventNames: ["billing.payment_received"],
    });
    expect(build.survey.findings.map((f) => f.verdict)).toEqual([
      "handler_missing",
      "producer_unmounted",
    ]);
  });

  it("outranks event_unproducible, because an unmounted emitter produces no names at all", () => {
    // With the emitter unmounted `producibleEventNames` is `[]` by its own contract, so every event
    // declaration would read `event_unproducible` — including ones whose names are addressable —
    // and that verdict would be a statement about the empty producible set wearing the name's
    // clothes. ADR-0362's granularity argument one level out.
    const build = buildWith({ jobs: [onPayment], providers: [], mountedProducers: [] });
    expect(build.survey.findings.map((f) => f.verdict)).toEqual(["producer_unmounted"]);
  });

  it("builds from no declarations at all", () => {
    const build = buildWith({ jobs: [], providers: [] });
    expect(build.servedJobIds).toEqual([]);
    expect(build.survey.findings).toEqual([]);
  });

  it("reports a served job whose kind no producer enqueues as no_producer, not as served", () => {
    const cdc = job("on-row", { kind: "cdc", table: "invoices", operation: "any" });
    const build = buildWith({
      jobs: [cdc],
      providers: [{ serves: "job", jobId: "on-row", handler }],
    });
    expect(build.survey.findings[0]?.verdict).toBe("no_producer");
    expect(build.servedJobIds).toEqual([]);
    // The handler is registered all the same: the refusal is about the producer, not the wiring.
    expect(build.registry.resolve("on-row", "cdc")?.handler).toBe(handler);
  });

  it("servedJobIds and survey.served are one list, not two", () => {
    const build = buildWith({
      jobs: [sweep, reorder],
      providers: [{ serves: "job", jobId: "reorder-stock", handler }],
    });
    expect(build.servedJobIds).toBe(build.survey.served);
  });

  it("registers in declaration order so servedJobIds is stable across builds", () => {
    const providers: readonly JobHandlerProvider[] = [
      { serves: "job", jobId: "on-payment", handler },
      { serves: "job", jobId: "sweep-invoices", handler },
    ];
    // Declaration order, not provider order — the providers are listed reversed on purpose. The
    // emitter is declared on here because the point of the test is the ordering, and with it off
    // `on-payment` would drop out of the list for an unrelated reason and the assertion would pass
    // vacuously on a single element.
    const build = buildWith({
      jobs: [sweep, onPayment],
      providers,
      producibleEventNames: ["billing.payment_received"],
    });
    expect(build.servedJobIds).toEqual(["sweep-invoices", "on-payment"]);
  });

  it("drops a handled job from servedJobIds when nothing can emit its event", () => {
    // `servedJobIds` feeds `claimDueJobs`' `serves` filter and means "has both a handler and a
    // producer" — so a declaration whose event name no emitter produces belongs out of it even
    // with a handler registered. Harmless by measurement rather than by argument: 0 of the 55
    // (resolved pack, declaration) instances across the seven packs has ever matched, so no
    // enqueued run exists that this would strand, and `runKey` carries the event name, so a run
    // enqueued after a rename is a different row.
    const providers: readonly JobHandlerProvider[] = [
      { serves: "job", jobId: "on-payment", handler },
    ];
    const build = buildWith({ jobs: [onPayment], providers });
    expect(build.servedJobIds).toEqual([]);
    expect(build.survey.findings.map((f) => f.verdict)).toEqual(["event_unproducible"]);
  });
});

describe("buildJobHandlerRegistry — per-company governance (ADR-0548)", () => {
  it("attaches no per-company reader when governanceFor is null", () => {
    const build = buildWith({
      jobs: [sweep],
      providers: [{ serves: "job", jobId: sweep.id, handler }],
      governanceFor: null,
    });
    expect(build.registry.resolve(sweep.id, "scheduled")?.governanceFor).toBeUndefined();
  });

  it("reads each run's governance from the company's own declaration of the job", async () => {
    const seen: string[] = [];
    const build = buildWith({
      jobs: [sweep],
      providers: [{ serves: "job", jobId: sweep.id, handler }],
      governanceFor: async (tenantId, jobId) => {
        seen.push(`${tenantId}:${jobId}`);
        return tenantId === "t-own"
          ? { ...sweep, retry: { maxAttempts: 9 }, onFailure: { strategy: "dead-letter" } }
          : null;
      },
    });
    const reg = build.registry.resolve(sweep.id, "scheduled");
    expect(await reg?.governanceFor?.("t-own")).toEqual({
      retry: { maxAttempts: 9 },
      onFailure: { strategy: "dead-letter" },
    });
    expect(await reg?.governanceFor?.("t-other")).toBeNull();
    expect(seen).toEqual([`t-own:${sweep.id}`, `t-other:${sweep.id}`]);
  });
});
