import {
  StreamCostMeter,
  admitRequestCost,
  estimateRequestCost,
  reconcileRequestCost,
  type PerRequestCostCeiling,
} from "@crossengin/ai-architect-runtime";
import {
  attachmentInputTokenBound,
  attachmentRefusal,
  type CompletionRequest,
  type LlmAttachment,
  type LlmMessage,
} from "@crossengin/ai-providers";
import {
  aiProviderResidencyRefusal,
  type AiProviderResidencyRefusalInput,
  type HandlerOutput,
} from "@crossengin/api-gateway-runtime";
import { auditActor, auditEntry, type PostgresAuditEmitter } from "./audit-log-store.js";
import type {
  AiProviderEndpoint,
  DesignCompletionProvider,
  DesignerBudget,
  DesignSpendReservation,
} from "./ai-design.js";
import type { AiProviderAdmission } from "./ai-design-routes.js";

/**
 * One guarded call to the deployment's model, shared by every AI feature that is not the manifest
 * designer (ADR-0492). The designer keeps its own loop — it retries, validates and repairs a
 * manifest — while these features each ask one question and read one answer, so what they share is
 * the guard around the call rather than the loop: the tenant's residency profile is asked first,
 * the request is estimated and refused over its feature's ceiling, the tenant's month is charged
 * before the call and settled after it, the stream is cut at a size cap and at the ceiling, and the
 * pseudonym rides on the request. Six copies of that guard is ADR-0288's maintained list six times.
 */

/**
 * The features that may call the model. Closed, because each carries its own per-request ceiling and
 * its own audit operation, and a feature nobody declared must not reach the provider under a default.
 */
export const AI_ASSIST_FEATURES = [
  "design_summary",
  "refusal_explanation",
  "record_query",
  "import_mapping",
  "document_extraction",
  "anomaly_narrative",
  // One step of an agent's run (ADR-0502): the model reads the transcript so far and answers the
  // next action. Bounded per step here and per run by the agent's own step limit and monthly budget.
  "agent_step",
] as const;
export type AiAssistFeature = (typeof AI_ASSIST_FEATURES)[number];

export function isAiAssistFeature(value: string): value is AiAssistFeature {
  return (AI_ASSIST_FEATURES as readonly string[]).includes(value);
}

/**
 * The default per-request ceiling, in USD, for each feature. A total map so a seventh feature is a
 * compile error until somebody says what one of its requests may cost. These are deliberately well
 * below the designer's `--ai-max-request-dollars`: a design is one large JSON document, while each of
 * these asks one bounded question. `--ai-feature-ceiling <feature>=<usd>` overrides one.
 */
export const AI_ASSIST_DEFAULT_MAX_REQUEST_DOLLARS: Readonly<Record<AiAssistFeature, number>> = {
  design_summary: 0.1,
  refusal_explanation: 0.02,
  record_query: 0.05,
  import_mapping: 0.25,
  document_extraction: 0.5,
  anomaly_narrative: 0.1,
  agent_step: 0.05,
};

/** The audit operation each feature's calls are recorded under. One spelling per feature. */
export const AI_ASSIST_AUDIT_OPERATION: Readonly<Record<AiAssistFeature, string>> = {
  design_summary: "ai.design_summary",
  refusal_explanation: "ai.refusal_explanation",
  record_query: "ai.record_query",
  import_mapping: "ai.import_mapping",
  document_extraction: "ai.document_extraction",
  anomaly_narrative: "ai.anomaly_narrative",
  agent_step: "ai.agent_step",
};

export const AI_FEATURE_CEILING_FLAG = "--ai-feature-ceiling";

/** The ceiling bounds, the same scale `--ai-max-request-dollars` accepts. */
export const AI_FEATURE_CEILING_MIN_USD = 0.001;
export const AI_FEATURE_CEILING_MAX_USD = 100;

export class AiFeatureCeilingInvalid extends Error {
  override readonly name = "AiFeatureCeilingInvalid";
}

