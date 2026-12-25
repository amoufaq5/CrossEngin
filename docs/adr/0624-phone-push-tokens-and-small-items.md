# ADR-0624: A phone app registers its push token, and five small items close

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0579, ADR-0599, ADR-0605, ADR-0609, ADR-0612, ADR-0373, ADR-0389, ADR-0598 |

## Context

Five open questions from earlier records, one of them a missing piece and four small corrections.

1. **No table held a phone app's push token (ADR-0605).** APNs, Expo and FCM each had a client, and
   each sends to one device token. The drain addresses a person, and nothing stored which tokens a
   person's phone apps had, so a native push provider registered and reached nobody. The boot log said
   so, and the settings page did not offer push for it.
2. **A dead number reached only by voice was called again on every notice (ADR-0605).** The bounce
   webhook read Twilio Voice's call status but not Vonage Voice's call events, so a deployment calling
   through Vonage never suppressed a number Vonage said does not exist.
3. **The bank statement list read every statement at once (ADR-0599).** An account with years of
   daily statements hit the route's read ceiling and was refused. `?id[in]=` took any number of ids,
   which is a query whose cost the caller chooses. And a statement imported from CAMT did not record
   whether its opening balance came from `OPBD` (dated on the statement's own first day) or `PRCD`
   (dated on the previous statement's closing date), so the continuity check had to treat a one-day
   difference as the same chain either way.
4. **A reconciliation guard's refusal named the wrong cause (ADR-0609).** The guard on a planned CHECK
   refused with "the declaration is a narrowing, not a widening". The planner never plans a narrowing:
   it plans a CHECK because Postgres proved the live constraints imply it, because the table was
   empty, or (since ADR-0609) because every column the CHECK names is one the plan adds. Under the
   third, a violation means the catalog declares a default its own CHECK refuses, which no re-plan
   cures, and the message sent an operator to look for a narrowing that was not there.
5. **The API description did not say which codes a list's 400 carries (ADR-0612).** The list 400 was
   one shared response with no enum, so a client could not switch on `cursor_key_retired` or
   `cursor_plaintext_refused` from the document.

## Decision

**Phone push tokens.** `meta.notification_device_tokens` (183rd table) holds one row per device token
a signed-in app registered: tenant, person (`ON DELETE CASCADE` with the user), provider (`apns`,
`expo` or `fcm`), the token, an optional label, and timestamps. A token is unique per tenant and
provider. The table carries `tenant_id` and the tenant isolation policy, so the Article 17 erasure
empties it with the company and the eraser's grants are derived from the catalog as before.

- **Routes** (mounted with `--preference-routes`, on the preferences grant): `GET /v1/account/devices`
  lists the caller's devices by the last six characters of each token; `PUT /v1/account/devices`
  `{provider, token, label?}` registers one; `POST /v1/account/devices/remove` removes one;
  `POST /v1/account/devices/test` sends the provider's fixed notice to every device, at most once per
  30 seconds. The subject is the credential; a body naming a subject is refused, and a credential that
  names no person is `403 not_a_person`. A token must have its own provider's shape
  (`400 device_token_invalid`) and must be for the provider this deployment sends push through
  (`409 push_provider_not_served`), because a token for another would be a row nothing reads.
  Registering is recorded in the audit trail before it is written and refused (503) if it cannot be;
  the row names the provider and never the token. Removing works whatever is configured, so an app can
  always sign out. Registering a token another person in the tenant holds moves it to the caller: a
  phone follows whoever signed in on it last. A person keeps at most ten tokens.
- **Delivery.** When a Postgres store is present, the native client on `push_mobile` is wrapped in
  `NativePushChannelSender`, which fans out to the person's tokens for that provider. Delivered if any
  device took it; a token the provider reports gone (APNs `Unregistered`, Expo `DeviceNotRegistered`,
  FCM `UNREGISTERED`/`NOT_FOUND`, all classified `bounced_hard` by the clients) is deleted; nothing
  delivered and something retryable is retried; otherwise `dropped`, never `bounced_hard`, because the
  address is a person and an uninstalled app must not plan a suppression against them. APNs
  `BadDeviceToken` deletes nothing: it is what every device answers when the environment setting is
  wrong. The recipient resolver marks a person push-reachable when they hold a token for the
  provider, `deliverableChannels` counts `push_mobile` for the wrapped sender, and a `[push]` boot line
  names the provider.

**Vonage Voice call events.** `vonage_voice` is a ninth bounce source. A JSON call event for an
outbound call whose status is `failed` or `rejected` and whose `detail` is `invalid_number` or
`number_out_of_service` suppresses the `to` number for `voice_call` as a hard bounce. Busy, unanswered,
timed-out, completed and `restricted`/`cannot_route` (our own routing) suppress nothing. The boot notes
when `VONAGE_VOICE_EVENT_URL` is unset.

**Bank statements.**
- `GET /v1/bank-statements/statements` pages: `?limit=` (1..200, default 50) and `?cursor=` from the
  previous `page.nextCursor`. `erp-core` gains a `bank_statement_balance.list` view (closing date,
  then opening date, newest first), which is what gives the list a sort and a sealed cursor. A page's
  oldest statement is chained to the statement after the page, read as a one-row second call, so its
  continuity is what it would be in one long list rather than `first`.
- `?id[in]=` names at most 200 ids (`MAX_ID_IN_VALUES`); past that the list is
  `400 id_in_too_many_values`, before anything is read.
- `BankStatementBalance.opening_balance_basis` (`opening_day` | `previous_closing`) records which CAMT
  balance the opening came from. Where it is recorded the continuity check judges it exactly: a
  `previous_closing` opening dated after the previous statement's closing date leaves that date
  uncovered. MT940 records nothing, because banks fill `:60F:`'s date both ways; an unrecorded basis
  keeps the one-day tolerance. An import against a design that does not declare the field records the
  statement without it.

**Guard refusals.** The planner passes which gate let a CHECK through, and the guard's message says
what a violation means under that gate (`CONSTRAINT_GUARD_REFUSAL`, a total map over
`CONSTRAINT_PLAN_GATES`). No message says "narrowing" any more.

**List 400s in the API description.** `LIST_QUERY_REFUSAL_CODES` groups every code the list arm
answers with 400, read off the handler's own maps. The list 400 references a `ListQueryRefusal`
component whose `error` is an enum of those codes; where cursors are sealed it is
`ListQueryRefusalSealedCursors`, which adds the three cursor codes.

**Found in passing.** On the shipped compose (`--report-builder` and `--report-schedules`)
`GET /v1/meta/openapi` answered 500 `openapi_declared_refusal_conflict`: ADR-0598 changed the report
builder's `report_not_found` sentence and the schedule routes kept the old one. The schedule routes use
the builder's sentence now, and the route-refusal agreement test reads both routes' declarations.

## Alternatives considered

- **Store push tokens in the Web Push subscription table.**
  - **Pros:** one table.
  - **Cons:** a browser subscription carries an endpoint and two keys; a device token carries one
    string and a provider. One table would hold rows nothing reads under either provider.
  - **Why not:** two shapes, two tables, one fan-out rule.
- **Delete a token on every terminal answer.**
  - **Cons:** APNs answers `BadDeviceToken` for every device when the deployment points sandbox tokens
    at production; deleting on it empties the table over one setting.
  - **Why not:** only the answer that means "this app is gone" deletes.
- **Read MT940's `:60F:` date as `previous_closing`.**
  - **Cons:** banks date it both ways and the field does not say which; reading it one way reports a
    gap every day for the other.
  - **Why not:** unrecorded keeps the old tolerance.
- **Page the statement list by offset.**
  - **Cons:** an offset moves when a statement is imported between two pages.
  - **Why not:** the entity list's sealed keyset cursor already exists.

## Consequences

- **Positive:** a phone app can be reached; a gone app's token is removed; a dead voice number stops
  being called; long statement histories list; the API description names a list's refusals.
- **Negative:** a token is a capability, and anyone who learns another person's token in the same
  tenant can register it and receive that phone's pushes instead of its owner (the owner signing in
  again takes it back). The fixed notice says nothing about the notice, so this exposes no content.
- **Neutral:** `erp-core` gains a view and a field, so pack counts and the OpenAPI document change.
- **Reversibility:** the table is additive; dropping it returns native push to reaching nobody.

## Implementation notes

- Table: `packages/kernel/src/bootstrap/meta-schema.ts` (`META_NOTIFICATION_DEVICE_TOKENS`); provider
  vocabulary `NATIVE_PUSH_PROVIDERS` in `@crossengin/notification-providers`, mirrored by the CHECK.
- Store, sender, routes: `apps/operate-server/src/device-token-store.ts`, `native-push-sender.ts`,
  `device-token-routes.ts`; wiring in `delivery-senders-env.ts`, `recipient-resolver.ts`, `node.ts`.
- Vonage: `recognizeVonageVoiceEvent` in `packages/notification-providers/src/bounce-recognizers.ts`.
  The event needs the platform's signed envelope, as every bounce source does.
- Upgrade: `crossengin apply` adds the table, the new view needs nothing, and the new field rides in
  the JSONB document on `--store pg`; on `--store pg-columns` run `column-schema` once as usual.

Verified live on PG 16 as `crossengin_app` with the shipped compose command and
`NOTIFICATION_PUSH_PROVIDER=expo` pointed at a local stand-in: registering a token (and again,
`refreshed`), the listing showing only the token's end, an api-key refused, an APNs token refused 409,
a badly shaped one 400, the audit row naming only the provider, a test send reaching the stand-in, a
chat mention reaching the stand-in through the drain with both push dispatches `completed`, a second
token the stand-in answered `DeviceNotRegistered` deleted while the live one stayed, and removal;
`?id[in]=` with 201 ids refused 400 and with 200 served; three statements paged two and one with the
page's oldest still `continuous`; a CAMT `OPBD` import storing `opening_day`; and the OpenAPI document
(200 after the report fix) declaring the sealed list refusal with all twelve codes and the four device
routes. Not verified live: Vonage Voice events (unit tests only), APNs and FCM through the wrapper,
and any real provider.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The console's ledger-reconciliation statement picker shows only the first page of statements. | CrossEngin maintainers | 2027-03-31 |
| The console has no device list; a phone app is expected to call the routes itself. | CrossEngin maintainers | 2027-03-31 |
| The record-question translator maps `too_many_values` to its generic `filter_not_served`. | CrossEngin maintainers | 2027-03-31 |
| A token another person in the tenant registers moves to them; should the previous holder be told? | CrossEngin maintainers | 2027-03-31 |

## References

- Apple, "Handling notification responses from APNs"; Expo push receipts (`DeviceNotRegistered`);
  FCM HTTP v1 error codes; Vonage Voice API call events.
- ADR-0579, ADR-0599, ADR-0605, ADR-0609, ADR-0612.
