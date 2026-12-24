import { aeadOpen, aeadSeal } from "@crossengin/crypto";

import type { ListSort } from "./store.js";

/**
 * The version tags a sealed cursor carries, at a **fixed offset** rather than as something to
 * recognise.
 *
 * A value starting with a tag is sealed and anything else is a legacy plaintext keyset token. That
 * is a declared format and not a probe (ADR-0329's rule), and it matters because the two formats are
 * not distinguishable by inspection: a plaintext cursor is base64url of JSON and a sealed one is
 * base64url of bytes, so "does it parse as `{k, id}`?" would read a sealed cursor whose random nonce
 * happened to decode into JSON as plaintext.
 *
 * Two envelopes (ADR-0612):
 *
 *   - **`s2.<generation>.<body>`** is what every cursor is sealed as now. The generation names the
 *     key that sealed it, so a deployment holding two keys across a rotation opens each cursor with
 *     the right one and never has to try both; and the generation is **also inside the AAD**, so
 *     relabelling `s2.2.` as `s2.1.` cannot open a cursor under a key it was not sealed for even in a
 *     deployment where two generations happened to derive one key.
 *   - **`s1.<body>`** is ADR-0346's envelope, still opened. It carries no generation, and the key it
 *     was sealed under is **generation 1** — `buildCursorKeySource` with no generation derived
 *     `DEFAULT_KEY_GENERATION`, which is 1 — so it is read as exactly that and opened only while the
 *     deployment holds generation 1.
 *
 * Any other `s<digits>.` tag is refused rather than read as plaintext: it is an envelope a later
 * binary minted, and a plaintext keyset is base64url, which never contains a `.`, so the prefix is
 * unambiguous. Before this, an `s2.` cursor would have reached an `s1.` reader as a plaintext token.
 */
export const SEALED_CURSOR_PREFIX = "s2.";

/** ADR-0346's envelope, opened as generation 1 and never minted. */
export const LEGACY_SEALED_CURSOR_PREFIX = "s1.";

/** The generation an `s1.` cursor was sealed under — `DEFAULT_KEY_GENERATION`'s value. */
export const LEGACY_SEALED_CURSOR_GENERATION = 1;

/**
 * The largest generation a cursor may name. Well inside a 32-bit integer, so a forged
 * `s2.99999999999999999999.` cannot reach `Number` precision loss, and far past any rotation count a
 * deployment will reach.
 */
export const MAX_CURSOR_KEY_GENERATION = 1_000_000;

/** `s<digits>.` — any sealed envelope, known or not. */
const SEALED_ENVELOPE_RE = /^s[0-9]+\./;
/** The canonical generation spelling: no sign, no leading zero, so one cursor has one spelling. */
const GENERATION_RE = /^[1-9][0-9]{0,6}$/;

/**
 * What a cursor is bound to: the request it may be replayed in.
 *
 * Not the principal, deliberately. Two callers in one tenant are served slices of one store
 * ordering — row filtering is post-hoc, at the handler — so A's position *is* a sound position for
 * B, and binding to the principal would refuse a legitimate replay (a shared link, a second
 * credential for one person, a key rotated between pages) while buying no confidentiality: the
 * position it discloses is the same position either caller's own walk would reach.
 */
export interface CursorSealContext {
  readonly tenantId: string;
  readonly entity: string;
  /** The **effective** sort the page was ordered by, which is what the keyset is aligned to. */
  readonly sort: readonly ListSort[];
}

/**
 * Why a cursor was refused.
 *
 * `not_for_this_request` is still **one** reason for everything the cryptography decides, and that
 * is a fact about the primitive rather than a simplification of it: GCM fails identically for a
 * tampered ciphertext, a cursor sealed for another tenant, entity or sort, and one whose generation
 * tag was rewritten — the context is an *input to the authenticator*, not a field that comes back
 * out to be compared, so two reasons there would claim a distinction the primitive does not make.
 *
 * The other two are decided **before any cryptography**, from the envelope alone, so they are facts
 * this module really has (ADR-0612):
 *
 *   - `key_generation_not_held`: the tag names a generation this deployment holds no key for — a
 *     walk that outlived a rotation's window, or a cursor naming a generation never issued. The
 *     remedy differs from a tampered cursor's in one useful way: nothing is wrong with the caller.
 *   - `plaintext_not_accepted`: a legacy plaintext keyset presented to a deployment that seals and
 *     refuses plaintext, which is the default since ADR-0612. A plaintext cursor carries no binding,
 *     so it can address any position under any sort, and a client can construct one.
 */
