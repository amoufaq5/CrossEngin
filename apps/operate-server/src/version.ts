/**
 * The version this binary reports, from `--version` and from the metrics surface's
 * `crossengin_build_info` (ADR-0597).
 *
 * One spelling: the CLI carried its own `"0.0.0"` literal, and a metrics module reading a second one
 * would be two answers to one question. `version.test.ts` holds it equal to `package.json`'s
 * `version`, so a release that bumps one and not the other fails rather than reporting two versions.
 */
export const OPERATE_SERVER_VERSION = "0.0.0";
