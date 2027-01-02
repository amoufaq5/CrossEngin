# ADR-0663: The object erasure reaches every declared location, signs what it found, and the report sweep closes two gaps

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2027-01-02 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0329, ADR-0351, ADR-0453, ADR-0487, ADR-0610, ADR-0628, ADR-0647, ADR-0657 |

## Context

ADR-0657 left four open questions about object storage. Two are about the Article 17 deletion and two
about the scheduled-report sweep.

1. **The erasure emptied one place.** The `objects` stage of the deletion pipeline emptied the tenant's
   prefix in the configured bucket under the configured key prefix. ADR-0647 lets a deployment declare
   earlier buckets and earlier key prefixes (`OBJECT_STORAGE_PREVIOUS_BUCKETS`,
   `OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES`), so the report sweep could still delete an object where it
   was written. The erasure read neither. An object a tenant wrote before the deployment moved bucket
   or prefix survived its Article 17 deletion, and the proof said nothing about it. `deploy/README.md`
   said so in one sentence.
2. **The object-storage facts were not signed.** ADR-0657 put whether the bucket kept versions, and how
   many versions and delete markers were removed, on the `object_storage` attestation as evidence
   beside the proof. The content manifest commits to the composed scope, and the scope names only the
   buckets that lost objects. So editing the versioning block changed no digest, and a deletion that
   emptied one bucket and a deletion that emptied three produced the same bytes whenever the buckets
   with objects were the same.
3. **A timed-out report write could leave an orphan.** A stored report copy is written under a 60 s
   bound; past it the request is aborted and the delivery is recorded refused `r2_put_timed_out`. The
   abort cannot recall a request the store had already received, so the object could land afterwards.
   The sweep deleted objects named by `delivered` rows only, so nothing would ever remove it (unless a
   later delivery happened to write the same key).
4. **The sweep's delete was not time-bounded.** The sweep deletes each expired object under an advisory
   lock. The wait for the lock was bounded (ADR-0657); the delete itself was not, so a store that
   stopped answering held the lock, a database connection and the sweep for as long as it was silent.

## Decision

