# ADR-0492: One guarded model call for every AI assist feature

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0267, ADR-0311, ADR-0330, ADR-0450, ADR-0456, ADR-0462, ADR-0493 – ADR-0499 |

## Context

Until now the deployment's model had exactly one caller: the manifest designer (`ai-design.ts`).
Six features were about to be added that each ask the model one bounded question — a summary of a
design, an explanation of a refusal, a plain-English record query, an import column mapping, a
document extraction and an anomaly narrative. Every one of them needs the same guard the designer
already runs around its call:

- the tenant's residency profile asked before anything leaves the deployment (ADR-0450, ADR-0462);
- the request estimated and refused over a per-request ceiling before it is sent (ADR-0267);
- the tenant's month charged before the call and settled after it, atomically (M-16);
- the stream cut at a size cap and at the ceiling, and charged by the designer's rule when it is;
- the estimator's learned correction read and fed back (ADR-0330);
- the tenant pseudonym on the request instead of the tenant id (ADR-0456).

That guard lives inline in `designManifest`, interleaved with its retry, validation and repair
loop. Six features copying it would be ADR-0288's maintained list six times over, in the code that
decides what leaves the deployment and what it costs.

## Decision

`apps/operate-server/src/ai-assist.ts` is the one guarded call. `buildAiAssist` takes the provider,
the budget, the residency gate and the pseudonym source the designer already uses — `node.ts` builds
it beside the designer from the same `providerBuild`, `budget`, `providerAdmission` and
`aiTenantPseudonym` — and answers `complete(request)` with either the model's text or a named
refusal. The designer keeps its own loop; it is not rewritten onto this module, because what it does
around the call (attempts, validation, corrective messages) is not something the assist features do.

Four rules carry it:

1. **The feature set is closed.** `AI_ASSIST_FEATURES` names the six, and two total maps over it give
   each a default per-request ceiling (`AI_ASSIST_DEFAULT_MAX_REQUEST_DOLLARS`, all well below a
   design's) and an audit operation (`AI_ASSIST_AUDIT_OPERATION`). A seventh feature is a compile
   error until it states what one request may cost and how it is recorded.
   `--ai-feature-ceiling <feature>=<usd>` overrides one; a repeated feature is refused, because which
   ceiling wins must not depend on argv order, and the flag is validated at parse so a typo is a usage
   error naming the flag.
2. **Every refusal is named and has one status.** `AI_ASSIST_REFUSALS` (seven) and
   `AI_ASSIST_REFUSAL_STATUS` map each to a status, and `aiAssistRefusalOutput` is the one place a
   route turns a refusal into a response — a residency refusal through the registry's
   `aiProviderResidencyRefusal` (403 for `forbidden`/`undeclared`, 503 for `unresolved`), so it has
   one spelling (ADR-0462). A provider failure's message is not passed on: it can name an endpoint.
3. **Classified values reach a self-hosted model only.** `mayReceiveClassifiedValues` is true exactly
   when the endpoint is `self_hosted`. A feature asks this flag rather than the endpoint, so the rule
   has one spelling: a vendor endpoint, or a custom base URL this process cannot place (`unknown`),
   gets field names and never the value of a `pii`, `phi`, `commercial_sensitive` or `regulated` field.
4. **Each call is recorded, without its content.** `buildAiActionRecorder` files the feature, the
   provider, the model, the outcome and the cost in the tenant's own audit scope — never the prompt
   or the answer, which carry the tenant's data. A route records before it answers and refuses when
   the record cannot be written (ADR-0313's rule for a privileged act).

Fail closed throughout, as the designer does: an unpriced provider refuses (a ceiling that cannot be
computed is not a ceiling), an unreadable residency directory reads as `unresolved` and never as
allowed, and a ledger that throws on `reserve` is a refusal.

## Alternatives considered

- **Each feature calls the provider itself.**
  - **Why not:** six copies of the residency, ceiling, budget and pseudonym guard, each free to drop
    one clause; the designer's own history (M-16: a parsed per-request ceiling read by nothing) is
    exactly that failure in one copy.
- **Rewrite `designManifest` onto this module.**
  - **Why not:** its retry loop prices each attempt against the previous one's inflation, re-reserves
    per attempt and repairs the prompt between attempts. Pulling the call out would make this module
    carry a loop no other feature needs, or make the designer re-implement half of it around this
    one. The guard's *rules* are now stated twice (here and in the designer) and are pinned by tests
    in both; a third caller with a loop is the moment to extract further.
- **One shared per-request ceiling for every feature (`--ai-max-request-dollars`).**
  - **Why not:** a design is one large JSON document and a record query is one small one; a ceiling
    right for the first admits a runaway second at fifty times its cost.

## Consequences

- The six features in ADR-0493 – ADR-0499 build on this module; a model call outside it is a review
  finding.
- The monthly budget is shared by the designer and every assist feature: a tenant that spends its
  month on designs has none left for queries. A per-feature monthly split needs a feature column on
  `meta.architect_tenant_cost`, and is left open.
- `[ai-design] assist: …` at boot names the provider, whether classified values may be sent, and every
  feature's ceiling.

## Verification

`ai-assist.test.ts` (23 tests): the closed vocabulary and its two total maps; the flag parser's five
refusals and the repeated-feature refusal; an answer settling the provider's cost; the pseudonym on
the request; an unpriced provider, an over-ceiling estimate and a refused residency each sending
nothing; an unreadable residency directory answering 503 through the registry; a runaway answer cut
at the size cap and still charged; a provider failure not leaking its message; classified values
permitted for `self_hosted` only; and the recorder filing no prompt or answer. `cli.test.ts`: the
flag collected, and three malformed forms refused as usage errors. Live verification of the routes
that use this module is in each feature's ADR.

## Open questions

1. A per-feature **monthly** budget (above).
2. The designer and this module state the charging rule twice; extract it when a third caller needs
   a retry loop.
3. A call recorded `answered` is not linked to what the person did with the answer (a query run, an
   import committed); each feature records its own acts separately.
