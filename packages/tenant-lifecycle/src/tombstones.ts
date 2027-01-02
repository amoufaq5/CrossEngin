import { z } from "zod";

import { RETENTION_OBLIGATIONS, type RetentionObligation } from "./gdpr-deletion.js";
// Type-only, so nothing is imported at runtime and the cycle `tombstone-assembly.ts` would otherwise
// make does not exist. It exists to pin the restated declaration shape below to its one source.
import type { DeletionCapabilities } from "./tombstone-assembly.js";

const Iso8601 = z.string().datetime({ offset: true });
const SHA256_REGEX = /^[0-9a-f]{64}$/;
const TOMBSTONE_ID_REGEX = /^tomb_[A-Za-z0-9_-]{12,40}$/;

export const TOMBSTONE_KINDS = [
  "tenant_deletion",
  "user_deletion",
  "data_subject_erasure",
  "scheduled_purge",
  "abandoned_export_purge",
] as const;
export type TombstoneKind = (typeof TOMBSTONE_KINDS)[number];
export const TombstoneKindSchema = z.enum(TOMBSTONE_KINDS);

/**
 * Whether destroying a **whole tenant** is a truthful performance of this kind.
 *
 * The one question no refinement below can answer, and the reason it cannot: a tombstone's `scope`
 * is a list of schemas and tables, so the contract can see *what* was destroyed and never *whose*.
 * `data_subject_erasure` must reference a deletion request (refined below) and the request carries a
 * required `subjectIdentifier`, so the proof names its subject transitively and is internally
 * consistent — while nothing anywhere bounds that kind's scope. A tenant-wide scope under it
 * therefore parses, verifies, and anchors, and it is exactly what the asynchronous Article 17 runner
 * wrote: a signed claim that one person's data was erased, over a `DELETE` of every table and a
 * `DROP SCHEMA`.
 *
 * A total map rather than a predicate with a `switch`, so a sixth kind is a compile error that has
 * to say which side it is on — and an enum member is the right granularity because this is a
 * property of the *claim*, not of a deployment or a request.
 *
 * `scheduled_purge` is `true` and is not a loophole: it is a tenant purged on a schedule, which is
 * what the kind names. `abandoned_export_purge` is `false` because it claims export artefacts, and a
 * tenant-wide delete is not a wider version of that — it is a different act.
 */
export const TENANT_WIDE_ERASURE_HONOURS: Readonly<Record<TombstoneKind, boolean>> = Object.freeze({
  tenant_deletion: true,
  scheduled_purge: true,
  user_deletion: false,
  data_subject_erasure: false,
  abandoned_export_purge: false,
});

/** `TENANT_WIDE_ERASURE_HONOURS` read as a predicate, so no caller indexes the map by hand. */
export function tenantWideErasureHonours(kind: TombstoneKind): boolean {
  return TENANT_WIDE_ERASURE_HONOURS[kind];
}

/**
 * Why a tenant-wide erasure cannot perform this kind — the sentence a refusal prints.
 *
 * Keyed only on the kinds that answer `false`, because the honoured ones have nothing to explain,
 * and each one names **what the claim is about** rather than a field to supply: the remedy for
 * `data_subject_erasure` is the per-person erasure (ADR-0615), which finds the person's records and
 * writes its own proof, and telling an operator to pass a subject identifier to the tenant-wide
 * pipeline would have them manufacture the falsely-true proof instead — a worse record, because a
 * reader could no longer see that the scope and the claim disagree.
 */
const TENANT_WIDE_ERASURE_REFUSALS: Readonly<
  Record<Exclude<TombstoneKind, "tenant_deletion" | "scheduled_purge">, string>
> = Object.freeze({
  data_subject_erasure:
    "claims one data subject's data was erased, and a tenant-wide erasure destroys every subject's;" +
    " performing it is the per-person erasure on a subject-access request (right 'erasure', ADR-0615)," +
    " which writes its own proof",
  user_deletion:
    "claims one user's data was erased, and a tenant-wide erasure destroys every user's; performing" +
    " it needs a per-user erasure, which this platform does not have",
  abandoned_export_purge:
    "claims expired export artefacts were purged, which is a different act from destroying the" +
    " tenant that owns them",
});

/**
 * Why a tenant-wide erasure cannot perform this kind, or `null` when it can.
 *
 * The one reader a caller wants, and the reason it is a function rather than the map above being
 * exported: the map is keyed on a *subset* of the enum, so every caller holding a plain
 * `TombstoneKind` would have to narrow it first — and the narrowing a predicate returning `boolean`
 * gives is none, so each one would reach for a cast. A cast standing in for a check is the shape
 * ADR-0362 found a four-eyes clause unverified behind.
 */
export function tenantWideErasureRefusal(kind: TombstoneKind): string | null {
  return kind in TENANT_WIDE_ERASURE_REFUSALS
    ? TENANT_WIDE_ERASURE_REFUSALS[kind as keyof typeof TENANT_WIDE_ERASURE_REFUSALS]
    : null;
}

export const ANCHOR_KINDS = [
  "internal_audit_log",
  "trillian_log",
  "blockchain_anchor",
  "rfc3161_timestamp",
] as const;
export type AnchorKind = (typeof ANCHOR_KINDS)[number];

export const TombstoneAnchorSchema = z
  .object({
    kind: z.enum(ANCHOR_KINDS),
    reference: z.string().min(1),
    anchoredAt: Iso8601,
    proofUrl: z.string().url().optional(),
  })
  .strict();
export type TombstoneAnchor = z.infer<typeof TombstoneAnchorSchema>;

