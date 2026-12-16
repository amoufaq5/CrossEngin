import { randomUUID } from "node:crypto";

import { autoDeclaredForKey, type IncidentRecord } from "@crossengin/incident-response";
import {
  CountingIncidentDeclarer,
  FallbackIncidentDeclarer,
  SystemClock,
  closeOutClosesAlert,
  type Clock,
  type IncidentCloseOut,
  type IncidentDeclarationRequest,
  type IncidentDeclarer,
} from "@crossengin/incident-response-runtime";
import type { UnreadableRow } from "@crossengin/kernel-pg";
import type { AlertChannelTarget } from "@crossengin/observability";
import { planPageDirective, type PageDirective } from "@crossengin/observability-runtime";

import type { AnchorAuditReport } from "./anchor-audit.js";
import { auditActor, auditEntry, type PostgresAuditEmitter } from "./audit-log-store.js";
import type { IntegrityEscalationConfig } from "./integrity-escalation-config.js";
import {
  compromiseCauses,
  formatIntegrityProof,
  type CompromiseCause,
  type IntegrityProofReport,
} from "./integrity-proof.js";

export const INTEGRITY_INCIDENT_OPERATION = "audit.integrity_compromised";
export const INTEGRITY_RECOVERY_OPERATION = "audit.integrity_recovered";

export {
  IntegrityEscalationConfigSchema,
  type IntegrityEscalationConfig,
} from "./integrity-escalation-config.js";

/** What the escalator decided for one scope on one pass. */
export const INTEGRITY_ESCALATIONS = ["opened", "ongoing", "recovered", "none"] as const;
export type IntegrityEscalationKind = (typeof INTEGRITY_ESCALATIONS)[number];

/**
 * What state the escalation's incident record is in — the escalation's own reporting vocabulary,
 * three quarters of which is `IncidentCloseOut` spelled the same way.
 *
 * The one value with no close-out counterpart is `declared`, and the reason is that the two
 * vocabularies answer different questions. An `IncidentCloseOut` says what became of a *recovery*;
 * `declared` is the disposition of an incident that is still **open** — reported on an `opened` or
 * `ongoing` pass, where no recovery has been attempted and so there is no close-out to derive it
 * from. See `dispositionFromCloseOut` for the derivation in the other direction.
 */
export const INCIDENT_DISPOSITIONS = [
  "unpersisted",
  "declared",
  "cancelled",
  "human_owned",
] as const;
export type IncidentDisposition = (typeof INCIDENT_DISPOSITIONS)[number];

/**
 * The escalation's disposition for a close-out the declarer reported.
 *
 * `failed` becomes `declared` rather than losing the distinction: the store refused the close-out,
 * so the row is still open and still declared — which is exactly what a human needs to know, and
 * what `listOpen` will keep showing them.
 */
export function dispositionFromCloseOut(closeOut: IncidentCloseOut): IncidentDisposition {
  switch (closeOut) {
    case "cancelled":
      return "cancelled";
    case "human_owned":
      return "human_owned";
    case "unpersisted":
      return "unpersisted";
    case "failed":
      return "declared";
  }
}

export interface IntegrityEscalation {
  readonly scope: string | null;
  readonly kind: IntegrityEscalationKind;
  readonly incidentId: string | null;
  /** Only on `opened` — the declared record, persisted when a store-backed declarer is wired. */
  readonly incident?: IncidentRecord;
  readonly page?: PageDirective | null;
  /** True when the escalation was written to `meta.audit_log` (and so anchored). */
  readonly audited: boolean;
  /**
   * What state the incident record is in. `unpersisted` when nothing stored it; `declared` while it
   * is open; on recovery, `cancelled` when it was closed out and `human_owned` when it had been
   * triaged and was therefore left alone.
   */
  readonly disposition: IncidentDisposition;
}

/** The signal an integrity escalation declares under. Scoped, and namespaced like every other. */
export function integrityIncidentKey(scope: string | null): string {
  return autoDeclaredForKey("audit-integrity", scope ?? "platform");
}

export interface IntegrityEscalationPlan {
  readonly incident: IncidentRecord;
  readonly page: PageDirective | null;
}

