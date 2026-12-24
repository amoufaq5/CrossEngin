export const industryPacks = {
  "industryPacks.assigned": "Assigned {v0}.",
  "industryPacks.assigned2": "{pack} ({slug}), assigned by {v0}.",
  "industryPacks.assignedButDeploymentDoesNot":
    "{pack} is assigned but this deployment does not serve it.",
  "industryPacks.companyAlreadyHasPackNothing":
    "The company already has this pack. Nothing changed.",
  "industryPacks.companyHasNoPackNothing": "The company has no pack. Nothing changed.",
  "industryPacks.ifCompanyHoldsNoRecords":
    "If the company holds no records in the pack's own entities and no active design extends it, the pack is removed and the company is served ERP Core.",
  "industryPacks.itsEntities": "its entities",
  "industryPacks.noIndustryPackServedErp": "No industry pack: served ERP Core.",
  "industryPacks.operator": "an operator",
  "industryPacks.otherwisePackStaysReadableLapses":
    "Otherwise the pack stays readable and lapses: records in its entities are kept, and writes to them are refused until the pack is assigned again. Nothing is deleted either way.",
  "industryPacks.packHasAlreadyLapsedNothing": "The pack has already lapsed. Nothing changed.",
  "industryPacks.packLapsedRatherThanBeing":
    "The pack lapsed rather than being removed, because the company holds records in it{v0}. They stay readable; writes to them are refused.",
  "industryPacks.reactivatedItsEntitiesAcceptWrites":
    "Reactivated {v0}; its entities accept writes again.",
  "industryPacks.removedCompanyServedErpCore": "Removed. The company is served ERP Core.",
  "industryPacks.billingWord": "billing",
  "industryPacks.packLapsed":
    "{pack} has lapsed: its records stay readable and writes to {entities} are refused.",
  "industryPacks.adoptedGovernedBySubscriptionLine":
    "{v0} is now governed by the company's subscription line.",
} as const;
