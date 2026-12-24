# ADR-0593: The marketplace checks a pack against the company's real facts

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0452, ADR-0523, ADR-0524, ADR-0525, ADR-0586 |

## Context

Register item P2.8 recorded the marketplace's `TenantContext` as five fabricated facts. ADR-0452
already removed the fabrication: the context became `(tenantId) => Promise<TenantContext>`, every
fact became nullable, and a `null` fact refused only a pack whose envelope constrained it. Measured
against the tree before this change, the five facts stood like this:

| Fact | Source before | Measured |
|---|---|---|
| `region` | the company's residency primary region, else `--region` | real; unchanged here |
| `platformVersion` | `--marketplace-platform-version` | real when set; the binary has no version of its own: `apps/operate-server/package.json`, the root `package.json` and the `--version` string (`CLI_VERSION` in `bin/operate-server.ts`) are all the placeholder `0.0.0` |
| `planTier` | none, always `null` | the module catalog (ADR-0524) prices by module and user band, not by plan tier |
| `compliancePacks` | none, always `null` | the company's served manifest (ADR-0523) declares `meta.compliancePacks`, and nothing read it |
| `isDedicatedTenant` | none, always `null` | nothing records it; only the operator knows |

Three further problems:

- **An unknown fact was refused under the same code as a known one.** Both answered
  `reason: "incompatible"`, so an operator could not tell "this pack cannot run for this company"
  from "this deployment does not know the fact the pack asks about, and here is how to supply it".
- **The pack's own platform range was ignored at install.** A `PackManifest` carries
  `minPlatformVersion`/`maxPlatformVersion` inside the signed release, and the catalog entry carries
  a second range in its compatibility envelope. Install checked only the envelope.
  `packMatchesPlatform` checked the manifest's range and had no caller.
- **P2.16's marketplace half** was already closed: `--pack-admin-role` exists (ADR-0452) and has a
  boot line (ADR-0586). Nothing is missing there, and this change adds nothing to it.

## Decision

**Never invent a fact.** A fact this deployment knows is read from its source, per company and per
install. A fact it does not know is `null`. When the pack constrains that fact, the install is
refused by name, `compatibility_fact_unknown`, with the fact and the remedy. It is never admitted on
a guess.

Each fact's source:

- **Platform version: the operator's declaration, `--marketplace-platform-version`. No default.**
  The flag already existed. I did not add a `--platform-version` defaulting to the package version,
  because that version is the placeholder `0.0.0`. A default of `0.0.0` would refuse every pack with
  a floor above zero, with a false definite reason. It would also admit a pack with a ceiling
  wrongly. Both outcomes come from a number nobody chose. With no flag the version is unknown.
- **Region:** unchanged from ADR-0452.
- **Compliance packs: the company's served manifest's `meta.compliancePacks`**, read through
  `tenantServing.effectiveManifestFor` (`tenant-serving.ts`). That is the company's design over its
  industry pack or the deployment's manifest, else its pack, else the deployment's manifest. The ids
  are translated by `MARKETPLACE_COMPLIANCE_MANIFEST_IDS`, a total map over the marketplace's five ids
  listing the spellings a manifest may use (`uae_moh` | `uae-moh`, `iso_27001` | `iso-27001`). A
  manifest that declares no packs is known and empty. An unresolvable or unreadable served manifest
  is unknown.
  - The fact is now "the company's served manifest declares this regime". ADR-0452 refused to read
    the declaration because no compliance-pack resolver applies a pack's contributions, so a
    declaration is not evidence that HIPAA controls are installed. The boot line and the ADR say
    which of the two this is. See the open questions.
- **Plan tier: `trial` for a company whose module-billing subscription is `trialing`, and unknown
  otherwise.** `ENTITLEMENT_STATUS_PLAN_TIER` is a total map over the subscription statuses.
  - The module catalog sells a module at a **user band** (`u10`, `u25`, `u50`, `u100`, `u200`,
    `quoted`). `base`, `professional` and `enterprise` are feature tiers. A band is a head count, so
    no band says which feature tier a company bought.
  - `non_profit` is a coupon, not a status. `PLAN_TIER_RANK` ranks it below `base`. Reading the coupon
    as the tier would therefore refuse a non-profit company paying for 200 users a pack that a 10-user
    `base` company installs.
  - A trialing company is a trial whatever it buys later. `trial` is the bottom rank, so every
    requirement above it is decided rather than unknown.
  - Without `--module-billing` the tier is unknown for every company.
