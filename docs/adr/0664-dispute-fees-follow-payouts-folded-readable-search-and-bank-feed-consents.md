# ADR-0664: Dispute fees follow their payout, readable search folds proven accents, and two bank-feed gaps

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2027-01-02 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0639, ADR-0649, ADR-0658, ADR-0659, ADR-0660, ADR-0652, ADR-0631, ADR-0383 |

## Context

Four small items were left open by earlier increments.

**1. A dispute fee booked to the gateway clearing account never left it.** With
`finance.paymentGatewayClearingAccountCode` set, a lost Stripe dispute's fee and an Adyen
chargeback's fee are booked Dr bank charges / Cr the clearing account (ADR-0639), because the gateway
takes the fee from its balance, not from the bank. ADR-0649 and ADR-0658 then move card money out of
clearing into cash when a payout carries it — a charge, a refund, a chargeback. The fee was the one
item no payout ever moved. The fee genuinely leaves the bank with the payout that carried the
dispute (that payout arrives short by it), so the clearing account kept a credit balance for every
dispute ever lost, and cash was overstated by the same amount. ADR-0658's open questions named it.

**2. `match=readable` missed accented spellings.** Readable-mode search (ADR-0659) keeps a row from
the store's own `?q=` list only where a field the caller may read contains the term, compared in the
server. That comparison must be no wider than the store's match, or a row returned because a hidden
field matched would pass as a readable match. ADR-0659 compared as written: ASCII letters other than
`I` case-insensitively, everything else exactly. That is narrow by construction and misses `café` for
`cafe`, `İstanbul` for `Istanbul` and `kırmızı` for `kirmizi` — all of which the store's own `?q=`
finds, because both Postgres stores fold accents through `unaccent` before `ILIKE` (ADR-0383).

**3. The bank-feed routes did not declare their 503.** ADR-0660 made every bank-feed route that
changes something write an audit row first, answering `503 audit_unavailable` when it cannot. The API
description did not say so, so a generated client had no entry for a refusal those routes answer.

**4. An old Yapily row read "unconfirmed" until its next sync.** A Yapily connection stored before
ADR-0652 carries an expiry and no record that the provider ever stated its dates, and ADR-0660's
`consentDatesStated` cannot tell such a row from one stored before ADR-0631 whose expiry may be the
reconfirm-by date. The console therefore shows its expiry as unconfirmed. It becomes confirmed at the
next sync that reads the consent, or when a person presses Check; a connection with no linked account
never syncs, so it could read unconfirmed indefinitely.

## Decision

**1. A dispute fee moves to cash with the payout that carried the dispute, and back if that payout
fails.** When the payout trace finds a dispute on a payout — a Stripe `dispute` balance transaction,
or an Adyen batch's chargeback row — the sync moves whatever this dispute's fee entries hold in the
clearing account to cash in its own journal entry (Dr cash / Cr clearing for a booked fee). The rule:

- The clearing account is **read from the fee entry** (the account it credited), never from today's
  settings, so a setting changed since cannot move a fee from an account it was never in; a fee booked
  straight to cash moves nothing.
- The amount is **what the dispute's posted fee entries hold** in that account — the fee, a fee
  returned on a win (ADR-0649), and earlier moves — not the fee's face value. So a fee returned before
  the payout that carried the loss was traced nets to nothing and nothing moves, and a returned fee
  moved out with one payout comes back with the next that carries the dispute, by the same rule.
- **Once per payout.** The move's entry is named in the dispute ledger
  (`meta.payment_gateway_disputes.fee_payout_moves`, a JSON array of `{payout, direction, entry}`)
  before its lines are written, under a containment guard in the `UPDATE`, so two runs racing one
  dispute name one entry. A run stopped after naming it leaves a draft the next run finishes, but only
  when the lines the draft already holds are exactly the ones wanted; anything else is refused by name
  (`dispute_fee_payout_entry_changed`, `dispute_fee_payout_entry_missing`) rather than posted twice or
  unbalanced. A payout read again moves nothing.
- **A failed payout puts it back** (Stripe, where ADR-0658 reads failed payouts): the mirror of the
  move is posted once (`direction: "back"`), and the payout that pays the money again moves the fee
  anew.
- A dispute whose fee is not booked yet (Stripe deducts the disputed amount and fee when the dispute
  opens; the fee is booked on loss) is moved when the pending deduction is resolved, through
  ADR-0658's pending items.
