import { sha256 } from "@crossengin/crypto";
import type { PgConnection } from "@crossengin/kernel-pg";
import type { NativePushProvider } from "@crossengin/notification-providers";
import {
  AudienceSchema,
  NOTIFICATION_CHANNELS,
  PreferenceMatrixEntrySchema,
  SuppressionRecordSchema,
  UserPreferenceMatrixSchema,
  type Audience,
  type NotificationChannel,
  type PreferenceMatrixEntry,
  type SuppressionRecord,
  type UserPreferenceMatrix,
} from "@crossengin/notifications";
import { withTenantContext } from "@crossengin/operate-runtime-pg";
import { z } from "zod";

import {
  APPLICANT_WITHHELD_CODES,
  applicantAudienceOf,
  applicantRecipientKey,
  type ApplicantAddressSource,
} from "./applicant-notices.js";
import { addressFor } from "./delivery-drain.js";
import {
  REQUESTER_WITHHELD_CODES,
  isSendableRequesterAddress,
  requesterAudienceOf,
  requesterRecipientKey,
} from "./subject-access-notices.js";

export interface ResolvedRecipient {
  readonly userId: string;
  readonly email: string;
  /**
   * `meta.users.phone_e164` **once confirmed** (ADR-0572); `null` is a user with no number on record,
   * or with one nobody has confirmed — either way no SMS or call can reach them, because a typed
   * number is not a destination until a code sent to it has come back.
   */
  readonly phoneE164: string | null;
  /**
   * The language this person chose for their emails and texts (`meta.users.preferred_locale`), or
   * null when they never chose one and a notice goes out in the tenant's language. Optional, so a
   * recipient no person stands behind (an applicant) carries none.
   */
  readonly locale?: string | null;
  /**
   * Whether the person can be reached on `push_mobile` here: at least one browser subscribed
   * (`meta.notification_push_subscriptions`, ADR-0579) or, for a native push provider, at least one
   * device token for that provider (`meta.notification_device_tokens`, ADR-0624). Absent is no: only
   * a resolver built with `pushSubscriptions` or `pushDeviceProvider` reads a table.
   */
  readonly pushSubscribed?: boolean;
  readonly displayName: string | null;
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
  /**
   * Set for a recipient the drain must record dropped rather than send to — an applicant whose
   * details were anonymised before their message went out (ADR-0571). The code is the attempt's
   * `errorCode`, the reason its message; neither carries an address. Absent for every member.
   */
  readonly withheld?: { readonly code: string; readonly reason: string };
}

export interface RecipientIdentity {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string | null;
  /** sha256 of every address this person can be reached at, across channels. */
  readonly addressHashes: readonly string[];
}

export interface RecipientResolverOptions {
  readonly schema?: string;
  /** Roles treated as a tenant's admins for the `tenant_admins` audience. */
  readonly adminRoles?: readonly string[];
  /**
   * Reads an applicant's address for the `job_applicant` audience (ADR-0571), through the tenant's
   * own served store. Absent, such an audience resolves to one recipient recorded dropped — never to
   * nobody, which would complete the dispatch with nothing on record about why nothing was sent.
   */
  readonly applicants?: ApplicantAddressSource;
  /**
   * Reads a data subject's contact address for the `subject_access_requester` audience (ADR-0600):
   * `undefined` when the request is gone, `null` when it names none. Absent, such an audience resolves
   * to one recipient recorded dropped, as an applicant's does.
   */
  readonly requesters?: (tenantId: string, requestId: string) => Promise<string | null | undefined>;
  /**
   * Whether to read who has a Web Push subscription (ADR-0579). On only where the Web Push sender is
   * registered, so a deployment that never configured push never reads a table it may not have
   * applied yet — the recipient query is on every notice's path.
   */
  readonly pushSubscriptions?: boolean;
  /**
   * The native push provider whose device tokens make a person reachable on `push_mobile` (ADR-0624),
   * set only where that provider's sender is registered over the token table. One provider per
   * channel, so at most one of this and `pushSubscriptions` is set; both are read with OR if a caller
   * sets both, which answers "reachable" rather than guessing which to ignore.
   */
  readonly pushDeviceProvider?: NativePushProvider;
}

