// Types for `security-headers.mjs`, which stays plain ESM because `next.config.mjs` imports it before
// any bundler runs. Read by `middleware.ts` and `instrumentation.ts` (ADR-0584).

export interface SecurityHeader {
  readonly key: string;
  readonly value: string;
}

export function contentSecurityPolicy(opts: {
  readonly development: boolean;
  readonly fileStorageOrigins?: readonly string[];
}): string;

export function securityHeaders(opts: { readonly development: boolean }): SecurityHeader[];

export const FILE_STORAGE_ORIGIN_ENV: "OPERATE_WEB_FILE_STORAGE_ORIGIN";

export function parseFileStorageOrigins(raw: string | undefined | null): string[];
