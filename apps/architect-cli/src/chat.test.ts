import type {
  CompletionChunk,
  CompletionRequest,
  EmbeddingRequest,
  EmbeddingResponse,
  LlmProvider,
  ProviderCapabilities,
  ProviderPricing,
  Region,
} from "@crossengin/ai-providers";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ArchitectGuardRuntime } from "@crossengin/ai-architect-runtime";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_ARCHITECT_SYSTEM_PROMPT,
  NullTranscript,
  buildCompletionRequest,
  formatSessionSummary,
  formatUsageLine,
  interactiveApprover,
  jsonChunkRenderer,
  lineReaderFromIterable,
  linesFromReadable,
  plainTextRenderer,
  runChatExchange,
  runChatRepl,
  runChatTurn,
  systemPromptSha256,
  type Transcript,
  toolResultLine,
} from "./chat.js";
import type { IoStreams } from "./format.js";
import { buildToolCatalog } from "./tools.js";
import { emptyManifest } from "./manifest-io.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const SESSION = "sess-1";

function buffers(): { io: IoStreams; out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: { write: (chunk: string) => out.push(chunk) },
      stderr: { write: (chunk: string) => err.push(chunk) },
    },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

interface FakeProviderOptions {
  readonly responses: ReadonlyArray<readonly CompletionChunk[]>;
  readonly captured?: CompletionRequest[];
}

class FakeProvider implements LlmProvider {
  readonly id = "fake";
  readonly models: readonly string[] = ["fake-1"];
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    toolUse: false,
    jsonMode: false,
    embedding: false,
    maxContextTokens: 100_000,
    supportsThinking: false,
  };
  readonly residency: readonly Region[] = ["us"];
  readonly pricing: ProviderPricing = {
    inputPerMillionTokens: 1,
    outputPerMillionTokens: 2,
  };

  private callIndex = 0;

  constructor(private readonly opts: FakeProviderOptions) {}

  async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
    if (this.opts.captured !== undefined) this.opts.captured.push(req);
    const idx = Math.min(this.callIndex, this.opts.responses.length - 1);
    this.callIndex += 1;
    const chunks = this.opts.responses[idx];
    if (chunks === undefined) return;
    for (const chunk of chunks) yield chunk;
  }

  async embed(_req: EmbeddingRequest): Promise<EmbeddingResponse> {
    throw new Error("fake provider does not implement embed");
  }
}

const ONE_TURN_CHUNKS: readonly CompletionChunk[] = [
  { kind: "text", text: "Hello" },
  { kind: "text", text: " there" },
  {
    kind: "usage_final",
    usage: { inputTokens: 12, outputTokens: 6, cachedInputTokens: 0, cost: 0.0000045 },
  },
];

describe("buildCompletionRequest", () => {
  it("prepends a system message and appends the user input", () => {
    const req = buildCompletionRequest({
      userInput: "What is CrossEngin?",
      history: [],
      systemPrompt: "You are helpful.",
      tenantId: TENANT,
      sessionId: SESSION,
    });
    expect(req.messages).toHaveLength(2);
    expect(req.messages[0]?.role).toBe("system");
    expect(req.messages[0]?.content).toBe("You are helpful.");
    expect(req.messages[1]?.role).toBe("user");
    expect(req.messages[1]?.content).toBe("What is CrossEngin?");
    expect(req.task).toBe("executor");
    expect(req.tenantId).toBe(TENANT);
    expect(req.sessionId).toBe(SESSION);
  });

  it("preserves history between system and new user input", () => {
    const req = buildCompletionRequest({
      userInput: "Tell me more.",
      history: [
        { role: "user", content: "first" },
        { role: "assistant", content: "ack" },
      ],
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
    });
    expect(req.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(req.messages[3]?.content).toBe("Tell me more.");
  });

  it("threads model + maxTokens when supplied", () => {
    const req = buildCompletionRequest({
      userInput: "hi",
      history: [],
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      model: "claude-opus-4-7",
      maxTokens: 1024,
    });
    expect(req.model).toBe("claude-opus-4-7");
    expect(req.maxTokens).toBe(1024);
  });
});

describe("runChatTurn", () => {
  it("accumulates the assistant text from streamed chunks", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io, out } = buffers();
    const result = await runChatTurn(
      provider,
      {
        userInput: "hi",
        history: [],
        systemPrompt: "sys",
        tenantId: TENANT,
        sessionId: SESSION,
      },
      plainTextRenderer(io),
    );
    expect(result.record.assistantText).toBe("Hello there");
    expect(out()).toBe("Hello there");
  });

  it("prints the model's text and tool names with terminal controls made visible (H-29)", () => {
    // Text streamed before a tool call shares the terminal with the approval prompt: SGR 8 conceals
    // everything after it, so a diff printed next would be invisible to the person approving it.
    const { io, out } = buffers();
    const r = plainTextRenderer(io);
    r.onText("ok\u001b[8m");
    r.onToolCallStart("t1", "x\u009b2J");
    expect(out()).toBe("ok\\u{1b}[8m\n[tool_call:x\\u{9b}2J]");
    expect(out()).not.toMatch(/[\u001b\u009b]/);
  });

  it("captures usage_final into the record", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io } = buffers();
    const result = await runChatTurn(
      provider,
      {
        userInput: "hi",
        history: [],
        systemPrompt: "sys",
        tenantId: TENANT,
        sessionId: SESSION,
      },
      plainTextRenderer(io),
    );
    expect(result.record.usage?.inputTokens).toBe(12);
    expect(result.record.usage?.outputTokens).toBe(6);
  });

  it("appends user + assistant to history", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io } = buffers();
    const result = await runChatTurn(
      provider,
      {
        userInput: "hi",
        history: [{ role: "user", content: "prior" }],
        systemPrompt: "sys",
        tenantId: TENANT,
        sessionId: SESSION,
      },
      plainTextRenderer(io),
    );
    expect(result.history).toHaveLength(3);
    expect(result.history[1]?.content).toBe("hi");
    expect(result.history[2]?.content).toBe("Hello there");
  });

  it("collects tool_call_start events", async () => {
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "tool_call_start", id: "tc-1", name: "lookup" },
          { kind: "tool_call_arg_delta", id: "tc-1", delta: '{"a":' },
          { kind: "tool_call_arg_delta", id: "tc-1", delta: "1}" },
          { kind: "tool_call_end", id: "tc-1" },
          {
            kind: "usage_final",
            usage: { inputTokens: 5, outputTokens: 3, cost: 0 },
          },
        ],
      ],
    });
    const { io } = buffers();
    const result = await runChatTurn(
      provider,
      {
        userInput: "do thing",
        history: [],
        systemPrompt: "sys",
        tenantId: TENANT,
        sessionId: SESSION,
      },
      plainTextRenderer(io),
    );
    expect(result.record.toolCalls).toEqual([{ id: "tc-1", name: "lookup", input: { a: 1 } }]);
  });
});

