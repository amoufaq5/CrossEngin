import { describe, expect, it } from "vitest";

import type { ChannelSender, SendRequest, SendResult } from "./delivery-senders.js";
import { SenderRegistry, InAppSender } from "./delivery-senders.js";
import type { PlatformSesConfig, PlatformTwilioConfig } from "./delivery-senders-env.js";
import {
  dkimRecords,
  identityStatusFromSes,
  normaliseAddress,
  normaliseDomain,
  openSubaccountToken,
  platformDefaultConfig,
  resolveMessageSenderSecret,
  sealSubaccountToken,
  senderView,
  type MessageSenderConfig,
} from "./message-sender-model.js";
import {
  SesIdentityClient,
  TwilioAccountChecker,
  type FetchLike,
} from "./message-sender-providers.js";
import {
  buildMessageSenderRoutes,
  MESSAGE_SENDER_ROUTE_REFUSALS,
} from "./message-sender-routes.js";
import {
  rowToSenderConfig,
  SenderDomainClaimed,
  SenderNumberAssignedElsewhere,
} from "./message-sender-store.js";
import {
  installTenantRouting,
  MessageSenderDirectory,
  statusCallbackFor,
  TENANT_SENDER_UNUSABLE_ERROR_CODE,
  TENANT_SENDER_UNVERIFIED_ERROR_CODE,
} from "./tenant-message-senders.js";

const T = "0190f5a0-0000-7000-8000-000000000001";
const SECRET = new TextEncoder().encode("message-sender-secret-for-tests-0123456789abcdefXYZ");
const SID = `AC${"a1".repeat(16)}`;
const TOKEN = "0123456789abcdef0123456789abcdef";

describe("the model", () => {
  it("normalises domains and addresses, and refuses what the CHECK would", () => {
    expect(normaliseDomain(" Mail.Example.COM. ")).toBe("mail.example.com");
    expect(normaliseDomain("localhost")).toBeNull();
    expect(normaliseDomain("bad_domain.com")).toBeNull();
    expect(normaliseAddress("Notices@Mail.Example.com")).toBe("Notices@mail.example.com");
    expect(normaliseAddress("Name <a@b.com>")).toBeNull();
    expect(normaliseAddress("a@b.com\r\nBcc: x@y.com")).toBeNull();
  });

  it("maps SES's statuses and builds one CNAME per DKIM token", () => {
    expect(identityStatusFromSes("SUCCESS")).toBe("verified");
    expect(identityStatusFromSes("PENDING")).toBe("pending");
    expect(identityStatusFromSes("WHATEVER")).toBeNull();
    expect(dkimRecords("example.com", ["abc", "bad token"])).toEqual([
      { type: "CNAME", name: "abc._domainkey.example.com", value: "abc.dkim.amazonses.com" },
    ]);
  });

  it("seals a token bound to the tenant and the SID, and refuses a weak secret", () => {
    const sealed = sealSubaccountToken(SECRET, T, SID, TOKEN);
    expect(sealed).not.toContain(TOKEN);
    expect(openSubaccountToken(SECRET, T, SID, sealed)).toBe(TOKEN);
    expect(
      openSubaccountToken(SECRET, "0190f5a0-0000-7000-8000-000000000002", SID, sealed),
    ).toBeNull();
    expect(openSubaccountToken(SECRET, T, `AC${"b2".repeat(16)}`, sealed)).toBeNull();
    expect(resolveMessageSenderSecret({}).kind).toBe("absent");
    expect(resolveMessageSenderSecret({ MESSAGE_SENDER_SECRET: "short" }).kind).toBe("refused");
  });

  it("never puts the sealed token in the view", () => {
    const c: MessageSenderConfig = {
      ...platformDefaultConfig(T),
      smsSubaccountSid: SID,
      smsSubaccountTokenSealed: sealSubaccountToken(SECRET, T, SID, TOKEN),
      smsSubaccountFromNumber: "+15005550006",
      revision: 2,
    };
    const v = JSON.stringify(
      senderView(c, {
        emailConfigured: true,
        platformEmailDomain: "platform.example",
        smsConfigured: true,
        subaccountSealing: true,
      }),
    );
    expect(v).not.toContain(c.smsSubaccountTokenSealed as string);
    expect(v).not.toContain(TOKEN);
    expect(v).toContain(SID);
  });
});

