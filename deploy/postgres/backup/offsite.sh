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
# Subcommands:
#   check                     validate the configuration; exit 0 configured or not, 2 if broken
#   upload <dump>             encrypt (optional), upload, verify, prune the bucket
#   list                      the backups in the bucket, oldest first
#   fetch <key|latest> <dest> download one, verify its size and digest, write it to <dest>
set -euo pipefail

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
recipient="${BACKUP_ENCRYPTION_RECIPIENT:-}"
# Scratch space for the encrypted copy and one part at a time: the backup volume, which is writable
# and already sized for dumps.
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
  if [ -n "$recipient" ] && ! printf '%s' "$recipient" | grep -Eq '^age1[0-9a-z]{58}$'; then
    echo "[backup] BACKUP_ENCRYPTION_RECIPIENT is not an age public key (age1…)" >&2; return 2
  fi
  return 0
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
  # The named response header's value, case-insensitively, without its CR.
  grep -i "^$1:" "$resp_headers" | tail -n1 | cut -d: -f2- | sed 's/^ *//' | tr -d '\r'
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
cleanup_scratch() { [ -n "$scratch" ] && rm -rf "$scratch"; }

new_scratch() {
  scratch="$(mktemp -d "$work/.offsite-XXXXXX")"
  trap cleanup_scratch EXIT
  resp_headers="$scratch/headers"
  resp_body="$scratch/body"
}

upload() {
  local dump="$1"
  [ -f "$dump" ] || die "no such dump: $dump"
  new_scratch
  local src="$dump" name
  name="$(basename "$dump")"
  if [ -n "$recipient" ]; then
    # age, to a public key: the server holds only the recipient, so a compromised server cannot
    # decrypt a single copy in the bucket — the private key lives offline with the operator.
    src="$scratch/$name.age"
    age -r "$recipient" -o "$src" "$dump" || die "encryption with age failed"
    name="$name.age"
  fi
  local key="$prefix$name" size whole_sha
  size="$(stat -c %s "$src")"
  whole_sha="$(sha256_hex_file "$src")"
  local part_bytes=$((part_mb * 1024 * 1024))
  local -a meta=("x-amz-meta-crossengin-sha256:$whole_sha")
  [ -n "$recipient" ] && meta+=("x-amz-meta-crossengin-encryption:age")
  local expect_etag expect_sha=""
  if [ "$size" -le "$part_bytes" ]; then
    local md5
    local -a sum=()
    md5="$(md5_hex_file "$src")"
    sum=("content-md5:$(hex_to_b64 "$md5")")
    [ "$checksum_mode" = sha256 ] && sum+=("x-amz-checksum-sha256:$(hex_to_b64 "$whole_sha")")
    s3_request PUT "$key" "" "$src" "${meta[@]}" "${sum[@]}"
    [ "$resp_status" = 200 ] || { fail_request "PUT $key"; return 1; }
    expect_etag="$md5"
    [ "$checksum_mode" = sha256 ] && expect_sha="$(hex_to_b64 "$whole_sha")"
  else
    multipart "$src" "$key" "$size" "$part_bytes" "${meta[@]}" || return 1
    expect_etag="$mp_etag"
    expect_sha="$mp_sha"
  fi
  if ! verify_stored "$key" "$size" "$whole_sha" "$expect_etag" "$expect_sha"; then
    # A stored copy that does not match is removed rather than left to count towards retention and
    # to be what `fetch latest` hands an operator on the worst day they have.
    s3_request DELETE "$key" "" ""
    echo "[backup] off-host: removed the mismatched $key from the bucket (HTTP $resp_status)" >&2
    return 1
  fi
  say "uploaded and verified $key ($size bytes${recipient:+, encrypted with age})"
  prune || return 1
}

