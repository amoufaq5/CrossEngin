# ADR-0596: The off-host copy streams, and the upgrade test seeds every table it can

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | — |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0301, ADR-0352, ADR-0363, ADR-0581, ADR-0588 |

## Context

ADR-0588 left two things for later.

**The encrypted copy was written to disk.** With `BACKUP_ENCRYPTION_RECIPIENT` set, `offsite.sh` ran
`age -r … -o <scratch>/<dump>.age <dump>` into the backup volume and then uploaded that file, cutting
multipart parts out of it with `dd` into another file beside it. So every upload needed the space of
a second copy of the database on the disk the copy exists to protect, and a crash left an encrypted
copy (and possibly a plaintext part, for an unencrypted upload) there until the next run's scratch
directory replaced it. ADR-0588 listed it as its first open question.

**The upgrade test seeded five tables.** `deploy/migration-upgrade-seed.sql` fills tenants, users,
memberships, document-store records and audit rows by hand. The reconciler plans differently on a
populated table (ADR-0363), so every other table — 166 of the base catalog's 171 — went through the
upgrade empty, which is the easy case. ADR-0588 rejected a generic seeder as "hundreds of lines of
type and constraint handling that go stale with every table".

## Decision

**1. The upload streams.** The dump is read from the disk once; with encryption on, through `age`
whose output goes into a pipe (`exec 3< <(age -r … "$dump")`), never a file. Parts are read from that
stream one at a time with `dd iflag=fullblock` (which never reads past its count, so nothing meant for
the next part is consumed) and sent as soon as each is read:

- the first part is read before deciding: a stream that ended inside it is one `PUT`; one that filled
  it becomes a multipart upload, continued until a short or empty read — so the stream's length never
  needs knowing in advance;
- the one part in flight is held in a **memory filesystem**, `BACKUP_S3_BUFFER_DIR`
  (`/run/crossengin-offsite`, a tmpfs the compose service mounts, sized by
  `BACKUP_OFFSITE_BUFFER_SIZE`, 96m). `check` and `upload` **refuse** a directory that is not tmpfs or
  ramfs, or that cannot hold one part plus a mebibyte; there is no fallback to disk, because a
  fallback would make "nothing is written to disk" a sometimes-property;
- the encryption's exit status is read after the stream ends and **before** anything is made
  visible: an `age` that failed late leaves a single `PUT` unsent and a multipart upload aborted,
  never a well-formed object holding a truncated ciphertext;
- if the upload stops early, the `age` process is killed and waited for, and the scratch directory
  removed.

The memory cost is one part (64 MiB by default), and the disk cost is nothing beyond the verified
dump that already exists. A part has to be buffered at all because SigV4 over the real payload hash
and `Content-MD5` both need the part's digest before its first byte is sent, and S3 accepts no body
of unknown length on a plain SigV4 request (chunked transfer is refused; only its own
`STREAMING-AWS4-HMAC-SHA256-PAYLOAD` signing allows it).

**What the object records changes for an encrypted copy, because its digest is not known in time.**
The metadata is fixed when the upload starts, and the ciphertext's SHA-256 is known only after its
last byte. So:

- a plain copy still records `x-amz-meta-crossengin-sha256`, the dump's digest, which is the object's
  own (computed from the dump on disk before the upload starts);
- an encrypted copy records `x-amz-meta-crossengin-plaintext-sha256` (what decrypting it must give
  back) and `x-amz-meta-crossengin-part-bytes` (so the multipart ETag can be recomputed);
- after the upload, `verify_stored` checks the size, that the digest metadata was stored as written,
  the ETag where it is an MD5 (single or composite), and the composite checksum in sha256 mode —
  as before. The metadata digest was never a check of the stored body (it is the value the script
  sent, echoed back); the body is checked by `Content-MD5` on every request and by the ETag;