describe("renderers", () => {
  it("plainTextRenderer writes text to stdout", () => {
    const { io, out } = buffers();
    const renderer = plainTextRenderer(io);
    renderer.onText("hi");
    renderer.onText(" there");
    expect(out()).toBe("hi there");
  });

  it("jsonChunkRenderer emits one JSON line per chunk", () => {
    const { io, out } = buffers();
    const renderer = jsonChunkRenderer(io);
    renderer.onText("hi");
    renderer.onUsage({ inputTokens: 1, outputTokens: 2, cost: 0.001 });
    const lines = out().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({ kind: "text", text: "hi" });
    expect(JSON.parse(lines[1]!)).toMatchObject({ kind: "usage_final" });
  });
});

describe("formatUsageLine", () => {
  it("formats usage without cached tokens", () => {
    const line = formatUsageLine({ inputTokens: 10, outputTokens: 5, cost: 0.000123 });
    expect(line).toBe("tokens in=10 out=5 cost=$0.000123");
  });

  it("includes cached tokens when > 0", () => {
    const line = formatUsageLine({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 7,
      cost: 0.0001,
    });
    expect(line).toContain("cached=7");
  });

  it("omits cached tokens when 0", () => {
    const line = formatUsageLine({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 0,
      cost: 0.0001,
    });
    expect(line).not.toContain("cached=");
  });

  it("appends the provider label when supplied", () => {
    const line = formatUsageLine(
      { inputTokens: 10, outputTokens: 5, cost: 0.0001 },
      "openai/gpt-4o",
    );
    expect(line).toContain("via openai/gpt-4o");
  });

  it("omits the provider label when null/empty", () => {
    expect(formatUsageLine({ inputTokens: 1, outputTokens: 1, cost: 0 }, null)).not.toContain(
      "via",
    );
    expect(formatUsageLine({ inputTokens: 1, outputTokens: 1, cost: 0 }, "")).not.toContain("via");
  });
});

describe("runChatRepl — one-shot", () => {
  it("runs a single turn with --prompt and exits", async () => {
    const captured: CompletionRequest[] = [];
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS], captured });
    const { io, out } = buffers();
    const result = await runChatRepl({
      provider,
      io,
      lines: lineReaderFromIterable(emptyAsyncIterable()),
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      format: "human",
      prompt: "hi",
      oneShot: true,
    });
    expect(result.turns).toBe(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.messages[1]?.content).toBe("hi");
    expect(out()).toContain("Hello there");
  });

  it("aggregates usage across the single turn", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io } = buffers();
    const result = await runChatRepl({
      provider,
      io,
      lines: lineReaderFromIterable(emptyAsyncIterable()),
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      format: "human",
      prompt: "hi",
      oneShot: true,
    });
    expect(result.aggregateUsage.inputTokens).toBe(12);
    expect(result.aggregateUsage.outputTokens).toBe(6);
  });
});