- Refusals hold the payout for the next run, as every other payout write does:
  `422 dispute_fee_payout_accounts_unconfigured` (no cash account), `409
  dispute_fee_payout_not_recorded`, and the two entry refusals above.

**2. Readable search folds exactly the accents the database is checked to fold.** `match=readable`
compares a readable field the list cannot filter by under a server-side fold `W`, and only where a
boot check has shown that fold no wider than the store's. `W` maps each character of a table — the
precomposed Latin letters whose canonical decomposition is one ASCII letter plus combining marks (the
Latin-1 Supplement, Latin Extended-A and -B and Latin Extended Additional ranges), plus the dotless
`ı` — to that ASCII letter, leaves every other character as it is, and then lowers ASCII letters
except `I`. The comparison is containment of `W(term)` in `W(value)`.

The proof that a folded match implies the store's match. Write `S(x) = lower(unaccent(x))` for the
store's match (the pinned `public.unaccent` dictionary, then `ILIKE`'s lowering in the column's
collation). Both `W` and `S` work one character at a time, and `W` keeps length. If `W(v)` contains
`W(t)`, align the window so `W(vₖ) = W(tₖ)` for each `k`. Two characters with one image under `W` are
equal, or `W` maps both to ASCII letters that are equal or differ only in case, never `I` against `i`
(which `W` keeps apart, because a Turkish or Azeri collation lowers `I` to `ı`). The boot check
establishes `unaccent(c) = W-table(c)` for every table character and `unaccent(a) = a` for every ASCII
letter, so `unaccent(vₖ)` and `unaccent(tₖ)` are equal or are ASCII letters differing only in case and
neither `I` nor `i`; every collation lowers those to one letter (a Lithuanian collation may add a dot
after a `j` followed by an accent, which adds a character after the letter and keeps the
containment). So `S(vₖ)` begins with `S(tₖ)`, and `S` of the window contains `S(t)`. The term is
bound into `ILIKE` with `%` and `_` unescaped, so a literal containment is a match there too.

Its premises are stated rather than assumed:

- **Checked at boot.** `probeReadableFold` sends every table character and every ASCII letter through
  the store's own fold expression in one read-only statement and answers `accent_folded` only when
  each answer is the table's. On `--store pg` that is `rawFoldCall`; on `--store pg-columns` both
  `rawFoldCall` and `public.ce_unaccent` are asked, since a tenant served from the document store
  matches through the raw fold. Any mismatch, or a probe that cannot run, keeps the comparison as
  written and the boot line says why.
- **Single-character dictionary rules.** `unaccent` is a character-at-a-time map when its rules have
  one-character sources. Measured on the rules file PostgreSQL 16 ships: 0 multi-character sources of
  1,650 rules; all 488 table characters agree; `İ` → `I`, `ı` → `i`; combining marks map to nothing.
  A hand-edited rules file with longer sources is outside the proof.
- **Lowering changes no letter by its context**, except Greek sigma (an ICU collation picks `σ` or `ς`
  from the letters around it). A term holding a sigma is not compared in the server at all, and
  neither is one holding a backslash (`ILIKE`'s escape) or a combining mark (as before).
- The in-memory store folds no accents, so `--store memory` keeps the comparison as written.

The answer's group carries `matchedBy` (`as_written` | `accent_folded`) beside `matchedAsWritten`, so
the console says which comparison was used rather than telling a reader accents are compared exactly
on a deployment that folded them.

**3. The bank-feed routes declare `503 audit_unavailable` on exactly the routes that record before
acting**, derived from ADR-0660's `BANK_FEED_AUDITED_OPERATIONS` total map (a route whose entry is not
`null`), so a route cannot gain or lose the audit without its declaration following. The sentence is
one shared declaration (`SHARED_ROUTE_REFUSALS.auditUnavailable`), which the record-query routes now
use too: the API description keeps one component per code, and two routes declaring it in different
words would refuse to build the document.

