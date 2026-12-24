"use client";

// The three moves a person makes on one Article 17 request (ADR-0584): verify it (a different person
// from the one who submitted it), reject it, or extend its Article 12(3) deadline once. Each answer is
// the request's new handle; each refusal is explained from the refusal catalog.

import { useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import {
  VERIFICATION_METHODS,
  defaultExtensionDay,
  extendDeadline,
  extensionCeilingDay,
  extensionInstant,
  rejectRequest,
  rowActions,
  verifyRequest,
  viewerSubmitted,
  type DeletionRequestHandle,
  type VerificationMethod,
} from "@/lib/deletion-requests";
import { codeLabel, tr } from "@/lib/i18n";
import { ApiError } from "@/lib/request-failure";

const BUTTON =
  "rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60";
const QUIET =
  "rounded-lg border border-line bg-white px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft disabled:opacity-60";

type Act = "verify" | "reject" | "extend";

export function DeletionRequestActions({
  handle,
  viewerUserId,
  onChanged,
}: {
  handle: DeletionRequestHandle;
  viewerUserId: string | null;
  onChanged: (next: DeletionRequestHandle, act: Act) => void;
}) {
  const actions = rowActions(handle);
  const [method, setMethod] = useState<VerificationMethod>(VERIFICATION_METHODS[0]);
  const [reason, setReason] = useState("");
  const [day, setDay] = useState<string>(() => defaultExtensionDay(handle) ?? "");
  const [extensionReason, setExtensionReason] = useState("");
  const [busy, setBusy] = useState<Act | null>(null);
  const [failure, setFailure] = useState<{ act: Act; err: unknown } | null>(null);
  const submittedByViewer = viewerSubmitted(handle, viewerUserId);
  const ceiling = extensionCeilingDay(handle.submittedAt);

  async function run(act: Act, call: () => Promise<DeletionRequestHandle>): Promise<void> {
    setBusy(act);
    setFailure(null);
    try {
      onChanged(await call(), act);
    } catch (err) {
      setFailure({ act, err });
    } finally {
      setBusy(null);
    }
  }

  if (!actions.verify && !actions.reject && !actions.extend) {
    return <p className="text-xs text-ink-faint">{tr("deletionRequests.noMovesFromStatus")}</p>;
  }

  const refusal = (act: Act) =>
    failure?.act === act ? (
      <div className="mt-2 rounded-lg border border-brand-200 bg-brand-50 px-3 py-2 text-xs text-brand-700">
        {failure.err instanceof ApiError &&
          failure.err.code === "four_eyes_required" &&
          act === "verify" && (
            <p className="mb-1 font-semibold">{tr("deletionRequests.fourEyesVerify")}</p>
          )}
        <RefusalNotice
          error={failure.err}
          operation={`POST /v1/platform/deletion-requests/{id}/${act === "extend" ? "extend-deadline" : act}`}
        />
      </div>
    ) : null;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      {actions.verify && (
        <div className="rounded-lg border border-line p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-faint">
            {tr("deletionRequests.verifyTitle")}
          </h4>
          <p className="mt-1 text-xs text-ink-muted">{tr("deletionRequests.verifyHelp")}</p>
          {submittedByViewer && (
            <p className="mt-1 text-xs font-medium text-amber-700">
              {tr("deletionRequests.youSubmittedThis")}
            </p>
          )}
          <label className="label mt-2" htmlFor={`verify-method-${handle.requestId}`}>
            {tr("deletionRequests.verificationMethod")}
          </label>
          <select
            id={`verify-method-${handle.requestId}`}
            className="field"
            value={method}
            onChange={(e) => setMethod(e.target.value as VerificationMethod)}
          >
            {VERIFICATION_METHODS.map((m) => (
              <option key={m} value={m}>
                {codeLabel(m)}
              </option>
            ))}
          </select>
          <button
            className={`${BUTTON} mt-2`}
            disabled={busy !== null}
            onClick={() => void run("verify", () => verifyRequest(handle.requestId, method))}
          >
            {busy === "verify" ? tr("deletionRequests.verifying") : tr("deletionRequests.verify")}
          </button>
          {refusal("verify")}
        </div>
      )}
      {actions.reject && (
        <div className="rounded-lg border border-line p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-faint">
            {tr("deletionRequests.rejectTitle")}
          </h4>
          <p className="mt-1 text-xs text-ink-muted">{tr("deletionRequests.rejectHelp")}</p>
          <label className="label mt-2" htmlFor={`reject-reason-${handle.requestId}`}>
            {tr("deletionRequests.reason")}
          </label>
          <input
            id={`reject-reason-${handle.requestId}`}
            className="field"
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <button
            className={`${QUIET} mt-2`}
            disabled={busy !== null || reason.trim() === ""}
            onClick={() => void run("reject", () => rejectRequest(handle.requestId, reason.trim()))}
          >
            {busy === "reject" ? tr("deletionRequests.rejecting") : tr("deletionRequests.reject")}
          </button>
          {refusal("reject")}
        </div>
      )}
      {actions.extend && (
        <div className="rounded-lg border border-line p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-faint">
            {tr("deletionRequests.extendTitle")}
          </h4>
          <p className="mt-1 text-xs text-ink-muted">{tr("deletionRequests.extendHelp")}</p>
          <label className="label mt-2" htmlFor={`extend-day-${handle.requestId}`}>
            {tr("deletionRequests.newDeadline")}
          </label>
          <input
            id={`extend-day-${handle.requestId}`}
            type="date"
            className="field"
            value={day}
            max={ceiling ?? undefined}
            onChange={(e) => setDay(e.target.value)}
          />
          {ceiling !== null && (
            <p className="mt-1 text-[11px] text-ink-faint">
              {tr("deletionRequests.latestAllowed", { day: ceiling })}
            </p>
          )}
          <label className="label mt-2" htmlFor={`extend-reason-${handle.requestId}`}>
            {tr("deletionRequests.extensionReason")}
          </label>
          <input
            id={`extend-reason-${handle.requestId}`}
            className="field"
            maxLength={500}
            value={extensionReason}
            onChange={(e) => setExtensionReason(e.target.value)}
          />
          <button
            className={`${QUIET} mt-2`}
            disabled={
              busy !== null || extensionReason.trim() === "" || extensionInstant(day) === null
            }
            onClick={() => {
              const at = extensionInstant(day);
              if (at !== null)
                void run("extend", () =>
                  extendDeadline(handle.requestId, at, extensionReason.trim()),
                );
            }}
          >
            {busy === "extend" ? tr("deletionRequests.extending") : tr("deletionRequests.extend")}
          </button>
          {refusal("extend")}
        </div>
      )}
    </div>
  );
}
