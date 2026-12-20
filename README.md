# RaahatSetu

RaahatSetu is a winter-relief coordination app that tells a donor which single winter item (`name`, `size`, `unit`) would complete a waiting household kit at the NGO's current stock level, then tracks that donation from NGO intake through packing and confirmed handoff.

## Screens & API

- `/` — Home screen linking the three workflows (`Donor`, `Mediator`, `NGO desk`)
- `/donor` (`GET /needs`) — Public drop-off location, single-item kit completion impact, and nearest-gap deficit summary without exposing raw stock counts or household details
- `/mediator` (`GET /work`, `POST /actions` `registerRequest`) — Operator-pass screen for registering one ticket per household (1–6 unique items at a meeting point) and tracking own-ticket status (`Waiting → Reserved → Ready → Delivered / Cancelled`)
- `/desk` (`GET /work`, `POST /actions` `addVariant`, `confirmIntake`, `markPacked`, `recordDelivery`, `cancelTicket`) — Operator-pass screen for adding catalog variants, counting usable donations, packing reserved kits, confirming deliveries, and returning uncollected bags (`returnCounted: true`)
- `/health` — Service health probe (`{"service":"raahatsetu","status":"up"}`)

## Run & test locally

Requires **Node.js 22 or later**:

```sh
npm ci
npm test
```

`npm test` runs all 54 offline unit and end-to-end integration tests using isolated copies of the synthetic fixture (`demo/fixture.js`) and an in-memory DynamoDB double — no AWS credentials or network access required.

## AWS DynamoDB setup & seeding

All team environments share a single AWS project in the project's confirmed Region (`ap-southeast-2`), backed by one DynamoDB table (`pk` `S` hash key, `sk` `S` range key, `PAY_PER_REQUEST`). Copy `.env.example` or set these non-secret environment variables:

- `AWS_REGION` — confirmed project Region (default `ap-southeast-2`)
- `RAAHATSETU_TABLE` — DynamoDB table name (default `raahatsetu-data`)
- `RAAHATSETU_DRIVE_ID` — active drive ID (default `winter-demo`)
- `PORT` — local HTTP port (default `3000`)

Create the DynamoDB table once (if not already present):

```sh
aws dynamodb create-table --table-name raahatsetu-data --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE --billing-mode PAY_PER_REQUEST --region ap-southeast-2
```

Seed a fresh rehearsal drive and generate private operator passes (SHA-256 digests are stored in DynamoDB; raw passes are written only to the gitignored `local-passes.json`):

```sh
npm run seed
```

Optional `seed` flags:

- `--with-tickets` — seed the two fixture tickets (`RQ-001`, `RQ-002`) instead of an empty queue
- `--reuse-passes` — keep existing passes from `local-passes.json` when resetting the drive
- `--table <name>` / `--drive-id <id>` / `--region <region>` / `--profile <profile>`

Start the local server connected to DynamoDB:

```sh
npm start
```

Open `http://127.0.0.1:3000` and sign into `/mediator` or `/desk` using the passes in `local-passes.json`.

## Deploying to AWS Lambda Web Functions

Package only runtime files (`src/`, `public/`, `package.json`, `package-lock.json`, and production `node_modules/`) in a clean staging folder such as `deploy/stage/` (gitignored) — never include `local-passes*.json`, `.env*`, `test/`, or `.git/`.

1. Create a least-privilege IAM execution role trusting `lambda.amazonaws.com` with `AWSLambdaBasicExecutionRole` and `dynamodb:GetItem`, `dynamodb:BatchGetItem`, and `dynamodb:PutItem` scoped to your DynamoDB table ARN.
2. Deploy with `aws lambda-web deploy` (`HomeRegion`, `ApplicationManaged` auth, `--entry-point src/server.js`, and non-secret env vars `NODE_ENV=production`, `RAAHATSETU_TABLE`, `RAAHATSETU_DRIVE_ID`).
3. Verify `/health`, `/donor`, `/mediator`, `/desk`, and an authenticated `POST /actions` round-trip against the live HTTPS endpoint.

## Repository layout

- `src/` — Express router (`app.js`), entry point (`server.js`), contracts (`contracts.js`), matching (`matching.js`), mediator (`mediator.js`), desk (`desk.js`), DynamoDB platform (`platform.js`), and seed CLI (`seed.js`)
- `public/` — Static HTML/CSS screens (`index.html`, `donor.html`, `mediator.html`, `desk.html`, `style.css`)
- `demo/` — Synthetic demo drive fixture (`fixture.js`)
- `test/` — Unit and end-to-end integration tests (`starter.test.js`, `matching.test.js`, `mediator.test.js`, `desk.test.js`, `platform.test.js`, `e2e.test.js`)

Never commit `local-passes*.json`, `.env`, `.env.*`, `.aws/`, or `deploy/`.