export const DEFAULT_ADMIN_ROLES: readonly string[] = [
  "erp_admin",
  "tenant_admin",
  "platform_admin",
];

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

/**
 * A member's columns, with the number's confirmation read beside it (ADR-0572): the verification row
 * is the person's (no tenant, no RLS), so the outer join narrows nothing, and the number counts as a
 * destination only where `confirmedPhoneOf` finds the row confirmed *for that number*.
 */
const RECIPIENT_COLUMNS =
  "m.user_id, u.email, u.phone_e164, u.display_name, u.preferred_locale, m.primary_role, m.secondary_roles," +
  " pv.phone_e164 AS confirmed_phone_e164, pv.confirmed_at AS phone_confirmed_at";

const IDENTITY_COLUMNS =
  "m.user_id, u.email, u.phone_e164, u.display_name," +
  " pv.phone_e164 AS confirmed_phone_e164, pv.confirmed_at AS phone_confirmed_at";

const PREFERENCE_COLUMNS = "user_id, category, channel, opted_in, source, updated_at";

const SUPPRESSION_COLUMNS =
  "suppression_id, tenant_id, channel, recipient_address, reason, applied_at, applied_by," +
  " expires_at, source_delivery_id, notes";

/**
 * The drain's own admin audience: `meta.notification_dispatches.audience` carries
 * it structurally, so it never appears in `AUDIENCE_KINDS` (which models the
 * declarative notification contract, not the membership table).
 */
const TenantAdminsAudienceSchema = z.object({
  kind: z.literal("tenant_admins"),
  tenantId: z.string().uuid(),
});

type MembershipPlan =
  | { readonly kind: "roles"; readonly roles: readonly string[] }
  | { readonly kind: "user"; readonly userId: string }
  | { readonly kind: "all" };

