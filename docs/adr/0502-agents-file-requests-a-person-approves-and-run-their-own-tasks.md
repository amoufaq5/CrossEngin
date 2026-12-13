# ADR-0502: Agents file requests a person approves, and run their own tasks

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0331, ADR-0428, ADR-0430, ADR-0492, ADR-0500, ADR-0501 |

## Context

This is the third of the four steps the owner agreed for automation: jobs (ADR-0500), agent
identities and the autonomy rule (ADR-0501), then **an approval inbox and an agent run loop**, then
outside connections.

ADR-0501 left two gaps, both stated in its open questions:

- **"Needs a person" was a refusal and nothing else.** An agent that tried to create a record it was
  not granted got 403 `agent_approval_required` and had nowhere to send the request. A person could not
  say yes to it, so the only way to let an agent do useful work was to grant the write outright.
- **Nothing ran an agent.** An agent was a token handed to some outside worker. There was no way to give
  an agent a job on this server, no spending limit beyond the shared monthly AI budget, and no way to
  stop a run except revoking the token.

Measured before designing:

- The decorated handler registry is the only place every check lives: the autonomy gate, the
  tenant-status gate, residency, RBAC, the write mask, the document locks and segregation of duties
  all wrap the handlers in `buildOperateHttpServer`. Running an approved request through anything
  else would skip some of them.
- Each per-tenant gateway (ADR-0314) compiles its own handlers from its own manifest, so an approved
  request has to be run by the gateway that serves that tenant, not by the boot gateway.
- `computeClassifiedFieldRedaction` already answers which fields a set of roles may not read. The
  inbox needs that answer for every proposed body, and the run loop needs it for every record it shows
  the model.

## Decision

### The request is the exact request

An agent files `{operationId, params, body, rationale}` at `POST /v1/agent/proposals`. The
`agent_approval_required` body now carries `propose: "POST /v1/agent/proposals"`, so an agent that is
refused learns where to file. The three agent routes (file, list its own, withdraw) are automatic for
an agent through `AGENT_SELF_SERVICE_OPERATIONS`.

Filing is refused when it cannot be approved:

- `proposal_operation_unknown`: the operation is not served.
- `proposal_not_needed`: the agent may already do it alone.
- `agent_person_only`: no agent may ask for it, approved or not.
- `proposal_not_permitted`: the agent's own roles do not allow the action. Approval does not widen
  what an agent may ask for.
- `proposal_params_mismatch`: the path parameters do not match the route.
- `proposal_queue_full`: the agent already has 50 waiting requests.

An identical waiting request (same request digest) is answered with the existing one, not filed
twice. Requests expire after `--agent-proposal-ttl-hours` (default 168).

### Approving runs it as the person

`POST /v1/approvals/{id}/approve` dispatches the stored request through the gateway's own decorated
handlers **as the approving person**. Every check their own request would meet applies, the record's
`created_by` and the write's audit row name them, and segregation of duties treats them as the maker.
If a check refuses it, the request is marked `failed` with the refusal code, and nothing is written.

Who sees and decides a request:

- A person sees a request only if their own roles pass `rbacCheck` for that operation.
- A body field their roles may not read is shown as `[withheld]`.
- A workspace administrator (`--agent-admin-role`) may reject any request.
- A request from an agent that has since been suspended or revoked can be rejected but not approved
  (`proposal_agent_inactive`), because suspending an agent is meant to stop its work.
- Approve, reject and withdraw are recorded before the decision is written, and an unrecordable one
  is 503 and decides nothing (ADR-0313).
- The decision is claimed with a conditional `UPDATE`, so two people approving at once get 200 and
  409.

The proposal routes are built inside `buildOperateHttpServer` and read their facts (manifest,
operation index, dispatcher) from a cell the same call fills, so a per-tenant gateway runs a request
through its own handlers. `OperateHttpServer.agentFacts` exposes those facts to the run loop.

### An agent's task runs on this server

A workspace administrator writes an agent's task at Settings → Agents:

- `instructions` (up to 8,000 characters).
- `runEveryMinutes` (15 to 10,080, or empty for "only when run").
- `maxStepsPerRun` (1 to 40).
- `monthlyBudgetUsd` (0 to 10,000).

Each step is one model call through the shared AI guard (ADR-0492) as a new feature, `agent_step`,
with a default ceiling of $0.05. The model answers one JSON action: describe, list, read, create,
update, transition or finish.

The action is dispatched **as the agent** (`principalKind: "agent"`, its own roles), so the autonomy
gate decides it exactly as it would for the agent's token. A write the agent may not make alone is
filed as a request carrying the run's id.

Values the agent's roles cannot read are withheld from the model. With a model that is not
self-hosted, every sensitive-classified field is withheld too, which is the AI features' rule.

A run stops:

- at its step limit;
- before a step whose ceiling could pass the agent's monthly budget;
- after three answers in a row the server cannot parse;
- at the next step after the agent is suspended or revoked, because the policy is re-read before every
  step (the off switch);
- when a step cannot be recorded.

At most one run per agent exists at a time (a partial unique index on running rows), at most 96 a day,
and a run still marked running after an hour is closed as abandoned.

