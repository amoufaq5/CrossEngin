"use client";

import Link from "next/link";

import { Topbar } from "@/components/Topbar";
import { useInbox } from "@/lib/inbox";
import {
  accessibleEntities,
  canAccess,
  featureEnabled,
  groupByModule,
  roleLabel,
  useSchema,
  viewerActions,
} from "@/lib/schema";
import { formatCount } from "@/lib/format";
import { tr, trn } from "@/lib/i18n";

export default function DashboardPage() {
  const { schema, loading, error } = useSchema();
  const inboxEnabled = featureEnabled(schema, "approvals_inbox", true);
  const { items: inboxItems } = useInbox(inboxEnabled ? schema : null);

  const entities = accessibleEntities(schema);
  const groups = groupByModule(entities);
  const creatable = entities.filter((e) => canAccess(schema, e, "create"));
  const actions = viewerActions(schema);
  const workflowEntities = entities.filter((e) => actions.some((a) => a.entity.name === e.name));

  const viewer = schema?.viewer ?? null;
  const roleName = viewer ? roleLabel(schema, viewer.primaryRole) : null;

  return (
    <>
      <Topbar
        title={roleName ? tr("home.welcome", { roleName }) : tr("common.dashboard")}
        subtitle={
          viewer
            ? tr("home.yourWorkspaceDepartmentsAreasYou", {
                length: groups.length,
                length2: entities.length,
              })
            : tr("home.manifestDrivenEnterpriseErpConsole")
        }
      />
      <div className="px-8 py-6">
        {loading && <p className="text-sm text-ink-muted">{tr("home.loadingSchema")}</p>}
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {trn("home.couldNotLoadSchema", { error })}
          </div>
        )}

        {schema && (
          <>
            {inboxItems.length > 0 && (
              <Link
                href="/inbox"
                className="mb-6 flex items-center gap-3 rounded-xl border border-line bg-surface-soft px-5 py-4 transition hover:bg-surface-sunken"
              >
                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-ink text-sm font-semibold text-white">
                  {inboxItems.length}
                </span>
                <div className="leading-tight">
                  <div className="text-sm font-medium text-ink">
                    {tr("home.itemAwaitingYourAction", { count: inboxItems.length })}
                  </div>
                  <div className="text-xs text-ink-muted">
                    {tr("home.acrossAllDepartmentsOpenMy")}
                  </div>
                </div>
              </Link>
            )}

            <section className="mb-8 grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Stat label={tr("home.departments")} value={formatCount(groups.length)} accent />
              <Stat label={tr("home.yourAreas")} value={formatCount(entities.length)} />
              <Stat label={tr("home.youCanCreate")} value={formatCount(creatable.length)} />
              <Stat label={tr("home.yourWorkflows")} value={formatCount(workflowEntities.length)} />
            </section>

            {creatable.length > 0 && (
              <section className="mb-8">
                <SectionHeader title={tr("home.quickCreate")} count={creatable.length} />
                <div className="flex flex-wrap gap-2">
                  {creatable.slice(0, 12).map((e) => (
                    <Link
                      key={e.slug}
                      href={`/e/${e.slug}?new=1`}
                      className="rounded-full border border-line bg-white px-3 py-1.5 text-sm text-ink-muted transition hover:border-brand-300 hover:text-brand-700"
                    >
                      + {e.singular}
                    </Link>
                  ))}
                </div>
              </section>
            )}

            {workflowEntities.length > 0 && (
              <section className="mb-8">
                <SectionHeader title={tr("home.workflowsYouOwn")} count={workflowEntities.length} />
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {workflowEntities.map((e) => {
                    const mine = actions.filter((a) => a.entity.name === e.name);
                    return (
                      <Link key={e.slug} href={`/e/${e.slug}`} className="tile group">
                        <div className="flex items-center gap-2">
                          <h3 className="text-sm font-semibold text-ink group-hover:text-brand-700">
                            {e.label}
                          </h3>
                          <span className="ms-auto text-ink-faint group-hover:translate-x-0.5 rtl:-scale-x-100 rtl:group-hover:-translate-x-0.5">
                            →
                          </span>
                        </div>
                        <div className="mt-2 flex flex-wrap gap-1">
                          {mine.slice(0, 4).map((a) => (
                            <span
                              key={a.transition.name}
                              className="rounded bg-surface-soft px-1.5 py-0.5 text-[11px] font-medium text-ink-muted"
                            >
                              {a.transition.label}
                            </span>
                          ))}
                          {mine.length > 4 && (
                            <span className="text-[11px] text-ink-faint">+{mine.length - 4}</span>
                          )}
                        </div>
                      </Link>
                    );
                  })}
                </div>
              </section>
            )}

            <SectionHeader title={tr("home.yourDepartments")} count={groups.length} />
            <div className="space-y-7">
              {groups.map((group) => (
                <section key={group.module}>
                  <div className="mb-3 flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full bg-brand" />
                    <h2 className="text-sm font-bold uppercase tracking-wide text-ink">
                      {group.label}
                    </h2>
                    <span className="text-xs text-ink-faint">
                      {formatCount(group.entities.length)}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                    {group.entities.map((e) => (
                      <Link key={e.slug} href={`/e/${e.slug}`} className="tile group">
                        <div className="flex items-center gap-2">
                          <h3 className="text-sm font-semibold text-ink group-hover:text-brand-700">
                            {e.label}
                          </h3>
                          <span className="ms-auto text-ink-faint transition group-hover:translate-x-0.5 rtl:-scale-x-100 rtl:group-hover:-translate-x-0.5">
                            →
                          </span>
                        </div>
                        <p className="mt-1.5 text-xs text-ink-faint">
                          {trn("home.fields", {
                            length: e.fields.length,
                            v0:
                              e.transitions.length > 0
                                ? tr("home.actions", { length: e.transitions.length })
                                : "",
                            v1: canAccess(schema, e, "create")
                              ? tr("home.canCreate")
                              : tr("home.readOnly"),
                          })}
                        </p>
                      </Link>
                    ))}
                  </div>
                </section>
              ))}
            </div>

            {entities.length === 0 && (
              <div className="rounded-lg border border-line bg-surface-soft px-4 py-6 text-center text-sm text-ink-muted">
                {tr("home.yourRoleHasNoAssigned")}
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}

function SectionHeader({ title, count }: { title: string; count: number }) {
  return (
    <div className="mb-3 flex items-center gap-2">
      <h2 className="text-sm font-bold uppercase tracking-wide text-ink">{title}</h2>
      <span className="text-xs text-ink-faint">{formatCount(count)}</span>
    </div>
  );
}

function Stat({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className={`tile ${accent ? "ring-1 ring-brand/20" : ""}`}>
      <div className={`text-2xl font-black ${accent ? "text-brand" : "text-ink"}`}>{value}</div>
      <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">{label}</div>
    </div>
  );
}