/**
 * How many refused-row identities one escalation's audit row names.
 *
 * `anchors.unreadable` is bounded by `auditRowLimit`, which the store clamps at 500, but
 * `chainRowsRefused` comes from a **whole-chain** read and is bounded only by the chain — so
 * uncapped, a scope whose entries the contract refuses writes its entire chain into one JSONB
 * column, inside the escalation path, at the moment the deployment is least able to afford it.
 *
 * The **count is the whole figure and the identities are the first of them**, so
 * `count > identities.length` is how a reader sees the cap, with no flag to interpret (ADR-0367's
 * rule that a bounded reading which says how far it looked is honest where silence is not).
 *
 * *First* means the first its own read returned, and the two reads are ordered oppositely — so this
 * is one rule and not one ordering. `loadChain` is `sequence_number ASC`, so the chain names kept
 * are the earliest, which is where ADR-0373's `brokenAt` points and so where a remedy starts;
 * `listAnchoredForScope` is `occurred_at DESC, id DESC`, so the audit names kept are the most
 * recent, which is the half of a trail an operator is asked about first. What matters either way is
 * that the slice is **defined by the read** rather than chosen here, so two passes over unchanged
 * rows name the same identities and the row can be compared across them.
 */
const MAX_RECORDED_UNREADABLE_IDENTITIES = 20;

/**
 * What an escalation's audit row may say about rows the reader refused: **how many, and which**.
 *
 * The identity is a business key, which is what a `WHERE` clause and a remedy need, and it is the
 * one column of a refused row that is safe to carry — every other is of unestablished
 * trustworthiness (ADR-0310). `detail` is deliberately **not** here, even though for a zod refusal
 * it is only a field path and an issue code: `unreadableDetail`'s non-zod arm passes a mapper's own
 * `Error.message` through on the stated ground that those messages name no row value, which is
 * ADR-0373's own open question and exactly the convention ADR-0367 found failing in four of six
 * refusal strings, one of them an id. A log line may carry it — `formatIntegrityProof` does — and a
 * durable, anchored, chain-committed row may not.
 */
interface RecordedRefusal {
  readonly count: number;
  readonly identities: readonly (string | null)[];
}

function recordedRefusal(rows: readonly UnreadableRow[]): RecordedRefusal {
  return {
    count: rows.length,
    identities: rows.slice(0, MAX_RECORDED_UNREADABLE_IDENTITIES).map((row) => row.identity),
  };
}

/**
 * The checkpoint axis, whose **count comes from the audit and not from the list beside it**.
 *
 * Its own function rather than `recordedRefusal(report.anchorAudit.refused)`, because that call
 * would have been wrong in the quiet direction: `AnchorAuditReport.refused` is already capped at
 * `MAX_REPORTED_ANCHOR_REFUSALS`, so reading `rows.length` for the count would report 50 for a scope
 * with 500 edited anchors and the row would understate by a cap applied one module upstream. Two
 * caps compose here — the audit's 50 and this row's 20 — and only the deepest list may be sliced;
 * the figure has to be the whole one, which is `recordedRefusal`'s own rule (`count` is the figure,
 * `identities` are the first of them) restated for an input that arrives pre-sliced.
 */
function recordedAnchorRefusal(audit: AnchorAuditReport): RecordedRefusal {
  return {
    count: audit.refusedCount,
    identities: audit.refused
      .slice(0, MAX_RECORDED_UNREADABLE_IDENTITIES)
      .map((row) => row.identity),
  };
}

/**
 * What an escalation's audit row may say about anchors the chain contradicts.
 *
 * The **kind**, the **sequence** and `matchedAt` — three facts an operator starts a `WHERE` clause
 * from, and no stored column value, which is `RecordedRefusal`'s rule for the same reason: a
 * checkpoint the chain disagrees with is of unestablished trustworthiness, so its `root_hash` and
 * `checkpointed_by` do not belong in a durable, anchored, chain-committed row (ADR-0310).
 *
 * `null` is carried through rather than flattened to an empty list, because the two are different
 * facts: `null` says the correspondence was **not asked** — which on this path means the chain
 * reader refused a row, so the audit withheld a comparison it could only have got wrong — and `[]`
 * says it was asked and every anchor agreed (ADR-0331). Flattening would let a row that proves
 * nothing read as a row that proves the anchors are sound.
 *
 * Capped on `MAX_RECORDED_UNREADABLE_IDENTITIES`' argument rather than on its own: the scan's bound
 * is `CHECKPOINT_SCAN_CEILING`, so a tamperer who edited every anchor in a large scope would
 * otherwise write that many objects into one JSONB column inside the escalation path, at the moment
 * the deployment is least able to afford it.
 */
