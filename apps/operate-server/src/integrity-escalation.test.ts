import { IncidentRecordSchema, type IncidentRecord } from "@crossengin/incident-response";
import type {
  IncidentCloseOut,
  IncidentCloseOutInput,
  IncidentDeclarationRequest,
  IncidentDeclarer,
} from "@crossengin/incident-response-runtime";
import type { UnreadableRow } from "@crossengin/kernel-pg";
import type { AlertPolicy } from "@crossengin/observability";
import type { PageDirective } from "@crossengin/observability-runtime";
import { describe, expect, it } from "vitest";

import type { AnchorAuditReport } from "./anchor-audit.js";
import type { AuditAnchorReport, AuditAnchorResult } from "./audit-anchor.js";
import type { ChainVerificationReport } from "./chain-verify.js";
import {
  COMPROMISE_CAUSE_PAYLOAD_KEY,
  INCIDENT_DISPOSITIONS,
  INTEGRITY_ESCALATIONS,
  INTEGRITY_INCIDENT_OPERATION,
  INTEGRITY_RECOVERY_OPERATION,
  IntegrityEscalationConfigSchema,
  IntegrityEscalator,
  dispositionFromCloseOut,
  formatIntegrityEscalation,
} from "./integrity-escalation.js";
import {
  COMPROMISE_CAUSES,
  compromiseCauses,
  noAnchorFindings,
  type ChainTruncationCheck,
  type CompromiseCause,
  type IntegrityProofReport,
} from "./integrity-proof.js";
import { noStoredVerdictCensus } from "./stored-verdict-census.js";
import { noWitnessMemory } from "./witness-memory.js";

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";
const AT = "2026-09-30T00:00:00.000Z";

const POLICY: AlertPolicy = {
  id: "ap_audit",
  routes: [
    { severity: "P0", channels: [{ kind: "pagerduty_phone", serviceKey: "svc" }] },
    { severity: "P2", channels: [{ kind: "slack", channel: "#audit" }] },
  ],
} as AlertPolicy;

const config = (over: Record<string, unknown> = {}) =>
  IntegrityEscalationConfigSchema.parse({ alertPolicy: POLICY, ...over });

const tamperedResult: AuditAnchorResult = {
  auditId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  verdict: "hash_mismatch",
  sequenceNumber: 2,
};

function report(over: Partial<IntegrityProofReport> = {}): IntegrityProofReport {
  // No cast: the fixture is complete, so the compiler keeps checking this construction site when
  // `ChainVerificationReport` gains a field. It gained `fullBecause`, and the cast hid it.
  const chain: ChainVerificationReport = {
    tenantId: TENANT_A,
    ok: true,
    mode: "full",
    fullBecause: "requested",
    checkpointSequence: null,
    integrity: { valid: true, brokenAt: null },
    signatures: {
      valid: true,
      checked: 3,
      results: [],
      unresolvedFingerprints: [],
      unreadable: [],
    },
  };
  const anchors: AuditAnchorReport = {
    tenantId: TENANT_A,
    ok: false,
    checked: 2,
    verified: 1,
    unanchored: 0,
    tampered: [tamperedResult],
    results: [],
    unreadable: [],
  };
  const truncation: ChainTruncationCheck = {
    checkpointSequence: 3,
    tailSequence: 9,
    truncated: false,
  };
  return {
    scope: TENANT_A,
    verdict: "compromised",
    verifiedAt: AT,
    chain,
    anchors,
    chainRowsRefused: [],
    anchorAudit: noAnchorFindings(TENANT_A),
    truncation,
    witnessMemory: noWitnessMemory(),
    ...over,
  };
}

/**
 * An anchor audit over this scope, clean unless a field is overridden. `disagreeingCount` is derived
 * after the spread so overriding `disagreeing` cannot leave the count — which the verdict reads — at
 * zero; an explicit override still wins.
 */
function anchorAudit(over: Partial<AnchorAuditReport> = {}): AnchorAuditReport {
  const base: AnchorAuditReport = { ...noAnchorFindings(TENANT_A), ...over };
  if (over.disagreeingCount !== undefined) return base;
  return { ...base, disagreeingCount: base.disagreeing === null ? null : base.disagreeing.length };
}

/** Records what the emitter was asked to write, without a database. */
function fakeAudit() {
  const emitted: { operation: string; tenantId: string | null; after: unknown }[] = [];
  return {
    emitted,
    audit: {
      emit: async (entry: {
        operation: string;
        tenantId: string | null;
        after: unknown;
      }): Promise<void> => {
        emitted.push({ operation: entry.operation, tenantId: entry.tenantId, after: entry.after });
      },
    } as never,
  };
}

describe("IntegrityEscalationConfigSchema", () => {
  it("defaults to sev1 / security, because compromised cannot fire on benign state", () => {
    expect(config()).toMatchObject({
      severity: "sev1",
      category: "security",
      declaredBy: "operate-server",
    });
  });

  it("requires an alert policy — escalation with nowhere to page is not escalation", () => {
    expect(() => IntegrityEscalationConfigSchema.parse({})).toThrow();
  });

  it("allows the severity and category to be overridden", () => {
    expect(config({ severity: "sev3", category: "data_integrity" })).toMatchObject({
      severity: "sev3",
      category: "data_integrity",
    });
  });

  it("rejects an unknown key rather than ignoring a typo", () => {
    expect(() =>
      IntegrityEscalationConfigSchema.parse({ alertPolicy: POLICY, sevrity: "sev1" }),
    ).toThrow();
  });
});

describe("IntegrityEscalator — declaring once, not every pass", () => {
  it("declares, pages and audits the first compromised verdict", async () => {
    const { audit, emitted } = fakeAudit();
    const paged: string[] = [];
    const e = new IntegrityEscalator({
      config: config(),
      audit,
      page: (_p, incident) => {
        paged.push(incident.id);
      },
      now: () => new Date(AT),
    });
    const out = await e.observe(report());
    expect(out.kind).toBe("opened");
    expect(out.incidentId).toBe("INC-2026-0001");
    expect(out.audited).toBe(true);
    expect(paged).toEqual(["INC-2026-0001"]);
    expect(emitted[0]).toMatchObject({
      operation: INTEGRITY_INCIDENT_OPERATION,
      tenantId: TENANT_A,
    });
  });

  it("does NOT re-declare on the next pass — one tamper is one incident, not one an hour", async () => {
    const { audit, emitted } = fakeAudit();
    const paged: string[] = [];
    const e = new IntegrityEscalator({
      config: config(),
      audit,
      page: (_p, i) => {
        paged.push(i.id);
      },
      now: () => new Date(AT),
    });
    await e.observe(report());
    const second = await e.observe(report());
    const third = await e.observe(report());
    expect([second.kind, third.kind]).toEqual(["ongoing", "ongoing"]);
    expect(second.incidentId).toBe("INC-2026-0001");
    // Exactly one page and one audit row for the whole episode.
    expect(paged).toEqual(["INC-2026-0001"]);
    expect(emitted).toHaveLength(1);
  });

  it("closes out when the scope recovers, and audits the recovery", async () => {
    const { audit, emitted } = fakeAudit();
    const e = new IntegrityEscalator({ config: config(), audit, now: () => new Date(AT) });
    await e.observe(report());
    const rec = await e.observe(report({ verdict: "verified" }));
    expect(rec.kind).toBe("recovered");
    expect(rec.incidentId).toBe("INC-2026-0001");
    expect(emitted[1]?.operation).toBe(INTEGRITY_RECOVERY_OPERATION);
    expect(e.openIncidentFor(TENANT_A)).toBeNull();
  });

  it("can declare again after a recovery, with a fresh incident id", async () => {
    const e = new IntegrityEscalator({ config: config(), now: () => new Date(AT) });
    await e.observe(report());
    await e.observe(report({ verdict: "verified" }));
    const again = await e.observe(report());
    expect(again.kind).toBe("opened");
    expect(again.incidentId).toBe("INC-2026-0002");
  });

  it("reports no escalation for a healthy scope that never opened one", async () => {
    const { audit, emitted } = fakeAudit();
    const e = new IntegrityEscalator({ config: config(), audit });
    const out = await e.observe(report({ verdict: "verified" }));
    expect(out).toMatchObject({ kind: "none", incidentId: null, audited: false });
    expect(emitted).toEqual([]);
  });

  it("does not escalate `unproven` — absence of evidence is not a finding", async () => {
    const { audit, emitted } = fakeAudit();
    const paged: string[] = [];
    const e = new IntegrityEscalator({
      config: config(),
      audit,
      page: () => {
        paged.push("x");
      },
    });
    expect((await e.observe(report({ verdict: "unproven" }))).kind).toBe("none");
    expect(paged).toEqual([]);
    expect(emitted).toEqual([]);
  });

  it("tracks scopes independently", async () => {
    const e = new IntegrityEscalator({ config: config(), now: () => new Date(AT) });
    const a = await e.observe(report({ scope: TENANT_A }));
    const b = await e.observe(report({ scope: TENANT_B }));
    expect([a.kind, b.kind]).toEqual(["opened", "opened"]);
    expect(a.incidentId).not.toBe(b.incidentId);
    expect(e.openIncidentFor(TENANT_A)).toBe("INC-2026-0001");
    expect(e.openIncidentFor(TENANT_B)).toBe("INC-2026-0002");
  });

  it("keeps the platform scope distinct from a tenant", async () => {
    const e = new IntegrityEscalator({ config: config(), now: () => new Date(AT) });
    await e.observe(report({ scope: null, anchors: null }));
    expect(e.openIncidentFor(null)).toBe("INC-2026-0001");
    expect(e.openIncidentFor(TENANT_A)).toBeNull();
  });
});

