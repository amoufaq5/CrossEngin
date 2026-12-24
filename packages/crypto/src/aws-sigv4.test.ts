import { describe, expect, it } from "vitest";

import {
  AWS_EMPTY_PAYLOAD_SHA256,
  AWS_UNSIGNED_PAYLOAD,
  awsUriEncode,
  canonicalQueryString,
  presignAwsV4,
  signAwsV4,
  signAwsV4Headers,
  type AwsCredentials,
} from "./aws-sigv4.js";
import { sha256 } from "./hashing.js";

/**
 * The worked examples from AWS's "Signature Calculations for the Authorization Header: Transferring
 * Payload in a Single Chunk" and "Authenticating Requests: Using Query Parameters" pages for S3.
 * Every expected signature below is AWS's published value, not one computed by this code.
 */
const DOC_CREDENTIALS: AwsCredentials = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const DOC_NOW = new Date("2013-05-24T00:00:00Z");
const DOC_HOST = "examplebucket.s3.amazonaws.com";

function signatureOf(authorization: string | undefined): string {
  const match = /Signature=([0-9a-f]{64})$/.exec(authorization ?? "");
  if (match === null) throw new Error(`no signature in ${String(authorization)}`);
  return match[1] ?? "";
}

describe("AWS SigV4 known-answer vectors (S3 documentation)", () => {
  it("GET Object with a Range header", () => {
    const headers = signAwsV4Headers({
      method: "GET",
      canonicalUri: "/test.txt",
      canonicalQuery: "",
      headers: { host: DOC_HOST, range: "bytes=0-9" },
      payloadHash: AWS_EMPTY_PAYLOAD_SHA256,
      region: "us-east-1",
      service: "s3",
      credentials: DOC_CREDENTIALS,
      now: DOC_NOW,
    });
    expect(headers["authorization"]).toContain(
      "Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date",
    );
    expect(signatureOf(headers["authorization"])).toBe(
      "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("PUT Object with a key needing encoding and a storage-class header", () => {
    const payloadHash = sha256("Welcome to Amazon S3.");
    expect(payloadHash).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    const headers = signAwsV4Headers({
      method: "PUT",
      canonicalUri: `/${awsUriEncode("test$file.text", true)}`,
      canonicalQuery: "",
      headers: {
        date: "Fri, 24 May 2013 00:00:00 GMT",
        host: DOC_HOST,
        "x-amz-storage-class": "REDUCED_REDUNDANCY",
      },
      payloadHash,
      region: "us-east-1",
      service: "s3",
      credentials: DOC_CREDENTIALS,
      now: DOC_NOW,
    });
    expect(signatureOf(headers["authorization"])).toBe(
      "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
    );
  });

  it("GET Bucket lifecycle — a query name with no value", () => {
    const headers = signAwsV4Headers({
      method: "GET",
      canonicalUri: "/",
      canonicalQuery: canonicalQueryString([["lifecycle", ""]]),
      headers: { host: DOC_HOST },
      payloadHash: AWS_EMPTY_PAYLOAD_SHA256,
      region: "us-east-1",
      service: "s3",
      credentials: DOC_CREDENTIALS,
      now: DOC_NOW,
    });
    expect(signatureOf(headers["authorization"])).toBe(
      "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
    );
  });

  it("GET Bucket (List Objects) — query parameters sorted by name", () => {
    const headers = signAwsV4Headers({
      method: "GET",
      canonicalUri: "/",
      canonicalQuery: canonicalQueryString([
        ["prefix", "J"],
        ["max-keys", "2"],
      ]),
      headers: { host: DOC_HOST },
      payloadHash: AWS_EMPTY_PAYLOAD_SHA256,
      region: "us-east-1",
      service: "s3",
      credentials: DOC_CREDENTIALS,
      now: DOC_NOW,
    });
    expect(signatureOf(headers["authorization"])).toBe(
      "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
    );
  });

  it("presigned GET URL", () => {
    const presigned = presignAwsV4({
      method: "GET",
      canonicalUri: "/test.txt",
      headers: { host: DOC_HOST },
      expiresSeconds: 86_400,
      region: "us-east-1",
      service: "s3",
      credentials: DOC_CREDENTIALS,
      now: DOC_NOW,
    });
    expect(presigned.signature).toBe(
      "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
    expect(presigned.query).toBe(
      "X-Amz-Algorithm=AWS4-HMAC-SHA256" +
        "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request" +
        "&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host" +
        "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });
});

describe("awsUriEncode", () => {
  it("keeps the unreserved set and upper-cases everything else", () => {
    expect(awsUriEncode("aZ09-._~", false)).toBe("aZ09-._~");
    expect(awsUriEncode("a b+c*!'()", false)).toBe("a%20b%2Bc%2A%21%27%28%29");
    expect(awsUriEncode("é", false)).toBe("%C3%A9");
  });

  it("keeps a slash only in a path", () => {
    expect(awsUriEncode("t_1/files/a.pdf", true)).toBe("t_1/files/a.pdf");
    expect(awsUriEncode("t_1/files/a.pdf", false)).toBe("t_1%2Ffiles%2Fa.pdf");
  });
});

describe("presignAwsV4", () => {
  const base = {
    method: "PUT",
    canonicalUri: "/bucket/key",
    headers: { host: "s3.example.test" },
    expiresSeconds: 300,
    region: "auto",
    service: "s3",
    credentials: DOC_CREDENTIALS,
    now: DOC_NOW,
  };

  it("signs every header it is given, so a different content-length is a different URL", () => {
    const a = presignAwsV4({ ...base, headers: { ...base.headers, "content-length": "10" } });
    const b = presignAwsV4({ ...base, headers: { ...base.headers, "content-length": "11" } });
    expect(a.query).toContain("X-Amz-SignedHeaders=content-length%3Bhost");
    expect(a.signature).not.toBe(b.signature);
  });

  it("carries a session token in the query", () => {
    const p = presignAwsV4({
      ...base,
      credentials: { ...DOC_CREDENTIALS, sessionToken: "tok/en" },
    });
    expect(p.query).toContain("X-Amz-Security-Token=tok%2Fen");
  });

  it("refuses an expiry outside S3's bounds", () => {
    expect(() => presignAwsV4({ ...base, expiresSeconds: 0 })).toThrow(/1\.\.604800/);
    expect(() => presignAwsV4({ ...base, expiresSeconds: 604_801 })).toThrow(/1\.\.604800/);
    expect(() => presignAwsV4({ ...base, expiresSeconds: 1.5 })).toThrow();
  });

  it("names UNSIGNED-PAYLOAD as the constant S3 expects", () => {
    expect(AWS_UNSIGNED_PAYLOAD).toBe("UNSIGNED-PAYLOAD");
  });
});

describe("signAwsV4 (the SES shape)", () => {
  it("signs content-type, host, the payload hash and the date", () => {
    const headers = signAwsV4({
      method: "POST",
      path: "/v2/email/outbound-emails",
      host: "email.eu-west-1.amazonaws.com",
      payload: "{}",
      region: "eu-west-1",
      service: "ses",
      credentials: DOC_CREDENTIALS,
      now: DOC_NOW,
    });
    expect(headers["authorization"]).toContain(
      "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date",
    );
    expect(headers["x-amz-content-sha256"]).toBe(sha256("{}"));
  });
});
