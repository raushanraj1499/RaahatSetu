# RaahatSetu team starter

RaahatSetu helps a donor choose the winter item that would complete a household's kit. This starter provides a running Express app, the shared JSON action envelope, the two-household fixture and a module for each owner.

## Run locally

From the repository root with Node.js 22 or later:

```sh
npm ci
npm test
npm start
```

Open [the local starter](http://127.0.0.1:3000). The donor, mediator and desk screens are placeholders. The health check and routing work. Business and AWS adapters return an explicit unfinished response until their owners implement them. Running these commands uses local files and starts a loopback server.

The synthetic fixture lives in `demo/fixture.js`. Tests use isolated copies and injected services. The team’s first cloud milestone is a real mediator request visible to the NGO desk after refresh.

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
