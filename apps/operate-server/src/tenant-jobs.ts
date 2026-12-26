import {
  DATA_CLASSES,
  jobClaimLimits,
  surveyManifestJobs,
  type JobClaimLimit,
  type DataClass,
  type JobDeclaration,
  type JobProducer,
  type ManifestJobSurvey,
} from "@crossengin/jobs";
import type { Manifest } from "@crossengin/kernel/manifest";
import { TENANT_LIFECYCLE_STATES } from "@crossengin/tenant-lifecycle";
import { JOB_CLAIM_EXCLUDED_TENANT_STATUSES } from "@crossengin/workflow-runtime-pg";

import {
  IndustryPackUnservable,
  type IndustryPackCatalog,
  type IndustryPackStatus,
  type TenantServing,
} from "./industry-packs.js";

/**
 * Which job declarations run **for one company** (ADR-0541).
 *
 * Before industry packs a company's jobs were the deployment's: one manifest, one set of
 * declarations, handed to every producer at boot. ADR-0523 made what a company is served a per-company
 * answer — its pack, its design over the pack or the deployment — and left the jobs reading the
 * deployment's manifest, so a pharma company on an `erp-core` deployment had none of its four batch
 * alerts enqueued, and a job could be enqueued for a company whose served manifest does not declare it.
 *
 * The rule is one sentence: **a declaration runs for a company iff the company's served manifest
 * declares it, this binary serves it under that manifest, and the company's pack is not lapsed for
 * it.** Every producer (cron, entity events, invoke) asks this before enqueueing and the handler asks
 * it again before doing the work, so a run already queued when a pack lapses does nothing.
 *
 * "Served under that manifest" is asked of the company's own manifest and not of the deployment's,
 * because a handler's requirements are checked over the fields and transitions the manifest declares
 * (`erpJobCoverage`): a design replacing `WorkOrder` without `completed_quantity` declines the
 * work-order job for that company alone.
 */

/** Why a declaration the company's manifest holds does not run for it. */
export const TENANT_JOB_WITHHELD_REASONS = [
  "pack_lapsed",
  "unknown_job",
  "not_handled",
  "trigger_differs",
  "data_class_lowered",
] as const;
export type TenantJobWithheldReason = (typeof TENANT_JOB_WITHHELD_REASONS)[number];

/** What each reason means, said where the withheld job is reported. A total map. */
export const TENANT_JOB_WITHHELD_DETAIL: Readonly<Record<TenantJobWithheldReason, string>> =
  Object.freeze({
    pack_lapsed:
      "the company's industry pack is lapsed (removed while it still holds the pack's records), so the pack's jobs stop with its writes",
    unknown_job:
      "this binary neither implements nor declines a job by this id: a job declaration names its work by id alone and carries no description of it, so a new id in a design has nothing to run",
    not_handled:
      "this binary has a handler for the id but does not serve it under the company's manifest, or registers none for it on this deployment",
    trigger_differs:
      "the company's manifest changes what triggers it (its trigger kind, its event, or its invoke action) — the handler is written for the input that trigger produces, so it would be handed one it was not written for",
    data_class_lowered:
      "the company's manifest labels its input or output as less sensitive than the declaration this binary registered its handler under, and a run's data class is a label nothing downgrades",
  });

/**
 * How one company declares one job this binary registered a handler for (ADR-0548).
 *
 * A `JobDeclaration` names its work by id and carries none of it, so a design can change **when** a
 * job runs and **how it is governed** and nothing about **what it does**. That is the line this draws,
 * field by field, and it is the reason a redeclared job used to stop (ADR-0541's
 * `declaration_differs`) and now runs: the schedule and the retry policy are the company's to set,
 * the trigger kind and the event are the handler's.
 *
 * - **Honoured per company** (`adapted`): a `scheduled` trigger's `cron` and `timezone` and a
 *   `delayed` trigger's `delay` (the producers already read the company's declaration), `retry` and
 *   `onFailure` (read per run through `JobHandlerRegistration.governanceFor`), `concurrency` and
 *   `rateLimit` (read per company by the claim, `companyJobClaimLimits`, ADR-0554), `invokeRoles`
 *   (read per company by the invoke route from the declarations the caller's company is served,
 *   ADR-0554), `name`, `description`, `idempotent`, `deprecated` (every producer skips a deprecated
 *   declaration), and a data class raised.
 * - There is no third side. ADR-0548 reported `concurrency`, `rateLimit` and `invokeRoles` as declared
 *   and read by nothing (`inert`); ADR-0554 made all three enforced, and a side with no member left is
 *   not a judgement (ADR-0375), so it is gone rather than kept empty.
 * - **Withheld**: a different trigger kind, a different `eventName`, `afterEvent` or `action`, any
 *   difference in a `workflow` or `cdc` trigger, and a lowered data class.
 */
