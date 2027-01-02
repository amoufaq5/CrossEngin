import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import type { CompletionChunk, CompletionRequest, ProviderPricing } from "@crossengin/ai-providers";
import { MockLlmProvider } from "@crossengin/ai-providers";
import { AnthropicProvider } from "@crossengin/ai-providers-anthropic";
import { DEFAULT_LOCAL_MODEL, LocalLlmProvider } from "@crossengin/ai-providers-local";
import { OpenAiProvider } from "@crossengin/ai-providers-openai";
import {
  ManifestSchema,
  resolveManifest,
  tryValidateManifest,
  type Manifest,
} from "@crossengin/kernel/manifest";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { stripComments } from "@crossengin/testing/strategy";

import {
  DESIGN_EXAMPLE_MANIFEST,
  designErasureIssues,
  designFunnelStepIssues,
  designReportTimeFieldIssues,
  designJobIssues,
  designJobSpecLines,
  moneyMarkerIssues,
  parentLineageIssues,
  DESIGN_FAILURE_FAULT,
  DESIGN_FAILURE_KINDS,
  DESIGN_FAULTS,
  DESIGN_PROGRESS_CHARS_STEP,
  MAX_DESIGN_ATTEMPTS,
  MAX_DESIGN_DESCRIPTION_CHARS,
  MAX_DESIGN_RESPONSE_CHARS,
  buildDesignDesigner,
  buildDesignProviderFromEnv,
  buildDesignSystemPrompt,
  designExampleManifestFor,
  designManifest,
  designParentPackOf,
  ensureRolesInManifest,
  graftedRoleLabel,
  extractJsonObject,
  normalizeGeneratedManifest,
  type DesignCompletionProvider,
  type DesignProgress,
  type DesignSpend,
} from "./ai-design.js";

type Turn = readonly CompletionChunk[] | Error;

function scriptedProvider(turns: readonly Turn[]): {
  provider: DesignCompletionProvider;
  requests: CompletionRequest[];
} {
  const requests: CompletionRequest[] = [];
  let index = 0;
  const provider: DesignCompletionProvider = {
    complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
      requests.push(req);
      const turn = turns[Math.min(index, turns.length - 1)] ?? [];
      index += 1;
      return (async function* (): AsyncGenerator<CompletionChunk> {
        if (turn instanceof Error) throw turn;
        for (const chunk of turn) yield chunk;
      })();
    },
  };
  return { provider, requests };
}

function textTurn(text: string, usage?: { input: number; output: number; cost: number }): Turn {
  const chunks: CompletionChunk[] = [{ kind: "text", text }];
  if (usage !== undefined) {
    chunks.push({
      kind: "usage_final",
      usage: { inputTokens: usage.input, outputTokens: usage.output, cost: usage.cost },
    });
  }
  return chunks;
}

const DESIGN_TENANT = "00000000-0000-4000-8000-0000000000d1";
/** A parent that carries no labels and no roles: the claim, for tests about something else. */
const NO_PARENT_LABELS = { translations: {}, roles: {} } as const;
const VALID_JSON = JSON.stringify(DESIGN_EXAMPLE_MANIFEST);

/**
 * The example with its one reference aimed at an entity that does not exist — the fixture seven
 * tests use to reach the cross-validation arm.
 *
 * It **throws** rather than returning the manifest unchanged when it cannot find the field to
 * break, and that is the whole point of the guard: the previous version looked for `WorkOrder`
 * behind an `if (target !== undefined)`, so renaming the example's entity turned it into a silent
 * no-op and seven tests went on passing while asserting the opposite of their own titles. A
 * fixture that cannot produce the condition it is named for must fail, not pass.
 */
function brokenManifestJson(): string {
  const clone = JSON.parse(VALID_JSON) as Record<string, unknown>;
  const entities = clone["entities"] as {
    name: string;
    fields: { name: string; type: { kind: string; target?: string } }[];
  }[];
  const visit = entities.find((e) => e.name === "ServiceVisit");
  const customerField = visit?.fields.find((f) => f.name === "customer");
  if (customerField?.type.target === undefined) {
    throw new Error(
      "brokenManifestJson: no ServiceVisit.customer reference field to break — " +
        "DESIGN_EXAMPLE_MANIFEST changed shape and this fixture no longer breaks anything",
    );
  }
  customerField.type.target = "Missing";
  return JSON.stringify(clone);
}

function chunkedTurn(text: string, chunkSize: number): Turn {
  const chunks: CompletionChunk[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push({ kind: "text", text: text.slice(i, i + chunkSize) });
  }
  return chunks;
}

function collector(): { events: DesignProgress[]; listener: (p: DesignProgress) => void } {
  const events: DesignProgress[] = [];
  return { events, listener: (p: DesignProgress): void => void events.push(p) };
}

function phaseSequence(events: readonly DesignProgress[]): string[] {
  return events.map((e) => e.phase).filter((phase, i, all) => phase !== all[i - 1]);
}

/** The example as a child of the given pack: the shape the with-parent prompt asks for. */
function exampleExtending(slug: string): Manifest {
  return ManifestSchema.parse({
    ...DESIGN_EXAMPLE_MANIFEST,
    meta: { ...(DESIGN_EXAMPLE_MANIFEST["meta"] as Record<string, unknown>), extends: [slug] },
  });
}

describe("DESIGN_EXAMPLE_MANIFEST fixture", () => {
  it("parses under ManifestSchema and passes kernel cross-validation", () => {
    const parsed = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);
    expect(tryValidateManifest(parsed)).toEqual({ ok: true });
  });

  it("is embedded verbatim in the standalone prompt, and as a child in the with-parent one", () => {
    const json = JSON.stringify(DESIGN_EXAMPLE_MANIFEST, null, 2);
    expect(buildDesignSystemPrompt({ parentPack: null })).toContain(json);
    const parent = {
      slug: "operate-erp/core",
      entityNames: ["Invoice"],
      jobs: [],
      labels: NO_PARENT_LABELS,
    };
    const withParent = buildDesignSystemPrompt({ parentPack: parent });
    // The with-parent prompt shows the example extending its parent rather than the standalone
    // one with a sentence beside it saying the reply must differ (ADR-0470).
    expect(withParent).not.toContain(json);
    expect(withParent).toContain(JSON.stringify(designExampleManifestFor(parent), null, 2));
    expect(buildDesignSystemPrompt({ parentPack: null })).toContain("ONLY a single JSON object");
  });

  // The standalone prompt's bytes are part of every deployment that serves no pack; adding the
  // with-parent example must not move them.
  it("leaves the standalone example byte-identical", () => {
    expect(designExampleManifestFor(null)).toBe(DESIGN_EXAMPLE_MANIFEST);
    expect(JSON.stringify(designExampleManifestFor(null))).toBe(
      JSON.stringify(DESIGN_EXAMPLE_MANIFEST),
    );
  });

  // The with-parent prompt's example is now a thing `designManifest` would accept and the
  // deployment can serve: it passes the lineage check, validates alone, and resolves against the
  // real parent. Before ADR-0470 the example the model was shown failed `parentLineageIssues`.
  it("shows an example that extends the real parent and passes the lineage check", async () => {
    const core = buildErpCorePack();
    const parent = {
      slug: core.meta.slug,
      entityNames: (core.entities ?? []).map((e) => e.name),
      jobs: [],
      labels: NO_PARENT_LABELS,
    };
    const shown = ManifestSchema.parse(designExampleManifestFor(parent));
    expect(shown.meta.extends).toEqual([core.meta.slug]);
    expect(parentLineageIssues(shown, parent)).toEqual([]);
    expect(parentLineageIssues(ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST), parent)).toHaveLength(
      1,
    );
    expect(tryValidateManifest(shown)).toEqual({ ok: true });
    const resolved = await resolveManifest(shown, {
      registry: {
        getManifest: async (id): Promise<Manifest | null> => (id === core.meta.slug ? core : null),
      },
    });
    expect(tryValidateManifest(resolved)).toEqual({ ok: true });
  });

  it("declares a lifecycle whose transitions are all granted", () => {
    const parsed = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);
    const workflow = parsed.workflows?.["service_visit_lifecycle"];
    expect(workflow?.kind).toBe("entityLifecycle");
    if (workflow?.kind !== "entityLifecycle") throw new Error("expected an entityLifecycle");
    expect(workflow.entity).toBe("ServiceVisit");
    expect(workflow.stateField).toBe("status");
    const granted = Object.keys(parsed.permissions?.["ServiceVisit"]?.transitions ?? {}).sort();
    expect(granted).toEqual(workflow.transitions.map((t) => t.name).sort());
  });

  // The state column's enum values are the states the store writes into it. Nothing in the kernel
  // compares the two, so a worked example that got it wrong would teach the model a value set no
  // transition can satisfy.
  it("gives the state field an enum covering exactly the declared states", () => {
    const parsed = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);
    const workflow = parsed.workflows?.["service_visit_lifecycle"];
    if (workflow?.kind !== "entityLifecycle") throw new Error("expected an entityLifecycle");
    const entity = parsed.entities?.find((e) => e.name === workflow.entity);
    const field = entity?.fields.find((f) => f.name === workflow.stateField);
    expect(field?.type.kind).toBe("enum");
    const values = field?.type.kind === "enum" ? [...field.type.values].sort() : [];
    expect(values).toEqual(workflow.states.map((s) => s.name).sort());
  });

  // Every entity name in the example is outside the seven shipped packs, so the example never
  // contradicts the "do not reuse a parent entity name" list the with-parent prompt prints.
  it("declares no entity name that erp-core already declares", () => {
    const core = buildErpCorePack();
    const parentNames = new Set((core.entities ?? []).map((e) => e.name));
    const parsed = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);
    const collisions = (parsed.entities ?? [])
      .map((e) => e.name)
      .filter((name) => parentNames.has(name));
    expect(collisions).toEqual([]);
  });

  // The end-to-end proof that what the with-parent prompt asks for is a thing the platform
  // accepts: the example plus `extends` validates on its own (which is all `designManifest`
  // checks), resolves against the real pack, and the merged result validates too.
  it("validates as a child of the real erp-core pack, before and after resolution", async () => {
    const core = buildErpCorePack();
    const child = exampleExtending(core.meta.slug);
    expect(tryValidateManifest(child)).toEqual({ ok: true });

    const resolved = await resolveManifest(child, {
      registry: {
        getManifest: async (id): Promise<Manifest | null> => (id === core.meta.slug ? core : null),
      },
    });
    expect(tryValidateManifest(resolved)).toEqual({ ok: true });
    expect(resolved.meta.extends).toBeUndefined();
    expect(resolved.meta.manifestResolution?.parents.map((p) => p.slug)).toEqual([core.meta.slug]);
    // The child's two entities and its workflow are added to the parent's, not substituted for them.
    expect((resolved.entities ?? []).length).toBe((core.entities ?? []).length + 2);
    expect(Object.keys(resolved.workflows ?? {}).length).toBe(
      Object.keys(core.workflows ?? {}).length + 1,
    );
    expect((resolved.entities ?? []).map((e) => e.name)).toContain("Invoice");
  });

  // Why the with-parent prompt prints the parent's entity names at all: this is the one rule in it
  // that `designManifest`'s retry loop cannot enforce. A colliding child passes every check the
  // design loop makes and throws two layers later, at resolution, after a reviewer approved it.
  it("shows an entity-name collision is invisible to the design loop and fatal at resolution", async () => {
    const core = buildErpCorePack();
    const colliding = ManifestSchema.parse({
      manifestVersion: "1.0",
      meta: {
        name: "Collides",
        slug: "generated/collides",
        version: "0.1.0",
        extends: [core.meta.slug],
      },
      entities: [
        {
          name: "Invoice",
          fields: [{ name: "memo", type: { kind: "text", maxLength: 20 } }],
          traits: ["auditable"],
        },
      ],
      roles: { app_admin: { name: "app_admin", label: { en: "A" }, description: "d" } },
      permissions: { Invoice: { list: { roles: ["app_admin"] } } },
    });
    expect(tryValidateManifest(colliding)).toEqual({ ok: true });

    await expect(
      resolveManifest(colliding, {
        registry: {
          getManifest: async (id): Promise<Manifest | null> =>
            id === core.meta.slug ? core : null,
        },
      }),
    ).rejects.toThrow(/already exists in an inherited manifest/);
  });
});