export const CURSOR_REFUSALS = [
  "not_for_this_request",
  "key_generation_not_held",
  "plaintext_not_accepted",
] as const;
export type CursorRefusal = (typeof CURSOR_REFUSALS)[number];

/**
 * What came in: a sealed cursor opened, a legacy plaintext one passed through, or a refusal.
 *
 * `plain` and `opened` are separate members although both carry a usable value, because the caller
 * may want to know which it got — a legacy cursor carries no context binding, so the confinement a
 * sealed one buys does not cover it.
 */
export type OpenedCursor =
  | { readonly kind: "plain"; readonly value: string }
  | { readonly kind: "opened"; readonly value: string }
  | { readonly kind: "refused"; readonly reason: CursorRefusal };

export interface CursorSealer {
  seal(plain: string, ctx: CursorSealContext): string;
  open(raw: string, ctx: CursorSealContext): OpenedCursor;
}

/** Resolves the per-tenant AEAD key. A wrong-length key throws, which is a boot-grade fault. */
export type CursorKeySource = (tenantId: string) => Uint8Array;

/**
 * The keys a sealer may use, by generation (ADR-0612).
 *
 * `current` is the generation every new cursor is sealed under and is always held. `keyFor` answers
 * the per-tenant key for a generation, or `null` when this deployment does not hold that generation
 * **at this moment** — which is how a rotation's bounded window ends: the ring answers `null` for the
 * previous generation once its window closes, and a cursor sealed under it is then refused by name.
 */
export interface CursorKeyRing {
  readonly current: number;
  keyFor(tenantId: string, generation: number): Uint8Array | null;
}

/**
 * Whether a legacy plaintext cursor is opened (ADR-0612). A **required** choice on the sealer, with
 * no default here: the deployment decides it (`refuse` unless `--accept-plaintext-cursors`), and a
 * default in this module would let a caller inherit the permissive answer by omission.
 */
export const LEGACY_PLAINTEXT_CURSOR_POLICIES = ["accept", "refuse"] as const;
export type LegacyPlaintextCursorPolicy = (typeof LEGACY_PLAINTEXT_CURSOR_POLICIES)[number];

export interface CursorSealerOptions {
  readonly legacyPlaintext: LegacyPlaintextCursorPolicy;
}

/** A ring holding one generation, for a caller with one key source. */
export function singleGenerationKeyRing(
  keyFor: CursorKeySource,
  generation: number,
): CursorKeyRing {
  return {
    current: generation,
    keyFor: (tenantId, asked) => (asked === generation ? keyFor(tenantId) : null),
  };
}

/**
 * The context binding, as **canonical JSON of `[tenantId, entity, sortSpec]`**.
 *
 * An array of strings rather than a delimiter-joined string: JSON renders it unambiguously by
 * construction, where a `\n`- or `:`-joined form would rest on an assumption about which characters
 * an entity or field name cannot contain — and if that assumption were ever wrong, two different
 * contexts would produce one AAD and a cursor would open under a request it was not issued for,
 * which is the whole thing this function exists to prevent. There is no object here and so no key
 * order to canonicalise; the ordering that *is* significant is the sort's own, which is preserved.
 */
export function cursorSealAad(ctx: CursorSealContext): Uint8Array {
  const sortSpec = ctx.sort.map((s) => `${s.field}:${s.direction}`);
  return Buffer.from(JSON.stringify([ctx.tenantId, ctx.entity, sortSpec]), "utf8");
}

/**
 * The `s2.` envelope's AAD: a domain tag and the generation, then the `s1.` binding's three fields
 * (ADR-0612). The generation is bound so a rewritten tag is refused by the authenticator even where
 * two generations derive one key; the domain tag is bound so an `s1.` body cannot be relabelled as
 * an `s2.` one (their AADs never coincide, since this array has five members and that one three).
 */
export function cursorSealAadV2(ctx: CursorSealContext, generation: number): Uint8Array {
  const sortSpec = ctx.sort.map((s) => `${s.field}:${s.direction}`);
  return Buffer.from(
    JSON.stringify(["crossengin.cursor.v2", generation, ctx.tenantId, ctx.entity, sortSpec]),
    "utf8",
  );
}