interface RecordedDisagreements {
  readonly count: number;
  readonly anchors: readonly {
    readonly kind: string;
    readonly sequenceNumber: number;
    readonly matchedAt: number | null;
  }[];
}

function recordedDisagreements(audit: AnchorAuditReport): RecordedDisagreements | null {
  if (audit.disagreeing === null) return null;
  return {
    count: audit.disagreeing.length,
    anchors: audit.disagreeing
      .slice(0, MAX_RECORDED_UNREADABLE_IDENTITIES)
      .map((d) => ({ kind: d.kind, sequenceNumber: d.sequenceNumber, matchedAt: d.matchedAt })),
  };
}

/**
 * Where in the escalation's `after` payload the **evidence** for each compromise cause lands.
 *
 * A total map over `COMPROMISE_CAUSES`, so an eighth cause is a compile error here: the row has to
 * gain a key that explains it before it can be a cause at all. That is the half of the fence a type
 * can carry; the other half is in this module's suite, which walks the enum and asserts, per cause,
 * that a report exhibiting only that cause moves the value at this path. Written out rather than
 * derived, because the payload is a nested literal and building it by path assignment would be
 * worse code than the literal is.
 *
 * The fence was exercised rather than assumed when the seventh cause arrived (ADR-0375): adding
 * `checkpoint_disagrees_with_chain` to `COMPROMISE_CAUSE_HOLDS` is a compile error until it is a
 * member of `COMPROMISE_CAUSES`, and that membership is a compile error here until this map names
 * the key — so `anchorDisagreements` and the block below it were written because the compiler asked
 * for them, which is the arrangement this comment claims and had never been put to the test with a
 * real new cause.
 *
 * Its reader is that fence and not the payload builder, which is the same arrangement as
 * `STORELESS_TABLES` and `VALUE_SET_DOMAINS` — a declaration whose consumer is the rule that checks
 * it (ADR-0353). Deriving the payload *from* it would make the map load-bearing and the fence
 * circular: a key named wrongly would still be the key written, and the test would pass.
 *
 * The three refusal axes carry a **dotted path** rather than a key, because they are grouped under
 * one `unreadable` object on purpose: three tables and three identity namespaces (a chain sequence,
 * a `meta.audit_log` id, a checkpoint's `(scope, sequence)`), which ADR-0373 kept apart as three
 * lists and this groups without merging.
 *
 * `anchorDisagreements` is **not** under that object, and the placement is the argument: `unreadable`
 * groups rows a *reader refused*, and a contradicted anchor is a row that read back perfectly and
 * says something false. Putting it there would file a well-formed lie under the heading for
 * malformed rows, which is the same conflation `COMPROMISE_CAUSES` keeps apart one level up.
 */
export const COMPROMISE_CAUSE_PAYLOAD_KEY: Record<CompromiseCause, string> = {
  chain_truncated: "truncated",
  chain_broken_or_unsigned: "chain",
  chain_row_refused: "unreadable.chainRows",
  checkpoint_row_refused: "unreadable.checkpointRows",
  checkpoint_disagrees_with_chain: "anchorDisagreements",
  checkpoint_signature_invalid: "anchorSignatures",
  audit_row_tampered: "tampered",
  audit_row_refused: "unreadable.auditRows",
  // Both memory causes resolve to one key, which is the first time two causes share one and is
  // deliberate: the key names *where on the row the explanation is*, and both are explained by the
  // same object — a reader following either cause finds the attested figures and the outcome that
  // separates them. Splitting it would put the same three fields on the row twice under two names.
  witness_regressed: "witnessMemory",
  verdict_disagrees_with_chain: "witnessMemory",
  // Its own key rather than the shared `witnessMemory` one, because its evidence is a different
  // object: how many stored rows name content the chain lost and which, where the baseline's key
  // carries one prior verdict's attested figures (ADR-0491).
  stored_verdict_absent_from_chain: "storedVerdicts",
};

