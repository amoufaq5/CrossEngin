import { createHash } from "node:crypto";
import { z } from "zod";
import {
  canonicalize,
  el,
  namespaceScopes,
  parseXml,
  serializeDocument,
  without,
  type XmlElement,
  type XmlNode,
} from "@crossengin/xml";
import { PayrollRefusal, type PayrollFilingInput, type PayrollPaymentFile } from "../contract.js";
import { GbRtiEmployerFactsSchema, gbRtiFpsDocument } from "./gb-rti-fps.js";

/**
 * The run's RTI Full Payment Submission inside its GovTalk envelope, with the IRmark HMRC checks
 * (ADR-0653). A document to download and nothing more: this build sends nothing to HMRC, holds no
 * Government Gateway credentials, and the envelope it produces carries none.
 *
 * **The envelope.** A `GovTalkMessage` (namespace `http://www.govtalk.gov.uk/CM/envelope`, envelope
 * version 2.0) whose header names the message class `HMRC-PAYE-RTI-FPS`, the `submit` function and
 * the test or live gateway, whose `GovTalkDetails` carry the employer's tax office number and
 * reference as keys and the software's channel routing, and whose `Body` is the FPS `IRenvelope`
 * {@link gbRtiFpsDocument} builds, with the IRmark added to its `IRheader`. `SenderDetails` — the
 * Government Gateway user and password — are left out: they are a secret of whoever submits, and the
 * IRmark covers only the `Body`, so adding them at submission (see {@link withSenderDetails}) does not
 * change it.
 *
 * **The IRmark**, as HMRC's *IRmark generation step by step guide for Gateway protocol services*
 * (v2.0) and *Generic IRmark specification* (v1.2) define it: take the `Body` element and everything
 * in it, give it every namespace declaration in scope from the `GovTalkMessage`, remove the
 * `IRheader`'s `IRmark` element (keeping the text around it), canonicalise with W3C Canonical XML 1.0
 * (inclusive, without comments), take the SHA-1 digest, and encode the 20 bytes in base 64 for the
 * `IRmark` element (28 characters) and in base 32 for a person to read (32 characters, upper case).
 * {@link computeIrmark} reproduces HMRC's own published example: its submission, its canonical
 * payload byte for byte, and its IRmark in both encodings (the test fixtures are those three files).
 *
 * The tree is the one representation (the `@crossengin/xml` rule): the envelope is built as a tree,
 * the IRmark is computed from the tree, and the document is serialised from the same tree, so the
 * bytes hashed and the bytes sent cannot differ by formatting.
 */
export const GB_RTI_FPS_GOVTALK_FORMAT = "rti_fps_govtalk";
export const GOVTALK_ENVELOPE_NAMESPACE = "http://www.govtalk.gov.uk/CM/envelope";
export const GB_RTI_FPS_MESSAGE_CLASS = "HMRC-PAYE-RTI-FPS";

/**
 * What the envelope needs beyond the FPS's own employer facts: the software's channel routing (the
 * HMRC vendor ID HMRC issues to the software's developer, and the product's name and version) and
 * which gateway the message is addressed to. Read from `payroll.employerFacts.GB.govTalk`; no
 * default, because a document addressed to the live gateway by default, or carrying a vendor ID
 * nobody was issued, would be wrong in a way nothing here could notice.
 */
export const GbGovTalkFactsSchema = z
  .object({
    vendorId: z.string().regex(/^\d{4}$/, "must be the four-digit HMRC vendor ID"),
    productName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,34}$/),
    productVersion: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,9}$/),
    /** True addresses HMRC's test gateway (`GatewayTest` 1), false the live one (0). */
    gatewayTest: z.boolean(),
  })
  .strict();
export type GbGovTalkFacts = z.infer<typeof GbGovTalkFactsSchema>;

export interface Irmark {
  /** The 28-character base 64 form the `IRmark` element carries. */
  readonly base64: string;
  /** The 32-character base 32 form shown to a person and printed on the return. */
  readonly base32: string;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base 32, upper case, with `=` padding when the input is not a multiple of five bytes. */
export function base32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  while (out.length % 8 !== 0) out += "=";
  return out;
}

