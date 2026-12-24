import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { PostgresSamlProviderStore } from "./saml-provider-store.js";

const TENANT = "0190f000-0000-7000-8000-000000000001";
const OTHER = "0190f000-0000-7000-8000-000000000002";
const USER_A = "0190f000-0000-7000-8000-0000000000a1";
const USER_B = "0190f000-0000-7000-8000-0000000000b2";
const IDP = "https://idp.example.test/saml";
const REQ = `_${"a".repeat(40)}`;

interface RequestRow {
  tenant: string;
  requestId: string;
  bindingHash: string;
  fingerprint: string;
  expiresAt: Date;
  consumedAt: Date | null;
}

const KEY_COLUMNS = [
  "sp_signing_certificate",
  "sp_signing_key_sealed",
  "sp_encryption_certificate",
  "sp_encryption_key_sealed",
  "sp_previous_encryption_certificate",
  "sp_previous_encryption_key_sealed",
  "sp_keys_generated_at",
] as const;

function keysOf(row: Record<string, unknown> | undefined): Record<string, unknown> {
  return Object.fromEntries(KEY_COLUMNS.map((c) => [c, row?.[c] ?? null]));
}

/**
 * Models the three tables' isolation policy rather than recording blindly: a statement issued with
 * no tenant context, or another tenant's, sees no row and may write none — what the confined serving
 * role gets — so a store that forgot `withTenantContext` fails here.
 */