describe("runChatRepl — interactive", () => {
  it("processes stdin lines and runs a turn per non-blank line", async () => {
    const captured: CompletionRequest[] = [];
    const provider = new FakeProvider({
      responses: [ONE_TURN_CHUNKS, ONE_TURN_CHUNKS],
      captured,
    });
    const { io } = buffers();
    const result = await runChatRepl({
      provider,
      io,
      lines: lineReaderFromIterable(asyncIter(["first question", "second question"])),
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      format: "human",
      oneShot: false,
    });
    expect(result.turns).toBe(2);
    expect(captured).toHaveLength(2);
    expect(captured[1]?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
  });

  it("stops on /exit", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io } = buffers();
    const result = await runChatRepl({
      provider,
      io,
      lines: lineReaderFromIterable(asyncIter(["hi", "/exit", "should not run"])),
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      format: "human",
      oneShot: false,
    });
    expect(result.turns).toBe(1);
  });

  it("skips blank lines", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io } = buffers();
    const result = await runChatRepl({
      provider,
      io,
      lines: lineReaderFromIterable(asyncIter(["", "   ", "actual question"])),
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      format: "human",
      oneShot: false,
    });
    expect(result.turns).toBe(1);
  });

  it("emits JSON chunks per-line in json format", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io, out } = buffers();
    await runChatRepl({
      provider,
      io,
      lines: lineReaderFromIterable(asyncIter([])),
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      format: "json",
      prompt: "hi",
      oneShot: true,
    });
    const lines = out().trim().split("\n");
    const parsed = lines.map((l) => JSON.parse(l) as { kind: string });
    expect(parsed.some((p) => p.kind === "text")).toBe(true);
    expect(parsed.some((p) => p.kind === "usage_final")).toBe(true);
  });
});

describe("linesFromReadable", () => {
  it("splits a stream on newlines", async () => {
    const stream = makeReadable("first\nsecond\nthird\n");
    const lines: string[] = [];
    for await (const line of linesFromReadable(stream)) lines.push(line);
    expect(lines).toEqual(["first", "second", "third"]);
  });

  it("yields the trailing partial line when no final newline", async () => {
    const stream = makeReadable("alpha\nbeta");
    const lines: string[] = [];
    for await (const line of linesFromReadable(stream)) lines.push(line);
    expect(lines).toEqual(["alpha", "beta"]);
  });
});

describe("runChatExchange — tool dispatch", () => {
  it("runs a single user message through the tool loop, executes a tool, then completes", async () => {
    const captured: CompletionRequest[] = [];
    const validJson = JSON.stringify(emptyManifest({ name: "T", slug: "t" }));
    const provider = new FakeProvider({
      responses: [
        // Turn 1: assistant asks to validate
        [
          { kind: "text", text: "I'll validate this for you." },
          { kind: "tool_call_start", id: "tu_1", name: "validate_manifest" },
          {
            kind: "tool_call_arg_delta",
            id: "tu_1",
            delta: JSON.stringify({ manifest_json: validJson }),
          },
          { kind: "tool_call_end", id: "tu_1" },
          {
            kind: "usage_final",
            usage: { inputTokens: 10, outputTokens: 5, cost: 0.00002 },
          },
        ],
        // Turn 2: after tool result, assistant produces final text
        [
          { kind: "text", text: "It's valid." },
          {
            kind: "usage_final",
            usage: { inputTokens: 50, outputTokens: 4, cost: 0.00016 },
          },
        ],
      ],
      captured,
    });
    const { io, out } = buffers();
    const tools = buildToolCatalog();
    const result = await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "Please validate this manifest.",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      toolCatalog: tools,
    });
    expect(result.iterations).toBe(2);
    expect(result.toolInvocations).toHaveLength(1);
    expect(result.toolInvocations[0]?.name).toBe("validate_manifest");
    expect(result.toolInvocations[0]?.isError).toBe(false);
    expect(result.assistantText).toBe("It's valid.");
    expect(result.truncated).toBe(false);
    expect(out()).toContain("I'll validate this for you.");
    expect(out()).toContain("[tool validate_manifest OK]");
    expect(out()).toContain("It's valid.");
    // Continuation request should include the tool-role message + assistant.toolUses
    const lastReq = captured[1]!;
    const lastAssistant = lastReq.messages.find(
      (m, i, arr) => m.role === "assistant" && i === arr.length - 2,
    );
    expect(lastAssistant?.toolUses?.[0]?.id).toBe("tu_1");
    const toolMsg = lastReq.messages[lastReq.messages.length - 1]!;
    expect(toolMsg.role).toBe("tool");
    expect(toolMsg.toolCallId).toBe("tu_1");
  });

  it("aggregates usage across iterations", async () => {
    const validJson = JSON.stringify(emptyManifest({ name: "T", slug: "t" }));
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "tool_call_start", id: "tu_1", name: "hash_manifest" },
          {
            kind: "tool_call_arg_delta",
            id: "tu_1",
            delta: JSON.stringify({ manifest_json: validJson }),
          },
          { kind: "tool_call_end", id: "tu_1" },
          {
            kind: "usage_final",
            usage: { inputTokens: 10, outputTokens: 5, cost: 0.001 },
          },
        ],
        [
          { kind: "text", text: "done" },
          {
            kind: "usage_final",
            usage: { inputTokens: 20, outputTokens: 2, cost: 0.002 },
          },
        ],
      ],
    });
    const { io } = buffers();
    const result = await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "hash it",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      toolCatalog: buildToolCatalog(),
    });
    expect(result.usage?.inputTokens).toBe(30);
    expect(result.usage?.outputTokens).toBe(7);
    expect(result.usage?.cost).toBeCloseTo(0.003, 6);
  });

  it("truncates when maxToolIterations is hit", async () => {
    const looping = [
      { kind: "tool_call_start", id: "tu_n", name: "hash_manifest" } as const,
      {
        kind: "tool_call_arg_delta",
        id: "tu_n",
        delta: JSON.stringify({
          manifest_json: JSON.stringify(emptyManifest({ name: "X", slug: "x" })),
        }),
      } as const,
      { kind: "tool_call_end", id: "tu_n" } as const,
      {
        kind: "usage_final",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0 },
      } as const,
    ];
    const provider = new FakeProvider({
      responses: [looping, looping, looping, looping],
    });
    const { io } = buffers();
    const result = await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "loop",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      toolCatalog: buildToolCatalog(),
      maxToolIterations: 2,
    });
    expect(result.truncated).toBe(true);
    expect(result.iterations).toBe(2);
  });

  it("does NOT dispatch when toolCatalog is undefined (text-only mode)", async () => {
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "text", text: "Hi!" },
          {
            kind: "usage_final",
            usage: { inputTokens: 5, outputTokens: 2, cost: 0.00001 },
          },
        ],
      ],
    });
    const { io } = buffers();
    const result = await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "hi",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
    });
    expect(result.iterations).toBe(1);
    expect(result.toolInvocations).toEqual([]);
    expect(result.assistantText).toBe("Hi!");
  });

  it("emits tool_result NDJSON in --format=json", async () => {
    const validJson = JSON.stringify(emptyManifest({ name: "T", slug: "t" }));
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "tool_call_start", id: "tu_1", name: "summarize_manifest" },
          {
            kind: "tool_call_arg_delta",
            id: "tu_1",
            delta: JSON.stringify({ manifest_json: validJson }),
          },
          { kind: "tool_call_end", id: "tu_1" },
          {
            kind: "usage_final",
            usage: { inputTokens: 1, outputTokens: 1, cost: 0 },
          },
        ],
        [
          { kind: "text", text: "done" },
          {
            kind: "usage_final",
            usage: { inputTokens: 1, outputTokens: 1, cost: 0 },
          },
        ],
      ],
    });
    const { io, out } = buffers();
    await runChatExchange({
      provider,
      renderer: jsonChunkRenderer(io),
      io,
      format: "json",
      history: [],
      userInput: "summarize",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      toolCatalog: buildToolCatalog(),
    });
    const lines = out()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind: string });
    expect(lines.some((l) => l.kind === "tool_result")).toBe(true);
  });
});

