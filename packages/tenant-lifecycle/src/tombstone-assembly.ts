import { z } from "zod";

import { RETENTION_OBLIGATIONS, type RetentionObligation } from "./gdpr-deletion.js";
import { populateTombstoneHashes, verifyTombstoneHashes } from "./tombstone-proof.js";
import {
  DeletionScopeSchema,
  OBJECT_STORAGE_VERSIONING_STATES,
  ObjectStorageLocationListSchema,
  TombstoneRecordSchema,
  TombstoneErasureCoverageSchema,
  TombstoneRecordStorageDeclarationSchema,
  asCapabilityDeclaration,
  proofVersionCoversObjectStorageCoverage,
  proofVersionCoversRetentionClaim,
  type DeletionScope,
  type ObjectStorageLocationEvidence,
  type TombstoneAnchor,
  type TombstoneErasureCoverage,
  type TombstoneKind,
  type TombstoneObjectStorageCoverage,
  type TombstoneRecord,
  type TombstoneRecordStorageDeclaration,
} from "./tombstones.js";

/**
 * Assembling a `TombstoneRecord` from what each subsystem actually destroyed.
 *
 * ADR-0316 made a tenant's own schema erasable and left the last step by hand: `erasureDeletionScope`
 * reported what it destroyed, and a human merged that into a `DeletionScope`, filled in the rest, and
 * signed it. Which is how the original defect happened. A tombstone is a cryptographic assertion that
 * named data is gone, and the thing that made it false was not a wrong number — it was a subsystem
 * nobody asked, whose silence read as nothing to delete.
 *
 * So the rule this module exists to enforce, and it is the whole module:
 *
 *   **Silence is not "none". A subsystem in scope must say what it destroyed, say it found nothing, or
 *   say it is lawfully keeping it. An absent attestation refuses the tombstone.**
 *
 * That is ADR-0316's `erasureDeletionScope` comment — "a zero from here would read as 'none' rather
 * than 'not asked'" — turned from a caller's responsibility into a check. A `DeletionScope` is never
 * written by hand here: every list and every count is composed from attestations, so the figures
 * cannot disagree with what was reported, and nothing can be added that nobody attested to.
 *
 * The assembler is pure, like the rest of this package: it takes reports, composes, hashes through
 * `populateTombstoneHashes`, validates through `TombstoneRecordSchema`, and — because this is the one
 * place the lesson applies hardest — **re-verifies its own output** before returning it. An assembler
 * that emitted a record whose proof does not check out would be the same class of bug one level up.
 *
 * ADR-0328 closed the last way around that rule. Refusing an unattested subsystem *in scope* left the
 * scope itself a list the caller passed, so forgetting a subsystem produced a tombstone that never
 * mentioned it and refused nothing — and every deletion in practice omitted four of the six. The
 * required list is now derived from `DeletionCapabilities`, which a deployment declares once and
 * totally: silence is not a disposition there either.
 *
 * `erased_and_retained` is the fourth outcome, and it exists because the alternative was a lie. A
 * subsystem could attest exactly one disposition, so `shared_tables` — which destroys 96 tables and
 * leaves 16 — could only call itself `erased` by defining the 16 as *not the tenant's data at all*.
 * That holds for a forensic chain entry and fails for a sales invoice under a tax obligation, so a
 * genuine statutory retention could be expressed only by quietly joining a set whose definition
 * denies it. The outcome splits the claim without touching the figures: the `scope` still reports
 * only what was destroyed, and the retained side carries obligations and a reference with no numeric
 * field at all.
 *
 * ADR-0331 took that `v3` decision. The capabilities path emits `crossengin.tombstone.content.v3`,
 * whose bytes carry the composed retention claim — the obligations, the prose and the reference — so
 * rewriting why a tenant's data survived moves `contentManifestSha256`. It is the version for **every**
 * capabilities-path assembly and not only for a deletion that kept something: a conditional version
 * would express "nothing was retained" by the absence of a tag, which no reader can tell from a record
 * written before the tag existed. The empty claim is signed. The `requiredSubsystems` path still emits
 * v1, and v1 and v2 bytes are untouched, so every stored digest verifies exactly as it did.
 */

/**
 * The subsystems that can hold a tenant's data. Each maps to the `DeletionScope` fields it owns, and
 * owning them is exclusive: nothing else may contribute to those fields, so a scope's provenance is
 * always one named subsystem.
 */
export const DELETION_SUBSYSTEMS = [
  /** The tenant's own Postgres schema (ADR-0314, erased by ADR-0316). */
  "tenant_schema",
  /**
   * The tenant's rows in two named groups: `META_TABLES`' tenant-scoped tables — the JSONB entity
   * store, settings, sequences — **and** the boot manifest's own typed entity tables, which the
   * erasure's caller names (ADR-0350).
   *
   * The second group is named because until ADR-0350 this comment said "the shared boot schema" and
   * the implementation reached `meta.*` alone, so on `--store pg-columns` nothing erased the
   * tenant's records and the proof was signed over them anyway. The remit was always right; the
   * mechanism was half of it.
   *
   * It is deliberately **not** "every schema the deployment owns", which is the overclaim the
   * mechanism cannot support and which this comment is not going to make twice. Coverage is exactly
   * the two lists: the catalog, and whatever the caller passed as `bootSchema.targets`. A tenant's
   * *own* schema under ADR-0314 is `tenant_schema`'s — and that separation is a property of what the
   * caller passes rather than something this contract enforces, because a `DeletionSubsystem` is a
   * name in a proof and has no mechanism of its own. What is mechanical is narrower and worth
   * knowing: the erasure refuses a boot target that collides with a catalogued relation, and refuses
   * when the boot schema holds a table the target list does not name — so the gap that remains is a
   * schema nobody declared at all, which nothing here can see.
   */
  "shared_tables",
  /** `@crossengin/files` object storage. */
  "object_storage",
  /** Backup generations holding the tenant's data. */
  "backups",
  /** Search and vector indexes. */
  "search_indexes",
  /** Cache keys. */
  "caches",
] as const;
export type DeletionSubsystem = (typeof DELETION_SUBSYSTEMS)[number];
export const DeletionSubsystemSchema = z.enum(DELETION_SUBSYSTEMS);

/**
 * Which `DeletionScope` list each subsystem may contribute to.
 *
 * Declared rather than inferred so a subsystem cannot quietly widen its remit: `object_storage`
 * reporting a *schema* is a programming error, caught rather than merged.
 */
export const SUBSYSTEM_SCOPE_FIELDS: Readonly<
  Record<DeletionSubsystem, readonly (keyof DeletionScope)[]>
> = Object.freeze({
  tenant_schema: ["schemas", "tables", "rowCount", "storageBytes"],
  shared_tables: ["tables", "rowCount", "storageBytes"],
  object_storage: ["objectStorageBuckets", "fileCount", "storageBytes"],
  backups: ["backupGenerations", "storageBytes"],
  search_indexes: ["searchIndexes"],
  caches: ["cacheKeys"],
});

/**
 * What a deployment *holds*, declared once rather than listed per deletion.
 *
 * ADR-0317 closed the hole where a subsystem's silence read as "nothing to delete", by refusing a
 * tombstone whose in-scope subsystem did not attest. That left the same hole one level up: *scope*
 * was a list the caller passed, so a caller who forgot a subsystem got a tombstone that never
 * mentioned it and refused nothing. The defect moved rather than closing — and in practice every
 * deletion declared four of the six subsystems out of scope by simply omitting them.
 *
 * So the required list is **derived** from a deployment-level declaration. Forgetting a subsystem at
 * a call site stops being expressible, because no call site names subsystems any more.
 */
