import { PostgresKeyRegistry } from "@crossengin/crypto-pg";
import {
  checkpointAnchorsBoundedProof,
  checkpointSignatureStanding,
  type ChainCheckpoint,
  type ChainedLogEntry,
} from "@crossengin/forensics";
import {
  CheckpointRowUnreadable,
  foldSuffixWithContent,
  foldWithContent,
  pinnedKeyResolver,
  unreadableEntryVerdict,
  verifyChainSignatures,
  verifyStoredChainSignatures,
  type ChainSignatureVerdict,
  type PostgresChainCheckpointStore,
  type PostgresChainLogReader,
  type PublicKeyResolver,
} from "@crossengin/forensics-pg";

import {
  anchorAuditHasFindings,
  verificationExaminedNothing,
  type AnchorAuditReport,
  type ChainTruncationCheck,
} from "./anchor-audit.js";
import { AUDIT_CHAIN_TRUSTED_PUBLIC_KEYS_VAR } from "./audit-chain-env.js";
import {
  storedVerdictCensusDisproves,
  storedVerdictCensusUnproven,
  type StoredVerdictCensus,
} from "./stored-verdict-census.js";
import {
  compareWitnessMemory,
  witnessMemoryDisproves,
  witnessMemoryUnproven,
  type AttestedWitnessRead,
  type WitnessMemoryCheck,
} from "./witness-memory.js";

/**
 * A forensics-pg `PublicKeyResolver` backed by the crypto-pg key registry: it resolves a chain entry's
 * `signingKeyFingerprint` to the registered public key, so historical audit-chain signatures can be
 * verified against the platform key registry rather than a locally-held key. Returns `null` for an
 * unknown fingerprint (verification then reports it as an unresolved key).
 *
 * `tenantId` is the scope of the **chain being verified**, and it is now passed rather than left to
 * whatever the connection's role happens to see. `getByFingerprint` carries a scope predicate beside
 * RLS, and its tenant arm is `tenant_id = $n OR tenant_id IS NULL` — so a tenant's chain resolves
 * against that tenant's keys and the platform's, while a platform chain resolves against the
 * platform's alone. Unscoped, as the table's owner, a platform entry could be verified by a key any
 * tenant had registered, which is the forgery route `app.platform_key_write` exists to close.
 */
export function keyRegistryResolver(
  registry: PostgresKeyRegistry,
  tenantId: string | null,
): PublicKeyResolver {
  return {
    resolveByFingerprint: async (fingerprint) =>
      (await registry.getByFingerprint(fingerprint, tenantId))?.publicKeyBase64 ?? null,
  };
}

/**
 * The deployment's own chain keys, keyed by fingerprint — the only keys a pinned verification
 * accepts a chain entry or a checkpoint from.
 *
 * The registry is not a trust root, measured (H-18): `getByFingerprint` resolves a tenant's chain
 * against that tenant's keys **and** the platform's, with no purpose or status pin, so a session
 * able to register a key in its own scope could re-sign a rewritten entry and have it verify. A
 * pinned set is built from public keys the deployment itself configured (`chainTrustFromEnv`), so
 * a key is trusted because this process was told it is the chain's, never because a row says so.
 *
 * A class and not a bare map so `ChainKeySource` discriminates by `instanceof`, and so an empty set
 * — which would refuse every entry — cannot be formed.
 */
export class PinnedChainKeys {
  constructor(readonly keys: ReadonlyMap<string, string>) {
    if (keys.size === 0) throw new Error("a pinned chain key set must hold at least one key");
  }
}

/**
 * Where a verification resolves signing keys from. `PostgresKeyRegistry` is the **unpinned** form,
 * kept for the by-hand auditor that holds no configured key; every scheduled pass is pinned.
 */
export type ChainKeySource = PostgresKeyRegistry | PinnedChainKeys;

/**
 * The pin a scheduled pass runs under, where its absence is a wiring defect rather than a mode.
 *
 * Both lifecycles in `node.ts` mount only once a chain key has resolved, and resolving one is what
 * builds the pin — so a `null` here is unreachable, and the registry fallback it used to read as
 * (`chainTrust ?? new PostgresKeyRegistry(conn)`) was a permissive arm no deployment could take and
 * the next edit to the wiring could. Thrown rather than defaulted, because an unpinned scheduled
 * pass verifies against any key a database writer registered, which is H-18 restated.
 */