/**
 * Which version of the content manifest a stored tombstone's digest was computed over.
 *
 * ADR-0328 made a deployment declare, totally, which of the six subsystems it `erases` / `retains` /
 * does not have at all — so a proof covering four subsystems by omission became impossible. The
 * declaration itself stayed **outside** the proof: a reader of a stored record could see its scope and
 * its attestations but not the claim that makes the scope's silence honest, and because nothing signed
 * it, rewriting it left every digest byte-identical. That is ADR-0323's `scope_tampered` in a second
 * place.
 *
 * `v2` carries the declaration inside the signed bytes, under its own domain tag. `v1` is left exactly
 * as it was: every tombstone already stored verifies against it, and changing what
 * `crossengin.tombstone.content.v1` commits to would make every stored digest fail — which is
 * indistinguishable, to `verifyStoredEvidence`, from the tamper the digest exists to detect.
 *
 * The version is an **explicit field** rather than inferred from whether a declaration is present.
 * Inference would read a *removed* declaration as an older record — a tamper that downgrades itself
 * and is then checked against the rules it escaped.
 *
 * `v3` adds the **retention claim** (ADR-0331), for the third instance of the same defect. ADR-0330
 * made a statutory retention expressible as a fourth attestation outcome, and the claim it produces —
 * `retainedObligations`, `retainedReason`, `retainedDataReference` — sat on the record and in neither
 * digest. So a stored proof could be made to say the data was kept for a different reason, or in a
 * different place, with `contentManifestSha256` and `proofSha256` byte-identical and the chain entry
 * untouched: exactly ADR-0323's `scope_tampered` with nothing able to see it.
 *
 * It is the **default for every capabilities-path assembly**, not only for a deletion that retained
 * something. A version emitted only when there is a retention to carry would make the version a
 * function of the data, and "nothing was lawfully retained" would then be expressed by the *absence*
 * of a v3 tag — indistinguishable from a record written before v3 existed. That is the distinction
 * this whole lineage exists to keep: ADR-0329 bought "we have no cache layer" versus "nobody asked",
 * and a conditional v3 would sell back "nothing is retained" versus "this proof cannot say". A v3
 * record signs the empty claim.
 *
 * `v4` adds the **record-storage declaration** (ADR-0351), for the fourth instance, and it is the
 * one the lineage's own machinery produced. ADR-0350 widened the `shared_tables` erasure to the boot
 * manifest's typed entity tables and made the target list a required parameter, which closed
 * "nobody looked" *in the mechanism* — and left it open in the proof, because an empty boot group
 * and no boot group compose byte-identical scopes. So a reader of a stored tombstone could not tell
 * a deployment whose tenant records are catalogued JSONB rows (there are no typed relations, and
 * the scope's silence about them is correct) from one whose column store holds 54 of them and whose
 * boot manifest declared none. Both are legitimate; one is a configuration error the boot report
 * warns about; and the proof said the same thing about both.
 */
/*
 * `v5` adds the **erasure coverage** (ADR-0610): which tables the deletion examined and which it
 * deliberately left, for the fifth instance. The scope names only the tables that lost rows, so a
 * deletion that looked at every one of a deployment's 127 erasable tables and one that looked at 12
 * composed byte-identical bytes whenever the tables with rows were the same — "we looked and found
 * nothing there" and "we did not look there" were one claim. The coverage lists were reported in the
 * deletion's response and signed nowhere.
 *
 * `v6` adds the **object-storage coverage** (ADR-0663): every bucket and key prefix the object
 * erasure examined — the configured one and each earlier one the deployment declares — and, for
 * each, whether it keeps versions and how much was removed there. ADR-0657 put the versioning facts
 * on the `object_storage` attestation as evidence beside the proof; a tamper of that block changed no
 * digest, and a deletion that emptied one bucket and one that emptied three composed the same bytes
 * whenever the buckets that lost objects were the same.
 */
export const TOMBSTONE_PROOF_VERSIONS = ["v1", "v2", "v3", "v4", "v5", "v6"] as const;
export type TombstoneProofVersion = (typeof TOMBSTONE_PROOF_VERSIONS)[number];
export const TombstoneProofVersionSchema = z.enum(TOMBSTONE_PROOF_VERSIONS);

/**
 * What each version's bytes carry, as **one total map** over the enum.
 *
 * It was three frozen membership lists until ADR-0351, and the reason given for that shape survives
 * while the shape does not. The reason: *a version names a domain tag, not an ordinal, and nothing
 * promises the next tag is a superset of this one* — so `>= "v2"` would decide that question for a
 * tag nobody has designed. True, and an ordering comparison is still refused here. But a **map** is
 * not an ordering comparison, and it buys the one thing the lists could not: adding a member to
 * `TOMBSTONE_PROOF_VERSIONS` is now a **compile error** until that member says what its bytes carry.
 *
 * That mattered, measurably. Adding `"v4"` to the enum and nothing else typechecked, passed every
 * test, and produced a tag that covered *nothing* — so a v4 record was structurally a v1 record, the
 * two refinements refused it for carrying a declaration or obligations, and `readDeclaredAbsences`
 * reported it `reason: "v1_proof"`. A silent regression of both v2 and v3. The test that existed for
 * exactly this said so in its own comment — *"a fourth tag added to neither list would silently sign
 * nothing new"* — and then asserted only that the predicates return a boolean, which they do for
 * every input. `ABAC_OUTCOME_ALLOWS` is a map for this reason and this is the same reason.
 *
 * The three arrays below are derived from it and still exported, so the exact-membership assertions
 * that pin the numbers keep working and no reader had to change.
 */
export const PROOF_VERSION_COVERAGE: Readonly<
  Record<
    TombstoneProofVersion,
    {
      readonly declaration: boolean;
      readonly retentionClaim: boolean;
      readonly recordStorage: boolean;
      readonly erasureCoverage: boolean;
      readonly objectStorageCoverage: boolean;
    }
  >
> = Object.freeze({
  /** The scope alone, and the only tag whose bytes carry nothing else. */
  v1: {
    declaration: false,
    retentionClaim: false,
    recordStorage: false,
    erasureCoverage: false,
    objectStorageCoverage: false,
  },
  v2: {
    declaration: true,
    retentionClaim: false,
    recordStorage: false,
    erasureCoverage: false,
    objectStorageCoverage: false,
  },
  v3: {
    declaration: true,
    retentionClaim: true,
    recordStorage: false,
    erasureCoverage: false,
    objectStorageCoverage: false,
  },
  v4: {
    declaration: true,
    retentionClaim: true,
    recordStorage: true,
    erasureCoverage: false,
    objectStorageCoverage: false,
  },
  v5: {
    declaration: true,
    retentionClaim: true,
    recordStorage: true,
    erasureCoverage: true,
    objectStorageCoverage: false,
  },
  v6: {
    declaration: true,
    retentionClaim: true,
    recordStorage: true,
    erasureCoverage: true,
    objectStorageCoverage: true,
  },
});

export const DECLARATION_BEARING_PROOF_VERSIONS: readonly TombstoneProofVersion[] = Object.freeze(
  TOMBSTONE_PROOF_VERSIONS.filter((v) => PROOF_VERSION_COVERAGE[v].declaration),
);
export const RETENTION_BEARING_PROOF_VERSIONS: readonly TombstoneProofVersion[] = Object.freeze(
  TOMBSTONE_PROOF_VERSIONS.filter((v) => PROOF_VERSION_COVERAGE[v].retentionClaim),
);
export const RECORD_STORAGE_BEARING_PROOF_VERSIONS: readonly TombstoneProofVersion[] =
  Object.freeze(TOMBSTONE_PROOF_VERSIONS.filter((v) => PROOF_VERSION_COVERAGE[v].recordStorage));

export const ERASURE_COVERAGE_BEARING_PROOF_VERSIONS: readonly TombstoneProofVersion[] =
  Object.freeze(TOMBSTONE_PROOF_VERSIONS.filter((v) => PROOF_VERSION_COVERAGE[v].erasureCoverage));

export function proofVersionCoversErasureCoverage(version: TombstoneProofVersion): boolean {
  return PROOF_VERSION_COVERAGE[version].erasureCoverage;
}

