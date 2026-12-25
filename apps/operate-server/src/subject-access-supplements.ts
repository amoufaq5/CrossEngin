import {
  isoInstant,
  readRowsWithUnreadable,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
} from "@crossengin/kernel-pg";
import {
  RECRUITING_ENTITY,
  type SubjectAccessSection,
  type SubjectAccessSupplement,
  type SubjectAccessSupplementSource,
} from "@crossengin/operate-runtime";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import { APPLICANT_NOTICE_TEMPLATES, applicantAudienceOf } from "./applicant-notices.js";
import {
  BUILTIN_NOTICE_KINDS,
  isBuiltinNoticeTemplate,
  noticeLanguageOf,
} from "./builtin-notice-content.js";

/*
 * What a subject-access export holds about a person beside their entity records (ADR-0573, on
 * ADR-0488's export).
 *
 * Two supplements, each derived only from records the export already holds and whose grant check
 * already passed — so neither discloses anything the administrator could not read through the record
 * it hangs from:
 *
 * - **What the platform wrote to an applicant.** ADR-0571's emails go to a candidate by record id, and
 *   the ledger holds the template, the correlation id and the outcome, never the text. The text is the
 *   applicant's personal data — a decision about them, an interview's time — and an Article 15 answer
 *   that left out what the company told them would be incomplete. It is rendered from the ledger with
 *   the very function the drain used, so it is the copy they received; two things are deliberately not
 *   reproduced: the consent-withdrawal link (a bearer credential, re-signed at send time and never
 *   stored) and the interview's address or meeting link, which the export's interview records carry.
 * - **What staff wrote about the subject's records.** A record discussion (ADR-0566) on one of the
 *   subject's own records holds what colleagues said about them, which is the subject's personal data
 *   too (an opinion about a person is information relating to them). It is also the staff's: each
 *   message names its author. So the supplement is flagged `containsOtherDataSubjects` — Article 15(4):
 *   the controller reviews it before handing the export on. Only discussions of records in `subject`
 *   and `owned` sections: a `references` record is about someone or something else.
 *
 * A notice addressed to a workspace user is not here: those go to `meta.users` people, never to a
 * record, and the export finds a person by a record identifier.
 */

/** The most items one supplement carries; past it, `complete: false`. */
export const SUBJECT_ACCESS_SUPPLEMENT_ITEM_CAP = 1000;
const ID_CHUNK = 200;
const APPLICANT_TEMPLATES: readonly string[] = Object.values(APPLICANT_NOTICE_TEMPLATES);

/** The ids of every record in a `subject` or `owned` section, by entity. */
export function ownRecordIds(
  sections: readonly SubjectAccessSection[],
): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>();
  for (const section of sections) {
    if (section.relation !== "subject" && section.relation !== "owned") continue;
    for (const record of section.records) {
      const id = record["id"];
      if (typeof id !== "string" || id === "") continue;
      const list = out.get(section.entity) ?? [];
      if (!list.includes(id)) list.push(id);
      out.set(section.entity, list);
    }
  }
  return out;
}

function chunks<T>(values: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += ID_CHUNK) out.push(values.slice(i, i + ID_CHUNK));
  return out;
}

// ── The reads ─────────────────────────────────────────────────────────────────────────────────────

interface ApplicantDispatchRow {
  readonly id: unknown;
  readonly dispatch_id: unknown;
  readonly template_id: unknown;
  readonly locale: unknown;
  readonly channel: unknown;
  readonly correlation_id: unknown;
  readonly audience: unknown;
  readonly status: unknown;
  readonly queued_at: unknown;
  readonly completed_at: unknown;
}

export interface ApplicantDispatch {
  readonly id: string;
  readonly dispatchId: string;
  readonly templateId: string;
  readonly locale: string;
  readonly channel: string;
  readonly correlationId: string | null;
  readonly candidateId: string;
  readonly status: string;
  readonly queuedAt: string;
  readonly completedAt: string | null;
}

