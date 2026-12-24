import { X509Certificate, createPrivateKey, type KeyObject } from "node:crypto";

import { el, type XmlElement, type XmlNode } from "@crossengin/xml";
import { describe, expect, it } from "vitest";

import { generateSamlServiceProviderCredential } from "./saml-certificate.js";
import { verifySamlResponse, type SamlVerifyInput } from "./saml-response.js";
import {
  TEST_NS,
  buildTestResponse,
  createTestIdpKeys,
  encryptTestAssertion,
  serializeTestResponse,
  signTestElement,
} from "./test-saml-idp.js";

/**
 * The independent security review of SAML sign-in (ADR-0589). Every test here is an attack: either a
 * finding the review fixed (its test failed before the fix) or a form the verifier was checked to
 * refuse, so the claim "refused" rests on a test rather than on reading the code.
 */

const NOW = new Date("2026-12-23T12:00:00Z");
const IDP = "https://idp.example.test/saml";
const SP = "https://app.example.test/api/auth/saml/metadata/t1";
const ACS = "https://app.example.test/api/auth/saml/acs/t1";
const REQ = `_${"d".repeat(40)}`;

const validity = {
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
};
const idp = createTestIdpKeys(validity);
const attacker = createTestIdpKeys(validity);
const shortKey = createTestIdpKeys({ ...validity, modulusLength: 1024 });
const idpCert = new X509Certificate(Buffer.from(idp.certificate, "base64"));
const attackerCert = new X509Certificate(Buffer.from(attacker.certificate, "base64"));
const shortCert = new X509Certificate(Buffer.from(shortKey.certificate, "base64"));

function spCredential(): { readonly key: KeyObject; readonly certificate: string } {
  const c = generateSamlServiceProviderCredential({
    commonName: "SP review",
    now: NOW,
    modulusLength: 2048,
  });
  return { key: createPrivateKey(c.privateKeyPem), certificate: c.certificate };
}
const sp = spCredential();

const isAssertion = (n: XmlElement): boolean => n.name === "saml:Assertion";
const isResponse = (n: XmlElement): boolean => n.name === "samlp:Response";

