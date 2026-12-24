import { describe, expect, it } from "vitest";

import {
  AWS_EUM_SEND_TARGET,
  AwsEumSmsSender,
  BirdSmsSender,
  SnsSmsSender,
  VonageSmsSender,
  xmlText,
} from "./sms-providers.js";
import { FakeFetch, sendRequest } from "./test-fakes.js";

const CREDENTIALS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
};
const NOW = new Date("2026-12-24T10:00:00Z");
const sms = (overrides = {}): ReturnType<typeof sendRequest> =>
  sendRequest({ channel: "sms", recipientAddress: "+971501234567", ...overrides });
const compose = (): string => "Your notice is ready";

describe("VonageSmsSender", () => {
  const make = (f: FakeFetch): VonageSmsSender =>
    new VonageSmsSender({
      apiKey: "abcd1234",
      apiSecret: "secretsecret",
      from: "CrossEngin",
      fetchImpl: f.fn,
      compose,
      statusCallbackUrl: "https://edge.test/dlr",
    });

  it("posts the form without the +, with client-ref and callback", async () => {
    const f = new FakeFetch([
      { status: 200, body: '{"message-count":"1","messages":[{"status":"0","message-id":"v-1"}]}' },
    ]);
    const r = await make(f).send(sms());
    expect(r).toMatchObject({
      outcome: "delivered",
      provider: "vonage",
      providerMessageId: "v-1",
      smsSegments: 1,
    });
    const form = new URLSearchParams(f.only.body ?? "");
    expect(form.get("to")).toBe("971501234567");
    expect(form.get("client-ref")).toBe(sendRequest().dispatchId);
    expect(form.get("callback")).toBe("https://edge.test/dlr");
    expect(form.get("type")).toBeNull();
  });

  it("sends a non-ASCII body as unicode", async () => {
    const f = new FakeFetch([
      { status: 200, body: '{"messages":[{"status":"0","message-id":"v"}]}' },
    ]);
    await new VonageSmsSender({
      apiKey: "abcd1234",
      apiSecret: "secretsecret",
      from: "+15550000000",
      fetchImpl: f.fn,
      compose: () => "إشعار",
    }).send(sms());
    expect(new URLSearchParams(f.only.body ?? "").get("type")).toBe("unicode");
  });

  it("classifies a 200 whose part status is not 0", async () => {
    const f = new FakeFetch([
      {
        status: 200,
        body: '{"messages":[{"status":"1","error-text":"Throughput Rate Exceeded"}]}',
      },
      { status: 200, body: '{"messages":[{"status":"7","error-text":"Number barred"}]}' },
      { status: 200, body: '{"messages":[{"status":"4","error-text":"Bad Credentials"}]}' },
      { status: 200, body: '{"messages":[{"status":"5","error-text":"Internal Error"}]}' },
      { status: 200, body: '{"messages":[{"status":"3","error-text":"Invalid to"}]}' },
    ]);
    const s = make(f);
    expect((await s.send(sms())).outcome).toBe("rate_limited");
    expect((await s.send(sms())).outcome).toBe("bounced_hard");
    expect((await s.send(sms())).outcome).toBe("failed");
    expect((await s.send(sms())).outcome).toBe("failed");
    expect((await s.send(sms())).outcome).toBe("dropped");
  });

  it("refuses a recipient that is not E.164", async () => {
    const f = new FakeFetch();
    expect((await make(f).send(sms({ recipientAddress: "0501234567" }))).errorCode).toBe(
      "recipient_not_e164",
    );
    expect(f.requests).toHaveLength(0);
  });
});

describe("SnsSmsSender", () => {
  const make = (f: FakeFetch, extra = {}): SnsSmsSender =>
    new SnsSmsSender({
      region: "eu-west-1",
      credentials: CREDENTIALS,
      fetchImpl: f.fn,
      compose,
      clock: () => NOW,
      ...extra,
    });

  it("signs a Publish for service sns and marks it Transactional", async () => {
    const f = new FakeFetch([
      {
        status: 200,
        body: "<PublishResponse><PublishResult><MessageId>m-1</MessageId></PublishResult></PublishResponse>",
      },
    ]);
    const r = await make(f, { senderId: "ACME" }).send(sms());
    expect(r).toMatchObject({
      outcome: "delivered",
      provider: "aws_sns",
      providerMessageId: "m-1",
    });
    expect(f.only.url).toBe("https://sns.eu-west-1.amazonaws.com/");
    expect(f.only.headers["authorization"]).toMatch(
      /Credential=AKIDEXAMPLE\/20261224\/eu-west-1\/sns\/aws4_request/,
    );
    const form = new URLSearchParams(f.only.body ?? "");
    expect(form.get("Action")).toBe("Publish");
    expect(form.get("PhoneNumber")).toBe("+971501234567");
    expect(form.get("MessageAttributes.entry.1.Value.StringValue")).toBe("Transactional");
    expect(form.get("MessageAttributes.entry.2.Name")).toBe("AWS.SNS.SMS.SenderID");
  });

  it("reads the XML error code: OptedOut is suppressed, Throttling is rate limited", async () => {
    const err = (code: string, status = 400): { status: number; body: string } => ({
      status,
      body: `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>m &amp; n</Message></Error></ErrorResponse>`,
    });
    const f = new FakeFetch([
      err("OptedOut"),
      err("Throttling"),
      err("AuthorizationError", 403),
      err("InvalidParameter"),
    ]);
    const s = make(f);
    expect(await s.send(sms())).toMatchObject({
      outcome: "suppressed",
      errorCode: "aws_sns_opted_out",
      errorMessage: "m & n",
    });
    expect((await s.send(sms())).outcome).toBe("rate_limited");
    expect((await s.send(sms())).outcome).toBe("failed");
    expect((await s.send(sms())).outcome).toBe("dropped");
  });

  it("refuses a bad region at construction", () => {
    expect(() => new SnsSmsSender({ region: "nowhere", credentials: CREDENTIALS })).toThrow(
      /region/,
    );
  });

  it("xmlText unescapes and bounds", () => {
    expect(xmlText("<A>x &lt;y&gt;</A>", "A")).toBe("x <y>");
    expect(xmlText("<A></A>", "A")).toBeNull();
  });
});

