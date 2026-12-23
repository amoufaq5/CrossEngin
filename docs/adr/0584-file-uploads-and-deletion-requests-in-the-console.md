# ADR-0584: File uploads on records, and the deletion-request page, in the console

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0321, ADR-0322, ADR-0387, ADR-0446, ADR-0453, ADR-0458, ADR-0487, ADR-0532, ADR-0552 |

## Context

Two server surfaces had no console page.

**Files.** ADR-0487 built object storage: `POST /v1/files` hands back a presigned `PUT`, the browser
sends the bytes straight to the bucket, `POST /v1/files/{id}/complete` checks them, and a `file`
field may then name the upload. Nothing in the console used it. The schema the console reads
(`UiSchema`) mapped a `file` field to the `"text"` input, so an Expense's `receipt` rendered as a text
box asking for a file id, and `deploy/README.md` listed *"No file upload control"* as a
non-capability. A browser `PUT` to the bucket also needs two things the console did not have: the
bucket's origin in the console's Content Security Policy (`connect-src` was `'self'`), and a CORS rule
on the bucket.

**Deletion requests.** ADR-0321 made the Article 17 erasure asynchronous behind
`--deletion-request-routes`: submit, verify by a second person, reject, extend the Article 12(3)
deadline (ADR-0387), list what is waiting with its deadline standing, list and reconcile stranded
runs (ADR-0322), and audit completed requests' proofs. Since ADR-0453 and ADR-0458 a refused run is
released back to `verified` carrying its refusal, a release count and a retry time. All of it was
reachable only with `curl`.

## Decision

**A `file` field is an upload control.** `UiInputType` gains `"file"` (server change in
`packages/operate-runtime/src/ui-schema.ts`, two lines, tested); an *array* of files stays `"text"`,
because one control per element is a different design. In a record's form the control reads
`/v1/files/{id}` for the name and size, offers **Choose a file** / **Replace** / **Remove**, and
uploads in four visible steps: hash the bytes (SHA-256, so the server's presign signs the checksum
and the bucket refuses a corrupted body), request the upload, `PUT` the bytes straight to storage,
complete. The stored value is the file id, saved by the record's own save button. In a record's view
the value shows the name, size and a **Download** link that asks `/v1/files/{id}/download` for a
presigned URL at click time (it expires in minutes, so it is never rendered into the page).

Three rules hold for it:

- **Storage not configured says so and offers no button.** The console asks once per page load
  whether `/v1/files` is mounted (a gateway *no-route* 404, recognised by its detail, means it is
  not); if it is not, the field reads *"File storage is not configured on this server"* and is
  read-only. A probe that fails for any other reason leaves the control in place, because guessing
  "not configured" would hide a working feature.
