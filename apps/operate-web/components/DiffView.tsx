"use client";

import { forwardArrow, tr, uiIntlTag } from "@/lib/i18n";

export type DiffImpact = "none" | "additive" | "breaking";

export type WarningImpact = "additive" | "breaking";

export interface DiffWarningView {
  readonly code: string;
  readonly impact: WarningImpact;
  readonly message: string;
  readonly entities: ReadonlyArray<string>;
}

export interface FieldChangeView {
  readonly entity: string;
  readonly field: string;
  readonly change: string;
  readonly from: string | null;
  readonly to: string | null;
}

export interface PermissionChangeView {
  readonly entity: string;
  readonly operation: string;
  readonly granted: ReadonlyArray<string>;
  readonly revoked: ReadonlyArray<string>;
}

export interface RelationChangeView {
  readonly change: string;
  readonly label: string;
  readonly detail: string | null;
}

export interface LifecycleChangeView {
  readonly entity: string;
  readonly detail: string;
}

export interface RoleChangeView {
  readonly role: string;
  readonly inheritsGained: ReadonlyArray<string>;
  readonly inheritsLost: ReadonlyArray<string>;
}

export interface ObligationChangeView {
  readonly entity: string;
  readonly operation: string;
  readonly from: string | null;
  readonly to: string | null;
}

/**
 * What the left-hand side of the comparison was. `deployment_manifest` is a tenant's first
 * activation compared against what it is served today; `unreadable` is a live system that could not
 * be read, which this page used to call "the first system for this tenant".
 */
export type DiffBaselineView = "active_manifest" | "deployment_manifest" | "unreadable" | "none";

export interface DiffCountsView {
  readonly added: number;
  readonly removed: number;
  readonly modified: number;
  readonly warnings: number;
}

/**
 * One manifest section that differs, as the kernel's section census reports it. The five layers
 * above cover entities, relations, roles, permissions and workflows; this is what tells a reviewer
 * about the other twelve, two of which (`jobs`, `views`) are served by the shipped packs.
 *
 * `mayWithhold` is the kernel's own `manifestSectionChangeMayWithhold` — a *may*, because a
 * changed view can have dropped the column that made a filter serveable and a changed role can
 * have moved a label, and nothing short of re-diffing the section tells those apart.
 *
 * `membersKeyed === false` is `relations` alone, whose members have no name to report; its empty
 * lists mean "there is no key to name" and never "nothing changed", so the counts are what a
 * reader acts on.
 */
export interface SectionChangeView {
  readonly section: string;
  readonly reach: string;
  /**
   * The server's own sentence for this reach. This file used to hold a `Record<string, string>`
   * keyed on the bare `reach` string, and that copy was the **live** one — the one a reviewer
   * reads — while the kernel's map had no non-test reader at all. Its two non-served sentences
   * each dropped a different clause, between them exactly the two facts that separate
   * `validated_only` from `unread`, and both said "runtime" where the measured axis is the
   * *request path*. So the fix is to send the sentence rather than fence the copy.
   *
   * Optional, and the fallback is the bare `reach` rather than a sentence: a server that predates
   * the field would otherwise be papered over with prose this file invented, which is the state
   * being left. Saying less beats saying something false.
   */
  readonly reachNote?: string;
  readonly presence: string;
  readonly membersKeyed: boolean;
  readonly mayWithhold: boolean;
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
  readonly countBefore: number;
  readonly countAfter: number;
}

export interface ManifestDiffView {
  readonly comparable: boolean;
  readonly impact: DiffImpact;
  readonly warnings: ReadonlyArray<DiffWarningView>;
  readonly entitiesAdded: ReadonlyArray<string>;
  readonly entitiesRemoved: ReadonlyArray<string>;
  readonly entitiesModified: ReadonlyArray<string>;
  readonly fieldChanges: ReadonlyArray<FieldChangeView>;
  readonly permissionChanges: ReadonlyArray<PermissionChangeView>;
  readonly relationChanges: ReadonlyArray<RelationChangeView>;
  readonly rolesAdded: ReadonlyArray<string>;
  readonly rolesRemoved: ReadonlyArray<string>;
  readonly lifecycleChanges: ReadonlyArray<LifecycleChangeView>;
  readonly counts: DiffCountsView;
  /** Absent from a server that predates the section census; an absent field reads as today's page. */
  readonly sectionChanges?: ReadonlyArray<SectionChangeView>;
  /** The three below are absent from a server that predates them, and then nothing is rendered. */
  readonly roleChanges?: ReadonlyArray<RoleChangeView>;
  readonly obligationChanges?: ReadonlyArray<ObligationChangeView>;
  readonly baseline?: DiffBaselineView;
}

