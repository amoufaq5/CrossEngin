"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  completeBankFeed,
  connectionOfReturn,
  loadWidget,
  PLAID_SESSION_KEY,
  returnedFields,
} from "@/lib/bank-feeds";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { tr } from "@/lib/i18n";

// Where a provider returns the browser after the bank's consent (ADR-0616). It sends what came back
// to the server, which decides whether the connection is made; nothing here interprets a code or a
// token. A Plaid OAuth bank returns here too, and Link is resumed with the token saved before it left.

type Phase = "working" | "done" | "failed" | "unknown" | "later";

interface PlaidResume {
  readonly connectionId: string;
  readonly linkToken: string;
}

export default function BankFeedReturnPage() {
  const [phase, setPhase] = useState<Phase>("working");
  const [detail, setDetail] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params: Record<string, string> = {};
    new URLSearchParams(window.location.search).forEach((v, k) => {
      params[k] = v;
    });
    const plaidRaw = sessionStorage.getItem(PLAID_SESSION_KEY);
    let plaid: PlaidResume | null = null;
    try {
      plaid = plaidRaw === null ? null : (JSON.parse(plaidRaw) as PlaidResume);
    } catch {
      plaid = null;
    }

    const finish = (connectionId: string, returned: Readonly<Record<string, string>>): void => {
      completeBankFeed(connectionId, returned)
        .then(() => setPhase("done"))
        .catch((err: unknown) => {
          const explained = explainRefusal(err);
          // A provider that confirms later (Lean names the entity by webhook) answers 503; that is
          // not a failure, and the connection finishes on its own.
          if (err instanceof ApiError && err.status === 503) setPhase("later");
          else setPhase("failed");
          setDetail(
            explained !== null
              ? `${explained.what} ${explained.fix}`
              : requestFailureSentence(classifyRequestFailure(err)),
          );
        });
    };

    if (params["oauth_state_id"] !== undefined && plaid !== null) {
      const resume = plaid;
      loadWidget("plaid")
        .then(() => {
          const global = (
            window as unknown as {
              Plaid?: {
                create(c: {
                  token: string;
                  receivedRedirectUri: string;
                  onSuccess: (t: string) => void;
                  onExit: () => void;
                }): { open(): void };
              };
            }
          ).Plaid;
          if (global === undefined) throw new Error("plaid");
          global
            .create({
              token: resume.linkToken,
              receivedRedirectUri: window.location.href,
              onSuccess: (publicToken) => {
                sessionStorage.removeItem(PLAID_SESSION_KEY);
                finish(resume.connectionId, { public_token: publicToken });
              },
              onExit: () => setPhase("failed"),
            })
            .open();
        })
        .catch(() => {
          setPhase("failed");
          setDetail(tr("bankFeeds.plaidWidgetFailed"));
        });
      return;
    }

    const connectionId = connectionOfReturn(params, null);
    if (connectionId === null) {
      setPhase("unknown");
      return;
    }
    if (params["outcome"] === "failure" || params["error"] !== undefined) {
      setPhase("failed");
      return;
    }
    finish(connectionId, returnedFields(params));
  }, []);

  const text: Readonly<Record<Phase, string>> = {
    working: tr("bankFeeds.returnWorking"),
    done: tr("bankFeeds.returnDone"),
    failed: tr("bankFeeds.returnFailed"),
    unknown: tr("bankFeeds.returnUnknown"),
    later: tr("bankFeeds.returnLater"),
  };

  return (
    <div>
      <Topbar title={tr("bankFeeds.returnTitle")} />
      <div className="space-y-3 p-6 text-sm">
        <p className="text-ink">{text[phase]}</p>
        {detail !== null && <p className="text-ink-muted">{detail}</p>}
        {phase !== "working" && (
          <Link href="/bank/feeds" className="text-brand-700 hover:underline">
            {tr("bankFeeds.goToFeeds")}
          </Link>
        )}
      </div>
    </div>
  );
}
