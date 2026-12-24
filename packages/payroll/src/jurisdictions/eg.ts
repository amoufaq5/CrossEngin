import { notImplementedModule, type JurisdictionModule } from "../contract.js";

/** EG payroll rules. Replaced by the EG rules module; until then every run is refused by name. */
export const egPayroll: JurisdictionModule = notImplementedModule("EG", "EGP");
