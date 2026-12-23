# ADR-0574: Integrations and chat follow-ups — platform events, ordered delivery, retention, Arabic messages, indexed chat search

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0417, ADR-0422, ADR-0472, ADR-0524, ADR-0527, ADR-0562, ADR-0566, ADR-0567 |

## Context

ADR-0567 shipped outbound webhooks, Slack and Microsoft Teams and left five things open, which this
ADR takes together because they share one outbox (`meta.webhook_deliveries`) and one drain:

1. **3 of the 18** declared `WEBHOOK_EVENTS` had a producer (`user.invited`, `user.activated`,
   `user.deactivated`), so a tenant could not be told about the acts a subscriber cares about most:
   its workspace being suspended, a design being applied, its billing changing.
2. **No ordering.** The drain claims due deliveries in queued order, but a delivery waiting on its
   backoff did not hold back the ones behind it, so after one `503` a receiver got
   `account.updated` before the `account.created` it updates.
3. **No retention.** A delivered or failed row stayed in the log for ever; nothing deleted one.
4. **Slack and Teams in English only**, on a console that speaks Arabic (ADR-0532).
5. **Chat search unindexed.** ADR-0566's search is `msg.body ILIKE '%term%'`, a sequential scan per
   query. The obvious fix — a trigram GIN index — **cannot serve the shipped confined role**: measured
   on PG 16 in a scratch cluster, `texticlike`, `textlike`, `ts_match_vq` and `arraycontains` are all
   `proleakproof = f`, and under RLS a non-leakproof operator is never pushed below the policy, so as
   `crossengin_app` the planner chose a Parallel Seq Scan where the owner chose a Bitmap Index Scan on
   the same trigram index (ADR-0472 measured the same for `?q=`). `byteaeq`, `bytealt`, `byteage`,
   `texteq`, `text_lt`, `text_ge`, `uuid_eq` and `starts_with` are leakproof.

## Decision

**Eight more platform events have a producer, each queued in the transaction of the act it reports**,
so 11 of the 18 are produced and the census (`webhook-event-producers.ts`'s statement and declared
list) says so:

- `tenant.suspended` / `tenant.updated` — the platform console moving the company's own status, in
  `PostgresTenantStore.transitionStatus`'s transaction (`within`), delivered to that company's own
  endpoints. The payload is ids and the two statuses; the operator's reason is not sent.
- `manifest.proposed` / `manifest.applied` — a design stored, or made live (`activate`, or a
  `setStatus` to `active`), through `PostgresTenantManifestStore`'s `onProposed` / `onActivated`. The
  payload is the design's id, name, hash, status, source, review status and what it revises — never
  the manifest.
- `billing.subscription_changed` — the stored Stripe subscription row written, in the same
  transaction (`PostgresSubscriptionStore.insert(row, within)`), only when the row was written.
