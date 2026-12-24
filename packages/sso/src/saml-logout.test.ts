import { X509Certificate, sign } from "node:crypto";
import { inflateRawSync } from "node:zlib";

import { parseXml } from "@crossengin/xml";
import { describe, expect, it } from "vitest";

import {
  SAML_SIGALG_RSA_SHA512,
  SAML_STATUS_SUCCESS_URI,
  buildSamlLogoutRequestXml,
  buildSamlLogoutResponseXml,
  buildSignedRedirectUrl,
  readRedirectQuery,
  readSamlLogoutRequest,
  readSamlLogoutResponse,
  verifyRedirectSignature,
} from "./saml-logout.js";
import { createTestIdpKeys } from "./test-saml-idp.js";

const NOW = new Date("2026-12-23T12:00:00Z");
const IDP = "https://idp.example.test/saml";
const SP = "https://app.example.test/api/auth/saml/metadata/t1";
const SP_SLO = "https://app.example.test/api/auth/saml/slo/t1";
const IDP_SLO = "https://idp.example.test/slo?realm=x";
const REQ = `_${"a".repeat(40)}`;

const idp = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});
const other = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});
const idpCert = new X509Certificate(Buffer.from(idp.certificate, "base64"));

const expectations = {
  idpEntityId: IDP,
  destination: SP_SLO,
  now: NOW,
  clockSkewSeconds: 60,
  maxMessageAgeSeconds: 600,
};

function idpLogoutRequestUrl(
  overrides: Partial<Parameters<typeof buildSamlLogoutRequestXml>[0]> = {},
  key = idp.privateKey,
): string {
  const xml = buildSamlLogoutRequestXml({
    requestId: "_idp-lr-1",
    issueInstant: NOW,
    issuer: IDP,
    destination: SP_SLO,
    nameId: "u-1001",
    nameIdFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
    sessionIndex: "_sess1",
    ...overrides,
  });
  return buildSignedRedirectUrl({
    endpoint: SP_SLO,
    parameter: "SAMLRequest",
    xml,
    relayState: "rs-42",
    signingKey: key,
  });
}

const queryOf = (url: string): string => url.slice(url.indexOf("?") + 1);

describe("the SP's logout messages", () => {
  it("writes a signed LogoutRequest whose query verifies and whose XML names the subject and session", () => {
    const url = buildSignedRedirectUrl({
      endpoint: IDP_SLO,
      parameter: "SAMLRequest",
      xml: buildSamlLogoutRequestXml({
        requestId: REQ,
        issueInstant: NOW,
        issuer: SP,
        destination: IDP_SLO,
        nameId: "ada@example.test",
        nameIdFormat: null,
        sessionIndex: null,
      }),
      relayState: REQ,
      signingKey: idp.privateKey,
    });
    const parsed = new URL(url);
    expect(parsed.searchParams.get("realm")).toBe("x");
    expect(parsed.searchParams.get("RelayState")).toBe(REQ);
    const xml = inflateRawSync(
      Buffer.from(parsed.searchParams.get("SAMLRequest") ?? "", "base64"),
    ).toString("utf8");
    const tree = parseXml(xml);
    expect(tree.name).toBe("samlp:LogoutRequest");
    expect(xml).toContain("<saml:NameID>ada@example.test</saml:NameID>");
    expect(xml).not.toContain("SessionIndex");
    // The query the IdP receives verifies under the signing certificate — after the IdP's own query.
    const read = readRedirectQuery(queryOf(url).replace(/^realm=x&/, ""));
    expect(read.ok && verifyRedirectSignature(read.message, [idpCert]).ok).toBe(true);
  });

  it("writes a LogoutResponse with its InResponseTo and status", () => {
    const xml = buildSamlLogoutResponseXml({
      responseId: "_r1",
      issueInstant: NOW,
      issuer: SP,
      destination: IDP_SLO,
      inResponseTo: "_idp-lr-1",
      statusCode: SAML_STATUS_SUCCESS_URI,
    });
    expect(xml).toContain('InResponseTo="_idp-lr-1"');
    expect(xml).toContain(`Value="${SAML_STATUS_SUCCESS_URI}"`);
  });

  it("refuses a RelayState longer than the binding allows", () => {
    expect(() =>
      buildSignedRedirectUrl({
        endpoint: IDP_SLO,
        parameter: "SAMLRequest",
        xml: "<x/>",
        relayState: "r".repeat(81),
        signingKey: idp.privateKey,
      }),
    ).toThrow(/80 bytes/);
  });
});

