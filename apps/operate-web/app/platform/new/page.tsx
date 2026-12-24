"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Topbar } from "@/components/Topbar";
import { createTenant, PlatformError, TENANT_REGIONS, TENANT_TIERS } from "@/lib/platform";
import { tr, trn } from "@/lib/i18n";

// Mirrors of the server's vocabularies. The authority is
// apps/operate-server/src/platform-tenants.ts (TENANT_TIERS, TENANT_REGIONS and SLUG_RE): its body
// schema is `.strict()` over those enums, so any other value here is a 400 on every submit, which is
// what this page did until the lists were copied from the server rather than invented.
const TIERS = TENANT_TIERS;
const REGIONS = TENANT_REGIONS;

const SLUG_RE = /^[a-z][a-z0-9-]{1,48}$/;

export default function NewTenantPage() {
  const router = useRouter();
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [tier, setTier] = useState<string>("small");
  const [region, setRegion] = useState<string>("eu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ slug?: string; name?: string }>({});

  async function submit() {
    const errs: { slug?: string; name?: string } = {};
    const s = slug.trim();
    const n = name.trim();
    if (s === "") errs.slug = tr("platformNew.slugRequired");
    else if (!SLUG_RE.test(s)) errs.slug = tr("platformNew.n249CharactersLowercaseLetter");
    if (n === "") errs.name = tr("platformNew.nameRequired");
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      setError(tr("common.pleaseFixHighlightedFields"));
      return;
    }

    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      const tenant = await createTenant({ slug: s, name: n, tier, region });
      router.push(`/platform/${encodeURIComponent(tenant.id)}`);
    } catch (e) {
      if (e instanceof PlatformError && e.status === 409) {
        // Duplicate slug — flag the field so the fix is obvious.
        setFieldErrors({ slug: e.message || "That slug is already taken." });
        setError(tr("platformNew.tenantSlugAlreadyExists"));
      } else if (e instanceof PlatformError && e.status === 400) {
        setError(e.message || tr("platformNew.tenantDetailsWereRejected"));
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
      setBusy(false);
    }
  }

  return (
    <>
      <Topbar title={tr("common.newTenant")} subtitle={tr("platformNew.provisionWorkspace")} />
      <div className="mx-auto max-w-xl px-8 py-6">
        <Link href="/platform" className="mb-4 inline-block text-sm text-ink-muted hover:text-ink">
          {tr("common.platform")}
        </Link>

        <div className="card p-6">
          <div className="space-y-5">
            <div>
              <label htmlFor="tenant-slug" className="label">
                {trn("platformNew.slug", { span: <span className="text-brand-600">*</span> })}
              </label>
              <input
                id="tenant-slug"
                className="field"
                placeholder="acme-corp"
                value={slug}
                aria-invalid={fieldErrors.slug !== undefined}
                onChange={(e) => {
                  setSlug(e.target.value);
                  setFieldErrors((p) => ({ ...p, slug: undefined }));
                }}
              />
              {fieldErrors.slug ? (
                <p className="mt-1 text-xs text-red-600">{fieldErrors.slug}</p>
              ) : (
                <p className="mt-1 text-xs text-ink-faint">
                  {tr("platformNew.uniqueUrlSafeIdentifierUsed")}
                </p>
              )}
            </div>

            <div>
              <label htmlFor="tenant-name" className="label">
                {trn("platformNew.name", { span: <span className="text-brand-600">*</span> })}
              </label>
              <input
                id="tenant-name"
                className="field"
                placeholder={tr("platformNew.acmeCorporation")}
                value={name}
                aria-invalid={fieldErrors.name !== undefined}
                onChange={(e) => {
                  setName(e.target.value);
                  setFieldErrors((p) => ({ ...p, name: undefined }));
                }}
              />
              {fieldErrors.name && <p className="mt-1 text-xs text-red-600">{fieldErrors.name}</p>}
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label htmlFor="tenant-tier" className="label">
                  {tr("common.tier")}
                </label>
                <select
                  id="tenant-tier"
                  className="field"
                  value={tier}
                  onChange={(e) => setTier(e.target.value)}
                >
                  {TIERS.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label()}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="tenant-region" className="label">
                  {tr("common.region")}
                </label>
                <select
                  id="tenant-region"
                  className="field"
                  value={region}
                  onChange={(e) => setRegion(e.target.value)}
                >
                  {REGIONS.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label()}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {error && <p className="mt-4 text-sm text-brand-600">{error}</p>}

          <div className="mt-6 flex gap-3">
            <button onClick={() => void submit()} disabled={busy} className="btn-primary">
              {busy ? tr("common.creating") : tr("platformNew.createTenant")}
            </button>
            <Link href="/platform" className="btn-ghost">
              {tr("common.cancel")}
            </Link>
          </div>
        </div>
      </div>
    </>
  );
}