describe("buildDesignSystemPrompt", () => {
  const CORE_SLUG = "operate-erp/core";
  const parentPack = {
    slug: CORE_SLUG,
    entityNames: ["Invoice", "Payment", "WorkOrder"],
    jobs: [],
    labels: NO_PARENT_LABELS,
  };

  it("names no parent and no extends instruction when parentPack is null", () => {
    const prompt = buildDesignSystemPrompt({ parentPack: null });
    expect(prompt).not.toContain("extends");
    expect(prompt).not.toContain("overrides");
    expect(prompt).not.toContain(CORE_SLUG);
    expect(prompt).toContain("Example of a complete valid manifest:");
  });

  it("names the parent slug and demands meta.extends when one is given", () => {
    const prompt = buildDesignSystemPrompt({ parentPack });
    expect(prompt).toContain(`This deployment already serves the pack "${CORE_SLUG}"`);
    expect(prompt).toContain(`meta MUST carry extends: ["${CORE_SLUG}"]`);
    expect(prompt).toContain("declare ONLY what the described business ADDS");
  });

  // Read as text so a reworded prompt that drops a rule fails here rather than in production.
  it("states the overrides rule with its consequence, and lists the taken names", () => {
    const prompt = buildDesignSystemPrompt({ parentPack });
    expect(prompt).toContain('"overrides": true');
    expect(prompt).toContain("DISCARDS the parent's version");
    expect(prompt).toContain("Do NOT reuse one of the parent's 3 entity names");
    expect(prompt).toContain("Invoice, Payment, WorkOrder");
  });

  it("states that the child is validated before it is merged", () => {
    const prompt = buildDesignSystemPrompt({ parentPack });
    expect(prompt).toContain("validated on its own BEFORE it is merged");
    expect(prompt).toContain("A field pointing at a parent entity is refused.");
  });

  // This test pinned the contradiction as the specification: the prompt told the model the example
  // was standalone and its reply must not be, and a model follows the example (ADR-0470).
  it("introduces the example as extending the parent, not as standalone", () => {
    const prompt = buildDesignSystemPrompt({ parentPack });
    expect(prompt).not.toContain("It is standalone");
    expect(prompt).toContain(`Example of a complete valid manifest extending "${CORE_SLUG}"`);
    expect(prompt).toContain(`"extends": [\n      "${CORE_SLUG}"\n    ]`);
  });

  it("reports an empty parent entity list as the claim it is", () => {
    const prompt = buildDesignSystemPrompt({
      parentPack: { slug: CORE_SLUG, entityNames: [], jobs: [], labels: NO_PARENT_LABELS },
    });
    expect(prompt).toContain(`meta MUST carry extends: ["${CORE_SLUG}"]`);
    expect(prompt).toContain("Do NOT reuse one of the parent's 0 entity names");
  });

  it("states the workflow shape in both forms", () => {
    for (const prompt of [
      buildDesignSystemPrompt({ parentPack: null }),
      buildDesignSystemPrompt({ parentPack }),
    ]) {
      expect(prompt).toContain('kind: "entityLifecycle"');
      expect(prompt).toContain("stateField MUST name one of that entity's own declared fields");
      expect(prompt).toContain(
        "Declare an enum field on the entity whose values are exactly the state names",
      );
      expect(prompt).toContain("Every from and every to MUST be the name of a declared state");
      // The whole shape, not the prefix: `toContain("permissions.<Entity>.transitions")` alone is
      // satisfied by `…transitionsMUT`, which a mutation check caught.
      expect(prompt).toContain(
        "permissions.<Entity>.transitions = { <transition_name>: { roles: [...] } }",
      );
      expect(prompt).toContain("every state must be reachable from initialState");
      expect(prompt).toContain('no transition may lead out of a "terminal" state');
    }
  });

  it("stays inside the size budget for the model's context", () => {
    const withParent = buildDesignSystemPrompt({
      parentPack: {
        slug: CORE_SLUG,
        entityNames: Array.from({ length: 51 }, (_, i) => `Entity${i}`),
        jobs: [],
        labels: NO_PARENT_LABELS,
      },
    });
    // 9668 was twice the 4,834-character spec ADR-0368 measured. P2.2's field-grant syntax and its
    // worked instance in the example cost 1,223 more (8,749 → 9,972 with a 51-name parent), about
    // 350 input tokens per attempt at the estimator's 3.5 chars/token — the price of a design whose
    // classified fields someone can read. ADR-0493's list views — three spec lines and one view per
    // example entity — cost 1,566 more (10,021 at the commit before it, measured on the built prompt,
    // → 11,587), about 447 tokens per attempt: the price of a design whose list screens show the
    // columns it chose rather than a name heuristic's. ADR-0535's money marker — one spec line and a
    // `currency` field plus the marked `quoted_price` in the example — cost 708 more (11,587 →
    // 12,295 with a 51-name parent, measured on the built prompt), about 200 tokens per attempt: the
    // price of a design whose amounts hold a fils. ADR-0548's jobs line — what a design may redeclare,
    // and the jobs this deployment runs — cost 108 more with an empty list (12,295 → 12,403) and 655
    // with erp-core's five runnable jobs (12,950, measured on the built prompt), about 190 tokens per
    // attempt: the price of a design that stops inventing jobs nothing here can run. ADR-0558's
    // labels — three spec lines and the example's Arabic bundle and role labels — cost 2,387 more
    // with the 51-name parent and erp-core's jobs (12,950 → 15,337, measured on the built prompt;
    // standalone 13,035, the 51-name parent alone 14,790), about 680 tokens per attempt at the
    // estimator's 3.5 chars/token: the price of a design whose own records read in Arabic. ADR-0621's
    // erasure line — `dataSubject`, the three actions, the obligation list and a reference clear — and
    // the example's declaration on Customer cost 1,084 more (15,337 → 16,421 with the 51-name parent and
    // erp-core's jobs; standalone 14,119, measured on the built prompt), about 310 tokens per attempt:
    // the price of a design a person's erasure can act on. ADR-0656's two report lines — a funnel's
    // shape and that every report time field must be the entity's own date — cost 434 more (16,421 →
    // 16,855 with the 51-name parent and erp-core's jobs, measured on the built prompt), about 125
    // tokens per attempt: the price of a design whose funnel window counts by a date that exists.
    const core = buildErpCorePack();
    const runnable = [
      "erp-core-overdue-invoice-reminder",
      "erp-core-inventory-reorder",
      "erp-core-sales-order-to-invoice",
      "erp-core-work-order-completion",
      "erp-core-depreciation-run",
    ];
    const withJobs = buildDesignSystemPrompt({
      parentPack: {
        slug: CORE_SLUG,
        entityNames: Array.from({ length: 51 }, (_, i) => `Entity${i}`),
        jobs: runnable.map((id) => core.jobs![id]!),
        labels: NO_PARENT_LABELS,
      },
    });
    expect(buildDesignSystemPrompt({ parentPack: null }).length).toBeLessThan(17_200);
    expect(withParent.length).toBeLessThan(17_200);
    expect(withJobs.length).toBeLessThan(17_200);
    expect(withParent.length).toBeGreaterThan(buildDesignSystemPrompt({ parentPack: null }).length);
  });
});

describe("extractJsonObject", () => {
  it("parses a bare JSON object", () => {
    expect(extractJsonObject('{"a": 1}')).toEqual({ a: 1 });
  });

  it("strips markdown code fences", () => {
    expect(extractJsonObject('```json\n{"a": {"b": 2}}\n```')).toEqual({ a: { b: 2 } });
  });

  it("skips leading prose before the object", () => {
    expect(extractJsonObject('Here is the manifest:\n{"x": true} done')).toEqual({ x: true });
  });

  it("balances nested braces and braces inside strings", () => {
    const text = '{"a": "closing } inside", "b": {"c": {"d": 1}}}';
    expect(extractJsonObject(text)).toEqual({ a: "closing } inside", b: { c: { d: 1 } } });
  });

  it("returns null for garbage, arrays, and no object at all", () => {
    expect(extractJsonObject("no json here")).toBeNull();
    expect(extractJsonObject("[1, 2, 3]")).toBeNull();
    expect(extractJsonObject("{oops: not json}")).toBeNull();
  });

  it("returns null for an unbalanced object", () => {
    expect(extractJsonObject('{"a": {"b": 1}')).toBeNull();
  });
});

describe("normalizeGeneratedManifest", () => {
  it("injects manifestVersion + meta defaults, using the requested name", () => {
    const out = normalizeGeneratedManifest({}, { name: "Bike Shop" });
    expect(out["manifestVersion"]).toBe("1.0");
    const meta = out["meta"] as Record<string, unknown>;
    expect(meta["name"]).toBe("Bike Shop");
    expect(meta["slug"]).toBe("generated/bike-shop");
    expect(meta["version"]).toBe("0.1.0");
  });

  it("preserves an existing valid meta and does not override name from opts", () => {
    const out = normalizeGeneratedManifest(
      { manifestVersion: "1.0", meta: { name: "Kept", slug: "generated/kept", version: "2.3.4" } },
      { name: "Ignored" },
    );
    expect(out["meta"]).toEqual({ name: "Kept", slug: "generated/kept", version: "2.3.4" });
  });

  it("replaces an invalid slug with one derived from the name", () => {
    const out = normalizeGeneratedManifest({ meta: { name: "My Shop", slug: "My Shop!" } });
    expect((out["meta"] as Record<string, unknown>)["slug"]).toBe("generated/my-shop");
  });

  it("replaces a non-semver version and leaves other manifest keys untouched", () => {
    const out = normalizeGeneratedManifest({
      meta: { name: "X", slug: "generated/x", version: "v1" },
      entities: [{ name: "Thing" }],
    });
    expect((out["meta"] as Record<string, unknown>)["version"]).toBe("0.1.0");
    expect(out["entities"]).toEqual([{ name: "Thing" }]);
  });

  // The two keys the prompt newly asks the model for. Both rewriters copy by spread, so neither
  // drops a top-level key nor a meta key — but the prompt change is inert if either ever does,
  // and `ManifestSchema` strips unknown keys, so these are the fences for that whole path.
  it("keeps a workflows key the model supplied", () => {
    const workflows = DESIGN_EXAMPLE_MANIFEST["workflows"];
    const out = normalizeGeneratedManifest({ ...DESIGN_EXAMPLE_MANIFEST }, { name: "X" });
    expect(out["workflows"]).toEqual(workflows);
  });

  it("keeps meta.extends while still repairing the rest of meta", () => {
    const out = normalizeGeneratedManifest({
      meta: { name: "Clinic", slug: "NOT A SLUG", version: "v9", extends: ["operate-erp/core"] },
    });
    expect(out["meta"]).toEqual({
      name: "Clinic",
      slug: "generated/clinic",
      version: "0.1.0",
      extends: ["operate-erp/core"],
    });
  });
});

describe("the model's reply survives the rewriters and the schema", () => {
  // End to end over the two rewriters plus `ManifestSchema`, because that is the whole path
  // between what the model says and what `tryValidateManifest` sees.
  const reply: Record<string, unknown> = {
    ...DESIGN_EXAMPLE_MANIFEST,
    meta: {
      ...(DESIGN_EXAMPLE_MANIFEST["meta"] as Record<string, unknown>),
      extends: ["operate-erp/core"],
    },
  };

  it("carries workflows and meta.extends through to the parsed manifest", () => {
    const rewritten = ensureRolesInManifest(normalizeGeneratedManifest(reply, { name: "X" }), [
      "erp_admin",
    ]);
    const parsed = ManifestSchema.parse(rewritten);
    expect(parsed.meta.extends).toEqual(["operate-erp/core"]);
    expect(Object.keys(parsed.workflows ?? {})).toEqual(["service_visit_lifecycle"]);
    expect(tryValidateManifest(parsed)).toEqual({ ok: true });
  });

  it("grafts the operator role into the transition grants too", () => {
    const rewritten = ensureRolesInManifest(normalizeGeneratedManifest(reply, { name: "X" }), [
      "erp_admin",
    ]);
    const parsed = ManifestSchema.parse(rewritten);
    expect(parsed.permissions?.["ServiceVisit"]?.transitions).toEqual({
      start: { roles: ["app_admin", "app_user", "erp_admin"] },
      close: { roles: ["app_admin", "erp_admin"] },
    });
  });
});

describe("designManifest — happy path", () => {
  it("accepts a valid fenced manifest on the first attempt", async () => {
    const { provider, requests } = scriptedProvider([textTurn("```json\n" + VALID_JSON + "\n```")]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "a field service business",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(1);
    expect(result.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.issues).toEqual([]);
    expect(result.manifest?.["manifestVersion"]).toBe("1.0");
    expect(requests).toHaveLength(1);
  });

  it("sends the DESIGN system prompt, planner task, jsonMode, and default maxTokens", async () => {
    const { provider, requests } = scriptedProvider([textTurn(VALID_JSON)]);
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    const req = requests[0];
    expect(req?.task).toBe("planner");
    expect(req?.jsonMode).toBe(true);
    expect(req?.maxTokens).toBe(8192);
    expect(req?.messages[0]).toEqual({
      role: "system",
      content: buildDesignSystemPrompt({ parentPack: null }),
    });
    expect(req?.messages[1]?.content).toContain("desc");
  });

  it("threads model and name into the request", async () => {
    const { provider, requests } = scriptedProvider([textTurn(VALID_JSON)]);
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      name: "Acme",
      model: "claude-opus-4-7",
    });
    expect(requests[0]?.model).toBe("claude-opus-4-7");
    expect(requests[0]?.messages[1]?.content).toContain("Application name: Acme");
  });

  it("captures usage from usage_final and reports the providerLabel", async () => {
    const { provider } = scriptedProvider([
      textTurn(VALID_JSON, { input: 100, output: 50, cost: 0.01 }),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      providerLabel: "anthropic/claude-sonnet-4-6",
    });
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 50, cost: 0.01 });
    expect(result.providerLabel).toBe("anthropic/claude-sonnet-4-6");
  });

  it("injects meta defaults so a metadata-free manifest still validates", async () => {
    const bare = JSON.parse(VALID_JSON) as Record<string, unknown>;
    delete bare["meta"];
    delete bare["manifestVersion"];
    const { provider } = scriptedProvider([textTurn(JSON.stringify(bare))]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      name: "Bare App",
    });
    expect(result.ok).toBe(true);
    const meta = result.manifest?.["meta"] as Record<string, unknown>;
    expect(meta["name"]).toBe("Bare App");
    expect(meta["slug"]).toBe("generated/bare-app");
  });
});

