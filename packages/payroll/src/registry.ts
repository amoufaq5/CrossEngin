import type { JurisdictionModule, PayLineBaseFlag, PayrollJurisdiction } from "./contract.js";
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

/**
 * Which entered bases each module charges something on, so which pay-line flags it reads
 * (`PAY_LINE_FLAG_MEANINGS`). A flag a jurisdiction marks `false` here is inert on every line there:
 * Saudi Arabia and the UAE charge no income tax, and only the UK has a pensionable-pay base of its
 * own (an Emirati's GPSSA pension is charged on the insurable wage). A total map over jurisdiction
 * and flag, held to each module's behaviour by `pay-line-flags.test.ts`.
 */
export const PAYROLL_FLAG_BASES: Readonly<
  Record<PayrollJurisdiction, Readonly<Record<PayLineBaseFlag, boolean>>>
> = Object.freeze({
  GB: { taxable: true, insurable: true, pensionable: true },
  EG: { taxable: true, insurable: true, pensionable: false },
  SA: { taxable: false, insurable: true, pensionable: false },
  AE: { taxable: false, insurable: true, pensionable: false },
});
