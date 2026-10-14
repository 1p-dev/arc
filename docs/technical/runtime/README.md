# Runtime overview

This page explains what runs inside [your installation](https://docs.1p.dev/parts/your-installation/).

The runtime is the process everything else talks to. It holds chat sessions, builds the prompt for each turn, calls the model, runs the tools, writes the transcript, serves the web UI's connection and the public HTTP endpoints, and carries the background work. The web UI, the voice service, paired companion apps and the command line are its clients. Source lives in `runtime/src/`, the build output in `runtime/dist/`, and the running version is shown on Admin > Runtime (`/admin/gateway`).

## Source and licence

The runtime is our own source and tracks no upstream: changes are made directly in the tree. `runtime/LICENSE` carries the MIT copyright and permission notice for the code it was derived from, which travels with the code wherever it is copied or distributed. What Player One adds on top of the agent runtime is the platform layer: named agents with roles, projects and workspaces, jobs and orchestration, Flowdown, the memory stack, the vault and the update gate, registered from `runtime/src/gateway/player-one-registrations/`, whose `registration-order.json` lists the methods, tools and services it contributes. The npm package is named `player-one`, and the directory is `runtime/`.

## What it serves

One process serves several surfaces on one port.

| Surface | What it is |
|---|---|
| WebSocket | The control plane: one connection per client, JSON frames, protocol version 3. Everything interactive happens here. |
| HTTP health | `/health`, `/healthz`, `/ready`, `/readyz`. |
| HTTP model API | `POST /v1/chat/completions` and `POST /v1/responses`, so your own code can call your agents. |
| HTTP platform routes | Files, avatars, branding and job output under `runtime/src/gateway/player-one-http/`, plus webhooks and OAuth callbacks. |
| Outbound | Channel connections, model provider calls, and the sidecars the runtime supervises. |

## How it starts

1. `runtime/src/entry.ts` maps the environment variable names before any module can read one, then hands over to the CLI.
2. Configuration is loaded from `1p.json` in the state directory.
3. One-time state migrations run, under a single runner and a single marker table (`runtime/src/migrations/`).
4. `runPlayerOneBootSequence` (`runtime/src/gateway/player-one-boot.ts`) does the one-shot process work: core agents and workspaces provisioned, skills synced, auth profiles prepared, the update gate seeded.
5. `installPlayerOneRegistrations` records the platform layer's methods, tools, hooks, services and routes.
6. `listGatewayMethods()` snapshots the advertised method list, and only then does `loadGatewayPlugins` load the bundled extensions and any external plugins, which is why a plugin can add a method but never shadow one that already exists.
7. The HTTP servers bind, the WebSocket server attaches, and the sidecars and registered services start.

## One chat turn

1. **Connection.** The client opens a WebSocket and sends `connect` with its client identity, the protocol range it supports, a role (`operator` or `node`), its scopes and its credentials. `runtime/src/gateway/server/ws-connection/message-handler.ts` authenticates it by shared token, device signature or paired device token, and answers `hello-ok` with the agreed protocol version, a connection id and a state snapshot.
2. **Method dispatch.** Each request frame carries an id, a method name and params. `handleGatewayRequest` in `runtime/src/gateway/server-methods.ts` authorises it by role and then by scope (`operator.admin` passes everything), rate-limits the three control-plane writes, and looks the name up in `coreGatewayHandlers`, a map composed from more than seventy handler groups under `runtime/src/gateway/server-methods/`. Each handler validates its own params against the schemas in `runtime/src/gateway/protocol/schema/`. A chat message arrives as `chat.send`.
3. **Session.** The handler resolves the session key to an agent and a session, checks the send policy, transcribes audio attachments, saves media and persists the user turn. A request refused here is still written into the session, so the chat shows what happened rather than swallowing the message.
4. **Inbound dispatch.** `dispatchInboundMessage` (`runtime/src/auto-reply/dispatch.ts`) is the single path every inbound message takes, whatever its origin: web chat, a messaging channel, a webhook, a cron firing. Commands are resolved first; anything else becomes an agent run.
5. **Prompt assembly.** The `before_prompt_build` hook runs, and its core installer is `runtime/src/agents/prompt/builder-hook.ts`. It composes the base prompt from `runtime/src/agents/system-prompt.ts` with the agent's own instructions, the skills visible to this session, the tools allowed for this turn, workspace notes, memory and sandbox context, ordered so the stable parts come first and the provider's prompt cache is reused.
6. **Model call.** `runEmbeddedPiAgent` (`runtime/src/agents/pi-embedded-runner/`) runs the turn on the embedded `@earendil-works/pi-coding-agent` runner. Which model answers is decided by the routing store, not a fixed configuration value, and failover walks the candidate list when a provider refuses, is cooling down, or has a context window too small for the thread.
7. **Tools.** Tool calls arrive in the stream. The registry under `runtime/src/agents/tools/registry/` resolves the name, policy decides whether this agent in this session may call it, and the call runs; for `exec`, the agent's [permission mode](tools.md#permission-modes-and-command-approvals) decides what runs without asking the operator. Tool events broadcast to subscribed clients as they run.
8. **Persistence and broadcast.** Assistant text streams back as `chat` deltas, buffered in `runtime/src/gateway/server-chat.ts`; the finished turn, its token usage and any system entries are appended to the transcript, and `sessions.changed` tells other clients. External messaging channels only ever receive the final reply, never partials.

## Where the code lives

| Directory | What it owns |
|---|---|
| `src/gateway/` | The server: connections, method dispatch, protocol schemas, HTTP endpoints, chat streaming and broadcast. |
| `src/agents/` | The agent runtime, and the largest directory in the tree: registry and profiles, prompt assembly, the tool registry and the tools, skills, the embedded model runner, sandboxing, auth profiles and providers. |
| `src/auto-reply/` | The inbound path: command detection, the reply pipeline, the agent runner, streaming and abort. |
| `src/config/` | `1p.json`: schema, loading, validated mutation, agent and session configuration. |
| `src/canon/` | One module per fact the rest of the tree must agree on: paths, availability, config location, channel ids, environment names, permission modes. |
| `src/infra/` | Process plumbing: device identity and pairing, atomic writes, presence, archives. |
| `src/sessions/`, `src/channels/`, `src/routing/` | Session keys and context windows; channel identity and allow lists; which agent a message belongs to. |
| `src/plugins/`, `src/plugin-sdk/` | The plugin loader and registry, and the public surface plugins may import. |
| `src/flowdown/` | The flow language: compiler, ingress, triggers, builds. |
| `src/jobs/`, `src/cron/`, `src/hooks/` | Jobs and orchestration; scheduled tasks and wake events; watchers. |
| `src/memory/`, `src/knowledge/`, `src/search/`, `src/engram/`, `src/memory-spaces/` | Embeddings, indexing and sources, context search, Engram, Memory Spaces. |
| `src/vault/`, `src/secrets/`, `src/security/` | Credentials agents use without seeing them, the secret store, and audit. |
| `src/workspaces/`, `src/projects/` | Workspace files and mounts; projects and what belongs to them. |
| `src/browser/`, `src/media/`, `src/media-understanding/`, `src/image-generation/`, `src/tts/`, `src/voice/` | The managed browser, media handling, and speech in and out. |
| `src/backup/`, `src/update-gate/`, `src/daemon/`, `src/node-host/` | Export and import, the version gate and release notes, the service installer, commands on paired nodes. |
| `src/cli/`, `src/commands/` | The command line. |

## The protocol boundary

`runtime/src/gateway/protocol/` decides the wire shape and nothing outside it does. It holds the frame schemas (`connect`, `hello-ok`, request, response, event), the five error codes, and a params and result schema for every method, written with TypeBox and compiled with Ajv. Clients share these shapes by agreement rather than by generation, so a method name is a runtime contract TypeScript will not check, and renaming one means searching the whole repository, the web UI included.

## Boundaries that hold

- An extension imports only `player-one/plugin-sdk/<subpath>` and its own files, never core `src/**` and never another extension. A new need means a new SDK subpath.
- One module owns one fact. A copy that physically cannot import the owner carries a parity test that fails the build when it drifts.
- Every path to state, configuration, workspaces or skills resolves through `runtime/src/canon/paths.ts`. A home directory lookup or a literal path is a bug: layouts differ between a container and a bare-metal install.
- Code inside `runtime/` is TypeScript ESM, strictly typed, and uses American spelling to match the half million lines already there; the rest of the repository is British English.

## Related

- [Protocol and connection](protocol.md), [Auth, devices and API keys](auth.md)
- [Sessions and chat history](sessions.md), [Prompt assembly and instruction scopes](prompt-assembly.md)
- [Tools and tool policy](tools.md), [Skills mechanism](skills.md)
- [Configuration](configuration.md), [Plugin SDK and extensions](plugins-and-extensions.md), [The canon: one owner per fact](canon.md)
- [Architecture overview](../architecture/README.md), [Repository layout](../architecture/repository.md)
- [Models, providers and routing](../subsystems/models.md), [Runtime RPC methods](../reference/rpc-methods.md), [Licensing](../licensing.md)
- Customer page: [Your installation](https://docs.1p.dev/parts/your-installation/)
