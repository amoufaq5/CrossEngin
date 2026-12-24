import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  SETTINGS_CATEGORIES,
  SETTINGS_CHANNELS,
  categoryLocked,
  codeChannelsOf,
  pushColumnShown,
  settingsChannelsFor,
  cellOf,
  channelConfigured,
  expectationOf,
  type PreferenceGrid,
  type ResolvedPreference,
} from "./notification-settings";

const TEMPLATES = fileURLToPath(
  new URL("../../../packages/notifications/src/templates.ts", import.meta.url),
);
const CHANNELS = fileURLToPath(
  new URL("../../../packages/notifications/src/channels.ts", import.meta.url),
);
const STORE = fileURLToPath(
  new URL("../../operate-server/src/preference-store.ts", import.meta.url),
);

function members(file: string, constant: string): string[] {
  const m = new RegExp(`export const ${constant} = \\[([^\\]]*)\\]`).exec(
    readFileSync(file, "utf8"),
  );
  expect(m, constant).not.toBeNull();
  return [...(m?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((x) => x[1] ?? "");
}

describe("the page's vocabulary against the contract", () => {
  it("lists every category the contract has, so no kind of notice is missing from the page", () => {
    expect([...SETTINGS_CATEGORIES].sort()).toEqual(
      members(TEMPLATES, "CONTENT_CATEGORIES").sort(),
    );
  });

  it("lists only channels the contract has", () => {
    const contract = members(CHANNELS, "NOTIFICATION_CHANNELS");
    for (const channel of settingsChannelsFor(true)) expect(contract).toContain(channel);
  });

  it("sends only expectations the store accepts", () => {
    const store = members(STORE, "PREFERENCE_EXPECTATIONS");
    const sent = new Set<string>();
    for (const from of ["stored", "default"] as const) {
      for (const optedIn of [true, false]) sent.add(expectationOf(cell({ from, optedIn })));
    }
    for (const e of sent) expect(store).toContain(e);
  });
});

function cell(over: Partial<ResolvedPreference> = {}): ResolvedPreference {
  return {
    category: "marketing",
    channel: "email",
    optedIn: false,
    from: "default",
    default: false,
    suppressible: true,
    ...over,
  };
}

function grid(
  resolved: ResolvedPreference[],
  configuredChannels: string[] | null = ["in_app"],
): PreferenceGrid {
  return { updatedAt: "2026-01-01T00:00:00.000Z", resolved, configuredChannels };
}

describe("expectationOf", () => {
  it("reads a default as no stored row and a stored value as that value", () => {
    expect(expectationOf(cell({ from: "default", optedIn: true }))).toBe("absent");
    expect(expectationOf(cell({ from: "default", optedIn: false }))).toBe("absent");
    expect(expectationOf(cell({ from: "stored", optedIn: true }))).toBe("opted_in");
    expect(expectationOf(cell({ from: "stored", optedIn: false }))).toBe("opted_out");
  });
});

describe("channelConfigured", () => {
  it("never reports in-app missing, and says null when the server did not say", () => {
    expect(channelConfigured(grid([], null), "in_app")).toBe(true);
    expect(channelConfigured(grid([], null), "sms")).toBeNull();
    expect(channelConfigured(grid([], ["in_app"]), "email")).toBe(false);
    expect(channelConfigured(grid([], ["in_app", "email"]), "email")).toBe(true);
  });
});

describe("cellOf and categoryLocked", () => {
  it("finds a cell and locks a category the server says is not suppressible", () => {
    const g = grid([
      cell({ category: "security_alert", channel: "sms", optedIn: true, suppressible: false }),
      cell({ category: "marketing", channel: "sms" }),
    ]);
    expect(cellOf(g, "security_alert", "sms")?.optedIn).toBe(true);
    expect(cellOf(g, "security_alert", "email")).toBeNull();
    expect(categoryLocked(g, "security_alert")).toBe(true);
    expect(categoryLocked(g, "marketing")).toBe(false);
  });
});

describe("the push column (ADR-0583)", () => {
  it("is shown only when push is configured and the person has a subscribed browser", () => {
    expect(pushColumnShown(null)).toBe(false);
    expect(pushColumnShown({ configured: false, subscriptions: 2 })).toBe(false);
    expect(pushColumnShown({ configured: true, subscriptions: 0 })).toBe(false);
    expect(pushColumnShown({ configured: true, subscriptions: 1 })).toBe(true);
  });

  it("comes after the three columns always shown", () => {
    expect(settingsChannelsFor(false)).toEqual([...SETTINGS_CHANNELS]);
    expect(settingsChannelsFor(true)).toEqual([...SETTINGS_CHANNELS, "push_mobile"]);
  });
});

describe("codeChannelsOf (ADR-0583)", () => {
  const own = { phoneE164: "+97142345678", confirmed: false, pendingCode: null } as const;
  it("reads the server's channels, and an older server's answer as a text when available", () => {
    expect(codeChannelsOf({ ...own, verification: "available", codeChannels: ["voice"] })).toEqual([
      "voice",
    ]);
    expect(codeChannelsOf({ ...own, verification: "available" })).toEqual(["sms"]);
    expect(codeChannelsOf({ ...own, verification: "unavailable" })).toEqual([]);
  });
});
