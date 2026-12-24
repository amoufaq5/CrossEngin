import { createHash } from "node:crypto";

import { isPrincipalRefused, parseForwardedClientCertFingerprint } from "@crossengin/api-gateway";
import type { IncomingRequest, ResolvedPrincipal } from "@crossengin/api-gateway";
import {
  InMemoryJwksProvider,
  InMemoryPrincipalResolver,
  type JwksProvider,
  type OpaqueTokenLookup,
  type PrincipalResolver,
  type PrincipalResolverInput,
  type PrincipalRoles,
  type RequiredJwtClaim,
} from "@crossengin/api-gateway-runtime";
import { isEd25519PublicKeyBase64 } from "@crossengin/crypto";

/** One API key → (role, tenant) binding the server authenticates against. */
export interface ApiKeySpec {
  readonly key: string;
  readonly role: string;
  readonly tenantId: string;
  readonly principalId: string;
  /**
   * Whether the spec **named** the principal id, as opposed to falling back to the placeholder.
   *
   * This is what decides `principalKind`, and it has to be a separate field rather than a comparison
   * against `DEFAULT_PRINCIPAL_ID`: a spec is free to name that UUID explicitly, and then it means a
   * real provisioned user who happens to hold it.
   */
  readonly namesPrincipal: boolean;
}

/**
 * The principal id a `key:role:tenant` spec gets when it names none.
 *
 * It is **shared by every such key**, and that is not fixable here: a bare spec does not carry the
 * information to tell two keys apart, and the one thing that would — the key itself — must not be
 * hashed into an id, because a principal id is not a secret (it lands in `meta.audit_log`) and a
 * reversible-by-brute-force function of a credential turns an audit reader into an offline attacker.
 *
 * So the collision is declared rather than papered over: a spec that does not name a principal
 * resolves as a `service_account`, which is what any surface keyed on a *person* checks.
 */
const DEFAULT_PRINCIPAL_ID = "00000000-0000-4000-8000-0000000000aa";

/**
 * The four fields of a `<first>:role:tenant[:principalId]` credential spec, and nothing about what
 * they mean.
 *
 * Shared by `--api-key` and `--hmac-key`, which have the identical *grammar* and a different
 * *defaulting rule* — so the shape, the arity refusal and the empty-field refusal are one
 * definition while each caller decides what an omitted principal means. That split is the whole of
 * why they are not one function: an api key's first field **is** the credential, so a bare spec
 * cannot name a distinct principal and falls back to one shared placeholder; an hmac key id is
 * **not** a credential, so it can be the principal reference itself. Collapsing them would make one
 * of those two defaults wrong, and collapsing only the grammar costs nothing.
 *
 * `flag` is the flag the caller is parsing for, so each error names the one an operator typed. A
 * shared message naming the wrong flag is ADR-0334's remedy-that-cannot-work in a parse error.
 */
interface CredentialSpecFields {
  readonly first: string;
  readonly role: string;
  readonly tenantId: string;
  /** `null` when the spec named none, as opposed to naming an empty one. */
  readonly principalId: string | null;
}

/**
 * The spec as an error may quote it. For `--api-key` the first field **is** the credential, so it is
 * replaced rather than echoed: a refusal reaches stderr, a container log and whatever ships logs, and
 * a malformed spec is overwhelmingly a real token with a typo elsewhere in it. The other two flags'
 * first field is a key id or a certificate fingerprint, both public by construction, and quoting them
 * is what lets an operator find the line they mistyped.
 */
function quotableSpec(raw: string, firstIsSecret: boolean): string {
  if (!firstIsSecret) return JSON.stringify(raw);
  const colon = raw.indexOf(":");
  return JSON.stringify(colon === -1 ? "<token>" : `<token>${raw.slice(colon)}`);
}

