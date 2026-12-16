"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  approveAgentRequest,
  describeRequest,
  displayValue,
  listAgentRequests,
  rejectAgentRequest,
  type AgentRequest,
  type AgentRequestStatus,
} from "@/lib/agent-requests";
import { explainRefusal } from "@/lib/refusal-explain";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { useSchema, type UiEntitySchema } from "@/lib/schema";

// Agent requests (ADR-0502): what agents asked a person to do. Approving runs the request as you,
// with every check your own request would meet; the server decides which requests you see and which
// field values are withheld from you.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

const STATUS_STYLE: Readonly<Record<AgentRequestStatus, string>> = {
  pending: "bg-amber-50 text-amber-700",
  approved: "bg-emerald-50 text-emerald-700",
  failed: "bg-red-50 text-red-700",
  rejected: "bg-surface-soft text-ink-muted",
  withdrawn: "bg-surface-soft text-ink-muted",
  expired: "bg-surface-soft text-ink-muted",
};

function RequestCard({
  request,
  entity,
  onDecided,
}: {
  request: AgentRequest;
  entity: UiEntitySchema | undefined;
  onDecided: () => void;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const label = entity?.singular ?? request.entity;
  const fieldLabel = (name: string): string =>
    entity?.fields.find((f) => f.name === name)?.label ?? name;

  const decide = (approve: boolean) => {
    setBusy(true);
    setError(null);
    (approve ? approveAgentRequest(request.id, note) : rejectAgentRequest(request.id, note))
      .then((r) => {
        if (r.outcome === "failed") {
          setMessage(
            `Approved, but it did not go through: ${r.refusal?.detail ?? r.refusal?.code ?? "the request was refused"}.`,
          );
        }
        onDecided();
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const recordHref =
    entity !== undefined && request.resultRecordId !== null
      ? `/e/${entity.slug}/${request.resultRecordId}`
      : null;
  return (
    <div className="rounded-xl border border-line bg-white p-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-sm font-semibold text-ink">
            {request.agentName ?? "An agent"} wants to {describeRequest(request, label)}
          </div>
          <div className="mt-1 text-sm text-ink-muted">
            <span className="font-medium text-ink">Why: </span>
            {request.rationale}
          </div>
        </div>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[request.status]}`}
        >
          {request.status}
        </span>
      </div>
      {request.body !== null && Object.keys(request.body).length > 0 && (
        <table className="mt-3 w-full text-sm">
          <tbody>
            {Object.entries(request.body).map(([k, v]) => (
              <tr key={k} className="border-t border-line">
                <td className="w-1/3 py-1.5 pr-3 text-ink-muted">{fieldLabel(k)}</td>
                <td className="py-1.5">
                  {request.withheld.includes(k) ? (
                    <span className="italic text-ink-faint">
                      withheld — your role may not read it
                    </span>
                  ) : (
                    <span className="break-all">{displayValue(v)}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="mt-3 text-xs text-ink-faint">
        Asked {new Date(request.createdAt).toLocaleString()}
        {request.status === "pending" && (
          <> · expires {new Date(request.expiresAt).toLocaleString()}</>
        )}
        {request.decidedAt !== null && (
          <> · decided {new Date(request.decidedAt).toLocaleString()}</>
        )}
        {request.decisionNote !== null && <> · “{request.decisionNote}”</>}
      </div>
      {request.status === "failed" && request.resultError !== null && (
        <div className="mt-2 text-sm text-red-600">
          It was approved and then refused: {request.resultError}.
        </div>
      )}
      {request.status === "approved" && recordHref !== null && (
        <Link
          href={recordHref}
          className="mt-2 inline-block text-sm text-brand-700 hover:underline"
        >
          Open the {label}
        </Link>
      )}
      {request.status === "pending" && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <input
            className="min-w-0 flex-1 rounded-lg border border-line px-3 py-1.5 text-sm"
            placeholder="Note (optional)"
            maxLength={2000}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          {request.mayApprove && (
            <button
              type="button"
              disabled={busy}
              onClick={() => decide(true)}
              className="rounded-lg bg-brand px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
            >
              Approve
            </button>
          )}
          {request.mayReject && (
            <button
              type="button"
              disabled={busy}
              onClick={() => decide(false)}
              className="rounded-lg border border-line px-4 py-1.5 text-sm font-medium text-ink disabled:opacity-50"
            >
              Reject
            </button>
          )}
        </div>
      )}
      {!request.mayApprove && request.status === "pending" && (
        <div className="mt-2 text-xs text-ink-muted">
          Your roles do not allow this action, so you can reject it but not approve it.
        </div>
      )}
      {message !== null && <div className="mt-2 text-sm text-amber-700">{message}</div>}
      {error !== null && <div className="mt-2 text-sm text-red-600">{error}</div>}
    </div>
  );
}

export default function AgentRequestsPage() {
  const { schema } = useSchema();
  const [view, setView] = useState<"pending" | "decided">("pending");
  const [requests, setRequests] = useState<readonly AgentRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    listAgentRequests(view)
      .then((r) => {
        setRequests(r);
        setError(null);
      })
      .catch((e: unknown) => setError(sentence(e)));
  }, [view]);
  useEffect(load, [load]);

  const entityOf = (name: string): UiEntitySchema | undefined =>
    schema?.entities.find((e) => e.name === name);
  return (
    <div>
      <Topbar title="Agent requests" subtitle="What agents asked a person to do" />
      <div className="space-y-4 p-6">
        <p className="max-w-3xl text-sm text-ink-muted">
          An agent files a request when the server will not let it act alone. Approving runs the
          request as you, with every check your own request would meet, and it is recorded under
          your name. You see the requests your roles allow you to perform.
        </p>
        <div className="flex gap-2 text-sm">
          {(["pending", "decided"] as const).map((v) => (
            <button
              key={v}
              type="button"
              onClick={() => setView(v)}
              className={`rounded-lg px-3 py-1.5 ${view === v ? "bg-brand-50 font-semibold text-brand-700" : "text-ink-muted hover:bg-surface-soft"}`}
            >
              {v === "pending" ? "Waiting" : "Decided"}
            </button>
          ))}
        </div>
        {error !== null && <div className="text-sm text-red-600">{error}</div>}
        {requests !== null && requests.length === 0 && (
          <div className="rounded-xl border border-line bg-white p-6 text-center text-sm text-ink-muted">
            {view === "pending" ? "Nothing is waiting for you." : "No decided requests yet."}
          </div>
        )}
        {requests?.map((r) => (
          <RequestCard key={r.id} request={r} entity={entityOf(r.entity)} onDecided={load} />
        ))}
      </div>
    </div>
  );
}
