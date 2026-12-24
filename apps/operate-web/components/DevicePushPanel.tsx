"use client";

import { useCallback, useEffect, useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { currentLocale, tr } from "@/lib/i18n";
import {
  currentSubscription,
  getPushConfig,
  pushSupport,
  readPushEnvironment,
  sameApplicationServerKey,
  sendTestPush,
  subscribeThisDevice,
  unsubscribeThisDevice,
  type PushConfig,
  type PushSupport,
} from "@/lib/pwa/web-push";
import { ApiError, detailNamesNoRoute } from "@/lib/request-failure";

/**
 * "Notifications on this device" (ADR-0579): turns Web Push on or off for the browser the person is
 * using, with a test send to see one arrive. Everything about whether it can work here — the
 * browser's support, an iPhone tab that must be installed first, permission blocked in the browser,
 * a server with no VAPID key — is said rather than hidden behind a toggle that would fail.
 */

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "not_mounted" }
  | { readonly kind: "failed"; readonly err: unknown }
  | {
      readonly kind: "loaded";
      readonly config: PushConfig;
      readonly support: PushSupport;
      readonly permission: NotificationPermission | null;
      readonly subscribed: boolean;
      readonly keyChanged: boolean;
    };

/**
 * `onChange` is told after a browser is turned on or off, so the page around it can show or hide the
 * push column of the per-kind settings (ADR-0583) without a reload.
 */
