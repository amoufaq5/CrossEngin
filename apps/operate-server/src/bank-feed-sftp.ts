import { createHash } from "node:crypto";

import { Client, type FileEntry, type SFTPWrapper } from "ssh2";

import {
  BANK_STATEMENT_FORMATS,
  BANK_STATEMENT_MAX_BYTES,
  BankStatementUnreadable,
  parseBankStatement,
  type BankStatementFormat,
  type ParsedStatement,
} from "./bank-statements.js";
import {
  BankFeedError,
  rec,
  str,
  type BankFeedConnectComplete,
  type BankFeedConnectContext,
  type BankFeedConnectStart,
  type BankFeedProvider,
  type BankFeedSyncAccount,
  type BankFeedSyncPage,
  type CredentialHolder,
  type FeedAccount,
  type FeedBalance,
  type FeedFileOutcome,
  type ProviderCredentials,
} from "./bank-feed-model.js";

/**
 * An SFTP drop (ADR-0616): the bank — or the company's own export from it — leaves statement files
 * in a directory, and the feed picks each new one up and imports it the way a person importing the
 * file would. For Egypt, and for any bank with no API.
 *
 * The server's host key is **pinned**: a source is refused without a SHA-256 fingerprint, and a
 * connection whose key does not match it is refused before a credential is sent. A drop holds bank
 * statements, so trusting whichever key answers first would hand them, and the credential, to
 * whoever can intercept the connection.
 *
 * The transport is behind {@link SftpConnect} so the provider is tested without a server; the one
 * implementation is the `ssh2` client (pure JavaScript, pinned, its optional native modules not
 * installed), chosen over spawning OpenSSH's `sftp` because that binary is not in the runtime image
 * and driving it would mean parsing its human-readable listing and passing a key through a file.
 */

export const SFTP_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
/** Statement files remembered per source; the oldest are forgotten past this. */
export const SFTP_REMEMBERED_FILES = 500;
export const SFTP_READY_TIMEOUT_MS = 20_000;

export interface SftpEntry {
  readonly name: string;
  readonly size: number;
  /** Seconds since the epoch, as the server reports it. */
  readonly mtime: number;
  readonly isFile: boolean;
}

export interface SftpSession {
  list(dir: string): Promise<readonly SftpEntry[]>;
  read(path: string, maxBytes: number): Promise<Buffer>;
  rename(from: string, to: string): Promise<void>;
  mkdir(dir: string): Promise<void>;
  close(): void;
}

export interface SftpConnectSettings {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly privateKey: string | null;
  readonly password: string | null;
  readonly hostKeyFingerprint: string;
}

export type SftpConnect = (settings: SftpConnectSettings) => Promise<SftpSession>;

