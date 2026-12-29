import { describe, expect, it } from "vitest";

import {
  buildDeleteObjectsXml,
  buildDeleteVersionsXml,
  parseBucketVersioning,
  parseDeleteResult,
  parseDeleteVersionsResult,
  parseListObjectVersions,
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

describe("versioning documents", () => {
  it("reads a bucket's versioning state, an absent Status being a bucket never versioned", () => {
    expect(
      parseBucketVersioning(
        `<?xml version="1.0"?><VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>`,
      ),
    ).toBe("unversioned");
    expect(
      parseBucketVersioning(
        "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>",
      ),
    ).toBe("enabled");
    expect(
      parseBucketVersioning(
        "<VersioningConfiguration><Status>Suspended</Status><MfaDelete>Disabled</MfaDelete></VersioningConfiguration>",
      ),
    ).toBe("suspended");
    expect(() =>
      parseBucketVersioning(
        "<VersioningConfiguration><Status>Odd</Status></VersioningConfiguration>",
      ),
    ).toThrow(/status/);
    expect(() => parseBucketVersioning("<Error><Code>X</Code></Error>")).toThrow(
      /VersioningConfiguration/,
    );
  });

  it("lists versions and delete markers in document order, decoding keys", () => {
    const page = parseListObjectVersions(
      `<ListVersionsResult><IsTruncated>true</IsTruncated><NextKeyMarker>a&amp;b</NextKeyMarker>` +
        `<NextVersionIdMarker>v2</NextVersionIdMarker>` +
        `<Version><Key>a&amp;b</Key><VersionId>v3</VersionId><IsLatest>false</IsLatest><Size>1</Size></Version>` +
        `<DeleteMarker><Key>a&amp;b</Key><VersionId>v4</VersionId><IsLatest>true</IsLatest></DeleteMarker>` +
        `<Version><Key>a&amp;b</Key><VersionId>v2</VersionId><Size>1</Size></Version></ListVersionsResult>`,
    );
    expect(page.versions).toEqual([
      { key: "a&b", versionId: "v3", deleteMarker: false, isLatest: false, size: 1 },
      { key: "a&b", versionId: "v4", deleteMarker: true, isLatest: true, size: 0 },
      { key: "a&b", versionId: "v2", deleteMarker: false, isLatest: false, size: 1 },
    ]);
    expect(page.nextKeyMarker).toBe("a&b");
    expect(page.nextVersionIdMarker).toBe("v2");
  });

  it("refuses a truncated version listing with no marker, and a version with no id", () => {
    expect(() =>
      parseListObjectVersions(
        "<ListVersionsResult><IsTruncated>true</IsTruncated></ListVersionsResult>",
      ),
    ).toThrow(/key marker/);
    expect(() =>
      parseListObjectVersions(
        "<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>k</Key></Version></ListVersionsResult>",
      ),
    ).toThrow(/version id/);
    expect(() =>
      parseListObjectVersions(
        "<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>k</Key><VersionId>v1</VersionId></Version></ListVersionsResult>",
      ),
    ).toThrow(/readable size/);
  });

  it("names each version to delete, escaped, and reads the per-version answer", () => {
    expect(buildDeleteVersionsXml([{ key: "a<b", versionId: "v&1" }])).toBe(
      `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>false</Quiet><Object><Key>a&lt;b</Key><VersionId>v&amp;1</VersionId></Object></Delete>`,
    );
    expect(
      parseDeleteVersionsResult(
        "<DeleteResult><Deleted><Key>k</Key><VersionId>v1</VersionId></Deleted>" +
          "<Error><Key>k</Key><VersionId>v2</VersionId><Code>AccessDenied</Code></Error></DeleteResult>",
      ),
    ).toEqual({
      deleted: [{ key: "k", versionId: "v1" }],
      errors: [{ key: "k", versionId: "v2", code: "AccessDenied" }],
    });
  });
});
