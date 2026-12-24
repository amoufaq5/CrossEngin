import type { RoleName } from "@crossengin/auth";
import { isResolvableTimeZone } from "@crossengin/data-lineage";
import { getHeader, type ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";

import type {
  OpenApiRouteDescription,
  OpenApiRouteHeader,
  OpenApiRouteRefusal,
} from "./openapi.js";
import type { JsonSchema } from "./openapi-schema.js";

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
  return headers === undefined
    ? { kind: "json", status, body }
    : { kind: "json", status, headers, body };
}

/** The strong entity tag a settings document is served under: its revision, quoted (RFC 9110 §8.8.3). */
export function settingsEtag(revision: string): string {
  return `"${revision}"`;
}

/**
 * What a `PUT`'s `If-Match` asks for (RFC 9110 §13.1.1): `null` with no header (refused 428 since
 * ADR-0553 — see {@link buildAdminSettingsUpdateHandler}), `"any"` for `*`, the revisions it names, or
 * `"malformed"`. A weak tag (`W/"…"`) never matches, because `If-Match` uses the strong comparison and
 * this server issues no weak tags.
 */
export function parseIfMatch(
  header: string | null,
): null | "any" | "malformed" | readonly string[] {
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
    // `PUT` replaces the whole document, so a save from a page loaded before someone else's change —
    // another administrator's, or the starter chart filling the finance account codes (ADR-0465) —
    // would erase that change without anyone being told. The caller says which document its body
    // replaces, in `If-Match`, and is told instead (412) when that is not the document stored now
    // (ADR-0546). Since ADR-0553 saying it is required: a `PUT` with no `If-Match` is 428 and writes
    // nothing, because a body built from no read at all is the blind overwrite this exists to stop —
    // the caller that genuinely means "replace whatever is there" says so with `If-Match: *`. Checked
    // before the body, so a script missing the header learns that first rather than after fixing a
    // body the server would still not write.
    const precondition = parseIfMatch(getHeader(request, "if-match"));
    if (precondition === null) {
      return json(428, {
        error: "if_match_required",
        detail:
          "PUT /v1/admin/settings replaces the whole settings document, so it must say which document it " +
          'replaces: send If-Match with the ETag GET /v1/admin/settings served, or If-Match: "*" to replace ' +
          "whatever is stored now; nothing was saved",
      });
    }
    if (precondition === "malformed") {
      return json(400, {
        error: "invalid_if_match",
        detail:
          'If-Match must be "*" or one or more quoted revisions as GET /v1/admin/settings served them in ETag',
      });
    }
    const parsed = TenantSettingsSchema.safeParse(parsedBody ?? {});
    if (!parsed.success) {
      return json(400, { error: "invalid_settings", detail: parsed.error.issues });
    }
    // A zone the deadline clock cannot read is refused here rather than at the first data subject's
    // request (ADR-0600): an Article 12(3) deadline is counted on this zone's calendar, and one that
    // cannot be resolved would be counted in UTC instead. Checked on the write only — a stored value
    // from before this rule is read back as it is and counted in UTC, said where it is used, because a
    // refinement on the read would turn the whole settings document unreadable over one field.
    const zone = parsed.data.defaults?.timezone;
    if (zone !== undefined && zone.trim().length > 0 && !isResolvableTimeZone(zone)) {
      return json(422, {
        error: "timezone_unresolvable",
        detail:
          `defaults.timezone ${JSON.stringify(zone)} is not an IANA time zone this server can resolve ` +
          "(for example Asia/Dubai or Europe/Berlin); nothing was saved",
      });
    }
    // The code is resolved by the function the posting resolves it with, so a value saved here is
    // one the first `send` can use. Before this a typo saved with a 200 and surfaced only at the
    // first invoice, as a 409 naming a setting the admin had already left the page for.
    const jurisdiction = parsed.data.finance?.defaultTaxJurisdiction?.trim();
    if (
      ctx.taxJurisdictions !== undefined &&
      jurisdiction !== undefined &&
      jurisdiction.length > 0
    ) {
      const found = await resolveTaxJurisdiction(
        ctx.taxJurisdictions.store,
        tenantId,
        jurisdiction,
        ctx.taxJurisdictions.entity,
      );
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
    if (precondition === "any") {
      const written = await ctx.settingsStore.put(tenantId, parsed.data, updatedBy);
      return json(200, written, { etag: settingsEtag(settingsRevision(written)) });
    }
    let outcome: Awaited<ReturnType<SettingsStore["replaceIfRevision"]>> | null = null;
    for (const expected of precondition) {
      outcome = await ctx.settingsStore.replaceIfRevision(
        tenantId,
        parsed.data,
        expected,
        updatedBy,
      );
      if (outcome.written) break;
    }
    if (outcome === null || !outcome.written) {
      const currentRevision =
        outcome !== null && !outcome.written
          ? outcome.currentRevision
          : settingsRevision(await ctx.settingsStore.get(tenantId));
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

/** The settings write's operation id, which the API description keys its refusals by. */
export const ADMIN_SETTINGS_UPDATE_OPERATION_ID = "admin.settings.update";
/** The settings read's operation id. */
export const ADMIN_SETTINGS_READ_OPERATION_ID = "admin.settings.read";

/**
 * The settings document's top level, derived from `TenantSettingsSchema`'s own shape so a section
 * added there is described here with no second list (ADR-0559). Each section is named and typed as an
 * object, and the nested fields are not enumerated: the sections are themselves zod schemas this
 * module would otherwise restate by hand, which is the copy that drifts. `additionalProperties: false`
 * because the schema is `.strict()` — a body naming another section is the 400 `invalid_settings`.
 */
export function tenantSettingsJsonSchema(): JsonSchema {
  return {
    type: "object",
    description:
      "The tenant's settings document. Every section is optional; an absent section is unset. The fields " +
      "inside each section are validated on save and are not enumerated here.",
    properties: Object.fromEntries(
      Object.keys(TenantSettingsSchema.shape).map((key) => [key, { type: "object" }]),
    ),
    additionalProperties: false,
  };
}

/** The `ETag` both settings operations send on a 200: the stored document's revision, quoted. */
const SETTINGS_ETAG_HEADER: OpenApiRouteHeader = {
  name: "ETag",
  description:
    "The revision of the settings document this response carries, as a strong entity tag. Send it back in " +
    "`If-Match` on the next `PUT` so the save is refused (412) if the settings changed in between.",
  required: true,
  schema: { type: "string", pattern: '^"[0-9a-f]{32}"$' },
};

/**
 * What the two settings routes answer on success and the headers they read and set, for the API
 * description (ADR-0559). Before this the document described them by their denials alone, so the
 * `If-Match` a `PUT` must carry (428 without it, ADR-0553) and the `ETag` it must echo were nowhere a
 * generated client could learn them.
 */
export const ADMIN_SETTINGS_ROUTE_DESCRIPTIONS: Readonly<
  Record<"read" | "update", OpenApiRouteDescription>
> = {
  read: {
    success: {
      status: "200",
      description: "The tenant's settings document, as stored.",
      content: { mediaType: "application/json", schema: tenantSettingsJsonSchema() },
      headers: [SETTINGS_ETAG_HEADER],
    },
  },
  update: {
    success: {
      status: "200",
      description: "The settings document as now stored.",
      content: { mediaType: "application/json", schema: tenantSettingsJsonSchema() },
      headers: [SETTINGS_ETAG_HEADER],
    },
    requestBody: {
      required: true,
      mediaType: "application/json",
      schema: tenantSettingsJsonSchema(),
    },
    requestHeaders: [
      {
        name: "If-Match",
        description:
          "The `ETag` a `GET` served, naming the document this save replaces (one or more, comma-separated), " +
          "or `*` to replace whatever is stored. Required: a save without it is refused 428 `if_match_required` " +
          "and writes nothing. A weak tag never matches.",
        required: true,
        schema: { type: "string", minLength: 1 },
      },
    ],
  },
};

/**
 * The refusals `PUT /v1/admin/settings` answers beyond the 401 and 403 every operation declares, for
 * the API description (ADR-0553). Declared here, beside the handler that writes each code, so the
 * document names what the route answers rather than describing it by its denials alone. The 422 is
 * declared only where the handler can produce it — where the manifest has jurisdictions to check.
 */
export function adminSettingsUpdateRefusals(input: {
  readonly jurisdictionsChecked: boolean;
}): readonly OpenApiRouteRefusal[] {
  return [
    {
      status: "428",
      code: "if_match_required",
      sentence:
        "The request carried no `If-Match`. A save replaces the whole document, so it must name the " +
        "revision it replaces — the `ETag` GET served — or `*` to replace whatever is stored; nothing was saved.",
    },
    {
      status: "400",
      code: "invalid_if_match",
      sentence:
        "`If-Match` is neither `*` nor quoted revisions as GET served them; nothing was saved.",
    },
    {
      status: "400",
      code: "invalid_settings",
      sentence:
        "The body is not a valid settings document; `detail` lists the issues and nothing was saved.",
      properties: { detail: { type: "array", items: { type: "object" } } },
    },
    {
      status: "412",
      code: "settings_changed",
      sentence:
        "The settings changed after the revision `If-Match` names was read; nothing was saved. Reload, " +
        "re-apply the change and save with the new `ETag`.",
      properties: { currentRevision: { type: "string" } },
    },
    {
      status: "422",
      code: "timezone_unresolvable",
      sentence:
        "`defaults.timezone` is not an IANA time zone this server can resolve; deadlines are counted on that zone's calendar, so nothing was saved.",
    },
    ...(input.jurisdictionsChecked
      ? [
          {
            status: "422",
            code: "tax_jurisdiction_unresolved",
            sentence:
              "`finance.defaultTaxJurisdiction` names no single active tax jurisdiction in this tenant; nothing was saved.",
          } satisfies OpenApiRouteRefusal,
        ]
      : []),
  ];
}
