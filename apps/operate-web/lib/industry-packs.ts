// Industry packs per company (ADR-0523): the catalog, a company's assignment, and the two operator
// acts on it. Same proxy, same problem documents and same 401 handling as lib/platform.ts, whose
// `throwProblem` is imported rather than restated.

import { throwProblem } from "@/lib/platform";
import { tr } from "@/lib/i18n";

export type IndustryPackStatus = "active" | "lapsed" | "removed";
export type IndustryPackSource = "operator" | "billing";

export interface IndustryPackSummary {
  readonly pack: string;
  readonly slug: string;
  readonly addedEntities: readonly string[];
  readonly overriddenEntities: readonly string[];
  readonly addedRoles: readonly string[];
}

export interface IndustryPackCatalogView {
  /** The deployment's own manifest slug, e.g. `operate-erp/core`. */
  readonly deployment: string;
  readonly packs: readonly IndustryPackSummary[];
  readonly unassignable: readonly {
    readonly pack: string;
    readonly slug: string;
    readonly reason: string;
  }[];
}

export interface IndustryPackAssignmentRow {
  readonly pack: string;
  readonly status: IndustryPackStatus;
  readonly source: IndustryPackSource;
  readonly changedBy?: string | null;
  readonly reason?: string | null;
  readonly assignedAt?: string;
  readonly updatedAt: string;
  readonly revision?: number;
}

export interface ServedView {
  /** The pack this company is served, or `null` when it is served the deployment's manifest. */
  readonly pack: string | null;
  readonly slug: string;
  /** Entities a lapsed pack keeps readable and refuses writes to. */
  readonly readOnlyEntities: readonly string[];
  readonly unservable?: boolean;
}

export interface AssignmentView {
  readonly assignment: IndustryPackAssignmentRow | null;
  readonly served: ServedView;
}

export type IndustryPackChangeOutcome =
  | "assigned"
  | "reactivated"
  | "adopted"
  | "detached"
  | "retained_read_only"
  | "already_assigned"
  | "not_assigned"
  | "already_retained";

export interface IndustryPackChange extends AssignmentView {
  readonly outcome: IndustryPackChangeOutcome;
  /** Rows the company holds in the pack's own entities; non-empty only when a removal kept them. */
  readonly held?: Readonly<Record<string, number>>;
  readonly relocated?: {
    readonly tables: readonly { readonly table: string; readonly rows: number }[];
  } | null;
}

function platformPath(suffix: string): string {
  return `/api/v1/platform${suffix}`;
}

export async function listIndustryPacks(): Promise<IndustryPackCatalogView> {
  const res = await fetch(platformPath("/industry-packs"), {
    headers: { accept: "application/json" },
  });
  if (!res.ok) await throwProblem(res);
  return (await res.json()) as IndustryPackCatalogView;
}

export async function getTenantIndustryPack(tenantId: string): Promise<AssignmentView> {
  const res = await fetch(platformPath(`/tenants/${encodeURIComponent(tenantId)}/industry-pack`), {
    headers: { accept: "application/json" },
  });
  if (!res.ok) await throwProblem(res);
  return (await res.json()) as AssignmentView;
}

export async function assignIndustryPack(
  tenantId: string,
  pack: string,
  reason: string,
): Promise<IndustryPackChange> {
  const res = await fetch(platformPath(`/tenants/${encodeURIComponent(tenantId)}/industry-pack`), {
    method: "PUT",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ pack, reason }),
  });
  if (!res.ok) await throwProblem(res);
  return (await res.json()) as IndustryPackChange;
}

export async function removeIndustryPack(
  tenantId: string,
  reason: string,
): Promise<IndustryPackChange> {
  const res = await fetch(
    platformPath(`/tenants/${encodeURIComponent(tenantId)}/industry-pack/remove`),
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ reason }),
    },
  );
  if (!res.ok) await throwProblem(res);
  return (await res.json()) as IndustryPackChange;
}

/** The company's own pack, read with its own credential under the tenant-settings grant. */
export async function getOwnIndustryPack(): Promise<AssignmentView> {
  const res = await fetch("/api/v1/admin/industry-pack", {
    headers: { accept: "application/json" },
  });
  if (!res.ok) await throwProblem(res);
  return (await res.json()) as AssignmentView;
}

/**
 * What assigning `pack` will do, in the words an operator confirms. The consequences are read off the
 * catalog: the entities and roles the company gains, and the entities whose meaning changes, which is
 * why an assignment is refused while the company holds records in them.
 */
export function assignmentConsequences(pack: IndustryPackSummary): readonly string[] {
  const lines: string[] = [];
  if (pack.addedEntities.length > 0)
    lines.push(`The company gains ${pack.addedEntities.join(", ")}.`);
  if (pack.addedRoles.length > 0)
    lines.push(`Its roles ${pack.addedRoles.join(", ")} become grantable to its members.`);
  if (pack.overriddenEntities.length > 0) {
    lines.push(
      `${pack.overriddenEntities.join(", ")} take the pack's shape instead of the core one, so the assignment is ` +
        "refused while the company holds records in them.",
    );
  }
  lines.push(
    "Existing records in core entities are kept. Members already signed in see the pack within a minute.",
  );
  return lines;
}

/** What removing the pack will do. The server decides between the two by what the company holds. */
export const REMOVAL_CONSEQUENCES: readonly string[] = [
  tr("industryPacks.ifCompanyHoldsNoRecords"),
  tr("industryPacks.otherwisePackStaysReadableLapses"),
];

export function describeChange(change: IndustryPackChange): string {
  switch (change.outcome) {
    case "assigned":
      return tr("industryPacks.assigned", { v0: change.assignment?.pack ?? tr("common.pack") });
    case "reactivated":
      return tr("industryPacks.reactivatedItsEntitiesAcceptWrites", {
        v0: change.assignment?.pack ?? tr("common.pack"),
      });
    case "adopted":
      return tr("industryPacks.adoptedGovernedBySubscriptionLine", {
        v0: change.assignment?.pack ?? tr("common.pack"),
      });
    case "detached":
      return tr("industryPacks.removedCompanyServedErpCore");
    case "retained_read_only": {
      const held = Object.entries(change.held ?? {})
        .map(([k, v]) => `${k} (${v})`)
        .join(", ");
      return tr("industryPacks.packLapsedRatherThanBeing", { v0: held === "" ? "" : `: ${held}` });
    }
    case "already_assigned":
      return tr("industryPacks.companyAlreadyHasPackNothing");
    case "not_assigned":
      return tr("industryPacks.companyHasNoPackNothing");
    case "already_retained":
      return tr("industryPacks.packHasAlreadyLapsedNothing");
  }
}

export function describeStatus(view: AssignmentView): string {
  const a = view.assignment;
  if (a === null || a.status === "removed") return tr("industryPacks.noIndustryPackServedErp");
  if (a.status === "lapsed") {
    return tr("industryPacks.packLapsed", {
      pack: a.pack,
      entities: view.served.readOnlyEntities.join(", ") || tr("industryPacks.itsEntities"),
    });
  }
  if (view.served.unservable === true)
    return tr("industryPacks.assignedButDeploymentDoesNot", { pack: a.pack });
  return tr("industryPacks.assigned2", {
    pack: a.pack,
    slug: view.served.slug,
    v0: a.source === "billing" ? tr("industryPacks.billingWord") : tr("industryPacks.operator"),
  });
}
