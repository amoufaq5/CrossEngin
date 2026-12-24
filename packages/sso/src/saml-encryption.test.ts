import {
  constants,
  createPrivateKey,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
  X509Certificate,
  type KeyObject,
} from "node:crypto";

import { el, type XmlElement } from "@crossengin/xml";
import { describe, expect, it } from "vitest";

import { generateSamlServiceProviderCredential } from "./saml-certificate.js";
import { oaepDecode } from "./saml-encryption.js";
import { verifySamlResponse, type SamlVerifyInput } from "./saml-response.js";
import {
  buildTestResponse,
  createTestIdpKeys,
  encryptTestAssertion,
  serializeTestResponse,
  signTestElement,
  type EncryptOptions,
} from "./test-saml-idp.js";

const NOW = new Date("2026-12-23T12:00:00Z");
const IDP = "https://idp.example.test/saml";
const SP = "https://app.example.test/api/auth/saml/metadata/t1";
const ACS = "https://app.example.test/api/auth/saml/acs/t1";
const REQ = `_${"c".repeat(40)}`;

const idp = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});
const intruder = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});
const idpCert = new X509Certificate(Buffer.from(idp.certificate, "base64"));

function spCredential(): { readonly key: KeyObject; readonly certificate: string } {
  const c = generateSamlServiceProviderCredential({
    commonName: "SP test",
    now: NOW,
    modulusLength: 2048,
  });
  return { key: createPrivateKey(c.privateKeyPem), certificate: c.certificate };
}
const sp = spCredential();
const spPrevious = spCredential();
const stranger = spCredential();

const isAssertion = (n: XmlElement): boolean => n.name === "saml:Assertion";
const isResponse = (n: XmlElement): boolean => n.name === "samlp:Response";

function response(overrides: Partial<Parameters<typeof buildTestResponse>[0]> = {}): XmlElement {
  return buildTestResponse({
    idpEntityId: IDP,
    spEntityId: SP,
    acsUrl: ACS,
    requestId: REQ,
    nameId: "u-2002",
    email: "grace@example.test",
    now: NOW,
    ...overrides,
  });
}

function verify(
  xml: string,
  extra: Partial<SamlVerifyInput> = {},
): ReturnType<typeof verifySamlResponse> {
  return verifySamlResponse({
    xml,
    certificates: [idpCert],
    expected: { idpEntityId: IDP, spEntityId: SP, acsUrl: ACS, requestId: REQ },
    now: NOW,
    clockSkewSeconds: 60,
    maxAssertionAgeSeconds: 600,
    decryptionKeys: [sp.key],
    requireEncryptedAssertion: false,
    ...extra,
  });
}

const refusalOf = (r: ReturnType<typeof verifySamlResponse>): string => (r.ok ? "ok" : r.refusal);

/** The IdP's usual shape: sign the assertion, then encrypt it. */
const signedThenEncrypted = (
  options: EncryptOptions = {},
  tree = response(),
  cert = sp.certificate,
): string =>
  serializeTestResponse(
    encryptTestAssertion(signTestElement(tree, isAssertion, idp.privateKey), cert, options),
  );

/** The other shape: encrypt an unsigned assertion, then sign the Response over the ciphertext. */
const encryptedThenResponseSigned = (options: EncryptOptions = {}, tree = response()): string =>
  serializeTestResponse(
    signTestElement(
      encryptTestAssertion(tree, sp.certificate, options),
      isResponse,
      idp.privateKey,
    ),
  );

