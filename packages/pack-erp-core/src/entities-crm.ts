import type { Entity } from "@crossengin/types/meta-schema";

/**
 * Sales activities (ADR-0565): a call, a meeting, an email, a task or a note, logged against the
 * records a salesperson works — a lead, an opportunity, a customer account, a contact or a quote.
 *
 * An activity may name several of them at once (a call about an opportunity is also a call with the
 * account and the contact it was with) or none (a personal task), so the five links are separate
 * nullable references rather than one polymorphic pair: each is then a real foreign key, the record
 * page's reverse references find it, and deleting a lead clears the link without losing the history.
 *
 * Whose activity it is: `owner_user_id` is the **person who signs in** and is told when it falls due,
 * not an `Employee`. The pack's other owners (`Lead.owner_id`, `Opportunity.owner_id`) reference
 * `Employee`, and an `Employee` row has no link to a sign-in, so a reminder addressed to one could
 * reach nobody. When it is empty the reminder goes to whoever created the activity (`created_by`, the
 * server's stamp), which is what a person logging their own call means.
 */
export const ACTIVITY_ENTITY: Entity = {
  name: "Activity",
  traits: ["auditable"],
  module: "Sales & CRM",
  fields: [
    {
      name: "kind",
      type: { kind: "enum", values: ["call", "meeting", "email", "task", "note"] },
      required: true,
      default: { kind: "literal", value: "task" },
      indexed: true,
    },
    { name: "subject", type: { kind: "text", maxLength: 200 }, required: true },
    { name: "notes", type: { kind: "long_text" } },
    {
      name: "state",
      type: { kind: "enum", values: ["open", "done", "cancelled"] },
      required: true,
      default: { kind: "literal", value: "open" },
      indexed: true,
    },
    { name: "due_at", type: { kind: "datetime" }, indexed: true },
    { name: "outcome", type: { kind: "text", maxLength: 300 } },
    { name: "owner_user_id", type: { kind: "uuid" }, indexed: true },
    { name: "lead_id", type: { kind: "reference", target: "Lead" }, indexed: true },
    { name: "opportunity_id", type: { kind: "reference", target: "Opportunity" }, indexed: true },
    { name: "account_id", type: { kind: "reference", target: "Account" }, indexed: true },
    { name: "contact_id", type: { kind: "reference", target: "Contact" }, indexed: true },
    { name: "quote_id", type: { kind: "reference", target: "Quote" }, indexed: true },
  ],
  indexes: [{ fields: ["state", "due_at"] }, { fields: ["owner_user_id", "state"] }],
};

export const ERP_CORE_CRM_ACTIVITY_ENTITIES: readonly Entity[] = [ACTIVITY_ENTITY];

/** What an activity can be linked to, field by entity, in the order the console offers them. */
export const ACTIVITY_LINK_FIELDS: Readonly<Record<string, string>> = Object.freeze({
  Lead: "lead_id",
  Opportunity: "opportunity_id",
  Account: "account_id",
  Contact: "contact_id",
  Quote: "quote_id",
});
