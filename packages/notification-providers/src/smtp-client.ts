import { isIP, connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";

/*
 * A minimal SMTP submission client over `node:net` / `node:tls` (ADR-0605), for the `smtp_relay`
 * email provider. Zero dependencies, one message per connection, and only the parts of RFC 5321 a
 * submission needs:
 *
 *   greeting → EHLO → [STARTTLS → EHLO] → [AUTH PLAIN | AUTH LOGIN] → MAIL FROM → RCPT TO → DATA →
 *   the dot-stuffed message → QUIT
 *
 * Three rules carry the security weight, and each is enforced here rather than left to the caller:
 *
 *   1. **No credentials in cleartext, ever.** `AUTH` is refused on a connection that is not TLS,
 *      whatever `security` says; a relay that wants a password must be reached over TLS.
 *   2. **No silent downgrade.** `security: "starttls"` against a server that does not advertise
 *      STARTTLS is a refusal, not a plaintext send — an active attacker strips that capability first.
 *   3. **No command injection.** Every value that reaches a command line (the envelope addresses, the
 *      EHLO name) is refused when it holds CR, LF or angle brackets, and the message body is
 *      dot-stuffed with its line endings normalised to CRLF, so a body line of `.` cannot end DATA.
 *
 * A transport failure (refused connection, TLS verification failure, a socket that closes) throws,
 * like every HTTP provider's `fetch` failure: there is no server verdict to classify, and the drain
 * records `failed` / `sender_threw` and retries.
 */

export const SMTP_SECURITY_MODES = ["starttls", "tls", "none"] as const;
export type SmtpSecurity = (typeof SMTP_SECURITY_MODES)[number];

export const SMTP_STAGES = [
  "greeting",
  "ehlo",
  "starttls",
  "auth",
  "mail",
  "rcpt",
  "data",
  "message",
] as const;
export type SmtpStage = (typeof SMTP_STAGES)[number];

/** A reply line longer than this, or a reply with more lines, is a server we do not trust to parse. */
export const MAX_SMTP_REPLY_LINE_BYTES = 8192;
export const MAX_SMTP_REPLY_LINES = 128;

export interface SmtpReply {
  readonly code: number;
  /** RFC 3463 enhanced status code (`5.1.1`) when the server sent one, else null. */
  readonly enhanced: string | null;
  readonly lines: readonly string[];
}

export interface SmtpClientOptions {
  readonly host: string;
  readonly port: number;
  readonly security: SmtpSecurity;
  readonly username?: string;
  readonly password?: string;
  /** The name sent in EHLO. */
  readonly heloName: string;
  readonly connectTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  /** Our own ceiling on a message, checked before DATA; the server's SIZE is checked too. */
  readonly maxMessageBytes: number;
  /** Extra TLS options — a private CA for an internal relay. Verification is never turned off here. */
  readonly tls?: Pick<ConnectionOptions, "ca" | "servername">;
  /** Injected for tests; defaults to `node:net` / `node:tls`. */
  readonly connector?: SmtpConnector;
}

export interface SmtpConnector {
  plain(host: string, port: number): Socket;
  tls(options: ConnectionOptions): TLSSocket;
}

const DEFAULT_CONNECTOR: SmtpConnector = {
  plain: (host, port) => netConnect({ host, port }),
  tls: (options) => tlsConnect(options),
};

export interface SmtpEnvelope {
  readonly from: string;
  readonly to: string;
  /** The full RFC 5322 message, headers and body. Line endings are normalised to CRLF here. */
  readonly message: string;
}

export type SmtpSendOutcome =
  | { readonly ok: true; readonly reply: SmtpReply; readonly bytes: number }
  | {
      readonly ok: false;
      readonly stage: SmtpStage;
      /** The server's reply, or null when the refusal is ours (no STARTTLS, too large, no AUTH). */
      readonly reply: SmtpReply | null;
      readonly reason: string;
      readonly bytes: number;
    };

// eslint-disable-next-line no-control-regex -- a NUL in an SMTP command value is what this refuses
const UNSAFE_COMMAND_VALUE = /[\r\n<>\u0000]/;

export function isSafeSmtpValue(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 320 &&
    !UNSAFE_COMMAND_VALUE.test(value) &&
    !/\s/.test(value)
  );
}

