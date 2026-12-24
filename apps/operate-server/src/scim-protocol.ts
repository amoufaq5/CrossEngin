import { z } from "zod";

import { normalizeEmail } from "./platform-users.js";

/**
 * The SCIM 2.0 wire format (RFC 7643 / RFC 7644) this deployment speaks to a company's identity
 * provider (ADR-0575), as pure functions: what a provider's request asks for, what a member looks
 * like on the wire, the error body, and the three discovery documents. Nothing here reads a store or
 * a clock; `scim-route.ts` holds the I/O.
 *
 * ## What is modelled, and what is ignored on purpose
 *
 * A User carries `userName`, `externalId`, `name.givenName` / `name.familyName` / `name.formatted`,
 * `displayName`, `emails` and `active`. A provider sends far more — Microsoft Entra ID maps `title`,
 * `preferredLanguage`, `phoneNumbers`, `addresses` and the enterprise extension's `department` and
 * `manager` by default — and an attribute this service does not keep is **ignored rather than
 * refused**: refusing would fail every Entra user on its default mapping, and RFC 7643 §7 lets a
 * service provider not support an attribute. `ServiceProviderConfig` and `Schemas` say exactly which
 * attributes are kept, so a provider (or the person reading its logs) can see the omission rather
 * than infer it. A **malformed** path is still a 400 `invalidPath`: ignoring that would hide a client
 * bug, where ignoring `title` hides nothing.
 *
 * A `password` is ignored for the same reason and one more: this service never sets a credential from
 * a directory. A provisioned person signs in through the company's OpenID Connect provider
 * (ADR-0490), whose whole precondition — a `meta.users` row and an active membership, never created by
 * a sign-in — is exactly what provisioning supplies, or with a password an operator sets.
 */

export const SCIM_BASE_PATH = "/scim/v2";
export const SCIM_CONTENT_TYPE = "application/scim+json; charset=utf-8";

export const SCIM_SCHEMA = {
  user: "urn:ietf:params:scim:schemas:core:2.0:User",
  listResponse: "urn:ietf:params:scim:api:messages:2.0:ListResponse",
  patchOp: "urn:ietf:params:scim:api:messages:2.0:PatchOp",
  error: "urn:ietf:params:scim:api:messages:2.0:Error",
  serviceProviderConfig: "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig",
  resourceType: "urn:ietf:params:scim:schemas:core:2.0:ResourceType",
  schema: "urn:ietf:params:scim:schemas:core:2.0:Schema",
} as const;

/** RFC 7644 §3.12's `scimType` values this service answers with. */
export const SCIM_ERROR_TYPES = [
  "invalidFilter",
  "uniqueness",
  "invalidSyntax",
  "invalidPath",
  "invalidValue",
  "mutability",
  "noTarget",
] as const;
export type ScimErrorType = (typeof SCIM_ERROR_TYPES)[number];

export interface ScimError {
  readonly status: number;
  readonly scimType: ScimErrorType | null;
  readonly detail: string;
}

export function scimError(
  status: number,
  scimType: ScimErrorType | null,
  detail: string,
): ScimError {
  return { status, scimType, detail };
}

/** The RFC 7644 §3.12 error body. `status` is a string on the wire, as the RFC's examples have it. */
export function scimErrorBody(err: ScimError): Record<string, unknown> {
  return {
    schemas: [SCIM_SCHEMA.error],
    status: err.status.toString(),
    ...(err.scimType !== null ? { scimType: err.scimType } : {}),
    detail: err.detail,
  };
}

/** Bounds on what is stored, matching the catalog's CHECKs so a 400 lands before the database raises. */
export const SCIM_LIMITS = {
  userName: 320,
  email: 320,
  externalId: 512,
  name: 200,
  displayName: 200,
  listMax: 200,
  listDefault: 100,
  patchOperations: 100,
} as const;

/** What a provider wants a member to be, after a create, a replace or a patch. */
export interface ScimDesired {
  readonly userName: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly givenName: string | null;
  readonly familyName: string | null;
  readonly externalId: string | null;
  readonly active: boolean;
}

