import { META_TABLES, instantRangeCheck } from "@crossengin/kernel/bootstrap";
import type { ColumnDefinition, TableDefinition } from "@crossengin/kernel/bootstrap";
import { describe, expect, it } from "vitest";

import {
  ADMISSION_VERDICTS,
  CANDIDATE_ORIGINS,
  CHECK_SHAPES,
  CHECK_SHAPE_COVERAGE,
  UNCONSTRAINED_WITHOUT_MODIFIER,
  WIDENING_IMPLICATIONS,
  WIDENING_PROOFS,
  admissionBlocks,
  admissionBlocksValues,
  admissionCastType,
  admissionRemedy,
  admissionVerdictIsActionable,
  classifyDeclaredCheck,
  declaredAdmissionChecks,
  formatCheckAdmissionSurvey,
  proveDeclarationWidens,
  proveWideningSafe,
  surveyCheckAdmission,
  type CheckAdmissionSurvey,
  type CheckShape,
} from "./check-admission.js";
import type { PgConnection } from "./connection.js";

const col = (over: Partial<ColumnDefinition> = {}): ColumnDefinition => ({
  name: "status",
  type: "TEXT",
  ...over,
});

const classify = (check: string, over: Partial<ColumnDefinition> = {}) =>
  classifyDeclaredCheck("meta.t", col({ check, ...over }));

describe("CHECK_SHAPES and CHECK_SHAPE_COVERAGE", () => {
  it("names the five shapes", () => {
    expect(CHECK_SHAPES).toEqual([
      "value_set",
      "bounded_range",
      "pattern",
      "session_setting",
      "unclassified",
    ]);
  });

  it("is a total map, so a sixth shape cannot inherit an answer", () => {
    // The point of the map over a switch: adding a member to CHECK_SHAPES without saying what its
    // candidates are worth is a compile error. This asserts the runtime half of that.
    expect(Object.keys(CHECK_SHAPE_COVERAGE).sort()).toEqual([...CHECK_SHAPES].sort());
  });

  it("gives every shape a non-empty reason that is not its own key", () => {
    for (const shape of CHECK_SHAPES) {
      const entry = CHECK_SHAPE_COVERAGE[shape];
      expect(entry.reason.length).toBeGreaterThan(20);
      expect(entry.reason).not.toBe(shape);
    }
  });

  it("marks exactly one shape complete and exactly one a probe", () => {
    // The distinction is the map's whole content: a value set's declared list is the domain, so a
    // pass is a proof; a range's boundary is one candidate, so a pass is not.
    const complete = CHECK_SHAPES.filter((s) => CHECK_SHAPE_COVERAGE[s].candidates === "complete");
    const probe = CHECK_SHAPES.filter((s) => CHECK_SHAPE_COVERAGE[s].candidates === "probe");
    expect(complete).toEqual(["value_set"]);
    expect(probe).toEqual(["bounded_range"]);
  });
});

describe("admissionCastType", () => {
  it("passes an unmodified type through verbatim", () => {
    for (const t of ["TEXT", "INTEGER", "BIGINT", "JSONB", "TIMESTAMPTZ"]) {
      expect(admissionCastType(t)).toBe(t);
    }
  });

  it("drops a modifier only where the unmodified form constrains nothing", () => {
    expect(admissionCastType("NUMERIC(12, 6)")).toBe("NUMERIC");
    expect(admissionCastType("NUMERIC(5,4)")).toBe("NUMERIC");
    expect(admissionCastType("VARCHAR(8)")).toBe("VARCHAR");
  });

  it("refuses CHAR(n), because unmodified `character` is `character(1)`", () => {
    // Measured: `'abcdef'::character` is `'a'`. A candidate cast through it is a different value,
    // so every verdict about it would be about something nobody declared. The refusal is latent —
    // every CHAR column in the catalog carries a pattern check, which yields no candidate — which
    // is exactly when it is cheap to make.
    expect(admissionCastType("CHAR(64)")).toBeNull();
    expect(admissionCastType("CHAR(3)")).toBeNull();
    expect(admissionCastType("CHARACTER(2)")).toBeNull();
  });

  it("refuses an infix modifier rather than stripping a suffix off it", () => {
    // A suffix strip would yield `TIMESTAMP(3) WITH TIME`, which is not a type at all.
    expect(admissionCastType("TIMESTAMP(3) WITH TIME ZONE")).toBeNull();
    expect(admissionCastType("TIME(3) WITHOUT TIME ZONE")).toBeNull();
  });

  it("refuses a modified type whose base is not on the allow-list", () => {
    expect(admissionCastType("BIT(4)")).toBeNull();
    expect(UNCONSTRAINED_WITHOUT_MODIFIER).toEqual([
      "numeric",
      "decimal",
      "varchar",
      "character varying",
    ]);
  });
});

describe("classifyDeclaredCheck: value sets", () => {
  it("reads a plain IN list as the complete domain", () => {
    const d = classify("status IN ('a', 'b', 'c')");
    expect(d?.shape).toBe("value_set");
    expect(d?.candidates.map((c) => c.value)).toEqual(["a", "b", "c"]);
    expect(d?.candidates.every((c) => c.origin === "declared_member")).toBe(true);
  });

  it("reads a numeric IN list, which a quote-strip parser would not", () => {
    // `meta.rate_limit_policies.response_code` is the one catalogued member, and a parser that
    // stripped single quotes would read its items as empty strings.
    const d = classify("response_code IN (429, 503)", { name: "response_code", type: "INTEGER" });
    expect(d?.shape).toBe("value_set");
    expect(d?.candidates.map((c) => c.value)).toEqual(["429", "503"]);
  });

  it("accepts an `IS NULL OR` prefix and derives the same candidates", () => {
    // The prefix is redundant — `coalesce(E, true)` already gives NULL the pass a CHECK gives it,
    // so `col IS NULL OR col IN (…)` and `col IN (…)` are equivalent as constraints. It is matched
    // rather than refused because 29 catalogued checks carry it.
    const withGuard = classify("status IS NULL OR status IN ('a', 'b')");
    const without = classify("status IN ('a', 'b')");
    expect(withGuard?.shape).toBe("value_set");
    expect(withGuard?.candidates).toEqual(without?.candidates);
  });

  it("refuses an `IS NULL OR` guard naming a different column", () => {
    // `other IS NULL OR status IN (…)` is a two-column expression wearing the one-column shape, and
    // the probe subquery supplies only `status`.
    expect(classify("other IS NULL OR status IN ('a')")?.shape).toBe("unclassified");
  });

  it("reads an equality as a value set of one", () => {
    // The catalogued member is `webhook_endpoints.signing_algorithm`, and it is in the class for the
    // same reason: the day its contract gains a second member, every existing `=` refuses the new one.
    const d = classify("signing_algorithm = 'hmac-sha256'", { name: "signing_algorithm" });
    expect(d?.shape).toBe("value_set");
    expect(d?.candidates.map((c) => c.value)).toEqual(["hmac-sha256"]);
  });

  it("unescapes a doubled quote in a literal", () => {
    expect(classify("status IN ('it''s')")?.candidates.map((c) => c.value)).toEqual(["it's"]);
  });

  it("refuses an IN list whose items it cannot read, rather than guessing", () => {
    const d = classify("status IN ('a', upper('b'))");
    expect(d?.shape).toBe("unclassified");
    expect(d?.candidates).toEqual([]);
  });

  it("makes a value set unaskable when its declared type has no safe cast", () => {
    const d = classify("currency IN ('USD', 'EUR')", { name: "currency", type: "CHAR(3)" });
    expect(d?.shape).toBe("value_set");
    expect(d?.castType).toBeNull();
    expect(d?.candidates).toEqual([]);
    expect(d?.detail).toContain("cast");
  });
});

