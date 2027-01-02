# ADR-0665: Every rule's span skipper reads through the one lexer, and interpolation code is visible

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2027-01-02 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0660, ADR-0356, ADR-0337, ADR-0373, ADR-0561, ADR-0361 |

## Context

ADR-0660 gave the workspace rules one lexer (`packages/testing/src/strategy/source-lexer.ts`) for the
two passes they read source through: stripping comments and blanking string contents. It left two
open questions.

1. **About a dozen local span skippers.** The rules count brackets, find a statement's end and split
   argument lists with their own loops, and each of those carried its own way of stepping over a
   string: a `skipString` that paired quotes flatly (a backtick closes at the next backtick) and knew
   nothing about regex literals. They sat in `entity-field-aperture.ts`, `pg-unreadable-rows.ts`
   (six loops), `pg-column-bindings.ts` (two), `pg-column-coverage.ts` (`literalEnd`,
   `matchBracket`, `splitTopLevel`, `initialiserExpression`, `untilTemplateEnd`, `clauseOf`),
   `pg-value-set-domains.ts`, `manifest-event-names.ts`, `refusal-codes.ts` (its own blanking pass
   and a regex split of a template's parts) and `pg-record-retention.ts` (two array readers with no
   literal skipping at all). ADR-0660 reasoned that they ran on text the passes had already produced.
   That is true of some and false of most: several run on comment-stripped text whose strings are
   still intact, so a regex holding a quote or a template nested in an interpolation misled them.
2. **Interpolations blanked whole.** The blanking pass turned a template's `${…}` into spaces, so a
   construction, a call or a read written inside a placeholder was invisible to every rule.

## Decision

### One lexer, four entry points

`source-lexer.ts` is now a cursor class with one set of decisions about where a comment, a string, a
template, an interpolation and a regex begin and end. Four entry points share it:

- `lexSource(source, options)` — as before, plus `regexes: "keep" | "blank"` (default `keep`), which
  `refusal-codes.ts`' skeleton needs because it reads the result as structure.
- `skipNonCode(code, at)` — the index just past the comment, string, template or regex literal that
  begins at `at`, or `-1` when code begins there. Every bracket counter and splitter in the directory
  now steps over non-code with it. A `'` or `"` string stops before the newline it reaches, as
  `lexSource` does; a `/` is a regex exactly where `opensRegexLiteral` says so.
- `templateBodyEnd(text, from)` — the backtick closing the template whose text `from` is inside, for
  `untilTemplateEnd` and `clauseOf`, which hold a position in a SQL template.
- `templateLiteralParts(text)` — the literal segments of a template, replacing
  `refusal-codes.ts`' `split(/\$\{[^}]*\}/)`, which broke on a brace inside an interpolation.

Every local `skipString` is deleted. `refusal-codes.ts`' `blankStrings` is one `lexSource` call.
`pg-record-retention.ts` reads both retention arrays with one lexer-aware bracket walk, and reads
`PLATFORM_RECORD_TABLES`' names from comment-stripped text, because its entries carry prose.

`foldStringConcatenations` needed one more change. It joins `"a" +\n "b"` and carries the separator's
newlines into the joined body so line numbers survive. With strings ending at a newline, a folded
`"…\n…"` was no longer one literal, and the next pass could not fold it again: 79 statements in 29
files disappeared from the SQL census in the first measurement. A join that carries a newline, or that includes a template, is
now written as a template; a pair whose plain half holds a backtick or `${` is left unfolded. The fold
loop also steps over regexes and comments, so a quote inside a pattern is no longer read as a string.

SQL-text users of `matchBracket` and `splitTopLevel` (column lists, `IN` lists) now get TypeScript's
lexing rules. The measurement below shows no statement, binding or value set lost to that.

### Interpolation code is visible

`blankSourceLiterals` and `refusal-codes.ts`' skeleton now lex a `${…}` as code and leave it visible,
with the literals inside it blanked. The template text around it is still blanked. Every rule that
reads blanked text (`pg-unreachable-stores.ts`, `pg-unreadable-rows.ts`, `entity-field-aperture.ts`,
`refusal-codes.ts`) therefore sees constructions, calls and reads written inside a placeholder.

**One rule keeps interpolations blanked: `scanRecordReads` in `pg-record-reads.ts`.** Its question is
whether a record's field is read from the column it names. A field whose value is a template holds a
rendering that mentions a column, not the column, so comparing names answers nothing. When
interpolations became visible, exactly two new reads appeared, both that shape:
`integrations-platform-events.ts` builds a billing summary's `what` (and its Arabic twin) as a
template around `row.status`, beside the real `status: row.status` the rule already agrees with.

## What each rule newly sees

Every rule's raw output was dumped before and after, and compared record by record.

**From moving the skippers onto the lexer:**

- **Column coverage (SQL census).** 590 → 597 statements, nothing lost. The seven are SELECTs in
  `report-schedule-store.ts` (`saved_report_schedules` ×2, `saved_report_deliveries` ×2,
  `saved_report_runs`) and `report-declared-store.ts` (`declared_report_deliveries` ×2). Both files
  strip quotes with the regex `/"/g` earlier on, and the fold loop read that quote as opening a string
  and inverted every pairing after it. All seven columns exist; no finding.