**The erasure visits every declared location.** `buildObjectStorageEraser` takes the earlier buckets
and earlier key prefixes and empties the tenant's prefix (`<keyPrefix>t_<tenant>/`) in the product of
the two: every bucket under every prefix, configured first. It is a product because the two lists are
declared separately and nothing records which prefix was used in which bucket. Each location is asked
whether it keeps versions and emptied version by version where it does (ADR-0657's method), or by plain
deletes where it does not. A location declared twice is visited once. The result lists each location
with seven facts: bucket, key prefix, whether it is the current one, its versioning state, objects
removed, versions deleted and delete markers deleted. No key is recorded.

**A location that cannot be read refuses the deletion before anything is destroyed.** The eraser gains
a `reach(tenantId)` check: for each location it reads the bucket's versioning and one page of the
listing the erasure would walk. The pipeline calls it after the preflight and before it reads the
members or runs the shared-table erasure, so a failure is returned rather than thrown, and "a returned
refusal means nothing was destroyed" still holds. The refusal is a new preflight reason,
`object_storage_unreachable`, one entry per location, each naming the bucket and key prefix and the
store's own answer (which carries no URL and no key material). It is retryable
(`DELETION_REFUSAL_RETRYABILITY`), so the deletion runner releases the request back to `verified`.

**The facts are signed as `crossengin.tombstone.content.v6`.** It follows v4 and v5:

- `TOMBSTONE_PROOF_VERSIONS` gains `v6`, and `PROOF_VERSION_COVERAGE` gains an
  `objectStorageCoverage` key, true only for `v6`, so every consumer of the total map had to say
  what v6 carries.
- `TombstoneRecord.objectStorageCoverage` (`{locations}`) is optional and paired with the version in
  both directions. The list must be non-empty, sorted by bucket then key prefix, free of duplicates,
  and carry exactly one current location. An unsorted list is refused rather than sorted, so the
  signed bytes cannot depend on the order the locations were examined in. Every bucket in the scope
  must be one the coverage examined.
- The v6 body is the v5 body plus the locations, each with its seven fields spelled out, so a field
  added to the evidence later cannot enter the bytes without another tag.
- The `object_storage` attestation carries `objectStorageLocations`. The assembler **derives** the
  signed coverage from that attestation and never takes it beside it, so the signed locations and the
  evidence cannot disagree; `tombstoneMatchesAttestations` compares them for a v6 record.
- The assembler signs v6 only when the erasure coverage (v5's field) is present **and** the
  `object_storage` attestation lists its locations. Every other deletion signs v5 or v4 exactly as
  before, and stored proofs of every version verify unchanged.
- `readObjectStorageCoverage` answers `covered_by_proof` or `unknown_not_in_proof` with the reason
  (`pre_v6_proof`, `object_storage_coverage_missing`).
- The catalog: `meta.tenant_tombstones` gains a nullable `object_storage_coverage` JSONB column and its
  `proof_version` CHECK admits `'v6'`. The tombstone store writes and reads the column.

**A write refused as timed out is treated as one that may hold an object.** The declared-report store's
three statements that decide what to delete (both `expiredObjects` queries and the sweep's `DELETE`)
treat a row as naming an object when it is `delivered` **or** `refused` with reason `r2_put_timed_out`,
in SQL and in the in-memory store (`declaredRowMayHoldObject`). So when that row expires, its key is
deleted like a delivered copy's, under the same bucket, prefix and liveness checks, and the row is kept
until the delete succeeds. The liveness check ("does some other live row still use this key") still
counts delivered rows only, because a refused write serves nobody. We chose to sweep at expiry rather
than delete straight after the abort: a delete issued right after the abort can reach the store before
the late write does, and then removes nothing.

**The sweep's delete is bounded.** `DeclaredStoragePort.remove` takes an `AbortSignal`, the S3 client
passes it to each request (`deleteObject`, `versioning`, `listVersionsPage`, `deleteVersions`,
`deleteAllVersions`), and the sweep runs each delete through `removeWithin` with a 60 s bound
(`DECLARED_OBJECT_REMOVE_TIMEOUT_MS`, the same as the write). Past it the request is aborted, the delete
counts as failed, the row is kept, the lock is released, and the next sweep tries again. The default
lock wait is now the longer of the two bounds plus the margin.

## Alternatives considered

- **Do part 1 only and explain why signing is too large.** Considered, as the task allowed. Rejected
  because v6 follows the v4 and v5 pattern closely: one enum member, one coverage key, one optional
  field with paired refinements, one canonical body, one nullable column and a widened CHECK that the
  reconciler plans on a populated table. The unsigned facts were the reason ADR-0657 left question 2
  open.
- **Record which prefix was used in which bucket and visit only those.** Would avoid listing locations
  that never held anything. Rejected because nothing records it today, and guessing wrong leaves a
  tenant's objects behind. The cost of the product is one versioning read and one listing per extra
  location per deletion.
- **Skip an unreachable location and say so in the proof.** Rejected: the deletion would then claim an
  Article 17 erasure while the tenant's objects may still be in a bucket it could not read. Refusing
  before the database erasure keeps the deletion all-or-nothing on the Postgres side, and the request is
  released to be retried.
- **Put the locations beside the proof, not in the signed bytes.** Rejected for ADR-0657's own reason: a
  fact beside the proof can be edited without any digest changing.
- **Delete a timed-out write's key right after the abort.** Rejected because the delete can arrive before
  the late write and remove nothing, and because a failed delete at that moment has no row to retry
  from. Sweeping at the row's expiry reuses the path that already retries and already checks bucket,
  prefix and liveness.
- **Record the timed-out key in a separate orphan table.** Rejected: the refused row already carries the
  key, the bucket and the expiry; a second table would be a second place to keep consistent.

## Consequences

- **Positive:** an Article 17 deletion now empties every bucket and key prefix the deployment declares,
  and the proof signs which it examined and what it removed in each. A tamper of those facts breaks
  the content digest. A deletion that cannot reach a declared location refuses with nothing destroyed.
  A report write that timed out no longer leaves an object nothing will delete, and a silent store no
  longer holds the sweep's lock.
- **Negative:** the deletion key now needs list and versioning rights (and delete rights) on every
  earlier bucket too, and a deployment with old locations it can no longer read cannot delete a tenant
  until it removes them from the two variables. Each extra location costs a versioning read and a
  listing during `reach` and again during the erasure.
- **Neutral:** a deletion signs v6 only with object storage declared `erases` and configured; otherwise
  v5 as before. The configured bucket's `objectStorageVersioning` block stays on the attestation as
  evidence and must agree with the current location's entry.
- **Reversibility:** the code can be reverted. Stored v6 proofs must keep verifying, so the tag, the
  column and the CHECK value cannot be removed once a v6 proof exists.

## Implementation notes

- `packages/files-s3`: an optional `{signal}` on `deleteObject`, `versioning`, `listVersionsPage`,
  `deleteVersions` and `deleteAllVersions`.
- `packages/tenant-lifecycle`: `ObjectStorageLocationEvidenceSchema`, `ObjectStorageLocationListSchema`,
  `TombstoneObjectStorageCoverageSchema`, `sortObjectStorageLocations`, `readObjectStorageCoverage`, the
  v6 entries, `canonicalContentManifestV6` / `computeContentManifestSha256V6`, the attestation field and
  its refinements, `objectStorageCoverageOf`, and the version choice in `assembleTombstone`.
  `OBJECT_STORAGE_VERSIONING_STATES` moved from `tombstone-assembly.ts` to `tombstones.ts` (still
  exported from the package).
- `packages/tenant-lifecycle-pg`: `ObjectStorageEraser` is now a function with a `reach` method;
  `ObjectStorageErasure.locations` is required; the pipeline calls `reach` before the shared erasure and
  attaches the sorted locations to the attestation; the scope's buckets are the configured bucket plus
  any bucket that lost something. `deletion-retry.ts` marks `object_storage_unreachable` retryable. The
  tombstone store reads and writes `object_storage_coverage` (24 columns).
- `packages/kernel`: the column and the widened CHECK. A migrated deployment gets one planned
  `add_column` and one guarded `replace_column_check`, on a populated table too, because the new CHECK
  admits everything the old one did.
- `apps/operate-server`: `buildObjectStorageEraser` (locations, `reach`), `node.ts` passes the earlier
  buckets and prefixes to it, `report-declared-store.ts` (the object-bearing predicate,
  `declaredRowMayHoldObject`), `report-declared-schedule.ts` (`removeWithin`, the remove bound, the
  lock-wait default), `report-declared-ports.ts` (the signal).
- `deploy/README.md`: the erasure reaches earlier locations and what rights that needs, the timed-out
  write's key is swept at expiry, the delete bound, and an upgrade note for v6.

### Verification

Package tests, all passing, typecheck clean for each: `files-s3` 37, `tenant-lifecycle` 717,
`tenant-lifecycle-pg` 636, `kernel` 1,037, `kernel-pg` 986, `testing` 851, `operate-server` 9,726
(full). New tests cover: the v6 version lists, body and digest, and every combination of carried fields
refused or accepted; the location list's order, duplicate and current-location rules; the assembler
signing v6 only with locations, and `tombstoneMatchesAttestations` catching a changed location; the
pipeline refusing by name with nothing destroyed when a location cannot be reached, and signing every
location it emptied; the store round-trip; the eraser over an earlier bucket and an earlier prefix
(locations, current flag, counts, the other tenant's object kept) and its `reach` naming each
unreachable location with reads only; the report sweep deleting a timed-out write's key at expiry and
not a refused row's that never reached storage; a delete past its bound counted failed, its row kept
and the lock free; `removeWithin`.

Live on PostgreSQL 16 in compose order (owner role, catalog applied with 1,175 statements,
`app-role.sql`, `document-indexes` 74 of 74, `eraser-role.sql`), the API as `crossengin_app` with the
shipped compose command plus the deletion flags, the erasure as `crossengin_eraser`, and a local
path-style S3 stand-in with two buckets (`files-now` configured and unversioned, key prefix
`crossengin/`; `files-old` declared earlier and versioned; earlier prefix `none`):

- **Migration on a populated table.** A v5 deletion ran first (object storage absent), leaving one v5
  proof. The table was then put back to its pre-change shape (column dropped, CHECK without `'v6'`).
  `crossengin apply --plan` planned `add_column tenant_tombstones.object_storage_coverage` and
  `replace_column_check tenant_tombstones.proof_version [guarded]`; `apply --confirm` executed both, 0
  failed, and a second plan had nothing to do.
- **Unreachable location.** A tenant with 44 ledger records and 7 objects across all four locations
  (including a versioned key with two versions and a deleted key with a version and a delete marker in
  `files-old`). With `files-old` answering 403, the synchronous deletion answered
  `deletion_refused` with two `preflight/object_storage_unreachable` refusals, one per `files-old`
  location, each naming the bucket, the key prefix and `GetBucketVersioning answered 403
  (AccessDenied)`. Afterwards the 44 records and all 7 objects were still there, no tombstone was
  written, and the request was back at `verified` with `last_attempt_refusal`
  `preflight/object_storage_unreachable`.
- **Positive control.** With `files-old` answering again, the same request deleted the tenant: HTTP
  success, tenant retired, a **v6** proof stored. Every object of that tenant was gone from all four
  locations, including both versions and the delete marker; another tenant's two objects and 44 records
  were untouched. The stored coverage listed four locations with the right current flag, versioning and
  counts (`files-old` with no prefix: 1 object, 3 versions, 1 delete marker), and the scope named both
  buckets with a file count of 4. `verifyStoredEvidence` over the stored row: ok, no defects, coverage
  `covered_by_proof`; the earlier v5 proof: ok, coverage `unknown_not_in_proof` / `pre_v6_proof`.
  Editing one count in the stored coverage made the same check report `scope_tampered` and
  `scope_disagrees_with_attestations`; restoring it restored the row. `operate-server verify-chain` for
  the tenant: OK, 51 signatures, exit 0.
- **Report sweep SQL, as `crossengin_app`.** Through the built `PostgresDeclaredReportStore`: three
  expired `r2` rows (refused `r2_put_timed_out`, refused `r2_object_busy`, delivered). `expiredObjects`
  returned the delivered and the timed-out keys, not the busy one. A sweep that removed only the
  delivered key kept exactly the timed-out row; a sweep that then removed the timed-out key left no
  rows.

Not verified: a real S3, R2 or MinIO bucket; a full declared-report run over HTTP with a store that
really accepts a write after the abort (no shipped pack declares a report); the remove bound against a
store that really stops answering (covered by unit tests with a store that never answers until its
signal aborts). The cluster was deleted afterwards.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| `reach` proves the key can read each location, not that it can delete there. A key that can read and not delete passes it and then fails in the object stage, which rolls back the database erasure but cannot restore objects already removed from another location. | Engineering | 2027-06-30 |
| The location product lists every bucket under every prefix, including pairs that never held anything. Recording which prefix was used in which bucket would remove the extra listings. | Engineering | 2027-06-30 |
| Counts are still per attempt: a retried erasure after a partial run signs only what the retry removed. | Engineering | 2027-06-30 |
| A timed-out write's object is removed only when its row expires (the run-retention window), not straight away. | Owner | 2027-06-30 |
| The remove bound (60 s) has no CLI flag, like the write bound. | Engineering | 2027-06-30 |
| The configured bucket's `objectStorageVersioning` block is now redundant with the current location's entry; it is kept because v5-era readers use it. | Engineering | 2027-12-31 |

## References

- AWS S3: `GetBucketVersioning`, `ListObjectsV2`, `ListObjectVersions`, `DeleteObjects` with
  `VersionId`.
- ADR-0329 (signed capability declaration, content tags), ADR-0351 (`PROOF_VERSION_COVERAGE`),
  ADR-0453 (released retryable refusals), ADR-0487 (object storage and its erasure), ADR-0610 (v5),
  ADR-0628 and ADR-0647 (declared report storage, earlier buckets and prefixes), ADR-0657.
