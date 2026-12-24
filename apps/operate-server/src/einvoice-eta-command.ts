import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";

import { signEtaCades, verifyEtaCades } from "@crossengin/einvoicing";
import { createNodePgConnection, parsePgEnvConfig, type PgConnection } from "@crossengin/kernel-pg";
import { PostgresSettingsStore } from "@crossengin/operate-runtime-pg";

import type { FetchLike } from "./einvoice-clients.js";
import { isAcceptableEinvoiceEndpoint, type EinvoiceCommandIo } from "./einvoice-command.js";
import { EtaClient, EtaIdentityRefused } from "./einvoice-eta-client.js";
import { ETA_ENDPOINTS, RemoteEtaSigner, type EtaUnitCredentials } from "./einvoice-eta.js";
import { resolveEinvoiceSecret, sealEinvoiceSecret } from "./einvoice-model.js";
import { PostgresEinvoiceStore } from "./einvoice-store.js";

/**
 * `operate-server einvoice onboard-eta` (ADR-0545): registers a tenant's ERP system with the Egyptian
 * Tax Authority as an e-invoicing unit.
 *
 * ETA has no onboarding API: the taxpayer registers the ERP system on the ETA portal and is given a
 * client id and secret, and obtains a signing certificate (an eSeal, usually on a USB token) from an
 * Egyptian certification authority. So this command checks what it is given rather than obtaining it —
 * it logs in to ETA's identity service with the credentials (proving them), signs a probe and verifies
 * the signature (proving the key and certificate match), requires the certificate to name the seller's
 * registration number when it names one — and then stores the unit active, every secret sealed.
 *
 * Secrets come from the environment only (ADR-0301): `ETA_CLIENT_SECRET`, and either `ETA_SIGNING_KEY`
 * (a PKCS#8 PEM key held in this deployment) or `ETA_SIGNER_TOKEN` with `--signer-url` (a signing
 * service beside the token). The certificate is public and is read from `--certificate-file`.
 */

export const etaOnboardHelpText = `usage: operate-server einvoice onboard-eta --tenant <uuid> --unit <id> --environment sandbox|production
                                          --client-id <id> --certificate-file <path> [--signer-url <url>]
                                          [--endpoint <api url>] [--identity-endpoint <url>]
  sandbox is ETA's preproduction system. The certificate file holds the signing certificate
  (PEM, or base64 DER). Environment:
    ETA_CLIENT_SECRET   the ERP system's client secret from the ETA portal (required)
    ETA_SIGNING_KEY     the signing key, PKCS#8 PEM, when it is held by this deployment
    ETA_SIGNER_TOKEN    the signing service's bearer token, with --signer-url, when it is not
`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Usage extends Error {}

interface Opts {
  readonly tenantId: string;
  readonly unitId: string;
  readonly environment: "sandbox" | "production";
  readonly clientId: string;
  readonly certificateFile: string;
  readonly signerUrl: string | null;
  readonly endpoint: string;
  readonly identityEndpoint: string;
  readonly schema: string | null;
  readonly format: "human" | "json";
}

function parse(argv: readonly string[]): Opts {
  const values = new Map<string, string>();
  const known = [
    "--tenant",
    "--unit",
    "--environment",
    "--client-id",
    "--certificate-file",
    "--signer-url",
    "--endpoint",
    "--identity-endpoint",
    "--schema",
    "--format",
  ];
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i] ?? "";
    const value = argv[i + 1];
    if (!known.includes(flag) || value === undefined)
      throw new Usage(`unknown or incomplete argument: ${flag}`);
    values.set(flag, value);
  }
  const tenantId = values.get("--tenant");
  if (tenantId === undefined || !UUID.test(tenantId))
    throw new Usage("--tenant <uuid> is required");
  const env = values.get("--environment");
  if (env !== "sandbox" && env !== "production")
    throw new Usage("--environment must be sandbox (ETA preproduction) or production");
  const unitId = values.get("--unit") ?? "";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(unitId))
    throw new Usage("--unit must be lowercase letters, digits and hyphens");
  const clientId = values.get("--client-id") ?? "";
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(clientId))
    throw new Usage("--client-id <the ERP system's client id> is required");
  const certificateFile = values.get("--certificate-file");
  if (certificateFile === undefined) throw new Usage("--certificate-file <path> is required");
  const endpoint = values.get("--endpoint") ?? ETA_ENDPOINTS[env].api;
  const identityEndpoint = values.get("--identity-endpoint") ?? ETA_ENDPOINTS[env].identity;
  const signerUrl = values.get("--signer-url") ?? null;
  for (const [flag, url] of [
    ["--endpoint", endpoint],
    ["--identity-endpoint", identityEndpoint],
    ["--signer-url", signerUrl],
  ] as const) {
    if (url !== null && !isAcceptableEinvoiceEndpoint(url))
      throw new Usage(`${flag} must be an https URL (http only to a loopback host)`);
  }
  const format = values.get("--format") ?? "human";
  if (format !== "human" && format !== "json") throw new Usage("--format must be human or json");
  return {
    tenantId: tenantId.toLowerCase(),
    unitId,
    environment: env,
    clientId,
    certificateFile,
    signerUrl,
    endpoint,
    identityEndpoint,
    schema: values.get("--schema") ?? null,
    format,
  };
}

