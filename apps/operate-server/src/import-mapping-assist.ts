import type {
  ImportAssistAnswer,
  ImportAssistRequest,
  ImportMappingAssist,
} from "@crossengin/operate-runtime";

import { aiAssistRefusalOutput, type AiActionRecorder, type AiAssist } from "./ai-assist.js";

/** The bounds on one mapping suggestion. An answer is one short JSON list, so both are small. */
export const IMPORT_MAPPING_MAX_OUTPUT_TOKENS = 1_024;
export const IMPORT_MAPPING_MAX_RESPONSE_CHARS = 16_000;

/**
 * The import mapping's seam onto the deployment's one guarded model call (ADR-0492, ADR-0497): the
 * call itself is `AiAssist.complete` under the `import_mapping` feature's ceiling, and around it this
 * adds the one thing the seam promises — **every call is recorded before its answer is served**,
 * refused calls included, and an answer whose record cannot be written is not served (503
 * `ai_action_unrecorded`). The record carries the provider, the model, the outcome and the cost,
 * never the prompt or the answer.
 */
export function buildImportMappingAssist(
  assist: AiAssist,
  record: AiActionRecorder,
): ImportMappingAssist {
  return {
    mayReceiveClassifiedValues: assist.mayReceiveClassifiedValues,
    async ask(request: ImportAssistRequest): Promise<ImportAssistAnswer> {
      const result = await assist.complete({
        feature: "import_mapping",
        tenantId: request.tenantId,
        system: request.system,
        user: request.user,
        maxOutputTokens: IMPORT_MAPPING_MAX_OUTPUT_TOKENS,
        maxResponseChars: IMPORT_MAPPING_MAX_RESPONSE_CHARS,
        jsonMode: true,
      });
      try {
        await record({
          feature: "import_mapping",
          tenantId: request.tenantId,
          principalId: request.principalId,
          outcome: result.ok ? "answered" : result.refusal,
          providerLabel: assist.providerLabel,
          model: assist.model,
          usage: result.usage,
          entity: request.entity,
        });
      } catch {
        return {
          ok: false,
          output: {
            kind: "json",
            status: 503,
            body: {
              error: "ai_action_unrecorded",
              detail:
                "the mapping suggestion could not be recorded in the audit trail, so it was not served",
            },
          },
        };
      }
      if (!result.ok) return { ok: false, output: aiAssistRefusalOutput(result) };
      return { ok: true, text: result.text };
    },
  };
}
