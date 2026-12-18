# ADR-0538: Issued e-invoices survive an Article 17 erasure, and the signing key does not

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0330 (statutory retention), ADR-0400 / ADR-0401 (the `DELETE` fence is the retention set), ADR-0458 (the deletion role's grants), ADR-0530 (ZATCA e-invoicing), ADR-0531 (UAE e-invoicing), ADR-0539 (CSID renewal and debit notes) |

## Context

ADR-0530 and ADR-0531 added two tenant-scoped tables: `meta.einvoice_units` (one e-invoicing unit per
registration — for Saudi Arabia the EGS unit with its sealed ECDSA private key, its sealed compliance
and production CSID tokens and its public certificate; for the UAE the sealed ASP credential) and
`meta.einvoice_documents` (every e-invoice issued: the signed XML that was submitted, ZATCA's cleared
XML, the QR, the chain link, the status and the authority's messages).

Neither was in either retention set, so the Article 17 shared-table erasure **emptied both**. The test
that counted them said so in as many words — *"`meta.einvoice_documents` (the issued e-invoices, erased
like the tenant's own invoices)"* — and that sentence is the defect. The tenant's own ERP invoices are
erased because they are the tenant's working records; the e-invoice is something else: the tax
document the law requires the issuer to keep.

**What the law requires**, researched from the authorities' own texts and the major advisers'
summaries rather than assumed:

- **Saudi Arabia.** The VAT Implementing Regulations (Article 66) keep tax invoices and the records
  supporting a VAT return for **six years** from the end of the tax period, longer than the GCC
  agreement's five-year minimum. Longer periods apply to particular records (real estate, and capital
  assets within their adjustment period). ZATCA's e-invoicing regulations require an e-invoice to be
  kept **in its structured form**: printing it to PDF and deleting the XML is not compliant retention.
  Sources: ZATCA, *Guideline for Tax Invoicing and Records under VAT Provisions*; ZATCA, *E-invoicing
  Regulation*; summaries by EY and Crowe of the 2021 and 2025 VAT IR amendments.
- **UAE.** The Tax Procedures Law (Federal Decree-Law No. 28 of 2022) and its Executive Regulation
  (Cabinet Decision No. 74 of 2023) keep tax records for **five years**; **seven** for real-estate
  records; and since Cabinet Decision No. 17 of 2026 (effective 1 April 2026) two more where a refund
  application is pending. Sources: Ministry of Finance texts; PwC and DLA Piper summaries.

None of these figures was checked against the Arabic primary text from this environment, and the
real-estate and capital-asset periods depend on what was supplied, which a document does not always
say. So the obligation names below are the **general** periods and carry no claim about the longer
ones; see open question 1.

## Decision

### 1. `meta.einvoice_documents` is statutorily retained, per row

It joins `STATUTORY_RETENTION_TABLES` — the half of the retention set that is the tenant's own data,
kept because the law forbids deleting it, and **named** in the proof. The whole table, rejected
documents included: a rejected Saudi document keeps its ICV, and its hash is the next document's
previous-invoice hash, so dropping it would leave the retained chain with a gap no auditor could
verify. "The narrowest set of rows the obligation requires" (ADR-0330) is, for a hash chain, the chain.

The table holds both jurisdictions' documents under laws with different periods, so one table-wide
obligation would make a UAE tenant's proof name the Saudi rule (or the reverse) — a signed sentence
about why a row is still there that is false of that row. So a statutory entry may now carry an
`obligationBy: {column, byValue}` rule, and the erasure asks the tenant's rows for the distinct values
of that column (`SELECT DISTINCT document_kind … WHERE tenant_id = $1`) and names the obligation of
each kind present:

| `document_kind` | obligation |
|---|---|
| `zatca_standard`, `zatca_simplified` | `ksa_vat_einvoices_6y` |
| `pint_ae` | `uae_tax_records_5y` |

Both names join `RETENTION_OBLIGATIONS` in `@crossengin/tenant-lifecycle`. That enum has no catalog
CHECK (both stores keep obligations in JSONB), so the addition needs no migration and no proof version:
an obligation is a value inside the signed retention claim, not a new key. The entry's headline
`obligation` is the longest of the map's (`ksa_vat_einvoices_6y`), named wherever the table is spoken
of as a whole.

The map must answer every value `document_kind`'s CHECK admits. A test compares the two **both ways**
against the catalog's own CHECK text, so a kind added to the catalog without an obligation (Egypt's,
say) fails there; at run time a value the map does not answer **throws**, which rolls the deletion back
rather than naming another country's rule — or none — for it.

`dataReference` is now deduplicated: one table kept under two obligations is still one place to look.

### 2. `meta.einvoice_units` is erased — the key is destroyed with the tenant

The unit row holds the sealed private key and CSID tokens. **A retained signing key is a liability the
law does not ask for**: the law keeps invoices, not the device that signed them. Keeping the row with
the key columns nulled was the alternative and it is refused on three grounds:

- **Nothing the law requires is lost.** A ZATCA document's stamp carries its signing certificate
  (`ds:X509Certificate`) — the local fake verifies every submitted document by reading it from there —
  so each retained document verifies on its own. The chain head (`last_icv`, `last_invoice_hash`) is
  the last retained document's ICV and hash. A UAE unit holds nothing but the ASP credential.
- **It needs a privilege the deletion role holds nowhere.** Nulling columns is an `UPDATE`, and
  ADR-0458's `crossengin_eraser` holds `UPDATE` on no table by design; granting it on the unit table
  would make it the one table the BYPASSRLS role may rewrite.
- **A half-retained row is a mixed claim.** A retained unit would have to be in the statutory set
  (it is the tenant's row) while holding nothing statutory.

The documents carry no foreign key to the unit (by ADR-0530's design), so erasing the unit cannot
block them; `retained_table_blocks_erasure` finds nothing.

### 3. The fence, the grants and the counts follow

- `meta.einvoice_documents` gains `retainedRecordNoTenantDelete` — meta-schema invariant 5 (a
  restrictive `DELETE` policy iff the erasure retains the table) holds over **19** tables, 25 fences.
  Nothing in the workspace deletes from it.
- `deploy/postgres/roles/eraser-role.sql` grants the deletion role `SELECT` on it (the erasure reads it
  for its retention claim) and, on the next run, revokes its `DELETE` (the script's computed clause
  covers only unfenced tables, and already revokes `DELETE` from a table the catalog has since fenced).
  `deployment-defaults.test.ts` keeps the script's named list equal to `STATUTORY_RETENTION_TABLES`;
  its regex now reads an entry written across lines.
- `pg-record-retention.ts`' `EXPECTED_STATUTORY_RETENTION_TABLES` names it.
- Examined tables per erasure: 105 → 104; retained: 18 → 19; narrowed policy names: 109 → 110.

### What a retained document points at

`source_id` and `source_number` name the ERP invoice, which the erasure destroys with the rest of the
tenant's own records, and there is no foreign key to dangle. The retained document does not need it:
`document_xml` is the whole invoice (seller, buyer, lines, totals, VAT breakdown, QR) and
`authority_xml` is ZATCA's cleared copy. So after an erasure the e-invoice is the record and the ERP
invoice is gone, which is the shape the law asks for.

### Not a fourth kind of retention

`DELIBERATELY_ERASED_BILLING_TABLES`' argument — operational rows are erased even beside a statutory
table — applies here too, and nothing else in the e-invoicing tables is kept.

## Consequences

- An Article 17 deletion of a tenant that issued e-invoices now attests `erased_and_retained`, naming
  `ksa_vat_einvoices_6y` and/or `uae_tax_records_5y` and pointing at `meta.einvoice_documents`.
- The tenant's signing key and CSID tokens are destroyed in the deletion's transaction.
- **An existing deployment** gets the fence from `crossengin apply` (a new policy is an addition the
  reconciler plans), and the eraser loses `DELETE` and gains `SELECT` on the next `up`. Nothing has to
  be run by hand. Until `migrate` has run, a deletion still erases the documents, as before.
- A tenant holding statutory rows under two obligations and **no erasable row at all** would be refused
  by `sharedTableErasureAttestation`, whose single-obligation `retained` outcome cannot name both — a
  branch that was unreachable while every statutory table carried `tax_records_7y`. Every tenant the
  stack provisions holds erasable rows (its settings at least), so it is not met in practice.

## Alternatives considered

- **One "Gulf e-invoice" obligation.** Refused: it states one country's period for the other's
  documents in a signed proof.
- **Retain the unit row with the key columns nulled.** Refused above: it needs `UPDATE` for the deletion
  role and preserves nothing the documents do not already carry.
- **Move the documents into `PLATFORM_RECORD_TABLES`.** Refused for ADR-0401's reason: that set is silent
  in the proof, so the attestation would degrade to `erased` while keeping the tenant's own tax
  documents — the claim the statutory set exists to make true.
- **Keep only cleared and reported documents.** Refused: the chain runs through rejected and pending
  documents, and a retained chain with gaps cannot be verified.

## Verification

Unit: `shared-table-erasure.test.ts` (per-row obligations for a Saudi, a UAE and a mixed tenant; the
`SELECT DISTINCT` asked after the last delete and scoped; a kind the rule cannot answer rolls back; the
map compared both ways with the catalog CHECK; the unit erasable and the documents statutory),
`deletion-pipeline.test.ts` (the stored, hashed proof names `ksa_vat_einvoices_6y`, the unit is examined
and the documents are not), plus the moved counts in `kernel`, `kernel-pg`, `testing` and
`operate-server`'s deployment fence.

### Verified live

PostgreSQL 16, a fresh cluster bootstrapped with `crossengin-pg apply` (1,031 statements, 0 failed),
then `deploy/postgres/roles/app-role.sql` and `eraser-role.sql` as in compose. The app role's report
read *"DELETE withheld on 25 fenced"*, the eraser's *"SELECT on 109 and DELETE on 104 meta tables,
DELETE on 0 retained, UPDATE on 0"*; `has_table_privilege` confirmed the eraser holds `SELECT` and not
`DELETE` on `meta.einvoice_documents`, and `pg_policy` showed the new policy restrictive with
`polcmd = 'd'`.

- **Saudi tenant**, as `crossengin_eraser` through `eraseSharedTablesWithin`: the unit row and the
  settings row erased, 104 tables examined, the attestation `erased_and_retained` naming
  `ksa_vat_einvoices_6y`; the tenant's documents still present afterwards.
- **UAE tenant**: the same, naming `uae_tax_records_5y`. Three documents across both tenants remained,
  zero unit rows.
- **Negative control**: with the `document_kind` CHECK dropped and a document of an unmapped kind
  inserted, the erasure threw *"… names no retention obligation; the deletion is rolled back"* and the
  unit row was still there afterwards (the transaction rolled back). The CHECK was then restored.
- **As the app role**, a tenant-context `DELETE` on the documents is `permission denied` — stronger than
  the fence, since `app-role.sql` withholds `DELETE` on every fenced table.
- **Upgrade**: on a database with the fence dropped, the `document_type` CHECK at two values, three
  documents present and the eraser granted `DELETE`, `crossengin-pg apply --plan` showed two steps
  (`replace_column_check` guarded, `create_policy`), `apply` executed 2 with 0 failed, a re-plan had
  nothing to do, and re-running `eraser-role.sql` revoked the `DELETE`.

## Open questions

1. **Longer periods.** Saudi real-estate and capital-asset records, and UAE real-estate records (seven
   years) and pending refunds (plus two), are kept longer than the names say. Nothing here purges a
   retained row on any schedule, so no document is lost early; but a proof naming the six- or five-year
   rule for a real-estate invoice names the shorter period. Distinguishing them needs the supply's
   nature on the document.
2. **A plural `retained` outcome.** The edge in *Consequences* closes only with a proof version whose
   `retained` arm names a list.
3. **Egypt.** An ETA document kind, when it lands, needs its own obligation in the map; the both-ways
   test will say so.
4. **`meta.einvoice_documents` still carries `TENANT_FK`** (`ON DELETE CASCADE`), as `meta.invoices`
   does. Nothing deletes a `meta.tenants` row (retirement is an `UPDATE`), so the cascade has never
   fired; ADR-0335 removed the key from the platform-record set for exactly this reason, and the
   statutory set has never been held to the same rule.
5. **Rejected documents' buyer data.** A rejected document was never a tax invoice; keeping it for the
   chain keeps its buyer's details too.

## For CLAUDE.md

**Issued e-invoices outlive an Article 17 erasure; the signing key does not (ADR-0538).**
`meta.einvoice_documents` is in `STATUTORY_RETENTION_TABLES` with a per-row rule
(`obligationBy: {column: "document_kind", byValue}`): ZATCA documents under `ksa_vat_einvoices_6y` (VAT
IR Art. 66, structured form), PINT AE documents under `uae_tax_records_5y` (Tax Procedures Law), and the
proof names only the obligations of the kinds the tenant holds (`SELECT DISTINCT document_kind`). The
map must answer every value the column's CHECK admits — tested both ways — and an unanswered value
rolls the deletion back. `meta.einvoice_units` (sealed private key and CSID tokens) is erased: the
documents carry their certificate and need nothing from it, and nulling key columns would need an
`UPDATE` the deletion role holds nowhere. The documents get the `DELETE` fence (19 retained, 25
fences), the eraser script grants `SELECT` on them, and an erasure examines 104 tables.

## Addendum: the Egyptian kind (merge with ADR-0545)

ADR-0545 added `eta` to `meta.einvoice_documents.document_kind`, so the both-ways test against the
CHECK failed until `byValue` answered it — exactly the case this ADR built the test for. The answer is a
new member of `RETENTION_OBLIGATIONS`, **`egy_tax_records_5y`**: Egypt's Unified Tax Procedures Law
No. 206 of 2020, Article 38, keeps records, books and documents, invoice copies included, for five years
following the tax period the return covers, and Article 37 keeps a cancelled invoice and its copies, so a
`cancelled` ETA document is retained like the rest. With ADR-0543's two erasable tables beside it, an
erasure now examines 106 catalogued tables. Verified live on both stores: one tenant holding two ZATCA
documents and one ETA document was erased, its tombstone naming `egy_tax_records_5y` and
`ksa_vat_einvoices_6y`, and all three documents retained.
