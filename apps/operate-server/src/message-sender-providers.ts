import { signAwsV4, type AwsCredentials } from "@crossengin/crypto";
import {
  basicAuthHeader,
  sesEndpointHost,
  SES_SERVICE_NAME,
  TWILIO_API_VERSION,
} from "@crossengin/notification-providers";

import { identityStatusFromSes, type EmailIdentityStatus } from "./message-sender-model.js";

/**
 * The two provider calls a company's own sender needs (ADR-0587), beside the sending clients:
 *
 *   - SES v2 domain identities — `CreateEmailIdentity` (`POST /v2/email/identities`),
 *     `GetEmailIdentity` (`GET /v2/email/identities/{domain}`) and `DeleteEmailIdentity`
 *     (`DELETE …/{domain}`), signed with the platform's own SES credentials. Easy DKIM: SES returns
 *     three tokens, the company adds three CNAME records, and SES marks the domain verified.
 *   - Twilio account checks — the subaccount exists and answers to the credential given
 *     (`GET /2010-04-01/Accounts/{sid}.json`), and the number is one of that account's own
 *     (`GET …/IncomingPhoneNumbers.json?PhoneNumber=…`), so a typed-in number another account owns is
 *     refused before any notice is sent from it.
 *
 * Neither ever puts a credential in an error message or a result: a failure carries the provider's
 * HTTP status and its error type, never the request.
 */

export type FetchLike = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
  },
) => Promise<{ readonly ok: boolean; readonly status: number; text(): Promise<string> }>;

export interface SesIdentityConfig {
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly clock?: () => Date;
}

export const SES_IDENTITIES_PATH = "/v2/email/identities";

export type IdentityCallFailure =
  /** SES already holds an identity for this domain in the platform's account. */
  | { readonly kind: "already_exists" }
  /** SES holds no identity for this domain. */
  | { readonly kind: "not_found" }
  /** Any other refusal, or a transport failure: status (0 for no answer) and SES's error type. */
  | { readonly kind: "failed"; readonly status: number; readonly errorType: string | null };

export type IdentityObservation =
  | { readonly ok: true; readonly status: EmailIdentityStatus; readonly tokens: readonly string[] }
  | ({ readonly ok: false } & IdentityCallFailure);

function errorTypeOf(text: string): string | null {
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const t = body["__type"] ?? body["Type"] ?? body["code"];
    if (typeof t === "string" && t.length > 0) return t.slice(t.lastIndexOf("#") + 1).slice(0, 80);
  } catch {
    // An unreadable body is reported by status alone.
  }
  return null;
}

/**
 * The status and tokens an identity response states. `DkimAttributes.Status` is preferred over the
 * identity's `VerificationStatus` only when the latter is absent, since for a domain identity under
 * Easy DKIM the two move together and the identity's own field is what "may this domain send" means.
 */
function observationOf(text: string): IdentityObservation {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, kind: "failed", status: 200, errorType: "unreadable_body" };
  }
  const dkim = (
    typeof body["DkimAttributes"] === "object" && body["DkimAttributes"] !== null
      ? body["DkimAttributes"]
      : {}
  ) as Record<string, unknown>;
  const verifiedForSending = body["VerifiedForSendingStatus"] === true;
  const status =
    identityStatusFromSes(body["VerificationStatus"]) ??
    identityStatusFromSes(dkim["Status"]) ??
    (verifiedForSending ? "verified" : "pending");
  const tokens = Array.isArray(dkim["Tokens"])
    ? (dkim["Tokens"] as unknown[]).filter((t): t is string => typeof t === "string")
    : [];
  return { ok: true, status, tokens };
}

export class SesIdentityClient {
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly clock: () => Date;

  constructor(private readonly config: SesIdentityConfig) {
    this.fetchImpl = config.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.baseUrl = config.baseUrl ?? `https://${sesEndpointHost(config.region)}`;
    this.clock = config.clock ?? ((): Date => new Date());
  }

