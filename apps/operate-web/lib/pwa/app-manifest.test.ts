import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { config as middlewareConfig } from "../../middleware";
import { APP_ICONS, PUBLIC_APP_PATHS, SERVICE_WORKER_PATH, appManifest } from "./app-manifest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const publicFile = (path: string): string => join(ROOT, "public", path);

/** Width and height from a PNG's IHDR chunk. */
function pngSize(path: string): { width: number; height: number } {
  const buf = readFileSync(path);
  expect(buf.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe("appManifest", () => {
  it("is installable: standalone, scoped to the whole console, with a 192 and a 512 icon", () => {
    const m = appManifest("en");
    expect(m).toMatchObject({
      id: "/",
      start_url: "/",
      scope: "/",
      display: "standalone",
      short_name: "CrossEngin",
      lang: "en",
      dir: "ltr",
    });
    const sizes = (m.icons ?? []).map((i) => i.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect((m.icons ?? []).some((i) => i.purpose === "maskable")).toBe(true);
  });

  it("describes the app in Arabic, right to left, for an Arabic reader", () => {
    const m = appManifest("ar");
    expect(m.lang).toBe("ar");
    expect(m.dir).toBe("rtl");
    expect(m.description).toMatch(/[\u0600-\u06FF]/);
  });

  it("names only icons that exist, at the size it claims", () => {
    for (const icon of APP_ICONS) {
      const [w, h] = String(icon.sizes).split("x").map(Number);
      expect(pngSize(publicFile(icon.src))).toEqual({ width: w, height: h });
    }
    expect(pngSize(publicFile("/icons/apple-touch-icon.png"))).toEqual({ width: 180, height: 180 });
    expect(pngSize(publicFile("/icons/favicon-32.png"))).toEqual({ width: 32, height: 32 });
  });
});

describe("the session gate and the install files", () => {
  const matchers = middlewareConfig.matcher.map((m) => new RegExp(`^${m}$`));
  const gated = (path: string): boolean => matchers.some((re) => re.test(path));

  it("lets every install file through with no session", () => {
    for (const prefix of PUBLIC_APP_PATHS) {
      const path = prefix.endsWith("/") ? `${prefix}icon-192.png` : prefix;
      expect(gated(path), path).toBe(false);
    }
  });

  it("still gates the console's pages and its API proxy", () => {
    for (const path of ["/", "/e/accounts", "/api/v1/accounts", "/settings", "/swx", "/iconsx"]) {
      expect(gated(path), path).toBe(true);
    }
  });

  it("every file the service worker precaches is one the gate lets through", () => {
    const sw = readFileSync(publicFile(SERVICE_WORKER_PATH), "utf8");
    const precache = /const PRECACHE = \[([^\]]*)\]/.exec(sw)?.[1] ?? "";
    const offline = /const OFFLINE_PAGE = "([^"]+)"/.exec(sw)?.[1];
    const paths = [...precache.matchAll(/"([^"]+)"/g)]
      .map((x) => x[1])
      .concat(offline === undefined ? [] : [offline]);
    expect(paths.length).toBeGreaterThan(1);
    for (const path of paths) {
      if (path === "OFFLINE_PAGE") continue;
      expect(gated(path), path).toBe(false);
    }
  });
});

/** Loads public/sw.js against a fake worker global and returns its listeners. */
function loadWorker() {
  const listeners: Record<string, (event: unknown) => void> = {};
  const stored = new Map<string, string>();
  const opened: string[] = [];
  const deleted: string[] = [];
  let network: () => Promise<unknown> = () => Promise.resolve("network");
  const self = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners[type] = fn;
    },
    skipWaiting: () => Promise.resolve(),
    clients: { claim: () => Promise.resolve() },
  };
  const caches = {
    open: (name: string) => {
      opened.push(name);
      return Promise.resolve({
        addAll: (urls: string[]) => (urls.forEach((u) => stored.set(u, name)), Promise.resolve()),
      });
    },
    keys: () => Promise.resolve(["crossengin-shell-v0", "crossengin-shell-v1"]),
    delete: (key: string) => (deleted.push(key), Promise.resolve(true)),
    match: (url: string) => Promise.resolve(stored.has(url) ? `cached:${url}` : undefined),
  };
  const context = vm.createContext({
    self,
    caches,
    fetch: () => network(),
    Response: { error: () => "error-response" },
  });
  vm.runInContext(readFileSync(publicFile(SERVICE_WORKER_PATH), "utf8"), context);
  return {
    listeners,
    stored,
    opened,
    deleted,
    failNetwork: () => {
      network = () => Promise.reject(new TypeError("offline"));
    },
  };
}

async function dispatch(
  listener: (event: unknown) => void,
  event: Record<string, unknown>,
): Promise<unknown> {
  let waited: Promise<unknown> | undefined;
  let responded: Promise<unknown> | undefined;
  listener({
    ...event,
    waitUntil: (p: Promise<unknown>) => (waited = p),
    respondWith: (p: Promise<unknown>) => (responded = p),
  });
  await waited;
  return responded === undefined ? undefined : await responded;
}

describe("the service worker", () => {
  it("stores only the public shell files when it installs, and drops an older cache when it activates", async () => {
    const w = loadWorker();
    await dispatch(w.listeners.install!, {});
    expect([...w.stored.keys()].sort()).toEqual([
      "/icons/icon-192.png",
      "/icons/mark.svg",
      "/offline.html",
    ]);
    await dispatch(w.listeners.activate!, {});
    expect(w.deleted).toEqual(["crossengin-shell-v0"]);
  });

  it("leaves every request that is not a page navigation to the browser", async () => {
    const w = loadWorker();
    for (const request of [
      { mode: "cors", method: "GET", url: "/api/v1/accounts" },
      { mode: "navigate", method: "POST", url: "/login" },
      { mode: "no-cors", method: "GET", url: "/_next/static/x.js" },
    ]) {
      expect(await dispatch(w.listeners.fetch!, { request })).toBeUndefined();
    }
  });

  it("serves a navigation from the network, and the offline page only when the network cannot be reached", async () => {
    const w = loadWorker();
    await dispatch(w.listeners.install!, {});
    const request = { mode: "navigate", method: "GET", url: "/e/accounts" };
    expect(await dispatch(w.listeners.fetch!, { request })).toBe("network");
    w.failNetwork();
    expect(await dispatch(w.listeners.fetch!, { request })).toBe("cached:/offline.html");
  });
});