function parseCredentialSpecFields(
  raw: string,
  flag: string,
  firstName: string,
  firstIsSecret = false,
): CredentialSpecFields {
  const parts = raw.split(":");
  if (parts.length < 3 || parts.length > 4) {
    throw new Error(
      `invalid ${flag} (expected ${firstName}:role:tenant[:principalId]): ${quotableSpec(raw, firstIsSecret)}`,
    );
  }
  const [first, role, tenantId, principalId] = parts;
  if (!first || !role || !tenantId) {
    throw new Error(`invalid ${flag} (empty field): ${quotableSpec(raw, firstIsSecret)}`);
  }
  return {
    first,
    role,
    tenantId,
    principalId: principalId !== undefined && principalId.length > 0 ? principalId : null,
  };
}

/**
 * Parses a `key:role:tenant[:principalId]` spec. The principalId defaults to a
 * fixed placeholder UUID so the common `key:role:tenant` form just works.
 */
export function parseApiKeySpec(raw: string): ApiKeySpec {
  const f = parseCredentialSpecFields(raw, "--api-key", "key", true);
  return {
    key: f.first,
    role: f.role,
    tenantId: f.tenantId,
    principalId: f.principalId ?? DEFAULT_PRINCIPAL_ID,
    namesPrincipal: f.principalId !== null,
  };
}

/** One HMAC signing key id → (role, tenant, principal) binding the server verifies against. */
export interface HmacKeySpec {
  readonly keyId: string;
  readonly role: string;
  readonly tenantId: string;
  /** Always named by the spec — see `parseHmacKeySpec`. */
  readonly principalId: string;
}

/**
 * Parses a `keyId:role:tenant:principalId` spec, with **all four fields required**.
 *
 * The principal is required here where `--api-key` defaults it, and the reason is a correction to
 * this increment's own first design, found by a live run rather than by reading. That draft used the
 * key id as the principal reference, on the argument that an api key cannot do so — its only
 * distinguishing field is the credential, and `DEFAULT_PRINCIPAL_ID`'s doc says hashing a credential
 * into an id "turns an audit reader into an offline attacker" — while a key id is public in every
 * signed request's header and so discloses nothing. **That argument is sound and the conclusion was
 * wrong twice.**
 *
 * First, `ResolvedPrincipalSchema.principalId` is `z.string().uuid()`, so a key id is not a legal
 * value at all: live, a correctly signed request answered **500** with
 * `{"validation":"uuid","path":["principalId"]}` from the resolver's parse — the stage had verified
 * the signature and the request failed one stage later on a contract this draft had not measured.
 *
 * Second, the obvious repair — derive a UUID from the key id — is **worse than the placeholder it
 * was trying to beat**. ADR-0331 and ADR-0335 found that a principal id naming no `meta.users` row
 * breaks every per-person surface through a foreign key, reported as a 503 for something permanent,
 * and `surveyEnvelopeTenantReadiness`' sibling survey exists for exactly that class. One shared
 * placeholder can be provisioned once; N derived ids would need N rows nobody knows to create, so
 * deriving would have multiplied the defect rather than closing it.
 *
 * So the advantage this scheme really has over an api key is not that it can *default* an identity
 * but that it can **demand** one: an api-key spec must keep its three-field form working for every
 * existing deployment, while `--hmac-key` is new, so requiring the principal costs no deployment
 * anything and a signing key always names a principal an operator provisioned. `principalKind` is
 * `user`, because the spec names a UUID a person holds — the api-key path's `service_account`
 * fallback exists only for the bare form this grammar does not have.
 */
export function parseHmacKeySpec(raw: string): HmacKeySpec {
  const f = parseCredentialSpecFields(raw, "--hmac-key", "keyId");
  if (f.principalId === null) {
    throw new Error(
      `invalid --hmac-key (principalId is required and must be a provisioned meta.users UUID; a signing key may not share a placeholder principal): ${JSON.stringify(raw)}`,
    );
  }
  return { keyId: f.first, role: f.role, tenantId: f.tenantId, principalId: f.principalId };
}

