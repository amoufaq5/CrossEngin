"use client";

// Payroll (ADR-0606): runs and their payslips. Every list and every action is the signed-in person's
// own request — the server calculates, refuses self-approval, posts and pays — so this page offers a
// button only where the run's state allows it, and says a refusal through the refusal catalog.

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { createRecord, runTransition } from "@/lib/api";
import { localizeDigits, tr } from "@/lib/i18n";
import {
  downloadPaymentFile,
  EMPLOYEE_PAY_COMPONENT_SLUG,
  fetchStaleSignInLinks,
  GRATUITY_REPAYMENT_SLUG,
  GRATUITY_SETTLEMENT_SLUG,
  money,
  PAY_COMPONENT_SLUG,
  PAYMENT_FILE_STATES,
  RUN_DOCUMENTS,
  PAYROLL_JURISDICTIONS,
  PAYROLL_PROFILE_SLUG,
  PAYROLL_RUN_SLUG,
  PAYSLIP_SLUG,
  RUN_ACTION_FROM,
  RUN_ACTIONS,
  type RunAction,
  type StaleSignInLinkReport,
} from "@/lib/payroll";
import { listAllRecords, text, type BoundedRecords } from "@/lib/recruiting";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { entityBySlug, enumLabel, useSchema, type UiEntitySchema } from "@/lib/schema";

const n = (value: unknown): string =>
  localizeDigits(
    typeof value === "number" ? String(value) : typeof value === "string" ? value : "",
  );

function fieldOf(entity: UiEntitySchema | undefined, name: string) {
  return entity?.fields.find((f) => f.name === name);
}