export type JobDeclarationComparison =
  | { readonly kind: "runs"; readonly adapted: readonly string[] }
  | {
      readonly kind: "withheld";
      readonly reason: Extract<TenantJobWithheldReason, "trigger_differs" | "data_class_lowered">;
      readonly fields: readonly string[];
    };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const differs = (a: unknown, b: unknown): boolean => canonical(a) !== canonical(b);

/** Rank of a data class: its position in `DATA_CLASSES`, which is declared least to most sensitive. */
function dataClassRank(c: DataClass | undefined): number {
  return DATA_CLASSES.indexOf(c ?? "internal");
}

/** Every `JobDeclaration` key, said once each — a total map, so a new field must say which side it is on. */
const JOB_FIELD_SIDE: Readonly<
  Record<keyof JobDeclaration, "identity" | "trigger" | "adapted" | "data_class">
> = {
  id: "identity",
  trigger: "trigger",
  name: "adapted",
  description: "adapted",
  retry: "adapted",
  onFailure: "adapted",
  idempotent: "adapted",
  deprecated: "adapted",
  concurrency: "adapted",
  rateLimit: "adapted",
  invokeRoles: "adapted",
  inputDataClass: "data_class",
  outputDataClass: "data_class",
};

/** Pure: how `declared` (a company's) stands against `registered` (the handler's). */
export function compareJobDeclaration(
  registered: JobDeclaration,
  declared: JobDeclaration,
): JobDeclarationComparison {
  const adapted: string[] = [];
  const triggerDiffs: string[] = [];
  const lowered: string[] = [];
  for (const key of Object.keys(JOB_FIELD_SIDE) as (keyof JobDeclaration)[]) {
    const side = JOB_FIELD_SIDE[key];
    if (side === "identity" || !differs(registered[key], declared[key])) continue;
    switch (side) {
      case "adapted":
        adapted.push(key);
        break;
      case "data_class":
        if (
          dataClassRank(declared[key] as DataClass | undefined) <
          dataClassRank(registered[key] as DataClass | undefined)
        ) {
          lowered.push(key);
        } else {
          adapted.push(key);
        }
        break;
      case "trigger": {
        const r = registered.trigger;
        const d = declared.trigger;
        if (r.kind !== d.kind) {
          triggerDiffs.push("trigger.kind");
        } else if (r.kind === "scheduled" && d.kind === "scheduled") {
          if (r.cron !== d.cron) adapted.push("trigger.cron");
          if (differs(r.timezone, d.timezone)) adapted.push("trigger.timezone");
        } else if (r.kind === "delayed" && d.kind === "delayed") {
          if (r.afterEvent !== d.afterEvent) triggerDiffs.push("trigger.afterEvent");
          if (r.delay !== d.delay) adapted.push("trigger.delay");
        } else if (r.kind === "event" && d.kind === "event") {
          triggerDiffs.push("trigger.eventName");
        } else if (r.kind === "userInvoked" && d.kind === "userInvoked") {
          triggerDiffs.push("trigger.action");
        } else {
          triggerDiffs.push("trigger");
        }
        break;
      }
    }
  }
  if (triggerDiffs.length > 0)
    return { kind: "withheld", reason: "trigger_differs", fields: triggerDiffs };
  if (lowered.length > 0)
    return { kind: "withheld", reason: "data_class_lowered", fields: lowered };
  return { kind: "runs", adapted: adapted.sort() };
}