describe("classifyDeclaredCheck: ranges, patterns and the rest", () => {
  it("takes the inclusive boundary of >= and <=", () => {
    expect(classify("revision >= 1", { name: "revision", type: "INTEGER" })?.candidates).toEqual([
      { value: "1", origin: "declared_boundary" },
    ]);
    expect(classify("ratio <= 10", { name: "ratio", type: "INTEGER" })?.candidates).toEqual([
      { value: "10", origin: "declared_boundary" },
    ]);
  });

  it("takes both boundaries of a BETWEEN, which admits them inclusively", () => {
    const d = classify("rate BETWEEN 0 AND 1", { name: "rate", type: "NUMERIC(5,4)" });
    expect(d?.shape).toBe("bounded_range");
    expect(d?.candidates.map((c) => c.value)).toEqual(["0", "1"]);
  });

  it("yields no candidate for a strict bound, and says why", () => {
    // `col > 0` does not admit 0, and the smallest value it does admit depends on the type's
    // granularity — which this module deliberately does not model. 11 catalogued checks.
    const d = classify("amount_cents > 0", { name: "amount_cents", type: "BIGINT" });
    expect(d?.shape).toBe("bounded_range");
    expect(d?.candidates).toEqual([]);
    expect(d?.detail).toContain("granularity");
  });

  it("classifies a pattern and derives nothing from it", () => {
    const d = classify("incident_id ~ '^INC-[0-9]{4}$'", { name: "incident_id" });
    expect(d?.shape).toBe("pattern");
    expect(d?.candidates).toEqual([]);
  });

  it("classifies a platform-write grant as a session setting, not a value constraint", () => {
    // It constrains a GUC, so a write it refuses is an authorization refusal. Checked before every
    // other shape, since the expression also contains an equality.
    const d = classify(
      "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
    );
    expect(d?.shape).toBe("session_setting");
  });

  it("returns null for a column with no check at all", () => {
    expect(classifyDeclaredCheck("meta.t", col())).toBeNull();
  });

  it("reports a compound or cross-column expression as unclassified, with its text", () => {
    for (const e of [
      "year_available >= 2024 AND year_available <= 2100",
      "remaining_cents >= 0 AND remaining_cents <= amount_cents",
      "char_length(record_id) BETWEEN 1 AND 200",
    ]) {
      const d = classify(e, { name: e.split(/[\s(]/)[0] ?? "x", type: "INTEGER" });
      expect(d?.shape).toBe("unclassified");
      expect(d?.expression).toBe(e);
    }
  });
});

describe("declaredAdmissionChecks over the real catalog", () => {
  const all = META_TABLES.flatMap((t) => declaredAdmissionChecks(t));

  it("classifies every declared column CHECK with no shape left over", () => {
    expect(all.length).toBeGreaterThan(700);
    const byShape = new Map<CheckShape, number>();
    for (const d of all) byShape.set(d.shape, (byShape.get(d.shape) ?? 0) + 1);
    expect([...byShape.keys()].sort()).toEqual(
      CHECK_SHAPES.filter((s) => s !== "session_setting").sort(),
    );
    // Vacuity floors rather than exact counts: the figures move every time a table lands, and a
    // scan that stopped matching would report everything unclassified.
    expect(byShape.get("value_set") ?? 0).toBeGreaterThan(250);
    expect(byShape.get("bounded_range") ?? 0).toBeGreaterThan(200);
    expect(byShape.get("pattern") ?? 0).toBeGreaterThan(150);
  });

  it("leaves only a small, bounded tail unclassified", () => {
    // The tail is compound ranges, cross-column comparisons and function-wrapped expressions. A
    // ceiling rather than a floor, because the dangerous direction is the parser quietly giving up.
    //
    // ADR-0402 gave 37 columns a **compound** instant range (`col >= A AND col < B`), which this
    // taxonomy deliberately leaves unclassified — the test above pins
    // `year_available >= 2024 AND year_available <= 2100` the same way. Raising the ceiling to
    // absorb them would weaken the fence for everything it was protecting, so the tail is
    // **explained** instead: the instant-range members are subtracted by equality against the
    // catalog's own helper (not a regex over the expression), and what is left is held at the
    // original bound. So a parser that quietly gave up is still caught at 25.
    const unclassified = all.filter((d) => d.shape === "unclassified");
    const instantRanges = unclassified.filter((d) => d.expression === instantRangeCheck(d.column));
    // 37 from ADR-0402, plus ADR-0464's four on `meta.access_requests`, plus ADR-0481's two on
    // `meta.audit_integrity_verdicts` (`verified_at`, `created_at`), plus ADR-0477's nine on
    // `meta.gdpr_deletion_requests`, plus ADR-0486's `meta.incidents.external_comms_attested_at`, plus
    // ADR-0502's `agent_proposals.expires_at`/`decided_at` and `agent_runs.finished_at`, plus
    // ADR-0524's `billing_subscriptions.lapsed_at`/`stripe_event_at` and ADR-0525's three on
    // `meta.billing_trial_starts` (`next_attempt_at`, `created_at`, `updated_at`), plus ADR-0572's four
    // on `meta.user_phone_verifications` (`code_expires_at`, `last_sent_at`, `send_window_started_at`,
    // `confirmed_at`), plus ADR-0595's `subject_access_requests.deadline_extended_at`, plus ADR-0600's
    // `subject_access_requests.extension_notice_queued_at`, plus ADR-0621's
    // `subject_erasure_retentions.retain_until`, plus ADR-0629's
    // `subject_erasure_retention_periods.set_at`, plus ADR-0638's
    // `subject_erasure_retentions.closed_at`, plus ADR-0659's
    // `subject_access_requests.late_answer_reported_at`.
    expect(instantRanges.length).toBe(71);
    // ADR-0464's six text-length bounds use the catalog's `char_length(x) BETWEEN …` idiom, which
    // this taxonomy leaves unclassified like the nine siblings already in the tail. Named rather
    // than absorbed into the ceiling, so the fence still holds at 25 for everything else.
    const accessRequestLengths = unclassified.filter(
      (d) =>
        d.table === "meta.access_requests" &&
        d.expression !== instantRangeCheck(d.column) &&
        d.expression.startsWith(`char_length(${d.column})`),
    );
    expect(accessRequestLengths.map((d) => d.column).sort()).toEqual([
      "company_name",
      "contact_name",
      "decision_reason",
      "email",
      "message",
      "terms_version",
    ]);
    // ADR-0477's four non-empty-text checks on `meta.gdpr_deletion_requests`, named for the same
    // reason.
    const deletionRequestLengths = unclassified.filter(
      (d) =>
        d.table === "meta.gdpr_deletion_requests" &&
        d.expression === `char_length(${d.column}) >= 1`,
    );
    expect(deletionRequestLengths.map((d) => d.column).sort()).toEqual([
      "deadline_extension_reason",
      "deferral_reason",
      "last_attempt_refusal",
      "rejected_reason",
      "verified_by",
    ]);
    // ADR-0486's two on the incident's external-communication attestation, named for the same reason.
    const incidentAttestationLengths = unclassified.filter(
      (d) => d.table === "meta.incidents" && d.expression.startsWith(`char_length(${d.column})`),
    );
    expect(incidentAttestationLengths.map((d) => d.column).sort()).toEqual([
      "external_comms_attested_by",
      "external_comms_reference",
    ]);
    // ADR-0490's single sign-on tables: length bounds and the array checks (cardinality, and `openid`/`email` membership), named for the same reason.
    const ssoChecks = unclassified.filter(
      (d) => d.table === "meta.tenant_oidc_providers" || d.table === "meta.tenant_oidc_subjects",
    );
    expect(ssoChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.tenant_oidc_providers.allowed_email_domains",
      "meta.tenant_oidc_providers.client_id",
      "meta.tenant_oidc_providers.scopes",
      "meta.tenant_oidc_providers.updated_by",
      "meta.tenant_oidc_subjects.issuer",
      "meta.tenant_oidc_subjects.subject",
    ]);
    // ADR-0576's SAML tables, for the same reason: length bounds and array cardinalities. ADR-0581
    // adds two more length bounds on the subject link (`name_id_format`, `session_index`); its
    // service-provider key and logout-URL columns are patterns, so they are classified.
    const samlChecks = unclassified.filter((d) => d.table.startsWith("meta.tenant_saml_"));
    expect(samlChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.tenant_saml_providers.allowed_email_domains",
      "meta.tenant_saml_providers.certificates",
      "meta.tenant_saml_providers.idp_entity_id",
      "meta.tenant_saml_providers.updated_by",
      "meta.tenant_saml_subjects.idp_entity_id",
      "meta.tenant_saml_subjects.name_id",
      "meta.tenant_saml_subjects.name_id_format",
      "meta.tenant_saml_subjects.session_index",
    ]);
    // ADR-0501/ADR-0502's agent tables: length bounds, array cardinalities and JSON shapes, named
    // for the same reason (they landed without this line, so the fence was red until ADR-0504).
    const agentChecks = unclassified.filter(
      (d) => d.table.startsWith("meta.agent") && d.expression !== instantRangeCheck(d.column),
    );
    expect(agentChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.agent_proposals.body",
      "meta.agent_proposals.decided_by",
      "meta.agent_proposals.decision_note",
      "meta.agent_proposals.entity",
      "meta.agent_proposals.operation_id",
      "meta.agent_proposals.params",
      "meta.agent_proposals.rationale",
      "meta.agent_proposals.result_error",
      "meta.agent_proposals.result_record_id",
      "meta.agent_proposals.transition",
      "meta.agent_runs.actions",
      "meta.agent_runs.requested_by",
      "meta.agent_runs.stop_reason",
      "meta.agent_runs.summary",
      "meta.agents.automatic_writes",
      "meta.agents.created_by",
      "meta.agents.description",
      "meta.agents.instructions",
      "meta.agents.name",
      "meta.agents.primary_role",
      "meta.agents.secondary_roles",
      "meta.agents.updated_by",
    ]);
    // ADR-0523's length checks on an industry-pack change's actor and reason, named for the same reason.
    const packChecks = unclassified.filter((d) => d.table === "meta.tenant_industry_packs");
    expect(packChecks.map((d) => d.column).sort()).toEqual(["changed_by", "reason"]);
    // ADR-0487's two non-empty checks on `meta.files`' owner columns, named for the same reason.
    const fileOwnerLengths = unclassified.filter(
      (d) => d.table === "meta.files" && d.expression === `char_length(${d.column}) >= 1`,
    );
    expect(fileOwnerLengths.map((d) => d.column).sort()).toEqual(["owner_entity", "owner_field"]);
    // ADR-0524/ADR-0525's module-billing columns: the subscription lines' array shape and the
    // trial step's text bounds, named for the same reason.
    const moduleBillingChecks = unclassified.filter(
      (d) =>
        (d.table === "meta.billing_subscriptions" || d.table === "meta.billing_trial_starts") &&
        d.expression !== instantRangeCheck(d.column),
    );
    expect(moduleBillingChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.billing_subscriptions.lines",
      "meta.billing_trial_starts.last_error",
      "meta.billing_trial_starts.stripe_customer_id",
      "meta.billing_trial_starts.stripe_subscription_id",
    ]);
    // ADR-0530/ADR-0531's e-invoicing tables: text-length bounds and the messages array shape,
    // named for the same reason.
    const einvoiceChecks = unclassified.filter((d) => d.table.startsWith("meta.einvoice_"));
    expect(einvoiceChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.einvoice_documents.authority_xml",
      "meta.einvoice_documents.created_by",
      "meta.einvoice_documents.document_xml",
      "meta.einvoice_documents.last_failure",
      "meta.einvoice_documents.messages",
      "meta.einvoice_documents.source_id",
      "meta.einvoice_documents.source_number",
      "meta.einvoice_units.created_by",
      "meta.einvoice_units.egs_serial",
      "meta.einvoice_units.endpoint",
    ]);
    // ADR-0577's received supplier e-invoices: text-length bounds and the checks array shape, named
    // for the same reason.
    const receivedChecks = unclassified.filter((d) => d.table === "meta.received_einvoices");
    expect(receivedChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.received_einvoices.bill_id",
      "meta.received_einvoices.checks",
      "meta.received_einvoices.content",
      "meta.received_einvoices.document_number",
      "meta.received_einvoices.document_uuid",
      "meta.received_einvoices.received_by",
      "meta.received_einvoices.supplier_name",
      "meta.received_einvoices.supplier_tax_id",
    ]);
    // ADR-0543's track-and-trace tables: text-length bounds and the messages array shape, named for
    // the same reason.
    const trackTraceChecks = unclassified.filter((d) => d.table.startsWith("meta.track_trace_"));
    expect(trackTraceChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.track_trace_connections.created_by",
      "meta.track_trace_connections.endpoint",
      "meta.track_trace_events.authority_reference",
      "meta.track_trace_events.content_type",
      "meta.track_trace_events.dedupe_key",
      "meta.track_trace_events.messages",
      "meta.track_trace_events.payload",
      "meta.track_trace_events.source_entity",
      "meta.track_trace_events.source_id",
    ]);
    // ADR-0567's outbound-integration columns: the sealed values and the actor are `char_length >= 1`,
    // and a delivery's event name is a `BETWEEN` length bound — named, not absorbed into the ceiling.
    const integrationChecks = unclassified.filter(
      (d) => d.table === "meta.webhook_endpoints" || d.table === "meta.webhook_deliveries",
    );
    expect(integrationChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.webhook_deliveries.event",
      "meta.webhook_endpoints.created_by",
      "meta.webhook_endpoints.previous_secret_sealed",
      "meta.webhook_endpoints.secret_sealed",
      "meta.webhook_endpoints.url_sealed",
    ]);
    // ADR-0566's team chat: the text bounds on a channel's topic, a record discussion's id, a
    // channel's creator, a message's body and its mention bound, named for the same reason; and
    // ADR-0574's byte-length bound on a message's search word.
    const chatChecks = unclassified.filter((d) => d.table.startsWith("meta.chat_"));
    expect(chatChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.chat_channels.created_by",
      "meta.chat_channels.record_id",
      "meta.chat_channels.topic",
      "meta.chat_message_terms.term",
      "meta.chat_messages.body",
      "meta.chat_messages.mentions",
    ]);
    // ADR-0575's SCIM connection and links: text bounds on the default role, the actor columns and
    // the provider's own userName, externalId and names, named for the same reason; and ADR-0580's
    // groups and their role mappings — text bounds, and the cardinality of a member's group roles.
    // ADR-0602 adds the case-folded display name key's length bound.
    const scimChecks = unclassified.filter((d) => d.table.startsWith("meta.scim_"));
    expect(scimChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.scim_connections.created_by",
      "meta.scim_connections.default_role",
      "meta.scim_connections.updated_by",
      "meta.scim_group_roles.created_by",
      "meta.scim_group_roles.match_value",
      "meta.scim_group_roles.role",
      "meta.scim_group_roles.updated_by",
      "meta.scim_groups.display_name",
      "meta.scim_groups.display_name_key",
      "meta.scim_groups.external_id",
      "meta.scim_users.external_id",
      "meta.scim_users.family_name",
      "meta.scim_users.given_name",
      "meta.scim_users.group_roles",
      "meta.scim_users.user_name",
    ]);
    // ADR-0578's saved reports: text-length bounds on the name, description and actors, and the
    // definition's JSON shape, named for the same reason.
    const savedReportChecks = unclassified.filter((d) => d.table === "meta.saved_reports");
    expect(savedReportChecks.map((d) => d.column).sort()).toEqual([
      "definition",
      "description",
      "name",
      "owner_id",
      "updated_by",
    ]);
    // ADR-0582's schedules, runs and deliveries: text bounds on the zone, the actors and the stored
    // result, the recipient cap and the body's size, named for the same reason.
    const reportScheduleChecks = unclassified.filter((d) =>
      d.table.startsWith("meta.saved_report_"),
    );
    expect(reportScheduleChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.saved_report_deliveries.csv_body",
      "meta.saved_report_deliveries.locale",
      "meta.saved_report_deliveries.recipient_id",
      "meta.saved_report_runs.owner_id",
      "meta.saved_report_runs.refusal_detail",
      "meta.saved_report_runs.requested_by",
      "meta.saved_report_schedules.created_by",
      "meta.saved_report_schedules.recipients",
      "meta.saved_report_schedules.time_zone",
      "meta.saved_report_schedules.updated_by",
    ]);
    // ADR-0587's message senders: text-length bounds on the address, name, reply-to, sealed token and
    // actor, named for the same reason.
    const messageSenderChecks = unclassified.filter(
      (d) => d.table === "meta.tenant_message_senders",
    );
    expect(messageSenderChecks.map((d) => d.column).sort()).toEqual([
      "email_from_address",
      "email_from_name",
      "email_reply_to",
      "sms_subaccount_token_sealed",
      "updated_by",
    ]);
    // ADR-0604's payment-gateway connections: the last sync's refusal sentence and the actor, named for
    // the same reason, and ADR-0658's pending payout items' JSON shape.
    const paymentGatewayChecks = unclassified.filter(
      (d) => d.table === "meta.tenant_payment_gateways",
    );
    expect(paymentGatewayChecks.map((d) => d.column).sort()).toEqual([
      "created_by",
      "last_sync_error",
      "payout_items_pending",
    ]);
    // ADR-0630's dispute ledger: the fee entry id's text bound, named for the same reason, and
    // ADR-0649's fee return entry id beside it, and ADR-0664's fee payout moves' JSON shape.
    const disputeChecks = unclassified.filter((d) => d.table === "meta.payment_gateway_disputes");
    expect(disputeChecks.map((d) => d.column).sort()).toEqual([
      "fee_journal_entry_id",
      "fee_payout_moves",
      "fee_reversal_journal_entry_id",
    ]);
    // ADR-0595's subject-access request: the extension reason's text bound, named for the same reason.
    const subjectAccessRequestChecks = unclassified.filter(
      (d) =>
        d.table === "meta.subject_access_requests" && d.expression !== instantRangeCheck(d.column),
    );
    expect(subjectAccessRequestChecks.map((d) => d.column).sort()).toEqual([
      "deadline_extension_reason",
    ]);
    // ADR-0616's bank-feed tables: text-length bounds and the result's JSON shape, named for the
    // same reason; ADR-0631 added the failed revocation's error text.
    const bankFeedChecks = unclassified.filter((d) => d.table.startsWith("meta.bank_feed_"));
    expect(bankFeedChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.bank_feed_accounts.bank_account_id",
      "meta.bank_feed_accounts.created_by",
      "meta.bank_feed_accounts.last_result",
      "meta.bank_feed_accounts.stop_reason",
      "meta.bank_feed_accounts.sync_state",
      "meta.bank_feed_connections.created_by",
      "meta.bank_feed_connections.revocation_last_error",
      "meta.bank_feed_connections.status_reason",
    ]);
    // ADR-0621's scheduled deletions: the record id's and the last error's text bounds, named for the
    // same reason.
    const retentionChecks = unclassified.filter(
      (d) =>
        d.table === "meta.subject_erasure_retentions" &&
        d.expression !== instantRangeCheck(d.column),
    );
    // ADR-0629 added the claim's holder, bounded the same way, and ADR-0638 the reason a row was
    // closed.
    expect(retentionChecks.map((d) => d.column).sort()).toEqual([
      "claimed_by",
      "close_reason",
      "last_error",
      "record_id",
    ]);
    // ADR-0624's device tokens, named for the same reason.
    const deviceTokenChecks = unclassified.filter(
      (d) => d.table === "meta.notification_device_tokens",
    );
    expect(deviceTokenChecks.map((d) => d.column).sort()).toEqual(["label", "token"]);
    // ADR-0628's declared-report slots and deliveries: text-length bounds on the claim, the
    // destination and the stored result, named for the same reason.
    const declaredReportChecks = unclassified.filter((d) =>
      d.table.startsWith("meta.declared_report_"),
    );
    expect(declaredReportChecks.map((d) => `${d.table}.${d.column}`).sort()).toEqual([
      "meta.declared_report_deliveries.delivery_key",
      "meta.declared_report_deliveries.destination",
      "meta.declared_report_deliveries.locale",
      "meta.declared_report_deliveries.recipient_id",
      "meta.declared_report_deliveries.result_json",
      "meta.declared_report_slots.claimed_by",
    ]);
    expect(
      unclassified.length -
        declaredReportChecks.length -
        retentionChecks.length -
        paymentGatewayChecks.length -
        disputeChecks.length -
        deviceTokenChecks.length -
        bankFeedChecks.length -
        subjectAccessRequestChecks.length -
        messageSenderChecks.length -
        savedReportChecks.length -
        reportScheduleChecks.length -
        integrationChecks.length -
        chatChecks.length -
        scimChecks.length -
        trackTraceChecks.length -
        einvoiceChecks.length -
        receivedChecks.length -
        instantRanges.length -
        fileOwnerLengths.length -
        accessRequestLengths.length -
        deletionRequestLengths.length -
        incidentAttestationLengths.length -
        ssoChecks.length -
        samlChecks.length -
        agentChecks.length -
        packChecks.length -
        moduleBillingChecks.length,
    ).toBeLessThan(25);
  });

  it("never derives a candidate it cannot cast", () => {
    // The two halves of the cast rule must agree: a refused cast type must leave no candidate
    // behind, or the survey would interpolate `null` into a probe.
    for (const d of all) {
      if (d.castType === null) expect(d.candidates).toEqual([]);
    }
  });

  it("derives a candidate for every value set it classified", () => {
    const sets = all.filter((d) => d.shape === "value_set" && d.castType !== null);
    expect(sets.length).toBeGreaterThan(250);
    for (const d of sets) expect(d.candidates.length).toBeGreaterThan(0);
  });

  it("names every candidate origin from the declared vocabulary", () => {
    for (const d of all) {
      for (const c of d.candidates) expect(CANDIDATE_ORIGINS).toContain(c.origin);
    }
  });
});

