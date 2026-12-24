"use client";

import { useEffect, useRef, useState } from "react";

import { tr } from "@/lib/i18n";
import {
  CHAT_MESSAGE_MAX_CHARS,
  applyMention,
  mentionAt,
  mentionsIn,
  personLabel,
  searchPeople,
  type ChatPerson,
} from "@/lib/team-chat";

// The message box (ADR-0566). Typing `@` and part of a name offers the company's people; a person
// picked from the list is mentioned, and one whose `@Name` is still in the text when the message is
// sent gets an in-app notice. A name typed by hand and never picked mentions nobody.

export function ChatComposer({
  onSend,
  placeholder,
  initialText = "",
  submitLabel,
  onCancel,
}: {
  onSend: (body: string, mentions: string[]) => Promise<boolean>;
  placeholder?: string;
  initialText?: string;
  submitLabel?: string;
  onCancel?: () => void;
}) {
  const [text, setText] = useState(initialText);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<Map<string, string>>(new Map());
  const [suggestions, setSuggestions] = useState<ChatPerson[]>([]);
  const [mention, setMention] = useState<{ start: number; term: string } | null>(null);
  const [active, setActive] = useState(0);
  const area = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (mention === null) {
      setSuggestions([]);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      searchPeople(mention.term)
        .then((r) => alive && (setSuggestions(r.people.slice(0, 8)), setActive(0)))
        .catch(() => alive && setSuggestions([]));
    }, 150);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [mention]);

  function onChange(value: string, caret: number): void {
    setText(value);
    setMention(mentionAt(value, caret));
  }

  function pick(p: ChatPerson): void {
    if (mention === null || area.current === null) return;
    const label = personLabel(p);
    const caret = area.current.selectionStart ?? text.length;
    const next = applyMention(text, mention.start, caret, label);
    setText(next.text);
    setPicked((prev) => new Map(prev).set(p.userId, label));
    setMention(null);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(next.caret, next.caret);
    });
  }

  async function send(): Promise<void> {
    const body = text.trim();
    if (body === "" || busy) return;
    setBusy(true);
    const ok = await onSend(body, mentionsIn(body, picked));
    setBusy(false);
    if (ok) {
      setText("");
      setPicked(new Map());
      setMention(null);
    }
  }

  return (
    <div className="relative">
      {suggestions.length > 0 && (
        <ul
          role="listbox"
          aria-label={tr("teamChat.mentionSuggestions")}
          className="absolute bottom-full start-0 z-20 mb-1 max-h-56 w-72 overflow-auto rounded-lg border border-line bg-white py-1 shadow-lg"
        >
          {suggestions.map((p, i) => (
            <li key={p.userId}>
              <button
                type="button"
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(p);
                }}
                className={`block w-full px-3 py-1.5 text-start text-sm ${i === active ? "bg-brand-50 text-brand-700" : "text-ink hover:bg-surface-soft"}`}
              >
                <span className="font-medium">{personLabel(p)}</span>
                {p.displayName !== null && (
                  <span className="ms-2 text-xs text-ink-faint">{p.email}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-2">
        <textarea
          ref={area}
          value={text}
          rows={2}
          maxLength={CHAT_MESSAGE_MAX_CHARS}
          placeholder={placeholder ?? tr("teamChat.writeMessage")}
          aria-label={placeholder ?? tr("teamChat.writeMessage")}
          className="field min-h-[2.5rem] flex-1 resize-y"
          onChange={(e) =>
            onChange(e.target.value, e.target.selectionStart ?? e.target.value.length)
          }
          onKeyDown={(e) => {
            if (suggestions.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => (a + 1) % suggestions.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => (a - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                const p = suggestions[active];
                if (p !== undefined) {
                  e.preventDefault();
                  pick(p);
                  return;
                }
              }
              if (e.key === "Escape") {
                setMention(null);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
            if (e.key === "Escape" && onCancel !== undefined) onCancel();
          }}
        />
        <div className="flex flex-col gap-1">
          <button
            type="button"
            className="btn-primary"
            disabled={busy || text.trim() === ""}
            onClick={() => void send()}
          >
            {submitLabel ?? tr("teamChat.send")}
          </button>
          {onCancel !== undefined && (
            <button type="button" className="btn-ghost text-xs" onClick={onCancel}>
              {tr("common.cancel")}
            </button>
          )}
        </div>
      </div>
      <p className="mt-1 text-[11px] text-ink-faint">{tr("teamChat.composerHint")}</p>
    </div>
  );
}
