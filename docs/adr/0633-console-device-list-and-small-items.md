# ADR-0633: The console lists a person's phones, and four small items close

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0624, ADR-0617, ADR-0620, ADR-0598, ADR-0496, ADR-0422, ADR-0500, ADR-0579 |

## Context

Five small questions were left open by three earlier increments.

1. **The console had no device list** (ADR-0624). A phone app could register its push token
   through `/v1/account/devices`, and the server could list and remove a person's tokens, but no
   page showed them. A person who lost a phone had no way in the console to stop it receiving their
   notices.
2. **A record question that names too many ids was refused under the wrong reason** (ADR-0624).
   The list grammar refuses `id[in]` past 200 values as `too_many_values`; the record-question
   translator (ADR-0496) mapped every list refusal it did not name to `filter_not_served`, which
   tells the person the field cannot be filtered at all.
3. **A push token moving to another person told nobody** (ADR-0624). When a second person in the
   tenant registers a token someone else holds (a phone handed on), the token moves to them, which
   is the direction that discloses nothing to the previous holder. But the previous holder's phone
   then silently stops receiving their notices, and if the move was not expected (someone signed in
   on a phone that was not theirs to sign in on), nobody would know.
4. **The payroll sign-in lookup read on a second pooled connection** (ADR-0617). When a payroll
   profile names a `user_id`, a write guard checks it is the employee's own sign-in. The guard runs
   inside the profile write's transaction and read `meta.users` and the membership on the pool, so
   it took a second connection while the write held the first. That is ADR-0422's deadlock shape:
   with the pool exhausted, the read waits for a connection only the write can free.
5. **A time of day with more than six fractional digits was unreadable on the document store**
   (ADR-0620). The report pushdown's guarded cast accepted at most six fraction digits, so such a
   value read as "not a time" in grouping on `--store pg`, while `TIME` on `--store pg-columns`
   stores microseconds and rounds. The two stores answered the same value differently.

## Decision

1. **Account → Phones lists the person's registered devices and removes one by id.** A new panel on
   `/account` (shown only to a person, and hidden when the device routes are not mounted) lists
   provider, label, the token's last characters and when it was last refreshed. Removal sends the
   row's id, because a listing never shows the whole token: `POST /v1/account/devices/remove` now
   takes `{id}` or the existing `{provider, token}`, and refuses both together (400). Removal by id
   is scoped to the caller's own rows; another person's id answers "absent". English and Arabic
   strings.
2. **`filter_too_many_values` is its own reason.** `RECORD_QUERY_UNSERVED_REFUSAL` is a total map
   from the list grammar's `UnservedListReason` to the translator's refusal, so a new list reason is
   a compile error until it is mapped. The refusal has an entry in both refusal catalogs, so the
   refusal-codes workspace rule stays green. It is not reachable today: the translator does not
   offer `id` to the model, so an `id[in]` the model writes is refused earlier as
   `filter_not_served`. It is mapped now so that offering `id` later cannot fall back to the wrong
   reason.
3. **The previous holder is told, in the move's own transaction.** The device store learns who held
   the token before it updates the row (insert `ON CONFLICT DO NOTHING`, then `SELECT … FOR UPDATE`,
   then `UPDATE`, because a single upsert cannot say whose row it replaced), and hands a takeover
   hook the transaction the move happened in. The server records one in-app notice,
   `automation.device_token_moved`, to the previous holder: category `security_alert` (so it cannot
   be opted out of), priority high, naming the provider and the token's last six characters, never
   the new holder, and linking to `/account`. If the notice cannot be recorded the move rolls back
   and the registration is a 503, so a token never moves without the notice. The caller is still
   answered `refreshed`, as before, so the registering person learns nothing about the previous one.