export const SUBSYSTEM_DISPOSITIONS = [
  /** This deployment has it and will erase it, so it must attest. */
  "erases",
  /** This deployment has it and is lawfully obliged to keep it, so it must attest too. */
  "retains",
  /** This deployment does not have this subsystem at all. */
  "absent",
  /**
   * This deployment **has** this subsystem, it holds the tenant's data, and this deletion did not
   * erase it.
   *
   * It exists because the other three forced a false claim. Nothing in this repository erases a
   * backup generation, an object-storage bucket, a search index or a cache key — those four
   * subsystems have **zero producers**: each appears only in this module's own vocabulary and in the
   * signed-declaration shape beside it, and `ATTESTERS` in the deletion pipeline has exactly two
   * keys. So a real deployment, which does take Postgres backups, had three options and all three
   * were wrong:
   *
   *   - `erases` keeps it in scope, nothing can attest, and **every deletion refuses**.
   *   - `retains` keeps it in scope too, so it also refuses — and it additionally asserts a *lawful
   *     retention obligation*, which a backup generation is not.
   *   - `absent` is the only one that lets the deletion run, and it says **"this deployment does not
   *     have backups"**, inside a cryptographic proof.
   *
   * So the only disposition that let an Article 17 deletion complete required signing a statement
   * that is false for essentially every production install.
   *
   * This one leaves the **attester** requirement — because nothing can attest, and demanding an
   * attestation nothing can produce is what made the other two unusable — and it is emphatically
   * **not silence**. That distinction is the whole justification, and it is the opposite of
   * ADR-0317's defect rather than an instance of it: `absent` leaves scope on the ground that the
   * subsystem *is not there*, while this makes a **positive signed statement that the tenant's data
   * is still there and this deletion did not reach it**. ADR-0317 refused a subsystem whose silence
   * read as "nothing to delete"; this says "something to delete, not deleted", which is the one
   * thing neither silence nor `absent` could express.
   *
   * **Compatibility.** The declaration travels inside the signed
   * `crossengin.tombstone.content.v2`+ bytes, but the **shape** is unchanged — still exactly one
   * disposition per subsystem, still six keys — so every stored proof composes byte-identical
   * content and hashes and verifies exactly as before. **No new content tag is needed**, which is
   * why this is not a `v5`. What does change is *forward* compatibility in one direction only: an
   * older binary's three-member `z.enum` refuses a newer proof carrying this value, which is a
   * read-side refusal of a well-formed record rather than a silent misreading. A `reason` or
   * `horizon` field beside the disposition — the obvious next want, since "we hold it for 35 days"
   * is the fact an operator has — **would** change the shape and so would need
   * `crossengin.tombstone.content.v5`. That is the follow-up and deliberately not this.
   */
  "present_not_erased",
] as const;
export type SubsystemDisposition = (typeof SUBSYSTEM_DISPOSITIONS)[number];
export const SubsystemDispositionSchema = z.enum(SUBSYSTEM_DISPOSITIONS);

/**
 * Whether a disposition obliges its subsystem to attest.
 *
 * A **total map** rather than a comparison inside `requiredSubsystemsFor`, because the predicate
 * used to be `!== "absent"` and widening a `!==` is how a fifth disposition would silently inherit
 * "must attest" — the loud half of this module's failure mode, but still a default applied to a
 * question nobody asked. Written down, a fifth member fails `typecheck` at the one place that
 * decides. (ADR-0329's `SCOPE_BEARING_OUTCOMES` and ADR-0334's `WORKFLOW_WORKER_NEEDS_DEFINITIONS`
 * are the idiom.)
 *
 * `absent` and `present_not_erased` both answer `false` and for **different reasons**, which is why
 * they are two values and not one: the first has nothing to attest about, the second has something
 * to attest about and nothing that can attest it. The difference is not visible here — it is in
 * `absentSubsystemsFor` and `unerasedSubsystemsFor`, which read them apart.
 */
export const DISPOSITION_REQUIRES_ATTESTATION: Readonly<Record<SubsystemDisposition, boolean>> =
  Object.freeze({
    erases: true,
    retains: true,
    absent: false,
    present_not_erased: false,
  });

/**
 * Written out one key per subsystem rather than as a `z.record` over the enum, because zod 3's record
 * validates the keys it is *given* and never notices a missing one — which is this module's defect in
 * a new shape. `satisfies Record<DeletionSubsystem, …>` makes a seventh subsystem a `tsc` failure here
 * instead of a silent `absent`.
 */
const CAPABILITY_SHAPE = {
  tenant_schema: SubsystemDispositionSchema,
  shared_tables: SubsystemDispositionSchema,
  object_storage: SubsystemDispositionSchema,
  backups: SubsystemDispositionSchema,
  search_indexes: SubsystemDispositionSchema,
  caches: SubsystemDispositionSchema,
} satisfies Record<DeletionSubsystem, typeof SubsystemDispositionSchema>;

/**
 * The declaration is **total**: every member of `DELETION_SUBSYSTEMS` must appear, and no key is
 * optional. An optional map would let an unmentioned subsystem mean whatever the reader assumed,
 * which is the silence ADR-0317 refused — only now in the configuration rather than in the evidence.
 *
 * `retains` stays **in scope**, which is why there are three dispositions and not two. A retention
 * obligation is a claim the proof has to carry — ADR-0317 gave it an outcome, a named
 * `RetentionObligation` and a reference for exactly that purpose — not a licence to go quiet about
 * the subsystem. Treating it as out of scope would reproduce the original defect with a lawful
 * excuse: the data is still there, and the proof would not say so.
 */
/**
 * The subsystems the deletion pipeline erases and attests **itself**, with the fact that makes any
 * self-exempting disposition a configuration error rather than a deployment shape.
 *
 * Total over `DELETION_SUBSYSTEMS` with `null` for the four nothing performs, so a seventh subsystem
 * has to answer this question instead of inheriting "not performed" from an absent key — zod 3's
 * record validates the keys it is *given*, which is this module's own defect and the reason
 * `CAPABILITY_SHAPE` is written out longhand too.
 *
 * The clauses are data rather than four copied `addIssue` blocks because the refusal is a 2 × 2:
 * two performed subsystems against two self-exempting dispositions. Copied blocks are how the
 * second disposition would reach one subsystem and not the other.
 *
 * **Exported so it can be pinned, not so it can be read as authority.** This is a *second*
 * hand-written spelling of a fact `deletion-pipeline.ts` derives structurally — its
 * `PIPELINE_PERFORMED_SUBSYSTEMS` is `Object.keys(ATTESTERS)`, so a subsystem the pipeline erases
 * cannot be missing from it, because without an attester it has no attestation either. That
 * derivation is the better one and stays the authority. This map cannot share it: the pipeline is in
 * `@crossengin/tenant-lifecycle-pg`, which imports this package, so a runtime import back is a
 * cycle. So the restatement is forced, and the only fence available across that edge is a test on
 * the side that *may* import both — `deletion-pipeline.test.ts` asserts the non-null keys here equal
 * `PIPELINE_PERFORMED_SUBSYSTEMS`. Same relationship `pg-column-coverage.ts` has to `META_TABLES`
 * and `manifest-event-names.ts` has to the kernel's grammar: a second spelling that cannot be
 * eliminated, pinned by reading the other side rather than trusted. The reason it is a `null`-valued
 * total map and not a two-member array is `DISPOSITION_REQUIRES_ATTESTATION`'s: a seventh subsystem
 * must answer the question instead of inheriting "not performed" from an absent key.
 */
export const PIPELINE_ERASES_UNCONDITIONALLY: Readonly<Record<DeletionSubsystem, string | null>> =
  Object.freeze({
    // ADR-0314 and ADR-0319.
    tenant_schema:
      "every deployment has one and the deletion pipeline erases and attests it unconditionally",
    // ADR-0329: 112 of the catalog's tables carry a `tenant_id` and `eraseSharedTablesWithin`
    // reaches them on every deletion.
    shared_tables:
      "the platform's own tenant-scoped tables always exist and the deletion pipeline erases and" +
      " attests them unconditionally",
    object_storage: null,
    backups: null,
    search_indexes: null,
    caches: null,
  });