function localName(qname: string): string {
  const i = qname.indexOf(":");
  return i < 0 ? qname : qname.slice(i + 1);
}

function childElement(node: XmlElement, local: string): XmlElement | null {
  for (const c of node.children) if (c.kind === "element" && localName(c.name) === local) return c;
  return null;
}

function refuse(message: string): never {
  throw new PayrollRefusal("payment_facts_invalid", message);
}

/** The envelope's `Body`, refusing a document that is not a GovTalk message. */
function bodyOf(document: XmlElement): XmlElement {
  const scope = namespaceScopes(document).get(document);
  const prefixIndex = document.name.indexOf(":");
  const prefix = prefixIndex < 0 ? "" : document.name.slice(0, prefixIndex);
  if (
    localName(document.name) !== "GovTalkMessage" ||
    scope?.get(prefix) !== GOVTALK_ENVELOPE_NAMESPACE
  ) {
    refuse("the document is not a GovTalk message");
  }
  const body = childElement(document, "Body");
  if (body === null) refuse("the GovTalk message has no Body");
  return body;
}

/**
 * The payload HMRC hashes: the `Body` with the `IRheader`'s `IRmark` removed, in Canonical XML 1.0
 * with the namespace declarations it inherits from the `GovTalkMessage` rendered on it.
 */
export function irmarkPayload(document: XmlElement): string {
  const body = bodyOf(document);
  const inherited = new Map(namespaceScopes(document).get(document) ?? []);
  inherited.delete("xml");
  const stripped = without(
    body,
    (node, parent) => localName(node.name) === "IRmark" && localName(parent.name) === "IRheader",
  );
  return canonicalize(stripped, "inclusive", inherited);
}

/** The IRmark of a GovTalk message, in both encodings. */
export function computeIrmark(document: XmlElement): Irmark {
  const digest = createHash("sha1").update(irmarkPayload(document), "utf8").digest();
  return { base64: digest.toString("base64"), base32: base32(digest) };
}

/**
 * The IRmark of a GovTalk message given as text, and the one it states: what a reader checking a
 * downloaded envelope asks, recomputed from the document rather than trusted from a header.
 */
export function checkIrmarkOfText(message: string): { computed: Irmark; stated: string | null } {
  const doc = parseXml(message);
  return { computed: computeIrmark(doc), stated: statedIrmark(doc) };
}

/** The IRmark a GovTalk message carries in its `IRheader`, or `null` when it carries none. */
export function statedIrmark(document: XmlElement): string | null {
  const header = childElement(
    childElement(bodyOf(document), "IRenvelope") ?? el("x", null),
    "IRheader",
  );
  const mark = header === null ? null : childElement(header, "IRmark");
  if (mark === null) return null;
  return mark.children.map((c) => (c.kind === "text" ? c.value : "")).join("");
}

/** The `IRheader` with an `IRmark` holding `value` placed before `Sender`, as the schema orders it. */
function withIrmark(header: XmlElement, value: string): XmlElement {
  const kids = header.children.filter(
    (c) => !(c.kind === "element" && localName(c.name) === "IRmark"),
  );
  const senderAt = kids.findIndex((c) => c.kind === "element" && localName(c.name) === "Sender");
  const mark = el("IRmark", { Type: "generic" }, value);
  if (senderAt < 0) return { ...header, children: [...kids, mark] };
  const before = kids[senderAt - 1];
  const indent: XmlNode[] = before?.kind === "text" ? [{ kind: "text", value: before.value }] : [];
  return {
    ...header,
    children: [...kids.slice(0, senderAt), mark, ...indent, ...kids.slice(senderAt)],
  };
}

function replaceIrHeader(irEnvelope: XmlElement, header: XmlElement): XmlElement {
  return {
    ...irEnvelope,
    children: irEnvelope.children.map((c) =>
      c.kind === "element" && localName(c.name) === "IRheader" ? header : c,
    ),
  };
}

export interface GovTalkEnvelopeInput {
  /** The FPS document as {@link gbRtiFpsDocument} returned it. */
  readonly fps: string;
  readonly taxOfficeNumber: string;
  readonly taxOfficeReference: string;
  readonly govTalk: GbGovTalkFacts;
}

