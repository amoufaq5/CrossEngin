import { createVerify, generateKeyPairSync } from "node:crypto";
import { createServer, type Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ApnsPushSender,
  ExpoPushSender,
  http2ApnsTransport,
  isNativePushProvider,
  looksLikeApnsDeviceToken,
  NATIVE_PUSH_PROVIDERS,
  looksLikeExpoPushToken,
  type ApnsHttpRequest,
  type ApnsHttpResponse,
} from "./push-providers.js";
import type { PushComposer } from "./push-fcm.js";
import { FakeFetch, sendRequest } from "./test-fakes.js";

const EC = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const EC_PEM = EC.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const RSA_PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const DEVICE = "a".repeat(64);
const push = (overrides = {}): ReturnType<typeof sendRequest> =>
  sendRequest({ channel: "push_mobile", recipientAddress: DEVICE, ...overrides });

function apns(
  responses: ApnsHttpResponse[],
  seen: ApnsHttpRequest[],
  clock = (): Date => new Date("2026-12-24T10:00:00Z"),
): ApnsPushSender {
  return new ApnsPushSender({
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    privateKeyPem: EC_PEM,
    topic: "com.acme.app",
    clock,
    transport: async (req) => {
      seen.push(req);
      const next = responses.shift();
      if (next === undefined) throw new Error("no response");
      return next;
    },
  });
}

describe("ApnsPushSender", () => {
  it("refuses a non-P-256 key and malformed ids at construction, without echoing the key", () => {
    expect(
      () =>
        new ApnsPushSender({
          teamId: "TEAM123456",
          keyId: "KEY1234567",
          privateKeyPem: RSA_PEM,
          topic: "a.b",
        }),
    ).toThrow(/P-256/);
    expect(
      () =>
        new ApnsPushSender({
          teamId: "x",
          keyId: "KEY1234567",
          privateKeyPem: EC_PEM,
          topic: "a.b",
        }),
    ).toThrow(/teamId/);
    try {
      new ApnsPushSender({
        teamId: "TEAM123456",
        keyId: "KEY1234567",
        privateKeyPem: "not a key",
        topic: "a.b",
      });
    } catch (e) {
      expect(String(e)).not.toContain("not a key");
    }
  });

  it("sends an alert with a verifiable ES256 provider token and reuses it", async () => {
    const seen: ApnsHttpRequest[] = [];
    const s = apns(
      [
        { status: 200, headers: { "apns-id": "id-1" }, body: "" },
        { status: 200, headers: { "apns-id": "id-2" }, body: "" },
      ],
      seen,
    );
    expect(await s.send(push())).toMatchObject({
      outcome: "delivered",
      provider: "apns",
      providerMessageId: "id-1",
    });
    await s.send(push());
    const req = seen[0];
    expect(req?.origin).toBe("https://api.push.apple.com");
    expect(req?.path).toBe(`/3/device/${DEVICE}`);
    expect(req?.headers["apns-topic"]).toBe("com.acme.app");
    expect(req?.headers["apns-push-type"]).toBe("alert");
    const jwt = (req?.headers["authorization"] ?? "").replace(/^bearer /, "");
    expect(seen[1]?.headers["authorization"]).toBe(`bearer ${jwt}`);
    const [h, c, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h ?? "", "base64url").toString())).toEqual({
      alg: "ES256",
      kid: "KEY1234567",
    });
    expect(JSON.parse(Buffer.from(c ?? "", "base64url").toString())).toMatchObject({
      iss: "TEAM123456",
    });
    const v = createVerify("SHA256");
    v.update(`${h ?? ""}.${c ?? ""}`);
    expect(
      v.verify(
        { key: EC.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(sig ?? "", "base64url"),
      ),
    ).toBe(true);
    const body = JSON.parse(req?.body ?? "") as Record<string, unknown>;
    expect(body["aps"]).toEqual({
      alert: { title: "CrossEngin", body: "You have a new notice. Open CrossEngin to read it." },
    });
    expect(body["dispatch_id"]).toBe(sendRequest().dispatchId);
  });

  it("classifies reasons: Unregistered bounces, BadDeviceToken does not, provider-token reasons are ours", async () => {
    const seen: ApnsHttpRequest[] = [];
    const s = apns(
      [
        { status: 410, headers: {}, body: '{"reason":"Unregistered"}' },
        { status: 400, headers: {}, body: '{"reason":"BadDeviceToken"}' },
        { status: 403, headers: {}, body: '{"reason":"ExpiredProviderToken"}' },
        { status: 429, headers: { "retry-after": "10" }, body: '{"reason":"TooManyRequests"}' },
      ],
      seen,
    );
    expect(await s.send(push())).toMatchObject({
      outcome: "bounced_hard",
      errorCode: "apns_unregistered",
    });
    expect(await s.send(push())).toMatchObject({
      outcome: "dropped",
      errorCode: "apns_bad_device_token",
    });
    expect(await s.send(push())).toMatchObject({
      outcome: "failed",
      errorCode: "apns_expired_provider_token",
    });
    expect(await s.send(push())).toMatchObject({ outcome: "rate_limited", retryAfterMs: 10_000 });
  });

  it("refuses a user id as a device token and a composer that adds content", async () => {
    const seen: ApnsHttpRequest[] = [];
    const s = apns([], seen);
    expect(
      (await s.send(push({ recipientAddress: "11111111-1111-4111-8111-111111111111" }))).errorCode,
    ).toBe("push_recipient_not_a_device_token");
    const leaky: PushComposer = (request, notice) => ({
      notice: { ...notice, body: "Your HIV result" },
      data: { dispatch_id: request.dispatchId },
    });
    const bad = new ApnsPushSender({
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      privateKeyPem: EC_PEM,
      topic: "a.b",
      compose: leaky,
      transport: async () => ({ status: 200, headers: {}, body: "" }),
    });
    expect((await bad.send(push())).errorCode).toBe("push_payload_not_reference_only");
    expect(seen).toHaveLength(0);
  });

  it("token shapes", () => {
    expect(looksLikeApnsDeviceToken(DEVICE)).toBe(true);
    expect(looksLikeApnsDeviceToken("abc")).toBe(false);
    expect(looksLikeExpoPushToken("ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]")).toBe(true);
    expect(looksLikeExpoPushToken("ExpoPushToken[abcdefghijk]")).toBe(true);
    expect(looksLikeExpoPushToken("token")).toBe(false);
  });
});

