/**
 * What every import reader hands on (ADR-0585): a header and rows of text cells, numbered as the
 * source shows them. CSV produced this shape first (ADR-0497); JSON Lines and Excel produce it too,
 * so the mapping, the preview and the idempotency key downstream are one code path whatever the file
 * was, and a row is identified by the same row number a person sees in their own program.
 *
 * The header rules are shared here so the three readers cannot come to disagree about them: a header
 * is trimmed, may not be blank, and may not repeat another case-insensitively — because the mapping
 * matches a header to a field by a case-folded name, two headers differing only in case would be one
 * column to it.
 */

export interface TabularRow {
  /** The row's number as its source shows it: a spreadsheet row, or a JSON Lines line. */
  readonly rowNumber: number;
  readonly cells: readonly string[];
}

export type HeaderRefusal = "too_many_columns" | "header_blank" | "header_duplicate";

/** The header checks every reader applies, in the order CSV applied them. */
export function checkHeaders(
  headers: readonly string[],
  maxColumns: number,
  describe: (index: number) => string,
): { readonly refusal: HeaderRefusal; readonly detail: string } | null {
  if (headers.length > maxColumns) {
    return {
      refusal: "too_many_columns",
      detail: `the header has ${headers.length.toString()} columns; the limit is ${maxColumns.toString()}`,
    };
  }
  const seen = new Map<string, number>();
  for (let c = 0; c < headers.length; c++) {
    const h = headers[c] ?? "";
    if (h === "") return { refusal: "header_blank", detail: `${describe(c)} has no header` };
    const prior = seen.get(h.toLowerCase());
    if (prior !== undefined) {
      return {
        refusal: "header_duplicate",
        detail: `${describe(prior)} and ${describe(c)} are both headed ${JSON.stringify(h)}`,
      };
    }
    seen.set(h.toLowerCase(), c);
  }
  return null;
}
