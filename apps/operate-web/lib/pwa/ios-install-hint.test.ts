import { describe, expect, it } from "vitest";

import {
  IOS_INSTALL_HINT_STORAGE_KEY,
  isIosSafari,
  readHintDismissed,
  shouldShowIosInstallHint,
  writeHintDismissed,
  type InstallHintEnvironment,
} from "./ios-install-hint";

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const IPAD_SAFARI_DESKTOP =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1";
const IPHONE_FIREFOX =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/127.0 Mobile/15E148 Safari/605.1.15";
const IPHONE_EDGE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/126.2592.56 Mobile/15E148 Safari/605.1.15";
const IPHONE_FACEBOOK =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.32.104]";
const IPHONE_GOOGLE_APP =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/322.0.648915268 Mobile/15E148 Safari/604.1";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
const DESKTOP_CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function env(
  userAgent: string,
  over: Partial<InstallHintEnvironment> = {},
): InstallHintEnvironment {
  return {
    userAgent,
    maxTouchPoints: 5,
    navigatorStandalone: false,
    displayModeStandalone: false,
    ...over,
  };
}

describe("the iOS install hint (ADR-0563)", () => {
  it("is shown on iPhone Safari and on an iPad asking for the desktop site", () => {
    expect(shouldShowIosInstallHint(env(IPHONE_SAFARI), false)).toBe(true);
    expect(shouldShowIosInstallHint(env(IPAD_SAFARI_DESKTOP), false)).toBe(true);
  });

  it("reads a Mac with no touch points as a Mac, not an iPad", () => {
    expect(isIosSafari(env(IPAD_SAFARI_DESKTOP, { maxTouchPoints: 0 }))).toBe(false);
  });

  it("is not shown in another iOS browser or in an in-app view, where the sentence would be wrong", () => {
    for (const ua of [
      IPHONE_CHROME,
      IPHONE_FIREFOX,
      IPHONE_EDGE,
      IPHONE_FACEBOOK,
      IPHONE_GOOGLE_APP,
    ]) {
      expect(shouldShowIosInstallHint(env(ua), false), ua).toBe(false);
    }
  });

  it("is never shown off iOS, where the browser offers the install itself", () => {
    for (const ua of [ANDROID_CHROME, DESKTOP_CHROME]) {
      expect(shouldShowIosInstallHint(env(ua), false), ua).toBe(false);
      expect(shouldShowIosInstallHint(env(ua, { maxTouchPoints: 0 }), false), ua).toBe(false);
    }
  });

  it("is not shown once installed, nor once dismissed", () => {
    expect(shouldShowIosInstallHint(env(IPHONE_SAFARI, { navigatorStandalone: true }), false)).toBe(
      false,
    );
    expect(
      shouldShowIosInstallHint(env(IPHONE_SAFARI, { displayModeStandalone: true }), false),
    ).toBe(false);
    expect(shouldShowIosInstallHint(env(IPHONE_SAFARI), true)).toBe(false);
  });

  it("remembers a dismissal, and reads a storage that throws as not dismissed rather than failing", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => void values.set(k, v),
    };
    expect(readHintDismissed(storage)).toBe(false);
    writeHintDismissed(storage);
    expect(values.get(IOS_INSTALL_HINT_STORAGE_KEY)).toBe("1");
    expect(readHintDismissed(storage)).toBe(true);
    const throwing = {
      getItem: (): string | null => {
        throw new Error("SecurityError");
      },
      setItem: (): void => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(readHintDismissed(throwing)).toBe(false);
    expect(() => writeHintDismissed(throwing)).not.toThrow();
    expect(readHintDismissed(null)).toBe(false);
  });
});
