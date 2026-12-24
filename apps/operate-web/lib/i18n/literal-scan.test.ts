import { describe, expect, it } from "vitest";

import { isHumanText, scanSource } from "./literal-scan";

const scan = (code: string) => scanSource("x.tsx", code).map((f) => f.text);

describe("isHumanText", () => {
  it("tells a sentence from a code", () => {
    expect(isHumanText("Save settings")).toBe(true);
    expect(isHumanText("Loading…")).toBe(true);
    for (const code of [
      "pending_deletion",
      "application/json",
      "x-api-key",
      "en-US",
      "common.save",
      "flex gap-2",
      "{YYYY}",
    ]) {
      expect(isHumanText(code), code).toBe(false);
    }
  });
});

describe("scanSource", () => {
  it("finds English in JSX text, a visible attribute and a string handed to state", () => {
    const found = scan(
      `export function P() { const [m, setM] = useState(""); setM("Could not save the record"); return <div title="Close panel"><p>Hello there</p></div>; }`,
    );
    expect(found).toContain("Hello there");
    expect(found).toContain("Close panel");
    expect(found).toContain("Could not save the record");
  });

  it("passes technical attributes, translated text and exempted lines", () => {
    const found = scan(`export function P() {
      // i18n-exempt: a product name
      const brand = "CrossEngin Operate";
      return <div className="flex gap-2" data-testid="row"><p>{tr("common.save")}</p></div>;
    }`);
    expect(found).toEqual([]);
  });
});

describe("scanSource — arrows and prose-named properties", () => {
  it("finds a bare arrow in JSX text, which points back in Arabic, unless its element mirrors it", () => {
    const kinds = (code: string) => scanSource("x.tsx", code).map((f) => f.kind);
    expect(kinds(`export const P = () => <a href="/e">← {label}</a>;`)).toEqual(["jsx_arrow"]);
    expect(kinds(`export const P = () => <span>{a} → {b}</span>;`)).toEqual(["jsx_arrow"]);
    expect(
      kinds(`export const P = () => <span className="ms-auto rtl:-scale-x-100">→</span>;`),
    ).toEqual([]);
    expect(kinds(`export const P = () => <span>{a} {forwardArrow()} {b}</span>;`)).toEqual([]);
  });

  it("reads a label-like property's value as prose even when it looks like a header name", () => {
    expect(scan(`const R = [{ value: "ap", label: "Asia-Pacific" }];`)).toEqual(["Asia-Pacific"]);
    expect(scan(`const H = { "Content-Type": "application/json" };`)).toEqual([]);
    expect(
      scan(`const O = F.map((f) => ({ value: f, label: f === "" ? "default" : f }));`),
    ).toEqual(["default"]);
  });
});
