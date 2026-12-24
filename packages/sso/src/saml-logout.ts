import {
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
  type X509Certificate,
} from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import { canonicalize, el } from "@crossengin/xml";

import { samlCertificateKeyRefusal, strictBase64 } from "./saml-signature.js";
import {
  SAML_NS,
  SamlXmlRefused,
  attribute,
  childrenNamed,
  isElement,
  onlyChild,
  parseSamlDocument,
  simpleText,
  type SamlDocument,
} from "./saml-xml.js";

/**
 * SAML 2.0 Single Logout over the HTTP-Redirect binding (ADR-0581): the `LogoutRequest` and
 * `LogoutResponse` this service provider writes and signs, and the ones an identity provider sends it.
 *
 * The HTTP-Redirect binding signs the **query string**, not the XML (SAML Bindings §3.4.4.1): the
 * octets `SAMLRequest=…&RelayState=…&SigAlg=…` (or `SAMLResponse=…`) as URL-encoded, signed with the
 * key `SigAlg` names, the signature base64 in a fourth parameter. Two consequences decide how a
 * received message is read:
 *
 * - the signed octets are the parameters **exactly as received** — re-encoding a decoded value would
 *   produce different bytes whenever the sender's percent-encoding differs from ours (lower-case hex,
 *   which characters it escapes), so verification reads the raw query;
 * - the XML inside carries no signature of its own (one would be a second, conflicting claim, and is
 *   refused), so every fact the binding does not sign — the `Destination` in particular, because the
 *   URL the browser was sent to is not in the signed octets — is checked against the expected value.
 *
 * An incoming message must be signed: an unsigned `LogoutRequest` would let anyone end any person's
 * sessions by naming them, and an unsigned `LogoutResponse` is not evidence the identity provider
 * signed the person out. RSA-SHA256 and RSA-SHA512 only, as for assertions, against the configured
 * certificates only.
 */

export const SAML_SIGALG_RSA_SHA256 = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
export const SAML_SIGALG_RSA_SHA512 = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512";

const SIGALG_HASH: Readonly<Record<string, "sha256" | "sha512">> = Object.freeze({
  [SAML_SIGALG_RSA_SHA256]: "sha256",
  [SAML_SIGALG_RSA_SHA512]: "sha512",
});

export const SAML_STATUS_SUCCESS_URI = "urn:oasis:names:tc:SAML:2.0:status:Success";
export const SAML_STATUS_REQUESTER_URI = "urn:oasis:names:tc:SAML:2.0:status:Requester";
export const SAML_STATUS_RESPONDER_URI = "urn:oasis:names:tc:SAML:2.0:status:Responder";

/** The largest inflated message read. A logout message is well under 4 KiB. */
export const SAML_LOGOUT_MAX_INFLATED_BYTES = 64 * 1024;
/** SAML Bindings §3.4.3: `RelayState` must not exceed 80 bytes. */
export const SAML_RELAY_STATE_MAX_BYTES = 80;

export const SAML_LOGOUT_REFUSALS = [
  "query_malformed",
  "signature_absent",
  "signature_algorithm_refused",
  "signature_invalid",
  "no_usable_certificate",
  "message_malformed",
  "not_a_logout_message",
  "version_unsupported",
  "issuer_mismatch",
  "destination_mismatch",
  "not_yet_valid",
  "expired",
  "message_too_old",
  "name_id_absent",
  "name_id_encrypted",
  "embedded_signature",
  "in_response_to_invalid",
] as const;
export type SamlLogoutRefusal = (typeof SAML_LOGOUT_REFUSALS)[number];

type Refused = { readonly ok: false; readonly refusal: SamlLogoutRefusal; readonly detail: string };
const no = (refusal: SamlLogoutRefusal, detail: string): Refused => ({
  ok: false,
  refusal,
  detail,
});

// ---- writing ---------------------------------------------------------------------------------------