export const OBJECT_STORAGE_COVERAGE_BEARING_PROOF_VERSIONS: readonly TombstoneProofVersion[] =
  Object.freeze(
    TOMBSTONE_PROOF_VERSIONS.filter((v) => PROOF_VERSION_COVERAGE[v].objectStorageCoverage),
  );

export function proofVersionCoversObjectStorageCoverage(version: TombstoneProofVersion): boolean {
  return PROOF_VERSION_COVERAGE[version].objectStorageCoverage;
}

export function proofVersionCoversDeclaration(version: TombstoneProofVersion): boolean {
  return PROOF_VERSION_COVERAGE[version].declaration;
}

export function proofVersionCoversRetentionClaim(version: TombstoneProofVersion): boolean {
  return PROOF_VERSION_COVERAGE[version].retentionClaim;
}

export function proofVersionCoversRecordStorage(version: TombstoneProofVersion): boolean {
  return PROOF_VERSION_COVERAGE[version].recordStorage;
}

/**
 * The "declare one of these" half of a refusal message, rendered from its own array.
 *
 * The three refusals below used to name their versions literally — `"declare proofVersion 'v2' or
 * 'v3'"` — and two of the three went stale the moment `v4` landed, telling an author to pick a
 * version while omitting a valid answer. A hand-maintained list of the thing standing next to it is
 * ADR-0288's `needsAuditEmitter` shape, and a *remedy* is the worst place for it: the reader is
 * being told what to do, so a list that has fallen behind sends them to do the wrong thing.
 *
 * An empty array renders as a statement rather than an instruction, because "declare proofVersion"
 * followed by nothing is not one — if no tag signs a field, the only remedy is the clause after it.
 */
function declareOneOf(versions: readonly TombstoneProofVersion[]): string {
  const quoted = versions.map((v) => `'${v}'`);
  const last = quoted.at(-1);
  if (last === undefined) return "no proof version signs it";
  const head = quoted.slice(0, -1);
  return `declare proofVersion ${head.length === 0 ? last : `${head.join(", ")} or ${last}`}`;
}

/**
 * Where a deployment keeps a tenant's own records — the fact the scope's silence depends on.
 *
 * Three members and not two, because a total map over a deployment's storage choices has to answer
 * for all of them. `no_durable_store` is unreachable from a stored proof today (the tenant deletion
 * routes refuse to mount on an in-memory store, so no proof is issued from one) and is here because
 * a map with a hole is what a total map exists to prevent — the same reason
 * `ABAC_DENIAL_EFFECT.entity_create` carries an answer for a position a boot refusal makes
 * unreachable.
 */
export const RECORD_STORAGE_MODELS = [
  /**
   * Typed per-entity relations, created from the manifest by the column store. These are the
   * relations ADR-0350's erasure empties by name, and the ones whose absence was unsayable.
   */
  "typed_tables",
  /**
   * Rows in a catalogued document table. The relations holding them are in `META_TABLES`, so the
   * shared-table erasure has reached them since ADR-0329 and there are no *typed* relations at all.
   */
  "document_rows",
  /** No durable store: the records live in one process and nothing on disk holds them. */
  "no_durable_store",
] as const;
export type RecordStorageModel = (typeof RECORD_STORAGE_MODELS)[number];
export const RecordStorageModelSchema = z.enum(RECORD_STORAGE_MODELS);

/**
 * What a proof says about where this deployment kept the tenant's own records.
 *
 * A **declaration**, like `capabilityDeclaration` and unlike the scope: every field is a property of
 * the deployment and its manifest, derivable before a single row is read. That provenance is what
 * keeps it out of the attestations — ADR-0317 gives each subsystem its scope fields exclusively, and
 * the comment on `DeletionAttestation.retainedObligations` states the rule those fields obey: *the
 * figures in a proof describe what was destroyed*. `relationCount` describes what the deployment
 * **has**, so a figure here cannot be read as part of the destroyed total, and it would have had to
 * be if it rode on an attestation beside `rowCount`.
 *
 * `relationCount` is the field that earns the version. The model alone separates ADR-0350's two
 * cases, but `typed_tables` with a count of **zero** is the third and least obvious one: a column
 * store serving a manifest that declares no entity, which is legitimate for a deployment where every
 * tenant activates its own manifest and is the signature of the wrong pack having loaded otherwise.
 * `boot-erasure-report.ts` warns about it at boot; without the count, a stored proof cannot say it.
 */
export const TombstoneRecordStorageDeclarationSchema = z
  .object({
    model: RecordStorageModelSchema,
    /**
     * The schema those typed relations are in, and `null` for every other model.
     *
     * Not an optional key: `canonicalStringify` drops `undefined`, so an omitted key and an explicit
     * `null` would render identically and a *stripped* schema would be indistinguishable from a
     * model that never had one — ADR-0331's rule, which is the only reason the retention claim's
     * three fields are signable at all.
     */
    schema: z.string().min(1).nullable(),
    /**
     * How many typed per-entity relations the manifest declares — entity tables and m2m join tables
     * both, since the column store creates and the erasure empties both.
     *
     * Deliberately **not** a count of relations examined, which would be a measurement and belong to
     * the subsystem that measured it. It counts only *typed* relations, so `document_rows` answers 0
     * rather than naming the two catalogued tables that hold its documents: those are in
     * `META_TABLES`, their coverage is the catalogued half's, and a figure here that sometimes meant
     * "typed relations" and sometimes "all relations" would be the two-spellings defect inside a
     * signed claim.
     */
    relationCount: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.model === "typed_tables") {
      // The schema is the half an operator can cross-check: `--schema` feeds two stores with two
      // different defaults (`meta` for documents, `public` for columns), so a proof naming typed
      // relations and not where they are leaves the one misconfiguration this declaration could
      // have caught unsayable. A count of 0 is **not** refused — it is the third case the version
      // exists to express.
      if (v.schema === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["schema"],
          message:
            "model 'typed_tables' must name the schema its relations are in; a proof that they" +
            " exist without saying where cannot be cross-checked against the store's own default",
        });
      }
      return;
    }
    // A model with no typed relations cannot name a schema for them or count them. Refused rather
    // than normalised, because normalising would let a caller hand in a contradiction and get a
    // signed claim that disagrees with what it was told.
    if (v.schema !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["schema"],
        message:
          `model '${v.model}' has no typed per-entity relations, so it cannot name the schema they` +
          " are in; use model 'typed_tables' or carry a null schema",
      });
    }
    if (v.relationCount !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["relationCount"],
        message:
          `model '${v.model}' has no typed per-entity relations, so the count must be 0 (got` +
          ` ${v.relationCount.toString()})`,
      });
    }
  });
export type TombstoneRecordStorageDeclaration = z.infer<
  typeof TombstoneRecordStorageDeclarationSchema
>;

const QUALIFIED_TABLE_RE = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

