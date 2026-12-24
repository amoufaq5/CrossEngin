import type { ChainedLogEntry } from "@crossengin/forensics";

/**
 * Every verdict row this deployment stored for a scope, compared against that scope's chain by
 * **content** (ADR-0491).
 *
 * The baseline the witness memory reads (`latestBaseline`) is a *filtered* read — `verdict =
 * 'verified' AND chain_sequence_number IS NOT NULL` — over columns a tenant-context session can
 * `UPDATE`, because this table's isolation arm is `ALL`-scope and its `USING` doubles as its `WITH
 * CHECK`. One write takes every row out of the filter, and after it a destroyed scope read as new:
 * on `verify-chain` until ADR-0481's census, and on the hourly pass until this module, where
 * `isEmptyScope` discarded the report with zero callbacks.
 *
 * ADR-0481's census counted the rows and spoke only when the chain was empty. This one asks each row
 * the question its digest already answers: `record()` appends the verdict's chain entry to the
 * **same scope's** chain before it stores the row, and the row's `payload_sha256` is that entry's own
 * `payloadSha256` (`canonicalStoredReport` and `integrityVerdictPayload` emit the same bytes, pinned
 * by a test that hashes both). So **every row a deployment wrote names content its chain once
 * held**, and nothing in the workspace deletes a chain entry. A row whose digest the chain no longer
 * carries is therefore a destroyed entry — with the chain empty (ADR-0481's case) and, which the
 * count could not see, with the chain cut short (ADR-0481's open question 6).
 *
 * Two digests per row and both must be carried, because each alone is one column:
 *
 *   - the **recorded** digest (`payload_sha256`) is what the writer derived and the row still says;
 *   - the **report** digest is recomputed here from the stored `report`.
 *
 * A tamperer who wants a row to pass after its entry is gone must make *both* name an entry that
 * survives. Setting `payload_sha256` to a surviving entry's digest leaves the report's digest absent;
 * rewriting the report to a surviving verdict's report leaves the recorded digest absent; rewriting
 * both to one surviving verdict's content needs a distinct surviving verdict per row, because
 * `verdict_id` is a prefix of that digest and is UNIQUE — and the rows cannot be deleted (ADR-0400's
 * restrictive `FOR DELETE` fence). The columns a projection carries beside them (`verdict`,
 * `verified_at`, the anchor) are deliberately **not** read: the cheapest edit, flipping `verdict`,
 * is exactly the one that empties the baseline, and a census that refused such a row would grade the
 * attack it exists for `unproven`.
 *
 * What it does not reach, stated rather than hidden: a forged chain entry carrying a row's digest
 * would satisfy it, and that is the signature check's subject (the full fold, ADR-0437's periodic
 * re-fold); and a scope whose verdict rows were deleted past the fence by a role that bypasses RLS
 * has no census to read — ADR-0375's open end 2, a witness outside the database.
 */

/** One stored verdict row's binding to the chain. Never carries the report itself. */
export interface StoredVerdictClaim {
  /** `verdict_id`, for naming the row; `null` when the column does not read as one. */
  readonly verdictId: string | null;
  /** `payload_sha256` as stored, when it is a well-formed 64-hex digest. */
  readonly recordedDigest: string | null;
  /** The digest recomputed from the stored `report`; `null` when the report does not parse. */
  readonly reportDigest: string | null;
}

/**
 * What a read of the census answered. `unreadable` is its own answer rather than an empty list, for
 * `attestedWitnessFrom`'s reason: a census that did not happen is not a census of nothing.
 */
export type StoredVerdictCensus =
  | { readonly kind: "read"; readonly claims: readonly StoredVerdictClaim[] }
  | { readonly kind: "unreadable"; readonly detail: string };

/** Reads the census for one scope. Supplied exactly when the deployment records verdicts. */
export type StoredVerdictCensusSource = (scope: string | null) => Promise<StoredVerdictCensus>;

export const STORED_VERDICT_CENSUS_OUTCOMES = [
  /** No verdict store was supplied, so there is no census to read. */
  "not_recorded",
  /** The census could not be read, so whether this scope had history is not established. */
  "census_unreadable",
  /**
   * The chain this pass holds is not a reading from the beginning, or is withheld because the reader
   * refused a row of it — the provenance rule the witness memory and the anchor audit apply, for the
   * same reason: absence is conclusive only over a chain read from genesis and read whole.
   */
  "unverifiable_here",
  /** At least one stored row names content the chain no longer carries. The finding. */
  "absent_from_chain",
  /**
   * Every row's digests are carried, and at least one row cannot be bound: its report does not parse
   * (so only the recorded digest was checked, and that one column could have been set to any
   * surviving entry's), or its two digests disagree. Either is an edit or a schema evolution, and
   * neither establishes anything — the grade `prior_unreadable` has for the newest baseline.
   */
  "unbound_rows",
  /** Every row's two digests name content the chain carries. Includes a scope with no rows. */
  "consistent",
] as const;
export type StoredVerdictCensusOutcome = (typeof STORED_VERDICT_CENSUS_OUTCOMES)[number];

/**
 * The same three-valued axis `WITNESS_MEMORY_GRADE` answers on, and for the same reasons:
 * `census_unreadable` and `unbound_rows` are `unproven` because a verdict row is a projection whose
 * writer swallows a failed write (ADR-0399), while `absent_from_chain` is `disproves` because a row
 * this binary wrote proves an entry existed and nothing lawfully removes one.
 */
