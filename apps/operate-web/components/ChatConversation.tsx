"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { ChatComposer } from "@/components/ChatComposer";
import { tr, uiIntlTag } from "@/lib/i18n";
import { explainRefusal } from "@/lib/refusal-explain";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import {
  CHAT_MESSAGE_POLL_MS,
  deleteMessage,
  editMessage,
  listMessages,
  markRead,
  mergeMessages,
  postMessage,
  type ChatMessage,
} from "@/lib/team-chat";

// One conversation's messages, its composer, and the thread beside a message (ADR-0566). While the
// page is visible it asks every few seconds for what changed since the last answer — new messages,
// edits, deletions and reply counts — through the same route and the same checks as the first load,
// so a person who loses access stops seeing the conversation at the next poll.

export function failureSentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(uiIntlTag(), { dateStyle: "short", timeStyle: "short" });
}

function MessageRow({
  message,
  selfId,
  highlighted,
  onOpenThread,
  onChanged,
  onError,
}: {
  message: ChatMessage;
  selfId: string | null;
  highlighted: boolean;
  onOpenThread?: (m: ChatMessage) => void;
  onChanged: (m: ChatMessage) => void;
  onError: (sentence: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const own = selfId !== null && message.authorId === selfId && message.deletedAt === null;
  return (
    <li
      id={`chat-message-${message.id}`}
      className={`group rounded-lg px-3 py-2 ${highlighted ? "bg-amber-50" : "hover:bg-surface-soft"}`}
    >
      <div className="flex items-baseline gap-2">
        <span className="text-sm font-semibold text-ink">
          {message.authorName ?? tr("teamChat.someone")}
        </span>
        <span className="text-[11px] text-ink-faint">{when(message.createdAt)}</span>
        {message.editedAt !== null && message.deletedAt === null && (
          <span className="text-[11px] text-ink-faint">{tr("teamChat.edited")}</span>
        )}
        {own && !editing && (
          <span className="ms-auto hidden gap-2 group-hover:flex">
            <button
              type="button"
              className="text-xs text-ink-muted hover:text-brand-700"
              onClick={() => setEditing(true)}
            >
              {tr("common.edit")}
            </button>
            <button
              type="button"
              className="text-xs text-ink-muted hover:text-brand-700"
              onClick={() => {
                if (!window.confirm(tr("teamChat.confirmDelete"))) return;
                deleteMessage(message.id)
                  .then((r) => onChanged(r.message))
                  .catch((err: unknown) => onError(failureSentence(err)));
              }}
            >
              {tr("teamChat.delete")}
            </button>
          </span>
        )}
      </div>
      {editing ? (
        <div className="mt-1">
          <ChatComposer
            initialText={message.body ?? ""}
            submitLabel={tr("common.save")}
            onCancel={() => setEditing(false)}
            onSend={async (body, mentions) => {
              try {
                // Mentions already in the message are kept; a newly picked one is added.
                const all = [...new Set([...message.mentions, ...mentions])];
                const r = await editMessage(message.id, body, all);
                onChanged(r.message);
                setEditing(false);
                return true;
              } catch (err) {
                onError(failureSentence(err));
                return false;
              }
            }}
          />
        </div>
      ) : message.body === null ? (
        <p className="text-sm italic text-ink-faint">{tr("teamChat.deleted")}</p>
      ) : (
        <p className="whitespace-pre-wrap break-words text-sm text-ink" dir="auto">
          {message.body}
        </p>
      )}
      {onOpenThread !== undefined && message.threadParentId === null && (
        <button
          type="button"
          className="mt-1 text-xs font-medium text-brand-700 hover:underline"
          onClick={() => onOpenThread(message)}
        >
          {message.replyCount > 0
            ? tr("teamChat.replies", { count: message.replyCount })
            : tr("teamChat.reply")}
        </button>
      )}
    </li>
  );
}

export function ChatConversation({
  channelId,
  selfId,
  highlightMessageId = null,
  compact = false,
  onActivity,
}: {
  channelId: string;
  selfId: string | null;
  highlightMessageId?: string | null;
  compact?: boolean;
  /** Called after this conversation's read position moves, so a list can refresh its badges. */
  onActivity?: () => void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [thread, setThread] = useState<ChatMessage | null>(null);
  const [replies, setReplies] = useState<ChatMessage[]>([]);
  const cursor = useRef(0);
  const threadRef = useRef<ChatMessage | null>(null);
  const bottom = useRef<HTMLDivElement | null>(null);

  const read = useCallback(() => {
    markRead(channelId)
      .then(() => onActivity?.())
      .catch(() => undefined);
  }, [channelId, onActivity]);

  useEffect(() => {
    let alive = true;
    setMessages([]);
    setThread(null);
    setLoaded(false);
    setError(null);
    listMessages(channelId)
      .then((page) => {
        if (!alive) return;
        setMessages([...page.messages]);
        setHasMore(page.hasMore);
        cursor.current = page.cursor;
        setLoaded(true);
        read();
      })
      .catch((err: unknown) => alive && (setError(failureSentence(err)), setLoaded(true)));
    return () => {
      alive = false;
    };
  }, [channelId, read]);

  // Poll for changes while the page is visible.
  useEffect(() => {
    let alive = true;
    const tick = (): void => {
      if (document.visibilityState !== "visible") return;
      listMessages(channelId, { changedAfter: cursor.current })
        .then((page) => {
          if (!alive) return;
          cursor.current = Math.max(cursor.current, page.cursor);
          if (page.messages.length === 0) return;
          const top = page.messages.filter((m) => m.threadParentId === null);
          const open = threadRef.current;
          const inThread =
            open === null ? [] : page.messages.filter((m) => m.threadParentId === open.id);
          if (top.length > 0) setMessages((prev) => mergeMessages(prev, top));
          if (inThread.length > 0) setReplies((prev) => mergeMessages(prev, inThread));
          if (page.messages.some((m) => m.authorId !== selfId)) read();
          setError(null);
        })
        .catch((err: unknown) => alive && setError(failureSentence(err)));
    };
    const timer = window.setInterval(tick, CHAT_MESSAGE_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [channelId, selfId, read]);

  useEffect(() => {
    if (highlightMessageId !== null) {
      document
        .getElementById(`chat-message-${highlightMessageId}`)
        ?.scrollIntoView({ block: "center" });
    } else if (!compact) {
      bottom.current?.scrollIntoView({ block: "end" });
    }
  }, [messages.length, highlightMessageId, compact]);

  function openThread(m: ChatMessage): void {
    setThread(m);
    threadRef.current = m;
    setReplies([]);
    listMessages(channelId, { thread: m.id })
      .then((page) => setReplies([...page.messages]))
      .catch((err: unknown) => setError(failureSentence(err)));
  }

  function changed(m: ChatMessage): void {
    if (m.threadParentId === null) setMessages((prev) => mergeMessages(prev, [m]));
    else setReplies((prev) => mergeMessages(prev, [m]));
    if (thread !== null && m.id === thread.id) setThread(m);
  }

  async function send(body: string, mentions: string[], threadParentId?: string): Promise<boolean> {
    try {
      const r = await postMessage(channelId, {
        body,
        mentions,
        ...(threadParentId !== undefined ? { threadParentId } : {}),
      });
      changed(r.message);
      if (threadParentId !== undefined) {
        setMessages((prev) =>
          prev.map((m) => (m.id === threadParentId ? { ...m, replyCount: m.replyCount + 1 } : m)),
        );
      }
      setError(null);
      return true;
    } catch (err) {
      setError(failureSentence(err));
      return false;
    }
  }

  function loadOlder(): void {
    const first = messages[0];
    if (first === undefined) return;
    listMessages(channelId, { before: first.seq })
      .then((page) => {
        setMessages((prev) => mergeMessages(prev, page.messages));
        setHasMore(page.hasMore);
      })
      .catch((err: unknown) => setError(failureSentence(err)));
  }

  return (
    <div className={`flex gap-4 ${compact ? "flex-col" : "min-h-0 flex-1"}`}>
      <div className="flex min-w-0 flex-1 flex-col">
        {error !== null && (
          <p role="alert" className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
            {error}
          </p>
        )}
        <div className={`${compact ? "max-h-96" : "flex-1"} overflow-y-auto`}>
          {hasMore && (
            <button type="button" className="btn-ghost mb-2 text-xs" onClick={loadOlder}>
              {tr("teamChat.olderMessages")}
            </button>
          )}
          {loaded && messages.length === 0 && error === null && (
            <p className="px-3 py-4 text-sm text-ink-muted">{tr("teamChat.noMessagesYet")}</p>
          )}
          <ul className="flex flex-col gap-0.5">
            {messages.map((m) => (
              <MessageRow
                key={m.id}
                message={m}
                selfId={selfId}
                highlighted={m.id === highlightMessageId}
                onOpenThread={openThread}
                onChanged={changed}
                onError={setError}
              />
            ))}
          </ul>
          <div ref={bottom} />
        </div>
        <div className="mt-3">
          <ChatComposer onSend={(body, mentions) => send(body, mentions)} />
        </div>
      </div>
      {thread !== null && (
        <aside
          className={`${compact ? "" : "w-80 shrink-0 border-s border-line ps-4"} flex flex-col`}
        >
          <div className="mb-2 flex items-center">
            <h3 className="text-sm font-semibold text-ink">{tr("teamChat.thread")}</h3>
            <button
              type="button"
              className="ms-auto text-xs text-ink-muted hover:text-ink"
              onClick={() => {
                setThread(null);
                threadRef.current = null;
              }}
            >
              {tr("common.close")}
            </button>
          </div>
          <ul className="flex flex-col gap-0.5 border-b border-line pb-2">
            <MessageRow
              message={thread}
              selfId={selfId}
              highlighted={false}
              onChanged={changed}
              onError={setError}
            />
          </ul>
          <ul className="flex max-h-96 flex-col gap-0.5 overflow-y-auto py-2">
            {replies.map((m) => (
              <MessageRow
                key={m.id}
                message={m}
                selfId={selfId}
                highlighted={false}
                onChanged={changed}
                onError={setError}
              />
            ))}
          </ul>
          <ChatComposer
            placeholder={tr("teamChat.replyInThread")}
            onSend={(body, mentions) => send(body, mentions, thread.id)}
          />
        </aside>
      )}
    </div>
  );
}
