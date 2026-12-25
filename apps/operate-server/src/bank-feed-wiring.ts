import { LeanProvider } from "./bank-feed-lean.js";
import {
  isAcceptableBankFeedUrl,
  resolveBankFeedSecret,
  type BankFeedProvider,
  type BankFeedProviderName,
} from "./bank-feed-model.js";
import {
  PLAID_COUNTRY_CODES,
  PlaidProvider,
  isPlaidCountryCode,
  type PlaidCountryCode,
} from "./bank-feed-plaid.js";
import { SftpProvider, type SftpConnect } from "./bank-feed-sftp.js";
import { TinkProvider } from "./bank-feed-tink.js";
import { TrueLayerProvider } from "./bank-feed-truelayer.js";
import { YapilyProvider } from "./bank-feed-yapily.js";

/**
 * Which bank-feed providers this deployment has, from the environment only (ADR-0616): every client
 * id, secret and webhook secret is read from a variable, never from argv, which `ps` shows. A provider
 * is configured when both its id and its secret are set; one without the other refuses the boot,
 * naming both, because a half-configured provider would answer every connect with a refusal nobody
 * saw coming. An SFTP drop needs nothing here: each source carries its own settings, sealed.
 */

export const BANK_FEED_RETURN_PATH = "/bank/feeds/return";

export class BankFeedConfigRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BankFeedConfigRefused";
  }
}

export interface BankFeedWiring {
  readonly secret: Uint8Array;
  readonly providers: ReadonlyMap<BankFeedProviderName, BankFeedProvider>;
  readonly returnUrl: string;
  readonly lean: { readonly provider: LeanProvider; readonly webhookSecret: string | null } | null;
  readonly plaid: PlaidProvider | null;
  readonly tinkWebhookSecret: string | null;
  /** One line per provider for the boot log, naming where its traffic goes; never a secret. */
  readonly bootLines: readonly string[];
}

type Env = Readonly<Record<string, string | undefined>>;

function value(env: Env, name: string): string | null {
  const v = env[name];
  return v === undefined || v.trim() === "" ? null : v.trim();
}

function pair(env: Env, idVar: string, secretVar: string): { id: string; secret: string } | null {
  const id = value(env, idVar);
  const secret = value(env, secretVar);
  if (id === null && secret === null) return null;
  if (id === null || secret === null) {
    throw new BankFeedConfigRefused(
      `${idVar} and ${secretVar} must both be set, or neither (${id === null ? idVar : secretVar} is missing)`,
    );
  }
  return { id, secret };
}

function url(env: Env, name: string): string | null {
  const v = value(env, name);
  if (v === null) return null;
  if (!isAcceptableBankFeedUrl(v))
    throw new BankFeedConfigRefused(
      `${name} must be an https URL (or http to loopback, for a local stand-in)`,
    );
  return v.replace(/\/+$/, "");
}

function environment(env: Env, name: string): "sandbox" | "production" {
  const v = value(env, name) ?? "sandbox";
  if (v !== "sandbox" && v !== "production")
    throw new BankFeedConfigRefused(`${name} must be sandbox or production`);
  return v;
}

/**
 * `PLAID_COUNTRY_CODES` (ADR-0619): the countries Plaid Link offers banks from, comma- or
 * space-separated, each one Plaid's `country_codes` accepts (https://plaid.com/docs/api/link/). Unset
 * offers `GB`, as every deployment did before. A code Plaid does not accept refuses the boot, naming it.
 */
function plaidCountries(env: Env): readonly PlaidCountryCode[] | null {
  const v = value(env, "PLAID_COUNTRY_CODES");
  if (v === null) return null;
  const codes = v
    .split(/[\s,]+/)
    .filter((c) => c.length > 0)
    .map((c) => c.toUpperCase());
  const unknown = codes.filter((c) => !isPlaidCountryCode(c));
  if (codes.length === 0 || unknown.length > 0) {
    throw new BankFeedConfigRefused(
      `PLAID_COUNTRY_CODES must list Plaid country codes (${PLAID_COUNTRY_CODES.join(", ")})` +
        (unknown.length > 0 ? `; not one: ${unknown.join(", ")}` : ""),
    );
  }
  return [...new Set(codes as PlaidCountryCode[])];
}

function host(u: string): string {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
}

