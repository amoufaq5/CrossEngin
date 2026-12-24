import { hkdfSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import { AEAD_KEY_BYTES } from "./aead.js";
import { sha256 } from "./hashing.js";
import {
  BANK_FEED_SEALING_KEY_DERIVATION_INFO,
  deriveBankFeedRoutingKey,
  deriveBankFeedSealingKey,
  parseBankFeedSecret,
  derivePaymentGatewaySealingKey,
  PAYMENT_GATEWAY_SEALING_KEY_DERIVATION_INFO,
  parsePaymentGatewaySecret,
  ACCESS_REQUEST_CONTACT_EMAIL_DERIVATION_INFO,
  CAREERS_CONSENT_WITHDRAWAL_DERIVATION_INFO,
  deriveCareersConsentWithdrawalKey,
  NOTIFICATION_UNSUBSCRIBE_DERIVATION_INFO,
  PHONE_VERIFICATION_DERIVATION_INFO,
  deriveNotificationUnsubscribeKey,
  derivePhoneVerificationKey,
  SUBJECT_ACCESS_IDENTIFIER_DERIVATION_INFO,
  deriveSubjectAccessIdentifierKey,
  COLUMN_KEY_BYTES,
  COLUMN_KEY_DERIVATION_INFO,
  COLUMN_SECRET_REFUSAL_REASONS,
  CURSOR_KEY_DERIVATION_INFO,
  ColumnSecretRefused,
  DEFAULT_KEY_GENERATION,
  KEK_KEY_DERIVATION_INFO,
  MIN_COLUMN_SECRET_BYTES,
  MIN_COLUMN_SECRET_DISTINCT_BYTES,
  PLATFORM_COLUMN_KEY_SCOPE,
  columnKeyFingerprint,
  deriveAccessRequestContactKey,
  deriveTenantColumnKey,
  deriveTenantCursorKey,
  deriveTenantKek,
  isColumnSecretRefusalReason,
  parseColumnEncryptionSecret,
  parseCredentialPepper,
  parseCursorEncryptionSecret,
  deriveOidcClientSecretKey,
  deriveOidcStateKey,
  OIDC_CLIENT_SECRET_KEY_DERIVATION_INFO,
  OIDC_STATE_KEY_DERIVATION_INFO,
  parseOidcSsoSecret,
  EINVOICE_SEALING_KEY_DERIVATION_INFO,
  deriveEinvoiceSealingKey,
  parseEinvoiceSecret,
  deriveTrackTraceSealingKey,
  parseTrackTraceSecret,
  TRACK_TRACE_SEALING_KEY_DERIVATION_INFO,
  WEBHOOK_SEALING_KEY_DERIVATION_INFO,
  deriveWebhookSealingKey,
  MESSAGE_SENDER_SEALING_KEY_DERIVATION_INFO,
  deriveMessageSenderSealingKey,
  parseMessageSenderSecret,
  parseWebhookSecret,
} from "./key-derivation.js";

const SECRET_TEXT = "crossengin-column-secret-0123456789abcdef";
const SECRET = parseColumnEncryptionSecret(SECRET_TEXT);
const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";

describe("key-derivation constants", () => {
  it("pins the info string", () => {
    expect(COLUMN_KEY_DERIVATION_INFO).toBe("crossengin.column-encryption.v1");
  });

  it("pins the cursor info string, and that it is not the column one", () => {
    expect(CURSOR_KEY_DERIVATION_INFO).toBe("crossengin.list-cursor.v1");
    expect(CURSOR_KEY_DERIVATION_INFO).not.toBe(COLUMN_KEY_DERIVATION_INFO);
  });

  it("pins the key-encryption info string, and that all three are distinct", () => {
    expect(KEK_KEY_DERIVATION_INFO).toBe("crossengin.key-encryption.v1");
    expect(
      new Set([COLUMN_KEY_DERIVATION_INFO, CURSOR_KEY_DERIVATION_INFO, KEK_KEY_DERIVATION_INFO])
        .size,
    ).toBe(3);
  });

  it("pins the secret floors and the derived key size", () => {
    expect(MIN_COLUMN_SECRET_BYTES).toBe(32);
    expect(MIN_COLUMN_SECRET_DISTINCT_BYTES).toBe(16);
    expect(COLUMN_KEY_BYTES).toBe(32);
  });

  it("names the default generation and the platform scope rather than leaving callers to invent them", () => {
    expect(DEFAULT_KEY_GENERATION).toBe(1);
    expect(PLATFORM_COLUMN_KEY_SCOPE).toBe("platform");
  });

  it("declares exactly three refusal reasons", () => {
    expect(COLUMN_SECRET_REFUSAL_REASONS).toEqual([
      "too_short",
      "too_uniform",
      "unreplaced_placeholder",
    ]);
  });
});

describe("isColumnSecretRefusalReason", () => {
  it("accepts every declared reason", () => {
    for (const reason of COLUMN_SECRET_REFUSAL_REASONS) {
      expect(isColumnSecretRefusalReason(reason)).toBe(true);
    }
  });

  it("rejects anything else", () => {
    expect(isColumnSecretRefusalReason("too_weak")).toBe(false);
    expect(isColumnSecretRefusalReason(undefined)).toBe(false);
  });
});

describe("ColumnSecretRefused", () => {
  it("is an Error named for itself", () => {
    const err = new ColumnSecretRefused("too_short", "detail text");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ColumnSecretRefused");
  });

  it("carries the machine-readable reason beside the prose", () => {
    const err = new ColumnSecretRefused("too_uniform", "detail text");
    expect(err.reason).toBe("too_uniform");
    expect(err.message).toContain("too_uniform");
    expect(err.message).toContain("detail text");
  });
});

describe("parseColumnEncryptionSecret", () => {
  it("accepts a varied secret and returns its bytes", () => {
    const bytes = parseColumnEncryptionSecret(SECRET_TEXT);
    expect(bytes.length).toBe(SECRET_TEXT.length);
    expect(Buffer.from(bytes).toString("utf8")).toBe(SECRET_TEXT);
  });

  it("accepts the minimum length and refuses one byte below it", () => {
    expect(parseColumnEncryptionSecret("crossengin-column-secret-0123456").length).toBe(32);
    expect(() => parseColumnEncryptionSecret("crossengin-column-secret-012345")).toThrow(
      ColumnSecretRefused,
    );
  });

  it("measures UTF-8 bytes rather than characters", () => {
    // 16 Greek letters are 16 characters and 32 bytes, so a character-counting
    // implementation would refuse what this accepts.
    const greek = "αβγδεζηθικλμνξοπ";
    expect(greek.length).toBe(16);
    expect(parseColumnEncryptionSecret(greek).length).toBe(32);
  });

  it("refuses an empty secret as too_short", () => {
    try {
      parseColumnEncryptionSecret("");
      expect.unreachable("expected a refusal");
    } catch (err) {
      expect((err as ColumnSecretRefused).reason).toBe("too_short");
    }
  });

  it("names the measured byte count on too_short and nothing of the secret", () => {
    try {
      parseColumnEncryptionSecret("tiny!");
      expect.unreachable("expected a refusal");
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain("5 bytes");
      expect(message).toContain("32");
      expect(message).not.toContain("tiny");
    }
  });

  it("refuses a short placeholder padded to length", () => {
    // The shape a deployment produces when it is satisfying a length check rather
    // than supplying entropy.
    try {
      parseColumnEncryptionSecret("changeme" + "!".repeat(40));
      expect.unreachable("expected a refusal");
    } catch (err) {
      expect((err as ColumnSecretRefused).reason).toBe("too_uniform");
    }
  });

  it("names the measured distinct count on too_uniform and nothing of the secret", () => {
    try {
      parseColumnEncryptionSecret("ABCDEFGHIJKLMNO".repeat(3));
      expect.unreachable("expected a refusal");
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain("15 distinct");
      expect(message).toContain("45 bytes");
      expect(message).not.toContain("ABCDE");
    }
  });

  it("accepts exactly the minimum distinct count and refuses one below it", () => {
    expect(parseColumnEncryptionSecret("ABCDEFGHIJKLMNOP".repeat(2)).length).toBe(32);
    expect(() => parseColumnEncryptionSecret("ABCDEFGHIJKLMNO".repeat(3))).toThrow(
      ColumnSecretRefused,
    );
  });

  it("refuses a secret whose bytes repeat, at any length and in any script", () => {
    for (const weak of ["a".repeat(64), "é".repeat(20)]) {
      try {
        parseColumnEncryptionSecret(weak);
        expect.unreachable("expected a refusal");
      } catch (err) {
        expect((err as ColumnSecretRefused).reason).toBe("too_uniform");
      }
    }
  });

  it("refuses rather than padding or stretching a weak secret", () => {
    // The property, stated as a test: there is no outcome in which a refused secret
    // yields a key anyway.
    expect(() => parseColumnEncryptionSecret("tiny")).toThrow(ColumnSecretRefused);
    expect(() => deriveTenantColumnKey(new TextEncoder().encode("tiny"), TENANT)).toThrow(
      ColumnSecretRefused,
    );
  });
});

describe("deriveTenantColumnKey", () => {
  it("matches HKDF-SHA256 computed independently with node:crypto", () => {
    const expected = Buffer.from(
      hkdfSync(
        "sha256",
        new TextEncoder().encode(SECRET_TEXT),
        new TextEncoder().encode(TENANT),
        new TextEncoder().encode(`${COLUMN_KEY_DERIVATION_INFO}:gen1`),
        32,
      ),
    ).toString("base64");
    expect(deriveTenantColumnKey(SECRET, TENANT, 1)).toBe(expected);
  });

  it("matches pinned known-answer vectors", () => {
    // Pinned as literals, not only as a recomputation: changing the derivation makes
    // every existing ciphertext undecryptable, so it must not be possible to change
    // it and still have a green suite. Editing these literals is the deliberate act
    // that says a re-encryption migration was considered.
    expect(deriveTenantColumnKey(SECRET, TENANT)).toBe(
      "BA+HbNNpq/fhAiXghGrB/8Mw73yG7+pED+QAFxIxbXM=",
    );
    expect(deriveTenantColumnKey(SECRET, TENANT, 2)).toBe(
      "/2CXRvyHXDLLuPWIBkAA5SfRATwo8JzK9zfASNMDrl0=",
    );
    expect(deriveTenantColumnKey(SECRET, PLATFORM_COLUMN_KEY_SCOPE)).toBe(
      "3panw/h1q2nTqHlsiWOKaGSgFZpKqNYYT7Q5NbaaNiM=",
    );
  });

  it("returns base64 text of exactly COLUMN_KEY_BYTES bytes", () => {
    const key = deriveTenantColumnKey(SECRET, TENANT);
    expect(key).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(Buffer.from(key, "base64").length).toBe(COLUMN_KEY_BYTES);
  });

  it("is stable across calls", () => {
    expect(deriveTenantColumnKey(SECRET, TENANT)).toBe(deriveTenantColumnKey(SECRET, TENANT));
  });

  it("is distinct per tenant", () => {
    expect(deriveTenantColumnKey(SECRET, TENANT)).not.toBe(
      deriveTenantColumnKey(SECRET, OTHER_TENANT),
    );
  });

  it("is distinct per generation", () => {
    expect(deriveTenantColumnKey(SECRET, TENANT, 1)).not.toBe(
      deriveTenantColumnKey(SECRET, TENANT, 2),
    );
  });

  it("is distinct per secret", () => {
    const other = parseColumnEncryptionSecret("a-different-deployment-secret-0123456789");
    expect(deriveTenantColumnKey(SECRET, TENANT)).not.toBe(deriveTenantColumnKey(other, TENANT));
  });

  it("defaults the generation to DEFAULT_KEY_GENERATION", () => {
    expect(deriveTenantColumnKey(SECRET, TENANT)).toBe(
      deriveTenantColumnKey(SECRET, TENANT, DEFAULT_KEY_GENERATION),
    );
  });

  it("refuses an empty tenantId rather than treating it as platform scope", () => {
    // HKDF substitutes a zero-filled block for an absent salt, so an empty tenant id
    // would silently derive one key shared by every caller that had it.
    expect(() => deriveTenantColumnKey(SECRET, "")).toThrow(/non-empty/);
  });

  it("refuses a non-positive or fractional generation", () => {
    expect(() => deriveTenantColumnKey(SECRET, TENANT, 0)).toThrow(/generation/);
    expect(() => deriveTenantColumnKey(SECRET, TENANT, -1)).toThrow(/generation/);
    expect(() => deriveTenantColumnKey(SECRET, TENANT, 1.5)).toThrow(/generation/);
    expect(() => deriveTenantColumnKey(SECRET, TENANT, Number.NaN)).toThrow(/generation/);
  });

  it("refuses a too-uniform secret handed in directly, bypassing the parser", () => {
    try {
      deriveTenantColumnKey(new TextEncoder().encode("z".repeat(64)), TENANT);
      expect.unreachable("expected a refusal");
    } catch (err) {
      expect((err as ColumnSecretRefused).reason).toBe("too_uniform");
    }
  });
});

describe("parseCredentialPepper", () => {
  it("accepts a varied secret and returns its bytes", () => {
    const bytes = parseCredentialPepper(SECRET_TEXT);
    expect(bytes.length).toBe(SECRET_TEXT.length);
    expect(Buffer.from(bytes).toString("utf8")).toBe(SECRET_TEXT);
  });

  it("applies the same floors through the same validator", () => {
    // Third parser, one floor. `refuseWeakSecret`'s own comment states the intent: a secret good
    // enough for a PHI column is good enough here, so the only thing that differs is the label.
    expect(parseCredentialPepper("crossengin-credential-pepper-012").length).toBe(32);
    expect(() => parseCredentialPepper("crossengin-credential-pepper-01")).toThrow(
      ColumnSecretRefused,
    );
    expect(() => parseCredentialPepper("ABCDEFGHIJKLMNO".repeat(3))).toThrow(ColumnSecretRefused);
  });

  it("names the credential pepper rather than either sibling in both refusals", () => {
    for (const weak of ["tiny!", "ABCDEFGHIJKLMNO".repeat(3)]) {
      try {
        parseCredentialPepper(weak);
        expect.unreachable("expected a refusal");
      } catch (err) {
        const message = (err as Error).message;
        expect(message).toContain("credential pepper refused");
        expect(message).not.toContain("column encryption secret");
        expect(message).not.toContain("list-cursor encryption secret");
      }
    }
  });

  it("refuses without padding, stretching or hashing the pepper up to length", () => {
    // The floor is on the DEPLOYMENT's secret and deliberately not on a user's password, which
    // `password.ts` leaves unconstrained -- 32 bytes with 16 distinct values is a sane rule for a
    // secret an operator generates and a hostile one for a person to type.
    expect(() => parseCredentialPepper("short")).toThrow(/minimum is 32/);
  });
});

describe("parseCursorEncryptionSecret", () => {
  it("accepts a varied secret and returns its bytes", () => {
    const bytes = parseCursorEncryptionSecret(SECRET_TEXT);
    expect(bytes.length).toBe(SECRET_TEXT.length);
    expect(Buffer.from(bytes).toString("utf8")).toBe(SECRET_TEXT);
  });

  it("applies the same floors as the column parser, through the same validator", () => {
    expect(parseCursorEncryptionSecret("crossengin-cursor-secret-0123456").length).toBe(32);
    expect(() => parseCursorEncryptionSecret("crossengin-cursor-secret-012345")).toThrow(
      ColumnSecretRefused,
    );
    expect(() => parseCursorEncryptionSecret("ABCDEFGHIJKLMNO".repeat(3))).toThrow(
      ColumnSecretRefused,
    );
  });

  it("names the list-cursor secret rather than the column one in both refusals", () => {
    // The whole reason the label is a parameter: an operator told "column encryption
    // secret refused" while configuring the cursor secret is sent to the wrong variable.
    for (const weak of ["tiny!", "ABCDEFGHIJKLMNO".repeat(3)]) {
      try {
        parseCursorEncryptionSecret(weak);
        expect.unreachable("expected a refusal");
      } catch (err) {
        const message = (err as Error).message;
        expect(message).toContain("list-cursor encryption secret refused");
        expect(message).not.toContain("column encryption secret");
      }
    }
  });

  it("keeps the column parser naming the column secret", () => {
    try {
      parseColumnEncryptionSecret("tiny!");
      expect.unreachable("expected a refusal");
    } catch (err) {
      expect((err as Error).message).toContain("column encryption secret refused");
    }
  });

  it("reports the same machine-readable reasons as the column parser", () => {
    for (const [weak, reason] of [
      ["tiny!", "too_short"],
      ["ABCDEFGHIJKLMNO".repeat(3), "too_uniform"],
    ] as const) {
      try {
        parseCursorEncryptionSecret(weak);
        expect.unreachable("expected a refusal");
      } catch (err) {
        expect((err as ColumnSecretRefused).reason).toBe(reason);
      }
    }
  });
});

describe("deriveTenantCursorKey", () => {
  const CURSOR_SECRET = parseCursorEncryptionSecret(SECRET_TEXT);

  it("returns raw bytes of exactly the length the AEAD takes", () => {
    const key = deriveTenantCursorKey(CURSOR_SECRET, TENANT);
    expect(key).toBeInstanceOf(Uint8Array);
    expect(key.length).toBe(AEAD_KEY_BYTES);
    expect(AEAD_KEY_BYTES).toBe(32);
  });

  it("matches HKDF-SHA256 computed independently with node:crypto", () => {
    const expected = new Uint8Array(
      hkdfSync(
        "sha256",
        new TextEncoder().encode(SECRET_TEXT),
        new TextEncoder().encode(TENANT),
        new TextEncoder().encode(`${CURSOR_KEY_DERIVATION_INFO}:gen1`),
        32,
      ),
    );
    expect(Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, TENANT, 1))).toEqual(
      Buffer.from(expected),
    );
  });

  it("matches pinned known-answer vectors", () => {
    // Pinned as literals as well as recomputed above, so changing the derivation
    // cannot leave a green suite: every cursor already issued would stop opening, and
    // a client holding one would get a refusal it cannot act on. Editing these
    // literals is the deliberate act that says that was considered.
    const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
    expect(hex(deriveTenantCursorKey(CURSOR_SECRET, TENANT))).toBe(
      "680bcfa97151a09d13f7f6afa4f5c8ae573d491252a8eeaf2cfaa346e80f60cb",
    );
    expect(hex(deriveTenantCursorKey(CURSOR_SECRET, TENANT, 2))).toBe(
      "38ba7f45bed8532f90f4ece9c15bb1bb4a2f6898f882c34586ce0830eebe0d85",
    );
    expect(hex(deriveTenantCursorKey(CURSOR_SECRET, PLATFORM_COLUMN_KEY_SCOPE))).toBe(
      "c64f7513dc15cb9d5576ed10332032d44e977c7f96e247a970bca275d8234f30",
    );
  });

  it("is not the column key for the same secret and tenant", () => {
    // The info strings are the only separation there is, so it is asserted rather than
    // assumed: without it a leaked cursor key would decrypt a PHI column.
    const cursor = deriveTenantCursorKey(CURSOR_SECRET, TENANT);
    const column = Buffer.from(deriveTenantColumnKey(SECRET, TENANT), "base64");
    expect(Buffer.from(cursor)).not.toEqual(column);
    expect(column.length).toBe(cursor.length);
  });

  it("is stable across calls", () => {
    expect(Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, TENANT))).toEqual(
      Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, TENANT)),
    );
  });

  it("is distinct per tenant", () => {
    expect(Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, TENANT))).not.toEqual(
      Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, OTHER_TENANT)),
    );
  });

  it("is distinct per generation", () => {
    expect(Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, TENANT, 1))).not.toEqual(
      Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, TENANT, 2)),
    );
  });

  it("is distinct per secret", () => {
    const other = parseCursorEncryptionSecret("a-different-deployment-secret-0123456789");
    expect(Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, TENANT))).not.toEqual(
      Buffer.from(deriveTenantCursorKey(other, TENANT)),
    );
  });

  it("defaults the generation to DEFAULT_KEY_GENERATION", () => {
    expect(Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, TENANT))).toEqual(
      Buffer.from(deriveTenantCursorKey(CURSOR_SECRET, TENANT, DEFAULT_KEY_GENERATION)),
    );
  });

  it("refuses an empty tenantId rather than treating it as platform scope", () => {
    expect(() => deriveTenantCursorKey(CURSOR_SECRET, "")).toThrow(/non-empty/);
  });

  it("refuses a non-positive or fractional generation", () => {
    expect(() => deriveTenantCursorKey(CURSOR_SECRET, TENANT, 0)).toThrow(/generation/);
    expect(() => deriveTenantCursorKey(CURSOR_SECRET, TENANT, -1)).toThrow(/generation/);
    expect(() => deriveTenantCursorKey(CURSOR_SECRET, TENANT, 1.5)).toThrow(/generation/);
    expect(() => deriveTenantCursorKey(CURSOR_SECRET, TENANT, Number.NaN)).toThrow(/generation/);
  });

  it("refuses a weak secret handed in directly, bypassing the parser", () => {
    // The same single validator, so there is no outcome in which a refused secret
    // yields a cursor key anyway.
    for (const [weak, reason] of [
      ["tiny", "too_short"],
      ["z".repeat(64), "too_uniform"],
    ] as const) {
      try {
        deriveTenantCursorKey(new TextEncoder().encode(weak), TENANT);
        expect.unreachable("expected a refusal");
      } catch (err) {
        expect((err as ColumnSecretRefused).reason).toBe(reason);
        expect((err as Error).message).toContain("list-cursor encryption secret");
      }
    }
  });
});

