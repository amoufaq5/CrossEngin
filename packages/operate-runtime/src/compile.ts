import { moneyFieldIndexFromManifest, moneyMinorUnitGuard } from "./money-fields.js";
import type {
  AbacBatchEvaluator,
  AbacEvaluator,
  RoleDefinition,
  RoleName,
  SensitiveFieldPolicy,
} from "@crossengin/auth";
import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { PathSegment, RouteDefinition } from "@crossengin/api-gateway";
import { renderPathTemplate } from "@crossengin/api-gateway";
import { resolvedFields } from "@crossengin/kernel/ddl";
import { manifestHash, type Manifest } from "@crossengin/kernel/manifest";
import {
  GatewayRuntime,
  HandlerRegistry,
  InMemoryIdempotencyStore,
  InMemoryPrincipalResolver,
  InMemoryRateLimitChecker,
  InMemoryRouteRegistry,
  MapRedactionRegistry,
  redactionRegistryFromManifest,
  REQUIRED_JWT_CLAIMS,
  type GatewayRuntimeOptions,
  type Handler,
  type IdempotencyStore,
  type JwksProvider,
  type HmacKeyLookup,
  type MtlsClientLookup,
  type OpaqueTokenLookup,
  type PrincipalResolver,
  type PrincipalRoles,
  type RequiredJwtClaim,
  type RateLimitChecker,
  type RedactedOperation,
  type ResponseRecordShape,
} from "@crossengin/api-gateway-runtime";

import {
  buildAdminSettingsReadHandler,
  buildAdminSettingsUpdateHandler,
  ADMIN_SETTINGS_READ_OPERATION_ID,
  ADMIN_SETTINGS_ROUTE_DESCRIPTIONS,
  ADMIN_SETTINGS_UPDATE_OPERATION_ID,
  adminSettingsUpdateRefusals,
  type AdminContext,
} from "./admin-handlers.js";
import { authPrincipal, buildSpecHandler, type HandlerContext } from "./handlers.js";
import { FILE_OPERATION_IDS, buildFileHandlers, type FileService } from "./files.js";
import { handlerFaultReporterFrom } from "./handler-fault.js";
import { approvalContentFromManifest } from "./maker-checker.js";
import { resolveManifestScopedEffects } from "./manifest-scoped-effect.js";
import { buildSystemEntityAccess, type SystemEntityAccess } from "./system-writer.js";
import type { CursorSealer } from "./cursor-seal.js";
import {
  manifestRouteSpecs,
  routeFromSpec,
  slugAliasMap,
  slugAliasRoutes,
  type RouteAction,
  type RouteSpec,
} from "./operations.js";
import {
  associationCountRouteFromSpec,
  associationRouteFromSpec,
  associationWriteRouteFromSpec,
  buildAssociationCountHandler,
  buildAssociationListHandler,
  buildAssociationWriteHandler,
  manifestAssociationCountRoutes,
  manifestAssociationRoutes,
  manifestAssociationWriteRoutes,
} from "./association.js";
import { literalDefaultPlans, type LiteralDefaultPlan } from "./defaults.js";
import { debitNoteReferenceGuard } from "./debit-notes.js";
import { precedingInvoiceGuard } from "./preceding-invoices.js";
import { buildValidationPlans } from "./validation.js";
import { sequenceFieldPlans, type SequenceAllocator, type SequenceFieldPlan } from "./sequences.js";
import {
  planHasSettingsDefaults,
  settingsDefaultPlan,
  type SettingsDefaultPlan,
} from "./settings-defaults.js";
import {
  journalPostingGuard,
  currencyPrecisionGuard,
  lifecycleStateGuard,
  lockedDocumentGuard,
  postedEntryImmutabilityGuard,
  reservedRemittanceEntryNumberGuard,
  paymentSettlementSpecOf,
  settlementCoverageGuard,
  settlementDocumentsFor,
  taxRemittanceJournalReverseGuard,
  type PaymentSettlementSpec,
  type SettlementCoverageConfig,
  type WriteGuard,
} from "./write-guards.js";
import { paymentAllocationGuard, paymentAllocationShape } from "./payment-allocation.js";
import { paymentReferenceGuard, paymentReferenceWired } from "./payment-reference.js";
import {
  BANK_ACCOUNT_ENTITY,
  BANK_LINE_ENTITY,
  PAYMENT_BANK_LINE_ENTITY,
  paymentBankLineGuard,
  paymentBankLinesWired,
  bankAccountLedgerGuard,
  bankLineMatchGuard,
  bankLineMatchWired,
  bankStatementLineFixedGuard,
  bankStatementGuard,
  bankStatementsWired,
  paymentFeeGuard,
  paymentRefundPayoutGuard,
  paymentRefundPayoutWired,
  paymentFeeWired,
} from "./bank-line-match.js";
import {
  correctionHints,
  lockedDocumentGuardsFor,
  STATE_LOCKED_ENTITIES,
} from "./locked-documents.js";
import { periodClosedAtStampEffect, periodClosedAtWiring } from "./period-stamps.js";
import {
  bookingRateStampEffect,
  creditNoteGlPostingEffect,
  invoiceVoidCreditNoteEffect,
  journalReversalEffect,
  paymentApplicationEffect,
  postingReversalEffect,
  paymentSettlementGlPostingEffect,
  bankCashPlacementEffect,
  bankCashPlacementReversalEffect,
  gatewayPayoutCashEffect,
  recognitionGlPostingEffect,
  taxRemittanceGlPostingEffect,
  taxRemittanceReversalCheckEffect,
  taxRemittanceReversalEffect,
  taxRemittanceStampClearEffect,
  taxReturnFilingCheckEffect,
  unrealizedFxRevaluationEffect,
  whtCertificateClearingEffect,
  type PostingFxConfig,
  type WriteEffect,
} from "./write-effects.js";
import { lifecycleStateField } from "./list-query.js";
import {
  goodsReceiptCancellationEffect,
  goodsReceiptPostingEffect,
  grniClearingEffect,
  inventoryOpeningBalanceEffect,
  inventoryOpeningBalanceGuard,
  inventoryOpeningWired,
  INVENTORY_OPENING_ENTITY,
  INVENTORY_OPENING_STAMPED_FIELDS,
  inventoryPolicyFrom,
  inventoryShape,
  shipmentIssueEffect,
  standardCostRevaluationEffect,
  stockLevelEditEffect,
  stockMovementEffect,
  stockMovementLedgerGuard,
  threeWayMatchGuard,
  type InventoryConfig,
} from "./inventory.js";
import { custodyLocationGuard, stockMovementTraceGuard, stockTraceShape } from "./stock-trace.js";
import {
  pharmaDistributionEffects,
  pharmaDistributionGuards,
  pharmaDistributionWired,
} from "./pharma-distribution.js";
import {
  pharmaLotBalanceEffect,
  pharmaLotBalanceWired,
  pharmaStockLevelGuard,
} from "./pharma-lot-balance.js";
import {
  buildPharmaLotBalanceRebuildHandler,
  buildPharmaLotBalanceReconcileHandler,
  PHARMA_LOT_BALANCE_REBUILD_OPERATION_ID,
  PHARMA_LOT_BALANCE_REBUILD_PATH_SEGMENTS,
  PHARMA_LOT_BALANCE_RECONCILE_OPERATION_ID,
  PHARMA_LOT_BALANCE_RECONCILE_PATH_SEGMENTS,
} from "./pharma-lot-balance-handler.js";
import {
  buildPharmaScanHandler,
  PHARMA_SCAN_OPERATION_ID,
  PHARMA_SCAN_PATH_SEGMENTS,
} from "./pharma-scan-handler.js";
import {
  pharmaSerialisationEffects,
  pharmaSerialisationGuards,
  pharmaSerialisationStamps,
  pharmaSerialisationWired,
} from "./pharma-serialisation.js";
import {
  pharmaAggregationEffects,
  pharmaAggregationGuards,
  pharmaAggregationStamps,
  pharmaAggregationWired,
} from "./pharma-aggregation.js";
import {
  PV_EFFECT_STAMPS,
  pharmacovigilanceEffects,
  pharmacovigilanceGuards,
  pharmacovigilanceWired,
} from "./pharmacovigilance.js";
import { buildPvIcsrHandler, PV_ICSR_OPERATION_ID } from "./pv-icsr.js";
import {
  RECRUITING_EFFECT_STAMPS,
  recruitingEffects,
  recruitingGuards,
  recruitingWired,
} from "./recruiting.js";
import {
  PAYROLL_ACCOUNT_SETTINGS,
  PAYROLL_EFFECT_STAMPS,
  PAYROLL_LIABILITY_SETTINGS,
  payrollEffects,
  payrollGuards,
  payrollWired,
  type PayrollAccountCodes,
  type PayrollSignInDirectory,
} from "./payroll.js";
import {
  buildEndOfServicePaymentFileHandler,
  buildOpeningPerEmploymentHandler,
  buildPayrollPaymentFileHandler,
  buildPayrollStaleSignInLinksHandler,
  PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID,
  buildPayslipDocumentHandler,
  findStalePayrollSignInLinks,
  PAYROLL_PAYMENT_FILE_OPERATION_ID,
  PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID,
  PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID,
  PAYROLL_STALE_SIGN_IN_LINKS_OPERATION_ID,
  type StalePayrollSignInLinkReport,
} from "./payroll-handler.js";
import {
  buildOpenApiHandler,
  OPENAPI_OPERATION_ID,
  OPENAPI_PATH_SEGMENTS,
} from "./openapi-handler.js";
import type {
  OpenApiCoverageGap,
  OpenApiResidencyDeclaration,
  OpenApiRouteDescription,
  OpenApiRouteRefusal,
  OpenApiTenantStatusDeclaration,
} from "./openapi.js";
import { buildAgingHandler, type AgingSpec } from "./aging-handler.js";
import { buildEntitlementHandler } from "./entitlement-handler.js";
import { buildUsageHandler } from "./usage-handler.js";
import {
  buildBillingPortalHandler,
  type BillingCustomerResolver,
  type BillingPortalCreator,
} from "./billing-portal-handler.js";
import { buildWhtReconciliationHandler } from "./wht-reconciliation-handler.js";
import {
  buildJobInvokeHandler,
  JOB_INVOKE_OPERATION_ID,
  JOB_INVOKE_REFUSALS,
  type JobInvoker,
} from "./job-invoke-handler.js";
import { withEntitlement, withRecordLimit, type EntitlementResolver } from "./entitlement.js";
import type { SettingsStore, TenantSettings } from "./settings.js";
import { transactionSettingsScope, type TransactionSettingsScope } from "./settings-snapshot.js";
import { withEntityUnitOfWork, type EntityUnitOfWork } from "./unit-of-work.js";
import type { ReadSnapshotRunner } from "./read-snapshot.js";
import { entityAggregatorFor, type EntityAggregator } from "./entity-aggregate.js";
import type { TaxDeterminationConfig } from "./tax-determination.js";
import {
  TAX_RETURN_REMITTANCE_FIELDS,
  taxRemittanceWiring,
  type TaxRemittanceWiring,
} from "./tax-remittance.js";
import { operationId, type CrudOperation } from "./slugs.js";
import type { EntityStore } from "./store.js";
import { temporalFieldIndexFromManifest, withDatetimeWireType } from "./datetime-store.js";
import { decimalFieldIndexFromManifest, withDecimalWireType } from "./decimal-store.js";
import { listValueTypesForManifest, withListValueTypes } from "./list-value-types.js";
import { buildUiSchema, buildUiSchemaHandler, type UiUserIdentityResolver } from "./ui-schema.js";
import { buildClassifiedFieldIndex, type WriteMaskMode } from "./write-mask.js";
import type { EntityWriteAuditor } from "./entity-audit.js";
import { buildWriteSurfaces, type EffectStamp, type WriteSurface } from "./write-surface.js";
import {
  BILL_EXTRACTION_OPERATION_ID,
  BILL_EXTRACTION_PATH_SEGMENTS,
  BILL_EXTRACTION_REFUSALS,
  buildBillExtractionHandler,
  manifestServesBillExtraction,
  type BillExtractionOptions,
} from "./bill-extraction.js";
import {
  buildReceivedEinvoiceReadHandler,
  manifestServesReceivedEinvoices,
  RECEIVED_EINVOICE_READ_OPERATION_ID,
  RECEIVED_EINVOICE_READ_PATH_SEGMENTS,
  RECEIVED_EINVOICE_READ_REFUSALS,
  type ReceivedEinvoiceReadOptions,
} from "./received-einvoice.js";
import {
  buildSubjectAccessHandler,
  SUBJECT_ACCESS_OPERATION_ID,
  SUBJECT_ACCESS_PATH_SEGMENTS,
  type SubjectAccessOptions,
} from "./subject-access.js";
import {
  SUBJECT_ACCESS_REQUEST_DESCRIPTIONS,
  SUBJECT_ACCESS_REQUEST_OPERATION_IDS,
  SUBJECT_ACCESS_REQUEST_REFUSALS,
  buildSubjectAccessRequestRoutes,
  type SubjectAccessRequestRoute,
} from "./subject-access-requests.js";
import { auditPersonalFieldIndex } from "./subject-erasure.js";
import {
  buildRecordQuerySurface,
  recordQueryCatalog,
  type RecordQuerySurface,
} from "./record-query.js";
import {
  buildUnusualEntriesHandler,
  buildUnusualEntriesScan,
  buildUnusualEntriesNarrativeHandler,
  UNUSUAL_ENTRIES_NARRATIVE_OPERATION_ID,
  UNUSUAL_ENTRIES_NARRATIVE_PATH_SEGMENTS,
  UNUSUAL_ENTRIES_OPERATION_ID,
  UNUSUAL_ENTRIES_PATH_SEGMENTS,
  UNUSUAL_ENTRIES_REFUSALS,
  UNUSUAL_ENTRIES_NARRATIVE_REFUSALS,
  type UnusualEntriesOptions,
  type UnusualEntriesScan,
} from "./unusual-entries.js";
import {
  RECORD_IMPORT_OPERATION_IDS,
  RECORD_IMPORT_PATH_SEGMENTS,
  RECORD_IMPORT_REFUSALS,
  buildImportAnalyzeHandler,
  buildImportModels,
  buildImportPreviewHandler,
  buildImportSuggestHandler,
  type RecordImportContext,
  type RecordImportOptions,
} from "./record-import.js";

