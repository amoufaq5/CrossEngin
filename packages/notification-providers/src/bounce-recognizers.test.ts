import { describe, expect, it } from "vitest";

import {
  recognizeAwsSmsEvent,
  recognizeMailgunEvent,
  recognizePostmarkEvent,
  recognizeSendGridEvents,
  recognizeVonageDeliveryReceipt,
  recognizeVonageVoiceEvent,
} from "./bounce-recognizers.js";
import { handleBounceWebhook, type BounceWebhookSource } from "./bounce-webhook.js";
import { signBody, snsNotification, TEST_TENANT_ID, TEST_WEBHOOK_SECRET } from "./test-fakes.js";

const NOW = new Date("2026-12-24T10:00:00Z");

function handle(
  source: BounceWebhookSource,
  body: string,
  transientSuppressionHours?: number,
): ReturnType<typeof handleBounceWebhook> {
  return handleBounceWebhook(
    {
      source,
      tenantId: TEST_TENANT_ID,
      body,
      signatureHeader: signBody(body, Math.floor(NOW.getTime() / 1000)),
      now: NOW,
    },
    {
      secretBytes: TEST_WEBHOOK_SECRET,
      ...(transientSuppressionHours !== undefined ? { transientSuppressionHours } : {}),
    },
  );
}

describe("every new source still needs the platform envelope", () => {
  it("refuses an unsigned SendGrid batch before reading it", () => {
    const body = JSON.stringify([{ event: "bounce", type: "bounce", email: "a@x.test" }]);
    const r = handleBounceWebhook(
      {
        source: "sendgrid",
        tenantId: TEST_TENANT_ID,
        body,
        signatureHeader: "t=1,v1=00",
        now: NOW,
      },
      { secretBytes: TEST_WEBHOOK_SECRET },
    );
    expect(r).toMatchObject({ accepted: false });
    expect(r.accepted ? null : r.refusal).toMatch(/signature|timestamp/);
  });
});

describe("SendGrid", () => {
  it("plans one row per suppressible event, skipping progress events, attributed to the provider", () => {
    const body = JSON.stringify([
      { event: "delivered", email: "ok@x.test" },
      {
        event: "bounce",
        type: "bounce",
        email: "Gone@X.test",
        status: "5.1.1",
        sg_message_id: "m1",
      },
      { event: "spamreport", email: "angry@x.test" },
      { event: "group_unsubscribe", email: "bye@x.test" },
      { event: "dropped", reason: "Bounced Address", email: "dead@x.test" },
      { event: "dropped", reason: "Spam Content", email: "content@x.test" },
      { event: "bounce", type: "bounce", email: "gone@x.test" },
    ]);
    const r = handle("sendgrid", body);
    if (!r.accepted) throw new Error(r.reason);
    expect(r.suppressions.map((s) => [s.recipientAddress, s.reason])).toEqual([
      ["gone@x.test", "hard_bounce"],
      ["angry@x.test", "spam_complaint"],
      ["bye@x.test", "unsubscribe"],
      ["dead@x.test", "hard_bounce"],
    ]);
    expect(r.suppressions[0]?.appliedBy).toBe("provider:sendgrid");
    expect(r.event.source).toBe("sendgrid");
  });

  it("a blocked bounce is transient and suppresses only when configured", () => {
    const body = JSON.stringify([{ event: "bounce", type: "blocked", email: "full@x.test" }]);
    expect(handle("sendgrid", body)).toMatchObject({
      accepted: false,
      refusal: "event_not_suppressible",
    });
    const r = handle("sendgrid", body, 24);
    expect(r.accepted && r.suppressions[0]?.reason).toBe("soft_bounce_exceeded");
  });

  it("refuses a batch with an unknown event or a suppressible event with no email", () => {
    expect(
      recognizeSendGridEvents(JSON.stringify([{ event: "exploded", email: "a@x.test" }])),
    ).toMatchObject({ ok: false, refusal: "payload_unrecognized" });
    expect(recognizeSendGridEvents(JSON.stringify([{ event: "spamreport" }]))).toMatchObject({
      ok: false,
      refusal: "recipient_missing",
    });
    expect(recognizeSendGridEvents("{}")).toMatchObject({
      ok: false,
      refusal: "payload_unrecognized",
    });
  });
});

