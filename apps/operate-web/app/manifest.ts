import type { MetadataRoute } from "next";
import { cookies, headers } from "next/headers";

import { resolveLocale, LOCALE_COOKIE } from "@/lib/i18n/locale";
import { appManifest } from "@/lib/pwa/app-manifest";

/** Served at `/manifest.webmanifest` (ADR-0552), in the language the console would be shown in. */
export default async function manifest(): Promise<MetadataRoute.Manifest> {
  const jar = await cookies();
  const accept = (await headers()).get("accept-language");
  return appManifest(resolveLocale(jar.get(LOCALE_COOKIE)?.value, accept));
}