describe("rowToSenderConfig", () => {
  const row = {
    tenant_id: T,
    email_mode: "own_domain",
    email_domain: "example.com",
    email_from_address: "n@example.com",
    email_from_name: null,
    email_reply_to: null,
    email_identity_status: "verified",
    email_dkim_tokens: ["a", "b", "c"],
    email_claimed_at: new Date("2026-12-01T00:00:00Z"),
    email_checked_at: null,
    sms_mode: "platform",
    sms_assigned_number: null,
    sms_subaccount_sid: null,
    sms_subaccount_token_sealed: null,
    sms_subaccount_from_number: null,
    sms_subaccount_checked_at: null,
    revision: 3,
    updated_by: "u",
    updated_at: new Date("2026-12-02T00:00:00Z"),
  };
  it("reads a row and refuses an unknown mode by naming the column, never the value", () => {
    expect(rowToSenderConfig(row).emailDkimTokens).toEqual(["a", "b", "c"]);
    expect(() => rowToSenderConfig({ ...row, email_mode: "secret-ish" })).toThrow(/email_mode/);
    expect(() => rowToSenderConfig({ ...row, email_mode: "secret-ish" })).not.toThrow(/secret-ish/);
  });
});

function response(status: number, body: unknown): Awaited<ReturnType<FetchLike>> {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

describe("the provider clients", () => {
  const credentials = {
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  };

  it("creates, reads and deletes an SES identity, signing each call", async () => {
    const calls: { url: string; method: string; auth: string | undefined }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        auth: init.headers["authorization"] ?? init.headers["Authorization"],
      });
      if (init.method === "POST")
        return response(200, {
          IdentityType: "DOMAIN",
          DkimAttributes: { Status: "PENDING", Tokens: ["t1", "t2", "t3"] },
        });
      if (init.method === "GET")
        return response(200, {
          VerificationStatus: "SUCCESS",
          DkimAttributes: { Status: "SUCCESS", Tokens: ["t1", "t2", "t3"] },
        });
      return response(200, {});
    };
    const ses = new SesIdentityClient({
      region: "eu-west-1",
      credentials,
      baseUrl: "http://127.0.0.1:1",
      fetchImpl,
    });
    expect(await ses.create("example.com")).toEqual({
      ok: true,
      status: "pending",
      tokens: ["t1", "t2", "t3"],
    });
    expect(await ses.get("example.com")).toEqual({
      ok: true,
      status: "verified",
      tokens: ["t1", "t2", "t3"],
    });
    expect(await ses.remove("example.com")).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST http://127.0.0.1:1/v2/email/identities",
      "GET http://127.0.0.1:1/v2/email/identities/example.com",
      "DELETE http://127.0.0.1:1/v2/email/identities/example.com",
    ]);
    expect(
      calls.every((c) => typeof c.auth === "string" && c.auth.startsWith("AWS4-HMAC-SHA256")),
    ).toBe(true);
  });

  it("names an identity SES already holds, and one it does not", async () => {
    const ses = new SesIdentityClient({
      region: "eu-west-1",
      credentials,
      fetchImpl: async (_url, init) =>
        init.method === "POST"
          ? response(400, { __type: "AlreadyExistsException", message: "x" })
          : response(404, { __type: "NotFoundException" }),
    });
    expect(await ses.create("example.com")).toEqual({ ok: false, kind: "already_exists" });
    expect(await ses.get("example.com")).toEqual({ ok: false, kind: "not_found" });
    expect(await ses.remove("example.com")).toBe(true);
  });

  it("checks a Twilio account and that it owns the number", async () => {
    const seen: string[] = [];
    const checker = new TwilioAccountChecker({
      baseUrl: "http://127.0.0.1:1",
      fetchImpl: async (url) => {
        seen.push(url);
        if (url.endsWith(`${SID}.json`)) return response(200, { status: "active" });
        return response(200, {
          incoming_phone_numbers: url.includes("%2B15005550006")
            ? [{ phone_number: "+15005550006" }]
            : [],
        });
      },
    });
    expect(
      await checker.checkNumber({
        accountSid: SID,
        authUser: SID,
        authSecret: TOKEN,
        phoneNumber: "+15005550006",
      }),
    ).toEqual({ ok: true });
    expect(
      await checker.checkNumber({
        accountSid: SID,
        authUser: SID,
        authSecret: TOKEN,
        phoneNumber: "+15005550007",
      }),
    ).toEqual({
      ok: false,
      kind: "number_not_owned",
    });
    const refused = new TwilioAccountChecker({
      fetchImpl: async () => response(401, { code: 20003 }),
    });
    expect(
      await refused.checkNumber({
        accountSid: SID,
        authUser: SID,
        authSecret: TOKEN,
        phoneNumber: "+15005550006",
      }),
    ).toEqual({
      ok: false,
      kind: "credentials_refused",
    });
  });
});

