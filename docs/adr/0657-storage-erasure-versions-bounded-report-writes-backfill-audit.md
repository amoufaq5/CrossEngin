# ADR-0657: A tenant erasure removes every object version; a report write is bounded; the period back-fill is audited and attributed

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-29 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | Self-review |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0329, ADR-0487, ADR-0615, ADR-0638, ADR-0647, ADR-0648 |

## Context

Four open questions from ADR-0647 and ADR-0648, each a gap between what a surface claims and what it
does.

1. **The Article 17 erasure left every object version behind in a versioned bucket** (ADR-0647 Q1).
   The `objects` stage (ADR-0487) emptied the tenant's prefix with a plain `DeleteObjects`. In a bucket
   whose versioning is enabled or suspended that adds a delete marker per key and keeps every version,
   so the prefix listed empty, the stage attested `erased`, and every object the tenant had ever stored
   was still in the bucket for anyone allowed to list versions. ADR-0647 had already built the
   version-by-version delete for the declared-report sweep; the erasure did not use it.
2. **A declared report's object write held a lock for as long as the store stayed silent**
   (ADR-0647 Q5). A run writing a key that repeats across slots takes a transaction-scoped advisory lock
   and keeps it, with one database connection, across the upload. Nothing bounded the upload, and
   nothing bounded the wait for the lock, so a store that stopped answering held both for ever and every
   later run and sweep on that key queued behind it.
3. **The erasure-period back-fill wrote no audit row** (ADR-0648 Q4). It fills `period_years` on
   waiting schedule rows, which decides when a retained record is deleted, and left no trace of having
   done so.
4. **A re-scheduled row named the wrong request** (ADR-0648 Q3). When a second erasure reached a record
   whose retention date it did not lengthen, `scheduleWithin` kept the earlier, later date but
   overwrote `request_id`. The back-fill attributes a row's date to an erasure by request id, so such a
   row was asked about the request whose date it does not carry, and read `date_matches_no_erasure`.

## Decision

1. **The erasure asks the bucket whether it keeps versions, and a versioned bucket is emptied version by
   version.** `buildObjectStorageEraser` calls `GetBucketVersioning` first. `unversioned` keeps the plain
   `erasePrefix`. `enabled` or `suspended` calls the new `S3ObjectStore.eraseAllVersionsUnderPrefix`,
   which lists `ListObjectVersions` from the start each round, deletes at most 1,000 named versions and
   delete markers per `DeleteObjects`, throws on any per-version error, refuses (`S3PrefixNotEmpty`) a
   store that reports a version deleted and lists it again, and returns only on an empty version
   listing. A probe that fails is a failed erasure (the pipeline's `objects` refusal), never a guessed
   `unversioned`.
   The attestation carries a new optional block, `objectStorageVersioning
   {bucketVersioning, versionsDeleted, deleteMarkersDeleted}`, set by the pipeline on the
   `object_storage` attestation only (refused on any other subsystem, and an unversioned bucket may not
   report nonzero counts). The outcome is `erased` when the prefix held a current object **or** any
   version, so a prefix holding only noncurrent versions is no longer `nothing_to_erase`. A key is
   counted as one file once, from its current version the first time any version of it is listed,
   because S3 promotes the next older version when the current one is deleted by id.
   `ListedVersion` gains `isLatest` and `size` (a data version whose `Size` is absent or unreadable
   throws).
2. **The object write is bounded and the lock wait is bounded.** `DECLARED_OBJECT_PUT_TIMEOUT_MS`
   (60 s): `putWithin` races the write against a timer and aborts its request through an
   `AbortSignal` that now reaches `fetch` (`putObject` takes `{signal}`, an abort reads
   `S3RequestFailed` code `aborted`, and `globalS3Fetch` forwards the signal). A timed-out write records
   the delivery refused `r2_put_timed_out` and returns, so the slot finishes and the lock is released
   with the transaction. `withObjectLock` takes `{waitMs}` and sets a transaction-local `lock_timeout`;
   `55P03` becomes `DeclaredObjectLockBusy`. Runs and sweeps wait the write bound plus 30 s
   (`DECLARED_OBJECT_LOCK_WAIT_MARGIN_MS`); a run that cannot get the lock refuses the delivery
   `r2_object_busy`, and a sweep counts a failed delete and tries again next sweep. The in-memory store
   gives up without jumping the holder.
3. **The back-fill writes one audit row per tenant it filled.** `subject_access.erasure_period_backfill`,
   actor `system`, entity `SubjectErasureRetention`, entity id the run id, reason
   `maintenance:backfill_erasure_periods`, with `after = {runId, examined, filled, undetermined,
   changed, filledByYears}` — counts only, no request id, record id or person. It is written in the
   tenant's own transaction after the `UPDATE`s, so the periods and their record commit together; if it
   cannot be written that tenant's fills roll back and the report says `auditUnrecorded` (the run exits
   non-zero). It is anchored in the chain when `--audit-chain-config` or `AUDIT_CHAIN_SIGNING_KEY` is
   available, and a refused key refuses the run before it connects. A tenant with nothing to fill gets
   no row, and `--plan` writes none.