/** `<feature>=<usd>`, one per flag. A repeated feature is refused: which ceiling wins must not depend on argv order. */
export function parseAiFeatureCeilings(
  raws: readonly string[],
): Readonly<Partial<Record<AiAssistFeature, number>>> {
  const out: Partial<Record<AiAssistFeature, number>> = {};
  for (const raw of raws) {
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      throw new AiFeatureCeilingInvalid(
        `${AI_FEATURE_CEILING_FLAG} ${JSON.stringify(raw)}: expected <feature>=<usd>`,
      );
    }
    const feature = raw.slice(0, eq);
    const amount = raw.slice(eq + 1);
    if (!isAiAssistFeature(feature)) {
      throw new AiFeatureCeilingInvalid(
        `${AI_FEATURE_CEILING_FLAG}: unknown feature ${JSON.stringify(feature)} (one of ${AI_ASSIST_FEATURES.join(", ")})`,
      );
    }
    if (!/^\d+(\.\d+)?$/.test(amount)) {
      throw new AiFeatureCeilingInvalid(
        `${AI_FEATURE_CEILING_FLAG} ${feature}: ${JSON.stringify(amount)} is not a dollar amount`,
      );
    }
    const usd = Number(amount);
    if (usd < AI_FEATURE_CEILING_MIN_USD || usd > AI_FEATURE_CEILING_MAX_USD) {
      throw new AiFeatureCeilingInvalid(
        `${AI_FEATURE_CEILING_FLAG} ${feature}: ${amount} is outside ${String(AI_FEATURE_CEILING_MIN_USD)}..${String(AI_FEATURE_CEILING_MAX_USD)}`,
      );
    }
    if (out[feature] !== undefined) {
      throw new AiFeatureCeilingInvalid(`${AI_FEATURE_CEILING_FLAG} ${feature} is given twice`);
    }
    out[feature] = usd;
  }
  return out;
}

/** Why a call did not produce an answer. Each is a different remedy, so none is folded into another. */
export const AI_ASSIST_REFUSALS = [
  "residency_refused",
  "provider_unpriced",
  "request_cost_ceiling",
  "monthly_budget_exhausted",
  "provider_error",
  "response_too_long",
  "response_cost_ceiling",
  "attachment_unsupported",
] as const;
export type AiAssistRefusal = (typeof AI_ASSIST_REFUSALS)[number];

/**
 * The HTTP status a route answers each refusal with, so six routes cannot map one refusal six ways.
 * `residency_refused` is answered by `aiProviderResidencyRefusal` (403 or 503, ADR-0462) and its
 * entry here is only the 403 arm; `aiAssistRefusalOutput` is the one place that decides.
 */
export const AI_ASSIST_REFUSAL_STATUS: Readonly<Record<AiAssistRefusal, number>> = {
  residency_refused: 403,
  provider_unpriced: 503,
  request_cost_ceiling: 422,
  monthly_budget_exhausted: 402,
  provider_error: 502,
  response_too_long: 502,
  response_cost_ceiling: 502,
  // The deployment's provider cannot take this media type (ADR-0498): the content is fine and this
  // provider is not, so retrying the same document is pointless and another format may work.
  attachment_unsupported: 415,
};

export interface AiAssistRequest {
  readonly feature: AiAssistFeature;
  readonly tenantId: string;
  readonly system: string;
  readonly user: string;
  /** Bounds the output tokens, which is what makes the estimate an upper bound rather than a guess. */
  readonly maxOutputTokens: number;
  /** The answer is cut here and refused, so a runaway model cannot fill memory or a response body. */
  readonly maxResponseChars: number;
  readonly jsonMode: boolean;
  /**
   * Documents or pictures sent beside `user` (ADR-0498). Each must be a media type the provider
   * declares; one it does not is `attachment_unsupported` before anything is sent, and each adds its
   * declared bound to the estimate, so a document cannot slip under a ceiling its text alone fits.
   */
  readonly attachments?: readonly LlmAttachment[];
}

export interface AiAssistUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cost: number;
}

export type AiAssistResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly usage: AiAssistUsage | null;
      readonly providerLabel: string;
      readonly model: string;
    }
  | {
      readonly ok: false;
      readonly refusal: AiAssistRefusal;
      /** Safe to show the caller: names a limit or a cause, never a prompt, a value or a key. */
      readonly detail: string;
      readonly usage: AiAssistUsage | null;
      /** Set exactly when `refusal` is `residency_refused`: the registry's problem input for it. */
      readonly residency?: AiProviderResidencyRefusalInput;
    };

