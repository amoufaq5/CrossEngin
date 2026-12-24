import { quoteIdent } from "@crossengin/kernel/ddl";

/**
 * A money column widened to hold a finer minor unit (ADR-0528): `NUMERIC(16, 2)` to `NUMERIC(17, 3)`.
 *
 * Every value the old column holds is exactly representable in the new one — the scale grew and the
 * digits before the point did not shrink — so the `ALTER … TYPE` cannot fail on any row and cannot
 * change any value. That is what lets the owner's schema step apply it on a populated table, where a
 * type change is otherwise reported for a person to decide about (ADR-0290): there is nothing about
 * the existing rows to decide. The one cost is the rewrite, which takes an `ACCESS EXCLUSIVE` lock on
 * the table for as long as it runs.
 *
 * And it **must** be applied before the server writes a three-decimal amount: a column left at
 * `NUMERIC(16, 2)` rounds `10.125` to `10.13` on insert, in Postgres, with no error — the silent
 * rounding the widening exists to end.
 */
export interface NumericTypmod {
  readonly precision: number;
  readonly scale: number;
}

/** A `NUMERIC(p, s)` spelling — `format_type`'s `numeric(16,2)` or a plan's `NUMERIC(17, 3)` — or null. */
export function numericTypmod(type: string): NumericTypmod | null {
  const m = /^numeric\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(type.trim());
  if (m === null) return null;
  return { precision: Number(m[1]), scale: Number(m[2]) };
}

/**
 * Whether changing a column from `live` to `want` is a lossless widening: the scale does not shrink,
 * the integer digits do not shrink, and the two differ. Both must be `NUMERIC(p, s)`.
 */
export function isLosslessNumericWidening(live: string, want: string): boolean {
  const l = numericTypmod(live);
  const w = numericTypmod(want);
  if (l === null || w === null) return false;
  if (l.precision === w.precision && l.scale === w.scale) return false;
  return w.scale >= l.scale && w.precision - w.scale >= l.precision - l.scale;
}

/** Whether `live` holds fewer decimals than `want` — the state in which a write is silently rounded. */
export function numericNarrowerThanPlanned(live: string, want: string): boolean {
  const l = numericTypmod(live);
  const w = numericTypmod(want);
  return l !== null && w !== null && l.scale < w.scale;
}

/** The statement that widens one column. */
export function numericWideningSql(
  qualifiedTable: string,
  column: string,
  wantType: string,
): string {
  return `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${quoteIdent(column)} TYPE ${wantType};`;
}

/**
 * Thrown when a serving session that cannot alter the schema finds a planned decimal column holding
 * fewer decimals than the manifest declares. Serving it would round a fils to a cent on every write,
 * so the boot refuses and names the statements the owner's step (`operate-server column-schema`)
 * applies.
 */
export class NumericColumnsNarrowerThanPlanned extends Error {
  constructor(
    readonly columns: readonly string[],
    readonly statements: readonly string[],
  ) {
    super(
      `${columns.length.toString()} money column(s) hold fewer decimal places than the manifest declares, ` +
        `so a three-decimal amount (a fils of KWD, BHD, OMR, JOD) would be rounded on write: ` +
        `${columns.slice(0, 8).join(", ")}${columns.length > 8 ? ", …" : ""}. Run the owner's schema step ` +
        `(operate-server column-schema), which widens them losslessly, or run as the owner: ` +
        `${statements.slice(0, 3).join(" ")}${statements.length > 3 ? " …" : ""}`,
    );
    this.name = "NumericColumnsNarrowerThanPlanned";
  }
}
