# ADR-0535: The AI designer marks money

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0306 (the Architect in production), ADR-0368 (the design spec and `meta.extends`), ADR-0493 (revising a design), ADR-0528 (an amount is stored in its own currency's minor unit) |

## Context

ADR-0528 gave `decimal` an optional `money: "transaction" | "functional"` marker. A marked field
stores its amount at scale 3 (the ledger's thousandth), is rendered at its currency's minor unit,
and is refused when finer than that currency (`422 amount_finer_than_currency`). The packs' 53
money fields were marked by hand; its open questions recorded that **the Architect is not taught
the marker**.

Measured before this change: `DESIGN_SPEC` described `decimal` as `{precision, scale}` and the
worked example's `ServiceVisit.quoted_price` was `{ kind: "decimal", precision: 12, scale: 2 }`. So
every AI design declared its prices, fees and totals as unmarked two-place decimals — a company
whose currency has three places (KWD, BHD, OMR, JOD) could not store a fils on any amount the
designer authored, and nothing in the console or the boot lines would say why.

The marker has one dependency the model can get wrong. `"transaction"` reads the record's own
currency, which `moneyFieldIndexFromManifest` finds in a field named `currency` on the entity, or on
the document a reference names (an invoice line reading its invoice). An entity marking a field
`"transaction"` with neither has no currency to read, and the minor-unit guard then treats every
value as two-place — the marker means nothing and a fils amount is refused.

## Decision

1. **The spec teaches the marker.** The kinds line reads `decimal {precision, scale, money?}` and
   one bullet says: a money amount is a decimal at scale 3 with a marker, precision one more than a
   two-decimal amount would need; `"transaction"` needs a `currency` field (`{kind: "text",
   maxLength: 3}`) on the entity or on the document a line references; `"functional"` is the
   company's own currency and needs none; quantities, rates and percentages carry no marker.

2. **The worked example uses it.** `ServiceVisit` gains `currency` and `quoted_price` becomes
   `{ kind: "decimal", precision: 13, scale: 3, money: "transaction" }`. The example is what the
   model copies most closely, so a spec bullet with an example that contradicts it would teach the
   example.

3. **One validation rule: a transaction-money field needs a currency to read.**
   `moneyMarkerIssues(manifest)` reports each entity that marks a field `"transaction"` and has no
   own `currency` field and no referenced parent carrying one. It runs after `tryValidateManifest`
   succeeds and before the removals check, as a `cross_validation_failed` attempt with the issue as
   the corrective, so the model gets two more tries like any other content failure. It is decidable
   from the manifest alone, which is ADR-0348's test for a rule that belongs early.

4. **Deliberately no rule that guesses money.** A two-place `decimal` named `price` is not refused
   or rewritten. ADR-0528 reads the marker and never infers it from a field's name, and the costs are
   asymmetric: a false positive costs the whole design (three attempts and the request refused) over
   a percentage or a unit rate, while a false negative costs a `422` on a sub-cent value that a
   revision (ADR-0493) can mark. Teaching is the spec's job; refusing is reserved for a marker that
   cannot mean what it says.

5. **The reviewer sees it.** `manifest-view.ts` renders a marked decimal as
   `decimal(13,3, money: transaction)`, so the summary a reviewer approves from names the marker
   rather than hiding it inside `decimal(13,3)`.

## Alternatives

- **Mark money in the server after the design, by name.** Refused for decision 4's reason: it would
  be the server guessing, and a guess on `discount_rate` would make a percentage refuse values a
  currency cannot hold.
- **Refuse an unmarked scale-2 decimal outright.** Refused: it rejects every legitimate
  two-place non-money decimal and every design a model produced before it learned the bullet,
  for no harm that a revision cannot repair.
- **Default `"functional"` when no currency is found.** Refused: it changes what the marker
  claims (the company's currency rather than the record's) silently, which is the falsely-true
  direction (ADR-0337). A retry naming the missing field is honest and cheap.

## Consequences

- The design spec grew by about 700 characters (measured 11,587 → 12,295 with a 51-name parent), so
  the prompt-size budget in `ai-design.test.ts` moved from 12,000 to 12,500 with the measurement in
  its comment. About 200 tokens per design request.
- A design whose model marks money and forgets the currency field costs one more model call.
- Existing stored designs are unchanged; a revision is how one gains the marker.

## Verification

`ai-design.test.ts` (155 tests) covers the spec text, the example's marker, the rule on an entity
with an own currency, with a referenced parent's currency, with neither, a `"functional"` field
needing nothing, and a retry where the first attempt omits the currency and the second supplies it.
`manifest-view.test.ts` and `design-review.test.ts` follow the example's new field. Not verified
against a live model: the change is to the text the model is given and the check it is held to,
both exercised offline through the real `designManifest` loop with a scripted provider.

## Open questions

1. Whether the console's AI Studio should show a warning beside a two-place decimal whose name reads
   as money, as information rather than a refusal.
2. The designer does not mark a `functional` amount on its own initiative; a company-currency total
   is rare in a design and the bullet names it, but nothing checks it.

## For CLAUDE.md

**The AI designer marks money (ADR-0535).** `DESIGN_SPEC` teaches ADR-0528's
`money: "transaction" | "functional"` marker (scale 3, precision one more), and the worked example's
`ServiceVisit.quoted_price` is `decimal(13,3, money: transaction)` beside a `currency` field.
`moneyMarkerIssues` is the one rule: an entity marking a field `"transaction"` with no own `currency`
field and no referenced parent carrying one is a corrective retry (`cross_validation_failed`).
Nothing guesses money from a field's name — a false positive costs the design, a false negative a
422 a revision can fix. `manifest-view.ts` renders the marker for the reviewer.
