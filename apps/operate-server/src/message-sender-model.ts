import {
  aeadOpen,
  aeadSeal,
  ColumnSecretRefused,
  deriveMessageSenderSealingKey,
  parseMessageSenderSecret,
} from "@crossengin/crypto";

/**
 * A company's own email domain and SMS sender (ADR-0587): the vocabulary, the checks and the sealing.
 * Pure — no store, no network.
 *
 * Today every tenant's notices left one SES identity and one Twilio number read from flat
 * process-wide variables. A company may now send email from an address at its own domain, verified in
 * the platform's SES account, and SMS from a platform-owned number the operator assigns it or from
 * its own Twilio subaccount.
 */

/** Where a company's email comes from. `own_domain` is chosen only while the identity is verified. */
export const EMAIL_SENDER_MODES = ["platform", "own_domain"] as const;
export type EmailSenderMode = (typeof EMAIL_SENDER_MODES)[number];

/** Where a company's SMS comes from. */
export const SMS_SENDER_MODES = ["platform", "assigned_number", "subaccount"] as const;
export type SmsSenderMode = (typeof SMS_SENDER_MODES)[number];

/**
 * An SES v2 domain identity's verification status, lowercased from SES's own `VerificationStatus`
 * (`PENDING`, `SUCCESS`, `FAILED`, `TEMPORARY_FAILURE`, `NOT_STARTED`), with `SUCCESS` named for what
 * it means here.
 */
export const EMAIL_IDENTITY_STATUSES = [
  "pending",
  "verified",
  "failed",
  "temporary_failure",
  "not_started",
] as const;
export type EmailIdentityStatus = (typeof EMAIL_IDENTITY_STATUSES)[number];

export function isEmailSenderMode(v: unknown): v is EmailSenderMode {
  return typeof v === "string" && (EMAIL_SENDER_MODES as readonly string[]).includes(v);
}

export function isSmsSenderMode(v: unknown): v is SmsSenderMode {
  return typeof v === "string" && (SMS_SENDER_MODES as readonly string[]).includes(v);
}

const SES_STATUS: Readonly<Record<string, EmailIdentityStatus>> = Object.freeze({
  PENDING: "pending",
  SUCCESS: "verified",
  FAILED: "failed",
  TEMPORARY_FAILURE: "temporary_failure",
  NOT_STARTED: "not_started",
});

/** SES's status string as ours; an unknown one answers `null`, which a caller records as nothing new. */
export function identityStatusFromSes(raw: unknown): EmailIdentityStatus | null {
  return typeof raw === "string" ? (SES_STATUS[raw] ?? null) : null;
}

/** The same shape the catalog's CHECK holds: lowercase labels, a 2–63 letter top level, ≤ 253. */
export const DOMAIN_PATTERN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normaliseDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const d = raw.trim().toLowerCase().replace(/\.$/, "");
  return d.length <= 253 && DOMAIN_PATTERN.test(d) ? d : null;
}

/** A plain `local@domain` address with no display name, no whitespace and no header separators. */
const ADDRESS_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([A-Za-z0-9.-]{1,253})$/;

export function normaliseAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const a = raw.trim();
  if (a.length < 3 || a.length > 320) return null;
  const m = ADDRESS_PATTERN.exec(a);
  if (m === null) return null;
  const domain = normaliseDomain(m[1]);
  if (domain === null) return null;
  return `${a.slice(0, a.lastIndexOf("@"))}@${domain}`;
}

