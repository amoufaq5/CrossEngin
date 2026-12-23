# ADR-0585: Import from JSON Lines and Excel, beside CSV

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Deciders** | CrossEngin engineering |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0373, ADR-0495, ADR-0497, ADR-0504, ADR-0532, ADR-0577 |

## Context

ADR-0497 built record import behind `--record-import`: the server reads a file, proposes a
column-to-field mapping, previews every row through the create handler's own checks, and the
person's browser then writes each row as that person, with an idempotency key derived from the row's
content. It read CSV only. `@crossengin/migration` models twelve source kinds and CSV was the only
one with a reader, so a person holding an Excel workbook had to export each sheet to CSV first, and
one holding a JSON export (what most systems' "export records" produces) had no route at all.

Two constraints shaped what could be built:

- **No new dependency.** An `.xlsx` file is a ZIP archive of XML parts. ADR-0497 refused it on the
  ground that no library was available and a ZIP container is not something to hand-parse. But
  Node's `node:zlib` already inflates raw deflate, and `@crossengin/xml` (ADR-0577) already parses
  XML strictly — no DTDs, no entities beyond the five predefined, no comments or processing
  instructions. What was missing was a reader of the ZIP *directory*, which is a few hundred lines.
- **A ZIP from a stranger is hostile input.** The three classic attacks are a small file that
  inflates to gigabytes, an entry name that climbs out of a directory (`../`), and a header whose
  declared size differs from the data. The reader has to refuse each by construction.

## Decision

Two readers join `parseCsv` in `@crossengin/migration`, and both produce the same header and rows
(`TabularRow`, the shape `CsvRow` already had), so the mapping, the AI suggestion, the preview and
the idempotency key downstream are one code path whatever the file was.

**JSON Lines** (`jsonl.ts`): one JSON object per line, parsed by a strict line parser of its own
rather than `JSON.parse`, for two reasons — a key repeated in one object is refused instead of the
last silently winning, and a number is kept **as written** (`12345678901234567890`, `0.10`) instead
of as the nearest double. A line that is not one object refuses the file naming the line. A string
is the cell's text, a number its literal, `true`/`false` those words, `null` an empty cell. A nested
object is flattened, its keys joined with `.` at every depth (`address.city`); an empty object adds
no column; an **array is refused** naming the line and the key, because a cell holds one value and
any separator to join several would be a format this import invented. The header is every key path
in first-seen order. A file whose first character is `[` is a JSON array, not lines, and has its own
refusal. Limits are CSV's: 1 MiB, 2,000 rows, 100 columns, 10,000 characters a cell.

**Excel** (`zip.ts`, `xlsx.ts`): the ZIP reader parses the end-of-central-directory record and the
central directory, and inflates only the entries asked for. It reads only *stored* and *deflate*
entries, and refuses by name ZIP64, an archive split over several files, encryption, any other
compression method, a name that is not a plain relative path (`..`, a leading `/`, a backslash, a
drive letter, an empty or `.` segment), a duplicated name, more than 10,000 entries, an entry whose
declared size is over 16 MiB (before inflating), more than 48 MiB inflated in all, and a CRC-32
mismatch. It inflates with the **declared** size as `maxOutputLength`, so a header that understates
the size is refused after at most that many bytes rather than trusted for an allocation. The
workbook reader then reads the package relationships, `xl/workbook.xml`, its relationships, the
shared strings, the styles and the chosen sheet with `@crossengin/xml` (depth capped at 32).

What a cell becomes is chosen to be what the person saw in the program:

- a shared or inline string is its text (rich runs joined, phonetic runs dropped);
- a number is shown at 15 significant digits, as a spreadsheet's General format shows it — the file
  can hold `0.30000000000000004` for `=0.1+0.2`, and the person saw 0.3;
- a boolean is `true`/`false`;
- a number whose cell format is a date becomes `YYYY-MM-DD`; a date-and-time format
  `YYYY-MM-DDTHH:MM:SS` (with `.sss` only when there are milliseconds) and **no offset**, because a
  spreadsheet stores a wall-clock time with no zone; a time format `HH:MM:SS`; an elapsed format
  (`[h]:mm`) is a duration and stays a number. Formats are classified from the built-in ids and from
  a custom code with its quoted text, escapes, padding and brackets removed. Both date systems are
  read — 1900, with its fictitious 29 February refused by name, and 1904 — and LibreOffice's
  `dateCompatibility="false"` (one count from 1899-12-30 with no 29 February) is honoured;
- a formula is its **cached** value. One with none is refused naming the cell, with the remedy
  (open it in a spreadsheet program, let it calculate, save) — which is what a file written by a
  library such as openpyxl is; computing it here would be a spreadsheet engine. An error value
  (`#DIV/0!`) is refused naming the cell.

The sheet read is the one named, else the workbook's active tab (the one open when it was saved) if
that is a visible worksheet, else the first visible worksheet; every sheet is listed in the answer so
the person can pick another. The header is the first row holding a value; a value in a column past
the last header is refused naming the cell. The file may be up to 4 MiB; rows, columns and cell
length are CSV's limits. An OLE file (an old `.xls`, or a password-protected workbook, which is an
encrypted OLE container rather than a ZIP) is refused with the remedy.

