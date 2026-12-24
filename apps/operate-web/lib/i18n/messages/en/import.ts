export const importPage = {
  "import.aiModelWasAskedAbout":
    "The AI model was asked about {v0} column(s) and proposed {v1} mapping(s); review them above.",
  "import.aiSuggestion": "AI suggestion",
  "import.askingAiModelAboutUnmapped": "Asking the AI model about the unmapped columns…",
  "import.blankRowsSkipped": "{v0} blank rows skipped",
  "import.checkingEveryRow": "Checking every row…",
  "import.column": "Column",
  "import.couldNotGetSuggestion": "Could not get a suggestion: {v0}",
  "import.couldNotPreview": "Could not preview: {v0}",
  "import.couldNotReadFile": "Could not read the file: {v0}",
  "import.createdAlreadyImportedFromFile":
    "{v0} created, {v1} already imported from this file earlier, {v2} refused{v3}.",
  "import.createRecordS": "Create {v0} record(s)",
  "import.deploymentDoesNotServeImport":
    "this deployment does not serve the import (the API needs --record-import).",
  "import.doNotImport": "Do not import",
  "import.downloadErrorReport": "Download error report",
  "import.file": "File",
  "import.ignoredProposalSNamedNo":
    "Ignored {v0} proposal(s) that named no field you can import or a column it was not asked about.",
  "import.iHaveCheckedMappingPreview": "{input}I have checked the mapping and the preview",
  "import.importing": "Importing…",
  "import.mapColumnsFields": "Map columns to fields",
  "import.matched": "Matched by",
  "import.of": "{v0} of {v1}",
  "import.problem": "Problem",
  "import.problems": "{v0} with problems",
  "import.readFile": "Read file",
  "import.readingFile": "Reading the file…",
  "import.ready": "{v0} ready",
  "import.records": "Records",
  "import.required": " (required)",
  "import.row": "Row",
  "import.rows": "{v0} rows",
  "import.rowsProblemsSkippedFixThem":
    "Rows with problems are skipped; fix them and import the file again.",
  "import.sensitive": " · sensitive",
  "import.showingFirst200RowsProblems":
    "Showing the first 200 rows with problems; the report has all of them.",
  "import.stop": "Stop",
  "import.stoppedRowsAlreadyCreatedStay": " — stopped; the rows already created stay",
  "import.suggestRestAi": "Suggest the rest with AI",
  "import.valuesColumnSWereNot":
    "Values of {v0} column(s) were not sent to the model, only their headers, because they may hold sensitive data and the model is not hosted on this deployment.",
  "import.valueShape": "value shape",
  "import.valuesLookLike": "Values look like",
  "import.chooseWhatYouImporting":
    "Choose what you are importing and a file: CSV (comma-separated, with a header row), JSON Lines (one object per line, its keys being the columns) or an Excel workbook (.xlsx, the first row of the sheet being the header; formulas are read as the values the spreadsheet last calculated). Nothing is created until you have seen the preview and approved it, and each record is then created by you, exactly as if you had typed it in.",
  "import.loadRecordsFromFile": "Load records from a CSV, JSON Lines or Excel file",
  "import.fileKindNotRead":
    "this kind of file is not read: choose a .csv, .jsonl or .xlsx file (an older .xls workbook must first be saved as .xlsx).",
  "import.fileSummary": "{fileName} — {v0} bytes",
  "import.sheet": "Sheet",
  "import.sheetHidden": "{v0} (hidden)",
  "import.readingSheet": "Reading the sheet…",
} as const;