function response(overrides: Partial<Parameters<typeof buildTestResponse>[0]> = {}): XmlElement {
  return buildTestResponse({
    idpEntityId: IDP,
    spEntityId: SP,
    acsUrl: ACS,
    requestId: REQ,
    nameId: "u-3003",
    email: "ada@example.test",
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

const signedAssertionTree = (tree = response(), key = idp.privateKey): XmlElement =>
  signTestElement(tree, isAssertion, key);
const signedAssertion = (tree = response(), key = idp.privateKey): string =>
  serializeTestResponse(signedAssertionTree(tree, key));
const signedResponse = (tree = response()): string =>
  serializeTestResponse(signTestElement(tree, isResponse, idp.privateKey));

function childNamed(node: XmlElement, name: string): XmlElement {
  const found = node.children.find((c): c is XmlElement => c.kind === "element" && c.name === name);
  if (found === undefined) throw new Error(`fixture: no ${name}`);
  return found;
}

/** A copy of `root` with every element `match` answers true for passed through `fn`. */
function mapElements(
  root: XmlElement,
  match: (n: XmlElement) => boolean,
  fn: (n: XmlElement) => XmlElement,
): XmlElement {
  const walk = (n: XmlElement): XmlElement => {
    const children = n.children.map((c): XmlNode => (c.kind === "element" ? walk(c) : c));
    const rebuilt = { ...n, children };
    return match(n) ? fn(rebuilt) : rebuilt;
  };
  return walk(root);
}

function setAttr(node: XmlElement, name: string, value: string | null): XmlElement {
  const kept = node.attributes.filter((a) => a.name !== name);
  return { ...node, attributes: value === null ? kept : [...kept, { name, value }] };
}

/** The signed assertion of a response signed at the assertion, lifted out of its document. */
function liftSignedAssertion(tree: XmlElement): XmlElement {
  return childNamed(tree, "saml:Assertion");
}

describe("review: XML signature wrapping, every known form", () => {
  it("refuses the signed assertion nested in a forged assertion's Advice (XSW-5/6 shape)", () => {
    const signed = liftSignedAssertion(signedAssertionTree());
    const forged = liftSignedAssertion(
      response({ nameId: "u-admin", email: "boss@example.test", assertionId: "_forged" }),
    );
    const forgedWithAdvice: XmlElement = {
      ...forged,
      children: [...forged.children, el("saml:Advice", null, signed)],
    };
    const tree = response();
    const kids = tree.children.map((c) =>
      c.kind === "element" && c.name === "saml:Assertion" ? forgedWithAdvice : c,
    );
    expect(refusalOf(verify(serializeTestResponse({ ...tree, children: kids })))).toBe(
      "assertion_count",
    );
  });

  it("refuses a signed Response wrapped inside an attacker's outer Response, with or without a forged assertion", () => {
    const signedInner = signTestElement(response(), isResponse, idp.privateKey);
    const forged = liftSignedAssertion(response({ nameId: "u-admin", assertionId: "_forged" }));
    const outerBase = { ...response({ responseId: "_outer" }) };
    const without = outerBase.children.filter(
      (c) => !(c.kind === "element" && c.name === "saml:Assertion"),
    );
    const outerEmpty = {
      ...outerBase,
      children: [...without, el("samlp:Extensions", null, signedInner)],
    };
    const outerForged = {
      ...outerBase,
      children: [...without, forged, el("samlp:Extensions", null, signedInner)],
    };
    expect(refusalOf(verify(serializeTestResponse(outerEmpty)))).toBe("assertion_count");
    expect(refusalOf(verify(serializeTestResponse(outerForged)))).toBe("assertion_count");
  });

  it("refuses a forged assertion carrying the original's signature, the original gone or kept elsewhere", () => {
    const signed = signedAssertionTree();
    const original = liftSignedAssertion(signed);
    const signature = childNamed(original, "ds:Signature");
    const forged = liftSignedAssertion(
      response({ nameId: "u-admin", email: "boss@example.test", assertionId: "_forged" }),
    );
    const forgedSigned: XmlElement = {
      ...forged,
      children: [forged.children[0] as XmlNode, signature, ...forged.children.slice(1)],
    };
    const replaced = signed.children.map((c) => (c === original ? forgedSigned : c));
    // The reference names `#_assert1`, which no longer exists.
    expect(refusalOf(verify(serializeTestResponse({ ...signed, children: replaced })))).toBe(
      "reference_invalid",
    );
    // Kept in an Extensions element, it is a second assertion.
    const kept = [...replaced];
    kept.splice(1, 0, el("samlp:Extensions", null, original));
    expect(refusalOf(verify(serializeTestResponse({ ...signed, children: kept })))).toBe(
      "assertion_count",
    );
  });

  it("refuses a forged assertion that takes over the signed one's ID and signature (digest, not ID, decides)", () => {
    const signed = signedAssertionTree();
    const original = liftSignedAssertion(signed);
    const signature = childNamed(original, "ds:Signature");
    const forged = liftSignedAssertion(response({ nameId: "u-admin", email: "boss@example.test" }));
    const forgedSigned: XmlElement = {
      ...forged,
      children: [forged.children[0] as XmlNode, signature, ...forged.children.slice(1)],
    };
    const replaced = signed.children.map((c) => (c === original ? forgedSigned : c));
    expect(refusalOf(verify(serializeTestResponse({ ...signed, children: replaced })))).toBe(
      "digest_mismatch",
    );
  });

  it("refuses a Response signature whose Reference names the Assertion instead of its own parent", () => {
    const xml = serializeTestResponse(
      signTestElement(response(), isResponse, idp.privateKey, { referenceUri: "#_assert1" }),
    );
    expect(refusalOf(verify(xml))).toBe("reference_invalid");
  });

  it("refuses a Reference URI without '#', an empty URI (the whole document) and an XPointer URI", () => {
    for (const referenceUri of [
      "_assert1",
      "",
      "#xpointer(id('_assert1'))",
      "#xpointer(/)",
      " #_assert1",
    ]) {
      const xml = serializeTestResponse(
        signTestElement(response(), isAssertion, idp.privateKey, { referenceUri }),
      );
      expect([referenceUri, refusalOf(verify(xml))]).toEqual([referenceUri, "reference_invalid"]);
    }
  });

  it("refuses an XPath, an XSLT, a third and a with-comments transform, and inclusive C14N of SignedInfo", () => {
    const good = signedAssertion();
    const exc = `<ds:Transform Algorithm="${TEST_NS.excC14n}"></ds:Transform>`;
    expect(good).toContain(exc);
    const xpath = good.replace(
      exc,
      `<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116"><ds:XPath>not(ancestor-or-self::ds:Signature)</ds:XPath></ds:Transform>`,
    );
    const xslt = good.replace(
      exc,
      `<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xslt-19991116"></ds:Transform>`,
    );
    const third = good.replace(exc, `${exc}${exc}`);
    const withComments = good.replace(
      exc,
      `<ds:Transform Algorithm="${TEST_NS.excC14n}WithComments"></ds:Transform>`,
    );
    for (const xml of [xpath, xslt, third, withComments])
      expect(refusalOf(verify(xml))).toBe("transform_refused");
    const inclusiveSignedInfo = good.replace(
      `<ds:CanonicalizationMethod Algorithm="${TEST_NS.excC14n}">`,
      `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315">`,
    );
    expect(inclusiveSignedInfo).not.toBe(good);
    expect(refusalOf(verify(inclusiveSignedInfo))).toBe("canonicalization_refused");
  });

  it("refuses two signatures on one assertion, and a forged unprefixed (default-namespace) assertion beside the signed one", () => {
    const signed = signedAssertionTree();
    const original = liftSignedAssertion(signed);
    const signature = childNamed(original, "ds:Signature");
    const doubled: XmlElement = { ...original, children: [...original.children, signature] };
    const kidsDoubled = signed.children.map((c) => (c === original ? doubled : c));
    expect(refusalOf(verify(serializeTestResponse({ ...signed, children: kidsDoubled })))).toBe(
      "signature_misplaced",
    );

    const forgedDefault = mapElements(
      liftSignedAssertion(response({ nameId: "u-admin", assertionId: "_forged" })),
      () => true,
      (n) => ({ ...n, name: n.name.replace(/^saml:/, "") }),
    );
    const withDefault = {
      ...forgedDefault,
      attributes: [{ name: "xmlns", value: TEST_NS.saml }, ...forgedDefault.attributes],
    };
    expect(
      refusalOf(
        verify(serializeTestResponse({ ...signed, children: [...signed.children, withDefault] })),
      ),
    ).toBe("assertion_count");
  });

  it("is not fooled by an Assertion whose prefix the attacker rebinds to SAML 1.1 (it stops being an Assertion)", () => {
    const signed = signedAssertionTree();
    const rebound = setAttr(signed, "xmlns:saml", "urn:oasis:names:tc:SAML:1.0:assertion");
    expect(refusalOf(verify(serializeTestResponse(rebound)))).toBe("assertion_count");
  });
});

describe("review: canonicalisation and parser differentials", () => {
  it("refuses the classic comment-injection NameID, and CDATA and processing instructions in it", () => {
    const good = signedAssertion(response({ nameId: "user@example.test" }));
    expect(good).toContain(">user@example.test<");
    for (const injected of [
      "user@example.test<!---->.evil.test",
      "user@example<![CDATA[.]]>test",
      "user@example.test<?x y?>",
    ]) {
      expect(refusalOf(verify(good.replace(">user@example.test<", `>${injected}<`)))).toBe(
        "xml_malformed",
      );
    }
  });

  it("reads a character reference as the character it names, so rewriting one changes no identity", () => {
    const good = signedAssertion(response({ nameId: "user@example.test" }));
    const result = verify(good.replace(">user@example.test<", ">user&#64;example&#x2E;test<"));
    expect(result.ok && result.nameId).toBe("user@example.test");
  });

  it("FIXED: refuses a character reference to a non-XML character (a lone surrogate canonicalises to U+FFFD)", () => {
    // Before the fix, `&#xD800;` decoded to a lone surrogate, the UTF-8 hash encoded it as U+FFFD, and a
    // signature over a NameID ending "\uFFFD" verified for a NameID ending in a lone surrogate — two
    // different subjects under one signature.
    const signedOver = signedAssertion(response({ nameId: "u-3003\uFFFD" }));
    expect(verify(signedOver).ok).toBe(true);
    const swapped = signedOver.replace("u-3003\uFFFD", "u-3003&#xD800;");
    expect(swapped).not.toBe(signedOver);
    expect(refusalOf(verify(swapped))).toBe("xml_malformed");
    // And NUL, which no XML document may contain and Postgres TEXT refuses.
    expect(refusalOf(verify(signedOver.replace("u-3003\uFFFD", "u-3003&#0;")))).toBe(
      "xml_malformed",
    );
    expect(refusalOf(verify(signedOver.replace("u-3003\uFFFD", "u-3003\u0001")))).toBe(
      "xml_malformed",
    );
  });

  it("FIXED: refuses a rebinding of the reserved xml prefix, which canonicalisation never renders", () => {
    // `xmlns:xml` is dropped from every canonical form but changed namespace resolution, so it could be
    // added to a signed document without breaking the signature. Namespaces in XML forbids it.
    const good = signedResponse();
    const rebound = good.replace(
      "<samlp:Response ",
      `<samlp:Response xmlns:xml="${TEST_NS.saml}" `,
    );
    expect(rebound).not.toBe(good);
    expect(refusalOf(verify(rebound))).toBe("xml_malformed");
    const xmlnsBound = good.replace("<samlp:Response ", `<samlp:Response xmlns:xmlns="urn:x" `);
    expect(refusalOf(verify(xmlnsBound))).toBe("xml_malformed");
    // Binding it to its own name is permitted, and harmless.
    expect(
      verify(
        good.replace(
          "<samlp:Response ",
          `<samlp:Response xmlns:xml="http://www.w3.org/XML/1998/namespace" `,
        ),
      ).ok,
    ).toBe(true);
  });

  it("verifies attribute reordering, single quotes and a self-closed element (canonically equal), and refuses added whitespace", () => {
    const good = signedAssertion();
    const reordered = good.replace(
      /<saml:Assertion ID="_assert1" IssueInstant="([^"]+)" Version="2.0">/,
      `<saml:Assertion Version='2.0' IssueInstant='$1' ID='_assert1'>`,
    );
    expect(reordered).not.toBe(good);
    expect(verify(reordered).ok).toBe(true);
    const selfClosed = good.replace(
      "<saml:AuthnContext></saml:AuthnContext>",
      "<saml:AuthnContext/>",
    );
    expect(selfClosed).not.toBe(good);
    expect(verify(selfClosed).ok).toBe(true);
    expect(refusalOf(verify(good.replace(">u-3003<", "> u-3003 <")))).toBe("digest_mismatch");
    expect(refusalOf(verify(good.replace("<saml:Subject>", "<saml:Subject>\n")))).toBe(
      "digest_mismatch",
    );
  });

  it("refuses a prefix redeclared to another namespace inside the signed assertion", () => {
    const good = signedAssertion();
    const redeclared = good.replace(
      "<saml:NameID ",
      `<saml:NameID xmlns:saml="urn:example:other" `,
    );
    expect(redeclared).not.toBe(good);
    expect(verify(redeclared).ok).toBe(false);
    // A redeclaration to the same namespace is canonically invisible and changes nothing.
    expect(
      verify(good.replace("<saml:NameID ", `<saml:NameID xmlns:saml="${TEST_NS.saml}" `)).ok,
    ).toBe(true);
  });
});

describe("review: algorithms and keys", () => {
  it("refuses HMAC (the public certificate as a shared secret), DSA, ECDSA and RSA-SHA1 signature methods", () => {
    for (const signatureAlgorithm of [
      "http://www.w3.org/2000/09/xmldsig#hmac-sha1",
      "http://www.w3.org/2001/04/xmldsig-more#hmac-sha256",
      "http://www.w3.org/2009/xmldsig11#dsa-sha256",
      "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256",
      "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
    ]) {
      const xml = serializeTestResponse(
        signTestElement(response(), isAssertion, idp.privateKey, { signatureAlgorithm }),
      );
      expect(refusalOf(verify(xml))).toBe("signature_algorithm_refused");
    }
    const md5 = serializeTestResponse(
      signTestElement(response(), isAssertion, idp.privateKey, {
        digestAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#md5",
      }),
    );
    expect(refusalOf(verify(md5))).toBe("digest_algorithm_refused");
  });

  it("never trusts a KeyInfo certificate: an attacker's own key and certificate in the message is refused", () => {
    const forged = signedAssertion(response({ nameId: "u-admin" }), attacker.privateKey);
    const withKeyInfo = forged.replace(
      "</ds:SignatureValue>",
      `</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${attacker.certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>`,
    );
    expect(withKeyInfo).not.toBe(forged);
    expect(refusalOf(verify(withKeyInfo))).toBe("signature_invalid");
    // Trusted only when the tenant configured that certificate.
    expect(verify(withKeyInfo, { certificates: [attackerCert] }).ok).toBe(true);
  });

  it("with several certificates configured, accepts the one that verifies and skips a short key", () => {
    expect(verify(signedAssertion(), { certificates: [shortCert, attackerCert, idpCert] }).ok).toBe(
      true,
    );
    // A signature by the short key is never accepted, even when that certificate is configured.
    expect(
      refusalOf(
        verify(signedAssertion(response(), shortKey.privateKey), { certificates: [shortCert] }),
      ),
    ).toBe("no_usable_certificate");
    expect(
      refusalOf(
        verify(signedAssertion(response(), shortKey.privateKey), {
          certificates: [shortCert, idpCert],
        }),
      ),
    ).toBe("signature_invalid");
  });
});

describe("review: the assertion's bindings", () => {
  it("refuses an IdP-initiated response (no InResponseTo anywhere)", () => {
    const tree = mapElements(
      setAttr(response(), "InResponseTo", null),
      (n) => n.name === "saml:SubjectConfirmationData",
      (n) => setAttr(n, "InResponseTo", null),
    );
    expect(refusalOf(verify(signedAssertion(tree)))).toBe("subject_confirmation_invalid");
    expect(refusalOf(verify(signedResponse(tree)))).toBe("subject_confirmation_invalid");
  });

  it("refuses a bearer confirmation for another Recipient, with a NotBefore, expired, or holder-of-key", () => {
    const variants: ((n: XmlElement) => XmlElement)[] = [
      (n) => setAttr(n, "Recipient", "https://app.example.test/api/auth/saml/acs/t2"),
      (n) => setAttr(n, "NotBefore", NOW.toISOString()),
      (n) => setAttr(n, "NotOnOrAfter", new Date(NOW.getTime() - 120_000).toISOString()),
    ];
    for (const v of variants) {
      const tree = mapElements(response(), (n) => n.name === "saml:SubjectConfirmationData", v);
      expect(refusalOf(verify(signedAssertion(tree)))).toBe("subject_confirmation_invalid");
    }
    const hok = mapElements(
      response(),
      (n) => n.name === "saml:SubjectConfirmation",
      (n) => setAttr(n, "Method", "urn:oasis:names:tc:SAML:2.0:cm:holder-of-key"),
    );
    expect(refusalOf(verify(signedAssertion(hok)))).toBe("subject_confirmation_invalid");
  });

  it("refuses an assertion whose second AudienceRestriction names another service provider (they are ANDed)", () => {
    const tree = mapElements(
      response(),
      (n) => n.name === "saml:Conditions",
      (n) => ({
        ...n,
        children: [
          ...n.children,
          el(
            "saml:AudienceRestriction",
            null,
            el("saml:Audience", null, "https://other.example/sp"),
          ),
        ],
      }),
    );
    expect(refusalOf(verify(signedAssertion(tree)))).toBe("audience_mismatch");
  });

  it("refuses a tenant's response posted for another tenant: audience and recipient name the tenant", () => {
    const forT1 = signedAssertion();
    const t2 = {
      idpEntityId: IDP,
      spEntityId: "https://app.example.test/api/auth/saml/metadata/t2",
      acsUrl: "https://app.example.test/api/auth/saml/acs/t2",
      requestId: REQ,
    };
    expect(refusalOf(verify(forT1, { expected: t2 }))).toBe("destination_mismatch");
    const noDestination = signedAssertion(setAttr(response(), "Destination", null));
    expect(refusalOf(verify(noDestination, { expected: t2 }))).toBe("audience_mismatch");
  });

  it("refuses a signed Response that names no Destination", () => {
    expect(refusalOf(verify(signedResponse(setAttr(response(), "Destination", null))))).toBe(
      "destination_mismatch",
    );
  });
});

describe("review: encrypted assertions", () => {
  const encryptedAfterSigning = (
    tree = response(),
    options: Parameters<typeof encryptTestAssertion>[2] = {},
  ): XmlElement => encryptTestAssertion(signedAssertionTree(tree), sp.certificate, options);

  it("refuses decrypted content carrying a DOCTYPE, a comment or a second assertion", () => {
    const assertion = liftSignedAssertion(signedAssertionTree());
    const plain = serializeTestResponse({
      ...assertion,
      attributes: [{ name: "xmlns:saml", value: TEST_NS.saml }, ...assertion.attributes],
    });
    // The control: the same plaintext, unaltered, is accepted — so each refusal below is the alteration's.
    expect(
      verify(
        serializeTestResponse(
          encryptTestAssertion(response(), sp.certificate, { plaintext: plain }),
        ),
      ).ok,
    ).toBe(true);
    for (const plaintext of [
      `<!DOCTYPE a [<!ENTITY x "y">]>${plain}`,
      plain.replace(">u-3003<", ">u-3003<!---->.x<"),
      `${plain}${plain.replace(/_assert1/g, "_assert2")}`,
    ]) {
      const xml = serializeTestResponse(
        encryptTestAssertion(response(), sp.certificate, { plaintext }),
      );
      expect(verify(xml).ok).toBe(false);
    }
  });

  it("refuses a Response-signed (CBC) document whose EncryptedKey is swapped after signing", () => {
    const signed = signTestElement(
      encryptTestAssertion(response(), sp.certificate, { content: "aes256-cbc" }),
      isResponse,
      idp.privateKey,
    );
    expect(verify(serializeTestResponse(signed)).ok).toBe(true);
    const other = encryptTestAssertion(response(), sp.certificate, { content: "aes256-cbc" });
    const otherKey = mapElements(
      other,
      () => false,
      (n) => n,
    );
    const findKey = (root: XmlElement): XmlElement | null => {
      let found: XmlElement | null = null;
      mapElements(
        root,
        (n) => n.name === "xenc:EncryptedKey",
        (n) => {
          found = n;
          return n;
        },
      );
      return found;
    };
    const replacementKey = findKey(otherKey);
    if (replacementKey === null) throw new Error("fixture");
    const swapped = mapElements(
      signed,
      (n) => n.name === "xenc:EncryptedKey",
      () => replacementKey,
    );
    expect(refusalOf(verify(serializeTestResponse(swapped)))).toBe("digest_mismatch");
  });

  it("refuses an unsigned EncryptedAssertion even under GCM: anyone can encrypt to the SP's published certificate", () => {
    const forged = encryptTestAssertion(response({ nameId: "u-admin" }), sp.certificate);
    expect(refusalOf(verify(serializeTestResponse(forged)))).toBe("signature_absent");
  });

  it("refuses an encrypted assertion signed by a key the tenant did not configure, however it is wrapped", () => {
    const forged = encryptTestAssertion(
      signedAssertionTree(response(), attacker.privateKey),
      sp.certificate,
    );
    expect(refusalOf(verify(serializeTestResponse(forged)))).toBe("signature_invalid");
  });

  it("refuses an encrypted assertion answering another request", () => {
    const xml = serializeTestResponse(encryptedAfterSigning());
    expect(verify(xml).ok).toBe(true);
    expect(
      refusalOf(
        verify(xml, {
          expected: {
            idpEntityId: IDP,
            spEntityId: SP,
            acsUrl: ACS,
            requestId: `_${"e".repeat(40)}`,
          },
        }),
      ),
    ).toBe("in_response_to_mismatch");
  });
});
