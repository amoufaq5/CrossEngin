#!/bin/bash
# Verifies the backup service's off-host copy against the bucket it is configured for (ADR-0609):
# the streamed single and multipart uploads, plain and encrypted, each read back with `fetch` and
# compared byte for byte with what was sent. Run it once against a new provider, a new bucket or a
# new key before trusting the copy with a real dump.
#
# It drives crossengin-offsite itself (the same script the backup service runs), so what it checks
# is the code path a real backup takes, against the store's own answers. It uploads test files of
# random bytes, never a dump of the database:
#
#   single     smaller than one part             one PUT
#   one-part   exactly one part                  CreateMultipartUpload, one part, an empty read
#   multipart  two and a half parts               three parts, the last one short
#
# each plain and encrypted with age (to a key pair made for the run, in the memory buffer, and
# deleted with it), in the configured BACKUP_S3_CHECKSUM mode — and with --both-checksums in md5 and
# sha256 — and in BACKUP_S3_STORAGE_CLASS when that is set. Every object goes under a fresh
# sub-prefix of BACKUP_S3_PREFIX that nothing else writes (`<prefix>verify-<UTC time>-<random>/`), so
# the retention the upload runs can only see the run's own objects; each is removed when it has been
# checked, and the run says so if one could not be.
#
# Usage (inside the backup image, which has curl, openssl and age; from deploy/):
#   docker compose run --rm --no-deps --entrypoint crossengin-offsite-verify backup [--dry-run] [--both-checksums]
# or from a checkout, with BACKUP_S3_* in the environment and a tmpfs for the buffer:
#   BACKUP_S3_BUFFER_DIR=/dev/shm OFFSITE=deploy/postgres/backup/offsite.sh bash deploy/postgres/backup/verify-remote.sh
#
# --dry-run validates the configuration with `crossengin-offsite check` and prints what would run,
# making no request to the store. The part size is VERIFY_PART_SIZE_MB (5, S3's floor), so the run
# moves about 30 MiB of test data per checksum mode; the files are written under VERIFY_WORK_DIR
# (/backups) and removed at the end. Exit 0 when every case passed, 1 when any failed, 2 on a usage
# or configuration error.
set -euo pipefail
umask 077

offsite="${OFFSITE:-crossengin-offsite}"
work_root="${VERIFY_WORK_DIR:-/backups}"
part_mb="${VERIFY_PART_SIZE_MB:-5}"
dry_run=0
both=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    --both-checksums) both=1 ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    *) echo "verify-remote: unknown argument: $arg" >&2; exit 2 ;;
  esac
done
case "$part_mb" in ''|*[!0-9]*) echo "verify-remote: VERIFY_PART_SIZE_MB must be a whole number" >&2; exit 2 ;; esac
if [ "$part_mb" -lt 5 ] || [ "$part_mb" -gt 64 ]; then
  echo "verify-remote: VERIFY_PART_SIZE_MB must be between 5 (S3's floor for a part) and 64" >&2
  exit 2
fi

say() { echo "[verify-remote] $*"; }

# The four required variables must be set: an unconfigured copy has nothing to verify.
for v in BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY; do
  if [ -z "${!v:-}" ]; then
    echo "verify-remote: $v is not set; set the off-host copy's variables first (deploy/README.md, The off-host copy)" >&2
    exit 2
  fi
done

base_prefix="${BACKUP_S3_PREFIX:-crossengin/}"
run_id="verify-$(date -u +%Y%m%dT%H%M%SZ)-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
sub_prefix="$base_prefix$run_id/"
modes=("${BACKUP_S3_CHECKSUM:-md5}")
if [ "$both" = 1 ]; then modes=(md5 sha256); fi

# Everything below runs with the sub-prefix, the small part size and a retention that keeps every
# test copy until it is removed by name.
export BACKUP_S3_PREFIX="$sub_prefix" BACKUP_S3_PART_SIZE_MB="$part_mb" BACKUP_S3_KEEP=1000
unset BACKUP_ENCRYPTION_RECIPIENT

"$offsite" check || { echo "verify-remote: the configuration was refused (above)" >&2; exit 2; }

part_bytes=$((part_mb * 1048576))
cases=(single one-part multipart)
size_of() {
  case "$1" in
    single) echo $((300 * 1024 + 7)) ;;
    one-part) echo "$part_bytes" ;;
    multipart) echo $((part_bytes * 2 + part_bytes / 2 + 13)) ;;
  esac
}

