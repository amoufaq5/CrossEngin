# ADR-0586: Small open items — ETA precision, two boot lines, `--file-root`, the pack grant, lint

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0396, ADR-0436, ADR-0440, ADR-0444, ADR-0452, ADR-0469, ADR-0472, ADR-0528, ADR-0545, ADR-0577 |

## Context

Five small items were left open by earlier increments. Each was measured against the tree before
anything was changed, and three of the five turned out to be closed already, by increments that did
not say so where the item was recorded. What each measurement found:

1. **Received ETA documents finer than two places** (ADR-0577's open question: *"should the bill take
   five places for EGP received documents?"*). An Egyptian ETA document states every amount to five
   places and many ERPs compute each line's tax at that precision, so a net of `100.005` carries a VAT
   of `14.0007`. A bill, like every money column here, holds an amount at its currency's minor unit
   (ADR-0528: EGP's is two). Measured: the reading already listed such figures in the proposal
   (`finerThanCurrency`) and the console withheld Submit, but the **server** submission went on to
   read the store for a duplicate and run the bill's own create inside the unit of work, where
   `moneyMinorUnitGuard` refused with the generic `amount_finer_than_currency` naming **only the first**
   field. A client other than the console met that, after its vendor and line choices, and never
   learned the other figures. An ETA document whose five places are only trailing zeros
   (`114.00000`) was already recorded correctly, because `receivedFigure` strips them — confirmed end
   to end below.
2. **The `[search]` and `[jobs]` boot lines** each carried one inaccurate clause:
   - `[search]` (ADR-0444's open question): a TLS hostname mismatch printed
     `[search] unaccent: REFUSED … CREATE EXTENSION`, a false remedy. **Closed by ADR-0472**, whose
     rule reads the SQLSTATE: node's TLS errors carry a code such as `ERR_TLS_CERT_ALTNAME_INVALID`,
     which is not a five-character SQLSTATE, so the probe answers `unreachable` and names only the
     connection. Measured live (below). Nothing fenced it with a TLS error specifically.
   - `[jobs]` (ADR-0440's open question): the confined-claim line said "non-deleted tenant". **Closed
     by ADR-0469** (commit `c67d3273`), which rewrote the clause to name the statuses the claim
     visits. Measured live, the line is accurate: `listJobClaimTenants` excludes only `deleted`. But
     the statuses were still written out by hand beside a claim whose exclusion set is a constant
     (`JOB_CLAIM_EXCLUDED_TENANT_STATUSES`), which is how the clause went stale the first time.
3. **`--file-root /` accepted silently with no file tool** (ADR-0436). **Closed for `chat` by the
   ADR-0440 – ADR-0452 batch itself** (`74229b01`): `chat` refuses `--file-root` with exit 2 when no
   file tool is enabled, and a test covers it. What remained is narrower: every other subcommand
   ignores unknown flags, so `crossengin validate x.json --file-root /` exited as if the flag meant
   something. `chat` is the only subcommand with file tools.
4. **The marketplace admin role hardcoded `new Set(["erp_admin"])`** (CLAUDE.md register P2.16's
   remainder). **Closed by ADR-0452**: the flag exists as `--pack-admin-role` (repeatable, default
   `erp_admin`, refused without a marketplace surface), and a `node.test.ts` fence pins the routes to
   it. Two halves were missing: no boot line said who held the grant (ADR-0396's finding for the
   settings grant, one grant over), and no deploy document mentioned the flag. The register's wording
   suggested `--marketplace-admin-role`; adding a second flag for the same grant would be two spellings
   of one decision, so none was added.
5. **Lint errors in `apps/operate-server/src/cli.ts` and `scim-store.ts`.** Four, confirmed with the
   repository's ESLint config: two `no-useless-assignment` (an initial value overwritten on every
   path, in the `--console-url` parser and in `ScimStore`'s membership move) and two
   `no-base-to-string` (`String()` over an `unknown` that might be an object).

## Decision

1. **A received e-invoice with a figure finer than its currency is refused by name at submission,
   naming every figure, and is not rounded.** `receivedFinerThanCurrencyRefusal` answers
   **422 `received_einvoice_finer_than_currency`** with `currency`, `minorUnit` and
   `figures: [{field, value}]`, checked after the buyer check and **before** the duplicate read and
   any write. The proposal keeps listing the same fields (`finerThanCurrency`, now derived from
   `receivedFinerFigures`), so the console's withheld Submit and the server agree, and the console's
   message now names the remedy. The refusal is declared on the submission route in the API
   description and has English and Arabic catalog entries.

   **Why refuse rather than round, measured against the posting rather than chosen.** Rounding would
   not be one act but two. A bill posts only when its total equals its lines' net plus the tax *this
   platform* computes per line at the minor unit (`computeLineTaxBreakdown` in `write-effects.ts`,
   which otherwise degrades to one untaxed line or refuses `tax_total_disagrees`). So a rounded bill
   would have to carry this platform's recomputed tax, not the figure the authority validated — and
   the authority holds the document's own figure, so the input VAT claimed would differ from the
   authority's record of the document by an amount nothing records: a `Bill` has no rounding field and
   the ledger no account for a residual against an external document. ADR-0577's one rule —
   every figure comes from the document and the original is kept beside the bill — cannot hold for
   these figures, so the document is refused rather than recorded as a different set of numbers. The
   person records the bill by hand at the amounts the company pays. The bill's `unit_price` (scale 4)
   is not part of this refusal: an ETA unit value at five places is refused by the bill's own
   validation, by name, inside the unit, with nothing written.
2. **Both boot lines are fenced, and the `[jobs]` sentence is derived.** `formatConfinedJobClaimLine`
   builds the claimed and unclaimed statuses from `TENANT_LIFECYCLE_STATES` and
   `JOB_CLAIM_EXCLUDED_TENANT_STATUSES`, so a status added to the lifecycle or removed from the claim
   changes the sentence; it also says a deleted tenant is not visited. A test asserts every inactive
   status lands on the side the claim puts it. `search-extension.test.ts` gains the three TLS errors
   node raises (hostname mismatch, self-signed, unverifiable leaf), each filed `unreachable`, one line,
   naming the TLS cause and never `REFUSED` or `CREATE EXTENSION`.
3. **`--file-root`, `--allow-file-read` and `--allow-file-write` are refused by name on every
   subcommand but `chat`** (`CHAT_ONLY_FILE_FLAGS` in `apps/architect-cli/src/cli.ts`), as a parse
   error with exit 2: *"--file-root applies only to chat, which has file tools; validate has none, so
   drop it"*. A refusal, not a warning, because that is what `chat` already does for the same flag
   with no tool enabled, and a flag that reads as a confinement in force while confining nothing is
   the hazard ADR-0436 names.
4. **The pack grant is said at boot and documented.** `formatPackAdminGrant` (beside
   `formatAdminGrant` in `admin-grant.ts`) prints `[marketplace] pack installs: … is granted to … (--pack-admin-role)`
   whenever the marketplace mounts, marking (not flagging) a role the manifest does not declare, for
   the reason `formatAdminGrant` gives, and warning if the list is empty. `deploy/README.md` names
   the flag, its default and its separation from `--admin-role`.
5. **The four lint errors are fixed without changing behaviour**: the two dead initial assignments
   removed; `constraintOf` reads `constraint` only when it is a string (node-postgres sets it to the
   constraint's name, a string), and `nullableText` returns a string column as itself and renders a
   non-string value explicitly rather than through `String()` (every column it reads is TEXT).

## Alternatives considered

- **Round each ETA line to the piastre and state the residual** (the brief's first option).
  - **Pros:** most Egyptian supplier documents computed at five places would become recordable.
  - **Cons:** the bill's tax must be this platform's per-line recomputation to post, so the recorded
    input VAT would differ from the authority's figure; there is no field or account for the residual;
    and the bill would contradict the signed original kept beside it.
  - **Why not:** it records a different set of numbers than the signed document and hides the
    difference in nowhere. Revisit with a rounding account and a residual field (open question).
- **Let the bill take five places for EGP received documents** (ADR-0577's open question as posed).
  - **Pros:** the figures would be stored as the document states them.
  - **Cons:** EGP is paid in piastres, payments and coverage are exact at the minor unit (ADR-0528), so
    a five-place bill could never be settled exactly, and every reader of what is owed would need a
    second precision.
  - **Why not:** it breaks the minor-unit rule every posting and settlement rests on.
- **Refuse at reading as well as at submission.**
  - **Why not:** the proposal is how a person sees the document, its checks and why it cannot be
    recorded; refusing the reading would hide all three.
- **Add `--marketplace-admin-role`.**
  - **Why not:** `--pack-admin-role` already governs exactly that grant; two flags for one grant would
    be two spellings of one decision.
- **Warn rather than refuse `--file-root` outside `chat`.**
  - **Why not:** `chat` refuses the same flag with no tool enabled; one rule for the flag is clearer
    than two.

## Consequences

- **Positive:** a client submitting a sub-piastre ETA document learns every figure and the remedy in
  one 422, before any store read or write; an ETA document at whole piastres is recorded end to end.
  The `[jobs]` line cannot drift from the claim again, and the `[search]` TLS case is fenced. The pack
  grant has a boot line and a documented flag. `apps/operate-server`'s `cli.ts` and `scim-store.ts`
  lint clean.
- **Negative:** Egyptian supplier documents that state genuine sub-piastre amounts — common, because
  14% of most amounts has four decimals — still cannot be recorded from the file; they are recorded by
  hand.
- **Neutral:** a script passing `--file-root` to a non-chat `crossengin` subcommand now exits 2.
- **Reversibility:** each part is local and removable; the refusal can be replaced by a rounding path
  once a residual field and account exist.

## Implementation notes

- `packages/operate-runtime/src/received-einvoice.ts`: `receivedFinerFigures`,
  `receivedFinerThanCurrency` (now derived), `receivedFinerThanCurrencyRefusal`, and
  `RECEIVED_EINVOICE_REFUSALS.finerThanCurrency`; `apps/operate-server/src/received-einvoice-routes.ts`
  calls it in `submit` and declares it in `RECEIVED_EINVOICE_SUBMIT_REFUSALS`.
- Tests build real-shaped ETA v1.0 JSON as a five-place ERP writes it (net `100.00500`, VAT
  `14.00070`, total `114.00570`), signed with the issuer's CAdES-BES test signer; this repository's own
  ETA issuer rounds tax to the piastre and so never writes one.
- `apps/operate-server/src/tenant-jobs.ts`: `formatConfinedJobClaimLine`, used in `node.ts`.
- `apps/operate-server/src/admin-grant.ts`: `formatPackAdminGrant`, used in `node.ts`'s marketplace
  block and fenced as text in `node.test.ts`.
- `apps/architect-cli/src/cli.ts`: `CHAT_ONLY_FILE_FLAGS`, checked in `parseArgs`.
- New refusal code `received_einvoice_finer_than_currency` in `apps/operate-web/lib/refusal-catalog.ts`
  and `refusal-catalog-ar.ts`.

**Verified live** on PostgreSQL 16 in compose order (`crossengin apply`, `app-role`, `column-schema`,
`eraser-role`, `document-indexes`), the API as `crossengin_app` with the shipped compose `command:`
plus `--einvoicing`, `--pack-catalog`, `--pack-publisher-key` and two `--pack-admin-role`:

- an ETA document with net `100.005` and VAT `14.0007` was read (signature and totals passed,
  `finerThanCurrency` naming four fields) and its submission answered 422
  `received_einvoice_finer_than_currency` with all four figures, leaving no bill; the same supplier's
  document at whole piastres (`114.00000`) was recorded as a draft bill of 100.000 / 14.000 / 114.000
  EGP;
- booted with `PGSSLMODE=verify-full` against a server certificate naming another host, the boot
  printed one `[search]` line naming the TLS cause and no remedy, then the fatal;
- the confined `[jobs]` line read as built from the claim's constants;
- `[marketplace] pack installs: … granted to erp_admin, platform_admin (--pack-admin-role) …` printed,
  and `GET /v1/admin/packs` answered 200 for an `erp_admin` key and 403 for an `erp_viewer` key;
- `crossengin validate x.json --file-root /` exited 2 naming the flag.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should a received ETA document be recordable at the piastre, with a rounding field on the bill and a rounding account for the residual against the signed original (and the input VAT kept at the authority's figure)? | Finance | 2027-03-31 |
| `--marketplace-authoring`'s `pack_author` and `marketplace_reviewer` roles are still hardcoded in `node.ts`, with no flag and no boot line. | CrossEngin platform | _unscheduled_ |
| `crossengin` ignores unknown flags on every subcommand; only the file-tool flags are refused outside `chat`. | CrossEngin platform | _unscheduled_ |

## References

- ADR-0577 (receiving supplier e-invoices), ADR-0528 (minor units), ADR-0545 (ETA), ADR-0472 (the
  `[search]` SQLSTATE rule), ADR-0469 (the `[jobs]` claim), ADR-0436 (`--file-root`), ADR-0452
  (`--pack-admin-role`), ADR-0396 (the settings grant's boot line).
- ETA e-invoicing SDK, document v1.0 (amounts to five decimal places).