describe("IntegrityEscalator — failure handling", () => {
  it("pages even when the audit log cannot be written", async () => {
    // This is the whole point: the audit log being unwritable is a condition we escalate *for*,
    // so it must not swallow the page.
    const errors: unknown[] = [];
    const paged: string[] = [];
    const e = new IntegrityEscalator({
      config: config(),
      audit: {
        emit: async () => {
          throw new Error("audit_log unavailable");
        },
      } as never,
      page: (_p, i) => {
        paged.push(i.id);
      },
      onError: (err) => errors.push(err),
      now: () => new Date(AT),
    });
    const out = await e.observe(report());
    expect(out.kind).toBe("opened");
    expect(out.audited).toBe(false);
    expect(paged).toEqual(["INC-2026-0001"]);
    expect(errors).toHaveLength(1);
  });

  it("stays open when the pager fails, so the next pass does not re-declare", async () => {
    const errors: unknown[] = [];
    const e = new IntegrityEscalator({
      config: config(),
      page: () => {
        throw new Error("pager down");
      },
      onError: (err) => errors.push(err),
      now: () => new Date(AT),
    });
    expect((await e.observe(report())).kind).toBe("opened");
    expect(errors).toHaveLength(1);
    expect((await e.observe(report())).kind).toBe("ongoing");
  });

  it("never rejects, so one scope cannot fail the whole pass", async () => {
    const e = new IntegrityEscalator({
      config: config(),
      audit: {
        emit: async () => {
          throw new Error("boom");
        },
      } as never,
      page: () => {
        throw new Error("boom");
      },
    });
    await expect(e.observe(report())).resolves.toMatchObject({ kind: "opened" });
  });

  it("audits a platform-scope escalation at platform scope (ADR-0331)", async () => {
    // The platform chain's own compromise finding is the one escalation that could never leave a
    // record of itself, because `audit_log.tenant_id` was NOT NULL. It lands as `tenant_id IS
    // NULL` now, and is anchored in the platform chain it is about.
    const { audit, emitted } = fakeAudit();
    const paged: string[] = [];
    const e = new IntegrityEscalator({
      config: config(),
      audit,
      page: () => {
        paged.push("x");
      },
      now: () => new Date(AT),
    });
    const out = await e.observe(report({ scope: null, anchors: null }));
    expect(out.kind).toBe("opened");
    expect(out.audited).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.tenantId).toBeNull();
    expect(paged).toEqual(["x"]);
  });

  it("records a platform-scope recovery at platform scope too", async () => {
    const { audit, emitted } = fakeAudit();
    const e = new IntegrityEscalator({ config: config(), audit, now: () => new Date(AT) });
    await e.observe(report({ scope: null, anchors: null }));
    const out = await e.observe(report({ scope: null, anchors: null, verdict: "verified" }));
    expect(out.kind).toBe("recovered");
    expect(out.audited).toBe(true);
    expect(emitted.map((e2) => e2.tenantId)).toEqual([null, null]);
  });

  it("still reports audited=false for a platform escalation with no emitter wired", async () => {
    const e = new IntegrityEscalator({ config: config(), now: () => new Date(AT) });
    const out = await e.observe(report({ scope: null, anchors: null }));
    expect(out.audited).toBe(false);
  });
});

/**
 * The anchored row has to say **why**.
 *
 * `integrityVerdictFor` answered `compromised` for six conditions and this row named two of them, so
 * a paging sev1 driven by any of the other four asserted that the trail was provably altered and
 * then named nothing — which is the one shape an operator cannot act on, and is the reason ADR-0373
 * gave for printing them in `formatIntegrityProof`.
 *
 * The claim that used to sit here, that there is one test per branch *"so a seventh cause arriving
 * with no key is a failure here"*, was false in both halves. It was refuted by mutation in an
 * isolated worktree: adding a seventh `compromised` branch to `integrityVerdictFor`, with no key in
 * the `after` payload, passed **83 of 83**. Nothing enumerated the branches, so nothing could notice
 * a seventh; ADR-0288's maintained list, and ADR-0351's documented hazard that checked nothing.
 *
 * A seventh cause has since arrived for real (`checkpoint_disagrees_with_chain`, ADR-0375) and the
 * enumeration below is what demanded its key, which is the first time that fence has been exercised
 * by anything but a mutation.
 *
 * The block after this one is that enumeration, walked from `COMPROMISE_CAUSES`. These five stay
 * beside it because each carries an argument the derived walk cannot: which table an identity
 * belongs to, why a refusal is not softer than a tamper, and what the cap on recorded identities
 * buys.
 */