describe("designManifest — retry loop", () => {
  it("retries after a kernel-invalid manifest with a corrective message", async () => {
    const { provider, requests } = scriptedProvider([
      textTurn(brokenManifestJson()),
      textTurn(VALID_JSON),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(requests).toHaveLength(2);
    const second = requests[1];
    const corrective = second?.messages.filter((m) => m.role === "user").at(-1);
    expect(corrective?.content).toContain("Missing");
    expect(corrective?.content).toContain("ONLY the corrected JSON object");
    const echo = second?.messages.filter((m) => m.role === "assistant").at(-1);
    expect(echo?.content).toContain('"Missing"');
  });

  it("retries after schema-invalid JSON, feeding zod issues back", async () => {
    const schemaInvalid = JSON.stringify({
      manifestVersion: "1.0",
      meta: { name: "X", slug: "generated/x", version: "0.1.0" },
      entities: [{ name: "lowercase", fields: [] }],
    });
    const { provider, requests } = scriptedProvider([
      textTurn(schemaInvalid),
      textTurn(VALID_JSON),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    const corrective = requests[1]?.messages.filter((m) => m.role === "user").at(-1);
    expect(corrective?.content).toContain("entities");
  });

  it("retries after non-JSON output", async () => {
    const { provider, requests } = scriptedProvider([
      textTurn("I cannot answer in JSON, sorry."),
      textTurn(VALID_JSON),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    const corrective = requests[1]?.messages.filter((m) => m.role === "user").at(-1);
    expect(corrective?.content).toContain("JSON object");
  });

  it("retries after a provider throw without appending messages", async () => {
    const { provider, requests } = scriptedProvider([new Error("boom"), textTurn(VALID_JSON)]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(requests[1]?.messages).toHaveLength(2);
  });

  it("gives up after maxAttempts when every response is invalid", async () => {
    const { provider, requests } = scriptedProvider([textTurn(brokenManifestJson())]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(MAX_DESIGN_ATTEMPTS);
    expect(requests).toHaveLength(MAX_DESIGN_ATTEMPTS);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]).toContain("Missing");
    expect(result.manifest).toBeNull();
    expect(result.manifestHash).toBeNull();
  });

  it("honors a maxAttempts override", async () => {
    const { provider, requests } = scriptedProvider([textTurn("not json")]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 2,
    });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(2);
    expect(requests).toHaveLength(2);
  });

  it("accumulates usage across attempts", async () => {
    const { provider } = scriptedProvider([
      textTurn(brokenManifestJson(), { input: 100, output: 40, cost: 0.02 }),
      textTurn(VALID_JSON, { input: 200, output: 60, cost: 0.03 }),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.usage).toEqual({ inputTokens: 300, outputTokens: 100, cost: 0.05 });
  });
});

describe("designManifest — size limits", () => {
  it("rejects an oversized description without calling the provider", async () => {
    const { provider, requests } = scriptedProvider([textTurn(VALID_JSON)]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "x".repeat(MAX_DESIGN_DESCRIPTION_CHARS + 1),
    });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(0);
    expect(result.issues[0]).toContain("description");
    expect(requests).toHaveLength(0);
  });

  it("fails an attempt whose response exceeds the response cap", async () => {
    const { provider } = scriptedProvider([textTurn("{".repeat(MAX_DESIGN_RESPONSE_CHARS + 1))]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(1);
    expect(result.issues[0]).toContain(`${MAX_DESIGN_RESPONSE_CHARS}`);
  });
});

describe("buildDesignDesigner", () => {
  it("builds a designer that closes over provider config", async () => {
    const { provider, requests } = scriptedProvider([textTurn(VALID_JSON)]);
    const designer = buildDesignDesigner({
      provider,
      parentPack: null,
      tenantPseudonymFor: null,
      model: "claude-opus-4-7",
      maxTokens: 4096,
      providerLabel: "anthropic/claude-opus-4-7",
    });
    const result = await designer({
      tenantId: DESIGN_TENANT,
      description: "desc",
      name: "Closed Over",
    });
    expect(result.ok).toBe(true);
    expect(result.providerLabel).toBe("anthropic/claude-opus-4-7");
    expect(requests[0]?.model).toBe("claude-opus-4-7");
    expect(requests[0]?.maxTokens).toBe(4096);
    expect(requests[0]?.messages[1]?.content).toContain("Closed Over");
  });
});

describe("buildDesignProviderFromEnv", () => {
  it("returns null when no API keys are set", () => {
    expect(buildDesignProviderFromEnv({})).toBeNull();
  });

  it("prefers Anthropic when both keys are set", () => {
    const built = buildDesignProviderFromEnv({
      ANTHROPIC_API_KEY: "sk-ant-x",
      OPENAI_API_KEY: "sk-x",
    });
    expect(built?.provider).toBeInstanceOf(AnthropicProvider);
    expect(built?.providerLabel).toBe("anthropic/claude-sonnet-4-6");
    expect(built?.model).toBe("claude-sonnet-4-6");
  });

  it("honors a supported Anthropic model override", () => {
    const built = buildDesignProviderFromEnv(
      { ANTHROPIC_API_KEY: "sk-ant-x" },
      { model: "claude-opus-4-7" },
    );
    expect(built?.providerLabel).toBe("anthropic/claude-opus-4-7");
  });

  it("falls back to OpenAI with the gpt-4o default", () => {
    const built = buildDesignProviderFromEnv({ OPENAI_API_KEY: "sk-x" });
    expect(built?.provider).toBeInstanceOf(OpenAiProvider);
    expect(built?.providerLabel).toBe("openai/gpt-4o");
    expect((built?.provider as OpenAiProvider).endpoint).toBe("https://api.openai.com");
  });

  it("passes a self-hosted model id through verbatim against a custom base URL", () => {
    // The whole point of OPENAI_BASE_URL: Ollama serves `qwen2.5:14b-instruct`, never `gpt-4o`.
    const built = buildDesignProviderFromEnv(
      { OPENAI_API_KEY: "local", OPENAI_BASE_URL: "http://ollama:11434" },
      { model: "qwen2.5:14b-instruct" },
    );
    expect(built?.model).toBe("qwen2.5:14b-instruct");
    expect(built?.providerLabel).toBe("openai/qwen2.5:14b-instruct");
    expect((built?.provider as OpenAiProvider).endpoint).toBe("http://ollama:11434");
  });

  it("still rewrites an unlisted model to the default against OpenAI itself", () => {
    const built = buildDesignProviderFromEnv(
      { OPENAI_API_KEY: "sk-x" },
      { model: "qwen2.5:14b-instruct" },
    );
    expect(built?.model).toBe("gpt-4o");
  });

  it("keeps the OpenAI default when a custom base URL names no model", () => {
    const built = buildDesignProviderFromEnv({
      OPENAI_API_KEY: "local",
      OPENAI_BASE_URL: "http://ollama:11434",
    });
    expect(built?.model).toBe("gpt-4o");
  });

  it("treats an empty OPENAI_BASE_URL as no base URL at all", () => {
    const built = buildDesignProviderFromEnv(
      { OPENAI_API_KEY: "sk-x", OPENAI_BASE_URL: "" },
      { model: "qwen2.5:14b-instruct" },
    );
    expect(built?.model).toBe("gpt-4o");
    expect((built?.provider as OpenAiProvider).endpoint).toBe("https://api.openai.com");
  });

  it("honors OPENAI_BASE_URL and an OpenAI model override", () => {
    const built = buildDesignProviderFromEnv(
      { OPENAI_API_KEY: "sk-x", OPENAI_BASE_URL: "https://gateway.example.com" },
      { model: "gpt-4o-mini" },
    );
    expect(built?.providerLabel).toBe("openai/gpt-4o-mini");
    expect((built?.provider as OpenAiProvider).endpoint).toBe("https://gateway.example.com");
  });

  it("ignores an unsupported model override and keeps the vendor default", () => {
    const built = buildDesignProviderFromEnv(
      { ANTHROPIC_API_KEY: "sk-ant-x" },
      { model: "gpt-4o" },
    );
    expect(built?.providerLabel).toBe("anthropic/claude-sonnet-4-6");
  });
});

describe("ensureRolesInManifest", () => {
  it("grafts an operator role into roles + every permission grant, still kernel-valid", () => {
    const grafted = ensureRolesInManifest(DESIGN_EXAMPLE_MANIFEST as Record<string, unknown>, [
      "erp_admin",
    ]);
    const parsed = ManifestSchema.parse(grafted);
    expect(tryValidateManifest(parsed)).toEqual({ ok: true });
    const roles = grafted["roles"] as Record<string, unknown>;
    expect(Object.keys(roles)).toContain("erp_admin");
    // `transitions` is a record of named grants rather than a grant, so it is walked one level
    // deeper; the loop used to assume every op was a grant, which held only while the example
    // declared no lifecycle. A vacuous pass is impossible here: both arms assert.
    const perms = grafted["permissions"] as Record<string, Record<string, unknown>>;
    let asserted = 0;
    for (const entity of Object.keys(perms)) {
      for (const [op, grant] of Object.entries(perms[entity] ?? {})) {
        if (op === "transitions") {
          const named = grant as Record<string, { roles: string[] }>;
          expect(Object.keys(named).length).toBeGreaterThan(0);
          for (const name of Object.keys(named)) {
            expect(named[name]?.roles).toContain("erp_admin");
            asserted += 1;
          }
          continue;
        }
        if (op === "fields") {
          // A grafted role gains no field-level read and no right to change a value: only the
          // `create` arm moves, because the entity `create` graft would otherwise leave a required
          // field uncreatable by that role (ADR-0348: supplying a value discloses nothing).
          const designed = (
            DESIGN_EXAMPLE_MANIFEST["permissions"] as Record<string, Record<string, unknown>>
          )[entity]?.["fields"] as Record<string, Record<string, unknown>>;
          const out = grant as Record<string, Record<string, { roles: string[] }>>;
          expect(Object.keys(out)).toEqual(Object.keys(designed));
          for (const [field, perm] of Object.entries(out)) {
            expect(perm["read"]).toEqual(designed[field]?.["read"]);
            expect(perm["update"]).toEqual(designed[field]?.["update"]);
            expect(perm["create"]?.roles).toContain("erp_admin");
            asserted += 1;
          }
          continue;
        }
        expect((grant as { roles: string[] }).roles).toContain("erp_admin");
        asserted += 1;
      }
    }
    // 12 entity and transition grants, plus the example's 2 field grants' create arms.
    expect(asserted).toBe(14);
  });

  it("is a no-op for an empty role list and never duplicates an existing role", () => {
    const same = ensureRolesInManifest(DESIGN_EXAMPLE_MANIFEST as Record<string, unknown>, []);
    expect(same).toBe(DESIGN_EXAMPLE_MANIFEST);
    const grafted = ensureRolesInManifest(DESIGN_EXAMPLE_MANIFEST as Record<string, unknown>, [
      "app_admin",
    ]);
    const perms = grafted["permissions"] as Record<string, Record<string, { roles: string[] }>>;
    const listRoles = perms["Customer"]?.["list"]?.roles ?? [];
    expect(listRoles.filter((r) => r === "app_admin")).toHaveLength(1);
  });

  it("designManifest threads ensureRoles through to the validated result", async () => {
    const { provider } = scriptedProvider([
      [
        { kind: "text", text: JSON.stringify(DESIGN_EXAMPLE_MANIFEST) },
        { kind: "usage_final", usage: { inputTokens: 10, outputTokens: 20, cost: 0.001 } },
      ] as unknown as readonly CompletionChunk[],
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "field service business",
      ensureRoles: ["erp_admin"],
    });
    expect(result.ok).toBe(true);
    const perms = (result.manifest ?? {})["permissions"] as Record<
      string,
      Record<string, { roles: string[] }>
    >;
    expect(perms["ServiceVisit"]?.["update"]?.roles).toContain("erp_admin");
  });
});

describe("ensureRolesInManifest — transition + field grants", () => {
  it("grafts into transition grants and never into a field's read grant", () => {
    const manifest = {
      ...(DESIGN_EXAMPLE_MANIFEST as Record<string, unknown>),
      permissions: {
        Customer: {
          list: { roles: ["app_admin"] },
          read: { roles: ["app_admin"] },
          create: { roles: ["app_admin"] },
          update: { roles: ["app_admin"] },
          delete: { roles: ["app_admin"] },
          transitions: { archive: { roles: ["app_admin"] } },
          fields: { contact_email: { read: { roles: ["app_admin"] } } },
        },
        ServiceVisit: (DESIGN_EXAMPLE_MANIFEST as { permissions: Record<string, unknown> })
          .permissions["ServiceVisit"],
      },
    };
    const grafted = ensureRolesInManifest(manifest, ["erp_admin"]);
    const perms = grafted["permissions"] as Record<string, Record<string, unknown>>;
    const customer = perms["Customer"] ?? {};
    expect(
      (customer["transitions"] as Record<string, { roles: string[] }>)["archive"]?.roles,
    ).toContain("erp_admin");
    const fields = customer["fields"] as Record<string, { read: { roles: string[] } }>;
    expect(fields["contact_email"]?.read.roles).toEqual(["app_admin"]);
    expect(fields["contact_email"]).not.toHaveProperty("create");
    expect((customer["list"] as { roles: string[] }).roles).toContain("erp_admin");
  });

  type FieldPerms = Record<string, Record<string, { roles: string[]; abac?: string }>>;

  function customerWithFields(
    fields: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) {
    const base = JSON.parse(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)) as {
      roles: Record<string, unknown>;
      permissions: Record<string, Record<string, unknown>>;
      entities: Array<{ name: string; fields: Array<Record<string, unknown>> }>;
    };
    const customer = base.permissions["Customer"] ?? {};
    base.permissions["Customer"] = { ...customer, ...extra, fields };
    return base;
  }

  function graftedCustomerFields(manifest: Record<string, unknown>): FieldPerms {
    const grafted = ensureRolesInManifest(manifest, ["erp_admin"]);
    const perms = grafted["permissions"] as Record<string, Record<string, unknown>>;
    return (perms["Customer"]?.["fields"] ?? {}) as FieldPerms;
  }

  it("adds the deployment role to a field's create arm only, leaving read and update as designed", () => {
    const fields = graftedCustomerFields(
      customerWithFields({
        contact_email: {
          read: { roles: ["app_admin", "app_user"] },
          update: { roles: ["app_admin"] },
          create: { roles: ["app_admin", "app_user"] },
        },
      }),
    );
    const email = fields["contact_email"];
    expect(email?.["create"]?.roles).toEqual(["app_admin", "app_user", "erp_admin"]);
    expect(email?.["read"]?.roles).toEqual(["app_admin", "app_user"]);
    expect(email?.["update"]?.roles).toEqual(["app_admin"]);
  });

  it("keeps a spec-compliant required classified field valid once the deployment role is grafted", () => {
    const manifest = customerWithFields({
      contact_email: {
        read: { roles: ["app_admin", "app_user"] },
        update: { roles: ["app_admin"] },
        create: { roles: ["app_admin", "app_user"] },
      },
    });
    const customer = manifest.entities.find((e) => e.name === "Customer");
    const email = customer?.fields.find((f) => f["name"] === "contact_email");
    if (email === undefined) throw new Error("fixture: Customer.contact_email missing");
    email["required"] = true;
    expect(tryValidateManifest(ManifestSchema.parse(manifest))).toEqual({ ok: true });
    const grafted = ensureRolesInManifest(manifest, ["erp_admin"]);
    expect(tryValidateManifest(ManifestSchema.parse(grafted))).toEqual({ ok: true });
  });

  it("materialises the create arm from update keeping only roles the entity create grant names", () => {
    const manifest = customerWithFields(
      {
        contact_email: {
          read: { roles: ["app_admin", "app_user", "editor"] },
          update: { roles: ["app_admin", "editor"] },
        },
      },
      {
        read: { roles: ["app_admin", "app_user", "editor"] },
        update: { roles: ["app_admin", "editor"] },
      },
    );
    manifest.roles["editor"] = { name: "editor", label: { en: "Editor" }, description: "edits" };
    expect(tryValidateManifest(ManifestSchema.parse(manifest))).toEqual({ ok: true });
    const fields = graftedCustomerFields(manifest);
    expect(fields["contact_email"]?.["create"]?.roles).toEqual(["app_admin", "erp_admin"]);
    expect(fields["contact_email"]?.["update"]?.roles).toEqual(["app_admin", "editor"]);
    const grafted = ensureRolesInManifest(manifest, ["erp_admin"]);
    expect(tryValidateManifest(ManifestSchema.parse(grafted))).toEqual({ ok: true });
  });

  it("leaves a grant carrying an ABAC obligation alone", () => {
    const fields = graftedCustomerFields(
      customerWithFields({
        contact_email: {
          read: { roles: ["app_admin"] },
          create: { roles: ["app_admin"], abac: "own_rows" },
        },
      }),
    );
    expect(fields["contact_email"]?.["create"]).toEqual({ roles: ["app_admin"], abac: "own_rows" });
  });
});

describe("designManifest — progress", () => {
  it("reports generating then validating on a first-try success, with no retrying", async () => {
    const { provider } = scriptedProvider([textTurn(VALID_JSON)]);
    const { events, listener } = collector();
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      onProgress: listener,
    });
    expect(result.ok).toBe(true);
    expect(phaseSequence(events)).toEqual(["generating", "validating"]);
    expect(events[0]).toEqual({
      phase: "generating",
      attempt: 1,
      maxAttempts: MAX_DESIGN_ATTEMPTS,
      outputChars: 0,
      issues: [],
    });
    expect(events.at(-1)?.phase).toBe("validating");
    expect(events.at(-1)?.outputChars).toBe(VALID_JSON.length);
  });

  it("reports a retrying phase carrying the issues, then a second generating pass", async () => {
    const { provider } = scriptedProvider([textTurn(brokenManifestJson()), textTurn(VALID_JSON)]);
    const { events, listener } = collector();
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      onProgress: listener,
    });
    expect(result.ok).toBe(true);
    expect(phaseSequence(events)).toEqual([
      "generating",
      "validating",
      "retrying",
      "generating",
      "validating",
    ]);
    const retrying = events.filter((e) => e.phase === "retrying");
    expect(retrying).toHaveLength(1);
    expect(retrying[0]?.attempt).toBe(1);
    expect(retrying[0]?.issues.length).toBeGreaterThan(0);
    expect(retrying[0]?.issues.join(" ")).toContain("Missing");
  });

  it("numbers attempts from 1 and carries maxAttempts on every event", async () => {
    const { provider } = scriptedProvider([textTurn("not json"), textTurn(VALID_JSON)]);
    const { events, listener } = collector();
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 2,
      onProgress: listener,
    });
    expect(events.every((e) => e.maxAttempts === 2)).toBe(true);
    expect(events[0]?.attempt).toBe(1);
    expect(new Set(events.map((e) => e.attempt))).toEqual(new Set([1, 2]));
    expect(events.every((e) => e.attempt >= 1)).toBe(true);
  });

  it("never emits retrying after the final attempt fails", async () => {
    const { provider } = scriptedProvider([textTurn(brokenManifestJson())]);
    const { events, listener } = collector();
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 2,
      onProgress: listener,
    });
    expect(result.ok).toBe(false);
    const retrying = events.filter((e) => e.phase === "retrying");
    expect(retrying).toHaveLength(1);
    expect(retrying[0]?.attempt).toBe(1);
    expect(events.at(-1)?.phase).toBe("validating");
    expect(events.at(-1)?.attempt).toBe(2);
  });

  it("throttles streaming updates to one per DESIGN_PROGRESS_CHARS_STEP of growth", async () => {
    const chunkSize = 40;
    const total = 4000;
    const { provider } = scriptedProvider([chunkedTurn("x".repeat(total), chunkSize)]);
    const { events, listener } = collector();
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 1,
      onProgress: listener,
    });
    const generating = events.filter((e) => e.phase === "generating");
    const expected = total / DESIGN_PROGRESS_CHARS_STEP + 1;
    expect(generating.length).toBeLessThanOrEqual(expected);
    expect(generating.length).toBeLessThan(total / chunkSize);
    expect(generating.map((e) => e.outputChars)).toEqual([
      0, 400, 800, 1200, 1600, 2000, 2400, 2800, 3200, 3600, 4000,
    ]);
  });

  it("resets outputChars at the start of each attempt", async () => {
    const { provider } = scriptedProvider([textTurn("y".repeat(1200)), textTurn(VALID_JSON)]);
    const { events, listener } = collector();
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      onProgress: listener,
    });
    const firstOfAttemptTwo = events.find((e) => e.attempt === 2);
    expect(firstOfAttemptTwo?.phase).toBe("generating");
    expect(firstOfAttemptTwo?.outputChars).toBe(0);
    const attemptOneMax = Math.max(
      ...events.filter((e) => e.attempt === 1).map((e) => e.outputChars),
    );
    expect(attemptOneMax).toBe(1200);
    const validatingTwo = events.find((e) => e.attempt === 2 && e.phase === "validating");
    expect(validatingTwo?.outputChars).toBe(VALID_JSON.length);
  });

  it("survives a listener that throws on every event", async () => {
    const { provider } = scriptedProvider([textTurn(brokenManifestJson()), textTurn(VALID_JSON)]);
    let calls = 0;
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      onProgress: (): void => {
        calls += 1;
        throw new Error("listener exploded");
      },
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(calls).toBeGreaterThan(1);
  });

  it("emits retrying with the provider error message when an attempt throws", async () => {
    const { provider } = scriptedProvider([new Error("boom"), textTurn(VALID_JSON)]);
    const { events, listener } = collector();
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      onProgress: listener,
    });
    expect(result.ok).toBe(true);
    const retrying = events.filter((e) => e.phase === "retrying");
    expect(retrying).toHaveLength(1);
    expect(retrying[0]?.issues[0]).toContain("provider error: boom");
    expect(retrying[0]?.outputChars).toBe(0);
  });

  it("buildDesignDesigner accepts a per-call listener", async () => {
    const { provider } = scriptedProvider([textTurn(VALID_JSON)]);
    const designer = buildDesignDesigner({ provider, parentPack: null, tenantPseudonymFor: null });
    const { events, listener } = collector();
    const result = await designer({
      tenantId: DESIGN_TENANT,
      description: "desc",
      onProgress: listener,
    });
    expect(result.ok).toBe(true);
    expect(phaseSequence(events)).toEqual(["generating", "validating"]);
  });

  it("buildDesignDesigner uses the builder listener, and a per-call listener wins", async () => {
    const { provider } = scriptedProvider([textTurn(VALID_JSON)]);
    const builderSink = collector();
    const designer = buildDesignDesigner({
      provider,
      parentPack: null,
      tenantPseudonymFor: null,
      onProgress: builderSink.listener,
    });
    await designer({ tenantId: DESIGN_TENANT, description: "desc" });
    expect(builderSink.events.length).toBeGreaterThan(0);

    const before = builderSink.events.length;
    const perCall = collector();
    await designer({ tenantId: DESIGN_TENANT, description: "desc", onProgress: perCall.listener });
    expect(perCall.events.length).toBeGreaterThan(0);
    expect(builderSink.events).toHaveLength(before);
  });
});

