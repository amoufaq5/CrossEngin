# ADR-0566: Built-in team chat, with a discussion on every record

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-21 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0331 (the viewer is the credential), ADR-0335 (actor columns carry no foreign key), ADR-0400 (DELETE fences), ADR-0500 (in-app notices from the ledger), ADR-0501 (agents and the autonomy gate), ADR-0502 (operation dispatcher), ADR-0532 (Arabic console) |

## Context

People in a company that runs its books here talk about those books somewhere else: a chat tool
that cannot see an invoice, does not know who may read it, and keeps the conversation about a
customer's dispute outside the record of that customer. The owner asked for chat inside the ERP:
channels, direct messages, threads, @mentions, and a discussion attached to any record.

Three constraints shaped it. A discussion attached to a record must not be a way round the
record's own permissions: a person who cannot read an invoice must not read what was said about
it, and must stop reading it the moment they lose access. Chat is a person's act, not an agent's or
an integration's. And the platform's request path has no long-lived connections anywhere (every
response leaves through one finalizer, ADR-0473), so delivery has to work without one.

## Decision

`--team-chat` mounts eighteen routes under `/v1/chat` (on in the shipped compose; refused under
`--store memory`). Three tables hold the data, appended to `META_TABLES` (158 → 161), each
tenant-scoped with isolation-only RLS and erased with the tenant:

- `meta.chat_channels` — `kind` (`public` | `private` | `direct` | `record`), a name for the first
  two (unique per company), a topic, the record's entity and id for `record` (unique per record),
  a `direct_key` (sha-256 of the sorted member ids, unique) for `direct`, and a `last_seq`
  counter.
- `meta.chat_members` — (channel, user), `owner` | `member`, and `last_read_seq`, the unread
  cursor.
- `meta.chat_messages` — author, body (1..4,000 characters), thread parent, reply count, mentions
  (at most 20), `edited_at`, `deleted_at`, and two per-channel counters: `seq` (position, fixed at
  posting) and `change_seq` (moved by every edit, delete and reply).

**Only a person chats.** The viewer is `principalUserId`; an api-key, a service account and an
agent are refused `chat_person_required`, and an agent is also refused one layer out by the
autonomy gate (`agent_person_only`), since no chat route is an entity route.

**A record's discussion is the record's.** Every request touching a record channel runs the
entity's own `read` operation as the caller through this gateway's decorated handlers (the
operation dispatcher of ADR-0502): the same grants, record policies, tenant gate and residency
answer the discussion as answer the record, asked on **every** read and post. A refusal is
`chat_record_not_readable`, a missing record `chat_record_not_found`; a record channel the person
can no longer read is dropped from their channel list and unread counts. The channel is created on
the first message. A person mentioned in a record discussion is asked the same question as
themselves before the message is accepted (`chat_mention_cannot_read`).

**A private conversation does not confirm it exists.** To a non-member, a private channel and a
direct conversation answer the same 404 as an id nobody holds. A mention of a non-member there is
refused (`chat_mention_not_member`). Direct conversations hold 2..8 people and are found again by
their member set, so opening one twice returns the same conversation.

**Mentions are in-app notices**, one per mentioned person per message, filed through the existing
notification ledger (template `chat.mention`, `specific_user`, idempotent on the message and the
person, so an edit that keeps a mention notifies nobody twice) and rendered in the inbox through
`chatNoticeContent` with a link to the message. A failed notice is logged, never fails the post.

**Delivery is polling with a cursor.** `GET …/messages?changedAfter=<n>` returns everything whose
`change_seq` passed `n` (new messages, edits, deletes, reply counts) with the new cursor; the
console asks every 4 seconds while a conversation is open and visible, and the unread figure every
30 seconds.

**Deleting is soft and the author's alone.** Only the author edits or deletes; a delete clears
the body and keeps the row with `deleted_at`, shown as a placeholder, so a thread under it keeps
its parent. There is no `DELETE` fence: this is the tenant's own data (ADR-0400's predicate is the
retention set, and chat is not in it).