describe("IntegrityEscalator — the audit row names the cause", () => {
  const cleanAnchors = (over: Partial<AuditAnchorReport> = {}): AuditAnchorReport => ({
    tenantId: TENANT_A,
    ok: true,
    checked: 2,
    verified: 2,
    unanchored: 0,
    tampered: [],
    results: [],
    unreadable: [],
    ...over,
  });
  const refusedAuditRow: UnreadableRow = {
    identity: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    detail: "operation: too_small",
  };
  const refusedChainRow: UnreadableRow = { identity: "2", detail: "kind: invalid_enum_value" };
  const refusedCheckpointRow: UnreadableRow = {
    identity: "3",
    detail: "checkpointedBy: too_small",
  };

  const auditedAfter = async (over: Partial<IntegrityProofReport>): Promise<unknown> => {
    const { audit, emitted } = fakeAudit();
    const e = new IntegrityEscalator({ config: config(), audit, now: () => new Date(AT) });
    await e.observe(report(over));
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.operation).toBe(INTEGRITY_INCIDENT_OPERATION);
    return emitted[0]?.after;
  };

  it("names the refused audit row that drove the verdict", async () => {
    // The whole defect: before this, these three keys read `truncated: false, tampered: []` and
    // nothing else, for a sev1 whose only cause is the row named here.
    expect(
      await auditedAfter({ anchors: cleanAnchors({ ok: false, unreadable: [refusedAuditRow] }) }),
    ).toMatchObject({
      verdict: "compromised",
      truncated: false,
      tampered: [],
      chain: { ok: true },
      unreadable: {
        auditRows: { count: 1, identities: [refusedAuditRow.identity] },
        chainRows: { count: 0, identities: [] },
      },
    });
  });

  it("names the refused chain row that drove the verdict", async () => {
    // The other refusal axis, and the one the bounded chain half cannot see: it comes from the
    // whole-chain read the anchor half performs, so `chain.ok` is legitimately true beside it.
    expect(
      await auditedAfter({ anchors: cleanAnchors(), chainRowsRefused: [refusedChainRow] }),
    ).toMatchObject({
      verdict: "compromised",
      chain: { ok: true },
      unreadable: {
        chainRows: { count: 1, identities: [refusedChainRow.identity] },
        auditRows: { count: 0, identities: [] },
      },
    });
  });

  it("names the refused checkpoint that drove the verdict", async () => {
    // The third refusal axis and a third table, which is why it is a third list rather than a
    // merge: a checkpoint's identity is `(scope, sequence)`, so putting it beside a chain sequence
    // and a `meta.audit_log` id would hand an operator a list they cannot act on from. It is also
    // the axis that fires with everything else clean — a refused anchor leaves `chain.ok` true,
    // `truncated` false and nothing tampered, so before this it was a page that named nothing.
    expect(
      await auditedAfter({
        anchors: cleanAnchors(),
        anchorAudit: anchorAudit({
          scanned: 1,
          refused: [refusedCheckpointRow],
          refusedCount: 1,
        }),
      }),
    ).toMatchObject({
      verdict: "compromised",
      truncated: false,
      tampered: [],
      chain: { ok: true },
      unreadable: {
        checkpointRows: { count: 1, identities: [refusedCheckpointRow.identity] },
        chainRows: { count: 0, identities: [] },
        auditRows: { count: 0, identities: [] },
      },
    });
  });

  it("reports the whole refusal count when the audit's own cap already sliced the list", async () => {
    // Two caps compose — the audit's `MAX_REPORTED_ANCHOR_REFUSALS` and this row's
    // `MAX_RECORDED_UNREADABLE_IDENTITIES` — and only the deepest list may be sliced. Reading
    // `refused.length` for the count would have reported the audit's cap as the figure and
    // understated by a slice applied one module upstream, which is why the checkpoint axis has its
    // own function rather than sharing `recordedRefusal`.
    const fifty: UnreadableRow[] = Array.from({ length: 50 }, (_, i) => ({
      identity: `cp-${String(i)}`,
      detail: "checkpointedBy: too_small",
    }));
    expect(
      await auditedAfter({
        anchors: cleanAnchors(),
        anchorAudit: anchorAudit({ scanned: 900, refused: fifty, refusedCount: 900 }),
      }),
    ).toMatchObject({
      unreadable: {
        checkpointRows: {
          count: 900,
          identities: Array.from({ length: 20 }, (_, i) => `cp-${String(i)}`),
        },
      },
    });
  });

  it("names each anchor the chain contradicts, with no stored column value beside it", async () => {
    // The seventh cause's own key, and the one finding on this row that is not a row somebody could
    // not parse. `root_hash` and `checkpointed_by` are deliberately absent: a checkpoint the chain
    // disagrees with is of unestablished trustworthiness, so the kind, the sequence and `matchedAt`
    // are the whole of what a durable, anchored row may carry (ADR-0310).
    const after = await auditedAfter({
      anchors: cleanAnchors(),
      anchorAudit: anchorAudit({
        scanned: 2,
        disagreeing: [
          { kind: "sequence_relocated", sequenceNumber: 99, matchedAt: 4 },
          { kind: "root_hash_mismatch", sequenceNumber: 2, matchedAt: null },
        ],
      }),
    });
    expect(after).toMatchObject({
      verdict: "compromised",
      truncated: false,
      tampered: [],
      chain: { ok: true },
      anchorDisagreements: {
        count: 2,
        anchors: [
          { kind: "sequence_relocated", sequenceNumber: 99, matchedAt: 4 },
          { kind: "root_hash_mismatch", sequenceNumber: 2, matchedAt: null },
        ],
      },
      unreadable: { checkpointRows: { count: 0, identities: [] } },
    });
    expect(JSON.stringify(after)).not.toContain("rootHash");
    expect(JSON.stringify(after)).not.toContain("checkpointedBy");
  });

  it("distinguishes a correspondence nobody asked from one that found nothing", async () => {
    // ADR-0331 inside one key: `null` says the audit withheld the comparison — which on this path
    // means the chain reader refused a row, so a comparison could only have been got wrong — and
    // `{count: 0}` says every anchor was checked and agreed. Flattening the first to the second
    // would let a row that proves nothing read as a row that proves the anchors are sound.
    expect(
      await auditedAfter({
        anchors: cleanAnchors(),
        chainRowsRefused: [refusedChainRow],
        anchorAudit: anchorAudit({ scanned: 3, disagreeing: null }),
      }),
    ).toMatchObject({ anchorDisagreements: null });
    expect(
      await auditedAfter({ anchors: cleanAnchors(), chainRowsRefused: [refusedChainRow] }),
    ).toMatchObject({ anchorDisagreements: { count: 0, anchors: [] } });
  });

  it("carries no detail from a refused row, only its identity", async () => {
    // `unreadableDetail`'s non-zod arm passes a mapper's own `Error.message` through, on a
    // convention nothing fences (ADR-0373's own open question), so the durable row must not carry
    // it. Asserted over the serialized row rather than key by key, because a key added later would
    // otherwise reintroduce it silently.
    const after = await auditedAfter({
      anchors: cleanAnchors({ ok: false, unreadable: [refusedAuditRow] }),
      chainRowsRefused: [refusedChainRow],
    });
    expect(JSON.stringify(after)).not.toContain("too_small");
    expect(JSON.stringify(after)).not.toContain("invalid_enum_value");
    expect(JSON.stringify(after)).toContain(refusedAuditRow.identity);
  });

  it("bounds the identities it names and still reports the whole count", async () => {
    // `chainRowsRefused` comes from a whole-chain read, so uncapped a scope whose entries the
    // contract refuses writes its entire chain into one JSONB column inside the escalation path.
    // The count is the full figure and the identities are the **first** of them, so
    // `count > identities.length` is the cap with no flag to interpret, and the names kept are the
    // ones ADR-0373's `brokenAt` points at.
    const many: UnreadableRow[] = Array.from({ length: 25 }, (_, i) => ({
      identity: `seq-${String(i)}`,
      detail: "kind: invalid_enum_value",
    }));
    expect(await auditedAfter({ anchors: cleanAnchors(), chainRowsRefused: many })).toMatchObject({
      unreadable: {
        chainRows: {
          count: 25,
          identities: Array.from({ length: 20 }, (_, i) => `seq-${String(i)}`),
        },
      },
    });
  });

  it("leaves a tamper-driven verdict reading exactly as it did", async () => {
    // The negative control for the pair: the two causes that were already named must keep naming
    // themselves, and the refusal axes must report zero rather than absence (ADR-0331 — a count of
    // 0 is the claim that nothing was refused, where a missing key says nobody looked).
    expect(await auditedAfter({})).toMatchObject({
      verdict: "compromised",
      truncated: false,
      tampered: [{ auditId: tamperedResult.auditId, verdict: "hash_mismatch" }],
      unreadable: {
        chainRows: { count: 0, identities: [] },
        auditRows: { count: 0, identities: [] },
        checkpointRows: { count: 0, identities: [] },
      },
    });
  });

  it("names a truncated chain and a broken one, the two causes a refusal does not explain", async () => {
    expect(
      await auditedAfter({
        anchors: cleanAnchors(),
        truncation: { checkpointSequence: 9, tailSequence: 4, truncated: true },
      }),
    ).toMatchObject({ truncated: true });
    // A broken or unsigned chain is ADR-0286's original `compromised` cause and was the one this
    // row explained least: `truncated: false, tampered: []`, with nothing saying the fold failed.
    expect(
      await auditedAfter({
        anchors: cleanAnchors(),
        chain: {
          tenantId: TENANT_A,
          ok: false,
          mode: "full",
          fullBecause: "requested",
          checkpointSequence: null,
          integrity: { valid: false, brokenAt: 3 },
          signatures: {
            valid: true,
            checked: 3,
            results: [],
            unresolvedFingerprints: [],
            unreadable: [],
          },
        },
      }),
    ).toMatchObject({
      chain: { ok: false, integrityValid: false, brokenAt: 3, signaturesValid: true },
    });
  });
});

