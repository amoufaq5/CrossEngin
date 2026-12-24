import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { SERVICE_WORKER_PATH } from "./app-manifest";
import {
  base64UrlToBytes,
  pushSupport,
  sameApplicationServerKey,
  type PushEnvironment,
} from "./web-push";

const DESKTOP: PushEnvironment = {
  userAgent:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  maxTouchPoints: 0,
  navigatorStandalone: undefined,
  displayModeStandalone: false,
  hasServiceWorker: true,
  hasPushManager: true,
  hasNotification: true,
};
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";

describe("pushSupport", () => {
  it("is supported in a desktop browser with the three APIs", () => {
    expect(pushSupport(DESKTOP)).toBe("supported");
  });

  it("asks an iPhone or iPad tab to install the console first, and supports it once installed", () => {
    expect(pushSupport({ ...DESKTOP, userAgent: IPHONE_UA, hasPushManager: false })).toBe(
      "needs_install",
    );
    expect(pushSupport({ ...DESKTOP, userAgent: IPHONE_UA, navigatorStandalone: true })).toBe(
      "supported",
    );
  });

  it("is unsupported without the Push API, a service worker or notifications", () => {
    expect(pushSupport({ ...DESKTOP, hasPushManager: false })).toBe("unsupported");
    expect(pushSupport({ ...DESKTOP, hasServiceWorker: false })).toBe("unsupported");
    expect(pushSupport({ ...DESKTOP, hasNotification: false })).toBe("unsupported");
  });
});

describe("the server key", () => {
  const KEY =
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";

  it("decodes base64url to the 65-byte point a browser's applicationServerKey takes", () => {
    const bytes = base64UrlToBytes(KEY);
    expect(bytes.length).toBe(65);
    expect(bytes[0]).toBe(0x04);
  });

  it("tells a subscription made under this key from one made under another", () => {
    const same = base64UrlToBytes(KEY).buffer;
    expect(sameApplicationServerKey(same, KEY)).toBe(true);
    const other = new Uint8Array(base64UrlToBytes(KEY));
    other[10] = (other[10] ?? 0) ^ 1;
    expect(sameApplicationServerKey(other.buffer, KEY)).toBe(false);
    expect(sameApplicationServerKey(null, KEY)).toBe(false);
  });
});

/** Loads public/sw.js against a fake worker global, with the notification APIs the push handlers use. */
function loadWorker() {
  const listeners: Record<string, (event: unknown) => void> = {};
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const self = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners[type] = fn;
    },
    location: { origin: "https://erp.example.test" },
    registration: {
      showNotification: (title: string, options: Record<string, unknown>) => (
        shown.push({ title, options }),
        Promise.resolve()
      ),
    },
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve([]),
      openWindow: (url: string) => (opened.push(url), Promise.resolve(null)),
    },
  };
  const context = vm.createContext({
    self,
    caches: {},
    fetch: () => Promise.resolve(),
    Response: {},
    URL,
  });
  vm.runInContext(
    readFileSync(
      join(
        fileURLToPath(new URL("../../", import.meta.url)),
        "public",
        SERVICE_WORKER_PATH.slice(1),
      ),
      "utf8",
    ),
    context,
  );
  return { listeners, shown, opened };
}

async function dispatch(
  listener: (event: unknown) => void,
  event: Record<string, unknown>,
): Promise<void> {
  let waited: Promise<unknown> | undefined;
  listener({ ...event, waitUntil: (p: Promise<unknown>) => (waited = p) });
  await waited;
}

describe("the service worker's push handlers", () => {
  it("shows the fixed line in the payload's language, never the payload's own words", async () => {
    const w = loadWorker();
    const payload = {
      v: 1,
      title: "Invoice INV-7 rejected",
      body: "Customer Acme owes 400.00",
      path: "/e/invoices/7",
      lang: "ar",
    };
    await dispatch(w.listeners.push!, { data: { json: () => payload } });
    expect(w.shown).toHaveLength(1);
    expect(w.shown[0]?.title).toBe("CrossEngin");
    expect(w.shown[0]?.options).toMatchObject({
      body: "لديك إشعار جديد في CrossEngin.",
      dir: "rtl",
      tag: "crossengin-notice",
      data: { path: "/e/invoices/7" },
    });
    expect(JSON.stringify(w.shown)).not.toContain("Acme");
  });

  it("still shows the fixed line for a push it cannot read, opening the inbox", async () => {
    const w = loadWorker();
    await dispatch(w.listeners.push!, {
      data: {
        json: () => {
          throw new Error("not json");
        },
      },
    });
    await dispatch(w.listeners.push!, { data: null });
    expect(w.shown.map((s) => s.options["body"])).toEqual([
      "You have a new notification in CrossEngin.",
      "You have a new notification in CrossEngin.",
    ]);
    expect(
      w.shown.every((s) => (s.options["data"] as { path: string }).path === "/notifications"),
    ).toBe(true);
  });

  it("opens only a path in this console when a notification is tapped", async () => {
    const w = loadWorker();
    for (const [path, expected] of [
      ["/chat?channel=a&message=b", "https://erp.example.test/chat?channel=a&message=b"],
      ["//evil.test/x", "https://erp.example.test/notifications"],
      ["https://evil.test/", "https://erp.example.test/notifications"],
    ] as const) {
      await dispatch(w.listeners.notificationclick!, {
        notification: { close: () => undefined, data: { path } },
      });
      expect(w.opened.at(-1)).toBe(expected);
    }
  });
});
