import { readFile } from "node:fs/promises";
import { homedir } from "node:os";

import type { LlmProvider, TaskPolicyMap, TenantResidency } from "@crossengin/ai-providers";
import {
  AnthropicProvider,
  isAnthropicModel,
  type AnthropicModel,
} from "@crossengin/ai-providers-anthropic";
import {
  OpenAiProvider,
  isOpenAiChatModel,
  type OpenAiChatModel,
} from "@crossengin/ai-providers-openai";
import { LocalLlmProvider } from "@crossengin/ai-providers-local";
import { DefaultLlmRouter, type RouterResolution } from "@crossengin/ai-router";
import {
  computeManifestDiff,
  diffManifestSections,
  manifestHash,
  tryValidateManifest,
  validateManifest,
  type Manifest,
} from "@crossengin/kernel/manifest";

import { PostgresTranscript, type Transcript } from "@crossengin/ai-architect-pg";
import { ArchitectGuardRuntime } from "@crossengin/ai-architect-runtime";
import {
  PostgresTenantCostStore,
  monthlyPeriodKey,
  seedTenantMonthlyCost,
} from "@crossengin/ai-architect-runtime-pg";
import { createNodePgConnection, parsePgEnvConfig, type PgConnection } from "@crossengin/kernel-pg";

import {
  DEFAULT_ARCHITECT_SYSTEM_PROMPT,
  DEFAULT_CHAT_MAX_TOKENS,
  DEFAULT_CHAT_MODEL,
  DEFAULT_MAX_TOOL_ITERATIONS,
  DEFAULT_TENANT_ID,
  formatSessionSummary,
  interactiveApprover,
  lineReaderFromIterable,
  linesFromReadable,
  runChatRepl,
  type CompletionProvider,
  type LineReader,
} from "./chat.js";
import {
  autoApprover,
  buildToolCatalog,
  type ChatToolDefinition,
  type WriteApprover,
} from "./tools.js";
import { isHomeDirectory, resolveFileRoot } from "./file-confinement.js";
import type { ParsedCommand } from "./cli.js";
import { getBooleanFlag, getStringFlag } from "./cli.js";
import {
  formatManifestSectionDiff,
  formatManifestSummary,
  formatValidationErrors,
  printError,
  printJson,
  printSuccess,
  type IoStreams,
} from "./format.js";
import {
  buildManifestSummary,
  emptyManifest,
  readManifestFile,
  writeManifestFile,
} from "./manifest-io.js";

export interface RunContext {
  readonly io: IoStreams;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin?: AsyncIterable<string>;
  readonly lineReader?: LineReader;
  readonly providerOverride?: LlmProvider;
  readonly transcriptOverride?: Transcript;
}

