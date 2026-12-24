import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TLSSocket } from "node:tls";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildMimeMessage, encodeHeaderWord } from "./email-mime.js";
import { classifySmtpRefusal, SmtpEmailSender } from "./email-smtp.js";
import {
  dotStuff,
  isSafeSmtpValue,
  parseEhloCapabilities,
  parseSmtpReplyLine,
  sendSmtpMessage,
  smtpQueueId,
  type SmtpClientOptions,
} from "./smtp-client.js";
import { sendRequest } from "./test-fakes.js";

/*
 * A real SMTP exchange over a loopback socket: the server below speaks just enough RFC 5321 (and
 * STARTTLS, with a throwaway certificate from openssl) to exercise every stage of the client.
 */

interface SinkConfig {
  starttls: boolean;
  auth: string | null;
  size: number | null;
  rcptReply: string;
  mailReply: string;
  dataReply: string;
}

interface Received {
  from: string;
  to: string;
  data: string;
  user: string | null;
  tls: boolean;
  commands: string[];
}

let tlsMaterial: { key: string; cert: string } | null = null;

function makeCert(): { key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), "smtp-cert-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        join(dir, "k.pem"),
        "-out",
        join(dir, "c.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    return {
      key: readFileSync(join(dir, "k.pem"), "utf8"),
      cert: readFileSync(join(dir, "c.pem"), "utf8"),
    };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function startSink(
  config: SinkConfig,
  received: Received[],
): Promise<{ server: Server; port: number }> {
  const server = createServer((raw: Socket) => {
    let socket: Socket = raw;
    let buffer = "";
    let inData = false;
    let tls = false;
    let user: string | null = null;
    let loginStep = 0;
    const state: Received = { from: "", to: "", data: "", user: null, tls: false, commands: [] };
    const send = (s: string): void => {
      socket.write(`${s}\r\n`);
    };
    const caps = (): string[] => [
      "250-sink.test",
      ...(config.starttls && !tls ? ["250-STARTTLS"] : []),
      ...(config.auth !== null && (tls || !config.starttls) ? [`250-AUTH ${config.auth}`] : []),
      ...(config.size !== null ? [`250-SIZE ${config.size.toString()}`] : []),
      "250 8BITMIME",
    ];
    const onLine = (line: string): void => {
      if (inData) {
        if (line === ".") {
          inData = false;
          state.user = user;
          state.tls = tls;
          received.push({ ...state });
          send(config.dataReply);
          return;
        }
        state.data += `${line}\r\n`;
        return;
      }
      state.commands.push(line);
      if (loginStep === 1) {
        user = Buffer.from(line, "base64").toString();
        loginStep = 2;
        send("334 UGFzc3dvcmQ6");
        return;
      }
      if (loginStep === 2) {
        loginStep = 0;
        send(Buffer.from(line, "base64").toString() === "pw" ? "235 2.7.0 ok" : "535 5.7.8 bad");
        return;
      }
      const verb = line.split(" ")[0]?.toUpperCase();
      if (verb === "EHLO") {
        for (const c of caps()) send(c);
      } else if (verb === "STARTTLS" && tlsMaterial !== null) {
        send("220 2.0.0 go");
        socket.removeAllListeners("data");
        const secure = new TLSSocket(socket, {
          isServer: true,
          key: tlsMaterial.key,
          cert: tlsMaterial.cert,
        });
        socket = secure;
        tls = true;
        buffer = "";
        secure.on("data", onData);
      } else if (verb === "AUTH") {
        const [, mech, token] = line.split(" ");
        if (mech === "PLAIN") {
          const parts = Buffer.from(token ?? "", "base64")
            .toString()
            .split("\u0000");
          user = parts[1] ?? null;
          send(parts[2] === "pw" ? "235 2.7.0 ok" : "535 5.7.8 bad");
        } else {
          loginStep = 1;
          send("334 VXNlcm5hbWU6");
        }
      } else if (verb === "MAIL") {
        state.from = /<([^>]*)>/.exec(line)?.[1] ?? "";
        send(config.mailReply);
      } else if (verb === "RCPT") {
        state.to = /<([^>]*)>/.exec(line)?.[1] ?? "";
        send(config.rcptReply);
      } else if (verb === "DATA") {
        inData = true;
        send("354 go ahead");
      } else if (verb === "QUIT") {
        send("221 bye");
        socket.end();
      } else {
        send("502 5.5.2 no");
      }
    };
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("utf8");
      let at = buffer.indexOf("\r\n");
      while (at !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        onLine(line);
        at = buffer.indexOf("\r\n");
      }
    };
    raw.on("data", onData);
    raw.on("error", () => undefined);
    send("220 sink.test ESMTP");
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: (server.address() as { port: number }).port }),
    ),
  );
}