/** OpenSSH's form of a host key fingerprint: `SHA256:` and the unpadded base64 of its digest. */
export function sshFingerprint(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/** The `ssh2` transport. Every failure is classified, and none of its messages carries a credential. */
export const ssh2Connect: SftpConnect = (s) =>
  new Promise<SftpSession>((resolve, reject) => {
    const client = new Client();
    let keyRefused = false;
    let settled = false;
    const fail = (err: BankFeedError): void => {
      if (settled) return;
      settled = true;
      client.end();
      reject(err);
    };
    client.on("error", (err: Error & { level?: string }) => {
      if (keyRefused) {
        fail(
          new BankFeedError(
            "consent_ended",
            "sftp_host_key_mismatch",
            "the SFTP server's host key does not match the pinned fingerprint",
          ),
        );
      } else if (err.level === "client-authentication") {
        fail(
          new BankFeedError(
            "consent_ended",
            "sftp_authentication_failed",
            "the SFTP server refused the source's credential",
          ),
        );
      } else {
        fail(
          new BankFeedError(
            "retryable",
            "sftp_unreachable",
            `the SFTP server could not be reached (${err.name})`,
          ),
        );
      }
    });
    client.on("ready", () => {
      client.sftp((err, sftp) => {
        if (err !== undefined && err !== null) {
          fail(
            new BankFeedError(
              "retryable",
              "sftp_subsystem_refused",
              "the server did not open an SFTP session",
            ),
          );
          return;
        }
        settled = true;
        resolve(sessionOf(client, sftp));
      });
    });
    client.connect({
      host: s.host,
      port: s.port,
      username: s.username,
      ...(s.privateKey !== null ? { privateKey: s.privateKey } : {}),
      ...(s.password !== null ? { password: s.password } : {}),
      readyTimeout: SFTP_READY_TIMEOUT_MS,
      hostVerifier: (key: Buffer): boolean => {
        const ok = sshFingerprint(key) === s.hostKeyFingerprint;
        if (!ok) keyRefused = true;
        return ok;
      },
    });
  });

function sessionOf(client: Client, sftp: SFTPWrapper): SftpSession {
  const io = (what: string) => (err: unknown) =>
    new BankFeedError(
      "retryable",
      "sftp_io_failed",
      `${what} failed (${err instanceof Error ? err.message.slice(0, 80) : "error"})`,
    );
  return {
    list: (dir) =>
      new Promise((resolve, reject) => {
        sftp.readdir(dir, (err, list: FileEntry[]) => {
          if (err !== undefined && err !== null) {
            reject(
              new BankFeedError(
                "rejected",
                "sftp_directory_unreadable",
                "the source's remote directory could not be listed",
              ),
            );
            return;
          }
          resolve(
            list.map((e) => ({
              name: e.filename,
              size: e.attrs.size,
              mtime: e.attrs.mtime,
              isFile: (e.attrs.mode & 0o170000) === 0o100000,
            })),
          );
        });
      }),
    read: (path, maxBytes) =>
      new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const stream = sftp.createReadStream(path);
        stream.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            stream.destroy();
            reject(
              new BankFeedError(
                "rejected",
                "sftp_file_too_large",
                "the file grew past the largest statement read",
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        stream.on("error", (err: unknown) => reject(io("reading the file")(err)));
        stream.on("end", () => resolve(Buffer.concat(chunks)));
      }),
    rename: (from, to) =>
      new Promise((resolve, reject) => {
        sftp.rename(from, to, (err) =>
          err !== undefined && err !== null ? reject(io("moving the file")(err)) : resolve(),
        );
      }),
    mkdir: (dir) =>
      new Promise((resolve) => {
        // An existing directory answers an error; either way the rename that follows says whether it is usable.
        sftp.mkdir(dir, () => resolve());
      }),
    close: () => client.end(),
  };
}

export interface SftpSourceSettings extends SftpConnectSettings {
  readonly connectionId: string;
  readonly remoteDir: string;
  readonly filenamePattern: string;
  readonly format: BankStatementFormat;
  readonly currency: string;
  readonly moveToProcessed: boolean;
}

/** What a person typed, checked; each refusal names the field and never echoes a credential. */
export function parseSftpSourceInput(
  input: Readonly<Record<string, unknown>>,
  connectionId: string,
): SftpSourceSettings {
  const bad = (field: string, why: string): never => {
    throw new BankFeedError("rejected", "bank_feed_source_invalid", `${field} ${why}`);
  };
  const host = str(input["host"]);
  if (host === null || host.length > 253 || !/^[A-Za-z0-9.:[\]-]+$/.test(host))
    bad("host", "must be a host name or address");
  const portRaw = input["port"] ?? 22;
  const port = typeof portRaw === "number" ? portRaw : Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) bad("port", "must be 1 to 65535");
  const username = str(input["username"]);
  if (username === null || username.length > 128)
    bad("username", "is required (at most 128 characters)");
  const privateKey = str(input["privateKey"]);
  const password = str(input["password"]);
  if (privateKey === null && password === null)
    bad("privateKey", "or password is required (a key is preferred)");
  if (privateKey !== null && (privateKey.length > 16_384 || !privateKey.includes("PRIVATE KEY")))
    bad("privateKey", "must be a PEM or OpenSSH private key");
  if (password !== null && password.length > 512) bad("password", "is too long");
  const fingerprint = str(input["hostKeyFingerprint"]);
  if (fingerprint === null)
    bad(
      "hostKeyFingerprint",
      "is required: a source is never connected without the server's pinned host key (ssh-keyscan host | ssh-keygen -lf -)",
    );
  if (!SFTP_FINGERPRINT_RE.test(fingerprint as string))
    bad("hostKeyFingerprint", "must be OpenSSH's SHA256:<base64> form");
  const remoteDir = str(input["remoteDir"]) ?? ".";
  if (remoteDir.length > 500 || remoteDir.includes("\u0000") || remoteDir.split("/").includes(".."))
    bad("remoteDir", "must be a directory path without '..'");
  const filenamePattern = str(input["filenamePattern"]) ?? "*";
  if (filenamePattern.length > 100 || !/^[A-Za-z0-9._*?-]+$/.test(filenamePattern))
    bad("filenamePattern", "may hold letters, digits, '.', '_', '-', '*' and '?'");
  const format = str(input["format"]);
  if (format === null || !(BANK_STATEMENT_FORMATS as readonly string[]).includes(format))
    bad("format", `must be one of ${BANK_STATEMENT_FORMATS.join(", ")}`);
  const currency = (str(input["currency"]) ?? "").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) bad("currency", "must be the account's three-letter currency");
  return {
    connectionId,
    host: host as string,
    port,
    username: username as string,
    privateKey,
    password,
    hostKeyFingerprint: fingerprint as string,
    remoteDir: remoteDir.replace(/\/+$/, "") || "/",
    filenamePattern,
    format: format as BankStatementFormat,
    currency,
    moveToProcessed: input["moveToProcessed"] === true,
  };
}