export async function runInit(command: ParsedCommand, ctx: RunContext): Promise<number> {
  const [outputPath] = command.positional;
  if (outputPath === undefined) {
    printError(ctx.io, "init: missing output path. usage: crossengin init <path>");
    return 2;
  }
  const name = getStringFlag(command, "name") ?? "New CrossEngin Pack";
  const slug = getStringFlag(command, "slug") ?? "new-pack";
  const description = getStringFlag(command, "description") ?? undefined;
  const force = getBooleanFlag(command, "force");
  let manifest: Manifest;
  try {
    manifest = emptyManifest({ name, slug, description });
  } catch (err) {
    printError(ctx.io, `init: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  try {
    await writeManifestFile(outputPath, manifest, { force });
  } catch (err) {
    printError(ctx.io, `init: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (command.format === "json") {
    printJson(ctx.io, { ok: true, path: outputPath, hash: manifestHash(manifest) });
  } else {
    printSuccess(ctx.io, `wrote manifest scaffold to ${outputPath}`);
  }
  return 0;
}

export async function runValidate(command: ParsedCommand, ctx: RunContext): Promise<number> {
  const [path] = command.positional;
  if (path === undefined) {
    printError(ctx.io, "validate: missing path. usage: crossengin validate <path>");
    return 2;
  }
  let manifest: Manifest;
  try {
    manifest = await readManifestFile(path);
  } catch (err) {
    printError(ctx.io, `validate: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const result = tryValidateManifest(manifest);
  if (!result.ok) {
    if (command.format === "json") {
      printJson(ctx.io, { ok: false, errors: result.errors });
    } else {
      printError(ctx.io, formatValidationErrors(result.errors));
    }
    return 1;
  }
  try {
    validateManifest(manifest);
  } catch (err) {
    if (command.format === "json") {
      printJson(ctx.io, {
        ok: false,
        errors: [{ path: "manifest", message: err instanceof Error ? err.message : String(err) }],
      });
    } else {
      printError(ctx.io, `validate: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 1;
  }
  const summary = buildManifestSummary(manifest);
  if (command.format === "json") {
    printJson(ctx.io, { ok: true, summary });
  } else {
    printSuccess(ctx.io, "manifest is valid");
    printSuccess(ctx.io, formatManifestSummary(summary));
  }
  return 0;
}

export async function runDiff(command: ParsedCommand, ctx: RunContext): Promise<number> {
  const [oldPath, newPath] = command.positional;
  if (oldPath === undefined || newPath === undefined) {
    printError(ctx.io, "diff: missing path. usage: crossengin diff <old> <new>");
    return 2;
  }
  let oldManifest: Manifest;
  let newManifest: Manifest;
  try {
    oldManifest = await readManifestFile(oldPath);
    newManifest = await readManifestFile(newPath);
  } catch (err) {
    printError(ctx.io, `diff: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const diff = computeManifestDiff(oldManifest, newManifest);
  const sections = diffManifestSections(oldManifest, newManifest);
  if (command.format === "json") {
    printJson(ctx.io, { diff, sections });
    return 0;
  }
  printSuccess(ctx.io, formatManifestSectionDiff(sections));
  return 0;
}

export async function runHash(command: ParsedCommand, ctx: RunContext): Promise<number> {
  const [path] = command.positional;
  if (path === undefined) {
    printError(ctx.io, "hash: missing path. usage: crossengin hash <path>");
    return 2;
  }
  let manifest: Manifest;
  try {
    manifest = await readManifestFile(path);
  } catch (err) {
    printError(ctx.io, `hash: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const hash = manifestHash(manifest);
  if (command.format === "json") {
    printJson(ctx.io, { hash });
  } else {
    printSuccess(ctx.io, hash);
  }
  return 0;
}

export async function runPatch(command: ParsedCommand, ctx: RunContext): Promise<number> {
  const [basePath, patchPath] = command.positional;
  if (basePath === undefined || patchPath === undefined) {
    printError(ctx.io, "patch: missing path. usage: crossengin patch <base> <patch>");
    return 2;
  }
  let patchManifest: Manifest;
  try {
    patchManifest = await readManifestFile(patchPath);
  } catch (err) {
    printError(ctx.io, `patch: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const outputPath = getStringFlag(command, "output") ?? basePath;
  const force = getBooleanFlag(command, "force") || outputPath === basePath;
  try {
    await writeManifestFile(outputPath, patchManifest, { force });
  } catch (err) {
    printError(ctx.io, `patch: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const hash = manifestHash(patchManifest);
  if (command.format === "json") {
    printJson(ctx.io, { ok: true, path: outputPath, hash });
  } else {
    printSuccess(ctx.io, `wrote ${outputPath} (hash ${hash})`);
  }
  return 0;
}

export const DEFAULT_CHAT_OPENAI_MODEL: OpenAiChatModel = "gpt-4o";
export const DEFAULT_CHAT_LOCAL_MODEL = "llama3.1";
export const CHAT_PROVIDER_CHOICES: ReadonlySet<string> = new Set([
  "auto",
  "anthropic",
  "openai",
  "local",
]);

type ProviderBuild =
  | { readonly provider: CompletionProvider; readonly describeLastTurn: () => string | null }
  | { readonly error: string; readonly code: number };

function buildChatRouter(
  anthropic: AnthropicProvider,
  openai: OpenAiProvider,
  anthropicModel: AnthropicModel,
  openaiModel: OpenAiChatModel,
  onResolved: (resolution: RouterResolution) => void,
): DefaultLlmRouter {
  const providers = new Map<string, LlmProvider>([
    ["anthropic", anthropic],
    ["openai", openai],
  ]);
  const textChain = {
    primary: `anthropic/${anthropicModel}`,
    fallback: [`openai/${openaiModel}`],
  };
  const taskPolicies: TaskPolicyMap = {
    planner: textChain,
    executor: textChain,
    summarizer: textChain,
    "diff-narrator": textChain,
    classifier: textChain,
    rerank: textChain,
    embedding: { primary: "openai/text-embedding-3-small", fallback: [] },
  };
  return new DefaultLlmRouter({
    providers,
    taskPolicies,
    getTenantResidency: async (): Promise<TenantResidency> => "unrestricted",
    onResolved,
  });
}

function describeResolution(r: RouterResolution | null): string | null {
  if (r === null) return null;
  const model = r.modelId ?? "?";
  return r.fallbackDepth > 0 ? `${r.providerId}/${model} (fallback)` : `${r.providerId}/${model}`;
}

/**
 * Builds the chat completion source. An explicit `providerOverride` (tests)
 * wins. Otherwise: `--provider anthropic|openai` forces a single vendor;
 * `auto` (default) builds a multi-vendor `DefaultLlmRouter` (Anthropic
 * primary, OpenAI fallback) when both API keys are present, else the single
 * available provider.
 */
export function buildChatProvider(
  ctx: RunContext,
  opts: {
    model: AnthropicModel;
    openaiModel: OpenAiChatModel;
    choice: string;
    localModel?: string;
    localBaseUrl?: string;
    openaiBaseUrl?: string;
  },
): ProviderBuild {
  if (ctx.providerOverride !== undefined) {
    return { provider: ctx.providerOverride, describeLastTurn: () => null };
  }

  if (opts.choice === "local") {
    const localModel = opts.localModel ?? DEFAULT_CHAT_LOCAL_MODEL;
    const baseUrl =
      opts.localBaseUrl ?? ctx.env["LOCAL_LLM_BASE_URL"] ?? ctx.env["OLLAMA_BASE_URL"];
    const apiKey = ctx.env["LOCAL_LLM_API_KEY"];
    const provider = new LocalLlmProvider({
      defaultModel: localModel,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
    return { provider, describeLastTurn: () => `local/${localModel}` };
  }

  const anthropicKey = ctx.env["ANTHROPIC_API_KEY"];
  const openaiKey = ctx.env["OPENAI_API_KEY"];
  const hasAnthropic = anthropicKey !== undefined && anthropicKey.length > 0;
  const hasOpenai = openaiKey !== undefined && openaiKey.length > 0;
  const makeAnthropic = (): AnthropicProvider =>
    new AnthropicProvider({ apiKey: anthropicKey as string, defaultModel: opts.model });
  const openaiBaseUrl = opts.openaiBaseUrl ?? ctx.env["OPENAI_BASE_URL"];
  const makeOpenai = (): OpenAiProvider =>
    new OpenAiProvider({
      apiKey: openaiKey as string,
      defaultModel: opts.openaiModel,
      ...(openaiBaseUrl !== undefined && openaiBaseUrl.length > 0
        ? { baseUrl: openaiBaseUrl }
        : {}),
    });

  if (opts.choice === "anthropic") {
    if (!hasAnthropic)
      return { error: "chat: --provider anthropic requires ANTHROPIC_API_KEY.", code: 1 };
    return { provider: makeAnthropic(), describeLastTurn: () => `anthropic/${opts.model}` };
  }
  if (opts.choice === "openai") {
    if (!hasOpenai) return { error: "chat: --provider openai requires OPENAI_API_KEY.", code: 1 };
    return { provider: makeOpenai(), describeLastTurn: () => `openai/${opts.openaiModel}` };
  }
  if (hasAnthropic && hasOpenai) {
    let lastResolution: RouterResolution | null = null;
    const router = buildChatRouter(
      makeAnthropic(),
      makeOpenai(),
      opts.model,
      opts.openaiModel,
      (r) => {
        lastResolution = r;
      },
    );
    return { provider: router, describeLastTurn: () => describeResolution(lastResolution) };
  }
  if (hasAnthropic)
    return { provider: makeAnthropic(), describeLastTurn: () => `anthropic/${opts.model}` };
  if (hasOpenai)
    return { provider: makeOpenai(), describeLastTurn: () => `openai/${opts.openaiModel}` };
  return {
    error: "chat: set ANTHROPIC_API_KEY and/or OPENAI_API_KEY before running 'crossengin chat'.",
    code: 1,
  };
}

export async function runChat(command: ParsedCommand, ctx: RunContext): Promise<number> {
  const modelFlag = getStringFlag(command, "model") ?? DEFAULT_CHAT_MODEL;
  if (!isAnthropicModel(modelFlag)) {
    printError(ctx.io, `chat: unsupported model: ${modelFlag}`);
    return 2;
  }
  const model: AnthropicModel = modelFlag;
  const maxTokensFlag = getStringFlag(command, "max-tokens");
  const maxTokens =
    maxTokensFlag !== null ? Number.parseInt(maxTokensFlag, 10) : DEFAULT_CHAT_MAX_TOKENS;
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    printError(ctx.io, `chat: invalid --max-tokens: ${maxTokensFlag ?? ""}`);
    return 2;
  }
  let systemPrompt = DEFAULT_ARCHITECT_SYSTEM_PROMPT;
  const systemFlag = getStringFlag(command, "system");
  if (systemFlag !== null) systemPrompt = systemFlag;
  const systemFile = getStringFlag(command, "system-file");
  if (systemFile !== null) {
    try {
      systemPrompt = await readFile(systemFile, "utf8");
    } catch (err) {
      printError(
        ctx.io,
        `chat: failed to read --system-file: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }
  }
  const tenantId = getStringFlag(command, "tenant-id") ?? DEFAULT_TENANT_ID;
  const sessionId = getStringFlag(command, "session-id") ?? `cli-${Date.now().toString(36)}`;
  const prompt = getStringFlag(command, "prompt") ?? undefined;
  const oneShot = prompt !== undefined || getBooleanFlag(command, "one-shot");
  const toolsDisabled = getBooleanFlag(command, "no-tools");
  const allowFileRead = getBooleanFlag(command, "allow-file-read");
  const allowFileWrite = getBooleanFlag(command, "allow-file-write");
  const autoApprove = getBooleanFlag(command, "auto-approve-writes");
  const maxIterationsFlag = getStringFlag(command, "max-tool-iterations");
  const maxToolIterations =
    maxIterationsFlag !== null
      ? Number.parseInt(maxIterationsFlag, 10)
      : DEFAULT_MAX_TOOL_ITERATIONS;
  if (!Number.isFinite(maxToolIterations) || maxToolIterations <= 0) {
    printError(ctx.io, `chat: invalid --max-tool-iterations: ${maxIterationsFlag ?? ""}`);
    return 2;
  }
  const lines: LineReader =
    ctx.lineReader ??
    lineReaderFromIterable(
      ctx.stdin ?? (oneShot ? emptyStdin() : linesFromReadable(process.stdin)),
    );
  let approver: WriteApprover | undefined;
  if (allowFileWrite) {
    if (autoApprove) {
      approver = autoApprover(true);
    } else if (oneShot) {
      printError(
        ctx.io,
        "chat: --allow-file-write in one-shot mode requires --auto-approve-writes (no interactive prompt available).",
      );
      return 2;
    } else {
      approver = interactiveApprover({ io: ctx.io, reader: lines });
    }
  }
  const fileToolsEnabled = !toolsDisabled && (allowFileRead || allowFileWrite);
  if (command.flags.has("file-root") && !fileToolsEnabled) {
    // A root that confines nothing reads, in the invocation, as a confinement that is in force.
    printError(
      ctx.io,
      `chat: --file-root has no effect ${toolsDisabled ? "under --no-tools" : "without --allow-file-read or --allow-file-write"}; drop it or enable a file tool`,
    );
    return 2;
  }
  let fileRootDir: string | undefined;
  if (fileToolsEnabled) {
    const fileRootFlag = getStringFlag(command, "file-root");
    if (command.flags.has("file-root") && (fileRootFlag === null || fileRootFlag.length === 0)) {
      // A bare --file-root would otherwise fall back to the working directory, which is not what was asked.
      printError(ctx.io, "chat: --file-root needs a directory");
      return 2;
    }
    try {
      fileRootDir = await resolveFileRoot(fileRootFlag ?? process.cwd(), {
        implicit: fileRootFlag === null,
      });
    } catch (err) {
      printError(ctx.io, `chat: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
    // Said either way: this directory is what the file tools can hand to the model's vendor or overwrite.
    printError(
      ctx.io,
      `[tools] file root: ${fileRootDir}${(await isHomeDirectory(fileRootDir, homedir())) ? " — your home directory, as --file-root asked" : ""} (${[
        allowFileRead ? "read_file" : null,
        allowFileWrite
          ? `propose_manifest_edit, ${autoApprove ? "writes auto-approved with no review" : "each write shown as a diff for y/N"}`
          : null,
      ]
        .filter((x) => x !== null)
        .join("; ")})`,
    );
  }
  let toolCatalog: readonly ChatToolDefinition[] | undefined;
  if (!toolsDisabled) {
    toolCatalog = buildToolCatalog({
      allowFileRead,
      allowFileWrite,
      approver,
      ...(fileRootDir !== undefined ? { fileRootDir } : {}),
    });
  }

  const providerChoice = getStringFlag(command, "provider") ?? "auto";
  if (!CHAT_PROVIDER_CHOICES.has(providerChoice)) {
    printError(
      ctx.io,
      `chat: invalid --provider '${providerChoice}' (expected auto, anthropic, openai, or local).`,
    );
    return 2;
  }
  const openaiModelFlag = getStringFlag(command, "openai-model") ?? DEFAULT_CHAT_OPENAI_MODEL;
  if (!isOpenAiChatModel(openaiModelFlag)) {
    printError(ctx.io, `chat: unsupported --openai-model: ${openaiModelFlag}`);
    return 2;
  }
  const localModelFlag = getStringFlag(command, "local-model") ?? undefined;
  const localBaseUrlFlag = getStringFlag(command, "local-url") ?? undefined;
  const openaiBaseUrlFlag = getStringFlag(command, "openai-base-url") ?? undefined;

  const built = buildChatProvider(ctx, {
    model,
    openaiModel: openaiModelFlag,
    choice: providerChoice,
    localModel: localModelFlag,
    localBaseUrl: localBaseUrlFlag,
    openaiBaseUrl: openaiBaseUrlFlag,
  });
  if ("error" in built) {
    printError(ctx.io, built.error);
    return built.code;
  }
  const provider: CompletionProvider = built.provider;

  const persistFlag = getBooleanFlag(command, "persist");
  const costStoreFlag = getBooleanFlag(command, "cost-store");
  let transcript: Transcript | undefined = ctx.transcriptOverride;
  let pgConnection: PgConnection | null = null;
  // One Postgres connection backs both the transcript (--persist) and the durable cost store
  // (--cost-store); either flag opens it.
  if ((persistFlag && transcript === undefined) || costStoreFlag) {
    try {
      pgConnection = createNodePgConnection(parsePgEnvConfig(ctx.env));
    } catch (err) {
      printError(
        ctx.io,
        `chat: --persist / --cost-store require PG env vars (PGHOST/PGDATABASE/...): ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }
    if (persistFlag && transcript === undefined) transcript = new PostgresTranscript(pgConnection);
  }

  // Production cost governance: seed the guard from the tenant's durable monthly spend and persist each
  // turn's cost back, when a Postgres connection is available (--persist or --cost-store). Session
  // token/tool caps stay in-memory; the per-tenant monthly dollar ceiling is enforced against the shared,
  // durable total.
  const guard = new ArchitectGuardRuntime();
  let onTurnCost: ((dollars: number) => Promise<void>) | undefined;
  let durableCost = false;
  if (pgConnection !== null) {
    const costStore = new PostgresTenantCostStore(pgConnection);
    const periodKey = monthlyPeriodKey(new Date());
    try {
      await seedTenantMonthlyCost(costStore, guard.tracker, tenantId, new Date());
      onTurnCost = async (dollars: number): Promise<void> => {
        await costStore.addMonthly(tenantId, periodKey, dollars);
      };
      durableCost = true;
    } catch (err) {
      printError(
        ctx.io,
        `chat: failed to load durable cost state: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }
  }

  try {
    const result = await runChatRepl({
      provider,
      io: ctx.io,
      lines,
      systemPrompt,
      tenantId,
      sessionId,
      model,
      maxTokens,
      format: command.format,
      prompt,
      oneShot,
      toolCatalog,
      maxToolIterations,
      transcript,
      autoApprove,
      providerLabel: built.describeLastTurn,
      guard,
      ...(onTurnCost !== undefined ? { onTurnCost } : {}),
    });
    // With durable cost, the guard's tenant total is the seeded month-to-date plus this session's spend.
    const monthToDate = durableCost ? guard.tracker.tenant(tenantId).monthlyDollarsUsed : null;
    if (command.format === "json") {
      printJson(ctx.io, {
        ok: true,
        turns: result.turns,
        aggregateUsage: result.aggregateUsage,
        ...(monthToDate !== null ? { tenantMonthlyDollars: monthToDate } : {}),
      });
    } else {
      ctx.io.stdout.write(formatSessionSummary(result.turns, result.aggregateUsage, monthToDate));
    }
    return 0;
  } catch (err) {
    printError(ctx.io, `chat: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (pgConnection !== null) {
      await pgConnection.close().catch(() => {
        // Best-effort close; ignore errors during cleanup.
      });
    }
  }
}

async function* emptyStdin(): AsyncGenerator<string, void, void> {
  // Intentionally empty — one-shot mode skips the REPL loop entirely.
}

export interface VersionInfo {
  readonly cliVersion: string;
  readonly metaTablesCount: number;
}

export function runVersion(command: ParsedCommand, ctx: RunContext, info: VersionInfo): number {
  if (command.format === "json") {
    printJson(ctx.io, info);
  } else {
    printSuccess(ctx.io, `crossengin ${info.cliVersion}`);
    printSuccess(ctx.io, `META_TABLES: ${info.metaTablesCount.toString()}`);
  }
  return 0;
}