export interface AiAssist {
  readonly providerLabel: string;
  readonly model: string;
  readonly endpoint: AiProviderEndpoint;
  /**
   * Whether a field value classified `pii`, `phi`, `commercial_sensitive` or `regulated` may be put
   * in a prompt. True only for a model on this deployment's own hardware: a vendor endpoint, or a
   * custom base URL this process cannot place, keeps the value. A feature asks this rather than the
   * endpoint, so the rule has one spelling.
   */
  readonly mayReceiveClassifiedValues: boolean;
  /** The ceiling a feature's request is held to. */
  ceilingFor(feature: AiAssistFeature): number;
  complete(request: AiAssistRequest): Promise<AiAssistResult>;
}

export interface AiAssistOptions {
  readonly provider: DesignCompletionProvider;
  readonly providerLabel: string;
  readonly model: string;
  readonly endpoint: AiProviderEndpoint;
  readonly tenantPseudonymFor: ((tenantId: string) => string) | null;
  /** Absent on a deployment with no Postgres store: the per-request ceiling still holds. */
  readonly budget?: DesignerBudget;
  /** Absent when no residency directory is configured, so no tenant has a profile to honour. */
  readonly providerAdmission?: (tenantId: string) => Promise<AiProviderAdmission>;
  readonly ceilings?: Readonly<Partial<Record<AiAssistFeature, number>>>;
  readonly onSettleError?: (err: unknown) => void;
}

function refuse(
  refusal: AiAssistRefusal,
  detail: string,
  usage: AiAssistUsage | null,
): AiAssistResult {
  return { ok: false, refusal, detail, usage };
}

const RESIDENCY_UNREADABLE_DETAIL =
  "this tenant's residency profile could not be read; nothing was sent";

/**
 * The response a route answers a refused call with. Residency goes through the registry's own
 * builder so its problem type, status and code have one spelling (ADR-0462); every other refusal is
 * `{error, detail}` at its mapped status, the shape the AI routes already answer.
 */
export function aiAssistRefusalOutput(
  result: Extract<AiAssistResult, { ok: false }>,
): HandlerOutput {
  if (result.refusal === "residency_refused" && result.residency !== undefined) {
    const env = aiProviderResidencyRefusal(result.residency);
    const { "content-length": _length, ...headers } = env.response.headers;
    return { kind: "json", status: env.body.status, headers, body: env.body };
  }
  return {
    kind: "json",
    status: AI_ASSIST_REFUSAL_STATUS[result.refusal],
    body: { error: result.refusal, detail: result.detail },
  };
}

