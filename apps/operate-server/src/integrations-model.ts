import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";

import { aeadOpen, aeadSeal, ColumnSecretRefused, deriveWebhookSealingKey, parseWebhookSecret } from "@crossengin/crypto";
import { type WebhookEvent } from "@crossengin/sdk";

/**
 * Outbound integrations (ADR-0567): what a tenant administrator can connect the ERP to, and the
 * pure rules every other module of the feature reads — the destination kinds, the events an endpoint
 * may subscribe to, how a secret is sealed at rest, which URLs are refused before anything is sent,
 * and the three message shapes (a signed JSON webhook, a Slack Block Kit message, a Teams Adaptive
 * Card). No socket and no SQL here.
 */
export const INTEGRATION_ENDPOINT_KINDS = ["webhook", "slack", "teams"] as const;
export type IntegrationEndpointKind = (typeof INTEGRATION_ENDPOINT_KINDS)[number];

export function isIntegrationEndpointKind(value: unknown): value is IntegrationEndpointKind {
  return typeof value === "string" && (INTEGRATION_ENDPOINT_KINDS as readonly string[]).includes(value);
}

/**
 * The platform events (the sdk's `WEBHOOK_EVENTS`) this deployment actually produces, each from the
 * transaction of the membership write that caused it. The other fifteen of the eighteen are events no
 * route produces — billing of the tenant, deployments, the Architect — and an endpoint may not
 * subscribe to one, because a subscription to an event that never fires reads as a quiet integration
 * rather than a dead one.
 */
export const PRODUCED_PLATFORM_EVENTS = [
  "user.invited",
  "user.activated",
  "user.deactivated",
] as const satisfies readonly WebhookEvent[];
export type ProducedPlatformEvent = (typeof PRODUCED_PLATFORM_EVENTS)[number];

/** The record-event grammar `entityEventName` produces: `<entity>.<verb>`. */
export const RECORD_EVENT_PATTERN = /^[a-z0-9_]{1,80}\.[a-z0-9_]{1,80}$/;

/** The test event `POST …/test` sends; never produced by a write and never subscribable. */
export const TEST_EVENT = "integration.test";

/** The deployment secret the sealing keys derive from. Environment only, never argv (ADR-0301). */
export const INTEGRATIONS_SECRET_VAR = "WEBHOOK_SECRET";

export type IntegrationsSecretResolution =
  | { readonly ok: true; readonly secret: Uint8Array }
  | { readonly ok: false; readonly detail: string };

export function resolveIntegrationsSecret(env: Readonly<Record<string, string | undefined>>): IntegrationsSecretResolution {
  const raw = env[INTEGRATIONS_SECRET_VAR];
  if (raw === undefined || raw === "") {
    return { ok: false, detail: `${INTEGRATIONS_SECRET_VAR} is not set; it seals every endpoint's signing secret and every Slack or Teams URL at rest` };
  }
  try {
    return { ok: true, secret: parseWebhookSecret(raw) };
  } catch (err) {
    if (err instanceof ColumnSecretRefused) return { ok: false, detail: err.message };
    throw err;
  }
}

/**
 * Which sealed field a ciphertext belongs to; part of the AAD, so a URL moved into the secret column
 * (or back) does not open. A rotation moves the current secret's ciphertext into
 * `previous_secret_sealed` unchanged, so both secret columns open under `secret`.
 */
export type SealedField = "url" | "secret";

function aad(tenantId: string, endpointId: string, field: SealedField): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(["crossengin.integration.v1", tenantId, endpointId, field]));
}

/** Seals under the tenant's key, bound to the endpoint and the column, so a copied row does not open. */
export function sealIntegrationValue(secret: Uint8Array, tenantId: string, endpointId: string, field: SealedField, value: string): string {
  const sealed = aeadSeal(deriveWebhookSealingKey(secret, tenantId), new TextEncoder().encode(value), aad(tenantId, endpointId, field));
  return Buffer.from(sealed).toString("base64url");
}

/** `null` when the value does not open — a rotated `WEBHOOK_SECRET`, or a row copied from elsewhere. */
export function openIntegrationValue(secret: Uint8Array, tenantId: string, endpointId: string, field: SealedField, sealed: string): string | null {
  const opened = aeadOpen(deriveWebhookSealingKey(secret, tenantId), Buffer.from(sealed, "base64url"), aad(tenantId, endpointId, field));
  return opened === null ? null : new TextDecoder().decode(opened);
}

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function newEndpointId(): string {
  const bytes = randomBytes(24);
  let out = "whk_";
  for (const b of bytes) out += ALNUM[b % ALNUM.length];
  return out;
}

export function newDeliveryId(): string {
  return `whd_${randomBytes(16).toString("hex")}`;
}

/**
 * A signing secret, shown to the administrator once. Its own prefix so a leaked value is
 * recognisable; the HMAC key is the UTF-8 bytes of the whole string, which is what a receiver
 * configures.
 */
