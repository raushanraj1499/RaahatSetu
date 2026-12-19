# RaahatSetu team starter

RaahatSetu helps a donor choose the winter item that would complete a household's kit. This starter provides a running Express app, the shared JSON action envelope, the two-household fixture and a module for each owner.

## Run locally

From the repository root with Node.js 22 or later:

```sh
npm ci
npm test
npm start
```

Running these commands uses local files and starts a loopback server. [Local starter](http://127.0.0.1:3000)

The synthetic fixture lives in `demo/fixture.js`. Tests use isolated copies and injected services. The team’s first cloud milestone is a real mediator request visible to the NGO desk after refresh.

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

## AWS setup and seeding (Owner 4)

Configure your AWS CLI session in the project's selected Region (see `.env.example` for default non-secret environment variables):

- `AWS_REGION` (must match your project's selected Region in AWS Settings)
- `RAAHATSETU_TABLE` (defaults to `raahatsetu-data`)
- `RAAHATSETU_DRIVE_ID` (defaults to `winter-demo`)

Seed a fresh rehearsal drive and generate private random operator passes (saved only to the gitignored `local-passes.json`, with SHA-256 digests stored in DynamoDB):

```sh
npm run seed
```

Optional flags:

- `--with-tickets`: include the two fixture tickets (`RQ-001`, `RQ-002`) instead of an empty queue
- `--reuse-passes`: keep existing passes from `local-passes.json` when resetting the drive
- `--table <name>` / `--drive-id <id>` / `--region <region>` / `--profile <profile>`
