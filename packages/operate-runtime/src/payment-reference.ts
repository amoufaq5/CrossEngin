import type { Manifest } from "@crossengin/kernel";
import { resolvedFields } from "@crossengin/kernel/ddl";

import type { EntityRecord } from "./store.js";
import type { WriteGuard, WriteGuardBlock } from "./write-guards.js";

/**
 * A card payment's reference is recorded once (ADR-0630).
 *
 * `Payment.reference` is free text and not unique, which is right in general — two bank transfers can
 * carry the same remittance text — and wrong for a **card** payment, whose reference is the card
 * processor's own transaction id: a Stripe charge id, an Adyen PSP reference. The payment-gateway sync
 * (ADR-0604) records each gateway payment under that id, finds it again by it, and applies refunds
 * and lost disputes to it by it; a second live payment carrying the same id is the same money counted
 * twice, and it makes "the payment this charge was recorded as" ambiguous for every later run.
 *
 * So the rule is: **among live payments (draft, pending or completed) of one direction, a non-empty
 * reference that either payment records as a card payment is held by one payment.** Refused, not
 * flagged, because the only remedy for the duplicate once it exists is a person noticing it, and the
 * write is the one place the conflict is visible. Not keyed on who writes: the sync never records a
 * reference twice (it reads before it creates, and its replacements carry `~` suffixes of their own),
 * so the rule binds a person and the sync alike, and a person who recorded a charge by hand *before*
 * the sync read it is not refused — the sync then finds that payment by its reference and counts it as
 * already recorded, so the money is counted once.
 *
 * A failed payment holds nothing, so a charge recorded wrongly can be failed and recorded again.
 *
 * **A refunded card payment still holds its reference against another card payment** (ADR-0639). A
 * refund on a card payment is the processor returning the charge's money (the sync records a gateway
 * refund or a lost dispute that way, ADR-0622, ADR-0630); a second payment recorded under the same
 * charge id then claims money the processor reports it gave back, and every later sync run that
 * re-reads the charge counts that payment as one of the charge's and refunds it at whatever moment a
 * refund or dispute event happens to touch the charge — the money is counted twice until then, and
 * the correction arrives unannounced. Refused instead, `409 payment_reference_refunded`, naming the
 * refunded payment. "Card" is read as for a live holder: either payment recorded as a card payment.
 * The cost is ADR-0630's "fail and record again" path for a **completed** card payment refunded by
 * mistake: such money is recorded under a reference of the person's own, which the sync never reads as
 * the charge's. A bank transfer sharing remittance text with a refunded bank transfer is still
 * admitted: the rule is about a processor's transaction id.
 *
 * Checked on create, and on an update that changes the reference, the method or the direction.
 * Two writers racing one reference are serialised on a key lock (`EntityStore.lockKey`); a store with
 * none is refused rather than checked unlocked.
 */

const PAYMENT_ENTITY = "Payment";
const REFERENCE = "reference";
const METHOD = "method";
const DIRECTION = "direction";
const STATE = "state";
const CARD = "card";
/** The payment states that hold money; `failed` and `refunded` hold none. */
export const PAYMENT_REFERENCE_LIVE_STATES: readonly string[] = ["draft", "pending", "completed"];
/** A refunded card payment's state: its charge's money went back, and its reference stays taken. */
const REFUNDED = "refunded";
/** How many same-reference payments are read; more than this many live ones is itself the conflict. */
const READ_LIMIT = 50;

/** Whether the manifest's `Payment` carries the fields this rule reads. */
export function paymentReferenceWired(manifest: Manifest): boolean {
  const payment = (manifest.entities ?? []).find((e) => e.name === PAYMENT_ENTITY);
  if (payment === undefined) return false;
  const names = new Set(resolvedFields(payment, manifest.traits ?? []).map((f) => f.name));
  return [REFERENCE, METHOD, DIRECTION, STATE].every((f) => names.has(f));
}

function text(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

const LOCK_UNAVAILABLE: WriteGuardBlock = {
  status: 503,
  error: "payment_reference_lock_unavailable",
  detail:
    "this store cannot lock a payment reference, so the check that a card payment's reference is recorded once cannot be made safely",
};

export function paymentReferenceGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== PAYMENT_ENTITY) return null;
    if (input.operation !== "create" && input.operation !== "update") return null;
    const after = input.after;
    if (input.operation === "update") {
      const before = input.before ?? {};
      if ([REFERENCE, METHOD, DIRECTION].every((f) => before[f] === after[f])) return null;
    }
    const raw = after[REFERENCE];
    const reference = typeof raw === "string" ? raw : null;
    if (reference === null || reference.trim().length === 0) return null;
    const state = text(after[STATE]) ?? "draft";
    if (!PAYMENT_REFERENCE_LIVE_STATES.includes(state)) return null;
    const direction = text(after[DIRECTION]);
    const isCard = text(after[METHOD]) === CARD;
    if (typeof input.store.lockKey !== "function") return LOCK_UNAVAILABLE;
    await input.store.lockKey(input.tenantId, `payment_reference:${reference}`);
    const page = await input.store.listPage(input.tenantId, PAYMENT_ENTITY, {
      limit: READ_LIMIT,
      cursor: null,
      sort: [],
      filters: [{ field: REFERENCE, value: reference }],
    });
    const sameMoney = (p: EntityRecord): boolean =>
      p["id"] !== input.id && text(p[DIRECTION]) === direction;
    const holder = page.records.find(
      (p: EntityRecord) =>
        sameMoney(p) &&
        PAYMENT_REFERENCE_LIVE_STATES.includes(text(p[STATE]) ?? "draft") &&
        (isCard || text(p[METHOD]) === CARD),
    );
    if (holder === undefined) {
      // Either one a card payment, as for a live holder: a processor's transaction id whose charge
      // the processor returned.
      const refunded = page.records.find(
        (p: EntityRecord) =>
          sameMoney(p) && text(p[STATE]) === REFUNDED && (isCard || text(p[METHOD]) === CARD),
      );
      if (refunded === undefined) return null;
      return {
        status: 409,
        error: "payment_reference_refunded",
        detail:
          "a card payment carrying this reference was refunded: the processor gave that charge's money back, so recording it again would claim money the processor no longer holds for it, and a later payment-gateway sync would refund it. If the customer paid again, the new charge has its own id; if the refund in this workspace was a mistake, record the money under a reference of your own",
        ...(typeof refunded["id"] === "string" ? { facts: { paymentId: refunded["id"] } } : {}),
      };
    }
    return {
      status: 409,
      error: "payment_reference_taken",
      detail:
        "a live card payment already carries this reference: a card payment's reference is the processor's transaction id, so recording it again would count the same money twice. Use the payment already recorded, or fail it first if it is wrong",
      ...(typeof holder["id"] === "string" ? { facts: { paymentId: holder["id"] } } : {}),
    };
  };
}
