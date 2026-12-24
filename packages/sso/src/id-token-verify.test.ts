import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  ID_TOKEN_ALGORITHM_ACCEPTED,
  ID_TOKEN_REFUSALS,
  atHashOf,
  emailDomainOf,
  selectSigningKey,
  verifiedEmailOf,
  verifyIdToken,
  type Jwk,
  type Jwks,
  type VerifyIdTokenInput,
} from "./id-token-verify.js";
import { ID_TOKEN_SIGN_ALGORITHMS } from "./oidc.js";

const ISSUER = "https://idp.example.test";
const CLIENT = "client-123";
const NONCE = "n-0123456789abcdef";
const NOW = new Date("2026-12-12T12:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);

type Alg = "RS256" | "ES256" | "EdDSA";

interface KeyPair {
  readonly alg: Alg;
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly jwk: Jwk;
}

function keyPair(alg: Alg, kid: string, rsaBits = 2048): KeyPair {
  const pair =
    alg === "RS256"
      ? generateKeyPairSync("rsa", { modulusLength: rsaBits })
      : alg === "ES256"
        ? generateKeyPairSync("ec", { namedCurve: "P-256" })
        : generateKeyPairSync("ed25519");
  const exported = pair.publicKey.export({ format: "jwk" }) as Record<string, string>;
  return { alg, kid, privateKey: pair.privateKey, jwk: { ...exported, kid, use: "sig", alg } };
}

const RSA = keyPair("RS256", "rsa-1");
const EC = keyPair("ES256", "ec-1");
const ED = keyPair("EdDSA", "ed-1");
const JWKS: Jwks = { keys: [RSA.jwk, EC.jwk, ED.jwk] };

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");

function mint(
  kp: KeyPair,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): string {
  const h = b64({ alg: kp.alg, kid: kp.kid, typ: "JWT", ...header });
  const p = b64(claims);
  const input = Buffer.from(`${h}.${p}`);
  const sig =
    kp.alg === "RS256"
      ? sign("sha256", input, kp.privateKey)
      : kp.alg === "ES256"
        ? sign("sha256", input, { key: kp.privateKey, dsaEncoding: "ieee-p1363" })
        : sign(null, input, kp.privateKey);
  return `${h}.${p}.${sig.toString("base64url")}`;
}

const baseClaims = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: ISSUER,
  aud: CLIENT,
  sub: "subject-1",
  exp: NOW_S + 300,
  iat: NOW_S - 5,
  nonce: NONCE,
  email: "ada@example.test",
  email_verified: true,
  ...extra,
});

const input = (token: string, extra: Partial<VerifyIdTokenInput> = {}): VerifyIdTokenInput => ({
  token,
  jwks: JWKS,
  expected: { issuer: ISSUER, clientId: CLIENT, nonce: NONCE },
  now: NOW,
  clockSkewSeconds: 60,
  maxIssuedAgeSeconds: 600,
  accessToken: null,
  ...extra,
});

const refusalOf = (token: string, extra: Partial<VerifyIdTokenInput> = {}): string => {
  const r = verifyIdToken(input(token, extra));
  return r.ok ? "ok" : r.refusal;
};

describe("ID_TOKEN_ALGORITHM_ACCEPTED", () => {
  it("is total over the contract's algorithms and accepts exactly RS256, ES256 and EdDSA", () => {
    expect(Object.keys(ID_TOKEN_ALGORITHM_ACCEPTED).sort()).toEqual(
      [...ID_TOKEN_SIGN_ALGORITHMS].sort(),
    );
    expect(
      Object.entries(ID_TOKEN_ALGORITHM_ACCEPTED)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .sort(),
    ).toEqual(["ES256", "EdDSA", "RS256"]);
  });
});