describe("deriveTenantKek", () => {
  it("returns raw bytes of exactly the length the AEAD takes", () => {
    const kek = deriveTenantKek(SECRET, TENANT);
    expect(kek).toBeInstanceOf(Uint8Array);
    expect(kek.length).toBe(AEAD_KEY_BYTES);
  });

  it("matches HKDF-SHA256 computed independently with node:crypto", () => {
    const expected = new Uint8Array(
      hkdfSync(
        "sha256",
        new TextEncoder().encode(SECRET_TEXT),
        new TextEncoder().encode(TENANT),
        new TextEncoder().encode(`${KEK_KEY_DERIVATION_INFO}:gen1`),
        32,
      ),
    );
    expect(Buffer.from(deriveTenantKek(SECRET, TENANT, 1))).toEqual(Buffer.from(expected));
  });

  it("matches pinned known-answer vectors", () => {
    // Pinned as literals as well as recomputed above, and the stakes here are higher
    // than for either sibling: a cursor key that changes refuses a cursor a client can
    // re-request, and a column key that changes is a re-encryption migration, but a
    // key-encryption key that changes makes every stored wrapped data key unopenable —
    // and a data key is not regenerable, so the data under it is gone. Editing these
    // literals is the deliberate act that says that was considered.
    const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
    expect(hex(deriveTenantKek(SECRET, TENANT))).toBe(
      "d1fa82e9585863483a6361d00d3314999a8d1ef4d633e0106fd5d7f854e8fc0f",
    );
    expect(hex(deriveTenantKek(SECRET, TENANT, 2))).toBe(
      "107b0ada927d63ad3648f7a59f86dce1db19940a2c73fb716ded5c89d93e89e9",
    );
    expect(hex(deriveTenantKek(SECRET, PLATFORM_COLUMN_KEY_SCOPE))).toBe(
      "8cf0bcff6a9743d1a87c04b2cba52494243004cd9fc6052cf9087b98a4abe829",
    );
  });

  it("is none of the other two keys for the same secret and tenant", () => {
    // All three come from one deployment secret and one tenant id, so the info string
    // is the entire separation between them — asserted rather than assumed, because
    // without it a leaked key-encryption key would be a column key.
    const column = Buffer.from(deriveTenantColumnKey(SECRET, TENANT), "base64");
    const cursor = Buffer.from(deriveTenantCursorKey(SECRET, TENANT));
    const kek = Buffer.from(deriveTenantKek(SECRET, TENANT));
    expect(kek).not.toEqual(column);
    expect(kek).not.toEqual(cursor);
    expect(column).not.toEqual(cursor);
    expect(new Set([column, cursor, kek].map((b) => b.toString("hex"))).size).toBe(3);
  });

  it("is stable across calls", () => {
    expect(Buffer.from(deriveTenantKek(SECRET, TENANT))).toEqual(
      Buffer.from(deriveTenantKek(SECRET, TENANT)),
    );
  });

  it("is distinct per tenant", () => {
    expect(Buffer.from(deriveTenantKek(SECRET, TENANT))).not.toEqual(
      Buffer.from(deriveTenantKek(SECRET, OTHER_TENANT)),
    );
  });

  it("is distinct per generation", () => {
    expect(Buffer.from(deriveTenantKek(SECRET, TENANT, 1))).not.toEqual(
      Buffer.from(deriveTenantKek(SECRET, TENANT, 2)),
    );
  });

  it("is distinct per secret", () => {
    const other = parseColumnEncryptionSecret("a-different-deployment-secret-0123456789");
    expect(Buffer.from(deriveTenantKek(SECRET, TENANT))).not.toEqual(
      Buffer.from(deriveTenantKek(other, TENANT)),
    );
  });

  it("defaults the generation to DEFAULT_KEY_GENERATION", () => {
    expect(Buffer.from(deriveTenantKek(SECRET, TENANT))).toEqual(
      Buffer.from(deriveTenantKek(SECRET, TENANT, DEFAULT_KEY_GENERATION)),
    );
  });

  it("refuses an empty tenantId rather than treating it as platform scope", () => {
    expect(() => deriveTenantKek(SECRET, "")).toThrow(/non-empty/);
  });

  it("refuses a non-positive or fractional generation", () => {
    expect(() => deriveTenantKek(SECRET, TENANT, 0)).toThrow(/generation/);
    expect(() => deriveTenantKek(SECRET, TENANT, -1)).toThrow(/generation/);
    expect(() => deriveTenantKek(SECRET, TENANT, 1.5)).toThrow(/generation/);
    expect(() => deriveTenantKek(SECRET, TENANT, Number.NaN)).toThrow(/generation/);
  });

  it("refuses a weak secret handed in directly, naming the key-encryption derivation", () => {
    // The same single validator, so there is no outcome in which a refused secret
    // yields a key-encryption key anyway — and the label says which derivation refused,
    // since all three read one variable and a refusal naming the wrong one sends an
    // operator looking for a second secret that does not exist.
    for (const [weak, reason] of [
      ["tiny", "too_short"],
      ["z".repeat(64), "too_uniform"],
    ] as const) {
      try {
        deriveTenantKek(new TextEncoder().encode(weak), TENANT);
        expect.unreachable("expected a refusal");
      } catch (err) {
        expect((err as ColumnSecretRefused).reason).toBe(reason);
        const message = (err as Error).message;
        expect(message).toContain("key-encryption secret");
        // It names the variable too, which its two siblings do not need to: they each have one of
        // their own, while the KEK reads COLUMN_ENCRYPTION_SECRET. A label naming only the role
        // would send an operator looking for a KEK variable that does not exist.
        expect(message).toContain("COLUMN_ENCRYPTION_SECRET");
        // Still not the *column* derivation's label — the operator must be able to tell which of
        // the three refused, even though the secret to fix is the same one.
        expect(message).not.toContain("column encryption secret refused");
        expect(message).not.toContain("list-cursor encryption secret");
      }
    }
  });
});

