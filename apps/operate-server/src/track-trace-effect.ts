import type { PgConnection } from "@crossengin/kernel-pg";
import {
  manifestScopedEffect,
  pharmaAggregationWired,
  pharmaSerialisationWired,
  pharmaSupplyChainEvents,
  withShipmentAggregation,
  type WriteEffect,
} from "@crossengin/operate-runtime";

import type { TrackTraceService } from "./track-trace-service.js";

/**
 * The write effect that queues an authority report in the same transaction as the document that
 * moved the packs (ADR-0543): a posted goods receipt, a shipped shipment, a decided return, an
 * initiated recall, a stock movement that receives, returns or decommissions serialised packs.
 *
 * It runs after the runtime's own effects (which move the `PackSerial` rows), so the events read the
 * packs as the write left them. It writes through the ambient transaction — the entity write's own
 * connection — so the report commits or rolls back with the document and no second pooled
 * connection is taken while the first holds its locks (ADR-0422). **A failure to queue fails the
 * write**: a shipment that committed without its report would owe the authority an event nothing
 * remembers, which is the one outcome an outbox exists to prevent.
 *
 * It is **manifest-scoped**: a gateway compiled for a manifest without the pharma serialisation
 * entities (ERP Core alone, any other industry pack) gets no effect at all, because those entities
 * are what the events are read from and the typed store refuses to plan an entity its manifest lacks.
 */
export function trackTraceEffect(
  service: TrackTraceService,
  currentTransaction: () => PgConnection | undefined,
): WriteEffect {
  const effect = (aggregation: boolean): WriteEffect => async (input) => {
    if (input.id === null) return;
    const read = await pharmaSupplyChainEvents(input);
    if (read.length === 0) return;
    // A shipment's dispatch carries the cases and pallets it was loaded in (ADR-0549), read in the same
    // transaction, after the runtime's effects marked them shipped.
    const events = aggregation ? await withShipmentAggregation(input.store, input.tenantId, read) : read;
    await service.queue(input.tenantId, events, currentTransaction());
  };
  return manifestScopedEffect((manifest) => (pharmaSerialisationWired(manifest) ? effect(pharmaAggregationWired(manifest)) : null));
}