describe("lineReaderFromIterable + interactiveApprover", () => {
  it("returns null on iterator exhaustion", async () => {
    const reader = lineReaderFromIterable(asyncIter([]));
    expect(await reader.next()).toBeNull();
  });

  it("yields lines in order", async () => {
    const reader = lineReaderFromIterable(asyncIter(["a", "b", "c"]));
    expect(await reader.next()).toBe("a");
    expect(await reader.next()).toBe("b");
    expect(await reader.next()).toBe("c");
    expect(await reader.next()).toBeNull();
  });

  it("interactiveApprover approves on 'y' (case-insensitive, trims)", async () => {
    const { io } = buffers();
    const reader = lineReaderFromIterable(asyncIter(["  Y  "]));
    const approver = interactiveApprover({ io, reader });
    expect(
      await approver.approve({
        path: "/x",
        isNew: true,
        newHash: "h",
        diffSummary: { entitiesAdded: 1, entitiesRemoved: 0, entitiesModified: 0 },
        details: [],
        unifiedDiff: [],
      }),
    ).toBe(true);
  });

  it("interactiveApprover prints every detail line before asking", async () => {
    // It printed the three counts and nothing else, so `y` approved changes nobody had been shown.
    const { io, out } = buffers();
    const reader = lineReaderFromIterable(asyncIter(["n"]));
    const approver = interactiveApprover({ io, reader });
    await approver.approve({
      path: "/x",
      isNew: false,
      newHash: "h",
      diffSummary: { entitiesAdded: 0, entitiesRemoved: 0, entitiesModified: 1 },
      details: [
        "! classification Patient.email pii → phi (between sensitive)",
        "  section entities: ~Patient",
      ],
      unifiedDiff: [],
    });
    const printed = out();
    expect(printed).toContain("    ! classification Patient.email pii → phi (between sensitive)\n");
    expect(printed.indexOf("section entities")).toBeLessThan(printed.indexOf("Apply? [y/N]"));
  });

  it("interactiveApprover prints the unified diff before asking, with terminal controls made visible", async () => {
    // The tool told the model a person "is shown the diff" while the prompt printed counts (H-29).
    const { io, out } = buffers();
    const reader = lineReaderFromIterable(asyncIter(["n"]));
    const approver = interactiveApprover({ io, reader });
    expect(approver.showsDiffToPerson).toBe(true);
    await approver.approve({
      path: "/x/m\u001b[1A.json",
      isNew: false,
      newHash: "h",
      diffSummary: { entitiesAdded: 0, entitiesRemoved: 0, entitiesModified: 0 },
      details: ["  section meta: ~name\u001b[2K"],
      unifiedDiff: [
        "--- a/m.json",
        "+++ b/m.json",
        "@@ -1,1 +1,1 @@",
        '-  "name": "A"',
        '+  "name": "B"\u009b2K',
      ],
    });
    const printed = out();
    // Escaped here as well as where the diff is built, so no producer of a request can reach the terminal raw.
    expect(printed).toContain('-  "name": "A"\n+  "name": "B"\\u{9b}2K\n');
    expect(printed).toContain("UPDATE /x/m\\u{1b}[1A.json");
    expect(printed).not.toContain("\u009b");
    expect(printed.indexOf('+  "name": "B"')).toBeLessThan(printed.indexOf("Apply? [y/N]"));
    expect(printed).toContain("~name\\u{1b}[2K");
    expect(printed).not.toContain("\u001b");
  });

  it("interactiveApprover approves on 'yes'", async () => {
    const { io } = buffers();
    const reader = lineReaderFromIterable(asyncIter(["yes"]));
    const approver = interactiveApprover({ io, reader });
    expect(
      await approver.approve({
        path: "/x",
        isNew: false,
        newHash: "h",
        diffSummary: { entitiesAdded: 0, entitiesRemoved: 0, entitiesModified: 0 },
        details: [],
        unifiedDiff: [],
      }),
    ).toBe(true);
  });

  it("interactiveApprover denies on anything else", async () => {
    const { io } = buffers();
    const reader = lineReaderFromIterable(asyncIter(["n", "no", "maybe"]));
    const approver = interactiveApprover({ io, reader });
    for (const _ of [0, 1, 2]) {
      void _;
      expect(
        await approver.approve({
          path: "/x",
          isNew: true,
          newHash: "h",
          diffSummary: { entitiesAdded: 0, entitiesRemoved: 0, entitiesModified: 0 },
          details: [],
          unifiedDiff: [],
        }),
      ).toBe(false);
    }
  });

  it("interactiveApprover denies on EOF", async () => {
    const { io } = buffers();
    const reader = lineReaderFromIterable(asyncIter([]));
    const approver = interactiveApprover({ io, reader });
    expect(
      await approver.approve({
        path: "/x",
        isNew: true,
        newHash: "h",
        diffSummary: { entitiesAdded: 0, entitiesRemoved: 0, entitiesModified: 0 },
        details: [],
        unifiedDiff: [],
      }),
    ).toBe(false);
  });

  it("interactiveApprover writes a prompt to stdout including path + hash", async () => {
    const { io, out } = buffers();
    const reader = lineReaderFromIterable(asyncIter(["n"]));
    const approver = interactiveApprover({ io, reader });
    await approver.approve({
      path: "/tmp/m.json",
      isNew: true,
      newHash: "deadbeef",
      diffSummary: { entitiesAdded: 3, entitiesRemoved: 1, entitiesModified: 0 },
      details: [],
      unifiedDiff: [],
    });
    expect(out()).toContain("/tmp/m.json");
    expect(out()).toContain("deadbeef");
    expect(out()).toContain("CREATE");
    expect(out()).toContain("+3");
    expect(out()).toContain("-1");
  });
});

