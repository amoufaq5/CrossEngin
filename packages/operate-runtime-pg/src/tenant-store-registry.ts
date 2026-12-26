import { manifestHash, type Manifest } from "@crossengin/kernel/manifest";
import type { PgConnection } from "@crossengin/kernel-pg";
import {
  AggregateDeclined,
  isAssociationCounter,
  isAssociationReader,
  isAssociationWriter,
  isEntityAggregator,
  isReadSnapshotStore,
  isTransactional,
  ReadSnapshotUnavailable,
  type AssociationReader,
  type AssociationWriter,
  type ConditionalRemove,
  type ConditionalUpdate,
  type EntityAggregateQuery,
  type EntityAggregateResult,
  type EntityAggregator,
  type EntityRecord,
  type EntityStore,
  type ListPage,
  type ListQuery,
  type ReadSnapshotStore,
  type TransactionalEntityStore,
  type RowLock,
  type UpdatePrecondition,
} from "@crossengin/operate-runtime";

import { ColumnMappedEntityStore, type ColumnEncryptionKeySource } from "./column-store.js";
import { tenantSchemaName, DEFAULT_TENANT_SCHEMA_PREFIX } from "./tenant-schema.js";
import {
  applyTenantManifestSchema,
  applyTenantManifestSchemaWithin,
  prepareTenantManifestSchema,
  type TenantSchemaApplication,
  type TenantSchemaOptions,
} from "./tenant-schema-apply.js";

const DEFAULT_REFUSAL_RETRY_MS = 60_000;