/**
 * One group a person belongs to, as the User resource's read-only `groups` attribute carries it
 * (RFC 7643 §4.1.2, ADR-0602): `direct` for a group the person is in, `indirect` for a group one of
 * those sits inside, at any depth. Only this company's groups are ever listed.
 */
export interface ScimUserGroup {
  readonly id: string;
  readonly display: string;
  readonly type: "direct" | "indirect";
}

/** A company member as this service holds it, which `renderScimUser` turns into a SCIM User. */
export interface ScimMember {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly userStatus: string;
  readonly membershipStatus: string;
  /** The directory link, or nulls when the provider has not yet adopted this member. */
  readonly userName: string | null;
  readonly externalId: string | null;
  readonly givenName: string | null;
  readonly familyName: string | null;
  /** The secondary roles this company's groups gave the person (ADR-0580); empty when not adopted. */
  readonly groupRoles: readonly string[];
  readonly linked: boolean;
  readonly createdAt: string;
  readonly lastModified: string;
  /**
   * The person's groups in this company (ADR-0602), or absent when the reader did not ask for them
   * (`excludedAttributes=groups`), in which case the attribute is left out rather than sent empty.
   */
  readonly groups?: readonly ScimUserGroup[];
}

/**
 * `active` on the wire is the membership **and** the person: a membership the provider switched on
 * for a person the platform operator suspended is not access, and saying `true` there would claim a
 * sign-in the deployment refuses.
 */
export function memberIsActive(member: ScimMember): boolean {
  return member.membershipStatus === "active" && member.userStatus === "active";
}

/** The desired state a member's current SCIM view expresses — the starting point a PATCH edits. */
export function desiredFromMember(member: ScimMember): ScimDesired {
  return {
    userName: member.userName ?? member.email,
    email: member.email,
    displayName: member.displayName,
    givenName: member.givenName,
    familyName: member.familyName,
    externalId: member.externalId,
    active: memberIsActive(member),
  };
}

export function renderScimUser(member: ScimMember, origin: string): Record<string, unknown> {
  const name: Record<string, string> = {};
  if (member.givenName !== null) name["givenName"] = member.givenName;
  if (member.familyName !== null) name["familyName"] = member.familyName;
  if (member.displayName !== null) name["formatted"] = member.displayName;
  return {
    schemas: [SCIM_SCHEMA.user],
    id: member.userId,
    ...(member.externalId !== null ? { externalId: member.externalId } : {}),
    userName: member.userName ?? member.email,
    ...(Object.keys(name).length > 0 ? { name } : {}),
    ...(member.displayName !== null ? { displayName: member.displayName } : {}),
    emails: [{ value: member.email, type: "work", primary: true }],
    active: memberIsActive(member),
    // An empty list is left out: RFC 7644 §3.4.2 treats an unassigned and an empty multi-valued
    // attribute as the same state.
    ...(member.groups !== undefined && member.groups.length > 0
      ? {
          groups: member.groups.map((g) => ({
            value: g.id,
            $ref: `${origin}${SCIM_BASE_PATH}/Groups/${g.id}`,
            display: g.display,
            type: g.type,
          })),
        }
      : {}),
    meta: {
      resourceType: "User",
      created: member.createdAt,
      lastModified: member.lastModified,
      location: `${origin}${SCIM_BASE_PATH}/Users/${member.userId}`,
    },
  };
}

export function renderListResponse(
  resources: readonly Record<string, unknown>[],
  total: number,
  startIndex: number,
): Record<string, unknown> {
  return {
    schemas: [SCIM_SCHEMA.listResponse],
    totalResults: total,
    startIndex,
    itemsPerPage: resources.length,
    Resources: resources,
  };
}

/* --------------------------------------------------------------------------- reading a request */

const EMAIL = z.string().email();

function optionalText(value: unknown, max: number, what: string): string | null | ScimError {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return scimError(400, "invalidValue", `${what} must be a string`);
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.length > max)
    return scimError(400, "invalidValue", `${what} is longer than ${max.toString()} characters`);
  return trimmed;
}

function isScimError(v: unknown): v is ScimError {
  return typeof v === "object" && v !== null && "status" in v && "detail" in v && "scimType" in v;
}