describe("columnKeyFingerprint", () => {
  it("returns 16 lowercase hex characters", () => {
    expect(columnKeyFingerprint(deriveTenantColumnKey(SECRET, TENANT))).toMatch(/^[0-9a-f]{16}$/);
  });

  it("is the sha256 prefix of the key", () => {
    const key = deriveTenantColumnKey(SECRET, TENANT);
    expect(columnKeyFingerprint(key)).toBe(sha256(key).slice(0, 16));
  });

  it("is stable and distinct per key", () => {
    const a = deriveTenantColumnKey(SECRET, TENANT);
    const b = deriveTenantColumnKey(SECRET, OTHER_TENANT);
    expect(columnKeyFingerprint(a)).toBe(columnKeyFingerprint(a));
    expect(columnKeyFingerprint(a)).not.toBe(columnKeyFingerprint(b));
  });

  it("refuses an empty key", () => {
    expect(() => columnKeyFingerprint("")).toThrow(/non-empty/);
  });
});

describe("no module error leaks secret or key material", () => {
  it("keeps a marker out of every reachable Error.message", () => {
    const marker = "MARKERDONOTLOG";
    const validMarkerSecretText = `${marker}-0123456789-xyzwq!`;
    const validSecret = parseColumnEncryptionSecret(validMarkerSecretText);
    const derivedKey = deriveTenantColumnKey(validSecret, TENANT);
    const derivedCursorKeyHex = Buffer.from(deriveTenantCursorKey(validSecret, TENANT)).toString(
      "hex",
    );
    const derivedKekHex = Buffer.from(deriveTenantKek(validSecret, TENANT)).toString("hex");

    const attempts: readonly (() => unknown)[] = [
      // too_short, with the marker inside the refused secret
      () => parseColumnEncryptionSecret(marker),
      // too_uniform, with the marker inside a padded refused secret
      () => parseColumnEncryptionSecret(`${marker}${"A".repeat(30)}`),
      // the same two reached through the derivation, bypassing the parser
      () => deriveTenantColumnKey(new TextEncoder().encode(marker), TENANT),
      () => deriveTenantColumnKey(new TextEncoder().encode(`${marker}${"A".repeat(30)}`), TENANT),
      // argument refusals, taken with a valid marker-bearing secret in hand
      () => deriveTenantColumnKey(validSecret, ""),
      () => deriveTenantColumnKey(validSecret, TENANT, 0),
      () => deriveTenantColumnKey(validSecret, TENANT, 1.5),
      () => columnKeyFingerprint(""),
      // the cursor parser and derivation, by the same four routes
      () => parseCursorEncryptionSecret(marker),
      () => parseCursorEncryptionSecret(`${marker}${"A".repeat(30)}`),
      () => deriveTenantCursorKey(new TextEncoder().encode(marker), TENANT),
      () => deriveTenantCursorKey(validSecret, ""),
      () => deriveTenantCursorKey(validSecret, TENANT, 0),
      // and the key-encryption derivation, by the same routes
      () => deriveTenantKek(new TextEncoder().encode(marker), TENANT),
      () => deriveTenantKek(new TextEncoder().encode(`${marker}${"A".repeat(30)}`), TENANT),
      () => deriveTenantKek(validSecret, ""),
      () => deriveTenantKek(validSecret, TENANT, 0),
    ];

    const messages: string[] = [];
    for (const attempt of attempts) {
      try {
        attempt();
        expect.unreachable("every attempt must throw");
      } catch (err) {
        messages.push((err as Error).message);
      }
    }

    expect(messages).toHaveLength(attempts.length);
    for (const message of messages) {
      expect(message).not.toContain(marker);
      expect(message).not.toContain(validMarkerSecretText);
      expect(message).not.toContain(derivedKey);
      expect(message).not.toContain(derivedCursorKeyHex);
      expect(message).not.toContain(derivedKekHex);
    }
  });
});

