import {
  FUNNEL_MAX_STEPS,
  compareGroupKeys,
  type AggregateValue,
  type GroupedRow,
  type Scalar,
} from "./report-builder-model.js";

/**
 * The arithmetic of a declared pivot, funnel and cohort report (ADR-0627). Pure: the routes read
 * every figure as the viewer — a pivot through the report builder's own grouped run on either path,
 * a funnel's steps and a cohort's periods through the database in one snapshot — and hand this
 * module what came back. Nothing here reads a record, decides who may see one, or converts money.
 */

// ---- pivot ----------------------------------------------------------------------------------------

/** Column keys one pivot shows at most. Past it the extra columns are cut and the answer says so. */
export const PIVOT_MAX_COLUMNS = 50;

type Figures = Readonly<Record<string, AggregateValue>>;

export interface PivotColumn {
  /** One key per column field, in the column fields' order. */
  readonly keys: readonly Scalar[];
  /** The value read through a reference for each column field, or null when there is none or it is withheld. */
  readonly labels: readonly Scalar[];
  /** The column's margin: its figures over every row (ADR-0636), or null when no margin was read for it. */
  readonly total: Figures | null;
}

export interface PivotRow {
  readonly keys: readonly Scalar[];
  readonly labels: readonly Scalar[];
  /** One entry per shown column, in the columns' order: the measures there, or null for an empty cell. */
  readonly cells: readonly (Figures | null)[];
  /** The row's margin: its figures over every column (ADR-0636), or null when no margin was read for it. */
  readonly total: Figures | null;
}

/**
 * A pivot's margins as read (ADR-0636): the grouped run by the row fields alone, the grouped run by the
 * column fields alone, and the report's own totals. Each is read as its own grouping rather than
 * added up from the cells, because an average or a lowest value cannot be combined from cells and a
 * cut table's cells are not every record.
 */
export interface PivotMarginsInput {
  /** The row fields' margin groups. A cut margin run leaves a shown row with no margin, which `marginsComplete` says. */
  readonly rows: readonly GroupedRow[];
  readonly columns: readonly GroupedRow[];
  readonly grand: Figures;
  /**
   * With two or more row fields, the subtotals at each level (ADR-0646, ADR-0656): one entry per
   * level `L` from 1 to one less than the row fields, holding the grouped run by the first `L` row
   * fields and the column fields (one figure per shown column), and by the first `L` row fields alone
   * (the subtotal's own total). Each is its own grouping, never a sum of the rows above it. Absent or
   * null with one row field.
   */
  readonly subtotals?: readonly PivotSubtotalLevelInput[] | null;
}

/** One subtotal level as read (ADR-0656): the groupings by the first `level` row fields. */
export interface PivotSubtotalLevelInput {
  /** How many leading row fields the subtotal fixes: 1 to one less than the row fields. */
  readonly level: number;
  readonly cells: readonly GroupedRow[];
  readonly totals: readonly GroupedRow[];
}

/**
 * A subtotal of a pivot with two or more row fields (ADR-0646, ADR-0656): the figures of every row
 * sharing the values of its first `level` row fields, per shown column and over every column. It sits
 * after the last row with those values, since rows are ordered field by field; where a row ends more
 * than one prefix, the deeper subtotal comes first.
 */
export interface PivotSubtotal {
  /** How many leading row fields this subtotal fixes; 1 is the first row field's subtotal. */
  readonly level: number;
  /** The first `level` row fields' keys. */
  readonly keys: readonly Scalar[];
  readonly labels: readonly Scalar[];
  /** One entry per shown column: the subtotal there, or null when no record of these values falls in it. */
  readonly cells: readonly (Figures | null)[];
  /** Over every column, or null when the subtotal grouping was cut before these values. */
  readonly total: Figures | null;
}

