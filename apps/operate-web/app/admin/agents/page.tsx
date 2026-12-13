"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  AGENT_STATUS_TRANSITIONS,
  createAgent,
  getAgent,
  grantKey,
  listAgents,
  rotateAgentToken,
  setAgentStatus,
  summariseAutonomy,
  type Agent,
  type AgentAutonomyRow,
  type AgentStatus,
} from "@/lib/agents";
import { explainRefusal } from "@/lib/refusal-explain";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { useSchema, viewerRoles, type UiEntitySchema } from "@/lib/schema";

// Settings → Agents (ADR-0501). A person creates an agent, gives it roles they hold, and may let it
// create or update specific record types without approval. Everything else an agent asks to do —
// deleting, approving, posting, sending, paying, and every administrative route — is decided by the
// server, and this page only shows that answer; it holds no copy of the rule to drift.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

const STATUS_STYLE: Readonly<Record<AgentStatus, string>> = {
  active: "bg-emerald-50 text-emerald-700",
  suspended: "bg-amber-50 text-amber-700",
  revoked: "bg-surface-soft text-ink-muted",
};

const ACTION_LABEL: Readonly<Record<AgentStatus, string>> = {
  active: "Reactivate",
  suspended: "Suspend",
  revoked: "Revoke",
};

function TokenNotice({ token, onDone }: { token: string; onDone: () => void }) {
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
      <div className="text-sm font-semibold text-amber-900">Copy this token now — it is shown only once</div>
      <p className="mt-1 text-sm text-amber-900">
        Give it to the automated worker as the <code>x-api-key</code> header. It cannot be read back; if it is lost,
        rotate it.
      </p>
      <code className="mt-3 block break-all rounded-lg bg-white p-3 font-mono text-xs text-ink">{token}</code>
      <button type="button" className="mt-3 text-sm font-medium text-amber-900 underline" onClick={onDone}>
        I have stored it
      </button>
    </div>
  );
}

