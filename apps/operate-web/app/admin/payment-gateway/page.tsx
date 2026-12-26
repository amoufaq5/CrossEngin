"use client";

import { useCallback, useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { tr, uiIntlTag, type MessageKey } from "@/lib/i18n";
import {
  listPaymentGateways,
  resyncPaymentGateway,
  type PaymentGatewayConnection,
  type PaymentGatewayProvider,
} from "@/lib/payment-gateway";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";

// Settings → Payment gateway (ADR-0622). Shows what the workspace's card gateway sync has read, and
// lets an administrator re-sync: read a window again after, say, entering an invoice a payment named.
// Whether a re-sync is allowed, and how far back, is the server's answer; this page shows it.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

function when(iso: string): string {
  return new Date(iso).toLocaleString(uiIntlTag());
}

const PROVIDER_KEY: Readonly<Record<PaymentGatewayProvider, MessageKey>> = {
  stripe: "adminPaymentGateway.provider.stripe",
  adyen: "adminPaymentGateway.provider.adyen",
};

const input = "w-full rounded-lg border border-line px-3 py-1.5 text-sm";
const primary =
  "rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50";

function ConnectionPanel({
  connection,
  onResynced,
}: {
  readonly connection: PaymentGatewayConnection;
  readonly onResynced: (c: PaymentGatewayConnection) => void;
}) {
  const [since, setSince] = useState("");
  const [batch, setBatch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const c = connection;
  const stripe = c.provider === "stripe";
  const ready = stripe ? since !== "" : /^[1-9][0-9]*$/.test(batch);

  const resync = (): void => {
    setBusy(true);
    setError(null);
    setMessage(null);
    resyncPaymentGateway(
      c.provider,
      stripe ? { since: `${since}T00:00:00Z` } : { fromBatch: Number(batch) },
    )
      .then((a) => {
        onResynced(a.connection);
        setMessage(
          a.run.kind === "enqueued"
            ? a.run.claimant === "unconfirmed"
              ? tr("adminPaymentGateway.enqueuedUnconfirmed")
              : tr("adminPaymentGateway.enqueued")
            : tr("adminPaymentGateway.notEnqueued", { reason: a.run.reason }),
        );
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  return (
    <section className="space-y-3 rounded-xl border border-line bg-white p-4">
      <h2 className="text-sm font-semibold text-ink">
        {tr("adminPaymentGateway.heading", {
          provider: tr(PROVIDER_KEY[c.provider]),
          environment: tr(
            c.environment === "live"
              ? "adminPaymentGateway.environment.live"
              : "adminPaymentGateway.environment.test",
          ),
          hint: c.keyHint,
        })}
      </h2>
      {c.status !== "active" && (
        <p className="text-sm text-ink-muted">{tr("adminPaymentGateway.disabled")}</p>
      )}
      <ul className="space-y-1 text-sm text-ink">
        {stripe ? (
          <>
            <li>
              {c.syncedThrough === null
                ? tr("adminPaymentGateway.neverSynced")
                : tr("adminPaymentGateway.syncedThrough", { when: when(c.syncedThrough) })}
            </li>
            {c.refundsSyncedThrough !== null && (
              <li>
                {tr("adminPaymentGateway.refundsThrough", { when: when(c.refundsSyncedThrough) })}
              </li>
            )}
          </>
        ) : (
          <li>
            {c.settledBatchThrough === null
              ? tr("adminPaymentGateway.neverSynced")
              : tr("adminPaymentGateway.batchThrough", { batch: String(c.settledBatchThrough) })}
          </li>
        )}
        {c.lastSyncedAt !== null && (
          <li>{tr("adminPaymentGateway.lastSynced", { when: when(c.lastSyncedAt) })}</li>
        )}
        {c.lastSyncError !== null && (
          <li className="text-red-700">
            {tr("adminPaymentGateway.lastError", { error: c.lastSyncError })}
          </li>
        )}
      </ul>
      {c.status === "active" && (
        <div className="space-y-2">
          <p className="text-sm text-ink-muted">{tr("adminPaymentGateway.resyncIntro")}</p>
          <label className="block text-sm text-ink">
            {stripe ? tr("adminPaymentGateway.sinceLabel") : tr("adminPaymentGateway.batchLabel")}
            {stripe ? (
              <input
                type="date"
                dir="ltr"
                className={input}
                value={since}
                onChange={(e) => setSince(e.target.value)}
              />
            ) : (
              <input
                inputMode="numeric"
                dir="ltr"
                className={input}
                value={batch}
                onChange={(e) => setBatch(e.target.value.trim())}
              />
            )}
          </label>
          <button type="button" className={primary} disabled={busy || !ready} onClick={resync}>
            {busy ? tr("adminPaymentGateway.working") : tr("adminPaymentGateway.resync")}
          </button>
          {error !== null && <p className="text-sm text-red-700">{error}</p>}
          {message !== null && <p className="text-sm text-ink-muted">{message}</p>}
        </div>
      )}
    </section>
  );
}

export default function PaymentGatewayPage() {
  const [connections, setConnections] = useState<readonly PaymentGatewayConnection[] | null>(null);
  const [notServed, setNotServed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    listPaymentGateways()
      .then((l) => {
        setConnections(l.connections);
        setError(null);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) setNotServed(true);
        else setError(sentence(e));
      });
  }, []);
  useEffect(load, [load]);

  const replace = (next: PaymentGatewayConnection): void =>
    setConnections((cs) => (cs ?? []).map((c) => (c.provider === next.provider ? next : c)));

  return (
    <div>
      <Topbar title={tr("adminPaymentGateway.title")} subtitle={tr("adminPaymentGateway.subtitle")} />
      <div className="mx-auto max-w-3xl space-y-4 p-4 sm:p-6">
        {notServed && <p className="text-sm text-ink-muted">{tr("adminPaymentGateway.notServed")}</p>}
        {error !== null && <p className="text-sm text-red-700">{error}</p>}
        {connections === null && !notServed && error === null && (
          <p className="text-sm text-ink-muted">{tr("adminPaymentGateway.loading")}</p>
        )}
        {connections !== null && connections.length === 0 && (
          <p className="text-sm text-ink-muted">{tr("adminPaymentGateway.none")}</p>
        )}
        {(connections ?? []).map((c) => (
          <ConnectionPanel key={c.provider} connection={c} onResynced={replace} />
        ))}
      </div>
    </div>
  );
}
