import { createHash } from "node:crypto";

import { cronPrevOnOrBefore } from "@crossengin/jobs";

import {
  buildDeclaredReportReadyDispatch,
  declaredReportNoticeKind,
  declaredReportSlotText,
  type NoticeRecorder,
} from "./automation-notices.js";
import type { DeclaredDeliveryRun, ReportBuilderRunner } from "./report-builder-routes.js";
import type {
  DeclaredMachineFormat,
  DeclaredStorageDelivery,
  DeclaredWebhookDelivery,
} from "./report-declared.js";
import {
  DECLARED_DELIVERY_MAX_BYTES,
  DECLARED_SLOT_ABANDONED_AFTER_MS,
  declaredDeliveryExpiry,
  declaredDeliveryId,
  declaredSlotExpiry,
  DeclaredObjectLockBusy,
  type DeclaredDeliveryWrite,
  type DeclaredObjectRef,
  type DeclaredReportStorePort,
} from "./report-declared-store.js";
import {
  personPrincipal,
  type ReportPeoplePort,
  type ReportRunnerResolution,
} from "./report-schedule-runner.js";

/**
 * Running a manifest's declared reports on the schedule they declare (ADR-0620, ADR-0628).
 *
 * A saved report's schedule is its owner's, and a run carries the owner's authority (ADR-0582). A
 * declared report has no owner: it is part of the company's design, and running it as anyone — the job
 * actor, an administrator — would hand its rows to recipients under somebody else's grants. So the rule
 * here is that **every run is some person's own**:
 *
 *  - an `email` address that is an **active person of the company** is a recipient — looked up by the
 *    address itself, so a company of any size is matched whole — and their report is run **as them**,
 *    with their own roles at the moment it runs. They get a notice and a **stored delivery**: the run's
 *    own answer, which only they open, and only while every column it shows is one they may still
 *    read. An address that is nobody here is counted and skipped, never mailed;
 *  - an `r2` delivery writes each such recipient's own result to the deployment's object storage, under
 *    the company's prefix — a copy of what a person was sent, so it needs a person recipient;
 *  - a `webhook` delivery is run as the person who **registered the receiving endpoint** and subscribed
 *    it to `report.delivered`, and is queued through the outbound webhook layer (ADR-0567), which signs
 *    it with that endpoint's own secret and retries it.
 *
 * A body that leaves for storage or a webhook carries no value of a field the manifest classifies as
 * sensitive: those places do not check anybody's access when they are read.
 *
 * **A slot runs once across every replica.** It is claimed in `meta.declared_report_slots` before
 * anything is read; the replica whose claim lands runs it, every other replica moves on. A slot is the
 * latest cron occurrence at or before now, in the declared time zone, no older than
 * `DECLARED_SCHEDULE_LOOKBACK_MS`, so a slot missed while no replica ran runs once on the next tick,
 * and a report is not sent once per missed slot. A gateway that cannot answer hands the claim back, and
 * a claim whose process died is taken again after an hour; either way a destination already recorded
 * for the slot is not delivered twice, and each notice's idempotency key — the recipient, the report
 * and the slot — records it once.
 */

/** How old a slot may be and still run: one day, so a restart across the slot runs it once. */
export const DECLARED_SCHEDULE_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** The largest body queued for a webhook. */
export const DECLARED_WEBHOOK_MAX_BYTES = 1024 * 1024;
/** The event a webhook endpoint subscribes to for scheduled declared reports. */
export const DECLARED_REPORT_WEBHOOK_EVENT = "report.delivered";

/** The deployment's object storage, as a declared report's `r2` delivery writes to it. */
export interface DeclaredStoragePort {
  readonly bucket: string;
  /** `OBJECT_STORAGE_KEY_PREFIX`; a tenant's objects sit under `<prefix>t_<tenant>/`. */
  readonly keyPrefix: string;
  /**
   * Earlier key prefixes (`OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES`, ADR-0647) whose keys the sweep may
   * still delete, so an object written before the prefix changed is not stranded. `""` is a deployment
   * that once had no prefix.
   */
  readonly previousKeyPrefixes: readonly string[];
  /**
   * Every bucket the sweep may delete in: `bucket`, then earlier ones declared
   * (`OBJECT_STORAGE_PREVIOUS_BUCKETS`, ADR-0647). A row naming any other bucket is kept and reported.
   */
  readonly removableBuckets: readonly string[];
  /** Writes one object; `signal` aborts the request (ADR-0657), and an abort rejects. */
  put(key: string, body: string, contentType: string, signal?: AbortSignal): Promise<void>;
  /**
   * Deletes one object in one of `removableBuckets`; an object already gone is not an error. In a
   * versioned bucket every version and delete marker of the key is deleted (ADR-0647), because a plain
   * delete there removes nothing; answers which of the two it did. `signal` aborts every request the
   * delete makes (ADR-0663), and an abort rejects.
   */
  remove(ref: DeclaredObjectRef, signal?: AbortSignal): Promise<"deleted" | "versions_deleted">;
}