function sortedUnique(field: string) {
  return z.array(z.string().regex(QUALIFIED_TABLE_RE)).superRefine((list, ctx) => {
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1] ?? "";
      const cur = list[i] ?? "";
      if (cur <= prev) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i],
          message:
            `${field} must be sorted and free of duplicates, so the signed bytes cannot depend on` +
            ` the order a caller happened to list them in (${JSON.stringify(prev)} then ${JSON.stringify(cur)})`,
        });
        return;
      }
    }
  });
}

/**
 * Which tables a deletion examined and which it deliberately left, as the v5 bytes commit to them
 * (ADR-0610).
 *
 * A **declaration of coverage**, not a measurement: both lists are fixed before a row is read — the
 * catalog's tenant-scoped tables, the boot manifest's targets, the identity tables, and the two
 * retention sets — which is why it rides beside `recordStorage` rather than on an attestation. It
 * carries no figure: the figures in a proof describe what was destroyed, and a count of tables
 * examined beside `rowCount` would be read as part of the destroyed total.
 *
 * Both lists are schema-qualified, **sorted and duplicate-free**, and refused otherwise rather than
 * normalised: a caller handing in an unsorted list and receiving a signed sorted one would hold a
 * proof that disagrees with what it was told. A table in both lists is refused too, because examined
 * means "emptied of this tenant's rows" and retained means "left with them", and a table cannot be
 * both.
 */
export const TombstoneErasureCoverageSchema = z
  .object({
    examinedTables: sortedUnique("examinedTables"),
    retainedTables: sortedUnique("retainedTables"),
  })
  .strict()
  .superRefine((v, ctx) => {
    const retained = new Set(v.retainedTables);
    const both = v.examinedTables.filter((t) => retained.has(t));
    if (both.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["retainedTables"],
        message:
          `${both.join(", ")} cannot be both examined (emptied of this tenant's rows) and retained` +
          " (left holding them)",
      });
    }
  });
export type TombstoneErasureCoverage = z.infer<typeof TombstoneErasureCoverageSchema>;

/**
 * What `GetBucketVersioning` said of a bucket an object-storage erasure emptied (ADR-0657). Declared
 * here, beside the record that signs it since ADR-0663, rather than in `tombstone-assembly.ts`, which
 * imports this module; `@crossengin/files-s3`'s `BUCKET_VERSIONING_STATES` is the same three words.
 */
export const OBJECT_STORAGE_VERSIONING_STATES = ["unversioned", "enabled", "suspended"] as const;
export type ObjectStorageVersioningState = (typeof OBJECT_STORAGE_VERSIONING_STATES)[number];

/** An S3 bucket name, as the catalog constrains `object_bucket` (3 to 63 characters). */
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** A deployment's `OBJECT_STORAGE_KEY_PREFIX`: empty, or lower-case path segments ending in `/`. */
const DEPLOYMENT_KEY_PREFIX_RE = /^(?:[a-z0-9][a-z0-9/_-]*\/)?$/;

/**
 * One bucket and key prefix an object-storage erasure examined for the tenant (ADR-0663), and what it
 * found there.
 *
 * `keyPrefix` is the **deployment's** prefix (`OBJECT_STORAGE_KEY_PREFIX`, or an earlier one), never
 * the tenant's: the tenant's objects sit under `<keyPrefix>t_<tenant>/`, and the tenant is already the
 * record's. `current` marks the bucket and prefix the deployment writes to now; the others are the
 * earlier ones it declares (`OBJECT_STORAGE_PREVIOUS_BUCKETS` / `_KEY_PREFIXES`, ADR-0647).
 *
 * It carries counts and never keys: a key names a tenant's file, and the counts are the claim.
 * `objectsRemoved` counts the distinct keys that held a current object when the erasure first listed
 * them; `versionsDeleted` and `deleteMarkersDeleted` are ADR-0657's version-by-version counts, and an
 * unversioned bucket reports none of either. All three are per attempt: a retry after a partial run
 * reports what the retry removed.
 */
export const ObjectStorageLocationEvidenceSchema = z
  .object({
    bucket: z.string().regex(BUCKET_NAME_RE),
    keyPrefix: z.string().max(512).regex(DEPLOYMENT_KEY_PREFIX_RE),
    current: z.boolean(),
    bucketVersioning: z.enum(OBJECT_STORAGE_VERSIONING_STATES),
    objectsRemoved: z.number().int().nonnegative(),
    versionsDeleted: z.number().int().nonnegative(),
    deleteMarkersDeleted: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.bucketVersioning === "unversioned" && v.versionsDeleted + v.deleteMarkersDeleted > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bucketVersioning"],
        message: "an unversioned bucket is emptied by plain deletes, so it removes no versions",
      });
    }
  });
export type ObjectStorageLocationEvidence = z.infer<typeof ObjectStorageLocationEvidenceSchema>;

function locationOrder(a: ObjectStorageLocationEvidence, b: ObjectStorageLocationEvidence): number {
  if (a.bucket !== b.bucket) return a.bucket < b.bucket ? -1 : 1;
  if (a.keyPrefix !== b.keyPrefix) return a.keyPrefix < b.keyPrefix ? -1 : 1;
  return 0;
}

/** Sorts locations into the one order the signed bytes accept (bucket, then key prefix). */
export function sortObjectStorageLocations(
  locations: readonly ObjectStorageLocationEvidence[],
): ObjectStorageLocationEvidence[] {
  return [...locations].sort(locationOrder);
}

/**
 * The locations list, as both the attestation and the v6 bytes carry it (ADR-0663): at least one,
 * **sorted by bucket then key prefix and free of duplicates**, refused otherwise rather than
 * normalised (`TombstoneErasureCoverageSchema`'s reason), and exactly one `current`.
 */
export const ObjectStorageLocationListSchema = z
  .array(ObjectStorageLocationEvidenceSchema)
  .min(1)
  .superRefine((list, ctx) => {
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      if (prev !== undefined && cur !== undefined && locationOrder(prev, cur) >= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i],
          message:
            "object-storage locations must be sorted by bucket then key prefix and free of" +
            " duplicates, so the signed bytes cannot depend on the order they were examined in",
        });
        return;
      }
    }
    const current = list.filter((l) => l.current).length;
    if (current !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `exactly one location is the one the deployment writes to now; ${current.toString()} were marked current`,
      });
    }
  });

/**
 * What the v6 bytes commit to about object storage (ADR-0663): every location the erasure examined.
 * An object, not a bare list, so a later field joins it without another tag's worth of reshaping.
 */
export const TombstoneObjectStorageCoverageSchema = z
  .object({ locations: ObjectStorageLocationListSchema })
  .strict();
export type TombstoneObjectStorageCoverage = z.infer<typeof TombstoneObjectStorageCoverageSchema>;

