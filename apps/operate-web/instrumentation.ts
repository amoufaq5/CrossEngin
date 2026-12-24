import { PROXY_LIMIT_ENV, proxyLimitsFromEnv } from "@/lib/proxy-guard";

import { BANK_FEED_SDKS_ENV, FILE_STORAGE_ORIGIN_ENV, parseBankFeedSdks, parseFileStorageOrigins } from "./security-headers.mjs";

/**
 * Runs once when the server starts, before the first request. Its one job is to validate and
 * announce the proxy's two declared limits: the route module reads them at import, so without this
 * a malformed value would surface as a 500 on the first `/api` request rather than at startup, and a
 * deployment would have no line saying which cap and timeout it is running under.
 */
export function register(): void {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const limits = proxyLimitsFromEnv(process.env);
  console.log(
    `[web] api proxy: request body cap ${limits.maxRequestBodyBytes.toString()} bytes ` +
      `(${PROXY_LIMIT_ENV.maxRequestBodyBytes}), upstream timeout ${limits.upstreamTimeoutMs.toString()} ms ` +
      `(${PROXY_LIMIT_ENV.upstreamTimeoutMs}); state-changing requests accepted from this origin only`,
  );
  // Throws on a malformed value, so the server refuses to start rather than serving a policy that
  // names something other than what the operator meant (ADR-0584).
  const storage = parseFileStorageOrigins(process.env[FILE_STORAGE_ORIGIN_ENV]);
  console.log(
    storage.length === 0
      ? `[web] file uploads: no storage origin in ${FILE_STORAGE_ORIGIN_ENV}, so the page policy lets the browser send a file nowhere but this origin`
      : `[web] file uploads: the page policy lets the browser send a file to ${storage.join(", ")} (${FILE_STORAGE_ORIGIN_ENV})`,
  );
  // Throws on an unknown name, for the same reason (ADR-0616).
  const sdks = parseBankFeedSdks(process.env[BANK_FEED_SDKS_ENV]);
  console.log(
    sdks.length === 0
      ? `[web] bank feeds: no consent widget in ${BANK_FEED_SDKS_ENV}, so the page policy loads no provider script (redirect providers need none)`
      : `[web] bank feeds: the page policy admits the ${sdks.join(", ")} consent widget(s) (${BANK_FEED_SDKS_ENV})`,
  );
}