export interface OperateRuntimeOptions {
  readonly store: EntityStore;
  /**
   * Where a stage or handler that **threw** is reported, with the request id the caller was given.
   * Without it the cause survived only as a truncated stage reason, so a 500 from a thrown handler
   * left its stack in no log.
   *
   * Declared here rather than on `OperateGatewayOptions` since ADR-0474, because the handlers read
   * it too: a handler that *returns* a fixed 500 (`write_failed`, `page_unreadable`) never reaches
   * the gateway's catch, so its cause is handed to this same reporter through the handler context's
   * required `reportFault`, or to a `console.error` line in the same `[5xx] <requestId>` shape when
   * no reporter is supplied.
   */
  readonly onInternalError?: GatewayRuntimeOptions["onInternalError"];
  /** Bridges the gateway's scope-bearing principal to its effective roles. */
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  readonly policyForEntity?: (entity: string) => SensitiveFieldPolicy | undefined;
  /**
   * Which half of the field-level write rule the handlers enforce. Defaults to `explicit_only`,
   * which honours the per-field `update` grants the manifest already declares and nothing more —
   * 7 fields across the seven packs, each one a pack author's deliberate restriction, and a set
   * that cannot make an entity uncreatable because a declared grant names a role that holds it.
   *
   * `classified` additionally applies ADR-0329's symmetric default (a sensitive field with no
   * `update` grant needs a role privileged for its class) and is opt-in: nothing in
   * `apps/operate-server` produces a `policyForEntity` yet, so the policy is `{}` and the default
   * would refuse the 12 `required: true` sensitive fields in the packs for every role, making
   * `Patient`, `Lead`, `Employee`, `Opportunity`, `FixedAsset`, `Student` and `Permit`
   * uncreatable. See `write-mask.ts`.
   */
  readonly writeMaskMode?: WriteMaskMode;
  /**
   * Discharges an ABAC obligation — a `RbacGrant.abac` policy key — on an entity grant, a
   * transition grant or a per-field `read`/`update` grant. One evaluator for the whole manifest
   * and threaded from here rather than per reader, because this is the only place that holds all
   * five of them: the two handler families' `rbacCheck` calls, the write mask, and the response
   * redaction registry. Two evaluators would let the read side and the write side disagree about
   * one grant, which is the divergence ADR-0329 put `privilegedForClass` behind one definition to
   * prevent and ADR-0339 found had happened anyway.
   *
   * Absent, an obligation resolves `undischargeable` and the grant is refused. That is the
   * fail-closed answer and not an opt-out: `apps/operate-server` refuses at boot rather than
   * serving a manifest whose declared obligations it would silently deny on every request.
   */
  readonly abacEvaluator?: AbacEvaluator;
  /**
   * The optional **sibling** of `abacEvaluator` — never a replacement — for the one reader with a
   * fan-out. Since ADR-0343 response redaction computes a field set per record, so a page of N
   * records with F obligated fields asks N×F questions; this lets the deployment be asked once.
   *
   * It is forwarded to the redaction registry **and to the handler context**. ADR-0344 forwarded it
   * to the registry alone and said the handler path had no reader with a fan-out, which was true of
   * the readers that existed: `rbacCheck` asks one question per call, and the write mask stops at
   * the first refusing field, so batching it would evaluate past the rejection — more work, and it
   * would hand the policy layer questions whose answers were never needed (ADR-0340's reason
   * `rbacCheck` consults the evaluator only after the role check). Row filtering added the reader
   * that was missing: `rbacCheckForRecords` decides one `list` grant for a whole page, so the list
   * handler now has exactly the fan-out the registry had.
   *
   * Absent is not an opt-out and needs no refusal: the obligation is still enforced, through N
   * single calls, which is exactly what every deployment did before this existed.
   */
  readonly abacBatchEvaluator?: AbacBatchEvaluator;
  /**
   * Seals the keyset cursor an entity list hands back, and opens the one it is given (ADR-0346).
   *
   * Absent serves the cursor as the plaintext `base64url(JSON.stringify({k, id}))` it has always
   * been, which is every deployment without a cursor secret. That is a disclosure rather than a
   * degradation — ADR-0345's row filtering derives `nextCursor` from the last row of the *store's*
   * slice, so under filtering it names rows the caller is never shown — so the choice is made where
   * a deployment can be told about it: `apps/operate-server` refuses to boot when a list grant
   * filters rows and no sealer is configured.
   *
   * It reaches the handler context and nothing else. The stores are deliberately untouched: a
   * cursor is opaque to the **client**, not to the store, so sealing is an envelope at the request
   * boundary and `encodeKeyset` / `decodeKeyset` keep producing and consuming the plaintext keyset.
   */
  readonly cursorSealer?: CursorSealer;
  /** Allocates document numbers for sequence-defaulted fields on create. */
  readonly allocator?: SequenceAllocator;
  /**
   * Absences in this deployment's API description that the emitter cannot see for itself — chiefly
   * the paths served *ahead* of route matching, which are in no registry and which only the
   * deploying app knows.
   *
   * A **thunk**, read on the first request, for the same reason `describe` is one and measured the
   * same way: of the four out-of-registry mounts in `node.ts`, three wrap the dispatch target
   * *after* `buildOperateHttpServer` has returned (`node.ts:4852`, `:4973`, `:5015` against `:3863`),
   * so a value passed here could only ever be computed from the flags a second time. Two of those
   * conditions are compound, which is where a second spelling drifts — so a thunk over a set each
   * mount site adds itself to keeps the declaration and the mount one fact.
   *
   * Optional, and a dropped value is safe **by construction** rather than by a check: the emitter
   * declares `surface_outside_registry` generically whatever this carries, so forgetting it
   * degrades the document to a weaker true statement and never to a false one. That matters because
   * this is a forwarding-literal hop of exactly the shape ADR-0386 and ADR-0391 each found a field
   * dropped from, both times silently — so the field is designed so that the drop cannot lie.
   */
  readonly openApiCoverage?: () => readonly OpenApiCoverageGap[];
  /**
   * What the region gate wrapping this server's handlers covers, or `null` when there is none
   * (ADR-0462). A thunk for `openApiCoverage`'s reason: the gate is applied to the handler registry
   * *after* this function returns, so the answer exists only once it has run, and the document reads
   * it on its first request. Absent reads as `null` — no gate — which is correct for every caller
   * that applies none; `buildOperateHttpServer`, the one that may apply one, always supplies it.
   */
  readonly openApiResidency?: () => OpenApiResidencyDeclaration | null;
  /**
   * What the tenant-status gate wrapping this server's handlers covers, or `null` when there is none
   * (ADR-0471). A thunk for `openApiResidency`'s reason: the gate is applied after this returns.
   */
  readonly openApiTenantStatus?: () => OpenApiTenantStatusDeclaration | null;
  /** Backs the admin settings endpoints + runtime numbering overrides. */
  readonly settingsStore?: SettingsStore;
  /**
   * Resolves the signed-in person's own name and email for `GET /v1/meta/schema`'s viewer.
   *
   * Optional on `settingsStore`'s precedent and for its reason: this package has no Postgres
   * dependency, so the read has to be supplied. Absent, the viewer still carries the person's
   * `userId` — that comes from the principal and needs no store at all.
   */
  readonly userIdentity?: UiUserIdentityResolver;
  /**
   * Where a payroll profile's `user_id` is checked against the employee's own sign-in (ADR-0617).
   * Optional for `userIdentity`'s reason; absent, a profile cannot name a sign-in at all, since an
   * unchecked one decides who reads somebody's payslip.
   */
  readonly payrollSignIns?: PayrollSignInDirectory;
  /** Roles permitted to read/write tenant settings. Defaults to {"erp_admin"}. */
  readonly adminRoles?: readonly RoleName[];
  /** Roles permitted to read finance reports (e.g. aging). Defaults to a finance-role set. */
  readonly financeRoles?: readonly RoleName[];
  /** Runtime data invariants checked before each write (e.g. balanced journal postings). */
  readonly writeGuards?: readonly WriteGuard[];
  /**
   * Guards appended after the resolved ones — additive, `additionalWriteEffects`' shape. A deployment
   * subsystem that owns a rule about entity records it does not compile (e-invoicing's "an invoice is
   * sent only once its e-invoice allows it", ADR-0530) adds its guard here rather than replacing the
   * manifest's inferred guards.
   */
  readonly additionalWriteGuards?: readonly WriteGuard[];
  /**
   * Accepts knowingly that a document may be marked settled while completed payments do not cover
   * its total — the state in which the aging subledger reports nothing open and the GL control
   * account still carries the residual, with nothing reconciling the two.
   *
   * Default `false`, so the guard is on. `--allow-plaintext-phi`'s shape and deliberately not
   * ADR-0340's no-hatch shape, and the two halves of that argument are:
   *
   * - **Refusing breaks nothing that was right.** ADR-0338's premise, and it holds here: a
   *   document reading `paid` while its receivable is still on the books and its subledger shows
   *   nothing is not a deployment serving this correctly, so nothing that worked stops working.
   *   Measured on the seven packs, the population is three lifecycle transitions, all in
   *   `erp-core`.
   * - **An uncovered settlement is degraded-but-recoverable.** Record the payment and the two
   *   views reconcile; the guard's own detail names that act. That is the difference from an
   *   unevaluated ABAC obligation, which is the *opposite* of what the manifest declares and which
   *   nothing a tenant does can repair — so unlike that one, this is a state an operator may
   *   knowingly accept, and accepting it earns a flag rather than a refusal with no way past it.
   *
   * It does **not** suppress the boot survey: a deployment that passes this is still told which of
   * its settleable documents are now unguarded, because the whole defect was the silence.
   */
  readonly allowUncoveredSettlement?: boolean;
  /**
   * Refuse an approve-class transition (`approveClassTransitions`) fired by the person recorded as
   * the record's creator. Opt-in, because a single-user tenant has no second person: on, every
   * approval there would be refused. See `--segregation-of-duties`.
   */
  readonly segregationOfDuties?: boolean;
  /**
   * Where each successful entity write is recorded, with its sensitive values withheld — see
   * `entity-audit.ts`. Absent, nothing is recorded; present, a write whose record cannot be made is
   * refused with a 503 and, on a transactional store, rolled back with it.
   */
  readonly entityAudit?: EntityWriteAuditor;
  /** Side effects run after a successful write (e.g. auto-generating a reversal entry). */
  readonly writeEffects?: readonly WriteEffect[];
  /** Extra effects appended after the resolved base effects (e.g. entity-event emission) — additive. */
  readonly additionalWriteEffects?: readonly WriteEffect[];
  /**
   * Optional subscription gate: when set, every entity + report operation is pre-checked
   * against the caller tenant's entitlement — a lapsed/suspended tenant gets a 402 (and
   * `past_due` tenants keep read access but can't write). Omit for an ungated deployment.
   */
  readonly entitlementResolver?: EntitlementResolver;
  /**
   * Optional Stripe Billing Portal: when set, registers `POST /v1/meta/billing-portal`, which
   * mints a hosted portal session for the caller tenant (own tenant only). Omit for
   * deployments without cloud billing.
   */
  readonly billingPortal?: BillingPortalWiring;
  /**
   * Optional on-demand job invocation: when set, registers `POST /v1/meta/jobs/invoke`, which
   * enqueues the caller tenant's `userInvoked` jobs for a named action. Omit to not expose it.
   */
  readonly jobInvoker?: JobInvoker;
  /**
   * The GDPR Article 15/20 export (ADR-0488): when set, registers
   * `POST /v1/meta/subject-access/export` over this compile's own manifest and store, so a tenant
   * serving its own activated manifest is answered from that manifest's identifiers.
   */
  readonly subjectAccess?: SubjectAccessOptions;
  /**
   * Unusual entries for review (ADR-0499): when set, registers `GET /v1/meta/unusual-entries` and
   * `POST /v1/meta/unusual-entries/narrative` over this compile's own manifest and store, so a tenant
   * serving its own activated manifest is read through that manifest's grants.
   */
  readonly unusualEntries?: UnusualEntriesOptions;
  /**
   * Importing records from a spreadsheet (ADR-0497): when set, registers the three
   * `/v1/meta/import/*` routes over this compile's own manifest, store and checks, so a tenant
   * serving its own activated manifest previews against that manifest. None of them writes.
   */
  readonly recordImport?: RecordImportOptions;
  /**
   * Reading a supplier bill into a proposed Bill (ADR-0498): when set, and when the manifest declares
   * a Bill and a BillLine, registers `POST /v1/ai/document-extraction/bill` over this compile's own
   * manifest, store and grants — so a tenant serving its own activated manifest is answered from it.
   */
  readonly billExtraction?: BillExtractionOptions;
  /**
   * Reading a supplier's e-invoice into a proposed draft Bill (ADR-0577): when set, and when the
   * manifest declares a Bill, a BillLine and a Vendor, registers `POST /v1/einvoicing/received/read`
   * over this compile's own manifest, store and grants. The submit route lives with the e-invoicing
   * routes, which hold the store the original is kept in.
   */
  readonly receivedEinvoices?: ReceivedEinvoiceReadOptions;
  /**
   * Roles permitted to call `POST /v1/meta/jobs/invoke`. When set, the endpoint is role-gated
   * (fail-closed); omit to leave it open to any authenticated tenant principal.
   */
  readonly jobInvokeRoles?: readonly RoleName[];
  /**
   * Per-action role overrides for `POST /v1/meta/jobs/invoke`, keyed by action. An action present here
   * uses its own role set instead of `jobInvokeRoles`; actions absent fall back to `jobInvokeRoles`.
   * These are the deployment operator's overrides; a job's own declared `invokeRoles` are the
   * invoker's to apply, per company (ADR-0554), and an override here replaces them for the action.
   */
  readonly jobInvokeActionRoles?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Extra gateway routes registered as-is, ungated (the handler self-authorizes) — the seam a
   * deployment uses to inject an admin surface this package has no domain knowledge of (e.g.
   * marketplace pack install). Registered after the built-in routes.
   */
  readonly extraRoutes?: readonly ExtraGatewayRoute[];
  /**
   * File storage (ADR-0487). Present, the six `/v1/files` routes are registered and a `file` field
   * may name a completed upload; absent, no route is registered and a file value is refused.
   */
  readonly files?: FileService;
  readonly clock?: { now(): Date };
}

/** A deployment-supplied gateway route + handler injected via `extraRoutes`. */
export interface ExtraGatewayRoute {
  readonly route: RouteDefinition;
  readonly handler: Handler;
  /**
   * The refusals this route's handler answers, for the API description (ADR-0485). Optional because
   * most injected routes declare none yet, and absent is what every one of them meant before this
   * field: the document then names none of the route's own codes, only the gates' and the generic body.
   */
  readonly refusals?: readonly OpenApiRouteRefusal[];
  /**
   * What this route answers on success and the headers it reads and sets, for the API description
   * (ADR-0559). Optional for `refusals`' reason; absent, the document names the route in
   * `undeclared_success_response`.
   */
  readonly description?: OpenApiRouteDescription;
}

export interface BillingPortalWiring {
  readonly customers: BillingCustomerResolver;
  readonly portal: BillingPortalCreator;
  readonly returnUrl: string;
}

const DEFAULT_ADMIN_ROLES: readonly RoleName[] = ["erp_admin" as RoleName];
const DEFAULT_FINANCE_ROLES: readonly RoleName[] = [
  "erp_admin",
  "controller",
  "erp_accountant",
  "ap_clerk",
].map((r) => r as RoleName);

/** How many of an entity's records a file delete scans for a reference before refusing. */
const FILE_REFERENCE_SCAN_CEILING = 20_000;
/** A file id path segment: the lower-case uuid, so `/v1/files/{id}` never shadows a literal. */
const FILE_ID_SEGMENT_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

function lit(value: string): PathSegment {
  return { kind: "literal", value };
}

function literalRoute(
  operationId: string,
  method: RouteDefinition["method"],
  segments: readonly string[],
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((value) => ({ kind: "literal", value }));
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

function buildSequencePlans(manifest: Manifest): Map<string, readonly SequenceFieldPlan[]> {
  const plans = new Map<string, readonly SequenceFieldPlan[]>();
  for (const entity of manifest.entities ?? []) {
    const p = sequenceFieldPlans(entity);
    if (p.length > 0) plans.set(entity.name, p);
  }
  return plans;
}

function buildDefaultPlans(manifest: Manifest): Map<string, readonly LiteralDefaultPlan[]> {
  const plans = new Map<string, readonly LiteralDefaultPlan[]>();
  for (const entity of manifest.entities ?? []) {
    const p = literalDefaultPlans(entity);
    if (p.length > 0) plans.set(entity.name, p);
  }
  return plans;
}

function hasLifecycle(manifest: Manifest, entity: string): boolean {
  return lifecycleStateField(manifest, entity) !== null;
}

/**
 * The field each entity's write is decided from: its lifecycle state field, through
 * `lifecycleStateField` so there is one reading, and for a lock-guarded entity with no lifecycle the
 * `state` its guard reads. The second half is live on every shipped pack: `WhtCertificate` has no
 * lifecycle, its state moves by PATCH and its clearing posting fires on entering `confirmed`, so with
 * no precondition two concurrent confirms both landed and posted twice, and a delete decided on
 * `draft` removed a certificate a concurrent confirm had just posted for (measured: 200/200 with the
 * effect fired twice, and 200/204 with the record gone).
 */
function lifecycleStateFieldIndex(manifest: Manifest): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const entity of manifest.entities ?? []) {
    const field = lifecycleStateField(manifest, entity.name);
    if (field !== null) out.set(entity.name, field);
    else if (
      (STATE_LOCKED_ENTITIES as readonly string[]).includes(entity.name) &&
      resolvedFields(entity, manifest.traits ?? []).some((f) => f.name === "state")
    ) {
      out.set(entity.name, "state");
    }
  }
  return out;
}