- **Column bindings (type index).** 11 schema fields that had been invisible:
  `GbRtiFactsSchema` `address`, `gender`, `hoursWorked`, `nino`, `starterDeclaration`, `title`,
  `workplacePostcode`, and `NotificationSettingsSchema` `digest`, `emailFromName`, `emailReplyTo`,
  `quietHours`. Each schema carries a regex with a quote in it (`[A-Za-z\- .']` and `[^<>"@…]`), and
  `objectLiteralFields` lost every field after it. None is bound into a catalogued value-set column; no
  finding.
- **Value-set domains.** The symbol spans the `narrows` declarations are checked against got tighter:
  61 declarations' text changed, almost all shrinking, because `statementSpan` had run past a regex
  holding a quote (`escapeHtml` went from 15,542 characters to 208). No declaration's verdict changed.
- Record reads, refusal codes, unreachable stores, unreadable rows, entity-field aperture and the
  pack event facts: unchanged.

**From making interpolation code visible:**

- **Unreachable stores.** `UsageRecordsRefused` (`metering.ts`) is constructed inside a
  `console.error` template and had read as constructed only by its tests: test-only 25 → 24,
  reachable 565 → 566. It needed no declaration.
- **Unreadable rows.** `tenant-schema-leftovers.ts`' `surveyLeftoverTenantSchemas` loop calls
  `quoteIdent` inside the template it sends to Postgres; with that call visible its verdict moved from
  `projection` to `record_throwing`, which needs a declaration. It is declared `page_is_indivisible`:
  a schema is a leftover only if every table was read and found empty, a refused table name throws out
  of the loop, and the caller's catch counts that schema unreadable. Two other sites
  (`surveyTenantSchema`, `addedDefaultsImplicationOne`) gained `quoteIdent` as evidence with no
  verdict change. Declarations needing one: 45 → 46.
- **Entity-field aperture.** 169 → 179 rejected `.fields` reads (nine places), all rejected by the
  rule's own typing (`unresolved_binding` or `foreign_type`), none counted as a reader. One is a real
  manifest entity: `packages/ai-architect/src/diff-summary.ts` counts `e.fields.length` for each added
  entity, own fields only. The rule cannot see it for the same reason it could not outside a template:
  `e` is bound by `.map` over `diff.addedEntities`, which is not rooted at a manifest. Recorded below.
- **Record reads.** The two reads described above, kept out by the rule's own choice.
- Refusal codes, column coverage, bindings and value-set domains: unchanged.

Vacuity floors are unchanged, and no pin was raised: the unreadable-rows count is asserted as
"declarations equal the sites needing one", which moved by the one declaration added.

## Alternatives considered

- **Keep the local skippers and fix each one.**
  - **Why not:** a dozen copies of "where does a literal end" is the shape this directory has found
    wrong repeatedly; one cursor is the point.
- **Show interpolation code to `scanRecordReads` too, and declare the two reads.**
  - **Why not:** the declaration would assert that `what` is read from `status`, which is false; the
    rule's question does not apply to a rendered value.
- **Keep a separate SQL-aware splitter for SQL text.**
  - **Why not:** measured, no SQL use was affected, and a second lexer would be a second place for the
    rules to disagree.

## Consequences

- **Positive:** one lexer for the whole directory; seven SQL statements, eleven schema fields and one
  construction the rules had never seen; a construction, call or read written inside `${…}` is seen by
  every rule except the one that should not see it.
- **Negative:** a regex heuristic now runs inside SQL fragments handed to `matchBracket` and
  `splitTopLevel`. A SQL `/` after `(`, `,` or an operator would read as a regex; none exists today.

## Verification

- `@crossengin/testing`: 868 tests in 26 files (851 before), typecheck clean. The pre-commit hook runs
  these rules over the whole workspace.
- New tests: 10 lexer cases (`source-lexer.test.ts`) and 7 consumer cases (`lexer-consumers.test.ts`).
  Six of the seven consumer cases were run against the pre-change modules and fail there: a bracket
  past a nested template, a body brace past a regex holding a brace and a quote, a comma in a regex, an
  object literal's field after a regex holding a quote, a SQL template's end past a nested template,
  and a fold that must not break a template. The seventh guards the fold's newline rule.
- The census comparison above was produced by dumping every rule's scan output before the change,
  after moving the skippers, and after making interpolations visible, and diffing them record by
  record.
- No live Postgres check: nothing here touches SQL, auth or the request path.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| `diff-summary.ts` reports an added entity's field count from `e.fields` (own fields only, no trait fields). The entity-field-aperture rule cannot type `e` because it is bound over `diff.addedEntities` rather than a manifest. Count resolved fields, or say "declared fields"? | Maintainers | 2027-03-31 |
| `matchBracket` and `splitTopLevel` serve both TypeScript and SQL text with TypeScript's rules. A SQL `/` after `(` or `,` would read as a regex. | Platform | 2027-03-31 |
| `scanRecordReads` still blanks interpolations. A read inside `${…}` that is not a field's value (a bare `row.x` passed to a call inside a template) is not seen by it. | Platform | 2027-03-31 |

## References

- ADR-0660 (the shared lexer), ADR-0356 (regex literals in `stripComments`), ADR-0337 (strip
  comments and strings before believing a match), ADR-0373 (unreadable rows), ADR-0561 (leftover
  tenant schemas), ADR-0361 (field aperture).
