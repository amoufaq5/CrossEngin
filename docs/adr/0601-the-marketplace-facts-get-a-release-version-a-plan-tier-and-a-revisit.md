# ADR-0601: The marketplace's facts get a release version, a plan tier and a revisit

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0337, ADR-0452, ADR-0500, ADR-0523, ADR-0524, ADR-0593, ADR-0597 |

## Context

ADR-0593 made the marketplace check a pack against each company's real facts and left five open
questions. The owner decided all five:

1. A compliance requirement stays satisfied by the company's served manifest **declaring** the
   regime, and the vocabulary grows to the regimes the shipped industry packs declare.
2. Releases stamp a real version into the build, and `--marketplace-platform-version` becomes an
   override.
3. The module catalog says which marketplace plan tier each ERP Core band grants.
4. When the deployment stops being dedicated for a company, the installs it admitted only because
   it was dedicated are reported to the platform administrators, never uninstalled.

What the tree held before this change, measured:

- **Compliance.** The marketplace vocabulary had five ids (`hipaa`, `gdpr`, `uae_moh`, `soc2`,
  `iso_27001`). The shipped industry packs declare six (`hipaa`, `pci`, `haccp`, `osha`, `ferpa`,
  `nist-800-53`), so five of them satisfied no requirement.
- **Platform version.** The root `package.json`, `apps/operate-server/package.json` and
  `OPERATE_SERVER_VERSION` (ADR-0597) were all `0.0.0`. With no flag the version was unknown, so
  every pack constraining it was refused `compatibility_fact_unknown`.
- **Plan tier.** Known only for a trialing company (`trial`). A paying company's tier was unknown.
- **Dedicated tenancy.** Read per install. Nothing read it again afterwards.
- **One fact ADR-0593 did not have.** An admitted install sits in `installing` or
  `permission_pending` for good, because nothing in this repository runs a pack installer
  (`UNINSTALL_PATH` in `marketplace-runtime` says so). Such a record carries no version
  (`installedVersion` is null until an installer completes it). A revisit that counted only
  `installed` records would have found nothing on any deployment. Found by the live check: the
  first build of the revisit filtered on `installed`, and the second company's arrival produced no
  finding.

## Decision

### Compliance stays a declaration, and the vocabulary grows

`COMPLIANCE_PACKS` gains `pci`, `haccp`, `osha`, `ferpa` and `nist_800_53`. The last is spelled in
the vocabulary's own snake case (as `uae_moh` and `iso_27001` are), and
`MARKETPLACE_COMPLIANCE_MANIFEST_IDS` maps the government pack's `nist-800-53` onto it. Every
regime a shipped pack declares now has a marketplace id.

What a match proves is stated where the map is, in the boot line and in `deploy/README.md`:

- **It proves the declaration.** The company's served manifest says the company is under the
  regime. That is what the deployment states about the company.
- **It does not prove the controls.** No compliance-pack resolver applies a regime's contributions
  in the serving path. Applying them was measured to add inert, unprotected entities (ADR-0337,
  register P0.8), so the platform does not install, enforce or audit a regime's controls because a
  manifest names it. A pack that needs the controls cannot learn from this fact whether they exist.

### Releases stamp a version into the build

- **The source is the root `package.json`.** It is now `0.4.0`: major version 0 because the API is
  not yet declared stable (deprecated collection aliases are still served and contract changes still
  land), minor 4 for the fourth phase of the plan (ADR-0077), which is in progress.
  `apps/operate-server/package.json` carries the same number.
- **The build writes it in.** `apps/operate-server/scripts/stamp-version.mjs` runs before `tsc`
  (`"build": "node scripts/stamp-version.mjs && tsc"`). It writes the version into
  `src/version.ts` as a literal, so the compiled binary needs neither git nor a package file at run
  time. The file stays committed, so a fresh checkout typechecks without building, and the script
  rewrites it only when the root version has moved. `version.test.ts` fails when the committed file,
  the root version and the package version disagree, and runs the script's `--check` mode.
- **Where it shows.** `operate-server --version`, `crossengin_build_info` (ADR-0597), a new
  `[server] platform version … (stamped into this build)` boot line, and the marketplace's platform
  version fact. There is no `/v1/meta` route to add it to.
