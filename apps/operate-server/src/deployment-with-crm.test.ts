import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The fence over `deploy/with-crm/` (ADR-0614): the ERP and the pharma CRM on one VM, one Postgres,
 * one Caddy.
 *
 * Read from disk as text, for `deployment-defaults.test.ts`'s reason: a compose file is not
 * typechecked, not linted and imported by nothing, so a deleted line there is invisible to every
 * workspace rule. The CRM's own repository is not available to this test, so what it can check is
 * what this repository says about the CRM: the services, their order, the database role each
 * connects as, that nothing secret is on a command line, and that every variable the overlay reads
 * is documented in its `.env.example`.
 */
const here = dirname(fileURLToPath(import.meta.url));
const DEPLOY = resolve(here, "../../../deploy");
const read = (rel: string): string => {
  const src = readFileSync(resolve(DEPLOY, rel), "utf8");
  expect(src.length, `deploy/${rel} is empty`).toBeGreaterThan(200);
  return src;
};

const OVERLAY = read("with-crm/docker-compose.crm.yml");
const OVERLAY_ENV = read("with-crm/.env.example");
const OVERLAY_CADDY = read("with-crm/Caddyfile");
const WRAPPER = read("with-crm/compose");
const BASE = read("docker-compose.yml");
const BASE_ENV = read(".env.example");
const BASE_CADDY = read("Caddyfile");
const GUIDE = read("ERP-AND-CRM.md");

/** Lines with whole-line `#` comments removed, so a fence cannot be satisfied by its own explanation. */
function live(src: string): string {
  return src
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n");
}

/** A top-level service's block (two-space indent) in a compose file, comments removed. */
function serviceBlock(src: string, name: string): string {
  const lines = live(src).split("\n");
  const start = lines.findIndex((l) => l === `  ${name}:`);
  expect(start, `no service ${name}`).toBeGreaterThanOrEqual(0);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const l = lines[i] ?? "";
    if (/^ {0,2}\S/.test(l)) break;
    out.push(l);
  }
  return out.join("\n");
}

/** The top-level service names of a compose file. */
function serviceNames(src: string): readonly string[] {
  const body = live(src).split(/^services:\n/m)[1] ?? "";
  const names: string[] = [];
  for (const line of body.split("\n")) {
    if (/^\S/.test(line)) break;
    const m = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (m) names.push(m[1] ?? "");
  }
  return names;
}

/** A service's `depends_on` as name -> condition. */
function dependsOn(block: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const section = /^ {4}depends_on:[^\n]*\n((?: {6}[^\n]*\n?)*)/m.exec(block)?.[1] ?? "";
  let current: string | null = null;
  for (const line of section.split("\n")) {
    const svc = /^ {6}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (svc) {
      current = svc[1] ?? null;
      continue;
    }
    const cond = /^ {8}condition:\s*(\S+)/.exec(line);
    if (cond && current !== null) out.set(current, cond[1] ?? "");
  }
  return out;
}

/** A service's `environment:` as key -> raw value. */
function environment(block: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const section = /^ {4}environment:\n((?: {6}[^\n]*\n?)*)/m.exec(block)?.[1] ?? "";
  for (const line of section.split("\n")) {
    const m = /^ {6}([A-Z][A-Z0-9_]*):\s*(.*)$/.exec(line);
    if (m) out.set(m[1] ?? "", (m[2] ?? "").trim());
  }
  return out;
}

const CRM_SERVICES = ["crm-migrate", "crm-api", "crm-scheduler", "crm-web-files"] as const;
const CRM_RUNTIME = ["crm-api", "crm-scheduler"] as const;