export interface SamlLogoutRequestInput {
  readonly requestId: string;
  readonly issueInstant: Date;
  /** The entity ID of the party writing the message: this SP, or (in tests) an identity provider. */
  readonly issuer: string;
  /** The receiving party's SingleLogoutService location — the message's `Destination`. */
  readonly destination: string;
  readonly nameId: string;
  readonly nameIdFormat: string | null;
  readonly sessionIndex: string | null;
  /** When the request stops being valid; ten minutes after issue when absent. */
  readonly notOnOrAfter?: Date;
}

export function buildSamlLogoutRequestXml(input: SamlLogoutRequestInput): string {
  const until = input.notOnOrAfter ?? new Date(input.issueInstant.getTime() + 600_000);
  const tree = el(
    "samlp:LogoutRequest",
    {
      "xmlns:samlp": SAML_NS.protocol,
      "xmlns:saml": SAML_NS.assertion,
      ID: input.requestId,
      Version: "2.0",
      IssueInstant: input.issueInstant.toISOString(),
      Destination: input.destination,
      NotOnOrAfter: until.toISOString(),
    },
    el("saml:Issuer", null, input.issuer),
    el(
      "saml:NameID",
      input.nameIdFormat === null ? null : { Format: input.nameIdFormat },
      input.nameId,
    ),
    input.sessionIndex === null ? null : el("samlp:SessionIndex", null, input.sessionIndex),
  );
  return canonicalize(tree, "inclusive");
}

export interface SamlLogoutResponseInput {
  readonly responseId: string;
  readonly issueInstant: Date;
  readonly issuer: string;
  readonly destination: string;
  readonly inResponseTo: string;
  readonly statusCode: string;
}

export function buildSamlLogoutResponseXml(input: SamlLogoutResponseInput): string {
  const tree = el(
    "samlp:LogoutResponse",
    {
      "xmlns:samlp": SAML_NS.protocol,
      "xmlns:saml": SAML_NS.assertion,
      ID: input.responseId,
      Version: "2.0",
      IssueInstant: input.issueInstant.toISOString(),
      Destination: input.destination,
      InResponseTo: input.inResponseTo,
    },
    el("saml:Issuer", null, input.issuer),
    el("samlp:Status", null, el("samlp:StatusCode", { Value: input.statusCode })),
  );
  return canonicalize(tree, "inclusive");
}

/**
 * The URL that carries `xml` to `endpoint` by the HTTP-Redirect binding, signed: deflated, base64,
 * URL-encoded, with `RelayState` (when given) and `SigAlg` in the order the binding signs them, then
 * `Signature`. An endpoint that already carries query parameters keeps them, ahead of the message.
 */
export function buildSignedRedirectUrl(input: {
  readonly endpoint: string;
  readonly parameter: "SAMLRequest" | "SAMLResponse";
  readonly xml: string;
  readonly relayState: string | null;
  readonly signingKey: KeyObject;
  readonly sigAlg?: typeof SAML_SIGALG_RSA_SHA256 | typeof SAML_SIGALG_RSA_SHA512;
}): string {
  if (
    input.relayState !== null &&
    Buffer.byteLength(input.relayState, "utf8") > SAML_RELAY_STATE_MAX_BYTES
  ) {
    throw new Error(`RelayState must not exceed ${SAML_RELAY_STATE_MAX_BYTES.toString()} bytes`);
  }
  const sigAlg = input.sigAlg ?? SAML_SIGALG_RSA_SHA256;
  const parts = [
    `${input.parameter}=${encodeURIComponent(deflateRawSync(Buffer.from(input.xml, "utf8")).toString("base64"))}`,
  ];
  if (input.relayState !== null) parts.push(`RelayState=${encodeURIComponent(input.relayState)}`);
  parts.push(`SigAlg=${encodeURIComponent(sigAlg)}`);
  const signed = parts.join("&");
  const signature = cryptoSign(
    SIGALG_HASH[sigAlg] ?? "sha256",
    Buffer.from(signed, "utf8"),
    input.signingKey,
  ).toString("base64");
  const query = `${signed}&Signature=${encodeURIComponent(signature)}`;
  return input.endpoint.includes("?") ? `${input.endpoint}&${query}` : `${input.endpoint}?${query}`;
}