describe("DEFAULT_ARCHITECT_SYSTEM_PROMPT", () => {
  it("mentions the CrossEngin Architect role", () => {
    expect(DEFAULT_ARCHITECT_SYSTEM_PROMPT.toLowerCase()).toContain("crossengin");
    expect(DEFAULT_ARCHITECT_SYSTEM_PROMPT.toLowerCase()).toContain("architect");
  });
});

async function* emptyAsyncIterable(): AsyncGenerator<string, void, void> {
  // intentionally empty
}

function asyncIter(items: readonly string[]): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item;
    },
  };
}

function makeReadable(text: string): NodeJS.ReadableStream {
  const chunks = [text];
  return {
    setEncoding(_encoding: string) {
      return this;
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  } as unknown as NodeJS.ReadableStream;
}

interface TranscriptCall {
  readonly kind: "session_start" | "message" | "tool_invocation" | "proposal" | "session_end";
  readonly payload: unknown;
}

function recordingTranscript(): { transcript: Transcript; calls: TranscriptCall[] } {
  const calls: TranscriptCall[] = [];
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const transcript: Transcript = {
    async onSessionStart(input) {
      calls.push({ kind: "session_start", payload: input });
      return {
        id: sessionId,
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        model: input.model,
        systemPromptSha256: input.systemPromptSha256,
        startedAt: "2026-05-17T12:00:00.000Z",
        endedAt: null,
        turnCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsd: 0,
      };
    },
    async onMessage(input) {
      calls.push({ kind: "message", payload: input });
      return {
        id: `msg-${calls.length.toString()}`,
        tenantId: TENANT,
        sessionId,
        turnIndex: input.turnIndex,
        messageIndex: input.messageIndex,
        role: input.role,
        content: input.content,
        toolCallId: input.toolCallId ?? null,
        toolUses:
          input.toolUses === undefined
            ? null
            : input.toolUses === null
              ? null
              : [...input.toolUses],
        inputTokens: input.inputTokens ?? null,
        outputTokens: input.outputTokens ?? null,
        cachedInputTokens: input.cachedInputTokens ?? null,
        costUsd: input.costUsd ?? null,
        createdAt: "2026-05-17T12:00:00.000Z",
      };
    },
    async onToolInvocation(input) {
      calls.push({ kind: "tool_invocation", payload: input });
      return {
        id: `ti-${calls.length.toString()}`,
        tenantId: TENANT,
        sessionId,
        messageId: input.messageId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        input: input.input,
        output: input.output,
        isError: input.isError,
        durationMs: input.durationMs,
        startedAt: "2026-05-17T12:00:00.000Z",
      };
    },
    async onProposal(input) {
      calls.push({ kind: "proposal", payload: input });
      return {
        id: `prop-${calls.length.toString()}`,
        tenantId: TENANT,
        sessionId,
        toolInvocationId: input.toolInvocationId,
        targetPath: input.targetPath,
        isNew: input.isNew,
        oldHash: input.oldHash,
        newHash: input.newHash,
        entitiesAdded: input.entitiesAdded,
        entitiesRemoved: input.entitiesRemoved,
        entitiesModified: input.entitiesModified,
        decision: input.decision,
        applied: input.applied,
        denialReason: input.denialReason,
        proposedAt: "2026-05-17T12:00:00.000Z",
        decidedAt: "2026-05-17T12:00:00.000Z",
      };
    },
    async onSessionEnd(input) {
      calls.push({ kind: "session_end", payload: input });
      return {
        id: sessionId,
        tenantId: TENANT,
        sessionId: "cli-1",
        model: "claude-sonnet-4-6",
        systemPromptSha256: null,
        startedAt: "2026-05-17T12:00:00.000Z",
        endedAt: "2026-05-17T12:00:05.000Z",
        turnCount: input.turnCount,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cachedInputTokens: input.cachedInputTokens,
        costUsd: input.costUsd,
      };
    },
  };
  return { transcript, calls };
}

describe("systemPromptSha256", () => {
  it("returns a 64-char hex hash", () => {
    expect(systemPromptSha256("hello")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic", () => {
    expect(systemPromptSha256("x")).toBe(systemPromptSha256("x"));
  });
});

describe("NullTranscript", () => {
  it("returns dummy records without throwing", async () => {
    const s = await NullTranscript.onSessionStart({
      tenantId: TENANT,
      sessionId: "cli-1",
      model: "claude-sonnet-4-6",
      systemPromptSha256: null,
    });
    expect(s.id).toMatch(/^0[0-9a-f-]+0$/);
    const end = await NullTranscript.onSessionEnd({
      turnCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsd: 0,
    });
    expect(end).toBeNull();
  });
});

describe("runChatExchange — transcript wiring", () => {
  it("emits onMessage(user) → onMessage(assistant) for a simple text turn", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io } = buffers();
    const { transcript, calls } = recordingTranscript();
    await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "hi",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      transcript,
      turnIndex: 0,
    });
    const kinds = calls.map((c) => c.kind);
    expect(kinds).toEqual(["message", "message"]);
    expect((calls[0]?.payload as { role: string }).role).toBe("user");
    expect((calls[1]?.payload as { role: string }).role).toBe("assistant");
  });

  it("emits tool_invocation + tool message for a tool-using turn", async () => {
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "tool_call_start", id: "tu_1", name: "hash_manifest" },
          {
            kind: "tool_call_arg_delta",
            id: "tu_1",
            delta: JSON.stringify({
              manifest_json: JSON.stringify(emptyManifest({ name: "T", slug: "t" })),
            }),
          },
          { kind: "tool_call_end", id: "tu_1" },
          { kind: "usage_final", usage: { inputTokens: 1, outputTokens: 1, cost: 0 } },
        ],
        [
          { kind: "text", text: "done" },
          { kind: "usage_final", usage: { inputTokens: 1, outputTokens: 1, cost: 0 } },
        ],
      ],
    });
    const { io } = buffers();
    const { transcript, calls } = recordingTranscript();
    await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "hash it",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      toolCatalog: buildToolCatalog(),
      transcript,
    });
    const kinds = calls.map((c) => c.kind);
    expect(kinds).toContain("tool_invocation");
    const ti = calls.find((c) => c.kind === "tool_invocation");
    expect((ti?.payload as { toolName: string }).toolName).toBe("hash_manifest");
    const toolMsg = calls.find(
      (c) => c.kind === "message" && (c.payload as { role: string }).role === "tool",
    );
    expect(toolMsg).toBeDefined();
  });

  it("emits onProposal for propose_manifest_edit (auto-approve, applied)", async () => {
    const validJson = JSON.stringify(emptyManifest({ name: "X", slug: "x" }));
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "tool_call_start", id: "tu_1", name: "propose_manifest_edit" },
          {
            kind: "tool_call_arg_delta",
            id: "tu_1",
            delta: JSON.stringify({
              path: "test-output-not-written.json",
              new_manifest_json: validJson,
            }),
          },
          { kind: "tool_call_end", id: "tu_1" },
          { kind: "usage_final", usage: { inputTokens: 1, outputTokens: 1, cost: 0 } },
        ],
        [
          { kind: "text", text: "written" },
          { kind: "usage_final", usage: { inputTokens: 1, outputTokens: 1, cost: 0 } },
        ],
      ],
    });
    const { io } = buffers();
    const { transcript, calls } = recordingTranscript();
    // Use an approver that records but DENIES so we don't actually write to disk
    const tools = buildToolCatalog({
      allowFileWrite: true,
      approver: {
        async approve() {
          return false;
        },
      },
      fileRootDir: await mkdtemp(join(tmpdir(), "chat-proposal-")),
    });
    await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "write it",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      toolCatalog: tools,
      transcript,
      autoApprove: false,
    });
    const proposal = calls.find((c) => c.kind === "proposal");
    expect(proposal).toBeDefined();
    const payload = proposal?.payload as {
      decision: string;
      applied: boolean;
      targetPath: string;
    };
    expect(payload.decision).toBe("interactive_denied");
    expect(payload.applied).toBe(false);
    // Root-relative: the absolute path on this machine is not the model's business (H-29).
    expect(payload.targetPath).toBe("test-output-not-written.json");
  });
});

