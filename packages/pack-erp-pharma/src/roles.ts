import type { RoleDefinition } from "@crossengin/auth";

/*
 * Two roles the core pack does not have. Warehouse and sales work is done by core's own
 * `warehouse_clerk`, `inventory_manager`, `sales_rep` and `sales_manager`, which this pack grants on
 * its entities, and finance keeps core's roles.
 */

export const ROLE_QUALIFIED_PERSON: RoleDefinition = {
  name: "qualified_person",
  label: { en: "Qualified person (QA)", ar: "الشخص المؤهل (ضمان الجودة)" },
  description:
    "The distributor's responsible pharmacist: releases, rejects and holds batches, initiates recalls, decides returns and temperature excursions, and approves controlled-drug orders and price exceptions. Never the person who received the batch or raised the request.",
};

export const ROLE_REGULATORY_AFFAIRS: RoleDefinition = {
  name: "regulatory_affairs",
  label: { en: "Regulatory affairs", ar: "الشؤون التنظيمية" },
  description:
    "Maintains product registrations, registered prices and customer licences, and records the regulator's reference on a recall.",
};

export const ERP_PHARMA_ROLES: Readonly<Record<string, RoleDefinition>> = {
  qualified_person: ROLE_QUALIFIED_PERSON,
  regulatory_affairs: ROLE_REGULATORY_AFFAIRS,
};
