import type { MetadataRoute } from "next";

import { translate } from "@/lib/i18n";
import { LOCALE_INFO, type Locale } from "@/lib/i18n/locale";

/**
 * The paths the install machinery fetches with no session (ADR-0552). The browser asks for the
 * manifest, the icons and the service worker before anybody has signed in, and the service worker
 * asks for the offline page while it installs, so `middleware.ts` excludes every one of them from
 * the session gate. Each entry here is a path prefix that the matcher there must also exclude; the
 * test beside this file compares the two, because a path added here and not there would be
 * answered with a redirect to the login form and the install would fail quietly.
 */
export const PUBLIC_APP_PATHS = [
  "/manifest.webmanifest",
  "/sw.js",
  "/offline.html",
  "/icons/",
] as const;

export const SERVICE_WORKER_PATH = "/sw.js";

/** The theme colour the phone paints its status bar with, the console's white shell bar. */
export const APP_THEME_COLOR = "#FFFFFF";

/** The icons the manifest names. Every file is under `public/icons/` and is checked on disk by the test. */
export const APP_ICONS: NonNullable<MetadataRoute.Manifest["icons"]> = [
  { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
  { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  // The mark sits inside the central 50%, so a launcher that crops to a circle keeps all of it.
  { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
];

/**
 * The web app manifest in the reader's language. The name is the product name in both languages,
 * and the description is translated, so an Arabic phone shows an Arabic description in its
 * install dialog. A manifest is read once at install time, so changing the language later does not
 * rename an installed app; that is the platform's behaviour and not something a manifest can change.
 */
export function appManifest(locale: Locale): MetadataRoute.Manifest {
  return {
    id: "/",
    name: translate(locale, "layout.crossenginOperate"),
    // i18n-exempt: the product name, identical in English and Arabic
    short_name: "CrossEngin",
    description: translate(locale, "layout.enterpriseErpConsoleCrossengin"),
    lang: locale,
    dir: LOCALE_INFO[locale].dir,
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#FFFFFF",
    theme_color: APP_THEME_COLOR,
    icons: APP_ICONS,
  };
}
