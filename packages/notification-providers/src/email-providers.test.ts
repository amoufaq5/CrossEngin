import { describe, expect, it } from "vitest";

import type { EmailComposer } from "./email-ses.js";
import {
  cleanDisplayName,
  MailgunEmailSender,
  PostmarkEmailSender,
  SendGridEmailSender,
  sendGridErrorMessage,
} from "./email-providers.js";
import { FakeFetch, sendRequest, throwingFetch } from "./test-fakes.js";

const SECRET_BODY = "Patient MRN 4471 result is ready";
const compose: EmailComposer = () => ({
  subject: "Your notice",
  textBody: SECRET_BODY,
  htmlBody: "<p>notice</p>",
  fromName: "Acme Clinic",
  replyTo: "help@acme.test",
  headers: [
    { name: "List-Unsubscribe", value: "<https://x.test/u>" },
    { name: "Bcc", value: "spy@evil.test" },
  ],
});
const SG_KEY = "SG.abcdefghijklmnop.qrstuvwxyzABCDEFGHIJ0123456789";
const MG_KEY = "key-0123456789abcdef0123456789ab";
const PM_TOKEN = "11111111-2222-3333-4444-555555555555";

describe("SendGridEmailSender", () => {
  const make = (f: FakeFetch): SendGridEmailSender =>
    new SendGridEmailSender({
      apiKey: SG_KEY,
      fromAddress: "no-reply@acme.test",
      fetchImpl: f.fn,
      compose,
    });

  it("refuses a malformed key or sender at construction", () => {
    expect(() => new SendGridEmailSender({ apiKey: "nope", fromAddress: "a@b.test" })).toThrow(
      /API key/,
    );
    expect(() => new SendGridEmailSender({ apiKey: SG_KEY, fromAddress: "a b" })).toThrow(
      /fromAddress/,
    );
  });

  it("posts v3 mail/send with custom args and filtered headers, and reads X-Message-Id", async () => {
    const f = new FakeFetch([{ status: 202, body: "", headers: { "X-Message-Id": "sg-123" } }]);
    const r = await make(f).send(sendRequest());
    expect(r).toMatchObject({
      outcome: "delivered",
      provider: "sendgrid",
      providerMessageId: "sg-123",
      httpStatus: 202,
    });
    const req = f.only;
    expect(req.url).toBe("https://api.sendgrid.com/v3/mail/send");
    expect(req.headers["authorization"]).toBe(`Bearer ${SG_KEY}`);
    const body = JSON.parse(req.body ?? "") as Record<string, unknown>;
    expect(body["from"]).toEqual({ email: "no-reply@acme.test", name: "Acme Clinic" });
    expect(body["reply_to"]).toEqual({ email: "help@acme.test" });
    expect(body["headers"]).toEqual({ "List-Unsubscribe": "<https://x.test/u>" });
    expect(
      (body["personalizations"] as Record<string, unknown>[])[0]?.["custom_args"],
    ).toMatchObject({
      dispatch_id: sendRequest().dispatchId,
      tenant_id: sendRequest().tenantId,
      attempt: "1",
    });
  });

  it("classifies by status and honours Retry-After", async () => {
    const f = new FakeFetch([
      {
        status: 429,
        body: '{"errors":[{"message":"too many"}]}',
        headers: { "retry-after": "30" },
      },
    ]);
    const r = await make(f).send(sendRequest());
    expect(r).toMatchObject({
      outcome: "rate_limited",
      errorCode: "sendgrid_throttled",
      errorMessage: "too many",
      retryAfterMs: 30_000,
    });
    const f2 = new FakeFetch([
      { status: 401, body: "{}" },
      { status: 400, body: '{"errors":[]}' },
    ]);
    expect((await make(f2).send(sendRequest())).outcome).toBe("failed");
    const dropped = await make(f2).send(sendRequest());
    expect(dropped.outcome).toBe("dropped");
    expect(dropped.retryAfterMs).toBeUndefined();
  });

  it("refuses a non-email recipient and a wrong channel without calling SendGrid", async () => {
    const f = new FakeFetch();
    expect(
      (await make(f).send(sendRequest({ recipientAddress: "x@y.z\r\nBcc: a@b.c" }))).errorCode,
    ).toBe("recipient_not_an_email_address");
    expect((await make(f).send(sendRequest({ channel: "sms" }))).errorCode).toBe(
      "channel_mismatch",
    );
    expect(f.requests).toHaveLength(0);
  });

  it("lets a transport failure propagate", async () => {
    const s = new SendGridEmailSender({
      apiKey: SG_KEY,
      fromAddress: "a@b.test",
      fetchImpl: throwingFetch(),
    });
    await expect(s.send(sendRequest())).rejects.toThrow("ECONNRESET");
  });

  it("joins SendGrid's error messages", () => {
    expect(sendGridErrorMessage('{"errors":[{"message":"a"},{"message":"b"}]}')).toBe("a; b");
    expect(sendGridErrorMessage("nope")).toBeNull();
  });
});

