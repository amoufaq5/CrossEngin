import { revisionStanding, type RevisionFragment } from "@/lib/revision";
import { tr, trn } from "@/lib/i18n";

/** What a revised proposal revises and what it removes from it (ADR-0493). */
export function RevisionNotice({ revision }: { revision: RevisionFragment }) {
  const standing = revisionStanding(revision);
  switch (standing.kind) {
    case "base_gone":
      return (
        <p className="text-sm text-ink-muted">
          {tr("revisionNotice.revisesProposalNoLongerAvailable")}
        </p>
      );
    case "not_compared":
      return (
        <p className="text-sm text-ink-muted">
          {trn("revisionNotice.revisesTwoCouldNotCompared", {
            span: <span className="font-semibold text-ink">{standing.baseName}</span>,
          })}
        </p>
      );
    case "removes_nothing":
      return (
        <p className="text-sm text-ink-muted">
          {trn("revisionNotice.revisesRemovesNothingFrom", {
            span: <span className="font-semibold text-ink">{standing.baseName}</span>,
          })}
        </p>
      );
    case "removes":
      return (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <p className="font-semibold">
            {trn("revisionNotice.revisesRemovesRenamesDeclares", {
              baseName: standing.baseName,
              count: standing.lines.length,
            })}
          </p>
          <ul className="mt-2 list-disc space-y-1 ps-5 font-mono text-xs">
            {standing.lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      );
  }
}
