#!/bin/bash
# The backup service's off-host copy (ADR-0588): every verified dump uploaded to an S3-compatible
# bucket, checked once it is there, and the bucket held to a retention count.
#
# Why this is shell over curl and openssl rather than the workspace's own S3 client
# (`@crossengin/files-s3`): this runs inside the Postgres image, so pg_dump matches the server's
# major exactly, and that image has no Node. Putting Node in it to reach one client would add a
# runtime ten times the size of everything below; curl, openssl and age are three small Debian
# packages. The cost is that SigV4 is signed here by hand — about forty lines, against AWS's
# documented algorithm, and checked live against a stand-in that recomputes the signature.
#
# Everything comes from the environment (BACKUP_S3_*), never argv, because argv is readable by
# anyone who can run `ps` (ADR-0301). Nothing set means nothing uploaded, and `check` says so; some
# set and not all is a refusal, because a half-configured copy is a copy that silently never ran.
#
# The upload STREAMS (ADR-0596): the dump is read from disk once, through age when encryption is
# on, and cut into parts as it is read. No encrypted copy of the dump is ever written anywhere, and
# no part of either form is written to disk: the one part in flight sits in a memory filesystem
# (BACKUP_S3_BUFFER_DIR, a tmpfs the compose service mounts), because SigV4 over the real payload
# hash and Content-MD5 both need a part's digest before its first byte is sent, and S3 accepts no
# body of unknown length without its own chunked signing. So the memory cost is one part, and the
# disk cost is nothing beyond the verified local dump that already exists.
#
# Subcommands:
#   check                     validate the configuration; exit 0 configured or not, 2 if broken
#   upload <dump>             encrypt (optional), upload, verify, prune the bucket
#   list                      the backups in the bucket, oldest first
#   fetch <key|latest> <dest> download one, verify its size and digest, write it to <dest>
#   remove <key>              delete one copy of this script's naming under the prefix (ADR-0609;
#                             the remote verification uses it to clean up after itself)
set -euo pipefail
# Everything this script creates — the scratch directory, the part buffer, the request headers that
# carry a signature — is readable by this user alone.
umask 077

say() { echo "[backup] off-host: $*"; }
die() { echo "[backup] off-host: $*" >&2; exit 1; }

endpoint="${BACKUP_S3_ENDPOINT:-}"
bucket="${BACKUP_S3_BUCKET:-}"
region="${BACKUP_S3_REGION:-us-east-1}"
access_key="${BACKUP_S3_ACCESS_KEY_ID:-}"
secret_key="${BACKUP_S3_SECRET_ACCESS_KEY:-}"
prefix="${BACKUP_S3_PREFIX:-crossengin/}"
keep="${BACKUP_S3_KEEP:-30}"
part_mb="${BACKUP_S3_PART_SIZE_MB:-64}"
checksum_mode="${BACKUP_S3_CHECKSUM:-md5}"
addressing="${BACKUP_S3_ADDRESSING:-path}"
# The storage class each copy is written in (ADR-0609): empty sends no header, so the bucket's
# default applies. Passed through as x-amz-storage-class on the PUT or CreateMultipartUpload.
storage_class="${BACKUP_S3_STORAGE_CLASS:-}"
recipient="${BACKUP_ENCRYPTION_RECIPIENT:-}"
# Where the one part in flight is held: a memory filesystem, never the disk (ADR-0596). `check`
# refuses a directory that is not tmpfs or ramfs, or that has no room for a part.
buffer_dir="${BACKUP_S3_BUFFER_DIR:-/run/crossengin-offsite}"
# Scratch for `list` and `fetch`, which buffer no part: the memory directory when it is there, else
# the backup volume. Only request headers and listings land in it.
work=/backups

# The one shape a key this script writes may have. Retention deletes only keys matching it, so an
# object somebody else put under the prefix is never touched.
key_pattern() { printf '^%s%s$' "$(printf '%s' "$prefix" | sed 's/[.[\*^$/]/\\&/g')" 'crossengin-[0-9]{8}T[0-9]{6}Z\.dump(\.age)?'; }

configured() {
  [ -n "$endpoint$bucket$access_key$secret_key" ]
}

