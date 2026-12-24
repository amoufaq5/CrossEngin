"use client";

import Link from "next/link";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  AGENT_STATUS_TRANSITIONS,
  AGENT_TASK_BOUNDS,
  createAgent,
  getAgent,
  grantKey,
  listAgentRuns,
  listAgents,
  rotateAgentToken,
  runAgent,
  setAgentStatus,
  setAgentTask,
  summariseAutonomy,
  type Agent,
  type AgentAutonomyRow,
  type AgentRun,
  type AgentStatus,
} from "@/lib/agents";
import { explainRefusal } from "@/lib/refusal-explain";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { useSchema, viewerRoles, type UiEntitySchema } from "@/lib/schema";
import { tr, trn, uiIntlTag } from "@/lib/i18n";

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
  active: tr("common.reactivate"),
  suspended: tr("common.suspend"),
  revoked: tr("common.revoke"),
};

function TokenNotice({ token, onDone }: { token: string; onDone: () => void }) {
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
      <div className="text-sm font-semibold text-amber-900">
        {tr("adminAgents.copyTokenNowShownOnly")}
      </div>
      <p className="mt-1 text-sm text-amber-900">
        {trn("adminAgents.giveAutomatedWorkerHeaderCannot", {
          code: <code>{tr("adminAgents.xApiKey")}</code>,
        })}
      </p>
      <code className="mt-3 block break-all rounded-lg bg-white p-3 font-mono text-xs text-ink">
        {token}
      </code>
      <button
        type="button"
        className="mt-3 text-sm font-medium text-amber-900 underline"
        onClick={onDone}
      >
        {tr("adminAgents.iHaveStored")}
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
      <div className="text-sm font-semibold text-ink">{tr("adminAgents.newAgent")}</div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          <span className="text-ink-muted">{tr("common.name")}</span>
          <input
            className="mt-1 w-full rounded-lg border border-line px-3 py-1.5"
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            placeholder="bill-reader"
          />
        </label>
        <label className="text-sm">
          <span className="text-ink-muted">{tr("adminAgents.mainRole")}</span>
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
          <span className="text-ink-muted">{tr("adminAgents.whatOptional")}</span>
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
          <div className="text-ink-muted">{tr("common.otherRoles")}</div>
          <div className="mt-1 flex flex-wrap gap-3">
            {roles
              .filter((r) => r !== primaryRole)
              .map((r) => (
                <label key={r} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={secondary.has(r)}
                    onChange={() => setSecondary(toggle(secondary, r))}
                  />
                  {r}
                </label>
              ))}
          </div>
        </div>
      )}
      <div className="mt-4 text-sm">
        <div className="font-medium text-ink">{tr("adminAgents.mayDoWithoutPersonS")}</div>
        <p className="text-ink-muted">{tr("adminAgents.readsAlwaysAllowedAnythingYou")}</p>
        {offered.length === 0 ? (
          <div className="mt-2 text-ink-muted">
            {tr("adminAgents.chosenRolesCannotCreateUpdate")}
          </div>
        ) : (
          <div className="mt-2 max-h-64 overflow-auto rounded-lg border border-line">
            <table className="w-full text-sm">
              <thead className="bg-surface-soft text-start text-xs uppercase tracking-wide text-ink-faint">
                <tr>
                  <th className="px-3 py-1.5">{tr("adminAgents.recordType")}</th>
                  <th className="px-3 py-1.5">{tr("common.create")}</th>
                  <th className="px-3 py-1.5">{tr("adminAgents.update")}</th>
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
                            onChange={() =>
                              setWrites(toggle(writes, grantKey(entity.name, action)))
                            }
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
        {tr("adminAgents.createAgent")}
      </button>
    </div>
  );
}

const RUN_STYLE: Readonly<Record<AgentRun["status"], string>> = {
  running: "bg-sky-50 text-sky-700",
  completed: "bg-emerald-50 text-emerald-700",
  stopped: "bg-amber-50 text-amber-700",
  failed: "bg-red-50 text-red-700",
};