- `fetch` checks a plain copy (and an encrypted one written before this change) against the object's
  own digest as before. For a streamed encrypted copy it recomputes the ETag from the download (where
  the store's ETag is an MD5), writes the plaintext digest to `<dest>.plaintext-sha256`, and the
  documented restore runs `sha256sum -c` on the decrypted dump. age's own authentication refuses any
  altered ciphertext, so on a store whose ETags are not MD5s (Oracle) the restore is still checked
  end to end.

`header_value` also stopped ending the script under `pipefail` when a header was absent, which no
object had exercised before (every copy carried `crossengin-sha256`).

**2. The upgrade test seeds every catalogued table it can.** `deploy/migration-upgrade-seed.mjs`
runs after the base ref's `apply` and the hand-written seed, against the database the base catalog
just built. It reads `pg_catalog`, not either tree's `META_TABLES`, so it fits any base:

- tables in foreign-key order (a parent before its children, which is the order `META_TABLES`
  declares them in), `tenants` as early as it can go;
- `tenant_id` is the seed tenant, and on a table under row-level security the insert runs with
  `app.current_tenant_id` set to it;
- a foreign key takes a parent row's key (the seed tenant's where the parent has a tenant);
- a column with a default takes its evaluated value; a NOT NULL column with none takes the first
  candidate that Postgres accepts for its type (`pg_input_is_valid`). Candidates come from the type
  and from the column's CHECK expressions — their quoted literals, their numbers, a sample of each
  regular expression;
