import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

import {
  PHONE_VERIFICATION_DERIVATION_INFO,
  derivePhoneVerificationKey,
  type PepperRing,
} from "@crossengin/crypto";
import { isoInstant, type PgConnection } from "@crossengin/kernel-pg";

/*
 * Confirming a phone number by a code sent to it (ADR-0572).
 *
 * ADR-0569 let a person type their own number, and it was usable for SMS the moment it was stored —
 * so a mistyped number received that person's texts, security alerts included, and nothing could
 * tell a confirmed number from a typo. A number is now addressed by SMS and voice only once a code
 * sent to it has been typed back, and `meta.user_phone_verifications` says so; see that table's
 * comment for why the confirmation is an equality between two columns rather than a flag.
 *
 * The limits are constants, each with the attack it bounds:
 *
 * - **Six digits, ten minutes, five tries.** A million codes and five guesses is a one-in-200,000
 *   chance per code, and a code is worth nothing past its ten minutes. The attempt is **reserved
 *   before the code is compared** (one `UPDATE … RETURNING`), so a hundred concurrent guesses cost
 *   a hundred attempts rather than reading a stale count each — ADR-0427's reservation, for a code.
 * - **One code a minute for the same number, five a day.** A held session must not become a way of
 *   texting a stranger's phone without limit, and the daily ceiling is what bounds that; the minute
 *   applies only to a re-send of the same number, so a person who corrects a typo at once still gets
 *   a code for the corrected one.
 *
 * Both limits are decided **in the statement that records the code**, so two re-sends racing cannot
 * both pass a check made in process.
 */

export const PHONE_CODE_DIGITS = 6;
export const PHONE_CODE_TTL_MS = 10 * 60_000;
export const PHONE_CODE_MAX_ATTEMPTS = 5;
export const PHONE_CODE_RESEND_INTERVAL_MS = 60_000;
export const PHONE_CODE_SENDS_PER_WINDOW = 5;
export const PHONE_CODE_WINDOW_MS = 24 * 60 * 60_000;

const CODE_HASH = /^([1-9][0-9]{0,5})\.([0-9a-f]{64})$/;
const CODE = /^[0-9]{6}$/;

/** A fresh six-digit code, uniformly from the whole range (a leading zero is a digit like any other). */
export function generatePhoneCode(): string {
  return randomInt(0, 10 ** PHONE_CODE_DIGITS)
    .toString()
    .padStart(PHONE_CODE_DIGITS, "0");
}

/** What a person typed, with the spaces a code is often read out in removed, or null if it is not one. */
export function normalizePhoneCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const compact = raw.replace(/[\s-]/g, "");
  return CODE.test(compact) ? compact : null;
}

function mac(pepper: string, userId: string, phoneE164: string, code: string): Buffer {
  const key = derivePhoneVerificationKey(new TextEncoder().encode(pepper), userId);
  // Canonical JSON of an array, as every signature here is (ADR-0346): the number is part of what is
  // hashed, so a code sent to one number cannot confirm another.
  return createHmac("sha256", key)
    .update(JSON.stringify([PHONE_VERIFICATION_DERIVATION_INFO, userId, phoneE164, code]), "utf8")
    .digest();
}

/** `<pepper version>.<hex HMAC>` of a code for one person and number, under the ring's current pepper. */
export function hashPhoneCode(
  ring: PepperRing,
  userId: string,
  phoneE164: string,
  code: string,
): string {
  return `${ring.version.toString()}.${mac(ring.pepper, userId, phoneE164, code).toString("hex")}`;
}