describe("buildDesignProviderFromEnv — self-hosted model", () => {
  const LOCAL_SSE = [
    'data: {"choices":[{"delta":{"content":"{}"}}]}',
    "",
    'data: {"usage":{"prompt_tokens":1200,"completion_tokens":4800}}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");

  it("builds a LocalLlmProvider from LOCAL_LLM_BASE_URL with the package default model", () => {
    const built = buildDesignProviderFromEnv({ LOCAL_LLM_BASE_URL: "http://ollama:11434/v1" });
    expect(built?.provider).toBeInstanceOf(LocalLlmProvider);
    expect(built?.model).toBe(DEFAULT_LOCAL_MODEL);
    expect(built?.providerLabel).toBe(`local/${DEFAULT_LOCAL_MODEL}`);
  });

  it("accepts OLLAMA_BASE_URL as the same signal", () => {
    const built = buildDesignProviderFromEnv({ OLLAMA_BASE_URL: "http://ollama:11434/v1" });
    expect(built?.provider).toBeInstanceOf(LocalLlmProvider);
  });

  it("prefers LOCAL_LLM_BASE_URL over OLLAMA_BASE_URL", () => {
    const built = buildDesignProviderFromEnv({
      LOCAL_LLM_BASE_URL: "http://vllm:8000/v1",
      OLLAMA_BASE_URL: "http://ollama:11434/v1",
    });
    expect(built?.provider).toBeInstanceOf(LocalLlmProvider);
  });

  it("passes a self-hosted model id through verbatim — there is no catalogue to gate against", () => {
    const built = buildDesignProviderFromEnv(
      { LOCAL_LLM_BASE_URL: "http://ollama:11434/v1" },
      { model: "qwen2.5:14b-instruct" },
    );
    expect(built?.model).toBe("qwen2.5:14b-instruct");
    expect(built?.providerLabel).toBe("local/qwen2.5:14b-instruct");
  });

  it("wins over both cloud keys, so an opted-out operator's prose never leaves the box", () => {
    const built = buildDesignProviderFromEnv({
      LOCAL_LLM_BASE_URL: "http://ollama:11434/v1",
      ANTHROPIC_API_KEY: "sk-ant-x",
      OPENAI_API_KEY: "sk-x",
    });
    expect(built?.provider).toBeInstanceOf(LocalLlmProvider);
  });

  it("builds with an optional LOCAL_LLM_API_KEY bearer token", () => {
    const built = buildDesignProviderFromEnv({
      LOCAL_LLM_BASE_URL: "http://lmstudio:1234/v1",
      LOCAL_LLM_API_KEY: "lm-token",
    });
    expect(built?.provider).toBeInstanceOf(LocalLlmProvider);
    expect(built?.providerLabel).toBe(`local/${DEFAULT_LOCAL_MODEL}`);
  });

  it("treats an empty LOCAL_LLM_BASE_URL as unset and falls through to the cloud", () => {
    const built = buildDesignProviderFromEnv({
      LOCAL_LLM_BASE_URL: "",
      ANTHROPIC_API_KEY: "sk-ant-x",
    });
    expect(built?.provider).toBeInstanceOf(AnthropicProvider);
  });

  it("treats an empty OLLAMA_BASE_URL as unset too", () => {
    const built = buildDesignProviderFromEnv({ OLLAMA_BASE_URL: "", OPENAI_API_KEY: "sk-x" });
    expect(built?.provider).toBeInstanceOf(OpenAiProvider);
  });

  it("fails closed on a malformed local base URL rather than silently using a cloud vendor", () => {
    const built = buildDesignProviderFromEnv({
      LOCAL_LLM_BASE_URL: "ollama:11434",
      ANTHROPIC_API_KEY: "sk-ant-x",
      OPENAI_API_KEY: "sk-x",
    });
    expect(built).toBeNull();
  });

  it("fails closed on a non-http local base URL", () => {
    expect(
      buildDesignProviderFromEnv({
        LOCAL_LLM_BASE_URL: "file:///models/qwen",
        OPENAI_API_KEY: "sk-x",
      }),
    ).toBeNull();
  });

  it("fails closed on a malformed OLLAMA_BASE_URL as well", () => {
    expect(
      buildDesignProviderFromEnv({ OLLAMA_BASE_URL: "not a url", ANTHROPIC_API_KEY: "sk-ant-x" }),
    ).toBeNull();
  });

  it("prices self-hosted inference at zero, so a cost ceiling never trips on it", () => {
    const built = buildDesignProviderFromEnv({ LOCAL_LLM_BASE_URL: "http://ollama:11434/v1" });
    const provider = built?.provider as LocalLlmProvider;
    expect(provider.pricing).toEqual({
      inputPerMillionTokens: 0,
      outputPerMillionTokens: 0,
      cachedInputPerMillionTokens: 0,
    });
    const final = provider.chunksFromTextStream(LOCAL_SSE).find((c) => c.kind === "usage_final");
    expect(final).toEqual({
      kind: "usage_final",
      usage: { inputTokens: 1200, outputTokens: 4800, cost: 0 },
    });
  });

  it("accumulates a zero cost across design attempts while still counting tokens", async () => {
    const { provider } = scriptedProvider([
      textTurn("not json", { input: 100, output: 200, cost: 0 }),
      textTurn(VALID_JSON, { input: 150, output: 900, cost: 0 }),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "a field service business",
    });
    expect(result.ok).toBe(true);
    expect(result.usage).toEqual({ inputTokens: 250, outputTokens: 1100, cost: 0 });
  });

  it("falls back to the default model when --ai-model is an empty string", () => {
    const built = buildDesignProviderFromEnv(
      { LOCAL_LLM_BASE_URL: "http://ollama:11434/v1" },
      { model: "" },
    );
    expect(built?.model).toBe(DEFAULT_LOCAL_MODEL);
  });

  it("still returns null when neither a local endpoint nor an API key is configured", () => {
    expect(buildDesignProviderFromEnv({ LOCAL_LLM_API_KEY: "lm-token" })).toBeNull();
  });
});

describe("designManifest — diagnosable failure classification (ADR-0280)", () => {
  function mockProvider(
    turns: readonly Turn[],
    pricing?: ProviderPricing,
  ): { provider: DesignCompletionProvider; requests: CompletionRequest[] } {
    const requests: CompletionRequest[] = [];
    let index = 0;
    const provider = new MockLlmProvider({
      ...(pricing !== undefined ? { pricing } : {}),
      completeBehavior: (req: CompletionRequest): AsyncIterable<CompletionChunk> => {
        requests.push(req);
        const turn = turns[Math.min(index, turns.length - 1)] ?? [];
        index += 1;
        return (async function* (): AsyncGenerator<CompletionChunk> {
          if (turn instanceof Error) throw turn;
          for (const chunk of turn) yield chunk;
        })();
      },
    });
    return { provider, requests };
  }

  async function failWith(text: string): Promise<Awaited<ReturnType<typeof designManifest>>> {
    const { provider } = mockProvider([textTurn(text)]);
    return designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 1,
    });
  }

  it("every failure kind maps to exactly one fault", () => {
    for (const kind of DESIGN_FAILURE_KINDS) {
      expect(DESIGN_FAULTS).toContain(DESIGN_FAILURE_FAULT[kind]);
    }
    expect(new Set(DESIGN_FAILURE_KINDS).size).toBe(DESIGN_FAILURE_KINDS.length);
  });

  it("classifies prose with no JSON as not_json, faulting the model", async () => {
    const r = await failWith("I'd be glad to help — could you tell me more about your business?");
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("not_json");
    expect(r.fault).toBe("model_output");
    expect(r.diagnosis[0]?.shape).toBe("no_json");
  });

  it("classifies leading prose then JSON as a prose-wrapped recovery, not a failure", async () => {
    const { provider } = mockProvider([
      textTurn(`Certainly! Here it is:\n\n${VALID_JSON}\n\nEnjoy.`),
    ]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 1,
    });
    expect(r.ok).toBe(true);
    expect(r.failure).toBeNull();
    expect(r.recovery).toBe("surrounding_prose");
  });

  it("recovers a fenced manifest and still reports the fence", async () => {
    const { provider } = mockProvider([textTurn(`\`\`\`json\n${VALID_JSON}\n\`\`\``)]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 1,
    });
    expect(r.ok).toBe(true);
    expect(r.recovery).toBe("code_fence");
    expect(r.diagnosis).toHaveLength(1);
    expect(r.diagnosis[0]?.wrapper).toBe("code_fence");
  });

  it("classifies JSON cut off mid-object as truncated_json, distinct from malformed", async () => {
    const r = await failWith(VALID_JSON.slice(0, VALID_JSON.length - 30));
    expect(r.failure).toBe("truncated_json");
    expect(r.fault).toBe("model_output");
    expect(r.manifest).toBeNull();
  });

  it("classifies balanced-but-unparseable JSON as malformed_json and never repairs it", async () => {
    const r = await failWith('{"manifestVersion": "1.0", "entities": [],}');
    expect(r.failure).toBe("malformed_json");
    expect(r.manifest).toBeNull();
  });

  it("classifies a JSON array as array_not_object, not its first element", async () => {
    const r = await failWith(`[${VALID_JSON}]`);
    expect(r.failure).toBe("array_not_object");
    expect(r.manifest).toBeNull();
  });

  it("classifies valid JSON that is not a manifest as not_a_manifest", async () => {
    const r = await failWith('{"reply": "Your business needs a CRM.", "confidence": 0.4}');
    expect(r.failure).toBe("not_a_manifest");
    expect(r.fault).toBe("model_output");
  });

  it("separates a manifest the schema rejects from one the model could not form", async () => {
    const r = await failWith(
      JSON.stringify({
        manifestVersion: "1.0",
        meta: { name: "X", slug: "generated/x", version: "0.1.0" },
        entities: [{ name: "lowercase", fields: [] }],
      }),
    );
    expect(r.failure).toBe("schema_invalid");
    expect(r.fault).toBe("manifest_content");
  });

  it("separates a cross-validation failure from a schema failure", async () => {
    const r = await failWith(brokenManifestJson());
    expect(r.failure).toBe("cross_validation_failed");
    expect(r.fault).toBe("manifest_content");
  });

  it("classifies an empty reply as empty_response", async () => {
    const { provider } = mockProvider([[]]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 1,
    });
    expect(r.failure).toBe("empty_response");
    expect(r.diagnosis[0]?.shape).toBe("empty");
  });

  it("classifies a provider throw as a provider fault, not a model one", async () => {
    const { provider } = mockProvider([new Error("connect ECONNREFUSED")]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxAttempts: 1,
    });
    expect(r.failure).toBe("provider_error");
    expect(r.fault).toBe("provider");
    expect(r.diagnosis[0]?.shape).toBeNull();
  });

  it("classifies an over-long description as the caller's fault before any call", async () => {
    const { provider, requests } = mockProvider([textTurn(VALID_JSON)]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "x".repeat(MAX_DESIGN_DESCRIPTION_CHARS + 1),
    });
    expect(r.failure).toBe("description_too_long");
    expect(r.fault).toBe("request");
    expect(requests).toHaveLength(0);
  });

  it("records one diagnosis per attempt, in order, ending with the success", async () => {
    const { provider } = mockProvider([
      textTurn("no json at all"),
      textTurn(`\`\`\`json\n${VALID_JSON}\n\`\`\``),
    ]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(r.ok).toBe(true);
    expect(r.diagnosis.map((d) => d.failure)).toEqual(["not_json", null]);
    expect(r.diagnosis.map((d) => d.attempt)).toEqual([1, 2]);
    expect(r.diagnosis[1]?.wrapper).toBe("code_fence");
  });

  it("tells a fenced model to drop the fence specifically", async () => {
    // The payload inside the fence is *malformed*, not a well-formed object answering another
    // question. That distinction became load-bearing in ADR-0330: `object_not_manifest` — a JSON
    // object with none of the manifest's keys — is now `wrong_question` and is not retried at all,
    // so a fenced `{"reply":"no"}` would never reach a corrective. Broken syntax inside a fence
    // still is a delivery problem, which is what this test is about.
    const { provider, requests } = mockProvider([
      textTurn('```json\n{"entities": [,]}\n```'),
      textTurn(VALID_JSON),
    ]);
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    const corrective = requests[1]?.messages.filter((m) => m.role === "user").at(-1);
    expect(corrective?.content).toContain("code fence");
  });

  it("does not ask again when the model answered a different question", async () => {
    // ADR-0330. The loop used to retry **every** non-manifest shape, which is the blind retry
    // ADR-0311 warned about: a well-formed object or array that is not a manifest is the model
    // answering something else, and asking again buys the same wrong answer for another paid call.
    const { provider, requests } = mockProvider([
      textTurn('{"reply": "no"}'),
      textTurn(VALID_JSON),
    ]);
    const out = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(out.ok).toBe(false);
    // One call, not two: the second turn was never asked for.
    expect(requests).toHaveLength(1);
  });

  it("still asks again when the failure was only in the delivery", async () => {
    // The other side of the same line, so the change is a narrowing and not a blanket stop.
    const { provider, requests } = mockProvider([
      textTurn("not json at all"),
      textTurn(VALID_JSON),
    ]);
    const out = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(out.ok).toBe(true);
    expect(requests).toHaveLength(2);
  });

  it("tells a truncating model to produce a smaller manifest", async () => {
    const { provider, requests } = mockProvider([
      textTurn(VALID_JSON.slice(0, 200)),
      textTurn(VALID_JSON),
    ]);
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    const corrective = requests[1]?.messages.filter((m) => m.role === "user").at(-1);
    expect(corrective?.content).toContain("smaller manifest");
  });

  it("surfaces the classification on the retrying progress event", async () => {
    const seen: DesignProgress[] = [];
    const { provider } = mockProvider([textTurn("[1, 2, 3]"), textTurn(VALID_JSON)]);
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      onProgress: (p) => void seen.push(p),
    });
    const retry = seen.find((p) => p.phase === "retrying");
    expect(retry?.failure).toBe("array_not_object");
    expect(retry?.shape).toBe("array_not_object");
  });
});

