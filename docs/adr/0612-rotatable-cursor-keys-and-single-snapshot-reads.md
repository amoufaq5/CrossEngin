# ADR-0612: Rotatable cursor keys, and reads compared in one snapshot

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0346, ADR-0377, ADR-0407, ADR-0408, ADR-0442; CLAUDE.md register P2.12 and P2.17 |

## Context

Two register items, closed together because both are about a value that has to be read under the
right key or at the right moment.

**P2.12, the sealed cursor.** ADR-0346 sealed the entity-list keyset cursor with AES-256-GCM under a
per-tenant key derived from `CURSOR_ENCRYPTION_SECRET`. Three things were wrong with it:

- **No rotation path.** The envelope was a fixed `s1.` with no generation in it, and the key source
  held one generation. Changing the secret made every cursor in flight a 400 at the next page.
- **A sealed deployment still accepted a forged plaintext cursor.** `open()` treated anything without
  the `s1.` prefix as a legacy base64url keyset and passed it to the store. That was a rollout
  bridge. A plaintext cursor carries no binding, so a client could build one naming any position
  under any sort. Worse, the claim that an `s1.` reader would refuse a future `s2.` envelope was
  false: `s2.` does not start with `s1.`, so it would have been read as plaintext.
- **Generation 1 derived the same key as no generation.** `buildCursorKeySource` branched on
  `generation === undefined`: unset derived through the crypto default, set derived with the number.
  The default is 1, so "rotating to generation 1" changed nothing while looking like a rotation.

**P2.17, single-snapshot reads.** Nothing in the workspace could open a snapshot. A bare `BEGIN` is
READ COMMITTED, so every statement takes its own snapshot and one transaction is not one moment.
ADR-0408 measured three readers that compare two reads against each other:

- the access-review replayer, which reads a campaign, its items and its decisions as three separate
  transactions and then compares each child against the campaign record;
- the Article 12(3) deadline audit, which reads the waiting requests, the late completions and the
  late refusals as three transactions, so a request answered between the reads arrived in two pages
  (ADR-0408 de-duplicated it in the reconciler);
- the workflow replayer, which compares the log against its projections by equality. A later batch
  had already put this read under one snapshot with its own `SET TRANSACTION` as the transaction's
  first statement.

ADR-0408 also measured the blocker it named: `SET TRANSACTION ISOLATION LEVEL …` after any statement
raises `25001`, and every tenant-scoped body starts with `set_config`. Setting the level on the
`BEGIN` itself composes with a following `set_config`. It measured one cost: an open snapshot pins
the vacuum horizon (18,001 dead tuples held against a concurrent delete and vacuum).

## Decision

### Cursor keys rotate, and plaintext is refused

- **The envelope names its generation.** Every cursor is sealed as `s2.<generation>.<body>`. The
  generation is also inside the AAD (`["crossengin.cursor.v2", generation, tenant, entity, sort]`),
  so rewriting the tag cannot open a cursor under a key it was not sealed for, even where two
  generations derive one key. `s1.` cursors are still opened, as generation 1, because that is the
  key they were sealed under. Any other `s<digits>.` tag is refused, never read as plaintext: a
  plaintext keyset is base64url and cannot contain `.`.
- **A key ring.** The sealer takes a `CursorKeyRing` (`current` plus `keyFor(tenant, generation)`,
  which answers `null` for a generation it does not hold). The deployment builds it from four
  environment variables:
  - `CURSOR_ENCRYPTION_SECRET` seals under `CURSOR_ENCRYPTION_GENERATION` (default 1).
  - `CURSOR_ENCRYPTION_SECRET_PREVIOUS` is held as `generation − 1`.
  - `CURSOR_ENCRYPTION_PREVIOUS_UNTIL` bounds that window. It is required whenever the previous
    secret is set, must be an ISO-8601 instant with an offset, and may be at most seven days after
    boot. The ring re-reads the clock on every open, so the window closes in a running process.
- **Six boot refusals**, each naming variables and never a value: a previous secret with no current
  one, a previous secret beside generation 1 (there is no generation 0 to hold it as), a previous
  secret with no window, an unreadable window, a window over seven days, and a malformed generation.
  A window already closed at boot, a window with no previous secret, and
  `--accept-plaintext-cursors` on an unsealed deployment are warnings: the setting is inert.