/** Whether `code` is the one `stored` was made from. Constant-time on the MAC; never throws. */
export function phoneCodeMatches(
  ring: PepperRing,
  userId: string,
  phoneE164: string,
  code: string,
  stored: string,
): boolean {
  const m = CODE_HASH.exec(stored);
  if (m === null) return false;
  const version = Number(m[1]);
  const pepper = version === ring.version ? ring.pepper : (ring.retired.get(version) ?? null);
  if (pepper === null) return false;
  let expected: Buffer;
  try {
    expected = mac(pepper, userId, phoneE164, code);
  } catch {
    return false;
  }
  const presented = Buffer.from(m[2] ?? "", "hex");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

export interface PhoneVerificationRecord {
  readonly userId: string;
  readonly phoneE164: string;
  readonly codeHash: string | null;
  readonly codeExpiresAt: string | null;
  readonly failedAttempts: number;
  readonly lastSentAt: string | null;
  readonly sendsInWindow: number;
  readonly sendWindowStartedAt: string | null;
  readonly confirmedAt: string | null;
}

/**
 * Whether `phoneE164` — the number the person holds now — is confirmed. The one predicate both the
 * route and the recipient resolver read; the resolver states it in SQL (`phoneConfirmedSql`).
 */
export function phoneConfirmed(
  record: PhoneVerificationRecord | null,
  phoneE164: string | null,
): boolean {
  return (
    phoneE164 !== null &&
    record !== null &&
    record.confirmedAt !== null &&
    record.phoneE164 === phoneE164
  );
}

/** A pending code for this number, not yet expired at `now`. */
export function pendingCodeFor(
  record: PhoneVerificationRecord | null,
  phoneE164: string | null,
  now: Date,
): { readonly expiresAt: string; readonly attemptsLeft: number } | null {
  if (record === null || phoneE164 === null || record.phoneE164 !== phoneE164) return null;
  if (record.codeHash === null || record.codeExpiresAt === null) return null;
  if (Date.parse(record.codeExpiresAt) <= now.getTime()) return null;
  const attemptsLeft = Math.max(0, PHONE_CODE_MAX_ATTEMPTS - record.failedAttempts);
  if (attemptsLeft === 0) return null;
  return { expiresAt: record.codeExpiresAt, attemptsLeft };
}

/**
 * When the next code for this number may be sent, given the row as it stands — the same rule the
 * recording statement enforces, said in process so a refusal can carry a `Retry-After`.
 */
export function nextSendAllowedAt(
  record: PhoneVerificationRecord | null,
  phoneE164: string,
  now: Date,
): Date {
  if (record === null) return now;
  let at = now.getTime();
  if (record.phoneE164 === phoneE164 && record.lastSentAt !== null) {
    at = Math.max(at, Date.parse(record.lastSentAt) + PHONE_CODE_RESEND_INTERVAL_MS);
  }
  if (record.sendWindowStartedAt !== null && record.sendsInWindow >= PHONE_CODE_SENDS_PER_WINDOW) {
    const windowEnd = Date.parse(record.sendWindowStartedAt) + PHONE_CODE_WINDOW_MS;
    if (windowEnd > now.getTime()) at = Math.max(at, windowEnd);
  }
  return new Date(at);
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const VERIFICATION_COLUMNS =
  "user_id, phone_e164, code_hash, code_expires_at, failed_attempts, last_sent_at, sends_in_window," +
  " send_window_started_at, confirmed_at";

function rowToRecord(row: Record<string, unknown>): PhoneVerificationRecord {
  return {
    userId: String(row["user_id"]),
    phoneE164: String(row["phone_e164"]),
    codeHash: typeof row["code_hash"] === "string" ? row["code_hash"] : null,
    codeExpiresAt: isoInstant(row["code_expires_at"]),
    failedAttempts: Number(row["failed_attempts"] ?? 0),
    lastSentAt: isoInstant(row["last_sent_at"]),
    sendsInWindow: Number(row["sends_in_window"] ?? 0),
    sendWindowStartedAt: isoInstant(row["send_window_started_at"]),
    confirmedAt: isoInstant(row["confirmed_at"]),
  };
}

export interface PhoneVerificationStoreOptions {
  readonly schema?: string;
}

/** The SQL fragment that answers `phoneConfirmed` for a `meta.users` alias `u` and a verification alias `v`. */
export function phoneConfirmedSql(users: string, verifications: string): string {
  return `(${verifications}.confirmed_at IS NOT NULL AND ${verifications}.phone_e164 = ${users}.phone_e164)`;
}

/**
 * `meta.user_phone_verifications`. Every statement is keyed by the person's id, which the routes take
 * from the credential and never from a request, and the table carries no RLS (it has no tenant), so
 * the predicate on `user_id` is the whole of the confinement — `setPhoneIfUnchanged`'s situation.
 */
export class PostgresPhoneVerificationStore {
  private readonly table: string;

  constructor(
    private readonly conn: PgConnection,
    options: PhoneVerificationStoreOptions = {},
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `${schema}.user_phone_verifications`;
  }

  async get(userId: string): Promise<PhoneVerificationRecord | null> {
    const result = await this.conn.query<Record<string, unknown>>(
      `SELECT ${VERIFICATION_COLUMNS} FROM ${this.table} WHERE user_id = $1::uuid`,
      [userId],
    );
    const row = result.rows[0];
    return row === undefined ? null : rowToRecord(row);
  }

  /**
   * Records a new code for `phoneE164`, or answers `null` when a limit refuses it. The limits are in
   * the `DO UPDATE … WHERE`, so this is the decision and not a record of one made earlier: a re-send
   * of the same number within the minute, or a sixth code inside the day's window, matches no row.
   * A new code clears the old one, its attempts and any confirmation — the row now speaks for the
   * number the code was sent to.
   */
  async recordCodeSent(input: {
    readonly userId: string;
    readonly phoneE164: string;
    readonly codeHash: string;
    readonly now: Date;
  }): Promise<PhoneVerificationRecord | null> {
    const now = input.now.getTime();
    const sent = {
      userId: input.userId,
      phoneE164: input.phoneE164,
      codeHash: input.codeHash,
      codeExpiresAt: new Date(now + PHONE_CODE_TTL_MS).toISOString(),
      lastSentAt: input.now.toISOString(),
      sendWindowStartedAt: input.now.toISOString(),
      updatedAt: input.now.toISOString(),
      resendBefore: new Date(now - PHONE_CODE_RESEND_INTERVAL_MS).toISOString(),
      windowBefore: new Date(now - PHONE_CODE_WINDOW_MS).toISOString(),
      sendsPerWindow: PHONE_CODE_SENDS_PER_WINDOW,
    };
    const result = await this.conn.query<Record<string, unknown>>(
      `INSERT INTO ${this.table} AS t
         (user_id, phone_e164, code_hash, code_expires_at, failed_attempts, last_sent_at,
          sends_in_window, send_window_started_at, confirmed_at, updated_at)
       VALUES ($1::uuid, $2::text, $3::text, $4::timestamptz, 0, $5::timestamptz, 1, $6::timestamptz,
               NULL, $7::timestamptz)
       ON CONFLICT (user_id) DO UPDATE SET
         phone_e164 = EXCLUDED.phone_e164,
         code_hash = EXCLUDED.code_hash,
         code_expires_at = EXCLUDED.code_expires_at,
         failed_attempts = 0,
         last_sent_at = EXCLUDED.last_sent_at,
         sends_in_window = CASE
           WHEN t.send_window_started_at IS NULL OR t.send_window_started_at <= $9::timestamptz THEN 1
           ELSE t.sends_in_window + 1 END,
         send_window_started_at = CASE
           WHEN t.send_window_started_at IS NULL OR t.send_window_started_at <= $9::timestamptz
             THEN EXCLUDED.send_window_started_at
           ELSE t.send_window_started_at END,
         confirmed_at = NULL,
         updated_at = EXCLUDED.updated_at
       WHERE (t.phone_e164 <> EXCLUDED.phone_e164 OR t.last_sent_at IS NULL OR t.last_sent_at <= $8::timestamptz)
         AND (t.send_window_started_at IS NULL OR t.send_window_started_at <= $9::timestamptz
              OR t.sends_in_window < $10::int)
       RETURNING ${VERIFICATION_COLUMNS}`,
      [
        sent.userId,
        sent.phoneE164,
        sent.codeHash,
        sent.codeExpiresAt,
        sent.lastSentAt,
        sent.sendWindowStartedAt,
        sent.updatedAt,
        sent.resendBefore,
        sent.windowBefore,
        sent.sendsPerWindow,
      ],
    );
    const row = result.rows[0];
    return row === undefined ? null : rowToRecord(row);
  }

  /**
   * Spends one attempt against the pending code for `phoneE164` and answers the row as it now is, or
   * `null` when there is no live code to try (none, expired, for another number, or every attempt
   * spent). The attempt is spent **before** the comparison, so concurrent guesses cannot each read an
   * unspent count.
   */
  async reserveAttempt(input: {
    readonly userId: string;
    readonly phoneE164: string;
    readonly now: Date;
  }): Promise<PhoneVerificationRecord | null> {
    const attempt = {
      userId: input.userId,
      phoneE164: input.phoneE164,
      updatedAt: input.now.toISOString(),
      maxAttempts: PHONE_CODE_MAX_ATTEMPTS,
    };
    const result = await this.conn.query<Record<string, unknown>>(
      `UPDATE ${this.table} SET failed_attempts = failed_attempts + 1, updated_at = $3::timestamptz
        WHERE user_id = $1::uuid AND phone_e164 = $2::text AND code_hash IS NOT NULL
          AND code_expires_at > $3::timestamptz AND failed_attempts < $4::int
        RETURNING ${VERIFICATION_COLUMNS}`,
      [attempt.userId, attempt.phoneE164, attempt.updatedAt, attempt.maxAttempts],
    );
    const row = result.rows[0];
    return row === undefined ? null : rowToRecord(row);
  }

  /**
   * Marks the number confirmed and spends the code, conditional on the code still being the one the
   * attempt was reserved against — so a code replaced by a re-send in between confirms nothing.
   */
  async confirm(input: {
    readonly userId: string;
    readonly phoneE164: string;
    readonly codeHash: string;
    readonly now: Date;
  }): Promise<PhoneVerificationRecord | null> {
    const confirmation = {
      userId: input.userId,
      phoneE164: input.phoneE164,
      codeHash: input.codeHash,
      confirmedAt: input.now.toISOString(),
      updatedAt: input.now.toISOString(),
    };
    const result = await this.conn.query<Record<string, unknown>>(
      `UPDATE ${this.table}
          SET confirmed_at = $4::timestamptz, code_hash = NULL, code_expires_at = NULL,
              failed_attempts = 0, updated_at = $5::timestamptz
        WHERE user_id = $1::uuid AND phone_e164 = $2::text AND code_hash = $3::text
        RETURNING ${VERIFICATION_COLUMNS}`,
      [
        confirmation.userId,
        confirmation.phoneE164,
        confirmation.codeHash,
        confirmation.confirmedAt,
        confirmation.updatedAt,
      ],
    );
    const row = result.rows[0];
    return row === undefined ? null : rowToRecord(row);
  }
}
