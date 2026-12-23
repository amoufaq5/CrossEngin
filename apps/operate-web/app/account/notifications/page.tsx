"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { DevicePushPanel } from "@/components/DevicePushPanel";
import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { backArrow, tr, type MessageKey } from "@/lib/i18n";
import {
  SETTINGS_CATEGORIES,
  SETTINGS_CHANNELS,
  categoryLocked,
  cellOf,
  channelConfigured,
  clearPreference,
  expectationOf,
  getOwnPhone,
  getPreferenceGrid,
  setOwnPhone,
  setPreference,
  type PreferenceGrid,
  type ResolvedPreference,
  type SettingsCategory,
  type SettingsChannel,
} from "@/lib/notification-settings";
import { ApiError, detailNamesNoRoute } from "@/lib/request-failure";

/**
 * A person's own notification settings (ADR-0569): per kind of notice, whether it reaches them in the
 * app, by email and by text message, and the number a text message goes to.
 *
 * Everything shown is the server's answer: the current value, whether it is the default or the
 * person's own choice, and whether the category can be switched off at all. The page holds no copy of
 * the defaults, so a deployment that changes them cannot leave this page describing the old ones.
 */

const CATEGORY_LABEL: Readonly<Record<SettingsCategory, { readonly name: MessageKey; readonly about: MessageKey }>> = {
  security_alert: {
    name: "notificationSettings.categorySecurityAlert",
    about: "notificationSettings.categorySecurityAlertHint",
  },
  transactional: {
    name: "notificationSettings.categoryTransactional",
    about: "notificationSettings.categoryTransactionalHint",
  },
  system_notice: {
    name: "notificationSettings.categorySystemNotice",
    about: "notificationSettings.categorySystemNoticeHint",
  },
  operational_digest: {
    name: "notificationSettings.categoryOperationalDigest",
    about: "notificationSettings.categoryOperationalDigestHint",
  },
  marketing: {
    name: "notificationSettings.categoryMarketing",
    about: "notificationSettings.categoryMarketingHint",
  },
};

const CHANNEL_LABEL: Readonly<Record<SettingsChannel, MessageKey>> = {
  in_app: "notificationSettings.channelInApp",
  email: "notificationSettings.channelEmail",
  sms: "notificationSettings.channelSms",
};

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "loaded"; readonly grid: PreferenceGrid }
  | { readonly kind: "not_mounted" }
  | { readonly kind: "failed"; readonly err: unknown };

type Phone =
  | { readonly kind: "loading" }
  | { readonly kind: "loaded"; readonly phoneE164: string | null }
  | { readonly kind: "failed"; readonly err: unknown };

interface Failure {
  readonly err: unknown;
  readonly operation: string;
}

function isNoRoute(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && detailNamesNoRoute(err.detail);
}