export function newSigningSecret(): string {
  return `ce_whs_${randomBytes(32).toString("base64url")}`;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** How long the previous secret keeps signing beside the new one after a rotation. */
export const SECRET_ROTATION_OVERLAP_MS = 24 * 60 * 60 * 1000;

/* ---------------------------------------------------------------- URL refusals (SSRF) */

export const ENDPOINT_URL_REFUSALS = [
  "url_malformed",
  "url_not_https",
  "url_has_credentials",
  "url_host_forbidden",
  "url_address_forbidden",
  "url_not_slack_webhook",
  "url_not_teams_webhook",
] as const;
export type EndpointUrlRefusal = (typeof ENDPOINT_URL_REFUSALS)[number];

export interface UrlPolicy {
  /** `--integrations-allow-loopback`: development only — admits http and loopback addresses. */
  readonly allowLoopback: boolean;
}

export type UrlCheck =
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly code: EndpointUrlRefusal; readonly detail: string };

function parseIpv4(ip: string): readonly number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : null;
}

function ipv4Blocked(o: readonly number[], allowLoopback: boolean): boolean {
  const [a = 0, b = 0] = o;
  if (a === 127) return !allowLoopback;
  return (
    a === 0 || // "this network"
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, including the 169.254.169.254 metadata service
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (o[2] ?? 0) === 0) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast and reserved, broadcast
  );
}

function expandIpv6(ip: string): readonly number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  const maybeV4 = s.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = parseIpv4(maybeV4);
    if (v4 === null) return null;
    tail = [((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0)];
    s = s.slice(0, lastColon + 1) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] === "" ? [] : (halves[0] ?? "").split(":");
  const rest = halves.length === 2 ? (halves[1] === "" ? [] : (halves[1] ?? "").split(":")) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 && missing !== 0) return null;
  const groups = [...head, ...Array<string>(Math.max(0, missing)).fill("0"), ...rest].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  if (tail.length === 2) {
    groups[6] = tail[0] ?? 0;
    groups[7] = tail[1] ?? 0;
  }
  return groups;
}

/**
 * Whether an address may be connected to. Private, loopback (unless the development flag), link-local
 * (the cloud metadata service lives there), carrier-grade NAT, multicast and reserved ranges are
 * refused, in both families; an IPv4-mapped or NAT64-embedded IPv6 address is judged by its IPv4.
 */
export function isForbiddenAddress(ip: string, policy: UrlPolicy): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const o = parseIpv4(ip);
    return o === null || ipv4Blocked(o, policy.allowLoopback);
  }
  if (family !== 6) return true;
  const g = expandIpv6(ip);
  if (g === null) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const embeddedV4 = (): readonly number[] => [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    if (g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return g7 === 1 ? !policy.allowLoopback : true; // :: and ::1
    return ipv4Blocked(embeddedV4(), policy.allowLoopback);
  }
  if (g0 === 0x64 && g1 === 0xff9b) return ipv4Blocked(embeddedV4(), policy.allowLoopback); // NAT64
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  return false;
}

const FORBIDDEN_HOST_SUFFIXES = [".localhost", ".internal", ".local", ".localdomain", ".home.arpa"];

function hostIsLoopbackName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost");
}

/**
 * The static half of the SSRF fence, run when an endpoint is saved and again before each delivery.
 * The dynamic half — every address the name resolves to — is checked at connection time by
 * `safeLookup`, so a name that resolves somewhere forbidden *later* is refused then.
 */
export function checkEndpointUrl(kind: IntegrationEndpointKind, raw: string, policy: UrlPolicy): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, code: "url_malformed", detail: "the URL could not be parsed" };
  }
  if (raw.length > 2048) return { ok: false, code: "url_malformed", detail: "the URL is longer than 2048 characters" };
  if (url.username !== "" || url.password !== "") {
    return { ok: false, code: "url_has_credentials", detail: "a URL carrying a user name or password is refused; put credentials in the receiver, not the URL" };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const literal = isIP(host) !== 0;
  const loopbackTarget = hostIsLoopbackName(host) || (literal && !isForbiddenAddress(host, { allowLoopback: true }) && isForbiddenAddress(host, { allowLoopback: false }));
  if (url.protocol !== "https:") {
    if (!(url.protocol === "http:" && policy.allowLoopback && loopbackTarget)) {
      return { ok: false, code: "url_not_https", detail: "only https URLs are accepted" };
    }
  }
  if (!literal) {
    if (hostIsLoopbackName(host)) {
      if (!policy.allowLoopback) return { ok: false, code: "url_host_forbidden", detail: `the host ${host} names this machine` };
    } else if (!host.includes(".") || FORBIDDEN_HOST_SUFFIXES.some((s) => host.endsWith(s)) || host === "metadata.google.internal") {
      return { ok: false, code: "url_host_forbidden", detail: `the host ${host} is not a public name` };
    }
  } else if (isForbiddenAddress(host, policy)) {
    return { ok: false, code: "url_address_forbidden", detail: `the address ${host} is private, loopback, link-local or reserved` };
  }
  if (kind === "slack" && !(policy.allowLoopback && loopbackTarget)) {
    if (host !== "hooks.slack.com" || !/^\/(services|workflows|triggers)\//.test(url.pathname)) {
      return { ok: false, code: "url_not_slack_webhook", detail: "a Slack connection takes an incoming-webhook URL on https://hooks.slack.com/services/…" };
    }
  }
  if (kind === "teams" && !(policy.allowLoopback && loopbackTarget)) {
    const teamsHost =
      host.endsWith(".webhook.office.com") ||
      host.endsWith(".logic.azure.com") ||
      host.endsWith(".powerplatform.com") ||
      host.endsWith(".api.powerplatform.com");
    if (!teamsHost) {
      return {
        ok: false,
        code: "url_not_teams_webhook",
        detail: "a Microsoft Teams connection takes a Workflows (Power Automate) webhook URL on *.logic.azure.com or *.powerplatform.com, or a legacy *.webhook.office.com connector URL",
      };
    }
  }
  return { ok: true, url };
}

