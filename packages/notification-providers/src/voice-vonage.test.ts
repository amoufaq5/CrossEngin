import { createVerify, generateKeyPairSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import { FakeFetch, sendRequest } from "./test-fakes.js";
import { VonageVoiceSender } from "./voice-vonage.js";

const RSA = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = RSA.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const APP = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const call = (o = {}): ReturnType<typeof sendRequest> =>
  sendRequest({ channel: "voice_call", recipientAddress: "+971501234567", ...o });

describe("VonageVoiceSender", () => {
  const make = (f: FakeFetch): VonageVoiceSender =>
    new VonageVoiceSender({
      applicationId: APP,
      privateKeyPem: PEM,
      fromNumber: "+15550001111",
      fetchImpl: f.fn,
      eventUrl: "https://edge.test/events",
      compose: () => "A notice\u0007 is waiting",
    });

  it("places a call with an inline talk NCCO under a verifiable application JWT", async () => {
    const f = new FakeFetch([{ status: 201, body: '{"uuid":"call-1","status":"started"}' }]);
    const r = await make(f).send(call());
    expect(r).toMatchObject({
      outcome: "delivered",
      provider: "vonage_voice",
      providerMessageId: "call-1",
    });
    const body = JSON.parse(f.only.body ?? "") as Record<string, unknown>;
    expect(body["to"]).toEqual([{ type: "phone", number: "971501234567" }]);
    expect(body["ncco"]).toEqual([
      { action: "talk", text: "A notice  is waiting", language: "en-US", loop: 2 },
    ]);
    expect(body["event_url"]).toEqual(["https://edge.test/events"]);
    const [h, c, s] = (f.only.headers["authorization"] ?? "").replace("Bearer ", "").split(".");
    expect(JSON.parse(Buffer.from(c ?? "", "base64url").toString())).toMatchObject({
      application_id: APP,
    });
    const v = createVerify("RSA-SHA256");
    v.update(`${h ?? ""}.${c ?? ""}`);
    expect(v.verify(RSA.publicKey, Buffer.from(s ?? "", "base64url"))).toBe(true);
  });

  it("classifies by status", async () => {
    const f = new FakeFetch([
      { status: 401, body: '{"title":"Unauthorized"}' },
      { status: 400, body: '{"title":"Bad Request"}' },
    ]);
    expect(await make(f).send(call())).toMatchObject({
      outcome: "failed",
      errorMessage: "Unauthorized",
    });
    expect((await make(f).send(call())).outcome).toBe("dropped");
  });

  it("refuses an EC key, a bad application id and a plain-http event url", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    expect(
      () =>
        new VonageVoiceSender({
          applicationId: APP,
          privateKeyPem: ec,
          fromNumber: "+15550001111",
        }),
    ).toThrow(/RSA/);
    expect(
      () =>
        new VonageVoiceSender({
          applicationId: "x",
          privateKeyPem: PEM,
          fromNumber: "+15550001111",
        }),
    ).toThrow(/UUID/);
    expect(
      () =>
        new VonageVoiceSender({
          applicationId: APP,
          privateKeyPem: PEM,
          fromNumber: "+15550001111",
          eventUrl: "http://x",
        }),
    ).toThrow(/https/);
  });
});
