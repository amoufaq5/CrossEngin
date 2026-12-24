"use client";

import { useCallback, useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import {
  deleteSamlProvider,
  generateSamlSpKeys,
  getSamlProvider,
  getSamlServiceProvider,
  parseDomainList,
  putSamlProvider,
  retirePreviousSamlEncryptionKey,
  type SamlCertificateView,
  type SamlProviderView,
  type SamlServiceProviderUrls,
} from "@/lib/saml-admin";
import { tr, uiIntlTag } from "@/lib/i18n";

// Settings → SAML sign-in (ADR-0576). A workspace administrator holding `--saml-admin-role` gives
// their identity provider the two URLs shown here, then pastes that provider's metadata (or its three
// facts). What is accepted — certificates, metadata, the SSO URL — is the server's judgement; this
// page shows its answers. ADR-0581: the service provider's own signing and encryption keys are
// generated and sealed by the server (this page sees only their certificates), a workspace may refuse
// assertions sent in the clear, and sign-out reaches the identity provider when it has a logout URL.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

function when(iso: string): string {
  return new Date(iso).toLocaleString(uiIntlTag());
}

function UrlRow({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs font-semibold uppercase tracking-wider text-ink-faint">{label}</div>
      <code className="block break-all rounded-lg bg-surface-soft p-2 font-mono text-xs text-ink">
        {value}
      </code>
    </div>
  );
}

function certificateLine(c: SamlCertificateView): string {
  return "unusable" in c
    ? tr("adminSaml.certificateUnusable", { reason: c.unusable })
    : tr("adminSaml.certificateLine", {
        fingerprint: c.sha256Fingerprint,
        until: when(c.notAfter),
      });
}

function CurrentProvider({ provider }: { provider: SamlProviderView }) {
  return (
    <div className="space-y-3 rounded-xl border border-line bg-white p-4">
      <div className="text-sm font-semibold text-ink">{tr("adminSaml.currentHeading")}</div>
      <UrlRow label={tr("adminSaml.idpEntityId")} value={provider.idpEntityId} />
      <UrlRow label={tr("adminSaml.ssoUrl")} value={provider.ssoUrl} />
      <div>
        <div className="text-xs font-semibold uppercase tracking-wider text-ink-faint">
          {tr("adminSaml.certificates")}
        </div>
        <ul className="mt-1 space-y-1">
          {provider.certificates.map((c, i) => (
            <li key={i} className="break-all font-mono text-xs text-ink">
              {certificateLine(c)}
            </li>
          ))}
        </ul>
      </div>
      <div className="text-sm text-ink">
        <span className="font-semibold">{tr("adminSaml.allowedDomains")}:</span>{" "}
        {provider.allowedEmailDomains.join(", ")}
      </div>
      {provider.sloUrl != null && (
        <UrlRow label={tr("adminSaml.idpSloUrl")} value={provider.sloUrl} />
      )}
      <div className="text-sm text-ink">
        {provider.requireEncryptedAssertions === true
          ? tr("adminSaml.encryptionRequired")
          : tr("adminSaml.encryptionOptional")}
      </div>
      <div className="text-sm text-ink-muted">
        {provider.enabled ? tr("adminSaml.enabled") : tr("adminSaml.disabled")}
        {provider.updatedAt !== null && (
          <> · {tr("adminSaml.updated", { when: when(provider.updatedAt) })}</>
        )}
      </div>
    </div>
  );
}

function ServiceProviderKeys({
  provider,
  onChanged,
}: {
  provider: SamlProviderView;
  onChanged: (msg: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keys = provider.spKeys ?? null;
  const act = (run: () => Promise<unknown>, done: string): void => {
    setBusy(true);
    setError(null);
    run()
      .then(() => onChanged(done))
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };
  const generate = (): void => {
    if (keys !== null && !window.confirm(tr("adminSaml.rotateConfirm"))) return;
    act(
      generateSamlSpKeys,
      keys === null ? tr("adminSaml.keysGenerated") : tr("adminSaml.keysRotated"),
    );
  };
  const retire = (): void => {
    if (!window.confirm(tr("adminSaml.retireConfirm"))) return;
    act(retirePreviousSamlEncryptionKey, tr("adminSaml.previousRetired"));
  };
  return (
    <div className="space-y-3 rounded-xl border border-line bg-white p-4">
      <div className="text-sm font-semibold text-ink">{tr("adminSaml.keysHeading")}</div>
      <p className="text-xs text-ink-muted">{tr("adminSaml.keysIntro")}</p>
      {keys === null ? (
        <p className="text-sm text-ink-muted">{tr("adminSaml.keysNone")}</p>
      ) : (
        <ul className="space-y-1 break-all font-mono text-xs text-ink">
          <li>
            <span className="font-sans font-semibold">{tr("adminSaml.keySigning")}:</span>{" "}
            {certificateLine(keys.signing)}
          </li>
          <li>
            <span className="font-sans font-semibold">{tr("adminSaml.keyEncryption")}:</span>{" "}
            {certificateLine(keys.encryption)}
          </li>
          {keys.previousEncryption !== null && (
            <li>
              <span className="font-sans font-semibold">
                {tr("adminSaml.keyPreviousEncryption")}:
              </span>{" "}
              {certificateLine(keys.previousEncryption)}
            </li>
          )}
        </ul>
      )}
      {keys !== null && keys.previousEncryption !== null && (
        <p className="text-xs text-ink-muted">{tr("adminSaml.previousNote")}</p>
      )}
      {error !== null && <p className="text-sm text-red-700">{error}</p>}
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          disabled={busy}
          className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
          onClick={generate}
        >
          {keys === null ? tr("adminSaml.generateKeys") : tr("adminSaml.rotateKeys")}
        </button>
        {keys !== null && keys.previousEncryption !== null && (
          <button
            type="button"
            disabled={busy}
            className="text-sm font-medium text-red-700 underline"
            onClick={retire}
          >
            {tr("adminSaml.retirePrevious")}
          </button>
        )}
      </div>
    </div>
  );
}

function ConfigureForm({
  provider,
  onSaved,
}: {
  provider: SamlProviderView | null;
  onSaved: (msg: string) => void;
}) {
  const [mode, setMode] = useState<"metadata" | "manual">("metadata");
  const [metadataXml, setMetadataXml] = useState("");
  const [idpEntityId, setIdpEntityId] = useState(provider?.idpEntityId ?? "");
  const [ssoUrl, setSsoUrl] = useState(provider?.ssoUrl ?? "");
  const [certificate, setCertificate] = useState("");
  const [domains, setDomains] = useState(provider?.allowedEmailDomains.join(", ") ?? "");
  const [enabled, setEnabled] = useState(provider?.enabled ?? true);
  const [requireEncrypted, setRequireEncrypted] = useState(
    provider?.requireEncryptedAssertions === true,
  );
  const [sloUrl, setSloUrl] = useState(provider?.sloUrl ?? "");
  const hasKeys = (provider?.spKeys ?? null) !== null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ready =
    parseDomainList(domains).length > 0 &&
    (mode === "metadata"
      ? metadataXml.trim() !== ""
      : idpEntityId.trim() !== "" && ssoUrl.trim() !== "" && certificate.trim() !== "");

  const submit = (): void => {
    setBusy(true);
    setError(null);
    const allowedEmailDomains = parseDomainList(domains);
    // A blank logout URL keeps whatever the metadata declares; by hand, blank clears it.
    const logout = sloUrl.trim();
    const options = {
      requireEncryptedAssertions: requireEncrypted,
      ...(logout !== "" ? { sloUrl: logout } : mode === "manual" ? { sloUrl: null } : {}),
    };
    const body =
      mode === "metadata"
        ? { metadataXml, allowedEmailDomains, enabled, ...options }
        : {
            idpEntityId: idpEntityId.trim(),
            ssoUrl: ssoUrl.trim(),
            certificates: [certificate.trim()],
            allowedEmailDomains,
            enabled,
            ...options,
          };
    putSamlProvider(body)
      .then(() => {
        setMetadataXml("");
        setCertificate("");
        onSaved(tr("adminSaml.saved"));
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const field = "w-full rounded-lg border border-line px-3 py-1.5 text-sm";
  return (
    <div className="space-y-3 rounded-xl border border-line bg-white p-4">
      <div className="text-sm font-semibold text-ink">{tr("adminSaml.formHeading")}</div>
      <div className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="saml-mode"
            checked={mode === "metadata"}
            onChange={() => setMode("metadata")}
          />
          {tr("adminSaml.useMetadata")}
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="saml-mode"
            checked={mode === "manual"}
            onChange={() => setMode("manual")}
          />
          {tr("adminSaml.useManual")}
        </label>
      </div>
      {mode === "metadata" ? (
        <label className="block text-sm">
          <span className="label">{tr("adminSaml.metadataXml")}</span>
          <textarea
            className={`${field} h-40 font-mono text-xs`}
            dir="ltr"
            value={metadataXml}
            onChange={(e) => setMetadataXml(e.target.value)}
          />
        </label>
      ) : (
        <>
          <label className="block text-sm">
            <span className="label">{tr("adminSaml.idpEntityId")}</span>
            <input
              className={`${field} font-mono`}
              dir="ltr"
              value={idpEntityId}
              onChange={(e) => setIdpEntityId(e.target.value)}
            />
          </label>
          <label className="block text-sm">
            <span className="label">{tr("adminSaml.ssoUrl")}</span>
            <input
              className={`${field} font-mono`}
              dir="ltr"
              value={ssoUrl}
              onChange={(e) => setSsoUrl(e.target.value)}
            />
          </label>
          <label className="block text-sm">
            <span className="label">{tr("adminSaml.certificatePem")}</span>
            <textarea
              className={`${field} h-32 font-mono text-xs`}
              dir="ltr"
              value={certificate}
              onChange={(e) => setCertificate(e.target.value)}
            />
          </label>
        </>
      )}
      <label className="block text-sm">
        <span className="label">{tr("adminSaml.allowedDomains")}</span>
        <input
          className={`${field} font-mono`}
          dir="ltr"
          value={domains}
          onChange={(e) => setDomains(e.target.value)}
        />
        <span className="text-xs text-ink-muted">{tr("adminSaml.domainsHint")}</span>
      </label>
      <label className="block text-sm">
        <span className="label">{tr("adminSaml.idpSloUrl")}</span>
        <input
          className={`${field} font-mono`}
          dir="ltr"
          value={sloUrl}
          onChange={(e) => setSloUrl(e.target.value)}
        />
        <span className="text-xs text-ink-muted">{tr("adminSaml.sloUrlHint")}</span>
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        {tr("adminSaml.enableCheckbox")}
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={requireEncrypted}
          disabled={!hasKeys && !requireEncrypted}
          onChange={(e) => setRequireEncrypted(e.target.checked)}
        />
        <span>
          {tr("adminSaml.requireEncryptionCheckbox")}
          {!hasKeys && (
            <span className="block text-xs text-ink-muted">
              {tr("adminSaml.requireEncryptionNeedsKeys")}
            </span>
          )}
        </span>
      </label>
      {error !== null && <p className="text-sm text-red-700">{error}</p>}
      <button
        type="button"
        disabled={busy || !ready}
        className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
        onClick={submit}
      >
        {busy ? tr("adminSaml.saving") : tr("adminSaml.save")}
      </button>
    </div>
  );
}

export default function SamlSettingsPage() {
  const [sp, setSp] = useState<SamlServiceProviderUrls | null>(null);
  const [provider, setProvider] = useState<SamlProviderView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [notServed, setNotServed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  const load = useCallback(() => {
    Promise.all([getSamlServiceProvider(), getSamlProvider()])
      .then(([urls, current]) => {
        setSp(urls);
        setProvider(current);
        setLoaded(true);
        setError(null);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && (e.status === 404 || e.status === 403)) setNotServed(true);
        else setError(sentence(e));
      });
  }, []);
  useEffect(load, [load]);

  const remove = (): void => {
    if (!window.confirm(tr("adminSaml.removeConfirm"))) return;
    deleteSamlProvider()
      .then(() => {
        setNotice(tr("adminSaml.removed"));
        setVersion((v) => v + 1);
        load();
      })
      .catch((e: unknown) => setError(sentence(e)));
  };

  return (
    <div>
      <Topbar title={tr("adminSaml.title")} subtitle={tr("adminSaml.subtitle")} />
      <div className="mx-auto max-w-4xl space-y-4 p-4 sm:p-6">
        {notServed && <p className="text-sm text-ink-muted">{tr("adminSaml.notServed")}</p>}
        {error !== null && <p className="text-sm text-red-700">{error}</p>}
        {notice !== null && <p className="text-sm text-emerald-700">{notice}</p>}
        {loaded && sp !== null && (
          <>
            <p className="text-sm text-ink-muted">{tr("adminSaml.intro")}</p>
            <div className="space-y-3 rounded-xl border border-line bg-white p-4">
              <div className="text-sm font-semibold text-ink">{tr("adminSaml.spHeading")}</div>
              <UrlRow label={tr("adminSaml.spEntityId")} value={sp.entityId} />
              <UrlRow label={tr("adminSaml.spAcsUrl")} value={sp.acsUrl} />
              <UrlRow label={tr("adminSaml.spMetadataUrl")} value={sp.metadataUrl} />
              {sp.sloUrl !== undefined && (provider?.spKeys ?? null) !== null && (
                <UrlRow label={tr("adminSaml.spSloUrl")} value={sp.sloUrl} />
              )}
              <p className="text-xs text-ink-muted">{tr("adminSaml.spNote")}</p>
            </div>
            {provider === null ? (
              <p className="text-sm text-ink-muted">{tr("adminSaml.none")}</p>
            ) : (
              <>
                <CurrentProvider provider={provider} />
                <ServiceProviderKeys
                  provider={provider}
                  onChanged={(msg) => {
                    setNotice(msg);
                    setVersion((v) => v + 1);
                    load();
                  }}
                />
                <button
                  type="button"
                  className="text-sm font-medium text-red-700 underline"
                  onClick={remove}
                >
                  {tr("adminSaml.remove")}
                </button>
              </>
            )}
            <ConfigureForm
              key={`${version}:${provider?.updatedAt ?? "none"}:${provider?.spKeys?.generatedAt ?? "nokeys"}`}
              provider={provider}
              onSaved={(msg) => {
                setNotice(msg);
                setVersion((v) => v + 1);
                load();
              }}
            />
          </>
        )}
      </div>
    </div>
  );
}