export interface PivotTable {
  /** The row fields' group keys, in order. */
  readonly rowKeys: readonly string[];
  /** The column fields' group keys, in order. */
  readonly columnKeys: readonly string[];
  readonly measureKeys: readonly string[];
  readonly columns: readonly PivotColumn[];
  readonly rows: readonly PivotRow[];
  /** The figures over every record the report counts: the report's own totals. */
  readonly grandTotal: Figures;
  /**
   * True when every shown row and column has its margin. False when a margin run was cut and a shown
   * row or column has none, which is said rather than left blank.
   */
  readonly marginsComplete: boolean;
  /**
   * With two or more row fields, one subtotal per value of each leading prefix of the row fields the
   * shown rows hold, in the order they are shown (ADR-0646, ADR-0656); null with one row field.
   */
  readonly subtotals: readonly PivotSubtotal[] | null;
  /**
   * True when every subtotal's every non-empty cell and its total were read. False when a subtotal
   * grouping was cut before a shown value, which is said rather than shown as a blank. True with one
   * row field, where there is nothing to read.
   */
  readonly subtotalsComplete: boolean;
  /** Cells shown (non-empty intersections, after any cut). */
  readonly cellsShown: number;
  /** Cells there were in all: every (row, column) group that held a record. */
  readonly cellsTotal: number;
  /** Column keys past `PIVOT_MAX_COLUMNS`, cut from the table. */
  readonly columnsCut: number;
  /** True when any cell that exists is not shown: the group cut, or the column cut. */
  readonly truncated: boolean;
}

/** One tuple of group keys as a map key: JSON keeps a number and its numeral apart. */
function tupleId(keys: readonly Scalar[]): string {
  return JSON.stringify(keys);
}

function compareTuples(a: readonly Scalar[], b: readonly Scalar[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const c = compareGroupKeys(a[i] ?? null, b[i] ?? null);
    if (c !== 0) return c;
  }
  return 0;
}

/** One group's keys for `keys` as a map key, the id a margin is matched to its row or column by. */
export function pivotKeyId(g: GroupedRow, keys: readonly string[]): string {
  return tupleId(keys.map((k) => g.keys[k] ?? null));
}

/**
 * The columns a pivot shows (ADR-0656): the column keys the read cells hold, in group-key order, cut
 * at `maxColumns`. One definition for `pivotOf` and for the margin reads that must find each shown
 * column's margin, so the two cannot disagree about which columns are shown.
 */
export function pivotShownColumnIds(
  groups: readonly GroupedRow[],
  columnKeys: readonly string[],
  maxColumns: number = PIVOT_MAX_COLUMNS,
): readonly string[] {
  const cols = new Map<string, readonly Scalar[]>();
  for (const g of groups) {
    const keys = columnKeys.map((k) => g.keys[k] ?? null);
    const id = tupleId(keys);
    if (!cols.has(id)) cols.set(id, keys);
  }
  return [...cols.keys()]
    .sort((a, b) => compareTuples(cols.get(a)!, cols.get(b)!))
    .slice(0, maxColumns);
}

/**
 * The margin groups a pivot's shown cells need (ADR-0656), by id: each shown row's margin, each shown
 * column's, and at each subtotal level each prefix's total and each (prefix, shown column) cell a
 * shown row holds. A margin grouping read in pages stops as soon as it has found every id here, and a
 * grouping that reached its ceiling first leaves one of them unread, which `pivotOf` says.
 */
export interface PivotMarginNeeds {
  readonly rows: ReadonlySet<string>;
  readonly columns: ReadonlySet<string>;
  /** Per level `L` (1-based), the ids over the first `L` row fields and the column fields. */
  readonly subtotalCells: ReadonlyMap<number, ReadonlySet<string>>;
  /** Per level `L`, the ids over the first `L` row fields. */
  readonly subtotalTotals: ReadonlyMap<number, ReadonlySet<string>>;
}