export function requirePinnedChainKeys(trust: PinnedChainKeys | null): PinnedChainKeys {
  if (trust === null) {
    throw new Error("a scheduled chain pass was wired without the deployment's pinned chain keys");
  }
  return trust;
}

export function isPinned(source: ChainKeySource): source is PinnedChainKeys {
  return source instanceof PinnedChainKeys;
}

export function resolverFor(source: ChainKeySource, tenantId: string | null): PublicKeyResolver {
  return isPinned(source) ? pinnedKeyResolver(source.keys) : keyRegistryResolver(source, tenantId);
}

/**
 * Verifies every entry of a scope's stored audit chain against the crypto-pg key registry — the
 * registry-backed signature check over a signer-free reader: load the chain, resolve each entry's
 * signing fingerprint to its registered public key, and verify the signature.
 *
 * The **store-reading** form, and the only one a caller outside this module has (it is re-exported
 * from `index.ts`). `foldFromGenesis` no longer uses it: it loads the chain once and runs the pure
 * `verifyChainSignatures` over that array, because asking this beside `reader.verify` read the table
 * twice for one fold.
 */
export function verifyChainSignaturesAgainstRegistry(
  reader: PostgresChainLogReader,
  registry: PostgresKeyRegistry,
  tenantId: string | null,
): Promise<ChainSignatureVerdict> {
  return verifyStoredChainSignatures(reader, tenantId, keyRegistryResolver(registry, tenantId));
}

/**
 * Why a report folded from genesis. `mode: "full"` alone cannot say, and the five facts it conflates
 * have different remedies: a caller that asked for a full fold has nothing to fix, a scope with no
 * checkpoint heals on the next scheduler pass, and the three ways an anchor can fail to answer for
 * its prefix are each a finding.
 *
 * **None of the three declining reasons can come from `CheckpointScheduler`**, the workspace's only
 * checkpoint writer: it derives the provenance from the verification that cleared the anchor, so it
 * writes only `verified_full`/`verified_suffix`; on a refused verification it writes no row at all;
 * and `record` begins `ChainCheckpointSchema.parse`, so no row it writes can be one this binary
 * cannot read back. That is deliberate rather than an omission — the store is append-only
 * (`ON CONFLICT (tenant_id, sequence_number) DO NOTHING` over an `INSERT`-arm-only platform table,
 * ADR-0332), so an `unverified` row at the tail would hold that sequence against the later good
 * anchor and turn a transient refusal into a permanent full fold whose only remedy is waiting for
 * the chain to grow (ADR-0334: a remedy that cannot work is worse than none).
 *
 * So `anchor_unverified` is reachable from a **hand-placed** anchor — `CheckpointMeta.provenance` is
 * required, so a caller placing one with no verification in hand has to declare that — while
 * `anchor_provenance_absent` is a row whose columns do not cover the question because an older
 * binary wrote it. The two stay apart for ADR-0331's reason: the first is somebody's claim about the
 * prefix, the second is a gap, and only a claim is a finding.
 *
 * `anchor_unreadable` is the third and is **not** a gap: the row exists and this binary's own
 * contract refuses it, so it was written out of band or edited since — which, measured live as a
 * non-owner, a tenant-context session can do to its own checkpoint, because that table's isolation
 * policy is `ALL`-scope and its `USING` doubles as its `WITH CHECK` (ADR-0374). It is distinct from
 * `no_checkpoint` for the reason `CheckpointRowUnreadable` refuses to answer `null`: that one heals
 * on the next pass and this one cannot, since `DO NOTHING` leaves the refused row in place. Folding
 * from genesis is the right answer here for ADR-0371's own reason — an anchor that cannot be trusted
 * is not an anchor — and it is **not sufficient**, because the fold alone would make the pass read
 * as a healthy full verification. The refusal reaches the verdict by
 * `IntegrityProofReport.anchorAudit`, which reads the whole table and so answers for a refused row
 * wherever it sits; this reason is about the **newest** row alone, because that is the one a bounded
 * fold would have taken its prefix from, and the two are deliberately not the same question
 * (ADR-0375).
 */
export const CHAIN_FULL_REASONS = [
  "requested",
  "no_checkpoint",
  "anchor_unverified",
  "anchor_provenance_absent",
  "anchor_unreadable",
  "anchor_unsigned",
  "anchor_signature_invalid",
  "periodic",
] as const;
export type ChainFullReason = (typeof CHAIN_FULL_REASONS)[number];