export interface WithheldTenantJob {
  readonly jobId: string;
  readonly reason: TenantJobWithheldReason;
}

/** A job that runs for a company on a declaration that differs from the registered one. */
export interface AdaptedTenantJob {
  readonly jobId: string;
  /** The fields honoured from the company's own declaration (its schedule, its retry policy, its limits, …). */
  readonly adapted: readonly string[];
}

export interface DeclaredJobsJudgement {
  /** The declarations that run, as the company declares them, in the manifest's own order. */
  readonly jobs: readonly JobDeclaration[];
  /** What the manifest declares, less what a lapsed pack withholds. */
  readonly declared: readonly JobDeclaration[];
  readonly withheld: readonly WithheldTenantJob[];
  readonly adapted: readonly AdaptedTenantJob[];
}

export interface JudgeDeclaredJobsInput {
  readonly manifest: Manifest;
  readonly deploymentManifest: Manifest;
  /** Whether the company's pack is lapsed: its own jobs then stop with its writes (ADR-0541). */
  readonly lapsed: boolean;
  /** The declarations this binary serves under `manifest` (`erpJobCoverage(manifest).handled`). */
  readonly handled: ReadonlySet<string>;
  /** The declaration each registered handler was registered under, by job id. */
  readonly registered: ReadonlyMap<string, JobDeclaration>;
  /**
   * Every job id this binary knows — implements, or declines by name (`ERP_KNOWN_JOB_IDS`). Required,
   * because it is what separates a job a design invented (`unknown_job`, which nothing can make run)
   * from one this binary declines under the company's manifest (`not_handled`, whose remedy exists).
   */
  readonly knownJobIds: ReadonlySet<string>;
}

/** Pure: the one classification every per-company answer and every design report reads. */
export function judgeDeclaredJobs(input: JudgeDeclaredJobsInput): DeclaredJobsJudgement {
  const deploymentJobs = input.deploymentManifest.jobs ?? {};
  const jobs: JobDeclaration[] = [];
  const declared: JobDeclaration[] = [];
  const withheld: WithheldTenantJob[] = [];
  const adapted: AdaptedTenantJob[] = [];
  for (const job of Object.values(input.manifest.jobs ?? {})) {
    const fromDeployment = deploymentJobs[job.id];
    // A lapsed pack's own jobs stop: those the deployment does not declare, or declares differently.
    const contributedByPack = fromDeployment === undefined || differs(fromDeployment, job);
    if (input.lapsed && contributedByPack) {
      withheld.push({ jobId: job.id, reason: "pack_lapsed" });
      continue;
    }
    declared.push(job);
    const registered = input.registered.get(job.id);
    if (!input.knownJobIds.has(job.id)) {
      withheld.push({ jobId: job.id, reason: "unknown_job" });
      continue;
    }
    if (!input.handled.has(job.id) || registered === undefined) {
      withheld.push({ jobId: job.id, reason: "not_handled" });
      continue;
    }
    const comparison = compareJobDeclaration(registered, job);
    if (comparison.kind === "withheld") {
      withheld.push({ jobId: job.id, reason: comparison.reason });
      continue;
    }
    jobs.push(job);
    if (comparison.adapted.length > 0) {
      adapted.push({ jobId: job.id, adapted: comparison.adapted });
    }
  }
  return { jobs, declared, withheld, adapted };
}

export type TenantJobs =
  | {
      readonly kind: "served";
      readonly tenantId: string;
      /** Where the manifest came from: the deployment's own, an industry pack, or the company's design. */
      readonly source: "deployment" | "pack" | "design";
      readonly pack: { readonly alias: string; readonly status: IndustryPackStatus } | null;
      /** The declarations that run for this company, as it declares them, in the manifest's own order. */
      readonly jobs: readonly JobDeclaration[];
      /**
       * What the company's manifest declares, less what a lapsed pack withholds: the set an invocation
       * is matched against, so an action whose job this binary does not serve is still answered
       * `not_served` (409) and not `no_listener` (404).
       */
      readonly declared: readonly JobDeclaration[];
      readonly withheld: readonly WithheldTenantJob[];
      /** The running jobs this company declares differently from the registered declaration (ADR-0548). */
      readonly adapted: readonly AdaptedTenantJob[];
    }
  | {
      readonly kind: "unservable";
      readonly tenantId: string;
      readonly reason: string;
      /** Whether asking again could answer differently (a read failed) rather than never (a design that cannot resolve). */
      readonly retryable: boolean;
    };