/**
 * What each disposition would claim about a subsystem the pipeline erases anyway, or `null` if it
 * claims nothing that contradicts a performed erasure.
 *
 * Total over the dispositions for `DISPOSITION_REQUIRES_ATTESTATION`'s reason. `erases` and
 * `retains` answer `null` from opposite directions and both are admissible: `erases` is exactly what
 * the pipeline does, and `retains` keeps the subsystem in scope and obliged to speak, so a later
 * obligation over part of it is a claim the proof can carry rather than a contradiction.
 *
 * **Exported because `deletion-pipeline.ts` has to ask the same question and was asking a narrower
 * one.** Its input-stage check was `capabilities[subsystem] !== "absent"`, written when `absent` was
 * the only self-exempting disposition — so `present_not_erased`, added beside it, passed that check
 * and the refusal moved from the `input` stage to `assemble`, where this schema re-parses the
 * declaration and refuses it anyway. Not a hole, and precisely the kind of half-widened predicate a
 * total map exists to stop: the map *was* the answer and was module-private, so the pipeline had
 * nothing to read and restated a comparison instead.
 */
export const SELF_EXEMPTION_BY_DISPOSITION: Readonly<Record<SubsystemDisposition, string | null>> =
  Object.freeze({
    erases: null,
    retains: null,
    absent: "it claims this deployment does not have the subsystem",
    present_not_erased: "it claims this deletion leaves the subsystem's data in place",
  });

export const DeletionCapabilitiesSchema = z
  .object(CAPABILITY_SHAPE)
  .strict()
  .superRefine((v, ctx) => {
    // The refusal belongs **here** and not only in the pipeline, which is where it was first
    // enforced: a disposition the pipeline will reject is one a deployment should learn about at
    // boot, from the flag that declares it, rather than from the first tenant deletion it tries.
    for (const subsystem of DELETION_SUBSYSTEMS) {
      const performedBecause = PIPELINE_ERASES_UNCONDITIONALLY[subsystem];
      if (performedBecause === null) continue;
      const disposition = v[subsystem];
      const exemption = SELF_EXEMPTION_BY_DISPOSITION[disposition];
      if (exemption === null) continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [subsystem],
        message: `${subsystem} cannot be '${disposition}': ${exemption}, but ${performedBecause}`,
      });
    }
  });
export type DeletionCapabilities = z.infer<typeof DeletionCapabilitiesSchema>;

/**
 * The declaration a deployment gets if it reaches for one: **every subsystem erases**.
 *
 * Deliberately not `absent` for the four subsystems whose erasures do not exist yet, and deliberately
 * an exported constant rather than a `z.default()` on the schema — a schema default is applied to
 * *silence*, which is the one thing this module exists to make impossible.
 *
 * The choice is between two ways of being wrong, and they are not symmetric:
 *
 *   - A wrong `erases` refuses the next deletion with `subsystem_unattested`, naming the subsystem.
 *     Inside the pipeline that refusal aborts the transaction, so nothing is destroyed. An operator
 *     meets it on the first deletion and answers it with one line of configuration.
 *   - A wrong `absent` succeeds, and signs an Article 17 proof that is silent about a place the
 *     tenant's data still is. Nobody meets it, and the proof is anchored before anyone could.
 *
 * A proof takes the loud failure every time. The quiet one is the defect.
 *
 * `present_not_erased` is deliberately **not** here either, and the reason is the same rule read on
 * a third option rather than an oversight: it is a *claim*. Putting it on the four unperformed
 * subsystems would let this declaration run a deletion, and it would do so by asserting that this
 * deployment **has** object storage, backups, search indexes and caches holding the tenant's data —
 * which for a deployment that has none of them is a false statement in the other direction. What
 * makes this constant conservative is that it refuses rather than claims, so the only disposition it
 * can hold is the one whose wrongness is loud. A deployment that genuinely holds backups says so
 * itself; a starting point cannot say it on their behalf.
 */
export const CONSERVATIVE_DELETION_CAPABILITIES: DeletionCapabilities = Object.freeze({
  tenant_schema: "erases",
  shared_tables: "erases",
  object_storage: "erases",
  backups: "erases",
  search_indexes: "erases",
  caches: "erases",
});

/**
 * The subsystems a deletion must hear from, derived from what the deployment declared.
 *
 * `erases` and `retains` are both in scope; only `absent` is out. The disposition says what the
 * deployment *has*, never what a given deletion found — a subsystem declared `erases` may perfectly
 * well attest `nothing_to_erase`, and one declared `retains` may attest `erased` once the obligation
 * lapses. What it may not do is stay quiet.
 *
 * `erased_and_retained` is admissible under either, and the vocabulary has no
 * `erases_and_retains` disposition to match it. That is the same looseness, not a gap papered over:
 * `shared_tables` destroys most of what it holds and keeps a statutory remainder, and which tables
 * fall on which side is a property of the catalog rather than of the deployment. The declaration
 * says the subsystem is *in scope and must speak*; the attestation says what it did.
 *
 * `present_not_erased` also leaves the list, and it is the one disposition that does so **without**
 * claiming the subsystem is not there. Read through `DISPOSITION_REQUIRES_ATTESTATION` rather than
 * compared against `"absent"`, so the two reasons for not obliging an attestation stay two reasons.
 */
export function requiredSubsystemsFor(
  capabilities: DeletionCapabilities,
): readonly DeletionSubsystem[] {
  return DELETION_SUBSYSTEMS.filter((s) => DISPOSITION_REQUIRES_ATTESTATION[capabilities[s]]);
}

/**
 * The subsystems this deployment declared it **does not have**.
 *
 * Carried out of the assembly so a reader of the result can tell "this deployment has no object
 * storage" from "nobody asked about object storage" — the two states ADR-0317's refusal is about,
 * which look identical in a scope that merely omits them.
 *
 * It asks for `"absent"` exactly and so deliberately **excludes** `present_not_erased`, which is a
 * subsystem the deployment does have. Widening this to "everything that did not attest" would put
 * the two back into one answer and undo the distinction the fourth disposition exists to draw —
 * reporting a deployment's backups as a subsystem it lacks, which is the false claim all over again
 * and this time computed rather than declared.
 */
export function absentSubsystemsFor(
  capabilities: DeletionCapabilities,
): readonly DeletionSubsystem[] {
  return DELETION_SUBSYSTEMS.filter((s) => capabilities[s] === "absent");
}

/**
 * The subsystems this deployment **has** and this deletion did not erase.
 *
 * Beside `absentSubsystemsFor` and never merged into it, because a reader needs both and the two
 * answers lead to opposite actions. *We have none* closes the question: there is nothing to erase
 * and nothing will ever be. *We have it and did not erase it* leaves the tenant's data in place,
 * which is the fact a data-protection officer answering an Article 17 request has to state, the
 * horizon an operator has to bound, and the gap an engineer has to close. A single list of
 * "subsystems that did not attest" would hand all three the same sentence for two facts whose only
 * similarity is that nobody attested (ADR-0331).
 *
 * **Both** readings are available from a stored proof, since the declaration is inside the signed
 * bytes, and they are two named readers there for the reason they are two named functions here:
 * `readDeclaredAbsences` answers for the `absent` half and `readUnerasedSubsystems` for this one.
 * Until the second existed this comment argued at length that a reader needs both and then offered
 * one — the stored-proof side had `absentSubsystems` computed and the unerased half reachable only
 * by re-filtering the raw declaration the `covered_by_proof` arm hands back. That is the side an
 * Article 17 response is written from months later, so it is the side the distinction mattered on.
 */
export function unerasedSubsystemsFor(
  capabilities: DeletionCapabilities,
): readonly DeletionSubsystem[] {
  return DELETION_SUBSYSTEMS.filter((s) => capabilities[s] === "present_not_erased");
}