// ---- reading ---------------------------------------------------------------------------------------

export interface SamlRedirectMessage {
  readonly parameter: "SAMLRequest" | "SAMLResponse";
  /** The inflated XML. */
  readonly xml: string;
  readonly relayState: string | null;
  /** The URL-encoded octets the signature covers, exactly as received. */
  readonly signedOctets: string;
  readonly sigAlg: string | null;
  readonly signature: Buffer | null;
}

/** `application/x-www-form-urlencoded` decoding of one value: `+` is a space, then percent-decoding. */
function formDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

/**
 * Splits a raw query string into the binding's parameters, keeping each one's encoded form for the
 * signature. A repeated binding parameter is refused: which copy was signed and which is read would
 * otherwise be two different answers.
 */
export function readRedirectQuery(
  rawQuery: string,
): { readonly ok: true; readonly message: SamlRedirectMessage } | Refused {
  if (rawQuery.length > 32 * 1024)
    return no("query_malformed", "the query string is too long to be a logout message");
  const raw = new Map<string, string>();
  for (const piece of rawQuery.split("&")) {
    if (piece === "") continue;
    const eq = piece.indexOf("=");
    const key = formDecode(eq < 0 ? piece : piece.slice(0, eq));
    if (key === null)
      return no("query_malformed", "a query parameter name is not URL-encoded correctly");
    if (!["SAMLRequest", "SAMLResponse", "RelayState", "SigAlg", "Signature"].includes(key))
      continue;
    if (raw.has(key)) return no("query_malformed", `${key} appears more than once`);
    raw.set(key, eq < 0 ? "" : piece.slice(eq + 1));
  }
  const request = raw.get("SAMLRequest");
  const response = raw.get("SAMLResponse");
  if ((request === undefined) === (response === undefined)) {
    return no(
      "query_malformed",
      "a logout message carries exactly one of SAMLRequest and SAMLResponse",
    );
  }
  const parameter = request !== undefined ? "SAMLRequest" : "SAMLResponse";
  const encodedMessage = (request ?? response) as string;
  const decodedMessage = formDecode(encodedMessage);
  const deflated = decodedMessage === null ? null : strictBase64(decodedMessage);
  if (deflated === null) return no("query_malformed", `${parameter} is not base64`);
  let xml: string;
  try {
    const inflated = inflateRawSync(deflated, { maxOutputLength: SAML_LOGOUT_MAX_INFLATED_BYTES });
    xml = new TextDecoder("utf-8", { fatal: true }).decode(inflated);
  } catch {
    return no(
      "query_malformed",
      `${parameter} does not inflate to UTF-8 XML within ${(SAML_LOGOUT_MAX_INFLATED_BYTES / 1024).toString()} KiB`,
    );
  }
  const encodedRelay = raw.get("RelayState");
  const relayState = encodedRelay === undefined ? null : formDecode(encodedRelay);
  if (
    encodedRelay !== undefined &&
    (relayState === null || Buffer.byteLength(relayState, "utf8") > SAML_RELAY_STATE_MAX_BYTES)
  ) {
    return no("query_malformed", "RelayState is not URL-encoded correctly or exceeds 80 bytes");
  }
  const encodedSigAlg = raw.get("SigAlg");
  const encodedSignature = raw.get("Signature");
  const sigAlg = encodedSigAlg === undefined ? null : formDecode(encodedSigAlg);
  const signatureText = encodedSignature === undefined ? null : formDecode(encodedSignature);
  const signature = signatureText === null ? null : strictBase64(signatureText);
  if (encodedSignature !== undefined && signature === null)
    return no("query_malformed", "Signature is not base64");
  const signed = [`${parameter}=${encodedMessage}`];
  if (encodedRelay !== undefined) signed.push(`RelayState=${encodedRelay}`);
  if (encodedSigAlg !== undefined) signed.push(`SigAlg=${encodedSigAlg}`);
  return {
    ok: true,
    message: { parameter, xml, relayState, signedOctets: signed.join("&"), sigAlg, signature },
  };
}

