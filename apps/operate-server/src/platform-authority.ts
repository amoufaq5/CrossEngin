import type { ServeOptions } from "./cli.js";

/**
 * Which roles carry a **platform** authority — a grant over the deployment or over every tenant —
 * and the one rule that keeps a membership grant from conferring one (H-04).
 *
 * The roles that authorise a platform route are CLI-supplied role names, and a role name is a
 * string in a membership row. So a principal holding only the user-administration grant
 * (`--platform-user-role`) could write a membership naming `platform_admin` — or the deletion
 * verifier, or the design reviewer — for itself or anyone, and the next login would carry it: an
 * escalation from administering users to deleting tenants, through the one route whose whole
 * subject is granting roles.
 *
 * The rule is **no escalation**: a grant may name a platform-authority role only if the granting
 * principal holds that role itself. It does not stop a `platform_admin` from minting another, which
 * is administration; it stops a role from being acquired by a principal that never held it.
 */

/** Every `ServeOptions` field that is a list of roles, derived from the type rather than listed. */
export type RoleListOption = {
  [K in keyof ServeOptions]: K extends `${string}Roles`
    ? ServeOptions[K] extends readonly string[]
      ? K
      : never
    : never;
}[keyof ServeOptions];

/**
 * Whether each role-list option grants a platform authority (`true`) or a tenant-scoped one
 * (`false`). A total map, so a new `--…-role` flag is a compile error here until somebody says which
 * side it is on — the ADR-0288 maintained list made into an obligation. Tenant-scoped grants act on
 * the caller's own tenant's data, which a tenant's own manifest roles reach anyway.
 */
export const ROLE_OPTION_IS_PLATFORM_AUTHORITY: Readonly<Record<RoleListOption, boolean>> =
  Object.freeze({
    platformUserRoles: true,
    credentialAdminRoles: true,
    // ADR-0486: meta.incidents is platform-wide, so an incident role acts across every tenant.
    incidentRoles: true,
    // Configuring a tenant's identity provider decides who can sign in as any of its members.
    oidcAdminRoles: true,
    // ADR-0576: configures the caller's OWN tenant's identity provider. Who controls it can sign in
    // as any member of that tenant, which is a tenant-scoped power (recorded as that ADR's risk),
    // not a grant over the deployment; a role also named by a platform flag is still caught there.
    // It stays tenant-scoped only because a SAML sign-in carrying a platform-authority role is
    // refused (ADR-0589): before that, the provider could assert the operator's address and receive
    // the operator's platform roles.
    samlAdminRoles: false,
    platformAdminRoles: true,
    designReviewRoles: true,
    integrityVerdictPlatformRoles: true,
    auditReadPlatformRoles: true,
    tenantErasureRoles: true,
    tenantDeletionRoles: true,
    tenantTombstoneReadRoles: true,
    deletionRequestSubmitRoles: true,
    deletionRequestVerifyRoles: true,
    deletionRequestReadRoles: true,
    deletionRequestReconcileRoles: true,
    notificationAdminRoles: false,
    notificationAuditRoles: false,
    jobInvokeRoles: false,
    jobInvokeActionRoles: false,
    workflowCancelRoles: false,
    preferenceRoles: false,
    subjectAccessRoles: false,
    // Read-only, and every row read through the caller's own grants on their own tenant (ADR-0499).
    unusualEntriesRoles: false,
    // Connects and links one company's own bank feeds and syncs them (ADR-0616); tenant-scoped.
    bankFeedAdminRoles: false,
    preferenceAdminRoles: false,
    adminRoles: false,
    packAdminRoles: false,
    jobActorRoles: false,
    aiDesignRoles: false,
    integrityVerdictTenantRoles: false,
    notificationTemplateAuthorRoles: false,
    notificationTemplateApproverRoles: false,
    notificationTemplateUnconditionalRoles: false,
    auditReadTenantRoles: false,
    auditReadSensitiveRoles: false,
    sensitiveFieldRoles: false,
    readStateRoles: false,
    readStateBackfillRoles: false,
    // A flag or kill switch can be platform-wide, so authoring them changes what every tenant is
    // served (ADR-0489). Evaluation answers for the caller's own context only.
    flagAdminRoles: true,
    flagEvaluateRoles: false,
    // ADR-0501: manages agents in the caller's own tenant, and an agent may hold only roles its
    // creator holds, so this grant confers nothing the tenant's own roles do not.
    agentAdminRoles: false,
    // ADR-0543: the reporting outbox is read and requeued in the caller's own tenant only.
    trackTraceRoles: false,
    // ADR-0575: chooses the role the company's SCIM token grants, which must be one the admin holds
    // and never a platform role, and the token reaches only that company's memberships — and the
    // address and name only of a person who belongs to no other company.
    scimAdminRoles: false,
  });

/** The roles this deployment's flags hand a platform authority. */
export function platformAuthorityRoles(
  options: Pick<ServeOptions, RoleListOption>,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const [key, isPlatform] of Object.entries(ROLE_OPTION_IS_PLATFORM_AUTHORITY) as [
    RoleListOption,
    boolean,
  ][]) {
    if (!isPlatform) continue;
    for (const role of options[key]) out.add(role);
  }
  return out;
}

/**
 * The platform-authority roles a grant names that its granter does not hold — empty when the grant
 * may proceed. Sorted and de-duplicated so a refusal reads the same however the body ordered them.
 */
export function escalatingRoles(input: {
  readonly granterRoles: readonly string[];
  readonly grantedRoles: readonly string[];
  readonly authorityRoles: ReadonlySet<string>;
}): readonly string[] {
  const held = new Set(input.granterRoles);
  return [...new Set(input.grantedRoles)]
    .filter((r) => input.authorityRoles.has(r) && !held.has(r))
    .sort();
}
