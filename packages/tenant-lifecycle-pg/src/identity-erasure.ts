import type { PgConnection } from "@crossengin/kernel-pg";

/**
 * The people a company deletion leaves behind, and the company row itself (ADR-0610).
 *
 * `meta.users` carries no `tenant_id`, so the shared-table erasure never reaches it: it erased every
 * membership of the deleted company and left each member's email, name and phone in place, now
 * linked to no company at all, with nothing in the proof saying so. This module decides what
 * happens to those rows, inside the deletion's transaction:
 *
 *   - a member who **still has a membership row in another company** (any status — a revoked
 *     membership is that company's record of a former member) keeps the row untouched;
 *   - a member who is **named as the executor or approver of this deletion** keeps it too, because
 *     the tombstone and the request name them and the act being recorded is theirs;
 *   - every other member is **erased**: the row is deleted when nothing references it, and
 *     otherwise anonymised in place — every identifying column overwritten, the credential removed,
 *     the status `deleted` — because 98 catalogued columns still reference `meta.users` with
 *     `ON DELETE RESTRICT`, several of them on tables the erasure deliberately retains (the access
 *     reviews, compliance attestations and public keys) and on platform-wide tables no tenant
 *     erasure touches. A refused `DELETE` there is a record outliving the deletion that names the
 *     person by id, and overwriting what identifies them destroys the personal data while leaving
 *     the reference valid.
 *
 * Which of the two happened is decided by the database and not by a census of the 98 references:
 * each delete runs in a savepoint and a `23503` rolls back to it and anonymises instead. A census
 * would be a second spelling of the foreign keys that goes stale the next time one is added.
 *
 * The eraser reads only `id` and `session_epoch` of `meta.users` — never an email, a name or a
 * credential hash — and may update only the columns the anonymisation overwrites. That is why the
 * row's bytes are not measured: `pg_column_size` of the row would need every column readable, and
 * under-reporting what was measured is the house rule for this figure.
 */

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

/** The columns the anonymisation overwrites, and so the only `meta.users` columns the eraser may update. */
export const USER_ANONYMISED_COLUMNS: readonly string[] = Object.freeze([
  "email",
  "display_name",
  "phone_e164",
  "status",
  "last_login_at",
  "credential_hash",
  "credential_updated_at",
  "credential_failed_attempts",
  "credential_locked_until",
  "session_epoch",
  "preferred_locale",
  "updated_at",
]);

/** The `meta.users` columns the eraser reads: the key, and the epoch the anonymisation advances. */
export const USER_READ_COLUMNS: readonly string[] = Object.freeze(["id", "session_epoch"]);

/** The `meta.tenants` columns the in-transaction retirement writes (and so the row lock needs). */
export const TENANT_RETIRE_COLUMNS: readonly string[] = Object.freeze(["status", "updated_at"]);

/**
 * The address an anonymised row is left with. `meta.users.email` is `NOT NULL` and `UNIQUE`, so it
 * cannot be blanked; this names the row's own id, which is not personal data once nothing else
 * identifies the row, under a domain RFC 2606 reserves so nothing can ever be sent to it.
 */
export function anonymisedUserEmail(userId: string): string {
  return `erased+${userId.toLowerCase()}@erased.invalid`;
}