- a CHECK the row breaks is **solved**, not guessed: its columns are varied over their candidates and
  Postgres evaluates the expression over every combination in one query (`coalesce(expr, true)` over
  a `VALUES` list, ADR-0352's way of asking rather than parsing), falling back to one combination at a
  time when the expression raises for some (`jsonb_array_length` over an object);
- a table it cannot fill is **skipped with its reason**, printed, and the test goes on.

Before the current `apply` it records each table's row count, a digest of its rows and one digest per
column; afterwards every table must hold the same rows. The comparison is over the columns that exist
with the same type on both sides, so a column the upgrade adds is not a change; where a column was
renamed or retyped, the other columns are compared one by one. This replaces the old check, which
counted tenants and document-store records only.

## Alternatives considered

- **Encrypt to a private tmpfs, then upload the file as before.**
  - **Pros:** the smallest change; the ciphertext digest is known before the upload, so the metadata
    stays as it was.
  - **Cons:** memory for the whole encrypted dump. A dump is gigabytes; a tmpfs that size counts
    against the container's memory limit (512m).
  - **Why not:** it moves the cost from disk to memory rather than removing it.
- **Stream the body with `curl -T -` and `UNSIGNED-PAYLOAD`.**
  - **Why not:** curl sends a body of unknown length chunked, which S3 refuses on a plain SigV4
    request, and an unsigned payload gives up the signed body hash and `Content-MD5` the store checks.
    S3's own streaming signature (`aws-chunked`) is a second signing scheme to implement by hand for
    one process, and not every S3-compatible store accepts it.
- **Upload a sidecar object holding the ciphertext digest, or copy the object onto itself with the
  digest as new metadata.**
  - **Why not:** a sidecar has to be listed, kept and pruned with its backup, and a self-copy is
    limited to 5 GB on S3 and not offered uniformly by compatible stores. The plaintext digest plus
    age's authenticated decryption already checks a restore end to end.
- **Fall back to the backup volume when no tmpfs is mounted.**
  - **Why not:** the guarantee would hold only when the mount happened to be there. An operator
    running the script elsewhere points `BACKUP_S3_BUFFER_DIR` at a tmpfs (`/dev/shm` will do).
- **Seed from `META_TABLES` instead of the live catalog.**
  - **Why not:** the seed has to fit the base catalog, which is the base tree's `META_TABLES`, not
    this one's; the database already is that catalog, applied, with its real types and constraints.
- **Keep the five hand-written tables (ADR-0588's choice).**
  - **Why not:** see below — the wider seed found a real upgrade gap on its first run.

## Consequences

- **Positive:** an upload needs no disk beyond the dump and leaves nothing behind on a crash; an
  encrypted copy no longer costs a second copy of the database on the protected disk. Every
  catalogued table now meets the upgrade populated.
- **Found by the wider seed, on its first run:** upgrading from `4935fc0e` (before ADR-0581) with a
  row in `meta.tenant_saml_providers` leaves ADR-0581's two table CHECKs unapplied —
  `constraint_widening_unproven`, because the reconciler does not plan a new table constraint on a
  populated table it cannot prove a widening (ADR-0363), even though every row satisfies it. That is
  any deployment where a company had configured SAML. `deploy/README.md` gains *Upgrading to SAML
  encrypted assertions and Single Logout (ADR-0581) with a provider configured* with the SQL, and
  `deploy/migration-upgrade-allowed.txt` names both. From any base after ADR-0581 neither appears.
- **Negative:** the backup service holds one part in memory during an upload; raising
  `BACKUP_S3_PART_SIZE_MB` needs `BACKUP_OFFSITE_BUFFER_SIZE` raised with it, which `check` says. A
  streamed encrypted copy can no longer be checked against a ciphertext digest from the bucket; it is
  checked by ETag where that is an MD5 and by its plaintext digest after decryption. The upgrade job
  takes about 5 s longer (measured 3.7 s seed, 0.6 s snapshot, 0.5 s compare; `CI_MEASURED_STEP_SECONDS`
  521 s, from 516).
- **Neutral:** copies uploaded before this change still restore exactly as before.

## Implementation notes

Verified against a local S3 stand-in (the one ADR-0588 used, extended to refuse chunked transfer, a
`PUT` with no `Content-Length`, parts out of order and a non-final part under 5 MiB), with
`BACKUP_S3_PART_SIZE_MB=5` and the buffer on `/dev/shm`:

- plain uploads of 300 KB (one `PUT`), exactly 5 MiB (a one-part multipart upload), exactly 10 MiB
  (two parts and an empty third read) and 13.9 MB (three parts); encrypted uploads of 300 KB and
  13.9 MB in md5 and in sha256 mode. All verified by `HEAD`;
- `strace -f` over the four encrypted uploads: no file was opened for writing anywhere but the tmpfs
  scratch directory (`part`, `headers`, `body`, `request-headers`, `complete.xml`, `keys`), and the
  directory was empty afterwards; the backup volume was untouched;
- `fetch latest` of the 13.9 MB encrypted copy: ETag verified, `age -d` → `sha256sum -c` on the
  written plaintext digest → OK, and byte-identical to the dump; the same for the 300 KB copy; a plain
  10 MiB copy fetched digest-verified and identical;
- faults: a 500 on part 2 fails the run and aborts the upload, nothing listed; an `age` that stops
  after 7,000,000 bytes and exits 1 — two parts sent, then the upload aborted and "encryption with age
  failed", nothing listed — and the same on a small file (no `PUT` sent); a lied ETag fails
  verification and the copy is deleted; a byte flipped in the stored object makes `fetch` refuse it by
  ETag; SIGTERM mid-upload leaves no `age` process and an empty buffer directory; a buffer on ext4,
  a missing one, and a 4 MiB tmpfs for 5 MiB parts are each refused at `check` with exit 2;
- 60 samples of `ps -eo args` during an encrypted upload found neither the secret nor a signature.

The upgrade test was run locally against PostgreSQL 16 on a server of its own
(`MIGRATION_USE_PGENV=1`), base `4935fc0e`, current this branch (whose catalog is `02448069`'s): the
seeder filled **all 171 of the base catalog's tables** (166 by the generic pass, 5 by the hand-written
seed; with the hand-written seed left out, the generic pass fills all 171 on its own), 0 skipped, in
about 3 s. The upgrade then executed 44 statements and stopped at the two SAML CHECKs above; after
adding them to the allowed list it converges and the compare reports every row of all 171 tables
intact. Applying the two statements by hand and re-planning gives 0 statements and 0 unreconciled.
The old script, run the same way, passes — it never puts a row in that table. Against this
branch's own catalog (178 tables, applied fresh) the seeder fills all 178, 0 skipped, and a re-plan
over the seeded database is empty. Mutations against the
compare: an edited row, a deleted row, and an edited value in another column of a table with a renamed
column each fail it by name; an added column and a rename alone do not.

Not verified: the Docker image (no Docker here) — in particular that the compose `tmpfs:` entry with
interpolated path and size mounts as written, and that its default mode lets uid 999 create the
scratch directory — and any real S3 provider.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should the reconciler plan a new table CHECK whose referenced columns the same plan adds (their only values are the defaults the guard counts), so ADR-0581's shape needs no manual SQL? | CrossEngin engineering | 2027-03-31 |
| A `BACKUP_S3_STORAGE_CLASS` for cold tiers (from ADR-0588) | CrossEngin engineering | 2027-03-31 |
| Should the upgrade test also seed tenant-schema tables on `--store pg-columns`, and a second tenant? | CrossEngin engineering | 2027-03-31 |
| Verify the streamed upload against AWS S3, R2, Oracle and B2 for real | CrossEngin engineering | 2027-01-31 |

## References

- AWS Signature Version 4; S3 `UploadPart`, `CompleteMultipartUpload`; GNU coreutils `dd`
  (`iflag=fullblock`).
- ADR-0352 (asking Postgres to evaluate a CHECK), ADR-0363 (populated-table planning),
  ADR-0581 (SAML encrypted assertions), ADR-0588 (the off-host copy and the upgrade test).
