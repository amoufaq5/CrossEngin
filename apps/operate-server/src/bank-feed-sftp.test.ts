import { describe, expect, it } from "vitest";

import { type BankFeedConnectContext, type CredentialHolder } from "./bank-feed-model.js";
import {
  globToRegExp,
  parseSftpSourceInput,
  SftpProvider,
  sshFingerprint,
  type SftpConnectSettings,
  type SftpSession,
} from "./bank-feed-sftp.js";

const FP = `SHA256:${"A".repeat(43)}`;

const INPUT = {
  host: "sftp.bank.example",
  port: 22,
  username: "erp",
  password: "pw",
  hostKeyFingerprint: FP,
  remoteDir: "/out/",
  filenamePattern: "*.csv",
  format: "csv",
  currency: "usd",
};

const ctx = (input: Readonly<Record<string, unknown>>): BankFeedConnectContext => ({
  tenantId: "11111111-1111-4111-8111-111111111111",
  connectionId: "bfc_00000000000000000000000000000003",
  tenantToken: "T",
  returnUrl: "https://erp.example/bank/feeds/return",
  reconnecting: null,
  input,
});

interface FakeFile {
  content: string;
  mtime: number;
}

function fakeServer(files: Map<string, FakeFile>) {
  const connections: SftpConnectSettings[] = [];
  const connect = async (s: SftpConnectSettings): Promise<SftpSession> => {
    connections.push(s);
    return {
      list: async (dir) =>
        [...files.entries()]
          .filter(([p]) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/"))
          .map(([p, f]) => ({
            name: p.slice(dir.length + 1),
            size: Buffer.byteLength(f.content),
            mtime: f.mtime,
            isFile: true,
          })),
      read: async (path) => Buffer.from(files.get(path)?.content ?? ""),
      rename: async (from, to) => {
        const f = files.get(from);
        if (f !== undefined) {
          files.delete(from);
          files.set(to, f);
        }
      },
      mkdir: async () => undefined,
      close: () => undefined,
    };
  };
  return { connect, connections };
}

function holderOf(credentials: Readonly<Record<string, unknown>>): CredentialHolder {
  return { current: () => credentials, replace: async () => undefined };
}

const account = {
  connectionId: "bfc_x",
  providerAccountId: "sftp:x",
  currency: "USD",
  bankAccountIdentifier: null,
};

describe("parseSftpSourceInput", () => {
  it("normalises a source and refuses one with no pinned host key", () => {
    const s = parseSftpSourceInput(INPUT, "bfc_x");
    expect(s).toMatchObject({
      remoteDir: "/out",
      currency: "USD",
      port: 22,
      password: "pw",
      privateKey: null,
    });
    const { hostKeyFingerprint: _omit, ...unpinned } = INPUT;
    expect(() => parseSftpSourceInput(unpinned, "bfc_x")).toThrow(/hostKeyFingerprint is required/);
    expect(() =>
      parseSftpSourceInput({ ...INPUT, hostKeyFingerprint: "MD5:aa:bb" }, "bfc_x"),
    ).toThrow(/SHA256/);
    expect(() => parseSftpSourceInput({ ...INPUT, password: undefined }, "bfc_x")).toThrow(
      /privateKey or password/,
    );
    expect(() => parseSftpSourceInput({ ...INPUT, remoteDir: "/out/../etc" }, "bfc_x")).toThrow(
      /without '\.\.'/,
    );
    expect(() => parseSftpSourceInput({ ...INPUT, filenamePattern: "a/b" }, "bfc_x")).toThrow(
      /filenamePattern/,
    );
  });

  it("matches globs literally apart from * and ?", () => {
    expect(globToRegExp("stmt-*.xml").test("stmt-2026.xml")).toBe(true);
    expect(globToRegExp("stmt-*.xml").test("stmt-2026.xmlx")).toBe(false);
    expect(globToRegExp("a.b").test("aXb")).toBe(false);
    expect(globToRegExp("f?.csv").test("f1.csv")).toBe(true);
  });

  it("renders a host key fingerprint the way OpenSSH prints it", () => {
    expect(sshFingerprint(Buffer.from("key"))).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });
});

describe("SftpProvider", () => {
  it("picks up one new file per page, remembers it by name, size and time, and writes nothing again", async () => {
    const files = new Map<string, FakeFile>([
      ["/out/a.csv", { content: "date,amount,id,currency\n2026-12-01,10.00,A1,USD\n", mtime: 100 }],
      ["/out/b.csv", { content: "date,amount,id,currency\n2026-12-02,-4.50,B1,USD\n", mtime: 200 }],
      ["/out/notes.txt", { content: "ignore me", mtime: 50 }],
    ]);
    const server = fakeServer(files);
    const p = new SftpProvider({ connect: server.connect });
    const start = await p.start(ctx(INPUT));
    const creds = holderOf(start.credentials);
    const first = await p.sync(creds, account, null);
    expect(first.transactions.map((t) => t.externalId)).toEqual(["A1"]);
    expect(first.files).toEqual([
      {
        name: "a.csv",
        size: files.get("/out/a.csv")!.content.length,
        mtime: 100,
        outcome: "imported",
        detail: null,
      },
    ]);
    const second = await p.sync(creds, account, first.state);
    expect(second.transactions.map((t) => t.amount)).toEqual(["-4.50"]);
    const third = await p.sync(creds, account, second.state);
    expect(third).toMatchObject({ transactions: [], more: false, state: null });
    // Every connection carried the pinned fingerprint.
    expect(server.connections.every((c) => c.hostKeyFingerprint === FP)).toBe(true);
  });

  it("refuses an unparseable file whole, records it, and does not retry it until it changes", async () => {
    const files = new Map<string, FakeFile>([
      ["/out/bad.csv", { content: "date,amount\n03/04/2026,10\n", mtime: 100 }],
    ]);
    const p = new SftpProvider({ connect: fakeServer(files).connect });
    const creds = holderOf((await p.start(ctx(INPUT))).credentials);
    const refused = await p.sync(creds, account, null);
    expect(refused.transactions).toEqual([]);
    expect(refused.files?.[0]).toMatchObject({ name: "bad.csv", outcome: "refused" });
    expect(refused.files?.[0]?.detail).toMatch(/YYYY-MM-DD/);
    const again = await p.sync(creds, account, refused.state);
    expect(again).toMatchObject({ transactions: [], more: false });
    files.set("/out/bad.csv", {
      content: "date,amount,currency\n2026-04-03,10.00,USD\n",
      mtime: 300,
    });
    const changed = await p.sync(creds, account, refused.state);
    expect(changed.transactions).toHaveLength(1);
  });

  it("refuses a file whose currency is not the account's", async () => {
    const files = new Map<string, FakeFile>([
      ["/out/eur.csv", { content: "date,amount,currency\n2026-04-03,10.00,EUR\n", mtime: 1 }],
    ]);
    const p = new SftpProvider({ connect: fakeServer(files).connect });
    const creds = holderOf((await p.start(ctx(INPUT))).credentials);
    const page = await p.sync(creds, account, null);
    expect(page.files?.[0]).toMatchObject({ outcome: "refused" });
    expect(page.files?.[0]?.detail).toMatch(/USD.*EUR/);
  });

  it("moves an imported file to processed/ only after it is written", async () => {
    const files = new Map<string, FakeFile>([
      ["/out/a.csv", { content: "date,amount,currency\n2026-04-03,10.00,USD\n", mtime: 1 }],
    ]);
    const p = new SftpProvider({ connect: fakeServer(files).connect });
    const creds = holderOf((await p.start(ctx({ ...INPUT, moveToProcessed: true }))).credentials);
    const page = await p.sync(creds, account, null);
    expect(files.has("/out/a.csv")).toBe(true);
    await page.afterWrite?.();
    expect(files.has("/out/processed/a.csv")).toBe(true);
    expect(files.has("/out/a.csv")).toBe(false);
  });
});
