# ADR-0540: An amount is stored and posted in its own currency's minor unit

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0332 (decimal wire type), ADR-0367 (drained money reads), ADR-0378 (exact tax rate), ADR-0422 (exact journal balance), ADR-0441 (`decimal_places` other than 2 refused), ADR-0466 (bill withholding), ADR-0467 (tax remittance), ADR-0468 (payment allocation), ADR-0503 (ECB rates), ADR-0504 – ADR-0509 (bank matching) |

## Context

The ledger counted money in hundredths. `money.ts`'s `moneyUnits` turned an amount into whole cents,
every posting effect rounded to a cent, every pack money field was `decimal(p, 2)`, and ADR-0441
refused a `Currency` row with `decimal_places` other than 2 because nothing below it could carry a
third place. So the platform could not be sold in Kuwait, Bahrain, Oman, Jordan, Iraq, Libya or
Tunisia, whose currencies have three decimal places (the fils, the baisa), and a yen document carried
a fractional yen nobody can pay.

Three ways a three-decimal amount would have gone wrong had ADR-0441's refusal simply been lifted,
each measured against the tree at `c590f97`:

- **The store rounded it.** A `--store pg-columns` money column was `NUMERIC(p, 2)`, which rounds
  `10.125` to `10.13` on insert with no error. The JSONB store kept the text, so the two stores would
  have disagreed about the same document.
- **The ledger truncated it.** `moneyUnits` dropped the third digit, so a KWD invoice of 155.149
  posted 155.14 to receivables and 155.149's tax split would not balance.
- **The tolerances hid it.** `APPLIED_PAYMENT_EPSILON` (half a cent) treated an invoice as covered by
  a payment up to 0.005 short, which for a fils currency is five unpaid fils silently written off.

## Decision

**An amount is stored to the ledger's three decimals and every figure the platform computes is
rounded to the minor unit of the currency it is in** — the fils for KWD, the cent for USD, the whole
yen for JPY.

1. **The ledger's unit is the thousandth** (`LEDGER_MONEY_SCALE = 3`). `moneyUnits` answers
   thousandths; every rounding site rounds to a *quantum*, `10^(3 − minor units)` ledger units
   (KWD 1, USD 10, JPY 1000), through `roundToQuantum`/`convertUnits`/`convertBalanced`.
2. **The minor unit is ISO 4217's, not the tenant's.** `currency-minor-units.ts` is the ISO list
   (0, 2, 3 or 4 places). A code ISO does not list keeps two places, so a private code works exactly
   as before. The `Currency` row is held to agree: `decimal_places` other than ISO's is
   `422 currency_precision_mismatch`; a four-place unit of account (CLF, UYW) and a code with no minor
   unit (XAU, XDR …) is `422 currency_precision_unsupported`; an unknown code may only be 2.
3. **A money field says it is one.** `decimal` gains `money: "transaction" | "functional"` (and
   must then have scale ≥ 3). The 53 money fields of the seven packs are widened by one decimal and
   one digit of precision (`decimal(16,2)` → `decimal(17,3)`) and marked, so no integer digit is lost.
