# ADR-0485: The subscription gate is its own flag, the takeover refusals are in the API description, and a refused manifest edit is said to the person

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-12 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0482 (the `[entitlement]` line, the 402-window open question), ADR-0418 (the subscription gate), ADR-0479 (the credential-reset takeover check, its open question 3), ADR-0471 (refusals declared where they are answered), ADR-0484 and ADR-0361 (the manifest-edit refusal), ADR-0333 and ADR-0362 (asking Postgres whether a session is confined), ADR-0334 (a remedy that cannot work is worse than none), ADR-0372 (tests that pin a defect) |

## Context

Three open items, each measured before anything was designed. One of the three premises was false.

### 1. One variable mounted the Stripe webhook and armed the gate

In `node.ts`, the webhook block ran
`if (entitlementResolver === undefined) entitlementResolver = new PostgresEntitlementResolver(…)`.
So `STRIPE_WEBHOOK_SECRET` (or `--stripe-webhook-secret`) on a Postgres store did two things. It
mounted `POST /v1/webhooks/stripe`, which writes `meta.billing_subscriptions`. It also made the
subscription gate read that table. `evaluateEntitlement(null, …)` answers
`402 no_subscription` for reads as well as writes. So when the secret was set, every tenant whose
first subscription event had not arrived lost read access to its own data. ADR-0482 wrote this
down: no setup order avoided the window, because the route that writes the rows and the gate that
reads them were switched on by the same thing. The fence in `deployment-defaults.test.ts` asserted
that sentence (`There is no order that avoids the window`) and the compose comment that said so.

Measured live on PG 16 before the change. The API ran as the confined `crossengin_app` role, with
the build from the brief's base commit, `STRIPE_WEBHOOK_SECRET` set and no other Stripe
configuration. A tenant with a subscription row got **200** on `GET /v1/accounts`. A tenant without
one got **402** `no_subscription`.

There was also nothing to tell an operator when it would be safe to arm the gate. As the confined
role, `select count(*) from meta.billing_subscriptions` answers **0** against the owner's **1**,
and `row_security_active` is `t`. That is ADR-0333's silent zero, on the one count the decision
depends on.

### 2. The takeover refusals were not in the API description

ADR-0479 gave `POST /v1/platform/users/{id}/credential` two refusals:

- `role_escalation` (403, carrying `roles`)
- `subject_roles_unresolved` (503)

Its open question 3 recorded that neither was declared. The cause is in ADR-0471's mechanism.
`ACTION_HANDLER_REFUSALS` reads refusals from a route's `RouteSpec`, and a deployment-injected
route (`extraRoutes`) has no `RouteSpec`. Measured on the served document, booted live:

- That operation declared `401` and `403`, each `HandlerError` only, and **no 503**. Platform
  routes are exempt from the tenant-status gate, so no other producer added one.
- The document had no `Refusal*` schema component.

### 3. The classifier's "no caller" premise is false

The brief, ADR-0484's open question 1 and ADR-0361's open-ends table all say
`classifyManifestEditRefusal` has no caller outside its test. `apps/architect-cli/src/tools.ts`
calls it from `proposeManifestEditTool`:

- The call runs after the manifest validates and after the file at the target path is read.
- It runs **before** the approver is asked.
- A non-null answer returns `manifestEditRefusalResult(refusal)` and writes nothing.

`git log -S` puts that call in `3e67a22`, the commit that added `tools.ts`. That commit is an
ancestor of both ADRs, so the claim was **wrong when written**. `tools.test.ts` already had an
end-to-end test proving the audit-disable refusal never reaches the approver.

The baseline the brief asked about already exists. The tool reads the file at the target path
(`existing`) and passes it as `current`. For a new path `current` is `null`, and the classifier
then answers `null` by design.

What the measurement found instead was two gaps.

- **The encryption-weakening refusal had no test through the tool.** That is the arm ADR-0484
  widened to trait-carried fields. Only the classifier's own unit tests covered it.
