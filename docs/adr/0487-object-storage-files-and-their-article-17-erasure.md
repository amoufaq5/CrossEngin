# ADR-0487: Object storage — uploaded files, the `file` field, and their Article 17 erasure

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-12 |
| **Authors** | CrossEngin |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0301, ADR-0313, ADR-0317, ADR-0319, ADR-0328, ADR-0333, ADR-0335, ADR-0338, ADR-0414, ADR-0453 |

## Context

Register P1.5: no object storage anywhere, so no tenant could attach a document to anything.
Measured before designing, against `c1ad64e`:

- `@crossengin/files` was path builders and schemas; no S3, GCS, Azure or MinIO client in any
  `package.json`, no upload route among `operate-server`'s flags.
- `meta.files` was catalogued in Phase 1 and declared storeless (`pg-storeless-tables.ts`). Its
  shape had drifted from `FileRefSchema` in the way ADR-0300 found for `meta.feature_flags`:
  `checksum_sha256`, `retention_class` and `file_type_id` were `NOT NULL` with nothing able to supply
  them at upload time, `uploaded_by` was a `UUID` referencing `meta.users ON DELETE RESTRICT`
  (ADR-0335's actor-column class), and nothing recorded which entity and field a file was uploaded
  for, so a reference rule had nothing to compare against.
- `erp-core` declares exactly one `file` field (`Expense.receipt`, unclassified). Since ADR-0414 its
  value is JSONB on both stores and `checkType` accepted any JSON for it: a `file` field could hold
  anything and nothing could produce a value that meant "this uploaded file".
- The deletion pipeline performed two of the six `DELETION_SUBSYSTEMS`. `object_storage` had no
  attester, so a deployment had to declare it `absent` — false the moment a bucket exists — or
  `erases`, which refused every deletion.
- AWS SigV4 lived inside `notification-providers/src/email-ses.ts`, header signing only; nothing in
  the workspace could presign a URL.

## Decision

### One S3-compatible client, in its own impure package

`@crossengin/files-s3` (zero runtime dependencies beyond `@crossengin/crypto`, injectable `fetch`)
speaks the subset of the S3 API every provider this was written against serves — AWS S3, Cloudflare
R2, MinIO and Oracle Object Storage's S3 compatibility API: HeadObject (with
`x-amz-checksum-mode: ENABLED`), GetObject, DeleteObject, ListObjectsV2 and DeleteObjects (with the
`Content-MD5` the API requires), path-style or virtual-host addressing. `path` is the default because
it is the one style every one of them serves for every bucket name.

SigV4 moved to `@crossengin/crypto/aws-sigv4.ts` and gained query-string presigning
(`presignAwsV4`); SES now imports it, so there is one signer. It is pinned by five known-answer
vectors from the AWS S3 SigV4 documentation — GET with `Range`, PUT of `test$file.text`, GET
`?lifecycle`, a `ListObjectsV2` with `max-keys` and `prefix`, and the documented presigned GET, whose
exact query string is asserted.

### Configuration from the environment, refusing partial configuration by name

`OBJECT_STORAGE_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` (required
together), `_SESSION_TOKEN`, `_ADDRESSING`, `_KEY_PREFIX` — never on argv (ADR-0301). Absent is a
deployment shape and not an error. **Partial is refused at boot naming the missing variables**,
because a half-configured bucket would boot, report storage as working and fail on the first upload.
The `S3ObjectStore` constructor is the validation: an endpoint with a path or a non-http scheme, or a
malformed bucket name, is refused at boot. The boot line names the origin, bucket, style and region,
never a credential.

### The lifecycle, and the rule a `file` field enforces