/** Guards inferred from the manifest's shape; opt out by passing `writeGuards: []`. */
function defaultWriteGuards(
  manifest: Manifest,
  allowUncoveredSettlement: boolean,
  stamps: readonly EffectStamp[],
  settingsStore?: SettingsStore,
  clock?: { now(): Date },
  payrollSignIns?: PayrollSignInDirectory,
): readonly WriteGuard[] {
  const names = new Set((manifest.entities ?? []).map((e) => e.name));
  const guards: WriteGuard[] = [];
  // First: a state value the caller may not write is refused before any other guard reads it as a
  // fact. Otherwise a `PATCH {"state":"paid"}` from `sent` reaches `invoice_locked … void it
  // instead`, which is true and is not the remedy — the state moves through `mark_paid`.
  for (const wf of Object.values(manifest.workflows ?? {})) {
    if (wf.kind !== "entityLifecycle" || !names.has(wf.entity)) continue;
    guards.push(
      lifecycleStateGuard({
        entity: wf.entity,
        stateField: wf.stateField,
        initialState: wf.initialState,
        transitions: wf.transitions.map((t) => ({
          name: t.name,
          from: Array.isArray(t.from) ? [...t.from] : [t.from],
          to: t.to,
        })),
      }),
    );
  }
  if (names.has("Currency")) guards.push(currencyPrecisionGuard());
  // A debit note names the invoice it adjusts (ADR-0539), wherever the manifest declares one.
  if (
    declaresField(manifest, "Invoice", "debit_note_of") &&
    declaresField(manifest, "Invoice", "document_type")
  ) {
    guards.push(debitNoteReferenceGuard());
  }
  // An ordinary invoice may name the invoice it follows (ADR-0556), the UAE further charge's link.
  if (
    declaresField(manifest, "Invoice", "preceding_invoice_id") &&
    declaresField(manifest, "Invoice", "document_type")
  ) {
    guards.push(precedingInvoiceGuard());
  }
  // Every money amount a client writes is a whole minor unit of its own currency (ADR-0528), now
  // that the column holds three decimals and no longer refuses a USD 10.005 by itself.
  const moneyIndex = moneyFieldIndexFromManifest(manifest);
  if (moneyIndex.size > 0) {
    guards.push(
      moneyMinorUnitGuard({
        index: moneyIndex,
        ...(settingsStore !== undefined
          ? {
              resolveFunctionalCurrency: async (tenantId: string) =>
                (await settingsStore.get(tenantId)).defaults?.currency,
            }
          : {}),
      }),
    );
  }
  if (names.has("JournalEntry") && names.has("JournalLine")) {
    // A caller may not take a number the remittance posting reserves (ADR-0480): first, so a
    // reserved number is answered as that before the posting rules read the entry.
    if (taxRemittanceWiring(manifest) !== null) guards.push(reservedRemittanceEntryNumberGuard());
    guards.push(
      journalPostingGuard({
        ...(postingPeriodsOf(manifest) !== undefined ? { postingPeriods: {} } : {}),
        // The functional currency's minor unit is the tolerance a converted line is held to (ADR-0528).
        ...(settingsStore !== undefined
          ? {
              resolveFunctionalCurrency: async (tenantId: string) =>
                (await settingsStore.get(tenantId)).defaults?.currency,
            }
          : {}),
      }),
      // With no lifecycle the guard's own default stands: its `posted → reversed` plain update is the
      // route a lifecycle-less entry is reversed by, so `reverse it instead` is real there.
      postedEntryImmutabilityGuard(
        {},
        hasLifecycle(manifest, "JournalEntry")
          ? correctionHints(manifest, "JournalEntry", ["posted", "reversed"], {
              reverse: "reverse it instead",
            })
          : undefined,
      ),
    );
  }
  // The locked documents are declared once in `LOCKED_DOCUMENT_SPECS` (ADR-0480); each call below
  // pushes one spec's guards in its position, since other guards sit between some of them.
  guards.push(...lockedDocumentGuardsFor(manifest, names, "Invoice"));
  guards.push(...lockedDocumentGuardsFor(manifest, names, "TaxReturn"));
  // A paid return's remittance entry is reversed by the return, so the two move together.
  const remittance = taxRemittanceWiring(manifest);
  if (remittance !== null) guards.push(taxRemittanceJournalReverseGuard({ wiring: remittance }));
  guards.push(...lockedDocumentGuardsFor(manifest, names, "SalesOrder"));
  guards.push(...lockedDocumentGuardsFor(manifest, names, "PurchaseOrder"));
  guards.push(...lockedDocumentGuardsFor(manifest, names, "Bill"));
  guards.push(...lockedDocumentGuardsFor(manifest, names, "Payment"));
  // Payment allocation (ADR-0468): a payment names at most one document, only one its direction
  // settles, and never carries a negative amount. **Immediately after the lock**, so a write to a
  // completed or refunded payment answers `payment_locked` — the true and complete answer there —
  // before this guard reads it. Neither under `allowUncoveredSettlement`, which waives coverage of a
  // document's total and is a different defect, nor gated on the ledger: the application effects
  // settle documents with no GL wired, and one payment naming two documents would settle both.
  const allocation = paymentAllocationShape(manifest);
  if (allocation !== null) guards.push(paymentAllocationGuard(allocation));
  // A payment recording a bank statement line moves the line's money, and an imported line holds
  // still (ADR-0504). After the allocation guard, so a payment both mis-allocated and mismatched
  // answers the allocation first, which names the document it was about.
  if (bankLineMatchWired(manifest)) {
    const sharesWired = paymentBankLinesWired(manifest);
    guards.push(
      bankLineMatchGuard({ sharesWired }),
      bankStatementLineFixedGuard(),
      bankAccountLedgerGuard(),
      ...(sharesWired ? [paymentBankLineGuard()] : []),
    );
  }
  // A statement's stated balances hold still once written (ADR-0594).
  if (bankStatementsWired(manifest)) guards.push(bankStatementGuard());
  if (paymentFeeWired(manifest)) guards.push(paymentFeeGuard());
  // A refund's payout is named only on a refunded payment (ADR-0658).
  if (paymentRefundPayoutWired(manifest)) guards.push(paymentRefundPayoutGuard());
  // A card payment's reference is the processor's transaction id, recorded once (ADR-0630).
  if (paymentReferenceWired(manifest)) guards.push(paymentReferenceGuard());
  guards.push(...lockedDocumentGuardsFor(manifest, names, "WhtCertificate"));
  guards.push(...lockedDocumentGuardsFor(manifest, names, "FiscalPeriod"));
  // A document may not enter its settled state while completed payments do not cover its total.
  // Built from `SETTLEMENT_COVERAGE_DOCUMENTS` rather than listed again here, so the guards that
  // exist and the boot survey's claim about which documents are covered read **one** declaration.
  //
  // Gated on `Payment` as well as the document, which every settlement effect below is too: with no
  // Payment entity there is nothing to read, so the guard would drain an entity the manifest does
  // not declare — harmless on the in-memory store and a missing table on `--store pg-columns`.
  //
  // **Last, and the order is load-bearing rather than incidental** — measured live, because the
  // first version of this had it the other way round and the comment claimed this one. A plain
  // `PATCH {"state":"paid"}` on an invoice in `sent` satisfies *both* guards: `sent` is one of
  // Invoice's locked states, so the edit is refused whatever the coverage. Coverage-first answered
  // `uncovered_settlement: 70.00 of 120.00 still owed`, whose remedy — record the payment — would
  // **not** let that PATCH through, because the locked guard would then refuse it. ADR-0334's rule
  // is that naming a fix which cannot work is worse than naming none. Locked-first answers
  // `invoice_locked … void it instead`, which is true and complete.
  //
  // Everything this guard is for still reaches it, which is why last costs nothing: a `transition`
  // (the locked guard returns null on that operation by design, so `mark_paid` lands here), a
  // `create`, an update from an unlocked state — `draft` is Invoice's only one, and `draft → paid`
  // is no declared transition — and, on `Bill`, an update from `draft`, its one unlocked state.
  // The state PATCHes in this paragraph are answered by the lifecycle guard at the head of the list
  // now; the order between these two is still observable on a write raising a paid invoice's total.
  //
  // `stateField` comes from the entity's own lifecycle rather than from the guard's `state`
  // fallback, and that is a correctness fix rather than a generalisation: the guard reads the field
  // by name, so on a manifest whose lifecycle drives `status` — which `validateWorkflows` accepts,
  // and which is the normal shape for `Opportunity.stage`, `WorkOrder.status` and
  // `Enrollment.status` — it read `after["state"]`, got `undefined`, and returned `null` for every
  // write **while the boot survey went on naming the entity as guarded**. ADR-0337's falsely-true
  // direction on the one surface built to make the gap legible. Reachable from a tenant's own
  // activated manifest, which is the path this guard is wired into. An entity with no lifecycle
  // keeps the fallback, because a plain `PATCH {"state":…}` is exactly what it is for.
  if (!allowUncoveredSettlement) {
    for (const doc of paymentSettlementDocuments(manifest)) {
      const stateField = lifecycleStateField(manifest, doc.entity);
      // Withholding reduces what is owed only where an effect stamps it: a caller-written figure —
      // a manifest with no tax codes, or a deployment passing its own effects — would otherwise let
      // `mark_paid` through with nothing paid by typing the withholding equal to the total.
      const { withholdingField, ...rest } = doc;
      const withholding =
        withholdingField !== undefined && isStamped(stamps, doc.entity, withholdingField)
          ? { withholdingField }
          : {};
      const config = { ...rest, ...withholding };
      guards.push(
        settlementCoverageGuard(stateField === null ? config : { ...config, stateField }),
      );
    }
  }
  // Stock: the movement ledger is append-only, a posted goods receipt is locked (it may only be
  // cancelled, which takes back what it received, and a cancelled one is final so its entry number
  // cannot recur), and a bill matched to order lines is checked against them on approval.
  const inventory = inventoryShape(manifest);
  if (inventory.ledger) guards.push(stockMovementLedgerGuard());
  // Opening stock is valued once per item and warehouse, and never changed (ADR-0594).
  if (inventoryOpeningWired(manifest)) guards.push(inventoryOpeningBalanceGuard());
  // What moved and who moved it (ADR-0522): lot, expiry and serials against the item's tracking, a
  // transfer-in against the transfer-out it names, a disbursement's recipient and a destruction's
  // witness; and one active custody location per employee. Each group only where the manifest has
  // its fields, so a tenant's own manifest without them is not refused over them.
  const trace = stockTraceShape(manifest);
  if (inventory.ledger && (trace.tracking || trace.pairing || trace.samples))
    guards.push(stockMovementTraceGuard(trace));
  if (trace.custody) guards.push(custodyLocationGuard());
  if (inventory.goodsReceipt) {
    guards.push(
      lockedDocumentGuard({
        entity: "GoodsReceipt",
        stateField: "status",
        lockedStates: ["posted", "cancelled"],
        allowedUpdateTransitions: { posted: ["cancelled"] },
        lockedError: "goods_receipt_locked",
        noun: "posted goods receipt",
        nounByState: { cancelled: "cancelled goods receipt" },
        hintByState: {
          posted: "set its status to 'cancelled' instead, which takes back what it received",
          cancelled: "record a new goods receipt instead",
        },
      }),
    );
  }
  if (inventory.billMatch) {
    guards.push(
      threeWayMatchGuard({
        ...inventoryConfigFor(settingsStore),
        receiptsCreditGrni: inventory.goodsReceipt,
      }),
    );
  }
  // ── pack-erp-pharma (ADR-0533) ── Good Distribution Practice over the pack's companions: last, so
  // a write the core rules refuse (a locked document, a movement with no lot) answers that first.
  if (pharmaDistributionWired(manifest)) {
    // ADR-0542: where the manifest keeps the stored batch balance, the guards read it, and a stock
    // level set by hand for a pharmaceutical item — the one batchless path left — is refused.
    const storedLotBalances = pharmaLotBalanceWired(manifest);
    guards.push(
      ...pharmaDistributionGuards({ ...(clock !== undefined ? { clock } : {}), storedLotBalances }),
    );
    if (storedLotBalances) guards.push(pharmaStockLevelGuard());
  }
  // Pack serialisation (ADR-0543): which packs, after ADR-0533 has decided which batch.
  if (pharmaSerialisationWired(manifest))
    guards.push(...pharmaSerialisationGuards(clock !== undefined ? { clock } : {}));
  // SSCC cases and pallets (ADR-0549): packing, stacking and loading a unit onto a shipment.
  if (pharmaAggregationWired(manifest))
    guards.push(...pharmaAggregationGuards(clock !== undefined ? { clock } : {}));
  // ── end pack-erp-pharma ──
  // ── pack-erp-pharma pharmacovigilance (ADR-0544) ── deadlines, four eyes, lateness with a reason.
  if (pharmacovigilanceWired(manifest))
    guards.push(...pharmacovigilanceGuards(clock !== undefined ? { clock } : {}));
  // ── end pack-erp-pharma pharmacovigilance ──
  // ── recruiting (ADR-0564) ── one application per candidate per opening, open openings only,
  // readable screening rules, and the pool only with consent.
  if (recruitingWired(manifest)) guards.push(...recruitingGuards());
  // ── end recruiting ──
  // ── payroll (ADR-0606) ── facts checked by the module, one open run per period, four-eyes
  // approval, read-only payslips.
  if (payrollWired(manifest))
    guards.push(...payrollGuards(payrollSignIns !== undefined ? { signIns: payrollSignIns } : {}));
  // ── end payroll ──
  return guards;
}

/** The inventory postings' account codes and stock policy, read from the tenant's settings. */
function inventoryConfigFor(settingsStore: SettingsStore | undefined): InventoryConfig {
  if (settingsStore === undefined) return {};
  return {
    resolveAccountCodes: async (tenantId) => {
      const f = (await settingsStore.get(tenantId)).finance ?? {};
      return {
        ...(f.inventoryAccountCode !== undefined ? { inventory: f.inventoryAccountCode } : {}),
        ...(f.cogsAccountCode !== undefined ? { cogs: f.cogsAccountCode } : {}),
        ...(f.grniAccountCode !== undefined ? { grni: f.grniAccountCode } : {}),
        ...(f.inventoryVarianceAccountCode !== undefined
          ? { variance: f.inventoryVarianceAccountCode }
          : {}),
        ...(f.expenseAccountCode !== undefined ? { expense: f.expenseAccountCode } : {}),
        ...(f.sampleDisbursementAccountCode !== undefined
          ? { sampleDisbursement: f.sampleDisbursementAccountCode }
          : {}),
        ...(f.inventoryWriteOffAccountCode !== undefined
          ? { writeOff: f.inventoryWriteOffAccountCode }
          : {}),
        ...(f.openingBalanceEquityAccountCode !== undefined
          ? { openingBalanceEquity: f.openingBalanceEquityAccountCode }
          : {}),
      };
    },
    resolvePolicy: async (tenantId) =>
      inventoryPolicyFrom((await settingsStore.get(tenantId)).inventory),
  };
}

/**
 * The fields the default effects stamp onto the document that triggered them. Each name is the one
 * handed to the effect's own config below, so the stamp list and the effect read one constant.
 */
const STAMPED_BOOKING_RATE_FIELD = "booking_rate";
const STAMPED_WITHHOLDING_FIELD = "withholding_total";
const STAMPED_RECEIVED_QUANTITY_FIELD = "received_quantity";
const STAMPED_PAID_AT_FIELD = "paid_at";

/**
 * The posting-period rule reads a fiscal period's dates and status by name, as a filter. A tenant's
 * own manifest may declare a `FiscalPeriod` without them, and there the typed store refuses a filter
 * on a column it does not have — which would refuse every posting the deployment makes. Such a
 * calendar cannot be resolved from a date, so it gets no date rule; a named period's own status is
 * still checked by the guard.
 */
function postingPeriodsOf(manifest: Manifest): Record<string, never> | undefined {
  const period = (manifest.entities ?? []).find((e) => e.name === "FiscalPeriod");
  if (period === undefined) return undefined;
  const fields = new Set(resolvedFields(period, manifest.traits ?? []).map((f) => f.name));
  return ["start_date", "end_date", "status"].every((f) => fields.has(f)) ? {} : undefined;
}

/**
 * Whether the entity resolves to a field of this name. An effect that stamps a field the entity
 * does not declare writes a JSONB key on `--store pg` and nothing at all on `--store pg-columns`,
 * so a stamp is wired only where the served table has the column.
 */
/**
 * The documents a manifest's payments settle: `SETTLEMENT_COVERAGE_DOCUMENTS`' entries whose
 * document the manifest declares, and none where it declares no `Payment` (ADR-0468).
 *
 * Every payment-settlement site in this file derives from this — the coverage guards, the settlement
 * posting's `settledDocuments`, the two application effects, the bill void's refusal, the FX
 * revaluation's and the aging report's payment reads — so which reference settles which document,
 * and by which direction, is stated once. Exported so a test can hold it against the allocation
 * guard's references in both directions.
 */
export function paymentSettlementDocuments(
  manifest: Manifest,
): readonly SettlementCoverageConfig[] {
  const names = new Set((manifest.entities ?? []).map((e) => e.name));
  return names.has("Payment") ? settlementDocumentsFor(names) : [];
}

/**
 * One document's spec from {@link paymentSettlementDocuments}, as the fold reads it; null if not
 * settled. Membership is the filtered list's; the projection is `paymentSettlementSpecOf`'s, so the
 * spec has one spelling.
 */
function settlementSpecIn(
  documents: readonly SettlementCoverageConfig[],
  entity: string,
): PaymentSettlementSpec | null {
  return documents.some((d) => d.entity === entity) ? paymentSettlementSpecOf(entity) : null;
}

/**
 * The per-document facts a payment-settlement site needs beyond the declaration, keyed by the
 * declaration's entity. A table and not a second declaration: which documents are settled, through
 * which reference and by which direction is `SETTLEMENT_COVERAGE_DOCUMENTS`' alone. A declared
 * document with no entry here is a build fault, so {@link settlementFactsOf} throws rather than
 * leaving it unsettled — the silent `continue` this replaced would have given a third document a
 * coverage guard and a posting but no auto-settle, no refund reopen and no FX revaluation.
 */
const SETTLEMENT_DOCUMENT_FACTS: Readonly<
  Record<
    string,
    {
      readonly settleableStates: readonly string[];
      readonly reopenState: string;
      readonly fxSide: "ar" | "ap";
      readonly fxCreditNote?: {
        readonly typeField: string;
        readonly typeValue: string;
        readonly refField: string;
        readonly creditedStates: readonly string[];
      };
    }
  >
> = {
  Invoice: {
    settleableStates: ["sent", "overdue"],
    reopenState: "sent",
    fxSide: "ar",
    // The aging report's grouping (`creditNote` on its AR section), so the two agree.
    fxCreditNote: {
      typeField: "document_type",
      typeValue: "credit_note",
      refField: "credit_note_of",
      creditedStates: ["void"],
    },
  },
  Bill: { settleableStates: ["approved", "overdue"], reopenState: "approved", fxSide: "ap" },
};

function settlementFactsOf(entity: string): (typeof SETTLEMENT_DOCUMENT_FACTS)[string] {
  const facts = SETTLEMENT_DOCUMENT_FACTS[entity];
  if (facts === undefined)
    throw new Error(
      `SETTLEMENT_COVERAGE_DOCUMENTS declares ${entity}, which compile.ts has no settlement facts for`,
    );
  return facts;
}

function declaresField(manifest: Manifest, entityName: string, field: string): boolean {
  const entity = (manifest.entities ?? []).find((e) => e.name === entityName);
  return (
    entity !== undefined &&
    resolvedFields(entity, manifest.traits ?? []).some((f) => f.name === field)
  );
}

/** The entity's lifecycle as the manifest declares it, or null when it has none (ADR-0475). */
function lifecycleOf(
  manifest: Manifest,
  entity: string,
): {
  readonly states: readonly string[];
  readonly transitions: readonly { readonly name: string; readonly to: string }[];
} | null {
  for (const wf of Object.values(manifest.workflows ?? {})) {
    if (wf.kind !== "entityLifecycle" || wf.entity !== entity) continue;
    return {
      states: wf.states.map((st) => st.name),
      transitions: wf.transitions.map((t) => ({ name: t.name, to: t.to })),
    };
  }
  return null;
}

/**
 * The states a document's `void` transition reaches, read off its lifecycle rather than spelled: the
 * set a report excludes as cancelled. Empty when the lifecycle declares no `void` transition, which
 * leaves such a report counting every document — the behaviour of a deployment with no way to void one.
 */
function voidedStatesOf(manifest: Manifest, entity: string): readonly string[] {
  const lifecycle = lifecycleOf(manifest, entity);
  if (lifecycle === null) return [];
  return [...new Set(lifecycle.transitions.filter((t) => t.name === "void").map((t) => t.to))];
}

/**
 * The control-line description the bill recognition entry carries. Exported because a maintenance
 * reader identifying that line in a stored entry must use the spelling the effect wrote.
 */
export const BILL_CONTROL_DESCRIPTION = "Bill — accounts payable";

function isStamped(stamps: readonly EffectStamp[], entity: string, field: string): boolean {
  return stamps.some((s) => s.entity === entity && s.field === field);
}

/**
 * The fields the default write effects stamp on a document, for this manifest. Derived by building
 * the effects and keeping only the stamp half, so the list cannot describe a set of effects other
 * than the one that runs.
 */
export function defaultEffectStamps(manifest: Manifest): readonly EffectStamp[] {
  return defaultWriteEffectsWithStamps(manifest).stamps;
}

