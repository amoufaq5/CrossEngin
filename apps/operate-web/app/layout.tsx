import type { Metadata, Viewport } from "next";
import { IBM_Plex_Sans_Arabic, Inter } from "next/font/google";
import { cookies, headers } from "next/headers";

import "./globals.css";
import { AppChrome } from "@/components/AppChrome";
import { LocaleGate } from "@/components/LocaleGate";
import { IosInstallHint } from "@/components/IosInstallHint";
import { ServiceWorkerRegistration } from "@/components/ServiceWorkerRegistration";
import { translate } from "@/lib/i18n";
import {
  DIGITS_COOKIE,
  LOCALE_COOKIE,
  LOCALE_INFO,
  resolveDigits,
  resolveLocale,
  type DigitSystem,
  type Locale,
} from "@/lib/i18n/locale";
import { APP_THEME_COLOR } from "@/lib/pwa/app-manifest";

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800", "900"],
  variable: "--font-sans",
  display: "swap",
});

/**
 * The Arabic face, self-hosted at build time exactly as Inter is, so the CSP's `font-src 'self'`
 * holds. It comes second in the font stack: Inter has no Arabic glyphs, so a browser draws Latin
 * text in Inter and Arabic text in this, in either language.
 */
const arabic = IBM_Plex_Sans_Arabic({
  subsets: ["arabic"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-arabic",
  display: "swap",
});

/** The language and digits this request is shown in: the stored choice, else the browser's languages. */
async function requestPreferences(): Promise<{ locale: Locale; digits: DigitSystem }> {
  const jar = await cookies();
  const accept = (await headers()).get("accept-language");
  return {
    locale: resolveLocale(jar.get(LOCALE_COOKIE)?.value, accept),
    digits: resolveDigits(jar.get(DIGITS_COOKIE)?.value),
  };
}

export async function generateMetadata(): Promise<Metadata> {
  const { locale } = await requestPreferences();
  return {
    title: translate(locale, "layout.crossenginOperate"),
    description: translate(locale, "layout.enterpriseErpConsoleCrossengin"),
    // The installable-app pieces (ADR-0552). `app/manifest.ts` serves the manifest itself.
    manifest: "/manifest.webmanifest",
    icons: {
      icon: [
        { url: "/icons/mark.svg", type: "image/svg+xml" },
        { url: "/icons/favicon-32.png", sizes: "32x32", type: "image/png" },
      ],
      apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180" }],
    },
    // i18n-exempt: the product name, identical in English and Arabic
    appleWebApp: { capable: true, title: "CrossEngin", statusBarStyle: "default" },
  };
}

export function generateViewport(): Viewport {
  return { themeColor: APP_THEME_COLOR };
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const { locale, digits } = await requestPreferences();
  return (
    <html
      lang={locale}
      dir={LOCALE_INFO[locale].dir}
      data-digits={digits}
      className={`${inter.variable} ${arabic.variable}`}
    >
      <body className="font-sans">
        <ServiceWorkerRegistration />
        <LocaleGate>
          <AppChrome>{children}</AppChrome>
          <IosInstallHint />
        </LocaleGate>
      </body>
    </html>
  );
}
