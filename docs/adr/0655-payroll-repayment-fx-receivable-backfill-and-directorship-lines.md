# ADR-0655: Clearing a foreign-currency receivable to zero, filling in older receivables' balances, and naming the directorship on a pay line

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-29 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0645, ADR-0644, ADR-0635, ADR-0606, ADR-0528, ADR-0124 |

## Context

ADR-0645 and ADR-0644 left three questions open.

1. **A repayment in a foreign currency left a functional-currency remainder.** A paid end-of-service
   settlement reversed with `reversal_recovery: receivable` debits the employee receivable (1150) with
   the award at the rate on the day it was paid. ADR-0645's repayment posted Dr cash, Cr receivable,
   both at the repayment day's own rate. When the settlement's currency is not the tenant's
   functional currency and the rate moved, the receivable reached zero in the settlement's currency
   and kept a balance in the functional currency after the leaver had repaid in full. Nothing posted
   the difference. (ADR-0645 Q1.)
2. **Settlements reversed before ADR-0645 carry no outstanding balance.** ADR-0645 stamps
   `GratuitySettlement.receivable_outstanding` at the reversal and restamps it at each repayment. A
   settlement reversed before that change has no figure until its first repayment posts, so the
   console shows nothing owed for a leaver who owes the whole award. (ADR-0645 Q2.)
3. **A UK pay line could not say which directorship it was for.** ADR-0644 holds up to eight
   directorship spans per profile. A pay line had no way to name one (ADR-0644 Q3), so earnings for a
   directorship that ended before the tax year, entered under an ordinary pay code, were added to
   ordinary pay with only a warning (Q4), where CA44 2026-27 paragraph 35 decides how they are
   charged.

## Decision

### 1. A repayment clears its share of the receivable as booked, and the rest is realized FX

A repayment's entry now has two halves that are valued differently.

- **The cash** is valued at the repayment day's rate, as before (`convertUnits` at
  `resolvePostingConversion(repaid_on)`), because that is what the cash was worth when it came in.
- **The receivable** is cleared at what it still carries in the functional currency, in proportion
  to the share of the settlement-currency balance this repayment clears. The repayment that clears
  the last of the balance clears exactly what is left, so a fully repaid receivable is zero in both
  currencies with no rounding residue (`repaymentReceivableClearing`).

The difference between the two is posted as a pair of functional-only lines (zero debit and credit
in the transaction currency, functional amounts only): one on the receivable, one on the realized FX
gain/loss account. That is exactly how the payment settlement books realized FX, it uses the same
account (`finance.fxGainLossAccountCode`, now listed in `PAYROLL_ACCOUNT_SETTINGS.fxGainLoss`), and
the journal guard already exempts functional-only lines from its functional = amount × rate check.
Every entry balances in both currencies: the transaction legs are cash against receivable for the
same amount, and the functional legs are cash at today's rate plus the difference against the
receivable at its booked value.

What the receivable "still carries" is read, not assumed. The receivable entry
(`payment_reversal_entry_id`, written by `postPaymentAsReceivable`) is read for the account it
debited and the award in both currencies (`bookedReceivableFrom`), then each posted repayment's own
entry is read for how much it cleared on that account. If the settlement-currency amounts those
entries cleared do not equal what the posted repayments say they repaid, the posting is refused
`409 payroll_repayment_receivable_unreadable`: someone edited a repayment or its entry, and a
remainder computed from it would be wrong.

Two smaller changes come with it:

- **The repayment credits the account the receivable was booked to**, read from the receivable
  entry, and no longer the account today's `finance.payrollEmployeeReceivableAccountCode` names. If that
  setting moved since the reversal, the old behaviour would have cleared a receivable that was never
  debited and left the real one open. The consequence is that an unset receivable setting no longer
  refuses a repayment; an unset cash account still does (`422 payroll_account_unset`).
- **No FX line is written when nothing moved.** At the same rate, or when the settlement currency is
  the functional currency, the entry has its two lines as before, and the FX account is not resolved,
  so a tenant that never needs it is never asked to set it. When an FX line is needed and the account
  is unset, the posting is refused `422 payroll_account_unset` naming `finance.fxGainLossAccountCode`,
  and nothing is written.

### 2. `operate-server backfill-gratuity-receivables`

A maintenance subcommand in the shape of `backfill-bill-withholding`:

```
operate-server backfill-gratuity-receivables --pack <name> --store pg|pg-columns
  (--tenant <uuid> | --all-tenants) [--plan] [--schema …] [--audit-chain-config …] [--format …]
```

For each settlement with `status = reversed` and `reversal_recovery = receivable` it derives the
outstanding balance as the award (read the way the reversal reads it, `paidAmount`) less every
posted repayment of it (`deriveReceivableOutstanding`), and checks the award against the receivable
entry, which must debit exactly the award to one account. Then:

- no stored figure → stamp it (`receivable_outstanding` and `updated_at`), with one `meta.audit_log`
  row in the same transaction (origin `maintenance:gratuity_receivable_backfill run:<id>`); if the
  row cannot be written the stamp rolls back;