describe("http2ApnsTransport", () => {
  let server: Http2Server;
  let origin = "";
  const sessions = new Set<{ destroy(): void }>();
  beforeAll(async () => {
    server = createServer();
    server.on("session", (session) => sessions.add(session));
    server.on("stream", (stream, headers) => {
      let body = "";
      stream.on("data", (c: Buffer) => (body += c.toString()));
      stream.on("end", () => {
        stream.respond({
          ":status": 200,
          "apns-id": "h2-1",
          "x-echo-path": String(headers[":path"]),
          "x-echo-len": String(body.length),
        });
        stream.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port.toString()}`;
  });
  afterAll(
    () =>
      new Promise<void>((r) => {
        for (const s of sessions) s.destroy();
        server.close(() => r());
      }),
  );

  it("speaks HTTP/2 and returns status, headers and body", async () => {
    const t = http2ApnsTransport();
    const res = await t({
      origin,
      path: "/3/device/abc",
      headers: { "apns-topic": "a" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(res.headers["apns-id"]).toBe("h2-1");
    expect(res.headers["x-echo-path"]).toBe("/3/device/abc");
    expect(res.headers["x-echo-len"]).toBe("2");
    const again = await t({ origin, path: "/3/device/def", headers: {}, body: "" });
    expect(again.headers["x-echo-path"]).toBe("/3/device/def");
  });
});

describe("ExpoPushSender", () => {
  const TOKEN = "ExponentPushToken[abcdefghijklmnopqrstuv]";
  const make = (f: FakeFetch): ExpoPushSender =>
    new ExpoPushSender({ fetchImpl: f.fn, accessToken: "expo_access_token_0123456789" });

  it("posts one message and reads the ticket", async () => {
    const f = new FakeFetch([{ status: 200, body: '{"data":{"status":"ok","id":"t-1"}}' }]);
    const r = await make(f).send(push({ recipientAddress: TOKEN }));
    expect(r).toMatchObject({ outcome: "delivered", provider: "expo", providerMessageId: "t-1" });
    expect(f.only.url).toBe("https://exp.host/--/api/v2/push/send");
    expect(f.only.headers["authorization"]).toBe("Bearer expo_access_token_0123456789");
    expect(JSON.parse(f.only.body ?? "")).toMatchObject({
      to: TOKEN,
      title: "CrossEngin",
      priority: "high",
    });
  });

  it("classifies ticket errors and never quotes Expo's prose", async () => {
    const f = new FakeFetch([
      {
        status: 200,
        body: `{"data":{"status":"error","message":"\\"${TOKEN}\\" is not registered","details":{"error":"DeviceNotRegistered"}}}`,
      },
      { status: 200, body: '{"data":{"status":"error","details":{"error":"InvalidCredentials"}}}' },
      { status: 400, body: `{"errors":[{"code":"VALIDATION_ERROR","message":"${TOKEN} bad"}]}` },
    ]);
    const s = make(f);
    const dead = await s.send(push({ recipientAddress: TOKEN }));
    expect(dead).toMatchObject({
      outcome: "bounced_hard",
      errorCode: "expo_device_not_registered",
    });
    expect(dead.errorMessage).not.toContain(TOKEN);
    expect((await s.send(push({ recipientAddress: TOKEN }))).outcome).toBe("failed");
    const invalid = await s.send(push({ recipientAddress: TOKEN }));
    expect(invalid.outcome).toBe("dropped");
    expect(invalid.errorMessage).not.toContain(TOKEN);
  });
});

describe("the native push providers a device token can name (ADR-0624)", () => {
  it("is exactly the three a phone app registers with, and nothing a browser does", () => {
    expect([...NATIVE_PUSH_PROVIDERS]).toEqual(["apns", "expo", "fcm"]);
    expect(isNativePushProvider("apns")).toBe(true);
    expect(isNativePushProvider("web_push")).toBe(false);
    expect(isNativePushProvider("APNS")).toBe(false);
  });
});
