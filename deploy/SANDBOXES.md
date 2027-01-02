# Test accounts and sandboxes: getting every outside connection tried for real

CrossEngin talks to a long list of outside services: card payments, email, text messages, banks,
tax authorities, couriers, AI models. Most of that code has only ever been run against **local
stand-ins** (fake servers written for the tests). This guide is how you get a real test account for
each one, so each connection can be tried against the real thing.

For each service it says:

- **What it is for** in CrossEngin.
- **Where to sign up** and what a test account costs.
- **Paperwork**: whether you need a registered company, a tax number or an approval, and roughly
  how long that takes.
- **What to set** in this repository: environment variables, `api` flags and `operate-server`
  subcommands.
- **The proof**: one command or request that shows it works.

The services are ordered from **easiest** (sign up in five minutes, free) to **hardest** (a
government registration that needs a licensed company).

> **Checked on 2 January 2027.** Sign-up pages, prices and rules change. Where this guide says
> **unconfirmed**, the fact could not be checked against the provider's own page on that date; check
> it yourself before you rely on it. Nothing here was signed up for or tried from this repository:
> this is a map, not a test report.

> **Never paste a key, token or password into this file, a commit, a chat, or a command line.**
> Keys go in `deploy/.env`, which git ignores. Anyone on the server can read a command line with
> `ps`.

---

## Contents

