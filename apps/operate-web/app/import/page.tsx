"use client";

import { useMemo, useRef, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  analyzeImport,
  commitRows,
  errorReportCsv,
  mappingOf,
  pickableSheets,
  postRow,
  previewImport,
  readImportFile,
  suggestImport,
  summarizeCommit,
  type CommitOutcome,
  type ImportAnalysis,
  type ImportFile,
  type ImportPreview,
  type ImportSuggestion,
  type MappingSource,
} from "@/lib/import";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { canAccess, useSchema } from "@/lib/schema";
import { tr, trn, uiIntlTag } from "@/lib/i18n";

/**
 * Importing records from a spreadsheet (ADR-0497). The server reads the file, proposes a mapping and
 * previews every row; nothing is written until the person approves the preview, and then each row is
 * written by this browser's own create request, as them — the same route the record form uses. The
 * file may be CSV, JSON Lines or an Excel workbook (ADR-0585); for a workbook the person picks the
 * sheet, and every step sends that sheet's name with the file.
 */

const SOURCE_LABEL: Readonly<Record<MappingSource, string>> = {
  header: "header",
  shape: tr("import.valueShape"),
  model: tr("import.aiSuggestion"),
  person: "you",
};

/** Who chose a column's field, shown only while the column is mapped. */
function sourceLabel(field: string | null, source: MappingSource | null): string {
  return field === null || source === null ? "" : SOURCE_LABEL[source];
}

