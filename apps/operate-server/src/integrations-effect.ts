import type { PgConnection } from "@crossengin/kernel-pg";
import { resolvedFields } from "@crossengin/kernel/ddl";
import {
  ENTITY_EVENT_VERBS,
  entityEventName,
  entitySingularKey,
  eventNameSegment,
  localeBase,
  manifestLabel,
  pickManifestLocale,
  titleCaseIdentifier,
  valueLabelKeys,
  type Manifest,
} from "@crossengin/kernel/manifest";
import {
  lifecycleStateField,
  manifestScopedEffect,
  resourceSlug,
  type WriteEffect,
  type WriteEffectInput,
} from "@crossengin/operate-runtime";
import { isSensitiveDataClass, type DataClassification } from "@crossengin/types/meta-schema";

import type { EventSummary, OutboundEvent } from "./integrations-model.js";
import type { IntegrationService } from "./integrations-service.js";

/**
 * The write effect that queues a record event for every endpoint subscribed to it, in the entity
 * write's own transaction (ADR-0567) — so an event is queued exactly when the write commits, and a
 * write that rolled back leaves nothing behind. The name is the kernel's `entityEventName`
 * (`invoice.sent`, `payment.completed`, `salesorder.created`), the grammar every other producer of
 * an entity event uses, so what an administrator can subscribe to and what is produced cannot
 * disagree.
 *
 * **A failure to queue fails the write**, for the track-and-trace outbox's reason (ADR-0543): an
 * event a subscriber is owed and nothing remembers is the one outcome an outbox exists to prevent.
 * When nothing subscribes, the cost is one indexed read and no row.
 *
 * **No sensitive value leaves.** The webhook body's `data` carries only fields whose classification
 * is not one of `pii`, `phi`, `regulated` or `commercial_sensitive`, and the summary a Slack or Teams
 * message shows names the record by a number or name field that carries **no** classification at all
 * — never a value the manifest classified.
 */
export interface EntityEventShape {
  readonly title: string;
  /** The entity's singular label in Arabic, from the manifest's `i18n` bundle; the English words when it has none. */
  readonly titleAr: string;
  /** A lifecycle state's Arabic label (`moved to …`), the state's own English words when the bundle has none. */
  readonly stateAr: (state: string) => string;
  /** Field names a webhook body may carry. */
  readonly shareable: ReadonlySet<string>;
  /** The unclassified fields a message may name the record by, best first; the first with a value wins. */
  readonly labelFields: readonly string[];
}

const LABEL_NAMES = ["number", "name", "title", "subject", "reference", "display_name", "code"];

function words(entity: string): string {
  return entity.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
}

export function entityEventShapes(manifest: Manifest): ReadonlyMap<string, EntityEventShape> {
  const out = new Map<string, EntityEventShape>();
  for (const entity of manifest.entities ?? []) {
    const fields = resolvedFields(entity, manifest.traits ?? []);
    const shareable = new Set<string>(["id"]);
    const unclassified: string[] = [];
    for (const f of fields) {
      const c = (f as { classification?: DataClassification }).classification;
      if (c === undefined || !isSensitiveDataClass(c)) shareable.add(f.name);
      if (c === undefined && f.type.kind === "text") unclassified.push(f.name);
    }
    const own = `${entity.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()}_number`;
    const labelFields = [
      ...unclassified.filter((n) => n === own),
      ...unclassified.filter((n) => n !== own && n.endsWith("_number")),
      ...LABEL_NAMES.filter((n) => unclassified.includes(n)),
    ];
    const title = words(entity.name);
    const stateField = lifecycleStateField(manifest, entity.name);
    out.set(entity.name, {
      title,
      titleAr: arLabel(manifest, [entitySingularKey(entity.name)], title),
      stateAr: (state) =>
        arLabel(
          manifest,
          stateField === null ? [`value.${state}`] : valueLabelKeys(entity.name, stateField, state),
          titleCaseIdentifier(state),
        ),
      shareable,
      labelFields,
    });
  }
  return out;
}

/** A label from the manifest's Arabic bundle, or `fallback` when it carries none (ADR-0532's lookup). */
function arLabel(manifest: Manifest, keys: readonly string[], fallback: string): string {
  const locale = pickManifestLocale(manifest, "ar");
  return localeBase(locale) === "ar" ? manifestLabel(manifest, locale, keys, fallback) : fallback;
}

/** What happened, in Arabic: a phrase after the record's name, so no grammatical gender is guessed. */
const WHAT_AR: Readonly<Record<"create" | "update" | "delete", string>> = {
  create: "— تم الإنشاء",
  update: "— تم التحديث",
  delete: "— تم الحذف",
};

function verbFor(input: WriteEffectInput): string {
  if (input.operation === "transition")
    return eventNameSegment(input.transitionTo ?? "transitioned");
  return ENTITY_EVENT_VERBS[input.operation];
}

const WHAT: Readonly<Record<"create" | "update" | "delete", string>> = {
  create: "was created",
  update: "was updated",
  delete: "was deleted",
};

/** The outbound event one entity write produces; pure. */
export function recordEvent(
  input: WriteEffectInput,
  shape: EntityEventShape | undefined,
  occurredAt: string,
): OutboundEvent {
  const verb = verbFor(input);
  const event = entityEventName({ entity: input.entity, verb });
  const record = input.operation === "delete" ? (input.before ?? {}) : input.after;
  const recordId =
    typeof record["id"] === "string" && record["id"] !== "" ? record["id"] : input.id;
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (shape?.shareable.has(k) === true) data[k] = v;
  }
  let recordLabel: string | null = null;
  for (const field of shape?.labelFields ?? []) {
    const v = record[field];
    if (typeof v === "string" && v.trim() !== "") {
      recordLabel = v.trim().slice(0, 120);
      break;
    }
  }
  const toState = input.transitionTo ?? null;
  const summary: EventSummary = {
    title: shape?.title ?? input.entity,
    recordLabel,
    what:
      input.operation === "transition"
        ? `moved to ${toState ?? "a new state"}`
        : WHAT[input.operation],
    path:
      input.operation === "delete" || recordId === null
        ? null
        : `/e/${resourceSlug(input.entity)}/${encodeURIComponent(recordId)}`,
    ar: {
      title: shape?.titleAr ?? input.entity,
      what:
        input.operation === "transition"
          ? `— انتقل إلى ${toState === null ? "حالة جديدة" : (shape?.stateAr(toState) ?? titleCaseIdentifier(toState))}`
          : WHAT_AR[input.operation],
    },
  };
  return {
    event,
    occurredAt,
    tenantId: input.tenantId,
    sourceEntity: input.entity,
    sourceId: recordId,
    summary,
    data: {
      entity: input.entity,
      operation: input.operation,
      ...(input.operation === "transition" ? { toState: input.transitionTo ?? null } : {}),
      record: data,
    },
  };
}

export function integrationsEffect(
  service: IntegrationService,
  currentTransaction: () => PgConnection | undefined,
  now: () => Date = () => new Date(),
): WriteEffect {
  return manifestScopedEffect((manifest) => {
    const shapes = entityEventShapes(manifest);
    return async (input) => {
      const event = recordEvent(input, shapes.get(input.entity), now().toISOString());
      await service.publish(event, currentTransaction());
    };
  });
}