export const STORED_VERDICT_CENSUS_GRADE: Readonly<
  Record<StoredVerdictCensusOutcome, "disproves" | "unproven" | "no_claim">
> = {
  not_recorded: "no_claim",
  census_unreadable: "unproven",
  unverifiable_here: "no_claim",
  absent_from_chain: "disproves",
  unbound_rows: "unproven",
  consistent: "no_claim",
};

/** How many absent rows are named on the check; the count is always whole. */
export const MAX_NAMED_ABSENT_VERDICTS = 10;

export interface StoredVerdictCensusCheck {
  readonly outcome: StoredVerdictCensusOutcome;
  /** Rows read, or `null` when no census was read. */
  readonly rows: number | null;
  /** Rows at least one of whose digests the chain does not carry. */
  readonly absent: number;
  /** Rows whose digests are carried and which cannot be bound (see `unbound_rows`). */
  readonly unbound: number;
  /** The first `MAX_NAMED_ABSENT_VERDICTS` absent rows' `verdict_id`s, for finding them. */
  readonly absentVerdictIds: readonly string[];
}

function noCensus(
  outcome: "not_recorded" | "census_unreadable" | "unverifiable_here",
  rows: number | null,
): StoredVerdictCensusCheck {
  return { outcome, rows, absent: 0, unbound: 0, absentVerdictIds: [] };
}

/**
 * A census that was **not read**, for a caller building a check by hand — `noWitnessMemory`'s shape
 * and its reason: `not_recorded` and deliberately not `consistent`, which would assert a reading.
 */
export function noStoredVerdictCensus(): StoredVerdictCensusCheck {
  return noCensus("not_recorded", null);
}

export function compareStoredVerdicts(input: {
  readonly census: StoredVerdictCensus | null;
  readonly chain: readonly ChainedLogEntry[] | null;
}): StoredVerdictCensusCheck {
  const { census, chain } = input;
  if (census === null) return noCensus("not_recorded", null);
  if (census.kind === "unreadable") return noCensus("census_unreadable", null);
  const rows = census.claims.length;
  // Before the chain question, so a scope with no rows is `consistent` whatever chain this pass
  // holds: an empty census makes no claim a window could fail to answer.
  if (rows === 0)
    return { outcome: "consistent", rows, absent: 0, unbound: 0, absentVerdictIds: [] };
  if (chain === null) return noCensus("unverifiable_here", rows);
  const lowest = chain[0]?.sequenceNumber;
  if (lowest !== undefined && lowest > 0) return noCensus("unverifiable_here", rows);

  const carried = new Set(chain.map((e) => e.payloadSha256));
  let absent = 0;
  let unbound = 0;
  const absentVerdictIds: string[] = [];
  for (const claim of census.claims) {
    const digests = [claim.recordedDigest, claim.reportDigest].filter(
      (d): d is string => d !== null,
    );
    if (digests.length > 0 && digests.some((d) => !carried.has(d))) {
      absent += 1;
      if (claim.verdictId !== null && absentVerdictIds.length < MAX_NAMED_ABSENT_VERDICTS) {
        absentVerdictIds.push(claim.verdictId);
      }
      continue;
    }
    const bound =
      claim.reportDigest !== null &&
      (claim.recordedDigest === null || claim.recordedDigest === claim.reportDigest);
    if (!bound) unbound += 1;
  }
  const outcome: StoredVerdictCensusOutcome =
    absent > 0 ? "absent_from_chain" : unbound > 0 ? "unbound_rows" : "consistent";
  return { outcome, rows, absent, unbound, absentVerdictIds };
}

export function storedVerdictCensusDisproves(check: StoredVerdictCensusCheck): boolean {
  return STORED_VERDICT_CENSUS_GRADE[check.outcome] === "disproves";
}

export function storedVerdictCensusUnproven(check: StoredVerdictCensusCheck): boolean {
  return STORED_VERDICT_CENSUS_GRADE[check.outcome] === "unproven";
}

/**
 * The census as an operator reads it: silent on `consistent` (every healthy pass) and on
 * `not_recorded` (the witness memory's own line already says no verdict is recorded), a line for
 * everything else. Counts only — never a digest or an id, the witness memory's rule for the lines it
 * prints; the ids are on the check and on the escalation row.
 */
export function formatStoredVerdictCensus(check: StoredVerdictCensusCheck): readonly string[] {
  switch (check.outcome) {
    case "consistent":
    case "not_recorded":
      return [];
    case "census_unreadable":
      return [
        "  stored verdicts: the census could not be read, so whether this scope had history is not established",
      ];
    case "unverifiable_here":
      return [
        `  stored verdicts: ${String(check.rows)} row(s) not compared — this pass holds no whole chain read from genesis`,
      ];
    case "absent_from_chain":
      return [
        `  stored verdicts: HISTORY DESTROYED — ${check.absent.toString()} of ${String(check.rows)} verdict row(s) this` +
          " deployment stored commit to chain content this scope's chain no longer holds",
        "    each was stored after its own entry was appended to this chain, and nothing in this workspace deletes a chain entry",
      ];
    case "unbound_rows":
      return [
        `  stored verdicts: ${check.unbound.toString()} of ${String(check.rows)} row(s) cannot be bound to the chain` +
          " (a report that does not parse, or two digests that disagree)",
      ];
  }
}