4. **A schedule row records which request set its current date.** `meta.subject_erasure_retentions`
   gains `retain_until_request_id` (TEXT, nullable, `^sar_[a-z0-9]{8,40}$`). `scheduleWithin` sets it
   on insert and, on conflict, moves it only when the new date is at least the old one — the
   `period_years` rule. The back-fill asks about `retain_until_request_id`, falling back to
   `request_id` for a row written before the column. Old rows are not back-filled: nothing records which
   request set their date.

Also fixed in passing: the deletion runner's boot line said every scheduled deletion would be refused
`declared_subsystem_unattested` whenever `object_storage=erases` was declared, even though the runner
passes the eraser and the pipeline attests object storage itself. It now leaves `object_storage` out
when a bucket is configured.

## Alternatives considered

- **Put the versioning block inside the signed tombstone content.**
  - **Pros:** the proof itself would say whether versions were removed.
  - **Cons:** it changes the signed bytes, which needs a new content tag (`content.v6`) and its
    coverage entry; every stored proof stays at its version.
  - **Why not:** the facts are evidence beside the proof, like the attestation's other fields. Signing
    them is a separate, versioned change.
- **Delete versions key by key with `DeleteObject?versionId=`.**
  - **Why not:** one request per version; `DeleteObjects` takes 1,000 and answers per version, which is
    what ADR-0647's sweep already uses.
- **Bound the lock with a statement timeout instead of `lock_timeout`.**
  - **Why not:** a statement timeout would also cut the `objectLive` read and the delivery write inside
    the lock; `lock_timeout` bounds only the wait.
- **Retry a timed-out write.**
  - **Why not:** the slot is claimed by one replica; retrying inside the claim extends the hold the
    bound exists to end. The next slot writes the key again.
- **Infer the request for old rows from the audit trail.**
  - **Why not:** a row reached by two erasures whose dates both match cannot be told apart, and a guess
    would decide a deletion date.

## Consequences

- **Positive:** an erasure in a versioned bucket now removes what it claims to remove and says so;
  a silent store no longer holds a report key's lock and a database connection for ever; the back-fill
  leaves a record; a re-scheduled row is attributable.
- **Negative:** the erasure needs `s3:ListBucketVersions`, `s3:DeleteObjectVersion` and
  `s3:GetBucketVersioning` on a versioned bucket; without them the `objects` stage refuses. A write that
  takes longer than 60 s is refused even if the store would have finished.
- **Neutral:** one more nullable column; one more audit operation.
- **Reversibility:** each part is local and can be reverted alone; the column is additive.

## Implementation notes

- `packages/files-s3`: `eraseAllVersionsUnderPrefix`, `putObject(…, {signal})`, `ListedVersion.isLatest`
  and `.size`.
- `packages/tenant-lifecycle`: `ObjectStorageVersioningEvidenceSchema` and the attestation refinement.
- `packages/tenant-lifecycle-pg`: `ObjectStorageErasure.versioning` (required) and the outcome rule.
- `apps/operate-server`: `object-storage-env.ts` (eraser, signal forwarding), `report-declared-store.ts`
  (`waitMs`, `DeclaredObjectLockBusy`), `report-declared-schedule.ts` (`putWithin`, the two bounds,
  the two refusals), `report-declared-ports.ts` (signal), `subject-erasure-retention-store.ts` and
  `subject-erasure-period-backfill.ts`, the runner boot line in `node.ts`.