describe("reading an identity provider's LogoutRequest", () => {
  it("verifies the binding signature over the octets as received and reads the subject", () => {
    const read = readRedirectQuery(queryOf(idpLogoutRequestUrl()));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.message.parameter).toBe("SAMLRequest");
    expect(read.message.relayState).toBe("rs-42");
    expect(verifyRedirectSignature(read.message, [idpCert])).toMatchObject({ ok: true });
    expect(readSamlLogoutRequest(read.message.xml, expectations)).toEqual({
      ok: true,
      id: "_idp-lr-1",
      nameId: "u-1001",
      nameIdFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
      sessionIndexes: ["_sess1"],
    });
  });

  it("verifies a signature computed over a differently percent-encoded query (lower-case hex)", () => {
    const query = queryOf(idpLogoutRequestUrl());
    // Re-encode the sender's way and re-sign: the verifier must use the octets as received.
    const lower =
      query.split("&Signature=")[0]?.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()) ?? "";
    const sig = sign("sha256", Buffer.from(lower, "utf8"), idp.privateKey).toString("base64");
    const read = readRedirectQuery(`${lower}&Signature=${encodeURIComponent(sig)}`);
    expect(read.ok && verifyRedirectSignature(read.message, [idpCert]).ok).toBe(true);
  });

  it("refuses an unsigned message, another key, a changed RelayState and an unknown algorithm", () => {
    const query = queryOf(idpLogoutRequestUrl());
    const unsigned = readRedirectQuery(query.split("&SigAlg=")[0] ?? "");
    expect(unsigned.ok && verifyRedirectSignature(unsigned.message, [idpCert])).toMatchObject({
      refusal: "signature_absent",
    });
    const foreign = readRedirectQuery(queryOf(idpLogoutRequestUrl({}, other.privateKey)));
    expect(foreign.ok && verifyRedirectSignature(foreign.message, [idpCert])).toMatchObject({
      refusal: "signature_invalid",
    });
    const relayed = readRedirectQuery(query.replace("RelayState=rs-42", "RelayState=rs-43"));
    expect(relayed.ok && verifyRedirectSignature(relayed.message, [idpCert])).toMatchObject({
      refusal: "signature_invalid",
    });
    const sha1 = readRedirectQuery(
      query.replace(
        /SigAlg=[^&]+/,
        `SigAlg=${encodeURIComponent("http://www.w3.org/2000/09/xmldsig#rsa-sha1")}`,
      ),
    );
    expect(sha1.ok && verifyRedirectSignature(sha1.message, [idpCert])).toMatchObject({
      refusal: "signature_algorithm_refused",
    });
  });

  it("accepts RSA-SHA512", () => {
    const xml = buildSamlLogoutRequestXml({
      requestId: "_x",
      issueInstant: NOW,
      issuer: IDP,
      destination: SP_SLO,
      nameId: "n",
      nameIdFormat: null,
      sessionIndex: null,
    });
    const url = buildSignedRedirectUrl({
      endpoint: SP_SLO,
      parameter: "SAMLRequest",
      xml,
      relayState: null,
      signingKey: idp.privateKey,
      sigAlg: SAML_SIGALG_RSA_SHA512,
    });
    const read = readRedirectQuery(queryOf(url));
    expect(read.ok && verifyRedirectSignature(read.message, [idpCert]).ok).toBe(true);
  });

  it("refuses a repeated parameter, both message kinds at once, and junk", () => {
    const query = queryOf(idpLogoutRequestUrl());
    expect(readRedirectQuery(`${query}&RelayState=again`)).toMatchObject({
      refusal: "query_malformed",
    });
    expect(readRedirectQuery(`${query}&SAMLResponse=abc`)).toMatchObject({
      refusal: "query_malformed",
    });
    expect(readRedirectQuery("SAMLRequest=%%%")).toMatchObject({ refusal: "query_malformed" });
    expect(readRedirectQuery("SAMLRequest=bm90IGRlZmxhdGVk")).toMatchObject({
      refusal: "query_malformed",
    });
  });

  it("refuses a request for another destination, from another issuer, stale, expired or naming no one", () => {
    const xml = (o: Partial<Parameters<typeof buildSamlLogoutRequestXml>[0]>): string =>
      buildSamlLogoutRequestXml({
        requestId: "_r",
        issueInstant: NOW,
        issuer: IDP,
        destination: SP_SLO,
        nameId: "u",
        nameIdFormat: null,
        sessionIndex: null,
        ...o,
      });
    expect(
      readSamlLogoutRequest(
        xml({ destination: "https://app.example.test/api/auth/saml/slo/t2" }),
        expectations,
      ),
    ).toMatchObject({
      refusal: "destination_mismatch",
    });
    expect(
      readSamlLogoutRequest(xml({ issuer: "https://evil.example" }), expectations),
    ).toMatchObject({ refusal: "issuer_mismatch" });
    expect(
      readSamlLogoutRequest(
        xml({ issueInstant: new Date(NOW.getTime() - 3_600_000) }),
        expectations,
      ),
    ).toMatchObject({
      refusal: "message_too_old",
    });
    expect(
      readSamlLogoutRequest(
        xml({
          issueInstant: new Date(NOW.getTime() - 300_000),
          notOnOrAfter: new Date(NOW.getTime() - 120_000),
        }),
        expectations,
      ),
    ).toMatchObject({ refusal: "expired" });
    expect(
      readSamlLogoutRequest(xml({}).replace("<saml:NameID>u</saml:NameID>", ""), expectations),
    ).toMatchObject({ refusal: "name_id_absent" });
    expect(
      readSamlLogoutRequest(
        xml({}).replace("<saml:NameID>u</saml:NameID>", "<saml:EncryptedID/>"),
        expectations,
      ),
    ).toMatchObject({ refusal: "name_id_encrypted" });
    expect(
      readSamlLogoutRequest(
        xml({}).replace(
          "</saml:Issuer>",
          '</saml:Issuer><ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/>',
        ),
        expectations,
      ),
    ).toMatchObject({ refusal: "embedded_signature" });
    expect(readSamlLogoutRequest("<!DOCTYPE x><x/>", expectations)).toMatchObject({
      refusal: "message_malformed",
    });
  });
});

