# ADR-0495: A refusal is explained to the person who met it

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | Claude (slice C of the AI-assist batch) |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0418, ADR-0423, ADR-0462, ADR-0492 |

## Context

When the server refuses a request, the console prints what the server sent. ADR-0418 made that
honest about *whether* the API was reachable; it did not make it readable. A person who clicks Send on
an invoice in a workspace with no chart of accounts reads

> this write creates a 'JournalLine' whose 'ledger_account_id' must name an existing 'LedgerAccount'
> in this tenant, and none matched; nothing was written — set the tenant's finance account codes (PUT
> /v1/admin/settings, `finance`) …

which is correct and is addressed to an operator with `curl`, not to the person who clicked.

**Measured before designing: how many refusal codes can the server answer with?** No list existed. A
census was taken by reading source as text over the producers a console request can reach — every
non-test `.ts` under `packages/operate-runtime/src`, `packages/api-gateway-runtime/src`,
`apps/operate-server/src` and `apps/operate-web/app/api`, plus the web proxy's two helper modules —
looking for an object literal with an `error` key that is a refusal body (it has a `detail` key, or
sits after `body:`, `extensions:`, an `extensions =` assignment, or as a non-first call argument such
as `json(400, {...})`):

- **277 files, 622 sites.** **579** carry a literal code (or a ternary of literals): **217 distinct
  codes**. **43** carry a computed value (`error: refusal`, `error: err.error`, a template), and each
  was traced by hand to the vocabulary it reads — `CREDENTIAL_REFUSALS`, `MAKER_CHECKER_ERRORS`,
  `LIST_QUERY_REFUSAL_OUTPUTS`, a `PostingRefused` helper over four guard modules, `${surface}_not_served_by_store`, and so on.
- Resolved through those, **349 codes**, plus **36 problem type URIs** (`https://crossengin.io/errors/…`,
  `https://crossengin.dev/problems/…`) that a gateway problem carries in `type` with no code at all.
- A first, looser prototype found 222 literals and 71 computed sites; it was counting destructuring,
  type literals and a ternary's `? error :`, and it missed template codes. The figures above are
  the shipped rule's own output (`scanRefusalCodes` + `resolveRefusalCensus`), re-derived after this
  increment's own route was added.

Three things the census found that shape the design. **The code is not always at the top level**: a
gateway problem keeps it in `extensions.error` (ADR-0462), and 36 kinds carry only a `type` URI. **The
remedy usually depends on detail the body already carries as a field** — `field_not_declared` names
`field`, `record_referenced` names `referencedBy`, `invalid_transition` names `allowedFrom` — except
the one this feature was asked about first: `server_reference_unresolved` carried the target only
inside its prose, so the only way to say "set the finance account codes" for a ledger reference and
something else for any other reference was to parse the sentence. And **a pre-existing defect rode
along**: the record page treated any message beginning `409` as a concurrent edit and offered to
reload, so a 409 `server_reference_unresolved` on Send was answered with "someone else changed this
record".

## Decision

**A refusal is explained deterministically from a catalog keyed by its code, and a model is asked
only where the catalog has no entry.**

1. **`apps/operate-web/lib/refusal-catalog.ts`** holds, for every one of the 349 codes and 36 problem
   type URIs, a plain-language sentence of what happened and a concrete remedy that names the page
   (`Administration → Settings → Finance & tax`, `Reports → Period close`) or the role to ask. An
   entry that depends on detail reads a **structured field** the refusal carries and never the prose:
   `field`, `referencedBy`, `allowedFrom`, and — new — `reference`.
2. **`server_reference_unresolved` carries `reference: {entity, field, target}`** (`handlers.ts`), so
   the catalog names the settings remedy exactly when `target` is `LedgerAccount`. Nested rather than
   a top-level `field`: that key means "the caller's input is wrong", and this reference is one the
   server wrote, which nothing on the caller's form can fix. The existing assertion that the body has
   no top-level `field` is kept.
3. **The sixteenth workspace rule**, `packages/testing/src/strategy/refusal-codes.ts`, takes the census
   above on every run and compares it with the catalog **in both directions**: a code the server can
   emit with no entry is `missing`, an entry for a code nothing emits is `stale`, a duplicate key is
   `duplicated`. Every computed site must be declared in `REFUSAL_CODE_SOURCES` with its occurrence
   count and the vocabulary it reads, so a new `error: someVariable` is `undeclared_site` rather than
   silently uncatalogued, and a declaration whose vocabulary cannot be read is `vocabulary_unreadable`
   rather than an empty set. Negative controls in its test add a site, a literal, a stale entry and a
   wrong count and assert each finding.
