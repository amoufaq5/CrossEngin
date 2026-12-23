# ADR-0583: A phone can be confirmed by a call, and push is chosen per kind of notice

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Deciders** | CrossEngin engineering |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0310, ADR-0328, ADR-0329, ADR-0569, ADR-0572, ADR-0579 |

## Context

ADR-0572 made a phone number usable only once a six-digit code texted to it is typed back. Two
kinds of number could therefore never be confirmed: a landline, which receives no texts, and any
number on a deployment that has a Twilio Voice caller id and no SMS sender. Such a person could
give a number and never have it used. `TwilioVoiceSender` (ADR-0310, built from the environment
since ADR-0328) already places a call with inline TwiML and reads the dispatch's rendered body
when one is handed to it, so the call itself needed no new sender.

ADR-0579 added Web Push to the installed console, and its own Consequences said a person could
choose only whether a browser received pushes, not which kinds: the settings page (ADR-0569) showed
in-app, email and text and not push. Measuring the server before changing it showed the drain was
**already** applying the per-category preference to a push copy — `planDelivery` runs
`computeDispatchEligibility` for every channel, and the preference routes accept `push_mobile` —
so on a first attempt a stored push preference was honoured. Two things were missing: a person had
no way to store one, and **a retry ignored every preference on every channel**: `drainRetry` built
each recipient with `emptyPreferenceMatrix`, so a person who switched a channel off after a first
attempt failed (a browser offline when the push went out) still got the retry.

## Decision

**A code can be read out by a call.** `POST /v1/account/phone/code` takes
`{channel: "sms" | "voice"}`, SMS when it names none; any other value is `400 invalid_request`.
A voice code is the same code: the same `meta.user_phone_verifications` row, the same hash, the same
ten minutes and five tries. It goes out as a `voice_call` request through the registered voice
sender with `content.body` set to `phoneCodeSpeech(code, language)`: the digits separated by a full
stop in English and an Arabic comma in Arabic (so a speech engine reads "four. one." rather than
"forty-one"), said twice, in the person's language (ADR-0572's `preferred_locale`, English when
none). The `<Say language>` is `PHONE_CODE_VOICE_LANGUAGE` — `en-US` or `ar-XA` — passed as the
request's locale, so it is not replaced by `TWILIO_VOICE_LANGUAGE`; the sender's own repeat may say
the whole text once more. The code is in the request handed to the provider and nowhere else: no
log line and no audit row carries it.

**The limits are shared across both channels**, because they are the row's: one code a minute and
five a day, whichever channel each was sent by. A held session must not become a way of ringing a
stranger's phone, and a separate count per channel would double the day's ceiling.

**Saving a number never rings it.** The set route still sends a code by text when it can; with no
SMS sender it saves the number and answers `code: {state: "not_available", reason:
"sms_not_configured"}`, and the page offers the call. A call is something the person asks for.

**The read route says which channels a code can go by.** `GET /v1/account/phone` gains
`codeChannels` (`["sms", "voice"]`, either, or empty), and `verification` is now
`available` (at least one channel), `no_sender_configured` (neither) or `unavailable` (no pepper),
replacing `sms_not_configured`, which stopped being true once voice could confirm a number. A
request for a channel this server has no sender for is refused by name: `503
phone_sms_not_configured` (reworded to point at the call) or the new `503
phone_voice_not_configured`. A call the provider refuses is `502 phone_code_not_sent` carrying
`channel`, with the code recorded and unsent, as for a text. Both codes are in the console's
refusal catalogs in English and Arabic.

**Push is a fourth column on the settings page**, shown only when `GET /v1/account/push` says Web
Push is configured and the person has at least one subscribed browser — a choice about a channel
that cannot reach them is a choice about nothing. It writes the same
`PUT /v1/notifications/preferences/{category}/push_mobile` the server already accepted, so security
alerts and messages about something the person did are locked on as in every other column, and
marketing is off by default. `DevicePushPanel` tells the page when a browser is turned on or off,
so the column appears without a reload. `configuredChannels` on the preference grid is now
`deliverableChannels` rather than every registered channel, so an FCM sender with no address source
does not make the page offer push.

**A retry reads the person's preferences as they are now.** `drainRetry` loads `preferencesFor`
the resolved audience and passes each recipient's matrix to `planDelivery`, so switching a channel
off after a first attempt settles the retry `suppressed` with `not_opted_in` instead of sending it.
This is all channels, not only push.

**The deployment can turn voice on.** The compose `api` service forwards `TWILIO_VOICE_FROM_NUMBER`
and the other `TWILIO_VOICE_*` variables `buildSenderRegistryFromEnv` reads (empty by default),
`.env.example` documents them, and `deploy/README.md` says how a call confirms a number (and no longer says, in its per-user
preferences section, that nothing confirms a number — false since ADR-0572). The
`[preferences]` boot line names the channels a code can go by, and the `[notify]` line that warns
about an idle voice sender now says it is still used to read confirmation codes out.

## Alternatives considered

- **A separate limit per channel.**
  - **Pros:** a person whose texts are failing can still be called after five texts.
  - **Cons:** ten contacts a day instead of five, and a channel switch resets nothing an attacker
    holding a session would otherwise be stopped by.
  - **Why not:** the limit bounds contact with a number, and a call is more intrusive than a text.

