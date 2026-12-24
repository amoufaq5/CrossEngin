"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { ChatComposer } from "@/components/ChatComposer";
import { ChatConversation, failureSentence } from "@/components/ChatConversation";
import { ApiError } from "@/lib/request-failure";
import { tr } from "@/lib/i18n";
import { useSchema } from "@/lib/schema";
import { postToRecord, recordDiscussion, type ChatChannel } from "@/lib/team-chat";

// The discussion attached to one record (ADR-0566), mounted on the record page with one line. Who may
// read it is whoever may read the record, which the server asks on every request; a deployment
// without team chat answers 404 and the panel renders nothing.

export function RecordDiscussion({ entity, recordId }: { entity: string; recordId: string }) {
  const { schema } = useSchema();
  const selfId = schema?.viewer?.userId ?? null;
  const [channel, setChannel] = useState<ChatChannel | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "hidden">("loading");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    recordDiscussion(entity, recordId)
      .then((r) => {
        setChannel(r.channel);
        setState("ready");
      })
      .catch((err: unknown) => {
        // Not mounted (404 for the route) or not for this credential: no panel, not an error page.
        if (err instanceof ApiError && (err.status === 404 || err.status === 403))
          setState("hidden");
        else {
          setError(failureSentence(err));
          setState("ready");
        }
      });
  }, [entity, recordId]);

  useEffect(() => {
    setState("loading");
    load();
  }, [load]);

  if (state !== "ready" || selfId === null) return null;

  return (
    <section className="mt-5 rounded-xl border border-line bg-white p-6">
      <div className="mb-3 flex items-center gap-3">
        <h2 className="text-sm font-semibold text-ink">{tr("teamChat.discussion")}</h2>
        <span className="text-xs text-ink-muted">{tr("teamChat.discussionHint")}</span>
        {channel !== null && (
          <Link
            href={`/chat?channel=${channel.id}`}
            className="ms-auto text-xs font-medium text-brand-700 hover:underline"
          >
            {tr("teamChat.openInChat")}
          </Link>
        )}
      </div>
      {error !== null && (
        <p role="alert" className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}
      {channel === null ? (
        <>
          <p className="mb-3 text-sm text-ink-muted">{tr("teamChat.noDiscussionYet")}</p>
          <ChatComposer
            placeholder={tr("teamChat.startDiscussion")}
            onSend={async (body, mentions) => {
              try {
                await postToRecord(entity, recordId, { body, mentions });
                setError(null);
                load();
                return true;
              } catch (err) {
                setError(failureSentence(err));
                return false;
              }
            }}
          />
        </>
      ) : (
        <ChatConversation channelId={channel.id} selfId={selfId} compact />
      )}
    </section>
  );
}
