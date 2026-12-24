import { execFileSync } from "node:child_process";
import { inflateRawSync } from "node:zlib";

/**
 * No tracked file carries a secret-shaped value, or says why it does.
 *
 * A real API key and a database password reached `deploy/.env.example` on another branch, and nothing
 * in the repository could have refused them: the CI workflow and the pre-commit hook run the workspace
 * rules and the suite, and none of those reads a file for what it *contains* as opposed to what it
 * *declares*. This rule is that reader, and it runs in both places for free, because the hook and the
 * CI step that gate a commit are both `pnpm --filter @crossengin/testing test`.
 *
 * What it prevents is the **next** commit. A credential already in history stays recoverable from
 * every clone until it is rotated, and rotating it is the remedy; rewriting history is a separate
 * decision and this rule makes neither.
 *
 * **Tracked means the index, path and content both.** A file staged for the first time is in scope
 * at pre-commit — `git add -f deploy/.env` is refused like any other — and what is read is the staged
 * blob, not the working copy, because the blob is what the commit publishes. A file nobody has staged
 * is deliberately out of scope: it is not about to be published, and `.gitignore` already excludes
 * `.env`.
 *
 * Two families of finding. A **pattern** is a value whose own shape says it is a credential, wherever
 * it appears. An **assignment** is a secret-named variable given a literal value in a file whose job
 * is to hold such values — an env file, where the only safe values are empty, an interpolation, or a
 * placeholder carrying `SECRET_PLACEHOLDER_PREFIX`; and a YAML file, where the only safe value is an
 * interpolation. The prefix is read from `@crossengin/crypto`'s source **as text**, not imported, for
 * `pg-column-coverage.ts`' reason: this package imports no workspace package, so the rule stays green
 * or red with no build in between — and the same prefix is what `refuseWeakSecret` refuses at boot,
 * so the scanner and the binary cannot disagree about what a placeholder is.
 *
 * No finding carries a value, and nothing here prints one: a finding is a path, a line, a kind and a
 * length, because a scanner that echoes the secret into a CI log publishes it a second time.
 */

export const SECRET_PATTERN_KINDS = [
  "anthropic_api_key",
  "openai_api_key",
  "aws_access_key_id",
  "pem_private_key",
  "slack_token",
  "github_token",
  "stripe_live_key",
  "stripe_webhook_secret",
  "aws_secret_access_key",
] as const;
export type SecretPatternKind = (typeof SECRET_PATTERN_KINDS)[number];

export const SECRET_ASSIGNMENT_KINDS = [
  "secret_env_assignment",
  "secret_yaml_literal",
  "secret_dockerfile_assignment",
] as const;
export type SecretAssignmentKind = (typeof SECRET_ASSIGNMENT_KINDS)[number];

export type SecretFindingKind = SecretPatternKind | SecretAssignmentKind;

/**
 * One pattern per kind, total over the enum. Lengths are the provider's real token lengths with
 * margin, so an identifier that merely begins `sk-` is not a key; `requires` is a second test for the
 * kinds whose shape is common outside a credential (`sk-` begins kebab-case names; a 40-character
 * run follows a secret-access-key name in fixtures), since a generated key is mixed-case with digits
 * and a name is not.
 *
 * **`requires` tests the key's body — the pattern's first capture group — and never the whole
 * match** (ADR-0484). It used to test `match[0]`, which for `openai_api_key` always begins `sk-`, so
 * its lower-case requirement was satisfied by the prefix and a body of upper-case letters and digits
 * passed all three tests. A pattern carrying `requires` must therefore capture the body;
 * `requiresSubject` is the one place that says which text is tested.
 *
 * `aws_secret_access_key` is a **context** pattern: an AWS secret has no prefix of its own, so it is
 * recognised only beside the name AWS gives it, assigned with `=` or `:`. A secret assigned to any
 * other name, and a PEM body split across string concatenation, stay out of reach of a pattern.
 */
