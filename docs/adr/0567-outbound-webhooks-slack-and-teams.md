# ADR-0567: Outbound webhooks, Slack and Microsoft Teams

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-21 |
| **Deciders** | CrossEngin engineering |
| **Supersedes** | — |
| **Superseded by** | — |

## Context

Register P1.10 recorded that a tenant cannot subscribe to any platform event: outbound delivery was
modelled three times (the sdk's `whk_` endpoints and its eighteen `WEBHOOK_EVENTS`, the manifest's
`outbound.webhook` integration, and the notification stack's `webhook` channel), none delivered,
`meta.webhook_endpoints` and `meta.webhook_deliveries` were declared writerless, and the fourteenth
workspace rule measured **0 of the 18** declared events with a producer. Customers asked for the
two destinations every ERP is expected to reach — a signed webhook for their own systems, and a
post into a Slack or Microsoft Teams channel when something happens.

Three facts shaped the design, each measured against the tree:

- **The sdk model is the one with a delivery contract.** `@crossengin/sdk` has the signature header
  (`CrossEngin-Signature: t=…,v1=…`), the delivery status machine, a backoff and the two catalogued
  tables. The integration manifest's events are free strings with a vault-referenced secret nothing
  resolves, and the notification `webhook` channel has no address. So the sdk model is the real one,
  and this increment is its first producer.
- **The catalogued tables could not carry a durable outbox.** `webhook_deliveries` stored only the
  payload's SHA-256, so a retry after a restart had nothing to send; `signature` and `signed_at` were
  NOT NULL, so a row could not exist before its first attempt; and `webhook_endpoints.created_by`
  referenced `meta.users` with `RESTRICT`, ADR-0335's actor defect.
- **Fifteen of the eighteen declared events have nothing that could produce them.** They are about
  the platform's own billing of a tenant, deployments, the Architect and compliance. What a tenant
  administrator wants — *an invoice was sent, a payment completed, an order was placed* — is the
  kernel's entity-event grammar (`entityEventName`, `<entity>.<verb>`), which
  `producibleEntityEventNames` already enumerates per manifest.

## Decision

**One subsystem over the two existing tables, widened rather than duplicated**, behind
`--integrations` (off by default), needing a Postgres store and `WEBHOOK_SECRET`.

1. **Destinations.** `meta.webhook_endpoints` gains `kind` (`webhook` | `slack` | `teams`, a
   value-set CHECK mirroring `INTEGRATION_ENDPOINT_KINDS`). A webhook's signing secret is generated
   by the server (`ce_whs_…`), returned once on create and on rotation, and stored sealed
   (`secret_sealed`) beside its fingerprint. A Slack or Teams URL is itself a bearer credential, so
   it is sealed (`url_sealed`) and the `url` column holds only `https://host/…`. Sealing is
   AES-256-GCM under `HKDF-SHA256(WEBHOOK_SECRET, salt = tenant id, info =
   "crossengin.webhook-sealing.v1")` — ADR-0530's shape with its own variable — and the AAD binds
   the tenant, the endpoint and the field, so a ciphertext copied to another row or column does not
   open. `created_by` is TEXT with no reference (ADR-0335).
2. **Events.** An endpoint subscribes to names from two lists: the record events this deployment's
   manifest produces, and the three platform events produced here — `user.invited`,
   `user.activated`, `user.deactivated`, from a membership being granted, activated or revoked. Any
   other name is refused `integration_events_invalid`, because a subscription to an event nothing
   produces reads as a quiet integration rather than a dead one.
3. **An outbox written in the transaction of the write that caused it.** Record events come from a
   manifest-scoped write effect that runs in the entity write's own transaction (the ambient
   connection, ADR-0422/0543); user events from an `onMembershipWritten` hook `PostgresUserStore`
   calls inside the membership's transaction. Either way the row commits or rolls back with the
   write, and a failure to queue fails the write (the track-and-trace rule: an event a subscriber is
   owed and nothing remembers is the outcome an outbox exists to prevent). With no subscriber the
   cost is one indexed read (`events ? $2`) and no row.
4. **The stored payload is what is sent.** For a webhook it is the JSON body, key-sorted, so
   `payload_sha256` is the hash of the bytes on the wire; for Slack and Teams it is the message
   already formatted (Block Kit text, an Adaptive Card in Teams' `attachments` envelope). A retry after
   a restart sends the same bytes.
5. **No sensitive value leaves.** A Slack or Teams message carries the record's type, a label taken
   only from a field with **no** classification (an `*_number`, `number`, `name`, …), the event and a
   link to `--console-url`. A webhook body carries the record's fields minus every field classified
   `pii`, `phi`, `regulated` or `commercial_sensitive`; a user event carries the user id and role,
   never the email or name.
6. **Delivery.** A drain (`--integrations-drain-ms`, default 5 s) claims due rows per tenant under the
   tenant's context with a token and lease and `FOR UPDATE SKIP LOCKED` behind a per-tenant advisory
   lock, signs a webhook body at each attempt with the sdk's header (plus `CrossEngin-Event` and
   `CrossEngin-Delivery`), and records the answer guarded by the token. A network error, 408, 429 or
   5xx is retried at 1, 2, 4 … s and fails after 8 attempts; any other 4xx fails at once; a 3xx fails,
   because **no redirect is followed**. A failed or dropped delivery can be queued again. A disabled
   or removed endpoint's rows are `dropped`.
7. **Rotation with overlap.** Rotation moves the current sealed secret to `previous_secret_sealed`
   for 24 hours; during that window a delivery carries `CrossEngin-Signature` under the new secret
   and `CrossEngin-Signature-Previous` under the old, so a receiver can be updated without a gap.
   Both columns open under the `secret` binding, since a rotation moves the ciphertext unchanged.