- **The image.** `deploy/Dockerfile` takes an optional `CROSSENGIN_VERSION` build argument and labels
  the runtime image `org.opencontainers.image.version` with it. When given, it must equal the root
  `package.json` version, or the build fails. Compose passes `${CROSSENGIN_VERSION:-}` through the
  shared `x-app-build` anchor. A Dockerfile cannot compute a label from a file, so the label needs
  the argument; the binary carries the version either way.
- **The flag is an override.** `--marketplace-platform-version` replaces the build's version for
  pack checks, and the boot line says `… from --marketplace-platform-version, overriding this
  build's 0.4.0`.

### The plan tier comes from the module catalog

- **The catalog declares it.** `ModuleCatalogDocument` gains `marketplacePlanTierByErpCoreBand`,
  one entry for each of the six bands, each `base`, `professional` or `enterprise`.
  `ModuleCatalog.marketplacePlanTier(band)` reads it.
- **The product default, by band size:** `u10` and `u25` grant `base`; `u50` and `u100` grant
  `professional`; `u200` and `quoted` grant `enterprise`. It is stated once
  (`DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND`), the accepted catalog states it explicitly, and
  a catalog document written before the field existed gets it by default. A deployment's own
  `--plan-catalog` may state another line.
- **Which statuses read a band.** `ENTITLEMENT_STATUS_PLAN_TIER_SOURCE` is a total map over the
  subscription statuses:
  - `trialing` → `trial`, whatever band the trial line names (unchanged).
  - `active` and `past_due` → the tier the catalog grants the company's first ERP Core line's band.
    A past-due company still holds the band it bought; whether it may write during the lapse is the
    entitlement gate's question.
  - `paused`, `canceled`, `unpaid`, `incomplete` → unknown.
  - A company with no ERP Core line, or whose lines were never recorded, is unknown.
- **`non_profit` is never answered.** It is a coupon, not a status or a band, and the marketplace
  ranks it below `base`, so a band never grants it and a coupon never lowers a tier.

### A dedicated-tenancy revisit reports, and never uninstalls

`apps/operate-server/src/marketplace-tenancy-revisit.ts`, built with the marketplace and started with
the other schedulers:

- **When it runs.** At boot, then every five minutes it reads the live tenant list (one query). When
  the set of live tenants or the declared tenancy differs from the last complete pass, it revisits.
  `--marketplace-tenancy-revisit-ms` (1000 to 3600000) sets the interval and is refused without
  `--pack-catalog`. When no catalogued pack requires a dedicated tenant, nothing is read at all.
- **What it finds.** In each live tenant, the admitted installs (`permission_pending`, `installing`,
  `installed`, `updating`) of a pack requiring a dedicated tenant. A recorded version is checked
  against that version's catalog entry. An install with no recorded version is reported when any
  catalogued version of its pack requires a dedicated tenant. For each, the standing comes from
  `dedicatedTenantFact`, the same function the install-time check now uses:
  - `disproven` — declared dedicated, and another live company exists;
  - `shared_declared` — declared shared;
  - `undeclared` — no `--marketplace-tenancy`; reported in the boot line only, because the
    deployment cannot say the install is no longer admitted.
