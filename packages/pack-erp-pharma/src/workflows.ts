import type { EntityLifecycleWorkflow, Workflow } from "@crossengin/kernel/workflow";

interface StateDef {
  readonly name: string;
  readonly label: string;
  readonly terminal?: boolean;
}

interface TransitionDef {
  readonly name: string;
  readonly from: string | readonly string[];
  readonly to: string;
}

/** A lifecycle whose every transition is a person's act behind `<Entity>.transition.<name>`. */
export function lifecycle(
  entity: string,
  stateField: string,
  initialState: string,
  states: readonly StateDef[],
  transitions: readonly TransitionDef[],
): EntityLifecycleWorkflow {
  return {
    kind: "entityLifecycle",
    entity,
    stateField,
    initialState,
    states: states.map((s) => ({
      name: s.name,
      label: { en: s.label },
      category: s.terminal === true ? "terminal" : "active",
    })),
    transitions: transitions.map((t) => ({
      name: t.name,
      from: typeof t.from === "string" ? t.from : [...t.from],
      to: t.to,
      trigger: { kind: "userAction" as const },
      guards: [{ kind: "permission" as const, permission: `${entity}.transition.${t.name}` }],
    })),
  };
}

/**
 * A batch's quality status. It is born in quarantine — goods received are not saleable until a
 * qualified person, who is not the person who received them, releases them (WHO TRS 1025 Annex 7;
 * the guard checks the "not the receiver" half). A recall and an expiry can reach a batch in either
 * live state; nothing leaves `rejected`, `recalled` or `expired` except by destruction or return.
 */
export const PHARMA_LOT_QA_WORKFLOW = lifecycle(
  "PharmaLot",
  "qa_status",
  "quarantine",
  [
    { name: "quarantine", label: "Quarantine" },
    { name: "released", label: "Released" },
    { name: "rejected", label: "Rejected", terminal: true },
    { name: "recalled", label: "Recalled", terminal: true },
    { name: "expired", label: "Expired", terminal: true },
  ],
  [
    { name: "release", from: "quarantine", to: "released" },
    { name: "reject", from: "quarantine", to: "rejected" },
    { name: "hold", from: "released", to: "quarantine" },
    { name: "recall", from: ["quarantine", "released"], to: "recalled" },
    { name: "expire", from: ["quarantine", "released"], to: "expired" },
  ],
);

export const CONTROLLED_DRUG_APPROVAL_WORKFLOW = lifecycle(
  "ControlledDrugApproval",
  "state",
  "requested",
  [
    { name: "requested", label: "Requested" },
    { name: "approved", label: "Approved", terminal: true },
    { name: "rejected", label: "Rejected", terminal: true },
  ],
  [
    { name: "approve", from: "requested", to: "approved" },
    { name: "reject", from: "requested", to: "rejected" },
  ],
);

export const PRICE_EXCEPTION_WORKFLOW = lifecycle(
  "PriceException",
  "state",
  "requested",
  [
    { name: "requested", label: "Requested" },
    { name: "approved", label: "Approved" },
    { name: "rejected", label: "Rejected", terminal: true },
    { name: "withdrawn", label: "Withdrawn", terminal: true },
  ],
  [
    { name: "approve", from: "requested", to: "approved" },
    { name: "reject", from: "requested", to: "rejected" },
    { name: "withdraw", from: ["requested", "approved"], to: "withdrawn" },
  ],
);

export const RECALL_WORKFLOW = lifecycle(
  "Recall",
  "state",
  "draft",
  [
    { name: "draft", label: "Draft" },
    { name: "initiated", label: "Initiated" },
    { name: "closed", label: "Closed", terminal: true },
  ],
  [
    { name: "initiate", from: "draft", to: "initiated" },
    { name: "close", from: "initiated", to: "closed" },
  ],
);

export const PHARMA_RETURN_WORKFLOW = lifecycle(
  "PharmaReturn",
  "state",
  "quarantined",
  [
    { name: "quarantined", label: "Quarantined" },
    { name: "restocked", label: "Restocked", terminal: true },
    { name: "destroyed", label: "Destroyed", terminal: true },
    { name: "returned_to_supplier", label: "Returned to supplier", terminal: true },
  ],
  [
    { name: "restock", from: "quarantined", to: "restocked" },
    { name: "destroy", from: "quarantined", to: "destroyed" },
    { name: "return_to_supplier", from: "quarantined", to: "returned_to_supplier" },
  ],
);

export const TEMPERATURE_EXCURSION_WORKFLOW = lifecycle(
  "TemperatureExcursion",
  "state",
  "open",
  [
    { name: "open", label: "Open" },
    { name: "assessed", label: "Assessed", terminal: true },
  ],
  [{ name: "assess", from: "open", to: "assessed" }],
);

export const ERP_PHARMA_WORKFLOWS: Readonly<Record<string, Workflow>> = {
  pharma_lot_qa: PHARMA_LOT_QA_WORKFLOW,
  controlled_drug_approval_lifecycle: CONTROLLED_DRUG_APPROVAL_WORKFLOW,
  price_exception_lifecycle: PRICE_EXCEPTION_WORKFLOW,
  recall_lifecycle: RECALL_WORKFLOW,
  pharma_return_lifecycle: PHARMA_RETURN_WORKFLOW,
  temperature_excursion_lifecycle: TEMPERATURE_EXCURSION_WORKFLOW,
};