export const ATTESTATION_OUTCOMES = [
  /** Something was destroyed; `scope` says what, measured. */
  "erased",
  /** The subsystem was asked and held nothing for this tenant. */
  "nothing_to_erase",
  /** The subsystem holds data it is lawfully required to keep. */
  "retained",
  /**
   * Part of it was destroyed and part of it is lawfully kept — one subsystem, one attestation, two
   * claims.
   *
   * ADR-0329 named this and deferred it, and the thing it was deferred *around* is why it exists.
   * `shared_tables` erases 96 of the catalog's 112 tenant-scoped tables and leaves 16, and the only
   * way to call that attestation `erased` without lying was to define the 16 as *not the tenant's
   * data at all* — true of a forensic chain entry, and false of a sales invoice under a seven-year
   * tax obligation. So a real retention could only be expressed by quietly adding a table to a set
   * defined as "not the tenant's data", which is a false statement inside a cryptographic proof. The
   * honest option was unavailable, and this is it.
   *
   * It is a **fourth outcome** and not a retention block riding along on `erased`, because the
   * outcome field is the single answer to "what happened here" and it has to stay total. An optional
   * field can be forgotten with the outcome unchanged — which is ADR-0317's silence in a new place,
   * `erased` meaning two different things depending on a field a reader may not check. A new enum
   * member is a *compile-time* demand on every exhaustive reader instead.
   *
   * The division of labour is the rule that keeps the proof honest: the **figures** describe only what
   * was destroyed (`scope`, exactly as on `erased`), and the retained side carries obligations and a
   * reference and has no numeric field at all.
   */
  "erased_and_retained",
] as const;
export type AttestationOutcome = (typeof ATTESTATION_OUTCOMES)[number];

/**
 * The outcomes that may carry measured figures. Everything else is refused a `scope` outright.
 *
 * Named rather than written as a disjunction at each of its four use sites: the rule "figures
 * describe only what was destroyed" is the whole provenance argument, and four copies of it is four
 * places to forget the fourth outcome.
 */
export const SCOPE_BEARING_OUTCOMES: readonly AttestationOutcome[] = Object.freeze([
  "erased",
  "erased_and_retained",
]);

/** The outcomes that assert a lawful retention, and must therefore name it and locate it. */
export const RETENTION_BEARING_OUTCOMES: readonly AttestationOutcome[] = Object.freeze([
  "retained",
  "erased_and_retained",
]);

function bearsScope(outcome: AttestationOutcome): boolean {
  return SCOPE_BEARING_OUTCOMES.includes(outcome);
}

function bearsRetention(outcome: AttestationOutcome): boolean {
  return RETENTION_BEARING_OUTCOMES.includes(outcome);
}

/** The contribution a subsystem may report. Every field optional; omitted means it owns nothing there. */
export const ScopeContributionSchema = z
  .object({
    schemas: z.array(z.string().min(1)).optional(),
    tables: z.array(z.string().min(1)).optional(),
    objectStorageBuckets: z.array(z.string().min(1)).optional(),
    backupGenerations: z.array(z.string().min(1)).optional(),
    searchIndexes: z.array(z.string().min(1)).optional(),
    cacheKeys: z.array(z.string().min(1)).optional(),
    rowCount: z.number().int().nonnegative().optional(),
    storageBytes: z.number().int().nonnegative().optional(),
    fileCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ScopeContribution = z.infer<typeof ScopeContributionSchema>;

/**
 * How an object-storage erasure reached the stored bytes (ADR-0657): whether the bucket keeps
 * versions, and — when it does — how many object versions and delete markers it removed one by one.
 *
 * In a versioned bucket a plain delete hides an object behind a delete marker and keeps every version,
 * so "the prefix lists empty" says nothing on its own. This block says which kind of delete was done.
 * It carries counts of versions, never keys: a key names a tenant's file, and the counts are the claim.
 *
 * It describes the **configured** bucket alone and stays evidence beside the proof. Since ADR-0663 the
 * attestation also carries `objectStorageLocations` — every bucket and key prefix the erasure examined,
 * the configured one included, with these same facts for each — and those are what a v6 proof signs.
 */
export const ObjectStorageVersioningEvidenceSchema = z
  .object({
    bucketVersioning: z.enum(OBJECT_STORAGE_VERSIONING_STATES),
    /** Object versions (not delete markers) deleted by id, the current ones included. */
    versionsDeleted: z.number().int().nonnegative(),
    /** Delete markers deleted by id. A marker holds no bytes, so it never makes an erasure "erased". */
    deleteMarkersDeleted: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((v, ctx) => {
    // An unversioned bucket is emptied by plain deletes; a count of versions there would claim a
    // version-by-version delete that did not happen.
    if (v.bucketVersioning === "unversioned" && v.versionsDeleted + v.deleteMarkersDeleted > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bucketVersioning"],
        message: "an unversioned bucket is emptied by plain deletes, so it removes no versions",
      });
    }
  });
export type ObjectStorageVersioningEvidence = z.infer<typeof ObjectStorageVersioningEvidenceSchema>;

export const DeletionAttestationSchema = z
  .object({
    subsystem: DeletionSubsystemSchema,
    outcome: z.enum(ATTESTATION_OUTCOMES),
    /** Required for the scope-bearing outcomes, forbidden otherwise — see the superRefine. */
    scope: ScopeContributionSchema.optional(),
    /** Required for `retained`: which obligation keeps it. `none` is not an obligation. */
    retentionObligation: z.enum(RETENTION_OBLIGATIONS).optional(),
    /**
     * Required for `erased_and_retained`: the obligations keeping back the part that stayed.
     *
     * A list, and singular `retentionObligation` deliberately left alone, because the two outcomes
     * make different claims. `retained` holds a whole subsystem back under *the* obligation; a
     * partial retention is a *subset* chosen table by table, and a subset is exactly where two
     * obligations become possible — a tax retention over billing rows and a HIPAA one over clinical
     * rows are one subsystem's two reasons. Collapsing them to one field would force a producer to
     * either pick one (a proof that under-reports why data is still there) or refuse the deletion the
     * day a second obligation appears. One name per claim rather than one field for two claims.
     *
     * It carries no count, and there is no field here that could: the figures in a proof describe
     * what was **destroyed**. A retained row's existence is a legal fact with a pointer, not a
     * measurement in the erasure's scope, and a number on this side would be read as part of it.
     */
    retainedObligations: z.array(z.enum(RETENTION_OBLIGATIONS)).optional(),
    /** Required for both retention-bearing outcomes: where the retained data is, for the audit trail. */
    retainedDataReference: z.string().min(1).optional(),
    /** `object_storage` only (ADR-0657): whether the bucket kept versions and which delete was done. */
    objectStorageVersioning: ObjectStorageVersioningEvidenceSchema.optional(),
    /**
     * `object_storage` only (ADR-0663): every bucket and key prefix the erasure examined for the
     * tenant — the configured one and each earlier one the deployment declares — with what it found in
     * each. A v6 proof signs exactly this list, derived from the attestation and never supplied beside
     * it, so the signed locations and the evidence cannot disagree.
     */
    objectStorageLocations: ObjectStorageLocationListSchema.optional(),
    /** Who or what attested. Free text: a subsystem is not a `meta.users` row (ADR-0289). */
    attestedBy: z.string().min(1),
    attestedAt: z.string().datetime({ offset: true }),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (bearsScope(v.outcome) && v.scope === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scope"],
        message: `an '${v.outcome}' attestation must report what it destroyed`,
      });
    }
    if (!bearsScope(v.outcome) && v.scope !== undefined) {
      // Otherwise a `nothing_to_erase` could smuggle figures into the proof, which is the
      // provenance hole this module closes.
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scope"],
        message: `outcome '${v.outcome}' must not report a scope`,
      });
    }
    if (v.outcome === "retained") {
      if (v.retentionObligation === undefined || v.retentionObligation === "none") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["retentionObligation"],
          message:
            "a 'retained' attestation must name the obligation keeping the data ('none' is not one)",
        });
      }
    } else if (v.retentionObligation !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["retentionObligation"],
        message:
          v.outcome === "erased_and_retained"
            ? "an 'erased_and_retained' attestation names its obligations in retainedObligations," +
              " which is a list because a partial retention can have more than one reason"
            : `outcome '${v.outcome}' must not declare retentionObligation`,
      });
    }
    if (v.outcome === "erased_and_retained") {
      // The retained side cannot be silent (ADR-0317). An empty list is the shape that would say
      // "something stayed" and name nothing, which is precisely the silence that reads as "none".
      if (v.retainedObligations === undefined || v.retainedObligations.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["retainedObligations"],
          message:
            "an 'erased_and_retained' attestation must name at least one obligation keeping the" +
            " retained part back",
        });
      } else if (v.retainedObligations.includes("none")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["retainedObligations"],
          message: "'none' is not an obligation; a retention with no obligation is not a retention",
        });
      }
    } else if (v.retainedObligations !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["retainedObligations"],
        message: `outcome '${v.outcome}' must not declare retainedObligations`,
      });
    }
    if (bearsRetention(v.outcome)) {
      if (v.retainedDataReference === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["retainedDataReference"],
          message: `an '${v.outcome}' attestation must say where the retained data is`,
        });
      }
    } else if (v.retainedDataReference !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["retainedDataReference"],
        message: `outcome '${v.outcome}' must not declare retainedDataReference`,
      });
    }
    if (v.objectStorageVersioning !== undefined) {
      if (v.subsystem !== "object_storage") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["objectStorageVersioning"],
          message: `${v.subsystem} keeps no bucket, so it cannot report a bucket's versioning`,
        });
      } else if (
        v.outcome === "nothing_to_erase" &&
        v.objectStorageVersioning.versionsDeleted > 0
      ) {
        // A deleted version is stored bytes destroyed, which is an erasure, not nothing to erase.
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["objectStorageVersioning", "versionsDeleted"],
          message: "a 'nothing_to_erase' attestation cannot report object versions deleted",
        });
      }
    }
    if (v.objectStorageLocations !== undefined) {
      if (v.subsystem !== "object_storage") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["objectStorageLocations"],
          message: `${v.subsystem} keeps no bucket, so it cannot report the buckets it examined`,
        });
      } else {
        const locations = v.objectStorageLocations;
        if (
          v.outcome === "nothing_to_erase" &&
          locations.some((l) => l.objectsRemoved + l.versionsDeleted > 0)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["objectStorageLocations"],
            message:
              "a 'nothing_to_erase' attestation cannot report objects or versions removed anywhere",
          });
        }
        const current = locations.find((l) => l.current);
        const single = v.objectStorageVersioning;
        if (
          current !== undefined &&
          single !== undefined &&
          (current.bucketVersioning !== single.bucketVersioning ||
            current.versionsDeleted !== single.versionsDeleted ||
            current.deleteMarkersDeleted !== single.deleteMarkersDeleted)
        ) {
          // Two accounts of one bucket in one attestation; the signed one must not be the other.
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["objectStorageVersioning"],
            message: "the configured bucket's versioning disagrees with its entry in the locations",
          });
        }
        const examined = new Set(locations.map((l) => l.bucket));
        (v.scope?.objectStorageBuckets ?? []).forEach((b, i) => {
          if (!examined.has(b)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["scope", "objectStorageBuckets", i],
              message: `${b} is in the scope and in no location the erasure examined`,
            });
          }
        });
      }
    }
    if (bearsScope(v.outcome) && v.scope !== undefined) {
      const permitted = new Set<string>(SUBSYSTEM_SCOPE_FIELDS[v.subsystem]);
      for (const key of Object.keys(v.scope)) {
        if (!permitted.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["scope", key],
            message: `${v.subsystem} does not own '${key}'`,
          });
        }
      }
    }
  });