- **Generation 1 is one derivation.** `buildCursorKeySource` always passes a number, resolved once
  (`generation ?? DEFAULT_KEY_GENERATION`), so unset is generation 1 by definition, and the ring
  refuses a previous secret that would share generation 1 with the current one.
- **Plaintext is refused by default.** A sealing deployment answers an unsealed cursor
  **400 `cursor_plaintext_refused`**. `--accept-plaintext-cursors` keeps the ADR-0346 bridge open for
  a rollout that turns sealing on. The default is refuse because the bridge is only needed by walks
  started before the secret was first set, and the shipped compose has set it since ADR-0377; what
  the bridge buys after that is a cursor a client can forge.
- **Three refusal reasons.** `not_for_this_request` still covers everything GCM decides (it cannot
  tell a tampered cursor from a wrong tenant, entity, sort or relabelled tag). The two new reasons
  are decided from the envelope before any cryptography: `key_generation_not_held`
  (**400 `cursor_key_retired`**) and `plaintext_not_accepted`. Both new codes are in the English
  and Arabic refusal catalogs.
- **Boot line.** `[cursor] cursor key ring: sealing under generation N; …; legacy plaintext cursors
  are refused (cursor_plaintext_refused); …`, naming the previous generation and its window when
  one is held.

### One snapshot for reads that are compared

- **`PgConnection.transaction(fn, options?)`.** `options.mode` is `read_write` (a bare `BEGIN`, the
  default) or `snapshot_read_only`, which opens
  `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`. The level rides on the `BEGIN`, so
  a following `set_config` is the snapshot's first statement. `READ ONLY` makes `40001` unreachable
  (a serialization failure needs a write) and makes a write inside the body a `25006` refusal. The
  option is optional and trailing, so every fake still satisfies the interface. `SNAPSHOT_READ_ONLY`
  is the one spelling of it, and `PG_TRANSACTION_BEGIN` is a total map over the two modes.
- **Access-review replayer.** `replayCampaign` runs its four statements (campaign, items, decisions,
  the campaign-mismatch query) inside `withTenantSnapshot`: tenant context first, then the reads,
  each still carrying its `tenant_id` predicate. Each store gains a `*Within(tx, …)` read, and the
  original methods delegate to it, so their behaviour is unchanged. `AccessReviewReplayerStores`
  gains a required `conn`.
- **Deadline audit.** `PostgresDeletionRequestStore.deadlineAuditReads` reads the three pages in one
  snapshot under `app.platform_audit`, and `auditDeadlines` uses it. ADR-0408's de-duplication stays
  as a backstop for a connection that runs the body as a plain transaction.
- **Workflow replayer.** `verifyInstance` uses the shared option instead of its own
  `SET TRANSACTION` statement, and `SNAPSHOT_SQL` is deleted. The change is two lines in one method,
  because workflow stores are being changed in parallel elsewhere.
- **The vacuum horizon.** Each snapshot body here reads a bounded set: one campaign graph, three
  pages of at most 500 rows, one instance's log and projections. That keeps the horizon a snapshot
  pins short. The option's documentation says it is not for an unbounded walk.

## Alternatives considered

- **Trial decryption instead of a generation tag:** try the current key, then the previous one.
  - **Pros:** no envelope change.
  - **Cons:** a failed open costs two GCM operations, and a refusal cannot say whether the cursor was
    tampered with or merely retired.
  - **Why not:** the tag lets the sealer pick the key, and lets `cursor_key_retired` be a fact.
- **Keep accepting plaintext by default.**
  - **Pros:** no upgrade impact at all.
  - **Cons:** a sealing deployment keeps serving a cursor that carries no binding, which is the
    forging path P2.12 names.
  - **Why not:** the bridge has served its rollout; a flag keeps it for anyone mid-rollout.
- **No end to the previous key's window** (hold it until an operator removes the variable).
  - **Why not:** the task asked for a bounded window, and "until someone remembers" is not a bound.
- **A required `snapshot` method on `PgConnection`** rather than an option.
  - **Why not:** ADR-0408 counted 138 test files declaring a `transaction:` member; a required fifth
    method is unshippable, while an optional trailing parameter is free.
