import { describe, expect, it } from "vitest";
import { formatBp, formatGbp, groupThousands } from "./gb-format.js";

describe("gb-format", () => {
  it("groups thousands without locale data", () => {
    expect(groupThousands(0)).toBe("0");
    expect(groupThousands(999)).toBe("999");
    expect(groupThousands(1000)).toBe("1,000");
    expect(groupThousands(12_345_678)).toBe("12,345,678");
  });
  it("formats pence and basis points", () => {
    expect(formatGbp(0)).toBe("£0.00");
    expect(formatGbp(104_826)).toBe("£1,048.26");
    expect(formatGbp(-39_020)).toBe("-£390.20");
    expect(formatBp(185)).toBe("1.85%");
    expect(formatBp(800)).toBe("8%");
  });
});
