export const SUBCOMMANDS = [
  "init",
  "validate",
  "diff",
  "patch",
  "hash",
  "apply",
  "chat",
  "license",
  "pack",
  "version",
  "help",
] as const;
export type Subcommand = (typeof SUBCOMMANDS)[number];

export const OUTPUT_FORMATS = ["human", "json"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export interface ParsedCommand {
  readonly subcommand: Subcommand;
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
  /**
   * Every flag name that appeared more than once. `flags` keeps the last value, which is the
   * parser's long-standing behaviour and what most commands want, so a repeat is recorded rather
   * than refused here: a command for which "which of two values applies" is consequential — `apply`,
   * whose effect is DDL against a live database — refuses on it, where silently taking the later
   * value would make the outcome depend on argv order nobody reads.
   */
  readonly repeatedFlags: ReadonlySet<string>;
  readonly format: OutputFormat;
}

export interface ParseError {
  readonly kind: "parse_error";
  readonly message: string;
}

export type ParseResult =
  | { readonly ok: true; readonly command: ParsedCommand }
  | { readonly ok: false; readonly error: ParseError };

/** The flags that configure chat's file tools, and so mean nothing to any other subcommand. */
export const CHAT_ONLY_FILE_FLAGS = ["file-root", "allow-file-read", "allow-file-write"] as const;

export function parseArgs(argv: readonly string[]): ParseResult {
  const args = argv.slice(2);
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const repeatedFlags = new Set<string>();
  const setFlag = (name: string, value: string | true): void => {
    if (flags.has(name)) repeatedFlags.add(name);
    flags.set(name, value);
  };

  let subcommandRaw: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        setFlag(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          setFlag(arg.slice(2), next);
          i += 1;
        } else {
          setFlag(arg.slice(2), true);
        }
      }
      continue;
    }
    if (subcommandRaw === null) {
      subcommandRaw = arg;
    } else {
      positional.push(arg);
    }
  }

  if (subcommandRaw === null) {
    return {
      ok: true,
      command: { subcommand: "help", positional, flags, repeatedFlags, format: "human" },
    };
  }
  if (!isSubcommand(subcommandRaw)) {
    return {
      ok: false,
      error: { kind: "parse_error", message: `unknown subcommand: ${subcommandRaw}` },
    };
  }
  // The file-tool flags belong to `chat` alone, the one subcommand with file tools (ADR-0436). There a
  // `--file-root` with no file tool enabled is already refused; on any other subcommand it was
  // ignored in silence, so `crossengin validate --file-root /` read, in the invocation, as a
  // confinement in force when nothing was confined (ADR-0586).
  if (subcommandRaw !== "chat") {
    const misplaced = CHAT_ONLY_FILE_FLAGS.filter((f) => flags.has(f));
    if (misplaced.length > 0) {
      return {
        ok: false,
        error: {
          kind: "parse_error",
          message: `${misplaced.map((f) => `--${f}`).join(", ")} ${misplaced.length === 1 ? "applies" : "apply"} only to chat, which has file tools; ${subcommandRaw} has none, so drop ${misplaced.length === 1 ? "it" : "them"}`,
        },
      };
    }
  }
  const formatRaw = flags.get("format");
  let format: OutputFormat = "human";
  if (typeof formatRaw === "string") {
    if (formatRaw !== "human" && formatRaw !== "json") {
      return {
        ok: false,
        error: { kind: "parse_error", message: `unknown output format: ${formatRaw}` },
      };
    }
    format = formatRaw;
  }
  return {
    ok: true,
    command: { subcommand: subcommandRaw, positional, flags, repeatedFlags, format },
  };
}

export function isSubcommand(value: unknown): value is Subcommand {
  return typeof value === "string" && (SUBCOMMANDS as readonly string[]).includes(value);
}

export function getStringFlag(command: ParsedCommand, name: string): string | null {
  const value = command.flags.get(name);
  if (typeof value === "string") return value;
  return null;
}

export function getBooleanFlag(command: ParsedCommand, name: string): boolean {
  const value = command.flags.get(name);
  return value === true || value === "true" || value === "1";
}

