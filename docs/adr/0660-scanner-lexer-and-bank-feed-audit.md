# ADR-0660: One lexer for the workspace rules, and an audited, tunable bank-feed surface

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-29 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0356, ADR-0645, ADR-0649, ADR-0652, ADR-0313, ADR-0631 |

## Context

Five open questions from three ADRs.

1. **ADR-0645.** `pg-unreachable-stores.ts` lost every construction in `node.ts` after one line that
   held a template nested inside another template's `${…}` with an apostrophe in it. The text was
   reworded and the scanner left as it was.
2. **ADR-0649.** The record-reads rule's interface scan matched an indented interface's body up to
   the next `\n}`, so `OpenDocumentRow` in `bank-statement-routes.ts` swallowed the code after it.
3. **ADR-0652.** The bank-feed routes wrote no audit row: connect, disconnect, sync now and the
   consent check changed what a company's books receive with no record of who asked.
4. **ADR-0652.** The bank-feed revocation sweep ran every 60 s with no flag.
5. **ADR-0652.** A connection stored after ADR-0631 but before ADR-0652 has a null
   `consent_stated_at`, so the console called its expiry unconfirmed until its next sync.

### What was actually wrong with the scanners

Measuring the first question showed it was not one rule's problem. Three passes read source for
the workspace rules: `stripComments` (used by every rule), `blankStringLiterals`
(`pg-unreachable-stores.ts`) and `blankStringBodies` (`pg-record-reads.ts`). All three paired quotes
flatly: a backtick opened a template and the next backtick closed it. That is wrong for a template
inside an interpolation. The inner backtick closed the outer template, the rest became "code", and a
quote in it opened a string that ran to the next quote anywhere in the file, inverting the pairing of
everything after it.

`blankStringLiterals` had a second defect: unlike `blankStringBodies` it had no regex arm, so a
pattern holding a quote (`s.replace(/"/g, "")`) did the same thing.

Comparing the old and new passes over all 1,408 workspace source files: the comment-stripped text
changed in 6 files outside `packages/testing` (`automation-notices.ts`, `node.ts`, `xlsx.ts`, `sms-providers.ts`,
`openapi.ts`, `column-store.ts`), the blanked text in 153 (unreachable-stores pass) and 121
(record-reads pass). Two causes, each confirmed by finding the first differing offset per file:
nested templates (`automation-notices.ts`, `node.ts`, `sms-providers.ts`, `column-store.ts`, `xlsx.ts`)
and a regex with a quote (the three report stores, `xlsx.ts`, `openapi.ts`'s `HTTP_TOKEN`).

## Decision

### One lexer (`packages/testing/src/strategy/source-lexer.ts`)

`lexSource(source, {comments, literals, interpolations})` keeps a stack: a template's `${` enters
code, that code counts its own braces, and the matching `}` returns to the template. Comments,
quotes, regexes and nested templates inside an interpolation are read as code reads them. A `'` or
`"` string ends at an unescaped newline, which is where TypeScript ends it, so a stray apostrophe
(JSX text such as `<p>don't</p>`) costs at most one line. Offsets and newlines are preserved.

`stripComments`, `blankStringLiterals` and `blankStringBodies` now delegate to it, so the three
passes agree on where a literal ends; the two blanking passes are the same pass. Interpolations stay
blanked in the blanking passes, as before. `opensRegexLiteral` moved to `regex-literal.ts` so the
lexer and `pg-column-coverage.ts` can both import it without a cycle; `pg-column-coverage.ts`
re-exports it, so no caller changed.

The other rules' local span-skippers (in `pg-unreadable-rows.ts`, `pg-value-set-domains.ts`,
`refusal-codes.ts` and others) were not rewritten: they operate on text these passes already
produced. See open questions.

### The record-reads interface scan reads the brace-matched body

`resolveRowShapes` finds the header on literal-blanked text and takes the body as the span up to the
matching `}`, instead of everything up to the next line starting with `}`.

### What the census changed, and how it is accounted for

All sixteen workspace rules were re-run (`@crossengin/testing`, 25 files). Two rules found members
they had never seen:

- **Unreachable stores.** The class census went from 568 to 590 classes (reachable 544 → 564,
  test-only 10 → 13, diagnostic 5 → 4; one error class, `ChatConflict`, now shows its construction
  site). The three new test-only classes are `InMemorySavedReportStore`,
  `InMemoryReportScheduleStore` and `InMemoryDeclaredReportStore`: real offline implementations whose
  Postgres siblings `node.ts` constructs. They were invisible because each file strips quotes with
  `/"/g` earlier on. They are declared `offline_implementation` with that history in the note. One
  phantom dynamic construction in `admin-handlers.ts`, read out of blanked text, disappeared (6 → 5).
- **Refusal codes.** `openapi.ts`'s list-query refusal schema
  (`{ type: "string", enum: [...listQueryRefusalCodes(cursorSealing)] }`) was a computed `error`
  site the census could not see. It is declared `not_a_code`, like its two siblings.
- **Record reads.** 789 → 793 reads, all four new ones agreeing (`automation-notices.ts` lines
  1815–1818, after a nested template). `OpenDocumentRow`'s bogus 16-field shape is gone; it has one
  field of its own and falls below the three-field floor. Row shapes 91 → 90. No new finding.

No other rule's live census moved enough to produce a finding.

### Bank-feed routes record each change first

`BANK_FEED_AUDITED_OPERATIONS` is a total map from every bank-feed route to an audit operation, or
`null` for the two reads (overview, accounts). Every route that changes something (connect, complete,
reconnect, disconnect, stop revocation, consent check, link, unlink, sync now, sync interval) is
recorded in the tenant's own audit scope before the service is called, and answers
`503 audit_unavailable` without making the change when the record cannot be written (ADR-0313's
rule). The task named four routes; the rule is applied to every change route, because a privileged
change surface where some writes are recorded and some are not is the gap itself.