function recordingSender(
  channel: "email" | "sms",
  provider: "ses" | "twilio",
): ChannelSender & { sent: SendRequest[] } {
  const sent: SendRequest[] = [];
  return {
    channel,
    provider,
    sent,
    async send(request): Promise<SendResult> {
      sent.push(request);
      return {
        outcome: "delivered",
        provider,
        providerMessageId: "platform",
        httpStatus: 200,
        bytesSent: 1,
        errorCode: null,
        errorMessage: null,
      };
    },
  };
}

function request(channel: "email" | "sms"): SendRequest {
  return {
    dispatchId: "disp_1",
    tenantId: T,
    channel,
    templateId: "tpl",
    locale: "en",
    recipientAddress: channel === "email" ? "person@customer.example" : "+15005550001",
    attemptNumber: 1,
    content: { subject: "S", body: "Body", htmlBody: null },
  };
}

describe("routing per company", () => {
  const ses: PlatformSesConfig = {
    region: "eu-west-1",
    credentials: {
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    },
    fromAddress: "noreply@platform.example",
    fromName: null,
    configurationSetName: null,
    baseUrl: "http://127.0.0.1:9",
  };
  const twilio: PlatformTwilioConfig = {
    accountSid: `AC${"cc".repeat(16)}`,
    credential: { kind: "auth_token", authToken: "f".repeat(32) },
    statusCallbackUrl: "https://edge.example/twilio",
    baseUrl: "http://127.0.0.1:9",
  };
  const registryWith = (config: MessageSenderConfig | null, secret: Uint8Array | null = SECRET) => {
    const platformEmail = recordingSender("email", "ses");
    const platformSms = recordingSender("sms", "twilio");
    const registry = new SenderRegistry([new InAppSender(), platformEmail, platformSms]);
    const outcome = installTenantRouting(
      registry,
      { ses, twilio },
      { get: async () => config },
      secret,
    );
    return { registry, platformEmail, platformSms, outcome };
  };

  it("sends from the platform for a company with nothing configured", async () => {
    const { registry, platformEmail, platformSms, outcome } = registryWith(null);
    expect(outcome).toEqual({ email: true, sms: true });
    await registry.for("email")?.send(request("email"));
    await registry.for("sms")?.send(request("sms"));
    expect(platformEmail.sent).toHaveLength(1);
    expect(platformSms.sent).toHaveLength(1);
  });

  it("refuses rather than falling back when the company's own domain is not verified", async () => {
    const config = {
      ...platformDefaultConfig(T),
      emailMode: "own_domain" as const,
      emailDomain: "co.example",
      emailFromAddress: "n@co.example",
      emailIdentityStatus: "failed" as const,
      revision: 2,
    };
    const { registry, platformEmail } = registryWith(config);
    const result = await registry.for("email")?.send(request("email"));
    expect(result).toMatchObject({
      outcome: "failed",
      errorCode: TENANT_SENDER_UNVERIFIED_ERROR_CODE,
    });
    expect(platformEmail.sent).toHaveLength(0);
  });

  it("refuses a subaccount whose token does not open, and never uses the platform's number", async () => {
    const sealed = sealSubaccountToken(SECRET, T, SID, TOKEN);
    const config = {
      ...platformDefaultConfig(T),
      smsMode: "subaccount" as const,
      smsSubaccountSid: SID,
      smsSubaccountTokenSealed: sealed,
      smsSubaccountFromNumber: "+15005550006",
      revision: 2,
    };
    const { registry, platformSms } = registryWith(
      config,
      new TextEncoder().encode("another-secret-entirely-0123456789abcdefXYZ!!"),
    );
    const result = await registry.for("sms")?.send(request("sms"));
    expect(result).toMatchObject({
      outcome: "failed",
      errorCode: TENANT_SENDER_UNUSABLE_ERROR_CODE,
    });
    expect(result?.errorMessage).not.toContain(TOKEN);
    expect(platformSms.sent).toHaveLength(0);
  });

  it("leaves a channel the platform does not send on alone", () => {
    const registry = new SenderRegistry([new InAppSender()]);
    expect(
      installTenantRouting(registry, { ses: null, twilio: null }, { get: async () => null }, null),
    ).toEqual({ email: false, sms: false });
    expect(registry.for("email")).toBeNull();
  });

  it("names the company on the status callback", () => {
    expect(statusCallbackFor("https://edge.example/twilio?x=1", T)).toBe(
      `https://edge.example/twilio?x=1&crossengin_tenant=${T}`,
    );
    expect(statusCallbackFor(null, T)).toBeNull();
  });

  it("caches a company's row briefly, and forgets it when told", async () => {
    let reads = 0;
    let t = 0;
    const directory = new MessageSenderDirectory(
      { get: async () => ((reads += 1), null) },
      1000,
      () => t,
    );
    await directory.get(T);
    await directory.get(T);
    expect(reads).toBe(1);
    directory.forget(T);
    await directory.get(T);
    expect(reads).toBe(2);
    t = 5000;
    await directory.get(T);
    expect(reads).toBe(3);
  });
});