/** Verifies the binding's signature over the received octets against the configured certificates. */
export function verifyRedirectSignature(
  message: SamlRedirectMessage,
  certificates: readonly X509Certificate[],
): { readonly ok: true; readonly certificateIndex: number } | Refused {
  if (message.signature === null || message.sigAlg === null) {
    return no(
      "signature_absent",
      "the logout message is not signed; an identity provider's logout messages must be",
    );
  }
  const hash = SIGALG_HASH[message.sigAlg];
  if (hash === undefined)
    return no(
      "signature_algorithm_refused",
      `SigAlg ${message.sigAlg} is not rsa-sha256 or rsa-sha512`,
    );
  const usable = certificates.filter((c) => samlCertificateKeyRefusal(c) === null);
  if (usable.length === 0)
    return no(
      "no_usable_certificate",
      "no configured certificate holds an RSA key of 2048 bits or more",
    );
  for (let i = 0; i < certificates.length; i++) {
    const cert = certificates[i];
    if (cert === undefined || !usable.includes(cert)) continue;
    let good: boolean;
    try {
      good = cryptoVerify(
        hash,
        Buffer.from(message.signedOctets, "utf8"),
        cert.publicKey,
        message.signature,
      );
    } catch {
      good = false;
    }
    if (good) return { ok: true, certificateIndex: i };
  }
  return no(
    "signature_invalid",
    "no configured certificate verifies the logout message's signature",
  );
}

export interface SamlLogoutExpectations {
  readonly idpEntityId: string;
  /** This tenant's SingleLogoutService URL, which the message's `Destination` must equal. */
  readonly destination: string;
  readonly now: Date;
  readonly clockSkewSeconds: number;
  readonly maxMessageAgeSeconds: number;
}