/** The page's own sentence for a step that failed: the route not being mounted has a deployment remedy. */
function failureSentence(err: unknown): string {
  if (classifyRequestFailure(err).kind === "not_served") {
    return tr("import.deploymentDoesNotServeImport");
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
  const [file, setFile] = useState<ImportFile | null>(null);
  const [sheet, setSheet] = useState<string | null>(null);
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

  const onFile = async (picked: File | null) => {
    setError(null);
    setAnalysis(null);
    setSuggestion(null);
    resetAfterMapping();
    setFile(null);
    setSheet(null);
    setFileName(picked?.name ?? null);
    if (picked === null) return;
    const read = await readImportFile(picked);
    if (read === null) {
      setError(tr("import.fileKindNotRead"));
      return;
    }
    setFile(read);
  };

  const analyze = async (chosenSheet: string | null = sheet) => {
    if (file === null || entity === "") return;
    setBusy(chosenSheet === null ? tr("import.readingFile") : tr("import.readingSheet"));
    setError(null);
    setSuggestion(null);
    resetAfterMapping();
    try {
      const a = await analyzeImport(entity, file, chosenSheet);
      setAnalysis(a);
      setSheet(a.sheet ?? null);
      setMapping(mappingOf(a.columns));
      setSources(Object.fromEntries(a.columns.map((c) => [c.column, c.source])));
    } catch (err) {
      setAnalysis(null);
      setError(tr("import.couldNotReadFile", { v0: failureSentence(err) }));
    } finally {
      setBusy(null);
    }
  };

  const suggest = async () => {
    if (file === null || analysis === null) return;
    setBusy(tr("import.askingAiModelAboutUnmapped"));
    setError(null);
    try {
      const s = await suggestImport(analysis.entity, file, sheet, mapping);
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
      setError(tr("import.couldNotGetSuggestion", { v0: failureSentence(err) }));
    } finally {
      setBusy(null);
    }
  };

  const runPreview = async () => {
    if (file === null || analysis === null) return;
    setBusy(tr("import.checkingEveryRow"));
    setError(null);
    setApproved(false);
    setOutcomes(null);
    try {
      setPreview(await previewImport(analysis.entity, file, sheet, mapping));
    } catch (err) {
      setPreview(null);
      setError(tr("import.couldNotPreview", { v0: failureSentence(err) }));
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
    setBusy(tr("import.importing"));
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
  const sheets = analysis !== null ? pickableSheets(analysis) : [];

  return (
    <>
      <Topbar title={tr("common.import")} subtitle={tr("import.loadRecordsFromFile")} />
      <div className="space-y-6 px-8 py-6">
        <section className="card space-y-4 p-5">
          <p className="text-sm text-ink-muted">{tr("import.chooseWhatYouImporting")}</p>
          <div className="flex flex-wrap items-end gap-4">
            <label className="text-sm">
              <span className="mb-1 block font-semibold text-ink">{tr("import.records")}</span>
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
                <option value="">{tr("common.choose")}</option>
                {creatable.map((e) => (
                  <option key={e.name} value={e.name}>
                    {e.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block font-semibold text-ink">{tr("import.file")}</span>
              <input
                type="file"
                accept=".csv,text/csv,.jsonl,.ndjson,.json,application/json,.xlsx,.xlsm"
                onChange={(e) => void onFile(e.target.files?.[0] ?? null)}
                className="text-sm"
              />
            </label>
            <button
              className="btn btn-primary"
              disabled={file === null || entity === "" || busy !== null}
              onClick={() => void analyze(null)}
            >
              {tr("import.readFile")}
            </button>
          </div>
          {fileName !== null && file !== null && (
            <p className="text-xs text-ink-faint">
              {trn("import.fileSummary", { fileName, v0: file.bytes.toLocaleString(uiIntlTag()) })}
            </p>
          )}
        </section>

        {busy !== null && <div className="text-sm text-ink-muted">{busy}</div>}
        {error !== null && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">
            {error}
          </div>
        )}

        {analysis !== null && (
          <section className="card space-y-3 p-5">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-bold text-ink">{tr("import.mapColumnsFields")}</h2>
              {sheets.length > 0 && (
                <label className="flex items-center gap-2 text-sm">
                  <span className="font-semibold text-ink">{tr("import.sheet")}</span>
                  <select
                    value={analysis.sheet ?? ""}
                    disabled={busy !== null}
                    onChange={(e) => void analyze(e.target.value)}
                    className="rounded-lg border border-line px-2 py-1"
                  >
                    {sheets.map((s) => (
                      <option key={s.name} value={s.name}>
                        {s.hidden ? tr("import.sheetHidden", { v0: s.name }) : s.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <span className="chip">
                {trn("import.rows", { v0: analysis.rowCount.toString() })}
              </span>
              {analysis.blankRowsSkipped > 0 && (
                <span className="chip">
                  {trn("import.blankRowsSkipped", { v0: analysis.blankRowsSkipped.toString() })}
                </span>
              )}
              <div className="ms-auto flex gap-2">
                {analysis.assistAvailable && (
                  <button
                    className="btn btn-ghost"
                    disabled={busy !== null}
                    onClick={() => void suggest()}
                  >
                    {tr("import.suggestRestAi")}
                  </button>
                )}
                <button
                  className="btn btn-primary"
                  disabled={busy !== null}
                  onClick={() => void runPreview()}
                >
                  {tr("common.preview")}
                </button>
              </div>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-start text-xs uppercase tracking-wide text-ink-faint">
                  <th className="py-1">{tr("import.column")}</th>
                  <th className="py-1">{tr("import.valuesLookLike")}</th>
                  <th className="py-1">{tr("common.field")}</th>
                  <th className="py-1">{tr("import.matched")}</th>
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
                          setSources((s) => ({
                            ...s,
                            [c.column]: value === null ? null : "person",
                          }));
                          resetAfterMapping();
                        }}
                        className="rounded-lg border border-line px-2 py-1"
                      >
                        <option value="">{tr("import.doNotImport")}</option>
                        {fieldOptions.map((f) => (
                          <option key={f.name} value={f.name}>
                            {f.name}
                            {f.required ? tr("import.required") : ""}
                            {f.sensitive ? tr("import.sensitive") : ""}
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
                  {trn("import.aiModelWasAskedAbout", {
                    v0: suggestion.asked.length.toString(),
                    v1: suggestion.accepted.length.toString(),
                  })}
                </p>
                {suggestion.withheld.length > 0 && (
                  <p>
                    {trn("import.valuesColumnSWereNot", {
                      v0: suggestion.withheld.length.toString(),
                    })}
                  </p>
                )}
                {suggestion.rejected.length > 0 && (
                  <p>
                    {trn("import.ignoredProposalSNamedNo", {
                      v0: suggestion.rejected.length.toString(),
                    })}
                  </p>
                )}
              </div>
            )}
          </section>
        )}

        {preview !== null && (
          <section className="card space-y-3 p-5">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-bold text-ink">{tr("common.preview")}</h2>
              <span className="chip">
                {trn("import.ready", { v0: preview.okCount.toString() })}
              </span>
              <span className="chip">
                {trn("import.problems", { v0: preview.errorCount.toString() })}
              </span>
              {errorRows.length > 0 && (
                <button
                  className="btn btn-ghost ms-auto"
                  onClick={() =>
                    download(
                      `${preview.entity}-import-errors.csv`,
                      errorReportCsv(preview, outcomes ?? []),
                    )
                  }
                >
                  {tr("import.downloadErrorReport")}
                </button>
              )}
            </div>
            {errorRows.length > 0 && (
              <div className="max-h-72 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-start text-xs uppercase tracking-wide text-ink-faint">
                      <th className="py-1">{tr("import.row")}</th>
                      <th className="py-1">{tr("import.column")}</th>
                      <th className="py-1">{tr("import.problem")}</th>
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
                  <p className="pt-2 text-xs text-ink-faint">
                    {tr("import.showingFirst200RowsProblems")}
                  </p>
                )}
              </div>
            )}
            {preview.okCount > 0 && outcomes === null && (
              <div className="flex flex-wrap items-center gap-4 border-t border-line pt-3">
                <label className="flex items-center gap-2 text-sm">
                  {trn("import.iHaveCheckedMappingPreview", {
                    input: (
                      <input
                        type="checkbox"
                        checked={approved}
                        onChange={(e) => setApproved(e.target.checked)}
                      />
                    ),
                  })}
                </label>
                <button
                  className="btn btn-primary"
                  disabled={!approved || busy !== null}
                  onClick={() => void commit()}
                >
                  {trn("import.createRecordS", { v0: preview.okCount.toString() })}
                </button>
                {errorRows.length > 0 && (
                  <span className="text-xs text-ink-faint">
                    {tr("import.rowsProblemsSkippedFixThem")}
                  </span>
                )}
              </div>
            )}
          </section>
        )}

        {outcomes !== null && (
          <section className="card space-y-3 p-5">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-bold text-ink">{tr("common.import")}</h2>
              {progress !== null && (
                <span className="chip">
                  {trn("import.of", {
                    v0: progress.done.toString(),
                    v1: progress.total.toString(),
                  })}
                </span>
              )}
              {busy !== null && (
                <button className="btn btn-ghost ms-auto" onClick={() => (stopRef.current = true)}>
                  {tr("import.stop")}
                </button>
              )}
            </div>
            {summary !== null && (
              <p className="text-sm text-ink-muted">
                {trn("import.createdAlreadyImportedFromFile", {
                  v0: summary.created.toString(),
                  v1: summary.replayed.toString(),
                  v2: summary.refused.toString(),
                  v3: stopped ? tr("import.stoppedRowsAlreadyCreatedStay") : "",
                })}
              </p>
            )}
            {preview !== null &&
              summary !== null &&
              (summary.refused > 0 || errorRows.length > 0) &&
              busy === null && (
                <button
                  className="btn btn-ghost"
                  onClick={() =>
                    download(
                      `${preview.entity}-import-errors.csv`,
                      errorReportCsv(preview, outcomes),
                    )
                  }
                >
                  {tr("import.downloadErrorReport")}
                </button>
              )}
          </section>
        )}
      </div>
    </>
  );
}
