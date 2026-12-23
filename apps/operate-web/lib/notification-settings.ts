// The notification-settings page's contract with the preference routes and the own-phone route
// (ADR-0569). Every request goes through this app's /api proxy, which turns the session cookie into
// the API's bearer token, so the subject is always the signed-in person and never anything this
// module sends.
//
// What is **not** restated here, deliberately: the defaults, which categories can be switched off,
// and the phone-number format. The read route answers each (category, channel) with its current
// value, its default and whether it is suppressible, and the phone route answers a number it cannot
// use with `phone_number_invalid` — so the page renders the server's answers rather than a second
// spelling of them that could drift. The one vocabulary held here is which rows and columns the page
// shows, because the page has to be laid out before anything loads; `notification-settings.test.ts`
// holds it against the server's enums, read as text.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

/**
 * The categories the page lists, most important first. Every category the contract has — a person
 * should see the ones they cannot switch off too, with the reason, or the page would read as if
 * security alerts were not sent at all.
 */
export const SETTINGS_CATEGORIES = [
  "security_alert",
  "transactional",
  "system_notice",
  "operational_digest",
  "marketing",
] as const;
export type SettingsCategory = (typeof SETTINGS_CATEGORIES)[number];

/**
 * The channels the page lists. Three of the contract's six: push needs a device registration this
 * console cannot make, a webhook is an integration rather than a person's choice, and a voice call is
 * reserved for paging. They still exist in the grid the server serves; the page simply does not
 * offer them.
 */
export const SETTINGS_CHANNELS = ["in_app", "email", "sms"] as const;
export type SettingsChannel = (typeof SETTINGS_CHANNELS)[number];

export interface ResolvedPreference {
  readonly category: string;
  readonly channel: string;
  readonly optedIn: boolean;
  readonly from: "stored" | "default";
  readonly default: boolean;
  readonly suppressible: boolean;
}

export interface PreferenceGrid {
  readonly updatedAt: string;
  readonly resolved: readonly ResolvedPreference[];
  /** Channels with a sender configured on this deployment, or null when the server does not say. */
  readonly configuredChannels: readonly string[] | null;
}

/** What the person believes is stored, which an opt-in must name (the server's precondition). */
export type PreferenceExpectation = "absent" | "opted_in" | "opted_out";

export function cellOf(
  grid: PreferenceGrid,
  category: SettingsCategory,
  channel: SettingsChannel,
): ResolvedPreference | null {
  return grid.resolved.find((r) => r.category === category && r.channel === channel) ?? null;
}

/**
 * The precondition for a write, from what the page was shown. A default is "no row" — the server
 * reports `from: "default"` for exactly that — and a stored value is that value.
 */
export function expectationOf(cell: ResolvedPreference): PreferenceExpectation {
  if (cell.from === "default") return "absent";
  return cell.optedIn ? "opted_in" : "opted_out";
}

/**
 * Whether this deployment has a sender for the channel: `true`, `false`, or `null` when the server
 * did not say. `in_app` is always delivered by the server itself, so it is never reported missing.
 */
export function channelConfigured(grid: PreferenceGrid, channel: SettingsChannel): boolean | null {
  if (channel === "in_app") return true;
  if (grid.configuredChannels === null) return null;
  return grid.configuredChannels.includes(channel);
}

/** Whether a row is locked on: a category no preference can switch off. */
export function categoryLocked(grid: PreferenceGrid, category: SettingsCategory): boolean {
  return SETTINGS_CHANNELS.some((channel) => cellOf(grid, category, channel)?.suppressible === false);
}

async function call<T>(method: "GET" | "PUT" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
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

const PREFERENCES = "/api/v1/notifications/preferences";
const PHONE = "/api/v1/account/phone";

export function getPreferenceGrid(): Promise<PreferenceGrid> {
  return call("GET", PREFERENCES);
}

/**
 * Sets one preference. The expectation is always sent: the server requires it for an opt-in (an
 * opt-in widens delivery, so it must name the value it replaces) and uses it for an opt-out too, so a
 * stale tab cannot silently undo another tab's change.
 */
export function setPreference(
  category: SettingsCategory,
  channel: SettingsChannel,
  optedIn: boolean,
  expect: PreferenceExpectation,
): Promise<{ readonly outcome: string }> {
  return call("PUT", `${PREFERENCES}/${category}/${channel}`, { optedIn, expect });
}

/** Removes a stored choice, so the default governs again. */
export function clearPreference(
  category: SettingsCategory,
  channel: SettingsChannel,
): Promise<{ readonly outcome: string }> {
  return call("DELETE", `${PREFERENCES}/${category}/${channel}`);
}

/**
 * The caller's number as the server sees it (ADR-0572): whether it is confirmed, whether a code is
 * waiting, and why a number cannot be confirmed on this deployment when it cannot. Texts go only to
 * a confirmed number.
 */
export interface OwnPhone {
  readonly phoneE164: string | null;
  readonly confirmed: boolean;
  readonly pendingCode: { readonly expiresAt: string; readonly attemptsLeft: number } | null;
  readonly verification: "available" | "sms_not_configured" | "unavailable";
}

/** What sending a code came to, as the set route reports it. */
export type CodeSend =
  | { readonly state: "sent"; readonly expiresAt: string }
  | { readonly state: "rate_limited"; readonly retryAfterSeconds: number }
  | { readonly state: "already_confirmed" }
  | { readonly state: "not_available"; readonly reason: "sms_not_configured" | "unavailable" }
  | { readonly state: "send_failed"; readonly errorCode: string | null };

export function getOwnPhone(): Promise<OwnPhone> {
  return call("GET", PHONE);
}

/** Sets (or, with null, clears) the caller's own number, on the premise of the one they were shown. */
export function setOwnPhone(
  phoneE164: string | null,
  expected: string | null,
): Promise<OwnPhone & { readonly outcome: string; readonly code?: CodeSend }> {
  return call("PUT", PHONE, { phoneE164, expected });
}

/** Asks for a new confirmation code for the number on record. */
export function sendPhoneCode(): Promise<{ readonly state: "sent"; readonly expiresAt: string }> {
  return call("POST", `${PHONE}/code`, {});
}

/** Confirms the number on record with the code a text carried. */
export function confirmPhone(code: string): Promise<OwnPhone> {
  return call("POST", `${PHONE}/confirmation`, { code });
}

const LANGUAGE = "/api/v1/account/language";

/** The language the caller's emails and texts are written in, or null for the workspace's. */
export function getOwnLanguage(): Promise<{ readonly locale: string | null; readonly languages: readonly string[] }> {
  return call("GET", LANGUAGE);
}

export function setOwnLanguage(locale: string | null): Promise<{ readonly locale: string | null }> {
  return call("PUT", LANGUAGE, { locale });
}
