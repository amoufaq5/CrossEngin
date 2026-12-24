import { inflateRawSync } from "node:zlib";

import { parseXml } from "@crossengin/xml";
import { describe, expect, it } from "vitest";

import {
  SAML_REQUEST_ID_RE,
  buildSamlRedirectUrl,
  buildSamlSpMetadata,
  newSamlRequestId,
  parseSamlCertificate,
  parseSamlIdpMetadata,
} from "./saml-messages.js";
import { createTestIdpKeys } from "./test-saml-idp.js";

const NOW = new Date("2026-12-23T12:00:00Z");
const keys = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});

function idpMetadata(certificates: readonly string[], extra = ""): string {
  const keyDescriptors = certificates
    .map(
      (c) =>
        `<KeyDescriptor use="signing"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>\n${c}\n</X509Certificate></X509Data></KeyInfo></KeyDescriptor>`,
    )
    .join("");
  return (
    `<?xml version="1.0" encoding="utf-8"?><!-- generated -->` +
    `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sts.example.test/tenant/">` +
    `<IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">${keyDescriptors}` +
    `<KeyDescriptor use="encryption"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>AAAA</X509Certificate></X509Data></KeyInfo></KeyDescriptor>` +
    `<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sts.example.test/post"/>` +
    `<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://sts.example.test/saml2?tenant=x"/>` +
    `${extra}</IDPSSODescriptor></EntityDescriptor>`
  );
}

describe("parseSamlIdpMetadata", () => {
  it("reads the entity ID, the redirect SSO URL and the signing certificates, skipping encryption keys", () => {
    const parsed = parseSamlIdpMetadata(idpMetadata([keys.certificate, keys.certificate]));
    expect(parsed).toEqual({
      ok: true,
      metadata: {
        entityId: "https://sts.example.test/tenant/",
        ssoUrl: "https://sts.example.test/saml2?tenant=x",
        certificates: [keys.certificate],
        sloUrl: null,
      },
    });
  });

  it("reads the HTTP-Redirect SingleLogoutService, ignoring a POST one (ADR-0581)", () => {
    const withSlo = idpMetadata(
      [keys.certificate],
      `<SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sts.example.test/slo-post"/>` +
        `<SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://sts.example.test/slo"/>`,
    ).replace(/(<SingleSignOnService)/, "$1");
    // SingleLogoutService precedes SingleSignOnService in the schema; the reader does not depend on order.
    const parsed = parseSamlIdpMetadata(withSlo);
    expect(parsed.ok && parsed.metadata.sloUrl).toBe("https://sts.example.test/slo");
  });

  it("refuses metadata without a redirect binding, without a signing certificate, or with a DTD", () => {
    const noRedirect = idpMetadata([keys.certificate]).replace(
      /<SingleSignOnService Binding="[^"]*HTTP-Redirect"[^>]*\/>/,
      "",
    );
    expect(parseSamlIdpMetadata(noRedirect).ok).toBe(false);
    expect(parseSamlIdpMetadata(idpMetadata([])).ok).toBe(false);
    expect(parseSamlIdpMetadata(`<!DOCTYPE x>${idpMetadata([keys.certificate])}`).ok).toBe(false);
    expect(parseSamlIdpMetadata("<Nope/>").ok).toBe(false);
  });

  it("refuses an aggregate with more than one entity", () => {
    const one = idpMetadata([keys.certificate]).replace(/^<\?xml[^>]*\?><!-- generated -->/, "");
    const two = `<EntitiesDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata">${one}${one}</EntitiesDescriptor>`;
    expect(parseSamlIdpMetadata(two)).toMatchObject({ ok: false });
  });
});

describe("parseSamlCertificate", () => {
  it("accepts base64 DER and PEM, and fingerprints the DER", () => {
    const der = parseSamlCertificate(keys.certificate, NOW);
    const pem = parseSamlCertificate(
      `-----BEGIN CERTIFICATE-----\n${keys.certificate}\n-----END CERTIFICATE-----`,
      NOW,
    );
    expect(der.ok && pem.ok && der.info.sha256Fingerprint === pem.info.sha256Fingerprint).toBe(
      true,
    );
    expect(der.ok && der.info.sha256Fingerprint).toMatch(/^([0-9a-f]{2}:){31}[0-9a-f]{2}$/);
  });

  it("refuses an expired certificate, a short key and junk", () => {
    const expired = createTestIdpKeys({
      notBefore: new Date("2020-01-01T00:00:00Z"),
      notAfter: new Date("2021-01-01T00:00:00Z"),
    });
    expect(parseSamlCertificate(expired.certificate, NOW)).toMatchObject({ ok: false });
    const short = createTestIdpKeys({ modulusLength: 1024 });
    expect(parseSamlCertificate(short.certificate, NOW)).toMatchObject({ ok: false });
    expect(parseSamlCertificate("not a certificate!", NOW)).toMatchObject({ ok: false });
  });
});