4. **A figure finer than its currency is refused, never rounded.** `moneyMinorUnitGuard` refuses a
   money field a client writes that is finer than its own currency (a line's currency is its
   document's; a `functional` field's is the tenant's) with `422 amount_finer_than_currency`, and
   every posting boundary re-checks the stored document with `requireWholeMinorUnits` before writing
   a journal line. A USD invoice of 10.005 or a JPY invoice of 100.5 is refused by name.
5. **Coverage is exact.** `APPLIED_PAYMENT_EPSILON` is deleted: a document is covered when payments
   reach its amount to the last minor unit, so a KWD invoice one fils short stays open.
6. **The wire says what is stored.** A decimal renders at its declared scale (ADR-0332's decorator),
   so a money field reads `"100.500"`; the OpenAPI schema marks it `x-crossengin-money`, and the
   `UiSchema` carries `currencyMinorUnits` so the console formats each amount at its own currency's
   places (`100.50 USD`, `100.500 KWD`, `100 JPY`) without hard-coding a table of its own.
7. **`pg-columns` columns are widened losslessly.** `operate-server column-schema` (the owner's step)
   and the per-tenant schema applier run `ALTER COLUMN … TYPE NUMERIC(17, 3)` on a populated table,
   because a widening that grows the scale and keeps the integer digits cannot fail on any row and
   cannot change a value. A serving session that only verifies refuses to boot
   (`NumericColumnsNarrowerThanPlanned`, naming each column and the statement), since serving an
   unwidened column would round a fils to a cent on every write.

## Alternatives considered

- **Store amounts as integer minor units.** Exact and conventional, but every stored row, every API
  body and every client would change meaning; a widening of the decimal is a type change no row can
  fail, and the wire stays a decimal string (ADR-0332).
- **Scale per currency on the column** (`NUMERIC(p, s)` chosen by the document's currency). A column
  holds every currency's documents, so its scale is the widest; the per-currency rule belongs at the
  rounding sites and the guard, which is where it is.
- **Read `Currency.decimal_places`.** A tenant's row can be wrong or absent, and a minor unit is a
  fact about the currency. ISO is read, and the row is held to agree with it.
- **Round a client's 10.005 USD to 10.01.** Refused: a figure rounded on its way in is a document
  that no longer says what its author wrote (ADR-0367's rule that no site reasons about what is in
  the tail).
- **Keep `APPLIED_PAYMENT_EPSILON` scaled per currency.** Every amount is now a whole quantum, so
  equality is exact and any tolerance is a write-off.

## Consequences

- **Positive:** KWD, BHD, OMR, JOD, IQD, LYD and TND documents post, settle, age and revalue to the
  fils, and JPY in whole yen; a tenant can have a three-decimal functional currency.
- **Negative:** every money field in every API response gains a third decimal (`"100.50"` reads
  `"100.500"`), which a client comparing strings will see. `--store pg-columns` needs the owner's
  `column-schema` step before the upgraded API boots, and that step rewrites each money table under
  an `ACCESS EXCLUSIVE` lock.
- **Neutral:** a private currency code keeps two places; the ECB does not quote the Gulf dinars, so
  their rates are typed in (or come from another source).
- **Reversibility:** narrowing a column back is not lossless once a fils is stored; rolling back the
  binary on `--store pg` is safe for two-decimal data, and on `pg-columns` the older binary's verify
  probe sees a `NUMERIC(17, 3)` where it plans `(16, 2)`, which it reports as drift.

## Implementation notes

Every money site changed, by module:

- `operate-runtime/money.ts`: `LEDGER_MONEY_SCALE`, `quantumOfMinorUnits`, `quantumOfCurrency`,
  `roundToQuantum`, `isWholeQuantum`, `moneyFinerThanLedger`, `renderMoney(units, minorUnits?)`,
  `convertUnits(units, rate, quantum)`, `convertBalanced(lines, rate, quantum)`.
- `write-effects.ts`: recognition, the tax split (`computeLineTaxBreakdown(lines, rates, minorUnits)`
  and withholding), credit notes and partial credits, payment settlement and realized FX, the bank fee
  leg and bank cash placement, FX revaluation and its reversal, WHT certificate clearing, tax
  remittance (`requireWholeMinorUnits` on the return's figures), journal reversal; every one rounds
  the transaction side to the document's quantum and the functional side to the functional
  currency's (`resolvePostingConversion`, `postingFunctionalQuantum`).
- `write-guards.ts`: exact `settlementIsCovered`; `currencyPrecisionGuard` against ISO; the journal
  balance compares to the functional currency's places.
- `inventory.ts` (extended cost to the functional quantum) and `bank-line-match.ts`. `aging.ts`,
  `wht-reconciliation.ts` and `unusual-entries.ts` needed no change of their own: they count through
  `moneyUnits`, so their figures are thousandths and a fils is no longer truncated (their tests were
  restated and gained KWD cases).
- `money-fields.ts` (new): the money-field index and `moneyMinorUnitGuard`, wired in `compile.ts`.
- `ui-schema.ts` and `openapi-schema.ts`: the `money` marker, `currencyMinorUnits`,
  `x-crossengin-money`.
- `operate-runtime-pg`: `numeric-widening.ts` (new), `column-store.ts`, `tenant-schema-diff.ts`
  (`numeric_widening`, non-blocking), `tenant-schema-apply.ts`.
- `apps/operate-server`: the three bank statement parsers accept three decimals and refuse an amount
  finer than the line's currency; the bank suggestion searches, the withholding backfill and the job
  handlers count thousandths.
- `apps/operate-web`: amounts are formatted at the currency's minor unit from the server's table;
  the bank page's split editor counts thousandths (`toUnits`/`fromUnits`), where it read a
  three-decimal line as zero; `refusal-catalog.ts` explains `amount_finer_than_currency` and
  `currency_precision_mismatch`, and its `currency_precision_unsupported` sentence no longer says
  "more than two decimal places".
- `types/meta-schema/field-types.ts`: the `money` marker; the seven packs: 53 fields widened.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The design spec does not teach the Architect the `money` marker, so an AI-designed money field is an unmarked `decimal(p, 2)` and is neither guarded nor three-decimal. | engineering | 2027-01-31 |
| The console's record form enters an amount as free text; it does not step the input at the currency's minor unit, so a refusal is the first sign of a fourth decimal. | engineering | 2027-01-31 |
| Rate sources for KWD, BHD, OMR, JOD: the ECB quotes none of them (ADR-0503 reports them as unquoted). | engineering | 2027-01-31 |
| A stored JPY document with a fractional yen now refuses to post or be edited; nothing finds them. | engineering | 2027-01-31 |
| The kernel's manifest diff does not report a field gaining or losing the `money` marker. | engineering | 2027-01-31 |
| The unusual-entries "large round" threshold is one figure in every currency. | engineering | 2027-01-31 |
| Identifiers in the bank modules still named `*Cents` (`remainingCents`, `unrecordedCents`, `outstandingCents`, `renderCents`) now hold ledger thousandths. The render helpers say so and the interface fields do not; renaming them is a mechanical change left out to keep this diff reviewable, and until it lands a reader must not read the name as hundredths. | engineering | 2027-01-31 |

## References

- ISO 4217, list one (current currency and funds), minor unit column.
- ADR-0332, ADR-0367, ADR-0378, ADR-0422, ADR-0441, ADR-0503.