/** Effects inferred from the manifest's shape, with what they stamp; opt out by passing `writeEffects: []`. */
function defaultWriteEffectsWithStamps(
  manifest: Manifest,
  clock?: { now(): Date },
  settingsStore?: SettingsStore,
): { readonly effects: readonly WriteEffect[]; readonly stamps: readonly EffectStamp[] } {
  const names = new Set((manifest.entities ?? []).map((e) => e.name));
  const effects: WriteEffect[] = [];
  const stamps: EffectStamp[] = [];
  const clockOpt = clock !== undefined ? { clock } : {};
  // Every posting an effect writes is checked against the period its date falls in.
  const periodsOpt = postingPeriodsOf(manifest) !== undefined ? { periods: {} } : {};
  const hasGl = names.has("JournalEntry") && names.has("JournalLine") && names.has("LedgerAccount");
  // Which documents payments settle, through which reference and by which direction: the one
  // declaration, filtered to this manifest. Every payment site below reads it (ADR-0468).
  const settlementDocuments = paymentSettlementDocuments(manifest);
  const billSettlement = settlementSpecIn(settlementDocuments, "Bill");
  // Maps the tenant's finance settings to an effect's account-code resolver.
  const codeResolver = <T>(pick: (f: NonNullable<TenantSettings["finance"]>) => T) =>
    settingsStore === undefined
      ? {}
      : {
          resolveAccountCodes: async (tenantId: string) =>
            pick((await settingsStore.get(tenantId)).finance ?? {}),
        };
  // The tenant's functional (reporting) currency, from defaults.currency.
  const functionalResolver =
    settingsStore === undefined
      ? {}
      : {
          resolveFunctionalCurrency: async (tenantId: string) =>
            (await settingsStore.get(tenantId)).defaults?.currency,
        };
  // Multi-currency booking-rate capture is possible only when the rate tables exist.
  const hasFx = names.has("Currency") && names.has("ExchangeRate");
  // Line-level tax codes drive a per-code recognition split only when TaxCode exists.
  const hasTaxCodes = names.has("TaxCode");
  // Exactly the condition under which recognition stamps `withholding_total` below, and so the one
  // under which the field is a server fact rather than a figure the caller typed: only then may
  // what is owed be read as total less it. One constant per document drives the stamp, the stamp
  // list, settlement, refund-reopen, FX revaluation and (through `isStamped`) the coverage guard and
  // aging, so none of them can read the control as net while another reads it as gross. Where the
  // document carries withholding and does not declare the field, recognition refuses
  // `withholding_unrecorded` rather than posting a net control with nowhere to record the
  // difference: on `--store pg-columns` the stamp would be dropped and the document could never
  // settle. That is a deliberate change on `--store pg` too, where the stamp used to land as an
  // undeclared JSONB key and an Invoice override omitting the field still settled — such a
  // manifest now refuses to send a withheld invoice, so both stores answer one way.
  const invoiceWithholdingStamped =
    names.has("Invoice") &&
    hasGl &&
    hasTaxCodes &&
    names.has("InvoiceLine") &&
    declaresField(manifest, "Invoice", STAMPED_WITHHOLDING_FIELD);
  const billWithholdingStamped =
    names.has("Bill") &&
    hasGl &&
    hasTaxCodes &&
    names.has("BillLine") &&
    declaresField(manifest, "Bill", STAMPED_WITHHOLDING_FIELD);
  // Keyed by entity and throwing on any other, so a third settled document cannot inherit Bill's
  // answer by falling through a ternary.
  const withholdingStampedOf = (entity: string): boolean => {
    if (entity === "Invoice") return invoiceWithholdingStamped;
    if (entity === "Bill") return billWithholdingStamped;
    throw new Error(`no withholding stamp is decided for ${entity}`);
  };
  // Tax determination from the tenant's declared jurisdiction and its rules, where the manifest
  // declares both and there is a settings store for the tenant to declare the jurisdiction in.
  const taxDetermination = (
    side: "sales" | "purchase",
    dateField: string,
  ): { determination?: TaxDeterminationConfig } =>
    settingsStore === undefined || !names.has("TaxRule") || !names.has("TaxJurisdiction")
      ? {}
      : {
          determination: {
            side,
            dateField,
            resolveJurisdictionCode: async (tenantId: string) =>
              (await settingsStore.get(tenantId)).finance?.defaultTaxJurisdiction,
            ...(side === "purchase"
              ? {
                  selfAssessedAccountRef: "tax_payable",
                  resolveSelfAssessedAccountCode: async (tenantId: string) =>
                    (await settingsStore.get(tenantId)).finance?.taxPayableAccountCode,
                }
              : {}),
          },
        };
  // Per-jurisdiction default tax accounts, from finance settings (jurisdiction → code).
  const jurisdictionResolver =
    settingsStore === undefined
      ? {}
      : {
          resolveJurisdictionAccounts: async (tenantId: string) =>
            (await settingsStore.get(tenantId)).finance?.taxAccountsByJurisdiction ?? {},
        };

  // The rate a foreign-currency document posts at, where the manifest declares the rate tables: its
  // own stamped booking rate, else the rate on its date — and refused by name, for a tenant that has
  // declared its functional currency, when there is none.
  const postingFx = (dateField: string): { fx?: PostingFxConfig } =>
    hasFx
      ? { fx: { dateField, bookingRateField: STAMPED_BOOKING_RATE_FIELD, ...functionalResolver } }
      : {};

  if (names.has("JournalEntry") && names.has("JournalLine")) {
    effects.push(
      journalReversalEffect({
        ...clockOpt,
        ...periodsOpt,
        // A partial credit note reverses part of its invoice's recognition and leaves it posted.
        partialReversals: [{ sourceSuffix: "-AR", reversalSuffix: "-CN-GL" }],
      }),
    );
  }
  if (names.has("Invoice")) {
    effects.push(
      invoiceVoidCreditNoteEffect({
        ...(names.has("InvoiceLine") ? { lineEntity: "InvoiceLine" } : {}),
        ...(invoiceWithholdingStamped ? { withholdingField: STAMPED_WITHHOLDING_FIELD } : {}),
        ...clockOpt,
      }),
    );
    if (hasGl) {
      // Recognition (tax-split): invoice issued → debit AR; credit revenue + tax payable.
      effects.push(
        recognitionGlPostingEffect({
          entity: "Invoice",
          triggerState: "sent",
          controlSide: "debit",
          sourceValue: "invoice",
          entrySuffix: "-AR",
          numberField: "invoice_number",
          // A credit note sent through the API posts the mirror of a sale; one a void issued is
          // created in `sent` by the void itself, which runs no effects, and posts as `-CN-GL`.
          contraDocumentType: { field: "document_type", value: "credit_note" },
          ...postingFx("issue_date"),
          controlAccountRef: "accounts_receivable",
          netAccountRef: "revenue",
          taxAccountRef: "tax_payable",
          controlDescription: "Invoice — accounts receivable",
          netDescription: "Invoice — revenue",
          taxDescription: "Invoice — tax payable",
          ...(hasTaxCodes && names.has("InvoiceLine")
            ? {
                taxLines: {
                  entity: "InvoiceLine",
                  refField: "invoice_id",
                  netField: "line_total",
                  // The receivable `whtCertificateClearingEffect` later credits, so the two agree.
                  withholdingAccountRef: "wht_receivable",
                  ...taxDetermination("sales", "issue_date"),
                },
                ...(invoiceWithholdingStamped
                  ? { stampWithholdingField: STAMPED_WITHHOLDING_FIELD }
                  : {}),
                ...jurisdictionResolver,
              }
            : {}),
          ...clockOpt,
          ...periodsOpt,
          ...codeResolver((f) => ({
            ...(f.arAccountCode !== undefined ? { control: f.arAccountCode } : {}),
            ...(f.revenueAccountCode !== undefined ? { net: f.revenueAccountCode } : {}),
            ...(f.taxPayableAccountCode !== undefined ? { tax: f.taxPayableAccountCode } : {}),
            ...(f.whtReceivableAccountCode !== undefined
              ? { withholding: f.whtReceivableAccountCode }
              : {}),
          })),
        }),
      );
      // AR reversal on credit-note issuance: the mirror of the recognition entry above, tax included.
      effects.push(
        creditNoteGlPostingEffect({
          // The mirror of the recognition entry: its accounts are the ones recognition resolved, so
          // this effect resolves none of its own (ADR-0475 deleted the two-line pair that did).
          recognitionEntrySuffix: "-AR",
          // Only which currency the functional amounts are in, so a partial credit rounds them to its
          // minor unit (ADR-0528); the rate is recognition's own, read off the mirrored lines.
          ...(hasFx ? { fx: { ...functionalResolver } } : {}),
          ...clockOpt,
          ...periodsOpt,
        }),
      );
      if (invoiceWithholdingStamped)
        stamps.push({ entity: "Invoice", field: STAMPED_WITHHOLDING_FIELD });
      // Capture the booking rate at issue so period-close revaluation is exact.
      if (hasFx) {
        effects.push(
          bookingRateStampEffect({
            entity: "Invoice",
            triggerState: "sent",
            dateField: "issue_date",
            bookingRateField: STAMPED_BOOKING_RATE_FIELD,
            ...clockOpt,
            ...functionalResolver,
          }),
        );
        stamps.push({ entity: "Invoice", field: STAMPED_BOOKING_RATE_FIELD });
      }
    }
  }
  if (names.has("Bill") && hasGl) {
    // Recognition (tax-split): bill approved → credit AP; debit expense + input tax.
    effects.push(
      recognitionGlPostingEffect({
        entity: "Bill",
        triggerState: "approved",
        controlSide: "credit",
        sourceValue: "bill",
        entrySuffix: "-GL",
        numberField: "bill_number",
        ...postingFx("bill_date"),
        controlAccountRef: "accounts_payable",
        netAccountRef: "expense",
        taxAccountRef: "tax_input",
        controlDescription: BILL_CONTROL_DESCRIPTION,
        netDescription: "Bill — expense",
        taxDescription: "Bill — input tax",
        ...(hasTaxCodes && names.has("BillLine")
          ? {
              taxLines: {
                entity: "BillLine",
                refField: "bill_id",
                netField: "amount",
                // Tax withheld from a vendor is owed to the authority: a liability, not input tax.
                withholdingAccountRef: "wht_payable",
                ...taxDetermination("purchase", "bill_date"),
              },
              ...(billWithholdingStamped
                ? { stampWithholdingField: STAMPED_WITHHOLDING_FIELD }
                : {}),
              ...jurisdictionResolver,
            }
          : {}),
        ...clockOpt,
        ...periodsOpt,
        ...codeResolver((f) => ({
          ...(f.apAccountCode !== undefined ? { control: f.apAccountCode } : {}),
          ...(f.expenseAccountCode !== undefined ? { net: f.expenseAccountCode } : {}),
          ...(f.taxInputAccountCode !== undefined ? { tax: f.taxInputAccountCode } : {}),
          ...(f.whtPayableAccountCode !== undefined
            ? { withholding: f.whtPayableAccountCode }
            : {}),
        })),
      }),
    );
    if (billWithholdingStamped) stamps.push({ entity: "Bill", field: STAMPED_WITHHOLDING_FIELD });
    // A bill voided after approval reverses the entry its approval posted.
    effects.push(
      postingReversalEffect({
        entity: "Bill",
        fromStates: ["approved", "overdue"],
        toState: "void",
        numberField: "bill_number",
        sourceSuffix: "-GL",
        reversalSuffix: "-VOID",
        sourceLabel: "bill",
        ...(billSettlement !== null ? { refuseWhileSettledBy: billSettlement } : {}),
        ...clockOpt,
        ...periodsOpt,
      }),
    );
    if (hasFx) {
      effects.push(
        bookingRateStampEffect({
          entity: "Bill",
          triggerState: "approved",
          dateField: "bill_date",
          bookingRateField: STAMPED_BOOKING_RATE_FIELD,
          ...clockOpt,
          ...functionalResolver,
        }),
      );
      stamps.push({ entity: "Bill", field: STAMPED_BOOKING_RATE_FIELD });
    }
  }
  // Payment-driven settlement (supports partial payments + realized FX gain/loss).
  const shareOpt = paymentBankLinesWired(manifest) ? { shareEntity: PAYMENT_BANK_LINE_ENTITY } : {};
  // ADR-0649: a card payment's cash waits in the gateway clearing account until its payout is
  // recorded on the payment — only where the manifest's Payment declares the field to record it in,
  // since otherwise nothing could ever move it out.
  const payoutRecorded =
    (manifest.entities ?? [])
      .find((e) => e.name === "Payment")
      ?.fields.some((f) => f.name === "payout_reference") === true;
  const clearingCode = (f: { paymentGatewayClearingAccountCode?: string }) =>
    payoutRecorded && f.paymentGatewayClearingAccountCode !== undefined
      ? { gatewayClearing: f.paymentGatewayClearingAccountCode }
      : {};
  const cashCodeResolver = codeResolver((f) => ({
    ...(f.cashAccountCode !== undefined ? { cash: f.cashAccountCode } : {}),
    ...clearingCode(f),
  }));
  if (names.has("Payment") && hasGl) {
    effects.push(
      paymentSettlementGlPostingEffect({
        ...postingFx("paid_at"),
        ...shareOpt,
        settledDocuments: settlementDocuments.map((d) => ({
          refField: d.refField,
          entity: d.entity,
          settledBy: d.settledBy,
        })),
        ...clockOpt,
        ...periodsOpt,
        ...codeResolver((f) => ({
          ...(f.cashAccountCode !== undefined ? { cash: f.cashAccountCode } : {}),
          ...(f.arAccountCode !== undefined ? { ar: f.arAccountCode } : {}),
          ...(f.apAccountCode !== undefined ? { ap: f.apAccountCode } : {}),
          ...(f.fxGainLossAccountCode !== undefined ? { fx: f.fxGainLossAccountCode } : {}),
          ...(f.bankChargesAccountCode !== undefined
            ? { bankCharges: f.bankChargesAccountCode }
            : {}),
          ...(f.expenseAccountCode !== undefined ? { expense: f.expenseAccountCode } : {}),
          ...clearingCode(f),
        })),
      }),
      // A refund takes the money back, so it reverses the settlement the completion posted.
      postingReversalEffect({
        entity: "Payment",
        fromStates: ["completed"],
        toState: "refunded",
        numberField: "payment_number",
        sourceSuffix: "-SETTLE",
        reversalSuffix: "-REFUND",
        sourceLabel: "payment",
        ...clockOpt,
        ...periodsOpt,
      }),
    );
    // A completed payment linked afterwards to a bank statement line — its own reference filled in
    // (ADR-0507), or a share of another line added (ADR-0508) — moves its cash to where its lines say,
    // and a refund reverses every such move, so the money leaves the accounts it is in.
    const bankLinks = names.has(BANK_LINE_ENTITY) && names.has(BANK_ACCOUNT_ENTITY);
    if (bankLinks) {
      effects.push(
        bankCashPlacementEffect({ ...clockOpt, ...periodsOpt, ...shareOpt, ...cashCodeResolver }),
      );
    }
    if (payoutRecorded) {
      effects.push(gatewayPayoutCashEffect({ ...clockOpt, ...periodsOpt, ...cashCodeResolver }));
    }
    // One reversal for every `-BANK` move, whichever effect posted it.
    if (bankLinks || payoutRecorded) {
      effects.push(bankCashPlacementReversalEffect({ ...clockOpt, ...periodsOpt }));
    }
  }
  // Per-document application: a completed payment linked to an invoice/bill
  // accumulates and auto-settles the document once fully covered. One per declared document, in
  // the declaration's order (Invoice, then Bill), each counting only payments of its `settledBy`.
  for (const doc of settlementDocuments) {
    const states = settlementFactsOf(doc.entity);
    const withholdingStamped = withholdingStampedOf(doc.entity);
    effects.push(
      paymentApplicationEffect({
        documentEntity: doc.entity,
        refField: doc.refField,
        settledBy: doc.settledBy,
        settleableStates: states.settleableStates,
        paidAtField: STAMPED_PAID_AT_FIELD,
        ...(withholdingStamped ? { withholdingField: STAMPED_WITHHOLDING_FIELD } : {}),
        refundedState: "refunded",
        reopenState: states.reopenState,
        // A refund re-opens a past-due document as overdue, where its lifecycle has the state and
        // the document a due date to compare; otherwise into `reopenState` as before (ADR-0475).
        ...(lifecycleOf(manifest, doc.entity)?.states.includes("overdue") === true &&
        declaresField(manifest, doc.entity, "due_date")
          ? { overdueState: "overdue", dueDateField: "due_date" }
          : {}),
        ...clockOpt,
      }),
    );
    stamps.push({ entity: doc.entity, field: STAMPED_PAID_AT_FIELD });
  }
  // Unrealized FX revaluation at period close: when a FiscalPeriod closes, revalue every
  // open foreign-currency receivable/payable to the period-end rate and post one balanced
  // adjusting entry. Needs the GL, the fiscal calendar, the FX rate tables, and at least
  // one of Invoice/Bill to revalue.
  if (
    names.has("FiscalPeriod") &&
    hasGl &&
    names.has("Currency") &&
    names.has("ExchangeRate") &&
    (names.has("Invoice") || names.has("Bill"))
  ) {
    // One revalued side per declared document, its payment spec taken from the declaration and never
    // retyped. Filtered on the document alone (`settlementDocumentsFor`) rather than through
    // `paymentSettlementDocuments`, which also needs `Payment`: that is the gate this effect had
    // before the payment specs were derived, and keeping it keeps every manifest's revaluation as it
    // was.
    const fxDocuments = settlementDocumentsFor(names).map((doc) => {
      const facts = settlementFactsOf(doc.entity);
      return {
        entity: doc.entity,
        openStates: facts.settleableStates,
        payment: { refField: doc.refField, settledBy: doc.settledBy },
        side: facts.fxSide,
        ...(withholdingStampedOf(doc.entity)
          ? { withholdingField: STAMPED_WITHHOLDING_FIELD }
          : {}),
        ...(facts.fxCreditNote !== undefined ? { creditNote: facts.fxCreditNote } : {}),
      };
    });
    effects.push(
      unrealizedFxRevaluationEffect({
        documents: fxDocuments,
        ...(settingsStore !== undefined
          ? {
              resolveFunctionalCurrency: async (tenantId: string) =>
                (await settingsStore.get(tenantId)).defaults?.currency,
            }
          : {}),
        ...clockOpt,
        ...periodsOpt,
        ...codeResolver((f) => ({
          ...(f.unrealizedFxGainLossAccountCode !== undefined
            ? { fx: f.unrealizedFxGainLossAccountCode }
            : {}),
          ...(f.arAccountCode !== undefined ? { ar: f.arAccountCode } : {}),
          ...(f.apAccountCode !== undefined ? { ap: f.apAccountCode } : {}),
        })),
      }),
    );
  }
  // `FiscalPeriod.closed_at` is the server's record of when the period closed (ADR-0480): after the
  // revaluation, so a close the revaluation refuses rolls back with no stamp.
  const closedAt = periodClosedAtWiring(manifest);
  if (closedAt !== null) {
    effects.push(periodClosedAtStampEffect({ ...closedAt, ...clockOpt }));
    stamps.push({ entity: closedAt.entity, field: closedAt.field });
  }
  // WHT certificate clearing: confirming a certificate reclasses the withheld tax from a
  // receivable into an income-tax-recoverable credit (needs the GL).
  // Stock and its valuation (see `inventory.ts`): each posting is wired only where the manifest has
  // every entity and field it reads, so a tenant's own manifest lacking one gets no posting rather
  // than a refusal on every write.
  const inventory = inventoryShape(manifest);
  // The rate tables where the manifest declares them, so a foreign-currency item's stock postings
  // convert into the functional currency rather than carrying their amounts across at 1 (ADR-0475).
  const inventoryConfig: InventoryConfig = {
    ...clockOpt,
    ...periodsOpt,
    ...inventoryConfigFor(settingsStore),
    ...(hasFx ? { fx: { ...functionalResolver } } : {}),
  };
  // ── pack-erp-pharma (ADR-0549) ── the stored batch balance runs BEFORE core's stock postings, so
  // its batch lock is taken first and its floor is the one a pharmaceutical over-issue meets, alone
  // or in a race: 409 `pharma_lot_insufficient`, never core's 422 `stock_insufficient` from the
  // item's level. Measured live before the move: eight concurrent issues of 1 from a batch of 4
  // (the item's only batch) answered four 422 `stock_insufficient`, because the level's
  // compare-and-set refused the losers before the batch effect ran (ADR-0542 measured its race with
  // a second batch keeping the level above both takes). Lock order is batch, then level, on every
  // pharmaceutical path; a non-pharmaceutical item takes no batch lock.
  if (pharmaLotBalanceWired(manifest)) effects.push(pharmaLotBalanceEffect(clockOpt));
  // ── end pack-erp-pharma ──
  if (inventory.ledger) {
    effects.push(stockMovementEffect(inventoryConfig), stockLevelEditEffect(inventoryConfig));
    if (hasGl) effects.push(standardCostRevaluationEffect(inventoryConfig));
  }
  // Stock that predates inventory posting, given its opening value once (ADR-0594). The figures are
  // the effect's, so a client cannot send them.
  if (inventoryOpeningWired(manifest)) {
    effects.push(inventoryOpeningBalanceEffect(inventoryConfig));
    for (const field of INVENTORY_OPENING_STAMPED_FIELDS)
      stamps.push({ entity: INVENTORY_OPENING_ENTITY, field });
  }
  if (inventory.goodsReceipt && hasGl) {
    effects.push(
      goodsReceiptPostingEffect(inventoryConfig),
      goodsReceiptCancellationEffect(inventoryConfig),
    );
    // The receipt is the only writer of what was received. A client-written figure is what both
    // the receipt (outstanding = quantity − received) and the three-way match read, so typing it
    // on a draft line would let a bill approve against goods no receipt moved, and the receipt
    // then receive none of them.
    stamps.push({ entity: "PurchaseOrderLine", field: STAMPED_RECEIVED_QUANTITY_FIELD });
  }
  if (inventory.shipment && hasGl) effects.push(shipmentIssueEffect(inventoryConfig));
  if (inventory.billMatch && hasGl) {
    effects.push(
      grniClearingEffect(inventoryConfig),
      postingReversalEffect({
        entity: "Bill",
        fromStates: ["approved", "overdue"],
        toState: "void",
        numberField: "bill_number",
        sourceSuffix: "-GRNI",
        reversalSuffix: "-GRNI-VOID",
        sourceLabel: "bill",
        ...clockOpt,
        ...periodsOpt,
      }),
    );
  }
  // Tax remittance (ADR-0467): wired only where the manifest declares every field the posting reads
  // and stamps, and posting only for a tenant that set `finance.taxRemittancePosting: on_mark_paid`.
  // In order: the filing check, the posting on `paid`, and on `reverse_payment` the already-reversed
  // refusal before the reversal it guards, then the stamp clear.
  const remittance = taxRemittanceWiring(manifest);
  if (remittance !== null) {
    const remittanceConfig = {
      wiring: remittance,
      ...(settingsStore !== undefined ? { settingsStore } : {}),
      taxCodes: hasTaxCodes,
      ...clockOpt,
      ...periodsOpt,
    };
    // `reverse_payment` is part of the wiring, so a posted remittance always has its undo.
    effects.push(
      taxReturnFilingCheckEffect(remittanceConfig),
      taxRemittanceGlPostingEffect(remittanceConfig),
      taxRemittanceReversalCheckEffect(remittanceConfig),
      taxRemittanceReversalEffect(remittanceConfig),
      taxRemittanceStampClearEffect(remittanceConfig),
    );
    for (const field of TAX_RETURN_REMITTANCE_FIELDS.stamps)
      stamps.push({ entity: "TaxReturn", field });
  }
  if (names.has("WhtCertificate") && hasGl) {
    effects.push(
      whtCertificateClearingEffect({
        ...postingFx("issue_date"),
        ...clockOpt,
        ...periodsOpt,
        ...codeResolver((f) => ({
          ...(f.whtReceivableAccountCode !== undefined
            ? { whtReceivable: f.whtReceivableAccountCode }
            : {}),
          ...(f.taxRecoverableAccountCode !== undefined
            ? { taxRecoverable: f.taxRecoverableAccountCode }
            : {}),
        })),
      }),
      // A void certificate no longer evidences the credit, so voiding it reverses its clearing.
      postingReversalEffect({
        entity: "WhtCertificate",
        fromStates: ["confirmed"],
        toState: "void",
        numberField: "certificate_number",
        sourceSuffix: "-WHT",
        reversalSuffix: "-WHT-VOID",
        sourceLabel: "system",
        ...clockOpt,
        ...periodsOpt,
      }),
    );
  }
  // ── pack-erp-pharma (ADR-0533) ── a recall marks its batches and lists who received them; an
  // assessed excursion moves its batches' QA status.
  if (pharmaDistributionWired(manifest)) effects.push(...pharmaDistributionEffects(clockOpt));
  // ADR-0542's stored batch balance is pushed above, before core's stock postings (ADR-0549).
  // Pack serialisation (ADR-0543): a document's state change moves the packs it names; their state
  // fields are stamps a client cannot write.
  if (pharmaSerialisationWired(manifest)) {
    effects.push(...pharmaSerialisationEffects(clockOpt));
    stamps.push(...pharmaSerialisationStamps(manifest));
  }
  // Loading a case or pallet picks its packs; a shipment shipping or cancelled moves its units (ADR-0549).
  if (pharmaAggregationWired(manifest)) {
    effects.push(...pharmaAggregationEffects(clockOpt));
    stamps.push(...pharmaAggregationStamps(manifest));
  }
  // ── end pack-erp-pharma ──
  // ── pack-erp-pharma pharmacovigilance (ADR-0544) ── who triaged and reviewed, each submission's
  // due date, a late submission marked late, and a quality complaint's draft recall.
  if (pharmacovigilanceWired(manifest)) {
    effects.push(...pharmacovigilanceEffects(clockOpt));
    stamps.push(...PV_EFFECT_STAMPS);
  }
  // ── end pack-erp-pharma pharmacovigilance ──
  // ── recruiting (ADR-0564) ── screening a new application, the talent pool, anonymisation.
  if (recruitingWired(manifest)) {
    effects.push(
      ...recruitingEffects({
        ...clockOpt,
        ...(settingsStore !== undefined ? { settingsStore } : {}),
      }),
    );
    stamps.push(...RECRUITING_EFFECT_STAMPS);
  }
  // ── end recruiting ──
  // ── payroll (ADR-0606) ── the calculation, the posting, the payment and the reversal of a run,
  // and an end of service award.
  if (payrollWired(manifest)) {
    const accountSettings = [
      ...Object.values(PAYROLL_ACCOUNT_SETTINGS),
      ...Object.values(PAYROLL_LIABILITY_SETTINGS),
    ];
    effects.push(
      ...payrollEffects({
        ...clockOpt,
        ...periodsOpt,
        ...(hasFx ? { fx: { ...functionalResolver } } : {}),
        ...(settingsStore !== undefined
          ? {
              resolveAccountCodes: async (tenantId: string): Promise<PayrollAccountCodes> => {
                const f = ((await settingsStore.get(tenantId)).finance ?? {}) as Record<
                  string,
                  unknown
                >;
                return Object.fromEntries(
                  accountSettings.map((k) => [
                    k,
                    typeof f[k] === "string" ? (f[k] as string) : undefined,
                  ]),
                );
              },
            }
          : {}),
      }),
    );
    stamps.push(...PAYROLL_EFFECT_STAMPS);
  }
  // ── end payroll ──
  return { effects, stamps };
}

