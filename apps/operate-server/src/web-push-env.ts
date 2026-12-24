import { SECRET_PLACEHOLDER_PREFIX } from "@crossengin/crypto";
import {
  VapidKeyRefused,
  isVapidSubject,
  vapidKeysFromPrivateKey,
  type VapidKeys,
} from "@crossengin/notification-providers";

/*
 * Web Push's configuration, from the environment (ADR-0579; ADR-0301's rule — the VAPID private key
 * is a credential, and argv is readable by anyone who can run `ps`).
 *
 * - `WEB_PUSH_VAPID_PRIVATE_KEY` — the 32-byte P-256 private scalar, base64url (a JWK `d`). The public
 *   key every browser subscribes with is **derived** from it, never configured beside it (ADR-0358).
 *   Rotating it invalidates every subscription: each browser must turn notifications on again, which
 *   the console does by itself the next time it sees the server's key differ from its own.
 * - `WEB_PUSH_VAPID_SUBJECT` — a `mailto:` address or an `https:` URL a push service operator can use
 *   to reach the deployment (RFC 8292 §2.1). Required: Apple's push service refuses a token without
 *   one, and a deployment that sends without one finds out per browser vendor.
 * - `WEB_PUSH_ALLOW_LOOPBACK` — development only: a loopback stand-in may play a push service.
 */

export const WEB_PUSH_PRIVATE_KEY_VAR = "WEB_PUSH_VAPID_PRIVATE_KEY";
export const WEB_PUSH_SUBJECT_VAR = "WEB_PUSH_VAPID_SUBJECT";
export const WEB_PUSH_ALLOW_LOOPBACK_VAR = "WEB_PUSH_ALLOW_LOOPBACK";

export interface WebPushConfig {
  readonly keys: VapidKeys;
  readonly subject: string;
  readonly allowLoopbackEndpoints: boolean;
}

export type WebPushConfigResolution =
  | { readonly kind: "absent" }
  | { readonly kind: "configured"; readonly config: WebPushConfig }
  | { readonly kind: "refused"; readonly reason: string };

function value(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Never echoes the key: every refusal names the variable and the rule. */
export function resolveWebPushConfig(env: NodeJS.ProcessEnv): WebPushConfigResolution {
  const encoded = value(env, WEB_PUSH_PRIVATE_KEY_VAR);
  const subject = value(env, WEB_PUSH_SUBJECT_VAR);
  if (encoded === null) {
    return subject === null
      ? { kind: "absent" }
      : {
          kind: "refused",
          reason: `${WEB_PUSH_SUBJECT_VAR} is set and ${WEB_PUSH_PRIVATE_KEY_VAR} is not`,
        };
  }
  if (encoded.startsWith(SECRET_PLACEHOLDER_PREFIX)) {
    return {
      kind: "refused",
      reason: `${WEB_PUSH_PRIVATE_KEY_VAR} still holds the example's placeholder`,
    };
  }
  let keys: VapidKeys;
  try {
    keys = vapidKeysFromPrivateKey(encoded);
  } catch (err) {
    return {
      kind: "refused",
      reason: `${WEB_PUSH_PRIVATE_KEY_VAR}: ${err instanceof VapidKeyRefused ? err.message : "not a usable P-256 private key"}`,
    };
  }
  if (subject === null) {
    return {
      kind: "refused",
      reason: `${WEB_PUSH_SUBJECT_VAR} is required beside ${WEB_PUSH_PRIVATE_KEY_VAR} (a mailto: address or an https: URL)`,
    };
  }
  if (!isVapidSubject(subject)) {
    return {
      kind: "refused",
      reason: `${WEB_PUSH_SUBJECT_VAR} must be a mailto: address or an https: URL`,
    };
  }
  const loopback = value(env, WEB_PUSH_ALLOW_LOOPBACK_VAR);
  return {
    kind: "configured",
    config: { keys, subject, allowLoopbackEndpoints: loopback === "1" || loopback === "true" },
  };
}