export interface DecideTenantJobsInput {
  readonly tenantId: string;
  readonly serving: TenantServing;
  /** The company's served manifest, resolved; `null` when its design cannot be resolved. */
  readonly manifest: Manifest | null;
  readonly deploymentManifest: Manifest;
  readonly catalog: IndustryPackCatalog | null;
  /** The declarations this binary serves under one manifest (`erpJobCoverage(manifest).handled`). */
  readonly handledFor: (manifest: Manifest) => ReadonlySet<string>;
  /** The declaration each registered handler was registered under, by job id. */
  readonly registered: ReadonlyMap<string, JobDeclaration>;
  /** Every job id this binary implements or declines by name (`ERP_KNOWN_JOB_IDS`). */
  readonly knownJobIds: ReadonlySet<string>;
}

/** Pure: the one decision every producer and the handler read. */
export function decideTenantJobs(input: DecideTenantJobsInput): TenantJobs {
  const { serving, manifest } = input;
  if (manifest === null) {
    return {
      kind: "unservable",
      tenantId: input.tenantId,
      reason:
        "the company's activated design cannot be resolved, so no manifest says which jobs it declares",
      retryable: false,
    };
  }
  const pack =
    serving.pack === null ? null : (input.catalog?.packs.get(serving.pack.alias) ?? null);
  const source: "deployment" | "pack" | "design" =
    serving.stored === null
      ? "deployment"
      : pack !== null && serving.stored === pack.manifest
        ? "pack"
        : "design";
  const judged = judgeDeclaredJobs({
    manifest,
    deploymentManifest: input.deploymentManifest,
    lapsed: serving.pack?.status === "lapsed",
    handled: input.handledFor(manifest),
    registered: input.registered,
    knownJobIds: input.knownJobIds,
  });
  return {
    kind: "served",
    tenantId: input.tenantId,
    source,
    pack: serving.pack === null ? null : { alias: serving.pack.alias, status: serving.pack.status },
    ...judged,
  };
}

/**
 * What a design does to its company's jobs, against the manifest the company is served without it
 * (ADR-0548): every job the design **contributes** — declares and its parent does not, or declares
 * differently — judged as `decideTenantJobs` will judge it once the design is active. Read by the
 * per-tenant survey (an operator's line) and by the activate and proposal routes (the person
 * activating the design), so both say what will and will not run before anything is enqueued.
 */
export interface DesignJobReport {
  /** Contributed jobs that run for the company, and which of their fields are its own. */
  readonly runs: readonly AdaptedTenantJob[];
  /** Contributed jobs that will not run, each with its reason and a sentence saying why. */
  readonly withheld: readonly (WithheldTenantJob & { readonly detail: string })[];
}

export interface ReportDesignJobsInput extends Omit<JudgeDeclaredJobsInput, "handled"> {
  /** What the company is served without the design: its pack, else the deployment's manifest. */
  readonly parent: Manifest;
  readonly handledFor: (manifest: Manifest) => ReadonlySet<string>;
  /** Why this binary declines a job it implements under one manifest, when it says (`erpJobCoverage().declined`). */
  readonly declinedFor: (manifest: Manifest, jobId: string) => string | null;
}