function settingsOf(creds: ProviderCredentials): SftpSourceSettings {
  const c = rec(creds);
  const settings = rec(c["settings"]);
  if (str(settings["host"]) === null)
    throw new BankFeedError(
      "rejected",
      "sftp_source_unreadable",
      "the source's stored settings are unreadable",
    );
  return settings as unknown as SftpSourceSettings;
}

/** A filename glob as an anchored regular expression; only `*` and `?` are special. */
export function globToRegExp(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|[\]\\-]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}

interface SeenFile {
  readonly n: string;
  readonly s: number;
  readonly m: number;
  readonly o: "imported" | "refused";
}

function seenOf(state: string | null): SeenFile[] {
  if (state === null) return [];
  try {
    const files = rec(JSON.parse(state))["files"];
    return Array.isArray(files) ? (files as SeenFile[]).filter((f) => typeof f.n === "string") : [];
  } catch {
    return [];
  }
}

function stateOf(seen: readonly SeenFile[]): string {
  const kept = [...seen]
    .sort((a, b) => b.m - a.m || a.n.localeCompare(b.n))
    .slice(0, SFTP_REMEMBERED_FILES);
  return JSON.stringify({ files: kept });
}

const normalIdentifier = (s: string): string => s.replace(/\s+/g, "").toUpperCase();

/** Why a parsed file may not be written into this account, or null when it may. */
function fileMismatch(parsed: ParsedStatement, account: BankFeedSyncAccount): string | null {
  if (
    parsed.accountIdentifier !== null &&
    account.bankAccountIdentifier !== null &&
    normalIdentifier(parsed.accountIdentifier) !== normalIdentifier(account.bankAccountIdentifier)
  ) {
    return "the statement names a different account from the one it is linked to";
  }
  const wrong = [
    parsed.currency,
    ...parsed.lines.map((l) => l.currency),
    ...parsed.balances.map((b) => b.currency),
  ].filter((x): x is string => x !== null && x.toUpperCase() !== account.currency);
  if (wrong.length > 0)
    return `the account is in ${account.currency} and the statement has lines in ${[...new Set(wrong)].join(", ")}`;
  return null;
}

export interface SftpProviderOptions {
  readonly connect?: SftpConnect;
}

export class SftpProvider implements BankFeedProvider {
  readonly name = "sftp" as const;
  readonly baseUrl = "sftp://(per source)";
  readonly environment = "configured" as const;
  private readonly connectFn: SftpConnect;

  constructor(options: SftpProviderOptions = {}) {
    this.connectFn = options.connect ?? ssh2Connect;
  }

