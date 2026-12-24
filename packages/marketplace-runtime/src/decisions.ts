import type {
  PackCompatibility,
  PackInstallation,
  PackInstallationSet,
  PackManifest,
  PackPublisherRegistry,
  PackSignature,
  PermissionResolution,
  SecurityReviewStatus,
  TenantContext,
  TenantFact,
} from "@crossengin/marketplace";

/**
 * Why an install request was refused at admission. Ordered by the pipeline that
 * emits them: an already-installed pack short-circuits before the publisher check, an
 * unregistered or invalid signature before compatibility, and so on — the first failing gate wins.
 *
 * Within the compatibility gate, `incompatible` (a fact this deployment knows refuses the pack)
 * outranks `compatibility_fact_unknown` (the pack constrains a fact this deployment does not know for
 * the tenant): the second's remedy is to supply the fact, which cannot help while the first stands.
 */
export const INSTALL_REJECTION_REASONS = [
  "already_installed",
  "legacy_signature_form",
  "publisher_unregistered",
  "pack_outside_publisher_namespace",
  "author_kind_not_registered",
  "signature_invalid",
  "release_pack_mismatch",
  "release_manifest_mismatch",
  "release_version_mismatch",
  "release_bundle_mismatch",
  "incompatible",
  "compatibility_fact_unknown",
  "review_required",
] as const;
export type InstallRejectionReason = (typeof INSTALL_REJECTION_REASONS)[number];

/** Everything the admission pipeline needs to decide an install request. */
export interface InstallRequest {
  readonly tenantId: string;
  readonly requestedBy: string;
  /** The pack manifest being installed (carries required/optional scopes + review triggers). */
  readonly pack: PackManifest;
  /** The specific version being installed. */
  readonly version: string;
  /** The digest of that version's bundle; the signed release must name it, as it must the version. */
  readonly bundleSha256: string;
  /** The version's platform/region/plan/compliance compatibility envelope. */
  readonly compatibility: PackCompatibility;
  /** The publisher's detached signature over the release (pack, version, manifest and bundle digests). */
  readonly signature: PackSignature;
  /**
   * The platform's pinned publisher keys. The signature is verified against the registered key its
   * fingerprint names, never against a key supplied with the pack, which any author can produce.
   */
  readonly publishers: PackPublisherRegistry;
  /** The version's security-review status (from its PackVersionRecord). */
  readonly securityReviewStatus: SecurityReviewStatus;
  /** The installing tenant's platform/region/plan/compliance context. */
  readonly tenantContext: TenantContext;
  /** The tenant's existing installations, for the already-installed guard. */
  readonly existing: PackInstallationSet;
}

/**
 * The outcome of `admitInstallation`:
 * - `admitted` — no required scopes pending, installation is in `installing`.
 * - `permission_pending` — required scopes await a grant; installation is in
 *   `permission_pending` with its `permissionGrants` seeded pending.
 * - `rejected` — a gate failed; `reason` + human-readable `reasons`.
 */
export type InstallDecision =
  | {
      readonly outcome: "admitted";
      readonly installation: PackInstallation;
      readonly resolution: PermissionResolution;
    }
  | {
      readonly outcome: "permission_pending";
      readonly installation: PackInstallation;
      readonly resolution: PermissionResolution;
    }
  | {
      readonly outcome: "rejected";
      readonly reason: InstallRejectionReason;
      readonly reasons: readonly string[];
      /** On `compatibility_fact_unknown`: the facts the pack constrains that the deployment does not know. */
      readonly undetermined?: readonly TenantFact[];
    };

/** Security-review states that clear the elevated-review gate. */
export const REVIEW_CLEARED_STATUSES: readonly SecurityReviewStatus[] = ["passed", "exempt"];