describe("designManifest — per-request cost ceiling (ADR-0267)", () => {
  const PAID: ProviderPricing = { inputPerMillionTokens: 3, outputPerMillionTokens: 15 };

  function pricedProvider(
    turns: readonly Turn[],
    pricing: ProviderPricing | undefined,
  ): { provider: DesignCompletionProvider; requests: CompletionRequest[] } {
    const requests: CompletionRequest[] = [];
    let index = 0;
    const base = new MockLlmProvider({
      ...(pricing !== undefined ? { pricing } : {}),
      completeBehavior: (req: CompletionRequest): AsyncIterable<CompletionChunk> => {
        requests.push(req);
        const turn = turns[Math.min(index, turns.length - 1)] ?? [];
        index += 1;
        return (async function* (): AsyncGenerator<CompletionChunk> {
          if (turn instanceof Error) throw turn;
          for (const chunk of turn) yield chunk;
        })();
      },
    });
    const provider: DesignCompletionProvider =
      pricing === undefined ? { complete: (req: CompletionRequest) => base.complete(req) } : base;
    return { provider, requests };
  }

  it("leaves a run unpriced when no ceiling is configured", async () => {
    const { provider, requests } = pricedProvider([textTurn(VALID_JSON)], PAID);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(r.ok).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("admits a request whose estimate fits under the ceiling", async () => {
    const { provider, requests } = pricedProvider([textTurn(VALID_JSON)], PAID);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxRequestDollars: 1,
    });
    expect(r.ok).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("refuses to send a request estimated over the ceiling, and does not retry it", async () => {
    const { provider, requests } = pricedProvider([textTurn(VALID_JSON)], PAID);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxRequestDollars: 0.000001,
    });
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("request_cost_ceiling");
    expect(r.fault).toBe("request");
    expect(requests).toHaveLength(0);
    expect(r.attempts).toBe(1);
  });

  it("refuses a configured ceiling it cannot compute (provider publishes no pricing)", async () => {
    const { provider, requests } = pricedProvider([textTurn(VALID_JSON)], undefined);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxRequestDollars: 10,
    });
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("request_cost_ceiling");
    expect(r.issues[0]).toContain("no pricing");
    expect(requests).toHaveLength(0);
  });

  it("a free-priced self-hosted provider is never refused by the ceiling", async () => {
    const free: ProviderPricing = { inputPerMillionTokens: 0, outputPerMillionTokens: 0 };
    const { provider } = pricedProvider([textTurn(VALID_JSON)], free);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxRequestDollars: 0,
    });
    expect(r.ok).toBe(true);
  });

  // A model that writes past its own maxTokens: the pre-flight estimate fits, so the
  // in-flight meter is the only thing that can stop it.
  const RUNAWAY = `{"entities": [${'"x",'.repeat(60_000)}`;

  it("abandons a stream mid-flight once accrued output breaks the ceiling", async () => {
    const { provider } = pricedProvider([chunkedTurn(RUNAWAY, 500), textTurn(VALID_JSON)], PAID);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxTokens: 500,
      maxRequestDollars: 0.05,
      maxAttempts: 1,
    });
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("response_cost_ceiling");
    expect(r.fault).toBe("request");
    // The abandoned output is still charged — those tokens were generated.
    expect(r.usage?.cost ?? 0).toBeGreaterThan(0.05);
  });

  it("an abandoned stream is retried with a compactness instruction", async () => {
    const { provider, requests } = pricedProvider(
      [chunkedTurn(RUNAWAY, 500), textTurn(VALID_JSON)],
      PAID,
    );
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxTokens: 500,
      maxRequestDollars: 0.05,
    });
    expect(r.ok).toBe(true);
    const corrective = requests[1]?.messages.filter((m) => m.role === "user").at(-1);
    expect(corrective?.content).toContain("too expensive");
  });

  it("stops the run when the actual cost broke the ceiling, but keeps a valid manifest", async () => {
    const { provider, requests } = pricedProvider(
      [textTurn(VALID_JSON, { input: 10, output: 10, cost: 5 })],
      PAID,
    );
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxRequestDollars: 0.5,
    });
    expect(r.ok).toBe(true);
    expect(r.usage?.cost).toBe(5);
    expect(requests).toHaveLength(1);
  });

  it("stops retrying after an actual cost over the ceiling", async () => {
    const { provider, requests } = pricedProvider(
      [textTurn("not json", { input: 10, output: 10, cost: 5 })],
      PAID,
    );
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxRequestDollars: 0.5,
    });
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("not_json");
    expect(r.attempts).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it("an over-estimate inflates the next attempt's estimate, refusing it when it no longer fits", async () => {
    // The first turn settles just inside the ceiling at ~2.4x its estimate. The echoed
    // reply then grows the prompt, so attempt 2 priced at 2.4x no longer fits — the run
    // stops instead of spending another ceiling's worth on the same mis-modelled prompt.
    const { provider, requests } = pricedProvider(
      [
        textTurn("I will not answer in JSON. ".repeat(170), {
          input: 10,
          output: 10,
          cost: 0.047,
        }),
        textTurn(VALID_JSON, { input: 10, output: 10, cost: 0 }),
      ],
      PAID,
    );
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxTokens: 1000,
      maxRequestDollars: 0.05,
    });
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("request_cost_ceiling");
    expect(requests).toHaveLength(1);
    expect(r.attempts).toBe(2);
  });

  it("an over-estimate that still fits lets the next attempt through", async () => {
    const { provider, requests } = pricedProvider(
      [
        textTurn("not json", { input: 10, output: 10, cost: 0.03 }),
        textTurn(VALID_JSON, { input: 10, output: 10, cost: 0.03 }),
      ],
      PAID,
    );
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      maxTokens: 1000,
      maxRequestDollars: 1,
    });
    expect(r.ok).toBe(true);
    expect(requests).toHaveLength(2);
  });
});

describe("designManifest — the tenant and the monthly reservation (M-16, M-17)", () => {
  const PAID: ProviderPricing = { inputPerMillionTokens: 3, outputPerMillionTokens: 15 };

  function paid(turns: readonly Turn[]): {
    provider: DesignCompletionProvider;
    requests: CompletionRequest[];
  } {
    const scripted = scriptedProvider(turns);
    return {
      provider: { complete: scripted.provider.complete, pricing: PAID },
      requests: scripted.requests,
    };
  }

  interface Ledger {
    readonly reserved: number[];
    readonly settled: Array<{ reserved: number; actual: number }>;
    readonly spend: DesignSpend;
  }

  function ledger(answer: "reserve" | "refuse" | "throw" = "reserve"): Ledger {
    const reserved: number[] = [];
    const settled: Array<{ reserved: number; actual: number }> = [];
    const spend: DesignSpend = async (dollars) => {
      reserved.push(dollars);
      if (answer === "throw") throw new Error("ledger down");
      if (answer === "refuse") return null;
      return {
        dollars,
        settle: async (actual) => {
          settled.push({ reserved: dollars, actual });
        },
      };
    };
    return { reserved, settled, spend };
  }

  it("names the tenant on every provider request, not a constant", async () => {
    const { provider, requests } = paid([textTurn("[1]"), textTurn(VALID_JSON)]);
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(requests.length).toBeGreaterThan(0);
    for (const req of requests) expect(req.tenantId).toBe(DESIGN_TENANT);
  });

  it("reserves the estimate before the call and settles to the provider's reported cost", async () => {
    const { provider, requests } = paid([
      textTurn(VALID_JSON, { input: 100, output: 50, cost: 0.0042 }),
    ]);
    const l = ledger();
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      spend: l.spend,
    });
    expect(r.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(l.reserved).toHaveLength(1);
    // 8192 output tokens at $15/M bound the estimate from below at $0.12.
    expect(l.reserved[0]).toBeGreaterThan(0.12);
    expect(l.settled).toEqual([{ reserved: l.reserved[0], actual: 0.0042 }]);
  });

  it("sends nothing when the month refuses the reservation, and does not retry", async () => {
    const { provider, requests } = paid([textTurn(VALID_JSON)]);
    const l = ledger("refuse");
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      spend: l.spend,
    });
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("monthly_budget_exhausted");
    expect(r.fault).toBe("request");
    expect(r.attempts).toBe(1);
    expect(requests).toHaveLength(0);
    expect(r.issues[0]).toMatch(/cannot absorb/);
  });

  it("refuses rather than spends when the ledger cannot be written", async () => {
    const { provider, requests } = paid([textTurn(VALID_JSON)]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      spend: ledger("throw").spend,
    });
    expect(r.failure).toBe("monthly_budget_exhausted");
    expect(r.issues[0]).toMatch(/could not be charged.*no request was sent/);
    expect(requests).toHaveLength(0);
  });

  it("charges an attempt that failed before any output only its input, and one that produced output its reservation", async () => {
    const silent = paid([new Error("ECONNREFUSED")]);
    const l1 = ledger();
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider: silent.provider,
      parentPack: null,
      description: "desc",
      spend: l1.spend,
      maxAttempts: 1,
    });
    expect(l1.settled).toHaveLength(1);
    expect(l1.settled[0]!.actual).toBeGreaterThan(0);
    expect(l1.settled[0]!.actual).toBeLessThan(l1.settled[0]!.reserved / 10);

    const partial: Turn = [{ kind: "text", text: '{"meta":' }];
    const broke = scriptedProvider([partial]);
    const brokeProvider: DesignCompletionProvider = {
      pricing: PAID,
      complete: (req) =>
        (async function* (): AsyncGenerator<CompletionChunk> {
          for await (const c of broke.provider.complete(req)) yield c;
          throw new Error("stream reset");
        })(),
    };
    const l2 = ledger();
    await designManifest({
      tenantId: DESIGN_TENANT,
      provider: brokeProvider,
      parentPack: null,
      description: "desc",
      spend: l2.spend,
      maxAttempts: 1,
    });
    expect(l2.settled).toEqual([{ reserved: l2.reserved[0], actual: l2.reserved[0] }]);
  });

  it("refuses a run under a monthly ledger when the provider publishes no price", async () => {
    const { provider, requests } = scriptedProvider([textTurn(VALID_JSON)]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
      spend: ledger().spend,
    });
    expect(r.failure).toBe("monthly_budget_exhausted");
    expect(requests).toHaveLength(0);
  });
});