// `planIntegrityEscalation` lived here: it built an incident record around an id the *caller* invented,
// which is the arrangement ADR-0293 replaced with the `IncidentDeclarer` seam — the declarer allocates
// the id so the one on the row, in the log line and on the page is one string by construction. Nothing
// had called this since; it is removed rather than left as public API that cannot be used correctly.
// `IntegrityEscalationPlan` below stays, because the live escalator returns it.

/** Where a page goes. Left to the caller — this app has no pager integration of its own. */
export type PageSink = (page: PageDirective, incident: IncidentRecord) => void | Promise<void>;

export interface IntegrityEscalatorOptions {
  readonly config: IntegrityEscalationConfig;
  /**
   * Records the escalation in `meta.audit_log`, which the anchoring emitter commits to the
   * chain (ADR-0286) — so the record of the escalation is itself tamper-evident. Omitted ⇒
   * escalations page but leave no readable row.
   */
  readonly audit?: PostgresAuditEmitter;
  /**
   * Chooses the declared incident's id, answers which incident this scope already has open, and
   * closes the record out on recovery — the same seam the SLO enforcement loop declares through,
   * so an auto-declared integrity incident is allocated and closed by the same rules as an
   * auto-declared availability one.
   *
   * Omitted ⇒ `CountingIncidentDeclarer`: ids from a per-process counter that restarts at `0001`,
   * nothing to adopt after a restart, and nothing to close out. Safe only because nothing stores
   * what it names.
   */
  readonly declarer?: IncidentDeclarer;
  readonly page?: PageSink;
  /**
   * Closes the alert at the paging provider when a recovery closes the record out (ADR-0326).
   *
   * Separate from `page` and takes no incident, because there is nothing to wake: the directive's
   * channels and the incident id are the whole instruction. A transport with nothing to close —
   * Slack, a webhook — reports `unsupported`, which is not a failure.
   */
  readonly resolvePage?: (page: PageDirective) => void | Promise<void>;
  /** Clock for the fallback declarer. Declarations are stamped with the proof's verification time. */
  readonly now?: () => Date;
  readonly onError?: (err: unknown) => void;
}

function escalatorClock(now: (() => Date) | undefined): Clock {
  if (now === undefined) return new SystemClock();
  return {
    now: (): Date => now(),
    nowMs: (): number => now().getTime(),
    nowIso: (): string => now().toISOString(),
  };
}

/**
 * Escalates a compromised audit-integrity verdict once, not every pass.
 *
 * The scheduler runs hourly and a tampered row stays tampered, so declaring on every
 * `compromised` verdict would turn one tamper into twenty-four incidents a day and train
 * everyone to ignore the alert. This mirrors the SLO engine's `breach_opened` /
 * `breach_ongoing` / `recovered` shape: the first finding for a scope declares and pages,
 * subsequent findings are `ongoing` and silent, and a scope returning to
 * `verified`/`unproven` closes out and is eligible to declare again.
 *
 * Open state is per-process and in memory, so a restart asks the declarer which incident this
 * scope already has open rather than declaring a second for one episode.
 */
export class IntegrityEscalator {
  private readonly open = new Map<string, string>();
  /**
   * Every declaration, lookup and close-out goes through this one wrapper.
   *
   * "A page naming nothing is not a page, so a refused declaration still gets a record" used to be
   * an inline try/catch here plus a second declarer held alongside the wired one.
   * `FallbackIncidentDeclarer` is that rule with one implementation, shared with anything else that
   * declares, and it fixes what the inline copy got wrong: a close-out for a fallback-minted id now
   * goes back to the fallback instead of asking the store to cancel an id it never issued — which,
   * since the counter can collide, could have cancelled a different incident.
   *
   * With nothing wired, the primary *is* the fallback: there is no store to fail over from, and one
   * instance keeps the counter single so ids stay in declaration order.
   */
  private readonly declarer: FallbackIncidentDeclarer;
  /** Whether the wired declarer is expected to outlive this process. */
  private readonly persists: boolean;