/**
 * A SCIM boolean, which Microsoft Entra ID has historically sent as the **string** `"True"` /
 * `"False"` inside a PATCH. Anything else is not a boolean and is refused rather than guessed.
 */
export function scimBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "true") return true;
    if (v === "false") return false;
  }
  return null;
}

/** The address a User names: its primary email, else its first, else a `userName` that is an address. */
function pickEmail(emails: unknown, userName: string): string | ScimError {
  if (emails !== undefined && emails !== null) {
    if (!Array.isArray(emails)) return scimError(400, "invalidValue", "emails must be an array");
    const entries = emails.filter(
      (e): e is { value: unknown; primary?: unknown } =>
        typeof e === "object" && e !== null && "value" in e,
    );
    const chosen = entries.find((e) => scimBoolean(e.primary) === true) ?? entries[0];
    if (chosen !== undefined) {
      if (typeof chosen.value !== "string" || !EMAIL.safeParse(chosen.value.trim()).success) {
        return scimError(400, "invalidValue", "the user's email is not an address");
      }
      return normalizeEmail(chosen.value);
    }
  }
  if (EMAIL.safeParse(userName).success) return normalizeEmail(userName);
  return scimError(
    400,
    "invalidValue",
    "a user needs an email address: send one in emails, or a userName that is an address",
  );
}

function composeDisplayName(
  displayName: string | null,
  formatted: string | null,
  givenName: string | null,
  familyName: string | null,
): string | null {
  if (displayName !== null) return displayName;
  if (formatted !== null) return formatted.slice(0, SCIM_LIMITS.displayName);
  const joined = [givenName, familyName]
    .filter((p): p is string => p !== null)
    .join(" ")
    .trim();
  return joined === "" ? null : joined.slice(0, SCIM_LIMITS.displayName);
}

/**
 * A create's or a replace's body, read into what the provider wants. `active` absent means `true`:
 * a provider that creates a user and says nothing about it means a working account, which is what
 * every provider this was measured against sends explicitly anyway.
 */
export function readUserBody(body: unknown): ScimDesired | ScimError {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return scimError(400, "invalidSyntax", "the request body must be a SCIM User object");
  }
  const b = body as Record<string, unknown>;
  const userNameRaw = optionalText(b["userName"], SCIM_LIMITS.userName, "userName");
  if (isScimError(userNameRaw)) return userNameRaw;
  if (userNameRaw === null) return scimError(400, "invalidValue", "userName is required");
  const userName = userNameRaw.toLowerCase();
  const email = pickEmail(b["emails"], userName);
  if (isScimError(email)) return email;
  const nameObj = b["name"];
  const name =
    typeof nameObj === "object" && nameObj !== null && !Array.isArray(nameObj)
      ? (nameObj as Record<string, unknown>)
      : {};
  const givenName = optionalText(name["givenName"], SCIM_LIMITS.name, "name.givenName");
  if (isScimError(givenName)) return givenName;
  const familyName = optionalText(name["familyName"], SCIM_LIMITS.name, "name.familyName");
  if (isScimError(familyName)) return familyName;
  const formatted = optionalText(name["formatted"], 1000, "name.formatted");
  if (isScimError(formatted)) return formatted;
  const displayName = optionalText(b["displayName"], SCIM_LIMITS.displayName, "displayName");
  if (isScimError(displayName)) return displayName;
  const externalId = optionalText(b["externalId"], SCIM_LIMITS.externalId, "externalId");
  if (isScimError(externalId)) return externalId;
  let active = true;
  if (b["active"] !== undefined && b["active"] !== null) {
    const parsed = scimBoolean(b["active"]);
    if (parsed === null) return scimError(400, "invalidValue", "active must be a boolean");
    active = parsed;
  }
  return {
    userName,
    email,
    displayName: composeDisplayName(displayName, formatted, givenName, familyName),
    givenName,
    familyName,
    externalId,
    active,
  };
}

/* ------------------------------------------------------------------------------------- PATCH */

type MutableDesired = { -readonly [K in keyof ScimDesired]: ScimDesired[K] };