**4. At boot, each never-stated consent is asked about once.** The boot pass that already reads every
tenant's bank-feed connections to arm pending revocations collects the connections whose expiry is
unconfirmed and, after arming, asks the provider for each one's dates through the same
`refreshConsent` a person's Check runs: a live consent's dates are stored as stated, one the provider
reports ended is ended as a sync would end it, and a read that fails leaves the row as it was and is
counted. At most 200 are asked per boot; the rest wait for their next sync or a person's Check. Such
rows exist only from before ADR-0652 and each is restated once, so the bound is a first boot after
upgrade, not a steady state. The boot line gives the counts and names each distinct reason a
read failed (a refusal's or provider error's code).

**Nothing is derived.** Deriving a reconfirm-by date as consent-created plus 90 days was refused: a
reconfirm-by date is a fact of the bank's consent, only a UK consent has one, and a reauthorised
consent moves it, so a computed date would be a guess the console then shows as the bank's.

## Alternatives considered

- **Move a fixed fee amount (the fee's face value) with the payout.**
  - **Pros:** simpler; no reading of earlier entries.
  - **Cons:** wrong whenever the fee was returned on a win before the loss's payout was traced, or
    moved, failed and moved again; the clearing account would drift in the other direction.
  - **Why not:** holding what the dispute's own entries hold makes every ordering net correctly.
- **Fold accents in the server with Unicode's full decomposition, or with `toLocaleLowerCase`.**
  - **Pros:** finds more spellings.
  - **Cons:** would fold characters the database's dictionary does not (or folds differently), and
    lowering `I` is collation-dependent, so a folded match could be wider than the store's — a row
    returned only because a hidden field matched would then pass as a readable match.
  - **Why not:** the point of readable mode is that it never widens; only a fold checked against the
    database's own is sound.
- **Push the readable comparison into SQL with `[contains]` on each field.**
  - **Pros:** exact agreement with the store.
  - **Cons:** these are exactly the fields the list cannot filter by (no list view declares them), so
    there is no `[contains]` surface to push into.
  - **Why not:** not available without making the fields filterable, which is a different decision.
- **Derive a Yapily reconfirm-by date from when the consent was created.**
  - **Why not:** see Decision 4 — a guess shown as the bank's date.
- **Leave old Yapily rows until their next sync.**
  - **Why not:** a connection with no linked account never syncs.

## Consequences

- **Positive:** with a clearing account, cash and clearing now agree with the bank and the gateway
  after a dispute; readable search finds accented spellings the store finds, without ever widening;
  generated clients see the bank-feed 503; old Yapily rows read correctly after one boot.
- **Negative:** one extra column on `meta.payment_gateway_disputes`; one read-only statement at boot
  when record search is on; up to 200 provider calls on the first boot after upgrade for a deployment
  holding pre-ADR-0652 Yapily rows.
- **Neutral:** a fee booked to cash (no clearing account) is unchanged.
- **Reversibility:** each part is independent and small. The fee moves are ordinary journal entries
  and can be reversed as any other.

## Implementation notes

- `packages/kernel/src/bootstrap/meta-schema.ts`: `fee_payout_moves JSONB NOT NULL DEFAULT '[]'` with
  `jsonb_typeof(...) = 'array'`. `crossengin apply` adds it to an existing table (a CHECK on a column
  the plan adds has no rows to violate). No table or policy count changes.
- `apps/operate-server/src/payment-gateway-store.ts`: `DisputeFeePayoutMove`, a strict parser (a stored
  move it cannot read refuses the row, `PaymentGatewayRowUnreadable("fee_payout_moves")`), and
  `addFeePayoutMove`, under the tenant's context, appending at most 32 moves per dispute.
- `apps/operate-server/src/erp-job-handlers.ts`: `moveDisputeFeeWithPayout`,
  `returnDisputeFeeFromFailedPayout`, and their hooks in the Stripe balance-transaction trace, the
  failed-payout handler, the pending-item resolver and the Adyen batch trace. The move is written by
  the payment gateway sync, which runs one at a time per company (`concurrencyLimit: 1`, ADR-0622,
  enforced across replicas by ADR-0554); the ledger's containment guard is the second fence, not the
  first. A run stopped between creating the move's draft entry and naming it in the ledger leaves an
  empty draft behind, as the fee booking itself can.
- `apps/operate-server/src/search-readable-fold.ts`: the table, the fold, the containment test and
  `probeReadableFold`; `record-search-routes.ts` chooses the comparator from the wiring and adds
  `matchedBy`; `node.ts` runs the probe and prints `[search] match=readable compares …`.
- `apps/operate-server/src/bank-feed-routes.ts`: `bankFeedRouteRefusals`;
  `packages/operate-runtime/src/openapi.ts`: `SHARED_ROUTE_REFUSALS.auditUnavailable`.
- `apps/operate-server/src/bank-feed-service.ts`: `consentDatesUnconfirmed`,
  `restateUnconfirmedConsents`, `BANK_FEED_BOOT_CONSENT_RESTATEMENTS`; wired into the existing boot pass
  in `node.ts`.

**Verified.** Unit tests cover each part, with two mutation checks: skipping the fee move fails the
three new Stripe and Adyen payout tests, and lowering `I` in the fold fails three fold tests, among
them a randomised property test against a Turkish-collated model of the store's match.

Live on PostgreSQL 16, in compose order (owner applies the catalog, `app-role`, `column-schema`,
`eraser-role`, `document-indexes`), with the API running as the confined `crossengin_app` role and
the shipped compose `command:` plus `--bank-feeds`:

- `crossengin apply --confirm` added `fee_payout_moves` with its CHECK, and a second plan was empty.
- `addFeePayoutMove` as `crossengin_app`: five concurrent calls naming five different entries for one
  payout all answered the first one, a `back` move was added beside it, a call under another tenant
  answered nothing, and the row held exactly the two moves.
- The boot probe answered `accent_folded` on `--store pg` and on `--store pg-columns` (489 characters),
  and `as_written` with the reason once the `unaccent` extension was dropped.
- On both stores, an `erp_viewer` (who may not read `BankAccount.account_identifier`) searching
  `match=readable` for `cafe`, `CAFE` or `Café` found `Café Operating` with `matchedBy:
  "accent_folded"`, and not `Payroll`, which the default search returned only because its hidden
  identifier held the term; neither the identifier nor `Payroll` appeared in the body. An `erp_admin`
  got both rows. `Istanbul` and `kirmizi` found `İstanbul kırmızı`; `istanbul` did not (the open
  question below); a Greek-sigma term was not compared.
- `GET /v1/meta/openapi` declared `503 audit_unavailable` on the 10 bank-feed routes that write and
  not on the 2 that read.
- A Yapily connection inserted in the pre-ADR-0652 shape (expiry passed, no stated dates) against a
  local Yapily stand-in: the first boot logged `1 restated by the provider`, the row then held the
  stand-in's expiry and a stated-at instant, `GET /v1/bank-feeds` showed it confirmed, and the next
  boot asked nothing. With credentials that do not open, the boot line named
  `bank_feed_credentials_unreadable` and left the row unconfirmed.

Not run live: a full Stripe or Adyen sync moving a fee through a payout (no stand-in for the balance
transaction and settlement-report flows in this run); those paths are covered by unit tests against
the job's real store and ledger code. The Stripe and Adyen clients are verified against local
stand-ins only, as before.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A fee returned on a win after the payout carrying the reinstated money was already traced stays in clearing until another payout carries the dispute; should the reinstatement balance transaction trigger the move itself? | CrossEngin maintainers | 2027-03-31 |
| A dispute fee in a currency other than the company's functional currency is moved at face value in that currency; any FX residue on clearing is not revalued by this move. | CrossEngin maintainers | 2027-03-31 |
| Adyen has no failed-payout handling (ADR-0658), so an Adyen fee move is never returned. | CrossEngin maintainers | 2027-03-31 |
| `I` and `i` still match only as written in readable mode, so `ISTANBUL` does not find `istanbul` there (the default search does). Folding them needs the column's collation, which the probe does not read. | CrossEngin maintainers | 2027-03-31 |
| A deployment with a hand-edited `unaccent` rules file holding multi-character sources is outside the proof; the probe checks single characters only and would not notice. | CrossEngin maintainers | 2027-03-31 |
| Replicas booting together each read the same never-stated rows before either has restated them, so the provider is asked once per replica for those rows. Harmless (the read changes nothing at the provider) but duplicated. | CrossEngin maintainers | 2027-03-31 |

## References

- ADR-0639, ADR-0649, ADR-0658 (gateway clearing account, payouts, failed payouts).
- ADR-0383 (`public.ce_unaccent`), ADR-0659 (readable-mode search).
- ADR-0660 (bank-feed audit), ADR-0652, ADR-0631 (consent dates).
- PostgreSQL 16 `unaccent` module and its shipped `unaccent.rules`.