interface DeliveryAttemptRow {
  readonly dispatch_id: unknown;
  readonly attempt_number: unknown;
  readonly outcome: unknown;
  readonly error_code: unknown;
  readonly sent_at: unknown;
}

export interface DeliveryAttempt {
  readonly dispatchId: string;
  readonly attemptNumber: number;
  readonly outcome: string;
  readonly errorCode: string | null;
  readonly sentAt: string | null;
}

interface DiscussionChannelRow {
  readonly id: unknown;
  readonly record_entity: unknown;
  readonly record_id: unknown;
}

export interface DiscussionChannel {
  readonly id: string;
  readonly recordEntity: string;
  readonly recordId: string;
}

interface DiscussionMessageRow {
  readonly id: unknown;
  readonly channel_id: unknown;
  readonly author_id: unknown;
  readonly body: unknown;
  readonly thread_parent_id: unknown;
  readonly edited_at: unknown;
  readonly deleted_at: unknown;
  readonly created_at: unknown;
}

export interface DiscussionMessage {
  readonly id: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly body: string | null;
  readonly threadParentId: string | null;
  readonly editedAt: string | null;
  readonly deletedAt: string | null;
  readonly createdAt: string;
}

function need(row: object, field: string): string {
  const v = (row as Record<string, unknown>)[field];
  if (typeof v !== "string" || v === "") throw new Error(`${field} is missing`);
  return v;
}

function optional(row: object, field: string): string | null {
  const v = (row as Record<string, unknown>)[field];
  return typeof v === "string" && v !== "" ? v : null;
}

function rowToDispatch(row: ApplicantDispatchRow): ApplicantDispatch {
  const audience = applicantAudienceOf(row.audience);
  if (audience === null) throw new Error("audience is not an applicant's");
  return {
    id: need(row, "id"),
    dispatchId: need(row, "dispatch_id"),
    templateId: need(row, "template_id"),
    locale: need(row, "locale"),
    channel: need(row, "channel"),
    correlationId: optional(row, "correlation_id"),
    candidateId: audience.candidateId,
    status: need(row, "status"),
    queuedAt: requireIsoInstant(row.queued_at, "queued_at"),
    completedAt: isoInstant(row.completed_at),
  };
}

function rowToAttempt(row: DeliveryAttemptRow): DeliveryAttempt {
  const n = Number(row.attempt_number);
  if (!Number.isInteger(n)) throw new Error("attempt_number is not an integer");
  return {
    dispatchId: need(row, "dispatch_id"),
    attemptNumber: n,
    outcome: need(row, "outcome"),
    errorCode: optional(row, "error_code"),
    sentAt: isoInstant(row.sent_at),
  };
}

function rowToChannel(row: DiscussionChannelRow): DiscussionChannel {
  return {
    id: need(row, "id"),
    recordEntity: need(row, "record_entity"),
    recordId: need(row, "record_id"),
  };
}

function rowToMessage(row: DiscussionMessageRow): DiscussionMessage {
  return {
    id: need(row, "id"),
    channelId: need(row, "channel_id"),
    authorId: need(row, "author_id"),
    body: optional(row, "body"),
    threadParentId: optional(row, "thread_parent_id"),
    editedAt: isoInstant(row.edited_at),
    deletedAt: isoInstant(row.deleted_at),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
  };
}

/** A read and how many rows it could not read; an unreadable row makes its supplement incomplete. */
export interface SupplementRead<T> {
  readonly rows: readonly T[];
  readonly unreadable: number;
}