- `billing.invoice_issued` / `_paid` / `_failed` — Stripe's `invoice.finalized`, `invoice.paid` and
  `invoice.payment_failed`, read off a verified webhook (`ingestStripeWebhook`'s `onOtherEvent`),
  attributed to the company by the subscription's metadata with the same three keys and the same
  disagreement rule as ADR-0527; amounts in Stripe's minor units, no hosted invoice URL or PDF link.

A Stripe-derived event carries the Stripe event id as an **idempotency key**, and its delivery id is
derived from it (`idempotentDeliveryId`, a SHA-256 over tenant, endpoint, event and key) with
`ON CONFLICT (delivery_id) DO NOTHING` on the existing unique constraint, so Stripe's retry of one
event queues nothing new. Which platform events a tenant may subscribe to is the set the mounted
surfaces produce (`producedPlatformEventsFor`): no console, no tenant events; no design store, no
manifest events; no Stripe webhook, no billing events.

The other seven stay declared and unproduced, each for a reason the census statement gives:
`tenant.created` (a tenant has no endpoint before it exists), `deployment.*` and
`ai_architect.session_aborted` (not tenant acts), `audit.high_severity_event` (nothing defines one),
`compliance.attestation_recorded` (`meta.compliance_attestations` has no writer).

**Delivery is in order per endpoint.** A delivery is claimable only while no **earlier** delivery to
the same endpoint is still owed and not claimable now — waiting on its backoff, or held by another
drainer's live lease (`claimDue`'s `NOT EXISTS`). Within one pass, once a delivery goes back to
waiting (retried, or its claim lost), the later deliveries to that endpoint claimed with it are given
back unsent (`releaseClaims`), with no attempt counted. A `failed` or `dropped` delivery holds back
nothing (ADR-0562's track-and-trace rule: a dead event releases the hold), and a failed one sent again
takes its turn among what is still owed. "Earlier" is the drain's own order, queued time then id.

**Finished deliveries are deleted after a retention period**, default **30 days**, set by
`--integrations-retention-days` (7..3650). An hourly sweep deletes `delivered`, `failed` and `dropped`
rows whose finish time is older than the cutoff, per tenant under its own context, 1,000 rows a
statement and at most 50 statements per tenant per pass; an owed delivery is never deleted. The floor
is **7 days because the idempotent ids depend on the row existing**: Stripe retries an unacknowledged
event for up to three days, so a row swept sooner would let the retry queue a second delivery.

**Slack and Teams messages are written in the tenant's language**: Arabic when its settings'
`defaults.locale` starts with `ar`, English otherwise, read in the act's own transaction and only
when a Slack or Teams connection is among the subscribers (ADR-0422: no second connection inside a
write transaction). Every `EventSummary` carries an `ar` pair, a record event's entity and state names
come from the manifest's Arabic labels (falling back to the English words), and an Arabic Teams card
is Adaptive Card 1.5 with `rtl: true`. A webhook body stays English: it is for machines.

**Chat search is narrowed through a word index the confined role can use.** A new table,
`meta.chat_message_terms (tenant_id, message_id, term BYTEA)`, holds each message's distinct folded
words (NFKD, marks and tatweel removed, lower case, final sigma as sigma, 32 characters at most) as
UTF-8 bytes, indexed on `(tenant_id, term)`. A search takes the term's **lookup word** — the longest
word after the first, because the first may begin mid-word in a body (`voice total` inside
`invoice total`) — and narrows candidates to messages holding a word starting with it, by a byte range
`term >= lo AND term < hi` whose comparisons are leakproof; each candidate is then re-checked with
`body ILIKE` as typed, so the answer is exactly what the old query answered except for the one change
below. Words are written in the message's own transaction and replaced on an edit, emptied on a
delete. Messages posted before the index existed are indexed by a background backfill at boot; **until
it has finished for every tenant in this process, search keeps the unindexed scan**, so nothing is
missed during an upgrade.

The one behaviour change: **a single-word search now matches a word's start, not its middle** —
`voice` no longer finds `invoice` (a multi-word term still matches mid-word in its first word). This
is the ordinary meaning of a search box and the price of an index.

## Alternatives considered

- **A trigram GIN index on `body`.**
  - **Pros:** no new table; serves `%term%` exactly.
  - **Cons:** `texticlike` is not leakproof, so under RLS the index is not used by `crossengin_app`;
    measured Parallel Seq Scan as the non-owner and Bitmap Index Scan as the owner.
  - **Why not:** it would speed up only the owner, which the shipped stack no longer connects as.
- **A full-text `tsvector` GIN index.** `ts_match_vq` is not leakproof either; same result, and it
  needs a language per tenant.
- **Marking `texticlike` leakproof, or a `SECURITY DEFINER` search function.** The first is a
  superuser change to a built-in whose error text can disclose its argument; the second moves the
  search outside RLS and makes its tenant predicate the only confinement. Both trade the isolation
  model for speed.
- **Ordering by a per-endpoint sequence column.** Clearer than a `NOT EXISTS`, but needs a column,
  a migration and a counter row per endpoint; the queued time plus id is already the drain's order and
  is unique, so the hold needs no new state.
- **Ordering in the process only** (skip later deliveries once one retries in a pass). Not enough: on
  the next pass the waiting delivery is not claimable while later ones are, so they would be sent
  ahead of it. The hold has to be in the claim.
- **Deleting finished deliveries at once, or never.** At once loses the delivery log a person reads
  to see why a connection failed; never grows without bound. Thirty days covers a month of support
  questions; the floor follows the Stripe retry window.
- **A per-tenant language setting for messages.** The tenant already has `defaults.locale` and the
  console reads it; a second setting would disagree with the first.
- **Producing `audit.high_severity_event` from the audit chain.** Nothing in the workspace says which
  audit rows are high-severity; inventing a definition here would make the event mean whatever this
  increment guessed.

## Consequences

- **Positive:** a subscriber learns of suspension, design and billing changes, in the transaction
  that made them; one slow receiver no longer gets events out of order; the delivery log has a bound;
  Arabic-speaking tenants get Arabic messages; a selective chat search goes from **351.7 ms to
  1.3 ms** as the confined role on 200,004 messages (below).
- **Negative:** a search for a common word is **~1.3× slower** than the scan it replaces (it fetches
  every message holding the word and sorts them); a single-word search no longer matches mid-word;
  `meta.chat_message_terms` costs ~4 rows per message; a slow or stopped receiver now holds back that
  endpoint's later deliveries (by design) until they fail; the delivery log is deleted after 30 days.
- **Neutral:** the catalog has **162** tables (an erasure examines 110); 11 of 18 events are produced.
- **Reversibility:** each piece is independent. Ordering is one `NOT EXISTS` and one release call;
  retention is a flag; the term table can be dropped and search falls back to the scan.

## Implementation notes

- **Upgrading needs `crossengin apply`** for `meta.chat_message_terms` (one new table, no change to
  an existing one, no CHECK widening). No other migration. The backfill runs by itself at boot.
- `apps/operate-server/src/integrations-platform-events.ts` builds every platform event;
  `integrations-wiring.ts` wires the hooks (`onTenantStatusChanged`, `manifestHooks`,
  `onSubscriptionWritten`, `onStripeEvent`), the sweep timer and `producedPlatformEventsFor`;
  `integrations-store.ts` holds `tenantLocale`, the ordered `claimDue`, `releaseClaims` and
  `sweepFinished`; `team-chat-model.ts` holds the folding and the lookup word;
  `team-chat-store.ts` maintains the terms and runs the indexed search and the backfill.
- Stripe: send `invoice.finalized`, `invoice.paid` and `invoice.payment_failed` to the webhook for the
  invoice events; a deployment without them still gets `billing.subscription_changed`.
- Workspace rules touched: `webhook-event-producers.ts` (the census), `pg-column-bindings.ts` (the
  `CASE` in `releaseClaims`), `pg-record-reads.ts` (two read names in the subscription event),
  `pg-unreadable-rows.ts` (the backfill batch, `page_is_indivisible`).

**Verified live** on PostgreSQL 16 in compose order (`crossengin apply` 1,062 statements, `app-role`
with DML on 137 of 162 tables, `column-schema`, `eraser-role`, `document-indexes` 69 of 69), the API
as `crossengin_app` with the shipped compose `command:` plus `--integrations
--integrations-allow-loopback --integrations-drain-ms 1000` and `STRIPE_WEBHOOK_SECRET`, against a
local receiver:

- Suspending a workspace delivered `tenant.suspended`; reactivating and archiving delivered
  `tenant.updated` twice, each with the previous status; the Slack message read "Workspace Acme was
  suspended".
- A design stored and made live (through the real store and wiring) delivered `manifest.proposed`
  and `manifest.applied` with the hash and no manifest body.
- A signed `customer.subscription.updated`, sent twice, delivered **one** `billing.subscription_changed`;
  `invoice.finalized`, `invoice.paid` (sent twice) and `invoice.payment_failed` delivered **one** each
  of `billing.invoice_issued`, `_paid` and `_failed`; the hosted invoice URL appeared in no body.
- Ordering: with the receiver answering 503 for six seconds, three accounts created in a row were
  delivered as Order 1 (503, 503, 200), then Order 2 and Order 3 in that order; Orders 2 and 3 were
  delivered on their first attempt (`attempt = 1`), so the hold spent none of theirs.
- With `defaults.locale = "ar"`, an account created delivered Slack text
  `*حساب عميل شركة النور* — تم الإنشاء` with the link `افتح في CrossEngin`, and a Teams card at version
  1.5 with `rtl: true`.
- Retention: four delivered rows aged to 40 days and one retrying row aged to 40 days; the sweep
  deleted the four and kept the owed one.
- Chat: a post wrote its folded words (`مرحبًا` stored as `مرحبا`); `voice total` found
  `The invoice total for March is due`, `REVENUE num` found `Q3 revenue numbers look good`. With
  200,000 more messages seeded, the boot backfill indexed every message (200,004 messages, 800,041 term
  rows). `EXPLAIN ANALYZE` as `crossengin_app`, old query against new, best of repeated runs:

  | Term | Old (Parallel Seq Scan) | New (index range) |
  |---|---|---|
  | `zephyrquartz` (20 messages) | 351.7 ms | 1.3 ms |
  | `reconcil` (20) | 382.8 ms | 0.8 ms |
  | `3f2a` (an md5 fragment) | 457.3 ms | 3.9 ms |
  | `review` (13,334 messages, 6.7%) | 355.3 ms | 473.7 ms |
  | `ac` (a two-letter prefix of a common word) | 364.6 ms | 703.9 ms |

  The new plan is `Index Scan using idx_chat_message_terms_term` with an
  `Index Cond` on `(tenant_id, term >= …, term < …)`, then primary-key lookups.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should a search whose lookup word is short or common skip the index (it loses ~1.3–2× on such terms), and should the cut-off come from a statistics query rather than a fixed length? | Engineering | 2027-02-28 |
| An Arabic search matches only text typed without harakat, because the recheck is `ILIKE` on the raw body; should the recheck compare folded text (wider, and needs a folding function in SQL)? | Engineering | 2027-03-31 |
| The backfill indexes ~1,000 messages a second at boot; a deployment with millions of messages runs unindexed search for minutes after an upgrade. Is a one-shot `operate-server chat-search-backfill` wanted? | Engineering | 2027-03-31 |
| `tenant.created`, `deployment.*`, `ai_architect.session_aborted`, `audit.high_severity_event` and `compliance.attestation_recorded` stay unproduced; should the unproduced ones be removed from `WEBHOOK_EVENTS`? | Product | 2027-03-31 |
| A `setStatus` to `active` on a design already active queues `manifest.applied` again. | Engineering | 2027-02-28 |

## References

- PostgreSQL 16 documentation, `CREATE FUNCTION … LEAKPROOF` and row security.
- Stripe webhook retry behaviour (up to three days for an unacknowledged event).
- Microsoft Adaptive Cards 1.5 schema (`rtl`).
- ADR-0562 (ordered track-and-trace reporting), ADR-0566 (team chat), ADR-0567 (outbound webhooks).
