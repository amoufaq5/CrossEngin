# ADR-0661: Gratuity repayments in a third currency, the receivable back-fill reading a company's own manifest, and the stale-link notice follow-ups

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2027-01-02 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0645, ADR-0654, ADR-0655, ADR-0653, ADR-0523, ADR-0528, ADR-0500 |

## Context

ADR-0645, ADR-0654 and ADR-0655 left five payroll questions open.

1. **A repayment in a currency other than the settlement's was refused.** A leaver who owes an award
   paid in SAR and repays in EUR could not be recorded at all (`422 payroll_currency_mismatch` at
   recording). The cash exists and the debt is reduced by it; the ledger had no way to say so.
2. **The receivable back-fill read only the deployment's manifest.** `operate-server
   backfill-gratuity-receivables` refused, by name, every company serving an industry pack or its
   own activated design (`tenant_industry_pack_unsupported`, `tenant_manifest_unsupported`), so on a
   deployment selling packs a reversed settlement could stay without its figure for ever.
3. **A new role holder missed the first notice.** A person who gained `payroll_officer` or an
   administrator role after a stale sign-in link was told under ADR-0645's per-audience keys was
   treated as having read that notice: they got the link's reminders but never a first notice.
4. **The reminder interval was a constant** (`PAYROLL_LINK_STALE_REMINDER_EVERY_MS`, seven days),
   with no way for a deployment to change it and nothing at boot saying what it was.
5. **The settlement panel could not tell the country.** The console offered the end-of-service
   payment-file button on every posted or paid settlement, and for a British or Egyptian award the
   button only fetched the server's refusal (`payroll_payment_file_not_supported`).

Two further defects were found while closing these and are fixed here. `receivableOutstanding`
counted a posted repayment whose amount did not read as **nothing** (`?? 0n`), so the next
repayment could be checked against more than was owed; and `deriveReceivableOutstanding` had no way
to count a repayment in another currency.

## Decision

### 1. A repayment may be in another currency, converted at posting, bridged on the FX account

A `GratuityRepayment` may now be recorded in a currency other than its settlement's. What it repays of
the award is decided **only at posting**, under the settlement lock the posting already takes, and
stamped on the repayment as `settlement_amount` (a new server-owned effect stamp, scale 3, in the
settlement's currency, classified like `amount`):

- **Conversion.** The repayment's amount at the repayment day's rate into the functional currency,
  divided by the settlement currency's rate into it that day, rounded half away from zero to the
  settlement currency's minor unit (`crossCurrencyRepaymentUnits`, integer arithmetic on the two
  exact rates). Both rates come from the existing posting lookup, so a missing one is
  `409 exchange_rate_unresolved` naming the currency and the date, and nothing is written.
- **Functional currency must be declared.** The posting rate lookup answers rate 1 for a pair it
  cannot find when the tenant's functional currency is undeclared. For one currency that is a
  documented fallback; for a repayment in another currency it would clear the award one for one in two
  different currencies. So a cross-currency repayment on such a tenant is refused
  `409 functional_currency_undeclared` (already in the console's refusal catalog) before anything is
  written. A same-currency repayment keeps the old fallback.
- **Refusals at posting.** More than is owed is `409 payroll_repayment_exceeds_outstanding`, whose
  facts now carry the outstanding figure and currency (the settlement's) and, for a cross-currency
  repayment, `repaysInSettlementCurrency`. A repayment worth less than one minor unit of the
  settlement currency is `422 payroll_repayment_amount_invalid`. At recording, a cross-currency draft
  is checked for its own fields only; the amount owed is checked when it posts, because a rate recorded
  between the two would make an earlier check answer for a different figure. A settlement with no
  currency is still `422 payroll_currency_mismatch`.
- **The entry.** Each currency's lines must balance on their own (the journal guard checks each), and
  one line cannot carry two currencies, so the two meet on the realized FX account (the trading-account
  method): Dr cash and Cr FX in the repayment's currency at the cash's value; Dr FX and Cr receivable
  in the settlement's currency at that currency's rate today. The FX account's functional net is the
  exchange result of the conversion's rounding. The difference between what the receivable carried and
  what it is credited today is then posted as before (ADR-0655): a functional-only pair between the
  receivable and the FX account. The last repayment still clears the receivable to zero in both the
  settlement currency and the functional currency. Reversing a repayment mirrors the entry, as before.

**The rule**: a repayment is counted in full or refused. `repaymentSettlementUnits` is the one reader:
a repayment in the settlement's currency repaid its amount (and, if it carries `settlement_amount`,
the two must agree); one in another currency repaid exactly its stamp, and without a stamp it is
unreadable rather than guessed. `receivableOutstanding` now refuses
`409 payroll_repayment_receivable_unreadable` for an unreadable posted repayment instead of counting it
as nothing, and the back-fill's derivation refuses `repayment_currency_mismatch` only for a
cross-currency repayment carrying no stamp. Repayments posted before this change carry no stamp and
were all in the settlement's currency, so they read as before.

### 2. The back-fill reads each company through the manifest it is served

The back-fill now resolves each tenant the way `tenant-serving.ts` does, from the company's stored
industry-pack assignment and its activated design, with the deployment's manifest as the parent, and
reads that company's settlements, repayments and journal through a store built for the served
manifest: on `--store pg` the shared document table with that manifest; on `--store pg-columns` the
company's own `t_<hex>` schema, verified provisioned first. A company served the deployment's manifest
reads as before. A company is refused by name, and left alone, when its served manifest cannot be
resolved (`tenant_manifest_unresolvable`), its pack cannot be served here
(`tenant_industry_pack_unservable`), its own schema is not provisioned
(`tenant_schema_not_provisioned`), or a classified settlement field it carries is encrypted at rest
(`tenant_encrypted_column_unsupported`). A served manifest that does not carry the receivable stamp is
reported as not stamped, not refused. The two `…_unsupported` refusals are gone. The report says which
companies were read through their own manifest.

### 3. A person who gained the role after a legacy notice gets a first notice

ADR-0645's per-audience key stands in for a person's own first notice only when that person already
held the role when it was delivered. The scan now asks, for the people it would treat as told by a
legacy notice, when their membership in the tenant last changed (`meta.user_tenant_membership`'s
`updated_at`, which moves when a role is granted, the status changes or SCIM changes roles). A person
whose membership changed after the legacy notice, or whom the directory does not answer for, gets a
first notice of their own on the next pass; a person whose membership has not changed since is
treated as having read it. The question is asked only for people without their own first key and only
when a legacy key exists, so a tenant with no legacy notices costs no extra read. If the directory
cannot be read, the pass reports the error and counts the legacy notice as read, as before.

### 4. `--payroll-link-reminder-days <n>`

The reminder interval is a server option: a whole number of days from 1 to 365, default 7 (the old
constant, which is now derived from the default). Out of range, not a whole number, or on `--store
memory` (which has no notification ledger) is a usage error. The `[automation]` boot line states the
interval and whether it was chosen or is the default; when the flag is passed and no link scan runs on
this process, a warning says it changes nothing.

### 5. The settlement panel reads the award's own country

A settlement read already carries `calculation_facts.jurisdiction`, the value the server decides the
payment file from, so the console reads it. Where that country has no end-of-service transfer file
(today only Saudi Arabia and the UAE have one; Britain has a Bacs file for payroll runs but no
end-of-service module, and Egypt has neither) the panel says so, names the country and tells the user
to pay through their bank and record it with Pay, and shows no button. Where the facts are absent or
withheld from the reader, the button is shown and the server's refusal remains the answer. The
console's list is a copy (it cannot import `@crossengin/payroll`), so a test in `operate-runtime`
reads it as text and compares it, both ways, with the payroll modules that both settle an award and
write a transfer file. English and Arabic text were added.

Former-directorship earnings (CA44 paragraph 35) stay refused, as ADR-0644 decided.

## Alternatives considered

- **Refuse a repayment in another currency outright.** Safe, and it leaves a leaver who pays in their
  own currency unrecordable; the conversion is exact and every case that is not is refused by name,
  so the refusal bought nothing.
- **Convert at recording.** The check and the entry would disagree whenever a rate is recorded or
  corrected between recording and posting. Converting once, at posting, under the lock, means the
  figure stamped is the figure posted.
- **Post the two currencies on one clearing line each against the receivable and cash.** Each
  currency's lines must balance on their own, so one of the two would need a line in the other
  currency on the same account; the FX account is where the repo already books exchange results, and
  its net is then exactly the result.
- **Treat an undeclared functional currency as the settlement currency.** It would make the
  conversion depend on a guess the tenant never made; the refusal names what to set.
- **Keep the per-audience notice as read for everyone holding the role now.** That is the defect.
  Reading membership history exactly (when each role was granted) needs an audit walk per person;
  `updated_at` is a cheap, conservative proxy whose only error is an extra notice about a broken link.
- **Make the reminder interval a per-tenant setting.** The scan and its ledger are per deployment, and
  one flag with a boot line is what the other automation schedules use.
- **Add the country to the settlement record.** The award's `calculation_facts` already carries it and
  is what the server reads; a second copy could disagree.

## Consequences

- A repayment in a third currency posts and clears the receivable exactly; the stamp makes what it
  repaid readable by the running server and by the back-fill.
- A posted repayment that cannot be read now refuses the next posting on that settlement instead of
  being counted as nothing. On a healthy database this never fires.
- The back-fill can now stamp settlements of companies on industry packs and their own designs; it
  needs no server flags to find them, because it reads the stored assignments and designs.
- Role holders who joined after a legacy notice receive one extra first notice each on upgrade.
- The OpenAPI field census and the seven-pack sensitive-field count each moved by one for the new
  field.

## Implementation notes

- Verified:
  - `operate-runtime` 2,681 tests, `pack-erp-core` 69, `operate-server` 9,726, `operate-web` 6,084,
    `testing` 851, and the seven other ERP packs' suites; each changed package's typecheck clean. The
    console-list fence was mutation-checked (adding GB to the console's list fails it).
  - Live on PostgreSQL 16 in compose order (`crossengin apply`, `app-role.sql`, `document-indexes` 74
    of 74), the API running the shipped compose command as `crossengin_app` with
    `--payroll-link-reminder-days 3`, over real HTTP, 51 of 51 checks:
    - The boot line read "reminds them every 3 day(s) while it stays stale and unedited
      (--payroll-link-reminder-days)". `0`, `366` and `7x` each exited 2 naming the range.
    - A USD-functional tenant with the starter chart; a Saudi leaver's settlement of SAR 84,232.880
      calculated, approved by a second person, posted, paid and reversed to the receivable.
    - A EUR 1,000.00 repayment recorded as a draft; posting with no EUR rate on its date was
      `409 exchange_rate_unresolved` and the outstanding figure stayed at the award.
    - With EUR→USD 1.08 and SAR→USD 0.27 on that date it posted, stamped `settlement_amount`
      4,000.000, and wrote: Dr 1000 EUR 1,000.000 (USD 1,080.000); Cr 4900 EUR 1,000.000 (USD
      1,080.000); Dr 4900 SAR 4,000.000 (USD 1,080.000); Cr 1150 SAR 4,000.000 (USD 1,080.000); and the
      functional-only pair Dr 1150 / Cr 4900 USD 13.330 (the receivable was booked at 0.2666666667).
      The entry balanced in EUR, in SAR and in USD, and the outstanding figure fell by SAR 4,000.
    - A GBP 999,999.00 repayment was refused `409 payroll_repayment_exceeds_outstanding` with facts
      `{outstanding: "80232.880", currency: "SAR", repaysInSettlementCurrency: "4629625.000"}`.
    - The rest repaid in SAR: 1150 ended at 0 in SAR and in USD, the settlement read 0.000, and every
      journal entry in the tenant balanced per currency and in USD.
    - `erp-pharma` was assigned to that company through the platform route; its settlement's
      `receivable_outstanding` was removed by hand; `backfill-gratuity-receivables --plan` as
      `crossengin_app` read the company "through the manifest this company is served", reported it
      would stamp 0.000 (the award less both repayments, the EUR one counted at its 4,000.000 stamp),
      and wrote nothing; the run stamped it with one audit row; a second run over `--all-tenants` found
      it already stamped. The settlement's stored `calculation_facts.jurisdiction` was `SA`.
    - The cluster was stopped and deleted.
- Not verified live: the stale-link scan's membership rule (unit tests only), the back-fill's refusal
  paths and its `--store pg-columns` path for a company schema, `functional_currency_undeclared` over
  HTTP (unit test), and the console panel in a browser (unit tests and typecheck).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A cross-currency repayment's stamp is rounded to the settlement currency's minor unit, so a leaver repaying the last part in another currency may be refused for exceeding what is owed by one minor unit, or leave one owed. A final-repayment option that clears the remainder exactly would close it. | Payroll owner | _open_ |
| A membership's `updated_at` is a proxy for "gained the role": any membership change after a legacy notice (a status change, another role) gives that person one extra first notice. | Engineering | _open_ |
| `fx-backfill`, `backfill-bill-withholding` and `card-reference-survey` still refuse companies serving a pack or their own design; they could use the same served-manifest resolution as the receivable back-fill. | Engineering | _open_ |
| The back-fill resolves served manifests from the stored assignments alone; a deployment that stopped passing `--industry-packs` would still have its pack companies read through their packs. | Engineering | _open_ |
| Former-directorship earnings (CA44 paragraph 35) remain refused by design. | Payroll owner | _open_ |

## References

- ADR-0645, ADR-0654, ADR-0655 (the open questions closed here); ADR-0653 (settlement calculation
  facts); ADR-0523 (industry packs per company); ADR-0528 (minor units); ADR-0500 (automation notices).
