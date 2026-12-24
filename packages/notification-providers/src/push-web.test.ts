import { createECDH, createPublicKey, verify as cryptoVerify } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  checkPushEndpoint,
  classifyWebPushStatus,
  decodeBase64Url,
  decodeWebPushKeys,
  decryptWebPushPayload,
  encodeBase64Url,
  encryptWebPushPayload,
  isVapidSubject,
  MAX_WEB_PUSH_PLAINTEXT,
  signVapidJwt,
  vapidAuthorization,
  vapidKeysFromPrivateKey,
  VapidKeyRefused,
  WebPushClient,
  WebPushPayloadTooLarge,
  type WebPushFetch,
} from "./push-web.js";

// RFC 8291 Appendix A — the one published vector for `aes128gcm` Web Push encryption.
const VECTOR = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

function b(value: string): Buffer {
  const decoded = decodeBase64Url(value);
  if (decoded === null) throw new Error(`not base64url: ${value}`);
  return decoded;
}

describe("RFC 8291 Appendix A", () => {
  it("the vector's own keys are consistent (a check on the transcription, not the code)", () => {
    const as = createECDH("prime256v1");
    as.setPrivateKey(b(VECTOR.asPrivate));
    expect(encodeBase64Url(as.getPublicKey())).toBe(VECTOR.asPublic);
    const ua = createECDH("prime256v1");
    ua.setPrivateKey(b(VECTOR.uaPrivate));
    expect(encodeBase64Url(ua.getPublicKey())).toBe(VECTOR.uaPublic);
  });

  it("decrypts the published body with the user agent's key", () => {
    const opened = decryptWebPushPayload({
      body: b(VECTOR.body),
      uaPrivateKey: b(VECTOR.uaPrivate),
      authSecret: b(VECTOR.authSecret),
    });
    expect(opened).not.toBeNull();
    expect(Buffer.from(opened ?? []).toString("utf8")).toBe(VECTOR.plaintext);
  });

  it("encrypts to the published body byte for byte, given the vector's ephemeral key and salt", () => {
    const body = encryptWebPushPayload({
      plaintext: Buffer.from(VECTOR.plaintext, "utf8"),
      recipient: { uaPublic: b(VECTOR.uaPublic), authSecret: b(VECTOR.authSecret) },
      ephemeralPrivateKey: b(VECTOR.asPrivate),
      salt: b(VECTOR.salt),
    });
    expect(encodeBase64Url(body)).toBe(VECTOR.body);
  });

  it("writes the 86-byte header: salt, rs = 4096, idlen = 65 and the ephemeral public key", () => {
    const body = Buffer.from(
      encryptWebPushPayload({
        plaintext: Buffer.from("x"),
        recipient: { uaPublic: b(VECTOR.uaPublic), authSecret: b(VECTOR.authSecret) },
      }),
    );
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(body.readUInt8(20)).toBe(65);
    expect(body[21]).toBe(0x04);
    // header 86 + plaintext 1 + delimiter 1 + tag 16
    expect(body.length).toBe(86 + 1 + 1 + 16);
  });

  it("uses a fresh salt and ephemeral key for every message", () => {
    const recipient = { uaPublic: b(VECTOR.uaPublic), authSecret: b(VECTOR.authSecret) };
    const one = Buffer.from(encryptWebPushPayload({ plaintext: Buffer.from("same"), recipient }));
    const two = Buffer.from(encryptWebPushPayload({ plaintext: Buffer.from("same"), recipient }));
    expect(one.subarray(0, 16).equals(two.subarray(0, 16))).toBe(false);
    expect(one.subarray(21, 86).equals(two.subarray(21, 86))).toBe(false);
  });

  it("is refused by the wrong authentication secret or the wrong private key", () => {
    const body = b(VECTOR.body);
    const otherAuth = Buffer.alloc(16, 7);
    expect(
      decryptWebPushPayload({ body, uaPrivateKey: b(VECTOR.uaPrivate), authSecret: otherAuth }),
    ).toBeNull();
    const other = createECDH("prime256v1");
    other.generateKeys();
    expect(
      decryptWebPushPayload({
        body,
        uaPrivateKey: other.getPrivateKey(),
        authSecret: b(VECTOR.authSecret),
      }),
    ).toBeNull();
  });

  it("refuses a payload that would not fit one record", () => {
    const recipient = { uaPublic: b(VECTOR.uaPublic), authSecret: b(VECTOR.authSecret) };
    expect(() =>
      encryptWebPushPayload({ plaintext: Buffer.alloc(MAX_WEB_PUSH_PLAINTEXT + 1), recipient }),
    ).toThrow(WebPushPayloadTooLarge);
    const largest = Buffer.from(
      encryptWebPushPayload({ plaintext: Buffer.alloc(MAX_WEB_PUSH_PLAINTEXT), recipient }),
    );
    expect(largest.length).toBeLessThanOrEqual(4096);
  });
});

