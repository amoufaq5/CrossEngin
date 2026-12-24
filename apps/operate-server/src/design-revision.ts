import {
  ESTIMATED_CHARS_PER_TOKEN,
  estimateTokensFromChars,
  estimateTokensFromScript,
} from "@crossengin/ai-architect-runtime";
import { resolvedFieldNames } from "@crossengin/kernel/ddl";
import { ManifestSchema, type Manifest } from "@crossengin/kernel/manifest";

/**
 * A revision of an existing proposal (ADR-0493): the model is shown the proposal's manifest and the
 * person's instruction, and answers with the whole revised manifest, which then runs the designer's
 * own loop — parse, lineage, validation, retries, budget, ceiling, residency — exactly as a design
 * does. The shape is the kernel's `ManifestPatch` (`{baseHash, manifest}`: a full manifest anchored
 * to the one it revises), which the Architect agent contract's `proposeManifestPatch` tool already
 * carries (`packages/ai-architect`); a proposal's manifest is never rewritten after insert — only its
 * status and review columns move — so the base's id is the anchor and no hash comparison is owed.
 */
export interface DesignRevision {
  /** The manifest of the proposal being revised, as stored. */
  readonly previous: Record<string, unknown>;
  /**
   * Whether the person said this instruction removes or renames something. Required and not
   * defaulted at this layer: whether a model may drop an entity is the person's decision, and the
   * route is where the person says it.
   */
  readonly allowRemovals: boolean;
}

/**
 * What a revision can take away, by name. A rename is indistinguishable from a removal plus an
 * addition at this level, and is reported as the removal — which is the half that loses data.
 */
export const REVISION_REMOVAL_KINDS = ["entity", "field", "role", "workflow", "view"] as const;
export type RevisionRemovalKind = (typeof REVISION_REMOVAL_KINDS)[number];

export interface RevisionRemoval {
  readonly kind: RevisionRemovalKind;
  /** `Entity` for an entity, `Entity.field` for a field, the record key otherwise. */
  readonly name: string;
}

function keysOf(value: Record<string, unknown> | undefined): readonly string[] {
  return value === undefined ? [] : Object.keys(value);
}

/**
 * Everything `previous` declares that `next` does not, deterministically and by name.
 *
 * Not the kernel's `computeManifestDiff`, measured: that function throws
 * `UnsupportedDiffChangeError` when a field's type kind changes, and retyping a field (`text` to
 * `enum`, say) is an ordinary thing to ask a revision for — a removal report that throws on a
 * legitimate revision would refuse it. Fields are compared over `resolvedFieldNames` against each
 * side's own traits, because that is the set the served table has columns for (ADR-0361): a field
 * that moves from an entity into one of its traits is not a removal.
 */
export function revisionRemovals(previous: Manifest, next: Manifest): readonly RevisionRemoval[] {
  const out: RevisionRemoval[] = [];
  const nextEntities = new Map((next.entities ?? []).map((e) => [e.name, e]));
  for (const entity of previous.entities ?? []) {
    const after = nextEntities.get(entity.name);
    if (after === undefined) {
      out.push({ kind: "entity", name: entity.name });
      continue;
    }
    const kept = resolvedFieldNames(after, next.traits ?? []);
    for (const field of resolvedFieldNames(entity, previous.traits ?? [])) {
      if (!kept.has(field)) out.push({ kind: "field", name: `${entity.name}.${field}` });
    }
  }
  const pairs: ReadonlyArray<
    readonly [RevisionRemovalKind, readonly string[], ReadonlySet<string>]
  > = [
    ["role", keysOf(previous.roles), new Set(keysOf(next.roles))],
    ["workflow", keysOf(previous.workflows), new Set(keysOf(next.workflows))],
    ["view", keysOf(previous.views), new Set(keysOf(next.views))],
  ];
  for (const [kind, before, after] of pairs) {
    for (const name of before) if (!after.has(name)) out.push({ kind, name });
  }
  return out;
}

export function formatRevisionRemoval(removal: RevisionRemoval): string {
  return `${removal.kind} ${removal.name}`;
}

/** The stored base manifest as the kernel reads it, or `null` when it no longer parses. */
export function parseRevisionBase(previous: Record<string, unknown>): Manifest | null {
  const parsed = ManifestSchema.safeParse(previous);
  return parsed.success ? parsed.data : null;
}