/** The reads the supplements need, each under the tenant's own context (every table here is RLS-isolated). */
export interface SubjectAccessSupplementReads {
  applicantDispatches(
    tenantId: string,
    candidateIds: readonly string[],
    limit: number,
  ): Promise<SupplementRead<ApplicantDispatch>>;
  deliveryAttempts(
    tenantId: string,
    dispatchUuids: readonly string[],
  ): Promise<SupplementRead<DeliveryAttempt>>;
  discussionChannels(
    tenantId: string,
    entity: string,
    recordIds: readonly string[],
  ): Promise<SupplementRead<DiscussionChannel>>;
  discussionMessages(
    tenantId: string,
    channelIds: readonly string[],
    limit: number,
  ): Promise<SupplementRead<DiscussionMessage>>;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

export class PostgresSubjectAccessSupplementReads implements SubjectAccessSupplementReads {
  private readonly dispatches: string;
  private readonly deliveries: string;
  private readonly channels: string;
  private readonly messages: string;

  constructor(
    private readonly conn: PgConnection,
    options: { readonly schema?: string } = {},
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.dispatches = `"${schema}"."notification_dispatches"`;
    this.deliveries = `"${schema}"."notification_deliveries"`;
    this.channels = `"${schema}"."chat_channels"`;
    this.messages = `"${schema}"."chat_messages"`;
  }

  async applicantDispatches(
    tenantId: string,
    candidateIds: readonly string[],
    limit: number,
  ): Promise<SupplementRead<ApplicantDispatch>> {
    if (candidateIds.length === 0) return { rows: [], unreadable: 0 };
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<ApplicantDispatchRow>(
        `SELECT n.id::text AS id, n.dispatch_id, n.template_id, n.locale, n.channel, n.correlation_id, n.audience, n.status,
                n.queued_at, n.completed_at
           FROM ${this.dispatches} n
          WHERE n.tenant_id = $1 AND n.template_id = ANY($2::text[])
            AND n.audience ->> 'kind' = 'job_applicant' AND n.audience ->> 'candidateId' = ANY($3::text[])
          ORDER BY n.queued_at, n.dispatch_id
          LIMIT $4`,
        [tenantId, APPLICANT_TEMPLATES, candidateIds, limit],
      );
      const read = readRowsWithUnreadable(res.rows, rowToDispatch, (r) =>
        textIdentity(r, "dispatch_id"),
      );
      return { rows: read.records, unreadable: read.unreadable.length };
    });
  }

  async deliveryAttempts(
    tenantId: string,
    dispatchUuids: readonly string[],
  ): Promise<SupplementRead<DeliveryAttempt>> {
    if (dispatchUuids.length === 0) return { rows: [], unreadable: 0 };
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const rows: DeliveryAttempt[] = [];
      let unreadable = 0;
      for (const chunk of chunks(dispatchUuids)) {
        const res = await tx.query<DeliveryAttemptRow>(
          `SELECT d.dispatch_id::text AS dispatch_id, d.attempt_number, d.outcome, d.error_code, d.sent_at
             FROM ${this.deliveries} d
            WHERE d.tenant_id = $1 AND d.dispatch_id = ANY($2::uuid[])
            ORDER BY d.dispatch_id, d.attempt_number`,
          [tenantId, chunk],
        );
        const read = readRowsWithUnreadable(res.rows, rowToAttempt, (r) =>
          textIdentity(r, "dispatch_id"),
        );
        rows.push(...read.records);
        unreadable += read.unreadable.length;
      }
      return { rows, unreadable };
    });
  }

  async discussionChannels(
    tenantId: string,
    entity: string,
    recordIds: readonly string[],
  ): Promise<SupplementRead<DiscussionChannel>> {
    if (recordIds.length === 0) return { rows: [], unreadable: 0 };
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const rows: DiscussionChannel[] = [];
      let unreadable = 0;
      for (const chunk of chunks(recordIds)) {
        const res = await tx.query<DiscussionChannelRow>(
          `SELECT c.id::text AS id, c.record_entity, c.record_id
             FROM ${this.channels} c
            WHERE c.tenant_id = $1 AND c.kind = 'record' AND c.record_entity = $2 AND c.record_id = ANY($3::text[])
            ORDER BY c.record_id`,
          [tenantId, entity, chunk],
        );
        const read = readRowsWithUnreadable(res.rows, rowToChannel, (r) => textIdentity(r, "id"));
        rows.push(...read.records);
        unreadable += read.unreadable.length;
      }
      return { rows, unreadable };
    });
  }

  async discussionMessages(
    tenantId: string,
    channelIds: readonly string[],
    limit: number,
  ): Promise<SupplementRead<DiscussionMessage>> {
    if (channelIds.length === 0) return { rows: [], unreadable: 0 };
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<DiscussionMessageRow>(
        `SELECT m.id::text AS id, m.channel_id::text AS channel_id, m.author_id::text AS author_id, m.body,
                m.thread_parent_id::text AS thread_parent_id, m.edited_at, m.deleted_at, m.created_at
           FROM ${this.messages} m
          WHERE m.tenant_id = $1 AND m.channel_id = ANY($2::uuid[])
          ORDER BY m.channel_id, m.seq
          LIMIT $3`,
        [tenantId, channelIds, limit],
      );
      const read = readRowsWithUnreadable(res.rows, rowToMessage, (r) => textIdentity(r, "id"));
      return { rows: read.records, unreadable: read.unreadable.length };
    });
  }
}