export const SECRET_PATTERNS: Readonly<
  Record<SecretPatternKind, { readonly pattern: RegExp; readonly requires?: RegExp[] }>
> = {
  anthropic_api_key: { pattern: /sk-ant-[A-Za-z0-9_-]{32,}/g },
  openai_api_key: {
    pattern: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?([A-Za-z0-9_-]{32,})/g,
    requires: [/[0-9]/, /[A-Z]/, /[a-z]/],
  },
  aws_access_key_id: { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  // The header alone is code — three files name it, to recognise a PEM or to build a fixture at run time — so a finding needs a
  // body behind it, across a real newline or the `\n` escape a key takes inside a string.
  pem_private_key: {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:\\n|\s)*[A-Za-z0-9+/=]{64,}/g,
  },
  slack_token: { pattern: /\bxox[abposr]-[0-9]+-[0-9A-Za-z-]{10,}/g },
  github_token: { pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/g },
  stripe_live_key: { pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}/g },
  stripe_webhook_secret: { pattern: /\bwhsec_[A-Za-z0-9]{24,}/g },
  aws_secret_access_key: {
    pattern:
      /(?<![A-Za-z0-9])aws_?secret_?access_?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi,
    requires: [/[0-9]/, /[A-Z]/, /[a-z]/],
  },
};

/** The text a pattern's `requires` is tested on: its first capture group, the key's body. */
export function requiresSubject(match: RegExpMatchArray): string {
  return match[1] ?? match[0];
}

/** A variable name that holds a credential. `_ID`/`_SID`/`_URL` name an identifier or an endpoint. */
const SECRET_NAME = /SECRET|PASSWORD|PASSWD|TOKEN|PEPPER|PRIVATE|CREDENTIAL|KEY/;
const NOT_SECRET_SUFFIX = /(?:_ID|_SID|_URL)$/;
const SECRET_NAME_TOKENS: ReadonlySet<string> = new Set([
  "SECRET",
  "SECRETS",
  "PASSWORD",
  "PASSWD",
  "PWD",
  "TOKEN",
  "TOKENS",
  "PEPPER",
  "PRIVATE",
  "CREDENTIAL",
  "CREDENTIALS",
  "KEY",
  "APIKEY",
]);

/**
 * An upper-case env name is matched on substring, since `DBPASSWORD` is a plausible spelling. A name
 * carrying a lower-case letter (`db_password`, a YAML `apiKey`) is matched on whole tokens instead,
 * because a lockfile's `keyv:` or a `monkey_count` is not a credential and a substring would say so.
 */
export function isSecretName(name: string): boolean {
  if (name === name.toUpperCase()) return SECRET_NAME.test(name) && !NOT_SECRET_SUFFIX.test(name);
  const tokens = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .split(/[_-]+/);
  if (NOT_SECRET_SUFFIX.test(`_${tokens[tokens.length - 1] ?? ""}`)) return false;
  return tokens.some((t) => SECRET_NAME_TOKENS.has(t));
}

/**
 * `.env`, `.env.example`, `.env.local`, `.env-prod`, `.envrc`, `staging.env`, `prod.env.bak` — any
 * basename in which `.env` (or `.envrc`) ends the name or is followed by `.`, `-` or `_`. `env.ts`
 * and `credential-auth-env.ts` are not env files.
 */
export function isEnvFile(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return /\.env(?:rc)?(?:$|[.\-_])/.test(base);
}

/**
 * A value that names where the secret comes from rather than being one: a single `${NAME}` whose
 * default, if it declares one, is itself acceptable — `${X:-}` passes and `${X:-<literal>}` does not,
 * since compose substitutes that literal whenever the variable is unset — or a GitHub Actions
 * `${{ … }}` expression. A `?` form carries an error message, which is never substituted.
 */
function isReference(value: string, accepts: (v: string) => boolean): boolean {
  if (/^\$\{\{[^}]*\}\}$/.test(value)) return true;
  const m = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::?([-=?+])(.*))?\}$/.exec(value);
  if (m === null) return false;
  if (m[1] === undefined || m[1] === "?") return true;
  const fallback = m[2] ?? "";
  return fallback === "" || accepts(fallback);
}

