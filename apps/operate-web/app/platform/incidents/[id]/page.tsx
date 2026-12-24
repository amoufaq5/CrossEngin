"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useState, type ReactElement, type ReactNode } from "react";

import { Badge } from "@/components/Badge";
import { Topbar } from "@/components/Topbar";
import { formatCell } from "@/lib/format";
import {
  activeRoles,
  addNote,
  assignRole,
  attachPostmortem,
  attestExternalCommunication,
  changeSeverity,
  draftPostmortem,
  getIncident,
  INCIDENT_ROLES,
  incidentFailureSentence,
  NOTE_KINDS,
  postmortemDraftBody,
  POSTMORTEM_TRANSITIONS,
  reviewPostmortem,
  SEVERITIES,
  transitionIncident,
  transitionInputsNeeded,
  transitionPostmortem,
  type IncidentDetail,
  type IncidentStatus,
  type Severity,
  type StoredPostmortem,
} from "@/lib/incidents";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { codeLabel, tr, trn } from "@/lib/i18n";

const CONFIDENTIALITY = [
  "internal_only",
  "customer_facing",
  "public",
  "security_restricted",
] as const;

function Section({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <div className="mb-5 rounded-xl border border-line bg-white p-6">
      <h2 className="text-sm font-bold tracking-tight text-ink">{title}</h2>
      <div className="mt-3">{children}</div>
    </div>
  );
}

const BUTTON =
  "rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60";
const QUIET =
  "rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft disabled:opacity-60";

