# RaahatSetu

RaahatSetu is a verified, multi-NGO winter-relief coordination platform connecting **donors**, **verified field mediators**, **NGO desks**, and **Platform Governance Admins** around one question: which exact winter item (`name`, `size`, `unit`) completes a waiting household kit at the current stock level—tracing every donation from verified NGO onboarding and household registration to physical handoff.

## Core Capabilities & Screens

- `/` (`GET /drives`, `POST /drives/apply`, `POST /apply`, `GET /relay`) — **Command Hub:** Verified NGO drive switcher (`?drive=<id>`), live KPIs, NGO registration/trust badge, anonymized relay timeline, field mediator verification signup, and **Verified NGO Onboarding Request** (`Pending` until approved by Platform Admin).
- `/donor` (`GET /needs`, `GET /relay`, `POST /pledges`) — **Donor Impact & Pledge Relay:** Drive-scoped single-item impact calculator, nearest-gap bundles, interactive simulator, and soft drop-off pledges (`I can bring this`) without exposing raw NGO stock counts or household PII. Unverified or suspended NGO drives are blocked (`403`).
- `/mediator` (`GET /work`, `POST /actions`, `POST /apply`) — **Mediator Hub:** Pass sign-in or drive-targeted verification application, **Household Registry & Family History Mapping** (`registerHousehold` + past requests/deliveries summary), 1–6 item kit registration (`registerRequest`), and live `Ready` alerts with 4-character **Handoff Verification Codes**.
- `/desk` (`GET /work`, `POST /actions`, `POST /operators/decision`) — **NGO Desk Command Center:** Drive-isolated 4-tab console for packing & handoff-code delivery confirmation (`markPacked`, `recordDelivery`, `cancelTicket` with `returnCounted: true`), stock & shortage alerts (`confirmIntake`, `addVariant`), incoming donor pledges & household directory (`clearPledge`), and NGO/mediator verification management.
- `/admin` (`GET /admin/overview`, `POST /admin/drives/decision`) — **Platform Governance & NGO Verification Console:** Protected strictly for the Platform Admin (`admin-1`) to inspect government/charity registration IDs, approve new NGO drives (atomically provisioning `DRIVE#`, `OP#desk-1`, `PASS#`, and an immutable `PLATFORM` audit entry in DynamoDB), reject unverified applications, suspend compromised NGOs (locking out all drive passes and public access immediately), rotate `desk-1` credentials, and inspect the audit trail.
- `/pulse` & `/events` — Tenant-isolated hybrid real-time sync (drive-roomed Server-Sent Events with bounded socket limits + visibility-aware lightweight version polling).
- `/health` — Health probe (`{"service":"raahatsetu","status":"up"}`).

## Run & test locally

Requires **Node.js 22 or later**:

```sh
npm ci
npm test
```

`npm test` runs **61 offline unit, concurrency, security, and end-to-end tests** (covering multi-NGO approval race handling, atomic NGO suspension lockout, cross-tenant pass isolation, SSE room isolation, HTTP parameter pollution / CSP / header hardening, idempotent operation replay, 6-way concurrent race writes, household history mapping, and handoff codes) using isolated fixtures and an in-memory DynamoDB double.

## AWS DynamoDB setup & seeding

All environments share one AWS project in `ap-southeast-2`, backed by one DynamoDB table (`pk` `S`, `sk` `S`, `PAY_PER_REQUEST`). Copy `.env.example` or configure:

- `AWS_REGION` — confirmed project Region (`ap-southeast-2`)
- `RAAHATSETU_TABLE` — DynamoDB table name (default `raahatsetu-data`)
- `RAAHATSETU_DRIVE_ID` — active drive ID (default `winter-demo`)
- `PORT` — local HTTP port (default `3000`)

Create the table once:

```sh
aws dynamodb create-table --table-name raahatsetu-data --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE --billing-mode PAY_PER_REQUEST --region ap-southeast-2
```

Seed a fresh rehearsal drive (stores SHA-256 pass digests + `OP#` verification records in DynamoDB; saves private passes only to gitignored `local-passes.json`):

```sh
npm run seed
```

Optional `seed` flags: `--realistic` (populated Indian multi-NGO demo across New Delhi, Jaipur, Lucknow, Patna & Kanpur, or run `npm run seed:demo`), `--with-tickets`, `--reuse-passes`, `--table <name>`, `--drive-id <id>`, `--region <region>`, `--profile <profile>`.

Start locally against DynamoDB:

```sh
npm start
```

## Deploying to AWS Lambda Web Functions

Package only runtime files (`src/`, `public/`, `package.json`, `package-lock.json`, and production `node_modules/`) in a clean staging folder such as `deploy/stage/` (gitignored) — never include `local-passes*.json`, `.env*`, `test/`, or `.git/`.

1. Attach `AWSLambdaBasicExecutionRole` and a least-privilege inline policy granting `dynamodb:GetItem`, `dynamodb:BatchGetItem`, `dynamodb:PutItem`, and `dynamodb:Query` on your DynamoDB table ARN to your execution role (`raahatsetu-web-role`).
2. Deploy with `aws lambda-web deploy` (`HomeRegion`, `ApplicationManaged`, `--entry-point src/server.js`, and non-secret env vars `NODE_ENV=production`, `RAAHATSETU_TABLE`, `RAAHATSETU_DRIVE_ID`).
3. Verify `/health`, `/donor`, `/mediator`, `/desk`, and an authenticated `POST /actions` round-trip against the live HTTPS endpoint.

## Repository layout

- `src/` — Express app (`app.js`), entry point (`server.js`), contracts (`contracts.js`), matching & relay (`matching.js`), household & request logic (`mediator.js`), desk operations (`desk.js`), DynamoDB platform & verification (`platform.js`), and seed CLI (`seed.js`)
- `public/` — UI shell (`ui.js`, `style.css`, `favicon.svg`) and screens (`index.html`, `donor.html`, `mediator.html`, `desk.html`, `admin.html`)
- `demo/` — Synthetic demo drive fixture (`fixture.js`)
- `test/` — Test suites (`starter.test.js`, `matching.test.js`, `mediator.test.js`, `desk.test.js`, `platform.test.js`, `e2e.test.js`)

Never commit `local-passes*.json`, `.env`, `.env.*`, `.aws/`, or `deploy/`.
