"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  createIntegration,
  deleteIntegration,
  INTEGRATION_KINDS,
  listIntegrationDeliveries,
  listIntegrations,
  requeueIntegrationDelivery,
  rotateIntegrationSecret,
  testIntegration,
  updateIntegration,
  type IntegrationDelivery,
  type IntegrationEndpoint,
  type IntegrationKind,
  type IntegrationList,
} from "@/lib/integrations";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { tr, uiIntlTag } from "@/lib/i18n";

// Settings → Integrations (ADR-0567). A tenant administrator connects the ERP to a signed webhook, a
// Slack channel or a Microsoft Teams channel and chooses which events reach it. What is sent, which
// addresses are refused and which events exist are the server's; this page shows its answers.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

const KIND_LABEL: Readonly<Record<IntegrationKind, string>> = {
  webhook: tr("integrations.kindWebhook"),
  slack: tr("integrations.kindSlack"),
  teams: tr("integrations.kindTeams"),
};

const KIND_HINT: Readonly<Record<IntegrationKind, string>> = {
  webhook: tr("integrations.hintWebhook"),
  slack: tr("integrations.hintSlack"),
  teams: tr("integrations.hintTeams"),
};

const STATUS_LABEL: Readonly<Record<IntegrationDelivery["status"], string>> = {
  pending: tr("integrations.statusPending"),
  delivering: tr("integrations.statusDelivering"),
  delivered: tr("integrations.statusDelivered"),
  retrying: tr("integrations.statusRetrying"),
  failed: tr("integrations.statusFailed"),
  dropped: tr("integrations.statusDropped"),
};

function when(iso: string | null): string {
  if (iso === null) return tr("integrations.never");
  return new Date(iso).toLocaleString(uiIntlTag());
}

function SecretNotice({ secret, onDone }: { secret: string; onDone: () => void }) {
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
      <div className="text-sm font-semibold text-amber-900">{tr("integrations.copySecretNow")}</div>
      <p className="mt-1 text-sm text-amber-900">{tr("integrations.secretExplained")}</p>
      <code className="mt-3 block break-all rounded-lg bg-white p-3 font-mono text-xs text-ink">
        {secret}
      </code>
      <button
        type="button"
        className="mt-3 text-sm font-medium text-amber-900 underline"
        onClick={onDone}
      >
        {tr("integrations.iHaveStored")}
      </button>
    </div>
  );
}

function EventPicker({
  events,
  chosen,
  onChange,
}: {
  events: IntegrationList["events"];
  chosen: ReadonlySet<string>;
  onChange: (next: ReadonlySet<string>) => void;
}) {
  const [filter, setFilter] = useState("");
  const toggle = (e: string): void => {
    const next = new Set(chosen);
    if (next.has(e)) next.delete(e);
    else next.add(e);
    onChange(next);
  };
  const records = events.records.filter((e) => filter === "" || e.includes(filter.toLowerCase()));
  const box = (e: string) => (
    <label key={e} className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={chosen.has(e)} onChange={() => toggle(e)} />
      <code className="font-mono text-xs">{e}</code>
    </label>
  );
  return (
    <div className="space-y-2">
      <div className="text-xs font-semibold uppercase tracking-wider text-ink-faint">
        {tr("integrations.platformEvents")}
      </div>
      <div className="grid grid-cols-1 gap-1 sm:grid-cols-3">{events.platform.map(box)}</div>
      <div className="text-xs font-semibold uppercase tracking-wider text-ink-faint">
        {tr("integrations.recordEvents")}
      </div>
      <input
        className="w-full rounded-lg border border-line px-3 py-1.5 text-sm"
        placeholder={tr("integrations.filterEvents")}
        value={filter}
        onChange={(ev) => setFilter(ev.target.value)}
      />
      <div className="grid max-h-56 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
        {records.map(box)}
      </div>
      <div className="text-xs text-ink-muted">
        {tr("integrations.chosenCount", { count: chosen.size })}
      </div>
    </div>
  );
}

