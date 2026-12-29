import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

import { opensRegexLiteral, stripComments } from "./pg-column-coverage.js";
import { REPO_ROOT } from "./workspace-sql-scan.js";

/**
 * The rule: **every refusal code a person can be shown has a plain-language explanation and a
 * remedy in `apps/operate-web/lib/refusal-catalog.ts`, and that catalog names nothing the server no
 * longer emits** (ADR-0495).
 *
 * A refusal reaches a browser as an `{error, detail}` body, a gateway RFC 9457 problem (its code in
 * `extensions.error` when it has one, else its `type` URI), or one of the console proxy's own
 * answers. The code is a contract with the person reading it, and until this rule a new code reached
 * them as a bare `snake_case` token with a developer's sentence beside it. So the census is taken
 * here, from the producing source read as text — `operate-web` has no workspace dependency on the
 * server, and the server's packages devDepend on this one, so an import would be a cycle — and the
 * catalog is compared against it in **both** directions, `pg-record-retention.ts`' rule.
 *
 * **Where a code is found.** An object literal holding an `error` key is a refusal body when it also
 * holds a `detail` key or is the body argument of `json(<status>, …)`: those are the two shapes every
 * producer in scope writes (measured: the alternatives — a `{outcome, error}` log record, a
 * `{action, error, remedy}` callback argument — carry neither). Its value is either a string literal
 * (or a ternary of two), which the census reads, or an expression, which it cannot — and an
 * expression is a **finding** until `REFUSAL_CODE_SOURCES` says where its codes come from. A new
 * computed site is therefore a red test, not a silent gap, which is the property the census exists for.
 *
 * **What it cannot see**, stated so a clean run is not read as more than it is: a code assembled at
 * runtime that no declaration enumerates (a template is declared with its codes and its reason), a
 * producer outside the scanned directories, and a refusal body that carries neither `detail` nor a
 * `json(` call — measured at zero in scope when this was written, which is a fact about today's tree.
 */

/** The directories whose sources answer HTTP requests. */
export const REFUSAL_PRODUCER_DIRS: readonly string[] = [
  "packages/operate-runtime/src",
  "packages/api-gateway-runtime/src",
  "apps/operate-server/src",
  "apps/operate-web/app/api",
];

/** Single files outside those directories that answer a browser with a code of their own. */
export const REFUSAL_PRODUCER_FILES: readonly string[] = [
  "apps/operate-web/lib/proxy-guard.ts",
  "apps/operate-web/lib/upstream.ts",
];

/** The registry of gateway problem types; its URIs are codes a problem body names when it has no `error`. */
export const PROBLEM_TYPE_REGISTRY_FILE = "packages/api-gateway/src/responses.ts";

export const REFUSAL_CATALOG_FILE = "apps/operate-web/lib/refusal-catalog.ts";

export type RefusalCodeSource =
  /**
   * The codes are read from a constant in `file`: an `as const` array's members or a string's value
   * (`members`), a record's top-level string values (`values`), its keys (`keys`), or every
   * `error: "…"` inside it (`error_fields`). `prefix` is prepended, for a site that composes one.
   */
  | {
      readonly kind: "vocabulary";
      readonly file: string;
      readonly constant: string;
      readonly take: "members" | "values" | "keys" | "error_fields";
      readonly prefix?: string;
    }
  /** The codes are the string literals passed at `argument` (0-based) to every call of `callee` in `files`. */
  | {
      readonly kind: "helper_argument";
      readonly callee: string;
      readonly argument: number;
      readonly files: readonly string[];
      /** Argument expressions that are not literals, each with where its codes are declared instead. */
      readonly forwarding?: Readonly<Record<string, string>>;
    }
  /** The codes are every string literal assigned to a property of this name anywhere in scope. */
  | { readonly kind: "property_values"; readonly property: string }
  /**
   * Codes a text scan cannot evaluate (a template, a default), listed. Each must match the site's
   * expression read as a pattern, or appear as a literal in the site's file, so a list cannot drift
   * from the code it describes.
   */
  | { readonly kind: "enumerated"; readonly codes: readonly string[]; readonly reason: string }
  /** The value is a code a literal or another declared site already produces. */
  | { readonly kind: "forwarded"; readonly reason: string }
  /** Not a refusal code at all, with the reason. */
  | { readonly kind: "not_a_code"; readonly reason: string };

export interface RefusalCodeSourceDeclaration {
  /** How many sites in the file carry exactly this expression; a new one moves it. */
  readonly occurrences: number;
  readonly sources: readonly RefusalCodeSource[];
}

const RUNTIME = "packages/operate-runtime/src";
const SERVER = "apps/operate-server/src";
const FAULT_REPORT =
  "a fault report's `error` is the thrown value handed to `reportFault`, never a response body";
const POSTING_REFUSED: RefusalCodeSource = {
  kind: "helper_argument",
  callee: "PostingRefused",
  argument: 1,
  files: [
    `${RUNTIME}/inventory.ts`,
    `${RUNTIME}/posting-period.ts`,
    `${RUNTIME}/tax-determination.ts`,
    `${RUNTIME}/write-effects.ts`,
  ],
  forwarding: {
    error:
      "`tax-determination.ts`' `refused(status, error, detail)`, whose callers' literals are declared beside this",
    code: "`refuseRemittance(code)`, a `TAX_REMITTANCE_REFUSAL_CODES` member, declared beside this",
  },
};

/** ADR-0606: `PAYROLL_REFUSAL_CODES` from @crossengin/payroll, as the routes relay them. */
const PAYROLL_MODULE_REFUSALS: readonly string[] = [
  "jurisdiction_not_implemented",
  "rule_set_not_found",
  "facts_invalid",
  "period_invalid",
  "currency_mismatch",
  "negative_net_pay",
  "end_of_service_not_supported",
  "payment_file_not_supported",
  "payment_facts_invalid",
  "bank_holidays_unknown",
  "bank_account_invalid",
  "filing_facts_missing",
  "former_directorship_earnings_unsupported",
  "directorship_span_unknown",
  "former_directorship_earnings_uncoded",
].map((c) => `payroll_${c}`);