function NewAgentForm({
  roles,
  entities,
  onCreated,
}: {
  roles: readonly string[];
  entities: readonly UiEntitySchema[];
  onCreated: (token: string) => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [primaryRole, setPrimaryRole] = useState(roles[0] ?? "");
  const [secondary, setSecondary] = useState<ReadonlySet<string>>(new Set());
  const [writes, setWrites] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agentRoles = useMemo(() => new Set([primaryRole, ...secondary]), [primaryRole, secondary]);
  // Offer a grant only where one of the chosen roles may already do that write: the server refuses
  // any other, and a checkbox that can only fail is not a choice.
  const offered = useMemo(
    () =>
      entities
        .map((e) => ({
          entity: e,
          create: e.access.create.some((r) => agentRoles.has(r)),
          update: e.access.update.some((r) => agentRoles.has(r)),
        }))
        .filter((x) => x.create || x.update),
    [entities, agentRoles],
  );

  const toggle = (set: ReadonlySet<string>, key: string): ReadonlySet<string> => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  const submit = () => {
    setBusy(true);
    setError(null);
    createAgent({
      name: name.trim(),
      description: description.trim() === "" ? null : description.trim(),
      primaryRole,
      secondaryRoles: [...secondary].filter((r) => r !== primaryRole),
      automaticWrites: [...writes],
    })
      .then(({ token }) => {
        setName("");
        setDescription("");
        setSecondary(new Set());
        setWrites(new Set());
        onCreated(token);
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="rounded-xl border border-line bg-white p-5">
      <div className="text-sm font-semibold text-ink">New agent</div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          <span className="text-ink-muted">Name</span>
          <input
            className="mt-1 w-full rounded-lg border border-line px-3 py-1.5"
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            placeholder="bill-reader"
          />
        </label>
        <label className="text-sm">
          <span className="text-ink-muted">Main role</span>
          <select
            className="mt-1 w-full rounded-lg border border-line px-3 py-1.5"
            value={primaryRole}
            onChange={(e) => setPrimaryRole(e.target.value)}
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm sm:col-span-2">
          <span className="text-ink-muted">What it is for (optional)</span>
          <input
            className="mt-1 w-full rounded-lg border border-line px-3 py-1.5"
            value={description}
            maxLength={1000}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
      </div>
      {roles.length > 1 && (
        <div className="mt-3 text-sm">
          <div className="text-ink-muted">Other roles</div>
          <div className="mt-1 flex flex-wrap gap-3">
            {roles
              .filter((r) => r !== primaryRole)
              .map((r) => (
                <label key={r} className="flex items-center gap-1">
                  <input type="checkbox" checked={secondary.has(r)} onChange={() => setSecondary(toggle(secondary, r))} />
                  {r}
                </label>
              ))}
          </div>
        </div>
      )}
      <div className="mt-4 text-sm">
        <div className="font-medium text-ink">May do without a person's approval</div>
        <p className="text-ink-muted">
          Reads are always allowed. Anything you leave unticked needs a person. Deleting, approving, posting, sending
          and paying always need a person, and no setting changes that.
        </p>
        {offered.length === 0 ? (
          <div className="mt-2 text-ink-muted">The chosen roles cannot create or update any record type.</div>
        ) : (
          <div className="mt-2 max-h-64 overflow-auto rounded-lg border border-line">
            <table className="w-full text-sm">
              <thead className="bg-surface-soft text-left text-xs uppercase tracking-wide text-ink-faint">
                <tr>
                  <th className="px-3 py-1.5">Record type</th>
                  <th className="px-3 py-1.5">Create</th>
                  <th className="px-3 py-1.5">Update</th>
                </tr>
              </thead>
              <tbody>
                {offered.map(({ entity, create, update }) => (
                  <tr key={entity.name} className="border-t border-line">
                    <td className="px-3 py-1.5">{entity.label}</td>
                    {(["create", "update"] as const).map((action) => (
                      <td key={action} className="px-3 py-1.5">
                        {(action === "create" ? create : update) && (
                          <input
                            type="checkbox"
                            aria-label={`${entity.label} ${action}`}
                            checked={writes.has(grantKey(entity.name, action))}
                            onChange={() => setWrites(toggle(writes, grantKey(entity.name, action)))}
                          />
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {error !== null && <div className="mt-3 text-sm text-red-600">{error}</div>}
      <button
        type="button"
        disabled={busy || name.trim() === "" || primaryRole === ""}
        onClick={submit}
        className="mt-4 rounded-lg bg-brand px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
      >
        Create agent
      </button>
    </div>
  );
}

function AgentRow({ agent, onChanged, onToken }: { agent: Agent; onChanged: () => void; onToken: (t: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [table, setTable] = useState<readonly AgentAutonomyRow[] | null>(null);

  const run = (p: Promise<unknown>) => {
    setBusy(true);
    setError(null);
    p.then(onChanged)
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const summary = table === null ? null : summariseAutonomy(table);
  return (
    <tr className="border-t border-line align-top">
      <td className="px-4 py-3">
        <div className="font-medium text-ink">{agent.name}</div>
        {agent.description !== null && <div className="text-xs text-ink-muted">{agent.description}</div>}
        {error !== null && <div className="mt-1 text-xs text-red-600">{error}</div>}
      </td>
      <td className="px-4 py-3 text-sm">{[agent.primaryRole, ...agent.secondaryRoles].join(", ")}</td>
      <td className="px-4 py-3 text-sm">
        {agent.automaticWrites.length === 0 ? (
          <span className="text-ink-muted">None — every write needs a person</span>
        ) : (
          agent.automaticWrites.join(", ")
        )}
        {summary !== null && (
          <div className="mt-1 text-xs text-ink-muted">
            {summary.automatic} operations on its own, {summary.approval} need a person
          </div>
        )}
      </td>
      <td className="px-4 py-3">
        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[agent.status]}`}>
          {agent.status}
        </span>
      </td>
      <td className="space-x-2 whitespace-nowrap px-4 py-3 text-right text-sm">
        {table === null && (
          <button
            type="button"
            className="text-brand-700 hover:underline"
            onClick={() => {
              void getAgent(agent.id)
                .then((r) => setTable(r.autonomy))
                .catch((e: unknown) => setError(sentence(e)));
            }}
          >
            What it may do
          </button>
        )}
        {AGENT_STATUS_TRANSITIONS[agent.status].map((to) => (
          <button
            key={to}
            type="button"
            disabled={busy}
            className={to === "revoked" ? "text-red-600 hover:underline" : "text-brand-700 hover:underline"}
            onClick={() => {
              if (to === "revoked" && !window.confirm(`Revoke ${agent.name}? This cannot be undone.`)) return;
              run(setAgentStatus(agent.id, to));
            }}
          >
            {ACTION_LABEL[to]}
          </button>
        ))}
        {agent.status !== "revoked" && (
          <button
            type="button"
            disabled={busy}
            className="text-brand-700 hover:underline"
            onClick={() =>
              run(
                rotateAgentToken(agent.id).then((r) => {
                  onToken(r.token);
                }),
              )
            }
          >
            New token
          </button>
        )}
      </td>
    </tr>
  );
}

export default function AgentsPage() {
  const { schema } = useSchema();
  const [agents, setAgents] = useState<readonly Agent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);

  const load = useCallback(() => {
    listAgents()
      .then((a) => {
        setAgents(a);
        setError(null);
      })
      .catch((e: unknown) => setError(sentence(e)));
  }, []);
  useEffect(load, [load]);

  // Roles the person holds **and** this workspace declares: an agent gets nothing else, and a
  // platform role such as platform_admin is held by an operator but declared by no workspace.
  const declared = new Set((schema?.roles ?? []).map((r) => r.name));
  const roles = viewerRoles(schema).filter((r) => declared.has(r));
  return (
    <div>
      <Topbar title="Agents" subtitle="Automated workers, each with its own identity and limits" />
      <div className="space-y-5 p-6">
        <p className="max-w-3xl text-sm text-ink-muted">
          An agent signs in with its own token and can only use roles you hold. It reads what its roles allow. Creating
          or updating a record needs a person unless you allow that record type below. Deleting, approving, posting,
          sending and paying always need a person, and every other part of the system is closed to agents. Everything an
          agent does is recorded under its name.
        </p>
        {token !== null && <TokenNotice token={token} onDone={() => setToken(null)} />}
        {schema !== null && roles.length === 0 && (
          <div className="text-sm text-ink-muted">
            You hold no role this workspace declares, so you cannot give an agent any role.
          </div>
        )}
        {schema !== null && roles.length > 0 && (
          <NewAgentForm
            roles={roles}
            entities={schema.entities}
            onCreated={(t) => {
              setToken(t);
              load();
            }}
          />
        )}
        {error !== null && <div className="text-sm text-red-600">{error}</div>}
        {agents !== null && (
          <div className="overflow-hidden rounded-xl border border-line bg-white">
            <table className="w-full">
              <thead className="bg-surface-soft text-left text-xs uppercase tracking-wide text-ink-faint">
                <tr>
                  <th className="px-4 py-2">Agent</th>
                  <th className="px-4 py-2">Roles</th>
                  <th className="px-4 py-2">Without approval</th>
                  <th className="px-4 py-2">Status</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {agents.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-sm text-ink-muted">
                      No agents yet.
                    </td>
                  </tr>
                ) : (
                  agents.map((a) => <AgentRow key={a.id} agent={a} onChanged={load} onToken={setToken} />)
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