/**
 * What each reason prints. A total map so a sixth reason is a compile error here rather than one
 * that renders as nothing — which is what `Record<ChainFullReason, string>` buys and the whole of
 * it: a *missing* key will not compile, and an **empty** one compiles, renders `[full: ]` and is
 * caught only by the test asserting each phrase is non-empty. The type cannot say it; the comment
 * used to claim it did.
 */
export const CHAIN_FULL_REASON_PHRASES: Record<ChainFullReason, string> = {
  requested: "requested",
  no_checkpoint: "no checkpoint for this scope",
  anchor_unverified: "anchor records no verified prefix",
  anchor_provenance_absent: "anchor predates provenance",
  anchor_unreadable: "anchor is stored in a shape the contract refuses",
  anchor_unsigned: "anchor carries no chain-key signature",
  anchor_signature_invalid: "anchor's signature is not the chain key's",
  periodic: "periodic full re-fold",
};

// `CHAIN_FULL_REASON_BLOCKS_ANCHORING` and its one reader `anchoringWouldBury` stood here, and
// ADR-0375 **deletes** them rather than flipping the one member ADR-0374 said would be the one-line
// relaxation. That prediction is refused by the fence shipped beside it: `anchor_unreadable` was the
// map's only `true`, so flipping it leaves every member `false`, which `chain-verify.test.ts` calls a
// silently disarmed fence and asserts against. A judgement with no case left is not a judgement.
//
// What the map decided was that a fresh anchor at the tail would shadow a refused row, because the
// detector was `latest()` — **one** row, so the finding existed only while the refused row was the
// newest. Measured live as the non-owner `serving` role on one scope with anchors at 1, 3 and 4:
// `checkpointed_by := ''` at sequence 1 answered `verdict=verified anchorRefused=0`, and the
// identical statement at sequence 4 answered `verdict=compromised anchorRefused=1`. So the refusal
// protected exactly the one row a tamperer need not choose, and charged a permanent fold from
// genesis and an unanswerable truncation check for it.
//
// `anchor-audit.ts` reads the whole table instead, so a fresh anchor can hide nothing and the
// scheduler anchors again. ADR-0374's own reasoning anticipated this and named the level: the write
// was never wrong ("nothing about that write is wrong" — the fold earning `verified_full` covers the
// entire prefix), what was narrow was the detector, which makes it ADR-0361's class rather than a
// bad write. The ordering it shipped in was right under ADR-0340's rule — a refusal is correct
// whether or not the detector is later widened, while anchoring is correct only after it is.

export interface ChainVerificationReport {
  readonly tenantId: string | null;
  readonly ok: boolean;
  /** `full` folds from genesis; `from_checkpoint` verifies only the suffix after the latest checkpoint. */
  readonly mode: "full" | "from_checkpoint";
  /**
   * Why `mode` is `full`, and `null` exactly when it is `from_checkpoint`. Required, because "full"
   * on its own cannot distinguish a caller who asked for a full fold from a bounded verification
   * that refused its anchor — and the second is the one an operator has to act on.
   */
  readonly fullBecause: ChainFullReason | null;
  /** The anchoring checkpoint's sequence when `mode === "from_checkpoint"`, else null. */
  readonly checkpointSequence: number | null;
  readonly integrity: {
    readonly valid: boolean;
    readonly brokenAt: number | null;
    readonly reason?: string;
  };
  readonly signatures: ChainSignatureVerdict;
}