describe("reading an identity provider's LogoutResponse", () => {
  const response = (statusCode = SAML_STATUS_SUCCESS_URI, inResponseTo = REQ): string =>
    buildSamlLogoutResponseXml({
      responseId: "_lr",
      issueInstant: NOW,
      issuer: IDP,
      destination: SP_SLO,
      inResponseTo,
      statusCode,
    });
  const pattern = /^_[0-9a-f]{40}$/;

  it("reads the status and the request it answers", () => {
    expect(
      readSamlLogoutResponse(response(), { ...expectations, inResponseToPattern: pattern }),
    ).toMatchObject({
      ok: true,
      inResponseTo: REQ,
      success: true,
    });
    expect(
      readSamlLogoutResponse(response("urn:oasis:names:tc:SAML:2.0:status:Responder"), {
        ...expectations,
        inResponseToPattern: pattern,
      }),
    ).toMatchObject({ ok: true, success: false });
  });

  it("refuses an answer to a request this SP does not write", () => {
    expect(
      readSamlLogoutResponse(response(SAML_STATUS_SUCCESS_URI, "_other"), {
        ...expectations,
        inResponseToPattern: pattern,
      }),
    ).toMatchObject({
      refusal: "in_response_to_invalid",
    });
  });
});

describe("interop: logout messages signed by an independent implementation", () => {
  it("verifies and reads a LogoutRequest and a LogoutResponse from a Python identity provider", async () => {
    const { readFileSync } = await import("node:fs");
    const fixture = JSON.parse(
      readFileSync(new URL("./saml-fixtures/python-logout.json", import.meta.url), "utf8"),
    ) as {
      now: string;
      idpEntityId: string;
      sloUrl: string;
      idpCertificate: string;
      logoutRequestQuery: string;
      logoutResponseQuery: string;
    };
    const cert = new X509Certificate(Buffer.from(fixture.idpCertificate, "base64"));
    const exp = {
      idpEntityId: fixture.idpEntityId,
      destination: fixture.sloUrl,
      now: new Date(fixture.now),
      clockSkewSeconds: 60,
      maxMessageAgeSeconds: 600,
    };
    const request = readRedirectQuery(fixture.logoutRequestQuery);
    expect(request.ok).toBe(true);
    if (!request.ok) return;
    expect(request.message.relayState).toBe("py-relay");
    expect(verifyRedirectSignature(request.message, [cert])).toMatchObject({ ok: true });
    expect(readSamlLogoutRequest(request.message.xml, exp)).toMatchObject({
      ok: true,
      nameId: "py-user-1",
      sessionIndexes: ["_py_sess"],
    });
    const response = readRedirectQuery(fixture.logoutResponseQuery);
    expect(response.ok && verifyRedirectSignature(response.message, [cert]).ok).toBe(true);
    if (!response.ok) return;
    expect(
      readSamlLogoutResponse(response.message.xml, {
        ...exp,
        inResponseToPattern: /^_[0-9a-f]{40}$/,
      }),
    ).toMatchObject({
      ok: true,
      success: true,
    });
  });
});
