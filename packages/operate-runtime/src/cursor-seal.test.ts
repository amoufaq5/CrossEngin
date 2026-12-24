import { describe, expect, it } from "vitest";

import { aeadSeal } from "@crossengin/crypto";

import {
  CURSOR_REFUSALS,
  LEGACY_SEALED_CURSOR_PREFIX,
  SEALED_CURSOR_PREFIX,
  buildCursorSealer,
  cursorSealAad,
  cursorSealAadV2,
  singleGenerationKeyRing,
  type CursorKeyRing,
  type CursorSealContext,
} from "./cursor-seal.js";
import { decodeKeyset, encodeKeyset } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";

/** One deployment secret, one key for every tenant: the per-tenant source is the app's business. */
const KEY = new Uint8Array(32).fill(7);
const sealer = buildCursorSealer(
  singleGenerationKeyRing(() => KEY, 1),
  { legacyPlaintext: "accept" },
);
const refusing = buildCursorSealer(
  singleGenerationKeyRing(() => KEY, 1),
  { legacyPlaintext: "refuse" },
);

/** The body of an `s2.` cursor: everything after `s2.<generation>.`. */
function bodyOf(sealed: string): string {
  return sealed.slice(sealed.indexOf(".", SEALED_CURSOR_PREFIX.length) + 1);
}

/** An ADR-0346 `s1.` cursor, sealed exactly as that binary sealed it. */
function legacySealed(plain: string, c: CursorSealContext, key: Uint8Array = KEY): string {
  const sealed = aeadSeal(key, Buffer.from(plain, "utf8"), cursorSealAad(c));
  return LEGACY_SEALED_CURSOR_PREFIX + Buffer.from(sealed).toString("base64url");
}

/** A real keyset token, so what is sealed is the thing the stores actually produce. */
const PLAIN = encodeKeyset({ k: ["Bea", null], id: "r-2" });

function ctx(over: Partial<CursorSealContext> = {}): CursorSealContext {
  return {
    tenantId: TENANT,
    entity: "Roster",
    sort: [{ field: "name", direction: "asc" }],
    ...over,
  };
}

describe("cursor seal — round trip", () => {
  it("seals and opens, yielding the original token", () => {
    const opened = sealer.open(sealer.seal(PLAIN, ctx()), ctx());
    expect(opened.kind).toBe("opened");
    expect(opened.kind === "opened" ? opened.value : null).toBe(PLAIN);
    // And the recovered token is still a keyset the store can consume — the envelope is the only
    // thing that changed, so nothing below the handler needs to know this exists.
    expect(decodeKeyset(PLAIN)).toEqual({ k: ["Bea", null], id: "r-2" });
  });

  it("carries the version tag at a fixed offset", () => {
    expect(sealer.seal(PLAIN, ctx()).startsWith(SEALED_CURSOR_PREFIX)).toBe(true);
  });

  it("two seals of one cursor differ", () => {
    // Nonce freshness surfacing through this layer: equal ciphertexts for equal plaintexts would
    // make the token itself a stable identifier for a position across pages and callers.
    expect(sealer.seal(PLAIN, ctx())).not.toBe(sealer.seal(PLAIN, ctx()));
  });
});

describe("cursor seal — the disclosure is closed", () => {
  it("a sealed cursor does not parse as a base64url keyset", () => {
    // The pin. Before this the cursor was `base64url(JSON.stringify({k, id}))`, so a caller walking
    // at `limit=1` collected one id per page — including ids of rows the row filter withheld.
    const sealed = sealer.seal(PLAIN, ctx());
    expect(decodeKeyset(sealed)).toBeNull();
    // Not the plaintext token with a tag in front of it, which is the shape a "sealed" cursor would
    // take if the envelope were ever reduced to a label.
    expect(sealed).not.toContain(PLAIN);

    // And nothing keyset-shaped survives even if a reader strips the tag and decodes by hand.
    const body = Buffer.from(bodyOf(sealed), "base64url").toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    const isKeysetShaped =
      parsed !== null &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { k?: unknown }).k) &&
      typeof (parsed as { id?: unknown }).id === "string";
    expect(isKeysetShaped).toBe(false);
  });
});

describe("cursor seal — a legacy plaintext cursor passes through only when accepted", () => {
  it("is refused by name under the refusing policy, the deployment default (ADR-0612)", () => {
    expect(refusing.open(PLAIN, ctx())).toEqual({
      kind: "refused",
      reason: "plaintext_not_accepted",
    });
  });

  it("is reported as plain, with the value unchanged, under the accepting policy", () => {
    // Accepted so a rollout does not break the walks in flight. Safe because a client can only
    // construct a plaintext cursor whose contents it already knows.
    const opened = sealer.open(PLAIN, ctx());
    expect(opened).toEqual({ kind: "plain", value: PLAIN });
  });

  it("a legacy cursor is not bound to anything", () => {
    // The stated cost: the confinement below reaches sealed cursors only, so the same token opens
    // under every context. Pinned so that `plain` is understood as a gap and not as a binding.
    expect(sealer.open(PLAIN, ctx({ entity: "Ward" })).kind).toBe("plain");
    expect(sealer.open(PLAIN, ctx({ tenantId: OTHER_TENANT })).kind).toBe("plain");
  });
});

