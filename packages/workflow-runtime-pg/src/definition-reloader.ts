import type { PgConnection } from "@crossengin/kernel-pg";
import type { WorkflowDefinition } from "@crossengin/workflow-engine";

import type { PostgresWorkflowDefinitionStore } from "./definition-store.js";
import { readDefinitionFingerprints } from "./due-work-probe.js";
import { listClaimTenants } from "./per-tenant-claim.js";

/**
 * Keeps the engine's definition map current without a restart (ADR-0623).
 *
 * The engine holds the map **by reference** — `buildPersistentEngine` hands the same object to the
 * engine and to `ProjectingEventLog`, and every lookup is `definitions.get(id)` at the moment of use —
 * so publishing into it in place is seen by the very next timer, activity, signal or cancellation.
 * Before this, the map was read once at boot (ADR-0611) and a definition published afterwards made its
 * instances go quiet until the process restarted, because a missing definition makes the engine skip
 * a due timer and decline a signal rather than raise.
 *
 * **Entries are added, replaced and removed** (removal since ADR-0632). Replacing matters because a
 * status change (`in_review` → `published`) is what makes `startInstance` accept one. Removing matters
 * because the map is otherwise a second source of truth that disagrees with the table: a definition
 * deleted from `meta.workflow_definitions` stayed in this process's map until a restart, so one replica
 * kept driving instances another replica (or this one, after a restart) reports as having an unknown
 * definition. A definition is retired by status and not by delete, so the rows that disappear are a
 * deleted tenant's (whose instances are erased with them) or one an operator removed by hand; in both
 * cases the table is the authority, and an instance of a removed definition goes quiet here exactly as
 * it would after a restart.
 *
 * A definition is removed only by a **successful read of its own scope** that does not return it —
 * its own scope being its `tenantId`, `null` for a platform-wide one, because a tenant's read also
 * returns the platform rows and must not be read as evidence about them. A row that is present and
 * unreadable is reported and **kept** at its last readable version: "this build cannot read the row"
 * is not "the row is gone", and dropping it would turn a reporting problem into stopped instances.
 *
 * **What it asks.** With `meta.ce_workflow_definition_fingerprints()` available it asks one statement
 * per pass for a digest per scope and re-reads only the scopes whose digest moved, each under its own
 * tenant context exactly as the boot load does. Without it, every pass re-reads every scope — correct,
 * and as costly as a restart's load, which is why the boot line says which one is running.
 */
export interface DefinitionReloaderOptions {
  readonly conn: PgConnection;
  readonly store: Pick<PostgresWorkflowDefinitionStore, "loadEngineDefinitions">;
  /** The map the engine was built with. Mutated in place. */
  readonly target: Map<string, WorkflowDefinition>;
  /** Whether the fingerprint function is usable (`probeWorkProbeFunctions`). */
  readonly fingerprints: boolean;
  readonly schema?: string;
  /** Reported for each row the contract refuses; the boot load's own reporter. */
  readonly onUnreadable: (row: {
    readonly identity: string | null;
    readonly detail: string;
  }) => void;
  /** Told what a pass changed, when it changed anything. */
  readonly onReloaded?: (report: DefinitionReloadReport) => void;
  /** Told when a pass failed; the next pass tries again. Required, because a silent reloader is a stale map nobody hears about. */
  readonly onError: (error: unknown) => void;
}

export interface DefinitionReloadReport {
  /** Scopes re-read this pass (`null` is the platform-wide rows). */
  readonly scopesRead: number;
  readonly added: readonly string[];
  readonly replaced: readonly string[];
  /** Definitions no longer in the table, taken out of the map (ADR-0632). */
  readonly removed: readonly string[];
  /** The map's size after the pass. */
  readonly size: number;
  /** Whether the pass used the fingerprint function (one statement) or re-read every scope. */
  readonly mode: "fingerprint" | "full";
}

export class WorkflowDefinitionReloader {
  private readonly opts: DefinitionReloaderOptions;
  /** The last digest seen per scope; `null` key is the platform-wide rows. */
  private known: Map<string | null, string> | null = null;
  private running = false;
  private handle: ReturnType<typeof setInterval> | null = null;

  constructor(opts: DefinitionReloaderOptions) {
    this.opts = opts;
  }

  /**
   * Takes the digests the boot load corresponds to, without reading any definition. Call it **before**
   * the boot load: a definition published between the two is then in the map *and* moves its scope's
   * digest, so the first pass re-reads that scope once — harmless — where taking the baseline after
   * the load could record a digest that already includes a definition the load missed.
   */
  async baseline(): Promise<void> {
    if (!this.opts.fingerprints) return;
    try {
      this.known = toMap(await readDefinitionFingerprints(this.opts.conn));
    } catch (error) {
      // No baseline: the first pass then re-reads every scope that has definitions, which is correct.
      this.known = null;
      this.opts.onError(error);
    }
  }