export function pivotMarginNeeds(input: {
  readonly rowKeys: readonly string[];
  readonly columnKeys: readonly string[];
  readonly groups: readonly GroupedRow[];
  readonly maxColumns?: number;
}): PivotMarginNeeds {
  const shown = new Set(pivotShownColumnIds(input.groups, input.columnKeys, input.maxColumns));
  const rows = new Set<string>();
  const subtotalCells = new Map<number, Set<string>>();
  const subtotalTotals = new Map<number, Set<string>>();
  for (let level = 1; level < input.rowKeys.length; level += 1) {
    subtotalCells.set(level, new Set());
    subtotalTotals.set(level, new Set());
  }
  for (const g of input.groups) {
    rows.add(pivotKeyId(g, input.rowKeys));
    const colShown = shown.has(pivotKeyId(g, input.columnKeys));
    for (let level = 1; level < input.rowKeys.length; level += 1) {
      const prefix = input.rowKeys.slice(0, level);
      subtotalTotals.get(level)!.add(pivotKeyId(g, prefix));
      if (colShown) subtotalCells.get(level)!.add(pivotKeyId(g, [...prefix, ...input.columnKeys]));
    }
  }
  return { rows, columns: shown, subtotalCells, subtotalTotals };
}

/** One page of a margin grouping as a store answered it (ADR-0656, ADR-0662). */
export interface MarginPage<C> {
  /** The page's groups, in key order. */
  readonly groups: readonly GroupedRow[];
  /** Groups the store returned before any cut of its own; fewer than asked is the last page. */
  readonly returned: number;
  /**
   * On the first page, every group there is; on a later page, the groups from the cursor on (the
   * store counts only what lies after it, ADR-0662). 0 when there was nothing there.
   */
  readonly groupCount: number;
  /** Where the next page starts: the store's own keys of this page's last group, null when it had none. */
  readonly after: C | null;
}

/**
 * Why a margin grouping stopped reading (ADR-0662), so `read < total` cannot be taken for a cut:
 *  - `all_groups_read`: there were no more groups (`read` equals `total`);
 *  - `every_needed_margin_read`: every margin a shown cell needs was found, so the rest were left;
 *  - `ceiling`: reading stopped at the ceiling before the groups ran out — on the database path only
 *    with a needed margin still unread. Whether a shown row or column lacks its margin is what
 *    `pivotOf`'s `marginsComplete` says, by matching.
 */
export type MarginStop = "all_groups_read" | "every_needed_margin_read" | "ceiling";

/**
 * A margin grouping read page by page (ADR-0656): in pages of `pageSize`, each page starting after
 * the last group of the one before (a keyset, ADR-0662), stopping as soon as every id in `needed` has
 * been read (a margin a shown cell needs, keyed by `idOf`), the groups run out, or `ceiling` groups
 * were read. The first page is always read, so a grouping that needs nothing still says how many
 * groups there are. `read` and `total` are what the answer reports and `stopped` says which of the
 * three ended it.
 */
export async function readMarginPages<C>(input: {
  readonly fetch: (after: C | null, limit: number) => Promise<MarginPage<C> | null>;
  readonly needed: ReadonlySet<string>;
  readonly idOf: (g: GroupedRow) => string;
  readonly pageSize: number;
  readonly ceiling: number;
}): Promise<{
  readonly groups: readonly GroupedRow[];
  readonly read: number;
  readonly total: number;
  readonly pages: number;
  readonly stopped: MarginStop;
} | null> {
  const pending = new Set(input.needed);
  const groups: GroupedRow[] = [];
  let total = 0;
  let pages = 0;
  let after: C | null = null;
  for (;;) {
    const limit = Math.min(input.pageSize, input.ceiling - groups.length);
    const page: MarginPage<C> | null = await input.fetch(after, limit);
    if (page === null) return null;
    pages += 1;
    const before = groups.length;
    groups.push(...page.groups);
    // A later page counts the groups from its cursor on, so what was read before it is added back.
    // Inside one snapshot every page agrees; outside one the largest answer stands.
    total = Math.max(total, before + page.groupCount, groups.length);
    for (const g of page.groups) pending.delete(input.idOf(g));
    // Fewer groups than asked, or no cursor to go on from, is the store saying nothing lies past
    // this page: then what was read is every group, whatever an earlier page's count said.
    const exhausted = page.returned < limit || page.after === null || groups.length >= total;
    if (exhausted) total = groups.length;
    if (exhausted || pending.size === 0 || groups.length >= input.ceiling) {
      const stopped: MarginStop = exhausted
        ? "all_groups_read"
        : pending.size === 0
          ? "every_needed_margin_read"
          : "ceiling";
      return { groups, read: groups.length, total, pages, stopped };
    }
    after = page.after;
  }
}