- **Who is told.** One `automation.pack_tenancy_lapsed` notice (ADR-0500's ledger and drain) per
  install and per platform-admin role, dispatched into each tenant where an active member holds a
  `--platform-admin-role`, so it lands in the inbox the administrator already reads. It names the
  company, the pack, its version or none, and why, and says nothing was uninstalled. The
  idempotency key is the role, the company, the installation and its install or request time, so a
  later revisit, a restart, or a change of standing does not tell the same install twice, and a
  reinstall is told again. In-app, email and push; English and Arabic.
- **What it never does.** It holds no writer for an installation. Removing a company's pack is a
  decision about that company's work, and a revisit that made it on its own would act on a fact the
  operator may be about to correct.
- **A tenant that cannot be read** is named and revisited on the next tick.

## Alternatives considered

- **Apply compliance contributions in the serving path, and require them.**
  - **Pros:** a requirement would then mean the controls are installed.
  - **Why not:** measured to add inert, unprotected entities (ADR-0337, register P0.8). The owner
    kept the declaration.
- **Spell the new id `nist-800-53` in the marketplace vocabulary.**
  - **Why not:** the vocabulary is snake case (`uae_moh`, `iso_27001`), and the map already exists
    to translate a manifest's spelling.
- **Generate `version.ts` at build time and ignore it in git.**
  - **Why not:** `pnpm -r typecheck` and vitest would fail on a fresh checkout until something built
    the package. A committed file that the build keeps current, and a test that fails when it is
    stale, gives the same guarantee without that.
- **Read the version from git (a tag or `git describe`) at build time.**
  - **Why not:** a build context need not carry `.git` (the Docker build ignores it), and the
    instruction was a version that needs no git.
- **Map every subscription status to the band's tier.**
  - **Why not:** a cancelled or unpaid subscription holds no band the company is paying for.
- **Uninstall an install the deployment no longer admits.**
  - **Why not:** the owner ruled it out, and an automatic uninstall would act on a fact the operator
    may be about to correct.
- **Revisit when a tenant is created, from the creation routes.**
  - **Why not:** creation happens inside a transaction in two routes, and a revisit there would read
    the tenant list before the new tenant commits. Comparing the live tenant set on a timer catches
    every way the set changes, including a tenant restored or deleted by hand, at one query per
    interval.

## Consequences

- **Positive:**
  - Every compliance regime a shipped pack declares can satisfy a requirement.
  - The platform version is always known, so no install is refused for want of it.
  - A paying company's plan tier is known under module billing.
  - An install admitted under a fact that has since changed is reported to someone who can act.
- **Negative:**
  - A deployment that relied on "no version, so every version-constrained pack is refused" now
    admits packs whose range includes 0.4.0. Latent: `--pack-catalog` is on no shipped compose.
  - Under module billing, a paying company's plan-tier requirement is now decided, so a pack that
    was refused `compatibility_fact_unknown` may now be admitted or refused `incompatible`.
  - The revisit reads every live tenant's installations whenever the tenant set changes, and, when
    there is something to tell, every live tenant's memberships once per platform-admin role. It is
    bounded by tenant churn, and skipped entirely when no catalogued pack requires a dedicated tenant.
- **Neutral:** the compose command is unchanged. The `x-app-build` anchor gains one optional build
  argument.
- **Reversibility:** additive. The vocabulary can grow further; removing an id would make a stored
  catalog entry naming it unloadable.

## Implementation notes

- `packages/marketplace/src/compatibility.ts`: the five new `COMPLIANCE_PACKS`.
- `packages/operate-runtime/src/module-catalog.ts`: `MARKETPLACE_PAID_PLAN_TIERS`,
  `MarketplacePlanTierByBandSchema`, `DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND`,
  `ModuleCatalog.marketplacePlanTier`.
- `apps/operate-server/scripts/stamp-version.mjs`, `src/version.ts` (generated, committed),
  `src/version.test.ts`; root and app `package.json` at `0.4.0`.
- `apps/operate-server/src/marketplace-tenant-context.ts`: the compliance spellings,
  `ENTITLEMENT_STATUS_PLAN_TIER_SOURCE`, `MarketplaceEntitlementSource`, `dedicatedTenantFact`, and
  the platform-version standing (build or override).
- `apps/operate-server/src/marketplace-tenancy-revisit.ts`: `PackTenancyRevisit`,
  `dedicatedInstallsOf`, `findPlatformAdminAudiences`, `formatPackTenancyRevisit`.
- `apps/operate-server/src/automation-notices.ts` and `builtin-notice-content.ts`: the
  `automation.pack_tenancy_lapsed` notice; `notification-channel-survey.ts`: its producer.
- `node.ts`: the version boot line, the marketplace wiring, the revisit's start and stop. `cli.ts`:
  `--marketplace-tenancy-revisit-ms` and the reworded `--marketplace-platform-version` help.
- `deploy/Dockerfile`, `deploy/docker-compose.yml`, `deploy/README.md`.

### Verified

- **Tests, with typecheck clean on each package:**
  - `@crossengin/marketplace`: 224 tests.
  - `@crossengin/operate-runtime`: 2475 tests, including the catalog mapping (default, a catalog's
    own mapping, a document without the field, and refusals of a missing band and of `non_profit`).
  - `@crossengin/marketplace-runtime`: 69; `@crossengin/marketplace-runtime-pg`: 32.
  - `@crossengin/operate-server`: 8792 of 8793 in the full suite. The one failure,
    `http-listener.test.ts`'s keep-alive drain, was a connection reset under the suite's load in a
    file this change does not touch; run alone it passed 14 of 14. New tests cover the revisit (18),
    the tenant-context sources (30), the version (6), the CLI flag and the notice's content.
  - `eslint` over every changed TypeScript source: clean.
- **Live, PG 16, compose order.** Applied the catalog (1133 statements), ran `app-role` and
  `eraser-role`, ran `document-indexes` (71 of 71). The API ran as `crossengin_app` with the shipped
  compose command, minus the flags that need an AI model or the network (`--ai-design`,
  `--workflow-workers`, `--schedule-ms`, `--emit-entity-events`, `--fx-rates-source`,
  `--agent-runs`), plus `--pack-catalog` with six packs signed by `crossengin pack sign` in scratch
  (not committed), `--pack-publisher-key`, `--allow-plaintext-phi` and the flags below. Companies:
  `acme` (served `erp-core`) and `retailco` (assigned `erp-retail`). The installing person signed
  in with credential login.
  - **Compliance:** a `pci` pack was 409 `incompatible` for `acme` and 201 for `retailco`; a
    `nist_800_53` pack was 409 `incompatible` for both.
  - **Platform version, no flag:** boot line `platformVersion (0.4.0, this build's version)`. A pack
    whose signed manifest needs 0.4.0 was 201; one needing 0.5.0 was 409 `incompatible` (it was
    `compatibility_fact_unknown` before this change).
  - **Platform version, `--marketplace-platform-version 0.5.0`:** boot line `0.5.0 from
    --marketplace-platform-version, overriding this build's 0.4.0`; the 0.5.0 pack was 201.
  - **Plan tier, `--module-billing`, a `professional` pack**, with `active` subscription rows
    inserted by hand as the owner: `acme` on `u10` was 409 `plan tier 'base' is below required
    'professional'`; `retailco` on `u50` was 201. `acme` set `trialing`: 409 `plan tier 'trial' …`.
    `acme` set `canceled`: 409 `compatibility_fact_unknown` with the plan-tier remedy. Without
    `--module-billing`: 409 `compatibility_fact_unknown`.
  - **Dedicated tenancy, `--marketplace-tenancy dedicated --marketplace-tenancy-revisit-ms 3000`:**
    with `retailco` set `deleted` by hand, `acme` was the only live company and the dedicated pack
    was 201. A second company was then created through `POST /v1/platform/tenants` while the server
    ran; within one interval the log read `[marketplace] dedicated-tenancy installs: 1 installed
    pack(s) require a dedicated tenant this deployment no longer admits; nothing is uninstalled. 1
    new notice(s) queued …`, naming the installation. One `automation.pack_tenancy_lapsed` dispatch
    was written into `acme` for the `platform_admin` role, completed by the drain, and read back
    from the signed-in administrator's `GET /v1/meta/notifications` with its title and sentence.
    The installation was still `installing`.
  - **Restart with `--marketplace-tenancy shared`:** the boot revisit named the same install as
    `declared shared` and queued 0 new notices.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A served manifest's compliance declaration is not evidence of controls. If a pack ever needs the controls, the requirement needs a second fact (controls applied), which no code produces. | CrossEngin platform | _unscheduled_ |
| `0.4.0` is a judgement. Releases must bump the root version by hand; nothing ties a bump to a tag or a changelog. | CrossEngin platform | _unscheduled_ |
| An install no installer completed records no version, so the revisit reports it when any catalogued version of its pack requires a dedicated tenant, which may over-report. Recording the requested version on the installation would make it exact. | CrossEngin platform | _unscheduled_ |
| The platform administrators are found by reading every live tenant's memberships once per platform-admin role, including suspended and archived tenants. A deployment with very many tenants pays that on each tenant-set change that has something to tell. | CrossEngin platform | _unscheduled_ |
| A change of standing (disproven, then shared) is not told again for the same install; the boot line says it. | CrossEngin platform | _unscheduled_ |

## References

- ADR-0593: the marketplace checks a pack against the company's real facts.
- ADR-0337 and register P0.8: applying compliance contributions adds inert entities.
- ADR-0500: notices about work nobody watched.
- ADR-0524: the module catalog and user bands.
- ADR-0597: `OPERATE_SERVER_VERSION` and `crossengin_build_info`.