describe("encrypted assertions — accepted shapes", () => {
  it("decrypts a signed assertion encrypted with AES-256-GCM and RSA-OAEP-MGF1P, and reports what it read", () => {
    const result = verify(signedThenEncrypted());
    expect(result).toMatchObject({
      ok: true,
      nameId: "u-2002",
      email: "grace@example.test",
      signedBy: "assertion",
      encryptedWith: "http://www.w3.org/2009/xmlenc11#aes256-gcm",
      sessionIndex: "_sess1",
    });
  });

  it.each([
    [
      "AES-128-GCM, xmlenc11 rsa-oaep SHA-256 / MGF1-SHA-256",
      { content: "aes128-gcm", transport: "rsa-oaep", oaepDigest: "sha256", mgfDigest: "sha256" },
    ],
    [
      "AES-256-GCM, xmlenc11 rsa-oaep SHA-256 / MGF1-SHA-1",
      { transport: "rsa-oaep", oaepDigest: "sha256", mgfDigest: "sha1" },
    ],
    ["AES-256-GCM, rsa-oaep-mgf1p with a SHA-256 OAEP digest", { oaepDigest: "sha256" }],
    ["the EncryptedKey beside the EncryptedData", { keyPlacement: "sibling" }],
  ] as const)("accepts %s", (_label, options) => {
    expect(refusalOf(verify(signedThenEncrypted(options as EncryptOptions)))).toBe("ok");
  });

  it("accepts a Response signed over the ciphertext with an unsigned assertion inside, in GCM and in CBC", () => {
    for (const content of ["aes256-gcm", "aes256-cbc"] as const) {
      const result = verify(encryptedThenResponseSigned({ content }));
      expect(result).toMatchObject({ ok: true, signedBy: "response" });
    }
  });

  it("prefers the assertion's own signature when both are present", () => {
    const tree = encryptTestAssertion(
      signTestElement(response(), isAssertion, idp.privateKey),
      sp.certificate,
    );
    const xml = serializeTestResponse(signTestElement(tree, isResponse, idp.privateKey));
    expect(verify(xml)).toMatchObject({ ok: true, signedBy: "assertion" });
  });

  it("decrypts with the previous key during a rotation", () => {
    const xml = signedThenEncrypted({}, response(), spPrevious.certificate);
    expect(refusalOf(verify(xml, { decryptionKeys: [sp.key, spPrevious.key] }))).toBe("ok");
    expect(refusalOf(verify(xml, { decryptionKeys: [sp.key] }))).toBe("decryption_failed");
  });

  it("still checks every claim of the decrypted assertion", () => {
    const expired = signedThenEncrypted({}, response({ now: new Date(NOW.getTime() - 900_000) }));
    expect(refusalOf(verify(expired))).toBe("assertion_too_old");
    expect(
      refusalOf(
        verify(signedThenEncrypted({}, response({ spEntityId: "https://other.example.test" }))),
      ),
    ).toBe("audience_mismatch");
    expect(
      refusalOf(verify(signedThenEncrypted({}, response({ requestId: `_${"e".repeat(40)}` })))),
    ).toBe("in_response_to_mismatch");
  });
});

describe("encrypted assertions — policy", () => {
  it("refuses a plaintext assertion when the workspace requires encryption, and accepts an encrypted one", () => {
    const plain = serializeTestResponse(signTestElement(response(), isAssertion, idp.privateKey));
    expect(refusalOf(verify(plain, { requireEncryptedAssertion: true }))).toBe(
      "assertion_not_encrypted",
    );
    expect(refusalOf(verify(plain))).toBe("ok");
    expect(refusalOf(verify(signedThenEncrypted(), { requireEncryptedAssertion: true }))).toBe(
      "ok",
    );
  });

  it("refuses an encrypted assertion when the workspace holds no decryption key", () => {
    expect(refusalOf(verify(signedThenEncrypted(), { decryptionKeys: [] }))).toBe(
      "assertion_encrypted",
    );
  });
});