/**
 * How long a declared report's object write may take (ADR-0657). A run writing a key that repeats
 * across slots holds the object's lock and one database connection for the whole write, so a store
 * that stops answering would otherwise hold both for as long as it stays silent. Past this the request
 * is aborted, the delivery is refused `r2_put_timed_out`, and the lock is released with the slot run.
 */
export const DECLARED_OBJECT_PUT_TIMEOUT_MS = 60_000;
/**
 * How long the sweep's delete of one object may take under that object's lock (ADR-0663) — the same
 * bound as a write, for the write's reason: the sweep holds the lock and a database connection for the
 * whole delete, and in a versioned bucket a delete is a listing and one or more batch requests. Past it
 * every request is aborted, the delete counts as failed, its row is kept and the next sweep asks again.
 */
export const DECLARED_OBJECT_REMOVE_TIMEOUT_MS = DECLARED_OBJECT_PUT_TIMEOUT_MS;
/**
 * How long a run or a sweep waits for an object's lock (ADR-0657): the longest a holder can keep it —
 * one bounded write, and the delivery row recorded after it — with a margin. Past it a run refuses the
 * delivery `r2_object_busy` and a sweep counts a failed delete for the next sweep, so neither waits on
 * a holder for ever.
 */
export const DECLARED_OBJECT_LOCK_WAIT_MARGIN_MS = 30_000;

/** Expired stored objects one sweep removes from storage; the rest wait for the next sweep. */
export const DECLARED_OBJECT_SWEEP_BATCH = 500;

/** What one tenant's sweep did to the objects its expired storage deliveries pointed at (ADR-0637). */
export interface DeclaredObjectSweep {
  readonly tenantId: string;
  /** Objects deleted from the deployment's storage. */
  readonly removed: number;
  /** Of `removed`, those in a versioned bucket, deleted version by version (ADR-0647). */
  readonly versionsRemoved: number;
  /** Deletes that failed; their rows are kept and the next sweep tries again. */
  readonly failed: number;
  /**
   * Objects in a bucket this deployment does not declare (ADR-0647): it cannot reach them, so their
   * rows are kept and they are reported on every sweep until the bucket is declared or the rows go.
   */
  readonly otherBucket: number;
  /**
   * Keys outside every own prefix this deployment declares (or with a `.`/`..` segment), which no sweep
   * deletes; their rows are kept and reported (ADR-0647; they were dropped before).
   */
  readonly outsidePrefix: number;
  /** Objects left in storage because this deployment has no object storage now; their rows are dropped. */
  readonly notReachable: number;
}

export type DeclaredWebhookEndpoint =
  | { readonly kind: "endpoint"; readonly endpointId: string; readonly ownerId: string }
  | { readonly kind: "not_registered" }
  | { readonly kind: "not_subscribed" };

/** The outbound webhook layer, as a declared report's `webhook` delivery reaches it (ADR-0567). */
export interface DeclaredWebhookPort {
  /** The company's enabled webhook endpoint registered for exactly this URL, or why there is none. */
  endpointFor(tenantId: string, url: string): Promise<DeclaredWebhookEndpoint>;
  /** Queues one signed delivery to the endpoint; a repeat for the same report and slot queues nothing. */
  queue(
    tenantId: string,
    endpointId: string,
    event: {
      readonly reportId: string;
      readonly slot: Date;
      readonly format: DeclaredMachineFormat;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly rowsTotal: number;
    },
  ): Promise<void>;
}

/** Who an email address is here: one lookup by the address, never a scan of the company's people. */
export interface DeclaredPeoplePort extends ReportPeoplePort {
  userIdByEmail(email: string): Promise<string | null>;
}

export interface DeclaredScheduleDeps {
  readonly runnerFor: (tenantId: string) => Promise<ReportRunnerResolution>;
  readonly people: DeclaredPeoplePort;
  readonly notices: NoticeRecorder;
  readonly store: DeclaredReportStorePort;
  /** `--report-run-retention-days`: how long a stored delivery is kept. */
  readonly retentionDays: number;
  /** The manifest's default language, for a person who set none. */
  readonly defaultLocale: string;
  /** This process, as a claim names it. */
  readonly replicaId: string;
  /** Null when the deployment has no object storage: an `r2` delivery is refused by name. */
  readonly storage: DeclaredStoragePort | null;
  /** Null when `--integrations` is off: a `webhook` delivery is refused by name. */
  readonly webhooks: DeclaredWebhookPort | null;
  /** Told what a sweep did to stored objects, when it touched any. */
  readonly onObjectSweep?: (sweep: DeclaredObjectSweep) => void;
  /** The object write's bound; `DECLARED_OBJECT_PUT_TIMEOUT_MS` when absent (ADR-0657). */
  readonly objectPutTimeoutMs?: number;
  /** The sweep's delete bound; `DECLARED_OBJECT_REMOVE_TIMEOUT_MS` when absent (ADR-0663). */
  readonly objectRemoveTimeoutMs?: number;
  /**
   * The wait for an object's lock; the longer of the write's and the delete's bounds plus
   * `DECLARED_OBJECT_LOCK_WAIT_MARGIN_MS` when absent.
   */
  readonly objectLockWaitMs?: number;
  readonly now?: () => Date;
}

