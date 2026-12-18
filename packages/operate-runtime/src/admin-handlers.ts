import type { RoleName } from "@crossengin/auth";
import { getHeader, type ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";

import { TenantSettingsSchema, settingsRevision, type SettingsStore } from "./settings.js";
import type { EntityStore } from "./store.js";
import { resolveTaxJurisdiction } from "./tax-determination.js";

export interface AdminContext {
  readonly settingsStore: SettingsStore;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Roles permitted to read/write tenant settings. Fail-closed: empty ⇒ nobody. */
  readonly adminRoles: ReadonlySet<RoleName>;
  /**
   * Where `finance.defaultTaxJurisdiction` is checked on save (ADR-0480, ADR-0432 Q5): present only
   * when the manifest declares the jurisdiction entity, since a deployment with none has nothing the
   * code could name and the posting never resolves it either. Absent, the setting is saved as before.
   */
  readonly taxJurisdictions?: {
    readonly store: Pick<EntityStore, "listPage">;
    readonly entity: string;
  };
}

function json(status: number, body: unknown, headers?: Record<string, string>): HandlerOutput {
  return headers === undefined ? { kind: "json", status, body } : { kind: "json", status, headers, body };
}

/** The strong entity tag a settings document is served under: its revision, quoted (RFC 9110 §8.8.3). */
export function settingsEtag(revision: string): string {
  return `"${revision}"`;
}

/**
 * What a `PUT`'s `If-Match` asks for (RFC 9110 §13.1.1): `null` with no header (an unconditional
 * replacement, which is what `PUT` has always been here and what a script written against it sends),
 * `"any"` for `*`, the revisions it names, or `"malformed"`. A weak tag (`W/"…"`) never matches,
 * because `If-Match` uses the strong comparison and this server issues no weak tags.
 */
export function parseIfMatch(header: string | null): null | "any" | "malformed" | readonly string[] {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === "*") return "any";
  const tags = trimmed.split(",").map((t) => t.trim());
  const out: string[] = [];
  for (const tag of tags) {
    if (/^W\/"[^"]*"$/.test(tag)) continue;
    const m = /^"([0-9a-f]{1,64})"$/.exec(tag);
    if (m === null) return "malformed";
    out.push(m[1]!);
  }
  return out;
}

function authorize(ctx: AdminContext, principal: ResolvedPrincipal | null): string | null {
  const tenantId = principal?.tenantId ?? null;
  if (tenantId === null) return null;
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  const roles = [primaryRole, ...(secondaryRoles ?? [])];
  return roles.some((r) => ctx.adminRoles.has(r as RoleName)) ? tenantId : "";
}

export function buildAdminSettingsReadHandler(ctx: AdminContext): Handler {
  return async ({ principal }) => {
    const tenantId = authorize(ctx, principal);
    if (tenantId === null) return json(401, { error: "tenant_required" });
    if (tenantId === "") return json(403, { error: "forbidden", detail: "admin role required" });
    const settings = await ctx.settingsStore.get(tenantId);
    return json(200, settings, { etag: settingsEtag(settingsRevision(settings)) });
  };
}

export function buildAdminSettingsUpdateHandler(ctx: AdminContext): Handler {
  return async ({ principal, parsedBody, request }) => {
    const tenantId = authorize(ctx, principal);
    if (tenantId === null) return json(401, { error: "tenant_required" });
    if (tenantId === "") return json(403, { error: "forbidden", detail: "admin role required" });
    const parsed = TenantSettingsSchema.safeParse(parsedBody ?? {});
    if (!parsed.success) {
      return json(400, { error: "invalid_settings", detail: parsed.error.issues });
    }
    // The code is resolved by the function the posting resolves it with, so a value saved here is
    // one the first `send` can use. Before this a typo saved with a 200 and surfaced only at the
    // first invoice, as a 409 naming a setting the admin had already left the page for.
    const jurisdiction = parsed.data.finance?.defaultTaxJurisdiction?.trim();
    if (ctx.taxJurisdictions !== undefined && jurisdiction !== undefined && jurisdiction.length > 0) {
      const found = await resolveTaxJurisdiction(ctx.taxJurisdictions.store, tenantId, jurisdiction, ctx.taxJurisdictions.entity);
      if (found === null) {
        return json(422, {
          error: "tax_jurisdiction_unresolved",
          detail:
            `finance.defaultTaxJurisdiction '${jurisdiction}' names no single active ${ctx.taxJurisdictions.entity} ` +
            `in this tenant; create it first, correct the code, or leave the setting unset`,
        });
      }
    }
    const updatedBy = principal?.principalId ?? null;
    // `PUT` replaces the whole document, so a save from a page loaded before someone else's change —
    // another administrator's, or the starter chart filling the finance account codes (ADR-0465) —
    // would erase that change without anyone being told. A caller that sends the revision it read in
    // `If-Match` is told instead (412) and nothing is written (ADR-0546). The console always sends
    // it; a caller that sends none keeps the unconditional replacement `PUT` has always been.
    const precondition = parseIfMatch(getHeader(request, "if-match"));
    if (precondition === "malformed") {
      return json(400, {
        error: "invalid_if_match",
        detail: 'If-Match must be "*" or one or more quoted revisions as GET /v1/admin/settings served them in ETag',
      });
    }
    if (precondition === null || precondition === "any") {
      const written = await ctx.settingsStore.put(tenantId, parsed.data, updatedBy);
      return json(200, written, { etag: settingsEtag(settingsRevision(written)) });
    }
    let outcome: Awaited<ReturnType<SettingsStore["replaceIfRevision"]>> | null = null;
    for (const expected of precondition) {
      outcome = await ctx.settingsStore.replaceIfRevision(tenantId, parsed.data, expected, updatedBy);
      if (outcome.written) break;
    }
    if (outcome === null || !outcome.written) {
      const currentRevision =
        outcome !== null && !outcome.written ? outcome.currentRevision : settingsRevision(await ctx.settingsStore.get(tenantId));
      return json(412, {
        error: "settings_changed",
        detail:
          "the settings were changed after you loaded them (by another administrator, or by the starter chart " +
          "filling account codes); nothing was saved — reload, re-apply your changes and save again",
        currentRevision,
      });
    }
    return json(200, outcome.settings, { etag: settingsEtag(outcome.revision) });
  };
}
