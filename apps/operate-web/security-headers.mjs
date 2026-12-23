// The response headers every page of this app carries, read by next.config.mjs. Plain ESM rather
// than TypeScript because next.config.mjs imports it, and import-free so next.config.mjs can load it
// before any bundler runs. Tested by `security-headers.test.ts` beside it.

/**
 * The page Content-Security-Policy, measured against the built app rather than assumed.
 *
 * Every page loads its scripts, its one stylesheet and its fonts from `/_next/static` (next/font
 * self-hosts Inter at build time), fetches only `/api` on this origin, and renders no image.
 *
 * `script-src 'unsafe-inline'` is the cost of being nonce-less, and it is stated rather than hidden:
 * every built page carries 7 inline `<script>` tags (the app router's RSC payload), whose contents
 * vary per page and per build, so neither a hash list nor `'self'` alone admits them. A nonce would,
 * and needs every page rendered per request — which every page now is, since the root layout reads
 * the language cookie (ADR-0532), so a nonce is available and not yet taken. So this policy does not stop an inline script injected into the DOM; what it does stop is
 * every **other** step an injection needs — loading script or a frame from elsewhere (`'self'`),
 * exfiltrating over `fetch`/XHR/beacon/`<img>` (`connect-src`/`img-src 'self'`), posting a form
 * away (`form-action`), re-basing relative URLs (`base-uri`), plugins (`object-src`), and being
 * framed (`frame-ancestors`). `style-src 'unsafe-inline'` because Next's not-found page and any
 * React `style=` rendered on the server are attributes in the HTML.
 *
 * Development adds `'unsafe-eval'` (React Refresh) and `ws:` (the HMR socket), and nothing else.
 *
 * `fileStorageOrigins` (ADR-0584) is the one foreign origin a page may `fetch`: the bucket a file
 * field's upload is sent to straight from the browser, through a URL the API presigned. Each entry
 * must already have passed `parseFileStorageOrigins`, so it is an exact origin and never a wildcard.
 * Absent or empty, the policy is exactly what it was.
 */
export function contentSecurityPolicy({ development, fileStorageOrigins = [] }) {
  const directives = [
    ["default-src", "'self'"],
    ["script-src", "'self'", "'unsafe-inline'", ...(development ? ["'unsafe-eval'"] : [])],
    ["style-src", "'self'", "'unsafe-inline'"],
    ["img-src", "'self'"],
    ["font-src", "'self'"],
    ["connect-src", "'self'", ...fileStorageOrigins, ...(development ? ["ws:"] : [])],
    ["object-src", "'none'"],
    ["base-uri", "'self'"],
    ["form-action", "'self'"],
    ["frame-ancestors", "'none'"],
  ];
  return directives.map((d) => d.join(" ")).join("; ");
}

/**
 * Every response this app serves, pages and its own `/api` handlers alike.
 *
 * `Referrer-Policy: same-origin` and not the browser default, because the login URL carries
 * `?next=` — a path inside the console — and a page's URL can carry a record id, neither of which
 * is anybody else's business. HSTS only in production, and with no `includeSubDomains`: whether a
 * sibling host is HTTPS-only is not this app's decision to make for the whole domain.
 */
export function securityHeaders({ development }) {
  const headers = [
    { key: "Content-Security-Policy", value: contentSecurityPolicy({ development }) },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "same-origin" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  ];
  if (!development) headers.push({ key: "Strict-Transport-Security", value: "max-age=31536000" });
  return headers;
}

/** The environment variable naming the file-storage origin(s) the console may upload to (ADR-0584). */
export const FILE_STORAGE_ORIGIN_ENV = "OPERATE_WEB_FILE_STORAGE_ORIGIN";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The origins in `OPERATE_WEB_FILE_STORAGE_ORIGIN`: comma-separated, each an exact
 * `scheme://host[:port]` with no path, query, credentials or wildcard, and `https` unless the host is
 * a loopback address (a development bucket). A malformed entry **throws** naming it, so the server
 * refuses to start rather than serving a policy that names something other than what the operator
 * meant — and a `*` can never widen `connect-src` to every origin.
 */
export function parseFileStorageOrigins(raw) {
  if (raw === undefined || raw === null || raw.trim() === "") return [];
  const origins = [];
  for (const entry of raw.split(",")) {
    const value = entry.trim();
    if (value === "") continue;
    if (value.includes("*")) {
      throw new Error(`${FILE_STORAGE_ORIGIN_ENV} names a wildcard (${value}); name the bucket's exact origin`);
    }
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`${FILE_STORAGE_ORIGIN_ENV} entry is not an origin: ${value}`);
    }
    const bare = `${url.protocol}//${url.host}`;
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "") || value.replace(/\/$/, "").toLowerCase() !== bare.toLowerCase()) {
      throw new Error(`${FILE_STORAGE_ORIGIN_ENV} entry must be scheme://host[:port] with nothing after it: ${value}`);
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
      throw new Error(`${FILE_STORAGE_ORIGIN_ENV} entry must be https (http only for a loopback host): ${value}`);
    }
    if (!origins.includes(bare)) origins.push(bare);
  }
  return origins;
}
