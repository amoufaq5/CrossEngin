# ADR-0617: Payroll correctness — one open run under a lock, a checked employee sign-in, posted end of service, and what a flag means on a deduction

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0606, ADR-0607, ADR-0608, ADR-0422, ADR-0433, ADR-0335 |

## Context

ADR-0606 put payroll in the ERP and left three correctness questions open. ADR-0607 left a fourth,
about the shared contract.

1. **One open run per period was a read and then a write.** `runGuard` listed the overlapping runs
   and refused if it found one, with nothing held between the read and the insert. Two officers
   pressing *Create* at once each read "none" and both runs were stored, so two payrolls could be
   calculated, approved and posted for one month.
2. **A payslip's employee reader was whoever the officer typed.** `PayrollProfile.user_id` decides
   who reads a posted payslip as its own employee (ADR-0606). Nothing checked it: an officer could
   name any sign-in, including one outside the company or one that belongs to somebody else, and
   that person would read the payslip.
3. **End-of-service settlements were calculated and approved but never reached the ledger.** The
   award (Saudi and UAE gratuity) sat on the record as a figure; the expense and the provision were
   never booked and paying it had no posting at all.
4. **The contract did not say what a pay-line flag means on a deduction.** ADR-0607's reading
   (a flagged deduction comes off that base) was what the GB and EG modules did. The Gulf modules
   computed insurable earnings from flagged earnings only, so the same salary-sacrifice deduction
   lowered the GB and EG bases and did nothing in SA and AE.

## Decision

**1. The run guard takes a lock before it reads.** `EntityStore` gains an optional
`lockKey(tenantId, key)`: an exclusive lock on a string key, held until the surrounding transaction
ends. On Postgres it is `pg_advisory_xact_lock(hashtext('operate_entity_key'), hashtext($1))` with
`$1` = `<tenant>:<key>`, so it is per company by construction and needs no table. The run guard locks
`payroll_run:<jurisdiction>:<frequency>` before it lists overlapping runs. The key is the country and
the frequency, **not** the period: the guard refuses *overlapping* periods, so two different but
overlapping periods must queue on one key too. A store with no `lockKey` is refused
**503 `payroll_lock_unavailable`** rather than checked unlocked. The unit of work and the per-tenant
router forward `lockKey`.

**2. `user_id` must be the employee's own sign-in.** The profile guard asks a
`PayrollSignInDirectory` (built in `operate-server` from `PostgresUserStore`: the user row and the
membership in this company) whenever `user_id` is set or the profile's employee changes, and refuses:

| Code | Status | When |
|---|---|---|
| `payroll_user_unknown` | 422 | the id names no sign-in |
| `payroll_user_not_member` | 422 | the sign-in is not an active member of this company (or the user itself is not active) |
| `payroll_user_not_employee` | 422 | the sign-in's email is neither the employee's work email nor their personal email (case-folded) |
| `payroll_user_linked` | 409 | another profile in the company already names this sign-in (checked under a lock on the sign-in) |
| `payroll_user_unverifiable` | 503 | no directory is wired (`--store memory`), or the lookup failed; no error text is passed on |

An edit that changes neither `user_id` nor `employee_id` does not ask again.

**3. End of service posts, pays and reverses through the run's own posting.** `GratuitySettlement`
gains `posted`, `paid` and `reversed` states with `post` (approved → posted), `pay` (posted → paid)
and `reverse` (posted → reversed), plus `journal_entry_id`, `payment_entry_id`, `reversal_entry_id`
and `paid_at` (server stamps). Each is an effect using `postSignedEntry`, the same guarded posting a
payroll run uses:

- **post**: Dr end of service expense / Cr end of service provision, dated the termination date,
  entry `EOS-<id>`;
- **pay**: Dr provision / Cr cash, entry `EOS-<id>-PAID`; refused `409
  payroll_end_of_service_not_posted` before it is posted;
- **reverse**: a mirror of the posted entry (`EOS-<id>-REV`), the original marked `reversed`. A paid
  award is not reversed; it is settled again as a new record.

A settlement with no calculated award is refused **409 `payroll_end_of_service_not_calculated`**.
An entry number over the 50-character column takes a 24-hex SHA-256 of the id instead.
No existing account fitted the expense, so the starter chart gains **6320 End of service benefits**
(expense) for the new setting `payrollEndOfServiceExpenseAccountCode`; the chart version is
`2026-12-5` (42 accounts, 35 settings). The provision stays `payrollEndOfServiceAccountCode` (2470).
`post` is an approve-class name, so under `--segregation-of-duties` the settlement's creator cannot
post it.

**4. The contract says what each flag means on a deduction.** `PAY_LINE_FLAG_MEANINGS` (a total map
over `PAY_LINE_FLAGS`) states it for an earning and a deduction: `taxable`, `insurable` and
`pensionable` on a deduction take it off that base; `basic` on a deduction means nothing and a
deduction component flagged `basic` is refused **422 `payroll_component_flags_invalid`**.
`enteredBase(lines, flag)` is flagged earnings minus flagged deductions, floored at zero.
`PAYROLL_FLAG_BASES` declares which bases each rule set computes from the entered lines (GB all three;
EG taxable and insurable; SA and AE insurable). The Gulf `insurableEarnings` now uses `enteredBase`,
which is the one rule-module change. No tax figure or rule table moved.