describe("MailgunEmailSender", () => {
  const make = (f: FakeFetch): MailgunEmailSender =>
    new MailgunEmailSender({
      apiKey: MG_KEY,
      domain: "mg.acme.test",
      fromAddress: "no-reply@acme.test",
      fetchImpl: f.fn,
      compose,
    });

  it("posts the form with h: headers and v: variables under Basic auth", async () => {
    const f = new FakeFetch([
      { status: 200, body: '{"id":"<20261224.1@mg.acme.test>","message":"Queued. Thank you."}' },
    ]);
    const r = await make(f).send(sendRequest());
    expect(r).toMatchObject({
      outcome: "delivered",
      provider: "mailgun",
      providerMessageId: "<20261224.1@mg.acme.test>",
    });
    const req = f.only;
    expect(req.url).toBe("https://api.mailgun.net/v3/mg.acme.test/messages");
    expect(req.headers["authorization"]).toBe(
      `Basic ${Buffer.from(`api:${MG_KEY}`).toString("base64")}`,
    );
    const form = new URLSearchParams(req.body ?? "");
    expect(form.get("from")).toBe("Acme Clinic <no-reply@acme.test>");
    expect(form.get("h:Reply-To")).toBe("help@acme.test");
    expect(form.get("h:List-Unsubscribe")).toBe("<https://x.test/u>");
    expect(form.get("h:Bcc")).toBeNull();
    expect(form.get("v:dispatch_id")).toBe(sendRequest().dispatchId);
  });

  it("calls a 404 an unknown domain, our configuration", async () => {
    const r = await make(
      new FakeFetch([{ status: 404, body: '{"message":"Domain not found: mg.acme.test"}' }]),
    ).send(sendRequest());
    expect(r).toMatchObject({ outcome: "failed", errorCode: "mailgun_domain_not_found" });
  });

  it("refuses a malformed domain", () => {
    expect(
      () => new MailgunEmailSender({ apiKey: MG_KEY, domain: "x/../y", fromAddress: "a@b.test" }),
    ).toThrow(/domain/);
  });
});

describe("PostmarkEmailSender", () => {
  const make = (f: FakeFetch): PostmarkEmailSender =>
    new PostmarkEmailSender({
      serverToken: PM_TOKEN,
      fromAddress: "no-reply@acme.test",
      fetchImpl: f.fn,
      compose,
    });

  it("posts /email with Metadata and the server token", async () => {
    const f = new FakeFetch([
      { status: 200, body: '{"ErrorCode":0,"Message":"OK","MessageID":"pm-1"}' },
    ]);
    const r = await make(f).send(sendRequest());
    expect(r).toMatchObject({
      outcome: "delivered",
      provider: "postmark",
      providerMessageId: "pm-1",
    });
    expect(f.only.headers["x-postmark-server-token"]).toBe(PM_TOKEN);
    const body = JSON.parse(f.only.body ?? "") as Record<string, unknown>;
    expect(body["MessageStream"]).toBe("outbound");
    expect(body["Headers"]).toEqual([{ Name: "List-Unsubscribe", Value: "<https://x.test/u>" }]);
    expect(body["Metadata"]).toMatchObject({ dispatch_id: sendRequest().dispatchId });
  });

  it("reads ErrorCode: 406 is an inactive recipient, 10 is a bad token", async () => {
    const f = new FakeFetch([
      { status: 422, body: '{"ErrorCode":406,"Message":"inactive"}' },
      { status: 401, body: '{"ErrorCode":10,"Message":"bad token"}' },
      { status: 422, body: '{"ErrorCode":300,"Message":"invalid"}' },
    ]);
    expect(await make(f).send(sendRequest())).toMatchObject({
      outcome: "bounced_hard",
      errorCode: "postmark_406",
    });
    expect(await make(f).send(sendRequest())).toMatchObject({
      outcome: "failed",
      errorCode: "postmark_10",
    });
    expect(await make(f).send(sendRequest())).toMatchObject({
      outcome: "dropped",
      errorCode: "postmark_300",
    });
  });

  it("never puts the body into an error message", async () => {
    const f = new FakeFetch([{ status: 500, body: "" }]);
    const r = await make(f).send(sendRequest());
    expect(r.errorMessage).not.toContain(SECRET_BODY);
  });

  it("accepts Postmark's documented test token", () => {
    expect(
      () => new PostmarkEmailSender({ serverToken: "POSTMARK_API_TEST", fromAddress: "a@b.test" }),
    ).not.toThrow();
    expect(() => new PostmarkEmailSender({ serverToken: "x", fromAddress: "a@b.test" })).toThrow(
      /token/,
    );
  });
});

describe("cleanDisplayName", () => {
  it("removes what could end a phrase or a header", () => {
    expect(cleanDisplayName(' Acme "Clinic" <x>\r\n')).toBe("Acme Clinic x");
    expect(cleanDisplayName("  ")).toBeNull();
  });
});