/**
 * The largest base, in characters of compact JSON, a revision accepts under a given output budget.
 *
 * The model has to answer with the whole manifest, so a base whose JSON alone needs more output
 * tokens than the designer allows cannot come back in one reply: every attempt would be a paid
 * `truncated_json`. Priced at `ESTIMATED_CHARS_PER_TOKEN`, which over-counts tokens, so the bound
 * refuses a revision that might have fitted rather than admitting one that cannot — the direction
 * that costs nothing. Necessary and not sufficient: the revised manifest is the base plus whatever
 * was asked for.
 */
export function revisionBaseLimitChars(maxOutputTokens: number, maxResponseChars: number): number {
  return Math.min(maxResponseChars, Math.floor(maxOutputTokens * ESTIMATED_CHARS_PER_TOKEN));
}

/**
 * The base's JSON in tokens, by the worse of the character reading and the script-aware one — the
 * composition the cost ceiling uses (`estimateInputTokens`). The character bound alone admits a base
 * whose Arabic labels (ADR-0558) tokenise at about two characters a token, which then cannot come back
 * within the output budget and costs a paid `truncated_json` per attempt.
 */
export function revisionBaseTokens(previousJson: string): number {
  return Math.max(
    estimateTokensFromChars(previousJson.length),
    estimateTokensFromScript([previousJson]),
  );
}

export function buildRevisionUserPrompt(input: {
  readonly instruction: string;
  readonly previousJson: string;
  readonly allowRemovals: boolean;
}): string {
  return [
    "Revise this existing CrossEngin manifest. It is the system the business already has (or has drafted):",
    "",
    input.previousJson,
    "",
    "Make this change:",
    "",
    input.instruction,
    "",
    "Respond with the COMPLETE revised manifest as one JSON object — every entity, field, role, permission, workflow and view, not only what changed.",
    "Keep meta.slug and meta.extends as they are, and keep everything the change does not concern exactly as it is.",
    // ADR-0558: the labels travel with what they label. A revision keeps every label of what it keeps
    // and adds one for what it adds — and a base designed before labels were required gains them here.
    "Keep i18n.translations: every label of what you keep stays, and everything the manifest declares without an Arabic label — including what you add — gets one.",
    input.allowRemovals
      ? "The change may remove or rename entities, fields, roles, workflows or views where it asks for that; remove nothing else."
      : "Do NOT remove or rename any entity, field, role, workflow or view: this change only adds or alters. A rename is a removal.",
  ].join("\n");
}

/** What a person or a reviewer is told beside a revised proposal: what it revises and what it dropped. */
export interface RevisionFragment {
  readonly revisesId: string;
  /** `null` when the base is no longer readable in the proposal's tenant. */
  readonly base: { readonly id: string; readonly name: string; readonly status: string } | null;
  /** `null` when either side no longer parses, so the comparison could not be made. */
  readonly removed: readonly RevisionRemoval[] | null;
}

/**
 * The fragment for a proposal that revises `revisesId`, given the base as read (or `null`). One
 * function for the tenant's view and the reviewer's, recomputed from the two stored manifests on
 * every read rather than stored: a proposal's manifest is never rewritten after insert, so the
 * comparison is a function of rows that exist, and a stored copy could only come to disagree.
 */
export function revisionFragmentFor(
  revisesId: string,
  base: {
    readonly id: string;
    readonly name: string;
    readonly status: string;
    readonly manifest: Record<string, unknown>;
  } | null,
  manifest: Record<string, unknown>,
): RevisionFragment {
  if (base === null) return { revisesId, base: null, removed: null };
  const before = parseRevisionBase(base.manifest);
  const after = parseRevisionBase(manifest);
  return {
    revisesId,
    base: { id: base.id, name: base.name, status: base.status },
    removed: before === null || after === null ? null : revisionRemovals(before, after),
  };
}

export function removalCorrectiveMessage(removals: readonly RevisionRemoval[]): string {
  return [
    "That revision removed or renamed what the current manifest declares, and this revision may not remove anything. Put these back unchanged and respond again with ONLY the complete JSON object:",
    ...removals.map((r) => `- ${formatRevisionRemoval(r)}`),
  ].join("\n");
}
