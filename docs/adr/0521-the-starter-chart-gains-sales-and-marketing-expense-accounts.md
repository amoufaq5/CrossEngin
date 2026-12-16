# ADR-0521: The starter chart gains one sales and marketing expense account per category

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0465, ADR-0466, ADR-0467 |

## Context

The pharma CRM posts approved expense claims to the ERP as `Expense` records, and a person in the
ERP approves each one (the CRM's ADR-0003). It maps each CRM expense category to an ERP ledger
account code per company, and every company was asked which account to use. Nothing in the starter
chart answered that: its only expense accounts were 6000 Operating expenses, 6100 Bank charges and
6500 Depreciation, so every claim would have landed on 6000 and finance would have seen no split.

The owner chose one account per category, so the split lives in the company's own ledger and not
only in the CRM.

## Decision

`STARTER_ACCOUNTS_WITHOUT_SETTING` gains five expense accounts, and `STARTER_CHART_VERSION` moves
from `2026-11` to `2026-12`:

| Code | Account |
|---|---|
| 6210 | Travel and accommodation |
| 6220 | Meals and hospitality with healthcare professionals |
| 6230 | Congresses and events |
| 6240 | Promotional materials |
| 6250 | Other sales and marketing expenses |

They are **not** finance settings: no ERP posting reads them. The CRM proposes them as its default
category-to-account map, through its own audited mapping route, and a company can repoint any
category. The ERP hardcodes no category, so the accounts are useful to a company that does not run
the CRM too, as an ordinary place to post these costs by hand.

The chart is now 27 accounts. An existing workspace gets the five new ones by running **Create
starter chart of accounts** again (or `POST /v1/platform/tenants/{id}/starter-chart`), which creates
only the codes the workspace lacks and never replaces an existing account.

## Alternatives considered

- **One sales and marketing account (6200).** Simplest, but finance sees one figure and has to ask
  the CRM for the breakdown. Not chosen by the owner.
- **One account plus a cost centre per team.** Gives a team split but not a category split; it can
  still be added on top of this, since the CRM's mapping already allows a cost centre per category.
- **Finance settings for each category.** Rejected: a setting means the ERP posts to the account
  itself, and nothing in the ERP posts a sales and marketing expense on its own.

## Consequences

- A workspace with its own numbering may already use 6210–6250 for something else. The chart never
  replaces an existing account, so such a workspace keeps its account and the CRM's mapping must be
  pointed at the right code by the company's admin.
- Healthcare-professional transparency reporting is per person, not per account; that record stays
  in the CRM.

## Verification

`starter-chart.test.ts` (64 tests) and the whole `operate-runtime` suite (2,129 tests) pass with the
counts moved from 22 to 27. `starter-chart.integration.test.ts` (28 tests) creates the chart through
the real create handler on all seven packs and now gets 27 accounts on each, with every setting
filled and a rerun creating nothing. Not run against a live database in this change; the write path
is the one ADR-0465 verified live.

## Open questions

1. `deploy/` documents and the console page carried "21 accounts" while the chart was already 22;
   they now say 27. Nothing derives that figure from the constant, so it can drift again.
