export const adminPaymentGateway = {
  "adminPaymentGateway.title": "Payment gateway",
  "adminPaymentGateway.subtitle":
    "Payments your card gateway settled, recorded against your invoices",
  "adminPaymentGateway.notServed":
    "The payment gateway sync is not switched on for this deployment. Tell a platform operator.",
  "adminPaymentGateway.loading": "Loading…",
  "adminPaymentGateway.none":
    "No payment gateway is connected to this workspace. A platform operator connects one from the command line.",
  "adminPaymentGateway.provider.stripe": "Stripe",
  "adminPaymentGateway.provider.adyen": "Adyen",
  "adminPaymentGateway.environment.live": "live",
  "adminPaymentGateway.environment.test": "test",
  "adminPaymentGateway.heading": "{provider} ({environment}), key ending {hint}",
  "adminPaymentGateway.disabled": "This connection is switched off.",
  "adminPaymentGateway.syncedThrough": "Charges read up to {when}.",
  "adminPaymentGateway.refundsThrough": "Refunds read up to {when}.",
  "adminPaymentGateway.batchThrough": "Settlement batches read up to number {batch}.",
  "adminPaymentGateway.neverSynced": "Not read yet.",
  "adminPaymentGateway.lastSynced": "Last run {when}.",
  "adminPaymentGateway.lastError": "Last run said: {error}",
  "adminPaymentGateway.resyncIntro":
    "Re-sync reads a window again, for example after you entered an invoice a payment named. A payment already recorded is never recorded twice.",
  "adminPaymentGateway.sinceLabel": "Read again from (date)",
  "adminPaymentGateway.batchLabel": "Read again from settlement batch",
  "adminPaymentGateway.resync": "Re-sync",
  "adminPaymentGateway.working": "Working…",
  "adminPaymentGateway.enqueued": "Re-sync started. The run reads the window shortly.",
  "adminPaymentGateway.enqueuedUnconfirmed":
    "Re-sync started, but the server could not confirm that a job worker will pick the run up. If nothing changes within the hour, ask an administrator.",
  "adminPaymentGateway.notEnqueued": "Re-sync recorded. {reason}",
} as const;
