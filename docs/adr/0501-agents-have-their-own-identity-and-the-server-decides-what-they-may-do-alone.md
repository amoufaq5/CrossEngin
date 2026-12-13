# ADR-0501: Agents have their own identity, and the server decides what they may do alone

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0331, ADR-0335, ADR-0381, ADR-0419, ADR-0421, ADR-0428, ADR-0430, ADR-0448, ADR-0492, ADR-0500 |

## Context

The owner asked how to let agents run work on the system, and agreed a four-step order: turn on the
jobs (ADR-0500), then **agent identities and a server-side autonomy rule**, then an approval inbox and
an agent run loop, then the outside connections. This is the second step. Nothing in it runs an agent;
it makes running one safe and attributable.

Measured before designing:

- **There was no way to name an automated worker.** A bare `--api-key 'key:role:tenant'` resolves as a
  `service_account` on one placeholder id shared by every such key (ADR-0331), so the audit trail
  cannot say which worker acted, and one worker cannot be stopped without restarting the server. A
  spec that names a principal resolves as a `user`, so the server could not tell an agent from a
  person either — and every check that requires a person (four-eyes, a password change, verifying an
  Article 17 request, the AI assist features) would have accepted it as one.
- **No rule derivable from the manifest makes an agent's create safe on its own.** On `erp-core`,
  creating a `FixedAsset` puts it `in_service`, so the monthly depreciation job posts against it;
  creating a `GoodsReceipt` posts inventory; a `FiscalPeriod` starts `open`. "Only lifecycle entities,
  where a create lands in its initial state (ADR-0419)" does not help: `FixedAsset` and `FiscalPeriod`
  have lifecycles. So the only honest default for a write is *needs a person*, with explicit grants.
- **A transition is where money moves.** Approve, post, send and pay are transitions, and the
  maker-checker control (ADR-0421) exists so one actor cannot both make and approve; an agent
  approving its own bill would remove it.

## Decision

### 1. An agent is its own identity, not a user

`meta.agents` holds one row per agent: tenant, name, roles, the autonomy grant, status
(`active` / `suspended` / `revoked`, revoked terminal), the SHA-256 of its token, and who created and
last changed it (TEXT actor columns, ADR-0335). Not a `meta.users` row, because a user is a person:
`meta.users.email` is required, notification audiences resolve to people, and the person-only checks
must keep refusing it.

`ResolvedPrincipal.principalKind` gains `agent`, and `PRINCIPAL_KIND_NAMES_A_PERSON.agent` is
`false`. That single answer is what closes every person-only surface to agents — `principalUserId`
returns `null` for one, so the credential routes, the deletion verifier, design review, the AI assist
features and agent management itself refuse it — without anybody keeping a list of person-only routes.

### 2. The token

`cea_<tenant uuid>_<agent uuid>_<secret>` with a 32-byte random secret, sent as `x-api-key`. The token
names its own tenant so the lookup runs under that tenant's row-level context: `meta.agents` carries
only an isolation policy and there is no cross-tenant read grant for anybody to misuse. The stored
value is the SHA-256 of the whole token (a plain digest, because a uniformly random input cannot be
guessed from its hash and the check runs on every request), compared in constant time. The token is
returned once, with `cache-control: no-store`, at creation or rotation.