/**
 * The disposition vocabulary, restated rather than imported as a value: `tombstone-assembly.ts`
 * imports this module, so a runtime import back would be a cycle. `asCapabilityDeclaration` and
 * `asDeletionCapabilities` below pin the restatement in both directions — a subsystem or a disposition
 * added, removed or renamed over there fails `typecheck` here rather than drifting into a proof.
 *
 * That pin has fired once and is worth recording, because it is the only thing standing between this
 * file and a silent half-change. `present_not_erased` was added to `SUBSYSTEM_DISPOSITIONS` and
 * `asCapabilityDeclaration`'s identity return stopped compiling — which is exactly right: without
 * this line widened, `requiredSubsystemsFor` would have honoured the fourth disposition while
 * `TombstoneCapabilityDeclarationSchema.strict()` refused the declaration carrying it, so the
 * assembler would have answered `record_invalid` for the one declaration the member exists to make
 * expressible. A capability built and unreachable, in the module whose job is to notice that.
 *
 * Widening the member set does **not** move a content tag. The declaration's shape is unchanged —
 * one disposition per subsystem, six keys — so every stored proof composes byte-identical content
 * and verifies exactly as before, and `crossengin.tombstone.content.v2`/`v3`/`v4` all keep their
 * meaning. A `reason` or `horizon` field beside the disposition would change the shape and would
 * need a `v5`; see `SUBSYSTEM_DISPOSITIONS`' own comment for that argument.
 */
const DispositionSchema = z.enum(["erases", "retains", "absent", "present_not_erased"]);

const CAPABILITY_DECLARATION_SHAPE = {
  tenant_schema: DispositionSchema,
  shared_tables: DispositionSchema,
  object_storage: DispositionSchema,
  backups: DispositionSchema,
  search_indexes: DispositionSchema,
  caches: DispositionSchema,
};

/**
 * The capability declaration as a **signed** field of a tombstone, structurally identical to
 * `DeletionCapabilities` and deliberately a separate name: one is a deployment's current
 * configuration, the other is the claim one particular proof commits to. They must have the same
 * shape; they are not the same fact, and a proof that quoted live configuration would prove nothing.
 */
export const TombstoneCapabilityDeclarationSchema = z.object(CAPABILITY_DECLARATION_SHAPE).strict();
export type TombstoneCapabilityDeclaration = z.infer<typeof TombstoneCapabilityDeclarationSchema>;
export type DeclaredSubsystem = keyof TombstoneCapabilityDeclaration;

const DECLARED_SUBSYSTEMS: readonly DeclaredSubsystem[] = Object.freeze(
  // Sorted so a reading's subsystem list is deterministic without the caller sorting it.
  (Object.keys(CAPABILITY_DECLARATION_SHAPE) as DeclaredSubsystem[]).sort(),
);

/**
 * Which subsystems a stored declaration gives one disposition.
 *
 * One filter for both declaration readers, so the two cannot come to disagree about how a
 * disposition is matched — the shape of defect `readDeclaredAbsences` itself had when it compared
 * `proofVersion !== "v2"` literally. The *predicate* is still a second spelling of
 * `absentSubsystemsFor`/`unerasedSubsystemsFor` in `tombstone-assembly.ts`, which is forced for
 * `DispositionSchema`'s reason — that module imports this one, so a runtime import back is a cycle —
 * and pinned the same way: `tombstone-assembly.test.ts` may import both and asserts each reading
 * equals its capabilities-side function.
 */
function declaredAs(
  declaration: TombstoneCapabilityDeclaration,
  disposition: z.infer<typeof DispositionSchema>,
): readonly DeclaredSubsystem[] {
  return DECLARED_SUBSYSTEMS.filter((s) => declaration[s] === disposition);
}

/** What a deployment declared, as the thing a proof may commit to. Half of the drift pin. */
export function asCapabilityDeclaration(
  capabilities: DeletionCapabilities,
): TombstoneCapabilityDeclaration {
  return capabilities;
}

/** What a proof committed to, as the thing `requiredSubsystemsFor` reads. The other half. */
export function asDeletionCapabilities(
  declaration: TombstoneCapabilityDeclaration,
): DeletionCapabilities {
  return declaration;
}

export const DeletionScopeSchema = z
  .object({
    schemas: z.array(z.string().min(1)).default([]),
    tables: z.array(z.string().min(1)).default([]),
    objectStorageBuckets: z.array(z.string().min(1)).default([]),
    backupGenerations: z.array(z.string().min(1)).default([]),
    searchIndexes: z.array(z.string().min(1)).default([]),
    cacheKeys: z.array(z.string().min(1)).default([]),
    rowCount: z.number().int().nonnegative(),
    storageBytes: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative(),
  })
  .strict();
export type DeletionScope = z.infer<typeof DeletionScopeSchema>;

