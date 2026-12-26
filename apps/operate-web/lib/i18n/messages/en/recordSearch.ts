export const recordSearch = {
  "recordSearch.placeholder": "Search records…",
  "recordSearch.ariaLabel": "Search your records",
  "recordSearch.shortcutHint": "Search your records (Ctrl+K or /)",
  "recordSearch.search": "Search",
  "recordSearch.searching": "Searching…",
  "recordSearch.tooShort": "Type at least {min} characters to search.",
  "recordSearch.noHits": "No records you can see match “{term}”.",
  "recordSearch.found": { one: "{count} record found", other: "{count} records found" },
  "recordSearch.moreInList": "More matches — open the list",
  "recordSearch.cutByTotal":
    "This search shows at most {max} records in all; open the list to see the rest.",
  "recordSearch.matchedIn": "{field}: {text}",
  "recordSearch.narrowed": "Not looked in: {fields}",
  "recordSearch.withYourAccess":
    "Each kind of record is searched with your own access, so only what you may see is shown.",
  "recordSearch.notSearchable": "Not searchable: {entities}",
  "recordSearch.skipNotListable": "{entity}: your role does not let you list it.",
  "recordSearch.skipRefused": "{entity}: {reason}",
  "recordSearch.skipNotServed": "{entity}: this server cannot search it.",
  "recordSearch.skipFailed":
    "{entity}: could not be searched just now; the cause is in the server log.",
  "recordSearch.leftOutHeading": "Not searched this time",
  "recordSearch.leftOutCap": "{entities} (more kinds of record than one search covers)",
  "recordSearch.leftOutTime": "{entities} (the search ran out of time)",
  "recordSearch.searchThese": "Search these too",
  "recordSearch.notServed": "Search is not turned on for this workspace.",
  "recordSearch.failed": "Could not search: {reason}",
} as const;