describe("cursor seal — a prefixed value that will not open is refused", () => {
  it("refuses a corrupt body rather than reading it as plaintext", () => {
    // `refused` and never `plain`: falling back would decode to nothing and silently restart the
    // walk, so a tampered cursor would answer 200 with page one.
    expect(sealer.open(`${SEALED_CURSOR_PREFIX}not-a-sealed-cursor`, ctx())).toEqual({
      kind: "refused",
      reason: "not_for_this_request",
    });
  });

  it("refuses a flipped byte in an otherwise valid seal", () => {
    // Flipped at the *front* of the body, not the end: base64url's final character can carry unused
    // bits, so editing it may decode to the identical bytes and prove nothing.
    const sealed = sealer.seal(PLAIN, ctx());
    const body = bodyOf(sealed);
    const head = sealed.slice(0, sealed.length - body.length);
    const first = body.slice(0, 1);
    const flipped = `${head}${first === "A" ? "B" : "A"}${body.slice(1)}`;
    expect(sealer.open(flipped, ctx()).kind).toBe("refused");
  });

  it("refuses an empty body and a bare tag", () => {
    expect(sealer.open(SEALED_CURSOR_PREFIX, ctx()).kind).toBe("refused");
  });

  it("refuses a seal made under a different key", () => {
    const rotated = buildCursorSealer(
      singleGenerationKeyRing(() => new Uint8Array(32).fill(9), 1),
      {
        legacyPlaintext: "refuse",
      },
    );
    expect(sealer.open(rotated.seal(PLAIN, ctx()), ctx()).kind).toBe("refused");
  });
});

describe("cursor seal — the context is three separate bindings", () => {
  it("refuses a cursor sealed for another entity", () => {
    const sealed = sealer.seal(PLAIN, ctx({ entity: "Roster" }));
    expect(sealer.open(sealed, ctx({ entity: "Ward" })).kind).toBe("refused");
  });

  it("refuses a cursor sealed for another tenant", () => {
    const sealed = sealer.seal(PLAIN, ctx({ tenantId: TENANT }));
    expect(sealer.open(sealed, ctx({ tenantId: OTHER_TENANT })).kind).toBe("refused");
  });

  it("refuses a cursor sealed under another sort", () => {
    // Confinement, and a soundness fix with it: `isAfter` compares the cursor's `k[i]` against
    // `sort[i]`'s field, so replaying a cursor under a different `?sort` produced a meaningless
    // keyset comparison. The fix reaches sealed cursors only — the legacy path keeps the hole.
    const sealed = sealer.seal(PLAIN, ctx({ sort: [{ field: "name", direction: "asc" }] }));
    expect(sealer.open(sealed, ctx({ sort: [{ field: "ward", direction: "asc" }] })).kind).toBe(
      "refused",
    );
  });
});

describe("cursorSealAad", () => {
  function aad(over: Partial<CursorSealContext> = {}): string {
    return Buffer.from(cursorSealAad(ctx(over))).toString("utf8");
  }

  it("renders the context as canonical JSON of [tenantId, entity, sortSpec]", () => {
    expect(aad()).toBe(`["${TENANT}","Roster",["name:asc"]]`);
  });

  it("differs for two contexts that differ only in sort direction", () => {
    expect(aad({ sort: [{ field: "name", direction: "asc" }] })).not.toBe(
      aad({ sort: [{ field: "name", direction: "desc" }] }),
    );
  });

  it("sort order matters", () => {
    // `a,b` and `b,a` are different orderings and so different positions; a set-shaped binding
    // would let a cursor from one open under the other.
    const ab: readonly { field: string; direction: "asc" }[] = [
      { field: "a", direction: "asc" },
      { field: "b", direction: "asc" },
    ];
    expect(aad({ sort: ab })).not.toBe(aad({ sort: [...ab].reverse() }));
  });

  it("an empty sort is expressible and binds", () => {
    // The common case — no view default and no `?sort` — so it has to be a context like any other
    // rather than something that skips the binding.
    expect(aad({ sort: [] })).toBe(`["${TENANT}","Roster",[]]`);
    const sealed = sealer.seal(PLAIN, ctx({ sort: [] }));
    expect(sealer.open(sealed, ctx({ sort: [] })).kind).toBe("opened");
    expect(sealer.open(sealed, ctx()).kind).toBe("refused");
  });

  it("is unambiguous where a delimiter-joined form would not be", () => {
    // The reason it is JSON: a `:`-joined string would render these two contexts identically, and
    // then a cursor would open under a request it was not issued for.
    expect(aad({ entity: "A", sort: [{ field: "b:asc", direction: "asc" }] })).not.toBe(
      aad({ entity: "A:b", sort: [{ field: "asc", direction: "asc" }] }),
    );
  });
});

