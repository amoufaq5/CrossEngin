import {
  unreadableDetail,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import type { IncidentRecord } from "@crossengin/incident-response";
import { ZodError } from "zod";
import {
  IncidentExecutor,
  SystemClock,
  cancelIfUntriaged,
  type AssignRoleInput,
  type AttachPostmortemInput,
  type AttestExternalCommunicationInput,
  type ChangeSeverityInput,
  type Clock,
  type DeclareIncidentInput,
  type HandOffRoleInput,
  type NoteInput,
  type TransitionIncidentInput,
} from "@crossengin/incident-response-runtime";

import {
  IncidentNotFoundError,
  IncidentRevisionConflictError,
  IncidentRowUnreadableError,
  PostgresIncidentStore,
} from "./incident-store.js";
// Re-exported, not redefined: this module owned both until `appendPagedNote` needed them too, and
// the store cannot import from here without a cycle (ADR-0328). Every existing importer keeps
// working.
import { IncidentTimelineRewriteError, assertAppendOnly, type StoredIncident } from "./records.js";

export { IncidentTimelineRewriteError };

/** A version of an incident the contract accepted and nothing has written yet. */
export interface PreparedIncidentWrite {
  readonly before: IncidentRecord;
  readonly next: IncidentRecord;
  readonly expectedRevision: number;
}

/** What `declare` needs beyond the executor's input: the id comes from the store. */
export type PersistentDeclareInput = Omit<DeclareIncidentInput, "id">;

export interface PersistentIncidentEngineOptions {
  readonly conn: PgConnection;
  readonly store?: PostgresIncidentStore;
  readonly executor?: IncidentExecutor;
  readonly clock?: Clock;
}

/**
 * Runs the pure executor and writes each result, so an incident's lifecycle survives the process
 * that declared it.
 *
 * Every mutation goes through `apply`: read the row with its revision, transform it purely, write
 * it back under that revision. The pure step is where the contract is enforced, so an illegal
 * transition never reaches the database; the revision guard is what stops two schedulers from
 * overwriting each other.
 */
export class PersistentIncidentEngine {
  private readonly store: PostgresIncidentStore;
  private readonly executor: IncidentExecutor;
  private readonly clock: Clock;

  constructor(opts: PersistentIncidentEngineOptions) {
    this.store = opts.store ?? new PostgresIncidentStore(opts.conn);
    this.clock = opts.clock ?? new SystemClock();
    this.executor = opts.executor ?? new IncidentExecutor({ clock: this.clock });
  }

  /**
   * Declares an incident with an id allocated from the rows that exist. A restart therefore
   * continues the year's sequence instead of resetting it to 0001 and colliding.
   *
   * Allocation and insert happen inside one locked step, so two declarations in flight at once
   * cannot both be handed the same sequence.
   */
  async declare(input: PersistentDeclareInput): Promise<StoredIncident> {
    const at = input.declaredAt ?? this.clock.nowIso();
    const year = new Date(at).getUTCFullYear();
    return this.store.insertAllocated(
      year,
      (id) => this.executor.declare({ ...input, id, declaredAt: at }),
      at,
    );
  }

  /** Declares an incident whose id is already chosen — for callers that planned the record. */
  async persistDeclared(record: IncidentRecord): Promise<StoredIncident> {
    return this.store.insert(record, this.clock.nowIso());
  }

  async load(incidentId: string): Promise<StoredIncident | null> {
    return this.store.load(incidentId);
  }

  /** The open incident already declared for an automated signal — see `findOpenFor` on the store. */
  async findOpenFor(autoDeclaredFor: string): Promise<StoredIncident | null> {
    return this.store.findOpenFor(autoDeclaredFor);
  }

  /** The most recent ended incident for an automated signal — see `findLatestEndedFor`. */
  async findLatestEndedFor(autoDeclaredFor: string): Promise<StoredIncident | null> {
    return this.store.findLatestEndedFor(autoDeclaredFor);
  }

  /**
   * Builds the next version of a stored incident without writing it.
   *
   * Split from `commit` so a caller can record the act between the two (ADR-0313's record-before-
   * write rule): the contract has already accepted the result here, so a write that is then
   * recorded is one the database is the only thing left to refuse. `expectedRevision` is the
   * revision the **caller** read — a console page held open while somebody else moved the incident
   * is refused with `IncidentRevisionConflictError` here, before anything is recorded, and again by
   * the store's own predicate on the write. `mutate` must return a record whose timeline extends the
   * loaded one; an edit to an already-recorded entry is refused rather than persisted.
   */
  async prepare(
    incidentId: string,
    expectedRevision: number,
    mutate: (record: IncidentRecord) => IncidentRecord,
  ): Promise<PreparedIncidentWrite> {
    let loaded: StoredIncident | null;
    try {
      loaded = await this.store.load(incidentId);
    } catch (err) {
      // Only a contract refusal of the STORED row is renamed; anything else (a connection error)
      // keeps its own identity. `unreadableDetail` answers paths and codes and no value.
      if (err instanceof ZodError) {
        throw new IncidentRowUnreadableError(incidentId, unreadableDetail(err));
      }
      throw err;
    }
    if (loaded === null) throw new IncidentNotFoundError(incidentId);
    if (loaded.revision !== expectedRevision) {
      throw new IncidentRevisionConflictError(incidentId, expectedRevision);
    }
    const next = mutate(loaded.record);
    assertAppendOnly(loaded.record, next);
    return { before: loaded.record, next, expectedRevision };
  }

  /** Writes a prepared version under the revision it was prepared against. */
  async commit(prepared: PreparedIncidentWrite): Promise<StoredIncident> {
    return this.store.update(prepared.next, prepared.expectedRevision, this.clock.nowIso());
  }

  /** `prepare` then `commit`, for a caller with nothing to record in between. */
  async apply(
    incidentId: string,
    expectedRevision: number,
    mutate: (record: IncidentRecord) => IncidentRecord,
  ): Promise<StoredIncident> {
    return this.commit(await this.prepare(incidentId, expectedRevision, mutate));
  }

  async transition(
    incidentId: string,
    expectedRevision: number,
    input: TransitionIncidentInput,
  ): Promise<StoredIncident> {
    return this.apply(incidentId, expectedRevision, (r) => this.executor.transition(r, input));
  }

  async assignRole(
    incidentId: string,
    expectedRevision: number,
    input: AssignRoleInput,
  ): Promise<StoredIncident> {
    return this.apply(incidentId, expectedRevision, (r) => this.executor.assignRole(r, input));
  }

  async handOffRole(
    incidentId: string,
    expectedRevision: number,
    input: HandOffRoleInput,
  ): Promise<StoredIncident> {
    return this.apply(incidentId, expectedRevision, (r) => this.executor.handOffRole(r, input));
  }

  async changeSeverity(
    incidentId: string,
    expectedRevision: number,
    input: ChangeSeverityInput,
  ): Promise<StoredIncident> {
    return this.apply(incidentId, expectedRevision, (r) => this.executor.changeSeverity(r, input));
  }

  async note(
    incidentId: string,
    expectedRevision: number,
    input: NoteInput,
  ): Promise<StoredIncident> {
    return this.apply(incidentId, expectedRevision, (r) => this.executor.note(r, input));
  }

  async attestExternalCommunication(
    incidentId: string,
    expectedRevision: number,
    input: AttestExternalCommunicationInput,
  ): Promise<StoredIncident> {
    return this.apply(incidentId, expectedRevision, (r) =>
      this.executor.attestExternalCommunication(r, input),
    );
  }

  async attachPostmortem(
    incidentId: string,
    expectedRevision: number,
    input: AttachPostmortemInput,
  ): Promise<StoredIncident> {
    return this.apply(incidentId, expectedRevision, (r) =>
      this.executor.attachPostmortem(r, input),
    );
  }

  /**
   * Closes out an incident whose triggering signal recovered, and returns null when a human has
   * already taken it — see `cancelIfUntriaged` for why cancelling is the only automatic option.
   */
  async cancelIfUntriaged(
    incidentId: string,
    input: { readonly reason: string; readonly actorUserId: string; readonly at?: string },
  ): Promise<StoredIncident | null> {
    const loaded = await this.store.load(incidentId);
    if (loaded === null) throw new IncidentNotFoundError(incidentId);
    const next = cancelIfUntriaged(loaded.record, {
      at: input.at ?? this.clock.nowIso(),
      actorUserId: input.actorUserId,
      reason: input.reason,
    });
    if (next === null) return null;
    return this.store.update(next, loaded.revision, this.clock.nowIso());
  }

  /**
   * Forwards the store's open-incident read, reporter and all.
   *
   * The reporter is required here because it is required there and this method forwards rather than
   * decides: a wrapper that supplied its own would be choosing what a finding is worth on behalf of
   * a caller it cannot see, which is the defect `UnreadableRowReporter` is required against
   * (ADR-0364's addendum — a reporter defaulting to "drop it silently" is the defect restated as a
   * default). Still callerless, and that question is now answered the other way round: the engine
   * *is* the surface the incident routes are built on (ADR-0486), and their list reads the store's
   * `listPage`, which pages and filters where this cannot.
   */
  async listOpen(
    onUnreadable: UnreadableRowReporter,
    limit = 100,
  ): Promise<readonly StoredIncident[]> {
    return this.store.listOpen(onUnreadable, limit);
  }
}
