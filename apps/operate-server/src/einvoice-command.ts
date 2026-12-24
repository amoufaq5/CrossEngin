import { createNodePgConnection, parsePgEnvConfig, type PgConnection } from "@crossengin/kernel-pg";
import { PostgresSettingsStore } from "@crossengin/operate-runtime-pg";

import type { FetchLike } from "./einvoice-clients.js";
import { etaOnboardCommand, etaOnboardHelpText } from "./einvoice-eta-command.js";
import { EinvoiceRefused } from "./einvoice-mapping.js";
import {
  EINVOICE_CERTIFICATE_WARN_DAYS,
  EINVOICE_ENVIRONMENTS,
  einvoiceCertificateStanding,
  resolveEinvoiceSecret,
  type EinvoiceEnvironment,
} from "./einvoice-model.js";
import { EinvoiceService } from "./einvoice-service.js";
import { PostgresEinvoiceStore } from "./einvoice-store.js";

/**
 * `operate-server einvoice <action>` (ADR-0530, ADR-0531): the operator's side of e-invoicing.
 *
 *   onboard-zatca   key, CSR, compliance CSID (OTP from ZATCA_OTP), compliance checks, production CSID
 *   register-asp    a UAE unit: the ASP's endpoint, with its token from EINVOICE_ASP_TOKEN
 *   renew-zatca     a renewed production CSID for the active Saudi unit (OTP from ZATCA_OTP), ADR-0539
 *   onboard-eta     an Egyptian unit: ETA client credentials and a signer, checked (einvoice-eta-command.ts)
 *   status          the tenant's active unit, its chain head and when its certificate expires
 *   submit-pending  submit the tenant's pending documents now, as the scheduled job would
 *
 * Every secret comes from the environment and never from argv (ADR-0301): `EINVOICE_SECRET` seals what
 * is stored, `ZATCA_OTP` is the portal's one-time password, `EINVOICE_ASP_TOKEN` the ASP's credential.
 */

export const einvoiceHelpText = `usage: operate-server einvoice <action> --tenant <uuid> [options]

actions:
  onboard-zatca   --unit <id> --environment sandbox|simulation|production --endpoint <url>
                  --common-name <cn> --serial "1-<provider>|2-<model>|3-<serial>"
                  --branch <name or 10-digit TIN> --invoice-types 1100|1000|0100
                  --location <national short address> --industry <business category>
                  (ZATCA_OTP: the one-time password from the FATOORA portal)
  register-asp    --unit <id> --environment sandbox|simulation|production --endpoint <url>
                  (EINVOICE_ASP_TOKEN: the accredited service provider's API token)
  renew-zatca     --common-name <cn> --branch <name or TIN> --invoice-types 1100|1000|0100
                  --location <national short address> --industry <business category>
                  [--serial <the unit's EGS serial>]
                  renews the active Saudi unit's production CSID with a new key; the chain continues
                  (ZATCA_OTP: a fresh one-time password from the FATOORA portal)
  status          [--warn-days <n>]  exits 1 when the certificate expires within n days (default 30)
  submit-pending

common: --schema <meta schema> --format human|json
env:    EINVOICE_SECRET (required), PG* connection variables
`;

export class EinvoiceCommandUsage extends Error {}