export function isYamlFile(path: string): boolean {
  return /\.ya?ml$/.test(path);
}

/** `Dockerfile`, `Dockerfile.prod`, `api.Dockerfile`, `Containerfile` — by basename. */
export function isDockerfile(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return (
    /^(?:Dockerfile|Containerfile)(?:\..+)?$/.test(base) ||
    /\.(?:dockerfile|containerfile)$/i.test(base)
  );
}

/**
 * The whole value a placeholder may be: the prefix, then upper-case letters, digits and `_`, and
 * nothing after — the shape every placeholder in `deploy/.env.example` is written in. A value that
 * merely *begins* with the prefix is not a placeholder (ADR-0484).
 */
export function placeholderPattern(prefix: string): RegExp {
  return new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[A-Z0-9_]+$`);
}

type AssignmentFamily = "env" | "yaml" | "dockerfile";

/** A total map, so a fourth file family is a compile error until it names its finding kind. */
const ASSIGNMENT_KIND_OF_FAMILY: Readonly<Record<AssignmentFamily, SecretAssignmentKind>> = {
  env: "secret_env_assignment",
  yaml: "secret_yaml_literal",
  dockerfile: "secret_dockerfile_assignment",
};

interface AssignmentCandidate {
  readonly line: number;
  readonly variable: string;
  readonly raw: string;
}

/**
 * Every `NAME=value` a file assigns, in the grammar of its family.
 *
 * A Dockerfile assigns through `ENV` and `ARG`, with the env file's own `NAME=value` grammar —
 * several pairs on one `ENV`, quoted values, `\` continuing a line — plus the legacy one-pair
 * `ENV NAME value` form. A commented instruction counts, as a commented env line does, but only in
 * the `NAME=value` form: prose in a comment that happens to begin `# ENV` is not an assignment.
 * JSON and TypeScript are deliberately not read for assignments: a key named like a secret there is
 * usually a schema or a test fixture, and only the patterns apply (ADR-0420).
 */
function assignmentsIn(text: string, family: AssignmentFamily): readonly AssignmentCandidate[] {
  const out: AssignmentCandidate[] = [];
  if (family !== "dockerfile") {
    text.split("\n").forEach((line, i) => {
      // Commented-out lines count in an env file: a value is published whether or not it is live.
      const a =
        family === "env"
          ? /^\s*#*\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line)
          : (/^\s*-?\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line) ??
            /^\s*-\s*([A-Za-z][A-Za-z0-9_]*)=(.*)$/.exec(line));
      if (a !== null) out.push({ line: i + 1, variable: a[1] ?? "", raw: a[2] ?? "" });
    });
    return out;
  }
  const physical = text.split("\n");
  for (let i = 0; i < physical.length; i += 1) {
    const start = i;
    let logical = physical[i] ?? "";
    while (/\\\s*$/.test(logical) && i + 1 < physical.length) {
      i += 1;
      logical = `${logical.replace(/\\\s*$/, " ")}${physical[i] ?? ""}`;
    }
    const m = /^\s*(#\s*)?(ENV|ARG)\s+(.*)$/i.exec(logical);
    if (m === null) continue;
    const commented = m[1] !== undefined;
    const rest = (m[3] ?? "").trim();
    const pairs = [...rest.matchAll(/([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\]|\\.)*"|'[^']*'|\S*)/g)];
    if (pairs.length > 0) {
      for (const p of pairs) out.push({ line: start + 1, variable: p[1] ?? "", raw: p[2] ?? "" });
      continue;
    }
    if (commented || (m[2] ?? "").toUpperCase() !== "ENV") continue;
    const legacy = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/.exec(rest);
    if (legacy !== null)
      out.push({ line: start + 1, variable: legacy[1] ?? "", raw: legacy[2] ?? "" });
  }
  return out;
}

export interface TrackedFile {
  readonly path: string;
  readonly text: string;
}

export interface SecretFinding {
  readonly path: string;
  readonly line: number;
  readonly kind: SecretFindingKind;
  /** The variable an assignment finding is about; `null` for a pattern finding. */
  readonly variable: string | null;
  /** How long the value is — enough to tell a key from a stub, and nothing a reader could use. */
  readonly length: number;
}

/**
 * A placeholder an env file may carry that does not use `SECRET_PLACEHOLDER_PREFIX`, matched on the
 * **exact** value, so replacing it with a real one is a finding rather than a pass.
 */
export interface DeclaredPlaceholder {
  readonly path: string;
  readonly variable: string;
  readonly value: string;
  readonly reason: string;
}

export const DECLARED_PLACEHOLDERS: readonly DeclaredPlaceholder[] = [
  {
    path: "deploy/.env.example",
    variable: "POSTGRES_PASSWORD",
    value: "change-me-to-a-long-random-string",
    reason:
      "Postgres reads this variable directly and `refuseWeakSecret` never sees it, so it has no reason " +
      "to carry the prefix the binary refuses on; the file's own comment tells an operator to replace it " +
      "with `openssl rand -hex 24`. The exact value is what is declared, so a real password here is a finding.",
  },
  {
    path: "deploy/.env.example",
    variable: "OPERATE_ADMIN_API_KEY",
    value: "REPLACE_WITH_STRONG_TOKEN:platform_admin:00000000-0000-4000-8000-000000000000",
    reason:
      "The value is an api-key spec, `<token>:<role>:<tenant>`, so only its first field is the placeholder and " +
      "the role and the nil-UUID tenant after it are lower-case by necessity. A placeholder is the whole value " +
      "in the prefixed shape (ADR-0484), so this one is declared by its exact text instead: a real token in the " +
      "first field changes the value and is a finding.",
  },
];

/**
 * A tracked file allowed to carry `count` matches of one pattern, with why they are not secrets.
 * `count` is exact, so a real key added beside a declared fake is still a finding.
 */
export interface SecretExemption {
  readonly path: string;
  readonly kind: SecretPatternKind;
  readonly count: number;
  readonly reason: string;
}

export const SECRET_SCAN_EXEMPTIONS: readonly SecretExemption[] = [
  {
    path: "packages/notification-providers/src/email-ses.test.ts",
    kind: "aws_access_key_id",
    count: 1,
    reason:
      "AWS's own published example credential pair — the access key id ends `EXAMPLE` and the secret ends " +
      "`EXAMPLEKEY` — used so the SigV4 signer is exercised with the values AWS documents, which no AWS " +
      "account can hold.",
  },
  {
    path: "packages/crypto/src/aws-sigv4.test.ts",
    kind: "aws_access_key_id",
    count: 3,
    reason:
      "The same AWS-published example pair, where the SigV4 signer now lives (ADR-0487): the worked " +
      "examples' expected signatures are computed by AWS over exactly that key id, so a known-answer " +
      "test cannot use any other. It ends `EXAMPLE`, which no AWS account can hold.",
  },
];

/** Reads `SECRET_PLACEHOLDER_PREFIX` out of the crypto package's source; throws rather than guessing. */
export function readSecretPlaceholderPrefix(cryptoSource: string): string {
  const m = /export const SECRET_PLACEHOLDER_PREFIX = "([^"]+)";/.exec(cryptoSource);
  if (m?.[1] === undefined) {
    throw new Error(
      "SECRET_PLACEHOLDER_PREFIX is no longer declared as a string literal in packages/crypto/src/key-derivation.ts; " +
        "the secret scanner cannot tell a placeholder from a value without it",
    );
  }
  return m[1];
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) {
    return v.slice(1, -1);
  }
  return v;
}