4. **The lookup reads on the write's own connection.** `AmbientTransactions.joining(conn)` is a
   connection that, inside an ambient transaction, runs each statement (and each `transaction` body)
   on that transaction's connection inside a savepoint, and outside one is `conn` itself. The
   payroll sign-in store is built over it. A failed read rolls back to its savepoint, so the write's
   transaction stays as healthy as a failed read on another connection would have left it, and the
   refusals (`payroll_user_unknown`, `payroll_user_not_employee`, `payroll_user_unverifiable`) are
   unchanged. No other payroll code changed.
5. **Accept up to six digits, truncate beyond them on both stores, refuse a literal that loses a
   non-zero digit.** The wire form of a time is microseconds (`TIME_WIRE_FRACTION_DIGITS = 6`, which
   is what `TIME` stores). `toTimeWire` truncates, the document store's guarded cast now accepts any
   number of fraction digits and truncates to six before casting (a plain `::time` would round
   `10:00:00.9999999` to `10:00:01`), so both stores read a stored value the same way. A client
   literal whose seventh or later digit is non-zero is refused at validation as a `precision` error
   naming the six-digit limit, because silently dropping digits a person typed would change their
   value. Trailing zeros past six digits are accepted. The published response pattern and the
   request schema say so.

## Alternatives considered

- **Refuse every time with more than six digits, stored or not.**
  - **Pros:** one rule.
  - **Cons:** a value already stored by an older binary on the document store would become
    unreadable to grouping, which is the defect.
  - **Why not:** reading must be total over what was stored; refusing is right only for new input.
- **Round instead of truncating.**
  - **Pros:** matches what `TIME` does on input.
  - **Cons:** rounding can carry into the second (`.9999995` → next second), so a grouping key would
    move to a different second than the value displayed.
  - **Why not:** truncation never changes a digit that is kept, and both stores can do it.
- **Read the sign-in before the profile write's transaction opens** (ADR-0422's settings-scope
  precedent).
  - **Pros:** no savepoints.
  - **Cons:** the guard is one of several the write runs; reading before the transaction would mean
    the guard decides from a read the write does not hold, and a membership revoked in between would
    be missed.
  - **Why not:** joining the write's transaction keeps the read and the write in one transaction at
    the cost of two extra statements per read.
- **Tell the new holder that the token was someone else's.**
  - **Why not:** that discloses another person's device to whoever signed in on it.
- **Send the device-moved notice by email too.**
  - **Why not:** the notice is recorded with `recordWithin`, which plans no copies on a transaction
    it does not own. In-app reaches the previous holder on every other device they use.

## Consequences

- **Positive:** a person can see and remove their phones; a token moving to someone else is never
  silent; the payroll profile write cannot stall on its own pool; a time value reads the same on
  both stores.
- **Negative:** a registration that moves a token now fails with 503 if the notification store
  cannot record the notice, where it used to succeed. Each joined read adds a `SAVEPOINT` and a
  `RELEASE`. A client sending a time with a non-zero seventh digit, which was accepted and rounded on
  `--store pg-columns`, is now refused 422.
- **Neutral:** the `filter_too_many_values` refusal has no producer until `id` is offered to the
  translator.
- **Reversibility:** each part is local and can be reverted on its own; nothing was migrated.

## Implementation notes

- `packages/operate-runtime/src/datetime.ts`: `TIME_WIRE_FRACTION_DIGITS`, `toTimeWire` truncation,
  `timeSubmicrosecondExceeded`. `validation.ts`: `checkTime` returns a `precision` error.
  `openapi-schema.ts`: response pattern `(\.\d{1,6})?`, request description.
- `packages/operate-runtime-pg/src/aggregate-sql.ts`: the guarded cast is
  `CASE WHEN btrim(x) ~ pattern THEN (regexp_replace(btrim(x), '(\.[0-9]{6})[0-9]+$', '\1'))::time::text END`.
- `packages/operate-runtime/src/record-query.ts`: `filter_too_many_values`,
  `RECORD_QUERY_UNSERVED_REFUSAL`. Catalog entries in `apps/operate-web/lib/refusal-catalog.ts` and
  `refusal-catalog-ar.ts`.