- the same figure already stored → left alone, so re-running is safe;
- a different figure stored → refused `stamp_disagrees`, never overwritten, because the running
  server maintains that stamp and a disagreement is something to look at.

It never guesses. A settlement is refused by name, and left alone, when its award does not read, a
posted repayment's amount does not read or is in another currency, the posted repayments add up to
more than the award, or the receivable entry does not record the award against one account. Each
settlement is stamped in its own transaction, under the same lock every repayment posting of it takes
(`endOfServiceRepaymentLockKey`, now exported) and with the row locked, so a repayment posted while
the pass runs restamps after it.

Scope follows the other maintenance commands: `--store` and the scope have no default, `--all-tenants`
walks active, suspended and archived tenants, a tenant serving its own activated manifest is refused,
and on `--store pg-columns` a company holding an industry pack is refused (its records live in its own
schema), as are encrypted columns on the four entities read. `--plan` writes nothing. Exit 0 when
nothing was refused, 1 when anything was, 2 on a usage error. `SystemWriteOrigin`'s maintenance
operations gain `gratuity_receivable_backfill`.

### 3. A pay line names its directorship, and the rules decide instead of a warning

`PayLineInput.directorship` is an optional integer 1–8, the 1-based position of the span in the
profile's `directorships` facts list (or 1 for the single-span form). It is read only by modules
that declare `readsLineDirectorship` (GB); a line naming one on another jurisdiction is refused
`facts_invalid`. ERP Core's `EmployeePayComponent` gains a `directorship` field carrying it, refused
at write time (`422 payroll_component_directorship_invalid`) when it does not read, on a deduction,
or on a profile whose jurisdiction does not read it.

For a GB line naming a span (`checkNamedDirectorships`):

- the span does not exist → refused `directorship_span_unknown`;
- the span has not begun by the pay date, or the line is a deduction → refused `facts_invalid`;
- the span ended before the tax year began: under the reserved code
  `former_directorship_earnings` → refused `former_directorship_earnings_unsupported` (ADR-0644's
  refusal, unchanged: the FPS cannot carry two NIC calculations on one record); under any other
  code → refused `former_directorship_earnings_uncoded`. So former-directorship earnings can no
  longer be added to ordinary pay silently: paragraph 35's rules apply, and since this build cannot
  calculate them, the payment is refused with the reason;
- the span reached the tax year → the line is a director's pay under paragraph 34, calculated exactly
  as an unnamed line (it is under the annual or alternative arrangement the profile already uses).

A line naming no span behaves as before, including the warning when the facts show a directorship
that ended before the year; the warning now tells payroll staff to name the directorship on such a
line so the payment is refused rather than miscalculated.

## Alternatives considered

- **Value the whole repayment at the day's rate and post the remainder when the balance reaches
  zero.** Leaves the receivable carrying a misleading functional balance between part repayments, and
  the last repayment would carry every earlier repayment's difference. Clearing in proportion
  realises each repayment's own difference on its own date.
- **Clear the receivable at the payment day's rate stored on the settlement.** There is no such
  stored rate for settlements paid before ADR-0528, and the receivable entry already records the
  booked functional amount exactly; reading the entry needs no new column and no migration.
- **Backfill from the receivable entry's account balance.** Other postings could touch the same
  receivable account (it is shared by every leaver), so the account balance is not the settlement's
  balance. The award less posted repayments is per settlement, and the entry is used only as a check.
- **Overwrite a disagreeing stamp.** The server maintains it; a disagreement means a repayment or the
  settlement was edited, which this pass cannot judge.
- **Let a named former directorship fall back to the warning.** That is the defect: earnings charged
  on the wrong basis with a payslip that looks right.

## Consequences

- A fully repaid foreign-currency receivable is zero in both currencies; the gain or loss is on the
  FX account, dated each repayment.
- A tenant whose receivable setting has moved since a reversal now repays against the original
  account. A tenant with the receivable setting unset can now post a repayment.
- Older reversed settlements can be given their outstanding balance by one maintenance run, audited.
- Former-directorship earnings named on a pay line are refused, so such a payroll run cannot be
  approved until the line is removed or moved to a manual process. This is deliberate.

## Implementation notes

- `packages/operate-runtime/src/payroll.ts`: `postRepayment`, `bookedReceivableFrom`,
  `repaymentReceivableClearing`, `remainingReceivableFunctional`, `deriveReceivableOutstanding`,
  `RECEIVABLE_BACKFILL_REFUSALS`, `endOfServiceRepaymentLockKey`; `lineInputsFor` and
  `employeeComponentGuard` carry and check the directorship.
- `packages/payroll`: `PayLineInputSchema.directorship`, `PAY_LINE_DIRECTORSHIP_MAX`,
  `JurisdictionModule.readsLineDirectorship`, two new refusal codes; `gb.ts`'s
  `checkNamedDirectorships`.
- `packages/pack-erp-core/src/payroll.ts`: `EmployeePayComponent.directorship` with English and
  Arabic labels.
- `apps/operate-server/src/gratuity-receivable-backfill.ts` (the subcommand), wired in
  `bin/operate-server.ts` and listed in the server's `--help`.