/**
 * The attribute paths a PATCH may name that this service keeps, lowercased (RFC 7643 §2.1: attribute
 * names are case-insensitive). The fully-qualified core-schema spelling is accepted too.
 */
const KEPT_PATHS = new Set([
  "username",
  "externalid",
  "displayname",
  "active",
  "name",
  "name.givenname",
  "name.familyname",
  "name.formatted",
  "emails",
  'emails[type eq "work"].value',
  "emails.value",
]);

const PATH_SHAPE = /^[A-Za-z][A-Za-z0-9._:$-]*(\[[^\]]+\])?(\.[A-Za-z][A-Za-z0-9_-]*)?$/;

function canonicalPath(path: string): string {
  let p = path.trim();
  const prefix = `${SCIM_SCHEMA.user}:`;
  if (p.toLowerCase().startsWith(prefix.toLowerCase())) p = p.slice(prefix.length);
  // A value filter's quoted value keeps its case; everything else in a path is case-insensitive.
  return p
    .replace(/^([^[]*)/, (m) => m.toLowerCase())
    .replace(/\](\.[A-Za-z]+)$/, (m) => m.toLowerCase());
}

function setAttribute(
  target: MutableDesired,
  path: string,
  value: unknown,
  remove: boolean,
): ScimError | null {
  const text = (max: number, what: string): string | null | ScimError =>
    remove ? null : optionalText(value, max, what);
  switch (path) {
    case "username": {
      if (remove) return scimError(400, "mutability", "userName cannot be removed");
      const v = text(SCIM_LIMITS.userName, "userName");
      if (isScimError(v)) return v;
      if (v === null) return scimError(400, "invalidValue", "userName cannot be empty");
      target.userName = v.toLowerCase();
      return null;
    }
    case "externalid": {
      const v = text(SCIM_LIMITS.externalId, "externalId");
      if (isScimError(v)) return v;
      target.externalId = v;
      return null;
    }
    case "displayname":
    case "name.formatted": {
      const v = text(
        SCIM_LIMITS.displayName,
        path === "displayname" ? "displayName" : "name.formatted",
      );
      if (isScimError(v)) return v;
      target.displayName = v;
      return null;
    }
    case "name.givenname": {
      const v = text(SCIM_LIMITS.name, "name.givenName");
      if (isScimError(v)) return v;
      target.givenName = v;
      return null;
    }
    case "name.familyname": {
      const v = text(SCIM_LIMITS.name, "name.familyName");
      if (isScimError(v)) return v;
      target.familyName = v;
      return null;
    }
    case "name": {
      if (remove) {
        target.givenName = null;
        target.familyName = null;
        return null;
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return scimError(400, "invalidValue", "name must be an object");
      }
      const n = value as Record<string, unknown>;
      for (const [k, v] of Object.entries(n)) {
        const sub = `name.${k.toLowerCase()}`;
        if (KEPT_PATHS.has(sub)) {
          const err = setAttribute(target, sub, v, false);
          if (err !== null) return err;
        }
      }
      return null;
    }
    case "active": {
      if (remove) return scimError(400, "mutability", "active cannot be removed");
      const v = scimBoolean(value);
      if (v === null) return scimError(400, "invalidValue", "active must be a boolean");
      target.active = v;
      return null;
    }
    case "emails":
    case 'emails[type eq "work"].value':
    case "emails.value": {
      if (remove) return scimError(400, "mutability", "a member's only email cannot be removed");
      if (path === "emails") {
        const picked = pickEmail(value, "");
        if (isScimError(picked)) return picked;
        target.email = picked;
        return null;
      }
      if (typeof value !== "string" || !EMAIL.safeParse(value.trim()).success) {
        return scimError(400, "invalidValue", "the user's email is not an address");
      }
      target.email = normalizeEmail(value);
      return null;
    }
    default:
      return null;
  }
}

/**
 * Applies a SCIM PATCH to the state a member currently expresses.
 *
 * Both forms providers send are read: Microsoft Entra ID's one-operation-per-attribute
 * (`{"op":"Replace","path":"active","value":"False"}` — capitalised op, sometimes a string boolean)
 * and Okta's path-less replace (`{"op":"replace","value":{"active":false}}`), whose value is a partial
 * User whose keys are paths. A path naming an attribute this service does not keep is ignored, for
 * the reason the module comment gives; a path that is not a path is `invalidPath`.
 */