  constructor(private readonly opts: IntegrityEscalatorOptions) {
    const fallback = new CountingIncidentDeclarer({ clock: escalatorClock(opts.now) });
    this.persists = opts.declarer !== undefined;
    this.declarer = new FallbackIncidentDeclarer({
      primary: opts.declarer ?? fallback,
      fallback,
      ...(opts.onError !== undefined ? { onPrimaryFailure: opts.onError } : {}),
    });
  }

  /** Never rejects — an audit or page failure is routed to `onError`, not thrown at the pass. */
  async observe(report: IntegrityProofReport): Promise<IntegrityEscalation> {
    const key = report.scope ?? "\u0000platform";
    const openId = this.open.get(key);

    if (report.verdict !== "compromised") {
      if (openId === undefined) {
        return {
          scope: report.scope,
          kind: "none",
          incidentId: null,
          audited: false,
          disposition: "unpersisted",
        };
      }
      this.open.delete(key);
      const { closeOut, disposition } = await this.closeOut(openId);
      const audited = await this.record(report, openId, INTEGRITY_RECOVERY_OPERATION);
      if (closeOutClosesAlert(closeOut)) await this.emitResolve(openId);
      return {
        scope: report.scope,
        kind: "recovered",
        incidentId: openId,
        audited,
        disposition,
      };
    }

    if (openId !== undefined) {
      return {
        scope: report.scope,
        kind: "ongoing",
        incidentId: openId,
        audited: false,
        disposition: this.dispositionFor(openId),
      };
    }

    // A restart has an empty `open` map and a tamper that is still present, so without this the
    // next pass declares a second incident for one episode. An adopted incident is `ongoing`, and
    // deliberately does not page again: the page went out when it was declared.
    const adopted = await this.adopt(report);
    if (adopted !== null) {
      this.open.set(key, adopted);
      return {
        scope: report.scope,
        kind: "ongoing",
        incidentId: adopted,
        audited: false,
        disposition: this.dispositionFor(adopted),
      };
    }

    const declared = await this.declare(report);
    // Marked open before paging, so a failing pager cannot cause a re-declare next pass.
    this.open.set(key, declared.incident.id);
    const audited = await this.record(
      report,
      declared.incident.id,
      INTEGRITY_INCIDENT_OPERATION,
    );
    await this.emitPage({ incident: declared.incident, page: declared.page });
    return {
      scope: report.scope,
      kind: "opened",
      incidentId: declared.incident.id,
      incident: declared.incident,
      page: declared.page,
      audited,
      disposition: this.dispositionFor(declared.incident.id),
    };
  }

  /**
   * Whether the record behind an id is durable, which is what `disposition` reports.
   *
   * Two things must hold: a store-backed declarer was wired at all, and it is the one that actually
   * served this id — the wrapper's `servedBy` answers the second, where the inline fallback used to
   * return a boolean alongside the record. `unknown` reads as durable: the only ids this escalator
   * holds that the wrapper did not issue are ones `findOpen` returned, and `findOpen` only ever
   * reads stored rows.
   */
  private dispositionFor(incidentId: string): IncidentDisposition {
    if (!this.persists) return "unpersisted";
    return this.declarer.servedBy(incidentId) === "fallback" ? "unpersisted" : "declared";
  }

  /**
   * The id of the incident this scope already has open, when the declarer remembers one this
   * process does not.
   *
   * A lookup that fails is read as "nothing open": that risks a duplicate incident, never a missed
   * tamper, and `idx_incidents_auto_declared_open` refuses the duplicate anyway. A declarer with no
   * store answers null for the same reason — nothing it declared outlived the process.
   */
  private async adopt(report: IntegrityProofReport): Promise<string | null> {
    try {
      const open = await this.declarer.findOpen(integrityIncidentKey(report.scope));
      return open === null ? null : open.id;
    } catch (err) {
      this.opts.onError?.(err);
      return null;
    }
  }