/** One enrolled client-certificate fingerprint → (role, tenant, principal) binding. */
export interface MtlsClientSpec {
  /** The certificate's sha256, lowercase hex — see `parseMtlsClientSpec`. */
  readonly fingerprint: string;
  readonly role: string;
  readonly tenantId: string;
  /** Always named by the spec, for `parseHmacKeySpec`'s reason. */
  readonly principalId: string;
}

/**
 * Parses a `fingerprint:role:tenant:principalId` spec, with **all four fields required**.
 *
 * The third caller of `parseCredentialSpecFields`, and the one where the shared grammar is most
 * clearly earned: this flag carries **no secret of any kind**, which is a stronger statement than
 * `--hmac-key`'s. A key id is public because it travels in a header; a certificate fingerprint is
 * public because it is derived from the certificate the client presents to *anyone it connects to*,
 * so there is nothing here an operator could leak by putting it on a command line, and no
 * environment route is needed at all (ADR-0301 is satisfied by the flag carrying nothing secret
 * rather than by moving something off it).
 *
 * The fingerprint is validated against the contract's own pattern rather than merely non-empty,
 * which is the one check this parser adds over its siblings. A spec whose first field is not 64 hex
 * characters can never match a fingerprint `buildIncomingRequest` produces — that function
 * normalises and shape-checks before the value reaches the request — so such an enrolment is
 * *unmatchable*, and silently accepting it would leave an operator with a registry whose rows cannot
 * fire and nothing saying why. Case-folded, for the same reason the request path folds: an operator
 * pasting `openssl`'s uppercase output names the same certificate.
 *
 * The principal is required for `parseHmacKeySpec`'s measured reason, which applies unchanged:
 * `ResolvedPrincipalSchema.principalId` is `z.string().uuid()`, so neither the fingerprint nor
 * anything derived from it is a legal value, and a derived id naming no `meta.users` row breaks
 * every per-person surface through a foreign key.
 */
export function parseMtlsClientSpec(raw: string): MtlsClientSpec {
  const f = parseCredentialSpecFields(raw, "--mtls-client", "fingerprint");
  const fingerprint = parseForwardedClientCertFingerprint(f.first);
  if (fingerprint === null) {
    throw new Error(
      `invalid --mtls-client (fingerprint must be a certificate's sha256 as 64 hex characters; no other value can ever match a request): ${JSON.stringify(raw)}`,
    );
  }
  if (f.principalId === null) {
    throw new Error(
      `invalid --mtls-client (principalId is required and must be a provisioned meta.users UUID; an enrolled certificate may not share a placeholder principal): ${JSON.stringify(raw)}`,
    );
  }
  return { fingerprint, role: f.role, tenantId: f.tenantId, principalId: f.principalId };
}

export interface PrincipalWiring {
  readonly principalResolver: PrincipalResolver;
  readonly opaqueTokenLookup: OpaqueTokenLookup;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
}

/** What `principalRoles` answers for a credential that carries no scope at all. */
export const ANONYMOUS_ROLE = "anonymous";

/**
 * The credential's granted scopes read as the roles it holds: the first is the primary, the rest
 * are secondary.
 *
 * **This function is the whole of ADR-0369's reader half.** It was
 * `(p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" })` -- inline, with no
 * `secondaryRoles` key at all -- so the tail of a list the type declares as
 * `readonly string[]` was dropped, and all 26 non-test readers that spread
 * `...(secondaryRoles ?? [])` took the empty arm unconditionally however many scopes a token
 * carried. ADR-0361's class, on a scope list rather than a field list: a reader whose aperture is
 * narrower than the writer's.
 *
 * It is extracted and exported so there is **one** spelling of the reading and a test can hold it
 * against the mint, which is the other half: `sessionScope` composes the claim and this decomposes
 * it, and a round trip through both is the property that matters.
 *
 * Deliberately total and uninterpreting -- no de-duplication, no filtering of names the manifest
 * does not declare, no case folding. It reports what the credential carries; deciding what a role
 * *means* belongs to `resolveEffectiveRoles` and to the gates, each of which already fails closed
 * on a name it does not know (an unknown role maps to the unprivileged sentinel in the redaction
 * path, is skipped by the role-graph walk, and answers false to every `.has`). A reader that
 * silently dropped an undeclared scope would make the fence that reports it unreachable.
 */
