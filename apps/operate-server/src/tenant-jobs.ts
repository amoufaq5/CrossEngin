import { surveyManifestJobs, type JobDeclaration, type JobProducer, type ManifestJobSurvey } from "@crossengin/jobs";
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
export const TENANT_JOB_WITHHELD_REASONS = ["pack_lapsed", "not_handled", "declaration_differs"] as const;
export type TenantJobWithheldReason = (typeof TENANT_JOB_WITHHELD_REASONS)[number];

/** What each reason means, said where the withheld job is reported. A total map. */
export const TENANT_JOB_WITHHELD_DETAIL: Readonly<Record<TenantJobWithheldReason, string>> = Object.freeze({
  pack_lapsed:
    "the company's industry pack is lapsed (removed while it still holds the pack's records), so the pack's jobs stop with its writes",
  not_handled: "this binary has no handler for it under the company's manifest",
  declaration_differs:
    "the company's manifest declares it differently from the declaration this binary registered its handler under, so its retry policy and failure strategy would not be the ones it declared",
});

export interface WithheldTenantJob {
  readonly jobId: string;
  readonly reason: TenantJobWithheldReason;
}

export type TenantJobs =
  | {
      readonly kind: "served";
      readonly tenantId: string;
      /** Where the manifest came from: the deployment's own, an industry pack, or the company's design. */
      readonly source: "deployment" | "pack" | "design";
      readonly pack: { readonly alias: string; readonly status: IndustryPackStatus } | null;
      /** The declarations that run for this company, in the manifest's own order. */
      readonly jobs: readonly JobDeclaration[];
      /**
       * What the company's manifest declares, less what a lapsed pack withholds: the set an invocation
       * is matched against, so an action whose job this binary does not serve is still answered
       * `not_served` (409) and not `no_listener` (404).
       */
      readonly declared: readonly JobDeclaration[];
      readonly withheld: readonly WithheldTenantJob[];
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
  const deploymentJobs = input.deploymentManifest.jobs ?? {};
  const lapsed = serving.pack?.status === "lapsed";
  const handled = input.handledFor(manifest);
  const jobs: JobDeclaration[] = [];
  const declared: JobDeclaration[] = [];
  const withheld: WithheldTenantJob[] = [];
  for (const job of Object.values(manifest.jobs ?? {})) {
    const fromDeployment = deploymentJobs[job.id];
    // A lapsed pack's own jobs stop: those the deployment does not declare, or declares differently.
    const contributedByPack = fromDeployment === undefined || JSON.stringify(fromDeployment) !== JSON.stringify(job);
    if (lapsed && contributedByPack) {
      withheld.push({ jobId: job.id, reason: "pack_lapsed" });
      continue;
    }
    declared.push(job);
    const registered = input.registered.get(job.id);
    if (!handled.has(job.id) || registered === undefined) {
      withheld.push({ jobId: job.id, reason: "not_handled" });
      continue;
    }
    if (JSON.stringify(registered) !== JSON.stringify(job)) {
      withheld.push({ jobId: job.id, reason: "declaration_differs" });
      continue;
    }
    jobs.push(job);
  }
  return {
    kind: "served",
    tenantId: input.tenantId,
    source,
    pack: serving.pack === null ? null : { alias: serving.pack.alias, status: serving.pack.status },
    jobs,
    declared,
    withheld,
  };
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
  /** How long one company's answer is reused. A pack change is seen within this. Default 30 s. */
  readonly ttlMs?: number;
  readonly now?: () => number;
  /** Told once per fresh answer that withholds or cannot serve, never with a record value. */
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
    });
  };

  const jobsFor = (tenantId: string): Promise<TenantJobs> => {
    const at = now();
    const hit = cache.get(tenantId);
    if (hit !== undefined && hit.expires > at) return hit.answer;
    const answer = compute(tenantId).then((a) => {
      // A failed read is not remembered: the next ask reads again rather than serving nothing for a TTL.
      if (a.kind === "unservable" && a.retryable) cache.delete(tenantId);
      if (input.onWithheld !== undefined && (a.kind === "unservable" || a.withheld.some((w) => w.reason !== "not_handled"))) {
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