`withAgentCredentials` puts this in front of the existing credential wiring: a `cea_` value is answered
by the agent directory only and never falls through to the api-key specs. The directory caches each
agent for 30 seconds (ADR-0381's figure); the management routes forget an agent on every change, so a
suspension made through this process bites at once and one made on another replica within the window.
A read that fails is not cached and refuses the request.

### 3. The autonomy rule is on the server, on every handler

`applyAgentAutonomyGate` wraps **every** registered handler — the tenant-status gate's shape, so a
route added later is covered without anybody remembering it — and is applied **unconditionally** in
`buildOperateHttpServer`, so a gateway built without an agent directory refuses any agent principal
rather than serving it unrestricted. For a principal that is not an agent it does nothing.

For an agent, `ACTION_AUTONOMY` (a total map over the route action) decides:

| Action | Level |
|---|---|
| `list`, `read` | automatic |
| `create`, `update` | needs a person, unless this agent is granted that exact `Entity.action` |
| `delete`, `transition` | always needs a person |
| any route that is not an entity route | person only |

The three non-entity reads an agent needs to discover its tools — the OpenAPI document, the UI schema
and its own policy (`GET /v1/agent/self`) — are the exceptions. A refusal is a 403 naming
`agent_approval_required` or `agent_person_only`, the operation and the reason. Roles still apply on
top: the gate decides whether an agent may act *alone*, and the handler then asks whether its roles
allow the act at all.

"Needs a person" is a refusal today. The approval inbox (step 3) turns it into a queued proposal.

### 4. An agent's writes name the agent

`principalActorId` (beside `principalUserId`) is the person for a person and the agent for an agent.
`created_by` / `updated_by` stamp it, so a record an agent made names that agent and the maker-checker
check sees a different actor from the person who later approves it. The audit row keeps actor kind
`system` with no user id — an agent must never read as a person — and names the agent in its reason
(`agent:<id>`), the way a job's origin is named (ADR-0430).

### 5. Managing agents

`--agent-admin-role` (repeatable, Postgres stores only; the compose passes `erp_admin`) mounts
`/v1/admin/agents`: list, create, read (with the autonomy table), change policy, change status, rotate
the token. Only a person holding the grant may use them, in their own tenant. An agent may be given
only roles the manifest declares **and the creator holds** (`agent_role_escalation`, ADR-0448's rule:
nobody can delegate authority they lack), and only grants its roles could use
(`automatic_write_not_permitted`). Every change is recorded in `meta.audit_log` before it lands and
refused with 503 if it cannot be. The console page is Settings → Agents, which offers a grant only
where the chosen roles can already do that write.

## Alternatives

- **Agents as `meta.users` rows with a `kind` column.** Refused: every person-only check, every
  notification audience and the required email would each need an exception, and one forgotten
  exception lets an agent act as a person.
- **The autonomy rule in the agent's prompt or in the agent runner.** Refused: a prompt can be talked
  out of a rule, and a runner is one more client. The server is the only place every request passes.
- **Creates automatic by default for lifecycle entities.** Refused on the `FixedAsset` and
  `FiscalPeriod` measurement above.
- **Letting an operator widen a transition to automatic.** Not offered in this step. Some transitions
  are low-risk (qualifying a lead), but telling them from the money-moving ones needs a classification
  nothing in the manifest provides; that is a decision for the inbox step, where a person sees what
  the agent wanted.
- **An argon2/scrypt hash of the token.** Refused: the secret is 256 random bits, so a fast digest is
  not guessable, and a slow hash on every agent request would be the ~35/second ceiling ADR-0395
  measured for `basic`.

## Verified live

On the compose stack (PG 16), with the API connecting as the confined `crossengin_app` role, the
migrate step creating `meta.agents`, and the boot line reading *"autonomy over 339 entity
operation(s): 102 read(s) automatic, 102 write(s) need approval unless granted per agent, 135
delete(s)/transition(s) always need a person; every other route is person-only"*:

| Request | Answer |
|---|---|
| create an agent with a role the creator lacks (`ap_clerk`) | 422 `agent_role_escalation` |
| … with an undeclared role, or a `Lead.delete` grant | 422 `role_not_declared`, 422 `automatic_write_invalid` |
| create `erp_admin` + `Lead.create` | 201, `cache-control: no-store`, the stored value a 64-hex digest, not the token |
| the same name again | 409 `agent_name_taken` |
| agent: `GET /v1/agent/self`, `GET /v1/leads`, `GET /v1/meta/openapi` | 200 |
| agent: `POST /v1/leads` (granted) | 201, `created_by` = the agent; audit row `system / null / agent:<id>` |
| agent: `PATCH` and `DELETE` that lead, `POST /v1/bills`, `POST /v1/invoices/{id}/send` | 403 `agent_approval_required` |
| agent: `GET /v1/admin/settings`, `POST /v1/admin/agents`, `POST /v1/account/password` | 403 `agent_person_only` |
| a person: `GET /v1/agent/self` | 403 `not_an_agent` |
| suspend → agent request; reactivate → agent request | 401; 200 |
| rotate → old token, new token, the new ids with a forged secret | 401, 200, 401 |
| revoke → agent request; reactivate a revoked agent | 401; 409 `agent_status_conflict` |

Each change left one `meta.audit_log` row (`admin.agent_created`, three `admin.agent_status_changed`,
`admin.agent_token_rotated`). Settings → Agents was driven in a browser: it created an agent, showed
the token once, and listed it with "103 operations on its own, 236 need a person" read from the
server's table. **That run found a defect**: the role picker offered every role the person held,
including `platform_admin`, which no workspace declares, so the default choice was refused; it now
offers roles the person holds *and* the manifest declares.


## Open questions

1. **Per-tenant manifests.** The management routes check roles, permissions and grants against the
   deployment's manifest; a tenant serving its own activated manifest is checked against the
   deployment's, so a role or entity only its manifest declares cannot be granted yet. The gate itself
   uses each gateway's own routes.
2. **"Needs a person" is a refusal.** Until the approval inbox exists, an agent cannot ask; it is told.
3. **The 30-second window.** A suspension on another replica takes up to 30 seconds to bite, like a
   revoked membership (ADR-0381).
4. **No rate limit or spending limit per agent.** Agents share the deployment's limits; per-agent
   limits belong with the run loop (step 3).
5. **Association routes are person-only for agents**, being outside the entity index. No shipped pack
   declares a many-to-many relation.