/**
 * The server sends `change` as an open string. These are the kinds that destroy
 * or reinterpret data already in the live system, so they must read as red even
 * though the diff's overall impact may be summarised as something milder.
 */
const DANGEROUS_CHANGES: ReadonlyArray<string> = [
  "removed",
  "type_changed",
  "narrowed",
  "required_added",
];

const ADDITIVE_CHANGES: ReadonlyArray<string> = ["added"];

function changeTone(change: string): "danger" | "positive" | "neutral" {
  if (DANGEROUS_CHANGES.includes(change)) return "danger";
  if (ADDITIVE_CHANGES.includes(change)) return "positive";
  return "neutral";
}

function changeGlyph(change: string): string {
  const tone = changeTone(change);
  if (tone === "positive") return "+";
  if (tone === "danger") return change === "removed" ? "−" : "~";
  return "~";
}

const CHANGE_CHIP: Readonly<Record<"danger" | "positive" | "neutral", string>> = {
  danger: "bg-brand text-white ring-1 ring-brand-700",
  positive: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/30",
  neutral: "bg-surface-sunken text-ink-muted ring-1 ring-line",
};

function humanize(token: string): string {
  return token.replace(/_/g, " ");
}

/**
 * An incomparable diff is three different facts, and only one of them is "first system". The
 * first-system sentence is said only when the server says there was no live manifest; a server that
 * predates `baseline` gets the sentence that is true of every case, rather than the one that was
 * false whenever the live system could not be read.
 */
const INCOMPARABLE_SENTENCE: Readonly<Record<DiffBaselineView, { title: string; body: string }>> = {
  none: {
    title: tr("diffView.firstSystemTenant"),
    body: tr("diffView.thereNothingCompareAgainstEverything"),
  },
  unreadable: {
    title: tr("diffView.liveSystemCouldNotRead"),
    body: tr("diffView.tenantMayAlreadyServingSystem"),
  },
  active_manifest: {
    title: tr("diffView.liveSystemCouldNotCompared"),
    body: tr("diffView.tenantServesSystemWhoseManifest"),
  },
  deployment_manifest: {
    title: tr("diffView.noComparisonAgainstDeploymentS"),
    body: tr("diffView.deploymentSOwnManifestCould"),
  },
};