  /** The declaration this report warrants, minus the id, which is the declarer's to choose. */
  private declarationRequest(report: IntegrityProofReport): IncidentDeclarationRequest {
    const scope = report.scope ?? "platform";
    return {
      title: `Audit integrity compromised for ${scope}`,
      autoDeclaredFor: integrityIncidentKey(report.scope),
      severity: this.opts.config.severity,
      category: this.opts.config.category,
      declaredBy: this.opts.config.declaredBy,
      detail: formatIntegrityProof(report),
      declaredAt: report.verifiedAt,
      // Empty for the platform chain: `affectedTenantIds` names tenants, and the platform
      // scope is not one.
      affectedTenantIds: report.scope === null ? [] : [report.scope],
      metadata: { surface: `audit-integrity/${scope}`, autoDeclared: true },
    };
  }

  /**
   * Declares, and builds the page from whatever id came back.
   *
   * With a store-backed declarer the id is allocated from the rows that exist, so a restart
   * continues the year's sequence instead of reusing `INC-YYYY-0001`. A declarer that cannot be
   * reached must not swallow the page, for the same reason an unwritable audit log must not —
   * losing the alert is the worse failure. That fail-over is no longer written out here: the
   * wrapper does it, reports the store's error through `onError`, and `dispositionFor` reads back
   * which declarer served.
   */
  private async declare(report: IntegrityProofReport): Promise<IntegrityEscalationPlan> {
    const record = await this.declarer.declare(this.declarationRequest(report));
    return { incident: record, page: this.pageFor(record) };
  }

  private pageFor(incident: IncidentRecord): PageDirective | null {
    return planPageDirective(
      this.opts.config.alertPolicy,
      this.opts.config.severity,
      incident.id,
    );
  }

  /**
   * Closes the record out and says what became of it.
   *
   * Cancelling rather than resolving is the declarer's rule, not a shortcut here: `triaged`
   * requires the on-call roles to be assigned — five of them at sev1 — so no automated recovery can
   * reach a resolved state, and recording one would claim a response that never happened. A
   * declarer that throws is reported as `failed`, which reads as `declared`: the row is still open.
   *
   * An episode whose record only ever existed in this process closes out as `unpersisted` — the
   * wrapper routes it back to the declarer that minted it rather than asking the store to cancel an
   * id it never issued.
   */
  private async closeOut(
    incidentId: string,
  ): Promise<{ readonly closeOut: IncidentCloseOut; readonly disposition: IncidentDisposition }> {
    let closeOut: IncidentCloseOut;
    try {
      closeOut = await this.declarer.closeOut(incidentId, {
        reason: "audit-integrity proof no longer finds the trail altered",
        actorUserId: this.opts.config.declaredBy,
      });
    } catch (err) {
      this.opts.onError?.(err);
      closeOut = "failed";
    }
    // Both, because the disposition is lossy in exactly the place the alert cares about: `failed`
    // maps to `declared`, which is indistinguishable from an incident that is simply still open.
    return { closeOut, disposition: dispositionFromCloseOut(closeOut) };
  }

  /**
   * Closes the alert at the provider when the record closed (ADR-0326).
   *
   * The page went out on declaration and PagerDuty keys on the incident id, so the alert is still
   * open until something resolves it. `closeOutClosesAlert` is the gate: a `human_owned` incident is
   * open and owned, and a `failed` close-out means we do not know. Severity is the config's rather
   * than the record's because this escalator declares every compromise at one grade — unlike the
   * deletion escalator, which grades per defect and therefore has to read the grade off the record.
   */
  private async emitResolve(incidentId: string): Promise<void> {
    if (this.opts.resolvePage === undefined) return;
    const directive = planPageDirective(
      this.opts.config.alertPolicy,
      this.opts.config.severity,
      incidentId,
    );
    if (directive === null) return;
    try {
      await this.opts.resolvePage(directive);
    } catch (err) {
      // Same rule as `emitPage`: the recovery is already recorded, and a provider that will not
      // take the resolve must not turn a recovery into a thrown pass.
      this.opts.onError?.(err);
    }
  }

  /** Whether a scope currently has an open integrity incident (for tests / metrics). */
  openIncidentFor(scope: string | null): string | null {
    return this.open.get(scope ?? "\u0000platform") ?? null;
  }