describe("cursor seal — generations (ADR-0612)", () => {
  const OLD_KEY = new Uint8Array(32).fill(1);
  const NEW_KEY = new Uint8Array(32).fill(2);
  /** A rotation's window: generation 2 current, generation 1 still held. */
  function ring(previousHeld: boolean): CursorKeyRing {
    return {
      current: 2,
      keyFor: (_t, g) => (g === 2 ? NEW_KEY : g === 1 && previousHeld ? OLD_KEY : null),
    };
  }
  const before = buildCursorSealer(
    singleGenerationKeyRing(() => OLD_KEY, 1),
    { legacyPlaintext: "refuse" },
  );

  it("names the sealing generation in the tag", () => {
    expect(before.seal(PLAIN, ctx()).startsWith("s2.1.")).toBe(true);
    expect(
      buildCursorSealer(ring(true), { legacyPlaintext: "refuse" })
        .seal(PLAIN, ctx())
        .startsWith("s2.2."),
    ).toBe(true);
  });

  it("opens a cursor sealed before a rotation while the previous generation is held", () => {
    const during = buildCursorSealer(ring(true), { legacyPlaintext: "refuse" });
    expect(during.open(before.seal(PLAIN, ctx()), ctx())).toEqual({ kind: "opened", value: PLAIN });
  });

  it("refuses it by name once the previous generation's window has closed", () => {
    const after = buildCursorSealer(ring(false), { legacyPlaintext: "refuse" });
    expect(after.open(before.seal(PLAIN, ctx()), ctx())).toEqual({
      kind: "refused",
      reason: "key_generation_not_held",
    });
  });

  it("opens an ADR-0346 s1 cursor as generation 1, and refuses it when generation 1 is gone", () => {
    const legacy = legacySealed(PLAIN, ctx(), OLD_KEY);
    expect(
      buildCursorSealer(ring(true), { legacyPlaintext: "refuse" }).open(legacy, ctx()),
    ).toEqual({
      kind: "opened",
      value: PLAIN,
    });
    expect(
      buildCursorSealer(ring(false), { legacyPlaintext: "refuse" }).open(legacy, ctx()),
    ).toEqual({
      kind: "refused",
      reason: "key_generation_not_held",
    });
  });

  it("binds the generation in the AAD, so a relabelled tag fails even when two generations share a key", () => {
    // The generation-1 ambiguity, read the other way: if generations 1 and 2 derived one key, a
    // rewritten tag would otherwise open. The AAD carries the generation, so it does not.
    const sameKey: CursorKeyRing = { current: 2, keyFor: () => KEY };
    const s = buildCursorSealer(sameKey, { legacyPlaintext: "refuse" });
    const sealed = s.seal(PLAIN, ctx());
    expect(s.open(sealed, ctx()).kind).toBe("opened");
    const relabelled = sealed.replace(/^s2\.2\./, "s2.1.");
    expect(relabelled).not.toBe(sealed);
    expect(s.open(relabelled, ctx())).toEqual({ kind: "refused", reason: "not_for_this_request" });
  });

  it("does not let an s1 body be relabelled as s2", () => {
    const legacy = legacySealed(PLAIN, ctx());
    const relabelled = `s2.1.${legacy.slice(LEGACY_SEALED_CURSOR_PREFIX.length)}`;
    expect(sealer.open(relabelled, ctx()).kind).toBe("refused");
  });

  it("refuses a non-canonical or out-of-range generation before any key is asked for", () => {
    let asked = 0;
    const counting = buildCursorSealer(
      { current: 1, keyFor: () => ((asked += 1), KEY) },
      { legacyPlaintext: "accept" },
    );
    for (const raw of [
      "s2.01.AAAA",
      "s2.0.AAAA",
      "s2.-1.AAAA",
      "s2.x.AAAA",
      "s2.AAAA",
      "s2.99999999.AAAA",
      "s2..",
    ]) {
      expect(counting.open(raw, ctx())).toEqual({
        kind: "refused",
        reason: "not_for_this_request",
      });
    }
    expect(asked).toBe(0);
  });

  it("refuses an envelope a later binary minted, even when plaintext is accepted", () => {
    // A plaintext keyset is base64url and never contains a `.`, so `s3.` is a sealed claim.
    expect(sealer.open("s3.1.AAAA", ctx())).toEqual({
      kind: "refused",
      reason: "not_for_this_request",
    });
    expect(sealer.open("s10.AAAA", ctx())).toEqual({
      kind: "refused",
      reason: "not_for_this_request",
    });
  });

  it("refuses to seal under a ring that does not hold its current generation", () => {
    const broken = buildCursorSealer(
      { current: 3, keyFor: () => null },
      { legacyPlaintext: "refuse" },
    );
    expect(() => broken.seal(PLAIN, ctx())).toThrow(/current generation 3/);
  });

  it("keeps the s2 AAD apart from the s1 AAD", () => {
    expect(Buffer.from(cursorSealAadV2(ctx(), 1)).toString("utf8")).toBe(
      `["crossengin.cursor.v2",1,"${TENANT}","Roster",["name:asc"]]`,
    );
  });

  it("has exactly the three refusal reasons the handler maps", () => {
    expect([...CURSOR_REFUSALS]).toEqual([
      "not_for_this_request",
      "key_generation_not_held",
      "plaintext_not_accepted",
    ]);
  });
});