export const TombstoneRecordSchema = z
  .object({
    id: z.string().regex(TOMBSTONE_ID_REGEX),
    kind: TombstoneKindSchema,
    tenantId: z.string().min(1),
    subjectIdentifier: z.string().min(1).optional(),
    relatedDeletionRequestId: z.string().min(1).optional(),
    deletedAt: Iso8601,
    executedBy: z.string().min(1),
    approvedBy: z.string().min(1),
    scope: DeletionScopeSchema,
    /**
     * Which content manifest `contentManifestSha256` was computed over.
     *
     * Defaulted to `v1` so every row written before ADR-0329 still parses. The default is the honest
     * reading of a missing field: such a record *was* signed under the v1 tag. It is **not** a record
     * whose deployment declared nothing — see `readDeclaredAbsences`.
     */
    proofVersion: TombstoneProofVersionSchema.default("v1"),
    /**
     * What the deployment declared it holds, when the proof commits to it.
     *
     * Optional because a v1 record has none, and paired with `proofVersion` by the refinement below:
     * a v2 record must carry it and a v1 record must not. A v1 record *with* a declaration would be a
     * record asserting something its own bytes do not cover, which is the state ADR-0329 abolishes
     * rather than a shape to accept.
     */
    capabilityDeclaration: TombstoneCapabilityDeclarationSchema.optional(),
    /**
     * Which obligations keep data back, when the proof commits to them (ADR-0331).
     *
     * The **structured** half of the retention claim, and the field that makes the claim signable at
     * all: before this, the only machine-readable record of *why* data survived an Article 17 erasure
     * was a substring of `retainedReason`'s prose, recoverable only by re-reading the attestations.
     *
     * Optional because v1 and v2 bytes do not cover it, and paired with `proofVersion` in both
     * directions by the refinement below. An **empty array on a v3 record is a claim**, not a
     * placeholder: it is the signed assertion that this deletion kept nothing, which is the one thing
     * a v1 or v2 record can never say.
     */
    retainedObligations: z.array(z.enum(RETENTION_OBLIGATIONS)).optional(),
    /**
     * Where this deployment kept the tenant's own records, when the proof commits to it (ADR-0351).
     *
     * Optional because v1, v2 and v3 bytes do not cover it, and paired with `proofVersion` in both
     * directions by the refinement below. A `typed_tables` declaration with `relationCount: 0` is a
     * **claim** and not a placeholder — the signed assertion that this deployment's column store
     * serves a manifest declaring no entity — which is the one thing a v1, v2 or v3 record cannot
     * distinguish from a deployment that has no typed relations at all.
     */
    recordStorage: TombstoneRecordStorageDeclarationSchema.optional(),
    /**
     * Which tables the deletion examined and which it left, when the proof commits to them
     * (ADR-0610). Optional because v1 to v4 bytes do not cover it, and paired with `proofVersion` in
     * both directions by the refinement below.
     */
    erasureCoverage: TombstoneErasureCoverageSchema.optional(),
    /**
     * Every bucket and key prefix the object erasure examined, when the proof commits to them
     * (ADR-0663). Optional because v1 to v5 bytes do not cover it, and paired with `proofVersion` in
     * both directions by the refinement below.
     */
    objectStorageCoverage: TombstoneObjectStorageCoverageSchema.optional(),
    contentManifestSha256: z.string().regex(SHA256_REGEX),
    proofSha256: z.string().regex(SHA256_REGEX),
    anchors: z.array(TombstoneAnchorSchema).min(1),
    retainedReason: z.string().min(1).optional(),
    retainedDataReference: z.string().min(1).optional(),
    invalidationOfPriorTombstoneId: z.string().regex(TOMBSTONE_ID_REGEX).nullable().default(null),
  })
  .superRefine((v, ctx) => {
    if (v.executedBy === v.approvedBy) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["approvedBy"],
        message: "executedBy and approvedBy must differ (four-eyes principle)",
      });
    }
    if (v.kind === "data_subject_erasure" && v.relatedDeletionRequestId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["relatedDeletionRequestId"],
        message: "data_subject_erasure tombstones must reference a deletion request",
      });
    }
    if (v.kind === "user_deletion" && v.subjectIdentifier === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["subjectIdentifier"],
        message: "user_deletion tombstones must declare subjectIdentifier",
      });
    }
    if (v.kind === "tenant_deletion" || v.kind === "scheduled_purge") {
      const totalScope =
        v.scope.schemas.length +
        v.scope.tables.length +
        v.scope.objectStorageBuckets.length +
        v.scope.backupGenerations.length;
      if (totalScope === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["scope"],
          message: `kind '${v.kind}' must declare at least one schema/table/bucket/backup`,
        });
      }
    }
    if (v.scope.rowCount > 0 && v.scope.tables.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scope", "tables"],
        message: "rowCount > 0 requires at least one table in scope",
      });
    }
    if (v.scope.fileCount > 0 && v.scope.objectStorageBuckets.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scope", "objectStorageBuckets"],
        message: "fileCount > 0 requires at least one objectStorageBucket in scope",
      });
    }
    if (proofVersionCoversDeclaration(v.proofVersion) && v.capabilityDeclaration === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilityDeclaration"],
        message:
          `proofVersion '${v.proofVersion}' commits to a capabilityDeclaration; without it the` +
          " digest covers a declaration the record does not carry",
      });
    }
    if (!proofVersionCoversDeclaration(v.proofVersion) && v.capabilityDeclaration !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proofVersion"],
        message:
          `a capabilityDeclaration on a '${v.proofVersion}' record is outside the signed bytes; ` +
          `${declareOneOf(DECLARATION_BEARING_PROOF_VERSIONS)}, or carry no declaration`,
      });
    }
    if (proofVersionCoversRetentionClaim(v.proofVersion)) {
      if (v.retainedObligations === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["retainedObligations"],
          message:
            `proofVersion '${v.proofVersion}' commits to a retention claim; without` +
            " retainedObligations the digest covers a claim the record does not carry",
        });
      } else if (v.retainedObligations.includes("none")) {
        // `none` is the obligation enum's "no obligation", so a retention under it is not a
        // retention. ADR-0330 refused it on both retention-bearing attestation outcomes; refusing it
        // here too keeps the signed claim from asserting a lawful basis that says there is none.
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["retainedObligations"],
          message: "'none' is not an obligation; a signed retention claim cannot name it",
        });
      } else if (v.retainedObligations.length > 0 !== (v.retainedReason !== undefined)) {
        // The two halves of one claim: the obligations are what a machine reads and the prose is what
        // a person reads, and a proof that signs one without the other is a proof that says data was
        // kept for no stated reason, or kept for a reason under no obligation. Both are the half-
        // truths ADR-0317 refused, now inside the bytes where they would be anchored.
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["retainedObligations"],
          message:
            "a signed retention claim names obligations and a retainedReason together, or neither" +
            ` (obligations: ${v.retainedObligations.length.toString()}, reason: ${
              v.retainedReason === undefined ? "absent" : "present"
            })`,
        });
      }
    } else if (v.retainedObligations !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proofVersion"],
        message:
          `retainedObligations on a '${v.proofVersion}' record is outside the signed bytes; ` +
          `${declareOneOf(RETENTION_BEARING_PROOF_VERSIONS)}, or carry no obligations`,
      });
    }
    if (
      proofVersionCoversRetentionClaim(v.proofVersion) &&
      v.retainedObligations !== undefined &&
      v.retainedObligations.length === 0 &&
      v.retainedDataReference !== undefined
    ) {
      // An empty claim says nothing was kept, so a pointer to where the kept data is contradicts the
      // same sentence. Only refused on a version that *signs* the claim: on v1 and v2 the reference
      // is prose outside the bytes and tightening it now would refuse stored records retroactively.
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["retainedDataReference"],
        message:
          "a signed retention claim naming no obligations cannot locate retained data; the record" +
          " claims both that nothing was kept and where it is",
      });
    }
    if (v.retainedReason !== undefined && v.retainedDataReference === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["retainedDataReference"],
        message: "retainedReason requires retainedDataReference (audit trail)",
      });
    }
    if (proofVersionCoversRecordStorage(v.proofVersion) && v.recordStorage === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recordStorage"],
        message:
          `proofVersion '${v.proofVersion}' commits to a record-storage declaration; without it` +
          " the digest covers a claim the record does not carry",
      });
    }
    if (!proofVersionCoversRecordStorage(v.proofVersion) && v.recordStorage !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proofVersion"],
        message:
          `a recordStorage declaration on a '${v.proofVersion}' record is outside the signed bytes; ` +
          `${declareOneOf(RECORD_STORAGE_BEARING_PROOF_VERSIONS)}, or carry no declaration`,
      });
    }
    if (proofVersionCoversErasureCoverage(v.proofVersion) && v.erasureCoverage === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["erasureCoverage"],
        message:
          `proofVersion '${v.proofVersion}' commits to the erasure's coverage; without it the` +
          " digest covers a claim the record does not carry",
      });
    }
    if (!proofVersionCoversErasureCoverage(v.proofVersion) && v.erasureCoverage !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proofVersion"],
        message:
          `erasureCoverage on a '${v.proofVersion}' record is outside the signed bytes; ` +
          `${declareOneOf(ERASURE_COVERAGE_BEARING_PROOF_VERSIONS)}, or carry no coverage`,
      });
    }
    if (
      proofVersionCoversObjectStorageCoverage(v.proofVersion) &&
      v.objectStorageCoverage === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["objectStorageCoverage"],
        message:
          `proofVersion '${v.proofVersion}' commits to the object-storage coverage; without it the` +
          " digest covers a claim the record does not carry",
      });
    }
    if (
      !proofVersionCoversObjectStorageCoverage(v.proofVersion) &&
      v.objectStorageCoverage !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proofVersion"],
        message:
          `objectStorageCoverage on a '${v.proofVersion}' record is outside the signed bytes; ` +
          `${declareOneOf(OBJECT_STORAGE_COVERAGE_BEARING_PROOF_VERSIONS)}, or carry none`,
      });
    }
    if (v.objectStorageCoverage !== undefined) {
      // Every bucket the scope says lost objects is one the coverage says was examined: a scope naming
      // a bucket nobody examined is a figure with no provenance.
      const examined = new Set(v.objectStorageCoverage.locations.map((l) => l.bucket));
      v.scope.objectStorageBuckets.forEach((b, i) => {
        if (!examined.has(b)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["scope", "objectStorageBuckets", i],
            message: `${b} is in the scope and in no location the object-storage coverage examined`,
          });
        }
      });
    }
    const anchorKinds = new Set<string>();
    v.anchors.forEach((a, i) => {
      const dedupKey = `${a.kind}|${a.reference}`;
      if (anchorKinds.has(dedupKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["anchors", i],
          message: `duplicate anchor (${a.kind}, ${a.reference})`,
        });
      }
      anchorKinds.add(dedupKey);
    });
  });