export function resolveBankFeedWiring(input: {
  readonly env: Env;
  /** `--console-url`, where a provider returns the person's browser; required by every redirect provider. */
  readonly consoleUrl: string | null;
  readonly sftpConnect?: SftpConnect;
}): BankFeedWiring {
  const { env } = input;
  const secret = resolveBankFeedSecret(env);
  if (!secret.ok)
    throw new BankFeedConfigRefused(`--bank-feeds needs BANK_FEED_SECRET: ${secret.detail}`);
  const providers = new Map<BankFeedProviderName, BankFeedProvider>();
  const lines: string[] = [];
  const absent: string[] = [];

  let lean: BankFeedWiring["lean"] = null;
  const leanPair = pair(env, "LEAN_CLIENT_ID", "LEAN_CLIENT_SECRET");
  if (leanPair !== null) {
    const authUrl = url(env, "LEAN_AUTH_URL");
    const apiUrl = url(env, "LEAN_API_URL");
    const provider = new LeanProvider({
      clientId: leanPair.id,
      clientSecret: leanPair.secret,
      environment: environment(env, "LEAN_ENVIRONMENT"),
      ...(authUrl !== null ? { authUrl } : {}),
      ...(apiUrl !== null ? { apiUrl } : {}),
    });
    const webhookSecret = value(env, "LEAN_WEBHOOK_SECRET");
    lean = { provider, webhookSecret };
    providers.set("lean", provider);
    lines.push(
      `lean: ${provider.environment}, ${host(provider.baseUrl)}, ` +
        (webhookSecret !== null
          ? "webhooks verified (lean-signature)"
          : "no LEAN_WEBHOOK_SECRET, so webhooks are refused and syncs run on the schedule"),
    );
  } else absent.push("lean (LEAN_CLIENT_ID, LEAN_CLIENT_SECRET)");

  const tlPair = pair(env, "TRUELAYER_CLIENT_ID", "TRUELAYER_CLIENT_SECRET");
  if (tlPair !== null) {
    const authUrl = url(env, "TRUELAYER_AUTH_URL");
    const apiUrl = url(env, "TRUELAYER_API_URL");
    const providersParam = value(env, "TRUELAYER_PROVIDERS");
    const provider = new TrueLayerProvider({
      clientId: tlPair.id,
      clientSecret: tlPair.secret,
      environment: environment(env, "TRUELAYER_ENVIRONMENT"),
      ...(authUrl !== null ? { authUrl } : {}),
      ...(apiUrl !== null ? { apiUrl } : {}),
      ...(providersParam !== null ? { providers: providersParam } : {}),
    });
    providers.set("truelayer", provider);
    lines.push(
      `truelayer: ${provider.environment}, ${host(provider.baseUrl)}, schedule only (the Data API sends no signed webhooks)`,
    );
  } else absent.push("truelayer (TRUELAYER_CLIENT_ID, TRUELAYER_CLIENT_SECRET)");

  const yPair = pair(env, "YAPILY_APPLICATION_KEY", "YAPILY_APPLICATION_SECRET");
  if (yPair !== null) {
    const apiUrl = url(env, "YAPILY_API_URL");
    const provider = new YapilyProvider({
      applicationKey: yPair.id,
      applicationSecret: yPair.secret,
      ...(apiUrl !== null ? { apiUrl } : {}),
    });
    providers.set("yapily", provider);
    lines.push(
      `yapily: ${host(provider.baseUrl)}, schedule only (its webhooks are a private beta with no documented signature)`,
    );
  } else absent.push("yapily (YAPILY_APPLICATION_KEY, YAPILY_APPLICATION_SECRET)");

  let plaid: PlaidProvider | null = null;
  const pPair = pair(env, "PLAID_CLIENT_ID", "PLAID_SECRET");
  if (pPair !== null) {
    const apiUrl = url(env, "PLAID_API_URL");
    const webhookBaseUrl = url(env, "PLAID_WEBHOOK_BASE_URL");
    const countryCodes = plaidCountries(env);
    plaid = new PlaidProvider({
      clientId: pPair.id,
      secret: pPair.secret,
      environment: environment(env, "PLAID_ENVIRONMENT"),
      webhookBaseUrl,
      ...(countryCodes !== null ? { countryCodes } : {}),
      ...(apiUrl !== null ? { apiUrl } : {}),
    });
    providers.set("plaid", plaid);
    lines.push(
      `plaid: ${plaid.environment}, ${host(plaid.baseUrl)}, countries ${plaid.countryCodes.join(" ")}` +
        (countryCodes === null ? " (PLAID_COUNTRY_CODES unset)" : "") +
        ", " +
        (webhookBaseUrl !== null
          ? `webhooks to ${host(webhookBaseUrl)} verified (Plaid-Verification)`
          : "no PLAID_WEBHOOK_BASE_URL, so items register no webhook and sync on the schedule"),
    );
  } else absent.push("plaid (PLAID_CLIENT_ID, PLAID_SECRET)");

  const tPair = pair(env, "TINK_CLIENT_ID", "TINK_CLIENT_SECRET");
  const tinkWebhookSecret = tPair === null ? null : value(env, "TINK_WEBHOOK_SECRET");
  if (tPair !== null) {
    const apiUrl = url(env, "TINK_API_URL");
    const linkUrl = url(env, "TINK_LINK_URL");
    const market = value(env, "TINK_MARKET");
    if (market !== null && !/^[A-Z]{2}$/.test(market))
      throw new BankFeedConfigRefused("TINK_MARKET must be a two-letter country code");
    const provider = new TinkProvider({
      clientId: tPair.id,
      clientSecret: tPair.secret,
      ...(apiUrl !== null ? { apiUrl } : {}),
      ...(linkUrl !== null ? { linkUrl } : {}),
      ...(market !== null ? { market } : {}),
    });
    providers.set("tink", provider);
    lines.push(
      `tink: ${host(provider.baseUrl)}, ` +
        (tinkWebhookSecret !== null
          ? "webhooks verified (X-Tink-Signature)"
          : "no TINK_WEBHOOK_SECRET, so webhooks are refused and syncs run on the schedule"),
    );
  } else absent.push("tink (TINK_CLIENT_ID, TINK_CLIENT_SECRET)");

  providers.set(
    "sftp",
    new SftpProvider(input.sftpConnect !== undefined ? { connect: input.sftpConnect } : {}),
  );
  lines.push(
    "sftp: per source, host key pinned (a source without a SHA-256 fingerprint is refused), schedule only",
  );

  const redirecting = [...providers.keys()].filter((p) => p !== "sftp");
  if (redirecting.length > 0 && input.consoleUrl === null) {
    throw new BankFeedConfigRefused(
      `--bank-feeds with ${redirecting.join(", ")} needs --console-url: the provider returns the person's browser to ${BANK_FEED_RETURN_PATH}`,
    );
  }
  if (absent.length > 0) lines.push(`not configured: ${absent.join(", ")}`);
  return {
    secret: secret.secret,
    providers,
    returnUrl: `${input.consoleUrl ?? "http://localhost"}${BANK_FEED_RETURN_PATH}`,
    lean,
    plaid,
    tinkWebhookSecret,
    bootLines: lines,
  };
}
