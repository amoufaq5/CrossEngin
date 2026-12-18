import {
  DATA_CLASSES,
  surveyManifestJobs,
  type DataClass,
  type JobDeclaration,
  type JobProducer,
  type ManifestJobSurvey,
} from "@crossengin/jobs";
import type { Manifest } from "@crossengin/kernel/manifest";

import { IndustryPackUnservable, type IndustryPackCatalog, type IndustryPackStatus, type TenantServing } from "./industry-packs.js";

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
export const TENANT_JOB_WITHHELD_DETAIL: Readonly<Record<TenantJobWithheldReason, string>> = Object.freeze({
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
 *   `onFailure` (read per run through `JobHandlerRegistration.governanceFor`), `name`, `description`,
 *   `idempotent`, `deprecated` (every producer skips a deprecated declaration), and a data class
 *   raised.
 * - **Declared and read by nothing** (`inert`): `concurrency` and `rateLimit`, which no producer and
 *   no engine in this repository enforces for any company; and `invokeRoles`, which the invoke route
 *   reads from the deployment's manifest only.
 * - **Withheld**: a different trigger kind, a different `eventName`, `afterEvent` or `action`, any
 *   difference in a `workflow` or `cdc` trigger, and a lowered data class.
 */
export type JobDeclarationComparison =
  | { readonly kind: "runs"; readonly adapted: readonly string[]; readonly inert: readonly string[] }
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
const JOB_FIELD_SIDE: Readonly<Record<keyof JobDeclaration, "identity" | "trigger" | "adapted" | "inert" | "data_class">> = {
  id: "identity",
  trigger: "trigger",
  name: "adapted",
  description: "adapted",
  retry: "adapted",
  onFailure: "adapted",
  idempotent: "adapted",
  deprecated: "adapted",
  concurrency: "inert",
  rateLimit: "inert",
  invokeRoles: "inert",
  inputDataClass: "data_class",
  outputDataClass: "data_class",
};

/** Pure: how `declared` (a company's) stands against `registered` (the handler's). */
export function compareJobDeclaration(registered: JobDeclaration, declared: JobDeclaration): JobDeclarationComparison {
  const adapted: string[] = [];
  const inert: string[] = [];
  const triggerDiffs: string[] = [];
  const lowered: string[] = [];
  for (const key of Object.keys(JOB_FIELD_SIDE) as (keyof JobDeclaration)[]) {
    const side = JOB_FIELD_SIDE[key];
    if (side === "identity" || !differs(registered[key], declared[key])) continue;
    switch (side) {
      case "adapted":
        adapted.push(key);
        break;
      case "inert":
        inert.push(key);
        break;
      case "data_class":
        if (dataClassRank(declared[key] as DataClass | undefined) < dataClassRank(registered[key] as DataClass | undefined)) {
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
  if (triggerDiffs.length > 0) return { kind: "withheld", reason: "trigger_differs", fields: triggerDiffs };
  if (lowered.length > 0) return { kind: "withheld", reason: "data_class_lowered", fields: lowered };
  return { kind: "runs", adapted: adapted.sort(), inert: inert.sort() };
}

export interface WithheldTenantJob {
  readonly jobId: string;
  readonly reason: TenantJobWithheldReason;
}

/** A job that runs for a company on a declaration that differs from the registered one. */
export interface AdaptedTenantJob {
  readonly jobId: string;
  /** The fields honoured from the company's own declaration (its schedule, its retry policy, …). */
  readonly adapted: readonly string[];
  /** The fields the company declares differently that nothing in this deployment reads. */
  readonly inert: readonly string[];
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
    if (comparison.adapted.length > 0 || comparison.inert.length > 0) {
      adapted.push({ jobId: job.id, adapted: comparison.adapted, inert: comparison.inert });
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
      reason: "the company's activated design cannot be resolved, so no manifest says which jobs it declares",
      retryable: false,
    };
  }
  const pack = serving.pack === null ? null : input.catalog?.packs.get(serving.pack.alias) ?? null;
  const source: "deployment" | "pack" | "design" =
    serving.stored === null ? "deployment" : pack !== null && serving.stored === pack.manifest ? "pack" : "design";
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
      .map((j) => adaptedById.get(j.id) ?? { jobId: j.id, adapted: [], inert: [] }),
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

/** Whether a design's job report says anything a person should act on: a job that will not run, or a field nothing reads. */
export function designJobReportHasFinding(report: DesignJobReport): boolean {
  return report.withheld.length > 0 || report.runs.some((r) => r.inert.length > 0);
}

/** The report as sentences, one per job, with no record value — for a log line or a response. */
export function formatDesignJobReport(report: DesignJobReport): readonly string[] {
  const lines: string[] = [];
  for (const w of report.withheld) lines.push(`${w.jobId} will not run (${w.reason}): ${w.detail}`);
  for (const r of report.runs) {
    const own = r.adapted.length > 0 ? ` on its own ${r.adapted.join(", ")}` : "";
    const inert =
      r.inert.length > 0
        ? `; its ${r.inert.join(", ")} ${r.inert.length === 1 ? "is" : "are"} declared and read by nothing in this deployment` +
          (r.inert.includes("invokeRoles") ? " (invoke roles come from the deployment's manifest)" : "")
        : "";
    lines.push(`${r.jobId} runs${own}${inert}`);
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
}

export interface TenantJobSourceInput {
  /** The company's serving and resolved manifest — `TenantServingResolver.servedManifestFor`. */
  readonly served: (tenantId: string) => Promise<{ readonly serving: TenantServing; readonly manifest: Manifest | null }>;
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
  const cache = new Map<string, { readonly expires: number; readonly answer: Promise<TenantJobs> }>();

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
        (a.kind === "unservable" || a.withheld.some((w) => w.reason !== "not_handled") || a.adapted.length > 0)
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
      if (a.kind === "unservable") return { kind: "not_served", reason: a.reason, retryable: a.retryable };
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
        if (a.retryable) throw new Error(`which jobs this company runs could not be read: ${a.reason}`);
        return null;
      }
      return a.jobs.find((j) => j.id === jobId) ?? null;
    },
    invalidate(tenantId) {
      if (tenantId === undefined) cache.clear();
      else cache.delete(tenantId);
    },
  };
}

/** One sellable pack's own jobs, surveyed as they would run for a company holding it. */
export interface PackJobCoverage {
  readonly alias: string;
  /** The declarations the pack adds over the deployment's manifest. */
  readonly added: readonly string[];
  readonly survey: ManifestJobSurvey;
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
}): readonly PackJobCoverage[] {
  const deploymentJobs = input.catalog.deploymentManifest.jobs ?? {};
  const out: PackJobCoverage[] = [];
  for (const pack of [...input.catalog.packs.values()].sort((a, b) => a.alias.localeCompare(b.alias))) {
    const added = Object.values(pack.manifest.jobs ?? {}).filter((j) => deploymentJobs[j.id] === undefined);
    if (added.length === 0) continue;
    const handled = input.handledFor(pack.manifest);
    out.push({
      alias: pack.alias,
      added: added.map((j) => j.id),
      survey: surveyManifestJobs({
        jobs: added,
        handledJobIds: added.filter((j) => handled.has(j.id) && input.registered.has(j.id)).map((j) => j.id),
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