describe("encrypted assertions — attacks", () => {
  it("refuses an assertion nobody signed, however it was encrypted: the SP's encryption key is public", () => {
    const forged = serializeTestResponse(
      encryptTestAssertion(response({ nameId: "admin" }), sp.certificate),
    );
    expect(refusalOf(verify(forged))).toBe("signature_absent");
  });

  it("refuses an assertion signed by a key the workspace did not configure", () => {
    const xml = serializeTestResponse(
      encryptTestAssertion(
        signTestElement(response(), isAssertion, intruder.privateKey),
        sp.certificate,
      ),
    );
    expect(refusalOf(verify(xml))).toBe("signature_invalid");
  });

  it("refuses AES-CBC under an unsigned Response before decrypting it (the padding-oracle shape)", () => {
    expect(refusalOf(verify(signedThenEncrypted({ content: "aes256-cbc" })))).toBe(
      "encryption_unauthenticated",
    );
  });

  it("refuses a Response signature over ciphertext that was changed afterwards", () => {
    const xml = encryptedThenResponseSigned();
    const cipher =
      /<xenc:CipherValue>([^<]+)<\/xenc:CipherValue><\/xenc:CipherData><\/xenc:EncryptedData>/.exec(
        xml,
      );
    const value = cipher?.[1] ?? "";
    const swapped = Buffer.from(value, "base64");
    swapped[20] = (swapped[20] ?? 0) ^ 1;
    expect(refusalOf(verify(xml.replace(value, swapped.toString("base64"))))).toBe(
      "digest_mismatch",
    );
  });

  it("refuses tampered content, a tampered key and a key for another service provider, all as one refusal", () => {
    expect(refusalOf(verify(signedThenEncrypted({ tamperContent: true })))).toBe(
      "decryption_failed",
    );
    expect(refusalOf(verify(signedThenEncrypted({ tamperKey: true })))).toBe("decryption_failed");
    expect(refusalOf(verify(signedThenEncrypted({}, response(), stranger.certificate)))).toBe(
      "decryption_failed",
    );
  });

  it("refuses RSA PKCS#1 v1.5 key transport and every content algorithm outside the profile", () => {
    expect(refusalOf(verify(signedThenEncrypted({ transport: "rsa-1_5" })))).toBe(
      "key_transport_refused",
    );
    expect(refusalOf(verify(signedThenEncrypted({ content: "aes128-cbc" })))).toBe(
      "encryption_algorithm_refused",
    );
    expect(refusalOf(verify(signedThenEncrypted({ content: "tripledes-cbc" })))).toBe(
      "encryption_algorithm_refused",
    );
  });

  it("refuses a plaintext assertion riding beside the encrypted one (wrapping)", () => {
    const signedPlain = signTestElement(
      response({ assertionId: "_plain" }),
      isAssertion,
      idp.privateKey,
    );
    const plainAssertion = signedPlain.children.find(
      (c) => c.kind === "element" && c.name === "saml:Assertion",
    );
    const encrypted = encryptTestAssertion(
      signTestElement(response(), isAssertion, idp.privateKey),
      sp.certificate,
    );
    const both = { ...encrypted, children: [...encrypted.children, plainAssertion as XmlElement] };
    expect(refusalOf(verify(serializeTestResponse(both)))).toBe("assertion_count");
  });

  it("refuses decrypted content that is not exactly one Assertion", () => {
    const signed = signTestElement(response(), isAssertion, idp.privateKey);
    const assertionXml = serializeTestResponse(signed).replace(
      /^[\s\S]*?(<saml:Assertion[\s\S]*<\/saml:Assertion>)[\s\S]*$/,
      "$1",
    );
    const two = serializeTestResponse(
      encryptTestAssertion(signed, sp.certificate, { plaintext: `${assertionXml}<x/>` }),
    );
    expect(refusalOf(verify(two))).toBe("decryption_failed");
    const notAssertion = serializeTestResponse(
      encryptTestAssertion(signed, sp.certificate, {
        plaintext: '<saml:Subject xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"/>',
      }),
    );
    expect(refusalOf(verify(notAssertion))).toBe("assertion_count");
    const doctype = serializeTestResponse(
      encryptTestAssertion(signed, sp.certificate, { plaintext: `<!DOCTYPE x>${assertionXml}` }),
    );
    expect(refusalOf(verify(doctype))).toBe("decryption_failed");
  });

  it("refuses a decrypted assertion that nests a second assertion, or carries an ID the Response already uses", () => {
    const signed = signTestElement(response(), isAssertion, idp.privateKey);
    const assertionXml = serializeTestResponse(signed).replace(
      /^[\s\S]*?(<saml:Assertion[\s\S]*<\/saml:Assertion>)[\s\S]*$/,
      "$1",
    );
    const nested = assertionXml.replace(
      "</saml:Subject>",
      '</saml:Subject><saml:Assertion ID="_n" Version="2.0"/>',
    );
    expect(
      refusalOf(
        verify(
          serializeTestResponse(
            encryptTestAssertion(signed, sp.certificate, { plaintext: nested }),
          ),
        ),
      ),
    ).toBe("assertion_count");
    const collides = signTestElement(
      response({ assertionId: "_resp1" }),
      isAssertion,
      idp.privateKey,
    );
    expect(
      refusalOf(verify(serializeTestResponse(encryptTestAssertion(collides, sp.certificate)))),
    ).toBe("duplicate_id");
  });

  it("refuses a signature inside the decrypted assertion that covers anything but the assertion", () => {
    // An assertion carrying a signature whose Reference names the Response: not enveloped in its target.
    const tree = signTestElement(response(), isAssertion, idp.privateKey, {
      referenceUri: "#_resp1",
    });
    expect(
      refusalOf(verify(serializeTestResponse(encryptTestAssertion(tree, sp.certificate)))),
    ).toBe("reference_invalid");
  });

  it("refuses a signature placed inside the EncryptedAssertion's clear structure", () => {
    const xml = signedThenEncrypted().replace(
      "<xenc:CipherData>",
      '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"></ds:Signature><xenc:CipherData>',
    );
    expect(refusalOf(verify(xml))).toBe("signature_misplaced");
  });

  it("refuses two EncryptedKeys, a CipherReference and an unknown child", () => {
    const xml = signedThenEncrypted({ keyPlacement: "sibling" });
    const key = /<xenc:EncryptedKey[\s\S]*<\/xenc:EncryptedKey>/.exec(xml)?.[0] ?? "";
    const twoKeys = xml.replace(
      "</saml:EncryptedAssertion>",
      `${key.replace('Id="_ek1"', 'Id="_ek2"')}</saml:EncryptedAssertion>`,
    );
    expect(refusalOf(verify(twoKeys))).toBe("encryption_malformed");
    const reference = signedThenEncrypted().replace(
      /<xenc:CipherData><xenc:CipherValue>[^<]+<\/xenc:CipherValue><\/xenc:CipherData><\/xenc:EncryptedData>/,
      '<xenc:CipherData><xenc:CipherReference URI="https://evil.example/x"/></xenc:CipherData></xenc:EncryptedData>',
    );
    expect(refusalOf(verify(reference))).toBe("encryption_malformed");
    const extra = signedThenEncrypted().replace(
      "</saml:EncryptedAssertion>",
      "<saml:Extra/></saml:EncryptedAssertion>",
    );
    expect(refusalOf(verify(extra))).toBe("encryption_malformed");
  });

  it("refuses an empty EncryptedAssertion", () => {
    const tree = response();
    const kids = tree.children.map((c) =>
      c.kind === "element" && c.name === "saml:Assertion" ? el("saml:EncryptedAssertion", null) : c,
    );
    expect(refusalOf(verify(serializeTestResponse({ ...tree, children: kids })))).toBe(
      "encryption_malformed",
    );
  });
});

describe("oaepDecode", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const raw = (ct: Buffer): Buffer =>
    privateDecrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, ct);

  it("agrees with OpenSSL's OAEP for SHA-1 and SHA-256", () => {
    const message = Buffer.from("0123456789abcdef0123456789abcdef");
    for (const hash of ["sha1", "sha256"] as const) {
      const ct = publicEncrypt(
        { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: hash },
        message,
      );
      expect(oaepDecode(raw(ct), hash, hash)?.equals(message)).toBe(true);
    }
  });

  it("answers null for a PKCS#1 v1.5 block, a wrong digest and random bytes", () => {
    const message = Buffer.alloc(32, 9);
    const v15 = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_PADDING }, message);
    expect(oaepDecode(raw(v15), "sha1", "sha1")).toBeNull();
    const sha256 = publicEncrypt(
      { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
      message,
    );
    expect(oaepDecode(raw(sha256), "sha1", "sha1")).toBeNull();
    expect(oaepDecode(Buffer.alloc(256, 0x5a), "sha1", "sha1")).toBeNull();
  });
});