/**
 * A verification **and the entries it examined**, for a caller that also has to audit the anchor
 * table against the chain.
 *
 * It is a sibling return type rather than a field on `ChainVerificationReport`, and that is a
 * measurement rather than taste: `bin/operate-server.ts` prints `JSON.stringify(report, null, 2)`
 * for `--format json`, so an entries field would put the entire chain on stdout. Measured on real
 * rows through `PostgresChainLogReader`, **at the indentation the CLI actually uses**: 668 B per
 * entry at the report's top level, **692 B** one level in (where an `entries` field would sit) and
 * 716 B two in — so **66 MiB for a 100k-entry scope**, and 67 MiB with a gateway-shaped
 * `actorReference` rather than the fixture's short one. (An earlier draft of this comment said
 * ~656 B / ~63 MiB, which was the *compact* figure mislabelled: `JSON.stringify` with no indent
 * gives 578 B here, and the CLI never calls it that way. Both halves of a byte pair have to name
 * their indent or neither is checkable.) It would also travel through
 * `CheckpointSchedulerOptions.verify`'s seam type, where no caller wants it.
 *
 * `correspondenceChain` is `null` when this mode did not read the prefix, which is exactly the
 * bounded fold's one admitted-anchor path. ADR-0375's open end said *"neither fold hands its
 * entries back"*, which is true of the return **type** and false of the behaviour: `foldFromGenesis`
 * loads the whole chain at the top of this function and discarded it, and **five of the six
 * reachable paths go through it** (the full mode plus all four bounded fallbacks). So the
 * correspondence was free for every path but one, and the discriminator was already on the report —
 * `mode === "full"` iff the whole chain was read.
 */
export interface ChainVerificationWithEntries {
  readonly report: ChainVerificationReport;
  readonly correspondenceChain: readonly ChainedLogEntry[] | null;
}

/**
 * The fold from genesis, with the reason it is being run **required**: it is the one input a caller
 * could get wrong, and reporting `requested` for an anchor the bounded path declined is precisely
 * the conflation `fullBecause` exists to end. `verifyChainFull`'s exported signature is unchanged,
 * so the reason cannot be forgotten at the call sites that have no choice to make.
 */
async function foldFromGenesis(
  reader: PostgresChainLogReader,
  registry: ChainKeySource,
  tenantId: string | null,
  fullBecause: ChainFullReason,
): Promise<ChainVerificationWithEntries> {
  // One load, two pure folds over that one array. `reader.verify` and `verifyStoredChainSignatures`
  // each load the chain themselves, so asking both read the table twice and held two whole-chain
  // copies for one fold — and a refused anchor makes this the steady state for a scope rather than
  // the rare path, so the cost is paid every pass.
  const read = await reader.loadChain(tenantId);
  // A row the contract refuses fails **both** halves, and neither is redundant: the fold would
  // otherwise call it a `sequence gap` (true of the array it was handed, false of the table), and
  // the signature check is the only thing in this stack that binds a row's columns to its content,
  // so a refused row has failed that binding in the one way this check cannot examine. `ok` then
  // carries it to `integrityVerdictFor`, which answers `compromised` off `!chain.ok` with no change
  // of its own — which is what makes the hourly `sev1` fire where it used to log and skip.
  // `foldWithContent` and not the bare link fold: the links compare stored column against stored
  // column, so an `entry_hash` rewritten at the tail passed them and every signature (H-18, measured).
  const integrity = unreadableEntryVerdict(read.unreadable) ?? foldWithContent(read.entries);
  const signatures = await verifyChainSignatures(
    read.entries,
    resolverFor(registry, tenantId),
    read.unreadable,
  );
  return {
    report: {
      tenantId,
      ok: integrity.valid && signatures.valid,
      mode: "full",
      fullBecause,
      checkpointSequence: null,
      integrity,
      signatures,
    },
    // The entries this fold examined, handed back rather than dropped — and `null` on a chain the
    // reader refused a row of, which is `proveScopeIntegrity`'s own provenance rule for the same
    // reason: the correspondence's lookup maps are built from the entries that *parsed*, so over an
    // incomplete chain an anchor pointing at the refused one reads as *the chain does not reach
    // this anchor*. That would hand it a witness it has not earned, or name it
    // `root_hash_mismatch` — a finding attributed to the wrong table.
    correspondenceChain: read.unreadable.length > 0 ? null : read.entries,
  };
}

/**
 * The full audit-chain verification a `verify-chain` command runs over a signer-free reader: hash-chain
 * integrity (fold from genesis) AND per-entry signatures resolved through the key registry. `ok` requires
 * both.
 */
export async function verifyChainFull(
  reader: PostgresChainLogReader,
  registry: ChainKeySource,
  tenantId: string | null,
  fullBecause: Extract<ChainFullReason, "requested" | "periodic"> = "requested",
): Promise<ChainVerificationReport> {
  return (await foldFromGenesis(reader, registry, tenantId, fullBecause)).report;
}