describe("the SP's own messages", () => {
  it("mints request IDs that are xs:IDs", () => {
    const id = newSamlRequestId();
    expect(id).toMatch(SAML_REQUEST_ID_RE);
    expect(newSamlRequestId()).not.toBe(id);
  });

  it("builds a redirect URL whose SAMLRequest inflates to the AuthnRequest, keeping the IdP's query", () => {
    const url = new URL(
      buildSamlRedirectUrl({
        requestId: "_" + "d".repeat(40),
        issueInstant: NOW,
        spEntityId: "https://app.example.test/api/auth/saml/metadata/t1",
        acsUrl: "https://app.example.test/api/auth/saml/acs/t1",
        idpSsoUrl: "https://sts.example.test/saml2?tenant=x",
        relayState: "_" + "d".repeat(40),
      }),
    );
    expect(url.searchParams.get("tenant")).toBe("x");
    expect(url.searchParams.get("RelayState")).toBe("_" + "d".repeat(40));
    const xml = inflateRawSync(
      Buffer.from(url.searchParams.get("SAMLRequest") ?? "", "base64"),
    ).toString("utf8");
    const tree = parseXml(xml);
    expect(tree.name).toBe("samlp:AuthnRequest");
    expect(tree.attributes.find((a) => a.name === "AssertionConsumerServiceURL")?.value).toBe(
      "https://app.example.test/api/auth/saml/acs/t1",
    );
    expect(tree.attributes.find((a) => a.name === "Destination")?.value).toBe(
      "https://sts.example.test/saml2?tenant=x",
    );
    expect(xml).toContain(
      "<saml:Issuer>https://app.example.test/api/auth/saml/metadata/t1</saml:Issuer>",
    );
  });

  it("publishes SP metadata an IdP can import, escaping what it carries", () => {
    const xml = buildSamlSpMetadata({
      entityId: "https://app.example.test/x?a=1&b=2",
      acsUrl: "https://app.example.test/acs",
    });
    expect(xml).toContain('entityID="https://app.example.test/x?a=1&amp;b=2"');
    expect(xml).toContain('WantAssertionsSigned="true"');
    const reread = parseSamlIdpMetadata(xml);
    // It is SP metadata, so the IdP reader refuses it — and does not throw.
    expect(reread.ok).toBe(false);
    // With no keys the metadata names no key, no ds namespace and no logout service.
    expect(xml).not.toContain("KeyDescriptor");
    expect(xml).not.toContain("SingleLogoutService");
  });

  it("publishes the SP's signing and encryption keys and its logout service when it holds keys (ADR-0581)", () => {
    const enc = createTestIdpKeys().certificate;
    const prev = createTestIdpKeys().certificate;
    const xml = buildSamlSpMetadata({
      entityId: "https://app.example.test/m/t1",
      acsUrl: "https://app.example.test/acs/t1",
      signingCertificate: keys.certificate,
      encryptionCertificates: [enc, prev],
      sloUrl: "https://app.example.test/slo/t1",
    });
    const tree = parseXml(xml);
    const sp = tree.children.find((c) => c.kind === "element");
    const kids =
      sp !== undefined && sp.kind === "element"
        ? sp.children
            .filter((c) => c.kind === "element")
            .map((c) => (c.kind === "element" ? c.name : ""))
        : [];
    // Schema order: KeyDescriptor*, SingleLogoutService*, NameIDFormat*, AssertionConsumerService+.
    expect(kids).toEqual([
      "md:KeyDescriptor",
      "md:KeyDescriptor",
      "md:KeyDescriptor",
      "md:SingleLogoutService",
      "md:NameIDFormat",
      "md:NameIDFormat",
      "md:AssertionConsumerService",
    ]);
    expect(xml).toContain('use="signing"');
    expect(xml.match(/use="encryption"/g)?.length).toBe(2);
    expect(xml).toContain(enc);
    expect(xml).toContain(prev);
    expect(xml).toContain(
      'Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://app.example.test/slo/t1"',
    );
    expect(xml).toContain("http://www.w3.org/2009/xmlenc11#aes256-gcm");
  });

  it("publishes no logout service without a signing key, even when a URL is given", () => {
    const xml = buildSamlSpMetadata({
      entityId: "https://app.example.test/m/t1",
      acsUrl: "https://app.example.test/acs/t1",
      encryptionCertificates: [keys.certificate],
      sloUrl: "https://app.example.test/slo/t1",
    });
    expect(xml).not.toContain("SingleLogoutService");
    expect(xml).toContain('use="encryption"');
  });
});