function measuresOf(v: Figures, measureKeys: readonly string[]): Figures {
  const out: Record<string, AggregateValue> = {};
  for (const m of measureKeys) if (v[m] !== undefined) out[m] = v[m]!;
  return out;
}

/**
 * A grouped report's rows — grouped by the row fields, then the column fields — laid out as a table.
 * Rows and columns are in the report builder's own group-key order (ADR-0620), field by field, so the
 * table orders the same on the database and the record path. A cell is the group's own figures,
 * unchanged: money stays per currency, and a withheld measure stays withheld. Margins, when read, are
 * the separate groupings' own figures beside each row and column, matched by key, never sums of cells.
 */
export function pivotOf(input: {
  readonly rowKeys: readonly string[];
  readonly columnKeys: readonly string[];
  readonly measureKeys: readonly string[];
  /** The grouped run's groups. Named `groups`, not `rows`: they are a report's groups, not a database page. */
  readonly groups: readonly GroupedRow[];
  /** Groups there were in all, which can be more than `groups` when the run cut them. */
  readonly groupsTotal: number;
  readonly margins: PivotMarginsInput;
  readonly maxColumns?: number;
}): PivotTable {
  const maxColumns = input.maxColumns ?? PIVOT_MAX_COLUMNS;
  const pick = (g: GroupedRow, keys: readonly string[]) => ({
    keys: keys.map((k) => g.keys[k] ?? null),
    labels: keys.map((k) => g.labels[k] ?? null),
  });
  const cols = new Map<string, { keys: Scalar[]; labels: Scalar[] }>();
  const rows = new Map<string, { keys: Scalar[]; labels: Scalar[] }>();
  const cells = new Map<string, Map<string, Figures>>();
  for (const g of input.groups) {
    const r = pick(g, input.rowKeys);
    const c = pick(g, input.columnKeys);
    const rid = tupleId(r.keys);
    const cid = tupleId(c.keys);
    if (!rows.has(rid)) {
      rows.set(rid, r);
      cells.set(rid, new Map());
    }
    if (!cols.has(cid)) cols.set(cid, c);
    cells.get(rid)!.set(cid, g.values);
  }
  const marginOf = (groups: readonly GroupedRow[], keys: readonly string[]) =>
    new Map(groups.map((g) => [tupleId(keys.map((k) => g.keys[k] ?? null)), g.values] as const));
  const rowMargins = marginOf(input.margins.rows, input.rowKeys);
  const colMargins = marginOf(input.margins.columns, input.columnKeys);
  const rowIds = [...rows.keys()].sort((a, b) =>
    compareTuples(rows.get(a)!.keys, rows.get(b)!.keys),
  );
  const shownCols = pivotShownColumnIds(input.groups, input.columnKeys, maxColumns);
  const columnsCut = cols.size - shownCols.length;
  let cellsShown = 0;
  let marginsComplete = true;
  const totalFor = (margins: Map<string, Figures>, id: string): Figures | null => {
    const v = margins.get(id);
    if (v === undefined) {
      marginsComplete = false;
      return null;
    }
    return measuresOf(v, input.measureKeys);
  };
  const outRows: PivotRow[] = rowIds.map((rid) => {
    const r = rows.get(rid)!;
    const byCol = cells.get(rid)!;
    return {
      keys: r.keys,
      labels: r.labels,
      cells: shownCols.map((cid) => {
        const v = byCol.get(cid);
        if (v === undefined) return null;
        cellsShown += 1;
        return measuresOf(v, input.measureKeys);
      }),
      total: totalFor(rowMargins, rid),
    };
  });
  const outCols: PivotColumn[] = shownCols.map((cid) => {
    const c = cols.get(cid)!;
    return { keys: c.keys, labels: c.labels, total: totalFor(colMargins, cid) };
  });
  // Subtotals at each level of the row fields (ADR-0646, ADR-0656), read as their own groupings and
  // matched by key. A cell with no subtotal group is empty only when no shown row of that prefix has a
  // cell in that column; otherwise the subtotal grouping was cut before it, which `subtotalsComplete`
  // says. They are listed in the order they are shown: after the last row of each prefix, deepest
  // level first.
  let subtotals: PivotSubtotal[] | null = null;
  let subtotalsComplete = true;
  if (input.rowKeys.length >= 2) {
    const levels = new Map<
      number,
      {
        cells: Map<string, Figures>;
        totals: Map<string, Figures>;
        members: Map<string, string[]>;
      }
    >();
    for (let level = 1; level < input.rowKeys.length; level += 1) {
      const read = (input.margins.subtotals ?? []).find((l) => l.level === level);
      const prefix = input.rowKeys.slice(0, level);
      const cellsAt = new Map<string, Figures>();
      for (const g of read?.cells ?? [])
        cellsAt.set(`${pivotKeyId(g, prefix)}\u0000${pivotKeyId(g, input.columnKeys)}`, g.values);
      const totalsAt = new Map<string, Figures>();
      for (const g of read?.totals ?? []) totalsAt.set(pivotKeyId(g, prefix), g.values);
      levels.set(level, { cells: cellsAt, totals: totalsAt, members: new Map() });
    }
    const prefixId = (keys: readonly Scalar[], level: number) => tupleId(keys.slice(0, level));
    // The shown rows sharing each prefix, so a subtotal cell is known empty rather than cut.
    for (const rid of rowIds) {
      const keys = rows.get(rid)!.keys;
      for (const [level, at] of levels) {
        const fid = prefixId(keys, level);
        const list = at.members.get(fid);
        if (list === undefined) at.members.set(fid, [rid]);
        else list.push(rid);
      }
    }
    const subs: PivotSubtotal[] = [];
    rowIds.forEach((rid, i) => {
      const r = rows.get(rid)!;
      const next = rowIds[i + 1] === undefined ? undefined : rows.get(rowIds[i + 1]!)!;
      for (let level = input.rowKeys.length - 1; level >= 1; level -= 1) {
        const fid = prefixId(r.keys, level);
        if (next !== undefined && prefixId(next.keys, level) === fid) continue;
        const at = levels.get(level)!;
        const members = at.members.get(fid) ?? [];
        const cellsOut = shownCols.map((cid) => {
          const v = at.cells.get(`${fid}\u0000${cid}`);
          if (v !== undefined) return measuresOf(v, input.measureKeys);
          if (members.some((x) => cells.get(x)!.has(cid))) subtotalsComplete = false;
          return null;
        });
        const t = at.totals.get(fid);
        if (t === undefined) subtotalsComplete = false;
        subs.push({
          level,
          keys: r.keys.slice(0, level),
          labels: r.labels.slice(0, level),
          cells: cellsOut,
          total: t === undefined ? null : measuresOf(t, input.measureKeys),
        });
      }
    });
    subtotals = subs;
  }
  const cellsTotal = Math.max(input.groupsTotal, input.groups.length);
  return {
    rowKeys: input.rowKeys,
    columnKeys: input.columnKeys,
    measureKeys: input.measureKeys,
    columns: outCols,
    rows: outRows,
    grandTotal: measuresOf(input.margins.grand, input.measureKeys),
    marginsComplete,
    subtotals,
    subtotalsComplete,
    cellsShown,
    cellsTotal,
    columnsCut,
    truncated: cellsShown < cellsTotal,
  };
}