export function DiffView({ diff }: { diff: ManifestDiffView }) {
  if (!diff.comparable) {
    const sentence =
      diff.baseline === undefined
        ? {
            title: tr("diffView.noComparisonAvailable"),
            body: tr("diffView.serverSentNoComparisonProposal"),
          }
        : INCOMPARABLE_SENTENCE[diff.baseline];
    return (
      <div className="rounded-xl border border-line bg-surface-soft px-4 py-3">
        <p className="text-sm font-semibold text-ink">{sentence.title}</p>
        <p className="mt-1 text-sm text-ink-muted">{sentence.body}</p>
      </div>
    );
  }

  const roleChanges = diff.roleChanges ?? [];
  const obligationChanges = diff.obligationChanges ?? [];

  const sectionChanges = diff.sectionChanges ?? [];

  // "No changes" is a claim about the whole manifest, so it may not be made while a section
  // differs. The guard is here as well as on the server because a server that reports the
  // sections without folding them into `impact` would otherwise have this page contradict its
  // own payload.
  if (diff.impact === "none" && sectionChanges.length === 0) {
    return (
      <div className="rounded-xl border border-line bg-surface-soft px-4 py-3">
        <p className="text-sm font-semibold text-ink">{tr("diffView.noChanges")}</p>
        <p className="mt-1 text-sm text-ink-muted">
          {tr("diffView.proposalMatchesCurrentlyActiveSystem")}
        </p>
      </div>
    );
  }

  // `diff.impact` as the server computed it, and deliberately **not** re-derived from
  // `sectionChanges` here. The census is coarse by design, and the server suppresses its upgrade
  // for the five sections a detail layer reads — so folding it again on this side applies a rule
  // the server rejected, with a measured consequence: adding one *optional field* changes the
  // `entities` section, `entities` is served, so the census answers may-withhold and this page
  // would read `breaking` over a server that says `additive`. Measured against the real
  // `diffManifests`, which is why there is no second fold left. The `No changes` guard above is a
  // different thing and stays: it reads `sectionChanges` for its *presence*, not its verdict, and
  // keeps this page from claiming nothing changed if it is ever served by a build whose `impact`
  // predates the census.
  const impact = diff.impact;
  const breaking = impact === "breaking";
  const entitiesChanged =
    diff.entitiesAdded.length + diff.entitiesRemoved.length + diff.entitiesModified.length > 0;

  return (
    <div className="space-y-5">
      {diff.baseline === "deployment_manifest" && (
        <div className="rounded-xl border border-line bg-surface-soft px-4 py-3">
          <p className="text-sm font-semibold text-ink">{tr("diffView.firstActivationTenant")}</p>
          <p className="mt-1 text-sm text-ink-muted">
            {tr("diffView.comparedAgainstDeploymentSOwn")}
          </p>
        </div>
      )}
      <div
        className={`rounded-xl px-4 py-3 ${
          breaking ? "bg-brand-50 ring-1 ring-brand-200" : "bg-emerald-50 ring-1 ring-emerald-200"
        }`}
      >
        <div className="flex flex-wrap items-center gap-3">
          <span
            className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide ${
              breaking
                ? "bg-brand text-white ring-1 ring-brand-700"
                : "bg-white text-emerald-700 ring-1 ring-emerald-600/30"
            }`}
          >
            {impact}
          </span>
          <span
            className={`text-sm font-semibold ${breaking ? "text-brand-700" : "text-emerald-800"}`}
          >
            {breaking
              ? tr("diffView.breakingChangesActivatingWillAlter")
              : tr("diffView.additiveChangesOnlyNothingLive")}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <CountPill label={tr("diffView.added")} value={diff.counts.added} />
        <CountPill
          label={tr("diffView.removed")}
          value={diff.counts.removed}
          accent={diff.counts.removed > 0}
        />
        <CountPill label={tr("diffView.modified")} value={diff.counts.modified} />
        <CountPill
          label={tr("diffView.warnings")}
          value={diff.counts.warnings}
          accent={diff.counts.warnings > 0}
        />
      </div>

      {diff.warnings.length > 0 && (
        <div>
          <div className="label">{tr("diffView.warnings")}</div>
          <ul className="divide-y divide-line rounded-xl border border-line">
            {diff.warnings.map((w, i) => (
              <WarningRow key={`${w.code}-${i}`} warning={w} />
            ))}
          </ul>
        </div>
      )}

      {entitiesChanged && (
        <div>
          <div className="label">{tr("common.entities")}</div>
          <div className="space-y-2 rounded-xl border border-line bg-white px-4 py-3">
            <ChipRow label={tr("diffView.added")} names={diff.entitiesAdded} tone="positive" />
            <ChipRow label={tr("diffView.removed")} names={diff.entitiesRemoved} tone="danger" />
            <ChipRow label={tr("diffView.modified")} names={diff.entitiesModified} tone="neutral" />
          </div>
        </div>
      )}

      {diff.fieldChanges.length > 0 && <FieldChangesTable changes={diff.fieldChanges} />}

      {diff.permissionChanges.length > 0 && <PermissionChanges changes={diff.permissionChanges} />}

      {diff.relationChanges.length > 0 && <RelationChanges changes={diff.relationChanges} />}

      {(diff.rolesAdded.length > 0 || diff.rolesRemoved.length > 0) && (
        <div>
          <div className="label">{tr("common.roles")}</div>
          <div className="space-y-2 rounded-xl border border-line bg-white px-4 py-3">
            <ChipRow label={tr("diffView.added")} names={diff.rolesAdded} tone="positive" />
            <ChipRow label={tr("diffView.removed")} names={diff.rolesRemoved} tone="danger" />
          </div>
        </div>
      )}

      {roleChanges.length > 0 && <RoleInheritanceChanges changes={roleChanges} />}

      {obligationChanges.length > 0 && <ObligationChanges changes={obligationChanges} />}

      {diff.lifecycleChanges.length > 0 && <LifecycleChanges changes={diff.lifecycleChanges} />}

      {sectionChanges.length > 0 && <SectionChanges changes={sectionChanges} />}
    </div>
  );
}

function SectionChanges({ changes }: { changes: ReadonlyArray<SectionChangeView> }) {
  return (
    <div>
      <div className="label">{tr("diffView.manifestSections")}</div>
      <ul className="divide-y divide-line rounded-xl border border-line">
        {changes.map((change) => (
          <li key={change.section} className="flex flex-wrap items-start gap-3 px-4 py-3">
            <span
              className={`mt-0.5 inline-flex shrink-0 items-center rounded-md px-2 py-0.5 font-mono text-[11px] font-bold ${
                change.mayWithhold
                  ? "bg-brand text-white ring-1 ring-brand-700"
                  : "bg-surface-sunken text-ink-muted ring-1 ring-line"
              }`}
            >
              {change.section}
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p
                className={`text-sm font-medium ${
                  change.mayWithhold ? "text-brand-700" : "text-ink"
                }`}
              >
                {sectionSentence(change)}
              </p>
              {change.membersKeyed ? (
                <div className="space-y-1">
                  <ChipRow label={tr("diffView.added")} names={change.added} tone="positive" />
                  <ChipRow label={tr("diffView.removed")} names={change.removed} tone="danger" />
                  <ChipRow label={tr("diffView.changed")} names={change.changed} tone="danger" />
                </div>
              ) : null}
              <p className="text-[11px] text-ink-faint">{change.reachNote ?? change.reach}</p>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Says what is known and never more. An unkeyed section gets counts because it has no member to
 * name, and `presence` gets its own sentence because `{}` and an absent key are different
 * manifests to `manifestHash` while neither has a member to list.
 */
function sectionSentence(change: SectionChangeView): string {
  if (change.presence === "added") {
    return tr("diffView.declaredWhereActiveSystemDeclares", {
      section: change.section,
      v0: change.countAfter.toString(),
    });
  }
  if (change.presence === "removed") {
    return tr("diffView.noLongerDeclaredEntriesGo", {
      section: change.section,
      v0: change.countBefore.toString(),
    });
  }
  if (!change.membersKeyed) {
    return tr("diffView.changedEntriesBecomeItsMembers", {
      section: change.section,
      v0: change.countBefore.toString(),
      v1: change.countAfter.toString(),
    });
  }
  const parts: string[] = [];
  if (change.added.length > 0) parts.push(`${change.added.length.toString()} added`);
  if (change.removed.length > 0) parts.push(`${change.removed.length.toString()} removed`);
  if (change.changed.length > 0) parts.push(`${change.changed.length.toString()} changed`);
  return `${change.section}: ${parts.join(", ")}.`;
}

function WarningRow({ warning }: { warning: DiffWarningView }) {
  const breaking = warning.impact === "breaking";
  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3">
      <span
        className={`mt-0.5 inline-flex shrink-0 items-center rounded-md px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide ${
          breaking
            ? "bg-brand text-white ring-1 ring-brand-700"
            : "bg-surface-sunken text-ink-muted ring-1 ring-line"
        }`}
      >
        {warning.impact}
      </span>
      <div className="min-w-0 flex-1">
        <p className={`text-sm font-medium ${breaking ? "text-brand-700" : "text-ink"}`}>
          {warning.message}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[11px] text-ink-faint">{warning.code}</span>
          {warning.entities.map((e) => (
            <span key={e} className="chip">
              {e}
            </span>
          ))}
        </div>
      </div>
    </li>
  );
}

function ChipRow({
  label,
  names,
  tone,
}: {
  label: string;
  names: ReadonlyArray<string>;
  tone: "danger" | "positive" | "neutral";
}) {
  if (names.length === 0) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-1.5">
      <span
        className={`w-20 shrink-0 text-[11px] font-semibold uppercase tracking-wide ${
          tone === "danger" ? "text-brand-700" : "text-ink-faint"
        }`}
      >
        {label}
      </span>
      {names.map((n) => (
        <span
          key={n}
          className={`inline-flex items-center rounded-md px-2 py-0.5 font-mono text-[11px] font-semibold ${CHANGE_CHIP[tone]}`}
        >
          {n}
        </span>
      ))}
    </div>
  );
}

function FieldChangesTable({ changes }: { changes: ReadonlyArray<FieldChangeView> }) {
  return (
    <div>
      <div className="label">{tr("common.fields")}</div>
      <div className="overflow-x-auto rounded-lg border border-line">
        <table className="data-table">
          <thead>
            <tr>
              <th>{tr("diffView.entity")}</th>
              <th>{tr("common.field")}</th>
              <th>{tr("common.change")}</th>
              <th>{tr("diffView.from")}</th>
              <th>{tr("diffView.to")}</th>
            </tr>
          </thead>
          <tbody>
            {changes.map((c, i) => {
              const tone = changeTone(c.change);
              return (
                <tr key={`${c.entity}-${c.field}-${c.change}-${i}`}>
                  <td className="whitespace-nowrap font-mono text-xs text-ink-muted">{c.entity}</td>
                  <td className="whitespace-nowrap">
                    <span
                      aria-hidden
                      className={`me-1.5 font-mono text-xs font-black ${
                        tone === "danger"
                          ? "text-brand-600"
                          : tone === "positive"
                            ? "text-emerald-600"
                            : "text-ink-faint"
                      }`}
                    >
                      {changeGlyph(c.change)}
                    </span>
                    <span
                      className={`font-mono text-xs font-semibold ${
                        tone === "danger" ? "text-brand-700" : "text-ink"
                      }`}
                    >
                      {c.field}
                    </span>
                  </td>
                  <td className="whitespace-nowrap">
                    <span
                      className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-bold ${CHANGE_CHIP[tone]}`}
                    >
                      {humanize(c.change)}
                    </span>
                  </td>
                  <td className="whitespace-nowrap text-ink-muted">
                    {c.from === null ? <span className="text-ink-faint">—</span> : c.from}
                  </td>
                  <td className="whitespace-nowrap text-ink-muted">
                    {c.to === null ? <span className="text-ink-faint">—</span> : c.to}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PermissionChanges({ changes }: { changes: ReadonlyArray<PermissionChangeView> }) {
  return (
    <div>
      <div className="label">{tr("common.permissions")}</div>
      <ul className="divide-y divide-line rounded-xl border border-line">
        {changes.map((c, i) => (
          <li key={`${c.entity}-${c.operation}-${i}`} className="px-4 py-3">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="font-mono text-xs font-semibold text-ink">{c.entity}</span>
              <span className="text-[11px] font-bold uppercase tracking-wide text-ink-muted">
                {c.operation}
              </span>
            </div>
            <div className="mt-1.5 space-y-1.5">
              {c.granted.length > 0 && (
                <div className="flex flex-wrap items-baseline gap-1.5">
                  <span className="w-20 shrink-0 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                    {tr("diffView.granted")}
                  </span>
                  {c.granted.map((r) => (
                    <span
                      key={r}
                      className="inline-flex items-center rounded-md bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 ring-1 ring-emerald-600/30"
                    >
                      + {r}
                    </span>
                  ))}
                </div>
              )}
              {c.revoked.length > 0 && (
                <div className="flex flex-wrap items-baseline gap-1.5">
                  <span className="w-20 shrink-0 text-[11px] font-semibold uppercase tracking-wide text-brand-700">
                    {tr("diffView.revoked")}
                  </span>
                  {c.revoked.map((r) => (
                    <span
                      key={r}
                      className="inline-flex items-center gap-1 rounded-md bg-brand px-2 py-0.5 font-mono text-[11px] font-semibold text-white ring-1 ring-brand-700"
                    >
                      <span aria-hidden>−</span>
                      <span className="line-through decoration-white/70">{r}</span>
                    </span>
                  ))}
                </div>
              )}
              {c.granted.length === 0 && c.revoked.length === 0 && (
                <span className="text-xs text-ink-faint">{tr("diffView.noRoleChanges")}</span>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function RelationChanges({ changes }: { changes: ReadonlyArray<RelationChangeView> }) {
  return (
    <div>
      <div className="label">{tr("common.relations")}</div>
      <ul className="divide-y divide-line rounded-xl border border-line">
        {changes.map((c, i) => {
          const tone = changeTone(c.change);
          return (
            <li
              key={`${c.change}-${c.label}-${i}`}
              className="flex flex-wrap items-baseline gap-2 px-4 py-2"
            >
              <span
                className={`inline-flex shrink-0 items-center rounded-md px-2 py-0.5 text-[11px] font-bold ${CHANGE_CHIP[tone]}`}
              >
                {humanize(c.change)}
              </span>
              <span
                className={`font-mono text-xs font-semibold ${
                  tone === "danger" ? "text-brand-700" : "text-ink"
                }`}
              >
                {c.label}
              </span>
              {c.detail !== null && <span className="text-xs text-ink-muted">{c.detail}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function RoleInheritanceChanges({ changes }: { changes: ReadonlyArray<RoleChangeView> }) {
  return (
    <div>
      <div className="label">{tr("diffView.roleInheritance")}</div>
      <div className="space-y-2 rounded-xl border border-line bg-white px-4 py-3">
        {changes.map((c) => (
          <div key={c.role} className="space-y-1">
            <span className="font-mono text-xs font-semibold text-ink">{c.role}</span>
            <ChipRow label={tr("diffView.inherits")} names={c.inheritsGained} tone="danger" />
            <ChipRow label={tr("diffView.noLonger")} names={c.inheritsLost} tone="danger" />
          </div>
        ))}
      </div>
    </div>
  );
}

function ObligationChanges({ changes }: { changes: ReadonlyArray<ObligationChangeView> }) {
  return (
    <div>
      <div className="label">{tr("diffView.abacObligations")}</div>
      <ul className="divide-y divide-line rounded-xl border border-line">
        {changes.map((c, i) => (
          <li
            key={`${c.entity}-${c.operation}-${i}`}
            className="flex flex-wrap items-baseline gap-2 px-4 py-2"
          >
            <span className="font-mono text-xs font-semibold text-ink">{c.entity}</span>
            <span className="text-[11px] font-bold uppercase tracking-wide text-ink-muted">
              {c.operation}
            </span>
            <span className="text-xs text-brand-700">
              {c.from ?? tr("common.noneLower")} {forwardArrow()}{" "}
              {c.to ?? tr("diffView.noneGrantBecomesUnconditional")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function LifecycleChanges({ changes }: { changes: ReadonlyArray<LifecycleChangeView> }) {
  return (
    <div>
      <div className="label">{tr("diffView.lifecycle")}</div>
      <ul className="divide-y divide-line rounded-xl border border-line">
        {changes.map((c, i) => (
          <li key={`${c.entity}-${i}`} className="flex flex-wrap items-baseline gap-2 px-4 py-2">
            <span className="font-mono text-xs font-semibold text-ink">{c.entity}</span>
            <span className="text-xs text-ink-muted">{c.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function CountPill({ label, value, accent }: { label: string; value: number; accent?: boolean }) {
  return (
    <div
      className={`rounded-lg border px-3 py-1.5 ${
        accent ? "border-brand-200 bg-brand-50" : "border-line bg-surface-soft"
      }`}
    >
      <div className={`text-sm font-black ${accent ? "text-brand-700" : "text-ink"}`}>
        {value.toLocaleString(uiIntlTag())}
      </div>
      <div className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">{label}</div>
    </div>
  );
}
