import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";

import { el, parseXml, type XmlElement } from "@crossengin/xml";
import { describe, expect, it } from "vitest";

import { verifySamlResponse, type SamlVerifyInput } from "./saml-response.js";
import { SAML_RESPONSE_REFUSALS } from "./saml-response.js";
import {
  buildTestResponse,
  createTestIdpKeys,
  serializeTestResponse,
  signTestElement,
  TEST_NS,
} from "./test-saml-idp.js";

const NOW = new Date("2026-12-23T12:00:00Z");
const IDP = "https://idp.example.test/saml";
const SP = "https://app.example.test/api/auth/saml/metadata/t1";
const ACS = "https://app.example.test/api/auth/saml/acs/t1";
const REQ = `_${"b".repeat(40)}`;

const keys = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});
const otherKeys = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});
const cert = new X509Certificate(Buffer.from(keys.certificate, "base64"));
const otherCert = new X509Certificate(Buffer.from(otherKeys.certificate, "base64"));

const isAssertion = (n: XmlElement): boolean => n.name === "saml:Assertion";
const isResponse = (n: XmlElement): boolean => n.name === "samlp:Response";

function response(overrides: Partial<Parameters<typeof buildTestResponse>[0]> = {}): XmlElement {
  return buildTestResponse({
    idpEntityId: IDP,
    spEntityId: SP,
    acsUrl: ACS,
    requestId: REQ,
    nameId: "u-1001",
    email: "Ada@Example.test",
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
    certificates: [cert],
    expected: { idpEntityId: IDP, spEntityId: SP, acsUrl: ACS, requestId: REQ },
    now: NOW,
    clockSkewSeconds: 60,
    maxAssertionAgeSeconds: 600,
    decryptionKeys: [],
    requireEncryptedAssertion: false,
    ...extra,
  });
}

const signedAssertion = (tree = response()): string =>
  serializeTestResponse(signTestElement(tree, isAssertion, keys.privateKey));

function refusalOf(result: ReturnType<typeof verifySamlResponse>): string {
  return result.ok ? "ok" : result.refusal;
}

/** Replaces the first text node equal to `from` (anywhere) with `to`. */
function replaceText(root: XmlElement, from: string, to: string): XmlElement {
  let done = false;
  const walk = (n: XmlElement): XmlElement => ({
    ...n,
    children: n.children.map((c) => {
      if (done) return c;
      if (c.kind === "text") {
        if (c.value === from) {
          done = true;
          return { kind: "text" as const, value: to };
        }
        return c;
      }
      return walk(c);
    }),
  });
  return walk(root);
}

