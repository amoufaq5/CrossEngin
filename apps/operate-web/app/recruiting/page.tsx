"use client";

// Recruiting (ADR-0564): the job openings, the talent pool and the careers page. Every list and every
// write is the signed-in person's own request to the entity routes, so what they may see and change is
// the server's answer; a refused write is said through the refusal catalog.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { createRecord, getSettings, listRecords, putSettings } from "@/lib/api";
import { codeLabel, forwardArrow, localizeDigits, tr, type MessageKey } from "@/lib/i18n";
import {
  APPLICATION_SLUG,
  CANDIDATE_SLUG,
  candidateName,
  careersPageUrl,
  fetchCareersLink,
  listAllRecords,
  OPENING_SLUG,
  text,
  type BoundedRecords,
  type CareersLink,
} from "@/lib/recruiting";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { entityBySlug, enumLabel, useSchema, type UiEntitySchema } from "@/lib/schema";

type Tab = "openings" | "pool" | "careers";

const TABS: ReadonlyArray<{ key: Tab; labelKey: MessageKey }> = [
  { key: "openings", labelKey: "recruiting.tabOpenings" },
  { key: "pool", labelKey: "recruiting.tabPool" },
  { key: "careers", labelKey: "recruiting.tabCareers" },
];

const n = (value: number): string => localizeDigits(String(value));

function valueText(
  entity: UiEntitySchema | undefined,
  r: Record<string, unknown>,
  field: string,
): string {
  const value = text(r, field);
  if (value === "") return "";
  const declared = entity?.fields.find((f) => f.name === field);
  return declared === undefined ? codeLabel(value) : enumLabel(declared, value);
}

