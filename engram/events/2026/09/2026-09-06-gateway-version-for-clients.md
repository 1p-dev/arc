# Every gateway tells its clients which build it is running

2026-09-06. Operator: "profiles (auth profiles on client) should be aware of each
gateway's current version". A client keeps one profile per gateway it connects to
(URL, device identity, token), and the profile had no way to know which build was
behind that URL. This is the gateway half. **The client half is the Sidekick agent's**:
the Sidekick companion's profile store, and the UI's own profile store, are not
touched here.

## What was already there, and why it mattered

The hello document has carried a `server` block since protocol v3: `server.version`
and `server.connId`, built in `runtime/src/gateway/server/ws-connection/message-handler.ts`.
So this was an extension of an existing field rather than a new one, and there was no
collision to worry about: `hello-ok` exists only under `runtime/src/gateway` and
`ui/src/gateway`, with no vendored or pi-side copy.

`server.version` is `resolveRuntimeServiceVersion(process.env)`, which prefers the
`PLAYER_ONE_VERSION` env override over the stamped `VERSION`. Deployments set that. So
`version` was left alone: repurposing it to mean the stamped build version would have
been a behaviour change dressed as an addition.

The build identity itself needed no new machinery. `getPlayerOneBuildInfo()` in
`runtime/src/platform/build-info.ts` already returns `{ version, commit, builtAt }`,
cached once per process, reading `dist/build-info.json` with a git-checkout fallback.
That is the one owner (operator ruling, 2026-08-28: the platform version comes from
the runtime), so the handshake reads it rather than resolving a second opinion.

## The shape now

`hello-ok`, `server` block: `version`, `connId`, `commit`, `builtAt`. `/health`, all
three warm-up branches: the existing body plus `version` and `commit`. `/health` is
the endpoint clients poll *before* they can hold a socket, which is why the build
identity belongs there too and not only in the handshake.

The two surfaces deliberately report the same pair, so a client polling `/health` and
a client reading `hello-ok` never disagree about which gateway they are on.

## Why adding fields was safe

`HelloOkSchema` is `additionalProperties: false`, which looks like it forbids this.
It does not: the schema is compiled to a *type* only (`SchemaType<"HelloOk">`), and no
validator runs over an outgoing hello. Neither the runtime client nor the browser
client validates the payload, and no platform-test pins its shape. An older client
ignores the fields; a newer client reading an older gateway sees them absent, which
is why they are optional on the type.

## Two things found in passing, not fixed here

- `ServerInfo.host` in `ui/src/gateway/types.ts` is declared required, but the runtime
  has never sent `host`. `ui/src/components/setup/ConnectionStatus.tsx` does
  `serverInfo.host || "gateway"`, so the connected-to line silently always reads
  "Connected to gateway (v...)" instead of naming the host.
- `docs/technical/reference/health.md` documented the `/health` body with a `runtime`
  key; the code sends `gateway`. The doc was wrong on that key before this change.

Both were left alone to keep the diff additive. They are small and worth a follow-up.
