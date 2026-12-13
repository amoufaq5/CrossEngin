# ADR-0497: A spreadsheet import is a preview and the person's own creates

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0386, ADR-0421, ADR-0423, ADR-0428, ADR-0485, ADR-0492 |

## Context

A business adopting the platform arrives with its records in spreadsheets, and nothing served a way
to bring them in. Measured at `9885633`:

- `@crossengin/migration` had **zero importers**, 12 declared source kinds and **no parser for any
  of them** — including CSV (register P1.13). It models schema inference and field mappings whose
  identifiers are regex-bound (`ENTITY_REGEX`, a `snake_case` field-name rule), which a spreadsheet
  header such as `Vendor Name` or `TIN` does not satisfy.
- `deploy/README.md` stated **"No import, backfill or bulk route"**, fenced by
  `deployment-defaults.test.ts`, whose biconditional ties that sentence to the absence of any CLI
  flag matching `/import|bulk|backfill|onboard/`.
- The console offered no way to load existing records, so a tenant with 50 vendors either retyped
  them or wrote a script against `POST /v1/vendors`, meeting the five hazards ADR-0417 recorded in
  *Loading existing records* (duplicate unique values, idempotency replays with an empty body, a
  re-posted id answering 500, a caller-supplied sequence value not advancing the allocator, and the
  bootstrap key's 403).
- ADR-0492 made every model call one guarded `AiAssist.complete` with a per-feature ceiling,
  including `import_mapping` ($0.250), and nothing called that feature.

Two constraints decide the shape. A write made on the person's behalf must be the person's own write
— through the create handler's mask, validation, guards, effects and audit row (ADR-0421, ADR-0428)
— or the import becomes a second write path that disagrees with the first. And a model may only see
a classified value when the endpoint is one `mayReceiveClassifiedValues` admits (ADR-0492), which a
spreadsheet's sample cells make concrete: the TIN column of a vendor file is a tax identifier.

## Decision

`--record-import` mounts three **read-only** routes on every compiled server (so a tenant serving its
own activated manifest previews against that manifest), and the console's `/import` page drives them:

1. **`POST /v1/meta/import/analyze`** — parses the CSV and proposes a mapping **deterministically**:
   an exact or entity-prefixed header match (`vendor_code`, `Vendor Code`, `vendor code`, and a
   reference field's name without `_id`), then a value-shape rule (email, url, phone, date,
   datetime) when **exactly one** unmapped column and **exactly one** unmapped field of that shape
   remain and at least 80% of the column's non-empty cells have it. An ambiguous match is left
   unmapped rather than guessed.
2. **`POST /v1/meta/import/suggest`** — asks the model only about the columns still unmapped, with
   the writable fields (names, kinds, enum members), each column's header and inferred shape, and up
   to three sample values. **Samples are withheld** — every unmapped column's — while any
   sensitive-classified writable field is still unmapped and the endpoint may not receive classified
   values, because then any unmapped column could be that field's data
   (`classified_field_unmapped`); and otherwise any email- or phone-shaped column's
   (`value_looks_personal`). The answer is validated: only a column that was asked, only a
   candidate field (writable, not server-owned, importable, not already mapped), each once — a
   rejected proposal is returned with its reason. A person's session is required (a credential
   naming nobody is 403 `principal_names_no_person`), no provider is 503 `ai_unavailable`, and the
   call is recorded through `buildAiActionRecorder` **before** the answer is served: an unrecordable
   call is 503 `ai_action_unrecorded` and its answer is not sent.
3. **`POST /v1/meta/import/preview`** — a dry run of every row as the create handler would judge it
   **as this person**: the create write mask once for the mapped keys, then per row the same
   `precheckCreate` the create arm now runs (extracted from it, not re-spelled: mask, surface,
   settings and literal defaults, stamps, validation, file references), the write guards, references
   resolved by id or by a bare unique text key the person may list, and `duplicate_in_file` for a
   unique value repeated in the file. Nothing is written. Each good row comes back with the body to
   post and an idempotency key.