function buildSettingsDefaultPlans(manifest: Manifest): Map<string, SettingsDefaultPlan> {
  const plans = new Map<string, SettingsDefaultPlan>();
  for (const entity of manifest.entities ?? []) {
    const p = settingsDefaultPlan(entity);
    if (planHasSettingsDefaults(p)) plans.set(entity.name, p);
  }
  return plans;
}

/**
 * Entity → every operationId whose response can carry that entity's records,
 * read off the derived routes rather than computed from a list of action names.
 * That is the only form that can be right: a lifecycle transition's operationId
 * comes from the *manifest's workflow*, so a `(name: string) => string[]`
 * cannot name it, and the read-only convention this replaced
 * (`[<camel>.list, <camel>.read]`) left `create`, `update`, `delete` and every
 * transition out of the redaction registry — so a credential with update
 * permission read any record's `phi` fields by issuing a no-op PATCH.
 *
 * **Every** operation serving the entity goes in, with no exclusions. Redaction
 * is a no-op on a body that has no such key, so a 204 delete and an
 * association `{count}` cost nothing, while deciding per action whether its
 * response carries a record is the judgement call that produced the defect.
 */
/**
 * Which shape each entity action's response carries its records in, as a **total map** over
 * `RouteAction` so a seventh action is a compile error rather than a member inheriting whichever
 * answer a condition happened to give it — and the answer it would inherit is `record`, which on a
 * list would answer a per-field record policy against the *page wrapper* instead of a row.
 *
 * `delete` is `none` rather than `record`: it answers 204 with no body at all, so there is nothing
 * to locate and nothing to redact. A transition answers the updated record, like `update`.
 */
const ACTION_RECORD_SHAPE: Readonly<Record<RouteAction, ResponseRecordShape>> = {
  list: "page",
  read: "record",
  create: "record",
  update: "record",
  delete: "none",
  transition: "record",
};

/**
 * Entity → the operations whose responses can carry its records, each with the shape it carries
 * them in. The shape is **declared from the action**, never probed from the body: a heuristic over
 * the response (`"if it has a data array…"`) would misread a record that happens to carry one, and
 * this decides an authorization answer (ADR-0328's rule, ADR-0343).
 */
function entityOperationIndex(
  specs: readonly {
    readonly entity: string;
    readonly operationId: string;
    readonly recordShape: ResponseRecordShape;
  }[],
): ReadonlyMap<string, readonly RedactedOperation[]> {
  const index = new Map<string, RedactedOperation[]>();
  for (const spec of specs) {
    const ops = index.get(spec.entity);
    const op: RedactedOperation = {
      operationId: spec.operationId,
      recordShape: spec.recordShape,
    };
    if (ops === undefined) index.set(spec.entity, [op]);
    else if (!ops.some((o) => o.operationId === op.operationId)) ops.push(op);
  }
  return index;
}

/**
 * Fail closed when the index names no operation for an entity the manifest
 * declares: register the spec against the statically derivable CRUD ids, which
 * is less than the real set (it cannot know transitions) and far more than the
 * nothing an empty list would register. Unreachable today — `manifestRouteSpecs`
 * and `redactionRegistryFromManifest` both walk `manifest.entities`, so every
 * entity has at least its five CRUD specs — and here because "the index has no
 * entry" must never be the one path that serves classified fields in the clear.
 */
function fallbackOperationIds(entityName: string): readonly RedactedOperation[] {
  const actions: readonly CrudOperation[] = ["list", "create", "read", "update", "delete"];
  return actions.map((action) => ({
    operationId: operationId(entityName, action),
    recordShape: ACTION_RECORD_SHAPE[action],
  }));
}

export interface CompiledOperateServer {
  readonly routes: InMemoryRouteRegistry;
  readonly handlers: HandlerRegistry;
  readonly redactionRegistry: MapRedactionRegistry;
  readonly routeSpecs: readonly RouteSpec[];
  /**
   * The entity → operationIds mapping the redaction registry was keyed off.
   * Exposed because `MapRedactionRegistry` answers only `specFor(id)`, so
   * without it the mapping can be checked in one direction — "is this id
   * covered" — and never the other, "is every id covered one the route
   * derivation actually emits". The absence of that second direction is what
   * let a phantom `<entity>.get` and a lower-cased id sit in the old mapping
   * unnoticed, matching nothing.
   *
   * Each entry carries the shape its response holds records in (ADR-0343), so the mapping is
   * checkable in a third direction as well: not only that every covered id is one the derivation
   * emits, but that each is covered with the shape its own action produces.
   */
  readonly redactionOperationIds: ReadonlyMap<string, readonly RedactedOperation[]>;
  /**
   * Every server-side report this compile mounted, with what its handler reads and whom it admits.
   *
   * Read off the objects the handlers were built with rather than re-derived, because the role set
   * here is chosen independently of the manifest's entity grants (`financeRoles ?? the default`) and
   * a survey that re-spelled that `??` would describe the handler only until the option gained a
   * producer. Empty when the manifest models none of the entities a report needs.
   */
  readonly reportSurfaces: readonly ReportSurface[];
  /**
   * What a client may name in each entity's create and update body — the object the handlers
   * enforce, exposed so the OpenAPI document and a boot line read the same answer.
   */
  readonly writeSurfaces: ReadonlyMap<string, WriteSurface>;
  /**
   * Background work's way into this server's entities — through the same handlers, so a job's write
   * runs every guard, effect, lifecycle rule and audit record a request's does. See
   * `system-writer.ts`.
   */
  readonly systemEntityAccess: SystemEntityAccess;
  /**
   * The tax-remittance wiring this compile built its effects from (ADR-0467), or `null` when the
   * manifest cannot post one — exposed so a caller deciding a tenant's posting mode asks the
   * manifest that tenant is actually served by.
   */
  readonly taxRemittance: TaxRemittanceWiring | null;
  /**
   * What the plain-English record query may offer a principal (ADR-0496): every entity with a list
   * route, as that route serves it, and who may list each. Per compiled server for the reason the
   * two fields above are: a tenant serving its own activated manifest is asked about its own entities.
   */
  readonly recordQuery: RecordQuerySurface;
  /**
   * The unusual-entries report as background work runs it (ADR-0500), or `null` when the review is
   * not mounted. It reads through a `system` principal, so only a count may leave the process.
   */
  readonly unusualEntriesScan: UnusualEntriesScan | null;
  /**
   * The check behind `GET /v1/payroll/stale-sign-in-links`, as background work runs it to tell payroll
   * staff (ADR-0645): `null` when payroll is not wired or no sign-in directory was given. Per compiled
   * server, so a tenant serving its own manifest is checked against its own payroll records.
   */
  readonly payrollStaleLinkScan:
    | ((tenantId: string) => Promise<StalePayrollSignInLinkReport>)
    | null;
  /**
   * Runs `fn` so every handler write it makes for the tenant commits together or not at all
   * (ADR-0511), or `null` when the store cannot open a transaction. The tenant's settings are read
   * once, before the transaction opens, for the reason `settings-snapshot.ts` gives.
   */
  readonly atomically: (<T>(tenantId: string, fn: () => Promise<T>) => Promise<T>) | null;
  /**
   * Runs `fn` with every entity read it makes for the tenant — handler list pages and record reads,
   * and the aggregates of the aggregator it is handed (the manifest's comparison types attached) —
   * inside one read-only snapshot (ADR-0620), or `null` when the store cannot open one. A store
   * routed per tenant may still throw `ReadSnapshotUnavailable` for one tenant, before `fn` runs.
   */
  readonly readSnapshot: ReadSnapshotRunner | null;
}

/** One mounted report route, as built. See {@link CompiledOperateServer.reportSurfaces}. */
export interface ReportSurface {
  readonly operationId: string;
  /** Every entity the handler reads records of, the documents first. */
  readonly reads: readonly string[];
  /** The roles the handler admits — the same set object the handler holds. */
  readonly viewerRoles: ReadonlySet<RoleName>;
}