describe("the unreplaced-placeholder refusal", () => {
  // The refusal exists because the placeholder is STRONG by both floors and WEAK in the one way
  // that matters: it is public. These two assertions are the measurement, so the refusal cannot be
  // deleted on the grounds that the floors already cover it.
  it("is needed because the shipped placeholder passes both floors", () => {
    const bytes = new TextEncoder().encode("REPLACE_WITH_32_PLUS_RANDOM_CHARS");
    expect(bytes.length).toBeGreaterThanOrEqual(MIN_COLUMN_SECRET_BYTES);
    expect(new Set(bytes).size).toBeGreaterThanOrEqual(MIN_COLUMN_SECRET_DISTINCT_BYTES);
  });

  it("refuses each secret that reads this placeholder, and names the same reason", () => {
    // All three parsers go through one `refuseWeakSecret`, which is what makes this one change
    // close the cursor secret, the column secret and the pepper at once.
    for (const parse of [
      parseColumnEncryptionSecret,
      parseCursorEncryptionSecret,
      parseCredentialPepper,
    ]) {
      try {
        parse("REPLACE_WITH_32_PLUS_RANDOM_CHARS");
        throw new Error(`${parse.name} accepted the placeholder`);
      } catch (e) {
        expect(e).toBeInstanceOf(ColumnSecretRefused);
        expect((e as ColumnSecretRefused).reason).toBe("unreplaced_placeholder");
      }
    }
  });

  it("is checked BEFORE the floors, so a short placeholder still names the placeholder", () => {
    // Order matters for the message and not for the outcome: `REPLACE_WITH_X` is 14 bytes, so a
    // floors-first check would answer `too_short` and send an operator to lengthen a string they
    // should be deleting.
    try {
      parseColumnEncryptionSecret("REPLACE_WITH_X");
      throw new Error("accepted");
    } catch (e) {
      expect((e as ColumnSecretRefused).reason).toBe("unreplaced_placeholder");
    }
  });

  it("names the generator rather than only the fault, and discloses no part of the secret", () => {
    try {
      parseCursorEncryptionSecret("REPLACE_WITH_32_PLUS_RANDOM_CHARS");
      throw new Error("accepted");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain("randomBytes(32)");
      expect(msg).toContain(".env.example");
      // The same rule the two floors follow: a refusal carries figures and remedies, never bytes.
      expect(msg).not.toContain("RANDOM_CHARS");
    }
  });

  it("accepts a real secret that merely contains the marker away from the start", () => {
    // Anchored at the start, so a generated secret is not refused for a coincidence. A secret that
    // *begins* with it is refused, deliberately: the remedy is to generate one.
    expect(() =>
      parseColumnEncryptionSecret(`x-REPLACE_WITH_but-not-a-placeholder-at-all`),
    ).not.toThrow();
  });
});