  /** One pass. Never throws; a failure is reported and the next pass retries. Overlapping calls are skipped. */
  async reloadOnce(): Promise<DefinitionReloadReport | null> {
    if (this.running) return null;
    this.running = true;
    try {
      return await this.pass();
    } catch (error) {
      this.opts.onError(error);
      return null;
    } finally {
      this.running = false;
    }
  }

  start(intervalMs: number): void {
    if (this.handle !== null) return;
    if (!Number.isInteger(intervalMs) || intervalMs < 1_000)
      throw new Error(`definition reload interval must be at least 1000 ms: ${String(intervalMs)}`);
    this.handle = setInterval(() => void this.reloadOnce(), intervalMs);
    if (typeof this.handle === "object" && "unref" in this.handle) this.handle.unref();
  }

  stop(): void {
    if (this.handle === null) return;
    clearInterval(this.handle);
    this.handle = null;
  }

  private async pass(): Promise<DefinitionReloadReport | null> {
    const schemaOpt = this.opts.schema !== undefined ? { schema: this.opts.schema } : {};
    let scopes: (string | null)[];
    let next: Map<string | null, string> | null = null;
    let mode: DefinitionReloadReport["mode"];
    if (this.opts.fingerprints) {
      next = toMap(await readDefinitionFingerprints(this.opts.conn));
      const known = this.known;
      const changed = [...next.entries()]
        .filter(([scope, digest]) => known === null || known.get(scope) !== digest)
        .map(([scope]) => scope);
      // A scope whose every definition was deleted has no row in the fingerprint answer at all, so it
      // never reads as "changed": it is found as a scope the map (or the last answer) holds and the
      // table no longer does, and read once so its definitions are removed.
      const held = new Set<string | null>([...this.heldScopes(), ...(known?.keys() ?? [])]);
      const vanished = [...held].filter((scope) => !next!.has(scope));
      scopes = [...changed, ...vanished.filter((scope) => !changed.includes(scope))];
      mode = "fingerprint";
    } else {
      scopes = [null, ...(await listClaimTenants(this.opts.conn, schemaOpt))];
      mode = "full";
    }
    const added: string[] = [];
    const replaced: string[] = [];
    const removed: string[] = [];
    for (const scope of scopes) {
      const unreadable = new Set<string>();
      const loaded = await this.opts.store.loadEngineDefinitions({
        ...(scope !== null ? { tenantId: scope } : {}),
        onUnreadable: (row) => {
          if (row.identity !== null) unreadable.add(row.identity);
          this.opts.onUnreadable(row);
        },
      });
      for (const [id, definition] of loaded) {
        const previous = this.opts.target.get(id);
        if (previous === undefined) added.push(id);
        else if (JSON.stringify(previous) !== JSON.stringify(definition)) replaced.push(id);
        else continue;
        this.opts.target.set(id, definition);
      }
      for (const [id, definition] of [...this.opts.target]) {
        if (scopeOf(definition) !== scope || loaded.has(id) || unreadable.has(id)) continue;
        this.opts.target.delete(id);
        removed.push(id);
      }
    }
    if (mode === "full") {
      // Every scope this connection can enumerate was read; a definition whose scope is none of them
      // belongs to a tenant that no longer exists (deleted), and its rows are gone with it.
      const read = new Set(scopes);
      for (const [id, definition] of [...this.opts.target]) {
        if (read.has(scopeOf(definition))) continue;
        this.opts.target.delete(id);
        removed.push(id);
      }
    }
    // Only after every changed scope was read: a pass that fails part-way keeps the old digests, so
    // the scopes it did not reach are read again next time.
    if (next !== null) this.known = next;
    const report: DefinitionReloadReport = {
      scopesRead: scopes.length,
      added,
      replaced,
      removed,
      size: this.opts.target.size,
      mode,
    };
    if (added.length > 0 || replaced.length > 0 || removed.length > 0)
      this.opts.onReloaded?.(report);
    return report;
  }

  /** The scopes the map holds a definition from. */
  private heldScopes(): Set<string | null> {
    const scopes = new Set<string | null>();
    for (const definition of this.opts.target.values()) scopes.add(scopeOf(definition));
    return scopes;
  }
}

/** A definition's own scope: its tenant, or `null` for a platform-wide one. */
function scopeOf(definition: WorkflowDefinition): string | null {
  const tenantId = (definition as { readonly tenantId?: string | null }).tenantId;
  return typeof tenantId === "string" ? tenantId : null;
}

function toMap(
  rows: readonly { tenantId: string | null; fingerprint: string }[],
): Map<string | null, string> {
  const map = new Map<string | null, string>();
  for (const r of rows) map.set(r.tenantId, r.fingerprint);
  return map;
}