export function principalRolesFromScopes(scopes: readonly string[]): PrincipalRoles {
  return { primaryRole: scopes[0] ?? ANONYMOUS_ROLE, secondaryRoles: scopes.slice(1) };
}

/** A boot line and how loudly to say it. */
export interface ScopeRoleReading {
  readonly message: string;
  readonly level: "info" | "warn";
}

/**
 * The boot line for how this deployment reads a token's scopes, or `null` when no JWT path is
 * configured at all.
 *
 * It lives beside the reader whose behaviour it describes rather than with the other boot surveys,
 * which is ADR-0361's rule: the fact lands where the next reader is.
 *
 * The second clause is the increment's one behaviour change on a configuration that worked before
 * it, and it is a **warning** rather than a note, because the first draft of this comment got the
 * stake wrong in the reassuring direction. It argued that "an undeclared scope grants nothing
 * anywhere … and every platform gate is a `.has`", from which the only reachable change would be
 * an IdP emitting a second scope that *is* a declared manifest role. The third clause is a
 * non-sequitur: `.has` is the mechanism, not a guarantee, and the platform gates test
 * **CLI-supplied** sets rather than the manifest's role map — `new Set(options.platformAdminRoles)`
 * and a dozen siblings. Measured: `platform_admin` is **not** one of `erp-core`'s fifteen declared
 * roles, so under the old reasoning it was the safe case and it is in fact the dangerous one. An
 * IdP emitting `scope: "openid profile platform_admin"` used to resolve `primaryRole = "openid"`
 * and be refused everywhere; it now reaches `/v1/platform/tenants` — provision and delete.
 *
 * That was reported rather than refused for want of an instrument: the fix that settles it is a
 * reader that knows **which key verified the token**, and `PrincipalResolverInput` did not carry
 * the matched `kid`. It does now (`bearer.kid`), so the dangerous case is enforced rather than
 * reported — `withForeignPlatformRolesDropped` drops a platform-authority role from a token this
 * deployment's own key did not sign, and `--idp-platform-roles` is the announced hatch. The rest of
 * the widening (a foreign token's further *manifest* roles) is still reported: reading only the
 * first scope would make a `--credential-login` deployment's own secondary roles silently inert.
 *
 * RFC 6749 §3.3 also makes `scope` an unordered set, so on a foreign token the increment promotes
 * an arbitrary element's authority rather than widening an ordered list. Our own mint writes the
 * primary first by construction.
 *
 * There is deliberately no survey beside it and no affirmative line for an api-key-only
 * deployment. A survey of which memberships grant a secondary role is the unscoped census
 * ADR-0365 refused by measurement: `meta.user_tenant_membership` carries one `ALL`-scope isolation
 * policy and no platform read arm, so a non-owner session with no tenant context reads zero rows
 * and would report a clean deployment because it could see nothing.
 */
