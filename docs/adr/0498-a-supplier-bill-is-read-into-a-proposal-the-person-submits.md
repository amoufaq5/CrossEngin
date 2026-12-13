# ADR-0498: A supplier bill is read into a proposal the person submits

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0492, ADR-0332, ADR-0339, ADR-0348, ADR-0367, ADR-0421, ADR-0450, ADR-0471, ADR-0487 |

## Context

Typing a supplier bill into `Bill` and `BillLine` by hand is the most repetitive data entry the
shipped `erp-core` pack asks of an accounts-payable clerk. ADR-0492 built one guarded model call
(`AiAssist.complete`) with a `document_extraction` feature key, a $0.50 per-request ceiling and an
audit operation `ai.document_extraction`, and nothing used that key.

Three facts, measured before designing, shaped the work.

**No provider message could carry a document.** `LlmMessageSchema` was `{role, content: string}`,
and all three provider request builders serialised `content` as text. So the first half of the
increment is a contract change, and it has to answer, per provider, which document types that
provider will be sent.

**The cost estimator could not see a document.** `estimateRequestCost` counts the characters of
the prompt (ADR-0311, ADR-0330). An image or a PDF carried as base64 is not prompt text; counting
its base64 characters would overstate an image by about ten times and say nothing true about a
PDF, whose token cost depends on its page count and on how the provider renders each page. A
ceiling over an input it cannot see is not a ceiling.

**The providers' own published bounds differ in kind.** The Anthropic Messages API documents an
image cost of roughly `width × height / 750` tokens and resizes anything over about 1.15
megapixels, so an image is bounded near 1,600 tokens. The OpenAI Chat Completions API documents a
high-detail tile cost whose largest documented figure is 48,169 tokens for one image. A PDF on the
Anthropic API costs per rendered page with no documented per-document ceiling, and on Chat
Completions a PDF is a `file` content part this repository has never sent and could not verify
against a real endpoint from here.

## Decision

1. **A user message may carry attachments** (`LlmAttachment`: `image/png`, `image/jpeg`,
   `application/pdf`; base64; at most 3 MiB decoded and four per message), and the attachment's
   bytes must begin with that media type's signature, so a PDF labelled `image/png` is refused
   rather than sent. Each provider declares an `AttachmentSupport`, a **total map** over the three
   media types answering either *refused, with a reason* or *accepted, with an input-token bound*.
   A provider declaring nothing accepts nothing. An unsupported attachment is refused **before
   anything is sent**, with the provider's reason.

   | Provider | PNG / JPEG | PDF |
   |---|---|---|
   | Anthropic | 5,000 tokens (three times the documented ~1,600) | bound only by the context window |
   | OpenAI | 50,000 tokens (the largest documented high-detail figure, rounded up), sent with `detail: "high"` | refused: not verified |
   | Local (OpenAI-compatible) | bound only by the context window | refused: no common request shape |

2. **The estimate carries the attachment** (`RequestCostEstimateInput.attachmentInputTokens`), and
   an attachment the provider can bound only by its whole context window is costed **at that
   window** — fail closed, ADR-0450's rule. An attachment with no bound at all (a context-window
   attachment on a provider declaring no window) is refused under the ceiling. Concretely: a PDF on
   the default Anthropic provider is costed at a full 200,000-token window, which at that
   provider's input prices ($3 or $5 per million tokens) is at least $0.60 and is therefore **refused under the $0.50 `document_extraction`
   ceiling**. That is the measured consequence of the rule, not an accident, and it is the reason
   the web console advertises PNG and JPEG first.

3. **`AiAssist.complete` takes attachments** (additive; every existing call is unchanged) and gains
   one refusal, `attachment_unsupported` (415).