describe("runChatRepl — transcript wiring", () => {
  it("emits onSessionStart at the beginning and onSessionEnd at the end (one-shot)", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io } = buffers();
    const { transcript, calls } = recordingTranscript();
    await runChatRepl({
      provider,
      io,
      lines: lineReaderFromIterable(asyncIter([])),
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      format: "human",
      prompt: "hi",
      oneShot: true,
      transcript,
    });
    expect(calls[0]?.kind).toBe("session_start");
    expect(calls[calls.length - 1]?.kind).toBe("session_end");
    const sessionEnd = calls[calls.length - 1]?.payload as { turnCount: number };
    expect(sessionEnd.turnCount).toBe(1);
  });

  it("threads system prompt hash through onSessionStart", async () => {
    const provider = new FakeProvider({ responses: [ONE_TURN_CHUNKS] });
    const { io } = buffers();
    const { transcript, calls } = recordingTranscript();
    await runChatRepl({
      provider,
      io,
      lines: lineReaderFromIterable(asyncIter([])),
      systemPrompt: "test prompt",
      tenantId: TENANT,
      sessionId: SESSION,
      format: "human",
      prompt: "hi",
      oneShot: true,
      transcript,
    });
    const start = calls[0]?.payload as { systemPromptSha256: string };
    expect(start.systemPromptSha256).toBe(systemPromptSha256("test prompt"));
  });

  it("aggregates per-exchange usage into the onSessionEnd totals", async () => {
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "text", text: "first" },
          { kind: "usage_final", usage: { inputTokens: 10, outputTokens: 3, cost: 0.001 } },
        ],
        [
          { kind: "text", text: "second" },
          { kind: "usage_final", usage: { inputTokens: 20, outputTokens: 5, cost: 0.002 } },
        ],
      ],
    });
    const { io } = buffers();
    const { transcript, calls } = recordingTranscript();
    await runChatRepl({
      provider,
      io,
      lines: lineReaderFromIterable(asyncIter(["first q", "second q"])),
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      format: "human",
      oneShot: false,
      transcript,
    });
    const end = calls[calls.length - 1]?.payload as {
      turnCount: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
    };
    expect(end.turnCount).toBe(2);
    expect(end.inputTokens).toBe(30);
    expect(end.outputTokens).toBe(8);
    expect(end.costUsd).toBeCloseTo(0.003, 6);
  });
});