export default function NotificationSettingsPage() {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [phone, setPhone] = useState<Phone>({ kind: "loading" });
  const [phoneInput, setPhoneInput] = useState("");
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [phoneFailure, setPhoneFailure] = useState<Failure | null>(null);
  const [phoneNotice, setPhoneNotice] = useState<string | null>(null);

  const reloadGrid = useCallback(async (): Promise<void> => {
    try {
      setLoad({ kind: "loaded", grid: await getPreferenceGrid() });
    } catch (err) {
      setLoad(isNoRoute(err) ? { kind: "not_mounted" } : { kind: "failed", err });
    }
  }, []);

  const reloadPhone = useCallback(async (): Promise<void> => {
    try {
      const { phoneE164 } = await getOwnPhone();
      setPhone({ kind: "loaded", phoneE164 });
      setPhoneInput(phoneE164 ?? "");
    } catch (err) {
      setPhone({ kind: "failed", err });
    }
  }, []);

  useEffect(() => {
    void reloadGrid();
    void reloadPhone();
  }, [reloadGrid, reloadPhone]);

  async function toggle(category: SettingsCategory, channel: SettingsChannel, cell: ResolvedPreference): Promise<void> {
    setBusy(`${category}:${channel}`);
    setFailure(null);
    setNotice(null);
    try {
      await setPreference(category, channel, !cell.optedIn, expectationOf(cell));
      setNotice(tr("notificationSettings.saved"));
    } catch (err) {
      // A 409 here is the store's precondition failing: another tab changed the value first. It
      // carries no error code, because nothing was refused — the write simply did not happen.
      if (err instanceof ApiError && err.status === 409 && err.code === null) {
        setNotice(tr("notificationSettings.changedElsewhere"));
      } else {
        setFailure({ err, operation: `PUT /v1/notifications/preferences/${category}/${channel}` });
      }
    } finally {
      await reloadGrid();
      setBusy(null);
    }
  }

  async function reset(category: SettingsCategory, channel: SettingsChannel): Promise<void> {
    setBusy(`${category}:${channel}`);
    setFailure(null);
    setNotice(null);
    try {
      await clearPreference(category, channel);
      setNotice(tr("notificationSettings.resetDone"));
    } catch (err) {
      setFailure({ err, operation: `DELETE /v1/notifications/preferences/${category}/${channel}` });
    } finally {
      await reloadGrid();
      setBusy(null);
    }
  }

  async function savePhone(next: string | null): Promise<void> {
    if (phone.kind !== "loaded") return;
    setPhoneBusy(true);
    setPhoneFailure(null);
    setPhoneNotice(null);
    try {
      const result = await setOwnPhone(next, phone.phoneE164);
      setPhone({ kind: "loaded", phoneE164: result.phoneE164 });
      setPhoneInput(result.phoneE164 ?? "");
      setPhoneNotice(
        result.outcome === "cleared"
          ? tr("notificationSettings.phoneRemoved")
          : result.outcome === "unchanged"
            ? tr("notificationSettings.phoneUnchanged")
            : tr("notificationSettings.phoneSaved"),
      );
    } catch (err) {
      if (err instanceof ApiError && err.code === "phone_number_changed") {
        setPhoneNotice(tr("notificationSettings.phoneChangedElsewhere"));
        await reloadPhone();
      } else {
        setPhoneFailure({ err, operation: "PUT /v1/account/phone" });
      }
    } finally {
      setPhoneBusy(false);
    }
  }

  const grid = load.kind === "loaded" ? load.grid : null;
  const unconfigured = grid === null ? [] : SETTINGS_CHANNELS.filter((c) => channelConfigured(grid, c) === false);
  const channelsUnknown = grid !== null && grid.configuredChannels === null;
  const smsWanted =
    grid !== null && SETTINGS_CATEGORIES.some((category) => cellOf(grid, category, "sms")?.optedIn === true);
  const noPhone = phone.kind === "loaded" && phone.phoneE164 === null;

  return (
    <>
      <Topbar title={tr("notificationSettings.title")} subtitle={tr("notificationSettings.subtitle")} />
      <div className="px-4 py-6 md:px-8">
        <div className="mb-4">
          <Link href="/account" className="text-sm text-ink-muted hover:text-ink">
            {backArrow()} {tr("common.yourAccount")}
          </Link>
        </div>

        <div className="rounded-xl border border-line bg-white p-6">
          <p className="text-sm text-ink-muted">{tr("notificationSettings.intro")}</p>

          {load.kind === "loading" && <p className="mt-4 text-sm text-ink-muted">{tr("notificationSettings.loading")}</p>}
          {load.kind === "not_mounted" && (
            <p className="mt-4 rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink-muted">
              {tr("notificationSettings.notMounted")}
            </p>
          )}
          {load.kind === "failed" && (
            <div className="mt-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
              <RefusalNotice
                error={load.err}
                fallback={tr("notificationSettings.loadFailed")}
                operation="GET /v1/notifications/preferences"
              />
            </div>
          )}

          {grid !== null && (
            <>
              {(unconfigured.length > 0 || channelsUnknown) && (
                <div className="mt-4 space-y-1 rounded-lg border border-line bg-surface-soft px-4 py-3 text-xs text-ink-muted">
                  {channelsUnknown && <p>{tr("notificationSettings.channelsUnknown")}</p>}
                  {unconfigured.map((c) => (
                    <p key={c}>{tr("notificationSettings.channelNotConfigured", { channel: tr(CHANNEL_LABEL[c]) })}</p>
                  ))}
                </div>
              )}
              {smsWanted && noPhone && (
                <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
                  {tr("notificationSettings.smsNeedsPhone")}
                </p>
              )}
              {notice && (
                <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{notice}</p>
              )}
              {failure && (
                <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
                  <RefusalNotice error={failure.err} operation={failure.operation} />
                </div>
              )}

              <div className="mt-5 divide-y divide-line">
                {SETTINGS_CATEGORIES.map((category) => {
                  const locked = categoryLocked(grid, category);
                  return (
                    <div key={category} className="grid gap-3 py-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
                      <div>
                        <div className="text-sm font-semibold text-ink">{tr(CATEGORY_LABEL[category].name)}</div>
                        <div className="mt-0.5 text-xs text-ink-muted">{tr(CATEGORY_LABEL[category].about)}</div>
                        {locked && <div className="mt-1 text-xs text-ink-faint">{tr("notificationSettings.locked")}</div>}
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        {SETTINGS_CHANNELS.map((channel) => {
                          const cell = cellOf(grid, category, channel);
                          if (cell === null) return <div key={channel} />;
                          const key = `${category}:${channel}`;
                          const id = `pref-${category}-${channel}`;
                          return (
                            <div key={channel} className="rounded-lg border border-line px-3 py-2">
                              <label htmlFor={id} className="flex items-center gap-2 text-sm text-ink">
                                <input
                                  id={id}
                                  type="checkbox"
                                  checked={cell.optedIn}
                                  disabled={!cell.suppressible || busy !== null}
                                  onChange={() => void toggle(category, channel, cell)}
                                  aria-label={tr("notificationSettings.toggleLabel", {
                                    category: tr(CATEGORY_LABEL[category].name),
                                    channel: tr(CHANNEL_LABEL[channel]),
                                  })}
                                />
                                <span>{tr(CHANNEL_LABEL[channel])}</span>
                              </label>
                              <div className="mt-1 text-[11px] text-ink-faint">
                                {busy === key
                                  ? tr("notificationSettings.saving")
                                  : cell.from === "stored"
                                    ? tr("notificationSettings.isYourChoice")
                                    : tr("notificationSettings.isDefault")}
                              </div>
                              {cell.from === "stored" && cell.suppressible && (
                                <button
                                  onClick={() => void reset(category, channel)}
                                  disabled={busy !== null}
                                  className="mt-1 text-[11px] font-medium text-brand-700 hover:underline disabled:opacity-50"
                                >
                                  {tr("notificationSettings.useDefault")}
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>

        <DevicePushPanel />

        <div className="mt-5 rounded-xl border border-line bg-white p-6">
          <h2 className="text-sm font-bold tracking-tight text-ink">{tr("notificationSettings.phoneTitle")}</h2>
          <p className="mt-1 text-sm text-ink-muted">{tr("notificationSettings.phoneIntro")}</p>

          {phone.kind === "loading" && <p className="mt-3 text-sm text-ink-muted">{tr("common.loading")}</p>}
          {phone.kind === "failed" &&
            (isNoRoute(phone.err) ? (
              <p className="mt-3 rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink-muted">
                {tr("notificationSettings.notMounted")}
              </p>
            ) : (
              <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
                <RefusalNotice
                  error={phone.err}
                  fallback={tr("notificationSettings.phoneLoadFailed")}
                  operation="GET /v1/account/phone"
                />
              </div>
            ))}
          {phone.kind === "loaded" && (
            <>
              <p className="mt-3 text-sm text-ink">
                {phone.phoneE164 === null ? (
                  <span className="text-ink-muted">{tr("notificationSettings.phoneNone")}</span>
                ) : (
                  <span dir="ltr">{tr("notificationSettings.phoneCurrent", { phone: phone.phoneE164 })}</span>
                )}
              </p>
              {phoneNotice && (
                <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{phoneNotice}</p>
              )}
              {phoneFailure && (
                <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
                  <RefusalNotice error={phoneFailure.err} operation={phoneFailure.operation} />
                </div>
              )}
              <div className="mt-4 max-w-md">
                <label className="label" htmlFor="own-phone">{tr("notificationSettings.phoneLabel")}</label>
                <input
                  id="own-phone"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  dir="ltr"
                  className="field"
                  maxLength={32}
                  value={phoneInput}
                  onChange={(e) => setPhoneInput(e.target.value)}
                  disabled={phoneBusy}
                />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button
                  onClick={() => void savePhone(phoneInput.trim())}
                  disabled={phoneBusy || phoneInput.trim() === ""}
                  className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
                >
                  {phoneBusy ? tr("notificationSettings.saving") : tr("notificationSettings.phoneSave")}
                </button>
                {phone.phoneE164 !== null && (
                  <button
                    onClick={() => void savePhone(null)}
                    disabled={phoneBusy}
                    className="rounded-lg border border-line px-3 py-1.5 text-sm font-semibold text-ink hover:bg-surface-soft disabled:opacity-60"
                  >
                    {tr("notificationSettings.phoneRemove")}
                  </button>
                )}
              </div>
              <p className="mt-3 text-xs text-ink-faint">{tr("notificationSettings.phoneUnverified")}</p>
            </>
          )}
        </div>
      </div>
    </>
  );
}
