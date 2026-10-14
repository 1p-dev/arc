# OAuth connection receiver

Dependency-free OAuth 2.0 and protected-API fixture for live connection and Flowdown tests. It issues one-use authorisation codes, short-lived access tokens and refresh tokens, then records redacted request sequencing for delayed availability calls.

Required environment:

- `OAUTH_CLIENT_SECRET`: inert client secret chosen by the test harness.
- `OAUTH_REDIRECT_URI`: exact HTTP or HTTPS callback URI.

Optional environment:

- `HOST` (default `127.0.0.1`)
- `PORT` (default `19792`)
- `OAUTH_CLIENT_ID` (default `player-one-e2e-client`)
- `ACCESS_TOKEN_TTL_SECONDS` (default `2`)
- `AVAILABILITY_DELAY_MS` (default `200`)

Run directly with Node 22:

```powershell
$env:OAUTH_CLIENT_SECRET = '<inert-test-value>'
$env:OAUTH_REDIRECT_URI = 'http://127.0.0.1:19793/callback'
node .\tests\fixtures\oauth-connection-receiver\server.mjs
```

For Docker, bind the published port to host loopback even though the process must listen on the container interface:

```powershell
docker build -t player-one-oauth-connection-receiver .\tests\fixtures\oauth-connection-receiver
docker run --rm -e HOST=0.0.0.0 -e OAUTH_CLIENT_SECRET='<inert-test-value>' -e OAUTH_REDIRECT_URI='https://<gateway-host>/oauth/player-one-test-service/callback' -p 127.0.0.1:19792:19792 player-one-oauth-connection-receiver
```

For a reusable host fixture, run the same image detached with a stable container name, no `--rm`, and a restart policy. Keep the published port on loopback:

```powershell
docker run -d --name player-one-oauth-connection-e2e --restart unless-stopped -e HOST=0.0.0.0 -e OAUTH_CLIENT_SECRET='<inert-test-value>' -e OAUTH_REDIRECT_URI='https://<gateway-host>/oauth/player-one-test-service/callback' -p 127.0.0.1:19792:19792 player-one-oauth-connection-receiver
```

Reset fixture counters and tokens with `DELETE http://127.0.0.1:19792/control/state` before and after each run. Retain the named container and image for later acceptance tests, and keep the temporary runtime test adapter disabled outside an active run.

Endpoints are `GET /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke`, authenticated `GET /api/v1/availability`, write-scoped `POST /api/v1/appointments`, and `GET` or `DELETE /control/state`. Appointment creation accepts a JSON object of up to 64 KiB with a `scheduler.write` bearer token and returns the same disposable appointment fixture without storing or echoing the request. Revocation accepts a form-encoded `token`, invalidates a known refresh token and returns `200` for known or unknown tokens. The control response contains counts, token generations, availability order, and appointment request and completion totals only. It never contains request bodies, codes, access tokens, refresh tokens or the client secret.
