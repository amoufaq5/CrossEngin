import type { PgConnection } from "@crossengin/kernel-pg";
import type { SettingsStore, WriteGuard } from "@crossengin/operate-runtime";

import type { AmbientTransactions } from "./ambient-transaction.js";
import { buildEinvoiceRejectionDispatch, type NoticeRecorder } from "./automation-notices.js";
import { einvoiceGuard } from "./einvoice-guard.js";
import { resolveEinvoiceSecret } from "./einvoice-model.js";
import type { EinvoiceRoutesWiring } from "./einvoice-routes.js";
import { EinvoiceService } from "./einvoice-service.js";
import { PostgresEinvoiceStore } from "./einvoice-store.js";

/**
 * What `--einvoicing` builds (ADR-0530, ADR-0531), kept out of `node.ts` so the serving binary's
 * wiring is one call: the store, the service, the send guard and the routes' wiring, sharing one
 * store so the guard, the routes and the job read the same rows.
 *
 * Refuses rather than warns when `EINVOICE_SECRET` is absent or weak, which is the password login's
 * rule: an operator who asked for e-invoicing and got none would find out from a rejected invoice.
 */
export interface EinvoicingWiring {
  readonly service: EinvoiceService;
  readonly store: PostgresEinvoiceStore;
  readonly guard: WriteGuard;
  readonly routes: EinvoiceRoutesWiring;
}

export class EinvoicingRefused extends Error {
  constructor(detail: string) {
    super(`--einvoicing refused: ${detail}`);
    this.name = "EinvoicingRefused";
  }
}

export function buildEinvoicing(input: {
  readonly conn: PgConnection | undefined;
  readonly schemaOpt: { readonly schema?: string };
  readonly settings: Pick<SettingsStore, "get">;
  /** Where a rejection notice is recorded, read when one happens; null records none (it is logged). */
  readonly notices: () => NoticeRecorder | null;
  readonly ambient: AmbientTransactions | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log?: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
}): EinvoicingWiring {
  const log = input.log ?? console;
  if (input.conn === undefined) throw new EinvoicingRefused("a Postgres store is required");
  const secret = resolveEinvoiceSecret(input.env);
  if (!secret.ok) throw new EinvoicingRefused(secret.detail);
  const store = new PostgresEinvoiceStore(input.conn, {
    ...input.schemaOpt,
    onUnreadable: (row) => log.error(`[einvoicing] a stored e-invoice ${row.identity ?? "(unidentified)"} could not be read: ${row.detail}`),
  });
  const service = new EinvoiceService({
    store,
    secret: secret.secret,
    fetch: (url, init) => fetch(url, init),
    onRejected: (doc) => {
      log.warn(`[einvoicing] tenant ${doc.tenantId}: e-invoice ${doc.documentId} for ${doc.sourceId} was rejected by the authority (${doc.messages.length.toString()} message(s))`);
      const recorder = input.notices();
      if (recorder === null) return;
      recorder.record(buildEinvoiceRejectionDispatch(doc.tenantId, doc, new Date().toISOString())).catch((err: unknown) => {
        log.error(`[einvoicing] the rejection notice for ${doc.documentId} could not be recorded: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
  });
  log.info(
    "[einvoicing] on: invoices of a tenant with an active unit are sent only once their e-invoice allows it; " +
      "onboard a unit with 'operate-server einvoice onboard-zatca' (Saudi Arabia), 'register-asp' (UAE) or 'onboard-eta' (Egypt)",
  );
  return {
    service,
    store,
    guard: einvoiceGuard(store, () => input.ambient?.current()),
    routes: { store, service, settings: input.settings },
  };
}