/** A store that can answer whether two rows are linked. Structural, like `isAssociationReader`. */
interface LinkChecker {
  isLinked(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<boolean>;
}

function isLinkChecker(store: unknown): store is LinkChecker {
  return typeof (store as { isLinked?: unknown } | null)?.isLinked === "function";
}

export interface TenantColumnStoreRegistryOptions {
  /** Prefix for tenant schema names (default `t_`). */
  readonly prefix?: string;
  /** SQL expression yielding the pgcrypto key, passed to each tenant's store. */
  readonly encryptionKeyRef?: string;
  /**
   * Resolves one tenant's pgcrypto key value, passed to that tenant's store.
   *
   * Mirrors `resolveSchema`: a function the registry calls, not a value it holds,
   * so a per-tenant key may be fetched. Without it, a tenant whose manifest
   * declares a `phi`/`regulated` field cannot be served at all — the store
   * refuses at construction with `ColumnEncryptionUnavailable` rather than
   * provisioning a `BYTEA` column and 500ing on the first write.
   */
  readonly encryptionKey?: ColumnEncryptionKeySource;
  /**
   * Called once per *fresh* application (not on a memoised hit), for logging. `refusal` is `null`
   * for an applied one and otherwise says what the tenant is served while it stands — the same
   * answer `ensureServing` gives, from the same probe, so a log line cannot name the fallback for a
   * tenant whose requests are refused as stranded.
   */
  readonly onApplication?: (
    application: TenantSchemaApplication,
    refusal: RefusedServing | null,
  ) => void;
  /**
   * How long a refused application is remembered before it is retried (default
   * 60s). A refusal is memoised at all so a tenant whose manifest needs a manual
   * type change does not make every request re-introspect their schema; it
   * *expires* so that an operator who runs the reported SQL is picked up without
   * restarting the process.
   */
  readonly refusalRetryMs?: number;
  readonly now?: () => number;
  /**
   * Overrides the schema derived from the tenant id — pass the tenant's recorded
   * `meta.tenants.schema_name` here so a tenant does not end up owning two schema
   * names. Resolved once per application, so it may hit the database.
   */
  readonly resolveSchema?: (tenantId: string) => string | Promise<string>;
  /**
   * The role each tenant's schema is created as and owned by (`TenantSchemaOptions.ownerRole`,
   * ADR-0491). Absent, the registry's own connection role owns them. Readable back through
   * `schemaOwnerRole`, so a boot line states what this registry does rather than what was passed.
   */
  readonly schemaOwnerRole?: string;
}

interface RegistryEntry {
  readonly manifestHash: string;
  readonly application: TenantSchemaApplication;
  /** When a refused entry stops being trusted; Infinity for an applied one. */
  readonly validUntil: number;
  /**
   * For a refusal with nothing applied before it, whether the tenant's schema already held tables
   * when it was refused — `stranded` against `refused`. Null for every other entry.
   */
  readonly occupied: boolean | null;
}

/** The last application that succeeded for a tenant, and the store and manifest it serves. */
interface AppliedServing {
  readonly manifestHash: string;
  readonly manifest: Manifest;
  readonly application: TenantSchemaApplication;
  readonly store: ColumnMappedEntityStore;
}

/**
 * What a refused application leaves a tenant served, as {@link TenantServing}'s three refusal arms
 * name it: the last applied pair, the fallback store, or nothing at all.
 */
export type RefusedServing =
  | { readonly kind: "retained"; readonly retained: RetainedApplication }
  | { readonly kind: "fallback" }
  | { readonly kind: "stranded"; readonly schema: string };

/** The last applied manifest a refused re-application left in service. */
export interface RetainedApplication {
  readonly manifestHash: string;
  readonly schema: string;
}

/**
 * What a tenant's gateway must be compiled against, after `ensureServing`.
 *
 * `retained` is the arm this type exists for. A re-activation whose application is refused leaves
 * the tenant's schema exactly as the previous manifest built it — a refusal executes no DDL — so
 * the previous manifest and its store are still a coherent pair, while the requested manifest has
 * no store at all. Compiling the requested manifest over the fallback store is what used to
 * happen: every read answered *absent* for rows that sit in the tenant's own tables and every write
 * landed in a different table, so the tenant's data split across two places with nothing refused.
 *
 * `refused` (nothing applied before, and the tenant's schema holds no table) keeps ADR-0314's
 * answer — the requested manifest over the fallback — because there is no earlier pair to keep and
 * no row of the tenant's anywhere but the fallback.
 */
export type TenantServing =
  | {
      readonly kind: "applied";
      readonly manifest: Manifest;
      readonly application: TenantSchemaApplication;
    }
  | {
      readonly kind: "retained";
      readonly manifest: Manifest;
      readonly retained: RetainedApplication;
      /** The refused application of the requested manifest. */
      readonly application: TenantSchemaApplication;
    }
  | {
      readonly kind: "refused";
      readonly manifest: Manifest;
      readonly application: TenantSchemaApplication;
    }
  | {
      /**
       * Refused, nothing applied **by this process**, and the tenant's schema already holds tables —
       * so some earlier application (before a restart, or on another replica) put the tenant's rows
       * there. The fallback is not ADR-0314's degraded answer here but the wrong one, and this
       * process does not know which manifest built those tables, so it has no coherent pair to
       * serve. The caller refuses; see `TenantSchemaStranded`.
       */
      readonly kind: "stranded";
      readonly manifest: Manifest;
      readonly application: TenantSchemaApplication;
    };

/**
 * A tenant whose activated manifest was refused over a schema that already holds their tables,
 * and whose last applied manifest this process does not know.
 *
 * Thrown by the gateway build rather than answered with the fallback store, because that answer was
 * measured wrong in both directions: a read through the JSONB fallback answers *absent* for rows in
 * the tenant's own tables, and a write lands in a different table from every row before it, with a
 * 200 either way. A refusal is the only answer that is not a wrong one.
 */
export class TenantSchemaStranded extends Error {
  readonly tenantId: string;
  readonly schema: string;

  constructor(tenantId: string, schema: string) {
    super(
      `tenant ${tenantId}'s activated manifest was refused over schema ${schema}, which already ` +
        `holds their tables, and this process has no applied manifest to keep serving them under. ` +
        `Run the SQL the refusal reported, or re-activate the manifest that built ${schema}.`,
    );
    this.name = "TenantSchemaStranded";
    this.tenantId = tenantId;
    this.schema = schema;
  }
}

const SCHEMA_HOLDS_TABLES_SQL =
  "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_tables WHERE schemaname = $1) AS occupied";

/**
 * Owns one `ColumnMappedEntityStore` per tenant that serves its own activated
 * manifest, each bound to that tenant's schema, plus the DDL application that
 * makes the schema real.
 *
 * `ensure` is the whole lifecycle: idempotent, memoised on the manifest hash, and
 * safe to call on every activation, every boot and every request. The first call
 * for a `(tenant, manifest)` pair applies the DDL; every later one is a map
 * lookup. A *changed* manifest has a different hash, so it re-applies — which is
 * how a tenant's second activation gains its new fields.
 *
 * `storeFor` is deliberately synchronous and deliberately does **not** provision:
 * it answers "is this tenant's schema known-good right now", so a request path
 * can route without an await and without a hidden DDL round trip. A tenant with
 * no applied manifest — never ensured, or refused on the first activation — reads
 * as null and the caller falls back; a refused *re*-activation keeps answering the
 * last applied store (see `TenantServing`).
 */
export class TenantColumnStoreRegistry {
  private readonly conn: PgConnection;
  private readonly prefix: string;
  private readonly encryptionKeyRef: string | undefined;
  private readonly encryptionKey: ColumnEncryptionKeySource | undefined;
  private readonly onApplication:
    | ((application: TenantSchemaApplication, refusal: RefusedServing | null) => void)
    | null;
  private readonly refusalRetryMs: number;
  private readonly now: () => number;
  private readonly resolveSchema: ((tenantId: string) => string | Promise<string>) | null;
  /** The role per-tenant schemas are created as, or `null` for this connection's own role. */
  readonly schemaOwnerRole: string | null;
  private readonly entries = new Map<string, RegistryEntry>();
  /**
   * Kept apart from `entries` so a refused re-application cannot overwrite it: `entries` is the
   * memo of the latest attempt, this is what is being served.
   */
  private readonly applied = new Map<string, AppliedServing>();
  /** In-flight applications, so concurrent first requests for one tenant do one apply. */
  private readonly inFlight = new Map<string, Promise<TenantSchemaApplication>>();