/** ADR-0577: the codes a received e-invoice's reading, buyer and content refusals carry. */
const RECEIVED_EINVOICE_SOURCES: readonly RefusalCodeSource[] = [
  {
    kind: "vocabulary",
    file: `${RUNTIME}/received-einvoice.ts`,
    constant: "RECEIVED_EINVOICE_REQUEST_INVALID",
    take: "members",
  },
  {
    kind: "vocabulary",
    file: `${RUNTIME}/received-einvoice.ts`,
    constant: "RECEIVED_EINVOICE_PARSE_REFUSAL_STATUS",
    take: "keys",
  },
  {
    kind: "vocabulary",
    file: `${RUNTIME}/received-einvoice.ts`,
    constant: "RECEIVED_EINVOICE_REFUSAL_CODES",
    take: "values",
  },
];

/**
 * Every computed `error` value in a refusal body, keyed `<file>::<expression>`, and where its codes
 * come from. The expression is the source text with whitespace collapsed; a shorthand property is
 * keyed by `error`.
 */
export const REFUSAL_CODE_SOURCES: Readonly<Record<string, RefusalCodeSourceDeclaration>> = {
  [`${SERVER}/ai-document-extraction.ts::BILL_EXTRACTION_AI_UNAVAILABLE`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/bill-extraction.ts`,
        constant: "BILL_EXTRACTION_AI_UNAVAILABLE",
        take: "members",
      },
    ],
  },
  [`${SERVER}/ai-document-extraction.ts::BILL_EXTRACTION_VENDOR_REFUSAL`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/bill-extraction.ts`,
        constant: "BILL_EXTRACTION_VENDOR_REFUSAL",
        take: "members",
      },
    ],
  },
  [`${SERVER}/ai-document-extraction.ts::BILL_EXTRACTION_UNRECORDED`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/bill-extraction.ts`,
        constant: "BILL_EXTRACTION_UNRECORDED",
        take: "members",
      },
    ],
  },
  [`${SERVER}/ai-document-extraction.ts::BILL_EXTRACTION_UNREADABLE`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/bill-extraction.ts`,
        constant: "BILL_EXTRACTION_UNREADABLE",
        take: "members",
      },
    ],
  },
  [`${RUNTIME}/bill-extraction.ts::BILL_EXTRACTION_UNREADABLE`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/bill-extraction.ts`,
        constant: "BILL_EXTRACTION_UNREADABLE",
        take: "members",
      },
    ],
  },
  [`${SERVER}/anomaly-narrative.ts::UNUSUAL_ENTRIES_NARRATIVE_UNRECORDABLE`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/unusual-entries.ts`,
        constant: "UNUSUAL_ENTRIES_NARRATIVE_UNRECORDABLE",
        take: "members",
      },
    ],
  },
  [`${SERVER}/record-query-routes.ts::translated.refusal`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/record-query.ts`,
        constant: "RECORD_QUERY_REFUSALS",
        take: "members",
      },
    ],
  },
  [`${RUNTIME}/preceding-invoices.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/preceding-invoices.ts`,
        constant: "PRECEDING_INVOICE_REFUSALS",
        take: "members",
      },
    ],
  },
  [`${RUNTIME}/unusual-entries.ts::err`]: {
    occurrences: 1,
    sources: [{ kind: "not_a_code", reason: FAULT_REPORT }],
  },
  [`${RUNTIME}/unusual-entries.ts::UNUSUAL_ENTRIES_ROLE_REQUIRED`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/unusual-entries.ts`,
        constant: "UNUSUAL_ENTRIES_ROLE_REQUIRED",
        take: "members",
      },
    ],
  },
  [`${RUNTIME}/unusual-entries.ts::UNUSUAL_ENTRIES_NO_PERSON`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/unusual-entries.ts`,
        constant: "UNUSUAL_ENTRIES_NO_PERSON",
        take: "members",
      },
    ],
  },
  [`${RUNTIME}/unusual-entries.ts::UNUSUAL_ENTRIES_AI_UNAVAILABLE`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/unusual-entries.ts`,
        constant: "UNUSUAL_ENTRIES_AI_UNAVAILABLE",
        take: "members",
      },
    ],
  },
  [`${SERVER}/ai-assist.ts::result.refusal`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/ai-assist.ts`,
        constant: "AI_ASSIST_REFUSALS",
        take: "members",
      },
    ],
  },
  [`${SERVER}/bounce-webhook-routes.ts::planned.refusal`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: "packages/notification-providers/src/bounce-webhook.ts",
        constant: "BOUNCE_WEBHOOK_REFUSALS",
        take: "members",
      },
    ],
  },
  [`${SERVER}/agent-autonomy.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/agent-autonomy.ts`,
        constant: "AGENT_REFUSAL_CODES",
        take: "values",
      },
    ],
  },
  [`${SERVER}/agent-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/agent-routes.ts`],
        forwarding: {
          "checked.error": "`checkAgentPolicy`'s literal `error` fields, in this file",
        },
      },
    ],
  },
  [`${SERVER}/agent-proposals.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/agent-proposals.ts`],
        forwarding: {
          "outcome.error": "`fileAgentProposal`'s literal `error` fields, in this file",
        },
      },
    ],
  },
  // E-invoicing (ADR-0530, ADR-0531): the routes' own codes and the issue's refusals, one vocabulary.
  [`${SERVER}/einvoice-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/einvoice-routes.ts`],
        forwarding: {
          "err.code": "`EINVOICE_REFUSAL_CODES`, the issue's refusal vocabulary, in this file",
        },
      },
      {
        kind: "vocabulary",
        file: `${SERVER}/einvoice-routes.ts`,
        constant: "EINVOICE_REFUSAL_CODES",
        take: "members",
      },
    ],
  },
  [`${SERVER}/einvoice-routes.ts::sendRefusal.code`]: {
    occurrences: 1,
    sources: [
      {
        kind: "forwarded",
        reason: "the invoice's own send transition's refusal, relayed by the issue route",
      },
    ],
  },
  // Bank feeds (ADR-0616): the routes answer a service refusal's own code through `refuse`, from one vocabulary.
  [`${SERVER}/bank-feed-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/bank-feed-routes.ts`],
        forwarding: {
          "err.code": "`BANK_FEED_REFUSAL_CODES`, the bank-feed service's refusal vocabulary",
        },
      },
      {
        kind: "vocabulary",
        file: `${SERVER}/bank-feed-service.ts`,
        constant: "BANK_FEED_REFUSAL_CODES",
        take: "members",
      },
    ],
  },
  // ADR-0595: the subject-access request routes answer every refusal through `refuse(status, error, detail)`.
  [`${RUNTIME}/subject-access-requests.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${RUNTIME}/subject-access-requests.ts`],
      },
    ],
  },
  [`${SERVER}/bank-statement-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/bank-statement-routes.ts`],
      },
    ],
  },
  // ADR-0594: the opening stock routes answer their own codes through `refuse`, and a pair refused
  // while posting carries the create handler's own code, which that handler's guards declare.
  [`${SERVER}/inventory-opening-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/inventory-opening-routes.ts`],
      },
    ],
  },
  [`${SERVER}/inventory-opening-routes.ts::r.code`]: {
    occurrences: 1,
    sources: [
      {
        kind: "forwarded",
        reason: "the refused opening-stock create's own code, relayed per pair by the post route",
      },
    ],
  },
  // ADR-0566: team chat's routes answer every refusal through `refuse(status, error, detail)`.
  [`${SERVER}/team-chat-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/team-chat-routes.ts`],
      },
    ],
  },
  // ADR-0578: the report builder answers its own codes through `refuse`, and a plan's refusal is
  // forwarded from the model's vocabulary.
  [`${SERVER}/report-builder-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/report-builder-routes.ts`],
        forwarding: {
          "planned.code":
            "`REPORT_PLAN_REFUSALS`, the plan's refusal vocabulary, in report-builder-model.ts",
        },
      },
      {
        kind: "vocabulary",
        file: `${SERVER}/report-builder-model.ts`,
        constant: "REPORT_PLAN_REFUSALS",
        take: "members",
      },
    ],
  },
  // ADR-0582: a saved report's schedule, its runs and a person's delivery answer through `refuse`.
  [`${SERVER}/report-schedule-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/report-schedule-routes.ts`],
      },
    ],
  },
  [`${SERVER}/crm-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/crm-routes.ts`],
      },
    ],
  },
  // ADR-0577: reading a supplier's e-invoice. The read route and the submission answer a reading or
  // a buyer refusal as the `{status, code, detail}` the runtime's helpers return.
  [`${RUNTIME}/received-einvoice.ts::r.code`]: {
    occurrences: 1,
    sources: RECEIVED_EINVOICE_SOURCES,
  },
  [`${SERVER}/received-einvoice-routes.ts::r.code`]: {
    occurrences: 1,
    sources: RECEIVED_EINVOICE_SOURCES,
  },
  [`${SERVER}/received-einvoice-routes.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/received-einvoice-routes.ts`],
      },
    ],
  },
  [`${SERVER}/received-einvoice-routes.ts::err.refusal.code`]: {
    occurrences: 1,
    sources: [
      {
        kind: "forwarded",
        reason:
          "the refused bill or bill line write's own code, relayed by the submission inside its transaction",
      },
    ],
  },
  // ADR-0511: a combine refused inside its transaction answers the refused handler's own code, which
  // that handler's site declares.
  [`${SERVER}/bank-statement-routes.ts::err.refusal.code`]: {
    occurrences: 1,
    sources: [
      {
        kind: "forwarded",
        reason: "the refused payment or share write's own code, relayed by a combine",
      },
    ],
  },
  // ADR-0564: an override or a hire refused inside its transaction answers the refused handler's own
  // code (or `recruiting_refused` when it carried none), which that handler's site declares.
  [`${SERVER}/recruiting-routes.ts::code`]: {
    occurrences: 1,
    sources: [
      {
        kind: "forwarded",
        reason: "the refused entity write's own code, relayed by a recruiting override or hire",
      },
    ],
  },
  [`${SERVER}/agent-runs.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refuse",
        argument: 1,
        files: [`${SERVER}/agent-runs.ts`],
        forwarding: {
          "begun.refusal": "`AGENT_RUN_REFUSALS`, the run's refusal vocabulary, in this file",
        },
      },
      {
        kind: "vocabulary",
        file: `${SERVER}/agent-runs.ts`,
        constant: "AGENT_RUN_REFUSALS",
        take: "members",
      },
    ],
  },
  [`${SERVER}/credential-routes.ts::refusal`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/credential-routes.ts`,
        constant: "CREDENTIAL_REFUSALS",
        take: "members",
      },
    ],
  },
  [`${SERVER}/health.ts::settlement === null ? null : settlement.error`]: {
    occurrences: 1,
    sources: [
      { kind: "not_a_code", reason: "a readiness report's thrown value, logged and never served" },
    ],
  },
  [`${SERVER}/marketplace-authoring.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refusalOutput",
        argument: 1,
        files: [`${SERVER}/marketplace-authoring.ts`],
      },
    ],
  },
  [`${SERVER}/oidc-admin-routes.ts::refusal`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/oidc-admin-routes.ts`,
        constant: "OIDC_ADMIN_REFUSALS",
        take: "members",
      },
    ],
  },
  [`${SERVER}/saml-admin-routes.ts::refusal`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/saml-admin-routes.ts`,
        constant: "SAML_ADMIN_REFUSALS",
        take: "members",
      },
    ],
  },
  [`${SERVER}/platform-users.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/platform-users.ts`,
        constant: "LIST_QUERY_REFUSAL_OUTPUTS",
        take: "error_fields",
      },
    ],
  },
  ["apps/operate-web/app/api/[...path]/route.ts::refusal"]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: "apps/operate-web/lib/proxy-guard.ts",
        constant: "CROSS_SITE_REFUSALS",
        take: "members",
      },
    ],
  },
  ["apps/operate-web/app/api/[...path]/route.ts::UPSTREAM_TIMEOUT"]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: "apps/operate-web/lib/proxy-guard.ts",
        constant: "UPSTREAM_TIMEOUT",
        take: "members",
      },
    ],
  },
  ["apps/operate-web/app/api/[...path]/route.ts::UPSTREAM_UNREACHABLE"]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: "apps/operate-web/lib/request-failure.ts",
        constant: "UPSTREAM_UNREACHABLE",
        take: "members",
      },
    ],
  },
  [`${RUNTIME}/files.ts::result.refusal`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/files.ts`,
        constant: "FILE_SERVICE_REFUSALS",
        take: "members",
      },
    ],
  },
  [`${RUNTIME}/handlers.ts::err`]: {
    occurrences: 2,
    sources: [{ kind: "not_a_code", reason: FAULT_REPORT }],
  },
  [`${RUNTIME}/handlers.ts::refused.error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "forwarded",
        reason: "a `MakerCheckerRefusal`, whose codes the maker-checker sites declare",
      },
    ],
  },
  [`${RUNTIME}/handlers.ts::content.error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "forwarded",
        reason: "a `MakerCheckerRefusal`, whose codes the maker-checker sites declare",
      },
    ],
  },
  [`${RUNTIME}/handlers.ts::error`]: {
    occurrences: 3,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/handlers.ts`,
        constant: "WITHHELD_ADDRESSING",
        take: "error_fields",
      },
      {
        kind: "vocabulary",
        file: `${RUNTIME}/handlers.ts`,
        constant: "UNSERVED_LIST_OUTPUTS",
        take: "error_fields",
      },
      {
        kind: "vocabulary",
        file: `${RUNTIME}/handlers.ts`,
        constant: "CURSOR_REFUSAL_OUTPUTS",
        take: "error_fields",
      },
    ],
  },
  [`${RUNTIME}/handlers.ts::\`\${first.surface}_not_served_by_store\``]: {
    occurrences: 1,
    sources: [
      {
        kind: "enumerated",
        codes: ["filter_not_served_by_store", "search_not_served_by_store"],
        reason:
          "a store refuses a filter and a collapsed search; a sort it cannot honour is reported and served (`UNSERVEABLE_SURFACE_REFUSES.sort` is false), so `sort_` never reaches this",
      },
    ],
  },
  [`${RUNTIME}/handlers.ts::err.error`]: {
    occurrences: 1,
    sources: [
      POSTING_REFUSED,
      {
        kind: "helper_argument",
        callee: "refused",
        argument: 1,
        files: [`${RUNTIME}/tax-determination.ts`],
      },
      {
        kind: "vocabulary",
        file: `${RUNTIME}/tax-remittance.ts`,
        constant: "TAX_REMITTANCE_REFUSAL_CODES",
        take: "members",
      },
    ],
  },
  [`${RUNTIME}/handlers.ts::block.error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "forwarded",
        reason: "a write guard's block, whose codes are the guards' own literal and declared sites",
      },
    ],
  },
  [`${SERVER}/industry-pack-gate.ts::INDUSTRY_PACK_LAPSED_ERROR`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/industry-pack-gate.ts`,
        constant: "INDUSTRY_PACK_LAPSED_ERROR",
        take: "members",
      },
    ],
  },
  [`${SERVER}/industry-pack-routes.ts::result.error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/industry-packs.ts`,
        constant: "INDUSTRY_PACK_REFUSALS",
        take: "keys",
      },
    ],
  },
  [`${SERVER}/industry-pack-service.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refusal",
        argument: 0,
        files: [`${SERVER}/industry-pack-service.ts`],
      },
    ],
  },
  [`${SERVER}/industry-packs.ts::error`]: {
    occurrences: 2,
    sources: [
      {
        kind: "helper_argument",
        callee: "refused",
        argument: 0,
        files: [`${SERVER}/industry-packs.ts`],
      },
    ],
  },
  [`${RUNTIME}/inventory.ts::error`]: {
    occurrences: 1,
    sources: [
      {
        kind: "helper_argument",
        callee: "refusal",
        argument: 0,
        files: [`${RUNTIME}/inventory.ts`],
      },
    ],
  },
  // ── pack-erp-pharma (ADR-0533) ──
  [`${RUNTIME}/pharma-distribution.ts::code`]: {
    occurrences: 2,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/pharma-distribution.ts`,
        constant: "PHARMA_REFUSAL_STATUS",
        take: "keys",
      },
    ],
  },
  [`${RUNTIME}/pharma-scan-handler.ts::parsed.refusal`]: {
    occurrences: 1,
    sources: [
      { kind: "vocabulary", file: `${RUNTIME}/gs1.ts`, constant: "GS1_REFUSALS", take: "members" },
    ],
  },
  // Pack serialisation (ADR-0543).
  [`${RUNTIME}/pharma-serialisation.ts::code`]: {
    occurrences: 2,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/pharma-serialisation.ts`,
        constant: "PHARMA_SERIAL_REFUSAL_STATUS",
        take: "keys",
      },
    ],
  },
  // SSCC cases and pallets (ADR-0549).
  [`${RUNTIME}/pharma-aggregation.ts::code`]: {
    occurrences: 2,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/pharma-aggregation.ts`,
        constant: "PHARMA_AGGREGATION_REFUSAL_STATUS",
        take: "keys",
      },
    ],
  },
  // ── end pack-erp-pharma ──
  // Drug track-and-trace reporting (ADR-0543): the outbox routes' own codes.
  [`${SERVER}/track-trace-routes.ts::code`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/track-trace-routes.ts`,
        constant: "TRACK_TRACE_ROUTE_REFUSALS",
        take: "keys",
      },
    ],
  },
  [`${SERVER}/integrations-routes.ts::code`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/integrations-routes.ts`,
        constant: "INTEGRATION_ROUTE_REFUSALS",
        take: "keys",
      },
    ],
  },
  // ── a company's own email domain and SMS sender (ADR-0587) ──
  [`${SERVER}/message-sender-routes.ts::code`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${SERVER}/message-sender-routes.ts`,
        constant: "MESSAGE_SENDER_ROUTE_REFUSALS",
        take: "keys",
      },
    ],
  },
  // ── payroll (ADR-0606) ──
  // A module's refusal, prefixed: a run's documents, a settlement's payment file (ADR-0653) and the
  // end-of-service calculation relay a `PayrollRefusal` from @crossengin/payroll, whose codes are
  // `PAYROLL_REFUSAL_CODES`.
  [`${RUNTIME}/payroll-handler.ts::\`payroll_\${e.code}\``]: {
    occurrences: 2,
    sources: [
      {
        kind: "enumerated",
        codes: PAYROLL_MODULE_REFUSALS,
        reason: "a PayrollRefusal code, which the payment file can raise",
      },
    ],
  },
  // The guards' `refusal(status, error, detail)` and the effects' `PostingRefused`.
  [`${RUNTIME}/payroll.ts::error`]: {
    occurrences: 1,
    sources: [
      { kind: "helper_argument", callee: "refusal", argument: 1, files: [`${RUNTIME}/payroll.ts`] },
      {
        kind: "helper_argument",
        callee: "PostingRefused",
        argument: 1,
        files: [`${RUNTIME}/payroll.ts`],
        forwarding: {
          "`payroll_${e.code}`": "a PayrollRefusal code, enumerated at payroll-handler.ts' site",
        },
      },
    ],
  },
  // ── end payroll ──
  // ── pack-erp-pharma pharmacovigilance (ADR-0544) ──
  [`${RUNTIME}/pharmacovigilance.ts::code`]: {
    occurrences: 2,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/pharmacovigilance.ts`,
        constant: "PV_REFUSAL_STATUS",
        take: "keys",
      },
    ],
  },
  // ── end pharmacovigilance ──
  [`${RUNTIME}/stock-trace.ts::error`]: {
    occurrences: 2,
    sources: [
      {
        kind: "helper_argument",
        callee: "block",
        argument: 1,
        files: [`${RUNTIME}/stock-trace.ts`],
      },
    ],
  },
  [`${RUNTIME}/maker-checker.ts::MAKER_CHECKER_ERRORS.unverifiable`]: {
    occurrences: 6,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/maker-checker.ts`,
        constant: "MAKER_CHECKER_ERRORS",
        take: "values",
      },
    ],
  },
  [`${RUNTIME}/maker-checker.ts::MAKER_CHECKER_ERRORS.same_person`]: {
    occurrences: 4,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/maker-checker.ts`,
        constant: "MAKER_CHECKER_ERRORS",
        take: "values",
      },
    ],
  },
  [`${RUNTIME}/openapi-handler.ts::\`openapi_\${memo.refused.kind}\``]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/openapi.ts`,
        constant: "OPENAPI_REFUSALS",
        take: "members",
        prefix: "openapi_",
      },
    ],
  },
  [`${RUNTIME}/openapi.ts::{ type: "string", enum: [refusal.code] }`]: {
    occurrences: 1,
    sources: [
      {
        kind: "not_a_code",
        reason: "a JSON Schema describing a refusal body in the API description",
      },
    ],
  },
  [`${RUNTIME}/openapi.ts::{ type: "string", enum: [...listQueryRefusalCodes(cursorSealing)] }`]: {
    occurrences: 1,
    sources: [
      {
        kind: "not_a_code",
        reason:
          "a JSON Schema describing the list-query refusal body in the API description; invisible to this census until ADR-0660 fixed the lexer",
      },
    ],
  },
  [`${RUNTIME}/openapi.ts::{ type: "string" }`]: {
    occurrences: 1,
    sources: [
      {
        kind: "not_a_code",
        reason: "a JSON Schema describing a refusal body in the API description",
      },
    ],
  },
  [`${RUNTIME}/payment-allocation.ts::violation.code`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/payment-allocation.ts`,
        constant: "PAYMENT_ALLOCATION_REFUSAL_CODES",
        take: "members",
      },
    ],
  },
  [`${RUNTIME}/system-writer.ts::typeof error === "string" ? error : \`http_\${output.status.toString()}\``]:
    {
      occurrences: 1,
      sources: [
        {
          kind: "not_a_code",
          reason:
            "a job's record of the refusal it met, relayed to the job log and never to a browser",
        },
      ],
    },
  [`${RUNTIME}/write-guards.ts::childLockedError`]: {
    occurrences: 1,
    sources: [
      { kind: "property_values", property: "childLockedError" },
      {
        kind: "enumerated",
        codes: ["document_locked_lines"],
        reason: "the default when a spec names none",
      },
    ],
  },
  [`${RUNTIME}/write-guards.ts::lockedError`]: {
    // A locked document's edit, its delete, and a field filled or changed while locked (ADR-0507).
    occurrences: 3,
    sources: [
      { kind: "property_values", property: "lockedError" },
      {
        kind: "enumerated",
        codes: ["document_locked"],
        reason: "the default when a spec names none",
      },
    ],
  },
  [`${RUNTIME}/write-guards.ts::LIFECYCLE_STATE_ERRORS.create`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/write-guards.ts`,
        constant: "LIFECYCLE_STATE_ERRORS",
        take: "values",
      },
    ],
  },
  [`${RUNTIME}/write-guards.ts::LIFECYCLE_STATE_ERRORS.update`]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: `${RUNTIME}/write-guards.ts`,
        constant: "LIFECYCLE_STATE_ERRORS",
        take: "values",
      },
    ],
  },
  ["packages/api-gateway-runtime/src/problems.ts::spec.error"]: {
    occurrences: 1,
    sources: [
      {
        kind: "vocabulary",
        file: "packages/api-gateway-runtime/src/problems.ts",
        constant: "AI_PROVIDER_RESIDENCY_REFUSALS",
        take: "error_fields",
      },
    ],
  },
};

export interface RefusalCodeSite {
  readonly file: string;
  readonly line: number;
  /** Collapsed source text of the value, or `error` for a shorthand property. */
  readonly expression: string;
  /** The literal codes when the value is a literal or a ternary of literals; `null` when computed. */
  readonly codes: readonly string[] | null;
}

export interface RefusalCodeScan {
  readonly sites: readonly RefusalCodeSite[];
  readonly problemTypes: readonly string[];
  readonly filesScanned: number;
}

const CODE_SHAPE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const PROBLEM_URI = /"(https:\/\/crossengin\.(?:io|dev)\/(?:errors|problems)\/[a-z][a-z0-9-]*)"/g;

function filesUnder(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) filesUnder(abs, out);
    else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !/\.test\.tsx?$/.test(entry))
      out.push(abs);
  }
}

export interface ProducerSource {
  readonly file: string;
  readonly text: string;
}

/** The producing sources, workspace-relative. */
export function readRefusalProducers(): readonly ProducerSource[] {
  const absolute: string[] = [];
  for (const dir of REFUSAL_PRODUCER_DIRS) filesUnder(join(REPO_ROOT, dir), absolute);
  for (const file of REFUSAL_PRODUCER_FILES) absolute.push(join(REPO_ROOT, file));
  return absolute
    .map((abs) => ({
      file: abs
        .slice(REPO_ROOT.length + 1)
        .split("\\")
        .join("/"),
      text: readFileSync(abs, "utf8"),
    }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * The same text with every string and template body blanked (quotes and newlines kept), so a brace
 * or a key inside a string cannot be read as structure. Offsets are unchanged, so a value found in
 * the skeleton is read back from the original at the same place.
 */
export function blankStrings(code: string): string {
  const out: string[] = [];
  const blank = (c: string): string => (c === "\n" ? "\n" : " ");
  // Returns the index just past a string or template opened at `i`, blanking its body into `out`.
  const skipQuoted = (i: number): number => {
    const quote = code[i] ?? "";
    out.push(quote);
    let j = i + 1;
    while (j < code.length) {
      const c = code[j] ?? "";
      if (c === "\\") {
        out.push(" ", blank(code[j + 1] ?? ""));
        j += 2;
        continue;
      }
      if (c === quote) {
        out.push(quote);
        return j + 1;
      }
      if (quote === "`" && c === "$" && code[j + 1] === "{") {
        // A substitution is code with its own strings and braces; it is blanked as a unit, so a
        // backtick nested inside it cannot be read as the end of the outer template.
        out.push(" ", " ");
        let depth = 1;
        j += 2;
        while (j < code.length && depth > 0) {
          const d = code[j] ?? "";
          if (d === '"' || d === "'" || d === "`") {
            const mark = out.length;
            const next = skipQuoted(j);
            out.length = mark;
            for (let k = j; k < next; k += 1) out.push(blank(code[k] ?? ""));
            j = next;
            continue;
          }
          if (d === "{") depth += 1;
          else if (d === "}") depth -= 1;
          out.push(blank(d));
          j += 1;
        }
        continue;
      }
      out.push(blank(c));
      j += 1;
    }
    return j;
  };
  let i = 0;
  while (i < code.length) {
    const ch = code[i] ?? "";
    const next = code[i + 1] ?? "";
    if (ch === "/" && next !== "/" && next !== "*" && opensRegexLiteral(code, i)) {
      // A pattern is copied as blanks: it may hold a quote, which would otherwise open a string.
      out.push(" ");
      i += 1;
      let inClass = false;
      while (i < code.length && code[i] !== "\n") {
        const c = code[i] ?? "";
        out.push(" ");
        i += 1;
        if (c === "\\") {
          out.push(" ");
          i += 1;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipQuoted(i);
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

const OPEN = "([{";
const CLOSE = ")]}";

function enclosingBrace(skel: string, at: number): number | null {
  let depth = 0;
  for (let i = at - 1; i >= 0; i -= 1) {
    const c = skel[i] ?? "";
    if (CLOSE.includes(c)) depth += 1;
    else if (OPEN.includes(c)) {
      if (depth === 0) return c === "{" ? i : null;
      depth -= 1;
    }
  }
  return null;
}

function matchingBrace(skel: string, open: number): number {
  let depth = 0;
  for (let i = open; i < skel.length; i += 1) {
    const c = skel[i] ?? "";
    if (OPEN.includes(c)) depth += 1;
    else if (CLOSE.includes(c)) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return skel.length - 1;
}

/** The text of `[from, to)` at depth zero only, so a nested object's keys are not this object's. */
function topLevel(skel: string, from: number, to: number): string {
  let depth = 0;
  let out = "";
  for (let i = from; i < to; i += 1) {
    const c = skel[i] ?? "";
    if (OPEN.includes(c)) depth += 1;
    if (depth === 0) out += c;
    else out += c === "\n" ? "\n" : " ";
    if (CLOSE.includes(c)) depth -= 1;
  }
  return out;
}

function valueEnd(skel: string, from: number, limit: number): number {
  let depth = 0;
  for (let i = from; i < limit; i += 1) {
    const c = skel[i] ?? "";
    if (OPEN.includes(c)) depth += 1;
    else if (CLOSE.includes(c)) depth -= 1;
    else if (depth === 0 && (c === "," || c === ";")) return i;
  }
  return limit;
}

function literalCodes(expr: string): readonly string[] | null {
  const single = /^"([^"\\]*)"$/.exec(expr);
  if (single !== null) return CODE_SHAPE.test(single[1] ?? "") ? [single[1] ?? ""] : null;
  const ternary = /^[^"?]+\?\s*"([^"\\]*)"\s*:\s*"([^"\\]*)"$/.exec(expr);
  if (ternary !== null) {
    const codes = [ternary[1] ?? "", ternary[2] ?? ""];
    return codes.every((c) => CODE_SHAPE.test(c)) ? codes : null;
  }
  return null;
}

/** Every `error` value of a refusal body in one source, with the body test described above. */
export function scanRefusalSites(file: string, text: string): readonly RefusalCodeSite[] {
  const code = stripComments(text);
  const skel = blankStrings(code);
  const sites: RefusalCodeSite[] = [];
  const key = /(?<![\w.$])error\s*(:|,|\})/g;
  let m: RegExpExecArray | null;
  while ((m = key.exec(skel)) !== null) {
    const at = m.index;
    // A key sits right after `{` or `,`; anything else (`? error :`, `catch (error)`) is not one.
    if (!/[{,]\s*$/.test(skel.slice(Math.max(0, at - 40), at))) continue;
    const open = enclosingBrace(skel, at);
    if (open === null) continue;
    const close = matchingBrace(skel, open);
    const level = topLevel(skel, open + 1, close);
    // A type literal or interface body separates members with `;`; a value object never does.
    if (level.includes(";")) continue;
    // A destructuring pattern, not an object being built.
    if (/^\s*=(?!=|>)/.test(skel.slice(close + 1, close + 4))) continue;
    if (/\b(?:const|let|var)\s*$/.test(skel.slice(Math.max(0, open - 8), open))) continue;
    const hasDetail = /(?<![\w.$])detail\s*(?::|,|$)/.test(level.trim());
    const before = skel.slice(Math.max(0, open - 160), open);
    const placed =
      /(?:\b(?:body|extensions)\s*:|\bextensions\b[^=;{}]*=|\b\w+\(\s*[^,()]+(?:\([^()]*\))?\s*,)\s*$/.test(
        before,
      );
    if (!hasDetail && !placed) continue;
    const line = code.slice(0, at).split("\n").length;
    if (m[1] !== ":") {
      sites.push({ file, line, expression: "error", codes: null });
      continue;
    }
    const valueFrom = key.lastIndex;
    const end = valueEnd(skel, valueFrom, close);
    const expression = code.slice(valueFrom, end).replace(/\s+/g, " ").trim();
    sites.push({ file, line, expression, codes: literalCodes(expression) });
  }
  return sites;
}

/** The problem type URIs in scope and in the registry. */
export function scanProblemTypes(sources: readonly ProducerSource[]): readonly string[] {
  const out = new Set<string>();
  const registry = readFileSync(join(REPO_ROOT, PROBLEM_TYPE_REGISTRY_FILE), "utf8");
  for (const text of [registry, ...sources.map((s) => s.text)]) {
    for (const m of stripComments(text).matchAll(PROBLEM_URI)) out.add(m[1] ?? "");
  }
  return [...out].sort();
}

export function scanRefusalCodes(
  sources: readonly ProducerSource[] = readRefusalProducers(),
): RefusalCodeScan {
  const sites = sources.flatMap((s) => scanRefusalSites(s.file, s.text));
  return { sites, problemTypes: scanProblemTypes(sources), filesScanned: sources.length };
}

export type RefusalCensusFindingKind =
  | "undeclared_site"
  | "occurrences_mismatch"
  | "declaration_unused"
  | "vocabulary_unreadable"
  | "helper_uncalled"
  | "helper_argument_not_literal"
  | "property_unassigned"
  | "enumerated_unmatched";

export interface RefusalCensusFinding {
  readonly kind: RefusalCensusFindingKind;
  readonly key: string;
  readonly detail: string;
}

export interface RefusalCensus {
  /** Every code a refusal body can carry, sorted. */
  readonly codes: readonly string[];
  /** Every problem type URI, sorted. */
  readonly problemTypes: readonly string[];
  readonly findings: readonly RefusalCensusFinding[];
}

function readSource(file: string, sources: ReadonlyMap<string, string>): string | null {
  const known = sources.get(file);
  if (known !== undefined) return known;
  const abs = join(REPO_ROOT, file);
  return existsSync(abs) ? readFileSync(abs, "utf8") : null;
}

/** The initializer of `const <name>`, as `[start, end)` offsets into the stripped code. */
function initializerOf(
  code: string,
  skel: string,
  name: string,
): { start: number; end: number } | null {
  const decl = new RegExp(`\\bconst\\s+${name}\\b[^=]*=\\s*`).exec(skel);
  if (decl === null) return null;
  let start = decl.index + decl[0].length;
  const frozen = /^Object\.freeze\(\s*/.exec(skel.slice(start));
  if (frozen !== null) start += frozen[0].length;
  const first = skel[start] ?? "";
  if (first === '"') return { start, end: code.indexOf('"', start + 1) + 1 };
  if (first !== "[" && first !== "{") return null;
  return { start, end: matchingBrace(skel, start) + 1 };
}

function vocabularyCodes(
  source: Extract<RefusalCodeSource, { kind: "vocabulary" }>,
  sources: ReadonlyMap<string, string>,
): readonly string[] | null {
  const text = readSource(source.file, sources);
  if (text === null) return null;
  const code = stripComments(text);
  const skel = blankStrings(code);
  const span = initializerOf(code, skel, source.constant);
  if (span === null) return null;
  const body = code.slice(span.start, span.end);
  const bodySkel = skel.slice(span.start, span.end);
  let raw: string[];
  if (source.take === "members") {
    raw = [...body.matchAll(/"([^"\\]*)"/g)].map((m) => m[1] ?? "");
    // A spread of another vocabulary is followed wherever in scope that constant is declared.
    for (const spread of bodySkel.matchAll(/\.\.\.([A-Z][A-Z0-9_]*)/g)) {
      const name = spread[1] ?? "";
      const owner = [...sources.entries()].find(([, t]) =>
        new RegExp(`\\bconst\\s+${name}\\b`).test(t),
      );
      const spreadCodes =
        owner === undefined
          ? null
          : vocabularyCodes(
              { kind: "vocabulary", file: owner[0], constant: name, take: "members" },
              sources,
            );
      if (spreadCodes === null) return null;
      raw.push(...spreadCodes);
    }
  } else if (source.take === "error_fields") {
    raw = [...body.matchAll(/(?<![\w.$])error\s*:\s*"([^"\\]*)"/g)].map((m) => m[1] ?? "");
  } else {
    const level = topLevel(bodySkel, 1, bodySkel.length - 1);
    raw = [];
    const entry = /([A-Za-z_$][\w$]*|"[^"]*")\s*:\s*/g;
    let e: RegExpExecArray | null;
    while ((e = entry.exec(level)) !== null) {
      // `level` starts one character into the body, past the opening brace.
      const keyText = body.slice(e.index + 1, e.index + 1 + (e[1] ?? "").length).replace(/"/g, "");
      if (source.take === "keys") raw.push(keyText);
      else {
        const valueAt = e.index + 1 + e[0].length;
        const value = /^"([^"\\]*)"/.exec(body.slice(valueAt));
        if (value !== null) raw.push(value[1] ?? "");
      }
    }
  }
  const codes = raw.filter((c) => CODE_SHAPE.test(c)).map((c) => `${source.prefix ?? ""}${c}`);
  return codes.length > 0 ? codes : null;
}

/** The `argument`-th argument of each call to `callee` in `text`, as source text. */
function callArguments(text: string, callee: string, argument: number): readonly string[] {
  const code = stripComments(text);
  const skel = blankStrings(code);
  const out: string[] = [];
  const call = new RegExp(`(?<![\\w.$])(?:new\\s+)?${callee}\\s*\\(`, "g");
  let m: RegExpExecArray | null;
  while ((m = call.exec(skel)) !== null) {
    // A declaration (`function callee(`, `class X { constructor`) is not a call.
    if (/\bfunction\s*$/.test(skel.slice(Math.max(0, m.index - 12), m.index))) continue;
    const open = m.index + m[0].length - 1;
    const close = matchingBrace(skel, open);
    const args: string[] = [];
    let depth = 0;
    let from = open + 1;
    for (let i = open + 1; i < close; i += 1) {
      const c = skel[i] ?? "";
      if (OPEN.includes(c)) depth += 1;
      else if (CLOSE.includes(c)) depth -= 1;
      else if (c === "," && depth === 0) {
        args.push(code.slice(from, i).trim());
        from = i + 1;
      }
    }
    args.push(code.slice(from, close).trim());
    const arg = args[argument];
    if (arg !== undefined && arg !== "") out.push(arg);
  }
  return out;
}

function patternOf(expression: string): RegExp | null {
  if (!expression.startsWith("`")) return null;
  const inner = expression.slice(1, -1).split(/\$\{[^}]*\}/);
  return new RegExp(
    `^${inner.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[a-z0-9_]+")}$`,
  );
}

/**
 * Resolves every site to codes: a literal reads itself, a computed one reads its declaration, and
 * anything the declarations do not account for — in either direction — is a finding.
 */
export function resolveRefusalCensus(
  scan: RefusalCodeScan,
  producers: readonly ProducerSource[],
  declarations: Readonly<Record<string, RefusalCodeSourceDeclaration>> = REFUSAL_CODE_SOURCES,
): RefusalCensus {
  const sources = new Map(producers.map((p) => [p.file, p.text]));
  const codes = new Set<string>();
  const findings: RefusalCensusFinding[] = [];
  const seen = new Map<string, number>();
  for (const site of scan.sites) {
    if (site.codes !== null) {
      for (const c of site.codes) codes.add(c);
      continue;
    }
    const key = `${site.file}::${site.expression}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const [key, count] of seen) {
    const declaration = declarations[key];
    if (declaration === undefined) {
      findings.push({
        kind: "undeclared_site",
        key,
        detail: `a refusal body's \`error\` is computed here; declare in REFUSAL_CODE_SOURCES where its codes come from`,
      });
      continue;
    }
    if (declaration.occurrences !== count) {
      findings.push({
        kind: "occurrences_mismatch",
        key,
        detail: `declared ${declaration.occurrences.toString()} site(s), found ${count.toString()}`,
      });
    }
  }
  for (const [key, declaration] of Object.entries(declarations)) {
    if (!seen.has(key)) {
      findings.push({
        kind: "declaration_unused",
        key,
        detail: "no refusal body in scope carries this expression any more",
      });
      continue;
    }
    const file = key.slice(0, key.indexOf("::"));
    const expression = key.slice(key.indexOf("::") + 2);
    for (const source of declaration.sources) {
      switch (source.kind) {
        case "vocabulary": {
          const found = vocabularyCodes(source, sources);
          if (found === null) {
            findings.push({
              kind: "vocabulary_unreadable",
              key,
              detail: `${source.file}: \`${source.constant}\` is not a readable constant of codes (${source.take})`,
            });
          } else for (const c of found) codes.add(c);
          break;
        }
        case "helper_argument": {
          let calls = 0;
          for (const f of source.files) {
            const text = readSource(f, sources);
            if (text === null) continue;
            for (const arg of callArguments(text, source.callee, source.argument)) {
              calls += 1;
              if (source.forwarding?.[arg] !== undefined) continue;
              const literal = /^"([^"\\]*)"$/.exec(arg);
              if (literal === null || !CODE_SHAPE.test(literal[1] ?? "")) {
                findings.push({
                  kind: "helper_argument_not_literal",
                  key,
                  detail: `${f}: \`${source.callee}\` is called with ${arg} where a literal code is expected`,
                });
              } else codes.add(literal[1] ?? "");
            }
          }
          if (calls === 0) {
            findings.push({
              kind: "helper_uncalled",
              key,
              detail: `no call to \`${source.callee}\` in ${source.files.join(", ")}`,
            });
          }
          break;
        }
        case "property_values": {
          const assigned = new RegExp(`(?<![\\w.$])${source.property}\\s*:\\s*"([^"\\\\]*)"`, "g");
          let any = false;
          for (const p of producers) {
            for (const m of stripComments(p.text).matchAll(assigned)) {
              if (!CODE_SHAPE.test(m[1] ?? "")) continue;
              codes.add(m[1] ?? "");
              any = true;
            }
          }
          if (!any)
            findings.push({
              kind: "property_unassigned",
              key,
              detail: `no \`${source.property}: "…"\` in scope`,
            });
          break;
        }
        case "enumerated": {
          const pattern = patternOf(expression);
          const fileText = stripComments(readSource(file, sources) ?? "");
          for (const c of source.codes) {
            const matches = pattern !== null ? pattern.test(c) : fileText.includes(`"${c}"`);
            if (!matches) {
              findings.push({
                kind: "enumerated_unmatched",
                key,
                detail: `${c} neither matches the site's template nor appears as a literal in ${file}`,
              });
            } else codes.add(c);
          }
          break;
        }
        case "forwarded":
        case "not_a_code":
          break;
      }
    }
  }
  return { codes: [...codes].sort(), problemTypes: scan.problemTypes, findings };
}