4. **The console renders it.** `ApiError` keeps the problem `type` and the body's structured fields;
   the code is the top-level `error`, else `extensions.error`, else the `type` URI.
   `requestFailureSentence` puts the catalog sentence and remedy first and the code and server
   message after them in parentheses, for every page that already renders through it; the record
   page, the entity list (load, export, bulk delete, bulk transition, create) and Settings render
   `RefusalNotice`, which shows the remedy and folds the code and server message into a "Technical
   detail" disclosure. The record page's reload offer now keys on the codes `conflict` and
   `state_changed` rather than on a `409` prefix.
5. **The model only fills the gap**, through `POST /v1/ai/explain-refusal`
   (`refusal-explanation-route.ts`), mounted beside the designer inside `--ai-design`. It is a person-
   only route (a bare api-key is 403 `principal_names_no_person`), calls `AiAssist.complete` with
   feature `refusal_explanation` and that feature's ceiling, and is told **only** the code, the status,
   the operation with every id-like segment replaced by `{id}`, and — to a self-hosted model only — the
   server's message; a vendor endpoint gets `(withheld …)` in its place, because on this path the
   message is by construction text this console did not recognise, so nothing establishes it carries
   no classified value. The prompt instructs it to say it does not know the remedy rather than invent
   one. The call is recorded (`ai.refusal_explanation`, model and token counts, no prompt and no
   answer) before the answer is returned, and an unrecordable call is 503. The console shows the
   answer under "Written by AI — it may be wrong". The button appears only for a refusal the catalog
   does not explain, which in a matched console and server is none — it exists for a proxy's own 5xx
   page or a code a newer server added before the console was rebuilt.

## Alternatives considered

- **Derive the census from the OpenAPI document's declared refusals.**
  - **Why not:** measured, the document declares refusals on a fraction of operations by design
    (ADR-0471 declares only what a producer can answer, and ExtraGatewayRoutes may declare only
    403/503), so it is a strict subset of what the census finds; a catalog totalled against it would
    miss the codes a person actually meets on list and write routes.
- **Explain by code family (`*_not_served`, `*_unavailable`) rather than per code.**
  - **Why not:** the remedy is what the person needs and it differs inside one family —
    `filter_not_served_by_store` and `search_not_served_by_store` share a suffix and not a remedy —
    so a family rule produces sentences that are true and useless. Per-code entries are built from a
    handful of shared builders, which keeps the catalog short where entries really are alike.
- **Explain on the server, sending a `humanMessage` with every refusal.**
  - **Why not:** it changes the body of 349 codes across three packages and every client that
    snapshot-tests one, and the remedy names console pages, which are the console's to know. The
    server's half is the structured fields, which is what it now adds for the one code that lacked one.
- **Parse the server's prose for the detail (the entity in `server_reference_unresolved`).**
  - **Why not:** refused by the brief and by measurement — the sentence was written in ADR-0423 and
    rewritten in ADR-0465 (`git log -S`), and a remedy keyed on a substring of it would silently
    stop naming the settings page.
- **Ask the model for every refusal and drop the catalog.**
  - **Why not:** a model's reading is a guess, costs a call per refusal, and cannot know this
    deployment's page names; the catalog is deterministic and checkable, and the model is kept for
    the one case no catalog can hold.
- **Declare the route's refusals for the API description.**
  - **Why not (for now):** a route may declare only 403 and 503, the route's own code
    `explanation_unusable` is a 502, and its shared codes (`principal_names_no_person`,
    `ai_unavailable`, `unrecordable`, the AI-assist refusals) are the same codes this batch's sibling
    AI routes answer — two routes declaring one code with two sentences makes the document refuse to build
    (`declared_refusal_conflict`). Left to one shared declaration.

## Consequences

- **Positive:** every refusal the console can meet from this server has a sentence and a remedy, and
  a new code without one fails the workspace rule before it ships. The Send-without-accounts case
  tells the person where to go. The model is used only where it adds something, never sees a record
  id, and is recorded.
- **Negative:** 385 catalog entries are prose that must be kept true by hand — the rule checks that
  an entry exists, not that its remedy is right. The census reads source as text and is bounded by
  its producer list (below). The catalog is English only.

## Verified live

