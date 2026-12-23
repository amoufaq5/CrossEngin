import type { BuiltinNoticeLanguage } from "./builtin-notice-content.js";

/*
 * What a push notification on a person's device says (ADR-0579).
 *
 * A notification shows on a lock screen, to whoever is holding the phone or sitting at the computer,
 * and ADR-0310's rule is that a push payload may not vary with the notification's content. So every
 * push this server sends says the same two lines, written here and nowhere else — "you have a new
 * notification", in the recipient's language — and the one thing that varies is the console path the
 * notification opens when it is tapped, which is never shown. The path is an address in this
 * deployment's own console (an invoice id, a chat message id), never a value from the record, and it
 * travels encrypted end to end to the browser's key (RFC 8291): the push service carries ciphertext.
 *
 * The sender builds the payload from this module and from nothing else, so a template's subject or
 * body — a tenant-authored one included — can never reach a lock screen through it: the only inputs
 * are a language and a path, and the path is checked against `isConsolePushPath` before it is used.
 */

export interface WebPushNoticeText {
  readonly title: string;
  readonly body: string;
}

export const WEB_PUSH_NOTICE: Readonly<Record<BuiltinNoticeLanguage, WebPushNoticeText>> = {
  en: { title: "CrossEngin", body: "You have a new notification in CrossEngin." },
  ar: { title: "CrossEngin", body: "لديك إشعار جديد في CrossEngin." },
};

/** Where a notification with no page of its own, or an unusable path, opens. */
export const WEB_PUSH_DEFAULT_PATH = "/notifications";

/**
 * The `tag` every notification carries. One tag means a device shows the latest notice in place of
 * the one before rather than a stack of identical lines, and `renotify` makes the replacement alert
 * again — two unread notices are not more information than one when both say the same thing.
 */
export const WEB_PUSH_TAG = "crossengin-notice";

const MAX_PATH_LENGTH = 512;
const CONSOLE_PATH_RE = /^\/(?![/\\])[A-Za-z0-9/_\-?=&.%~]*$/;

/**
 * A path in this console: begins with one `/` (never `//`, which a browser reads as another host),
 * and holds only the characters a console route and its query use. The service worker checks the
 * same thing again before it opens anything, because it is the code a forged payload would reach.
 */
export function isConsolePushPath(path: string): boolean {
  return path.length <= MAX_PATH_LENGTH && CONSOLE_PATH_RE.test(path);
}

/** The decrypted payload a browser receives, versioned so the service worker can refuse a shape it does not know. */
export interface WebPushPayload {
  readonly v: 1;
  readonly title: string;
  readonly body: string;
  readonly path: string;
  readonly tag: string;
  readonly lang: BuiltinNoticeLanguage;
  readonly dir: "ltr" | "rtl";
}

/**
 * The payload for one notification: the fixed notice in a language, and a path to open. The language
 * is resolved by the caller (`noticeLanguageOf`), so this module imports nothing at runtime and the
 * notice content source can read the fixed text from here.
 */
export function webPushPayload(lang: BuiltinNoticeLanguage, path: string | null): WebPushPayload {
  const text = WEB_PUSH_NOTICE[lang];
  return {
    v: 1,
    title: text.title,
    body: text.body,
    path: path !== null && isConsolePushPath(path) ? path : WEB_PUSH_DEFAULT_PATH,
    tag: WEB_PUSH_TAG,
    lang,
    dir: lang === "ar" ? "rtl" : "ltr",
  };
}

/**
 * Every way a payload departs from the fixed notice. Empty for anything `webPushPayload` built; the
 * sender checks it before encrypting, so a future edit that lets content in fails the send — and a
 * test — rather than putting a record on somebody's lock screen.
 */
export function webPushPayloadViolations(payload: WebPushPayload): readonly string[] {
  const out: string[] = [];
  const text = WEB_PUSH_NOTICE[payload.lang];
  if (text === undefined) {
    out.push("lang");
    return out;
  }
  if (payload.title !== text.title) out.push("title");
  if (payload.body !== text.body) out.push("body");
  if (payload.tag !== WEB_PUSH_TAG) out.push("tag");
  if (!isConsolePushPath(payload.path)) out.push("path");
  if (payload.dir !== (payload.lang === "ar" ? "rtl" : "ltr")) out.push("dir");
  const keys = Object.keys(payload).sort().join(",");
  if (keys !== "body,dir,lang,path,tag,title,v") out.push("keys");
  return out;
}