/** Throws on a schema that is not a plain identifier: it is interpolated into every statement here. */
function schemaOf(schema: string): void {
  if (!IDENT_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
}

function toInt(value: unknown): number {
  if (typeof value === "number") return Math.trunc(value);
  const parsed = Number(typeof value === "string" ? value : NaN);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
}

function ids(rows: readonly { readonly user_id?: unknown; readonly id?: unknown }[]): string[] {
  const out = new Set<string>();
  for (const row of rows) {
    const v = row.user_id ?? row.id;
    if (typeof v === "string" && UUID_RE.test(v)) out.add(v.toLowerCase());
  }
  return [...out].sort();
}

/**
 * Locks the company row `FOR UPDATE` for the rest of the deletion's transaction, and says whether
 * there is one.
 *
 * This is what closes the write window between the erasure's confirm-absence pass and the commit
 * (ADR-0610, register P2.11). Every insert into a table whose `tenant_id` references `meta.tenants`
 * takes `FOR KEY SHARE` on this row to check the key, and `FOR KEY SHARE` conflicts with
 * `FOR UPDATE` — so a writer that started before the lock finishes first (and its rows are erased),
 * and one that starts after it waits until this transaction has committed. The lock is taken before
 * anything else, so the erasure and its confirmation run with no such insert in flight.
 *
 * It covers only tables with that foreign key, which is stated rather than hidden: the shipped
 * document store's `meta.operate_entity_records` has it, the column store's entity tables do not
 * (the emitter writes their `tenant_id` with no reference), and no other lock a writer takes exists
 * for them to wait on.
 *
 * An id that is not a uuid is answered `false` without a statement: the cast would raise, and the
 * erasure refuses that id by name a moment later, with nothing destroyed.
 */
export async function lockTenantRowWithin(
  tx: PgConnection,
  tenantId: string,
  opts: { readonly schema?: string } = {},
): Promise<boolean> {
  const schema = opts.schema ?? "meta";
  schemaOf(schema);
  if (!UUID_RE.test(tenantId)) return false;
  const result = await tx.query<{ readonly id: unknown }>(
    `SELECT id FROM ${schema}.tenants WHERE id = $1::uuid FOR UPDATE`,
    [tenantId],
  );
  return result.rows.length > 0;
}

/**
 * Retires the company row inside the deletion's transaction, so the data, its proof and the row's
 * `deleted` status commit together (ADR-0610).
 *
 * Before this the row was retired by the caller after the commit — ADR-0316's order, whose stated
 * reason (the audit record's `tenant_id` references the row) ADR-0335 removed. The one thing that
 * order still protected is the lifecycle trail's `fromState`, which is read inside the transaction
 * before this runs. The caller's own retirement after the commit stays and finds the row already
 * `deleted`, which its unconditional `UPDATE` answers as retired.
 */
export async function retireTenantWithin(
  tx: PgConnection,
  tenantId: string,
  opts: { readonly schema?: string } = {},
): Promise<boolean> {
  const schema = opts.schema ?? "meta";
  schemaOf(schema);
  if (!UUID_RE.test(tenantId)) return false;
  const result = await tx.query<{ readonly id: unknown }>(
    `UPDATE ${schema}.tenants SET status = 'deleted', updated_at = now()` +
      " WHERE id = $1::uuid RETURNING id",
    [tenantId],
  );
  return result.rows.length > 0;
}

/**
 * Every user holding a membership row in this company, read **before** the erasure deletes those
 * rows — afterwards nothing records who the company's members were.
 */
export async function memberUserIdsWithin(
  tx: PgConnection,
  tenantId: string,
  opts: { readonly schema?: string } = {},
): Promise<readonly string[]> {
  const schema = opts.schema ?? "meta";
  schemaOf(schema);
  if (!UUID_RE.test(tenantId)) return [];
  const result = await tx.query<{ readonly user_id: unknown }>(
    `SELECT DISTINCT user_id FROM ${schema}.user_tenant_membership WHERE tenant_id = $1::uuid`,
    [tenantId],
  );
  return ids(result.rows);
}

export interface IdentityErasure {
  /** How many members the company had: every user whose row this step decided about. */
  readonly examined: number;
  /** Rows deleted, because nothing that outlives the deletion referenced them. */
  readonly deleted: number;
  /** Rows anonymised in place, because a retained or platform-wide record references them. */
  readonly anonymised: number;
  /** Rows kept untouched because the user still has a membership row in another company. */
  readonly keptForOtherCompanies: number;
  /** Rows kept untouched because the user executed or approved this deletion. */
  readonly keptAsDeletionActor: number;
  /** Phone-verification rows deleted for the erased users (that table has no `tenant_id`). */
  readonly phoneVerificationsDeleted: number;
}

/** The savepoint each user's delete runs under, so a refused delete costs only that statement. */
const SAVEPOINT = "ce_identity_erasure";

/**
 * Decides, for each of the company's members, whether the user row is deleted, anonymised or kept,
 * and does it — inside the deletion's transaction, **after** the shared-table erasure has emptied
 * this company's memberships.
 *
 * The rows are locked `FOR UPDATE` before the remaining memberships are counted: a concurrent grant
 * into another company takes `FOR KEY SHARE` on the user row, so either it committed before the lock
 * (and the count sees it, so the row is kept) or it waits for this transaction and then fails its
 * own foreign key against a deleted row.
 *
 * Throws on anything but a `23503` from a delete. By the time this runs the erasure has destroyed
 * rows in this transaction, and the pipeline's rule is that the only exit after the first
 * destructive statement is a throw.
 */
export async function eraseFormerMembersWithin(
  tx: PgConnection,
  members: readonly string[],
  opts: { readonly schema?: string; readonly actors: readonly string[] },
): Promise<IdentityErasure> {
  const schema = opts.schema ?? "meta";
  schemaOf(schema);
  const candidates = [
    ...new Set(members.filter((m) => UUID_RE.test(m)).map((m) => m.toLowerCase())),
  ].sort();
  const empty: IdentityErasure = {
    examined: candidates.length,
    deleted: 0,
    anonymised: 0,
    keptForOtherCompanies: 0,
    keptAsDeletionActor: 0,
    phoneVerificationsDeleted: 0,
  };
  if (candidates.length === 0) return empty;

  await tx.query(
    `SELECT id FROM ${schema}.users WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
    [candidates],
  );
  const elsewhere = new Set(
    ids(
      (
        await tx.query<{ readonly user_id: unknown }>(
          `SELECT DISTINCT user_id FROM ${schema}.user_tenant_membership WHERE user_id = ANY($1::uuid[])`,
          [candidates],
        )
      ).rows,
    ),
  );
  const actors = new Set(opts.actors.map((a) => a.toLowerCase()));
  const keptForOtherCompanies = candidates.filter((c) => elsewhere.has(c)).length;
  const keptAsDeletionActor = candidates.filter((c) => !elsewhere.has(c) && actors.has(c)).length;
  const toErase = candidates.filter((c) => !elsewhere.has(c) && !actors.has(c));
  if (toErase.length === 0) return { ...empty, keptForOtherCompanies, keptAsDeletionActor };

  // Explicitly and first, so the figure is measured: the cascade from a deleted user would remove
  // these rows unmeasured, and an anonymised user's rows would not be removed at all.
  const phones = await tx.query<{ readonly n: unknown }>(
    `WITH d AS (DELETE FROM ${schema}.user_phone_verifications WHERE user_id = ANY($1::uuid[]) RETURNING 1)` +
      " SELECT count(*) AS n FROM d",
    [toErase],
  );

  let deleted = 0;
  let anonymised = 0;
  for (const userId of toErase) {
    await tx.query(`SAVEPOINT ${SAVEPOINT}`);
    try {
      const result = await tx.query<{ readonly n: unknown }>(
        `WITH d AS (DELETE FROM ${schema}.users WHERE id = $1::uuid RETURNING 1) SELECT count(*) AS n FROM d`,
        [userId],
      );
      await tx.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
      deleted += toInt(result.rows[0]?.n);
      continue;
    } catch (err) {
      if (sqlState(err) !== "23503") throw err;
      await tx.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      await tx.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    }
    const result = await tx.query<{ readonly id: unknown }>(
      `UPDATE ${schema}.users SET email = $2, display_name = NULL, phone_e164 = NULL,` +
        " status = 'deleted', last_login_at = NULL, credential_hash = NULL," +
        " credential_updated_at = NULL, credential_failed_attempts = 0," +
        " credential_locked_until = NULL, session_epoch = session_epoch + 1," +
        " preferred_locale = NULL, updated_at = now()" +
        " WHERE id = $1::uuid RETURNING id",
      [userId, anonymisedUserEmail(userId)],
    );
    anonymised += result.rows.length;
  }
  return {
    ...empty,
    deleted,
    anonymised,
    keptForOtherCompanies,
    keptAsDeletionActor,
    phoneVerificationsDeleted: toInt(phones.rows[0]?.n),
  };
}

function sqlState(err: unknown): string | null {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? (err as { code: unknown }).code
      : null;
  return typeof code === "string" ? code : null;
}