export function buildAiAssist(opts: AiAssistOptions): AiAssist {
  const ceilingFor = (feature: AiAssistFeature): number =>
    opts.ceilings?.[feature] ?? AI_ASSIST_DEFAULT_MAX_REQUEST_DOLLARS[feature];

  const complete = async (req: AiAssistRequest): Promise<AiAssistResult> => {
    if (opts.providerAdmission !== undefined) {
      let admission: AiProviderAdmission;
      try {
        admission = await opts.providerAdmission(req.tenantId);
      } catch {
        admission = { allowed: false, refusal: { decision: "unresolved" } };
      }
      if (!admission.allowed) {
        const residency = admission.refusal;
        return {
          ok: false,
          refusal: "residency_refused",
          detail:
            residency.decision === "unresolved" ? RESIDENCY_UNREADABLE_DETAIL : residency.detail,
          usage: null,
          residency,
        };
      }
    }
    const pricing = opts.provider.pricing;
    if (pricing === undefined) {
      // Fail closed, as the designer does: a ceiling that cannot be computed is not a ceiling.
      return refuse(
        "provider_unpriced",
        "the AI provider publishes no price, so no request ceiling can be enforced",
        null,
      );
    }
    const ceiling: PerRequestCostCeiling = { maxDollars: ceilingFor(req.feature) };
    const attachments = req.attachments ?? [];
    let attachmentTokens = 0;
    let attachmentWindowed = false;
    if (attachments.length > 0) {
      const support = opts.provider.attachmentSupport;
      if (support === undefined) {
        return refuse(
          "attachment_unsupported",
          `${opts.providerLabel} takes no attachment; nothing was sent`,
          null,
        );
      }
      const refused = attachmentRefusal(support, attachments);
      if (refused !== null) {
        return refuse(
          "attachment_unsupported",
          `${opts.providerLabel} does not take ${refused.mediaType} (${refused.reason}); nothing was sent`,
          null,
        );
      }
      const bound = attachmentInputTokenBound(
        support,
        attachments,
        opts.provider.capabilities?.maxContextTokens,
      );
      if (bound.kind === "unbounded") {
        // Fail closed, as an unpriced provider does: an input that cannot be bounded is not estimated low.
        return refuse("request_cost_ceiling", `${bound.reason}; nothing was sent`, null);
      }
      attachmentTokens = bound.tokens;
      attachmentWindowed = bound.contextWindowBound;
    }
    const messages: LlmMessage[] = [
      { role: "system", content: req.system },
      {
        role: "user",
        content: req.user,
        ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
      },
    ];
    const inflation = Math.max(
      1,
      (await opts.budget?.inflationFor?.(req.tenantId).catch(() => 1)) ?? 1,
    );
    const estimateInput = {
      pricing,
      promptChars: req.system.length + req.user.length,
      promptText: [req.system, req.user],
      maxOutputTokens: req.maxOutputTokens,
      attachmentInputTokens: attachmentTokens,
      inflation,
    };
    const admitted = admitRequestCost(ceiling, estimateInput);
    if (admitted.outcome === "refuse") {
      return refuse(
        "request_cost_ceiling",
        attachmentWindowed
          ? `${admitted.reason}; an attachment of this type can be bounded only by the model's whole context window`
          : admitted.reason,
        null,
      );
    }
    const estimate = admitted.estimate;
    const estimatedDollars = estimate.kind === "bounded" ? estimate.dollars : ceiling.maxDollars;
    const inputOnly = estimateRequestCost({ ...estimateInput, maxOutputTokens: 0 });
    const inputOnlyDollars = inputOnly.kind === "bounded" ? inputOnly.dollars : estimatedDollars;

    let reservation: DesignSpendReservation | null = null;
    if (opts.budget !== undefined) {
      try {
        reservation = await opts.budget.reserve(req.tenantId, estimatedDollars);
      } catch {
        return refuse(
          "monthly_budget_exhausted",
          "the monthly AI budget could not be charged; no request was sent",
          null,
        );
      }
      if (reservation === null) {
        return refuse(
          "monthly_budget_exhausted",
          `the monthly AI budget cannot absorb this request's estimated $${estimatedDollars.toFixed(4)}`,
          null,
        );
      }
    }

    const meter =
      estimate.kind === "bounded"
        ? new StreamCostMeter({ pricing, ceiling, inputTokens: estimate.inputTokens })
        : null;
    const request: CompletionRequest = {
      task: "planner",
      messages,
      maxTokens: req.maxOutputTokens,
      jsonMode: req.jsonMode,
      tenantId: req.tenantId,
      ...(opts.tenantPseudonymFor !== null
        ? { tenantPseudonym: opts.tenantPseudonymFor(req.tenantId) }
        : {}),
      sessionId: `assist-${req.feature}`,
      model: opts.model,
    };
    let text = "";
    let usage: AiAssistUsage | null = null;
    let oversized = false;
    let overCost = false;
    let streamError: unknown = null;
    try {
      for await (const chunk of opts.provider.complete(request)) {
        if (chunk.kind === "text") {
          text += chunk.text;
          if (meter !== null && meter.accrueChars(chunk.text.length) === "abort") {
            overCost = true;
            break;
          }
          if (text.length > req.maxResponseChars) {
            oversized = true;
            break;
          }
        } else if (chunk.kind === "usage_final") {
          usage = {
            inputTokens: chunk.usage.inputTokens,
            outputTokens: chunk.usage.outputTokens,
            cost: chunk.usage.cost,
          };
        }
      }
    } catch (err) {
      streamError = err;
    }

    if (reservation !== null) {
      // The designer's charging rule, one place over: the provider's own figure when it reported
      // one; the meter's when the stream was abandoned on it; the whole reservation when output
      // arrived and then broke; the input alone when nothing came back.
      const actual =
        usage?.cost ??
        (overCost && meter !== null
          ? meter.dollars
          : text.length > 0
            ? reservation.dollars
            : inputOnlyDollars);
      try {
        await reservation.settle(actual);
      } catch (err) {
        // The reservation stands, which over-counts: the safe direction for a spend ceiling.
        opts.onSettleError?.(err);
      }
    }
    if (usage !== null && estimate.kind === "bounded") {
      const verdict = reconcileRequestCost({
        ceiling,
        estimatedDollars,
        actualDollars: usage.cost,
      });
      if (verdict.ratio !== undefined) {
        await opts.budget?.observeInflation?.(req.tenantId, verdict.ratio).catch(() => undefined);
      }
    }

    if (streamError !== null) {
      // The message is the provider's, which can name an endpoint; the caller gets the kind only.
      return refuse("provider_error", "the AI provider did not answer", usage);
    }
    if (overCost) {
      return refuse(
        "response_cost_ceiling",
        `the answer was abandoned at an estimated $${(meter?.dollars ?? 0).toFixed(4)}, over this feature's ceiling of $${ceiling.maxDollars.toFixed(4)}`,
        usage,
      );
    }
    if (oversized) {
      return refuse(
        "response_too_long",
        `the answer exceeded ${String(req.maxResponseChars)} characters`,
        usage,
      );
    }
    return { ok: true, text, usage, providerLabel: opts.providerLabel, model: opts.model };
  };

  return {
    providerLabel: opts.providerLabel,
    model: opts.model,
    endpoint: opts.endpoint,
    mayReceiveClassifiedValues: opts.endpoint === "self_hosted",
    ceilingFor,
    complete,
  };
}