export interface SecretScanOptions {
  readonly placeholderPrefix: string;
  readonly placeholders?: readonly DeclaredPlaceholder[];
}

export interface SecretScan {
  readonly findings: readonly SecretFinding[];
  /** Secret-named assignments examined in env and YAML files, accepted or not — the floor's input. */
  readonly assignmentsExamined: number;
  /** Of those, how many carried a non-empty value the rule accepted as a placeholder or reference. */
  readonly placeholdersAccepted: number;
  /** Declared placeholders that were matched; the rest are overtaken. */
  readonly placeholdersMatched: readonly DeclaredPlaceholder[];
}

export function scanForSecretValues(
  files: readonly TrackedFile[],
  options: SecretScanOptions,
): SecretScan {
  const placeholders = options.placeholders ?? DECLARED_PLACEHOLDERS;
  const findings: SecretFinding[] = [];
  const matched = new Set<DeclaredPlaceholder>();
  let assignmentsExamined = 0;
  let placeholdersAccepted = 0;
  const placeholderShape = placeholderPattern(options.placeholderPrefix);

  for (const file of files) {
    for (const kind of SECRET_PATTERN_KINDS) {
      const { pattern, requires } = SECRET_PATTERNS[kind];
      for (const m of file.text.matchAll(pattern)) {
        if (requires !== undefined && !requires.every((r) => r.test(requiresSubject(m)))) continue;
        findings.push({
          path: file.path,
          line: lineOf(file.text, m.index ?? 0),
          kind,
          variable: null,
          length: m[0].length,
        });
      }
    }

    const env = isEnvFile(file.path);
    const yaml = isYamlFile(file.path);
    const docker = isDockerfile(file.path);
    if (!env && !yaml && !docker) continue;
    const family: AssignmentFamily = env ? "env" : docker ? "dockerfile" : "yaml";

    for (const { line, variable, raw } of assignmentsIn(file.text, family)) {
      if (!isSecretName(variable)) continue;
      assignmentsExamined += 1;
      const value = family === "dockerfile" ? unquote(raw) : unquote(raw.replace(/\s+#.*$/, ""));
      if (value === "") continue;
      // A placeholder is the prefix followed by the shape the repo writes placeholders in and nothing
      // else (ADR-0484): `startsWith` admitted a real secret pasted after the prefix.
      const isPrefixed = (v: string): boolean => family !== "yaml" && placeholderShape.test(v);
      const accepts = (v: string): boolean =>
        isPrefixed(v) ||
        isReference(v, accepts) ||
        (family === "dockerfile" && /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(v));
      if (accepts(value)) {
        placeholdersAccepted += 1;
        continue;
      }
      const declared = placeholders.find(
        (p) => p.path === file.path && p.variable === variable && p.value === value,
      );
      if (family !== "yaml" && declared !== undefined) {
        matched.add(declared);
        placeholdersAccepted += 1;
        continue;
      }
      findings.push({
        path: file.path,
        line,
        kind: ASSIGNMENT_KIND_OF_FAMILY[family],
        variable,
        length: value.length,
      });
    }
  }

  return {
    findings,
    assignmentsExamined,
    placeholdersAccepted,
    placeholdersMatched: placeholders.filter((p) => matched.has(p)),
  };
}

export const SECRET_VIOLATION_KINDS = [
  "secret_value",
  "exemption_count_changed",
  "exemption_overtaken",
  "placeholder_overtaken",
] as const;
export type SecretViolationKind = (typeof SECRET_VIOLATION_KINDS)[number];

export interface SecretViolation {
  readonly kind: SecretViolationKind;
  readonly path: string;
  readonly detail: string;
}

/**
 * Compares the scan against the declarations in both directions. A finding no exemption covers is a
 * secret; an exemption whose file no longer carries its matches, or carries a different number, is
 * stale — and stale in the dangerous direction too, since a declaration nobody needs is a hole
 * waiting for a real key in that file.
 */
export function auditSecretValues(
  scan: SecretScan,
  exemptions: readonly SecretExemption[] = SECRET_SCAN_EXEMPTIONS,
  placeholders: readonly DeclaredPlaceholder[] = DECLARED_PLACEHOLDERS,
): readonly SecretViolation[] {
  const violations: SecretViolation[] = [];
  const counts = new Map<string, number>();
  const keyOf = (path: string, kind: string): string => `${path}\u0000${kind}`;
  for (const f of scan.findings)
    counts.set(keyOf(f.path, f.kind), (counts.get(keyOf(f.path, f.kind)) ?? 0) + 1);

  const declared = new Map(exemptions.map((e) => [keyOf(e.path, e.kind), e]));
  for (const f of scan.findings) {
    if (declared.has(keyOf(f.path, f.kind))) continue;
    violations.push({
      kind: "secret_value",
      path: f.path,
      detail:
        `${f.path}:${f.line} carries a ${f.kind}` +
        (f.variable === null ? "" : ` (${f.variable})`) +
        ` of length ${f.length}. Remove it and rotate the credential: once committed it is published. ` +
        `If it is a deliberate fake, declare it in SECRET_SCAN_EXEMPTIONS with its reason`,
    });
  }

  for (const e of exemptions) {
    const found = counts.get(keyOf(e.path, e.kind)) ?? 0;
    if (found === 0) {
      violations.push({
        kind: "exemption_overtaken",
        path: e.path,
        detail: `${e.path} is declared to carry ${e.count} ${e.kind} and carries none; remove the exemption`,
      });
    } else if (found !== e.count) {
      violations.push({
        kind: "exemption_count_changed",
        path: e.path,
        detail:
          `${e.path} is declared to carry ${e.count} ${e.kind} and carries ${found}; ` +
          `a new match beside a declared fake is not covered by its declaration`,
      });
    }
  }

  const matched = new Set(scan.placeholdersMatched);
  for (const p of placeholders) {
    if (matched.has(p)) continue;
    violations.push({
      kind: "placeholder_overtaken",
      path: p.path,
      detail:
        `${p.path} no longer assigns ${p.variable} its declared placeholder; ` +
        `if the placeholder changed, update DECLARED_PLACEHOLDERS, and if a real value replaced it, rotate it`,
    });
  }
  return violations;
}

export function formatSecretViolations(violations: readonly SecretViolation[]): string {
  return violations.map((v) => `[${v.kind}] ${v.detail}`).join("\n");
}

export interface TrackedTextFiles {
  readonly files: readonly TrackedFile[];
  /** Index entries holding a NUL byte, which no pattern reads — named, so they are not dropped silently. */
  readonly binary: readonly string[];
}

/** The largest ZIP entry read for scanning; a larger one leaves the archive unread, and so named. */
const ZIP_SCAN_ENTRY_BYTES = 32 * 1024 * 1024;

/**
 * The text entries of a ZIP archive (an `.xlsx` workbook is one, ADR-0585), so a credential written
 * into a spreadsheet cell is read like one in any other file: each entry is scanned under the path
 * `<archive>!/<entry>`. Only what this answers for **every** entry counts as read — a stored or
 * deflate entry under the size cap whose bytes hold no NUL — and anything else (another method,
 * encryption, ZIP64, a binary entry such as an embedded image) answers `null`, which leaves the whole
 * archive in the unread list rather than half-scanned. This is a reader for scanning and not for
 * extraction, so it is deliberately narrower than `@crossengin/migration`'s `zip.ts`, which this
 * package cannot import (that package devDepends on this one).
 */
export function zipTextEntries(
  bytes: Buffer,
): readonly { readonly name: string; readonly text: string }[] | null {
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) return null;
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
    if (bytes.readUInt32LE(at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = bytes.readUInt16LE(eocd + 10);
  let at = bytes.readUInt32LE(eocd + 16);
  const out: { name: string; text: string }[] = [];
  for (let n = 0; n < count; n++) {
    if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== 0x02014b50) return null;
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at = next;
    if (name.endsWith("/")) continue;
    if ((flags & 0x41) !== 0 || (method !== 0 && method !== 8) || size > ZIP_SCAN_ENTRY_BYTES)
      return null;
    if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) return null;
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = bytes.subarray(start, start + compressed);
    let raw: Buffer;
    try {
      raw = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, size) });
    } catch {
      return null;
    }
    if (raw.includes(0)) return null;
    out.push({ name, text: raw.toString("utf8") });
  }
  return out;
}

