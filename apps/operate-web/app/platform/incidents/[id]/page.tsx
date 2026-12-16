"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useState, type ReactElement, type ReactNode } from "react";

import { Badge } from "@/components/Badge";
import { Topbar } from "@/components/Topbar";
import { formatCell, titleCase } from "@/lib/format";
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

const CONFIDENTIALITY = ["internal_only", "customer_facing", "public", "security_restricted"] as const;

function Section({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <div className="mb-5 rounded-xl border border-line bg-white p-6">
      <h2 className="text-sm font-bold tracking-tight text-ink">{title}</h2>
      <div className="mt-3">{children}</div>
    </div>
  );
}

const BUTTON = "rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60";
const QUIET = "rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft disabled:opacity-60";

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
            ? "This deployment does not serve the incident routes (--incident-role)."
            : `Could not load ${incidentId}: ${requestFailureSentence(e)}`,
        );
      });
  }, [incidentId]);

  useEffect(() => load(), [load]);

  /**
   * Every action carries the revision the page loaded and reloads afterwards, success or refusal: a
   * 409 `revision_conflict` means somebody else changed the incident, and the operator must see what
   * changed before trying again rather than have the page retry on their behalf.
   */
  async function run(label: string, act: () => Promise<unknown>, after?: () => void): Promise<void> {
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
        <Topbar title={incidentId} subtitle="Incident" />
        <div className="px-8 py-6">
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">{loadError}</div>
          <Link href="/platform/incidents" className="mt-4 inline-block text-sm text-ink hover:underline">← All incidents</Link>
        </div>
      </>
    );
  }
  if (detail === null) {
    return (
      <>
        <Topbar title={incidentId} subtitle="Incident" />
        <div className="px-8 py-6 text-sm text-ink-muted">Loading…</div>
      </>
    );
  }

  const { incident, revision } = detail;
  const held = activeRoles(incident.roleAssignments);

  return (
    <>
      <Topbar title={incident.id} subtitle={incident.title} />
      <div className="px-8 py-6">
        <Link href="/platform/incidents" className="mb-4 inline-block text-sm text-ink hover:underline">← All incidents</Link>

        <div className="mb-5 flex flex-wrap items-center gap-3 text-sm">
          <Badge value={incident.status} />
          <span className="font-mono text-xs">{incident.severity}</span>
          <span className="text-ink-muted">{titleCase(incident.category)}</span>
          <span className="text-ink-muted">declared {formatCell(incident.declaredAt)} by {incident.declaredBy}</span>
          {incident.autoDeclaredFor !== null && <span className="text-ink-muted">· automated ({incident.autoDeclaredFor})</span>}
          <span className="ml-auto text-xs text-ink-faint">revision {revision}</span>
        </div>

        {actionError && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">{actionError}</div>
        )}
        {actionOk && (
          <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{actionOk}.</div>
        )}

        <Section title="Status">
          {detail.allowedTransitions.length === 0 ? (
            <p className="text-sm text-ink-muted">This incident is {incident.status}; no further transition exists.</p>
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
                          void run(`Moved to ${to}`, () =>
                            transitionIncident(incident.id, {
                              revision,
                              to,
                              ...(needs.rootCause ? { rootCause: rootCause.trim() } : {}),
                              ...(needs.cancelledReason ? { cancelledReason: cancelledReason.trim() } : {}),
                            }),
                          )
                        }
                        className={BUTTON}
                      >
                        Move to {titleCase(to)}
                      </button>
                      {needs.otherBlockers.length === 0 && !needs.rootCause && !needs.cancelledReason && (
                        <span className="text-xs text-ink-muted">Nothing blocks this.</span>
                      )}
                    </div>
                    {needs.otherBlockers.length > 0 && (
                      <ul className="mt-2 list-disc pl-5 text-xs text-ink-muted">
                        {needs.otherBlockers.map((b) => (
                          <li key={b}>{b}</li>
                        ))}
                      </ul>
                    )}
                    {needs.rootCause && (
                      <textarea className="field mt-2" rows={2} placeholder="Root cause (required)" value={rootCause} onChange={(e) => setRootCause(e.target.value)} />
                    )}
                    {needs.cancelledReason && (
                      <textarea className="field mt-2" rows={2} placeholder="Why it is cancelled (required)" value={cancelledReason} onChange={(e) => setCancelledReason(e.target.value)} />
                    )}
                  </div>
                );
              })}
              {detail.postmortemRequired && (
                <p className="text-xs text-ink-muted">
                  This grade requires a postmortem: close needs one attached and published (two reviewers, neither its author).
                </p>
              )}
            </div>
          )}
        </Section>

        <Section title="Roles">
          {held.length === 0 ? (
            <p className="text-sm text-ink-muted">No role is held.</p>
          ) : (
            <ul className="mb-3 text-sm">
              {held.map((a) => (
                <li key={a.role}>
                  <span className="font-medium">{titleCase(a.role)}</span> — {a.userId}
                  <span className="text-ink-muted"> since {formatCell(a.assignedAt)}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
            <select className="field" value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
              {INCIDENT_ROLES.map((r) => (
                <option key={r} value={r}>{titleCase(r)}</option>
              ))}
            </select>
            <input className="field" placeholder="User id" value={roleUser} onChange={(e) => setRoleUser(e.target.value)} />
            <input className="field" placeholder="Reason (required to hand off a held role)" value={roleReason} onChange={(e) => setRoleReason(e.target.value)} />
            <button
              className={BUTTON}
              disabled={busy || roleUser.trim() === ""}
              onClick={() =>
                void run(`Assigned ${role}`, () =>
                  assignRole(incident.id, {
                    revision,
                    role,
                    userId: roleUser.trim(),
                    ...(roleReason.trim() !== "" ? { reason: roleReason.trim() } : {}),
                  }),
                () => {
                  setRoleUser("");
                  setRoleReason("");
                })
              }
            >
              Assign
            </button>
          </div>
        </Section>

        <Section title="External communication">
          {incident.externalCommunication !== null ? (
            <p className="text-sm">
              Attested by <span className="font-medium">{incident.externalCommunication.attestedBy}</span> at{" "}
              {formatCell(incident.externalCommunication.attestedAt)}:{" "}
              <span className="break-all font-mono text-xs">{incident.externalCommunication.reference}</span>
            </p>
          ) : (
            <>
              <p className="mb-3 text-sm text-ink-muted">
                Attest that customers have been told, with a reference an auditor can follow (a status-page URL, a
                ticket). You are recorded as the attester. sev1 and sev2 cannot leave declared without it.
              </p>
              <div className="flex flex-wrap gap-3">
                <input className="field flex-1" maxLength={500} placeholder="https://status.example.com/incidents/…" value={reference} onChange={(e) => setReference(e.target.value)} />
                <button
                  className={BUTTON}
                  disabled={busy || reference.trim() === ""}
                  onClick={() =>
                    void run("Attested", () => attestExternalCommunication(incident.id, { revision, reference: reference.trim() }), () =>
                      setReference(""),
                    )
                  }
                >
                  Attest
                </button>
              </div>
            </>
          )}
        </Section>

        <Section title="Severity">
          <div className="flex flex-wrap gap-3">
            <select className="field w-auto" value={newSeverity} onChange={(e) => setNewSeverity(e.target.value as Severity)} aria-label="New severity">
              {SEVERITIES.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <input className="field flex-1" placeholder="Reason (required)" value={severityReason} onChange={(e) => setSeverityReason(e.target.value)} />
            <button
              className={BUTTON}
              disabled={busy || newSeverity === incident.severity || severityReason.trim() === ""}
              onClick={() =>
                void run(`Severity changed to ${newSeverity}`, () =>
                  changeSeverity(incident.id, { revision, severity: newSeverity, reason: severityReason.trim() }),
                () => setSeverityReason(""))
              }
            >
              Change
            </button>
          </div>
        </Section>

        <Section title="Postmortems">
          {detail.unreadablePostmortems.length > 0 && (
            <p className="mb-3 text-sm text-amber-800">
              {detail.unreadablePostmortems.length} postmortem record(s) could not be read.
            </p>
          )}
          {detail.postmortems.length === 0 ? (
            <p className="mb-3 text-sm text-ink-muted">No postmortem has been drafted.</p>
          ) : (
            <ul className="mb-3 space-y-3">
              {detail.postmortems.map((p: StoredPostmortem) => (
                <li key={p.postmortem.id} className="rounded-lg border border-line p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-mono text-xs">{p.postmortem.id}</span>
                    <Badge value={p.postmortem.status} />
                    <span className="font-medium">{p.postmortem.title}</span>
                    {incident.postmortemId === p.postmortem.id && <span className="text-xs text-emerald-700">attached</span>}
                  </div>
                  <p className="mt-1 text-xs text-ink-muted">
                    author {p.postmortem.authorUserId} · reviewers {p.postmortem.reviewers.length === 0 ? "none" : p.postmortem.reviewers.join(", ")}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {p.postmortem.status === "review" && (
                      <button className={QUIET} disabled={busy} onClick={() => void run("Review recorded", () => reviewPostmortem(incident.id, p.postmortem.id, { revision: p.revision }))}>
                        Record my review
                      </button>
                    )}
                    {POSTMORTEM_TRANSITIONS[p.postmortem.status].map((to) => (
                      <button
                        key={to}
                        className={QUIET}
                        disabled={busy}
                        onClick={() => void run(`Postmortem moved to ${to}`, () => transitionPostmortem(incident.id, p.postmortem.id, { revision: p.revision, to }))}
                      >
                        Move to {titleCase(to)}
                      </button>
                    ))}
                    {incident.postmortemId !== p.postmortem.id && (
                      <button
                        className={QUIET}
                        disabled={busy}
                        onClick={() => void run("Postmortem attached", () => attachPostmortem(incident.id, { revision, postmortemId: p.postmortem.id }))}
                      >
                        Attach to incident
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <button className={QUIET} onClick={() => setPmOpen((o) => !o)}>{pmOpen ? "Cancel draft" : "Draft a postmortem"}</button>
          {pmOpen && (
            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
              {(
                [
                  ["title", "Title"],
                  ["summary", "Summary"],
                  ["rootCause", "Root cause"],
                  ["detection", "Detection"],
                  ["response", "Response"],
                  ["impact", "Impact"],
                  ["timelineSummary", "Timeline summary"],
                  ["whatWentWrong", "What went wrong (one per line)"],
                  ["lessonsLearned", "Lessons learned (one per line)"],
                ] as const
              ).map(([key, label]) => (
                <div key={key} className={key === "title" ? "md:col-span-2" : ""}>
                  <label className="label" htmlFor={`pm-${key}`}>{label}</label>
                  {key === "title" ? (
                    <input id={`pm-${key}`} className="field" maxLength={200} value={pm[key]} onChange={(e) => setPm({ ...pm, [key]: e.target.value })} />
                  ) : (
                    <textarea id={`pm-${key}`} className="field" rows={2} value={pm[key]} onChange={(e) => setPm({ ...pm, [key]: e.target.value })} />
                  )}
                </div>
              ))}
              <div>
                <label className="label" htmlFor="pm-class">Confidentiality</label>
                <select id="pm-class" className="field" value={pm.confidentialityClass} onChange={(e) => setPm({ ...pm, confidentialityClass: e.target.value })}>
                  {CONFIDENTIALITY.map((c) => (
                    <option key={c} value={c}>{titleCase(c)}</option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <p className="label">Action item {incident.severity === "sev1" ? "(required for sev1)" : "(optional)"}</p>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <input className="field" placeholder="Title" value={pm.actionItemTitle} onChange={(e) => setPm({ ...pm, actionItemTitle: e.target.value })} />
                  <input className="field" placeholder="Owner user id" value={pm.actionItemOwner} onChange={(e) => setPm({ ...pm, actionItemOwner: e.target.value })} />
                  <input className="field" type="date" value={pm.actionItemDue} onChange={(e) => setPm({ ...pm, actionItemDue: e.target.value })} aria-label="Due" />
                </div>
              </div>
              <label className="flex items-center gap-2 text-sm md:col-span-2">
                <input type="checkbox" checked={blameless} onChange={(e) => setBlameless(e.target.checked)} />
                I attest this postmortem is blameless.
              </label>
              <div className="md:col-span-2">
                <button
                  className={BUTTON}
                  disabled={busy || !blameless}
                  onClick={() =>
                    void run("Postmortem drafted", () => draftPostmortem(incident.id, postmortemDraftBody(pm, new Date())), () => {
                      setPmOpen(false);
                      setBlameless(false);
                    })
                  }
                >
                  Draft
                </button>
              </div>
            </div>
          )}
        </Section>

        <Section title="Timeline">
          <div className="mb-4 flex flex-wrap gap-3">
            <select className="field w-auto" value={noteKind} onChange={(e) => setNoteKind(e.target.value)} aria-label="Note kind">
              {NOTE_KINDS.map((k) => (
                <option key={k} value={k}>{titleCase(k)}</option>
              ))}
            </select>
            <input className="field flex-1" placeholder="Note" value={noteMessage} onChange={(e) => setNoteMessage(e.target.value)} />
            <button
              className={BUTTON}
              disabled={busy || noteMessage.trim() === ""}
              onClick={() =>
                void run("Note added", () => addNote(incident.id, { revision, kind: noteKind, message: noteMessage.trim() }), () => setNoteMessage(""))
              }
            >
              Add note
            </button>
          </div>
          <ol className="space-y-2 text-sm">
            {[...incident.timeline].reverse().map((t, i) => (
              <li key={`${t.occurredAt}-${i}`} className="border-l-2 border-line pl-3">
                <div className="text-xs text-ink-faint">
                  {formatCell(t.occurredAt)} · {titleCase(t.kind)} · {t.actorUserId}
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