export function applyScimPatch(current: ScimDesired, body: unknown): ScimDesired | ScimError {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return scimError(400, "invalidSyntax", "the request body must be a SCIM PatchOp");
  }
  const b = body as Record<string, unknown>;
  const schemas = b["schemas"];
  if (!Array.isArray(schemas) || !schemas.includes(SCIM_SCHEMA.patchOp)) {
    return scimError(
      400,
      "invalidSyntax",
      `a PATCH body must name the schema ${SCIM_SCHEMA.patchOp}`,
    );
  }
  const ops = b["Operations"] ?? b["operations"];
  if (!Array.isArray(ops) || ops.length === 0) {
    return scimError(400, "invalidSyntax", "a PATCH body needs at least one operation");
  }
  if (ops.length > SCIM_LIMITS.patchOperations) {
    return scimError(
      400,
      "invalidSyntax",
      `a PATCH may carry at most ${SCIM_LIMITS.patchOperations.toString()} operations`,
    );
  }
  const next: MutableDesired = { ...current };
  for (const raw of ops) {
    if (typeof raw !== "object" || raw === null)
      return scimError(400, "invalidSyntax", "an operation must be an object");
    const op = raw as Record<string, unknown>;
    const kind = typeof op["op"] === "string" ? op["op"].toLowerCase() : "";
    if (kind !== "add" && kind !== "replace" && kind !== "remove") {
      return scimError(400, "invalidSyntax", "an operation's op must be add, replace or remove");
    }
    const path = op["path"];
    if (path === undefined || path === null || path === "") {
      if (kind === "remove") return scimError(400, "noTarget", "a remove operation needs a path");
      const value = op["value"];
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return scimError(400, "invalidValue", "an operation with no path needs an object value");
      }
      for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        const canonical = canonicalPath(key);
        if (!KEPT_PATHS.has(canonical)) continue;
        const err = setAttribute(next, canonical, v, false);
        if (err !== null) return err;
      }
      continue;
    }
    if (typeof path !== "string" || !PATH_SHAPE.test(path.trim())) {
      return scimError(400, "invalidPath", `${JSON.stringify(path)} is not an attribute path`);
    }
    const canonical = canonicalPath(path);
    // `groups` is read-only on a User (RFC 7644 §3.5.2: a write to it is `mutability`); a person's
    // groups change through the Group resource. A path-less replace carrying it is ignored, as a PUT is.
    if (/^groups(\[|\.|$)/.test(canonical)) {
      return scimError(
        400,
        "mutability",
        "groups is read-only on a User; change a person's groups on the Group resource",
      );
    }
    if (!KEPT_PATHS.has(canonical)) continue;
    const err = setAttribute(next, canonical, op["value"], kind === "remove");
    if (err !== null) return err;
  }
  return next;
}

/* ------------------------------------------------------------------------------------- filter */