- **The server's refusals are shown as its refusals.** A content type the field does not accept, a
  file over the limit, a classification storage refuses: each comes back as the server's code and is
  rendered through the refusal catalog (`RefusalNotice`), so the console holds no second copy of the
  limits. A `PUT` the bucket refuses is reported as a storage failure with the likely remedy (the
  bucket's CORS rule), separately from a refusal by this API.
- **The storage origin is configured, never a wildcard.** `OPERATE_WEB_FILE_STORAGE_ORIGIN` (comma
  separated exact origins) is added to `connect-src`. It is parsed at boot by
  `parseFileStorageOrigins`, which refuses a wildcard, a path, a query, credentials, and plain `http`
  except on loopback; a malformed value stops the console at boot (`instrumentation.ts`) with a line
  saying why. The policy is set by `middleware.ts` per request, because `next.config.mjs` headers are
  fixed when the console is *built* and the origin is a property of the *deployment*. Measured: the
  middleware's header replaces the configured one, so a response carries exactly one policy.

**`/platform/deletion-requests` is the asynchronous Article 17 flow.** One page, under the platform
section, with the sidebar link shown only when the routes answer (a probe for a request id that does
not exist: the handler's own 404 means mounted, the gateway's no-route 404 means not). It holds:

- **Submit**: the workspace (a picker from the tenant list, or an id when the list is not readable),
  the data subject and an optional note. The submitter is the credential, never a field, and a
  submission carries an idempotency key the server requires, made once per form so a double click
  submits once.
- **Waiting for an answer**: every request not yet answered, deadline nearest first, filterable by
  standing, each card showing status, deadline, standing (missed and approaching in warning
  colours), the last attempt's refusal and when it will be retried (ADR-0453, ADR-0458), when it may
  run, its proof, and whether moving the workspace succeeded. The page says when the server could
  not read some rows or cut the list.
- **Act on a request**: verify (with the method), reject (with a reason), extend the deadline (a date
  no later than Article 12(3)'s ceiling, one extension only, with a reason). Which actions a card
  offers is decided by `rowActions` from the status and whether it was already extended, so a button
  the server would refuse is not shown. A request the viewer submitted still offers *Verify*, with a
  line saying somebody else must; if pressed, the four-eyes refusal is shown as its own plain
  sentence above the catalog's.
- **Look up a request by id**, because the server has no list of answered requests; a rejected or
  completed request is reached that way.
- **Stranded runs**, loaded on demand, each with its reconciliation verdict and a *Reconcile* button,
  the *accept never-committed* box offered only for that verdict.
- **Proof audit**, run on demand, listing completed requests whose proof no longer checks out.

Every string is in the English and Arabic catalogs (ADR-0532). Request statuses, deadline standings,
verification methods and reconciliation verdicts are labelled through `code.*` keys; a test reads all
four vocabularies from the server's sources and fails when a member has no label in either language.

**The refusal catalog's `four_eyes_required` sentence is now general.** It said the code meant a
deletion request needed a second verifier, but the code is shared by three route families (tenant
deletion, deletion requests, feature-flag kill switches). It now says the step needs a second person.
No new refusal code was added.

## Alternatives considered

- **Upload through the console's own proxy.**
  - **Pros:** no CSP or bucket CORS change.
  - **Cons:** every byte through the web server, the proxy's body cap (ADR-0447) would have to rise
    to the largest file, and the presigned flow ADR-0487 designed (the bucket checks the checksum)
    would be bypassed.
  - **Why not:** the server already signs a direct upload; the cost is one configured origin.
- **Set `connect-src` in `next.config.mjs`.**
  - **Why not:** those headers are baked at build time, so one image could not serve two
    deployments with different buckets.
- **A list route for answered deletion requests.**
  - **Pros:** a full history on the page.
  - **Why not:** it is a new server read with its own grant question (who may see completed
    requests across workspaces); lookup by id covers the operator who holds a request id, and the
    tombstone record is the history.
- **Hide *Verify* from the submitter.**
  - **Why not:** the viewer's identity comes from the schema and an api-key session names nobody, so
    hiding would sometimes hide it wrongly; the server decides, and the page explains its answer.

## Consequences

- **Positive:** a person can attach a receipt to an expense and download it again without leaving
  the console; an operator can run the whole asynchronous erasure flow in English or Arabic.
- **Negative:** a deployment with storage now has two settings to make for uploads (the origin and
  the bucket's CORS rule), documented in `deploy/README.md`; each page load makes two small probe
  requests (files, deletion requests), which show as 404s in the browser console on a deployment
  without them.

## Verification

Tests: `apps/operate-web` 43 files (helpers for both features, the CSP parser, the four code
vocabularies, catalog parity and the literal scan), `packages/operate-runtime`'s `ui-schema` test,
`apps/operate-server`'s deployment-defaults test, `@crossengin/testing`'s rules; `tsc` and
`next build` clean.

Live, on PG 16 in compose order (migrate, app role, eraser role, document indexes), the API as
`crossengin_app` with the compose command plus `--file-routes` and the deletion-request flags, an
S3-compatible stand-in on loopback answering CORS for the console's origin, and the console under
`next start` with `OPERATE_WEB_FILE_STORAGE_ORIGIN` set, in Chromium:

- The response carried one Content Security Policy whose `connect-src` included the storage origin,
  on the login page and on a record page.
- On an Expense: a `.exe` refused with the server's sentence; a PDF uploaded (the stand-in logged the
  preflight and the `PUT` from the console's origin), saved, downloaded byte-identical; replaced by a
  second PDF and downloaded byte-identical; removed and saved.
- Deletion requests: the sidebar link appeared; Alice submitted two requests for another workspace;
  Alice's own verify was refused with the four-eyes sentence; Bob, in Arabic, verified one, extended
  its deadline (the card then said it was extended once and offered no second extension) and
  rejected the other; the stranded list and the proof audit loaded; Alice, in English, found the
  rejected request by id. The first Arabic run showed status, standing and method in English, which
  is what added the `code.*` labels and their test.

Postgres ran under `/var/tmp`, because the session scratch directory is not readable by the
`postgres` user. The AI and exchange-rate flags were left out of the live API's command, as they need
outside services.

## Open questions

- An array-of-files field is still a text input.
- Uploads requested and never completed are not swept (ADR-0487's own open end).
- The bucket's CORS rule is documented, not checked: a real bucket was not tried.
- Answered deletion requests have no list; the page finds one by id.
- The two probes run once per page load; a deployment wanting no 404 noise has no way to say a
  surface is absent ahead of time.