describe("deploy/with-crm — one database, one edge (ADR-0614)", () => {
  it("adds the four CRM services and overrides caddy, and declares no second database or edge", () => {
    const names = serviceNames(OVERLAY);
    expect([...names].sort()).toEqual([...CRM_SERVICES, "caddy"].sort());
    // No `db` (the CRM's schema lives in the ERP's database, CRM ADR-0001 option b) and caddy is the
    // base file's, extended: it must not re-declare an image or publish ports a second time.
    expect(names).not.toContain("db");
    const caddy = serviceBlock(OVERLAY, "caddy");
    expect(caddy).not.toMatch(/^ {4}(image|build|ports):/m);
  });

  it("publishes no CRM port: the CRM API is reached only through Caddy", () => {
    for (const svc of CRM_SERVICES) {
      expect(serviceBlock(OVERLAY, svc), `${svc} publishes a port`).not.toMatch(/^ {4}ports:/m);
    }
  });

  it("builds every CRM image from CRM_REPO, the CRM's own checkout, and copies nothing of it here", () => {
    for (const svc of ["crm-migrate", "crm-api", "crm-scheduler"] as const) {
      const block = serviceBlock(OVERLAY, svc);
      expect(block, `${svc} does not extend the CRM's own compose file`).toMatch(
        /file: \$\{CRM_REPO:\?[^}]*\}\/deploy\/docker-compose\.yml/,
      );
    }
    const web = serviceBlock(OVERLAY, "crm-web-files");
    expect(web).toMatch(/context: \$\{CRM_REPO:\?[^}]*\}/);
    expect(web).toContain("target: web");
  });
});