export function reportDesignJobs(input: ReportDesignJobsInput): DesignJobReport {
  const parentJobs = input.parent.jobs ?? {};
  const contributed = new Set(
    Object.values(input.manifest.jobs ?? {})
      .filter((j) => {
        const p = parentJobs[j.id];
        return p === undefined || differs(p, j);
      })
      .map((j) => j.id),
  );
  const judged = judgeDeclaredJobs({ ...input, handled: input.handledFor(input.manifest) });
  const adaptedById = new Map(judged.adapted.map((a) => [a.jobId, a] as const));
  return {
    runs: judged.jobs
      .filter((j) => contributed.has(j.id))
      .map((j) => adaptedById.get(j.id) ?? { jobId: j.id, adapted: [] }),
    withheld: judged.withheld
      .filter((w) => contributed.has(w.jobId))
      .map((w) => ({
        ...w,
        detail:
          w.reason === "not_handled"
            ? (input.declinedFor(input.manifest, w.jobId) ??
              "no manifest this deployment serves declares it as it is declared here, so no handler is registered for it on this deployment")
            : TENANT_JOB_WITHHELD_DETAIL[w.reason],
      })),
  };
}

/** Whether a design's job report says anything a person should act on: a job that will not run. */
export function designJobReportHasFinding(report: DesignJobReport): boolean {
  return report.withheld.length > 0;
}

/** The report as sentences, one per job, with no record value — for a log line or a response. */
export function formatDesignJobReport(report: DesignJobReport): readonly string[] {
  const lines: string[] = [];
  for (const w of report.withheld) lines.push(`${w.jobId} will not run (${w.reason}): ${w.detail}`);
  for (const r of report.runs) {
    const own = r.adapted.length > 0 ? ` on its own ${r.adapted.join(", ")}` : "";
    lines.push(`${r.jobId} runs${own}`);
  }
  return lines;
}

/** Whether one job may run for one company, as the handler asks it before doing any work. */
export type TenantJobAdmission =
  | { readonly kind: "served" }
  | { readonly kind: "not_served"; readonly reason: string; readonly retryable: boolean };

export interface TenantJobSource {
  jobsFor(tenantId: string): Promise<TenantJobs>;
  /** The declarations a producer enqueues for this company; empty when it is unservable. */
  declarationsFor(tenantId: string): Promise<readonly JobDeclaration[]>;
  /** What the company declares (less a lapsed pack's), for matching an invocation; empty when unservable. */
  declaredFor(tenantId: string): Promise<readonly JobDeclaration[]>;
  /** The ids of {@link declarationsFor}, for the invoke route's served filter. */
  servedIdsFor(tenantId: string): Promise<readonly string[]>;
  admits(tenantId: string, jobId: string): Promise<TenantJobAdmission>;
  /**
   * The company's own declaration of a job that runs for it, or `null` when it does not run there —
   * what each run's retry ceiling and failure strategy are read from (`governanceFor`, ADR-0548).
   */
  declarationFor(tenantId: string, jobId: string): Promise<JobDeclaration | null>;
  /** Drops the cached answer for one company (or every company), e.g. after its pack changed. */
  invalidate(tenantId?: string): void;
  /**
   * Told on every `invalidate` (ADR-0632), so a consumer holding its own derivation of the answer —
   * the scheduler's next-fire memo — drops it at the same moment. `undefined` means every company.
   */
  onInvalidated(listener: (tenantId: string | undefined) => void): void;
}

export interface TenantJobSourceInput {
  /** The company's serving and resolved manifest — `TenantServingResolver.servedManifestFor`. */
  readonly served: (
    tenantId: string,
  ) => Promise<{ readonly serving: TenantServing; readonly manifest: Manifest | null }>;
  readonly deploymentManifest: Manifest;
  readonly catalog: IndustryPackCatalog | null;
  readonly handledFor: (manifest: Manifest) => ReadonlySet<string>;
  /**
   * Read on every decision rather than captured, because the handler registry is built after the
   * producers that read this source: until it is, nothing is registered and nothing is served,
   * which is the fail-closed answer for a producer asked before the listener opens.
   */
  readonly registered: () => ReadonlyMap<string, JobDeclaration>;
  /** Every job id this binary implements or declines by name (`ERP_KNOWN_JOB_IDS`). */
  readonly knownJobIds: ReadonlySet<string>;
  /** How long one company's answer is reused. A pack change is seen within this. Default 30 s. */
  readonly ttlMs?: number;
  readonly now?: () => number;
  /**
   * Told once per fresh answer that withholds (for a reason other than `not_handled`), cannot serve,
   * or runs a job on the company's own declaration — never with a record value.
   */
  readonly onWithheld?: (answer: TenantJobs) => void;
}