- **Dedicated tenant: the operator's declaration, `--marketplace-tenancy dedicated|shared`, checked.**
  - `shared` means false.
  - `dedicated` means true only while no other live tenant (any status except `deleted`) is on the
    deployment. Another live tenant proves the declaration false, so the measurement wins.
  - An empty tenant list does not prove the declaration true, which is why the declaration is
    needed at all.
  - A failed tenant read is unknown.
  - The flag is refused without `--pack-catalog`, like its siblings (ADR-0368), and refused when given
    twice with different values.

**The refusal.** `checkCompatibility` returns `definite`: the reasons decided from a known fact.
These come first in `reasons`, and the unknown facts' reasons follow. A new
`checkPackCompatibility(manifest, envelope, context)` adds the signed manifest's platform range: a
known version outside it is a definite reason, and an unknown version is undetermined when either
range constrains it. Install's compatibility gate then answers in this order:

1. any definite reason → `incompatible`;
2. else any undetermined fact → `compatibility_fact_unknown`, with `undetermined`.

A definite refusal outranks an unknown fact because supplying the missing fact cannot make the pack
install. The route's 409 body adds `unknownFacts: [{fact, remedy}]` from `MARKETPLACE_FACT_REMEDIES`,
a total map over the facts.

**`packMatchesPlatform` is wired, not deleted.** It is the only check of the range in the signed
release, which is the publisher's claim. The catalog envelope is the operator's file. A pack whose
manifest says it needs platform 2.0 must not install on 1.4 because the catalog entry said 1.0.

**One boot line** names the facts that are known, the facts known per company, and the facts that
are unknown, each with its source or its absence. When any fact is unknown, the line ends with the
refusal code. A second line compares the deployment manifest's compliance ids with the marketplace
vocabulary.

## Alternatives considered

- **Default the platform version to the package version.**
  - **Why not:** the package version is `0.0.0` and has never been bumped, so the default would be an
    invented fact that decides installs.
- **Map user bands onto plan tiers (u10 → base, u50 → professional, quoted → enterprise).**
  - **Why not:** a band measures head count, not features. Any mapping would be a guess that
    `PLAN_TIER_RANK` then turns into a definite refusal.
- **Read the non-profit coupon as `non_profit`.**
  - **Why not:** the coupon does not say which tier was bought, and the rank would put a large paying
    non-profit below a small `base` company.
