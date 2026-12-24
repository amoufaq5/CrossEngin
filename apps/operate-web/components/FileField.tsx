"use client";

// A `file` field, edited and shown (ADR-0584). The value is a file id; the control uploads the chosen
// file straight to the bucket through a presigned URL and hands the form the id of the completed
// upload. Shown, it names the file and offers a download through a fresh presigned URL.

import { useEffect, useRef, useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import {
  StorageTransferError,
  fileDownloadUrl,
  fileStorageAvailability,
  formatFileSize,
  getFile,
  isFileId,
  uploadFile,
  type FileStorageAvailability,
  type StoredFile,
  type UploadStage,
} from "@/lib/file-uploads";
import { tr } from "@/lib/i18n";
import { explainRefusal } from "@/lib/refusal-explain";
import type { UiFieldSchema } from "@/lib/schema";

const BUTTON =
  "rounded-lg border border-line bg-white px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-soft disabled:opacity-60";

const STAGE_LABEL: Readonly<Record<UploadStage, () => string>> = {
  hashing: () => tr("fileUpload.stageHashing"),
  requesting: () => tr("fileUpload.stageRequesting"),
  sending: () => tr("fileUpload.stageSending"),
  completing: () => tr("fileUpload.stageCompleting"),
};

function useAvailability(): FileStorageAvailability | null {
  const [state, setState] = useState<FileStorageAvailability | null>(null);
  useEffect(() => {
    let alive = true;
    void fileStorageAvailability().then((a) => alive && setState(a));
    return () => {
      alive = false;
    };
  }, []);
  return state;
}

/** The stored file behind an id, or the reason it could not be read. */
function useStoredFile(id: string): { file: StoredFile | null; error: unknown; loading: boolean } {
  const [state, setState] = useState<{ id: string; file: StoredFile | null; error: unknown }>({
    id: "",
    file: null,
    error: null,
  });
  useEffect(() => {
    if (!isFileId(id)) return;
    let alive = true;
    getFile(id)
      .then((file) => alive && setState({ id, file, error: null }))
      .catch((error: unknown) => alive && setState({ id, file: null, error }));
    return () => {
      alive = false;
    };
  }, [id]);
  if (!isFileId(id)) return { file: null, error: null, loading: false };
  if (state.id !== id) return { file: null, error: null, loading: true };
  return { file: state.file, error: state.error, loading: false };
}

function shortSentence(err: unknown): string {
  return explainRefusal(err)?.what ?? (err instanceof Error ? err.message : String(err));
}

function DownloadButton({ id }: { id: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function download(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      // A navigation, not a fetch: the object is served as an attachment, so the page stays, and a
      // navigation is not subject to this app's `connect-src`.
      window.location.assign(await fileDownloadUrl(id));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="inline-flex flex-col">
      <button type="button" className={BUTTON} disabled={busy} onClick={() => void download()}>
        {busy ? tr("fileUpload.preparingDownload") : tr("fileUpload.download")}
      </button>
      {error !== null && (
        <span className="mt-1 text-xs text-brand-600">{shortSentence(error)}</span>
      )}
    </span>
  );
}

function FileSummary({ id }: { id: string }) {
  const { file, error, loading } = useStoredFile(id);
  if (loading) return <span className="text-xs text-ink-faint">{tr("common.loading")}</span>;
  if (file === null) {
    return (
      <span className="text-xs text-ink-muted">
        <span className="font-mono">{id}</span>
        {error !== null && <span className="block text-brand-600">{shortSentence(error)}</span>}
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-sm text-ink">
      <span className="font-medium break-all" dir="auto">
        {file.filename}
      </span>
      <span className="text-xs text-ink-faint">{formatFileSize(file.sizeBytes)}</span>
      {file.status === "available" ? (
        <DownloadButton id={id} />
      ) : (
        <span className="text-xs text-amber-700">{tr("fileUpload.notYetAvailable")}</span>
      )}
    </span>
  );
}

/** A `file` field's value on a record page: the file's name and size, and a download. */
export function FileValue({ value }: { value: unknown }) {
  if (typeof value !== "string" || value === "") return <span className="text-ink-faint">—</span>;
  if (!isFileId(value)) {
    // A value written before ADR-0487 could be any JSON; it names no uploaded file.
    return <span className="text-xs text-ink-muted">{tr("fileUpload.notAnUpload")}</span>;
  }
  return <FileSummary id={value} />;
}

/** A `file` field on a form: upload, replace or clear. */
export function FileField({
  field,
  entityName,
  value,
  onChange,
  disabled,
  invalid,
  describedById,
}: {
  field: UiFieldSchema;
  entityName: string;
  value: string;
  onChange: (fileId: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  describedById?: string;
}) {
  const availability = useAvailability();
  const input = useRef<HTMLInputElement>(null);
  const [stage, setStage] = useState<UploadStage | null>(null);
  const [error, setError] = useState<unknown>(null);
  const current = typeof value === "string" ? value : "";

  async function chosen(file: File | undefined): Promise<void> {
    if (file === undefined) return;
    setError(null);
    try {
      const stored = await uploadFile(entityName, field.name, file, setStage);
      onChange(stored.id);
    } catch (e) {
      setError(e);
    } finally {
      setStage(null);
      if (input.current !== null) input.current.value = "";
    }
  }

  if (availability === "not_served") {
    return (
      <div
        className="text-xs text-ink-muted"
        aria-describedby={invalid === true ? describedById : undefined}
      >
        {current !== "" && (
          <div className="mb-1">
            <FileValue value={current} />
          </div>
        )}
        <p>{tr("fileUpload.storageNotServed")}</p>
      </div>
    );
  }

  const busy = stage !== null;
  return (
    <div
      className={`rounded-lg border px-3 py-2 ${invalid === true ? "border-red-400" : "border-line"}`}
      aria-invalid={invalid === true ? true : undefined}
      aria-describedby={invalid === true ? describedById : undefined}
    >
      {current !== "" ? (
        <div className="mb-2">
          <FileValue value={current} />
        </div>
      ) : (
        <p className="mb-2 text-xs text-ink-faint">{tr("fileUpload.noFile")}</p>
      )}
      <input
        ref={input}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        disabled={disabled === true || busy}
        onChange={(e) => void chosen(e.target.files?.[0])}
      />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={BUTTON}
          disabled={disabled === true || busy || availability === null}
          onClick={() => input.current?.click()}
        >
          {current === "" ? tr("fileUpload.choose") : tr("fileUpload.replace")}
        </button>
        {current !== "" && (
          <button
            type="button"
            className={BUTTON}
            disabled={disabled === true || busy}
            onClick={() => onChange("")}
          >
            {tr("fileUpload.clear")}
          </button>
        )}
        {busy && <span className="text-xs text-ink-muted">{STAGE_LABEL[stage]()}</span>}
      </div>
      {current !== "" && !busy && (
        <p className="mt-1 text-[11px] text-ink-faint">{tr("fileUpload.savedWithRecord")}</p>
      )}
      {error !== null && (
        <div className="mt-2 text-xs text-brand-600">
          {error instanceof StorageTransferError ? (
            <p>
              {error.message} {tr("fileUpload.storageFix")}
            </p>
          ) : (
            <RefusalNotice error={error} operation="POST /v1/files" />
          )}
        </div>
      )}
    </div>
  );
}