describe("runChatExchange — cost guard", () => {
  it("blocks a turn before calling the provider when the session token ceiling is reached", async () => {
    const captured: CompletionRequest[] = [];
    const provider = new FakeProvider({ responses: [[...ONE_TURN_CHUNKS]], captured });
    const guard = new ArchitectGuardRuntime();
    guard.recordTokens(SESSION, 50_000); // at the 50k session ceiling
    const { io, out } = buffers();
    const result = await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "hello",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      guard,
    });
    expect(captured).toHaveLength(0); // provider never called
    expect(result.usage).toBeNull();
    expect(result.iterations).toBe(0);
    expect(result.assistantText).toMatch(/blocked by the AI Architect cost guard/);
    expect(out()).toMatch(/session token ceiling/);
  });

  it("records a turn's tokens + cost into the guard's cost state", async () => {
    const provider = new FakeProvider({ responses: [[...ONE_TURN_CHUNKS]] });
    const guard = new ArchitectGuardRuntime();
    const { io } = buffers();
    await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "hello",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      guard,
    });
    // ONE_TURN_CHUNKS usage: in 12 + out 6 = 18 tokens, cost 0.0000045.
    expect(guard.tracker.session(SESSION).tokensUsed).toBe(18);
    expect(guard.tracker.tenant(TENANT).monthlyDollarsUsed).toBeCloseTo(0.0000045, 10);
  });

  it("blocks a tool at its per-tool session cap without executing it", async () => {
    const validJson = JSON.stringify(emptyManifest({ name: "T", slug: "t" }));
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "text", text: "validating" },
          { kind: "tool_call_start", id: "tu_1", name: "validate_manifest" },
          {
            kind: "tool_call_arg_delta",
            id: "tu_1",
            delta: JSON.stringify({ manifest_json: validJson }),
          },
          { kind: "tool_call_end", id: "tu_1" },
          { kind: "usage_final", usage: { inputTokens: 10, outputTokens: 5, cost: 0.00002 } },
        ],
        [
          { kind: "text", text: "done" },
          { kind: "usage_final", usage: { inputTokens: 5, outputTokens: 2, cost: 0.00001 } },
        ],
      ],
    });
    const guard = new ArchitectGuardRuntime();
    // Fill the per-tool session cap (8) for validate_manifest, spread across turns.
    for (let i = 0; i < 8; i += 1) {
      guard.beginTurn(SESSION);
      guard.recordToolCall(SESSION, "validate_manifest");
    }
    const { io } = buffers();
    const result = await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "validate",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      toolCatalog: buildToolCatalog(),
      guard,
    });
    expect(result.toolInvocations).toHaveLength(1);
    expect(result.toolInvocations[0]?.isError).toBe(true);
    expect(result.toolInvocations[0]?.output).toMatch(/blocked by the cost guard/);
  });
});