export default function RecruitingPage() {
  const { schema } = useSchema();
  const [tab, setTab] = useState<Tab>("openings");
  return (
    <>
      <Topbar title={tr("recruiting.title")} subtitle={tr("recruiting.subtitle")} />
      <div className="px-4 py-6 md:px-8">
        <div className="mb-6 flex flex-wrap gap-2">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
                tab === t.key
                  ? "bg-brand-50 text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft"
              }`}
            >
              {tr(t.labelKey)}
            </button>
          ))}
        </div>
        {tab === "openings" && <OpeningsTab openingEntity={entityBySlug(schema, OPENING_SLUG)} />}
        {tab === "pool" && <PoolTab />}
        {tab === "careers" && <CareersTab />}
      </div>
    </>
  );
}

function OpeningsTab({ openingEntity }: { openingEntity: UiEntitySchema | undefined }) {
  const router = useRouter();
  const [openings, setOpenings] = useState<BoundedRecords | null>(null);
  const [applications, setApplications] = useState<BoundedRecords | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);
  const [title, setTitle] = useState("");
  const [location, setLocation] = useState("");
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [o, a] = await Promise.all([
        listAllRecords(OPENING_SLUG, ""),
        listAllRecords(APPLICATION_SLUG, "").catch(() => null),
      ]);
      setOpenings(o);
      setApplications(a);
    } catch (e: unknown) {
      const failure = classifyRequestFailure(e);
      setError(
        failure.kind === "role_refused" ? tr("recruiting.noAccess") : requestFailureSentence(e),
      );
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (title.trim() === "") return;
    setCreating(true);
    setRefusal(null);
    try {
      const created = await createRecord(OPENING_SLUG, {
        title: title.trim(),
        employment_type: "full_time",
        ...(location.trim() !== "" ? { location: location.trim() } : {}),
      });
      router.push(`/recruiting/openings/${encodeURIComponent(text(created, "id"))}`);
    } catch (err: unknown) {
      setRefusal({ err, operation: `POST /v1/${OPENING_SLUG}` });
    } finally {
      setCreating(false);
    }
  }

  const counts = new Map<string, { total: number; active: number }>();
  for (const a of applications?.records ?? []) {
    const id = text(a, "opening_id");
    const c = counts.get(id) ?? { total: 0, active: 0 };
    c.total += 1;
    if (["new", "screening", "shortlisted", "interview", "offer"].includes(text(a, "stage")))
      c.active += 1;
    counts.set(id, c);
  }

  return (
    <div className="space-y-6">
      <form
        onSubmit={(e) => void create(e)}
        className="flex flex-wrap items-end gap-3 rounded-xl border border-line bg-white p-4"
      >
        <label className="flex min-w-[14rem] flex-1 flex-col text-sm">
          <span className="mb-1 font-medium text-ink">{tr("recruiting.newOpeningTitle")}</span>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="rounded-lg border border-line px-3 py-2"
            maxLength={200}
          />
        </label>
        <label className="flex min-w-[10rem] flex-col text-sm">
          <span className="mb-1 font-medium text-ink">{tr("recruiting.location")}</span>
          <input
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            className="rounded-lg border border-line px-3 py-2"
            maxLength={200}
          />
        </label>
        <button
          type="submit"
          disabled={creating || title.trim() === ""}
          className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {tr("recruiting.createOpening")}
        </button>
      </form>
      {refusal && <RefusalNotice error={refusal.err} operation={refusal.operation} />}
      {error && (
        <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          {error}
        </div>
      )}
      {openings && !openings.complete && (
        <p className="text-xs text-ink-faint">{tr("recruiting.stoppedReading", { count: 2000 })}</p>
      )}
      {openings && openings.records.length === 0 && (
        <p className="text-sm text-ink-muted">{tr("recruiting.noOpenings")}</p>
      )}
      {openings && openings.records.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-start text-xs uppercase tracking-wide text-ink-faint">
                <th className="py-2 text-start">{tr("recruiting.openingTitle")}</th>
                <th className="py-2 text-start">{tr("recruiting.status")}</th>
                <th className="py-2 text-start">{tr("recruiting.location")}</th>
                <th className="py-2 text-end">{tr("recruiting.applicants")}</th>
                <th className="py-2 text-end">{tr("recruiting.inProgress")}</th>
              </tr>
            </thead>
            <tbody>
              {openings.records.map((o) => {
                const id = text(o, "id");
                const c = counts.get(id) ?? { total: 0, active: 0 };
                return (
                  <tr key={id} className="border-b border-line">
                    <td className="py-2">
                      <Link
                        className="font-medium text-brand-700 underline"
                        href={`/recruiting/openings/${encodeURIComponent(id)}`}
                      >
                        {text(o, "title")}
                      </Link>
                    </td>
                    <td className="py-2">{valueText(openingEntity, o, "status")}</td>
                    <td className="py-2">{text(o, "location")}</td>
                    <td className="py-2 text-end">{n(c.total)}</td>
                    <td className="py-2 text-end">{n(c.active)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function PoolTab() {
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<ReadonlyArray<Record<string, unknown>> | null>(null);
  const [openings, setOpenings] = useState<ReadonlyArray<Record<string, unknown>>>([]);
  const [target, setTarget] = useState<Record<string, string>>({});
  const [done, setDone] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);

  const search = useCallback(async (q: string) => {
    setError(null);
    try {
      const params = new URLSearchParams({ pool_status: "pooled", limit: "100" });
      if (q.trim() !== "") params.set("q", q.trim());
      const page = await listRecords(CANDIDATE_SLUG, `?${params.toString()}`);
      setCandidates(page.data);
    } catch (e: unknown) {
      const failure = classifyRequestFailure(e);
      setError(
        failure.kind === "role_refused" ? tr("recruiting.noAccess") : requestFailureSentence(e),
      );
    }
  }, []);

  useEffect(() => {
    void search("");
    void listAllRecords(OPENING_SLUG, "status=open")
      .then((o) => setOpenings(o.records))
      .catch(() => setOpenings([]));
  }, [search]);

  async function putForward(candidateId: string): Promise<void> {
    const openingId = target[candidateId];
    if (openingId === undefined || openingId === "") return;
    setRefusal(null);
    try {
      const created = await createRecord(APPLICATION_SLUG, {
        opening_id: openingId,
        candidate_id: candidateId,
        source: "talent_pool",
        consent_to_process: true,
      });
      setDone((d) => ({ ...d, [candidateId]: text(created, "id") }));
    } catch (err: unknown) {
      setRefusal({ err, operation: `POST /v1/${APPLICATION_SLUG}` });
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-muted">{tr("recruiting.poolIntro")}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void search(query);
        }}
        className="flex flex-wrap gap-2"
      >
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={tr("recruiting.poolSearchPlaceholder")}
          aria-label={tr("recruiting.poolSearchPlaceholder")}
          className="min-w-[16rem] flex-1 rounded-lg border border-line px-3 py-2 text-sm"
        />
        <button
          type="submit"
          className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white"
        >
          {tr("recruiting.search")}
        </button>
      </form>
      {refusal && <RefusalNotice error={refusal.err} operation={refusal.operation} />}
      {error && (
        <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          {error}
        </div>
      )}
      {candidates && candidates.length === 0 && (
        <p className="text-sm text-ink-muted">{tr("recruiting.poolEmpty")}</p>
      )}
      {candidates && candidates.length > 0 && (
        <ul className="divide-y divide-line rounded-xl border border-line bg-white">
          {candidates.map((c) => {
            const id = text(c, "id");
            return (
              <li key={id} className="flex flex-col gap-2 p-4 md:flex-row md:items-center">
                <div className="flex-1">
                  <div className="font-medium text-ink">{candidateName(c)}</div>
                  <div className="text-sm text-ink-muted">
                    {[text(c, "headline"), text(c, "location")].filter((s) => s !== "").join(" · ")}
                  </div>
                  {text(c, "skills") !== "" && (
                    <div className="text-xs text-ink-faint">{text(c, "skills")}</div>
                  )}
                  {text(c, "pool_consent_expires_on") !== "" && (
                    <div className="text-xs text-ink-faint">
                      {tr("recruiting.consentUntil", {
                        date: localizeDigits(text(c, "pool_consent_expires_on")),
                      })}
                    </div>
                  )}
                </div>
                {done[id] !== undefined ? (
                  <Link
                    className="text-sm text-brand-700 underline"
                    href={`/recruiting/applications/${encodeURIComponent(done[id] ?? "")}`}
                  >
                    {tr("recruiting.openNewApplication")} {forwardArrow()}
                  </Link>
                ) : (
                  <div className="flex gap-2">
                    <select
                      value={target[id] ?? ""}
                      onChange={(e) => setTarget((t) => ({ ...t, [id]: e.target.value }))}
                      aria-label={tr("recruiting.putForwardFor")}
                      className="rounded-lg border border-line px-2 py-1.5 text-sm"
                    >
                      <option value="">{tr("recruiting.chooseOpening")}</option>
                      {openings.map((o) => (
                        <option key={text(o, "id")} value={text(o, "id")}>
                          {text(o, "title")}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={(target[id] ?? "") === ""}
                      onClick={() => void putForward(id)}
                      className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium disabled:opacity-50"
                    >
                      {tr("recruiting.putForward")}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function CareersTab() {
  const [link, setLink] = useState<CareersLink | null | "unavailable">(null);
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [etag, setEtag] = useState<string | null>(null);
  const [published, setPublished] = useState(false);
  const [applicantEmails, setApplicantEmails] = useState(false);
  const [intro, setIntro] = useState("");
  const [months, setMonths] = useState("12");
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);

  useEffect(() => {
    void fetchCareersLink()
      .then((l) => setLink(l ?? "unavailable"))
      .catch(() => setLink("unavailable"));
    void getSettings()
      .then((loaded) => {
        setSettings(loaded.settings);
        setEtag(loaded.etag);
        const r = (loaded.settings["recruiting"] ?? {}) as Record<string, unknown>;
        setPublished(r["careersPage"] === true);
        setApplicantEmails(r["applicantEmails"] === true);
        setIntro(typeof r["careersIntro"] === "string" ? r["careersIntro"] : "");
        setMonths(typeof r["talentPoolMonths"] === "number" ? String(r["talentPoolMonths"]) : "12");
      })
      .catch(() => setSettings(null));
  }, []);

  async function save(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (settings === null) return;
    setSaved(false);
    setRefusal(null);
    const m = Number(months);
    const recruiting = {
      careersPage: published,
      applicantEmails,
      ...(intro.trim() !== "" ? { careersIntro: intro.trim() } : {}),
      ...(Number.isInteger(m) && m >= 1 && m <= 36 ? { talentPoolMonths: m } : {}),
    };
    try {
      const next = await putSettings({ ...settings, recruiting }, etag);
      setSettings(next.settings);
      setEtag(next.etag);
      setSaved(true);
    } catch (err: unknown) {
      setRefusal({ err, operation: "PUT /v1/admin/settings" });
    }
  }

  const url =
    link !== null && link !== "unavailable"
      ? careersPageUrl(window.location.origin, link.path)
      : null;

  async function copy(): Promise<void> {
    if (url === null) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="max-w-2xl space-y-6">
      <section className="rounded-xl border border-line bg-white p-4">
        <h2 className="mb-2 text-sm font-semibold text-ink">{tr("recruiting.applyLink")}</h2>
        {link === null && <p className="text-sm text-ink-muted">{tr("common.loading")}</p>}
        {link === "unavailable" && (
          <p className="text-sm text-ink-muted">{tr("recruiting.careersNotServed")}</p>
        )}
        {link !== null && link !== "unavailable" && !link.served && (
          <p className="text-sm text-ink-muted">{tr("recruiting.careersNotServed")}</p>
        )}
        {link !== null && link !== "unavailable" && link.served && url !== null && (
          <div className="flex flex-wrap items-center gap-2">
            <code className="break-all rounded bg-surface-soft px-2 py-1 text-xs">{url}</code>
            <button
              type="button"
              onClick={() => void copy()}
              className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium"
            >
              {copied ? tr("recruiting.copied") : tr("recruiting.copyApplyLink")}
            </button>
          </div>
        )}
        {link !== null && link !== "unavailable" && link.served && !published && (
          <p className="mt-2 text-xs text-ink-faint">{tr("recruiting.linkNotPublished")}</p>
        )}
      </section>
      {settings !== null && (
        <form
          onSubmit={(e) => void save(e)}
          className="space-y-3 rounded-xl border border-line bg-white p-4"
        >
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={published}
              onChange={(e) => setPublished(e.target.checked)}
            />
            <span>{tr("recruiting.publishCareersPage")}</span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={applicantEmails}
              onChange={(e) => setApplicantEmails(e.target.checked)}
            />
            <span>
              <span className="block">{tr("recruiting.applicantEmails")}</span>
              <span className="block text-xs text-ink-faint">
                {tr("recruiting.applicantEmailsHint")}
              </span>
            </span>
          </label>
          <label className="flex flex-col text-sm">
            <span className="mb-1 font-medium">{tr("recruiting.careersIntro")}</span>
            <textarea
              value={intro}
              onChange={(e) => setIntro(e.target.value)}
              maxLength={1000}
              rows={3}
              className="rounded-lg border border-line px-3 py-2"
            />
          </label>
          <label className="flex flex-col text-sm">
            <span className="mb-1 font-medium">{tr("recruiting.poolMonths")}</span>
            <input
              type="number"
              min={1}
              max={36}
              value={months}
              onChange={(e) => setMonths(e.target.value)}
              className="w-32 rounded-lg border border-line px-3 py-2"
            />
            <span className="mt-1 text-xs text-ink-faint">{tr("recruiting.poolMonthsHint")}</span>
          </label>
          <button
            type="submit"
            className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white"
          >
            {tr("common.save")}
          </button>
          {saved && <p className="text-sm text-emerald-700">{tr("recruiting.saved")}</p>}
          {refusal && <RefusalNotice error={refusal.err} operation={refusal.operation} />}
        </form>
      )}
    </div>
  );
}