describe("buildDesignDesigner — the per-request ceiling and the budget are wired (M-16)", () => {
  const PAID: ProviderPricing = { inputPerMillionTokens: 3, outputPerMillionTokens: 15 };

  it("refuses a request over --ai-max-request-dollars before calling the provider", async () => {
    const scripted = scriptedProvider([textTurn(VALID_JSON)]);
    const designer = buildDesignDesigner({
      provider: { complete: scripted.provider.complete, pricing: PAID },
      parentPack: null,
      tenantPseudonymFor: null,
      maxRequestDollars: 0.01,
    });
    const r = await designer({ tenantId: DESIGN_TENANT, description: "desc" });
    expect(r.failure).toBe("request_cost_ceiling");
    expect(scripted.requests).toHaveLength(0);
  });

  it("charges the tenant it was called for and seeds and feeds that tenant's estimator correction", async () => {
    const scripted = scriptedProvider([
      textTurn(VALID_JSON, { input: 10, output: 10, cost: 0.001 }),
    ]);
    const reservedFor: string[] = [];
    const inflationAsked: string[] = [];
    const observed: Array<{ tenantId: string; ratio: number }> = [];
    const designer = buildDesignDesigner({
      provider: { complete: scripted.provider.complete, pricing: PAID },
      parentPack: null,
      tenantPseudonymFor: null,
      maxRequestDollars: 10,
      budget: {
        reserve: async (tenantId, dollars) => {
          reservedFor.push(tenantId);
          return { dollars, settle: async () => undefined };
        },
        inflationFor: async (tenantId) => {
          inflationAsked.push(tenantId);
          return 4;
        },
        observeInflation: async (tenantId, ratio) => {
          observed.push({ tenantId, ratio });
        },
      },
    });
    const r = await designer({ tenantId: DESIGN_TENANT, description: "desc" });
    expect(r.ok).toBe(true);
    expect(reservedFor).toEqual([DESIGN_TENANT]);
    expect(inflationAsked).toEqual([DESIGN_TENANT]);
    expect(observed).toHaveLength(1);
    expect(observed[0]!.tenantId).toBe(DESIGN_TENANT);
    // The seeded correction raised the estimate, so the realised ratio is below 1/4.
    expect(observed[0]!.ratio).toBeLessThan(0.25);
  });
});

describe("serve() hands the designer the ceilings it is configured with (M-16)", () => {
  // Text, because `serve()` needs a live Postgres to reach and the defect was a wiring one: the
  // designer was built with neither option, and a conditional spread passes the type check whether
  // or not the field is there, so only reading the call site can say it is.
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));
  const start = src.indexOf("buildDesignDesigner({");
  const call = src.slice(start, src.indexOf("parentPack:", start));

  it("passes --ai-max-request-dollars and the monthly budget to buildDesignDesigner", () => {
    expect(start).toBeGreaterThan(0);
    expect(call).toContain("maxRequestDollars: options.aiMaxRequestDollars");
    expect(call).toContain("{ budget }");
  });

  it("builds the budget before the designer, and no route or job records spend after the fact", () => {
    expect(src.indexOf("const budget =")).toBeGreaterThan(0);
    expect(src.indexOf("const budget =")).toBeLessThan(start);
    expect(src).not.toMatch(/startDesignJob\(\s*\{[^}]*budget/);
    expect(src).not.toContain("maxUsdPerRequest");
  });

  it("passes the provider timeout and a declared price to the provider build, and gates residency", () => {
    // Both now resolve flag-then-environment (ai-model-source.ts), so the build reads the resolved
    // values; reading the flag fields directly would drop OPERATE_AI_PROVIDER_TIMEOUT_MS and
    // OPERATE_AI_MODEL_PRICE, and the second would make the boot refuse a priced model.
    expect(src).toContain("inactivityTimeoutMs: aiTimeoutSetting.value");
    expect(src).toContain("declaredPrice: aiModelPrice");
    expect(src).not.toContain("declaredPrice: options.aiModelPrice");
    expect(src).toContain("maxTokens: aiMaxOutputSetting.value");
    expect(src).toContain("{ providerAdmission }");
    expect(src).toMatch(/if \(pricingDecision\.refusal !== null\)\s*throw/);
  });
});

describe("the design spec teaches the field-grant syntax its classification rule needs (P2.2)", () => {
  // The spec told the model to classify sensitive fields and never said how to grant one, so every
  // AI design classified fields and granted none — and an ungranted classified field falls to the
  // classification default, which no role reads unless the deployment declares one privileged.
  type Grants = Record<
    string,
    Record<string, { fields?: Record<string, Record<string, unknown>> }>
  >;

  function classifiedWithoutGrant(manifest: Record<string, unknown>): string[] {
    const permissions = (manifest["permissions"] ?? {}) as Grants[string];
    const missing: string[] = [];
    for (const entity of (manifest["entities"] ?? []) as Array<{
      name: string;
      fields: Array<{ name: string; classification?: string }>;
    }>) {
      for (const field of entity.fields) {
        if (field.classification === undefined) continue;
        const grant = permissions[entity.name]?.fields?.[field.name];
        if (grant?.["read"] === undefined) missing.push(`${entity.name}.${field.name}`);
      }
    }
    return missing;
  }

  function mockReplying(texts: readonly string[]): {
    provider: DesignCompletionProvider;
    requests: CompletionRequest[];
  } {
    const requests: CompletionRequest[] = [];
    let index = 0;
    const provider = new MockLlmProvider({
      completeBehavior: (req: CompletionRequest): AsyncIterable<CompletionChunk> => {
        requests.push(req);
        const text = texts[Math.min(index, texts.length - 1)] ?? "";
        index += 1;
        return (async function* (): AsyncGenerator<CompletionChunk> {
          yield { kind: "text", text };
        })();
      },
    });
    return { provider, requests };
  }

  it("states the shape and the coherence rules, with and without a parent", () => {
    for (const prompt of [
      buildDesignSystemPrompt({ parentPack: null }),
      buildDesignSystemPrompt({
        parentPack: {
          slug: "operate-erp/core",
          entityNames: ["Invoice"],
          jobs: [],
          labels: NO_PARENT_LABELS,
        },
      }),
    ]) {
      expect(prompt).toContain(
        "permissions.<Entity>.fields = { <field_name>: { read: { roles: [...] }, update: { roles: [...] }, create?: { roles: [...] } } }",
      );
      expect(prompt).toContain("Give EVERY classified field a field grant");
      expect(prompt).toContain("every update role must also be a read role");
      expect(prompt).toContain("on a required field, create (or update) must name every role");
    }
  });

  it("shows a grant for every field the worked example classifies", () => {
    const parsed = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);
    expect(
      (parsed.entities ?? []).flatMap((e) =>
        e.fields.filter((f) => f.classification !== undefined),
      ),
    ).toHaveLength(2);
    expect(classifiedWithoutGrant(DESIGN_EXAMPLE_MANIFEST)).toEqual([]);
    // The create arm is shown once, so the model sees the set-once form as well as the plain one.
    expect(parsed.permissions?.["ServiceVisit"]?.fields?.["quoted_price"]?.create?.roles).toEqual([
      "app_admin",
      "app_user",
    ]);
  });

  it("carries the grants through the design loop when the model follows the example", async () => {
    const { provider, requests } = mockReplying([VALID_JSON]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "a field service business",
    });
    expect(r.ok).toBe(true);
    expect(requests[0]?.messages[0]?.content).toContain("permissions.<Entity>.fields");
    expect(classifiedWithoutGrant(r.manifest ?? {})).toEqual([]);
    const parsed = ManifestSchema.parse(r.manifest);
    expect(tryValidateManifest(parsed)).toEqual({ ok: true });
  });

  it("feeds an incoherent field grant back to the model rather than accepting it", async () => {
    const blind = JSON.parse(VALID_JSON) as Grants & Record<string, unknown>;
    const customer = (blind["permissions"] as Grants[string])["Customer"]!;
    customer.fields = {
      contact_email: {
        read: { roles: ["app_admin"] },
        update: { roles: ["app_admin", "app_user"] },
      },
    };
    // app_user may not update Customer at all, and may not read the field it would overwrite.
    const { provider, requests } = mockReplying([JSON.stringify(blind), VALID_JSON]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(2);
    const feedback = requests[1]?.messages.map((m) => m.content).join("\n") ?? "";
    expect(feedback).toContain("permissions.Customer.fields.contact_email");
  });
});

describe("a design on a deployment that serves a pack must extend that pack", () => {
  const CORE = {
    slug: "operate-erp/core",
    entityNames: ["Invoice", "Account"],
    jobs: [],
    labels: NO_PARENT_LABELS,
  } as const;
  const standalone = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);

  it("refuses a design that forgot meta.extends, naming the parent and the consequence", () => {
    // Measured live before this check: a mock returning the example verbatim was stored, reviewed,
    // approved and activated, and the tenant's /v1/invoices then answered 404 — the design had
    // replaced the ERP, because validation ran on the design alone and found it valid standalone.
    const issues = parentLineageIssues(standalone, CORE);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('["operate-erp/core"]');
    expect(issues[0]).toContain("replaces the whole ERP");
  });

  it("refuses a wrong or extra parent, and a reused parent entity without overrides", () => {
    expect(parentLineageIssues(exampleExtending("operate-erp/retail"), CORE)).toHaveLength(1);
    const reused = ManifestSchema.parse({
      ...exampleExtending(CORE.slug),
      entities: [
        ...(exampleExtending(CORE.slug).entities ?? []),
        { name: "Invoice", fields: [{ name: "note", type: { kind: "text" } }] },
      ],
    });
    const issues = parentLineageIssues(reused, CORE);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("entity Invoice");
    const overridden = ManifestSchema.parse({
      ...reused,
      entities: (reused.entities ?? []).map((e) =>
        e.name === "Invoice" ? { ...e, overrides: true } : e,
      ),
    });
    expect(parentLineageIssues(overridden, CORE)).toEqual([]);
  });

  it("accepts the exact parent, and asks nothing of a deployment that serves no pack", () => {
    expect(parentLineageIssues(exampleExtending(CORE.slug), CORE)).toEqual([]);
    expect(parentLineageIssues(standalone, null)).toEqual([]);
  });

  it("retries the attempt with the issue as feedback, then succeeds once the model complies", async () => {
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)),
      textTurn(JSON.stringify(exampleExtending(CORE.slug))),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: CORE,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.diagnosis[0]?.failure).toBe("cross_validation_failed");
    const feedback = requests[1]?.messages.at(-1)?.content ?? "";
    expect(feedback).toContain("meta.extends must be exactly");
  });

  it("fails the design rather than storing a replacement when the model never complies", async () => {
    const { provider } = scriptedProvider([textTurn(JSON.stringify(DESIGN_EXAMPLE_MANIFEST))]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: CORE,
      description: "desc",
    });
    expect(result.ok).toBe(false);
    expect(result.manifest).toBeNull();
    expect(result.attempts).toBe(MAX_DESIGN_ATTEMPTS);
  });
});

describe("the design spec's list views (ADR-0493)", () => {
  const example = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);

  it("gives every example entity exactly one list view naming its own fields", () => {
    const views = Object.values(example.views ?? {});
    for (const entity of example.entities ?? []) {
      const mine = views.filter((v) => v.kind === "list" && v.entity === entity.name);
      expect(mine, entity.name).toHaveLength(1);
      const own = new Set(entity.fields.map((f) => f.name));
      const view = mine[0];
      if (view?.kind !== "list") throw new Error("not a list view");
      for (const c of view.columns)
        expect(own.has(c.field), `${entity.name}.${c.field}`).toBe(true);
    }
  });

  it("keeps every classified column unsortable and unfilterable, and out of the default sort", () => {
    // Non-vacuity: the example must carry classified columns for this to assert anything.
    let classifiedColumns = 0;
    for (const view of Object.values(example.views ?? {})) {
      if (view.kind !== "list") continue;
      const entity = (example.entities ?? []).find((e) => e.name === view.entity);
      const classified = new Set(
        (entity?.fields ?? []).filter((f) => f.classification !== undefined).map((f) => f.name),
      );
      for (const c of view.columns) {
        if (!classified.has(c.field)) continue;
        classifiedColumns += 1;
        expect(c.sortable).toBe(false);
        expect(c.filterable).toBe(false);
      }
      for (const s of view.sort) expect(classified.has(s.field)).toBe(false);
    }
    expect(classifiedColumns).toBeGreaterThanOrEqual(2);
  });

  it("states the view shape and the classified-column rule in the spec", () => {
    const prompt = buildDesignSystemPrompt({ parentPack: null });
    expect(prompt).toContain(
      'Give EVERY entity exactly one list view: { kind: "list", entity: EntityName',
    );
    expect(prompt).toContain(
      "must carry sortable: false and filterable: false and never appear in sort",
    );
  });
});