/** One declared schedule's run for one slot. */
export interface DeclaredScheduleRun {
  readonly tenantId: string;
  readonly reportId: string;
  readonly slot: string;
  /** Another replica holds this slot; nothing was run here. */
  readonly claimedElsewhere: boolean;
  /** An abandoned or released claim was taken again, so some destinations were already delivered. */
  readonly retaken: boolean;
  /** Recipients given a stored delivery and a notice for this slot by this run. */
  readonly notified: number;
  /** Destinations an earlier claim of this slot already recorded. */
  readonly alreadyNotified: number;
  /** Destinations whose run was empty under `suppressIfEmpty`. */
  readonly suppressed: number;
  /** Addresses that are no active person of the company. */
  readonly notPeople: number;
  /** People the report did not run for (its grant, their list grant, the plan). */
  readonly refused: number;
  /** Objects written to the deployment's storage. */
  readonly stored: number;
  /** Webhook deliveries queued. */
  readonly webhooksQueued: number;
  /** Storage and webhook destinations refused, with the reason recorded on the delivery. */
  readonly channelRefusals: readonly string[];
}

function requestIdFor(reportId: string, slot: Date, n: number): string {
  const tag = reportId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  return `req_declared_${tag}_${slot.getTime().toString(36)}_${n.toString()}`;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** A webhook declaration's identity, never its URL (which may carry a token in its query). */
function webhookTag(url: string): string {
  return sha256Hex(url).slice(0, 32);
}

const SEGMENT_SAFE = /[^A-Za-z0-9._-]+/g;

/**
 * Whether a storage template can render one key for two different slots: it names no `{slot}`. Such a
 * key is the newest object for every slot that writes it, so its write and the sweep's delete are
 * serialised on the object's lock (ADR-0647). `{date}` alone is not enough to make a key unique (an
 * hourly schedule writes it 24 times a day), so only `{slot}` does.
 */
export function declaredKeyRepeatsAcrossSlots(pathTemplate: string): boolean {
  return !pathTemplate.includes("{slot}");
}

/**
 * Where one recipient's copy of one slot is written: `<prefix>t_<tenant>/reports/<path>/<person>.<fmt>`.
 * The company's own prefix always comes first and the path is cleaned segment by segment, so no
 * template can write outside the company's prefix or into another company's.
 */
export function declaredObjectKey(
  storage: Pick<DeclaredStoragePort, "keyPrefix">,
  tenantId: string,
  delivery: Pick<DeclaredStorageDelivery, "pathTemplate">,
  input: {
    readonly reportId: string;
    readonly slot: Date;
    readonly recipientId: string;
    readonly format: DeclaredMachineFormat;
  },
): string {
  const rendered = delivery.pathTemplate
    .replace(/\{reportId\}/g, input.reportId)
    .replace(/\{date\}/g, input.slot.toISOString().slice(0, 10))
    .replace(/\{slot\}/g, declaredReportSlotText(input.slot));
  const segments = rendered
    .split("/")
    .map((s) => s.replace(SEGMENT_SAFE, "-").replace(/^-+|-+$/g, ""))
    .filter((s) => s.length > 0 && s !== "." && s !== "..")
    .map((s) => s.slice(0, 120));
  const path = segments.length === 0 ? input.reportId : segments.join("/");
  return `${storage.keyPrefix}t_${tenantId}/reports/${path}/${input.recipientId}.${input.format}`;
}

/**
 * What a destination hands its record callback: the slot's facts are filled in by the callback, and
 * `objectBucket` is given only by a storage delivery whose destination is an object key.
 */
type DeliveryRecordInput = Omit<
  DeclaredDeliveryWrite,
  "id" | "slotId" | "reportId" | "slot" | "expiresAt" | "objectBucket"
> & { readonly objectBucket?: string };

interface Counters {
  notified: number;
  alreadyNotified: number;
  suppressed: number;
  notPeople: number;
  refused: number;
  stored: number;
  webhooksQueued: number;
  channelRefusals: string[];
}

/**
 * Runs every due declared schedule of one tenant, once per slot across every replica. Returns what
 * each run did; never throws for a refusal, and a store failure propagates for the caller's log after
 * the claim is handed back.
 */
export class DeclaredReportScheduleRunner {
  /** Slots this process finished, and slots another replica held when last asked, with when. */
  private readonly lastSlot = new Map<
    string,
    { readonly slot: number; readonly askedAt: number }
  >();

  constructor(private readonly deps: DeclaredScheduleDeps) {
    for (const [name, ms] of [
      ["objectPutTimeoutMs", deps.objectPutTimeoutMs],
      ["objectRemoveTimeoutMs", deps.objectRemoveTimeoutMs],
      ["objectLockWaitMs", deps.objectLockWaitMs],
    ] as const) {
      if (ms !== undefined && (!Number.isInteger(ms) || ms < 1))
        throw new Error(`${name} must be a positive integer`);
    }
  }

  private objectPutTimeoutMs(): number {
    return this.deps.objectPutTimeoutMs ?? DECLARED_OBJECT_PUT_TIMEOUT_MS;
  }

  private objectRemoveTimeoutMs(): number {
    return this.deps.objectRemoveTimeoutMs ?? DECLARED_OBJECT_REMOVE_TIMEOUT_MS;
  }

  private objectLockWaitMs(): number {
    return (
      this.deps.objectLockWaitMs ??
      Math.max(this.objectPutTimeoutMs(), this.objectRemoveTimeoutMs()) +
        DECLARED_OBJECT_LOCK_WAIT_MARGIN_MS
    );
  }

  /**
   * Removes the tenant's slots and deliveries past the retention period, and with them the objects an
   * expired storage delivery wrote (ADR-0637): `--report-run-retention-days` says how long a delivery
   * is kept, and a copy in storage is a delivery. Only a key under the company's own
   * `<prefix>t_<tenant>/reports/` is ever deleted, whatever a row says; a delete that fails keeps its
   * row, so the next sweep tries again rather than forgetting the object.
   */
  async sweep(tenantId: string, now: string): Promise<number> {
    const store = this.deps.store;
    const storage = this.deps.storage;
    if (storage === null) {
      // Nothing here can ever reach the objects, so the rows go and the log says how many objects
      // were left to the bucket's own lifecycle rule (ADR-0637).
      const expired = await store.expiredObjects(tenantId, now, null, DECLARED_OBJECT_SWEEP_BATCH);
      const rows = await store.sweep(tenantId, now, null, null);
      const notReachable = expired.reachable.length;
      if (notReachable > 0)
        this.deps.onObjectSweep?.({
          tenantId,
          removed: 0,
          versionsRemoved: 0,
          failed: 0,
          otherBucket: 0,
          outsidePrefix: 0,
          notReachable,
        });
      return rows;
    }
    const legacyBucket = storage.bucket;
    const ownPrefixes = [storage.keyPrefix, ...storage.previousKeyPrefixes].map(
      (p) => `${p}t_${tenantId}/reports/`,
    );
    const expired = await store.expiredObjects(
      tenantId,
      now,
      { buckets: storage.removableBuckets, legacyBucket, ownPrefixes },
      DECLARED_OBJECT_SWEEP_BATCH,
    );
    let removed = 0;
    let versionsRemoved = 0;
    let failed = 0;
    const released: DeclaredObjectRef[] = [];
    for (const ref of expired.reachable) {
      // The store's scope test is repeated here, because a row is the tenant's to edit and the store
      // may be one this code does not control: only an own key in a declared bucket is ever deleted.
      if (
        !storage.removableBuckets.includes(ref.bucket) ||
        !ownPrefixes.some((p) => ref.key.startsWith(p)) ||
        ref.key.split("/").some((seg) => seg === "." || seg === "..")
      )
        continue;
      try {
        // Under the object's lock, and only if no unexpired row names it now: a run writing a key that
        // repeats across slots holds the same lock until its row is recorded (ADR-0647), so the check
        // sees that row or the run writes after the delete — never a delete of what it just wrote.
        const outcome = await store.withObjectLock(
          tenantId,
          ref,
          async () => {
            if (await store.objectLive(tenantId, ref, legacyBucket, now)) return "live" as const;
            // Bounded (ADR-0663): a store that stops answering would otherwise hold this lock and the
            // connection under it for as long as it stayed silent.
            return removeWithin(storage, ref, this.objectRemoveTimeoutMs());
          },
          // A run holding the key gives it up within its bounded write (ADR-0657); a sweep waiting
          // longer than that counts a failed delete and the next sweep asks again.
          { waitMs: this.objectLockWaitMs() },
        );
        if (outcome === "live") continue;
        if (outcome === "timed_out") {
          failed += 1;
          continue;
        }
        removed += 1;
        if (outcome === "versions_deleted") versionsRemoved += 1;
        released.push(ref);
      } catch {
        failed += 1;
      }
    }
    const rows = await store.sweep(tenantId, now, released, legacyBucket);
    if (removed + failed + expired.otherBucket + expired.outsidePrefix > 0)
      this.deps.onObjectSweep?.({
        tenantId,
        removed,
        versionsRemoved,
        failed,
        otherBucket: expired.otherBucket,
        outsidePrefix: expired.outsidePrefix,
        notReachable: 0,
      });
    return rows;
  }

  async runTenant(tenantId: string): Promise<readonly DeclaredScheduleRun[]> {
    const now = (this.deps.now ?? ((): Date => new Date()))();
    const resolved = await this.deps.runnerFor(tenantId);
    if (resolved.kind === "unavailable") return [];
    const runner = resolved.runner;
    const out: DeclaredScheduleRun[] = [];
    for (const entry of runner.declaredSchedules()) {
      const slot = cronPrevOnOrBefore(entry.schedule.cron, now, entry.schedule.timezone);
      if (slot === null || now.getTime() - slot.getTime() > DECLARED_SCHEDULE_LOOKBACK_MS) continue;
      const key = `${tenantId}:${entry.reportId}`;
      const last = this.lastSlot.get(key);
      // A slot already done here, or held elsewhere and asked about within the hour, is not asked again:
      // a holder that dies is noticed when its claim is an hour old.
      if (
        last !== undefined &&
        last.slot === slot.getTime() &&
        now.getTime() - last.askedAt < DECLARED_SLOT_ABANDONED_AFTER_MS
      )
        continue;
      const claim = await this.deps.store.claimSlot(tenantId, {
        reportId: entry.reportId,
        slot: slot.toISOString(),
        claimedBy: this.deps.replicaId,
        now: now.toISOString(),
        expiresAt: declaredSlotExpiry(now, this.deps.retentionDays),
      });
      if (claim.kind === "taken") {
        this.lastSlot.set(key, { slot: slot.getTime(), askedAt: now.getTime() });
        out.push(emptyRun(tenantId, entry.reportId, slot, true, false));
        continue;
      }
      let ran: DeclaredScheduleRun | null;
      try {
        ran = await this.runSlot(runner, tenantId, entry, slot, claim, now);
      } catch (err) {
        await this.deps.store
          .releaseSlot(tenantId, claim.slotId, this.deps.replicaId)
          .catch(() => undefined);
        throw err;
      }
      // A gateway that could not answer hands the slot back for the next tick rather than spending it.
      if (ran === null) {
        await this.deps.store.releaseSlot(tenantId, claim.slotId, this.deps.replicaId);
        continue;
      }
      await this.deps.store.finishSlot(tenantId, claim.slotId, {
        claimedBy: this.deps.replicaId,
        delivered: ran.notified + ran.stored + ran.webhooksQueued,
        skipped: ran.suppressed + ran.notPeople + ran.refused + ran.channelRefusals.length,
        now: now.toISOString(),
      });
      this.lastSlot.set(key, { slot: slot.getTime(), askedAt: Number.POSITIVE_INFINITY });
      out.push(ran);
    }
    return out;
  }

  private async runSlot(
    runner: ReportBuilderRunner,
    tenantId: string,
    entry: ReturnType<ReportBuilderRunner["declaredSchedules"]>[number],
    slot: Date,
    claim: { readonly slotId: string; readonly retaken: boolean },
    now: Date,
  ): Promise<DeclaredScheduleRun | null> {
    const deps = this.deps;
    const c: Counters = {
      notified: 0,
      alreadyNotified: 0,
      suppressed: 0,
      notPeople: 0,
      refused: 0,
      stored: 0,
      webhooksQueued: 0,
      channelRefusals: [],
    };
    const done = claim.retaken
      ? await deps.store.deliveryKeys(tenantId, claim.slotId)
      : new Set<string>();
    const base = {
      slotId: claim.slotId,
      reportId: entry.reportId,
      slot: slot.toISOString(),
      expiresAt: declaredDeliveryExpiry(now, deps.retentionDays),
    };
    // Only a storage delivery names an object, and it says which bucket; every other row names none.
    const record = (d: DeliveryRecordInput): Promise<string | null> =>
      deps.store.recordDelivery(tenantId, {
        ...base,
        ...d,
        objectBucket: d.objectBucket ?? null,
        id: declaredDeliveryId(tenantId, claim.slotId, d.deliveryKey),
      });
    let n = 0;

    for (const email of entry.schedule.recipients) {
      const userId = await deps.people.userIdByEmail(email);
      if (userId === null) {
        c.notPeople += 1;
        continue;
      }
      // Read again per run, so a role taken away since the last slot is honoured.
      const standing = await deps.people.standing(tenantId, userId);
      if (standing.kind !== "active") {
        c.notPeople += 1;
        continue;
      }
      const personKey = `person:${userId}`;
      const storageKeys = entry.schedule.storage.flatMap((s, i) =>
        s.formats.map((format) => ({ key: `r2:${i.toString()}:${format}:${userId}`, s, format })),
      );
      const missingPerson = !done.has(personKey);
      const missingStorage = storageKeys.filter((k) => !done.has(k.key));
      if (!missingPerson && missingStorage.length === 0) {
        c.alreadyNotified += 1;
        continue;
      }
      const locale = standing.locale ?? deps.defaultLocale;
      n += 1;
      const result = await runner.runDeclaredForDelivery(
        personPrincipal(tenantId, userId, standing, now),
        entry.reportId,
        requestIdFor(entry.reportId, slot, n),
      );
      if (result.kind === "unavailable") return null;
      if (result.kind === "refused") {
        if (missingPerson)
          await record({
            channel: "person",
            deliveryKey: personKey,
            recipientId: userId,
            destination: null,
            status: "skipped",
            reason: result.code,
            resultJson: null,
            rowsTotal: null,
            truncated: false,
            columnsShown: [],
            columnsWithheld: [],
            locale,
          });
        c.refused += 1;
        continue;
      }
      const empty = entry.schedule.suppressIfEmpty && result.rowsTotal === 0;
      if (missingPerson) {
        if (empty) {
          await record({
            ...personFacts(result, userId, personKey, locale),
            status: "suppressed",
            resultJson: null,
          });
          c.suppressed += 1;
        } else {
          const body = JSON.stringify(result.body);
          const tooLarge = Buffer.byteLength(body, "utf8") > DECLARED_DELIVERY_MAX_BYTES;
          // The notice first, then the delivery it links to, under an id both derive from the slot:
          // a crash between the two leaves a notice whose delivery the retaken slot then records.
          const fresh = await deps.notices.record(
            buildDeclaredReportReadyDispatch(
              tenantId,
              {
                reportId: entry.reportId,
                slot,
                recipientId: userId,
                deliveryId: declaredDeliveryId(tenantId, claim.slotId, personKey),
                kind: declaredReportNoticeKind(result.mode, result.rowsTotal, tooLarge),
                rowsTotal: result.rowsTotal,
              },
              now.toISOString(),
            ),
          );
          const recorded = await record({
            ...personFacts(result, userId, personKey, locale),
            status: tooLarge ? "too_large" : "delivered",
            resultJson: tooLarge ? null : body,
          });
          if (fresh || recorded !== null) c.notified += 1;
          else c.alreadyNotified += 1;
        }
      }
      for (const k of missingStorage) {
        await this.store(
          tenantId,
          entry.reportId,
          slot,
          userId,
          locale,
          result,
          empty,
          k,
          record,
          c,
        );
      }
    }

    for (const [i, w] of entry.schedule.webhooks.entries()) {
      const key = `webhook:${i.toString()}:${webhookTag(w.url)}`;
      if (done.has(key)) {
        c.alreadyNotified += 1;
        continue;
      }
      n += 1;
      const sent = await this.webhook(
        tenantId,
        entry.reportId,
        slot,
        w,
        entry.schedule.suppressIfEmpty,
        key,
        n,
        runner,
        now,
        record,
        c,
      );
      if (sent === null) return null;
    }

    return {
      tenantId,
      reportId: entry.reportId,
      slot: slot.toISOString(),
      claimedElsewhere: false,
      retaken: claim.retaken,
      ...c,
    };
  }

  /** One recipient's copy in one format, written to the deployment's object storage. */
  private async store(
    tenantId: string,
    reportId: string,
    slot: Date,
    userId: string,
    locale: string,
    result: Extract<DeclaredDeliveryRun, { kind: "ran" }>,
    empty: boolean,
    k: {
      readonly key: string;
      readonly s: DeclaredStorageDelivery;
      readonly format: DeclaredMachineFormat;
    },
    record: (d: DeliveryRecordInput) => Promise<string | null>,
    c: Counters,
  ): Promise<void> {
    const storage = this.deps.storage;
    const refuse = async (
      reason: string,
      destination: string,
      objectBucket?: string,
    ): Promise<void> => {
      await record({
        channel: "r2",
        deliveryKey: k.key,
        recipientId: userId,
        destination,
        ...(objectBucket !== undefined ? { objectBucket } : {}),
        status: "refused",
        reason,
        resultJson: null,
        rowsTotal: result.rowsTotal,
        truncated: result.truncated,
        columnsShown: [],
        columnsWithheld: [],
        locale,
      });
      c.channelRefusals.push(reason);
    };
    if (storage === null) return refuse("r2_storage_not_configured", `bucket:${k.s.bucket}`);
    if (k.s.bucket !== storage.bucket)
      return refuse("r2_bucket_not_served", `bucket:${k.s.bucket}`);
    const objectKey = declaredObjectKey(storage, tenantId, k.s, {
      reportId,
      slot,
      recipientId: userId,
      format: k.format,
    });
    if (empty) {
      await record({
        channel: "r2",
        deliveryKey: k.key,
        recipientId: userId,
        destination: objectKey,
        objectBucket: storage.bucket,
        status: "suppressed",
        reason: null,
        resultJson: null,
        rowsTotal: result.rowsTotal,
        truncated: result.truncated,
        columnsShown: [],
        columnsWithheld: [],
        locale,
      });
      c.suppressed += 1;
      return;
    }
    const m = result.machine(locale);
    if (m.kind === "refused") return refuse(m.code, objectKey, storage.bucket);
    const content = k.format === "csv" ? `\uFEFF${m.csv}` : JSON.stringify(m.json);
    const write = async (): Promise<void> => {
      let written: "written" | "timed_out";
      try {
        written = await putWithin(
          storage,
          objectKey,
          content,
          k.format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
          this.objectPutTimeoutMs(),
        );
      } catch {
        return refuse("r2_put_failed", objectKey, storage.bucket);
      }
      // Refused, not retried: the slot finishes and its claim is handed on, and the lock this write
      // may hold is released when this returns (ADR-0657).
      if (written === "timed_out") return refuse("r2_put_timed_out", objectKey, storage.bucket);
      await record({
        channel: "r2",
        deliveryKey: k.key,
        recipientId: userId,
        destination: objectKey,
        objectBucket: storage.bucket,
        status: "delivered",
        reason: null,
        resultJson: null,
        rowsTotal: result.rowsTotal,
        truncated: result.truncated,
        columnsShown: result.shownKeys.filter((x) => !m.sensitiveWithheld.includes(x)),
        columnsWithheld: [...new Set([...result.withheldKeys, ...m.sensitiveWithheld])],
        locale,
      });
      c.stored += 1;
    };
    // A key that can repeat across slots (no `{slot}` in the template) is written and recorded under
    // the object's lock, which the sweep takes too (ADR-0647): otherwise a sweep that judged the key's
    // only rows expired could delete the object this run has just written, before its row is visible.
    // A key unique to the slot cannot be any expired row's key, so it needs no lock.
    if (declaredKeyRepeatsAcrossSlots(k.s.pathTemplate)) {
      try {
        await this.deps.store.withObjectLock(
          tenantId,
          { bucket: storage.bucket, key: objectKey },
          write,
          { waitMs: this.objectLockWaitMs() },
        );
      } catch (err) {
        // Another run or a sweep held the key past every bound it is under: nothing was written, and
        // the slot is finished with this delivery refused rather than left claimed (ADR-0657).
        if (err instanceof DeclaredObjectLockBusy)
          return refuse("r2_object_busy", objectKey, storage.bucket);
        throw err;
      }
      return;
    }
    await write();
  }

  /**
   * One webhook declaration: run as the person who registered the endpoint, stripped of sensitive
   * values, queued once. Null when the company's gateway could not answer, so the slot is handed back.
   */
  private async webhook(
    tenantId: string,
    reportId: string,
    slot: Date,
    w: DeclaredWebhookDelivery,
    suppressIfEmpty: boolean,
    key: string,
    n: number,
    runner: ReportBuilderRunner,
    now: Date,
    record: (d: DeliveryRecordInput) => Promise<string | null>,
    c: Counters,
  ): Promise<true | null> {
    const deps = this.deps;
    const tag = `webhook:${webhookTag(w.url)}`;
    const refuse = async (
      reason: string,
      recipientId: string,
      destination: string,
      locale: string,
    ): Promise<true> => {
      await record({
        channel: "webhook",
        deliveryKey: key,
        recipientId,
        destination,
        status: "refused",
        reason,
        resultJson: null,
        rowsTotal: null,
        truncated: false,
        columnsShown: [],
        columnsWithheld: [],
        locale,
      });
      c.channelRefusals.push(reason);
      return true;
    };
    const port = deps.webhooks;
    if (port === null)
      return refuse("webhook_integrations_not_configured", "-", tag, deps.defaultLocale);
    const endpoint = await port.endpointFor(tenantId, w.url);
    if (endpoint.kind === "not_registered")
      return refuse("webhook_endpoint_not_registered", "-", tag, deps.defaultLocale);
    if (endpoint.kind === "not_subscribed")
      return refuse("webhook_endpoint_not_subscribed", "-", tag, deps.defaultLocale);
    const ownerId = endpoint.ownerId;
    const standing = await deps.people.standing(tenantId, ownerId);
    if (standing.kind !== "active")
      return refuse(
        "webhook_endpoint_owner_not_active",
        ownerId,
        endpoint.endpointId,
        deps.defaultLocale,
      );
    const locale = standing.locale ?? deps.defaultLocale;
    const result = await runner.runDeclaredForDelivery(
      personPrincipal(tenantId, ownerId, standing, now),
      reportId,
      requestIdFor(reportId, slot, n),
    );
    if (result.kind === "unavailable") return null;
    if (result.kind === "refused") return refuse(result.code, ownerId, endpoint.endpointId, locale);
    const facts = {
      channel: "webhook" as const,
      deliveryKey: key,
      recipientId: ownerId,
      destination: endpoint.endpointId,
      resultJson: null,
      rowsTotal: result.rowsTotal,
      truncated: result.truncated,
      locale,
    };
    if (suppressIfEmpty && result.rowsTotal === 0) {
      await record({
        ...facts,
        status: "suppressed",
        reason: null,
        columnsShown: [],
        columnsWithheld: [],
      });
      c.suppressed += 1;
      return true;
    }
    const m = result.machine(locale);
    if (m.kind === "refused") return refuse(m.code, ownerId, endpoint.endpointId, locale);
    const payload: Record<string, unknown> =
      w.format === "json" ? { ...m.json } : { report: m.json["report"], csv: m.csv };
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > DECLARED_WEBHOOK_MAX_BYTES) {
      await record({
        ...facts,
        status: "too_large",
        reason: null,
        columnsShown: [],
        columnsWithheld: [],
      });
      c.channelRefusals.push("too_large");
      return true;
    }
    await port.queue(tenantId, endpoint.endpointId, {
      reportId,
      slot,
      format: w.format,
      payload,
      rowsTotal: result.rowsTotal,
    });
    await record({
      ...facts,
      status: "delivered",
      reason: null,
      columnsShown: result.shownKeys.filter((x) => !m.sensitiveWithheld.includes(x)),
      columnsWithheld: [...new Set([...result.withheldKeys, ...m.sensitiveWithheld])],
    });
    c.webhooksQueued += 1;
    return true;
  }
}