export function DevicePushPanel({ onChange }: { readonly onChange?: () => void } = {}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<{
    readonly err: unknown;
    readonly operation: string;
  } | null>(null);
  // A failure in the browser itself (its push service refused the registration, a permission
  // revoked mid-way) is not a refusal from this server, so it is not shown as one: the generic
  // request-failure sentence would tell the person to check whether operate-server is running.
  const [browserFailure, setBrowserFailure] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    let config: PushConfig;
    try {
      config = await getPushConfig();
    } catch (err) {
      setState(
        err instanceof ApiError && err.status === 404 && detailNamesNoRoute(err.detail)
          ? { kind: "not_mounted" }
          : { kind: "failed", err },
      );
      return;
    }
    const support = pushSupport(readPushEnvironment());
    let subscribed = false;
    let keyChanged = false;
    if (support === "supported") {
      const sub = await currentSubscription().catch(() => null);
      subscribed = sub !== null;
      keyChanged =
        sub !== null &&
        config.applicationServerKey !== null &&
        !sameApplicationServerKey(sub.options.applicationServerKey, config.applicationServerKey);
    }
    setState({
      kind: "loaded",
      config,
      support,
      permission: support === "supported" ? Notification.permission : null,
      subscribed,
      keyChanged,
    });
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function turnOn(key: string): Promise<void> {
    setBusy(true);
    setNotice(null);
    setFailure(null);
    setBrowserFailure(null);
    try {
      const result = await subscribeThisDevice(key);
      if (result.kind === "permission_denied") {
        setNotice(tr("webPush.denied"));
      } else {
        setNotice(
          result.evicted > 0
            ? `${tr("webPush.turnedOn")} ${tr("webPush.evicted", { count: result.evicted })}`
            : tr("webPush.turnedOn"),
        );
      }
    } catch (err) {
      if (err instanceof ApiError)
        setFailure({ err, operation: "PUT /v1/account/push/subscription" });
      else setBrowserFailure(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    } finally {
      await reload();
      onChange?.();
      setBusy(false);
    }
  }

  async function turnOff(): Promise<void> {
    setBusy(true);
    setNotice(null);
    setFailure(null);
    setBrowserFailure(null);
    try {
      await unsubscribeThisDevice();
      setNotice(tr("webPush.turnedOff"));
    } catch (err) {
      if (err instanceof ApiError)
        setFailure({ err, operation: "POST /v1/account/push/subscription/remove" });
      else setBrowserFailure(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    } finally {
      await reload();
      onChange?.();
      setBusy(false);
    }
  }

  async function test(): Promise<void> {
    setBusy(true);
    setNotice(null);
    setFailure(null);
    try {
      const sent = await sendTestPush(currentLocale());
      setNotice(
        sent.devices === 0
          ? tr("webPush.testNoDevices")
          : sent.delivered === 0
            ? tr("webPush.testNoneDelivered")
            : tr("webPush.testSent", { count: sent.delivered }),
      );
    } catch (err) {
      setFailure({ err, operation: "POST /v1/account/push/test" });
    } finally {
      await reload();
      setBusy(false);
    }
  }

  return (
    <div className="mt-5 rounded-xl border border-line bg-white p-6">
      <h2 className="text-sm font-bold tracking-tight text-ink">{tr("webPush.title")}</h2>
      <p className="mt-1 text-sm text-ink-muted">{tr("webPush.intro")}</p>

      {state.kind === "loading" && (
        <p className="mt-3 text-sm text-ink-muted">{tr("webPush.loading")}</p>
      )}
      {state.kind === "not_mounted" && (
        <p className="mt-3 rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink-muted">
          {tr("webPush.notMounted")}
        </p>
      )}
      {state.kind === "failed" && (
        <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          <RefusalNotice
            error={state.err}
            fallback={tr("webPush.loadFailed")}
            operation="GET /v1/account/push"
          />
        </div>
      )}
      {state.kind === "loaded" && (
        <>
          {!state.config.configured || state.config.applicationServerKey === null ? (
            <p className="mt-3 rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink-muted">
              {tr("webPush.notConfigured")}
            </p>
          ) : state.support === "needs_install" ? (
            <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              {tr("webPush.needsInstall")}
            </p>
          ) : state.support === "unsupported" ? (
            <p className="mt-3 rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink-muted">
              {tr("webPush.unsupported")}
            </p>
          ) : (
            <>
              <p className="mt-3 text-sm text-ink">
                {state.subscribed ? tr("webPush.on") : tr("webPush.off")}
              </p>
              {state.config.subscriptions > 0 && (
                <p className="mt-1 text-xs text-ink-faint">
                  {tr("webPush.otherDevices", { count: state.config.subscriptions })}
                </p>
              )}
              {state.permission === "denied" && !state.subscribed && (
                <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
                  {tr("webPush.blocked")}
                </p>
              )}
              {state.keyChanged && (
                <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
                  {tr("webPush.keyChanged")}
                </p>
              )}
              {notice && (
                <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
                  {notice}
                </p>
              )}
              {browserFailure !== null && (
                <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                  {tr("webPush.browserFailed", { reason: browserFailure })}
                </p>
              )}
              {failure && (
                <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
                  <RefusalNotice error={failure.err} operation={failure.operation} />
                </div>
              )}
              <div className="mt-4 flex flex-wrap items-center gap-3">
                {state.subscribed ? (
                  <button
                    onClick={() => void turnOff()}
                    disabled={busy}
                    className="rounded-lg border border-line px-3 py-1.5 text-sm font-semibold text-ink hover:bg-surface-soft disabled:opacity-60"
                  >
                    {busy ? tr("webPush.working") : tr("webPush.turnOff")}
                  </button>
                ) : (
                  <button
                    onClick={() => void turnOn(state.config.applicationServerKey as string)}
                    disabled={busy || state.permission === "denied"}
                    className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
                  >
                    {busy ? tr("webPush.working") : tr("webPush.turnOn")}
                  </button>
                )}
                {state.config.subscriptions > 0 && (
                  <button
                    onClick={() => void test()}
                    disabled={busy}
                    className="rounded-lg border border-line px-3 py-1.5 text-sm font-semibold text-ink hover:bg-surface-soft disabled:opacity-60"
                  >
                    {tr("webPush.sendTest")}
                  </button>
                )}
              </div>
              <p className="mt-3 text-xs text-ink-faint">{tr("webPush.categories")}</p>
            </>
          )}
        </>
      )}
    </div>
  );
}