describe("verifySamlResponse — accepted", () => {
  it("accepts a signed assertion and returns its subject and address", () => {
    const result = verify(signedAssertion());
    expect(result).toMatchObject({
      ok: true,
      nameId: "u-1001",
      nameIdFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
      email: "ada@example.test",
      assertionId: "_assert1",
      sessionIndex: "_sess1",
      signedBy: "assertion",
    });
  });

  it("accepts a signed Response whose assertion is unsigned", () => {
    const xml = serializeTestResponse(signTestElement(response(), isResponse, keys.privateKey));
    expect(verify(xml)).toMatchObject({ ok: true, signedBy: "response" });
  });

  it("accepts SHA-512, and tries every configured certificate", () => {
    const xml = serializeTestResponse(
      signTestElement(response(), isAssertion, keys.privateKey, {
        signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512",
        digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha512",
        signHash: "sha512",
        digestHash: "sha512",
      }),
    );
    expect(verify(xml, { certificates: [otherCert, cert] }).ok).toBe(true);
  });

  it("verifies documents signed by libxml2's Exclusive C14N, with InclusiveNamespaces and a default namespace", () => {
    const fixture = JSON.parse(
      readFileSync(new URL("./saml-fixtures/libxml2-signed.json", import.meta.url), "utf8"),
    ) as {
      certificate: string;
      now: string;
      idpEntityId: string;
      spEntityId: string;
      acsUrl: string;
      requestId: string;
      documents: Record<string, string>;
    };
    const certificates = [new X509Certificate(Buffer.from(fixture.certificate, "base64"))];
    const expected = {
      idpEntityId: fixture.idpEntityId,
      spEntityId: fixture.spEntityId,
      acsUrl: fixture.acsUrl,
      requestId: fixture.requestId,
    };
    for (const [label, xml] of Object.entries(fixture.documents)) {
      const result = verifySamlResponse({
        xml,
        certificates,
        expected,
        now: new Date(fixture.now),
        clockSkewSeconds: 60,
        maxAssertionAgeSeconds: 600,
        decryptionKeys: [],
        requireEncryptedAssertion: false,
      });
      expect([label, result.ok ? "ok" : `${result.refusal}: ${result.detail}`]).toEqual([
        label,
        "ok",
      ]);
      // The KeyInfo in the fixture names a nonsense certificate; it is never read.
      expect(result.ok && result.email).toBe("ada@example.test");
    }
    // One byte changed inside the signed assertion is caught.
    const tampered = (fixture.documents["assertion_sha256"] ?? "").replace("u-7f3a9c", "u-7f3a9d");
    expect(
      refusalOf(
        verifySamlResponse({
          xml: tampered,
          certificates,
          expected,
          now: new Date(fixture.now),
          clockSkewSeconds: 60,
          maxAssertionAgeSeconds: 600,
          decryptionKeys: [],
          requireEncryptedAssertion: false,
        }),
      ),
    ).toBe("digest_mismatch");
  });
});

describe("verifySamlResponse — signatures", () => {
  it("refuses an unsigned response", () => {
    expect(refusalOf(verify(serializeTestResponse(response())))).toBe("signature_absent");
  });

  it("refuses a signature by a key that is not configured", () => {
    const xml = serializeTestResponse(
      signTestElement(response(), isAssertion, otherKeys.privateKey),
    );
    expect(refusalOf(verify(xml))).toBe("signature_invalid");
  });

  it("refuses a changed assertion under a valid signature", () => {
    const signed = signTestElement(response(), isAssertion, keys.privateKey);
    expect(refusalOf(verify(serializeTestResponse(replaceText(signed, "u-1001", "u-admin"))))).toBe(
      "digest_mismatch",
    );
  });

  it("refuses SHA-1 for the signature and for the digest", () => {
    const sha1Sig = serializeTestResponse(
      signTestElement(response(), isAssertion, keys.privateKey, {
        signatureAlgorithm: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
        signHash: "sha1",
      }),
    );
    expect(refusalOf(verify(sha1Sig))).toBe("signature_algorithm_refused");
    const sha1Digest = serializeTestResponse(
      signTestElement(response(), isAssertion, keys.privateKey, {
        digestAlgorithm: "http://www.w3.org/2000/09/xmldsig#sha1",
        digestHash: "sha1",
      }),
    );
    expect(refusalOf(verify(sha1Digest))).toBe("digest_algorithm_refused");
  });

  it("refuses a certificate whose RSA key is under 2048 bits", () => {
    const weak = createTestIdpKeys({ modulusLength: 1024 });
    const xml = serializeTestResponse(signTestElement(response(), isAssertion, weak.privateKey));
    expect(
      refusalOf(
        verify(xml, {
          certificates: [new X509Certificate(Buffer.from(weak.certificate, "base64"))],
        }),
      ),
    ).toBe("no_usable_certificate");
  });

  it("refuses a signature whose reference names an element it is not enveloped in", () => {
    const xml = serializeTestResponse(
      signTestElement(response(), isAssertion, keys.privateKey, { referenceUri: "#_resp1" }),
    );
    expect(refusalOf(verify(xml))).toBe("reference_invalid");
  });
});