// ── The supplements ───────────────────────────────────────────────────────────────────────────────

/** What a message's copy needs at render time: the company's name and time zone, as the drain used. */
export interface ApplicantMessageRenderContext {
  readonly companyName: (tenantId: string) => Promise<string | null>;
  readonly timeZone: (tenantId: string) => Promise<string | null>;
}

const APPLICANT_TEMPLATE_KIND: Readonly<Record<string, string>> = Object.freeze({
  [APPLICANT_NOTICE_TEMPLATES.acknowledgement]: "acknowledgement",
  [APPLICANT_NOTICE_TEMPLATES.interview]: "interview",
  [APPLICANT_NOTICE_TEMPLATES.decision]: "decision",
});

async function applicantMessages(
  reads: SubjectAccessSupplementReads,
  render: ApplicantMessageRenderContext,
  tenantId: string,
  candidateIds: readonly string[],
): Promise<SubjectAccessSupplement | null> {
  if (candidateIds.length === 0) return null;
  const cap = SUBJECT_ACCESS_SUPPLEMENT_ITEM_CAP;
  const dispatches: ApplicantDispatch[] = [];
  let unreadable = 0;
  for (const chunk of chunks(candidateIds)) {
    const read = await reads.applicantDispatches(tenantId, chunk, cap + 1 - dispatches.length);
    dispatches.push(...read.rows);
    unreadable += read.unreadable;
    if (dispatches.length > cap) break;
  }
  const truncated = dispatches.length > cap;
  const shown = dispatches.slice(0, cap);
  const attempts = await reads.deliveryAttempts(
    tenantId,
    shown.map((d) => d.id),
  );
  const lastAttempt = new Map<string, DeliveryAttempt>();
  for (const a of attempts.rows) {
    const prior = lastAttempt.get(a.dispatchId);
    if (prior === undefined || a.attemptNumber > prior.attemptNumber)
      lastAttempt.set(a.dispatchId, a);
  }
  // A name or zone that cannot be read costs that word, never the export: "the company", UTC.
  const companyName = await render.companyName(tenantId).catch((): string | null => null);
  const timeZone = await render.timeZone(tenantId).catch((): string | null => null);
  let unrendered = 0;
  const items = shown.map((d) => {
    const language = noticeLanguageOf(d.locale) ?? "en";
    const text = isBuiltinNoticeTemplate(d.templateId)
      ? BUILTIN_NOTICE_KINDS[d.templateId].read(d.correlationId, language, {
          jobName: () => null,
          companyName,
          timeZone,
        })
      : null;
    if (text === null) unrendered += 1;
    const attempt = lastAttempt.get(d.id);
    return {
      candidateId: d.candidateId,
      message: APPLICANT_TEMPLATE_KIND[d.templateId] ?? d.templateId,
      channel: d.channel,
      language,
      queuedAt: d.queuedAt,
      status: d.status,
      delivery:
        attempt === undefined
          ? null
          : {
              outcome: attempt.outcome,
              errorCode: attempt.errorCode,
              sentAt: attempt.sentAt,
              attempts: attempt.attemptNumber,
            },
      subject: text?.title ?? null,
      body: text?.detail ?? null,
    };
  });
  return {
    kind: "applicant_messages",
    description:
      "the emails this workspace's careers page recorded for the applicant (ADR-0571), rendered from the ledger as they " +
      "were written; the consent-withdrawal link they carried and an interview's address or link are not reproduced " +
      "(the interview records above hold the place)",
    complete: !truncated && unreadable === 0 && attempts.unreadable === 0 && unrendered === 0,
    containsOtherDataSubjects: false,
    items,
  };
}

