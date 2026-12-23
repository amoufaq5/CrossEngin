# ADR-0588: An off-host copy of every backup, and a migration upgrade test

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | — |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0290, ADR-0301, ADR-0363, ADR-0382, ADR-0390, ADR-0438, ADR-0439, ADR-0487 |

## Context

ADR-0439 gave the compose stack a `backup` service: a custom-format dump on start and every day,
restored into a scratch database and compared with the source before it is kept, with a health
check that turns unhealthy on a failed run. ADR-0390 fixed the documented dump scripts. Every one of
those dumps sits in a Docker volume on the same disk as the database it backs up, so losing the VM
loses every backup. The README said so and offered two workarounds — a `BACKUP_DIR` that is itself a
mount of remote storage, or copying the newest file off-host on your own schedule — neither of which
the stack does, checks, or reports on.

Separately, `migrate` reconciles the live schema with the catalog the new binary carries rather than
replaying numbered files (ADR-0290), and every unit test of that planner runs against a fake
connection or a fresh database. Nothing checked the path an operator actually takes: a database that
holds the previous version's catalog, with rows in it, taken to the new one. The reconciler plans
differently on a populated table (ADR-0363), so an empty database tests the easy case only.

## Decision

**1. The backup service copies each verified dump to an S3-compatible bucket**, when
`BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID` and
`BACKUP_S3_SECRET_ACCESS_KEY` are set (AWS S3, Cloudflare R2, Oracle Object Storage's S3 API,
Backblaze B2). `deploy/postgres/backup/offsite.sh`, installed as `crossengin-offsite`:

- runs only after a dump has passed its restore check;
- optionally encrypts it with **age to a public key** (`BACKUP_ENCRYPTION_RECIPIENT`): the server
  holds only the public half, so neither the server nor anyone who takes it over can read a copy;
- uploads it in one `PUT` up to `BACKUP_S3_PART_SIZE_MB` (64) and as a multipart upload above it,
  every request signed with SigV4 over the real payload SHA-256 and carrying `Content-MD5`;
  `BACKUP_S3_CHECKSUM=sha256` adds `x-amz-checksum-sha256` (composite for multipart) for stores
  that keep it;
- verifies the stored object with a `HEAD`: size, the SHA-256 it records as object metadata, the
  ETag where the store's ETag is an MD5 (single and multipart forms both computed), and in sha256
  mode the stored checksum. A copy that does not match is **deleted** and the run fails;
- keeps the newest `BACKUP_S3_KEEP` (30) copies, deleting only keys of its own naming pattern
  under `BACKUP_S3_PREFIX`, paging through the listing;
- also serves `list` and `fetch <key|latest> <dest>` (size and digest checked) for the restore.

A failed upload fails the health check exactly as a failed restore does (`.last-failed`). The local
dump is kept, and **only the upload is retried** every `BACKUP_RETRY_SECONDS`: the runner uploads
the newest local dump unless it is the one recorded in `.offsite-uploaded`, and takes a fresh dump
only when one is due. Unset, the first log line says `off-host copy: not configured`; partly set,
the service refuses to start (exit 2) naming the missing variables. Credentials come only from the
environment, and nothing derived from them reaches a command line: HMAC is built from
`openssl dgst -sha256` over stdin, and curl takes the signed headers from a file.