export function formatScopeRoleReading(opts: {
  readonly credentialLogin: boolean;
  readonly externalJwks: boolean;
  /** Whether `--idp-platform-roles` lets a foreign token carry a platform role (H-04). */
  readonly idpPlatformRoles: boolean;
}): ScopeRoleReading | null {
  const clauses: string[] = [];
  if (opts.credentialLogin) {
    clauses.push("a session carries every role its membership grants, primary role first");
  }
  if (opts.externalJwks) {
    clauses.push(
      opts.idpPlatformRoles
        ? "a token this deployment did not mint has every scope read as a role, and under" +
            " --idp-platform-roles a scope naming a platform role (any --*-role flag that reaches" +
            " platform routes, --platform-admin-role among them) grants it — so your IdP can" +
            " provision and delete tenants. Emit exactly the roles you mean"
        : "a token this deployment did not mint has every scope read as a role EXCEPT a platform" +
            " role, which is removed: an IdP's scope cannot grant what --platform-admin-role and the" +
            " other platform --*-role flags grant (pass --idp-platform-roles to let it)",
    );
  }
  if (clauses.length === 0) return null;
  return {
    message: `session roles: ${clauses.join("; ")}`,
    // The widening is the only clause worth interrupting an operator for.
    level: opts.externalJwks && opts.idpPlatformRoles ? "warn" : "info",
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Maps a JWT subject to a UUID principal id: a UUID `sub` is used as-is; any
 * other `sub` is hashed into a stable (v5-shaped) UUID, so an IdP's opaque
 * subject still yields a valid `ResolvedPrincipal.principalId`.
 */
export function subjectToUuid(sub: string): string {
  if (UUID_RE.test(sub)) return sub.toLowerCase();
  const h = createHash("sha256").update(sub).digest("hex").slice(0, 32).split("");
  h[12] = "5"; // version 5
  h[16] = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16); // variant
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/**
 * Synthesizes a `ResolvedPrincipal` from a **verified** Bearer-JWT (the gateway
 * has already checked signature + iss/aud/exp/nbf). The subject → a UUID
 * principal id, the JWT scopes → granted scopes; the tenant comes from the
 * request's `tenantHint` (the `x-tenant-id` header), which the gateway threads
 * into `input.tenantId`. This is the stateless "the token is the principal"
 * model; a directory-backed resolver can replace it behind the same interface.
 */
export function principalFromJwtClaims(
  input: PrincipalResolverInput,
  now: () => Date,
): ResolvedPrincipal {
  return {
    principalId: subjectToUuid(input.principalRef),
    tenantId:
      input.tenantId !== null && UUID_RE.test(input.tenantId) ? input.tenantId.toLowerCase() : null,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: input.scopes,
    mfaProofAgeSeconds: null,
    resolvedAt: now().toISOString(),
  };
}

/**
 * Builds the gateway's auth wiring. API keys register a `ResolvedPrincipal` by
 * token (opaque `x-api-key`); a **verified Bearer JWT** is resolved statelessly
 * from its claims (`principalFromJwtClaims`). A token not in the set / an
 * unverified JWT resolves to null → 401 (fail-closed).
 */
export function buildPrincipalWiring(
  specs: readonly ApiKeySpec[],
  opts: {
    readonly now?: () => Date;
    /**
     * HMAC signing-key specs, whose principals are registered in the same resolver.
     *
     * **Required for the scheme to work at all, and that was found live rather than reasoned**: the
     * gateway's stage verifies a signature and sets `authPrincipalRef` from the key lookup, and
     * `resolve_principal` then runs for every scheme — so with the signature verifying and nothing
     * registered under that reference, a correctly signed request answered **401
     * `principal_not_found`**. The stage had done its job and the request was refused one stage
     * later, which from a client's position is indistinguishable from a bad signature.
     *
     * An **optional second field** rather than a second positional parameter, because
     * `buildPrincipalWiring(apiKeys)` is called at eight further sites in `node.ts` purely for
     * `principalRoles`, which depends on no registration — so a required parameter would have made
     * eight call sites state something they do not care about.
     */
    readonly hmacKeys?: readonly HmacKeySpec[];
    /**
     * The enrolled client certificates, so the resolver can answer who each one is.
     *
     * Present for `hmacKeys`' measured reason: the authenticate stage sets `authPrincipalRef` from
     * the registry and `resolve_principal` runs one stage later, so a lookup without a registration
     * is a 401 for a credential that was just accepted.
     */
    readonly mtlsClients?: readonly MtlsClientSpec[];
  } = {},
): PrincipalWiring {
  const now = opts.now ?? (() => new Date());
  const apiKeyResolver = new InMemoryPrincipalResolver();
  const byKey = new Map<string, ApiKeySpec>();
  for (const spec of opts.hmacKeys ?? []) {
    // Registered under the **principal reference** and not the key id, which are the same string
    // for a bare spec and differ the moment one names a principal — `request-signing.ts`'s lookup
    // answers `principalRef: spec.principalId`, so this is the key that must match it.
    apiKeyResolver.register(spec.principalId, {
      principalId: spec.principalId,
      tenantId: spec.tenantId,
      // `user` unconditionally, which is the one place this differs from the api-key loop below and
      // is earned by the grammar: `parseHmacKeySpec` requires the principal, so there is no bare
      // form and no shared placeholder — every signing key names a UUID an operator provisioned.
      // The api-key path's `service_account` arm exists precisely for the form that does not.
      principalKind: "user",
      authScheme: "hmac_signature",
      grantedScopes: [spec.role],
      mfaProofAgeSeconds: null,
      resolvedAt: now().toISOString(),
    });
  }
  for (const spec of opts.mtlsClients ?? []) {
    // Registered under the principal reference, matching the hmac loop above and for the same
    // reason: `resolveMtlsClients` answers `principalRef: spec.principalId`.
    apiKeyResolver.register(spec.principalId, {
      principalId: spec.principalId,
      tenantId: spec.tenantId,
      // `user` unconditionally, earned by the grammar exactly as the hmac loop's is:
      // `parseMtlsClientSpec` requires the principal, so there is no bare form and no shared
      // placeholder. A client certificate is also the one credential here that is *issued to* a
      // named holder, so a certificate standing for a service account would be a certificate whose
      // subject nobody checked.
      principalKind: "user",
      authScheme: "mtls",
      grantedScopes: [spec.role],
      mfaProofAgeSeconds: null,
      resolvedAt: now().toISOString(),
    });
  }
  for (const spec of specs) {
    byKey.set(spec.key, spec);
    apiKeyResolver.register(spec.key, {
      principalId: spec.principalId,
      tenantId: spec.tenantId,
      // `user` only when the spec actually named a principal. A bare `key:role:tenant` names no
      // person and every one of them shares `DEFAULT_PRINCIPAL_ID`, so calling it a user was wrong
      // twice over: a surface keyed on a viewer accepted it, and `meta.notification_read_states`
      // then failed its `meta.users` foreign key — reported as a 503 for something permanent. Worse
      // than the 503, two keys in one tenant would have *shared* read state, so one person's clicks
      // marked another's notices read. `service_account` is the fact, and it is what a per-person
      // surface checks; a key that names its principal is unchanged.
      principalKind: spec.namesPrincipal ? "user" : "service_account",
      authScheme: "api_key_header",
      grantedScopes: [spec.role],
      mfaProofAgeSeconds: null,
      resolvedAt: now().toISOString(),
    });
  }

  const principalResolver: PrincipalResolver = {
    async resolve(input: PrincipalResolverInput): Promise<ResolvedPrincipal | null> {
      if (input.authScheme === "bearer_jwt") return principalFromJwtClaims(input, now);
      return apiKeyResolver.resolve(input);
    },
  };

  const opaqueTokenLookup: OpaqueTokenLookup = {
    async lookup(_req: IncomingRequest, token: string) {
      const spec = byKey.get(token);
      return spec === undefined
        ? null
        : { principalRef: spec.key, scopes: [spec.role], tenantId: spec.tenantId };
    },
  };

  return {
    principalResolver,
    opaqueTokenLookup,
    principalRoles: (p) => principalRolesFromScopes(p?.grantedScopes ?? []),
  };
}

/**
 * Which platform roles a bearer token signed by a key this deployment does not mint with may carry
 * (H-04). `trustedKid` is the login's own key, or null when the deployment mints no sessions — then
 * every bearer token is foreign.
 */
export interface ForeignTokenScopePolicy {
  readonly trustedKid: string | null;
  readonly platformRoles: ReadonlySet<string>;
  /** Reports each drop, by kid and role, so an operator can see what their IdP asserted. */
  readonly onDropped?: (kid: string, roles: readonly string[]) => void;
}

/**
 * Removes platform-authority roles from a bearer token that this deployment's own key did not
 * sign. ADR-0369 made a foreign token's scopes past the first into secondary roles and reported
 * the consequence rather than refusing it, on the stated ground that the resolver did not know
 * which key verified the token. It does now (`PrincipalResolverInput.bearer.kid`), so the warning
 * becomes an enforcement: an IdP's `scope` can grant a role the tenant's manifest declares, and
 * cannot grant one that reaches tenant provision or deletion unless the deployment says so
 * (`--idp-platform-roles`, which is simply not installing this decoration).
 *
 * Dropped rather than refusing the request: the token is genuine and its other scopes are the
 * IdP's to assert. The primary role is dropped too if it is a platform role — the first scope of a
 * foreign token is no more authoritative than the rest, RFC 6749 §3.3 making `scope` a set.
 */
export function withForeignPlatformRolesDropped(
  resolver: PrincipalResolver,
  policy: ForeignTokenScopePolicy,
): PrincipalResolver {
  return {
    async resolve(input: PrincipalResolverInput) {
      const resolved = await resolver.resolve(input);
      if (resolved === null || isPrincipalRefused(resolved)) return resolved;
      if (input.authScheme !== "bearer_jwt") return resolved;
      const kid = input.bearer?.kid ?? null;
      if (kid !== null && kid === policy.trustedKid) return resolved;
      const dropped = resolved.grantedScopes.filter((s) => policy.platformRoles.has(s));
      if (dropped.length === 0) return resolved;
      policy.onDropped?.(kid ?? "(none)", dropped);
      return {
        ...resolved,
        grantedScopes: resolved.grantedScopes.filter((s) => !policy.platformRoles.has(s)),
      };
    },
  };
}

/** One JWKS public key: a `kid` → base64 Ed25519 public key (the gateway's verify format). */
export interface JwksKeySpec {
  readonly kid: string;
  readonly publicKeyBase64: string;
}

/** Production identity config: a JWKS provider + the expected issuer/audience. */
export interface JwtVerifyConfig {
  readonly jwksProvider: JwksProvider;
  readonly issuer: string;
  readonly audience: string;
  /**
   * Which claims a token must carry, beyond matching when it carries them (ADR-0386).
   *
   * **Required**, so the one call site that builds this cannot omit it and inherit the permissive
   * behaviour: before this existed each guard was *present and wrong*, so a token with no `exp`, no
   * `iss` and no `aud` verified as `authenticated`. A deployment that relaxes one declares it with
   * `--jwt-optional-claim`, and the declaration is the relaxation rather than the requirement, so
   * silence is strict.
   */
  readonly requiredClaims: ReadonlySet<RequiredJwtClaim>;
}

/** Parses a `kid:base64key` spec (the kid is everything before the first `:`). */
export function parseJwksKeySpec(raw: string): JwksKeySpec {
  const idx = raw.indexOf(":");
  if (idx <= 0 || idx === raw.length - 1) {
    throw new Error(`invalid --jwks-key (expected kid:base64): ${JSON.stringify(raw)}`);
  }
  const publicKeyBase64 = raw.slice(idx + 1);
  // `isEd25519PublicKeyBase64` has existed since this module did and had **zero callers**, while
  // this parser validated nothing past the colon. So a typo'd or truncated key booted cleanly and
  // turned every Bearer request into an `invalid_signature` 401 whose body says only
  // "jwt verification failed" -- a deployment-wide auth outage whose cause is a boot-time
  // measurement nobody took. The key is public, so naming its length in the refusal discloses
  // nothing.
  if (!isEd25519PublicKeyBase64(publicKeyBase64)) {
    throw new Error(
      `invalid --jwks-key: the value after '${raw.slice(0, idx)}:' is not 32 bytes of standard` +
        " base64 (a raw Ed25519 public key)",
    );
  }
  return { kid: raw.slice(0, idx), publicKeyBase64 };
}

/** Builds an in-memory `JwksProvider` from a set of public keys (the IdP's signing keys). */
export function buildJwksProvider(keys: readonly JwksKeySpec[]): JwksProvider {
  return new InMemoryJwksProvider({
    keys: keys.map((k) => ({ kid: k.kid, publicKeyBase64: k.publicKeyBase64 })),
  });
}
