# ADR-0647: Declared report deliveries — every version deleted, objects found where they were written, no delete of a key being written, a paged delivery list, a webhook retention of its own

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0637, ADR-0628, ADR-0582, ADR-0567, ADR-0574, ADR-0487 |

## Context

ADR-0637 made the declared-report sweep delete each expired stored object and left five open
questions. Each was a real gap:

1. **A versioned bucket kept every object the sweep deleted.** The sweep sent a plain `DELETE`. In a
   bucket with versioning enabled (or suspended) that adds a delete marker and leaves every earlier
   version in place, so the report's rows were gone from the bucket's listing and still stored.
2. **An object written under an earlier bucket or key prefix was never deleted, and its row was
   dropped.** The sweep compared a row's key with the current `OBJECT_STORAGE_KEY_PREFIX` only, and a
   row did not record its bucket at all. After either variable changed, the sweep counted the key as
   "outside the prefix" and dropped the row, so nothing pointed at the object any more.
3. **A sweep could delete an object a run had just written.** For a template whose key repeats from
   one slot to the next (no `{slot}`), the sweep judged the key's only rows expired and deleted the
   object; a run on another replica could write the same key a moment before, with its row not yet
   visible. That slot's copy was then gone until the next slot wrote it again.
4. **The console's list of earlier deliveries did not page.** The route returned at most its history
   limit and the page had no way to ask for older ones.
5. **Report webhook bodies had no retention of their own.** `--report-run-retention-days` also bounded
   them, so a deployment that wanted to keep the bodies longer for debugging, or shorter, could not.

## Decision

### Every version is deleted in a versioned bucket

`@crossengin/files-s3` gains four calls, signed with the same SigV4 code as the rest of the client:
`versioning()` (GetBucketVersioning), `listVersionsPage(prefix, marker)` (ListObjectVersions, versions
and delete markers in document order, with `key-marker` and `version-id-marker`), `deleteVersions`
(DeleteObjects with `VersionId`, at most 1000, with `Content-MD5`) and `deleteAllVersions(key)`, which
lists by prefix, keeps only entries whose key is exactly the key, stops at the first key past it, and
throws on a per-version error.

The storage port probes each bucket's versioning once an hour and caches the answer. `Enabled` and
`Suspended` both delete every version (a suspended bucket still holds the versions written while it was
enabled); an unversioned bucket keeps the plain delete. A failed probe is a failed delete: the row is
kept and the next sweep tries again. The log says how many deletes were version by version.

### An object is deleted where it was written, and only there

`meta.declared_report_deliveries` gains `object_bucket` (TEXT, a bucket-name CHECK, NULL on rows
written before this change). A storage delivery records the bucket it wrote to; every other row
records none. A row with no bucket is read as naming the configured bucket, which is where it was
written before buckets were recorded.

A delivery row is a tenant's row (a tenant-context session can edit it), so it is never trusted to say
where to delete. Two new environment variables say where else the deployment once wrote:
`OBJECT_STORAGE_PREVIOUS_BUCKETS` (comma-separated, same endpoint and credentials) and
`OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES` (comma-separated; `none` is a deployment that had no prefix).
The sweep deletes an object only when its bucket is the configured bucket or a declared earlier one,
its key starts with one of the tenant's own prefixes `<prefix>t_<tenant>/reports/` for the current or
an earlier prefix, and its key has no `.` or `..` segment. The store applies this test in SQL and the
sweep applies it again before each delete.

A row naming any other bucket, or a key outside every declared prefix, is **kept** and reported on
every sweep, with the variable that would let the sweep reach it. The store counts these separately,
so they never fill the 500-object batch the sweep works through. A deployment with no object storage
at all still drops the rows and reports the objects as left to the bucket's own lifecycle rule
(unchanged from ADR-0637).

### A key being written is never deleted

Both sides take a transaction-scoped Postgres advisory lock on the object,
`pg_advisory_xact_lock(hashtextextended(...))` keyed on canonical JSON of
`["crossengin.declared-object.v1", tenant, bucket, key]`.

- A run whose template has no `{slot}` holds the lock from its `put` until its row is recorded.
  `{date}` alone does not make a key unique (an hourly schedule writes it 24 times a day), so only
  `{slot}` exempts a template. A key with `{slot}` is unique to its slot, so it can never be an expired
  row's key and needs no lock.
- The sweep holds the lock from a fresh liveness check (does any unexpired delivered row name this
  bucket and key?) until its delete. So it either sees the run's row and skips, or deletes before the
  run writes, in which case the run's object survives.

The in-memory store uses a promise chain per key for the same order.

A key repeating across slots also left one kept row per slot: the row was not released because a
newer row named the same object. The sweep now drops an expired row whose object an unexpired row also
names. That row keeps the object in sight, and the sweep that finally deletes it deletes every version.

### The delivery list pages

`GET /v1/report-builder/declared/{id}/deliveries` takes `limit` (1 to 100, default 50) and `cursor`
and answers `{deliveries, nextCursor}`. The cursor is base64url JSON of the last row's
`(created_at, id)`, compared at millisecond precision because that is what a row reads back as, so no
row is shown twice or skipped. A cursor this route did not issue is 400 `cursor_unreadable`, a
non-integer limit 400 `limit_not_an_integer`; both are declared on the route. The list is still the
reader's own deliveries, so a cursor discloses nothing. The console page has a "Show older deliveries"
button that appends the next page, in English and Arabic.

### Report webhook bodies have their own retention