  start(ctx: BankFeedConnectContext): Promise<BankFeedConnectStart> {
    const settings = parseSftpSourceInput(ctx.input, ctx.connectionId);
    return Promise.resolve({
      credentials: { settings },
      lookupHandle: null,
      action: { kind: "none" },
    });
  }

  /** Proves the source works before it is kept: the host key matches, the credential is accepted, the directory lists. */
  async complete(pending: ProviderCredentials): Promise<BankFeedConnectComplete> {
    const settings = settingsOf(pending);
    const session = await this.connectFn(settings);
    try {
      await session.list(settings.remoteDir);
    } finally {
      session.close();
    }
    return { credentials: pending, lookupHandle: null, consentExpiresAt: null };
  }

  accounts(creds: CredentialHolder): Promise<readonly FeedAccount[]> {
    const s = settingsOf(creds.current());
    return Promise.resolve([
      {
        providerAccountId: `sftp:${s.connectionId}`,
        name: `${s.username}@${s.host}:${s.remoteDir} (${s.filenamePattern}, ${s.format})`,
        currency: s.currency,
        identifiers: {},
      },
    ]);
  }

  async sync(
    creds: CredentialHolder,
    account: BankFeedSyncAccount,
    state: string | null,
  ): Promise<BankFeedSyncPage> {
    const s = settingsOf(creds.current());
    const seen = seenOf(state);
    const known = new Set(seen.map((f) => `${f.n}\u0000${f.s.toString()}\u0000${f.m.toString()}`));
    const pattern = globToRegExp(s.filenamePattern);
    const session = await this.connectFn(s);
    try {
      const entries = (await session.list(s.remoteDir))
        .filter((e) => e.isFile && pattern.test(e.name))
        .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
      const next = entries.find(
        (e) => !known.has(`${e.name}\u0000${e.size.toString()}\u0000${e.mtime.toString()}`),
      );
      if (next === undefined) return { transactions: [], balances: [], state: null, more: false };
      const path = `${s.remoteDir}/${next.name}`;
      const record = (
        outcome: "imported" | "refused",
        detail: string | null,
      ): { state: string; files: FeedFileOutcome[] } => ({
        state: stateOf([
          ...seen.filter((f) => f.n !== next.name),
          { n: next.name, s: next.size, m: next.mtime, o: outcome },
        ]),
        files: [{ name: next.name, size: next.size, mtime: next.mtime, outcome, detail }],
      });
      const refuse = (detail: string): BankFeedSyncPage => ({
        transactions: [],
        balances: [],
        more: true,
        ...record("refused", detail),
      });
      if (next.size > BANK_STATEMENT_MAX_BYTES)
        return refuse(`the file is larger than ${BANK_STATEMENT_MAX_BYTES.toString()} bytes`);
      const bytes = await session.read(path, BANK_STATEMENT_MAX_BYTES);
      let parsed: ParsedStatement;
      try {
        parsed = parseBankStatement(
          s.format,
          new TextDecoder("utf-8", { fatal: false }).decode(bytes),
        );
      } catch (err) {
        if (err instanceof BankStatementUnreadable) return refuse(err.message.slice(0, 280));
        throw err;
      }
      const mismatch = fileMismatch(parsed, account);
      if (mismatch !== null) return refuse(mismatch);
      const balances: FeedBalance[] = parsed.balances.map((b) => ({
        statementReference: b.statementReference,
        closingDate: b.closingDate,
        closingBalance: b.closingBalance,
        currency: account.currency,
        openingDate: b.openingDate,
        openingBalance: b.openingBalance,
        addsUp: b.addsUp,
        fileFormat: parsed.format === "mt940" ? "mt940" : "camt053",
      }));
      return {
        transactions: parsed.lines.map((l) => ({ ...l, currency: account.currency })),
        balances,
        more: true,
        ...record("imported", null),
        ...(s.moveToProcessed
          ? {
              afterWrite: async () => {
                const after = await this.connectFn(s);
                try {
                  await after.mkdir(`${s.remoteDir}/processed`);
                  await after.rename(path, `${s.remoteDir}/processed/${next.name}`);
                } finally {
                  after.close();
                }
              },
            }
          : {}),
      };
    } finally {
      session.close();
    }
  }
}