/**
 * The verification a caller that must also audit the anchors runs: the same two folds, plus the
 * entries the fold examined where it read them.
 *
 * `verify-chain` is the caller, and the two findings it buys are the argument for the shape.
 * Measured through the built CLI against a real cluster as the non-owner `serving` role, on a chain
 * with every entry present, with and without this change:
 *
 *   - a **one-column lowering** (anchor 5 → 4, hash untouched) exited **0** with
 *     `witness 4 (unchecked)` and `truncation: none` — ADR-0375's *"hides a real truncation"* arm —
 *     and exits **1** now, naming `anchor at 4: sequence_relocated, whose root hash is the entry
 *     at 5`;
 *   - a **one-column raising** (5 → 99, hash untouched) printed a **false**
 *     `TRUNCATED: a checkpoint witnesses sequence 99 and the chain ends at 5` and still exits 1 —
 *     but with `sequence_relocated` and `truncation: none`, so the false truncation is
 *     **suppressed** and the real finding named in its place.
 *
 * So the correspondence is a false-positive **suppressor** as much as a detector, and the command an
 * operator runs by hand was the one without it. The suppression is **not general**, and the limit is
 * measured rather than implied: the **two-column** raising (5 → 99 *and* `root_hash := 'f'*64`)
 * still prints that false `TRUNCATED` both before and after, because nothing in the anchor table
 * contradicts it — ADR-0375's own first open end, which this change neither closes nor worsens.
 */
export async function verifyChainForAudit(
  reader: PostgresChainLogReader,
  registry: ChainKeySource,
  checkpoints: PostgresChainCheckpointStore,
  tenantId: string | null,
  fromCheckpoint: boolean,
): Promise<ChainVerificationWithEntries> {
  return fromCheckpoint
    ? verifyChainFromCheckpointWithEntries(reader, registry, checkpoints, tenantId)
    : foldFromGenesis(reader, registry, tenantId, "requested");
}

/**
 * Bounded re-verification: verifies ONLY the suffix after the scope's latest persisted checkpoint —
 * integrity from the checkpoint's `rootHash` anchor (not genesis) plus signatures over just those
 * entries — so re-verifying a long chain costs O(entries since the last checkpoint).
 *
 * **The prefix is taken on trust only where the anchor records that something verified it**, which
 * `checkpointAnchorsBoundedProof` adjudicates over the checkpoint's `provenance`; an anchor that
 * cannot answer for its prefix folds from genesis, exactly as a scope with no checkpoint does. That
 * invariant was asserted here and established by nothing: trust was said to come from "the earlier
 * verification that produced it", while the workspace's only checkpoint writer reads the tail and
 * anchors it having verified nothing — so every bounded pass skipped a prefix on the strength of a
 * verification that had never run, and an audit row rewritten below the anchor read `verified`
 * (ADR-0371). Skipping the prefix is what made that invisible rather than merely unchecked, because
 * the signature is the only check in this stack binding an entry's stored columns to its content.
 */
export async function verifyChainFromCheckpoint(
  reader: PostgresChainLogReader,
  registry: ChainKeySource,
  checkpoints: PostgresChainCheckpointStore,
  tenantId: string | null,
): Promise<ChainVerificationReport> {
  return (await verifyChainFromCheckpointWithEntries(reader, registry, checkpoints, tenantId))
    .report;
}

