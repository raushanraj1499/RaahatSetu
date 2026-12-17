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
