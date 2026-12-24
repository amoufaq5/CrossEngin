export const roleWarnings = {
  "roleWarnings.deploymentDidNotSayWhether":
    "This deployment did not say whether the roles are declared. Nothing is wrong with the write — it is this answer that could not be read, so the roles are unchecked rather than checked and clean.",
  "roleWarnings.oneRoleCouldNotChecked": "One role could not be checked.",
  "roleWarnings.oneRoleNotDeclaredTenant": "One role is not declared by this tenant's manifest.",
  "roleWarnings.primaryRoleManifestDoesNot":
    "A primary role the manifest does not declare resolves to no grant, so unless a declared secondary role carries one this person can sign in and every request is then refused.",
  "roleWarnings.primaryRoleManifestDoesNot2":
    "A primary role the manifest does not declare grants nothing: this person can sign in and every request is then refused. This tenant’s manifest declares no roles at all, so no name would have made this membership authorize anything.",
  "roleWarnings.reGrantBothNamesBelow": "Re-grant both with names below.",
  "roleWarnings.reGrantOneNamesBelow": "Re-grant with one of the names below.",
  "roleWarnings.rolesCouldNotChecked": "{length} roles could not be checked.",
  "roleWarnings.rolesNotDeclaredTenantS":
    "{length} roles are not declared by this tenant's manifest.",
  "roleWarnings.secondaryRoleManifestDoesNot":
    "A secondary role the manifest does not declare adds nothing to a primary that still works, so this membership is narrower than it reads.",
  "roleWarnings.statementAboutDeploymentNotAbout":
    "This is a statement about the deployment and not about the role: the manifest this tenant is served could not be read, so the name may well be correct. The grant itself landed either way.",
} as const;