/** `verifyChainFromCheckpoint`'s body, keeping the entries where a fallback fold read them. */
async function verifyChainFromCheckpointWithEntries(
  reader: PostgresChainLogReader,
  registry: ChainKeySource,
  checkpoints: PostgresChainCheckpointStore,
  tenantId: string | null,
): Promise<ChainVerificationWithEntries> {
  // The anchor read has three outcomes and this is the one that used to leave the pass with none.
  // `latest` throws `CheckpointRowUnreadable` for a stored row the contract refuses, and that throw
  // escaped `proveScopeIntegrity` — so the hourly pass filed `outcome: "error"`, which means no
  // verdict row, no `onFinding`, no `escalate` and no page, on a scope whose chain may hold the very
  // tamper the pass exists to find.
  //
  // Measured live as the non-owner `serving` role, on one scope holding **both** tampers — a blanked
  // `actor_reference` at sequence 1 and its own anchor refused — because an earlier version of this
  // comment asserted that pairing and no scope on the cluster had it. `UPDATE 1` for each. What the
  // measurement shows is sharper than the "cancelled an already-`compromised` verdict" it replaces:
  // the chain-row finding is a *field of a verdict*, so a pass that throws does not cancel it, it
  // never computes it. Post-fix the two coexist — `chainRefused=1 anchorRefused=1`, both named on
  // the unattended line — and the pass that reports them is the pass this `catch` lets happen.
  //
  // Caught here rather than inside the store, because the store's throw is correct (ADR-0373: a
  // single-row read must not serve its caller past the row it was asked about) and it is *this*
  // caller that has a sound answer to fall back on. Only this error is caught: anything else from
  // `latest` is a read that did not happen, and a fold claiming to replace it would assert a
  // verification over a scope whose anchor state is unknown.
  let checkpoint: ChainCheckpoint | null;
  try {
    checkpoint = await checkpoints.latest(tenantId);
  } catch (err) {
    if (!(err instanceof CheckpointRowUnreadable)) throw err;
    // The caught `err.row` is deliberately discarded: `ChainVerificationReport` has no refusal axis
    // to put it on, and adding one would be a **second** derivation of the same fact, because every
    // surface that reports a refused anchor reads `auditAnchors`, which scans the whole table rather
    // than this one row. So the reason and the axis answer different questions — *can a bounded fold
    // use the newest anchor* against *does this scope hold an anchor row the contract refuses* — and
    // a report can carry `fullBecause: "anchor_unreadable"` beside an audit that found the row
    // somewhere other than the top, or (if the row is replaced between the two reads) nowhere at all.
    // Narrow, and in the safe direction: the surface that pages reads the audit, and this reason only
    // ever adds a sentence to a line a human reads.
    return foldFromGenesis(reader, registry, tenantId, "anchor_unreadable");
  }
  if (checkpoint === null) {
    return foldFromGenesis(reader, registry, tenantId, "no_checkpoint");
  }
  if (!checkpointAnchorsBoundedProof(checkpoint.provenance)) {
    // Both answers refuse the anchor; `provenance` itself is read because only it separates a row
    // stating that nothing verified the prefix from one written before the column existed.
    return foldFromGenesis(
      reader,
      registry,
      tenantId,
      checkpoint.provenance === undefined ? "anchor_provenance_absent" : "anchor_unverified",
    );
  }
  // A pinned pass takes a prefix on trust only from an anchor the chain key signed. Provenance is a
  // column like any other, so without this a row edited to `verified_full` at a forged root hash
  // was an anchor the bounded fold believed (H-18). An unsigned row is a gap — every checkpoint
  // written before signing landed — and folds from genesis exactly as an absent provenance does,
  // which heals on the next scheduler pass; a row signed by any other key, or whose signature does
  // not cover its stored fields, cannot have come from this deployment's writer. The anchor audit
  // reports both; this only decides whether the prefix may be skipped. An unpinned source has no
  // key to ask, so it keeps the provenance-only admission and its callers say they are unpinned.
  if (isPinned(registry)) {
    const standing = checkpointSignatureStanding(tenantId, checkpoint, registry.keys);
    if (standing !== "signed") {
      return foldFromGenesis(
        reader,
        registry,
        tenantId,
        standing === "unsigned" ? "anchor_unsigned" : "anchor_signature_invalid",
      );
    }
  }
  const fromSequence = checkpoint.sequenceNumber + 1;
  const suffix = await reader.loadFrom(tenantId, fromSequence);
  const integrity =
    unreadableEntryVerdict(suffix.unreadable) ??
    foldSuffixWithContent(suffix.entries, { fromSequence, priorRootHash: checkpoint.rootHash });
  const signatures = await verifyChainSignatures(
    suffix.entries,
    resolverFor(registry, tenantId),
    suffix.unreadable,
  );
  return {
    report: {
      tenantId,
      ok: integrity.valid && signatures.valid,
      mode: "from_checkpoint",
      fullBecause: null,
      checkpointSequence: checkpoint.sequenceNumber,
      integrity,
      signatures,
    },
    // The one path that genuinely has no prefix, and the only one ADR-0375's *"a bounded command
    // must not read the prefix"* covers: this fold read `loadFrom(anchor + 1)`, so an anchor below
    // the anchor it used is not in `suffix.entries` and comparing against it would report the
    // prefix as missing. `null` says the question was not asked.
    correspondenceChain: null,
  };
}

