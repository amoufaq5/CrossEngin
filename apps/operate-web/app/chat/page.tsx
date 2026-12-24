"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ChatConversation, failureSentence } from "@/components/ChatConversation";
import { Topbar } from "@/components/Topbar";
import { formatCount } from "@/lib/format";
import { tr } from "@/lib/i18n";
import { entityByName, slugForEntityName, useSchema, type UiSchema } from "@/lib/schema";
import {
  CHAT_UNREAD_POLL_MS,
  createChannel,
  fetchChannels,
  inviteMember,
  joinChannel,
  leaveChannel,
  listMembers,
  listMessages,
  openDirect,
  personLabel,
  searchMessages,
  searchPeople,
  updateChannel,
  type ChatChannel,
  type ChatMessage,
  type ChatPerson,
} from "@/lib/team-chat";

// Team chat (ADR-0566): the company's channels, direct conversations and the record discussions a
// person follows, with unread figures. Which conversations a person sees is the server's answer —
// a private one is invisible from outside, and a record's discussion disappears with access to the
// record — so this page renders what it is given.

function channelTitle(c: ChatChannel, schema: UiSchema | null, selfId: string | null): string {
  if (c.kind === "public" || c.kind === "private") return `#${c.name ?? ""}`;
  if (c.kind === "record") {
    const label = entityByName(schema, c.recordEntity ?? "")?.singular ?? c.recordEntity ?? "";
    return tr("teamChat.recordTitle", { entity: label, id: c.recordId ?? "" });
  }
  const others = (c.members ?? []).filter((p) => p.userId !== selfId).map(personLabel);
  return others.length > 0 ? others.join(", ") : tr("teamChat.justYou");
}