**The console** gains `/chat` (channels, direct messages and record discussions with unread
badges, browse and join, create, invite, rename topic, leave, search, threads, edit and delete
own, `@` autocomplete), a Chat link with its unread figure in the sidebar (shown only when the
route answers), and a self-contained `<RecordDiscussion>` panel mounted with one line on every
record page. Every string is in both catalogs (`teamChat` area, en and ar).

## Alternatives considered

- **WebSockets or server-sent events.**
  - **Pros:** immediate delivery, less polling traffic.
  - **Cons:** the first long-lived connection on a request path built around one finalizer per
    response; behind Caddy and the console's proxy, and on serverless hosts for `operate-web`, it
    needs its own timeouts, authentication renewal and reconnection.
  - **Why not:** a 4-second poll of a cursor is one indexed query, works through every proxy and
    host the deployment documents, and can be replaced later without changing the data.
- **Record discussions as their own table, or comments on the record.**
  - **Pros:** no `record` kind.
  - **Cons:** threads, mentions, unread state and search would each be written twice.
  - **Why not:** a record discussion is a channel whose membership question is answered by the
    record's read permission instead of a member list.
- **Copying the record's permissions into the channel.**
  - **Cons:** stale the moment a grant, a record policy or the record itself changes.
  - **Why not:** asking the record's own read operation each time is what makes losing access to
    the record lose the discussion.
- **Auditing every message in `meta.audit_log`.**
  - **Why not:** the message row is already the record of who said what and when, and the audit
    log outlives an Article 17 erasure (ADR-0428) — chat text there would survive the erasure of
    the company it belongs to.

## Consequences

- **Positive:** conversations about records sit on the records, visible to exactly the people who
  can read them; a company needs no separate chat tool for its own staff.
- **Negative:** every request on a record channel costs one entity read; polling costs a query per
  open conversation per 4 seconds; search is a substring scan of the person's own channels with no
  index.
- **Neutral:** three tables; erasure examines 109 catalogued tables (was 106).
- **Reversibility:** the flag turns it off; the tables can stay empty.

## Implementation notes

- `apps/operate-server/src/team-chat-model.ts` (limits, value sets, body/topic/mention decisions,
  the mention dispatch and notice content), `team-chat-store.ts` (`PostgresTeamChatStore`, every
  statement under the tenant's context; multi-row reads through `readRows`), `team-chat-routes.ts`.
  Wired in `server.ts` (`teamChat` option, routes appended to the extra routes with the gateway's
  own facts cell), `node.ts` (store, notices through the shared automation store, boot line,
  producer `team_chat_mention`) and `cli.ts`.
- The workspace rules gained declarations: two value-set domains, one computed refusal site,
  twenty refusal codes in both console catalogs, and the moved counts.
- Verified live on PG 16 as `crossengin_app` on `--store pg` with the shipped compose command:
  channels (create, duplicate name 409, browse, join), a private channel invisible and 404 to a
  non-member, a direct conversation reopened to the same id and 404 to a third person, a group
  conversation, a person in another company refused (`chat_person_unknown`), a thread with its
  reply count, edit and delete by the author and `chat_not_author` for anyone else, the
  `changedAfter` cursor returning the edit and the delete, unread counts falling to 0 on mark
  read, search reaching only the person's own conversations, a mention filed and delivered by the
  drain and shown in the inbox with its link, a record discussion refused to a person without read
  on the record (403) and to another company (404), a mention of such a person refused, the
  discussion disappearing from lists and unread counts once the record was deleted, RLS confining
  the rows to the tenant's context, and an api-key and an agent refused by name.
- `next build` could not run here (it fetches Google fonts and the network refused); `tsc` for the
  console is clean and its tests pass.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A search index: search is an `ILIKE` scan of the person's own channels. | Owner | 2027-03-31 |
| An owner who leaves leaves a channel with no owner, so nobody can rename its topic. | Owner | 2027-03-31 |
| Messages are not in a subject-access export (ADR-0488) and not erasable per person short of the whole company. | Owner | 2027-03-31 |
| A mention notice reaches only people granted the inbox (`--read-state-role`); the shipped compose grants six roles. | Owner | 2027-03-31 |
| No attachments, reactions or editing history; a person outside the company cannot be invited. | Owner | 2027-06-30 |

## References

- ADR-0500 (in-app notices), ADR-0502 (operation dispatcher), ADR-0532 (Arabic console).
