import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";

import type { PipelineExecution } from "@crossengin/api-gateway";
import {
  REQUIRED_JWT_CLAIMS,
  REQUIRED_JWT_CLAIM_COSTS,
  formatAuthSchemeSurvey,
} from "@crossengin/api-gateway-runtime";
import {
  PostgresIdempotencyStore,
  PostgresPipelineExecutionStore,
  PostgresRateLimitChecker,
  RATE_LIMIT_WINDOW_SEMANTICS,
  probeDecisionSchema,
  surveyRoutePolicies,
} from "@crossengin/api-gateway-pg";
import { StripeClient } from "@crossengin/billing-stripe";
import {
  admissionBlocks,
  admissionBlocksValues,
  admissionRemedy,
  columnKeyRefFor,
  createNodePgConnection,
  formatCheckAdmissionSurvey,
  UNBOUNDED_POOL_SETTINGS,
  formatPgPoolSettings,
  parsePgEnvConfig,
  SERVING_POOL_SETTINGS,
  describePgChannel,
  surveyCheckAdmission,
  nodePgPoolStats,
  type CheckAdmissionSurvey,
  type PgPoolStats,
} from "@crossengin/kernel-pg";
import { META_TABLES } from "@crossengin/kernel/bootstrap";
import {
  dataSubjectIdentifiers,
  ManifestSchema,
  producibleEntityEventNames,
  resolveManifest,
  type Manifest,
} from "@crossengin/kernel/manifest";
import {
  InMemoryEntityStore,
  InMemorySequenceAllocator,
  InMemorySettingsStore,
  LicenseEntitlementResolver,
  ACCEPTED_MODULE_CATALOG,
  buildPlanCatalog,
  entityEventEffect,
  formatInventoryAccounting,
  formatSegregationOfDuties,
  inventoryPostsToLedger,
  inventoryShape,
  type WriteEffect,
  type BillingPortalWiring,
  type EntitlementResolver,
  type PlanLimitsLookup,
  type EntityStore,
  type SequenceAllocator,
  type SettingsStore,
  type FinanceAccountCodeFiller,
  OPENAPI_PATH,
  ensureStarterChart,
  formatStarterChartActorCapability,
  starterChartActorCapability,
  manifestDerivedOperationIds,
  MANIFEST_REPORT_OPERATION_IDS,
  installGbBankHolidays,
  installGbModulusTable,
} from "@crossengin/operate-runtime";
import { type PgConnection } from "@crossengin/kernel-pg";
import {
  COLUMN_STORE_DEFAULT_SCHEMA,
  ColumnMappedEntityStore,
  PostgresEntitlementResolver,
  PostgresEntityStore,
  type DocumentIndexEnsureReport,
  type DocumentIntegrityPlan,
  type DocumentUniqueIndex,
  type DocumentUniqueIndexOutcome,
  PostgresSequenceAllocator,
  PostgresSettingsStore,
  PostgresSubscriptionStore,
  TenantColumnStoreRegistry,
  TenantColumnStoreRouter,
  TenantSchemaStranded,
  bootSchemaErasurePlan,
  encryptedEntityNames,
  eraseTenantSchema,
  eraseTenantSchemaWithin,
  ingestStripeWebhook,
  setTenantContextWithin,
  surveyTenantSchemaWithCollateral,
  tenantSchemaName,
  type BootSchemaErasurePlan,
  type ColumnEncryptionKeySource,
  DOCUMENT_LOOKUP_INDEX_PREFIX,
  ensureDocumentUniqueIndexes,
} from "@crossengin/operate-runtime-pg";

import { agentOperationIndex, formatAgentSurface } from "./agent-autonomy.js";
import {
  formatPackUniqueIndexes,
  packUniqueIndexNames,
  planSellablePackUniqueIndexes,
  type PackDocumentIndexPlan,
  type SellablePackManifest,
} from "./pack-document-indexes.js";
import { AgentDirectory, PostgresAgentStore } from "./agent-identity.js";
import { buildAgentRoutes } from "./agent-routes.js";
import { buildScimAdminRoutes } from "./scim-admin-routes.js";
import { buildScimInterceptor } from "./scim-route.js";
import { PostgresScimStore } from "./scim-store.js";
import {
  PostgresAgentProposalStore,
  type AgentProposalGatewayFacts,
  type AgentProposalWiring,
} from "./agent-proposals.js";
import {
  AGENT_RUN_TICK_MS,
  AgentRunScheduler,
  buildAgentRunRoutes,
  PostgresAgentRunStore,
  type AgentRunnerDeps,
} from "./agent-runs.js";
import type {
  ColumnSchemaOptions,
  DocumentIndexesOptions,
  PruneOptions,
  ReplayOptions,
  ServeOptions,
  StoreKind,
  VerifyChainOptions,
} from "./cli.js";
import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import {
  DEFAULT_MAX_REQUEST_BODY_BYTES,
  routeBodyLimitFor,
  type RouteBodyLimit,
  RequestBodyTooLargeError,
  readLimitedBody,
  resolveMaxRequestBodyBytes,
} from "./request-body-limit.js";
import {
  BUILTIN_PACK_NAMES,
  builtinPackAncestry,
  builtinPackSlug,
  loadBuiltinPack,
  loadManifestFromJson,
} from "./manifest-source.js";
import {
  isDanglingLinkPruner,
  relationPairsFromManifest,
  sweepDanglingLinksForTenants,
  type MultiTenantSweepReport,
} from "./link-sweep.js";
import { formatUnevidencedAxes, formatUnreadableEvidenceAxes } from "@crossengin/dr-runtime";
import {
  DrReplayer,
  PostgresDrDrillStore,
  PostgresDrFailoverStore,
} from "@crossengin/dr-runtime-pg";
import {
  PostgresSloEnforcementActionStore,
  SloEnforcementReplayer,
} from "@crossengin/observability-runtime-pg";
import {
  PostgresFeatureFlagStore,
  PostgresKillSwitchStore,
  PostgresTargetingRuleStore,
} from "@crossengin/feature-flags-pg";
import {
  AccessReviewReplayer,
  PostgresAccessReviewCampaignStore,
  PostgresAccessReviewDecisionStore,
  PostgresAccessReviewItemStore,
} from "@crossengin/access-reviews-runtime-pg";
import { GatewayReplayer } from "@crossengin/api-gateway-pg";
import { replayIncidents } from "@crossengin/incident-response-runtime-pg";
import {
  runReplaySections,
  selectReplaySubsystems,
  subsystemsServedBy,
  summarizeReplay,
  type ReplayCoverage,
  type ReplayReport,
  type ReplaySection,
  type ReplaySubsystem,
  type ReplaySubsystemRunner,
  REPLAY_TENANT_STATUSES,
  unreachableInSweep,
} from "./replay.js";
import { PruneScheduler } from "./prune-scheduler.js";
import {
  CAPTURE_FK_HINT,
  GatewayExecutionCaptureObserver,
  describeCaptureCost,
} from "./gateway-execution-capture.js";
import {
  COLUMN_ENCRYPTION_SECRET_VAR,
  buildColumnKeySource,
  decidePhiStorage,
  formatPhiStorageDecision,
  formatAtRestHonesty,
  surveyPlaintextSensitiveFields,
  surveyPhiFields,
} from "./column-encryption.js";
import {
  ALLOW_CURSOR_DISCLOSURE_FLAG,
  CURSOR_ENCRYPTION_GENERATION_VAR,
  CURSOR_ENCRYPTION_PREVIOUS_UNTIL_VAR,
  CURSOR_ENCRYPTION_SECRET_PREVIOUS_VAR,
  CURSOR_ENCRYPTION_SECRET_VAR,
  decideCursorDisclosure,
  formatCursorDisclosure,
  formatCursorKeyRing,
  formatCursorSealing,
  resolveCursorSealing,
  surveySortableClassifiedFields,
} from "./cursor-encryption.js";
import {
  COLUMN_KEY_MODE_FLAG,
  ColumnKeyLedger,
  DEFAULT_COLUMN_KEY_TTL_MS,
  buildEnvelopeKeySource,
  formatColumnKeyMode,
  formatShreddability,
  shreddabilityOf,
} from "./data-key-envelope.js";
import { fenceColumnKeyGeneration } from "./column-key-fence.js";
import {
  ColumnKeyConfigurationRefused,
  formatColumnKeyConsistency,
  surveyColumnKeyConsistency,
  type ColumnKeyConsistency,
} from "./column-key-consistency.js";
import {
  formatColumnSecretRing,
  kekResolverFor,
  resolveColumnSecretRing,
  seedSecretOf,
} from "./column-secret-ring.js";
import { buildTenantCiphertextProbe } from "./tenant-ciphertext-probe.js";
import {
  bootErasureCoverageIsSuspect,
  formatBootErasureCoverage,
  recordStorageDeclarationFor,
} from "./boot-erasure-report.js";
import {
  formatEnvelopeTenantReadiness,
  surveyEnvelopeTenantReadiness,
} from "./envelope-tenant-readiness.js";
import { formatListSurfaceReport, surveyListSurfaces } from "./list-surface-survey.js";
import {
  formatViewPermissionSurvey,
  surveyViewPermissionOverrides,
  viewPermissionsAreSuspect,
} from "./view-permission-survey.js";
import {
  formatUniqueEnforcementReport,
  surveyUniqueEnforcement,
  uniqueEnforcementIsSuspect,
  type ObservedUniqueRefusal,
} from "./unique-enforcement.js";
import {
  formatUniqueIndexRefusal,
  observedUniqueRefusal,
  type UniqueIndexRefusalLine,
} from "./unique-index-refusal.js";
import {
  TENANT_WRITE_STATUS_DETAIL,
  probeTenantWriteStatus,
  type RekeyOptions,
  type TenantWriteStatus,
} from "./rekey.js";
import {
  formatPaymentAllocationCheck,
  formatSettlementCoverageReport,
  formatTaxRemittanceWiring,
  formatTenantPaymentAllocationCheck,
  formatTenantTaxRemittanceWiring,
  paymentAllocationCheckIsSuspect,
  settlementCoverageIsSuspect,
  taxRemittanceWiringIsSuspect,
  surveySettlementCoverage,
} from "./settlement-coverage-survey.js";
import {
  CLASSIFIED_WRITE_MASK_FLAG,
  buildSensitiveFieldPolicy,
  checkClassifiedWriteMask,
  formatSensitiveFieldSurvey,
  surveySensitiveFields,
  type SensitiveFieldDeclaration,
} from "./sensitive-field-policy.js";
import { formatAdminGrant, formatPackAdminGrant } from "./admin-grant.js";
import {
  formatTenantManifestSurvey,
  servedFromOf,
  surveyTenantManifest,
} from "./tenant-manifest-survey.js";
import { readFlagJsonFile } from "./flag-json-file.js";
import { formatModuleBillingSurvey } from "./module-billing.js";
import { wireModuleBilling } from "./module-billing-wiring.js";
import {
  IndustryPackBilling,
  formatPackBillingReport,
  formatPackBillingSurvey,
  packBillingChanged,
} from "./industry-pack-billing.js";
import { resolveStripeApiBaseUrl } from "./stripe-catalog.js";
import {
  buildCarrierClientsFromEnv,
  CarrierConfigRefused,
  isAcceptableCarrierBaseUrl,
} from "./carrier-tracking.js"; // ADR-0604
import { buildStripeChargeReader, resolvePaymentGatewaySecret } from "./payment-gateway.js"; // ADR-0604
import { ADYEN_REPORTS_BASE_URL_VAR, buildAdyenReportReader } from "./payment-gateway-adyen.js"; // ADR-0622
import {
  buildPaymentGatewaySource,
  PostgresPaymentDisputeLedger,
  PostgresPaymentGatewayStore,
} from "./payment-gateway-store.js"; // ADR-0604, ADR-0630
import {
  buildPaymentGatewayRoutes,
  PAYMENT_GATEWAY_RESYNC_OPERATION,
  decideResyncWorker,
} from "./payment-gateway-routes.js"; // ADR-0622
import {
  JOB_HEARTBEAT_EVERY_MS,
  rateLimitedWarning,
  withJobHeartbeat,
} from "./job-heartbeat-loop.js"; // ADR-0639
import { S3ObjectStore } from "@crossengin/files-s3";
import { PostgresFileStore } from "./file-store.js";
import { ObjectFileService } from "./file-service.js";
import {
  DEFAULT_FILE_CONTENT_TYPES,
  DEFAULT_FILE_MAX_BYTES,
  DEFAULT_FILE_URL_TTL_SECONDS,
} from "./file-route-options.js";
import {
  buildObjectStorageEraser,
  formatObjectStorage,
  globalS3Fetch,
  resolveObjectStorageEnv,
} from "./object-storage-env.js";
import { formatServingRoleSurvey, surveyServingRole } from "./serving-role-survey.js";
import { userIdentityFromStore } from "./user-identity.js";
import { payrollSignInsFromStore } from "./payroll-sign-ins.js";
import { formatGbBankHolidaySource, resolveGbBankHolidays } from "./gb-bank-holidays-env.js";
import {
  formatGbBankHolidayCoverage,
  formatGbModulusTable,
  resolveGbModulusTable,
} from "./gb-modulus-env.js";
import {
  CREDENTIAL_HASH_ADMISSION_MAY_SERVE,
  credentialHashAdmissionRemedy,
  formatCredentialHashAdmission,
  probeCredentialHashAdmission,
} from "./credential-hash-admission.js";
import {
  AbacObligationsUnevaluable,
  checkAbacObligations,
  formatAbacObligationCheck,
} from "./abac-obligations.js";
import {
  ABAC_POLICY_FLAG,
  buildAbacBatchEvaluator,
  buildAbacEvaluator,
  formatAbacPolicies,
  parseAbacPolicies,
  recordBearingPolicyKeys,
} from "./abac-policy.js";
import {
  CachedAbacAttributeDirectory,
  DEFAULT_ABAC_TTL_MS,
  abacAttributeDirectoryFromStore,
} from "./abac-attributes.js";
import {
  IDEMPOTENCY_FK_HINT,
  IDEMPOTENCY_GUARANTEE,
  IdempotencyPruneScheduler,
  ReportingIdempotencyStore,
} from "./gateway-idempotency.js";
import {
  DEFAULT_RETENTION_INTERVAL_MS,
  OperationalRetentionScheduler,
  formatRetentionPass,
  formatRetentionPolicy,
} from "./operational-retention.js";
import { DeliveryScheduler } from "./delivery-scheduler.js";
import {
  dueNotificationTenantSource,
  dueTenantSet,
  dueTenantSource,
} from "./notification-due-work.js";
import { PostgresDeliveryStore } from "./delivery-store.js";
import { PostgresRecipientResolver } from "./recipient-resolver.js";
import {
  buildSenderRegistryFromEnv,
  deliverableChannels,
  formatProviderSelections,
} from "./delivery-senders-env.js";
import {
  formatNotificationChannelSurvey,
  surveyNotificationChannels,
  type DispatchProducer,
} from "./notification-channel-survey.js";
import { buildBounceSecretResolverFromEnv } from "./bounce-webhook-env.js";
import {
  BOUNCE_WEBHOOK_PATH_PREFIX,
  buildBounceWebhookInterceptor,
} from "./bounce-webhook-routes.js";
import { BOUNCE_WEBHOOK_SOURCES } from "@crossengin/notification-providers";
import { PostgresSuppressionStore } from "./suppression-store.js";
import { PostgresDigestStore } from "./digest-store.js";
import { PostgresTemplateStore } from "./template-store.js";
import { templateContentSource } from "./delivery-content.js";
import {
  builtinFirst,
  builtinNoticeContent,
  senderIdentityFrom,
} from "./builtin-notice-content.js";
import { buildChannelCopyPlanner } from "./notification-channel-copies.js";
import { PostgresAuditEmitter, auditActor, auditEntry } from "./audit-log-store.js";
import { AmbientTransactions } from "./ambient-transaction.js";
import { buildEntityAuditRecorder, type EntityAuditRecorder } from "./entity-audit-recorder.js";
import { buildSubjectAccessOptions } from "./subject-access-recorder.js";
import { buildSubjectErasureWiring } from "./subject-erasure-wiring.js";
import { PostgresSubjectErasureRetentionStore } from "./subject-erasure-retention-store.js";
import {
  buildRetentionPeriodSource,
  buildScheduleSource,
  PostgresSubjectErasureRetentionPeriodStore,
} from "./subject-erasure-retention-periods.js";
import {
  DEFAULT_SUBJECT_ERASURE_RETENTION_SWEEP_MS,
  formatSubjectErasureRetentionItem,
  SubjectErasureRetentionScheduler,
} from "./subject-erasure-retention-sweep.js";
import { PostgresSubjectAccessRequestStore } from "./subject-access-request-store.js";
import { buildExtensionNoticeDispatch } from "./subject-access-notices.js";
import {
  SUBJECT_ACCESS_SWEEP_EVERY_MS,
  formatSubjectAccessDeadlineFinding,
} from "./subject-access-deadline-sweep.js";
import {
  buildSubjectAccessSupplements,
  PostgresSubjectAccessSupplementReads,
} from "./subject-access-supplements.js";
import { formatTenantSchemaRefusal } from "./tenant-schema-refusal-log.js";
import {
  buildLoginAuditRecorder,
  buildOidcLoginAuditRecorder,
  buildSamlLoginAuditRecorder,
} from "./login-audit.js";
import {
  TENANT_SCOPE_DENIED_OPERATION,
  TENANT_SCOPE_GRANTED_OPERATION,
  formatNotificationListGrant,
  describeInboxGrant,
  notificationListGrant,
  notificationListSelfGrant,
} from "./notification-routes.js";
import { randomUUID } from "node:crypto";
import { onceDigestOverrideReporter, renderDigest } from "./digest-template.js";
import { memberFromItem } from "./digest-assembler.js";
import {
  backfillRefusedAnything,
  backfillTenantBills,
  billWithholdingStampedFor,
  type BackfillRunRefusal,
  type BillWithholdingBackfillOptions,
  type BillWithholdingBackfillReport,
  type TenantBackfillReport,
} from "./bill-withholding-backfill.js";
import {
  NO_TENANT_REGISTRY_STANDING,
  decimalFieldIndexFromManifest,
  systemRequestId,
  temporalFieldIndexFromManifest,
  withDatetimeWireType,
  withDecimalWireType,
  type SubjectAccessOptions,
  type TransactionalEntityStore,
} from "@crossengin/operate-runtime";
import type { BillExtractionOptions } from "@crossengin/operate-runtime";
import { describeFaultError, manifestRouteSpecs } from "@crossengin/operate-runtime";
import type { SystemWriteOrigin, TenantEntityAccess } from "@crossengin/operate-runtime"; // Bank feeds (ADR-0616)
import { columnPlansForManifest, verifyColumnSchema } from "@crossengin/operate-runtime-pg";
import { rawFoldCall, searchFunctionCall } from "@crossengin/operate-runtime-pg"; // ADR-0664
import { probeReadableFold, type ReadableFoldProbe } from "./search-readable-fold.js"; // ADR-0664
import { resolvedClassifiedFields } from "@crossengin/kernel";
import { DIGEST_TEMPLATE_ID, digestLocale } from "./digest-assembly.js";
import { parseNotificationPolicy, type NotificationPolicy } from "./delivery-throttle.js";
import { JwksRefreshPoller, RemoteJwksProvider } from "./jwks.js";
import {
  buildJwksProvider,
  buildPrincipalWiring,
  formatScopeRoleReading,
  parseApiKeySpec,
  parseHmacKeySpec,
  parseMtlsClientSpec,
  parseJwksKeySpec,
  type JwksKeySpec,
  type JwtVerifyConfig,
} from "./principals.js";
import {
  REQUEST_SIGNING_ABSENCE_REFUSES_BOOT,
  formatRequestSigningSurvey,
  resolveRequestSigning,
} from "./request-signing.js";
import { formatEdgeTrustSurvey, resolveMtlsClients } from "./mtls-client.js";
import {
  formatApiKeySpecSource,
  formatWeakApiKeyTokens,
  resolveApiKeySpecs,
  SOURCE_EXPOSES_ARGV,
  surveyApiKeyTokens,
} from "./api-key-source.js";
import {
  formatStripeSecrets,
  resolveStripeSecrets,
  stripeRequirementRefusal,
  stripeUnusedSecretWarnings,
} from "./stripe-secret-source.js";
import { buildHealthInterceptor, buildPostgresReadinessCheck, HEALTH_PATHS } from "./health.js";
import {
  coverageFromMountedSurfaces,
  servedSurface,
  STRIPE_WEBHOOK_PATH,
  undescribableRegisteredRoutes,
  type OutOfRegistrySurfaceKind,
} from "./served-surface.js";
import {
  AUTH_TOKEN_PATH,
  buildAuthTokenInterceptor,
  isAuthTokenPath,
  DEFAULT_LOGIN_LOCKOUT_ATTEMPTS,
  DEFAULT_LOGIN_LOCKOUT_SECONDS,
  parseLoginLockout,
  verifyLogin,
  type LoginOutcome,
  type MembershipRoleResolver,
  type MintedToken,
} from "./auth-token-route.js";
import {
  LoginAdmission,
  buildShedReporter,
  defaultLoginAdmissionPolicy,
} from "./login-admission.js";
import { formatCredentialAuth, resolveCredentialAuth } from "./credential-auth-env.js";
import {
  ensureSearchExtension,
  searchExtensionLine,
  searchReachTable,
} from "@crossengin/operate-runtime-pg";
import {
  ensureDeclaredIndexes,
  formatDeclaredIndexPlan,
  formatDeclaredIndexResults,
} from "@crossengin/operate-runtime-pg";
import {
  AI_MAX_OUTPUT_TOKENS_VAR,
  AI_MODEL_PRICE_VAR,
  AI_PROVIDER_TIMEOUT_VAR,
  AiSettingInvalid,
  aiModelLine,
  aiSettingSource,
  parseAiMaxOutputTokens,
  parseAiProviderTimeoutMs,
  resolveAiModel,
  resolveAiSetting,
} from "./ai-model-source.js";
import { buildCredentialRoutes, DEFAULT_MIN_PASSWORD_LENGTH } from "./credential-routes.js";
import { buildOidcAdminRoutes } from "./oidc-admin-routes.js";
import { OidcIssuerDirectory } from "./oidc-client.js";
import { formatOidcLogin, resolveOidcLogin } from "./oidc-env.js";
import { buildOidcLoginInterceptor, isOidcPath, OIDC_CALLBACK_PATH } from "./oidc-login-route.js";
import { PostgresOidcProviderStore } from "./oidc-provider-store.js";
import { buildSamlAdminRoutes } from "./saml-admin-routes.js";
import {
  formatSamlKeySealing,
  formatSamlLogin,
  resolveSamlKeySealing,
  resolveSamlServiceProvider,
} from "./saml-env.js";
import { buildSamlLogoutRoutes } from "./saml-logout-route.js";
import { buildSamlLoginInterceptor, isSamlPath, SAML_ACS_PATH } from "./saml-login-route.js";
import { PostgresSamlProviderStore } from "./saml-provider-store.js";
import { deriveAccessRequestContactKey, hashPassword, pepperRingOf } from "@crossengin/crypto";
import {
  AccessRequestSweeper,
  ACCESS_REQUEST_INTAKE_PATH,
  ACCESS_REQUEST_MAX_BODY_BYTES,
  ACCESS_REQUEST_SUBMISSIONS_PER_MINUTE,
  PostgresAccessRequestStore,
  SubmissionWindow,
  buildAccessRequestIntake,
  buildAccessRequestRoutes,
  isAccessRequestIntakePath,
} from "./access-requests.js";
import { formatAccessRequestBootLine, resolveAccessRequestIntake } from "./access-request-env.js";
import {
  CAREERS_MAX_BODY_BYTES_WITH_CV,
  CAREERS_PATH_PREFIX,
  CAREERS_SUBMISSIONS_PER_MINUTE,
  CAREERS_SUBMISSIONS_PER_MINUTE_PER_COMPANY,
  CompanySubmissionWindows,
  buildCareersIntake,
  cvStorageFromFileService,
  isCareersSubmissionPath,
} from "./careers.js";
import {
  careersWithdrawalLink,
  signConsentWithdrawalToken,
  verifyConsentWithdrawalToken,
} from "./careers-consent.js";
import { applicantNoticeEffect } from "./applicant-notice-effect.js";
import { payslipNoticeEffect } from "./payslip-notice-effect.js";
import {
  APPLICANT_WITHHELD_CODES,
  applicantAddressOf,
  interviewPlaceOf,
} from "./applicant-notices.js";
import {
  buildApplicationReceivedDispatches,
  formatCareersFollowUp,
  recruitingNoticeContent,
} from "./recruiting-notices.js";
import type { RecruitingCareersWiring } from "./recruiting-routes.js";
import {
  STARTER_CHART_PROVISIONED_OPERATION,
  buildStarterChartRoutes,
  type StarterChartProvisioner,
} from "./starter-chart-routes.js";
import { platformAuthorityRoles } from "./platform-authority.js";
import { PostgresCredentialStore } from "./credential-store.js";
import {
  CachedSessionStandingDirectory,
  formatSessionStanding,
  type SessionStandingRefusal,
} from "./session-standing.js";
import { DEFAULT_SESSION_TOKEN_SECONDS, mintSessionToken } from "./token-mint.js";
import {
  PersistentMarketplaceInstallEngine,
  PostgresInstallationStore,
  PostgresPackVersionStore,
  buildPersistentPackSubmissionEngine,
} from "@crossengin/marketplace-runtime-pg";
import {
  JOB_RUN_STATUSES_WRITTEN,
  PostgresJobRunEngine,
  PostgresWorkflowDefinitionStore,
  buildJobHandlerRegistry,
  buildPersistentEngine,
  enqueueJobRunNow,
  liveJobWorker,
  buildJobWorkerHeartbeat,
  WorkflowReplayer,
  describeVerifyReport,
  formatWorkflowEngineReach,
  listClaimTenants,
  probeWorkProbeFunctions,
  formatWorkProbeAvailability,
  dueWorkTenantSource,
  listTenantsWithDueWork,
  WorkflowDefinitionReloader,
  type WorkProbeAvailability,
  probeJobQueueVisibility,
  requestJobCancellation,
  runInWorkflowTenant,
  surveyManifestWorkflows,
  type JobHandlerProvider,
  type PersistentEngineBundle,
} from "@crossengin/workflow-runtime-pg";
import {
  DeletionReconciler,
  DeletionRunner,
  pendingDeletionRequests,
  PostgresDeletionRequestStore,
  PostgresLifecycleEventStore,
  PostgresTombstoneStore,
  PIPELINE_PERFORMED_SUBSYSTEMS,
  censusBootSchemaTables,
  deleteTenantAtomically,
  formatDeadlineFinding,
  lifecycleTrailGaps,
  probeLifecycleTrail,
  type ObjectStorageEraser,
} from "@crossengin/tenant-lifecycle-pg";
import {
  formatDeletionConnectionLine,
  buildDeletionPreflight,
  createsTenantSchemasAfterBoot,
  probeDeletionConnection,
  resolveDeletionOwnerConfig,
  tenantSchemaDroppable,
} from "./deletion-owner-connection.js";
import { ensureTenantServing } from "./tenant-schema-privilege.js";
import {
  formatLeftoverTenantSchemas,
  surveyLeftoverTenantSchemas,
} from "./tenant-schema-leftovers.js";
import {
  adoptProvisionedTenantSchemaOwner,
  formatTenantSchemaOwner,
  probeTenantSchemaOwner,
  resolveTenantSchemaOwner,
  servingRoleCreatesSchemas,
  type TenantSchemaOwnerSource,
} from "./tenant-schema-owner.js";
import {
  DEFAULT_DEADLINE_WARNING_DAYS,
  DeletionCapabilitiesSchema,
  TENANT_LIFECYCLE_STATES,
  absentSubsystemsFor,
  blocksReads,
  blocksWrites,
  requiredSubsystemsFor,
  unerasedSubsystemsFor,
  type DeletionCapabilities,
  type TenantLifecycleState,
} from "@crossengin/tenant-lifecycle";
import type {
  ExtraGatewayRoute,
  SystemEntityAccess,
  TaxRemittanceWiring,
  TenantStandingReader,
  WriteMaskMode,
} from "@crossengin/operate-runtime";
import {
  PACK_INSTALL_EFFECT,
  buildMarketplaceAdminRoutes,
  loadPackCatalog,
  surveyPackCatalog,
  formatPackCatalogSurvey,
} from "./marketplace-admin.js";
import {
  MARKETPLACE_LIVE_TENANT_STATUSES,
  buildMarketplaceTenantContext,
  formatMarketplaceTenantFacts,
} from "./marketplace-tenant-context.js";
import {
  PackTenancyRevisit,
  findPlatformAdminAudiences,
  formatPackTenancyRevisit,
} from "./marketplace-tenancy-revisit.js";
import { buildMarketplaceAuthoringRoutes } from "./marketplace-authoring.js";
import { PreAuthLimiter, formatPreAuthLimit, preAuthLimitedResponse } from "./pre-auth-limit.js";
import {
  PostgresTenantStore,
  TENANT_CREATED_OPERATION,
  buildPlatformAdminRoutes,
  type TenantCreationEvent,
} from "./platform-admin.js";
import {
  CachedTenantStatusDirectory,
  surveyTenantStatusCoverage,
  tenantStatusDirectoryFromStore,
  type TenantStatusGateOptions,
} from "./tenant-status-gate.js";
import { formatResidencyGate } from "./residency-gate.js";
import { buildTenantStateMover } from "./tenant-state-mover.js";
import {
  MEMBERSHIP_GRANTED_OPERATION,
  MEMBERSHIP_TRANSITIONED_OPERATION,
  PostgresUserStore,
  REGISTRY_REFUSED_OPERATION,
  buildPlatformUserRoutes,
} from "./platform-users.js";
import { formatUserFkReadiness, surveyUserFkReadiness } from "./user-fk-readiness.js";
import { buildIncidentRoutes } from "./incident-routes.js";
import {
  buildIntegrations,
  formatIntegrations,
  producedPlatformEventsFor,
} from "./integrations-wiring.js";
import { buildIntegrationRoutes } from "./integrations-routes.js";
import { MESSAGE_SENDER_SECRET_VAR, resolveMessageSenderSecret } from "./message-sender-model.js";
import { SesIdentityClient, TwilioAccountChecker } from "./message-sender-providers.js";
import { buildMessageSenderRoutes } from "./message-sender-routes.js";
import { PostgresMessageSenderStore } from "./message-sender-store.js";
import { installTenantRouting, MessageSenderDirectory } from "./tenant-message-senders.js";
import { buildTrackTrace, formatTrackTrace } from "./track-trace-wiring.js"; // Drug track-and-trace (ADR-0543)
import { buildTrackTraceRoutes, TRACK_TRACE_REQUEUED_OPERATION } from "./track-trace-routes.js"; // Drug track-and-trace (ADR-0543)
import { buildBankFeedRoutes } from "./bank-feed-routes.js"; // Bank feeds (ADR-0616)
import { BANK_FEED_BOOT_CONSENT_RESTATEMENTS, BankFeedService } from "./bank-feed-service.js"; // Bank feeds (ADR-0616, ADR-0664)
import {
  BankFeedRevocationSweep,
  BankFeedRevocationTimers,
  armPendingRevocations,
} from "./bank-feed-revocation-timers.js"; // ADR-0641, ADR-0652
import { PostgresBankFeedStore, PostgresBankFeedWebhookDeliveries } from "./bank-feed-store.js"; // Bank feeds (ADR-0616, ADR-0619)
import { BANK_FEED_WEBHOOK_PREFIX, buildBankFeedWebhookInterceptor } from "./bank-feed-webhooks.js"; // Bank feeds (ADR-0616)
import { resolveBankFeedWiring } from "./bank-feed-wiring.js"; // Bank feeds (ADR-0616)
import type { NotificationChannel } from "@crossengin/notifications";
import {
  EVERY_PERSON,
  PREFERENCE_ADMIN_OPERATION,
  PREFERENCE_CLEARED_OPERATION,
  PREFERENCE_DENIED_OPERATION,
  PREFERENCE_SET_OPERATION,
  buildPreferenceRoutes,
  describeSelfGrant,
} from "./preference-routes.js";
import { buildAccountPhoneRoutes } from "./account-phone-routes.js";
import { buildAccountLanguageRoutes } from "./account-language-routes.js";
import { PostgresPhoneVerificationStore } from "./phone-verification.js";
import {
  UNSUBSCRIBE_PATH,
  buildUnsubscribeInterceptor,
  isUnsubscribePath,
  sealUnsubscribeToken,
  unsubscribeLink,
} from "./notification-unsubscribe.js";
import { buildPushSubscriptionRoutes } from "./push-subscription-routes.js";
import { buildDeviceTokenRoutes } from "./device-token-routes.js";
import { PostgresDeviceTokenStore } from "./device-token-store.js";
import { fanOutNativePush, NativePushChannelSender } from "./native-push-sender.js";
import { PostgresPushSubscriptionStore } from "./push-subscription-store.js";
import { WebPushClient } from "@crossengin/notification-providers";
import { noticeLanguageOf } from "./builtin-notice-content.js";
import { fanOutWebPush } from "./web-push-sender.js";
import { webPushPayload } from "./web-push-notice.js";
import { PostgresNotificationPreferenceStore } from "./preference-store.js";
import { buildFlagRoutes, formatFlagSurface } from "./flag-routes.js";
import {
  PENDING_DELETION_ADMISSION_MAY_SERVE,
  decidePendingDeletionAdmission,
  pendingDeletionAdmissionMessage,
} from "./pending-deletion-admission.js";
import { PostgresTenantManifestStore, manifestSummary } from "./tenant-manifests.js";
import {
  buildDesignDesigner,
  buildDesignProviderFromEnv,
  designParentPackOf,
  DEFAULT_DESIGN_MAX_TOKENS,
} from "./ai-design.js";
import {
  formatAiTenantPseudonym,
  resolveAiTenantPseudonymSource,
  tenantPseudonymForOf,
} from "./ai-tenant-pseudonym.js";
import { buildAiDesignRoutes } from "./ai-design-routes.js";
import {
  buildAiActionRecorder,
  buildAiAssist,
  formatAiAssist,
  parseAiFeatureCeilings,
  type AiAssist,
} from "./ai-assist.js";
import { buildDesignNarrativeRoutes, formatDesignNarrative } from "./design-change-narrative.js";
import { reviewerChangeSummary, tenantChangeSummary } from "./design-change-summary.js";
import { buildRecordQueryRoutes } from "./record-query-routes.js";
import { buildAnomalyNarrator } from "./anomaly-narrative.js";
import {
  DEFAULT_UNUSUAL_ENTRIES_CEILING,
  type UnusualEntriesNarrator,
  type UnusualEntriesOptions,
} from "@crossengin/operate-runtime";
import { buildRefusalExplanationRoutes } from "./refusal-explanation-route.js";
import { buildImportMappingAssist } from "./import-mapping-assist.js";
import type { ImportMappingAssist, RecordImportOptions } from "@crossengin/operate-runtime";
import { buildBillDocumentReader, formatDocumentExtraction } from "./ai-document-extraction.js";
import {
  TenantGatewayCache,
  bearerTenantVerifier,
  buildPerTenantDispatch,
  markPreAuthCounted,
} from "./tenant-gateway-cache.js";
import { buildTenantManifestLineage } from "./tenant-manifest-lineage.js";
import {
  ManifestActivationPoller,
  PostgresActivationWatermarkSource,
  combinedWatermarkSource,
} from "./manifest-activation-poller.js";
import { DEFAULT_AI_DESIGN_MAX_USD_PER_MONTH, buildAiDesignBudget } from "./ai-design-budget.js";
import { buildActivationCheck } from "./activation-check.js";
import {
  INDUSTRY_PACK_CHANGED_OPERATION,
  buildIndustryPackCatalog,
  formatIndustryPackCatalog,
  type IndustryPackCatalog,
} from "./industry-packs.js";
import { PostgresIndustryPackStore } from "./industry-pack-store.js";
import {
  columnIndustryPackStorage,
  documentIndustryPackStorage,
  requireColumnStorage,
  type IndustryPackStorage,
} from "./industry-pack-storage.js";
import { buildIndustryPackService, type IndustryPackService } from "./industry-pack-service.js";
import { buildIndustryPackRoutes } from "./industry-pack-routes.js";
import { buildTenantServingResolver, type TenantServingResolver } from "./tenant-serving.js";
import {
  AiModelPriceInvalid,
  decideAiDesignPricing,
  parseDeclaredModelPrice,
} from "./ai-design-pricing.js";
import {
  buildAiProviderResidencyGate,
  formatAiProviderResidency,
} from "./ai-provider-residency.js";
import { PostgresDesignJobStore } from "./design-jobs.js";
import { PostgresDesignReviewStore } from "./design-review-store.js";
import {
  buildDesignReviewRoutes,
  diffFragment,
  formatFourEyesLine,
} from "./design-review-routes.js";
import { buildIntegrityVerdictRoutes } from "./integrity-verdict-routes.js";
import { buildJobCancelRoutes } from "./job-cancel-routes.js";
import {
  buildTenantErasureRoutes,
  SchemaNotDroppableByDeletionRole,
} from "./tenant-erasure-routes.js";
import {
  TENANT_DELETED_OPERATION,
  buildTenantDeletionRoutes,
  newTombstoneId,
} from "./tenant-deletion-routes.js";
import {
  buildDeletionRequestRoutes,
  newRequestId,
  recordTenantLifecycle,
} from "./deletion-request-routes.js";
import { DeletionEscalationConfigSchema } from "./deletion-escalation-config.js";
import { DeletionEvidenceEscalator } from "./deletion-evidence-escalation.js";
import { buildPageDispatcher, buildPageSendersFromEnv } from "./page-senders-env.js";
import { PageRecorder, formatPageRecord } from "./page-record.js";
import { formatPageReport, type PageDeliveryReport } from "@crossengin/notification-providers";
import type { PageDirective } from "@crossengin/observability-runtime";
import {
  DEFAULT_DELETION_EXECUTED_BY,
  DeletionScheduler,
  TENANT_WIDE_KIND_BY_SCOPE,
  type TombstoneSweepPage,
  type TombstoneSweepProgress,
} from "./deletion-scheduler.js";
import { buildAuditReadRoutes, entityFieldLookupFrom } from "./audit-read-routes.js";
import {
  BACKFILL_DENIED_OPERATION,
  BACKFILL_GRANTED_OPERATION,
  buildReadStateRoutes,
} from "./read-state-routes.js";
import { PostgresFaxObservationStore } from "./fax-observation-store.js";
import { appendIncidentNote } from "./incident-note.js";
import {
  formatIncidentLifecycle,
  surveyIncidentLifecycle,
  type DeletionEscalationWiring,
  type IntegrityProofWiring,
} from "./incident-lifecycle-survey.js";
import { PostgresReadStateStore } from "./read-state-store.js";
import { buildWorkflowCancellationRoutes } from "./workflow-cancellation-routes.js";
import {
  buildWorkflowWorkerSupervisor,
  consoleWorkflowWorkerEvents,
  parseWorkflowWorkerConfig,
  WORKER_POLL_PASS,
  type WorkflowWorkerKind,
  type WorkflowWorkerSupervisor,
} from "./workflow-workers.js";
import { PostgresAuditReadStore } from "./audit-read-store.js";
import { buildNotificationTemplateRoutes } from "./notification-template-routes.js";
import { PostgresNotificationTemplateStore } from "./notification-template-store.js";
import {
  PostgresIntegrityVerdictStore,
  attestedWitnessFrom,
  storedVerdictCensusFrom,
} from "./integrity-verdict-store.js";
import { assessManifestRisk } from "./design-review.js";
import { projectManifestView } from "./manifest-view.js";
import { buildDiffLineage, diffManifests, type DiffLineage } from "./manifest-diff.js";
import { enrolNewProposalsForReview } from "./review-enrolment.js";
import { buildDesignDecisionDispatch } from "./design-notifications.js";
import { PostgresNotificationStore } from "./notification-store.js";
import { buildNotificationRoutes } from "./notification-routes.js";
import {
  AutomationNoticeScheduler,
  automationNoticeContent,
  buildDeviceTokenMovedDispatch,
  buildErasureReviewDispatches,
  notifiedRolesWithoutInbox,
  PV_NOTICE_ROLE,
  LOT_BALANCE_DRIFT_NOTICE_ROLES,
  PostgresFailedJobRunSource,
  type UnusualEntriesScanPlan,
  type PayrollLinkScanPlan,
  PAYROLL_LINK_SCAN_EVERY_MS,
  PAYROLL_LINK_STALE_NOTICE_ROLE,
  PAYROLL_LINK_REMINDER_DAYS,
  formatPayrollLinkReminderLine,
  payrollLinkReminderEveryMs,
} from "./automation-notices.js";
import { startDesignJob, type DesignRunnerInput } from "./design-runner.js";
import {
  PostgresEstimateInflationStore,
  PostgresTenantCostStore,
} from "@crossengin/ai-architect-runtime-pg";
import { loadResidencyDirectory } from "./residency-source.js";
import { RegionSchema, type Region } from "@crossengin/residency";
import { PackPublisherRegistry, parsePackPublisherSpec } from "@crossengin/marketplace";
import type { TenantResidencyDirectory } from "@crossengin/residency-runtime";
import { PostgresTenantResidencyDirectory } from "@crossengin/residency-runtime-pg";
import {
  applyHttpListenerSettings,
  closeListener,
  formatHttpListenerSettings,
  resolveHttpListenerSettings,
} from "./http-listener.js";
import {
  OperateHttpServer,
  buildOperateHttpServer,
  internalErrorResponse,
  logServerError,
  type TeamChatServerWiring,
  type ReportBuilderServerWiring,
  type WebhookRoute,
} from "./server.js";
import { backfillChatSearchIndex, PostgresTeamChatStore } from "./team-chat-store.js";
import { PostgresSavedReportStore } from "./report-builder-store.js";
import {
  RECORD_SEARCH_BOUNDS,
  RecordSearchRateLimiter,
  type RecordSearchWiring,
} from "./record-search-routes.js";
import { declaredReports } from "./report-declared.js";
import { PostgresReportScheduleStore } from "./report-schedule-store.js";
import {
  REPORT_SCHEDULE_TICK_MS,
  ReportPeopleDirectory,
  ReportScheduleScheduler,
  type ReportRunAuditEvent,
  type ReportRunnerResolution,
} from "./report-schedule-runner.js";
import { declaredStoragePort, declaredWebhookPort } from "./report-declared-ports.js";
import {
  DECLARED_REPORT_WEBHOOK_EVENT,
  DeclaredReportScheduleRunner,
  type DeclaredStoragePort,
} from "./report-declared-schedule.js";
import {
  DECLARED_SLOT_MIN_KEEP_DAYS,
  PostgresDeclaredReportStore,
} from "./report-declared-store.js";
import { chatNoticeContent } from "./team-chat-model.js";
import { finalizeOuterResponse, pathOfUrl, payloadTooLargeResponse } from "./outer-response.js";
import { ServingMetrics, type RequestObserver } from "./metrics.js";
import {
  formatMetricsListener,
  isLoopbackHost,
  startMetricsListener,
  type RunningMetricsListener,
} from "./metrics-listener.js";
import { QueueGaugeScheduler } from "./metrics-queue-reader.js";
import { startServeTracing } from "./serve-tracing.js";
import {
  TRACEPARENT_HEADER,
  TRACERESPONSE_HEADER,
  traceOutboundSender,
  type RequestTracing,
} from "./trace-context.js";
import { OPERATE_SERVER_VERSION } from "./version.js";
import {
  JobScheduler,
  PostgresTenantSource,
  SCHEDULE_REVALIDATE_MS,
  StaticTenantSource,
  type ScheduledJobsAnswer,
  type TenantSource,
} from "./scheduler.js";
import { PostgresEntityEventSink } from "./entity-events.js";
import { buildSloEnforcement, loadSloConfig } from "./slo-config.js";
import { formatSloRollbackSurvey, surveySloRollbacks } from "./slo-rollback-survey.js";
import { formatManifestSectionSurvey, surveyManifestSections } from "./manifest-section-survey.js";
import { formatReportSurfaceSurvey, surveyReportSurfaces } from "./report-surface-survey.js";
import {
  deriveSloConfig,
  loadSloDefaultsOverride,
  sloDefaultsOptionsFromOverride,
} from "./slo-defaults.js";
import {
  buildDrReadinessLifecycle,
  loadDrReadinessConfig,
  type DrReadinessLifecycle,
} from "./dr-readiness.js";
import {
  buildAccessReviewsLifecycle,
  loadAccessReviewsConfig,
  type AccessReviewsLifecycle,
} from "./access-reviews-lifecycle.js";
import { AuthLiveGrantSource, apiKeyPrincipalProvider } from "./live-grants.js";
import {
  buildCertificationLifecycle,
  loadCertificationConfig,
  type CertificationLifecycle,
} from "./certification.js";
import { IntegrityEscalator, formatIntegrityEscalation } from "./integrity-escalation.js";
import {
  DEFAULT_INTEGRITY_PROOF_CONFIG,
  buildIntegrityProofLifecycle,
  integrityConfigScopes,
  loadIntegrityProofConfig,
  formatIntegrityProof,
  type IntegrityProofLifecycle,
} from "./integrity-proof.js";
import {
  auditChainStore,
  buildAuditChain,
  ed25519ChainSigner,
  resolveAuditPolicy,
  type AuditChain,
  type AuditChainConfig,
} from "./audit-chain.js";
import {
  AUDIT_CHAIN_SIGNING_KEY_VAR,
  KEY_SOURCE_EXPOSES_A_LAYER,
  chainTrustFromEnv,
  formatAuditChain,
  formatChainTrust,
  loadAuditChainFile,
  resolveAuditChain,
} from "./audit-chain-env.js";
import {
  COVERAGE_REACHES_A_TENANT,
  chainScopeStatuses,
  formatChainScopes,
  surveyChainScopes,
} from "./chain-scope-survey.js";
import {
  registerAuditChainKey,
  untrustedRegisteredChainKeys,
} from "./audit-chain-key-registration.js";
import {
  DEFAULT_CHECKPOINT_CONFIG,
  buildCheckpointLifecycle,
  configScopes,
  loadCheckpointConfig,
  tenantSourceScopes,
  type CheckpointLifecycle,
} from "./checkpoint-scheduler.js";
import {
  PostgresDataKeyStore,
  type DataKeyRewrap,
  PostgresKeyRegistry,
  rekeyTenant,
  surveyTenantRekey,
  type TenantRekeyResult,
  type TenantRekeySurvey,
} from "@crossengin/crypto-pg";
import { PostgresChainCheckpointStore, PostgresChainLogReader } from "@crossengin/forensics-pg";
import {
  PersistentIncidentEngine,
  PostgresIncidentDeclarer,
  PostgresIncidentStore,
  PostgresPostmortemStore,
} from "@crossengin/incident-response-runtime-pg";
import {
  buildTenantAuditPolicyCache,
  type TenantAuditPolicyLifecycle,
} from "./audit-sampling-policy-source.js";
import {
  PinnedChainKeys,
  formatChainVerification,
  requirePinnedChainKeys,
  resolverFor,
  verifyChainForAudit,
  verifyChainWitnessMemory,
  type ChainVerificationReport,
} from "./chain-verify.js";
import {
  auditAnchors,
  chainTruncation,
  formatAnchorAudit,
  type AnchorAuditReport,
  type ChainTruncationCheck,
} from "./anchor-audit.js";
import type { WitnessMemoryCheck } from "./witness-memory.js";
import { buildRequestMetering, loadMeteringConfig, type RequestMetering } from "./metering.js";
import {
  buildStripeUsageSync,
  loadStripeUsageSyncConfig,
  type StripeUsageSync,
} from "./stripe-usage-sync.js";
import { PostgresJobInvoker, buildActionRoleMap } from "./job-invoke.js";
import {
  buildErpJobProviders,
  ERP_KNOWN_JOB_IDS,
  erpJobCoverage,
  unionErpJobCoverage,
  type CarrierTracking,
  type ErpJobCoverage,
  type JobAccessResolver,
} from "./erp-job-handlers.js";
import {
  buildTenantJobSource,
  companyJobClaimLimits,
  formatConfinedJobClaimLine,
  formatJobClaimLimits,
  formatPackJobCoverage,
  formatUnservableJobFinding,
  reportDesignJobs,
  surveySellablePackJobs,
  TENANT_JOB_WITHHELD_DETAIL,
  type DesignJobReport,
  type TenantJobSource,
} from "./tenant-jobs.js";
import { buildEinvoicing } from "./einvoice-wiring.js"; // E-invoicing (ADR-0530, ADR-0531)
import {
  buildEcbRatesSource,
  buildOpenExchangeRatesSource,
  composeUsdPegs,
  orderFxRatesSources,
  readOpenExchangeRatesAppId,
  type FxRatesPlan,
  type FxRatesSource,
} from "./fx-rates.js";
import { tenantStandingFromDirectory } from "./job-tenant-standing.js";
import {
  entitlementGateSourceOf,
  formatEntitlementSurvey,
  subscriptionCoverageWarrantsWarning,
  surveySubscriptionCoverage,
} from "./entitlement-survey.js";
import {
  isUnservableJobVerdict,
  surveyManifestJobs,
  type JobDeclaration,
  type JobProducer,
} from "@crossengin/jobs";

function firstHeader(v: string | readonly string[] | undefined): string | undefined {
  return v === undefined ? undefined : Array.isArray(v) ? v[0] : (v as string);
}

function jsonRaw(status: number, body: unknown): RawHttpResponse {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return {
    status,
    headers: { "content-type": "application/json", "content-length": bytes.byteLength.toString() },
    body: bytes,
  };
}

/** The slice of Node's `IncomingMessage` the adapter reads. */
export interface NodeReqLike extends AsyncIterable<Uint8Array> {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly socket?: { readonly remoteAddress?: string | undefined } | undefined;
}

/** The slice of Node's `ServerResponse` the adapter writes. */
export interface NodeResLike {
  writeHead(status: number, headers?: Record<string, string>): void;
  end(chunk?: Uint8Array): void;
}

/**
 * Kept as a re-export, not a second definition: this was the only cap for the whole of P1.7 and
 * callers import it. It is now the *default*, and the enforcement lives in `request-body-limit.ts`
 * so the Node listener and the Fetch adapter cannot drift apart on what the cap is or when it fires.
 */
export const MAX_REQUEST_BODY_BYTES = DEFAULT_MAX_REQUEST_BODY_BYTES;

/**
 * Who a page's timeline note is attributed to (ADR-0327).
 *
 * `TimelineEntry.actorUserId` is a non-empty string, not a uuid, and the deployment is the honest
 * answer: no human chose to page, a scheduler did. The same name the escalation configs default
 * `declaredBy` to, so the declaration and the page it caused read as one actor on the timeline.
 */
export const PAGE_NOTE_ACTOR = "operate-server";

/** The dispatch surface the Node listener needs — an `OperateHttpServer` or a per-tenant wrapper. */
/**
 * Whether this deployment can write audit rows at all — which is exactly "does it have a database",
 * and deliberately **not** a list of features any more (ADR-0327).
 *
 * `needsAuditEmitter` used to answer this by enumerating every flag whose feature writes an audit
 * row, and the list was forgotten three times. ADR-0288: gating the emitter on `--ai-design` meant a
 * deployment running only `--integrity-proof-config` reported `audited=false` for every escalation,
 * and the row that ADR relies on was never written. Then `--audit-read-routes`, whose recorder is
 * *required*, was added without being added to the list, so the surface refused to mount and a
 * deployment that asked for it silently got nothing — found by booting the real server, not by a
 * test. The list grew a test per flag after that, and the third miss still got through it:
 * `--deletion-escalation-config` was listed in the test and **absent from the predicate**, and the
 * test passed anyway because the argument parser happens to turn `--deletion-request-routes` on
 * alongside it. A per-flag test over a hand-maintained list cannot catch a flag missing from both.
 *
 * So the list is gone. Constructing a `PostgresAuditEmitter` is an object allocation — no
 * connection, no scheduler, no DDL — so gating it never bought anything and cost three defects. The
 * emitter now exists whenever a connection does, which is the only condition that was ever real, and
 * a feature added tomorrow cannot omit itself from a list that no longer exists.
 */
export function auditEmitterAvailable(options: { readonly store: string }): boolean {
  return options.store === "pg";
}

export interface DispatchTarget {
  dispatch(raw: RawHttpRequest, body: Uint8Array | null): Promise<RawHttpResponse>;
}

/**
 * Builds a Node `http` request listener over an `OperateHttpServer`: collects
 * the body, dispatches through the gateway, and writes the `RawHttpResponse`. A
 * dispatch throw becomes a 500 problem document rather than a hung socket.
 */
export function createNodeRequestListener(
  server: DispatchTarget,
  maxRequestBodyBytes?: number | null,
  /**
   * Per-route overrides (ADR-0331), chosen by longest matching path prefix.
   *
   * The URL is the *only* thing available before the body is read, which is what bounds this: a
   * **per-tenant** limit is not expressible here and is deliberately not attempted. The tenant
   * comes from the credential, and resolving one means verifying a JWT — which is a pipeline stage
   * inside the gateway, after the body. Doing it here would put a second verification path in
   * front of the first, to pick a buffer size.
   */
  routeBodyLimits: readonly RouteBodyLimit[] = [],
  /**
   * Metrics (ADR-0597): each request is observed from the first byte to the response, including a
   * 413 and a listener 500, and the gateway names its operation through the observation's context.
   */
  observer: RequestObserver | null = null,
  /**
   * W3C trace context (ADR-0603): each request runs inside its trace, so log lines carry its ids
   * and outbound calls carry its `traceparent`; every response carries `traceresponse`.
   */
  tracing: RequestTracing | null = null,
): (req: NodeReqLike, res: NodeResLike) => Promise<void> {
  // Resolved once, at build time, rather than per request: an out-of-band limit must fail the boot,
  // not every request after it. Each override is range-checked the same way, for the same reason.
  const limit = resolveMaxRequestBodyBytes(maxRequestBodyBytes);
  const overrides = routeBodyLimits.map((o) => ({
    prefix: o.prefix,
    bytes: resolveMaxRequestBodyBytes(o.bytes),
  }));
  return async (req, res) => {
    const span = tracing?.beginRequest(req.headers[TRACEPARENT_HEADER]) ?? null;
    if (span === null) return handle(req, res, null);
    return span.within(() => handle(req, res, span));
  };
  async function handle(
    req: NodeReqLike,
    res: NodeResLike,
    span: ReturnType<RequestTracing["beginRequest"]> | null,
  ): Promise<void> {
    const observation = observer?.begin() ?? null;
    // The last step before the socket, on every exit (ADR-0473): the six security headers merged,
    // an id ensured, and a 5xx no inner layer reported logged under the id it was given.
    const finalize = (response: RawHttpResponse): RawHttpResponse => {
      const outer = finalizeOuterResponse(response, {
        method: req.method ?? "GET",
        path: pathOfUrl(req.url ?? "/"),
        onUnreportedServerError: logServerError,
      });
      const finalized =
        span === null
          ? outer
          : {
              ...outer,
              headers: { ...outer.headers, [TRACERESPONSE_HEADER]: span.responseHeader },
            };
      observation?.end(finalized.status);
      span?.end(req.method ?? "GET", finalized.status);
      return finalized;
    };
    try {
      const body = await readLimitedBody(req, routeBodyLimitFor(req.url ?? "/", overrides, limit));
      const raw: RawHttpRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        remoteAddress: req.socket?.remoteAddress ?? null,
      };
      const dispatched =
        observation === null
          ? await server.dispatch(raw, body)
          : await observation.within(() => server.dispatch(raw, body));
      const response = finalize(dispatched);
      res.writeHead(response.status, response.headers);
      res.end(response.body ?? undefined);
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) {
        // One 413 for both transports, on the registry's base rather than `/problems/`.
        const tooLarge = finalize(payloadTooLargeResponse(err.message, err.limitBytes));
        res.writeHead(tooLarge.status, tooLarge.headers);
        res.end(tooLarge.body ?? undefined);
        return;
      }
      // The exception's message went into this body until now — reachable before authentication,
      // since a body read or a dispatch target that throws is reached by any caller. It goes to the
      // log under an id the caller is given instead, which is the only half the caller can use.
      const requestId = `req_${Date.now().toString(36)}${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      logServerError({
        requestId,
        status: 500,
        method: req.method ?? "GET",
        path: (req.url ?? "/").split("?")[0]!.slice(0, 512),
        operationId: null,
        stage: "listener",
        reason: err instanceof Error ? err.message.slice(0, 480) : "non_error_thrown",
        cause: err,
      });
      const fallback = finalize(internalErrorResponse(requestId));
      try {
        res.writeHead(fallback.status, fallback.headers);
        res.end(fallback.body ?? undefined);
      } catch {
        // The socket is gone or the head was already written; the line above is the record. A throw
        // out of this listener is an unhandled rejection, which ends the process.
      }
    }
  }
}

async function resolveJwtConfig(
  options: ServeOptions,
  /**
   * The public half of this deployment's own signing key, when `--credential-login` is on.
   *
   * Registered here rather than asked of the operator, which is the whole of why
   * `ed25519PublicKeyFromSeed` exists: the alternative is a private key in the environment beside
   * a matching `--jwks-key <kid>:<pub>` on argv, and a pair that can be stated twice can be stated
   * inconsistently -- a typo'd public key boots cleanly and turns every login into an
   * `invalid_signature` 401 whose body says nothing an operator could act on.
   */
  ownSigningKey: { readonly kid: string; readonly publicKeyBase64: string } | null,
): Promise<{ config: JwtVerifyConfig | null; poller: JwksRefreshPoller | null }> {
  const specs: JwksKeySpec[] = options.jwksKeys.map(parseJwksKeySpec);
  if (ownSigningKey !== null) {
    specs.push({ kid: ownSigningKey.kid, publicKeyBase64: ownSigningKey.publicKeyBase64 });
  }
  if (options.jwksFile !== null) {
    const parsed = await readFlagJsonFile("--jwks-file", options.jwksFile);
    if (!Array.isArray(parsed))
      throw new Error(`--jwks-file must be a JSON array of {kid, publicKeyBase64}`);
    for (const k of parsed as JwksKeySpec[]) {
      if (typeof k.kid !== "string" || typeof k.publicKeyBase64 !== "string") {
        throw new Error(`--jwks-file entries must be {kid, publicKeyBase64}`);
      }
      specs.push({ kid: k.kid, publicKeyBase64: k.publicKeyBase64 });
    }
  }
  if (specs.length === 0 && options.jwksUrl === null) return { config: null, poller: null };
  if (options.jwtIssuer === null || options.jwtAudience === null) {
    throw new Error("--jwt-issuer and --jwt-audience are required when a JWKS is configured");
  }
  let poller: JwksRefreshPoller | null = null;
  let jwksProvider;
  if (options.jwksUrl !== null) {
    const remote = new RemoteJwksProvider({ url: options.jwksUrl });
    jwksProvider = remote;
    if (options.jwksRefreshMs !== null) {
      poller = new JwksRefreshPoller({ provider: remote, intervalMs: options.jwksRefreshMs });
    }
  } else {
    jwksProvider = buildJwksProvider(specs);
  }
  // Derived from the flag by subtraction, so the *default* is every claim and the declaration is
  // what removes one. `REQUIRED_JWT_CLAIMS` is the only list; the CLI already refused any name
  // outside it, so nothing here can relax a claim this binary does not know how to require.
  const requiredClaims = new Set(
    REQUIRED_JWT_CLAIMS.filter((c) => !options.jwtOptionalClaims.includes(c)),
  );
  return {
    config: {
      jwksProvider,
      issuer: options.jwtIssuer,
      audience: options.jwtAudience,
      requiredClaims,
    },
    poller,
  };
}

interface ResolvedStores {
  readonly store: EntityStore;
  readonly allocator: SequenceAllocator;
  /** Also fills unset finance account codes, which the starter chart of accounts needs (ADR-0465). */
  readonly settingsStore: SettingsStore & FinanceAccountCodeFiller;
  /** The Postgres connection (present only for pg stores), reused for billing wiring. */
  readonly conn?: PgConnection;
  /**
   * Resolves one tenant's at-rest column key. Present only when this deployment actually
   * encrypts — so a per-tenant store built later gets the same resolver, and its derivation
   * cache, rather than a second one.
   */
  readonly columnKey?: ColumnEncryptionKeySource;
  /**
   * The connection an encrypting column store writes through: `conn` behind the data-key
   * generation fence in envelope mode (`column-key-fence.ts`), `conn` itself otherwise.
   */
  readonly columnConn?: PgConnection;
  /** Which transaction a caller is inside, over `conn` (present exactly when `conn` is). */
  readonly ambient?: AmbientTransactions;
  /**
   * The unique indexes present and valid on the shared document table, as the boot read them back
   * (`--store pg` only; empty otherwise). A store serving a tenant's own design or an industry pack
   * leaves these to the database and enforces every other declaration by lock-and-check (ADR-0540).
   */
  readonly documentUniqueIndexes?: readonly DocumentUniqueIndex[];
  /** The serving pool's occupancy, for the metrics surface (ADR-0597); present exactly when `conn` is. */
  readonly poolStats?: () => PgPoolStats | null;
}

async function resolveStore(options: ServeOptions, manifest: Manifest): Promise<ResolvedStores> {
  // Decided before a connection is opened, because every outcome here is about whether this
  // deployment may serve this manifest at all. A classification that silently means nothing is
  // the defect being closed: `--store pg` and `--store memory` hold a phi/regulated field as
  // plaintext (verified live — `document->>'mrn'` reads the value straight back), and
  // `--store pg-columns` cannot write one at all without a key.
  const rawSecret = process.env[COLUMN_ENCRYPTION_SECRET_VAR] ?? "";
  const phiDecision = decidePhiStorage({
    store: options.store,
    phiFields: surveyPhiFields(manifest),
    secretPresent: rawSecret.trim().length > 0,
    allowPlaintextPhi: options.allowPlaintextPhi,
  });
  if (!phiDecision.mayServe) throw new Error(formatPhiStorageDecision(phiDecision));
  // Built *before* the decision is logged, and the order is load-bearing. `secretPresent` is
  // "the variable is non-empty", which cannot see a secret that is present and too weak to use
  // — under 32 bytes, or fewer than 16 distinct byte values. Such a secret decides `encrypted`
  // and is then refused by the parser, so logging first would put "this deployment encrypts
  // PHI" on the record and throw immediately after: the very shape of defect this increment
  // closes, one layer in. Built once and shared, so the per-tenant derivation is cached across
  // every store that needs it rather than once per store.
  // Industry packs (ADR-0523): on the column store a company may be given a pack that declares
  // phi/regulated fields even when the deployment's own manifest declares none, so a set secret is
  // kept for them rather than reported unused. Without it such a pack is listed unassignable.
  const keptForIndustryPacks =
    phiDecision.verdict === "no_phi" &&
    options.industryPacks &&
    options.store === "pg-columns" &&
    rawSecret.trim().length > 0;
  const derivedColumnKey =
    phiDecision.verdict === "encrypted" || keptForIndustryPacks
      ? buildColumnKeySource(rawSecret)
      : undefined;
  if (keptForIndustryPacks) {
    console.info(
      `[phi] ${COLUMN_ENCRYPTION_SECRET_VAR} is kept for industry packs: a company given one that declares ` +
        "phi/regulated fields has them encrypted in its own schema with a key derived per company",
    );
  }
  if (phiDecision.fields.length > 0) {
    // Said at boot either way, including when it is fine: "this deployment encrypts PHI" and
    // "this deployment stores PHI in the clear because it was told to" are the two facts an
    // operator needs on the record, and the second is reachable only through a flag whose name
    // is the admission.
    const line = formatPhiStorageDecision(phiDecision);
    if (phiDecision.verdict === "plaintext_accepted") console.warn(`[phi] ${line}`);
    else console.info(`[phi] ${line}`);
  }
  console.info(
    `[phi] ${formatAtRestHonesty({
      store: options.store,
      encryptedFields: phiDecision.verdict === "encrypted" ? phiDecision.fields.length : 0,
      plaintextSensitive: surveyPlaintextSensitiveFields(manifest),
    })}`,
  );
  // A secret that is set and not used is a deployment believing it has encryption it has not
  // got. It is not a refusal — the variable may be set globally for a sibling service, and
  // refusing would break a deployment that works — but going quiet is how the original defect
  // lasted four phases.
  if (rawSecret.trim().length > 0 && derivedColumnKey === undefined) {
    console.warn(
      `[phi] ${COLUMN_ENCRYPTION_SECRET_VAR} is set and unused: ` +
        (phiDecision.fields.length === 0
          ? "this manifest declares no phi/regulated field."
          : `verdict ${phiDecision.verdict} — only --store pg-columns encrypts a column.`),
    );
  }

  if (options.store === "memory") {
    sayUniqueEnforcement(manifest, "memory", []);
    return {
      store: new InMemoryEntityStore(),
      allocator: new InMemorySequenceAllocator(),
      settingsStore: new InMemorySettingsStore(),
    };
  }
  if (options.columnKeyMode === "envelope" && derivedColumnKey === undefined) {
    // The envelope stores a key for an encryption this deployment does not perform. Refused rather
    // than ignored, for `--allow-plaintext-phi`-on-`pg-columns`' reason: a mode that silently does
    // nothing lets an operator believe a tenant's key is destroyable when there is no key and no
    // ciphertext to destroy, which is the overclaim this whole increment exists to correct.
    throw new Error(
      `${COLUMN_KEY_MODE_FLAG} envelope needs a deployment that encrypts a column: ` +
        `verdict ${phiDecision.verdict} — use --store pg-columns with ` +
        `${COLUMN_ENCRYPTION_SECRET_VAR} set, or drop the flag.`,
    );
  }
  const pgConfig = parsePgEnvConfig();
  // What the database channel actually promises, said out loud because this wire carries the whole
  // tenant-isolation boundary — `app.current_tenant_id` crosses it on every query — and on
  // `--store pg-columns` it carries `app.column_encryption_key` on every PHI write.
  const channel = describePgChannel(pgConfig);
  if (channel.level === "info") console.info(`[pg] ${channel.line}`);
  else console.warn(`[pg] ${channel.line}`);
  // The serving pool is bounded and the operator subcommands are not (`UNBOUNDED_POOL_SETTINGS`):
  // a request that waits for ever, a statement that never ends and a transaction a wedged handler
  // abandoned all hold a connection and its locks, and here they are said at boot either way.
  const pgPool = { ...SERVING_POOL_SETTINGS, ...options.pgPool };
  console.info(`[pg] ${formatPgPoolSettings(pgPool)} — tune with --pg-* flags (see --help)`);
  // Wrapped once, here, so every store and every emitter built from this connection reports which
  // transaction it is running inside — the entity audit recorder joins the write's own transaction
  // through it rather than opening a second one (`ambient-transaction.ts`).
  const ambient = new AmbientTransactions();
  const pooled = createNodePgConnection(pgConfig, { pool: pgPool });
  const conn = ambient.wrap(pooled);
  const poolStats = (): PgPoolStats | null => nodePgPoolStats(pooled);
  const schema = options.schema ?? undefined;
  // The envelope is built here and not beside the derivation, because it needs the connection the
  // derivation does not. The derived source stays live either way: in envelope mode it is the
  // **seed** for a tenant that may already hold ciphertext, so the two are one decision rather than
  // alternatives.
  //
  // The secret is parsed **once, eagerly**, here rather than inside either closure: that is
  // `buildColumnKeySource`'s rule, and this is where it has to land now, because
  // `buildEnvelopeKeySource` takes bytes and so cannot repeat it. A weak secret therefore still
  // fails at boot naming the measured figures rather than on the first PHI write.
  // The secret ring (M-10): a previous secret is held only while a rotation re-wraps envelope rows,
  // and is refused outright in derived mode, where it has nothing to re-wrap. Resolved whenever a
  // column is encrypted, so a derived deployment that set the variable is refused rather than
  // silently ignoring it.
  const secretRing =
    derivedColumnKey !== undefined
      ? resolveColumnSecretRing(process.env, options.columnKeyMode)
      : undefined;
  if (secretRing !== undefined) console.info(`[phi] ${formatColumnSecretRing(secretRing)}`);
  // ADR-0455: a mode or a ring that cannot open the data keys the database already holds is refused
  // here, naming the condition, rather than booting clean and answering those tenants with a 500.
  if (secretRing !== undefined) {
    // One composition shared with `operate-server rekey` (ADR-0460). The data schema is the same
    // boot schema as the seed probe below, which is where the column store writes.
    const keyConsistency = await surveyColumnKeyConsistency(conn, {
      mode: options.columnKeyMode,
      ring: secretRing,
      keySchema: schema ?? "meta",
      dataSchema: schema ?? COLUMN_STORE_DEFAULT_SCHEMA,
      scope: { kind: "deployment", ceiling: options.columnKeySurveyCeiling },
    });
    for (const line of formatColumnKeyConsistency(keyConsistency)) {
      if (line.level === "info") console.info(`[phi] ${line.text}`);
      else if (line.level === "warn") console.warn(`[phi] ${line.text}`);
    }
    if (keyConsistency.verdict === "refuse")
      throw new ColumnKeyConfigurationRefused(keyConsistency);
  }
  let columnConn: PgConnection = conn;
  const columnKey = ((): ColumnEncryptionKeySource | undefined => {
    if (
      derivedColumnKey === undefined ||
      secretRing === undefined ||
      options.columnKeyMode !== "envelope"
    ) {
      return derivedColumnKey;
    }
    const store = new PostgresDataKeyStore(conn, kekResolverFor(secretRing), {
      ...(schema !== undefined ? { schema } : {}),
      kekGeneration: secretRing.currentGeneration,
    });
    const ledger = new ColumnKeyLedger();
    // Every transaction that sets a column key re-checks the tenant's data-key generation under the
    // shared form of the rekey's lock (M-25), so a rekey in another process can no longer leave
    // this one writing under the destroyed key for the rest of the cache TTL.
    columnConn = fenceColumnKeyGeneration(conn, {
      store,
      ledger,
      onFence: (tenantId, outcome) => {
        if (outcome === "healed") {
          console.warn(
            `[phi] tenant ${String(tenantId)}: the cached column key was a superseded data-key ` +
              "generation (a rekey committed elsewhere); the write was moved to the current one",
          );
        }
      },
    });
    return buildEnvelopeKeySource({
      store,
      ledger,
      onRewrap: (outcome) => {
        if (outcome.outcome === "rewrapped") {
          console.info(
            `[phi] tenant ${outcome.tenantId}: data key re-wrapped from key-encryption-key ` +
              `generation ${String(outcome.fromKekGeneration)} to ${outcome.toKekGeneration.toString()}`,
          );
        }
      },
      secret: seedSecretOf(secretRing),
      // The boot schema the column store actually writes to, which is `public` when `--schema` is
      // absent — `ColumnMappedEntityStore`'s own default, and not this module's `undefined`. Read
      // from the one exported spelling of that default rather than a third copy of the literal
      // (ADR-0350: a second copy of this default is how the erasure came to be aimed elsewhere).
      mayHoldCiphertext: buildTenantCiphertextProbe({
        conn,
        bootSchema: schema ?? COLUMN_STORE_DEFAULT_SCHEMA,
      }),
      ...(options.columnKeyTtlMs !== null ? { ttlMs: options.columnKeyTtlMs } : {}),
      // The first caller `formatShreddability` has ever had. ADR-0347 shipped it as "the one place
      // an operator reads" and `resolveColumnKey` discarded the provenance, so no deployment could
      // answer whether destroying a given tenant's key destroys anything — which is also the input
      // a rekey needs. Per tenant and once, on the cold resolution, because it is a property of
      // that tenant's row and not of the mode.
      onResolved: (tenantId, provenance) => {
        console.info(
          `[phi] tenant ${tenantId}: ` +
            `${formatShreddability(shreddabilityOf(options.columnKeyMode, provenance))}`,
        );
      },
    });
  })();
  if (derivedColumnKey !== undefined) {
    console.info(`[phi] ${formatColumnKeyMode(options.columnKeyMode)}`);
  }
  const allocator = new PostgresSequenceAllocator(conn, schema);
  const settingsStore = new PostgresSettingsStore(conn, schema);
  // `unaccent`, for BOTH stores, before either serves a request.
  //
  // `list-sql.ts` is shared by the document store and the column store -- it is where `?q=` and
  // `[contains]` become SQL -- and it emits `unaccent(…)` unconditionally, while the extension was
  // created only by `ensureColumnStoreExtensions`, whose single caller is the per-tenant column
  // applier. So on `--store pg`, the shipped compose default, every search answered 500 and every
  // reference picker's typeahead showed an empty dropdown. Provisioned here rather than in either
  // store because the dependency belongs to the query builder they share, which is the level at
  // which attaching it to one store's DDL is what made it absent from the other.
  const searchExt = await ensureSearchExtension(
    conn,
    searchReachTable(options.store, manifest, options.schema),
  );
  console.info(searchExtensionLine(searchExt, options.store));
  if (options.store === "pg-columns") {
    // What the applying arm's unique-index build refused, so the enforcement line below counts it
    // as withheld rather than enforced (ADR-0440 Q9).
    const bootUniqueRefusals: ObservedUniqueRefusal[] = [];
    const store = new ColumnMappedEntityStore(columnConn, manifest, {
      ...(options.schema !== null ? { schema: options.schema } : {}),
      ...(columnKey !== undefined ? { encryptionKey: columnKey } : {}),
      // Always supplied, because the callback's absence swallows the failure. A unique index is the
      // one statement class in that emitter whose outcome depends on existing **data** — adding one
      // to a populated table holding duplicates raises `23505` and nothing in the catalog can make
      // it succeed — so `ensureSchema` reports rather than taking the deployment down over rows it
      // cannot deduplicate. What must not happen is that it reports to nobody: a declared
      // uniqueness that is silently not enforced is the defect this whole emitter exists to close.
      // The sentence is keyed on the cause, because "deduplicate" is the remedy for one of three
      // (ADR-0474): a lock or statement timeout abandons the build having read no row.
      onUniqueIndexRefused: (entity, sql, detail, facts) => {
        bootUniqueRefusals.push(observedUniqueRefusal({ entity, ...facts }));
        console.error(formatUniqueIndexRefusal("boot", { entity, sql, detail, ...facts }));
      },
      onLookupIndexRefused: (entity, sql, detail) =>
        console.warn(
          `[indexes] ${entity}: a declared lookup index was not built (${detail}); lists and parent` +
            ` deletes on it scan the tenant's rows until it is. Statement: ${sql}`,
        ),
    });
    const ensured = await store.ensureSchema();
    console.info(`[indexes] ${formatDeclaredIndexPlan("pg-columns", store.declaredIndexPlan())}`);
    if (ensured.mode === "verified") {
      // Nothing on this arm builds them, so their presence is the one thing to report.
      const lookups = await ensureDeclaredIndexes(columnConn, store.declaredIndexPlan().indexes, {
        build: false,
      });
      console.info(
        `[indexes] ${formatDeclaredIndexResults(lookups, "run `operate-server column-schema` as the schema's owner to build them")}`,
      );
    }
    if (ensured.mode === "verified") {
      console.info(
        `[pg-columns] schema '${ensured.schema ?? "?"}' verified against this manifest; '${ensured.role ?? "?"}'` +
          " cannot apply DDL to it, so the owner's column-schema one-shot does",
      );
      for (const u of ensured.uniqueIndexes) {
        console.error(
          `[unique] ${u.entity}.${u.field}: a declared unique field is NOT enforced — index ${u.index} is` +
            ` ${u.state} in the provisioned schema; run column-schema again as the owner, after` +
            " deduplicating if it reports duplicate rows",
        );
      }
    }
    // On the verifying arm nothing ran the CREATE UNIQUE INDEX, so what the schema lacks is the only
    // evidence of a withheld index — without it the line counted every planned index as enforced.
    sayUniqueEnforcement(
      manifest,
      "pg-columns",
      [
        ...ensured.uniqueIndexes.map((u) => ({
          entity: u.entity,
          field: u.field,
          reason: u.state === "invalid" ? ("index_invalid" as const) : ("index_failed" as const),
        })),
        ...bootUniqueRefusals,
      ],
      store,
    );
    return { store, allocator, settingsStore, conn, columnKey, columnConn, ambient, poolStats };
  }
  const store = new PostgresEntityStore(conn, {
    ...(options.schema !== null ? { schema: options.schema } : {}),
    manifest,
    enforceReferences: !options.allowDanglingReferences,
  });
  // ADR-0534: with --industry-packs a company may be served a pack's manifest on this same table, so
  // the packs' own unique indexes are looked for beside the deployment's (built by the owner's
  // `document-indexes`; this process owns nothing), are not reported as stale, and get a line.
  const packIndexPlan: PackDocumentIndexPlan = options.industryPacks
    ? planSellablePackUniqueIndexes(
        manifest,
        await loadSellablePackManifests(manifest),
        `${options.schema ?? "meta"}.operate_entity_records`,
      )
    : { indexes: [], withheld: [] };
  const deploymentPlan = store.integrityPlan() ?? emptyIntegrityPlan();
  const allIndexes = await ensureDocumentUniqueIndexes(
    conn,
    {
      ...deploymentPlan,
      uniqueIndexes: [...deploymentPlan.uniqueIndexes, ...packIndexPlan.indexes],
    },
    options.schema ?? "meta",
    new Set((store.lookupIndexPlan()?.indexes ?? []).map((i) => i.name)),
  );
  const packNames = packUniqueIndexNames(packIndexPlan);
  const indexes = {
    ...allIndexes,
    results: allIndexes.results.filter((r) => !packNames.has(r.index.name)),
  };
  if (options.industryPacks) {
    const enforced = new Set(
      allIndexes.results
        .filter((r) => packNames.has(r.index.name) && r.outcome === "enforced")
        .map((r) => r.index.name),
    );
    for (const line of formatPackUniqueIndexes(
      packIndexPlan,
      enforced,
      "run `operate-server document-indexes` as the table's owner to build them",
    )) {
      console.info(`[unique] ${line}`);
    }
  }
  for (const r of indexes.results) {
    if (r.outcome === "enforced") continue;
    console.error(
      `[unique] ${r.index.entity}.${r.index.field}: a declared unique field is NOT enforced` +
        ` (${r.outcome}): ${r.detail ?? ""}. Statement: ${r.index.sql}`,
    );
  }
  for (const stale of indexes.stale) {
    const lookup = stale.name.startsWith(DOCUMENT_LOOKUP_INDEX_PREFIX);
    console.warn(
      `[${lookup ? "indexes" : "unique"}] runtime ${lookup ? "lookup" : "unique"} index ${stale.name}` +
        ` is no longer declared by this manifest; it is left in place (the store drops no index at boot)` +
        `${lookup ? "" : " and still refuses duplicates"}. To retire it: ${stale.dropSql}`,
    );
  }
  sayUniqueEnforcement(
    manifest,
    "pg",
    indexes.results.flatMap((r) =>
      r.outcome === "enforced"
        ? []
        : [
            {
              entity: r.index.entity,
              field: r.index.field,
              reason: DOCUMENT_UNIQUE_REFUSAL_REASON[r.outcome],
            },
          ],
    ),
  );
  sayReferenceIntegrity(store, options.allowDanglingReferences);
  const lookupPlan = store.lookupIndexPlan();
  if (lookupPlan !== null) {
    console.info(`[indexes] ${formatDeclaredIndexPlan("pg", lookupPlan)}`);
    // Looked for, never built: the API owns nothing, and the owner's one-shot builds them.
    const lookups = await store.ensureLookupIndexes({ build: false });
    console.info(
      `[indexes] ${formatDeclaredIndexResults(lookups, "run `operate-server document-indexes` as the table's owner to build them")}`,
    );
  }
  const documentUniqueIndexes = allIndexes.results
    .filter((r) => r.outcome === "enforced")
    .map((r) => r.index);
  return { store, allocator, settingsStore, conn, ambient, documentUniqueIndexes, poolStats };
}

/** Each way a document-store index build can fail, as the boot survey's reason for it. */
const DOCUMENT_UNIQUE_REFUSAL_REASON: Readonly<
  Record<Exclude<DocumentUniqueIndexOutcome, "enforced">, ObservedUniqueRefusal["reason"]>
> = {
  existing_duplicates: "existing_duplicates",
  not_owner: "index_not_owner",
  invalid_index: "index_invalid",
  failed: "index_failed",
};

/**
 * The `[references]` boot line, said either way. On `--store pg` a reference is checked on write
 * and every declared `onDelete` applied on delete; under `--allow-dangling-references` neither, and
 * the line says so at warning level because that is the state in which the ledger can name an
 * account that does not exist.
 */
/**
 * Whether a sign-in may reach a tenant in this state — the one predicate both the password login and
 * single sign-on read (ADR-0490). `blocksReads` called rather than restated (ADR-0334); a status this
 * build does not know answers `true`, because an unknown state must not admit a session.
 */
function loginTenantBlocksAccess(status: string): boolean {
  return (TENANT_LIFECYCLE_STATES as readonly string[]).includes(status)
    ? blocksReads(status as TenantLifecycleState)
    : true;
}

function sayReferenceIntegrity(store: PostgresEntityStore, allowDangling: boolean): void {
  const plan = store.integrityPlan();
  const edges = plan === null ? [] : [...plan.referencesFrom.values()].flat();
  const byRule = { restrict: 0, cascade: 0, set_null: 0 };
  for (const e of edges) byRule[e.onDelete] += 1;
  const counts =
    `${edges.length.toString()} reference field(s) (on delete: restrict ${byRule.restrict.toString()},` +
    ` cascade ${byRule.cascade.toString()}, set_null ${byRule.set_null.toString()})`;
  if (allowDangling) {
    console.warn(
      `[references] --store pg: NOT enforced under --allow-dangling-references — ${counts} may name` +
        ` records that do not exist, and a referenced record may be deleted`,
    );
  } else {
    console.info(
      `[references] --store pg: enforced — ${counts}; a write naming a missing record is refused,` +
        ` and each declared onDelete is applied as the column store's foreign key would`,
    );
  }
}

/**
 * The `[unique]` boot line, said either way and before the first request.
 *
 * `unique` had **two** readers in this workspace and neither emitted anything: the kernel's
 * structural diff reads it only to *throw* when it changes, and `ui-schema.ts` copies it onto the
 * `UiSchema` — where `unique` occurs exactly once in the whole `operate-web` tree, as a type
 * declaration, and no component reads it. So 45 declarations were authored, validated, hashed into
 * `manifestHash`, serialized to every client and read by nobody at either end, and the deployment
 * said nothing at all. That silence is how it lasted four phases, and it is the same shape
 * ADR-0350 named: a check that passes and a guarantee that is missing can be one sentence.
 *
 * Over the **manifest** and the store kind rather than over `store.uniqueWithheld()`, because the
 * store's own answer is only available on `--store pg-columns` — and `pg` is the shipped compose
 * default, where the figure is not 2 withheld but **all 32** of `erp-core`'s declarations, which is
 * the headline an operator actually needs. A survey asking the manifest answers for every store.
 *
 * **And where the store can answer, it is asked, and the two answers are compared.** They are
 * independent derivations of one fact — the survey reads `resolvedFields` and
 * `requiresEncryptionAtRest` off the manifest, the store reads `encryptAtRest` off the column plan
 * the emitter is actually driven by — so a divergence does not make the DDL wrong, it makes this
 * *line* wrong, and an operator reading `33 of 34 enforced` would be trusting a figure that no
 * longer describes the indexes. Checking it is free, since the plans are built by the time this
 * runs. It is the same standard this repo applies to every other pair of readings of one fact, and
 * it is also what keeps the store's method from being a second spelling with only a test behind it.
 */
function sayUniqueEnforcement(
  manifest: Manifest,
  storeKind: StoreKind,
  observed: readonly ObservedUniqueRefusal[],
  store?: ColumnMappedEntityStore,
): void {
  const report = surveyUniqueEnforcement(manifest, storeKind, observed);
  const line = formatUniqueEnforcementReport(report);
  if (uniqueEnforcementIsSuspect(report)) console.warn(line);
  else console.info(line);
  if (store === undefined) return;
  const fromPlans = store.uniqueWithheld();
  const key = (w: { readonly entity: string; readonly field: string }): string =>
    `${w.entity}.${w.field}`;
  // An observed refusal is the database's fact and not the emitter's, so it is no divergence between
  // the boot figure and the emitted DDL.
  const observedKeys = new Set(observed.map(key));
  const surveyed = new Set(report.withheld.map(key).filter((k) => !observedKeys.has(k)));
  const planned = new Set(fromPlans.map(key));
  // Compared as sets of (entity, field) and not by count: two lists of equal length naming
  // different fields is the divergence most likely to go unnoticed, and the one a count cannot see.
  const disagree = [
    ...[...surveyed].filter((k) => !planned.has(k)).map((k) => `${k} (survey only)`),
    ...[...planned].filter((k) => !surveyed.has(k)).map((k) => `${k} (emitter only)`),
  ];
  if (disagree.length > 0) {
    console.warn(
      `[unique] the boot figure above and the emitted DDL disagree about ${disagree.length.toString()}` +
        ` field(s): ${disagree.join(", ")}. The indexes are whatever the emitter wrote; the line is` +
        ` the one to distrust.`,
    );
  }
}

export interface RunningServer {
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

/**
 * Boots the full server from `ServeOptions`: loads + resolves the manifest
 * (pack or file), builds the entity store (in-memory or Postgres), wires the
 * API keys, and starts listening. Returns a handle for graceful shutdown.
 */
export async function serve(options: ServeOptions): Promise<RunningServer> {
  // Tracing first (ADR-0603): it wraps `globalThis.fetch`, and every provider client built below takes
  // the global when it is constructed, so anything built before this line would send no traceparent.
  const serveTracing = startServeTracing({
    otlpEndpoint: options.otlpEndpoint,
    incomingTraceparent: options.incomingTraceparent,
    outboundTraceparent: options.outboundTraceparent,
    serviceVersion: OPERATE_SERVER_VERSION,
    env: process.env,
  });
  for (const line of serveTracing.lines) console[line.level](line.text);
  const manifest =
    options.manifestPath !== null
      ? loadManifestFromJson(await readFile(options.manifestPath, "utf8"))
      : await loadBuiltinPack(options.pack ?? "");
  // Where the api-key specs came from, resolved **once** and before anything reads them, because
  // two readers taking two different answers is the shape this repo keeps finding. ADR-0301's rule
  // is that a secret arrives by environment and never argv — a spec is `token:role:tenant` and the
  // token *is* the credential — and `--api-key` was the only route until `OPERATE_API_KEY_SPECS`
  // existed, which is why `deploy/docker-compose.yml` published the platform-admin key on the
  // command line beside a comment saying credentials do not travel that way. Both sources are read
  // and concatenated, so no deployment loses a credential to a precedence rule; argv is warned
  // about rather than refused, which is the opposite of ADR-0338's choice and for its stated
  // reason — nothing served PHI correctly before that refusal, while every deployment today passes
  // `--api-key` and works.
  const apiKeySource = resolveApiKeySpecs(options.apiKeys, process.env);
  // Warning level read off `SOURCE_EXPOSES_ARGV` rather than compared against a source name, so a
  // fifth source has to say which side of ADR-0301 it falls on before it can choose a log level.
  if (SOURCE_EXPOSES_ARGV[apiKeySource.source]) {
    console.warn(`[auth] ${formatApiKeySpecSource(apiKeySource)}`);
  } else {
    console.info(`[auth] ${formatApiKeySpecSource(apiKeySource)}`);
  }
  // M-28: the two Stripe secrets get the environment route `--api-key` got above. The cross-checks
  // that ran at parse run here, over the resolved values, since the parser cannot see the
  // environment by design.
  const stripeSecrets = resolveStripeSecrets({
    flagApiKey: options.stripeApiKey,
    flagWebhookSecret: options.stripeWebhookSecret,
    env: process.env,
  });
  const stripeRequirement = {
    secrets: stripeSecrets,
    store: options.store,
    planCatalogFile: options.planCatalogFile,
    billingPortalReturnUrl: options.billingPortalReturnUrl,
    stripeUsageSyncConfig: options.stripeUsageSyncConfig,
    entitlementGate: options.stripeEntitlementGate,
  };
  const stripeRefusal = stripeRequirementRefusal(stripeRequirement);
  if (stripeRefusal !== null) throw new Error(`[stripe] ${stripeRefusal}`);
  for (const warning of stripeUnusedSecretWarnings(stripeRequirement)) {
    console.warn(`[stripe] ${warning}`);
  }
  const stripeApiKey = stripeSecrets.apiKey.value;
  const stripeWebhookSecret = stripeSecrets.webhookSecret.value;
  const stripeLine = formatStripeSecrets(stripeSecrets);
  if (stripeLine !== null) console.info(stripeLine);
  /*
   * HMAC request signatures. Resolved here, before the store, because the two refusing absences are
   * properties of the flags and the environment alone — nothing is read and no connection is needed
   * — so an operator who declared keys and set no secret meets that at the top of the log rather
   * than after a database wait.
   *
   * The key *ids* come from argv and the secret only from the environment, which is the one place
   * this binary departs from needing an `api-key-source.ts`-shaped merge: a key id is not a
   * credential, so there is nothing on the command line to move.
   */
  const hmacKeySpecs = options.hmacKeys.map(parseHmacKeySpec);
  const requestSigning = resolveRequestSigning(hmacKeySpecs, process.env);
  if (requestSigning.kind === "absent") {
    // The level is read off the total map, not compared against an absence name, so a fourth
    // absence has to declare which side of the boot it falls on before it can pick a level.
    if (REQUEST_SIGNING_ABSENCE_REFUSES_BOOT[requestSigning.absence]) {
      console.error(`[auth] ${formatRequestSigningSurvey(requestSigning)}`);
      throw new Error(
        `--hmac-key was declared and request signatures cannot be verified: ${requestSigning.detail}`,
      );
    }
    console.info(`[auth] ${formatRequestSigningSurvey(requestSigning)}`);
  } else {
    console.info(`[auth] ${formatRequestSigningSurvey(requestSigning)}`);
  }
  /**
   * The trust declaration, and the enrolled certificates it makes readable.
   *
   * Said **either way**, including when nothing is declared, because what wants confirming here is a
   * *refusal* — which is harder to confirm by trying it than a capability is (ADR-0376's rule, and
   * `formatAuthSchemeSurvey`'s own argument one line down). Before this increment the forwarded
   * facts were derived unconditionally and no line said so, so an operator had no way to learn that
   * their `x-forwarded-for` was a caller's claim.
   *
   * `resolveMtlsClients` cannot report `edge_untrusted` from this path — the CLI refuses that
   * combination at parse — so the arm an operator reaches here is `no_clients`, which is the
   * ordinary state of every deployment that has not asked for the scheme.
   */
  const mtlsClientSpecs = options.mtlsClients.map(parseMtlsClientSpec);
  const mtlsClients = resolveMtlsClients(mtlsClientSpecs, options.trustedEdgeClientCert);
  console.info(`[auth] ${formatEdgeTrustSurvey(options.trustedEdgeClientCert, mtlsClients)}`);
  const {
    store,
    allocator,
    settingsStore,
    conn,
    columnKey,
    columnConn,
    ambient,
    documentUniqueIndexes = [],
    poolStats,
  } = await resolveStore(options, manifest);
  // Metrics (ADR-0597): built before any observer so the execution sink and the integrity proof can
  // feed it, and served on its own listener once the gateway's operationIds are known.
  const servingMetrics =
    options.metricsPort !== null
      ? new ServingMetrics({ version: OPERATE_SERVER_VERSION, startedAtMs: Date.now() })
      : null;
  if (servingMetrics !== null && poolStats !== undefined) servingMetrics.setPoolSource(poolStats);
  if (servingMetrics !== null && serveTracing.exporterStats !== null) {
    servingMetrics.setTraceExportSource(serveTracing.exporterStats);
  }
  // The role per-tenant schemas are created as and owned by (ADR-0491). Read once, because the
  // deletion probe and the per-tenant registry must mean the same role by it. Unset on
  // `--store pg-columns`, the shipped owner is adopted when the app-role step provisioned it, which it
  // does by default on that store (ADR-0547) — asked of Postgres, never assumed, so a deployment
  // connecting as the owner without that role keeps creating schemas as itself.
  const declaredTenantSchemaOwner = resolveTenantSchemaOwner(process.env);
  const tenantSchemaOwnerSource: TenantSchemaOwnerSource =
    declaredTenantSchemaOwner !== null ? "declared" : "provisioned";
  const tenantSchemaOwner =
    declaredTenantSchemaOwner ??
    (options.store === "pg-columns" && conn !== undefined
      ? await adoptProvisionedTenantSchemaOwner(columnConn ?? conn)
      : null);
  // The store is one compose variable now (`OPERATE_STORE`, ADR-0547), where it used to be a
  // hand-edited `--store` in the api command — so an upgrade that took the new compose file and not
  // the variable flips a `pg-columns` deployment back to `pg`, and every record the column store
  // holds reads as absent with a 200. Said at boot when this database holds the column store's tables.
  // Swallowed on a failed read, for `censusBootSchemaTables`' reason.
  if (options.store === "pg" && conn !== undefined) {
    try {
      const columnTables = await censusBootSchemaTables(conn, [COLUMN_STORE_DEFAULT_SCHEMA]);
      if (columnTables.length > 0) {
        console.warn(
          `[store] this process serves --store pg (meta.operate_entity_records), and schema ` +
            `${COLUMN_STORE_DEFAULT_SCHEMA} holds ${columnTables.length.toString()} table(s) --store pg-columns created ` +
            `(${columnTables.slice(0, 3).join(", ")}${columnTables.length > 3 ? ", …" : ""}); records in them are not ` +
            "served by this process. If this deployment served pg-columns, set OPERATE_STORE=pg-columns in deploy/.env " +
            "and re-run docker compose up (ADR-0547)",
        );
      }
    } catch {
      // A failed read establishes nothing.
    }
  }
  if (conn !== undefined) {
    // Whether the isolation policies apply to the role this process connected as, said before the
    // first request either way (ADR-0338's rule: reported, never refused).
    // Both schemas on `--store pg-columns`: its entity tables are created by this process at boot,
    // so this role owns them and their policies never apply to it.
    const servingRole = await surveyServingRole(conn, [
      ...new Set([
        options.schema ?? "meta",
        ...(options.store === "pg-columns" ? [options.schema ?? COLUMN_STORE_DEFAULT_SCHEMA] : []),
      ]),
    ]);
    // Not when the deletion pipeline has its own connection (ADR-0453): this session's confinement
    // then says nothing about the erasure, and the `[deletion]` line probes the one that does.
    const erasureDeclared =
      (options.deletionCapabilityDeclarations !== null || options.deletionCapabilities !== null) &&
      resolveDeletionOwnerConfig(parsePgEnvConfig()).kind === "absent";
    for (const line of formatServingRoleSurvey(servingRole, erasureDeclared)) {
      if (line.level === "warn") console.warn(line.text);
      else console.info(line.text);
    }
  }
  if (options.columnKeyMode === "envelope" && conn !== undefined) {
    // ADR-0349's live finding (a). `meta.tenant_data_keys.tenant_id` references `meta.tenants(id)`,
    // so a credential naming a tenant with no row there has **every** PHI read and write refused by
    // that foreign key — surfaced as a 500 naming nothing, with the constraint in the recorded
    // stage reason (it was a 504 carrying the message until the mapping was inverted). Reported, not
    // refused: the api-key specs are a lower bound on the tenants this deployment will serve, since
    // a JWT request carries its own, so a refusal built on this population would refuse deployments
    // that work and still admit the ones that do not.
    const readiness = await surveyEnvelopeTenantReadiness(
      conn,
      apiKeySource.specs.map(parseApiKeySpec).map((spec) => spec.tenantId),
      options.schema !== null ? { schema: options.schema } : {},
    );
    const line = formatEnvelopeTenantReadiness(readiness);
    if (line !== null) console.warn(`[phi] ${line}`);
  }
  // Which of the manifest's declared list surfaces this store can express. Said at boot because
  // every input is knowable here — the view's columns, the field classifications and `--store` —
  // and the alternative is an operator meeting the refusal through a user: a filter on a column
  // held as ciphertext is now a 400 rather than a page of every row, which is the correct answer
  // and a surprising one if nothing said it was coming. Reports and never refuses; the verdict's
  // own map says why.
  const listSurfaces = surveyListSurfaces(manifest, options.store);
  const surfaceLine = formatListSurfaceReport(listSurfaces);
  if (listSurfaces.verdict === "all_surfaces_serveable") {
    console.info(surfaceLine);
  } else {
    console.warn(surfaceLine);
  }
  // Whether any view declares its own role list instead of inheriting the entity's — because
  // nothing reads one. `validateManifest` checks those names against `manifest.roles`, and its
  // comment used to claim an undeclared role "fails closed at serve time", which is false in the
  // direction that made the gap look handled: `listConfigForEntity` is the only serve-time reader
  // of `manifest.views` and takes `columns`, `sort` and `pageSize` from it, while `UiSchema` carries
  // no view at all — so there is not even a client that could honour the declaration. An override
  // is therefore strictly *wider* in effect than it reads: the view is presented per the entity's
  // grants.
  //
  // A pure function of the manifest and so said once here, not per store: unlike the surface survey
  // above, the answer does not depend on `--store`. Reports and never refuses, and said either way
  // including when the count is zero — which it is on all seven packs, 132 views every one of them
  // `"inherit"`, and that is precisely when it costs nothing to start saying.
  // Which of the manifest's sections no request path reads (ADR-0388's census) and whether this
  // manifest declares a member in any of them — said either way, a pure function of the manifest.
  console.info(formatManifestSectionSurvey(surveyManifestSections(manifest)));
  const viewPermissions = surveyViewPermissionOverrides(manifest);
  const viewPermissionLine = formatViewPermissionSurvey(viewPermissions);
  if (viewPermissionsAreSuspect(viewPermissions)) {
    console.warn(viewPermissionLine);
  } else {
    console.info(viewPermissionLine);
  }
  // Which documents may be marked settled, and which of those a coverage guard covers. A pure
  // function of `(manifest, flag)` and so said once here rather than per store: unlike unique
  // enforcement, the answer does not depend on `--store`, because the guard reads rows through the
  // same `EntityStore` interface whichever one is behind it.
  //
  // Said either way, including when nothing is settleable, because the whole defect was a silence —
  // the aging report drops a document that is not open while the GL keeps its residual, and neither
  // surface says so. Reports and never refuses: the refusal is in the guard, where a write that
  // would create that divergence meets it. `TaxReturn` is not payment-settled at all — it settles
  // through its own remittance posting (ADR-0467), and the survey reports that posting's wiring.
  const settlementCoverage = surveySettlementCoverage(manifest, {
    allowUncoveredSettlement: options.allowUncoveredSettlement,
  });
  const settlementLine = formatSettlementCoverageReport(settlementCoverage);
  if (settlementCoverageIsSuspect(settlementCoverage)) {
    console.warn(settlementLine);
  } else {
    console.info(settlementLine);
  }
  // Which payments may name which documents, said either way (ADR-0468): the allocation guard is a
  // property of `Payment`, not of a settleable document, so it is its own line rather than a row of
  // the coverage survey — read from the shape the guard is built from, so the two cannot disagree.
  const paymentAllocationLine = formatPaymentAllocationCheck(manifest);
  if (paymentAllocationCheckIsSuspect(manifest)) {
    console.warn(paymentAllocationLine);
  } else {
    console.info(paymentAllocationLine);
  }
  // Whether marking a tax return paid can post its remittance, said either way (ADR-0467). The
  // per-tenant mode is invisible here, so the wired line names it rather than claiming the posting
  // happens: a tenant that has not set it is in `manual_journal`, where nothing posts.
  const taxRemittanceLine = formatTaxRemittanceWiring(manifest);
  if (taxRemittanceWiringIsSuspect(manifest)) {
    console.warn(taxRemittanceLine);
  } else {
    console.info(taxRemittanceLine);
  }
  // Who may read and write each sensitive class. One declaration, both directions: the same policy
  // object reaches the response-redaction registry and the write mask, because `privilegedForClass`
  // has a single definition precisely so a role cannot end up able to write a class it may not read
  // (ADR-0329) — and two policy sources would have made that property unenforceable.
  // Said at boot either way, and checked *before* the sensitive-field survey below. `rbacCheck`
  // refuses an obligated grant, so an obligation on a required field's `update` grant makes that
  // field unwritable and would trip `checkClassifiedWriteMask`'s `would_make_entity_uncreatable`
  // refusal — naming the classification declaration as the remedy for something no declaration can
  // fix. First refusal wins, so it has to be the one whose remedy is true.
  // `buildOperateHttpServer` re-asks: this covers the boot manifest, that one covers an activated
  // per-tenant manifest and an embedder, and both read the one rule in `abac-obligations.ts`.
  // The deployment's ABAC policy layer. `--abac-policy` is what makes the attribute directory worth
  // running at all, so the two are one decision rather than two flags: the producer is wired exactly
  // when a consumer exists, and a deployment with no policy pays no membership lookup.
  const abacPolicies = parseAbacPolicies(options.abacPolicies);
  if (abacPolicies.size > 0 && conn === undefined) {
    // Refused rather than mounted with no directory. With no `meta.user_tenant_membership` to read,
    // every principal's attributes are unresolved and every obligation answers `undischargeable` —
    // a total denial that looks exactly like the policy working, which is the silence ADR-0340's
    // boot refusal exists to end.
    throw new Error(
      `${ABAC_POLICY_FLAG} requires a Postgres store (--store pg or pg-columns):` +
        " attributes come from meta.user_tenant_membership and there is none under --store memory",
    );
  }
  const abacEvaluator = abacPolicies.size > 0 ? buildAbacEvaluator(abacPolicies) : undefined;
  if (abacPolicies.size > 0) console.info(`[abac] ${formatAbacPolicies(abacPolicies)}`);

  const abacRecordBearingKeys = recordBearingPolicyKeys(abacPolicies);
  // Read from the environment and never argv (ADR-0301: `ps` can read argv), like the column
  // secret above it. Resolved before the obligation check because that check refuses a boot whose
  // list grants filter rows with the cursor left in the clear, and it can only ask that question
  // once it knows which of the three modes is in force.
  // ADR-0612: the ring's other inputs ride beside the secret, and a ring that cannot be served —
  // a previous key with no window, or beside generation 1 — refuses the boot by name.
  const cursorSealing = resolveCursorSealing({
    secret: process.env[CURSOR_ENCRYPTION_SECRET_VAR] ?? null,
    allowDisclosure: options.allowCursorDisclosure,
    previousSecret: process.env[CURSOR_ENCRYPTION_SECRET_PREVIOUS_VAR] ?? null,
    generation: process.env[CURSOR_ENCRYPTION_GENERATION_VAR] ?? null,
    previousUntil: process.env[CURSOR_ENCRYPTION_PREVIOUS_UNTIL_VAR] ?? null,
    acceptPlaintext: options.acceptPlaintextCursors,
  });
  const abacObligations = checkAbacObligations({
    manifest,
    answerableKeys: new Set(abacPolicies.keys()),
    recordBearingKeys: abacRecordBearingKeys,
    cursorSealing: cursorSealing.mode,
  });
  console.info(`[abac] ${formatAbacObligationCheck(abacObligations)}`);
  if (abacObligations.refusal !== null) throw new AbacObligationsUnevaluable(abacObligations);
  // Said on every boot, not only when a list filters rows: a deployment that set the secret should
  // see that its cursors are sealed, and one that accepted the disclosure should see that it did.
  console.info(`[cursor] ${formatCursorSealing(cursorSealing.mode)}`);
  const cursorKeyRingLine = formatCursorKeyRing(cursorSealing);
  if (cursorKeyRingLine !== null) console.info(`[cursor] ${cursorKeyRingLine}`);
  for (const warning of cursorSealing.warnings) console.warn(`[cursor] ${warning}`);
  // The second question, and the one that is live on the shipped default. The refusal above is
  // about a *withheld row's position* and fires only where a grant filters rows, of which the
  // measured count across the seven packs is zero — so it is vacuously silent on every deployment
  // there is. What is not vacuous is a *classified field's value*: `keysetOf` maps over the whole
  // declared sort and renders `String(row[field])` from the record, so a caller naming a classified
  // field in `?sort` is handed its plaintext in the `nextCursor` of a response whose body redacted
  // it. The redaction and the cursor are two code paths and only the first consults the caller's
  // grants. Reported and never refused — `erp-core`, the compose default, has a member, so a
  // refusal would refuse every deployment that works today (ADR-0334's reason for leaving
  // `--tenant-status-gate` opt-in) and would drive an operator to a flag that also disarms the
  // sharper row check beside it.
  const cursorDisclosure = decideCursorDisclosure({
    mode: cursorSealing.mode,
    fields: surveySortableClassifiedFields(manifest),
  });
  // Said either way — "we checked and found nothing" cannot be claimed from the absence of a log
  // line — and at warning level for the one verdict that describes a live disclosure, which is the
  // state of every shipped deployment until the secret is set.
  if (cursorDisclosure.verdict === "plaintext_disclosing") {
    console.warn(`[cursor] ${formatCursorDisclosure(cursorDisclosure)}`);
  } else {
    console.info(`[cursor] ${formatCursorDisclosure(cursorDisclosure)}`);
  }
  // `--allow-plaintext-phi`'s "set and unused" shape rather than its CLI refusal: the refusal there
  // can be decided from argv alone (`--store pg-columns` cannot produce plaintext), while whether
  // this flag is redundant depends on an environment variable `parseServeArgs` deliberately cannot
  // read. So it is said here, where both halves are in hand. A warning and not a refusal, because
  // the flag accepts a disclosure rather than requesting one — a deployment that set the secret
  // *and* passed the flag gets sealed cursors, which is what it would want either way.
  if (cursorSealing.mode === "sealed" && options.allowCursorDisclosure) {
    console.warn(
      `[cursor] ${ALLOW_CURSOR_DISCLOSURE_FLAG} is set and unused: ` +
        `${CURSOR_ENCRYPTION_SECRET_VAR} is configured, so cursors are sealed and there is no` +
        " disclosure to accept. Drop the flag.",
    );
  }

  const sensitiveFieldDeclaration = {
    privilegedRoles: options.sensitiveFieldRoles,
    privilegedRolesByClass:
      options.sensitiveFieldClasses as SensitiveFieldDeclaration["privilegedRolesByClass"],
  } satisfies SensitiveFieldDeclaration;
  const sensitivePolicyForEntity = buildSensitiveFieldPolicy(sensitiveFieldDeclaration);
  const writeMaskMode: WriteMaskMode = options.classifiedWriteMask ? "classified" : "explicit_only";
  // Surveyed over the *manifest's* roles rather than the api-key roles: `uncreatable` answers
  // "can this required field be written by anybody at all", and a JWT deployment can present any
  // role the manifest declares, so the narrower set would produce a false boot refusal.
  const sensitiveSurvey = surveySensitiveFields({
    manifest,
    // The same resolver the gateway is given one literal down, rather than the declaration it was
    // built from: one object answers the boot survey and every request, so the survey cannot be
    // right about a policy the request path does not apply.
    policyForEntity: sensitivePolicyForEntity,
    roles: Object.keys(manifest.roles ?? {}),
    classifiedWriteMask: options.classifiedWriteMask,
  });
  if (options.classifiedWriteMask) {
    const admissible = checkClassifiedWriteMask(sensitiveSurvey);
    if (!admissible.ok) {
      // ADR-0334's conversion a third time: without this the deployment discovers it as a 403 on
      // create with nothing naming the missing declaration. The refusal's list *is* the migration
      // guide, which is why there is no `--allow-…` past it — declare the roles, or do not mount.
      throw new Error(
        `${CLASSIFIED_WRITE_MASK_FLAG} refused (${admissible.reason}): ${admissible.detail}`,
      );
    }
  }
  // A declared role the manifest does not define grants nothing, and silently: every predicate
  // wraps `resolveEffectiveRoles`, which throws `UnknownRoleError` for an undeclared name, and
  // answers false — fail-closed, and for an undefined role also the true answer. But a grant that
  // reaches nobody because of a typo is a declaration that does nothing, which is the whole class
  // this increment exists to end, so it is said rather than left to be inferred from a field that
  // stayed redacted.
  const manifestRoleNames = new Set(Object.keys(manifest.roles ?? {}));
  // The one lineage for this process, built once and read twice — by `roleDirectory` below and by
  // `TenantGatewayCache` at the bottom. One object rather than two constructions of the same
  // policy, because the whole point of the directory is to answer for the set the tenant is
  // *served*, and two registries could resolve one stored manifest differently.
  //
  // The parent is always this deployment's own manifest, so `null` is unreachable from here: a
  // `--pack` deployment and a `--manifest` file deployment both have one. The arm stays nullable on
  // the contract because *permitting no extension at all* is a coherent thing for a deployment to
  // declare, and a caller has to say which it means rather than inherit a default (ADR-0331).
  const tenantLineage = buildTenantManifestLineage({ slug: manifest.meta.slug, manifest });
  const undeclaredGrantees = [
    ...new Set([
      ...options.sensitiveFieldRoles,
      ...Object.values(options.sensitiveFieldClasses).flat(),
    ]),
  ].filter((r) => !manifestRoleNames.has(r));
  if (undeclaredGrantees.length > 0) {
    console.warn(
      `[sensitive] ${undeclaredGrantees.length} declared grantee(s) are not roles this manifest` +
        ` defines, so they grant nothing: ${undeclaredGrantees.join(", ")}` +
        ` (manifest roles: ${[...manifestRoleNames].sort().join(", ") || "none"})`,
    );
  }
  if (sensitiveSurvey.totalSensitive > 0) {
    // Said at boot either way. A deployment that declares nothing has every classified field
    // readable by nobody and writable by anybody, which is the state this closes and is invisible
    // from the outside — total redaction looks exactly like classification working.
    console.info(`[sensitive] ${formatSensitiveFieldSurvey(sensitiveSurvey)}`);
  }
  // Said unconditionally, because the silence was the defect: the settings grant was the one grant
  // in this binary with no boot line at all, so an operator's first signal that `erp_admin` is the
  // only role reaching `/v1/admin/settings` was a 403 on a page the sidebar links to with no role
  // gate. Placed beside the `[sensitive]` lines because it reads the same `manifestRoleNames` set,
  // and immediately after them because its "not declared by this manifest" clause says the
  // *opposite* of theirs — see `formatAdminGrant`.
  const adminGrant = formatAdminGrant({
    adminRoles: options.adminRoles,
    manifestRoleNames,
  });
  if (adminGrant.level === "warn") console.warn(adminGrant.message);
  else console.info(adminGrant.message);
  // H-14: stock accounting refuses writes a deployment made before it (a shipment below zero, a bill
  // billing past what was received), so it is announced with the tenant settings that relax it.
  console.info(
    formatInventoryAccounting(inventoryShape(manifest), inventoryPostsToLedger(manifest)),
  );
  const apiKeys = apiKeySource.specs.map(parseApiKeySpec);
  // M-28: an api-key token is the whole credential, so a short or low-variety one is a guessable
  // one. Refused at boot rather than served, with a named hatch: a deployment running a weak key
  // today works, and refusing it with no way through would turn an upgrade into an outage.
  const weakApiKeys = surveyApiKeyTokens(apiKeys);
  if (weakApiKeys.length > 0) {
    const message = `[auth] ${formatWeakApiKeyTokens(weakApiKeys, options.allowWeakApiKeys)}`;
    if (!options.allowWeakApiKeys) throw new Error(message);
    console.warn(message);
  }
  // ADR-0358. Resolved *before* the JWKS, because the public half of this deployment's own signing
  // key is one of the JWKS entries and is derived from the seed rather than configured beside it.
  // `--credential-login` already refused `--jwks-url` at parse, so there is no case where this key
  // is resolved and then discarded.
  const credentialAuth = options.credentialLogin
    ? resolveCredentialAuth({ env: process.env, jwksUrlConfigured: options.jwksUrl !== null })
    : null;
  if (credentialAuth !== null && !credentialAuth.ok) {
    // Refused and not warned, which is ADR-0340's shape rather than ADR-0338's: an operator who
    // passed `--credential-login` asked for a login surface, and mounting one that cannot mint a
    // usable token is worse than not mounting it -- the browser's login form would answer 401 for
    // every correct password, which reads as "wrong password" to every user at once.
    console.error(`[auth] ${formatCredentialAuth(credentialAuth)}`);
    throw new Error(
      `--credential-login cannot be served: ${credentialAuth.refusal} — ${credentialAuth.detail}`,
    );
  }
  const { config: jwt, poller } = await resolveJwtConfig(
    options,
    credentialAuth?.ok === true
      ? {
          kid: credentialAuth.material.kid,
          publicKeyBase64: credentialAuth.material.publicKeyBase64,
        }
      : null,
  );
  if (credentialAuth !== null) {
    console.info(`[auth] ${formatCredentialAuth(credentialAuth)}`);
  }
  // OpenID Connect single sign-on (ADR-0490). Refused rather than warned, for the credential login's
  // reason above: an operator who passed `--oidc-login` asked for a sign-in button, and one that
  // cannot start is a page that fails every person who presses it. The CLI already refused it
  // without `--credential-login` and `--oidc-redirect-uri`, so only the secret is left to check.
  const oidcLogin =
    options.oidcLogin && options.oidcRedirectUri !== null
      ? resolveOidcLogin({ env: process.env, redirectUri: options.oidcRedirectUri })
      : null;
  if (oidcLogin !== null && !oidcLogin.ok) {
    console.error(`[auth] ${formatOidcLogin(oidcLogin, options.oidcAdminRoles)}`);
    throw new Error(`--oidc-login cannot be served: ${oidcLogin.refusal} — ${oidcLogin.detail}`);
  }
  // One directory per process, shared by the sign-in routes and the configuration route, so a
  // discovery document fetched to validate a PUT is the one the next sign-in uses.
  const oidcIssuers =
    oidcLogin?.ok === true
      ? new OidcIssuerDirectory({ fetch: (url, init) => fetch(url, init) })
      : null;
  // SAML single sign-on (ADR-0576), refused at boot for OIDC's reason when its base URL cannot be
  // served. The CLI already refused `--saml-sso` without `--credential-login` and the base URL.
  const samlSp =
    options.samlSso && options.samlSpBaseUrl !== null
      ? resolveSamlServiceProvider(options.samlSpBaseUrl)
      : null;
  if (samlSp !== null && !samlSp.ok) {
    console.error(`[auth] saml login: refused — ${samlSp.detail}`);
    throw new Error(`--saml-sso cannot be served: ${samlSp.detail}`);
  }
  // ADR-0581: the service provider's own keys are sealed under SAML_SSO_SECRET (environment only,
  // ADR-0301). Absent degrades (no keys, no decryption, local sign-out) and is said; weak refuses.
  const samlKeySealing = samlSp?.ok === true ? resolveSamlKeySealing(process.env) : null;
  if (samlKeySealing !== null) {
    if (samlKeySealing.kind === "refused") {
      console.error(`[auth] ${formatSamlKeySealing(samlKeySealing)}`);
      throw new Error(`--saml-sso cannot be served: ${samlKeySealing.detail}`);
    }
    console.info(`[auth] ${formatSamlKeySealing(samlKeySealing)}`);
  }
  const samlKeySecret = samlKeySealing?.kind === "present" ? samlKeySealing.secret : null;
  // ADR-0369. Said after the credential line because that one is about *whether* a token can be
  // minted and this one about *what* one carries, which only matters once it can.
  // `externalJwks` is any of the three static/remote JWKS flags: `--credential-login` refuses
  // `--jwks-url` at parse, so the reachable combination is its own key beside a foreign
  // `--jwks-key`/`--jwks-file` entry, and a pure external IdP has no credential line at all.
  const externalJwks =
    options.jwksKeys.length > 0 || options.jwksFile !== null || options.jwksUrl !== null;
  const scopeRoleReading = formatScopeRoleReading({
    credentialLogin: credentialAuth?.ok === true,
    externalJwks,
    idpPlatformRoles: options.idpPlatformRoles,
  });
  // H-04: the resolver knows which key verified a bearer token now, so a platform role an IdP's
  // scope asserts is removed rather than warned about. Installed only where a foreign key exists;
  // a deployment whose only JWKS entry is its own login key has no foreign token to trim.
  const foreignTokenScopes =
    externalJwks && !options.idpPlatformRoles
      ? {
          trustedKid: credentialAuth?.ok === true ? credentialAuth.material.kid : null,
          platformRoles: platformAuthorityRoles(options),
          onDropped: (kid: string, roles: readonly string[]): void => {
            console.warn(
              `[auth] removed platform role(s) ${roles.join(", ")} from a token signed by kid ${kid}` +
                " (pass --idp-platform-roles to let your IdP grant them)",
            );
          },
        }
      : undefined;
  if (scopeRoleReading !== null) {
    // `console.error` for the warning level, which is where every other boot warning in this file
    // goes: the external-token clause names a privilege widening that reaches tenant deletion, and
    // an operator who has configured a foreign JWKS is the one population that can meet it.
    const say = scopeRoleReading.level === "warn" ? console.error : console.info;
    say(`[auth] ${scopeRoleReading.message}`);
  }
  const schemaOpt = options.schema !== null ? { schema: options.schema } : {};
  // ADR-0350. The boot manifest's own typed entity tables, which the shared-table erasure now
  // reaches and which nothing reached before: the catalogued half is `meta.*`, and the schema
  // erasure only ever drops the derived `t_<hex>` schema a boot-manifest tenant does not have, so an
  // Article 17 deletion on `--store pg-columns` signed, anchored and stored a self-verifying proof
  // over records still on disk.
  //
  // Derived **once, at boot** and for two reasons that are not the same one. `blockingCycle` is a
  // finding about the *manifest* rather than about a request, so it has to be said somewhere an
  // operator reads, months before an Article 12(3) deadline makes it urgent; and the list is a
  // function of the manifest alone, so deriving it per deletion would be recomputing a constant at
  // the worst moment to discover something about it.
  //
  // Computed only for `pg-columns`, which is the store that creates those tables. `--store pg` keeps
  // a tenant's records as JSONB in the catalogued `meta.operate_entity_records`, which the erasure
  // has reached since ADR-0329 — and asking for a plan there would **throw** for a manifest with a
  // `duration` field, a manifest the JSONB store serves perfectly well, so a boot refusal for it
  // would break a deployment that works.
  const bootErasureSchema = options.schema ?? COLUMN_STORE_DEFAULT_SCHEMA;
  const bootSchemaErasure: BootSchemaErasurePlan =
    options.store === "pg-columns"
      ? bootSchemaErasurePlan(manifest, { schema: bootErasureSchema })
      : { targets: [], blockingCycle: [], relaxed: [] };
  // ADR-0351. The same plan plus what the proof must say about it, so the two deletion call sites
  // take one object and neither can supply a target list without the declaration that explains its
  // number. The count is **not** here: `deleteTenantAtomically` derives it from `targets.length`,
  // which is what makes the figure the v4 digest commits to the number of relations the erasure was
  // handed rather than a figure this module remembered.
  const deletionBootSchema = {
    targets: bootSchemaErasure.targets,
    blockingCycle: bootSchemaErasure.blockingCycle,
    // ADR-0610: censused for leftover entity tables on every Postgres store, so a deployment that
    // moved from pg-columns to pg cannot sign a proof over rows still sitting in them.
    ...(options.store === "memory" ? {} : { declaredSchema: bootErasureSchema }),
    recordStorage: recordStorageDeclarationFor({
      store: options.store,
      schema: bootErasureSchema,
    }),
  };
  {
    // `memory` names no schema at all, so the resolved one is passed and that arm ignores it.
    const coverage = {
      store: options.store,
      schema: options.store === "pg" ? (options.schema ?? "meta") : bootErasureSchema,
      targetCount: bootSchemaErasure.targets.length,
      blockingCycle: bootSchemaErasure.blockingCycle,
      relaxedCascades: bootSchemaErasure.relaxed
        .filter((r) => r.onDelete === "cascade")
        .map((r) => `${r.reference} -> ${r.target}`),
    };
    const line = `[deletion] ${formatBootErasureCoverage(coverage)}`;
    if (bootErasureCoverageIsSuspect(coverage)) console.warn(line);
    else console.info(line);
  }
  if (bootSchemaErasure.targets.length > 0 && conn !== undefined) {
    // The other direction, asked at boot as well as refused at deletion time, which is this repo's
    // conversion run both ways rather than one: the erasure refuses
    // `boot_schema_table_undeclared` because the alternative is signing a proof over live records,
    // and an operator who meets that refusal meets it under an Article 12(3) deadline. `ensureSchema`
    // has just run, so the census is exactly as accurate here as it will be then.
    //
    // Swallowed rather than fatal. A failed read establishes nothing — the refusal at deletion time
    // is the fence, and a boot that died because a read-only census could not run would be a strictly
    // worse deployment than one that boots and refuses one act.
    try {
      const declared = new Set(bootSchemaErasure.targets.map((t) => `${t.schema}.${t.table}`));
      const undeclared = (await censusBootSchemaTables(conn, [bootErasureSchema])).filter(
        (q) => !declared.has(q),
      );
      if (undeclared.length > 0) {
        console.warn(
          `[deletion] ${undeclared.length} table(s) in ${bootErasureSchema} were created by the` +
            ` column store and this manifest does not declare them: ${undeclared.join(", ")}.` +
            " ensureSchema is additive, so an entity a previous manifest declared keeps its table" +
            " and its rows; nothing erases them and an Article 17 deletion is refused" +
            " boot_schema_table_undeclared rather than signing a proof over them. Drop them, or" +
            " serve a manifest that declares their entities.",
        );
      }
    } catch (err) {
      console.warn(
        "[deletion] the boot schema could not be censused for tables this manifest does not" +
          ` declare, so whether any exist is unknown: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // ADR-0453. The connection an Article 17 deletion runs on: a separate owner connection when
  // `DELETION_PGUSER` is set, used for the pipeline's statements and nothing else, so the serving
  // role stays confined for every request; otherwise the serving connection, as before. Boot asks
  // the erasure's own confinement probe on whichever it is, rather than trusting the variable.
  let deletionPipelineConn: PgConnection | undefined;
  if (
    conn !== undefined &&
    (options.tenantErasureRoutes ||
      options.tenantDeletionRoutes ||
      options.deletionRunnerMs !== null)
  ) {
    const ownerSource = resolveDeletionOwnerConfig(parsePgEnvConfig());
    if (ownerSource.kind === "configured") {
      // Two connections at most: the pipeline runs one transaction per deletion, and the boot probe
      // is the only other user. Unbounded session limits on purpose, like every operator path
      // (`UNBOUNDED_POOL_SETTINGS`): an erasure of a large tenant is one long statement.
      deletionPipelineConn = createNodePgConnection(ownerSource.config, {
        pool: { ...UNBOUNDED_POOL_SETTINGS, maxConnections: 2 },
      });
    }
    const said = formatDeletionConnectionLine(
      ownerSource.kind,
      // No `schema`: neither `deleteTenantAtomically` call site passes one, so the erasure reads
      // `meta`, and a probe of `--schema` would answer for a schema no deletion touches.
      await probeDeletionConnection(deletionPipelineConn ?? conn, {
        bootTargets: deletionBootSchema.targets,
        // Per-tenant schemas are created after boot by the serving role, so whether the deletion
        // role can drop one is a structural question about that role, not a snapshot (ADR-0458) —
        // asked only where they are created: `--store pg-columns` with a design or a pack (ADR-0561).
        ...(createsTenantSchemasAfterBoot(options) ? { futureSchemaCreator: conn } : {}),
        ...(tenantSchemaOwner !== null ? { tenantSchemaOwner } : {}),
      }),
    );
    if (said.level === "info") console.info(`[deletion] ${said.line}`);
    else console.warn(`[deletion] ${said.line}`);
  }
  // Resolved once per request in the auth stage and cached, so the five places that build an
  // `auth.Principal` read one answer instead of each asking its own. Built only alongside an
  // evaluator (see the policy block above), and reading through `PostgresUserStore.membershipFor`,
  // which already carries the `withTenantContext` and strict `scopeFilter` this read needs — a
  // second spelling of that query is what this repo refuses.
  //
  // Built under **either** declaration now, and deliberately **one instance** shared by both: the
  // ABAC attributes and the revocation check are two questions about one row, so two directories
  // would be two caches with two TTLs that can disagree about whether a membership is active —
  // which is the divergence this repo refuses wherever it has found it.
  const membershipDirectory =
    conn !== undefined && (abacEvaluator !== undefined || credentialAuth?.ok === true)
      ? new CachedAbacAttributeDirectory(
          abacAttributeDirectoryFromStore(new PostgresUserStore(conn, schemaOpt)),
        )
      : undefined;
  const abacAttributeDirectory = abacEvaluator !== undefined ? membershipDirectory : undefined;
  /*
   * The revocation gate's own option, supplied iff this deployment mints sessions.
   *
   * Default-on under `--credential-login` with no flag of its own, on ADR-0338's rule: nothing
   * revoked a live session correctly before, so refusing one breaks nothing that worked. And the
   * `absent` case cannot be the normal state here, because a session is minted only after the login
   * read an active membership — which is also why this is gated on the login rather than offered to
   * a `--jwks-url` deployment, where a subject with no `meta.users` row is ordinary.
   */
  const sessionRevocation =
    membershipDirectory !== undefined && credentialAuth?.ok === true
      ? {
          directory: membershipDirectory,
          onRefused: (tenantId: string, userId: string): void => {
            // Named, because the 401 the gateway returns says nothing: a caller must learn only that
            // their session is no longer good. The two causes this conflates — no membership row, or
            // one whose status is not `active` — are one `null` from the directory and are not
            // separated here; see the ADR's open ends.
            console.warn(
              `[auth] session refused: ${userId} holds no active membership in tenant ${tenantId}` +
                " (revoked, suspended, or the row is gone) — the session token is still signed and" +
                " unexpired, and this check is why it no longer works",
            );
          },
        }
      : undefined;
  // H-07: `meta.users.status` and the session generation, under the same declaration as the
  // membership check above and for its reason — this deployment mints sessions, so it is the one
  // that can end them. Its own cache, keyed on the user alone, because that row has no tenant.
  const sessionStandingDirectory =
    conn !== undefined && credentialAuth?.ok === true
      ? new CachedSessionStandingDirectory(
          {
            standingOf: (userId: string) =>
              new PostgresCredentialStore(conn, schemaOpt).sessionStanding(userId),
          },
          {
            onRefreshError: (userId: string, err: unknown, servedStale: boolean): void => {
              console.warn(
                `[auth] could not re-read ${userId}'s session standing` +
                  `${servedStale ? " (served the last known answer)" : " (the request is refused)"}:` +
                  ` ${err instanceof Error ? err.message : String(err)}`,
              );
            },
          },
        )
      : undefined;
  const sessionStanding =
    sessionStandingDirectory !== undefined && credentialAuth?.ok === true
      ? {
          directory: sessionStandingDirectory,
          loginKid: credentialAuth.material.kid,
          onRefused: (userId: string, refusal: SessionStandingRefusal): void => {
            console.warn(`[auth] session refused for ${userId}: ${refusal}`);
          },
        }
      : undefined;
  if (sessionStandingDirectory !== undefined && credentialAuth?.ok === true) {
    console.info(
      formatSessionStanding(sessionStandingDirectory.standingTtlMs, credentialAuth.material.kid),
    );
  }
  /*
   * The signed-in person's own name and email for the UI-schema viewer.
   *
   * Its own cache rather than a share of `membershipDirectory`, and that is forced: this reads
   * `meta.users`, which has no `tenant_id` and no RLS, so the answer is the same fact in every
   * tenant a person holds a membership in — while that directory's key is `(tenantId, userId)`
   * because an *attribute* legitimately differs per tenant. Sharing the key would have meant N
   * reads of one row for a person in N tenants.
   *
   * Gated on a connection alone and not on `--credential-login`, because an api-key naming a real
   * principal is a person too (`principals.ts`' fourth spec field), and `principalUserId` is what
   * decides whether this is ever asked. On `--store memory` there is no user store, so the resolver
   * is absent and the viewer simply carries no name — which is what every console rendered before
   * these fields existed.
   */
  const userIdentity =
    conn !== undefined
      ? userIdentityFromStore(new PostgresUserStore(conn, schemaOpt), {
          onError: (userId: string, error: unknown, servedStale: boolean): void => {
            // Required rather than optional, because the failure mode is a silence: without this a
            // deployment whose identity reads are failing would notice only by seeing every page
            // say "Signed in as erp_admin" again. Never thrown — see `userIdentityFromStore`.
            console.warn(
              `[identity] could not resolve ${userId}'s own name and email` +
                `${servedStale ? " (served the last known answer)" : " (the viewer carries none)"}:` +
                ` ${error instanceof Error ? error.message : String(error)}`,
            );
          },
        })
      : undefined;
  // The UK modulus table a Bacs file's accounts are checked against, and the bank holiday table's
  // reach (ADR-0635). A supplied table that cannot be read whole refuses the boot: a payroll file
  // checked against a partial table lets unchecked accounts through. Said either way.
  {
    const gbModulus = await resolveGbModulusTable(process.env);
    const source = installGbModulusTable(
      gbModulus.kind === "supplied"
        ? { table: gbModulus.table, version: gbModulus.version, location: gbModulus.directory }
        : null,
    );
    const modulusLine = formatGbModulusTable(source, gbModulus);
    console[modulusLine.level](`[payroll] ${modulusLine.line}`);
    // Later bank holiday years from GOV.UK's own file (ADR-0645), installed before the coverage
    // line so that line reports the reach this deployment really has. A file that cannot be read as
    // GOV.UK's list whole refuses the boot.
    const holidays = await resolveGbBankHolidays(process.env);
    const holidaySource = installGbBankHolidays(
      holidays.kind === "supplied" ? { added: holidays.added, location: holidays.path } : null,
    );
    const sourceLine = formatGbBankHolidaySource(holidaySource, holidays);
    console[sourceLine.level](`[payroll] ${sourceLine.line}`);
    const holidayLine = formatGbBankHolidayCoverage(new Date().toISOString().slice(0, 10));
    console[holidayLine.level](`[payroll] ${holidayLine.line}`);
  }
  /**
   * Where a payroll profile's `user_id` is checked against the employee's own sign-in (ADR-0617).
   * Uncached on purpose: a membership revoked a moment ago must be refused at once, and a profile
   * write is a person's act, not a request-path read.
   */
  // It reads on the profile write's own connection (ADR-0633): the guard runs inside that write's
  // transaction, and a read on the pool there takes a second pooled connection (ADR-0422's shape).
  const payrollSignIns =
    conn !== undefined
      ? payrollSignInsFromStore(
          new PostgresUserStore(ambient !== undefined ? ambient.joining(conn) : conn, schemaOpt),
        )
      : undefined;
  // Grouped so the evaluator, the keys it answers and the directory feeding it cannot be supplied
  // apart — see `BuildOperateHttpServerOptions.abac`.
  const abac =
    abacEvaluator === undefined
      ? undefined
      : {
          evaluator: abacEvaluator,
          answerableKeys: new Set(abacPolicies.keys()),
          recordBearingKeys: abacRecordBearingKeys,
          // Derived from the evaluator instance above, so the batch *is* that evaluator mapped and
          // the two cannot answer one question differently. For a map lookup it buys nothing; it is
          // supplied so the branch a deployment with a real batch takes is the branch this
          // deployment runs, rather than one reached only from its own tests (ADR-0336's class).
          evaluateBatch: buildAbacBatchEvaluator(abacEvaluator),
          ...(abacAttributeDirectory !== undefined
            ? { attributeDirectory: abacAttributeDirectory }
            : {}),
        };
  // Offline subscription entitlement: verify an Ed25519 license token against the
  // licensor's public key at boot (no cloud billing call). A lapsed/expired license
  // means the gate denies (past_due keeps read access).
  let entitlementResolver: EntitlementResolver | undefined =
    options.licenseFile !== null && options.licenseKey !== null
      ? new LicenseEntitlementResolver(
          (await readFile(options.licenseFile, "utf8")).trim(),
          options.licenseKey,
        )
      : undefined;
  // Cloud billing: a Stripe webhook writes subscription snapshots to billing_subscriptions.
  // Signature-authenticated, so the route runs ahead of the gateway's API-key/JWT pipeline. The
  // gate that reads those rows is armed separately, by --stripe-entitlement-gate (ADR-0485).
  // One subscription store backs both the webhook (writes snapshots) and the billing portal
  // (reads the tenant's Stripe customer id), when either is configured over a pg connection.
  const subscriptionStore =
    conn !== undefined && (stripeWebhookSecret !== null || stripeApiKey !== null)
      ? new PostgresSubscriptionStore(conn, schemaOpt)
      : undefined;
  // Channel senders come from the environment (ADR-0301), read here rather than at the drain because
  // the notice copy policy below needs them: an email or text copy of an in-app notice is recorded
  // only for a channel this deployment can send on — a registered sender and a running drain — so
  // nothing is queued that can only be retried and dropped, or sent weeks late (ADR-0568). One
  // policy, passed to every notification store that records a producer's notice; the digest
  // assembler's store gets none, since a digest summary re-emits a channel already chosen.
  // Web Push (ADR-0579) keeps each person's browser subscriptions in Postgres; the sender reads them
  // per push and removes the ones a push service calls gone. Built on any Postgres store, so the
  // device routes can say "not configured" rather than not exist when the VAPID key is unset.
  const pushSubscriptionStore =
    conn !== undefined
      ? new PostgresPushSubscriptionStore(conn, {
          ...schemaOpt,
          onUnreadable: (row) =>
            console.error(
              `[web-push] a push subscription row could not be read and was not sent to: ${row.detail}`,
            ),
        })
      : undefined;
  // A person's phone apps (ADR-0624): the device tokens APNs, Expo or FCM reach, kept beside the
  // browser subscriptions and on the same terms — any Postgres store, so the device routes exist and
  // say "not served" rather than not exist when no native provider is configured.
  const deviceTokenStore =
    conn !== undefined
      ? new PostgresDeviceTokenStore(conn, {
          ...schemaOpt,
          onUnreadable: (row) =>
            console.error(
              `[push] a device token row could not be read and was not sent to: ${row.detail}`,
            ),
        })
      : undefined;
  const senderWiring = buildSenderRegistryFromEnv(process.env, {
    ...(pushSubscriptionStore !== undefined ? { webPushSubscriptions: pushSubscriptionStore } : {}),
    ...(deviceTokenStore !== undefined ? { deviceTokens: deviceTokenStore } : {}),
    onPushRemoveFailed: (err) =>
      console.error(
        "[web-push] a subscription its push service called gone could not be removed",
        err,
      ),
    onDeviceTokenRemoveFailed: (err) =>
      console.error("[push] a device token its provider called gone could not be removed", err),
  });
  // A company's own email domain and SMS sender (ADR-0587): the email and SMS senders are replaced by
  // routing ones that pick the company's sender per dispatch, wrapping the platform's. A company with
  // nothing configured is sent from the platform's as before; one that chose its own is never sent
  // from the platform's instead. Installed before anything reads the registry, so the drain and the
  // phone-confirmation texts route alike.
  const messageSenderSecret = resolveMessageSenderSecret(process.env);
  if (options.messageSenders && messageSenderSecret.kind === "refused") {
    throw new Error(`--message-senders: ${messageSenderSecret.detail}`);
  }
  const messageSenders =
    options.messageSenders && conn !== undefined
      ? (() => {
          const store = new PostgresMessageSenderStore(conn, schemaOpt);
          const directory = new MessageSenderDirectory(store);
          const secret = messageSenderSecret.kind === "ok" ? messageSenderSecret.secret : null;
          const routing = installTenantRouting(
            senderWiring.registry,
            senderWiring.platform,
            directory,
            secret,
          );
          console.info(
            `[message-senders] a company's own sender: email ${routing.email ? "routed per company (its verified domain, else the platform's address)" : senderWiring.registry.for("email") !== null ? "not routed: a company's own domain needs the platform's email to go through SES, and it goes through another provider" : "not routed: this deployment sends no email"}; ` +
              `SMS ${routing.sms ? "routed per company (an assigned number or its own Twilio account, else the platform's)" : senderWiring.registry.for("sms") !== null ? "not routed: a company's own number needs the platform's SMS to go through Twilio, and it goes through another provider" : "not routed: this deployment sends no SMS"}; ` +
              `voice stays on the platform's number. ${secret !== null ? `${MESSAGE_SENDER_SECRET_VAR} is set, so a company's own Twilio account can be saved` : `${MESSAGE_SENDER_SECRET_VAR} is not set, so a company's own Twilio account cannot be saved`}`,
          );
          return { store, directory, secret };
        })()
      : null;
  const noticeCopies = buildChannelCopyPlanner({
    // `push_mobile` only when its sender reaches a person: Web Push, or a native client over the
    // device-token table (ADR-0579, ADR-0624).
    registeredChannels: deliverableChannels(senderWiring.registry),
    drainMounted: options.notificationDrainMs !== null && conn !== undefined,
    // A copy is written in the tenant's own language where the platform has its notices in it.
    localeFor: async (tenantId) => (await settingsStore.get(tenantId)).defaults?.locale ?? null,
  });
  // ── Module billing (ADR-0524 – ADR-0526) ──────────────────────────────────────────────────────
  // The plan catalog is read once and shared by the webhook and module billing. A catalog file
  // naming no modules still gets the accepted module catalog, so --module-billing works without one.
  const planCatalog =
    options.planCatalogFile !== null
      ? buildPlanCatalog(await readFlagJsonFile("--plan-catalog", options.planCatalogFile))
      : null;
  // A test or staging deployment may point every Stripe client at a stand-in (https, or http on
  // loopback only); unset means Stripe's own API.
  const stripeBaseUrl = resolveStripeApiBaseUrl(process.env["STRIPE_API_BASE_URL"]);
  const stripeBaseUrlOpt = stripeBaseUrl !== null ? { baseUrl: stripeBaseUrl } : {};
  // The industry-pack seam (ADR-0527): built with the pack service further down, read late by the
  // webhook and the hourly billing pass. Null where packs are not sold per company or not billed.
  let industryPackBilling: IndustryPackBilling | null = null;
  const moduleBilling =
    options.moduleBilling && conn !== undefined
      ? wireModuleBilling({
          conn,
          schema: options.schema,
          catalog: planCatalog?.modules ?? ACCEPTED_MODULE_CATALOG,
          stripeApiKey,
          stripeBaseUrl,
          webhookMounted: stripeWebhookSecret !== null,
          overageCeilingUsd: options.aiOverageCeilingUsd,
          tenants: new PostgresTenantSource(conn, schemaOpt),
          // Its own store over the same connection: the band notices ride the ADR-0500 ledger and
          // drain, and need no flag of their own to be recorded.
          notices: new PostgresNotificationStore(conn, { ...schemaOpt, copies: noticeCopies }),
          packs: () => industryPackBilling,
        })
      : null;
  {
    const survey =
      moduleBilling !== null
        ? await moduleBilling.survey()
        : formatModuleBillingSurvey({
            enabled: false,
            stripeApiKey: stripeApiKey !== null,
            webhook: stripeWebhookSecret !== null,
            notices: false,
            overageCeilingUsd: options.aiOverageCeilingUsd,
            unstartedTrials: null,
          });
    if (survey.level === "warn") console.warn(survey.line);
    else console.info(survey.line);
  }
  // ── end module billing ────────────────────────────────────────────────────────────────────────
  /**
   * Which out-of-registry surfaces this process mounted — added to **at each mount site** rather
   * than derived from the flags a second time.
   *
   * Three of the four mounts wrap `dispatchTarget` after `buildOperateHttpServer` has returned and
   * two of their conditions are compound, so a set computed up front from `options` would be a
   * second spelling of "is this mounted" — the shape ADR-0288 has been wrong about four times here.
   * `openApiCoverage` is a thunk for exactly this: the document reads the set on its first request,
   * by which time every mount has recorded itself.
   */
  const mountedOutOfRegistry = new Set<OutOfRegistrySurfaceKind>();
  let webhookRoute: WebhookRoute | undefined;
  if (stripeWebhookSecret !== null && conn !== undefined && subscriptionStore !== undefined) {
    const secret = stripeWebhookSecret;
    // Optional declarative plan catalog: a webhook event resolves its record cap + features from
    // the catalog (by plan or Stripe price id), falling back to the subscription's own metadata.
    const planLimits: PlanLimitsLookup | undefined =
      planCatalog !== null ? planCatalog.toLookup() : undefined;
    mountedOutOfRegistry.add("stripe_webhook");
    webhookRoute = {
      method: "POST",
      path: STRIPE_WEBHOOK_PATH,
      handle: async (body, headers) => {
        const payload = new TextDecoder().decode(body ?? new Uint8Array());
        const signatureHeader = firstHeader(headers["stripe-signature"]) ?? "";
        const result = await ingestStripeWebhook({
          payload,
          signatureHeader,
          secret,
          store: subscriptionStore,
          ...(planLimits !== undefined ? { planLimits } : {}),
          // Module lines are resolved only under --module-billing, so a deployment without it keeps
          // writing single-plan snapshots exactly as before (ADR-0524).
          ...(moduleBilling !== null ? { moduleCatalog: moduleBilling.catalog } : {}),
          // billing.subscription_changed in the row's transaction; billing.invoice_* from invoice
          // events (ADR-0574). Read at request time, after `integrations` is built further down.
          ...(integrations !== null
            ? {
                onSubscriptionWritten: integrations.onSubscriptionWritten,
                onOtherEvent: integrations.onStripeEvent,
              }
            : {}),
        });
        // A change Stripe reports may move a band or the AI ceiling; recount after it lands.
        if (result.ok && result.applied && result.written)
          moduleBilling?.onCompanyChanged(result.tenantId);
        // The pack follows the stored snapshot, not this event, so it is reconciled even when this
        // event was older than the row (ADR-0527): it then re-reads the newer answer and changes
        // nothing. Not awaited — a relocation on the column store can outlast Stripe's timeout, and
        // the answer to Stripe is about the subscription row, which is already written.
        if (result.ok && result.applied) industryPackBilling?.trigger(result.tenantId);
        if (result.ok && !result.applied && result.attributionDisagrees !== undefined) {
          // Answered 200 (a retry would meet the same metadata), and said, so the subscription is fixed.
          console.warn(
            `[stripe-webhook] a subscription event was not applied: its metadata names different companies ` +
              `(${result.attributionDisagrees.join(", ")} across tenant_id, erp_tenant_id, crm_tenant_id)`,
          );
        }
        if (result.ok) return jsonRaw(200, { received: true, applied: result.applied });
        // One opaque body for every refusal, the reason in the log (ADR-0473, closing ADR-0393 Q6):
        // the route used to hand `reason` to the caller and log nothing, which is the bounce
        // webhook's policy inverted — a caller probing the endpoint learned which half of its
        // forgery failed, and an operator learned nothing.
        console.error(`[stripe-webhook] refused: ${result.reason}`);
        return jsonRaw(400, { error: "invalid_signature" });
      },
    };
  }
  // ADR-0485: the Stripe gate is its own decision. The parser refuses it beside --license and on the
  // memory store, and `stripeRequirementRefusal` refuses it with no webhook secret, so reaching here
  // with the flag means a connection and a webhook writing the rows it reads.
  if (options.stripeEntitlementGate && conn !== undefined) {
    entitlementResolver = new PostgresEntitlementResolver(conn, schemaOpt);
  }
  // Said here, after the Stripe resolver may have been built, and read off the live resolver: the
  // gate refuses reads as well as writes for a tenant with no entitlement (ADR-0418 Q6, ADR-0482).
  // The coverage count is taken whenever the webhook is mounted, so an operator can see the figure
  // the gate would act on before arming it (ADR-0485).
  {
    const source = entitlementGateSourceOf(entitlementResolver);
    const coverage =
      webhookRoute !== undefined && conn !== undefined
        ? await surveySubscriptionCoverage(conn, schemaOpt)
        : null;
    const line = `[entitlement] ${formatEntitlementSurvey({
      source,
      stripeWebhookMounted: webhookRoute !== undefined,
      coverage,
    })}`;
    if (subscriptionCoverageWarrantsWarning(coverage, source)) console.warn(line);
    else console.info(line);
  }
  // Stripe Billing Portal: POST /v1/meta/billing-portal mints a hosted session so a tenant can
  // manage/fix their subscription. The subscription store resolves the tenant's Stripe customer
  // id; the Stripe client (with the secret key) creates the session. Both structural.
  let billingPortal: BillingPortalWiring | undefined;
  if (
    stripeApiKey !== null &&
    options.billingPortalReturnUrl !== null &&
    subscriptionStore !== undefined
  ) {
    billingPortal = {
      customers: subscriptionStore,
      portal: new StripeClient({ apiKey: stripeApiKey, ...stripeBaseUrlOpt }),
      returnUrl: options.billingPortalReturnUrl,
    };
  }
  // Entity-event emission: turn each served write into a domain event that fires event-triggered
  // (and delayed) jobs into job_runs. Best-effort (a failed enqueue never fails the write), appended
  // after the manifest's default financial effects. Enabled by --emit-entity-events over a pg store.
  const additionalWriteEffects: WriteEffect[] = [];
  // Which of the manifest's job declarations this binary has a handler for, decided from the
  // manifest and `--job-actor-role` alone so it can be asked here, before anything is compiled, and
  // gives one answer on every replica of the deployment. Both producers below enqueue **only** these:
  // a run for a declaration nothing in this binary serves would sit `pending` in `meta.job_runs` for
  // ever, which is what every producer did for every declaration until handlers existed (P1.6
  // measured 148 such rows per tenant per day from `--schedule-ms` alone on `erp-core`).
  // ── E-invoicing (ADR-0530, ADR-0531) ── begin
  // The store ADR-0500's automation notices write through when the shared notification store is not
  // built: one construction for both automation producers (an e-invoice rejection and a failed job).
  let automationNoticeStoreMemo: PostgresNotificationStore | null = null;
  function automationNoticeStore(): PostgresNotificationStore | null {
    if (notificationStore !== null) return notificationStore;
    if (conn === undefined) return null;
    automationNoticeStoreMemo ??= new PostgresNotificationStore(conn, {
      ...schemaOpt,
      copies: noticeCopies,
    });
    return automationNoticeStoreMemo;
  }
  const einvoicing = options.einvoicing
    ? buildEinvoicing({
        conn,
        schemaOpt,
        settings: settingsStore,
        notices: automationNoticeStore,
        ambient,
        env: process.env,
      })
    : null;
  // ── E-invoicing ── end
  // ── Drug track-and-trace reporting (ADR-0543) ── begin
  // Queued in the document's own transaction (ambient), so a shipment and its report commit together.
  const trackTrace = options.trackTrace
    ? buildTrackTrace({
        conn,
        schemaOpt,
        ambient,
        env: process.env,
        drainMs: options.trackTraceDrainMs,
      })
    : null;
  if (trackTrace !== null) {
    additionalWriteEffects.push(trackTrace.effect);
    console.info(formatTrackTrace(options.trackTraceDrainMs, options.trackTraceRoles));
  }
  // ── Drug track-and-trace reporting ── end
  // ── Bank feeds (ADR-0616) ── begin
  // Lean, TrueLayer, Yapily, Plaid, Tink and SFTP sources. Every credential comes from the environment;
  // the boot refuses without BANK_FEED_SECRET, or with a provider half configured. Lines are written
  // through the system writer, as the job writes, under `--job-actor-role`.
  const bankFeeds =
    options.bankFeeds && conn !== undefined
      ? (() => {
          const wiring = resolveBankFeedWiring({
            env: process.env,
            consoleUrl: options.consoleUrl,
          });
          const store = new PostgresBankFeedStore(conn, {
            ...schemaOpt,
            onUnreadable: (row) =>
              console.error(
                `[bank-feeds] a stored row ${row.identity ?? "(unidentified)"} could not be read: ${row.detail}`,
              ),
          });
          const accessFor = async (
            tenantId: string,
            origin: SystemWriteOrigin,
          ): Promise<
            { kind: "access"; access: TenantEntityAccess } | { kind: "unavailable"; reason: string }
          > => {
            const resolved = await resolveJobAccess(tenantId);
            if (resolved.kind === "unavailable")
              return { kind: "unavailable", reason: resolved.reason };
            return {
              kind: "access",
              access: resolved.access.forTenant(tenantId, {
                roles: options.jobActorRoles,
                origin,
                standing: systemWriteStanding,
              }),
            };
          };
          // A pending revocation retries when its next attempt is due, not at the next hourly job
          // (ADR-0641); armed at disconnect, after each retry, and once below at boot.
          let retryRevocationsOf: (tenantId: string) => Promise<unknown> = async () => undefined;
          const revocationTimers = new BankFeedRevocationTimers({
            retry: (tenantId) => retryRevocationsOf(tenantId),
            onError: (tenantId, err) =>
              console.error(
                `[bank-feeds] a timed revocation retry for tenant ${tenantId} failed (the hourly job retries it): ${err instanceof Error ? err.name : "error"}`,
              ),
            onCapacity: (armed) =>
              console.warn(
                `[bank-feeds] ${armed.toString()} revocation timers are armed, the most this process keeps; further pending revocations wait for the hourly job`,
              ),
          });
          const service = new BankFeedService({
            revocationTimers,
            store,
            secret: wiring.secret,
            providers: wiring.providers,
            returnUrl: wiring.returnUrl,
            accessFor,
            // Resolved at the first notice rather than here: the notification store is built later in boot.
            notices: {
              record: async (dispatch) => {
                const store = automationNoticeStore();
                return store === null ? false : store.record(dispatch);
              },
            },
            adminRoles: options.bankFeedAdminRoles,
          });
          for (const line of wiring.bootLines) console.info(`[bank-feeds] ${line}`);
          console.info(
            `[bank-feeds] sync: erp-core-bank-statement-import (hourly) and Sync now, as --job-actor-role ${options.jobActorRoles.join(", ")}; ` +
              `managed by --bank-feed-admin-role ${options.bankFeedAdminRoles.join(", ")}`,
          );
          retryRevocationsOf = (tenantId) => service.retryRevocations(tenantId);
          // ADR-0664: connections whose consent dates were never stated on their row (a Yapily row
          // stored before ADR-0652), found on the same boot read, are asked about once afterwards.
          const unconfirmedConsents: { tenantId: string; connectionId: string }[] = [];
          // Every tenant but a deleted one: ending a consent writes no business record, so a company
          // suspended for its tenant state still has a revocation it asked for retried (ADR-0641).
          void armPendingRevocations(
            {
              tenantIds: () =>
                new PostgresTenantSource(conn, {
                  ...schemaOpt,
                  statuses: ["active", "suspended", "archived", "pending_deletion"],
                }).activeTenantIds(),
              pending: async (tenantId) => {
                const connections = await store.connections(tenantId);
                for (const c of connections)
                  if (service.consentDatesUnconfirmed(c))
                    unconfirmedConsents.push({ tenantId, connectionId: c.connectionId });
                return connections.flatMap((c) =>
                  c.revocationStatus === "pending" && c.revocationNextAt !== null
                    ? [{ connectionId: c.connectionId, nextAt: c.revocationNextAt }]
                    : [],
                );
              },
            },
            revocationTimers,
            (tenantId, err) =>
              console.error(
                `[bank-feeds] pending revocations ${tenantId === null ? "could not be listed" : `for tenant ${tenantId} could not be read`} at boot (the hourly job retries them): ${err instanceof Error ? err.name : "error"}`,
              ),
          ).then(async (armed) => {
            if (armed > 0)
              console.info(
                `[bank-feeds] ${armed.toString()} pending revocation(s) armed to retry when due`,
              );
            if (unconfirmedConsents.length === 0) return;
            const r = await service.restateUnconfirmedConsents(
              unconfirmedConsents,
              BANK_FEED_BOOT_CONSENT_RESTATEMENTS,
            );
            console.info(
              `[bank-feeds] ${unconfirmedConsents.length.toString()} connection(s) whose consent dates were never stated: ` +
                `${r.restated.toString()} restated by the provider, ${r.ended.toString()} ended, ` +
                `${r.failed.toString()} could not be read (still unconfirmed` +
                (r.failureCodes.length > 0 ? `: ${r.failureCodes.join(", ")}` : "") +
                ")" +
                (r.deferred > 0
                  ? `, ${r.deferred.toString()} left for their next sync or a person's check`
                  : "") +
                " (ADR-0664)",
            );
          });
          const deliveries = new PostgresBankFeedWebhookDeliveries(conn, schemaOpt); // ADR-0619
          return { wiring, store, service, accessFor, deliveries, revocationTimers };
        })()
      : null;
  // ── Bank feeds ── end
  // ── Outbound integrations (ADR-0567) ── begin
  // A scheduled report's webhook body is a copy of its rows; it is kept no longer than a stored
  // delivery (`--report-run-retention-days`), and never less than a slot row, so a retaken slot still
  // finds the event it queued (ADR-0637). `--report-webhook-retention-days` sets it on its own, for a
  // deployment that wants the bodies kept longer to debug a receiver (ADR-0647).
  const reportEventRetentionDays: Readonly<Record<string, number>> = options.reportSchedules
    ? {
        [DECLARED_REPORT_WEBHOOK_EVENT]:
          options.reportWebhookRetentionDays ??
          Math.max(options.reportRunRetentionDays, DECLARED_SLOT_MIN_KEEP_DAYS),
      }
    : {};
  // Record events are queued in the entity write's own transaction (ambient); the three user events
  // in the membership write's, through the hook the platform user stores below are given.
  const integrations = options.integrations
    ? buildIntegrations({
        conn,
        schemaOpt,
        ambient,
        env: process.env,
        drainMs: options.integrationsDrainMs,
        retentionDays: options.integrationsRetentionDays, // ADR-0574
        eventRetentionDays: reportEventRetentionDays, // ADR-0637
        allowLoopback: options.integrationsAllowLoopback,
        consoleUrl: options.consoleUrl,
        wrapSend: (send) => traceOutboundSender(serveTracing.tracing, send), // ADR-0603
        // A delivery continues the trace of the write that queued it (ADR-0632).
        originTrace: {
          current: () => serveTracing.tracing.currentTraceparent(),
          continue: (traceparent, fn) => serveTracing.tracing.continueTrace(traceparent, fn),
        },
      })
    : null;
  if (integrations !== null) {
    additionalWriteEffects.push(integrations.effect);
    console.info(
      formatIntegrations(
        options.integrationsDrainMs,
        options.adminRoles,
        options.integrationsAllowLoopback,
        options.consoleUrl,
        options.integrationsRetentionDays,
        reportEventRetentionDays,
      ),
    );
  }
  const userStoreOptions =
    integrations !== null
      ? { ...schemaOpt, onMembershipWritten: integrations.onMembershipWritten }
      : schemaOpt;
  // ── Outbound integrations ── end
  // ── An applicant's own emails (ADR-0571) ── begin
  // Recorded in the entity write's own transaction (ambient), and only where an email can go out: a
  // registered email sender and a running drain, ADR-0568's rule for every copy. Each company decides
  // with `recruiting.applicantEmails`, which the effect reads on the held transaction.
  const applicantEmailsReach: "mounted" | "no_store" | "no_email_sender" | "no_drain" =
    conn === undefined || ambient === undefined
      ? "no_store"
      : !senderWiring.registry.channels().includes("email")
        ? "no_email_sender"
        : options.notificationDrainMs === null
          ? "no_drain"
          : "mounted";
  let applicantNoticesMounted = false;
  if (
    options.careers &&
    applicantEmailsReach === "mounted" &&
    conn !== undefined &&
    ambient !== undefined
  ) {
    const heldAmbient = ambient;
    const applicantSettings = new PostgresSettingsStore(conn, options.schema ?? undefined);
    // Resolved per write, not here: the shared notification store is built further down, and reading
    // it now is a temporal-dead-zone throw. `conn` is defined, so the store is never null by then.
    const noticesNow = (): PostgresNotificationStore => {
      const store = automationNoticeStore();
      if (store === null) throw new Error("an applicant email needs the notification store");
      return store;
    };
    {
      additionalWriteEffects.push(
        applicantNoticeEffect({
          notices: {
            recordWithin: (tx, dispatch) => noticesNow().recordWithin(tx, dispatch),
            record: (dispatch) => noticesNow().record(dispatch),
          },
          settingsWithin: (tx, tenantId) => applicantSettings.getWithin(tx, tenantId),
          settings: (tenantId) => settingsStore.get(tenantId),
          currentTransaction: () => heldAmbient.current(),
          onRecorded: (tenantId, templateId) =>
            console.info(`[careers] tenant ${tenantId}: applicant email ${templateId} queued`),
        }),
      );
      applicantNoticesMounted = true;
    }
  }
  // ── An applicant's own emails ── end
  // ── A payslip ready (ADR-0606) ── begin
  // Recorded in the pay transition's own transaction, for each employee whose payroll profile names a
  // user. A link and a pay date only; the payslip page checks the reader again.
  let payslipNoticesMounted = false;
  if (conn !== undefined && ambient !== undefined) {
    const heldAmbient = ambient;
    const payslipNotices = (): PostgresNotificationStore => {
      const store = automationNoticeStore();
      if (store === null) throw new Error("a payslip notice needs the notification store");
      return store;
    };
    additionalWriteEffects.push(
      payslipNoticeEffect({
        notices: {
          recordWithin: (tx, dispatch) => payslipNotices().recordWithin(tx, dispatch),
          record: (dispatch) => payslipNotices().record(dispatch),
        },
        currentTransaction: () => heldAmbient.current(),
        onRecorded: (tenantId, count) =>
          console.info(
            `[payroll] tenant ${tenantId}: ${count.toString()} payslip notice(s) queued`,
          ),
      }),
    );
    payslipNoticesMounted = true;
  }
  // ── A payslip ready ── end
  const erpJobCoverageOptions = {
    segregationOfDuties: options.segregationOfDuties,
    fxRatesSources: options.fxRatesSources,
    einvoicing: einvoicing !== null,
    paymentGatewaySync: options.paymentGatewaySync, // ADR-0604
    shipmentTracking: options.shipmentTracking, // ADR-0604
    bankFeeds: bankFeeds !== null,
  };
  const erpJobs = erpJobCoverage(manifest, options.jobActorRoles, erpJobCoverageOptions);
  // Which jobs run is a per-company answer (ADR-0541): a company served an industry pack, or its own
  // design, declares jobs the deployment's manifest does not, and must get none its own manifest
  // does not declare. Coverage is decided per manifest and memoised on the manifest object — the
  // deployment's and the catalog's packs are each one object for the life of the process.
  const erpJobCoverageByManifest = new WeakMap<Manifest, ErpJobCoverage>([[manifest, erpJobs]]);
  const erpJobCoverageOf = (m: Manifest): ErpJobCoverage => {
    let c = erpJobCoverageByManifest.get(m);
    if (c === undefined) {
      c = erpJobCoverage(m, options.jobActorRoles, erpJobCoverageOptions);
      erpJobCoverageByManifest.set(m, c);
    }
    return c;
  };
  // The declaration each registered handler was registered under; set once the registry is built
  // (far below). Until then nothing is registered, so the per-company source serves nothing — the
  // fail-closed answer for a producer asked before the listener opens.
  let registeredJobDeclarations: ReadonlyMap<string, JobDeclaration> = new Map();
  // Every job id this binary knows (ADR-0548): the ids it implements or declines by name, plus every id
  // a shipped manifest declares — the deployment's own and each industry pack sold per company, added
  // once `servableJobs` is built below. A built-in pack's own declaration is not a job a design
  // invented: on a retail company it read `unknown_job` ("a new id in a design has nothing to run")
  // while the boot survey named the same job `handler_missing`, two accounts of one job in one process.
  // `not_handled` is the true per-company reason for such a job, and the boot line carries its remedy.
  const knownJobIds = new Set<string>(ERP_KNOWN_JOB_IDS);
  // The declarations of one manifest this binary runs for a company served it — what a design over
  // that manifest may redeclare, for the designer's prompt and its corrective check (ADR-0548).
  const runnableJobsOf = (m: Manifest): readonly JobDeclaration[] => {
    const handled = new Set(erpJobCoverageOf(m).handled);
    return Object.values(m.jobs ?? {}).filter((j) => handled.has(j.id) && j.deprecated !== true);
  };
  // What a design does to its company's jobs, judged as the job source will judge it once active
  // (ADR-0548): read by the per-tenant survey and by the design routes, so an operator and the
  // person activating the design are told one account of which of its jobs run.
  const designJobReportFor = (
    designed: Manifest,
    parent: Manifest,
    lapsed: boolean,
  ): DesignJobReport =>
    reportDesignJobs({
      manifest: designed,
      parent,
      deploymentManifest: manifest,
      lapsed,
      handledFor: (m) => new Set(erpJobCoverageOf(m).handled),
      registered: registeredJobDeclarations,
      knownJobIds,
      declinedFor: (m, jobId) =>
        erpJobCoverageOf(m).declined.find((d) => d.jobId === jobId)?.reason ?? null,
    });
  // Built once the serving resolver exists; the producers below read it through these closures, and
  // are asked only once the listener opens.
  let tenantJobs: TenantJobSource | null = null;
  const jobsRunningFor = (tenantId: string): Promise<readonly JobDeclaration[]> =>
    tenantJobs === null ? Promise.resolve([]) : tenantJobs.declarationsFor(tenantId);
  // The same list for the scheduler, with whether it is settled (ADR-0632): an answer standing in for a
  // failed read, or asked before the source exists, is not kept by the scheduler's next-fire memo.
  const scheduledJobsFor = async (tenantId: string): Promise<ScheduledJobsAnswer> => {
    if (tenantJobs === null) return { jobs: [], settled: false };
    const a = await tenantJobs.jobsFor(tenantId);
    return a.kind === "served"
      ? { jobs: a.jobs, settled: true }
      : { jobs: [], settled: !a.retryable };
  };
  if (options.emitEntityEvents && conn !== undefined) {
    const sink = new PostgresEntityEventSink(conn, jobsRunningFor, {
      ...schemaOpt,
      // In the write's own transaction (ADR-0652): a run exists iff the write committed, and no
      // second pooled connection is taken while the write holds one (ADR-0422).
      currentTransaction: () => ambient?.current(),
      originTraceparent: () => serveTracing.tracing.currentTraceparent(), // ADR-0640
      // The same omission as the scheduler's, one file over and with a worse consequence, because
      // this one is on the request path: `emit` swallows every failure by contract so that a
      // failed enqueue never fails the user's write, and with no `onError` the swallow was total.
      // Measured as a non-owner: `POST /v1/leads` answered **201**, the record landed, and no job
      // run was enqueued and nothing was logged — so an event-triggered job silently never fired,
      // which is indistinguishable from the pack declaring none. Since ADR-0652 an enqueue inside a
      // write is in that write's transaction, behind a savepoint, so a failure here rolls back only
      // the enqueue. Outside a write the enqueue still sets the row's own
      // tenant context now; the remedy this message used to name is withdrawn for the same reason
      // as the scheduler's one file over, and for the same reason it is not merely reworded.
      onError: (err) =>
        console.error(
          "[entity-events] enqueue failed — the enqueue runs under the event's own tenant" +
            " (inside a write, the write's transaction, whose tenant it checks first), so this" +
            " is not the RLS isolation policy refusing it; a 42501 here means the serving role" +
            " lacks INSERT on meta.job_runs (a GRANT, not ownership). The write itself went on.",
          err,
        ),
    });
    additionalWriteEffects.push(
      entityEventEffect({
        sink,
        ...(options.eventPrefix !== null ? { eventPrefix: options.eventPrefix } : {}),
      }),
    );
  }
  // On-demand job invocation: POST /v1/meta/jobs/invoke enqueues the caller tenant's userInvoked
  // jobs. Enabled by --enable-job-invoke over a pg store (needs the conn + the manifest's jobs).
  // Read per invocation: the handler registry is built below, after the gateway this route joins, and
  // a request arrives only once the listener opens (ADR-0469). An invocation none of whose jobs is
  // served is refused 409 before anything is enqueued.
  let servedJobIdsForInvoke: readonly string[] = [];
  // The tenant standing every system write consults first (ADR-0469). Built below, once the
  // tenant-status directory is known, so a job and a request read one directory and cannot disagree
  // about a tenant; until then it answers `unknown`, which refuses — nothing writes before the
  // listener opens and the workers start, so the arm is unreachable and fails closed if it is not.
  // The recruiting console's "copy apply link" (ADR-0564): the slug the public careers page names a
  // workspace by, and whether `--careers` serves that page at all. Passed to every compiled server.
  // The consent-withdrawal link (ADR-0570) is signed under the credential pepper, so it exists exactly
  // when `--credential-login` resolved one; with no pepper no link is given and none is verified.
  const withdrawalPepper = credentialAuth?.ok === true ? credentialAuth.material.pepper : null;
  const recruitingCareers: RecruitingCareersWiring | undefined =
    conn !== undefined
      ? {
          served: options.careers,
          resolveSlug: async (tenantId) =>
            (await new PostgresTenantStore(conn).getById(tenantId))?.slug ?? null,
          withdrawalToken:
            withdrawalPepper === null
              ? null
              : (tenantId, candidateId) =>
                  signConsentWithdrawalToken(withdrawalPepper, tenantId, candidateId),
        }
      : undefined;
  let systemWriteStandingReader: TenantStandingReader | null = null;
  const systemWriteStanding: TenantStandingReader = (tenantId) =>
    systemWriteStandingReader === null
      ? Promise.resolve({ kind: "unknown", reason: "the tenant standing reader is not built yet" })
      : systemWriteStandingReader(tenantId);
  const jobInvoker =
    options.enableJobInvoke && conn !== undefined
      ? new PostgresJobInvoker(
          conn,
          (tenantId) =>
            tenantJobs === null ? Promise.resolve([]) : tenantJobs.declaredFor(tenantId),
          {
            ...schemaOpt,
            originTraceparent: () => serveTracing.tracing.currentTraceparent(), // ADR-0640
            // Per company (ADR-0541): the jobs its own served manifest runs, within what this binary serves.
            servedJobIds: async (tenantId) => {
              const runs = new Set(
                tenantJobs === null ? [] : await tenantJobs.servedIdsFor(tenantId),
              );
              return servedJobIdsForInvoke.filter((id) => runs.has(id));
            },
            onError: (failure) =>
              console.error(
                `[jobs] invoke '${failure.action}' for tenant ${failure.tenantId} could not enqueue` +
                  ` run(s) ${failure.runIds.join(", ")}; answered 503 job_queue_unavailable. ${failure.remedy}`,
                failure.error,
              ),
          },
        )
      : undefined;
  // Per-action invoke roles: the operator's --job-invoke-action-role overrides, applied by the route.
  // A job's own declared `invokeRoles` are held per company by the invoker (ADR-0554), which reads the
  // declarations the caller's company is served — so a design narrowing who may start its job is
  // honoured for that company, where the deployment's manifest alone used to be read here at boot.
  const invokeActionRoles =
    jobInvoker !== undefined
      ? buildActionRoleMap(options.jobInvokeActionRoles)
      : new Map<string, ReadonlySet<string>>();
  // Marketplace admin: the /v1/admin/packs routes install/list/uninstall catalog packs per tenant via
  // the persistent install engine. Enabled by --pack-catalog over a pg store (needs the conn for the
  // installation store). Packs are verified against the --pack-publisher-key registry (the CLI refuses
  // a marketplace surface with none), and the tenant's facts are resolved per install from their
  // sources (ADR-0593): a fact this deployment does not know is `null`, which refuses a pack that
  // constrains it by name (`compatibility_fact_unknown`) and never admits it on a guess.
  const extraRouteList: ExtraGatewayRoute[] = [];
  // The dedicated-tenancy revisit (ADR-0601), built with the marketplace and started with the other
  // schedulers once the server is listening.
  let packTenancyRevisit: PackTenancyRevisit | null = null;
  let subjectErasureRetentionScheduler: SubjectErasureRetentionScheduler | null = null;
  // GET /v1/meta/billing — the company's modules, bands and AI use (ADR-0525).
  if (moduleBilling !== null) extraRouteList.push(moduleBilling.summaryRoute);
  const packPublishers = new PackPublisherRegistry(
    options.packPublisherKeys.map(parsePackPublisherSpec),
  );
  if (options.packCatalogFile !== null && conn !== undefined) {
    const catalog = loadPackCatalog(await readFile(options.packCatalogFile, "utf8"));
    const deploymentRegion = RegionSchema.safeParse(options.region);
    // The platform version is this build's, stamped from the root package.json (ADR-0601); the
    // flag overrides it, and the boot line below says which one decides.
    const tenantFacts = {
      platformVersion: options.marketplacePlatformVersion ?? OPERATE_SERVER_VERSION,
      deploymentRegion: deploymentRegion.success ? deploymentRegion.data : null,
    };
    const liveTenants = new PostgresTenantSource(conn, {
      ...schemaOpt,
      statuses: MARKETPLACE_LIVE_TENANT_STATUSES,
    });
    // Said whenever the marketplace mounts (ADR-0586): the install grant is `--pack-admin-role`,
    // and like the settings grant it had no boot line, so the first signal of who holds it was a 403.
    const packGrant = formatPackAdminGrant({
      packAdminRoles: options.packAdminRoles,
      manifestRoleNames,
    });
    if (packGrant.level === "warn") console.warn(packGrant.message);
    else console.info(packGrant.message);
    console.log(
      formatMarketplaceTenantFacts(
        {
          buildVersion: OPERATE_SERVER_VERSION,
          platformVersionOverride: options.marketplacePlatformVersion,
          deploymentRegion: tenantFacts.deploymentRegion,
          residencyConfigured: options.residencyFile !== null || options.residencyStore,
          moduleBilling: moduleBilling !== null,
          tenancy: options.marketplaceTenancy,
        },
        manifest.meta.compliancePacks ?? [],
      ),
    );
    console.log(`[marketplace] ${PACK_INSTALL_EFFECT.detail}`);
    const catalogFindings = surveyPackCatalog(catalog, packPublishers);
    console.log(formatPackCatalogSurvey(catalog.list().length, catalogFindings));
    for (const f of catalogFindings) {
      console.warn(
        `[marketplace] catalog ${f.packId}@${f.version} will be refused at install: ${f.refusal} — ${f.detail}`,
      );
    }
    extraRouteList.push(
      ...buildMarketplaceAdminRoutes({
        engine: new PersistentMarketplaceInstallEngine(
          new PostgresInstallationStore(conn, schemaOpt),
        ),
        store: new PostgresInstallationStore(conn, schemaOpt),
        catalog,
        publishers: packPublishers,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        adminRoles: new Set(options.packAdminRoles),
        // `residencyDirectory` is assigned further down this function and read here only per request,
        // after boot has finished, so the closure always sees the built directory.
        // `tenantServing` is built further down too and, like `residencyDirectory`, read only per
        // request: the compliance packs are the company's served manifest's, never the boot pack's,
        // so a company with an industry pack or its own design is checked against what it is served.
        tenantContext: buildMarketplaceTenantContext({
          ...tenantFacts,
          residency: () => residencyDirectory,
          servedManifest: (tenantId) => tenantServing.effectiveManifestFor(tenantId),
          // A paid company's tier is what the module catalog grants its ERP Core band (ADR-0601).
          entitlement:
            moduleBilling !== null
              ? {
                  resolve: (tenantId) => moduleBilling.snapshots.resolve(tenantId),
                  planTierForBand: (band) => moduleBilling.catalog.marketplacePlanTier(band),
                }
              : null,
          tenancy: options.marketplaceTenancy,
          liveTenantIds: () => liveTenants.activeTenantIds(),
        }),
      }),
    );
    // Installs admitted only because the deployment was dedicated are revisited when the tenant set
    // or the declared tenancy changes (ADR-0601): reported at boot and to the platform's
    // administrators, never uninstalled.
    const installationReader = new PostgresInstallationStore(conn, schemaOpt);
    const adminAudienceResolver = new PostgresRecipientResolver(conn, {
      ...schemaOpt,
      adminRoles: options.notificationAdminRoles,
    });
    packTenancyRevisit = new PackTenancyRevisit({
      catalog,
      tenancy: options.marketplaceTenancy,
      ...(options.marketplaceTenancyRevisitMs !== null
        ? { intervalMs: options.marketplaceTenancyRevisitMs }
        : {}),
      liveTenantIds: () => liveTenants.activeTenantIds(),
      installations: async (tenantId) => {
        const read = await installationReader.listForTenant(tenantId);
        if (read.unreadable.length > 0) {
          console.warn(
            `[marketplace] tenant ${tenantId}: ${read.unreadable.length.toString()} installation row(s) could not be read and were not revisited`,
          );
        }
        return read.records;
      },
      platformAdminAudiences: (tenantIds) =>
        findPlatformAdminAudiences(
          tenantIds,
          options.platformAdminRoles,
          async (tenantId, roleSlug) =>
            (
              await adminAudienceResolver.resolveAudience(tenantId, {
                kind: "role_in_tenant",
                tenantId,
                roleSlug,
              })
            ).length,
        ),
      // Read late: `automationNoticeStore` reaches the shared notification store, which is built below.
      notices: automationNoticeStore,
      onReport: (report) => {
        for (const { level, line } of formatPackTenancyRevisit(report)) {
          if (level === "warn") console.warn(line);
          else console.info(line);
        }
      },
      onError: (err) => console.error("[marketplace] dedicated-tenancy revisit failed", err),
    });
  }
  // Third-party authoring: the /v1/authoring/packs routes let an author submit a signed pack version and
  // a reviewer take it through security review → publish, persisting to meta.pack_versions. Enabled by
  // --marketplace-authoring over a pg store.
  if (options.marketplaceAuthoring && conn !== undefined) {
    extraRouteList.push(
      ...buildMarketplaceAuthoringRoutes({
        engine: buildPersistentPackSubmissionEngine(conn, { publishers: packPublishers }),
        store: new PostgresPackVersionStore(conn),
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        authorRoles: new Set(["pack_author"]),
        reviewerRoles: new Set(["marketplace_reviewer"]),
      }),
    );
  }
  // The tenant lifecycle trail. One store for every transition surface — the console, the
  // synchronous deletion, the asynchronous verify and reject — because they record one tenant's
  // history and a second instance would be a second schema resolution of the same table.
  //
  // Constructed unconditionally under `--store pg`, with **no flag**: a transition the deployment
  // already performs either leaves a record or does not, and making the record opt-in would be the
  // thing that made this table empty in every deployment for four phases. `meta.tenant_lifecycle_events`
  // was declared in Phase 1 and its own `PLATFORM_RECORD_TABLES` comment says why it matters —
  // without it nothing in the database distinguishes a tenant that was deleted from one that never
  // existed.
  const lifecycleEvents =
    conn !== undefined ? new PostgresLifecycleEventStore(conn, schemaOpt) : null;
  if (conn !== undefined) {
    // Not a refusal: ADR-0322's rule, that a surface which degrades rather than refusing has to say
    // so out loud. The trail degrades to *no record* rather than to a wrong one, so a boot line is
    // the proportionate response — and `cascades_with_tenant` is the verdict worth shouting, since
    // under it the record is destroyed by the very deletion it exists to witness.
    try {
      const trail = await probeLifecycleTrail(conn, options.schema ?? "meta");
      if (trail.verdict !== "durable") {
        console.warn(`[lifecycle] trail is not durable (${trail.verdict}): ${trail.detail}`);
      }
    } catch (err) {
      console.warn(
        `[lifecycle] trail probe failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // A compile-time census read at boot: an action with no producer is an outcome the trail can
    // never show, and saying which is the difference between a gap and a silence.
    const gaps = lifecycleTrailGaps();
    if (gaps.length > 0) {
      console.warn(`[lifecycle] actions with no producer: ${gaps.join(", ")}`);
    }
  }
  // A tenant's creation record, shared by the console's create route and an access-request
  // approval so the two cannot come to record one act differently. Filed in the new tenant's own
  // scope and in the INSERT's transaction, so the row and its record commit together. Its scope is
  // the tenant's because the tenant row exists by then (meta.tenants carries no RLS), and a
  // platform-scope entry would need a write elevation claimed inside a transaction about one
  // tenant. `auditEmitter` is assigned below and read only when a request arrives, by which point it
  // is set on every Postgres store — which both callers already require.
  //
  // `origin` is an approval's permanent terms evidence: `meta.audit_log` is retained past the
  // request row's sweep and past an Article 17 erasure, which is also why the contact address is
  // carried only as an HMAC under a pepper-derived key (an unkeyed digest would be confirmable).
  const recordTenantCreation = async (
    tx: PgConnection,
    event: TenantCreationEvent,
  ): Promise<void> => {
    if (auditEmitter === null) throw new Error("no audit emitter on this deployment");
    await setTenantContextWithin(tx, event.tenant.id);
    await auditEmitter.emitWithin(
      tx,
      auditEntry({
        id: randomUUID(),
        tenantId: event.tenant.id,
        occurredAt: event.at,
        operation: TENANT_CREATED_OPERATION,
        entity: "Tenant",
        entityId: event.tenant.id,
        actor: auditActor({ userId: event.principalId }),
        after: {
          slug: event.tenant.slug,
          name: event.tenant.name,
          status: event.tenant.status,
          tier: event.tenant.tier,
          region: event.tenant.region,
          schemaName: event.tenant.schemaName,
          ...(event.origin !== undefined ? { origin: event.origin } : {}),
        },
      }),
    );
  };
  // The starter chart of accounts (ADR-0465): the accounts a workspace needs before its first posting,
  // written through this deployment's own create handler as the `--job-actor-role` principal, so
  // each account meets the grants, validation, defaults and audit row a person's create does. The
  // gateway is resolved per tenant at call time for the job writer's reason — a tenant serving its own
  // activated manifest is written through its own gateway — and `resolveJobAccess` is declared below
  // and read only when an approval or the console asks, by which point it is initialised.
  //
  // One provisioning per tenant at a time in this process. On `--store pg` before `document-indexes`
  // has run, `account_code` is unique by declaration only, so an approval racing the console button
  // would each read no accounts and create twenty-one apiece; serialising them makes the second read
  // what the first wrote. Two replicas are not covered — that case needs the index, which the boot
  // line already names.
  const starterChartInFlight = new Map<string, Promise<unknown>>();
  const provisionStarterChart: StarterChartProvisioner = async (tenantId, by) => {
    const prior = starterChartInFlight.get(tenantId) ?? Promise.resolve();
    const run = prior.catch(() => undefined).then(() => provisionStarterChartNow(tenantId, by));
    starterChartInFlight.set(tenantId, run);
    try {
      return await run;
    } finally {
      if (starterChartInFlight.get(tenantId) === run) starterChartInFlight.delete(tenantId);
    }
  };
  const provisionStarterChartNow: StarterChartProvisioner = async (tenantId, by) => {
    const resolved = await resolveTenantServing(tenantId);
    if (resolved.kind === "unavailable") {
      const err = new Error(resolved.reason);
      err.name = "TenantGatewayUnavailable";
      throw err;
    }
    // The wiring of the manifest that serves this tenant, so the posting mode is decided by the
    // manifest the tenant's returns will be posted under (ADR-0467); only a new workspace may get it.
    return ensureStarterChart({
      access: resolved.access,
      tenantId,
      actor: {
        roles: options.jobActorRoles,
        origin: {
          kind: "provisioning",
          operation: "starter_chart",
          provisioningId: by.provisioningId,
        },
        standing: systemWriteStanding,
      },
      settings: settingsStore,
      updatedBy: by.principalId,
      taxRemittance: resolved.taxRemittance,
      requestRemittancePosting: by.newWorkspace,
    });
  };
  // Platform super-admin: the /v1/platform routes manage the meta.tenants registry (list/create/suspend/
  // archive/reactivate + stats) across all tenants, gated to the configured platform-admin role(s). Enabled
  // by --platform-admin over a pg store.
  if (options.platformAdmin && conn !== undefined) {
    // Whether the starter chart can be written at all, said before the first approval asks
    // (ADR-0480): a `--job-actor-role` this manifest does not grant LedgerAccount create refuses
    // every chart, and before this the operator learned it from the first approval's report.
    const starterChartActor = formatStarterChartActorCapability(
      starterChartActorCapability(manifest, options.jobActorRoles),
    );
    if (starterChartActor.level === "warn") console.warn(starterChartActor.line);
    else console.log(starterChartActor.line);
    extraRouteList.push(
      ...buildPlatformAdminRoutes({
        store: new PostgresTenantStore(conn),
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        adminRoles: new Set(options.platformAdminRoles),
        ...(lifecycleEvents !== null ? { lifecycleEvents } : {}),
        onLifecycleError: (err, action) =>
          console.error(`[lifecycle] console ${action} not recorded`, err),
        recordCreation: recordTenantCreation,
        // tenant.suspended / tenant.updated queued in the transition's own transaction (ADR-0574).
        ...(integrations !== null ? { onStatusChanged: integrations.onTenantStatusChanged } : {}),
      }),
      ...buildStarterChartRoutes({
        tenants: new PostgresTenantStore(conn),
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        adminRoles: new Set(options.platformAdminRoles),
        provision: provisionStarterChart,
        actingRoles: options.jobActorRoles,
        newProvisioningId: () => randomUUID(),
        // Filed in the tenant's own scope, beside its creation record, and before any account is
        // written; the accounts' own audit rows carry the same provisioning id in their reason.
        record: async (event): Promise<void> => {
          if (auditEmitter === null) throw new Error("no audit emitter on this deployment");
          await auditEmitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: event.at,
              operation: STARTER_CHART_PROVISIONED_OPERATION,
              entity: "Tenant",
              entityId: event.tenantId,
              actor: auditActor({ userId: event.principalId }),
              after: {
                provisioningId: event.provisioningId,
                roles: event.roles,
                actingRoles: event.actingRoles,
                chartVersion: event.chartVersion,
              },
            }),
          );
        },
      }),
    );
  }
  // The proposal store backs both the AI routes and the review queue's activation diff, so it is
  // built before either. A review-only deployment still needs it to resolve a tenant's live manifest.
  let manifestStore: PostgresTenantManifestStore | null = null;
  let gatewayCache: TenantGatewayCache | null = null;
  let manifestPoller: ManifestActivationPoller | null = null;
  let tenantStoreRegistry: TenantColumnStoreRegistry | null = null;
  let notificationStore: PostgresNotificationStore | null = null;
  let digestReadStore: PostgresDigestStore | null = null;
  let templateStore: PostgresTemplateStore | null = null;
  let recipientResolver: PostgresRecipientResolver | null = null;
  let auditEmitter: PostgresAuditEmitter | null = null;
  // The audit chain's producer is built here, ahead of its per-request observer, because the
  // audit-log emitter anchors into the SAME chain and needs it at wiring time. Both paths
  // appending to one chain per tenant is the point: a single tamper-evident trail, not two.
  let auditConfig: AuditChainConfig | null = null;
  let chainTrust: PinnedChainKeys | null = null;
  let auditChainProducer: ReturnType<typeof auditChainStore> | null = null;
  // The keypair is resolved from the environment and the file **together** (ADR-0406), so the
  // resolution runs whether or not `--audit-chain-config` was passed — `AUDIT_CHAIN_SIGNING_KEY`
  // alone turns the chain on, which is what lets the shipped compose anchor with one `environment:`
  // line. A refusal **throws**: there is no degraded-but-coherent chain, every audited row would be
  // written unanchored under a configuration that asked for anchoring, and `ed25519ChainSigner`
  // already exits on an inconsistent pair one layer in.
  const auditChainResolution = resolveAuditChain({
    env: process.env,
    file:
      options.auditChainConfig !== null ? await loadAuditChainFile(options.auditChainConfig) : null,
  });
  // The refusal sentence and the boot line are **one string**, so the two cannot disagree about why
  // a deployment was refused — `formatPhiStorageDecision`'s idiom (ADR-0338) and
  // `abac-obligations.ts`' stated reason, one surface across.
  if (auditChainResolution.kind === "refused")
    throw new Error(formatAuditChain(auditChainResolution));
  if (
    auditChainResolution.kind === "resolved" &&
    KEY_SOURCE_EXPOSES_A_LAYER[auditChainResolution.material.source]
  ) {
    console.warn(`[audit-chain] ${formatAuditChain(auditChainResolution)}`);
  } else {
    console.info(`[audit-chain] ${formatAuditChain(auditChainResolution)}`);
  }
  if (auditChainResolution.kind === "resolved") {
    if (conn === undefined) {
      // Resolved and unbuildable: the key is good and there is no chain to put an entry in. Said
      // rather than left to inference, because the line above reads as "enabled" and an operator on
      // `--store memory` would otherwise believe the trail is anchored (ADR-0322's rule — a surface
      // that degrades rather than refusing has to say so out loud).
      console.warn(
        "[audit-chain] no Postgres store, so nothing is anchored — the chain is a Postgres table;" +
          " pass --store pg or --store pg-columns",
      );
    } else {
      auditConfig = auditChainResolution.material.config;
      auditChainProducer = auditChainStore(conn, auditConfig);
      // The keys both chain passes accept an entry or a checkpoint from (H-18): this key's public
      // half plus any declared, and never the registry. A malformed declared key throws here.
      const trust = chainTrustFromEnv(process.env, auditConfig.publicKeyBase64);
      chainTrust = new PinnedChainKeys(trust.keys);
      console.info(`[audit-chain] ${formatChainTrust(trust)}`);
    }
  }
  // Built for every Postgres deployment, gated on nothing else (ADR-0327 — see
  // `auditEmitterAvailable` for the three defects the old flag list caused).
  if (conn !== undefined) {
    auditEmitter = new PostgresAuditEmitter(conn, {
      ...schemaOpt,
      // No chain configured ⇒ rows are written unanchored. Verification reports them as
      // unproven rather than pretending they are intact (ADR-0286).
      ...(auditChainProducer !== null ? { chain: auditChainProducer } : {}),
    });
  }
  // Every entity write leaves a `meta.audit_log` row in its own transaction (C-05). Gated on the
  // same condition as the emitter — a connection — and said at boot either way, because on
  // `--store memory` there is no audit table and "writes are audited" must not be inferred there.
  let entityAudit: EntityAuditRecorder | null = null;
  if (auditEmitter !== null && ambient !== undefined) {
    entityAudit = buildEntityAuditRecorder({
      sink: auditEmitter,
      currentTransaction: () => ambient.current(),
      onRefused: (event, reason) =>
        console.error(
          `[audit] ${event.operationId} on ${event.entity}${event.recordId === null ? "" : ` ${event.recordId}`}` +
            ` (tenant ${event.tenantId}) could not be recorded: ${reason} — ` +
            (event.inTransaction
              ? "the write was rolled back"
              : "the write stands without its record"),
        ),
    });
    console.info(
      `[audit] entity writes: recorded in each write's own transaction, before/after with` +
        ` sensitive values withheld; ${auditEmitter.anchors() ? "anchored into the tenant's chain" : "unanchored (no audit chain key)"};` +
        ` an unrecordable write is refused with 503. Unclassified values are copied in the clear, and` +
        ` meta.audit_log is retained by the Article 17 erasure, so they outlive a tenant deletion`,
    );
  } else {
    console.warn(
      "[audit] entity writes: NOT recorded — no Postgres store, so there is no audit table;" +
        " pass --store pg or --store pg-columns",
    );
  }
  // Said either way. Off is a decision a single-user tenant needs, and on changes what an approval
  // means for every record already in the database — none of which carries a recorded creator.
  // Said here, after the trail is built, because whether a deleted or moved line counts against its
  // approver is read from that trail and the line has to say which.
  console.info(
    formatSegregationOfDuties(manifest, options.segregationOfDuties, entityAudit !== null),
  );
  // The GDPR Article 15/20 export (ADR-0488). `cli.ts` refuses the role without a Postgres store and
  // without `--credential-login`, so reaching a grant here means the emitter and the pepper exist;
  // the two conditions are re-read rather than asserted because a refusal elsewhere must not turn
  // into a mounted route that 503s on every export.
  let subjectAccess: SubjectAccessOptions | undefined;
  // Reading a supplier bill into a proposed Bill (ADR-0498). Assigned inside the `--ai-design` block,
  // where the one guarded model call is built, and passed at both gateway sites below.
  let billExtraction: BillExtractionOptions | undefined;
  // The request store (ADR-0595), built with the export so both read one grant and one pepper; the
  // deadline sweep below reads it too.
  let subjectAccessRequests: PostgresSubjectAccessRequestStore | null = null;
  // Where an erasure schedules the deletion of a record it kept under an obligation (ADR-0621); the
  // sweep that makes those deletions reads it too.
  let subjectErasureRetentions: PostgresSubjectErasureRetentionStore | null = null;
  let subjectErasureRetentionPeriods: PostgresSubjectErasureRetentionPeriodStore | null = null;
  if (
    options.subjectAccessRoles.length > 0 &&
    auditEmitter !== null &&
    credentialAuth?.ok === true
  ) {
    const emitter = auditEmitter;
    // The Article 12(3) notice of an extension is recorded on the extension's own transaction
    // (ADR-0600), in the tenant's language read on that same transaction — a settings read on another
    // pooled connection while this one holds the row is ADR-0422's deadlock.
    // Only where an email can go out (a registered email sender and a running drain, ADR-0568's rule):
    // otherwise no notice is recorded and the extension's 200 says so, rather than a queued claim no
    // drain will ever deliver.
    const extensionNoticesReach =
      conn !== undefined &&
      senderWiring.registry.channels().includes("email") &&
      options.notificationDrainMs !== null;
    subjectAccessRequests =
      conn !== undefined
        ? new PostgresSubjectAccessRequestStore(conn, {
            ...schemaOpt,
            ...(extensionNoticesReach
              ? {
                  extensionNotice: async (
                    tx: PgConnection,
                    notice: { tenantId: string; requestId: string; queuedAt: string },
                  ) => {
                    const store = automationNoticeStore();
                    if (store === null)
                      throw new Error("an extension notice needs the notification store");
                    const settings = await new PostgresSettingsStore(
                      conn,
                      options.schema ?? undefined,
                    ).getWithin(tx, notice.tenantId);
                    return store.recordWithin(
                      tx,
                      buildExtensionNoticeDispatch({
                        tenantId: notice.tenantId,
                        requestId: notice.requestId,
                        locale: noticeLanguageOf(settings.defaults?.locale) ?? "en",
                        queuedAt: notice.queuedAt,
                      }),
                    );
                  },
                }
              : {}),
          })
        : null;
    subjectAccess = buildSubjectAccessOptions({
      roles: options.subjectAccessRoles,
      ceiling: options.subjectAccessCeiling,
      pepper: credentialAuth.material.pepper,
      emit: (entry) => emitter.emit(entry),
      ...(subjectAccessRequests !== null
        ? {
            requests: {
              store: subjectAccessRequests,
              warningDays: DEFAULT_DEADLINE_WARNING_DAYS,
              // The controller's calendar (ADR-0600). A settings read that fails is counted in UTC and
              // said on the answer, never a refused request.
              timeZoneFor: async (tenantId) =>
                (await settingsStore.get(tenantId)).defaults?.timezone ?? null,
              queuesExtensionNotices: subjectAccessRequests.queuesExtensionNotices,
              // A person's erasure (ADR-0615): the proof is a tombstone anchored in the tenant's chain,
              // so without a chain key there is nothing to sign it with and the right is refused.
              ...(options.subjectErasure &&
              auditChainProducer !== null &&
              conn !== undefined &&
              ambient !== undefined
                ? {
                    erasure: {
                      ...buildSubjectErasureWiring({
                        tombstones: new PostgresTombstoneStore(conn, auditChainProducer, schemaOpt),
                        requests: subjectAccessRequests,
                        retentions: (subjectErasureRetentions =
                          new PostgresSubjectErasureRetentionStore(conn, schemaOpt)),
                        currentTransaction: () => ambient.current(),
                      }),
                      // The schedule the erasure keeps, and the company's own periods (ADR-0629).
                      schedule: buildScheduleSource({
                        store: subjectErasureRetentions,
                        emit: (entry) => emitter.emit(entry),
                      }),
                      retentionPeriods: buildRetentionPeriodSource({
                        store: (subjectErasureRetentionPeriods =
                          new PostgresSubjectErasureRetentionPeriodStore(conn, schemaOpt)),
                        emit: (entry) => emitter.emit(entry),
                      }),
                    },
                  }
                : {}),
            },
          }
        : {}),
      // An applicant's emails and the discussions of the subject's own records (ADR-0573).
      ...(conn !== undefined
        ? {
            supplements: buildSubjectAccessSupplements({
              reads: new PostgresSubjectAccessSupplementReads(conn, schemaOpt),
              chat: options.teamChat,
              render: {
                companyName: async (tenantId) => {
                  const settings = await settingsStore.get(tenantId);
                  return senderIdentityFrom({
                    emailFromName: settings.notifications?.emailFromName ?? null,
                    companyName: settings.company?.name ?? null,
                    tenantName:
                      (await new PostgresTenantStore(conn, schemaOpt).getById(tenantId))?.name ??
                      null,
                  }).fromName;
                },
                timeZone: async (tenantId) =>
                  (await settingsStore.get(tenantId)).defaults?.timezone ?? null,
              },
            }),
          }
        : {}),
    });
    console.info(
      `[subject-access] POST /v1/meta/subject-access/export for roles: ${options.subjectAccessRoles.join(", ")};` +
        ` ${dataSubjectIdentifiers(manifest).length.toString()} dataSubject identifier(s) in this manifest;` +
        ` reads at most ${subjectAccess.ceiling.toString()} rows and says so past it; each export is recorded` +
        ` in meta.audit_log first, the identifier as a keyed digest`,
    );
    console.info(
      subjectAccessRequests !== null
        ? "[subject-access] requests: /v1/meta/subject-access/requests — submit, verify (by another person)," +
            " fulfil with the export, reject with a reason, extend once before the deadline; the deadline is one" +
            " calendar month from the receipt day in the tenant's defaults.timezone (UTC when unset, Art. 12(3)), and" +
            ` requests within ${DEFAULT_DEADLINE_WARNING_DAYS.toString()} days of it or past it are logged hourly and` +
            " told to the subject-access role holders once per standing; an extension emails the requester's" +
            " contact address the Article 12(3) notice when one is on file, and a read-only (suspended, archived," +
            " pending-deletion) company can still answer its requests"
        : "[subject-access] requests NOT mounted: the request lifecycle needs a Postgres connection",
    );
    if (options.subjectErasure) {
      console.info(
        subjectAccessRequests !== null && auditChainProducer !== null
          ? '[subject-access] erasure: a request may be right "erasure" (GDPR Art. 17) — the verifier plans it' +
              " (POST .../{id}/erasure-plan) and executes the reviewed plan (POST .../{id}/erase); each record" +
              " is deleted, anonymised or retained as its entity declares, in one transaction, and the proof is a" +
              " data_subject_erasure tombstone anchored in the tenant's audit chain; a record retained under an" +
              " obligation with a period is scheduled for deletion when it ends (plus a year) and deleted then by" +
              ` the entity's own delete as ${options.jobActorRoles.join(", ")}, checked every` +
              ` ${String((options.subjectErasureRetentionSweepMs ?? DEFAULT_SUBJECT_ERASURE_RETENTION_SWEEP_MS) / 1000)}s` +
              " by whichever replica claims each row first; a pharmacovigilance record is put in front of the" +
              " pharmacovigilance officers and administrators for review instead, every year unless the company" +
              " sets another interval (PUT .../retention-periods/{obligation}/review-interval); a company may" +
              " lengthen a period (PUT .../retention-periods/{obligation}, optionally moving what is already" +
              " scheduled later) and the schedule is listed at GET .../erasure-schedule, where a person retries a" +
              " failed row or closes it with a reason"
          : "[subject-access] erasure NOT served: it needs the request store (a Postgres connection) and an" +
              " audit chain key (AUDIT_CHAIN_SIGNING_KEY) to anchor the proof; an erasure request is refused" +
              " subject_erasure_not_served",
      );
    }
  } else if (options.subjectAccessRoles.length > 0) {
    console.warn(
      "[subject-access] NOT mounted: the export needs an audit emitter and --credential-login's pepper",
    );
  } else {
    console.info(
      "[subject-access] GDPR Article 15/20 export not mounted (no --subject-access-role); a subject" +
        " access request is answered by hand",
    );
  }
  /**
   * The emitter, for a surface that has already established it has a connection.
   *
   * Non-null for every Postgres deployment now that nothing gates it, but that is an invariant of
   * this function rather than something the type system can see across the `conn === undefined`
   * branch above. Named once so the surfaces below do not each carry a null-check that cannot fire
   * — which is what the old flag list turned into four pieces of dead code with three misleading
   * messages. The throw is a boot-time programming error, not a runtime condition.
   */
  const requireEmitter = (surface: string): PostgresAuditEmitter => {
    if (auditEmitter === null) {
      throw new Error(
        `${surface} asked for the audit emitter, which every Postgres deployment has; this is a wiring bug`,
      );
    }
    return auditEmitter;
  };
  /**
   * What this deployment holds, declared once (ADR-0328).
   *
   * Loaded here rather than defaulted, and **required** by every path that signs a tombstone: the
   * field it replaced was read from the request body with `[]` as its default, so a remote caller
   * chose how much of the deployment the Article 17 proof covered. Every possible default is wrong —
   * `absent` signs a proof that is silent about a place the tenant's data may still be, which is the
   * defect ADR-0317 exists for, and `erases` refuses every deletion until the operator declares.
   * Refusing to mount is the loud failure, and the loud failure is the right one for a proof.
   */
  let deletionCapabilities: DeletionCapabilities | null = null;
  // Two sources, mutually exclusive at parse (`cli.ts` refuses both), and **one parse** — the
  // inline declaration goes through the same `DeletionCapabilitiesSchema` as the file, so the two
  // routes cannot produce a declaration a consumer could tell apart and the schema's own
  // `superRefine` (which refuses `tenant_schema: "absent"` and `shared_tables: "absent"`, the two
  // subsystems this pipeline performs) covers both. `cli.ts` has already checked each key against
  // `DELETION_SUBSYSTEMS`, each value against `SUBSYSTEM_DISPOSITIONS` and the set for
  // completeness, so what reaches here is well-shaped and what the schema adds is the
  // cross-subsystem rule.
  const capabilitiesSource: unknown =
    options.deletionCapabilityDeclarations ??
    (options.deletionCapabilities !== null
      ? await readFlagJsonFile("--deletion-capabilities", options.deletionCapabilities)
      : null);
  if (capabilitiesSource !== null) {
    deletionCapabilities = DeletionCapabilitiesSchema.parse(capabilitiesSource);
    // What the declaration *means*, said once at boot — because until now nothing read it. The three
    // readers (`requiredSubsystemsFor`, `absentSubsystemsFor`, `unerasedSubsystemsFor`) had zero
    // callers anywhere outside `assembleTombstone`, so an operator's only route to discovering what
    // they had declared was a deletion refusing, or a signed proof that said something they had not
    // meant. A vocabulary with no surface is this run's most-found shape, and adding a fourth
    // disposition without one would have reproduced it in the increment that names it.
    //
    // It reports and never refuses, and the reason is the whole point of the fourth disposition:
    // nothing here can tell a *true* `absent` from a false one. Whether this deployment takes
    // backups is a fact about the deployment that no code in this process can observe — which is
    // precisely why the operator has to declare it, and why refusing one of the four values would
    // refuse a deployment for which it is correct.
    const required = requiredSubsystemsFor(deletionCapabilities);
    const unerased = unerasedSubsystemsFor(deletionCapabilities);
    const absent = absentSubsystemsFor(deletionCapabilities);
    const phrase = (label: string, names: readonly string[]): string =>
      `${names.length.toString()} ${label}${names.length === 0 ? "" : ` (${names.join(", ")})`}`;
    console.info(
      `[deletion] capabilities: ${phrase("must attest", required)}, ` +
        `${phrase("held and not erased", unerased)}, ${phrase("declared absent", absent)}`,
    );
    // The one sentence that is actionable, and it is aimed at the value a real deployment is most
    // likely to have got wrong. `absent` on `backups` is a signed assertion that this deployment
    // holds no backup of the tenant's data; for essentially every production install that is false,
    // and before `present_not_erased` existed it was the only value that let a deletion run at all.
    // Named rather than refused, because a deployment that genuinely keeps no backup is entitled to
    // declare it — and `backups` specifically rather than a loop over the absent list, because the
    // other three are subsystems this binary does not implement, so `absent` is honest for them
    // (ADR-0351's reason a count of zero can be the claim).
    if (deletionCapabilities.backups === "absent") {
      console.warn(
        "[deletion] capabilities: backups=absent signs an Article 17 proof asserting this " +
          "deployment holds no backup of the tenant's data. A deployment that does take backups " +
          "should declare backups=present_not_erased, which leaves the attester requirement " +
          "without claiming the subsystem is not there.",
      );
    }
  }
  // ADR-0487. Object storage, from the environment (credentials never on argv, ADR-0301), and what
  // it serves: the `/v1/files` routes under `--file-routes`, and — whenever a bucket is configured,
  // whether or not the routes are mounted — the Article 17 erasure of each tenant's prefix. A
  // partial configuration refuses the boot by name rather than booting a store that fails on use.
  const objectStorageEnv = resolveObjectStorageEnv(process.env);
  if (objectStorageEnv.kind === "refused") {
    console.error(formatObjectStorage(objectStorageEnv, options.fileRoutes));
    throw new Error(`object storage cannot be served: ${objectStorageEnv.reason}`);
  }
  if (options.fileRoutes && objectStorageEnv.kind !== "configured") {
    throw new Error(
      "--file-routes needs object storage: set OBJECT_STORAGE_ENDPOINT, OBJECT_STORAGE_REGION," +
        " OBJECT_STORAGE_BUCKET, OBJECT_STORAGE_ACCESS_KEY_ID and OBJECT_STORAGE_SECRET_ACCESS_KEY",
    );
  }
  let fileService: ObjectFileService | null = null;
  let objectStorageEraser: ObjectStorageEraser | null = null;
  // A declared report's `r2` delivery writes to this store under the company's prefix (ADR-0628).
  let declaredReportStorage: DeclaredStoragePort | null = null;
  if (objectStorageEnv.kind === "configured" && conn !== undefined) {
    const objectStore = new S3ObjectStore(objectStorageEnv.config, globalS3Fetch);
    // Earlier buckets reach the same endpoint with the same key, so the sweep deletes an expired
    // report object where it was written rather than stranding it (ADR-0647).
    const previousObjectStores = objectStorageEnv.previousBuckets.map(
      (bucket) => new S3ObjectStore({ ...objectStorageEnv.config, bucket }, globalS3Fetch),
    );
    declaredReportStorage = declaredStoragePort(objectStore, objectStorageEnv.keyPrefix, {
      previousBuckets: previousObjectStores,
      previousKeyPrefixes: objectStorageEnv.previousKeyPrefixes,
    });
    const fileStore = new PostgresFileStore(conn, {
      ...schemaOpt,
      onUnreadable: (row) =>
        console.error(
          `[files] meta.files row unreadable (${row.identity ?? "id unreadable"}): ${row.detail}`,
        ),
    });
    // The Article 17 erasure empties the tenant's prefix in every bucket and key prefix the deployment
    // declares, not only the configured one (ADR-0663).
    objectStorageEraser = buildObjectStorageEraser({
      store: fileStore,
      objects: objectStore,
      keyPrefix: objectStorageEnv.keyPrefix,
      previousBuckets: previousObjectStores,
      previousKeyPrefixes: objectStorageEnv.previousKeyPrefixes,
    });
    if (options.fileRoutes) {
      const emitter = requireEmitter("--file-routes");
      fileService = new ObjectFileService({
        store: fileStore,
        objects: objectStore,
        keyPrefix: objectStorageEnv.keyPrefix,
        region: objectStorageEnv.config.region,
        limits: {
          maxBytes: options.fileMaxBytes ?? DEFAULT_FILE_MAX_BYTES,
          contentTypes: new Set(
            options.fileContentTypes.length > 0
              ? options.fileContentTypes
              : DEFAULT_FILE_CONTENT_TYPES,
          ),
        },
        urlTtlSeconds: options.fileUrlTtlSeconds ?? DEFAULT_FILE_URL_TTL_SECONDS,
        // Recorded before each act and refused when unrecordable (ADR-0313): an issued URL is a
        // capability that leaves the platform, so its record is the only trace it will ever have.
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: event.at,
              operation: event.operation,
              entity: "File",
              entityId: event.fileId,
              actor: auditActor({ userId: event.actor.userId }),
              after: {
                roles: event.actor.roles,
                requestId: event.actor.requestId,
                ...event.detail,
              },
            }),
          );
        },
      });
    }
  }
  console.info(formatObjectStorage(objectStorageEnv, fileService !== null));
  if (fileService !== null) {
    console.info(
      `[files] uploads up to ${fileService.limits.maxBytes.toString()} bytes of` +
        ` ${[...fileService.limits.contentTypes].sort().join(", ")}; presigned URLs live` +
        ` ${(options.fileUrlTtlSeconds ?? DEFAULT_FILE_URL_TTL_SECONDS).toString()}s`,
    );
  }
  if (deletionCapabilities !== null) {
    // The declaration and the deployment have to agree about object storage, and the two ways they
    // can disagree fail in opposite directions. Configured and declared self-exempting: every
    // deletion would sign a proof silent about a bucket the pipeline empties anyway, so the boot is
    // refused. Declared `erases` with no bucket: every deletion refuses before it starts
    // (`declared_subsystem_unattested`), which is loud already, so it is said here and not refused.
    const disposition = deletionCapabilities.object_storage;
    if (
      objectStorageEraser !== null &&
      (disposition === "absent" || disposition === "present_not_erased")
    ) {
      throw new Error(
        `--deletion-capabilities declares object_storage=${disposition} while object storage is` +
          " configured, and every deletion erases the tenant's objects; declare object_storage=erases",
      );
    }
    if (objectStorageEraser === null && disposition === "erases") {
      console.warn(
        "[deletion] capabilities: object_storage=erases but no object storage is configured, so every" +
          " deletion is refused declared_subsystem_unattested; configure OBJECT_STORAGE_* or declare" +
          " object_storage as it really is",
      );
    }
  }
  // ADR-0352. Whether this database admits the values the catalog declares — every catalogued CHECK
  // rather than the one column ADR-0351 probed, which was never special.
  //
  // It runs **unconditionally under a Postgres store** rather than behind a flag: ADR-0330 means
  // every enum value the catalog has ever added is refused `23514` on an existing deployment until
  // an operator runs an `ALTER` by hand, and that is a fact about the deployment whether or not any
  // surface is mounted to meet it. A flag would let a deployment turn the census off and still be
  // refused at the first write.
  //
  // It **reports and never refuses**, which is the departure from ADR-0351's probe and the reason
  // that probe is gone rather than kept: the survey cannot know which values a surface emits, so
  // refusing for a column nothing writes would refuse a deployment that works (ADR-0334's reason
  // `--tenant-status-gate` is opt-in). A surface that knows its own write is load-bearing names its
  // column through `admissionBlocks`, next to the code that needs it, which is the derived condition
  // a hand-maintained list of fatal columns would be.
  // Resolved **once**, and the way `PostgresTombstoneStore` resolves it (`opts.schema ?? "meta"`),
  // so the survey cannot ask about a different relation from the one a store's `INSERT` will name.
  // A second spelling of a default is this repo's recurring defect, and here the two would disagree
  // silently — which is why this sits outside both blocks that want it.
  const metaSchema = options.schema ?? "meta";
  let admission: CheckAdmissionSurvey | null = null;
  if (conn !== undefined) {
    try {
      admission = await surveyCheckAdmission(conn, { schema: metaSchema, tables: META_TABLES });
      const line = `[catalog] ${formatCheckAdmissionSurvey(admission)}`;
      if (admission.refusing.length > 0 || !admission.complete) console.warn(line);
      else console.info(line);
    } catch (err) {
      // Swallowed, for `censusBootSchemaTables`' reason: a failed read establishes nothing, and the
      // thing this survey exists to replace was a write failing at request time — which still
      // fails, loudly, if the census could not run.
      console.warn(
        `[catalog] catalog admission: unreadable — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // ADR-0351's refusal, re-expressed over the general survey. The deletion pipeline writes
  // `proof_version` on every Article 17 erasure and the refusal lands *inside* its transaction,
  // after the tenant's data is gone — so this is the one column whose refusal is known fatal, and it
  // names itself here rather than the survey carrying a list.
  if (deletionCapabilities !== null && admission !== null) {
    const blocking = admissionBlocks(admission, [
      { table: `${metaSchema}.tenant_tombstones`, column: "proof_version" },
    ]);
    for (const finding of blocking) {
      const remedy = `\n${admissionRemedy(metaSchema, finding)}`;
      // Refused rather than mounted-loudly, which is where this departs from
      // `decision-schema-probe.ts`: that probe guards a *projection* of an enforcement that happens
      // either way, and here there is no degraded behaviour to protect. A deletion that cannot store
      // its proof does not happen, so the only question is whether the operator learns it now or
      // from a request stranded under an Article 12(3) deadline.
      throw new Error(
        `[deletion] ${finding.detail} — the Article 17 pipeline writes this column inside the` +
          ` transaction that erases the tenant, so the refusal lands after the data is gone${remedy}`,
      );
    }
  }
  // ADR-0363's half of P0.5. `meta.tenants.status` gained `pending_deletion` in ADR-0334, and until
  // this increment a populated deployment could not store it — so the verify route's `UPDATE` was
  // refused `23514`, `moveTenant` caught it, and the 202 carried `tenantReadOnly: false` while the
  // tenant went on writing into data the runner was about to destroy.
  //
  // **Value-granular and not column-granular**, through `admissionBlocksValues`: two surfaces write
  // this column and they write different values. `--deletion-request-routes` writes
  // `pending_deletion`, which the old four-value CHECK refuses, while `--tenant-deletion-routes`
  // writes `deleted`, which it admits — so naming the column would refuse the synchronous route for
  // a value it can store, which is a refusal an operator cannot act on for the surface in front of
  // them.
  //
  // **Refused only when the gate is also on, reported otherwise**, and the split is the measurement
  // rather than caution: `--tenant-status-gate` is what *reads* this column on the request path, and
  // without it `pending_deletion` is enforced by nothing — so the failed `UPDATE` costs a stale
  // status column, a `console.error` and an honest `tenantReadOnly: false`, with the trail recording
  // nothing rather than lying (`recordLifecycle` answers `false` on `fromState === null`). With the
  // gate on it costs the one thing the state exists for. Refusing breaks nothing that worked in
  // either case — the read-only window has never held on an un-upgraded deployment — but a refusal
  // for a column nothing reads would refuse a deployment whose behaviour is unchanged by it.
  const pendingDeletionBlocking =
    admission === null
      ? []
      : admissionBlocksValues(admission, [
          { table: `${metaSchema}.tenants`, column: "status", value: "pending_deletion" },
        ]);
  const pendingDeletionEffect = decidePendingDeletionAdmission({
    deletionRequestRoutes: options.deletionRequestRoutes === true,
    tenantStatusGate: options.tenantStatusGate === true,
    blocking: pendingDeletionBlocking,
  });
  for (const finding of pendingDeletionEffect === "silent" ? [] : pendingDeletionBlocking) {
    const line =
      `[deletion-request] ${pendingDeletionAdmissionMessage(pendingDeletionEffect, finding)}` +
      `\n${admissionRemedy(metaSchema, finding)}`;
    if (!PENDING_DELETION_ADMISSION_MAY_SERVE[pendingDeletionEffect]) throw new Error(line);
    console.warn(line);
  }
  // `--read-state-routes` is in this list because it needs the notice source and the recipient
  // resolver, and nothing else here. Left out, it mounted nothing and warned that it "requires a
  // Postgres store" on a server started with `--store pg` — a refusal naming the wrong cause, which
  // is the one thing worse than no refusal. Found by booting the real binary.
  if (
    (options.aiDesign ||
      options.perTenantManifests ||
      options.designReview ||
      options.readStateRoutes) &&
    conn !== undefined
  ) {
    // manifest.proposed / manifest.applied queued in the design's own transaction (ADR-0574).
    manifestStore = new PostgresTenantManifestStore(
      conn,
      integrations !== null ? { ...schemaOpt, ...integrations.manifestHooks } : schemaOpt,
    );
    notificationStore = new PostgresNotificationStore(conn, { ...schemaOpt, copies: noticeCopies });
    digestReadStore = new PostgresDigestStore(conn, schemaOpt);
    templateStore = new PostgresTemplateStore(conn, schemaOpt);
    recipientResolver = new PostgresRecipientResolver(conn, {
      ...schemaOpt,
      adminRoles: options.notificationAdminRoles,
    });
  }
  // Team chat (ADR-0566) ── begin
  let teamChat: TeamChatServerWiring | undefined;
  if (options.teamChat && conn !== undefined) {
    const chatNotices = automationNoticeStore();
    const chatStore = new PostgresTeamChatStore(conn, {
      ...schemaOpt,
      onUnreadable: (row) =>
        console.warn(
          `[chat] a chat row could not be read (${row.identity ?? "unidentified"}): ${row.detail}`,
        ),
    });
    // Messages posted before the search index existed are indexed once, in the background (ADR-0574).
    void backfillChatSearchIndex(chatStore, (line) => console.info(line));
    teamChat = {
      store: chatStore,
      // A mention is an in-app notice in the notification ledger, delivered by the drain like every
      // other notice; the store is constructed here when nothing above needed one.
      ...(chatNotices !== null ? { notices: chatNotices } : {}),
      log: (line) => console.warn(line),
    };
    console.info(
      "[chat] team chat mounted at /v1/chat for signed-in people; record discussions are re-checked against the record on every request",
    );
    if (options.notificationDrainMs === null) {
      console.warn(
        "[chat] --team-chat is on with no --notification-drain-ms: an @mention is recorded and never delivered to the person's inbox",
      );
    }
  }
  // Team chat ── end
  // Record search (ADR-0642): one wiring for the boot gateway and every per-tenant one, so a list that
  // throws during a search is logged under the request id the caller holds, whichever gateway ran it.
  // One limiter for every gateway, so a tenant's own gateway and the boot one spend one budget per
  // person (ADR-0651).
  // ADR-0664: readable-mode search folds accents in the server only where the database's own fold is
  // checked to agree, through the store's own fold expression; the in-memory store folds no accents.
  // On pg-columns both folds are asked, since a tenant served from the document store matches through
  // the raw one; either disagreeing keeps the comparison as written.
  let readableFold: ReadableFoldProbe;
  if (!options.recordSearch) readableFold = { mode: "as_written", reason: "record search is off" };
  else if (conn === undefined || (options.store !== "pg" && options.store !== "pg-columns"))
    readableFold = { mode: "as_written", reason: "the in-memory store folds no accents" };
  else {
    readableFold = await probeReadableFold(conn, rawFoldCall);
    if (readableFold.mode === "accent_folded" && options.store === "pg-columns")
      readableFold = await probeReadableFold(conn, searchFunctionCall);
  }
  const recordSearchWiring: RecordSearchWiring = {
    readableFold: readableFold.mode,
    onFailure: ({ entity, requestId, error }) =>
      console.error(
        `[search] request ${requestId}: the ${entity} list threw during a search, so it is named as failed:`,
        error,
      ),
    limiter: new RecordSearchRateLimiter(options.recordSearchRateLimit),
    rateLimitPolicyId: options.recordSearchRateLimitPolicyId,
  };
  if (options.recordSearch) {
    const rl = options.recordSearchRateLimit;
    console.log(
      `[search] record search: GET /v1/search runs each entity's own list as the caller ` +
        `(at most ${RECORD_SEARCH_BOUNDS.maxEntities.toString()} entities per page, ` +
        `${RECORD_SEARCH_BOUNDS.maxTotal.toString()} ranked hits, ${RECORD_SEARCH_BOUNDS.budgetMs.toString()} ms per search); ` +
        `per person ${rl.searches.toString()} searches per ${rl.windowSeconds.toString()} s and ` +
        `${rl.concurrent.toString()} at once in this process` +
        (options.recordSearchRateLimitPolicyId !== null
          ? `, and the gateway's rate limiter applies policy ${options.recordSearchRateLimitPolicyId}`
          : options.rateLimitPolicies !== null
            ? ", and the gateway's rate limiter applies its default policy"
            : ""),
    );
    console.log(
      `[search] match=readable compares a field the list cannot filter by ` +
        (readableFold.mode === "accent_folded"
          ? `with the server's accent fold: ${readableFold.reason} (ADR-0664)`
          : `as written: ${readableFold.reason} (ADR-0664)`),
    );
  }
  // Report builder (ADR-0578) ── begin
  let reportBuilder: ReportBuilderServerWiring | undefined;
  if (options.reportBuilder && conn !== undefined) {
    const savedReports = new PostgresSavedReportStore(conn, {
      ...schemaOpt,
      onUnreadable: (row) =>
        console.warn(
          `[report-builder] a saved report could not be read (${row.identity ?? "unidentified"}): ${row.detail}`,
        ),
    });
    // Scheduled runs (ADR-0582): the schedule, its runs and each person's delivery. The routes are
    // mounted with the report builder; whether anything runs them on their own is --report-schedules.
    const scheduleStore = new PostgresReportScheduleStore(conn, {
      ...schemaOpt,
      onUnreadable: (row) =>
        console.warn(
          `[report-schedules] a schedule, run or delivery could not be read (${row.identity ?? "unidentified"}): ${row.detail}`,
        ),
    });
    // A declared report's slots and what each left (ADR-0628), claimed once across every replica.
    const declaredReportStore = new PostgresDeclaredReportStore(conn, {
      ...schemaOpt,
      onUnreadable: (row) =>
        console.warn(
          `[report-schedules] a declared report delivery could not be read (${row.identity ?? "unidentified"}): ${row.detail}`,
        ),
    });
    const reportAudit = (e: ReportRunAuditEvent): Promise<void> =>
      requireEmitter("--report-builder")
        .emit(
          auditEntry({
            id: randomUUID(),
            tenantId: e.tenantId,
            occurredAt: e.at,
            operation: e.operation,
            entity: "SavedReport",
            entityId: e.reportId,
            actor:
              e.personId !== null
                ? auditActor({ userId: e.personId })
                : auditActor({ kind: "system" }),
            after: { ...e.after, ...(e.runId !== null ? { runId: e.runId } : {}) },
            ...(e.personId === null ? { reason: `report_schedule:${e.reportId}` } : {}),
          }),
        )
        .then(() => undefined);
    reportBuilder = {
      store: savedReports,
      ...(options.reportBuilderInMemory ? { pushdown: false } : {}),
      schedules: {
        reports: savedReports,
        schedules: scheduleStore,
        people: new ReportPeopleDirectory(new PostgresUserStore(conn, schemaOpt)),
        run: {
          reports: savedReports,
          schedules: scheduleStore,
          people: new ReportPeopleDirectory(new PostgresUserStore(conn, schemaOpt)),
          notices: automationNoticeStore()!, // conn is defined here, so this is never null
          audit: reportAudit,
          retentionDays: options.reportRunRetentionDays,
          defaultLocale: manifest.i18n?.defaultLocale ?? "en",
        },
        schedulerRunning: options.reportSchedules,
        declared: declaredReportStore,
      },
    };
  }
  console.info(
    reportBuilder !== undefined
      ? "[report-builder] saved reports mounted at /v1/report-builder: every run reads as its viewer, through the viewer's own entity grants and field redaction — so the [reports] comparison of fixed role lists does not apply to it — and totals money per currency" +
          (options.reportBuilderInMemory
            ? "; every report is computed record by record (--report-builder-in-memory), at most 20,000 records each"
            : "; grouped, totals and detail reports are computed by the database where no record policy drops rows from the list, no field is ciphertext at rest and a detail report's order is one the list serves, and every answer says which path it took") +
          (() => {
            // The manifest's own reports (ADR-0598), listed beside saved reports as read-only built-ins.
            const declared = declaredReports(manifest);
            const runnable = declared.filter((r) => r.runnable).length;
            return declared.length === 0
              ? "; the manifest declares no report"
              : `; the manifest declares ${declared.length.toString()} report(s), listed beside saved reports as read-only built-ins: ${runnable.toString()} runnable, ${(declared.length - runnable).toString()} listed as not runnable with the reason`;
          })()
      : "[report-builder] not mounted (--report-builder): there is no report builder; the server-side reports above are the only reports",
  );
  if (reportBuilder !== undefined) {
    const line = options.reportSchedules
      ? `[report-schedules] saved reports run on their schedules (checked every ${((options.reportScheduleTickMs ?? REPORT_SCHEDULE_TICK_MS) / 1000).toString()}s), each as its owner with the owner's current roles, and each recipient's result under their own access, kept ${options.reportRunRetentionDays.toString()} day(s)`
      : "[report-schedules] schedules can be saved and run by hand, and nothing runs them on their own (no --report-schedules)";
    if (options.reportSchedules && options.notificationDrainMs === null) {
      console.warn(
        `${line}; no --notification-drain-ms, so the notices that announce each result are recorded and never delivered`,
      );
    } else if (options.reportSchedules) console.info(line);
    else console.warn(line);
  }
  // Report builder ── end
  // ---- Industry packs per company (ADR-0523) -------------------------------------------------
  // One answer to "what is this company served", read by the gateway cache, the role directory, the
  // activation check, the designer's parent, the design diff and agent management. With no
  // `--industry-packs` the catalog is null and every company is served exactly as before.
  const industryPackCatalog: IndustryPackCatalog | null = options.industryPacks
    ? await buildIndustryPackCatalog({
        deploymentManifest: manifest,
        aliases: BUILTIN_PACK_NAMES,
        slugOf: builtinPackSlug,
        ancestryOf: builtinPackAncestry,
        load: loadBuiltinPack,
        // A pack is held to the PHI decision the deployment's own manifest was held to at boot.
        cannotServe: (_alias, packManifest) => {
          const decision = decidePhiStorage({
            store: options.store,
            phiFields: surveyPhiFields(packManifest),
            secretPresent: columnKey !== undefined,
            allowPlaintextPhi: options.allowPlaintextPhi,
          });
          if (decision.mayServe) return null;
          return (
            `it declares ${decision.fields.length.toString()} phi/regulated field(s) ` +
            `(${decision.fields.map((f) => `${f.entity}.${f.field}`).join(", ")}) that this deployment cannot ` +
            (options.store === "pg-columns"
              ? `encrypt: set ${COLUMN_ENCRYPTION_SECRET_VAR}`
              : `store encrypted: serve --store pg-columns with ${COLUMN_ENCRYPTION_SECRET_VAR}, or pass --allow-plaintext-phi`)
          );
        },
      })
    : null;
  const industryPackStore =
    industryPackCatalog !== null && conn !== undefined
      ? new PostgresIndustryPackStore(conn, schemaOpt)
      : null;
  const tenantServing: TenantServingResolver = buildTenantServingResolver({
    deploymentManifest: manifest,
    deploymentLineage: tenantLineage,
    catalog: industryPackCatalog,
    assignments: industryPackStore,
    designs: options.perTenantManifests ? manifestStore : null,
    runnableJobsOf,
  });
  // The jobs each company runs (ADR-0541), read by the three producers and by every handler before
  // it does any work. One answer per company per 30 s; a pack change on this process forgets it at
  // once, and one made on another replica is seen through the activation poller or the TTL.
  // Asked from inside a write by the entity-event sink (ADR-0652): a cache miss there reads the
  // company's pack and design on the write's own transaction, in a step rolled back afterwards, rather
  // than on a second pooled connection while the write holds one (ADR-0422). Outside a write both
  // resolvers read the pool, so the choice changes nothing there.
  const tenantServingInWrite: TenantServingResolver | null =
    ambient !== undefined && conn !== undefined
      ? buildTenantServingResolver({
          deploymentManifest: manifest,
          deploymentLineage: tenantLineage,
          catalog: industryPackCatalog,
          assignments:
            industryPackStore !== null
              ? new PostgresIndustryPackStore(ambient.joiningForReads(conn), schemaOpt)
              : null,
          designs:
            options.perTenantManifests && manifestStore !== null
              ? new PostgresTenantManifestStore(ambient.joiningForReads(conn), schemaOpt)
              : null,
          runnableJobsOf,
        })
      : null;
  const servedManifestForJobs = (
    tenantId: string,
  ): ReturnType<TenantServingResolver["servedManifestFor"]> =>
    tenantServingInWrite !== null && ambient?.current() !== undefined
      ? tenantServingInWrite.servedManifestFor(tenantId)
      : tenantServing.servedManifestFor(tenantId);
  tenantJobs = buildTenantJobSource({
    served: servedManifestForJobs,
    deploymentManifest: manifest,
    catalog: industryPackCatalog,
    handledFor: (m) => new Set(erpJobCoverageOf(m).handled),
    registered: () => registeredJobDeclarations,
    knownJobIds,
    onWithheld: (answer) => {
      if (answer.kind === "unservable") {
        console.warn(`[jobs] tenant ${answer.tenantId}: no job runs for it — ${answer.reason}`);
        return;
      }
      // A job the company redeclared runs on its own schedule and retry policy (ADR-0548), said once
      // per fresh answer so an operator reading a run at an unexpected hour can find why.
      for (const a of answer.adapted) {
        console.info(
          `[jobs] tenant ${answer.tenantId}: ${a.jobId} runs on the company's own declaration` +
            (a.adapted.length > 0 ? ` (${a.adapted.join(", ")})` : ""),
        );
      }
      for (const w of answer.withheld) {
        if (w.reason === "not_handled") continue;
        console.info(
          `[jobs] tenant ${answer.tenantId}: ${w.jobId} does not run — ${TENANT_JOB_WITHHELD_DETAIL[w.reason]}`,
        );
      }
    },
  });
  // The design diff's lineage, per company where packs are sold: a company served a pack is compared
  // against the pack, and its designs resolve against it.
  const tenantDiffLineage: DiffLineage = {
    ...buildDiffLineage(manifest, tenantLineage.registry),
    ...(industryPackCatalog !== null
      ? {
          forTenant: async (tenantId: string): Promise<DiffLineage> => {
            const serving = await tenantServing.servingFor(tenantId);
            const pack =
              serving.pack === null ? undefined : industryPackCatalog.packs.get(serving.pack.alias);
            return buildDiffLineage(pack?.manifest ?? manifest, serving.lineage.registry);
          },
        }
      : {}),
  };
  // The seam billing calls (ADR-0523) is `industryPackService` inside this block:
  // `industryPackService.assign(tenantId, "erp-retail", {source: "billing", personId: null, reason})`
  // when a company buys the add-on, and `industryPackService.remove(tenantId, {source: "billing", …})`
  // when the add-on line goes. It exists only when this deployment sells packs (`--industry-packs`).
  if (industryPackCatalog !== null && industryPackStore !== null && conn !== undefined) {
    const packConn = conn;
    const designs = manifestStore;
    // The column store's registry is built with the per-tenant gateways further down; the storage
    // reads it when a change is made, by which time it exists.
    const columnStorage = (): IndustryPackStorage | null =>
      tenantStoreRegistry === null
        ? null
        : columnIndustryPackStorage({
            conn: packConn,
            bootSchema: bootErasureSchema,
            deploymentManifest: manifest,
            registry: tenantStoreRegistry,
          });
    const documentStorage = documentIndustryPackStorage(packConn, schemaOpt);
    const storage: IndustryPackStorage =
      store instanceof ColumnMappedEntityStore
        ? {
            kind: "column",
            heldRecords: (t, r, e) => requireColumnStorage(columnStorage()).heldRecords(t, r, e),
            prepare: (t, r) => requireColumnStorage(columnStorage()).prepare(t, r),
            provisionWithin: (tx, t, r) =>
              requireColumnStorage(columnStorage()).provisionWithin(tx, t, r),
            relocateWithin: (tx, t, f, to) =>
              requireColumnStorage(columnStorage()).relocateWithin(tx, t, f, to),
            sweep: (t, m) => requireColumnStorage(columnStorage()).sweep(t, m),
          }
        : documentStorage;
    const tenants = new PostgresTenantStore(packConn);
    const industryPackService: IndustryPackService = buildIndustryPackService({
      catalog: industryPackCatalog,
      store: industryPackStore,
      conn: packConn,
      storage,
      tenantStatus: async (tenantId) => (await tenants.getById(tenantId))?.status ?? null,
      activeDesign: (tenantId) =>
        designs === null ? Promise.resolve(null) : designs.activeManifestFor(tenantId),
      record: async (event) => {
        await requireEmitter("--industry-packs").emit(
          auditEntry({
            id: randomUUID(),
            tenantId: event.tenantId,
            occurredAt: event.at,
            operation: INDUSTRY_PACK_CHANGED_OPERATION,
            entity: "Tenant",
            entityId: event.tenantId,
            actor:
              event.actor.personId !== null
                ? auditActor({ userId: event.actor.personId })
                : auditActor({ kind: "system" }),
            after: {
              outcome: event.outcome,
              pack: event.pack,
              fromStatus: event.fromStatus,
              toStatus: event.toStatus,
              source: event.actor.source,
              held: event.held,
            },
            reason: event.actor.reason,
          }),
        );
      },
      onChanged: (tenantId) => {
        gatewayCache?.invalidate(tenantId);
        tenantJobs?.invalidate(tenantId);
        tenantStoreRegistry?.forgetApplication(tenantId);
      },
    });
    extraRouteList.push(
      ...buildIndustryPackRoutes({
        service: industryPackService,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        operatorRoles: new Set(options.platformAdminRoles),
        tenantAdminRoles: new Set(options.adminRoles),
      }),
    );
    for (const line of formatIndustryPackCatalog(industryPackCatalog, storage.kind))
      console.info(`[industry-packs] ${line}`);
    // Billing switches the pack (ADR-0527) where module billing reads the subscription's lines.
    if (moduleBilling !== null) {
      const lastSaid = new Map<string, string>();
      industryPackBilling = new IndustryPackBilling({
        snapshots: moduleBilling.snapshots,
        service: industryPackService,
        onReport: (report) => {
          const said = formatPackBillingReport(report);
          // Said when it changes, not every hour: an unclear line or an operator conflict is a
          // standing condition, and a change of pack is always new.
          const key = said?.line ?? "";
          if (packBillingChanged(report) || lastSaid.get(report.tenantId) !== key) {
            lastSaid.set(report.tenantId, key);
            if (said !== null) (said.level === "warn" ? console.warn : console.info)(said.line);
          }
        },
      });
    }
  }
  {
    const packBillingLine = formatPackBillingSurvey({
      moduleBilling: moduleBilling !== null,
      industryPacks: industryPackCatalog !== null,
    });
    if (packBillingLine !== null) console.info(packBillingLine);
  }
  // ---- end industry packs ------------------------------------------------------------------------
  // Platform design-review queue: /v1/platform/design-reviews lets an operator triage AI-generated
  // proposals across every tenant (with an automated risk report) before they can go live. The
  // cross-tenant reads run under the explicit, transaction-scoped `app.platform_review` grant.
  let reviewStore: PostgresDesignReviewStore | null = null;
  // The readable projection of each audit-integrity pass (ADR-0287). The chain commitment stays the
  // proof; this makes the verdict queryable, which it was not. Two grants, both fail-closed: no
  // configured role means nobody reads anything, and a tenant role never reaches the platform
  // chain's own verdicts — which `meta.audit_integrity_verdicts`' policy enforces independently of
  // this wiring, verified live against a non-owner role.
  if (options.integrityVerdictRoutes) {
    if (conn === undefined) {
      console.warn(
        "[audit] --audit-verdict-routes requires a Postgres store (--store pg); skipping",
      );
    } else {
      if (
        options.integrityVerdictPlatformRoles.length === 0 &&
        options.integrityVerdictTenantRoles.length === 0
      ) {
        console.warn(
          "[audit] --audit-verdict-routes is on with no --audit-verdict-platform-role or " +
            "--audit-verdict-tenant-role: every request will be refused",
        );
      }
      extraRouteList.push(
        ...buildIntegrityVerdictRoutes({
          source: new PostgresIntegrityVerdictStore(conn, schemaOpt),
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          platformRoles: new Set(options.integrityVerdictPlatformRoles),
          tenantRoles: new Set(options.integrityVerdictTenantRoles),
        }),
      );
    }
  }

  // Cancelling a run over HTTP (ADR-0269 left cancellation client-side only). Gated on the same
  // roles as invoking one: being able to start a job and being able to stop it are the same
  // privilege over the same queue, and splitting them would let somebody start work nobody can stop.
  if (jobInvoker !== undefined && conn !== undefined) {
    const cancelConn = conn;
    extraRouteList.push(
      ...buildJobCancelRoutes({
        canceller: {
          requestCancellation: async (request) =>
            requestJobCancellation(cancelConn, {
              runId: request.runId,
              tenantId: request.tenantId,
              requestedBy: request.requestedBy,
              ...(request.reason !== undefined ? { reason: request.reason } : {}),
              now: new Date().toISOString(),
              ...schemaOpt,
            }),
        },
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        allowedRoles: new Set(options.jobInvokeRoles),
        onDecided: (result, tenantId) =>
          console.info(
            `[jobs] tenant ${tenantId} run ${result.runId} cancel → ${result.outcome}` +
              ` (status ${result.status ?? "unknown"})`,
          ),
      }),
    );
  }
  // Template authoring over HTTP (ADR-0277/0279 left it CLI-only). Three grants, each fail-closed,
  // because the three privileges are genuinely different: drafting, approving someone else's draft
  // (four-eyes, enforced in the route), and authoring in a category that overrides a recipient's
  // preferences and suppressions — which is how an opted-out address gets mailed anyway.
  if (options.notificationTemplateRoutes) {
    if (conn === undefined) {
      console.warn(
        "[notifications] --notification-template-routes requires a Postgres store (--store pg); skipping",
      );
    } else {
      extraRouteList.push(
        ...buildNotificationTemplateRoutes({
          store: new PostgresNotificationTemplateStore(conn, schemaOpt),
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          authorRoles: new Set(options.notificationTemplateAuthorRoles),
          approverRoles: new Set(options.notificationTemplateApproverRoles),
          nonSuppressibleCategoryRoles: new Set(options.notificationTemplateUnconditionalRoles),
        }),
      );
    }
  }
  // The read side of the audit trail (ADR-0277/0279: nothing read it over HTTP). Payload redaction
  // is classification-driven from the served manifest, and the reads are themselves audited — an
  // unrecordable privileged read is refused, not served unaudited.
  // Erasing a tenant's own schema, which is what makes a tenant deletion true (ADR-0316). Mounted
  // here rather than beside the other platform-admin routes because its recorder is required and the
  // audit emitter does not exist yet up there — destroying a tenant's data unrecorded leaves the
  // deletion with no provenance at all, which is precisely what a tombstone exists to supply.
  if (options.tenantErasureRoutes) {
    if (conn === undefined) {
      console.warn(
        "[platform] --tenant-erasure-routes requires a Postgres store (--store pg); skipping",
      );
    } else {
      if (auditChainProducer === null) {
        // Mounts anyway, and says so out loud. The surface's own rule is that an erasure which
        // succeeds and cannot be *recorded* is refused (ADR-0316) — and without a chain it is still
        // recorded, just unanchored, so refusing here would deny a working surface over a weaker
        // guarantee. The branch this replaced tested `auditEmitter === null`, which the flag list
        // made unreachable, while its message claimed `--audit-chain-config` was required: a
        // refusal that never fired for a requirement that was not real. ADR-0322's lesson, again —
        // a surface that degrades rather than refusing has to say so.
        console.warn(
          "[platform] --tenant-erasure-routes has no --audit-chain-config: erasures are recorded " +
            "but their rows are UNANCHORED, so the integrity proof reports them as unproven",
        );
      }
      if (options.tenantErasureRoles.length === 0) {
        console.warn(
          "[platform] --tenant-erasure-routes is on with no --tenant-erasure-role: every request " +
            "will be refused",
        );
      }
      if (!options.deletionRequestRoutes) {
        // H-05: the erasure's approver is the verifier of a deletion request; see the deletion route.
        console.warn(
          "[platform] --tenant-erasure-routes acts only under a verified deletion request, and " +
            "--deletion-request-routes is not mounted: no request can be verified through this " +
            "process, so every erase answers deletion_request_not_found",
        );
      }
      console.log(
        `[platform] --tenant-erasure-routes refuses a request inside its ` +
          `${options.deletionGraceDays.toString()}-day grace after verification (--deletion-grace-days)`,
      );
      const eraseConn = conn;
      // The survey and the drop run on the deletion pipeline's connection (ADR-0453): dropping a
      // tenant's schema needs its owner, and the request reads stay on the serving connection.
      const schemaEraseConn = deletionPipelineConn ?? conn;
      const emitter = requireEmitter("--tenant-erasure-routes");
      const registry = (): TenantColumnStoreRegistry | null => tenantStoreRegistry;
      extraRouteList.push(
        ...buildTenantErasureRoutes({
          // The approver is the verifier of a deletion request for the tenant (H-05).
          requests: new PostgresDeletionRequestStore(eraseConn, schemaOpt),
          graceMs: options.deletionGraceDays * 86_400_000,
          eraser: {
            survey: async (tenantId) => {
              if (!(await tenantSchemaDroppable(schemaEraseConn, tenantId))) {
                throw new SchemaNotDroppableByDeletionRole(tenantId);
              }
              const { survey, collateral } = await surveyTenantSchemaWithCollateral(
                schemaEraseConn,
                tenantId,
              );
              return { ...survey, collateral };
            },
            erase: async (tenantId, authority) => {
              if (!(await tenantSchemaDroppable(schemaEraseConn, tenantId))) {
                throw new SchemaNotDroppableByDeletionRole(tenantId);
              }
              const erasure = await eraseTenantSchema(schemaEraseConn, tenantId, authority);
              // Forget before reporting: `storeFor` is synchronous and would otherwise keep handing
              // out a store bound to a schema that no longer exists, so the next request for this
              // tenant would fail against dropped tables instead of falling back.
              if (erasure.erased) registry()?.forget(tenantId);
              return erasure;
            },
          },
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          adminRoles: new Set(options.tenantErasureRoles),
          recordAction: async (event): Promise<void> => {
            await emitter.emit(
              auditEntry({
                id: randomUUID(),
                tenantId: event.tenantId,
                occurredAt: event.at,
                operation: event.operation,
                entity: "TenantSchema",
                entityId: event.schema,
                actor: auditActor({ userId: event.principalId }),
                // The figures a tombstone commits to, recorded in the tenant's own anchored trail so
                // the receipt and the proof agree.
                after: {
                  schema: event.schema,
                  approvedBy: event.approvedBy,
                  rowCount: event.rowCount,
                  storageBytes: event.storageBytes,
                  tables: event.tables,
                  ...(event.refusals.length > 0 ? { refusals: event.refusals } : {}),
                },
              }),
            );
          },
          onRecordError: (err, operation) =>
            console.error(`[platform] failed to record ${operation}`, err),
        }),
      );
    }
  }
  // The GDPR Article 17 flow, end to end and atomic (ADR-0320). Mounted here rather than with the
  // platform-admin routes for the same reason the erasure is: its recorder needs the audit emitter,
  // which does not exist up there.
  if (options.tenantDeletionRoutes) {
    if (conn === undefined) {
      console.warn(
        "[platform] --tenant-deletion-routes requires a Postgres store (--store pg); skipping",
      );
    } else if (auditChainProducer === null) {
      console.warn(
        "[platform] --tenant-deletion-routes needs the forensic chain (--audit-chain-config); skipping",
      );
    } else if (deletionCapabilities === null) {
      // Refused, not defaulted (ADR-0328). The scope of an Article 17 proof is a property of the
      // deployment, and until the deployment says what it holds there is no honest value: `absent`
      // for the unimplemented subsystems signs a proof that is silent about four places a tenant's
      // data may still be — the exact silence ADR-0317 was written for.
      console.warn(
        "[platform] --tenant-deletion-routes requires --deletion-capabilities (what this deployment " +
          "holds decides what its tombstones can claim); skipping",
      );
    } else {
      const capabilities = deletionCapabilities;
      if (options.tenantDeletionRoles.length === 0) {
        console.warn(
          "[platform] --tenant-deletion-routes is on with no --tenant-deletion-role: every request " +
            "will be refused",
        );
      }
      if (!options.deletionRequestRoutes) {
        // The approval this route executes under is a verified deletion request (H-05), and the
        // routes that submit and verify one are not mounted here, so the surface mounts and refuses
        // every call unless another process verifies requests against this database.
        console.warn(
          "[platform] --tenant-deletion-routes acts only under a verified deletion request, and " +
            "--deletion-request-routes is not mounted: no request can be verified through this " +
            "process, so every call answers deletion_request_not_found",
        );
      }
      // The runner says its grace only when it is mounted; this route enforces the same one.
      console.log(
        `[platform] --tenant-deletion-routes refuses a request inside its ` +
          `${options.deletionGraceDays.toString()}-day grace after verification (--deletion-grace-days)`,
      );
      const delConn = conn;
      // Every statement of the pipeline runs on this one (ADR-0453): the owner connection when
      // configured, so the erasure is not confined; the request and tenant rows stay on `delConn`.
      const pipelineConn = deletionPipelineConn ?? conn;
      const emitter = requireEmitter("--tenant-deletion-routes");
      // The same chain the audit log anchors into, not a second one: one tamper-evident trail per
      // tenant is the point (ADR-0286).
      const tombstones = new PostgresTombstoneStore(pipelineConn, auditChainProducer, schemaOpt);
      const tombstoneReads = new PostgresTombstoneStore(delConn, auditChainProducer, schemaOpt);
      const tenantStore = new PostgresTenantStore(delConn);
      const registry = (): TenantColumnStoreRegistry | null => tenantStoreRegistry;
      extraRouteList.push(
        ...buildTenantDeletionRoutes({
          deleter: {
            delete: async (req) => {
              const outcome = await deleteTenantAtomically(
                pipelineConn,
                tombstones,
                eraseTenantSchemaWithin,
                {
                  tenantId: req.tenantId,
                  tombstoneId: req.tombstoneId,
                  bootSchema: deletionBootSchema,
                  // ADR-0477: a schema the eraser cannot drop is refused before the first DELETE,
                  // so the request is released for retry rather than stranded mid-erasure.
                  preflight: buildDeletionPreflight(),
                  // ADR-0487: the tenant's objects, erased inside the pipeline after the database
                  // erasures and attested by it, whenever this deployment has a bucket.
                  ...(objectStorageEraser !== null ? { objectStorage: objectStorageEraser } : {}),
                  kind: req.kind,
                  executedBy: req.executedBy,
                  approvedBy: req.approvedBy,
                  capabilities,
                  // No cast: the route parses these with `DeletionAttestationSchema` itself now
                  // (ADR-0329), so `req.attestations` is already the contract's type.
                  attestations: req.attestations,
                  ...(req.relatedDeletionRequestId !== undefined
                    ? { relatedDeletionRequestId: req.relatedDeletionRequestId }
                    : {}),
                  ...(lifecycleEvents !== null
                    ? {
                        lifecycle: {
                          store: lifecycleEvents,
                          eventId: randomUUID(),
                          // `customer_request`, not `compliance_directive`: an Article 17 erasure
                          // *is* a data subject request, and `compliance_directive` is in
                          // `PROTECTED_TRIGGERS`, which the contract requires a `relatedIncidentId`
                          // for — a route with none in hand must not name a trigger it cannot
                          // substantiate.
                          trigger: "customer_request" as const,
                          // A constant rather than a request field, because this route collects no
                          // reason: the act it performs *is* the reason, and `LifecycleEvent.reason`
                          // is `z.string().min(1)`, so there is nothing to default from.
                          reason: "article 17 right to erasure",
                        },
                      }
                    : {}),
                },
              );
              // Forget only on success: a rolled-back deletion left the schema in place, and
              // forgetting it would send that tenant to the JSONB fallback for no reason.
              if (outcome.ok) registry()?.forget(req.tenantId);
              return outcome;
            },
            retire: async (tenantId) => (await tenantStore.setStatus(tenantId, "deleted")) !== null,
            // A read request, so the serving connection's own store and not the pipeline's: the
            // owner connection runs the pipeline's statements and nothing else (ADR-0453).
            tombstonesFor: async (tenantId) => tombstoneReads.listForTenant(tenantId),
          },
          // The approval this route executes under is a verified deletion request (H-05), so the
          // request store is part of the route rather than an optional extra.
          requests: new PostgresDeletionRequestStore(delConn, schemaOpt),
          // A refused deletion settles its request `rejected`, so the tenant the verify route made
          // read-only is restored here exactly as the reject route restores it.
          tenantState: buildTenantStateMover(tenantStore, {
            onNoMatch: ({ tenantId }) =>
              console.warn(
                `[platform] tenant ${tenantId} was not pending_deletion; nothing to restore`,
              ),
          }),
          onRestoreError: (err, tenantId) =>
            console.error(
              `[platform] deletion of tenant ${tenantId} was refused and its request rejected, but the` +
                " tenant could not be restored from pending_deletion; restore it by hand",
              err,
            ),
          // The move back to `active` is a lifecycle transition and is recorded as the reject
          // route records it, or the trail's last word on this tenant stays `schedule_deletion`.
          ...(lifecycleEvents !== null ? { lifecycleEvents } : {}),
          graceMs: options.deletionGraceDays * 86_400_000,
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          deleteRoles: new Set(options.tenantDeletionRoles),
          ...(options.tenantTombstoneReadRoles.length > 0
            ? { readRoles: new Set(options.tenantTombstoneReadRoles) }
            : {}),
          recordAction: async (event): Promise<void> => {
            await emitter.emit(
              auditEntry({
                id: randomUUID(),
                tenantId: event.tenantId,
                occurredAt: event.at,
                operation: event.operation,
                entity: "Tenant",
                entityId: event.tenantId,
                actor: auditActor({ userId: event.principalId }),
                after: {
                  approvedBy: event.approvedBy,
                  tombstoneId: event.tombstoneId,
                  chainEntryHash: event.chainEntryHash,
                  rowCount: event.rowCount,
                  tenantRetired: event.tenantRetired,
                  // Spread on `!== undefined` and not on `> 0`, unlike `refusals` beside it: a zero
                  // here is the claim that every stored row was readable, and the absent case is an
                  // operation that reads none at all (ADR-0331).
                  ...(event.unreadableCount !== undefined
                    ? { unreadableCount: event.unreadableCount }
                    : {}),
                  ...(event.refusals.length > 0 ? { refusals: event.refusals } : {}),
                },
              }),
            );
          },
          onRecordError: (err, operation) =>
            console.error(`[platform] failed to record ${operation}`, err),
          onRetireError: (err, tenantId) =>
            console.error(
              `[platform] tenant ${tenantId} was deleted and anchored but its row was not retired;` +
                " the data is gone and proven gone — retire the row by hand",
              err,
            ),
        }),
      );
    }
  }
  // The page transports (ADR-0325). Built once and shared by every escalator, because a page is the
  // same act whatever planned it; the per-escalator part is only the `signal` label in the payload.
  // `pagerduty_*` needs nothing — the Events API authenticates on the routing key the alert policy
  // already carries — so a deployment with a PagerDuty route pages correctly with no environment.
  const pageSenders = buildPageSendersFromEnv();
  // What *is* wired, beside what is not — the `[notify] channels:` line's counterpart. The skips
  // alone answered "did I misconfigure something", and left "can this deployment page at all"
  // unanswerable without reading the code: a deployment whose alert policy names a kind nothing
  // serves gets `unroutable` at the one moment nobody is reading logs (ADR-0329).
  console.info(`[paging] transports: ${pageSenders.report.kinds.join(", ")}`);
  for (const skipped of pageSenders.report.skipped) {
    console.warn(`[paging] not wired: ${skipped}`);
  }
  // A page is now written down as well as sent (ADR-0326). `tenantIdFor` is the deployment's answer
  // to "whose row is this" — and since ADR-0331 a platform-scope page *can* leave a row, because
  // `meta.audit_log.tenant_id` is nullable and NULL means platform scope. What the recorder still
  // will not do is invent a tenant: a resolver that throws, or answers blank, stays unrecorded,
  // because only a resolved `null` is a positive statement that this page is about the deployment.
  const pageRecorder =
    conn === undefined || auditEmitter === null
      ? null
      : new PageRecorder({
          audit: auditEmitter,
          onError: (err) => console.error("[paging] could not record a page", err),
        });
  const pageLogger =
    (surface: string) =>
    (report: PageDeliveryReport): void => {
      const text = `[${surface}] ${formatPageReport(report)}`;
      // An undelivered page is an error even though the escalation succeeded: the incident exists
      // and nobody has been told. A delivered one is informational.
      if (report.undelivered) console.error(text);
      else console.info(text);
    };
  // The incident's own timeline, which is the *other* place a page is written down (ADR-0327). It
  // was the only one that worked for a platform-scope page while `meta.audit_log.tenant_id` was NOT
  // NULL; ADR-0331 made that row possible, so the two are now a pair rather than a substitute. The
  // timeline keeps its job either way: it has no tenant column to get wrong, it is append-only, it
  // sits on the record an incident review actually opens, and it is what still lands when the audit
  // emitter itself is unreachable — which is the condition a compromise finding escalates for.
  const pagedNoteStore = conn === undefined ? null : new PostgresIncidentStore(conn);
  /**
   * Appends the page to its incident's timeline.
   *
   * Returns rather than throws, like the audit record beside it: the page has already gone out and
   * the incident is already durable, so a failed note must not turn a successful escalation into an
   * error. `appendPagedNote` already reports instead of raising; this only logs what it reported.
   */
  const notePage = async (
    incidentId: string,
    report: PageDeliveryReport,
    operation: "trigger" | "resolve",
    surface: string,
  ): Promise<void> => {
    if (pagedNoteStore === null) return;
    const noted = await pagedNoteStore.appendPagedNote(incidentId, {
      facts: {
        // Channel **kinds** only, and the first provider-issued handle. Nothing from the finding —
        // ADR-0310's rule, which the note inherits because it is read by the same people.
        channels: report.outcomes.map((o) => o.kind),
        delivered: report.delivered,
        attempted: report.attempted,
        reference: report.outcomes.find((o) => o.reference !== null)?.reference ?? null,
        operation,
      },
      actorUserId: PAGE_NOTE_ACTOR,
    });
    if (!noted.recorded) {
      console.warn(
        `[${surface}] page note not added to ${incidentId}: ${noted.reason ?? "unknown"}`,
      );
    }
  };
  /**
   * Delivers a page and writes it down twice, which only the call site can do: the report carries no
   * tenant (ADR-0325's content rule), so the audit row's tenant comes from the incident that caused
   * it — and when there is none, the timeline note is the record that still lands.
   *
   * A `resolve` fan-out is deliberately NOT routed through here — an all-`unsupported` resolve would
   * land as `platform.page_undelivered`, claiming a page failed when none was sent. It gets its own
   * timeline note instead, through `resolveAndNote`.
   */
  const deliverAndRecord = async (
    pager: { deliver: (d: PageDirective) => Promise<PageDeliveryReport> },
    directive: PageDirective,
    surface: string,
    tenantId: string | null,
  ): Promise<PageDeliveryReport> => {
    const report = await pager.deliver(directive);
    const outcome = await (pageRecorder?.record(report, tenantId) ??
      Promise.resolve({ audited: false, reason: "no recorder" }));
    if (!outcome.audited) console.warn(`[${surface}] ${formatPageRecord(report, outcome)}`);
    await notePage(directive.incidentId, report, "trigger", surface);
    return report;
  };
  /**
   * Closes the alert and notes that it was closed.
   *
   * No audit row, for ADR-0326's reason — a resolve is not a page and must not be counted as one —
   * but very much a timeline entry: "the alert was closed at 03:52" is the other half of the story
   * the incident record is supposed to tell.
   */
  const resolveAndNote = async (
    pager: { resolve: (d: PageDirective) => Promise<PageDeliveryReport> },
    directive: PageDirective,
    surface: string,
  ): Promise<void> => {
    const report = await pager.resolve(directive);
    await notePage(directive.incidentId, report, "resolve", surface);
  };
  const deletionPager = buildPageDispatcher(
    "deletion-evidence",
    pageSenders,
    pageLogger("deletion-evidence"),
  );
  const integrityPager = buildPageDispatcher(
    "audit-integrity",
    pageSenders,
    pageLogger("integrity-proof"),
  );
  // The SLO loop's pages, which `EnforcementPlan.pages` has planned since Phase 2 and nothing has
  // ever read (ADR-0326).
  const sloPager = buildPageDispatcher("slo", pageSenders, pageLogger("slo"));
  // Escalation for the deletion-evidence findings the forensic chain cannot raise (ADR-0324).
  // Built once and shared by the routes and the scheduler, so one tampered record examined by
  // several paths is still one episode. The key is the **evidence record**, whichever handle names
  // it (ADR-0328): a tombstone a request names keys on the request, so the sweep adopts whatever
  // `auditCompleted` already declared; one no request names keys on `tombstone:<id>`, namespaced so
  // it cannot collide with a request id. `findOpen` is what enforces it.
  let deletionEscalator: DeletionEvidenceEscalator | null = null;
  // What the `[incident]` boot line reads: the built escalator, its declarer and its parsed config.
  let deletionEscalation: DeletionEscalationWiring | null = null;
  if (options.deletionEscalationConfig !== null && conn !== undefined) {
    const parsed = DeletionEscalationConfigSchema.parse(
      await readFlagJsonFile("--deletion-escalation-config", options.deletionEscalationConfig),
    );
    const deletionDeclarer = new PostgresIncidentDeclarer({ conn });
    deletionEscalator = new DeletionEvidenceEscalator({
      config: parsed,
      // The escalation leaves its own anchored row, as the integrity escalator's does (ADR-0326):
      // the incident says a sev1 happened, this says why it was graded that way.
      ...(auditEmitter !== null ? { audit: auditEmitter } : {}),
      // Closes the provider's alert when the incident is cancelled on recovery.
      resolvePage: async (page): Promise<void> => {
        await resolveAndNote(deletionPager, page, "deletion-evidence");
      },
      // The stall episode's durable record of *which kind* it currently is (ADR-0332, closing
      // ADR-0330's open end). The title and detail are written once at declaration and an adoption
      // writes nothing, so an episode that began `no_pages` and became `pinned_cursor` read as
      // `no_pages` forever — and the two send a responder to different halves of the system.
      //
      // The timeline rather than an audit row, for `notePage`'s reasons: no tenant column to get
      // wrong, append-only, appendable in any status, and on the record a review actually opens.
      // The previous kind is read back *off that record* rather than remembered in this process, so
      // a flip is detected after a restart and by a different replica.
      ...(pagedNoteStore !== null
        ? {
            note: async (incidentId, note): Promise<void> => {
              const outcome = await appendIncidentNote(pagedNoteStore, incidentId, {
                kind: "observation",
                message: note.message,
                metadata: note.metadata,
                actorUserId: PAGE_NOTE_ACTOR,
              });
              if (!outcome.recorded) {
                console.warn(
                  `[deletion-evidence] stall-kind note not added to ${incidentId}: ` +
                    `${outcome.reason ?? "unknown"}`,
                );
              }
            },
          }
        : {}),
      // Store-backed, with no fallback declarer: unlike the integrity escalator's one-shot finding
      // (ADR-0304), this one is re-derived from the same two rows on the next pass, so a failed
      // declaration is retried rather than lost and an in-process id cannot collide with a stored
      // one for no gain (ADR-0293's reasoning for the SLO loop).
      declarer: deletionDeclarer,
      page: async (page, incident): Promise<void> => {
        // Delivered, or loudly undelivered. The incident is already durable by here, so a failed
        // page is reported rather than thrown (ADR-0325). The incident is also where the tenant
        // comes from, since the page itself may not carry one (ADR-0326).
        await deliverAndRecord(
          deletionPager,
          page,
          "deletion-evidence",
          incident.affectedTenantIds[0] ?? null,
        );
      },
      // The subject id, not a request id: a tombstone episode's error would otherwise read as
      // though `tomb_…` were a request (ADR-0328).
      onError: (err, subjectId) =>
        console.error(`[deletion-evidence] escalation error for ${subjectId}`, err),
    });
    deletionEscalation = {
      escalator: deletionEscalator,
      declarer: deletionDeclarer,
      config: parsed,
    };
  }
  // The handle (ADR-0321). ADR-0320 left the deletion synchronous and named the cost: a large
  // tenant's deletion can outlast a proxy timeout, after which the client never learns the receipt it
  // is obliged to keep. These four routes let a caller hold a request instead of an open connection,
  // and `--deletion-runner-ms` below does the work.
  if (options.deletionRequestRoutes) {
    if (conn === undefined) {
      console.warn(
        "[platform] --deletion-request-routes requires a Postgres store (--store pg); skipping",
      );
    } else {
      if (
        options.deletionRequestSubmitRoles.length === 0 &&
        options.deletionRequestVerifyRoles.length === 0
      ) {
        console.warn(
          "[platform] --deletion-request-routes is on with no --deletion-request-submit-role or " +
            "--deletion-request-verify-role: every request will be refused",
        );
      }
      if (auditChainProducer === null) {
        // Found by booting the real server: the emitter does not require the chain, so without
        // `--audit-chain-config` these routes mount, write *unanchored* audit rows, and reconciliation
        // has no tombstone table to read as evidence — it answers 501. Degrading quietly at boot is
        // the ADR-0288 defect, so it is said out loud (ADR-0322).
        console.warn(
          "[platform] --deletion-request-routes without --audit-chain-config: its audit rows are " +
            "unanchored and reconciliation is unavailable (the stranded routes answer 501)",
        );
      }
      const emitter = requireEmitter("--deletion-request-routes");
      const reqConn = conn;
      const requestStore = new PostgresDeletionRequestStore(reqConn, schemaOpt);
      // Reconciliation reads the tombstone table as its evidence (ADR-0322), so without the forensic
      // chain there is nothing to reconcile *from* and the two routes answer 501 rather than guessing.
      const requestReconciler =
        auditChainProducer === null
          ? undefined
          : new DeletionReconciler({
              requests: requestStore,
              tombstones: new PostgresTombstoneStore(reqConn, auditChainProducer, schemaOpt),
              retire: async (tenantId) =>
                (await new PostgresTenantStore(reqConn).setStatus(tenantId, "deleted")) !== null,
              // A per-person erasure's proof names its subject access request (ADR-0615).
              subjectAccessRequestExists: async (tenantId, requestId) =>
                (await new PostgresSubjectAccessRequestStore(reqConn, schemaOpt).read(
                  tenantId,
                  requestId,
                )) !== null,
              // A row the contract refused is a finding, not a row to drop: it is a completed or
              // in-flight Article 17 erasure whose request record has stopped being readable, and
              // `auditCompleted` returning nothing must not be indistinguishable from
              // `auditCompleted` finding nothing (ADR-0371's `onRefused` shape).
              onUnreadableRequest: (row) =>
                console.error(
                  `[deletion] request row unreadable (${row.requestId ?? "id unreadable"}): ${row.detail}`,
                ),
              // An Article 12(3) standing worth reporting — a breach already run, or a deadline
              // still meetable and close. The sentence comes from `formatDeadlineFinding` rather
              // than from here, because this wiring and the runner's below carried byte-identical
              // interpolations of one string (ADR-0288's shape in a log line, ADR-0387); the
              // `[deletion]` prefix stays at the call site, being this binary's convention and
              // not the package's.
              onDeadlineFinding: (finding) =>
                console.error(`[deletion] ${formatDeadlineFinding(finding)}`),
              ...(options.deletionStrandedAfterMs !== null
                ? { strandedAfterMs: options.deletionStrandedAfterMs }
                : {}),
              ...(options.deletionWarningDays !== null
                ? { deadlineWarningDays: options.deletionWarningDays }
                : {}),
            });
      extraRouteList.push(
        ...buildDeletionRequestRoutes({
          store: requestStore,
          graceMs: options.deletionGraceDays * 86_400_000,
          pending: ({ limit }) =>
            pendingDeletionRequests(requestStore, {
              now: new Date(),
              limit,
              ...(options.deletionWarningDays !== null
                ? { warningDays: options.deletionWarningDays }
                : {}),
            }),
          // The same reporter one indentation out: the route's audience is the operator reading
          // `GET .../stranded`, where an unreadable row is the most interesting finding on the page.
          onUnreadableRequest: (row) =>
            console.error(
              `[deletion] request row unreadable (${row.requestId ?? "id unreadable"}): ${row.detail}`,
            ),
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          submitRoles: new Set(options.deletionRequestSubmitRoles),
          verifyRoles: new Set(options.deletionRequestVerifyRoles),
          ...(lifecycleEvents !== null ? { lifecycleEvents } : {}),
          onLifecycleError: (err, action) =>
            console.error(`[lifecycle] deletion request ${action} not recorded`, err),
          ...(requestReconciler !== undefined ? { reconciler: requestReconciler } : {}),
          ...(options.deletionRequestReconcileRoles.length > 0
            ? { reconcileRoles: new Set(options.deletionRequestReconcileRoles) }
            : {}),
          ...(deletionEscalator !== null
            ? ((escalator: DeletionEvidenceEscalator) => ({
                escalate: async (finding): Promise<void> => {
                  const outcome = await escalator.onAuditFinding(finding);
                  if (outcome.action !== "none") {
                    console.error(
                      `[deletion-evidence] ${finding.requestId} → ${outcome.action}` +
                        ` ${outcome.incidentId ?? "-"}`,
                    );
                  }
                },
                // The sweep's own findings, which may name no request (ADR-0328). The episode key
                // follows the evidence record, so a referenced one adopts the request's incident
                // rather than declaring a second for the same tampered row.
                escalateTombstone: async (finding): Promise<void> => {
                  const outcome = await escalator.onTombstoneFinding({
                    tombstoneId: finding.tombstoneId,
                    tenantId: finding.tenantId,
                    reference: finding.reference,
                    relatedDeletionRequestId: finding.relatedDeletionRequestId,
                    detail: finding.detail,
                  });
                  if (outcome.action !== "none") {
                    console.error(
                      `[deletion-evidence] ${finding.tombstoneId} → ${outcome.action}` +
                        ` ${outcome.incidentId ?? "-"}`,
                    );
                  }
                },
                escalateVerdict: async (result): Promise<void> => {
                  const outcome = await escalator.onVerdict({
                    ...result,
                    ...(result.evidence?.defects !== undefined
                      ? { defects: result.evidence.defects }
                      : {}),
                  });
                  if (outcome.action !== "none") {
                    console.error(
                      `[deletion-evidence] ${result.requestId} → ${outcome.action}` +
                        ` ${outcome.incidentId ?? "-"}`,
                    );
                  }
                },
              }))(deletionEscalator)
            : {}),
          ...(options.deletionRequestReadRoles.length > 0
            ? { readRoles: new Set(options.deletionRequestReadRoles) }
            : {}),
          ...(options.deletionRequestDeadlineDays !== null
            ? { deadlineDays: options.deletionRequestDeadlineDays }
            : {}),
          // Counted on the subject tenant's calendar (ADR-0600).
          tenantTimeZone: async (tenantId) =>
            (await settingsStore.get(tenantId)).defaults?.timezone ?? null,
          // The tenant row moves with the request (ADR-0334): a verification makes the tenant
          // read-only and a rejection restores it. Before this, `meta.tenants.status` could not hold
          // `pending_deletion` at all and nothing on the request path read the column, so a tenant
          // whose erasure was verified and queued kept accepting writes into data about to be
          // destroyed. Both transitions are guarded in the predicate, so a console suspension in
          // between wins the row rather than being overwritten.
          tenantState: buildTenantStateMover(new PostgresTenantStore(reqConn), {
            onNoMatch: ({ tenantId, to, from }) =>
              console.warn(
                `[deletion-request] tenant ${tenantId} not moved to ${to}:` +
                  ` not in {${from.join(", ")}}`,
              ),
          }),
          newRequestId: () => newRequestId(randomUUID()),
          recordAction: async (event): Promise<void> => {
            await emitter.emit(
              auditEntry({
                id: randomUUID(),
                tenantId: event.tenantId,
                occurredAt: event.at,
                operation: event.operation,
                entity: "GdprDeletionRequest",
                entityId: event.requestId,
                actor: auditActor({ userId: event.principalId }),
                after: {
                  status: event.status,
                  ...(event.tombstoneId !== null ? { tombstoneId: event.tombstoneId } : {}),
                  ...(event.detail !== null ? { detail: event.detail } : {}),
                },
              }),
            );
          },
          onRecordError: (err, operation) =>
            console.error(`[platform] failed to record ${operation}`, err),
        }),
      );
    }
  }
  if (options.auditReadRoutes) {
    if (conn === undefined) {
      console.warn("[audit] --audit-read-routes requires a Postgres store (--store pg); skipping");
    } else {
      if (auditChainProducer === null) {
        // The routes take a *required* recorder and an unrecordable read is refused per request
        // (ADR-0313), so the surface is never open and unaudited — it is the *anchoring* that is
        // missing here, not the recording. Mount and say so, rather than the refusal this replaced,
        // which tested `auditEmitter === null` and so never fired at all.
        console.warn(
          "[audit] --audit-read-routes has no --audit-chain-config: each privileged read is still " +
            "recorded, but its row is UNANCHORED and the integrity proof reports it as unproven",
        );
      }
      if (
        options.auditReadTenantRoles.length === 0 &&
        options.auditReadPlatformRoles.length === 0
      ) {
        console.warn(
          "[audit] --audit-read-routes is on with no --audit-read-tenant-role or " +
            "--audit-read-platform-role: every request will be refused",
        );
      }
      const emitter = requireEmitter("--audit-read-routes");
      extraRouteList.push(
        ...buildAuditReadRoutes({
          source: new PostgresAuditReadStore(conn, schemaOpt),
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          platformRoles: new Set(options.auditReadPlatformRoles),
          tenantRoles: new Set(options.auditReadTenantRoles),
          classification: {
            fieldsFor: entityFieldLookupFrom(manifest),
            roles: new Map(Object.entries(manifest.roles ?? {})),
            policy: {
              privilegedRoles: options.auditReadSensitiveRoles,
              // Per-class grants, authoritative for the classes they name (ADR-0329). A class
              // listed here is no longer reached by the wholesale grant above, which is the only
              // way "pii but not phi" can be said.
              privilegedRolesByClass: options.auditReadSensitiveClasses,
            },
          },
          recordRead: async (event): Promise<void> => {
            // A cross-tenant read names no single tenant and is recorded against the **reader's**
            // own. ADR-0313 gave a mechanical reason for that — `meta.audit_log.tenant_id` was NOT
            // NULL — and ADR-0331 made it nullable, so the mechanical reason has expired while the
            // decision has not.
            //
            // The real justification: this record is about a **person**, and that person belongs to
            // a tenant. Filing it in their tenant's trail is what makes the read accountable to the
            // people whose data it touched — their own `GET /v1/audit/entries` shows that somebody
            // holding a platform grant read across them. Moving it to platform scope would put it
            // behind `app.platform_audit`, readable only by the same population that performed the
            // read, which removes the one reader the record exists for. Platform scope is the right
            // home for a fact about the *deployment*; a privileged human's read is not one.
            //
            // So a reader with no resolvable tenant still cannot read, and must **not** be handed a
            // platform row instead now that one is expressible: that would admit an *unattributable*
            // privileged read, which is worse than refusing one.
            const tenantId = event.tenantId ?? event.readerTenantId;
            if (tenantId === null) {
              throw new Error("audit read has no tenant to record against");
            }
            await emitter.emit(
              auditEntry({
                id: randomUUID(),
                tenantId,
                occurredAt: event.at,
                operation: event.operation,
                entity: "AuditLog",
                entityId: null,
                actor: auditActor({ userId: event.principalId }),
                // The query itself, not merely that something was read: `scope` says which trail,
                // and `tenantId` is present when the read crossed into another tenant's.
                after: {
                  scope: event.scopeKind,
                  granted: event.granted,
                  roles: event.roles,
                  ...(event.tenantId !== null ? { readTenantId: event.tenantId } : {}),
                  ...event.filters,
                },
              }),
            );
          },
          ...(options.auditReadMaxRangeDays !== null
            ? { maxRangeDays: options.auditReadMaxRangeDays }
            : {}),
          onRecordError: (err, scopeKind) =>
            console.error(`[audit] failed to record a ${scopeKind}-scoped audit read`, err),
        }),
      );
    }
  }

  // One engine for both surfaces, because `WorkflowWorkerSupervisorInput` requires exactly that:
  // "the same engine the cancellation route holds: one process, one view of the log". Two engines
  // over one connection would each hold their own definition map and their own inline-vs-deferred
  // activity policy, so a cancellation and a timer fire could disagree about the same instance.
  let workflowEngine: PersistentEngineBundle | null = null;
  let workflowDefinitionCount = 0;
  // The business ids the engine's map holds, read at every timer and activity claim (ADR-0640).
  let heldDefinitionIds: (() => readonly string[]) | null = null;
  let workProbe: WorkProbeAvailability = { dueWork: "absent", fingerprints: "absent" };
  let definitionReloader: WorkflowDefinitionReloader | null = null;
  // ADR-0623, ADR-0632: the two owner-provisioned probe functions, asked once, for whichever of their
  // readers is mounted — the workflow engine (workers, definition reload) and the notification drain.
  // They live in `meta` and are not used under any other --schema, whose tables they do not read.
  {
    const engineMounted = options.workflowCancelRoles.length > 0 || options.workflowWorkers;
    const drainMounted = options.notificationDrainMs !== null;
    // ADR-0640: the other passes that read the probe, named as the boot line names them. The
    // failed-run notices ride the job worker, so they are named with it.
    const probePasses = [
      ...(options.workflowWorkers ? ["the failed-run notices"] : []),
      ...(options.reportSchedules ? ["the report scheduler and its retention sweep"] : []),
      ...(options.agentRuns ? ["the agent scheduler"] : []),
      ...(options.integrations ? ["the webhook drain and its retention sweep"] : []),
      ...(bankFeeds !== null ? ["the bank-feed revocation sweep"] : []),
      // ADR-0650: the access-request deadline sweep and the track-and-trace drain.
      ...(subjectAccessRequests !== null ? ["the access-request deadline sweep"] : []),
      ...(trackTrace !== null ? ["the track-and-trace drain"] : []),
      // ADR-0659: the gateway's idempotency-record reaper.
      ...(options.pgIdempotencyStore ? ["the idempotency-record reaper"] : []),
    ];
    if (
      conn !== undefined &&
      (engineMounted || drainMounted || probePasses.length > 0) &&
      (options.schema === null || options.schema === "meta")
    ) {
      workProbe = await probeWorkProbeFunctions(conn);
      const line = formatWorkProbeAvailability(workProbe, {
        workers: options.workflowWorkers,
        drain: drainMounted,
        definitions: engineMounted,
        passes: probePasses,
      });
      if (
        workProbe.dueWork === "available" &&
        (!engineMounted || workProbe.fingerprints === "available")
      )
        console.log(line);
      else console.warn(line);
    }
  }
  // ADR-0640: the outbound-webhook drain visits only the tenants with a delivery due.
  if (integrations !== null && conn !== undefined && workProbe.dueWork === "available") {
    const probeConn = conn;
    integrations.scheduler.dueTenants = async () => {
      const due = await dueTenantSet(probeConn, "webhook_delivery", new Date().toISOString());
      if (due.ok) return due.ids;
      console.warn(
        "[integrations] due-work probe failed; this drain pass visited every tenant",
        due.error,
      );
      return null;
    };
    // ADR-0650: the hourly delivery-log sweep visits only tenants with a finished delivery past the
    // shortest retention; the scheduler passes the cutoff, since the retention is its own.
    integrations.scheduler.dueSweepTenants = async (cutoff) => {
      const due = await dueTenantSet(probeConn, "webhook_retention", cutoff);
      if (due.ok) return due.ids;
      console.warn(
        "[integrations] due-work probe failed; this delivery-log sweep visited every tenant",
        due.error,
      );
      return null;
    };
  }
  // ADR-0650: the track-and-trace drain visits only the tenants with an event due.
  if (trackTrace !== null && conn !== undefined && workProbe.dueWork === "available") {
    const probeConn = conn;
    trackTrace.scheduler.dueTenants = async () => {
      const due = await dueTenantSet(probeConn, "track_trace", new Date().toISOString());
      if (due.ok) return due.ids;
      console.warn(
        "[track-trace] due-work probe failed; this drain pass visited every tenant",
        due.error,
      );
      return null;
    };
  }
  // ADR-0652: any replica picks up a due bank-feed revocation within a minute, not only the replica
  // whose timer was armed for it. Only with the probe: without it the timers and the hourly job remain.
  let bankFeedRevocationSweep: BankFeedRevocationSweep | null = null;
  if (bankFeeds !== null && conn !== undefined) {
    if (workProbe.dueWork === "available") {
      const probeConn = conn;
      const service = bankFeeds.service;
      bankFeedRevocationSweep = new BankFeedRevocationSweep({
        intervalMs: options.bankFeedRevocationSweepMs, // ADR-0660
        dueTenants: () =>
          listTenantsWithDueWork(probeConn, "bank_feed_revocation", new Date().toISOString()),
        retry: (tenantId) => service.retryRevocations(tenantId),
        onError: (tenantId, err) =>
          console.error(
            tenantId === null
              ? `[bank-feeds] the revocation sweep's due-work probe failed; this sweep was skipped (timers and the hourly job remain): ${err instanceof Error ? err.name : "error"}`
              : `[bank-feeds] a swept revocation retry for tenant ${tenantId} failed (the hourly job retries it): ${err instanceof Error ? err.name : "error"}`,
          ),
      });
      bankFeedRevocationSweep.start();
      console.info(
        `[bank-feeds] revocation sweep: every ${String(options.bankFeedRevocationSweepMs / 1000)}s (--bank-feed-revocation-sweep-ms), the companies with a revocation due on any replica`,
      );
    } else {
      console.warn(
        "[bank-feeds] revocation sweep off: the due-work probe is not available, so a revocation is retried by the timer of the replica that armed it, or by the hourly job",
      );
    }
  }
  if (options.workflowCancelRoles.length > 0 || options.workflowWorkers) {
    if (conn === undefined) {
      console.warn("[workflow] the workflow engine requires a Postgres store; skipping");
    } else {
      // Keyed by `definitionId`, which is unique table-wide: an instance's definition is determined
      // by the id on its `instance_started` event, and tenant isolation on *instances* is enforced
      // by the route, the canceller and the per-tenant claims, not by narrowing this map. Every
      // status is loaded, not only `published` — a missing definition makes the engine go quiet
      // rather than raise (a due timer is skipped, a signal declined), so a map narrowed to
      // `published` would silently strand in-flight instances of a `deprecated` definition;
      // `startInstance` already refuses a non-published one by name.
      //
      // Read **once per tenant**, under that tenant's context, plus once with no tenant for the
      // platform-wide rows (ADR-0611). The table's isolation arm confines the serving role, so the
      // single unscoped read this replaced saw only platform-wide definitions and every
      // tenant-scoped instance went quiet; a session Postgres exempts gets the same map either way,
      // because each read is a subset of the whole and the merge keys by id.
      const definitionStore = new PostgresWorkflowDefinitionStore(conn, schemaOpt);
      const onUnreadableDefinition = (row: {
        readonly identity: string | null;
        readonly detail: string;
      }): void => {
        // Required, which is what made this get written rather than remembered. A refused row costs
        // exactly the instances of that one definition — they go quiet, because a missing
        // definition makes the engine skip a due timer and decline a signal — where the throw it
        // replaces cost every instance in the deployment its engine. Narrowing the blast radius is
        // only honest if the absence is said.
        console.error(
          `[workflow] a stored definition could not be read` +
            ` (${row.identity ?? "unidentified"}): ${row.detail};` +
            ` its instances will report an unknown definition`,
        );
      };
      type EngineDefinitions = Awaited<
        ReturnType<PostgresWorkflowDefinitionStore["loadEngineDefinitions"]>
      >;
      const loadedDefinitions = new Map<
        string,
        EngineDefinitions extends ReadonlyMap<string, infer D> ? D : never
      >();
      // The reloader's baseline is taken before the load, so a definition published in between is in
      // the map and also moves its scope's digest (read again once, harmlessly) — see `baseline`.
      definitionReloader =
        options.workflowDefinitionReloadMs === null
          ? null
          : new WorkflowDefinitionReloader({
              conn,
              store: definitionStore,
              target: loadedDefinitions,
              fingerprints: workProbe.fingerprints === "available",
              ...schemaOpt,
              onUnreadable: onUnreadableDefinition,
              onReloaded: (r) =>
                console.log(
                  `[workflow] definitions reloaded (${r.mode}): ${r.added.length.toString()} added,` +
                    ` ${r.replaced.length.toString()} replaced, ${r.removed.length.toString()} removed,` +
                    ` ${r.size.toString()} in the map`,
                ),
              onError: (err) =>
                console.error(
                  "[workflow] definition reload failed; the map is unchanged and the next pass retries",
                  err,
                ),
            });
      await definitionReloader?.baseline();
      const definitionTenants: readonly (string | null)[] = [
        null,
        ...(await listClaimTenants(conn, schemaOpt)),
      ];
      for (const scopeTenant of definitionTenants) {
        const scoped = await definitionStore.loadEngineDefinitions({
          ...(scopeTenant !== null ? { tenantId: scopeTenant } : {}),
          onUnreadable: onUnreadableDefinition,
        });
        for (const [id, definition] of scoped) {
          if (!loadedDefinitions.has(id)) loadedDefinitions.set(id, definition);
        }
      }
      const definitions: EngineDefinitions = loadedDefinitions;
      heldDefinitionIds = () => [...loadedDefinitions.keys()];
      // Said out loud, because this is the degradation ADR-0329 refused to mount for: with no
      // definitions the route answers 404 for every instance, which reads as "no such instance"
      // rather than as "this server loaded no definitions".
      if (definitions.size === 0) {
        console.warn(
          "[workflow] no workflow definitions loaded: every cancellation will report an unknown" +
            " instance, and the timer and activity workers wait for one. meta.workflow_definitions is empty" +
            " for every tenant this connection can enumerate",
        );
      } else {
        console.log(`[workflow] ${definitions.size.toString()} definition(s) loaded`);
      }
      // `deferActivities` is a biconditional, not a preference, and its own contract says so: a
      // deployment that runs the activity worker must defer, and one that does not must not —
      // inline, the row is `scheduled` only between the `activity_scheduled` and `activity_started`
      // appends, so a worker polling the same database can claim it inside that window and run the
      // handler a second time. Both directions are closed: the CLI refuses deferral without the
      // workers, and the supervisor refuses the activity worker without deferral
      // (`activities_run_inline`).
      const bundle = buildPersistentEngine({
        conn,
        definitions,
        ...(options.workflowDeferActivities ? { deferActivities: true } : {}),
      });
      workflowEngine = bundle;
      workflowDefinitionCount = definitions.size;
      if (definitionReloader !== null && options.workflowDefinitionReloadMs !== null) {
        console.log(
          `[workflow] definitions published after boot are picked up every` +
            ` ${options.workflowDefinitionReloadMs.toString()} ms (--workflow-definition-reload-ms)` +
            (definitions.size === 0
              ? "; the timer and activity workers, refused at boot with none, start on the first" +
                " pass that finds one"
              : ""),
        );
      } else {
        console.log(
          "[workflow] definitions are read once at boot (--workflow-definition-reload-ms 0): one" +
            " published later is not seen until a restart",
        );
      }
      // A mounted engine reads as a working one unless the boot says what can reach it (H-17).
      for (const { level, line } of formatWorkflowEngineReach({
        cancellationRoute: options.workflowCancelRoles.length > 0,
        workers: options.workflowWorkers,
        eventsVisibility: (await probeJobQueueVisibility(conn, { table: "workflow_events" }))
          .visibility,
      })) {
        if (level === "warn") console.warn(line);
        else console.log(line);
      }
      if (options.workflowCancelRoles.length > 0) {
        extraRouteList.push(
          ...buildWorkflowCancellationRoutes({
            canceller: bundle.engine,
            inTenant: runInWorkflowTenant,
            principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
            allowedRoles: new Set(options.workflowCancelRoles),
            onDecided: (result, tenantId, instanceId) =>
              console.log(
                `[workflow] cancel ${instanceId} (tenant ${tenantId}): ${result.outcome}`,
              ),
          }),
        );
      }
      // A manifest workflow the engine cannot serve is the defect this survey exists to name. Under
      // the authored model the cost of an absent definition is an *absent* workflow rather than a
      // wrong one, so it has to be said rather than inferred from nothing happening.
      const survey = surveyManifestWorkflows({
        workflows: manifest.workflows,
        publishedDefinitionKeys: [...definitions.values()]
          .filter((d) => d.status === "published")
          .map((d) => d.definitionKey),
      });
      for (const finding of survey.findings) {
        if (!survey.unreachable.includes(finding.name)) continue;
        console.warn(
          `[workflow] manifest workflow '${finding.name}' (${finding.kind}) is` +
            ` ${finding.verdict}: it will never run until a definition is published for it`,
        );
      }
    }
  }

  // Per-user notification preferences (ADR-0335). The table was read by `preferencesFor` on every
  // drained dispatch and written by nothing, so every user's preferences were the built-in defaults
  // for ever and `isPreferenceOptedIn` could only ever answer from an absent entry — which made the
  // whole consent half of `computeDispatchEligibility` unreachable by construction.
  // The channels a sender is configured for, filled in once the sender registry is built further
  // down. Read when a person loads their preferences, which is after the listener is up, so the cell
  // is always set by then; `null` before that is the honest "not known yet".
  let configuredNotificationChannels: readonly NotificationChannel[] | null = null;
  if (options.preferenceRoutes) {
    if (conn === undefined) {
      console.warn(
        "[preferences] --preference-routes requires a Postgres store (--store pg); skipping",
      );
    } else if (!options.preferenceAnyPerson && options.preferenceRoles.length === 0) {
      // Fail-closed and said out loud: the routes would mount and refuse everything, which reads as
      // the feature being broken rather than as ungranted.
      console.warn(
        "[preferences] --preference-routes is on with no --preference-role: every request will be" +
          " refused",
      );
    } else {
      // ADR-0569: a role list or every person. The boot line names which, because a person whose
      // role is not on a list cannot unsubscribe from anything and would otherwise find out by trying.
      const selfGrant = options.preferenceAnyPerson
        ? EVERY_PERSON
        : new Set(options.preferenceRoles);
      console.info(
        `[preferences] own notification settings and phone number: ${describeSelfGrant(selfGrant)}`,
      );
      extraRouteList.push(
        ...buildPreferenceRoutes({
          store: new PostgresNotificationPreferenceStore(conn, schemaOpt),
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          allowedRoles: selfGrant,
          adminRoles: new Set(options.preferenceAdminRoles),
          configuredChannels: () => configuredNotificationChannels,
          // Every preference write is recorded, which is where this parts company with read state.
          // ADR-0331 refused an audit row for a per-notice mark because the row *is* the record;
          // that is true here too but not sufficient — the row holds only the **current** value, so
          // a preference flipped off and on again leaves nothing saying it was ever off, and a
          // consent record whose history cannot be reconstructed is what ADR-0302's rule exists to
          // prevent.
          audit: async (event): Promise<void> => {
            await requireEmitter("--preference-routes").emit(
              auditEntry({
                id: randomUUID(),
                tenantId: event.tenantId,
                occurredAt: event.at,
                operation: event.granted
                  ? event.onBehalf
                    ? PREFERENCE_ADMIN_OPERATION
                    : event.optedIn === null
                      ? PREFERENCE_CLEARED_OPERATION
                      : PREFERENCE_SET_OPERATION
                  : PREFERENCE_DENIED_OPERATION,
                entity: "NotificationPreference",
                // The **subject**, not the caller: this row's job is to say whose consent moved.
                entityId: event.subjectUserId,
                actor: auditActor({ userId: event.principalId }),
                after: {
                  category: event.category,
                  channel: event.channel,
                  optedIn: event.optedIn,
                  source: event.source,
                  onBehalf: event.onBehalf,
                  granted: event.granted,
                  roles: event.roles,
                },
              }),
            );
          },
        }),
      );
      // The one destination a person can give for SMS (ADR-0569), on the same page and under the same
      // grant. Setting a number is recorded before it lands and clearing one after; the number itself
      // is not in the row, which outlives an Article 17 erasure. `meta.users` is not cached by the
      // identity resolver beyond name and email, and the recipient resolver reads the phone per
      // drain, so there is nothing to evict.
      // A number is confirmed by a code before anything is texted to it (ADR-0572): hashed under the
      // credential pepper, so with no `--credential-login` no code can be made and numbers stay
      // unconfirmed; texted through the registered SMS sender, so with none the same — both said.
      const accountUsers = new PostgresUserStore(conn, userStoreOptions);
      const phoneSms = senderWiring.registry.for("sms");
      // A code can also be read out by a call (ADR-0583), for a landline or a deployment with voice
      // and no SMS; the person chooses it, and the limits are shared with the text.
      const phoneVoice = senderWiring.registry.for("voice_call");
      const phoneCodeBy = [
        ...(phoneSms !== null ? ["text"] : []),
        ...(phoneVoice !== null ? ["voice call"] : []),
      ];
      console.info(
        withdrawalPepper === null
          ? "[preferences] phone numbers cannot be confirmed: no --credential-login pepper to hash a code under, so no number is texted or called"
          : phoneCodeBy.length === 0
            ? "[preferences] phone numbers cannot be confirmed yet: no SMS or voice sender is configured, so no number is texted or called until one is"
            : `[preferences] a phone number is used only once confirmed by a six-digit code sent to it by ${phoneCodeBy.join(" or ")}`,
      );
      extraRouteList.push(
        ...buildAccountPhoneRoutes({
          store: accountUsers,
          verification: {
            store: new PostgresPhoneVerificationStore(conn, schemaOpt),
            ring: withdrawalPepper,
            sms: () => phoneSms,
            voice: () => phoneVoice,
            localeOf: async (userId) => (await accountUsers.preferredLocaleOf(userId)) ?? null,
          },
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          allowedRoles: selfGrant,
          audit: async (event): Promise<void> => {
            await requireEmitter("--preference-routes").emit(
              auditEntry({
                id: randomUUID(),
                tenantId: event.tenantId,
                occurredAt: event.at,
                operation: event.operation,
                entity: "User",
                entityId: event.userId,
                actor: auditActor({ userId: event.userId }),
                after: { roles: event.roles, hadNumber: event.hadNumber },
              }),
            );
          },
        }),
      );
      // The language a person's emails and texts are written in (ADR-0572), written by the console
      // when they change its language; same page, same grant.
      extraRouteList.push(
        ...buildAccountLanguageRoutes({
          store: accountUsers,
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          allowedRoles: selfGrant,
        }),
      );
      // Notifications on this device (ADR-0579), on the same page and under the same grant. Turning a
      // browser on is recorded before it lands and turning one off after; the endpoint, which
      // identifies one browser, is not in the row — only the push service it is on.
      if (pushSubscriptionStore !== undefined) {
        const webPush = senderWiring.report.webPush;
        const pushUsers = new PostgresUserStore(conn, userStoreOptions);
        const pushStore = pushSubscriptionStore;
        const testClient =
          webPush !== null
            ? new WebPushClient({ keys: webPush.keys, subject: webPush.subject })
            : null;
        extraRouteList.push(
          ...buildPushSubscriptionRoutes({
            store: pushStore,
            principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
            allowedRoles: selfGrant,
            applicationServerKey: webPush?.keys.publicKey ?? null,
            allowLoopbackEndpoints: webPush?.allowLoopbackEndpoints ?? false,
            userStatus: async (userId) => (await pushUsers.getById(userId))?.status ?? null,
            audit: async (event): Promise<void> => {
              await requireEmitter("--preference-routes").emit(
                auditEntry({
                  id: randomUUID(),
                  tenantId: event.tenantId,
                  occurredAt: event.at,
                  operation: event.operation,
                  entity: "User",
                  entityId: event.userId,
                  actor: auditActor({ userId: event.userId }),
                  after: { roles: event.roles, pushService: event.pushService },
                }),
              );
            },
            testSend:
              webPush !== null && testClient !== null
                ? async (tenantId, userId, locale) => {
                    const subscriptions = await pushStore.listFor(tenantId, userId);
                    const fan = await fanOutWebPush(
                      {
                        transport: testClient,
                        subscriptions: pushStore,
                        allowLoopbackEndpoints: webPush.allowLoopbackEndpoints,
                      },
                      tenantId,
                      subscriptions,
                      webPushPayload(noticeLanguageOf(locale) ?? "en", "/account/notifications"),
                      "normal",
                    );
                    return {
                      devices: subscriptions.length,
                      delivered: fan.delivered,
                      gone: fan.gone,
                      failed: fan.retryable + fan.rejected,
                    };
                  }
                : null,
          }),
        );
      }
      // A phone app's device token (ADR-0624), on the same page, grant and audit terms as a browser.
      // The token is never in the row or a response — only its provider, and a listing's last six
      // characters.
      if (deviceTokenStore !== undefined) {
        const deviceStore = deviceTokenStore;
        const deviceUsers = new PostgresUserStore(conn, userStoreOptions);
        const nativePush = senderWiring.report.nativePush;
        const nativeSender = senderWiring.registry.for("push_mobile");
        extraRouteList.push(
          ...buildDeviceTokenRoutes({
            store: deviceStore,
            principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
            allowedRoles: selfGrant,
            provider: nativePush,
            userStatus: async (userId) => (await deviceUsers.getById(userId))?.status ?? null,
            // A token moving from another person tells them, in the move's own transaction (ADR-0633).
            // The email copy's language is read here, before the move's transaction (ADR-0641).
            onTakenOver: async (tenantId) => {
              const notices = automationNoticeStore();
              // Refused only when a token actually moves, as before: a registration with no
              // previous holder needs no notice store.
              if (notices === null)
                return async () => {
                  throw new Error("a device-moved notice needs the notification store");
                };
              const record = await notices.prepareForTenant(tenantId);
              return async (tx, move): Promise<void> => {
                await record(
                  tx,
                  buildDeviceTokenMovedDispatch(
                    move.tenantId,
                    {
                      deviceId: move.deviceId,
                      provider: move.provider,
                      tokenEnding: move.token.slice(-6),
                      previousUserId: move.previousUserId,
                    },
                    new Date().toISOString(),
                  ),
                );
              };
            },
            audit: async (event): Promise<void> => {
              await requireEmitter("--preference-routes").emit(
                auditEntry({
                  id: randomUUID(),
                  tenantId: event.tenantId,
                  occurredAt: event.at,
                  operation: event.operation,
                  entity: "User",
                  entityId: event.userId,
                  actor: auditActor({ userId: event.userId }),
                  after: { roles: event.roles, provider: event.provider },
                }),
              );
            },
            testSend:
              nativePush !== null && nativeSender instanceof NativePushChannelSender
                ? async (tenantId, userId, locale) => {
                    const tokens = await deviceStore.listFor(tenantId, userId, nativePush);
                    const fan = await fanOutNativePush(
                      nativeSender.options,
                      {
                        dispatchId: `device_test_${randomUUID()}`,
                        tenantId,
                        // The sender's own channel: a test send is not a dispatch, and no ledger row
                        // or notification channel is addressed by it.
                        channel: nativeSender.channel,
                        templateId: "device_test",
                        locale: locale ?? "en",
                        recipientAddress: userId,
                        attemptNumber: 1,
                        content: null,
                      },
                      tokens,
                    );
                    return {
                      devices: tokens.length,
                      delivered: fan.delivered,
                      gone: fan.gone,
                      failed: fan.failed,
                    };
                  }
                : null,
          }),
        );
      }
      if (options.preferenceAdminRoles.length === 0) {
        // Not a refusal — the self-service surface is the point and works without it — but worth one
        // line, because a deployment expecting support staff to fix somebody's preferences gets a
        // route that is not mounted rather than a 403.
        console.info(
          "[preferences] no --preference-admin-role: the on-behalf route is not mounted",
        );
      }
    }
  }
  // Feature flags (ADR-0489): the first evaluator the workspace has ever served. The three stores read
  // the same tables the SLO loop's kill switches are written to, so a switch recorded on a breach
  // withholds its flag here. `cli.ts` has already refused this on `--store memory` and without
  // `--flag-environment`, so both are established by the time this runs.
  if (options.flagRoutes && conn !== undefined && options.flagEnvironment !== null) {
    extraRouteList.push(
      ...buildFlagRoutes({
        source: {
          flags: new PostgresFeatureFlagStore(conn, schemaOpt),
          rules: new PostgresTargetingRuleStore(conn, schemaOpt),
          killSwitches: new PostgresKillSwitchStore(conn, schemaOpt),
        },
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        environment: options.flagEnvironment,
        evaluateRoles: new Set(options.flagEvaluateRoles),
        adminRoles: new Set(options.flagAdminRoles),
        // Recorded before each write; `emit` throwing is the refusal the route turns into a 503.
        audit:
          options.flagAdminRoles.length === 0
            ? null
            : async (event): Promise<void> => {
                await requireEmitter("--flag-admin-role").emit(
                  auditEntry({
                    id: randomUUID(),
                    tenantId: event.tenantId,
                    occurredAt: event.at,
                    operation: event.operation,
                    entity: event.entity,
                    entityId: event.entityId,
                    actor: auditActor({ userId: event.principalId }),
                    after: { ...event.after, roles: event.roles },
                  }),
                );
              },
      }),
    );
    console.info(
      formatFlagSurface({
        environment: options.flagEnvironment,
        evaluateRoles: options.flagEvaluateRoles,
        adminRoles: options.flagAdminRoles,
      }),
    );
  }
  // Agent identities and the autonomy rule (ADR-0501). The directory is built whenever a person can
  // manage agents, and handed to both gateway builds below so a per-tenant gateway authenticates the
  // same tokens and applies the same rule. With no `--agent-admin-role` there is no directory, so no
  // agent token is accepted — and the rule, which `buildOperateHttpServer` applies either way, refuses
  // any agent principal that reached a handler regardless.
  const agentStore =
    options.agentAdminRoles.length > 0 && conn !== undefined
      ? new PostgresAgentStore(conn, {
          ...schemaOpt,
          onUnreadable: (row) =>
            console.error(
              `[agents] meta.agents row ${row.identity ?? "(no id)"} is unreadable: ${row.detail}`,
            ),
        })
      : undefined;
  const agentDirectory: AgentDirectory | undefined =
    agentStore !== undefined ? new AgentDirectory(agentStore) : undefined;
  if (agentStore !== undefined && agentDirectory !== undefined) {
    const agentOperations = agentOperationIndex(manifestRouteSpecs(manifest));
    extraRouteList.push(
      ...buildAgentRoutes({
        store: agentStore,
        directory: agentDirectory,
        adminRoles: new Set(options.agentAdminRoles),
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        manifest,
        operations: agentOperations,
        // A company served an industry pack has its agents checked against the pack (ADR-0523,
        // closing ADR-0501's open question): the deployment's manifest does not declare its roles.
        ...(industryPackCatalog !== null
          ? {
              servedFor: async (tenantId: string) => {
                const served = await tenantServing.effectiveManifestFor(tenantId);
                return served === null
                  ? null
                  : {
                      manifest: served,
                      operations: agentOperationIndex(manifestRouteSpecs(served)),
                    };
              },
            }
          : {}),
        // Recorded before each change; `emit` throwing is the refusal the route turns into a 503.
        audit: async (event): Promise<void> => {
          await requireEmitter("--agent-admin-role").emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: event.at,
              operation: event.operation,
              entity: "Agent",
              entityId: event.agentId,
              actor: auditActor({ userId: event.principalId }),
              after: { ...event.after, roles: event.roles },
            }),
          );
        },
      }),
    );
    console.info(
      formatAgentSurface({ adminRoles: options.agentAdminRoles, index: agentOperations }),
    );
  }
  // SCIM user provisioning (ADR-0575). One store for both halves: Settings → SCIM, which a company
  // administrator uses through the gateway, and the `/scim/v2` interceptor mounted further down,
  // which a company's identity provider reaches with the company's own token. `cli.ts` refuses
  // `--scim` without a Postgres store and without a `--scim-admin-role`, so both are here when it is.
  const scimStore =
    options.scim && conn !== undefined
      ? new PostgresScimStore(conn, new PostgresUserStore(conn, userStoreOptions), {
          ...schemaOpt,
          onUnreadable: (row) =>
            console.error(
              `[scim] a member row ${row.identity ?? "(no id)"} is unreadable: ${row.detail}`,
            ),
        })
      : undefined;
  // The roles a company is served — its pack's or its own design's when it has one — which is what a
  // provisioned person's role is checked against, at the moment it is chosen and again when granted.
  const scimRolesFor = async (tenantId: string): Promise<ReadonlySet<string> | null> => {
    try {
      const served = await tenantServing.effectiveManifestFor(tenantId);
      return served === null ? null : new Set(Object.keys(served.roles ?? {}));
    } catch {
      return null;
    }
  };
  if (scimStore !== undefined) {
    extraRouteList.push(
      ...buildScimAdminRoutes({
        store: scimStore,
        adminRoles: new Set(options.scimAdminRoles),
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        rolesFor: scimRolesFor,
        platformAuthorityRoles: platformAuthorityRoles(options),
        // Recorded before each change; `emit` throwing is the refusal the route turns into a 503.
        audit: async (event): Promise<void> => {
          await requireEmitter("--scim").emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: new Date().toISOString(),
              operation: event.operation,
              // A role a group mapping moved is about the person (ADR-0580); a settings act is not.
              entity: event.subjectUserId !== undefined ? "User" : "ScimConnection",
              entityId: event.subjectUserId ?? null,
              actor: auditActor({ userId: event.principalId }),
              after: { ...event.after, roles: event.roles },
            }),
          );
        },
        // ADR-0580: a mapping removed may end sessions; this replica stops them at once.
        onSessionsEnded: (userId: string): void => {
          sessionStandingDirectory?.forget(userId);
        },
        // ADR-0602: a wide removal that stopped part-way answers 503; its cause is logged here, redacted
        // by shape (ADR-0474) so no stored value reaches the log.
        onError: (err: unknown): void => {
          console.error(
            `[scim] a group mapping removal stopped part-way: ${describeFaultError(err)}`,
          );
        },
      }),
    );
  }
  // The approval inbox and the run loop (ADR-0502). The inbox is built per gateway by
  // `buildOperateHttpServer` from this wiring; the runner reaches the AI guard and the boot gateway's
  // facts through holders filled further down, because both exist only after this point.
  const agentRunAssist: { value: AiAssist | null } = { value: null };
  const agentBootFacts: { value: AgentProposalGatewayFacts | null } = { value: null };
  let agentProposals: AgentProposalWiring | undefined;
  let agentRunner: AgentRunnerDeps | undefined;
  if (agentStore !== undefined && agentDirectory !== undefined && conn !== undefined) {
    const proposalStore = new PostgresAgentProposalStore(conn, {
      ...schemaOpt,
      currentTraceparent: () => serveTracing.tracing.currentTraceparent(), // ADR-0632
      onUnreadable: (row) =>
        console.error(
          `[agents] meta.agent_proposals row ${row.identity ?? "(no id)"} is unreadable: ${row.detail}`,
        ),
    });
    const runStore = new PostgresAgentRunStore(conn, {
      ...schemaOpt,
      onUnreadable: (row) =>
        console.error(
          `[agents] meta.agent_runs row ${row.identity ?? "(no id)"} is unreadable: ${row.detail}`,
        ),
    });
    // An act a person took is filed under them; one the agent took is filed as `system` with the
    // agent named in the reason, the shape ADR-0501 gave an agent's entity writes.
    const agentAuditEntry = (input: {
      readonly tenantId: string;
      readonly operation: string;
      readonly entity: string;
      readonly entityId: string | null;
      readonly agentId: string;
      readonly personId: string | null;
      readonly after: Readonly<Record<string, unknown>>;
      readonly at: string;
    }): Promise<void> =>
      requireEmitter("--agent-admin-role")
        .emit(
          auditEntry({
            id: randomUUID(),
            tenantId: input.tenantId,
            occurredAt: input.at,
            operation: input.operation,
            entity: input.entity,
            entityId: input.entityId,
            actor:
              input.personId !== null
                ? auditActor({ userId: input.personId })
                : auditActor({ kind: "system" }),
            after: { ...input.after, agentId: input.agentId },
            ...(input.personId === null ? { reason: `agent:${input.agentId}` } : {}),
          }),
        )
        .then(() => undefined);
    const wiringRoles = buildPrincipalWiring(apiKeys).principalRoles;
    agentProposals = {
      store: proposalStore,
      directory: agentDirectory,
      agentNames: async (tenantId) =>
        new Map((await agentStore.list(tenantId)).map((a) => [a.id, a.name] as const)),
      principalRoles: wiringRoles,
      adminRoles: new Set(options.agentAdminRoles),
      ttlHours: options.agentProposalTtlHours,
      linkOrigin: (traceparent) => void serveTracing.tracing.addLink(traceparent), // ADR-0632
      audit: (e) =>
        agentAuditEntry({
          tenantId: e.tenantId,
          operation: e.operation,
          entity: "AgentProposal",
          entityId: e.proposalId,
          agentId: e.agentId,
          personId: e.personId,
          after: e.after,
          at: e.at,
        }),
    };
    const proposalWiring = agentProposals;
    agentRunner = {
      agents: agentStore,
      directory: agentDirectory,
      runs: runStore,
      get assist() {
        return agentRunAssist.value;
      },
      // A tenant serving its own activated manifest is worked on through its own gateway — the job
      // runner's reason (`resolveTenantServing` below).
      surfaceFor: async (tenantId) => {
        const cache = gatewayCache;
        const boot = agentBootFacts.value;
        if (cache !== null) {
          const served = await cache.serverFor(tenantId);
          if (served.kind === "server") {
            const facts = served.server.agentFacts;
            return facts === null
              ? { kind: "unavailable", reason: "no agent facts" }
              : { kind: "facts", facts };
          }
          if (served.kind !== "none") {
            return {
              kind: "unavailable",
              reason: `this tenant's own activated manifest cannot be served (${served.reason})`,
            };
          }
        }
        return boot === null
          ? { kind: "unavailable", reason: "the gateway is not built yet" }
          : { kind: "facts", facts: boot };
      },
      proposals: proposalWiring,
      audit: (e) =>
        agentAuditEntry({
          tenantId: e.tenantId,
          operation: e.operation,
          entity: "Agent",
          entityId: e.agentId,
          agentId: e.agentId,
          personId: e.personId,
          after: { ...e.after, ...(e.runId !== null ? { runId: e.runId } : {}) },
          at: e.at,
        }),
      onError: (err, where) =>
        console.error(
          `[agents] run ${where.runId} of agent ${where.agentId} in tenant ${where.tenantId} failed`,
          err,
        ),
    };
    extraRouteList.push(
      ...buildAgentRunRoutes({
        runner: agentRunner,
        store: agentStore,
        directory: agentDirectory,
        adminRoles: new Set(options.agentAdminRoles),
        principalRoles: wiringRoles,
        schedulerRunning: options.agentRuns,
        onRunError: (err) => console.error("[agents] a manual run failed", err),
      }),
    );
  }
  // The platform user registry (ADR-0335). Neither `meta.users` nor `meta.user_tenant_membership`
  // had a writer, while 42 catalogued columns reference the former NOT NULL ON DELETE RESTRICT —
  // ten on tables with a live writer — and every notification audience resolved to the empty set.
  if (options.platformUserRoutes) {
    if (conn === undefined) {
      console.warn(
        "[platform-users] --platform-user-routes requires a Postgres store (--store pg); skipping",
      );
    } else if (options.platformUserRoles.length === 0) {
      console.warn(
        "[platform-users] --platform-user-routes is on with no --platform-user-role: every request" +
          " will be refused",
      );
    } else {
      const emitter = requireEmitter("--platform-user-routes");
      const platformAuthority = platformAuthorityRoles(options);
      console.info(
        `[platform-users] a membership naming a platform role (${[...platformAuthority].sort().join(", ") || "none declared"})` +
          " can be granted only by a principal holding that role (H-04)",
      );
      extraRouteList.push(
        ...buildPlatformUserRoutes({
          store: new PostgresUserStore(conn, userStoreOptions),
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          adminRoles: new Set(options.platformUserRoles),
          // H-04: derived from every platform-scoped role flag through a total map, so the grant
          // route cannot hand out an authority its caller does not already hold.
          platformAuthorityRoles: platformAuthority,
          // A suspension or retirement is enforced per request by the standing check; dropping this
          // process's cached standing makes it bite here at once rather than after the TTL.
          onUserStatusChanged: (userId: string): void => {
            sessionStandingDirectory?.forget(userId);
          },
          // ADR-0479: a provision may name an id the identity cache holds as absent, and a status
          // move is a write to the row it reads, so the cached label goes on this replica at once.
          onUserIdentityChanged: (userId: string): void => {
            userIdentity?.evict(userId);
          },
          // ADR-0525: a membership turning active may cross the company's user band; recount it.
          ...(moduleBilling !== null
            ? { onMembershipActivated: moduleBilling.onCompanyChanged }
            : {}),
          // Which roles the tenant being granted into actually declares. The grant boundary is the
          // only place that question has both halves in hand, and a boot census over existing
          // memberships could not stand in for it: `meta.user_tenant_membership` carries one
          // `ALL`-scope isolation policy and no platform read arm, so a non-owner session reads
          // **zero rows** and the survey would report a clean deployment because it could see
          // nothing — ADR-0333's silent-zero class.
          //
          // `null` is the honest answer wherever this process cannot name the set the tenant is
          // *served*, and it is reached two ways rather than one. Both matter, because a warning
          // naming a role the tenant's own pack declares perfectly well is a remedy that cannot
          // work, which ADR-0334 ranks below saying nothing.
          roleDirectory: async (tenantId: string): Promise<ReadonlySet<string> | null> => {
            // Without per-tenant serving every tenant is served this one, so the boot set is
            // authoritative for all of them — no store read, and the common case pays nothing.
            if (!options.perTenantManifests) return manifestRoleNames;
            // The served manifest, resolved, from the same resolver the gateway cache builds with
            // (ADR-0523): a company assigned an industry pack is served the pack's roles, and a
            // warning naming `store_manager` as undeclared for a retail company would be a remedy
            // that cannot work. `null` — an unparseable or unresolvable stored design — is the claim
            // *this process cannot name the set this tenant is served*, which the cache will refuse
            // to build anyway (ADR-0368); a throw here would surface as a failed membership grant
            // rather than as the warning the directory exists to produce.
            try {
              const served = await tenantServing.effectiveManifestFor(tenantId);
              return served === null ? null : new Set(Object.keys(served.roles ?? {}));
            } catch {
              return null;
            }
          },
          // Required rather than optional: every route here mints a principal or grants it a role
          // inside a tenant, so it is ADR-0313's privileged-write class without exception.
          //
          // `tenantId` is the tenant the act is *about* — null for a bare user write, which is
          // platform scope since ADR-0331 made the column nullable — and never the caller's: a
          // platform operator provisions into tenants they are not a member of, so recording their
          // own tenant would file the grant under the wrong one.
          audit: async (event): Promise<void> => {
            await emitter.emit(
              auditEntry({
                id: randomUUID(),
                tenantId: event.tenantId,
                occurredAt: event.at,
                operation: event.operation,
                // A refused row carries the attempted operation in `detail.attempted`, so it is
                // filed against whichever entity the attempt was about: a reader counting refusals
                // against their pair needs both on the same entity.
                entity:
                  event.operation === MEMBERSHIP_GRANTED_OPERATION ||
                  event.operation === MEMBERSHIP_TRANSITIONED_OPERATION ||
                  (event.operation === REGISTRY_REFUSED_OPERATION &&
                    typeof event.detail["attempted"] === "string" &&
                    event.detail["attempted"].startsWith("platform.membership"))
                    ? "UserTenantMembership"
                    : "User",
                entityId: event.subjectUserId,
                actor: auditActor({ userId: event.principalId }),
                after: { roles: event.roles, ...event.detail },
              }),
            );
          },
        }),
      );
      console.info(
        `[platform-users] registry routes mounted for roles: ${options.platformUserRoles.join(", ")}`,
      );
    }
  }
  // The incident lifecycle over HTTP (ADR-0486). Until this, nothing could triage, advance or close
  // an incident: the only reachable edge was the declarer's own `declared -> cancelled`, so a sev1 or
  // sev2 taken by hand could never be closed. `cli.ts` refuses the flag under --store memory, so a
  // connection is here whenever a role is.
  if (options.incidentRoles.length > 0 && conn !== undefined) {
    const emitter = requireEmitter("--incident-role");
    const incidentStore = new PostgresIncidentStore(conn);
    extraRouteList.push(
      ...buildIncidentRoutes({
        engine: new PersistentIncidentEngine({ conn, store: incidentStore }),
        store: incidentStore,
        postmortems: new PostgresPostmortemStore(conn),
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        roles: new Set(options.incidentRoles),
        // Platform scope, always: an incident may name many tenants or none, and filing the act
        // under the operator's own tenant would file it under an arbitrary one (ADR-0331).
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: null,
              occurredAt: event.at,
              operation: event.operation,
              // A postmortem act is about the postmortem (null for a draft whose id is not minted
              // yet); every other act, a refusal included, is about the incident.
              entity: event.operation.startsWith("platform.postmortem")
                ? "IncidentPostmortem"
                : "Incident",
              entityId: event.operation.startsWith("platform.postmortem")
                ? event.postmortemId
                : event.incidentId,
              actor: auditActor({ userId: event.principalId }),
              after: {
                roles: event.roles,
                incidentId: event.incidentId,
                postmortemId: event.postmortemId,
                ...event.detail,
              },
            }),
          );
        },
      }),
    );
    console.info(
      `[incident] lifecycle routes mounted under /v1/platform/incidents for roles: ${options.incidentRoles.join(", ")}`,
    );
  }
  // Drug track-and-trace reporting (ADR-0543): the console's view of the outbox. A requeue is
  // recorded in the tenant's own audit scope before it lands.
  if (trackTrace !== null) {
    const emitter = requireEmitter("--track-trace");
    extraRouteList.push(
      ...buildTrackTraceRoutes({
        store: trackTrace.store,
        transports: trackTrace.transports,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        roles: new Set(options.trackTraceRoles),
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: event.at,
              operation: TRACK_TRACE_REQUEUED_OPERATION,
              entity: "TrackTraceEvent",
              entityId: event.eventId,
              actor: auditActor({ userId: event.principalId }),
              after: event.detail,
            }),
          );
        },
      }),
    );
  }
  // Bank feeds (ADR-0616): connect, link, sync now, disconnect.
  if (bankFeeds !== null) {
    const bankFeedEmitter = requireEmitter("--bank-feeds");
    extraRouteList.push(
      ...buildBankFeedRoutes({
        service: bankFeeds.service,
        providers: [...bankFeeds.wiring.providers.values()],
        adminRoles: new Set(options.bankFeedAdminRoles),
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        readBankAccount: async (tenantId, id) => {
          const resolved = await bankFeeds.accessFor(tenantId, {
            kind: "bank_feed",
            operation: "sync_now",
            syncId: randomUUID(),
          });
          return resolved.kind === "access" ? resolved.access.read("BankAccount", id) : null;
        },
        // ADR-0660: each change is recorded in the tenant's own audit scope before it is made, and
        // refused 503 when it cannot be (ADR-0313). The event carries ids and the provider's name only.
        audit: async (event): Promise<void> => {
          await bankFeedEmitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: event.at,
              operation: event.operation,
              entity: event.entity,
              entityId: event.entityId,
              actor: auditActor({ userId: event.personId }),
              after: { ...event.detail },
            }),
          );
        },
      }),
    );
  }
  // Settings → Payment gateway (ADR-0622): what is connected, and re-sync a window. Recorded in the
  // tenant's own audit scope before the watermark moves; the run is enqueued through the job's own
  // queue, so the worker runs it under the job's limits and its writes carry the job's origin.
  // Set once the job worker is built below (ADR-0630): a re-sync asks it before enqueueing a run.
  let paymentSyncWorkerHere = false;
  if (options.paymentGatewaySync && conn !== undefined) {
    const emitter = requireEmitter("--payment-gateway-sync");
    const resyncConn = conn;
    extraRouteList.push(
      ...buildPaymentGatewayRoutes({
        store: new PostgresPaymentGatewayStore(conn, schemaOpt),
        adminRoles: new Set(options.adminRoles),
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: event.at,
              operation: PAYMENT_GATEWAY_RESYNC_OPERATION,
              entity: "PaymentGateway",
              entityId: event.provider,
              actor: auditActor({ userId: event.personId }),
              before: { ...event.from },
              after: { ...event.to, requestId: event.requestId },
            }),
          );
        },
        // ADR-0639: another worker counts only while its poll loop is beating, read from
        // meta.job_worker_heartbeats on the database's clock — not from a past claim.
        worker: async (tenantId) =>
          decideResyncWorker({
            workerHere: paymentSyncWorkerHere,
            jobRunsHere: (await jobsRunningFor(tenantId)).some(
              (j) => j.id === "erp-core-payment-gateway-sync",
            ),
            liveElsewhere: () =>
              liveJobWorker(resyncConn, "erp-core-payment-gateway-sync", schemaOpt),
            onError: (err) =>
              console.error(
                "[payment-gateway] could not read whether a worker serves the sync",
                err,
              ),
          }),
        enqueueRun: async (tenantId, requestId, claimant) => {
          const job = (await jobsRunningFor(tenantId)).find(
            (j) => j.id === "erp-core-payment-gateway-sync",
          );
          if (job === undefined)
            return {
              kind: "not_enqueued",
              reason: "erp-core-payment-gateway-sync does not run for this company here",
            };
          try {
            const r = await enqueueJobRunNow(resyncConn, {
              job,
              tenantId,
              now: new Date().toISOString(),
              requestKey: requestId,
              ...schemaOpt,
              originTraceparent: serveTracing.tracing.currentTraceparent(), // ADR-0640
            });
            return { kind: "enqueued", runId: r.runId, claimant };
          } catch (err) {
            console.error("[payment-gateway] a re-sync run could not be enqueued", err);
            return {
              kind: "not_enqueued",
              reason: "the run could not be enqueued; the next scheduled run reads the window",
            };
          }
        },
      }),
    );
  }
  // Outbound integrations (ADR-0567): Settings → Integrations. Every change is recorded in the
  // tenant's own audit scope before it lands.
  if (integrations !== null) {
    const emitter = requireEmitter("--integrations");
    extraRouteList.push(
      ...buildIntegrationRoutes({
        store: integrations.store,
        service: integrations.service,
        secret: integrations.secret,
        policy: integrations.policy,
        recordEvents: producibleEntityEventNames(manifest),
        platformEvents: producedPlatformEventsFor({
          tenantConsole: options.platformAdmin && conn !== undefined,
          designs: manifestStore !== null,
          stripeWebhook: webhookRoute !== undefined,
          // The integrity proof's verdict rows and the access-review seals (ADR-0641), each mounted
          // under the same conditions as its block below.
          integrityProof:
            (options.integrityProofConfig !== null || options.integrityProof) &&
            conn !== undefined &&
            auditConfig !== null &&
            (options.integrityProofConfig === null ||
              (await loadIntegrityProofConfig(options.integrityProofConfig)).recordVerdict),
          accessReviews: options.accessReviewsConfig !== null && conn !== undefined,
        }),
        // A declared report's scheduled webhook delivery is sent as `report.delivered` (ADR-0628).
        ...(options.reportSchedules && options.reportBuilder
          ? { extraEvents: [DECLARED_REPORT_WEBHOOK_EVENT] }
          : {}),
        consoleUrl: options.consoleUrl,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        roles: new Set(options.adminRoles),
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: event.at,
              operation: event.operation,
              entity: "WebhookEndpoint",
              entityId: event.endpointId,
              actor: auditActor({ userId: event.principalId }),
              after: event.detail,
            }),
          );
        },
      }),
    );
  }
  // A company's own email domain and SMS sender (ADR-0587): Settings → Email and SMS sender. Every
  // change is recorded in the company's own audit scope before it lands, and the drain's cache is
  // told, so the next dispatch is sent from what the console now shows.
  if (messageSenders !== null) {
    const emitter = requireEmitter("--message-senders");
    const ses = senderWiring.platform.ses;
    const twilio = senderWiring.platform.twilio;
    extraRouteList.push(
      ...buildMessageSenderRoutes({
        store: messageSenders.store,
        ses:
          ses === null
            ? null
            : new SesIdentityClient({
                region: ses.region,
                credentials: ses.credentials,
                ...(ses.baseUrl !== null ? { baseUrl: ses.baseUrl } : {}),
              }),
        twilio: new TwilioAccountChecker(
          twilio?.baseUrl !== null && twilio?.baseUrl !== undefined
            ? { baseUrl: twilio.baseUrl }
            : {},
        ),
        platformTwilio:
          twilio === null
            ? null
            : {
                accountSid: twilio.accountSid,
                authUser:
                  twilio.credential.kind === "api_key"
                    ? twilio.credential.apiKeySid
                    : twilio.accountSid,
                authSecret:
                  twilio.credential.kind === "api_key"
                    ? twilio.credential.apiKeySecret
                    : twilio.credential.authToken,
              },
        platform: {
          emailConfigured: ses !== null,
          platformEmailDomain:
            ses === null
              ? null
              : ses.fromAddress.slice(ses.fromAddress.lastIndexOf("@") + 1).toLowerCase(),
          smsConfigured: twilio !== null,
          subaccountSealing: messageSenders.secret !== null,
        },
        secret: messageSenders.secret,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        roles: new Set(options.adminRoles),
        platformRoles: new Set(options.platformAdminRoles),
        onChanged: (tenantId) => messageSenders.directory.forget(tenantId),
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: event.at,
              operation: event.operation,
              entity: "TenantMessageSender",
              entityId: event.tenantId,
              actor: auditActor({ userId: event.principalId }),
              after: event.detail,
            }),
          );
        },
      }),
    );
  }
  // Setting a password over HTTP, which until now only a shell could do.
  //
  // Built from the **same** `credentialAuth.material` the login interceptor below is built from,
  // which is what makes `pepper_absent` and `pepper_refused` unreachable on these routes by
  // construction rather than by a check: a deployment with no usable pepper has no login, and a
  // gateway route cannot be reached without one. The store is constructed here and reused there,
  // because two `PostgresCredentialStore` instances over one connection would be two spellings of
  // the same four statements.
  const credentialStore =
    credentialAuth?.ok === true && conn !== undefined
      ? new PostgresCredentialStore(conn, schemaOpt)
      : null;
  // ADR-0479: a rotated pepper writes `k<N>$` hashes, which a database applied before that segment
  // existed refuses 23514 on every password set and every login re-hash — and the reconciler does
  // not plan that widening (a pattern CHECK), so the live predicate is asked here, once, at boot.
  if (credentialAuth?.ok === true && conn !== undefined) {
    const hashSchema = options.schema ?? "meta";
    const hashAdmission = await probeCredentialHashAdmission(conn, {
      schema: hashSchema,
      pepperVersion: pepperRingOf(credentialAuth.material.pepper).version,
    });
    const hashLine = formatCredentialHashAdmission(hashAdmission);
    if (!CREDENTIAL_HASH_ADMISSION_MAY_SERVE[hashAdmission.verdict]) {
      console.error(hashLine);
      console.error(credentialHashAdmissionRemedy(hashSchema, hashAdmission));
      throw new Error(
        `--credential-login cannot be served: ${hashAdmission.detail}; run the ALTER pair above as the` +
          " schema owner, or set CREDENTIAL_PEPPER_VERSION back to the version the stored hashes use",
      );
    }
    if (hashAdmission.verdict === "admits" || hashAdmission.verdict === "not_applicable") {
      console.info(hashLine);
    } else {
      console.warn(hashLine);
    }
  }
  // Resolved once, here, although the login that also enforces it is wired much further down.
  // Parsing it twice would be two results for one policy, and the lockout is the one input where
  // the two surfaces disagreeing is the whole defect: the credential route verifies a password
  // against the same column the login locks on, so a route honouring a different threshold would
  // be a door the lock does not cover. It depends on CLI options alone, so hoisting costs nothing.
  const loginLockout = parseLoginLockout(
    options.loginLockoutAttempts ?? DEFAULT_LOGIN_LOCKOUT_ATTEMPTS,
    options.loginLockoutSeconds ?? DEFAULT_LOGIN_LOCKOUT_SECONDS,
  );
  // One admission for every password verification in the process, for the lockout's reason: the
  // login and the credential routes run scrypt on the one libuv pool, so two caps would not bound it.
  const loginAdmission = new LoginAdmission(defaultLoginAdmissionPolicy());
  if (credentialAuth?.ok === true && credentialStore !== null) {
    const emitter = requireEmitter("--credential-login");
    extraRouteList.push(
      ...buildCredentialRoutes({
        store: credentialStore,
        pepper: credentialAuth.material.pepper,
        minPasswordLength: options.minPasswordLength ?? DEFAULT_MIN_PASSWORD_LENGTH,
        // The write that ends a person's sessions has committed; dropping this process's cached
        // standing is what makes it bite here at once rather than after the TTL.
        onSessionsEnded: (userId: string): void => {
          sessionStandingDirectory?.forget(userId);
        },
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        adminRoles: new Set(options.credentialAdminRoles),
        // ADR-0479: a reset without the current password is a takeover of every grant the subject
        // holds, so it is refused when the subject holds a platform authority the caller does not.
        // `credentialStore` is non-null only with a connection, so the reject is unreachable; it is
        // there so the reader fails closed (a 503) rather than answering "no memberships".
        subjectMemberships: (userId: string) =>
          conn === undefined
            ? Promise.reject(new Error("no Postgres connection"))
            : new PostgresUserStore(conn, schemaOpt).membershipsOfUser(userId),
        platformAuthorityRoles: platformAuthorityRoles(options),
        // Required for the same reason the registry's is: both acts replace the one credential a
        // person authenticates with, so the record goes before the write and an unrecordable one
        // is refused (ADR-0313).
        //
        // `event.tenantId` is passed through and is deliberately different per route — null for an
        // operator setting someone else's (a credential is the user's, not any one membership's)
        // and the caller's own tenant for a self-service change, so that tenant's auditor can read
        // it. Neither is the operator's tenant.
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: event.at,
              operation: event.operation,
              entity: "User",
              entityId: event.subjectUserId,
              actor: auditActor({ userId: event.principalId }),
              // `after` and never `before`: the only thing that changed is the one value that must
              // not be recorded, so the payload carries the act's own facts and nothing derived
              // from the password.
              after: { roles: event.roles, ...event.detail },
            }),
          );
        },
        // The login's reservation, read a second time rather than written a second time: the same
        // store methods under the same hoisted policy, so a wrong password at either door advances
        // one counter toward one lock, counted before it is verified at both.
        attempts: {
          reserve: async (userId): Promise<boolean> => {
            const r = await credentialStore.reserveAttempt(
              userId,
              loginLockout.attempts,
              loginLockout.seconds,
            );
            if (r.reserved && r.lockedUntil !== null) {
              console.warn(
                `[auth] user ${userId} locked until ${r.lockedUntil}` +
                  ` after ${r.failedAttempts.toString()} consecutive failures` +
                  " (password change)",
              );
            }
            return r.reserved;
          },
          release: (userId) => credentialStore.releaseAttempt(userId, loginLockout.attempts),
        },
        admission: loginAdmission,
      }),
    );
    console.info(
      options.credentialAdminRoles.length > 0
        ? "[auth] credential routes mounted: POST /v1/account/password and POST /v1/account/logout" +
            ` (self) and POST /v1/platform/users/{id}/credential for roles: ${options.credentialAdminRoles.join(", ")}`
        : "[auth] credential routes mounted: POST /v1/account/password and POST /v1/account/logout" +
            " (self) only — no --credential-admin-role, so setting another user's password still" +
            " needs 'operate-server set-credential' and a shell",
    );
    console.info(
      `[auth] new passwords must be at least ${(options.minPasswordLength ?? DEFAULT_MIN_PASSWORD_LENGTH).toString()}` +
        " characters; checked when one is set, never at login, so an existing shorter password" +
        " works until it is changed",
    );
  }
  // The single sign-on configuration route (ADR-0490). `--oidc-login` implies `--credential-login`,
  // which implies a Postgres store, so the connection and the credential store are both here.
  if (
    oidcLogin?.ok === true &&
    oidcIssuers !== null &&
    conn !== undefined &&
    credentialStore !== null
  ) {
    const emitter = requireEmitter("--oidc-admin-role");
    const oidcSecret = oidcLogin.secret;
    extraRouteList.push(
      ...buildOidcAdminRoutes({
        providers: new PostgresOidcProviderStore(conn, schemaOpt),
        issuers: oidcIssuers,
        resolveTenant: (ref) => credentialStore.resolveTenant(ref),
        secret: oidcSecret,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        adminRoles: new Set(options.oidcAdminRoles),
        // Filed under the tenant the provider belongs to, so that tenant's auditor can read who
        // pointed its sign-in at which issuer. The client secret never reaches the payload.
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: new Date().toISOString(),
              operation: event.operation,
              entity: "TenantOidcProvider",
              entityId: event.tenantId,
              actor: auditActor({ userId: event.principalId }),
              after: { roles: event.roles, ...event.detail },
            }),
          );
        },
      }),
    );
  }
  // The tenant's own SAML configuration routes (ADR-0576), behind `--saml-admin-role`.
  if (samlSp?.ok === true && conn !== undefined && credentialStore !== null) {
    const emitter = requireEmitter("--saml-admin-role");
    extraRouteList.push(
      ...buildSamlAdminRoutes({
        sp: samlSp.sp,
        providers: new PostgresSamlProviderStore(conn, schemaOpt),
        keySealing: samlKeySecret,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        adminRoles: new Set(options.samlAdminRoles),
        // Filed under the tenant whose sign-in it changes, by the person who changed it.
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: event.tenantId,
              occurredAt: new Date().toISOString(),
              operation: event.operation,
              entity: "TenantSamlProvider",
              entityId: event.tenantId,
              actor: auditActor({ userId: event.principalId }),
              after: { roles: event.roles, ...event.detail },
            }),
          );
        },
      }),
    );
  }
  // Service-provider-initiated Single Logout (ADR-0581): the web app's sign-out asks this first, and
  // it answers `redirectUrl: null` (ending nothing) wherever logout cannot reach the identity provider.
  if (samlSp?.ok === true && conn !== undefined && credentialStore !== null) {
    extraRouteList.push(
      ...buildSamlLogoutRoutes({
        sp: samlSp.sp,
        providers: new PostgresSamlProviderStore(conn, schemaOpt),
        keySealing: samlKeySecret,
        endSessions: async (userId): Promise<boolean> => {
          const epoch = await credentialStore.endSessions(userId);
          sessionStandingDirectory?.forget(userId);
          return epoch !== null;
        },
        audit: auditEmitter !== null ? buildSamlLoginAuditRecorder(auditEmitter) : null,
        onError: (err) => console.error("[auth] saml logout failure", err),
      }),
    );
  }
  // Public access requests and the operator's one-click approval (ADR-0464). The CLI refuses the
  // flag without a Postgres store, `--credential-login`, `--platform-admin`, `--platform-user-routes`
  // and `--credential-admin-role`, so reaching the mount means every store below exists; the
  // remaining guard is the credential material, which the login resolved above.
  let accessRequestIntake: ReturnType<typeof buildAccessRequestIntake> | null = null;
  let accessRequestSweeper: AccessRequestSweeper | null = null;
  if (
    options.accessRequestRoutes &&
    conn !== undefined &&
    credentialAuth?.ok === true &&
    credentialStore !== null
  ) {
    const resolution = resolveAccessRequestIntake(process.env);
    if (resolution.kind === "refused") {
      // Refused rather than treated as closed: an operator who set some of the three meant to open
      // the intake, and a closed one would be found out from a customer's 503.
      console.error(`[access-request] ${resolution.reason}`);
      throw new Error(`--access-request-routes cannot be served: ${resolution.reason}`);
    }
    const emitter = requireEmitter("--access-request-routes");
    const accessRequests = new PostgresAccessRequestStore(conn, schemaOpt);
    const pepper = credentialAuth.material.pepper;
    extraRouteList.push(
      ...buildAccessRequestRoutes({
        store: accessRequests,
        tenants: new PostgresTenantStore(conn),
        users: new PostgresUserStore(conn, userStoreOptions),
        credentials: credentialStore,
        settings: new PostgresSettingsStore(conn, options.schema ?? undefined),
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        platformAdminRoles: new Set(options.platformAdminRoles),
        platformUserRoles: new Set(options.platformUserRoles),
        credentialAdminRoles: new Set(options.credentialAdminRoles),
        platformAuthorityRoles: platformAuthorityRoles(options),
        // A tenant created now has no activated manifest of its own, so it is served the
        // deployment's; that is the set its first admin's role has to be declared in.
        newTenantRoles: manifestRoleNames,
        defaultPrimaryRole: options.accessRequestRole,
        minPasswordLength: options.minPasswordLength ?? DEFAULT_MIN_PASSWORD_LENGTH,
        hashPassword: async (password, accountKey): Promise<string | null> => {
          const admission = await loginAdmission.enter(accountKey);
          if (!admission.admitted) return null;
          try {
            return await hashPassword(password, pepper);
          } finally {
            admission.release();
          }
        },
        contactEmailKey: {
          key: deriveAccessRequestContactKey(new TextEncoder().encode(pepper.pepper)),
          pepperVersion: pepper.version,
        },
        audit: async (event): Promise<void> => {
          await emitter.emit(
            auditEntry({
              id: randomUUID(),
              tenantId: null,
              occurredAt: event.at,
              operation: event.operation,
              entity: "AccessRequest",
              entityId: event.requestId,
              actor: auditActor({ userId: event.principalId }),
              after: { roles: event.roles, ...event.detail },
            }),
          );
        },
        recordCreation: recordTenantCreation,
        provisionStarterChart,
        starterChartActingRoles: options.jobActorRoles,
        onUnreadable: (row) =>
          console.error(
            `[access-request] row ${row.identity ?? "(no id)"} is unreadable and was left out of the page: ${row.detail}`,
          ),
        onApproved: (requestId, slug) =>
          console.info(`[access-request] approved ${requestId} as tenant ${slug}`),
        // ADR-0525: an approved company starts a 30-day ERP Core trial. Never throws — Stripe being
        // down records a pending step the module-billing scheduler retries.
        ...(moduleBilling !== null
          ? {
              startTrial: (input: { readonly tenantId: string; readonly userId: string }) =>
                moduleBilling.trials.start(input),
            }
          : {}),
      }),
    );
    accessRequestIntake = buildAccessRequestIntake({
      store: accessRequests,
      terms: resolution.kind === "open" ? resolution.terms : null,
      maxPending: options.accessRequestMaxPending,
      ttlHours: options.accessRequestTtlHours,
      retentionDays: options.accessRequestRetentionDays,
      window: new SubmissionWindow(ACCESS_REQUEST_SUBMISSIONS_PER_MINUTE),
      onSubmitted: (id, pendingNow) =>
        console.info(`[access-request] new request ${id} (pending now ${pendingNow.toString()})`),
      onError: (err) =>
        console.error(
          `[access-request] intake store failure: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
    accessRequestSweeper = new AccessRequestSweeper({
      store: accessRequests,
      retentionDays: options.accessRequestRetentionDays,
      log: (line) => console.info(line),
      onError: (line) => console.error(line),
    });
    accessRequestSweeper.start();
    const bootLine = formatAccessRequestBootLine({
      resolution,
      maxPending: options.accessRequestMaxPending,
      ttlHours: options.accessRequestTtlHours,
      retentionDays: options.accessRequestRetentionDays,
    });
    if (resolution.kind === "closed") console.warn(bootLine);
    else console.info(bootLine);
  }
  if (options.readStateRoutes) {
    if (conn === undefined) {
      console.warn(
        "[read-state] --read-state-routes requires a Postgres store (--store pg); skipping",
      );
    } else if (notificationStore === null) {
      // Two conditions, two messages. Folded into the one above, this printed "requires a Postgres
      // store" at an operator who had supplied exactly that, and the only way to find the real cause
      // was to read this file. It is unreachable now that the flag constructs the store, which is
      // why it names itself as a bug rather than as something to configure.
      console.warn(
        "[read-state] --read-state-routes has a Postgres store but no notification source was " +
          "constructed; this is a wiring bug, not a configuration one — skipping",
      );
    } else if (!options.readStateAnyPerson && options.readStateRoles.length === 0) {
      // Fail-closed and said out loud. The routes would mount and refuse every request, which reads
      // as the feature being broken rather than as ungranted.
      console.warn(
        "[read-state] --read-state-routes is on with no --read-state-role: every request will be refused",
      );
    } else {
      const notices = notificationStore;
      extraRouteList.push(
        ...buildReadStateRoutes({
          store: new PostgresReadStateStore(conn, schemaOpt),
          notices,
          principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
          // A role list, or every person (ADR-0572): the inbox is a person's own rows, so a role list
          // in front of it is a maintained list whose omissions are people refused their notices.
          allowedRoles: options.readStateAnyPerson ? EVERY_PERSON : new Set(options.readStateRoles),
          backfillRoles: new Set(options.readStateBackfillRoles),
          // Per-recipient, the same resolver the inbox listing uses. Unwired, an unread count is
          // tenant-wide — exactly how the listing already behaves, so the two agree either way.
          ...(recipientResolver !== null
            ? {
                resolveIdentity: (tenantId: string, principalId: string) =>
                  recipientResolver.identityFor(tenantId, principalId),
              }
            : {}),
          // A granted backfill marks a whole backlog read in one call, which is ADR-0313's class:
          // recorded *before* the write, and a failure to record refuses it. The ordinary per-notice
          // mark is not recorded, because the read-state row **is** that record — reader, subject
          // and tenant are one principal by construction, so a second row would protect nobody and
          // would bury the entries ADR-0313 exists to surface under every inbox poll.
          ...(options.readStateBackfillRoles.length > 0
            ? {
                auditBackfill: async (event): Promise<void> => {
                  await requireEmitter("--read-state-backfill-role").emit(
                    auditEntry({
                      id: randomUUID(),
                      tenantId: event.tenantId,
                      occurredAt: event.at,
                      operation: event.granted
                        ? BACKFILL_GRANTED_OPERATION
                        : BACKFILL_DENIED_OPERATION,
                      entity: "NotificationReadWatermark",
                      entityId: event.userId,
                      actor: auditActor({ userId: event.principalId }),
                      // The **clamped** position, which is what says how much was marked read; the
                      // requested one may have been in the future and was not honoured.
                      after: {
                        readThroughAt: event.readThroughAt,
                        roles: event.roles,
                        granted: event.granted,
                      },
                    }),
                  );
                },
              }
            : {}),
        }),
      );
      // Said on the success branch too, because the three arms above are the only thing this
      // surface has ever printed and silence is its own claim: every other mount here announces
      // itself (`[platform-users] registry routes mounted for roles: …`, `[auth] credential routes
      // mounted: … for roles: …`, `[tenant-status] gate mounted over …`), and 18 bracketed boot
      // surfaces do it. Without this line the inbox badge's own backing route is the one mount an
      // operator cannot confirm from the log — and its client *catches* a failure and falls back to
      // a recency approximation (Sidebar.tsx), so a 404 from an unmounted route and a 403 from an
      // ungranted role both render a plausible badge rather than an error. The roles are named
      // because the grant is per role and the flag is repeatable: a console user whose membership
      // carries a role not on this line is silently on the approximation.
      console.info(
        (options.readStateAnyPerson
          ? "[read-state] per-viewer notification read state mounted for every signed-in person"
          : `[read-state] per-viewer notification read state mounted for roles: ${options.readStateRoles.join(", ")}`) +
          (options.readStateBackfillRoles.length > 0
            ? ` (backfill: ${options.readStateBackfillRoles.join(", ")})`
            : ""),
      );
    }
  }

  if (options.designReview && conn !== undefined) {
    reviewStore = new PostgresDesignReviewStore(conn, schemaOpt);
    extraRouteList.push(
      ...buildDesignReviewRoutes({
        store: reviewStore,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        adminRoles: new Set(options.designReviewRoles),
        selfApproval: options.allowDesignSelfApproval ? "permitted" : "refused",
        assessRisk: assessManifestRisk,
        projectSchema: projectManifestView,
        // The lineage is the gateway cache's own (`tenantLineage`), so the diff compares what the
        // tenant will be served, and a first activation is compared against the boot manifest it is
        // served today rather than against nothing (H-28).
        ...(manifestStore !== null
          ? {
              diffManifests,
              activeManifests: manifestStore,
              diffLineage: tenantDiffLineage,
              // The diff in plain language, said from the diff above (ADR-0494).
              summarizeChanges: reviewerChangeSummary,
            }
          : {}),
        // A decision the tenant never hears about is not a decision they can act on. The notice
        // rides the platform's existing notification ledger (meta.notification_dispatches), whose
        // unique (tenant_id, idempotency_key) makes re-deciding the same way a no-op.
        ...(notificationStore !== null
          ? {
              notifyDecision: async (notice): Promise<boolean> =>
                notificationStore.record(buildDesignDecisionDispatch(notice)),
              onNotifyError: (err, proposalId) =>
                console.error(
                  `[design-review] notification failed for proposal ${proposalId}`,
                  err,
                ),
            }
          : {}),
      }),
    );
    const fourEyes = formatFourEyesLine(options.allowDesignSelfApproval ? "permitted" : "refused");
    if (fourEyes.level === "warn") console.warn(fourEyes.line);
    else console.info(fourEyes.line);
  }
  // Tenant-facing read side: GET /v1/meta/notifications. The dispatch row stores only a hash of
  // the message variables, so the readable content is joined from the proposal at read time.
  if (notificationStore !== null && manifestStore !== null) {
    const proposals = manifestStore;
    // The own-inbox list is granted by the read-state roles — the page's badge is gated by them,
    // and the two halves of one page must not disagree about who may see it (ADR-0476). The
    // tenant-wide list keeps its own grant below.
    const listGrant = notificationListGrant(
      options.readStateRoles,
      options.aiDesignRoles,
      options.readStateAnyPerson,
    );
    const listGrantLine = formatNotificationListGrant(listGrant, options.notificationAuditRoles);
    if (listGrantLine.level === "warn") console.warn(listGrantLine.line);
    else console.info(listGrantLine.line);
    // One report per broken authored digest template and version, not one per inbox read.
    const reportDigestOverride = onceDigestOverrideReporter((event) =>
      console.warn(
        `[notifications] tenant ${event.tenantId} digest template ${event.templateRecordId}` +
          ` v${event.version} (${event.locale}) is not rendered: ${event.reason}` +
          (event.missingVariableCount > 0
            ? ` (${event.missingVariableCount.toString()} variable(s) this digest does not supply)`
            : "") +
          "; the platform default digest is shown instead",
      ),
    );
    extraRouteList.push(
      ...buildNotificationRoutes({
        source: notificationStore,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        selfRoles: notificationListSelfGrant(listGrant),
        digestTemplateId: DIGEST_TEMPLATE_ID,
        // A notice raised by background work carries its copy in its correlation id (ADR-0500);
        // the job's display name comes from this deployment's manifest and falls back to its id.
        // A team-chat mention (ADR-0566) is read the same way, from its correlation id.
        resolveAutomation: (templateId: string, correlationId: string | null) =>
          chatNoticeContent(templateId, correlationId) ??
          recruitingNoticeContent(templateId, correlationId) ??
          automationNoticeContent(
            templateId,
            correlationId,
            (jobId) => manifest.jobs?.[jobId]?.name ?? null,
          ),
        // Per-recipient by default: a person's inbox is what the delivery ledger actually
        // delivered to one of their addresses. An unidentifiable principal therefore sees
        // nothing, which is the safe direction — the leak this closes was seeing everything.
        ...(recipientResolver !== null
          ? {
              resolveIdentity: (tenantId: string, principalId: string) =>
                recipientResolver.identityFor(tenantId, principalId),
              tenantScopeRoles: new Set(options.notificationAuditRoles),
              // Reading beyond your own inbox leaves a record in meta.audit_log — written
              // before the data is served, so a failure to record refuses the read.
              ...(auditEmitter !== null
                ? {
                    auditTenantScope: async (event): Promise<void> => {
                      await auditEmitter.emit(
                        auditEntry({
                          id: randomUUID(),
                          tenantId: event.tenantId,
                          occurredAt: event.at,
                          actor: auditActor({
                            userId: event.principalId,
                          }),
                          operation: event.granted
                            ? TENANT_SCOPE_GRANTED_OPERATION
                            : TENANT_SCOPE_DENIED_OPERATION,
                          entity: "notification_dispatches",
                          after: { roles: event.roles, filters: event.filters },
                          reason: event.granted
                            ? "tenant-scope notification read"
                            : "tenant-scope notification read refused",
                        }),
                      );
                    },
                  }
                : {}),
            }
          : {}),
        // The dispatch stores only a hash of its variables, so a digest's copy is rendered from
        // the pool it stands for at read time — with a tenant's authored template winning over
        // the platform's built-in default when one exists.
        ...(digestReadStore !== null && templateStore !== null
          ? {
              resolveDigest: async (tenantId: string, digestId: string) => {
                const digest = await digestReadStore.getByDigestId(tenantId, digestId);
                if (digest === null) return null;
                const items = await digestReadStore.itemsFor(tenantId, digestId);
                if (items.length === 0) return null;
                const members = items.map(memberFromItem);
                const locale = digestLocale(members);
                const override = await templateStore.find(tenantId, {
                  templateId: DIGEST_TEMPLATE_ID,
                  locale,
                  channel: digest.channel,
                });
                return renderDigest({
                  digest,
                  members,
                  locale,
                  ...(override !== null
                    ? {
                        override: {
                          template: {
                            content: override.content,
                            templateRecordId: override.id,
                            version: override.version,
                            locale: override.locale,
                          },
                          onRefused: reportDigestOverride,
                        },
                      }
                    : {}),
                });
              },
            }
          : {}),
        resolveProposal: async (tenantId, proposalId) => {
          const record = await proposals.getById(tenantId, proposalId);
          return record === null
            ? null
            : {
                name: record.name,
                reviewStatus: record.reviewStatus,
                reviewNotes: record.reviewNotes,
                reviewedAt: record.reviewedAt,
              };
        },
      }),
    );
  }
  // Data-residency edge routing: this instance's region + a tenant→profile directory (a static file
  // via --residency-file, or the Postgres tenant_residency_profiles table via --residency-store). A
  // tenant hint whose profile forbids this region is redirected to its home region before dispatch.
  // Built before the AI block, which asks the same directory whether a tenant's profile admits the
  // designer's provider (M-17).
  let residencyDirectory: TenantResidencyDirectory | undefined;
  if (options.residencyFile !== null) {
    residencyDirectory = loadResidencyDirectory(await readFile(options.residencyFile, "utf8"));
  } else if (options.residencyStore && conn !== undefined) {
    residencyDirectory = new PostgresTenantResidencyDirectory(conn, schemaOpt);
  }
  // In-product AI Architect: /v1/ai routes let a tenant admin describe their business, get a
  // kernel-validated manifest proposal (meta.operate_tenant_manifests), and activate it as the
  // tenant's live system. The designer resolves from env, local first: LOCAL_LLM_BASE_URL /
  // OLLAMA_BASE_URL through the purpose-built local provider, then Anthropic, then OpenAI
  // (OPENAI_BASE_URL still serves a proxy). Local is tried first on purpose — a local base URL has
  // one meaning in this process, so honouring a stray cloud key instead would send the tenant's
  // business description to a vendor the operator deliberately opted out of. With no provider the
  // routes answer 503 but review/activate of existing proposals still works. Activation invalidates the per-tenant gateway cache below.
  // The unusual-entries narrative (ADR-0499) reaches the model through `aiAssist`, which exists only
  // inside the block below; the route itself is mounted after it whether or not a provider exists.
  let anomalyNarrator: UnusualEntriesNarrator | undefined;
  // The spreadsheet import's model seam (ADR-0497), set inside the AI block below when this
  // deployment has a provider; `null` is the claim that it has none, and `suggest` answers 503 then.
  let importMappingAssist: ImportMappingAssist | null = null;
  if (options.aiDesign && manifestStore !== null) {
    // The model now has an environment route as well as a flag, which is what let
    // `docker-compose.ai.yml` stop carrying its own copy of this entire command — see
    // `ai-model-source.ts` for why that copy was a defect and not merely duplication.
    const aiModel = resolveAiModel(options.aiModel, process.env);
    console.info(aiModelLine(aiModel));
    // The price, the output budget and the provider timeout have an environment route too, so a
    // free OpenAI-compatible host or a CPU-only self-hosted model is configurable from .env alone
    // (`ai-model-source.ts`). Parsed here, before anything is built, so a malformed variable
    // refuses the boot by name.
    const aiPriceSetting = resolveAiSetting(
      options.aiModelPrice,
      process.env,
      AI_MODEL_PRICE_VAR,
      (raw, route) => {
        try {
          return parseDeclaredModelPrice(raw);
        } catch (err) {
          if (err instanceof AiModelPriceInvalid) {
            throw new AiSettingInvalid(
              `invalid ${route}: ${JSON.stringify(raw)} (expected <input>:<output>[:<cachedInput>], USD per million tokens)`,
            );
          }
          throw err;
        }
      },
    );
    const aiModelPrice = aiPriceSetting.value;
    const aiTimeoutSetting = resolveAiSetting(
      options.aiProviderTimeoutMs,
      process.env,
      AI_PROVIDER_TIMEOUT_VAR,
      parseAiProviderTimeoutMs,
    );
    const aiMaxOutputSetting = resolveAiSetting(
      options.aiMaxOutputTokens,
      process.env,
      AI_MAX_OUTPUT_TOKENS_VAR,
      parseAiMaxOutputTokens,
    );
    if (aiPriceSetting.source !== "none") {
      const p = aiModelPrice;
      console.info(
        `[ai-design] declared model price: $${String(p?.inputUsdPerMillion)} in / $${String(p?.outputUsdPerMillion)} out per million tokens` +
          aiSettingSource(aiPriceSetting, "--ai-model-price", AI_MODEL_PRICE_VAR),
      );
    }
    if (aiTimeoutSetting.source !== "none") {
      console.info(
        `[ai-design] provider inactivity timeout: ${String(aiTimeoutSetting.value)} ms` +
          aiSettingSource(aiTimeoutSetting, "--ai-provider-timeout-ms", AI_PROVIDER_TIMEOUT_VAR),
      );
    }
    console.info(
      `[ai-design] max output tokens per design attempt: ${String(aiMaxOutputSetting.value ?? DEFAULT_DESIGN_MAX_TOKENS)}` +
        (aiMaxOutputSetting.source === "none"
          ? ` (the default; set --ai-max-output-tokens or ${AI_MAX_OUTPUT_TOKENS_VAR} to change it)`
          : aiSettingSource(
              aiMaxOutputSetting,
              "--ai-max-output-tokens",
              AI_MAX_OUTPUT_TOKENS_VAR,
            )),
    );
    const providerBuild = buildDesignProviderFromEnv(process.env, {
      ...(aiModel.model !== null ? { model: aiModel.model } : {}),
      ...(aiTimeoutSetting.value !== null ? { inactivityTimeoutMs: aiTimeoutSetting.value } : {}),
      ...(aiModelPrice !== null ? { declaredPrice: aiModelPrice } : {}),
    });
    const aiMaxUsdPerMonth = options.aiMaxUsdPerMonth ?? DEFAULT_AI_DESIGN_MAX_USD_PER_MONTH;
    // Durable per-tenant monthly spend ceiling over meta.architect_tenant_cost (the same ledger
    // the Architect CLI writes), so a design loop can't run up an unbounded bill and the limit
    // holds across replicas and restarts. The designer charges it atomically before each provider
    // call and settles it after (M-16); the routes only `check` it, to refuse a spent month before
    // a job row is created.
    const budget =
      conn !== undefined
        ? buildAiDesignBudget({
            store: new PostgresTenantCostStore(conn, schemaOpt),
            // The estimator's learned correction, kept per tenant and across restarts (ADR-0330).
            // Its own table rather than a column on the monthly ledger, because that one is keyed
            // by period and would reset the correction every month — ADR-0311's forgetting on a
            // monthly cadence instead of a per-restart one.
            inflationStore: new PostgresEstimateInflationStore(conn, schemaOpt),
            onInflationFallback: (tenantId, provenance) =>
              console.warn(
                `[ai-design] tenant ${tenantId} cost estimator fell back to a pessimistic` +
                  ` correction (${provenance}); requests may be delayed until it is re-learned`,
              ),
            maxUsdPerMonth: aiMaxUsdPerMonth,
            // ADR-0526: under module billing a company's ceiling is its band's allowance plus the
            // deployment's overage ceiling (or the allowance alone on a trial); a company with no
            // module subscription keeps the deployment's monthly figure.
            ...(moduleBilling !== null
              ? { limitFor: (tenantId: string) => moduleBilling.ceilings.limitFor(tenantId) }
              : {}),
            onDenied: (tenantId, spentUsd, limitUsd) =>
              console.warn(
                `[ai-design] tenant ${tenantId} denied: $${spentUsd.toFixed(2)} of $${limitUsd.toFixed(2)} monthly budget spent`,
              ),
            onUnavailable: (tenantId, err) =>
              console.error(
                `[ai-design] tenant ${tenantId} refused: the monthly budget ledger could not be read ` +
                  `(${err instanceof Error ? err.message : String(err)}); answered 503 with a retry`,
              ),
            onReservationRefused: (tenantId, estimateUsd, limitUsd) =>
              console.warn(
                `[ai-design] tenant ${tenantId} refused: a $${estimateUsd.toFixed(4)} design estimate does not fit ` +
                  `the remaining headroom of its $${limitUsd.toFixed(2)} monthly budget`,
              ),
          })
        : undefined;
    // The opaque per-tenant id the provider is sent instead of the tenant id (ADR-0456), keyed by
    // CURSOR_ENCRYPTION_SECRET through its own HKDF label; absent secret → nothing is sent, and
    // `--ai-tenant-pseudonym off` sends nothing while the secret goes on sealing cursors (ADR-0461).
    const aiTenantPseudonym = resolveAiTenantPseudonymSource(
      process.env,
      options.aiTenantPseudonym,
    );
    const designer =
      providerBuild !== null
        ? buildDesignDesigner({
            provider: providerBuild.provider,
            model: providerBuild.model,
            providerLabel: providerBuild.providerLabel,
            tenantPseudonymFor: tenantPseudonymForOf(aiTenantPseudonym),
            ensureRoles: options.aiDesignRoles,
            ...(aiMaxOutputSetting.value !== null ? { maxTokens: aiMaxOutputSetting.value } : {}),
            // Until M-16 neither was passed: the shipped `--ai-max-request-dollars 2` was parsed,
            // handed to the budget and read by nothing, so no design was ever refused by it.
            ...(options.aiMaxRequestDollars !== null
              ? { maxRequestDollars: options.aiMaxRequestDollars }
              : {}),
            ...(budget !== undefined ? { budget } : {}),
            // The pack every design from this deployment extends, and it is the PRODUCER half of
            // the lineage `tenantLineage` resolves. Shipping one without the other is the defect
            // ADR-0368 is about: the mechanism applied to an input nothing produces, or an input
            // nothing resolves. `entityNames` comes off the resolved boot manifest, so it is the
            // real set a design may not redeclare — redeclaring one without `overrides: true`
            // raises `UndeclaredEntityOverrideError` at resolution and refuses the activation.
            //
            // Per company with industry packs (ADR-0523): a company given a pack extends its pack,
            // and the prompt names the pack's slug and entities, because the gateway permits that
            // parent and only that one.
            parentPack:
              industryPackCatalog !== null
                ? (tenantId: string) => tenantServing.parentPackFor(tenantId)
                : designParentPackOf(manifest, runnableJobsOf(manifest)),
          })
        : null;
    if (providerBuild === null) {
      console.warn(
        "[ai-design] no AI provider configured (set LOCAL_LLM_BASE_URL / OLLAMA_BASE_URL for a " +
          "self-hosted model, or ANTHROPIC_API_KEY / OPENAI_API_KEY); POST /v1/ai/design will " +
          "answer 503. A local base URL that is set but malformed also lands here, rather than " +
          "falling through to a cloud vendor.",
      );
    } else {
      // Said affirmatively, because the absent arm above is the only thing that used to speak: an
      // operator who configured a key correctly got silence, so the one surface that could confirm
      // which vendor a tenant's business description is about to be sent to said nothing at all.
      console.log(`[ai-design] provider: ${providerBuild.providerLabel}`);
      const pseudonymLine = formatAiTenantPseudonym(aiTenantPseudonym, providerBuild);
      if (pseudonymLine.level === "warn") console.warn(`[ai-design] ${pseudonymLine.line}`);
      else console.log(`[ai-design] ${pseudonymLine.line}`);
      // And the resolution can DISCARD the operator's own declaration. The Anthropic arm, and the
      // OpenAI arm on api.openai.com, gate `--ai-model` on a pricing catalogue (`isAnthropicModel` /
      // `isOpenAiChatModel`) and fall back to a priceable default on a miss (an OpenAI custom base
      // URL takes any model and is `unpriced` instead — `decideAiDesignPricing` below), which is right in direction — an unpriced model cannot be
      // held to --ai-max-usd-per-month, so accepting it would silently disable the ceiling the flag
      // exists to impose — and silent, which is a declaration the runtime drops. Reported rather
      // than refused, on ADR-0352's split: the fallback serves correctly, it is only named wrongly,
      // and refusing would refuse a model id the vendor has shipped and this catalogue has not
      // caught up with. Whether it should refuse instead is an open question, logged in CLAUDE.md.
      if (options.aiModel !== null && options.aiModel !== providerBuild.model) {
        console.warn(
          `[ai-design] --ai-model ${options.aiModel} is not in this provider's pricing catalogue; ` +
            `serving ${providerBuild.model} instead. Name a catalogued model, or point ` +
            `LOCAL_LLM_BASE_URL at a self-hosted endpoint, where model ids are not gated.`,
        );
      }
    }
    // Whether the ceilings bound anything, and whether a tenant's residency profile is consulted
    // before its description leaves the deployment — both said at boot either way (M-16, M-17).
    if (providerBuild !== null) {
      const pricingDecision = decideAiDesignPricing({
        providerLabel: providerBuild.providerLabel,
        pricing: providerBuild.pricing,
        pricingAsOf: providerBuild.pricingAsOf,
        maxUsdPerMonth: aiMaxUsdPerMonth,
        maxRequestDollars: options.aiMaxRequestDollars,
        allowUnpricedModel: options.allowUnpricedModel,
        declaredPrice: aiModelPrice,
        now: new Date(),
      });
      for (const line of pricingDecision.info) console.log(`[ai-design] ${line}`);
      for (const line of pricingDecision.warnings) console.warn(`[ai-design] ${line}`);
      if (pricingDecision.refusal !== null)
        throw new Error(`[ai-design] ${pricingDecision.refusal}`);
    }
    const residencyGateInput = {
      ...(residencyDirectory !== undefined ? { directory: residencyDirectory } : {}),
      providerRef: options.aiProviderRef,
      providerLabel: providerBuild?.providerLabel ?? "the AI provider",
    };
    console.log(`[ai-design] ${formatAiProviderResidency(residencyGateInput)}`);
    const providerAdmission = buildAiProviderResidencyGate(residencyGateInput);
    // One guarded call to the model for every AI feature that is not the designer (ADR-0492): the
    // same provider, budget, residency gate and pseudonym, each feature under its own per-request
    // ceiling. Built only when there is a provider; a feature reading `aiAssist === null` answers
    // 503 the way the design routes do.
    const aiAssist: AiAssist | null =
      providerBuild !== null
        ? buildAiAssist({
            provider: providerBuild.provider,
            providerLabel: providerBuild.providerLabel,
            model: providerBuild.model,
            endpoint: providerBuild.endpoint,
            tenantPseudonymFor: tenantPseudonymForOf(aiTenantPseudonym),
            ceilings: parseAiFeatureCeilings(options.aiFeatureCeilings),
            ...(budget !== undefined ? { budget } : {}),
            ...(providerAdmission !== undefined ? { providerAdmission } : {}),
            onSettleError: (err) =>
              console.warn(
                "[ai-assist] could not settle the monthly charge; the reservation stands",
                err,
              ),
          })
        : null;
    if (aiAssist !== null) console.log(`[ai-design] ${formatAiAssist(aiAssist)}`);
    agentRunAssist.value = aiAssist;
    // Plain-English record questions (ADR-0496). Mounted with the designer whether or not a provider
    // is configured, so the route answers 503 by name rather than 404. The surface is resolved per
    // request because a tenant serving its own activated manifest is asked about its own entities —
    // the job runner's reason, `resolveTenantServing` below.
    const recordQueryAudit = auditEmitter;
    extraRouteList.push(
      ...buildRecordQueryRoutes({
        assist: aiAssist,
        record:
          recordQueryAudit !== null
            ? buildAiActionRecorder(recordQueryAudit, randomUUID, () => new Date())
            : () => Promise.reject(new Error("no audit emitter on this deployment")),
        surfaceFor: async (tenantId) => {
          const cache = gatewayCache;
          if (cache === null) return { kind: "surface", surface: gateway.recordQuery };
          const served = await cache.serverFor(tenantId);
          if (served.kind === "server")
            return { kind: "surface", surface: served.server.recordQuery };
          if (served.kind === "none") return { kind: "surface", surface: gateway.recordQuery };
          return {
            kind: "unavailable",
            detail: `this tenant's own activated manifest cannot be served (${served.reason})`,
          };
        },
        timezoneSettingFor: async (tenantId) =>
          (await settingsStore.get(tenantId)).defaults?.timezone ?? null,
        now: () => new Date(),
      }),
    );
    console.log(
      `[ai-design] record query: POST /v1/ai/record-query ${aiAssist !== null ? "answers" : "answers 503 ai_unavailable (no provider)"};` +
        ` the model is given entity and field names only and never a record, and each call is recorded` +
        `${recordQueryAudit !== null ? "" : " — NOT here: no audit emitter, so every answer is refused 503"}`,
    );
    // Every narrative call is recorded in the tenant's audit scope before it is answered, and refused
    // when it cannot be (ADR-0492); with no emitter there is nothing to record it in, so no narrative.
    if (aiAssist !== null && options.unusualEntriesRoles.length > 0 && auditEmitter !== null) {
      anomalyNarrator = buildAnomalyNarrator({
        assist: aiAssist,
        record: buildAiActionRecorder(auditEmitter, randomUUID, () => new Date()),
      });
    }
    // ADR-0495: the model's reading of a refusal the console's catalog cannot explain. Mounted with
    // the designer so it answers 503 `ai_unavailable` with no provider, as the design routes do.
    extraRouteList.push(
      ...buildRefusalExplanationRoutes({
        aiAssist,
        record:
          auditEmitter !== null
            ? buildAiActionRecorder(auditEmitter, randomUUID, () => new Date())
            : null,
      }),
    );
    // Every model call is recorded before its answer is served (ADR-0492). `auditEmitter` exists on
    // every Postgres deployment and this block needs one, so the null arm is unreachable and is the
    // fail-closed reading anyway: a call that could not be recorded is not made.
    if (options.recordImport && aiAssist !== null && auditEmitter !== null) {
      importMappingAssist = buildImportMappingAssist(
        aiAssist,
        buildAiActionRecorder(auditEmitter, randomUUID, () => new Date()),
      );
    }
    // Reading a supplier bill (ADR-0498): mounted whenever the Architect is, so a deployment with no
    // provider answers 503 `ai_unavailable` rather than 404. Every call is recorded before it is
    // served; with no audit emitter nothing could be, so the route is not mounted and the line says so.
    {
      const extractionLine = formatDocumentExtraction({
        assist: aiAssist,
        vendorAcknowledged: options.aiDocumentExtractionVendor,
        support: providerBuild?.provider.attachmentSupport,
      });
      if (auditEmitter !== null) {
        billExtraction = buildBillDocumentReader({
          assist: aiAssist,
          vendorAcknowledged: options.aiDocumentExtractionVendor,
          record: buildAiActionRecorder(auditEmitter, randomUUID, () => new Date()),
        });
        if (extractionLine.level === "warn") console.warn(`[ai-assist] ${extractionLine.line}`);
        else console.log(`[ai-assist] ${extractionLine.line}`);
      } else {
        console.warn(
          "[ai-assist] document extraction: not mounted — no audit emitter, so no call could be recorded",
        );
      }
    }
    // The AI paragraph beside a design's plain-language summary (ADR-0494): written from the
    // summary's facts on a person's request, recorded before it is served. Mounted whether or not
    // there is a provider, so an ask on a deployment without one is a named 503 rather than a 404.
    {
      const narrativeLineage = tenantDiffLineage;
      const proposals = manifestStore;
      const reviews = reviewStore;
      const narrativeContext = {
        assist: aiAssist,
        record:
          auditEmitter !== null
            ? buildAiActionRecorder(auditEmitter, randomUUID, () => new Date())
            : null,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        summaryFor: async (
          proposal: { tenantId: string; manifest: Record<string, unknown> },
          audience: "reviewer" | "tenant",
        ) => {
          const fragment = await diffFragment(
            diffManifests,
            proposals,
            proposal.tenantId,
            proposal.manifest,
            narrativeLineage,
          );
          const diff = fragment.diff ?? diffManifests(null, proposal.manifest);
          return audience === "reviewer"
            ? reviewerChangeSummary(diff, proposal.manifest)
            : tenantChangeSummary(diff, proposal.manifest);
        },
        tenant: {
          roles: new Set(options.aiDesignRoles),
          getById: (tenantId: string, id: string) => proposals.getById(tenantId, id),
        },
        ...(reviews !== null
          ? {
              reviewer: {
                roles: new Set(options.designReviewRoles),
                getById: (id: string) => reviews.getById(id),
              },
            }
          : {}),
      };
      extraRouteList.push(...buildDesignNarrativeRoutes(narrativeContext));
      console.log(formatDesignNarrative(narrativeContext));
    }
    // With review required, a new proposal must enter the queue as `pending` — otherwise it
    // keeps the default `not_required`, the activation gate denies it forever, and it never
    // appears for a reviewer. Enrolment is best-effort: a failure never loses the proposal.
    const store =
      options.requireDesignReview && reviewStore !== null
        ? enrolNewProposalsForReview(manifestStore, {
            enroller: reviewStore,
            onError: (err, proposalId) =>
              console.error(
                `[design-review] failed to enrol proposal ${proposalId} for review`,
                err,
              ),
          })
        : manifestStore;
    // Async design: a durable job row carries live phase/attempt/progress so the wizard polls
    // instead of blocking ~a minute on one request. The job survives the client disconnecting
    // and is readable from any replica.
    const designJobs = conn !== undefined ? new PostgresDesignJobStore(conn, schemaOpt) : undefined;
    extraRouteList.push(
      ...buildAiDesignRoutes({
        store,
        designer,
        principalRoles: buildPrincipalWiring(apiKeys).principalRoles,
        allowedRoles: new Set(options.aiDesignRoles),
        onActivated: (tenantId) => {
          gatewayCache?.invalidate(tenantId);
          tenantJobs?.invalidate(tenantId);
        },
        // The same lineage, ABAC layer and sealing mode the gateway cache builds with, so a
        // proposal refused here is one that cache would have refused after activation (ADR-0470).
        activationCheck: buildActivationCheck({
          // The company's own lineage (ADR-0523): a company given a pack may extend the pack, and only it.
          lineage: (tenantId) => tenantServing.lineageFor(tenantId),
          abac:
            abac === undefined
              ? null
              : { answerableKeys: abac.answerableKeys, recordBearingKeys: abac.recordBearingKeys },
          cursorSealing: cursorSealing.mode,
        }),
        // What the proposal does to its company's jobs, on its detail and on the activation's 200
        // (ADR-0548): resolved over the company's own lineage and judged against what it is served
        // without the design. `null` for a proposal that does not resolve — the activation check
        // says why — and the report is the one the per-tenant survey prints after activation.
        designJobs: async (tenantId, raw) => {
          const parsed = ManifestSchema.safeParse(raw);
          if (!parsed.success) return null;
          const [lineage, serving] = await Promise.all([
            tenantServing.lineageFor(tenantId),
            tenantServing.servingFor(tenantId),
          ]);
          let resolved: Manifest;
          try {
            resolved = await resolveManifest(parsed.data, { registry: lineage.registry });
          } catch {
            return null;
          }
          const parent =
            (serving.pack === null
              ? undefined
              : industryPackCatalog?.packs.get(serving.pack.alias)?.manifest) ?? manifest;
          return designJobReportFor(resolved, parent, serving.pack?.status === "lapsed");
        },
        summarize: manifestSummary,
        projectSchema: projectManifestView,
        diffManifests,
        activeManifests: manifestStore,
        diffLineage: tenantDiffLineage,
        summarizeChanges: tenantChangeSummary,
        ...(budget !== undefined ? { budget } : {}),
        ...(providerAdmission !== undefined ? { providerAdmission } : {}),
        ...(options.requireDesignReview && reviewStore !== null ? { reviewGate: reviewStore } : {}),
        ...(designJobs !== undefined && designer !== null
          ? {
              jobs: designJobs,
              startJob: (tenantId: string, jobId: string, input: DesignRunnerInput): void =>
                startDesignJob(
                  {
                    jobs: designJobs,
                    manifests: store,
                    designer,
                    onError: (err) => console.error(`[ai-design] job ${jobId} failed`, err),
                  },
                  tenantId,
                  jobId,
                  input,
                ),
            }
          : {}),
      }),
    );
  }
  const extraRoutes = extraRouteList.length > 0 ? extraRouteList : undefined;
  // Unusual entries for review (ADR-0499): read-only, every row read through the caller's own grants,
  // so the role is who may run the scan and never what it may see. The narrative needs a provider and
  // an audit emitter; without them the read route still serves and the narrative route says why not.
  let unusualEntries: UnusualEntriesOptions | undefined;
  if (options.unusualEntriesRoles.length > 0) {
    unusualEntries = {
      roles: new Set(options.unusualEntriesRoles),
      ceiling: options.unusualEntriesCeiling ?? DEFAULT_UNUSUAL_ENTRIES_CEILING,
      ...(anomalyNarrator !== undefined ? { narrator: anomalyNarrator } : {}),
    };
    console.info(
      `[unusual-entries] GET /v1/meta/unusual-entries for roles: ${options.unusualEntriesRoles.join(", ")}; ` +
        `reads at most ${unusualEntries.ceiling.toString()} rows per entity, each through the caller's own grants; ` +
        (anomalyNarrator !== undefined
          ? "POST /v1/meta/unusual-entries/narrative writes an AI summary, each call recorded in meta.audit_log first"
          : "the AI narrative answers 503 (needs --ai-design with a provider and a Postgres audit emitter)"),
    );
  } else {
    console.info("[unusual-entries] not mounted (no --unusual-entries-role)");
  }
  // Spreadsheet import (ADR-0497): three routes that write nothing, compiled into every gateway so a
  // tenant's own manifest is the one its rows are checked against.
  const recordImport: RecordImportOptions | undefined = options.recordImport
    ? { assist: importMappingAssist }
    : undefined;
  if (recordImport !== undefined) {
    console.log(
      `[import] POST /v1/meta/import/{analyze,suggest,preview} mounted; rows are written by the ` +
        `person's own create requests; mapping suggestions: ` +
        (importMappingAssist === null
          ? "off (no AI provider: pass --ai-design with one configured), so suggest answers 503"
          : importMappingAssist.mayReceiveClassifiedValues
            ? "on, and sample values may be sent (self-hosted model)"
            : "on, headers only while a sensitive field is unmapped (the model is not self-hosted)"),
    );
  }
  const regionGuard =
    options.region !== null && residencyDirectory !== undefined
      ? { region: options.region as Region, directory: residencyDirectory }
      : undefined;
  if (regionGuard !== undefined) console.log(formatResidencyGate(regionGuard.region));
  // Channel senders come from the environment, not from flags: all but the sender identity are
  // credentials and a process's argv is readable by anyone who can run `ps`. A registered sender is
  // only the last hop, so the boot line is a survey of whether each channel can deliver at all:
  // something must write a dispatch on it, there must be a store to write it into and a drain to
  // hand it on. An unrouted delivery is retried on the drain's ladder and then recorded `dropped`,
  // so a sender configured later does not deliver the backlog (ADR-0274's retryability, bounded).
  // `senderWiring` is built earlier, beside the notice copy policy that reads its channels (ADR-0568).
  // Channels that can reach a person, not merely registered ones: a native push client with no token
  // store behind it addresses nobody (ADR-0579, ADR-0624), so the settings page must not offer it.
  configuredNotificationChannels = deliverableChannels(senderWiring.registry);
  // The channel survey is printed further down, once the job registry and ADR-0500's notice producers
  // are known: a producer counted before it is known to be mounted is ADR-0413's reassuring answer.
  // ADR-0605: which provider serves each channel, and whether the operator declared it or it was
  // inferred from the one provider's variables present, said either way.
  console.info(formatProviderSelections(senderWiring.report.selections));
  for (const skipped of senderWiring.report.skipped) {
    console.warn(`[notify] ${skipped}`);
  }
  // ADR-0579: say either way whether a push can reach the installed console, because the device
  // toggle on the notification settings page is the only other place that answers it.
  const webPushConfig = senderWiring.report.webPush;
  console.info(
    webPushConfig !== null
      ? `[web-push] push notifications to the console: configured (VAPID subject ${webPushConfig.subject},` +
          ` public key ${webPushConfig.keys.publicKey.slice(0, 12)}…); a browser turns them on under` +
          " Account → Notification settings" +
          (webPushConfig.allowLoopbackEndpoints
            ? "; loopback push endpoints are admitted (WEB_PUSH_ALLOW_LOOPBACK, development only)"
            : "")
      : "[web-push] push notifications to the console: not configured (set WEB_PUSH_VAPID_PRIVATE_KEY and" +
          " WEB_PUSH_VAPID_SUBJECT to turn them on)",
  );
  // ADR-0624: say whether a push can reach a phone app, and through which provider, for the same
  // reason the Web Push line says it for a browser.
  if (senderWiring.report.nativePush !== null) {
    console.info(
      `[push] push notifications to phone apps: through ${senderWiring.report.nativePush}; an app registers` +
        " its device token at PUT /v1/account/devices, and a token the provider calls gone is removed",
    );
  }
  // The same two conjuncts the scheduler is built from below, spelled out here rather than hoisted
  // into a `deliveryEnabled` boolean so the interval narrows to a number in this branch.
  if (options.notificationDrainMs !== null && conn !== undefined) {
    console.info(`[notify] delivery drain: every ${options.notificationDrainMs.toString()}ms`);
  } else if (conn !== undefined) {
    // The gate used to be `channels.length > 1`, which made this warning **unreachable on every
    // deployment that ships**: `in_app` is registered unconditionally and the compose sets no SES or
    // Twilio variable, so `channels` is exactly `["in_app"]` — length 1 — and boot printed
    // `[notify] channels: in_app` and nothing else. That line read as "in-app notices work" and
    // they do not: `DeliveryScheduler` is the *only* delivery path in this binary, so with no drain
    // nothing is delivered on any channel, `in_app` included. So `in_app` is not an exception to the
    // rule this warning states, it is the shipped instance of it — which is precisely the
    // looks-healthy-sends-nothing failure the comment on the old gate said it existed to prevent.
    //
    // Gated on the store and not on the channel set, because those are the two genuinely different
    // states (ADR-0334's `missing` vs `not applicable`): on `--store memory` the flag is *refused*
    // at parse (cli.ts), `PostgresNotificationStore` is never built and no dispatch can be enqueued
    // at all, so there is nothing to warn about and a warning would be noise on the one
    // configuration where it names no remedy.
    console.warn(
      "[notify] no delivery drain is running, so NOTHING is delivered on any channel — in_app " +
        "included, because the drain is the only delivery path. Pass --notification-drain-ms <ms>",
    );
  }

  // Live SLO enforcement: availability/latency SLOs registered from a config file (--slo-config) or
  // derived from the manifest (--slo-defaults, one SLO per entity operation). The observer feeds every
  // dispatched request's outcome into the engines, and the scheduler evaluates burn/latency on an
  // interval, declaring incidents + paging + optional flag rollback on a breach.
  const sloConfig =
    options.sloConfig !== null
      ? await loadSloConfig(options.sloConfig)
      : options.sloDefaults
        ? deriveSloConfig(
            manifest,
            options.sloDefaultsOverride !== null
              ? sloDefaultsOptionsFromOverride(
                  await loadSloDefaultsOverride(options.sloDefaultsOverride),
                )
              : {},
          )
        : null;
  // With a Postgres store the engines persist: every evaluation, every enforcement action, and the
  // declared `IncidentRecord` itself, whose id is allocated from `meta.incidents` rather than from a
  // counter that restarts at 0001 (ADR-0289, ADR-0293).
  const sloEnforcement =
    sloConfig !== null
      ? buildSloEnforcement(sloConfig, {
          ...(conn !== undefined ? { conn } : {}),
          onDecision: (d) =>
            console.info(
              `[slo] ${d.signal} ${d.kind} surface=${d.surface} slo=${d.sloId}` +
                (d.incidentId !== null ? ` incident=${d.incidentId}` : "") +
                (d.kind === "breach_escalated" && d.severity !== null
                  ? ` severity=${d.severity}`
                  : "") +
                (d.closeOut !== null ? ` closeOut=${d.closeOut}` : "") +
                (d.killSwitchRelease !== null && d.killSwitchRelease !== "none"
                  ? ` killSwitch=${d.killSwitchRelease}`
                  : ""),
            ),
          // The pages the engines have been planning since Phase 2 and nothing ever read. Awaited,
          // so a pass does not report a breach handled before anybody was told (ADR-0326).
          onPage: async (d): Promise<void> => {
            // An SLO surface is not a tenant, so these pages are recorded only if a future resolver
            // can name one — reported as unrecorded rather than attributed to a guess.
            for (const directive of d.pages) {
              await deliverAndRecord(sloPager, directive, "slo", null);
            }
          },
          // Over a Postgres store the engines deliver before they write the action row, so its
          // `paged` column is what the pager reached rather than what was planned (ADR-0415).
          deliverPages: async (_decision, pages) => {
            let deliveredChannels = 0;
            for (const directive of pages) {
              deliveredChannels += (await deliverAndRecord(sloPager, directive, "slo", null))
                .delivered;
            }
            return { deliveredChannels };
          },
          // Closes those alerts when the breach recovers, over the directives that were actually
          // delivered rather than freshly-planned ones: a recovered decision carries no severity,
          // so there is nothing to re-plan from (ADR-0326). Not routed through `deliverAndRecord` —
          // a resolve is not a page and must not be recorded as one.
          onResolvePage: async (_decision, pages): Promise<void> => {
            for (const directive of pages) await resolveAndNote(sloPager, directive, "slo");
          },
          onError: (err) => console.error("[slo] evaluation error", err),
          // A step the engines report rather than throw, so a failure after the declaration cannot
          // cost the page. Which of them change what is declared is per phase; this only names it.
          onDeclarationError: (err, failure) =>
            console.error(
              `[slo] ${failure.phase} failed for slo=${failure.sloId} surface=${failure.surface}`,
              err,
            ),
        })
      : null;
  if (sloEnforcement !== null && !sloEnforcement.persisted) {
    console.warn(
      "[slo] no Postgres store (--store pg): incidents are declared in memory only and their ids restart at 0001",
    );
  }
  if (sloConfig !== null && sloEnforcement !== null) {
    const rollbackLine = formatSloRollbackSurvey(
      surveySloRollbacks(
        sloConfig,
        sloEnforcement.persisted,
        // Applied only where somebody can be answered: a mounted route with no evaluate grant
        // refuses every evaluation, so it withholds nothing either.
        options.flagRoutes && conn !== undefined && options.flagEvaluateRoles.length > 0,
      ),
    );
    if (rollbackLine !== null) console.info(rollbackLine);
  }
  // Periodic DR-readiness assessment: fold the failover/drill executions recorded through the API into
  // the config's declared infra, assess readiness, and persist a snapshot. Enabled by
  // --dr-readiness-config over a pg store (needs the conn for the execution stores).
  let drReadiness: DrReadinessLifecycle | null = null;
  if (options.drReadinessConfig !== null) {
    if (conn === undefined) {
      console.warn("[dr] --dr-readiness-config requires a Postgres store (--store pg); skipping");
    } else {
      drReadiness = buildDrReadinessLifecycle(
        conn,
        await loadDrReadinessConfig(options.drReadinessConfig),
        {
          // The axes are on this line because without them an operator meets `ready=false issues=0`
          // with nothing explaining the pair — which is the exact rendering `formatDrReadiness`'
          // own comment says must not be met unexplained, and this log line is the deployed
          // binary's ONLY DR-readiness surface (no route serves a snapshot). Reporting the verdict
          // and withholding its reason would have left the increment's whole new fact reachable by
          // no deployment, which is the shape it exists to close.
          onReport: (r) => {
            console.info(
              `[dr] readiness ready=${r.ready.toString()} issues=${r.counts.totalIssues.toString()}` +
                ` unevidenced=${formatUnevidencedAxes(r.unevidencedAxes)}` +
                // The second axis list, for the first list's reason one fact across: `ready=false
                // issues=0 unevidenced=none` is otherwise a pair with nothing explaining it, and the
                // explanation is that a row this pass read could not be represented. Both lists are
                // three-valued (`null` is *nobody looked*, ADR-0331), and each formatter renders its
                // own third state, so neither can be inferred from the other's text.
                ` unreadable=${formatUnreadableEvidenceAxes(r.unreadableEvidenceAxes)}`,
            );
            // Named separately, and only when there is something to name, because the remedy is the
            // operator's and is not guessable: three of the four axes are hand-typed
            // `--dr-readiness-config` fields each carrying `.default([])`, so a config of `{"input":{}}`
            // meets a permanent `ready=false` with no indication of which fields to fill. `drills` is
            // the exception — it is read from the drill store, so an empty list there means nobody
            // drilled rather than nobody declared.
            const axes = r.unevidencedAxes;
            if (axes !== null && axes.length > 0) {
              const declarable = axes.filter((a) => a !== "drills");
              console.warn(
                `[dr] readiness: no record on ${axes.join(", ")}, so this control is unevidenced ` +
                  `rather than satisfied` +
                  (declarable.length > 0
                    ? ` — supply ${declarable.join(", ")} in --dr-readiness-config`
                    : "") +
                  (axes.includes("drills")
                    ? "; drills come from the drill store, not the config"
                    : ""),
              );
            }
          },
          // Required on the options rather than optional, which is what made this line get written
          // instead of remembered (ADR-0371's `onRefused`). `unevidencedAxes` still deliberately does
          // NOT name the axis, because "no record on drills" is false when one readable drill is
          // sitting beside the refused one — and that sentence is rendered verbatim into a SOC 2 pack
          // by `drAxisUnevidencedFinding`. What has changed is that this is no longer the *only*
          // surface such a row reaches: the snapshot now names the axis on its own second list, which
          // is what the `unreadable=` segment above renders and what stops the control certifying.
          // This keeps the one thing that list cannot carry — WHICH row, and why — and that is the
          // half an operator needs to go and look.
          onUnreadableExecution: (row) => {
            console.error(
              `[dr] readiness: a ${row.axis} row could not be read` +
                ` (${row.identity ?? "unidentified"}): ${row.detail}`,
            );
          },
          onError: (err) => console.error("[dr] readiness error", err),
        },
      );
    }
  }
  // Scheduled access-review campaigns: start due campaigns, generate items from the config's live grants,
  // and auto-revoke lapsed access — persisting through the access-reviews runtime. Enabled by
  // --access-reviews-config over a pg store.
  let accessReviews: AccessReviewsLifecycle | null = null;
  if (options.accessReviewsConfig !== null) {
    if (conn === undefined) {
      console.warn(
        "[access-reviews] --access-reviews-config requires a Postgres store (--store pg); skipping",
      );
    } else {
      accessReviews = buildAccessReviewsLifecycle(
        conn,
        await loadAccessReviewsConfig(options.accessReviewsConfig),
        {
          ...(options.accessReviewsLiveGrants
            ? { grantSource: new AuthLiveGrantSource(apiKeyPrincipalProvider(apiKeys)) }
            : {}),
          onTick: (r) =>
            console.info(
              `[access-reviews] started=${r.startedCampaigns.length.toString()} items=${r.generatedItems.toString()} revoke-decisions=${r.autoRevocations.length.toString()} (recorded, not applied: the reviewed grants are read from configuration, so removing access is an operator edit)`,
            ),
          onError: (err) => console.error("[access-reviews] tick error", err),
          // A sealed pack is `compliance.attestation_recorded`, in the seal's transaction (ADR-0641).
          ...(integrations !== null ? { onEvidenceSealed: integrations.onEvidenceSealed } : {}),
        },
      );
    }
  }
  // Periodic compliance certification: each pass collects live control-evidence (encryption coverage,
  // latest DR-readiness snapshot, latest sealed access-review evidence) per framework, certifies each
  // configured framework, and persists a sealed report. Enabled by --certification-config over a pg store.
  let certification: CertificationLifecycle | null = null;
  if (options.certificationConfig !== null) {
    if (conn === undefined) {
      console.warn(
        "[certification] --certification-config requires a Postgres store (--store pg); skipping",
      );
    } else {
      certification = buildCertificationLifecycle(
        conn,
        await loadCertificationConfig(options.certificationConfig),
        {
          // Without a pinned chain key the tamper-evidence control is unsatisfiable by design (H-19):
          // a chain is only evidence once its signatures verify against a key a writer does not hold.
          chainSignatures: chainTrust === null ? null : resolverFor(chainTrust, null),
          onReports: (reports) => {
            for (const r of reports) {
              console.info(
                `[certification] ${r.framework} automated-controls-pass=${r.certifiable.toString()} (readiness evidence, not a certification) ` +
                  `satisfied=${r.assessment.counts.satisfied.toString()}/${r.assessment.counts.total.toString()} report=${r.reportId}`,
              );
            }
          },
          onError: (err) => console.error("[certification] pass error", err),
          onSourceError: (err) => console.error("[certification] evidence source error", err),
        },
      );
    }
  }
  // Usage metering: each billable request (authenticated tenant, mapped subscription, counted status)
  // accumulates into a billing engine keyed by the tenant's subscription, flushed to Postgres on an
  // interval. Enabled by --metering-config over a pg store.
  let metering: RequestMetering | null = null;
  if (options.meteringConfig !== null) {
    if (conn === undefined) {
      console.warn("[metering] --metering-config requires a Postgres store (--store pg); skipping");
    } else {
      metering = buildRequestMetering(conn, await loadMeteringConfig(options.meteringConfig), {
        onFlush: (written) =>
          console.info(`[metering] flushed ${written.toString()} usage record(s)`),
        onError: (err) => console.error("[metering] flush error", err),
      });
    }
  }
  // Stripe usage sync: periodically report each configured tenant's un-synced usage records to Stripe
  // and mark them synced. Enabled by --stripe-usage-sync-config over a pg store + --stripe-api-key.
  let stripeUsageSync: StripeUsageSync | null = null;
  if (options.stripeUsageSyncConfig !== null && conn !== undefined && stripeApiKey !== null) {
    stripeUsageSync = buildStripeUsageSync(
      conn,
      new StripeClient({ apiKey: stripeApiKey, ...stripeBaseUrlOpt }),
      await loadStripeUsageSyncConfig(options.stripeUsageSyncConfig),
      {
        onSync: (o) =>
          console.info(
            `[stripe-usage] tenant=${o.tenant} synced=${o.synced.toString()} skipped=${o.skipped.toString()} unreadable=${o.unreadable.toString()}`,
          ),
        onError: (err) => console.error("[stripe-usage] sync error", err),
        // `console.error` and not `console.info` beside `onSync`, matching the sibling `onError`: a
        // usage record that cannot be read is revenue this tick did not bill.
        onUnreadable: (row) =>
          console.error(
            `[stripe-usage] unreadable usage row id=${row.identity ?? "<unidentified>"}: ${row.detail}`,
          ),
      },
    );
  }
  // Audit chain: append a signed, hash-linked audit-log entry per request into the tamper-evident chain,
  // so certification's forensic-chain source has a live chain to verify. Enabled by
  // AUDIT_CHAIN_SIGNING_KEY or by a keypair in --audit-chain-config, over a pg store.
  let auditChain: AuditChain | null = null;
  let auditPolicy: TenantAuditPolicyLifecycle | null = null;
  // Keyed on **whether the chain resolved** and no longer on the flag, which is what lets the
  // environment route reach the per-request observer: the flag is now one of two sources, so a
  // deployment with the variable set and no file was previously parsed, logged and then skipped
  // here. The store warning moved to the resolution site, where it is said once for all consumers
  // rather than per surface.
  // `conn !== undefined` is a type-system necessity rather than a live condition: `auditChainProducer`
  // is assigned only inside the branch that established it, so the three cannot disagree.
  if (auditConfig !== null && auditChainProducer !== null && conn !== undefined) {
    // Live per-tenant sampling from meta.operate_tenant_settings (overrides the config map, no redeploy).
    // Enabled by --audit-sampling-refresh-ms; refreshed into an in-memory snapshot the observer reads.
    if (options.auditSamplingRefreshMs !== null) {
      auditPolicy = buildTenantAuditPolicyCache({
        settingsStore,
        tenants: new PostgresTenantSource(conn),
        intervalMs: options.auditSamplingRefreshMs,
        onError: (err, tenantId) =>
          console.error(`[audit-sampling] tenant=${tenantId} settings load error`, err),
        refreshOnError: (err) => console.error("[audit-sampling] refresh error", err),
        // A tenant's own administrator writes this policy, so it may record more than the
        // deployment does and never less (M-19).
        floor: (tenantId) => resolveAuditPolicy(tenantId, auditConfig),
        onNarrowingIgnored: (tenantId, fields) =>
          console.warn(
            `[audit-sampling] tenant=${tenantId} stored auditSampling would record less than this` +
              ` deployment does (${fields.join(", ")}); ignored — a tenant policy only widens`,
          ),
      });
      console.info(
        "[audit-sampling] live tenant policies: on — a tenant's auditSampling can widen what is recorded, never narrow it",
      );
    }
    auditChain = buildAuditChain(conn, auditConfig, {
      // The producer the audit-log emitter already anchors into, so per-request entries and
      // per-record anchors share one chain (and one advisory lock) per tenant.
      store: auditChainProducer,
      onError: (err) => console.error("[audit-chain] append error", err),
      ...(auditPolicy !== null ? { policyCache: auditPolicy.cache } : {}),
      // A request whose entity write is already anchored with its record id, actor and redacted
      // before/after is not anchored a second time as a thinner request-level entry.
      ...(entityAudit !== null
        ? { supersedes: (e: PipelineExecution) => entityAudit.supersedes(e) }
        : {}),
    });
    // Register the sealing key's public half into the platform key registry (best-effort — a registry
    // failure must not stop serving) so a chain entry's signingKeyFingerprint resolves to a known key.
    try {
      const registered = await registerAuditChainKey(new PostgresKeyRegistry(conn), auditConfig);
      console.info(`[audit-chain] registered sealing key ${registered.keyId}`);
      if (chainTrust !== null) {
        const untrusted = await untrustedRegisteredChainKeys(
          new PostgresKeyRegistry(conn),
          chainTrust.keys,
        );
        if (untrusted.length > 0) {
          console.warn(
            `[audit-chain] ${untrusted.length.toString()} registered chain key(s) are not trusted by the` +
              ` pinned passes [${untrusted.map((f) => f.slice(0, 16)).join(", ")}] — entries they signed` +
              " read untrusted_key; if one is a key this deployment rotated away from, add its public" +
              " half to AUDIT_CHAIN_TRUSTED_PUBLIC_KEYS",
          );
        }
      }
    } catch (err) {
      console.error("[audit-chain] key registration failed", err);
    }
  }
  // Periodic per-tenant chain checkpointing: anchor a ChainCheckpoint at each configured scope's tail so
  // verification stays bounded (verify only the suffix after the latest checkpoint). Enabled by
  // --checkpoint-config over a pg store; reuses the audit chain's signing key, so it needs --audit-chain-config.
  let checkpoints: CheckpointLifecycle | null = null;
  if (options.checkpointConfig !== null || options.checkpoints) {
    // Name the flag the operator passed, not the one this block was written for. A message naming
    // `--checkpoint-config` to somebody who passed `--checkpoints` is a remedy they cannot act on
    // (ADR-0334), and the boolean is the shipped default, so that is the reading an operator gets.
    const checkpointFlag =
      options.checkpointConfig !== null ? "--checkpoint-config" : "--checkpoints";
    if (conn === undefined) {
      console.warn(
        `[checkpoint] ${checkpointFlag} requires a Postgres store (--store pg); skipping`,
      );
    } else if (auditConfig === null) {
      console.warn(
        `[checkpoint] ${checkpointFlag} needs the chain signing key — set` +
          ` ${AUDIT_CHAIN_SIGNING_KEY_VAR} or put a keypair in --audit-chain-config; skipping`,
      );
    } else {
      // One config, two routes: the named literal or the file. Parsed through the same schema
      // either way (the literal IS a `parse`), so the scheduler cannot tell them apart.
      const checkpointConfig =
        options.checkpointConfig !== null
          ? await loadCheckpointConfig(options.checkpointConfig)
          : DEFAULT_CHECKPOINT_CONFIG;
      const statuses = chainScopeStatuses(checkpointConfig.tenantStatuses);
      // What this pass will actually cover, said before it runs. An empty config resolves to the
      // platform chain ALONE, and on a deployment whose platform chain is empty ADR-0399's
      // `isEmptyScope` discards the report — so the pass prints nothing, ever, while every tenant's
      // chain goes unanchored. Measured live both arms. Fed the scope list this block's **own**
      // resolver produced, so the line cannot disagree with the thing it describes (ADR-0361).
      const checkpointScopes = surveyChainScopes({
        allTenants: checkpointConfig.allTenants,
        staticScopes: configScopes(checkpointConfig),
        includePlatform: checkpointConfig.includePlatform,
        intervalMs: checkpointConfig.intervalMs,
        tenantStatuses: statuses,
      });
      const checkpointScopeLine = `[checkpoint] ${formatChainScopes("scope", checkpointScopes)}`;
      if (checkpointScopes.coverage === "nothing") console.error(checkpointScopeLine);
      else if (!COVERAGE_REACHES_A_TENANT[checkpointScopes.coverage])
        console.warn(checkpointScopeLine);
      else console.info(checkpointScopeLine);
      // The tenant registry (meta.tenants) is always in `meta`, independent of the chain `schema`.
      const liveScopes = checkpointConfig.allTenants
        ? {
            tenants: tenantSourceScopes(new PostgresTenantSource(conn, { statuses }), {
              includePlatform: checkpointConfig.includePlatform,
            }),
          }
        : {};
      checkpoints = buildCheckpointLifecycle(conn, checkpointConfig, {
        signer: ed25519ChainSigner(auditConfig),
        // The verification's key resolver, not a composed `verify` seam: `buildCheckpointLifecycle`
        // owns both chain stores, so it composes the verifier over the same pair it anchors
        // (ADR-0371). Same line and same reason as the integrity proof's two blocks down.
        registry: requirePinnedChainKeys(chainTrust),
        ...liveScopes,
        // `provenance` is the anchor's own statement of what verified its prefix, so the line that
        // says a checkpoint was written says which of the two folds earned it.
        onCheckpoint: (scope, cp) =>
          console.info(
            `[checkpoint] scope=${scope ?? "platform"} seq=${cp.sequenceNumber.toString()} root=${cp.rootHash.slice(0, 12)} provenance=${cp.provenance ?? "unstated"}`,
          ),
        // A scope that is NOT anchored, which is a standing condition an operator has to see: an
        // un-anchored scope is re-folded from genesis on every later pass, and the reason it refused
        // is the finding. Error level, and distinct from `onError` on ADR-0322's split — this one
        // says a verification happened and names what it found, where `onError` says the
        // verification could not be performed and asserts nothing about it.
        onRefused: (scope, verification) =>
          console.error(
            `[checkpoint] REFUSED scope=${scope ?? "platform"} — not anchored\n${formatChainVerification(verification)}`,
          ),
        // The anchor table's own findings, which are a **separate** report from the one above and
        // not a reason to withhold the anchor (ADR-0375). ADR-0374 withheld it, because its
        // detector was `latest()` — one row — so a fresh anchor at the tail hid a refused row
        // beneath it; the audit reads the whole table, so nothing is hidden and the scope gets its
        // bounded verification and its truncation witness back. This callback is the **only** record
        // of the finding on a deployment running no integrity proof, because nothing in the database
        // distinguishes a refused or relocated checkpoint row from a sound one.
        onAnchorFindings: (scope, audit) =>
          console.error(
            `[checkpoint] ANCHOR FINDINGS scope=${scope ?? "platform"}\n${formatAnchorAudit(audit)
              .map((l) => `  ${l}`)
              .join("\n")}`,
          ),
        onError: (err) => console.error("[checkpoint] pass error", err),
      });
    }
  }
  // Audit-integrity proof: periodically run BOTH halves of the proof ADR-0286 built — each audit row
  // against the chain entry that commits to it, and the chain's own links + signatures — and append the
  // verdict to the chain. A check nobody performs proves nothing; this is the thing that performs it.
  let integrityProof: IntegrityProofLifecycle | null = null;
  let integrityWiring: IntegrityProofWiring | null = null;
  if (options.integrityProofConfig !== null || options.integrityProof) {
    // The checkpoint block's reason, one flag over.
    const proofFlag =
      options.integrityProofConfig !== null ? "--integrity-proof-config" : "--integrity-proof";
    if (conn === undefined) {
      console.warn(
        `[integrity-proof] ${proofFlag} requires a Postgres store (--store pg); skipping`,
      );
    } else if (auditConfig === null) {
      console.warn(
        `[integrity-proof] ${proofFlag} needs the chain signing key — set` +
          ` ${AUDIT_CHAIN_SIGNING_KEY_VAR} or put a keypair in --audit-chain-config; skipping`,
      );
    } else {
      const proofConfig =
        options.integrityProofConfig !== null
          ? await loadIntegrityProofConfig(options.integrityProofConfig)
          : options.integrityProofFullEvery !== null
            ? {
                ...DEFAULT_INTEGRITY_PROOF_CONFIG,
                fullFoldEveryPasses: options.integrityProofFullEvery,
              }
            : DEFAULT_INTEGRITY_PROOF_CONFIG;
      const statuses = chainScopeStatuses(proofConfig.tenantStatuses);
      // The same line as the checkpoint block's, for the same reason and read off this block's own
      // resolver. Both are needed rather than one: the two configs are independent, so a deployment
      // can cover every tenant with one pass and the platform chain alone with the other.
      const proofScopes = surveyChainScopes({
        allTenants: proofConfig.allTenants,
        staticScopes: integrityConfigScopes(proofConfig),
        includePlatform: proofConfig.includePlatform,
        intervalMs: proofConfig.intervalMs,
        tenantStatuses: statuses,
      });
      const proofScopeLine = `[integrity-proof] ${formatChainScopes("scope", proofScopes)}`;
      if (proofScopes.coverage === "nothing") console.error(proofScopeLine);
      else if (!COVERAGE_REACHES_A_TENANT[proofScopes.coverage]) console.warn(proofScopeLine);
      else console.info(proofScopeLine);
      // The tenant registry (meta.tenants) is always in `meta`, independent of the chain `schema`.
      const liveScopes = proofConfig.allTenants
        ? {
            tenants: tenantSourceScopes(new PostgresTenantSource(conn, { statuses }), {
              includePlatform: proofConfig.includePlatform,
            }),
          }
        : {};
      // Escalation: a compromised verdict becomes a declared incident + a page, once per
      // episode rather than once per pass. The audit emitter is passed so the escalation
      // itself lands in meta.audit_log and is anchored in the chain (ADR-0286/0288); the
      // incident declarer persists the `IncidentRecord` so its lifecycle outlives this process
      // and its id is allocated from the rows that exist rather than a restarting counter
      // (ADR-0289).
      const escalationConfig = proofConfig.escalation;
      const integrityDeclarer =
        escalationConfig === undefined ? null : new PostgresIncidentDeclarer({ conn });
      const escalator =
        escalationConfig === undefined || integrityDeclarer === null
          ? null
          : new IntegrityEscalator({
              config: escalationConfig,
              ...(auditEmitter !== null ? { audit: auditEmitter } : {}),
              declarer: integrityDeclarer,
              page: async (page, incident): Promise<void> => {
                // `affectedTenantIds` is empty for the platform chain, which is the genuinely
                // unrecordable case the integrity escalator already documents.
                await deliverAndRecord(
                  integrityPager,
                  page,
                  "integrity-proof",
                  incident.affectedTenantIds[0] ?? null,
                );
              },
              // Closes the alert the declaration opened once the proof stops finding the tamper.
              // Not routed through `deliverAndRecord`: a resolve is not a page, and recording it as
              // `platform.page_delivered` would claim somebody was woken (ADR-0326).
              resolvePage: async (page): Promise<void> => {
                await resolveAndNote(integrityPager, page, "integrity-proof");
              },
              onError: (err) => console.error("[integrity-proof] escalation error", err),
            });
      integrityWiring = {
        flag: proofFlag,
        proof: proofConfig,
        escalation:
          escalator === null || integrityDeclarer === null || escalationConfig === undefined
            ? null
            : { escalator, declarer: integrityDeclarer, config: escalationConfig },
      };
      integrityProof = buildIntegrityProofLifecycle(conn, proofConfig, {
        signer: ed25519ChainSigner(auditConfig),
        registry: requirePinnedChainKeys(chainTrust),
        ...liveScopes,
        // A tenant's trail first found compromised is `audit.high_severity_event`, in the verdict
        // row's transaction (ADR-0641).
        ...(integrations !== null
          ? { onCompromiseRecorded: integrations.onIntegrityCompromise }
          : {}),
        // The mode and its reason ride on the hourly line, not only on `onFinding`'s COMPROMISED
        // one: a deployment whose anchors cannot be trusted folds from genesis on every pass and
        // still answers `verdict=verified`, so without the reason the one standing condition an
        // operator has to act on — and the unbounded cost it carries — is reported nowhere
        // (ADR-0371). The stored verdict commits to the mode and deliberately not to the reason.
        onPass: (report) => {
          servingMetrics?.recordIntegrityVerdict(report.scope, report.verdict);
          console.info(
            `[integrity-proof] scope=${report.scope ?? "platform"} verdict=${report.verdict}` +
              ` chain=${report.chain.mode}` +
              (report.chain.fullBecause === null ? "" : `:${report.chain.fullBecause}`) +
              ` sigs=${report.chain.signatures.checked.toString()}`,
          );
        },
        // A provable tamper is the one outcome worth shouting about; `unproven` is not a finding.
        onFinding: (report) =>
          console.error(`[integrity-proof] COMPROMISED\n${formatIntegrityProof(report)}`),
        ...(escalator !== null
          ? {
              escalate: async (report) => {
                const escalation = await escalator.observe(report);
                if (escalation.kind !== "none") {
                  console.error(`[integrity-proof] ${formatIntegrityEscalation(escalation)}`);
                }
                return escalation;
              },
            }
          : {}),
        onError: (err) => {
          servingMetrics?.recordIntegrityError();
          console.error("[integrity-proof] pass error", err);
        },
        // A scope the pass no longer walks leaves the verdict gauge (ADR-0603) — otherwise a retired
        // scope's last verdict, `compromised` included, counted until restart.
        onPassComplete: (scopes) => servingMetrics?.retainIntegrityScopes(scopes),
        // `console.error` and not `console.warn`, because this is the detector reporting that it
        // did not run: the previous pass's verdict stands and is now stale by an interval, and for
        // a scope whose fold never fits the interval this is the *only* line that will ever appear
        // again — `onPass` is unreachable there, so a warn would make a dead detector a quiet one.
        // Deliberately not deduplicated: repeated for as long as it has not run is the signal.
        onPassSkipped: (reason) => {
          servingMetrics?.recordIntegrityPassSkipped();
          console.error(
            `[integrity-proof] a pass was already in flight, so this tick verified NOTHING` +
              ` (${reason}) — the last verdict per scope is now at least one interval stale. One` +
              ` pass holds a whole scope's chain, so if this repeats, the fold is outlasting` +
              ` --integrity-proof's interval: raise it, narrow the scope set with` +
              ` --integrity-proof-config, or lower the chain's sampleRate`,
          );
        },
      });
      servingMetrics?.integrityProofWired();
    }
  }
  // Tenant lifecycle enforcement on the request path (ADR-0334). The column has existed since
  // Phase 1 and nothing on this path read it, so a `suspended` tenant kept writing and a tenant
  // whose Article 17 erasure was verified and queued kept writing into data about to be destroyed.
  //
  // On by default on a Postgres store, with `--no-tenant-status-gate` as the hatch — see
  // `ServeOptions.tenantStatusGate` for why the default moved. The gate refuses a credential whose
  // tenant has no `meta.tenants` row, so the survey names those tenants at boot instead of leaving
  // an operator to read it off a 403: a surface that refuses has to say so first.
  let tenantStatusGate: TenantStatusGateOptions | undefined;
  if (options.tenantStatusGateSource === "disabled_by_flag") {
    console.warn(
      "[tenant-status] gate OFF (--no-tenant-status-gate): meta.tenants.status is unenforced on the" +
        " request path, so a suspended, archived or pending_deletion tenant keeps writing",
    );
  }
  if (options.tenantStatusGate) {
    if (conn === undefined) {
      console.error(
        "[tenant-status] --tenant-status-gate needs a Postgres store; NOT mounted, so" +
          " meta.tenants.status is unenforced on the request path",
      );
    } else {
      const directory = new CachedTenantStatusDirectory(
        tenantStatusDirectoryFromStore(new PostgresTenantStore(conn)),
        {
          ...(options.tenantStatusTtlMs !== null ? { ttlMs: options.tenantStatusTtlMs } : {}),
          onRefreshError: (tenantId, err, servedStale) =>
            console.error(
              `[tenant-status] refresh failed for ${tenantId} (` +
                `${servedStale ? "serving the last known answer" : "no cached answer — refusing"})`,
              err,
            ),
        },
      );
      tenantStatusGate = {
        directory,
        events: {
          onRefused: ({ decision, operationId, tenantId, status }) =>
            console.warn(
              `[tenant-status] ${decision} tenant=${tenantId} status=${status ?? "-"}` +
                ` op=${operationId}`,
            ),
        },
      };
      const survey = await surveyTenantStatusCoverage(
        directory,
        apiKeys.map((k) => k.tenantId),
      );
      if (survey.missing.length > 0) {
        console.error(
          `[tenant-status] ${survey.missing.length.toString()} configured API-key tenant(s) have no` +
            ` meta.tenants row and EVERY request from them will be refused 403: ` +
            survey.missing.join(", "),
        );
      }
      if (survey.unreachable.length > 0) {
        console.warn(
          "[tenant-status] could not read the status of " +
            `${survey.unreachable.length.toString()} configured tenant(s) at boot (reported as` +
            " unreachable, not as absent): " +
            survey.unreachable.join(", "),
        );
      }
      for (const { tenantId, status } of survey.blocked) {
        console.warn(`[tenant-status] tenant ${tenantId} is ${status}: writes will be refused`);
      }
      console.info(
        `[tenant-status] gate mounted over ${survey.checked.length.toString()} configured tenant(s)` +
          `; /v1/platform routes exempt` +
          (options.tenantStatusGateSource === "default"
            ? " (on by default; --no-tenant-status-gate turns it off)"
            : ""),
      );
    }
  }
  // Unconditional, and deliberately so. ADR-0334's `--tenant-status-gate` survey runs only when
  // the gate is on, because the gate is what would 403. This finding is a property of the
  // deployment's own `--api-key` specs and is true whether or not a registry surface is mounted: the
  // ten stores carrying a NOT NULL `meta.users` reference fail at their first INSERT either way, and
  // nothing else in the boot path said so.
  //
  // Only specs that **name** a principal. A bare `key:role:tenant` resolves as a `service_account`
  // sharing `DEFAULT_PRINCIPAL_ID` (ADR-0331) and every per-person surface already refuses it, so
  // listing it would name a row that must *not* be created — provisioning it would undo ADR-0331's
  // fix by making the shared placeholder satisfy those guards again.
  if (conn !== undefined) {
    try {
      const readiness = await surveyUserFkReadiness(
        conn,
        apiKeys.filter((spec) => spec.namesPrincipal).map((spec) => spec.principalId),
        schemaOpt,
      );
      const line = formatUserFkReadiness(readiness);
      if (line !== null) console.warn(`[platform-users] ${line}`);
    } catch (err) {
      // A survey that cannot run must not stop the boot: this is a finding, not a gate.
      console.warn(
        `[platform-users] readiness survey failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // The rate-limit checker. Absent ⇒ `buildOperateGateway` installs `InMemoryRateLimitChecker` at
  // 10,000/window, which is what every deployment has had: `PostgresRateLimitChecker` existed with
  // tests and nothing in this binary constructed it, so `meta.rate_limit_decisions` never held a
  // row. The window was never sliding and is still per replica: `PostgresRateLimitChecker` persists
  // its *decisions* and counts a fixed window in process (`RATE_LIMIT_WINDOW_SEMANTICS`), said at
  // boot below so N replicas are not read as one limit.
  let rateLimitChecker: PostgresRateLimitChecker | undefined;
  if (options.rateLimitPolicies !== null && conn !== undefined) {
    // Probed **once at boot** rather than lazily on the request path: the remedy for an unpatched
    // catalog is standing manual SQL an operator runs once, and a per-request error cannot carry
    // that legibly where a boot line can.
    const decisionSchema = await probeDecisionSchema(conn);
    for (const defect of decisionSchema.defects) console.error(`[rate-limit] ${defect}`);
    if (decisionSchema.remediationSql.length > 0) {
      console.error(
        `[rate-limit] run once, as the table owner:\n  ${decisionSchema.remediationSql.join("\n  ")}`,
      );
    }
    // Mounted either way, loudly — ADR-0322's rule rather than a refusal that never fires. The limit
    // is enforced correctly whether or not the decision row can be written; what is lost is the
    // record, and refusing here would cost the enforcement to protect its own projection.
    rateLimitChecker = new PostgresRateLimitChecker({
      conn,
      policies: options.rateLimitPolicies,
      schema: decisionSchema,
    });
    console.info(`[rate-limit] ${RATE_LIMIT_WINDOW_SEMANTICS}`);
  }
  // The gateway's replay guard. Absent ⇒ `buildOperateGateway` installs `InMemoryIdempotencyStore`,
  // which is a `Map` in one process: `PostgresIdempotencyStore` existed with tests and nothing
  // constructed it, so every deployment's idempotency has been per-replica and per-restart —
  // including on `--tenant-deletion-routes`, the one route here that requires a key. Said out loud
  // either way, because the guarantee it buys is bounded (ADR-0322's rule): a key is reserved
  // before the handler runs, so a concurrent retry is answered 409 in progress, and the bound that
  // remains is the reservation's lease — a handler that outlives it can be re-executed by a retry.
  let idempotencyStore: ReportingIdempotencyStore | undefined;
  let idempotencyPrune: IdempotencyPruneScheduler | null = null;
  if (options.pgIdempotencyStore && conn !== undefined) {
    const pgIdempotency = new PostgresIdempotencyStore(conn);
    idempotencyStore = new ReportingIdempotencyStore(pgIdempotency, {
      // Reported, never thrown. Completing or releasing a reservation runs *after* the handler's
      // own transaction committed, so raising would turn a successful mutation into a 500 — and a
      // client retrying that 500 re-executes, so the throw would cause the exact harm the record
      // prevents. ADR-0333's rule, and the hole is logged rather than absorbed.
      onPersistError: (err, where) =>
        console.error(
          `[idempotency] tenant ${where.tenantId} key ${where.key}: ` +
            (where.operation === "release"
              ? "reservation not given back; a retry is answered 409 in progress until its lease lapses"
              : "record not stored; a retry of this mutation will re-execute") +
            `: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
    console.info(`[idempotency] meta.gateway_idempotency_records: ${IDEMPOTENCY_GUARANTEE}`);
    console.info(`[idempotency] ${IDEMPOTENCY_FK_HINT}`);
    // Not a second flag: a durable store that needs another opt-in to stop growing is a feature
    // with a trap in it, so mounting the store mounts the reaper.
    // ADR-0659: with the due-work probe, the hourly reap deletes only for tenants holding a lapsed
    // record; a probe that fails is reported and that pass deletes for every active tenant.
    const idempotencyProbeConn = conn;
    idempotencyPrune = new IdempotencyPruneScheduler({
      store: pgIdempotency,
      tenants: new PostgresTenantSource(conn),
      ...(workProbe.dueWork === "available"
        ? {
            dueTenants: async (at: Date) => {
              const due = await dueTenantSet(
                idempotencyProbeConn,
                "idempotency_retention",
                at.toISOString(),
              );
              if (due.ok) return due.ids;
              console.warn(
                "[idempotency] due-work probe failed; this reap visited every active tenant",
                due.error,
              );
              return null;
            },
          }
        : {}),
      onError: (err) =>
        console.error(
          `[idempotency] prune failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
  } else if (options.pgIdempotencyStore) {
    console.warn(
      "[idempotency] --idempotency-store pg needs a Postgres connection; the in-memory guard is" +
        " per process and a retry on another replica will re-execute",
    );
  }
  // Operational retention. Said either way: four tables grow with traffic for ever without it.
  let operationalRetention: OperationalRetentionScheduler | null = null;
  if (options.retention !== null && conn !== undefined) {
    console.info(
      `[retention] ${formatRetentionPolicy(options.retention, DEFAULT_RETENTION_INTERVAL_MS)}`,
    );
    operationalRetention = new OperationalRetentionScheduler({
      conn,
      // Every status: a retired tenant's operational rows age out like anyone's.
      tenants: new PostgresTenantSource(conn, { statuses: chainScopeStatuses(undefined) }),
      policy: options.retention,
      onPass: (result) => console.info(`[retention] ${formatRetentionPass(result)}`),
      onError: (err) =>
        console.error(
          `[retention] pass failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
  } else if (conn !== undefined) {
    console.info(
      "[retention] off: job_runs, gateway_pipeline_executions, rate_limit_decisions and" +
        " notification_dispatches grow without bound; --retention-sweep prunes them",
    );
  }
  // Sampled `PipelineExecution` capture — the writer `meta.gateway_pipeline_executions` never had,
  // and the only thing that gives `GatewayReplayer` a row to read.
  let executionCapture: GatewayExecutionCaptureObserver | null = null;
  if (options.gatewayExecutionCapture !== null && conn !== undefined) {
    executionCapture = new GatewayExecutionCaptureObserver({
      store: new PostgresPipelineExecutionStore(conn),
      config: options.gatewayExecutionCapture,
      onError: (err) =>
        console.error(
          `[gateway-capture] execution not stored: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
    // The figure at boot whether or not anything goes wrong: a cost accepted silently is a cost
    // nobody chose.
    console.info(`[gateway-capture] ${describeCaptureCost(options.gatewayExecutionCapture)}`);
    console.info(`[gateway-capture] ${CAPTURE_FK_HINT}`);
    // Said because the replay surface finds it on every row otherwise, and an operator should
    // know before the sweep tells them. Measured live: with the in-memory checker, 0 decisions are
    // written while every captured execution still stamps an `rld_…` id, so `GatewayReplayer`
    // reports `rate_limit_decision_not_found` for **every** request (6 of 6). Declaring a policy
    // makes both halves line up (3 decisions, 3 executions, 0 findings). The id is not wrong — the
    // decision really was taken — it is simply not persisted, so the reference dangles by
    // configuration rather than by defect.
    if (options.rateLimitPolicies === null) {
      console.warn(
        "[gateway-capture] no --rate-limit-policy declared: the in-memory checker persists no" +
          " decision row, so every captured execution will carry a rate_limit_decision_id that" +
          " resolves to nothing and `operate-server replay --subsystem gateway` will report" +
          " rate_limit_decision_not_found on every row",
      );
    }
  } else if (options.gatewayExecutionCapture !== null) {
    console.warn(
      "[gateway-capture] --gateway-execution-capture needs a Postgres connection; skipping",
    );
  }
  // Compose the per-request observers (SLO + metering + audit chain) into one execution sink.
  const executionSinks: ((execution: PipelineExecution) => void)[] = [];
  if (sloEnforcement !== null) executionSinks.push(sloEnforcement.observer.asExecutionSink());
  if (metering !== null) executionSinks.push(metering.observer.asExecutionSink());
  if (auditChain !== null) executionSinks.push(auditChain.observer.asExecutionSink());
  if (executionCapture !== null) executionSinks.push(executionCapture.asExecutionSink());
  if (servingMetrics !== null) executionSinks.push(servingMetrics.executionSink);
  executionSinks.push(serveTracing.tracing.executionSink);
  const onExecution =
    executionSinks.length > 0
      ? (execution: PipelineExecution): void => {
          for (const sink of executionSinks) sink(execution);
        }
      : undefined;
  // One instance for both literals: it bounds this process's auth stage, which a per-tenant gateway
  // shares. Said either way at boot, because "off" is the default and a default an operator cannot
  // see is one they believe was chosen for them.
  const servedEdgeTrust = options.trustedEdgeClientCert ? "trusted" : "untrusted";
  const preAuthLimiter =
    options.preAuthRateLimit !== null
      ? new PreAuthLimiter(options.preAuthRateLimit, servedEdgeTrust)
      : undefined;
  console.info(`[pre-auth] ${formatPreAuthLimit(options.preAuthRateLimit, servedEdgeTrust)}`);
  const { httpServer, gateway } = buildOperateHttpServer({
    manifest,
    ...(preAuthLimiter !== undefined ? { preAuthLimiter } : {}),
    ...(recruitingCareers !== undefined ? { recruitingCareers } : {}),
    // Read on the document's first request, not here — by then every mount has recorded itself.
    openApiCoverage: () => coverageFromMountedSurfaces(mountedOutOfRegistry),
    store,
    apiKeys,
    cursorSealing,
    allocator,
    settingsStore,
    // Absent on `--store memory`, where there is no user store to read — so the viewer carries the
    // person's `userId` (which comes from the principal) and no name, which is what every console
    // rendered before these fields existed.
    ...(userIdentity !== undefined ? { userIdentity } : {}),
    // Absent on `--store memory` for the same reason, where a payroll profile then cannot name a
    // sign-in at all (ADR-0617).
    ...(payrollSignIns !== undefined ? { payrollSignIns } : {}),
    // Unconditional, for `edgeTrust`'s reason one option over: this is the literal where the grant
    // was dropped for four phases, and `compileOperateServer` defaults it to `["erp_admin"]`, so a
    // drop here is invisible to `tsc` and produces a *working* deployment governed by a role name
    // no flag could name. Both literals pass it, and this hop DOES have a class fence now —
    // `node.test.ts` compares both literals against every field `BuildOperateHttpServerOptions`
    // declares, which is what `server.test.ts` does one hop in and what three accumulated
    // per-field pins here should have been. The by-name pin stays beside it rather than being
    // replaced: the class rule is satisfied by moving a field into its `notPassed` map with a
    // plausible reason, and for this field there is no plausible reason.
    adminRoles: options.adminRoles,
    policyForEntity: sensitivePolicyForEntity,
    writeMaskMode,
    allowUncoveredSettlement: options.allowUncoveredSettlement,
    segregationOfDuties: options.segregationOfDuties,
    ...(entityAudit !== null ? { entityAudit } : {}),
    ...(subjectAccess !== undefined ? { subjectAccess } : {}),
    ...(unusualEntries !== undefined ? { unusualEntries } : {}),
    ...(recordImport !== undefined ? { recordImport } : {}),
    ...(billExtraction !== undefined ? { billExtraction } : {}),
    ...(fileService !== null ? { files: fileService } : {}),
    ...(abac !== undefined ? { abac } : {}),
    ...(sessionRevocation !== undefined ? { sessionRevocation } : {}),
    ...(sessionStanding !== undefined ? { sessionStanding } : {}),
    ...(foreignTokenScopes !== undefined ? { foreignTokenScopes } : {}),
    // Unconditional, so a drop at this literal is a compile error rather than a silent safe
    // default — ADR-0391's finding, and the reason `edgeTrust` is required at both ends of the
    // forwarding literal in `server.ts`.
    edgeTrust: options.trustedEdgeClientCert ? "trusted" : "untrusted",
    ...(mtlsClients.kind === "configured"
      ? { mtlsClients: { lookup: mtlsClients.lookup, clients: mtlsClientSpecs } }
      : {}),
    ...(requestSigning.kind === "configured"
      ? { requestSigning: { lookup: requestSigning.lookup, keys: hmacKeySpecs } }
      : {}),
    ...(regionGuard !== undefined ? { regionGuard } : {}),
    ...(extraRoutes !== undefined ? { extraRoutes } : {}),
    ...(entitlementResolver !== undefined ? { entitlementResolver } : {}),
    ...(webhookRoute !== undefined ? { webhookRoute } : {}),
    ...(billingPortal !== undefined ? { billingPortal } : {}),
    ...(additionalWriteEffects.length > 0 ? { additionalWriteEffects } : {}),
    ...(einvoicing !== null
      ? { additionalWriteGuards: [einvoicing.guard], einvoicing: einvoicing.routes }
      : {}), // E-invoicing
    ...(teamChat !== undefined ? { teamChat } : {}), // Team chat (ADR-0566)
    ...(reportBuilder !== undefined ? { reportBuilder } : {}), // Report builder (ADR-0578)
    ...(options.recordSearch ? { recordSearch: recordSearchWiring } : {}), // Record search (ADR-0642)
    ...(jobInvoker !== undefined ? { jobInvoker } : {}),
    ...(jobInvoker !== undefined && options.jobInvokeRoles.length > 0
      ? { jobInvokeRoles: options.jobInvokeRoles }
      : {}),
    ...(jobInvoker !== undefined && invokeActionRoles.size > 0
      ? { jobInvokeActionRoles: invokeActionRoles }
      : {}),
    defaultScheme: options.defaultScheme,
    ...(jwt !== null ? { jwt } : {}),
    ...(onExecution !== undefined ? { onExecution } : {}),
    ...(tenantStatusGate !== undefined ? { tenantStatusGate } : {}),
    ...(agentDirectory !== undefined ? { agents: agentDirectory } : {}),
    ...(agentProposals !== undefined ? { agentProposals } : {}),
    ...(rateLimitChecker !== undefined ? { rateLimitChecker } : {}),
    ...(idempotencyStore !== undefined ? { idempotencyStore } : {}),
  });
  agentBootFacts.value = httpServer.agentFacts;
  // Scheduled saved reports (ADR-0582): a tenant serving its own activated manifest runs its reports
  // through its own gateway's engine, the agent runner's reason.
  let reportScheduleScheduler: ReportScheduleScheduler | null = null;
  if (options.reportSchedules && reportBuilder?.schedules !== undefined && conn !== undefined) {
    const bootRunner = httpServer.reportBuilderRunner;
    const runnerFor = async (tenantId: string): Promise<ReportRunnerResolution> => {
      const cache = gatewayCache;
      if (cache !== null) {
        const served = await cache.serverFor(tenantId);
        if (served.kind === "server") {
          const runner = served.server.reportBuilderRunner;
          return runner === null
            ? { kind: "unavailable", reason: "this tenant's gateway has no report builder" }
            : { kind: "runner", runner };
        }
        if (served.kind !== "none") {
          return {
            kind: "unavailable",
            reason: `this tenant's own activated manifest cannot be served (${served.reason})`,
          };
        }
      }
      return bootRunner === null
        ? { kind: "unavailable", reason: "the gateway has no report builder" }
        : { kind: "runner", runner: bootRunner };
    };
    // A manifest's declared reports run on their own schedules on the same tick (ADR-0620): each
    // recipient that is an active person here is run as themselves and sent a notice, never the rows.
    const declaredSchedules = bootRunner?.declaredSchedules() ?? [];
    const declaredWebhooks =
      integrations !== null ? declaredWebhookPort(integrations.store, integrations.service) : null;
    console.log(
      `[report-schedules] the manifest declares ${declaredSchedules.length.toString()} report schedule(s) run here` +
        (declaredSchedules.length === 0
          ? ""
          : ` (${declaredSchedules.map((d) => `${d.reportId} "${d.schedule.cron}" ${d.schedule.timezone}`).join(", ")}); each slot is claimed once across replicas, each recipient that is an active person of the company is run as themselves and given a stored delivery kept ${options.reportRunRetentionDays.toString()} day(s)`),
    );
    // A storage or webhook delivery the deployment cannot serve is said now, not first at the slot.
    for (const d of declaredSchedules) {
      if (d.schedule.storage.length > 0) {
        const storage = declaredReportStorage;
        const unserved = d.schedule.storage.filter(
          (x) => storage === null || x.bucket !== storage.bucket,
        );
        if (unserved.length > 0)
          console.warn(
            `[report-schedules] declared report ${d.reportId} stores to ${unserved.map((x) => x.bucket).join(", ")}, ` +
              (storage === null
                ? "and this deployment has no object storage (OBJECT_STORAGE_*), so each slot records r2_storage_not_configured"
                : `and this deployment's object storage is the bucket ${storage.bucket}, so each slot records r2_bucket_not_served`),
          );
      }
      if (d.schedule.webhooks.length > 0 && declaredWebhooks === null)
        console.warn(
          `[report-schedules] declared report ${d.reportId} names ${d.schedule.webhooks.length.toString()} webhook(s), and --integrations is off, so each slot records webhook_integrations_not_configured`,
        );
      for (const x of d.schedule.channelsNotServed)
        console.warn(`[report-schedules] declared report ${d.reportId}: ${x.detail}`);
    }
    reportScheduleScheduler = new ReportScheduleScheduler({
      deps: { ...reportBuilder.schedules.run, runnerFor },
      declared: new DeclaredReportScheduleRunner({
        runnerFor,
        people: new ReportPeopleDirectory(new PostgresUserStore(conn, schemaOpt)),
        notices: reportBuilder.schedules.run.notices,
        store: reportBuilder.schedules.declared!, // set in the same block as the schedules wiring
        retentionDays: options.reportRunRetentionDays,
        defaultLocale: manifest.i18n?.defaultLocale ?? "en",
        replicaId: `${hostname()}:${process.pid.toString()}`,
        storage: declaredReportStorage,
        webhooks: declaredWebhooks,
        // An expired storage delivery's object goes with its row (ADR-0637).
        onObjectSweep: (e) =>
          (e.failed + e.notReachable + e.otherBucket + e.outsidePrefix > 0
            ? console.warn
            : console.log)(
            `[report-schedules] tenant ${e.tenantId}: ${e.removed.toString()} expired report object(s) deleted from storage` +
              (e.versionsRemoved > 0
                ? ` (${e.versionsRemoved.toString()} in a versioned bucket, every version deleted)`
                : "") +
              (e.failed > 0
                ? `, ${e.failed.toString()} delete(s) failed and are tried again next sweep`
                : "") +
              // ADR-0647: kept, not dropped — the remedy is to declare where they were written.
              (e.otherBucket > 0
                ? `, ${e.otherBucket.toString()} in a bucket this deployment does not declare: their rows are kept until OBJECT_STORAGE_PREVIOUS_BUCKETS names it`
                : "") +
              (e.outsidePrefix > 0
                ? `, ${e.outsidePrefix.toString()} outside every key prefix this deployment declares: their rows are kept until OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES names it`
                : "") +
              (e.notReachable > 0
                ? `, ${e.notReachable.toString()} left in storage because this deployment has no object storage now (the bucket's lifecycle rule governs them)`
                : ""),
          ),
      }),
      onDeclaredRun: (r) =>
        console.log(
          `[report-schedules] declared report ${r.reportId} (tenant ${r.tenantId}) slot ${r.slot}: ` +
            (r.claimedElsewhere
              ? "claimed by another replica, not run here"
              : `${r.retaken ? "claim taken again; " : ""}${r.notified.toString()} delivered and notified, ${r.alreadyNotified.toString()} already delivered for this slot, ${r.suppressed.toString()} empty and suppressed, ` +
                `${r.notPeople.toString()} address(es) that are no active person here, ${r.refused.toString()} not run for the person, ` +
                `${r.stored.toString()} stored, ${r.webhooksQueued.toString()} webhook(s) queued` +
                (r.channelRefusals.length > 0 ? `, refused: ${r.channelRefusals.join(", ")}` : "")),
        ),
      tenants: new PostgresTenantSource(conn, schemaOpt),
      // ADR-0640: the saved schedules are read only for a tenant the probe lists, and the declared
      // ones are asked about on a memo trusted for the job scheduler's revalidation window.
      ...(workProbe.dueWork === "available"
        ? {
            dueSavedTenants: async () => {
              const due = await dueTenantSet(conn, "report_schedule", new Date().toISOString());
              if (due.ok) return due.ids;
              console.warn(
                "[report-schedules] due-work probe failed; this tick read every tenant's schedules",
                due.error,
              );
              return null;
            },
            // ADR-0650: the hourly retention sweep, only for a tenant holding an expired delivery or
            // slot, or a finished run past the retention (asked with that cutoff, plus a minute).
            dueRetentionTenants: async () => {
              const nowMs = Date.now();
              const [expired, oldRuns] = await Promise.all([
                dueTenantSet(conn, "report_retention", new Date(nowMs).toISOString()),
                dueTenantSet(
                  conn,
                  "report_run_retention",
                  new Date(
                    nowMs - options.reportRunRetentionDays * 86_400_000 + 60_000,
                  ).toISOString(),
                ),
              ]);
              if (expired.ok && oldRuns.ok) return new Set([...expired.ids, ...oldRuns.ids]);
              console.warn(
                "[report-schedules] due-work probe failed; this tick's retention sweep visited every tenant whose hour had come",
                expired.ok ? (oldRuns.ok ? null : oldRuns.error) : expired.error,
              );
              return null;
            },
          }
        : {}),
      declaredRevalidateMs: SCHEDULE_REVALIDATE_MS,
      ...(options.reportScheduleTickMs !== null
        ? { intervalMs: options.reportScheduleTickMs }
        : {}),
      onRun: (e) =>
        console.log(
          `[report-schedules] report ${e.reportId} (tenant ${e.tenantId}): ` +
            (e.outcome.kind === "ran"
              ? `run ${e.outcome.runId} ${e.outcome.status}${e.outcome.code !== null ? ` (${e.outcome.code})` : ""}, ${e.outcome.delivered.toString()} delivered, ${e.outcome.skipped.toString()} skipped`
              : e.outcome.kind),
        ),
      onSweep: (e) =>
        console.log(
          `[report-schedules] tenant ${e.tenantId}: swept ${e.removed.toString()} expired run record(s)`,
        ),
      onError: (err, where) =>
        console.error(
          `[report-schedules] pass failed${where.tenantId !== null ? ` for tenant ${where.tenantId}` : ""}${where.reportId !== null ? ` (report ${where.reportId})` : ""}`,
          err,
        ),
    });
    {
      // ADR-0640: a served manifest that changed may declare different report schedules.
      const scheduler = reportScheduleScheduler;
      tenantJobs?.onInvalidated((tenantId) => scheduler.invalidate(tenantId));
    }
  }
  // The run loop's scheduler (ADR-0502). Built only when asked for and when an agent can exist; a
  // task still runs when a person presses Run without it. Said either way, so an operator who set a
  // schedule on an agent can tell from the log whether anything will honour it.
  let agentRunScheduler: AgentRunScheduler | null = null;
  if (agentRunner !== undefined && agentStore !== undefined && conn !== undefined) {
    const runner = agentRunner;
    const store = agentStore;
    if (options.agentRuns) {
      agentRunScheduler = new AgentRunScheduler({
        runner,
        // ADR-0640: only the tenants with a scheduled agent whose cadence has come.
        tenants:
          workProbe.dueWork === "available"
            ? dueTenantSource({
                conn,
                kind: "agent_run",
                base: new PostgresTenantSource(conn, schemaOpt),
                onProbeFailed: (err) =>
                  console.warn(
                    "[agents] due-work probe failed; this scheduler pass visited every active tenant",
                    err,
                  ),
              })
            : new PostgresTenantSource(conn, schemaOpt),
        agentsOf: (tenantId) => store.list(tenantId),
        onRun: (run) =>
          console.log(
            `[agents] run ${run.id} of agent ${run.agentId} (tenant ${run.tenantId}) ended ${run.status}` +
              ` (${run.stopReason ?? "-"}): ${run.steps.toString()} step(s), ${run.writes.toString()} write(s),` +
              ` ${run.proposals.toString()} proposal(s), $${run.costUsd.toFixed(4)}`,
          ),
        onSkip: (e) => {
          if (e.refusal !== "agent_run_in_progress") {
            console.warn(
              `[agents] scheduled run of agent ${e.agentId} (tenant ${e.tenantId}) not started: ${e.refusal}`,
            );
          }
        },
        onError: (err, where) =>
          console.error(
            `[agents] scheduler pass failed${where.tenantId !== null ? ` for tenant ${where.tenantId}` : ""}`,
            err,
          ),
        // ADR-0650: with no model the scheduler visits nobody, and says so once.
        onUnavailable: (e) =>
          (e.available ? console.info : console.warn)(`[agents] scheduler: ${e.reason}`),
      });
      // ADR-0650: a change this process makes to an agent ends the back-off a refusal put on it.
      const scheduler = agentRunScheduler;
      agentDirectory?.onForget((tenantId, agentId) => scheduler.invalidate(tenantId, agentId));
    }
    const model = agentRunAssist.value;
    const line =
      `[agents] approval inbox at /v1/approvals (proposals expire after ${options.agentProposalTtlHours.toString()}h);` +
      ` runs: ${model === null ? "no AI model is configured, so no task can run" : options.agentRuns ? `on each agent's schedule (checked every ${(AGENT_RUN_TICK_MS / 1000).toString()}s) and on Run now` : "only when a person presses Run now (no --agent-runs)"}`;
    if (model === null) console.warn(line);
    else console.info(line);
  }
  // ADR-0384. Read off the live runtime rather than from the flags, so the line and the request
  // path cannot disagree about which credentials this deployment accepts (ADR-0361). Said either
  // way, including when there is nothing to report: the thing to confirm here is a *refusal*, which
  // is harder to confirm by trying it than a capability is — before this, trying it answered 200.
  // The declared `--scheme` is the second argument since ADR-0398, and it is read from `options`
  // rather than off the runtime on purpose: it is a property of the **deployment**, so threading it
  // through `GatewayRuntimeOptions` would add a forwarding hop of exactly the shape ADR-0386 found a
  // dropped field in, for a fact this one call site already holds.
  console.info(
    `[auth] ${formatAuthSchemeSurvey(gateway.runtime.authSchemeServing, options.defaultScheme)}`,
  );
  // The server-side reports are gated on a finance role list chosen independently of the entity
  // grants; read off the compiled gateway so the survey reports the set each handler enforces
  // rather than a second spelling of its default.
  console.info(formatReportSurfaceSurvey(surveyReportSurfaces(gateway.reportSurfaces, manifest)));
  // ADR-0386. Said either way, including when nothing is relaxed, because the thing an operator has
  // to be able to confirm is a *requirement* -- and before this every one of these guards was
  // `present && wrong`, so a token carrying none of the three verified as `authenticated`. A relaxed
  // claim names its own cost rather than only its name: `--jwt-optional-claim exp` is a decision
  // whose consequence (the token never expires) is the part worth reading back.
  if (options.jwtOptionalClaims.length === 0) {
    console.info(
      `[auth] jwt claims required: ${REQUIRED_JWT_CLAIMS.join(", ")} — a token omitting any of them is` +
        ` refused required_claim_absent`,
    );
  } else {
    const relaxed = REQUIRED_JWT_CLAIMS.filter((c) => options.jwtOptionalClaims.includes(c));
    const still = REQUIRED_JWT_CLAIMS.filter((c) => !options.jwtOptionalClaims.includes(c));
    console.warn(
      `[auth] jwt claims required: ${still.length > 0 ? still.join(", ") : "none"}; RELAXED by` +
        ` --jwt-optional-claim: ${relaxed.map((c) => `${c} (${REQUIRED_JWT_CLAIM_COSTS[c]})`).join("; ")}`,
    );
  }
  if (rateLimitChecker !== undefined && options.rateLimitPolicies !== null) {
    const policySurvey = surveyRoutePolicies(options.rateLimitPolicies, gateway.routes.list());
    // Said before the first request, because an undeclared policy is a *refusal* at request time and
    // the one thing worse than refusing is refusing without having said it would.
    for (const finding of policySurvey.undeclared) {
      console.error(
        `[rate-limit] route ${finding.operationId} names undeclared policy ${finding.policyId}; every request to it will be refused`,
      );
    }
    if (policySurvey.unusedPolicyIds.length > 0) {
      console.warn(`[rate-limit] declared and unused: ${policySurvey.unusedPolicyIds.join(", ")}`);
    }
    const def = options.rateLimitPolicies.defaultPolicy;
    console.info(
      `[rate-limit] ${String(policySurvey.findings.length)} route(s); default ${def.policyId} ` +
        `(${String(def.limit)}/${String(def.windowSeconds)}s)`,
    );
  }
  // The manifest's job declarations, read once. Two readers (the handler registry and the cron
  // scheduler) over two copies of one expression is the `FEATURE_FLAG_COLUMN_NAMES` shape (ADR-0332).
  const manifestJobs = Object.values(manifest.jobs ?? {});
  // The handlers this binary knows how to run. A `JobDeclaration` carries an id, a trigger, a retry
  // policy, concurrency, data classes and a prose `description` — and **no field of any kind that
  // describes the work**, not even the `z.unknown()` slot an orchestration `Workflow` has. So there
  // is nothing in a manifest to compile and a handler is a *deployment* concern, registered against
  // the job's id by the process that holds the code and the credentials. What the manifest owns is
  // how the run is *governed* — the ceiling, the backoff, the data classes, the failure strategy —
  // and `buildJobHandlerRegistry` reads all of that off the declaration and refuses a provider that
  // restates any of it, so the queue cannot disagree with the manifest a reviewer approved.
  //
  // The providers are `erp-job-handlers.ts`' — real work for the five `erp-core` declarations the
  // shipped entities can express, each writing **through the gateway's own handlers** as the
  // `--job-actor-role` principal, so a job's write meets the same grants, guards, effects, lifecycle
  // rule and audit row a person's does. The other nine are declined with the fact that decides each
  // (eight need a third-party client this repository does not have; one is already done in the
  // Payment write's own transaction). No noop handler ships: a run reported `completed` having done
  // nothing is the class ADR-0332 and ADR-0333 exist to end.
  //
  // The access is resolved **per run**, because a tenant serving its own activated manifest is
  // served by its own compiled gateway (ADR-0314): writing that tenant's rows through the
  // deployment's would apply another manifest's grants and guards to them.
  const resolveTenantServing = async (
    tenantId: string,
  ): Promise<
    | {
        readonly kind: "access";
        readonly access: SystemEntityAccess;
        readonly taxRemittance: TaxRemittanceWiring | null;
      }
    | { readonly kind: "unavailable"; readonly reason: string; readonly retryable: boolean }
  > => {
    const cache = gatewayCache;
    const boot = {
      kind: "access",
      access: gateway.systemEntityAccess,
      taxRemittance: gateway.taxRemittance,
    } as const;
    if (cache === null) return boot;
    const resolved = await cache.serverFor(tenantId);
    if (resolved.kind === "server") {
      return {
        kind: "access",
        access: resolved.server.systemEntityAccess,
        taxRemittance: resolved.server.taxRemittance,
      };
    }
    if (resolved.kind === "none") return boot;
    return {
      kind: "unavailable",
      reason: `this tenant's own activated manifest cannot be served (${resolved.reason}), so no job writes for it`,
      retryable: resolved.reason === "unknown",
    };
  };
  const resolveJobAccess: JobAccessResolver = async (tenantId) => {
    const resolved = await resolveTenantServing(tenantId);
    return resolved.kind === "access" ? { kind: "access", access: resolved.access } : resolved;
  };
  // The end of a retention obligation an erasure kept a record under (ADR-0621): each tenant's due
  // schedule rows, deleted through the tenant's own serving gateway as the job actor. Over every
  // company that still holds records — a suspended or archived one too, whose standing the system
  // writer asks before each delete and which then waits.
  if (subjectErasureRetentions !== null && conn !== undefined) {
    const retentions = subjectErasureRetentions;
    const tenantsWithRecords = new PostgresTenantSource(conn, {
      ...schemaOpt,
      statuses: ["active", "suspended", "archived", "pending_deletion"],
    });
    subjectErasureRetentionScheduler = new SubjectErasureRetentionScheduler({
      deps: {
        store: retentions,
        tenantIds: () => tenantsWithRecords.activeTenantIds(),
        accessFor: async (tenantId) => {
          const resolved = await resolveTenantServing(tenantId);
          return resolved.kind === "access"
            ? { kind: "access", access: resolved.access }
            : resolved;
        },
        actorRoles: options.jobActorRoles,
        standing: systemWriteStanding,
        now: () => new Date(),
        // Two replicas sweep disjoint rows (ADR-0629): the claim names this process.
        claimant: `${hostname()}:${process.pid.toString()}`,
        // The company's own review interval (ADR-0638), read when a review comes due.
        reviewIntervalsFor: (() => {
          const periods = subjectErasureRetentionPeriods;
          return periods === null ? null : (tenantId: string) => periods.reviewIntervals(tenantId);
        })(),
        announceReviews: (() => {
          const notices = automationNoticeStore();
          if (notices === null) return null;
          return async (tenantId, reviews) => {
            const now = new Date().toISOString();
            const writers = await Promise.all(
              buildErasureReviewDispatches(tenantId, reviews, now).map((d) =>
                notices.prepareWithin(d),
              ),
            );
            return async (tx) => {
              for (const write of writers) await write(tx);
            };
          };
        })(),
      },
      intervalMs:
        options.subjectErasureRetentionSweepMs ?? DEFAULT_SUBJECT_ERASURE_RETENTION_SWEEP_MS,
      onReport: (report) => {
        for (const item of report.items) {
          const line = formatSubjectErasureRetentionItem(item);
          if (item.outcome === "deleted" || item.outcome === "gone") console.info(line);
          else console.warn(line);
        }
        for (const u of report.unreadable) {
          console.error(
            `[subject-erasure] tenant ${u.tenantId}: a retention schedule row ${u.identity ?? "(unidentified)"} could not be read, so its record was not deleted`,
          );
        }
        for (const u of report.unavailable) {
          console.warn(
            `[subject-erasure] tenant ${u.tenantId}: scheduled deletions waited: ${u.reason}`,
          );
        }
      },
      onError: (err) =>
        console.error(
          `[subject-erasure] the retention sweep failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
  }
  // A job writes only into a tenant whose state admits a write (ADR-0469). Over the request-path
  // gate's own directory when it is mounted, so the two cannot disagree; otherwise over one of its
  // own on the same row; and with no Postgres store there is no tenant registry to read, which the
  // [jobs] line says rather than leaving the absence implied.
  const jobStandingSource: "gate_directory" | "own_directory" | "no_registry" =
    tenantStatusGate !== undefined
      ? "gate_directory"
      : conn !== undefined
        ? "own_directory"
        : "no_registry";
  systemWriteStandingReader =
    tenantStatusGate !== undefined
      ? tenantStandingFromDirectory(tenantStatusGate.directory)
      : conn !== undefined
        ? tenantStandingFromDirectory(
            new CachedTenantStatusDirectory(
              tenantStatusDirectoryFromStore(new PostgresTenantStore(conn)),
              {
                ...(options.tenantStatusTtlMs !== null ? { ttlMs: options.tenantStatusTtlMs } : {}),
              },
            ),
          )
        : NO_TENANT_REGISTRY_STANDING;
  // ---- outside exchange rates (ADR-0503, ADR-0529) ----------------------------------------------
  // The market sources a flag names, in their fixed precedence, plus any declared dollar pegs. Each
  // source is read once per hour at most, whichever tenants' runs ask, and nothing reads it at boot.
  // The Open Exchange Rates app id comes from the environment only; a missing one refuses the boot.
  const fxRatesSources: FxRatesSource[] = orderFxRatesSources(options.fxRatesSources).map((name) =>
    name === "ecb"
      ? buildEcbRatesSource(options.fxRatesUrl !== null ? { url: options.fxRatesUrl } : {})
      : buildOpenExchangeRatesSource({
          appId: readOpenExchangeRatesAppId(process.env),
          ...(options.fxRatesOpenExchangeRatesUrl !== null
            ? { url: options.fxRatesOpenExchangeRatesUrl }
            : {}),
        }),
  );
  const fxRates: FxRatesPlan | null =
    fxRatesSources.length > 0
      ? {
          sources: fxRatesSources,
          pegs: composeUsdPegs(options.fxUsdPegsBuiltin, options.fxUsdPegs),
        }
      : null;
  if (fxRates !== null) {
    console.info(
      `[fx-rates] daily rates from ${fxRates.sources.map((x) => `${x.name} (${x.url})`).join(", then ")} into each tenant's functional currency` +
        (erpJobs.handled.includes("erp-core-fx-rate-refresh")
          ? ", by erp-core-fx-rate-refresh"
          : "; erp-core-fx-rate-refresh is not served by this manifest, so nothing reads them"),
    );
    console.info(
      fxRates.pegs.size === 0
        ? "[fx-rates] no US-dollar pegs declared: a currency no source quotes is reported, never derived"
        : `[fx-rates] US-dollar pegs, used only where no market source quotes the pair (source peg): ${[
            ...fxRates.pegs.values(),
          ]
            .map((p) => `${p.code} ${p.text} (${p.authority})`)
            .join(", ")}`,
    );
  }
  // ---- outside connections for two declared jobs (ADR-0604, ADR-0622) ---------------------------
  // Each company's own Stripe restricted key or Adyen report key, sealed under PAYMENT_GATEWAY_SECRET
  // (environment only, ADR-0301); a missing or weak secret refuses the boot rather than serve a job
  // that could open no key.
  let paymentGateway: ReturnType<typeof buildPaymentGatewaySource> | null = null;
  if (options.paymentGatewaySync && conn !== undefined) {
    const secret = resolvePaymentGatewaySecret(process.env);
    if (!secret.ok) throw new Error(`[payment-gateway] --payment-gateway-sync: ${secret.detail}`);
    const adyenBase = process.env[ADYEN_REPORTS_BASE_URL_VAR];
    if (adyenBase !== undefined && adyenBase !== "" && !isAcceptableCarrierBaseUrl(adyenBase))
      throw new Error(
        `[payment-gateway] ${ADYEN_REPORTS_BASE_URL_VAR} must be https, or http on a loopback host`,
      );
    paymentGateway = buildPaymentGatewaySource({
      store: new PostgresPaymentGatewayStore(conn, schemaOpt),
      secret: secret.secret,
      reader: buildStripeChargeReader({
        fetch: (url, init) => fetch(url, init),
        baseUrl: stripeBaseUrl,
      }),
      adyenReader: buildAdyenReportReader({
        fetch: (url, init) => fetch(url, init),
        baseUrl: adyenBase === undefined || adyenBase === "" ? null : adyenBase,
      }),
      // ADR-0630: what each dispute has done in the ledger, so a retried run books a fee once.
      disputeLedger: new PostgresPaymentDisputeLedger(conn, schemaOpt),
    });
    console.info(
      `[payment-gateway] Stripe charges and Adyen settled rows that name an invoice are recorded as Payments every 15 minutes, and refunds made on them later reverse them, for each company that connected an account (operate-server payment-gateway connect); Stripe from ${stripeBaseUrl ?? "https://api.stripe.com"}, Adyen from ${adyenBase !== undefined && adyenBase !== "" ? adyenBase : "ca-test/ca-live.adyen.com"}; disputes and chargebacks raise a notice to finance and a lost one reverses its payment; re-sync from Settings needs an --admin-role role; verified against stand-ins only`,
    );
  }
  // Each carrier's deployment credentials (a carrier issues them to an application, not to each shipper).
  let carrierTracking: CarrierTracking | null = null;
  if (options.shipmentTracking.length > 0 && conn !== undefined) {
    let built: ReturnType<typeof buildCarrierClientsFromEnv>;
    try {
      built = buildCarrierClientsFromEnv(options.shipmentTracking, process.env, (url, init) =>
        fetch(url, init),
      );
    } catch (err) {
      if (err instanceof CarrierConfigRefused)
        throw new Error(`[shipment-tracking] ${err.message}`, { cause: err });
      throw err;
    }
    carrierTracking = { clients: built.clients, perRun: options.shipmentTrackingPerRun };
    console.info(
      `[shipment-tracking] ${built.lines.join("; ")} — asked about up to ${options.shipmentTrackingPerRun.toString()} shipped shipment(s) per company per run; verified against stand-ins only`,
    );
  }
  // Every manifest this deployment can serve a company: its own, and each industry pack it sells per
  // company (ADR-0541). A handler is provided for a job **some** of them serve; whether it runs for a
  // given company is that company's question (`tenantJobs.admits`), asked of its own manifest by the
  // handler before any work. One declaration per job id across them — measured identical across the
  // eight built-in packs — because a handler is registered under one retry policy and one failure
  // strategy; two that differ refuse the boot rather than run one company's job under another's.
  const servableManifests: readonly Manifest[] = [
    manifest,
    ...[...(industryPackCatalog?.packs.values() ?? [])].map((p) => p.manifest),
  ];
  const servableJobs = new Map<string, JobDeclaration>();
  for (const m of servableManifests) {
    for (const job of Object.values(m.jobs ?? {})) {
      const seen = servableJobs.get(job.id);
      if (seen !== undefined && JSON.stringify(seen) !== JSON.stringify(job)) {
        throw new Error(
          `[jobs] job '${job.id}' is declared differently by two manifests this deployment serves (` +
            `'${manifest.meta.slug}' and '${m.meta.slug}'); a handler is registered under one declaration, ` +
            "so one company's runs would be governed by another's retry policy (ADR-0541)",
        );
      }
      if (seen === undefined) servableJobs.set(job.id, job);
    }
  }
  const JOB_HANDLER_PROVIDERS: readonly JobHandlerProvider[] = buildErpJobProviders({
    coverage: unionErpJobCoverage(servableManifests.map(erpJobCoverageOf)),
    admits: (tenantId, jobId) =>
      tenantJobs === null
        ? Promise.resolve({
            kind: "not_served",
            reason: "the per-company job source is not built",
            retryable: true,
          })
        : tenantJobs.admits(tenantId, jobId),
    resolveAccess: resolveJobAccess,
    settings: settingsStore,
    tenantStanding: systemWriteStanding,
    fxRates,
    einvoicing: einvoicing?.service ?? null, // E-invoicing (ADR-0530, ADR-0531)
    notices: automationNoticeStore(), // pharmacovigilance deadline notices (ADR-0544)
    paymentGateway, // ADR-0604
    carrierTracking, // ADR-0604
    bankFeeds: bankFeeds?.service ?? null, // Bank feeds (ADR-0616)
  });
  // The names this deployment's emitter can actually produce, for `event_unproducible` (ADR-0362).
  // Computed from the same `--event-prefix` `entityEventEffect` is given above, because a prefix on
  // one side and not the other makes every produced name three-segment and every enumerated one
  // two-segment — so every event declaration would survey as unproducible and neither function
  // could tell, each being individually correct.
  //
  // `[]` when the emitter is off is the claim and not a gap: with `--emit-entity-events` absent
  // nothing turns a write into an event, so no event-triggered declaration can fire, and saying so
  // is the point. Enumerating the names anyway would report every one of them *producible* on a
  // deployment where none can be produced — the reassuring direction, which is the whole class this
  // increment closes.
  const producibleEventNames: Iterable<string> = options.emitEntityEvents
    ? producibleEntityEventNames(
        manifest,
        options.eventPrefix !== null ? { eventPrefix: options.eventPrefix } : {},
      )
    : [];
  // Which of the three producers this process mounts, **derived from the flags and never declared**,
  // so the set cannot come to disagree with what the binary does. Each of the three is built inside a
  // `conn !== undefined` check — the cron scheduler below, the entity-event effect and the invoke
  // route far above — so the `conn` conjunct is not belt-and-braces: without a Postgres store there
  // is no `meta.job_runs` to enqueue into and none of the three is constructed at all.
  //
  // The empty set is the **claim** (`producibleEventNames`' rule one input across): it says this
  // deployment enqueues nothing, which is literally true of the shipped compose, and it is what makes
  // `producer_unmounted` reachable. The alternative — assuming every producer mounted — is what made
  // the survey tell an operator that pending runs were accumulating for seven of `erp-core`'s
  // fourteen declarations on a deployment that enqueues nothing at all (ADR-0362's class, measured).
  const mountedProducers: JobProducer[] = [];
  if (conn !== undefined) {
    if (options.scheduleMs !== null) mountedProducers.push("cron_scheduler");
    if (options.emitEntityEvents) mountedProducers.push("event_emitter");
    if (options.enableJobInvoke) mountedProducers.push("invoke_route");
  }
  // **Unconditional, because the survey is pure.** `buildJobHandlerRegistry` takes a job list, a
  // provider list, an event-name set and this producer set — no connection, no store, no clock — and
  // the old `conn !== undefined && (scheduleMs || workflowWorkers)` gate was about the *engine*,
  // which is constructed from `jobHandlers.registry` a hundred lines below and still carries its own
  // `conn` check. So the gate silenced the survey on exactly the deployment that needs it: the
  // shipped compose passes neither flag, so **nothing said that none of the manifest's job
  // declarations can run**, which is the one fact an operator reading this boot cannot derive.
  const jobHandlers = buildJobHandlerRegistry({
    jobs: [...servableJobs.values()],
    providers: JOB_HANDLER_PROVIDERS,
    // Each run's retry ceiling and failure strategy are its company's (ADR-0548): a design may
    // redeclare a served job's governance, and one registration is shared by every company.
    governanceFor: (tenantId, jobId) =>
      tenantJobs === null ? Promise.resolve(null) : tenantJobs.declarationFor(tenantId, jobId),
    producibleEventNames,
    mountedProducers,
    // The scheduler and the event sink are handed each company's served jobs, so neither enqueues a
    // declaration nothing here serves; the invoke route is handed every declaration. Without this
    // the survey told an operator that runs were accumulating for the nine declined declarations.
    servedOnlyProducers: mountedProducers.filter((p) => p !== "invoke_route"),
  });
  // The registry spans every servable manifest; the deployment's own line surveys the deployment's
  // own declarations, as before, and each sold pack gets its own line below.
  const deploymentJobSurvey = surveyManifestJobs({
    jobs: manifestJobs,
    handledJobIds: manifestJobs
      .filter(
        (j) =>
          erpJobs.handled.includes(j.id) &&
          jobHandlers.registry.resolve(j.id, j.trigger.kind) !== undefined,
      )
      .map((j) => j.id),
    producibleEventNames,
    mountedProducers,
    servedOnlyProducers: mountedProducers.filter((p) => p !== "invoke_route"),
  });
  for (const id of servableJobs.keys()) knownJobIds.add(id);
  registeredJobDeclarations = new Map(
    [...servableJobs.values()]
      .filter((j) => jobHandlers.registry.resolve(j.id, j.trigger.kind) !== undefined)
      .map((j) => [j.id, j] as const),
  );
  // ADR-0331's rule applied to jobs: a declaration that will never run is named with the reason,
  // never passed over. Said **either way, including when nothing is served**, because "0 of 14
  // served" is the sentence the gate withheld and `servedJobIds.length > 0` withheld after it — an
  // enqueue that succeeds is indistinguishable from work that happens, and so is a boot that says
  // nothing about either.
  console.info(
    `[jobs] ${manifestJobs.length.toString()} declaration(s): ` +
      `${deploymentJobSurvey.served.length.toString()} served, ` +
      `${deploymentJobSurvey.unservable.length.toString()} unservable; producers mounted: ` +
      `${mountedProducers.length > 0 ? mountedProducers.join(", ") : "none"}`,
  );
  servedJobIdsForInvoke = jobHandlers.servedJobIds;
  // The job ids a worker in **this process** can execute: every declaration a handler is registered
  // for, whether or not this process mounts its producer (ADR-0469's review). `servedJobIds` is the
  // narrower answer to *will a run of it ever arrive from here* — it drops a declaration whose
  // producer this process does not mount — and the worker used it, so on a split fleet (producers on
  // a web replica, `--workflow-workers` on another) the worker replica served nothing, refused its
  // job worker as `no_job_handlers` with five handlers registered, and every run the other replica
  // enqueued sat `pending` for ever. Measured live before this: `0 served … producers mounted:
  // none`, the job worker not started, the run never claimed.
  //
  // Over every servable manifest (ADR-0541): a pharma company's batch-alert run is claimed by the
  // same worker as an erp-core run, and its handler then asks whether that company runs it.
  const executableJobIds = [...registeredJobDeclarations.keys()];
  if (executableJobIds.length > 0) {
    console.info(formatJobClaimLimits(registeredJobDeclarations.values()));
    console.info(
      `[jobs] handlers registered, writing through the gateway as ${erpJobs.actorRoles.join("+")}: ` +
        `${executableJobIds.join(", ")}`,
    );
    console.info(
      jobStandingSource === "no_registry"
        ? "[jobs] tenant standing: no tenant registry on this store, so a job write is not refused for" +
            " a tenant's lifecycle state — there is no state to read"
        : "[jobs] tenant standing: every job write is refused, non-retryably, for a tenant whose state" +
            " blocks writes (suspended, archived, pending_deletion, deleted), read from " +
            (jobStandingSource === "gate_directory"
              ? "the request-path gate's directory"
              : "meta.tenants.status"),
    );
  }
  for (const note of erpJobs.partial)
    console.warn(`[jobs] ${note.jobId} is served partly: ${note.reason}`);
  for (const absence of erpJobs.declined)
    console.info(`[jobs] ${absence.jobId} has no handler: ${absence.reason}`);
  if (mountedProducers.length > 0) {
    console.info(
      `[jobs] the producers enqueue only the ${erpJobs.handled.length.toString()} declaration(s) this binary handles;` +
        " a run for any other would stay pending for ever with nothing to claim it",
    );
  }
  // Each pack sold per company, its own jobs, as they run for a company holding it (ADR-0541). Said
  // where the deployment's line is, because a pack job used to run for no company and nothing said so.
  if (industryPackCatalog !== null) {
    const packCoverage = surveySellablePackJobs({
      catalog: industryPackCatalog,
      handledFor: (m) => new Set(erpJobCoverageOf(m).handled),
      registered: registeredJobDeclarations,
      producibleEventNames: (m) =>
        options.emitEntityEvents
          ? producibleEntityEventNames(
              m,
              options.eventPrefix !== null ? { eventPrefix: options.eventPrefix } : {},
            )
          : [],
      mountedProducers,
      servedOnlyProducers: mountedProducers.filter((p) => p !== "invoke_route"),
      declinedFor: (m, jobId) =>
        erpJobCoverageOf(m).declined.find((d) => d.jobId === jobId)?.reason ?? null,
    });
    for (const line of formatPackJobCoverage(packCoverage)) console.info(`[jobs] ${line}`);
    for (const c of packCoverage) {
      for (const finding of c.survey.findings) {
        if (isUnservableJobVerdict(finding.verdict)) {
          console.info(`[jobs] ${c.alias}: ${formatUnservableJobFinding(finding, c.declined)}`);
        }
      }
    }
  }
  // A job this binary declines on purpose is printed with its reason, not as a missing handler (ADR-0622).
  const deploymentDeclined = new Map(erpJobs.declined.map((d) => [d.jobId, d.reason] as const));
  for (const finding of deploymentJobSurvey.findings) {
    // `isUnservableJobVerdict` and never a list of verdict names. The hand-maintained
    // `handler_missing || no_producer` pair this replaces dropped `event_unproducible` **entirely**:
    // ADR-0362 created that verdict, threaded its input through two packages, and its only
    // appearance in this file was a comment — so seven of `erp-core`'s fourteen declarations
    // surveyed unservable for a reason no operator ever saw. ADR-0288's maintained list, wrong a
    // fifth time, in the one place a verdict reaches a human.
    if (isUnservableJobVerdict(finding.verdict)) {
      console.warn(`[jobs] ${formatUnservableJobFinding(finding, deploymentDeclined)}`);
    }
  }
  // In-process cron scheduler: enqueue the manifest's scheduled jobs into job_runs per tenant, so the
  // distributed worker fleet runs them. Enabled by --schedule-ms + --schedule-tenant over a pg store;
  // idempotent enqueue makes running it on every replica safe.
  let jobScheduler: JobScheduler | null = null;
  let definitionReloadHandle: ReturnType<typeof setInterval> | null = null;
  if (options.scheduleMs !== null && conn !== undefined) {
    // The tenant registry (meta.tenants) is always in `meta` — independent of the entity `--schema`.
    const tenants: TenantSource = options.scheduleAllTenants
      ? new PostgresTenantSource(conn)
      : new StaticTenantSource(options.scheduleTenants);
    jobScheduler = new JobScheduler({
      conn,
      aroundPass: serveTracing.tracing.backgroundPass("job_schedule"),
      // ADR-0640: a scheduled run continues the scheduler pass that enqueued it.
      originTraceparent: () => serveTracing.tracing.currentTraceparent(),
      // Per company (ADR-0541): the jobs its own served manifest declares and this binary runs.
      jobs: scheduledJobsFor,
      // ADR-0632: a tenant is visited when one of its jobs' next cron tick has come, and otherwise at
      // least every SCHEDULE_REVALIDATE_MS or when what it is served changes (below), instead of on
      // every tick.
      revalidateMs: Math.max(SCHEDULE_REVALIDATE_MS, options.scheduleMs),
      tenants,
      intervalMs: options.scheduleMs,
      ...schemaOpt,
      // Every sibling scheduler in this file passes one and this did not, which made its only
      // failure mode **silent**: `meta.job_runs` carries one `ALL`-scope tenant-isolation policy
      // and no platform arm, and the enqueue *was* an unscoped `conn.query`, so as any non-owner
      // role it was refused `42501` — 0 rows, 0 log lines, over every tick, while the boot survey
      // below went on telling the operator that runs were accumulating. The class's own doc
      // comment says "a per-tenant enqueue error is routed to `onError` and the loop continues",
      // which described a channel nobody was on.
      //
      // The enqueue sets the row's own tenant context now, so the 42501 this message used to name
      // is closed and its remedy is **withdrawn rather than reworded**: it said to own the table or
      // bypass its policy, which is unnecessary post-fix and is the opposite of the least-privilege
      // direction the fix exists to support — a remedy that no longer works is worse than none.
      // What a 42501 here can still mean is a missing table-level GRANT, which is a different act.
      onError: (err) =>
        console.error(
          "[schedule] enqueue failed — the enqueue sets app.current_tenant_id from the row's own" +
            " tenant, so this is not the RLS isolation policy refusing it; a 42501 here means the" +
            " serving role lacks INSERT on meta.job_runs (a GRANT, not an ownership change)",
          err,
        ),
    });
    {
      const scheduler = jobScheduler;
      tenantJobs?.onInvalidated((tenantId) => scheduler.invalidate(tenantId));
    }
    // Said at boot: the enqueue is idempotent and durable, so with nothing claiming, `meta.job_runs`
    // accumulates `pending` rows indefinitely. --workflow-workers is what drains it.
    //
    // The scheduler is given only the declarations this binary handles, and that is a change of
    // position worth stating. The old one was that the enqueue must not be gated on the local
    // registry, because a worker tier and a web tier are a legitimate split — true, and still
    // honoured: the gate is the handler set compiled into this binary and decided from the manifest
    // and `--job-actor-role`, so every tier of one deployment computes the same set and none refuses
    // what another serves. What the old position cost was 144 of 148 rows per tenant per day on
    // `erp-core` belonging to two polling jobs no binary can serve, pending for ever.
    if (!options.workflowWorkers) {
      console.warn(
        "[jobs] --schedule-ms enqueues job runs into meta.job_runs, and no worker in this process" +
          " claims them: they will stay pending. Mount --workflow-workers to drain the queue",
      );
    }
  }
  // Whether this database's `meta.job_runs.status` CHECK admits every status the job engine writes
  // (ADR-0469). Value-granular through `admissionBlocksValues`, ADR-0363's shape: a CHECK that
  // refuses `dead-lettered` or `cancelled` raises `23514` inside the finalize, after the handler's
  // writes committed, so the run stays `pending`, is re-claimed and re-executed — the handler's
  // business writes made twice. That is load-bearing exactly when a worker in this process will
  // execute runs, so it refuses the boot then and warns otherwise (the producers still write
  // `pending`, which every catalogued spelling admits).
  const jobStatusBlocking =
    admission === null
      ? []
      : admissionBlocksValues(
          admission,
          JOB_RUN_STATUSES_WRITTEN.map((value) => ({
            table: `${metaSchema}.job_runs`,
            column: "status",
            value,
          })),
        );
  const jobWorkerExecutes =
    options.workflowWorkers && conn !== undefined && executableJobIds.length > 0;
  for (const finding of jobStatusBlocking) {
    const line =
      `[jobs] meta.job_runs.status refuses ${finding.refused.map((c) => `'${c.value}'`).join(", ")}, which the` +
      " job engine writes: a finalize would raise 23514 after the handler's writes committed and the" +
      ` run would be re-executed${jobWorkerExecutes ? "" : " (no worker here executes runs, so this is a warning)"}` +
      `\n${admissionRemedy(metaSchema, finding)}`;
    if (jobWorkerExecutes) throw new Error(line);
    console.warn(line);
  }
  // The three durable workers that drive the workflow queues. The engine has been mountable since
  // ADR-0331 and nothing polled it, so this is the half that makes a due timer actually fire. Each
  // worker refuses for a named reason rather than polling uselessly; the supervisor prints which.
  let workflowWorkers: WorkflowWorkerSupervisor | null = null;
  let jobHeartbeat: ReturnType<typeof buildJobWorkerHeartbeat> | null = null;
  if (options.workflowWorkers && conn !== undefined && workflowEngine !== null) {
    const workerConfig =
      options.workflowWorkerConfig !== null
        ? parseWorkflowWorkerConfig(
            await readFlagJsonFile("--workflow-worker-config", options.workflowWorkerConfig),
          )
        : undefined;
    // hostname:pid, because this value lands in `claimed_by` and its job is to let an operator
    // answer "which process is holding this lease" from the row alone. A random id would be unique
    // too and would answer nothing.
    const workerId = `${hostname()}:${process.pid.toString()}`;
    // ADR-0639: the job worker's own poll loop writes a heartbeat, so the re-sync route can tell a
    // worker that is turning now from one that claimed a run before it died. Beaten at the start of
    // every job poll and on a timer while a poll runs a long handler; a loop that stops, stops it.
    jobHeartbeat =
      executableJobIds.length > 0
        ? buildJobWorkerHeartbeat({
            conn,
            beat: { workerId, jobIds: executableJobIds, beatEveryMs: JOB_HEARTBEAT_EVERY_MS },
            options: schemaOpt,
            onError: rateLimitedWarning(
              60_000,
              "[jobs] the job worker heartbeat could not be written; the payment re-sync route may" +
                " read this worker as stopped until the next beat lands",
            ),
          })
        : null;
    workflowWorkers = buildWorkflowWorkerSupervisor({
      conn,
      engine: workflowEngine.engine,
      workerId,
      definitionCount: workflowDefinitionCount,
      activitiesDeferred: options.workflowDeferActivities,
      // A job engine iff some handler is registered. With none, the supervisor still reports
      // `no_job_handlers` — the same refusal as before, but computed from the registry rather than
      // from a hard-coded absence. The `serves` filter is what makes mounting it safe: the claim's
      // `due` CTE names only the served job ids, so an unserved run is never claimed at all rather
      // than claimed and finalized `failed` with handler_not_found, and an unserved backlog cannot
      // starve served runs out of a batch.
      ...(executableJobIds.length > 0
        ? {
            jobEngine: new PostgresJobRunEngine(conn, jobHandlers.registry, {
              ...schemaOpt,
              onDeadLetterError: (err, detail) =>
                console.error(
                  `[jobs] run ${detail.runId} was finalized but its meta.dead_letter_jobs row was` +
                    " not written; the run's terminal status is correct and its dead letter is missing",
                  err,
                ),
            }),
            jobServes: { jobIds: executableJobIds },
            // Each company's `concurrency` and `rateLimit` per job (ADR-0554), as its served manifest
            // declares them: a design redeclaring a limit changes it for that company alone.
            jobLimitsFor: async (tenantId: string) =>
              companyJobClaimLimits(
                tenantJobs === null ? null : await tenantJobs.jobsFor(tenantId),
                registeredJobDeclarations,
              ),
          }
        : {}),
      ...schemaOpt,
      ...(workerConfig !== undefined ? { config: workerConfig } : {}),
      events: consoleWorkflowWorkerEvents(),
      // ADR-0640: an item whose instance's definition the engine does not hold is not claimed.
      ...(heldDefinitionIds !== null ? { heldDefinitionIds } : {}),
      // ADR-0640: a job run executes as a child span of the request or pass that enqueued it.
      aroundJob: (job, run) =>
        serveTracing.tracing.runQueuedWork("job_run", job.originTraceparent, run),
      // ADR-0623: with the due-work probe each poll visits only the tenants with work due, in one
      // statement; a probe that fails falls back to every tenant for that poll and says so.
      ...(workProbe.dueWork === "available"
        ? {
            claimTenantSource: (kind: WorkflowWorkerKind) =>
              dueWorkTenantSource(conn, kind, {
                ...schemaOpt,
                onProbeFailed: (err) =>
                  console.warn(
                    `[workflow] ${kind} due-work probe failed; this poll visited every tenant`,
                    err,
                  ),
              }),
          }
        : {}),
      aroundPoll: (kind, run) => {
        const pass = (): ReturnType<typeof run> =>
          serveTracing.tracing.runBackgroundPass(WORKER_POLL_PASS[kind], run, (r) => r.claimed > 0);
        if (kind !== "job" || jobHeartbeat === null) return pass();
        return withJobHeartbeat(jobHeartbeat, JOB_HEARTBEAT_EVERY_MS, pass);
      },
    });
    // `meta.job_runs` carries one `ALL`-scope tenant-isolation policy and no platform arm, so the job
    // worker claims **per tenant** — the tenant list from `meta.tenants` (no RLS), then each tenant's
    // queue under its own context — which works for the confined serving role (ADR-0424) and an
    // exempt one alike. A confined session is therefore the expected state and said as such; what is
    // still a finding is a queue table with RLS off, or one that does not exist. Asked of the catalog
    // rather than by counting rows, because an empty queue and an invisible one both count 0.
    paymentSyncWorkerHere = executableJobIds.includes("erp-core-payment-gateway-sync");
    const queueVisibility = await probeJobQueueVisibility(conn);
    if (queueVisibility.visibility === "confined_by_rls") {
      console.log(formatConfinedJobClaimLine(queueVisibility.role));
    } else if (queueVisibility.visibility !== "visible") {
      console.warn(`[jobs] job queue: ${queueVisibility.detail}`);
    }
  }
  // Notices about work nobody watched happen (ADR-0500): a job run that ended `failed` or
  // `dead-lettered` becomes one inbox notice to the tenant's administrators naming the remedy, and
  // `--unusual-entries-scan-hours` runs the review on its own and tells its reviewers once per set
  // of findings. Both ride the ordinary notification ledger, so they are delivered by the drain,
  // counted unread and marked read like any other notice — which is also why a deployment with no
  // drain is told that the notices will sit queued.
  let automationNotices: AutomationNoticeScheduler | null = null;
  const automationProducers: DispatchProducer[] = [];
  {
    const scanHours = options.unusualEntriesScanHours;
    const wantsFailures = jobWorkerExecutes;
    const wantsScan = scanHours !== null && gateway.unusualEntriesScan !== null;
    if (scanHours !== null && gateway.unusualEntriesScan === null) {
      console.warn(
        "[automation] --unusual-entries-scan-hours is set and no unusual-entries review is mounted" +
          " on this deployment's gateway; no scan runs",
      );
    }
    const sarStore = subjectAccessRequests;
    // ADR-0645: payroll staff are told when an employee's payroll sign-in link goes stale, checked
    // hourly wherever payroll is wired with a sign-in directory.
    const wantsLinkScan = gateway.payrollStaleLinkScan !== null;
    if ((wantsFailures || wantsScan || wantsLinkScan || sarStore !== null) && conn !== undefined) {
      const notices = automationNoticeStore()!; // conn is defined here, so this is never null (ADR-0530)
      const resolver =
        recipientResolver ??
        new PostgresRecipientResolver(conn, {
          ...schemaOpt,
          adminRoles: options.notificationAdminRoles,
        });
      const scanPlan: UnusualEntriesScanPlan | null =
        wantsScan && scanHours !== null
          ? {
              resolve: async (tenantId) => {
                const cache = gatewayCache;
                if (cache === null) return gateway.unusualEntriesScan;
                const resolved = await cache.serverFor(tenantId);
                if (resolved.kind === "server") return resolved.server.unusualEntriesScan;
                if (resolved.kind === "none") return gateway.unusualEntriesScan;
                console.warn(
                  `[automation] tenant ${tenantId}'s own activated manifest cannot be served` +
                    ` (${resolved.reason}), so its unusual-entries scan did not run`,
                );
                return null;
              },
              actorRoles: options.jobActorRoles,
              reviewerRoles: options.unusualEntriesRoles,
              reviewers: {
                usersHolding: async (tenantId, roles) => {
                  const seen = new Set<string>();
                  for (const roleSlug of roles) {
                    for (const r of await resolver.resolveAudience(tenantId, {
                      kind: "role_in_tenant",
                      tenantId,
                      roleSlug,
                    })) {
                      seen.add(r.userId);
                    }
                  }
                  return [...seen];
                },
              },
              everyMs: scanHours * 60 * 60 * 1000,
            }
          : null;
      const linkPlan: PayrollLinkScanPlan | null = wantsLinkScan
        ? {
            resolve: async (tenantId) => {
              const cache = gatewayCache;
              if (cache === null) return gateway.payrollStaleLinkScan;
              const resolved = await cache.serverFor(tenantId);
              if (resolved.kind === "server") return resolved.server.payrollStaleLinkScan;
              if (resolved.kind === "none") return gateway.payrollStaleLinkScan;
              console.warn(
                `[automation] tenant ${tenantId}'s own activated manifest cannot be served` +
                  ` (${resolved.reason}), so its payroll sign-in links were not checked`,
              );
              return null;
            },
            everyMs: PAYROLL_LINK_SCAN_EVERY_MS,
            // ADR-0654: one notice per person, to the union of the officers and the administrators.
            recipients: async (tenantId) => {
              const seen = new Set<string>();
              for (const audience of [
                {
                  kind: "role_in_tenant" as const,
                  tenantId,
                  roleSlug: PAYROLL_LINK_STALE_NOTICE_ROLE,
                },
                { kind: "tenant_admins" as const, tenantId },
              ]) {
                for (const r of await resolver.resolveAudience(tenantId, audience))
                  seen.add(r.userId);
              }
              return [...seen];
            },
            toldAt: (tenantId, keys) =>
              notices.queuedAtFor(tenantId, keys, (row) =>
                console.error(
                  `[automation] tenant ${tenantId}: a stale payroll link notice ${row.identity ?? "(unidentified)"} could not be read, so its reminder is not counted: ${row.detail}`,
                ),
              ),
            reminderEveryMs: payrollLinkReminderEveryMs(
              options.payrollLinkReminderDays ?? PAYROLL_LINK_REMINDER_DAYS.default,
            ),
            // ADR-0661: whether a person who holds the role now held it when a legacy per-audience
            // notice was delivered, read from when their membership last changed.
            membershipChangedAt: async (tenantId, userIds) => {
              const members = new PostgresUserStore(conn, schemaOpt);
              const changed = new Map<string, string>();
              for (const userId of userIds) {
                const m = await members.membershipFor(tenantId, userId);
                if (m !== null) changed.set(userId, m.updatedAt);
              }
              return changed;
            },
          }
        : null;
      if (linkPlan === null && options.payrollLinkReminderDays !== null) {
        console.warn(
          "[automation] --payroll-link-reminder-days is set and no payroll sign-in link scan runs here" +
            " (it needs payroll, a sign-in directory and a Postgres store); it changes nothing",
        );
      }
      if (wantsFailures) automationProducers.push("job_failure");
      if (scanPlan !== null) automationProducers.push("unusual_entries_scan");
      if (linkPlan !== null) automationProducers.push("payroll_link_scan");
      if (sarStore !== null && options.subjectAccessRoles.length > 0)
        automationProducers.push("subject_access_deadline");
      const probeConn = conn;
      automationNotices = new AutomationNoticeScheduler({
        tenants: new PostgresTenantSource(conn, schemaOpt),
        // ADR-0640: the failed-run read only for a tenant with a failure not yet announced.
        ...(wantsFailures && workProbe.dueWork === "available"
          ? {
              dueFailureTenants: async () => {
                const due = await dueTenantSet(probeConn, "job_failure", new Date().toISOString());
                if (due.ok) return due.ids;
                console.warn(
                  "[automation] due-work probe failed; this pass read every tenant's failed runs",
                  due.error,
                );
                return null;
              },
            }
          : {}),
        notices: notices,
        failures: wantsFailures
          ? new PostgresFailedJobRunSource(
              conn,
              (row) =>
                console.error(
                  `[automation] a failed job run ${row.identity ?? "(unidentified)"} could not be read and was not announced: ${row.detail}`,
                ),
              metaSchema,
            )
          : null,
        scan: scanPlan,
        payrollLinks: linkPlan,
        // The access-request deadline sweep (ADR-0595), over every company that still owes an
        // answer: a suspended, archived or pending-deletion company received its requests too.
        subjectAccessDeadlines:
          sarStore !== null
            ? {
                tenants: new PostgresTenantSource(conn, {
                  ...schemaOpt,
                  statuses: ["active", "suspended", "archived", "pending_deletion"],
                }),
                source: sarStore,
                warningDays: DEFAULT_DEADLINE_WARNING_DAYS,
                everyMs: SUBJECT_ACCESS_SWEEP_EVERY_MS,
                // ADR-0650: only a company holding an unanswered or late-answered request is swept.
                ...(workProbe.dueWork === "available"
                  ? {
                      dueTenants: async () => {
                        const due = await dueTenantSet(
                          probeConn,
                          "subject_access_deadline",
                          new Date().toISOString(),
                        );
                        if (due.ok) return due.ids;
                        console.warn(
                          "[subject-access] due-work probe failed; this sweep visited every company whose hour had come",
                          due.error,
                        );
                        return null;
                      },
                    }
                  : {}),
                // Told to the people granted the request routes (ADR-0600), once per standing.
                notifyRoles: options.subjectAccessRoles,
                recipients: {
                  usersHolding: async (tenantId, roles) => {
                    const seen = new Set<string>();
                    for (const roleSlug of roles) {
                      for (const r of await resolver.resolveAudience(tenantId, {
                        kind: "role_in_tenant",
                        tenantId,
                        roleSlug,
                      })) {
                        seen.add(r.userId);
                      }
                    }
                    return [...seen];
                  },
                },
                onReport: (report) => {
                  for (const f of report.findings) {
                    const line = formatSubjectAccessDeadlineFinding(report.tenantId, f);
                    if (f.standing === "approaching") console.warn(line);
                    else console.error(line);
                  }
                  if (report.unreadable.length > 0 || !report.complete) {
                    console.error(
                      `[subject-access] tenant ${report.tenantId}: deadline sweep examined ${report.examined.toString()}` +
                        ` request(s); ${report.unreadable.length.toString()} could not be read` +
                        (report.unreadable.length > 0
                          ? ` (${report.unreadable.map((u) => `${u.identity ?? "(unidentified)"}: ${u.detail}`).join("; ")})`
                          : "") +
                        (report.complete
                          ? ""
                          : "; a read reached its limit, so more requests were not examined"),
                    );
                  }
                },
              }
            : null,
        onNotice: (e) =>
          console.log(
            `[automation] tenant ${e.tenantId}: ${
              e.kind === "job_failed"
                ? `job run ${e.subject} failed`
                : e.kind === "subject_access_deadline"
                  ? `access request ${e.subject} deadline`
                  : e.kind === "payroll_link_stale"
                    ? `payroll profile ${e.subject} has a stale sign-in link`
                    : `unusual entries ${e.subject}`
            }` + ` → ${e.recipients.toString()} notice(s) queued`,
          ),
        onScan: (e) =>
          console.log(
            `[automation] tenant ${e.tenantId}: unusual-entries scan found ${e.findings.toString()} finding(s)` +
              (e.complete ? "" : " (incomplete: a read reached its ceiling)"),
          ),
        onError: (err, where) =>
          console.error(
            `[automation] ${where.pass} pass failed${where.tenantId !== null ? ` for tenant ${where.tenantId}` : ""}`,
            err,
          ),
      });
      const parts: string[] = [];
      if (sarStore !== null) {
        parts.push(
          "every company's open data subject access requests are swept hourly for an approaching or passed" +
            " Art. 12(3) deadline; each finding is logged" +
            (options.subjectAccessRoles.length > 0
              ? `, and each holder of ${options.subjectAccessRoles.join(", ")} is sent one notice per request per standing (ADR-0600)`
              : ""),
        );
      }
      if (wantsFailures)
        parts.push("a failed or dead-lettered job run notifies the tenant's administrators");
      if (linkPlan !== null)
        parts.push(
          formatPayrollLinkReminderLine(
            options.payrollLinkReminderDays ?? PAYROLL_LINK_REMINDER_DAYS.default,
            options.payrollLinkReminderDays !== null,
          ),
        );
      if (scanPlan !== null) {
        parts.push(
          `the unusual-entries scan runs every ${(scanHours ?? 0).toString()}h as ${options.jobActorRoles.join(", ")}` +
            ` and notifies holders of ${options.unusualEntriesRoles.join(", ")} once per set of findings`,
        );
      }
      // The access-request sweep writes no notice, so only the two notice producers need the drain.
      const drained =
        options.notificationDrainMs !== null ||
        (!wantsFailures && scanPlan === null && linkPlan === null);
      const line =
        `[automation] ${parts.join("; ")}` +
        (drained
          ? ""
          : " — but no --notification-drain-ms is mounted, so these notices are recorded and never delivered to an inbox");
      if (drained) console.info(line);
      else console.warn(line);
      // The reviewer roles are named by the operator, so each counts. The administrators' set is
      // defaulted by the CLI (erp_admin, tenant_admin, platform_admin) whether or not the pack
      // declares those roles, so only the ones this deployment's manifest declares are checked:
      // warning about `tenant_admin` on an erp-core deployment, where nobody can hold it as an ERP
      // role, would teach people to ignore the line (found live).
      const declaredRoles = new Set(Object.keys(manifest.roles ?? {}));
      const inboxRoles = notificationListGrant(
        options.readStateRoles,
        options.aiDesignRoles,
        options.readStateAnyPerson,
      ).roles;
      // The pharmacovigilance deadline job (ADR-0544) notifies its officers in every company that
      // runs it: the deployment's own manifest, or a sellable industry pack running per company
      // (ADR-0541). Counted when a manifest this deployment can serve declares both job and role.
      const servesPvDeadlines = [
        manifest,
        ...[...(industryPackCatalog?.packs.values() ?? [])].map((p) => p.manifest),
      ].some(
        (m) =>
          m.jobs?.["erp-pharma-pv-deadlines"] !== undefined &&
          m.roles?.[PV_NOTICE_ROLE] !== undefined,
      );
      // The batch-balance reconciliation (ADR-0549) notifies the qualified persons and inventory
      // managers of a company holding the pharma pack, the same way.
      const servesLotDrift = [
        manifest,
        ...[...(industryPackCatalog?.packs.values() ?? [])].map((p) => p.manifest),
      ].some((m) => m.jobs?.["erp-pharma-lot-balance-reconciliation"] !== undefined);
      const unreadable = notifiedRolesWithoutInbox(
        [
          ...(scanPlan !== null ? options.unusualEntriesRoles : []),
          ...(wantsFailures
            ? options.notificationAdminRoles.filter((r) => declaredRoles.has(r))
            : []),
          ...(wantsFailures && servesPvDeadlines ? [PV_NOTICE_ROLE] : []),
          ...(wantsFailures && servesLotDrift ? LOT_BALANCE_DRIFT_NOTICE_ROLES : []),
          ...(linkPlan !== null && declaredRoles.has(PAYROLL_LINK_STALE_NOTICE_ROLE)
            ? [PAYROLL_LINK_STALE_NOTICE_ROLE]
            : []),
          ...(linkPlan !== null && !wantsFailures
            ? options.notificationAdminRoles.filter((r) => declaredRoles.has(r))
            : []),
        ],
        inboxRoles,
      );
      if (unreadable.length > 0) {
        console.warn(
          `[automation] ${unreadable.join(", ")} ${unreadable.length === 1 ? "is" : "are"} notified and not granted the` +
            ` inbox (${describeInboxGrant(inboxRoles)}), so a person holding only` +
            ` ${unreadable.length === 1 ? "that role" : "those roles"} cannot open the notice; add a --read-state-role for each`,
        );
      }
    } else if (options.workflowWorkers && !wantsFailures && conn !== undefined) {
      console.info("[automation] no job this deployment runs, so no failed-job notices");
    }
  }
  for (const { level, line } of formatNotificationChannelSurvey(
    surveyNotificationChannels({
      registeredChannels: deliverableChannels(senderWiring.registry),
      providers: Object.fromEntries(
        senderWiring.report.selections.map((sel) => [sel.channel, sel.provider]),
      ),
      // The producers that originate a dispatch: the design-review notifier, wired inside
      // `options.designReview && conn !== undefined` and only when the notification store exists,
      // and ADR-0500's two notices, exactly when their scheduler was built with them. The digest
      // summary re-emits a pooled dispatch's channel and so originates none.
      mountedProducers: new Set<DispatchProducer>([
        ...(options.designReview && conn !== undefined && notificationStore !== null
          ? (["design_review_decision"] as const)
          : []),
        ...automationProducers,
        // An @mention in team chat (ADR-0566), whenever the chat routes are mounted.
        ...(teamChat !== undefined ? (["team_chat_mention"] as const) : []),
        // A billing band notice (ADR-0525) and an e-invoice rejection (ADR-0530), whenever their
        // subsystems are built, and the notices served jobs raise, whenever the job worker runs.
        ...(moduleBilling !== null ? (["billing_band"] as const) : []),
        // An installed pack the deployment's tenancy no longer admits (ADR-0601), whenever the
        // marketplace's dedicated-tenancy revisit is built.
        ...(packTenancyRevisit !== null ? (["marketplace_tenancy_revisit"] as const) : []),
        ...(einvoicing !== null ? (["einvoice_rejection"] as const) : []),
        ...(jobWorkerExecutes && conn !== undefined ? (["scheduled_job_notice"] as const) : []),
        // A new application through the public careers page (ADR-0570), whenever that page is served.
        ...(options.careers && conn !== undefined ? (["careers_application"] as const) : []),
        // An applicant's own email (ADR-0571), whenever its effect is recorded.
        ...(applicantNoticesMounted ? (["careers_applicant"] as const) : []),
        // A data subject's extension notice (ADR-0600), whenever the access-request store records one.
        ...(subjectAccessRequests?.queuesExtensionNotices === true
          ? (["subject_access_extension"] as const)
          : []),
        // A scheduled saved report's result or refusal (ADR-0582), whenever its scheduler runs.
        ...(reportScheduleScheduler !== null ? (["scheduled_report"] as const) : []),
        // A payslip ready (ADR-0606), whenever its effect is recorded.
        ...(payslipNoticesMounted ? (["payroll_paid"] as const) : []),
        // A phone's push token moved to another person (ADR-0633), whenever the device routes are.
        ...(options.preferenceRoutes &&
        conn !== undefined &&
        (options.preferenceAnyPerson || options.preferenceRoles.length > 0)
          ? (["device_token_moved"] as const)
          : []),
      ]),
      drainMounted: options.notificationDrainMs !== null && conn !== undefined,
      storeKind: options.store,
      consoleLinks: options.consoleUrl !== null,
    }),
  )) {
    if (level === "warn") console.warn(line);
    else console.info(line);
  }
  // In-process dangling-link prune sweep: periodically prune every active tenant's orphaned m2m
  // association links from the JSONB store. Enabled by --prune-links-ms over the JSONB pg store
  // (the column store's join-table FKs cascade, so it never dangles — hence the pruner guard).
  let pruneScheduler: PruneScheduler | null = null;
  if (options.pruneLinksMs !== null && conn !== undefined && isDanglingLinkPruner(store)) {
    pruneScheduler = new PruneScheduler({
      pruner: store,
      pairs: relationPairsFromManifest(manifest),
      tenantSource: new PostgresTenantSource(conn, schemaOpt),
      intervalMs: options.pruneLinksMs,
    });
  }
  // Verified deletion requests, run out of band (ADR-0321). This is the half of the handle that does
  // the work: the routes above move a request to `verified`, and this claims one, runs the atomic
  // pipeline and writes the tombstone id back onto the request. Unlike every sibling scheduler here it
  // does **not** run at boot — see `DeletionScheduler`.
  let deletionScheduler: DeletionScheduler | null = null;
  if (options.deletionRunnerMs !== null) {
    if (conn === undefined) {
      console.warn(
        "[platform] --deletion-runner-ms requires a Postgres store (--store pg); skipping",
      );
    } else if (auditChainProducer === null || auditEmitter === null) {
      console.warn(
        "[platform] --deletion-runner-ms requires --audit-chain-config (the tombstone is anchored " +
          "in the chain, and the deletion is recorded); skipping",
      );
    } else if (deletionCapabilities === null) {
      // Refused for the same reason as the synchronous route (ADR-0328), and more sharply: the
      // runner's old `requiredSubsystems ?? []` made **every scheduled deletion** declare five of
      // the six subsystems out of scope by omission, unattended and with nobody looking.
      console.warn(
        "[platform] --deletion-runner-ms requires --deletion-capabilities (an unattended deletion " +
          "signs a proof nobody reviews); skipping",
      );
    } else if (options.deletionSubjectScope === null) {
      // Refused on `--deletion-capabilities`' own argument, one question across: that flag says what
      // the deployment *holds*, and this one says what a verified request *reaches*. The runner used
      // to answer it by hardcoding `data_subject_erasure`, so every scheduled deletion destroyed the
      // whole tenant under a signed claim that one person's data was erased — unattended, and with
      // the proof internally consistent, since the kind's only refinement is that it reference a
      // request and the request names a subject. No default is safe: `tenant` destroys every
      // subject's data when one asks, and the alternative is refused at parse because nothing can
      // perform it.
      console.warn(
        "[platform] --deletion-runner-ms requires --deletion-subject-scope (a verified request " +
          "erases the whole tenant here, and the proof has to say so); skipping",
      );
    } else {
      const runConn = conn;
      // The pipeline's connection (ADR-0453); the request store stays on the serving `runConn`.
      const pipelineConn = deletionPipelineConn ?? conn;
      const runnerCapabilities = deletionCapabilities;
      // Hoisted, not read through `options` at the call site: the kind is chosen inside the `run`
      // closure, where the `else if (… === null)` guard above does not narrow.
      const runnerKind = TENANT_WIDE_KIND_BY_SCOPE[options.deletionSubjectScope];
      const emitter = auditEmitter;
      const tombstones = new PostgresTombstoneStore(pipelineConn, auditChainProducer, schemaOpt);
      const requests = new PostgresDeletionRequestStore(runConn, schemaOpt);
      const tenantStore = new PostgresTenantStore(runConn);
      const runnerTenantState = buildTenantStateMover(tenantStore, {
        onNoMatch: ({ tenantId }) =>
          console.warn(
            `[platform] tenant ${tenantId} was not pending_deletion; nothing to restore`,
          ),
      });
      const registry = (): TenantColumnStoreRegistry | null => tenantStoreRegistry;
      const executedBy = options.deletionRunnerExecutedBy ?? DEFAULT_DELETION_EXECUTED_BY;
      // The approver is no longer configured here (H-05): it is each request's verifier, a
      // principal who authenticated to make that act, and the runner refuses one equal to itself.
      //
      // The runner supplies no attestations, so a subsystem the capabilities require to attest and
      // the pipeline does not perform refuses every scheduled deletion
      // `input/declared_subsystem_unattested` before the transaction opens, so the request is
      // released with backoff and the tenant stays `pending_deletion` (ADR-0477). That is a fact
      // about this boot's declaration, so it is said here, once, rather than discovered per request.
      // `object_storage` is performed too when the bucket is configured: the runner passes the
      // eraser below, and the pipeline attests it (ADR-0487, ADR-0657).
      const unattestable = requiredSubsystemsFor(runnerCapabilities).filter(
        (s) =>
          !(PIPELINE_PERFORMED_SUBSYSTEMS as readonly string[]).includes(s) &&
          !(s === "object_storage" && objectStorageEraser !== null),
      );
      if (unattestable.length > 0) {
        console.warn(
          `[deletion] runner: --deletion-capabilities requires an attestation for ` +
            `${unattestable.join(", ")}, which the runner cannot supply, so every scheduled deletion ` +
            "will be refused input/declared_subsystem_unattested and released for retry, with the " +
            "tenant left pending_deletion until the declaration is fixed; declare each " +
            "absent or present_not_erased as is true of this deployment, or delete through " +
            "--tenant-deletion-routes with the attestation in the body",
        );
      }
      console.log(
        `[deletion] runner grace: ${options.deletionGraceDays.toString()} day(s) between verify and ` +
          "execution — rejecting a request inside that window cancels it; the wait yields to the " +
          "Article 12(3) deadline (--deletion-grace-days)",
      );
      const runner = new DeletionRunner({
        store: requests,
        executedBy,
        graceMs: options.deletionGraceDays * 86_400_000,
        onUnreadableRequest: (row) =>
          console.error(
            `[deletion] request row unreadable (${row.requestId ?? "id unreadable"}): ${row.detail}`,
          ),
        newTombstoneId: () => newTombstoneId(randomUUID()),
        capabilities: runnerCapabilities,
        // A final refusal rejects the request, so the tenant the verify route made read-only is
        // restored here as the synchronous route and the reject route restore it (ADR-0453). A
        // released request is not rejected and does not reach this: its deletion is still owed.
        restoreTenantAfterRejection: async ({ requestId, tenantId }) => {
          const { fromState } = await runnerTenantState.restore(tenantId);
          await recordTenantLifecycle(lifecycleEvents !== null ? { lifecycleEvents } : {}, {
            tenantId,
            action: "restore",
            fromState,
            occurredAt: new Date().toISOString(),
            reason: `deletion request ${requestId} refused`,
            actorUserId: executedBy,
            source: "deletion",
          });
        },
        run: async (input) => {
          const outcome = await deleteTenantAtomically(
            pipelineConn,
            tombstones,
            eraseTenantSchemaWithin,
            {
              tenantId: input.tenantId,
              tombstoneId: input.tombstoneId,
              bootSchema: deletionBootSchema,
              preflight: buildDeletionPreflight(),
              ...(objectStorageEraser !== null ? { objectStorage: objectStorageEraser } : {}),
              /*
               * `tenant_deletion`, from the deployment's `--deletion-subject-scope` declaration —
               * **not** `data_subject_erasure`, which is what stood here.
               *
               * The old comment read "unattended, so always the data subject's erasure", and it was
               * naming the *request's* subject rather than what the erasure does: this pipeline
               * empties every table carrying the tenant's id and drops its schema, so the proof said
               * one person's data had been erased over the destruction of every person's. It is
               * refused at the pipeline's `input` stage now, which is why this had to move rather
               * than merely being documented.
               *
               * The subject is not lost — `relatedDeletionRequestId` is carried below and the
               * request holds a required `subjectIdentifier`, so the proof still says who asked.
               * What it no longer says is that only their data went.
               */
              kind: runnerKind,
              executedBy: input.executedBy,
              approvedBy: input.approvedBy,
              capabilities: input.capabilities,
              attestations: [],
              relatedDeletionRequestId: input.relatedDeletionRequestId,
              ...(lifecycleEvents !== null
                ? {
                    lifecycle: {
                      store: lifecycleEvents,
                      eventId: randomUUID(),
                      trigger: "customer_request" as const,
                      // Names the request, which is what makes this trail joinable to the handle a
                      // caller holds — and unlike the synchronous route, this transition's
                      // `fromState` is `pending_deletion`, so `transitionLegal` is true here and
                      // false there. The difference is visible in the row rather than inferred.
                      reason: `deletion request ${input.relatedDeletionRequestId} executed`,
                    },
                  }
                : {}),
            },
          );
          if (outcome.ok) registry()?.forget(input.tenantId);
          return outcome;
        },
        onRun: (result) => {
          const line =
            `[platform] deletion request ${result.requestId} (tenant ${result.tenantId}) → ` +
            `${result.outcome}${result.tombstoneId !== null ? ` ${result.tombstoneId}` : ""}`;
          // `aborted` and `completed_unrecorded` both leave the request `in_progress` for a human, so
          // they are errors in the log even though the tick itself succeeded.
          if (result.outcome === "aborted" || result.outcome === "completed_unrecorded") {
            console.error(`${line} — needs reconciliation: ${result.detail ?? "no detail"}`);
          } else if (result.outcome === "refused_retryable") {
            // Released back to `verified` (ADR-0453): said every tick it recurs, because it is a
            // standing condition of the deployment and the deadline is still running.
            console.warn(`${line} — released for retry: ${result.detail ?? "no detail"}`);
          } else if (result.outcome !== "not_claimed") {
            console.log(line);
          }
          if (result.outcome !== "completed") return;
          // Retiring the row is ordered after the pipeline for ADR-0316's reason: the tombstone's
          // anchor references `meta.tenants`.
          void tenantStore
            .setStatus(result.tenantId, "deleted")
            .then(async (row) => {
              if (row === null) {
                console.error(
                  `[platform] tenant ${result.tenantId} was deleted and anchored but no row was ` +
                    "retired; the data is gone and proven gone — retire the row by hand",
                );
              }
              await emitter.emit(
                auditEntry({
                  id: randomUUID(),
                  tenantId: result.tenantId,
                  occurredAt: new Date().toISOString(),
                  operation: TENANT_DELETED_OPERATION,
                  entity: "Tenant",
                  entityId: result.tenantId,
                  actor: auditActor({ userId: executedBy }),
                  after: {
                    approvedBy: result.approvedBy,
                    tombstoneId: result.tombstoneId,
                    relatedDeletionRequestId: result.requestId,
                    tenantRetired: row !== null,
                  },
                }),
              );
            })
            .catch((err: unknown) =>
              console.error(
                `[platform] tenant ${result.tenantId} was deleted and anchored but the bookkeeping ` +
                  "after it failed; the data is gone and proven gone",
                err,
              ),
            );
        },
      });
      deletionScheduler = new DeletionScheduler({
        runner,
        // The reverse-direction audit on a multiple of the tick (ADR-0326). Off unless asked for:
        // it re-reads and re-hashes every completed request's tombstone, so running it every tick
        // would re-verify the same rows hundreds of times an hour to find a tamper that is not
        // time-critical in minutes.
        ...(options.deletionAuditEveryTicks !== null
          ? { auditEveryTicks: options.deletionAuditEveryTicks }
          : {}),
        ...(options.deletionSweepStallAfter !== null
          ? { stallAfterAttempts: options.deletionSweepStallAfter }
          : {}),
        // The Article 12(3) sweep (ADR-0387), which needs no flag to run: its cadence is derived
        // from this scheduler's own interval and it is on by default, because off is the condition
        // it exists to end. The findings' sentences come out through the reconciler's
        // `onDeadlineFinding` below; this line is the coverage claim, reported even when the page
        // is clean because "nothing is late" cannot be read off a missing log line (ADR-0372).
        onDeadlineSweep: (page) =>
          console.error(
            `[deletion] article 12(3) sweep: examined ${page.examined.toString()}` +
              // Beside `examined` rather than folded into it, and printed even at zero: a page
              // where nothing was assessable is not a page where nothing is late, and the two read
              // identically without this (`examined 0, 0 finding(s)`).
              `, ${page.unreadable.toString()} unreadable` +
              `, ${page.findings.length.toString()} finding(s)` +
              `, horizon ${page.warningDays.toString()}d` +
              `${page.complete ? "" : " (page cut — more requests than one page)"}`,
          ),
        // The repair half (ADR-0322). Conclusive verdicts only: a scheduler may record a deletion
        // that demonstrably happened, and may never reject a request on the *absence* of evidence.
        reconciler: new DeletionReconciler({
          requests,
          tombstones,
          retire: async (tenantId) => (await tenantStore.setStatus(tenantId, "deleted")) !== null,
          subjectAccessRequestExists: async (tenantId, requestId) =>
            (await new PostgresSubjectAccessRequestStore(runConn, schemaOpt).read(
              tenantId,
              requestId,
            )) !== null,
          onUnreadableRequest: (row) =>
            console.error(
              `[deletion] request row unreadable (${row.requestId ?? "id unreadable"}): ${row.detail}`,
            ),
          // One sentence, one producer — see the route wiring above for why this is a call and not
          // a second interpolation.
          onDeadlineFinding: (finding) =>
            console.error(`[deletion] ${formatDeadlineFinding(finding)}`),
          ...(options.deletionStrandedAfterMs !== null
            ? { strandedAfterMs: options.deletionStrandedAfterMs }
            : {}),
          // One horizon for both reconcilers, so the route's answer and the scheduler's sweep
          // cannot disagree about which requests are close to their deadline.
          ...(options.deletionWarningDays !== null
            ? { deadlineWarningDays: options.deletionWarningDays }
            : {}),
        }),
        intervalMs: options.deletionRunnerMs,
        ...(options.deletionRunnerBatchSize !== null
          ? { batchSize: options.deletionRunnerBatchSize }
          : {}),
        onError: (err) => console.error("[platform] deletion runner tick failed", err),
        ...(deletionEscalator !== null
          ? ((escalator: DeletionEvidenceEscalator) => ({
              onEscalate: async (results): Promise<void> => {
                for (const result of results) {
                  const outcome = await escalator.onVerdict({
                    ...result,
                    // Graded per defect rather than every finding being sev1 (ADR-0326).
                    ...(result.evidence?.defects !== undefined
                      ? { defects: result.evidence.defects }
                      : {}),
                  });
                  // `adopted` is the steady state for an unresolved finding and would otherwise be
                  // logged every tick; only a transition is worth a line.
                  if (outcome.action === "declared" || outcome.action === "closed_out") {
                    console.error(
                      `[deletion-evidence] ${result.requestId} → ${outcome.action}` +
                        ` ${outcome.incidentId ?? "-"}${outcome.closeOut === null ? "" : ` (${outcome.closeOut})`}`,
                    );
                  }
                }
              },
            }))(deletionEscalator)
          : {}),
        // The tombstone sweep (ADR-0327), now escalated as well as logged (ADR-0328). Its
        // findings name a *proof*, and the ones that matter most name no request at all — so the
        // episode is keyed on the evidence record: a tombstone a request names adopts that
        // request's episode, one no request names gets `tombstone:<id>`.
        onTombstoneFindings: ((): ((
          page: TombstoneSweepPage,
          progress: TombstoneSweepProgress,
        ) => Promise<void>) => {
          // Logging is deduped here rather than in the scheduler, which reports every page
          // honestly. An unproven tombstone is a *standing* fact — nothing repairs one yet, and a
          // short lap re-reads the same rows — so logging it on every tick is how an operator
          // learns to mute the log, which would defeat the sweep. ADR-0322 answered the same shape
          // by logging only what it wrote; there is nothing written here, so the equivalent is to
          // log only what **changed**. The *escalation* is not deduped and does not need to be:
          // `findOpen` makes a re-declaration an adoption, which writes nothing.
          let last: string | null = null;
          return async (page, progress): Promise<void> => {
            for (const finding of page.findings) {
              try {
                const outcome = await deletionEscalator?.onTombstoneFinding({
                  tombstoneId: finding.tombstoneId,
                  tenantId: finding.tenantId,
                  reference: finding.reference,
                  relatedDeletionRequestId: finding.relatedDeletionRequestId,
                  // The check's defects fingerprint the finding, so a person's close of this
                  // episode holds whichever path re-finds it (ADR-0610).
                  check: finding.check,
                  detail: finding.detail,
                });
                if (outcome?.action === "declared") {
                  console.error(
                    `[deletion-evidence] sweep found ${finding.tombstoneId} → declared` +
                      ` ${outcome.incidentId ?? "-"}`,
                  );
                }
              } catch (err) {
                console.error(`[deletion-evidence] escalating ${finding.tombstoneId} failed`, err);
              }
            }
            const fingerprint = JSON.stringify([
              progress.lapsCompleted,
              page.examined,
              page.findings.map((f) => [f.tombstoneId, f.detail]),
              // In the fingerprint, so a page whose only change is a refused row is not read as a
              // repeat and suppressed. Before this the sweep could not report one at all: one
              // unparseable proof threw out of `scanAll` and ended the lap.
              page.unreadable.map((u) => [u.identity, u.detail]),
            ]);
            if (fingerprint === last) return;
            last = fingerprint;
            // The lap is the coverage claim, so it is what the line leads with: "every stored
            // Article 17 proof has been verified since <time>" is only true per *completed* lap.
            // And on the page that completes one, `examinedThisLap` has already reset to 0 —
            // `examinedLastLap` is where the figure went, which is the whole reason it exists. A
            // line reading "0 proofs verified" beside a finding was the first thing the live run
            // showed (ADR-0328).
            const completed = page.nextAfterTombstoneId === null;
            const lap = completed
              ? `lap ${progress.lapsCompleted.toString()} complete,` +
                ` ${(progress.examinedLastLap ?? 0).toString()} proof(s) verified`
              : `lap ${(progress.lapsCompleted + 1).toString()} in progress,` +
                ` ${progress.examinedThisLap.toString()} proof(s) verified so far`;
            // A refused row is named with the findings and never instead of "clean", because the
            // two are different claims: `findings: []` beside a non-empty `unreadable` is "nothing
            // was found in what could be read", and calling that clean is the silence this sweep
            // exists to end. It is not a `TombstoneAudit` either — that shape carries a
            // `verifyStoredEvidence` result, which cannot be computed for a row nobody could
            // represent — so it is listed on its own axis.
            const refused = page.unreadable.map(
              (u) => `  ${u.identity ?? "<unidentified>"} UNREADABLE: ${u.detail}`,
            );
            if (page.findings.length === 0 && refused.length === 0) {
              console.info(`[platform] tombstone sweep: ${lap}, clean`);
              return;
            }
            const counts = [
              page.findings.length > 0 ? `${page.findings.length.toString()} UNPROVEN` : null,
              refused.length > 0 ? `${refused.length.toString()} UNREADABLE` : null,
            ].filter((part): part is string => part !== null);
            console.error(
              `[platform] tombstone sweep: ${lap}, ${counts.join(" + ")} —\n` +
                [
                  ...page.findings.map(
                    (f) => `  ${f.tombstoneId} (${f.reference}) tenant=${f.tenantId}: ${f.detail}`,
                  ),
                  ...refused,
                ].join("\n"),
            );
          };
        })(),
        // The sweep's coverage claim, falsified (ADR-0329). ADR-0328 shipped `pagesAdvanced` and
        // left "nothing reads it, so a stalled sweep is detectable and undetected" open — which is
        // the worst shape a verifier can fail in, because the *findings* surface goes quiet in
        // exactly the same way whether every proof verifies or none is being read. A clean log line
        // and a stalled sweep are indistinguishable to an operator, so the stall gets its own line
        // and it leads with the consequence rather than the counter.
        //
        // Logged at error and deliberately **not** deduped: a stall is a standing condition, and
        // `attemptsWithoutAdvance` grows on each line, so the repetition is the signal — it says
        // how long this has been true, which is the one thing an operator needs and the one thing a
        // deduped line cannot say.
        onSweepStall: async (stall): Promise<void> => {
          // The log line **first and unchanged**: it is the record that still lands when the
          // declaration cannot be stored, and a `no_pages` stall is frequently the same Postgres
          // the declarer writes to. Deliberately not deduped — the growing counter is the signal.
          console.error(
            `[platform] tombstone sweep STALLED (${stall.kind}): no stored Article 17 proof has` +
              ` been verified in ${stall.attemptsWithoutAdvance.toString()} audit tick(s)` +
              ` (${stall.pagesWithoutAdvance.toString()} page(s) returned` +
              `, last advance ${stall.lastAdvanceAt ?? "never"}` +
              `, cursor ${stall.cursor ?? "start of table"}) — ${stall.detail}`,
          );
          try {
            // Declared at `sev2`, not paged at `sev1` (ADR-0329's successor reasoning): ADR-0324's
            // `sev1` is for a *detected* falsified proof — a fact in hand — while a stall concludes
            // nothing about any row and persists for as long as its cause does. Paging it would
            // compete with real tamper findings on the same rotation.
            const outcome = await deletionEscalator?.onSweepStall({
              kind: stall.kind,
              attemptsWithoutAdvance: stall.attemptsWithoutAdvance,
              pagesWithoutAdvance: stall.pagesWithoutAdvance,
              lastAdvanceAt: stall.lastAdvanceAt,
              cursor: stall.cursor,
              detail: stall.detail,
            });
            // `adopted` is the steady state while the condition stands; only the transition earns a
            // line, since the stall log above already repeats by design.
            if (outcome?.action === "declared") {
              console.error(
                `[deletion-evidence] sweep stall → declared ${outcome.incidentId ?? "-"}`,
              );
            }
          } catch (err) {
            console.error("[deletion-evidence] escalating the sweep stall failed", err);
          }
        },
        onSweepRecovered: async (progress): Promise<void> => {
          // An advance is **positive evidence of motion**, which is the exception to this family's
          // house rule that an absence is only an inference (ADR-0322). So this recovery may be
          // applied automatically where `never_committed` may not.
          console.info(
            `[platform] tombstone sweep recovered: cursor ${progress.cursor ?? "start of table"}` +
              `, last advance ${progress.lastAdvanceAt ?? "never"}` +
              `, ${progress.pagesAdvanced.toString()} page(s) advanced`,
          );
          try {
            const outcome = await deletionEscalator?.onSweepRecovered();
            if (outcome?.action === "closed_out") {
              console.info(
                `[deletion-evidence] sweep stall → closed_out ${outcome.incidentId ?? "-"}` +
                  ` (${outcome.closeOut ?? "-"})`,
              );
            }
          } catch (err) {
            console.error("[deletion-evidence] resolving the sweep stall failed", err);
          }
        },
        ...(deletionEscalator !== null && options.deletionAuditEveryTicks !== null
          ? ((escalator: DeletionEvidenceEscalator) => ({
              onAuditFindings: async (findings): Promise<void> => {
                for (const finding of findings) {
                  // The same escalator the forward direction uses, so one tampered row examined by
                  // both paths is still one episode (the key is the request).
                  const outcome = await escalator.onAuditFinding(finding);
                  if (outcome.action === "declared") {
                    console.error(
                      `[deletion-evidence] audit found ${finding.requestId} → declared` +
                        ` ${outcome.incidentId ?? "-"}`,
                    );
                  }
                }
              },
            }))(deletionEscalator)
          : {}),
        onReconciled: (results) => {
          for (const r of results) {
            console.log(
              `[platform] stranded deletion request ${r.requestId} reconciled → ${r.verdict}`,
            );
          }
        },
      });
    }
  }
  // Notification delivery drain: a queued dispatch is only a record of intent until something
  // sends it. Each tick claims every active tenant's queued dispatches (FOR UPDATE SKIP LOCKED,
  // so two servers can drain one database), resolves the audience to real recipients, applies
  // each one's preferences and suppressions, sends through the channel's registered sender, and
  // records an attempt per recipient before advancing the dispatch to a terminal status.
  let deliveryScheduler: DeliveryScheduler | null = null;
  if (options.notificationDrainMs !== null && conn !== undefined) {
    const deliveryStore = new PostgresDeliveryStore(conn, schemaOpt);
    const digestStore = new PostgresDigestStore(conn, schemaOpt);
    deliveryScheduler = new DeliveryScheduler({
      // ADR-0623: one trace per sweep, recorded when the sweep had dispatches to handle.
      aroundPass: serveTracing.tracing.backgroundPass(
        "notification_drain",
        (report) => report !== null && report.dispatches > 0,
      ),
      // A pooled digest becomes one summary dispatch when its window closes, and the notices it
      // stands for have their pending retries retired — otherwise the recipient would get the
      // digest AND every notice it was meant to replace.
      assembly: {
        digests: digestStore,
        deliveries: deliveryStore,
        dispatches: new PostgresNotificationStore(conn, schemaOpt),
        onUnreadable: (row, tenantId) =>
          console.error(
            `[notifications] digest ${row.identity ?? "(unidentified)"} for tenant ${tenantId}` +
              ` could not be read and was not assembled: ${row.detail}`,
          ),
        onError: (err, tenantId) =>
          console.error(`[notifications] digest assembly failed for tenant ${tenantId}`, err),
      },
      drain: {
        store: deliveryStore,
        resolver: new PostgresRecipientResolver(conn, {
          ...schemaOpt,
          adminRoles: options.notificationAdminRoles,
          // Who has a browser subscribed to push (ADR-0579), read only where Web Push is registered.
          pushSubscriptions: senderWiring.report.webPush !== null,
          // Who has a phone app registered with the native push provider (ADR-0624), read only
          // where that provider's sender is registered over the token table.
          ...(senderWiring.report.nativePush !== null
            ? { pushDeviceProvider: senderWiring.report.nativePush }
            : {}),
          // An applicant's address, read now from the tenant's own served store (ADR-0571) — never
          // from the ledger, so a candidate anonymised since their message was queued has none.
          applicants: async (tenantId, candidateId) => {
            const served = await resolveTenantServing(tenantId);
            if (served.kind !== "access") {
              // A tenant whose gateway cannot be built for a reason that will pass is retried on the
              // next tick; one that will not is recorded dropped, said with the reason.
              if (served.retryable)
                throw new Error(
                  `applicant address unavailable for tenant ${tenantId}: ${served.reason}`,
                );
              return {
                kind: "withheld",
                code: APPLICANT_WITHHELD_CODES.lookupUnavailable,
                reason: served.reason,
              };
            }
            const access = served.access.forTenant(tenantId, {
              roles: options.jobActorRoles,
              origin: { kind: "intake", operation: "applicant_notice", intakeId: randomUUID() },
              standing: systemWriteStanding,
            });
            return applicantAddressOf(await access.read("Candidate", candidateId));
          },
          // A data subject's contact address, read now from the request (ADR-0600), never from the ledger.
          ...(subjectAccessRequests !== null
            ? {
                requesters: (tenantId: string, requestId: string) =>
                  subjectAccessRequests!.contactFor(tenantId, requestId),
              }
            : {}),
        }),
        senders: senderWiring.registry,
        // An approved template renders into the provider's message; with none, or with a placeholder
        // the ledger cannot fill (it stores only the variables' digest), the provider's own
        // identifier-only notice is sent.
        // The platform's own notices (a design decision, a failed job, a mention, …) render from their
        // template and correlation id first, through the same functions the inbox uses (ADR-0568), and
        // under the tenant's name; everything else falls through to the approved-template path.
        content: builtinFirst(
          builtinNoticeContent({
            consoleUrl: options.consoleUrl,
            jobName: (jobId) => manifest.jobs?.[jobId]?.name ?? null,
            // RFC 8058 one-click (ADR-0572): sealed here, at send time, per recipient, so the token never
            // enters the ledger. Needs the console's origin and the credential pepper; with either
            // missing, an email keeps ADR-0568's settings-page header.
            unsubscribeLink: (target) => {
              if (options.consoleUrl === null || withdrawalPepper === null) return null;
              const token = sealUnsubscribeToken(withdrawalPepper, target);
              return token === null ? null : unsubscribeLink(options.consoleUrl, token);
            },
            senderIdentity: async (tenantId) => {
              const settings = await settingsStore.get(tenantId);
              const tenant =
                settings.notifications?.emailFromName !== undefined ||
                settings.company?.name !== undefined
                  ? null
                  : await new PostgresTenantStore(conn, schemaOpt).getById(tenantId);
              return senderIdentityFrom({
                emailFromName: settings.notifications?.emailFromName ?? null,
                emailReplyTo: settings.notifications?.emailReplyTo ?? null,
                companyName: settings.company?.name ?? null,
                tenantName: tenant?.name ?? null,
              });
            },
            // An applicant's message (ADR-0571): the withdrawal link is signed here, at send time, so
            // the token is never written into the ledger; and an interview's time is written in the
            // company's own zone.
            applicant: {
              withdrawalLink: async (tenantId, candidateId) => {
                if (options.consoleUrl === null || withdrawalPepper === null) return null;
                const slug =
                  (await new PostgresTenantStore(conn, schemaOpt).getById(tenantId))?.slug ?? null;
                if (slug === null) return null;
                return careersWithdrawalLink({
                  origin: options.consoleUrl,
                  slug,
                  tenantId,
                  candidateId,
                  ring: withdrawalPepper,
                });
              },
              timeZone: async (tenantId) =>
                (await settingsStore.get(tenantId)).defaults?.timezone ?? null,
              // Where an interview happens, read from its record as the message is sent (ADR-0573),
              // through the tenant's own served store like the address; a read that fails costs the
              // place and never the message.
              interviewPlace: async (tenantId, interviewId) => {
                const served = await resolveTenantServing(tenantId);
                if (served.kind !== "access") return null;
                const access = served.access.forTenant(tenantId, {
                  roles: options.jobActorRoles,
                  origin: { kind: "intake", operation: "applicant_notice", intakeId: randomUUID() },
                  standing: systemWriteStanding,
                });
                return interviewPlaceOf(await access.read("Interview", interviewId));
              },
            },
            // The Article 12(3) extension notice (ADR-0600): its reason and new deadline read from the
            // request as it is sent, so neither is in the ledger.
            ...(subjectAccessRequests !== null
              ? {
                  requester: {
                    extensionFacts: (tenantId: string, requestId: string) =>
                      subjectAccessRequests!.extensionNoticeFacts(tenantId, requestId),
                  },
                }
              : {}),
          }),
          templateContentSource(new PostgresTemplateStore(conn, schemaOpt)),
        ),
        digests: digestStore,
        // Quiet hours + digest cadence are live tenant settings, so an admin can change them
        // without a redeploy; an absent or malformed policy means "send now", never a stall.
        policySource: async (tenantId): Promise<NotificationPolicy> =>
          parseNotificationPolicy((await settingsStore.get(tenantId)).notifications),
        onError: (err, tenantId) =>
          console.error(`[notifications] drain failed for tenant ${tenantId}`, err),
        // A dispatch row the contract refuses is a notification nobody will ever send, so it is an
        // error and not an info: before this it ended the tenant's whole tick, and now it is skipped
        // and this line is the only trace of it. It recurs every tick until the row is repaired,
        // which is the honest signal for a standing condition.
        onUnreadable: (row, tenantId) =>
          console.error(
            `[notifications] unreadable dispatch row tenant=${tenantId} id=${row.identity ?? "<unidentified>"}: ${row.detail}`,
          ),
      },
      // ADR-0632: with the due-work probe, a pass visits only the active tenants with notification
      // work due, in one more statement; a probe that fails falls back to every active tenant.
      tenantSource:
        workProbe.dueWork === "available"
          ? dueNotificationTenantSource({
              conn,
              base: new PostgresTenantSource(conn, schemaOpt),
              onProbeFailed: (err) =>
                console.warn(
                  "[notifications] due-work probe failed; this drain pass visited every active tenant",
                  err,
                ),
            })
          : new PostgresTenantSource(conn, schemaOpt),
      intervalMs: options.notificationDrainMs,
      onError: (err) => console.error("[notifications] drain sweep failed", err),
    });
  }
  // Per-tenant manifest serving: a tenant with an activated custom manifest gets a gateway
  // compiled from it (cached, ttl'd, invalidated on activation); everyone else — and any
  // request whose tenant can't be resolved — falls through to the default full-featured
  // server above. Tenant gateways carry auth + store + numbering + settings; the peripheral
  // observers (SLO, audit chain, metering, billing) stay on the default server for now.
  let dispatchTarget: DispatchTarget = httpServer;
  if (options.perTenantManifests && manifestStore !== null) {
    // The boot store's column plans are derived from the boot manifest, so it cannot serve a
    // custom manifest's entities. Two answers, in order of preference:
    //
    //  - a per-tenant **column** store: the tenant's own manifest applied as real typed tables in
    //    their own schema, provisioned by `registry.ensure` as part of building their gateway. This
    //    is what makes an activated manifest a first-class schema rather than a document shape.
    //  - the manifest-agnostic JSONB store as the fallback, which is what every custom-manifest
    //    tenant got before and is still what a tenant whose DDL application is *refused* gets —
    //    served, rather than 500ing on every unplanned entity.
    const jsonbStore: EntityStore =
      store instanceof ColumnMappedEntityStore && conn !== undefined
        ? new PostgresEntityStore(conn, schemaOpt)
        : store;
    if (store instanceof ColumnMappedEntityStore && conn !== undefined) {
      tenantStoreRegistry = new TenantColumnStoreRegistry(columnConn ?? conn, {
        // Created as a narrow NOLOGIN owner the serving role SET ROLEs to, when one is declared
        // (ADR-0491): the confined serving role cannot create a schema, and the deletion role must be
        // able to drop one without inheriting the serving role's catalog grants.
        ...(tenantSchemaOwner !== null ? { schemaOwnerRole: tenantSchemaOwner } : {}),
        // The same resolver the boot store got, so a tenant's key is derived from the one
        // deployment secret and cached once. Absent when this deployment encrypts nothing, in
        // which case a tenant activating a manifest with a classified field is refused by the
        // store's own constructor — named, rather than 500ing on their first PHI write.
        ...(columnKey !== undefined ? { encryptionKey: columnKey } : {}),
        onApplication: (application, refusal) => {
          if (application.applied) {
            console.info(
              `[tenant-schema] ${application.tenantId} applied to ${application.schema}` +
                ` (${application.statements.length.toString()} statements)`,
            );
            // And a withheld uniqueness arrives on exactly this arm, which is why it is reported
            // here rather than beside the refusal below: a unique index the tenant's existing rows
            // refused leaves the application *successful* — schema, columns, FKs, join tables, RLS
            // and every index whose data permitted one — with one guarantee missing. The early
            // `return` above used to end the function here, so the fact reached nobody: the same
            // defect `onUniqueIndexRefused` exists to prevent on the boot store, one path over.
            for (const refusal of application.uniqueIndexRefusals) {
              console.error(
                formatUniqueIndexRefusal(
                  `tenant ${application.tenantId} (${application.schema})`,
                  refusal,
                ),
              );
            }
            return;
          }
          // A refusal is not a failure to report once and forget: the tenant is served something
          // other than what they activated until an operator runs the reported SQL, so it is logged
          // loudly, saying which something — see `formatTenantSchemaRefusal`.
          console.error(formatTenantSchemaRefusal(application, refusal));
        },
      });
      // Read back from the registry rather than the variable, so the line states what it will do.
      const owner = tenantStoreRegistry.schemaOwnerRole;
      const said = formatTenantSchemaOwner(
        owner,
        owner === null ? null : await probeTenantSchemaOwner(columnConn ?? conn, owner),
        {
          source: tenantSchemaOwnerSource,
          ...(owner === null
            ? { servingCreates: await servingRoleCreatesSchemas(columnConn ?? conn) }
            : {}),
        },
      );
      if (said.level === "info") console.info(`[tenant-schema] ${said.line}`);
      else console.warn(`[tenant-schema] ${said.line}`);
      // Leftover `t_<hex>` schemas an upgraded deployment holds (ADR-0561). Read-only, never throws.
      const leftovers = formatLeftoverTenantSchemas(
        await surveyLeftoverTenantSchemas(columnConn ?? conn),
      );
      if (leftovers.level === "info") console.info(`[tenant-schema] ${leftovers.line}`);
      else console.warn(`[tenant-schema] ${leftovers.line}`);
    }
    // A tenant's own design — and an industry pack, and a design over one — is served from a
    // document store built from **that** manifest (ADR-0540), not from the deployment's boot store:
    // the owner's `document-indexes` builds indexes from the deployment's manifest and the packs it
    // sells, so a unique field the tenant authored had no index and a duplicate answered 201. This
    // store leaves every declaration an index on the shared table covers to the database and
    // enforces the rest by lock-and-check in the write's own transaction, which needs no DDL, so it
    // works as the confined role and from the moment the design is activated. Its references are the
    // tenant manifest's too, so a reference to an entity only the tenant declares is checked. One per
    // compiled gateway, which the gateway cache memoises: a store is a plan and a connection.
    const liveUniqueNames = new Set(documentUniqueIndexes.map((i) => i.name));
    const liveUniqueAttribution = new Map(
      documentUniqueIndexes.map((i) => [i.name, { entity: i.entity, field: i.field }] as const),
    );
    const documentStoreFor = (tenantManifest: Manifest): EntityStore =>
      conn === undefined || !(jsonbStore instanceof PostgresEntityStore)
        ? jsonbStore
        : new PostgresEntityStore(conn, {
            ...schemaOpt,
            manifest: tenantManifest,
            enforceReferences: !options.allowDanglingReferences,
            uniqueByLock: { indexed: liveUniqueNames },
            attributeIndexes: liveUniqueAttribution,
          });
    // One router *per tenant*, not one for the deployment, and that is the whole reason this is a
    // function rather than a value. Without `encryptedEntities` the fallback is a silent downgrade
    // from ciphertext to plaintext: a tenant whose DDL application is *refused* is served from the
    // JSONB store, which has no encryption, so their PHI would land in the clear while the log
    // reported a refusal and the caller got a 201. Declaring the set makes those entities refuse
    // instead — the fail-closed invariant, at the same cost ADR-0314 already accepts for a refused
    // application, minus the silence.
    //
    // And the set has to come from the *tenant's own* manifest. Under per-tenant manifests a
    // tenant authors independently, so A's classified fields are not B's and neither is the boot
    // pack's; a deployment-wide set taken from the boot manifest would have been correct only for
    // tenants serving that pack, and would have left exactly the tenant-declared PHI field
    // unguarded. The registry stays shared — it owns provisioning and the memoised per-tenant
    // store — while the router is a thin dispatcher, so one per gateway costs nothing.
    const tenantStoreFor = (tenantManifest: Manifest): EntityStore =>
      tenantStoreRegistry === null
        ? documentStoreFor(tenantManifest)
        : new TenantColumnStoreRouter({
            registry: tenantStoreRegistry,
            fallback: documentStoreFor(tenantManifest),
            encryptedEntities: encryptedEntityNames(tenantManifest),
          });
    gatewayCache = new TenantGatewayCache({
      // The same resolver `roleDirectory` reads, so the set a membership warning names and the set
      // the tenant is actually served are one resolution rather than two — and, with industry packs
      // (ADR-0523), so a company given a pack is compiled from the pack, or from its design over it.
      serving: tenantServing,
      // Tenant gateways mirror the default server's cross-cutting wiring — extra routes (AI
      // design, platform admin), the subscription gate, the residency guard, the per-request
      // observer chain (SLO burn/latency, usage metering, audit chain), write effects and job
      // invocation — so activating a custom manifest never drops a tenant out of enforcement,
      // billing, or the tamper-evident audit trail. Only the Stripe webhook stays on the default
      // server, because it is matched ahead of the gateway and carries no tenant credential, so
      // no request for it is ever routed here.
      //
      // That sentence used to name the billing-portal route as the second such singleton, and it
      // is not one: `POST /v1/meta/billing-portal` is a *gateway* route called with the tenant's own
      // credential, so it is routed to this gateway whenever the tenant has an activated manifest —
      // where it was not registered, a 404 for the one route a lapsed tenant uses to pay.
      //
      // That last sentence named two exceptions and there were **four**: `idempotencyStore` and
      // `rateLimitChecker` were absent from the literal below and are per-request, so the claim
      // was false in exactly the direction it was written to reassure. Both are passed now. It is
      // *not* a comment to keep in step by hand — `node.test.ts` compares this literal against
      // `BuildOperateHttpServerOptions` field by field, so a fifth exception has to declare
      // itself with a reason rather than arriving in prose.
      build: async (tenantManifest, tenantId, serving): Promise<OperateHttpServer> => {
        // Provision before compiling, not on first request: `storeFor` is synchronous and does not
        // provision, so a gateway built before `ensure` resolved would route that tenant's very
        // first requests to the fallback store and then silently switch tables under them.
        //
        // And compile against the manifest the registry is *serving*, not the one requested: a
        // re-activation whose application is refused leaves the tenant's schema as the previous
        // manifest built it, so that manifest and its store are the coherent pair. Compiling the
        // requested one used to route this tenant to the JSONB fallback — reads answering absent for
        // rows in their own tables, writes landing in another table — with a 200 on every request.
        // A refusal this process has no applied pair for, over a schema that already holds the
        // tenant's tables (a restart, or another replica), is refused outright: the fallback is the
        // flip itself there, and a 503 is the one answer that is not a wrong one.
        let served = tenantManifest;
        // Where this tenant's records go, for the per-tenant survey (ADR-0472): a retained or a
        // fallback serving is a fact the tenant cannot see and the operator must be told.
        let servingKind: "applied" | "retained" | "refused" | null = null;
        if (tenantStoreRegistry !== null) {
          // A privilege the database refuses (no owner and no CREATE, or an owner it may not SET ROLE
          // to) is thrown named, so the cache answers `tenant_schema_privilege_refused` (ADR-0561).
          const schemaServing = await ensureTenantServing(
            tenantStoreRegistry,
            tenantId,
            tenantManifest,
          );
          if (schemaServing.kind === "stranded") {
            throw new TenantSchemaStranded(tenantId, schemaServing.application.schema);
          }
          served = schemaServing.manifest;
          servingKind = schemaServing.kind;
          // A company given an industry pack lives in its own schema (ADR-0523). A replica that had
          // not yet noticed the assignment may have written its rows to the shared tables in the
          // window before; they are moved here, before the gateway reads, rather than left where the
          // company's gateway never looks. Reported and never thrown: a refused sweep leaves those
          // rows where they are, which is no worse than not sweeping.
          const pack =
            serving.pack === null ? undefined : industryPackCatalog?.packs.get(serving.pack.alias);
          if (pack !== undefined && conn !== undefined && schemaServing.kind === "applied") {
            try {
              const swept = await columnIndustryPackStorage({
                conn,
                bootSchema: bootErasureSchema,
                deploymentManifest: manifest,
                registry: tenantStoreRegistry,
              }).sweep(tenantId, pack.manifest);
              if (swept !== null && swept.movedRows > 0) {
                console.warn(
                  `[industry-packs] tenant ${tenantId}: moved ${swept.movedRows.toString()} row(s) a stale gateway ` +
                    "wrote to the shared tables into the company's own schema",
                );
              }
            } catch (err) {
              console.error(
                `[industry-packs] tenant ${tenantId}: rows in the shared tables could not be moved to its own schema;` +
                  ` they are kept where they are: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
        return buildOperateHttpServer({
          manifest: served,
          // On `--store pg` the document store of the manifest actually served — a design, a pack, or
          // a design over a pack — so its references and unique fields are enforced (ADR-0523,
          // ADR-0540); on `--store pg-columns` the tenant's own schema, with that store as fallback.
          store: tenantStoreFor(served),
          // A lapsed pack's contributed entities are read-only (ADR-0523).
          ...(serving.readOnlyEntities.size > 0 && serving.pack !== null
            ? {
                lapsedIndustryPack: {
                  entities: serving.readOnlyEntities,
                  pack: serving.pack.alias,
                },
              }
            : {}),
          ...(preAuthLimiter !== undefined ? { preAuthLimiter } : {}),
          ...(recruitingCareers !== undefined ? { recruitingCareers } : {}),
          // The deployment's, not the tenant's: the secret is one deployment secret and the key is
          // derived per tenant inside the sealer, so an activated manifest gets sealed cursors on
          // the same terms — and the boot refusal travels with it, since this is the function that
          // carries the obligation check (ADR-0340's placement).
          cursorSealing,
          // The same declaration a per-tenant gateway gets, because the policy is a property of
          // the deployment rather than of one manifest. The *survey* is not re-run here — see
          // ADR-0339 Q6: a tenant activating a manifest whose required classified field no role
          // can write discovers it as a 403 on create, and the check belongs beside ADR-0334's
          // `unservable_field_type` in `applyTenantManifestSchema`.
          policyForEntity: sensitivePolicyForEntity,
          writeMaskMode,
          // The per-tenant gateway gets the coverage guard too, for the reason ADR-0340 put the
          // obligation check in `buildOperateHttpServer`: a tenant's own activated manifest can
          // declare a settleable document, and a guard that covered only the boot manifest would
          // leave exactly the tenant-authored one unguarded — which is the aperture class this
          // repository keeps finding. Whether it is *built* for a given entity is decided per
          // manifest inside `defaultWriteGuards`, so a tenant whose design declares no `Invoice`
          // or `Bill` simply gets no guard rather than a guard over an entity it does not have.
          allowUncoveredSettlement: options.allowUncoveredSettlement,
          // A deployment's maker-checker rule, so a tenant's own manifest gets it on its own
          // approve-class transitions — the rule reads transition names, not the boot pack.
          segregationOfDuties: options.segregationOfDuties,
          // The same recorder, so a tenant serving its own manifest has its writes recorded too.
          ...(entityAudit !== null ? { entityAudit } : {}),
          // The same export, answered from the tenant's own manifest and store, which is the only
          // place that tenant's identifiers are declared.
          ...(subjectAccess !== undefined ? { subjectAccess } : {}),
          // The same scan, read through the tenant's own manifest grants (ADR-0499).
          ...(unusualEntries !== undefined ? { unusualEntries } : {}),
          // The same import routes, checked against the tenant's own manifest (ADR-0497).
          ...(recordImport !== undefined ? { recordImport } : {}),
          ...(billExtraction !== undefined ? { billExtraction } : {}),
          // The same service on a tenant's own gateway (ADR-0487): the storage is the deployment's,
          // and the grants that authorise a file are the tenant manifest's, compiled into this server.
          ...(fileService !== null ? { files: fileService } : {}),
          // One policy layer for every gateway: a policy key is a deployment declaration and an
          // attribute is a fact about a membership in the tenant being served, so neither varies
          // with whose manifest is compiled. The per-tenant manifest's own obligations are checked
          // against `answerableKeys` by `buildOperateHttpServer`.
          ...(abac !== undefined ? { abac } : {}),
          // The per-tenant gateway gets it too, for the reason ADR-0340 put the obligation check in
          // `buildOperateHttpServer`: a tenant serving its own activated manifest serves the same
          // tenant's users, so a revoked membership must stop working there as well.
          ...(sessionRevocation !== undefined ? { sessionRevocation } : {}),
          ...(sessionStanding !== undefined ? { sessionStanding } : {}),
          ...(foreignTokenScopes !== undefined ? { foreignTokenScopes } : {}),
          // And the signing keys: a key id *names its tenant*, so the lookup resolves
          // `ctx.tenantId` from the credential exactly as an api key does. This said a signed request
          // "is routed to a tenant's own gateway", and it is not: `resolveRequestTenant` reads an api
          // key and a verified Bearer and neither the signature header nor the forwarded
          // certificate, so a signed or certificate-authenticated request is served by the
          // deployment's gateway under the deployment's manifest even for a tenant with one of their
          // own — this item's defect on two more credential forms, latent while no compose passes
          // `--hmac-key` or `--mtls-client`. Passed anyway, so routing them later needs no second
          // edit here; the shape ADR-0392's addendum found live at this call site.
          // The trust declaration is a property of the **deployment's network position**, not of a
          // tenant, so a per-tenant gateway gets the same answer the boot one does: the hop in front
          // of this process is the same hop whichever tenant's manifest is being served. Required at
          // both ends, so this is a compile error if dropped rather than the silent revert the two
          // comments below record happening twice at this very literal.
          edgeTrust: options.trustedEdgeClientCert ? "trusted" : "untrusted",
          // And the enrolled certificates, for the signing keys' reason and with the same caveat:
          // an `--mtls-client` spec names its tenant, and nothing routes on it yet.
          ...(mtlsClients.kind === "configured"
            ? { mtlsClients: { lookup: mtlsClients.lookup, clients: mtlsClientSpecs } }
            : {}),
          ...(requestSigning.kind === "configured"
            ? { requestSigning: { lookup: requestSigning.lookup, keys: hmacKeySpecs } }
            : {}),
          // Dropped here until review found it, and the drop was the exact shape the field was
          // designed against: `compileOperateServer` registers `/v1/meta/openapi` unconditionally,
          // so a tenant **does** get the route, and without this the document it serves declared
          // none of the five paths mounted ahead of route matching — including the login, the first
          // route any client calls. Safe in direction (the generic `surface_outside_registry` gap
          // still fires, which is what that field's "the drop cannot lie" argument bought) and a
          // real capability loss on the one serving path where coverage is weakest.
          //
          // `per_tenant_surface` gets its producer here, which is the whole reason it is declared
          // on this call site rather than the boot one: it was a modelled value with **no**
          // producer anywhere in the workspace — one occurrence, its own enum member — which is
          // this repository's most-found class, committed in the increment that named it.
          openApiCoverage: () => [
            ...coverageFromMountedSurfaces(mountedOutOfRegistry),
            {
              kind: "per_tenant_surface" as const,
              reach: "ordering" as const,
              detail:
                `This document describes tenant ${tenantId}'s own activated manifest, compiled by ` +
                `its own gateway. The paths listed as outside every registry are the ` +
                `**deployment's** and are served by the default server for every tenant; the ` +
                `entity surface below is this tenant's alone and will differ from another ` +
                `tenant's at the same URLs.`,
            },
          ],
          apiKeys,
          allocator,
          settingsStore,
          // The same resolver, because a person's own name is a fact about them rather than about
          // whose manifest is being compiled — and a tenant serving its own activated manifest
          // serves that same tenant's users, so a console on that path needs the identity exactly
          // as the boot one does.
          ...(userIdentity !== undefined ? { userIdentity } : {}),
          // The same directory: a sign-in's membership is asked of the tenant being written.
          ...(payrollSignIns !== undefined ? { payrollSignIns } : {}),
          // The deployment's grant, not the tenant's: `/v1/admin/settings` is mounted on a
          // per-tenant gateway too (`settingsStore` is passed one line up), so without this a
          // tenant serving its own activated manifest was governed by the hardcoded `erp_admin`
          // even where that manifest declares no such role. Which roles administer a tenant's
          // settings is a property of the deployment, so every gateway gets the same answer.
          adminRoles: options.adminRoles,
          ...(jwt !== null ? { jwt } : {}),
          ...(extraRoutes !== undefined ? { extraRoutes } : {}),
          ...(entitlementResolver !== undefined ? { entitlementResolver } : {}),
          // The same Stripe client and subscription store as the boot gateway: the handler resolves
          // the customer from `ctx.tenantId`, so one wiring serves every tenant's own gateway.
          ...(billingPortal !== undefined ? { billingPortal } : {}),
          ...(regionGuard !== undefined ? { regionGuard } : {}),
          ...(additionalWriteEffects.length > 0 ? { additionalWriteEffects } : {}),
          ...(einvoicing !== null
            ? { additionalWriteGuards: [einvoicing.guard], einvoicing: einvoicing.routes }
            : {}), // E-invoicing
          ...(teamChat !== undefined ? { teamChat } : {}), // Team chat (ADR-0566)
          ...(reportBuilder !== undefined ? { reportBuilder } : {}), // Report builder (ADR-0578)
          ...(options.recordSearch ? { recordSearch: recordSearchWiring } : {}), // Record search (ADR-0642)
          ...(jobInvoker !== undefined ? { jobInvoker } : {}),
          ...(jobInvoker !== undefined && options.jobInvokeRoles.length > 0
            ? { jobInvokeRoles: options.jobInvokeRoles }
            : {}),
          ...(jobInvoker !== undefined && invokeActionRoles.size > 0
            ? { jobInvokeActionRoles: invokeActionRoles }
            : {}),
          ...(onExecution !== undefined ? { onExecution } : {}),
          // A tenant serving their own manifest is still that tenant, so the gate travels with the
          // per-tenant gateway too — one directory instance, so the cache is shared rather than
          // re-read per compiled tenant.
          ...(tenantStatusGate !== undefined ? { tenantStatusGate } : {}),
          ...(agentDirectory !== undefined ? { agents: agentDirectory } : {}),
          ...(agentProposals !== undefined ? { agentProposals } : {}),
          // The deployment's replay guard and rate-limit window, which this literal did not pass —
          // so a tenant serving its own activated manifest fell back to the per-process
          // `InMemoryIdempotencyStore` and `InMemoryRateLimitChecker` that `buildOperateGateway`
          // installs when either is absent. Both are **per-request**, which is what makes the
          // omission a divergence rather than a deployment-singleton staying put: the idempotency
          // one restores ADR-0336's exact defect (a `Map` in one process, so a retried `POST`
          // landing on another replica or after a restart executes twice) on a deployment that
          // declared `--idempotency-store pg`, and it is live on the shipped compose, which passes
          // that flag and `--ai-design` — and `--ai-design` implies `--per-tenant-manifests`.
          //
          // One instance shared across tenants rather than one per compiled gateway, which is the
          // same answer the boot site gives and is right for both: `PostgresIdempotencyStore`
          // scopes every statement by tenant and `PostgresRateLimitChecker` keys its window by
          // policy, principal and route, so the records never merge. A per-gateway instance would
          // have been the in-memory behaviour with a database attached.
          ...(idempotencyStore !== undefined ? { idempotencyStore } : {}),
          ...(rateLimitChecker !== undefined ? { rateLimitChecker } : {}),
          // The two reporting surveys, which were boot-only — so ADR-0339's write-open/read-closed
          // asymmetry and ADR-0357's cursor disclosure were measured for the boot pack and for
          // nothing a tenant ever authored, which is exactly the input the Architect produces.
          // Supplied HERE and not at the boot literal: `serve()` surveys the boot manifest itself
          // before this function is reached (its refusal has to fire before anything mounts), so
          // passing it there would survey the same manifest twice and report it once.
          onSurvey: (report): void => {
            // Every boot survey, over the tenant's compiled manifest and read against the
            // deployment's facts — one producer per sentence, every line prefixed, silent when clean.
            const reading = formatTenantManifestSurvey(
              tenantId,
              surveyTenantManifest(served, report, {
                deploymentManifest: manifest,
                storeKind: options.store,
                servedFrom: servedFromOf(servingKind),
                segregationOfDuties: {
                  enabled: options.segregationOfDuties,
                  removalsRead: entityAudit !== null,
                },
                phi: {
                  keyConfigured: columnKey !== undefined,
                  allowPlaintextPhi: options.allowPlaintextPhi,
                },
                allowDanglingReferences: options.allowDanglingReferences,
                documentUniqueIndexes,
                // Judged against what the company is served without its design — its pack, else
                // the deployment's manifest — so only what the design contributes is reported.
                designJobs: designJobReportFor(
                  served,
                  (serving.pack === null
                    ? undefined
                    : industryPackCatalog?.packs.get(serving.pack.alias)?.manifest) ?? manifest,
                  serving.pack?.status === "lapsed",
                ),
              }),
            );
            for (const line of reading.lines) {
              if (reading.level === "warn") console.warn(line);
              else console.info(line);
            }
            // The tenant's own manifest, which is what this gateway's effects gate on — the boot
            // line answered for the deployment's. Silent unless it has a TaxReturn and cannot post.
            const remittance = formatTenantTaxRemittanceWiring(tenantId, served);
            if (remittance !== null) console.warn(remittance);
            // Likewise the payment-allocation check: silent unless the tenant's own manifest makes
            // every payment naming an invoice a refusal (ADR-0468).
            const allocation = formatTenantPaymentAllocationCheck(tenantId, served);
            if (allocation !== null) console.warn(allocation);
          },
          defaultScheme: options.defaultScheme,
        }).httpServer;
      },
      onInvalidManifest: (tenantId, issues) =>
        console.error(
          `[ai-design] tenant ${tenantId} stored manifest invalid: ${issues.slice(0, 3).join("; ")}`,
        ),
      // A second callback and not a second message through the first, because the first one's
      // sentence is **false** here: a build refusal means the manifest passed both
      // `ManifestSchema.safeParse` and `tryValidateManifest`, so "stored manifest invalid" names
      // the wrong thing and its implied remedy — edit the manifest — is the wrong remedy. What
      // needs configuring is the deployment. "A remedy that cannot work is worse than none."
      //
      // `[tenant-gateway]` rather than `[ai-design]`: an operator hunting a per-tenant serving
      // problem greps the subsystem, and the sibling 95 lines up already logs `[tenant-schema]`.
      // The detail is log-only — the 503 names the tenant and the refusal kind and nothing else,
      // because these messages enumerate entities, fields and policy keys.
      // "manifest is valid" was unconditional and is **false for a source throw**, which is the
      // refusal kind this increment added: the read did not happen, so nothing about the manifest
      // was established — and asserting it sends an operator to inspect a design when the fault is
      // a grant on `meta.operate_tenant_manifests`. Live, the old text read "tenant … manifest is
      // valid and its gateway could not be built (unknown): permission denied for table
      // operate_tenant_manifests", which contradicts itself in one sentence. Keyed on the kind
      // rather than reworded for all of them, because for the five that parse the manifest first
      // the clause is true and load-bearing: it is what tells an operator not to look there.
      onBuildRefused: (tenantId, kind, detail) =>
        console.error(
          `[tenant-gateway] tenant ${tenantId} ` +
            (kind === "unknown"
              ? `could not be served and nothing about their manifest was established`
              : `manifest is valid and its gateway could not be built`) +
            ` (${kind}); their requests get 503 until this is resolved: ${detail}`,
        ),
    });
    // Cross-replica invalidation: activation on replica A is invisible to B/C until their TTL
    // expires. One aggregate per interval, independent of tenant count, detects changed
    // activation watermarks — and tenants whose active manifest was archived — and drops just
    // those cache entries. Since ADR-0409 that aggregate claims a platform grant
    // transaction-locally, so an interval is four statements and one held pooled client rather
    // than a single `query`; the tenant-count independence is unchanged.
    if (options.manifestRefreshMs !== null && conn !== undefined) {
      manifestPoller = new ManifestActivationPoller({
        // An industry-pack assignment changes what a company is served as surely as an activation,
        // so the poller reads both (ADR-0523).
        source:
          industryPackStore === null
            ? new PostgresActivationWatermarkSource(conn, schemaOpt)
            : combinedWatermarkSource([
                {
                  label: "manifest",
                  source: new PostgresActivationWatermarkSource(conn, schemaOpt),
                },
                {
                  label: "pack",
                  source: { activationWatermarks: () => industryPackStore.watermarks() },
                },
              ]),
        cache: gatewayCache,
        intervalMs: options.manifestRefreshMs,
        onInvalidated: (tenantId) => {
          // Forget the schema too, not just the compiled gateway. A *changed* manifest has a
          // different hash and would re-apply regardless; what this catches is the re-activation of
          // an *unchanged* one, which is exactly what happens after an operator runs the SQL a
          // refused application reported. Without it that tenant stays on whatever the refusal left
          // them — the last applied manifest, the fallback store or a 503 — until the refusal memo
          // expires, having already done the thing that fixes it.
          //
          // `forgetApplication` and not `forget`: a re-activation is a reason to re-apply, not
          // evidence the schema is gone, so the last applied store keeps serving until the new
          // application succeeds. `forget` also drops that store, which is right only for an erasure.
          tenantStoreRegistry?.forgetApplication(tenantId);
          tenantJobs?.invalidate(tenantId);
          console.info(
            `[manifest-refresh] tenant ${tenantId} activated elsewhere; cache invalidated`,
          );
        },
        onError: (err) => console.error("[manifest-refresh] poll error", err),
      });
    }
    dispatchTarget = {
      dispatch: buildPerTenantDispatch({
        defaultDispatch: (raw, body) => httpServer.dispatch(raw, body),
        cache: gatewayCache,
        apiKeys,
        // The same `JwtVerifyConfig` every gateway authenticates with, so a browser session — which
        // carries its tenant only in the token's claim — reaches its tenant's own gateway. Without
        // it every JWT without an `x-tenant-id` header was served the deployment's manifest.
        verifyBearer: jwt !== null ? bearerTenantVerifier(jwt) : null,
        // Before the Bearer is verified, and the request marked so the server it reaches does not
        // count it again (ADR-0473, closing ADR-0449 Q6).
        ...(preAuthLimiter !== undefined ? { preAuthLimiter } : {}),
      }),
    };
  }
  // The bounce webhook wraps the dispatch target rather than registering as a gateway route, because
  // the HMAC covers the raw bytes and a gateway `Handler` only ever sees a parsed body — re-serializing
  // it is not byte-identical, and a Twilio status callback is form-encoded and would not survive a JSON
  // round-trip at all. Wrapping here rather than in the node listener keeps the route available to the
  // Fetch/Workers adapter, which goes through the same target.
  if (options.bounceWebhook && conn !== undefined) {
    const secrets = buildBounceSecretResolverFromEnv();
    if (secrets.resolver === null) {
      console.warn(`[bounce-webhook] ${secrets.skipped ?? "not configured"}`);
    } else {
      const resolver = secrets.resolver;
      const suppressions = new PostgresSuppressionStore(conn, schemaOpt);
      // The consecutive-fax counter (ADR-0332). Constructed only when asked for, because a run is
      // a durable row per (tenant, number) and a deployment that does not want the count should not
      // be accumulating one.
      const faxObservations = options.bounceFaxObservations
        ? new PostgresFaxObservationStore(conn, schemaOpt)
        : null;
      if (options.bounceFaxObservations) {
        console.info(
          "[bounce-webhook] counting consecutive fax verdicts" +
            (options.bounceFaxSuppressAfter === null
              ? " (counting only — no --bounce-fax-suppress-after, so nothing will be suppressed)"
              : `, suppressing after ${options.bounceFaxSuppressAfter.toString()}`),
        );
        if (process.env["TWILIO_VOICE_MACHINE_DETECTION"] === undefined) {
          // A warning rather than a refusal: the counter is harmless while inert, and machine
          // detection can be enabled at Twilio without restarting this process. But said out loud,
          // because without it Twilio never reports `AnsweredBy` and no run can ever start — a
          // threshold configured and structurally unreachable.
          console.warn(
            "[bounce-webhook] --bounce-fax-observations is on but TWILIO_VOICE_MACHINE_DETECTION" +
              " is unset, so Twilio will never report AnsweredBy and no fax verdict can arrive",
          );
        }
      }
      const intercept = buildBounceWebhookInterceptor({
        store: suppressions,
        secretForTenant: resolver,
        ...(options.bounceTransientHours !== null
          ? { transientSuppressionHours: options.bounceTransientHours }
          : {}),
        ...(faxObservations !== null ? { faxObservations } : {}),
        ...(options.bounceFaxSuppressAfter !== null
          ? { faxSuppressAfter: options.bounceFaxSuppressAfter }
          : {}),
        ...(options.bounceFaxWindowHours !== null
          ? { faxObservationWindowHours: options.bounceFaxWindowHours }
          : {}),
        // No address and no CallSid: a voice suppression names a real person's telephone number.
        // The run length is what an operator acts on, and it is the thing nothing recorded before.
        onObserved: (info) =>
          console.info(
            `[bounce-webhook] tenant=${info.tenantId} ${info.signal} ${info.disposition}` +
              ` run=${info.consecutiveCount.toString()} suppressed=${String(info.suppressionPlanned)}`,
          ),
        onRecorded: (info) =>
          console.info(
            `[bounce-webhook] tenant=${info.tenantId} source=${info.source}` +
              ` channel=${info.channel} inserted=${info.inserted.toString()}` +
              ` duplicates=${info.duplicates.toString()}`,
          ),
        // The address never reaches the log: a suppression names a real person's mailbox, and the
        // refusal code is what an operator needs anyway.
        onRefusal: (info) =>
          console.warn(
            `[bounce-webhook] refused status=${info.status.toString()} reason=${info.reason}` +
              ` source=${info.source ?? "?"}`,
          ),
        onError: (err, target) =>
          console.error(`[bounce-webhook] store failure for tenant ${target.tenantId}`, err),
      });
      mountedOutOfRegistry.add("bounce_webhook");
      const inner = dispatchTarget;
      dispatchTarget = {
        dispatch: async (raw, body): Promise<RawHttpResponse> =>
          (await intercept(raw, body)) ?? (await inner.dispatch(raw, body)),
      };
      // The source list is derived rather than written out, because this line was already wrong
      // once: ADR-0329 added `twilio_voice` and the boot log kept announcing two sources while the
      // route served three. `BOUNCE_WEBHOOK_SOURCES` is what `SOURCE_SET` is built from, so the two
      // cannot disagree again.
      console.info(
        `[bounce-webhook] serving ${BOUNCE_WEBHOOK_PATH_PREFIX}/{tenantId}/` +
          `{${BOUNCE_WEBHOOK_SOURCES.join("|")}}`,
      );
    }
  }

  // `/health` and `/readyz`, wrapped **outermost** and in front of the gateway. A probe carries no
  // credential — a compose healthcheck is a `curl` in the container and a load balancer's check is a
  // bare GET — so a gateway route would be 401'd by the auth stage; the bounce webhook wraps here
  // for the mirror-image reason (the gateway never sees the raw body).
  //
  // Why it matters on this binary in particular: every refusal above this line exits the process,
  // and with no probe declared Docker reports the container `started` the moment it is spawned and
  // Caddy is pointed at it regardless — so a considered boot refusal became a public 502 with
  // nothing in the stack holding the opinion that anything was wrong.
  //
  // The readiness check list is **required and may be empty**, and `--store memory` is the honest
  // empty case: its records are in the heap, so there is no dependency whose absence would stop it
  // serving. `[]` is an assertion rather than a silence (ADR-0331), which is why `checks` is not
  // optional — a forgotten optional list would make every probe answer 200 for a process whose
  // database is gone.
  // ADR-0358. `POST /v1/auth/token`, in front of the gateway for the same reason the bounce
  // webhook and the health probes are: `authenticate` runs before `match_route`, so every gateway
  // route is behind a credential and a login carries none -- and a browser holding a stale session
  // token that hit the login route to re-authenticate would be 401'd before the handler ran.
  //
  // Wrapped *before* the health block so the probes end up outermost. Order matters only in that
  // an unauthenticated probe must not be able to reach anything slower than itself; both return
  // null for a path that is not theirs, so neither can shadow the other.
  // `conn !== undefined` is kept beside the store check and is not redundant: it is what narrows
  // `conn` for the `PostgresUserStore` below, and `credentialStore !== null` implies it only to a
  // reader and not to the compiler.
  if (credentialAuth?.ok === true && conn !== undefined && credentialStore !== null) {
    const material = credentialAuth.material;
    // The membership read is `PostgresUserStore.membershipFor`, which already carries the
    // `withTenantContext` and the strict `scopeFilter` that table's single `ALL`-scope policy
    // requires. A second spelling of a scoped read is how two of them drift.
    const userStore = new PostgresUserStore(conn, schemaOpt);
    // The one result hoisted above the credential routes, which enforce the same lock.
    const lockout = loginLockout;
    const ttl = options.sessionTokenTtl ?? DEFAULT_SESSION_TOKEN_SECONDS;
    // The whole row's role list since ADR-0369, where this returned `primaryRole` alone and
    // was the producer half of the two truncations that made `secondary_roles` reach no
    // authorization decision. `MembershipRecord.secondaryRoles` has carried the column since
    // ADR-0335 and `rowToMembership` has mapped it; nothing read it here.
    // Named, because single sign-on (ADR-0490) resolves a session's roles through this same reader.
    const roleForMembership: MembershipRoleResolver = async (tenantId, userId) => {
      const membership = await userStore.membershipFor(tenantId, userId);
      if (membership === null || membership.status !== "active") return null;
      return {
        primaryRole: membership.primaryRole,
        secondaryRoles: membership.secondaryRoles,
      };
    };
    // Named for the same reason: a single sign-on is exchanged for exactly this token, through this
    // mint, so a second spelling of the issuer, audience, lifetime or key could not drift from it.
    const mintLoginSession = (outcome: Extract<LoginOutcome, { ok: true }>): MintedToken =>
      mintSessionToken({
        issuer: options.jwtIssuer ?? "",
        audience: options.jwtAudience ?? "",
        userId: outcome.userId,
        tenantId: outcome.tenantId,
        roles: outcome.roles,
        sessionEpoch: outcome.sessionEpoch,
        now: new Date(),
        lifetimeSeconds: ttl,
        kid: material.kid,
        signingSeedBase64: material.signingSeedBase64,
        publicKeyBase64: material.publicKeyBase64,
      });
    const login = buildAuthTokenInterceptor({
      verify: (request) =>
        verifyLogin({
          request,
          store: credentialStore,
          pepper: material.pepper,
          roleFor: roleForMembership,
          lockout,
          now: new Date(),
          // `blocksReads` called, not restated: one vocabulary of five tenant states
          // (ADR-0334), and a login into a tenant whose data cannot be read is not a login.
          // A status this build does not know answers **true** — the column's CHECK can be wider
          // than the contract on a database the catalog has not caught up with, and an unknown
          // state must not admit a session.
          tenantBlocksAccess: loginTenantBlocksAccess,
        }),
      mint: mintLoginSession,
      onSuccess: async (userId, rehash) => {
        await credentialStore.recordSuccess(userId);
        if (rehash !== null) {
          // Ordered after the success record and in its own statement, because an upgrade that
          // failed must not cost the user their login or their counter reset. A hash left at the
          // old parameters is the state we were already in. `rehashCredential` and not
          // `setCredential`: the same password re-hashed is not a password change, so it must not
          // end the session this very login is minting, and it lands only if the hash is still the
          // one this login verified.
          const landed = await credentialStore.rehashCredential(userId, rehash.from, rehash.to);
          console.info(
            landed
              ? `[auth] user ${userId} credential re-hashed at current scrypt parameters and pepper`
              : `[auth] user ${userId} credential not re-hashed: it changed after this login read it`,
          );
        }
      },
      admission: loginAdmission,
      // `--credential-login` is refused without a Postgres store, so the emitter is always here;
      // `null` stays expressible because the field states the claim rather than defaulting it.
      audit: auditEmitter !== null ? buildLoginAuditRecorder(auditEmitter) : null,
      onShed: buildShedReporter(loginAdmission, (line) => console.warn(line), 10_000),
      // Neither the password nor the minted token may reach a log line. The refusal reason is what
      // separates a misconfigured deployment from a wrong password, and it is the only thing an
      // operator can act on -- the caller gets one body for all ten.
      onRefusal: (info) => console.info(`[auth] login refused ${info.refusal}: ${info.detail}`),
      onError: (err) => console.error("[auth] login store failure", err),
    });
    mountedOutOfRegistry.add("credential_login");
    const inner = dispatchTarget;
    dispatchTarget = {
      dispatch: async (raw, body): Promise<RawHttpResponse> => {
        // The login sits in front of the gateway, so the bound `OperateHttpServer.dispatch` applies
        // never sees it — and it is the one route that verifies a password, which is the work a
        // pre-authentication bound exists to cap. Checked only for this path: every other request
        // falls through to the dispatch that counts it, so none is counted twice.
        if (preAuthLimiter !== undefined && isAuthTokenPath(raw.url)) {
          const decision = preAuthLimiter.check(raw);
          // Marked, so a login that declines the request and falls through does not spend a second
          // decision in the dispatch behind it (ADR-0473).
          markPreAuthCounted(raw);
          if (!decision.allowed) return preAuthLimitedResponse(decision.retryAfterSeconds);
        }
        return (await login(raw, body)) ?? (await inner.dispatch(raw, body));
      },
    };
    console.info(
      `[auth] serving ${AUTH_TOKEN_PATH} (session ttl ${ttl.toString()}s, lockout after` +
        ` ${lockout.attempts.toString()} failures for ${lockout.seconds.toString()}s, each attempt` +
        ` counted before it is verified; at most ${loginAdmission.policy.concurrency.toString()}` +
        ` password verifications at once with ${loginAdmission.policy.queue.toString()} queued and` +
        ` ${loginAdmission.policy.perAccount.toString()} per account, the rest shed with` +
        " Retry-After -- sized from UV_THREADPOOL_SIZE, leaving one thread for fs and dns)",
    );
    /*
     * One arm, not two.
     *
     * The first draft was a ternary with an `OFF — needs a Postgres store` branch, and that branch
     * **cannot fire**: `--credential-login` is refused at parse under `--store memory` (*"the
     * credential lives in meta.users and there is no such table"*), so reaching this line implies a
     * connection, which implies the directory, which implies the gate. A check that cannot fire
     * reads as coverage it does not provide — ADR-0361's reason for deleting `validateReports`'
     * unreachable duplicate — and it was caught by booting the arm it claimed to describe.
     *
     * The figure is on the line because the figure *is* the guarantee, and it is the one an operator
     * would otherwise assume wrong: the window is the directory's value TTL, not the session TTL
     * printed immediately above, and the two differ by two orders of magnitude.
     */
    console.info(
      `[auth] session revocation: on — a session's membership is re-read every` +
        ` ${(DEFAULT_ABAC_TTL_MS / 1000).toString()}s, so revoking one (or suspending the user)` +
        ` stops it within that, not at the next login ${ttl.toString()}s away`,
    );
    // OpenID Connect sign-in (ADR-0490), mounted inside the login's block because it is exchanged
    // for the login's own token: the same mint, the same membership reader, the same user store.
    if (oidcLogin?.ok === true && oidcIssuers !== null) {
      const oidcProviders = new PostgresOidcProviderStore(conn, schemaOpt);
      const userRecord = (
        r: {
          readonly userId: string;
          readonly status: string;
          readonly sessionEpoch: number;
        } | null,
      ) =>
        r === null ? null : { userId: r.userId, status: r.status, sessionEpoch: r.sessionEpoch };
      const sso = buildOidcLoginInterceptor({
        secret: oidcLogin.secret,
        redirectUri: oidcLogin.redirectUri,
        resolveTenant: (ref) => credentialStore.resolveTenant(ref),
        // The password login's predicate itself, so the two sign-in routes cannot come to admit
        // different tenant states (a suspended tenant is read-only, so both admit it).
        tenantBlocksAccess: loginTenantBlocksAccess,
        providers: oidcProviders,
        issuers: oidcIssuers,
        findUserByEmail: async (email) => userRecord(await credentialStore.findByEmail(email)),
        findUserById: async (userId) => userRecord(await credentialStore.findById(userId)),
        roleFor: roleForMembership,
        platformAuthorityRoles: platformAuthorityRoles(options),
        mint: mintLoginSession,
        onSuccess: (userId) => credentialStore.recordFederatedLogin(userId),
        audit: auditEmitter !== null ? buildOidcLoginAuditRecorder(auditEmitter) : null,
        clock: () => new Date(),
        clockSkewSeconds: 60,
        maxIssuedAgeSeconds: 600,
        maxConcurrentExchanges: 16,
        onRefusal: (info) =>
          console.info(`[auth] single sign-on refused ${info.refusal}: ${info.detail}`),
        onError: (err) => console.error("[auth] single sign-on failure", err),
      });
      mountedOutOfRegistry.add("oidc_start");
      mountedOutOfRegistry.add("oidc_callback");
      const inner = dispatchTarget;
      dispatchTarget = {
        dispatch: async (raw, body): Promise<RawHttpResponse> => {
          // Both paths are unauthenticated and the callback costs a round trip to the provider, so
          // both are counted by the pre-authentication bound the login uses — once, and marked.
          if (preAuthLimiter !== undefined && isOidcPath(raw.url)) {
            const decision = preAuthLimiter.check(raw);
            markPreAuthCounted(raw);
            if (!decision.allowed) return preAuthLimitedResponse(decision.retryAfterSeconds);
          }
          return (await sso(raw, body)) ?? (await inner.dispatch(raw, body));
        },
      };
      console.info(`[auth] ${formatOidcLogin(oidcLogin, options.oidcAdminRoles)}`);
      console.info(
        `[auth] single sign-on callback ${OIDC_CALLBACK_PATH}: at most 16 code exchanges at once,` +
          " ID tokens accepted within 60s of clock skew and 600s of issue",
      );
    }
    // SAML sign-in (ADR-0576), inside the login's block for OIDC's reason: the same mint, the same
    // membership reader, the same user store.
    if (samlSp?.ok === true) {
      const samlUser = (
        r: {
          readonly userId: string;
          readonly status: string;
          readonly sessionEpoch: number;
        } | null,
      ) =>
        r === null ? null : { userId: r.userId, status: r.status, sessionEpoch: r.sessionEpoch };
      const saml = buildSamlLoginInterceptor({
        sp: samlSp.sp,
        resolveTenant: (ref) => credentialStore.resolveTenant(ref),
        tenantBlocksAccess: loginTenantBlocksAccess,
        providers: new PostgresSamlProviderStore(conn, schemaOpt),
        keySealing: samlKeySecret,
        endSessions: async (userId): Promise<boolean> => {
          const epoch = await credentialStore.endSessions(userId);
          sessionStandingDirectory?.forget(userId);
          return epoch !== null;
        },
        findUserByEmail: async (email) => samlUser(await credentialStore.findByEmail(email)),
        findUserById: async (userId) => samlUser(await credentialStore.findById(userId)),
        roleFor: roleForMembership,
        platformAuthorityRoles: platformAuthorityRoles(options),
        mint: mintLoginSession,
        onSuccess: (userId) => credentialStore.recordFederatedLogin(userId),
        audit: auditEmitter !== null ? buildSamlLoginAuditRecorder(auditEmitter) : null,
        clock: () => new Date(),
        clockSkewSeconds: 60,
        maxAssertionAgeSeconds: 600,
        // The detail can quote the posted document (an Issuer, an Audience), so it is logged as a JSON
        // string: a newline in it cannot forge a second log line.
        onRefusal: (info) =>
          console.info(
            `[auth] saml sign-in refused ${info.refusal}: ${JSON.stringify(info.detail)}`,
          ),
        onLogoutRefusal: (info) =>
          console.info(
            `[auth] saml logout message refused ${info.refusal}: ${JSON.stringify(info.detail)}`,
          ),
        onError: (err) => console.error("[auth] saml sign-in failure", err),
      });
      mountedOutOfRegistry.add("saml_start");
      mountedOutOfRegistry.add("saml_acs");
      mountedOutOfRegistry.add("saml_metadata");
      mountedOutOfRegistry.add("saml_slo");
      const inner = dispatchTarget;
      dispatchTarget = {
        dispatch: async (raw, body): Promise<RawHttpResponse> => {
          // All four are unauthenticated and start writes a row, so all are counted by the
          // pre-authentication bound the login uses — once, and marked.
          if (preAuthLimiter !== undefined && isSamlPath(raw.url)) {
            const decision = preAuthLimiter.check(raw);
            markPreAuthCounted(raw);
            if (!decision.allowed) return preAuthLimitedResponse(decision.retryAfterSeconds);
          }
          return (await saml(raw, body)) ?? (await inner.dispatch(raw, body));
        },
      };
      console.info(
        `[auth] ${formatSamlLogin(samlSp.sp, options.samlAdminRoles, samlKeySealing ?? { kind: "absent" })}`,
      );
      console.info(
        `[auth] saml ${SAML_ACS_PATH}: each response answers one recorded request once, assertions` +
          " accepted within 60s of clock skew and 600s of issue",
      );
    }
  }
  // The public intake, in front of the gateway for the login's reason (ADR-0464). Its POST is
  // bounded by the same per-client pre-authentication limiter the login uses, checked only for its
  // own path so no other request is counted twice; the handler adds a process-wide ceiling.
  if (accessRequestIntake !== null) {
    const intake = accessRequestIntake;
    mountedOutOfRegistry.add("access_request_terms");
    mountedOutOfRegistry.add("access_request_intake");
    const inner = dispatchTarget;
    dispatchTarget = {
      dispatch: async (raw, body): Promise<RawHttpResponse> => {
        if (
          preAuthLimiter !== undefined &&
          raw.method.toUpperCase() === "POST" &&
          isAccessRequestIntakePath(raw.url)
        ) {
          const decision = preAuthLimiter.check(raw);
          markPreAuthCounted(raw);
          if (!decision.allowed) return preAuthLimitedResponse(decision.retryAfterSeconds);
        }
        return (await intake(raw, body)) ?? (await inner.dispatch(raw, body));
      },
    };
  }
  // SCIM 2.0 provisioning (ADR-0575), in front of the gateway because a provider presents the
  // company's SCIM token as `Authorization: Bearer`, which the gateway's auth stage reads as a JWT.
  // The token names its company, so the interceptor authenticates it itself; a request that fails
  // to authenticate is counted by the per-client pre-authentication limiter the login uses, and a
  // provider that does authenticate is not throttled by it.
  if (scimStore !== undefined && conn !== undefined) {
    const scimTenants = new PostgresTenantStore(conn);
    const scimUsers = new PostgresUserStore(conn, schemaOpt);
    const scim = buildScimInterceptor({
      store: scimStore,
      tenantStatus: async (tenantId) => (await scimTenants.getById(tenantId))?.status ?? null,
      // A status this build does not know blocks both, so an unrecognised state fails closed.
      blocksWrites: (status) =>
        (TENANT_LIFECYCLE_STATES as readonly string[]).includes(status)
          ? blocksWrites(status as TenantLifecycleState)
          : true,
      blocksReads: (status) =>
        (TENANT_LIFECYCLE_STATES as readonly string[]).includes(status)
          ? blocksReads(status as TenantLifecycleState)
          : true,
      rolesFor: scimRolesFor,
      platformAuthorityRoles: platformAuthorityRoles(options),
      otherCompanyMemberships: async (userId, tenantId) =>
        new Set(
          (await scimUsers.membershipsOfUser(userId))
            .filter((m) => m.tenantId !== tenantId)
            .map((m) => m.tenantId),
        ).size,
      // At the company's scope, before the write; the actor is the system, named in the reason as the
      // company's SCIM connection, because no person made the request.
      audit: async (event): Promise<void> => {
        await requireEmitter("--scim").emit(
          auditEntry({
            id: randomUUID(),
            tenantId: event.tenantId,
            occurredAt: new Date().toISOString(),
            operation: event.operation,
            // A group act names the group (ADR-0580); a user act, including a role a group moved, the person.
            entity: event.groupId !== undefined && event.groupId !== null ? "ScimGroup" : "User",
            entityId: event.groupId ?? event.userId,
            actor: auditActor({ kind: "system", userId: null }),
            after: { ...event.after },
            reason: `scim:${event.connectionId}`,
          }),
        );
      },
      onAuthFailure: (raw) => {
        if (preAuthLimiter === undefined) return null;
        const decision = preAuthLimiter.check(raw);
        markPreAuthCounted(raw);
        return decision.allowed ? null : preAuthLimitedResponse(decision.retryAfterSeconds);
      },
      scheme: options.defaultScheme,
      ...(moduleBilling !== null ? { onMembershipActivated: moduleBilling.onCompanyChanged } : {}),
      onUserIdentityChanged: (userId) => {
        userIdentity?.evict(userId);
      },
      onSessionsEnded: (userId) => {
        sessionStandingDirectory?.forget(userId);
      },
      onRefusal: (info) =>
        console.info(
          `[scim] refused ${info.status.toString()}${info.tenantId !== null ? ` for tenant ${info.tenantId}` : ""}: ${info.detail}`,
        ),
      onError: (err) =>
        console.error(`[scim] failure: ${err instanceof Error ? err.message : String(err)}`),
    });
    mountedOutOfRegistry.add("scim");
    console.info(
      `[scim] user provisioning served under /scim/v2 for a company's identity provider; Settings → SCIM is` +
        ` /v1/admin/scim for roles: ${options.scimAdminRoles.join(", ")}. A provisioned person is granted the` +
        " company's chosen role; active:false and DELETE revoke that membership only; groups are stored and" +
        " grant a role only once an administrator maps them to one (ADR-0580)",
    );
    const inner = dispatchTarget;
    dispatchTarget = {
      dispatch: async (raw, body): Promise<RawHttpResponse> =>
        (await scim(raw, body)) ?? (await inner.dispatch(raw, body)),
    };
  }
  // The public careers page (ADR-0564), in front of the gateway for the access-request intake's
  // reason: an applicant carries no credential. A workspace is named by its slug and answers only
  // when its own `recruiting.careersPage` setting publishes it; the application is written by the
  // system writer as the `intake` actor, through the same guards and effects as a console write, so
  // screening runs on it. Its POST shares the login's per-client limiter, checked for its own path.
  let careersIntakeMounted = false;
  if (options.careers && conn !== undefined) {
    const careersConn = conn;
    const careersTenants = new PostgresTenantStore(careersConn);
    const careersFiles = fileService;
    const careersNotices = automationNoticeStore();
    const careersIntake = buildCareersIntake({
      resolveTenant: async (slug) => {
        const tenant = await careersTenants.getBySlug(slug);
        // A deleted workspace's data is gone, so it is no workspace here: a withdrawal for one is
        // answered "received", which is true. Any other non-active state still holds the data and
        // cannot be written, so a genuine withdrawal there is told to try again (ADR-0570).
        if (tenant === null || tenant.status === "deleted") return null;
        return { tenantId: tenant.id, name: tenant.name, active: tenant.status === "active" };
      },
      settings: settingsStore,
      access: async (tenantId, intakeId, operation) => {
        const resolved = await resolveTenantServing(tenantId);
        if (resolved.kind !== "access") return null;
        return resolved.access.forTenant(tenantId, {
          roles: options.jobActorRoles,
          origin: { kind: "intake", operation, intakeId },
          standing: systemWriteStanding,
        });
      },
      cvStorage:
        careersFiles !== null
          ? cvStorageFromFileService(careersFiles, (url, init) => fetch(url, init))
          : null,
      window: new SubmissionWindow(CAREERS_SUBMISSIONS_PER_MINUTE),
      companyWindows: new CompanySubmissionWindows(CAREERS_SUBMISSIONS_PER_MINUTE_PER_COMPANY),
      // A new application through the public page tells the company's recruiters (ADR-0570), through
      // the ordinary ledger and drain; an application a recruiter types into the console tells nobody.
      onApplicationReceived:
        careersNotices === null
          ? null
          : async (event) => {
              const now = new Date().toISOString();
              let queued = 0;
              for (const dispatch of buildApplicationReceivedDispatches(
                event.tenantId,
                event,
                now,
              )) {
                if (await careersNotices.record(dispatch)) queued += 1;
              }
              if (queued > 0) {
                console.info(
                  `[careers] tenant ${event.tenantId}: application ${event.applicationId} → ${queued.toString()} recruiter notice(s) queued`,
                );
              }
            },
      withdrawal:
        withdrawalPepper === null
          ? null
          : {
              verify: (tenantId, candidateId, token) =>
                verifyConsentWithdrawalToken(withdrawalPepper, tenantId, candidateId, token),
            },
      onWithdrawn: (tenantId, outcome) =>
        console.info(
          `[careers] consent withdrawal honoured for tenant ${tenantId}: ${outcome.replaceAll("_", " ")}`,
        ),
      onSubmitted: (tenantId, outcome, applicationId) =>
        console.info(
          `[careers] ${outcome} for tenant ${tenantId}${applicationId !== null ? ` (${applicationId})` : ""}`,
        ),
      onError: (err) =>
        console.error(
          `[careers] intake failure: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
    careersIntakeMounted = true;
    mountedOutOfRegistry.add("careers_listing");
    mountedOutOfRegistry.add("careers_application");
    mountedOutOfRegistry.add("careers_consent_withdrawal");
    console.info(
      `[careers] public careers page served under ${CAREERS_PATH_PREFIX}<slug>; a workspace appears only when its` +
        ` recruiting.careersPage setting is on; CVs ${careersFiles !== null ? "are stored in object storage" : "are not accepted (no --file-routes object storage), applications are taken without a file"}`,
    );
    for (const { level, line } of formatCareersFollowUp({
      noticeStore: careersNotices !== null,
      drained: options.notificationDrainMs !== null,
      inboxRoles: notificationListGrant(
        options.readStateRoles,
        options.aiDesignRoles,
        options.readStateAnyPerson,
      ).roles,
      withdrawalLinks: withdrawalPepper !== null,
      perCompany: CAREERS_SUBMISSIONS_PER_MINUTE_PER_COMPANY,
      ceiling: CAREERS_SUBMISSIONS_PER_MINUTE,
      applicantEmails: applicantEmailsReach,
      consoleUrl: options.consoleUrl !== null,
    })) {
      if (level === "warn") console.warn(line);
      else console.info(line);
    }
    const inner = dispatchTarget;
    dispatchTarget = {
      dispatch: async (raw, body): Promise<RawHttpResponse> => {
        if (
          preAuthLimiter !== undefined &&
          raw.method.toUpperCase() === "POST" &&
          isCareersSubmissionPath(raw.url)
        ) {
          const decision = preAuthLimiter.check(raw);
          markPreAuthCounted(raw);
          if (!decision.allowed) return preAuthLimitedResponse(decision.retryAfterSeconds);
        }
        return (await careersIntake(raw, body)) ?? (await inner.dispatch(raw, body));
      },
    };
  }

  // Bank-feed webhooks (ADR-0616), in front of the gateway: a provider presents its own signature and
  // no credential the gateway knows. Mounted whenever bank feeds are, so a webhook for a provider this
  // deployment has not configured is a named 404 rather than the gateway's 401.
  if (bankFeeds !== null) {
    const leanWebhookSecret = bankFeeds.wiring.lean?.webhookSecret ?? null;
    const leanProvider = bankFeeds.wiring.lean?.provider ?? null;
    const plaidProvider = bankFeeds.wiring.plaid;
    const tinkWebhookSecret = bankFeeds.wiring.tinkWebhookSecret;
    const webhooks = buildBankFeedWebhookInterceptor({
      service: bankFeeds.service,
      secret: bankFeeds.wiring.secret,
      deliveries: bankFeeds.deliveries,
      ...(leanProvider !== null && leanWebhookSecret !== null
        ? {
            lean: {
              webhookSecret: leanWebhookSecret,
              appUserIdOf: (customerId: string) => leanProvider.appUserIdOf(customerId),
            },
          }
        : {}),
      ...(plaidProvider !== null
        ? {
            plaid: {
              verify: (jwt: string | null, body: Uint8Array) =>
                plaidProvider.verifyWebhook(jwt, body),
            },
          }
        : {}),
      ...(tinkWebhookSecret !== null ? { tink: { webhookSecret: tinkWebhookSecret } } : {}),
      onError: (err) =>
        console.error(
          "[bank-feeds] a webhook's sync failed",
          err instanceof Error ? err.name : err,
        ),
    });
    mountedOutOfRegistry.add("bank_feed_webhook");
    const inner = dispatchTarget;
    dispatchTarget = {
      dispatch: async (raw, body): Promise<RawHttpResponse> => {
        if (
          preAuthLimiter !== undefined &&
          raw.method.toUpperCase() === "POST" &&
          raw.url.startsWith(BANK_FEED_WEBHOOK_PREFIX)
        ) {
          const decision = preAuthLimiter.check(raw);
          markPreAuthCounted(raw);
          if (!decision.allowed) return preAuthLimitedResponse(decision.retryAfterSeconds);
        }
        return (await webhooks(raw, body)) ?? (await inner.dispatch(raw, body));
      },
    };
    console.info(
      `[bank-feeds] webhooks: POST ${BANK_FEED_WEBHOOK_PREFIX}{lean,plaid/<token>,tink}, each verified by the provider's own signature; ` +
        "Lean and Tink deliveries remembered 24h so a repeat is dropped, and a Lean event older than 4h refused",
    );
  }

  // RFC 8058 one-click unsubscribe (ADR-0572), in front of the gateway: a mailbox provider POSTs the
  // link an email carried with no account. Mounted wherever a link can be made — a Postgres store
  // and the `--credential-login` pepper the token is sealed under — and whatever else is mounted,
  // because the drain reads the preference it writes either way.
  if (conn !== undefined && withdrawalPepper !== null) {
    const unsubscribe = buildUnsubscribeInterceptor({
      ring: withdrawalPepper,
      store: new PostgresNotificationPreferenceStore(conn, schemaOpt),
      // After the write and best-effort: an opt-out narrows delivery (ADR-0569's clearing rule).
      ...(auditEmitter !== null
        ? {
            audit: async (event): Promise<void> => {
              await auditEmitter.emit(
                auditEntry({
                  id: randomUUID(),
                  tenantId: event.tenantId,
                  occurredAt: event.at,
                  operation: PREFERENCE_SET_OPERATION,
                  entity: "NotificationPreference",
                  entityId: event.userId,
                  actor: auditActor({ userId: event.userId }),
                  after: {
                    category: event.category,
                    channel: event.channel,
                    optedIn: false,
                    source: "user_set",
                    via: "one_click_unsubscribe",
                  },
                }),
              );
            },
          }
        : {}),
      onError: (err) => console.error("[unsubscribe] one-click unsubscribe failed", err),
    });
    mountedOutOfRegistry.add("notification_unsubscribe");
    console.info(
      options.consoleUrl !== null
        ? `[unsubscribe] notice emails carry an RFC 8058 one-click unsubscribe link; POST ${UNSUBSCRIBE_PATH} acts on it`
        : "[unsubscribe] notice emails point List-Unsubscribe at the settings page: one-click links need --console-url",
    );
    const inner = dispatchTarget;
    dispatchTarget = {
      dispatch: async (raw, body): Promise<RawHttpResponse> => {
        if (
          preAuthLimiter !== undefined &&
          raw.method.toUpperCase() === "POST" &&
          isUnsubscribePath(raw.url)
        ) {
          const decision = preAuthLimiter.check(raw);
          markPreAuthCounted(raw);
          if (!decision.allowed) return preAuthLimitedResponse(decision.retryAfterSeconds);
        }
        return (await unsubscribe(raw, body)) ?? (await inner.dispatch(raw, body));
      },
    };
  } else if (conn !== undefined) {
    console.info(
      "[unsubscribe] notice emails point List-Unsubscribe at the settings page: one-click links need the --credential-login pepper",
    );
  }

  {
    const probeHealth = buildHealthInterceptor({
      checks: conn !== undefined ? [buildPostgresReadinessCheck(conn)] : [],
      // Server-side only, which is the whole of why the response body carries a check's declared
      // name and an enumerated outcome and nothing else: a `pg` failure names the host, the database
      // and the role, and this surface is unauthenticated.
      onNotReady: (info) =>
        console.warn(
          `[health] ${info.name} ${info.outcome} after ${info.durationMs.toString()}ms`,
          info.error ?? "",
        ),
    });
    // Two surfaces behind one interceptor, which is why `INTERCEPTOR_KINDS` counts three mounts
    // and five kinds are declared.
    mountedOutOfRegistry.add("liveness");
    mountedOutOfRegistry.add("readiness");
    const inner = dispatchTarget;
    dispatchTarget = {
      dispatch: async (raw, body): Promise<RawHttpResponse> =>
        (await probeHealth(raw, body)) ?? (await inner.dispatch(raw, body)),
    };
    console.info(
      `[health] serving ${HEALTH_PATHS.liveness} (liveness, touches nothing) and ` +
        `${HEALTH_PATHS.readiness} (readiness, ` +
        `${conn !== undefined ? "checks postgres" : "no declared dependency"})`,
    );
  }

  // What this deployment's own API description covers, said either way — including when nothing is
  // withheld, because "we checked and found nothing" cannot be claimed from the absence of a line.
  // Placed here rather than beside the gateway because the mounted set is only complete once every
  // interceptor above has recorded itself, which is the same ordering `openApiCoverage`'s thunk
  // exists for.
  // What becomes of an incident this deployment declares, read off the escalators it built and the
  // live registry — said either way, including when nothing declares one (P1.7).
  console.info(
    formatIncidentLifecycle(
      surveyIncidentLifecycle({
        slo: sloEnforcement,
        integrity: integrityWiring,
        deletion: deletionEscalation,
        routes: gateway.routes.list(),
      }),
    ),
  );
  {
    const surface = servedSurface({
      registered: gateway.routes.list(),
      mounted: mountedOutOfRegistry,
      perTenantManifests: options.perTenantManifests,
    });
    const undescribable = undescribableRegisteredRoutes(surface.registered);
    const describedCount = surface.registered.length - undescribable.length;
    console.info(
      `[openapi] serving ${OPENAPI_PATH} — describing ${describedCount.toString()} of ` +
        `${surface.registered.length.toString()} registered routes; ` +
        `${surface.outOfRegistry.length.toString()} served path(s) sit outside every route ` +
        `registry and are declared as coverage gaps rather than described` +
        `${surface.perTenantManifests === null ? "" : "; per-tenant manifests are served from their own registries, which this document does not enumerate"}`,
    );
    if (undescribable.length > 0) {
      // A refusal rather than a gap: the handler answers 500 and names these, because a route
      // silently absent from `paths` is a document describing a different API (ADR-0337).
      console.error(
        `[openapi] ${undescribable.length.toString()} registered route(s) cannot be rendered as an` +
          ` OpenAPI path, so the document is REFUSED rather than emitted partially: ` +
          undescribable.map((r) => r.operationId).join(", "),
      );
    }
    // `auditOutOfRegistrySurfaces` is deliberately NOT called here. It compares the declaration
    // against the mounting source **as text**, and the source is not shipped: in the built output
    // `import.meta.url` names `dist/node.js`, so a boot-time call would read the compiler's
    // rendering of this file and report drift on a deployment that is correct. It is a test fence,
    // and `served-surface.test.ts` reads the real `node.ts` and `server.ts` from disk for it.
  }

  poller?.start();
  manifestPoller?.start();
  jobScheduler?.start();
  if (definitionReloader !== null && options.workflowDefinitionReloadMs !== null) {
    const reloader = definitionReloader;
    const reloadMs = options.workflowDefinitionReloadMs;
    definitionReloadHandle = setInterval(
      () =>
        void serveTracing.tracing
          .runBackgroundPass(
            "definition_reload",
            () => reloader.reloadOnce(),
            (r) =>
              r !== null && (r.added.length > 0 || r.replaced.length > 0 || r.removed.length > 0),
          )
          .then((r) => {
            // ADR-0632: the timer and activity workers refused at boot for want of a definition are
            // started by the first pass that leaves the map holding one.
            if (r === null) return;
            // ADR-0640: and stopped again when a pass leaves it holding none.
            if (r.size === 0) {
              const stopped = workflowWorkers?.definitionsRemoved() ?? [];
              if (stopped.length > 0)
                console.log(
                  `[workflow-workers] ${stopped.join(" and ")} worker(s) stopped: every definition` +
                    " has been removed; they start again when one is published",
                );
              return;
            }
            const started = workflowWorkers?.definitionsLoaded(r.size) ?? [];
            if (started.length > 0)
              console.log(
                `[workflow-workers] ${started.join(" and ")} worker(s) started: a definition was` +
                  " published after boot",
              );
          }),
      reloadMs,
    );
    definitionReloadHandle.unref();
  }
  workflowWorkers?.start();
  pruneScheduler?.start();
  automationNotices?.start();
  packTenancyRevisit?.start();
  subjectErasureRetentionScheduler?.start(); // Scheduled deletions after an erasure (ADR-0621)
  agentRunScheduler?.start();
  reportScheduleScheduler?.start();
  trackTrace?.scheduler.start(); // Drug track-and-trace (ADR-0543)
  integrations?.scheduler.start(); // Outbound integrations (ADR-0567)
  idempotencyPrune?.start();
  operationalRetention?.start();
  deletionScheduler?.start();
  deliveryScheduler?.start();
  sloEnforcement?.scheduler.start();
  drReadiness?.scheduler.start();
  accessReviews?.scheduler.start();
  certification?.scheduler.start();
  checkpoints?.scheduler.start();
  integrityProof?.scheduler.start();
  auditPolicy?.refresher.start();
  metering?.flushScheduler.start();
  stripeUsageSync?.scheduler.start();
  moduleBilling?.scheduler.start();
  // The public intake's 8 KiB is enforced as the body arrives, not after it: the interceptor sees a
  // body the transport has already buffered whole, so without this an anonymous caller is read up to
  // the deployment-wide cap (10 MiB by default) before being told 400. An operator's own override for
  // the same prefix still wins.
  const routeBodyLimitsBeforeCareers =
    accessRequestIntake !== null &&
    !options.maxRequestBodyRoutes.some((o) => o.prefix === ACCESS_REQUEST_INTAKE_PATH)
      ? [
          ...options.maxRequestBodyRoutes,
          { prefix: ACCESS_REQUEST_INTAKE_PATH, bytes: ACCESS_REQUEST_MAX_BODY_BYTES },
        ]
      : options.maxRequestBodyRoutes;
  // The careers page's cap is its largest application (a 2 MiB CV, base64, beside the form), so an
  // anonymous caller is cut off there rather than at the deployment-wide cap (ADR-0564).
  const routeBodyLimits =
    careersIntakeMounted &&
    !routeBodyLimitsBeforeCareers.some((o) => o.prefix === CAREERS_PATH_PREFIX)
      ? [
          ...routeBodyLimitsBeforeCareers,
          { prefix: CAREERS_PATH_PREFIX, bytes: CAREERS_MAX_BODY_BYTES_WITH_CV },
        ]
      : routeBodyLimitsBeforeCareers;
  const listener = createNodeRequestListener(
    dispatchTarget,
    options.maxRequestBodyBytes,
    routeBodyLimits,
    servingMetrics,
    serveTracing.tracing,
  );
  // The operationIds a metric label or a span name may carry: the boot registry, plus the
  // manifest-derived routes of every industry pack this deployment can sell (ADR-0603). Those are
  // built-in manifests — neither tenant data nor unbounded — served from per-tenant gateways the boot
  // registry never saw, so they read `other` otherwise. A tenant's own design still reads `other`.
  const declaredOperationIds = [
    ...gateway.routes.list().map((r) => r.operationId),
    ...(industryPackCatalog !== null
      ? [
          ...[...industryPackCatalog.packs.values()].flatMap((p) =>
            manifestDerivedOperationIds(p.manifest),
          ),
          ...MANIFEST_REPORT_OPERATION_IDS,
        ]
      : []),
  ];
  serveTracing.tracing.declareOperations(declaredOperationIds);
  // The metrics listener (ADR-0597): labelled only with the boot registry's operationIds, read now
  // that every route is registered. Started before the API listener so a scraper never sees the API
  // up and its metrics absent.
  let metricsListener: RunningMetricsListener | null = null;
  let queueGauges: QueueGaugeScheduler | null = null;
  if (servingMetrics !== null && options.metricsPort !== null) {
    servingMetrics.declareOperations(declaredOperationIds);
    if (conn !== undefined) {
      queueGauges = new QueueGaugeScheduler({
        conn,
        ...(options.schema !== null ? { schema: options.schema } : {}),
        onSnapshot: (snapshot) => servingMetrics.setQueueSnapshot(snapshot),
        onError: (err) => {
          servingMetrics.recordQueueReadError();
          console.warn(
            "[metrics] queue gauge read failed; crossengin_job_runs and crossengin_notification_dispatches" +
              " are withheld until the next read succeeds:",
            err instanceof Error ? err.message : String(err),
          );
        },
      });
    }
    queueGauges?.start();
    metricsListener = await startMetricsListener({
      host: options.metricsHost,
      port: options.metricsPort,
      render: () => servingMetrics.render(),
    });
    const metricsLine = `[metrics] ${formatMetricsListener(metricsListener, servingMetrics.declaredOperationCount)}`;
    if (isLoopbackHost(metricsListener.host)) console.info(metricsLine);
    else console.warn(metricsLine);
    console.info(
      conn !== undefined
        ? "[metrics] job queue and notification backlog gauges read every 60s, per tenant when row security confines this session"
        : "[metrics] no Postgres store: the job queue and notification backlog gauges are unavailable",
    );
  }
  const server = createServer((req, res) => {
    void listener(req as unknown as NodeReqLike, res as unknown as NodeResLike);
  });
  const httpListenerSettings = resolveHttpListenerSettings(options.httpListener);
  applyHttpListenerSettings(server, httpListenerSettings);
  // The release this process is (ADR-0601): stamped into the build from the repository root's
  // package.json, so it needs no git and no package file at run time.
  console.info(`[server] platform version ${OPERATE_SERVER_VERSION} (stamped into this build)`);
  console.info(
    `[http] ${formatHttpListenerSettings(httpListenerSettings)} — tune with --http-* flags`,
  );
  await new Promise<void>((resolve) => server.listen(options.port, resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  return {
    port,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        poller?.stop();
        queueGauges?.stop();
        void metricsListener?.close();
        accessRequestSweeper?.stop();
        manifestPoller?.stop();
        jobScheduler?.stop();
        if (definitionReloadHandle !== null) clearInterval(definitionReloadHandle);
        pruneScheduler?.stop();
        automationNotices?.stop();
        packTenancyRevisit?.stop();
        subjectErasureRetentionScheduler?.stop();
        agentRunScheduler?.stop();
        reportScheduleScheduler?.stop();
        trackTrace?.scheduler.stop(); // Drug track-and-trace (ADR-0543)
        integrations?.scheduler.stop(); // Outbound integrations (ADR-0567)
        bankFeeds?.revocationTimers.stop(); // Bank-feed revocation retries (ADR-0641)
        bankFeedRevocationSweep?.stop(); // ...and their cross-replica sweep (ADR-0652)
        idempotencyPrune?.stop();
        operationalRetention?.stop();
        // The aggregate, once, at the one moment it is actionable. Every swallowed write is already
        // logged individually, but a count is what says whether the guard was working at all —
        // `failed > 0` means that many mutations have no dedup record and a retry of each would
        // re-execute, which is precisely the thing the flag was turned on to prevent. Printed once
        // the listener has drained (below), not here: the requests still running complete their
        // records during the grace, and a count taken first left them out.
        const reportIdempotency = (): void => {
          if (idempotencyStore === undefined) return;
          const report = idempotencyStore.report();
          const released =
            report.releaseFailed > 0
              ? `; ${String(report.releaseFailed)} reservation(s) not given back (answered 409 until their lease lapses)`
              : "";
          if (report.failed > 0) {
            console.error(
              `[idempotency] ${String(report.persisted)} record(s) stored, ` +
                `${String(report.failed)} NOT stored — a retry of each would re-execute; ` +
                `first failure: ${report.firstFailure ?? "unknown"}${released}`,
            );
          } else {
            console.info(
              `[idempotency] ${String(report.persisted)} record(s) stored, 0 failed${released}`,
            );
          }
        };
        deletionScheduler?.stop();
        deliveryScheduler?.stop();
        sloEnforcement?.scheduler.stop();
        drReadiness?.scheduler.stop();
        accessReviews?.scheduler.stop();
        certification?.scheduler.stop();
        checkpoints?.scheduler.stop();
        integrityProof?.scheduler.stop();
        auditPolicy?.refresher.stop();
        metering?.flushScheduler.stop();
        stripeUsageSync?.scheduler.stop();
        moduleBilling?.scheduler.stop();
        // Hand every claimed timer, activity and job run back before the process goes away, so
        // another replica picks them up immediately instead of waiting out the lease. Reported
        // rather than silent: past the drain budget the in-flight item is abandoned to its lease,
        // which is the design — but a shutdown that left work leased is exactly what an operator
        // needs in the log when the next replica looks idle for 30 seconds.
        // Awaited and not reported here: the supervisor's own `onDrained` event already names each
        // worker, whether it stopped, and how many claims it released — and words the budget-elapsed
        // case better than a second line at this call site did. Logging it twice was the first thing
        // the live boot showed, including a dangling "drained: " with an empty detail when all three
        // workers had refused and there was nothing to drain.
        const workersDrained: Promise<unknown> = (
          workflowWorkers?.drain() ?? Promise.resolve(undefined)
        ).then(() => jobHeartbeat?.stop());
        // Both drains, not one after the other: they touch different things (the chain's append
        // queue and the claim tables) and a shutdown should not pay for them serially.
        // Drain any queued audit-chain appends too, so no request's entry is lost on shutdown.
        // The listener first: no new request may start while the drains below assume none will, and
        // the requests already running get the grace to finish before their sockets are closed.
        const listenerClosed = closeListener(server, httpListenerSettings.shutdownGraceMs).then(
          (outcome) => {
            if (outcome === "grace_elapsed") {
              console.warn(
                `[http] shutdown grace of ${String(httpListenerSettings.shutdownGraceMs)} ms elapsed; ` +
                  "requests still running had their sockets closed",
              );
            }
            reportIdempotency();
          },
        );
        void Promise.all([
          listenerClosed,
          auditChain?.observer.drain() ?? Promise.resolve(),
          workersDrained,
          // Usage metered in memory since the last flush, written once the listener has closed so the
          // requests finishing inside the grace are in it. Before, a shutdown dropped it unbilled.
          listenerClosed.then(() => metering?.flushScheduler.flushOnce()),
          // The capture's in-flight writes, in the same parallel set rather than after it. Purely
          // observational, so abandoning them would lose a fraction of a fraction — but it is
          // bounded by `maxInFlight` and costs nothing to wait for, and a shutdown that dropped
          // rows it had already decided to sample would make the sample a lie about itself.
          executionCapture?.drain() ?? Promise.resolve(),
          // The spans the last requests produced, after those requests have finished.
          listenerClosed.then(() => serveTracing.shutdown()),
        ])
          // The pool last, once nothing that holds a connection is still running. Left open before,
          // so a shutdown under `docker stop` was a kill with the server-side sessions still live.
          .then(() => conn?.close())
          .then(() => deletionPipelineConn?.close())
          .then(
            () => resolve(),
            (err: unknown) => reject(err instanceof Error ? err : new Error(String(err))),
          );
      }),
  };
}

/**
 * Runs the `document-indexes` subcommand: builds the JSONB store's per-manifest unique indexes as
 * whoever this connection is, which the shipped compose arranges to be the table's owner. Returns
 * the store's own report, so the one-shot and the API's boot line describe an index identically.
 */
export async function runDocumentIndexes(
  options: DocumentIndexesOptions,
): Promise<DocumentIndexesRunReport> {
  const manifest =
    options.manifestPath !== null
      ? loadManifestFromJson(await readFile(options.manifestPath, "utf8"))
      : await loadBuiltinPack(options.pack ?? "");
  const schema = options.schema ?? "meta";
  // ADR-0534: every pack this deployment can sell, so a company served a pack's manifest on this
  // table has that pack's unique fields enforced too — built here, where the owner connects.
  const packPlan = planSellablePackUniqueIndexes(
    manifest,
    await loadSellablePackManifests(manifest),
    `${schema}.operate_entity_records`,
  );
  const conn = createNodePgConnection(parsePgEnvConfig());
  try {
    const store = new PostgresEntityStore(conn, {
      ...(options.schema !== null ? { schema: options.schema } : {}),
      manifest,
    });
    const deploymentPlan = store.integrityPlan() ?? emptyIntegrityPlan();
    const report = await ensureDocumentUniqueIndexes(
      conn,
      { ...deploymentPlan, uniqueIndexes: [...deploymentPlan.uniqueIndexes, ...packPlan.indexes] },
      schema,
      new Set((store.lookupIndexPlan()?.indexes ?? []).map((i) => i.name)),
    );
    // The lookup indexes after the unique ones, `CONCURRENTLY`, reported here because the report
    // type is the unique pass's; a failure is printed and does not fail the one-shot.
    const lookupPlan = store.lookupIndexPlan();
    if (lookupPlan !== null) {
      console.info(`[indexes] ${formatDeclaredIndexPlan("pg", lookupPlan)}`);
      const lookups = await store.ensureLookupIndexes({ build: true });
      for (const r of lookups) {
        if (r.outcome !== "built" && r.outcome !== "present") {
          console.error(
            `[indexes] ${r.index.entity} (${r.index.fields.join(", ")}): ${r.outcome}: ${r.detail ?? ""}`,
          );
        }
      }
      console.info(`[indexes] ${formatDeclaredIndexResults(lookups, "see the lines above")}`);
    }
    const packOf = new Map(packPlan.indexes.map((i) => [i.name, i.pack] as const));
    return { ...report, packOf, packPlan };
  } finally {
    await conn.close();
  }
}

/** The one-shot's report: the store's, plus which pack each pack index came from (ADR-0534). */
export interface DocumentIndexesRunReport extends DocumentIndexEnsureReport {
  /** Index name → the sellable pack it was planned for; absent for the deployment's own indexes. */
  readonly packOf: ReadonlyMap<string, string>;
  readonly packPlan: PackDocumentIndexPlan;
}

/** A plan with no indexes and no references, for a store constructed with no manifest. */
function emptyIntegrityPlan(): DocumentIntegrityPlan {
  return {
    uniqueIndexes: [],
    uniqueByIndex: new Map(),
    referencesFrom: new Map(),
    referencesTo: new Map(),
    enforceReferences: true,
    lockedUnique: [],
  };
}

/**
 * The industry packs this deployment can sell — the catalog ADR-0523 derives, packs whose ancestry
 * contains the deployment's slug — as resolved manifests. No serving decision applies here (a pack
 * the API would refuse for PHI still has its indexes built, which is harmless: nothing writes its
 * entities), and a deployment manifest that is not a built-in pack's simply sells none.
 */
async function loadSellablePackManifests(
  manifest: Manifest,
): Promise<readonly SellablePackManifest[]> {
  const catalog = await buildIndustryPackCatalog({
    deploymentManifest: manifest,
    aliases: BUILTIN_PACK_NAMES,
    slugOf: builtinPackSlug,
    ancestryOf: builtinPackAncestry,
    load: loadBuiltinPack,
  });
  return [...catalog.packs.values()].map((p) => ({ alias: p.alias, manifest: p.manifest }));
}

/** What the `column-schema` one-shot did, for the bin to print. */
export interface ColumnSchemaRunReport {
  readonly schema: string | null;
  readonly grants: readonly string[];
  readonly uniqueIndexRefusals: readonly UniqueIndexRefusalLine[];
}

/**
 * Runs the `column-schema` subcommand: applies `--store pg-columns`' DDL as whoever this connection
 * is — which must be a role that may (the schema's owner, the one that runs migrate) — then grants
 * each `--grant-to` role the DML the API issues. A session that may not apply it is refused by
 * `ensureSchema` itself rather than half-applying, because its verifying arm reads only the catalog.
 */
export async function runColumnSchema(
  options: ColumnSchemaOptions,
): Promise<ColumnSchemaRunReport> {
  const manifest =
    options.manifestPath !== null
      ? loadManifestFromJson(await readFile(options.manifestPath, "utf8"))
      : await loadBuiltinPack(options.pack ?? "");
  const conn = createNodePgConnection(parsePgEnvConfig());
  const refusals: UniqueIndexRefusalLine[] = [];
  try {
    const store = new ColumnMappedEntityStore(conn, manifest, {
      ...(options.schema !== null ? { schema: options.schema } : {}),
      // The DDL reads no key; a resolver is supplied only so a manifest with an at-rest-encrypted
      // column can be provisioned, and it refuses if anything ever asks it.
      encryptionKey: () => {
        throw new Error("column-schema applies DDL and reads no column-encryption key");
      },
      onUniqueIndexRefused: (entity, sql, detail, facts) =>
        refusals.push({ entity, detail, sql, ...facts }),
      onLookupIndexRefused: (entity, sql, detail) =>
        console.error(
          `[indexes] ${entity}: declared lookup index not built (${detail}). Statement: ${sql}`,
        ),
    });
    const ensured = await store.ensureSchema();
    console.info(`[indexes] ${formatDeclaredIndexPlan("pg-columns", store.declaredIndexPlan())}`);
    // `ensureSchema` *verifies* for a role that may not apply DDL, and a verified schema reads as
    // success there — so without this the one-shot run as the wrong role would print "applied" over
    // DDL it never ran (and its grants would then fail as a non-owner's).
    if (ensured.mode === "verified") {
      throw new Error(
        `column-schema: role '${ensured.role ?? "?"}' cannot apply DDL to schema '${ensured.schema ?? "?"}' ` +
          "(it does not own the schema); run this as the role that owns it — the one that runs migrate",
      );
    }
    const grants: string[] = [];
    for (const role of options.grantTo) grants.push(...(await store.grantServingRole(role)));
    return { schema: ensured.schema, grants, uniqueIndexRefusals: refusals };
  } finally {
    await conn.close();
  }
}

/**
 * Runs the `prune-links` maintenance sweep: loads the manifest, opens a Postgres
 * connection (standard PG* env vars), builds a JSONB `PostgresEntityStore`, and
 * prunes every m2m relation's dangling links for the given tenant. Always the
 * JSONB store — the column store never dangles. Closes the connection before
 * returning the aggregated `SweepReport`.
 */
export async function runPruneLinks(options: PruneOptions): Promise<MultiTenantSweepReport> {
  if (options.tenantId === null && !options.allTenants) {
    throw new Error("prune-links requires a tenant id or --all-tenants");
  }
  const manifest =
    options.manifestPath !== null
      ? loadManifestFromJson(await readFile(options.manifestPath, "utf8"))
      : await loadBuiltinPack(options.pack ?? "");
  const conn = createNodePgConnection(parsePgEnvConfig());
  try {
    const store = new PostgresEntityStore(
      conn,
      options.schema !== null ? { schema: options.schema } : {},
    );
    const pairs = relationPairsFromManifest(manifest);
    const tenantIds = options.allTenants
      ? await new PostgresTenantSource(
          conn,
          options.schema !== null ? { schema: options.schema } : {},
        ).activeTenantIds()
      : [options.tenantId ?? ""];
    return await sweepDanglingLinksForTenants(store, pairs, tenantIds, { dryRun: options.dryRun });
  } finally {
    await conn.close();
  }
}

/**
 * Runs the `verify-chain` subcommand: opens a Postgres connection (standard PG* env vars), reads the
 * scope's forensic audit chain with a signer-free `PostgresChainLogReader`, and verifies hash-chain
 * integrity + per-entry signatures against the crypto-pg key registry. Closes the connection before
 * returning the report.
 */
/**
 * `operate-server replay` — the first caller any of the six drift replayers has ever had.
 *
 * Read-only by construction: every runner below calls a `verify*` / `replay*` method and none
 * calls a write. The repairing half of the workflow replayer (`resyncInstance` / `bulkResync`) is
 * deliberately **not** reachable from here. Its derivation is authorised — an append-only log is
 * the authority and a projection behind it is simply wrong — but the implementation is not safe to
 * apply yet: the repair is not one transaction (so a failure mid-loop leaves the half-resynced
 * instance its own comment says it exists to prevent), and it writes `workflow_timers.status` and
 * `workflow_activities.status`, which are the very columns `claimDueTimers` and
 * `claimDueActivities` select on — so a resync is a second writer editing a running fleet's queue
 * with no guard clause. `--workflow-workers` mounts that fleet, so this is live rather than
 * hypothetical. Detection is wireable today; repair is not, and the honest surface says so by
 * offering only the former.
 */
export async function runReplay(options: ReplayOptions): Promise<ReplayReport> {
  const conn = createNodePgConnection(parsePgEnvConfig());
  try {
    const runners = buildReplayRunners(options.schema);
    const scopedCoverage: ReplayCoverage | null = options.allTenants
      ? null
      : options.tenantId !== null
        ? { kind: "tenant", tenantId: options.tenantId }
        : options.platform
          ? { kind: "platform" }
          : { kind: "unscoped" };
    // ADR-0483: the default is the wired subsystems this scope can serve; an explicit
    // --subsystem runs as asked. Before this, the default named every subsystem and exited 1 on
    // the one with no runner.
    const selection = selectReplaySubsystems(options.subsystems, runners, scopedCoverage);
    if (selection.info !== null) console.info(selection.info);
    const selected: readonly ReplaySubsystem[] = selection.selected;
    const sections: ReplaySection[] = [];

    if (options.allTenants) {
      // A loop over `meta.tenants`, which for two of the six subsystems is the only complete mode:
      // their tables carry the isolation policy as their only arm, so an unscoped read matches
      // zero rows as a non-owner. `prune-links`' precedent, and the same reason.
      // Every status (ADR-0491): a retired tenant's rows are stored, so a drift sweep reads them.
      const tenants = await new PostgresTenantSource(conn, {
        statuses: REPLAY_TENANT_STATUSES,
      }).activeTenantIds();
      console.info(
        `[replay] --all-tenants: ${tenants.length.toString()} tenant(s) of any status, then the platform and unscoped scopes`,
      );
      for (const tenantId of tenants) {
        const coverage: ReplayCoverage = { kind: "tenant", tenantId };
        const servable = selected.filter((sub) => subsystemsServedBy(coverage).includes(sub));
        sections.push(
          ...(await runReplaySections(conn, coverage, servable, runners, options.limit)),
        );
      }
      // Then the platform scope and the unscoped subsystems, so `--all-tenants` means every scope
      // rather than every tenant: a platform-scope row belongs to no tenant and would otherwise be
      // the one thing a full sweep never examined.
      for (const coverage of [{ kind: "platform" } as const, { kind: "unscoped" } as const]) {
        const servable = selected.filter((sub) => subsystemsServedBy(coverage).includes(sub));
        if (servable.length > 0) {
          sections.push(
            ...(await runReplaySections(conn, coverage, servable, runners, options.limit)),
          );
        }
      }
      // Anything the whole sweep could never reach is still reported, rather than quietly absent —
      // asked of the coverages visited, so a tenant loop that found no tenant is a complete read of
      // nothing and not a gap (ADR-0491).
      for (const sub of unreachableInSweep(selected, ["tenant", "platform", "unscoped"])) {
        sections.push({
          subsystem: sub,
          coverage: { kind: "unscoped" },
          complete: false,
          scanned: 0,
          refusal: "no scope in this sweep can serve this subsystem",
          findings: [],
        });
      }
      return summarizeReplay(sections);
    }

    const coverage: ReplayCoverage = scopedCoverage ?? { kind: "unscoped" };
    return summarizeReplay(
      await runReplaySections(conn, coverage, selected, runners, options.limit),
    );
  } finally {
    await conn.close();
  }
}

/**
 * One runner per subsystem, each rendering its own findings vocabulary to strings at this
 * boundary.
 *
 * Rendered here and not merged upstream: the five vocabularies mean genuinely different things — a
 * stored outcome contradicting its own stage log, an append-only timeline out of order, a
 * close-out the store refused, a row that no longer satisfies its contract — and collapsing them
 * into one enum would either lose those distinctions or grow to forty-odd members. So each
 * package keeps its own enum and only the *presentation* is uniform.
 *
 * `workflow` is served per tenant (ADR-0611), which is what made it wireable. Its replayer needs a
 * definition map and its five tables carry only a tenant-isolation policy, so the cross-tenant form
 * loaded an empty map and read no instance as the confined serving role. Under one tenant's context
 * the confinement is the scope: the definitions that tenant can see (its own and the platform's)
 * are loaded, and each of its instances is verified under that context in its own snapshot
 * (`WorkflowReplayer.verifyTenant`). A definition row the contract refuses is a finding here rather
 * than a log line, because a sweep is where an operator reads it.
 */
function buildReplayRunners(
  schema: string | null,
): Readonly<Partial<Record<ReplaySubsystem, ReplaySubsystemRunner>>> {
  const schemaOpt = schema !== null ? { schema } : {};
  return {
    dr: {
      run: async (conn, coverage, limit) => {
        const replayer = new DrReplayer(
          new PostgresDrFailoverStore(conn),
          new PostgresDrDrillStore(conn),
        );
        const scope = coverage.kind === "tenant" ? coverage.tenantId : null;
        const issues = await replayer.bulkVerify(scope, limit);
        const summary = await replayer.summarize(scope, limit);
        // A refused row is a row this pass examined, so it counts in both figures: `scanned` is
        // what was read and `complete` asks whether the window cut the set, and both answer about
        // the table rather than about the subset the contract could represent. Omitting it
        // understates the sweep by exactly the rows it found something wrong with — and would make
        // `complete` read true at the limit, claiming a whole scope was covered because the
        // unreadable rows were not counted toward it.
        const read = summary.failovers + summary.drills + summary.unreadable;
        return {
          complete: read < limit * 2,
          scanned: read,
          refusal: null,
          findings: issues.map((i) => `${i.kind} [${i.executionId}]: ${i.detail}`),
        };
      },
    },
    slo: {
      run: async (conn, coverage, limit) => {
        const replayer = new SloEnforcementReplayer(new PostgresSloEnforcementActionStore(conn));
        const scope = coverage.kind === "tenant" ? coverage.tenantId : null;
        const issues = await replayer.verifyRecent(limit, scope);
        const summary = await replayer.summarizeRecent(limit, scope);
        return {
          complete: summary.total < limit,
          scanned: summary.total,
          refusal: null,
          findings: issues.map((i) => `${i.kind} [${i.actionId}]: ${i.detail}`),
        };
      },
    },
    access_reviews: {
      run: async (conn, coverage) => {
        // Guarded by `scopeRefusal` before this runs, but asserted rather than assumed: the
        // tenant id is the only thing that makes this read return a row at all.
        if (coverage.kind !== "tenant") throw new Error("access_reviews requires a tenant scope");
        const replayer = new AccessReviewReplayer({
          conn,
          campaignStore: new PostgresAccessReviewCampaignStore(conn),
          itemStore: new PostgresAccessReviewItemStore(conn),
          decisionStore: new PostgresAccessReviewDecisionStore(conn),
        });
        const replay = await replayer.replayTenant(coverage.tenantId);
        // `complete` is no longer an unconditional `true`: a campaign whose row the contract
        // refuses is one this pass could not read, so claiming the tenant was covered would be the
        // silence this increment exists to end — and the refusals are findings in their own right,
        // listed first because a cross-row finding computed beside an unreadable campaign is an
        // inference rather than an observation.
        return {
          // Both lists, because a refused **campaign** row and a refused **item** or **decision**
          // row are the same fact at two depths: `CampaignReplay.complete` is what the replayer
          // sets `false` when it could not read the whole of one campaign's graph, and reading only
          // `unreadableCampaigns` here reported a tenant covered while a decision inside it had
          // gone unexamined. That field had no production reader until this line — which is the
          // shape this increment exists to close, in the increment's own wiring.
          complete:
            replay.unreadableCampaigns.length === 0 && replay.replays.every((r) => r.complete),
          scanned: replay.replays.length + replay.unreadableCampaigns.length,
          refusal: null,
          findings: [
            ...replay.unreadableCampaigns.map((i) => `${i.kind} [${i.id}]: ${i.detail}`),
            ...replay.replays.flatMap((r) =>
              r.issues.map((i) => `${i.kind} [${r.campaignId}]: ${i.detail}`),
            ),
          ],
        };
      },
    },
    gateway: {
      run: async (conn, coverage, limit) => {
        const replayer = new GatewayReplayer({ conn });
        const scope = coverage.kind === "tenant" ? coverage.tenantId : null;
        const reports = await replayer.bulkVerify({ scope, maxExecutions: limit });
        const drifted = reports.filter((r) => r.drifted);
        return {
          complete: reports.length < limit,
          scanned: reports.length,
          refusal: null,
          findings: drifted.flatMap((r) =>
            r.issues.map((i) => `${i.code} [${r.requestId}]: ${i.detail}`),
          ),
        };
      },
    },
    workflow: {
      run: async (conn, coverage, limit) => {
        // Guarded by `scopeRefusal` before this runs (`SCOPE_TENANT_ONLY`), and asserted rather than
        // assumed: the tenant id is the only thing that makes these reads return a row at all.
        if (coverage.kind !== "tenant") throw new Error("workflow requires a tenant scope");
        const unreadableDefinitions: string[] = [];
        const definitions = await new PostgresWorkflowDefinitionStore(
          conn,
          schemaOpt,
        ).loadEngineDefinitions({
          tenantId: coverage.tenantId,
          onUnreadable: (row) =>
            unreadableDefinitions.push(
              `definition_unreadable [${row.identity ?? "unidentified"}]: ${row.detail}`,
            ),
        });
        const replayer = new WorkflowReplayer({ conn, definitions });
        const verified = await replayer.verifyTenant(coverage.tenantId, { limit });
        return {
          complete: verified.complete,
          scanned: verified.reports.length,
          refusal: null,
          findings: [...unreadableDefinitions, ...verified.reports.flatMap(describeVerifyReport)],
        };
      },
    },
    incidents: {
      run: async (conn, _coverage, limit) => {
        const report = await replayIncidents(conn, { limit });
        return {
          complete: report.windowComplete,
          scanned: report.scanned,
          refusal: null,
          findings: report.drift.map((d) => `${d.kind} [${d.incidentId}]: ${d.detail}`),
        };
      },
    },
  };
}

/**
 * What `operate-server verify-chain` reports: the chain's verdict **and** its anchor table's.
 *
 * Two reports and not one, because they are two tables and the second was reported by nothing here.
 * Before ADR-0375 this command inferred the anchor's state from `ChainVerificationReport.fullBecause`
 * — which is a statement about the **newest** anchor alone, so a refused or relocated row anywhere
 * else exited 0 printing "OK", and the *full* fold could not see one at all, because `verifyChainFull`
 * never read that table. The weaker command caught it and the stronger did not.
 */
export interface VerifyChainReport {
  /**
   * Which keys this run accepted signatures from — pinned to the deployment's chain key(s) from the
   * environment, or unpinned through the registry, where any registered key verifies (H-18). The
   * boot line's sentence, so the two cannot describe one trust set differently.
   */
  readonly trust: string;
  readonly chain: ChainVerificationReport;
  readonly anchors: AnchorAuditReport;
  /**
   * Three reports, not two — and the third is the one that was computed nowhere but
   * `proveScopeIntegrity`.
   *
   * A chain's fold cannot see truncation (both halves are vacuously valid over zero entries) and the
   * anchor audit deliberately does not call a witness the chain fails to reach a *disagreement*,
   * because that is exactly what truncation looks like and this check is its subject. So the one
   * condition separating *nothing ever happened* from *the history was destroyed* fell between them:
   * a scope with a checkpoint at sequence 7 and zero entries printed `witness 7` beside
   * `signatures: valid (0 checked)` and concluded **OK** with exit 0.
   */
  readonly truncation: ChainTruncationCheck;
  /**
   * The fourth report: this deployment's newest **baseline** verdict compared against what this run
   * read (ADR-0481). Without it a scope whose entries *and* checkpoints were destroyed was
   * byte-identical to a new one and exited 0 as `NO HISTORY`, while the hourly pass — which has read
   * the prior verdict since ADR-0399 — answered `compromised`.
   */
  readonly witnessMemory: WitnessMemoryCheck;
}

export async function runVerifyChain(options: VerifyChainOptions): Promise<VerifyChainReport> {
  const conn = createNodePgConnection(parsePgEnvConfig());
  try {
    const schemaOpt = options.schema !== null ? { schema: options.schema } : {};
    const reader = new PostgresChainLogReader(conn, schemaOpt);
    // Pinned whenever the environment names a chain key — the seed, or the public halves an auditor
    // holds without it — and unpinned through the registry otherwise, said on the output's first
    // line. A refused seed pins nothing rather than throwing: this is a by-hand reader, and the
    // public-key variable is still honoured.
    const seeded = resolveAuditChain({ env: process.env, file: null });
    const trust = chainTrustFromEnv(
      process.env,
      seeded.kind === "resolved" ? seeded.material.config.publicKeyBase64 : null,
    );
    const registry =
      trust.keys.size > 0 ? new PinnedChainKeys(trust.keys) : new PostgresKeyRegistry(conn);
    const trustedKeys = trust.keys.size > 0 ? trust.keys : null;
    const tenantId = options.platform ? null : options.tenantId;
    // Built in **both** modes now. It used to be built only for `--from-checkpoint`, because only a
    // bounded fold needed an anchor; the audit needs the table whichever fold ran.
    const checkpoints = new PostgresChainCheckpointStore(conn, schemaOpt);
    // The claim side, read **first** (ADR-0407): a prior verdict names a chain entry the chain must
    // contain, so read after the chain it could name an entry appended in between and forge a
    // contradiction. Same connection, same scope; `attestedWitnessFrom` owns the catch, so an
    // unreadable baseline is an `unreadable` read rather than a thrown command (ADR-0481).
    const verdictStore = new PostgresIntegrityVerdictStore(conn, schemaOpt);
    const priorVerdict = await attestedWitnessFrom(verdictStore, tenantId);
    // The census is a claim side too (every row names a chain entry's content), so it is read before
    // the chain for the same reason. It rides on the witness memory (ADR-0491), where the hourly pass
    // carries it too, so the two answer one scope from one comparison.
    const storedVerdicts = await storedVerdictCensusFrom(verdictStore, tenantId);
    // The verification **and** the entries it examined. `verifyChainForAudit` hands back what
    // `foldFromGenesis` already loaded, which is five of the six reachable paths — the full mode
    // plus all four bounded fallbacks — so the correspondence costs this command nothing on any of
    // them and is `null` only on the one path a bounded fold is defined not to read the prefix for.
    //
    // Before this the command passed `chain: null` unconditionally, on the stated ground that
    // "neither fold hands its entries back". That is true of the return *type* and was false of the
    // behaviour, and the two findings it cost are the reason this is worth a shape: measured on a
    // chain with every entry present, a **one-column** anchor lowering exited **0** here while the
    // hourly pass answered `compromised`, and a one-column raising printed a **false** `TRUNCATED:
    // … entries the chain was committed to are gone` that the hourly pass suppresses. So the
    // command an operator runs by hand was the one missing both the detector and the suppressor.
    const verification = await verifyChainForAudit(
      reader,
      registry,
      checkpoints,
      tenantId,
      options.fromCheckpoint,
    );
    const chain = verification.report;
    const anchors = await auditAnchors(
      tenantId,
      checkpoints,
      verification.correspondenceChain,
      trustedKeys,
    );
    // After the audit, so the witness is read before the tail it is compared against — and widening
    // that gap cannot manufacture a finding, since `truncated` needs `tail < witness`, so an append
    // in the window only ever clears the check while a delete in it is a truncation that really
    // happened (`proveScopeIntegrity`'s own ordering argument, one caller across).
    const tail = await reader.tail(tenantId);
    const truncation = chainTruncation(anchors.witnessSequence, tail?.sequenceNumber ?? null);
    const witnessMemory = verifyChainWitnessMemory({
      prior: priorVerdict,
      anchors,
      truncation,
      correspondenceChain: verification.correspondenceChain,
      census: storedVerdicts,
    });
    return {
      trust: formatChainTrust(trust),
      chain,
      anchors,
      truncation,
      witnessMemory,
    };
  } finally {
    await conn.close();
  }
}

/** What `operate-server rekey` reports, either as a plan or as a completed rotation. */
export interface RekeyReport {
  readonly tenantId: string;
  readonly dataSchema: string;
  /** `null` on a `--rewrap-kek` run, which needs no write gate and so asks no status. */
  readonly writeStatus: TenantWriteStatus | null;
  /** `null` on a `--rewrap-kek` run, which surveys no entity column. */
  readonly survey: TenantRekeySurvey | null;
  /** Absent on `--plan`, and on a run the survey refused. */
  readonly result: TenantRekeyResult | null;
  /** Present exactly on a `--rewrap-kek` run; under `--plan` it is what would happen. */
  readonly rewrap: DataKeyRewrap | null;
  readonly staleKeyWindowMs: number;
  /** Whether `staleKeyWindowMs` is the operator's stated fleet value or this process's default. */
  readonly staleKeyWindowStated: boolean;
  /**
   * The boot survey's own check, asked of this tenant before anything else (ADR-0460). On `refuse`
   * every field above is `null` or empty, because nothing past it ran. Never carries key material.
   */
  readonly keyConsistency: ColumnKeyConsistency;
  readonly ok: boolean;
}

/**
 * Surveys, optionally rekeys, and reports — the runner behind the `rekey` subcommand.
 *
 * The write-status gate is a **refusal with a named hatch**, which is where this departs from the
 * other three maintenance subcommands: they are read-only and this one is not. A tenant whose
 * `meta.tenants.status` still permits writes has serving processes that may hold the previous key
 * in cache, and a write under that key stores new ciphertext the new key cannot read, splitting the
 * tenant's data across two keys with nothing on any row recording which. That is the one outcome
 * here that cannot be undone, so it is refused by default and `--allow-live-rekey` is the
 * admission — ADR-0338's `--allow-plaintext-phi` shape, for a hazard an operator may legitimately
 * have closed another way, such as taking the fleet down.
 *
 * `no_tenant_row` **reports rather than refuses**, because `--api-key 'key:role:tenant'` names an
 * arbitrary UUID with no `meta.tenants` row in any dev deployment (ADR-0334's own boot survey found
 * exactly that), so refusing on absence would block the subcommand precisely where it is most
 * needed and teach an operator to pass the hatch by reflex.
 */
export async function runRekey(
  options: RekeyOptions,
  connect: () => PgConnection = () => createNodePgConnection(parsePgEnvConfig()),
): Promise<RekeyReport> {
  const rawSecret = process.env[COLUMN_ENCRYPTION_SECRET_VAR] ?? "";
  if (rawSecret.trim().length === 0) {
    throw new Error(
      `rekey needs ${COLUMN_ENCRYPTION_SECRET_VAR}: the stored data key is wrapped under a ` +
        "key-encryption key derived from it, so without the secret the current key cannot be " +
        "unwrapped and the rotation has nothing to re-encrypt from.",
    );
  }
  // Parsed eagerly, so a secret that is present and too weak fails here rather than after the
  // survey has printed a plan an operator would then act on. The ring is the serving process's
  // own (`column-secret-ring.ts`), so a rekey during a rotation opens a row under whichever
  // generation wrapped it and writes the new one under the current generation.
  const ring = resolveColumnSecretRing(process.env, "envelope");
  const metaSchema = options.schema ?? undefined;
  const dataSchema = options.dataSchema ?? "public";
  const conn = connect();
  try {
    // ADR-0460: the boot survey's own check, asked of this one tenant before anything else — the
    // write-status probe, the rekey survey, a re-wrap's read. A ring that cannot open this tenant's
    // stored key (or the ciphertext its first key would be seeded from) used to fail inside
    // `store.load` with a bare DataKeyUnwrapFailed; it is refused here with the condition and the
    // remedy, `--plan` included, and nothing past this line runs.
    const keyConsistency = await surveyColumnKeyConsistency(conn, {
      mode: "envelope",
      ring,
      keySchema: metaSchema ?? "meta",
      dataSchema,
      scope: { kind: "tenant", tenantId: options.tenantId },
    });
    if (keyConsistency.verdict === "refuse") {
      return {
        tenantId: options.tenantId,
        dataSchema,
        writeStatus: null,
        survey: null,
        result: null,
        rewrap: null,
        staleKeyWindowMs: 0,
        staleKeyWindowStated: false,
        keyConsistency,
        ok: false,
      };
    }
    const store = new PostgresDataKeyStore(conn, kekResolverFor(ring), {
      ...(metaSchema !== undefined ? { schema: metaSchema } : {}),
      kekGeneration: ring.currentGeneration,
    });
    if (options.rewrapKek) {
      // No survey of the entity columns and no write gate: the data key is unchanged, so nothing a
      // serving process caches goes stale. `--plan` reads the row and says what would happen.
      const current = await store.load(options.tenantId);
      const planned: DataKeyRewrap =
        current === null
          ? {
              tenantId: options.tenantId,
              generation: null,
              fromKekGeneration: null,
              toKekGeneration: ring.currentGeneration,
              outcome: "no_data_key_row",
            }
          : {
              tenantId: options.tenantId,
              generation: current.generation,
              fromKekGeneration: current.kekGeneration,
              toKekGeneration: ring.currentGeneration,
              outcome:
                current.kekGeneration === ring.currentGeneration ? "already_current" : "rewrapped",
            };
      const rewrap = options.plan ? planned : await store.rewrap(options.tenantId);
      return {
        tenantId: options.tenantId,
        dataSchema,
        writeStatus: null,
        survey: null,
        result: null,
        rewrap,
        staleKeyWindowMs: 0,
        staleKeyWindowStated: false,
        keyConsistency,
        ok: rewrap.outcome !== "no_data_key_row",
      };
    }
    const writeStatus = await probeTenantWriteStatus(conn, metaSchema ?? "meta", options.tenantId);
    const survey = await surveyTenantRekey({
      conn,
      store,
      tenantId: options.tenantId,
      dataSchema,
      // The one alternative worth naming: a tenant serving its own activated manifest holds its
      // encrypted columns here and nowhere `--data-schema public` can see, and an empty plan is how
      // that mistake surfaces. The name comes from `operate-runtime-pg`, so this module invents no
      // naming convention of its own.
      alternativeSchemas: [tenantSchemaName(options.tenantId)],
    });
    const staleKeyWindowMs = options.columnKeyTtlMs ?? DEFAULT_COLUMN_KEY_TTL_MS;
    if (options.plan || survey.refusals.length > 0) {
      return {
        tenantId: options.tenantId,
        dataSchema,
        writeStatus,
        survey,
        result: null,
        rewrap: null,
        staleKeyWindowMs,
        staleKeyWindowStated: options.columnKeyTtlMs !== null,
        keyConsistency,
        ok: survey.refusals.length === 0,
      };
    }
    if (writeStatus === "permits_writes" && !options.allowLiveRekey) {
      throw new Error(
        `tenant ${options.tenantId} still accepts writes: ${TENANT_WRITE_STATUS_DETAIL.permits_writes}` +
          " Suspend it for the duration — which only bites on a fleet whose tenant-status gate is on," +
          " as it is by default unless --no-tenant-status-gate was passed — or stop the serving processes and pass" +
          " --allow-live-rekey.",
      );
    }
    const result = await rekeyTenant({ conn, store, tenantId: options.tenantId, dataSchema });
    return {
      tenantId: options.tenantId,
      dataSchema,
      writeStatus,
      survey,
      result,
      rewrap: null,
      staleKeyWindowMs,
      staleKeyWindowStated: options.columnKeyTtlMs !== null,
      keyConsistency,
      ok: true,
    };
  } finally {
    await conn.close();
  }
}

/** The entities the backfill reads or writes, so a pg-columns check asks about nothing else. */
const BACKFILL_ENTITIES = ["Bill", "JournalEntry", "JournalLine", "Payment"] as const;

/**
 * Tenant statuses the backfill walks under `--all-tenants`. A `deleted` tenant's records are gone;
 * a `pending_deletion` one is about to be, and stamping a bill whose erasure is queued is a write
 * nobody needs. The other three can still pay a bill, so their stamp matters.
 */
const BACKFILL_TENANT_STATUSES = ["active", "suspended", "archived"] as const;

/**
 * The key reference the backfill's column store is built with: the raising one-argument form, over a
 * setting nothing sets. The store asks a key **resolver** once per operation whenever any entity of the
 * manifest encrypts a column, which on an encrypting pack is every operation on Bill too; a reference
 * instead of a resolver asks nothing, and an encrypted column this pass does read would raise
 * `unrecognized configuration parameter` rather than decrypt or write NULL. `backfillColumnStore`
 * refuses such a manifest before the store exists, so this is the backstop and not the rule.
 */
const BACKFILL_NO_COLUMN_KEY_REF = columnKeyRefFor("app.backfill_reads_no_encrypted_column");

/**
 * The column store the backfill reads through, or the reason it cannot build one. Exported so the
 * construction is tested against an encrypting pack without a database.
 */
export function backfillColumnStore(
  conn: PgConnection,
  manifest: Manifest,
  schema: string | null,
):
  | { readonly kind: "store"; readonly store: ColumnMappedEntityStore }
  | { readonly kind: "refused"; readonly detail: string } {
  const plans = columnPlansForManifest(manifest, { schema: schema ?? COLUMN_STORE_DEFAULT_SCHEMA });
  const encrypted = [...plans]
    .filter(([entity]) => (BACKFILL_ENTITIES as readonly string[]).includes(entity))
    .flatMap(([entity, plan]) =>
      plan.columns.filter((c) => c.encryptAtRest).map((c) => `${entity}.${c.field}`),
    );
  if (encrypted.length > 0) {
    return {
      kind: "refused",
      detail:
        `${encrypted.join(", ")} ${encrypted.length === 1 ? "is" : "are"} encrypted at rest, and this pass` +
        " reads those entities without a column key; it was written for packs whose bills and journal" +
        " carry no encrypted column",
    };
  }
  return {
    kind: "store",
    store: new ColumnMappedEntityStore(conn, manifest, {
      ...(schema !== null ? { schema } : {}),
      encryptionKeyRef: BACKFILL_NO_COLUMN_KEY_REF,
    }),
  };
}

/**
 * The runner behind `backfill-bill-withholding`: builds the store the API serves from, as the role
 * the API serves as, and stamps each tenant's legacy bills through `backfillTenantBills`.
 *
 * Nothing here writes outside that function, and it writes only `withholding_total` and
 * `updated_at` plus its audit row (and that row's chain entry when anchored), per bill, in one
 * transaction each. The store is built without `ensureSchema` or
 * `ensureUniqueIndexes`, because a maintenance pass must not apply DDL the serving process or the
 * owner's one-shot owns; on `--store pg-columns` the schema is verified for the four entities this
 * reads, and a shortfall refuses the run by name rather than failing on the first bill.
 */
export async function runBillWithholdingBackfill(
  options: BillWithholdingBackfillOptions,
  connect: () => PgConnection = () => createNodePgConnection(parsePgEnvConfig()),
): Promise<BillWithholdingBackfillReport> {
  const schemaOpt = options.schema !== null ? { schema: options.schema } : {};
  const manifest =
    options.manifestPath !== null
      ? loadManifestFromJson(await readFile(options.manifestPath, "utf8"))
      : await loadBuiltinPack(options.pack ?? "");
  const runId = randomUUID();
  const refused = (
    reason: BackfillRunRefusal,
    detail: string,
    anchored: boolean,
  ): BillWithholdingBackfillReport => ({
    runId,
    plan: options.plan,
    store: options.store,
    anchored,
    refusal: { reason, detail },
    tenants: [],
    ok: false,
  });
  if (!billWithholdingStampedFor(manifest)) {
    return refused(
      "not_stamped_here",
      "this manifest's Bill declares no withholding_total, or bill recognition does not stamp it, so the" +
        " serving API would neither read nor keep the figure",
      false,
    );
  }
  const auditChain = resolveAuditChain({
    env: process.env,
    file:
      options.auditChainConfig !== null ? await loadAuditChainFile(options.auditChainConfig) : null,
  });
  if (auditChain.kind === "refused") throw new Error(formatAuditChain(auditChain));

  const ambient = new AmbientTransactions();
  const pooled = connect();
  try {
    const conn = ambient.wrap(pooled);
    let base: TransactionalEntityStore;
    if (options.store === "pg-columns") {
      const plans = columnPlansForManifest(manifest, {
        schema: options.schema ?? COLUMN_STORE_DEFAULT_SCHEMA,
      });
      const wanted = new Map(
        [...plans].filter(([entity]) => (BACKFILL_ENTITIES as readonly string[]).includes(entity)),
      );
      // The search wrapper and pgcrypto serve requests this pass never issues.
      const shortfalls = (await verifyColumnSchema(conn, wanted, [])).filter(
        (s) => s.kind !== "search_function_absent" && s.kind !== "extension_absent",
      );
      if (shortfalls.length > 0) {
        const shown = shortfalls.slice(0, 8).map((s) => `${s.kind} ${s.object}`);
        return refused(
          "schema_not_provisioned",
          `${shortfalls.length} shortfall(s): ${shown.join("; ")} — run 'operate-server column-schema'` +
            " as the schema's owner, then run this as the serving role",
          auditChain.kind === "resolved",
        );
      }
      const built = backfillColumnStore(conn, manifest, options.schema);
      if (built.kind === "refused") {
        return refused(
          "encrypted_column_unsupported",
          built.detail,
          auditChain.kind === "resolved",
        );
      }
      base = built.store;
    } else {
      base = new PostgresEntityStore(conn, { ...schemaOpt, manifest });
    }
    const store = withDatetimeWireType(
      withDecimalWireType(base, decimalFieldIndexFromManifest(manifest)),
      temporalFieldIndexFromManifest(manifest),
    );

    const emitter = new PostgresAuditEmitter(conn, {
      ...schemaOpt,
      ...(auditChain.kind === "resolved"
        ? { chain: auditChainStore(conn, auditChain.material.config) }
        : {}),
    });
    const auditor = buildEntityAuditRecorder({
      sink: emitter,
      currentTransaction: () => ambient.current(),
      onRefused: (event, reason) =>
        console.error(
          `[backfill] audit row for Bill ${event.recordId ?? "?"} (tenant ${event.tenantId}) could not` +
            ` be written: ${reason} — the stamp was rolled back`,
        ),
    });

    const tenantIds =
      options.tenantId !== null
        ? [options.tenantId]
        : await new PostgresTenantSource(conn, {
            ...schemaOpt,
            statuses: BACKFILL_TENANT_STATUSES,
          }).activeTenantIds();
    const ownManifests = new PostgresTenantManifestStore(conn, schemaOpt);
    const bill = (manifest.entities ?? []).find((e) => e.name === "Bill");
    const classified =
      bill === undefined
        ? []
        : resolvedClassifiedFields(bill, manifest.traits ?? []).map((f) => ({
            name: f.field,
            classification: f.classification,
          }));
    const paymentEntity = (manifest.entities ?? []).some((e) => e.name === "Payment")
      ? "Payment"
      : null;
    const origin = { kind: "maintenance", operation: "bill_withholding_backfill", runId } as const;
    let n = 0;
    const tenants: TenantBackfillReport[] = [];
    for (const tenantId of tenantIds) {
      // A tenant serving its own activated manifest may declare a different Bill, or have its records
      // in its own schema; reading it through the deployment's pack would answer the wrong rows.
      let own: Record<string, unknown> | null;
      try {
        own = await ownManifests.activeManifestFor(tenantId);
      } catch (err) {
        tenants.push({
          tenantId,
          refusal: {
            reason: "tenant_manifest_unreadable",
            detail: err instanceof Error ? err.name : "unknown error",
          },
          bills: [],
        });
        continue;
      }
      if (own !== null) {
        tenants.push({
          tenantId,
          refusal: {
            reason: "tenant_manifest_unsupported",
            detail: "this tenant serves its own activated manifest",
          },
          bills: [],
        });
        continue;
      }
      tenants.push(
        await backfillTenantBills({
          store,
          tenantId,
          plan: options.plan,
          auditor,
          origin,
          classified,
          paymentEntity,
          now: () => new Date(),
          newRequestId: () => {
            n += 1;
            return systemRequestId(origin, n);
          },
        }),
      );
    }
    return {
      runId,
      plan: options.plan,
      store: options.store,
      anchored: auditChain.kind === "resolved",
      refusal: null,
      tenants,
      ok: !backfillRefusedAnything(null, tenants),
    };
  } finally {
    await pooled.close();
  }
}