describe("designManifest — revising an existing proposal (ADR-0493)", () => {
  const base = DESIGN_EXAMPLE_MANIFEST;

  /** The example with a field added to ServiceVisit — what "add a due date" should produce. */
  function withDueDate(): Record<string, unknown> {
    const clone = JSON.parse(VALID_JSON) as { entities: { name: string; fields: unknown[] }[] };
    const visit = clone.entities.find((e) => e.name === "ServiceVisit");
    if (visit === undefined) throw new Error("example lost ServiceVisit");
    visit.fields.push({ name: "due_date", type: { kind: "date" } });
    // A field the revision adds is labelled in Arabic with it (ADR-0558).
    const ar = (clone as unknown as { i18n: { translations: { ar: Record<string, string> } } }).i18n
      .translations.ar;
    ar["entity.ServiceVisit.field.due_date"] = "تاريخ الاستحقاق";
    return clone as unknown as Record<string, unknown>;
  }

  /** The example with ServiceVisit.quoted_price gone, and its grant and column with it. */
  function withoutQuotedPrice(): Record<string, unknown> {
    const clone = JSON.parse(VALID_JSON) as {
      entities: { name: string; fields: { name: string }[] }[];
      permissions: Record<string, { fields?: Record<string, unknown> }>;
      views: Record<string, { columns: { field: string }[] }>;
    };
    const visit = clone.entities.find((e) => e.name === "ServiceVisit");
    if (visit === undefined) throw new Error("example lost ServiceVisit");
    visit.fields = visit.fields.filter((f) => f.name !== "quoted_price");
    delete clone.permissions["ServiceVisit"]?.fields?.["quoted_price"];
    const view = clone.views["service_visit.list"];
    if (view !== undefined) view.columns = view.columns.filter((c) => c.field !== "quoted_price");
    // And its label: a label naming nothing the manifest declares is refused (ADR-0558).
    delete (clone as unknown as { i18n: { translations: { ar: Record<string, string> } } }).i18n
      .translations.ar["entity.ServiceVisit.field.quoted_price"];
    return clone as unknown as Record<string, unknown>;
  }

  it("shows the model the base and the instruction, and returns the full revised manifest", async () => {
    const { provider, requests } = scriptedProvider([textTurn(JSON.stringify(withDueDate()))]);
    const result = await designManifest({
      provider,
      description: "add a due date to service visits",
      tenantId: DESIGN_TENANT,
      parentPack: null,
      revision: { previous: base, allowRemovals: false },
    });
    expect(result.ok).toBe(true);
    const fields = (result.manifest?.["entities"] as { name: string; fields: { name: string }[] }[])
      .find((e) => e.name === "ServiceVisit")
      ?.fields.map((f) => f.name);
    expect(fields).toContain("due_date");
    expect(fields).toContain("quoted_price");
    const user = requests[0]?.messages.find((m) => m.role === "user")?.content ?? "";
    expect(user).toContain(VALID_JSON);
    expect(user).toContain("add a due date to service visits");
    expect(user).toContain("Do NOT remove or rename any entity, field, role, workflow or view");
  });

  it("corrects a revision that drops a field the person did not allow removing, then accepts the fix", async () => {
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(withoutQuotedPrice())),
      textTurn(JSON.stringify(withDueDate())),
    ]);
    const result = await designManifest({
      provider,
      description: "add a due date to service visits",
      tenantId: DESIGN_TENANT,
      parentPack: null,
      revision: { previous: base, allowRemovals: false },
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.diagnosis[0]?.failure).toBe("revision_removed_content");
    expect(result.diagnosis[0]?.issues).toEqual([
      "revision removed field ServiceVisit.quoted_price",
    ]);
    const corrective = requests[1]?.messages.at(-1)?.content ?? "";
    expect(corrective).toContain("- field ServiceVisit.quoted_price");
  });

  it("fails as revision_removed_content when the model keeps dropping it", async () => {
    const { provider } = scriptedProvider([textTurn(JSON.stringify(withoutQuotedPrice()))]);
    const result = await designManifest({
      provider,
      description: "add a due date to service visits",
      tenantId: DESIGN_TENANT,
      parentPack: null,
      revision: { previous: base, allowRemovals: false },
    });
    expect(result.ok).toBe(false);
    expect(result.failure).toBe("revision_removed_content");
    expect(result.fault).toBe("manifest_content");
    expect(result.attempts).toBe(MAX_DESIGN_ATTEMPTS);
  });

  it("accepts the removal when the person allowed it", async () => {
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(withoutQuotedPrice())),
    ]);
    const result = await designManifest({
      provider,
      description: "remove the quoted price",
      tenantId: DESIGN_TENANT,
      parentPack: null,
      revision: { previous: base, allowRemovals: true },
    });
    expect(result.ok).toBe(true);
    expect(requests[0]?.messages.find((m) => m.role === "user")?.content).toContain(
      "The change may remove or rename",
    );
  });

  it("refuses a base the kernel no longer reads without calling the provider", async () => {
    const { provider, requests } = scriptedProvider([textTurn(VALID_JSON)]);
    const result = await designManifest({
      provider,
      description: "add a due date",
      tenantId: DESIGN_TENANT,
      parentPack: null,
      revision: { previous: { manifestVersion: "9.9" }, allowRemovals: false },
    });
    expect(result.failure).toBe("revision_base_unreadable");
    expect(result.attempts).toBe(0);
    expect(requests).toHaveLength(0);
  });

  it("refuses a base too large to come back whole within the output budget, without calling the provider", async () => {
    const { provider, requests } = scriptedProvider([textTurn(VALID_JSON)]);
    // The example's compact JSON is a few thousand characters; 200 output tokens cannot return it.
    const result = await designManifest({
      provider,
      description: "add a due date",
      tenantId: DESIGN_TENANT,
      parentPack: null,
      maxTokens: 200,
      revision: { previous: base, allowRemovals: false },
    });
    expect(result.failure).toBe("revision_base_too_large");
    expect(result.fault).toBe("request");
    expect(requests).toHaveLength(0);
  });

  it("still holds a revision to the parent lineage", async () => {
    const child = exampleExtending("operate-erp/core") as unknown as Record<string, unknown>;
    const lost = { ...withDueDate() };
    const { provider } = scriptedProvider([textTurn(JSON.stringify(lost))]);
    const result = await designManifest({
      provider,
      description: "add a due date",
      tenantId: DESIGN_TENANT,
      parentPack: {
        slug: "operate-erp/core",
        entityNames: ["Account"],
        jobs: [],
        labels: NO_PARENT_LABELS,
      },
      revision: { previous: child, allowRemovals: false },
      maxAttempts: 1,
    });
    // The revised manifest dropped meta.extends, so it would replace the ERP on activation.
    expect(result.failure).toBe("cross_validation_failed");
    expect(result.issues.join(" ")).toContain("meta.extends must be exactly");
  });
});

// ADR-0535: the designer is taught ADR-0528's money marker, shows it in the worked example, and
// refuses the one incoherent use of it a manifest alone can decide.
describe("the money marker in a design (ADR-0535)", () => {
  type Raw = Record<string, unknown> & {
    entities: Array<{ name: string; fields: Array<Record<string, unknown>> }>;
  };
  const raw = (): Raw => JSON.parse(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)) as Raw;
  const visit = (m: Raw): { name: string; fields: Array<Record<string, unknown>> } => {
    const v = m.entities.find((e) => e.name === "ServiceVisit");
    if (v === undefined) throw new Error("the example has no ServiceVisit");
    return v;
  };

  it("teaches the marker, the scale and where a transaction amount's currency comes from", () => {
    const prompt = buildDesignSystemPrompt({ parentPack: null });
    expect(prompt).toContain("decimal {precision, scale, money?}");
    expect(prompt).toContain('money: "transaction"');
    expect(prompt).toContain('"functional" is the company\'s own currency');
    expect(prompt).toContain("scale 3");
    expect(prompt).toContain("declare a field named currency");
  });

  it("shows a money amount in the worked example, at scale 3 beside the record's own currency", () => {
    const parsed = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);
    const entity = parsed.entities?.find((e) => e.name === "ServiceVisit");
    const price = entity?.fields.find((f) => f.name === "quoted_price");
    expect(price?.type).toEqual({ kind: "decimal", precision: 13, scale: 3, money: "transaction" });
    expect(entity?.fields.find((f) => f.name === "currency")?.type.kind).toBe("text");
    expect(moneyMarkerIssues(parsed)).toEqual([]);
  });

  it("refuses money: transaction on an entity with no currency of its own or of a document it references", () => {
    const m = raw();
    visit(m).fields = visit(m).fields.filter((f) => f["name"] !== "currency");
    const issues = moneyMarkerIssues(ManifestSchema.parse(m));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('ServiceVisit: quoted_price is money: "transaction"');
    expect(issues[0]).toContain('money: "functional"');
  });

  it("accepts a line whose document carries the currency, and a functional amount with no currency at all", () => {
    const line = raw();
    line.entities.push({
      name: "VisitCharge",
      fields: [
        { name: "visit", type: { kind: "reference", target: "ServiceVisit" }, required: true },
        {
          name: "amount",
          type: { kind: "decimal", precision: 13, scale: 3, money: "transaction" },
        },
      ],
    });
    expect(moneyMarkerIssues(ManifestSchema.parse(line))).toEqual([]);

    const functional = raw();
    visit(functional).fields = visit(functional)
      .fields.filter((f) => f["name"] !== "currency")
      .map((f) =>
        f["name"] === "quoted_price"
          ? { ...f, type: { kind: "decimal", precision: 13, scale: 3, money: "functional" } }
          : f,
      );
    expect(moneyMarkerIssues(ManifestSchema.parse(functional))).toEqual([]);
  });

  // A two-decimal decimal is not refused by its name: the marker is read, never guessed (ADR-0528).
  it("does not guess money from a two-decimal field", () => {
    const m = raw();
    visit(m).fields.push({
      name: "total_price",
      type: { kind: "decimal", precision: 12, scale: 2 },
    });
    expect(moneyMarkerIssues(ManifestSchema.parse(m))).toEqual([]);
  });

  it("retries a design whose transaction amount has no currency, with the issue as feedback", async () => {
    const broken = raw();
    visit(broken).fields = visit(broken).fields.filter((f) => f["name"] !== "currency");
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(broken)),
      textTurn(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.diagnosis[0]?.failure).toBe("cross_validation_failed");
    expect(requests[1]?.messages.at(-1)?.content ?? "").toContain("has no field named currency");
  });
});

describe("the designer is told which jobs it may declare, and held to it (ADR-0548)", () => {
  const core = buildErpCorePack();
  const overdue = core.jobs!["erp-core-overdue-invoice-reminder"]!;
  const PARENT = designParentPackOf(core, [overdue]);
  const withJobs = (jobs: Record<string, unknown>): Manifest =>
    ManifestSchema.parse({ ...exampleExtending(PARENT.slug), jobs });

  it("lists the jobs this deployment runs, and says a new id does nothing", () => {
    const lines = designJobSpecLines(PARENT).join("\n");
    expect(lines).toContain(
      `erp-core-overdue-invoice-reminder (cron "${overdue.trigger.kind === "scheduled" ? overdue.trigger.cron : ""}"`,
    );
    expect(lines).toContain("you cannot create one");
    expect(buildDesignSystemPrompt({ parentPack: PARENT })).toContain(lines);
    // A parent that runs none: declare none. No parent: no rule, as for the lineage check.
    expect(designJobSpecLines({ ...PARENT, jobs: [] }).join("\n")).toContain("Declare no jobs");
    expect(designJobSpecLines(null)).toEqual([]);
  });

  it("accepts a rescheduled or re-retried job the parent runs", () => {
    const own = {
      ...overdue,
      trigger: { kind: "scheduled", cron: "0 4 * * *", timezone: "UTC" },
      retry: { maxAttempts: 9 },
    };
    expect(designJobIssues(withJobs({ [overdue.id]: own }), PARENT)).toEqual([]);
    expect(designJobIssues(withJobs({ [overdue.id]: own }), null)).toEqual([]);
  });

  it("refuses an invented id and a changed trigger, as corrective feedback naming the remedy", () => {
    const invented = designJobIssues(
      withJobs({ "acme-nightly-export": { ...overdue, id: "acme-nightly-export" } }),
      PARENT,
    );
    expect(invented).toHaveLength(1);
    expect(invented[0]).toContain("jobs.acme-nightly-export");
    expect(invented[0]).toContain("remove it");
    expect(invented[0]).toContain(overdue.id);
    const retriggered = designJobIssues(
      withJobs({
        [overdue.id]: { ...overdue, trigger: { kind: "event", eventName: "invoice.sent" } },
      }),
      PARENT,
    );
    expect(retriggered).toHaveLength(1);
    expect(retriggered[0]).toContain("trigger.kind");
  });

  it("retries a design that invents a job, then accepts it once the job is gone", async () => {
    const inventing = {
      ...exampleExtending(PARENT.slug),
      jobs: { "acme-nightly-export": { ...overdue, id: "acme-nightly-export" } },
    };
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(inventing)),
      textTurn(JSON.stringify(exampleExtending(PARENT.slug))),
    ]);
    const r = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: PARENT,
      description: "desc",
    });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(2);
    const feedback = requests[1]?.messages.map((m) => m.content).join("\n") ?? "";
    expect(feedback).toContain("jobs.acme-nightly-export");
  });
});

