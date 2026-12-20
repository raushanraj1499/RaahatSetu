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

`npm test` runs offline unit, concurrency, security, and end-to-end tests using isolated fixtures and an in-memory DynamoDB double. Coverage includes NGO approval and suspension, tenant isolation for operator passes and SSE, HTTP request handling and security headers, idempotent replay, concurrent writes, household history, handoff codes, partial delivery, and batch intake.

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

### NGO desk API verification (Task 11)

On December 20, 2026, all 66 offline tests passed at `ba003c6` on `ngo-desk`. A focused HTTP check passed against both the in-memory fixture and the deployed Lambda app backed by DynamoDB. The live check used the seeded `winter-demo` drive and issued a fresh, uncached `GET /work` after each action.

| Desk action | Live receipt operation ID | Result after reloading `/work` |
| --- | --- | --- |
| `addVariant` | `task11-262f6073-6` | v15 · The synthetic muffler appeared with zero stock. |
| `confirmIntake` | `task11-262f6073-10` | v18 · Two mufflers were received and both synthetic tickets became Reserved. |
| `markPacked` | `task11-262f6073-11` | v19 · RQ-007 became Ready with stock counts unchanged. |
| `recordDelivery` | `task11-262f6073-12` | v20 · RQ-007 became Delivered and one muffler counted as delivered. |
| `cancelTicket` | `task11-262f6073-14` | v21 · RQ-008 became Cancelled and one counted muffler returned to available stock. |

The saved desk pass and both mediator passes returned `200` with their expected roles. The API rejected two deliberate sign-in checks, one request with no pass and one with a fabricated pass. Both returned only `401 UNAUTHORIZED` and “Enter a valid operator pass.” A valid mediator pass received `403 FORBIDDEN` for all five desk actions.

Zero-quantity intake returned `400 INVALID_INPUT` with “Enter a positive whole quantity.” Cancelling a held kit without confirming the count returned `409 INVALID_TRANSITION` with “Confirm that the full kit was counted back before cancelling.” Fresh reads showed the same drive state after the rejected requests.

A separate live read confirmed RQ-007 Delivered, RQ-008 Cancelled, and two mufflers received with one available and one delivered. The synthetic variant and both tickets remain on the rehearsal drive.

### NGO desk lost-response retries (Task 12)

On December 20, 2026, all 66 offline tests passed. Headless Chrome checks confirmed that a changed intake quantity or different action could not replace a pending submission, and that the pending action survived reload with its original ID and payload.

The patched desk page ran locally against the deployed Lambda API and its DynamoDB-backed `winter-demo` drive. Each initial response was truncated after the write committed. Retrying after reload returned the saved receipt with the same drive version and stock counts as the initial commit.

| Action | Live receipt operation ID | Version after commit and replay |
| --- | --- | --- |
| Intake of one synthetic item | `desk-4db46574f4824fbda612` | v16 |
| Delivery of RQ-007 | `desk-aabfa66765574633b3ab` | v20 |
| Counted return of RQ-008 | `desk-593f9302c6f743f6a95f` | v23 |

An identical intake after confirmation received a fresh ID (`desk-cc806e8e3dba47c7bc36`) and advanced the drive to v17. At v23 the synthetic variant had two received, one available, zero held, and one delivered.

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