export const DEFAULT_TENANT_JOBS_TTL_MS = 30_000;

export function buildTenantJobSource(input: TenantJobSourceInput): TenantJobSource {
  const ttl = input.ttlMs ?? DEFAULT_TENANT_JOBS_TTL_MS;
  const now = input.now ?? (() => Date.now());
  const cache = new Map<
    string,
    { readonly expires: number; readonly answer: Promise<TenantJobs> }
  >();
  const listeners: ((tenantId: string | undefined) => void)[] = [];

  const compute = async (tenantId: string): Promise<TenantJobs> => {
    let served: { readonly serving: TenantServing; readonly manifest: Manifest | null };
    try {
      served = await input.served(tenantId);
    } catch (err) {
      if (err instanceof IndustryPackUnservable) {
        return { kind: "unservable", tenantId, reason: err.message, retryable: false };
      }
      return {
        kind: "unservable",
        tenantId,
        reason: `what this company is served could not be read (${err instanceof Error ? err.name : "error"})`,
        retryable: true,
      };
    }
    return decideTenantJobs({
      tenantId,
      serving: served.serving,
      manifest: served.manifest,
      deploymentManifest: input.deploymentManifest,
      catalog: input.catalog,
      handledFor: input.handledFor,
      registered: input.registered(),
      knownJobIds: input.knownJobIds,
    });
  };

  const jobsFor = (tenantId: string): Promise<TenantJobs> => {
    const at = now();
    const hit = cache.get(tenantId);
    if (hit !== undefined && hit.expires > at) return hit.answer;
    const answer = compute(tenantId).then((a) => {
      // A failed read is not remembered: the next ask reads again rather than serving nothing for a TTL.
      if (a.kind === "unservable" && a.retryable) cache.delete(tenantId);
      if (
        input.onWithheld !== undefined &&
        (a.kind === "unservable" ||
          a.withheld.some((w) => w.reason !== "not_handled") ||
          a.adapted.length > 0)
      ) {
        input.onWithheld(a);
      }
      return a;
    });
    cache.set(tenantId, { expires: at + ttl, answer });
    return answer;
  };

  return {
    jobsFor,
    async declarationsFor(tenantId) {
      const a = await jobsFor(tenantId);
      return a.kind === "served" ? a.jobs : [];
    },
    async declaredFor(tenantId) {
      const a = await jobsFor(tenantId);
      return a.kind === "served" ? a.declared : [];
    },
    async servedIdsFor(tenantId) {
      const a = await jobsFor(tenantId);
      return a.kind === "served" ? a.jobs.map((j) => j.id) : [];
    },
    async admits(tenantId, jobId) {
      const a = await jobsFor(tenantId);
      if (a.kind === "unservable")
        return { kind: "not_served", reason: a.reason, retryable: a.retryable };
      if (a.jobs.some((j) => j.id === jobId)) return { kind: "served" };
      const w = a.withheld.find((x) => x.jobId === jobId);
      return {
        kind: "not_served",
        reason:
          w !== undefined
            ? `${jobId} does not run for this company: ${TENANT_JOB_WITHHELD_DETAIL[w.reason]}`
            : `${jobId} is not declared by the manifest this company is served`,
        retryable: false,
      };
    },
    async declarationFor(tenantId, jobId) {
      const a = await jobsFor(tenantId);
      // A read that may heal is a throw, so the engine retries the run rather than running it under
      // the registered policy on a guess; an answer that will not heal runs nothing, so `null` serves.
      if (a.kind === "unservable") {
        if (a.retryable)
          throw new Error(`which jobs this company runs could not be read: ${a.reason}`);
        return null;
      }
      return a.jobs.find((j) => j.id === jobId) ?? null;
    },
    invalidate(tenantId) {
      if (tenantId === undefined) cache.clear();
      else cache.delete(tenantId);
      for (const listener of listeners) {
        try {
          listener(tenantId);
        } catch {
          // A consumer's own memo failing to clear must not stop this cache's invalidation.
        }
      }
    },
    onInvalidated(listener) {
      listeners.push(listener);
    },
  };
}