  private async call(
    method: string,
    path: string,
    payload: string,
  ): Promise<{ readonly status: number; readonly text: string } | null> {
    const headers = signAwsV4({
      method,
      path,
      host: sesEndpointHost(this.config.region),
      payload,
      region: this.config.region,
      service: SES_SERVICE_NAME,
      credentials: this.config.credentials,
      now: this.clock(),
    });
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(payload.length > 0 ? { body: payload } : {}),
      });
      return { status: response.status, text: await response.text() };
    } catch {
      return null;
    }
  }

  async create(domain: string): Promise<IdentityObservation> {
    const r = await this.call(
      "POST",
      SES_IDENTITIES_PATH,
      JSON.stringify({ EmailIdentity: domain }),
    );
    if (r === null) return { ok: false, kind: "failed", status: 0, errorType: null };
    if (r.status >= 200 && r.status < 300) return observationOf(r.text);
    const type = errorTypeOf(r.text);
    if (type === "AlreadyExistsException") return { ok: false, kind: "already_exists" };
    return { ok: false, kind: "failed", status: r.status, errorType: type };
  }

  async get(domain: string): Promise<IdentityObservation> {
    const r = await this.call("GET", `${SES_IDENTITIES_PATH}/${domain}`, "");
    if (r === null) return { ok: false, kind: "failed", status: 0, errorType: null };
    if (r.status >= 200 && r.status < 300) return observationOf(r.text);
    const type = errorTypeOf(r.text);
    if (r.status === 404 || type === "NotFoundException") return { ok: false, kind: "not_found" };
    return { ok: false, kind: "failed", status: r.status, errorType: type };
  }

  /** `true` when SES no longer holds the identity — deleted now, or already absent. */
  async remove(domain: string): Promise<boolean> {
    const r = await this.call("DELETE", `${SES_IDENTITIES_PATH}/${domain}`, "");
    if (r === null) return false;
    if (r.status >= 200 && r.status < 300) return true;
    return r.status === 404 || errorTypeOf(r.text) === "NotFoundException";
  }
}

// ── Twilio account checks ──────────────────────────────────────────────────────────────────────────

export interface TwilioAccountCheckConfig {
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
}

export type TwilioNumberCheck =
  | { readonly ok: true }
  /** The account SID and token did not authenticate (401), or the account is not active. */
  | { readonly ok: false; readonly kind: "credentials_refused" }
  /** The credential works and the account owns no such number. */
  | { readonly ok: false; readonly kind: "number_not_owned" }
  | { readonly ok: false; readonly kind: "failed"; readonly status: number };

export class TwilioAccountChecker {
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;

  constructor(config: TwilioAccountCheckConfig = {}) {
    this.fetchImpl = config.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.baseUrl = config.baseUrl ?? "https://api.twilio.com";
  }

  private async get(
    path: string,
    authUser: string,
    authSecret: string,
  ): Promise<{ readonly status: number; readonly text: string } | null> {
    try {
      const r = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: { authorization: basicAuthHeader(authUser, authSecret) },
      });
      return { status: r.status, text: await r.text() };
    } catch {
      return null;
    }
  }

  /**
   * Checks an account and a number in two reads under one credential. `authUser` is the account SID
   * for an auth token, or an API key SID for an API key pair (the platform's own account may use either).
   */
  async checkNumber(input: {
    readonly accountSid: string;
    readonly authUser: string;
    readonly authSecret: string;
    readonly phoneNumber: string;
  }): Promise<TwilioNumberCheck> {
    const base = `/${TWILIO_API_VERSION}/Accounts/${encodeURIComponent(input.accountSid)}`;
    const account = await this.get(`${base}.json`, input.authUser, input.authSecret);
    if (account === null) return { ok: false, kind: "failed", status: 0 };
    if (account.status === 401 || account.status === 403 || account.status === 404)
      return { ok: false, kind: "credentials_refused" };
    if (account.status < 200 || account.status >= 300)
      return { ok: false, kind: "failed", status: account.status };
    try {
      const body = JSON.parse(account.text) as Record<string, unknown>;
      if (typeof body["status"] === "string" && body["status"] !== "active")
        return { ok: false, kind: "credentials_refused" };
    } catch {
      return { ok: false, kind: "failed", status: account.status };
    }
    const numbers = await this.get(
      `${base}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(input.phoneNumber)}`,
      input.authUser,
      input.authSecret,
    );
    if (numbers === null) return { ok: false, kind: "failed", status: 0 };
    if (numbers.status < 200 || numbers.status >= 300)
      return { ok: false, kind: "failed", status: numbers.status };
    try {
      const body = JSON.parse(numbers.text) as Record<string, unknown>;
      const list = body["incoming_phone_numbers"];
      const owned =
        Array.isArray(list) &&
        list.some(
          (n) =>
            typeof n === "object" &&
            n !== null &&
            (n as Record<string, unknown>)["phone_number"] === input.phoneNumber,
        );
      return owned ? { ok: true } : { ok: false, kind: "number_not_owned" };
    } catch {
      return { ok: false, kind: "failed", status: numbers.status };
    }
  }
}
