import { ERP_CORE_PACK_SLUG } from "@crossengin/pack-erp-core";
import type { Manifest } from "@crossengin/kernel/manifest";

import { ERP_PHARMA_ENTITIES } from "./entities.js";
import { buildErpPharmaI18n } from "./i18n.js";
import { ERP_PHARMA_JOBS } from "./jobs.js";
import { PHARMA_LOT_BALANCE_ENTITY, PHARMA_LOT_BALANCE_PERMISSIONS } from "./lot-balances.js";
import { ERP_PHARMA_PERMISSIONS } from "./permissions.js";
import { ERP_PHARMA_RELATIONS } from "./relations.js";
import { ERP_PHARMA_ROLES } from "./roles.js";
import {
  ERP_PHARMA_SERIALISATION_ENTITIES,
  ERP_PHARMA_SERIALISATION_PERMISSIONS,
} from "./serialisation.js";
import { ERP_PHARMA_VIEWS } from "./views.js";
import { ERP_PHARMA_WORKFLOWS } from "./workflows.js";
import {
  ERP_PHARMA_PV_ENTITIES,
  ERP_PHARMA_PV_JOBS,
  ERP_PHARMA_PV_PERMISSIONS,
  ERP_PHARMA_PV_RELATIONS,
  ERP_PHARMA_PV_ROLES,
  ERP_PHARMA_PV_VIEWS,
  ERP_PHARMA_PV_WORKFLOWS,
} from "./pharmacovigilance.js";

export const ERP_PHARMA_PACK_SLUG = "operate-erp/pharma";
export const ERP_PHARMA_PACK_VERSION = "0.1.0";

export interface BuildErpPharmaPackOptions {
  readonly description?: string;
  /**
   * Compliance-pack ids. None by default: no compliance-pack definition exists for Good Distribution
   * Practice, and naming an id nothing defines is a counted string (register P2.8). The GDP rules
   * this pack enforces are its guards, not a compliance contribution.
   */
  readonly compliancePacks?: readonly string[];
}

/**
 * The pharmaceutical and medical-supply distributor pack (ADR-0533): batches with a QA status,
 * product registrations and regulated prices per market, licensed customers, recalls, returns into
 * quarantine and temperature excursions — every entity a companion of a core entity, none a
 * redefinition, so the pack can be sold to a company that already holds core records (ADR-0523).
 *
 * It declares `meta.extends: ["operate-erp/core"]` and cross-validates only once resolved.
 */
export function buildErpPharmaPack(opts: BuildErpPharmaPackOptions = {}): Manifest {
  return {
    manifestVersion: "1.0",
    meta: {
      name: "CrossEngin Operate — ERP Pharma Distribution",
      slug: ERP_PHARMA_PACK_SLUG,
      version: ERP_PHARMA_PACK_VERSION,
      description:
        opts.description ??
        "Pharmaceutical and medical-supply distribution extending ERP Core: batch QA release, FEFO picking, customer licensing, regulated prices, recalls, quarantined returns and cold-chain excursions (GDP).",
      extends: [ERP_CORE_PACK_SLUG],
      compliancePacks: [...(opts.compliancePacks ?? [])],
    },
    entities: [
      ...ERP_PHARMA_ENTITIES,
      PHARMA_LOT_BALANCE_ENTITY,
      ...ERP_PHARMA_SERIALISATION_ENTITIES,
      ...ERP_PHARMA_PV_ENTITIES,
    ],
    relations: [...ERP_PHARMA_RELATIONS, ...ERP_PHARMA_PV_RELATIONS],
    roles: { ...ERP_PHARMA_ROLES, ...ERP_PHARMA_PV_ROLES },
    permissions: {
      ...ERP_PHARMA_PERMISSIONS,
      ...PHARMA_LOT_BALANCE_PERMISSIONS,
      ...ERP_PHARMA_SERIALISATION_PERMISSIONS,
      ...ERP_PHARMA_PV_PERMISSIONS,
    },
    workflows: { ...ERP_PHARMA_WORKFLOWS, ...ERP_PHARMA_PV_WORKFLOWS },
    jobs: { ...ERP_PHARMA_JOBS, ...ERP_PHARMA_PV_JOBS },
    views: { ...ERP_PHARMA_VIEWS, ...ERP_PHARMA_PV_VIEWS },
    i18n: buildErpPharmaI18n(),
  };
}