function PersonPicker({
  onPick,
  exclude,
}: {
  onPick: (p: ChatPerson) => void;
  exclude: ReadonlySet<string>;
}) {
  const [q, setQ] = useState("");
  const [people, setPeople] = useState<ChatPerson[]>([]);
  useEffect(() => {
    let alive = true;
    const timer = window.setTimeout(() => {
      searchPeople(q.trim())
        .then((r) => alive && setPeople(r.people.filter((p) => !exclude.has(p.userId)).slice(0, 8)))
        .catch(() => alive && setPeople([]));
    }, 150);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [q, exclude]);
  return (
    <div>
      <input
        className="field"
        value={q}
        placeholder={tr("teamChat.findPerson")}
        aria-label={tr("teamChat.findPerson")}
        onChange={(e) => setQ(e.target.value)}
      />
      <ul className="mt-1 max-h-48 overflow-auto">
        {people.map((p) => (
          <li key={p.userId}>
            <button
              type="button"
              className="w-full rounded px-2 py-1 text-start text-sm hover:bg-surface-soft"
              onClick={() => onPick(p)}
            >
              {personLabel(p)}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function NewChannelForm({ onCreated }: { onCreated: (c: ChatChannel) => void }) {
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [isPrivate, setPrivate] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="flex flex-col gap-2 rounded-lg border border-line p-3"
      onSubmit={(e) => {
        e.preventDefault();
        createChannel({
          kind: isPrivate ? "private" : "public",
          name: name.trim(),
          ...(topic.trim() !== "" ? { topic: topic.trim() } : {}),
        })
          .then((r) => onCreated(r.channel))
          .catch((err: unknown) => setError(failureSentence(err)));
      }}
    >
      <label className="label" htmlFor="chat-new-name">
        {tr("teamChat.channelName")}
      </label>
      <input
        id="chat-new-name"
        className="field"
        value={name}
        onChange={(e) => setName(e.target.value.toLowerCase())}
        pattern="[a-z0-9][a-z0-9_-]{0,79}"
        required
      />
      <p className="text-[11px] text-ink-faint">{tr("teamChat.channelNameHint")}</p>
      <label className="label" htmlFor="chat-new-topic">
        {tr("teamChat.topicOptional")}
      </label>
      <input
        id="chat-new-topic"
        className="field"
        value={topic}
        maxLength={500}
        onChange={(e) => setTopic(e.target.value)}
      />
      <label className="flex items-center gap-2 text-sm text-ink">
        <input type="checkbox" checked={isPrivate} onChange={(e) => setPrivate(e.target.checked)} />
        {tr("teamChat.privateChannel")}
      </label>
      {error !== null && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
      <button type="submit" className="btn-primary">
        {tr("teamChat.createChannel")}
      </button>
    </form>
  );
}

function NewDirectForm({
  selfId,
  onOpened,
}: {
  selfId: string | null;
  onOpened: (c: ChatChannel) => void;
}) {
  const [chosen, setChosen] = useState<ChatPerson[]>([]);
  const [error, setError] = useState<string | null>(null);
  const exclude = useMemo(
    () => new Set([...(selfId !== null ? [selfId] : []), ...chosen.map((p) => p.userId)]),
    [selfId, chosen],
  );
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line p-3">
      {chosen.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {chosen.map((p) => (
            <li key={p.userId}>
              <button
                type="button"
                className="rounded-full bg-brand-50 px-2 py-0.5 text-xs text-brand-700"
                onClick={() => setChosen((c) => c.filter((x) => x.userId !== p.userId))}
              >
                {tr("teamChat.removePerson", { name: personLabel(p) })}
              </button>
            </li>
          ))}
        </ul>
      )}
      {chosen.length < 7 && (
        <PersonPicker exclude={exclude} onPick={(p) => setChosen((c) => [...c, p])} />
      )}
      {error !== null && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
      <button
        type="button"
        className="btn-primary"
        disabled={chosen.length === 0}
        onClick={() =>
          void openDirect(chosen.map((p) => p.userId))
            .then((r) => onOpened(r.channel))
            .catch((err: unknown) => setError(failureSentence(err)))
        }
      >
        {tr("teamChat.openConversation")}
      </button>
    </div>
  );
}

function ChannelHeader({
  channel,
  schema,
  selfId,
  onChanged,
  onLeft,
}: {
  channel: ChatChannel;
  schema: UiSchema | null;
  selfId: string | null;
  onChanged: () => void;
  onLeft: () => void;
}) {
  const [panel, setPanel] = useState<"none" | "members" | "invite" | "edit">("none");
  const [members, setMembers] = useState<(ChatPerson & { role: string })[]>([]);
  const [topic, setTopic] = useState(channel.topic ?? "");
  const [error, setError] = useState<string | null>(null);
  const named = channel.kind === "public" || channel.kind === "private";
  const slug =
    channel.kind === "record" ? slugForEntityName(schema, channel.recordEntity ?? "") : undefined;

  useEffect(() => {
    setPanel("none");
    setTopic(channel.topic ?? "");
    setError(null);
  }, [channel.id, channel.topic]);

  useEffect(() => {
    if (panel !== "members") return;
    listMembers(channel.id)
      .then((r) => setMembers(r.members))
      .catch((err: unknown) => setError(failureSentence(err)));
  }, [panel, channel.id]);

  return (
    <div className="mb-3 border-b border-line pb-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold text-ink">{channelTitle(channel, schema, selfId)}</h2>
        {channel.kind === "private" && (
          <span className="rounded bg-surface-soft px-1.5 text-[11px] text-ink-muted">
            {tr("teamChat.private")}
          </span>
        )}
        {slug !== undefined && (
          <Link
            href={`/e/${slug}/${encodeURIComponent(channel.recordId ?? "")}`}
            className="text-xs font-medium text-brand-700 hover:underline"
          >
            {tr("teamChat.openRecord")}
          </Link>
        )}
        <div className="ms-auto flex gap-2">
          {channel.kind !== "record" && (
            <button
              type="button"
              className="btn-ghost text-xs"
              onClick={() => setPanel(panel === "members" ? "none" : "members")}
            >
              {tr("teamChat.members")}
            </button>
          )}
          {named && channel.member && (
            <button
              type="button"
              className="btn-ghost text-xs"
              onClick={() => setPanel(panel === "invite" ? "none" : "invite")}
            >
              {tr("teamChat.addPeople")}
            </button>
          )}
          {named && channel.role === "owner" && (
            <button
              type="button"
              className="btn-ghost text-xs"
              onClick={() => setPanel(panel === "edit" ? "none" : "edit")}
            >
              {tr("teamChat.editTopic")}
            </button>
          )}
          {channel.member && (
            <button
              type="button"
              className="btn-ghost text-xs"
              onClick={() =>
                void leaveChannel(channel.id)
                  .then(onLeft)
                  .catch((err: unknown) => setError(failureSentence(err)))
              }
            >
              {tr("teamChat.leave")}
            </button>
          )}
        </div>
      </div>
      {channel.topic !== null && (
        <p className="mt-1 text-sm text-ink-muted" dir="auto">
          {channel.topic}
        </p>
      )}
      {error !== null && (
        <p role="alert" className="mt-2 text-xs text-red-700">
          {error}
        </p>
      )}
      {panel === "members" && (
        <ul className="mt-2 flex flex-wrap gap-2 text-sm">
          {members.map((m) => (
            <li key={m.userId} className="rounded-full bg-surface-soft px-2 py-0.5">
              {personLabel(m)}
              {m.role === "owner" && (
                <span className="ms-1 text-[11px] text-ink-faint">{tr("teamChat.owner")}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {panel === "invite" && (
        <div className="mt-2 max-w-sm">
          <PersonPicker
            exclude={new Set(selfId !== null ? [selfId] : [])}
            onPick={(p) =>
              void inviteMember(channel.id, p.userId)
                .then(() => {
                  setPanel("none");
                  onChanged();
                })
                .catch((err: unknown) => setError(failureSentence(err)))
            }
          />
        </div>
      )}
      {panel === "edit" && (
        <form
          className="mt-2 flex max-w-lg gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            updateChannel(channel.id, { topic: topic.trim() === "" ? null : topic.trim() })
              .then(() => {
                setPanel("none");
                onChanged();
              })
              .catch((err: unknown) => setError(failureSentence(err)));
          }}
        >
          <input
            className="field"
            value={topic}
            maxLength={500}
            aria-label={tr("teamChat.topicOptional")}
            onChange={(e) => setTopic(e.target.value)}
          />
          <button type="submit" className="btn-primary">
            {tr("common.save")}
          </button>
        </form>
      )}
    </div>
  );
}

function ChannelButton({
  channel,
  title,
  selected,
  onSelect,
}: {
  channel: ChatChannel;
  title: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const unread = channel.unread ?? 0;
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className={`flex w-full items-center rounded-lg px-2 py-1.5 text-start text-sm ${
          selected
            ? "bg-brand-50 font-semibold text-brand-700"
            : unread > 0
              ? "font-semibold text-ink hover:bg-surface-soft"
              : "text-ink-muted hover:bg-surface-soft"
        }`}
      >
        <span className="truncate">{title}</span>
        {unread > 0 && (
          <span className="ms-auto rounded-full bg-brand px-1.5 text-[11px] font-semibold text-white">
            {formatCount(unread)}
          </span>
        )}
      </button>
    </li>
  );
}

export default function ChatPage() {
  const { schema } = useSchema();
  const selfId = schema?.viewer?.userId ?? null;
  const [channels, setChannels] = useState<ChatChannel[]>([]);
  const [publicChannels, setPublicChannels] = useState<ChatChannel[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [opened, setOpened] = useState<ChatChannel | null>(null);
  const [form, setForm] = useState<"none" | "channel" | "direct" | "browse">("none");
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ message: ChatMessage; channel: ChatChannel }[] | null>(
    null,
  );

  const refresh = useCallback(() => {
    fetchChannels()
      .then((r) => {
        setChannels(r.channels);
        setPublicChannels(r.publicChannels);
        setError(null);
      })
      .catch((err: unknown) => setError(failureSentence(err)));
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setSelectedId(params.get("channel"));
    setHighlight(params.get("message"));
    refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, CHAT_UNREAD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  function select(id: string, message: string | null = null): void {
    setSelectedId(id);
    setHighlight(message);
    setResults(null);
    window.history.replaceState(
      null,
      "",
      `/chat?channel=${id}${message !== null ? `&message=${message}` : ""}`,
    );
  }

  // A conversation opened from a link or a search result may be one the person has not joined (a
  // public channel, a record discussion): it is shown from the list when it is there, else read on its
  // own.
  const selected =
    channels.find((c) => c.id === selectedId) ??
    publicChannels.find((c) => c.id === selectedId) ??
    (opened?.id === selectedId ? opened : null);
  useEffect(() => {
    if (selectedId === null || selected !== null) return;
    let alive = true;
    listMessages(selectedId, { limit: 1 })
      .then((page) => alive && setOpened(page.channel))
      .catch((err: unknown) => alive && setError(failureSentence(err)));
    return () => {
      alive = false;
    };
  }, [selectedId, selected]);

  const named = channels.filter((c) => c.kind === "public" || c.kind === "private");
  const direct = channels.filter((c) => c.kind === "direct");
  const records = channels.filter((c) => c.kind === "record");

  return (
    <>
      <Topbar title={tr("teamChat.title")} subtitle={tr("teamChat.subtitle")} />
      <div className="flex min-h-[70vh] flex-col gap-4 p-4 md:flex-row">
        <nav
          className="flex w-full shrink-0 flex-col gap-4 md:w-72"
          aria-label={tr("teamChat.conversations")}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (query.trim().length < 2) return;
              searchMessages(query.trim())
                .then((r) => setResults(r.results))
                .catch((err: unknown) => setError(failureSentence(err)));
            }}
          >
            <input
              className="field"
              type="search"
              value={query}
              placeholder={tr("teamChat.searchMessages")}
              aria-label={tr("teamChat.searchMessages")}
              onChange={(e) => setQuery(e.target.value)}
            />
          </form>
          {error !== null && (
            <p role="alert" className="text-xs text-red-700">
              {error}
            </p>
          )}

          <section>
            <div className="mb-1 flex items-center">
              <h3 className="label">{tr("teamChat.channels")}</h3>
              <button
                type="button"
                className="ms-auto text-xs text-brand-700 hover:underline"
                onClick={() => setForm(form === "browse" ? "none" : "browse")}
              >
                {tr("teamChat.browse")}
              </button>
              <button
                type="button"
                className="ms-2 text-xs text-brand-700 hover:underline"
                onClick={() => setForm(form === "channel" ? "none" : "channel")}
              >
                {tr("teamChat.newChannel")}
              </button>
            </div>
            {form === "channel" && (
              <NewChannelForm
                onCreated={(c) => {
                  setForm("none");
                  refresh();
                  select(c.id);
                }}
              />
            )}
            {form === "browse" && (
              <ul className="mb-2 rounded-lg border border-line p-2">
                {publicChannels.length === 0 && (
                  <li className="text-xs text-ink-muted">{tr("teamChat.noOtherChannels")}</li>
                )}
                {publicChannels.map((c) => (
                  <li key={c.id} className="flex items-center gap-2 py-0.5 text-sm">
                    <button
                      type="button"
                      className="truncate text-start text-ink hover:underline"
                      onClick={() => select(c.id)}
                    >
                      {channelTitle(c, schema, selfId)}
                    </button>
                    <button
                      type="button"
                      className="ms-auto text-xs text-brand-700 hover:underline"
                      onClick={() =>
                        void joinChannel(c.id)
                          .then(() => {
                            refresh();
                            select(c.id);
                          })
                          .catch((err: unknown) => setError(failureSentence(err)))
                      }
                    >
                      {tr("teamChat.join")}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <ul>
              {named.map((c) => (
                <ChannelButton
                  key={c.id}
                  channel={c}
                  title={channelTitle(c, schema, selfId)}
                  selected={c.id === selectedId}
                  onSelect={() => select(c.id)}
                />
              ))}
            </ul>
          </section>

          <section>
            <div className="mb-1 flex items-center">
              <h3 className="label">{tr("teamChat.directMessages")}</h3>
              <button
                type="button"
                className="ms-auto text-xs text-brand-700 hover:underline"
                onClick={() => setForm(form === "direct" ? "none" : "direct")}
              >
                {tr("teamChat.newMessage")}
              </button>
            </div>
            {form === "direct" && (
              <NewDirectForm
                selfId={selfId}
                onOpened={(c) => {
                  setForm("none");
                  refresh();
                  select(c.id);
                }}
              />
            )}
            <ul>
              {direct.map((c) => (
                <ChannelButton
                  key={c.id}
                  channel={c}
                  title={channelTitle(c, schema, selfId)}
                  selected={c.id === selectedId}
                  onSelect={() => select(c.id)}
                />
              ))}
            </ul>
          </section>

          {records.length > 0 && (
            <section>
              <h3 className="label mb-1">{tr("teamChat.recordDiscussions")}</h3>
              <ul>
                {records.map((c) => (
                  <ChannelButton
                    key={c.id}
                    channel={c}
                    title={channelTitle(c, schema, selfId)}
                    selected={c.id === selectedId}
                    onSelect={() => select(c.id)}
                  />
                ))}
              </ul>
            </section>
          )}
        </nav>

        <main className="card flex min-w-0 flex-1 flex-col p-4">
          {results !== null ? (
            <div>
              <div className="mb-2 flex items-center">
                <h2 className="text-base font-bold text-ink">
                  {tr("teamChat.searchResults", { count: results.length })}
                </h2>
                <button
                  type="button"
                  className="ms-auto text-xs text-ink-muted hover:text-ink"
                  onClick={() => setResults(null)}
                >
                  {tr("common.close")}
                </button>
              </div>
              <ul className="flex flex-col gap-2">
                {results.map((r) => (
                  <li key={r.message.id}>
                    <button
                      type="button"
                      className="w-full rounded-lg border border-line px-3 py-2 text-start hover:bg-surface-soft"
                      onClick={() => select(r.channel.id, r.message.id)}
                    >
                      <span className="text-xs text-ink-faint">
                        {channelTitle(r.channel, schema, selfId)}
                      </span>
                      <span className="block text-sm text-ink" dir="auto">
                        <span className="font-semibold">
                          {r.message.authorName ?? tr("teamChat.someone")}
                        </span>
                        {tr("teamChat.resultSeparator")}
                        {r.message.body ?? ""}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : selected !== null && selectedId !== null ? (
            <>
              <ChannelHeader
                channel={selected}
                schema={schema}
                selfId={selfId}
                onChanged={refresh}
                onLeft={() => {
                  setSelectedId(null);
                  refresh();
                }}
              />
              <ChatConversation
                key={selectedId}
                channelId={selectedId}
                selfId={selfId}
                highlightMessageId={highlight}
                onActivity={refresh}
              />
            </>
          ) : (
            <p className="m-auto text-sm text-ink-muted">{tr("teamChat.pickConversation")}</p>
          )}
        </main>
      </div>
    </>
  );
}
