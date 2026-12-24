// Types for `security-headers.mjs`, which stays plain ESM because `next.config.mjs` imports it before
// any bundler runs. Read by `middleware.ts` and `instrumentation.ts` (ADR-0584).

export interface SecurityHeader {
  readonly key: string;
  readonly value: string;
}

export function contentSecurityPolicy(opts: {
  readonly development: boolean;
  readonly fileStorageOrigins?: readonly string[];
  /** Bank-feed widgets to allow (ADR-0616): opt-in through OPERATE_WEB_BANK_FEED_SDKS. */
  readonly bankFeedSdks?: readonly BankFeedSdk[];
}): string;

export function securityHeaders(opts: { readonly development: boolean }): SecurityHeader[];

export const FILE_STORAGE_ORIGIN_ENV: "OPERATE_WEB_FILE_STORAGE_ORIGIN";

export function parseFileStorageOrigins(raw: string | undefined | null): string[];

export type BankFeedSdk = "lean" | "plaid";

export const BANK_FEED_SDK_ORIGINS: Readonly<Record<BankFeedSdk, Readonly<Record<string, readonly string[]>>>>;

export const BANK_FEED_SDKS_ENV: "OPERATE_WEB_BANK_FEED_SDKS";

export function parseBankFeedSdks(raw: string | undefined | null): BankFeedSdk[];
