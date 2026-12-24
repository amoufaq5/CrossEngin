// The console's translator: every word a person reads comes through `tr` or `trn`.
//
// THE SHAPE. English is the source of keys (`messages/en/*`); each Arabic file is typed against its
// English twin, so a key added in English and not in Arabic is a compile error, and so is an Arabic
// key English does not have. `messages.test.ts` adds what a type cannot: the two agree on every
// `{placeholder}` and on leading and trailing spaces, and no console source holds a sentence outside
// a catalog (`literal-scan.ts`).
//
// WHERE THE LANGUAGE COMES FROM. The server layout writes `<html lang dir data-digits>` from the
// `ce_locale`/`ce_digits` cookies (falling back to `Accept-Language`), and this module reads them
// back off the document. Reading the document rather than holding a module-level setting is what
// makes it safe: a server renders many requests at once, so a mutable "current language" there
// would leak one visitor's language into another's page. The console's pages are therefore
// rendered in the browser only (`LocaleGate`), where there is exactly one document and one
// language, and a change of language reloads the page.
//
// TWO TRANSLATORS. `tr(key, params)` returns plain text, for attributes, state and anything else
// that wants a string. `trn(key, params)` returns React nodes, for a sentence with an element in
// it (a link, a `<strong>`); its params may be nodes.
//
// BIDI. In Arabic every string or number substituted into a message is wrapped in Unicode
// isolates (FSI … PDI), so a Latin document number, an email or an amount inside an Arabic
// sentence keeps its own direction and does not drag the punctuation around it to the wrong side.

import { createElement, Fragment, type ReactNode } from "react";

import { AR } from "./messages/ar";
import { EN } from "./messages/en";
import {
  intlTag,
  isLocale,
  LOCALE_INFO,
  resolveDigits,
  type DigitSystem,
  type Locale,
} from "./locale";

export type { DigitSystem, Locale } from "./locale";
export { LOCALE_INFO, LOCALES, DIGIT_SYSTEMS } from "./locale";

export type MessageKey = keyof typeof EN;

/** A message: one string, or CLDR plural forms chosen by the `count` param. */
export interface PluralForms {
  readonly zero?: string;
  readonly one?: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}
export type Message = string | PluralForms;
/** A translation of `T`: exactly its keys, each a string or plural forms. */
export type TranslationOf<T> = { readonly [K in keyof T]: Message };

export type TextParams = Readonly<Record<string, string | number | null | undefined>>;
export type NodeParams = Readonly<Record<string, ReactNode>>;

const CATALOGS: Readonly<Record<Locale, Readonly<Record<string, Message>>>> = { en: EN, ar: AR };

const FSI = "\u2068";
const PDI = "\u2069";

/** The language this page is shown in: the document's `lang`, or English where there is no document. */
export function currentLocale(): Locale {
  if (typeof document === "undefined") return "en";
  const lang = document.documentElement.lang.toLowerCase().split("-")[0];
  return isLocale(lang) ? lang : "en";
}

/** The digits this page is shown in, from the document's `data-digits`. */
export function currentDigits(): DigitSystem {
  if (typeof document === "undefined") return "latn";
  return resolveDigits(document.documentElement.dataset["digits"]);
}

export function isRtl(locale: Locale = currentLocale()): boolean {
  return LOCALE_INFO[locale].dir === "rtl";
}

/** The `Intl` tag for this page's language and digits. */
/** The arrow that points the way this page reads: `→` in English, `←` in Arabic. */
export function forwardArrow(locale: Locale = currentLocale()): string {
  return isRtl(locale) ? "\u2190" : "\u2192";
}

/** The arrow that points back: `←` in English, `→` in Arabic. */
export function backArrow(locale: Locale = currentLocale()): string {
  return isRtl(locale) ? "\u2192" : "\u2190";
}

export function uiIntlTag(): string {
  return intlTag(currentLocale(), currentDigits());
}

const ARABIC_INDIC = ["٠", "١", "٢", "٣", "٤", "٥", "٦", "٧", "٨", "٩"];