- **The person at the keyboard was told the opposite of what happened.** In human format,
  `announceToolResult` printed `[tool propose_manifest_edit OK]` and then the first 240 characters
  of the JSON the model receives. A hard refusal, such as a pack-bound entity's audit trail removed
  or a `phi` column moved to plaintext, read as a successful call. The sentence saying what was
  refused and why was past the cut. The model saw the refusal and the person did not.

## Decision

### 1. `--stripe-entitlement-gate` arms the gate; the secret mounts the webhook and nothing else

- **The flag is a boolean, off by default.**
  - With it, `node.ts` builds the `PostgresEntitlementResolver`, from one assignment outside the
    webhook block.
  - Without it, the webhook writes rows and gates nothing. `--license` is unchanged.
- **Three refusals, placed where each fact is visible:**
  - **At parse:** the flag on `--store memory` (it reads `meta.billing_subscriptions`, which that
    store does not have).
  - **At parse:** the flag beside `--license`. The license would decide, so the flag would do
    nothing, and ADR-0368 established that a silently inert flag is worse than an absent one.
  - **At boot, in `stripeRequirementRefusal`:** the flag with no webhook secret from either source.
    The secret may arrive through `STRIPE_WEBHOOK_SECRET`, which the parser cannot see by design
    (M-28's reason for that function). Nothing else writes the rows the gate reads, so a gate with
    no webhook refuses every tenant for ever. That is a falsely-armed state, refused rather than
    booted. `StripeRequirementInput.entitlementGate` is required, so a caller cannot inherit
    "not asked".
- **The `[entitlement]` boot line carries a coverage count whenever the webhook is mounted:**
  `Tenants without a subscription row: N of M`. It is said either way, including zero, because zero
  is the condition for arming the gate. The rules behind it:
  - **Which tenants count.** `SUBSCRIPTION_GATE_REACHES_STATUSES` is derived as every status where
    `blocksReads` is false, so all statuses but `deleted`. `suspended`, `archived` and
    `pending_deletion` still read, and the gate's 402 lands on a read.
  - **How the count is read.** The confinement is asked of Postgres (`row_security_active`,
    ADR-0362), not inferred.
    - Unconfined session: one statement.
    - Confined session (the shipped `crossengin_app`): each tenant is asked under its own context
      with `setTenantContextWithin`, inside one transaction. That is the read
      `PostgresEntitlementResolver.resolve` makes per request, so the survey and the gate cannot
      disagree.
    - A confined read of `meta.tenants` is `unknown`, because a partial tenant list would make any
      count meaningless.
  - **Bounds.** The confined route stops at `SUBSCRIPTION_SURVEY_CEILING` (10,000) and says
    "at least N of the first M examined".
  - **Failure.** A failed read is `UNKNOWN — … this is not zero`. The survey never throws.
- **The wording follows the source:**
  - Gate off: "would refuse each … arm it once this reads 0".
  - Gate on: "each is answering 402 no_subscription …", at warning level when the count is nonzero
    or unknown.
  - Under a license: the figure alone, because the parser refuses the Stripe gate beside a license,
    so advising to arm it would be a remedy that cannot be taken (ADR-0334).

### 2. A deployment-injected route declares its own refusals beside itself

- **`ExtraGatewayRoute.refusals?: readonly OpenApiRouteRefusal[]`**, filled by the module that
  builds the handler.
  - `compileOperateServer` gathers these into `OpenApiEmitInput.routeRefusals`, a required map, so
    a caller of the emitter states which routes declare what.
  - `OPENAPI_ROUTE_REFUSAL_STATUSES` is `403 | 503`. Each composes into an entry the emitter already
    builds:
    - the 403 beside the role refusal;
    - the 503 beside the route's own and the gateway's producers.
  - A declared code therefore names one producer and does not claim to be the only one.
- **The body schema.** Each code gets one component, `Refusal<Code>`. Its `error` is the code as an
  enum, `detail` is required, and any extra members are declared and required.
- **A new emitter refusal.** Two routes declaring one code with different bodies is now refused as
  `declared_refusal_conflict`. One component cannot describe two bodies, and describing one route
  with the other's schema would document a body the server does not send.
- **The two takeover refusals.** `OPERATOR_CREDENTIAL_TAKEOVER_REFUSALS` declares both on the
  operator route only. The statuses come from `CREDENTIAL_REFUSAL_STATUS`, so the document cannot
  state one status while the handler answers another. A status the emitter cannot compose throws at
  module load rather than being dropped.

### 3. The refusal is said to the person, and the weakening arm is tested through the tool

- **`toolResultLine` is the human-format announcement.** A `propose_manifest_edit` result with
  `applied: false` prints:

  ```text
  [tool propose_manifest_edit NOT APPLIED (<reason>)] <refusal> — <message> — <citation>
  ```

  It is printed **in full**, and it covers every not-applied reason, not only hard refusals.
  `user_denied`, `diff_too_large_to_review` and `file_changed_since_approval` were all being
  printed as `OK` too.
- **What does not change.** The result the model receives is unchanged and is still not an error,
  because the model is meant to read the refusal and propose something else. Other tools, errors
  and applied edits print as before.
- **A new end-to-end test in `tools.test.ts` covers the encryption-weakening arm through the tool:**
  - A trait-carried `phi` field moved to `internal` is refused `weaken_encryption_below_pack_minimum`.
  - The approver receives **no** request.
  - The file is byte-identical afterwards.
  - The control (`internal` → `phi`) is offered for approval.
- **What the measurement decided.** The classifier was already wired and already read
  trait-resolved fields. No wiring was added, because wiring it twice would be a second spelling of
  the gate.

## Alternatives considered

- **Keep one variable and add a grace period** (the gate admits a tenant with no row for N hours
  after boot).
  - **Why not:** it is a timer standing in for a fact. The fact is whether Stripe has written this
    tenant's row, and the survey counts it.
- **Refuse the gate at parse when no `--stripe-webhook-secret` flag is given.**
  - **Why not:** the secret may come from the environment. `stripeRequirementRefusal` exists
    because a parse-time check refused every environment-only deployment (M-28), and this would
    have reintroduced that defect.
- **Survey only when the gate is armed.**
  - **Why not:** the operator needs the number *before* arming. That is the whole point of
    splitting the flag.
- **Count with one statement whatever the session** (`count(*) FILTER (WHERE NOT EXISTS …)`).
  - **Why not:** as `crossengin_app` it sees no subscription rows. It would have answered 3 of 3
    where the truth was 2 of 3. Measured: the unscoped count is 0 as the app role and 1 as the
    owner.
- **Say `unknown` on a confined session rather than reading per tenant.**
  - **Why not:** the shipped role *is* confined, so the line would have been useless on the
    deployment that ships. The per-tenant read is the gate's own read.
- **Make `ExtraGatewayRoute.refusals` required.**
  - **Pros:** a new injected route could not land undeclared.
  - **Why not:** about 38 injected routes would each owe a declaration in one increment, most with
    refusal vocabularies nobody has measured. Absent means exactly what it meant before this field
    (the route names no code beyond the 401/403 every route carries). The emitter's input map is
    required, which is the layer where the compiler can ask.
- **Declare every credential-route refusal now.**
  - **Why not:** `self_not_permitted`, `user_not_active` and `not_a_person` (403), `unrecordable`
    (503), `account_locked` and the admission refusals (429), the 400s and the 404 each need a
    per-route reach decision. Half of them reach only the self route. That is not the two refusals
    ADR-0479 named, and the 403 and 503 already *admit* their bodies through `HandlerError`.
- **Record a hard refusal as its own transcript decision** (`refused` beside `interactive_denied`).
  - **Why not here:** `ARCHITECT_PROPOSAL_DECISIONS` mirrors a CHECK on `meta.architect_proposals`.
    That makes it a contract change, a catalog change and a `pg-value-set-domains` move, for a fact
    the row already carries in `denial_reason = 'refused'`. Recorded as open question 3.

## Consequences

- **Positive:**
  - Setting the webhook secret no longer refuses anyone.
  - An operator can see the count fall to zero and then arm the gate. On a confined role the count
    is the gate's own answer.
  - The API description names both takeover refusals on the one operation that answers them, with
    body schemas the handler's real outputs satisfy.
  - A person running `crossengin chat` is told when an edit was not written and why.
- **Negative:**
  - **Behaviour change.** A deployment that relied on the secret alone to gate now serves every
    tenant ungated after upgrade, until `--stripe-entitlement-gate` is added. That reopens reads
    and writes to tenants with no subscription, the opposite failure from the one closed.
    - It is the owner's decision, and the boot line says it either way.
    - No shipped compose passes the secret, so no shipped deployment changes.
    - `deploy/README.md` names the flag in its five-step order.
  - **Boot cost.** A confined deployment reads one transaction with two statements per tenant at
    boot. ADR-0455 measured that shape at about 0.35 ms per tenant on loopback.
  - **Undeclared refusal codes.** A route that answers a refusal code without declaring it is still
    described only by the generic `HandlerError`.

## Implementation notes

- **`apps/operate-server/src/cli.ts`:** `stripeEntitlementGate` on `ServeOptions`, the parse arm,
  the two parse refusals and the `--help` entry.
- **`stripe-secret-source.ts`:** `StripeRequirementInput.entitlementGate`, required, plus the boot
  refusal.
- **`entitlement-survey.ts`:**
  - `surveySubscriptionCoverage` and `formatSubscriptionCoverage`.
  - `subscriptionCoverageWarrantsWarning`, `SUBSCRIPTION_GATE_REACHES_STATUSES` and
    `SUBSCRIPTION_SURVEY_CEILING`.
  - The sentences now name the flag rather than the secret.
  - `EntitlementSurveyInput.coverage` is required (`null` when no webhook is mounted).
- **`node.ts`:**
  - The resolver assignment moved out of the webhook block, behind the flag.
  - The coverage survey and its log level sit in a localized block.
  - `entitlementGate` is forwarded to `stripeRequirement`.
- **`packages/operate-runtime/src/openapi.ts`:**
  - `OpenApiRouteRefusal`, `OPENAPI_ROUTE_REFUSAL_STATUSES` and `routeRefusalComponent`.
  - `OpenApiEmitInput.routeRefusals`, required, and the new `declared_refusal_conflict` refusal.
  - Declared arms are composed into the 403 and 503 entries.
- **`compile.ts`:** `ExtraGatewayRoute.refusals`, and the map built inside the document thunk.
- **`credential-routes.ts`:** `OPERATOR_CREDENTIAL_TAKEOVER_REFUSALS` on the operator route.
- **`apps/architect-cli/src/chat.ts`:** `toolResultLine`.
- **Deploy documents:**
  - `deploy/README.md`: *Turning on the subscription gate* rewritten with the five-step order.
  - `deploy/docker-compose.yml` and `deploy/.env.example`: the comments.
  - `deployment-defaults.test.ts`: the fence that pinned "There is no order that avoids the window"
    now asserts the order exists, the flag is parsed, the compose and example env no longer call the
    secret an arming, and the shipped compose does not pass the gate. That was a test written down
    as the specification of a defect (ADR-0372's class).

## Verification

### Unit tests

| Package | Result |
|---|---|
| `operate-runtime` | 1942 passed |
| `operate-server` | 6904 passed, 185 files |
| `architect-cli` | 350 passed |
| `@crossengin/testing` (workspace rules) | 829 passed |

All three packages typecheck.

### Mutations

Each was confirmed failing and then reverted:

- Dropping the declared 503 arm, or the declared 403 arm, from the emitter fails 2 tests each.
- Putting the resolver back inside the webhook block fails the wiring fence.
- Emptying the operator route's `refusals` fails the operator-route document test.
- Disabling the tool's refusal branch fails 2 tests.

**The harness failed its own reversal on the first two**, which is CLAUDE.md's recorded trap. A
deletion expressed as a replacement with `""` has an inverse that matches everywhere, so the guard
refused the restore and left the emitter mutated. It was restored by hand and re-tested (64/64).

### Live, PG 16 on port 55431

The setup:

- The catalog was applied by `crossengin apply --confirm` (994 statements, 0 failed).
- `crossengin_app` was provisioned by `deploy/postgres/roles/app-role.sql`: `superuser=f`,
  `bypassrls=f`, owns 0 tables.
- Four tenants were seeded: one active with a subscription row, one active without, one suspended
  without, and one deleted without.
- The server ran with `--pack erp-core --store pg` as `crossengin_app` unless noted.

Results:

| Arm | Configuration | Measured |
|---|---|---|
| Control (base-commit build) | secret only | subscribed **200**; unsubscribed **402** `no_subscription`; boot line "gate: ON … unset STRIPE_WEBHOOK_SECRET to disarm" |
| A | secret only | subscribed **200**; unsubscribed **200**; line "gate: off … Tenants without a subscription row: 2 of 3 — … arm it once this reads 0" |
| B | secret + `--stripe-entitlement-gate` | subscribed **200**; unsubscribed **402** `no_subscription`; line "gate: ON … 2 of 3 — each is answering 402" |
| C | `--stripe-entitlement-gate`, no secret | boot refused: "requires a Stripe webhook secret … nothing else writes the meta.billing_subscriptions rows it gates on" |
| D | owner role, secret only (the unconfined route) | **2 of 3**, the same figure by the other route |
| Zero | after inserting rows for the other two tenants | **0 of 3** — "would refuse no tenant" |

On the count of 3: the deleted tenant is excluded, and the suspended one counts.

The independent check on the confined arms: as `crossengin_app` the unscoped
`count(*) from meta.billing_subscriptions` answers **0** while the owner answers **1**. A survey
that did not read per tenant would have said 3 of 3.

**OpenAPI.** The server ran with `--credential-login --credential-admin-role platform_admin` and
`GET /v1/meta/openapi`.

| Build | `platform.users.credential.set` declares | `Refusal*` components |
|---|---|---|
| Base commit | `401`, `403` (`HandlerError`) | none |
| After | `401`; `403` `[HandlerError, RefusalRoleEscalation]`; `503` `[RefusalSubjectRolesUnresolved, HandlerError]` | `RefusalRoleEscalation` requires `error, detail, roles` |

`account.credential.change` declares neither.

**An instrument defect in my own probe, caught before it was recorded.** The first base-commit run
printed the new components. That server had refused to boot, because a hex pepper drew 14 distinct
bytes and the 16-value floor refused it. The probe then read the previous run's JSON from a file it
had not truncated. The rerun deletes the file first and uses a base64 pepper. A measurement must not
rest on an output nobody checked was rewritten.

**Not exercised live:** producing an actual `role_escalation` response, which needs provisioned
users holding platform roles. `credential-routes.test.ts` drives both refusals through the real
handler and asserts that each body satisfies the served document's schema for that code.

## Open questions

1. **The survey counts tenants with no row, not tenants whose row refuses.** A tenant whose latest
   row is `canceled` or `unpaid` is refused once the gate is on and is not in the count.
   `deploy/README.md` says so. Counting it would mean evaluating `evaluateEntitlement` per row in
   the survey.
2. **A reach declaration for the other credential refusals.** `self_not_permitted`,
   `user_not_active`, `not_a_person` and `unrecordable` are reachable and are still described only
   by `HandlerError` on their routes. 429 is not a composable status yet.
3. **A hard refusal is recorded in `meta.architect_proposals` as `interactive_denied`, with
   `denial_reason = 'refused'`.** So are `diff_too_large_to_review`, `file_changed_since_approval`
   and `existing_file_not_a_manifest`. `decision` therefore claims a person denied an edit nobody was
   shown. A `refused` / `not_offered` member is a contract and CHECK change.
4. **The classifier's baseline is the file at the target path.** A weakened copy written to a new
   path is not refused. Nothing is activated by writing a file, so this is consistent. It is worth
   knowing before anyone treats the CLI as the activation gate.
5. **The survey is boot-only.** An operator waiting for the count to reach zero restarts to read it.
   A route serving the figure would belong with the platform console's diagnostics (ADR-0364 Q6).
6. **ADR-0361 and ADR-0484 both carry the false "no caller" sentence.** This ADR corrects it
   (wrong when written; the call is in `3e67a22`). CLAUDE.md's open-items entries citing it need the
   same correction.
