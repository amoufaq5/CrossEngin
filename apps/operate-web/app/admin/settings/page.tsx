"use client";

import { useEffect, useRef, useState } from "react";

import { AccountCodePicker } from "@/components/AccountCodePicker";
import { RefusalNotice } from "@/components/RefusalNotice";
import { ACCOUNT_CODE_FIELDS, buildFinance, unmanagedFinance } from "@/lib/finance-settings";
import { OwnIndustryPack } from "@/components/OwnIndustryPack";
import { getSettings, putSettings } from "@/lib/api";
import { tr, trn } from "@/lib/i18n";

interface NumberingRow {
  readonly key: string;
  readonly label: string;
  format: string;
  start: string;
  resetPeriod: string;
}

const KNOWN_SEQUENCES: ReadonlyArray<{ key: string; label: string; sample: string }> = [
  { key: "erp.invoice", label: tr("adminSettings.invoices"), sample: "INV-{YYYY}-{SEQ:5}" },
  { key: "erp.bill", label: tr("adminSettings.vendorBills"), sample: "BILL-{YYYY}-{SEQ:5}" },
  { key: "erp.payment", label: tr("adminSettings.payments"), sample: "PAY-{YYYY}-{SEQ:5}" },
  {
    key: "erp.purchase_order",
    label: tr("adminSettings.purchaseOrders"),
    sample: "PO-{YYYY}-{SEQ:5}",
  },
  {
    key: "erp.journal_entry",
    label: tr("adminSettings.journalEntries"),
    sample: "JE-{YYYY}-{SEQ:5}",
  },
  { key: "erp.expense", label: tr("adminSettings.expenses"), sample: "EXP-{YYYY}-{SEQ:5}" },
  {
    key: "erp.goods_receipt",
    label: tr("adminSettings.goodsReceipts"),
    sample: "GRN-{YYYY}-{SEQ:5}",
  },
  { key: "erp.tax_return", label: tr("adminSettings.taxReturns"), sample: "TAX-{YYYY}-{SEQ:5}" },
];

const RESET_PERIODS = ["", "never", "yearly", "monthly", "daily"];
const DATE_FORMATS = ["", "YYYY-MM-DD", "DD/MM/YYYY", "MM/DD/YYYY", "DD.MM.YYYY"];
const NUMBER_FORMATS = ["", "1,234.56", "1.234,56", "1 234,56", "1234.56"];
const ACCOUNTING_STANDARDS = ["", "ifrs", "us_gaap", "local_gaap"];
const ROUNDING_MODES = ["", "half_up", "half_even", "down", "up"];