function isoOf(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

function isoOrNull(value: unknown): string | null {
  if (value == null) return null;
  return isoOf(value);
}

function sameTenant(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function toStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

function uniqueUuids(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !UUID_RE.test(value)) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function phoneOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The member's number when a code sent to that very number was confirmed, else null — the SQL face of
 * `phoneConfirmed` in `phone-verification.ts`. A number changed since its confirmation compares
 * unequal and is unconfirmed with no second write anywhere.
 */
export function confirmedPhoneOf(row: Record<string, unknown>): string | null {
  const phone = phoneOf(row["phone_e164"]);
  if (phone === null || row["phone_confirmed_at"] == null) return null;
  return phoneOf(row["confirmed_phone_e164"]) === phone ? phone : null;
}

function localeOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function rowToRecipient(row: Record<string, unknown>): ResolvedRecipient | null {
  const userId = row["user_id"];
  const email = row["email"];
  if (typeof userId !== "string" || !UUID_RE.test(userId)) return null;
  if (typeof email !== "string" || email.length === 0) return null;
  const displayName = row["display_name"];
  const primaryRole = row["primary_role"];
  return {
    userId,
    email,
    phoneE164: confirmedPhoneOf(row),
    locale: localeOf(row["preferred_locale"]),
    ...(row["push_subscribed"] === true ? { pushSubscribed: true } : {}),
    displayName: typeof displayName === "string" ? displayName : null,
    primaryRole: typeof primaryRole === "string" ? primaryRole : "",
    secondaryRoles: toStringArray(row["secondary_roles"]),
  };
}

/**
 * INVARIANT: these are the very hashes the delivery ledger stored when it sent
 * to this person, so the set is derived by running the drain's own
 * channel→address rule over every channel rather than restating it here — if
 * `addressFor` changes, the inbox filter follows it.
 */
export function addressHashesFor(input: {
  readonly userId: string;
  readonly email: string;
  readonly phoneE164: string | null;
}): readonly string[] {
  const recipient: ResolvedRecipient = {
    userId: input.userId,
    email: input.email,
    phoneE164: input.phoneE164,
    displayName: null,
    primaryRole: "",
    secondaryRoles: [],
  };
  const hashes = new Set<string>();
  for (const channel of NOTIFICATION_CHANNELS) {
    const address = addressFor(channel, recipient);
    if (address === null || address.length === 0) continue;
    hashes.add(sha256(address));
  }
  return [...hashes].sort();
}

function rowToIdentity(row: Record<string, unknown>): RecipientIdentity | null {
  const userId = row["user_id"];
  const email = row["email"];
  if (typeof userId !== "string" || !UUID_RE.test(userId)) return null;
  if (typeof email !== "string" || email.length === 0) return null;
  const displayName = row["display_name"];
  const phoneE164 = confirmedPhoneOf(row);
  return {
    userId,
    email,
    displayName: typeof displayName === "string" ? displayName : null,
    addressHashes: addressHashesFor({ userId, email, phoneE164 }),
  };
}

function rowToPreferenceEntry(row: Record<string, unknown>): PreferenceMatrixEntry | null {
  const parsed = PreferenceMatrixEntrySchema.safeParse({
    category: row["category"],
    channel: row["channel"],
    optedIn: row["opted_in"] === true,
    updatedAt: isoOrNull(row["updated_at"]) ?? EPOCH_ISO,
    source: row["source"],
  });
  return parsed.success ? parsed.data : null;
}

function buildMatrix(
  userId: string,
  tenantId: string,
  entries: readonly PreferenceMatrixEntry[],
): UserPreferenceMatrix | null {
  const updatedAt = entries.reduce<string>(
    (acc, e) => (Date.parse(e.updatedAt) > Date.parse(acc) ? e.updatedAt : acc),
    EPOCH_ISO,
  );
  const full = UserPreferenceMatrixSchema.safeParse({ userId, tenantId, entries, updatedAt });
  if (full.success) return full.data;
  const empty = UserPreferenceMatrixSchema.safeParse({
    userId,
    tenantId,
    entries: [],
    updatedAt: EPOCH_ISO,
  });
  return empty.success ? empty.data : null;
}

/**
 * Turns a dispatch's structural audience into concrete, addressable recipients
 * plus the preference and suppression facts the eligibility rules consume.
 * Recipient identities are deliberately never persisted on the dispatch, so the
 * drain re-derives them here under the caller's tenant.
 *
 * Both tenant-scoped tables carry RLS, so every method runs inside
 * `withTenantContext` (which binds `app.current_tenant_id` for the transaction)
 * AND binds `tenant_id = $1` as an explicit predicate — defense in depth. The
 * schema name is the only interpolated identifier; every value rides as a bound
 * parameter, including the role list (`$n::text[]`), the user id list
 * (`$n::uuid[]`) and `now`.
 */
export class PostgresRecipientResolver {
  private readonly conn: PgConnection;
  private readonly schema: string;
  private readonly adminRoles: readonly string[];
  private readonly applicants: ApplicantAddressSource | undefined;
  private readonly pushSubscriptions: boolean;
  private readonly pushDeviceProvider: NativePushProvider | null;
  private readonly requesters: RecipientResolverOptions["requesters"];

  constructor(conn: PgConnection, opts: RecipientResolverOptions = {}) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) {
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    }
    this.conn = conn;
    this.schema = schema;
    this.adminRoles = opts.adminRoles ?? DEFAULT_ADMIN_ROLES;
    this.applicants = opts.applicants;
    this.requesters = opts.requesters;
    this.pushSubscriptions = opts.pushSubscriptions === true;
    this.pushDeviceProvider = opts.pushDeviceProvider ?? null;
  }

  private get deviceTokensTable(): string {
    return `${this.schema}.notification_device_tokens`;
  }

  private get pushSubscriptionsTable(): string {
    return `${this.schema}.notification_push_subscriptions`;
  }

  private get membershipTable(): string {
    return `${this.schema}.user_tenant_membership`;
  }

  private get usersTable(): string {
    return `${this.schema}.users`;
  }

  private get phoneVerificationsTable(): string {
    return `${this.schema}.user_phone_verifications`;
  }

  private get preferencesTable(): string {
    return `${this.schema}.notification_preferences`;
  }

  private get suppressionsTable(): string {
    return `${this.schema}.notification_suppressions`;
  }

  /**
   * INVARIANT: an audience the drain cannot understand resolves to "nobody to
   * notify" — never an exception, and never a widened query. The value comes
   * from a JSONB column written by another process, so an unrecognised kind, a
   * malformed shape, or a tenant id other than the caller's all degrade to an
   * empty plan rather than crashing the drain or leaking another tenant's
   * members.
   */
  private planFor(tenantId: string, audience: unknown): MembershipPlan | null {
    if (typeof audience !== "object" || audience === null) return null;
    const admins = TenantAdminsAudienceSchema.safeParse(audience);
    if (admins.success) {
      if (!sameTenant(tenantId, admins.data.tenantId)) return null;
      return { kind: "roles", roles: this.adminRoles };
    }
    const parsed = AudienceSchema.safeParse(audience);
    if (!parsed.success) return null;
    const declared: Audience = parsed.data;
    switch (declared.kind) {
      case "role_in_tenant":
        if (!sameTenant(tenantId, declared.tenantId)) return null;
        return { kind: "roles", roles: [declared.roleSlug] };
      case "tenant_all_users":
        if (!sameTenant(tenantId, declared.tenantId)) return null;
        return { kind: "all" };
      case "specific_user":
        return { kind: "user", userId: declared.userId };
      default:
        return null;
    }
  }

  private membershipQuery(
    tenantId: string,
    plan: MembershipPlan,
  ): { sql: string; params: readonly unknown[] } {
    const params: unknown[] = [tenantId];
    const conditions: string[] = ["m.tenant_id = $1", "m.status = 'active'", "u.status = 'active'"];
    if (plan.kind === "roles") {
      params.push([...plan.roles]);
      const n = params.length;
      conditions.push(
        `(m.primary_role = ANY($${n}::text[]) OR m.secondary_roles && $${n}::text[])`,
      );
    } else if (plan.kind === "user") {
      params.push(plan.userId);
      conditions.push(`m.user_id = $${params.length}::uuid`);
    }
    // Whether the person has a Web Push subscription here (ADR-0579), as one EXISTS beside the row
    // rather than a second query per recipient; the subscription table is tenant-isolated like the
    // membership it is joined to, so the same tenant context answers both.
    // A native provider's tokens are read the same way (ADR-0624), restricted to that provider: a
    // token registered for APNs cannot be reached through Expo.
    const reach: string[] = [];
    if (this.pushSubscriptions) {
      reach.push(
        `EXISTS (SELECT 1 FROM ${this.pushSubscriptionsTable} p WHERE p.tenant_id = m.tenant_id AND p.user_id = m.user_id)`,
      );
    }
    if (this.pushDeviceProvider !== null) {
      params.push(this.pushDeviceProvider);
      reach.push(
        `EXISTS (SELECT 1 FROM ${this.deviceTokensTable} d WHERE d.tenant_id = m.tenant_id AND d.user_id = m.user_id AND d.provider = $${params.length})`,
      );
    }
    const push = reach.length > 0 ? `, (${reach.join(" OR ")}) AS push_subscribed` : "";
    const sql =
      `SELECT ${RECIPIENT_COLUMNS}${push} FROM ${this.membershipTable} m` +
      ` JOIN ${this.usersTable} u ON u.id = m.user_id` +
      ` LEFT JOIN ${this.phoneVerificationsTable} pv ON pv.user_id = u.id` +
      ` WHERE ${conditions.join(" AND ")}` +
      " ORDER BY u.email, m.user_id";
    return { sql, params };
  }

  async resolveAudience(
    tenantId: string,
    audience: unknown,
  ): Promise<readonly ResolvedRecipient[]> {
    const applicant = applicantAudienceOf(audience);
    if (applicant !== null)
      return this.resolveApplicant(tenantId, applicant.tenantId, applicant.candidateId);
    const requester = requesterAudienceOf(audience);
    if (requester !== null)
      return this.resolveRequester(tenantId, requester.tenantId, requester.requestId);
    const plan = this.planFor(tenantId, audience);
    if (plan === null) return [];
    if (plan.kind === "roles" && plan.roles.length === 0) return [];
    const { sql, params } = this.membershipQuery(tenantId, plan);
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query(sql, params);
      const seen = new Set<string>();
      const recipients: ResolvedRecipient[] = [];
      for (const row of result.rows) {
        const recipient = rowToRecipient(row);
        if (recipient === null || seen.has(recipient.userId)) continue;
        seen.add(recipient.userId);
        recipients.push(recipient);
      }
      return recipients;
    });
  }

  /**
   * One applicant, as one recipient: their address read now, or a withheld recipient the drain records
   * dropped. A candidate of another tenant is nobody — the same refusal `planFor` makes — and a lookup
   * that throws propagates, so the tick fails and the dispatch is taken again rather than recorded
   * dropped over a database that was briefly unreachable.
   */
  private async resolveApplicant(
    tenantId: string,
    audienceTenantId: string,
    candidateId: string,
  ): Promise<readonly ResolvedRecipient[]> {
    if (!sameTenant(tenantId, audienceTenantId)) return [];
    const base = {
      userId: applicantRecipientKey(candidateId),
      phoneE164: null,
      displayName: null,
      primaryRole: "",
      secondaryRoles: [],
    } as const;
    if (this.applicants === undefined) {
      return [
        {
          ...base,
          email: "",
          withheld: {
            code: APPLICANT_WITHHELD_CODES.lookupUnavailable,
            reason:
              "this deployment has no applicant address source, so an applicant's message cannot be sent",
          },
        },
      ];
    }
    const address = await this.applicants(tenantId, candidateId);
    if (address.kind === "withheld") {
      return [{ ...base, email: "", withheld: { code: address.code, reason: address.reason } }];
    }
    return [{ ...base, email: address.email }];
  }

  /**
   * One data subject who made an access request, as one recipient (ADR-0600): the contact address on
   * the request, read now, or a withheld recipient the drain records dropped. A request of another
   * tenant is nobody; a lookup that throws propagates, so the tick fails and the dispatch is retried
   * rather than recorded dropped over a database that was briefly unreachable.
   */
  private async resolveRequester(
    tenantId: string,
    audienceTenantId: string,
    requestId: string,
  ): Promise<readonly ResolvedRecipient[]> {
    if (!sameTenant(tenantId, audienceTenantId)) return [];
    const base = {
      userId: requesterRecipientKey(requestId),
      phoneE164: null,
      displayName: null,
      primaryRole: "",
      secondaryRoles: [],
    } as const;
    const withheld = (code: string, reason: string): readonly ResolvedRecipient[] => [
      { ...base, email: "", withheld: { code, reason } },
    ];
    if (this.requesters === undefined) {
      return withheld(
        REQUESTER_WITHHELD_CODES.noAddress,
        "this deployment reads no requester address",
      );
    }
    const address = await this.requesters(tenantId, requestId);
    if (address === undefined) {
      return withheld(
        REQUESTER_WITHHELD_CODES.requestGone,
        "the request this notice is about is no longer held",
      );
    }
    if (!isSendableRequesterAddress(address)) {
      return withheld(
        REQUESTER_WITHHELD_CODES.noAddress,
        "the request names no address a notice can be sent to",
      );
    }
    return [{ ...base, email: address }];
  }

  private get identityQuery(): string {
    return (
      `SELECT ${IDENTITY_COLUMNS} FROM ${this.membershipTable} m` +
      ` JOIN ${this.usersTable} u ON u.id = m.user_id` +
      ` LEFT JOIN ${this.phoneVerificationsTable} pv ON pv.user_id = u.id` +
      " WHERE m.tenant_id = $1 AND m.status = 'active' AND u.status = 'active'" +
      " AND m.user_id = ANY($2::uuid[])" +
      " ORDER BY u.email, m.user_id"
    );
  }

  /**
   * INVARIANT: an identity is only returned for an active member of THIS
   * tenant, so a caller can never turn another tenant's user id into the
   * address hashes that would unlock that person's delivery rows.
   */
  async identityFor(tenantId: string, userId: string): Promise<RecipientIdentity | null> {
    const identities = await this.identitiesFor(tenantId, [userId]);
    return identities.get(userId) ?? null;
  }

  async identitiesFor(
    tenantId: string,
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, RecipientIdentity>> {
    const ids = uniqueUuids(userIds);
    const identities = new Map<string, RecipientIdentity>();
    if (ids.length === 0) return identities;
    const sql = this.identityQuery;
    const rows = await withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query(sql, [tenantId, [...ids]]);
      return result.rows;
    });
    for (const row of rows) {
      const identity = rowToIdentity(row);
      if (identity === null || identities.has(identity.userId)) continue;
      identities.set(identity.userId, identity);
    }
    return identities;
  }

  async preferencesFor(
    tenantId: string,
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, UserPreferenceMatrix>> {
    const ids = uniqueUuids(userIds);
    const matrices = new Map<string, UserPreferenceMatrix>();
    if (ids.length === 0) return matrices;
    const sql =
      `SELECT ${PREFERENCE_COLUMNS} FROM ${this.preferencesTable}` +
      " WHERE tenant_id = $1 AND user_id = ANY($2::uuid[])" +
      " ORDER BY user_id, category, channel";
    const rows = await withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query(sql, [tenantId, [...ids]]);
      return result.rows;
    });
    const byUser = new Map<string, Map<string, PreferenceMatrixEntry>>();
    for (const row of rows) {
      const userId = row["user_id"];
      if (typeof userId !== "string") continue;
      const entry = rowToPreferenceEntry(row);
      if (entry === null) continue;
      const bucket = byUser.get(userId) ?? new Map<string, PreferenceMatrixEntry>();
      bucket.set(`${entry.category}|${entry.channel}`, entry);
      byUser.set(userId, bucket);
    }
    for (const userId of ids) {
      const entries = [...(byUser.get(userId)?.values() ?? [])];
      const matrix = buildMatrix(userId, tenantId, entries);
      if (matrix !== null) matrices.set(userId, matrix);
    }
    return matrices;
  }

  async activeSuppressions(
    tenantId: string,
    channel: NotificationChannel,
    now: Date,
  ): Promise<readonly SuppressionRecord[]> {
    const sql =
      `SELECT ${SUPPRESSION_COLUMNS} FROM ${this.suppressionsTable}` +
      " WHERE tenant_id = $1 AND channel = $2 AND (expires_at IS NULL OR expires_at > $3)" +
      " ORDER BY applied_at DESC, suppression_id";
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query(sql, [tenantId, channel, now.toISOString()]);
      const records: SuppressionRecord[] = [];
      for (const row of result.rows) {
        const parsed = SuppressionRecordSchema.safeParse({
          id: row["suppression_id"],
          tenantId: row["tenant_id"],
          channel: row["channel"],
          recipientAddress: row["recipient_address"],
          reason: row["reason"],
          appliedAt: isoOrNull(row["applied_at"]) ?? EPOCH_ISO,
          appliedBy: row["applied_by"] == null ? null : String(row["applied_by"]),
          expiresAt: isoOrNull(row["expires_at"]),
          sourceDeliveryId:
            row["source_delivery_id"] == null ? null : String(row["source_delivery_id"]),
          notes: row["notes"] == null ? undefined : String(row["notes"]),
        });
        if (!parsed.success) {
          // Fail closed, as the platform-wide invariant requires: a suppression row exists to stop mail
          // to an address, so skipping the one row we cannot read means mailing exactly the address it
          // was protecting — and for a hard bounce that feeds the rate a provider throttles the whole
          // sending domain over.
          //
          // The cost is bounded by design: `drainAllTenants` catches per tenant and continues, so this
          // stops one tenant's sweep and retries on the next one, rather than taking down delivery
          // platform-wide. Loud and recoverable beats quiet and wrong.
          //
          // The id, never the address — a suppression names a real person's mailbox and this message
          // reaches logs.
          throw new Error(
            `suppression row ${String(row["suppression_id"])} does not satisfy SuppressionRecordSchema; ` +
              "refusing to deliver on this channel until it is corrected",
          );
        }
        records.push(parsed.data);
      }
      return records;
    });
  }
}
