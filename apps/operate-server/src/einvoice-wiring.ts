import type { PgConnection } from "@crossengin/kernel-pg";
import type { SettingsStore, WriteGuard } from "@crossengin/operate-runtime";

import type { AmbientTransactions } from "./ambient-transaction.js";
import { buildEinvoiceRejectionDispatch, type NoticeRecorder } from "./automation-notices.js";
import { einvoiceGuard } from "./einvoice-guard.js";
import {
  EINVOICE_CERTIFICATE_WARN_DAYS,
  einvoiceCertificateStanding,
  resolveEinvoiceSecret,
} from "./einvoice-model.js";
import type { EinvoiceRoutesWiring } from "./einvoice-routes.js";
import { EinvoiceService } from "./einvoice-service.js";
import { PostgresEinvoiceStore, type EinvoiceStorePort } from "./einvoice-store.js";
import { PostgresReceivedEinvoiceStore } from "./received-einvoice-store.js";
import { PostgresTenantSource } from "./scheduler.js";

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
  /** Whether to survey every tenant's unit certificate at boot (ADR-0539); default true. */
  readonly surveyCertificates?: boolean;
}): EinvoicingWiring {
  const log = input.log ?? console;
  if (input.conn === undefined) throw new EinvoicingRefused("a Postgres store is required");
  const secret = resolveEinvoiceSecret(input.env);
  if (!secret.ok) throw new EinvoicingRefused(secret.detail);
  const store = new PostgresEinvoiceStore(input.conn, {
    ...input.schemaOpt,
    onUnreadable: (row) =>
      log.error(
        `[einvoicing] a stored e-invoice ${row.identity ?? "(unidentified)"} could not be read: ${row.detail}`,
      ),
  });
  const service = new EinvoiceService({
    store,
    secret: secret.secret,
    fetch: (url, init) => fetch(url, init),
    onRejected: (doc) => {
      log.warn(
        `[einvoicing] tenant ${doc.tenantId}: e-invoice ${doc.documentId} for ${doc.sourceId} was rejected by the authority (${doc.messages.length.toString()} message(s))`,
      );
      const recorder = input.notices();
      if (recorder === null) return;
      recorder
        .record(buildEinvoiceRejectionDispatch(doc.tenantId, doc, new Date().toISOString()))
        .catch((err: unknown) => {
          log.error(
            `[einvoicing] the rejection notice for ${doc.documentId} could not be recorded: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    },
  });
  // Said at boot rather than discovered as a refused submission (ADR-0539): a certificate's expiry is
  // known months ahead, and the one thing that cures it needs a fresh OTP from the portal. In the
  // background, so a deployment with many tenants does not wait for it to listen.
  if (input.surveyCertificates !== false) {
    void surveyEinvoiceCertificates({
      // Every tenant not retired: a suspended or archived tenant's unit still expires, and a renewal is
      // easier before a reinstatement than after it.
      tenantIds: () =>
        new PostgresTenantSource(input.conn!, {
          ...input.schemaOpt,
          statuses: ["active", "suspended", "archived", "pending_deletion"],
        }).activeTenantIds(),
      store,
      now: new Date(),
      log,
    });
  }
  log.info(
    "[einvoicing] on: invoices of a tenant with an active unit are sent only once their e-invoice allows it; " +
      "onboard a unit with 'operate-server einvoice onboard-zatca' (Saudi Arabia), 'register-asp' (UAE) or 'onboard-eta' (Egypt)",
  );
  // Supplier e-invoices received (ADR-0577): the original is kept in the bill's own transaction, so the
  // insert runs on the transaction the bill's create opened.
  const received = new PostgresReceivedEinvoiceStore(input.conn, input.schemaOpt);
  return {
    service,
    store,
    guard: einvoiceGuard(store, () => input.ambient?.current()),
    routes: {
      store,
      service,
      settings: input.settings,
      received: {
        store: received,
        settings: input.settings,
        currentTx: () => input.ambient?.current(),
      },
    },
  };
}

/** Most tenants the boot survey reads; a deployment past it is told the survey stopped there. */
export const EINVOICE_CERTIFICATE_SURVEY_CEILING = 5000;

export interface EinvoiceCertificateSurvey {
  readonly examined: number;
  readonly units: number;
  readonly expiring: number;
  readonly expired: number;
  readonly unreadable: number;
  readonly truncated: boolean;
}

/**
 * Reads each tenant's active unit and names every certificate that has expired or expires within
 * {@link EINVOICE_CERTIFICATE_WARN_DAYS} days (ADR-0539). Reports and never refuses: an expiring
 * certificate still signs today, and refusing to boot would take e-invoicing away from every other
 * tenant for one tenant's renewal. A read that fails is counted and named, never read as "no unit".
 */
export async function surveyEinvoiceCertificates(input: {
  readonly tenantIds: () => Promise<readonly string[]>;
  readonly store: Pick<EinvoiceStorePort, "activeUnit">;
  readonly now: Date;
  readonly warnDays?: number;
  readonly log: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
}): Promise<EinvoiceCertificateSurvey | null> {
  const warnDays = input.warnDays ?? EINVOICE_CERTIFICATE_WARN_DAYS;
  let ids: readonly string[];
  try {
    ids = await input.tenantIds();
  } catch (err) {
    input.log.error(
      `[einvoicing] the certificate survey could not list tenants: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  const truncated = ids.length > EINVOICE_CERTIFICATE_SURVEY_CEILING;
  const examined = ids.slice(0, EINVOICE_CERTIFICATE_SURVEY_CEILING);
  let units = 0;
  let expiring = 0;
  let expired = 0;
  let unreadable = 0;
  for (const tenantId of examined) {
    let unit;
    try {
      unit = await input.store.activeUnit(tenantId);
    } catch (err) {
      unreadable += 1;
      input.log.error(
        `[einvoicing] tenant ${tenantId}: the e-invoicing unit could not be read: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    if (unit === null) continue;
    const standing = einvoiceCertificateStanding(unit.certificate, input.now, warnDays);
    if (standing === null) continue;
    units += 1;
    if (standing.state === "expired") {
      expired += 1;
      input.log.warn(
        `[einvoicing] tenant ${tenantId}: unit ${unit.unitId}'s certificate expired ${standing.notAfter}; nothing it signs can be submitted. ` +
          "Renew it: 'operate-server einvoice renew-zatca' with a new OTP from the FATOORA portal",
      );
    } else if (standing.state === "expiring") {
      expiring += 1;
      input.log.warn(
        `[einvoicing] tenant ${tenantId}: unit ${unit.unitId}'s certificate expires ${standing.notAfter}, in ${standing.daysLeft.toString()} day(s). ` +
          "Renew it before then: 'operate-server einvoice renew-zatca' with a new OTP from the FATOORA portal",
      );
    }
  }
  input.log.info(
    `[einvoicing] certificates: ${units.toString()} unit certificate(s) across ${examined.length.toString()} tenant(s); ` +
      `${expired.toString()} expired, ${expiring.toString()} expiring within ${warnDays.toString()} days` +
      (unreadable > 0 ? `, ${unreadable.toString()} tenant(s) unreadable` : "") +
      (truncated
        ? `; stopped at ${EINVOICE_CERTIFICATE_SURVEY_CEILING.toString()} tenants — run 'operate-server einvoice status' per tenant for the rest`
        : ""),
  );
  return { examined: examined.length, units, expiring, expired, unreadable, truncated };
}