function instant(value: string | null): number | null {
  if (value === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const ID_RE = /^[A-Za-z_][\w.-]{0,255}$/;

function readCommon(
  doc: SamlDocument,
  local: "LogoutRequest" | "LogoutResponse",
  expected: SamlLogoutExpectations,
): { readonly id: string } | Refused {
  const root = doc.root;
  if (!isElement(doc, root, SAML_NS.protocol, local))
    return no("not_a_logout_message", `the message is not a samlp:${local}`);
  if (attribute(root, "Version") !== "2.0")
    return no("version_unsupported", "the message is not SAML 2.0");
  if (doc.elements.some((n) => isElement(doc, n, SAML_NS.dsig, "Signature"))) {
    return no(
      "embedded_signature",
      "a message sent by the HTTP-Redirect binding must not carry an XML signature",
    );
  }
  const id = attribute(root, "ID");
  if (id === null || !ID_RE.test(id))
    return no("message_malformed", "the message's ID is not an xs:ID");
  const issuer = onlyChild(doc, root, SAML_NS.assertion, "Issuer");
  const issuerText = issuer === null ? null : (simpleText(issuer)?.trim() ?? null);
  if (issuerText !== expected.idpEntityId)
    return no("issuer_mismatch", `the message was issued by ${issuerText ?? "(nobody)"}`);
  // The URL the browser was sent to is outside the signed octets, so the message must name it.
  if (attribute(root, "Destination") !== expected.destination) {
    return no(
      "destination_mismatch",
      `the message is addressed to ${attribute(root, "Destination") ?? "(nowhere)"}`,
    );
  }
  const issued = instant(attribute(root, "IssueInstant"));
  if (issued === null)
    return no("message_malformed", "the message's IssueInstant is not a UTC instant");
  const nowMs = expected.now.getTime();
  const skewMs = expected.clockSkewSeconds * 1000;
  if (issued > nowMs + skewMs) return no("not_yet_valid", "the message was issued in the future");
  if (nowMs - issued > expected.maxMessageAgeSeconds * 1000 + skewMs)
    return no("message_too_old", "the message was issued too long ago");
  return { id };
}

export interface SamlLogoutRequestRead {
  readonly ok: true;
  readonly id: string;
  readonly nameId: string;
  readonly nameIdFormat: string | null;
  readonly sessionIndexes: readonly string[];
}

/** Reads an identity provider's `LogoutRequest` (already inflated, its binding signature verified). */
export function readSamlLogoutRequest(
  xml: string,
  expected: SamlLogoutExpectations,
): SamlLogoutRequestRead | Refused {
  let doc: SamlDocument;
  try {
    doc = parseSamlDocument(xml);
  } catch (err) {
    if (err instanceof SamlXmlRefused) return no("message_malformed", err.detail);
    throw err;
  }
  try {
    const common = readCommon(doc, "LogoutRequest", expected);
    if ("ok" in common) return common;
    const root = doc.root;
    const until = attribute(root, "NotOnOrAfter");
    if (until !== null) {
      const ms = instant(until);
      if (ms === null)
        return no("message_malformed", "the request's NotOnOrAfter is not a UTC instant");
      if (expected.now.getTime() - expected.clockSkewSeconds * 1000 >= ms)
        return no("expired", "the logout request has expired");
    }
    if (childrenNamed(doc, root, SAML_NS.assertion, "EncryptedID").length > 0) {
      return no("name_id_encrypted", "an encrypted NameID in a logout request is not accepted");
    }
    const nameIdEl = onlyChild(doc, root, SAML_NS.assertion, "NameID");
    const nameId = nameIdEl === null ? null : (simpleText(nameIdEl)?.trim() ?? null);
    if (nameIdEl === null || nameId === null || nameId === "" || nameId.length > 1024) {
      return no("name_id_absent", "the logout request names no subject");
    }
    const sessionIndexes = childrenNamed(doc, root, SAML_NS.protocol, "SessionIndex")
      .map((s) => simpleText(s)?.trim() ?? "")
      .filter((s) => s !== "");
    return {
      ok: true,
      id: common.id,
      nameId,
      nameIdFormat: attribute(nameIdEl, "Format"),
      sessionIndexes,
    };
  } catch (err) {
    if (err instanceof SamlXmlRefused) return no("message_malformed", err.detail);
    throw err;
  }
}

export interface SamlLogoutResponseRead {
  readonly ok: true;
  readonly id: string;
  readonly inResponseTo: string;
  readonly statusCode: string;
  readonly success: boolean;
}

/** Reads an identity provider's `LogoutResponse` (already inflated, its binding signature verified). */
export function readSamlLogoutResponse(
  xml: string,
  expected: SamlLogoutExpectations & { readonly inResponseToPattern: RegExp },
): SamlLogoutResponseRead | Refused {
  let doc: SamlDocument;
  try {
    doc = parseSamlDocument(xml);
  } catch (err) {
    if (err instanceof SamlXmlRefused) return no("message_malformed", err.detail);
    throw err;
  }
  try {
    const common = readCommon(doc, "LogoutResponse", expected);
    if ("ok" in common) return common;
    const root = doc.root;
    const inResponseTo = attribute(root, "InResponseTo");
    if (inResponseTo === null || !expected.inResponseToPattern.test(inResponseTo)) {
      return no(
        "in_response_to_invalid",
        "the logout response does not answer a request this service provider writes",
      );
    }
    const status = onlyChild(doc, root, SAML_NS.protocol, "Status");
    const code = status === null ? null : onlyChild(doc, status, SAML_NS.protocol, "StatusCode");
    const value = code === null ? null : attribute(code, "Value");
    if (value === null) return no("message_malformed", "the logout response carries no status");
    return {
      ok: true,
      id: common.id,
      inResponseTo,
      statusCode: value,
      success: value === SAML_STATUS_SUCCESS_URI,
    };
  } catch (err) {
    if (err instanceof SamlXmlRefused) return no("message_malformed", err.detail);
    throw err;
  }
}