- **Call automatically when there is no SMS sender.**
  - **Pros:** one step fewer on a voice-only deployment.
  - **Cons:** typing a number would ring it at once, including a mistyped one, possibly at night.
  - **Why not:** a call is something the person chooses, and the page makes it one click.

- **Put push preferences on the device panel instead of the grid.**
  - **Pros:** keeps the grid at three columns.
  - **Cons:** a second place to choose per-kind delivery, with its own wording for locked categories.
  - **Why not:** the server already models push as a channel in the same matrix.

- **Leave the retry as it was.**
  - **Pros:** no change to a path every channel uses.
  - **Cons:** a person who switched a channel off is sent the retry anyway, which the new column
    would make easy to notice.
  - **Why not:** it is one extra read per retry and makes the retry agree with the first attempt.

## Consequences

- **Positive:** a landline, or any number on a voice-only deployment, can be confirmed; a person
  chooses per kind whether a push reaches them, and the choice holds on a retry.
- **Negative:** `GET /v1/account/phone`'s `verification` value `sms_not_configured` is gone; a client
  reading it now gets `no_sender_configured` (the console is updated, and reads an older server's
  answer as text-only). A retry now reads preferences, one query per due retry.
- **Neutral:** a deployment with no `TWILIO_VOICE_FROM_NUMBER` behaves as before. No catalog change.
- **Reversibility:** unset the voice variables and the call option disappears; the push column
  disappears with Web Push.

## Implementation notes

- `apps/operate-server/src/account-phone-routes.ts`: `PHONE_CODE_CHANNELS`, `codeChannelIn`,
  `codeChannelsOf`, `phoneCodeSpeech`, `PHONE_CODE_VOICE_LANGUAGE`; `PhoneVerificationContext.voice`
  is required. `node.ts` wires it from `senderWiring.registry.for("voice_call")`.
- `apps/operate-server/src/delivery-drain.ts`: `drainRetry` reads `preferencesFor`.
- `apps/operate-web`: `PUSH_SETTINGS_CHANNEL`, `pushColumnShown`, `settingsChannelsFor`,
  `codeChannelsOf` in `lib/notification-settings.ts`; the page's push column, **Call me instead** /
  **Call me with the code**, and seven new message keys in both catalogs (`phoneSmsNotConfigured`
  replaced by `phoneNoSender`).

## Verification

Unit tests: nine new route tests (channel parsing, both channels offered, no call on save, an Arabic
call confirming, the shared minute and day limit across alternating channels, a newer call replacing
an older text, the two refusals, a refused call), a drain test for a retry suppressed after an
opt-out, and console tests for the column and the channel list. `operate-server` (full suite),
`operate-web` and `@crossengin/testing` green; both apps typecheck; `next build` passes.

Live on PostgreSQL 16 in compose order (`crossengin apply` 1096 statements, `app-role`,
`column-schema`, `eraser-role`, `document-indexes`), the API as the confined `crossengin_app` with
the shipped compose `command:`, Twilio pointed at a local stand-in (`TWILIO_BASE_URL`) and Web Push
with `WEB_PUSH_ALLOW_LOOPBACK=1`:

- Ann set a landline; a text went out and a voice request within the minute was `429
  phone_code_rate_limited`. After the minute a voice request was `202 {channel: "voice"}`; the
  stand-in captured a `Calls.json` POST from the voice caller id whose TwiML read `<Say
  language="en-US">… Your confirmation code is: 0. 9. 8. 8. 5. 6. Again, your confirmation code is:
  0. 9. 8. 8. 5. 6. …</Say>` twice; Ann confirmed with that code (`confirmed: true`).
- Bob, with Arabic chosen, got `<Say language="ar-XA">… رمز التأكيد هو: 9، 9، 8، 3، 5، 1 …`.
  Alternating text, call, text after a minute each, his sixth code (a call) was `429` with
  `retryAfterSeconds: 86072`; the row read `sends_in_window = 5`, and the stand-in held exactly three
  texts and two calls for him.
- The code appeared in neither the API log, `meta.audit_log` nor the verification row.
- Restarted without an SMS sender: saving a new number placed no call and answered
  `sms_not_configured` with `codeChannels: ["voice"]`; a text request was `503
  phone_sms_not_configured`; a call was placed and confirmed. In headless Chromium (Arabic) the page
  offered **اتصل بي لقراءة الرمز** after the save, said the call was being placed, and confirmed with
  the code read from the stand-in.
- Push: Ann subscribed a browser (endpoint on the stand-in), the grid showed `push_mobile` with
  transactional and security alerts locked; she switched push off for `system_notice` (an attempt to
  switch off `transactional` was refused). Bob mentioned her in a channel (`system_notice`) and a
  seeded design proposal of hers was rejected through the real review route (`transactional`): the
  delivery rows read `chat.mention / push_mobile / suppressed / not_opted_in` and
  `design_review.rejected / push_mobile / delivered`, and the stand-in received exactly one push.
  The browser showed the fourth column with her stored choice.

Not verified: a real Twilio account, and whether Twilio reads `ar-XA` without a `voice` attribute.

## Open questions

- Twilio's `<Say>` may need an explicit voice for Arabic; `TwilioVoiceSender` has no per-request
  voice option, and adding one is the remedy if `ar-XA` alone reads poorly.
- A person whose number is on an SMS-capable deployment and is a landline still has a text sent on
  save; the text fails silently at the carrier and they must ask for the call. Detecting a landline
  needs a lookup service this repo does not have.