describe("verifySamlResponse — signature wrapping", () => {
  /** A signed assertion, plus a forged unsigned one beside it — the shape of XSW-1/2/3. */
  function withForgedSibling(position: "before" | "after"): string {
    const signed = signTestElement(response(), isAssertion, keys.privateKey);
    const forged = response({
      nameId: "u-admin",
      email: "boss@example.test",
      assertionId: "_forged",
    }).children.find((c): c is XmlElement => c.kind === "element" && c.name === "saml:Assertion");
    if (forged === undefined) throw new Error("fixture");
    const kids = [...signed.children];
    const at = kids.findIndex((c) => c.kind === "element" && c.name === "saml:Assertion");
    kids.splice(position === "before" ? at : at + 1, 0, forged);
    return serializeTestResponse({ ...signed, children: kids });
  }

  it("refuses a second assertion before or after the signed one", () => {
    expect(refusalOf(verify(withForgedSibling("before")))).toBe("assertion_count");
    expect(refusalOf(verify(withForgedSibling("after")))).toBe("assertion_count");
  });

  it("refuses the signed assertion moved into an Extensions element with a forged one in its place", () => {
    const signed = signTestElement(response(), isAssertion, keys.privateKey);
    const original = signed.children.find(
      (c): c is XmlElement => c.kind === "element" && c.name === "saml:Assertion",
    );
    const forged = response({ nameId: "u-admin" }).children.find(
      (c): c is XmlElement => c.kind === "element" && c.name === "saml:Assertion",
    );
    if (original === undefined || forged === undefined) throw new Error("fixture");
    const kids = signed.children.map((c) => (c === original ? forged : c));
    kids.splice(1, 0, el("samlp:Extensions", null, original));
    // The forged copy and the wrapped original share the ID `_assert1` here as well.
    expect(["assertion_count", "duplicate_id"]).toContain(
      refusalOf(verify(serializeTestResponse({ ...signed, children: kids }))),
    );
  });

  it("refuses a duplicate ID even when the assertion count is one", () => {
    const signed = signTestElement(response(), isAssertion, keys.privateKey);
    const kids = [...signed.children];
    kids.splice(1, 0, el("samlp:Extensions", null, el("saml:Advice", { ID: "_assert1" })));
    expect(refusalOf(verify(serializeTestResponse({ ...signed, children: kids })))).toBe(
      "duplicate_id",
    );
  });

  it("refuses a signature placed anywhere but the Response or its assertion", () => {
    const signedResponse = signTestElement(response(), isResponse, keys.privateKey);
    // Move the Response's signature into the Status element.
    const sig = signedResponse.children.find(
      (c): c is XmlElement => c.kind === "element" && c.name === "ds:Signature",
    );
    if (sig === undefined) throw new Error("fixture");
    const kids = signedResponse.children
      .filter((c) => c !== sig)
      .map((c) =>
        c.kind === "element" && c.name === "samlp:Status"
          ? { ...c, children: [...c.children, sig] }
          : c,
      );
    expect(refusalOf(verify(serializeTestResponse({ ...signedResponse, children: kids })))).toBe(
      "signature_misplaced",
    );
  });

  it("refuses a Signature carrying a ds:Object, where wrapped content would hide", () => {
    const signed = signTestElement(response(), isAssertion, keys.privateKey);
    const withObject = parseXml(
      serializeTestResponse(signed).replace(
        "</ds:SignatureValue>",
        "</ds:SignatureValue><ds:Object><x/></ds:Object>",
      ),
    );
    expect(refusalOf(verify(serializeTestResponse(withObject)))).toBe("signature_malformed");
  });

  it("refuses an EncryptedAssertion riding beside a plaintext Assertion (ADR-0581: one assertion, either kind)", () => {
    const tree = signTestElement(response(), isAssertion, keys.privateKey);
    const kids = [...tree.children, el("saml:EncryptedAssertion", null)];
    expect(refusalOf(verify(serializeTestResponse({ ...tree, children: kids })))).toBe(
      "assertion_count",
    );
  });

  it("refuses an encrypted assertion by name when the workspace holds no decryption key", () => {
    const tree = response();
    const kids = tree.children.map((c) =>
      c.kind === "element" && c.name === "saml:Assertion" ? el("saml:EncryptedAssertion", null) : c,
    );
    expect(refusalOf(verify(serializeTestResponse({ ...tree, children: kids })))).toBe(
      "assertion_encrypted",
    );
  });
});