describe("a design labels what it declares in Arabic (ADR-0558)", () => {
  const core = buildErpCorePack();
  const PARENT = designParentPackOf(core, []);

  /** The example extending core, without its Arabic bundle and role labels: what a design was before. */
  function unlabelled(): Record<string, unknown> {
    const clone = JSON.parse(JSON.stringify(designExampleManifestFor(PARENT))) as Record<
      string,
      unknown
    > & {
      roles: Record<string, { label: Record<string, string> }>;
    };
    delete clone["i18n"];
    for (const role of Object.values(clone.roles)) delete role.label["ar"];
    return clone;
  }

  it("teaches the section, its keys and the Arabic script in the prompt", () => {
    const prompt = buildDesignSystemPrompt({ parentPack: PARENT });
    expect(prompt).toContain("give everything your manifest declares an Arabic label");
    expect(prompt).toContain("entity.<Entity>.transition.<transition>");
    expect(prompt).toContain("never a bare field.<field>");
    expect(prompt).toContain("زيارات الخدمة");
  });

  it("retries a design with no Arabic labels, naming the keys, and accepts the labelled one", async () => {
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(unlabelled())),
      textTurn(JSON.stringify(designExampleManifestFor(PARENT))),
    ]);
    const r = await designManifest({
      provider,
      description: "field service",
      tenantId: DESIGN_TENANT,
      parentPack: PARENT,
    });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(2);
    expect(r.diagnosis[0]?.failure).toBe("cross_validation_failed");
    const feedback = requests[1]?.messages.at(-1)?.content ?? "";
    expect(feedback).toContain(
      "ServiceVisit: no Arabic label for entity.ServiceVisit, entity.ServiceVisit.singular",
    );
    expect(feedback).toContain("roles.app_admin.label.ar");
    const stored = r.manifest as { i18n: { translations: Record<string, Record<string, string>> } };
    expect(stored.i18n.translations["ar"]?.["entity.ServiceVisit"]).toBe("زيارات الخدمة");
  });

  it("fails the design when the model never labels it", async () => {
    const { provider } = scriptedProvider([textTurn(JSON.stringify(unlabelled()))]);
    const r = await designManifest({
      provider,
      description: "field service",
      tenantId: DESIGN_TENANT,
      parentPack: PARENT,
    });
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("cross_validation_failed");
    expect(r.attempts).toBe(MAX_DESIGN_ATTEMPTS);
  });

  it("accepts a reply carrying only the Arabic bundle: the English one is the schema's, derived per key", async () => {
    const reply = JSON.parse(JSON.stringify(designExampleManifestFor(PARENT))) as {
      i18n: { translations: Record<string, Record<string, string>> };
    };
    reply.i18n = { translations: { ar: reply.i18n.translations["ar"]! } };
    const { provider } = scriptedProvider([textTurn(JSON.stringify(reply))]);
    const r = await designManifest({
      provider,
      description: "field service",
      tenantId: DESIGN_TENANT,
      parentPack: PARENT,
    });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(1);
  });

  it("grafts an operator role the parent declares with the parent's labelled definition", async () => {
    const { provider } = scriptedProvider([
      textTurn(JSON.stringify(designExampleManifestFor(PARENT))),
    ]);
    const r = await designManifest({
      provider,
      description: "field service",
      tenantId: DESIGN_TENANT,
      parentPack: PARENT,
      ensureRoles: ["erp_admin", "platform_admin"],
    });
    expect(r.ok).toBe(true);
    const roles = r.manifest?.["roles"] as Record<string, { label: Record<string, string> }>;
    // Roles merge by key with the overlay winning, so a bare graft replaced core's labelled role.
    expect(roles["erp_admin"]?.label).toEqual(core.roles?.["erp_admin"]?.label);
    expect(roles["erp_admin"]?.label["ar"]).toMatch(/[\u0621-\u064A]/);
    // A role the parent does not declare is grafted with a server-written label (ADR-0560), and the
    // label rule excuses it because the model did not write it.
    expect(roles["platform_admin"]?.label).toEqual({
      en: "Platform Administrator",
      ar: "مسؤول المنصة",
    });
    const translations = (
      r.manifest?.["i18n"] as { translations: Record<string, Record<string, string>> }
    ).translations;
    expect(translations["ar"]?.["role.platform_admin.description"]).toMatch(/[\u0621-\u064A]/);
    expect(translations["en"]?.["role.platform_admin.description"]).toBe(
      "Deployment operator role (auto-granted).",
    );
    // The parent's labelled role is taken whole; no description is added for it.
    expect(translations["ar"]?.["role.erp_admin.description"]).toBeUndefined();
  });

  it("keeps the bare graft when no parent roles are given", () => {
    const grafted = ensureRolesInManifest({ entities: [] }, ["erp_admin"]) as {
      roles: Record<string, unknown>;
    };
    expect(grafted.roles["erp_admin"]).toEqual({
      name: "erp_admin",
      label: { en: "ERP Administrator", ar: "مدير نظام تخطيط الموارد" },
      description: "Deployment operator role (auto-granted).",
    });
    // A design with no i18n section gains none.
    expect((grafted as Record<string, unknown>)["i18n"]).toBeUndefined();
  });

  it("labels an unfamiliar grafted role in Arabic with its identifier (ADR-0560)", () => {
    expect(graftedRoleLabel("ops_lead")).toEqual({ en: "Ops Lead", ar: "مشغّل النشر (ops_lead)" });
  });

  it("tells a revision to keep and extend the labels", async () => {
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(designExampleManifestFor(PARENT))),
    ]);
    await designManifest({
      provider,
      description: "rename nothing",
      tenantId: DESIGN_TENANT,
      parentPack: PARENT,
      revision: { previous: designExampleManifestFor(PARENT), allowRemovals: false },
    });
    expect(requests[0]?.messages.find((m) => m.role === "user")?.content).toContain(
      "Keep i18n.translations",
    );
  });

  it("retries a revision that adds a field without its Arabic label", async () => {
    const base = designExampleManifestFor(PARENT);
    const added = JSON.parse(JSON.stringify(base)) as {
      entities: { name: string; fields: unknown[] }[];
      i18n: { translations: Record<string, Record<string, string>> };
    };
    added.entities
      .find((e) => e.name === "ServiceVisit")
      ?.fields.push({ name: "due_date", type: { kind: "date" } });
    const labelled = JSON.parse(JSON.stringify(added)) as typeof added;
    labelled.i18n.translations["ar"]!["entity.ServiceVisit.field.due_date"] = "تاريخ الاستحقاق";
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(added)),
      textTurn(JSON.stringify(labelled)),
    ]);
    const r = await designManifest({
      provider,
      description: "add a due date",
      tenantId: DESIGN_TENANT,
      parentPack: PARENT,
      revision: { previous: base, allowRemovals: false },
    });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(2);
    expect(requests[1]?.messages.at(-1)?.content).toContain("entity.ServiceVisit.field.due_date");
  });

  it("tells a revision that dropped a field to put it back, not to delete the label it left behind", async () => {
    const base = designExampleManifestFor(PARENT);
    const dropped = JSON.parse(JSON.stringify(base)) as {
      entities: { name: string; fields: { name: string }[] }[];
    };
    const visit = dropped.entities.find((e) => e.name === "ServiceVisit");
    if (visit === undefined) throw new Error("example lost ServiceVisit");
    // `title` carries no grant and no sort, so dropping it leaves a valid manifest whose only
    // trace is the label `entity.ServiceVisit.field.title`, now naming nothing.
    visit.fields = visit.fields.filter((f) => f.name !== "title");
    const views = (
      dropped as unknown as {
        views: Record<string, { columns: { field: string }[]; sort: { field: string }[] }>;
      }
    ).views;
    const list = views["service_visit.list"]!;
    list.columns = list.columns.filter((c) => c.field !== "title");
    list.sort = [{ field: "status", direction: "asc" } as never];
    const { provider } = scriptedProvider([textTurn(JSON.stringify(dropped))]);
    const r = await designManifest({
      provider,
      description: "anything",
      tenantId: DESIGN_TENANT,
      parentPack: PARENT,
      maxAttempts: 1,
      revision: { previous: base, allowRemovals: false },
    });
    expect(r.failure).toBe("revision_removed_content");
    expect(r.issues).toEqual(["revision removed field ServiceVisit.title"]);
  });

  it("holds a revision base to its Arabic tokens, not only its characters", async () => {
    // A 2,500-letter Arabic label on the example: under the character bound for 2,000 output tokens
    // (7,000 characters at 3.5 a token), and over the budget by the script-aware reading, which prices
    // Arabic at about two characters a token.
    const base = JSON.parse(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)) as {
      i18n: { translations: Record<string, Record<string, string>> };
    };
    base.i18n.translations["ar"]!["entity.Customer"] = "ع".repeat(2500);
    expect(JSON.stringify(base).length).toBeLessThan(7000);
    const { provider, requests } = scriptedProvider([textTurn(VALID_JSON)]);
    const r = await designManifest({
      provider,
      description: "anything",
      tenantId: DESIGN_TENANT,
      parentPack: null,
      maxTokens: 2000,
      revision: { previous: base as unknown as Record<string, unknown>, allowRemovals: false },
    });
    expect(r.failure).toBe("revision_base_too_large");
    expect(r.issues[0]).toContain("tokens of JSON");
    expect(requests).toHaveLength(0);
  });
});

// ADR-0621: the designer is taught the erasure declaration, shows it in the worked example, and sends
// a design back when an entity holding a person's data declares none.
describe("the erasure declaration in a design (ADR-0621)", () => {
  type Raw = Record<string, unknown> & {
    entities: Array<Record<string, unknown> & { name: string }>;
  };
  const raw = (): Raw => JSON.parse(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)) as Raw;

  it("teaches dataSubject, the three actions, the obligations and a reference clear", () => {
    const prompt = buildDesignSystemPrompt({ parentPack: null });
    expect(prompt).toContain('"dataSubject": true');
    expect(prompt).toContain('"erasure": { "action": "delete" | "anonymise" | "retain"');
    expect(prompt).toContain("medical_records_10y");
    expect(prompt).toContain('"erasure": "clear"');
  });

  it("declares an erasure on the worked example's person, which is valid and asks for nothing", () => {
    const parsed = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);
    expect(parsed.entities?.find((e) => e.name === "Customer")?.erasure?.action).toBe("anonymise");
    expect(tryValidateManifest(parsed).ok).toBe(true);
    expect(designErasureIssues(parsed)).toEqual([]);
  });

  it("names an entity holding a person's data that declares no erasure", () => {
    const m = raw();
    const customer = m.entities.find((e) => e.name === "Customer");
    if (customer === undefined) throw new Error("no Customer");
    delete customer["erasure"];
    const issues = designErasureIssues(ManifestSchema.parse(m));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("Customer holds a person's data");
  });

  it("retries a design that forgot the declaration, with the issue as feedback", async () => {
    const broken = raw();
    delete broken.entities.find((e) => e.name === "Customer")?.["erasure"];
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(broken)),
      textTurn(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.diagnosis[0]?.failure).toBe("cross_validation_failed");
    expect(requests[1]?.messages.at(-1)?.content ?? "").toContain('declares no "erasure"');
  });
});

// ADR-0656: the designer is taught a declared report's time field, and a design naming one its entity
// does not hold as a date is sent back with the issue.
describe("a report's time field in a design (ADR-0656)", () => {
  type Raw = Record<string, unknown> & {
    entities: Array<Record<string, unknown> & { name: string }>;
  };
  const raw = (): Raw => JSON.parse(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)) as Raw;
  const funnel = (timeField?: string) => ({
    kind: "funnel",
    entity: "ServiceVisit",
    steps: [
      { name: "Opened", filter: { field: "status", operator: "eq", value: "open" } },
      { name: "Closed", filter: { field: "status", operator: "eq", value: "closed" } },
    ],
    timeWindow: "P30D",
    ...(timeField !== undefined ? { timeField } : {}),
  });
  const withReports = (reports: Record<string, unknown>): Raw => ({ ...raw(), reports });

  it("teaches a funnel's timeField and that it must be the entity's own date", () => {
    const prompt = buildDesignSystemPrompt({ parentPack: null });
    expect(prompt).toContain('{ kind: "funnel"');
    expect(prompt).toContain("timeField?: field_name");
    expect(prompt).toContain(
      "a KPI or timeseries timeField) MUST name one of that entity's own date or datetime fields; a funnel without one counts by created_at",
    );
  });

  it("accepts a funnel on a date field, one on created_at from the auditable trait, and one with none", () => {
    const m = withReports({
      on_created: funnel("created_at"),
      by_default: funnel(),
    });
    const parsed = ManifestSchema.parse(m);
    expect(tryValidateManifest(parsed).ok).toBe(true);
    expect(designReportTimeFieldIssues(parsed)).toEqual([]);
  });

  it("names a time field that does not exist, is not a date, or is read through a reference", () => {
    const parsed = ManifestSchema.parse(
      withReports({
        missing: funnel("closed_on"),
        text: funnel("title"),
        hop: funnel("customer.created_at"),
        cohort: {
          kind: "cohort",
          entity: "ServiceVisit",
          cohortField: "status",
          retentionEvent: { field: "status", operator: "eq", value: "closed" },
        },
      }),
    );
    const issues = designReportTimeFieldIssues(parsed);
    expect(issues).toHaveLength(4);
    expect(issues[0]).toContain(
      'reports.missing.timeField: "closed_on" is not a field of ServiceVisit',
    );
    expect(issues[0]).toContain("created_at");
    expect(issues[1]).toContain("is a text field, not a date or datetime");
    expect(issues[2]).toContain("is read through a reference");
    expect(issues[3]).toContain("reports.cohort.cohortField");
  });

  it("retries a design whose funnel names a field that is not a date, with the issue as feedback", async () => {
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(withReports({ visits: funnel("title") }))),
      textTurn(JSON.stringify(withReports({ visits: funnel("created_at") }))),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.diagnosis[0]?.failure).toBe("cross_validation_failed");
    expect(requests[1]?.messages.at(-1)?.content ?? "").toContain(
      'reports.visits.timeField: "title"',
    );
  });
});

// ADR-0662: a funnel step comparing the lifecycle state with a state the lifecycle does not have
// counts nothing from there on; the designer sends the design back naming the states it has.
describe("a funnel step's lifecycle state in a design (ADR-0662)", () => {
  type Raw = Record<string, unknown>;
  const raw = (): Raw => JSON.parse(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)) as Raw;
  const funnel = (steps: readonly Record<string, unknown>[]) => ({
    kind: "funnel",
    entity: "ServiceVisit",
    steps,
    timeWindow: "P30D",
  });
  const step = (name: string, filter: Record<string, unknown>) => ({ name, filter });
  const withReports = (reports: Record<string, unknown>): Raw => ({ ...raw(), reports });

  it("accepts steps naming the lifecycle's own states, and steps over other fields", () => {
    const parsed = ManifestSchema.parse(
      withReports({
        visits: funnel([
          step("Opened", { field: "status", operator: "eq", value: "open" }),
          step("Working", { field: "status", operator: "in", values: ["in_progress", "closed"] }),
          step("Titled", { field: "title", operator: "eq", value: "anything" }),
          step("Any", { field: "status", operator: "is_not_null" }),
        ]),
      }),
    );
    expect(tryValidateManifest(parsed).ok).toBe(true);
    expect(designFunnelStepIssues(parsed)).toEqual([]);
  });

  it("names a step whose state the lifecycle does not have, by eq, in and neq", () => {
    const parsed = ManifestSchema.parse(
      withReports({
        visits: funnel([
          step("Opened", { field: "status", operator: "eq", value: "open" }),
          step("Done", { field: "status", operator: "eq", value: "completed" }),
          step("Later", { field: "status", operator: "in", values: ["closed", "archived"] }),
          step("Not", { field: "status", operator: "neq", value: "cancelled" }),
        ]),
      }),
    );
    const issues = designFunnelStepIssues(parsed);
    expect(issues).toHaveLength(3);
    expect(issues[2]).toContain('steps[3] ("Not"): ServiceVisit.status is never "cancelled"');
    expect(issues[0]).toContain('reports.visits.steps[1] ("Done"): ServiceVisit.status is never "completed"');
    expect(issues[0]).toContain("open, in_progress, closed");
    expect(issues[1]).toContain('steps[2] ("Later")');
    expect(issues[1]).toContain('"archived"');
  });

  it("leaves a funnel over an entity with no lifecycle in the design alone", () => {
    const m = withReports({
      visits: funnel([
        step("A", { field: "status", operator: "eq", value: "nowhere" }),
        step("B", { field: "status", operator: "eq", value: "either" }),
      ]),
    });
    delete (m as { workflows?: unknown }).workflows;
    expect(designFunnelStepIssues(ManifestSchema.parse(m))).toEqual([]);
  });

  it("retries a design whose funnel names a state the lifecycle lacks, with the issue as feedback", async () => {
    const bad = [
      step("Opened", { field: "status", operator: "eq", value: "open" }),
      step("Done", { field: "status", operator: "eq", value: "done" }),
    ];
    const good = [
      step("Opened", { field: "status", operator: "eq", value: "open" }),
      step("Closed", { field: "status", operator: "eq", value: "closed" }),
    ];
    const { provider, requests } = scriptedProvider([
      textTurn(JSON.stringify(withReports({ visits: funnel(bad) }))),
      textTurn(JSON.stringify(withReports({ visits: funnel(good) }))),
    ]);
    const result = await designManifest({
      tenantId: DESIGN_TENANT,
      provider,
      parentPack: null,
      description: "desc",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.diagnosis[0]?.failure).toBe("cross_validation_failed");
    expect(requests[1]?.messages.at(-1)?.content ?? "").toContain(
      'ServiceVisit.status is never "done"',
    );
  });
});