describe("deriveAccessRequestContactKey", () => {
  const PEPPER = parseCredentialPepper("pepper-for-contact-digest-0123456789abcdef");

  it("pins the info string, distinct from every other derivation label", () => {
    expect(ACCESS_REQUEST_CONTACT_EMAIL_DERIVATION_INFO).toBe(
      "crossengin.access-request.contact-email.v1",
    );
    expect(
      new Set([
        ACCESS_REQUEST_CONTACT_EMAIL_DERIVATION_INFO,
        COLUMN_KEY_DERIVATION_INFO,
        CURSOR_KEY_DERIVATION_INFO,
        KEK_KEY_DERIVATION_INFO,
      ]).size,
    ).toBe(4);
  });

  it("is HKDF-SHA256 over the pepper with an empty salt, computed independently", () => {
    const expected = new Uint8Array(
      hkdfSync(
        "sha256",
        PEPPER,
        new Uint8Array(0),
        new TextEncoder().encode(ACCESS_REQUEST_CONTACT_EMAIL_DERIVATION_INFO),
        AEAD_KEY_BYTES,
      ),
    );
    const key = deriveAccessRequestContactKey(PEPPER);
    expect(key).toEqual(expected);
    expect(key.length).toBe(AEAD_KEY_BYTES);
  });

  it("is not the pepper itself, so it is unrelated to the password HMAC's key", () => {
    expect(Buffer.from(deriveAccessRequestContactKey(PEPPER)).equals(Buffer.from(PEPPER))).toBe(
      false,
    );
  });

  it("changes with the pepper", () => {
    const other = parseCredentialPepper("another-pepper-for-the-digest-fedcba9876543210");
    expect(deriveAccessRequestContactKey(other)).not.toEqual(deriveAccessRequestContactKey(PEPPER));
  });

  it("refuses a weak pepper", () => {
    expect(() => deriveAccessRequestContactKey(new TextEncoder().encode("short"))).toThrow(
      ColumnSecretRefused,
    );
  });
});