function personFacts(
  result: Extract<DeclaredDeliveryRun, { kind: "ran" }>,
  userId: string,
  personKey: string,
  locale: string,
): Omit<DeliveryRecordInput, "status" | "resultJson"> {
  return {
    channel: "person",
    deliveryKey: personKey,
    recipientId: userId,
    destination: null,
    reason: null,
    rowsTotal: result.rowsTotal,
    truncated: result.truncated,
    columnsShown: result.shownKeys,
    columnsWithheld: result.withheldKeys,
    locale,
  };
}

function emptyRun(
  tenantId: string,
  reportId: string,
  slot: Date,
  claimedElsewhere: boolean,
  retaken: boolean,
): DeclaredScheduleRun {
  return {
    tenantId,
    reportId,
    slot: slot.toISOString(),
    claimedElsewhere,
    retaken,
    notified: 0,
    alreadyNotified: 0,
    suppressed: 0,
    notPeople: 0,
    refused: 0,
    stored: 0,
    webhooksQueued: 0,
    channelRefusals: [],
  };
}

/**
 * One object write, bounded (ADR-0657). The request is aborted at `ms` and the answer is `timed_out`;
 * a store that ignores the abort is not waited on either, since the race settles at the bound. An abort
 * cannot recall a request the store had already fully received, so an object may still land after a
 * timeout. Its refused delivery row names the key (`r2_put_timed_out`), and the sweep deletes what such
 * a row names once it expires, as it does for a delivered row (ADR-0663).
 */
export async function putWithin(
  storage: Pick<DeclaredStoragePort, "put">,
  key: string,
  body: string,
  contentType: string,
  ms: number,
): Promise<"written" | "timed_out"> {
  const out = await withinBound(
    (signal) => storage.put(key, body, contentType, signal).then(() => "written" as const),
    ms,
  );
  return out;
}

/**
 * One object delete, bounded (ADR-0663) the way a write is: every request it makes is aborted at `ms`
 * and the answer is `timed_out`. A delete the store received before the abort may still complete,
 * which is harmless — the row is kept and the next sweep's delete of a gone object succeeds.
 */
export async function removeWithin(
  storage: Pick<DeclaredStoragePort, "remove">,
  ref: DeclaredObjectRef,
  ms: number,
): Promise<"deleted" | "versions_deleted" | "timed_out"> {
  return withinBound((signal) => storage.remove(ref, signal), ms);
}

async function withinBound<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number,
): Promise<T | "timed_out"> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed_out">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timed_out");
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