export function addressDomain(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/** A display name with no line breaks or angle brackets, 1–120 characters, or `null` for none. */
export function normaliseDisplayName(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  if (t.length === 0) return null;
  if (t.length > 120 || /[\r\n<>"]/.test(t)) return undefined;
  return t;
}

export const E164_PATTERN = /^\+[1-9][0-9]{6,14}$/;
export const TWILIO_ACCOUNT_SID_PATTERN = /^AC[0-9a-f]{32}$/;

/** A Twilio auth token: 32 hexadecimal characters. Checked so a pasted API key secret is named. */
export const TWILIO_AUTH_TOKEN_PATTERN = /^[0-9a-fA-F]{32}$/;

/**
 * The DNS records a company adds for SES Easy DKIM: one CNAME per token,
 * `<token>._domainkey.<domain>` → `<token>.dkim.amazonses.com`. These are what SES checks, and SES
 * marks the domain verified once they resolve — there is no separate TXT verification record.
 */
export interface DnsRecord {
  readonly type: "CNAME";
  readonly name: string;
  readonly value: string;
}

export function dkimRecords(domain: string, tokens: readonly string[]): readonly DnsRecord[] {
  return tokens
    .filter((t) => /^[a-z0-9]{1,64}$/i.test(t))
    .map((t) => ({
      type: "CNAME" as const,
      name: `${t}._domainkey.${domain}`,
      value: `${t}.dkim.amazonses.com`,
    }));
}

// ── Sealing ────────────────────────────────────────────────────────────────────────────────────────

/** The deployment secret a subaccount token is sealed under. Environment only, never argv (ADR-0301). */
export const MESSAGE_SENDER_SECRET_VAR = "MESSAGE_SENDER_SECRET";

export type MessageSenderSecretResolution =
  | { readonly kind: "absent" }
  | { readonly kind: "refused"; readonly detail: string }
  | { readonly kind: "ok"; readonly secret: Uint8Array };

export function resolveMessageSenderSecret(
  env: Readonly<Record<string, string | undefined>>,
): MessageSenderSecretResolution {
  const raw = env[MESSAGE_SENDER_SECRET_VAR];
  if (raw === undefined || raw.trim() === "") return { kind: "absent" };
  try {
    return { kind: "ok", secret: parseMessageSenderSecret(raw) };
  } catch (err) {
    if (err instanceof ColumnSecretRefused) return { kind: "refused", detail: err.message };
    throw err;
  }
}

function aad(tenantId: string, accountSid: string): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify(["crossengin.message-sender.subaccount-token.v1", tenantId, accountSid]),
  );
}

/** Seals a subaccount's auth token under the tenant's key, bound to the tenant and the account SID. */
export function sealSubaccountToken(
  secret: Uint8Array,
  tenantId: string,
  accountSid: string,
  token: string,
): string {
  const sealed = aeadSeal(
    deriveMessageSenderSealingKey(secret, tenantId),
    new TextEncoder().encode(token),
    aad(tenantId, accountSid),
  );
  return Buffer.from(sealed).toString("base64url");
}

/** `null` when the token does not open — a rotated `MESSAGE_SENDER_SECRET`, or a row copied elsewhere. */
export function openSubaccountToken(
  secret: Uint8Array,
  tenantId: string,
  accountSid: string,
  sealed: string,
): string | null {
  const opened = aeadOpen(
    deriveMessageSenderSealingKey(secret, tenantId),
    Buffer.from(sealed, "base64url"),
    aad(tenantId, accountSid),
  );
  return opened === null ? null : new TextDecoder().decode(opened);
}

// ── The record ─────────────────────────────────────────────────────────────────────────────────────

export interface MessageSenderConfig {
  readonly tenantId: string;
  readonly emailMode: EmailSenderMode;
  readonly emailDomain: string | null;
  readonly emailFromAddress: string | null;
  readonly emailFromName: string | null;
  readonly emailReplyTo: string | null;
  readonly emailIdentityStatus: EmailIdentityStatus | null;
  readonly emailDkimTokens: readonly string[];
  readonly emailClaimedAt: string | null;
  readonly emailCheckedAt: string | null;
  readonly smsMode: SmsSenderMode;
  readonly smsAssignedNumber: string | null;
  readonly smsSubaccountSid: string | null;
  /** Sealed; never leaves the server. */
  readonly smsSubaccountTokenSealed: string | null;
  readonly smsSubaccountFromNumber: string | null;
  readonly smsSubaccountCheckedAt: string | null;
  readonly revision: number;
  readonly updatedBy: string | null;
  readonly updatedAt: string;
}

/** What a company with no row is: everything from the platform. */
export function platformDefaultConfig(tenantId: string): MessageSenderConfig {
  return {
    tenantId,
    emailMode: "platform",
    emailDomain: null,
    emailFromAddress: null,
    emailFromName: null,
    emailReplyTo: null,
    emailIdentityStatus: null,
    emailDkimTokens: [],
    emailClaimedAt: null,
    emailCheckedAt: null,
    smsMode: "platform",
    smsAssignedNumber: null,
    smsSubaccountSid: null,
    smsSubaccountTokenSealed: null,
    smsSubaccountFromNumber: null,
    smsSubaccountCheckedAt: null,
    revision: 0,
    updatedBy: null,
    updatedAt: new Date(0).toISOString(),
  };
}

export interface PlatformSenderFacts {
  readonly emailConfigured: boolean;
  /** The platform's own sending domain, which no company may claim. */
  readonly platformEmailDomain: string | null;
  readonly smsConfigured: boolean;
  /** Whether a subaccount token can be sealed here (`MESSAGE_SENDER_SECRET` set and strong). */
  readonly subaccountSealing: boolean;
}

/**
 * What the console is shown: every fact but the sealed token, which no route returns. The
 * subaccount's SID is shown (it is an identifier, printed on every Twilio invoice), its token never.
 */
export function senderView(
  c: MessageSenderConfig,
  platform: PlatformSenderFacts,
): Record<string, unknown> {
  return {
    revision: c.revision,
    updatedAt: c.revision === 0 ? null : c.updatedAt,
    email: {
      mode: c.emailMode,
      domain: c.emailDomain,
      fromAddress: c.emailFromAddress,
      fromName: c.emailFromName,
      replyTo: c.emailReplyTo,
      identityStatus: c.emailIdentityStatus,
      dnsRecords: c.emailDomain === null ? [] : dkimRecords(c.emailDomain, c.emailDkimTokens),
      claimedAt: c.emailClaimedAt,
      checkedAt: c.emailCheckedAt,
      platformConfigured: platform.emailConfigured,
    },
    sms: {
      mode: c.smsMode,
      assignedNumber: c.smsAssignedNumber,
      subaccount:
        c.smsSubaccountSid === null
          ? null
          : {
              accountSid: c.smsSubaccountSid,
              fromNumber: c.smsSubaccountFromNumber,
              checkedAt: c.smsSubaccountCheckedAt,
            },
      platformConfigured: platform.smsConfigured,
      subaccountSealing: platform.subaccountSealing,
    },
  };
}