describe("verifyIdToken — accepted signatures", () => {
  it.each([RSA, EC, ED])("verifies a $alg token and returns its subject", (kp) => {
    const r = verifyIdToken(input(mint(kp, baseClaims())));
    expect(r).toMatchObject({ ok: true, algorithm: kp.alg, subject: "subject-1" });
  });

  it("selects by kid among several keys of one type", () => {
    const second = keyPair("RS256", "rsa-2");
    const jwks = { keys: [RSA.jwk, second.jwk] };
    expect(refusalOf(mint(second, baseClaims()), { jwks })).toBe("ok");
  });

  it("accepts a token naming no kid when exactly one key of its type exists", () => {
    const token = mint(EC, baseClaims(), { kid: undefined });
    expect(refusalOf(token)).toBe("ok");
  });

  it("accepts a multi-audience token whose azp is this client", () => {
    expect(refusalOf(mint(RSA, baseClaims({ aud: [CLIENT, "other"], azp: CLIENT })))).toBe("ok");
  });

  it("checks at_hash with SHA-256 for RS256 and SHA-512 for EdDSA", () => {
    const at = "access-token-abc";
    expect(atHashOf(at, "RS256")).toBe(
      createHash("sha256").update(at).digest().subarray(0, 16).toString("base64url"),
    );
    expect(atHashOf(at, "EdDSA")).toBe(
      createHash("sha512").update(at).digest().subarray(0, 32).toString("base64url"),
    );
    for (const kp of [RSA, ED]) {
      expect(
        refusalOf(mint(kp, baseClaims({ at_hash: atHashOf(at, kp.alg) })), { accessToken: at }),
      ).toBe("ok");
      expect(
        refusalOf(mint(kp, baseClaims({ at_hash: atHashOf("other", kp.alg) })), {
          accessToken: at,
        }),
      ).toBe("at_hash_mismatch");
    }
  });
});

describe("verifyIdToken — refusals", () => {
  it("refuses alg none and HS256 before any key is looked up", () => {
    const none = `${b64({ alg: "none" })}.${b64(baseClaims())}.`;
    expect(refusalOf(none)).toBe("malformed");
    const noneSigned = `${b64({ alg: "none" })}.${b64(baseClaims())}.AA`;
    expect(refusalOf(noneSigned)).toBe("algorithm_not_accepted");
    const hs = `${b64({ alg: "HS256", kid: "rsa-1" })}.${b64(baseClaims())}.AAAA`;
    expect(refusalOf(hs)).toBe("algorithm_not_accepted");
    // RS384 is in the contract and deliberately not accepted.
    const rs384 = `${b64({ alg: "RS384", kid: "rsa-1" })}.${b64(baseClaims())}.AAAA`;
    expect(refusalOf(rs384)).toBe("algorithm_not_accepted");
  });

  it("refuses a token whose claims were edited after signing", () => {
    const token = mint(RSA, baseClaims());
    const [h, , s] = token.split(".");
    expect(refusalOf(`${h}.${b64(baseClaims({ sub: "someone-else" }))}.${s}`)).toBe(
      "signature_invalid",
    );
  });

  it("refuses a token signed by a key the issuer did not publish under that kid", () => {
    const rogue = keyPair("RS256", "rsa-1");
    expect(refusalOf(mint(rogue, baseClaims()))).toBe("signature_invalid");
  });

  it("answers key_not_found for an unknown kid, which is what triggers a JWKS refresh", () => {
    const fresh = keyPair("RS256", "rsa-rotated");
    expect(refusalOf(mint(fresh, baseClaims()))).toBe("key_not_found");
  });

  it("answers key_ambiguous for no kid and two keys of the type", () => {
    const second = keyPair("RS256", "rsa-2");
    const token = mint(RSA, baseClaims(), { kid: undefined });
    expect(refusalOf(token, { jwks: { keys: [RSA.jwk, second.jwk] } })).toBe("key_ambiguous");
  });

  it("refuses an RSA key shorter than 2048 bits", () => {
    const weak = keyPair("RS256", "weak", 1024);
    expect(refusalOf(mint(weak, baseClaims()), { jwks: { keys: [weak.jwk] } })).toBe(
      "key_unusable",
    );
  });

  it("ignores a key published for encryption", () => {
    const enc = { ...RSA.jwk, use: "enc" };
    expect(refusalOf(mint(RSA, baseClaims()), { jwks: { keys: [enc] } })).toBe("key_not_found");
  });

  it("refuses a crit header", () => {
    expect(refusalOf(mint(RSA, baseClaims(), { crit: ["exp"] }))).toBe("critical_header");
  });

  it.each([
    [{ iss: `${ISSUER}/` }, "issuer_mismatch"],
    [{ aud: "another-client" }, "audience_mismatch"],
    [{ aud: [CLIENT, "other"] }, "azp_mismatch"],
    [{ azp: "other" }, "azp_mismatch"],
    [{ exp: NOW_S - 61 }, "expired"],
    [{ iat: NOW_S + 120 }, "issued_in_future"],
    [{ iat: NOW_S - 700 }, "issued_too_long_ago"],
    [{ nbf: NOW_S + 120 }, "not_yet_valid"],
    [{ nonce: "replayed-nonce" }, "nonce_mismatch"],
    [{ nonce: undefined }, "nonce_mismatch"],
    [{ sub: "" }, "subject_invalid"],
    [{ sub: "x".repeat(256) }, "subject_invalid"],
    [{ exp: "tomorrow" }, "malformed"],
  ])("refuses %j as %s", (extra, refusal) => {
    expect(refusalOf(mint(RSA, baseClaims(extra)))).toBe(refusal);
  });

  it("tolerates the configured skew and no more", () => {
    expect(refusalOf(mint(RSA, baseClaims({ exp: NOW_S - 30 })))).toBe("ok");
    expect(refusalOf(mint(RSA, baseClaims({ exp: NOW_S - 30 })), { clockSkewSeconds: 0 })).toBe(
      "expired",
    );
  });

  it("names no claim value, key or token in any refusal detail", () => {
    const token = mint(RSA, baseClaims({ sub: "very-secret-subject", aud: "secret-aud" }));
    const r = verifyIdToken(input(token));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.detail).not.toContain("secret");
      expect(r.detail).not.toContain(token.slice(0, 20));
    }
  });

  it("every declared refusal has a producer", () => {
    // A refusal in the enum nothing can return is a modelled value with no producer, so the set
    // produced here is compared with the enum both ways rather than its length pinned.
    const second = keyPair("RS256", "rsa-2");
    const weak = keyPair("RS256", "weak", 1024);
    const signed = mint(RSA, baseClaims());
    const [h, , s] = signed.split(".");
    const produced = new Set<string>([
      refusalOf("a.b"),
      refusalOf(`${b64({ alg: "HS256" })}.${b64(baseClaims())}.AAAA`),
      refusalOf(mint(RSA, baseClaims(), { crit: ["x"] })),
      refusalOf(mint(keyPair("RS256", "unknown"), baseClaims())),
      refusalOf(mint(RSA, baseClaims(), { kid: undefined }), {
        jwks: { keys: [RSA.jwk, second.jwk] },
      }),
      refusalOf(mint(weak, baseClaims()), { jwks: { keys: [weak.jwk] } }),
      refusalOf(`${h}.${b64(baseClaims({ sub: "x" }))}.${s}`),
      refusalOf(mint(RSA, baseClaims({ iss: "https://other.test" }))),
      refusalOf(mint(RSA, baseClaims({ aud: "x" }))),
      refusalOf(mint(RSA, baseClaims({ azp: "x" }))),
      refusalOf(mint(RSA, baseClaims({ exp: NOW_S - 600 }))),
      refusalOf(mint(RSA, baseClaims({ nbf: NOW_S + 600 }))),
      refusalOf(mint(RSA, baseClaims({ iat: NOW_S + 600 }))),
      refusalOf(mint(RSA, baseClaims({ iat: NOW_S - 6000 }))),
      refusalOf(mint(RSA, baseClaims({ nonce: "x" }))),
      refusalOf(mint(RSA, baseClaims({ at_hash: "x" })), { accessToken: "y" }),
      refusalOf(mint(RSA, baseClaims({ sub: "" }))),
    ]);
    expect([...produced].sort()).toEqual([...ID_TOKEN_REFUSALS].sort());
  });
});