export type DeletionAttestation = z.infer<typeof DeletionAttestationSchema>;

export const ASSEMBLY_REFUSAL_REASONS = [
  "subsystem_unattested",
  "duplicate_attestation",
  "invalid_attestation",
  "four_eyes_violated",
  "no_anchors",
  "scope_empty",
  "record_invalid",
  "proof_unverifiable",
  /** Neither a `capabilities` declaration nor a `requiredSubsystems` list: nothing says who must speak. */
  "scope_undeclared",
  /** Both were given. One required list, one source — the same rule as one subsystem, one attestation. */
  "scope_declaration_ambiguous",
  /** The declaration itself does not parse: a missing subsystem, or `tenant_schema: "absent"`. */
  "capabilities_invalid",
  /** A subsystem the deployment declared it does not have reported anyway. */
  "absent_subsystem_attested",
  /**
   * The capabilities path was taken and no record-storage declaration came with it (ADR-0351).
   *
   * `scope_undeclared`'s shape one field across, and refused rather than defaulted for the reason
   * that version exists: every candidate default is a *claim*. `document_rows` asserts there were no
   * typed relations, which is precisely the assertion ADR-0350's gap made unavailable; omitting the
   * field and emitting v3 would make the version a function of the caller's completeness, so a
   * forgetful caller's proof would be indistinguishable from one written before v4 existed.
   */
  "record_storage_undeclared",
  /**
   * A record-storage declaration on the legacy `requiredSubsystems` path, whose bytes are v1 and
   * cover nothing (ADR-0351).
   *
   * The mirror of the refusal above and of `scope_declaration_ambiguous`: a caller handing one in
   * believes it is signed, and v1 bytes do not cover it, so the record would assert something its
   * own digest does not — the state the schema's paired refinements abolish rather than accept.
   */
  "record_storage_outside_proof",
  /**
   * The declaration does not parse: a model with no typed relations naming a schema or a non-zero
   * count, or `typed_tables` naming no schema.
   */
  "record_storage_invalid",
  /**
   * Erasure coverage on the legacy `requiredSubsystems` path, whose v1 bytes cover nothing
   * (ADR-0610) — `record_storage_outside_proof`'s reason, one field across.
   */
  "erasure_coverage_outside_proof",
  /** The coverage does not parse: an unqualified, unsorted or duplicated table, or one in both lists. */
  "erasure_coverage_invalid",
] as const;
export type AssemblyRefusalReason = (typeof ASSEMBLY_REFUSAL_REASONS)[number];

export interface AssemblyRefusal {
  readonly reason: AssemblyRefusalReason;
  readonly detail: string;
}

const EMPTY_SCOPE: DeletionScope = {
  schemas: [],
  tables: [],
  objectStorageBuckets: [],
  backupGenerations: [],
  searchIndexes: [],
  cacheKeys: [],
  rowCount: 0,
  storageBytes: 0,
  fileCount: 0,
};

/** Mutable by return type, because `DeletionScope`'s lists are `z.array(...)` and so mutable. */
function dedupeSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/**
 * Folds the `erased` attestations into one `DeletionScope`.
 *
 * Lists are deduplicated and sorted — the content manifest sorts them anyway, and doing it here means
 * two subsystems naming the same table (the shared store and a tenant schema cannot, but a future
 * pair might) count it once. Counts sum. `nothing_to_erase` and `retained` contribute nothing by
 * construction, because they are refused a `scope` at all.
 *
 * An `erased_and_retained` attestation folds in exactly like an `erased` one, and that is the
 * provenance rule rather than a convenience: what enters a `DeletionScope` is what a subsystem
 * destroyed, so the half it kept contributes nothing here and cannot be read as part of the erasure.
 */
export function composeDeletionScope(attestations: readonly DeletionAttestation[]): DeletionScope {
  const lists: Record<string, string[]> = {
    schemas: [],
    tables: [],
    objectStorageBuckets: [],
    backupGenerations: [],
    searchIndexes: [],
    cacheKeys: [],
  };
  let rowCount = 0;
  let storageBytes = 0;
  let fileCount = 0;

  for (const a of attestations) {
    if (!bearsScope(a.outcome) || a.scope === undefined) continue;
    for (const key of Object.keys(lists)) {
      const contributed = a.scope[key as keyof ScopeContribution];
      if (Array.isArray(contributed)) lists[key]?.push(...contributed);
    }
    rowCount += a.scope.rowCount ?? 0;
    storageBytes += a.scope.storageBytes ?? 0;
    fileCount += a.scope.fileCount ?? 0;
  }

  return {
    schemas: dedupeSorted(lists["schemas"] ?? []),
    tables: dedupeSorted(lists["tables"] ?? []),
    objectStorageBuckets: dedupeSorted(lists["objectStorageBuckets"] ?? []),
    backupGenerations: dedupeSorted(lists["backupGenerations"] ?? []),
    searchIndexes: dedupeSorted(lists["searchIndexes"] ?? []),
    cacheKeys: dedupeSorted(lists["cacheKeys"] ?? []),
    rowCount,
    storageBytes,
    fileCount,
  } satisfies DeletionScope;
}

