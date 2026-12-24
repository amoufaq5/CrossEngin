import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";

import { currencyMinorUnits } from "./currency-minor-units.js";
import { parseDecimal } from "./decimal.js";
import {
  isWholeQuantum,
  LEDGER_MONEY_SCALE,
  moneyFinerThanLedger,
  moneyUnits,
  quantumOfCurrency,
} from "./money.js";
import type { WriteGuard } from "./write-guards.js";

/**
 * Which fields of which entities hold money, and in which currency (ADR-0528) — read off the
 * manifest's `money` marker on a `decimal` field, never guessed from a field's name.
 */
export interface MoneyEntityFields {
  /** Fields in the record's own currency (or, with no `currency` field, its document's). */
  readonly transaction: readonly string[];
  /** Fields in the tenant's functional currency. */
  readonly functional: readonly string[];
  /** Whether the entity carries its own `currency` field. */
  readonly ownCurrency: boolean;
  /**
   * With no `currency` of its own, the reference fields whose target does carry one, in declaration
   * order — a line's document. The first that names a record decides the line's currency.
   */
  readonly parents: readonly { readonly field: string; readonly target: string }[];
}

export type MoneyFieldIndex = ReadonlyMap<string, MoneyEntityFields>;

/** The field a money amount's own currency is read from: the same name on every pack entity. */
export const MONEY_CURRENCY_FIELD = "currency";

/** Every entity declaring a money field, with its money fields split by currency. */
export function moneyFieldIndexFromManifest(manifest: Manifest): MoneyFieldIndex {
  const traits = manifest.traits ?? [];
  const entities = manifest.entities ?? [];
  const carriesCurrency = new Set(
    entities
      .filter((e) => resolvedFields(e, traits).some((f) => f.name === MONEY_CURRENCY_FIELD))
      .map((e) => e.name),
  );
  const out = new Map<string, MoneyEntityFields>();
  for (const entity of entities) {
    const fields = resolvedFields(entity, traits);
    const transaction: string[] = [];
    const functional: string[] = [];
    for (const f of fields) {
      if (f.type.kind !== "decimal" || f.type.money === undefined) continue;
      (f.type.money === "functional" ? functional : transaction).push(f.name);
    }
    if (transaction.length === 0 && functional.length === 0) continue;
    const ownCurrency = carriesCurrency.has(entity.name);
    const parents = ownCurrency
      ? []
      : fields.flatMap((f) =>
          f.type.kind === "reference" && carriesCurrency.has(f.type.target)
            ? [{ field: f.name, target: f.type.target }]
            : [],
        );
    out.set(entity.name, { transaction, functional, ownCurrency, parents });
  }
  return out;
}

export interface MoneyMinorUnitGuardConfig {
  readonly index: MoneyFieldIndex;
  /** The tenant's functional currency; absent or unanswered, a `functional` field is held to two places. */
  readonly resolveFunctionalCurrency?: (tenantId: string) => Promise<string | undefined>;
}

/** A value a client wrote, as a sentence fragment that cannot carry a long payload. */
function shown(value: unknown): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

/**
 * Refuses a money amount finer than its currency's minor unit (ADR-0528): **422
 * `amount_finer_than_currency`**. Every money column is stored to three decimals so a KWD fils fits,
 * which also means the column itself no longer stops a USD amount of 10.005 or a JPY amount of 1.50
 * — so this does, by the currency the amount is in, and refuses rather than rounds, because a figure
 * rounded on its way in is a document that no longer says what its author wrote.
 *
 * Checked on create, and on an update when a money field or the currency changes. Two reads are
 * avoided wherever the answer cannot depend on them: an amount that is a whole major unit is a whole
 * minor unit of every currency the ledger holds, so a line's document and the tenant's functional
 * currency are looked up only for an amount with a fraction.
 */
export function moneyMinorUnitGuard(config: MoneyMinorUnitGuardConfig): WriteGuard {
  return async (input) => {
    if (input.operation !== "create" && input.operation !== "update") return null;
    const fields = config.index.get(input.entity);
    if (fields === undefined) return null;
    const changed = (f: string): boolean =>
      input.before === null || input.before[f] !== input.after[f];
    const currencyChanged = fields.ownCurrency && changed(MONEY_CURRENCY_FIELD);
    const fractional = (f: string): boolean => {
      const units = moneyUnits(input.after[f]);
      return (
        moneyFinerThanLedger(input.after[f]) ||
        (units !== null && units % 10n ** BigInt(LEDGER_MONEY_SCALE) !== 0n)
      );
    };
    const due = (f: string): boolean =>
      input.after[f] !== undefined &&
      input.after[f] !== null &&
      input.after[f] !== "" &&
      parseDecimal(input.after[f]) !== null &&
      (currencyChanged || changed(f)) &&
      fractional(f);

    const transaction = fields.transaction.filter(due);
    if (transaction.length > 0) {
      let currency: unknown = fields.ownCurrency ? input.after[MONEY_CURRENCY_FIELD] : undefined;
      if (!fields.ownCurrency) {
        for (const parent of fields.parents) {
          const ref = input.after[parent.field];
          if (typeof ref !== "string" || ref.length === 0) continue;
          const doc = await input.store.get(input.tenantId, parent.target, ref);
          if (doc !== null) {
            currency = doc[MONEY_CURRENCY_FIELD];
            break;
          }
        }
      }
      const refusal = finer(input.entity, transaction, input.after, currency);
      if (refusal !== null) return refusal;
    }
    const functional = fields.functional.filter(due);
    if (functional.length > 0) {
      const currency = config.resolveFunctionalCurrency
        ? await config.resolveFunctionalCurrency(input.tenantId)
        : undefined;
      const refusal = finer(input.entity, functional, input.after, currency);
      if (refusal !== null) return refusal;
    }
    return null;
  };
}

function finer(
  entity: string,
  fields: readonly string[],
  record: Readonly<Record<string, unknown>>,
  currency: unknown,
): { status: number; error: string; detail: string } | null {
  const code = typeof currency === "string" && currency.length > 0 ? currency.toUpperCase() : null;
  const quantum = quantumOfCurrency(code);
  const places = currencyMinorUnits(code);
  for (const f of fields) {
    const units = moneyUnits(record[f]);
    if (units === null) continue;
    if (!moneyFinerThanLedger(record[f]) && isWholeQuantum(units, quantum)) continue;
    return {
      status: 422,
      error: "amount_finer_than_currency",
      detail:
        `${entity}.${f} is ${shown(record[f])}, which is finer than ` +
        `${code === null ? "the default two decimal places" : `${code}'s ${String(places)} decimal place${places === 1 ? "" : "s"}`}; ` +
        `send it as a whole ${places === 0 ? "unit" : "minor unit"}${code === null ? "" : ` of ${code}`} — it is refused rather than rounded`,
    };
  }
  return null;
}