describe("deploy/with-crm — the order the CRM needs", () => {
  it("runs the CRM's migrate only after every ERP one-shot the ERP API itself waits for", () => {
    // Derived from the base file rather than listed: a one-shot added to the ERP's chain later is a
    // precondition of the CRM's migrate too, which refuses a database with no ERP in it.
    const erpChain = [...dependsOn(serviceBlock(BASE, "api")).entries()]
      .filter(([, cond]) => cond === "service_completed_successfully")
      .map(([name]) => name);
    expect(erpChain.length, "the base api's one-shot chain was not found").toBeGreaterThanOrEqual(
      5,
    );
    const crmMigrate = dependsOn(serviceBlock(OVERLAY, "crm-migrate"));
    for (const step of erpChain) {
      expect(crmMigrate.get(step), `crm-migrate does not wait for ${step}`).toBe(
        "service_completed_successfully",
      );
    }
    expect(crmMigrate.get("db")).toBe("service_healthy");
    // !override, so the CRM file's own depends_on (its `db` alone) does not stand beside this list.
    expect(serviceBlock(OVERLAY, "crm-migrate")).toMatch(/^ {4}depends_on: !override$/m);
  });

  it("starts the CRM runtime after its migrate and the scheduler after the ERP API", () => {
    for (const svc of CRM_RUNTIME) {
      expect(dependsOn(serviceBlock(OVERLAY, svc)).get("crm-migrate"), svc).toBe(
        "service_completed_successfully",
      );
    }
    expect(dependsOn(serviceBlock(OVERLAY, "crm-scheduler")).get("api")).toBe("service_healthy");
  });

  it("does not gate the shared Caddy on the CRM, and keeps the CRM out of traffic by a health check", () => {
    // One Caddy serves both systems: a depends_on on the CRM would let a CRM fault take the ERP's
    // public sites down. The CRM's own rule (an API answering 503 on /healthz takes no traffic) is
    // kept by Caddy's active health check instead.
    expect(dependsOn(serviceBlock(OVERLAY, "caddy")).size).toBe(0);
    const text = live(OVERLAY_CADDY);
    expect(text).toMatch(/reverse_proxy crm-api:8080 \{\n\t+health_uri \/healthz\n/);
  });
});

describe("deploy/with-crm — two database identities that never mix", () => {
  it("connects the CRM API and scheduler as crm_app, never as the owner or the ERP's app role", () => {
    for (const svc of CRM_RUNTIME) {
      const env = environment(serviceBlock(OVERLAY, svc));
      expect(env.get("PGUSER"), `${svc} PGUSER`).toBe("crm_app");
      expect(env.get("PGPASSWORD"), `${svc} PGPASSWORD`).toMatch(/^\$\{CRM_APP_PASSWORD[:}]/);
      for (const [key, value] of env) {
        expect(value, `${svc} ${key} reads an owner or ERP credential`).not.toMatch(
          /\$\{(POSTGRES_USER|POSTGRES_PASSWORD|POSTGRES_APP_USER|POSTGRES_APP_PASSWORD|DELETION_PG\w*)\b/,
        );
      }
    }
  });

  it("gives the owner's credentials to the CRM's migrate alone, which creates crm_app", () => {
    const env = environment(serviceBlock(OVERLAY, "crm-migrate"));
    expect(env.get("PGUSER")).toBe("${POSTGRES_USER}");
    expect(env.get("CRM_APP_PASSWORD")).toMatch(/^\$\{CRM_APP_PASSWORD:\?/);
    // The guide says what that role is, because the CRM's migration (not this repository) makes it so.
    expect(GUIDE).toContain("NOSUPERUSER, NOBYPASSRLS");
  });

  it("refuses the example placeholder as crm_app's password, which the CRM's runner would accept", () => {
    const block = serviceBlock(OVERLAY, "crm-migrate");
    expect(block).toContain("REPLACE_WITH*)");
    expect(block).toContain("exit 1");
  });
});

describe("deploy/with-crm — no secret on a command line", () => {
  it("interpolates nothing into a command or an entrypoint", () => {
    // `$$` is Compose's escape and leaves the variable for the container's shell, so argv carries the
    // name; a `${…}` there would put the value in argv, readable by anyone who can run `ps`.
    const text = live(OVERLAY);
    const commandBlocks = [
      ...text.matchAll(/^ {4}(command|entrypoint):([^\n]*\n(?: {6,}[^\n]*\n?)*)/gm),
    ].map((m) => m[2] ?? "");
    expect(commandBlocks.length).toBeGreaterThanOrEqual(2);
    for (const block of commandBlocks) {
      expect(block.replace(/\$\$/g, ""), "a command interpolates a value").not.toMatch(
        /\$\{?[A-Za-z_]/,
      );
    }
  });

  it("mounts the agent keys read-only for the scheduler alone", () => {
    expect(serviceBlock(OVERLAY, "crm-scheduler")).toMatch(/:\/run\/secrets:ro$/m);
    expect(serviceBlock(OVERLAY, "crm-api")).not.toContain("/run/secrets");
    expect(readFileSync(resolve(DEPLOY, "../.gitignore"), "utf8")).toContain(
      "deploy/with-crm/secrets/",
    );
  });
});

describe("deploy/with-crm/.env.example documents what the overlay reads", () => {
  const assigned = new Set(
    [...OVERLAY_ENV.matchAll(/^#?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1] ?? ""),
  );
  const baseDocumented = new Set(
    [...BASE_ENV.matchAll(/^#?\s?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1] ?? ""),
  );

  it("names every variable the overlay interpolates, here or in deploy/.env.example", () => {
    const used = new Set(
      [...live(OVERLAY).matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1] ?? ""),
    );
    expect(used.size).toBeGreaterThanOrEqual(8);
    for (const name of used) {
      expect(
        assigned.has(name) || baseDocumented.has(name),
        `${name} is read and documented nowhere`,
      ).toBe(true);
    }
  });

  it("ships every secret as a placeholder the stack refuses, never a value", () => {
    for (const name of ["CRM_APP_PASSWORD", "CRM_SESSION_KEY", "CRM_PASSWORD_PEPPER"]) {
      expect(OVERLAY_ENV, name).toMatch(new RegExp(`^${name}=REPLACE_WITH_[A-Z0-9_]+$`, "m"));
    }
  });

  it("names the model as an exact tag and the memory ceilings the guide's table uses", () => {
    expect(OVERLAY_ENV).toMatch(/^OPERATE_AI_MODEL=qwen2\.5:7b-instruct-q4_K_M$/m);
    for (const name of [
      "DB_MEMORY_LIMIT",
      "OLLAMA_MEMORY_LIMIT",
      "CRM_API_MEMORY_LIMIT",
      "CRM_SCHEDULER_MEMORY_LIMIT",
    ]) {
      expect(assigned.has(name), name).toBe(true);
    }
  });
});

describe("deploy/with-crm/Caddyfile — the CRM on one origin beside the ERP", () => {
  it("imports the ERP's Caddyfile first, where the overlay mounts it", () => {
    const first = live(OVERLAY_CADDY)
      .split("\n")
      .find((l) => l.trim() !== "");
    expect(first).toBe("import /etc/caddy/erp.Caddyfile");
    const caddy = serviceBlock(OVERLAY, "caddy");
    expect(caddy).toContain("- ./Caddyfile:/etc/caddy/erp.Caddyfile:ro");
    expect(caddy).toContain("- ./with-crm/Caddyfile:/etc/caddy/Caddyfile:ro");
    expect(caddy).toContain("- crm-web:/srv/crm:ro");
  });

  it("routes the CRM API's paths to crm-api and everything else to the app on the same host", () => {
    const text = live(OVERLAY_CADDY);
    expect(text).toContain("{$CRM_DOMAIN} {");
    expect(text).toContain("@api path /v1/* /healthz /.well-known/*");
    expect(text).toContain("reverse_proxy crm-api:8080 {");
    expect(text).toContain("root * /srv/crm");
    expect(text).toContain("try_files {path} /index.html");
  });
});

describe("the console's Android asset links (ADR-0614)", () => {
  it("are inert unless configured: the fallback answers 404", () => {
    const text = live(BASE_CADDY);
    expect(text).toMatch(/handle \/\.well-known\/assetlinks\.json \{\n\t+respond 404\n/);
    // Both served forms require a package name and a fingerprint of the expected shape, so a
    // malformed value falls through to that 404 rather than being served.
    const matchers = [...text.matchAll(/^\t@twa_assetlinks_(?:one|two) \{[\s\S]*?\n\t\}/gm)].map(
      (m) => m[0],
    );
    expect(matchers).toHaveLength(2);
    for (const m of matchers) {
      expect(m).toContain("{env.TWA_PACKAGE_NAME}.matches(");
      expect(m).toContain(
        '{env.TWA_SHA256_CERT_FINGERPRINT}.matches("^([0-9A-F]{2}:){31}[0-9A-F]{2}$")',
      );
    }
  });

  it("are configured from the environment, defaulted empty, and documented commented out", () => {
    const caddy = serviceBlock(BASE, "caddy");
    for (const name of [
      "TWA_PACKAGE_NAME",
      "TWA_SHA256_CERT_FINGERPRINT",
      "TWA_SHA256_CERT_FINGERPRINT_2",
    ]) {
      expect(caddy, name).toContain(`${name}: \${${name}:-}`);
      expect(BASE_ENV, name).toMatch(new RegExp(`^#${name}=`, "m"));
    }
  });
});

describe("deploy/with-crm/compose — the one command", () => {
  it("passes both env files and the three compose files in order, and AI can be left out", () => {
    const text = live(WRAPPER);
    expect(text).toContain('--env-file "$env_main" --env-file "$env_crm"');
    expect(text).toContain("files=(-f docker-compose.yml)");
    expect(text).toContain("files+=(-f docker-compose.ai.yml)");
    expect(text).toContain("files+=(-f with-crm/docker-compose.crm.yml)");
    expect(text.indexOf("docker-compose.ai.yml")).toBeLessThan(
      text.indexOf("with-crm/docker-compose.crm.yml"),
    );
    expect(text).toContain('if [ "${WITH_AI:-1}" != "0" ]');
  });

  it("refuses an unreplaced placeholder before starting, and is executable", () => {
    expect(live(WRAPPER)).toContain("=REPLACE_WITH_");
    expect(statSync(resolve(DEPLOY, "with-crm/compose")).mode & 0o111).not.toBe(0);
  });

  it("is what the guide tells an operator to run", () => {
    expect(GUIDE).toContain("./with-crm/compose up -d --build");
    expect(existsSync(resolve(DEPLOY, "ERP-AND-CRM.md"))).toBe(true);
  });
});
