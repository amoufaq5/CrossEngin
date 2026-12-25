import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import { planRetry } from "./delivery-plan.js";
import {
  NOTIFICATION_PROVIDER_CANDIDATES,
  NotificationProviderConfigRefused,
  buildSenderRegistryFromEnv,
  deliverableChannels,
  formatProviderSelections,
} from "./delivery-senders-env.js";
import {
  formatNotificationChannelSurvey,
  surveyNotificationChannels,
} from "./notification-channel-survey.js";

/*
 * ADR-0605: one provider per channel, chosen by NOTIFICATION_<CHANNEL>_PROVIDER or inferred from the
 * one provider whose variables are present, and a configuration that cannot be served as written
 * refuses the boot.
 */

const SES: NodeJS.ProcessEnv = {
  SES_REGION: "eu-west-1",
  SES_FROM_ADDRESS: "notices@example.com",
  SES_CONFIGURATION_SET: "crossengin-events",
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "0123456789abcdefghij0123456789abcdefghij",
};
const SENDGRID: NodeJS.ProcessEnv = {
  SENDGRID_API_KEY: "SG.selectionfixture.notarealsecretvalue",
  SENDGRID_FROM_ADDRESS: "notices@example.com",
};
const MAILGUN: NodeJS.ProcessEnv = {
  MAILGUN_API_KEY: "mailgun-fixture-key-0001",
  MAILGUN_DOMAIN: "mg.example.com",
  MAILGUN_FROM_ADDRESS: "notices@mg.example.com",
};
const POSTMARK: NodeJS.ProcessEnv = {
  POSTMARK_SERVER_TOKEN: "POSTMARK_API_TEST",
  POSTMARK_FROM_ADDRESS: "notices@example.com",
};
const SMTP: NodeJS.ProcessEnv = {
  SMTP_HOST: "mail.example.com",
  SMTP_FROM_ADDRESS: "notices@example.com",
};
const VONAGE: NodeJS.ProcessEnv = {
  VONAGE_API_KEY: "abcd1234",
  VONAGE_API_SECRET: "fixture-secret",
  VONAGE_SMS_FROM: "+15555550100",
};
const SNS: NodeJS.ProcessEnv = {
  SNS_REGION: "eu-west-1",
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "0123456789abcdefghij0123456789abcdefghij",
};
const AWS_SMS: NodeJS.ProcessEnv = {
  ...SNS,
  SNS_REGION: undefined,
  AWS_SMS_REGION: "eu-west-1",
  AWS_SMS_CONFIGURATION_SET: "notices",
};
const BIRD: NodeJS.ProcessEnv = { BIRD_API_KEY: "bk_eu1_fixturekeyvalue" };
const TWILIO: NodeJS.ProcessEnv = {
  TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000",
  TWILIO_API_KEY_SID: "SK00000000000000000000000000000000",
  TWILIO_API_KEY_SECRET: "shh",
  TWILIO_FROM_NUMBER: "+15555550100",
  TWILIO_STATUS_CALLBACK_URL: "https://api.example.com/v1/notifications/bounces",
};

const P256 = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const RSA = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const APNS: NodeJS.ProcessEnv = {
  APNS_TEAM_ID: "ABCDE12345",
  APNS_KEY_ID: "KEY1234567",
  APNS_PRIVATE_KEY: P256.privateKey,
  APNS_TOPIC: "com.example.app",
};
const VONAGE_VOICE: NodeJS.ProcessEnv = {
  VONAGE_APPLICATION_ID: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  VONAGE_PRIVATE_KEY: RSA.privateKey,
  VONAGE_VOICE_FROM_NUMBER: "+15555550101",
};

function refusal(env: NodeJS.ProcessEnv): NotificationProviderConfigRefused {
  try {
    buildSenderRegistryFromEnv(env);
  } catch (error) {
    if (error instanceof NotificationProviderConfigRefused) return error;
    throw error;
  }
  throw new Error("expected the configuration to be refused");
}