function fakeConn(now: () => Date = () => new Date("2026-12-23T12:00:00Z")) {
  const contexts: (string | null)[] = [];
  const providers = new Map<string, Record<string, unknown>>();
  const links: {
    tenant: string;
    idp: string;
    nameId: string;
    user: string;
    format?: unknown;
    sessionIndex?: unknown;
  }[] = [];
  const requests: RequestRow[] = [];
  let context: string | null = null;
  const query = async <T>(text: string, params: readonly unknown[] = []) => {
    assertBindArity(text, params);
    const out = (rows: unknown[], rowCount = rows.length) => ({ rows: rows as T[], rowCount });
    if (text.includes("set_config")) {
      context = String(params[0]);
      return out([], 1);
    }
    contexts.push(context);
    const visible = context === params[0];
    if (/^UPDATE meta\.tenant_saml_providers SET idp_entity_id/.test(text)) {
      const row = visible ? providers.get(String(params[0])) : undefined;
      if (row === undefined) return out([]);
      if (params[7] === true && row["sp_encryption_key_sealed"] == null)
        throw new Error("23514 encryption_needs_key_check");
      Object.assign(row, {
        idp_entity_id: params[1],
        sso_url: params[2],
        certificates: params[3],
        allowed_email_domains: params[4],
        enabled: params[5],
        updated_by: params[6],
        require_encrypted_assertions: params[7],
        slo_url: params[8],
        updated_at: now(),
      });
      return out([row]);
    }
    if (/^INSERT INTO meta\.tenant_saml_providers/.test(text)) {
      if (!visible) throw new Error("42501 new row violates row-level security policy");
      // Postgres checks a table CHECK against the proposed INSERT row before ON CONFLICT resolves it,
      // and that row names no keys — modelled, because a fake that skipped it hid a live 500.
      if (params[7] === true) throw new Error("23514 encryption_needs_key_check");
      const row = {
        tenant_id: params[0],
        idp_entity_id: params[1],
        sso_url: params[2],
        certificates: params[3],
        allowed_email_domains: params[4],
        enabled: params[5],
        updated_at: now(),
        updated_by: params[6],
        require_encrypted_assertions: params[7],
        slo_url: params[8],
        // ON CONFLICT keeps the keys: carried over from the stored row.
        ...keysOf(providers.get(String(params[0]))),
      };
      providers.set(String(params[0]), row);
      return out([row]);
    }
    if (
      /^UPDATE meta\.tenant_saml_providers SET sp_previous_encryption_certificate = COALESCE/.test(
        text,
      )
    ) {
      const row = visible ? providers.get(String(params[0])) : undefined;
      if (row === undefined) return out([]);
      row["sp_previous_encryption_certificate"] =
        row["sp_encryption_certificate"] ?? row["sp_previous_encryption_certificate"] ?? null;
      row["sp_previous_encryption_key_sealed"] =
        row["sp_encryption_key_sealed"] ?? row["sp_previous_encryption_key_sealed"] ?? null;
      row["sp_signing_certificate"] = params[1];
      row["sp_signing_key_sealed"] = params[2];
      row["sp_encryption_certificate"] = params[3];
      row["sp_encryption_key_sealed"] = params[4];
      row["sp_keys_generated_at"] = now();
      return out([row]);
    }
    if (
      /^UPDATE meta\.tenant_saml_providers SET sp_previous_encryption_certificate = NULL/.test(text)
    ) {
      const row = visible ? providers.get(String(params[0])) : undefined;
      if (row === undefined) return out([]);
      row["sp_previous_encryption_certificate"] = null;
      row["sp_previous_encryption_key_sealed"] = null;
      return out([row]);
    }
    if (/^UPDATE meta\.tenant_saml_subjects SET name_id_format/.test(text)) {
      const hit = visible
        ? links.find(
            (l) =>
              l.tenant === params[0] &&
              l.idp === params[1] &&
              l.nameId === params[2] &&
              l.user === params[3],
          )
        : undefined;
      if (hit !== undefined) {
        hit.format = params[4];
        hit.sessionIndex = params[5];
      }
      return out([], hit === undefined ? 0 : 1);
    }
    if (
      /^SELECT name_id, name_id_format, session_index FROM meta\.tenant_saml_subjects/.test(text)
    ) {
      const hit = visible
        ? links.find((l) => l.tenant === params[0] && l.idp === params[1] && l.user === params[2])
        : undefined;
      return out(
        hit === undefined
          ? []
          : [
              {
                name_id: hit.nameId,
                name_id_format: hit.format ?? null,
                session_index: hit.sessionIndex ?? null,
              },
            ],
      );
    }
    if (/^SELECT tenant_id, idp_entity_id/.test(text)) {
      const row = visible ? providers.get(String(params[0])) : undefined;
      return out(row === undefined ? [] : [row]);
    }
    if (/^DELETE FROM meta\.tenant_saml_providers/.test(text)) {
      return out([], visible && providers.delete(String(params[0])) ? 1 : 0);
    }
    if (/^INSERT INTO meta\.tenant_saml_subjects/.test(text)) {
      if (!visible) throw new Error("42501");
      const [tenant, idp, nameId, user] = params.map(String) as [string, string, string, string];
      const clash = links.some(
        (l) => l.tenant === tenant && l.idp === idp && (l.nameId === nameId || l.user === user),
      );
      if (!clash) links.push({ tenant, idp, nameId, user });
      return out([], clash ? 0 : 1);
    }
    if (/^SELECT user_id FROM meta\.tenant_saml_subjects/.test(text)) {
      const hit = visible
        ? links.find((l) => l.tenant === params[0] && l.idp === params[1] && l.nameId === params[2])
        : undefined;
      return out(hit === undefined ? [] : [{ user_id: hit.user }]);
    }
    if (/^DELETE FROM meta\.tenant_saml_requests/.test(text)) {
      if (!visible) return out([], 0);
      const before = requests.length;
      const cutoff = now().getTime() - 86_400_000;
      for (let i = requests.length - 1; i >= 0; i--) {
        const r = requests[i];
        if (r !== undefined && r.tenant === params[0] && r.expiresAt.getTime() < cutoff)
          requests.splice(i, 1);
      }
      return out([], before - requests.length);
    }
    if (/^INSERT INTO meta\.tenant_saml_requests/.test(text)) {
      if (!visible) throw new Error("42501");
      if (requests.some((r) => r.tenant === params[0] && r.requestId === params[1]))
        throw new Error("23505");
      requests.push({
        tenant: String(params[0]),
        requestId: String(params[1]),
        bindingHash: String(params[2]),
        fingerprint: String(params[3]),
        expiresAt: new Date(String(params[4])),
        consumedAt: null,
      });
      return out([], 1);
    }
    if (/^SELECT binding_hash/.test(text)) {
      const r = visible
        ? requests.find((x) => x.tenant === params[0] && x.requestId === params[1])
        : undefined;
      return out(
        r === undefined
          ? []
          : [
              {
                binding_hash: r.bindingHash,
                provider_fingerprint: r.fingerprint,
                expires_at: r.expiresAt,
                consumed_at: r.consumedAt,
              },
            ],
      );
    }
    if (/^UPDATE meta\.tenant_saml_requests SET consumed_at/.test(text)) {
      const r = visible
        ? requests.find((x) => x.tenant === params[0] && x.requestId === params[1])
        : undefined;
      if (r === undefined || r.consumedAt !== null || r.expiresAt.getTime() <= now().getTime())
        return out([], 0);
      r.consumedAt = now();
      return out([], 1);
    }
    throw new Error(`unexpected statement: ${text}`);
  };
  const conn: PgConnection = {
    query,
    transaction: async <T>(fn: (tx: PgConnection) => Promise<T>) => {
      try {
        return await fn(conn);
      } finally {
        context = null;
      }
    },
    withAdvisoryLock: async () => {
      throw new Error("not used");
    },
    close: async () => undefined,
  };
  return { conn, contexts, providers, links, requests };
}