describe("selectSigningKey", () => {
  it("matches the key type to the algorithm", () => {
    expect(selectSigningKey(JWKS, "ES256", null)).toMatchObject({ ok: true, key: { kid: "ec-1" } });
    expect(selectSigningKey({ keys: [RSA.jwk] }, "EdDSA", null)).toEqual({
      ok: false,
      refusal: "key_not_found",
    });
    expect(selectSigningKey({ keys: [{ ...RSA.jwk, alg: "RS512" }] }, "RS256", "rsa-1")).toEqual({
      ok: false,
      refusal: "key_not_found",
    });
  });
});

describe("verifiedEmailOf / emailDomainOf", () => {
  it("returns the address only when email_verified is the boolean true", () => {
    expect(verifiedEmailOf({ email: "ada@example.test", email_verified: true })).toBe(
      "ada@example.test",
    );
    expect(verifiedEmailOf({ email: "ada@example.test", email_verified: "true" })).toBeNull();
    expect(verifiedEmailOf({ email: "ada@example.test", email_verified: false })).toBeNull();
    expect(verifiedEmailOf({ email: "ada@example.test" })).toBeNull();
    expect(verifiedEmailOf({ email: "nobody", email_verified: true })).toBeNull();
    expect(verifiedEmailOf({ email: "ada@", email_verified: true })).toBeNull();
  });

  it("lower-cases the domain after the last @", () => {
    expect(emailDomainOf("Ada@Example.TEST")).toBe("example.test");
    expect(emailDomainOf('"a@b"@corp.test')).toBe("corp.test");
  });
});