describe("deriveSubjectAccessIdentifierKey", () => {
  const PEPPER = parseCredentialPepper("pepper-for-subject-digest-0123456789abcdef");
  const TENANT_A = "01890a5d-ac96-774b-bcce-b302099a8057";
  const TENANT_B = "01890a5d-ac96-774b-bcce-b302099a8058";

  it("pins the info string, distinct from every other derivation label", () => {
    expect(SUBJECT_ACCESS_IDENTIFIER_DERIVATION_INFO).toBe(
      "crossengin.subject-access.identifier.v1",
    );
    expect(
      new Set([
        SUBJECT_ACCESS_IDENTIFIER_DERIVATION_INFO,
        ACCESS_REQUEST_CONTACT_EMAIL_DERIVATION_INFO,
        COLUMN_KEY_DERIVATION_INFO,
        CURSOR_KEY_DERIVATION_INFO,
        KEK_KEY_DERIVATION_INFO,
      ]).size,
    ).toBe(5);
  });

  it("is HKDF-SHA256 over the pepper salted by the tenant, computed independently", () => {
    const expected = new Uint8Array(
      hkdfSync(
        "sha256",
        PEPPER,
        new TextEncoder().encode(TENANT_A),
        new TextEncoder().encode(SUBJECT_ACCESS_IDENTIFIER_DERIVATION_INFO),
        AEAD_KEY_BYTES,
      ),
    );
    expect(deriveSubjectAccessIdentifierKey(PEPPER, TENANT_A)).toEqual(expected);
  });

  it("differs per tenant, so one address exported by two controllers leaves unlinkable digests", () => {
    expect(deriveSubjectAccessIdentifierKey(PEPPER, TENANT_A)).not.toEqual(
      deriveSubjectAccessIdentifierKey(PEPPER, TENANT_B),
    );
  });

  it("is not the access-request contact key derived from the same pepper", () => {
    expect(deriveSubjectAccessIdentifierKey(PEPPER, TENANT_A)).not.toEqual(
      deriveAccessRequestContactKey(PEPPER),
    );
  });

  it("refuses a weak pepper and an empty tenant", () => {
    expect(() =>
      deriveSubjectAccessIdentifierKey(new TextEncoder().encode("short"), TENANT_A),
    ).toThrow(ColumnSecretRefused);
    expect(() => deriveSubjectAccessIdentifierKey(PEPPER, "")).toThrow();
  });
});

describe("OIDC single sign-on derivations (ADR-0490)", () => {
  const SSO = new TextEncoder().encode("crossengin-oidc-sso-secret-0123456789abcdefXYZ");
  const T1 = "00000000-0000-4000-8000-000000000001";
  const T2 = "00000000-0000-4000-8000-000000000002";

  it("derives HKDF-SHA256 with the tenant as salt and each label as info", () => {
    // Known-answer computed independently with node's hkdfSync, so a silent change to either
    // derivation (which would orphan every sealed client secret) fails here.
    const expected = (info: string): Buffer =>
      Buffer.from(
        hkdfSync("sha256", SSO, new TextEncoder().encode(T1), new TextEncoder().encode(info), 32),
      );
    expect(
      Buffer.from(deriveOidcClientSecretKey(SSO, T1)).equals(
        expected(OIDC_CLIENT_SECRET_KEY_DERIVATION_INFO),
      ),
    ).toBe(true);
    expect(
      Buffer.from(deriveOidcStateKey(SSO, T1)).equals(expected(OIDC_STATE_KEY_DERIVATION_INFO)),
    ).toBe(true);
    expect(deriveOidcStateKey(SSO, T1)).toHaveLength(AEAD_KEY_BYTES);
  });

  it("separates the two uses, the tenants, and every other label", () => {
    const secretKey = Buffer.from(deriveOidcClientSecretKey(SSO, T1));
    const stateKey = Buffer.from(deriveOidcStateKey(SSO, T1));
    expect(secretKey.equals(stateKey)).toBe(false);
    expect(Buffer.from(deriveOidcStateKey(SSO, T2)).equals(stateKey)).toBe(false);
    expect(Buffer.from(deriveOidcClientSecretKey(SSO, T2)).equals(secretKey)).toBe(false);
    // Same secret bytes under the cursor label must not collide with either.
    expect(Buffer.from(deriveTenantCursorKey(SSO, T1)).equals(stateKey)).toBe(false);
    expect(
      new Set([
        OIDC_CLIENT_SECRET_KEY_DERIVATION_INFO,
        OIDC_STATE_KEY_DERIVATION_INFO,
        COLUMN_KEY_DERIVATION_INFO,
        CURSOR_KEY_DERIVATION_INFO,
        KEK_KEY_DERIVATION_INFO,
        ACCESS_REQUEST_CONTACT_EMAIL_DERIVATION_INFO,
      ]).size,
    ).toBe(6);
  });

  it("refuses a weak or placeholder secret by the variable's name, and an empty tenant", () => {
    expect(() => parseOidcSsoSecret("short")).toThrow(/OIDC_SSO_SECRET.*too_short/);
    expect(() => parseOidcSsoSecret("REPLACE_WITH_32_PLUS_RANDOM_CHARS_xxxxx")).toThrow(
      /unreplaced_placeholder/,
    );
    expect(() => deriveOidcStateKey(new TextEncoder().encode("a".repeat(40)), T1)).toThrow(
      /too_uniform/,
    );
    expect(() => deriveOidcStateKey(SSO, "")).toThrow(/non-empty/);
    expect(parseOidcSsoSecret(new TextDecoder().decode(SSO))).toEqual(SSO);
  });
});

describe("e-invoicing sealing derivation (ADR-0530)", () => {
  const SECRET_E = new TextEncoder().encode("crossengin-einvoice-secret-0123456789abcdefXYZ");
  const T1 = "00000000-0000-4000-8000-000000000001";
  const T2 = "00000000-0000-4000-8000-000000000002";

  it("is HKDF-SHA256 with the tenant as salt and its own label as info", () => {
    const expected = Buffer.from(
      hkdfSync(
        "sha256",
        SECRET_E,
        new TextEncoder().encode(T1),
        new TextEncoder().encode("crossengin.einvoice-sealing.v1"),
        32,
      ),
    );
    expect(EINVOICE_SEALING_KEY_DERIVATION_INFO).toBe("crossengin.einvoice-sealing.v1");
    expect(Buffer.from(deriveEinvoiceSealingKey(SECRET_E, T1)).equals(expected)).toBe(true);
    expect(deriveEinvoiceSealingKey(SECRET_E, T1)).toHaveLength(AEAD_KEY_BYTES);
  });

  it("separates tenants and every other label", () => {
    const k = Buffer.from(deriveEinvoiceSealingKey(SECRET_E, T1));
    expect(Buffer.from(deriveEinvoiceSealingKey(SECRET_E, T2)).equals(k)).toBe(false);
    expect(Buffer.from(deriveOidcClientSecretKey(SECRET_E, T1)).equals(k)).toBe(false);
    expect(
      new Set([
        EINVOICE_SEALING_KEY_DERIVATION_INFO,
        OIDC_CLIENT_SECRET_KEY_DERIVATION_INFO,
        OIDC_STATE_KEY_DERIVATION_INFO,
        COLUMN_KEY_DERIVATION_INFO,
        CURSOR_KEY_DERIVATION_INFO,
        KEK_KEY_DERIVATION_INFO,
        ACCESS_REQUEST_CONTACT_EMAIL_DERIVATION_INFO,
        SUBJECT_ACCESS_IDENTIFIER_DERIVATION_INFO,
      ]).size,
    ).toBe(8);
  });

  it("refuses a weak or placeholder secret by the variable's name, and an empty tenant", () => {
    expect(() => parseEinvoiceSecret("short")).toThrow(/EINVOICE_SECRET.*too_short/);
    expect(() => parseEinvoiceSecret("REPLACE_WITH_32_PLUS_RANDOM_CHARS_xxxxx")).toThrow(
      /unreplaced_placeholder/,
    );
    expect(() => deriveEinvoiceSealingKey(SECRET_E, "")).toThrow(/non-empty/);
  });
});