export type TombstoneRecord = z.infer<typeof TombstoneRecordSchema>;

export function tombstoneAge(record: TombstoneRecord, now: Date = new Date()): number {
  return Math.floor((now.getTime() - new Date(record.deletedAt).getTime()) / 1000 / 86_400);
}

export function tombstonesByKind(
  records: readonly TombstoneRecord[],
  kind: TombstoneKind,
): readonly TombstoneRecord[] {
  return records.filter((r) => r.kind === kind);
}

export function tombstoneChainFor(
  records: readonly TombstoneRecord[],
  tenantId: string,
): readonly TombstoneRecord[] {
  return [...records]
    .filter((r) => r.tenantId === tenantId)
    .sort((a, b) => new Date(a.deletedAt).getTime() - new Date(b.deletedAt).getTime());
}

/**
 * What a stored tombstone says about the subsystems its deployment does not have.
 *
 * Three answers, two shapes. A v2 record's declaration is inside the signed bytes, so the reading is
 * `covered_by_proof` and carries the list — which may legitimately be empty, meaning "this deployment
 * holds all six, and that is signed". A v1 record's bytes say nothing about any declaration, so the
 * reading is `unknown_not_in_proof` and **carries no list at all**: there is deliberately no empty
 * array for a caller to mistake for "none absent". "We have no object storage" and "nobody asked" are
 * the two facts ADR-0317 is about, and the whole point of the v2 bytes is that a reader can tell them
 * apart.
 *
 * It filters on `"absent"` **exactly**, so a `present_not_erased` subsystem — one this deployment
 * has and this deletion did not reach — does not appear here. That is not a gap: it is
 * `readUnerasedSubsystems`' answer, beside this one for the reason `absentSubsystemsFor` and
 * `unerasedSubsystemsFor` are two functions.
 */
export type DeclaredAbsenceReading =
  | {
      readonly declarationState: "covered_by_proof";
      readonly absentSubsystems: readonly DeclaredSubsystem[];
      readonly declaration: TombstoneCapabilityDeclaration;
    }
  | {
      readonly declarationState: "unknown_not_in_proof";
      /**
       * `v1_proof` is the ordinary case: the record's bytes predate declarations entirely.
       * `declaration_missing` is a record labelled v2 that carries none — only reachable past the
       * schema, and reported as its own reason rather than as a v1 record, because calling it v1
       * would be the self-downgrading tamper this field exists to make legible.
       */
      readonly reason: "v1_proof" | "declaration_missing";
    };

/**
 * Whether a record's bytes carry a capability declaration at all — the step both declaration
 * readers share, so neither can answer it differently from the other.
 */
type DeclarationCoverage =
  | { readonly covered: true; readonly declaration: TombstoneCapabilityDeclaration }
  | { readonly covered: false; readonly reason: "v1_proof" | "declaration_missing" };

function declarationCoverage(record: TombstoneRecord): DeclarationCoverage {
  // Asked of the membership list and never of the string, because v3 carries the declaration too
  // (ADR-0331). A literal `!== "v2"` here would have reported every v3 proof as having no declaration
  // in its bytes, which is the self-downgrading misreading the explicit version field exists to stop
  // — arrived at by the verifier rather than by a tamper.
  if (!proofVersionCoversDeclaration(record.proofVersion)) {
    return { covered: false, reason: "v1_proof" };
  }
  const declaration = record.capabilityDeclaration;
  if (declaration === undefined) return { covered: false, reason: "declaration_missing" };
  return { covered: true, declaration };
}

export function readDeclaredAbsences(record: TombstoneRecord): DeclaredAbsenceReading {
  const coverage = declarationCoverage(record);
  if (!coverage.covered) {
    return { declarationState: "unknown_not_in_proof", reason: coverage.reason };
  }
  return {
    declarationState: "covered_by_proof",
    absentSubsystems: declaredAs(coverage.declaration, "absent"),
    declaration: coverage.declaration,
  };
}

/**
 * What a stored tombstone says about the subsystems its deployment **has** and this deletion did not
 * erase.
 *
 * A **sibling** of `readDeclaredAbsences` and never a field on it, which is the same decision
 * `absentSubsystemsFor` and `unerasedSubsystemsFor` make one module over and for the same reason: a
 * reader needs both and the two lead to opposite actions. *We have none* closes the question; *we
 * have it and did not erase it* leaves the tenant's data in place, which is what a data-protection
 * officer answering an Article 17 request has to state and what an engineer has to close. Folding
 * the second into a reading named for absences would also make that name false — `present_not_erased`
 * is not an absence, and the whole point of the fourth disposition is that it is not.
 *
 * Until this existed the symmetry held only on the capabilities side. A stored proof's
 * `covered_by_proof` arm carried `absentSubsystems` computed and the unerased half reachable only by
 * re-filtering the raw `declaration` it hands back — so the distinction was two named functions
 * against a deployment's live configuration and one computed list plus a raw object against the
 * signed bytes, which is the artifact that outlives the configuration by years.
 *
 * The two-state shape and the absent `unerasedSubsystems` on the unknown arm are
 * `readDeclaredAbsences`' rule, inherited deliberately: there is no empty array for a caller to
 * mistake for "nothing was left behind" on a proof whose bytes say nothing about any declaration.
 */