export function helpText(): string {
  return [
    "Usage: crossengin <command> [options]",
    "",
    "Commands:",
    "  init <output>           Scaffold a new manifest file",
    "  validate <path>         Validate a manifest against the kernel schema",
    "  diff <old> <new>        Compare two manifests, one line per changed section",
    "  patch <base> <patch>    Apply a manifest patch (writes new manifest)",
    "  hash <path>             Print the deterministic manifest hash",
    "  apply [--dry-run|--plan] Reconcile the meta-schema with the configured Postgres (apply --help)",
    "  chat                    Interactive AI Architect session (Claude-backed)",
    "  license <action>        Offline license tooling: keygen | mint | inspect",
    "  pack <action>           Pack publisher tooling: keygen | sign (signs a release envelope) | verify",
    "  version                 Print the CLI version + workspace info",
    "  help                    Show this help text",
    "",
    "Flags:",
    "  --format human|json     Output format (default: human)",
    "  --force                 With init / patch, overwrite an existing file",
    "  --output <path>         With patch, write the result to a different path",
    "  --dry-run               With apply, emit the full bootstrap SQL without executing",
    "  --plan                  With apply, introspect and print the reconciliation plan",
    "                          (including differences it will not close) without executing",
    "  --confirm               Required when PGDATABASE looks like production",
    "  --allow-loosening       With apply: also DROP foreign keys the catalog no longer declares",
    "  license mint flags:     --tenant --status --plan --expires --issued",
    "                          --private-key --public-key --max-records-per-entity --features",
    "  license inspect:        crossengin license inspect <token> --public-key <b64>",
    "  pack sign:               crossengin pack sign <manifest.json> --version <semver>",
    "                          (--bundle <file> | --bundle-sha256 <hex>) [--signed-at <iso>]",
    "                          the seed comes from PACK_SIGNING_KEY only; a key flag is refused",
    "  pack verify:             crossengin pack verify <manifest.json> --release <sign-output.json>",
    "                          --publisher-key <namespace>:<authorKind>:<public key> [--bundle <file>]",
    "                          exit 0 verified, 1 naming the refusal, 2 usage",
    "  --prompt <text>         With chat, run a one-shot turn and exit",
    "  --model <id>            With chat, pick a Claude model (default: claude-sonnet-4-6)",
    "  --provider <name>       With chat: auto (default) | anthropic | openai | local. auto routes Anthropic->OpenAI when both keys are set",
    "  --openai-model <id>     With chat, the OpenAI fallback/primary model (default: gpt-4o)",
    "  --openai-base-url <url> With chat, point the OpenAI provider at a compatible host, no /v1 (also OPENAI_BASE_URL; default: https://api.openai.com)",
    "  --local-model <id>      With --provider local, the model name (default: llama3.1)",
    "  --local-url <url>       With --provider local, the OpenAI-compatible base URL (default: http://localhost:11434/v1)",
    "  --max-tokens <n>        With chat, cap response tokens (default: 4096)",
    "  --system <text>         With chat, override the system prompt",
    "  --system-file <path>    With chat, load the system prompt from a file",
    "  --tenant-id <uuid>      With chat, set the tenant id (default: nil-uuid)",
    "  --session-id <id>       With chat, set the session id (default: cli-<ts>)",
    "  --no-tools              With chat, disable manifest tools (text-only mode)",
    "  --allow-file-read       With chat, expose read_file (json/yaml/yml/txt/md under --file-root; contents go to the model)",
    "  --allow-file-write      With chat, expose propose_manifest_edit (.json under --file-root; y/N on a diff)",
    "  --file-root <dir>       With chat, the only directory the file tools reach (default: cwd; not /)",
    "  --auto-approve-writes   With chat, skip the y/N prompt for write tools",
    "  --max-tool-iterations N With chat, cap tool-dispatch loops per turn (default: 5)",
    "  --persist               With chat, log session/messages/tools/proposals to Postgres",
    "  --cost-store            With chat, persist per-tenant monthly Architect spend to Postgres",
    "",
    "Environment (for apply / chat --persist):",
    "  PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE, PGSSLMODE, PGAPPNAME",
    "",
    "Environment (for pack sign):",
    "  PACK_SIGNING_KEY        Required — the publisher's Ed25519 seed (32 bytes, base64).",
    "",
    "Environment (for chat):",
    "  ANTHROPIC_API_KEY       Required — your Anthropic API key.",
    "",
  ].join("\n");
}
