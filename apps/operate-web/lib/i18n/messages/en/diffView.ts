export const diffView = {
  "diffView.abacObligations": "ABAC obligations",
  "diffView.added": "Added",
  "diffView.additiveChangesOnlyNothingLive":
    "Additive changes only — nothing in the live system is removed or reinterpreted.",
  "diffView.breakingChangesActivatingWillAlter":
    "Breaking changes — activating this will alter or remove parts of the live system.",
  "diffView.changed": "Changed",
  "diffView.changedEntriesBecomeItsMembers":
    "{section} changed — {v0} entries become {v1}; its members carry no name to list.",
  "diffView.comparedAgainstDeploymentSOwn":
    "Compared against the deployment's own system, which this tenant is served today. A removal below is something the tenant has now and will lose.",
  "diffView.declaredWhereActiveSystemDeclares":
    "{section} is declared where the active system declares none ({v0} entries).",
  "diffView.deploymentSOwnManifestCould":
    "The deployment's own manifest could not be compared with this proposal.",
  "diffView.entity": "Entity",
  "diffView.firstActivationTenant": "First activation for this tenant",
  "diffView.firstSystemTenant": "This is the first system for this tenant",
  "diffView.from": "From",
  "diffView.granted": "Granted",
  "diffView.inherits": "Inherits",
  "diffView.labelCollisionRow": "{entity} ({locale}): “{label}” on {fields}",
  "diffView.labelCollisions": "Fields sharing a label",
  "diffView.labelCollisionsExplain":
    "These fields of one record type carry the same label in one language, so a person filling in the form cannot tell them apart. Approving is still possible; ask for a revision if they should be told apart.",
  "diffView.lifecycle": "Lifecycle",
  "diffView.liveSystemCouldNotCompared": "The live system could not be compared",
  "diffView.liveSystemCouldNotRead": "The live system could not be read",
  "diffView.manifestSections": "Manifest sections",
  "diffView.modified": "Modified",
  "diffView.noChanges": "No changes",
  "diffView.noComparisonAgainstDeploymentS": "No comparison against the deployment's system",
  "diffView.noComparisonAvailable": "No comparison available",
  "diffView.noLonger": "No longer",
  "diffView.noLongerDeclaredEntriesGo": "{section} is no longer declared ({v0} entries go away).",
  "diffView.noneGrantBecomesUnconditional": "none — the grant becomes unconditional",
  "diffView.noRoleChanges": "No role changes.",
  "diffView.proposalMatchesCurrentlyActiveSystem":
    "This proposal matches the currently-active system.",
  "diffView.removed": "Removed",
  "diffView.revoked": "Revoked",
  "diffView.roleInheritance": "Role inheritance",
  "diffView.serverSentNoComparisonProposal": "The server sent no comparison for this proposal.",
  "diffView.tenantMayAlreadyServingSystem":
    "This tenant may already be serving a system. Nothing below is compared against it — do not read this as a first activation.",
  "diffView.tenantServesSystemWhoseManifest":
    "This tenant serves a system whose manifest, or this proposal's, could not be parsed for comparison.",
  "diffView.thereNothingCompareAgainstEverything":
    "There is nothing to compare against. Everything in the schema below is new.",
  "diffView.to": "To",
  "diffView.warnings": "Warnings",
} as const;
