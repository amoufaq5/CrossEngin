"use client";

// Converting a qualified lead (ADR-0565): a customer account (new or existing), a contact and an
// opportunity, created and linked in one transaction by `POST /v1/crm/leads/{id}/convert`, as the
// person. Shown on a lead's record page while the lead is qualified.

import Link from "next/link";
import { useState } from "react";

import { ReferencePicker } from "@/components/ReferencePicker";
import { RefusalNotice } from "@/components/RefusalNotice";
import { convertLead, type ConvertLeadResult } from "@/lib/crm";
import { tr } from "@/lib/i18n";
import { invalidateReferenceCache } from "@/lib/reference-cache";
import { slugForEntityName, useSchema } from "@/lib/schema";

export function ConvertLeadPanel({
  leadId,
  initiallyOpen,
  onConverted,
}: {
  readonly leadId: string;
  readonly initiallyOpen: boolean;
  readonly onConverted: () => void;
}) {
  const { schema } = useSchema();
  const [open, setOpen] = useState(initiallyOpen);
  const [existing, setExisting] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [withContact, setWithContact] = useState(true);
  const [withOpportunity, setWithOpportunity] = useState(true);
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("");
  const [closeDate, setCloseDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [result, setResult] = useState<ConvertLeadResult | null>(null);

  async function convert(): Promise<void> {
    setBusy(true);
    setFailure(null);
    try {
      const opportunity: Record<string, unknown> = {};
      if (amount.trim() !== "") opportunity["amount"] = amount.trim();
      if (currency.trim() !== "") opportunity["currency"] = currency.trim().toUpperCase();
      if (closeDate !== "") opportunity["expected_close_date"] = closeDate;
      const res = await convertLead(leadId, {
        ...(existing && accountId !== "" ? { accountId } : {}),
        ...(withContact ? {} : { contact: null }),
        opportunity: withOpportunity ? opportunity : null,
      });
      setResult(res);
      for (const slug of [
        slugForEntityName(schema, "Lead"),
        slugForEntityName(schema, "Account"),
        slugForEntityName(schema, "Contact"),
        slugForEntityName(schema, "Opportunity"),
      ]) {
        if (slug !== undefined) invalidateReferenceCache(slug);
      }
      onConverted();
    } catch (e) {
      setFailure(e);
    } finally {
      setBusy(false);
    }
  }

  if (result !== null) {
    return (
      <section className="mb-5 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
        <p className="font-medium">{tr("crm.converted")}</p>
        <ul className="mt-2 flex flex-wrap gap-4">
          {result.account !== null && slugForEntityName(schema, "Account") !== undefined && (
            <li>
              <Link
                href={`/e/${slugForEntityName(schema, "Account")!}/${encodeURIComponent(result.account.id)}`}
                className="underline"
              >
                {tr("crm.openAccount")}
              </Link>
            </li>
          )}
          {result.contact !== null && slugForEntityName(schema, "Contact") !== undefined && (
            <li>
              <Link
                href={`/e/${slugForEntityName(schema, "Contact")!}/${encodeURIComponent(result.contact.id)}`}
                className="underline"
              >
                {tr("crm.openContact")}
              </Link>
            </li>
          )}
          {result.opportunity !== null &&
            slugForEntityName(schema, "Opportunity") !== undefined && (
              <li>
                <Link
                  href={`/e/${slugForEntityName(schema, "Opportunity")!}/${encodeURIComponent(result.opportunity.id)}`}
                  className="underline"
                >
                  {tr("crm.openOpportunity")}
                </Link>
              </li>
            )}
        </ul>
      </section>
    );
  }

  if (!open) {
    return (
      <div className="mb-5">
        <button
          onClick={() => setOpen(true)}
          className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-600"
        >
          {tr("crm.convertLead")}
        </button>
      </div>
    );
  }

  return (
    <section
      className="mb-5 rounded-xl border border-line bg-white p-4 md:p-6"
      aria-label={tr("crm.convertLead")}
    >
      <h2 className="mb-1 text-sm font-semibold text-ink">{tr("crm.convertLead")}</h2>
      <p className="mb-3 text-xs text-ink-muted">{tr("crm.convertExplain")}</p>
      <fieldset className="mb-3 space-y-1 text-sm">
        <label className="flex items-center gap-2">
          <input type="radio" checked={!existing} onChange={() => setExisting(false)} />
          {tr("crm.newAccount")}
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" checked={existing} onChange={() => setExisting(true)} />
          {tr("crm.existingAccount")}
        </label>
        {existing && (
          <div className="ms-6 max-w-md">
            <ReferencePicker
              target="Account"
              value={accountId}
              onChange={setAccountId}
              schema={schema}
              required
            />
          </div>
        )}
      </fieldset>
      <label className="mb-2 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={withContact}
          onChange={(e) => setWithContact(e.target.checked)}
        />
        {tr("crm.createContact")}
      </label>
      <label className="mb-2 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={withOpportunity}
          onChange={(e) => setWithOpportunity(e.target.checked)}
        />
        {tr("crm.createOpportunity")}
      </label>
      {withOpportunity && (
        <div className="mb-3 grid max-w-xl grid-cols-1 gap-2 md:grid-cols-3">
          <label className="text-xs text-ink-muted">
            {tr("crm.amount")}
            <input
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              inputMode="decimal"
              className="mt-1 block w-full rounded border border-line px-2 py-1 text-sm"
            />
          </label>
          <label className="text-xs text-ink-muted">
            {tr("crm.currency")}
            <input
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              maxLength={3}
              className="mt-1 block w-full rounded border border-line px-2 py-1 text-sm uppercase"
            />
          </label>
          <label className="text-xs text-ink-muted">
            {tr("crm.expectedClose")}
            <input
              type="date"
              value={closeDate}
              onChange={(e) => setCloseDate(e.target.value)}
              className="mt-1 block w-full rounded border border-line px-2 py-1 text-sm"
            />
          </label>
        </div>
      )}
      {failure !== null && (
        <div className="mb-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          <RefusalNotice error={failure} operation={`POST /v1/crm/leads/${leadId}/convert`} />
        </div>
      )}
      <div className="flex gap-2">
        <button
          onClick={() => void convert()}
          disabled={busy || (existing && accountId === "")}
          className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-60"
        >
          {busy ? tr("crm.converting") : tr("crm.convert")}
        </button>
        <button
          onClick={() => setOpen(false)}
          className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-surface-soft"
        >
          {tr("common.cancel")}
        </button>
      </div>
    </section>
  );
}
