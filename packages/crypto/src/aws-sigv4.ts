import { hmacSha256Hex } from "./hmac.js";
import { sha256 } from "./hashing.js";

/**
 * AWS Signature Version 4, header and query-string forms.
 *
 * It lived in `@crossengin/notification-providers`' SES sender until ADR-0487, which needed it a
 * second time for S3-compatible object storage. A second copy is the shape this repo keeps finding
 * disagreeing with the first, so it moved here and the SES module re-exports it: one spelling, two
 * callers. The whole chain is HMAC-SHA256 plus one SHA-256, both of which this package already
 * provides, so it needs no SDK and no runtime dependency.
 *
 * Pinned by the worked examples in AWS's own SigV4 documentation (`aws-sigv4.test.ts`), because a
 * silent change here makes every signed request fail with `SignatureDoesNotMatch` and nothing else.
 */

export const AWS_SIGV4_ALGORITHM = "AWS4-HMAC-SHA256";

/** What a presigned URL signs in place of a body hash: the client sends the body later. */
export const AWS_UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

/** SHA-256 of the empty string — the payload hash of a GET, HEAD or DELETE with no body. */
export const AWS_EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** The bounds S3 enforces on `X-Amz-Expires`: one second to seven days. */
export const AWS_PRESIGN_MAX_EXPIRES_SECONDS = 604_800;

/** `Buffer` is the only way to turn a hex digest back into the key bytes of the next HMAC. */
function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface AmzDateStamps {
  /** `20260101T091500Z` — the `x-amz-date` header and the second line of the string to sign. */
  readonly amzDate: string;
  /** `20260101` — the first element of the credential scope. */
  readonly dateStamp: string;
}