mp_etag=""
mp_sha=""
multipart() {
  local src="$1" key="$2" size="$3" part_bytes="$4"
  shift 4
  local -a create_hdrs=("$@")
  [ "$checksum_mode" = sha256 ] && create_hdrs+=("x-amz-checksum-algorithm:SHA256")
  s3_request POST "$key" "uploads=" "" "${create_hdrs[@]}"
  [ "$resp_status" = 200 ] || { fail_request "CreateMultipartUpload $key"; return 1; }
  local upload_id
  upload_id="$(grep -o '<UploadId>[^<]*</UploadId>' "$resp_body" | head -n1 | sed 's/<[^>]*>//g')"
  [ -n "$upload_id" ] || { echo "[backup] off-host: no UploadId in the CreateMultipartUpload answer" >&2; return 1; }
  local enc_id parts=$(((size + part_bytes - 1) / part_bytes)) n
  enc_id="$(uri_encode "$upload_id")"
  local complete="$scratch/complete.xml" part="$scratch/part" md5s="" shas=""
  printf '<CompleteMultipartUpload>' > "$complete"
  for ((n = 1; n <= parts; n++)); do
    # Whole MiB blocks, so `dd` needs no byte-granular flags; the last part is whatever remains.
    dd if="$src" of="$part" bs=1M skip=$(((n - 1) * part_bytes / 1048576)) count=$((part_bytes / 1048576)) status=none \
      || { abort_upload "$key" "$enc_id"; return 1; }
    local pmd5 psha
    local -a phdr=()
    pmd5="$(md5_hex_file "$part")"
    psha="$(sha256_hex_file "$part")"
    phdr=("content-md5:$(hex_to_b64 "$pmd5")")
    [ "$checksum_mode" = sha256 ] && phdr+=("x-amz-checksum-sha256:$(hex_to_b64 "$psha")")
    s3_request PUT "$key" "partNumber=$n&uploadId=$enc_id" "$part" "${phdr[@]}"
    if [ "$resp_status" != 200 ]; then
      fail_request "UploadPart $n of $parts for $key"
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
  done
  rm -f "$part"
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
  mp_etag="$(hex_to_bin "$md5s" | openssl dgst -md5 -r | cut -d' ' -f1)-$parts"
  if [ "$checksum_mode" = sha256 ]; then
    mp_sha="$(hex_to_bin "$shas" | openssl dgst -sha256 -binary | base64 -w0)-$parts"
  fi
}

abort_upload() {
  s3_request DELETE "$1" "uploadId=$2" ""
  [ "$resp_status" = 204 ] || [ "$resp_status" = 200 ] \
    || echo "[backup] off-host: could not abort the multipart upload of $1 (HTTP $resp_status); the bucket may hold its parts until a lifecycle rule removes them" >&2
}

verify_stored() {
  local key="$1" size="$2" sha="$3" etag="$4" csum="$5"
  local -a h=()
  [ "$checksum_mode" = sha256 ] && h=("x-amz-checksum-mode:ENABLED")
  s3_request HEAD "$key" "" "" "${h[@]}"
  [ "$resp_status" = 200 ] || { fail_request "HEAD $key after upload"; return 1; }
  local got_len got_meta got_etag
  got_len="$(header_value content-length)"
  got_meta="$(header_value x-amz-meta-crossengin-sha256)"
  got_etag="$(header_value etag | tr -d '"')"
  if [ "$got_len" != "$size" ]; then
    echo "[backup] off-host: $key is $got_len bytes in the bucket, $size here" >&2; return 1
  fi
  if [ "$got_meta" != "$sha" ]; then
    echo "[backup] off-host: $key carries digest '$got_meta' in the bucket, not this upload's" >&2; return 1
  fi
  # An MD5-shaped ETag is compared; a provider whose ETag is something else (an encrypted bucket
  # under a KMS key, some S3-compatible stores) has already refused a body that did not match the
  # Content-MD5 sent with it, so the size and the digest above are what is left to check.
  if printf '%s' "$got_etag" | grep -Eq '^[0-9a-f]{32}(-[0-9]+)?$'; then
    if [ "$got_etag" != "$etag" ]; then
      echo "[backup] off-host: $key has ETag $got_etag in the bucket, expected $etag" >&2; return 1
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
  local want_len want_sha
  want_len="$(header_value content-length)"
  want_sha="$(header_value x-amz-meta-crossengin-sha256)"
  local saved_body="$resp_body"
  resp_body="$dest.partial"
  s3_request GET "$key" "" ""
  resp_body="$saved_body"
  if [ "$resp_status" != 200 ]; then rm -f "$dest.partial"; die "GET $key failed: HTTP $resp_status"; fi
  local got_len got_sha
  got_len="$(stat -c %s "$dest.partial")"
  got_sha="$(sha256_hex_file "$dest.partial")"
  if [ "$got_len" != "$want_len" ] || { [ -n "$want_sha" ] && [ "$got_sha" != "$want_sha" ]; }; then
    rm -f "$dest.partial"
    die "$key downloaded as $got_len bytes / $got_sha, the bucket says $want_len / $want_sha"
  fi
  mv -- "$dest.partial" "$dest"
  say "fetched $key into $dest ($got_len bytes, digest verified)"
}

cmd="${1:-}"
case "$cmd" in
  check)
    if ! check_config; then exit 2; fi
    if configured; then
      say "every verified dump is copied to $(scheme_of)://$(host_of) bucket '$bucket' under '$prefix', keeping $keep, checksum $checksum_mode${recipient:+, encrypted with age}"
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
  *)
    echo "usage: crossengin-offsite check | upload <dump> | list | fetch <key|latest> <dest>" >&2
    exit 2
    ;;
esac