8. **SSRF.** On save and again before every attempt: https only, no credentials in the URL, no
   non-public name (`localhost`, single labels, `*.internal`, `*.local`, `metadata.google.internal`),
   no literal private, loopback, link-local (the metadata service), carrier-grade NAT, multicast or
   reserved address in either family (IPv4-mapped and NAT64 judged by their IPv4). Slack connections
   must be on `hooks.slack.com/services|workflows|triggers`, Teams on `*.logic.azure.com`,
   `*.powerplatform.com` or the legacy `*.webhook.office.com`. **At connection time** the request
   uses `node:http(s)` with its own `lookup`, which resolves every address and refuses the
   connection if any is forbidden — so DNS rebinding has no window between check and connect.
   `--integrations-allow-loopback` admits http and loopback receivers for development only.
9. **Console.** Settings → Integrations (`/admin/integrations`): add a webhook, Slack or Teams
   connection, choose events, send a test, read the delivery log, send a failed delivery again,
   rotate a webhook's secret, turn a connection off, remove it. Routes `/v1/admin/integrations…`,
   gated on `--admin-role`; every change needs a person and is recorded in the tenant's audit scope
   before it lands (503 otherwise). Both catalogs carry every string; the fifteen refusal codes are in
   both refusal catalogs.

**Default off in the shipped compose.** Turning it on needs a new secret, opens outbound network
traffic from the API to arbitrary public hosts — a deployment decision a firewall may need to follow —
and gives tenant administrators a way to send record data off the platform. The compose forwards
`WEBHOOK_SECRET` and `deploy/README.md` gives the three steps; the boot line says what is on.

## Alternatives considered

- **New tables beside the sdk's.** Rejected: the sdk's tables were the model the rule measured, empty
  on every deployment (so the widening reconciles with no manual SQL — two `apply` passes, measured),
  and two tables per concept is the duplication P1.10 recorded.
- **Deriving each webhook's secret instead of storing it** (the old storeless note's suggestion).
  Rejected: a derived secret cannot be rotated without rotating every tenant's, and rotation with
  overlap is what lets a receiver change keys without missing a delivery.
- **`fetch` for delivery.** Rejected: without a dependency it cannot pin the address it checked, and it
  follows redirects by default.
- **Multiple `v1=` signatures in one header during rotation** (Stripe's form). Rejected: the sdk's
  and crypto's header grammar is a single `v1`, and changing it would break every receiver using the
  sdk's own verifier; a second header is additive.
- **Producing the remaining fifteen platform events.** Not taken: nothing in the workspace performs
  those acts for a tenant, so a producer would be a literal with no act behind it.

## Consequences

- The fourteenth rule's census is **3 of 18**, stated in `webhook-event-producers.ts`
  (`WEBHOOK_EVENT_PRODUCER_STATEMENT`) now that the tables have a writer; the two storeless
  declarations are removed; `meta.users.id` has 95 referencing columns.
- A tenant's connections and delivery log are erased with the tenant (both tables carry `tenant_id`
  and are not retained).
- Changing `WEBHOOK_SECRET` makes every stored connection unopenable; deliveries then fail naming it.
- `@crossengin/sdk` gains its first importer.

## Verified live

PG 16 in compose order (`crossengin apply` 1042 statements, `app-role`), the server as the confined
`crossengin_app` with the shipped compose command plus `--integrations --integrations-allow-loopback
--console-url …`, against fake receivers on loopback:

- SSRF refusals on save: `169.254.169.254`, `10.0.0.5`, `http://`, credentials,
  `metadata.google.internal`, a non-Slack host for a Slack connection.
- `POST /v1/accounts` with a `pii` `billing_email` delivered `account.created` once to the webhook,
  signature verified by the receiver with the secret shown once; the body carried no `billing_email`.
  Slack received a Block Kit message and Teams an Adaptive Card naming *Account Initech* with a link
  to `https://app.example.test/e/accounts/…`, no classified value.
- A rolled-back write produced nothing: with `INSERT` on `meta.audit_log` revoked, a PATCH answered
  503 `audit_unavailable`; the Postgres log shows `INSERT INTO meta.webhook_deliveries` then the audit
  insert's permission error then `ROLLBACK` on the same backend, and no delivery reached any receiver.
- `user.invited` (membership granted `invited`) and `user.deactivated` (revoked) delivered once to
  each subscriber, with no email in any body.
- A receiver answering 503: retried at 1, 2, 4 … 64 s, then `failed` after 8 attempts with the reason.
- Rotation: the next delivery verified through `CrossEngin-Signature-Previous` at a receiver still
  holding the old secret, and through `CrossEngin-Signature` once it held the new one.
- A live defect found and fixed: `end` and `close` both fire on a response, and the second `digest()`
  threw outside any promise and took the process down.
- Migration from the Phase-1 table shape: two `crossengin apply` passes, 26 then 1 statements, then
  nothing to do, without `--allow-loosening`.

## Open questions

1. **Per-tenant manifests.** The subscribable record events are the deployment manifest's; an entity
   only a tenant's own design declares is produced by the effect but refused as a subscription.
2. **Ordering.** Deliveries for one endpoint are claimed oldest first but not held behind an earlier
   one still retrying, so a receiver may see `invoice.sent` before a retried `invoice.created`.
3. **Retention.** Delivered rows are kept; nothing sweeps the log yet.
4. **Messages are English.** Slack and Teams text is composed on the server without the tenant's
   language.
5. **A per-endpoint health stop.** `consecutive_failures` is counted and shown; nothing disables an
   endpoint that has failed for days.
6. **The other two outbound models** (the manifest `integrations` section and the notification
   `webhook` channel) are still unread; which to delete is open.
