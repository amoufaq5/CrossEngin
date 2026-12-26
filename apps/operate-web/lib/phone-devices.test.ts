import { describe, expect, it } from "vitest";

import { parsePhoneDeviceList } from "./phone-devices";

describe("parsePhoneDeviceList (ADR-0633)", () => {
  it("reads the listing and drops a device it cannot represent", () => {
    const parsed = parsePhoneDeviceList({
      configured: "expo",
      devices: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          provider: "expo",
          label: "Work phone",
          tokenEnding: "xxxxx]",
          registeredAt: "2026-12-25T10:00:00.000Z",
          refreshedAt: "2026-12-25T11:00:00.000Z",
        },
        { id: "x", provider: "sms", tokenEnding: "abc", registeredAt: "a", refreshedAt: "b" },
        null,
      ],
    });
    expect(parsed.configured).toBe("expo");
    expect(parsed.devices).toHaveLength(1);
    expect(parsed.devices[0]?.label).toBe("Work phone");
  });

  it("answers no provider and no devices for a server that sends no phone notifications", () => {
    expect(parsePhoneDeviceList({ configured: null, devices: [] })).toEqual({
      configured: null,
      devices: [],
    });
    expect(parsePhoneDeviceList(null)).toEqual({ configured: null, devices: [] });
  });

  it("never carries a token, only the ending the server sent", () => {
    const parsed = parsePhoneDeviceList({
      configured: "apns",
      devices: [
        {
          id: "00000000-0000-4000-8000-000000000002",
          provider: "apns",
          label: "",
          token: "a".repeat(64),
          tokenEnding: "aaaaaa",
          registeredAt: "2026-12-25T10:00:00.000Z",
          refreshedAt: "2026-12-25T10:00:00.000Z",
        },
      ],
    });
    expect(JSON.stringify(parsed)).not.toContain("a".repeat(64));
    expect(parsed.devices[0]?.label).toBeNull();
  });
});