// ---- shared ----------------------------------------------------------------------------------------

/** A share of a whole as a percentage at one decimal place, or null over a whole of zero. */
export function percentOf(part: number, whole: number): number | null {
  if (whole === 0) return null;
  return Math.round((part / whole) * 1000) / 10;
}

const DAY_MS = 86_400_000;

// ---- funnel ----------------------------------------------------------------------------------------

/** Steps one funnel may declare; past it the report is not runnable. Declared beside the definition. */
export { FUNNEL_MAX_STEPS };

/** A declared ISO 8601 window, `P<n>D|W|M|Y`, as an amount and a unit. */
export interface FunnelWindow {
  readonly declared: string;
  readonly amount: number;
  readonly unit: "D" | "W" | "M" | "Y";
}

/** A funnel's `timeWindow`, or null when it is not one this engine reads (no amount, or none at all). */
export function parseFunnelWindow(declared: string): FunnelWindow | null {
  const m = /^P(\d{1,4})([DWMY])$/.exec(declared);
  if (m === null) return null;
  const amount = Number(m[1]);
  if (!Number.isSafeInteger(amount) || amount < 1) return null;
  return { declared, amount, unit: m[2] as FunnelWindow["unit"] };
}

/**
 * The first instant of a window that ends at `now`: whole days back for `D` and `W`, calendar months
 * and years back for `M` and `Y` (a day past the end of a shorter month is the month's last day, so
 * 31 March less one month is 28 or 29 February).
 */
