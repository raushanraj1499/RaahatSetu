# RaahatSetu

RaahatSetu is a real-time winter-relief coordination platform connecting **donors**, **verified field mediators**, and an **NGO desk** around one question: which exact winter item (`name`, `size`, `unit`) completes a waiting household kit at the current stock level—and tracing every donation from household registration to verified physical handoff.

## Core Capabilities & Screens

- `/` — **Command Hub:** Live drive metrics, verified NGO trust badge, anonymized relay timeline, and a field mediator verification application form (`POST /apply`).
- `/donor` (`GET /needs`, `GET /relay`, `POST /pledges`) — **Donor Impact & Pledge Relay:** Shows which single item unlocks complete kits, nearest-gap bundles when multiple items are needed, an interactive simulator, and soft drop-off pledges (`I can bring this`) without exposing raw NGO stock counts or household PII.
- `/mediator` (`GET /work`, `POST /actions`, `POST /apply`) — **Mediator Hub:** Pass sign-in or self-service verification application, **Household Registry & Family History Mapping** (`registerHousehold` + cross-drive past requests/deliveries summary to prevent duplicate claims), 1–6 item kit registration (`registerRequest`), and live `Ready` alerts with 4-character **Handoff Verification Codes**.
- `/desk` (`GET /work`, `POST /actions`, `POST /operators/decision`) — **NGO Desk Command Center:** 4-tab console for packing & handoff-code delivery confirmation (`markPacked`, `recordDelivery`, `cancelTicket` with `returnCounted: true`), stock & shortage alerts (`confirmIntake`, `addVariant`), incoming donor pledges & household directory (`clearPledge`), and NGO/mediator verification management (approve & issue one-time passes, rotate, suspend, or reactivate).
- `/pulse` & `/events` — Hybrid real-time sync (Server-Sent Events + visibility-aware lightweight version polling) keeping all tabs synchronized locally and across AWS Lambda Web Function containers.
- `/health` — Health probe (`{"service":"raahatsetu","status":"up"}`).

## Run & test locally

Requires **Node.js 22 or later**:

```sh
npm ci
npm test
```

`npm test` runs **60 offline unit, concurrency, and end-to-end tests** (including 6-way concurrent race handling, idempotent operation replay, operator pass revocation, SSE relay, household history mapping, and handoff code checks) using isolated fixtures and an in-memory DynamoDB double.

### NGO desk local check (Task 9)

Task 9 was verified against the sample desk at revision `574b62f` plus the Task 9 regression test. At that point, `npm test` passed 53 tests with zero failures. The regression runs both workflows through `applyDeskAction` and checks the stock equation after each action.

The sample desk displayed all five ticket statuses and showed the item, size, unit, and quantity for each kit line. These browser results were recorded using synthetic data before the live desk hookup.

| Action | Observed result |
| --- | --- |
| Mark RQ-001 packed | `Reserved` → `Ready`. All stock counts stayed the same. |
| Record delivery for RQ-001 | `Ready` → `Delivered`. One blanket, one pair of socks, and one child-M sweater moved from held to delivered. |
| Try to return RQ-003 without checking the confirmation | The ticket stayed `Ready` and all stock counts stayed the same. |
| Confirm the count and return RQ-003 | `Ready` → `Cancelled`. One adult-M sweater and two pairs of socks moved from held to available. |

After each action, all seven variants satisfied `received = available + held on Reserved and Ready tickets + delivered`. RQ-001 and RQ-003 had no handoff controls after reaching their final statuses.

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

Optional `seed` flags: `--with-tickets`, `--reuse-passes`, `--table <name>`, `--drive-id <id>`, `--region <region>`, `--profile <profile>`.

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
- `public/` — UI shell (`ui.js`, `style.css`, `favicon.svg`) and screens (`index.html`, `donor.html`, `mediator.html`, `desk.html`)
- `demo/` — Synthetic demo drive fixture (`fixture.js`)
- `test/` — Test suites (`starter.test.js`, `matching.test.js`, `mediator.test.js`, `desk.test.js`, `platform.test.js`, `e2e.test.js`)

Never commit `local-passes*.json`, `.env`, `.env.*`, `.aws/`, or `deploy/`.