const write = {
  tenantId: TENANT,
  idpEntityId: IDP,
  ssoUrl: "https://idp.example.test/sso",
  certificates: ["MIIB"],
  allowedEmailDomains: ["example.test"],
  enabled: true,
  updatedBy: USER_A,
  requireEncryptedAssertions: false,
  sloUrl: null,
};

const keysWrite = (tag: string) => ({
  spSigningCertificate: `sign-cert-${tag}`,
  spSigningKeySealed: `sign-key-${tag}`,
  spEncryptionCertificate: `enc-cert-${tag}`,
  spEncryptionKeySealed: `enc-key-${tag}`,
  updatedBy: USER_A,
});

describe("PostgresSamlProviderStore (ADR-0576)", () => {
  it("writes and reads under the row's own tenant context, never unscoped", async () => {
    const f = fakeConn();
    const store = new PostgresSamlProviderStore(f.conn);
    expect(await store.put(write)).toMatchObject({
      tenantId: TENANT,
      idpEntityId: IDP,
      enabled: true,
    });
    expect(await store.get(TENANT)).toMatchObject({
      ssoUrl: "https://idp.example.test/sso",
      certificates: ["MIIB"],
    });
    expect(await store.get(OTHER)).toBeNull();
    expect(await store.remove(TENANT)).toBe(true);
    expect(await store.get(TENANT)).toBeNull();
    expect(f.contexts.every((c) => c === TENANT || c === OTHER)).toBe(true);
  });

  it("stores service-provider keys, keeps one previous encryption key on rotation, and keeps keys across a PUT (ADR-0581)", async () => {
    const f = fakeConn();
    const store = new PostgresSamlProviderStore(f.conn);
    expect(await store.setSpKeys(TENANT, keysWrite("1"))).toBeNull();
    await store.put(write);
    expect((await store.get(TENANT))?.spKeys).toBeNull();
    const first = await store.setSpKeys(TENANT, keysWrite("1"));
    expect(first?.spKeys).toMatchObject({
      spEncryptionCertificate: "enc-cert-1",
      spPreviousEncryptionCertificate: null,
    });
    const second = await store.setSpKeys(TENANT, keysWrite("2"));
    expect(second?.spKeys).toMatchObject({
      spSigningCertificate: "sign-cert-2",
      spEncryptionCertificate: "enc-cert-2",
      spPreviousEncryptionCertificate: "enc-cert-1",
      spPreviousEncryptionKeySealed: "enc-key-1",
    });
    // Requiring encryption on an existing row with keys: an INSERT … ON CONFLICT would be refused by the
    // CHECK against its proposed row, so the store updates in place.
    const reconfigured = await store.put({
      ...write,
      requireEncryptedAssertions: true,
      sloUrl: "https://idp.example.test/slo",
    });
    expect(reconfigured).toMatchObject({
      requireEncryptedAssertions: true,
      sloUrl: "https://idp.example.test/slo",
    });
    expect(reconfigured.spKeys?.spEncryptionCertificate).toBe("enc-cert-2");
    const retired = await store.retirePreviousEncryptionKey(TENANT, USER_A);
    expect(retired?.spKeys?.spPreviousEncryptionCertificate).toBeNull();
    expect(f.contexts.every((c) => c === TENANT)).toBe(true);
  });

  it("records and reads a subject's session for the link's own user only", async () => {
    const store = new PostgresSamlProviderStore(fakeConn().conn);
    await store.linkSubject(TENANT, IDP, "nid-1", USER_A);
    await store.recordSubjectSession({
      tenantId: TENANT,
      idpEntityId: IDP,
      nameId: "nid-1",
      userId: USER_B,
      nameIdFormat: "x",
      sessionIndex: "s0",
    });
    expect(await store.subjectSession(TENANT, IDP, USER_A)).toEqual({
      nameId: "nid-1",
      nameIdFormat: null,
      sessionIndex: null,
    });
    await store.recordSubjectSession({
      tenantId: TENANT,
      idpEntityId: IDP,
      nameId: "nid-1",
      userId: USER_A,
      nameIdFormat: "fmt",
      sessionIndex: "s1",
    });
    expect(await store.subjectSession(TENANT, IDP, USER_A)).toEqual({
      nameId: "nid-1",
      nameIdFormat: "fmt",
      sessionIndex: "s1",
    });
    expect(await store.subjectSession(OTHER, IDP, USER_A)).toBeNull();
    expect(await store.subjectSession(TENANT, IDP, USER_B)).toBeNull();
  });

  it("links a NameID once and refuses a second NameID for the same user", async () => {
    const store = new PostgresSamlProviderStore(fakeConn().conn);
    expect(await store.linkedUser(TENANT, IDP, "nid-1")).toBeNull();
    expect(await store.linkSubject(TENANT, IDP, "nid-1", USER_A)).toEqual({
      kind: "linked",
      userId: USER_A,
    });
    expect(await store.linkedUser(TENANT, IDP, "nid-1")).toBe(USER_A);
    expect(await store.linkSubject(TENANT, IDP, "nid-2", USER_A)).toEqual({
      kind: "user_linked_elsewhere",
    });
    expect(await store.linkSubject(TENANT, IDP, "nid-1", USER_A)).toEqual({
      kind: "linked",
      userId: USER_A,
    });
    expect(await store.linkSubject(TENANT, IDP, "nid-1", USER_B)).toEqual({
      kind: "user_linked_elsewhere",
    });
  });

  it("consumes a request once, and not after it expires", async () => {
    let clock = new Date("2026-12-23T12:00:00Z");
    const f = fakeConn(() => clock);
    const store = new PostgresSamlProviderStore(f.conn);
    const expiresAt = new Date(clock.getTime() + 600_000);
    await store.recordRequest({
      tenantId: TENANT,
      requestId: REQ,
      bindingHash: "b".repeat(43),
      providerFingerprint: "f".repeat(64),
      expiresAt,
    });
    expect(await store.issuedRequest(TENANT, REQ)).toMatchObject({
      bindingHash: "b".repeat(43),
      consumedAt: null,
    });
    expect(await store.issuedRequest(OTHER, REQ)).toBeNull();
    expect(await store.consumeRequest(OTHER, REQ)).toBe(false);
    expect(await store.consumeRequest(TENANT, REQ)).toBe(true);
    expect(await store.consumeRequest(TENANT, REQ)).toBe(false);
    expect((await store.issuedRequest(TENANT, REQ))?.consumedAt).not.toBeNull();

    const late = `_${"b".repeat(40)}`;
    await store.recordRequest({
      tenantId: TENANT,
      requestId: late,
      bindingHash: "b".repeat(43),
      providerFingerprint: "f".repeat(64),
      expiresAt,
    });
    clock = new Date(expiresAt.getTime() + 1);
    expect(await store.consumeRequest(TENANT, late)).toBe(false);
  });

  it("sweeps this tenant's requests that expired more than a day ago when it records one", async () => {
    let clock = new Date("2026-12-20T12:00:00Z");
    const f = fakeConn(() => clock);
    const store = new PostgresSamlProviderStore(f.conn);
    await store.recordRequest({
      tenantId: TENANT,
      requestId: REQ,
      bindingHash: "b".repeat(43),
      providerFingerprint: "f".repeat(64),
      expiresAt: new Date(clock.getTime() + 600_000),
    });
    clock = new Date("2026-12-23T12:00:00Z");
    await store.recordRequest({
      tenantId: TENANT,
      requestId: `_${"c".repeat(40)}`,
      bindingHash: "b".repeat(43),
      providerFingerprint: "f".repeat(64),
      expiresAt: new Date(clock.getTime() + 600_000),
    });
    expect(f.requests.map((r) => r.requestId)).toEqual([`_${"c".repeat(40)}`]);
  });

  it("refuses an invalid schema identifier", () => {
    expect(() => new PostgresSamlProviderStore(fakeConn().conn, { schema: "meta; drop" })).toThrow(
      /invalid schema/,
    );
  });
});
