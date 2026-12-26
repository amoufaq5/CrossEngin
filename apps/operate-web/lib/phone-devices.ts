import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

/**
 * The person's phone apps registered for push notifications (ADR-0624, ADR-0633), through
 * `/v1/account/devices`. A listing never carries a token, only its last six characters, so the
 * console removes a device by the id the listing shows; a phone app signing out removes its own by
 * token. A test send and registration are the app's own business and are not offered here.
 */

export const PHONE_PUSH_PROVIDERS = ["apns", "expo", "fcm"] as const;
export type PhonePushProvider = (typeof PHONE_PUSH_PROVIDERS)[number];

export interface PhoneDevice {
  readonly id: string;
  readonly provider: PhonePushProvider;
  readonly label: string | null;
  readonly tokenEnding: string;
  readonly registeredAt: string;
  readonly refreshedAt: string;
}

export interface PhoneDeviceList {
  /** The provider this server sends phone notifications through, or null when it sends none. */
  readonly configured: PhonePushProvider | null;
  readonly devices: readonly PhoneDevice[];
}

const DEVICES = "/api/v1/account/devices";

function isProvider(v: unknown): v is PhonePushProvider {
  return typeof v === "string" && (PHONE_PUSH_PROVIDERS as readonly string[]).includes(v);
}

/** Reads the server's answer field by field, so a shape this console does not know is dropped, not rendered. */
export function parsePhoneDeviceList(value: unknown): PhoneDeviceList {
  const body = (value ?? {}) as Record<string, unknown>;
  const configured = isProvider(body["configured"]) ? body["configured"] : null;
  const raw = Array.isArray(body["devices"]) ? (body["devices"] as unknown[]) : [];
  const devices: PhoneDevice[] = [];
  for (const item of raw) {
    const d = (item ?? {}) as Record<string, unknown>;
    if (
      typeof d["id"] !== "string" ||
      !isProvider(d["provider"]) ||
      typeof d["tokenEnding"] !== "string" ||
      typeof d["registeredAt"] !== "string" ||
      typeof d["refreshedAt"] !== "string"
    ) {
      continue;
    }
    devices.push({
      id: d["id"],
      provider: d["provider"],
      label: typeof d["label"] === "string" && d["label"].length > 0 ? d["label"] : null,
      tokenEnding: d["tokenEnding"],
      registeredAt: d["registeredAt"],
      refreshedAt: d["refreshedAt"],
    });
  }
  return { configured, devices };
}

async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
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
  return res.json();
}

export async function listPhoneDevices(): Promise<PhoneDeviceList> {
  return parsePhoneDeviceList(await call("GET", DEVICES));
}

/** Removes one of the person's own devices by its id; `false` when it was already gone. */
export async function removePhoneDevice(id: string): Promise<boolean> {
  const out = (await call("POST", `${DEVICES}/remove`, { id })) as { readonly outcome?: unknown };
  return out.outcome === "removed";
}