export interface TombstoneAssemblyInput {
  readonly id: string;
  readonly kind: TombstoneKind;
  readonly tenantId: string;
  readonly subjectIdentifier?: string;
  readonly relatedDeletionRequestId?: string;
  readonly deletedAt: string;
  readonly executedBy: string;
  readonly approvedBy: string;
  readonly anchors: readonly TombstoneAnchor[];
  /**
   * What this deployment holds. The required list is derived from it, so a subsystem cannot be left
   * out of scope by being forgotten at a call site — which is the hole ADR-0317 left open.
   *
   * Exactly one of this and `requiredSubsystems` is supplied. Both is `scope_declaration_ambiguous`
   * and neither is `scope_undeclared`: a required list with two sources, or none, is the provenance
   * problem this module is about.
   */
  readonly capabilities?: DeletionCapabilities;
  /**
   * The subsystems this deletion covers, named per call. **Every one must attest**, and an absent
   * attestation is the refusal this module exists for — a `DeletionScope` is not allowed to be
   * silently short.
   *
   * Superseded by `capabilities`, and kept because it is what a caller that knows the exact subsystem
   * set of *one* deletion has: this list cannot say "we have no object storage", only "do not ask it
   * this time", and those are different claims.
   */
  readonly requiredSubsystems?: readonly DeletionSubsystem[];
  /**
   * Where this deployment keeps the tenant's own records, for the v4 signed bytes (ADR-0351).
   *
   * Required **with `capabilities`** and refused with `requiredSubsystems`, enforced by the two
   * refusals rather than by the type — which is this input's existing idiom, since `capabilities`
   * and `requiredSubsystems` are themselves an exactly-one rule the type does not express. A third
   * optional field joining a pair already governed that way is narrower than reshaping the input.
   *
   * It is a declaration and not a measurement: every field is derivable from the store mode and the
   * manifest before a row is read, which is why it travels here beside `capabilities` instead of on
   * an attestation. `DeletionAttestation`'s own comment states the rule it would otherwise have
   * broken — the figures in a proof describe what was destroyed.
   */
  readonly recordStorage?: TombstoneRecordStorageDeclaration;
  /**
   * Which tables the deletion examined and which it left, for the v5 signed bytes (ADR-0610).
   *
   * **Optional on the capabilities path, and its presence is what moves the proof from v4 to v5** —
   * which is the one place this input departs from ADR-0351's rule that a version must not be a
   * function of the caller's completeness. The departure is bounded: the version is an explicit,
   * signed field, so a v4 proof says in its own bytes that it covers no coverage, and the only
   * producer of tombstones (the deletion pipeline) always supplies it, which its own test fences.
   * Required would have made every caller of this function a v5 caller at once, including stored
   * fixtures whose digests are pinned byte for byte.
   */
  readonly erasureCoverage?: TombstoneErasureCoverage;
  readonly attestations: readonly DeletionAttestation[];
  readonly invalidationOfPriorTombstoneId?: string | null;
}

export type TombstoneAssembly =
  | {
      readonly ok: true;
      readonly record: TombstoneRecord;
      readonly scope: DeletionScope;
      /**
       * The declaration the scope was derived from, when there was one — present iff `capabilities`
       * was supplied, so its absence means "named per call" rather than "nothing declared absent".
       *
       * Since ADR-0329 the declaration is also **in** the record, inside the signed bytes, so this
       * field is a convenience rather than the only way to read it: `readDeclaredAbsences(record)`
       * answers from the proof itself, and `proofVersionCoversDeclaration(record.proofVersion)` is
       * what says whether it can. The version this assembler emits is deliberately not named here —
       * it has been v2, then v3, then v4, and a comment that names it is a hand-maintained copy of
       * `PROOF_VERSION_COVERAGE`. The one durable fact is the split: the `capabilities` path signs a
       * declaration and the `requiredSubsystems` path emits v1 and so has none in its bytes at all,
       * where the absence of this field and the absence from the proof mean the same thing. It is
       * kept because a caller that supplied `capabilities` and wants them back should not have to
       * know which proof version the assembler chose.
       */
      readonly declaration?: DeletionCapabilities;
    }
  | { readonly ok: false; readonly refusals: readonly AssemblyRefusal[] };

/**
 * Builds a signed, self-verifying `TombstoneRecord` from subsystem attestations — or refuses, with
 * every reason it found rather than the first.
 *
 * The order of checks is deliberate: everything that can refuse does so **before** a hash is
 * computed, so this function never produces a content-manifest digest over a scope it is about to
 * reject. A hash that exists is a hash of something assembled correctly.
 *
 * The last check is the one ADR-0316 earned: the assembled record is run back through
 * `verifyTombstoneHashes`, and a mismatch is a `proof_unverifiable` refusal rather than a returned
 * record. It should be unreachable — `populateTombstoneHashes` computes exactly what the verifier
 * recomputes — which is precisely why it is worth asserting: the failure mode it guards is a signed
 * proof that does not check out, discovered by whoever relies on it rather than by us.
 */
