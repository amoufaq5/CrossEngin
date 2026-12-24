"use client";

import { LanguageSwitch } from "@/components/LanguageSwitch";
import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from "react";

import { LOGIN_PATH } from "@/lib/session";
import { tr, trn } from "@/lib/i18n";

/**
 * A prospective customer asks for a workspace (ADR-0464). Nothing is created by this form: the
 * request waits until a platform operator approves it, and the password is then handed over out of
 * band, because this deployment has no mail channel.
 */

interface Terms {
  readonly open: boolean;
  readonly termsVersion: string | null;
  readonly termsUrl: string | null;
  readonly privacyUrl: string | null;
  readonly ttlHours?: number | null;
  readonly retentionDays?: number | null;
}

type TermsState =
  | { readonly kind: "loading" }
  | { readonly kind: "unreachable"; readonly message: string }
  | { readonly kind: "closed" }
  | {
      readonly kind: "open";
      readonly version: string;
      readonly termsUrl: string;
      readonly privacyUrl: string;
      readonly ttlHours: number | null;
      readonly retentionDays: number | null;
    };

type FieldName = "companyName" | "contactName" | "email" | "requestedSlug" | "message";

/** The server's slug rule, so a typo is caught before it costs a round trip. The server decides. */
const SLUG_RE = /^[a-z][a-z0-9-]{1,48}$/;

/** Laxer than the server's check, so it can never refuse an address the server would accept. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MESSAGE_MAX = 2000;

function readTerms(raw: unknown): TermsState {
  if (raw === null || typeof raw !== "object") return { kind: "closed" };
  const t = raw as Partial<Terms>;
  if (t.open !== true) return { kind: "closed" };
  if (
    typeof t.termsVersion !== "string" ||
    typeof t.termsUrl !== "string" ||
    typeof t.privacyUrl !== "string"
  ) {
    return { kind: "closed" };
  }
  return {
    kind: "open",
    version: t.termsVersion,
    termsUrl: t.termsUrl,
    privacyUrl: t.privacyUrl,
    ttlHours: wholeOrNull(t.ttlHours),
    retentionDays: wholeOrNull(t.retentionDays),
  };
}

function wholeOrNull(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? raw : null;
}

/**
 * The retention sentence, from the figures this deployment reports. A server that does not report
 * one (an older build) gets "a limited time" rather than a number written into the page, because
 * the notice is a statement about what this deployment does and a figure nobody read from it is a
 * statement nobody checked.
 */
function retentionSentence(retentionDays: number | null, ttlHours: number | null): string {
  const decided =
    retentionDays === null
      ? tr("requestAccess.limitedTimeAfterDecision")
      : tr("requestAccess.afterDecision", { count: retentionDays });
  const undecided =
    ttlHours === null
      ? tr("requestAccess.afterLimitedTime")
      : tr("requestAccess.afterHours", { count: ttlHours });
  return tr("requestAccess.requestNobodyDecidesDeletedOne", { undecided, decided });
}