export function amzDateStamps(now: Date): AmzDateStamps {
  const iso = now.toISOString();
  const amzDate = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

export function credentialScope(dateStamp: string, region: string, service: string): string {
  return `${dateStamp}/${region}/${service}/aws4_request`;
}

/**
 * RFC 3986 percent-encoding as SigV4 defines it: the unreserved set `A-Za-z0-9-._~` is kept, every
 * other UTF-8 byte becomes `%XX` in upper case. `encodeURIComponent` is not it — it leaves
 * `!'()*` alone, so a key containing one signs a canonical URI S3 does not compute.
 *
 * `/` is kept when encoding an object key's path (S3 does not encode the separators of a key) and
 * encoded inside a query value.
 */
export function awsUriEncode(input: string, keepSlash: boolean): string {
  let out = "";
  for (const byte of new TextEncoder().encode(input)) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(ch) || (keepSlash && ch === "/")) {
      out += ch;
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/**
 * The canonical query string: every name and value encoded, then sorted by name and, for a repeated
 * name, by value. A name with no value is `name=`.
 */
export function canonicalQueryString(params: readonly (readonly [string, string])[]): string {
  return params
    .map(([k, v]) => [awsUriEncode(k, false), awsUriEncode(v, false)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

export interface CanonicalHeaders {
  readonly canonical: string;
  readonly signed: string;
}

/**
 * SigV4 signs headers lowercased, trimmed, and sorted by name — not in the order we happen to
 * send them. Getting the order wrong is the classic `SignatureDoesNotMatch`.
 */
export function canonicalizeHeaders(headers: Readonly<Record<string, string>>): CanonicalHeaders {
  const names = Object.keys(headers)
    .map((name) => name.toLowerCase())
    .sort();
  const lowered = new Map<string, string>();
  for (const [name, value] of Object.entries(headers)) {
    lowered.set(name.toLowerCase(), value.trim().replace(/\s+/g, " "));
  }
  const canonical = names.map((name) => `${name}:${lowered.get(name) ?? ""}\n`).join("");
  return { canonical, signed: names.join(";") };
}

/**
 * The canonical request. `payloadHash` overrides hashing `payload` — S3 needs it, because a
 * presigned URL signs `UNSIGNED-PAYLOAD` and a streamed body is hashed by its sender.
 */
export function buildCanonicalRequest(input: {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: string;
  readonly payloadHash?: string;
}): { readonly canonicalRequest: string; readonly signedHeaders: string } {
  const { canonical, signed } = canonicalizeHeaders(input.headers);
  const canonicalRequest = [
    input.method.toUpperCase(),
    input.path,
    input.query,
    canonical,
    signed,
    input.payloadHash ?? sha256(input.payload),
  ].join("\n");
  return { canonicalRequest, signedHeaders: signed };
}

export function buildStringToSign(input: {
  readonly amzDate: string;
  readonly scope: string;
  readonly canonicalRequest: string;
}): string {
  return [AWS_SIGV4_ALGORITHM, input.amzDate, input.scope, sha256(input.canonicalRequest)].join(
    "\n",
  );
}

export function deriveSigningKeyHex(input: {
  readonly secretAccessKey: string;
  readonly dateStamp: string;
  readonly region: string;
  readonly service: string;
}): string {
  const kSecret = new TextEncoder().encode(`AWS4${input.secretAccessKey}`);
  const kDate = hmacSha256Hex(kSecret, input.dateStamp);
  const kRegion = hmacSha256Hex(hexToBytes(kDate), input.region);
  const kService = hmacSha256Hex(hexToBytes(kRegion), input.service);
  return hmacSha256Hex(hexToBytes(kService), "aws4_request");
}

function signatureFor(input: {
  readonly canonicalRequest: string;
  readonly amzDate: string;
  readonly dateStamp: string;
  readonly region: string;
  readonly service: string;
  readonly secretAccessKey: string;
}): string {
  const scope = credentialScope(input.dateStamp, input.region, input.service);
  const stringToSign = buildStringToSign({
    amzDate: input.amzDate,
    scope,
    canonicalRequest: input.canonicalRequest,
  });
  const signingKey = deriveSigningKeyHex({
    secretAccessKey: input.secretAccessKey,
    dateStamp: input.dateStamp,
    region: input.region,
    service: input.service,
  });
  return hmacSha256Hex(hexToBytes(signingKey), stringToSign);
}

export interface SignAwsV4Input {
  readonly method: string;
  readonly path: string;
  readonly query?: string;
  readonly host: string;
  readonly payload: string;
  readonly region: string;
  readonly service: string;
  readonly credentials: AwsCredentials;
  readonly now: Date;
  readonly contentType?: string;
}

/**
 * The SES shape: a JSON body, `content-type`, `host`, `x-amz-content-sha256` and `x-amz-date`
 * signed. Returns the full header set including `authorization`, so a caller cannot sign a set it
 * does not send.
 */
export function signAwsV4(input: SignAwsV4Input): Record<string, string> {
  return signAwsV4Headers({
    method: input.method,
    canonicalUri: input.path,
    canonicalQuery: input.query ?? "",
    headers: { "content-type": input.contentType ?? "application/json", host: input.host },
    payloadHash: sha256(input.payload),
    region: input.region,
    service: input.service,
    credentials: input.credentials,
    now: input.now,
  });
}

export interface SignAwsV4HeadersInput {
  readonly method: string;
  /** Already encoded — `awsUriEncode(key, true)` for an S3 object key. */
  readonly canonicalUri: string;
  /** Already canonical — see `canonicalQueryString`. */
  readonly canonicalQuery: string;
  /** Every header to sign and send, `host` included. */
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadHash: string;
  readonly region: string;
  readonly service: string;
  readonly credentials: AwsCredentials;
  readonly now: Date;
}

/**
 * The general header-signing form: signs exactly the headers it is given plus `x-amz-date`,
 * `x-amz-content-sha256` and a session token, and returns them all with `authorization`.
 */
export function signAwsV4Headers(input: SignAwsV4HeadersInput): Record<string, string> {
  const { amzDate, dateStamp } = amzDateStamps(input.now);
  const signable: Record<string, string> = {
    ...input.headers,
    "x-amz-content-sha256": input.payloadHash,
    "x-amz-date": amzDate,
  };
  if (input.credentials.sessionToken !== undefined) {
    // A session token must be signed, not merely sent, or STS-issued credentials never verify.
    signable["x-amz-security-token"] = input.credentials.sessionToken;
  }
  const { canonicalRequest, signedHeaders } = buildCanonicalRequest({
    method: input.method,
    path: input.canonicalUri,
    query: input.canonicalQuery,
    headers: signable,
    payload: "",
    payloadHash: input.payloadHash,
  });
  const signature = signatureFor({
    canonicalRequest,
    amzDate,
    dateStamp,
    region: input.region,
    service: input.service,
    secretAccessKey: input.credentials.secretAccessKey,
  });
  const scope = credentialScope(dateStamp, input.region, input.service);
  return {
    ...signable,
    authorization:
      `${AWS_SIGV4_ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export interface PresignAwsV4Input {
  readonly method: string;
  readonly canonicalUri: string;
  /** Query parameters the request carries besides the `X-Amz-*` ones this adds. */
  readonly query?: readonly (readonly [string, string])[];
  /**
   * Headers the client is **required** to send exactly, `host` included. Signing one binds it: a
   * `content-length` here makes the URL accept only that many bytes, and an
   * `x-amz-checksum-sha256` makes the store refuse bytes with another digest.
   */
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresSeconds: number;
  readonly region: string;
  readonly service: string;
  readonly credentials: AwsCredentials;
  readonly now: Date;
}

export interface PresignedAwsV4 {
  /** The full query string to append after `?`, `X-Amz-Signature` last. */
  readonly query: string;
  readonly signature: string;
  readonly amzDate: string;
}

/**
 * The query-string ("presigned URL") form. The credential, date, expiry and signed-header list
 * travel in the query; the payload is `UNSIGNED-PAYLOAD`; the signature is appended last and is
 * not part of what it signs.
 */
export function presignAwsV4(input: PresignAwsV4Input): PresignedAwsV4 {
  if (
    !Number.isInteger(input.expiresSeconds) ||
    input.expiresSeconds < 1 ||
    input.expiresSeconds > AWS_PRESIGN_MAX_EXPIRES_SECONDS
  ) {
    throw new Error(
      `a presigned URL expires in 1..${AWS_PRESIGN_MAX_EXPIRES_SECONDS.toString()} seconds; got ${String(input.expiresSeconds)}`,
    );
  }
  const { amzDate, dateStamp } = amzDateStamps(input.now);
  const scope = credentialScope(dateStamp, input.region, input.service);
  const { canonical, signed } = canonicalizeHeaders(input.headers);
  const params: (readonly [string, string])[] = [
    ...(input.query ?? []),
    ["X-Amz-Algorithm", AWS_SIGV4_ALGORITHM],
    ["X-Amz-Credential", `${input.credentials.accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", input.expiresSeconds.toString()],
    ["X-Amz-SignedHeaders", signed],
  ];
  if (input.credentials.sessionToken !== undefined) {
    params.push(["X-Amz-Security-Token", input.credentials.sessionToken]);
  }
  const query = canonicalQueryString(params);
  const canonicalRequest = [
    input.method.toUpperCase(),
    input.canonicalUri,
    query,
    canonical,
    signed,
    AWS_UNSIGNED_PAYLOAD,
  ].join("\n");
  const signature = signatureFor({
    canonicalRequest,
    amzDate,
    dateStamp,
    region: input.region,
    service: input.service,
    secretAccessKey: input.credentials.secretAccessKey,
  });
  return { query: `${query}&X-Amz-Signature=${signature}`, signature, amzDate };
}