/** What the console shows for a sealed URL: the scheme and host, never the path that carries the token. */
export function displayUrl(url: URL): string {
  return `${url.protocol}//${url.host}/…`;
}

/* ---------------------------------------------------------------- the event and its messages */

/** What a write produced, before it is fanned out to endpoints. */
export interface OutboundEvent {
  readonly event: string;
  readonly occurredAt: string;
  readonly tenantId: string;
  readonly sourceEntity: string | null;
  readonly sourceId: string | null;
  /** Shown in Slack and Teams: the record's type, its number or name (never a classified value), what happened. */
  readonly summary: EventSummary;
  /** The webhook body's `data`: only fields no classification marks sensitive. */
  readonly data: Readonly<Record<string, unknown>>;
}

export interface EventSummary {
  readonly title: string;
  readonly recordLabel: string | null;
  readonly what: string;
  readonly path: string | null;
}

/** JSON with keys sorted at every level, so the bytes signed are the bytes stored and the bytes sent. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** The generic webhook body. Its `id` is the delivery id, which is also the `CrossEngin-Delivery` header. */
export function webhookBody(deliveryId: string, e: OutboundEvent): Record<string, unknown> {
  return {
    id: deliveryId,
    event: e.event,
    occurredAt: e.occurredAt,
    tenantId: e.tenantId,
    ...(e.sourceEntity !== null ? { entity: e.sourceEntity } : {}),
    ...(e.sourceId !== null ? { recordId: e.sourceId } : {}),
    summary: { title: e.summary.title, recordLabel: e.summary.recordLabel, what: e.summary.what },
    data: e.data,
  };
}

function link(consoleUrl: string | null, path: string | null): string | null {
  if (consoleUrl === null || path === null) return null;
  return `${consoleUrl.replace(/\/+$/, "")}${path}`;
}

function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function headline(s: EventSummary): string {
  return s.recordLabel !== null ? `${s.title} ${s.recordLabel}` : s.title;
}

/**
 * A Slack incoming-webhook message: a fallback `text` plus Block Kit blocks. Every value is escaped
 * for mrkdwn, and the record label is a number or name the classification marks as nothing.
 */
export function slackMessage(summary: EventSummary, event: string, consoleUrl: string | null): Record<string, unknown> {
  const href = link(consoleUrl, summary.path);
  const head = slackEscape(headline(summary));
  const body = `*${head}* ${slackEscape(summary.what)}${href !== null ? `\n<${href}|Open in CrossEngin>` : ""}`;
  return {
    text: `${headline(summary)} ${summary.what}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: body } },
      { type: "context", elements: [{ type: "mrkdwn", text: slackEscape(event) }] },
    ],
  };
}

/**
 * A Microsoft Teams message for a Workflows (Power Automate) "post to a channel when a webhook request
 * is received" flow: an `attachments` array carrying one Adaptive Card. The legacy Office 365
 * connector accepts the same envelope.
 */
export function teamsMessage(summary: EventSummary, event: string, consoleUrl: string | null): Record<string, unknown> {
  const href = link(consoleUrl, summary.path);
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [
            { type: "TextBlock", text: headline(summary), weight: "Bolder", size: "Medium", wrap: true },
            { type: "TextBlock", text: summary.what, wrap: true },
            { type: "TextBlock", text: event, isSubtle: true, size: "Small", wrap: true },
          ],
          ...(href !== null ? { actions: [{ type: "Action.OpenUrl", title: "Open in CrossEngin", url: href }] } : {}),
        },
      },
    ],
  };
}

/** Exponential backoff from the sdk's own schedule, capped; `attempt` is the attempt just made (1-based). */
export function retryDelayMs(attempt: number): number {
  const exp = Math.min(Math.max(attempt - 1, 0), 12);
  return Math.min(1000 * Math.pow(2, exp), 3_600_000);
}

/** Whether an HTTP answer is worth trying again: 5xx, 408 and 429. Any other 4xx is final. */
export function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}