/** An integer in the field, or null for an empty one; NaN for anything else, which the form refuses. */
function parseWhole(text: string): number | null {
  const t = text.trim();
  if (t === "") return null;
  return /^\d+$/.test(t) ? Number(t) : Number.NaN;
}

// The task an agent runs (ADR-0502): its instructions, how often, and the two limits it cannot
// pass. Runs are the server's: this panel starts one and reads the list, and every write a run asks
// for that the agent may not make alone lands in Agent requests for a person.
function TaskPanel({ agent, onChanged }: { agent: Agent; onChanged: () => void }) {
  const t = agent.task;
  const B = AGENT_TASK_BOUNDS;
  const [instructions, setInstructions] = useState(t.instructions ?? "");
  const [every, setEvery] = useState(t.runEveryMinutes === null ? "" : String(t.runEveryMinutes));
  const [steps, setSteps] = useState(String(t.maxStepsPerRun));
  const [budget, setBudget] = useState(String(t.monthlyBudgetUsd));
  const [runs, setRuns] = useState<readonly AgentRun[] | null>(null);
  const [schedulerRunning, setSchedulerRunning] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const loadRuns = useCallback(() => {
    listAgentRuns(agent.id)
      .then((r) => {
        setRuns(r.data);
        setSchedulerRunning(r.schedulerRunning);
      })
      .catch((e: unknown) => setError(sentence(e)));
  }, [agent.id]);
  useEffect(loadRuns, [loadRuns]);
  // While a run is in progress the list is polled, so a person watching sees it finish.
  const running = runs?.some((r) => r.status === "running") ?? false;
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(loadRuns, 3000);
    return () => clearInterval(timer);
  }, [running, loadRuns]);

  const everyN = parseWhole(every);
  const stepsN = parseWhole(steps);
  const budgetN = budget.trim() === "" ? Number.NaN : Number(budget);
  const invalid =
    instructions.length > B.instructionsMaxChars ||
    (everyN !== null &&
      (!Number.isInteger(everyN) ||
        everyN < B.runEveryMinutes.min ||
        everyN > B.runEveryMinutes.max)) ||
    stepsN === null ||
    !Number.isInteger(stepsN) ||
    stepsN < B.maxStepsPerRun.min ||
    stepsN > B.maxStepsPerRun.max ||
    !Number.isFinite(budgetN) ||
    budgetN < B.monthlyBudgetUsd.min ||
    budgetN > B.monthlyBudgetUsd.max ||
    Math.round(budgetN * 100) !== budgetN * 100;

  const save = () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    setAgentTask(agent.id, {
      instructions: instructions.trim() === "" ? null : instructions.trim(),
      runEveryMinutes: everyN,
      maxStepsPerRun: stepsN ?? t.maxStepsPerRun,
      monthlyBudgetUsd: budgetN,
    })
      .then((r) => {
        setSaved(true);
        setSchedulerRunning(r.schedulerRunning);
        onChanged();
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const runNow = () => {
    setBusy(true);
    setError(null);
    runAgent(agent.id)
      .then(loadRuns)
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="space-y-4 bg-surface-soft px-4 py-4">
      <div className="grid gap-3 md:grid-cols-[1fr_auto]">
        <label className="block text-sm">
          <span className="text-ink-muted">{tr("adminAgents.whatShouldDo")}</span>
          <textarea
            className="mt-1 block w-full rounded-lg border border-line bg-white px-3 py-2 text-sm"
            rows={4}
            maxLength={B.instructionsMaxChars}
            placeholder={tr("adminAgents.exampleLookBillsDraftAdd")}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </label>
        <div className="grid grid-cols-3 gap-3 md:grid-cols-1">
          <label className="block text-sm">
            <span className="text-ink-muted">{tr("adminAgents.everyMinutes")}</span>
            <input
              className="mt-1 block w-full rounded-lg border border-line bg-white px-3 py-1.5 text-sm"
              inputMode="numeric"
              placeholder={tr("adminAgents.onlyWhenRun")}
              value={every}
              onChange={(e) => setEvery(e.target.value)}
            />
          </label>
          <label className="block text-sm">
            <span className="text-ink-muted">{tr("adminAgents.stepsPerRun")}</span>
            <input
              className="mt-1 block w-full rounded-lg border border-line bg-white px-3 py-1.5 text-sm"
              inputMode="numeric"
              value={steps}
              onChange={(e) => setSteps(e.target.value)}
            />
          </label>
          <label className="block text-sm">
            <span className="text-ink-muted">{tr("adminAgents.monthlyAiBudgetUsd")}</span>
            <input
              className="mt-1 block w-full rounded-lg border border-line bg-white px-3 py-1.5 text-sm"
              inputMode="decimal"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
            />
          </label>
        </div>
      </div>
      <div className="text-xs text-ink-muted">
        {trn("adminAgents.shortestScheduleEveryMinutesLeave", {
          min: B.runEveryMinutes.min,
          min2: B.maxStepsPerRun.min,
          max: B.maxStepsPerRun.max,
          v0: schedulerRunning === false && (
            <span className="text-amber-700">{tr("adminAgents.deploymentDoesNotRunAgents")}</span>
          ),
        })}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={busy || invalid}
          onClick={save}
          className="rounded-lg bg-brand px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
        >
          {tr("common.save")}
        </button>
        {agent.status === "active" && (
          <button
            type="button"
            disabled={busy || running || t.instructions === null}
            onClick={runNow}
            className="rounded-lg border border-line bg-white px-4 py-1.5 text-sm font-medium text-ink disabled:opacity-50"
          >
            {tr("adminAgents.runNow")}
          </button>
        )}
        {saved && <span className="text-sm text-emerald-700">{tr("common.saved")}</span>}
        {invalid && (
          <span className="text-sm text-amber-700">
            {tr("adminAgents.checkNumbersTheyOutsideLimits")}
          </span>
        )}
        {error !== null && <span className="text-sm text-red-600">{error}</span>}
      </div>
      {runs !== null && (
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-ink-faint">
            {tr("adminAgents.recentRuns")}
          </div>
          {runs.length === 0 ? (
            <div className="mt-1 text-sm text-ink-muted">{tr("adminAgents.noRunsYet")}</div>
          ) : (
            <ul className="mt-1 space-y-2">
              {runs.map((r) => (
                <li key={r.id} className="rounded-lg border border-line bg-white px-3 py-2 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${RUN_STYLE[r.status]}`}
                    >
                      {r.status}
                    </span>
                    <span className="text-ink-muted">
                      {trn("adminAgents.stepsWrittenSentApproval", {
                        v0:
                          r.trigger === "schedule"
                            ? tr("adminAgents.scheduled")
                            : tr("adminAgents.runNow"),
                        v1: new Date(r.startedAt).toLocaleString(uiIntlTag()),
                        steps: r.steps,
                        writes: r.writes,
                        proposals: r.proposals,
                        v2: r.costUsd.toFixed(4),
                      })}
                    </span>
                    {r.stopReason !== null && (
                      <span className="text-xs text-ink-faint">({r.stopReason})</span>
                    )}
                    {r.proposals > 0 && (
                      <Link
                        href="/agent-requests"
                        className="text-xs text-brand-700 hover:underline"
                      >
                        {tr("adminAgents.reviewRequests")}
                      </Link>
                    )}
                  </div>
                  {r.summary !== null && <div className="mt-1 text-ink">{r.summary}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function AgentRow({
  agent,
  onChanged,
  onToken,
}: {
  agent: Agent;
  onChanged: () => void;
  onToken: (t: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [table, setTable] = useState<readonly AgentAutonomyRow[] | null>(null);
  const [open, setOpen] = useState(false);

  const run = (p: Promise<unknown>) => {
    setBusy(true);
    setError(null);
    p.then(onChanged)
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const summary = table === null ? null : summariseAutonomy(table);
  return (
    <Fragment>
      <tr className="border-t border-line align-top">
        <td className="px-4 py-3">
          <div className="font-medium text-ink">{agent.name}</div>
          {agent.description !== null && (
            <div className="text-xs text-ink-muted">{agent.description}</div>
          )}
          {error !== null && <div className="mt-1 text-xs text-red-600">{error}</div>}
        </td>
        <td className="px-4 py-3 text-sm">
          {[agent.primaryRole, ...agent.secondaryRoles].join(", ")}
        </td>
        <td className="px-4 py-3 text-sm">
          {agent.automaticWrites.length === 0 ? (
            <span className="text-ink-muted">{tr("adminAgents.noneEveryWriteNeedsPerson")}</span>
          ) : (
            agent.automaticWrites.join(", ")
          )}
          {summary !== null && (
            <div className="mt-1 text-xs text-ink-muted">
              {trn("adminAgents.operationsItsOwnNeedPerson", {
                automatic: summary.automatic,
                approval: summary.approval,
              })}
            </div>
          )}
        </td>
        <td className="px-4 py-3">
          <span
            className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[agent.status]}`}
          >
            {agent.status}
          </span>
        </td>
        <td className="space-x-2 rtl:space-x-reverse whitespace-nowrap px-4 py-3 text-end text-sm">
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
              {tr("adminAgents.whatMayDo")}
            </button>
          )}
          {agent.status !== "revoked" && (
            <button
              type="button"
              className="text-brand-700 hover:underline"
              onClick={() => setOpen((o) => !o)}
            >
              {open ? tr("adminAgents.hideTask") : tr("adminAgents.taskRuns")}
            </button>
          )}
          {AGENT_STATUS_TRANSITIONS[agent.status].map((to) => (
            <button
              key={to}
              type="button"
              disabled={busy}
              className={
                to === "revoked" ? "text-red-600 hover:underline" : "text-brand-700 hover:underline"
              }
              onClick={() => {
                if (
                  to === "revoked" &&
                  !window.confirm(tr("adminAgents.revokeCannotUndone", { name: agent.name }))
                )
                  return;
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
              {tr("adminAgents.newToken")}
            </button>
          )}
        </td>
      </tr>
      {open && (
        <tr className="border-t border-line">
          <td colSpan={5} className="p-0">
            <TaskPanel agent={agent} onChanged={onChanged} />
          </td>
        </tr>
      )}
    </Fragment>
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
      <Topbar title={tr("common.agents")} subtitle={tr("adminAgents.automatedWorkersEachItsOwn")} />
      <div className="space-y-5 p-6">
        <p className="max-w-3xl text-sm text-ink-muted">
          {tr("adminAgents.agentSignsItsOwnToken")}
        </p>
        {token !== null && <TokenNotice token={token} onDone={() => setToken(null)} />}
        {schema !== null && roles.length === 0 && (
          <div className="text-sm text-ink-muted">{tr("adminAgents.youHoldNoRoleWorkspace")}</div>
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
              <thead className="bg-surface-soft text-start text-xs uppercase tracking-wide text-ink-faint">
                <tr>
                  <th className="px-4 py-2">{tr("adminAgents.agent")}</th>
                  <th className="px-4 py-2">{tr("common.roles")}</th>
                  <th className="px-4 py-2">{tr("adminAgents.withoutApproval")}</th>
                  <th className="px-4 py-2">{tr("common.status")}</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {agents.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-sm text-ink-muted">
                      {tr("adminAgents.noAgentsYet")}
                    </td>
                  </tr>
                ) : (
                  agents.map((a) => (
                    <AgentRow key={a.id} agent={a} onChanged={load} onToken={setToken} />
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