/**
 * Normalises every line ending to CRLF and doubles a leading dot (RFC 5321 §4.5.2), then appends the
 * terminator. A bare CR is treated as a line ending too, so it cannot smuggle a line past the stuffing.
 */
export function dotStuff(message: string): string {
  const lines = message.replace(/\r\n|\r|\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => (l.startsWith(".") ? `.${l}` : l)).join("\r\n") + "\r\n.\r\n";
}

export function parseSmtpReplyLine(
  line: string,
): { code: number; last: boolean; text: string } | null {
  const m = /^([2-5][0-9][0-9])([ -]?)(.*)$/.exec(line);
  if (m === null) return null;
  return { code: Number(m[1]), last: m[2] !== "-", text: m[3] ?? "" };
}

function enhancedOf(code: number, text: string): string | null {
  const m = /^([245])\.([0-9]{1,3})\.([0-9]{1,3})\b/.exec(text);
  if (m === null || m[1] !== String(code).charAt(0)) return null;
  return `${m[1]}.${m[2] ?? ""}.${m[3] ?? ""}`;
}

/** The capabilities an EHLO reply advertises, keyword upper-cased, arguments kept. */
export function parseEhloCapabilities(reply: SmtpReply): ReadonlyMap<string, string> {
  const caps = new Map<string, string>();
  for (const line of reply.lines.slice(1)) {
    const [keyword, ...rest] = line.trim().split(/\s+/);
    if (keyword !== undefined && keyword.length > 0)
      caps.set(keyword.toUpperCase(), rest.join(" "));
  }
  return caps;
}

class ReplyReader {
  private buffer = "";
  private lines: string[] = [];
  private waiting: { resolve: (r: SmtpReply) => void; reject: (e: Error) => void } | null = null;
  private ready: SmtpReply[] = [];
  private failure: Error | null = null;
  private socket: Socket | null = null;
  private readonly onData = (chunk: Buffer): void => this.feed(chunk.toString("latin1"));
  private readonly onError = (err: Error): void => this.fail(err);
  private readonly onClose = (): void => this.fail(new Error("SMTP connection closed"));

  attach(socket: Socket): void {
    this.detach();
    this.socket = socket;
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  detach(): void {
    if (this.socket === null) return;
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onError);
    this.socket.off("close", this.onClose);
    this.socket = null;
  }

  next(timeoutMs: number): Promise<SmtpReply> {
    const queued = this.ready.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.failure !== null) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(new Error(`SMTP server did not reply within ${timeoutMs.toString()}ms`));
      }, timeoutMs);
      this.waiting = {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
    });
  }

  private feed(text: string): void {
    this.buffer += text;
    let at = this.buffer.indexOf("\r\n");
    while (at !== -1) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 2);
      this.line(line);
      if (this.failure !== null) return;
      at = this.buffer.indexOf("\r\n");
    }
    if (this.buffer.length > MAX_SMTP_REPLY_LINE_BYTES) {
      this.fail(new Error("SMTP reply line exceeds the length limit"));
    }
  }

  private line(line: string): void {
    const parsed = parseSmtpReplyLine(line);
    if (parsed === null) {
      this.fail(new Error("SMTP server sent a line that is not a reply"));
      return;
    }
    this.lines.push(parsed.text);
    if (this.lines.length > MAX_SMTP_REPLY_LINES) {
      this.fail(new Error("SMTP reply has too many lines"));
      return;
    }
    if (!parsed.last) return;
    const reply: SmtpReply = {
      code: parsed.code,
      enhanced: enhancedOf(parsed.code, this.lines[this.lines.length - 1] ?? ""),
      lines: this.lines,
    };
    this.lines = [];
    if (this.waiting !== null) {
      const w = this.waiting;
      this.waiting = null;
      w.resolve(reply);
    } else {
      this.ready.push(reply);
    }
  }

  private fail(err: Error): void {
    if (this.failure !== null) return;
    this.failure = err;
    if (this.waiting !== null) {
      const w = this.waiting;
      this.waiting = null;
      w.reject(err);
    }
  }
}