- **Keep compliance packs unknown (ADR-0452's position).**
  - **Pros:** a declaration is not evidence that the pack's contributions are applied.
  - **Why not:** the company's served manifest is what the deployment states about the company's
    regime. Every pack requiring a compliance regime would otherwise be refused for every company,
    including one that serves healthcare.
  - The residual is an open question.
- **Derive dedicated tenancy from the tenant count alone.**
  - **Why not:** one tenant today does not mean one tenant tomorrow. Only the operator knows the
    deployment's intent, so the count can only disprove the declaration.
- **Delete `packMatchesPlatform`.**
  - **Why not:** the manifest's range is a second, signed declaration, and ignoring it was a gap.

## Consequences

- **Positive:**
  - Three facts that were always `null` now have a source, and a fourth has a declaration route.
  - An unknown fact is refused by name with its remedy.
  - The signed manifest's platform range is honoured.
  - A company with an industry pack or its own design is checked against what it is served.
- **Negative:**
  - A pack that passed the envelope but sits outside its own manifest's range is now refused. This
    is a behaviour change, latent because `--pack-catalog` is on no shipped compose.
  - Clients that matched `reason: "incompatible"` for an unknown fact now see
    `compatibility_fact_unknown`.
- **Neutral:** `deploy/docker-compose.yml` is unchanged. `--marketplace-tenancy` is new and off by
  default.
- **Reversibility:** additive. Removing the new reason would fold it back into `incompatible`.

## Implementation notes

- `packages/marketplace/src/compatibility.ts`: `CompatibilityResult.definite`, `checkPackCompatibility`.
- `packages/marketplace-runtime`: `compatibility_fact_unknown` in `INSTALL_REJECTION_REASONS`, and
  the rejected decision's optional `undetermined`.
- `apps/operate-server/src/marketplace-tenant-context.ts`: the sources, `MARKETPLACE_COMPLIANCE_MANIFEST_IDS`,
  `ENTITLEMENT_STATUS_PLAN_TIER`, `MARKETPLACE_FACT_REMEDIES`, `MARKETPLACE_LIVE_TENANT_STATUSES`,
  and the boot line.
- `node.ts` reads `tenantServing` and `residencyDirectory` per request; both are built after the
  marketplace block, and the closures read them only after boot.
- Every source answers `null` on a failed read rather than throwing, so a fact the pack may not
  constrain cannot turn an install into a 500.

### Verified

- **Unit tests:**
  - `@crossengin/marketplace`: 223 tests. Each fact's known-admit, known-refuse and unknown arms run
    against `checkCompatibility`, plus `checkPackCompatibility`.
  - `@crossengin/marketplace-runtime`: 69 tests, including the new reason and its precedence.
  - `@crossengin/operate-server`: the tenant-context, admin-route and CLI tests, and the full suite.
- **Live, on PG 16, compose order:**
  1. Applied the catalog, ran `app-role` and `eraser-role`, and ran `document-indexes` 69 of 69.
  2. Started the API as `crossengin_app` with the shipped compose command plus `--pack-catalog`
     (five signed packs authored in scratch, not committed) and `--allow-plaintext-phi`.
  3. Created two companies; `beta` was assigned `erp-healthcare`.
- **Arm 1, no fact flags:**
  - An unconstrained pack: 201.
  - A pack requiring `hipaa`: 409 `incompatible` for `acme` (served `erp-core`, which declares
    none), and 201 for `beta` (served `erp-healthcare`, which declares `hipaa`).
  - A dedicated-tenant pack: 409 `compatibility_fact_unknown`, with the remedy naming
    `--marketplace-tenancy`.
  - A `base`-tier pack: 409 `compatibility_fact_unknown` for the plan tier.
  - A pack whose signed manifest requires platform 2.0 under a 0.0.0 envelope: 409
    `compatibility_fact_unknown` for the platform version.
- **Arm 2, `--marketplace-platform-version 1.4.0 --marketplace-tenancy dedicated`, with two live
  tenants:**
  - The dedicated pack: 409 `incompatible` (the measurement disproved the declaration).
  - The 2.0 pack: 409 `incompatible`, naming the manifest's range.
- **Arm 3, the same flags plus `--module-billing`, after `beta` was set `deleted` and a `trialing`
  subscription row was inserted for `acme` (both by hand, as the owner, for this check only):**
  - The dedicated pack: 201.
  - The `base`-tier pack: 409 `incompatible`, `plan tier 'trial' is below required 'base'`.
- The boot line was read in all three arms.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A served manifest's `meta.compliancePacks` is a declaration: no compliance-pack resolver applies the pack's contributions. Should a requirement need the contributions applied (a resolver in the serving path) rather than the declaration? | CrossEngin platform | Closed by ADR-0601 |
| The platform version has no source in the build. Should releases stamp a real version into the binary, so the flag becomes an override rather than the only source? | CrossEngin platform | Closed by ADR-0601 |
| A paid company's plan tier stays unknown. Should the catalog say which feature tier each module and band grants, or should the marketplace's `PLAN_TIERS` be replaced by module and band requirements? | CrossEngin platform | Closed by ADR-0601 |
| Five of the six compliance ids the shipped packs declare (`pci`, `haccp`, `osha`, `ferpa`, `nist-800-53`) have no marketplace id, so they satisfy no requirement. Should the vocabulary grow? | CrossEngin platform | Closed by ADR-0601 |
| `isDedicatedTenant` is read per install from the tenant list. A second company provisioned after an install does not revisit installs already admitted. | CrossEngin platform | Closed by ADR-0601 |

## References

- ADR-0452: a pack trusted by a registered publisher, admitted against its tenant's own facts.
- ADR-0523: industry packs per company and the serving resolver.
- ADR-0524, ADR-0525: module billing, user bands and the trial.
- ADR-0586: the `--pack-admin-role` boot line.