/** The label a person reads for a stored settings code; an unknown code is shown as stored. */
const SETTINGS_CODE_LABELS: Readonly<Record<string, () => string>> = {
  ifrs: () => tr("adminSettings.standardIfrs"),
  us_gaap: () => tr("adminSettings.standardUsGaap"),
  local_gaap: () => tr("adminSettings.standardLocalGaap"),
  half_up: () => tr("adminSettings.roundingHalfUp"),
  half_even: () => tr("adminSettings.roundingHalfEven"),
  down: () => tr("adminSettings.roundingDown"),
  up: () => tr("adminSettings.roundingUp"),
};
function settingsCodeLabel(code: string): string {
  if (code === "") return tr("adminSettings.defaultWord");
  return SETTINGS_CODE_LABELS[code]?.() ?? code;
}
// "" leaves the setting unset, which the server reads as manual_journal.
const TAX_REMITTANCE_POSTING_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  // Unset reads as manual journal. Only a new workspace's approval fills it (ADR-0467); the console's
  // starter-chart run on an existing workspace leaves it unset.
  { value: "", label: tr("adminSettings.unsetManualJournal") },
  { value: "manual_journal", label: tr("adminSettings.manualJournal") },
  { value: "on_mark_paid", label: tr("adminSettings.postMarkPaid") },
];
const MONTHS = [
  tr("adminSettings.january"),
  tr("adminSettings.february"),
  tr("adminSettings.march"),
  tr("adminSettings.april"),
  tr("adminSettings.may"),
  tr("adminSettings.june"),
  tr("adminSettings.july"),
  tr("adminSettings.august"),
  tr("adminSettings.september"),
  tr("adminSettings.october"),
  tr("adminSettings.november"),
  tr("adminSettings.december"),
];
// The seller details an e-invoice states (ADR-0530, ADR-0531); the server validates each on save.
const EINVOICING_FIELDS: ReadonlyArray<{ key: string; label: string; hint?: string }> = [
  {
    key: "sellerName",
    label: tr("adminSettings.einvSellerName"),
    hint: tr("adminSettings.einvSellerNameHint"),
  },
  { key: "vatNumber", label: tr("adminSettings.einvVatNumber") },
  { key: "registrationScheme", label: tr("adminSettings.einvRegistrationScheme") },
  { key: "registrationId", label: tr("adminSettings.einvRegistrationId") },
  { key: "tradeLicence", label: tr("adminSettings.einvTradeLicence") },
  { key: "tradeLicenceAuthority", label: tr("adminSettings.einvTradeLicenceAuthority") },
  { key: "street", label: tr("adminSettings.einvStreet") },
  { key: "buildingNumber", label: tr("adminSettings.einvBuildingNumber") },
  { key: "district", label: tr("adminSettings.einvDistrict") },
  { key: "city", label: tr("adminSettings.einvCity") },
  { key: "postalCode", label: tr("adminSettings.einvPostalCode") },
  { key: "emirate", label: tr("adminSettings.einvEmirate") },
  { key: "iban", label: tr("adminSettings.einvIban") },
];
// The issuer details an Egyptian ETA e-document states (ADR-0545), kept under `einvoicing.eta`.
const ETA_ISSUER_FIELDS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "registrationNumber", label: tr("adminSettings.etaRegistrationNumber") },
  { key: "activityCode", label: tr("adminSettings.etaActivityCode") },
  { key: "branchId", label: tr("adminSettings.etaBranchId") },
  { key: "governorate", label: tr("adminSettings.etaGovernorate") },
  { key: "regionCity", label: tr("adminSettings.etaRegionCity") },
  { key: "street", label: tr("adminSettings.etaStreet") },
  { key: "buildingNumber", label: tr("adminSettings.etaBuildingNumber") },
  { key: "postalCode", label: tr("adminSettings.etaPostalCode") },
  { key: "floor", label: tr("adminSettings.etaFloor") },
  { key: "room", label: tr("adminSettings.etaRoom") },
];
const WEEKDAYS = [
  tr("adminSettings.sunday"),
  tr("adminSettings.monday"),
  tr("adminSettings.tuesday"),
  tr("adminSettings.wednesday"),
  tr("adminSettings.thursday"),
  tr("adminSettings.friday"),
  tr("adminSettings.saturday"),
];

type Company = Record<string, string>;
type StrMap = Record<string, string>;

const COMPANY_FIELDS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "name", label: tr("adminSettings.companyName") },
  { key: "legalName", label: tr("adminSettings.legalName") },
  { key: "taxId", label: tr("adminSettings.taxId") },
  { key: "email", label: tr("adminSettings.billingEmail") },
  { key: "phone", label: tr("common.phone") },
  { key: "addressLine1", label: tr("adminSettings.address") },
  { key: "city", label: tr("adminSettings.city") },
  { key: "country", label: tr("adminSettings.countryIso2") },
];

interface FeatureRow {
  key: string;
  enabled: boolean;
}

interface JurisdictionRow {
  jurisdiction: string;
  code: string;
}

// i18n-exempt: the sequence tokens are literal syntax the server reads, shown as code
const SEQUENCE_TOKENS = ["{SEQ:6}", "{YYYY}", "{YY}", "{MM}", "{DD}"] as const;

