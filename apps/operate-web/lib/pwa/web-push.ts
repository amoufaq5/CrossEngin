// Push notifications on this device (ADR-0579): the console's half of Web Push.
//
// A browser hands a web app a `PushSubscription` — an endpoint on the browser vendor's push service,
// a P-256 public key and an authentication secret — once the person grants notification permission,
// and only to a page whose service worker is registered. This module asks for that subscription with
// the server's VAPID public key (`applicationServerKey`), hands it to `/v1/account/push/subscription`,
// and takes it back on request. The server then sends every push encrypted to that key, and the
// service worker (`public/sw.js`) shows the one fixed line it carries.
//
// What is decided here and nowhere else: whether this browser can take push at all. Chrome, Edge,
// Firefox and Safari on macOS 13+ can in a tab; Safari on iPhone and iPad only once the console is
// installed to the home screen (iOS/iPadOS 16.4+), so a tab there is told to install it rather than
// shown a toggle that cannot work.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

import { SERVICE_WORKER_PATH } from "./app-manifest";
import { isIosDevice, isRunningStandalone, type InstallHintEnvironment } from "./ios-install-hint";

export type PushSupport =
  /** This browser can subscribe here. */
  | "supported"
  /** iPhone or iPad in a Safari tab: push needs the console installed to the home screen. */
  | "needs_install"
  /** No Push API, no service worker or no Notification API. */
  | "unsupported";

export interface PushEnvironment extends InstallHintEnvironment {
  readonly hasServiceWorker: boolean;
  readonly hasPushManager: boolean;
  readonly hasNotification: boolean;
}

export function pushSupport(env: PushEnvironment): PushSupport {
  if (isIosDevice(env) && !isRunningStandalone(env)) return "needs_install";
  return env.hasServiceWorker && env.hasPushManager && env.hasNotification
    ? "supported"
    : "unsupported";
}

export function readPushEnvironment(): PushEnvironment {
  const nav = navigator as Navigator & { readonly standalone?: boolean };
  return {
    userAgent: nav.userAgent,
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    navigatorStandalone: nav.standalone,
    displayModeStandalone:
      typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches,
    hasServiceWorker: "serviceWorker" in nav,
    hasPushManager: typeof window !== "undefined" && "PushManager" in window,
    hasNotification: typeof window !== "undefined" && "Notification" in window,
  };
}

/** A base64url key as the bytes `applicationServerKey` takes. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** Whether a subscription was made with this server key — after a key rotation it was not, and must be redone. */
export function sameApplicationServerKey(
  existing: ArrayBuffer | null | undefined,
  serverKey: string,
): boolean {
  if (existing === null || existing === undefined) return false;
  const a = new Uint8Array(existing);
  const b = base64UrlToBytes(serverKey);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export interface PushConfig {
  readonly configured: boolean;
  readonly applicationServerKey: string | null;
  /** How many browsers the person has subscribed in this workspace, this one included. */
  readonly subscriptions: number;
}

async function call<T>(method: "GET" | "PUT" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers:
      body === undefined
        ? { accept: "application/json" }
        : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

const PUSH = "/api/v1/account/push";

export function getPushConfig(): Promise<PushConfig> {
  return call("GET", PUSH);
}

/** This browser's service-worker registration, registering the console's worker if none is yet. */
async function registration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration("/");
  if (existing !== undefined) return existing;
  await navigator.serviceWorker.register(SERVICE_WORKER_PATH, { scope: "/" });
  return navigator.serviceWorker.ready;
}

/** This browser's current subscription, or null. Never asks for permission. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration("/");
  if (reg === undefined) return null;
  return reg.pushManager.getSubscription();
}

export type SubscribeResult =
  | { readonly kind: "subscribed"; readonly outcome: string; readonly evicted: number }
  | { readonly kind: "permission_denied" };

/**
 * Turns push on in this browser: asks for permission (the browser's own prompt, which only a click may
 * open), subscribes with the server's key — replacing a subscription made under a different key — and
 * hands the subscription to the server.
 */
export async function subscribeThisDevice(applicationServerKey: string): Promise<SubscribeResult> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return { kind: "permission_denied" };
  const reg = await registration();
  let sub = await reg.pushManager.getSubscription();
  if (
    sub !== null &&
    !sameApplicationServerKey(sub.options.applicationServerKey, applicationServerKey)
  ) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: base64UrlToBytes(applicationServerKey),
  });
  const json = sub.toJSON();
  const result = await call<{ readonly outcome: string; readonly evicted: number }>(
    "PUT",
    `${PUSH}/subscription`,
    {
      endpoint: json.endpoint,
      keys: { p256dh: json.keys?.["p256dh"], auth: json.keys?.["auth"] },
    },
  );
  return { kind: "subscribed", outcome: result.outcome, evicted: result.evicted };
}

/** Turns push off in this browser: the server forgets the endpoint first, then the browser drops it. */
export async function unsubscribeThisDevice(): Promise<void> {
  const sub = await currentSubscription();
  if (sub === null) return;
  await call("POST", `${PUSH}/subscription/remove`, { endpoint: sub.endpoint });
  await sub.unsubscribe();
}

export interface PushTestResult {
  readonly delivered: number;
  readonly gone: number;
  readonly failed: number;
  readonly devices: number;
}

/** Sends the fixed notice to every browser the person subscribed, so they can see it arrive. */
export function sendTestPush(locale: string): Promise<PushTestResult> {
  return call("POST", `${PUSH}/test`, { locale });
}
