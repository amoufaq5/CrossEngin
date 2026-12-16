import { describe, expect, it } from "vitest";

import {
  buildDeleteObjectsXml,
  parseDeleteResult,
  parseErrorCode,
  parseListObjectsV2,
  xmlDecode,
  xmlEscape,
} from "./s3-xml.js";

describe("parseListObjectsV2", () => {
  it("reads keys, sizes and the continuation token, decoding entities", () => {
    const page = parseListObjectsV2(
      `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
        `<Name>b</Name><IsTruncated>true</IsTruncated><NextContinuationToken>tok&amp;1</NextContinuationToken>` +
        `<Contents><Key>t_1/a&amp;b.pdf</Key><Size>12</Size></Contents>` +
        `<Contents><Key>t_1/c&lt;d</Key><Size>0</Size></Contents></ListBucketResult>`,
    );
    expect(page.objects).toEqual([
      { key: "t_1/a&b.pdf", size: 12 },
      { key: "t_1/c<d", size: 0 },
    ]);
    expect(page.nextContinuationToken).toBe("tok&1");
  });

  it("answers no token on the last page", () => {
    const page = parseListObjectsV2(
      "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
    );
    expect(page).toEqual({ objects: [], nextContinuationToken: null });
  });

  it("refuses a truncated page with no token rather than reading it as the last", () => {
    expect(() =>
      parseListObjectsV2("<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>"),
    ).toThrow(/continuation token/);
  });

  it("refuses an object with no readable size", () => {
    expect(() =>
      parseListObjectsV2(
        "<ListBucketResult><Contents><Key>k</Key><Size>x</Size></Contents></ListBucketResult>",
      ),
    ).toThrow(/size/);
  });

  it("refuses a document that is not a listing", () => {
    expect(() => parseListObjectsV2("<Error><Code>AccessDenied</Code></Error>")).toThrow();
  });
});

describe("DeleteObjects", () => {
  it("escapes keys in the request body", () => {
    expect(buildDeleteObjectsXml(["a&b", "<c>"])).toContain(
      "<Object><Key>a&amp;b</Key></Object><Object><Key>&lt;c&gt;</Key></Object>",
    );
  });

  it("reads deleted keys and per-key errors", () => {
    const r = parseDeleteResult(
      "<DeleteResult><Deleted><Key>a&amp;b</Key></Deleted>" +
        "<Error><Key>c</Key><Code>AccessDenied</Code><Message>no</Message></Error></DeleteResult>",
    );
    expect(r.deleted).toEqual(["a&b"]);
    expect(r.errors).toEqual([{ key: "c", code: "AccessDenied" }]);
  });
});

describe("xml helpers", () => {
  it("round-trips escape and decode, including numeric references", () => {
    expect(xmlDecode(xmlEscape(`a&b<c>"d'e`))).toBe(`a&b<c>"d'e`);
    expect(xmlDecode("&#65;&#x42;")).toBe("AB");
  });

  it("reads an error code", () => {
    expect(parseErrorCode("<Error><Code>NoSuchBucket</Code></Error>")).toBe("NoSuchBucket");
    expect(parseErrorCode("not xml")).toBeNull();
  });
});