export function funnelWindowStart(now: Date, w: FunnelWindow): Date {
  if (w.unit === "D") return new Date(now.getTime() - w.amount * DAY_MS);
  if (w.unit === "W") return new Date(now.getTime() - w.amount * 7 * DAY_MS);
  const months = w.unit === "M" ? w.amount : w.amount * 12;
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() - months;
  const target = new Date(
    Date.UTC(
      y,
      m,
      1,
      now.getUTCHours(),
      now.getUTCMinutes(),
      now.getUTCSeconds(),
      now.getUTCMilliseconds(),
    ),
  );
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(now.getUTCDate(), lastDay));
  return target;
}

export interface FunnelStepResult {
  readonly name: string;
  readonly count: number;
  /** This step's records as a share of the step before (null for the first, or after an empty step). */
  readonly fromPrevious: number | null;
  /** This step's records as a share of the first step's. */
  readonly fromFirst: number | null;
}

/**
 * Each step's count beside its conversion. Counts are of records meeting this step's condition and
 * every condition before it, so they never rise from one step to the next.
 */
export function funnelSteps(
  steps: readonly { readonly name: string; readonly count: number }[],
): readonly FunnelStepResult[] {
  const first = steps[0]?.count ?? 0;
  return steps.map((s, i) => ({
    name: s.name,
    count: s.count,
    fromPrevious: i === 0 ? null : percentOf(s.count, steps[i - 1]!.count),
    fromFirst: i === 0 ? null : percentOf(s.count, first),
  }));
}

// ---- cohort ----------------------------------------------------------------------------------------

/** Cohorts (periods of the cohort field) one cohort report shows at most: the latest ones. */
export const COHORT_MAX_ROWS = 60;

export const COHORT_BUCKETS = ["day", "month", "year"] as const;
export type CohortBucket = (typeof COHORT_BUCKETS)[number];