PostgreSQL 16 throwaway cluster, catalog applied with `crossengin apply --confirm` (1001 statements,
0 failed), `app-role.sql` → `crossengin_app` (superuser=f, bypassrls=f, owns 0 tables),
`document-indexes` as owner, one tenant and one user row. The real server ran **as `crossengin_app`**
with `--pack erp-core --store pg --ai-design --ai-design-role erp_admin --idempotency-store pg`
(boot: `row-level security: role crossengin_app is confined on all 117 policied table(s)`). Port note:
55443 was already bound by another agent's HTTP server (its `cwd` is a sibling worktree), so the
cluster listened on a Unix socket only under that port number.

Refusals through the real server, then each response body turned into an `ApiError` exactly as
`lib/api.ts` does (`new ApiError(res.status, await res.text())`) and run through the console's
`explainRefusal` / `requestFailureSentence`:

| Arm | Request | Server answer | Console says |
|---|---|---|---|
| 0 | `POST /v1/invoices` with `net_total` | 422 `field_not_declared`, `field: net_total` | “net_total” is not a field of this kind of record … Remove that field … |
| 1 | `POST /v1/invoices/{id}/send`, no account codes | 409 `server_reference_unresolved`, `reference.target: LedgerAccount` | … one of the ledger accounts it needs is not set up … set the account codes in Administration → Settings → Finance & tax … starter chart … |
| 2 | `PATCH /v1/invoices/{id}` `{"state":"paid"}` | 422 `lifecycle_state_not_writable` | A record's status cannot be edited directly … Use the action buttons on the record … |
| 3 | `post` a journal entry dated in a closed period | 422 `period_locked` | … falls in an accounting period that is closed or locked … ask your finance lead to reopen the period (Reports → Period close). |

For all four `explainRequestBody` answered `null`, i.e. the console offers no AI button for a
catalogued refusal — the control for arm 5. Arm 0 was not planned: the first invoice request named a
field the manifest does not declare, and the server's own refusal of it is the fourth case.

AI path, through a fake OpenAI-compatible server on 127.0.0.1:55543 (`LOCAL_LLM_BASE_URL`), with an
uncatalogued code:

| Arm | Request | Answer | Model calls |
|---|---|---|---|
| 5 | person key | 200 `{explanation, aiWritten: true, provider: local/fake-local, messageSent: true}` | 1 |
| 6 | bare api-key (no principal) | 403 `principal_names_no_person` | 0 |
| 7 | `code: "x y"` | 400 `invalid_request` | 0 |
| 8 | fake answers empty (control) | 502 `explanation_unusable` | 1 |

The request the fake received carried exactly `{"code","status","operation":"POST /v1/invoices/{id}/send","message"}`
— the record id `rec_mxlm76hh0001` replaced — and the system prompt's do-not-invent instruction.
`meta.audit_log` holds two `ai.refusal_explanation` rows in the tenant's scope, actor
`{kind: user, userId: …2222}`, `after` = `{model, provider, outcome: answered | provider_error,
inputTokens, outputTokens, costUsd}`, and **0** rows containing either the message or the answer text.
The vendor arm (message withheld) and an unrecordable call (503) are covered by
`refusal-explanation-route.test.ts` with the real `buildAiAssist`, not live.

Suites: `@crossengin/testing` 24 files / 836 tests; `operate-runtime` 63 / 1981; `operate-server`
200 / 7178; `operate-web` 14 / 609 (11 / 391 in the catalog test alone); typecheck clean on all four;
`next build` clean.

## Open questions

1. **The census is bounded by its producer list.** A refusal from a package outside the four
   directories (a store throwing a coded error that a handler forwards unchanged) is caught only if
   the forwarding site is declared; `REFUSAL_CODE_SOURCES`' `forwarded` kind records each such site,
   and the scanner cannot prove there are no others.
2. **Only three pages render the full notice.** The rest get the catalog sentence through
   `requestFailureSentence`, which is the explanation without the AI button and without the
   disclosure. Sub-panels (related records, platform pages) that store a string rather than the
   caught error cannot offer "Explain this", because the operation and body are gone by then.
3. **The AI-assist codes want one shared OpenAPI declaration** across this batch's routes.
4. **A remedy can go stale while the rule stays green**: it checks that an entry exists, not that
   `Reports → Period close` is still where a period is reopened. A fence over page names against the
   console's routes is the obvious next rule.
5. **`ApiError` does not carry the operation**, so each page passes its own `METHOD /v1/...` string.