async function recordDiscussions(
  reads: SubjectAccessSupplementReads,
  tenantId: string,
  own: ReadonlyMap<string, readonly string[]>,
): Promise<SubjectAccessSupplement | null> {
  const channels: DiscussionChannel[] = [];
  let unreadable = 0;
  for (const [entity, ids] of own) {
    const read = await reads.discussionChannels(tenantId, entity, ids);
    channels.push(...read.rows);
    unreadable += read.unreadable;
  }
  if (channels.length === 0 && unreadable === 0) return null;
  const cap = SUBJECT_ACCESS_SUPPLEMENT_ITEM_CAP;
  const messages: DiscussionMessage[] = [];
  for (const chunk of chunks(channels.map((c) => c.id))) {
    const read = await reads.discussionMessages(tenantId, chunk, cap + 1 - messages.length);
    messages.push(...read.rows);
    unreadable += read.unreadable;
    if (messages.length > cap) break;
  }
  const truncated = messages.length > cap;
  const byChannel = new Map(channels.map((c) => [c.id, c]));
  const items = messages.slice(0, cap).map((m) => {
    const channel = byChannel.get(m.channelId);
    return {
      recordEntity: channel?.recordEntity ?? null,
      recordId: channel?.recordId ?? null,
      messageId: m.id,
      inReplyTo: m.threadParentId,
      authorUserId: m.authorId,
      writtenAt: m.createdAt,
      editedAt: m.editedAt,
      // A deleted message's words are gone from the database; that it existed is still said.
      deleted: m.deletedAt !== null,
      body: m.deletedAt !== null ? null : m.body,
    };
  });
  return {
    kind: "record_discussions",
    description:
      "what staff wrote in the team-chat discussion of each of the subject's own records (ADR-0566): personal data of " +
      "the subject and of each author, whose user id is given — review before handing on",
    complete: !truncated && unreadable === 0,
    containsOtherDataSubjects: true,
    items,
  };
}

/**
 * The export's supplement source. `chat` is false where team chat is not mounted, so a deployment
 * without it is not asked to read tables nothing writes. Applicant messages are read only for
 * `Candidate` records — the only records an applicant's email names.
 */
export function buildSubjectAccessSupplements(deps: {
  readonly reads: SubjectAccessSupplementReads;
  readonly render: ApplicantMessageRenderContext;
  readonly chat: boolean;
}): SubjectAccessSupplementSource {
  return async ({ tenantId, sections }) => {
    const own = ownRecordIds(sections);
    const out: SubjectAccessSupplement[] = [];
    const messages = await applicantMessages(
      deps.reads,
      deps.render,
      tenantId,
      own.get(RECRUITING_ENTITY.candidate) ?? [],
    );
    if (messages !== null) out.push(messages);
    if (deps.chat) {
      const discussions = await recordDiscussions(deps.reads, tenantId, own);
      if (discussions !== null) out.push(discussions);
    }
    return out;
  };
}