  constructor(conn: PgConnection, opts: TenantColumnStoreRegistryOptions = {}) {
    this.conn = conn;
    this.prefix = opts.prefix ?? DEFAULT_TENANT_SCHEMA_PREFIX;
    this.encryptionKeyRef = opts.encryptionKeyRef;
    this.encryptionKey = opts.encryptionKey;
    this.onApplication = opts.onApplication ?? null;
    this.refusalRetryMs = opts.refusalRetryMs ?? DEFAULT_REFUSAL_RETRY_MS;
    this.now = opts.now ?? Date.now;
    this.resolveSchema = opts.resolveSchema ?? null;
    this.schemaOwnerRole = opts.schemaOwnerRole ?? null;
  }

  /**
   * The schema this tenant's own tables live in, as derived from the tenant id.
   * Throws on a non-UUID tenant id. With a `resolveSchema` override configured the
   * authoritative answer is `applicationFor(tenantId)?.schema` — this one is the
   * default the override replaces.
   */
  schemaFor(tenantId: string): string {
    return tenantSchemaName(tenantId, this.prefix);
  }

  /**
   * Applies `manifest` to this tenant's schema if it has not already been applied,
   * and returns what that application did. Memoised per `(tenantId, manifest
   * hash)`; a refusal is remembered for `refusalRetryMs` and then retried.
   */
  async ensure(tenantId: string, manifest: Manifest): Promise<TenantSchemaApplication> {
    const hash = manifestHash(manifest);
    const cached = this.entries.get(tenantId);
    if (cached !== undefined && cached.manifestHash === hash && cached.validUntil > this.now()) {
      return cached.application;
    }
    const pending = this.inFlight.get(tenantId);
    if (pending !== undefined) {
      const application = await pending;
      // Another caller may have been applying a *different* manifest; if so, fall
      // through and apply ours rather than reporting theirs as ours.
      if (application.manifestHash === hash) return application;
    }
    const run = this.apply(tenantId, manifest, hash);
    this.inFlight.set(tenantId, run);
    try {
      return await run;
    } finally {
      if (this.inFlight.get(tenantId) === run) this.inFlight.delete(tenantId);
    }
  }

  /**
   * `ensure`, answering which manifest the tenant is served under — see `TenantServing`. A gateway
   * compiled for this tenant must be compiled against `manifest` here and not against the one asked
   * for, or the manifest it validates against and the store it writes through describe different
   * schemas.
   */
  async ensureServing(tenantId: string, manifest: Manifest): Promise<TenantServing> {
    const application = await this.ensure(tenantId, manifest);
    if (application.applied) return { kind: "applied", manifest, application };
    const last = this.applied.get(tenantId);
    if (last === undefined) {
      // The occupancy the refusal was logged with, so the log line and this answer are one fact.
      // Probed again only when the memo is another manifest's — a concurrent ensure replaced it.
      const entry = this.entries.get(tenantId);
      const occupied =
        entry?.manifestHash === application.manifestHash && entry.occupied !== null
          ? entry.occupied
          : await this.schemaHoldsTables(application.schema);
      return { kind: occupied ? "stranded" : "refused", manifest, application };
    }
    return {
      kind: "retained",
      manifest: last.manifest,
      retained: { manifestHash: last.manifestHash, schema: last.application.schema },
      application,
    };
  }

