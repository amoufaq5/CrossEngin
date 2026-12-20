# ADR-0563: A further charge cannot follow an invoice being voided, and the console offers it

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-20 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0433 (parent row locks), ADR-0539 (debit notes), ADR-0545 (Egypt ETA), ADR-0550 (UAE debit note refused, ETA cancel retry), ADR-0552 (installable console), ADR-0556 (preceding invoice) |

## Context

Four open items from earlier ADRs:

1. **ADR-0556 Q3.** `precedingInvoiceGuard` checks that the invoice a further charge follows was issued
   (`sent`, `paid`, `overdue`). It read that invoice with a plain `get`. A void is a transition, and a
   transition takes the invoice `exclusive` (`FOR NO KEY UPDATE`) before it reads the state and holds
   it until commit (ADR-0433). An unlocked read does not wait for that lock. So a further charge could
   read `sent` while a void of the same invoice was in flight, and both committed: a further charge
   naming a voided invoice. `debitNoteReferenceGuard` (ADR-0539) read its original the same way.
2. **ADR-0550 Q3.** An Egyptian invoice cancelled at ETA, whose void then failed, and which was issued
   again with a document ETA rejected: what does a repeat cancel do? The ADR reasoned it was correct
   and said it had not been run.
3. **ADR-0556 Q5.** The console had no action to start a further charge from an issued invoice. A
   person had to open a new invoice and pick the original by hand.
4. **ADR-0552.** iPhone and iPad Safari give no install prompt, so the console is installable there
   only by someone who already knows Share → Add to Home Screen.

### Premises measured, and one that was wrong

- **The race was real.** Measured live (below): before this change the further charge answered 201
  and named an invoice that the void committed beside it.
- **"The credit-note reference shares the gap" is wrong.** No guard reads `credit_note_of` at write
  time, so there is no check to race. The ordinary credit note is created by the void itself
  (`invoiceVoidCreditNoteEffect`), in the void's own transaction. An API-created credit note naming
  a draft or voided invoice is not validated at all. That is a different and wider gap, recorded
  below as an open question rather than fixed here.

## Decision

1. **Both reference guards read the named invoice under a `share` row lock**
   (`input.store.getLocked(…, "share")`), held until the write's transaction ends.
   - `share` conflicts with the void's `exclusive`, so the two are decided one after the other. The
     later one reads what the first committed: a further charge that waited for a void reads `void`
     and is refused `422 preceding_invoice_not_issued` (or `debit_note_reference_invalid`).
   - `share` and not `exclusive`, because several further charges on one invoice must still be
     written side by side. Two `share` holders do not wait for each other.
   - No deadlock is introduced: the guard locks only the named invoice, never its own row, and no
     path takes `share` on an invoice and then `exclusive` on the same one.
2. **The repeat ETA cancel is correct, and now has a test.** A route-level test over the local fake ETA
   runs the scenario. The repeat cancel finds no live document (the re-issued one is `rejected`), takes
   the cancelled one as the record of the cancellation, and voids the invoice: 200
   `voided: true, alreadyCancelled: true`, naming the first document. A third ask answers the same.
   The variant where the re-issue was validated cancels the new document at ETA. No code change.
3. **The invoice page offers "Add a further charge".** It links to the invoice create form with
   `preceding_invoice_id`, the customer, the currency and `document_type: invoice` pre-filled
   (`lib/further-charge.ts`). It appears only where the server would accept that pre-fill: the entity
   is `Invoice` with a writable `preceding_invoice_id`, the record is an ordinary invoice, it is
   `sent`/`paid`/`overdue`, and the viewer may create invoices.
4. **iPhone and iPad Safari get an install hint.** A bar at the bottom says to tap Share, then Add to
   Home Screen (`components/IosInstallHint.tsx`, rule in `lib/pwa/ios-install-hint.ts`).
   - Shown only on iOS Safari: an iPhone/iPad/iPod user agent, or an iPad asking for the desktop site
     (a `Macintosh` user agent with more than one touch point).
   - Not shown in Chrome, Firefox, Edge or Opera on iOS, nor in in-app browsers (Facebook, Instagram,
     the Google app), where the sentence would name a button that is elsewhere or absent.
   - Not shown when the console already runs installed (`navigator.standalone` or
     `display-mode: standalone`).
   - Dismissing it is remembered per browser in `localStorage`, read and written under `try`. Where
     storage throws (private mode, blocked site data) the hint simply returns next time.

## Alternatives considered

- **Lock the named invoice `exclusive`.**
  - **Why not:** it would serialise every further charge on one invoice behind the others. Measured in
    the unit test: with `exclusive` the second of two concurrent further charges waits.
- **Re-check the original at `send` instead of at create.**
  - **Why not:** it does not close the window either (the send can race the void the same way), and it
    is a different question (see open question 1).
- **Make the void refuse while a draft further charge names the invoice.**
  - **Why not here:** a behaviour change for voids that is a product decision, not a concurrency fix.
