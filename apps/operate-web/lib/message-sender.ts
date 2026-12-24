// Settings → Email and SMS sender's contract with `/v1/admin/message-sender` (ADR-0587). Every request
// goes through this app's /api proxy. A Twilio token is sent once, when it is saved, and never comes
// back: the response carries the account SID and the number, not the secret.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export type EmailSenderMode = "platform" | "own_domain";
export type SmsSenderMode = "platform" | "assigned_number" | "subaccount";
export type EmailIdentityStatus =
  | "pending"
  | "verified"
  | "failed"
  | "temporary_failure"
  | "not_started";

export interface DnsRecord {
  readonly type: "CNAME";
  readonly name: string;
  readonly value: string;
}

export interface MessageSenderSettings {
  readonly revision: number;
  readonly updatedAt: string | null;
  readonly email: {
    readonly mode: EmailSenderMode;
    readonly domain: string | null;
    readonly fromAddress: string | null;
    readonly fromName: string | null;
    readonly replyTo: string | null;
    readonly identityStatus: EmailIdentityStatus | null;
    readonly dnsRecords: readonly DnsRecord[];
    readonly claimedAt: string | null;
    readonly checkedAt: string | null;
    readonly platformConfigured: boolean;
  };
  readonly sms: {
    readonly mode: SmsSenderMode;
    readonly assignedNumber: string | null;
    readonly subaccount: {
      readonly accountSid: string;
      readonly fromNumber: string | null;
      readonly checkedAt: string | null;
    } | null;
    readonly platformConfigured: boolean;
    readonly subaccountSealing: boolean;
  };
}

const BASE = "/api/v1/admin/message-sender";

async function call<T>(method: "GET" | "PUT" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers:
      body === undefined
        ? { accept: "application/json" }
        : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export function readMessageSender(): Promise<MessageSenderSettings> {
  return call("GET", BASE);
}

export function claimEmailDomain(input: {
  readonly domain: string;
  readonly fromAddress: string;
  readonly fromName: string | null;
  readonly replyTo: string | null;
}): Promise<MessageSenderSettings> {
  return call("PUT", `${BASE}/email-domain`, input);
}

export function checkEmailDomain(): Promise<MessageSenderSettings> {
  return call("POST", `${BASE}/email-domain/check`, {});
}

export function releaseEmailDomain(): Promise<MessageSenderSettings> {
  return call("POST", `${BASE}/email-domain/release`, {});
}

export function setEmailMode(mode: EmailSenderMode): Promise<MessageSenderSettings> {
  return call("PUT", `${BASE}/email-mode`, { mode });
}

export function saveSubaccount(input: {
  readonly accountSid: string;
  readonly authToken: string;
  readonly fromNumber: string;
}): Promise<MessageSenderSettings> {
  return call("PUT", `${BASE}/sms-subaccount`, input);
}

export function removeSubaccount(): Promise<MessageSenderSettings> {
  return call("POST", `${BASE}/sms-subaccount/remove`, {});
}

export function setSmsMode(mode: SmsSenderMode): Promise<MessageSenderSettings> {
  return call("PUT", `${BASE}/sms-mode`, { mode });
}