- `apps/operate-server/src/device-token-store.ts`: `register(…, onTakenOver?)`, `removeById`,
  `DeviceTokenMove`, `DeviceTokenTakeoverHook`. `device-token-routes.ts`: required `onTakenOver`
  (null means no notice), removal by id. `automation-notices.ts`: `buildDeviceTokenMovedDispatch`
  and its parser; `builtin-notice-content.ts`: the Arabic text; `notification-channel-survey.ts`:
  the `device_token_moved` producer, mounted with the device routes.
- `apps/operate-server/src/ambient-transaction.ts`: `joining(conn)`; `node.ts` builds the payroll
  sign-in store over it.
- `apps/operate-web/components/PhoneDevicesPanel.tsx`, `lib/phone-devices.ts`, strings in
  `lib/i18n/messages/{en,ar}/phoneDevices.ts`.

### Verified

- Tests: `operate-runtime` 2,573, `operate-runtime-pg` 1,031, `testing` 840 (the refusal-codes rule
  green), `operate-web` 5,710, `operate-server` 9,227 (321 files);
  typecheck clean for all five.
- Live on PG 16 with the API connecting as `crossengin_app` (confined, owning nothing) on
  `--store pg`, with the shipped compose command, `NOTIFICATION_PUSH_PROVIDER=expo`:
  - Item 3: Alice registers a token (`registered`), refreshes it (`refreshed`, no notice); Bob
    registers the same token (`refreshed`). Alice's device list is empty and Bob's holds it. Exactly
    one dispatch row is recorded, `automation.device_token_moved`, `security_alert`, high, to Alice,
    with the token's last six characters, and Alice's inbox shows the English notice linking to
    `/account`; Bob's inbox has none. Alice removing Bob's device by id answers `absent`; Bob
    removing it by id answers `removed`; sending an id and a token together is 400. Audit rows name
    the provider only.
  - Item 4, with `--pg-pool-max 1` and statement logging for `crossengin_app`: an unknown user is
    422 `payroll_user_unknown` in 0.05 s, Bob (not the employee) is 422 `payroll_user_not_employee`,
    Alice is 201 in 0.06 s, and the log shows the `meta.users` and membership reads on the write's
    own backend inside `SAVEPOINT ce_join_N`. With the change reverted (the store over the pool) the
    same request stalled 30 s and answered 503 `payroll_user_unverifiable`. The change was restored,
    rebuilt and the unknown-user arm re-run: 422 in 0.05 s.
  - Item 5 by SQL: the guarded cast reads `10:00:00.1234569` as `10:00:00.123456` and
    `10:00:00.9999999` as `10:00:00.999999`, matching `toTimeWire`, where a plain cast rounds to
    `.123457` and `10:00:01`; `noon` and `25:00` read as no time.
- The console panel was typechecked, built and unit-tested; it was not opened in a browser.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should the device-moved notice also go by email, which needs the copies to be planned in the move's transaction? | Maintainers | 2027-03-31 |
| Should the translator offer `id` to the model, making `filter_too_many_values` reachable? | Maintainers | 2027-03-31 |
| A token removed twice concurrently with a registration makes the store throw rather than answer; is a retry at the route worth it? | Maintainers | 2027-03-31 |
| No shipped pack declares a `time` field, so item 5 was verified by SQL and unit tests and not over HTTP. | Maintainers | 2027-03-31 |
| Should other write guards that read mid-write (any `PostgresUserStore` built over the pool inside a guard) move to `joining` too? | Maintainers | 2027-03-31 |

## References

- ADR-0624 (phone push tokens), ADR-0617 (payroll profiles), ADR-0620 (report pushdown), ADR-0496
  (record questions), ADR-0422 (the second-connection deadlock), ADR-0500 (automation notices).