/**
 * The fence the block above claimed to be.
 *
 * Three things are derived from `COMPROMISE_CAUSES` and nothing is hand-listed, which is what makes
 * a seventh cause a failure here rather than a 03:00 page that explains nothing:
 *
 * 1. the fixture map is total, so a seventh member does not compile until somebody writes a report
 *    that exhibits it;
 * 2. each fixture is asserted to exhibit **exactly** its own cause, through the same
 *    `compromiseCauses` the verdict is computed from — so a fixture that drifted into exhibiting
 *    two, or none, fails rather than quietly testing the wrong thing;
 * 3. the value at `COMPROMISE_CAUSE_PAYLOAD_KEY[cause]` is asserted to **discriminate**: it differs
 *    from what every *other* cause's report puts at that same path. That is the checkable form of
 *    "this key explains that cause", and it is why a key naming the wrong path fails — two absent
 *    values compare equal.
 *
 * Deliberately not a 128-way truth table compared against the old `if` sequence rewritten in the
 * test. That is ADR-0362's retired test exactly: a rule compared against a derivation of itself,
 * calling the one disagreement a property. The golden for "the verdict is unchanged" is the
 * `integrityVerdictFor` call sites in `integrity-proof.test.ts`, which were written against the
 * sequence of `if`s — and whose **assertions** are untouched, though their fifth argument moved
 * when ADR-0375 retyped it. Do not read "untouched" as "unedited": the edit was mechanical and the
 * expected verdicts are the ones that were written against the `if`s.
 */
describe("IntegrityEscalator — every compromise cause has a key that explains it", () => {
  const cleanAnchors = (over: Partial<AuditAnchorReport> = {}): AuditAnchorReport => ({
    tenantId: TENANT_A,
    ok: true,
    checked: 2,
    verified: 2,
    unanchored: 0,
    tampered: [],
    results: [],
    unreadable: [],
    ...over,
  });
  const brokenChain: ChainVerificationReport = {
    tenantId: TENANT_A,
    ok: false,
    mode: "full",
    fullBecause: "requested",
    checkpointSequence: null,
    integrity: { valid: false, brokenAt: 3 },
    signatures: {
      valid: true,
      checked: 3,
      results: [],
      unresolvedFingerprints: [],
      unreadable: [],
    },
  };
  const refused = (identity: string): UnreadableRow => ({
    identity,
    detail: "kind: invalid_enum_value",
  });

  /**
   * One report per cause, exhibiting that cause and no other — which assertion (2) proves rather
   * than this comment claiming. Every entry overrides `anchors`, because the shared `report()`
   * fixture carries a tampered row by default and would otherwise exhibit two causes everywhere.
   */
  const EXHIBITS: Record<CompromiseCause, Partial<IntegrityProofReport>> = {
    chain_truncated: {
      anchors: cleanAnchors(),
      truncation: { checkpointSequence: 9, tailSequence: 4, truncated: true },
    },
    chain_broken_or_unsigned: { anchors: cleanAnchors(), chain: brokenChain },
    chain_row_refused: { anchors: cleanAnchors(), chainRowsRefused: [refused("2")] },
    checkpoint_row_refused: {
      anchors: cleanAnchors(),
      anchorAudit: anchorAudit({ scanned: 1, refused: [refused("3")], refusedCount: 1 }),
    },
    checkpoint_disagrees_with_chain: {
      anchors: cleanAnchors(),
      anchorAudit: anchorAudit({
        scanned: 1,
        disagreeing: [{ kind: "sequence_relocated", sequenceNumber: 99, matchedAt: 4 }],
      }),
    },
    checkpoint_signature_invalid: {
      anchors: cleanAnchors(),
      anchorAudit: anchorAudit({
        scanned: 1,
        signatures: {
          signed: 0,
          unsigned: 0,
          missigned: [{ kind: "untrusted_key", sequenceNumber: 3 }],
          missignedCount: 1,
        },
      }),
    },
    audit_row_tampered: { anchors: cleanAnchors({ ok: false, tampered: [tamperedResult] }) },
    audit_row_refused: {
      anchors: cleanAnchors({
        ok: false,
        unreadable: [refused("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")],
      }),
    },
    // The memory axis. Both share one payload key (`witnessMemory`), which is the first time two
    // causes do — see `COMPROMISE_CAUSE_PAYLOAD_KEY` for why the key names where the explanation
    // is rather than which cause produced it.
    witness_regressed: {
      anchors: cleanAnchors(),
      witnessMemory: {
        outcome: "witness_regressed",
        attestedWitness: 5,
        attestedTail: 5,
        attestedAt: AT,
        detail: null,
        census: noStoredVerdictCensus(),
      },
    },
    verdict_disagrees_with_chain: {
      anchors: cleanAnchors(),
      witnessMemory: {
        outcome: "prior_verdict_contradicted",
        attestedWitness: 5,
        attestedTail: 5,
        attestedAt: AT,
        detail: null,
        census: noStoredVerdictCensus(),
      },
    },
    // The census half (ADR-0491): its own key, because its evidence is rows and not one baseline.
    stored_verdict_absent_from_chain: {
      anchors: cleanAnchors(),
      witnessMemory: {
        ...noWitnessMemory(),
        census: {
          outcome: "absent_from_chain",
          rows: 3,
          absent: 1,
          unbound: 0,
          absentVerdictIds: ["aiv_0123456789abcdef0123456789abcdef"],
        },
      },
    },
  };

  /** Walks a dotted path, because the three refusal axes are grouped under one `unreadable` key. */
  function valueAt(payload: unknown, path: string): unknown {
    let cursor: unknown = payload;
    for (const key of path.split(".")) {
      if (typeof cursor !== "object" || cursor === null) return undefined;
      cursor = (cursor as Record<string, unknown>)[key];
    }
    return cursor;
  }

  async function emittedAfter(cause: CompromiseCause): Promise<unknown> {
    const { audit, emitted } = fakeAudit();
    const e = new IntegrityEscalator({ config: config(), audit, now: () => new Date(AT) });
    await e.observe(report(EXHIBITS[cause]));
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.operation).toBe(INTEGRITY_INCIDENT_OPERATION);
    return emitted[0]?.after;
  }

  it("has a fixture exhibiting exactly one cause for every member", () => {
    for (const cause of COMPROMISE_CAUSES) {
      expect(compromiseCauses(report(EXHIBITS[cause]))).toEqual([cause]);
    }
  });

  it("names every cause by name in the row", async () => {
    for (const cause of COMPROMISE_CAUSES) {
      expect(await emittedAfter(cause)).toMatchObject({ verdict: "compromised", causes: [cause] });
    }
  });

  it("carries evidence at the key declared for every cause, and nowhere else", async () => {
    const afters = new Map<CompromiseCause, unknown>();
    for (const cause of COMPROMISE_CAUSES) afters.set(cause, await emittedAfter(cause));

    for (const cause of COMPROMISE_CAUSES) {
      const path = COMPROMISE_CAUSE_PAYLOAD_KEY[cause];
      const mine = valueAt(afters.get(cause), path);
      // A declared path that resolves to nothing would otherwise pass the comparison below for
      // every pair, since two absent values are equal and `not.toEqual` would fail — this says
      // which of the two went wrong.
      expect(mine, `${cause} -> ${path}`).not.toBeUndefined();
      for (const other of COMPROMISE_CAUSES) {
        if (other === cause) continue;
        expect(valueAt(afters.get(other), path), `${other} at ${path}`).not.toEqual(mine);
      }
    }
  });

  it("claims no cause on the recovery row, rather than omitting the key", async () => {
    // `[]` is the claim that none holds; a missing key would say nobody looked (ADR-0331). The
    // recovery row is emitted with a `verified` verdict, so this is the one place the empty list is
    // the honest answer rather than a gap.
    const { audit, emitted } = fakeAudit();
    const e = new IntegrityEscalator({ config: config(), audit, now: () => new Date(AT) });
    await e.observe(report(EXHIBITS.chain_truncated));
    await e.observe(
      report({
        ...EXHIBITS.chain_truncated,
        verdict: "verified",
        truncation: {
          checkpointSequence: 9,
          tailSequence: 9,
          truncated: false,
        },
      }),
    );
    expect(emitted[1]).toMatchObject({ operation: INTEGRITY_RECOVERY_OPERATION });
    expect(emitted[1]?.after).toMatchObject({ verdict: "verified", causes: [] });
  });
});