A row carries the operation, the person, the entity (`BankFeedConnection` or `BankFeedLink`) and an
id this system minted, or the provider's name for `connect`, plus only: the provider (connect), the
bank account id (link) and the minutes (interval). Never the provider input, a returned consent or
code, or the provider's account id, which for some sources is the account number itself.

The record is made after the request is validated and before the service runs, so it records the
attempt: a sync on an unknown link leaves a row and a 404.

### `--bank-feed-revocation-sweep-ms`

10 000..3 600 000, default 60 000; needs `--bank-feeds`. Ten seconds keeps the due-work probe from
running more often than that; an hour is the job that already retries every pending revocation, so a
slower sweep adds nothing. The boot line names the interval and the flag.

### Consent dates stated before ADR-0652

`consentDatesStated(c)` is `consentStatedAt !== null || consentReconfirmBy !== null`, and the
"unconfirmed" test reads it. Between ADR-0631 and ADR-0652 every writer of `consent_reconfirm_by`
(connecting, a sync, and ADR-0641's restatement) wrote it together with `consent_expires_at` from one
read of the provider's consent resource, so a non-null reconfirm-by date is that statement. What the
row does not hold is **when**: the instant was never stored. So no instant is written (any value
would be a guess); the fact is read, and the next sync or consent check stamps the real instant. A
row with no reconfirm-by date cannot be told apart from one stored before ADR-0631, whose expiry may
be the reconfirm-by date, so it stays unconfirmed until asked.

## Alternatives considered

- **Fix only `blankStringLiterals`.**
  - **Why not:** `stripComments` has the same flaw and feeds every rule; fixing one pass leaves the
    passes disagreeing about where a literal ends.
- **Show interpolation code to the blanking passes.**
  - **Pros:** a construction inside `${…}` is real code.
  - **Why not:** it changes every rule's population at once. Kept as before; noted below.
- **Backfill `consent_stated_at` with `updated_at` or `status_changed_at`.**
  - **Why not:** both are only bounds on when the dates were stated. Writing either claims an instant
    nobody recorded.
- **Ask the provider at boot for every unconfirmed row.**
  - **Why not:** that is the consent check, a network call per connection per boot; the task asked
    for the stored consent.
- **Audit only the four named routes.**
  - **Why not:** see above.

## Consequences

- **Positive:** the scanners see constructions, reads and refusal sites they missed; three classes
  and one refusal site are accounted for; bank-feed changes have an audit trail; the sweep is
  tunable; pre-ADR-0652 consent rows read correctly with no provider call.
- **Negative:** a bank-feed change is refused when the audit store is down. Recording the attempt
  means a refused act still leaves a row.

## Verification

- Fixtures that fail on the old code (checked by compiling the pre-change module and running each
  input): a construction after a nested template with an apostrophe, and after a regex holding a
  quote, is found (old: none); an indented row interface followed by another reads only its own three
  fields and both resolve (old: one shape with six fields). `source-lexer.test.ts` adds 8 lexer cases.
- `@crossengin/testing`: 851 tests, 25 files (840 before), typecheck clean.
- `@crossengin/operate-server`: new `bank-feed-routes.test.ts` (7), service tests for the derivation
  (3), CLI tests for the flag (2); the full suite, 9,638 tests in 337 files, and typecheck clean.
- **Live**, on PG 16 in compose order (catalog applied, `app-role.sql`, `eraser-role.sql`,
  `document-indexes`), the API as `crossengin_app` with the shipped compose command plus
  `--bank-feeds --bank-feed-revocation-sweep-ms 15000`, against a local Yapily stand-in:
  - boot line `revocation sweep: every 15s (--bank-feed-revocation-sweep-ms)`; `9999` and the flag
    without `--bank-feeds` refused at parse;
  - connect, complete, consent check, link, sync now (positive control, 200 with a result) and
    disconnect each left an anchored audit row in the tenant's scope naming the person; a sync on an
    unknown link left a row and answered 404; no audit row contains the consent token;
  - with `INSERT` on `meta.audit_log` revoked from the app role, disconnect and sync answered
    `503 audit_unavailable`, the connection stayed active and the stand-in received no `DELETE`;
    restored, disconnect answered 200 and revoked;
  - a row with `consent_stated_at` set to null and a reconfirm-by date read
    `consentExpiryUnconfirmed: false, needsReconfirm: true` with the column still null and no provider
    call; with the reconfirm-by date also null it read `consentExpiryUnconfirmed: true`;
  - `verify-chain` over the tenant: valid.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| About a dozen local span-skippers in other rules (`pg-unreadable-rows.ts`, `pg-value-set-domains.ts`, `refusal-codes.ts`, `pg-column-bindings.ts`, `entity-field-aperture.ts`, `manifest-event-names.ts`, `pg-column-coverage.ts`' `literalEnd`) still pair backticks flatly over already-stripped text. None produced a finding here; moving them onto `lexSource` would make the lexing single-sourced. | Platform | 2027-03-31 |
| The blanking passes still blank interpolations whole, so a construction or read inside `${…}` is not seen. Showing interpolation code would change every rule's population. | Platform | 2027-03-31 |
| The bank-feed routes declare no 503 `audit_unavailable` in the API description. | Maintainers | 2027-03-31 |
| A pre-ADR-0652 Yapily row whose consent states no reconfirm-by date still reads unconfirmed until its next sync or check. | Maintainers | 2027-03-31 |

## References

- ADR-0313 (record before a privileged act), ADR-0356 (regex literals in `stripComments`), ADR-0631,
  ADR-0641, ADR-0645, ADR-0649, ADR-0652.