/** One index entry, from `git ls-files --stage`: `<mode> <object> <stage>\t<path>`. */
export interface IndexEntry {
  readonly mode: string;
  readonly object: string;
  readonly stage: string;
  readonly path: string;
}

export function parseIndexListing(listing: string): readonly IndexEntry[] {
  const byPath = new Map<string, IndexEntry>();
  // A conflicted path is listed once per stage; one is read, preferring the merged stage, then ours.
  const rank = (stage: string): number => ["0", "2", "3", "1"].indexOf(stage);
  for (const record of listing.split("\0")) {
    const m = /^(\d+) ([0-9a-f]+) (\d)\t(.+)$/s.exec(record);
    if (m === null) continue;
    const entry: IndexEntry = {
      mode: m[1] ?? "",
      object: m[2] ?? "",
      stage: m[3] ?? "",
      path: m[4] ?? "",
    };
    // A gitlink names a commit in another repository, not content of this one.
    if (entry.mode === "160000") continue;
    const held = byPath.get(entry.path);
    if (held === undefined || rank(entry.stage) < rank(held.stage)) byPath.set(entry.path, entry);
  }
  return [...byPath.values()];
}

/**
 * Splits `git cat-file --batch` output into one buffer per requested object, in request order.
 * Throws on an object git reports missing: an index entry whose content cannot be read is not clean.
 */