describe("choosing one provider per channel", () => {
  it("infers the one email provider whose variables are present", () => {
    const { registry, report } = buildSenderRegistryFromEnv(SENDGRID);
    expect(registry.for("email")?.provider).toBe("sendgrid");
    expect(report.selections).toEqual([
      { channel: "email", provider: "sendgrid", how: "inferred" },
    ]);
  });

  it("builds every provider ADR-0605 added from its own variables", () => {
    const cases: readonly [NodeJS.ProcessEnv, string, string][] = [
      [SMTP, "email", "smtp_relay"],
      [MAILGUN, "email", "mailgun"],
      [POSTMARK, "email", "postmark"],
      [VONAGE, "sms", "vonage"],
      [SNS, "sms", "aws_sns"],
      [AWS_SMS, "sms", "aws_pinpoint"],
      [BIRD, "sms", "messagebird"],
      [APNS, "push_mobile", "apns"],
      [VONAGE_VOICE, "voice_call", "vonage_voice"],
    ];
    for (const [env, channel, provider] of cases) {
      const { registry } = buildSenderRegistryFromEnv(env);
      expect(registry.for(channel as "email")?.provider, provider).toBe(provider);
    }
  });

  it("refuses the boot when two email providers are configured and none is declared", () => {
    const error = refusal({ ...SES, ...SENDGRID });
    expect(error.reasons.join(" ")).toContain("ses and sendgrid");
    expect(error.reasons.join(" ")).toContain("NOTIFICATION_EMAIL_PROVIDER");
  });

  it("serves the declared provider and names the settings it ignores", () => {
    const { registry, report } = buildSenderRegistryFromEnv({
      ...SES,
      ...SENDGRID,
      NOTIFICATION_EMAIL_PROVIDER: "ses",
    });
    expect(registry.for("email")?.provider).toBe("ses");
    expect(report.selections).toContainEqual({
      channel: "email",
      provider: "ses",
      how: "declared",
    });
    expect(report.skipped.some((s) => s.includes("sendgrid settings beside it are ignored"))).toBe(
      true,
    );
  });

  it("refuses a declared provider this binary does not build, naming the ones it does", () => {
    const error = refusal({ NOTIFICATION_SMS_PROVIDER: "sendgrid" });
    expect(error.reasons[0]).toContain("names no sms provider");
    expect(error.reasons[0]).toContain("twilio, vonage, aws_sns, aws_pinpoint, messagebird, none");
  });

  it("refuses a declared provider that is not configured, naming what is missing", () => {
    const error = refusal({
      NOTIFICATION_EMAIL_PROVIDER: "mailgun",
      MAILGUN_API_KEY: "mailgun-fixture-key-0001",
    });
    expect(error.reasons[0]).toContain("MAILGUN_DOMAIN");
    expect(error.reasons[0]).toContain("MAILGUN_FROM_ADDRESS");
  });

  it("refuses a newly added provider configured halfway even when it was only inferred", () => {
    const error = refusal({ SENDGRID_API_KEY: "SG.selectionfixture.notarealsecretvalue" });
    expect(error.reasons[0]).toContain("SENDGRID_FROM_ADDRESS");
  });

  it("keeps a halfway SES configuration a warning, as every boot before ADR-0605 did", () => {
    const { registry, report } = buildSenderRegistryFromEnv({ SES_REGION: "eu-west-1" });
    expect(registry.for("email")).toBeNull();
    expect(report.skipped.some((s) => s.includes("email (SES)"))).toBe(true);
  });

  it("refuses a declared legacy provider that is not configured, because the operator asked for it", () => {
    expect(() => buildSenderRegistryFromEnv({ NOTIFICATION_EMAIL_PROVIDER: "ses" })).toThrow(
      NotificationProviderConfigRefused,
    );
  });

  it("turns a channel off with none, whatever is configured beside it", () => {
    const { registry, report } = buildSenderRegistryFromEnv({
      ...SES,
      NOTIFICATION_EMAIL_PROVIDER: "none",
    });
    expect(registry.for("email")).toBeNull();
    expect(report.skipped.some((s) => s.includes("ses settings beside it are ignored"))).toBe(true);
  });

  it("does not read the shared AWS credentials as evidence for SES, SNS or End User Messaging", () => {
    const { registry, report } = buildSenderRegistryFromEnv({
      AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "0123456789abcdefghij0123456789abcdefghij",
    });
    expect(registry.channels()).toEqual(["in_app"]);
    expect(report.skipped).toEqual([]);
    for (const candidates of Object.values(NOTIFICATION_PROVIDER_CANDIDATES)) {
      for (const c of candidates) expect(c.presence).not.toContain("AWS_ACCESS_KEY_ID");
    }
  });

  it("lets SES and SNS share one set of AWS credentials on different channels", () => {
    const { registry } = buildSenderRegistryFromEnv({ ...SES, SNS_REGION: "eu-west-1" });
    expect(registry.for("email")?.provider).toBe("ses");
    expect(registry.for("sms")?.provider).toBe("aws_sns");
  });

  it("refuses Twilio and Vonage together, and serves either once one is declared", () => {
    expect(refusal({ ...TWILIO, ...VONAGE }).reasons[0]).toContain("twilio and vonage");
    expect(
      buildSenderRegistryFromEnv({
        ...TWILIO,
        ...VONAGE,
        NOTIFICATION_SMS_PROVIDER: "vonage",
      }).registry.for("sms")?.provider,
    ).toBe("vonage");
  });

  it("chooses Expo only by declaration, because it needs no credential", () => {
    expect(buildSenderRegistryFromEnv({}).registry.for("push_mobile")).toBeNull();
    expect(
      buildSenderRegistryFromEnv({ NOTIFICATION_PUSH_PROVIDER: "expo" }).registry.for("push_mobile")
        ?.provider,
    ).toBe("expo");
  });

  it("registers a native push provider and, with no token store, says no notice can reach it", () => {
    const { registry, report } = buildSenderRegistryFromEnv(APNS);
    expect(registry.for("push_mobile")?.provider).toBe("apns");
    expect(deliverableChannels(registry)).not.toContain("push_mobile");
    expect(
      report.skipped.some(
        (s) => s.includes("push_mobile (apns)") && s.includes("no Postgres store"),
      ),
    ).toBe(true);
  });

  it("refuses an SMTP username without a password rather than sending unauthenticated", () => {
    expect(refusal({ ...SMTP, SMTP_USERNAME: "relay" }).reasons[0]).toContain("go together");
  });

  it("refuses credentials over a plaintext SMTP connection", () => {
    const error = refusal({
      ...SMTP,
      SMTP_SECURITY: "none",
      SMTP_USERNAME: "relay",
      SMTP_PASSWORD: "pw-fixture",
    });
    expect(error.reasons[0]).toContain("cleartext");
  });

  it("never puts a credential's value into a refusal or a warning", () => {
    const secrets = [
      SENDGRID.SENDGRID_API_KEY,
      P256.privateKey.split("\n")[1],
      RSA.privateKey.split("\n")[1],
      "fixture-secret",
    ];
    const envs: NodeJS.ProcessEnv[] = [
      { SENDGRID_API_KEY: SENDGRID.SENDGRID_API_KEY },
      { ...APNS, APNS_TEAM_ID: "bad" },
      { ...VONAGE_VOICE, VONAGE_VOICE_FROM_NUMBER: "not-e164" },
      { ...VONAGE, VONAGE_SMS_FROM: "far-too-long-sender" },
    ];
    for (const env of envs) {
      const text = refusal(env).message;
      for (const s of secrets) expect(text).not.toContain(s as string);
    }
  });
});