/** One sellable pack's own jobs, surveyed as they would run for a company holding it. */
export interface PackJobCoverage {
  readonly alias: string;
  /** The declarations the pack adds over the deployment's manifest. */
  readonly added: readonly string[];
  readonly survey: ManifestJobSurvey;
  /**
   * The pack's unservable jobs this binary declines on purpose, with the reason (ADR-0622). The
   * survey's own verdict for such a job is `handler_missing`, whose detail ("registering a handler is
   * the whole remedy") is false for a job that needs an outside client or connection — the three
   * pharma track-and-trace reporting jobs are done by `--track-trace`, not by a handler — so the boot
   * line says the binary's reason instead.
   */
  readonly declined: ReadonlyMap<string, string>;
}

/**
 * The line for one unservable job finding (ADR-0622): the binary's own reason when it declines the
 * job on purpose, else the survey's verdict and detail.
 */
export function formatUnservableJobFinding(
  finding: { readonly jobId: string; readonly verdict: string; readonly detail: string },
  declined: ReadonlyMap<string, string>,
): string {
  const reason = declined.get(finding.jobId);
  return reason !== undefined
    ? `${finding.jobId} (declined by this binary, not a missing handler): ${reason}`
    : `${finding.jobId} (${finding.verdict}): ${finding.detail}`;
}

/**
 * The jobs each sellable pack adds, classified against this binary's handlers under the pack's own
 * manifest and the producers this deployment mounts — so the boot says which pack jobs run for a
 * company holding the pack, where it used to say nothing about them at all.
 */
export function surveySellablePackJobs(input: {
  readonly catalog: IndustryPackCatalog;
  readonly handledFor: (manifest: Manifest) => ReadonlySet<string>;
  readonly registered: ReadonlyMap<string, JobDeclaration>;
  readonly producibleEventNames: (manifest: Manifest) => Iterable<string>;
  readonly mountedProducers: readonly JobProducer[];
  readonly servedOnlyProducers: readonly JobProducer[];
  /** This binary's own reason for declining a job under a manifest, or null (ADR-0622). */
  readonly declinedFor?: (manifest: Manifest, jobId: string) => string | null;
}): readonly PackJobCoverage[] {
  const deploymentJobs = input.catalog.deploymentManifest.jobs ?? {};
  const out: PackJobCoverage[] = [];
  for (const pack of [...input.catalog.packs.values()].sort((a, b) =>
    a.alias.localeCompare(b.alias),
  )) {
    const added = Object.values(pack.manifest.jobs ?? {}).filter(
      (j) => deploymentJobs[j.id] === undefined,
    );
    if (added.length === 0) continue;
    const handled = input.handledFor(pack.manifest);
    const declined = new Map<string, string>();
    for (const j of added) {
      if (handled.has(j.id)) continue;
      const reason = input.declinedFor?.(pack.manifest, j.id) ?? null;
      if (reason !== null) declined.set(j.id, reason);
    }
    out.push({
      alias: pack.alias,
      declined,
      added: added.map((j) => j.id),
      survey: surveyManifestJobs({
        jobs: added,
        handledJobIds: added
          .filter((j) => handled.has(j.id) && input.registered.has(j.id))
          .map((j) => j.id),
        producibleEventNames: input.producibleEventNames(pack.manifest),
        mountedProducers: input.mountedProducers,
        servedOnlyProducers: input.servedOnlyProducers,
      }),
    });
  }
  return out;
}

/** The boot lines for {@link surveySellablePackJobs}: one per pack, plus each unservable finding. */
export function formatPackJobCoverage(coverage: readonly PackJobCoverage[]): readonly string[] {
  const lines: string[] = [];
  for (const c of coverage) {
    lines.push(
      `${c.alias} (sold per company) adds ${c.added.length.toString()} job declaration(s): ` +
        `${c.survey.served.length.toString()} run for each company holding it` +
        (c.survey.served.length > 0 ? ` (${c.survey.served.join(", ")})` : "") +
        `, ${c.survey.unservable.length.toString()} cannot run; a lapsed pack's jobs stop`,
    );
  }
  return lines;
}