describe("AwsEumSmsSender", () => {
  const make = (f: FakeFetch): AwsEumSmsSender =>
    new AwsEumSmsSender({
      region: "us-east-1",
      credentials: CREDENTIALS,
      fetchImpl: f.fn,
      compose,
      clock: () => NOW,
      configurationSetName: "ce-events",
    });

  it("sends SendTextMessage with the target signed and the context set", async () => {
    const f = new FakeFetch([{ status: 200, body: '{"MessageId":"e-1"}' }]);
    const r = await make(f).send(sms());
    expect(r).toMatchObject({
      outcome: "delivered",
      provider: "aws_pinpoint",
      providerMessageId: "e-1",
    });
    expect(f.only.headers["x-amz-target"]).toBe(AWS_EUM_SEND_TARGET);
    expect(f.only.headers["authorization"]).toMatch(
      /SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-target/,
    );
    const body = JSON.parse(f.only.body ?? "") as Record<string, unknown>;
    expect(body).toMatchObject({
      DestinationPhoneNumber: "+971501234567",
      MessageType: "TRANSACTIONAL",
      ConfigurationSetName: "ce-events",
    });
  });

  it("calls an opted-out destination suppressed and a throttle rate limited", async () => {
    const f = new FakeFetch([
      {
        status: 400,
        body: '{"__type":"com.amazon#ConflictException","message":"opted out","Reason":"DESTINATION_PHONE_NUMBER_OPTED_OUT"}',
      },
      {
        status: 400,
        body: '{"__type":"ThrottlingException","message":"slow"}',
        headers: { "retry-after": "2" },
      },
      { status: 400, body: '{"__type":"ValidationException","message":"bad"}' },
    ]);
    const s = make(f);
    expect((await s.send(sms())).outcome).toBe("suppressed");
    expect(await s.send(sms())).toMatchObject({ outcome: "rate_limited", retryAfterMs: 2000 });
    expect((await s.send(sms())).outcome).toBe("dropped");
  });
});

describe("BirdSmsSender", () => {
  const KEY = "bk_eu1_0123456789abcdef";
  const make = (f: FakeFetch): BirdSmsSender =>
    new BirdSmsSender({ apiKey: KEY, from: "+15550001111", fetchImpl: f.fn, compose });

  it("derives the regional host from the key and sends an idempotency key without the attempt", async () => {
    const f = new FakeFetch([
      { status: 202, body: '{"id":"b-1","status":"accepted","segments":{"count":2}}' },
      { status: 202, body: '{"id":"b-1","status":"accepted"}' },
    ]);
    const r = await make(f).send(sms());
    expect(r).toMatchObject({
      outcome: "delivered",
      provider: "messagebird",
      providerMessageId: "b-1",
      smsSegments: 2,
    });
    expect(f.requests[0]?.url).toBe("https://eu1.platform.bird.com/v1/sms/messages");
    expect(f.requests[0]?.headers["authorization"]).toBe(`Bearer ${KEY}`);
    await make(f).send(sms({ attemptNumber: 2 }));
    expect(f.requests[1]?.headers["idempotency-key"]).toBe(
      f.requests[0]?.headers["idempotency-key"],
    );
    expect(JSON.parse(f.requests[0]?.body ?? "")).toMatchObject({
      category: "transactional",
      to: "+971501234567",
    });
  });

  it("classifies by the error type", async () => {
    const e = (type: string, status: number): { status: number; body: string } => ({
      status,
      body: JSON.stringify({ error: { type, code: "E1", message: type } }),
    });
    const f = new FakeFetch([
      e("billing_error", 402),
      e("rate_limit_error", 429),
      e("validation_error", 422),
    ]);
    const s = make(f);
    expect(await s.send(sms())).toMatchObject({
      outcome: "failed",
      errorCode: "bird_billing_error",
    });
    expect((await s.send(sms())).outcome).toBe("rate_limited");
    expect((await s.send(sms())).outcome).toBe("dropped");
  });

  it("refuses a key that names no region", () => {
    expect(() => new BirdSmsSender({ apiKey: "abcdef" })).toThrow(/regional Bird key/);
  });
});