/** A certificate from PEM or base64 DER, as base64 DER; refused when it does not parse as X.509. */
export function readCertificateText(text: string): string {
  const pem = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(text);
  const b64 = (pem !== null ? pem[1]! : text).replace(/\s+/g, "");
  const der = Buffer.from(b64, "base64");
  new X509Certificate(der); // throws when it is not a certificate
  return der.toString("base64");
}

export async function etaOnboardCommand(
  argv: readonly string[],
  io: EinvoiceCommandIo & { readonly readFile?: (path: string) => string },
): Promise<number> {
  let opts: Opts;
  try {
    opts = parse(argv);
  } catch (err) {
    if (err instanceof Usage) {
      io.stderr(`error: ${err.message}\n\n${etaOnboardHelpText}`);
      return 2;
    }
    throw err;
  }
  const secret = resolveEinvoiceSecret(io.env);
  if (!secret.ok) {
    io.stderr(`error: ${secret.detail}\n`);
    return 2;
  }
  const clientSecret = io.env["ETA_CLIENT_SECRET"];
  if (clientSecret === undefined || clientSecret === "") {
    io.stderr(
      "error: ETA_CLIENT_SECRET is not set (the ERP system's client secret from the ETA portal)\n",
    );
    return 2;
  }
  const signingKey = io.env["ETA_SIGNING_KEY"];
  const signerToken = io.env["ETA_SIGNER_TOKEN"];
  if ((signingKey === undefined || signingKey === "") === (opts.signerUrl === null)) {
    io.stderr(
      "error: give exactly one signer: ETA_SIGNING_KEY (a key held here) or --signer-url with ETA_SIGNER_TOKEN\n",
    );
    return 2;
  }
  if (opts.signerUrl !== null && (signerToken === undefined || signerToken === "")) {
    io.stderr("error: --signer-url needs ETA_SIGNER_TOKEN\n");
    return 2;
  }
  let certificate: string;
  try {
    certificate = readCertificateText(
      (io.readFile ?? ((p: string) => readFileSync(p, "utf8")))(opts.certificateFile),
    );
  } catch (err) {
    io.stderr(
      `error: --certificate-file does not hold an X.509 certificate (${err instanceof Error ? err.message : String(err)})\n`,
    );
    return 2;
  }
  const fetchFn: FetchLike = io.fetch ?? ((url, init) => fetch(url, init));
  const conn: PgConnection = (io.connect ?? (() => createNodePgConnection(parsePgEnvConfig())))();
  const out = (value: unknown, human: string): void =>
    io.stdout(opts.format === "json" ? `${JSON.stringify(value, null, 2)}\n` : `${human}\n`);
  try {
    const settings = await new PostgresSettingsStore(conn, opts.schema ?? undefined).get(
      opts.tenantId,
    );
    const rin = settings.einvoicing?.eta?.registrationNumber;
    if (rin === undefined) {
      io.stderr(
        "refused: einvoice_seller_incomplete: set this tenant's Egyptian e-invoicing settings (einvoicing.eta) first\n",
      );
      return 1;
    }
    // 1. The credentials: a token from ETA's identity service.
    try {
      await new EtaClient(
        opts.endpoint,
        opts.identityEndpoint,
        { clientId: opts.clientId, clientSecret },
        fetchFn,
      ).accessToken();
    } catch (err) {
      if (err instanceof EtaIdentityRefused) {
        io.stderr(`refused: einvoice_credentials_refused: ${err.message}\n`);
        return 1;
      }
      throw err;
    }
    // 2. The signer: a probe signed and verified, under the certificate given.
    const probe = `"PROBE""crossengin-eta-onboarding-${opts.unitId}"`;
    let signature: string;
    if (signingKey !== undefined && signingKey !== "") {
      try {
        signature = signEtaCades(
          probe,
          {
            privateKey: createPrivateKey(signingKey),
            certificate: new Uint8Array(Buffer.from(certificate, "base64")),
          },
          new Date(),
        );
      } catch (err) {
        io.stderr(
          `error: ETA_SIGNING_KEY is not a usable RSA private key (${err instanceof Error ? err.message : String(err)})\n`,
        );
        return 2;
      }
    } else {
      try {
        signature = await new RemoteEtaSigner(opts.signerUrl!, signerToken!, fetchFn).sign(probe);
      } catch (err) {
        io.stderr(
          `refused: einvoice_signer_unreachable: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return 1;
      }
    }
    const check = verifyEtaCades(signature, probe);
    if (!check.valid || check.certificate !== certificate) {
      io.stderr(
        `refused: einvoice_signature_invalid: the signer's probe signature does not verify under the certificate given (${[...check.problems, ...(check.certificate !== certificate ? ["certificate_differs"] : [])].join(", ")})\n`,
      );
      return 1;
    }
    if (check.registrationNumber !== null && check.registrationNumber !== rin) {
      io.stderr(
        `refused: einvoice_signature_invalid: the certificate names taxpayer ${check.registrationNumber}, and this tenant is ${rin}\n`,
      );
      return 1;
    }
    // 3. The unit, every secret sealed.
    const store = new PostgresEinvoiceStore(conn, {
      ...(opts.schema !== null ? { schema: opts.schema } : {}),
      onUnreadable: (row) =>
        io.stderr(
          `[einvoice] a stored row ${row.identity ?? "(unidentified)"} could not be read: ${row.detail}\n`,
        ),
    });
    const creds: EtaUnitCredentials = {
      clientId: opts.clientId,
      clientSecret,
      identityUrl: opts.identityEndpoint,
      ...(opts.signerUrl !== null ? { signer: { url: opts.signerUrl, token: signerToken! } } : {}),
    };
    const created = await store.createUnit({
      tenantId: opts.tenantId,
      unitId: opts.unitId,
      jurisdiction: "EG",
      environment: opts.environment,
      status: "onboarding",
      endpoint: opts.endpoint,
      egsSerial: null,
      privateKeySealed:
        signingKey !== undefined && signingKey !== ""
          ? sealEinvoiceSecret(
              secret.secret,
              opts.tenantId,
              opts.unitId,
              "private_key",
              createPrivateKey(signingKey).export({ format: "pem", type: "pkcs8" }).toString(),
            )
          : null,
      aspCredentialsSealed: null,
      createdBy: "operator:cli",
    });
    if (created === null) {
      io.stderr(
        `refused: einvoice_unit_exists: unit ${opts.unitId} already exists for this tenant\n`,
      );
      return 1;
    }
    let active;
    try {
      active = await store.updateUnitCredentials(opts.tenantId, opts.unitId, {
        status: "active",
        certificate,
        complianceTokenSealed: null,
        productionTokenSealed: sealEinvoiceSecret(
          secret.secret,
          opts.tenantId,
          opts.unitId,
          "production_token",
          JSON.stringify(creds),
        ),
      });
    } catch (err) {
      // One active unit per tenant (uq_einvoice_units_one_active): the new one stays `onboarding`.
      if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505") {
        io.stderr(
          `refused: einvoice_unit_exists: this tenant already has an active e-invoicing unit; unit ${opts.unitId} was left onboarding\n`,
        );
        return 1;
      }
      throw err;
    }
    if (active === null) throw new Error(`unit ${opts.unitId} disappeared during onboarding`);
    out(
      {
        unit: {
          unitId: active.unitId,
          jurisdiction: active.jurisdiction,
          environment: active.environment,
          status: active.status,
        },
        certificateRin: check.registrationNumber,
      },
      `registered Egyptian unit ${active.unitId} (${active.environment}, ${active.status}); certificate names ${check.organizationIdentifier ?? "no registration number"}`,
    );
    return 0;
  } finally {
    await conn.close();
  }
}
