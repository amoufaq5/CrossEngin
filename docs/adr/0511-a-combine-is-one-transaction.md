# ADR-0511: A combine is one transaction

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-15 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0422, ADR-0428, ADR-0502, ADR-0508, ADR-0510 |

## Context

ADR-0510's combine route records several hand-recorded payments against one bank line. It writes one
payment at a time, as the person, through the gateway's own handlers (ADR-0502's dispatcher), so every
guard, the write mask, the audit trail and the cash-placement effect apply. Each handler runs its own
guard → write → effect sequence in its own transaction (`writeTxn` → `store.withTransaction`). So a
combine of three payments committed three times.

Everything checkable was checked before the first write, so a refusal on those grounds wrote nothing.
But the guards decide again as each payment is written. If someone else recorded part of the line in
between, the guard refused a later payment and the earlier ones stood, reported with a 207. The same
held for a write that failed outright. ADR-0510 recorded this as its open question 1, and the cost is
sharper than "partly recorded": a completed payment's link cannot be changed or cleared
(`fillableWhileLocked`, ADR-0507), and linking it posted a `-BANK` entry moving its cash to the bank
account's ledger account (ADR-0508). A half-recorded combine left those entries and links in place,
and the only undo was refunding the payment.

The obstacle was that a route cannot hand one transaction to several handler calls. The handlers take
an `EntityStore`, not a connection, and `writeTxn` always opens a fresh transaction.

## Decision

1. **A unit of work at the entity-store layer** (`operate-runtime/src/unit-of-work.ts`).
   `withEntityUnitOfWork(store)` wraps a transactional store. While `unit.run(tenantId, fn)` is
   running, every operation the wrapped store is asked for that tenant joins **one** transaction the
   unit opened: the handlers' `withTransaction`, and also their plain reads and row locks. The unit
   commits when `fn` resolves and rolls back when it throws. The handlers keep their own code and
   checks; they stop committing separately.
2. **Reads join too.** A handler reads the record it is about to change before its own transaction
   opens. Inside a unit that read must see the unit's earlier writes, and it must not borrow a second
   pooled connection while the unit holds one. That second connection is ADR-0422's measured deadlock.
3. **Joining is not nesting, so a joined write that throws poisons the unit.** There is no savepoint
   per handler. A handler whose transaction body throws would have rolled back its own writes; inside a
   unit the only way to undo them is to undo the unit. So the unit rolls back (`EntityUnitAborted`)
   even if `fn` swallowed the error and returned. `writeTxn` turns a thrown write into a 500 answer
   and carries on, so without this a failed write could commit whatever it had written before failing.
   A handler that *answers* a refusal without throwing wrote nothing and does not poison; the caller
   decides what that refusal means.
4. **Settings are read once, before the transaction.** `CompiledOperateServer.atomically` opens the
   tenant's settings scope (ADR-0422's `settings-snapshot.ts`) around the unit, and
   `transactionSettingsScope.run` now reuses a snapshot already held for the same tenant. Without the
   reuse, every write inside the unit would read settings again on a second connection.
5. **The unit is innermost.** It wraps `options.store` before the list-value, decimal and datetime
   decorators, so every decorator reads through it.
6. **The dispatcher carries it.** `OperationDispatcher.atomically` is the compiled server's unit, or
   `null` when the store cannot open a transaction. A per-tenant gateway gets its own, over its own
   store.
7. **The combine route runs its writes in one unit.** Any refusal throws inside the unit, which rolls
   back the payments written before it. The answer is that payment's own status and code, with
   `paymentId` and a detail ending "nothing in this combine was recorded". There is no 207 any more. A
   store with no unit is refused 503 `bank_statements_unavailable` rather than written piecemeal; every
   shipped store has one.
8. **The console** shows a refused combine as an error naming the payment, with the catalog's remedy,
   and no longer says "what was recorded stands".

## Alternatives considered

- **Unlink on failure (compensation).** Refused: a completed payment's link cannot be cleared, and the
  `-BANK` entry cannot be un-posted short of a refund. A compensation that cannot run is not one.
- **Hand the route a `PgConnection` and call the handlers with a transaction-bound context.** Refused:
  `operate-runtime` must not know about Postgres, and the route dispatches through the decorated
  handlers (autonomy, tenant status, residency gates), which build their own context.