describe("track-and-trace sealing derivation (ADR-0543)", () => {
  const SECRET_T = new TextEncoder().encode("crossengin-track-trace-secret-0123456789abcdefXYZ");
  const T1 = "00000000-0000-4000-8000-000000000001";

  it("is HKDF-SHA256 with the tenant as salt and its own label as info, apart from e-invoicing's", () => {
    const expected = Buffer.from(
      hkdfSync(
        "sha256",
        SECRET_T,
        new TextEncoder().encode(T1),
        new TextEncoder().encode("crossengin.track-trace-sealing.v1"),
        32,
      ),
    );
    expect(TRACK_TRACE_SEALING_KEY_DERIVATION_INFO).toBe("crossengin.track-trace-sealing.v1");
    expect(Buffer.from(deriveTrackTraceSealingKey(SECRET_T, T1)).equals(expected)).toBe(true);
    expect(Buffer.from(deriveEinvoiceSealingKey(SECRET_T, T1)).equals(expected)).toBe(false);
  });

  it("refuses a weak secret by its own variable's name", () => {
    expect(() => parseTrackTraceSecret("short")).toThrow(/TRACK_TRACE_SECRET.*too_short/);
  });
});

describe("outbound integration sealing derivation (ADR-0567)", () => {
  const SECRET_W = new TextEncoder().encode("crossengin-webhook-secret-0123456789abcdefXYZ!");
  const T1 = "00000000-0000-4000-8000-000000000001";

  it("is HKDF-SHA256 with the tenant as salt and its own label, apart from track-and-trace's", () => {
    const expected = Buffer.from(
      hkdfSync(
        "sha256",
        SECRET_W,
        new TextEncoder().encode(T1),
        new TextEncoder().encode("crossengin.webhook-sealing.v1"),
        32,
      ),
    );
    expect(WEBHOOK_SEALING_KEY_DERIVATION_INFO).toBe("crossengin.webhook-sealing.v1");
    expect(Buffer.from(deriveWebhookSealingKey(SECRET_W, T1)).equals(expected)).toBe(true);
    expect(Buffer.from(deriveTrackTraceSealingKey(SECRET_W, T1)).equals(expected)).toBe(false);
  });

  it("refuses a weak secret by its own variable's name", () => {
    expect(() => parseWebhookSecret("short")).toThrow(/WEBHOOK_SECRET.*too_short/);
  });
});

describe("message sender sealing derivation (ADR-0587)", () => {
  const SECRET_M = new TextEncoder().encode("crossengin-message-sender-secret-0123456789abcdef!");
  const T1 = "00000000-0000-4000-8000-000000000001";

  it("is HKDF-SHA256 with the tenant as salt and its own label, apart from the webhook key's", () => {
    const expected = Buffer.from(
      hkdfSync(
        "sha256",
        SECRET_M,
        new TextEncoder().encode(T1),
        new TextEncoder().encode("crossengin.message-sender-sealing.v1"),
        32,
      ),
    );
    expect(MESSAGE_SENDER_SEALING_KEY_DERIVATION_INFO).toBe("crossengin.message-sender-sealing.v1");
    expect(Buffer.from(deriveMessageSenderSealingKey(SECRET_M, T1)).equals(expected)).toBe(true);
    expect(Buffer.from(deriveWebhookSealingKey(SECRET_M, T1)).equals(expected)).toBe(false);
  });

  it("refuses a weak secret by its own variable's name, and an empty tenant", () => {
    expect(() => parseMessageSenderSecret("short")).toThrow(/MESSAGE_SENDER_SECRET.*too_short/);
    expect(() => deriveMessageSenderSealingKey(SECRET_M, "")).toThrow(/non-empty/);
  });
});

describe("deriveCareersConsentWithdrawalKey (ADR-0570)", () => {
  const PEPPER = parseCredentialPepper("pepper-for-withdrawal-links-0123456789abcdef");
  const TENANT_A = "01890a5d-ac96-774b-bcce-b302099a8057";
  const TENANT_B = "01890a5d-ac96-774b-bcce-b302099a8058";

  it("pins the info string, distinct from the pepper's other labels", () => {
    expect(CAREERS_CONSENT_WITHDRAWAL_DERIVATION_INFO).toBe(
      "crossengin.careers.consent-withdrawal.v1",
    );
    expect(
      new Set([
        CAREERS_CONSENT_WITHDRAWAL_DERIVATION_INFO,
        SUBJECT_ACCESS_IDENTIFIER_DERIVATION_INFO,
        ACCESS_REQUEST_CONTACT_EMAIL_DERIVATION_INFO,
      ]).size,
    ).toBe(3);
  });

  it("is HKDF-SHA256 over the pepper salted by the tenant, computed independently", () => {
    const expected = new Uint8Array(
      hkdfSync(
        "sha256",
        PEPPER,
        new TextEncoder().encode(TENANT_A),
        new TextEncoder().encode(CAREERS_CONSENT_WITHDRAWAL_DERIVATION_INFO),
        AEAD_KEY_BYTES,
      ),
    );
    expect(deriveCareersConsentWithdrawalKey(PEPPER, TENANT_A)).toEqual(expected);
  });

  it("differs per tenant and from the subject-access key over the same pepper and tenant", () => {
    expect(deriveCareersConsentWithdrawalKey(PEPPER, TENANT_A)).not.toEqual(
      deriveCareersConsentWithdrawalKey(PEPPER, TENANT_B),
    );
    expect(deriveCareersConsentWithdrawalKey(PEPPER, TENANT_A)).not.toEqual(
      deriveSubjectAccessIdentifierKey(PEPPER, TENANT_A),
    );
  });

  it("refuses a weak pepper and an empty tenant", () => {
    expect(() =>
      deriveCareersConsentWithdrawalKey(new TextEncoder().encode("short"), TENANT_A),
    ).toThrow(ColumnSecretRefused);
    expect(() => deriveCareersConsentWithdrawalKey(PEPPER, "")).toThrow();
  });
});