**The routes.** The import request body is `{entity, format, content, sheet?, mapping?}`, where
`format` is `csv`, `jsonl` or `xlsx` and `content` is the file's text, or for a workbook its bytes in
base64 (a JSON body cannot carry bytes). `sheet` is accepted for a workbook only. ADR-0497's
`{entity, csv}` body is still read as CSV, so no client written against it breaks, and sending both
forms is refused. A workbook over the limit is refused by its base64 length before it is decoded.
The analysis answers `format`, and for a workbook `sheets` and `sheet`; `limits` are the ones the
file was read under. CSV keeps its refusal code `csv_unreadable`; the two new formats share one new
code, **`import_file_unreadable`**, carrying `format`, `reason`, and where they apply `rowNumber`,
`cell` and `sheets`. The `detail` sentence leads with the line, row or cell (`line 2: …`), so the one
sentence a page shows names what to fix. The new code is declared in the API description and has an
English and an Arabic entry in the refusal catalog (ADR-0495).

**The console.** The import page accepts `.csv`, `.jsonl`/`.ndjson`/`.json` and `.xlsx`/`.xlsm`,
names the format from the extension, refuses any other kind before anything is sent, and shows a
sheet picker for a workbook (re-reading on change). Every string is in both catalogs.

## Alternatives considered

- **Use a library (SheetJS, exceljs, yauzl).**
  - **Pros:** broader format coverage, formula evaluation in some.
  - **Cons:** a new runtime dependency on the request path for one feature; SheetJS's current
    releases are not on the public registry; each brings its own ZIP and XML handling, whose hostile
    input behaviour would then be the library's.
  - **Why not:** the repo already had the two hard halves (`node:zlib`, a strict XML parser), and a
    reader written here can refuse exactly what this import does not want.
- **Evaluate formulas that have no cached value.**
  - **Why not:** a correct evaluator is a spreadsheet engine (functions, references, volatile
    functions, locale), and a wrong one would import wrong values silently. Asking the person to let
    their program calculate and save is one step.
- **Join a JSON array into one cell (`a; b`), or expand it into numbered columns.**
  - **Why not:** both invent a format the person did not choose, and the field converter would then
    receive a value no field type reads. A refusal naming the key lets the person decide.
- **Read the JSON Lines file with `JSON.parse`.**
  - **Why not:** it accepts a duplicated key by keeping the last, and turns a long number into a
    rounded double before the field converter sees it.
- **Send the workbook as a multipart upload.**
  - **Why not:** every import step is one JSON request today, and the gateway, the body cap and the
    idempotency layer all take JSON; base64 costs a third more bytes against a 10 MiB default cap for
    a 4 MiB file.
- **Default to the first sheet only.**
  - **Why not:** the sheet a person last had open is the one they mean far more often; the picker
    covers the rest.
- **Give each format its own refusal code.**
  - **Why not:** the remedy is the same sentence for both (fix what the detail names, save, read
    again), and `format` distinguishes them for a client. CSV keeps its own code only so as not to
    break a client written against ADR-0497.

## Consequences

- **Positive:** an Excel workbook or a JSON export imports directly, through the same mapping,
  preview, person-as-writer and idempotency as CSV. The same row in a CSV and a JSON Lines file
  gets the same idempotency key, so importing one after the other replays rather than duplicates.
  `@crossengin/migration` reads three of its twelve source kinds.