**The commit is the person's own browser posting each previewed row to the entity's normal create
route**, sequentially, with its `Idempotency-Key`, after the person ticks *I have checked the mapping
and the preview*. There is no server-side bulk write. Progress is shown, a stop button stops after
the row in flight, and refused rows and preview errors download as a CSV error report.

The rules behind it:

- **The model proposes and the person commits.** The deterministic proposal comes first and is
  never overwritten by the model; the model fills only what is still unmapped, and its output is
  a proposal the person edits.
- **A sample value is withheld unless the endpoint may receive it, or the column cannot be the
  classified field's.** "Cannot tell which column is the TIN" is the case to withhold for, not to
  guess past.
- **A row's idempotency key is keyed on the row's own cells**, sorted by header, plus its ordinal
  among identical rows — not on the file. The workflow the import invites is *fix the refused rows
  and import the corrected file again*; keyed on the file's digest, every row already created would
  get a new key and be created twice. A changed mapping over the same cells sends a different body
  under the same key, which the gateway refuses `conflict_idempotency_mismatch` — the louder wrong
  answer.
- **CSV only, bounded.** RFC 4180 with quoted fields, CRLF/LF/CR, a BOM; 1 MiB, 2,000 data rows,
  100 columns, 10,000 characters per cell. An `.xlsx` (a ZIP signature) is refused
  `xlsx_not_supported` with *export as CSV*, and a single header column containing `;`, tab or `|`
  is refused `delimiter_not_comma`. The parser is `@crossengin/migration`'s `parseCsv`, dependency
  free, giving that package its first importer.
- Kinds that cannot come from a cell — `duration`, `json`, `file`, `currency_amount`, the two geo
  kinds and arrays — are refused as mapping targets (`field_not_importable`) through a total map over
  the field kinds.

## Alternatives considered

- **A server-side bulk create route** (`POST /v1/<entity>/import`).
  - **Pros:** one request; the server can batch the inserts.
  - **Cons:** a second write path. Every per-record behaviour — the write mask, ADR-0421's refusals,
    the guards and effects, ADR-0428's audit row per write, the 409 on a duplicate, the sequence
    allocator — would have to be re-run or skipped, and a partial failure inside one request has no
    answer a client can act on per row.
  - **Why not:** the commit is the person's own creates, so there is nothing to keep in step. The
    cost is measured, not guessed: 42 sequential creates against a local cluster took seconds.
- **Key the row's idempotency key on the file's digest and the row number.** This was the first
  implementation. It replays the identical file, and the live run measured the defect it has: a
  file corrected and re-imported gives every row a new key, so the 42 already-created rows would be
  posted again — duplicates on any entity without a unique field. Keyed on the cells, the corrected
  file replayed **42 and created 2**.
- **Reuse `@crossengin/migration`'s `FieldMapping`/`EntityMapping` schemas** for the mapping. Their
  identifier regexes refuse an ordinary spreadsheet header, and their transform vocabulary describes
  a pipeline this flow does not run. The mapping here is a plain `header → field | null` object.
- **Read `.xlsx`.** A spreadsheet reader is a ZIP plus XML dependency with a long tail of number and
  date formats; every spreadsheet program exports CSV, and the refusal says so.
- **Send sample values to every model and rely on the person to choose a self-hosted one.** That is
  the disclosure ADR-0492's `mayReceiveClassifiedValues` exists to prevent; the withholding is
  decided by the endpoint the deployment configured, which the person cannot change.
- **Let the model map every column.** The deterministic pass maps the columns whose header names the
  field and costs nothing; on the 50-vendor file it mapped 7 of 11 before any call.

## Consequences

- **Positive:** a tenant can load existing records from the console with per-row errors before
  anything is written and a downloadable report after; every record imported is an ordinary create
  by the person, audited as theirs; a re-import of a corrected file creates only the fixed rows.
- **Positive:** `import_mapping` has its first caller, through the guarded seam, recorded before it
  answers.
- **Negative:** commit is one request per row and the browser must stay open; 2,000 rows is the cap
  for that reason.