describe("formatIntegrityEscalation", () => {
  const e = () => new IntegrityEscalator({ config: config(), now: () => new Date(AT) });

  it("names the incident, severity and where it paged", async () => {
    const text = formatIntegrityEscalation(await e().observe(report()));
    expect(text).toContain("DECLARED INC-2026-0001");
    expect(text).toContain("severity=sev1");
    expect(text).toContain("pagerduty_phone");
  });

  it("says so when there is no route to page", async () => {
    const esc = new IntegrityEscalator({
      config: config({ severity: "sev4" }),
      now: () => new Date(AT),
    });
    expect(formatIntegrityEscalation(await esc.observe(report()))).toContain("no route");
  });

  it("reports an ongoing episode without repeating the declaration", async () => {
    const esc = e();
    await esc.observe(report());
    const text = formatIntegrityEscalation(await esc.observe(report()));
    expect(text).toContain("still compromised under INC-2026-0001");
  });

  it("reports a recovery", async () => {
    const esc = e();
    await esc.observe(report());
    const text = formatIntegrityEscalation(await esc.observe(report({ verdict: "verified" })));
    expect(text).toContain("recovered, closing INC-2026-0001");
  });

  it("reports no escalation plainly", async () => {
    expect(formatIntegrityEscalation(await e().observe(report({ verdict: "verified" })))).toContain(
      "no escalation",
    );
  });
});

describe("INTEGRITY_ESCALATIONS", () => {
  it("enumerates exactly the four outcomes", () => {
    expect([...INTEGRITY_ESCALATIONS]).toEqual(["opened", "ongoing", "recovered", "none"]);
  });
});

/**
 * A fake `IncidentDeclarer` — the seam the escalator now declares through. Ids are allocated from
 * what has already been "stored", which is the property that matters: it continues rather than
 * restarts.
 *
 * Written out by hand on purpose, and every test below asserts on a recorded *call* (`declared`, `lookups`, `closedOut`)
 * rather than on nothing having thrown.
 */
function fakeDeclarer(
  opts: {
    readonly failDeclare?: boolean;
    readonly triaged?: boolean;
    readonly failFindOpen?: boolean;
    readonly failCloseOut?: boolean;
    /** Rows a restart would still find, keyed by `autoDeclaredFor`. */
    readonly open?: ReadonlyMap<string, IncidentRecord>;
  } = {},
) {
  const declared: IncidentRecord[] = [];
  const cancelled: string[] = [];
  const lookups: string[] = [];
  const closedOut: { readonly incidentId: string; readonly reason: string }[] = [];
  /** Every `declare` the primary was *asked* for, including the ones it refused. */
  const attempts: IncidentDeclarationRequest[] = [];
  let seq = 0;
  const declarer: IncidentDeclarer = {
    findOpen: async (autoDeclaredFor: string): Promise<IncidentRecord | null> => {
      lookups.push(autoDeclaredFor);
      if (opts.failFindOpen === true) throw new Error("store unavailable");
      return opts.open?.get(autoDeclaredFor) ?? null;
    },
    declare: async (request: IncidentDeclarationRequest): Promise<IncidentRecord> => {
      attempts.push(request);
      if (opts.failDeclare === true) throw new Error("store unavailable");
      seq += 1;
      const at = request.declaredAt ?? AT;
      const record = IncidentRecordSchema.parse({
        id: `INC-2026-${String(seq).padStart(4, "0")}`,
        title: request.title,
        severity: request.severity,
        category: request.category,
        status: "declared",
        declaredAt: at,
        declaredBy: request.declaredBy,
        autoDeclaredFor: request.autoDeclaredFor ?? null,
        affectedTenantIds: [...(request.affectedTenantIds ?? [])],
        timeline: [
          {
            occurredAt: at,
            actorUserId: request.declaredBy,
            kind: "declared",
            message: request.detail,
            metadata: request.metadata ?? {},
          },
        ],
      });
      declared.push(record);
      return record;
    },
    closeOut: async (
      incidentId: string,
      input: IncidentCloseOutInput,
    ): Promise<IncidentCloseOut> => {
      closedOut.push({ incidentId, reason: input.reason });
      if (opts.failCloseOut === true) throw new Error("store unavailable");
      if (opts.triaged === true) return "human_owned";
      cancelled.push(incidentId);
      return "cancelled";
    },
  };
  return { declared, cancelled, lookups, closedOut, attempts, declarer };
}