export interface EinvoiceCommandOptions {
  readonly action: "onboard-zatca" | "register-asp" | "renew-zatca" | "status" | "submit-pending";
  readonly tenantId: string;
  readonly unitId: string | null;
  readonly environment: EinvoiceEnvironment | null;
  readonly endpoint: string | null;
  readonly commonName: string | null;
  readonly serial: string | null;
  readonly branch: string | null;
  readonly invoiceTypes: string;
  readonly location: string | null;
  readonly industry: string | null;
  readonly schema: string | null;
  readonly format: "human" | "json";
  readonly warnDays: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An endpoint is https, or http to a loopback host (the local fakes). */
export function isAcceptableEinvoiceEndpoint(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

export function parseEinvoiceArgs(argv: readonly string[]): EinvoiceCommandOptions {
  const action = argv[0];
  if (
    action !== "onboard-zatca" &&
    action !== "register-asp" &&
    action !== "renew-zatca" &&
    action !== "status" &&
    action !== "submit-pending"
  ) {
    throw new EinvoiceCommandUsage(`unknown einvoice action ${JSON.stringify(action ?? "")}`);
  }
  const values = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i] ?? "";
    const value = argv[i + 1];
    if (!flag.startsWith("--") || value === undefined)
      throw new EinvoiceCommandUsage(`expected --flag value, got ${JSON.stringify(flag)}`);
    const known = [
      "--tenant",
      "--unit",
      "--environment",
      "--endpoint",
      "--common-name",
      "--serial",
      "--branch",
      "--invoice-types",
      "--location",
      "--industry",
      "--schema",
      "--format",
      "--warn-days",
    ];
    if (!known.includes(flag)) throw new EinvoiceCommandUsage(`unknown argument: ${flag}`);
    values.set(flag, value);
  }
  const tenantId = values.get("--tenant");
  if (tenantId === undefined || !UUID.test(tenantId))
    throw new EinvoiceCommandUsage("--tenant <uuid> is required");
  const environment = values.get("--environment") ?? null;
  if (environment !== null && !(EINVOICE_ENVIRONMENTS as readonly string[]).includes(environment)) {
    throw new EinvoiceCommandUsage("--environment must be sandbox, simulation or production");
  }
  const format = values.get("--format") ?? "human";
  if (format !== "human" && format !== "json")
    throw new EinvoiceCommandUsage("--format must be human or json");
  const warnRaw = values.get("--warn-days");
  const warnDays = warnRaw === undefined ? EINVOICE_CERTIFICATE_WARN_DAYS : Number(warnRaw);
  if (!Number.isInteger(warnDays) || warnDays < 1 || warnDays > 3650)
    throw new EinvoiceCommandUsage("--warn-days must be a whole number of days, 1 to 3650");
  const opts: EinvoiceCommandOptions = {
    action,
    tenantId: tenantId.toLowerCase(),
    unitId: values.get("--unit") ?? null,
    environment: environment as EinvoiceEnvironment | null,
    endpoint: values.get("--endpoint") ?? null,
    commonName: values.get("--common-name") ?? null,
    serial: values.get("--serial") ?? null,
    branch: values.get("--branch") ?? null,
    invoiceTypes: values.get("--invoice-types") ?? "1100",
    location: values.get("--location") ?? null,
    industry: values.get("--industry") ?? null,
    schema: values.get("--schema") ?? null,
    format,
    warnDays,
  };
  if (action === "onboard-zatca" || action === "register-asp") {
    const required: [string, string | null][] = [
      ["--unit", opts.unitId],
      ["--environment", opts.environment],
      ["--endpoint", opts.endpoint],
    ];
    if (action === "onboard-zatca") {
      required.push(
        ["--common-name", opts.commonName],
        ["--serial", opts.serial],
        ["--branch", opts.branch],
        ["--location", opts.location],
        ["--industry", opts.industry],
      );
    }
    const missing = required.filter(([, v]) => v === null).map(([f]) => f);
    if (missing.length > 0) throw new EinvoiceCommandUsage(`${action} needs ${missing.join(", ")}`);
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(opts.unitId!))
      throw new EinvoiceCommandUsage("--unit must be lowercase letters, digits and hyphens");
    if (!isAcceptableEinvoiceEndpoint(opts.endpoint!))
      throw new EinvoiceCommandUsage(
        "--endpoint must be an https URL (http only to a loopback host)",
      );
  }
  if (action === "renew-zatca") {
    // The unit, its environment and its endpoint are the active unit's own: a renewal names the same
    // device on the same portal, so those flags would only be a way to get them wrong.
    for (const flag of ["--unit", "--environment", "--endpoint"]) {
      if (values.has(flag))
        throw new EinvoiceCommandUsage(`renew-zatca renews the active unit; ${flag} is not taken`);
    }
    const required: [string, string | null][] = [
      ["--common-name", opts.commonName],
      ["--branch", opts.branch],
      ["--location", opts.location],
      ["--industry", opts.industry],
    ];
    const missing = required.filter(([, v]) => v === null).map(([f]) => f);
    if (missing.length > 0)
      throw new EinvoiceCommandUsage(`renew-zatca needs ${missing.join(", ")}`);
  }
  return opts;
}