- **Negative:** idempotency lasts the gateway's 24 hours. A corrected file re-imported a day later
  creates again what a unique field does not refuse.

## Verified live

PG 16 on port 55445, the full catalog applied (1001/1001), `app-role.sql` run so the API connects as
`crossengin_app` (`NOSUPERUSER NOBYPASSRLS`), `document-indexes` applied, `--store pg` with
`--ai-design --record-import`, a model endpoint served by a local fake that records every request.
The person is a provisioned user with an `erp_admin` membership, signed in through
`POST /v1/auth/token`.

A 50-row vendor file with eight deliberately bad rows (two missing names, two malformed emails, two
unknown payment terms, an unknown status, a repeated vendor code):

- **analyze** mapped 7 of 11 columns deterministically (five by header, Email and Phone by shape).
- **suggest** asked about the 4 left (`Legal Entity`, `TIN`, `Terms`, `Notes`); the endpoint was an
  OpenAI-compatible custom base URL, classed not self-hosted, so all four columns' samples were
  withheld (`classified_field_unmapped`). It accepted `legal_name`, `tax_id`, `payment_terms` and
  rejected the model's `Notes → id` as `field_not_a_candidate`.
- **The captured prompt** contained 0 occurrences of any TIN value (`TIN-SECRET-…`), email, phone,
  legal name, note or terms value — only field names, kinds, enum members, headers and value shapes.
  The `meta.audit_log` row (`ai.import_mapping`) named the person, the provider, the model, the
  outcome, the tokens and the cost, and no prompt or answer.
- **preview** answered 42 good and 8 refused, each with its row, column, field and code; nothing was
  written.
- **commit** created 42 Vendors, each with `created_by` the person; a re-run of the same file
  **replayed 42 and created 0**.
- **Corrected file** (the two missing names supplied, everything else unchanged): preview 44 good,
  commit **created 2, replayed 42**; a second run replayed 44. Vendor count 44 throughout.
- **Controls:** the same file under a different mapping → 5 of 5 rows 409
  `conflict_idempotency_mismatch`, count unchanged; a shared api-key bound to the same provisioned
  tenant → analyze 200, suggest 403 `principal_names_no_person`, **0** model calls; `INSERT` revoked
  on `meta.audit_log` → suggest 503 `ai_action_unrecorded` with one model call made and its answer
  not served, audit count unchanged; the model answering garbage → 502 `import_suggestion_unusable`,
  still recorded; a self-hosted route (`LOCAL_LLM_BASE_URL`) → no withholding, and the TIN, a legal
  name and a note reached the model (the control that the absence above is the rule and not the fake
  failing to capture); no AI provider → suggest 503 `ai_unavailable` while analyze still serves;
  without `--record-import` → 404.

Not run live: the console page against the running API through `next start` (built with
`next build`, and its commit loop is unit-tested); the proxy now forwards `Idempotency-Key`, which
the live commit depends on and which was exercised only by the scripted browser stand-in.

## Open questions

1. **The 24-hour idempotency window bounds the corrected-file guarantee.** A longer per-import
   window would need the gateway's TTL to be per route, which no option sets today.
2. **Preview cost is per row**: one `precheckCreate`, one guard pass and one lookup per reference
   cell. 2,000 rows with two references is up to 4,000 reads; a reference cache per preview would
   halve the common case and is not built.
3. **Declared refusal sentences can collide across routes.** `principal_names_no_person`,
   `ai_unavailable` and `ai_action_unrecorded` are declared on the suggest route with sentences of
   their own; the OpenAPI document refuses itself (`declared_refusal_conflict`) when one code carries
   two sentences, so another route declaring the same code with different words breaks the document.
4. **The shipped compose does not pass `--record-import`.** It is opt-in like every other route
   family; whether a reference deployment defaults it on is P0.3's per-flag question.
5. **Removing a column from a corrected file changes every row's key**, because the cells hashed are
   the whole row. Keying on the mapped columns only would survive that and would make a mapping
   change a silent second record instead of a 409; the louder failure was chosen.