function anchorPhrase(report: ChainVerificationReport): string {
  if (report.mode === "from_checkpoint") {
    return `from checkpoint seq ${String(report.checkpointSequence)}`;
  }
  // Every report this module builds carries a reason; the type still permits `null` on a `full`
  // report, and printing the bare mode is honest where naming a reason nobody chose would not be.
  return report.fullBecause === null
    ? "full"
    : `full: ${CHAIN_FULL_REASON_PHRASES[report.fullBecause]}`;
}

export function formatChainVerification(report: ChainVerificationReport): string {
  const scope = report.tenantId ?? "platform";
  const lines: string[] = [];
  lines.push(
    `chain verification: ${scope} [${anchorPhrase(report)}] — ${report.ok ? "OK" : "FAILED"}`,
  );
  lines.push(
    `  integrity: ${
      report.integrity.valid
        ? "valid"
        : `BROKEN at ${String(report.integrity.brokenAt)}` +
          (report.integrity.reason ? ` (${report.integrity.reason})` : "")
    }`,
  );
  lines.push(
    `  signatures: ${report.signatures.valid ? "valid" : "INVALID"} (${report.signatures.checked.toString()} checked)`,
  );
  const bad = report.signatures.results.filter((r) => !r.ok);
  for (const r of bad) {
    lines.push(
      `    seq ${r.sequenceNumber.toString()}: ${r.reason ?? "invalid"} (fp ${r.fingerprint.slice(0, 12)})`,
    );
  }
  // Named here because `results` cannot say it: a refused row never becomes an
  // `EntrySignatureResult`, so a verdict failing on this axis alone has `results.every(ok)` true
  // and would otherwise print `signatures: INVALID` followed by nothing — a verdict that reports a
  // failure and names no cause, which is the one shape an operator cannot act on.
  //
  // Parenthesised rather than colon-separated, like every other refused-row line in the stack: a
  // `detail` is itself `<path>: <code>`, so `row 2: operation: too_small` reads as three fields.
  for (const u of report.signatures.unreadable) {
    lines.push(`    unreadable row ${u.identity ?? "<unidentified>"} (${u.detail})`);
  }
  if (report.signatures.unresolvedFingerprints.length > 0) {
    lines.push(
      `    unresolved keys: ${report.signatures.unresolvedFingerprints.length.toString()}`,
    );
  }
  // Said because the remedy differs by cause and an operator cannot tell them apart from the reason
  // alone: an entry signed by a key this deployment rotated away from is honest history, while one
  // signed by any other key is a row this deployment's writer did not produce.
  if (bad.some((r) => r.reason === "untrusted_key")) {
    lines.push(
      `    untrusted_key: signed by a key that is not this deployment's chain key — if it is a key` +
        ` you rotated away from, add its public half to ${AUDIT_CHAIN_TRUSTED_PUBLIC_KEYS_VAR}`,
    );
  }
  return lines.join("\n");
}

/**
 * `verify-chain`'s fourth axis: this deployment's own newest **baseline** verdict, compared against
 * what the command just read (ADR-0481, closing ADR-0380's open question 1).
 *
 * The hourly integrity proof has read the prior verdict since ADR-0399; the command an operator runs
 * by hand did not, so a scope whose chain **and** checkpoints were both destroyed — byte-identical
 * from those two tables to a scope that never had history — printed `NO HISTORY — nothing was
 * examined` and exited 0. The prior verdict refutes "this scope is new": its own chain entry sits at
 * a sequence the chain must still hold, and `record()` appends that entry before it stores the row,
 * so an anchored baseline proves an entry existed.
 *
 * The mapping is `proveScopeIntegrity`'s exactly — the unfiltered `readableWitnessSequence` as the
 * current witness, the correspondence chain the fold handed back, and the scan's completeness — so
 * the hand-run command and the hourly pass cannot come to disagree about one scope. The **read** is
 * the caller's and must come first, before the chain read: an attestation read after the chain can
 * name an entry the chain was read too early to hold (ADR-0407's rule, one caller across).
 */
export function verifyChainWitnessMemory(input: {
  readonly prior: AttestedWitnessRead;
  readonly anchors: AnchorAuditReport;
  readonly truncation: ChainTruncationCheck;
  readonly correspondenceChain: readonly ChainedLogEntry[] | null;
  /** Every stored verdict row (ADR-0491), read before the chain for the baseline's reason. */
  readonly census: StoredVerdictCensus;
}): WitnessMemoryCheck {
  return compareWitnessMemory({
    read: input.prior,
    current: { ...input.truncation, checkpointSequence: input.anchors.readableWitnessSequence },
    chain: input.correspondenceChain,
    currentScanComplete: input.anchors.complete,
    census: input.census,
  });
}