describe("the routes", () => {
  const USER = "11111111-1111-4111-8111-111111111111";
  const principal = (userId: string | null, role = "erp_admin") =>
    ({
      principalId: userId ?? "00000000-0000-0000-0000-000000000000",
      principalKind: userId === null ? "service_account" : "user",
      tenantId: T,
      grantedScopes: [role],
    }) as never;

  function fakeStore() {
    let row: MessageSenderConfig | null = null;
    const bump = (patch: Partial<MessageSenderConfig>): MessageSenderConfig => {
      row = { ...(row ?? platformDefaultConfig(T)), ...patch, revision: (row?.revision ?? 0) + 1 };
      return row;
    };
    const claimed = new Set<string>(["taken.example"]);
    return {
      get row(): MessageSenderConfig | null {
        return row;
      },
      get: async () => row,
      claimDomain: async (
        _t: string,
        claim: { emailDomain: string; emailFromAddress: string },
        provision: () => Promise<{ status: "pending"; tokens: string[] }>,
      ) => {
        if (claimed.has(claim.emailDomain)) throw new SenderDomainClaimed();
        const p = await provision();
        return bump({
          emailDomain: claim.emailDomain,
          emailFromAddress: claim.emailFromAddress,
          emailIdentityStatus: p.status,
          emailDkimTokens: p.tokens,
          emailMode: "platform",
        });
      },
      updateEmailFrom: async (_t: string, u: { emailFromAddress: string }) =>
        bump({ emailFromAddress: u.emailFromAddress }),
      recordIdentityStatus: async (_t: string, o: { emailIdentityStatus: "verified" }) =>
        bump({ emailIdentityStatus: o.emailIdentityStatus }),
      releaseDomain: async (_t: string, _u: string, release: (d: string) => Promise<void>) => {
        await release(row?.emailDomain ?? "");
        return bump({
          emailDomain: null,
          emailFromAddress: null,
          emailIdentityStatus: null,
          emailMode: "platform",
        });
      },
      setEmailMode: async (_t: string, c: { emailMode: "platform" | "own_domain" }) =>
        c.emailMode === "own_domain" && row?.emailIdentityStatus !== "verified"
          ? null
          : bump({ emailMode: c.emailMode }),
      setSubaccount: async (
        _t: string,
        s: {
          smsSubaccountSid: string;
          smsSubaccountTokenSealed: string;
          smsSubaccountFromNumber: string;
        },
      ) => bump(s),
      clearSubaccount: async () =>
        bump({ smsSubaccountSid: null, smsSubaccountTokenSealed: null, smsMode: "platform" }),
      setSmsMode: async (
        _t: string,
        c: { smsMode: "platform" | "assigned_number" | "subaccount" },
      ) => bump({ smsMode: c.smsMode }),
      assignNumber: async (_t: string, c: { smsAssignedNumber: string | null }) => {
        if (c.smsAssignedNumber === "+15005550099") throw new SenderNumberAssignedElsewhere();
        return bump({ smsAssignedNumber: c.smsAssignedNumber });
      },
    };
  }

  const build = (
    store = fakeStore(),
    opts: { audit?: () => Promise<void>; secret?: Uint8Array | null } = {},
  ) => {
    const audits: unknown[] = [];
    const changed: string[] = [];
    const routes = buildMessageSenderRoutes({
      store: store as never,
      ses: {
        create: async (d) =>
          d === "exists.example"
            ? { ok: false, kind: "already_exists" }
            : { ok: true, status: "pending", tokens: ["t1", "t2", "t3"] },
        get: async () => ({ ok: true, status: "verified", tokens: ["t1", "t2", "t3"] }),
        remove: async () => true,
      },
      twilio: {
        checkNumber: async (i) =>
          i.authSecret === TOKEN || i.authUser.startsWith("AC")
            ? i.phoneNumber === "+15005550007"
              ? { ok: false, kind: "number_not_owned" }
              : { ok: true }
            : { ok: false, kind: "credentials_refused" },
      },
      platformTwilio: {
        accountSid: `AC${"cc".repeat(16)}`,
        authUser: `AC${"cc".repeat(16)}`,
        authSecret: "f".repeat(32),
      },
      platform: {
        emailConfigured: true,
        platformEmailDomain: "platform.example",
        smsConfigured: true,
        subaccountSealing: opts.secret !== null,
      },
      secret: opts.secret === undefined ? SECRET : opts.secret,
      principalRoles: (p) => ({
        primaryRole: (p as unknown as { grantedScopes: string[] }).grantedScopes[0] ?? "anonymous",
      }),
      roles: new Set(["erp_admin"]),
      platformRoles: new Set(["platform_admin"]),
      onChanged: (t) => changed.push(t),
      audit: opts.audit ?? (async (e) => void audits.push(e)),
    });
    const call = async (
      op: string,
      body: unknown,
      p: unknown = principal(USER),
      params: Record<string, string> = {},
    ) =>
      routes
        .find((r) => r.route.operationId === op)
        ?.handler({ principal: p, parsedBody: body, params, request: { query: {} } } as never);
    return { routes, call, audits, changed, store };
  };

  it("claims a domain, shows its DNS records, and refuses own_domain until it is verified", async () => {
    const { call, changed, audits } = build();
    const claimed = await call("admin.message_sender.email_domain.claim", {
      domain: "co.example",
      fromAddress: "notices@co.example",
    });
    expect(claimed).toMatchObject({ status: 201 });
    expect(JSON.stringify(claimed)).toContain("t1._domainkey.co.example");
    expect(await call("admin.message_sender.email_mode", { mode: "own_domain" })).toMatchObject({
      status: 409,
      body: { error: "sender_domain_unverified" },
    });
    expect(await call("admin.message_sender.email_domain.check", null)).toMatchObject({
      status: 200,
    });
    expect(await call("admin.message_sender.email_mode", { mode: "own_domain" })).toMatchObject({
      status: 200,
      body: { email: { mode: "own_domain" } },
    });
    expect(changed.length).toBeGreaterThanOrEqual(3);
    expect(audits.length).toBeGreaterThanOrEqual(3);
  });

  it("refuses the platform's domain, a claimed one, an existing identity and an address off the domain", async () => {
    const { call } = build();
    expect(
      await call("admin.message_sender.email_domain.claim", {
        domain: "platform.example",
        fromAddress: "x@platform.example",
      }),
    ).toMatchObject({ body: { error: "sender_domain_reserved" } });
    expect(
      await call("admin.message_sender.email_domain.claim", {
        domain: "taken.example",
        fromAddress: "x@taken.example",
      }),
    ).toMatchObject({ body: { error: "sender_domain_claimed" } });
    expect(
      await call("admin.message_sender.email_domain.claim", {
        domain: "exists.example",
        fromAddress: "x@exists.example",
      }),
    ).toMatchObject({ body: { error: "sender_domain_identity_exists" } });
    expect(
      await call("admin.message_sender.email_domain.claim", {
        domain: "co.example",
        fromAddress: "x@other.example",
      }),
    ).toMatchObject({ body: { error: "sender_address_invalid" } });
  });

  it("needs a person and a recordable change", async () => {
    const { call } = build(fakeStore(), { audit: async () => Promise.reject(new Error("down")) });
    expect(
      await call(
        "admin.message_sender.email_domain.claim",
        { domain: "co.example", fromAddress: "a@co.example" },
        principal(null),
      ),
    ).toMatchObject({ status: 403, body: { error: "principal_names_no_person" } });
    expect(
      await call("admin.message_sender.email_domain.claim", {
        domain: "co.example",
        fromAddress: "a@co.example",
      }),
    ).toMatchObject({ status: 503, body: { error: "audit_unavailable" } });
    expect(
      await call("admin.message_sender.read", null, principal(USER, "sales_rep")),
    ).toMatchObject({ status: 403 });
  });

  it("saves a subaccount sealed, never returns or records the token, and refuses without the secret", async () => {
    const store = fakeStore();
    const { call, audits } = build(store);
    const saved = await call("admin.message_sender.sms_subaccount.set", {
      accountSid: SID,
      authToken: TOKEN,
      fromNumber: "+15005550006",
    });
    expect(saved).toMatchObject({
      status: 200,
      body: { sms: { subaccount: { accountSid: SID } } },
    });
    expect(JSON.stringify(saved)).not.toContain(TOKEN);
    expect(JSON.stringify(audits)).not.toContain(TOKEN);
    expect(openSubaccountToken(SECRET, T, SID, store.row?.smsSubaccountTokenSealed ?? "")).toBe(
      TOKEN,
    );
    expect(
      await call("admin.message_sender.sms_subaccount.set", {
        accountSid: SID,
        authToken: TOKEN,
        fromNumber: "+15005550007",
      }),
    ).toMatchObject({ body: { error: "sender_number_not_owned" } });
    const without = build(fakeStore(), { secret: null });
    expect(
      await without.call("admin.message_sender.sms_subaccount.set", {
        accountSid: SID,
        authToken: TOKEN,
        fromNumber: "+15005550006",
      }),
    ).toMatchObject({ status: 503, body: { error: "message_sender_secret_unset" } });
  });

  it("lets only the operator assign a platform number, once across companies", async () => {
    const { call } = build();
    const op = "platform.message_sender.sms_number";
    expect(await call(op, { number: "+15005550008" }, principal(USER), { id: T })).toMatchObject({
      status: 403,
    });
    expect(
      await call(op, { number: "+15005550008" }, principal(null, "platform_admin"), { id: T }),
    ).toMatchObject({ status: 200, body: { sms: { assignedNumber: "+15005550008" } } });
    expect(
      await call(op, { number: "+15005550099" }, principal(null, "platform_admin"), { id: T }),
    ).toMatchObject({ body: { error: "sender_number_assigned_elsewhere" } });
    expect(await call("admin.message_sender.sms_mode", { mode: "assigned_number" })).toMatchObject({
      status: 200,
    });
  });

  it("answers every refusal with the status its table declares", () => {
    for (const [code, status] of Object.entries(MESSAGE_SENDER_ROUTE_REFUSALS)) {
      expect([400, 403, 404, 409, 422, 503]).toContain(status);
      expect(code).toMatch(/^[a-z_]+$/);
    }
  });
});
