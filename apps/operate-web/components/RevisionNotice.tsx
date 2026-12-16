import { revisionStanding, type RevisionFragment } from "@/lib/revision";

/** What a revised proposal revises and what it removes from it (ADR-0493). */
export function RevisionNotice({ revision }: { revision: RevisionFragment }) {
  const standing = revisionStanding(revision);
  switch (standing.kind) {
    case "base_gone":
      return (
        <p className="text-sm text-ink-muted">
          Revises a proposal that is no longer available, so what it changed cannot be shown.
        </p>
      );
    case "not_compared":
      return (
        <p className="text-sm text-ink-muted">
          Revises <span className="font-semibold text-ink">{standing.baseName}</span>. The two could
          not be compared, so whether anything was removed is not known.
        </p>
      );
    case "removes_nothing":
      return (
        <p className="text-sm text-ink-muted">
          Revises <span className="font-semibold text-ink">{standing.baseName}</span> and removes
          nothing from it.
        </p>
      );
    case "removes":
      return (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <p className="font-semibold">
            Revises {standing.baseName}, and removes or renames {standing.lines.length}{" "}
            {standing.lines.length === 1 ? "thing" : "things"} it declares:
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5 font-mono text-xs">
            {standing.lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      );
  }
}