describe("runChatExchange — durable cost sink", () => {
  it("calls onTurnCost with each turn's dollar cost", async () => {
    const validJson = JSON.stringify(emptyManifest({ name: "T", slug: "t" }));
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "text", text: "validating" },
          { kind: "tool_call_start", id: "tu_1", name: "validate_manifest" },
          {
            kind: "tool_call_arg_delta",
            id: "tu_1",
            delta: JSON.stringify({ manifest_json: validJson }),
          },
          { kind: "tool_call_end", id: "tu_1" },
          { kind: "usage_final", usage: { inputTokens: 10, outputTokens: 5, cost: 0.02 } },
        ],
        [
          { kind: "text", text: "done" },
          { kind: "usage_final", usage: { inputTokens: 5, outputTokens: 2, cost: 0.01 } },
        ],
      ],
    });
    const persisted: number[] = [];
    const { io } = buffers();
    await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "validate",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      toolCatalog: buildToolCatalog(),
      onTurnCost: (d) => {
        persisted.push(d);
      },
    });
    // Two turns billed: the initial (0.02) + the continuation (0.01).
    expect(persisted).toEqual([0.02, 0.01]);
  });

  it("skips zero-cost turns", async () => {
    const provider = new FakeProvider({
      responses: [
        [
          { kind: "text", text: "hi" },
          { kind: "usage_final", usage: { inputTokens: 1, outputTokens: 1, cost: 0 } },
        ],
      ],
    });
    const persisted: number[] = [];
    const { io } = buffers();
    await runChatExchange({
      provider,
      renderer: plainTextRenderer(io),
      io,
      format: "human",
      history: [],
      userInput: "hi",
      systemPrompt: "sys",
      tenantId: TENANT,
      sessionId: SESSION,
      onTurnCost: (d) => {
        persisted.push(d);
      },
    });
    expect(persisted).toEqual([]);
  });
});

describe("formatSessionSummary", () => {
  const usage = { inputTokens: 100, outputTokens: 40, cost: 0.0123 };

  it("omits the spend line when durable cost is not tracked (monthToDate null)", () => {
    const s = formatSessionSummary(3, usage, null);
    expect(s).toContain("Session ended after 3 turn(s)");
    expect(s).toContain("cost=$0.012300");
    expect(s).not.toContain("month-to-date");
  });

  it("appends the tenant month-to-date spend when tracked", () => {
    const s = formatSessionSummary(2, usage, 4.5);
    expect(s).toContain("Session ended after 2 turn(s)");
    expect(s).toContain("Tenant month-to-date spend: $4.500000.");
  });
});

describe("toolResultLine — a manifest edit the tool did not write (ADR-0485)", () => {
  it("says a hard refusal is NOT APPLIED and prints its reason in full, where it used to print OK and cut at 240", () => {
    const message = "x".repeat(300);
    const output = JSON.stringify({
      applied: false,
      reason: "refused",
      refusal: "weaken_encryption_below_pack_minimum",
      message,
      citation: "HIPAA §164.312(a)(2)(iv)",
      auditSeverity: "P0",
    });
    const line = toolResultLine("propose_manifest_edit", { output, isError: false });
    expect(line).toMatch(/^\[tool propose_manifest_edit NOT APPLIED \(refused\)\]/);
    expect(line).toContain("weaken_encryption_below_pack_minimum");
    expect(line).toContain(message);
    expect(line).toContain("HIPAA");
    expect(line).not.toContain(" OK]");
  });

  it("names every other not-applied reason the same way", () => {
    const line = toolResultLine("propose_manifest_edit", {
      output: JSON.stringify({ applied: false, reason: "user_denied", path: "m.json" }),
      isError: false,
    });
    expect(line).toBe("[tool propose_manifest_edit NOT APPLIED (user_denied)]");
  });

  it("keeps OK for an applied edit and for every other tool, and ERROR for an error", () => {
    const applied = JSON.stringify({ applied: true, path: "m.json" });
    expect(toolResultLine("propose_manifest_edit", { output: applied, isError: false })).toMatch(
      / OK\] /,
    );
    const notApplied = JSON.stringify({ applied: false, reason: "refused" });
    // Only the manifest-edit tool's results carry this shape; another tool's look-alike is not read.
    expect(toolResultLine("validate_manifest", { output: notApplied, isError: false })).toMatch(
      / OK\] /,
    );
    expect(
      toolResultLine("propose_manifest_edit", { output: '{"error":"x"}', isError: true }),
    ).toMatch(/ ERROR\] /);
    expect(toolResultLine("propose_manifest_edit", { output: "not json", isError: false })).toMatch(
      / OK\] /,
    );
  });
});