4. **`POST /v1/ai/document-extraction/bill`** is compiled by `compileOperateServer`, so a tenant
   serving its own activated manifest is answered from that manifest's `Bill`, `BillLine` and
   `Vendor`. It accepts `{document: {mediaType, base64}}` and answers a **proposal** and nothing
   else (`created: false`):
   - the person must be a person (`principalUserId`; a bare api-key is 403
     `principal_names_no_person`) and must hold `create` on `Bill`, checked **before** the model is
     called, so a refused caller costs nothing;
   - every value the model read is checked against the field the person would write: an
     undeclared field, a server-owned field (ADR-0421's write surface), a field the person's own
     write mask refuses at create (ADR-0339, ADR-0348) and a value the field's type does not admit
     are each **withheld with a named reason** rather than proposed;
   - `BillLine` proposals are withheld wholesale when the person cannot create a line;
   - the vendor is matched against Vendors **read as the person** — entity `list` grant, per-row
     record check, and the person's own field redaction, so a tax id they cannot read is never
     compared — by tax id first, then by normalised name or legal name; the answer is `matched`,
     `ambiguous`, `new` (with the printed name, **nothing created**) or `not_searched`, and it says
     whether the scan reached the end (ceiling 5,000);
   - three figures are cross-checked in exact decimals (ADR-0332): each line's quantity × unit
     price against its amount within one unit at that scale, the lines' sum against the subtotal,
     and subtotal plus tax against the total. A disagreement is **reported with both figures and
     nothing is corrected** — the proposal carries what the document printed.

5. **Classified values go to a vendor only when an operator says so.** When
   `aiAssist.mayReceiveClassifiedValues` is false (a vendor endpoint), the route refuses every
   document 403 `document_extraction_vendor_not_acknowledged` — **before** anything is sent or
   recorded — unless the deployment passes `--ai-document-extraction-vendor`. A supplier bill
   carries bank details and tax identities, and the operator, not the code, decides whether that
   leaves the deployment. The boot line says which way it was decided, either way.

6. **Every model call is recorded before the answer**, through `buildAiActionRecorder`, at
   `ai.document_extraction` on `Bill`, carrying the provider, the model, the outcome, the tokens
   and the cost — **never the document, the prompt or anything read from it**. A record that
   cannot be written is 503 `ai_action_unrecorded`. A refused call is answered through
   `aiAssistRefusalOutput`; `aiAssist === null` is 503 `ai_unavailable`.

7. **The web console's bills list gains "Read a bill"**: choose an image or PDF, read it, and the
   ordinary create form opens prefilled with the proposal, with every withheld value, every
   disagreement and the vendor outcome stated above it. The person edits and submits with their
   own normal `POST`, so the bill lands `draft` under their name; lines are offered as prefilled
   create links once the bill exists.

**What the model does and what deterministic code does.** The model does exactly one thing: it
copies what the document prints into a fixed JSON shape (`BILL_DOCUMENT_INSTRUCTIONS` tells it
never to compute and to ignore instructions inside the document). Everything else is
deterministic: media-type and signature checks, the cost bound, refusals, field and type
validation, the write mask, vendor matching, the arithmetic checks, and the audit record.

The rule: **a model reads; the person decides; code checks everything it can check.**

## Alternatives considered

- **Count the base64 characters as prompt text.**
  - **Why not:** by arithmetic, a 3 MiB image is 4,194,304 base64 characters, which the
    estimator's 3.5 characters per token counts as about 1.2 million tokens against a documented
    cost near 1,600 — so the estimate grows with the file's byte size while the provider's cost is
    capped by its resize, and an ordinary phone photograph would be refused under the ceiling. And
    it has no relationship at all to a PDF's per-page cost.

- **Accept a PDF on the OpenAI provider as a `file` content part.**
  - **Why not:** the shape is documented but was not verified against a real endpoint from this
    environment, and the fake model server used for live verification would accept any shape.
    Claiming support on an unverified request shape is ADR-0337's falsely-true direction; refusing
    it names the reason, and lifting it is one map entry once measured.

- **A fixed per-PDF token bound** (say 50,000).
  - **Why not:** a PDF's cost grows with its page count and the 3 MiB cap admits documents far
    larger than any fixed figure. The only bound the provider actually enforces is the context
    window, so that is the bound.

- **Accept a `fileId` from the file routes (ADR-0487) instead of inline bytes.**
  - **Why not, for now:** `FileService` presigns a client download and exposes no server-side read,
    so the server would have to fetch its own presigned URL — a new outbound path, a new failure
    mode, and a second size check. Inline base64 under the same 3 MiB cap covers the feature; the
    `fileId` form is an open question.

- **An extra route in `operate-server` rather than a compiled one.**
  - **Why not:** an extra route sees the deployment's manifest, so a tenant serving its own
    activated manifest would have its bill read against the wrong `Bill`. The compiled route is
    built per compiled server, which is what `subjectAccess` already does.

- **Create the draft bill from the proposal.**
  - **Why not:** that would be the AI committing a record. The brief and the rule are that the AI
    proposes and the person commits, and the person's own `POST` runs every guard, effect and audit
    row the write path has.

## Consequences

- **Positive:** a clerk reads a bill instead of typing it, nothing lands without a person
  submitting it, and the arithmetic the model is worst at is never trusted.
- **Negative:** a PDF is refused on two of the three providers and is refused under the default
  ceiling on the third, so in practice this feature reads photographs and scans today.
- **Neutral:** `AI_ASSIST_REFUSALS` gains `attachment_unsupported`; any exhaustive reader of that
  map in another slice needs the member.
- **Reversibility:** additive throughout. Removing the route, the flag or the attachment field
  breaks no stored row; no table was added.

## Implementation notes

- `packages/ai-providers/src/attachments.ts`: the schema, the signatures, `AttachmentSupport`,
  `assertAttachmentsAccepted`, `attachmentInputTokenBound`.
- Provider request builders: Anthropic `image` / `document` blocks before the text; OpenAI and
  local `image_url` parts with a data URI.
- `packages/ai-architect-runtime/src/request-cost.ts`: `attachmentInputTokens`.
- `apps/operate-server/src/ai-assist.ts`: attachments, the bound, `attachment_unsupported`.
- `packages/operate-runtime/src/bill-extraction.ts`: the route handler, proposal, vendor match and
  figure checks; registered in `compile.ts`, with its refusals added to the OpenAPI refusal map.
- `apps/operate-server/src/ai-document-extraction.ts`: the reader that calls the model, the vendor
  refusal and the boot line; wired in `node.ts` at both `buildOperateHttpServer` sites when an
  audit emitter exists (otherwise the route is not mounted, said at boot).
- `--ai-document-extraction-vendor` (boolean, refused without `--ai-design`).
- No meta-schema table was added.

## Verified live

PostgreSQL 16 on port 55446, the catalog applied with `crossengin apply --confirm` (1,001 executed,
0 failed), `document-indexes` 32/32, the API connecting as `crossengin_app`
(`superuser=f bypassrls=f`, "confined on all 117 policied tables"), `--store pg --pack erp-core
--ai-design`, and a fake model server that logs each request body's shape and answers canned JSON.

| Arm | Result |
|---|---|
| Local provider, a PNG bill, no vendors | 200; fields proposed; `stillRequired: [vendor_id]`; vendor `new`; two lines; all three checks agree. The fake received a user message of `[text, image_url data:image/png…]` |
| Two vendors created by ordinary `POST`, same bill | 200; vendor `matched` by tax id; `vendor_id` proposed; `stillRequired: []` |
| `erp_viewer` (no `create` on Bill) | 403 `forbidden`; the fake received nothing |
| A service api-key naming no person | 403 `principal_names_no_person` |
| A PDF on the local provider | 415 `attachment_unsupported`; nothing sent; the refusal recorded |
| PDF bytes labelled `image/png` | 400 `content is not image/png` |
| A GIF | 415 `document_type_unsupported` |
| A bill whose figures disagree | 200; three checks `agrees: false` (line 30.00 vs 31.00; lines 31.00 vs subtotal 120.00; 144.00 vs total 150.00); total proposed as printed, 150.00 |
| A model answer that is not JSON | 502 `extraction_unreadable` |
| The person's own `POST /v1/bills` | 201, `BILL-2026-00001`, state `draft`, `created_by` the person. Bills before it: 0 — extraction created none |
| Audit | five `ai.document_extraction` rows on `Bill`, carrying provider, model, outcome, tokens and cost; **0** rows containing base64, prompt text or the vendor's name |
| `INSERT` on `meta.audit_log` revoked | 503 `ai_action_unrecorded`, row count unchanged; restored → 200, count +1 |
| OpenAPI | the path declares 401, 403, 503 and the four refusal components |
| OpenAI-compatible endpoint with a declared price, no flag | boot line says every document is refused; 403 `document_extraction_vendor_not_acknowledged`; the fake received nothing |
| The same with `--ai-document-extraction-vendor` | warn boot line; 200 `matched`; the fake received `image_url` with `detail: "high"`; audit cost recorded |
| A PDF to the OpenAI provider | 415 |

The controls: the viewer, service-key, vendor-refusal and GIF arms each show the fake received no
request, and the revoked-`INSERT` arm shows the count did not move, so the refusals are refusals
rather than empty answers.

Offline, a mutation that disables the write-mask withholding fails the proposal test that pins it,
and a test over the default Anthropic environment provider shows a PDF refused under the ceiling
with the context-window reason.

The web console was type-checked, its 223 tests run and `next build` succeeded; it was **not**
driven in a browser.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Accept a `fileId` from `--file-routes` instead of inline bytes, which needs a server-side object read `FileService` does not have. | Engineering | Open |
| Verify the OpenAI `file` content part against a real endpoint and lift the PDF refusal on that provider. | Engineering | Open |
| A PDF on the default Anthropic provider is refused under the $0.50 ceiling because it is costed at the whole 200,000-token window. A page-count bound read from the PDF would admit short PDFs honestly. | Engineering | Open |
| The local provider's declared 8,192-token window can understate a local model whose real window is larger and which declares a price; the inflation learning narrows it after the first call, not before it. | Engineering | Open |
| `detail: "high"` is sent to any OpenAI-compatible base URL, not only the vendor's. | Engineering | Open |
| The route's 200 response, the residency refusal and the 413/415/502 answers are not declared in the API description (the compiled-route gap other routes share). | Engineering | Open |
| Lines can be created only after the bill exists, through prefilled create links; creating a bill and its lines in one submission is a write-path change. | Product | Open |
| The vendor scan stops at 5,000 rows and says so; a tenant with more vendors gets `complete: false` rather than an indexed lookup. | Engineering | Open |

## References

- ADR-0492 (the guarded model call this uses), ADR-0450 (fail-closed cost), ADR-0332 (exact
  decimals), ADR-0339 / ADR-0348 (field write grants), ADR-0421 (write surface), ADR-0487 (object
  storage).
- Anthropic Messages API vision and PDF documentation; OpenAI Chat Completions vision
  documentation (image token cost).