/** The enveloped FPS and its IRmark. */
export function buildGovTalkFps(input: GovTalkEnvelopeInput): { document: string; irmark: Irmark } {
  const irEnvelope = parseXml(input.fps);
  const header = childElement(irEnvelope, "IRheader");
  if (localName(irEnvelope.name) !== "IRenvelope" || header === null) {
    throw new Error("the FPS document has no IRenvelope with an IRheader");
  }
  const g = input.govTalk;
  const envelope = (payload: XmlElement): XmlElement =>
    el(
      "GovTalkMessage",
      { xmlns: GOVTALK_ENVELOPE_NAMESPACE },
      el("EnvelopeVersion", null, "2.0"),
      el(
        "Header",
        null,
        el(
          "MessageDetails",
          null,
          el("Class", null, GB_RTI_FPS_MESSAGE_CLASS),
          el("Qualifier", null, "request"),
          el("Function", null, "submit"),
          el("CorrelationID", null),
          el("Transformation", null, "XML"),
          el("GatewayTest", null, g.gatewayTest ? "1" : "0"),
        ),
      ),
      el(
        "GovTalkDetails",
        null,
        el(
          "Keys",
          null,
          el("Key", { Type: "TaxOfficeNumber" }, input.taxOfficeNumber),
          el("Key", { Type: "TaxOfficeReference" }, input.taxOfficeReference),
        ),
        el(
          "ChannelRouting",
          null,
          el(
            "Channel",
            null,
            el("URI", null, g.vendorId),
            el("Product", null, g.productName),
            el("Version", null, g.productVersion),
          ),
        ),
      ),
      el("Body", null, payload),
    );
  // The IRmark is computed with the element in place and removed by the computation, so the value it
  // holds while hashing does not matter; it is then filled in.
  const draft = envelope(replaceIrHeader(irEnvelope, withIrmark(header, "")));
  const irmark = computeIrmark(draft);
  const final = envelope(replaceIrHeader(irEnvelope, withIrmark(header, irmark.base64)));
  return { document: serializeDocument(final), irmark };
}

/** The `rti_fps_govtalk` document: the run's FPS in its GovTalk envelope, with its IRmark. */
export function gbRtiFpsGovTalkDocument(input: PayrollFilingInput): PayrollPaymentFile {
  const fps = gbRtiFpsDocument(input);
  const govTalkRaw = (input.employerFacts as { govTalk?: unknown }).govTalk;
  if (govTalkRaw === undefined) {
    refuse(
      "set payroll.employerFacts.GB.govTalk: the HMRC vendor ID, the product name and version, and whether the test gateway is addressed",
    );
  }
  const govTalk = GbGovTalkFactsSchema.safeParse(govTalkRaw);
  if (!govTalk.success) {
    refuse(
      `payroll.employerFacts.GB.govTalk is invalid at: ${govTalk.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`,
    );
  }
  // The FPS already refused unreadable RTI employer facts, so this parse succeeds.
  const rti = GbRtiEmployerFactsSchema.parse((input.employerFacts as { rti?: unknown }).rti);
  const [officeNo, payeRef] = rti.payeReference.split("/") as [string, string];
  const { document, irmark } = buildGovTalkFps({
    fps: fps.content,
    taxOfficeNumber: officeNo,
    taxOfficeReference: payeRef,
    govTalk: govTalk.data,
  });
  return {
    format: GB_RTI_FPS_GOVTALK_FORMAT,
    fileName: fps.fileName.replace(/\.xml$/, "-govtalk.xml"),
    mediaType: "application/xml",
    content: document,
    irmark,
  };
}

// ---- submission seam -------------------------------------------------------------------------------

/**
 * A Government Gateway user's credentials, supplied for one submission and never stored. Nothing in
 * this build asks for them; the type exists so a submitter's shape is fixed before one is written.
 */
export interface GovTalkCredentials {
  readonly senderId: string;
  readonly password: string;
}

export interface GovTalkReply {
  readonly qualifier: "acknowledgement" | "response" | "error";
  readonly correlationId: string | null;
  /** The IRmark the receiver computed, in base 32, when it computed one. */
  readonly irmark: string | null;
  readonly errors: readonly { readonly code: string; readonly text: string }[];
}