export interface EinvoiceCommandIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly connect?: () => PgConnection;
  readonly fetch?: FetchLike;
}

export async function einvoiceCommand(
  argv: readonly string[],
  io: EinvoiceCommandIo,
): Promise<number> {
  if (argv[0] === undefined || argv[0] === "--help" || argv[0] === "help") {
    io.stdout(`${einvoiceHelpText}\n${etaOnboardHelpText}`);
    return 0;
  }
  // Egypt (ADR-0545): its own parser, because ETA's onboarding takes other facts than ZATCA's.
  if (argv[0] === "onboard-eta") return etaOnboardCommand(argv, io);
  let opts: EinvoiceCommandOptions;
  try {
    opts = parseEinvoiceArgs(argv);
  } catch (err) {
    if (err instanceof EinvoiceCommandUsage) {
      io.stderr(`error: ${err.message}\n\n${einvoiceHelpText}`);
      return 2;
    }
    throw err;
  }
  const secret = resolveEinvoiceSecret(io.env);
  if (!secret.ok) {
    io.stderr(`error: ${secret.detail}\n`);
    return 2;
  }
  const conn = (io.connect ?? (() => createNodePgConnection(parsePgEnvConfig())))();
  const out = (value: unknown, human: string): void =>
    io.stdout(opts.format === "json" ? `${JSON.stringify(value, null, 2)}\n` : `${human}\n`);
  try {
    const store = new PostgresEinvoiceStore(conn, {
      ...(opts.schema !== null ? { schema: opts.schema } : {}),
      onUnreadable: (row) =>
        io.stderr(
          `[einvoice] a stored document ${row.identity ?? "(unidentified)"} could not be read: ${row.detail}\n`,
        ),
    });
    const service = new EinvoiceService({
      store,
      secret: secret.secret,
      fetch: io.fetch ?? ((url, init) => fetch(url, init)),
    });
    if (opts.action === "status") {
      const unit = await store.activeUnit(opts.tenantId);
      const standing =
        unit === null
          ? null
          : einvoiceCertificateStanding(unit.certificate, new Date(), opts.warnDays);
      const certificateLine =
        standing === null
          ? ""
          : standing.state === "valid"
            ? `\n  certificate valid until ${standing.notAfter} (${standing.daysLeft.toString()} days)`
            : standing.state === "expiring"
              ? `\n  WARNING: the certificate expires ${standing.notAfter}, in ${standing.daysLeft.toString()} day(s); renew it with 'operate-server einvoice renew-zatca' before then`
              : `\n  WARNING: the certificate expired ${standing.notAfter}; nothing can be signed or submitted until it is renewed ('operate-server einvoice renew-zatca')`;
      out(
        unit === null
          ? { unit: null }
          : {
              unit: {
                unitId: unit.unitId,
                jurisdiction: unit.jurisdiction,
                environment: unit.environment,
                status: unit.status,
                lastIcv: unit.lastIcv,
              },
              certificate: standing,
            },
        unit === null
          ? "no active e-invoicing unit"
          : `unit ${unit.unitId}: ${unit.jurisdiction} ${unit.environment}, ${unit.status}, last ICV ${unit.lastIcv.toString()}${certificateLine}`,
      );
      // Non-zero when the certificate needs attention, so a cron job running `status` is an alarm.
      return standing !== null && standing.state !== "valid" ? 1 : 0;
    }
    if (opts.action === "submit-pending") {
      const r = await service.submitPending(opts.tenantId);
      out(
        r,
        `examined ${r.examined.toString()}: ${JSON.stringify(r.byStatus)}${r.overdue > 0 ? `; ${r.overdue.toString()} past the reporting window` : ""}`,
      );
      return r.overdue > 0 ? 1 : 0;
    }
    if (opts.action === "register-asp") {
      const token = io.env["EINVOICE_ASP_TOKEN"];
      if (token === undefined || token === "") {
        io.stderr("error: EINVOICE_ASP_TOKEN is not set\n");
        return 2;
      }
      const unit = await service.registerAspUnit({
        tenantId: opts.tenantId,
        unitId: opts.unitId!,
        environment: opts.environment!,
        endpoint: opts.endpoint!,
        token,
        createdBy: "operator:cli",
      });
      out(
        { unit: { unitId: unit.unitId, jurisdiction: unit.jurisdiction, status: unit.status } },
        `registered UAE unit ${unit.unitId} (${unit.status})`,
      );
      return 0;
    }
    const otp = io.env["ZATCA_OTP"];
    if (otp === undefined || !/^[0-9]{6}$/.test(otp)) {
      io.stderr(
        "error: ZATCA_OTP must hold the six-digit one-time password from the FATOORA portal\n",
      );
      return 2;
    }
    const settings = await new PostgresSettingsStore(conn, opts.schema ?? undefined).get(
      opts.tenantId,
    );
    if (opts.action === "renew-zatca") {
      const renewed = await service.renewZatcaUnit({
        tenantId: opts.tenantId,
        otp,
        settings,
        csr: {
          commonName: opts.commonName!,
          ...(opts.serial !== null ? { serialNumber: opts.serial } : {}),
          organizationUnit: opts.branch!,
          invoiceTypes: opts.invoiceTypes,
          location: opts.location!,
          industry: opts.industry!,
        },
      });
      out(
        {
          unit: {
            unitId: renewed.unit.unitId,
            status: renewed.unit.status,
            lastIcv: renewed.unit.lastIcv,
          },
          previous: renewed.previous,
          current: renewed.current,
          pendingUnderOldCertificate: renewed.pendingUnderOldCertificate,
        },
        [
          `unit ${renewed.unit.unitId}: production CSID renewed; certificate valid until ${renewed.current?.notAfter ?? "(unreadable)"}`,
          `  the chain continues from ICV ${renewed.unit.lastIcv.toString()}`,
          ...(renewed.pendingUnderOldCertificate > 0
            ? [
                `  ${renewed.pendingUnderOldCertificate.toString()} pending document(s) signed under the expired certificate will be submitted with the renewed CSID`,
              ]
            : []),
        ].join("\n"),
      );
      return 0;
    }
    const result = await service.onboardZatcaUnit({
      tenantId: opts.tenantId,
      unitId: opts.unitId!,
      environment: opts.environment!,
      endpoint: opts.endpoint!,
      otp,
      settings,
      csr: {
        commonName: opts.commonName!,
        serialNumber: opts.serial!,
        organizationUnit: opts.branch!,
        invoiceTypes: opts.invoiceTypes,
        location: opts.location!,
        industry: opts.industry!,
      },
      createdBy: "operator:cli",
    });
    out(
      {
        unit: {
          unitId: result.unit.unitId,
          status: result.unit.status,
          environment: result.unit.environment,
        },
        checks: result.checks,
      },
      [
        `unit ${result.unit.unitId}: ${result.unit.status} (${result.unit.environment})`,
        ...result.checks.map((c) => `  compliance check ${c.document}: ${c.result}`),
      ].join("\n"),
    );
    return 0;
  } catch (err) {
    if (err instanceof EinvoiceRefused) {
      io.stderr(`refused: ${err.code}: ${err.detail}\n`);
      return 1;
    }
    throw err;
  } finally {
    await conn.close();
  }
}
