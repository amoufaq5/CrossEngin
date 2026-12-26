"use client";

import { useCallback, useEffect, useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { tr } from "@/lib/i18n";
import {
  listPhoneDevices,
  removePhoneDevice,
  type PhoneDevice,
  type PhoneDeviceList,
  type PhonePushProvider,
} from "@/lib/phone-devices";
import { ApiError, detailNamesNoRoute } from "@/lib/request-failure";

/**
 * "Phones that receive your notifications" (ADR-0633): the phone apps registered to this person for
 * push notifications, each shown by its label and the last characters of its token — never the token
 * itself — with a button to remove one. A phone app registers itself; this page only shows and removes,
 * so a lost or handed-on phone can be cut off from here.
 */

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "not_mounted" }
  | { readonly kind: "failed"; readonly err: unknown }
  | { readonly kind: "loaded"; readonly list: PhoneDeviceList };

const PROVIDER_KEY: Readonly<Record<PhonePushProvider, Parameters<typeof tr>[0]>> = {
  apns: "phoneDevices.providerApns",
  expo: "phoneDevices.providerExpo",
  fcm: "phoneDevices.providerFcm",
};

function day(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toISOString().slice(0, 10);
}

export function PhoneDevicesPanel() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);

  const reload = useCallback(async (): Promise<void> => {
    try {
      setState({ kind: "loaded", list: await listPhoneDevices() });
    } catch (err) {
      setState(
        err instanceof ApiError && err.status === 404 && detailNamesNoRoute(err.detail)
          ? { kind: "not_mounted" }
          : { kind: "failed", err },
      );
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function remove(device: PhoneDevice): Promise<void> {
    setBusyId(device.id);
    setNotice(null);
    setFailure(null);
    try {
      const removed = await removePhoneDevice(device.id);
      setNotice(removed ? tr("phoneDevices.removed") : tr("phoneDevices.alreadyGone"));
    } catch (err) {
      setFailure(err);
    } finally {
      await reload();
      setBusyId(null);
    }
  }

  // A server that does not mount the device routes has nothing for this panel to say.
  if (state.kind === "not_mounted") return null;

  return (
    <div className="mb-4 rounded-xl border border-line bg-white p-6">
      <h2 className="text-sm font-bold tracking-tight text-ink">{tr("phoneDevices.title")}</h2>
      <p className="mt-1 text-sm text-ink-muted">{tr("phoneDevices.intro")}</p>

      {state.kind === "loading" && (
        <p className="mt-3 text-sm text-ink-muted">{tr("phoneDevices.loading")}</p>
      )}
      {state.kind === "failed" && (
        <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          <RefusalNotice
            error={state.err}
            fallback={tr("phoneDevices.loadFailed")}
            operation="GET /v1/account/devices"
          />
        </div>
      )}
      {state.kind === "loaded" && (
        <>
          {state.list.configured === null && (
            <p className="mt-3 rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink-muted">
              {tr("phoneDevices.notConfigured")}
            </p>
          )}
          {state.list.configured !== null && state.list.devices.length === 0 && (
            <p className="mt-3 text-sm text-ink-muted">{tr("phoneDevices.none")}</p>
          )}
          {state.list.devices.length > 0 && (
            <ul className="mt-3 divide-y divide-line rounded-lg border border-line">
              {state.list.devices.map((device) => (
                <li
                  key={device.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-ink">
                      {device.label ?? tr("phoneDevices.unnamed")}
                    </p>
                    <p className="mt-0.5 text-xs text-ink-muted">
                      {tr("phoneDevices.deviceLine", {
                        provider: tr(PROVIDER_KEY[device.provider]),
                        ending: device.tokenEnding,
                        registered: day(device.registeredAt),
                        refreshed: day(device.refreshedAt),
                      })}
                    </p>
                  </div>
                  <button
                    onClick={() => void remove(device)}
                    disabled={busyId !== null}
                    className="rounded-lg border border-line px-3 py-1.5 text-sm font-semibold text-ink hover:bg-surface-soft disabled:opacity-60"
                  >
                    {busyId === device.id ? tr("phoneDevices.removing") : tr("phoneDevices.remove")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {notice !== null && (
            <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
              {notice}
            </p>
          )}
          {failure !== null && (
            <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
              <RefusalNotice error={failure} operation="POST /v1/account/devices/remove" />
            </div>
          )}
          <p className="mt-3 text-xs text-ink-faint">{tr("phoneDevices.footnote")}</p>
        </>
      )}
    </div>
  );
}