// A fake that answers the statements the survey really issues and **throws on anything else**
// (ADR-0350's rule). An empty `{rows: []}` fallback would read as `table_absent` for a statement
// whose shape later changed, so every assertion about what the survey *found* would pass vacuously
// while reporting that the catalog had not been applied.
interface FakeOptions {
  readonly checks?: readonly {
    readonly table: string;
    readonly name: string;
    readonly expression: string | null;
    readonly columns: readonly string[];
  }[];
  readonly columns?: readonly { readonly table: string; readonly column: string }[];
  /** value -> admits, consulted per evaluation by the bound parameters. */
  readonly admits?: (constraint: string, value: string) => boolean;
  readonly throwOnEval?: string;
  readonly throwOnCatalog?: boolean;
  readonly visibility?: Record<string, unknown>;
  readonly violatingRows?: number;
}

function fakeDb(opts: FakeOptions = {}): { conn: PgConnection; sql: string[] } {
  const sql: string[] = [];
  const run = async (
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> => {
    sql.push(text.trim());
    const rows = (r: Record<string, unknown>[]) => ({ rows: r, rowCount: r.length });
    if (
      /^(SET TRANSACTION READ ONLY|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(
        text.trim(),
      )
    ) {
      return rows([]);
    }
    if (text.includes("pg_get_expr(con.conbin")) {
      if (opts.throwOnCatalog === true) throw new Error("connection refused");
      return rows(
        (opts.checks ?? []).map((c) => ({
          table_name: c.table,
          constraint_name: c.name,
          expression: c.expression,
          columns: c.columns,
        })),
      );
    }
    if (text.includes("format_type(a.atttypid")) {
      return rows(
        (opts.columns ?? []).map((c) => ({ table_name: c.table, column_name: c.column })),
      );
    }
    if (text.includes("relrowsecurity")) {
      return rows(opts.visibility === undefined ? [] : [opts.visibility]);
    }
    if (text.includes("coalesce(") && text.includes("VALUES")) {
      const constraint = text.slice(text.indexOf("coalesce("));
      if (opts.throwOnEval !== undefined && constraint.includes(opts.throwOnEval)) {
        const err = new Error("operator does not exist: text = integer");
        (err as Error & { code?: string }).code = "42883";
        throw err;
      }
      const out: Record<string, unknown>[] = [];
      for (let i = 0; i < (params ?? []).length; i += 2) {
        const ord = (params ?? [])[i];
        const value = String((params ?? [])[i + 1]);
        out.push({ ord, admits: opts.admits?.(constraint, value) ?? true });
      }
      return rows(out);
    }
    if (text.includes("count(*)")) {
      return rows([{ n: opts.violatingRows ?? 0 }]);
    }
    throw new Error(`fake asked a statement it cannot serve: ${text.trim().slice(0, 120)}`);
  };
  const conn: PgConnection = {
    query: run as PgConnection["query"],
    transaction: async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> => fn(conn),
    withAdvisoryLock: async <T>(_k: bigint, fn: () => Promise<T>): Promise<T> => fn(),
    close: async (): Promise<void> => undefined,
  };
  return { conn, sql };
}

const table = (check: string, over: Partial<ColumnDefinition> = {}): TableDefinition => ({
  schema: "meta",
  name: "t",
  columns: [col({ check, ...over })],
});

describe("surveyCheckAdmission", () => {
  const live = {
    checks: [
      {
        table: "t",
        name: "t_status_check",
        expression: "(status = ANY (ARRAY['a'::text]))",
        columns: ["status"],
      },
    ],
    columns: [{ table: "t", column: "status" }],
  };

  it("admits when every declared candidate is admitted", async () => {
    const { conn } = fakeDb({ ...live, admits: () => true });
    const s = await surveyCheckAdmission(conn, {
      schema: "meta",
      tables: [table("status IN ('a', 'b')")],
    });
    expect(s.findings[0]?.verdict).toBe("admits");
    expect(s.refusing).toEqual([]);
    expect(s.complete).toBe(true);
  });

  it("refuses, naming the values and the constraint that refused them", async () => {
    const { conn } = fakeDb({ ...live, admits: (_c, v) => v === "a" });
    const s = await surveyCheckAdmission(conn, {
      schema: "meta",
      tables: [table("status IN ('a', 'b', 'c')")],
    });
    const f = s.findings[0];
    expect(f?.verdict).toBe("refuses");
    expect(f?.refused.map((r) => r.value)).toEqual(["b", "c"]);
    expect(f?.refused.every((r) => r.constraintName === "t_status_check")).toBe(true);
    expect(f?.detail).toContain("23514");
    expect(s.refusing).toHaveLength(1);
  });

  it("binds every candidate rather than interpolating it", async () => {
    const { conn, sql } = fakeDb({ ...live, admits: () => true });
    await surveyCheckAdmission(conn, { schema: "meta", tables: [table("status IN ('a', 'b')")] });
    const probe = sql.find((s) => s.includes("coalesce("));
    expect(probe).toBeDefined();
    expect(probe).toContain("$1::int");
    expect(probe).toContain("$2::TEXT");
    // The candidate is bound; only the live expression is interpolated, and that text is the
    // database's own rendering of its own constraint rather than anything a caller supplied.
    const values = probe?.slice(probe.indexOf("FROM (VALUES")) ?? "";
    expect(values).not.toContain("'a'");
    expect(values).toContain("probe(ord, status)");
  });

  it("sets the transaction read-only before evaluating anything", async () => {
    // The fence. A CHECK may call a volatile function, and evaluating it fires the side effect —
    // measured. This asserts the mode is set, and that it is set *first*.
    const { conn, sql } = fakeDb({ ...live, admits: () => true });
    await surveyCheckAdmission(conn, { schema: "meta", tables: [table("status IN ('a')")] });
    const mode = sql.findIndex((s) => s === "SET TRANSACTION READ ONLY");
    const probe = sql.findIndex((s) => s.includes("coalesce("));
    expect(mode).toBeGreaterThanOrEqual(0);
    expect(mode).toBeLessThan(probe);
  });

  it("wraps each evaluation in a savepoint and recovers from a throw", async () => {
    // A type-drifted column raises 42883; without the savepoint it would abort the batch and every
    // later finding would read `unreadable`.
    const { conn, sql } = fakeDb({ ...live, throwOnEval: "status" });
    const s = await surveyCheckAdmission(conn, {
      schema: "meta",
      tables: [table("status IN ('a')")],
    });
    expect(sql).toContain("SAVEPOINT admission_probe");
    expect(sql).toContain("ROLLBACK TO SAVEPOINT admission_probe");
    expect(s.findings[0]?.verdict).toBe("unreadable");
    expect(s.findings[0]?.unevaluated[0]).toContain("42883");
    expect(s.complete).toBe(false);
  });

  it("reports unconstrained rather than admits when no live CHECK references the column", async () => {
    // Nothing refuses any value, so admission is fine — but the catalog declares a constraint, so
    // this is drift, and calling it `admits` would hide that.
    const { conn } = fakeDb({ checks: [], columns: [{ table: "t", column: "status" }] });
    const s = await surveyCheckAdmission(conn, {
      schema: "meta",
      tables: [table("status IN ('a')")],
    });
    expect(s.findings[0]?.verdict).toBe("unconstrained");
    expect(s.findings[0]?.detail).toContain("drifted");
  });

  it("distinguishes an absent column from an absent table", async () => {
    const absentColumn = fakeDb({ checks: [], columns: [{ table: "t", column: "other" }] });
    const a = await surveyCheckAdmission(absentColumn.conn, {
      schema: "meta",
      tables: [table("status IN ('a')")],
    });
    expect(a.findings[0]?.verdict).toBe("column_absent");
    const absentTable = fakeDb({ checks: [], columns: [] });
    const b = await surveyCheckAdmission(absentTable.conn, {
      schema: "meta",
      tables: [table("status IN ('a')")],
    });
    expect(b.findings[0]?.verdict).toBe("table_absent");
  });

  it("names a multi-column CHECK as unevaluated rather than ignoring it", async () => {
    // The probe subquery supplies one column, so a CHECK over two cannot be asked. Reported by
    // name, because then `admits` is a claim about the constraints that could be asked and not
    // about the column — a weaker claim, and the finding says so.
    const { conn } = fakeDb({
      checks: [
        {
          table: "t",
          name: "t_status_check",
          expression: "(status = ANY (ARRAY['a'::text]))",
          columns: ["status"],
        },
        {
          table: "t",
          name: "t_pair_check",
          expression: "(status < other)",
          columns: ["status", "other"],
        },
      ],
      columns: [{ table: "t", column: "status" }],
      admits: () => true,
    });
    const s = await surveyCheckAdmission(conn, {
      schema: "meta",
      tables: [table("status IN ('a')")],
    });
    expect(s.findings[0]?.verdict).toBe("admits");
    expect(s.findings[0]?.unevaluated).toEqual(["t_pair_check"]);
    expect(s.findings[0]?.detail).toContain("could not be asked");
  });

  it("ANDs several single-column CHECKs, since a write must satisfy all of them", async () => {
    // Postgres names a second check on one column `<table>_<column>_check1`. The catalog declares
    // no such pair, but an operator-added constraint produces one, and admission is the conjunction.
    const { conn } = fakeDb({
      checks: [
        {
          table: "t",
          name: "t_status_check",
          expression: "(status = ANY (ARRAY['a'::text,'b'::text]))",
          columns: ["status"],
        },
        {
          table: "t",
          name: "t_status_check1",
          expression: "(status <> 'b'::text)",
          columns: ["status"],
        },
      ],
      columns: [{ table: "t", column: "status" }],
      admits: (c, v) => (c.includes("<>") ? v !== "b" : true),
    });
    const s = await surveyCheckAdmission(conn, {
      schema: "meta",
      tables: [table("status IN ('a', 'b')")],
    });
    expect(s.findings[0]?.verdict).toBe("refuses");
    expect(s.findings[0]?.refused).toEqual([
      { value: "b", origin: "declared_member", constraintName: "t_status_check1" },
    ]);
  });

  it("reports not_probeable for a shape that yields no candidate", async () => {
    const { conn } = fakeDb({ checks: [], columns: [{ table: "t", column: "status" }] });
    const s = await surveyCheckAdmission(conn, {
      schema: "meta",
      tables: [table("status ~ '^a'")],
    });
    expect(s.findings[0]?.verdict).toBe("not_probeable");
    expect(s.findings[0]?.detail).toContain("enumerable");
  });

  it("marks every finding unreadable, and the survey incomplete, when the catalog read fails", async () => {
    const { conn } = fakeDb({ throwOnCatalog: true });
    const s = await surveyCheckAdmission(conn, {
      schema: "meta",
      tables: [table("status IN ('a')")],
    });
    expect(s.findings[0]?.verdict).toBe("unreadable");
    expect(s.complete).toBe(false);
    expect(s.counts.unreadable).toBe(1);
  });

  it("tallies every verdict, with the vocabulary as the keys", async () => {
    const { conn } = fakeDb({ ...live, admits: () => true });
    const s = await surveyCheckAdmission(conn, {
      schema: "meta",
      tables: [table("status IN ('a')")],
    });
    expect(Object.keys(s.counts).sort()).toEqual([...ADMISSION_VERDICTS].sort());
    expect(Object.values(s.counts).reduce((a, b) => a + b, 0)).toBe(s.findings.length);
  });

  it("refuses a schema identifier it will not interpolate", async () => {
    const { conn, sql } = fakeDb();
    await expect(surveyCheckAdmission(conn, { schema: "me ta", tables: [] })).rejects.toThrow(
      /invalid schema/,
    );
    expect(sql).toEqual([]);
  });

  it("surveys only the tables in the schema it was asked about", async () => {
    const { conn } = fakeDb({ checks: [], columns: [] });
    const other: TableDefinition = {
      schema: "public",
      name: "t",
      columns: [col({ check: "status IN ('a')" })],
    };
    const s = await surveyCheckAdmission(conn, { schema: "meta", tables: [other] });
    expect(s.findings).toEqual([]);
  });
});

describe("admissionVerdictIsActionable", () => {
  it("is true for refuses and nothing else", () => {
    // The asymmetry: a refusal is a fact with one ALTER as its remedy, while `unconstrained`,
    // `absent` and `unreadable` are states nothing was established from.
    expect(ADMISSION_VERDICTS.filter((v) => admissionVerdictIsActionable(v))).toEqual(["refuses"]);
  });
});

describe("proveDeclarationWidens", () => {
  /**
   * A connection that answers the EXPLAIN with one of the two plan shapes Postgres really emits,
   * both taken verbatim from PG 16.13, and records what it was asked.
   */
  function explainDb(plan: unknown, opts: { readonly throws?: boolean } = {}) {
    const sql: string[] = [];
    const conn = {
      query: async (text: string) => {
        sql.push(text);
        if (opts.throws === true && text.startsWith("EXPLAIN")) throw new Error("boom");
        // Keyed `"QUERY PLAN"`, which is what the real statement returns — the first draft of both
        // this fake and the code under test used `plan`, and so agreed with each other and with
        // nothing else.
        if (text.startsWith("EXPLAIN")) return { rows: [{ "QUERY PLAN": plan }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(conn),
      close: async () => undefined,
    } as unknown as PgConnection;
    return { conn, sql };
  }
  const REFUTED = [
    {
      Plan: {
        "Node Type": "Result",
        "Parallel Aware": false,
        "Async Capable": false,
        "One-Time Filter": "false",
      },
    },
  ];
  const SEQ_SCAN = [
    {
      Plan: {
        "Node Type": "Seq Scan",
        "Relation Name": "t",
        Filter: "(status <> ALL ('{a,b,d}'::text[]))",
      },
    },
  ];
  const input = { schema: "meta", table: "meta.t", declaredExpression: "status IN ('a','b','c')" };

  it("proves the implication when the planner refutes the negated predicate", async () => {
    // Measured on PG 16.13: `constraint_exclusion = on` plus a live CHECK the declared expression
    // subsumes gives exactly this plan. That is `predicate_implied_by`, the planner's own prover —
    // ADR-0330's rule applied to implication rather than to rendering, and it reads neither
    // expression.
    const { conn } = explainDb(REFUTED);
    expect(await proveDeclarationWidens(conn, input)).toBe("live_implies_declared");
  });

  it("answers not_implied for a seq scan, which is what a narrowing or sideways change gives", async () => {
    const { conn } = explainDb(SEQ_SCAN);
    expect(await proveDeclarationWidens(conn, input)).toBe("not_implied");
  });

  it("asks inside a read-only transaction with the GUC set locally", async () => {
    // READ ONLY because EXPLAIN plans a predicate this binary did not write, and SET LOCAL so the
    // GUC cannot outlive the probe and change how a later statement is planned.
    const { conn, sql } = explainDb(REFUTED);
    await proveDeclarationWidens(conn, input);
    expect(sql[0]).toBe("SET TRANSACTION READ ONLY");
    expect(sql[1]).toBe("SET LOCAL constraint_exclusion = on");
    expect(sql[2]?.startsWith("EXPLAIN (FORMAT JSON, COSTS OFF)")).toBe(true);
    expect(sql[2]).toContain("WHERE NOT (status IN ('a','b','c'))");
  });

  it("never runs the query, so a volatile function in the declaration cannot fire", async () => {
    // The one way this is strictly safer than counting violating rows, which evaluates the
    // expression per row and cannot be fenced read-only in the guard that has to run the ALTER.
    const { conn, sql } = explainDb(REFUTED);
    await proveDeclarationWidens(conn, input);
    expect(sql.some((q) => q.startsWith("SELECT"))).toBe(false);
  });

  it.each([
    ["a non-array", { Plan: {} }],
    ["an empty array", []],
    ["a null", null],
    ["a node with no Plan", [{}]],
    [
      "a Result with another filter",
      [{ Plan: { "Node Type": "Result", "One-Time Filter": "true" } }],
    ],
    [
      "the filter under a scan",
      [{ Plan: { "Node Type": "Seq Scan", "One-Time Filter": "false" } }],
    ],
  ])(
    "reads %s as not proved, because an unrecognised plan must not allow a step",
    async (_w, plan) => {
      const { conn } = explainDb(plan);
      expect(await proveDeclarationWidens(conn, input)).toBe("not_implied");
    },
  );

  it("answers unknown_unreadable for a throw and for a bad identifier", async () => {
    const { conn } = explainDb(REFUTED, { throws: true });
    expect(await proveDeclarationWidens(conn, input)).toBe("unknown_unreadable");
    const clean = explainDb(REFUTED);
    expect(
      await proveDeclarationWidens(clean.conn, { ...input, table: 'meta."; DROP TABLE x --' }),
    ).toBe("unknown_unreadable");
    expect(clean.sql).toEqual([]);
  });

  it("names its three answers", () => {
    expect(WIDENING_IMPLICATIONS).toEqual([
      "live_implies_declared",
      "not_implied",
      "unknown_unreadable",
    ]);
  });
});

describe("proveWideningSafe", () => {
  /**
   * A visibility row whose `policies_active` is **derived**, not declared.
   *
   * The verdict moved to `row_security_active` (ADR-0362), so a hand-written fake row can now
   * disagree with itself — `{is_owner: true, rls_forced: true, policies_active: false}` is a state
   * no database produces, and a fixture in that shape would assert this function is safe on an
   * input it will never see. Deriving it here is the fake-honesty rule this repo already applies to
   * tenant predicates: a fake that answers a statement it could not really serve is a test
   * asserting the wrong thing. The derivation is Postgres's own semantics for the facts a fake can
   * model — a superuser without BYPASSRLS is outside them, and no fixture here claims one.
   */
  const facts = (over: {
    readonly role?: string;
    readonly rls_enabled?: boolean;
    readonly rls_forced?: boolean;
    readonly is_owner?: boolean;
    readonly bypasses_rls?: boolean;
  }): {
    readonly role: string;
    readonly policies_active: boolean;
    readonly rls_enabled: boolean;
    readonly rls_forced: boolean;
    readonly is_owner: boolean;
    readonly bypasses_rls: boolean;
  } => {
    const role = over.role ?? "serving";
    const rls_enabled = over.rls_enabled ?? true;
    const rls_forced = over.rls_forced ?? false;
    const is_owner = over.is_owner ?? false;
    const bypasses_rls = over.bypasses_rls ?? false;
    const exempt = bypasses_rls || (is_owner && !rls_forced);
    return {
      role,
      policies_active: rls_enabled && !exempt,
      rls_enabled,
      rls_forced,
      is_owner,
      bypasses_rls,
    };
  };
  const owner = facts({ role: "postgres", is_owner: true });
  const nonOwner = facts({ role: "serving" });

  it("proves safe when no existing row violates the declared expression", async () => {
    const { conn } = fakeDb({ visibility: owner, violatingRows: 0 });
    const r = await proveWideningSafe(conn, {
      schema: "meta",
      table: "meta.t",
      declaredExpression: "status IN ('a','b')",
    });
    expect(r.proof).toBe("safe");
    expect(r.violatingRows).toBe(0);
  });

  it("reports violated_by_existing_rows, because the ALTER would raise", async () => {
    const { conn } = fakeDb({ visibility: owner, violatingRows: 3 });
    const r = await proveWideningSafe(conn, {
      schema: "meta",
      table: "meta.t",
      declaredExpression: "status IN ('a','b')",
    });
    expect(r.proof).toBe("violated_by_existing_rows");
    expect(r.violatingRows).toBe(3);
  });

  it("refuses the claim on a confined session instead of reading 0 as safe", async () => {
    // Measured live: with one violating row, the owner counts 1 and a non-owner with no tenant
    // context counts 0 — while the ALTER genuinely raises. So a survey that answered from the count
    // would hand an operator SQL that fails. The confinement is asked of the catalog, not inferred
    // from the count, because zero rows and no visible rows are the same observation.
    const { conn, sql } = fakeDb({ visibility: nonOwner, violatingRows: 0 });
    const r = await proveWideningSafe(conn, {
      schema: "meta",
      table: "meta.t",
      declaredExpression: "status IN ('a','b')",
    });
    expect(r.proof).toBe("unknown_session_confined");
    expect(r.violatingRows).toBeNull();
    expect(r.detail).toContain("serving");
    // and it never ran the count at all
    expect(sql.some((s) => s.includes("count(*)"))).toBe(false);
  });

  it("treats a FORCE ROW LEVEL SECURITY owner as confined too", async () => {
    const { conn } = fakeDb({
      visibility: facts({ role: "postgres", is_owner: true, rls_forced: true }),
      violatingRows: 0,
    });
    const r = await proveWideningSafe(conn, {
      schema: "meta",
      table: "meta.t",
      declaredExpression: "status IN ('a')",
    });
    expect(r.proof).toBe("unknown_session_confined");
    expect(r.detail).toContain("FORCE ROW LEVEL SECURITY");
  });

  it("counts for a role that bypasses RLS", async () => {
    const { conn } = fakeDb({
      visibility: facts({ role: "serving", bypasses_rls: true }),
      violatingRows: 0,
    });
    const r = await proveWideningSafe(conn, {
      schema: "meta",
      table: "meta.t",
      declaredExpression: "status IN ('a')",
    });
    expect(r.proof).toBe("safe");
  });

  it("reports unreadable for an absent table and for a bad identifier", async () => {
    const absent = fakeDb({ violatingRows: 0 });
    const a = await proveWideningSafe(absent.conn, {
      schema: "meta",
      table: "meta.t",
      declaredExpression: "status IN ('a')",
    });
    expect(a.proof).toBe("unknown_unreadable");
    const bad = fakeDb({ visibility: owner });
    const b = await proveWideningSafe(bad.conn, {
      schema: "meta",
      table: 'meta."; DROP TABLE x --',
      declaredExpression: "status IN ('a')",
    });
    expect(b.proof).toBe("unknown_unreadable");
    expect(b.detail).toContain("invalid identifier");
  });

  it("names its four proofs", () => {
    expect(WIDENING_PROOFS).toEqual([
      "safe",
      "violated_by_existing_rows",
      "unknown_session_confined",
      "unknown_unreadable",
    ]);
  });
});

const surveyWith = (refusing: CheckAdmissionSurvey["refusing"]): CheckAdmissionSurvey => ({
  schema: "meta",
  findings: [...refusing],
  refusing,
  counts: {
    ...Object.fromEntries(ADMISSION_VERDICTS.map((v) => [v, 0])),
    refuses: refusing.length,
  } as CheckAdmissionSurvey["counts"],
  complete: true,
});

const refusal = (table: string, column: string): CheckAdmissionSurvey["refusing"][number] => ({
  table,
  column,
  shape: "value_set",
  declaredExpression: `${column} IN ('v1','v2','v3','v4')`,
  verdict: "refuses",
  refused: [{ value: "v4", origin: "declared_member", constraintName: `${column}_check` }],
  unevaluated: [],
  detail: 'refuses "v4"',
});

describe("admissionBlocks", () => {
  it("returns the refusing findings for the columns a caller names, and no others", () => {
    // This is how a surface refuses on its own column without the survey carrying a list of which
    // columns are fatal — the survey cannot know which values a surface emits.
    const s = surveyWith([
      refusal("meta.tenant_tombstones", "proof_version"),
      refusal("meta.tenants", "status"),
    ]);
    expect(
      admissionBlocks(s, [{ table: "meta.tenant_tombstones", column: "proof_version" }]).map(
        (f) => f.column,
      ),
    ).toEqual(["proof_version"]);
    expect(admissionBlocks(s, [{ table: "meta.incidents", column: "status" }])).toEqual([]);
    expect(admissionBlocks(surveyWith([]), [{ table: "meta.tenants", column: "status" }])).toEqual(
      [],
    );
  });
});

describe("admissionBlocksValues", () => {
  // The grain that `meta.tenants.status` needs (ADR-0363): two surfaces write that column and they
  // write different values, so a column-granular refusal would refuse the synchronous Article 17
  // route for `deleted`, which an un-upgraded four-value CHECK stores perfectly well.
  const twoValues: CheckAdmissionSurvey["refusing"][number] = {
    ...refusal("meta.tenants", "status"),
    declaredExpression:
      "status IN ('active', 'suspended', 'archived', 'pending_deletion', 'deleted')",
    refused: [
      {
        value: "pending_deletion",
        origin: "declared_member",
        constraintName: "tenants_status_check",
      },
      { value: "retired", origin: "declared_member", constraintName: "tenants_status_check" },
    ],
  };

  it("blocks on the value a surface writes and is silent about the others", () => {
    const s = surveyWith([twoValues]);
    expect(
      admissionBlocksValues(s, [
        { table: "meta.tenants", column: "status", value: "pending_deletion" },
      ]),
    ).toHaveLength(1);
    // `deleted` is admitted by the old CHECK, so the surface that writes it must still mount.
    expect(
      admissionBlocksValues(s, [{ table: "meta.tenants", column: "status", value: "deleted" }]),
    ).toEqual([]);
  });

  it("narrows `refused` to the values asked about, so the message names nothing else", () => {
    const [found] = admissionBlocksValues(surveyWith([twoValues]), [
      { table: "meta.tenants", column: "status", value: "pending_deletion" },
    ]);
    expect(found?.refused.map((c) => c.value)).toEqual(["pending_deletion"]);
    // ...and leaves `declaredExpression` alone, because the remedy replaces the whole domain: a
    // CHECK is replaced, never amended.
    expect(found?.declaredExpression).toContain("'deleted'");
    expect(admissionRemedy("meta", found!)).toContain("'deleted'");
  });

  it("is silent for a column the survey does not refuse, and for another table's column", () => {
    expect(
      admissionBlocksValues(surveyWith([]), [
        { table: "meta.tenants", column: "status", value: "pending_deletion" },
      ]),
    ).toEqual([]);
    expect(
      admissionBlocksValues(surveyWith([twoValues]), [
        { table: "meta.incidents", column: "status", value: "pending_deletion" },
      ]),
    ).toEqual([]);
  });

  it("matches on the value alone, across both candidate origins", () => {
    const boundary: CheckAdmissionSurvey["refusing"][number] = {
      ...twoValues,
      refused: [
        { value: "x", origin: "declared_boundary", constraintName: "tenants_status_check" },
      ],
    };
    expect(
      admissionBlocksValues(surveyWith([boundary]), [
        { table: "meta.tenants", column: "status", value: "x" },
      ]),
    ).toHaveLength(1);
  });

  it("groups several values on one column rather than letting the last win", () => {
    const [found] = admissionBlocksValues(surveyWith([twoValues]), [
      { table: "meta.tenants", column: "status", value: "pending_deletion" },
      { table: "meta.tenants", column: "status", value: "retired" },
    ]);
    expect(found?.refused.map((c) => c.value)).toEqual(["pending_deletion", "retired"]);
  });
});

describe("admissionRemedy", () => {
  it("drops by the live name and adds the declared expression under it", () => {
    // The DROP must name the live constraint or it is a no-op, and the ADD reuses that name rather
    // than predicting the one Postgres would choose on a fresh install.
    const sql = admissionRemedy("meta", refusal("meta.tenant_tombstones", "proof_version"));
    expect(sql).toContain('DROP CONSTRAINT "proof_version_check"');
    expect(sql).toContain('ADD CONSTRAINT "proof_version_check"');
    expect(sql).toContain("CHECK (proof_version IN ('v1','v2','v3','v4'))");
    expect(sql).toContain('"meta"."tenant_tombstones"');
  });

  it("wraps the whole output in one transaction, so a failing ADD cannot orphan the DROP", () => {
    // ADR-0363, verified by paste on a sibling helper: unwrapped, the DROP succeeds, the ADD fails,
    // and the column then accepts anything. `refuses` says the live constraint rejects a declared
    // value and says nothing about whether every stored value is declared, so the ADD can fail.
    const sql = admissionRemedy("meta", refusal("meta.tenant_tombstones", "proof_version"));
    expect(sql.startsWith("BEGIN;\n")).toBe(true);
    expect(sql.endsWith("\nCOMMIT;")).toBe(true);
    // One transaction for the whole output and not one per pair: half-applied leaves the column
    // under a mixture of rules nobody declared.
    expect(sql.match(/BEGIN;/g)).toHaveLength(1);
  });

  it("emits one pair per distinct refusing constraint", () => {
    const finding = {
      ...refusal("meta.t", "status"),
      refused: [
        { value: "a", origin: "declared_member" as const, constraintName: "t_status_check" },
        { value: "b", origin: "declared_member" as const, constraintName: "t_status_check1" },
        { value: "c", origin: "declared_member" as const, constraintName: "t_status_check" },
      ],
    };
    const sql = admissionRemedy("meta", finding);
    expect(sql.match(/DROP CONSTRAINT/g)).toHaveLength(2);
  });
});

describe("formatCheckAdmissionSurvey", () => {
  it("leads with the state, because that is what an operator greps for", () => {
    expect(formatCheckAdmissionSurvey(surveyWith([])).startsWith("catalog admission: admits")).toBe(
      true,
    );
    expect(
      formatCheckAdmissionSurvey(surveyWith([refusal("meta.t", "status")])).startsWith(
        "catalog admission: refuses",
      ),
    ).toBe(true);
  });

  it("says incomplete rather than admits when something was unreadable", () => {
    const s = { ...surveyWith([]), complete: false };
    expect(formatCheckAdmissionSurvey(s)).toContain("catalog admission: incomplete");
  });

  it("lists the refusals and caps the list, saying how many it withheld", () => {
    const many = Array.from({ length: 11 }, (_, i) => refusal("meta.t", `c${i}`));
    const text = formatCheckAdmissionSurvey(surveyWith(many));
    expect(text.split("\n")).toHaveLength(10);
    expect(text).toContain("and 3 more");
  });
});