/** What `verify-chain` concluded, and the exit code it carries. */
export interface VerifyChainVerdict {
  /** The `verdict:` line, or `null` when the fold's own `OK`/`FAILED` headline is the whole story. */
  readonly headline: string | null;
  readonly exitCode: 0 | 1;
}

/**
 * The command's verdict over its four reports, the fourth carrying the census of stored verdicts.
 *
 * Exit 1 for a fold that failed, an anchor finding, a truncation, and a witness memory that
 * **disproves** (a prior verdict the chain now contradicts, or a witness that regressed) or leaves
 * the question **unproven** (the newest stored verdict could not be read). The second is the wider
 * reading for the same reason `anchorAuditHasFindings` is the wider of the audit's predicates: this
 * is a by-hand auditor whose exit code is its verdict, and a run that could not read the baseline
 * cannot say there was none.
 *
 * The census closes the hole the baseline alone leaves: the baseline is a **filtered** read
 * (`verdict = 'verified' AND chain_sequence_number IS NOT NULL`) over columns a tenant-context
 * session can `UPDATE`, so one write takes every row out of it (measured live as the confined role,
 * ADR-0481's review). ADR-0481 answered with a **count**, asked only when the chain was empty, which
 * left a chain cut short after the same edit reading clean — its open question 6. ADR-0491 asks each
 * row by content instead (`stored-verdict-census.ts`): every row names the payload of the entry
 * `record()` appended before storing it, so a row whose content the chain no longer carries is a
 * destroyed entry whether the chain is empty or merely shorter. That is asked on **every** run, and
 * a column edit on an intact chain is not a finding, because the census reads only the two digests
 * and never the projection columns such an edit touches.
 *
 * `NO HISTORY` keeps exit 0 only where the chain is empty **and** the census read no row, which is
 * the one case these tables still cannot tell from a new scope (a scope whose verdict rows are also
 * gone needs an owner's `DELETE` past the fence, and then a witness outside the database —
 * ADR-0375's open end 2).
 */
export function verifyChainVerdict(input: {
  readonly chain: Pick<ChainVerificationReport, "ok" | "signatures">;
  readonly anchors: AnchorAuditReport;
  readonly truncation: ChainTruncationCheck;
  readonly witnessMemory: WitnessMemoryCheck;
}): VerifyChainVerdict {
  const disproves = witnessMemoryDisproves(input.witnessMemory);
  const unproven = witnessMemoryUnproven(input.witnessMemory);
  const census = input.witnessMemory.census;
  const censusDisproves = storedVerdictCensusDisproves(census);
  const censusUnproven = storedVerdictCensusUnproven(census);
  const chainEmpty = input.truncation.tailSequence === null;
  const examinedNothing = verificationExaminedNothing(
    input.chain.signatures.checked,
    input.truncation,
  );
  const headline = input.truncation.truncated
    ? "TRUNCATED"
    : disproves
      ? "HISTORY CONTRADICTED — a verdict this deployment stored attests history this scope no longer holds"
      : censusDisproves
        ? `HISTORY CONTRADICTED — ${census.absent.toString()} of ${String(census.rows)} verdict row(s) this deployment stored for this scope commit to chain content the chain no longer holds, each recorded after appending its own entry to this scope's chain`
        : unproven
          ? "UNPROVEN — the newest stored verdict could not be read, so whether this scope had history is not established"
          : censusUnproven
            ? census.outcome === "census_unreadable"
              ? "UNPROVEN — whether this deployment stored verdicts for this scope could not be read"
              : `UNPROVEN — ${census.unbound.toString()} stored verdict row(s) cannot be bound to the chain`
            : examinedNothing
              ? chainEmpty && census.outcome === "consistent"
                ? "NO HISTORY — the chain holds no entry, and this deployment stored no verdict for this scope"
                : "NO HISTORY — nothing was examined"
              : null;
  const ok =
    input.chain.ok &&
    !anchorAuditHasFindings(input.anchors) &&
    !input.truncation.truncated &&
    !disproves &&
    !unproven &&
    !censusDisproves &&
    !censusUnproven;
  return { headline, exitCode: ok ? 0 : 1 };
}