export default function RequestAccessPage(): ReactElement {
  const [terms, setTerms] = useState<TermsState>({ kind: "loading" });
  const [companyName, setCompanyName] = useState("");
  const [contactName, setContactName] = useState("");
  const [email, setEmail] = useState("");
  const [requestedSlug, setRequestedSlug] = useState("");
  const [message, setMessage] = useState("");
  const [accepted, setAccepted] = useState(false);
  // The honeypot. A person never sees it; a form-filling bot does, and the server answers a filled
  // one exactly as it answers a real request, storing nothing.
  // Named so a form-filling bot reads it as a real field and an autofill heuristic does not (a
  // `website` field is one a browser may fill for a person, which would silently drop their request).
  const [honeypot, setHoneypot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ReadonlySet<FieldName>>(new Set());
  const [received, setReceived] = useState<string | null>(null);

  const loadTerms = useCallback(async (): Promise<void> => {
    setTerms({ kind: "loading" });
    try {
      const res = await fetch("/api/request-access/terms", {
        headers: { accept: "application/json" },
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const msg =
          body !== null &&
          typeof body === "object" &&
          typeof (body as { message?: unknown }).message === "string"
            ? (body as { message: string }).message
            : tr("requestAccess.serverCouldNotReachedTry");
        setTerms({ kind: "unreachable", message: msg });
        return;
      }
      setTerms(readTerms(body));
    } catch {
      setTerms({ kind: "unreachable", message: tr("common.couldNotReachServerCheck") });
    }
  }, []);

  useEffect(() => {
    void loadTerms();
  }, [loadTerms]);

  function validate(): ReadonlySet<FieldName> {
    const bad = new Set<FieldName>();
    if (companyName.trim() === "" || companyName.trim().length > 200) bad.add("companyName");
    if (contactName.trim() === "" || contactName.trim().length > 200) bad.add("contactName");
    if (!EMAIL_RE.test(email.trim()) || email.trim().length > 254) bad.add("email");
    if (requestedSlug.trim() !== "" && !SLUG_RE.test(requestedSlug.trim()))
      bad.add("requestedSlug");
    if (message.length > MESSAGE_MAX) bad.add("message");
    return bad;
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || terms.kind !== "open") return;
    const bad = validate();
    setFieldErrors(bad);
    if (bad.size > 0) {
      setError(tr("common.pleaseFixHighlightedFields"));
      return;
    }
    if (!accepted) {
      setError(tr("requestAccess.acceptTermsSendRequest"));
      return;
    }
    setBusy(true);
    setError(null);

    // Built up rather than sent with empty strings: the server parses the body strictly, and an
    // optional field left blank is a field not supplied.
    const body: Record<string, unknown> = {
      companyName: companyName.trim(),
      contactName: contactName.trim(),
      email: email.trim(),
      termsVersion: terms.version,
      termsAccepted: true,
    };
    if (requestedSlug.trim() !== "") body["requestedSlug"] = requestedSlug.trim();
    if (message.trim() !== "") body["message"] = message;
    if (honeypot !== "") body["ce_hp_extra"] = honeypot;

    let res: Response;
    try {
      res = await fetch("/api/request-access", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      setError(tr("common.couldNotReachServerCheck"));
      setBusy(false);
      return;
    }

    const answer: unknown = await res.json().catch(() => null);
    const doc =
      answer !== null && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
    const text =
      typeof doc["message"] === "string"
        ? doc["message"]
        : tr("requestAccess.yourRequestCouldNotSubmitted");
    if (res.status === 202) {
      setReceived(text);
      setBusy(false);
      return;
    }
    const code = typeof doc["code"] === "string" ? doc["code"] : "";
    if (code === "terms_changed") {
      // The version on screen is stale; the customer has to see and accept the current one.
      setAccepted(false);
      void loadTerms();
    }
    if (code === "intake_closed") setTerms({ kind: "closed" });
    if (code === "slug_reserved") setFieldErrors(new Set<FieldName>(["requestedSlug"]));
    const fields = Array.isArray(doc["fields"]) ? (doc["fields"] as readonly unknown[]) : [];
    const known = fields.filter(
      (f): f is FieldName =>
        f === "companyName" ||
        f === "contactName" ||
        f === "email" ||
        f === "requestedSlug" ||
        f === "message",
    );
    if (known.length > 0) setFieldErrors(new Set(known));
    const retry = res.headers.get("retry-after");
    setError(
      retry !== null && /^\d+$/.test(retry)
        ? tr("requestAccess.retryAboutS", { text, retry })
        : text,
    );
    setBusy(false);
  }

  const invalid = (f: FieldName): boolean => fieldErrors.has(f);

  return (
    <div className="flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-lg">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand text-sm font-black text-white shadow-tile">
            {tr("common.ce")}
          </span>
          <span className="text-[15px] font-extrabold tracking-tight text-ink">
            {trn("common.crossengin", {
              span: <span className="font-semibold text-ink-muted">{tr("common.operate")}</span>,
            })}
          </span>
          <LanguageSwitch className="ms-auto" />
        </div>

        <div className="card p-6">
          <h1 className="text-lg font-bold text-ink">{tr("common.requestAccess")}</h1>

          {terms.kind === "loading" && (
            <p className="mt-4 text-sm text-ink-faint">{tr("common.loading")}</p>
          )}

          {terms.kind === "unreachable" && (
            <div className="mt-4">
              <p className="text-sm text-red-600" role="alert">
                {terms.message}
              </p>
              <button type="button" onClick={() => void loadTerms()} className="btn-primary mt-4">
                {tr("requestAccess.tryAgain")}
              </button>
            </div>
          )}

          {terms.kind === "closed" && (
            <p className="mt-4 text-sm text-ink-muted">
              {tr("requestAccess.signUpNotOpenDeployment")}
            </p>
          )}

          {terms.kind === "open" && received !== null && (
            <p className="mt-4 text-sm text-emerald-700" role="status">
              {received}
            </p>
          )}

          {terms.kind === "open" && received === null && (
            <form onSubmit={(e) => void submit(e)} noValidate>
              <p className="mt-1 text-xs text-ink-faint">{tr("requestAccess.tellUsWhoYouWe")}</p>

              <div className="mt-5 space-y-5">
                <div>
                  <label htmlFor="ra-company" className="label">
                    {trn("requestAccess.company", {
                      span: <span className="text-brand-600">*</span>,
                    })}
                  </label>
                  <input
                    id="ra-company"
                    className="field"
                    autoComplete="organization"
                    maxLength={200}
                    aria-invalid={invalid("companyName")}
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                  />
                </div>

                <div>
                  <label htmlFor="ra-contact" className="label">
                    {trn("requestAccess.yourName", {
                      span: <span className="text-brand-600">*</span>,
                    })}
                  </label>
                  <input
                    id="ra-contact"
                    className="field"
                    autoComplete="name"
                    maxLength={200}
                    aria-invalid={invalid("contactName")}
                    value={contactName}
                    onChange={(e) => setContactName(e.target.value)}
                  />
                </div>

                <div>
                  <label htmlFor="ra-email" className="label">
                    {trn("requestAccess.workEmail", {
                      span: <span className="text-brand-600">*</span>,
                    })}
                  </label>
                  <input
                    id="ra-email"
                    type="email"
                    className="field"
                    autoComplete="email"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={254}
                    aria-invalid={invalid("email")}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>

                <div>
                  <label htmlFor="ra-slug" className="label">
                    {tr("requestAccess.workspaceName")}
                  </label>
                  <input
                    id="ra-slug"
                    className="field"
                    placeholder="acme-corp"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={49}
                    aria-invalid={invalid("requestedSlug")}
                    value={requestedSlug}
                    onChange={(e) => setRequestedSlug(e.target.value)}
                  />
                  <p
                    className={`mt-1 text-xs ${invalid("requestedSlug") ? "text-brand-600" : "text-ink-faint"}`}
                  >
                    {tr("requestAccess.optionalLowerCaseLettersDigits")}
                  </p>
                </div>

                <div>
                  <label htmlFor="ra-message" className="label">
                    {tr("requestAccess.anythingWeShouldKnow")}
                  </label>
                  <textarea
                    id="ra-message"
                    className="field min-h-[5rem]"
                    maxLength={MESSAGE_MAX}
                    aria-invalid={invalid("message")}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                  />
                  <p className="mt-1 text-xs text-ink-faint">{tr("common.optional")}</p>
                </div>

                {/* The honeypot. Visually hidden rather than `display:none`, which some bots skip;
                    out of the tab order and hidden from assistive technology, so no person fills it. */}
                <div
                  aria-hidden="true"
                  className="absolute -start-[10000px] h-px w-px overflow-hidden"
                >
                  <label htmlFor="ra-extra">{tr("requestAccess.leaveFieldEmpty")}</label>
                  <input
                    id="ra-extra"
                    name="ce_hp_extra"
                    type="text"
                    tabIndex={-1}
                    autoComplete="off"
                    value={honeypot}
                    onChange={(e) => setHoneypot(e.target.value)}
                  />
                </div>
              </div>

              <div className="mt-6 rounded-lg border border-line bg-surface-soft px-4 py-3 text-xs text-ink-muted">
                <p className="font-semibold text-ink">{tr("requestAccess.howWeUseTheseDetails")}</p>
                <p className="mt-1">{tr("requestAccess.weCollectYourCompanyName")}</p>
                <p className="mt-1">{retentionSentence(terms.retentionDays, terms.ttlHours)}</p>
                <p className="mt-1">
                  {trn("requestAccess.read", {
                    a: (
                      <a
                        href={terms.termsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-brand-600 underline"
                      >
                        {tr("requestAccess.terms")}
                      </a>
                    ),
                    a2: (
                      <a
                        href={terms.privacyUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-brand-600 underline"
                      >
                        {tr("requestAccess.privacyNotice")}
                      </a>
                    ),
                  })}
                </p>
              </div>

              <label className="mt-4 flex items-start gap-2 text-sm text-ink">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  required
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                />
                <span>{trn("requestAccess.iAcceptTermsVersion", { version: terms.version })}</span>
              </label>

              {error !== null && (
                <p className="mt-4 text-sm text-red-600" role="alert">
                  {error}
                </p>
              )}

              <button
                type="submit"
                disabled={busy || !accepted}
                className="btn-primary mt-6 w-full"
              >
                {busy ? tr("requestAccess.sending") : tr("common.requestAccess")}
              </button>
            </form>
          )}

          <p className="mt-6 text-center text-xs text-ink-faint">
            {trn("requestAccess.alreadyHaveWorkspace", {
              link: (
                <Link href={LOGIN_PATH} className="font-medium text-brand-600 hover:text-brand-700">
                  {tr("common.sign")}
                </Link>
              ),
            })}
          </p>
        </div>
      </div>
    </div>
  );
}