  private async emitPage(plan: IntegrityEscalationPlan): Promise<void> {
    if (plan.page === null || this.opts.page === undefined) return;
    try {
      await this.opts.page(plan.page, plan.incident);
    } catch (err) {
      this.opts.onError?.(err);
    }
  }

  private async record(
    report: IntegrityProofReport,
    incidentId: string,
    operation: string,
  ): Promise<boolean> {
    // A platform-chain finding lands as a **platform-scope** row (`tenant_id IS NULL`), not as
    // nothing (ADR-0331). It is still not filed under a borrowed tenant — ADR-0327's rejected
    // Option B — and the one escalation the platform chain exists to raise is now the one that
    // leaves an anchored record of itself rather than only a log line.
    if (this.opts.audit === undefined) return false;
    try {
      await this.opts.audit.emit(
        auditEntry({
          id: randomUUID(),
          tenantId: report.scope,
          occurredAt: report.verifiedAt,
          actor: auditActor({ kind: "system", userId: null }),
          operation,
          entity: "audit_log",
          after: {
            incidentId,
            severity: this.opts.config.severity,
            category: this.opts.config.category,
            verdict: report.verdict,
            // The cause **by name**, beside the six keys that carry its evidence, and the one
            // reader of `COMPROMISE_CAUSES` on this path: a row saying `truncated: false,
            // tampered: []` and nothing else leaves an operator to infer which of six conditions
            // fired from which key moved. `[]` is the claim that none holds — true on the recovery
            // row, which is emitted with a `verified` verdict — where a missing key would say
            // nobody looked (ADR-0331).
            //
            // Asked of the same function the verdict was computed through, so the row cannot name a
            // cause the verdict disagrees with. It is re-derived here rather than carried on the
            // report because `IntegrityProofReport` is what `integrityVerdictPayload` and the
            // stored projection read, and a field added there must move four modules together or
            // break the parity ADR-0371 reverted a field out of.
            causes: compromiseCauses(report),
            truncated: report.truncation.truncated,
            tampered: (report.anchors?.tampered ?? []).map((t) => ({
              auditId: t.auditId,
              verdict: t.verdict,
            })),
            // `integrityVerdictFor` answered `compromised` for six conditions and this row named
            // two of them, so a paging sev1 driven by any of the other four asserted that the trail
            // was provably altered and then named nothing — the one shape an operator cannot act on,
            // which is the reason ADR-0373 gave for printing these in `formatIntegrityProof` and
            // `formatChainVerification` and then left this row alone. Every condition is named now,
            // and the completeness is **structural** rather than counted: the conditions are
            // `COMPROMISE_CAUSES`, `COMPROMISE_CAUSE_PAYLOAD_KEY` is total over it, and this
            // module's suite walks the enum. Before that it was six `if`s and five `it`s, and
            // adding a seventh branch with no key here passed the whole suite.
            //
            // ADR-0373's objection to carrying the fact durably does not reach here, and the
            // distinction is the whole licence for this block: that objection is about
            // `integrityVerdictPayload` / `StoredIntegrityReportSchema` / `canonicalStoredReport` /
            // `storedIntegrityReportFor`, which must move together or the stored report stops being
            // byte-identical to its committed payload — the trap ADR-0371 reverted a field out of.
            // This is a free-form audit `after`, committed to the chain as *bytes it already
            // carries* rather than as a digest over a fixed shape, so a key added here breaks no
            // parity.
            chain: {
              ok: report.chain.ok,
              integrityValid: report.chain.integrity.valid,
              brokenAt: report.chain.integrity.brokenAt,
              signaturesValid: report.chain.signatures.valid,
            },
            // Three lists and not one, because each is about a different table and a different
            // identity namespace — a chain sequence, a `meta.audit_log` id, and a checkpoint's
            // `(scope, sequence)` — and merging them would hand an operator a list they cannot act
            // on from. There is deliberately no *fourth* list for the chain *half*'s own refusals,
            // and the contrast is what makes the third one earn its place: in bounded mode those
            // are a subset of the whole-chain read's and in full mode the same read, so a list
            // would be one fact under two names, where `checkpointRows` is a table neither of the
            // other two reads. The fact that the chain half fired arrives above as
            // `integrityValid: false` with `signaturesValid: false`.
            unreadable: {
              chainRows: recordedRefusal(report.chainRowsRefused),
              auditRows: recordedRefusal(report.anchors?.unreadable ?? []),
              checkpointRows: recordedAnchorRefusal(report.anchorAudit),
            },
            // Outside `unreadable` on purpose — see `COMPROMISE_CAUSE_PAYLOAD_KEY`. A readable
            // anchor the chain contradicts is the one finding on this row that is **not** a row
            // somebody could not parse, and it is the one that corrects a false page rather than
            // closing a gap: before the audit, an anchor raised above the chain tail read
            // `causes=[chain_truncated]` with `truncated: true`, so this row asserted that audit
            // history had been destroyed while every entry was present.
            anchorDisagreements: recordedDisagreements(report.anchorAudit),
            // `null` when the pass held no pinned key and so did not ask — kept distinct from a
            // clean count for ADR-0331's reason. Sequences and kinds only; a signature is opaque
            // and an operator acts on the row, not on its bytes.
            anchorSignatures:
              report.anchorAudit.signatures === null
                ? null
                : {
                    signed: report.anchorAudit.signatures.signed,
                    unsigned: report.anchorAudit.signatures.unsigned,
                    missignedCount: report.anchorAudit.signatures.missignedCount,
                    missigned: report.anchorAudit.signatures.missigned,
                  },
            // The fourth axis, and the only one that is not a reading of a table *now*. It carries
            // the outcome plus the two figures a prior verdict attested — which are the figures
            // this pass disagreed with, so the row says what changed rather than only that
            // something did. `detail` is deliberately absent: it is prose for an operator's log
            // line, where every other field here is a figure or an enum member.
            witnessMemory: {
              outcome: report.witnessMemory.outcome,
              attestedWitness: report.witnessMemory.attestedWitness,
              attestedTail: report.witnessMemory.attestedTail,
              attestedAt: report.witnessMemory.attestedAt,
            },
            // The census half of the memory (ADR-0491): counts plus the first absent rows' ids,
            // which are content-hash prefixes and the one handle an operator needs to find the rows.
            storedVerdicts: {
              outcome: report.witnessMemory.census.outcome,
              rows: report.witnessMemory.census.rows,
              absent: report.witnessMemory.census.absent,
              unbound: report.witnessMemory.census.unbound,
              absentVerdictIds: report.witnessMemory.census.absentVerdictIds,
            },
          },
          reason:
            operation === INTEGRITY_INCIDENT_OPERATION
              ? "audit-integrity proof found the trail provably altered"
              : "audit-integrity proof no longer finds the trail altered",
        }),
      );
      return true;
    } catch (err) {
      // The audit log being unwritable is exactly the condition under which we are escalating,
      // so a failure here must not swallow the page.
      this.opts.onError?.(err);
      return false;
    }
  }
}

export function formatIntegrityEscalation(escalation: IntegrityEscalation): string {
  const scope = escalation.scope ?? "platform";
  if (escalation.kind === "none") return `audit integrity for ${scope}: no escalation`;
  const channels = escalation.page?.channels ?? [];
  const paged = channels.length === 0 ? "no route" : channels.map(channelLabel).join(", ");
  if (escalation.kind === "opened") {
    return (
      `audit integrity for ${scope}: DECLARED ${escalation.incidentId ?? "?"}` +
      ` severity=${escalation.incident?.severity ?? "?"} paged=${paged}` +
      ` audited=${String(escalation.audited)}`
    );
  }
  if (escalation.kind === "ongoing") {
    return `audit integrity for ${scope}: still compromised under ${escalation.incidentId ?? "?"}`;
  }
  const outcome =
    escalation.disposition === "human_owned"
      ? "left to its responders"
      : escalation.disposition === "cancelled"
        ? "cancelled"
        : "closing";
  return (
    `audit integrity for ${scope}: recovered, ${outcome} ${escalation.incidentId ?? "?"}`
  );
}

function channelLabel(target: AlertChannelTarget): string {
  return target.kind;
}