/**
 * The cursor envelope: seal on the way out, open on the way in.
 *
 * **The keyset cursor is opaque to the client, not to the store**, which is what makes this cheap —
 * the stores go on producing and consuming the plaintext keyset they always did, and nothing below
 * the handler knows this exists.
 *
 * Every cursor is sealed as `s2.<current>.` (ADR-0612). An incoming one is opened by its envelope:
 * `s2.<g>.` under generation `g` if the ring holds it, `s1.` under generation 1 if the ring holds
 * that, and a plaintext keyset **only** when `legacyPlaintext` is `accept`. The plaintext path was a
 * rollout bridge (ADR-0346): safe for confidentiality, since a client can only construct a plaintext
 * cursor whose contents it already knows, but carrying no binding at all — so a forged one could
 * name any position under any sort and be read against an ordering it was not derived from. A
 * deployment that has sealed for one rotation has no walk in flight that needs it, which is why the
 * deployment's default is `refuse`.
 */
export function buildCursorSealer(ring: CursorKeyRing, options: CursorSealerOptions): CursorSealer {
  return {
    seal(plain: string, ctx: CursorSealContext): string {
      const key = ring.keyFor(ctx.tenantId, ring.current);
      // The current generation is always held; a ring that answers otherwise is a construction
      // fault, and sealing under nothing — or quietly under another generation — is not an option.
      if (key === null)
        throw new Error(
          `cursor key ring holds no key for its current generation ${String(ring.current)}`,
        );
      const sealed = aeadSeal(key, Buffer.from(plain, "utf8"), cursorSealAadV2(ctx, ring.current));
      return `${SEALED_CURSOR_PREFIX}${String(ring.current)}.${Buffer.from(sealed).toString("base64url")}`;
    },

    open(raw: string, ctx: CursorSealContext): OpenedCursor {
      if (raw.startsWith(SEALED_CURSOR_PREFIX)) return openV2(raw, ctx);
      if (raw.startsWith(LEGACY_SEALED_CURSOR_PREFIX)) {
        const key = ring.keyFor(ctx.tenantId, LEGACY_SEALED_CURSOR_GENERATION);
        if (key === null) return { kind: "refused", reason: "key_generation_not_held" };
        return openBody(key, raw.slice(LEGACY_SEALED_CURSOR_PREFIX.length), cursorSealAad(ctx));
      }
      // An envelope this binary does not know: a later binary minted it. Refused, never read as
      // plaintext — a plaintext keyset is base64url and cannot contain the `.` that matched.
      if (SEALED_ENVELOPE_RE.test(raw)) return { kind: "refused", reason: "not_for_this_request" };
      if (options.legacyPlaintext === "refuse")
        return { kind: "refused", reason: "plaintext_not_accepted" };
      return { kind: "plain", value: raw };
    },
  };

  function openV2(raw: string, ctx: CursorSealContext): OpenedCursor {
    const rest = raw.slice(SEALED_CURSOR_PREFIX.length);
    const dot = rest.indexOf(".");
    const tag = dot === -1 ? "" : rest.slice(0, dot);
    if (!GENERATION_RE.test(tag)) return { kind: "refused", reason: "not_for_this_request" };
    const generation = Number(tag);
    if (generation > MAX_CURSOR_KEY_GENERATION)
      return { kind: "refused", reason: "not_for_this_request" };
    const key = ring.keyFor(ctx.tenantId, generation);
    if (key === null) return { kind: "refused", reason: "key_generation_not_held" };
    return openBody(key, rest.slice(dot + 1), cursorSealAadV2(ctx, generation));
  }
}

function openBody(key: Uint8Array, body: string, aad: Uint8Array): OpenedCursor {
  const opened = aeadOpen(key, Buffer.from(body, "base64url"), aad);
  // **`refused`, never `plain`.** Treating a value that claimed to be sealed and failed to open as a
  // legacy plaintext token would decode it to nothing and silently restart the walk from the
  // beginning — a tampered cursor answering 200 with page one, which reads as the walk working. The
  // tag said what this is; failing to open it is a refusal and not a fall-through.
  if (opened === null) return { kind: "refused", reason: "not_for_this_request" };
  return { kind: "opened", value: Buffer.from(opened).toString("utf8") };
}