/**
 * Text with its Western digits shown in the page's digit system. With Arabic-Indic digits the
 * separators inside a number become the Arabic decimal (٫) and group (٬) marks; a separator not
 * between two digits is left alone, so a sentence's own full stops survive.
 */
export function localizeDigits(text: string, digits: DigitSystem = currentDigits()): string {
  if (digits === "latn") return text;
  return text
    .replace(/(?<=\d)[.,](?=\d)/g, (sep) => (sep === "." ? "٫" : "٬"))
    .replace(/[0-9]/g, (d) => ARABIC_INDIC[Number(d)]!);
}

const pluralRules = new Map<Locale, Intl.PluralRules>();

function pick(
  message: Message,
  locale: Locale,
  params: Readonly<Record<string, unknown>> | undefined,
): string {
  if (typeof message === "string") return message;
  const count = params?.["count"];
  if (typeof count !== "number") return message.other;
  let rules = pluralRules.get(locale);
  if (rules === undefined) {
    rules = new Intl.PluralRules(locale);
    pluralRules.set(locale, rules);
  }
  const category = rules.select(count) as keyof PluralForms;
  return message[category] ?? message.other;
}

function lookup(
  key: MessageKey,
  locale: Locale,
  params: Readonly<Record<string, unknown>> | undefined,
): string {
  const own = CATALOGS[locale][key];
  if (own !== undefined) {
    const text = pick(own, locale, params);
    if (text !== "") return text;
  }
  return pick(EN[key] as Message, "en", params);
}

function textParam(value: string | number, locale: Locale): string {
  const text =
    typeof value === "number"
      ? new Intl.NumberFormat(intlTag(locale, currentDigits())).format(value)
      : value;
  return isRtl(locale) && text !== "" ? `${FSI}${text}${PDI}` : text;
}

/** A message in `locale` as plain text. `tr` is this for the page's own language. */
export function translate(locale: Locale, key: MessageKey, params?: TextParams): string {
  return lookup(key, locale, params).replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) => {
    const value = params?.[name];
    if (value === undefined) return whole;
    if (value === null) return "";
    return textParam(value, locale);
  });
}

/** A message as plain text, with `{name}` replaced by its param. A missing param stays visible. */
export function tr(key: MessageKey, params?: TextParams): string {
  return translate(currentLocale(), key, params);
}

/** A message as React nodes, for a sentence with an element in it. */
export function trn(key: MessageKey, params: NodeParams): ReactNode {
  const locale = currentLocale();
  const parts = lookup(key, locale, params).split(/(\{[A-Za-z0-9_]+\})/);
  const nodes: ReactNode[] = [];
  for (const part of parts) {
    const m = /^\{([A-Za-z0-9_]+)\}$/.exec(part);
    if (m === null) {
      if (part !== "") nodes.push(part);
      continue;
    }
    const name = m[1]!;
    if (!(name in params)) {
      nodes.push(part);
      continue;
    }
    const value = params[name];
    nodes.push(
      typeof value === "string" || typeof value === "number" ? textParam(value, locale) : value,
    );
  }
  return createElement(Fragment, null, ...nodes);
}

/** The placeholders a message names, for the catalog parity test. */
export function placeholders(message: Message): readonly string[] {
  const texts =
    typeof message === "string"
      ? [message]
      : Object.values(message).filter((v): v is string => typeof v === "string");
  const names = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(/\{([A-Za-z0-9_]+)\}/g)) names.add(m[1]!);
  return [...names].sort();
}

/** Whether `key` names a catalog message — for a key built at run time from a code. */
export function hasMessage(key: string): key is MessageKey {
  return Object.prototype.hasOwnProperty.call(EN, key);
}

function titleCaseCode(value: string): string {
  return value.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * What to show for a status or kind code the server sends (`pending_deletion`, `sev1`,
 * `incident_commander`): its catalog label (`code.<value>`) when the console knows the code, else
 * the code made readable. A record field's own enum values are labelled by the server instead
 * (`UiFieldSchema.enumLabels`), because those belong to the manifest and not to this app.
 */
export function codeLabel(value: string): string {
  const key = `code.${value}`;
  return hasMessage(key) ? tr(key) : titleCaseCode(value);
}