- **`SET TRANSACTION` as each body's first statement** (the workflow replayer's previous spelling).
  - **Why not:** it cannot follow the `set_config` a tenant-scoped body opens with (`25001`).

## Consequences

- **Positive:**
  - A cursor secret can be rotated without breaking walks in flight, for up to seven days.
  - A sealed deployment no longer opens a hand-built cursor.
  - Generation 1 means one key.
  - The three compared reads describe one moment of the table, as the confined role.
- **Negative:**
  - **Upgrade impact:** on a sealing deployment an unsealed cursor is now a 400 (documented in
    `deploy/README.md`, *Upgrading to rotatable cursor keys*).
  - Each snapshot body holds the vacuum horizon for its duration.
  - A fake that ignores the option runs the body as a plain transaction, so a unit test cannot
    observe snapshot semantics. The fakes in the three packages now record the option, so a test can
    assert it was asked for.

## Verification

Tests, each package's full suite plus `tsc -p tsconfig.typecheck.json --noEmit`:

| Package | Tests |
|---|---|
| kernel-pg | 951 |
| access-reviews-runtime-pg | 203 |
| tenant-lifecycle-pg | 612 |
| workflow-runtime-pg | 688 |
| operate-runtime | 2,484 |
| testing | 840 |
| operate-web | 5,222 |
| operate-server | 8,774, with one design-runner timing test failing under load that passes alone (22 of 22) |

Live, on PostgreSQL 16 in compose order (owner applies the catalog, `app-role.sql`,
`eraser-role.sql`, `document-indexes`), with the API as `crossengin_app`
(`superuser=f bypassrls=f`) on the shipped compose command, `--store pg`:

- **Rotation.** Generation 1 sealed page 1 of five accounts (`s2.1.…`); page 2 answered 200. The API
  was restarted with a new secret, the old one as previous, generation 2 and a window 90 seconds
  ahead.
  - The generation-1 cursor answered 200 and returned an `s2.2.` cursor, and the walk finished on the
    new cursor (`nextCursor: null`).
  - An ADR-0346 `s1.` cursor, sealed by hand under the old secret's generation-1 key, also opened.
  - After the window closed, with no restart, the generation-1 and `s1.` cursors answered
    **400 `cursor_key_retired`**, and the generation-2 cursor still answered 200.
- **Plaintext.** A real plaintext cursor from an unsealed boot, and a hand-forged one, both answered
  **400 `cursor_plaintext_refused`** on a sealed boot. With `--accept-plaintext-cursors` the real one
  answered 200 and returned a sealed cursor. The boot line said which stance was in force.
- **Boot refusals.** `previous_without_rotation`, `previous_until_absent` and
  `previous_until_too_far` each stopped the boot. The secret appeared 0 times in each log.
- **Snapshot, as the non-owner.** Two overdue deletion requests were seeded. In a transaction that
  read the waiting set, a concurrent committed rejection of one request, then the late-refusal set:
  - a plain transaction showed the request in **both** sets (`read committed`);
  - with the snapshot option, the second request rejected the same way appeared only in the waiting
    set, the moment the snapshot took (`repeatable read`, `inBoth: []`);
  - a write inside the snapshot was refused `25006`.
- **The real call sites.** `deadlineAuditReads` read both requests as the confined role through
  `app.platform_audit`. `operate-server replay --tenant … --subsystem access_reviews` examined the
  seeded campaign for its tenant and 0 for another tenant. The server log showed
  `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` for each.

The cluster was deleted afterwards.

## Open questions

- The window is per boot instant plus at most seven days; a deployment restarted repeatedly could
  keep moving the end forward by editing it. That is an operator choice, not a bound the code can
  hold without storing the window.
- The AI tenant pseudonym (ADR-0456) is keyed by the current secret only, so a rotation still gives
  every tenant a new identity at the vendor; the previous secret does not soften that.
- `CURSOR_REFUSALS` now has codes the OpenAPI document does not list per operation, like the
  existing `cursor_not_for_this_request`.
- Other readers that compare two reads may want the snapshot option; this increment covered the
  three ADR-0408 named. The access-review stores' non-snapshot methods still open their own
  transactions, which is right for their single-read callers.