## Alternatives considered

- **A unique index on (tenant, jurisdiction, frequency, period).**
  - **Pros:** enforced by the database on both stores.
  - **Cons:** it catches only identical periods, and the rule is about overlapping ones; on
    `--store pg` it would be an expression index ADR-0423's machinery builds for declared `unique`
    fields only.
  - **Why not:** it would leave the overlapping-period race open.
- **Lock on the period.**
  - **Why not:** two overlapping but different periods take different keys and still race.
- **Match `user_id` on display name or by an officer's confirmation.**
  - **Why not:** names collide; the email the employee record already holds is the one fact the two
    records share, and the sign-in's email is unique.
- **Post end of service at approval, with no new state.**
  - **Why not:** approval is the four-eyes decision about the figure; posting is a separate act with a
    period to land in and a reversal. Keeping them apart matches the payroll run.
- **Reuse an existing expense account (salaries, 6300) for the award.**
  - **Why not:** the award is an end-of-service benefit with its own provision; mixing it into salary
    expense hides it from the reports that ask for it.

## Consequences

- **Positive:** two concurrent creates for one country and frequency cannot both open a run
  (measured live: 12 parallel creates, one 201 and eleven 409 `payroll_run_exists`, on both stores).
  A payslip reader is the employee themself. End-of-service awards reach the ledger and balance. The
  four rule sets agree on a flagged deduction.
- **Negative:** every run creation and every linked profile write takes a lock; creates for one
  country and frequency in one company queue behind each other. The sign-in lookup reads `meta.users`
  on the pool, a second connection, inside the write's transaction (open question 1).
- **Neutral:** a deployment upgrading has no `payrollEndOfServiceExpenseAccountCode` until it reruns
  the starter chart or sets it; posting an award refuses `payroll_account_unset` until then.
  `--store memory` cannot link `user_id` at all (503). An SA or AE line set carrying a flagged
  deduction now produces a lower GOSI or GPSSA base than before.
- **Reversibility:** all additive except the Gulf base change, which is one line to revert.

## Implementation notes

- `packages/operate-runtime/src/store.ts` (`lockKey`), `unit-of-work.ts`,
  `packages/operate-runtime-pg/src/entity-ops.ts` (`lockKeyOp`), `entity-store.ts`,
  `column-store.ts`, `tenant-store-registry.ts`.
- `packages/operate-runtime/src/payroll.ts`: `signInGuard`, the run lock, `postEndOfService`,
  `payEndOfService`, `reverseEndOfService`, `postMirror` (shared with the run's reversal),
  `endOfServiceEntryNumber`.
- `apps/operate-server/src/payroll-sign-ins.ts`, wired at both `buildOperateHttpServer` sites.
- `packages/payroll/src/contract.ts` (`PAY_LINE_FLAG_MEANINGS`, `enteredBase`), `registry.ts`
  (`PAYROLL_FLAG_BASES`), `jurisdictions/gulf-common.ts`; `pay-line-flags.test.ts` checks every rule
  set: a flagged deduction equals lowering the earning wherever the base is computed from lines, and
  equals a plain deduction where it is not.
- `packages/pack-erp-core/src/payroll.ts`: the settlement's states, fields, relations and transitions.
- The settlement-coverage survey skips `GratuitySettlement` as it skips `PayrollRun`: it reaches
  `paid` by its own posting and owes nothing a Payment could cover.
- Refusal catalog entries (English and Arabic) for the nine new codes.

**Verified live** on PostgreSQL 16 in compose order, the API as `crossengin_app` with
`--segregation-of-duties`, on `--store pg` and `--store pg-columns`: the race above; a profile linking
another member's sign-in (422 `payroll_user_not_employee`), a non-member (422
`payroll_user_not_member`), an unknown id (422 `payroll_user_unknown`), the employee's own sign-in
with a different-case email (201), a second employee whose personal email is the same person (409
`payroll_user_linked`, on create and on update); a settlement created, calculated, approved by a
second officer, posted (Dr 6320 / Cr 2470), edit refused, paid (Dr 2470 / Cr 1000), reverse of a paid
one refused; a second settlement posted and reversed (the mirror Dr 2470 / Cr 6320, original marked
`reversed`); every entry balanced to 0.000; the creator posting refused `maker_cannot_approve`. With
`--segregation-of-duties` on, the creator's own approval is refused `maker_cannot_approve` before the
payroll four-eyes check is reached.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The sign-in lookup reads `meta.users` on a second pooled connection inside the profile write's transaction (ADR-0422's shape). It is one short read and was not seen to stall, but it should read through the write's own connection. | Engineering | 2027-03-31 |
| When an employee's work or personal email changes later, a linked `user_id` is not re-checked. | Engineering | 2027-03-31 |
| Nothing stops two settlements for one profile. | Product | 2027-03-31 |
| A paid award cannot be reversed; correcting one means a new settlement and a manual entry. | Product | 2027-06-30 |
| GB and EG still compute their bases in their own modules rather than through `enteredBase`; the test holds them to the same meaning. | Contract owner | 2027-06-30 |

## References

- ADR-0606 (payroll), ADR-0607 (GB and EG rules, pay-line flags), ADR-0608 (SA and AE).
- ADR-0422 (pool connections inside a transaction), ADR-0433 (row locks), ADR-0335 (actor columns).