/**
 * The claim limits one company's runs are held to (ADR-0554): each job's `concurrency` and
 * `rateLimit` as the company declares it, else as the declaration its handler was registered under.
 *
 * The company's declaration wins outright for a job it runs — declaring the job without a
 * `concurrency` removes the limit for that company, because the declaration is the company's
 * governance (ADR-0548) and a field left out is a field the company did not ask for. A job that does
 * not run for the company (withheld, or the company unservable) keeps its registered limits: a run of
 * it already queued is claimed only to be refused by the handler, and must not be handed out faster
 * than the deployment's own declaration allows while that happens.
 */
export function companyJobClaimLimits(
  answer: TenantJobs | null,
  registered: ReadonlyMap<string, JobDeclaration>,
): readonly JobClaimLimit[] {
  const byId = new Map<string, JobDeclaration>(registered);
  if (answer !== null && answer.kind === "served")
    for (const job of answer.jobs) byId.set(job.id, job);
  return jobClaimLimits(byId.values());
}

/**
 * The `[jobs]` line for a worker confined by row-level security on `meta.job_runs` (ADR-0440).
 *
 * The statuses it names are **derived** from the claim's own exclusion set rather than written out,
 * because ADR-0440 recorded the hand-written clause going wrong once ("non-deleted tenant", while the
 * claim's behaviour had moved on) and ADR-0586 measured that every tenant status but `deleted` is
 * visited: a status added to the lifecycle, or removed from the claim, now changes the sentence.
 */
export function formatConfinedJobClaimLine(role: string): string {
  const excluded: readonly string[] = JOB_CLAIM_EXCLUDED_TENANT_STATUSES;
  const claimedInactive = TENANT_LIFECYCLE_STATES.filter(
    (s) => s !== "active" && !excluded.includes(s),
  );
  const list =
    claimedInactive.length <= 1
      ? claimedInactive.join("")
      : `${claimedInactive.slice(0, -1).join(", ")} or ${claimedInactive[claimedInactive.length - 1]!}`;
  return (
    `[jobs] row-level security confines '${role}' on meta.job_runs, so the job worker claims one tenant` +
    " at a time under each tenant's own context, each in its own transaction (ADR-0611), and visits only" +
    " the tenants the due-work probe names when it is installed (ADR-0623); a tenant whose claim raises" +
    " is rolled back and named, and the others are still claimed." +
    (claimedInactive.length > 0
      ? ` A ${list} tenant is still claimed, and its runs are refused by the writer, not left pending;`
      : "") +
    ` a ${excluded.join(" or ")} tenant is not visited, because its queue was erased with it`
  );
}

/** The boot line naming what the claim enforces for the registered declarations, said either way. */
export function formatJobClaimLimits(registered: Iterable<JobDeclaration>): string {
  const limits = jobClaimLimits(registered);
  const concurrent = limits
    .filter((l) => l.concurrency !== null)
    .map((l) => `${l.jobId}=${String(l.concurrency)}`);
  const rated = limits
    .filter((l) => l.rate !== null)
    .map((l) => `${l.jobId}=${String(l.rate?.limit)}/${String(l.rate?.windowMs)}ms`);
  const finer = limits.filter((l) => l.keyFinerThanCompany).map((l) => l.jobId);
  return (
    "[jobs] claim limits, per company and per job, enforced in the claim under an advisory lock so " +
    `replicas cannot together exceed them: concurrency ${concurrent.length > 0 ? concurrent.join(", ") : "none"}; ` +
    `rate ${rated.length > 0 ? rated.join(", ") : "none"}` +
    (finer.length > 0
      ? `; held at the company though declared per a finer key (stricter than declared): ${finer.join(", ")}`
      : "") +
    ". A company's own design may redeclare either, and its runs are held to its own"
  );
}