/**
 * Where a GovTalk message is sent. The only implementation in this build is
 * {@link LocalGovTalkTransport}, which keeps the message in memory and answers as the gateway would
 * about the IRmark; there is no network transport, by decision (ADR-0653).
 */
export interface GovTalkTransport {
  send(message: string): Promise<GovTalkReply>;
}

/**
 * The message with `SenderDetails` (the credentials, `clear` method, `principal` role) added to its
 * header after `MessageDetails`. Outside the `Body`, so the IRmark is unchanged. The result holds a
 * password: it is handed to a transport and must not be stored or logged.
 */
export function withSenderDetails(message: string, credentials: GovTalkCredentials): string {
  if (credentials.senderId.trim() === "" || credentials.password === "") {
    refuse("a submission needs a sender ID and a password");
  }
  const doc = parseXml(message);
  bodyOf(doc);
  const header = childElement(doc, "Header");
  if (header === null) refuse("the GovTalk message has no Header");
  if (childElement(header, "SenderDetails") !== null) {
    refuse("the GovTalk message already carries sender details");
  }
  const sender = el(
    "SenderDetails",
    null,
    el(
      "IDAuthentication",
      null,
      el("SenderID", null, credentials.senderId),
      el(
        "Authentication",
        null,
        el("Method", null, "clear"),
        el("Role", null, "principal"),
        el("Value", null, credentials.password),
      ),
    ),
  );
  const at = header.children.findIndex(
    (c) => c.kind === "element" && localName(c.name) === "MessageDetails",
  );
  const kids = [...header.children];
  kids.splice(at + 1, 0, sender);
  const next: XmlElement = {
    ...doc,
    children: doc.children.map((c) => (c === header ? { ...header, children: kids } : c)),
  };
  return serializeDocument(next);
}

/**
 * Checks the message's own IRmark against one computed from it, adds the credentials and hands it to
 * the transport. A message whose IRmark is missing or does not match is refused before anything is
 * sent, because the gateway would reject it (error 2021 or 2022) and the rejection would arrive after
 * the credentials had been used.
 */
export async function submitGovTalkMessage(
  message: string,
  credentials: GovTalkCredentials,
  transport: GovTalkTransport,
): Promise<GovTalkReply> {
  const doc = parseXml(message);
  const stated = statedIrmark(doc);
  if (stated === null) refuse("the message carries no IRmark");
  if (stated !== computeIrmark(doc).base64) {
    refuse("the message's IRmark does not match its Body; build the document again");
  }
  return transport.send(withSenderDetails(message, credentials));
}

/**
 * A stand-in for the gateway that never leaves the process: it keeps each message it is given (with
 * the credentials replaced, so a test that inspects it holds no password), recomputes the IRmark as
 * HMRC does, and answers an acknowledgement with a correlation ID, or the gateway's IRmark errors
 * 2021 (incorrect) and 2022 (absent). It checks nothing else HMRC checks.
 */
export class LocalGovTalkTransport implements GovTalkTransport {
  readonly received: string[] = [];
  private next = 1;

  send(message: string): Promise<GovTalkReply> {
    const doc = parseXml(message);
    const header = childElement(doc, "Header");
    const redacted: XmlElement = {
      ...doc,
      children: doc.children.map((c) =>
        c === header && header !== null
          ? {
              ...header,
              children: header.children.filter(
                (h) => !(h.kind === "element" && localName(h.name) === "SenderDetails"),
              ),
            }
          : c,
      ),
    };
    this.received.push(serializeDocument(redacted));
    const stated = statedIrmark(doc);
    const computed = computeIrmark(doc);
    if (stated === null) {
      return Promise.resolve({
        qualifier: "error",
        correlationId: null,
        irmark: null,
        errors: [{ code: "2022", text: "IRmark not found" }],
      });
    }
    if (stated !== computed.base64) {
      return Promise.resolve({
        qualifier: "error",
        correlationId: null,
        irmark: computed.base32,
        errors: [{ code: "2021", text: "The supplied IRmark is incorrect" }],
      });
    }
    const id = `LOCAL${String(this.next++).padStart(11, "0")}`;
    return Promise.resolve({
      qualifier: "acknowledgement",
      correlationId: id,
      irmark: computed.base32,
      errors: [],
    });
  }
}
