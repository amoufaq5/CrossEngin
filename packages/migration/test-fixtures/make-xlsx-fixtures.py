#!/usr/bin/env python3
"""Writes the .xlsx files `xlsx.test.ts` reads (ADR-0585).

Each is produced by a real spreadsheet writer rather than by hand, because the point of the tests
is that the reader accepts what programs actually write:

- `libreoffice-two-sheets.xlsx`: built with openpyxl (which saves formulas with no calculated
  value), then opened and re-saved by LibreOffice headless, which calculates the formulas and stores
  their values, shared strings and its own styles. Two sheets, a date column, numbers, formulas.
- `xlsxwriter-1904.xlsx`: xlsxwriter in the 1904 date system, with shared strings, booleans, a
  date-time format, a time format, a formula with a cached value and an empty row.
- `openpyxl-no-cache.xlsx`: openpyxl's own output, a formula with no calculated value saved.
- `xlsxwriter-error.xlsx`: a formula whose cached value is the error #DIV/0!.

Run from this directory: `python3 make-xlsx-fixtures.py`. Needs openpyxl, xlsxwriter and soffice.
"""
import datetime
import os
import shutil
import subprocess
import tempfile

import openpyxl
import xlsxwriter

HERE = os.path.dirname(os.path.abspath(__file__))


def libreoffice_two_sheets() -> None:
    wb = openpyxl.Workbook()
    notes = wb.active
    notes.title = "Notes"
    notes.append(["This sheet is not the one imported"])
    acc = wb.create_sheet("Accounts")
    acc.append(["Name", "Billing email", "Postal code", "Customer since", "Credit limit", "Legal name"])
    acc.append(["Acme Trading", "billing@acme.example", 11564, datetime.date(2024, 3, 15), 2500.5, "=A2&\" LLC\""])
    acc.append(["Beta Supplies", "ap@beta.example", "=11000+600", datetime.date(1999, 12, 31), 0.1, "=A3&\" FZE\""])
    acc["E3"] = "=0.1+0.2"
    for row in (2, 3):
        acc.cell(row=row, column=4).number_format = "yyyy-mm-dd"
    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "two-sheets-src.xlsx")
        wb.save(src)
        out = os.path.join(tmp, "out")
        os.mkdir(out)
        subprocess.run(
            ["soffice", "--headless", f"-env:UserInstallation=file://{tmp}/profile", "--convert-to", "xlsx", "--outdir", out, src],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        shutil.copy(os.path.join(out, "two-sheets-src.xlsx"), os.path.join(HERE, "libreoffice-two-sheets.xlsx"))


def xlsxwriter_1904() -> None:
    wb = xlsxwriter.Workbook(os.path.join(HERE, "xlsxwriter-1904.xlsx"), {"date_1904": True})
    ws = wb.add_worksheet("Data")
    date = wb.add_format({"num_format": "dd/mm/yyyy"})
    stamp = wb.add_format({"num_format": "yyyy-mm-dd hh:mm:ss"})
    clock = wb.add_format({"num_format": "hh:mm"})
    elapsed = wb.add_format({"num_format": "[h]:mm"})
    ws.write_row(0, 0, ["name", "active", "joined", "stamp", "opens", "hours", "total"])
    ws.write_string(1, 0, "Gamma")
    ws.write_boolean(1, 1, True)
    ws.write_datetime(1, 2, datetime.datetime(2026, 1, 2), date)
    ws.write_datetime(1, 3, datetime.datetime(2026, 1, 2, 13, 45, 30), stamp)
    ws.write_datetime(1, 4, datetime.datetime(1904, 1, 1, 9, 30), clock)
    ws.write_number(1, 5, 1.5, elapsed)
    ws.write_formula(1, 6, "=2*21", None, 42)
    # Row 3 left empty on purpose: a blank row between data rows.
    ws.write_string(3, 0, "Delta")
    ws.write_boolean(3, 1, False)
    wb.close()


def openpyxl_no_cache() -> None:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Sheet1"
    ws.append(["name", "amount"])
    ws.append(["Acme", 10])
    ws.append(["Beta", "=B2*2"])
    wb.save(os.path.join(HERE, "openpyxl-no-cache.xlsx"))


def xlsxwriter_error() -> None:
    wb = xlsxwriter.Workbook(os.path.join(HERE, "xlsxwriter-error.xlsx"))
    ws = wb.add_worksheet()
    ws.write_row(0, 0, ["name", "ratio"])
    ws.write_string(1, 0, "Acme")
    ws.write_formula(1, 1, "=1/0", None, "#DIV/0!")
    wb.close()


if __name__ == "__main__":
    libreoffice_two_sheets()
    xlsxwriter_1904()
    openpyxl_no_cache()
    xlsxwriter_error()
