"use client";

import { useMemo, useRef, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  analyzeImport,
  commitRows,
  errorReportCsv,
  mappingOf,
  postRow,
  previewImport,
  suggestImport,
  summarizeCommit,
  type CommitOutcome,
  type ImportAnalysis,
  type ImportPreview,
  type ImportSuggestion,
  type MappingSource,
} from "@/lib/import";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { canAccess, useSchema } from "@/lib/schema";

/**
 * Importing records from a spreadsheet (ADR-0497). The server reads the file, proposes a mapping and
 * previews every row; nothing is written until the person approves the preview, and then each row is
 * written by this browser's own create request, as them — the same route the record form uses.
 */

const SOURCE_LABEL: Readonly<Record<MappingSource, string>> = {
  header: "header",
  shape: "value shape",
  model: "AI suggestion",
  person: "you",
};

/** Who chose a column's field, shown only while the column is mapped. */
function sourceLabel(field: string | null, source: MappingSource | null): string {
  return field === null || source === null ? "" : SOURCE_LABEL[source];
}

/** The page's own sentence for a step that failed: the route not being mounted has a deployment remedy. */
function failureSentence(err: unknown): string {
  if (classifyRequestFailure(err).kind === "not_served") {
    return "this deployment does not serve the import (the API needs --record-import).";
  }
  return requestFailureSentence(err);
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export default function ImportPage() {
  const { schema } = useSchema();
  const creatable = useMemo(
    () => (schema === null ? [] : schema.entities.filter((e) => canAccess(schema, e, "create"))),
    [schema],
  );
  const [entity, setEntity] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [csv, setCsv] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<ImportAnalysis | null>(null);
  const [mapping, setMapping] = useState<Record<string, string | null>>({});
  const [sources, setSources] = useState<Record<string, MappingSource | null>>({});
  const [suggestion, setSuggestion] = useState<ImportSuggestion | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [outcomes, setOutcomes] = useState<readonly CommitOutcome[] | null>(null);
  const [stopped, setStopped] = useState(false);
  const stopRef = useRef(false);

  const resetAfterMapping = () => {
    setPreview(null);
    setApproved(false);
    setOutcomes(null);
  };

  const onFile = async (file: File | null) => {
    setError(null);
    setAnalysis(null);
    setSuggestion(null);
    resetAfterMapping();
    setCsv(null);
    setFileName(file?.name ?? null);
    if (file === null) return;
    if (/\.(xlsx|xlsm|xls|ods|numbers)$/i.test(file.name)) {
      setError("only CSV files are read: open the workbook and save or export the sheet as CSV (comma-separated).");
      return;
    }
    setCsv(await file.text());
  };

  const analyze = async () => {
    if (csv === null || entity === "") return;
    setBusy("Reading the file…");
    setError(null);
    setSuggestion(null);
    resetAfterMapping();
    try {
      const a = await analyzeImport(entity, csv);
      setAnalysis(a);
      setMapping(mappingOf(a.columns));
      setSources(Object.fromEntries(a.columns.map((c) => [c.column, c.source])));
    } catch (err) {
      setAnalysis(null);
      setError(`Could not read the file: ${failureSentence(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const suggest = async () => {
    if (csv === null || analysis === null) return;
    setBusy("Asking the AI model about the unmapped columns…");
    setError(null);
    try {
      const s = await suggestImport(analysis.entity, csv, mapping);
      setSuggestion(s);
      if (s.accepted.length > 0) {
        setMapping((m) => {
          const next = { ...m };
          for (const a of s.accepted) if (next[a.column] === null) next[a.column] = a.field;
          return next;
        });
        setSources((src) => {
          const next = { ...src };
          for (const a of s.accepted) next[a.column] = "model";
          return next;
        });
        resetAfterMapping();
      }
    } catch (err) {
      setError(`Could not get a suggestion: ${failureSentence(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const runPreview = async () => {
    if (csv === null || analysis === null) return;
    setBusy("Checking every row…");
    setError(null);
    setApproved(false);
    setOutcomes(null);
    try {
      setPreview(await previewImport(analysis.entity, csv, mapping));
    } catch (err) {
      setPreview(null);
      setError(`Could not preview: ${failureSentence(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const commit = async () => {
    if (preview === null || !approved) return;
    stopRef.current = false;
    setStopped(false);
    setError(null);
    setOutcomes([]);
    setBusy("Importing…");
    setProgress({ done: 0, total: preview.okCount });
    const done: CommitOutcome[] = [];
    try {
      const result = await commitRows(
        preview.createPath,
        preview.rows,
        postRow,
        (n, total, outcome) => {
          done.push(outcome);
          setProgress({ done: n, total });
          setOutcomes([...done]);
        },
        () => stopRef.current,
      );
      setStopped(result.stopped);
    } finally {
      setBusy(null);
    }
  };

  const fieldOptions = analysis?.fields.filter((f) => f.importable) ?? [];
  const summary = outcomes !== null ? summarizeCommit(outcomes) : null;
  const errorRows = preview?.rows.filter((r) => !r.ok) ?? [];

  return (
    <>
      <Topbar title="Import" subtitle="Load records from a spreadsheet saved as CSV" />
      <div className="space-y-6 px-8 py-6">
        <section className="card space-y-4 p-5">
          <p className="text-sm text-ink-muted">
            Choose what you are importing and a CSV file (comma-separated, with a header row; an Excel
            workbook must first be saved or exported as CSV). Nothing is created until you have seen
            the preview and approved it, and each record is then created by you, exactly as if you
            had typed it in.
          </p>
          <div className="flex flex-wrap items-end gap-4">
            <label className="text-sm">
              <span className="mb-1 block font-semibold text-ink">Records</span>
              <select
                value={entity}
                onChange={(e) => {
                  setEntity(e.target.value);
                  setAnalysis(null);
                  setSuggestion(null);
                  resetAfterMapping();
                }}
                className="rounded-lg border border-line px-3 py-1.5"
              >
                <option value="">Choose…</option>
                {creatable.map((e) => (
                  <option key={e.name} value={e.name}>
                    {e.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block font-semibold text-ink">File</span>
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => void onFile(e.target.files?.[0] ?? null)}
                className="text-sm"
              />
            </label>
            <button
              className="btn btn-primary"
              disabled={csv === null || entity === "" || busy !== null}
              onClick={() => void analyze()}
            >
              Read file
            </button>
          </div>
          {fileName !== null && csv !== null && (
            <p className="text-xs text-ink-faint">
              {fileName} — {csv.length.toLocaleString()} characters
            </p>
          )}
        </section>

        {busy !== null && <div className="text-sm text-ink-muted">{busy}</div>}
        {error !== null && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{error}</div>
        )}

        {analysis !== null && (
          <section className="card space-y-3 p-5">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-bold text-ink">Map columns to fields</h2>
              <span className="chip">{analysis.rowCount.toString()} rows</span>
              {analysis.blankRowsSkipped > 0 && (
                <span className="chip">{analysis.blankRowsSkipped.toString()} blank rows skipped</span>
              )}
              <div className="ml-auto flex gap-2">
                {analysis.assistAvailable && (
                  <button className="btn btn-ghost" disabled={busy !== null} onClick={() => void suggest()}>
                    Suggest the rest with AI
                  </button>
                )}
                <button className="btn btn-primary" disabled={busy !== null} onClick={() => void runPreview()}>
                  Preview
                </button>
              </div>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-ink-faint">
                  <th className="py-1">Column</th>
                  <th className="py-1">Values look like</th>
                  <th className="py-1">Field</th>
                  <th className="py-1">Matched by</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {analysis.columns.map((c) => (
                  <tr key={c.column}>
                    <td className="py-1.5 font-medium text-ink">{c.column}</td>
                    <td className="py-1.5 text-ink-muted">{c.inferredType}</td>
                    <td className="py-1.5">
                      <select
                        value={mapping[c.column] ?? ""}
                        onChange={(e) => {
                          const value = e.target.value === "" ? null : e.target.value;
                          setMapping((m) => ({ ...m, [c.column]: value }));
                          setSources((s) => ({ ...s, [c.column]: value === null ? null : "person" }));
                          resetAfterMapping();
                        }}
                        className="rounded-lg border border-line px-2 py-1"
                      >
                        <option value="">Do not import</option>
                        {fieldOptions.map((f) => (
                          <option key={f.name} value={f.name}>
                            {f.name}
                            {f.required ? " (required)" : ""}
                            {f.sensitive ? " · sensitive" : ""}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-1.5 text-xs text-ink-faint">
                      {sourceLabel(mapping[c.column] ?? null, sources[c.column] ?? null)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {suggestion !== null && (
              <div className="space-y-1 text-xs text-ink-muted">
                <p>
                  The AI model was asked about {suggestion.asked.length.toString()} column(s) and proposed{" "}
                  {suggestion.accepted.length.toString()} mapping(s); review them above.
                </p>
                {suggestion.withheld.length > 0 && (
                  <p>
                    Values of {suggestion.withheld.length.toString()} column(s) were not sent to the model,
                    only their headers, because they may hold sensitive data and the model is not hosted
                    on this deployment.
                  </p>
                )}
                {suggestion.rejected.length > 0 && (
                  <p>
                    Ignored {suggestion.rejected.length.toString()} proposal(s) that named no field you can
                    import or a column it was not asked about.
                  </p>
                )}
              </div>
            )}
          </section>
        )}

        {preview !== null && (
          <section className="card space-y-3 p-5">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-bold text-ink">Preview</h2>
              <span className="chip">{preview.okCount.toString()} ready</span>
              <span className="chip">{preview.errorCount.toString()} with problems</span>
              {errorRows.length > 0 && (
                <button
                  className="btn btn-ghost ml-auto"
                  onClick={() => download(`${preview.entity}-import-errors.csv`, errorReportCsv(preview, outcomes ?? []))}
                >
                  Download error report
                </button>
              )}
            </div>
            {errorRows.length > 0 && (
              <div className="max-h-72 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wide text-ink-faint">
                      <th className="py-1">Row</th>
                      <th className="py-1">Column</th>
                      <th className="py-1">Problem</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {errorRows.slice(0, 200).flatMap((r) =>
                      r.ok
                        ? []
                        : r.errors.map((e, i) => (
                            <tr key={`${r.rowNumber.toString()}-${i.toString()}`}>
                              <td className="py-1 tabular-nums">{r.rowNumber}</td>
                              <td className="py-1">{e.column ?? e.field ?? ""}</td>
                              <td className="py-1 text-ink-muted">{e.detail}</td>
                            </tr>
                          )),
                    )}
                  </tbody>
                </table>
                {errorRows.length > 200 && (
                  <p className="pt-2 text-xs text-ink-faint">Showing the first 200 rows with problems; the report has all of them.</p>
                )}
              </div>
            )}
            {preview.okCount > 0 && outcomes === null && (
              <div className="flex flex-wrap items-center gap-4 border-t border-line pt-3">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
                  I have checked the mapping and the preview
                </label>
                <button className="btn btn-primary" disabled={!approved || busy !== null} onClick={() => void commit()}>
                  Create {preview.okCount.toString()} record(s)
                </button>
                {errorRows.length > 0 && (
                  <span className="text-xs text-ink-faint">Rows with problems are skipped; fix them and import the file again.</span>
                )}
              </div>
            )}
          </section>
        )}

        {outcomes !== null && (
          <section className="card space-y-3 p-5">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-bold text-ink">Import</h2>
              {progress !== null && (
                <span className="chip">
                  {progress.done.toString()} of {progress.total.toString()}
                </span>
              )}
              {busy !== null && (
                <button className="btn btn-ghost ml-auto" onClick={() => (stopRef.current = true)}>
                  Stop
                </button>
              )}
            </div>
            {summary !== null && (
              <p className="text-sm text-ink-muted">
                {summary.created.toString()} created, {summary.replayed.toString()} already imported from this
                file earlier, {summary.refused.toString()} refused
                {stopped ? " — stopped; the rows already created stay" : ""}.
              </p>
            )}
            {preview !== null && summary !== null && (summary.refused > 0 || errorRows.length > 0) && busy === null && (
              <button
                className="btn btn-ghost"
                onClick={() => download(`${preview.entity}-import-errors.csv`, errorReportCsv(preview, outcomes))}
              >
                Download error report
              </button>
            )}
          </section>
        )}
      </div>
    </>
  );
}