/** The one shape of filter a provider uses to find a person, which this service answers. */
export type ScimUserFilter =
  | { readonly attribute: "userName"; readonly value: string }
  | { readonly attribute: "externalId"; readonly value: string }
  | { readonly attribute: "id"; readonly value: string }
  | { readonly attribute: "email"; readonly value: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `attribute eq "value"` over `userName`, `externalId`, `id` and `emails.value` (or
 * `emails[type eq "work"].value`): the lookups Microsoft Entra ID, Okta and Google send before they
 * create a person. Any other filter — another operator, `and`/`or`, another attribute — is
 * `invalidFilter` rather than ignored, because ignoring a filter answers with every member, which is
 * the rows the caller asked to exclude (ADR-0359's rule).
 */
export function readUserFilter(raw: string | null): ScimUserFilter | null | ScimError {
  if (raw === null || raw.trim() === "") return null;
  const trimmed = raw.trim();
  const workEmail = /^emails\[type eq "work"\]\.value\s+eq\s+"(.*)"$/i.exec(trimmed);
  if (workEmail !== null)
    return { attribute: "email", value: normalizeEmail(workEmail[1] as string) };
  // One clause, `attribute eq "value"`, the value a quoted string with no unescaped quote inside —
  // so `userName eq "a" and active eq true` and `userName eq "a" or …` are not read as one strange
  // value but refused as the compound filters they are.
  const clause = /^(\S+)\s+eq\s+"((?:[^"\\]|\\.)*)"$/i.exec(trimmed);
  if (clause === null) {
    return scimError(
      400,
      "invalidFilter",
      'only a single `attribute eq "value"` filter is supported',
    );
  }
  const attr = (clause[1] as string).toLowerCase();
  const value = (clause[2] as string).replace(/\\(.)/g, "$1");
  const prefix = `${SCIM_SCHEMA.user}:`.toLowerCase();
  const bare = attr.startsWith(prefix) ? attr.slice(prefix.length) : attr;
  switch (bare) {
    case "username":
      return { attribute: "userName", value: value.trim().toLowerCase() };
    case "externalid":
      return { attribute: "externalId", value };
    case "id":
      // An id that is not a uuid names nobody; an empty value matches no row rather than refusing,
      // since the question "is there a member with this id" has the honest answer "no".
      return { attribute: "id", value: UUID_RE.test(value) ? value.toLowerCase() : "" };
    case "emails.value":
    case "emails":
      return { attribute: "email", value: normalizeEmail(value) };
    default:
      return scimError(
        400,
        "invalidFilter",
        `filtering on ${clause[1] as string} is not supported`,
      );
  }
}

/** RFC 7644 §3.4.2.4: `startIndex` is 1-based and below 1 means 1; `count` is clamped, 0 is allowed. */
export function readPage(
  startIndex: string | null,
  count: string | null,
): { startIndex: number; count: number } {
  const s = startIndex === null ? 1 : Number.parseInt(startIndex, 10);
  const c = count === null ? SCIM_LIMITS.listDefault : Number.parseInt(count, 10);
  return {
    startIndex: Number.isFinite(s) && s >= 1 ? s : 1,
    count:
      Number.isFinite(c) && c >= 0 ? Math.min(c, SCIM_LIMITS.listMax) : SCIM_LIMITS.listDefault,
  };
}

/**
 * Whether a request asked for the User resource's `groups` to be left out (ADR-0602):
 * `excludedAttributes=groups`, or an `attributes` list that does not name it. Reading a person's
 * groups costs the company's group graph, so a provider that does not want them should not pay for it.
 */
export function userGroupsExcluded(params: URLSearchParams): boolean {
  const names = (raw: string): string[] =>
    raw.split(",").map((s) => {
      const t = s.trim().toLowerCase();
      const prefix = `${SCIM_SCHEMA.user}:`.toLowerCase();
      return t.startsWith(prefix) ? t.slice(prefix.length) : t;
    });
  if (
    names(params.get("excludedAttributes") ?? "").some(
      (n) => n === "groups" || n.startsWith("groups."),
    )
  )
    return true;
  const attributes = params.get("attributes");
  if (attributes === null || attributes.trim() === "") return false;
  return !names(attributes).some((n) => n === "groups" || n.startsWith("groups."));
}

/* ---------------------------------------------------------------------------------- discovery */

/**
 * `ServiceProviderConfig`. Users and Groups are both served (Groups since ADR-0580, where a group
 * grants a role only once a company administrator maps it to one). `etag`, `sort`, `bulk` and
 * `changePassword` are off.
 */
export function serviceProviderConfig(origin: string): Record<string, unknown> {
  return {
    schemas: [SCIM_SCHEMA.serviceProviderConfig],
    documentationUri: `${origin}${SCIM_BASE_PATH}/Schemas`,
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: SCIM_LIMITS.listMax },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        type: "oauthbearertoken",
        name: "Bearer token",
        description:
          "The company's SCIM token, created in Settings → SCIM and sent as Authorization: Bearer. " +
          "A provisioned person is granted the role the company chose; a group adds a role only when an " +
          "administrator has mapped it to one in Settings → SCIM.",
        primary: true,
      },
    ],
    meta: {
      resourceType: "ServiceProviderConfig",
      location: `${origin}${SCIM_BASE_PATH}/ServiceProviderConfig`,
    },
  };
}