  /**
   * The options an application of this tenant's schema runs with — the schema this registry serves
   * them from and the role it creates it as — so the two caller-held entry points below and `apply`
   * cannot come to address different schemas.
   */
  private async optionsFor(tenantId: string): Promise<TenantSchemaOptions> {
    const schema = this.resolveSchema === null ? undefined : await this.resolveSchema(tenantId);
    return {
      prefix: this.prefix,
      ...(schema !== undefined ? { schema } : {}),
      ...(this.schemaOwnerRole !== null ? { ownerRole: this.schemaOwnerRole } : {}),
    };
  }

  /**
   * The outside-a-transaction half of provisioning this tenant's schema for `manifest` (ADR-0557):
   * the plan and the extensions, creating nothing in the tenant's schema. `null` when ready; a
   * returned application is the refusal. Remembers nothing.
   */
  async prepare(tenantId: string, manifest: Manifest): Promise<TenantSchemaApplication | null> {
    return prepareTenantManifestSchema(
      this.conn,
      tenantId,
      manifest,
      await this.optionsFor(tenantId),
    );
  }

  /**
   * Applies `manifest` to this tenant's schema inside the caller's transaction (ADR-0557), so the
   * schema exists exactly when that transaction commits. **Remembers nothing**: the transaction may
   * yet roll back, and a memo of an application that did not commit would hand out a store bound to
   * tables that do not exist. The caller drops the memo after its commit (`forgetApplication`), and
   * the next `ensure` re-applies — a no-op against the tables this one created.
   */
  async applyWithin(
    tx: PgConnection,
    tenantId: string,
    manifest: Manifest,
  ): Promise<TenantSchemaApplication> {
    return applyTenantManifestSchemaWithin(tx, tenantId, manifest, await this.optionsFor(tenantId));
  }

  private async apply(
    tenantId: string,
    manifest: Manifest,
    hash: string,
  ): Promise<TenantSchemaApplication> {
    const application = await applyTenantManifestSchema(
      this.conn,
      tenantId,
      manifest,
      await this.optionsFor(tenantId),
    );
    const store = application.applied
      ? new ColumnMappedEntityStore(this.conn, manifest, {
          schema: application.schema,
          ...(this.encryptionKeyRef !== undefined
            ? { encryptionKeyRef: this.encryptionKeyRef }
            : {}),
          ...(this.encryptionKey !== undefined ? { encryptionKey: this.encryptionKey } : {}),
        })
      : null;
    // An *applied* entry never expires (`validUntil` is Infinity), so nothing re-reads a key
    // source on a cache hit. That bounds what this registry does about rotation, and the bound is
    // worth stating rather than discovering: `encryptionKey` is a function the store calls **per
    // op**, so this registry holds no key of its own and pins only the *resolver*.
    //
    // What it does **not** buy is the property an earlier version of this comment claimed — that a
    // rotated per-tenant DEK is "picked up by the next operation without any cache work". That is
    // true of this registry and false of the deployment, because the resolver the deployment
    // actually passes (`buildEnvelopeKeySource`) memoises per tenant, so *it* decides when a
    // rotation bites, for up to its `--column-key-ttl-ms`. And `forget(tenantId)` is not the remedy
    // either: it drops this registry's schema-application entry and cannot reach that cache. The
    // only two things that end a stale key are the resolver's TTL lapsing and a process restart
    // (ADR-0349, which built the rotation this paragraph used to speculate about).
    //
    // There is still deliberately no rotation machinery here — re-encrypting existing ciphertext
    // under a new key is `rekeyTenant`'s, in one transaction per tenant — and a registry that
    // silently started serving a new key over old ciphertext would read "Wrong key or corrupt data"
    // as an ordinary read failure.
    if (store !== null) {
      this.applied.set(tenantId, { manifestHash: hash, manifest, application, store });
    }
    const last = this.applied.get(tenantId);
    // Asked only of a refusal with nothing applied, which is the one arm it decides, so the applied
    // path costs nothing. `pg_tables` lists every table whatever the session's privileges, so a
    // confined role reads the same answer an owner does.
    const occupied =
      store === null && last === undefined
        ? await this.schemaHoldsTables(application.schema)
        : null;
    this.entries.set(tenantId, {
      manifestHash: hash,
      application,
      validUntil: application.applied ? Number.POSITIVE_INFINITY : this.now() + this.refusalRetryMs,
      occupied,
    });
    this.onApplication?.(
      application,
      store !== null
        ? null
        : last !== undefined
          ? {
              kind: "retained",
              retained: { manifestHash: last.manifestHash, schema: last.application.schema },
            }
          : occupied === true
            ? { kind: "stranded", schema: application.schema }
            : { kind: "fallback" },
    );
    return application;
  }