/** The boot line: the provider, whether classified values may reach it, and each feature's ceiling. */
export function formatAiAssist(assist: AiAssist): string {
  const ceilings = AI_ASSIST_FEATURES.map((f) => `${f} $${assist.ceilingFor(f).toFixed(3)}`).join(
    ", ",
  );
  const values = assist.mayReceiveClassifiedValues
    ? "classified field values may be sent (self-hosted)"
    : "classified field values are never sent (not self-hosted)";
  return `assist: ${assist.providerLabel}; ${values}; per-request ceilings: ${ceilings}`;
}

/** What one assist call is recorded as. No prompt and no answer: both carry the tenant's data. */
export interface AiActionEvent {
  readonly feature: AiAssistFeature;
  readonly tenantId: string;
  /** The signed-in person who asked. An assist call is always made on a person's behalf. */
  readonly principalId: string;
  readonly outcome: "answered" | AiAssistRefusal;
  readonly providerLabel: string;
  readonly model: string;
  readonly usage: AiAssistUsage | null;
  /** The record or entity the call was about, when there is one. */
  readonly entity?: string;
  readonly entityId?: string;
}

export type AiActionRecorder = (event: AiActionEvent) => Promise<void>;

/**
 * Files an assist call in the tenant's own audit scope, naming the feature, the model and the cost.
 * A route calls it before answering and refuses the answer when it throws — an AI action on a
 * tenant's data that cannot be recorded is not served (ADR-0313's rule for a privileged act).
 */
export function buildAiActionRecorder(
  emitter: Pick<PostgresAuditEmitter, "emit">,
  newId: () => string,
  now: () => Date,
): AiActionRecorder {
  return async (event) => {
    await emitter.emit(
      auditEntry({
        id: newId(),
        tenantId: event.tenantId,
        occurredAt: now().toISOString(),
        operation: AI_ASSIST_AUDIT_OPERATION[event.feature],
        entity: event.entity ?? "AiAssist",
        entityId: event.entityId ?? null,
        actor: auditActor({ userId: event.principalId }),
        after: {
          provider: event.providerLabel,
          model: event.model,
          outcome: event.outcome,
          ...(event.usage !== null
            ? {
                inputTokens: event.usage.inputTokens,
                outputTokens: event.usage.outputTokens,
                costUsd: event.usage.cost,
              }
            : {}),
        },
      }),
    );
  };
}