export function userResourceType(origin: string): Record<string, unknown> {
  return {
    schemas: [SCIM_SCHEMA.resourceType],
    id: "User",
    name: "User",
    endpoint: "/Users",
    description: "A person, and their membership in this company",
    schema: SCIM_SCHEMA.user,
    meta: {
      resourceType: "ResourceType",
      location: `${origin}${SCIM_BASE_PATH}/ResourceTypes/User`,
    },
  };
}

function attribute(
  name: string,
  type: string,
  opts: {
    required?: boolean;
    uniqueness?: string;
    caseExact?: boolean;
    multiValued?: boolean;
    subAttributes?: unknown[];
    mutability?: string;
    canonicalValues?: readonly string[];
    referenceTypes?: readonly string[];
  } = {},
): Record<string, unknown> {
  return {
    name,
    type,
    multiValued: opts.multiValued ?? false,
    required: opts.required ?? false,
    caseExact: opts.caseExact ?? false,
    mutability: opts.mutability ?? "readWrite",
    returned: "default",
    uniqueness: opts.uniqueness ?? "none",
    ...(opts.subAttributes !== undefined ? { subAttributes: opts.subAttributes } : {}),
    ...(opts.canonicalValues !== undefined ? { canonicalValues: opts.canonicalValues } : {}),
    ...(opts.referenceTypes !== undefined ? { referenceTypes: opts.referenceTypes } : {}),
  };
}

/** The User schema, naming exactly the attributes this service keeps. */
export function userSchema(origin: string): Record<string, unknown> {
  return {
    schemas: [SCIM_SCHEMA.schema],
    id: SCIM_SCHEMA.user,
    name: "User",
    description:
      "The attributes this service keeps; any other attribute a provider sends is ignored",
    attributes: [
      attribute("userName", "string", { required: true, uniqueness: "server" }),
      attribute("externalId", "string", { caseExact: true }),
      attribute("name", "complex", {
        subAttributes: [
          attribute("givenName", "string"),
          attribute("familyName", "string"),
          attribute("formatted", "string"),
        ],
      }),
      attribute("displayName", "string"),
      attribute("emails", "complex", {
        multiValued: true,
        subAttributes: [
          attribute("value", "string"),
          attribute("type", "string"),
          attribute("primary", "boolean"),
        ],
      }),
      attribute("active", "boolean"),
      // Read-only (RFC 7643 §4.1.2, ADR-0602): a person's groups are changed on the Group resource.
      attribute("groups", "complex", {
        multiValued: true,
        mutability: "readOnly",
        subAttributes: [
          attribute("value", "string", { mutability: "readOnly" }),
          attribute("$ref", "reference", { mutability: "readOnly", referenceTypes: ["Group"] }),
          attribute("display", "string", { mutability: "readOnly" }),
          attribute("type", "string", {
            mutability: "readOnly",
            canonicalValues: ["direct", "indirect"],
          }),
        ],
      }),
    ],
    meta: {
      resourceType: "Schema",
      location: `${origin}${SCIM_BASE_PATH}/Schemas/${SCIM_SCHEMA.user}`,
    },
  };
}

/** The user-level fields that differ between what a member is and what a provider wants. */
export function userLevelChanges(
  member: ScimMember,
  desired: ScimDesired,
): readonly ("email" | "displayName")[] {
  const out: ("email" | "displayName")[] = [];
  if (normalizeEmail(member.email) !== desired.email) out.push("email");
  if ((member.displayName ?? null) !== desired.displayName) out.push("displayName");
  return out;
}

/** The link-level fields that differ, for the audit row's list of what changed. */
export function linkChanges(member: ScimMember, desired: ScimDesired): readonly string[] {
  const out: string[] = [];
  if ((member.userName ?? member.email) !== desired.userName) out.push("userName");
  if (member.externalId !== desired.externalId) out.push("externalId");
  if (member.givenName !== desired.givenName) out.push("givenName");
  if (member.familyName !== desired.familyName) out.push("familyName");
  return out;
}