describe("decodeWebPushKeys", () => {
  it("accepts the vector's keys, and the standard alphabet with padding", () => {
    expect(decodeWebPushKeys(VECTOR.uaPublic, VECTOR.authSecret)).not.toBeNull();
    const std = b(VECTOR.uaPublic).toString("base64");
    expect(decodeWebPushKeys(std, `${b(VECTOR.authSecret).toString("base64")}`)).not.toBeNull();
  });

  it("refuses a short secret, a compressed or truncated key, and a point that is not on the curve", () => {
    expect(decodeWebPushKeys(VECTOR.uaPublic, encodeBase64Url(Buffer.alloc(15)))).toBeNull();
    expect(
      decodeWebPushKeys(encodeBase64Url(b(VECTOR.uaPublic).subarray(0, 64)), VECTOR.authSecret),
    ).toBeNull();
    const offCurve = Buffer.from(b(VECTOR.uaPublic));
    offCurve[64] = (offCurve[64] ?? 0) ^ 0x01;
    expect(decodeWebPushKeys(encodeBase64Url(offCurve), VECTOR.authSecret)).toBeNull();
    expect(decodeWebPushKeys("not base64!!", VECTOR.authSecret)).toBeNull();
  });
});

describe("VAPID", () => {
  const D = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";

  it("derives the public key from the one configured private scalar", () => {
    const keys = vapidKeysFromPrivateKey(D);
    expect(keys.publicKey).toBe(VECTOR.uaPublic);
  });

  it("refuses a value that is not a 32-byte scalar, without echoing it", () => {
    for (const bad of [
      "",
      "!!!",
      encodeBase64Url(Buffer.alloc(31, 1)),
      encodeBase64Url(Buffer.alloc(32, 0)),
    ]) {
      let caught: unknown = null;
      try {
        vapidKeysFromPrivateKey(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(VapidKeyRefused);
      if (bad.length > 4) expect(String((caught as Error).message)).not.toContain(bad);
    }
  });

  it("signs an ES256 JWT for the push service origin that verifies under the public key", () => {
    const keys = vapidKeysFromPrivateKey(D);
    const now = new Date("2026-12-23T10:00:00Z");
    const jwt = signVapidJwt({
      keys,
      audience: "https://fcm.googleapis.com",
      subject: "mailto:ops@example.test",
      now,
    });
    const [h, c, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h ?? "", "base64url").toString())).toEqual({
      typ: "JWT",
      alg: "ES256",
    });
    const claims = JSON.parse(Buffer.from(c ?? "", "base64url").toString()) as Record<
      string,
      unknown
    >;
    expect(claims).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: Math.floor(now.getTime() / 1000) + 12 * 3600,
      sub: "mailto:ops@example.test",
    });
    const pub = b(keys.publicKey);
    const publicKey = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: encodeBase64Url(pub.subarray(1, 33)),
        y: encodeBase64Url(pub.subarray(33)),
      },
      format: "jwk",
    });
    const signature = Buffer.from(s ?? "", "base64url");
    expect(signature.length).toBe(64);
    expect(
      cryptoVerify(
        "sha256",
        Buffer.from(`${h}.${c}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        signature,
      ),
    ).toBe(true);
    expect(vapidAuthorization(jwt, keys.publicKey)).toBe(`vapid t=${jwt}, k=${keys.publicKey}`);
  });

  it("accepts a mailto: or https: subject and nothing else", () => {
    expect(isVapidSubject("mailto:ops@example.test")).toBe(true);
    expect(isVapidSubject("https://erp.example.test")).toBe(true);
    expect(isVapidSubject("http://erp.example.test")).toBe(false);
    expect(isVapidSubject("ops@example.test")).toBe(false);
  });
});

describe("classifyWebPushStatus", () => {
  it.each([
    [201, "delivered"],
    [202, "delivered"],
    [404, "gone"],
    [410, "gone"],
    [413, "web_push_payload_too_large"],
    [401, "web_push_unauthorized"],
    [403, "web_push_unauthorized"],
    [429, "web_push_rate_limited"],
    [500, "web_push_server_error"],
    [503, "web_push_server_error"],
    [400, "web_push_bad_request"],
    [302, "web_push_unexpected_status"],
  ] as const)("%i is %s", (status, verdict) => {
    expect(classifyWebPushStatus(status)).toBe(verdict);
  });
});

describe("checkPushEndpoint", () => {
  it("accepts the browser vendors' push services over https", () => {
    for (const ok of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
      "https://wns2-db5p.notify.windows.com/w/?token=x",
      "https://web.push.apple.com/QOb6",
    ]) {
      expect(checkPushEndpoint(ok, { allowLoopback: false }).ok, ok).toBe(true);
    }
  });

  it("refuses any other host, plain http, another port, credentials and a lookalike suffix", () => {
    for (const bad of [
      "https://example.com/push",
      "http://fcm.googleapis.com/fcm/send/x",
      "https://fcm.googleapis.com:8443/fcm/send/x",
      "https://user:pw@fcm.googleapis.com/fcm/send/x",
      "https://fcm.googleapis.com.evil.test/x",
      "https://evilnotify.windows.com/x",
      "https://169.254.169.254/latest",
      "https://127.0.0.1/x",
      "not a url",
    ]) {
      expect(checkPushEndpoint(bad, { allowLoopback: false }).ok, bad).toBe(false);
    }
  });

  it("admits a loopback stand-in only in development", () => {
    expect(checkPushEndpoint("http://127.0.0.1:46888/push/1", { allowLoopback: true }).ok).toBe(
      true,
    );
    expect(checkPushEndpoint("http://127.0.0.1:46888/push/1", { allowLoopback: false }).ok).toBe(
      false,
    );
    expect(checkPushEndpoint("http://10.0.0.1/push", { allowLoopback: true }).ok).toBe(false);
  });
});

describe("WebPushClient.send", () => {
  const keys = vapidKeysFromPrivateKey(VECTOR.asPrivate);
  const target = {
    endpoint: "https://fcm.googleapis.com/fcm/send/xyz",
    p256dh: VECTOR.uaPublic,
    auth: VECTOR.authSecret,
  };

  function capture(status: number, location: string | null = null) {
    const calls: {
      url: string;
      headers: Record<string, string>;
      body: Uint8Array;
      redirect?: string;
    }[] = [];
    const fetchImpl: WebPushFetch = async (url, init) => {
      calls.push({
        url,
        headers: init.headers,
        body: init.body,
        ...(init.redirect !== undefined ? { redirect: init.redirect } : {}),
      });
      return {
        status,
        headers: { get: (name: string) => (name.toLowerCase() === "location" ? location : null) },
      };
    };
    return { calls, fetchImpl };
  }

  it("posts an encrypted body the subscription's key opens, with the VAPID, TTL and Urgency headers", async () => {
    const { calls, fetchImpl } = capture(201, "https://fcm.googleapis.com/m/1");
    const client = new WebPushClient({ keys, subject: "mailto:ops@example.test", fetchImpl });
    const outcome = await client.send(target, Buffer.from('{"title":"hi"}'), {
      ttlSeconds: 60,
      urgency: "high",
    });
    expect(outcome).toEqual({
      kind: "delivered",
      status: 201,
      messageId: "https://fcm.googleapis.com/m/1",
    });
    const call = calls[0];
    expect(call?.url).toBe(target.endpoint);
    expect(call?.redirect).toBe("manual");
    expect(call?.headers).toMatchObject({
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "60",
      urgency: "high",
    });
    expect(call?.headers["authorization"]).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
    const opened = decryptWebPushPayload({
      body: call?.body ?? new Uint8Array(),
      uaPrivateKey: b(VECTOR.uaPrivate),
      authSecret: b(VECTOR.authSecret),
    });
    expect(Buffer.from(opened ?? []).toString()).toBe('{"title":"hi"}');
  });

  it("reports 404 and 410 as gone, 403 as a rejection and 429 / 5xx / a thrown fetch as retryable", async () => {
    for (const [status, kind] of [
      [410, "gone"],
      [404, "gone"],
      [403, "rejected"],
      [429, "retryable"],
      [502, "retryable"],
    ] as const) {
      const client = new WebPushClient({
        keys,
        subject: "mailto:ops@example.test",
        fetchImpl: capture(status).fetchImpl,
      });
      expect((await client.send(target, Buffer.from("x"))).kind, String(status)).toBe(kind);
    }
    const throwing = new WebPushClient({
      keys,
      subject: "mailto:ops@example.test",
      fetchImpl: async () => {
        throw new Error("ECONNRESET");
      },
    });
    expect(await throwing.send(target, Buffer.from("x"))).toMatchObject({
      kind: "retryable",
      code: "web_push_network_error",
    });
  });

  it("refuses keys it cannot encrypt to without calling the push service", async () => {
    const { calls, fetchImpl } = capture(201);
    const client = new WebPushClient({ keys, subject: "mailto:ops@example.test", fetchImpl });
    expect(await client.send({ ...target, auth: "AAAA" }, Buffer.from("x"))).toMatchObject({
      kind: "rejected",
      code: "web_push_keys_invalid",
    });
    expect(calls).toHaveLength(0);
  });
});