export function splitCatFileBatch(output: Buffer, expected: number): readonly Buffer[] {
  const blobs: Buffer[] = [];
  let at = 0;
  while (at < output.length) {
    const eol = output.indexOf(10, at);
    if (eol < 0) throw new Error("git cat-file --batch output ended inside a header");
    const header = output.subarray(at, eol).toString("utf8");
    const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(header);
    if (m === null) throw new Error(`git cat-file --batch could not read an object: ${header}`);
    const size = Number(m[3]);
    blobs.push(output.subarray(eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  if (blobs.length !== expected) {
    throw new Error(
      `git cat-file --batch answered ${blobs.length} objects for ${expected} requested`,
    );
  }
  return blobs;
}

/**
 * Every path the index holds, with the content **the index** holds — which is what a commit will
 * publish. Reading the working tree instead would pass a key that was staged and then deleted from
 * the file without re-staging, which is exactly an accident's shape. The other workspace rules read
 * the working tree (the hook says so); this one does not need to, because a blob costs one batched
 * `git cat-file` and not a temporary worktree. Throws when git cannot answer.
 */
export function readTrackedTextFiles(repoRoot: string): TrackedTextFiles {
  const run = (args: string[], input?: string): Buffer =>
    execFileSync("git", args, { cwd: repoRoot, maxBuffer: 512 * 1024 * 1024, input });
  const entries = parseIndexListing(run(["ls-files", "-z", "--stage"]).toString("utf8"));
  const blobs = splitCatFileBatch(
    run(["cat-file", "--batch"], entries.map((e) => `${e.object}\n`).join("")),
    entries.length,
  );
  const files: TrackedFile[] = [];
  const binary: string[] = [];
  entries.forEach((entry, i) => {
    const bytes = blobs[i] ?? Buffer.alloc(0);
    if (bytes.includes(0)) {
      const entries = zipTextEntries(bytes);
      if (entries === null) {
        binary.push(entry.path);
        return;
      }
      for (const e of entries) files.push({ path: `${entry.path}!/${e.name}`, text: e.text });
      return;
    }
    files.push({ path: entry.path, text: bytes.toString("utf8") });
  });
  return { files, binary };
}