/**
 * The operationIds `compileOperateServer` derives from a manifest alone (ADR-0603): every entity
 * route spec and the three association families. Deprecated slug aliases share their canonical
 * route's operationId, so they add none. What it does not cover is everything registered from
 * options (`extraRoutes`, the settings and metadata routes), which depends on the deployment rather
 * than the manifest and is the same for every manifest one process serves.
 *
 * The metrics surface reads it to declare the routes of the industry packs a deployment can sell:
 * those are built-in manifests, so their operationIds are neither tenant data nor unbounded, and a
 * company holding one is served from a per-tenant gateway whose routes the boot registry never saw.
 */
export const AGING_REPORT_OPERATION_ID = "meta.aging.read";
export const WHT_RECONCILIATION_REPORT_OPERATION_ID = "meta.whtReconciliation.read";
/**
 * The report routes a manifest switches on by what it models (an invoice, a payment, a WHT
 * certificate). Fixed names, so a caller declaring label values lists them whole rather than
 * re-deriving the conditions `compileOperateServer` applies.
 */
export const MANIFEST_REPORT_OPERATION_IDS: readonly string[] = [
  AGING_REPORT_OPERATION_ID,
  WHT_RECONCILIATION_REPORT_OPERATION_ID,
];

export function manifestDerivedOperationIds(manifest: Manifest): readonly string[] {
  return [
    ...manifestRouteSpecs(manifest).map((s) => s.operationId),
    ...manifestAssociationRoutes(manifest).map((s) => s.operationId),
    ...manifestAssociationWriteRoutes(manifest).map((s) => s.operationId),
    ...manifestAssociationCountRoutes(manifest).map((s) => s.operationId),
    // Literal routes a manifest switches on by the entities it declares (ADR-0533, ADR-0606).
    ...(pharmacovigilanceWired(manifest) ? [PV_ICSR_OPERATION_ID] : []),
    ...(payrollWired(manifest)
      ? [
          PAYROLL_PAYMENT_FILE_OPERATION_ID,
          PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID,
          PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID,
          PAYROLL_STALE_SIGN_IN_LINKS_OPERATION_ID,
          PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID,
        ]
      : []),
  ];
}

/**
 * Compiles a resolved manifest into the gateway wiring: a route per entity
 * operation (CRUD + lifecycle transitions), an RBAC-enforcing handler per route,
 * and a classification redaction registry — all derived from the manifest, none
 * hand-written.
 */