`--agent-runs` (which requires `--agent-admin-role`) starts a scheduler that checks every minute for
agents whose schedule is due. Without it, only Run now starts a run. The compose passes it, because
nothing runs until a person writes an agent's instructions.

### Every step is audited

Each model call writes an `ai.agent_step` row with the agent as the actor (`system`, reason
`agent:<id>`), the step number, the outcome, the provider and model, and the tokens and cost, but
never the prompt or the answer. `agent.run_started` and `agent.run_finished` bracket the run, and
`admin.agent_task_changed` records a task change.

A step that cannot be recorded stops the run. The call has already happened, so it is charged, but
the next one is not made.

### Tables

`meta.agents` gains `instructions`, `run_every_minutes`, `max_steps_per_run` and
`monthly_budget_usd`. Two new tenant-scoped tables carry isolation-only RLS:

- `meta.agent_proposals`: the stored request, its rationale, the decision and the result. It has a
  decision-pair CHECK and a partial unique index on waiting requests per agent and digest.
- `meta.agent_runs`: trigger, status, stop reason, step, write and request counts, cost, summary, and
  the list of actions. It has a finished-pair CHECK and a partial unique index on running rows per
  agent.

The catalog is now 152 tables.

### Console

**Agent requests** (`/agent-requests`) lists what is waiting for this person. Each card shows the
agent, the action and record type, the rationale, the proposed fields with withheld ones marked, and
the expiry, with Approve, Reject and an optional note. The Decided tab shows outcomes and links to the
created record.

The sidebar link appears only when the route answers, so a deployment without agents shows nothing.
It carries a count of waiting requests.

**Settings → Agents → Task and runs** edits the task, starts a run and lists recent runs, polling
while one is running.

## Verification

Run live on PG 16 in compose order, with the API connecting as `crossengin_app` (`rolsuper=f,
rolbypassrls=f`) and a stand-in model on the local provider.

The inbox:

- An agent's `POST /v1/leads` answered 403 `agent_approval_required` with the `propose` hint.
- Filing the same request answered 201, and filing it again answered 200 with one waiting row.
- Filing an automatic read answered 409 `proposal_not_needed`.
- The agent calling `/v1/approvals` or approving its own request answered 403 `agent_person_only`.
- `erp_admin` and `sales_rep` saw the request with Approve; the controller (no `Lead.create`) did not
  see it.
- Approving answered 200 `approved`. The lead's `created_by` and the `lead.create` audit row named the
  approver, and approving again answered 409 `proposal_already_decided`.
- A request the handler refuses (an invalid enum value) was approved into `failed` with
  `validation_failed`, and nothing was written.

The run loop:

- Run now answered 202, and a second Run now answered 409 `agent_run_in_progress`.
- The run completed in 4 steps (describe, list, a create filed as a request, finish) and left one
  waiting request carrying the run's id.
- It wrote four `ai.agent_step` rows with actor `system` and reason `agent:<id>`.
- After the agent was suspended, its waiting request answered 409 `proposal_agent_inactive` on approve
  and 200 on reject, and Run now answered 409 `agent_inactive`.
- An agent given a 15-minute schedule was run by the scheduler with trigger `schedule`.
- With a zero budget, Run now answered 402 `agent_budget_exhausted`.

The console, in a browser:

- The sidebar showed "Agent requests 2" and the page showed both cards.
- Approving one with a note left one card, and the Decided tab showed the note and a link to the lead.
- The controller saw no cards.
- The task panel loaded with its recent runs.

The first live pass found that a run's model calls left **no audit row**. Every other assist feature
records through `buildAiActionRecorder`, which needs a person as the actor, and the run loop had no
equivalent. The `ai.agent_step` record above was added because of it, and verified on the second pass.

## Alternatives considered

- **Store the request as prose for a person to re-enter.** Refused: a person would retype what the
  agent proposed, and the system could not show exactly what approval would do.
- **Run the approved request as the agent, with the approval as a grant.** Refused: the write would be
  attributed to the agent while a person decided it, segregation of duties could not see the person,
  and a request the person may not perform themselves could be approved. Running it as the person makes
  approval mean "I would do this", which is what the inbox shows them.
- **Dispatch approved requests through the boot gateway.** Refused: a tenant serving its own activated
  manifest has different handlers and permissions. The facts cell keeps each gateway's dispatch its own.
- **A per-agent monthly budget enforced only after the fact.** Refused: a run checks
  spent + this run's cost + one step's ceiling before each step, so a step that could pass the budget
  is never made.

## Open questions

1. Only one stored request is approved at a time; a run that files twenty similar requests needs
   twenty clicks. Approving several, or approving "everything this run filed", is a console change.
2. A request is checked again only when approved. If the record it updates has changed since, the
   person approves the agent's body over the new record. Showing the current record beside the
   proposed change is open.
3. Nothing notifies a person that a request is waiting except the sidebar count; an in-app notice per
   run that filed requests would reuse ADR-0500's ledger.
4. The run loop reads one tenant's records through list, read and describe only. Reports, attachments
   and the outside connections (step 4) are not actions yet.
5. `steps` counts actions taken, so a run stopped by a failed audit write reports zero steps while its
   one model call is charged in `cost`.
6. The schedule is per agent and coarse (a minute's resolution, a 15-minute floor). Event-triggered
   runs ("when a bill arrives") are not built.