export default function SettingsPage() {
  const [company, setCompany] = useState<Company>({});
  const [defaults, setDefaults] = useState<StrMap>({});
  const [finance, setFinance] = useState<StrMap>({});
  const [einvoicing, setEinvoicing] = useState<StrMap>({});
  const [etaIssuer, setEtaIssuer] = useState<StrMap>({});
  const [jurisdictions, setJurisdictions] = useState<JurisdictionRow[]>([]);
  const [features, setFeatures] = useState<FeatureRow[]>([]);
  const [newFeature, setNewFeature] = useState("");
  const [rows, setRows] = useState<NumberingRow[]>([]);
  // `err` is the caught refusal, explained by the catalog rather than printed raw (ADR-0495).
  const [status, setStatus] = useState<{
    kind: "idle" | "saving" | "ok" | "error";
    msg?: string;
    err?: unknown;
    op?: string;
  }>({
    kind: "idle",
  });
  const [loading, setLoading] = useState(true);
  // The settings document as loaded. PUT /v1/admin/settings replaces the whole document, and this
  // form edits only part of it, so a save starts from what was loaded: sections and finance keys
  // the form does not show (notifications, audit sampling, and any finance key outside
  // `lib/finance-settings.ts`) are carried through unchanged instead of being erased by the save.
  const loadedRef = useRef<Record<string, unknown>>({});
  // The revision the document above was served at (ADR-0546). The save sends it, so a document that
  // moved after the load — another administrator's save, or the starter chart filling the finance
  // account codes — is refused with 412 and nothing is written, instead of being erased by a
  // replacement built from what this page read.
  const etagRef = useRef<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const loaded = await getSettings();
        const raw = loaded.settings;
        loadedRef.current = raw !== null && typeof raw === "object" ? raw : {};
        etagRef.current = loaded.etag;
        const s = raw as {
          company?: Company;
          defaults?: Record<string, unknown>;
          finance?: Record<string, unknown>;
          einvoicing?: Record<string, unknown>;
          features?: Record<string, boolean>;
          numbering?: Record<string, { format?: string; start?: number; resetPeriod?: string }>;
        };
        setCompany(s.company ?? {});
        setDefaults(toStrMap(s.defaults));
        setFinance(toStrMap(s.finance));
        // `eta` is a nested object (ADR-0545): edited as its own fields, never flattened to a string.
        const { eta, ...flatEinvoicing } = s.einvoicing ?? {};
        setEinvoicing(toStrMap(flatEinvoicing));
        setEtaIssuer(
          toStrMap(
            eta !== null && typeof eta === "object" ? (eta as Record<string, unknown>) : undefined,
          ),
        );
        const jmap = (s.finance?.["taxAccountsByJurisdiction"] ?? {}) as Record<string, unknown>;
        setJurisdictions(
          Object.entries(jmap)
            .filter(([, v]) => typeof v === "string")
            .map(([jurisdiction, v]) => ({ jurisdiction, code: String(v) })),
        );
        setFeatures(Object.entries(s.features ?? {}).map(([key, enabled]) => ({ key, enabled })));
        const numbering = s.numbering ?? {};
        setRows(
          KNOWN_SEQUENCES.map((seq) => ({
            key: seq.key,
            label: seq.label,
            format: numbering[seq.key]?.format ?? "",
            start: numbering[seq.key]?.start !== undefined ? String(numbering[seq.key]?.start) : "",
            resetPeriod: numbering[seq.key]?.resetPeriod ?? "",
          })),
        );
      } catch (err) {
        setStatus({
          kind: "error",
          msg: String(err instanceof Error ? err.message : err),
          err,
          op: "GET /v1/admin/settings",
        });
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  function updateRow(key: string, patch: Partial<NumberingRow>): void {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  function addFeature(): void {
    const key = newFeature.trim().toLowerCase().replace(/\s+/g, "_");
    if (key === "" || features.some((f) => f.key === key)) return;
    setFeatures((prev) => [...prev, { key, enabled: true }]);
    setNewFeature("");
  }

  async function save(): Promise<void> {
    setStatus({ kind: "saving" });
    try {
      const payload: Record<string, unknown> = { ...loadedRef.current };
      for (const k of FORM_SECTIONS) delete payload[k];

      const cleanCompany: Company = {};
      for (const [k, v] of Object.entries(company)) if (v.trim() !== "") cleanCompany[k] = v.trim();
      if (Object.keys(cleanCompany).length > 0) payload["company"] = cleanCompany;

      const d = buildDefaults(defaults);
      if (Object.keys(d).length > 0) payload["defaults"] = d;

      const fin = { ...unmanagedFinance(loadedRef.current["finance"]), ...buildFinance(finance) };
      const jmap = jurisdictionRowsToMap(jurisdictions);
      if (Object.keys(jmap).length > 0) fin["taxAccountsByJurisdiction"] = jmap;
      if (Object.keys(fin).length > 0) payload["finance"] = fin;

      const einvPayload: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(einvoicing))
        if (v.trim() !== "") einvPayload[k] = v.trim();
      const eta: StrMap = {};
      for (const [k, v] of Object.entries(etaIssuer)) if (v.trim() !== "") eta[k] = v.trim();
      if (Object.keys(eta).length > 0) einvPayload["eta"] = eta;
      if (Object.keys(einvPayload).length > 0) payload["einvoicing"] = einvPayload;

      if (features.length > 0) {
        const map: Record<string, boolean> = {};
        for (const f of features) map[f.key] = f.enabled;
        payload["features"] = map;
      }

      // A numbering override for a sequence this form does not list (a sales order's, a pharma
      // recall's — set through the API) is carried through unchanged, as `unmanagedFinance` does for
      // finance keys; before ADR-0546 a save erased every one of them.
      const numbering: Record<string, { format?: string; start?: number; resetPeriod?: string }> = {
        ...unlistedNumbering(loadedRef.current["numbering"]),
      };
      for (const r of rows) {
        const entry: { format?: string; start?: number; resetPeriod?: string } = {};
        if (r.format.trim() !== "") entry.format = r.format.trim();
        if (r.start.trim() !== "" && Number.isFinite(Number(r.start)))
          entry.start = Number(r.start);
        if (r.resetPeriod !== "") entry.resetPeriod = r.resetPeriod;
        if (Object.keys(entry).length > 0) numbering[r.key] = entry;
      }
      if (Object.keys(numbering).length > 0) payload["numbering"] = numbering;

      const saved = await putSettings(payload, etagRef.current);
      // The next save is conditional on what this one wrote, not on the first load — otherwise a
      // second save from this page would be refused as a change made by someone else.
      loadedRef.current = saved.settings;
      etagRef.current = saved.etag;
      setStatus({ kind: "ok", msg: tr("adminSettings.settingsSaved") });
    } catch (err) {
      setStatus({
        kind: "error",
        msg: String(err instanceof Error ? err.message : err),
        err,
        op: "PUT /v1/admin/settings",
      });
    }
  }

  return (
    <div className="mx-auto max-w-4xl px-8 py-8">
      <header className="mb-6">
        <h1 className="text-2xl font-bold text-ink">{tr("adminSettings.adminSettings")}</h1>
        <p className="mt-1 text-sm text-ink-muted">
          {tr("adminSettings.companyProfileRegionalDefaultsFinance")}
        </p>
        <OwnIndustryPack />
      </header>

      {loading ? (
        <div className="text-sm text-ink-muted">{tr("common.loading")}</div>
      ) : (
        <div className="space-y-8">
          <Section title={tr("adminSettings.companyProfile")}>
            <div className="grid grid-cols-2 gap-4">
              {COMPANY_FIELDS.map((f) => (
                <Text
                  label={f.label}
                  value={company[f.key] ?? ""}
                  onChange={(v) => setCompany((c) => ({ ...c, [f.key]: v }))}
                  key={f.key}
                />
              ))}
            </div>
          </Section>

          <Section title={tr("adminSettings.regionalOperationalDefaults")}>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
              <Text
                label={tr("adminSettings.defaultCurrencyIso3")}
                value={defaults.currency ?? ""}
                maxLength={3}
                uppercase
                onChange={(v) => setD(setDefaults, "currency", v)}
              />
              <Text
                label={tr("adminSettings.localeEGEnUs")}
                value={defaults.locale ?? ""}
                onChange={(v) => setD(setDefaults, "locale", v)}
              />
              <Text
                label={tr("adminSettings.timezoneIana")}
                value={defaults.timezone ?? ""}
                onChange={(v) => setD(setDefaults, "timezone", v)}
              />
              <Select
                label={tr("adminSettings.fiscalYearStarts")}
                value={defaults.fiscalYearStartMonth ?? ""}
                onChange={(v) => setD(setDefaults, "fiscalYearStartMonth", v)}
                options={[
                  { value: "", label: tr("adminSettings.defaultJanuary") },
                  ...MONTHS.map((m, i) => ({ value: String(i + 1), label: m })),
                ]}
              />
              <Select
                label={tr("adminSettings.dateFormat")}
                value={defaults.dateFormat ?? ""}
                onChange={(v) => setD(setDefaults, "dateFormat", v)}
                options={DATE_FORMATS.map((f) => ({
                  value: f,
                  label: f === "" ? tr("adminSettings.defaultWord") : f,
                }))}
              />
              <Select
                label={tr("adminSettings.numberFormat")}
                value={defaults.numberFormat ?? ""}
                onChange={(v) => setD(setDefaults, "numberFormat", v)}
                options={NUMBER_FORMATS.map((f) => ({
                  value: f,
                  label: f === "" ? tr("adminSettings.defaultWord") : f,
                }))}
              />
              <Select
                label={tr("adminSettings.weekStarts")}
                value={defaults.weekStartDay ?? ""}
                onChange={(v) => setD(setDefaults, "weekStartDay", v)}
                options={[
                  { value: "", label: tr("adminSettings.defaultSunday") },
                  ...WEEKDAYS.map((d, i) => ({ value: String(i), label: d })),
                ]}
              />
            </div>
          </Section>

          <Section title={tr("adminSettings.financeTax")}>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
              <Select
                label={tr("adminSettings.accountingStandard")}
                value={finance.accountingStandard ?? ""}
                onChange={(v) => setD(setFinance, "accountingStandard", v)}
                options={ACCOUNTING_STANDARDS.map((a) => ({
                  value: a,
                  label: settingsCodeLabel(a),
                }))}
              />
              <Select
                label={tr("adminSettings.roundingMode")}
                value={finance.rounding ?? ""}
                onChange={(v) => setD(setFinance, "rounding", v)}
                options={ROUNDING_MODES.map((r) => ({ value: r, label: settingsCodeLabel(r) }))}
              />
              <Text
                label={tr("adminSettings.defaultTaxJurisdiction")}
                value={finance.defaultTaxJurisdiction ?? ""}
                onChange={(v) => setD(setFinance, "defaultTaxJurisdiction", v)}
              />
              <Text
                label={tr("common.paymentTermsDays")}
                value={finance.defaultPaymentTermsDays ?? ""}
                onChange={(v) => setD(setFinance, "defaultPaymentTermsDays", v)}
              />
              <Text
                label={tr("adminSettings.bankSpreadWindowDays1")}
                value={finance.bankSpreadWindowDays ?? ""}
                onChange={(v) => setD(setFinance, "bankSpreadWindowDays", v)}
              />
              <Toggle
                label={tr("adminSettings.multiCurrencyEnabled")}
                checked={finance.multiCurrencyEnabled === "true"}
                onChange={(b) => setD(setFinance, "multiCurrencyEnabled", b ? "true" : "")}
              />
              <Toggle
                label={tr("adminSettings.pricesIncludeTax")}
                checked={finance.pricesIncludeTax === "true"}
                onChange={(b) => setD(setFinance, "pricesIncludeTax", b ? "true" : "")}
              />
              {ACCOUNT_CODE_FIELDS.map((f) => (
                <AccountCodePicker
                  key={f.key}
                  label={f.label}
                  value={finance[f.key] ?? ""}
                  onChange={(v) => setD(setFinance, f.key, v)}
                />
              ))}
              <Select
                label={tr("adminSettings.taxReturnRemittance")}
                value={finance.taxRemittancePosting ?? ""}
                onChange={(v) => setD(setFinance, "taxRemittancePosting", v)}
                options={TAX_REMITTANCE_POSTING_OPTIONS}
              />
            </div>
            <p className="mt-3 text-xs text-ink-faint">
              {tr("adminSettings.bankSpreadWindowHowMany")}
            </p>
            <p className="mt-3 text-xs text-ink-faint">
              {tr("adminSettings.taxReturnRemittancePostMark")}
            </p>
            <p className="mt-3 text-xs text-ink-faint">
              {tr("adminSettings.accountCodesMapYourChart")}
            </p>

            <div className="mt-5 border-t border-line pt-4">
              <div className="mb-1 flex items-center gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-faint">
                  {tr("adminSettings.taxAccountsJurisdiction")}
                </h3>
                <button
                  onClick={() =>
                    setJurisdictions((prev) => [...prev, { jurisdiction: "", code: "" }])
                  }
                  className="ms-auto rounded-lg border border-line px-2.5 py-1 text-xs font-medium text-ink-muted hover:bg-surface-soft"
                >
                  {tr("adminSettings.add")}
                </button>
              </div>
              <p className="mb-3 text-xs text-ink-faint">{tr("adminSettings.taxCodeSTaxLine")}</p>
              {jurisdictions.length === 0 ? (
                <p className="text-xs text-ink-faint">
                  {tr("adminSettings.noPerJurisdictionAccountsAdd")}
                </p>
              ) : (
                <div className="space-y-2">
                  {jurisdictions.map((row, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <input
                        value={row.jurisdiction}
                        placeholder={tr("adminSettings.jurisdictionEGUk")}
                        onChange={(e) =>
                          setJurisdictions((prev) =>
                            prev.map((r, j) =>
                              j === i ? { ...r, jurisdiction: e.target.value } : r,
                            ),
                          )
                        }
                        className="w-1/2 rounded-lg border border-line px-3 py-2 text-sm outline-none focus:border-brand"
                      />
                      <div className="w-1/2">
                        <AccountCodePicker
                          label=""
                          value={row.code}
                          onChange={(v) =>
                            setJurisdictions((prev) =>
                              prev.map((r, j) => (j === i ? { ...r, code: v } : r)),
                            )
                          }
                        />
                      </div>
                      <button
                        onClick={() => setJurisdictions((prev) => prev.filter((_, j) => j !== i))}
                        className="text-xs font-medium text-brand-600 hover:text-brand-700"
                      >
                        {tr("common.remove")}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Section>

          <Section title={tr("adminSettings.einvoicing")}>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
              {EINVOICING_FIELDS.map((f) => (
                <Text
                  label={f.label}
                  value={einvoicing[f.key] ?? ""}
                  onChange={(v) => setD(setEinvoicing, f.key, v)}
                  key={f.key}
                />
              ))}
            </div>
            <p className="mt-3 text-xs text-ink-faint">
              {tr("adminSettings.einvoicingSellerExplainer")}
            </p>
            <h3 className="mb-2 mt-5 text-xs font-semibold text-ink">
              {tr("adminSettings.etaIssuer")}
            </h3>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
              {ETA_ISSUER_FIELDS.map((f) => (
                <Text
                  label={f.label}
                  value={etaIssuer[f.key] ?? ""}
                  onChange={(v) => setD(setEtaIssuer, f.key, v)}
                  key={f.key}
                />
              ))}
            </div>
            <p className="mt-3 text-xs text-ink-faint">{tr("adminSettings.etaIssuerExplainer")}</p>
          </Section>

          <Section title={tr("adminSettings.featureToggles")}>
            {features.length === 0 && (
              <p className="mb-3 text-xs text-ink-faint">
                {tr("adminSettings.noFeatureFlagsSetAdd")}
              </p>
            )}
            <div className="space-y-2">
              {features.map((f) => (
                <div
                  key={f.key}
                  className="flex items-center gap-3 rounded-lg border border-line px-3 py-2"
                >
                  <code className="text-sm text-ink">{f.key}</code>
                  <div className="ms-auto flex items-center gap-3">
                    <Toggle
                      label=""
                      checked={f.enabled}
                      onChange={(b) =>
                        setFeatures((prev) =>
                          prev.map((x) => (x.key === f.key ? { ...x, enabled: b } : x)),
                        )
                      }
                    />
                    <button
                      onClick={() => setFeatures((prev) => prev.filter((x) => x.key !== f.key))}
                      className="text-xs font-medium text-brand-600 hover:text-brand-700"
                    >
                      {tr("common.remove")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-3 flex gap-2">
              <input
                className="w-64 rounded-lg border border-line px-3 py-1.5 text-sm outline-none focus:border-brand"
                placeholder={tr("adminSettings.featureIdEGBeta")}
                value={newFeature}
                onChange={(e) => setNewFeature(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && addFeature()}
              />
              <button
                onClick={addFeature}
                className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-surface-soft"
              >
                {tr("adminSettings.addFeature")}
              </button>
            </div>
          </Section>

          <Section title={tr("adminSettings.documentNumbering")}>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-start text-xs uppercase tracking-wide text-ink-faint">
                  <th className="pb-2 pe-3 font-medium">{tr("common.document")}</th>
                  <th className="pb-2 pe-3 font-medium">{tr("adminSettings.format")}</th>
                  <th className="pb-2 pe-3 font-medium">{tr("adminSettings.start")}</th>
                  <th className="pb-2 font-medium">{tr("common.reset")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const seq = KNOWN_SEQUENCES.find((s) => s.key === r.key);
                  return (
                    <tr key={r.key} className="border-t border-line">
                      <td className="py-2 pe-3 font-medium text-ink">{r.label}</td>
                      <td className="py-2 pe-3">
                        <input
                          className="w-44 rounded-lg border border-line px-2 py-1.5 font-mono text-xs outline-none focus:border-brand"
                          placeholder={seq?.sample}
                          value={r.format}
                          onChange={(e) => updateRow(r.key, { format: e.target.value })}
                        />
                      </td>
                      <td className="py-2 pe-3">
                        <input
                          className="w-20 rounded-lg border border-line px-2 py-1.5 text-xs outline-none focus:border-brand"
                          placeholder="1"
                          value={r.start}
                          onChange={(e) => updateRow(r.key, { start: e.target.value })}
                        />
                      </td>
                      <td className="py-2">
                        <select
                          className="rounded-lg border border-line px-2 py-1.5 text-xs outline-none focus:border-brand"
                          value={r.resetPeriod}
                          onChange={(e) => updateRow(r.key, { resetPeriod: e.target.value })}
                        >
                          {RESET_PERIODS.map((p) => (
                            <option key={p} value={p}>
                              {p === "" ? tr("adminSettings.defaultWord") : p}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="mt-3 text-xs text-ink-faint">
              {trn("adminSettings.numberingTokensBlankKeepsManifest", {
                code: <code className="rounded bg-surface-soft px-1">{SEQUENCE_TOKENS[0]}</code>,
                code2: <code className="rounded bg-surface-soft px-1">{SEQUENCE_TOKENS[1]}</code>,
                code3: <code className="rounded bg-surface-soft px-1">{SEQUENCE_TOKENS[2]}</code>,
                code4: <code className="rounded bg-surface-soft px-1">{SEQUENCE_TOKENS[3]}</code>,
                code5: <code className="rounded bg-surface-soft px-1">{SEQUENCE_TOKENS[4]}</code>,
              })}
            </p>
          </Section>

          <div className="flex items-center gap-4">
            <button
              onClick={() => void save()}
              disabled={status.kind === "saving"}
              className="rounded-lg bg-brand px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:opacity-60"
            >
              {status.kind === "saving"
                ? tr("adminSettings.saving")
                : tr("adminSettings.saveSettings")}
            </button>
            {status.kind === "ok" && (
              <span className="text-sm font-medium text-green-600">{status.msg}</span>
            )}
            {status.kind === "error" && (
              <div className="text-sm font-medium text-brand-600">
                {status.err !== undefined ? (
                  <RefusalNotice error={status.err} operation={status.op} />
                ) : (
                  status.msg
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ---- helpers -----------------------------------------------------------------

function toStrMap(obj: Record<string, unknown> | undefined): StrMap {
  const out: StrMap = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    out[k] =
      typeof v === "boolean" ? (v ? "true" : "") : v === null || v === undefined ? "" : String(v);
  }
  return out;
}

function setD(
  setter: React.Dispatch<React.SetStateAction<StrMap>>,
  key: string,
  value: string,
): void {
  setter((prev) => ({ ...prev, [key]: value }));
}

function buildDefaults(d: StrMap): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (d.currency?.trim()) out.currency = d.currency.trim().toUpperCase();
  if (d.locale?.trim()) out.locale = d.locale.trim();
  if (d.timezone?.trim()) out.timezone = d.timezone.trim();
  if (d.fiscalYearStartMonth) out.fiscalYearStartMonth = Number(d.fiscalYearStartMonth);
  if (d.dateFormat) out.dateFormat = d.dateFormat;
  if (d.numberFormat) out.numberFormat = d.numberFormat;
  if (d.weekStartDay !== undefined && d.weekStartDay !== "")
    out.weekStartDay = Number(d.weekStartDay);
  return out;
}

/** The loaded numbering overrides for sequences `KNOWN_SEQUENCES` does not list. */
function unlistedNumbering(
  loaded: unknown,
): Record<string, { format?: string; start?: number; resetPeriod?: string }> {
  if (loaded === null || typeof loaded !== "object") return {};
  const listed = new Set(KNOWN_SEQUENCES.map((seq) => seq.key));
  const out: Record<string, { format?: string; start?: number; resetPeriod?: string }> = {};
  for (const [k, v] of Object.entries(loaded as Record<string, unknown>)) {
    if (!listed.has(k) && v !== null && typeof v === "object")
      out[k] = v as { format?: string; start?: number; resetPeriod?: string };
  }
  return out;
}

/** Sections this form owns outright: what it shows is what is saved, so clearing a field removes it. */
const FORM_SECTIONS = [
  "company",
  "defaults",
  "finance",
  "einvoicing",
  "features",
  "numbering",
] as const;

/** {jurisdiction, code} rows ⇄ the taxAccountsByJurisdiction record. */
function jurisdictionRowsToMap(rows: readonly JurisdictionRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const j = r.jurisdiction.trim();
    const c = r.code.trim();
    if (j !== "" && c !== "") out[j] = c;
  }
  return out;
}

// ---- presentational ----------------------------------------------------------

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-white p-6">
      <h2 className="mb-4 text-sm font-semibold uppercase tracking-wide text-ink-faint">{title}</h2>
      {children}
    </section>
  );
}

function Text({
  label,
  value,
  onChange,
  maxLength,
  uppercase,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  maxLength?: number;
  uppercase?: boolean;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-ink-muted">{label}</span>
      <input
        className={`w-full rounded-lg border border-line px-3 py-2 text-sm outline-none focus:border-brand ${uppercase ? "uppercase" : ""}`}
        value={value}
        maxLength={maxLength}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

function Select({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: ReadonlyArray<{ value: string; label: string }>;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-ink-muted">{label}</span>
      <select
        className="w-full rounded-lg border border-line px-3 py-2 text-sm outline-none focus:border-brand"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (b: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 accent-brand"
      />
      {label && <span className="text-sm text-ink-muted">{label}</span>}
    </label>
  );
}