export function compileOperateServer(
  manifest: Manifest,
  options: OperateRuntimeOptions,
): CompiledOperateServer {
  const routes = new InMemoryRouteRegistry();
  const handlers = new HandlerRegistry();
  const roles = new Map<RoleName, RoleDefinition>(Object.entries(manifest.roles ?? {}));
  // Every `decimal` field crossing the store carries the canonical wire form from here on. The
  // wrap happens at compile time because this is the one place that holds both the store and the
  // manifest that declares each field's precision and scale — so a deployment cannot forget it,
  // and the write effects, which create journal lines through the store they are handed, are
  // covered by the same seam as a client request.
  //
  // `withListValueTypes` rides the same seam for the same reason, and goes **inside**: it adds
  // nothing to a record, only per-field comparison types to a list query, so the wire-type
  // decorator's record mapping still runs over whatever page comes back. Without it a
  // text-holding store orders a `decimal` or an `integer` lexicographically, and since the keyset
  // cursor is built from that ordering, a list does not merely come back in the wrong order — it
  // skips and repeats rows at page boundaries.
  //
  // `withDatetimeWireType` is the third layer and the same seam: before it the two Postgres stores
  // disagreed about a timestamp's *spelling* before they could disagree about its order (the column
  // store canonicalises through `isoInstant`, the JSONB store echoes whatever the write put in its
  // document), and `validateBody` had no rule for a `datetime` field at all, so a client could
  // store any string and four spellings of one instant sorted into three positions. It goes
  // outside `withListValueTypes` and beside the decimal decorator because the two are independent:
  // no field is both a `decimal` and a `datetime`, so their record mappings cannot interact.
  // Innermost, so a unit of work joins the store every other decorator reads through (ADR-0511).
  const units = withEntityUnitOfWork(options.store);
  const store = withDatetimeWireType(
    withDecimalWireType(
      withListValueTypes(units.store, listValueTypesForManifest(manifest)),
      decimalFieldIndexFromManifest(manifest),
    ),
    temporalFieldIndexFromManifest(manifest),
  );
  // Built once and read by both halves of ADR-0329 — the write mask on the handler context below,
  // and the response-redaction registry's `classifiedFieldsForEntity`. The gateway cannot derive
  // it: `api-gateway-runtime` does not depend on `@crossengin/kernel`, so it cannot resolve a
  // trait, which is exactly why its resolver is a required option rather than a read it performs
  // itself. One value, two readers, no second resolution to drift.
  const classifiedFieldIndex = buildClassifiedFieldIndex(manifest);
  // A deployment passing its own `writeEffects` declares no stamps: its effects are opaque here, so
  // a field one of them stamps stays client-writable rather than being guessed at.
  // The effects read tenant settings through this, never through the pool directly: see
  // `settings-snapshot.ts` for the pool deadlock a settings read inside a write transaction caused.
  const settingsScope =
    options.settingsStore !== undefined
      ? transactionSettingsScope(options.settingsStore)
      : undefined;
  const effectWiring =
    options.writeEffects !== undefined
      ? { effects: options.writeEffects, stamps: [] as readonly EffectStamp[] }
      : defaultWriteEffectsWithStamps(manifest, options.clock, settingsScope?.store);
  const writeSurfaces = buildWriteSurfaces(manifest, effectWiring.stamps);
  // Decided here rather than at registration so the API description below can declare the route's
  // refusals exactly when it is mounted (ADR-0498).
  const billExtractionMounted =
    options.billExtraction !== undefined && manifestServesBillExtraction(manifest);
  const receivedEinvoicesMounted =
    options.receivedEinvoices !== undefined && manifestServesReceivedEinvoices(manifest);
  const ctx: HandlerContext = {
    store,
    permissions: manifest.permissions ?? {},
    roles,
    principalRoles: options.principalRoles,
    sequencePlans: buildSequencePlans(manifest),
    defaultPlans: buildDefaultPlans(manifest),
    settingsDefaultPlans: buildSettingsDefaultPlans(manifest),
    validationPlans: buildValidationPlans(manifest),
    // Field-level write authorization. Keyed by **entity**, deliberately not off
    // `entityOperationIndex` below: that index is a *response* mapping keyed by operationId, and
    // a write mask answers "may this principal write this field of this entity" — reusing it
    // would be a category error.
    //
    // This is `classifiedFieldIndex`, the **same value** the redaction registry below is given.
    // It used to say "the same *function* the redaction registry reads, so one declaration drives
    // both halves of ADR-0329" — which was true and bought nothing, because both read the
    // entity's own fields and so agreed *in being wrong*: a trait-contributed classified field was
    // invisible to the mask and to the redaction alike. One index read twice is the property that
    // comment wanted; the same narrow function called twice was not.
    classifiedFields: classifiedFieldIndex,
    writeMaskMode: options.writeMaskMode ?? "explicit_only",
    writeGuards: [
      ...(options.writeGuards ??
        defaultWriteGuards(
          manifest,
          options.allowUncoveredSettlement ?? false,
          effectWiring.stamps,
          settingsScope?.store,
          options.clock,
          options.payrollSignIns,
        )),
      ...(options.additionalWriteGuards ?? []),
    ],
    writeEffects: [
      ...effectWiring.effects,
      ...resolveManifestScopedEffects(options.additionalWriteEffects ?? [], manifest),
    ],
    writeSurfaces,
    lifecycleStateFields: lifecycleStateFieldIndex(manifest),
    ...(options.segregationOfDuties === true
      ? { segregationOfDuties: true, approvalContent: approvalContentFromManifest(manifest) }
      : {}),
    ...(options.entityAudit !== undefined
      ? { entityAudit: options.entityAudit, auditPersonalFields: auditPersonalFieldIndex(manifest) }
      : {}),
    ...(options.files !== undefined ? { files: options.files } : {}),
    ...(options.allocator !== undefined ? { allocator: options.allocator } : {}),
    ...(options.settingsStore !== undefined ? { settingsStore: options.settingsStore } : {}),
    ...(settingsScope !== undefined ? { settingsScope } : {}),
    ...(options.policyForEntity !== undefined ? { policyForEntity: options.policyForEntity } : {}),
    ...(options.abacEvaluator !== undefined ? { abacEvaluator: options.abacEvaluator } : {}),
    ...(options.abacBatchEvaluator !== undefined
      ? { abacBatchEvaluator: options.abacBatchEvaluator }
      : {}),
    ...(options.cursorSealer !== undefined ? { cursorSealer: options.cursorSealer } : {}),
    reportFault: handlerFaultReporterFrom(options.onInternalError),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  };

  // Subscription gate (opt-in): wrap a handler with the entitlement pre-check. Reads pass
  // for `past_due` tenants; suspended/lapsed tenants get a 402. meta.schema + admin.settings
  // stay ungated so the UI can still render (and show a payment-required state).
  const resolver = options.entitlementResolver;
  const gate = (handler: Parameters<typeof handlers.register>[1], op: "read" | "write") =>
    resolver !== undefined ? withEntitlement(handler, op, resolver) : handler;

  const routeSpecs = manifestRouteSpecs(manifest);
  for (const spec of routeSpecs) {
    routes.register(routeFromSpec(spec));
    const base = buildSpecHandler(spec, ctx);
    // A create op runs the combined write-status + record-cap gate; every other op runs
    // the status-only gate (read for GET, write otherwise).
    const handler =
      resolver !== undefined && spec.action === "create"
        ? withRecordLimit(base, { resolver, store, entity: spec.entity })
        : gate(base, spec.method === "GET" ? "read" : "write");
    handlers.register(spec.operationId, handler);
  }

  // Association read routes: GET /v1/<owner>/{id}/<related> lists the m2m-linked related records.
  const associationListSpecs = manifestAssociationRoutes(manifest);
  for (const spec of associationListSpecs) {
    routes.register(associationRouteFromSpec(spec));
    handlers.register(spec.operationId, gate(buildAssociationListHandler(spec, ctx), "read"));
  }
  // Association write routes: PUT/DELETE /v1/<owner>/{id}/<related>/{relatedId} link/unlink.
  const associationWriteSpecs = manifestAssociationWriteRoutes(manifest);
  for (const spec of associationWriteSpecs) {
    routes.register(associationWriteRouteFromSpec(spec));
    handlers.register(spec.operationId, gate(buildAssociationWriteHandler(spec, ctx), "write"));
  }
  // Association count routes: GET /v1/<owner>/{id}/<related>/count counts the m2m-linked related records.
  const associationCountSpecs = manifestAssociationCountRoutes(manifest);
  for (const spec of associationCountSpecs) {
    routes.register(associationCountRouteFromSpec(spec));
    handlers.register(spec.operationId, gate(buildAssociationCountHandler(spec, ctx), "read"));
  }

  // The pre-ADR-0546 spellings (`/v1/currencys`, `/v1/journal-entrys`, …), still served as
  // deprecated aliases of the same operations: same operationId, so the same handler, gates,
  // redaction and audit reach them, and no client that works today breaks. Registered after every
  // canonical route, and only for a spelling no entity's canonical slug takes.
  const aliasBySlug = slugAliasMap((manifest.entities ?? []).map((e) => e.name));
  if (aliasBySlug.size > 0) {
    for (const route of slugAliasRoutes(routeSpecs.map(routeFromSpec), aliasBySlug, [1]))
      routes.register(route);
    const associationRoutes = [
      ...associationListSpecs.map(associationRouteFromSpec),
      ...associationWriteSpecs.map(associationWriteRouteFromSpec),
      ...associationCountSpecs.map(associationCountRouteFromSpec),
    ];
    for (const route of slugAliasRoutes(associationRoutes, aliasBySlug, [1, 3]))
      routes.register(route);
  }

  // Manifest-driven UI metadata: any authenticated principal may read the shape.
  routes.register(literalRoute("meta.schema.read", "GET", ["v1", "meta", "schema"]));
  handlers.register(
    "meta.schema.read",
    buildUiSchemaHandler({
      schema: buildUiSchema(manifest, new Date(), writeSurfaces),
      manifest,
      principalRoles: options.principalRoles,
      ...(options.settingsStore !== undefined ? { settingsStore: options.settingsStore } : {}),
      ...(options.userIdentity !== undefined ? { userIdentity: options.userIdentity } : {}),
    }),
  );

  // This deployment's own API description, derived from the registry above rather than from
  // `routeSpecs`. Registered beside `meta.schema.read` because they are one family — manifest-driven
  // metadata, ungated, each handler self-authorizing — and because the comparison decides the
  // authorization: this one discloses strictly *less* than that one already does.
  //
  // `describe` is a thunk and is read on the first request, which is what makes this registration's
  // POSITION irrelevant. `extraRoutes` are registered forty lines below, and on the shipped compose
  // those are 38 of the 375 routes a request reaches; a snapshot taken here would omit every one of
  // them with no refusal and no note, which is the falsely-complete direction (ADR-0337).
  // Whether the settings write checks `finance.defaultTaxJurisdiction` (ADR-0480): read by the
  // handler's context and by the API description's 422, so the two cannot disagree (ADR-0553).
  const settingsChecksJurisdictions =
    manifest.entities?.some((e) => e.name === "TaxJurisdiction") === true;
  routes.register(literalRoute(OPENAPI_OPERATION_ID, "GET", [...OPENAPI_PATH_SEGMENTS]));
  handlers.register(
    OPENAPI_OPERATION_ID,
    buildOpenApiHandler({
      describe: () => ({
        manifest,
        routes: routes.list(),
        routeSpecs,
        title: manifest.meta?.name ?? "CrossEngin Operate",
        // The manifest hash and deliberately not `manifest.meta.version`. OpenAPI's `info.version`
        // is the version of the *described contract*, and `meta.version` is a pack author's
        // declaration that moves when they choose it to — so it can sit at `0.1.0` across a
        // breaking entity change, which is the one thing this field must not do. The hash is
        // derived, so it moves exactly when the contract does, and it is already the identity the
        // activation flow and the reviewer's diff compare. The author's own figure is in the
        // description, where being advisory is honest.
        version: manifestHash(manifest),
        coverage: options.openApiCoverage?.() ?? [],
        writeSurfaces,
        residency: options.openApiResidency?.() ?? null,
        tenantStatus: options.openApiTenantStatus?.() ?? null,
        // The write audit refuses an unrecordable write with a 503 (ADR-0428), so the document
        // declares it exactly when a recorder is wired; an association write has no `RouteSpec`.
        writeAudit:
          options.entityAudit !== undefined
            ? {
                associationWriteOperationIds: new Set(
                  associationWriteSpecs.map((s) => s.operationId),
                ),
              }
            : null,
        routeRefusals: new Map([
          ...(options.extraRoutes ?? []).flatMap((extra) =>
            extra.refusals !== undefined && extra.refusals.length > 0
              ? [[extra.route.operationId, extra.refusals] as const]
              : [],
          ),
          // The two unusual-entries routes are compiled here rather than injected, and declare their
          // own refusals the same way (ADR-0499).
          ...(options.unusualEntries !== undefined
            ? ([
                [UNUSUAL_ENTRIES_OPERATION_ID, UNUSUAL_ENTRIES_REFUSALS],
                [UNUSUAL_ENTRIES_NARRATIVE_OPERATION_ID, UNUSUAL_ENTRIES_NARRATIVE_REFUSALS],
              ] as const)
            : []),
          ...(options.recordImport !== undefined
            ? Object.entries(RECORD_IMPORT_REFUSALS).flatMap(([step, refusals]) =>
                refusals.length > 0
                  ? [
                      [
                        RECORD_IMPORT_OPERATION_IDS[
                          step as keyof typeof RECORD_IMPORT_OPERATION_IDS
                        ],
                        refusals,
                      ] as const,
                    ]
                  : [],
              )
            : []),
          ...(billExtractionMounted
            ? [[BILL_EXTRACTION_OPERATION_ID, BILL_EXTRACTION_REFUSALS] as const]
            : []),
          ...(receivedEinvoicesMounted
            ? [[RECEIVED_EINVOICE_READ_OPERATION_ID, RECEIVED_EINVOICE_READ_REFUSALS] as const]
            : []),
          // The settings write's own refusals (ADR-0553), declared exactly when the route is mounted,
          // and its 422 exactly when the handler checks jurisdictions — the same predicate below.
          ...(options.settingsStore !== undefined
            ? [
                [
                  ADMIN_SETTINGS_UPDATE_OPERATION_ID,
                  adminSettingsUpdateRefusals({
                    jurisdictionsChecked: settingsChecksJurisdictions,
                  }),
                ] as const,
              ]
            : []),
          // The invoke route holds each job to its declared `invokeRoles` (ADR-0554).
          ...(options.jobInvoker !== undefined
            ? [[JOB_INVOKE_OPERATION_ID, JOB_INVOKE_REFUSALS] as const]
            : []),
          // The subject-access request routes (ADR-0595), declared exactly when they are mounted.
          ...(options.subjectAccess?.requests !== undefined
            ? (
                Object.keys(SUBJECT_ACCESS_REQUEST_OPERATION_IDS) as SubjectAccessRequestRoute[]
              ).map(
                (r) =>
                  [
                    SUBJECT_ACCESS_REQUEST_OPERATION_IDS[r],
                    SUBJECT_ACCESS_REQUEST_REFUSALS[r],
                  ] as const,
              )
            : []),
        ]),
        routeDescriptions: new Map([
          ...(options.extraRoutes ?? []).flatMap((extra) =>
            extra.description !== undefined
              ? [[extra.route.operationId, extra.description] as const]
              : [],
          ),
          // The settings pair, declared exactly when the routes are mounted (ADR-0559).
          ...(options.settingsStore !== undefined
            ? ([
                [ADMIN_SETTINGS_READ_OPERATION_ID, ADMIN_SETTINGS_ROUTE_DESCRIPTIONS.read],
                [ADMIN_SETTINGS_UPDATE_OPERATION_ID, ADMIN_SETTINGS_ROUTE_DESCRIPTIONS.update],
              ] as const)
            : []),
          ...(options.subjectAccess?.requests !== undefined
            ? (
                Object.keys(SUBJECT_ACCESS_REQUEST_OPERATION_IDS) as SubjectAccessRequestRoute[]
              ).map(
                (r) =>
                  [
                    SUBJECT_ACCESS_REQUEST_OPERATION_IDS[r],
                    SUBJECT_ACCESS_REQUEST_DESCRIPTIONS[r],
                  ] as const,
              )
            : []),
        ]),
        writeRefusals: {
          checks:
            (ctx.writeGuards?.length ?? 0) > 0 ||
            (ctx.writeEffects?.length ?? 0) > 0 ||
            ctx.segregationOfDuties === true,
          stateConditionedEntities: new Set(ctx.lifecycleStateFields?.keys() ?? []),
        },
        // The handler opens a cursor only through a sealer, so the cursor refusals are reachable
        // exactly when one is wired (ADR-0624).
        cursorSealing: options.cursorSealer !== undefined,
      }),
    }),
  );

  if (options.settingsStore !== undefined) {
    const adminCtx: AdminContext = {
      settingsStore: options.settingsStore,
      principalRoles: options.principalRoles,
      adminRoles: new Set(options.adminRoles ?? DEFAULT_ADMIN_ROLES),
      // Checked on save only where the manifest has jurisdictions to name (ADR-0480).
      ...(settingsChecksJurisdictions
        ? { taxJurisdictions: { store, entity: "TaxJurisdiction" } }
        : {}),
    };
    routes.register(
      literalRoute(ADMIN_SETTINGS_READ_OPERATION_ID, "GET", ["v1", "admin", "settings"]),
    );
    routes.register(
      literalRoute(ADMIN_SETTINGS_UPDATE_OPERATION_ID, "PUT", ["v1", "admin", "settings"]),
    );
    handlers.register(ADMIN_SETTINGS_READ_OPERATION_ID, buildAdminSettingsReadHandler(adminCtx));
    handlers.register(
      ADMIN_SETTINGS_UPDATE_OPERATION_ID,
      buildAdminSettingsUpdateHandler(adminCtx),
    );
  }

  // File storage (ADR-0487). Here rather than injected as `extraRoutes`, because a file is
  // authorised by the grants of the field it is for, and only this compiled server holds the
  // manifest those grants come from — a per-tenant gateway answers from the tenant's own manifest.
  if (options.files !== undefined) {
    const fileHandlers = buildFileHandlers({
      ctx,
      files: options.files,
      authPrincipal: (resolved) => authPrincipal(resolved, ctx.principalRoles),
      referenceScanCeiling: FILE_REFERENCE_SCAN_CEILING,
    });
    const id = { kind: "parameter" as const, name: "id", pattern: FILE_ID_SEGMENT_PATTERN };
    const fileRoutes: readonly [string, RouteDefinition["method"], readonly PathSegment[]][] = [
      [FILE_OPERATION_IDS.requestUpload, "POST", [lit("v1"), lit("files")]],
      [FILE_OPERATION_IDS.list, "GET", [lit("v1"), lit("files")]],
      [FILE_OPERATION_IDS.read, "GET", [lit("v1"), lit("files"), id]],
      [FILE_OPERATION_IDS.remove, "DELETE", [lit("v1"), lit("files"), id]],
      [FILE_OPERATION_IDS.completeUpload, "POST", [lit("v1"), lit("files"), id, lit("complete")]],
      [FILE_OPERATION_IDS.download, "GET", [lit("v1"), lit("files"), id, lit("download")]],
    ];
    for (const [operationId, method, segments] of fileRoutes) {
      routes.register({ ...literalRoute(operationId, method, []), pathSegments: [...segments] });
      const handler = fileHandlers[operationId];
      if (handler === undefined) throw new Error(`no file handler for ${operationId}`);
      handlers.register(operationId, gate(handler, method === "GET" ? "read" : "write"));
    }
  }

  // Deployment-injected admin routes (e.g. marketplace pack install) — registered ungated; each
  // handler self-authorizes. The runtime treats them as opaque, so it needs no domain knowledge.
  for (const extra of options.extraRoutes ?? []) {
    routes.register(extra.route);
    handlers.register(extra.route.operationId, extra.handler);
  }

  // The caller tenant's own subscription/plan state, when a resolver is wired. Registered
  // UNGATED (like meta.schema + admin.settings) so a lapsed tenant can still load their
  // billing screen — a principal may always read their OWN tenant's plan.
  if (resolver !== undefined) {
    routes.register(literalRoute("meta.entitlement.read", "GET", ["v1", "meta", "entitlement"]));
    handlers.register("meta.entitlement.read", buildEntitlementHandler({ resolver }));
    // Per-entity record usage against the plan cap, for the billing screen's "N of M used" meter.
    routes.register(literalRoute("meta.usage.read", "GET", ["v1", "meta", "usage"]));
    handlers.register(
      "meta.usage.read",
      buildUsageHandler({
        resolver,
        store,
        entities: (manifest.entities ?? []).map((e) => e.name),
      }),
    );
  }

  // Stripe Billing Portal (opt-in): a lapsed tenant can reach it to fix payment, so it is
  // registered UNGATED (own tenant only) even when the subscription gate is active.
  if (options.billingPortal !== undefined) {
    routes.register(
      literalRoute("meta.billing-portal.create", "POST", ["v1", "meta", "billing-portal"]),
    );
    handlers.register(
      "meta.billing-portal.create",
      buildBillingPortalHandler(options.billingPortal),
    );
  }

  // On-demand job invocation (opt-in): an authenticated caller runs a userInvoked job for their own
  // tenant, enqueuing it into job_runs for the worker fleet.
  if (options.jobInvoker !== undefined) {
    routes.register(
      literalRoute(JOB_INVOKE_OPERATION_ID, "POST", ["v1", "meta", "jobs", "invoke"]),
    );
    handlers.register(
      JOB_INVOKE_OPERATION_ID,
      buildJobInvokeHandler(options.jobInvoker, {
        principalRoles: options.principalRoles,
        ...(options.jobInvokeRoles !== undefined
          ? { allowedRoles: new Set<string>(options.jobInvokeRoles) }
          : {}),
        ...(options.jobInvokeActionRoles !== undefined
          ? { rolesByAction: options.jobInvokeActionRoles }
          : {}),
      }),
    );
  }

  // The subject-access export, ungated by the subscription check: a controller must be able to
  // answer an Article 15 request whatever the state of its plan.
  if (options.subjectAccess !== undefined) {
    routes.register(
      literalRoute(SUBJECT_ACCESS_OPERATION_ID, "POST", [...SUBJECT_ACCESS_PATH_SEGMENTS]),
    );
    handlers.register(
      SUBJECT_ACCESS_OPERATION_ID,
      buildSubjectAccessHandler({
        store,
        permissions: ctx.permissions,
        roles,
        principalRoles: options.principalRoles,
        classifiedFields: classifiedFieldIndex,
        ...(options.policyForEntity !== undefined
          ? { policyForEntity: options.policyForEntity }
          : {}),
        ...(options.abacEvaluator !== undefined ? { abacEvaluator: options.abacEvaluator } : {}),
        ...(options.abacBatchEvaluator !== undefined
          ? { abacBatchEvaluator: options.abacBatchEvaluator }
          : {}),
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
        manifest,
        options: options.subjectAccess,
      }),
    );
    // The request lifecycle (ADR-0595), beside the export it is fulfilled by and over the same
    // compiled manifest, so a tenant serving its own activated manifest submits against its own
    // identifiers. Ungated by the subscription check for the export's reason: an Article 15 answer is
    // owed whatever the state of a plan.
    if (options.subjectAccess.requests !== undefined) {
      for (const r of buildSubjectAccessRequestRoutes({
        store,
        permissions: ctx.permissions,
        roles,
        principalRoles: options.principalRoles,
        classifiedFields: classifiedFieldIndex,
        ...(options.policyForEntity !== undefined
          ? { policyForEntity: options.policyForEntity }
          : {}),
        ...(options.abacEvaluator !== undefined ? { abacEvaluator: options.abacEvaluator } : {}),
        ...(options.abacBatchEvaluator !== undefined
          ? { abacBatchEvaluator: options.abacBatchEvaluator }
          : {}),
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
        manifest,
        options: options.subjectAccess,
        requests: options.subjectAccess.requests,
        // A per-person erasure (ADR-0615) writes through the decorated handlers of this compiled
        // server, inside one unit of work: the registry is read at request time, so the gates
        // wrapped around it after compilation apply to every write the erasure makes.
        entityOps: { handlers, routeSpecs, atomically: atomicallyOver(units.unit, settingsScope) },
      })) {
        routes.register({
          ...literalRoute(r.operationId, r.method, []),
          pathSegments: [...r.pathSegments],
        });
        handlers.register(r.operationId, r.handler);
      }
    }
  }

  // Unusual entries for review (ADR-0499). Behind the subscription gate as a read, unlike the export
  // above: it reads the same records a list does, and a lapsed tenant's list reads are refused.
  let unusualEntriesScan: UnusualEntriesScan | null = null;
  let payrollStaleLinkScan: ((tenantId: string) => Promise<StalePayrollSignInLinkReport>) | null =
    null;
  if (options.unusualEntries !== undefined) {
    const unusualCtx = {
      store,
      permissions: ctx.permissions,
      roles,
      principalRoles: options.principalRoles,
      classifiedFields: classifiedFieldIndex,
      ...(options.policyForEntity !== undefined
        ? { policyForEntity: options.policyForEntity }
        : {}),
      ...(options.abacEvaluator !== undefined ? { abacEvaluator: options.abacEvaluator } : {}),
      ...(options.abacBatchEvaluator !== undefined
        ? { abacBatchEvaluator: options.abacBatchEvaluator }
        : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.settingsStore !== undefined ? { settingsStore: options.settingsStore } : {}),
      reportFault: ctx.reportFault,
      manifest,
      options: options.unusualEntries,
    };
    routes.register(
      literalRoute(UNUSUAL_ENTRIES_OPERATION_ID, "GET", [...UNUSUAL_ENTRIES_PATH_SEGMENTS]),
    );
    handlers.register(
      UNUSUAL_ENTRIES_OPERATION_ID,
      gate(buildUnusualEntriesHandler(unusualCtx), "read"),
    );
    // The scheduled scan (ADR-0500) reads through the same context the route does, so the two
    // cannot disagree about which rules run or which rows a role may read.
    unusualEntriesScan = buildUnusualEntriesScan(unusualCtx);
    routes.register(
      literalRoute(UNUSUAL_ENTRIES_NARRATIVE_OPERATION_ID, "POST", [
        ...UNUSUAL_ENTRIES_NARRATIVE_PATH_SEGMENTS,
      ]),
    );
    handlers.register(
      UNUSUAL_ENTRIES_NARRATIVE_OPERATION_ID,
      gate(buildUnusualEntriesNarrativeHandler(unusualCtx), "read"),
    );
  }

  // Importing records from a spreadsheet (ADR-0497). Gated as a write: the flow exists to create
  // records, so a tenant that may not write is told at the first step rather than at the commit.
  if (options.recordImport !== undefined) {
    // The path the browser posts each row to, rendered from the route this compile registered for
    // the entity's create, so the import and the record form cannot name two different paths.
    const createPaths = new Map<string, string>();
    for (const spec of routeSpecs) {
      if (spec.action !== "create") continue;
      const rendered = renderPathTemplate(spec.pathSegments, "openapi");
      if (rendered.template !== null) createPaths.set(spec.entity, rendered.template);
    }
    const importContext: RecordImportContext = {
      ctx,
      models: buildImportModels(manifest, ctx, createPaths),
      options: options.recordImport,
    };
    const importHandlers = {
      analyze: buildImportAnalyzeHandler(importContext),
      suggest: buildImportSuggestHandler(importContext),
      preview: buildImportPreviewHandler(importContext),
    } as const;
    for (const step of ["analyze", "suggest", "preview"] as const) {
      routes.register(
        literalRoute(RECORD_IMPORT_OPERATION_IDS[step], "POST", [
          ...RECORD_IMPORT_PATH_SEGMENTS[step],
        ]),
      );
      handlers.register(RECORD_IMPORT_OPERATION_IDS[step], gate(importHandlers[step], "write"));
    }
  }

  // A supplier bill read into a proposed Bill (ADR-0498). Proposes and never writes: the person's own
  // create commits, so the bill lands in its initial state with every guard a typed bill gets.
  if (billExtractionMounted && options.billExtraction !== undefined) {
    routes.register(
      literalRoute(BILL_EXTRACTION_OPERATION_ID, "POST", [...BILL_EXTRACTION_PATH_SEGMENTS]),
    );
    handlers.register(
      BILL_EXTRACTION_OPERATION_ID,
      buildBillExtractionHandler({
        store,
        permissions: ctx.permissions,
        roles,
        principalRoles: options.principalRoles,
        classifiedFields: classifiedFieldIndex,
        writeMaskMode: ctx.writeMaskMode ?? "explicit_only",
        writeSurfaces,
        ...(options.policyForEntity !== undefined
          ? { policyForEntity: options.policyForEntity }
          : {}),
        ...(options.abacEvaluator !== undefined ? { abacEvaluator: options.abacEvaluator } : {}),
        ...(options.abacBatchEvaluator !== undefined
          ? { abacBatchEvaluator: options.abacBatchEvaluator }
          : {}),
        manifest,
        options: options.billExtraction,
      }),
    );
  }

  // A supplier's e-invoice read into a proposed draft Bill (ADR-0577). Proposes and never writes.
  if (receivedEinvoicesMounted && options.receivedEinvoices !== undefined) {
    routes.register(
      literalRoute(RECEIVED_EINVOICE_READ_OPERATION_ID, "POST", [
        ...RECEIVED_EINVOICE_READ_PATH_SEGMENTS,
      ]),
    );
    handlers.register(
      RECEIVED_EINVOICE_READ_OPERATION_ID,
      buildReceivedEinvoiceReadHandler({
        store,
        permissions: ctx.permissions,
        roles,
        principalRoles: options.principalRoles,
        classifiedFields: classifiedFieldIndex,
        writeMaskMode: ctx.writeMaskMode ?? "explicit_only",
        writeSurfaces,
        ...(options.policyForEntity !== undefined
          ? { policyForEntity: options.policyForEntity }
          : {}),
        ...(options.abacEvaluator !== undefined ? { abacEvaluator: options.abacEvaluator } : {}),
        ...(options.abacBatchEvaluator !== undefined
          ? { abacBatchEvaluator: options.abacBatchEvaluator }
          : {}),
        manifest,
        options: options.receivedEinvoices,
        settings: options.settingsStore,
      }),
    );
  }

  // ── pack-erp-pharma (ADR-0533) ── a scanned GS1 DataMatrix read into a receipt's fields.
  if (pharmaDistributionWired(manifest)) {
    routes.register(literalRoute(PHARMA_SCAN_OPERATION_ID, "POST", [...PHARMA_SCAN_PATH_SEGMENTS]));
    handlers.register(
      PHARMA_SCAN_OPERATION_ID,
      gate(
        buildPharmaScanHandler({
          store,
          permissions: ctx.permissions,
          roles,
          principalRoles: options.principalRoles,
          serials: pharmaSerialisationWired(manifest),
          aggregation: pharmaAggregationWired(manifest),
        }),
        "read",
      ),
    );
    // ADR-0542: the stored batch balance checked against the derived one, and rebuilt from it.
    if (pharmaLotBalanceWired(manifest)) {
      const balanceCtx = {
        store,
        permissions: ctx.permissions,
        roles,
        principalRoles: options.principalRoles,
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
      };
      routes.register(
        literalRoute(PHARMA_LOT_BALANCE_RECONCILE_OPERATION_ID, "GET", [
          ...PHARMA_LOT_BALANCE_RECONCILE_PATH_SEGMENTS,
        ]),
      );
      handlers.register(
        PHARMA_LOT_BALANCE_RECONCILE_OPERATION_ID,
        gate(buildPharmaLotBalanceReconcileHandler(balanceCtx), "read"),
      );
      routes.register(
        literalRoute(PHARMA_LOT_BALANCE_REBUILD_OPERATION_ID, "POST", [
          ...PHARMA_LOT_BALANCE_REBUILD_PATH_SEGMENTS,
        ]),
      );
      handlers.register(
        PHARMA_LOT_BALANCE_REBUILD_OPERATION_ID,
        gate(buildPharmaLotBalanceRebuildHandler(balanceCtx), "write"),
      );
    }
  }
  // ── end pack-erp-pharma ──
  // ── pack-erp-pharma pharmacovigilance (ADR-0544) ── a submission as an E2B(R3) ICSR document.
  if (pharmacovigilanceWired(manifest)) {
    routes.register({
      ...literalRoute(PV_ICSR_OPERATION_ID, "GET", []),
      pathSegments: [
        lit("v1"),
        lit("pharma"),
        lit("safety-submissions"),
        { kind: "parameter", name: "id", pattern: null },
        lit("icsr"),
      ],
    });
    handlers.register(
      PV_ICSR_OPERATION_ID,
      gate(
        buildPvIcsrHandler({
          ctx,
          store,
          ...(options.clock !== undefined ? { clock: options.clock } : {}),
        }),
        "read",
      ),
    );
  }
  // ── end pack-erp-pharma pharmacovigilance ──
  // ── payroll (ADR-0606) ── an approved run's salary transfer file, and one payslip's document.
  if (payrollWired(manifest)) {
    const payrollCtx = {
      ctx,
      store,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.payrollSignIns !== undefined ? { signIns: options.payrollSignIns } : {}),
    };
    routes.register({
      ...literalRoute(PAYROLL_PAYMENT_FILE_OPERATION_ID, "GET", []),
      pathSegments: [
        lit("v1"),
        lit("payroll"),
        lit("runs"),
        { kind: "parameter", name: "id", pattern: null },
        lit("payment-file"),
      ],
    });
    handlers.register(
      PAYROLL_PAYMENT_FILE_OPERATION_ID,
      gate(buildPayrollPaymentFileHandler(payrollCtx), "read"),
    );
    routes.register({
      ...literalRoute(PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID, "GET", []),
      pathSegments: [
        lit("v1"),
        lit("payroll"),
        lit("payslips"),
        { kind: "parameter", name: "id", pattern: null },
        lit("document"),
      ],
    });
    handlers.register(
      PAYROLL_PAYSLIP_DOCUMENT_OPERATION_ID,
      gate(buildPayslipDocumentHandler(payrollCtx), "read"),
    );
    // ADR-0644: a single-form opening year to date converted to the per-employment form. The write
    // goes through the profile's own update handler, resolved at request time so it is the handler
    // as decorated (gates, audit), with this request's principal.
    const profileUpdateOperationId = "payrollProfile.update";
    routes.register({
      ...literalRoute(PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID, "POST", []),
      pathSegments: [
        lit("v1"),
        lit("payroll"),
        lit("profiles"),
        { kind: "parameter", name: "id", pattern: null },
        lit("opening-year-to-date"),
        lit("per-employment"),
      ],
    });
    handlers.register(
      PAYROLL_OPENING_PER_EMPLOYMENT_OPERATION_ID,
      gate(
        buildOpeningPerEmploymentHandler({
          ...payrollCtx,
          updateProfile: async (input, profileId, body) => {
            const update = handlers.resolve(profileUpdateOperationId);
            const route = routes.list().find((r) => r.operationId === profileUpdateOperationId);
            if (update === null || route === undefined) {
              return {
                kind: "json",
                status: 503,
                body: {
                  error: "payroll_profile_update_unavailable",
                  detail:
                    "this deployment serves no payroll profile update to write the conversion through",
                },
              };
            }
            return update({ ...input, route, params: { id: profileId }, parsedBody: body });
          },
        }),
        "write",
      ),
    );
    routes.register(
      literalRoute(PAYROLL_STALE_SIGN_IN_LINKS_OPERATION_ID, "GET", [
        "v1",
        "payroll",
        "stale-sign-in-links",
      ]),
    );
    handlers.register(
      PAYROLL_STALE_SIGN_IN_LINKS_OPERATION_ID,
      gate(buildPayrollStaleSignInLinksHandler(payrollCtx), "read"),
    );
    const signIns = options.payrollSignIns;
    if (signIns !== undefined) {
      payrollStaleLinkScan = (tenantId) => findStalePayrollSignInLinks(store, tenantId, signIns);
    }
    routes.register({
      ...literalRoute(PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID, "GET", []),
      pathSegments: [
        lit("v1"),
        lit("payroll"),
        lit("end-of-service"),
        { kind: "parameter", name: "id", pattern: null },
        lit("payment-file"),
      ],
    });
    handlers.register(
      PAYROLL_END_OF_SERVICE_PAYMENT_FILE_OPERATION_ID,
      gate(buildEndOfServicePaymentFileHandler(payrollCtx), "read"),
    );
  }
  // ── end payroll ──

  // AR/AP aging report, when the manifest models invoices/bills + payments.
  const agingNames = new Set((manifest.entities ?? []).map((e) => e.name));
  // One set for both report handlers and for `reportSurfaces`, so what the survey says is the set
  // each handler enforces rather than a second spelling of this `??`.
  const financeRoles: ReadonlySet<RoleName> = new Set(
    options.financeRoles ?? DEFAULT_FINANCE_ROLES,
  );
  const reportSurfaces: ReportSurface[] = [];
  // Passed to the handlers explicitly rather than left to their defaults, so the entities a surface
  // says it reads are the ones the handler was told to read.
  const paymentEntity = "Payment";
  const invoiceEntity = "Invoice";
  const certificateEntity = "WhtCertificate";
  const agingSections: Record<string, AgingSpec> = {};
  // Each section reads payments through the declaration's spec, so the open balance it prints counts
  // only what the settlement posting cleared on that side (ADR-0468). Null exactly when the manifest
  // lacks the document or `Payment`, which is the condition the two sections were gated on.
  const agingDocuments = paymentSettlementDocuments(manifest);
  const invoicePayment = settlementSpecIn(agingDocuments, invoiceEntity);
  const billPayment = settlementSpecIn(agingDocuments, "Bill");
  if (invoicePayment !== null) {
    agingSections["ar"] = {
      entity: invoiceEntity,
      openStates: ["sent", "overdue"],
      payment: invoicePayment,
      numberField: "invoice_number",
      ...(isStamped(effectWiring.stamps, invoiceEntity, STAMPED_WITHHOLDING_FIELD)
        ? { withholdingField: STAMPED_WITHHOLDING_FIELD }
        : {}),
      creditNote: {
        typeField: "document_type",
        typeValue: "credit_note",
        refField: "credit_note_of",
        creditedStates: ["void"],
      },
    };
  }
  if (billPayment !== null) {
    agingSections["ap"] = {
      entity: "Bill",
      openStates: ["approved", "overdue"],
      payment: billPayment,
      numberField: "bill_number",
      ...(isStamped(effectWiring.stamps, "Bill", STAMPED_WITHHOLDING_FIELD)
        ? { withholdingField: STAMPED_WITHHOLDING_FIELD }
        : {}),
    };
  }
  if (Object.keys(agingSections).length > 0) {
    routes.register(literalRoute(AGING_REPORT_OPERATION_ID, "GET", ["v1", "meta", "aging"]));
    reportSurfaces.push({
      operationId: AGING_REPORT_OPERATION_ID,
      reads: [...Object.values(agingSections).map((s) => s.entity), paymentEntity],
      viewerRoles: financeRoles,
    });
    handlers.register(
      AGING_REPORT_OPERATION_ID,
      gate(
        buildAgingHandler({
          store,
          principalRoles: options.principalRoles,
          viewerRoles: financeRoles,
          paymentEntity,
          sections: agingSections,
          ...(options.clock !== undefined ? { clock: options.clock } : {}),
        }),
        "read",
      ),
    );
  }

  // WHT reconciliation report: withheld (invoice withholding_total) vs certified
  // (confirmed WhtCertificate amounts), when the manifest models both.
  if (agingNames.has(invoiceEntity) && agingNames.has(certificateEntity)) {
    routes.register(
      literalRoute(WHT_RECONCILIATION_REPORT_OPERATION_ID, "GET", [
        "v1",
        "meta",
        "wht-reconciliation",
      ]),
    );
    reportSurfaces.push({
      operationId: WHT_RECONCILIATION_REPORT_OPERATION_ID,
      reads: [invoiceEntity, certificateEntity],
      viewerRoles: financeRoles,
    });
    handlers.register(
      WHT_RECONCILIATION_REPORT_OPERATION_ID,
      gate(
        buildWhtReconciliationHandler({
          store,
          principalRoles: options.principalRoles,
          viewerRoles: financeRoles,
          invoiceEntity,
          certificateEntity,
          // A voided invoice withheld nothing, and a credit note's withholding_total is a copy of its
          // invoice's that reduces it rather than a second withholding (ADR-0475): both read off the
          // manifest, the credit-note shape being the aging report's.
          voidedStates: voidedStatesOf(manifest, invoiceEntity),
          ...(declaresField(manifest, invoiceEntity, "document_type") &&
          declaresField(manifest, invoiceEntity, "credit_note_of")
            ? {
                creditNote: {
                  typeField: "document_type",
                  typeValue: "credit_note",
                  refField: "credit_note_of",
                },
              }
            : {}),
        }),
        "read",
      ),
    );
  }

  // Every operationId whose response can carry an entity's records, taken from the routes this
  // compile actually derived — the entity routes above (CRUD *and* one per lifecycle transition,
  // whose ids come out of the manifest's workflows) plus the association routes, where the
  // records served belong to the *related* entity and the link/unlink pair belongs to the owner.
  //
  // The three association families carry their own shapes rather than an action: the list answers
  // `{data, page}` like an entity list, the count answers `{count}` and so carries no record at
  // all, and link/unlink answer a link summary and not the owner record — which is why that pair is
  // `none` even though its *attribution* is the owner entity. Attribution answers "whose fields
  // could appear here" and the shape answers "where"; a route can be attributed to an entity and
  // still return none of its records.
  const operationIdsByEntity = entityOperationIndex([
    ...routeSpecs.map((s) => ({
      entity: s.entity,
      operationId: s.operationId,
      recordShape: ACTION_RECORD_SHAPE[s.action],
    })),
    ...associationListSpecs.map((s) => ({
      entity: s.relatedEntity,
      operationId: s.operationId,
      recordShape: "page" as const,
    })),
    ...associationCountSpecs.map((s) => ({
      entity: s.relatedEntity,
      operationId: s.operationId,
      recordShape: "none" as const,
    })),
    ...associationWriteSpecs.map((s) => ({
      entity: s.ownerEntity,
      operationId: s.operationId,
      recordShape: "none" as const,
    })),
  ]);
  const redactionRegistry = redactionRegistryFromManifest(manifest, {
    rolesForPrincipal: options.principalRoles,
    // The same index the write mask holds, so the read half and the write half of ADR-0329 cannot
    // answer differently about which fields of an entity are classified. `?? []` is the honest
    // answer for an entity the index omits — `buildClassifiedFieldIndex` omits entities with no
    // classified field, and an empty set is the same statement as an absent one here, which is why
    // `redactionSpecForEntity` still correctly returns `null` for it.
    classifiedFieldsForEntity: (name) => classifiedFieldIndex.get(name) ?? [],
    operationsForEntity: (name) => operationIdsByEntity.get(name) ?? fallbackOperationIds(name),
    ...(options.policyForEntity !== undefined ? { policyForEntity: options.policyForEntity } : {}),
    ...(options.abacEvaluator !== undefined ? { abacEvaluator: options.abacEvaluator } : {}),
    ...(options.abacBatchEvaluator !== undefined
      ? { abacBatchEvaluator: options.abacBatchEvaluator }
      : {}),
  });

  return {
    routes,
    handlers,
    redactionRegistry,
    routeSpecs,
    redactionOperationIds: operationIdsByEntity,
    reportSurfaces,
    writeSurfaces,
    systemEntityAccess: buildSystemEntityAccess({
      handlers,
      routeSpecs,
      store,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
    }),
    taxRemittance: taxRemittanceWiring(manifest),
    unusualEntriesScan,
    payrollStaleLinkScan,
    atomically: atomicallyOver(units.unit, settingsScope),
    readSnapshot: readSnapshotOver(units.readSnapshot, settingsScope, manifest),
    // The same permission map, roles, principal-role reader and ABAC layer the list handler's
    // `rbacCheck` is built from, so an entity is offered exactly when its list would serve.
    recordQuery: buildRecordQuerySurface({
      catalog: recordQueryCatalog(manifest, routeSpecs),
      permissions: ctx.permissions,
      roles,
      principalRoles: options.principalRoles,
      ...(options.abacEvaluator !== undefined ? { abacEvaluator: options.abacEvaluator } : {}),
      ...(options.abacBatchEvaluator !== undefined
        ? { abacBatchEvaluator: options.abacBatchEvaluator }
        : {}),
    }),
  };
}