  private async schemaHoldsTables(schema: string): Promise<boolean> {
    const probe = await this.conn.query(SCHEMA_HOLDS_TABLES_SQL, [schema]);
    return (probe.rows[0] as { occupied?: unknown } | undefined)?.occupied === true;
  }

  /**
   * The store of the tenant's last *applied* manifest, or null when nothing has ever been applied
   * for them. Synchronous and side-effect free.
   *
   * A refusal does not clear it, and that is the difference from what this answered before: a
   * refused re-activation used to replace the tenant's store with `null`, so the router sent a
   * tenant whose rows live in their own tables to the fallback store. The refused application
   * executed no DDL, so the last applied store still describes the schema exactly.
   */
  storeFor(tenantId: string): ColumnMappedEntityStore | null {
    return this.applied.get(tenantId)?.store ?? null;
  }

  /** The last application recorded for this tenant, for an admin or diagnostic read. */
  applicationFor(tenantId: string): TenantSchemaApplication | null {
    return this.entries.get(tenantId)?.application ?? null;
  }

  /**
   * Drops the memo of the latest application, so the next `ensure` re-applies and re-introspects,
   * while the last applied store keeps serving until a new application succeeds. Wire this to
   * whatever notices an activation (the manifest activation poller): a re-activation is a reason to
   * try again, not evidence that the schema the tenant is being served from has gone.
   */
  forgetApplication(tenantId: string): void {
    this.entries.delete(tenantId);
  }

  /**
   * Drops everything remembered about one tenant, including the store being served — for when the
   * schema itself is gone (an erasure), where handing out a store bound to dropped tables would fail
   * every request instead of falling back. Not for an activation: see `forgetApplication`.
   */
  forget(tenantId: string): void {
    this.entries.delete(tenantId);
    this.applied.delete(tenantId);
  }

  clear(): void {
    this.entries.clear();
    this.applied.clear();
  }
}

/**
 * An `EntityStore` facade that sends each call to the schema of the tenant it is
 * for: a tenant with an ensured activated manifest is served from their own typed
 * tables, everyone else from `fallback`.
 *
 * It exists so the per-tenant gateway can be handed **one** store object. The
 * routing is per *call*, not per compiled gateway, so a tenant who re-activates
 * mid-TTL is served from their re-applied schema immediately — a store captured
 * at gateway-build time would have gone stale.
 *
 * It does not provision. A tenant only becomes routable once
 * `registry.ensure(tenantId, manifest)` has resolved, which is why the
 * recommended wiring calls `ensure` where the tenant's manifest is read, before
 * the gateway is built and before any request reaches a handler. A tenant who has
 * not been ensured — or whose application was refused — falls back, which is
 * exactly the behaviour that existed before any of this: served, from the
 * manifest-agnostic JSONB store, rather than 500ing on an unplanned entity.
 */
/**
 * An entity whose manifest declares an at-rest-encrypted field was about to be
 * served from the plaintext fallback store, and was refused instead.
 *
 * The fallback exists because ADR-0314 chose to serve a tenant whose column
 * schema was refused from the manifest-agnostic JSONB store rather than 500 on
 * every request — "their data is in a different place than they think". For an
 * `phi`/`regulated` entity that trade does not hold: `PostgresEntityStore` has no
 * encryption of any kind, so the write **succeeds** and stores plaintext (verified
 * live: `document->>'mrn'` reads back the value), while the deployment logs a
 * refusal and reports 201 to the caller. A silent downgrade from ciphertext to
 * plaintext is the compliance failure itself, not a degraded mode of it.
 *
 * Reads are refused for a second, independent reason: data written encrypted into
 * the tenant's own schema is not in the fallback's table at all, so a read there
 * answers *absent* for a record that exists. That is ADR-0336's
 * `IdempotencyStore.get` rule — not knowing must not be reported as knowing.
 */
export class PlaintextFallbackRefused extends Error {
  readonly tenantId: string;
  readonly entity: string;