/** The keys of `REFUSAL_CATALOG` in the catalog's source: quoted, one per entry, at the object's top level. */
export function readRefusalCatalogKeys(text: string): readonly string[] {
  const code = stripComments(text);
  const skel = blankStrings(code);
  const span = initializerOf(code, skel, "REFUSAL_CATALOG");
  if (span === null)
    throw new Error(`${REFUSAL_CATALOG_FILE}: REFUSAL_CATALOG is no longer an object literal`);
  const body = code.slice(span.start, span.end);
  const level = topLevel(skel.slice(span.start, span.end), 1, span.end - span.start - 1);
  const keys: string[] = [];
  // A key is quoted or a bare identifier: Prettier unquotes a key that needs no quotes (P3.7).
  for (const m of level.matchAll(/(?:^|[{,])\s*(?:"\s*"|([A-Za-z_$][\w$]*))\s*:/g)) {
    if (m[1] !== undefined) {
      keys.push(m[1]);
      continue;
    }
    // `level` starts one character into the body, past the opening brace.
    const quote = (m.index ?? 0) + 1 + m[0].indexOf('"');
    keys.push(body.slice(quote + 1, body.indexOf('"', quote + 1)));
  }
  if (keys.length === 0)
    throw new Error(`${REFUSAL_CATALOG_FILE}: REFUSAL_CATALOG parsed to no entries`);
  return keys;
}

export interface RefusalCatalogComparison {
  /** Emitted and not explained. */
  readonly missing: readonly string[];
  /** Explained and no longer emitted. */
  readonly stale: readonly string[];
  readonly duplicated: readonly string[];
}

export function compareRefusalCatalog(
  census: RefusalCensus,
  catalogKeys: readonly string[],
): RefusalCatalogComparison {
  const emitted = new Set([...census.codes, ...census.problemTypes]);
  const counted = new Map<string, number>();
  for (const k of catalogKeys) counted.set(k, (counted.get(k) ?? 0) + 1);
  return {
    missing: [...emitted].filter((c) => !counted.has(c)).sort(),
    stale: [...counted.keys()].filter((k) => !emitted.has(k)).sort(),
    duplicated: [...counted]
      .filter(([, n]) => n > 1)
      .map(([k]) => k)
      .sort(),
  };
}