`POST /v1/files` inserts a row `uploading` (the status is the statement's literal) and returns a
presigned `PUT` whose **content-length, content-type and, when declared, `x-amz-checksum-sha256` are
signed**, so the store refuses bytes of another length or digest. `POST /v1/files/{id}/complete`
HEADs the object, compares the size, compares the SHA-256 (the store's own when it keeps one,
otherwise computed from a GET, bounded by the size cap) and only then marks the row `available`.
Completing twice answers the same 200.

A `file` field's value is a file id (a lower-case uuid; `checkType` refuses anything else), and on
every create and update each id named must be **an available file of this tenant, uploaded for this
entity and field** — otherwise `422 file_reference_invalid`, with a per-id reason (`not_found`,
`not_available`, `uploaded_for_another_field`). A file of another tenant reads as `not_found`, so the
refusal cannot tell a caller another tenant's file exists. A deployment with no storage answers
`422 file_storage_unavailable` for any value. The OpenAPI request schema is `{type: string, format:
uuid}` with the lower-case pattern; the response schema stays untyped, because a value written
before this change may be any JSON.

Objects live under `<keyPrefix>t_<tenantId>/files/<yyyy>/<mm>/<fileId>`. **The tenant segment is the
credential's, never the caller's**, so one listing of `t_<tenantId>/` is the whole of a tenant's
objects. No route answers a storage key.

### Who may do what

No new grant. Uploading, completing and deleting need **write access to the field** (entity
`create` or `update` through `rbacCheck`, plus the field write mask); reading the row, listing and
issuing a download need **read access to the field** (entity `read` plus the classified-field
redaction). A file is bound to an (entity, field) pair, so the field's own grant already says who
may attach a document to it and who may see one, and a second role would be a second answer to that
question that could disagree. A list drops rows the caller cannot read and advances the cursor past
them (ADR-0345's rule).

A field classified `phi` or `regulated` takes **no upload** (`422 file_classification_unsupported`):
those are the classes ADR-0338 encrypts at rest under the tenant's key, and a file in the bucket is
under the provider's encryption alone, with no per-tenant key and nothing to destroy. The measured
population today is zero; the refusal costs nothing now and is the fail-closed answer later.

### Audit: record, then act — all four acts

Requesting an upload, completing it, issuing a download URL and deleting a file each write an
anchored `meta.audit_log` row **before** acting, and an act whose record cannot be written is
refused `503` (ADR-0313's rule for a privileged write). A presigned URL is a bearer capability that
leaves the platform: it cannot be revoked and nothing here sees it used, so the record of its issue
is the only trace there will ever be. The record carries the entity, field, content type, size and
whether a checksum was verified — **never the filename**, which is as likely as anything a tenant
types to name a person, while `meta.audit_log` is retained after the tenant's erasure (ADR-0330).

### Deleting a file

Refused `409 file_referenced` while a record of the owning entity names it, by a drained scan of that
entity alone (a file cannot be referenced from another); a scan the ceiling stops refuses
(`reference_scan_incomplete`) rather than guessing. The object is deleted first and then the row, so
a failure leaves a row still naming its object.

### Article 17: `object_storage` is a performed subsystem

`deleteTenantAtomically` takes an optional `objectStorage: ObjectStorageEraser`. Present, the
pipeline performs `object_storage` exactly as it performs the two database erasures: a caller's
attestation for it is refused, and the declaration must be `erases` — `operate-server` refuses to
boot when a bucket is configured and `--deletion-capabilities` says `absent` or `present_not_erased`,
and warns when it says `erases` with no bucket.

**Placement.** The eraser runs inside the deletion's transaction callback, **after** both database
erasures have run and passed every refusal they can raise, and **before** the proof is assembled. So
every refusal the erasures decide is decided before an object is touched (ADR-0319's "a returned
refusal means nothing was destroyed" stays true for every returned refusal). What can still fail
after it is the assembly and the store, and those throw.

**Irreversibility, stated rather than hidden.** This is the one step in the pipeline that is not
transactional. A failure after it rolls the database back with the objects already gone. A failure
*of* it is a new stage, `objects`, with one reason `object_erasure_failed`, thrown as a
`DeletionPipelineAborted` (so the database rolls back) and **retryable** in
`DELETION_REFUSAL_RETRYABILITY`: an erasure is idempotent, the request is still owed, and the detail
says some objects may already be gone. The count survives the retry: the figure is every
**available** file — `complete` checked that each had an object — read from `meta.files` rows that
the rollback restores, plus any object the attempt found that is not an available file's (an upload
put and never completed, or an object no row names), which is per attempt only. A retry after a
rollback therefore attests the same count of completed files.

The attestation is `nothing_to_erase` for a zero count, else `erased` with
`{objectStorageBuckets, fileCount, storageBytes}` — the existing `DeletionScope` fields, so the proof
version does not move (v4 signs it as it signs every scope).

**The eraser only reads.** Its first draft marked each batch's rows `deleting` on the serving
connection before deleting the batch, to make the count durable. That cannot work: the deletion's own
transaction has already deleted those rows and holds their row locks, so the `UPDATE` waits on that
transaction while that transaction waits on the eraser — a hang no deadlock detector sees, because one
side of it is the application. The rows-restored-by-rollback argument above is what made the mark
unnecessary. Pinned by a test asserting every statement the eraser issues is a `SELECT`, and by the
live run below, where the deletion ran on its own owner connection (ADR-0453) beside the serving
connection the eraser reads on.

What the erasure does not reach, said in `deploy/README.md`: bucket versioning, replication and the
provider's own backups keep copies this deletion does not touch.

### `meta.files` reconciled with its contract

`checksum_sha256`, `retention_class`, `file_type_id` → nullable; `uploaded_by` → `TEXT` with
`uuidShapeCheck`, the `meta.users` reference dropped (ADR-0335's rule: an actor column is a record of
the past); `owner_entity` and `owner_field` added, `NOT NULL` with `char_length >= 1`. `FileRefSchema`
moved with it (`ownerEntity`/`ownerField` required; an `available` file need not have been scanned,
because no scanner exists; `uploading → available` is an edge). No new table — **META delta 0**.
`pg-storeless-tables.ts` drops its `meta.files` declaration (overtaken), and `meta.users`' reference
count moves 96 → 95.

## Alternatives considered

- **Proxy the bytes through the API instead of presigning.** Refused: it puts every upload through
  `--max-request-body` (10 MiB default) and the Node event loop, and makes a large upload a
  denial-of-service lever on the serving process. Presigning keeps the bytes off the API and costs
  one HEAD to complete.
- **A dedicated file role (`--file-role`).** Refused: a file belongs to a field, the field's grant
  already answers who may attach and who may read, and two answers to one question can disagree —
  the ADR-0339 shape.
- **Mark rows `deleting` during erasure for a durable count.** Built, then refused on the hang above.
- **Erase objects before the database erasures.** Refused: the shared-table erasure can still return
  a refusal after its probe, and returning a refusal after objects are gone breaks "a returned
  refusal means nothing was destroyed".
- **Erase objects after the commit, out of band.** Refused: the signed proof would then be assembled
  before the objects it attests are gone — a claim the proof makes before it is true, which is
  ADR-0317's defect in time rather than in scope.
- **A seventh deletion subsystem or a new proof tag.** Unnecessary: `object_storage` is already one
  of the six and `DeletionScope` already has the fields.
- **Multipart upload.** Not built: a single PUT reaches 5 GiB, `--file-max-bytes` is capped there and
  defaults to 25 MiB, which is what an ERP attachment is.

## Verified live

PostgreSQL 16 on port 55433, catalog applied by `crossengin apply --confirm` (994 statements), the
API connecting as the non-owner `crossengin_app` (confined on all 115 policied tables), the Article 17
deletion on its own owner connection (`DELETION_PGUSER`), against a **fake S3 server written for this
run and not shipped** that independently re-implements SigV4 verification (header-signed and
presigned, with node:crypto only), signed-header and expiry checks, `Content-MD5` on DeleteObjects,
and `content-length`/checksum checks on PUT.

- Request upload → 201 with a presigned PUT signing `content-length;content-type;host;x-amz-checksum-sha256`.
- Referencing the file from `Expense.receipt` before completion → **422** `not_available`.
- The presigned PUT with one signature character flipped → **403** from the fake
  (`signature_mismatch`); a PUT of different bytes on the real URL → **403** (the signed length).
- The real PUT → 200; `complete` → 200 `available`; `POST /v1/expenses` naming it → **201**.
- Download URL → the bytes fetched are byte-identical to the upload, served with
  `content-disposition: attachment; filename*=UTF-8''receipt.pdf`.
- Deleting the referenced file → **409** `file_referenced`.
- Tenant B naming A's file id → **422** `not_found`; B `GET /v1/files/{A's id}` → **404**.
- Tenant A's Article 17 deletion (submitted, verified by a second principal, executed by a third) →
  200, tombstone v4 with the attestation
  `{"subsystem":"object_storage","outcome":"erased","scope":{"fileCount":2,"storageBytes":70,"objectStorageBuckets":["crossengin-files"]}}`
  — one completed file plus one uploaded-and-never-completed object. A's prefix held 2 objects before
  and **0** after; **B's object survived**; A's `meta.files` rows are gone and B's remain. The fake
  logged a ListObjectsV2 and a DeleteObjects with a correct `Content-MD5`, all signatures verified.
- Controls: the server started with the wrong secret → the fake refused its HEAD (`signature_mismatch`)
  and `complete` answered **502** `object_store_unavailable` naming no URL; `object_storage=absent`
  with a bucket configured → boot refused by name; a partial configuration → boot refused naming the
  four missing variables; no storage configured → a `receipt` value answers **422**
  `file_storage_unavailable` while an expense without one is 201, and `/v1/files` is 404.
- Migration from the previous catalog (a database built by the pre-change `crossengin apply`):
  `apply --plan` planned the eight `meta.files` steps (two `add_column`, the foreign-key drop, three
  `drop_column_not_null`, the guarded `uploaded_by` type change); the `uploaded_by` CHECK was planned
  on the next pass, as ADR-0331 says a CHECK on a column the same pass retypes must be; the third plan
  was empty for `meta.files`. Every existing deployment's `meta.files` is empty (nothing wrote it), so
  no step meets data.

Offline: `crypto` 396, `notification-providers` 621, `files` 59, `files-s3` 24, `kernel` 986,
`operate-runtime` 1951, `tenant-lifecycle-pg` 599, `operate-server` 6911, `testing` 829 — all passing,
all typechecked.

## Open questions

1. **The console has no upload control.** A `file` field on a form is a text box taking a file id;
   the API is complete and the UI is not. `deploy/README.md` says so in the console's non-capability
   list.
2. **Reference check against concurrent delete.** The 422 check reads the file outside the record
   write's transaction, so a delete landing between the check and the write leaves a record naming a
   removed file; the reverse race is closed by the 409 scan. A `FOR SHARE` on the `meta.files` row
   inside the write transaction would close it, at the cost of a cross-store lock.
3. **An uploaded-but-never-completed object is never swept.** Its row sits `uploading` and its
   object in the bucket until the tenant is erased. A sweep (rows older than the URL TTL, HEAD then
   delete) is a scheduler of its own.
4. **No malware scan.** `scanning`/`quarantined` exist in the contract and nothing produces them; an
   `available` file has not been scanned, which the contract now says rather than requiring a
   `scannedAt` nothing could supply.
5. **Bucket versioning and provider backups** keep copies the erasure does not reach. The README
   says to disable versioning or expire noncurrent versions; nothing checks the bucket's
   configuration (a `GetBucketVersioning` probe at boot would).
6. **`--store pg-columns` was not exercised live** here; its `file` column is JSONB since ADR-0414
   and holds the id as a JSON string.
7. **A digest computed by GET** is bounded by `--file-max-bytes` but is a full read of the object;
   a store keeping a SHA-256 (all four providers do when the PUT carries one) avoids it.