- **A savepoint per joined handler.** Would let a caller keep the earlier writes after a later
  refusal, which is the behaviour this ADR removes. It would also need a savepoint primitive on every
  store, including the in-memory one. Not needed while the only caller wants all-or-nothing.
- **Write all the links in one SQL statement.** Refused: it would bypass the guards, the write mask,
  the audit rows and the cash-placement effect.

## Consequences

1. A combine records every payment or none. A guard refusal or a write fault on any payment leaves the
   line, the links, the `-BANK` entries and the audit trail as they were.
2. The unit holds the line's row lock (taken `exclusive` by the first write's guard) until it commits.
   A concurrent link or combine on that line waits and then decides against what was committed. A write
   that commits *before* the lock is taken (during the combine's checks) is seen by the guard, which
   refuses whichever payment no longer fits, and the unit undoes the earlier ones. Either way a race
   ends in one whole combine or one refusal, never a part of one.
3. The audit rows of a rolled-back combine roll back with it (ADR-0428 writes them in the write's own
   transaction). The refusal itself is answered, not recorded, as before.
4. Sequence numbers allocated inside a unit are still allocated outside its transaction (ADR-0421), so
   a rolled-back combine can burn one, as any refused create can. A link or share takes none today.
5. Nothing else uses the unit yet. ADR-0509's spread and ADR-0505's split are still written piecemeal.

## Verification

Unit tests (`unit-of-work.test.ts`, 8): no unit over a non-transactional store; writes through
separate handler-style transactions commit together and a plain read inside the unit sees them; a
throw rolls everything back; a joined write that throws poisons the unit even when the callback
swallows it; a nested unit for the same tenant joins and another tenant's is refused; another tenant's
operations are not joined; and outside a unit the store behaves as before. The settings scope reads
once for nested scopes.

Route tests (`bank-statement-routes.test.ts`): another payment recorded on the line while the first
payment is written makes the guard refuse the second (422 `bank_line_overallocated`, `paymentId`) and
neither payment is linked; a write that throws on the second payment answers 500 `write_failed` naming
it, links nothing, and the same request records both once the fault is gone. With the unit bypassed
both tests fail.

Live on PG 16 with the shipped compose, the API connecting as `crossengin_app`, `--store pg`:

- **A write fault.** Two completed payments, 300.00 and 200.00, and a 500.00 line on a bank account
  with its own ledger account. A trigger made the second payment's update raise inside the database.
  The combine answered **500 `write_failed`** naming the second payment, with "nothing in this combine
  was recorded". Afterwards neither payment named the line, the first payment had no `-BANK` entry,
  the bank account's ledger account was 0, and `meta.audit_log` held as many rows as before. With the
  trigger dropped, the same request answered 201: both payments named the line, two `-BANK` entries
  moved 300.00 and 200.00 into the bank's account, and its balance was 500.00.
- **The chain.** The rolled-back combine added one small chain entry and no audit row. A combine
  refused before any write, and a plain candidates read, each add exactly the same, so it is the
  request's own record and nothing from the unit survives.
- **A race.** Eight times, a combine of a 300.00 and a 200.00 draft and a link of a 100.00 draft were
  sent at once to a fresh 500.00 line. All eight times the link committed while the combine was still
  checking, the combine's second payment was refused by the guard (422 `bank_line_overallocated`,
  naming it), and the first payment was rolled back: the line held only the 100.00. Under ADR-0510 the
  same race left the first payment linked and answered 207.
- **The console.** With the same fault on the second of two drafts (120.00 and 80.00), *Record all 2*
  on `/bank` showed "payment PAY-2026-00105 was refused: the write could not be completed — nothing in
  this combine was recorded." with the catalog's remedy, the line stayed unmatched, and neither payment
  named it.

## Open questions

1. ~~ADR-0509's spread and ADR-0505's split match still commit per write.~~ **Closed by ADR-0512.**
   Only the statement import still answers a 207, by design: it is idempotent per line.
2. A unit is all-or-nothing. A caller wanting "keep what succeeded" would need savepoints.
3. A unit cannot span two tenants, and refuses to.
4. `--store pg-columns` is not verified live.
