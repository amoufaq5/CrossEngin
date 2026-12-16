// A revised proposal's relation to the one it revises (ADR-0493), as the server sends it on the
// proposal, the design job poll and the platform review. Shared by AI Studio and the review queue,
// so the tenant who asked for a revision and the reviewer approving it read one sentence.

export type RevisionRemovalKind = "entity" | "field" | "role" | "workflow" | "view";

export interface RevisionRemoval {
  readonly kind: RevisionRemovalKind;
  readonly name: string;
}

export interface RevisionFragment {
  readonly revisesId: string;
  /** `null` when the proposal it revises is no longer readable. */
  readonly base: { readonly id: string; readonly name: string; readonly status: string } | null;
  /** `null` when the server could not compare the two. */
  readonly removed: ReadonlyArray<RevisionRemoval> | null;
}

export type RevisionStanding =
  | { readonly kind: "base_gone" }
  | { readonly kind: "not_compared"; readonly baseName: string }
  | { readonly kind: "removes_nothing"; readonly baseName: string }
  | { readonly kind: "removes"; readonly baseName: string; readonly lines: ReadonlyArray<string> };

/**
 * What to tell a reader about a revision. `not_compared` and `removes_nothing` are kept apart: the
 * first says the server could not look, the second that it looked and found nothing removed, and
 * rendering the first as the second would tell a reviewer a revision is additive when nobody knows.
 */
export function revisionStanding(fragment: RevisionFragment): RevisionStanding {
  if (fragment.base === null) return { kind: "base_gone" };
  const baseName = fragment.base.name;
  if (fragment.removed === null) return { kind: "not_compared", baseName };
  if (fragment.removed.length === 0) return { kind: "removes_nothing", baseName };
  return {
    kind: "removes",
    baseName,
    lines: fragment.removed.map((r) => `${r.kind} ${r.name}`),
  };
}
