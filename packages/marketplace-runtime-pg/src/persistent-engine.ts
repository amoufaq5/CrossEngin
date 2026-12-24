import type { PackInstallation, PermissionResolution } from "@crossengin/marketplace";
import {
  INSTALL_WITHDRAWN_REASON,
  MarketplaceInstallEngine,
  UNINSTALL_PATH,
  type Clock,
  type IdGenerator,
  type InstallDecision,
  type InstallRequest,
} from "@crossengin/marketplace-runtime";

import type { PostgresInstallationStore } from "./installation-store.js";
import { UnreadableInstallationRowsError } from "./records.js";

/**
 * Installation ids as bare UUIDs — `meta.pack_installations.id` is a `UUID`
 * column, so the pg-backed engine mints UUIDs rather than the in-memory
 * `inst_…` prefix form.
 */
export class UuidInstallationIdGenerator implements IdGenerator {
  next(): string {
    return globalThis.crypto.randomUUID();
  }
}

/** An install request whose `existing` set is loaded from the store, not supplied. */
export type PersistentInstallRequest = Omit<InstallRequest, "existing">;

export interface PersistentMarketplaceInstallEngineOptions {
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
}

/**
 * Wraps a `MarketplaceInstallEngine` so every admitted decision and every
 * lifecycle transition is persisted to `meta.pack_installations`. `install`
 * loads the tenant's current installations from the store as the engine's
 * `existing` set (so the already-installed guard sees real state), admits, and
 * upserts the result; a rejected decision writes nothing. The other methods
 * apply an in-memory transition then upsert, so the DB always mirrors the latest
 * record.
 */
export class PersistentMarketplaceInstallEngine {
  private readonly engine: MarketplaceInstallEngine;

  constructor(
    private readonly store: PostgresInstallationStore,
    options: PersistentMarketplaceInstallEngineOptions = {},
  ) {
    this.engine = new MarketplaceInstallEngine({
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      idGenerator: options.idGenerator ?? new UuidInstallationIdGenerator(),
    });
  }

  /**
   * Admits a request against the tenant's persisted installs, persisting the outcome (if not
   * rejected).
   *
   * **A refused row refuses the admission, and that is not a style choice.** `engine.admit`'s first
   * gate reads `existing` to decide whether this tenant already has an active installation of this
   * pack, so an unreadable row dropped from the set does not shorten a list — it **admits a second
   * installation of a pack the tenant already has**, which `PackInstallationSetSchema`'s own
   * refinement is the only thing in the workspace that forbids, and which nothing downstream can
   * detect because the admitted record is individually valid. Not knowing whether something is
   * there must not admit that it is not (ADR-0336's `IdempotencyStore.get` rule), so this throws
   * and the route answers 500 — which is what `.map(rowToInstallation)` did before the migration,
   * preserved deliberately rather than relaxed into a quiet wrong answer.
   */
  async install(request: PersistentInstallRequest): Promise<InstallDecision> {
    const read = await this.store.listForTenant(request.tenantId);
    if (read.unreadable.length > 0) {
      throw new UnreadableInstallationRowsError(
        `cannot admit an install for tenant ${request.tenantId}`,
        read.unreadable,
      );
    }
    // Copied rather than passed: `RowRead.records` is `readonly` and `InstallRequest.existing` is
    // the mutable array `z.infer` of a refined `z.array` produces, so the assignment is TS4104.
    const existing = [...read.records];
    const decision = this.engine.admit({ ...request, existing });
    if (decision.outcome !== "rejected") {
      await this.store.upsert(decision.installation);
    }
    return decision;
  }

  /** Grants scopes, persisting the (possibly advanced) installation. */
  async grant(
    installation: PackInstallation,
    scopes: readonly string[],
    grantedBy: string,
  ): Promise<{
    readonly installation: PackInstallation;
    readonly resolution: PermissionResolution;
  }> {
    const result = this.engine.grant(installation, scopes, grantedBy);
    await this.store.upsert(result.installation);
    return result;
  }

  /** Completes an install and persists it. */
  async complete(
    installation: PackInstallation,
    version: string,
    installedBy: string,
  ): Promise<PackInstallation> {
    return this.persist(this.engine.complete(installation, version, installedBy));
  }

  /** Marks an install failed and persists it. */
  async fail(installation: PackInstallation, reason: string): Promise<PackInstallation> {
    return this.persist(this.engine.fail(installation, reason));
  }

  /** Begins an uninstall and persists it. */
  async beginUninstall(installation: PackInstallation): Promise<PackInstallation> {
    return this.persist(this.engine.beginUninstall(installation));
  }

  /** Completes an uninstall and persists it. */
  async completeUninstall(
    installation: PackInstallation,
    uninstalledBy: string,
  ): Promise<PackInstallation> {
    return this.persist(this.engine.completeUninstall(installation, uninstalledBy));
  }

  /**
   * Uninstalls from whatever state the installation is in, along {@link UNINSTALL_PATH}, persisting
   * each step so the trail records a withdrawn install as failed-then-uninstalled rather than as
   * having been installed.
   */
  async uninstall(
    installation: PackInstallation,
    uninstalledBy: string,
  ): Promise<PackInstallation> {
    const path = UNINSTALL_PATH[installation.status];
    switch (path) {
      case "begin_then_complete":
        return this.completeUninstall(await this.beginUninstall(installation), uninstalledBy);
      case "fail_then_complete":
        return this.completeUninstall(
          await this.fail(installation, INSTALL_WITHDRAWN_REASON),
          uninstalledBy,
        );
      case "complete":
        return this.completeUninstall(installation, uninstalledBy);
      case null:
        throw new Error(`illegal installation transition ${installation.status} → uninstalled`);
    }
  }

  /** Begins an update and persists it. */
  async beginUpdate(installation: PackInstallation): Promise<PackInstallation> {
    return this.persist(this.engine.beginUpdate(installation));
  }

  /** Completes an update and persists it. */
  async completeUpdate(installation: PackInstallation, version: string): Promise<PackInstallation> {
    return this.persist(this.engine.completeUpdate(installation, version));
  }

  /** Whether the installation's update policy would auto-apply `newVersion` (no persistence). */
  planUpdate(installation: PackInstallation, newVersion: string): boolean {
    return this.engine.planUpdate(installation, newVersion);
  }

  private async persist(installation: PackInstallation): Promise<PackInstallation> {
    await this.store.upsert(installation);
    return installation;
  }
}
