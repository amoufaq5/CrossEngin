"use client";

// One job on a workspace's public careers page, and its application form (ADR-0564). The applicant
// holds no account: the form posts through this app's `/api/careers` handler to the server's
// intake, which answers one "received" for a new application, a repeat and a filtered one alike, so
// the page never says more than that. Consent to process is required; keeping the applicant in the
// talent pool is a separate, optional consent with the period it lasts.

import Link from "next/link";
import { use, useEffect, useState, type FormEvent } from "react";

import { LanguageSwitch } from "@/components/LanguageSwitch";
import { backArrow, currentLocale, localizeDigits, tr } from "@/lib/i18n";
import {
  employmentTypeLabel,
  fetchCareersJob,
  fileAsBase64,
  submissionMessage,
  submitApplication,
  type ApplicationSubmission,
  type CareersJob,
  type CareersRead,
  type PublicQuestion,
  workModeLabel,
} from "@/lib/recruiting";

type Answer = string | boolean;

function questionText(q: PublicQuestion): string {
  return currentLocale() === "ar" && q.questionAr !== undefined && q.questionAr !== ""
    ? q.questionAr
    : q.question;
}

export default function CareersJobPage({
  params,
}: {
  params: Promise<{ slug: string; jobId: string }>;
}) {
  const { slug, jobId } = use(params);
  const [read, setRead] = useState<CareersRead<CareersJob> | null>(null);
  const [form, setForm] = useState({
    givenName: "",
    familyName: "",
    email: "",
    phone: "",
    location: "",
    headline: "",
    years: "",
    skills: "",
    cvText: "",
    coverLetter: "",
  });
  const [workAuth, setWorkAuth] = useState<"" | "yes" | "no">("");
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [consent, setConsent] = useState(false);
  const [keepInPool, setKeepInPool] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [honeypot, setHoneypot] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [problem, setProblem] = useState<{ message: string; fields: readonly string[] } | null>(
    null,
  );

  useEffect(() => {
    void fetchCareersJob(slug, jobId).then(setRead);
  }, [slug, jobId]);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (read?.kind !== "ok") return;
    setSending(true);
    setProblem(null);
    try {
      const years = form.years.trim() === "" ? undefined : Number(form.years);
      const typedAnswers: Record<string, string | number | boolean> = {};
      for (const q of read.value.job.questions) {
        const v = answers[q.key];
        if (v === undefined || v === "") continue;
        typedAnswers[q.key] = q.kind === "number" && typeof v === "string" ? Number(v) : v;
      }
      const cv =
        file === null
          ? undefined
          : {
              filename: file.name,
              contentType: file.type || "application/octet-stream",
              dataBase64: await fileAsBase64(file),
            };
      const body: ApplicationSubmission = {
        givenName: form.givenName,
        familyName: form.familyName,
        email: form.email,
        ...(form.phone.trim() !== "" ? { phone: form.phone.trim() } : {}),
        ...(form.location.trim() !== "" ? { location: form.location.trim() } : {}),
        ...(form.headline.trim() !== "" ? { headline: form.headline.trim() } : {}),
        ...(years !== undefined && Number.isFinite(years) ? { yearsExperience: years } : {}),
        ...(form.skills.trim() !== "" ? { skills: form.skills } : {}),
        ...(form.cvText.trim() !== "" ? { cvText: form.cvText } : {}),
        ...(form.coverLetter.trim() !== "" ? { coverLetter: form.coverLetter } : {}),
        ...(workAuth !== "" ? { workAuthorization: workAuth === "yes" } : {}),
        ...(Object.keys(typedAnswers).length > 0 ? { answers: typedAnswers } : {}),
        consentToProcess: true,
        keepInPool,
        ...(cv !== undefined ? { cv } : {}),
        ...(honeypot !== "" ? { ce_hp_extra: honeypot } : {}),
      };
      const outcome = await submitApplication(slug, jobId, body);
      if (outcome.kind === "received") setSent(true);
      else setProblem({ message: submissionMessage(outcome.code), fields: outcome.fields });
    } finally {
      setSending(false);
    }
  }

  const bad = (field: string): boolean => problem?.fields.includes(field) === true;
  const inputClass = (field: string): string =>
    `w-full rounded-lg border px-3 py-2 ${bad(field) ? "border-brand-700" : "border-line"}`;
  const job = read?.kind === "ok" ? read.value : null;

  return (
    <div className="min-h-screen bg-surface-soft">
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-4">
          <Link
            href={`/careers/${encodeURIComponent(slug)}`}
            className="text-sm text-brand-700 underline"
          >
            {backArrow()} {job !== null ? job.company.name : tr("careers.careers")}
          </Link>
          <LanguageSwitch />
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-4 py-6">
        {read === null && <p className="text-sm text-ink-muted">{tr("common.loading")}</p>}
        {read?.kind === "not_found" && (
          <p className="text-sm text-ink-muted">{tr("careers.jobClosed")}</p>
        )}
        {read?.kind === "failed" && (
          <p className="text-sm text-ink-muted">{tr("careers.tryAgain")}</p>
        )}
        {job !== null && (
          <>
            <h1 className="text-2xl font-extrabold text-ink">{job.job.title}</h1>
            <p className="mt-1 text-sm text-ink-muted">
              {[
                job.job.location,
                job.job.workMode !== null ? workModeLabel(job.job.workMode) : null,
                job.job.employmentType !== null
                  ? employmentTypeLabel(job.job.employmentType)
                  : null,
              ]
                .filter((s): s is string => s !== null && s !== "")
                .join(" · ")}
            </p>
            {job.job.description !== null && (
              <p className="mt-4 whitespace-pre-wrap text-ink">{job.job.description}</p>
            )}

            {sent ? (
              <div className="mt-8 rounded-xl border border-emerald-300 bg-emerald-50 p-4 text-emerald-900">
                <p className="font-semibold">{tr("careers.received")}</p>
                <p className="mt-1 text-sm">{tr("careers.receivedDetail")}</p>
              </div>
            ) : (
              <form
                onSubmit={(e) => void submit(e)}
                className="mt-8 space-y-4 rounded-xl border border-line bg-white p-4"
              >
                <h2 className="text-lg font-semibold">{tr("careers.applyForThisJob")}</h2>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-sm">
                    <span className="mb-1 block font-medium">{tr("careers.givenName")}</span>
                    <input
                      required
                      value={form.givenName}
                      onChange={(e) => setForm({ ...form, givenName: e.target.value })}
                      className={inputClass("givenName")}
                      autoComplete="given-name"
                    />
                  </label>
                  <label className="text-sm">
                    <span className="mb-1 block font-medium">{tr("careers.familyName")}</span>
                    <input
                      required
                      value={form.familyName}
                      onChange={(e) => setForm({ ...form, familyName: e.target.value })}
                      className={inputClass("familyName")}
                      autoComplete="family-name"
                    />
                  </label>
                  <label className="text-sm">
                    <span className="mb-1 block font-medium">{tr("careers.email")}</span>
                    <input
                      required
                      type="email"
                      dir="ltr"
                      value={form.email}
                      onChange={(e) => setForm({ ...form, email: e.target.value })}
                      className={inputClass("email")}
                      autoComplete="email"
                    />
                  </label>
                  <label className="text-sm">
                    <span className="mb-1 block font-medium">{tr("careers.phone")}</span>
                    <input
                      type="tel"
                      dir="ltr"
                      value={form.phone}
                      onChange={(e) => setForm({ ...form, phone: e.target.value })}
                      className={inputClass("phone")}
                      autoComplete="tel"
                    />
                  </label>
                  <label className="text-sm">
                    <span className="mb-1 block font-medium">{tr("careers.location")}</span>
                    <input
                      value={form.location}
                      onChange={(e) => setForm({ ...form, location: e.target.value })}
                      className={inputClass("location")}
                    />
                  </label>
                  <label className="text-sm">
                    <span className="mb-1 block font-medium">{tr("careers.yearsExperience")}</span>
                    <input
                      type="number"
                      min={0}
                      max={60}
                      step="0.5"
                      value={form.years}
                      onChange={(e) => setForm({ ...form, years: e.target.value })}
                      className={inputClass("yearsExperience")}
                    />
                  </label>
                </div>
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">{tr("careers.headline")}</span>
                  <input
                    value={form.headline}
                    onChange={(e) => setForm({ ...form, headline: e.target.value })}
                    className={inputClass("headline")}
                  />
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">{tr("careers.skills")}</span>
                  <input
                    value={form.skills}
                    onChange={(e) => setForm({ ...form, skills: e.target.value })}
                    className={inputClass("skills")}
                  />
                </label>
                {job.job.requiresWorkAuthorization && (
                  <fieldset className="text-sm">
                    <legend className="mb-1 font-medium">{tr("careers.workAuthorization")}</legend>
                    <label className="me-4 inline-flex items-center gap-1">
                      <input
                        type="radio"
                        name="workAuth"
                        checked={workAuth === "yes"}
                        onChange={() => setWorkAuth("yes")}
                      />{" "}
                      {tr("careers.yes")}
                    </label>
                    <label className="inline-flex items-center gap-1">
                      <input
                        type="radio"
                        name="workAuth"
                        checked={workAuth === "no"}
                        onChange={() => setWorkAuth("no")}
                      />{" "}
                      {tr("careers.no")}
                    </label>
                  </fieldset>
                )}
                {job.job.questions.map((q) => (
                  <div key={q.key} className="text-sm">
                    <span className="mb-1 block font-medium">
                      {questionText(q)}
                      {q.required === true && " *"}
                    </span>
                    {q.kind === "yes_no" && (
                      <div>
                        <label className="me-4 inline-flex items-center gap-1">
                          <input
                            type="radio"
                            name={`q_${q.key}`}
                            checked={answers[q.key] === true}
                            onChange={() => setAnswers({ ...answers, [q.key]: true })}
                          />{" "}
                          {tr("careers.yes")}
                        </label>
                        <label className="inline-flex items-center gap-1">
                          <input
                            type="radio"
                            name={`q_${q.key}`}
                            checked={answers[q.key] === false}
                            onChange={() => setAnswers({ ...answers, [q.key]: false })}
                          />{" "}
                          {tr("careers.no")}
                        </label>
                      </div>
                    )}
                    {q.kind === "number" && (
                      <input
                        type="number"
                        value={typeof answers[q.key] === "string" ? (answers[q.key] as string) : ""}
                        onChange={(e) => setAnswers({ ...answers, [q.key]: e.target.value })}
                        className={inputClass(`answers.${q.key}`)}
                      />
                    )}
                    {q.kind === "text" && (
                      <input
                        value={typeof answers[q.key] === "string" ? (answers[q.key] as string) : ""}
                        onChange={(e) => setAnswers({ ...answers, [q.key]: e.target.value })}
                        className={inputClass(`answers.${q.key}`)}
                      />
                    )}
                    {q.kind === "choice" && (
                      <select
                        value={typeof answers[q.key] === "string" ? (answers[q.key] as string) : ""}
                        onChange={(e) => setAnswers({ ...answers, [q.key]: e.target.value })}
                        className={inputClass(`answers.${q.key}`)}
                      >
                        <option value="">{tr("careers.choose")}</option>
                        {(q.options ?? []).map((o) => (
                          <option key={o} value={o}>
                            {o}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                ))}
                {job.cvUpload.accepted ? (
                  <label className="block text-sm">
                    <span className="mb-1 block font-medium">{tr("careers.cvFile")}</span>
                    <input
                      type="file"
                      accept={(job.cvUpload.contentTypes ?? []).join(",")}
                      onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                    />
                    <span className="mt-1 block text-xs text-ink-faint">
                      {tr("careers.cvFileHint", {
                        mb: localizeDigits(
                          String(Math.round((job.cvUpload.maxBytes ?? 0) / (1024 * 1024))),
                        ),
                      })}
                    </span>
                  </label>
                ) : (
                  <p className="text-xs text-ink-faint">{tr("careers.cvFileNotAccepted")}</p>
                )}
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">{tr("careers.cvText")}</span>
                  <textarea
                    rows={6}
                    value={form.cvText}
                    onChange={(e) => setForm({ ...form, cvText: e.target.value })}
                    className={inputClass("cvText")}
                    maxLength={20000}
                  />
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">{tr("careers.coverLetter")}</span>
                  <textarea
                    rows={4}
                    value={form.coverLetter}
                    onChange={(e) => setForm({ ...form, coverLetter: e.target.value })}
                    className={inputClass("coverLetter")}
                    maxLength={5000}
                  />
                </label>
                {/* The honeypot: hidden from people and from screen readers, left empty by both. */}
                <input
                  type="text"
                  name="ce_hp_extra"
                  value={honeypot}
                  onChange={(e) => setHoneypot(e.target.value)}
                  tabIndex={-1}
                  autoComplete="off"
                  aria-hidden="true"
                  className="absolute -start-[9999px] h-px w-px opacity-0"
                />
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    required
                    checked={consent}
                    onChange={(e) => setConsent(e.target.checked)}
                    className="mt-1"
                  />
                  <span>{tr("careers.consentToProcess", { company: job.company.name })}</span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={keepInPool}
                    onChange={(e) => setKeepInPool(e.target.checked)}
                    className="mt-1"
                  />
                  <span>{tr("careers.keepInPool", { count: job.talentPoolMonths })}</span>
                </label>
                {problem !== null && <p className="text-sm text-brand-700">{problem.message}</p>}
                <button
                  type="submit"
                  disabled={sending || !consent}
                  className="w-full rounded-lg bg-brand px-4 py-2.5 font-semibold text-white disabled:opacity-50 sm:w-auto"
                >
                  {sending ? tr("careers.sending") : tr("careers.submit")}
                </button>
              </form>
            )}
          </>
        )}
      </main>
    </div>
  );
}
