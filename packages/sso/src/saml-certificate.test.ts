import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  X509Certificate,
} from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  encodeSelfSignedCertificate,
  generateSamlServiceProviderCredential,
} from "./saml-certificate.js";
import { parseSamlCertificate } from "./saml-messages.js";

const NOW = new Date("2026-12-23T12:00:00Z");

describe("the self-signed certificate encoder (ADR-0581)", () => {
  it("writes a certificate X509Certificate parses, self-signed, holding the key, with the asked validity", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const der = encodeSelfSignedCertificate({
      privateKey,
      publicKey,
      commonName: "CrossEngin SAML SP",
      notBefore: new Date("2026-01-01T00:00:00Z"),
      notAfter: new Date("2051-06-01T00:00:00Z"),
    });
    const cert = new X509Certificate(Buffer.from(der, "base64"));
    expect(cert.subject).toBe("CN=CrossEngin SAML SP");
    expect(cert.issuer).toBe(cert.subject);
    expect(cert.verify(publicKey)).toBe(true);
    expect(
      cert.publicKey
        .export({ type: "spki", format: "der" })
        .equals(publicKey.export({ type: "spki", format: "der" })),
    ).toBe(true);
    expect(new Date(cert.validFrom).toISOString()).toBe("2026-01-01T00:00:00.000Z");
    // Past 2049 the encoder switches to GeneralizedTime, which a UTCTime would get wrong by a century.
    expect(new Date(cert.validTo).toISOString()).toBe("2051-06-01T00:00:00.000Z");
  });

  it("gives every certificate a distinct positive serial", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const make = (): string =>
      new X509Certificate(
        Buffer.from(
          encodeSelfSignedCertificate({
            privateKey,
            publicKey,
            commonName: "x",
            notBefore: NOW,
            notAfter: new Date(NOW.getTime() + 86_400_000),
          }),
          "base64",
        ),
      ).serialNumber;
    const a = make();
    const b = make();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[4-7][0-9A-F]{31}$/);
  });

  it("generates a 3072-bit service-provider credential the SAML certificate reader accepts", () => {
    const c = generateSamlServiceProviderCredential({ commonName: "tenant sp", now: NOW });
    const parsed = parseSamlCertificate(c.certificate, NOW);
    expect(parsed.ok).toBe(true);
    const key = createPrivateKey(c.privateKeyPem);
    expect(key.asymmetricKeyDetails?.modulusLength).toBe(3072);
    expect(
      createPublicKey(key)
        .export({ type: "spki", format: "der" })
        .equals(
          new X509Certificate(Buffer.from(c.certificate, "base64")).publicKey.export({
            type: "spki",
            format: "der",
          }),
        ),
    ).toBe(true);
  });

  it("refuses an empty name and an inverted window", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect(() =>
      encodeSelfSignedCertificate({
        privateKey,
        publicKey,
        commonName: "",
        notBefore: NOW,
        notAfter: NOW,
      }),
    ).toThrow();
    expect(() =>
      encodeSelfSignedCertificate({
        privateKey,
        publicKey,
        commonName: "x",
        notBefore: NOW,
        notAfter: new Date(NOW.getTime() - 1),
      }),
    ).toThrow();
  });
});