- The refusal catalogs (English and Arabic) and `refusal-codes.ts` name the new codes.

## Verification

- Every CA44 worked example in the payroll package still matches (522 tests). A named in-year span
  under the reserved code gives the same NICs as a plain bonus, and naming the current span gives the
  same result as naming none.
- operate-runtime's payroll tests (78) include: a SAR receivable in a USD tenant repaid in two parts
  at a gain and then a loss, ending at zero in both currencies on the receivable account, every entry
  balanced in both currencies, and the FX account's net equal to the booked functional amount less the
  cash received at each day's rate; a reversed repayment followed by re-repayment, still zero; no FX
  line at an unchanged rate; an unset FX account refused by name; a rewritten posted repayment refused
  `payroll_repayment_receivable_unreadable`; the derivation's refusals. Two mutations (zeroing the
  difference; ignoring what earlier repayments cleared) each fail those tests.
- The subcommand's tests (17) cover stamping, `--plan`, idempotence, a disagreeing stamp, each
  refusal, a settlement reversed as repaid, an audit failure rolling the stamp back, and the exit
  codes.
- Package sweeps: payroll 522, pack-erp-core 69, operate-runtime 2,670, testing 840, operate-web
  6,050, operate-server 9,643 tests, all passing, and each package's typecheck clean. One count pin
  moved (the OpenAPI field census, 708 → 709 own and 984 → 985 resolved, for the new field).
- Live on PostgreSQL 16, in compose order (`crossengin apply`, `app-role.sql`, `eraser-role.sql`,
  `document-indexes` 74 of 74), with the API running the shipped compose command as
  `crossengin_app`, over real HTTP:
  - **Foreign-currency repayment.** A USD tenant with the starter chart, an SAR→USD rate of
    0.2666666667 from 1 November, and a Saudi leaver's settlement of SAR 84,232.880 calculated,
    approved by a second person, posted, paid and reversed to the receivable (1150 carried
    84,232.880 SAR and USD 22,462.100). Rates of 0.27 (25 December) and 0.26 (27 December) were
    added and the award repaid in two parts on those days. The first entry: Dr 1000 28,077.62 SAR /
    USD 7,580.96, Cr 1150 the same, plus a USD 93.60 gain (functional-only Dr 1150, Cr 4900). The
    second: USD 14,600.37 of cash and a USD 374.37 loss (Cr 1150, Dr 4900). Afterwards 1150 was
    0 in both currencies, the FX account net was a USD 280.77 loss (22,462.10 booked less 22,181.33
    received), the settlement's outstanding read 0.000, and every journal entry in the tenant
    balanced in both currencies.
  - **Backfill.** A second settlement repaid SAR 100 had its `receivable_outstanding` removed by
    hand (as a pre-ADR-0645 row has none); a third was left stamped. `--plan` as `crossengin_app`
    reported one settlement to stamp at 84,132.880 and wrote nothing (the row still had no figure);
    the run stamped it (exit 0) with one `meta.audit_log` row, anchored into the chain, reason
    `maintenance:gratuity_receivable_backfill run:…`, its value redacted as
    `commercial_sensitive`; a second run over `--all-tenants` stamped nothing (3 already stamped,
    exit 0). With the third settlement's figure hand-edited to 1.000 the run refused it
    `stamp_disagrees` and left 1.000 in place (exit 1). A mistyped flag exited 2; `--store
    pg-columns` against this database refused `schema_not_provisioned` naming the four tables (exit
    1). `verify-chain` over the tenant was clean afterwards.
  - **Directorship lines.** On a GBP tenant: a deduction naming a directorship, a directorship of 0,
    and a directorship on a Saudi profile were each refused at write time
    (`422 payroll_component_directorship_invalid`, the last naming the jurisdiction). In one April
    2026 run: a line naming span 2 where the facts list one was refused
    `directorship_span_unknown`; a bonus naming a directorship that ended on 31 March 2026, under an
    ordinary code, was refused `former_directorship_earnings_uncoded` with the paragraph-35 reason;
    and a director's basic pay naming the current span calculated exactly as an unnamed twin
    (identical payslip lines, PAYE 390.20).
  - The cluster was stopped and deleted afterwards.
- Not verified live: the backfill on a provisioned `--store pg-columns` database (its store path is
  the bill backfill's, and its refusal path ran live).

## Open questions

- A repayment in a currency other than the settlement's is still refused (ADR-0645); a leaver who
  repays in the functional currency has to have the settlement's currency recorded.
- The backfill reads the deployment's manifest only, so tenants serving their own manifest and, on
  `--store pg-columns`, industry-pack companies keep no figure until their first repayment posts.
- Former-directorship earnings (paragraph 35) are refused rather than calculated; calculating them
  needs a second NIC calculation the FPS cannot carry on one record (ADR-0644 Q2).

## References

- ADR-0645 (repayments), ADR-0644 (directorship spans), ADR-0635 (reversal recovery), ADR-0528
  (minor units and conversion), ADR-0124 (realized FX on payment settlement).
- HMRC, CA44 *National Insurance for company directors* 2026-27, paragraphs 7, 27, 34 and 35.