export type UnerasedSubsystemReading =
  | {
      readonly declarationState: "covered_by_proof";
      readonly unerasedSubsystems: readonly DeclaredSubsystem[];
      readonly declaration: TombstoneCapabilityDeclaration;
    }
  | {
      readonly declarationState: "unknown_not_in_proof";
      readonly reason: "v1_proof" | "declaration_missing";
    };

export function readUnerasedSubsystems(record: TombstoneRecord): UnerasedSubsystemReading {
  const coverage = declarationCoverage(record);
  if (!coverage.covered) {
    return { declarationState: "unknown_not_in_proof", reason: coverage.reason };
  }
  return {
    declarationState: "covered_by_proof",
    unerasedSubsystems: declaredAs(coverage.declaration, "present_not_erased"),
    declaration: coverage.declaration,
  };
}

/**
 * What a stored tombstone says about data it lawfully kept — and whether the proof covers the answer.
 *
 * Deliberately the same two-state shape as `DeclaredAbsenceReading`, for the same reason. A v3
 * record's claim is inside the signed bytes, so `covered_by_proof` carries it — including the
 * legitimately empty case, which is the signed assertion that *nothing* was kept. A v1 or v2 record's
 * bytes say nothing about a retention, so the reading is `unknown_not_in_proof` and carries **no
 * claim at all**: there is no empty list for a caller to mistake for "nothing was retained", because
 * such a record may well carry retention prose that simply was not signed. "We kept nothing" and
 * "this proof cannot say what we kept" are the two facts ADR-0331 exists to separate.
 */
export type RetentionClaimReading =
  | {
      readonly claimState: "covered_by_proof";
      readonly obligations: readonly RetentionObligation[];
      readonly retainedReason: string | null;
      readonly retainedDataReference: string | null;
    }
  | {
      readonly claimState: "unknown_not_in_proof";
      /**
       * `pre_v3_proof` is the ordinary case: the record's bytes predate retention claims entirely,
       * and its `retainedReason` — if it has one — is on the record's face and nowhere else.
       * `obligations_missing` is a record labelled v3 carrying none, only reachable past the schema,
       * and reported as its own reason rather than as an older proof for the reason the version field
       * is explicit at all.
       */
      readonly reason: "pre_v3_proof" | "obligations_missing";
    };

export function readRetentionClaim(record: TombstoneRecord): RetentionClaimReading {
  if (!proofVersionCoversRetentionClaim(record.proofVersion)) {
    return { claimState: "unknown_not_in_proof", reason: "pre_v3_proof" };
  }
  const obligations = record.retainedObligations;
  if (obligations === undefined) {
    return { claimState: "unknown_not_in_proof", reason: "obligations_missing" };
  }
  return {
    claimState: "covered_by_proof",
    obligations: [...new Set(obligations)].sort(),
    retainedReason: record.retainedReason ?? null,
    retainedDataReference: record.retainedDataReference ?? null,
  };
}

/**
 * What a stored tombstone says about where the tenant's records were — and whether the proof covers
 * the answer.
 *
 * The third reading in this shape, for the third version that added a declaration, and the shape is
 * the same for the same reason: there is **no default declaration** on the unknown arm. A v1, v2 or
 * v3 record's bytes say nothing about the storage model, and inventing `document_rows` for it would
 * be the most dangerous possible guess — it asserts that no typed relations existed, which is
 * exactly the claim ADR-0350's gap made unavailable and the one a reader must not be handed for
 * free.
 */
export type RecordStorageReading =
  | {
      readonly declarationState: "covered_by_proof";
      readonly recordStorage: TombstoneRecordStorageDeclaration;
    }
  | {
      readonly declarationState: "unknown_not_in_proof";
      /**
       * `pre_v4_proof` is the ordinary case: the record's bytes predate the declaration entirely.
       * `record_storage_missing` is a record labelled v4 carrying none — only reachable past the
       * schema, and its own reason rather than an older proof, for the reason the version field is
       * explicit at all.
       */
      readonly reason: "pre_v4_proof" | "record_storage_missing";
    };

/**
 * What a stored proof says about which tables its deletion examined and left (ADR-0610), and — as
 * with the other readers — the difference between "the proof covers it" and "this proof cannot say".
 */
export type ErasureCoverageReading =
  | {
      readonly coverageState: "covered_by_proof";
      readonly erasureCoverage: TombstoneErasureCoverage;
    }
  | {
      readonly coverageState: "unknown_not_in_proof";
      readonly reason: "pre_v5_proof" | "erasure_coverage_missing";
    };

export function readErasureCoverage(record: TombstoneRecord): ErasureCoverageReading {
  if (!proofVersionCoversErasureCoverage(record.proofVersion)) {
    return { coverageState: "unknown_not_in_proof", reason: "pre_v5_proof" };
  }
  const erasureCoverage = record.erasureCoverage;
  if (erasureCoverage === undefined) {
    return { coverageState: "unknown_not_in_proof", reason: "erasure_coverage_missing" };
  }
  return { coverageState: "covered_by_proof", erasureCoverage };
}

/**
 * What a stored proof says about the buckets and key prefixes its object erasure examined (ADR-0663),
 * with "this proof cannot say" kept apart from "it examined these".
 */
export type ObjectStorageCoverageReading =
  | {
      readonly coverageState: "covered_by_proof";
      readonly objectStorageCoverage: TombstoneObjectStorageCoverage;
    }
  | {
      readonly coverageState: "unknown_not_in_proof";
      readonly reason: "pre_v6_proof" | "object_storage_coverage_missing";
    };

export function readObjectStorageCoverage(record: TombstoneRecord): ObjectStorageCoverageReading {
  if (!proofVersionCoversObjectStorageCoverage(record.proofVersion)) {
    return { coverageState: "unknown_not_in_proof", reason: "pre_v6_proof" };
  }
  const objectStorageCoverage = record.objectStorageCoverage;
  if (objectStorageCoverage === undefined) {
    return { coverageState: "unknown_not_in_proof", reason: "object_storage_coverage_missing" };
  }
  return { coverageState: "covered_by_proof", objectStorageCoverage };
}

export function readRecordStorage(record: TombstoneRecord): RecordStorageReading {
  if (!proofVersionCoversRecordStorage(record.proofVersion)) {
    return { declarationState: "unknown_not_in_proof", reason: "pre_v4_proof" };
  }
  const recordStorage = record.recordStorage;
  if (recordStorage === undefined) {
    return { declarationState: "unknown_not_in_proof", reason: "record_storage_missing" };
  }
  return { declarationState: "covered_by_proof", recordStorage };
}

export function isCryptographicallyAnchored(record: TombstoneRecord): boolean {
  return record.anchors.some(
    (a) =>
      a.kind === "trillian_log" || a.kind === "blockchain_anchor" || a.kind === "rfc3161_timestamp",
  );
}