- `packages/kernel`: the column. A fresh database gets it from the bootstrap; an existing one gets one
  planned `ADD COLUMN` with its CHECK (a CHECK on a column being added has no rows to validate).
- `deploy/README.md` describes the version-by-version erasure and its permissions, the two report-write
  bounds and their refusals, and the back-fill's audit row and attribution.

### Verification

Package tests: `files-s3` 37, `tenant-lifecycle` 593, `tenant-lifecycle-pg` 633, `kernel` 1,037,
`kernel-pg` 986, `testing` 840, `operate-server` 9,643 (full), all passing; typecheck clean for each.
The new tests use a fake S3 that models versions (`ListObjectVersions` with `IsLatest` and `Size`,
`DeleteObjects` with `VersionId`, delete markers from a plain delete, version promotion).

Live on PostgreSQL 16 in compose order (catalog applied, 1,175 statements; `app-role.sql`;
`document-indexes` 74 of 74; `eraser-role.sql`), the API as `crossengin_app` with the erasure as
`crossengin_eraser`, against a local path-style S3 stand-in that models versioning:

- A tenant whose prefix held a key with three versions and a key that had been deleted (one noncurrent
  version and a delete marker) was deleted through a submitted and four-eyes-verified request run by the
  deletion runner. All five versions and the marker were gone, another tenant's object was untouched,
  and the stored attestation read `outcome: erased`, `fileCount 1`, `objectStorageVersioning
  {bucketVersioning: enabled, versionsDeleted: 4, deleteMarkersDeleted: 1}`. `verify-chain` for the
  tenant: OK. The runner's false boot warning no longer printed.
- With versioning turned off, a second tenant's deletion attested `bucketVersioning: unversioned` with
  zero counts.
- As `crossengin_app`: a lock held by one transaction made a second `withObjectLock` with
  `waitMs: 1000` fail `DeclaredObjectLockBusy` after 1,011 ms; with the stand-in hanging every `PUT`,
  `putWithin` under the lock answered `timed_out` after 1,509 ms and the lock was free immediately
  after; with the stand-in answering, the same write answered `written`.
- As `crossengin_app`: three erasures scheduled one record (dates from requests A, B, C, B's latest);
  the row read `request_id sar_cccccccc`, `retain_until_request_id sar_bbbbbbbb`. The back-fill plan
  attributed the date to B's erasure; the apply filled 7 years and wrote one anchored audit row with
  counts only; a second apply filled nothing and wrote no row; `verify-chain`: OK.

Not verified: a real S3, R2 or MinIO bucket, and a full declared-report run over HTTP (no shipped pack
declares a report; the run's write path was exercised through its own functions as above).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should `objectStorageVersioning` be signed into the tombstone content (a new content tag)? | Owner | 2027-03-31 |
| The erasure empties only the configured bucket and prefix; objects under `OBJECT_STORAGE_PREVIOUS_BUCKETS` / `_KEY_PREFIXES` are not reached. | Owner | 2027-03-31 |
| A write the store accepted just before the abort can still land after `r2_put_timed_out`; it stays until that key is next written or swept. | Engineering | 2027-03-31 |
| The sweep's `remove` under the lock is not time-bounded, only the wait for the lock is. | Engineering | 2027-03-31 |
| The write bound (60 s) and the margin (30 s) have no CLI flag. | Engineering | 2027-06-30 |
| Version counts are per attempt: a retried erasure after a partial run reports only what the retry removed. | Engineering | 2027-06-30 |
| `eraseAllVersionsUnderPrefix` holds the list of removed versions in memory for one erasure. | Engineering | 2027-06-30 |
| Rows scheduled before `retain_until_request_id` stay attributed to `request_id`. | Owner | — |

## References

- AWS S3: `GetBucketVersioning`, `ListObjectVersions`, `DeleteObjects` with `VersionId`.
- PostgreSQL: `lock_timeout`, SQLSTATE `55P03`.
- ADR-0487, ADR-0647, ADR-0648, ADR-0638, ADR-0615, ADR-0329.
