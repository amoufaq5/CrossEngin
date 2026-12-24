import { randomBytes } from "node:crypto";

import {
  formatFromHeader,
  sanitizeEmailHeaders,
  usableReplyTo,
  type ComposedEmail,
} from "./email-ses.js";

/*
 * An RFC 5322 / MIME message for the SMTP provider (ADR-0605). The HTTP providers take structured
 * fields and compose the message themselves; SMTP takes the bytes, so we compose them here.
 *
 * Every body part is base64 in UTF-8, wrapped at 76 characters. That costs a third in size and buys
 * three properties at once: no line can exceed RFC 5322's 998-character limit, no body line can begin
 * with a dot or look like a header, and a non-ASCII body (an Arabic notice) needs no 8BITMIME. The
 * subject is RFC 2047-encoded when it is not ASCII. An extra header is kept only through
 * `sanitizeEmailHeaders` and only when its value is ASCII, because an encoded word is not legal in
 * every header and `List-Unsubscribe` must stay a literal URL.
 */

export function encodeHeaderWord(value: string): string {
  /* eslint-disable-next-line no-control-regex -- a header value must not carry control characters */
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ");
  if (/^[\u0020-\u007e]*$/.test(clean)) return clean;
  const words: string[] = [];
  let chunk = "";
  for (const ch of clean) {
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) {
      words.push(chunk);
      chunk = ch;
    } else {
      chunk += ch;
    }
  }
  if (chunk.length > 0) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}

export function base64Lines(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join("\r\n");
}

export function rfc5322Date(now: Date): string {
  return now.toUTCString().replace("GMT", "+0000");
}

export interface MimeMessageInput {
  readonly composed: ComposedEmail;
  readonly fromAddress: string;
  readonly defaultFromName: string | null;
  readonly to: string;
  readonly now: Date;
  /** The domain part of Message-ID; the sender's own domain by default. */
  readonly messageIdDomain?: string;
  /** Injected for tests so the boundary and id are stable. */
  readonly random?: (bytes: number) => Buffer;
  /** Our own correlation headers, which come back on a bounce message. */
  readonly correlation?: Readonly<Record<string, string>>;
}

export interface MimeMessage {
  readonly message: string;
  readonly messageId: string;
}

export function buildMimeMessage(input: MimeMessageInput): MimeMessage {
  const random = input.random ?? ((n: number): Buffer => randomBytes(n));
  const domain =
    input.messageIdDomain ?? input.fromAddress.slice(input.fromAddress.lastIndexOf("@") + 1);
  const messageId = `<${random(12).toString("hex")}@${domain}>`;
  const fromName = input.composed.fromName ?? input.defaultFromName;
  const headers: string[] = [
    `From: ${formatFromHeader(fromName, input.fromAddress)}`,
    `To: ${input.to}`,
    `Subject: ${encodeHeaderWord(input.composed.subject)}`,
    `Date: ${rfc5322Date(input.now)}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
  ];
  const replyTo = usableReplyTo(input.composed.replyTo);
  if (replyTo !== null) headers.push(`Reply-To: ${replyTo}`);
  for (const [name, value] of Object.entries(input.correlation ?? {})) {
    if (/^[A-Za-z0-9-]{1,64}$/.test(name) && /^[\u0020-\u007e]{1,200}$/.test(value))
      headers.push(`${name}: ${value}`);
  }
  for (const h of sanitizeEmailHeaders(input.composed.headers)) {
    if (/^[\u0020-\u007e]+$/.test(h.value)) headers.push(`${h.name}: ${h.value}`);
  }

  const textPart = [
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(input.composed.textBody),
  ];
  let body: string[];
  if (input.composed.htmlBody === undefined) {
    body = textPart;
  } else {
    const boundary = `=_ce_${random(12).toString("hex")}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    body = [
      "This is a multi-part message in MIME format.",
      `--${boundary}`,
      ...textPart,
      `--${boundary}`,
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      base64Lines(input.composed.htmlBody),
      `--${boundary}--`,
      "",
    ];
    return { message: [...headers, "", ...body].join("\r\n"), messageId };
  }
  // Single-part: the text part's own headers become the message's.
  const [contentType, encoding, , content] = body;
  return {
    message: [...headers, contentType, encoding, "", content, ""].join("\r\n"),
    messageId,
  };
}