describe("saying it", () => {
  it("names the provider behind each channel, and how it was chosen", () => {
    const { report } = buildSenderRegistryFromEnv({
      ...SENDGRID,
      ...TWILIO,
      NOTIFICATION_SMS_PROVIDER: "twilio",
    });
    expect(formatProviderSelections(report.selections)).toBe(
      "[notify] providers: email via sendgrid (inferred), sms via twilio (declared)",
    );
    expect(formatProviderSelections([])).toContain("none configured");
  });

  it("puts the provider into the channel survey", () => {
    const [first] = formatNotificationChannelSurvey(
      surveyNotificationChannels({
        registeredChannels: ["in_app", "email"],
        mountedProducers: new Set(["design_review_decision"]),
        drainMounted: true,
        storeKind: "pg",
        consoleLinks: false,
        providers: { email: "postmark" },
      }),
    );
    expect(first?.line).toContain("email via postmark");
  });
});

describe("honouring Retry-After", () => {
  const now = new Date("2026-12-24T00:00:00.000Z");

  it("moves the next attempt later when the provider asks for longer than the ladder", () => {
    const retry = planRetry({
      outcome: "rate_limited",
      attemptNumber: 1,
      now,
      retryAfterMs: 600_000,
    });
    expect(retry.nextRetryAt).toBe("2026-12-24T00:10:00.000Z");
  });

  it("never moves it earlier, so Retry-After: 0 cannot become a hot loop", () => {
    const ladder = planRetry({ outcome: "rate_limited", attemptNumber: 1, now });
    expect(
      planRetry({ outcome: "rate_limited", attemptNumber: 1, now, retryAfterMs: 0 }).nextRetryAt,
    ).toBe(ladder.nextRetryAt);
    expect(
      planRetry({ outcome: "rate_limited", attemptNumber: 1, now, retryAfterMs: 1 }).nextRetryAt,
    ).toBe(ladder.nextRetryAt);
  });

  it("caps a provider's ask at the ladder's own hour", () => {
    const retry = planRetry({
      outcome: "rate_limited",
      attemptNumber: 1,
      now,
      retryAfterMs: 86_400_000,
    });
    expect(retry.nextRetryAt).toBe("2026-12-24T01:00:00.000Z");
  });

  it("changes nothing for an outcome that is not retried", () => {
    expect(
      planRetry({ outcome: "dropped", attemptNumber: 1, now, retryAfterMs: 600_000 }).shouldRetry,
    ).toBe(false);
  });
});
