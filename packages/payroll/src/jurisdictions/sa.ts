import { notImplementedModule, type JurisdictionModule } from "../contract.js";

/** SA payroll rules. Replaced by the SA rules module; until then every run is refused by name. */
export const saPayroll: JurisdictionModule = notImplementedModule("SA", "SAR");