- **Negative:** each step re-reads the file, and a workbook at the limits (2,000 rows × 100 columns)
  costs about 2 seconds and 380 MB of memory to read (measured: the XML tree, mostly garbage
  collection), three times per import. A streaming sheet reader would cut it. A workbook is sent
  three or four times (analyze, suggest, preview) at a third more than its size.
- **Neutral:** the CSV reader's own "export as CSV" refusal for a workbook stays (the bank statement
  import reads CSV alone); the import route replaces that sentence with "import it as a workbook".
- **Reversibility:** additive. The legacy body still works; removing the readers would turn the two
  formats back into a 400.

## Implementation notes

- `packages/migration/src/zip.ts`, `xlsx.ts`, `jsonl.ts`, `tabular.ts` (shared header checks);
  `test-zip.ts` is a test-only ZIP writer, not exported from the package. `@crossengin/migration`
  now depends on `@crossengin/xml` and devDepends on `@types/node`.
- Real fixtures under `packages/migration/test-fixtures/`, written by
  `make-xlsx-fixtures.py`: a two-sheet workbook built with openpyxl and re-saved by LibreOffice
  (which calculates the formulas), an xlsxwriter workbook in the 1904 system, openpyxl's own
  formula-without-value output, and a formula cached as `#DIV/0!`.
- The secret-value rule (`packages/testing/src/strategy/secret-values.ts`, ADR-0420) admitted only
  media among the binary files it cannot read, so committing the `.xlsx` fixtures failed it. Rather
  than admit `.xlsx` unread — a workbook is a place a credential can sit — it now reads a ZIP
  archive's text entries (`zipTextEntries`) and scans each as `<archive>!/<entry>`; an archive with
  any entry it cannot read (another method, encryption, a binary part, over 32 MiB) stays named as
  unread. It is a second, narrower ZIP reader, because `@crossengin/testing` cannot import
  `@crossengin/migration` (the dependency runs the other way).
- `packages/operate-runtime/src/record-import.ts`: `IMPORT_FILE_FORMATS`, the request parser,
  `readImportFile`, and the `import_file_unreadable` declaration in `RECORD_IMPORT_REFUSALS`.
- `apps/operate-web/lib/import.ts`: `importFormatOf`, `bytesToBase64`, `readImportFile`,
  `importRequestBody`, `pickableSheets`; the page gains the sheet picker.
- Verified live on PostgreSQL 16 in compose order, the API as `crossengin_app` with the shipped
  compose command (which passes `--record-import`): Accounts imported from a JSON Lines file (with a
  nested object, a `null` and a blank line) and from a LibreOffice two-sheet workbook (dates, numbers,
  string and numeric formulas), dry run then import; a re-import replayed every row and created
  nothing (also across an API restart); a 200 MB zip bomb was refused `zip_entry_too_large` before
  inflating; a non-object line was refused naming line 2; an unknown sheet listed the real ones. The
  console was driven in Chromium: a JSON Lines file and a workbook imported with the sheet picker,
  both re-imports created nothing, the bomb, the bad line and an `.xls` were refused in words, and
  the page rendered right to left in Arabic.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A streaming sheet reader, so a workbook at the limits does not cost ~380 MB per step. | CrossEngin engineering | 2027-03-31 |
| Should a flattened JSON key (`address.city`) map deterministically to a field named by its last segment? Today the person maps it. | CrossEngin engineering | 2027-03-31 |
| `.ods` (OpenDocument) and the remaining nine source kinds `@crossengin/migration` models. | CrossEngin engineering | — |
| Merged cells are read as their top-left value only, which is what the file holds; a merged header spanning columns leaves the others blank and refuses as `header_blank`. | CrossEngin engineering | — |

## References

- ECMA-376 Part 1 (SpreadsheetML) and Part 2 (Open Packaging Conventions); PKWARE APPNOTE.TXT
  (ZIP); RFC 8259 (JSON); JSON Lines (jsonlines.org).
- ADR-0497 (CSV import), ADR-0577 (`@crossengin/xml`), ADR-0495 (refusal catalog), ADR-0532 (Arabic).