  constructor(tenantId: string, entity: string) {
    super(
      `refusing to serve '${entity}' for tenant ${tenantId} from the plaintext fallback store: ` +
        `that entity has at least one at-rest-encrypted field and this tenant's column schema ` +
        `was not applied, so a write would store plaintext and a read would answer absent for ` +
        `data that exists. Resolve the tenant's schema application (see the recorded refusal's ` +
        `reported SQL) and retry.`,
    );
    this.name = "PlaintextFallbackRefused";
    this.tenantId = tenantId;
    this.entity = entity;
  }
}

export interface TenantColumnStoreRouterOptions {
  readonly registry: TenantColumnStoreRegistry;
  /**
   * Where a tenant with no ensured column schema is served from — in practice the
   * JSONB `PostgresEntityStore`. Omit it and such a tenant is an error rather
   * than a silent miss.
   */
  readonly fallback?: EntityStore;
  /**
   * Entity names carrying at least one encrypt-at-rest column. The fallback store
   * is plaintext, so routing one of these to it would silently downgrade PHI.
   *
   * Supplied rather than derived: the router holds no manifest and routes per
   * call, and one encryption check is not a reason to make it manifest-aware.
   * `encryptedEntityNames(manifest)` in `column-store.ts` is the reduction.
   * Omitted (or empty) the router behaves exactly as it always has.
   */
  readonly encryptedEntities?: ReadonlySet<string>;
}

export class TenantColumnStoreRouter
  implements TransactionalEntityStore, EntityAggregator, ReadSnapshotStore
{
  private readonly registry: TenantColumnStoreRegistry;
  private readonly fallback: EntityStore | null;
  private readonly encryptedEntities: ReadonlySet<string>;

  constructor(opts: TenantColumnStoreRouterOptions) {
    this.registry = opts.registry;
    this.fallback = opts.fallback ?? null;
    this.encryptedEntities = opts.encryptedEntities ?? new Set<string>();
  }

  /** Which store serves this tenant: their own column store, or the fallback. */
  storeFor(tenantId: string): EntityStore {
    const tenant = this.registry.storeFor(tenantId);
    if (tenant !== null) return tenant;
    if (this.fallback === null) {
      throw new Error(
        `tenant ${tenantId} has no applied column schema and no fallback store is configured`,
      );
    }
    return this.fallback;
  }

  /**
   * `storeFor`, refusing when the resolved store is the plaintext fallback and the
   * entity carries an encrypted column. Every entity-bearing op goes through this
   * rather than `storeFor`, so a method added later that forgets it is the only
   * way back to the silent downgrade — which is why the two are named apart.
   */
  private storeForEntity(tenantId: string, entity: string): EntityStore {
    const store = this.storeFor(tenantId);
    if (store !== this.fallback) return store;
    if (this.encryptedEntities.has(entity)) throw new PlaintextFallbackRefused(tenantId, entity);
    return store;
  }

  /** Whether this tenant is being served from their own typed tables. */
  isTenantScoped(tenantId: string): boolean {
    return this.registry.storeFor(tenantId) !== null;
  }

  async list(tenantId: string, entity: string): Promise<readonly EntityRecord[]> {
    return this.storeForEntity(tenantId, entity).list(tenantId, entity);
  }

  async listPage(tenantId: string, entity: string, query: ListQuery): Promise<ListPage> {
    return this.storeForEntity(tenantId, entity).listPage(tenantId, entity, query);
  }

  /**
   * The aggregate of the store this tenant is routed to (ADR-0591), through `storeForEntity` like
   * every other entity-bearing op, so an encrypted entity on the plaintext fallback is refused here
   * as it is everywhere. A routed store that does not aggregate declines, and the caller reads records.
   */
  async aggregateRecords(
    tenantId: string,
    entity: string,
    query: EntityAggregateQuery,
  ): Promise<EntityAggregateResult> {
    const store = this.storeForEntity(tenantId, entity);
    if (!isEntityAggregator(store)) throw new AggregateDeclined("store_does_not_aggregate", null);
    return store.aggregateRecords(tenantId, entity, query);
  }

  async get(tenantId: string, entity: string, id: string): Promise<EntityRecord | null> {
    return this.storeForEntity(tenantId, entity).get(tenantId, entity, id);
  }

  async create(tenantId: string, entity: string, record: EntityRecord): Promise<EntityRecord> {
    return this.storeForEntity(tenantId, entity).create(tenantId, entity, record);
  }

  async update(
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
  ): Promise<EntityRecord | null> {
    return this.storeForEntity(tenantId, entity).update(tenantId, entity, id, patch);
  }

  async updateIf(
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
    expected: UpdatePrecondition,
  ): Promise<ConditionalUpdate> {
    return this.storeForEntity(tenantId, entity).updateIf(tenantId, entity, id, patch, expected);
  }

  async remove(tenantId: string, entity: string, id: string): Promise<boolean> {
    return this.storeForEntity(tenantId, entity).remove(tenantId, entity, id);
  }

  async removeIf(
    tenantId: string,
    entity: string,
    id: string,
    expected: UpdatePrecondition,
  ): Promise<ConditionalRemove> {
    return this.storeForEntity(tenantId, entity).removeIf(tenantId, entity, id, expected);
  }

  async getLocked(
    tenantId: string,
    entity: string,
    id: string,
    lock: RowLock,
  ): Promise<EntityRecord | null> {
    return this.storeForEntity(tenantId, entity).getLocked(tenantId, entity, id, lock);
  }

  /**
   * A key lock names no entity, so it goes to the tenant's own store (ADR-0617). Refused when that
   * store has none, rather than answering as if locked (`EntityStore.lockKey`'s rule).
   */
  async lockKey(tenantId: string, key: string): Promise<void> {
    const store = this.storeFor(tenantId);
    if (typeof store.lockKey !== "function") {
      throw new Error("the tenant's entity store has no key lock");
    }
    await store.lockKey(tenantId, key);
  }

  /**
   * Routes the atomic unit to the tenant's store. A fallback that cannot offer one
   * runs the callback against itself unwrapped — the same non-atomic behaviour it
   * would have given on its own — rather than failing the request; the repo's only
   * fallback (`PostgresEntityStore`) is transactional, so this is a floor, not a path.
   */
  async withTransaction<T>(tenantId: string, fn: (tx: EntityStore) => Promise<T>): Promise<T> {
    const store = this.storeFor(tenantId);
    // The callback is handed the *underlying* store, so its ops do not pass back through this
    // router — a guard only on the seven methods above would be bypassed by every handler that runs
    // its guard → write → effect unit in a transaction, which is the ordinary write path. So the
    // store the callback sees is wrapped when it is the fallback, and the refusal is the same one.
    const guard = (inner: EntityStore): EntityStore =>
      store === this.fallback && this.encryptedEntities.size > 0
        ? guardPlaintextEntities(inner, tenantId, this.encryptedEntities)
        : inner;
    return isTransactional(store)
      ? store.withTransaction(tenantId, (tx) => fn(guard(tx)))
      : fn(guard(store));
  }

  /**
   * One read snapshot on the store this tenant is routed to (ADR-0620), guarded as `withTransaction`
   * is when that store is the plaintext fallback — the aggregate included, which the bound store
   * carries and the CRUD guard does not. A routed store that cannot open one throws
   * `ReadSnapshotUnavailable` before `fn` runs, and the caller reads as before.
   */
  async withReadSnapshot<T>(
    tenantId: string,
    fn: (tx: EntityStore & EntityAggregator) => Promise<T>,
  ): Promise<T> {
    const store = this.storeFor(tenantId);
    if (!isReadSnapshotStore(store)) throw new ReadSnapshotUnavailable(tenantId);
    const guarded = store === this.fallback && this.encryptedEntities.size > 0;
    return store.withReadSnapshot(tenantId, (tx) => {
      if (!guarded) return fn(tx);
      const crud = guardPlaintextEntities(tx, tenantId, this.encryptedEntities);
      return fn(
        Object.assign(crud, {
          aggregateRecords: (t: string, entity: string, query: EntityAggregateQuery) => {
            if (this.encryptedEntities.has(entity))
              throw new PlaintextFallbackRefused(tenantId, entity);
            return tx.aggregateRecords(t, entity, query);
          },
        }),
      );
    });
  }

  // ----- many_to_many associations ------------------------------------------
  //
  // Structural, like the interfaces in `operate-runtime/association.ts`: the
  // router declares them so a tenant's own join tables are reachable, and reports
  // a store that cannot serve one instead of answering wrongly.
  //
  // These deliberately keep `storeFor` rather than `storeForEntity`: a join table
  // holds the two ids and `created_at` and no classified field at all, so routing
  // one to the plaintext fallback cannot downgrade anything. The entity *rows* the
  // link points at are reached through the seven methods above, which do refuse.

  async link(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<void> {
    const store = this.storeFor(tenantId);
    if (!isAssociationWriter(store)) {
      throw new Error(`store serving tenant ${tenantId} does not support association writes`);
    }
    return store.link(tenantId, leftEntity, rightEntity, leftId, rightId);
  }

  async unlink(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<boolean> {
    const store = this.storeFor(tenantId);
    if (!isAssociationWriter(store)) {
      throw new Error(`store serving tenant ${tenantId} does not support association writes`);
    }
    return store.unlink(tenantId, leftEntity, rightEntity, leftId, rightId);
  }

  async listLinks(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    opts: { readonly leftId?: string; readonly rightId?: string } = {},
  ): Promise<ReadonlyArray<{ readonly leftId: string; readonly rightId: string }>> {
    const store = this.storeFor(tenantId);
    if (!isAssociationReader(store)) {
      throw new Error(`store serving tenant ${tenantId} does not support association reads`);
    }
    return store.listLinks(tenantId, leftEntity, rightEntity, opts);
  }

  /**
   * Both stores carry `isLinked`; no route reads it structurally today, but
   * leaving it off the router would make the facade narrower than either thing it
   * routes to, which is the way a facade quietly loses a capability.
   */
  async isLinked(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<boolean> {
    const store = this.storeFor(tenantId);
    if (!isLinkChecker(store)) {
      throw new Error(`store serving tenant ${tenantId} does not support association checks`);
    }
    return store.isLinked(tenantId, leftEntity, rightEntity, leftId, rightId);
  }

  async countLinks(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    opts: { readonly leftId?: string; readonly rightId?: string } = {},
  ): Promise<number> {
    const store = this.storeFor(tenantId);
    if (!isAssociationCounter(store)) {
      throw new Error(`store serving tenant ${tenantId} does not support association counts`);
    }
    return store.countLinks(tenantId, leftEntity, rightEntity, opts);
  }
}

/**
 * Wraps a plaintext store so every entity-bearing op over an encrypted entity
 * refuses, used for the store a `withTransaction` callback is handed.
 *
 * A wrapper rather than a `Proxy`: the seven methods are the whole `EntityStore`
 * surface, so listing them is a compile-time obligation — an eighth method added
 * to the interface fails to typecheck here instead of passing through unguarded,
 * which is what a `Proxy` would do.
 */
function guardPlaintextEntities(
  inner: EntityStore,
  tenantId: string,
  encrypted: ReadonlySet<string>,
): EntityStore {
  const check = (entity: string): void => {
    if (encrypted.has(entity)) throw new PlaintextFallbackRefused(tenantId, entity);
  };
  const crud: EntityStore = {
    list: (t, entity) => {
      check(entity);
      return inner.list(t, entity);
    },
    listPage: (t, entity, query) => {
      check(entity);
      return inner.listPage(t, entity, query);
    },
    get: (t, entity, id) => {
      check(entity);
      return inner.get(t, entity, id);
    },
    create: (t, entity, record) => {
      check(entity);
      return inner.create(t, entity, record);
    },
    update: (t, entity, id, patch) => {
      check(entity);
      return inner.update(t, entity, id, patch);
    },
    updateIf: (t, entity, id, patch, expected) => {
      check(entity);
      return inner.updateIf(t, entity, id, patch, expected);
    },
    remove: (t, entity, id) => {
      check(entity);
      return inner.remove(t, entity, id);
    },
    removeIf: (t, entity, id, expected) => {
      check(entity);
      return inner.removeIf(t, entity, id, expected);
    },
    getLocked: (t, entity, id, lock) => {
      check(entity);
      return inner.getLocked(t, entity, id, lock);
    },
    // A key lock reads and writes no record, so it is not an entity-bearing op to refuse; kept
    // absent when the inner store has none, so the caller refuses rather than locking nothing.
    ...(typeof inner.lockKey === "function"
      ? { lockKey: (t: string, key: string) => inner.lockKey!(t, key) }
      : {}),
  };
  // The association calls pass through too (ADR-0629): a join table holds two ids and a timestamp and
  // no classified field (the reason the router's own link methods keep `storeFor`), and without them
  // the unit of work found no link methods on this transaction-bound store and ran a per-person
  // erasure's unlink on its own connection — outside the erasure's transaction, so it committed even
  // when the erasure rolled back, while borrowing a second pooled connection the unit was holding.
  const links: Partial<AssociationReader & AssociationWriter> = {};
  if (isAssociationReader(inner))
    links.listLinks = (t, l, r, opts) => inner.listLinks(t, l, r, opts);
  if (isAssociationWriter(inner)) {
    links.link = (t, l, r, li, ri) => inner.link(t, l, r, li, ri);
    links.unlink = (t, l, r, li, ri) => inner.unlink(t, l, r, li, ri);
  }
  return Object.assign(crud, links);
}