`--report-webhook-retention-days <n>` (2 to 3650) sets how long a `report.delivered` event body is
kept. Unset, the behaviour is unchanged: the longer of `--report-run-retention-days` and the slot's
minimum keep. It needs `--report-schedules` and `--integrations`, and it may not exceed
`--integrations-retention-days`, because the integrations log sweep would delete the event first. The
boot line names both figures.

## Consequences

- `deploy/docker-compose.yml` forwards the two new variables; `deploy/.env.example` and
  `deploy/README.md` describe them. The README now says the sweep needs `s3:GetBucketVersioning`,
  `s3:ListBucketVersions` and `s3:DeleteObjectVersion` on a versioned bucket.
- The new column is a nullable `ADD COLUMN` with a CHECK on a column the plan is adding, so an
  existing deployment's `apply` plans it with no manual SQL.
- A run of a template with no `{slot}` holds a database connection while it uploads the object.

## Alternatives considered

- **Delete wherever the row says.** Refused: a tenant-context session can edit its own delivery rows,
  so a row naming another tenant's prefix or another bucket would turn the sweep into a delete
  primitive. Earlier locations are declared by the deployment.
- **Refuse templates with no `{slot}`.** Refused: a fixed key such as `latest/{reportId}` is a
  legitimate "always the newest copy" use, and refusing it would break declarations that work today.
- **Append a slot suffix to every key.** Refused for the same reason: it changes the key a consumer
  reads.
- **A per-key claim table.** The advisory lock gives the same order with no new table and is released
  by Postgres if the process dies.

## Verification

- `@crossengin/files-s3`: 34 tests, including an independent SigV4 recomputation (written separately
  from the client's signer) checked against the versioning, version-listing, DeleteObjects, list and
  delete requests, in path-style and virtual-host addressing, and a fake versioned bucket.
- `kernel` 1037, `kernel-pg` 973, `testing` 840 tests pass with the new column; no count pin moved.
- `operate-server`: the full suite (331 files, 9496 tests) passed after the main change; after the
  later sweep change and formatting, the eight affected files (555 tests) were rerun and pass. The race
  test fails with the lock removed and passes with it.
- `operate-web`: `tsc --noEmit` clean, 5954 tests pass.
- Live, on PostgreSQL 16 in compose order (`crossengin-pg apply` 1175 statements, then the app role,
  `document-indexes`, the eraser role), with the API connecting as `crossengin_app` (not a superuser,
  no BYPASSRLS). MinIO was not available, so object storage was a small Python stand-in written for
  this check. It verifies each request's SigV4 signature independently, keeps versions for a bucket
  marked versioned, and answers GetBucketVersioning, ListObjectVersions, DeleteObjects with VersionId,
  PUT and DELETE. Every request it received had a valid signature.
  - A declared report every minute with a storage destination `latest/{reportId}` stored its CSV each
    slot under the lock, and each row recorded `object_bucket = live-reports`.
  - After the rows expired (one set to NULL bucket to stand for an older row), the sweep logged one
    object deleted in a versioned bucket. The stand-in saw the versioning probe, the version listing
    and one DeleteObjects; every earlier version was gone, and the next slot's object was intact.
  - A row in an undeclared bucket (`old-reports`) and a row under an undeclared prefix (`oldprefix/`)
    were kept and reported ("1 in a bucket this deployment does not declare", "1 outside every key
    prefix"), and their objects were untouched. With `OBJECT_STORAGE_PREVIOUS_BUCKETS=old-reports` and
    `OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES=oldprefix/` set, the next sweep deleted both objects (a plain
    delete in the unversioned bucket, every version in the versioned one) and both rows.
  - The delivery list as the recipient paged one row at a time to `nextCursor: null`; another person
    in the same company saw an empty list; `?cursor=garbage` and `?limit=abc` were 400 with their codes.
  - Booting with `--report-webhook-retention-days 9` printed the separate figure.
  - The superseded-row deletion was run as `crossengin_app` under the tenant's context: an expired row
    whose key a live row also names was deleted with nothing released, and the live row kept.
- Not verified: a real S3, R2 or MinIO bucket, and two real replicas racing (the race is covered by a
  unit test that interleaves a run and a sweep on one key).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The Article 17 erasure empties a tenant's prefix with a plain delete, so in a versioned bucket it leaves every version; it should use the same version-by-version delete. | engineering | 2027-03-31 |
| A key that repeats across slots keeps every version it was ever written as until its last row expires; a bucket lifecycle rule for non-current versions is the operator's only bound meanwhile. | engineering | 2027-03-31 |
| The versioning answer is cached for an hour, so a bucket switched to versioning inside that hour gets plain deletes until the cache lapses. | engineering | 2027-03-31 |
| A row written before this change, with no bucket, is read as naming the configured bucket; if the bucket changed before the upgrade, such a row is taken to be in the wrong place. Naming the old bucket in `OBJECT_STORAGE_PREVIOUS_BUCKETS` does not help, because the row is attributed to the current one. | engineering | 2027-03-31 |
| The run's lock is held across the object upload with no timeout of its own, so a slow store holds one database connection per such delivery. | engineering | 2027-03-31 |
| Earlier buckets must share the current endpoint and credentials; a move between providers cannot be declared. | engineering | 2027-03-31 |
| A kept row in an undeclared bucket or prefix is reported on every sweep and never goes until the location is declared; there is no way to tell the sweep to forget it. | engineering | 2027-03-31 |

## References

- ADR-0637 (the sweep and the five open questions this closes), ADR-0628 (declared schedules and
  stored deliveries), ADR-0582 (saved-report deliveries), ADR-0567 and ADR-0574 (outbound webhooks and
  their retention), ADR-0487 (object storage).