describe("IntegrityEscalator — persisting the incident record", () => {
  it("declares through the declarer and reports it persisted", async () => {
    const { declared, declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({ config: config(), declarer });
    const escalation = await esc.observe(report());
    expect(escalation.kind).toBe("opened");
    expect(escalation.disposition).toBe("declared");
    expect(declared).toHaveLength(1);
    expect(declared[0]?.id).toBe("INC-2026-0001");
  });

  it("takes the incident id from the declarer, not the in-process counter", async () => {
    // The store has already issued ids; a restart must continue the sequence rather than reuse
    // INC-2026-0001, which the counter would have produced.
    const { declarer, declared } = fakeDeclarer();
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    await esc.observe(report({ scope: TENANT_B, verdict: "compromised" }));
    expect(declared.map((d) => d.id)).toEqual(["INC-2026-0001", "INC-2026-0002"]);
    expect(esc.openIncidentFor(TENANT_B)).toBe("INC-2026-0002");
  });

  it("declares at the proof's verification time", async () => {
    const { declared, declarer } = fakeDeclarer();
    await new IntegrityEscalator({ config: config(), declarer }).observe(report());
    expect(declared[0]?.declaredAt).toBe(AT);
  });

  it("declares with the configured severity and category", async () => {
    // The request carries both now, rather than the fake hardcoding them: a mis-wired category
    // would otherwise be invisible.
    const { declared, declarer } = fakeDeclarer();
    await new IntegrityEscalator({
      config: config({ severity: "sev2", category: "data_integrity" }),
      declarer,
    }).observe(report());
    expect(declared[0]).toMatchObject({ severity: "sev2", category: "data_integrity" });
  });

  it("names the tenant scope as an affected tenant", async () => {
    const { declared, declarer } = fakeDeclarer();
    await new IntegrityEscalator({ config: config(), declarer }).observe(report());
    expect(declared[0]?.affectedTenantIds).toEqual([TENANT_A]);
  });

  it("names no affected tenant for the platform chain", async () => {
    const { declared, declarer } = fakeDeclarer();
    await new IntegrityEscalator({ config: config(), declarer }).observe(report({ scope: null }));
    expect(declared[0]?.affectedTenantIds).toEqual([]);
    expect(declared[0]?.title).toContain("platform");
  });

  it("records the surface in the declaration entry's metadata", async () => {
    const { declared, declarer } = fakeDeclarer();
    await new IntegrityEscalator({ config: config(), declarer }).observe(report());
    expect(declared[0]?.timeline[0]?.metadata).toMatchObject({
      surface: `audit-integrity/${TENANT_A}`,
      autoDeclared: true,
    });
  });

  it("carries the full report as the declaring timeline entry", async () => {
    const { declared, declarer } = fakeDeclarer();
    await new IntegrityEscalator({ config: config(), declarer }).observe(report());
    expect(declared[0]?.timeline[0]?.message).toContain("COMPROMISED");
    expect(declared[0]?.timeline[0]?.message).toContain(tamperedResult.auditId);
  });

  it("still pages with the declarer's id", async () => {
    const { declarer } = fakeDeclarer();
    const escalation = await new IntegrityEscalator({ config: config(), declarer }).observe(
      report(),
    );
    expect(escalation.page?.incidentId).toBe("INC-2026-0001");
  });

  it("declares only once across repeated compromised passes", async () => {
    const { declared, declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    await esc.observe(report());
    await esc.observe(report());
    expect(declared).toHaveLength(1);
  });

  it("reports an ongoing episode as still declared", async () => {
    const { declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    expect((await esc.observe(report())).disposition).toBe("declared");
  });

  it("cancels the incident when the trail recovers before anyone took it", async () => {
    const { cancelled, closedOut, declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.kind).toBe("recovered");
    expect(recovered.disposition).toBe("cancelled");
    expect(cancelled).toEqual(["INC-2026-0001"]);
    // The close-out really went through the seam, with the escalation's own reason.
    expect(closedOut).toEqual([
      {
        incidentId: "INC-2026-0001",
        reason: "audit-integrity proof no longer finds the trail altered",
      },
    ]);
  });

  it("leaves a triaged incident to its responders", async () => {
    // Cancelling an incident a human has taken would erase their ownership of it.
    const { cancelled, closedOut, declarer } = fakeDeclarer({ triaged: true });
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.disposition).toBe("human_owned");
    expect(cancelled).toEqual([]);
    expect(closedOut).toHaveLength(1);
  });

  it("reports a refused close-out as still declared, because the row is still open", async () => {
    // `IncidentCloseOut.failed` has no disposition of its own: the recovery did not land, so the
    // incident remains declared and a human will find it in `listOpen`.
    const errors: unknown[] = [];
    const { closedOut, declarer } = fakeDeclarer({ failCloseOut: true });
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      onError: (err) => errors.push(err),
    });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.kind).toBe("recovered");
    expect(recovered.disposition).toBe("declared");
    expect(closedOut).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  it("pages anyway when the declarer cannot be reached", async () => {
    // Losing the alert is the worse failure, exactly as for an unwritable audit log.
    const errors: unknown[] = [];
    const { declarer } = fakeDeclarer({ failDeclare: true });
    const escalation = await new IntegrityEscalator({
      config: config(),
      declarer,
      onError: (err) => errors.push(err),
      now: () => new Date(AT),
    }).observe(report());
    expect(escalation.kind).toBe("opened");
    expect(escalation.disposition).toBe("unpersisted");
    expect(escalation.page?.channels).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  it("falls back to an unpersisted record when the declarer fails", async () => {
    const { declared, declarer } = fakeDeclarer({ failDeclare: true });
    const escalation = await new IntegrityEscalator({
      config: config(),
      declarer,
      onError: () => undefined,
      now: () => new Date(AT),
    }).observe(report());
    expect(escalation.incidentId).toBe("INC-2026-0001");
    // Nothing reached the store, which is what `unpersisted` claims.
    expect(declared).toHaveLength(0);
    expect(escalation.incident?.autoDeclaredFor).toBe(`audit-integrity:${TENANT_A}`);
  });

  it("declares under a namespaced audit-integrity key", async () => {
    const { declared, declarer } = fakeDeclarer();
    await new IntegrityEscalator({ config: config(), declarer }).observe(report());
    expect(declared[0]?.autoDeclaredFor).toBe(`audit-integrity:${TENANT_A}`);
  });

  it("keys the platform chain by scope, not by an empty string", async () => {
    const { declared, declarer } = fakeDeclarer();
    await new IntegrityEscalator({ config: config(), declarer }).observe(report({ scope: null }));
    expect(declared[0]?.autoDeclaredFor).toBe("audit-integrity:platform");
  });

  it("asks the declarer what is open before declaring", async () => {
    const { lookups, declarer } = fakeDeclarer();
    await new IntegrityEscalator({ config: config(), declarer }).observe(report());
    expect(lookups).toEqual([`audit-integrity:${TENANT_A}`]);
  });

  it("adopts the open incident after a restart instead of declaring a second", async () => {
    // A tamper stays tampered, and the escalator's open map does not survive the process. Without
    // adoption, every restart turns one episode into another incident.
    const first = fakeDeclarer();
    const beforeRestart = new IntegrityEscalator({ config: config(), declarer: first.declarer });
    const opened = await beforeRestart.observe(report());
    const existing = first.declared[0];
    if (existing === undefined) throw new Error("expected a declared incident");

    const after = fakeDeclarer({
      open: new Map([[`audit-integrity:${TENANT_A}`, existing]]),
    });
    const restarted = new IntegrityEscalator({ config: config(), declarer: after.declarer });
    const escalation = await restarted.observe(report());
    expect(escalation.kind).toBe("ongoing");
    expect(escalation.incidentId).toBe(opened.incidentId);
    expect(after.lookups).toEqual([`audit-integrity:${TENANT_A}`]);
    expect(after.declared).toHaveLength(0);
    expect(restarted.openIncidentFor(TENANT_A)).toBe(opened.incidentId);
  });

  it("does not page again for an adopted incident", async () => {
    // The page went out when it was declared; paging on every restart would train people to ignore
    // it, which is the same reason an ongoing episode is silent.
    const existing = IncidentRecordSchema.parse({
      id: "INC-2026-0007",
      title: `Audit integrity compromised for ${TENANT_A}`,
      severity: "sev1",
      category: "security",
      status: "declared",
      declaredAt: AT,
      declaredBy: "operate-server",
      autoDeclaredFor: `audit-integrity:${TENANT_A}`,
      timeline: [{ occurredAt: AT, actorUserId: "operate-server", kind: "declared", message: "x" }],
    });
    const paged: string[] = [];
    const { declared, lookups, declarer } = fakeDeclarer({
      open: new Map([[`audit-integrity:${TENANT_A}`, existing]]),
    });
    const escalation = await new IntegrityEscalator({
      config: config(),
      declarer,
      page: (p) => {
        paged.push(p.incidentId);
      },
    }).observe(report());
    expect(escalation.kind).toBe("ongoing");
    expect(escalation.incidentId).toBe("INC-2026-0007");
    expect(lookups).toHaveLength(1);
    expect(paged).toEqual([]);
    expect(declared).toHaveLength(0);
  });

  it("recovers an adopted incident, so the restart can still close it out", async () => {
    const existing = IncidentRecordSchema.parse({
      id: "INC-2026-0007",
      title: `Audit integrity compromised for ${TENANT_A}`,
      severity: "sev1",
      category: "security",
      status: "declared",
      declaredAt: AT,
      declaredBy: "operate-server",
      autoDeclaredFor: `audit-integrity:${TENANT_A}`,
      timeline: [{ occurredAt: AT, actorUserId: "operate-server", kind: "declared", message: "x" }],
    });
    const { cancelled, declarer } = fakeDeclarer({
      open: new Map([[`audit-integrity:${TENANT_A}`, existing]]),
    });
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.kind).toBe("recovered");
    expect(recovered.incidentId).toBe("INC-2026-0007");
    expect(cancelled).toEqual(["INC-2026-0007"]);
  });

  it("looks up only once per episode, not on every ongoing pass", async () => {
    const { lookups, declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    await esc.observe(report());
    await esc.observe(report());
    expect(lookups).toHaveLength(1);
  });

  it("declares anyway when the lookup fails, rather than leaving the tamper unescalated", async () => {
    const errors: unknown[] = [];
    const { declared, lookups, declarer } = fakeDeclarer({ failFindOpen: true });
    const escalation = await new IntegrityEscalator({
      config: config(),
      declarer,
      onError: (err) => errors.push(err),
    }).observe(report());
    expect(escalation.kind).toBe("opened");
    expect(lookups).toHaveLength(1);
    expect(declared).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  it("keeps separate scopes separate when adopting", async () => {
    const existing = IncidentRecordSchema.parse({
      id: "INC-2026-0007",
      title: "Audit integrity compromised for another tenant",
      severity: "sev1",
      category: "security",
      status: "declared",
      declaredAt: AT,
      declaredBy: "operate-server",
      autoDeclaredFor: `audit-integrity:${TENANT_B}`,
      timeline: [{ occurredAt: AT, actorUserId: "operate-server", kind: "declared", message: "x" }],
    });
    const { declared, declarer } = fakeDeclarer({
      open: new Map([[`audit-integrity:${TENANT_B}`, existing]]),
    });
    const escalation = await new IntegrityEscalator({ config: config(), declarer }).observe(
      report(),
    );
    expect(escalation.kind).toBe("opened");
    expect(declared).toHaveLength(1);
  });

  it("reports unpersisted when no declarer is wired", async () => {
    const escalation = await new IntegrityEscalator({
      config: config(),
      now: () => new Date(AT),
    }).observe(report());
    expect(escalation.disposition).toBe("unpersisted");
  });

  it("reports unpersisted on recovery when no declarer is wired", async () => {
    // `CountingIncidentDeclarer.closeOut` answers `unpersisted`, which is the honest outcome:
    // nothing stored the record, so there is nothing to cancel.
    const esc = new IntegrityEscalator({ config: config(), now: () => new Date(AT) });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.kind).toBe("recovered");
    expect(recovered.disposition).toBe("unpersisted");
  });

  it("still writes the audit row alongside the incident", async () => {
    const { audit, emitted } = fakeAudit();
    const { declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({ config: config(), declarer, audit });
    await esc.observe(report());
    expect(emitted.map((e) => e.operation)).toEqual([INTEGRITY_INCIDENT_OPERATION]);
    await esc.observe(report({ verdict: "verified" }));
    expect(emitted.map((e) => e.operation)).toEqual([
      INTEGRITY_INCIDENT_OPERATION,
      INTEGRITY_RECOVERY_OPERATION,
    ]);
  });
});

describe("IntegrityEscalator — the wrapping declarer", () => {
  it("tries the wired declarer before the fallback, not instead of it", async () => {
    // The fallback is a last resort. If the primary were skipped the record would never be stored
    // and nothing would say so, so this asserts the store was actually asked.
    const { attempts, declarer } = fakeDeclarer({ failDeclare: true });
    await new IntegrityEscalator({
      config: config(),
      declarer,
      onError: () => undefined,
      now: () => new Date(AT),
    }).observe(report());
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.autoDeclaredFor).toBe(`audit-integrity:${TENANT_A}`);
  });

  it("does not ask the store to close an id the store never issued", async () => {
    // The inline fallback did: a refused declaration left the escalator holding a counter-minted
    // id, and the recovery sent that id to the store — which, since the counter restarts at 0001,
    // could cancel a different incident entirely. The wrapper routes it back to the fallback.
    const { closedOut, cancelled, declarer } = fakeDeclarer({ failDeclare: true });
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      onError: () => undefined,
      now: () => new Date(AT),
    });
    const opened = await esc.observe(report());
    expect(opened.incidentId).toBe("INC-2026-0001");
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.kind).toBe("recovered");
    expect(recovered.disposition).toBe("unpersisted");
    expect(closedOut).toEqual([]);
    expect(cancelled).toEqual([]);
  });

  it("keeps reporting an unpersisted episode as unpersisted on every ongoing pass", async () => {
    // The old code reported `declared` here because a declarer was wired, regardless of whether it
    // had served — which read as "the row is open" for a record no row exists for.
    const { declarer } = fakeDeclarer({ failDeclare: true });
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      onError: () => undefined,
      now: () => new Date(AT),
    });
    expect((await esc.observe(report())).disposition).toBe("unpersisted");
    expect((await esc.observe(report())).disposition).toBe("unpersisted");
  });

  it("reports the store's error exactly once per failed declaration", async () => {
    const errors: unknown[] = [];
    const { declarer } = fakeDeclarer({ failDeclare: true });
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      onError: (err) => errors.push(err),
      now: () => new Date(AT),
    });
    await esc.observe(report());
    await esc.observe(report());
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("store unavailable");
  });

  it("declares a second scope through the store after the first fell back", async () => {
    // One refused declaration must not latch the escalator onto the fallback for everything after.
    let failing = true;
    const inner = fakeDeclarer();
    const declarer: IncidentDeclarer = {
      declare: async (request) => {
        if (failing) throw new Error("store unavailable");
        return await inner.declarer.declare(request);
      },
      findOpen: async (key) => await inner.declarer.findOpen(key),
      closeOut: async (id, input) => await inner.declarer.closeOut(id, input),
    };
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      onError: () => undefined,
      now: () => new Date(AT),
    });
    const first = await esc.observe(report({ scope: TENANT_A }));
    failing = false;
    const second = await esc.observe(report({ scope: TENANT_B }));
    expect(first.disposition).toBe("unpersisted");
    expect(second.disposition).toBe("declared");
    expect(inner.declared.map((d) => d.id)).toEqual([second.incidentId]);
  });

  it("reports an adopted incident as declared, because findOpen only reads stored rows", async () => {
    const existing = IncidentRecordSchema.parse({
      id: "INC-2026-0007",
      title: `Audit integrity compromised for ${TENANT_A}`,
      severity: "sev1",
      category: "security",
      status: "declared",
      declaredAt: AT,
      declaredBy: "operate-server",
      autoDeclaredFor: `audit-integrity:${TENANT_A}`,
      timeline: [{ occurredAt: AT, actorUserId: "operate-server", kind: "declared", message: "x" }],
    });
    const { declarer } = fakeDeclarer({
      open: new Map([[`audit-integrity:${TENANT_A}`, existing]]),
    });
    const escalation = await new IntegrityEscalator({ config: config(), declarer }).observe(
      report(),
    );
    expect(escalation.kind).toBe("ongoing");
    expect(escalation.disposition).toBe("declared");
  });

  it("closes an adopted incident through the store, not the fallback", async () => {
    const existing = IncidentRecordSchema.parse({
      id: "INC-2026-0007",
      title: `Audit integrity compromised for ${TENANT_A}`,
      severity: "sev1",
      category: "security",
      status: "declared",
      declaredAt: AT,
      declaredBy: "operate-server",
      autoDeclaredFor: `audit-integrity:${TENANT_A}`,
      timeline: [{ occurredAt: AT, actorUserId: "operate-server", kind: "declared", message: "x" }],
    });
    const { closedOut, declarer } = fakeDeclarer({
      open: new Map([[`audit-integrity:${TENANT_A}`, existing]]),
    });
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    expect((await esc.observe(report({ verdict: "verified" }))).disposition).toBe("cancelled");
    expect(closedOut.map((c) => c.incidentId)).toEqual(["INC-2026-0007"]);
  });

  it("formats a fallback declaration exactly as a stored one — the strings are quoted in ADRs", async () => {
    const { declarer } = fakeDeclarer({ failDeclare: true });
    const text = formatIntegrityEscalation(
      await new IntegrityEscalator({
        config: config(),
        declarer,
        onError: () => undefined,
        now: () => new Date(AT),
      }).observe(report()),
    );
    expect(text).toBe(
      "audit integrity for " +
        TENANT_A +
        ": DECLARED INC-2026-0001 severity=sev1 paged=pagerduty_phone audited=false",
    );
  });
});