describe("Mailgun", () => {
  const ev = (data: Record<string, unknown>): string =>
    JSON.stringify({
      signature: { timestamp: "1", token: "t", signature: "s" },
      "event-data": data,
    });
  it("reads severity and reason", () => {
    expect(
      recognizeMailgunEvent(
        ev({ event: "failed", severity: "permanent", reason: "bounce", recipient: "a@x.test" }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      recognizeMailgunEvent(
        ev({
          event: "failed",
          severity: "permanent",
          reason: "suppress-complaint",
          recipient: "a@x.test",
        }),
      ),
    ).toMatchObject({ ok: true, signals: [{ reason: "spam_complaint" }] });
    expect(
      recognizeMailgunEvent(
        ev({ event: "failed", severity: "permanent", reason: "generic", recipient: "a@x.test" }),
      ),
    ).toMatchObject({ ok: false, refusal: "event_not_suppressible" });
    expect(
      recognizeMailgunEvent(ev({ event: "failed", severity: "temporary", recipient: "a@x.test" })),
    ).toMatchObject({ ok: true, signals: [{ reason: "transient" }] });
    expect(
      recognizeMailgunEvent(ev({ event: "unsubscribed", recipient: "a@x.test" })),
    ).toMatchObject({ ok: true, signals: [{ reason: "unsubscribe" }] });
    expect(recognizeMailgunEvent(ev({ event: "delivered", recipient: "a@x.test" }))).toMatchObject({
      ok: false,
      refusal: "event_not_suppressible",
    });
    expect(recognizeMailgunEvent(ev({ event: "zapped", recipient: "a@x.test" }))).toMatchObject({
      ok: false,
      refusal: "payload_unrecognized",
    });
  });
  it("plans through the gate", () => {
    const r = handle(
      "mailgun",
      ev({
        event: "complained",
        recipient: "a@x.test",
        message: { headers: { "message-id": "mid" } },
      }),
    );
    expect(r.accepted && r.suppressions[0]).toMatchObject({
      reason: "spam_complaint",
      recipientAddress: "a@x.test",
    });
  });
});

describe("Postmark", () => {
  it("reads Bounce, SpamComplaint and SubscriptionChange", () => {
    expect(
      recognizePostmarkEvent(
        JSON.stringify({
          RecordType: "Bounce",
          Type: "HardBounce",
          Email: "a@x.test",
          MessageID: "m",
        }),
      ),
    ).toMatchObject({ ok: true, signals: [{ reason: "hard_bounce" }] });
    expect(
      recognizePostmarkEvent(
        JSON.stringify({ RecordType: "Bounce", Type: "Blocked", Email: "a@x.test" }),
      ),
    ).toMatchObject({ ok: false, refusal: "event_not_suppressible" });
    expect(
      recognizePostmarkEvent(
        JSON.stringify({ RecordType: "Bounce", Type: "Nope", Email: "a@x.test" }),
      ),
    ).toMatchObject({ ok: false, refusal: "payload_unrecognized" });
    expect(
      recognizePostmarkEvent(JSON.stringify({ RecordType: "SpamComplaint", Email: "a@x.test" })),
    ).toMatchObject({ ok: true, signals: [{ reason: "spam_complaint" }] });
    expect(
      recognizePostmarkEvent(
        JSON.stringify({
          RecordType: "SubscriptionChange",
          Recipient: "a@x.test",
          SuppressSending: true,
          SuppressionReason: "ManualSuppression",
        }),
      ),
    ).toMatchObject({ ok: true, signals: [{ reason: "unsubscribe" }] });
    expect(
      recognizePostmarkEvent(
        JSON.stringify({
          RecordType: "SubscriptionChange",
          Recipient: "a@x.test",
          SuppressSending: false,
          SuppressionReason: "HardBounce",
        }),
      ),
    ).toMatchObject({ ok: false, refusal: "event_not_suppressible" });
    expect(
      recognizePostmarkEvent(JSON.stringify({ RecordType: "Delivery", Recipient: "a@x.test" })),
    ).toMatchObject({ ok: false, refusal: "event_not_suppressible" });
  });
});

describe("Vonage delivery receipts", () => {
  it("reads JSON and form receipts and restores the +", () => {
    const json = JSON.stringify({
      msisdn: "971501234567",
      status: "failed",
      "err-code": "9",
      messageId: "v1",
    });
    const r = handle("vonage", json);
    expect(r.accepted && r.suppressions[0]).toMatchObject({
      channel: "sms",
      recipientAddress: "+971501234567",
      reason: "hard_bounce",
    });
    const form = "msisdn=971501234567&status=rejected&err-code=4&messageId=v2";
    expect(recognizeVonageDeliveryReceipt(form)).toMatchObject({
      ok: true,
      signals: [{ reason: "unsubscribe" }],
    });
  });
  it("suppresses nothing for a delivered receipt or a transient code", () => {
    expect(
      recognizeVonageDeliveryReceipt(
        JSON.stringify({ msisdn: "1", status: "delivered", "err-code": "0" }),
      ),
    ).toMatchObject({ ok: false, refusal: "event_not_suppressible" });
    expect(
      recognizeVonageDeliveryReceipt(
        JSON.stringify({ msisdn: "971501234567", status: "failed", "err-code": "2" }),
      ),
    ).toMatchObject({ ok: false, refusal: "event_not_suppressible" });
    expect(
      recognizeVonageDeliveryReceipt(
        JSON.stringify({ msisdn: "971501234567", status: "zz", "err-code": "9" }),
      ),
    ).toMatchObject({ ok: false, refusal: "payload_unrecognized" });
  });
});

describe("Vonage Voice call events (ADR-0624)", () => {
  const event = (fields: Record<string, unknown>): string =>
    JSON.stringify({
      uuid: "call-1",
      conversation_uuid: "CON-1",
      direction: "outbound",
      from: "447700900000",
      to: "971501234567",
      timestamp: "2026-12-24T10:00:00.000Z",
      ...fields,
    });

  it("suppresses a number Vonage reports does not exist or is out of service", () => {
    const r = handle("vonage_voice", event({ status: "failed", detail: "invalid_number" }));
    expect(r.accepted && r.suppressions[0]).toMatchObject({
      channel: "voice_call",
      recipientAddress: "+971501234567",
      reason: "hard_bounce",
    });
    expect(
      recognizeVonageVoiceEvent(event({ status: "rejected", detail: "number_out_of_service" })),
    ).toMatchObject({
      ok: true,
      signals: [
        {
          reason: "hard_bounce",
          event: {
            source: "vonage_voice",
            channel: "voice_call",
            addresses: ["+971501234567"],
            providerCode: "number_out_of_service",
          },
        },
      ],
    });
  });

  it("suppresses nothing for a busy line, an unanswered call, a completed call or our own fault", () => {
    for (const fields of [
      { status: "busy" },
      { status: "timeout" },
      { status: "unanswered", detail: "no_answer" },
      { status: "completed" },
      { status: "failed", detail: "restricted" },
      { status: "rejected", detail: "cannot_route" },
      { status: "failed" },
    ]) {
      expect(recognizeVonageVoiceEvent(event(fields))).toMatchObject({
        ok: false,
        refusal: "event_not_suppressible",
      });
    }
  });

  it("ignores an inbound call and refuses a body that is not a call event", () => {
    expect(
      recognizeVonageVoiceEvent(
        event({ status: "failed", detail: "invalid_number", direction: "inbound" }),
      ),
    ).toMatchObject({ ok: false, refusal: "event_not_suppressible" });
    expect(recognizeVonageVoiceEvent(JSON.stringify({ status: "failed" }))).toMatchObject({
      ok: false,
      refusal: "payload_unrecognized",
    });
    expect(recognizeVonageVoiceEvent(event({ status: "exploded" }))).toMatchObject({
      ok: false,
      refusal: "payload_unrecognized",
    });
    expect(
      recognizeVonageVoiceEvent(event({ status: "failed", detail: "invalid_number", to: "abc" })),
    ).toMatchObject({ ok: false, refusal: "recipient_missing" });
  });
});

describe("AWS End User Messaging SMS events", () => {
  const event = (status: string): string =>
    JSON.stringify({
      eventType: `TEXT_${status}`,
      messageStatus: status,
      destinationPhoneNumber: "+14255550156",
      messageId: "e-1",
      isFinal: true,
    });
  it("reads bare and SNS-wrapped events", () => {
    const r = handle("aws_sms", snsNotification(event("INVALID")));
    expect(r.accepted && r.suppressions[0]).toMatchObject({
      channel: "sms",
      recipientAddress: "+14255550156",
      reason: "hard_bounce",
    });
    expect(recognizeAwsSmsEvent(event("BLOCKED"))).toMatchObject({
      ok: true,
      signals: [{ reason: "unsubscribe" }],
    });
  });
  it("a content verdict suppresses nothing", () => {
    for (const s of ["SPAM", "CARRIER_BLOCKED", "DELIVERED", "TTL_EXPIRED"]) {
      expect(recognizeAwsSmsEvent(event(s))).toMatchObject({
        ok: false,
        refusal: "event_not_suppressible",
      });
    }
    expect(recognizeAwsSmsEvent(JSON.stringify({ eventType: "VOICE_COMPLETED" }))).toMatchObject({
      ok: false,
      refusal: "payload_unrecognized",
    });
    expect(
      recognizeAwsSmsEvent(JSON.stringify({ Type: "SubscriptionConfirmation" })),
    ).toMatchObject({ ok: false, refusal: "payload_unrecognized" });
  });
});