function NewConnection({
  list,
  onCreated,
}: {
  list: IntegrationList;
  onCreated: (secret: string | null) => void;
}) {
  const [kind, setKind] = useState<IntegrationKind>("webhook");
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [events, setEvents] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (): void => {
    setBusy(true);
    setError(null);
    createIntegration({
      kind,
      url: url.trim(),
      events: [...events],
      description: description.trim() === "" ? null : description.trim(),
    })
      .then((created) => {
        setUrl("");
        setDescription("");
        setEvents(new Set());
        onCreated(created.signingSecret ?? null);
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="space-y-3 rounded-xl border border-line bg-white p-4">
      <div className="text-sm font-semibold text-ink">{tr("integrations.addConnection")}</div>
      <div className="flex flex-wrap gap-3">
        {INTEGRATION_KINDS.map((k) => (
          <label key={k} className="flex items-center gap-2 text-sm">
            <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} />
            {KIND_LABEL[k]}
          </label>
        ))}
      </div>
      <p className="text-xs text-ink-muted">{KIND_HINT[kind]}</p>
      <input
        className="w-full rounded-lg border border-line px-3 py-1.5 font-mono text-sm"
        placeholder={tr("integrations.urlPlaceholder")}
        value={url}
        onChange={(ev) => setUrl(ev.target.value)}
      />
      <input
        className="w-full rounded-lg border border-line px-3 py-1.5 text-sm"
        placeholder={
          kind === "webhook"
            ? tr("integrations.descriptionPlaceholder")
            : tr("integrations.channelPlaceholder")
        }
        value={description}
        maxLength={200}
        onChange={(ev) => setDescription(ev.target.value)}
      />
      <EventPicker events={list.events} chosen={events} onChange={setEvents} />
      {error !== null && <p className="text-sm text-red-700">{error}</p>}
      <button
        type="button"
        disabled={busy || url.trim() === "" || events.size === 0}
        className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
        onClick={submit}
      >
        {busy ? tr("integrations.saving") : tr("integrations.save")}
      </button>
    </div>
  );
}

function Deliveries({ endpointId }: { endpointId: string }) {
  const [rows, setRows] = useState<readonly IntegrationDelivery[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    listIntegrationDeliveries(endpointId)
      .then(setRows)
      .catch((e: unknown) => setError(sentence(e)));
  }, [endpointId]);
  useEffect(load, [load]);
  if (error !== null) return <p className="text-sm text-red-700">{error}</p>;
  if (rows === null) return <p className="text-sm text-ink-muted">{tr("integrations.loading")}</p>;
  if (rows.length === 0)
    return <p className="text-sm text-ink-muted">{tr("integrations.noDeliveries")}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-start text-xs">
        <thead className="text-ink-faint">
          <tr>
            <th className="py-1 text-start">{tr("integrations.colWhen")}</th>
            <th className="py-1 text-start">{tr("integrations.colEvent")}</th>
            <th className="py-1 text-start">{tr("integrations.colStatus")}</th>
            <th className="py-1 text-start">{tr("integrations.colAttempts")}</th>
            <th className="py-1 text-start">{tr("integrations.colAnswer")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.deliveryId} className="border-t border-line align-top">
              <td className="py-1">{when(d.createdAt)}</td>
              <td className="py-1 font-mono">{d.event}</td>
              <td className="py-1">{STATUS_LABEL[d.status]}</td>
              <td className="py-1">
                {tr("integrations.attemptsOf", { attempt: d.attempt, max: d.maxAttempts })}
              </td>
              <td className="py-1">
                {d.responseStatus !== null ? <code>{d.responseStatus}</code> : null}{" "}
                {d.failureReason ?? d.droppedReason ?? ""}
              </td>
              <td className="py-1">
                {d.requeueable && (
                  <button
                    type="button"
                    className="text-brand-700 underline"
                    onClick={() => {
                      requeueIntegrationDelivery(d.deliveryId).then(load, (e: unknown) =>
                        setError(sentence(e)),
                      );
                    }}
                  >
                    {tr("integrations.sendAgain")}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ConnectionCard({
  endpoint,
  list,
  onChanged,
  onSecret,
}: {
  endpoint: IntegrationEndpoint;
  list: IntegrationList;
  onChanged: () => void;
  onSecret: (secret: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [events, setEvents] = useState<ReadonlySet<string>>(new Set(endpoint.events));
  const [message, setMessage] = useState<string | null>(null);
  const act = (p: Promise<unknown>, done?: string): void => {
    setMessage(null);
    p.then(() => {
      if (done !== undefined) setMessage(done);
      onChanged();
    }).catch((e: unknown) => setMessage(sentence(e)));
  };
  return (
    <div className="space-y-2 rounded-xl border border-line bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-ink">
            {KIND_LABEL[endpoint.kind]}{" "}
            {endpoint.description !== null ? `· ${endpoint.description}` : ""}
          </div>
          <code className="font-mono text-xs text-ink-muted">{endpoint.url}</code>
        </div>
        <span
          className={`rounded-full px-2 py-0.5 text-xs ${endpoint.enabled ? "bg-emerald-50 text-emerald-700" : "bg-surface-soft text-ink-muted"}`}
        >
          {endpoint.enabled ? tr("integrations.enabled") : tr("integrations.disabled")}
        </span>
      </div>
      <div className="text-xs text-ink-muted">
        {tr("integrations.health", {
          delivered: when(endpoint.lastDeliveredAt),
          failures: endpoint.consecutiveFailures,
        })}
      </div>
      {endpoint.signingSecretFingerprint !== null && (
        <div className="text-xs text-ink-muted">
          {tr("integrations.secretFingerprint", { fingerprint: endpoint.signingSecretFingerprint })}
          {endpoint.previousSecretValidUntil !== null &&
            ` ${tr("integrations.previousSecretUntil", { until: when(endpoint.previousSecretValidUntil) })}`}
        </div>
      )}
      <div className="text-xs text-ink-muted">
        {tr("integrations.eventsCount", { count: endpoint.events.length })}
      </div>
      {editing && (
        <div className="space-y-2">
          <EventPicker events={list.events} chosen={events} onChange={setEvents} />
          <button
            type="button"
            className="rounded-lg bg-brand px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
            disabled={events.size === 0}
            onClick={() => {
              act(updateIntegration(endpoint.endpointId, { events: [...events] }));
              setEditing(false);
            }}
          >
            {tr("integrations.save")}
          </button>
        </div>
      )}
      <div className="flex flex-wrap gap-3 text-sm">
        <button
          type="button"
          className="text-brand-700 underline"
          onClick={() => act(testIntegration(endpoint.endpointId), tr("integrations.testQueued"))}
        >
          {tr("integrations.sendTest")}
        </button>
        <button type="button" className="text-brand-700 underline" onClick={() => setOpen(!open)}>
          {open ? tr("integrations.hideDeliveries") : tr("integrations.showDeliveries")}
        </button>
        <button
          type="button"
          className="text-brand-700 underline"
          onClick={() => setEditing(!editing)}
        >
          {tr("integrations.editEvents")}
        </button>
        {endpoint.kind === "webhook" && (
          <button
            type="button"
            className="text-brand-700 underline"
            onClick={() => {
              rotateIntegrationSecret(endpoint.endpointId).then(
                (r) => {
                  onSecret(r.signingSecret);
                  onChanged();
                },
                (e: unknown) => setMessage(sentence(e)),
              );
            }}
          >
            {tr("integrations.rotateSecret")}
          </button>
        )}
        <button
          type="button"
          className="text-brand-700 underline"
          onClick={() =>
            act(updateIntegration(endpoint.endpointId, { enabled: !endpoint.enabled }))
          }
        >
          {endpoint.enabled ? tr("integrations.disable") : tr("integrations.enable")}
        </button>
        <button
          type="button"
          className="text-red-700 underline"
          onClick={() => {
            if (window.confirm(tr("integrations.confirmRemove")))
              act(deleteIntegration(endpoint.endpointId));
          }}
        >
          {tr("integrations.remove")}
        </button>
      </div>
      {message !== null && <p className="text-sm text-ink-muted">{message}</p>}
      {open && <Deliveries endpointId={endpoint.endpointId} />}
    </div>
  );
}

export default function IntegrationsPage() {
  const [list, setList] = useState<IntegrationList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notServed, setNotServed] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const load = useCallback(() => {
    listIntegrations()
      .then((l) => {
        setList(l);
        setError(null);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) setNotServed(true);
        else setError(sentence(e));
      });
  }, []);
  useEffect(load, [load]);
  const full = useMemo(() => list !== null && list.data.length >= list.maxEndpoints, [list]);

  return (
    <div>
      <Topbar title={tr("integrations.title")} subtitle={tr("integrations.subtitle")} />
      <div className="mx-auto max-w-4xl space-y-4 p-4 sm:p-6">
        {notServed && <p className="text-sm text-ink-muted">{tr("integrations.notServed")}</p>}
        {error !== null && <p className="text-sm text-red-700">{error}</p>}
        {secret !== null && <SecretNotice secret={secret} onDone={() => setSecret(null)} />}
        {list !== null && (
          <>
            <p className="text-sm text-ink-muted">{tr("integrations.intro")}</p>
            {!list.consoleLinks && (
              <p className="text-xs text-ink-muted">{tr("integrations.noConsoleLinks")}</p>
            )}
            {list.data.length === 0 && (
              <p className="text-sm text-ink-muted">{tr("integrations.none")}</p>
            )}
            {list.data.map((e) => (
              <ConnectionCard
                key={e.endpointId}
                endpoint={e}
                list={list}
                onChanged={load}
                onSecret={setSecret}
              />
            ))}
            {full ? (
              <p className="text-sm text-ink-muted">{tr("integrations.full")}</p>
            ) : (
              <NewConnection
                list={list}
                onCreated={(s) => {
                  if (s !== null) setSecret(s);
                  load();
                }}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