describe("INCIDENT_DISPOSITIONS", () => {
  it("enumerates what can become of the record", () => {
    expect([...INCIDENT_DISPOSITIONS]).toEqual([
      "unpersisted",
      "declared",
      "cancelled",
      "human_owned",
    ]);
  });
});

describe("dispositionFromCloseOut", () => {
  it("passes through the three values the two vocabularies share", () => {
    expect(dispositionFromCloseOut("cancelled")).toBe("cancelled");
    expect(dispositionFromCloseOut("human_owned")).toBe("human_owned");
    expect(dispositionFromCloseOut("unpersisted")).toBe("unpersisted");
  });

  it("reads a failed close-out as a still-declared incident", () => {
    // The store refused it, so the row is open — which is the one thing `declared` says and no
    // close-out value does.
    expect(dispositionFromCloseOut("failed")).toBe("declared");
  });

  it("maps every close-out to a declared disposition", () => {
    const closeOuts: readonly IncidentCloseOut[] = [
      "unpersisted",
      "cancelled",
      "human_owned",
      "failed",
    ];
    for (const c of closeOuts) {
      expect(INCIDENT_DISPOSITIONS).toContain(dispositionFromCloseOut(c));
    }
  });
});

describe("formatIntegrityEscalation — dispositions", () => {
  it("says a recovered incident was cancelled", async () => {
    const { declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    const text = formatIntegrityEscalation(await esc.observe(report({ verdict: "verified" })));
    expect(text).toContain("cancelled INC-2026-0001");
  });

  it("says a triaged incident was left to its responders", async () => {
    const { declarer } = fakeDeclarer({ triaged: true });
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    const text = formatIntegrityEscalation(await esc.observe(report({ verdict: "verified" })));
    expect(text).toContain("left to its responders INC-2026-0001");
  });

  it("says `closing` when the close-out could not be recorded", async () => {
    const { declarer } = fakeDeclarer({ failCloseOut: true });
    const esc = new IntegrityEscalator({ config: config(), declarer, onError: () => undefined });
    await esc.observe(report());
    const text = formatIntegrityEscalation(await esc.observe(report({ verdict: "verified" })));
    expect(text).toContain("recovered, closing INC-2026-0001");
  });
});

/**
 * Closing the alert the declaration opened (ADR-0326).
 *
 * ADR-0325 wired real page transports and left this open: a PagerDuty alert was only ever
 * *triggered*, so a recovery cancelled the incident record and left the alert on the board.
 */
describe("IntegrityEscalator — resolving the provider's alert", () => {
  it("resolves the alert when the recovery cancels the record", async () => {
    const resolved: PageDirective[] = [];
    const { declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      resolvePage: (page) => {
        resolved.push(page);
      },
    });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.disposition).toBe("cancelled");
    // Keyed on the incident id, which is PagerDuty's `dedup_key` for the alert the trigger opened.
    expect(resolved.map((p) => p.incidentId)).toEqual(["INC-2026-0001"]);
  });

  it("resolves over the same channels the declaration paged", async () => {
    const paged: PageDirective[] = [];
    const resolved: PageDirective[] = [];
    const { declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      page: (page) => {
        paged.push(page);
      },
      resolvePage: (page) => {
        resolved.push(page);
      },
    });
    await esc.observe(report());
    await esc.observe(report({ verdict: "verified" }));
    expect(resolved.map((p) => p.channels.map((c) => c.kind))).toEqual(
      paged.map((p) => p.channels.map((c) => c.kind)),
    );
  });

  it("does not resolve the alert of an incident a human has triaged", async () => {
    const resolved: PageDirective[] = [];
    const { declarer } = fakeDeclarer({ triaged: true });
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      resolvePage: (page) => {
        resolved.push(page);
      },
    });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    // The record is still open and owned. Resolving its alert would take it off the board of the
    // person holding it, which is worse than an alert left up.
    expect(recovered.disposition).toBe("human_owned");
    expect(resolved).toEqual([]);
  });

  it("does not resolve when the close-out itself could not be recorded", async () => {
    const resolved: PageDirective[] = [];
    const { declarer } = fakeDeclarer({ failCloseOut: true });
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      onError: () => undefined,
      resolvePage: (page) => {
        resolved.push(page);
      },
    });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    // `failed` reads as `declared`: the row is still open and we do not know its state. Fail
    // closed — an alert left up is noise, an alert wrongly closed is silence.
    expect(recovered.disposition).toBe("declared");
    expect(resolved).toEqual([]);
  });

  it("resolves an unpersisted episode's alert, because the page was real either way", async () => {
    const resolved: PageDirective[] = [];
    // No declarer: ids come from `CountingIncidentDeclarer` and nothing stored the record. The
    // page still left over a real transport with a real dedup key.
    const esc = new IntegrityEscalator({
      config: config(),
      resolvePage: (page) => {
        resolved.push(page);
      },
    });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.disposition).toBe("unpersisted");
    expect(resolved).toHaveLength(1);
  });

  it("does not resolve when nothing was open", async () => {
    const resolved: PageDirective[] = [];
    const { declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      resolvePage: (page) => {
        resolved.push(page);
      },
    });
    const none = await esc.observe(report({ verdict: "verified" }));
    expect(none.kind).toBe("none");
    expect(resolved).toEqual([]);
  });

  it("does not resolve while the tamper is still present", async () => {
    const resolved: PageDirective[] = [];
    const { declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      resolvePage: (page) => {
        resolved.push(page);
      },
    });
    await esc.observe(report());
    await esc.observe(report());
    expect(resolved).toEqual([]);
  });

  it("does not let a provider that refuses the resolve throw at the pass", async () => {
    const errors: unknown[] = [];
    const { declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({
      config: config(),
      declarer,
      onError: (err) => errors.push(err),
      resolvePage: () => {
        throw new Error("pagerduty unreachable");
      },
    });
    await esc.observe(report());
    // The recovery is already recorded by here; a provider that will not take the resolve must not
    // turn it into a thrown pass.
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.kind).toBe("recovered");
    expect(recovered.disposition).toBe("cancelled");
    expect(errors).toHaveLength(1);
  });

  it("records the recovery even when no resolve sink is wired", async () => {
    const { cancelled, declarer } = fakeDeclarer();
    const esc = new IntegrityEscalator({ config: config(), declarer });
    await esc.observe(report());
    const recovered = await esc.observe(report({ verdict: "verified" }));
    expect(recovered.disposition).toBe("cancelled");
    expect(cancelled).toEqual(["INC-2026-0001"]);
  });
});