const BASE: SinkConfig = {
  starttls: false,
  auth: null,
  size: null,
  rcptReply: "250 ok",
  mailReply: "250 ok",
  dataReply: "250 2.0.0 Ok: queued as ABC123",
};

async function withSink<T>(
  config: Partial<SinkConfig>,
  run: (port: number, received: Received[]) => Promise<T>,
): Promise<T> {
  const received: Received[] = [];
  const { server, port } = await startSink({ ...BASE, ...config }, received);
  try {
    return await run(port, received);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function client(port: number, extra: Partial<SmtpClientOptions> = {}): SmtpClientOptions {
  return {
    host: "127.0.0.1",
    port,
    security: "none",
    heloName: "acme.test",
    maxMessageBytes: 1_000_000,
    commandTimeoutMs: 3000,
    connectTimeoutMs: 3000,
    ...extra,
  };
}

beforeAll(() => {
  tlsMaterial = makeCert();
});
afterAll(() => {
  tlsMaterial = null;
});

describe("smtp primitives", () => {
  it("dot-stuffs, normalises line endings and terminates", () => {
    expect(dotStuff("a\n.b\r\n..c\rd")).toBe("a\r\n..b\r\n...c\r\nd\r\n.\r\n");
    expect(dotStuff("x\r\n")).toBe("x\r\n.\r\n");
    expect(dotStuff(".")).toBe("..\r\n.\r\n");
  });
  it("parses reply lines and capabilities", () => {
    expect(parseSmtpReplyLine("250-SIZE 10")).toEqual({ code: 250, last: false, text: "SIZE 10" });
    expect(parseSmtpReplyLine("garbage")).toBeNull();
    const caps = parseEhloCapabilities({
      code: 250,
      enhanced: null,
      lines: ["x", "AUTH PLAIN LOGIN", "starttls"],
    });
    expect(caps.get("AUTH")).toBe("PLAIN LOGIN");
    expect(caps.has("STARTTLS")).toBe(true);
  });
  it("refuses command-injecting values", () => {
    expect(isSafeSmtpValue("a@b.c")).toBe(true);
    for (const v of ["a@b.c\r\nRCPT TO:<x@y>", "a>@b", "a b", ""])
      expect(isSafeSmtpValue(v)).toBe(false);
  });
  it("reads the queue id", () => {
    expect(
      smtpQueueId({ code: 250, enhanced: "2.0.0", lines: ["2.0.0 Ok: queued as 4XyZ12"] }),
    ).toBe("4XyZ12");
  });
});

describe("sendSmtpMessage against a loopback relay", () => {
  it("delivers a dot-stuffed message over plain SMTP with no credentials", async () => {
    await withSink({}, async (port, received) => {
      const out = await sendSmtpMessage(client(port), {
        from: "a@acme.test",
        to: "b@x.test",
        message: "Subject: t\r\n\r\n.hidden\r\nend",
      });
      expect(out.ok).toBe(true);
      expect(received[0]).toMatchObject({ from: "a@acme.test", to: "b@x.test", tls: false });
      expect(received[0]?.data).toBe("Subject: t\r\n\r\n..hidden\r\nend\r\n");
    });
  });

  it("refuses to send credentials over a connection that is not TLS", async () => {
    await withSink({ auth: "PLAIN" }, async (port, received) => {
      const out = await sendSmtpMessage(client(port, { username: "u", password: "pw" }), {
        from: "a@acme.test",
        to: "b@x.test",
        message: "x",
      });
      expect(out).toMatchObject({ ok: false, stage: "auth", reply: null });
      expect(received).toHaveLength(0);
    });
  });

  it("refuses starttls mode against a server that does not offer it", async () => {
    await withSink({}, async (port) => {
      const out = await sendSmtpMessage(client(port, { security: "starttls" }), {
        from: "a@acme.test",
        to: "b@x.test",
        message: "x",
      });
      expect(out).toMatchObject({ ok: false, stage: "starttls" });
    });
  });

  it.skipIf(makeCert() === null)(
    "upgrades with STARTTLS, verifies the certificate and authenticates with PLAIN and LOGIN",
    async () => {
      for (const auth of ["PLAIN LOGIN", "LOGIN"]) {
        await withSink({ starttls: true, auth }, async (port, received) => {
          const out = await sendSmtpMessage(
            client(port, {
              security: "starttls",
              username: "relay-user",
              password: "pw",
              tls: { ca: tlsMaterial?.cert ?? "", servername: "localhost" },
            }),
            { from: "a@acme.test", to: "b@x.test", message: "hello" },
          );
          expect(out.ok).toBe(true);
          expect(received[0]).toMatchObject({ tls: true, user: "relay-user" });
        });
      }
    },
  );

  it.skipIf(makeCert() === null)(
    "fails the handshake against a certificate it does not trust",
    async () => {
      await withSink({ starttls: true }, async (port) => {
        await expect(
          sendSmtpMessage(client(port, { security: "starttls" }), {
            from: "a@acme.test",
            to: "b@x.test",
            message: "x",
          }),
        ).rejects.toThrow();
      });
    },
  );

  it("returns the refusing stage and reply", async () => {
    await withSink({ rcptReply: "550 5.1.1 user unknown" }, async (port) => {
      const out = await sendSmtpMessage(client(port), {
        from: "a@acme.test",
        to: "b@x.test",
        message: "x",
      });
      expect(out).toMatchObject({
        ok: false,
        stage: "rcpt",
        reply: { code: 550, enhanced: "5.1.1" },
      });
    });
  });

  it("refuses a message over the server's SIZE before DATA", async () => {
    await withSink({ size: 10 }, async (port, received) => {
      const out = await sendSmtpMessage(client(port), {
        from: "a@acme.test",
        to: "b@x.test",
        message: "x".repeat(100),
      });
      expect(out).toMatchObject({ ok: false, stage: "message", reply: null });
      expect(received).toHaveLength(0);
    });
  });
});

describe("classifySmtpRefusal", () => {
  const r = (
    code: number,
    enhanced: string | null,
  ): { code: number; enhanced: string | null; lines: string[] } => ({ code, enhanced, lines: [] });
  it("reads the stage and the codes", () => {
    expect(classifySmtpRefusal("rcpt", r(550, "5.1.1")).outcome).toBe("bounced_hard");
    expect(classifySmtpRefusal("rcpt", r(550, null)).outcome).toBe("bounced_hard");
    expect(classifySmtpRefusal("rcpt", r(550, "5.7.1")).outcome).toBe("dropped");
    expect(classifySmtpRefusal("auth", r(535, "5.7.8")).outcome).toBe("failed");
    expect(classifySmtpRefusal("mail", r(553, "5.7.1")).outcome).toBe("failed");
    expect(classifySmtpRefusal("message", r(552, "5.3.4")).outcome).toBe("dropped");
    expect(classifySmtpRefusal("rcpt", r(451, "4.7.1")).outcome).toBe("rate_limited");
    expect(classifySmtpRefusal("rcpt", r(450, "4.2.0")).outcome).toBe("failed");
    expect(classifySmtpRefusal("message", null)).toEqual({
      outcome: "dropped",
      errorCode: "smtp_message_too_large",
    });
    expect(classifySmtpRefusal("starttls", null).outcome).toBe("failed");
  });
});

describe("SmtpEmailSender", () => {
  it("refuses credentials with security none at construction", () => {
    expect(
      () =>
        new SmtpEmailSender({
          host: "relay.test",
          port: 25,
          security: "none",
          username: "u",
          password: "p",
          fromAddress: "a@acme.test",
        }),
    ).toThrow(/cleartext/);
  });

  it("sends a MIME message with correlation headers and records the queue id", async () => {
    await withSink({}, async (port, received) => {
      const s = new SmtpEmailSender({
        host: "127.0.0.1",
        port,
        security: "none",
        fromAddress: "no-reply@acme.test",
        fromName: "Acme",
        compose: () => ({
          subject: "إشعار",
          textBody: "body",
          htmlBody: "<p>b</p>",
          headers: [{ name: "List-Unsubscribe", value: "<https://x/u>" }],
        }),
      });
      const result = await s.send(sendRequest());
      expect(result).toMatchObject({
        outcome: "delivered",
        provider: "smtp_relay",
        providerMessageId: "ABC123",
      });
      const data = received[0]?.data ?? "";
      expect(data).toContain("From: Acme <no-reply@acme.test>");
      expect(data).toContain("Subject: =?UTF-8?B?");
      expect(data).toContain("List-Unsubscribe: <https://x/u>");
      expect(data).toContain(`X-CrossEngin-Dispatch: ${sendRequest().dispatchId}`);
      expect(data).toContain("multipart/alternative");
    });
  });

  it("keeps the server's prose (which may quote the recipient) out of the record", async () => {
    await withSink(
      { rcptReply: "550 5.1.1 <ops@example.test>: Recipient address rejected" },
      async (port) => {
        const s = new SmtpEmailSender({
          host: "127.0.0.1",
          port,
          security: "none",
          fromAddress: "no-reply@acme.test",
        });
        const result = await s.send(sendRequest());
        expect(result).toMatchObject({ outcome: "bounced_hard", errorCode: "smtp_550_5_1_1" });
        expect(result.errorMessage).not.toContain("ops@example.test");
      },
    );
  });
});

describe("buildMimeMessage", () => {
  it("is single-part without html and never exceeds 998-character lines", () => {
    const m = buildMimeMessage({
      composed: {
        subject: "s",
        textBody: "x".repeat(5000),
        headers: [{ name: "X-Bad", value: "é" }],
      },
      fromAddress: "a@acme.test",
      defaultFromName: null,
      to: "b@x.test",
      now: new Date("2026-12-24T10:00:00Z"),
      random: (n) => Buffer.alloc(n, 1),
    });
    expect(m.messageId).toBe("<010101010101010101010101@acme.test>");
    expect(m.message).toContain("Content-Type: text/plain; charset=UTF-8");
    expect(m.message).not.toContain("multipart");
    expect(m.message).not.toContain("X-Bad");
    expect(m.message.split("\r\n").every((l) => l.length <= 998)).toBe(true);
    expect(m.message).toContain("Date: Thu, 24 Dec 2026 10:00:00 +0000");
  });
  it("encodes a non-ASCII header word and leaves ASCII alone", () => {
    expect(encodeHeaderWord("plain")).toBe("plain");
    expect(encodeHeaderWord("a\r\nBcc: x")).toBe("a  Bcc: x");
    expect(encodeHeaderWord("إشعار")).toMatch(/^=\?UTF-8\?B\?/);
  });
});