export default function PayrollPage() {
  const { schema } = useSchema();
  const runEntity = entityBySlug(schema, PAYROLL_RUN_SLUG);
  const slipEntity = entityBySlug(schema, PAYSLIP_SLUG);
  const [runs, setRuns] = useState<BoundedRecords | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [links, setLinks] = useState<StaleSignInLinkReport | null>(null);
  const [form, setForm] = useState({
    jurisdiction: "GB",
    pay_frequency: "monthly",
    period_start: "",
    period_end: "",
    pay_date: "",
  });

  const load = useCallback(async () => {
    setError(null);
    try {
      setRuns(await listAllRecords(PAYROLL_RUN_SLUG, "sort=-period_start"));
    } catch (e: unknown) {
      const failure = classifyRequestFailure(e);
      setError(
        failure.kind === "role_refused" ? tr("payroll.noAccess") : requestFailureSentence(e),
      );
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(e: FormEvent): Promise<void> {
    e.preventDefault();
    setRefusal(null);
    setNotice(null);
    setBusy("create");
    try {
      await createRecord(PAYROLL_RUN_SLUG, { ...form });
      setNotice(tr("payroll.done"));
      await load();
    } catch (err: unknown) {
      setRefusal({ err, operation: `POST /v1/${PAYROLL_RUN_SLUG}` });
    } finally {
      setBusy(null);
    }
  }

  async function act(id: string, action: RunAction): Promise<void> {
    setRefusal(null);
    setNotice(null);
    setBusy(`${id}:${action}`);
    try {
      await runTransition(PAYROLL_RUN_SLUG, id, action);
      setNotice(tr("payroll.done"));
      await load();
    } catch (err: unknown) {
      setRefusal({ err, operation: `POST /v1/${PAYROLL_RUN_SLUG}/{id}/${action}` });
    } finally {
      setBusy(null);
    }
  }

  async function checkLinks(): Promise<void> {
    setRefusal(null);
    setNotice(null);
    setBusy("links");
    try {
      setLinks(await fetchStaleSignInLinks());
    } catch (err: unknown) {
      setLinks(null);
      setRefusal({ err, operation: "GET /v1/payroll/stale-sign-in-links" });
    } finally {
      setBusy(null);
    }
  }

  async function download(id: string, document?: RunDocument): Promise<void> {
    setRefusal(null);
    setNotice(null);
    setBusy(`${id}:file`);
    try {
      await downloadPaymentFile(id, document?.format);
      setNotice(tr(document === undefined ? "payroll.fileDownloaded" : document.notice));
    } catch (err: unknown) {
      setRefusal({ err, operation: "GET /v1/payroll/runs/{id}/payment-file" });
    } finally {
      setBusy(null);
    }
  }

  const transitionLabel = (action: RunAction): string =>
    runEntity?.transitions.find((t) => t.name === action)?.label ?? action;
  const set = (key: keyof typeof form) => (v: string) => setForm((f) => ({ ...f, [key]: v }));

  return (
    <>
      <Topbar title={tr("payroll.title")} subtitle={tr("payroll.subtitle")} />
      <div className="space-y-6 px-4 py-6 md:px-8">
        <section className="rounded-xl border border-line bg-white p-4">
          <h2 className="mb-2 text-sm font-semibold text-ink">{tr("payroll.setupHeading")}</h2>
          <p className="mb-3 text-sm text-ink-muted">{tr("payroll.setupHint")}</p>
          <div className="flex flex-wrap gap-3 text-sm">
            <Link className="text-brand-700 underline" href={`/e/${PAYROLL_PROFILE_SLUG}`}>
              {tr("payroll.setupProfiles")}
            </Link>
            <Link className="text-brand-700 underline" href={`/e/${PAY_COMPONENT_SLUG}`}>
              {tr("payroll.setupComponents")}
            </Link>
            <Link className="text-brand-700 underline" href={`/e/${EMPLOYEE_PAY_COMPONENT_SLUG}`}>
              {tr("payroll.setupEmployeeComponents")}
            </Link>
            <Link className="text-brand-700 underline" href={`/e/${GRATUITY_SETTLEMENT_SLUG}`}>
              {tr("payroll.setupGratuity")}
            </Link>
            <Link className="text-brand-700 underline" href={`/e/${GRATUITY_REPAYMENT_SLUG}`}>
              {tr("payroll.setupRepayments")}
            </Link>
          </div>
        </section>

        <section className="rounded-xl border border-line bg-white p-4">
          <h2 className="mb-2 text-sm font-semibold text-ink">{tr("payroll.linksHeading")}</h2>
          <p className="mb-3 text-sm text-ink-muted">{tr("payroll.linksHint")}</p>
          <button
            type="button"
            onClick={() => void checkLinks()}
            disabled={busy !== null}
            className="rounded-lg border border-line px-3 py-2 text-sm disabled:opacity-50"
          >
            {tr("payroll.linksCheck")}
          </button>
          {links !== null && (
            <div className="mt-3 text-sm">
              <p className="text-ink">
                {links.stale.length === 0
                  ? tr("payroll.linksNone", { checked: n(links.checked) })
                  : tr("payroll.linksSome", {
                      count: n(links.stale.length),
                      checked: n(links.checked),
                    })}
              </p>
              {links.stale.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {links.stale.map((l) => (
                    <li key={l.profileId} className="flex flex-wrap gap-2">
                      <span className="text-ink">{n(l.employeeNumber ?? l.employeeId)}</span>
                      <span className="text-ink-muted">
                        {tr(`payroll.linkStanding.${l.standing}`)}
                      </span>
                      <Link
                        className="text-brand-700 underline"
                        href={`/e/${PAYROLL_PROFILE_SLUG}/${encodeURIComponent(l.profileId)}`}
                      >
                        {tr("payroll.linkOpenProfile")}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>

        <form
          onSubmit={(e) => void create(e)}
          className="flex flex-wrap items-end gap-3 rounded-xl border border-line bg-white p-4"
        >
          <h2 className="w-full text-sm font-semibold text-ink">{tr("payroll.newRunHeading")}</h2>
          <label className="flex flex-col text-sm">
            <span className="mb-1 font-medium text-ink">{tr("payroll.country")}</span>
            <select
              value={form.jurisdiction}
              onChange={(e) => set("jurisdiction")(e.target.value)}
              className="rounded-lg border border-line px-3 py-2"
            >
              {PAYROLL_JURISDICTIONS.map((j) => (
                <option key={j} value={j}>
                  {enumLabel(fieldOf(runEntity, "jurisdiction"), j)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col text-sm">
            <span className="mb-1 font-medium text-ink">{tr("payroll.frequency")}</span>
            <select
              value={form.pay_frequency}
              onChange={(e) => set("pay_frequency")(e.target.value)}
              className="rounded-lg border border-line px-3 py-2"
            >
              {(fieldOf(runEntity, "pay_frequency")?.enumValues ?? ["monthly"]).map((v) => (
                <option key={v} value={v}>
                  {enumLabel(fieldOf(runEntity, "pay_frequency"), v)}
                </option>
              ))}
            </select>
          </label>
          {(["period_start", "period_end", "pay_date"] as const).map((key) => (
            <label key={key} className="flex flex-col text-sm">
              <span className="mb-1 font-medium text-ink">
                {tr(
                  key === "period_start"
                    ? "payroll.periodStart"
                    : key === "period_end"
                      ? "payroll.periodEnd"
                      : "payroll.payDate",
                )}
              </span>
              <input
                type="date"
                required
                value={form[key]}
                onChange={(e) => set(key)(e.target.value)}
                className="rounded-lg border border-line px-3 py-2"
              />
            </label>
          ))}
          <button
            type="submit"
            disabled={busy === "create"}
            className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            {tr("payroll.createRun")}
          </button>
        </form>

        {refusal && <RefusalNotice error={refusal.err} operation={refusal.operation} />}
        {notice && (
          <div className="rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink">
            {notice}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}

        <section>
          <h2 className="mb-2 text-sm font-semibold text-ink">{tr("payroll.runsHeading")}</h2>
          <p className="mb-3 text-xs text-ink-faint">{tr("payroll.fourEyesHint")}</p>
          {runs && runs.records.length === 0 && (
            <p className="text-sm text-ink-muted">{tr("payroll.noRuns")}</p>
          )}
          {runs && runs.records.length > 0 && (
            <div className="overflow-x-auto rounded-xl border border-line bg-white">
              <table className="min-w-full text-sm">
                <thead className="bg-surface-soft text-start text-xs text-ink-muted">
                  <tr>
                    <th className="px-3 py-2 text-start">{tr("payroll.run")}</th>
                    <th className="px-3 py-2 text-start">{tr("payroll.country")}</th>
                    <th className="px-3 py-2 text-start">{tr("payroll.period")}</th>
                    <th className="px-3 py-2 text-start">{tr("payroll.payDate")}</th>
                    <th className="px-3 py-2 text-start">{tr("payroll.status")}</th>
                    <th className="px-3 py-2 text-start">{tr("payroll.employees")}</th>
                    <th className="px-3 py-2 text-start">{tr("payroll.refused")}</th>
                    <th className="px-3 py-2 text-start">{tr("payroll.netTotal")}</th>
                    <th className="px-3 py-2 text-start">{tr("payroll.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.records.map((r) => {
                    const id = text(r, "id");
                    const status = text(r, "status");
                    return (
                      <RunRow
                        key={id}
                        run={r}
                        runEntity={runEntity}
                        slipEntity={slipEntity}
                        open={open === id}
                        onToggle={() => setOpen(open === id ? null : id)}
                        actions={RUN_ACTIONS.filter((a) => RUN_ACTION_FROM[a].includes(status))}
                        transitionLabel={transitionLabel}
                        busy={busy}
                        onAct={(a) => void act(id, a)}
                        onDownload={
                          PAYMENT_FILE_STATES.includes(status) ? () => void download(id) : null
                        }
                        documents={
                          PAYMENT_FILE_STATES.includes(status)
                            ? (RUN_DOCUMENTS[text(r, "jurisdiction")] ?? [])
                            : []
                        }
                        onDownloadDocument={(d) => void download(id, d)}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

type RunDocument = (typeof RUN_DOCUMENTS)[string][number];

function RunRow(props: {
  run: Record<string, unknown>;
  runEntity: UiEntitySchema | undefined;
  slipEntity: UiEntitySchema | undefined;
  open: boolean;
  onToggle: () => void;
  actions: readonly RunAction[];
  transitionLabel: (a: RunAction) => string;
  busy: string | null;
  onAct: (a: RunAction) => void;
  onDownload: (() => void) | null;
  documents: readonly RunDocument[];
  onDownloadDocument: (d: RunDocument) => void;
}) {
  const { run, runEntity } = props;
  const id = text(run, "id");
  return (
    <>
      <tr className="border-t border-line align-top">
        <td className="px-3 py-2 font-medium text-ink">
          {localizeDigits(text(run, "run_number") || id)}
        </td>
        <td className="px-3 py-2">
          {enumLabel(fieldOf(runEntity, "jurisdiction"), text(run, "jurisdiction"))}
        </td>
        <td className="px-3 py-2">
          {localizeDigits(
            `${text(run, "period_start").slice(0, 10)} – ${text(run, "period_end").slice(0, 10)}`,
          )}
        </td>
        <td className="px-3 py-2">{localizeDigits(text(run, "pay_date").slice(0, 10))}</td>
        <td className="px-3 py-2">
          {enumLabel(fieldOf(runEntity, "status"), text(run, "status"))}
        </td>
        <td className="px-3 py-2">{n(run["payslip_count"])}</td>
        <td className="px-3 py-2">{n(run["refused_count"])}</td>
        <td className="px-3 py-2">
          {localizeDigits(`${money(run["net_total"])} ${text(run, "currency")}`.trim())}
        </td>
        <td className="px-3 py-2">
          <div className="flex flex-wrap gap-2">
            {props.actions.map((a) => (
              <button
                key={a}
                type="button"
                disabled={props.busy !== null}
                onClick={() => props.onAct(a)}
                className="rounded-lg border border-line px-2 py-1 text-xs hover:bg-surface-soft disabled:opacity-50"
              >
                {props.transitionLabel(a)}
              </button>
            ))}
            {props.onDownload !== null && (
              <button
                type="button"
                disabled={props.busy !== null}
                onClick={props.onDownload}
                className="rounded-lg border border-line px-2 py-1 text-xs hover:bg-surface-soft disabled:opacity-50"
              >
                {tr("payroll.downloadFile")}
              </button>
            )}
            {props.documents.map((d) => (
              <button
                key={d.format}
                type="button"
                disabled={props.busy !== null}
                onClick={() => props.onDownloadDocument(d)}
                className="rounded-lg border border-line px-2 py-1 text-xs hover:bg-surface-soft disabled:opacity-50"
              >
                {tr(d.labelKey)}
              </button>
            ))}
            <button
              type="button"
              onClick={props.onToggle}
              className="rounded-lg px-2 py-1 text-xs text-brand-700 underline"
            >
              {props.open ? tr("payroll.hidePayslips") : tr("payroll.showPayslips")}
            </button>
          </div>
        </td>
      </tr>
      {props.open && (
        <tr className="border-t border-line bg-surface-soft">
          <td colSpan={9} className="px-3 py-3">
            <Payslips runId={id} slipEntity={props.slipEntity} />
          </td>
        </tr>
      )}
    </>
  );
}

function Payslips({
  runId,
  slipEntity,
}: {
  runId: string;
  slipEntity: UiEntitySchema | undefined;
}) {
  const [slips, setSlips] = useState<BoundedRecords | null>(null);
  const [employees, setEmployees] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const page = await listAllRecords(PAYSLIP_SLUG, `run_id=${encodeURIComponent(runId)}`);
        setSlips(page);
        const people = await listAllRecords("employees", "").catch(() => null);
        const names = new Map<string, string>();
        for (const e of people?.records ?? []) {
          names.set(
            text(e, "id"),
            [text(e, "given_name"), text(e, "family_name")].filter((s) => s !== "").join(" ") ||
              text(e, "employee_number"),
          );
        }
        setEmployees(names);
      } catch (e: unknown) {
        setError(requestFailureSentence(e));
      }
    })();
  }, [runId]);

  if (error !== null) return <p className="text-sm text-brand-700">{error}</p>;
  if (slips === null) return null;
  if (slips.records.length === 0)
    return <p className="text-sm text-ink-muted">{tr("payroll.noPayslips")}</p>;
  const anyUnverified = slips.records.some((s) => s["rule_set_verified"] === false);
  const anyRefused = slips.records.some((s) => text(s, "status") === "refused");
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold text-ink">{tr("payroll.payslipsHeading")}</h3>
      {anyUnverified && (
        <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          {tr("payroll.unverifiedWarning")}
        </p>
      )}
      {anyRefused && (
        <p className="rounded-lg border border-brand-200 bg-brand-50 px-3 py-2 text-xs text-brand-700">
          {tr("payroll.refusedWarning")}
        </p>
      )}
      <table className="min-w-full text-xs">
        <thead className="text-ink-muted">
          <tr>
            <th className="px-2 py-1 text-start">{tr("payroll.employee")}</th>
            <th className="px-2 py-1 text-start">{tr("payroll.status")}</th>
            <th className="px-2 py-1 text-start">{tr("payroll.gross")}</th>
            <th className="px-2 py-1 text-start">{tr("payroll.net")}</th>
            <th className="px-2 py-1 text-start">{tr("payroll.ruleSet")}</th>
            <th className="px-2 py-1 text-start" />
          </tr>
        </thead>
        <tbody>
          {slips.records.map((s) => {
            const id = text(s, "id");
            const status = text(s, "status");
            return (
              <tr key={id} className="border-t border-line">
                <td className="px-2 py-1">
                  {employees.get(text(s, "employee_id")) ?? localizeDigits(text(s, "employee_id"))}
                </td>
                <td className="px-2 py-1">
                  {enumLabel(fieldOf(slipEntity, "status"), status)}
                  {status === "refused" && (
                    <span className="block text-brand-700">
                      {tr("payroll.refusedBecause", { code: text(s, "refusal_code") })}
                    </span>
                  )}
                </td>
                <td className="px-2 py-1">{localizeDigits(money(s["gross"]))}</td>
                <td className="px-2 py-1">{localizeDigits(money(s["net"]))}</td>
                <td className="px-2 py-1">
                  {localizeDigits(text(s, "rule_set_id"))}{" "}
                  <span
                    className={
                      s["rule_set_verified"] === false ? "text-amber-700" : "text-ink-muted"
                    }
                  >
                    {s["rule_set_verified"] === false
                      ? tr("payroll.unverified")
                      : s["rule_set_verified"] === true
                        ? tr("payroll.verified")
                        : ""}
                  </span>
                </td>
                <td className="px-2 py-1">
                  {status !== "refused" && (
                    <Link
                      className="text-brand-700 underline"
                      href={`/payroll/payslips/${encodeURIComponent(id)}`}
                    >
                      {tr("payroll.open")}
                    </Link>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