/** A bucket key (`YYYY-MM-DD`, `YYYY-MM` or `YYYY`) as the first UTC instant of its period. */
export function bucketKeyStart(key: string, bucket: CohortBucket): Date | null {
  const m =
    bucket === "day"
      ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
      : bucket === "month"
        ? /^(\d{4})-(\d{2})$/.exec(key)
        : /^(\d{4})$/.exec(key);
  if (m === null) return null;
  const y = Number(m[1]);
  const mo = m[2] === undefined ? 0 : Number(m[2]) - 1;
  const d = m[3] === undefined ? 1 : Number(m[3]);
  const at = new Date(Date.UTC(y, mo, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo || at.getUTCDate() !== d) return null;
  return at;
}

/** A bucket's first instant in the wire spelling of a field of this kind, as a filter bound. */
export function bucketBound(
  key: string,
  bucket: CohortBucket,
  kind: "date" | "datetime",
): string | null {
  const at = bucketKeyStart(key, bucket);
  if (at === null) return null;
  return kind === "datetime" ? at.toISOString() : at.toISOString().slice(0, 10);
}

/** Whole periods from the cohort's period to the activity's, or null when a key is not a period. */
export function periodOffset(
  cohort: string,
  activity: string,
  bucket: CohortBucket,
): number | null {
  const a = bucketKeyStart(cohort, bucket);
  const b = bucketKeyStart(activity, bucket);
  if (a === null || b === null) return null;
  if (bucket === "day") return Math.round((b.getTime() - a.getTime()) / DAY_MS);
  if (bucket === "month")
    return b.getUTCFullYear() * 12 + b.getUTCMonth() - (a.getUTCFullYear() * 12 + a.getUTCMonth());
  return b.getUTCFullYear() - a.getUTCFullYear();
}

export interface CohortCell {
  readonly offset: number;
  readonly count: number;
  /** Of the cohort's records. */
  readonly percent: number | null;
}

export interface CohortRow {
  readonly cohort: string;
  readonly size: number;
  /** One cell per offset `0 .. retentionBuckets - 1`. */
  readonly cells: readonly CohortCell[];
  /** Records whose activity falls in a period before their cohort's. */
  readonly beforeCohort: number;
  /** Records whose activity falls at or past `retentionBuckets` periods after their cohort's. */
  readonly beyondWindow: number;
  /** Records with no activity matching the retention condition. */
  readonly withoutEvent: number;
}

export interface CohortTable {
  readonly bucket: CohortBucket;
  readonly retentionBuckets: number;
  readonly rows: readonly CohortRow[];
  /** Pair keys no period could be read from — counted, never placed. */
  readonly unreadableKeys: number;
}

/**
 * The cohort table from two readings of one snapshot: each cohort's size, and how many of its records
 * had their activity in each period. A record counts once, in the period its activity date falls in,
 * so a row's cells, its before and beyond counts and its records without the event add up to its size,
 * less any record whose activity period could not be read (counted in `unreadableKeys`).
 */
export function cohortOf(input: {
  readonly bucket: CohortBucket;
  readonly retentionBuckets: number;
  /** Cohorts to show, oldest first, with their sizes. */
  readonly sizes: readonly { readonly cohort: string; readonly size: number }[];
  /** (cohort, activity period, records) for records whose activity met the retention condition. */
  readonly pairs: readonly {
    readonly cohort: string | null;
    readonly activity: string | null;
    readonly count: number;
  }[];
}): CohortTable {
  const shown = new Set(input.sizes.map((s) => s.cohort));
  const offsets = new Map<string, number[]>();
  const before = new Map<string, number>();
  const beyond = new Map<string, number>();
  const withEvent = new Map<string, number>();
  let unreadableKeys = 0;
  for (const s of input.sizes)
    offsets.set(s.cohort, new Array<number>(input.retentionBuckets).fill(0));
  for (const p of input.pairs) {
    if (p.cohort === null || !shown.has(p.cohort) || p.activity === null) continue;
    const k = periodOffset(p.cohort, p.activity, input.bucket);
    // A record whose activity is present is not "without the event" even when its period cannot be
    // read; it is counted among the unreadable keys instead of being placed.
    withEvent.set(p.cohort, (withEvent.get(p.cohort) ?? 0) + p.count);
    if (k === null) {
      unreadableKeys += p.count;
      continue;
    }
    if (k < 0) before.set(p.cohort, (before.get(p.cohort) ?? 0) + p.count);
    else if (k >= input.retentionBuckets)
      beyond.set(p.cohort, (beyond.get(p.cohort) ?? 0) + p.count);
    else offsets.get(p.cohort)![k]! += p.count;
  }
  return {
    bucket: input.bucket,
    retentionBuckets: input.retentionBuckets,
    unreadableKeys,
    rows: input.sizes.map((s) => ({
      cohort: s.cohort,
      size: s.size,
      cells: offsets.get(s.cohort)!.map((count, offset) => ({
        offset,
        count,
        percent: percentOf(count, s.size),
      })),
      beforeCohort: before.get(s.cohort) ?? 0,
      beyondWindow: beyond.get(s.cohort) ?? 0,
      withoutEvent: Math.max(0, s.size - (withEvent.get(s.cohort) ?? 0)),
    })),
  };
}