function readSnapshotOver(
  readSnapshot: ReturnType<typeof withEntityUnitOfWork>["readSnapshot"],
  settingsScope: TransactionSettingsScope | undefined,
  manifest: Manifest,
): ReadSnapshotRunner | null {
  if (readSnapshot === null) return null;
  return <T>(tenantId: string, fn: (aggregator: EntityAggregator) => Promise<T>): Promise<T> => {
    // The snapshot's own aggregator, so the aggregates read the moment the list pages read; the
    // comparison types attached exactly as `entityAggregatorFor` attaches them to every other door.
    const run = (): Promise<T> =>
      readSnapshot(tenantId, (tx) => fn(entityAggregatorFor(tx, manifest) ?? tx));
    // Settings read once, before the snapshot opens, as `atomically` reads them (ADR-0422).
    return settingsScope !== undefined ? settingsScope.run(tenantId, run) : run();
  };
}

function atomicallyOver(
  unit: EntityUnitOfWork | null,
  settingsScope: TransactionSettingsScope | undefined,
): (<T>(tenantId: string, fn: () => Promise<T>) => Promise<T>) | null {
  if (unit === null) return null;
  return <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    settingsScope !== undefined
      ? settingsScope.run(tenantId, () => unit.run(tenantId, fn))
      : unit.run(tenantId, fn);
}

export interface OperateGatewayOptions extends OperateRuntimeOptions {
  readonly principalResolver?: PrincipalResolver;
  readonly opaqueTokenLookup?: OpaqueTokenLookup;
  readonly hmacKeyLookup?: HmacKeyLookup;
  /**
   * The enrolled client-certificate registry, for `mtls`.
   *
   * **Declared here for the reason the `requiredJwtClaims` note below gives, which this field
   * demonstrated by being omitted.** It was added to `GatewayRuntimeOptions` and to
   * `BuildOperateHttpServerOptions` and left off *this* interface, so the conditional spread in
   * `server.ts` dropped it with `tsc` exiting 0 — and the symptom was two boot lines disagreeing in
   * one process: `edge trust: … serving 1 enrolled certificate(s)` beside `mtls is served by this
   * binary and has no client-certificate registry configured`. Found by a live boot, exactly as
   * ADR-0386's instance was found by a live request.
   *
   * Worth knowing: ADR-0386's fence over this literal could not have caught it. That test compares
   * the fields **both** interfaces declare, so it finds a field dropped from the forwarding literal
   * and is blind to one never added to this interface at all — the intersection is empty for such a
   * field, so there is nothing to compare. See `compile.test.ts` for the widened check.
   */
  readonly mtlsClientLookup?: MtlsClientLookup;
  readonly requestSignatureToleranceSeconds?: number;
  readonly idempotencyStore?: IdempotencyStore;
  readonly rateLimitChecker?: RateLimitChecker;
  readonly clock?: { now(): Date };
  /** Production identity: a JWKS provider + expected issuer/audience for Bearer-JWT auth. */
  readonly jwksProvider?: JwksProvider;
  readonly jwtIssuer?: string;
  readonly jwtAudience?: string;
  /**
   * Which JWT claims a token must carry, beyond matching when it carries them (ADR-0386).
   *
   * Declared here because this function forwards **one named field at a time**, so an option absent
   * from this interface is dropped in silence — and the caller passes its JWT options inside a
   * conditional spread, which bypasses TypeScript's excess-property check, so nothing said so. That
   * is how `--jwt-optional-claim` came to print a relaxed boot line while the verifier required all
   * three: the field reached `buildOperateGateway` and stopped here, and `GatewayRuntime`'s own
   * default is the strict set, so the drop produced a *safe* wrong answer and was invisible to every
   * test. Found only by a live request.
   */
  readonly requiredJwtClaims?: ReadonlySet<RequiredJwtClaim>;
  /**
   * The idempotency lease and the largest response body a replay stores (ADR-0449). Declared and
   * forwarded for the reason `requiredJwtClaims` is: an option `GatewayRuntime` accepts and this
   * interface omits is dropped in silence, and this file's own fence found all three below doing so.
   */
  readonly idempotencyLeaseSeconds?: number;
  readonly idempotencyMaxStoredBodyBytes?: number;
}

export interface OperateServer extends CompiledOperateServer {
  readonly runtime: GatewayRuntime;
}

/**
 * Builds a ready-to-serve `GatewayRuntime` for a resolved manifest — the
 * keystone of `operate-server`. In-memory stores are the default; the Postgres
 * `EntityStore` + the HTTP binary slot in by swapping the injected pieces.
 */
export function buildOperateGateway(
  manifest: Manifest,
  options: OperateGatewayOptions,
): OperateServer {
  const compiled = compileOperateServer(manifest, options);
  const runtime = new GatewayRuntime({
    routes: compiled.routes,
    handlers: compiled.handlers,
    principalResolver: options.principalResolver ?? new InMemoryPrincipalResolver(),
    idempotencyStore: options.idempotencyStore ?? new InMemoryIdempotencyStore(),
    rateLimitChecker: options.rateLimitChecker ?? new InMemoryRateLimitChecker({ limit: 10_000 }),
    redactionRegistry: compiled.redactionRegistry,
    ...(options.opaqueTokenLookup !== undefined
      ? { opaqueTokenLookup: options.opaqueTokenLookup }
      : {}),
    ...(options.hmacKeyLookup !== undefined ? { hmacKeyLookup: options.hmacKeyLookup } : {}),
    ...(options.mtlsClientLookup !== undefined
      ? { mtlsClientLookup: options.mtlsClientLookup }
      : {}),
    ...(options.requestSignatureToleranceSeconds !== undefined
      ? { requestSignatureToleranceSeconds: options.requestSignatureToleranceSeconds }
      : {}),
    ...(options.jwksProvider !== undefined ? { jwksProvider: options.jwksProvider } : {}),
    ...(options.jwtIssuer !== undefined ? { jwtIssuer: options.jwtIssuer } : {}),
    ...(options.jwtAudience !== undefined ? { jwtAudience: options.jwtAudience } : {}),
    // Always passed: `GatewayRuntimeOptions.requiredJwtClaims` is required since ADR-0473, so the
    // strict default lives here, beside the one optional field it fills, rather than in the runtime
    // where an omission was unobservable.
    requiredJwtClaims: options.requiredJwtClaims ?? new Set(REQUIRED_JWT_CLAIMS),
    ...(options.idempotencyLeaseSeconds !== undefined
      ? { idempotencyLeaseSeconds: options.idempotencyLeaseSeconds }
      : {}),
    ...(options.idempotencyMaxStoredBodyBytes !== undefined
      ? { idempotencyMaxStoredBodyBytes: options.idempotencyMaxStoredBodyBytes }
      : {}),
    ...(options.onInternalError !== undefined ? { onInternalError: options.onInternalError } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });
  return { ...compiled, runtime };
}
