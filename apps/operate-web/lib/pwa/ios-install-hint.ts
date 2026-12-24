/**
 * The install hint for iPhone and iPad Safari (ADR-0563, ADR-0552's open question).
 *
 * Chrome, Edge and Samsung Internet offer to install the console themselves once it has a manifest
 * and a service worker (ADR-0552). Safari on iOS and iPadOS offers nothing: the only way in is Share →
 * Add to Home Screen, which a person has to know is there. So on that one browser the console says
 * so, once, and remembers per browser that it was dismissed.
 *
 * Three decisions, each about not showing it where it would be wrong:
 *
 * - **Only Safari.** An in-app browser (Facebook, Instagram, Gmail's) has no Add to Home Screen at
 *   all, so the hint would name a button that is not there; they carry no `Safari` token or carry
 *   their own (`FBAN`, `Instagram`, `GSA`). Chrome, Firefox, Edge and Opera on iOS name themselves
 *   (`CriOS`, `FxiOS`, `EdgiOS`, `OPiOS`/`OPT`) and put the share button somewhere else, so the
 *   sentence would send a person to the wrong place — they are left out rather than given a second
 *   sentence, since Safari is the browser an iPhone opens a link in.
 * - **iPadOS asks for the desktop site.** Since iPadOS 13 Safari on an iPad reports a Mac user agent,
 *   so a "Macintosh" with more than one touch point is read as an iPad. A Mac has none.
 * - **Not when already installed.** An installed console runs standalone (`navigator.standalone`
 *   on iOS, `display-mode: standalone` elsewhere), and telling it to install itself is noise.
 *
 * The dismissal is per browser in `localStorage`, read and written under `try`: Safari's private mode
 * and a blocked site-data setting both throw, and then the hint is simply shown again next time,
 * which is the harmless direction — the hint is a convenience, never state anything depends on.
 */

export interface InstallHintEnvironment {
  readonly userAgent: string;
  readonly maxTouchPoints: number;
  /** `navigator.standalone`, which only iOS Safari defines; `undefined` everywhere else. */
  readonly navigatorStandalone: boolean | undefined;
  /** `matchMedia("(display-mode: standalone)").matches`. */
  readonly displayModeStandalone: boolean;
}

export const IOS_INSTALL_HINT_STORAGE_KEY = "crossengin.iosInstallHint.dismissed";

/** Browsers on iOS that are not Safari, and in-app views that have no Add to Home Screen. */
const NOT_SAFARI =
  /CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|GSA\/|FBAN|FBAV|FB_IAB|Instagram|LinkedInApp|Line\/|Twitter|YaBrowser|DuckDuckGo|Snapchat/;

export function isIosDevice(
  env: Pick<InstallHintEnvironment, "userAgent" | "maxTouchPoints">,
): boolean {
  if (/iPhone|iPad|iPod/.test(env.userAgent)) return true;
  return /Macintosh/.test(env.userAgent) && env.maxTouchPoints > 1;
}

export function isIosSafari(
  env: Pick<InstallHintEnvironment, "userAgent" | "maxTouchPoints">,
): boolean {
  if (!isIosDevice(env)) return false;
  if (NOT_SAFARI.test(env.userAgent)) return false;
  return /Version\/[\d.]+.*Safari\//.test(env.userAgent);
}

export function isRunningStandalone(
  env: Pick<InstallHintEnvironment, "navigatorStandalone" | "displayModeStandalone">,
): boolean {
  return env.navigatorStandalone === true || env.displayModeStandalone;
}

export function shouldShowIosInstallHint(env: InstallHintEnvironment, dismissed: boolean): boolean {
  return !dismissed && isIosSafari(env) && !isRunningStandalone(env);
}

/** Minimal storage surface, so the two helpers below are testable without a DOM. */
export interface HintStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Whether this browser dismissed the hint; `false` when storage cannot be read. */
export function readHintDismissed(storage: HintStorage | null | undefined): boolean {
  try {
    return storage?.getItem(IOS_INSTALL_HINT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/** Remembers the dismissal; a storage that throws is ignored and the hint returns next visit. */
export function writeHintDismissed(storage: HintStorage | null | undefined): void {
  try {
    storage?.setItem(IOS_INSTALL_HINT_STORAGE_KEY, "1");
  } catch {
    // Private mode or blocked site data: nothing to remember the dismissal in.
  }
}
