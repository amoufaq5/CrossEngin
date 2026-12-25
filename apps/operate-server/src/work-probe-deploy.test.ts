import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFINITION_FINGERPRINT_FUNCTION,
  DUE_WORK_FUNCTION,
  WORK_PROBE_FUNCTIONS_SQL,
} from "@crossengin/workflow-runtime-pg";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), "utf8");

describe("ADR-0623: the owner provisions the probe functions the workers read", () => {
  it("work-probe.sql is WORK_PROBE_FUNCTIONS_SQL, byte for byte", () => {
    // One spelling: the predicates the binary checks (`probeWorkProbeFunctions` compares the stored
    // body) are the ones the owner creates. Regenerate the file from the constant, never edit it alone.
    expect(read("../../../deploy/postgres/roles/work-probe.sql")).toBe(WORK_PROBE_FUNCTIONS_SQL);
  });

  it("app-role.sql includes it before the opt-out and grants EXECUTE on both to the app role", () => {
    const script = read("../../../deploy/postgres/roles/app-role.sql");
    const include = script.indexOf("\\ir work-probe.sql");
    const optOut = script.indexOf("\\if :app_is_owner");
    expect(include).toBeGreaterThan(0);
    expect(include).toBeLessThan(optOut);
    expect(script).toContain(
      `GRANT EXECUTE ON FUNCTION ${DUE_WORK_FUNCTION}(text, timestamptz) TO %I', :'app_user'`,
    );
    expect(script).toContain(
      `GRANT EXECUTE ON FUNCTION ${DEFINITION_FINGERPRINT_FUNCTION}() TO %I', :'app_user'`,
    );
  });
});