0. [How to turn a connection on (read once)](#0-how-to-turn-a-connection-on-read-once)
1. [Where you test: Docker, Oracle Cloud, Cloudflare](#1-where-you-test-docker-oracle-cloud-cloudflare)
2. [Instant and free](#2-instant-and-free) — Stripe test mode, AI models, Ollama, Open Exchange Rates,
   Web Push, Firebase, Expo, Google, Okta, Microsoft Entra
3. [Self-serve with limits or a trial](#3-self-serve-with-limits-or-a-trial) — AWS SES and S3 (or R2 /
   MinIO), Twilio, the other email and SMS providers
4. [Free sandbox, real use needs a company](#4-free-sandbox-real-use-needs-a-company) — Adyen, the bank
   feeds, FedEx, UPS, Apple push
5. [Government and regulated](#5-government-and-regulated) — e-invoicing (Saudi, UAE, Egypt), pharma
   track-and-trace (Saudi, UAE, Egypt), UK payroll (HMRC, Bacs)
6. [The pharma CRM's side](#6-the-pharma-crms-side)
7. [Recommended order](#7-recommended-order)
8. [Checklist](#8-checklist)

---

## 0. How to turn a connection on (read once)

Almost every connection is turned on the same way. There are three kinds of setting:

| Kind | Where it goes | Example |
|---|---|---|
| A secret (key, token, password) | `deploy/.env` | `STRIPE_API_KEY=…` |
| A switch or option | the `api` service's `command:` in `deploy/docker-compose.yml` | `--file-routes` |
| A one-off admin task | `operate-server <subcommand>`, run inside the `api` container | `stripe-catalog` |

### Secrets the compose file does not pass through yet

`docker-compose.yml` passes a fixed list of variables from `.env` into the `api` container. Many are
already on it (Stripe, SES, Twilio, SendGrid, Mailgun, Postmark, Vonage, SNS, Bird, APNs, Expo, Web
Push, object storage, OIDC, SAML, e-invoicing, Open Exchange Rates, the AI keys). **These are not on
it** as of this writing, so setting them in `.env` alone does nothing:

- Firebase push: `FCM_PROJECT_ID`, `FCM_SERVICE_ACCOUNT_JSON` (or `FCM_SERVICE_ACCOUNT_CLIENT_EMAIL` +
  `FCM_SERVICE_ACCOUNT_PRIVATE_KEY`)
- Card payment sync: `PAYMENT_GATEWAY_SECRET`, `STRIPE_RESTRICTED_KEY`, `ADYEN_REPORT_API_KEY`
- Bank feeds: `BANK_FEED_SECRET`, `LEAN_*`, `TRUELAYER_*`, `YAPILY_*`, `PLAID_*`, `TINK_*`
- Couriers: `FEDEX_CLIENT_ID`, `FEDEX_CLIENT_SECRET`, `UPS_CLIENT_ID`, `UPS_CLIENT_SECRET`, `DHL_API_KEY`
- Track-and-trace: `TRACK_TRACE_SECRET`, `TRACK_TRACE_USERNAME`, `TRACK_TRACE_PASSWORD`,
  `TRACK_TRACE_API_KEY`, `TRACK_TRACE_TOKEN`
- Egypt e-invoicing: `ETA_CLIENT_SECRET`, `ETA_SIGNING_KEY`, `ETA_SIGNER_TOKEN`
- UAE e-invoicing: `EINVOICE_ASP_TOKEN`

Pass them with an **override file** beside `docker-compose.yml`. Docker Compose reads
`docker-compose.override.yml` automatically, and its `environment:` entries are **added** to the
main file's (this is the same pattern `deploy/README.md` uses for the payroll tables). Write only the
ones you use; each `${NAME}` is read from `.env`:

```yaml
# deploy/docker-compose.override.yml  (do not commit it if you put anything but ${…} in it)
services:
  api:
    environment:
      PAYMENT_GATEWAY_SECRET: ${PAYMENT_GATEWAY_SECRET}
      STRIPE_RESTRICTED_KEY: ${STRIPE_RESTRICTED_KEY}
      BANK_FEED_SECRET: ${BANK_FEED_SECRET}
      TRUELAYER_CLIENT_ID: ${TRUELAYER_CLIENT_ID}
      TRUELAYER_CLIENT_SECRET: ${TRUELAYER_CLIENT_SECRET}
      TRUELAYER_ENVIRONMENT: ${TRUELAYER_ENVIRONMENT}
```

Do **not** put a `command:` in the override file: it would replace the whole command, not add to
it. Add flags by editing the `command:` list in `docker-compose.yml`.

### Making a random secret

Several features need a secret you invent yourself (for example `PAYMENT_GATEWAY_SECRET`,
`BANK_FEED_SECRET`, `EINVOICE_SECRET`). Make each one with:

```bash
openssl rand -base64 48
```

Keep a copy somewhere safe **outside** the server. Changing or losing one later makes the keys it
sealed unreadable, and each company has to connect again.

### Running a subcommand

Every `operate-server` subcommand below runs inside the `api` container. To save typing:

```bash
cd deploy
alias ops='docker compose exec api node apps/operate-server/dist/bin/operate-server.js'
ops --help
```

### Reading what the server made of your settings

The API prints one line per feature when it starts. After every change:

```bash
docker compose up -d
docker compose logs api | grep -E '\[(notify|files|billing|einvoicing|auth|bank-feeds|payment-gateway|track-trace|web-push)\]'
```

A setting that is half done is reported with what is missing. It is never guessed at.

---

## 1. Where you test: Docker, Oracle Cloud, Cloudflare

You need a server before any of the rest. `deploy/GO-LIVE.md` and `deploy/ORACLE.md` walk through it
step by step; this is the summary.

| Service | For | Sign up | Cost | Paperwork |
|---|---|---|---|---|
| **Docker** | Runs the whole stack | [docs.docker.com/engine/install](https://docs.docker.com/engine/install/) | Free (Docker Engine on Linux) | None |
| **Oracle Cloud Always Free** | The server (an Ampere A1 VM) | [oracle.com/cloud/free](https://www.oracle.com/cloud/free/) | Free tier; a card is asked for to verify you (**unconfirmed** whether it is charged) | Personal account is enough |
| **Cloudflare** | DNS for your domain | [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) | Free plan | None; you need a domain |

What to set: `DOMAIN` and `ACME_EMAIL` in `deploy/.env`. In Cloudflare, add an **A record** for your
domain and for `api.<domain>` pointing at the VM, and leave the cloud **grey** (DNS only). The orange
proxy stops Caddy getting its certificate (`deploy/GO-LIVE.md`, section 2).

Oracle filters traffic twice: the subnet's security list **and** the VM's own firewall. Open ports 80
and 443 in both (`deploy/ORACLE.md`).

**Proof:**

```bash
curl -s https://api.<your domain>/health
```

It answers with a small JSON body. If it times out, the problem is DNS or one of Oracle's two
firewalls, not CrossEngin.

---

## 2. Instant and free

### 2.1 Stripe (test mode)

- **For:** subscription billing by module and user band (`--module-billing`), the subscription gate,
  the billing portal, creating the price list (`stripe-catalog`), and recording each company's own
  card payments as ERP payments (`--payment-gateway-sync`).
- **Sign up:** [dashboard.stripe.com/register](https://dashboard.stripe.com/register). Every account
  has **test mode**, which is free and uses no real money. Test keys start `sk_test_`.
- **Paperwork:** none for test mode. Taking real payments needs your business details and bank
  account (Stripe's own review; time varies, **unconfirmed**).
- **What to set** (`deploy/.env`):
  - `STRIPE_API_KEY` — the test secret key (Developers → API keys).
  - `STRIPE_WEBHOOK_SECRET` — the signing secret (starts `whsec_`) of the endpoint you add in
    Developers → Webhooks, pointed at `https://api.<domain>/v1/webhooks/stripe`, with the events
    `customer.subscription.created`, `.updated`, `.deleted` and `.trial_will_end`.
  - Flags: `--module-billing`; `--stripe-entitlement-gate` only after reading *Turning on the
    subscription gate* in `deploy/README.md` (it refuses every company without a subscription row).
  - For each company's **own** card payments: `PAYMENT_GATEWAY_SECRET` (your own random secret),
    `--payment-gateway-sync`, and a **restricted** key (`rk_…`, read access to charges and events) as
    `STRIPE_RESTRICTED_KEY`. Both need the override file (section 0).
- **Commands:**
  - `ops stripe-catalog` — says what it would create. `ops stripe-catalog --apply` creates the
    products, prices, meter and coupons. A second run creates nothing.
  - `ops payment-gateway connect --tenant <company uuid> --provider stripe` — connects a company's
    Stripe account for payment sync; `ops payment-gateway status --tenant <uuid>` shows it.
- **Proof:**
  1. `ops stripe-catalog` prints the plan and exits 0. A wrong key fails here, before anything else.
  2. Install the free [Stripe CLI](https://docs.stripe.com/stripe-cli), log in, and run
     `stripe trigger customer.subscription.created`. In the dashboard's webhook page the delivery to
     your endpoint shows **200**. (A test subscription with no `tenant_id` metadata is answered and
     ignored; that is expected.)

### 2.2 AI models: Anthropic or OpenAI

- **For:** the AI Architect (designing a company's system), revising designs, reading supplier
  bills, record questions, import column mapping, and agent runs.
- **Sign up:** [console.anthropic.com](https://console.anthropic.com/) or
  [platform.openai.com](https://platform.openai.com/). Pay as you go; a card and some prepaid credit
  are needed (**unconfirmed** minimum top-up).
- **Paperwork:** none.
- **What to set:** `ANTHROPIC_API_KEY` **or** `OPENAI_API_KEY` in `deploy/.env`. `--ai-design` is
  already on the shipped command, with `--ai-max-usd-per-month 50` and `--ai-max-request-dollars 2`
  as spending ceilings. Any OpenAI-compatible host (Groq, OpenRouter, a vLLM box) works with
  `OPENAI_API_KEY`, `OPENAI_BASE_URL` (the part before `/v1`), `OPERATE_AI_MODEL` and a declared price
  in `OPERATE_AI_MODEL_PRICE` (`<input>:<output>` US dollars per million tokens). See
  `deploy/README.md`, *Running the model here too*.
- **Proof:** sign in to the console as a person with `erp_admin`, open **AI Studio**, describe a
  small business in a sentence and ask for a design. A design comes back. With no key set,
  `POST /v1/ai/design` answers **503** on purpose.

### 2.3 A local model with Ollama

- **For:** the same AI features with nothing leaving your server.
- **Sign up:** none. [ollama.com](https://ollama.com/) is free and open source.
- **Paperwork:** none.
- **What to set:** nothing by hand. Start with the AI overlay:
  ```bash
  docker compose -f docker-compose.yml -f docker-compose.ai.yml up -d --build
  ```
  It sets `LOCAL_LLM_BASE_URL=http://ollama:11434/v1` and downloads `OPERATE_AI_MODEL` (default
  `qwen2.5:7b-instruct`). Without a GPU a design takes many minutes.
- **Proof:** the same AI Studio request as 2.2. It is slow on CPU, but it should finish.

### 2.4 Open Exchange Rates

- **For:** daily exchange rates for currencies the European Central Bank does not publish: EGP, KWD,
  and the Gulf currencies (`--fx-rates-source openexchangerates`). The ECB source is already on and
  needs no account.
- **Sign up:** [openexchangerates.org/signup](https://openexchangerates.org/signup). The **Free** plan
  gives hourly rates with a US-dollar base and 1,000 requests a month (checked). CrossEngin reads it
  once a day, so the free plan is enough for testing. Read the plan's terms for commercial use.
- **Paperwork:** none.
- **What to set:** `OPENEXCHANGERATES_APP_ID` in `deploy/.env`, and add
  `--fx-rates-source openexchangerates` to the command beside the existing `--fx-rates-source ecb`
  (the flag can repeat). The server refuses to start with the flag and no app id.
- **Proof:**
  1. The key itself, from the host (the id is read from `.env`, not typed):
     ```bash
     set -a; . ./.env; set +a
     curl -s -H "Authorization: Token $OPENEXCHANGERATES_APP_ID" \
       https://openexchangerates.org/api/latest.json | head -c 300
     ```
     It prints JSON with `"base": "USD"` and a `rates` object.
  2. In CrossEngin the job runs daily at 04:00 UTC. The next morning a company with EGP or KWD set
     up as a currency has a rate marked `source: provider`.

### 2.5 Web Push (the installed console)

- **For:** push notifications to the ERP console installed as an app (ADR-0579). No Google or Apple
  account is involved.
- **Sign up:** none.
- **What to set:** `WEB_PUSH_VAPID_PRIVATE_KEY` (a P-256 private key, base64url) and
  `WEB_PUSH_VAPID_SUBJECT` (`mailto:you@yourdomain`). One way to make the key, on any machine with
  Node: `npx web-push generate-vapid-keys` and take the **private** key (**unconfirmed** that the tool's
  output is already in the base64url form the server wants; the boot line refuses a bad one by name).
- **Proof:** `docker compose logs api | grep '\[web-push\]'` says push is configured. In the console,
  turn push on under **Account → Notification settings**; the grid gains a **Push notification**
  column.

### 2.6 Firebase Cloud Messaging (Android and iOS phone push)

- **For:** push to a phone app (`NOTIFICATION_PUSH_PROVIDER=fcm`). The pharma CRM's phone app uses it
  too (section 6).
- **Sign up:** [console.firebase.google.com](https://console.firebase.google.com/) with a Google
  account. Free "Spark" plan; Cloud Messaging itself is free (**unconfirmed** on today's pricing
  page).
- **Paperwork:** none.
- **What to set:** create a project, then **Project settings → Service accounts → Generate new private
  key**. Put the project id in `FCM_PROJECT_ID` and the whole key file's JSON in
  `FCM_SERVICE_ACCOUNT_JSON` (or its `client_email` and `private_key` in
  `FCM_SERVICE_ACCOUNT_CLIENT_EMAIL` and `FCM_SERVICE_ACCOUNT_PRIVATE_KEY`). These are **not** yet
  passed through by the compose file: use the override file (section 0). Set
  `NOTIFICATION_PUSH_PROVIDER=fcm`.
- **Proof:** the `[notify]` boot line lists `push_mobile`. A phone app registers its token at
  `/v1/account/devices`, and the next notice for that person arrives on the phone.

### 2.7 Expo (phone push through Expo)

- **For:** the same phone push, for an app built with Expo (`NOTIFICATION_PUSH_PROVIDER=expo`).
- **Sign up:** [expo.dev/signup](https://expo.dev/signup). Free plan (**unconfirmed** limits).
- **Paperwork:** none.
- **What to set:** `EXPO_PUSH_ACCESS_TOKEN` (an access token from your Expo account settings, needed
  only if you turned on "enhanced push security"), `NOTIFICATION_PUSH_PROVIDER=expo`.
- **Proof:** as for Firebase: the `[notify]` line lists `push_mobile`, and a device token registered
  at `/v1/account/devices` receives the next notice.

### 2.8 Google sign-in (OIDC)

- **For:** letting a company's people sign in with their Google account (`--oidc-login`).
- **Sign up:** [console.cloud.google.com](https://console.cloud.google.com/) → APIs & Services →
  Credentials → **OAuth client ID**, type *Web application*. Free.
- **Paperwork:** none for testing. A consent screen in "testing" status works for up to a listed set
  of test users (**unconfirmed** current limit).
- **What to set:**
  - `OIDC_SSO_SECRET` in `deploy/.env` (your own random secret; already passed through).
  - Flags: `--oidc-login --oidc-redirect-uri https://<domain>/api/auth/oidc/callback
    --oidc-admin-role platform_admin`.
  - At Google, add exactly that redirect URI.
  - Configure the company (the request body holds the client secret, so send it from a file):
    ```bash
    curl -X PUT http://127.0.0.1:8787/v1/platform/tenants/<company uuid>/oidc-provider \
      -H @admin-key-header.txt -H 'content-type: application/json' -d @google-oidc.json
    ```
    with `google-oidc.json` holding `issuer` (`https://accounts.google.com`), `clientId`,
    `clientSecret` and `allowedEmailDomains` (a domain **you** control). `admin-key-header.txt` holds
    one line, `x-api-key: <the token half of OPERATE_ADMIN_API_KEY>`. Delete both files afterwards.
- **Proof:** the person must already exist in CrossEngin with an active membership. On `/login`
  choose *Sign in with single sign-on*, give the workspace slug, sign in at Google, and you land in
  the console. Any failure is one identical 401; the reason is in `docker compose logs api`.

### 2.9 Okta (OIDC, SAML and SCIM)

- **For:** sign-in by OIDC or SAML, and provisioning people automatically (SCIM).
- **Sign up:** [developer.okta.com/signup](https://developer.okta.com/signup/) → **Integrator Free
  Plan** (checked). Free, 10 active users, no expiry, but it is deactivated after 90 days with no
  sign-in. It needs a business email address, one organisation per address.
- **Paperwork:** none.
- **What to set:**
  - **OIDC:** as 2.8, with an OIDC *Web Application* integration and issuer
    `https://<your-org>.okta.com`.
  - **SAML:** flags `--saml-sso --saml-sp-base-url https://<domain> --saml-admin-role erp_admin`.
    `SAML_SSO_SECRET` in `.env` (your own random secret) for encrypted assertions and Single
    Logout. In Okta, create a SAML app with the entity ID and ACS URL the console shows under
    **Settings → SAML sign-in**, signed with RSA-SHA256. Paste Okta's metadata XML back into that page.
  - **SCIM:** flags `--scim --scim-admin-role erp_admin`. In CrossEngin **Settings → SCIM**, pick the
    default role and generate a token (shown once). In Okta, Provisioning → SCIM 2.0, the base URL is
    `https://api.<domain>/scim/v2` and the token is the one you generated.
- **Proof:**
  - SAML: on `/login`, *Sign in with SAML*, workspace slug, sign in at Okta, land in the console.
  - SCIM: assign a new user to the app in Okta. They appear in CrossEngin with the chosen role, and
    `docker compose logs api` shows no refusal. Unassigning them revokes their membership.

### 2.10 Microsoft Entra ID (OIDC, SAML and SCIM)

- **For:** the same three, for companies on Microsoft 365.
- **Sign up:** an Entra tenant comes with a free Azure account,
  [azure.microsoft.com/free](https://azure.microsoft.com/free/) (a card is asked for to verify you).
  The free Microsoft 365 Developer Program sandbox has had restricted eligibility since 2024
  (**unconfirmed** on today's rules).
- **Paperwork:** none for a test tenant.
- **What to set:** as 2.9. For OIDC the issuer is
  `https://login.microsoftonline.com/<tenant id>/v2.0`. For SCIM, Enterprise application →
  Provisioning, tenant URL `https://api.<domain>/scim/v2`.
- **Known catch:** Entra's ID tokens do **not** carry `email_verified` by default, and CrossEngin
  refuses an address the provider does not say it verified. Expect every Entra OIDC sign-in to be
  refused until that claim is added (`deploy/README.md`, *Single sign-on (OIDC)*). SAML and SCIM are
  not affected.
- **Proof:** as 2.9.

---

## 3. Self-serve with limits or a trial

### 3.1 Amazon SES (email) and Amazon S3 (files)

- **For:**
  - **SES:** every email CrossEngin sends (notice copies, applicant emails, phone codes by email
    where configured), and a company's own sending domain (`--message-senders`).
  - **S3:** uploaded files such as receipts and scanned bills (`--file-routes`), scheduled report
    copies, and the off-host backup copy.
- **Sign up:** [aws.amazon.com](https://aws.amazon.com/) → create an account. A card is needed.
  There is a free tier for S3 and SES (**unconfirmed** current amounts).
- **Paperwork:**
  - SES starts in a **sandbox** per region: it only sends to addresses and domains you have verified
    (checked). To send to anyone, ask for production access in the SES console and describe how you
    handle bounces and complaints. AWS reviews each request by hand (**unconfirmed** how long; often
    about a day).
  - S3 needs none.
- **What to set:**
  - **SES:** `SES_REGION`, `SES_FROM_ADDRESS` (an address at a domain you verified in SES),
    `SES_FROM_NAME`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (an IAM user allowed `ses:SendEmail`),
    and `NOTIFICATION_EMAIL_PROVIDER=ses`. For bounces: a configuration set in
    `SES_CONFIGURATION_SET`, `--bounce-webhook` and `NOTIFICATION_BOUNCE_SECRET` (see `deploy/README.md`,
    *Sending email and SMS*).
  - **S3:** `OBJECT_STORAGE_ENDPOINT` (`https://s3.<region>.amazonaws.com`), `OBJECT_STORAGE_REGION`,
    `OBJECT_STORAGE_BUCKET`, `OBJECT_STORAGE_ACCESS_KEY_ID`, `OBJECT_STORAGE_SECRET_ACCESS_KEY` (a key
    limited to that bucket), then add `--file-routes`. On the `web` service,
    `OPERATE_WEB_FILE_STORAGE_ORIGIN`, and a CORS rule on the bucket allowing `PUT` from
    `https://<domain>` (`deploy/README.md`, *Object storage*).
  - **Backups (optional):** `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`,
    `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_S3_REGION`.
- **Cheaper alternatives for files:**
  - **Cloudflare R2:** [dash.cloudflare.com](https://dash.cloudflare.com/) → R2. Has a free allowance
    (**unconfirmed** amounts). Endpoint `https://<account-id>.r2.cloudflarestorage.com`, region `auto`.
  - **Oracle Object Storage:** included in Oracle's free tier. Use the S3 compatibility endpoint and a
    *Customer Secret Key*, with `OBJECT_STORAGE_ADDRESSING=path`.
  - **MinIO:** free, runs on your own server ([min.io](https://min.io/)). Endpoint such as
    `http://minio:9000`.
- **Proof:**
  - **Email:** the `[notify]` boot line says email is delivered via SES. While still in the sandbox,
    verify your own address in SES, then make something send you an email. For example, with team chat
    on, have a colleague mention you in a channel: an in-app notice appears and its email copy
    arrives.
  - **Files:** the `[files]` boot line no longer says "not configured". On an expense, attach a
    receipt in the console. It uploads, and the download link opens it.

### 3.2 Twilio (SMS and voice calls)

- **For:** text message copies of two urgent kinds of notice, the six-digit code that confirms a phone
  number, reading that code out by voice call, and a company's own SMS sender.
- **Sign up:** [twilio.com/try-twilio](https://www.twilio.com/try-twilio). The trial needs no card and
  gives some free credit (**unconfirmed** amount). A trial can only text or call **verified** numbers,
  and adds a trial notice to messages (checked: verified recipients only).
- **Paperwork:** none for the trial. Sending to many countries needs a **sender registration**, which
  differs by country (for example A2P 10DLC in the US; Gulf countries often need an approved sender
  ID). Allow days to weeks (**unconfirmed**; ask Twilio for your target countries).
- **What to set:**
  - SMS: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (or `TWILIO_API_KEY_SID` + `TWILIO_API_KEY_SECRET`),
    `TWILIO_FROM_NUMBER` (or `TWILIO_MESSAGING_SERVICE_SID`), `NOTIFICATION_SMS_PROVIDER=twilio`.
  - Voice: `TWILIO_VOICE_FROM_NUMBER` (a voice-capable number), `NOTIFICATION_VOICE_PROVIDER=twilio_voice`.
  - Bounces: `TWILIO_STATUS_CALLBACK_URL` and `TWILIO_VOICE_STATUS_CALLBACK_URL` pointing at
    `/v1/notifications/bounces/…`, with `--bounce-webhook`.
  - A phone code also needs `--credential-login`, which the shipped command has.
- **Proof:** verify your own mobile number in the Twilio console first. In CrossEngin, **Account →
  Notification settings**, enter that number and ask for a code. The text arrives; typing it back
  confirms the number. With voice set, **Call me instead** rings you and reads the same code.

### 3.3 The other email and SMS providers

CrossEngin has a client for each of these. You only need **one** email provider and **one** SMS
provider. Pick it with `NOTIFICATION_EMAIL_PROVIDER` and `NOTIFICATION_SMS_PROVIDER`. All variables
below are already passed through by the compose file.

| Provider | Kind | Sign up | Test cost (checked where marked) | Variables |
|---|---|---|---|---|
| **Any SMTP relay** | Email | your mail host | Depends on host | `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_ADDRESS`; provider `smtp_relay` |
| **SendGrid** | Email | [signup.sendgrid.com](https://signup.sendgrid.com/) | **No free plan since May 2025**; a one-time 60-day trial, 100 emails a day (checked) | `SENDGRID_API_KEY`, `SENDGRID_FROM_ADDRESS`; provider `sendgrid` |
| **Mailgun** | Email | [signup.mailgun.com](https://signup.mailgun.com/) | A small free allowance (**unconfirmed**) | `MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAILGUN_FROM_ADDRESS`, `MAILGUN_BASE_URL` (EU accounts use the EU host); provider `mailgun` |
| **Postmark** | Email | [account.postmarkapp.com/sign_up](https://account.postmarkapp.com/sign_up) | A free developer allowance; new accounts are reviewed before sending to anyone (**unconfirmed**) | `POSTMARK_SERVER_TOKEN`, `POSTMARK_FROM_ADDRESS`, `POSTMARK_MESSAGE_STREAM`; provider `postmark` |
| **Vonage** | SMS, voice | [dashboard.nexmo.com/sign-up](https://dashboard.nexmo.com/sign-up) | Small trial credit (**unconfirmed**) | SMS: `VONAGE_API_KEY`, `VONAGE_API_SECRET`, `VONAGE_SMS_FROM`; provider `vonage`. Voice: `VONAGE_APPLICATION_ID`, `VONAGE_PRIVATE_KEY`, `VONAGE_VOICE_FROM_NUMBER`; provider `vonage_voice` |
| **Amazon SNS** | SMS | AWS account (3.1) | Starts in an SMS sandbox (checked) | `SNS_REGION`, `SNS_SENDER_ID`, `SNS_ORIGINATION_NUMBER`, AWS keys; provider `aws_sns` |
| **AWS End User Messaging** | SMS | AWS account (3.1) | Starts in a sandbox (checked) | `AWS_SMS_REGION`, `AWS_SMS_ORIGINATION_IDENTITY`, `AWS_SMS_CONFIGURATION_SET`, AWS keys; provider `aws_pinpoint` |
| **Bird** (formerly MessageBird) | SMS | [bird.com](https://bird.com/) | **Unconfirmed** | `BIRD_API_KEY`, `BIRD_SMS_FROM`, `BIRD_SMS_CATEGORY`; provider `messagebird` |

**Proof** for any of them: the `[notify]` boot line names the provider ("email via …", "sms via
…"). Then the same tests as SES (3.1) and Twilio (3.2). Most of these clients have been tried only
against local stand-ins (ADR-0605), so this is the first real test.

---

## 4. Free sandbox, real use needs a company

These give you a free test environment straight away. Going live needs a registered company and
the provider's checks.

### 4.1 Adyen (test account)

- **For:** recording each company's settled Adyen card payments as ERP payments, and chargebacks
  (`--payment-gateway-sync`). CrossEngin reads Adyen's **settlement detail reports**.
- **Sign up:** [adyen.com](https://www.adyen.com/) → the test account sign-up linked from
  [docs.adyen.com/get-started-with-adyen](https://docs.adyen.com/get-started-with-adyen). A free test
  account (checked). You get the **test Customer Area** at `ca-test.adyen.com`.
- **Paperwork:** none for the test account. A live account is for eligible businesses and goes
  through Adyen's sales team (checked); allow weeks (**unconfirmed**).
- **What to set:**
  - `PAYMENT_GATEWAY_SECRET` (your own random secret) and `ADYEN_REPORT_API_KEY` (the API key of a
    **report user** in the Customer Area, allowed to download reports). Both need the override file.
  - Flag: `--payment-gateway-sync`.
- **Command:**
  ```bash
  ops payment-gateway connect --tenant <company uuid> --provider adyen \
    --merchant-account <your test merchant account code> --first-batch <n> --environment test
  ```
  `--first-batch` is the number of the first settlement batch to read.
- **Proof:** `ops payment-gateway status --tenant <uuid> --provider adyen` shows the connection. In a
  test account you only get settlement reports after test payments settle (**unconfirmed** how soon
  Adyen's test environment produces them). Once one exists, a test payment naming an invoice appears
  as a completed payment on that invoice after the next 15-minute run.

### 4.2 Bank feeds

- **For:** pulling bank statement lines automatically instead of importing files (`--bank-feeds`).
  Matching, splitting and reconciling then work as for an imported statement.
- **Common settings:** `BANK_FEED_SECRET` (your own random secret), the flag `--bank-feeds`, and
  `--console-url https://<domain>` (already on the shipped command), because most providers send the
  person's browser back to `https://<domain>/bank/feeds/return`. Register **that** address as the
  redirect URL at the provider. Every variable here needs the override file (section 0).
- **Where a person connects:** the console's **Bank → Feeds** page (`/bank/feeds`).
- **Proof (every provider):** connect a test bank on **Bank → Feeds**, finish the provider's test
  login, return to CrossEngin, then press **Sync now**. Test statement lines appear on the **Bank**
  page. `docker compose logs api | grep bank-feed` shows no refusal.

| Provider | Where | Sandbox | Going live | Variables |
|---|---|---|---|---|
| **Lean** | Saudi Arabia, UAE | Sign up at [dev.sa.leantech.me](https://dev.sa.leantech.me) (Saudi portal, checked). Sandbox hosts `sandbox.sa.leantech.me` (Saudi) and `sandbox.leantech.me` (UAE) | Commercial agreement with Lean; Lean itself is licensed by the central bank (**unconfirmed** timeline) | `LEAN_CLIENT_ID`, `LEAN_CLIENT_SECRET`, `LEAN_ENVIRONMENT=sandbox`, optional `LEAN_WEBHOOK_SECRET`, `LEAN_API_URL`, `LEAN_AUTH_URL` |
| **TrueLayer** | UK, Europe | Sign up to [console.truelayer.com](https://console.truelayer.com/). New accounts start in the sandbox, free, no request limit (checked) | Production needs TrueLayer's approval of your business (**unconfirmed** timeline) | `TRUELAYER_CLIENT_ID`, `TRUELAYER_CLIENT_SECRET`, `TRUELAYER_ENVIRONMENT=sandbox`, optional `TRUELAYER_PROVIDERS` |
| **Yapily** | UK, Europe | Sign up at [console.yapily.com](https://console.yapily.com/); add a *preconfigured sandbox* bank to your application (checked). Free developer account (**unconfirmed** today) | Commercial contract | `YAPILY_APPLICATION_KEY`, `YAPILY_APPLICATION_SECRET`, optional `YAPILY_API_URL` |
| **Plaid** | UK (and US/Canada) | Sign up at [dashboard.plaid.com/signup](https://dashboard.plaid.com/signup); sandbox keys are free (checked) | UK and EU production goes through Plaid's custom plans with sales (checked); a small free live allowance exists, figures differ by page | `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENVIRONMENT=sandbox`, `PLAID_COUNTRY_CODES` (default `GB`), optional `PLAID_WEBHOOK_BASE_URL` |
| **Tink** | UK, Europe | Sign up to Tink Console from [tink.com](https://tink.com/) (free, checked); use a sandbox app with demo data | Separate verification for production (checked) | `TINK_CLIENT_ID`, `TINK_CLIENT_SECRET`, `TINK_MARKET` (e.g. `GB`), optional `TINK_WEBHOOK_SECRET`, `TINK_API_URL`, `TINK_LINK_URL` |
| **SFTP drop** | Egypt (any bank that drops statement files on SFTP) | No sign-up. Your bank must agree to put statement files on an SFTP server | A bank arrangement, usually a signed form at your branch (**unconfirmed**) | None in `.env`: each SFTP source carries its own host, pinned host key and login, entered on **Bank → Feeds** and sealed under `BANK_FEED_SECRET` |

Notes:

- The Lean, TrueLayer, Yapily, Plaid and Tink clients were written from each provider's public
  documentation and tried only against local stand-ins (ADR-0616). Expect to find small differences
  on the first real run.
- Lean's UAE developer portal address could not be confirmed (only the Saudi one).
- To try an SFTP drop before a bank agrees, run any SFTP server you control and put a CAMT.053 or
  MT940 file in it.

### 4.3 FedEx and UPS (shipment tracking)

- **For:** moving a shipped shipment to *delivered* when the courier says so (`--shipment-tracking`),
  every 30 minutes.
- **Sign up:**
  - **FedEx:** [developer.fedex.com](https://developer.fedex.com/) → My Projects → create an API
    project. Test credentials are on the project's **Test key** tab (checked). The test host is
    `https://apis-sandbox.fedex.com` (checked). Free.
  - **UPS:** [developer.ups.com](https://developer.ups.com/) → create an app with the **Tracking** API.
    The client id and secret are shown on the app page (the secret only once). The test host is
    `https://wwwcie.ups.com` (**unconfirmed**; from third-party guides). Free.
- **Paperwork:**
  - FedEx: a **Track API** project must be linked to a production FedEx **account number** (checked),
    so you need a FedEx shipping account.
  - UPS: creating an app needs a UPS shipping account number (**unconfirmed**; third-party guides say
    so).
  - Both are normally quick to open online (**unconfirmed**).
- **What to set:**
  - FedEx: `FEDEX_CLIENT_ID`, `FEDEX_CLIENT_SECRET`, and for the sandbox
    `FEDEX_API_BASE_URL=https://apis-sandbox.fedex.com`. Flag `--shipment-tracking fedex`.
  - UPS: `UPS_CLIENT_ID`, `UPS_CLIENT_SECRET`, and for the test host `UPS_API_BASE_URL=https://wwwcie.ups.com`.
    Flag `--shipment-tracking ups`.
  - The flag can repeat. All variables need the override file. (DHL is supported too, with
    `DHL_API_KEY` from [developer.dhl.com](https://developer.dhl.com/).)
- **Proof:** a shipment marked shipped, whose carrier is FedEx or UPS and whose tracking number is one
  of the courier's published **test tracking numbers**, moves to *delivered* within about 30 minutes.
  The courier's developer documentation lists the test numbers.

### 4.4 Apple push (APNs)

- **For:** push straight to an iPhone app without Firebase (`NOTIFICATION_PUSH_PROVIDER=apns`). Also
  needed by the pharma CRM's iPhone app through Firebase (section 6).
- **Sign up:** the **Apple Developer Program**,
  [developer.apple.com/programs/enroll](https://developer.apple.com/programs/enroll/). It has an annual
  fee (**unconfirmed** amount today; it has long been 99 US dollars). You also need a Mac with Xcode to
  build an iPhone app.
- **Paperwork:** an individual can enrol. Enrolling as an **organisation** needs a D-U-N-S number for
  the company, which can take days to weeks to get (**unconfirmed**).
- **What to set:** in the developer account, **Certificates, IDs & Profiles → Keys**, create an APNs
  key (a `.p8` file). Then `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_PRIVATE_KEY` (the `.p8` contents),
  `APNS_TOPIC` (the app's bundle id), `APNS_ENVIRONMENT` (`development` for a test build, else
  `production`), and `NOTIFICATION_PUSH_PROVIDER=apns`. All are passed through already.
- **Proof:** the `[notify]` line lists `push_mobile`. A development build on a real iPhone registers
  its token at `/v1/account/devices` and receives the next notice.

---

## 5. Government and regulated

These are the slowest. Most need a **registered company** in that country, a **tax number**, and
sometimes a **licence**. You cannot get them as a private person, and some have no public sandbox at
all. Start them early, in parallel with everything else.

### 5.1 Saudi e-invoicing: ZATCA FATOORA

- **For:** Saudi tax invoices under ZATCA Phase 2: clearing a standard invoice before it is sent,
  reporting a simplified one, credit and debit notes, and the QR code.
- **Sign up and environments:**
  - **Developer portal (sandbox):** linked from ZATCA's e-invoicing pages and its *Developer Portal
    Manual* ([zatca.gov.sa e-invoicing guidelines](https://zatca.gov.sa/en/E-Invoicing/Introduction/Guidelines/Pages/default.aspx)).
    The base URL has been `https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal`
    (**unconfirmed** today). It accepts a documented test OTP, so you can try onboarding without a
    taxpayer (**unconfirmed** which OTP; third-party guides disagree).
  - **Simulation and production:** sign in to the **FATOORA portal**
    ([fatoora.zatca.gov.sa](https://fatoora.zatca.gov.sa)) with the taxpayer's ERAD login and choose
    *Onboard new solution unit/device*. An OTP from there is valid for **one hour** (checked).
- **Paperwork:** simulation and production need a company **registered for VAT in Saudi Arabia** (a
  15-digit VAT number) and access to its ZATCA account. The sandbox needs none.
- **What to set:**
  - `EINVOICE_SECRET` in `deploy/.env` (your own random secret; already passed through) and the flag
    `--einvoicing`.
  - Fill **Settings → E-invoicing** for the company (legal name, VAT number, commercial registration
    number, full Saudi address). Customers need a VAT number and address; tax codes need a VAT
    category.
- **Commands** (the OTP is passed for one command only, as `deploy/README.md` shows):
  ```bash
  docker compose exec -e ZATCA_OTP=<the six digits> api node apps/operate-server/dist/bin/operate-server.js \
    einvoice onboard-zatca --tenant <company uuid> --unit egs-1 --environment sandbox \
    --endpoint <the sandbox base URL> --common-name EGS-1 \
    --serial "1-CrossEngin|2-ERP|3-<your serial>" --branch "<branch name or 10-digit TIN>" \
    --invoice-types 1100 --location "<national short address>" --industry "<business category>"
  ops einvoice status --tenant <company uuid>
  ops einvoice submit-pending --tenant <company uuid>
  ```
  A production certificate expires; `ops einvoice renew-zatca …` renews it (ADR-0539). The paragraph
  in `deploy/README.md` saying renewal is not built is out of date.
- **Proof:** `onboard-zatca` finishes by passing ZATCA's six compliance checks and getting a
  certificate. Then, on an invoice page, **E-invoice → Issue e-invoice**: a standard invoice shows
  *cleared* and its QR code, and (in simulation) it appears in the FATOORA portal.

### 5.2 UAE e-invoicing: PINT AE through an Accredited Service Provider

- **For:** UAE e-invoices in the PINT AE format, handed to an **Accredited Service Provider (ASP)**,
  which delivers them over Peppol and reports them to the Federal Tax Authority.
- **Sign up:** there is no government sandbox you connect to directly. You choose an ASP from the
  Ministry of Finance's list,
  [mof.gov.ae — eInvoicing Accredited Service Providers](https://mof.gov.ae/en/about-us/initiatives/einvoicing/einvoicing-accredited-service-providers-asps/)
  (checked that the list exists; it changes, and some names are still "under final accreditation
  assessment"). Ask the ASP for a **test environment** and API token. Pricing is the ASP's.
- **Paperwork:** a UAE company with a TRN (tax registration number) and trade licence. The ASP signs
  a contract with you. Going-live dates depend on company size (see `deploy/README.md`, *Going live in
  the UAE*); the rules have been amended several times, so confirm with your ASP (**unconfirmed**
  which ministerial decision is current).
- **Important:** every ASP has its **own** API. CrossEngin speaks one reference protocol
  (`POST {endpoint}/documents` with a Bearer token). Ask your ASP whether they support it. If not, a
  small adapter class has to be written (`AspTransport` in
  `apps/operate-server/src/einvoice-clients.ts`).
- **What to set:** `EINVOICE_SECRET`, `--einvoicing`, **Settings → E-invoicing** (trade licence,
  emirate, IBAN), and a TRN and emirate on each customer.
- **Command:**
  ```bash
  docker compose exec -e EINVOICE_ASP_TOKEN=<the ASP's test token> api node apps/operate-server/dist/bin/operate-server.js \
    einvoice register-asp --tenant <company uuid> --unit asp-1 --environment sandbox --endpoint <the ASP's test URL>
  ```
- **Proof:** issue an AED invoice to a customer with a TRN. The E-invoice panel shows it accepted by
  the ASP, and the ASP's own portal shows the document.

### 5.3 Egypt e-invoicing: ETA

- **For:** Egyptian e-invoices: signed, submitted to the Egyptian Tax Authority, and sent only once
  ETA reports them valid; cancellation at ETA.
- **Sign up and environments:** ETA has a **preproduction** system (checked via vendor documentation):
  registration at `profile.preprod.eta.gov.eg`, portal `preprod.invoicing.eta.gov.eg`, API
  `api.preprod.invoicing.eta.gov.eg` (the last two match this repo's built-in addresses). The ERP
  system is registered on the **taxpayer's profile** (View Taxpayer Profile → Representatives →
  Register ERP), which shows a client id and secret **once**. ETA's SDK:
  [sdk.invoicing.eta.gov.eg](https://sdk.invoicing.eta.gov.eg/). Vendor guides advise asking ETA for
  preproduction access (**unconfirmed** how).
- **Paperwork:** an Egyptian taxpayer (tax registration number) with access to its ETA profile, and
  a **signing certificate**: a USB token from ETA or an approved issuer such as Egypt Trust, or a
  signing service (checked via vendor documentation). Getting a token can take days to weeks
  (**unconfirmed**).
- **What to set:** `EINVOICE_SECRET`, `--einvoicing`. For onboarding, `ETA_CLIENT_SECRET` and either
  `ETA_SIGNING_KEY` (a PKCS#8 key, if this server holds it) or `ETA_SIGNER_TOKEN` with `--signer-url`
  (a signing service). These need the override file, or `docker compose exec -e` for the one command.
  The certificate file has to be visible inside the container (mount it read-only in the override
  file, like the payroll tables in `deploy/README.md`).
- **Command:**
  ```bash
  ops einvoice onboard-eta --tenant <company uuid> --unit eta-1 --environment sandbox \
    --client-id <client id> --certificate-file /etc/crossengin/eta-cert.pem
  ```
  `sandbox` here means ETA's preproduction system.
- **Proof:** on an invoice, **E-invoice → Issue e-invoice**. It moves to *valid*, the invoice can
  then be sent, and it is visible in the preprod portal. CrossEngin has never been tried against ETA
  itself (ADR-0545).

### 5.4 Pharma track-and-trace: Saudi RSD, UAE Tatmeen, Egypt EDA

- **For:** reporting serialised medicine packs (receipts, shipments, returns, decommissioning,
  cases and pallets) to each market's authority (`--track-trace`).
- **What is common:** all three need a **licensed pharmaceutical establishment** in that country,
  registered with the authority, with **GS1** identifiers (a company prefix, GTINs for products and
  GLNs for sites) from the local GS1 office. None is open to a private person, and none of the three
  transports in CrossEngin has been tried against the real authority (ADR-0543). Expect weeks to
  months (**unconfirmed**).
- **What to set:** `TRACK_TRACE_SECRET` (your own random secret), the flag `--track-trace`, and per
  authority the credentials below. All need the override file (or `docker compose exec -e` for the
  `connect` command, which reads them once and seals them).

| Authority | Registration | Test environment | Credentials CrossEngin reads |
|---|---|---|---|
| **Saudi SFDA RSD** | Through the SFDA **Stakeholder Management Portal**: the establishment registers itself and its stakeholders; each uses a GS1 GLN; GTIN-14 products are registered there too (checked) | SFDA gives each stakeholder a username and password for its SOAP web services; a test system is **unconfirmed** — ask SFDA. Guides: [rsd.sfda.gov.sa](https://rsd.sfda.gov.sa/registration-and-e-services-en.html) | `TRACK_TRACE_USERNAME`, `TRACK_TRACE_PASSWORD` |
| **UAE Tatmeen** (Ministry of Health and Prevention) | Register as a supply-chain partner with a GS1 GLN; products in the federal systems (from compliance guides, **unconfirmed** official steps). Start at [mohap.gov.ae — Tatmeen](https://mohap.gov.ae/en/w/tatmeen) | **Unconfirmed** | `TRACK_TRACE_API_KEY`, optionally `TRACK_TRACE_USERNAME` + `TRACK_TRACE_PASSWORD` |
| **Egypt EDA** (EPTTS) | Phase 1 requirements in the EDA's *EPTTS Technical FAQ* (2026, checked that it exists) at [edaegypt.gov.eg](https://www.edaegypt.gov.eg/) | **Unconfirmed** | `TRACK_TRACE_TOKEN` (a bearer token) |

- **Command:**
  ```bash
  ops track-trace connect --tenant <company uuid> --authority rsd --environment test \
    --endpoint <the authority's test URL> --sender-gln <your 13-digit GLN>
  ops track-trace status --tenant <company uuid>
  ops track-trace drain --tenant <company uuid>
  ```
- **Proof:** post a serialised goods receipt in the pharma pack. `ops track-trace status` shows an
  event queued and then sent. The authority's own portal shows it. On a first run expect rejections
  that show how the real message format differs from the reference one.

### 5.5 UK payroll: HMRC RTI and Bacs

CrossEngin **produces** the UK files; it does **not send** them anywhere. Both the HMRC submission
(RTI Full Payment Submission) and the Bacs payment file are downloaded from a payroll run. Testing
"for real" means handing them to HMRC's test service and to a bank.

#### HMRC RTI (the Full Payment Submission)

- **For:** the FPS document, and the same document inside HMRC's GovTalk envelope with its IRmark
  (ADR-0618, ADR-0653).
- **Sign up:** email HMRC's **Software Developer Support Team** (SDST) at `SDSTeam@hmrc.gov.uk` with
  the company name, contact names and emails, and the XML service you are building for (RTI). They
  allocate a **4-digit vendor ID** and test credentials for the **External Test Service** (checked).
  Guidance: [gov.uk — PAYE recognition for payroll software developers](https://www.gov.uk/guidance/paye-recognition-for-payroll-software-developers)
  and the RTI technical specifications on gov.uk. Free.
- **Paperwork:** a developer (company or person) that HMRC registers. **Recognition** of the software
  (so employers can use it) is a separate application, renewed every year (checked). Allow weeks
  (**unconfirmed**).
- **What to set:** nothing in `.env`. In the company's settings, `payroll.employerFacts.GB` holds the
  RTI facts (tax office number and reference, accounts office reference), the Bacs facts, and
  `payroll.employerFacts.GB.govTalk` with `vendorId` (the 4 digits), `productName`, `productVersion`
  and **`gatewayTest: true`** for HMRC's test gateway.
- **Download:** on an approved UK payroll run, **Download FPS** or **Download FPS (GovTalk)**. Over the
  API it is `GET /v1/payroll/runs/<run id>/payment-file?format=rti_fps` or `?format=rti_fps_govtalk`.
- **Proof:**
  1. The downloaded FPS passes HMRC's published XML schema for the tax year (already checked for
     2026-27 in ADR-0618).
  2. A real test submission to HMRC's External Test Service needs the Government Gateway
     `SenderDetails` (user and password from SDST) added to the envelope. CrossEngin deliberately
     leaves them out and has **no command to submit**. HMRC's test endpoint for RTI has been
     `https://test-transaction-engine.tax.service.gov.uk/submission` (**unconfirmed** today). Doing
     this needs a small submission script or a tool that adds the sender block; it is not built.

#### Bacs (the salary payment file)

- **For:** the Bacs Standard 18 file that pays a UK payroll run (ADR-0618).
- **Sign up:** there is no public Bacs sandbox. To submit Bacs files you need a **Service User Number
  (SUN)**, a 6-digit number issued by a **sponsoring bank** (checked). Either:
  - submit yourself: your bank approves you, issues the SUN, and supplies Bacstel-IP smartcards; two
    staff usually take a training course (checked, from bank and bureau guides); or
  - use a **Bacs Approved Bureau**, which submits for you under your SUN.
- **Paperwork:** a UK company with a business bank account, and the bank's approval. Allow weeks
  (**unconfirmed**).
- **What to set:** `payroll.employerFacts.GB.bacs` with the `serviceUserNumber` (6 digits) and the
  account paid from. The sort-code checking table and bank holidays are covered in `deploy/README.md`,
  *UK payroll: the Bacs reference tables*.
- **Download:** on an approved run, **Download payment file** (`GET /v1/payroll/runs/<run id>/payment-file`,
  the default format `bacs_standard18`).
- **Proof:** many banks and bureaus validate a Bacs file before it is sent (**unconfirmed** which offer
  this to a new customer). Ask yours to validate one test file. CrossEngin has never had a file
  accepted by a bank (ADR-0618).

---

## 6. The pharma CRM's side

The CRM (repository `-crm-pharma-`) connects to fewer outside services. Its guide is
`deploy/README.md` in that repository; the shared deployment is `deploy/ERP-AND-CRM.md` here.

| Connection | For | Account needed | What to set in the CRM's `.env` | Proof |
|---|---|---|---|---|
| **The ERP** | The CRM works in the ERP as an **agent** of each company | None outside. In the ERP, **Settings → Agents**, create the agent; its `cea_…` token is shown once | The token in a file, `ERP_AGENT_KEYS_FILE=/run/secrets/erp-agent-keys`; `ERP_BASE_URL`; one row in `crm.erp_service_principal` | The scheduler's first log lines include `"type":"credential"` with the tenant and agent ids (never the key) |
| **Stripe** (test mode) | The CRM bills its own `crm_pharma` module on the **same** Stripe account and catalog as the ERP | The Stripe account from 2.1 | `CRM_BILLING=on`, `CRM_STRIPE_WEBHOOK_SECRET` (a **second** webhook endpoint at `https://<crm domain>/v1/billing/stripe/webhook`), `CRM_STRIPE_API_KEY` (a restricted key), `CRM_BILLING_PORTAL_RETURN_URL` | Both processes log `"type":"billing"` at boot; a `stripe trigger customer.subscription.created` shows 200 at the CRM's endpoint |
| **Email** (SMTP relay) | Notices to reps and password-reset links | Any SMTP relay, e.g. Amazon SES's SMTP interface (3.1) | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM`; optional DKIM: `DKIM_PRIVATE_KEY_FILE`, `DKIM_SELECTOR` | With DKIM set, the scheduler logs the DNS record to publish (`"type":"dkim"`). A rep with a confirmed address gets the next notice |
| **Firebase** (FCM) | Push to the CRM phone app, Android **and** iPhone (FCM relays to Apple) | The Firebase project from 2.6, plus an **APNs key uploaded to Firebase** for iPhone (needs 4.4) | `FCM_SERVICE_ACCOUNT_FILE` (preferred, a mounted secret) or `FCM_SERVICE_ACCOUNT_JSON`; `FCM_PROJECT_ID` | The scheduler says at boot whether push is available |
| **Sign-in** | People signing in to the CRM | None: the CRM signs its own people in (CRM ADR-0007). An outside OIDC provider (2.8–2.10) is optional, per company | For an outside provider: `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URL`, and the client secret in `CRM_SSO_SECRET_<SUFFIX>` | A rep signs in; a person with no CRM profile gets 403, by design |
| **Google Play** | Publishing the Android app | Google Play developer account, a one-off fee (25 US dollars per the repo's guide, **unconfirmed** today); new personal accounts have needed a closed test with testers first | — | The app installs from a test track |
| **Apple App Store** | Publishing the iPhone app | Apple Developer Program (4.4) and a Mac with Xcode | — | A TestFlight build installs on a phone |

The CRM has **no** SMS or voice sender, and it takes exchange rates from the ERP, so it needs none of
the section 3 SMS accounts or Open Exchange Rates itself.

---

## 7. Recommended order

Start the slow registrations **on day one**, because they run in parallel while you test the rest.

1. **Day one, start the paperwork:** email HMRC SDST for a vendor ID; ask your bank about a Bacs SUN
   or a bureau; ask the Saudi, UAE and Egyptian authorities (or your local partners) about
   e-invoicing and track-and-trace test access; start an Apple organisation enrolment if you need a
   D-U-N-S number.
2. **The server:** Docker, Oracle Cloud, Cloudflare (section 1). Confirm `/health` answers.
3. **Stripe test mode** (2.1): `stripe-catalog`, then the webhook. This also unblocks the CRM's
   billing.
4. **An AI key** (2.2), or Ollama (2.3) if nothing may leave the server.
5. **Email** (3.1 SES or one of 3.3) and **files** (3.1 S3, R2, Oracle or MinIO).
6. **Twilio** (3.2) for phone codes and urgent texts.
7. **Sign-in:** Okta (2.9) first, because it covers OIDC, SAML and SCIM in one free account. Then
   Google (2.8) and Entra (2.10).
8. **Open Exchange Rates** (2.4) if you use Gulf currencies or EGP.
9. **Push:** Web Push (2.5, no account), then Firebase (2.6) for the CRM app.
10. **Bank feed sandboxes** (4.2): TrueLayer or Tink for the UK, Lean for the Gulf.
11. **Adyen** (4.1) if a customer uses it; **FedEx / UPS** (4.3) once you have a shipping account.
12. **ZATCA developer portal** (5.1): the sandbox needs no taxpayer, so try onboarding early.
13. **When the registrations come through:** ZATCA simulation, your UAE ASP's test environment, ETA
    preproduction, HMRC's External Test Service, a Bacs test file, and finally the track-and-trace
    authorities.

---

## 8. Checklist

Tick each line when its **proof** has passed, not when the account exists.

**Base**
- [ ] Server running on Oracle Cloud; `https://api.<domain>/health` answers
- [ ] DNS on Cloudflare (grey cloud); certificates issued

**Instant and free**
- [ ] Stripe test mode: `stripe-catalog` runs; webhook delivery shows 200
- [ ] Stripe payment sync: `payment-gateway connect` and `status` work for a test company
- [ ] AI: a design comes back from AI Studio (Anthropic, OpenAI or Ollama)
- [ ] Open Exchange Rates: the `latest.json` check works; a provider rate appears after 04:00 UTC
- [ ] Web Push: turned on in the console; a notice arrives
- [ ] Firebase: `push_mobile` on the `[notify]` line; a phone receives a notice
- [ ] Expo (only if you build with Expo)
- [ ] Google OIDC sign-in works for a provisioned person
- [ ] Okta: OIDC, SAML and SCIM each work
- [ ] Entra: SAML and SCIM work; OIDC after adding `email_verified`

**Limits or trial**
- [ ] SES: an email copy of a notice arrives (sandbox, to a verified address)
- [ ] SES production access granted
- [ ] Files: a receipt uploads and downloads (S3, R2, Oracle or MinIO)
- [ ] Off-host backup copy reaches the bucket (optional)
- [ ] Twilio: a phone code arrives by text; **Call me instead** reads it out
- [ ] Twilio sender registration for the countries you will text
- [ ] Any other email or SMS provider you chose

**Sandbox, company for live**
- [ ] Adyen test account: connected; a settled test payment becomes an ERP payment
- [ ] A bank feed sandbox (TrueLayer, Yapily, Plaid, Tink or Lean): test lines arrive after **Sync now**
- [ ] SFTP drop: a test statement file is imported
- [ ] FedEx and/or UPS: a test tracking number moves a shipment to delivered
- [ ] Apple Developer Program; APNs key created (and uploaded to Firebase for the CRM)

**Government and regulated**
- [ ] ZATCA sandbox: `onboard-zatca` passes the compliance checks; a test invoice clears
- [ ] ZATCA simulation with a real OTP; invoice visible in the FATOORA portal
- [ ] UAE ASP chosen; their API supports the reference protocol (or an adapter is written); a test invoice accepted
- [ ] ETA preproduction: client id and signing certificate; `onboard-eta` works; an invoice becomes *valid*
- [ ] HMRC: vendor ID received; FPS passes the schema; a test submission to the External Test Service (needs a submission tool)
- [ ] Bacs: SUN or bureau; a test file validated by the bank
- [ ] Saudi RSD: establishment registered; test credentials; an event accepted
- [ ] UAE Tatmeen: registered; an event accepted
- [ ] Egypt EDA: registered; an event accepted

**Pharma CRM**
- [ ] ERP agent created; CRM scheduler logs `"type":"credential"`
- [ ] CRM billing on Stripe test mode; second webhook endpoint shows 200
- [ ] CRM email through an SMTP relay (DKIM record published)
- [ ] CRM push through Firebase on Android (and iPhone with the APNs key)
- [ ] Google Play and Apple accounts for publishing the phone app

---

## Sources checked on 2 January 2027

- ZATCA: [Developer Portal Manual](https://zatca.gov.sa:443/en/E-Invoicing/Introduction/Guidelines/Documents/DEVELOPER-PORTAL-MANUAL.pdf),
  [FATOORA portal user manual](https://zatca.gov.sa/en/E-Invoicing/Introduction/Guidelines/Documents/Fatoora_Portal_User_Manual_English.pdf)
- UAE: [MoF — eInvoicing Accredited Service Providers](https://mof.gov.ae/en/about-us/initiatives/einvoicing/einvoicing-accredited-service-providers-asps/),
  [MoF — accreditation of e-invoicing service providers](https://mof.gov.ae/en/services/accreditation-of-e-invoicing-service-providers/)
- Egypt ETA: [ETA SDK](https://sdk.invoicing.eta.gov.eg/api/01-login-as-taxpayer-system/),
  [Qoyod — ETA test and live environments](https://www.qoyod.com/en/eg/resources/e-invoicing/test-and-live-environments/),
  [Odoo — Egypt localisation](https://www.odoo.com/documentation/latest/applications/finance/fiscal_localizations/egypt.html)
- SFDA RSD: [RSD registration and e-services](https://rsd.sfda.gov.sa/registration-and-e-services-en.html),
  [DTTS integration guide v2.1](https://sfda.gov.sa/sites/default/files/2024-08/IntegrationGuideDTTSV21.pdf)
- Tatmeen: [MoHAP — Tatmeen](https://mohap.gov.ae/en/w/tatmeen),
  [u.ae — Tatmeen platform](https://u.ae/en/information-and-services/health-and-fitness/drugs-and-controlled-medicines/tatmeen-platform-to-secure-healthcare-supply-chains)
- Egypt EDA: [EPTTS technical FAQ, Phase 1, 2026](https://www.edaegypt.gov.eg/media/paif1cpf/egyptian-track-trace-for-pharmaceutical-eptts-technical-faq-phase-1-_2026.pdf)
- HMRC: [PAYE recognition for payroll software developers](https://www.gov.uk/guidance/paye-recognition-for-payroll-software-developers),
  [Basic guide for XML software developers](https://www.gov.uk/guidance/basic-guide-for-xml-software-developers)
- Bacs: [Bacs — becoming a Direct Debit user](https://www.BACS.co.uk/media/njcjsrmb/little_bacs_guide_to_becoming_a_user_of_direct_debit.pdf),
  [Access PaySuite — obtaining a SUN](https://accesspaysuite.com/blog/guide-to-obtaining-a-direct-debit-service-user-number-sun)
- Lean: [Lean KSA docs](https://docs.leantech.me/v2.0-KSA/), [Lean UAE sandbox testing](https://docs.leantech.me/v2.0-UAE/docs/sandbox-testing)
- TrueLayer: [Console basics](https://docs.truelayer.com/docs/console-basics),
  [trial and sandbox](https://support.truelayer.com/hc/en-us/articles/360002087954-Does-TrueLayer-offer-a-trial-period-and-a-Sandbox-environment)
- Yapily: [Sandbox overview](https://docs.yapily.com/resources/sandbox/overview)
- Tink: [Developer Console](https://tink.com/open-banking-developer-console/)
- Plaid: [Sandbox](https://plaid.com/docs/sandbox/), [UK pricing](https://plaid.com/uk/pricing/),
  [Sandbox, Trial and Limited Production](https://support.plaid.com/hc/en-us/articles/16110110883479-How-are-Sandbox-Production-Trial-plan-and-Limited-Production-different)
- Open Exchange Rates: [Plans](https://openexchangerates.org/signup), [Plans and pricing guide](https://support.openexchangerates.org/article/69-plans-pricing-guide)
- Adyen: [Get started — create a test account](https://docs.adyen.com/get-started-with-adyen)
- FedEx: [Developer Portal — getting started](https://developer.fedex.com/api/en-us/get-started.html)
- UPS: third-party guide only, [17track — UPS API access](https://www.17track.net/en/blog/how-to-get-ups-api-access-and-make-your-first-request)
- SendGrid: [Twilio changelog — free plans retired](https://www.twilio.com/en-us/changelog/changes-coming-to-sendgrid-s-free-plans),
  [Trial account plan](https://support.sendgrid.com/hc/en-us/articles/35270136965403)
- Twilio: [Trial accounts](https://www.twilio.com/docs/usage/trials)
- Amazon SES: [Moving out of the SES sandbox](https://docs.aws.amazon.com/console/ses/sandbox);
  AWS SMS: [SMS and voice sandbox](https://docs.aws.amazon.com/sms-voice/latest/userguide/sandbox.html)
- Okta: [Sign up](https://developer.okta.com/signup/), [org defaults](https://developer.okta.com/docs/reference/org-defaults/)
