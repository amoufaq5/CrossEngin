import type { JurisdictionModule, PayrollJurisdiction } from "./contract.js";
import { aePayroll } from "./jurisdictions/ae.js";
import { egPayroll } from "./jurisdictions/eg.js";
import { gbPayroll } from "./jurisdictions/gb.js";
import { saPayroll } from "./jurisdictions/sa.js";

/** One module per jurisdiction; a total map, so a fifth jurisdiction is a compile error here. */
export const PAYROLL_MODULES: Readonly<Record<PayrollJurisdiction, JurisdictionModule>> =
  Object.freeze({
    GB: gbPayroll,
    EG: egPayroll,
    SA: saPayroll,
    AE: aePayroll,
  });

export function payrollModuleFor(jurisdiction: PayrollJurisdiction): JurisdictionModule {
  return PAYROLL_MODULES[jurisdiction];
}