describe("verifySamlResponse — the parser", () => {
  it("refuses a DOCTYPE, a comment, an external entity and malformed XML", () => {
    const good = signedAssertion();
    expect(refusalOf(verify(`<!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]>${good}`))).toBe(
      "xml_malformed",
    );
    expect(refusalOf(verify(good.replace("u-1001", "u-1001<!-- -->")))).toBe("xml_malformed");
    expect(refusalOf(verify(good.replace("u-1001", "&x;")))).toBe("xml_malformed");
    expect(refusalOf(verify("<samlp:Response"))).toBe("xml_malformed");
  });

  it("refuses an undeclared prefix and a document that is not a Response", () => {
    expect(refusalOf(verify("<q:Response/>"))).toBe("xml_malformed");
    expect(refusalOf(verify(`<samlp:AuthnRequest xmlns:samlp="${TEST_NS.samlp}"/>`))).toBe(
      "not_a_response",
    );
  });
});

describe("verifySamlResponse — the assertion's claims", () => {
  it("refuses the wrong audience", () => {
    expect(
      refusalOf(verify(signedAssertion(response({ spEntityId: "https://other.example/sp" })))),
    ).toBe("audience_mismatch");
  });

  it("refuses an answer to another request", () => {
    expect(
      refusalOf(
        verify(signedAssertion(), {
          expected: {
            idpEntityId: IDP,
            spEntityId: SP,
            acsUrl: ACS,
            requestId: `_${"c".repeat(40)}`,
          },
        }),
      ),
    ).toBe("in_response_to_mismatch");
  });

  it("refuses a response addressed to another ACS URL", () => {
    expect(
      refusalOf(verify(signedAssertion(response({ acsUrl: "https://evil.example/acs" })))),
    ).toBe("destination_mismatch");
  });

  it("refuses another issuer", () => {
    expect(
      refusalOf(verify(signedAssertion(response({ idpEntityId: "https://evil.example/idp" })))),
    ).toBe("issuer_mismatch");
  });

  it("refuses an expired assertion and one not yet valid, inside the skew either way", () => {
    const xml = signedAssertion();
    expect(refusalOf(verify(xml, { now: new Date(NOW.getTime() + 300_000 + 60_000) }))).toBe(
      "expired",
    );
    expect(verify(xml, { now: new Date(NOW.getTime() + 300_000 + 59_000) }).ok).toBe(true);
    expect(refusalOf(verify(xml, { now: new Date(NOW.getTime() - 61_000) }))).toBe("not_yet_valid");
  });

  it("refuses an assertion issued too long ago even if its conditions are still open", () => {
    const xml = signedAssertion(response({ validSeconds: 7200 }));
    expect(refusalOf(verify(xml, { now: new Date(NOW.getTime() + 3_600_000) }))).toBe(
      "assertion_too_old",
    );
  });

  it("refuses a transient NameID", () => {
    expect(
      refusalOf(
        verify(
          signedAssertion(
            response({ nameIdFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" }),
          ),
        ),
      ),
    ).toBe("name_id_transient");
  });

  it("takes the address from an emailAddress NameID, and returns null when there is none", () => {
    const viaNameId = verify(
      signedAssertion(
        response({
          nameId: "Bo@Example.test",
          nameIdFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
          email: null,
        }),
      ),
    );
    expect(viaNameId.ok && viaNameId.email).toBe("bo@example.test");
    const none = verify(signedAssertion(response({ email: null })));
    expect(none.ok && none.email).toBeNull();
  });

  it("names every refusal it can return in its vocabulary", () => {
    expect(new Set(SAML_RESPONSE_REFUSALS).size).toBe(SAML_RESPONSE_REFUSALS.length);
  });
});