export function assembleTombstone(input: TombstoneAssemblyInput): TombstoneAssembly {
  const refusals: AssemblyRefusal[] = [];

  // Who must speak is settled before anything is read, because every later check depends on it. The
  // declaration is re-parsed even though it is typed: it arrives from a deployment's configuration,
  // and a totality rule enforced only at the boundary is a totality rule one `as` defeats.
  let declaration: DeletionCapabilities | undefined;
  let recordStorage: TombstoneRecordStorageDeclaration | undefined;
  let erasureCoverage: TombstoneErasureCoverage | undefined;
  if (input.erasureCoverage !== undefined) {
    if (input.capabilities === undefined) {
      refusals.push({
        reason: "erasure_coverage_outside_proof",
        detail:
          "erasure coverage was given on the requiredSubsystems path, whose bytes are" +
          " crossengin.tombstone.content.v1 and cover none; declare capabilities instead, or carry" +
          " no coverage",
      });
    } else {
      const parsedCoverage = TombstoneErasureCoverageSchema.safeParse(input.erasureCoverage);
      if (parsedCoverage.success) {
        erasureCoverage = parsedCoverage.data;
      } else {
        refusals.push({
          reason: "erasure_coverage_invalid",
          detail: parsedCoverage.error.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; "),
        });
      }
    }
  }
  if (input.capabilities !== undefined) {
    const parsedCapabilities = DeletionCapabilitiesSchema.safeParse(input.capabilities);
    if (parsedCapabilities.success) {
      declaration = parsedCapabilities.data;
    } else {
      refusals.push({
        reason: "capabilities_invalid",
        detail: parsedCapabilities.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    }
    if (input.requiredSubsystems !== undefined) {
      refusals.push({
        reason: "scope_declaration_ambiguous",
        detail:
          "both capabilities and requiredSubsystems were declared; the required list has one source" +
          " or the narrower of the two silently wins",
      });
    }
    if (input.recordStorage === undefined) {
      refusals.push({
        reason: "record_storage_undeclared",
        detail:
          "the capabilities path signs a record-storage declaration (proofVersion v4) and none was" +
          " given; a proof that does not say whether this deployment holds the tenant's records in" +
          " typed relations cannot distinguish having none from having some nobody declared",
      });
    } else {
      const parsedStorage = TombstoneRecordStorageDeclarationSchema.safeParse(input.recordStorage);
      if (parsedStorage.success) {
        recordStorage = parsedStorage.data;
      } else {
        refusals.push({
          reason: "record_storage_invalid",
          detail: parsedStorage.error.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; "),
        });
      }
    }
  } else if (input.requiredSubsystems === undefined) {
    refusals.push({
      reason: "scope_undeclared",
      detail:
        "neither capabilities nor requiredSubsystems was declared; nothing says which subsystems" +
        " must attest, and an empty required list claims a deletion nobody checked",
    });
  } else if (input.recordStorage !== undefined) {
    refusals.push({
      reason: "record_storage_outside_proof",
      detail:
        "a record-storage declaration was given on the requiredSubsystems path, whose bytes are" +
        " crossengin.tombstone.content.v1 and cover no declaration; declare capabilities instead," +
        " or carry no record storage",
    });
  }

  // Validate each attestation first: a malformed one must not be folded into a scope, and its own
  // rules (an `erased` with no figures, a `retained` with no obligation) are where provenance is won.
  const parsed: DeletionAttestation[] = [];
  input.attestations.forEach((candidate, index) => {
    const result = DeletionAttestationSchema.safeParse(candidate);
    if (!result.success) {
      refusals.push({
        reason: "invalid_attestation",
        detail:
          `attestation ${index.toString()}: ` +
          result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
      return;
    }
    parsed.push(result.data);
  });

  const seen = new Map<DeletionSubsystem, number>();
  for (const a of parsed) {
    const count = (seen.get(a.subsystem) ?? 0) + 1;
    seen.set(a.subsystem, count);
    if (count === 2) {
      // Two reports from one subsystem would double its counts and leave no single provenance for
      // its fields. One subsystem, one attestation.
      refusals.push({
        reason: "duplicate_attestation",
        detail: `${a.subsystem} attested more than once`,
      });
    }
  }

  const required = new Set(
    declaration !== undefined
      ? requiredSubsystemsFor(declaration)
      : (input.requiredSubsystems ?? []),
  );
  for (const subsystem of [...required].sort()) {
    if (!seen.has(subsystem)) {
      refusals.push({
        reason: "subsystem_unattested",
        detail:
          `${subsystem} is in scope and did not attest; its silence is not 'nothing to delete'` +
          " and the tombstone cannot claim otherwise",
      });
    }
  }
  if (declaration !== undefined) {
    for (const subsystem of absentSubsystemsFor(declaration)) {
      if (seen.has(subsystem)) {
        // The declaration and the evidence contradict each other, and there is no safe way to pick a
        // winner: either the deployment grew a subsystem nobody declared, or something attested for
        // one that does not exist. Folding the report in would put figures in the proof from a
        // subsystem the same proof says is absent.
        refusals.push({
          reason: "absent_subsystem_attested",
          detail:
            `${subsystem} is declared absent in this deployment and attested anyway;` +
            " the declaration and the evidence disagree about what exists",
        });
      }
    }
  }

  if (input.executedBy === input.approvedBy) {
    refusals.push({
      reason: "four_eyes_violated",
      detail: "executedBy and approvedBy must differ (four-eyes principle)",
    });
  }
  if (input.anchors.length === 0) {
    refusals.push({
      reason: "no_anchors",
      detail: "a tombstone nothing anchors is a claim with no witness",
    });
  }

  const scope = composeDeletionScope(parsed);
  const scopeIsEmpty =
    scope.schemas.length +
      scope.tables.length +
      scope.objectStorageBuckets.length +
      scope.backupGenerations.length +
      scope.searchIndexes.length +
      scope.cacheKeys.length ===
    0;
  const retained = parsed.filter((a) => bearsRetention(a.outcome));
  if (scopeIsEmpty && retained.length === 0) {
    // Every subsystem attested and every one of them found nothing, with nothing retained either.
    // That is not a deletion; `TombstoneRecordSchema` would refuse it for `tenant_deletion` anyway,
    // and refusing here says why rather than reporting a schema violation.
    refusals.push({
      reason: "scope_empty",
      detail:
        "every subsystem reported nothing erased and nothing retained; there is no deletion to attest",
    });
  }

  if (refusals.length > 0) return { ok: false, refusals };

  const objectStorageCoverage = objectStorageCoverageOf(parsed);
  const first = retained[0];
  const candidate = {
    id: input.id,
    kind: input.kind,
    tenantId: input.tenantId,
    ...(input.subjectIdentifier !== undefined
      ? { subjectIdentifier: input.subjectIdentifier }
      : {}),
    ...(input.relatedDeletionRequestId !== undefined
      ? { relatedDeletionRequestId: input.relatedDeletionRequestId }
      : {}),
    deletedAt: input.deletedAt,
    executedBy: input.executedBy,
    approvedBy: input.approvedBy,
    scope,
    anchors: [...input.anchors],
    // Derived from the attestations rather than remembered by the caller: the contract requires the
    // reason/reference pair, and deriving it means a retained subsystem cannot be reported as
    // deleted by a caller who simply forgot to carry it across.
    ...(first !== undefined
      ? {
          retainedReason: retainedReasonFor(retained),
          retainedDataReference: retained.map((a) => a.retainedDataReference ?? "").join("; "),
        }
      : {}),
    invalidationOfPriorTombstoneId: input.invalidationOfPriorTombstoneId ?? null,
    // The declaration goes **inside the signed bytes** (ADR-0329), which is what makes a declared
    // `absent` part of the claim rather than a note beside it. ADR-0328 left this open for a reason
    // worth restating: the figures in a scope are composed from attestations, so a subsystem that
    // attests is covered by the proof — but a subsystem declared `absent` attests *nothing*, and
    // under v1 the digest could not tell "this deployment has no object storage" from "nobody
    // asked", which is ADR-0317's original defect surviving one level up.
    //
    // It is a **version**, not an added field, because `crossengin.tombstone.content.v1` bytes are
    // what every stored digest commits to: appending to them in place would stop every existing
    // tombstone verifying. So the capabilities path emits `v2` and the legacy `requiredSubsystems`
    // path stays `v1` — and the schema refuses the two mixed in either direction, so a relabelling
    // tamper cannot pass itself off as an older record.
    //
    // ADR-0331 moves the same path to `v3`, which adds the **retention claim** to those bytes for the
    // reason that keeps recurring: the claim was derived from the attestations, written onto the
    // record, and covered by neither digest — so a stored proof's answer to "why is this data still
    // here" could be rewritten with every hash and the chain entry byte-identical. `retainedObligations`
    // is the structured half, and the empty array is a *claim* rather than a placeholder: it is the
    // signed assertion that nothing was kept, which v1 and v2 bytes cannot make.
    //
    // ADR-0351 moves that path to `v4`, which adds the **record-storage declaration** for the fourth
    // instance of the same shape — and the first one the lineage's own machinery produced rather
    // than found. ADR-0350 gave the `shared_tables` erasure the boot manifest's typed relations and
    // made the target list a required parameter, so "nobody looked" became unrepresentable in the
    // code; the proof still could not tell a deployment that has no typed relations from one whose
    // list came out empty, because both compose byte-identical bytes. `relationCount` is what
    // separates them, and a `typed_tables` declaration counting zero is a claim rather than a
    // placeholder, exactly as v3's empty obligations list is.
    //
    // Both fields together or neither: `recordStorage` is assigned only inside the branch that
    // assigns `declaration`, so the pair cannot come apart, and the schema refuses the mixture in
    // both directions if it ever did.
    //
    // ADR-0610 moves it to `v5` when the caller supplies the erasure's coverage — which tables it
    // examined and which it left — so "we looked and found nothing" stops composing the same bytes
    // as "we did not look".
    //
    // ADR-0663 moves it to `v6` when, beside that coverage, the `object_storage` attestation lists the
    // buckets and key prefixes its erasure examined — derived from the attestation, never supplied
    // beside it, so the signed locations are the evidence. Without a list (a deployment with no
    // object storage, or a caller attesting object storage it erased by other means) the proof stays
    // v5, whose bytes say in the version field that they cover no locations.
    ...(declaration !== undefined && recordStorage !== undefined
      ? {
          proofVersion:
            erasureCoverage !== undefined && objectStorageCoverage !== null
              ? ("v6" as const)
              : erasureCoverage !== undefined
                ? ("v5" as const)
                : ("v4" as const),
          capabilityDeclaration: asCapabilityDeclaration(declaration),
          retainedObligations: [...retainedObligations(parsed)],
          recordStorage,
          ...(erasureCoverage !== undefined ? { erasureCoverage } : {}),
          ...(erasureCoverage !== undefined && objectStorageCoverage !== null
            ? { objectStorageCoverage }
            : {}),
        }
      : {}),
  };

  const validated = TombstoneRecordSchema.safeParse(populateTombstoneHashes(candidate));
  if (!validated.success) {
    return {
      ok: false,
      refusals: [
        {
          reason: "record_invalid",
          detail: validated.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        },
      ],
    };
  }

  const verified = verifyTombstoneHashes(validated.data);
  if (!verified.contentManifestOk || !verified.proofOk) {
    return {
      ok: false,
      refusals: [
        {
          reason: "proof_unverifiable",
          detail:
            "the assembled record's own hashes do not verify" +
            ` (contentManifest ${verified.contentManifestOk ? "ok" : "bad"},` +
            ` proof ${verified.proofOk ? "ok" : "bad"})`,
        },
      ],
    };
  }

  return {
    ok: true,
    record: validated.data,
    scope,
    ...(declaration !== undefined ? { declaration } : {}),
  };
}

/**
 * The obligations one attestation names, whichever shape it names them in.
 *
 * The single place that knows `retained` says it in `retentionObligation` and
 * `erased_and_retained` in `retainedObligations`. `none` is filtered out rather than reported: the
 * schema refuses it on both outcomes, so one here would mean a record that bypassed validation, and
 * the honest answer for a reader is "this names no obligation" rather than "it names 'none'".
 */
export function attestationRetainedObligations(
  attestation: DeletionAttestation,
): readonly RetentionObligation[] {
  const named =
    attestation.outcome === "retained"
      ? attestation.retentionObligation === undefined
        ? []
        : [attestation.retentionObligation]
      : attestation.outcome === "erased_and_retained"
        ? (attestation.retainedObligations ?? [])
        : [];
  return [...new Set(named.filter((o) => o !== "none"))].sort();
}

/** One readable sentence naming every obligation keeping data back. */
function retainedReasonFor(retained: readonly DeletionAttestation[]): string {
  const parts = retained.map((a) => {
    const obligations = attestationRetainedObligations(a);
    // "unspecified" is unreachable past the schema and kept for the same reason the assembler
    // re-verifies its own hashes: the failure it stands for is a proof whose retention prose names
    // nothing, and a reader meeting the word knows the record is wrong rather than reading a blank.
    return `${a.subsystem}: ${obligations.length === 0 ? "unspecified" : obligations.join(", ")}`;
  });
  return `retained under legal obligation — ${parts.join("; ")}`;
}

/**
 * The obligations that keep data back in this assembly, deduplicated. For a deletion-request record
 * that has to carry them separately from the tombstone's prose.
 */
export function retainedObligations(
  attestations: readonly DeletionAttestation[],
): readonly RetentionObligation[] {
  const out = new Set<RetentionObligation>();
  for (const a of attestations) {
    for (const obligation of attestationRetainedObligations(a)) out.add(obligation);
  }
  return [...out].sort();
}

/**
 * The v6 object-storage coverage the attestations carry (ADR-0663): the `object_storage`
 * attestation's locations, or `null` when none lists them. One derivation for the assembler and for
 * `tombstoneMatchesAttestations`, so the two cannot come to read the evidence differently.
 */
export function objectStorageCoverageOf(
  attestations: readonly DeletionAttestation[],
): TombstoneObjectStorageCoverage | null {
  const locations = attestations.find(
    (a) => a.subsystem === "object_storage" && a.objectStorageLocations !== undefined,
  )?.objectStorageLocations;
  return locations === undefined ? null : canonicalObjectStorageCoverage({ locations });
}

/**
 * The coverage with each location's fields spelled out in one order, so a comparison by
 * serialisation does not depend on the order a producer happened to build its objects in.
 */
function canonicalObjectStorageCoverage(
  coverage: TombstoneObjectStorageCoverage,
): TombstoneObjectStorageCoverage {
  return {
    locations: coverage.locations.map(
      (l): ObjectStorageLocationEvidence => ({
        bucket: l.bucket,
        keyPrefix: l.keyPrefix,
        current: l.current,
        bucketVersioning: l.bucketVersioning,
        objectsRemoved: l.objectsRemoved,
        versionsDeleted: l.versionsDeleted,
        deleteMarkersDeleted: l.deleteMarkersDeleted,
      }),
    ),
  };
}

/**
 * Re-checks a stored tombstone against the attestations it was built from.
 *
 * The record commits to a scope; this answers whether that scope is still the one those reports
 * compose to. A drift means the record and its evidence disagree — which is the question an auditor
 * actually asks, and which `verifyTombstoneHashes` alone cannot answer, because it only proves the
 * record is internally consistent with whatever it was given.
 *
 * On a **v3** record it also compares the obligations, and that closes a hole the scope comparison
 * structurally cannot see (ADR-0331). A retention-bearing attestation contributes *nothing* to a
 * `DeletionScope` — by design, since the figures describe only what was destroyed — so deleting one
 * from the stored `attestations` column left the recomposed scope identical, the record's own digests
 * untouched, and both detectors satisfied. The record's signed `retainedObligations` is the first
 * thing that disagrees with evidence missing a retention.
 *
 * The **prose is deliberately not compared**, here, even though v3 signs it. `retainedReason` is
 * rendered by `retainedReasonFor` in the attestations' own order, so comparing it would make a
 * mismatch depend on array ordering and on a wording choice; the digest already covers it exactly.
 * Two detectors, each asserting what it can assert without a false positive — and a false positive
 * here pages somebody at `sev1` (ADR-0324).
 */
export function tombstoneMatchesAttestations(
  record: TombstoneRecord,
  attestations: readonly DeletionAttestation[],
): boolean {
  const recomposed = DeletionScopeSchema.safeParse(composeDeletionScope(attestations));
  if (!recomposed.success) return false;
  if (
    JSON.stringify(canonicalScope(recomposed.data)) !== JSON.stringify(canonicalScope(record.scope))
  ) {
    return false;
  }
  if (proofVersionCoversObjectStorageCoverage(record.proofVersion)) {
    // The signed locations must be the ones the evidence carries; a record whose attestations list
    // none, or other ones, does not agree with them (ADR-0663).
    const derived = objectStorageCoverageOf(attestations);
    if (
      derived === null ||
      record.objectStorageCoverage === undefined ||
      JSON.stringify(derived) !==
        JSON.stringify(canonicalObjectStorageCoverage(record.objectStorageCoverage))
    ) {
      return false;
    }
  }
  if (!proofVersionCoversRetentionClaim(record.proofVersion)) return true;
  const claimed = record.retainedObligations;
  // Only reachable past `TombstoneRecordSchema`, which pairs the field with the version. A v3 record
  // with no obligations at all does not agree with any evidence, including none.
  if (claimed === undefined) return false;
  return (
    JSON.stringify([...new Set(claimed)].sort()) ===
    JSON.stringify([...retainedObligations(attestations)])
  );
}

function canonicalScope(scope: DeletionScope): Record<string, unknown> {
  return {
    schemas: [...scope.schemas].sort(),
    tables: [...scope.tables].sort(),
    objectStorageBuckets: [...scope.objectStorageBuckets].sort(),
    backupGenerations: [...scope.backupGenerations].sort(),
    searchIndexes: [...scope.searchIndexes].sort(),
    cacheKeys: [...scope.cacheKeys].sort(),
    rowCount: scope.rowCount,
    storageBytes: scope.storageBytes,
    fileCount: scope.fileCount,
  };
}

/** The empty scope, exported so a caller can show "nothing attested yet" without inventing one. */
export const EMPTY_DELETION_SCOPE: DeletionScope = Object.freeze(EMPTY_SCOPE);