check_config() {
  if ! configured; then
    return 0
  fi
  local missing=()
  [ -n "$endpoint" ] || missing+=(BACKUP_S3_ENDPOINT)
  [ -n "$bucket" ] || missing+=(BACKUP_S3_BUCKET)
  [ -n "$access_key" ] || missing+=(BACKUP_S3_ACCESS_KEY_ID)
  [ -n "$secret_key" ] || missing+=(BACKUP_S3_SECRET_ACCESS_KEY)
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "[backup] off-host copy is partly configured; also set: ${missing[*]}" >&2
    return 2
  fi
  case "$endpoint" in
    https://*) ;;
    # Plain http only to loopback, for a stand-in on the same host; a credential and a dump over
    # plain http anywhere else is the exposure this copy exists to reduce.
    http://127.0.0.1*|http://localhost*|http://\[::1\]*) ;;
    *) echo "[backup] BACKUP_S3_ENDPOINT must be https:// (plain http only to loopback)" >&2; return 2 ;;
  esac
  if ! printf '%s' "$bucket" | grep -Eq '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'; then
    echo "[backup] BACKUP_S3_BUCKET is not a valid bucket name" >&2; return 2
  fi
  # Restricted so no key needs percent-encoding: the signature is computed over the encoded path,
  # and a character this script would have to encode is one more place for the two to disagree.
  if ! printf '%s' "$prefix" | grep -Eq '^([A-Za-z0-9._-]+/)*$'; then
    echo "[backup] BACKUP_S3_PREFIX must be empty or end in / and hold only letters, digits, . _ - and /" >&2
    return 2
  fi
  if ! printf '%s' "$region" | grep -Eq '^[a-z0-9-]+$'; then
    echo "[backup] BACKUP_S3_REGION holds characters a region name cannot" >&2; return 2
  fi
  case "$keep$part_mb" in *[!0-9]*) echo "[backup] BACKUP_S3_KEEP and BACKUP_S3_PART_SIZE_MB must be whole numbers" >&2; return 2 ;; esac
  # 5 MiB is S3's floor for every part but the last; 5 GiB its ceiling for a single PUT.
  if [ "$keep" -lt 1 ] || [ "$part_mb" -lt 5 ] || [ "$part_mb" -gt 5120 ]; then
    echo "[backup] BACKUP_S3_KEEP must be at least 1 and BACKUP_S3_PART_SIZE_MB between 5 and 5120" >&2
    return 2
  fi
  case "$checksum_mode" in md5|sha256) ;; *) echo "[backup] BACKUP_S3_CHECKSUM must be md5 or sha256" >&2; return 2 ;; esac
  case "$addressing" in path|virtual) ;; *) echo "[backup] BACKUP_S3_ADDRESSING must be path or virtual" >&2; return 2 ;; esac
  if [ -n "$storage_class" ]; then
    # The shape every provider's class names share (STANDARD_IA, GLACIER_IR, …); a value outside it
    # would also be a header this script refuses to sign.
    if ! printf '%s' "$storage_class" | grep -Eq '^[A-Z][A-Z0-9_]{0,63}$'; then
      echo "[backup] BACKUP_S3_STORAGE_CLASS must be a storage class name in capitals, such as STANDARD_IA (got '$storage_class')" >&2
      return 2
    fi
    case "$storage_class" in
      # Archive classes an object is not readable from until a separate RestoreObject request has
      # run and finished (hours). `fetch`, the restore procedure, reads the object directly, so a
      # copy written there could be listed and never fetched when it is needed. GLACIER_IR (instant
      # retrieval) is readable directly and is the archive tier this script admits.
      GLACIER|DEEP_ARCHIVE)
        echo "[backup] BACKUP_S3_STORAGE_CLASS=$storage_class needs a RestoreObject request before a copy can be read, which 'fetch' does not make; use GLACIER_IR or STANDARD_IA for a cold tier that restores directly" >&2
        return 2
        ;;
    esac
  fi
  if [ -n "$recipient" ] && ! printf '%s' "$recipient" | grep -Eq '^age1[0-9a-z]{58}$'; then
    echo "[backup] BACKUP_ENCRYPTION_RECIPIENT is not an age public key (age1…)" >&2; return 2
  fi
  return 0
}

# The part buffer must be memory, writable, and hold one part plus a mebibyte for the headers, the
# listing and the CompleteMultipartUpload body that share it. A directory on the disk is refused
# rather than used: the point of streaming is that neither an encrypted copy nor a slice of one is
# written to disk, and a fallback that quietly wrote there would make that a sometimes-property.
check_buffer() {
  if [ ! -d "$buffer_dir" ] || [ ! -w "$buffer_dir" ]; then
    echo "[backup] BACKUP_S3_BUFFER_DIR ($buffer_dir) is not a writable directory; the compose service mounts a tmpfs there" >&2
    return 1
  fi
  local fstype
  fstype="$(stat -f -c %T "$buffer_dir")"
  case "$fstype" in
    tmpfs|ramfs) ;;
    *) echo "[backup] BACKUP_S3_BUFFER_DIR ($buffer_dir) is on '$fstype', not a memory filesystem; a part of the dump would be written to disk. Mount a tmpfs there" >&2; return 1 ;;
  esac
  local avail need
  # Free blocks available to this user times the block size, from the filesystem itself.
  avail="$(stat -f -c '%a %S' "$buffer_dir" | awk '{ printf "%d", $1 * $2 }')"
  need=$(((part_mb + 1) * 1048576))
  if [ "$avail" -lt "$need" ]; then
    echo "[backup] BACKUP_S3_BUFFER_DIR ($buffer_dir) has $((avail / 1048576)) MiB free and one part needs $((need / 1048576)); lower BACKUP_S3_PART_SIZE_MB or raise BACKUP_OFFSITE_BUFFER_SIZE (the tmpfs size in docker-compose.yml)" >&2
    return 1
  fi
}