function waitFor(
  socket: Socket,
  event: "connect" | "secureConnect",
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`SMTP connection did not complete within ${timeoutMs.toString()}ms`));
    }, timeoutMs);
    const onOk = (): void => {
      cleanup();
      resolve();
    };
    const onErr = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off(event, onOk);
      socket.off("error", onErr);
    };
    socket.once(event, onOk);
    socket.once("error", onErr);
  });
}

/** Sends one message over one connection. Throws on a transport failure; refusals are returned. */
export async function sendSmtpMessage(
  opts: SmtpClientOptions,
  envelope: SmtpEnvelope,
): Promise<SmtpSendOutcome> {
  const connector = opts.connector ?? DEFAULT_CONNECTOR;
  const connectTimeout = opts.connectTimeoutMs ?? 15_000;
  const commandTimeout = opts.commandTimeoutMs ?? 30_000;
  const data = dotStuff(envelope.message);
  const bytes = Buffer.byteLength(data, "utf8");
  const refuse = (stage: SmtpStage, reply: SmtpReply | null, reason: string): SmtpSendOutcome => ({
    ok: false,
    stage,
    reply,
    reason,
    bytes,
  });

  if (!isSafeSmtpValue(envelope.from) || !isSafeSmtpValue(envelope.to)) {
    return refuse(
      "mail",
      null,
      "an envelope address holds characters that cannot appear in an SMTP command",
    );
  }
  if (!isSafeSmtpValue(opts.heloName)) {
    return refuse(
      "ehlo",
      null,
      "the EHLO name holds characters that cannot appear in an SMTP command",
    );
  }
  if (bytes > opts.maxMessageBytes) {
    return refuse(
      "message",
      null,
      `message is ${bytes.toString()} bytes, over the ${opts.maxMessageBytes.toString()}-byte limit`,
    );
  }

  // SNI carries a host name only (RFC 6066); a relay reached by IP is verified against its IP SAN.
  const sniName = opts.tls?.servername ?? (isIP(opts.host) === 0 ? opts.host : undefined);
  const servername = sniName === undefined ? {} : { servername: sniName };
  let socket: Socket;
  let secure = false;
  if (opts.security === "tls") {
    socket = connector.tls({
      host: opts.host,
      port: opts.port,
      ...servername,
      ...(opts.tls?.ca !== undefined ? { ca: opts.tls.ca } : {}),
    });
    await waitFor(socket, "secureConnect", connectTimeout);
    secure = true;
  } else {
    socket = connector.plain(opts.host, opts.port);
    await waitFor(socket, "connect", connectTimeout);
  }
  const reader = new ReplyReader();
  reader.attach(socket);
  const write = (line: string): void => {
    socket.write(line, "utf8");
  };
  const command = async (line: string): Promise<SmtpReply> => {
    write(`${line}\r\n`);
    return reader.next(commandTimeout);
  };

  try {
    const greeting = await reader.next(commandTimeout);
    if (greeting.code !== 220) return refuse("greeting", greeting, "server greeting was not 220");

    let ehlo = await command(`EHLO ${opts.heloName}`);
    if (ehlo.code !== 250) return refuse("ehlo", ehlo, "EHLO was refused");
    let caps = parseEhloCapabilities(ehlo);

    if (opts.security === "starttls") {
      if (!caps.has("STARTTLS")) {
        return refuse(
          "starttls",
          null,
          "server does not advertise STARTTLS; refusing to send in cleartext",
        );
      }
      const started = await command("STARTTLS");
      if (started.code !== 220) return refuse("starttls", started, "STARTTLS was refused");
      reader.detach();
      // `host` is what the certificate is checked against; without it node checks `localhost`.
      const upgraded = connector.tls({
        socket,
        host: opts.host,
        ...servername,
        ...(opts.tls?.ca !== undefined ? { ca: opts.tls.ca } : {}),
      });
      await waitFor(upgraded, "secureConnect", connectTimeout);
      socket = upgraded;
      secure = true;
      reader.attach(socket);
      ehlo = await command(`EHLO ${opts.heloName}`);
      if (ehlo.code !== 250) return refuse("ehlo", ehlo, "EHLO after STARTTLS was refused");
      caps = parseEhloCapabilities(ehlo);
    }

    const sizeCap = Number.parseInt(caps.get("SIZE") ?? "", 10);
    if (Number.isFinite(sizeCap) && sizeCap > 0 && bytes > sizeCap) {
      return refuse(
        "message",
        null,
        `message is ${bytes.toString()} bytes, over the server's SIZE ${sizeCap.toString()}`,
      );
    }

    if (opts.username !== undefined && opts.username.length > 0) {
      if (!secure) {
        return refuse(
          "auth",
          null,
          "refusing to send SMTP credentials over a connection that is not TLS",
        );
      }
      const mechanisms = (caps.get("AUTH") ?? "").toUpperCase().split(/\s+/);
      const password = opts.password ?? "";
      if (mechanisms.includes("PLAIN")) {
        const token = Buffer.from(`\u0000${opts.username}\u0000${password}`, "utf8").toString(
          "base64",
        );
        const authed = await command(`AUTH PLAIN ${token}`);
        if (authed.code !== 235) return refuse("auth", authed, "AUTH PLAIN was refused");
      } else if (mechanisms.includes("LOGIN")) {
        const challenge = await command("AUTH LOGIN");
        if (challenge.code !== 334) return refuse("auth", challenge, "AUTH LOGIN was refused");
        const user = await command(Buffer.from(opts.username, "utf8").toString("base64"));
        if (user.code !== 334) return refuse("auth", user, "AUTH LOGIN username was refused");
        const pass = await command(Buffer.from(password, "utf8").toString("base64"));
        if (pass.code !== 235) return refuse("auth", pass, "AUTH LOGIN password was refused");
      } else {
        return refuse("auth", null, "server advertises neither AUTH PLAIN nor AUTH LOGIN");
      }
    }

    // eslint-disable-next-line no-control-regex -- the range is "ASCII", control characters included
    const nonAscii = /[^\u0000-\u007f]/;
    const needsUtf8 = nonAscii.test(envelope.from) || nonAscii.test(envelope.to);
    if (needsUtf8 && !caps.has("SMTPUTF8")) {
      return refuse(
        "mail",
        null,
        "an envelope address is not ASCII and the server does not advertise SMTPUTF8",
      );
    }
    const params = [
      Number.isFinite(sizeCap) ? `SIZE=${bytes.toString()}` : null,
      caps.has("8BITMIME") ? "BODY=8BITMIME" : null,
      needsUtf8 ? "SMTPUTF8" : null,
    ].filter((p): p is string => p !== null);
    const mail = await command(
      `MAIL FROM:<${envelope.from}>${params.length > 0 ? ` ${params.join(" ")}` : ""}`,
    );
    if (mail.code !== 250) return refuse("mail", mail, "MAIL FROM was refused");
    const rcpt = await command(`RCPT TO:<${envelope.to}>`);
    if (rcpt.code !== 250 && rcpt.code !== 251) return refuse("rcpt", rcpt, "RCPT TO was refused");
    const go = await command("DATA");
    if (go.code !== 354) return refuse("data", go, "DATA was refused");
    write(data);
    const accepted = await reader.next(commandTimeout);
    if (accepted.code !== 250)
      return refuse("message", accepted, "the message was refused after DATA");
    // QUIT is a courtesy: the message is already accepted, so a server that drops the line here
    // changes nothing about the outcome.
    try {
      write("QUIT\r\n");
      await reader.next(Math.min(commandTimeout, 5_000));
    } catch {
      /* the message was accepted; a lost QUIT reply is not a failure */
    }
    return { ok: true, reply: accepted, bytes };
  } finally {
    reader.detach();
    socket.destroy();
  }
}

/** The queue id a relay echoes on acceptance (`250 2.0.0 Ok: queued as 4Xy…`), or the reply text. */
export function smtpQueueId(reply: SmtpReply): string | null {
  const text = reply.lines.join(" ").trim();
  const m = /queued as\s+([A-Za-z0-9._@<>-]+)/i.exec(text);
  const id = m?.[1] ?? text;
  return id.length === 0 ? null : id.slice(0, 255);
}