export default function PlatformIncidentDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): ReactElement {
  const { id } = use(params);
  const incidentId = decodeURIComponent(id);
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionOk, setActionOk] = useState<string | null>(null);

  const [role, setRole] = useState<string>(INCIDENT_ROLES[0]);
  const [roleUser, setRoleUser] = useState("");
  const [roleReason, setRoleReason] = useState("");
  const [reference, setReference] = useState("");
  const [newSeverity, setNewSeverity] = useState<Severity>("sev3");
  const [severityReason, setSeverityReason] = useState("");
  const [noteKind, setNoteKind] = useState<string>(NOTE_KINDS[0]);
  const [noteMessage, setNoteMessage] = useState("");
  const [rootCause, setRootCause] = useState("");
  const [cancelledReason, setCancelledReason] = useState("");
  const [pmOpen, setPmOpen] = useState(false);
  const [blameless, setBlameless] = useState(false);
  const [pm, setPm] = useState({
    title: "",
    summary: "",
    rootCause: "",
    detection: "",
    response: "",
    impact: "",
    timelineSummary: "",
    whatWentWrong: "",
    lessonsLearned: "",
    confidentialityClass: "internal_only",
    actionItemTitle: "",
    actionItemOwner: "",
    actionItemDue: "",
  });

  const load = useCallback(() => {
    setLoadError(null);
    getIncident(incidentId)
      .then((d) => {
        setDetail(d);
        setNewSeverity(d.incident.severity);
      })
      .catch((e: unknown) => {
        const failure = classifyRequestFailure(e);
        setLoadError(
          failure.kind === "not_served"
            ? tr("common.deploymentDoesNotServeIncident")
            : tr("platformIncidentsDetail.couldNotLoad", {
                incidentId,
                v0: requestFailureSentence(e),
              }),
        );
      });
  }, [incidentId]);

  useEffect(() => load(), [load]);

  /**
   * Every action carries the revision the page loaded and reloads afterwards, success or refusal: a
   * 409 `revision_conflict` means somebody else changed the incident, and the operator must see what
   * changed before trying again rather than have the page retry on their behalf.
   */
  async function run(
    label: string,
    act: () => Promise<unknown>,
    after?: () => void,
  ): Promise<void> {
    setBusy(true);
    setActionError(null);
    setActionOk(null);
    try {
      await act();
      setActionOk(label);
      after?.();
    } catch (e: unknown) {
      setActionError(incidentFailureSentence(e));
    } finally {
      setBusy(false);
      load();
    }
  }

  if (loadError !== null) {
    return (
      <>
        <Topbar title={incidentId} subtitle={tr("common.incident")} />
        <div className="px-8 py-6">
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {loadError}
          </div>
          <Link
            href="/platform/incidents"
            className="mt-4 inline-block text-sm text-ink hover:underline"
          >
            {tr("platformIncidentsDetail.allIncidents")}
          </Link>
        </div>
      </>
    );
  }
  if (detail === null) {
    return (
      <>
        <Topbar title={incidentId} subtitle={tr("common.incident")} />
        <div className="px-8 py-6 text-sm text-ink-muted">{tr("common.loading")}</div>
      </>
    );
  }

  const { incident, revision } = detail;
  const held = activeRoles(incident.roleAssignments);

  return (
    <>
      <Topbar title={incident.id} subtitle={incident.title} />
      <div className="px-8 py-6">
        <Link
          href="/platform/incidents"
          className="mb-4 inline-block text-sm text-ink hover:underline"
        >
          {tr("platformIncidentsDetail.allIncidents")}
        </Link>

        <div className="mb-5 flex flex-wrap items-center gap-3 text-sm">
          <Badge value={incident.status} />
          <span className="font-mono text-xs">{incident.severity}</span>
          <span className="text-ink-muted">{codeLabel(incident.category)}</span>
          <span className="text-ink-muted">
            {trn("platformIncidentsDetail.declared", {
              v0: formatCell(incident.declaredAt),
              declaredBy: incident.declaredBy,
            })}
          </span>
          {incident.autoDeclaredFor !== null && (
            <span className="text-ink-muted">
              {trn("platformIncidentsDetail.automated", {
                autoDeclaredFor: incident.autoDeclaredFor,
              })}
            </span>
          )}
          <span className="ms-auto text-xs text-ink-faint">
            {trn("platformIncidentsDetail.revision", { revision })}
          </span>
        </div>

        {actionError && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {actionError}
          </div>
        )}
        {actionOk && (
          <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            {actionOk}.
          </div>
        )}

        <Section title={tr("common.status")}>
          {detail.allowedTransitions.length === 0 ? (
            <p className="text-sm text-ink-muted">
              {trn("platformIncidentsDetail.incidentNoFurtherTransitionExists", {
                status: incident.status,
              })}
            </p>
          ) : (
            <div className="space-y-3">
              {detail.allowedTransitions.map((to: IncidentStatus) => {
                const blockers = detail.transitionBlockers[to] ?? [];
                const needs = transitionInputsNeeded(blockers);
                return (
                  <div key={to} className="rounded-lg border border-line p-3">
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        disabled={
                          busy ||
                          needs.otherBlockers.length > 0 ||
                          (needs.rootCause && rootCause.trim() === "") ||
                          (needs.cancelledReason && cancelledReason.trim() === "")
                        }
                        onClick={() =>
                          void run(tr("platformIncidentsDetail.moved", { to }), () =>
                            transitionIncident(incident.id, {
                              revision,
                              to,
                              ...(needs.rootCause ? { rootCause: rootCause.trim() } : {}),
                              ...(needs.cancelledReason
                                ? { cancelledReason: cancelledReason.trim() }
                                : {}),
                            }),
                          )
                        }
                        className={BUTTON}
                      >
                        {trn("platformIncidentsDetail.move", { v0: codeLabel(to) })}
                      </button>
                      {needs.otherBlockers.length === 0 &&
                        !needs.rootCause &&
                        !needs.cancelledReason && (
                          <span className="text-xs text-ink-muted">
                            {tr("platformIncidentsDetail.nothingBlocks")}
                          </span>
                        )}
                    </div>
                    {needs.otherBlockers.length > 0 && (
                      <ul className="mt-2 list-disc ps-5 text-xs text-ink-muted">
                        {needs.otherBlockers.map((b) => (
                          <li key={b}>{b}</li>
                        ))}
                      </ul>
                    )}
                    {needs.rootCause && (
                      <textarea
                        className="field mt-2"
                        rows={2}
                        placeholder={tr("platformIncidentsDetail.rootCauseRequired")}
                        value={rootCause}
                        onChange={(e) => setRootCause(e.target.value)}
                      />
                    )}
                    {needs.cancelledReason && (
                      <textarea
                        className="field mt-2"
                        rows={2}
                        placeholder={tr("platformIncidentsDetail.whyCancelledRequired")}
                        value={cancelledReason}
                        onChange={(e) => setCancelledReason(e.target.value)}
                      />
                    )}
                  </div>
                );
              })}
              {detail.postmortemRequired && (
                <p className="text-xs text-ink-muted">
                  {tr("platformIncidentsDetail.gradeRequiresPostmortemCloseNeeds")}
                </p>
              )}
            </div>
          )}
        </Section>

        <Section title={tr("common.roles")}>
          {held.length === 0 ? (
            <p className="text-sm text-ink-muted">{tr("platformIncidentsDetail.noRoleHeld")}</p>
          ) : (
            <ul className="mb-3 text-sm">
              {held.map((a) => (
                <li key={a.role}>
                  <span className="font-medium">{codeLabel(a.role)}</span> — {a.userId}
                  <span className="text-ink-muted">
                    {trn("platformIncidentsDetail.since", { v0: formatCell(a.assignedAt) })}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
            <select
              className="field"
              value={role}
              onChange={(e) => setRole(e.target.value)}
              aria-label={tr("common.role")}
            >
              {INCIDENT_ROLES.map((r) => (
                <option key={r} value={r}>
                  {codeLabel(r)}
                </option>
              ))}
            </select>
            <input
              className="field"
              placeholder={tr("platformIncidentsDetail.userId")}
              value={roleUser}
              onChange={(e) => setRoleUser(e.target.value)}
            />
            <input
              className="field"
              placeholder={tr("platformIncidentsDetail.reasonRequiredHandOffHeld")}
              value={roleReason}
              onChange={(e) => setRoleReason(e.target.value)}
            />
            <button
              className={BUTTON}
              disabled={busy || roleUser.trim() === ""}
              onClick={() =>
                void run(
                  tr("platformIncidentsDetail.assigned", { role }),
                  () =>
                    assignRole(incident.id, {
                      revision,
                      role,
                      userId: roleUser.trim(),
                      ...(roleReason.trim() !== "" ? { reason: roleReason.trim() } : {}),
                    }),
                  () => {
                    setRoleUser("");
                    setRoleReason("");
                  },
                )
              }
            >
              {tr("common.assign")}
            </button>
          </div>
        </Section>

        <Section title={tr("platformIncidentsDetail.externalCommunication")}>
          {incident.externalCommunication !== null ? (
            <p className="text-sm">
              {trn("platformIncidentsDetail.attested", {
                span: (
                  <span className="font-medium">{incident.externalCommunication.attestedBy}</span>
                ),
                v0: formatCell(incident.externalCommunication.attestedAt),
                span2: (
                  <span className="break-all font-mono text-xs">
                    {incident.externalCommunication.reference}
                  </span>
                ),
              })}
            </p>
          ) : (
            <>
              <p className="mb-3 text-sm text-ink-muted">
                {tr("platformIncidentsDetail.attestCustomersHaveBeenTold")}
              </p>
              <div className="flex flex-wrap gap-3">
                <input
                  className="field flex-1"
                  maxLength={500}
                  placeholder="https://status.example.com/incidents/…"
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                />
                <button
                  className={BUTTON}
                  disabled={busy || reference.trim() === ""}
                  onClick={() =>
                    void run(
                      tr("common.attested"),
                      () =>
                        attestExternalCommunication(incident.id, {
                          revision,
                          reference: reference.trim(),
                        }),
                      () => setReference(""),
                    )
                  }
                >
                  {tr("platformIncidentsDetail.attest")}
                </button>
              </div>
            </>
          )}
        </Section>

        <Section title={tr("common.severity")}>
          <div className="flex flex-wrap gap-3">
            <select
              className="field w-auto"
              value={newSeverity}
              onChange={(e) => setNewSeverity(e.target.value as Severity)}
              aria-label={tr("platformIncidentsDetail.newSeverity")}
            >
              {SEVERITIES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <input
              className="field flex-1"
              placeholder={tr("platformIncidentsDetail.reasonRequired")}
              value={severityReason}
              onChange={(e) => setSeverityReason(e.target.value)}
            />
            <button
              className={BUTTON}
              disabled={busy || newSeverity === incident.severity || severityReason.trim() === ""}
              onClick={() =>
                void run(
                  tr("platformIncidentsDetail.severityChanged", { newSeverity }),
                  () =>
                    changeSeverity(incident.id, {
                      revision,
                      severity: newSeverity,
                      reason: severityReason.trim(),
                    }),
                  () => setSeverityReason(""),
                )
              }
            >
              {tr("common.change")}
            </button>
          </div>
        </Section>

        <Section title={tr("platformIncidentsDetail.postmortems")}>
          {detail.unreadablePostmortems.length > 0 && (
            <p className="mb-3 text-sm text-amber-800">
              {trn("platformIncidentsDetail.postmortemRecordSCouldNot", {
                length: detail.unreadablePostmortems.length,
              })}
            </p>
          )}
          {detail.postmortems.length === 0 ? (
            <p className="mb-3 text-sm text-ink-muted">
              {tr("platformIncidentsDetail.noPostmortemHasBeenDrafted")}
            </p>
          ) : (
            <ul className="mb-3 space-y-3">
              {detail.postmortems.map((p: StoredPostmortem) => (
                <li key={p.postmortem.id} className="rounded-lg border border-line p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-mono text-xs">{p.postmortem.id}</span>
                    <Badge value={p.postmortem.status} />
                    <span className="font-medium">{p.postmortem.title}</span>
                    {incident.postmortemId === p.postmortem.id && (
                      <span className="text-xs text-emerald-700">
                        {tr("platformIncidentsDetail.attached")}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-ink-muted">
                    {trn("platformIncidentsDetail.authorReviewers", {
                      authorUserId: p.postmortem.authorUserId,
                      v0:
                        p.postmortem.reviewers.length === 0
                          ? tr("common.noneLower")
                          : p.postmortem.reviewers.join(", "),
                    })}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {p.postmortem.status === "review" && (
                      <button
                        className={QUIET}
                        disabled={busy}
                        onClick={() =>
                          void run(tr("platformIncidentsDetail.reviewRecorded"), () =>
                            reviewPostmortem(incident.id, p.postmortem.id, {
                              revision: p.revision,
                            }),
                          )
                        }
                      >
                        {tr("platformIncidentsDetail.recordMyReview")}
                      </button>
                    )}
                    {POSTMORTEM_TRANSITIONS[p.postmortem.status].map((to) => (
                      <button
                        key={to}
                        className={QUIET}
                        disabled={busy}
                        onClick={() =>
                          void run(tr("platformIncidentsDetail.postmortemMoved", { to }), () =>
                            transitionPostmortem(incident.id, p.postmortem.id, {
                              revision: p.revision,
                              to,
                            }),
                          )
                        }
                      >
                        {trn("platformIncidentsDetail.move", { v0: codeLabel(to) })}
                      </button>
                    ))}
                    {incident.postmortemId !== p.postmortem.id && (
                      <button
                        className={QUIET}
                        disabled={busy}
                        onClick={() =>
                          void run(tr("platformIncidentsDetail.postmortemAttached"), () =>
                            attachPostmortem(incident.id, {
                              revision,
                              postmortemId: p.postmortem.id,
                            }),
                          )
                        }
                      >
                        {tr("platformIncidentsDetail.attachIncident")}
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <button className={QUIET} onClick={() => setPmOpen((o) => !o)}>
            {pmOpen
              ? tr("platformIncidentsDetail.cancelDraft")
              : tr("platformIncidentsDetail.draftPostmortem")}
          </button>
          {pmOpen && (
            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
              {(
                [
                  ["title", tr("common.title")],
                  ["summary", tr("platformIncidentsDetail.summary")],
                  ["rootCause", tr("platformIncidentsDetail.rootCause")],
                  ["detection", tr("platformIncidentsDetail.detection")],
                  ["response", tr("platformIncidentsDetail.response")],
                  ["impact", tr("platformIncidentsDetail.impact")],
                  ["timelineSummary", tr("platformIncidentsDetail.timelineSummary")],
                  ["whatWentWrong", tr("platformIncidentsDetail.whatWentWrongOnePer")],
                  ["lessonsLearned", tr("platformIncidentsDetail.lessonsLearnedOnePerLine")],
                ] as const
              ).map(([key, label]) => (
                <div key={key} className={key === "title" ? "md:col-span-2" : ""}>
                  <label className="label" htmlFor={`pm-${key}`}>
                    {label}
                  </label>
                  {key === "title" ? (
                    <input
                      id={`pm-${key}`}
                      className="field"
                      maxLength={200}
                      value={pm[key]}
                      onChange={(e) => setPm({ ...pm, [key]: e.target.value })}
                    />
                  ) : (
                    <textarea
                      id={`pm-${key}`}
                      className="field"
                      rows={2}
                      value={pm[key]}
                      onChange={(e) => setPm({ ...pm, [key]: e.target.value })}
                    />
                  )}
                </div>
              ))}
              <div>
                <label className="label" htmlFor="pm-class">
                  {tr("platformIncidentsDetail.confidentiality")}
                </label>
                <select
                  id="pm-class"
                  className="field"
                  value={pm.confidentialityClass}
                  onChange={(e) => setPm({ ...pm, confidentialityClass: e.target.value })}
                >
                  {CONFIDENTIALITY.map((c) => (
                    <option key={c} value={c}>
                      {codeLabel(c)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <p className="label">
                  {trn("platformIncidentsDetail.actionItem", {
                    v0:
                      incident.severity === "sev1"
                        ? tr("platformIncidentsDetail.requiredForSev1")
                        : tr("common.optional2"),
                  })}
                </p>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <input
                    className="field"
                    placeholder={tr("common.title")}
                    value={pm.actionItemTitle}
                    onChange={(e) => setPm({ ...pm, actionItemTitle: e.target.value })}
                  />
                  <input
                    className="field"
                    placeholder={tr("platformIncidentsDetail.ownerUserId")}
                    value={pm.actionItemOwner}
                    onChange={(e) => setPm({ ...pm, actionItemOwner: e.target.value })}
                  />
                  <input
                    className="field"
                    type="date"
                    value={pm.actionItemDue}
                    onChange={(e) => setPm({ ...pm, actionItemDue: e.target.value })}
                    aria-label={tr("platformIncidentsDetail.due")}
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 text-sm md:col-span-2">
                {trn("platformIncidentsDetail.iAttestPostmortemBlameless", {
                  input: (
                    <input
                      type="checkbox"
                      checked={blameless}
                      onChange={(e) => setBlameless(e.target.checked)}
                    />
                  ),
                })}
              </label>
              <div className="md:col-span-2">
                <button
                  className={BUTTON}
                  disabled={busy || !blameless}
                  onClick={() =>
                    void run(
                      tr("platformIncidentsDetail.postmortemDrafted"),
                      () => draftPostmortem(incident.id, postmortemDraftBody(pm, new Date())),
                      () => {
                        setPmOpen(false);
                        setBlameless(false);
                      },
                    )
                  }
                >
                  {tr("platformIncidentsDetail.draft")}
                </button>
              </div>
            </div>
          )}
        </Section>

        <Section title={tr("platformIncidentsDetail.timeline")}>
          <div className="mb-4 flex flex-wrap gap-3">
            <select
              className="field w-auto"
              value={noteKind}
              onChange={(e) => setNoteKind(e.target.value)}
              aria-label={tr("platformIncidentsDetail.noteKind")}
            >
              {NOTE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {codeLabel(k)}
                </option>
              ))}
            </select>
            <input
              className="field flex-1"
              placeholder={tr("platformIncidentsDetail.note")}
              value={noteMessage}
              onChange={(e) => setNoteMessage(e.target.value)}
            />
            <button
              className={BUTTON}
              disabled={busy || noteMessage.trim() === ""}
              onClick={() =>
                void run(
                  tr("platformIncidentsDetail.noteAdded"),
                  () =>
                    addNote(incident.id, { revision, kind: noteKind, message: noteMessage.trim() }),
                  () => setNoteMessage(""),
                )
              }
            >
              {tr("platformIncidentsDetail.addNote")}
            </button>
          </div>
          <ol className="space-y-2 text-sm">
            {[...incident.timeline].reverse().map((t, i) => (
              <li key={`${t.occurredAt}-${i}`} className="border-s-2 border-line ps-3">
                <div className="text-xs text-ink-faint">
                  {formatCell(t.occurredAt)} · {codeLabel(t.kind)} · {t.actorUserId}
                </div>
                <div>{t.message}</div>
              </li>
            ))}
          </ol>
        </Section>
      </div>
    </>
  );
}