- **A second sentence for Chrome on iOS** (its share button is in the address bar).
  - **Why not:** Safari is the browser an iPhone opens a link in, and a wrong sentence is worse than
    none. Left for later if asked.

## Consequences

- **Positive:** a further charge or a debit note can no longer commit beside the void of the invoice
  it names. The ETA repeat-cancel path is now exercised. A person starts a further charge in one
  click, and iPhone users are told how to install the console.
- **Negative:** a further-charge or debit-note write now holds a `share` lock on the original until it
  commits, so a void, payment or other exclusive act on that invoice waits for it (milliseconds).

## Verification

- **Unit, operate-runtime.** Three tests on the memory store's row locks for the preceding-invoice
  guard and one for the debit-note guard: a further charge waits for a void in flight and is refused;
  a void started after the check waits until the further charge's transaction ends; two further
  charges do not wait for each other. Mutation-checked: replacing the locked read with `get` fails
  the three waiting tests; replacing `share` with `exclusive` fails the side-by-side test.
- **Unit, operate-server.** `einvoice-cancel-reissue.test.ts` drives the real e-invoicing routes over
  the fake ETA with a fake dispatcher (two tests, above).
- **Unit, operate-web.** `further-charge.test.ts` (five tests) and `ios-install-hint.test.ts` (six
  tests: Safari on iPhone and iPad, other iOS browsers and in-app views, Android and desktop, installed,
  dismissed, throwing storage). Catalog parity and the literal scan pass. `tsc` and `next build` clean.
- **Live, PG 16** in compose order (`crossengin apply`, `app-role.sql`, `document-indexes`), the API
  as the confined `crossengin_app` role on `--store pg` with `--einvoicing`.
  - Race: a psql session held the void's journal-entry row, so the real `POST /v1/invoices/{A}/void`
    took the invoice's lock and stalled inside its transaction. A further charge naming A was sent
    0.5 s later.
    - **Before** (the old read, rebuilt): the further charge answered **201** at 3.57 s, after the
      void's 200 at 3.56 s, and stored `preceding_invoice_id = A` with A `void`.
    - **After:** it waited and answered **422 `preceding_invoice_not_issued`** at 3.55 s, beside the
      void's 200, twice in a row.
  - Eight concurrent further charges on one sent invoice: all 201 within 92 ms.
  - Console, headless Chrome over the DevTools protocol with a real session: a sent invoice shows
    "Add a further charge", and following it opens the create form with the customer, `invoice`,
    the original's id and `USD` filled in; a voided invoice shows no such action. On `/login` with an
    iPhone Safari user agent the hint shows; Dismiss removes it, stores `1`, and a reload does not show
    it again; with a Chrome-on-iOS user agent, or a desktop one, it never shows.
  - Not driven live: the Arabic rendering of the two new strings (unit-checked only), an iPad in
    desktop mode, and a real iOS device.

## Open questions

1. **The sequential case.** The lock closes the concurrent window only. A draft further charge created
   while its original was issued can still be sent after the original is voided, and the original can
   be voided after a further charge exists (measured: void after eight followers answers 200). The
   UAE issue route refuses it (`409 einvoice_preceding_invoice_not_issued`, ADR-0556); nothing does
   without e-invoicing. Whether `send` should re-check, or a void should refuse while followers exist,
   is a decision.
2. **API-created credit notes are not validated.** No guard reads `credit_note_of`: a credit note can
   name a draft or voided invoice, another customer's, or none. A guard like the debit note's, with the
   same `share` lock, is the shape.
3. **The WHT-certificate action shows on a voided invoice** (seen live). Pre-existing; it is not gated
   on state the way the new action is.
4. **The issued-states list is mirrored** in the console from the guard's default, because the
   `UiSchema` does not carry it.
5. **Chrome, Edge and Firefox on iOS** can add to the home screen from their own share menus since
   iOS 16.4 and get no hint.

## For CLAUDE.md

**A further charge cannot follow an invoice being voided, and the console offers it (ADR-0563).**
`precedingInvoiceGuard` and `debitNoteReferenceGuard` read the invoice they name under a `share` row
lock until the write commits, so a void (which holds it `exclusive`) and a further charge or debit note
are decided in turn: the later one reads the committed state, and a further charge that waited for a
void is `422 preceding_invoice_not_issued`. Measured live as `crossengin_app`: 201 naming a void
invoice before, 422 after; concurrent further charges still do not wait for each other. No guard reads
`credit_note_of`, so API-created credit notes stay unvalidated (open). ADR-0550's cancelled → failed
void → rejected re-issue → repeat cancel was run and is correct (voids, names the cancelled document).
The invoice page has **Add a further charge** (`lib/further-charge.ts`, only on an issued ordinary
invoice with a writable `preceding_invoice_id` and create rights), and iPhone/iPad Safari get a
dismissible install hint (`lib/pwa/ios-install-hint.ts`, remembered in `localStorage`, never on other
browsers or when installed).