say "store ${BACKUP_S3_ENDPOINT} bucket ${BACKUP_S3_BUCKET}, test objects under '$sub_prefix'"
say "part size ${part_mb} MiB; checksum mode(s): ${modes[*]}; storage class: ${BACKUP_S3_STORAGE_CLASS:-bucket default}"
for mode in "${modes[@]}"; do
  for c in "${cases[@]}"; do
    say "  would upload and fetch: $c ($(size_of "$c") bytes) plain and age-encrypted, checksum $mode"
  done
done
if [ "$dry_run" = 1 ]; then
  say "dry run: the configuration was accepted and no request was made"
  exit 0
fi

buffer="${BACKUP_S3_BUFFER_DIR:-/run/crossengin-offsite}"
work="$(mktemp -d "$work_root/.verify-XXXXXX")"
keydir="$(mktemp -d "$buffer/.verify-key-XXXXXX")"
created=()
cleanup() {
  local status=$? k
  for k in "${created[@]+"${created[@]}"}"; do
    "$offsite" remove "$k" >/dev/null 2>&1 || echo "[verify-remote] could not remove $k; delete it by hand" >&2
  done
  rm -rf "$work" "$keydir"
  exit "$status"
}
trap cleanup EXIT

age-keygen -o "$keydir/key" 2>/dev/null
recipient="$(age-keygen -y "$keydir/key")"

failures=0
results=()
epoch="$(date -u +%s)"
n=0
run_case() {
  local mode="$1" c="$2" encrypt="$3"
  local stamp name src dest key size label
  n=$((n + 1))
  stamp="$(date -u -d "@$((epoch + n))" +%Y%m%dT%H%M%SZ)"
  name="crossengin-$stamp.dump"
  size="$(size_of "$c")"
  src="$work/$name"
  head -c "$size" /dev/urandom > "$src"
  label="$c $( [ "$encrypt" = 1 ] && echo encrypted || echo plain ) $mode"
  key="$sub_prefix$name"
  [ "$encrypt" = 1 ] && key="$key.age"
  local -a vars=(BACKUP_S3_CHECKSUM="$mode")
  [ "$encrypt" = 1 ] && vars+=(BACKUP_ENCRYPTION_RECIPIENT="$recipient")
  if ! env "${vars[@]}" "$offsite" upload "$src" > "$work/out" 2>&1; then
    sed 's/^/    /' "$work/out" >&2
    results+=("FAIL  $label: upload")
    failures=$((failures + 1))
    return 0
  fi
  created+=("$key")
  dest="$work/fetched-$n"
  if ! env BACKUP_S3_CHECKSUM="$mode" "$offsite" fetch "$key" "$dest" > "$work/out" 2>&1; then
    sed 's/^/    /' "$work/out" >&2
    results+=("FAIL  $label: fetch")
    failures=$((failures + 1))
    return 0
  fi
  local verdict
  if [ "$encrypt" = 1 ]; then
    # The restore procedure's own check: decrypt, then the plaintext digest the copy recorded.
    age -d -i "$keydir/key" -o "$dest.plain" "$dest"
    if [ "$(sha256sum "$dest.plain" | cut -d' ' -f1)" != "$(cat "$dest.plaintext-sha256")" ]; then
      verdict="decrypted copy does not match its recorded plaintext digest"
    elif ! cmp -s "$dest.plain" "$src"; then
      verdict="decrypted copy differs from what was sent"
    fi
  elif ! cmp -s "$dest" "$src"; then
    verdict="fetched copy differs from what was sent"
  fi
  if [ -n "${verdict:-}" ]; then
    results+=("FAIL  $label: $verdict")
    failures=$((failures + 1))
  else
    results+=("ok    $label ($size bytes; $(grep -o 'fetched .*' "$work/out" | sed 's/^fetched [^ ]* into [^ ]* //'))")
  fi
  rm -f "$src" "$dest" "$dest.plain" "$dest.plaintext-sha256"
  if "$offsite" remove "$key" >/dev/null 2>&1; then
    local i
    for i in "${!created[@]}"; do [ "${created[$i]}" = "$key" ] && unset 'created[i]'; done
  fi
}

for mode in "${modes[@]}"; do
  for c in "${cases[@]}"; do
    run_case "$mode" "$c" 0
    run_case "$mode" "$c" 1
  done
done

for r in "${results[@]}"; do say "$r"; done
if [ "$failures" -gt 0 ]; then
  say "$failures case(s) failed against ${BACKUP_S3_ENDPOINT}; do not rely on the off-host copy until they pass"
  exit 1
fi
say "every case passed: streamed single and multipart uploads, plain and encrypted, fetched back intact"