describe("notification unsubscribe and phone verification keys (ADR-0572)", () => {
  const PEPPER = parseCredentialPepper("pepper-for-unsubscribe-and-codes-0123456789abcdef");
  const USER_A = "01890a5d-ac96-774b-bcce-b302099a8057";
  const USER_B = "01890a5d-ac96-774b-bcce-b302099a8058";

  it("pins both info strings, distinct from every other label over the pepper", () => {
    expect(NOTIFICATION_UNSUBSCRIBE_DERIVATION_INFO).toBe("crossengin.notification.unsubscribe.v1");
    expect(PHONE_VERIFICATION_DERIVATION_INFO).toBe("crossengin.phone-verification.v1");
    expect(
      new Set([
        NOTIFICATION_UNSUBSCRIBE_DERIVATION_INFO,
        PHONE_VERIFICATION_DERIVATION_INFO,
        CAREERS_CONSENT_WITHDRAWAL_DERIVATION_INFO,
        SUBJECT_ACCESS_IDENTIFIER_DERIVATION_INFO,
        ACCESS_REQUEST_CONTACT_EMAIL_DERIVATION_INFO,
      ]).size,
    ).toBe(5);
  });

  it("derives the unsubscribe key as HKDF-SHA256 over the pepper, platform-salted, computed independently", () => {
    const expected = new Uint8Array(
      hkdfSync(
        "sha256",
        PEPPER,
        new TextEncoder().encode(PLATFORM_COLUMN_KEY_SCOPE),
        new TextEncoder().encode(NOTIFICATION_UNSUBSCRIBE_DERIVATION_INFO),
        AEAD_KEY_BYTES,
      ),
    );
    expect(deriveNotificationUnsubscribeKey(PEPPER)).toEqual(expected);
  });

  it("derives the phone key salted by the person, and apart from the careers key", () => {
    const expected = new Uint8Array(
      hkdfSync(
        "sha256",
        PEPPER,
        new TextEncoder().encode(USER_A),
        new TextEncoder().encode(PHONE_VERIFICATION_DERIVATION_INFO),
        AEAD_KEY_BYTES,
      ),
    );
    expect(derivePhoneVerificationKey(PEPPER, USER_A)).toEqual(expected);
    expect(derivePhoneVerificationKey(PEPPER, USER_A)).not.toEqual(
      derivePhoneVerificationKey(PEPPER, USER_B),
    );
    expect(derivePhoneVerificationKey(PEPPER, USER_A)).not.toEqual(
      deriveCareersConsentWithdrawalKey(PEPPER, USER_A),
    );
  });

  it("refuses a weak pepper and an empty person", () => {
    expect(() => deriveNotificationUnsubscribeKey(new TextEncoder().encode("short"))).toThrow(
      ColumnSecretRefused,
    );
    expect(() => derivePhoneVerificationKey(PEPPER, "")).toThrow();
  });
});

describe("SAML service-provider key sealing derivation (ADR-0581)", () => {
  const SECRET_S = new TextEncoder().encode("crossengin-saml-sso-secret-0123456789abcdefXYZ");
  const T1 = "00000000-0000-4000-8000-000000000001";
  const T2 = "00000000-0000-4000-8000-000000000002";

  it("is HKDF-SHA256 with the tenant as salt and its own label as info", async () => {
    const { hkdfSync: hkdf } = await import("node:crypto");
    const { deriveSamlSpKeySealingKey, SAML_SP_KEY_SEALING_DERIVATION_INFO } =
      await import("./key-derivation.js");
    const expected = Buffer.from(
      hkdf(
        "sha256",
        SECRET_S,
        new TextEncoder().encode(T1),
        new TextEncoder().encode("crossengin.saml-sp-key.v1"),
        32,
      ),
    );
    expect(SAML_SP_KEY_SEALING_DERIVATION_INFO).toBe("crossengin.saml-sp-key.v1");
    expect(Buffer.from(deriveSamlSpKeySealingKey(SECRET_S, T1)).equals(expected)).toBe(true);
    expect(Buffer.from(deriveSamlSpKeySealingKey(SECRET_S, T2)).equals(expected)).toBe(false);
  });

  it("refuses a weak or placeholder secret by the variable's name, and an empty tenant", async () => {
    const { parseSamlSsoSecret, deriveSamlSpKeySealingKey } = await import("./key-derivation.js");
    expect(() => parseSamlSsoSecret("short")).toThrow(/SAML_SSO_SECRET.*too_short/);
    expect(() => parseSamlSsoSecret("REPLACE_WITH_32_PLUS_RANDOM_CHARS_xxxxx")).toThrow(
      /unreplaced_placeholder/,
    );
    expect(() => deriveSamlSpKeySealingKey(SECRET_S, "")).toThrow(/non-empty/);
  });
});

describe("payment gateway sealing derivation (ADR-0604)", () => {
  const SECRET_P = new TextEncoder().encode("crossengin-payment-gateway-secret-0123456789XYZ!");
  const T1 = "00000000-0000-4000-8000-000000000001";

  it("is HKDF-SHA256 with the tenant as salt and its own label, apart from the webhook secret's", () => {
    const expected = Buffer.from(
      hkdfSync(
        "sha256",
        SECRET_P,
        new TextEncoder().encode(T1),
        new TextEncoder().encode("crossengin.payment-gateway-sealing.v1"),
        32,
      ),
    );
    expect(PAYMENT_GATEWAY_SEALING_KEY_DERIVATION_INFO).toBe(
      "crossengin.payment-gateway-sealing.v1",
    );
    expect(Buffer.from(derivePaymentGatewaySealingKey(SECRET_P, T1)).equals(expected)).toBe(true);
    expect(Buffer.from(deriveWebhookSealingKey(SECRET_P, T1)).equals(expected)).toBe(false);
  });

  it("refuses a weak secret by its own variable's name", () => {
    expect(() => parsePaymentGatewaySecret("short")).toThrow(/PAYMENT_GATEWAY_SECRET.*too_short/);
  });
});

describe("bank-feed sealing and routing derivations (ADR-0616)", () => {
  const SECRET_B = new TextEncoder().encode("crossengin-bank-feed-secret-0123456789abcdefXYZ!");
  const T1 = "00000000-0000-4000-8000-000000000001";

  it("seals with the tenant as salt and its own label, apart from track-and-trace's", () => {
    const expected = Buffer.from(
      hkdfSync(
        "sha256",
        SECRET_B,
        new TextEncoder().encode(T1),
        new TextEncoder().encode("crossengin.bank-feed-sealing.v1"),
        32,
      ),
    );
    expect(BANK_FEED_SEALING_KEY_DERIVATION_INFO).toBe("crossengin.bank-feed-sealing.v1");
    expect(Buffer.from(deriveBankFeedSealingKey(SECRET_B, T1)).equals(expected)).toBe(true);
    expect(Buffer.from(deriveTrackTraceSealingKey(SECRET_B, T1)).equals(expected)).toBe(false);
  });

  it("routes under a deployment-wide key that is not any tenant's sealing key", () => {
    const routing = Buffer.from(deriveBankFeedRoutingKey(SECRET_B));
    expect(routing).toHaveLength(32);
    expect(routing.equals(Buffer.from(deriveBankFeedSealingKey(SECRET_B, T1)))).toBe(false);
    expect(
      routing.equals(Buffer.from(deriveBankFeedSealingKey(SECRET_B, "crossengin.bank-feed"))),
    ).toBe(false);
  });

  it("refuses a weak secret by its own variable's name", () => {
    expect(() => parseBankFeedSecret("short")).toThrow(/BANK_FEED_SECRET.*too_short/);
  });
});