# ------------------------------------------------------------------------------------- signing

hex_of() { od -An -tx1 -v | tr -d ' \n'; }
sha256_hex_file() { openssl dgst -sha256 -r "$1" | cut -d' ' -f1; }
sha256_hex_str() { printf '%s' "$1" | openssl dgst -sha256 -r | cut -d' ' -f1; }
md5_hex_file() { openssl dgst -md5 -r "$1" | cut -d' ' -f1; }
# Hex to raw bytes through bash's own printf, which emits any byte including NUL — a builtin, so no
# process is started and nothing appears in a process listing. xxd is not in the image.
hex_to_bin() {
  local h="$1" esc="" i
  for ((i = 0; i < ${#h}; i += 2)); do esc+="\\x${h:i:2}"; done
  printf '%b' "$esc"
}
hex_to_b64() { hex_to_bin "$1" | base64 -w0; }

# HMAC-SHA256 built from `openssl dgst -sha256` and the RFC 2104 construction, with the key never on
# a command line. `openssl dgst -hmac` and `-macopt hexkey:` both take the key as an argument, which
# any process on the host can read with `ps` — and every key in the SigV4 chain is either the secret
# itself or a key that signs any request for that day. Here the key is padded and XORed in bash
# (`printf -v`, a builtin) and only ever reaches openssl on stdin.
hmac_hex() {
  local key="$1" msg="$2" ipad="" opad="" i b hx inner
  if [ "${#key}" -gt 128 ]; then
    key="$(hex_to_bin "$key" | openssl dgst -sha256 -r | cut -d' ' -f1)"
  fi
  while [ "${#key}" -lt 128 ]; do key+="00"; done
  for ((i = 0; i < 128; i += 2)); do
    b=$((16#${key:i:2}))
    printf -v hx '%02x' $((b ^ 0x36)); ipad+="$hx"
    printf -v hx '%02x' $((b ^ 0x5c)); opad+="$hx"
  done
  inner="$({ hex_to_bin "$ipad"; printf '%s' "$msg"; } | openssl dgst -sha256 -r | cut -d' ' -f1)"
  { hex_to_bin "$opad"; hex_to_bin "$inner"; } | openssl dgst -sha256 -r | cut -d' ' -f1
}

# RFC 3986 unreserved characters pass, everything else is %XX — SigV4's encoding for query values.
uri_encode() {
  local s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [A-Za-z0-9._~-]) out+="$c" ;;
      *) out+="$(printf '%s' "$c" | od -An -tx1 | tr -d ' \n' | sed 's/../%&/g' | tr 'a-f' 'A-F')" ;;
    esac
  done
  printf '%s' "$out"
}

host_of() { local h="${endpoint#*://}"; printf '%s' "${h%%/*}"; }
scheme_of() { printf '%s' "${endpoint%%://*}"; }

# s3_request METHOD KEY QUERY BODYFILE [extra header lines "name:value"...]
# Signs and sends one request. Response headers land in $resp_headers, the body in $resp_body, the
# status in $resp_status. KEY "" addresses the bucket. QUERY is already canonical (sorted, encoded).
resp_headers=""
resp_body=""
resp_status=""
s3_request() {
  local method="$1" key="$2" query="$3" body="$4"
  shift 4
  local host path scheme
  scheme="$(scheme_of)"
  if [ "$addressing" = virtual ]; then
    host="$bucket.$(host_of)"
    path="/$key"
  else
    host="$(host_of)"
    path="/$bucket"
    [ -n "$key" ] && path="$path/$key"
  fi
  local payload_hash
  if [ -n "$body" ]; then payload_hash="$(sha256_hex_file "$body")"; else payload_hash="$(sha256_hex_str "")"; fi
  local amz_date datestamp
  amz_date="$(date -u +%Y%m%dT%H%M%SZ)"
  datestamp="${amz_date%%T*}"
  # Every header is signed; names lower-cased and sorted, as the canonical request requires.
  local -a hdrs=("host:$host" "x-amz-content-sha256:$payload_hash" "x-amz-date:$amz_date" "$@")
  local sorted canonical_headers signed_headers
  sorted="$(printf '%s\n' "${hdrs[@]}" | awk -F: '{ n=tolower($1); sub(/^[^:]*:/, ""); print n ":" $0 }' | LC_ALL=C sort)"
  canonical_headers="$sorted"$'\n'
  signed_headers="$(printf '%s\n' "$sorted" | cut -d: -f1 | paste -sd';')"
  local canonical_request
  canonical_request="$method"$'\n'"$path"$'\n'"$query"$'\n'"$canonical_headers"$'\n'"$signed_headers"$'\n'"$payload_hash"
  local scope="$datestamp/$region/s3/aws4_request"
  local string_to_sign
  string_to_sign="AWS4-HMAC-SHA256"$'\n'"$amz_date"$'\n'"$scope"$'\n'"$(sha256_hex_str "$canonical_request")"
  local k
  k="$(hmac_hex "$(printf 'AWS4%s' "$secret_key" | hex_of)" "$datestamp")"
  k="$(hmac_hex "$k" "$region")"
  k="$(hmac_hex "$k" "s3")"
  k="$(hmac_hex "$k" "aws4_request")"
  local signature
  signature="$(hmac_hex "$k" "$string_to_sign")"
  local url="$scheme://$host$path"
  [ -n "$query" ] && url="$url?$query"
  # `-I` and not `-X HEAD` for a HEAD, which would leave curl waiting for a body that never comes.
  # The headers go to curl through a file, not argv: the Authorization header is a signature that
  # would let anyone reading a process listing replay this exact request until it expires.
  local header_file="$scratch/request-headers"
  {
    printf 'Authorization: AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s\n' \
      "$access_key" "$scope" "$signed_headers" "$signature"
    printf 'Expect:\n'
    local h
    for h in "${hdrs[@]}"; do
      [ "${h%%:*}" = host ] && continue
      printf '%s: %s\n' "${h%%:*}" "${h#*:}"
    done
  } > "$header_file"
  local -a args=(-sS --connect-timeout 20 --max-time 3600 -H "@$header_file"
    --retry 3 --retry-delay 5 -o "$resp_body" -D "$resp_headers" -w '%{http_code}')
  if [ "$method" = HEAD ]; then
    args+=(-I)
  else
    args+=(-X "$method")
  fi
  if [ -n "$body" ]; then
    if [ "$method" = PUT ]; then args+=(-T "$body"); else args+=(--data-binary "@$body"); fi
  elif [ "$method" = POST ]; then
    # An explicit empty body, so the request carries Content-Length: 0 rather than none.
    args+=(--data-binary "")
  fi
  if ! resp_status="$(curl "${args[@]}" "$url")"; then
    resp_status="000"
  fi
}

header_value() {
  # The named response header's value, case-insensitively, without its CR; empty when absent. The
  # `|| true` matters: under pipefail a grep that matches nothing would end the script, and a header
  # an object does not carry (an older copy's metadata) is an answer, not an error.
  { grep -i "^$1:" "$resp_headers" || true; } | tail -n1 | cut -d: -f2- | sed 's/^ *//' | tr -d '\r'
}

fail_request() {
  local what="$1"
  local code msg
  code="$(grep -o '<Code>[^<]*</Code>' "$resp_body" 2>/dev/null | head -n1 | sed 's/<[^>]*>//g' || true)"
  msg="$(grep -o '<Message>[^<]*</Message>' "$resp_body" 2>/dev/null | head -n1 | sed 's/<[^>]*>//g' || true)"
  echo "[backup] off-host: $what failed: HTTP $resp_status${code:+ $code}${msg:+ — $msg}" >&2
}

# ------------------------------------------------------------------------------------- upload

scratch=""
src_pid=""
cleanup_scratch() { [ -n "$scratch" ] && rm -rf "$scratch"; }

# The encryption process feeding fd 3, stopped if the upload ends early: it would otherwise block on
# a full pipe nobody reads. Waited for, so no process outlives the script.
close_source() {
  exec 3<&-
  if [ -n "$src_pid" ]; then
    kill "$src_pid" 2>/dev/null || true
    wait "$src_pid" 2>/dev/null || true
    src_pid=""
  fi
}
on_exit() { close_source; cleanup_scratch; }

new_scratch() {
  local base="$work"
  if [ "${1:-}" = memory ]; then
    base="$buffer_dir"
  elif [ -d "$buffer_dir" ] && [ -w "$buffer_dir" ]; then
    base="$buffer_dir"
  fi
  scratch="$(mktemp -d "$base/.offsite-XXXXXX")"
  trap on_exit EXIT
  resp_headers="$scratch/headers"
  resp_body="$scratch/body"
}

# Read up to one part from fd 3 into the buffer; prints the number of bytes read (0 at the end).
# `iflag=fullblock` so a pipe's short reads still fill whole mebibytes, and dd never reads past the
# count it was given, so nothing meant for the next part is consumed.
read_part() {
  local part="$1"
  dd of="$part" bs=1048576 count="$part_mb" iflag=fullblock status=none <&3 || return 1
  stat -c %s "$part"
}

# Wait for the encryption to finish and report whether it succeeded. Called once the stream has
# ended and before anything is completed, so a copy age did not finish is never made visible.
source_succeeded() {
  exec 3<&-
  if [ -n "$src_pid" ]; then
    local pid="$src_pid"
    src_pid=""
    if ! wait "$pid"; then
      echo "[backup] off-host: encryption with age failed" >&2
      return 1
    fi
  fi
  return 0
}

upload() {
  local dump="$1"
  [ -f "$dump" ] || die "no such dump: $dump"
  check_buffer || exit 2
  new_scratch memory
  local name dump_sha
  name="$(basename "$dump")"
  # The dump's own digest, from the verified file on disk. For a plain copy it IS the object's
  # digest; for an encrypted one it is what decrypting the object must give back.
  dump_sha="$(sha256_hex_file "$dump")"
  local part_bytes=$((part_mb * 1024 * 1024))
  local -a meta=()
  if [ -n "$recipient" ]; then
    # age, to a public key: the server holds only the recipient, so a compromised server cannot
    # decrypt a single copy in the bucket — the private key lives offline with the operator. Its
    # output goes straight into the parts below; the ciphertext's own digest is not known until the
    # last byte is read, after the object's metadata is fixed, so the object records the PLAINTEXT
    # digest and the part size, and the ciphertext is checked part by part and by its ETag.
    exec 3< <(age -r "$recipient" "$dump")
    src_pid=$!
    name="$name.age"
    meta=("x-amz-meta-crossengin-plaintext-sha256:$dump_sha" "x-amz-meta-crossengin-encryption:age"
      "x-amz-meta-crossengin-part-bytes:$part_bytes")
  else
    exec 3< "$dump"
    meta=("x-amz-meta-crossengin-sha256:$dump_sha")
  fi
  # On the request that creates the object (the PUT, or CreateMultipartUpload — S3 refuses it on
  # UploadPart), so it travels in the same list as the metadata.
  [ -n "$storage_class" ] && meta+=("x-amz-storage-class:$storage_class")
  local key="$prefix$name" part="$scratch/part" first
  first="$(read_part "$part")" || { echo "[backup] off-host: reading the dump failed" >&2; return 1; }
  [ "$first" -gt 0 ] || { source_succeeded || true; echo "[backup] off-host: the stream for $key was empty" >&2; return 1; }
  local size expect_etag expect_sha="" meta_name meta_value
  if [ -n "$recipient" ]; then
    meta_name=x-amz-meta-crossengin-plaintext-sha256
  else
    meta_name=x-amz-meta-crossengin-sha256
  fi
  meta_value="$dump_sha"
  if [ "$first" -lt "$part_bytes" ]; then
    # The whole object fitted in one part, so the stream has ended: one PUT from the buffer.
    source_succeeded || return 1
    size="$first"
    local md5 psha
    local -a sum=()
    md5="$(md5_hex_file "$part")"
    psha="$(sha256_hex_file "$part")"
    sum=("content-md5:$(hex_to_b64 "$md5")")
    [ "$checksum_mode" = sha256 ] && sum+=("x-amz-checksum-sha256:$(hex_to_b64 "$psha")")
    s3_request PUT "$key" "" "$part" "${meta[@]}" "${sum[@]}"
    rm -f "$part"
    [ "$resp_status" = 200 ] || { fail_request "PUT $key"; return 1; }
    expect_etag="$md5"
    [ "$checksum_mode" = sha256 ] && expect_sha="$(hex_to_b64 "$psha")"
  else
    multipart "$key" "$part" "$first" "$part_bytes" "${meta[@]}" || return 1
    size="$mp_size"
    expect_etag="$mp_etag"
    expect_sha="$mp_sha"
  fi
  if ! verify_stored "$key" "$size" "$meta_name" "$meta_value" "$expect_etag" "$expect_sha"; then
    # A stored copy that does not match is removed rather than left to count towards retention and
    # to be what `fetch latest` hands an operator on the worst day they have.
    s3_request DELETE "$key" "" ""
    echo "[backup] off-host: removed the mismatched $key from the bucket (HTTP $resp_status)" >&2
    return 1
  fi
  say "uploaded and verified $key ($size bytes${recipient:+, encrypted with age, streamed})"
  prune || return 1
}

mp_etag=""
mp_sha=""
mp_size=0
# The stream is already one full part in: $part holds it, and fd 3 holds the rest. Each part is sent
# as soon as it is read and the buffer reused, so the stream's length never needs knowing up front.
multipart() {
  local key="$1" part="$2" first="$3" part_bytes="$4"
  shift 4
  local -a create_hdrs=("$@")
  [ "$checksum_mode" = sha256 ] && create_hdrs+=("x-amz-checksum-algorithm:SHA256")
  s3_request POST "$key" "uploads=" "" "${create_hdrs[@]}"
  [ "$resp_status" = 200 ] || { fail_request "CreateMultipartUpload $key"; return 1; }
  local upload_id
  upload_id="$(grep -o '<UploadId>[^<]*</UploadId>' "$resp_body" | head -n1 | sed 's/<[^>]*>//g')"
  [ -n "$upload_id" ] || { echo "[backup] off-host: no UploadId in the CreateMultipartUpload answer" >&2; return 1; }
  local enc_id n=1 got="$first"
  enc_id="$(uri_encode "$upload_id")"
  local complete="$scratch/complete.xml" md5s="" shas=""
  mp_size=0
  printf '<CompleteMultipartUpload>' > "$complete"
  while [ "$got" -gt 0 ]; do
    # S3's ceiling: ten thousand parts. Past it the copy cannot be completed, so stop and say which
    # setting buys room rather than sending parts that will be refused at the end.
    if [ "$n" -gt 10000 ]; then
      echo "[backup] off-host: $key needs more than 10000 parts at ${part_mb} MiB; raise BACKUP_S3_PART_SIZE_MB" >&2
      abort_upload "$key" "$enc_id"
      return 1
    fi
    local pmd5 psha
    local -a phdr=()
    pmd5="$(md5_hex_file "$part")"
    psha="$(sha256_hex_file "$part")"
    phdr=("content-md5:$(hex_to_b64 "$pmd5")")
    [ "$checksum_mode" = sha256 ] && phdr+=("x-amz-checksum-sha256:$(hex_to_b64 "$psha")")
    s3_request PUT "$key" "partNumber=$n&uploadId=$enc_id" "$part" "${phdr[@]}"
    if [ "$resp_status" != 200 ]; then
      fail_request "UploadPart $n for $key"
      abort_upload "$key" "$enc_id"
      return 1
    fi
    local etag
    etag="$(header_value etag | tr -d '"')"
    printf '<Part><PartNumber>%d</PartNumber><ETag>"%s"</ETag>' "$n" "$etag" >> "$complete"
    [ "$checksum_mode" = sha256 ] && printf '<ChecksumSHA256>%s</ChecksumSHA256>' "$(hex_to_b64 "$psha")" >> "$complete"
    printf '</Part>' >> "$complete"
    md5s+="$pmd5"
    shas+="$psha"
    mp_size=$((mp_size + got))
    # A short part is the last one; reading again would only confirm the end.
    if [ "$got" -lt "$part_bytes" ]; then
      break
    fi
    n=$((n + 1))
    got="$(read_part "$part")" || { echo "[backup] off-host: reading the dump failed" >&2; abort_upload "$key" "$enc_id"; return 1; }
    if [ "$got" -eq 0 ]; then
      n=$((n - 1))
      break
    fi
  done
  rm -f "$part"
  # The stream has ended. Only an encryption that finished is completed: age failing late would
  # otherwise leave a well-formed object holding a truncated ciphertext.
  if ! source_succeeded; then
    abort_upload "$key" "$enc_id"
    return 1
  fi
  printf '</CompleteMultipartUpload>' >> "$complete"
  s3_request POST "$key" "uploadId=$enc_id" "$complete"
  # S3 can answer CompleteMultipartUpload 200 with an <Error> body, so the body is read too.
  if [ "$resp_status" != 200 ] || grep -q '<Error>' "$resp_body"; then
    fail_request "CompleteMultipartUpload $key"
    abort_upload "$key" "$enc_id"
    return 1
  fi
  # The multipart ETag S3 computes: the MD5 of the parts' binary MD5s, then "-<count>". The same
  # composition for the SHA-256 checksum, base64.
  mp_etag="$(hex_to_bin "$md5s" | openssl dgst -md5 -r | cut -d' ' -f1)-$n"
  if [ "$checksum_mode" = sha256 ]; then
    mp_sha="$(hex_to_bin "$shas" | openssl dgst -sha256 -binary | base64 -w0)-$n"
  fi
}

abort_upload() {
  s3_request DELETE "$1" "uploadId=$2" ""
  [ "$resp_status" = 204 ] || [ "$resp_status" = 200 ] \
    || echo "[backup] off-host: could not abort the multipart upload of $1 (HTTP $resp_status); the bucket may hold its parts until a lifecycle rule removes them" >&2
}

# verify_stored KEY SIZE META-NAME META-VALUE ETAG CHECKSUM: the stored object, read back with a
# HEAD. The metadata digest is x-amz-meta-crossengin-sha256 for a plain copy (the object's own
# digest, which `fetch` checks the download against) and x-amz-meta-crossengin-plaintext-sha256 for
# an encrypted one (what decrypting it must give back); both are checked to have been stored as
# written, because the restore relies on them.
verify_stored() {
  local key="$1" size="$2" meta_name="$3" meta_value="$4" etag="$5" csum="$6"
  local -a h=()
  [ "$checksum_mode" = sha256 ] && h=("x-amz-checksum-mode:ENABLED")
  s3_request HEAD "$key" "" "" "${h[@]}"
  [ "$resp_status" = 200 ] || { fail_request "HEAD $key after upload"; return 1; }
  local got_len got_meta got_etag
  got_len="$(header_value content-length)"
  got_meta="$(header_value "$meta_name")"
  got_etag="$(header_value etag | tr -d '"')"
  if [ "$got_len" != "$size" ]; then
    echo "[backup] off-host: $key is $got_len bytes in the bucket, $size here" >&2; return 1
  fi
  if [ "$got_meta" != "$meta_value" ]; then
    echo "[backup] off-host: $key carries $meta_name '$got_meta' in the bucket, not this upload's" >&2; return 1
  fi
  # An MD5-shaped ETag is compared; a provider whose ETag is something else (an encrypted bucket
  # under a KMS key, some S3-compatible stores) has already refused a body that did not match the
  # Content-MD5 sent with it, so the size above is what is left to check.
  if printf '%s' "$got_etag" | grep -Eq '^[0-9a-f]{32}(-[0-9]+)?$'; then
    if [ "$got_etag" != "$etag" ]; then
      echo "[backup] off-host: $key has ETag $got_etag in the bucket, expected $etag" >&2; return 1
    fi
  fi
  # A store reports the class only for a non-default one (AWS omits it for STANDARD), so absence is
  # not a mismatch. A different class is said rather than refused: the copy is intact, and what is
  # wrong is the bill, which the operator should hear about.
  if [ -n "$storage_class" ]; then
    local got_class
    got_class="$(header_value x-amz-storage-class)"
    if [ -n "$got_class" ] && [ "$got_class" != "$storage_class" ]; then
      echo "[backup] off-host: $key was stored in storage class $got_class, not the $storage_class asked for" >&2
    fi
  fi
  if [ "$checksum_mode" = sha256 ]; then
    local got_sum
    got_sum="$(header_value x-amz-checksum-sha256)"
    if [ "$got_sum" != "$csum" ]; then
      echo "[backup] off-host: $key reports SHA-256 checksum '$got_sum', expected '$csum' (BACKUP_S3_CHECKSUM=sha256 needs a provider that stores it; use md5 otherwise)" >&2
      return 1
    fi
  fi
}

# Every key under the prefix, oldest first. Paginated, because ListObjectsV2 stops at 1000.
list_keys() {
  local token="" all="$scratch/keys"
  : > "$all"
  while true; do
    local q="list-type=2&prefix=$(uri_encode "$prefix")"
    if [ -n "$token" ]; then q="continuation-token=$(uri_encode "$token")&$q"; fi
    s3_request GET "" "$q" ""
    [ "$resp_status" = 200 ] || { fail_request "ListObjectsV2"; return 1; }
    grep -o '<Key>[^<]*</Key>' "$resp_body" | sed 's/<[^>]*>//g' >> "$all" || true
    if grep -q '<IsTruncated>true</IsTruncated>' "$resp_body"; then
      token="$(grep -o '<NextContinuationToken>[^<]*</NextContinuationToken>' "$resp_body" | sed 's/<[^>]*>//g')"
      [ -n "$token" ] || { echo "[backup] off-host: a truncated listing carried no continuation token" >&2; return 1; }
    else
      break
    fi
  done
  # The timestamp in the name sorts as text in time order, so this is oldest first.
  grep -E "$(key_pattern)" "$all" | LC_ALL=C sort -u || true
}

prune() {
  local keys count
  keys="$(list_keys)" || return 1
  count="$(printf '%s' "$keys" | grep -c . || true)"
  if [ "$count" -le "$keep" ]; then
    say "the bucket holds $count backup(s), keeping $keep"
    return 0
  fi
  local doomed k
  doomed="$(printf '%s\n' "$keys" | head -n $((count - keep)))"
  while IFS= read -r k; do
    [ -n "$k" ] || continue
    s3_request DELETE "$k" "" ""
    if [ "$resp_status" != 204 ] && [ "$resp_status" != 200 ]; then
      fail_request "DELETE $k"
      return 1
    fi
    say "removed $k (older than the newest $keep)"
  done <<< "$doomed"
}

list() {
  new_scratch
  list_keys
}

# Deletes one copy, refusing any key that is not of this script's own naming under the prefix — the
# same rule retention follows, so `remove` can never reach an object somebody else put there.
remove() {
  local want="$1"
  new_scratch
  local key="$want"
  printf '%s\n' "$want" | grep -Eq "$(key_pattern)" || key="$prefix$want"
  printf '%s\n' "$key" | grep -Eq "$(key_pattern)" \
    || die "'$want' is not a backup key of this script's naming under '$prefix'; refusing to delete it"
  s3_request DELETE "$key" "" ""
  if [ "$resp_status" != 204 ] && [ "$resp_status" != 200 ]; then
    fail_request "DELETE $key"
    exit 1
  fi
  say "removed $key"
}

# The ETag S3 would compute for a file cut into parts of PART_BYTES: the plain MD5 for a single PUT,
# the MD5 of the parts' binary MD5s and "-<count>" for a multipart upload. Read straight from the
# file a part at a time, so nothing is copied.
etag_of_file() {
  local file="$1" part_bytes="$2" parts="$3"
  if [ -z "$parts" ]; then
    md5_hex_file "$file"
    return 0
  fi
  local pmb=$((part_bytes / 1048576)) i md5s=""
  for ((i = 0; i < parts; i++)); do
    md5s+="$(dd if="$file" bs=1048576 skip=$((i * pmb)) count="$pmb" status=none | openssl dgst -md5 -r | cut -d' ' -f1)"
  done
  printf '%s-%s\n' "$(hex_to_bin "$md5s" | openssl dgst -md5 -r | cut -d' ' -f1)" "$parts"
}

fetch() {
  local want="$1" dest="$2"
  new_scratch
  local key="$want"
  if [ "$want" = latest ]; then
    key="$(list_keys | tail -n1)"
    [ -n "$key" ] || die "the bucket holds no backup under '$prefix'"
  elif ! printf '%s\n' "$want" | grep -Eq "$(key_pattern)"; then
    key="$prefix$want"
  fi
  s3_request HEAD "$key" "" ""
  [ "$resp_status" = 200 ] || { fail_request "HEAD $key"; exit 1; }
  local want_len want_sha plain_sha part_bytes etag
  want_len="$(header_value content-length)"
  want_sha="$(header_value x-amz-meta-crossengin-sha256)"
  plain_sha="$(header_value x-amz-meta-crossengin-plaintext-sha256)"
  part_bytes="$(header_value x-amz-meta-crossengin-part-bytes)"
  etag="$(header_value etag | tr -d '"')"
  local saved_body="$resp_body"
  resp_body="$dest.partial"
  s3_request GET "$key" "" ""
  resp_body="$saved_body"
  if [ "$resp_status" != 200 ]; then rm -f "$dest.partial"; die "GET $key failed: HTTP $resp_status"; fi
  local got_len checked=""
  got_len="$(stat -c %s "$dest.partial")"
  if [ "$got_len" != "$want_len" ]; then
    rm -f "$dest.partial"
    die "$key downloaded as $got_len bytes, the bucket says $want_len"
  fi
  if [ -n "$want_sha" ]; then
    # A plain copy, or an encrypted one written before uploads streamed: the object's own digest.
    local got_sha
    got_sha="$(sha256_hex_file "$dest.partial")"
    if [ "$got_sha" != "$want_sha" ]; then
      rm -f "$dest.partial"
      die "$key downloaded with digest $got_sha, the bucket records $want_sha"
    fi
    checked="digest verified"
  elif [ -n "$plain_sha" ]; then
    # A streamed encrypted copy. Its ciphertext digest was never known before the upload began, so
    # the download is checked against the ETag where the store's ETag is an MD5 (recomputed from the
    # part size the object records), and the plaintext digest is written beside it for the check
    # after decryption — age's own authentication refuses any ciphertext that was altered.
    if printf '%s' "$etag" | grep -Eq '^[0-9a-f]{32}(-[0-9]+)?$'; then
      local parts="" got_etag
      case "$etag" in *-*) parts="${etag##*-}" ;; esac
      if [ -n "$parts" ] && ! printf '%s' "$part_bytes" | grep -Eq '^[0-9]+$'; then
        rm -f "$dest.partial"
        die "$key is a multipart copy that records no part size, so its ETag cannot be checked"
      fi
      got_etag="$(etag_of_file "$dest.partial" "${part_bytes:-0}" "$parts")"
      if [ "$got_etag" != "$etag" ]; then
        rm -f "$dest.partial"
        die "$key downloaded with ETag $got_etag, the bucket says $etag"
      fi
      checked="ETag verified"
    else
      checked="size verified; this store's ETag is not an MD5, so decryption is the content check"
    fi
    printf '%s\n' "$plain_sha" > "$dest.plaintext-sha256"
  fi
  mv -- "$dest.partial" "$dest"
  say "fetched $key into $dest ($got_len bytes${checked:+, $checked})"
  if [ -n "$plain_sha" ] && [ -z "$want_sha" ]; then
    say "decrypting it must give a file whose SHA-256 is $plain_sha (also in $dest.plaintext-sha256)"
  fi
}

cmd="${1:-}"
case "$cmd" in
  check)
    if ! check_config; then exit 2; fi
    if configured && ! check_buffer; then exit 2; fi
    if configured; then
      say "every verified dump is copied to $(scheme_of)://$(host_of) bucket '$bucket' under '$prefix', keeping $keep, checksum $checksum_mode${storage_class:+, storage class $storage_class}${recipient:+, encrypted with age}, streamed through $part_mb MiB parts held in $buffer_dir"
    else
      echo "[backup] off-host copy: not configured (BACKUP_S3_* unset) — the dumps stay on this host's disk only"
    fi
    ;;
  upload)
    [ $# -eq 2 ] || die "usage: upload <dump>"
    check_config || exit 2
    configured || die "BACKUP_S3_* is not set, so there is nowhere to upload to"
    upload "$2"
    ;;
  list)
    check_config || exit 2
    configured || die "BACKUP_S3_* is not set"
    list
    ;;
  fetch)
    [ $# -eq 3 ] || die "usage: fetch <key|latest> <dest>"
    check_config || exit 2
    configured || die "BACKUP_S3_* is not set"
    fetch "$2" "$3"
    ;;
  remove)
    [ $# -eq 2 ] || die "usage: remove <key>"
    check_config || exit 2
    configured || die "BACKUP_S3_* is not set"
    remove "$2"
    ;;
  *)
    echo "usage: crossengin-offsite check | upload <dump> | list | fetch <key|latest> <dest> | remove <key>" >&2
    exit 2
    ;;
esac