The README documents the copy and a restore from the bucket; ORACLE.md gains step 13a for Oracle
Object Storage (customer secret keys, the `compat` endpoint, a bucket-scoped policy, keeping
`BACKUP_S3_CHECKSUM=md5` because Oracle's ETags are not MD5s).

**2. A migration upgrade test.** `deploy/ci-migration-upgrade.sh` builds the current CLI, checks out
the base ref in a git worktree, installs and builds its CLI, and in a throwaway cluster:

- applies the current catalog to an empty database and requires an empty re-plan;
- applies the base catalog with **the base ref's own `crossengin apply`**, seeds rows
  (`deploy/migration-upgrade-seed.sql`: tenants, users, memberships, document-store records, audit
  rows), runs the current `apply`, and requires the re-plan to hold no statement, no uncompared
  expression and no unreconciled difference that `deploy/migration-upgrade-allowed.txt` does not
  name; and the seeded rows must all still be there.

The base is the first argument, else `MIGRATION_BASE_REF`, else the pull request's target branch in
CI, else `HEAD^` (on a push to main, the previous main). It is a fourth CI job,
`migration-upgrade`, declared in `CI_PIPELINE` with a measured 516 s.

## Alternatives considered

- **Use `@crossengin/files-s3` from Node.**
  - **Pros:** one S3 client in the repository, already tested.
  - **Cons:** the backup runs in the Postgres image so pg_dump matches the server's major; that image
    has no Node, and adding a Node runtime for one client is far larger than everything else in it.
    A second container sharing the volume would split the dump and the upload across two health
    checks, and the requirement is that a failed upload fails the same one.
  - **Why not:** curl, openssl, ca-certificates and age are four small Debian packages; SigV4 is
    about forty lines, checked live against a stand-in that recomputes the signature.
- **`curl --aws-sigv4`.**
  - **Why not:** it decides the payload hash and the signed headers itself, and the checksum headers
    have to be signed and controlled; the hand-built signature also lets the key stay off argv.
- **`openssl enc` with a passphrase for encryption.**
  - **Why not:** symmetric, so the server must hold the key that decrypts every copy; the CLI's
    ciphers carry no authentication tag. age is authenticated, streams, and encrypts to a public key.
- **Re-dump on every retry after a failed upload** (the old loop's behaviour for a failed dump).
  - **Why not:** a bucket down for a day would write 144 copies of the database to the disk the
    copy exists to protect.
- **Seed every catalogued table generically.**
  - **Why not:** a per-table generated row is hundreds of lines of type and constraint handling and
    goes stale with every table; five long-stable tables exercise the populated-table paths and a
    base that predates them fails by name.
- **A `services: postgres` block in CI.**
  - **Why not:** the runner image ships Postgres server binaries, and a script that starts its own
    cluster is the same thing locally and in CI; the pipeline's claim of no services stays true.

## Consequences

- **Positive:** losing the VM no longer loses every backup; the copy is checked after it lands, and
  its absence or failure is visible in `docker compose ps` and the log. A catalog change that does
  not upgrade cleanly from the previous main fails CI before it merges, and an operator can rehearse
  their own jump with the same script.
- **Negative:** the Postgres image (used by `db` too) gains curl, openssl, ca-certificates and age.
  Encryption needs space for one more copy of the dump while it runs. The CI job builds the CLI's
  closure twice (about 4 minutes each on 4 vCPUs). The bucket key can delete copies: the docs ask
  for a bucket-scoped key and the store's versioning or object lock.
- **Neutral:** `.last-failed` is now cleared by the loop, not by the dump function, because a run is
  a dump and an upload.
- **Reversibility:** unset the four variables and nothing is uploaded; removing the CI job is a
  change to `CI_PIPELINE` and the workflow together.

## Implementation notes

Verified live on PostgreSQL 16.15 against a Python S3 stand-in that recomputes SigV4 (refusing a
bad signature with 403), checks `Content-MD5`, `x-amz-content-sha256` and `x-amz-checksum-sha256`
against the body, supports multipart (with an upload id holding `+`, `/` and `=`), pages listings
two keys at a time, and can be told to fail a `PUT`, a part, or lie about an ETag:

- a single `PUT` (437 KB) and a three-part multipart upload (13 MB, 5 MiB parts), each in md5 and
  sha256 modes, encrypted and not; both verified by `HEAD`;
- `fetch latest` → `age -d -i -` with the key on stdin → byte-identical to the local dump →
  `pg_restore --clean --if-exists --no-owner --exit-on-error` into a database that already had the
  extension → 30,000 rows read back;
- retention: three copies with `BACKUP_S3_KEEP=2` across a paginated listing removed exactly the
  oldest, and an unrelated object under the prefix was left;
- injected faults: a lied ETag fails verification and the copy is deleted; a 500 on `PUT` and on
  part 2 fail the run (the multipart upload aborted); a wrong secret is a 403 named in the log;
- the full `crossengin-backup` loop with the stand-in down: the dump is written, the upload fails,
  `.last-failed` is set; with the stand-in up the retry uploads **the same dump** without a new
  one, and `.last-failed` is cleared — the compose health-check expression then reads healthy;
- 200 samples of `ps -eo args` during an upload found neither the secret, its hex, `hexkey` nor a
  signature.

The upgrade test was run from `a8ac818a` (before ADR-0572 – ADR-0579): the fresh database executed
1,096 statements and the upgrade 39, both converging with nothing unreconciled. With an extra index
added by the seed as a mutation, the test failed naming
`index_removed tenants mutation_probe_idx`. Timing: 478 s to the first judgement on a cold run
(both builds), 38 s for the database half with both trees built; base install 12 s, base build
223 s.

Not verified: the Docker image build (no Docker in the environment where this was written), and any
real provider — in particular whether Oracle and B2 accept `x-amz-checksum-*` headers they ignore,
which is why md5 is the default.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Stream encryption into the multipart upload instead of writing a full encrypted copy first? | CrossEngin engineering | 2027-03-31 |
| A `BACKUP_S3_STORAGE_CLASS` for cold tiers (Glacier, Oracle Archive), which change restore latency | CrossEngin engineering | 2027-03-31 |
| Should the upgrade test also seed tenant-schema tables on `--store pg-columns`? | CrossEngin engineering | 2027-03-31 |
| Verify the copy against AWS S3, R2, Oracle and B2 for real, and record each store's ETag behaviour | CrossEngin engineering | 2027-01-31 |

## References

- AWS Signature Version 4; S3 `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`,
  `ListObjectsV2`, additional checksums.
- RFC 2104 (HMAC); age, https://age-encryption.org.
- Oracle Cloud Infrastructure, Amazon S3 Compatibility API.
- ADR-0290 (reconciliation), ADR-0301 (credentials not on argv), ADR-0363 (populated-table planning),
  ADR-0382 (CI), ADR-0390 (dump scripts), ADR-0439 (backup service).
