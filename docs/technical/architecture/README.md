# Architecture overview

This page explains what is inside the product described in [What Player One is](https://docs.1p.dev/start/what-is-player-one/).

A Player One installation is a handful of processes running on the customer's own machine or cluster. One of them, the runtime, does nearly all of the work. The others exist because they need a different language, a different security boundary or a different release cycle.

The runtime is our own source and tracks no upstream; the MIT licence notice for the code it was derived from travels with the code and with every published image, as [Licensing](../licensing.md) records.

## The components

| Component | Where it lives | What it is responsible for |
|---|---|---|
| Runtime | `runtime/` | One Node process. Agents and sessions, prompt assembly, skills, tools, model routing, channels, jobs, flows, scheduling, projects and workspaces, sign-in and device pairing, and the HTTP and WebSocket surfaces everything else connects to. |
| Web UI | `ui/` | A React and TypeScript single-page app built with Vite. Served as a static bundle by nginx, with no server of its own; it talks to the runtime directly. |
| Bundled extensions | `runtime/extensions/` | One directory per chat channel or model provider, compiled into the runtime image and switched on or off per installation from configuration. |
| Flowdown library | `flowdown/` | The flow linter, the runtime entry schema, and the CLI and SDK that compiled flow artefacts call while they run. |
| Vault broker | `services/vault/` | A Go binary, `player-one-vault`, that runs as its own system user and mediates access to stored secrets. |
| Search indexer | `services/search-indexer/` | A service with an embedded SQLite database and an FTS5 index over sessions, jobs, tasks, agents, skills and workspace file names. |
| Voice bot | `services/voice-bot/` | A Python service that runs real-time voice calls. |
| Document CLI | `services/player-one-docs/` | The PDF and PowerPoint command line behind the document skills, installed in the runtime image at `/opt/player-one-docs`. |
| OAuth relay | `services/relay/` | A Cloudflare Worker that completes the OAuth handshake for workspace sync. Deployed separately from the images. |
| Sandbox images | `runtime/Dockerfile.sandbox`, `runtime/Dockerfile.sandbox-common`, `runtime/Dockerfile.sandbox-browser` | The Debian images agents run commands in: a minimal base, a toolchain layer on top of it, and a browser image carrying Chromium, openbox and noVNC. |

Two more pieces come from outside the repository: Fold, the memory store that gives agents proto-holographic recall over workspaces and memory, and Qdrant, the vector store behind it. Both are ordinary services the runtime reaches over HTTP.

## How the pieces ship

The repository builds two images from the same source tree: the root `Dockerfile` builds the runtime image, and `Dockerfile.ui` builds the UI image. The runtime image carries the compiled runtime and its extensions, the bundled content under `/app/assets` (skills, templates, flow backbones, release notes), the document CLI, the `player-one-vault` binary and the `claw` coding CLI. The search indexer and the voice bot build their own images from `services/`, each with its own CI workflow.

Every installation receives the runtime and the UI from the same commit, and they deploy as one unit. Nothing negotiates a version with anything else, and a mixed-version installation is a broken deploy to fix rather than a state the code supports.

A reverse proxy sits in front and routes by path. The UI is the catch-all; the runtime claims the WebSocket path, `/v1`, the sign-in API, the health probe and the asset prefixes below. `ops/deploy/docker-compose.yml` shows that routing for a single-host deployment.

The orchestration that used to live in a separate plugin under `plugin/` now compiles into the runtime. What remains in that directory is the container pre-flight script the image runs before the runtime starts.

## A request, end to end

1. The browser loads the single-page app. The proxy sends anything not claimed by another route to the UI container, which serves the static bundle.
2. The person signs in. `POST /api/auth/login` reaches the runtime, which replies with an opaque session token, a per-device bootstrap token and the WebSocket URL the browser should use.
3. The browser opens one WebSocket to the runtime. The runtime sends a `connect.challenge` event, the browser signs it with a device key it generated and keeps locally, and it sends a `connect` request carrying that signature.
4. The runtime answers `hello-ok` with the protocol version, server information, the methods and events this connection may use, a state snapshot and the connection policy. An unpaired device is refused with `PAIRING_REQUIRED` and waits for approval on Admin > Devices (`/admin/devices`).
5. Every later call is one JSON frame, `{ type: "req", id, method, params }`, answered by one `{ type: "res", id, ok, payload }`. Anything the runtime pushes, such as streamed assistant text, job progress or state changes, arrives as `{ type: "event", event, payload }`. The frame types are in `ui/src/gateway/types.ts` and the methods are registered under `runtime/src/gateway/server-methods/`.
6. A chat turn assembles instructions, skills and memory into a prompt, calls the configured model provider over HTTPS, and streams the reply back as events.
7. Tool calls run in one of three places: in the runtime process, inside a sandbox container that the runtime creates and drives through Docker, or under the vault broker when the command needs a secret. The broker speaks a binary protocol over a Unix socket at `/run/player-one-vault/control.sock`, which is how a command can use a credential the runtime authorises but never puts in a model's context.
8. Images, attachments, workspace files, agent avatars and branding assets are fetched over ordinary HTTP from the runtime under `/__files__`, `/__jobs__`, `/__avatars__` and `/__branding__`, registered in `runtime/src/gateway/player-one-http/routes.ts`.
9. When the turn ends, the runtime writes the transcript under the state directory and tells the search indexer which scopes changed, so the next search sees them.

Three conversations do not start in the browser:

- **Voice.** The runtime opens one outbound WebSocket to the voice bot and holds it (`runtime/src/voice/tunnel.ts`). The voice bot drives a call over that socket and proxies its model requests back to the runtime's own OpenAI-compatible endpoint, so a call reaches the same agent, memory and tools as a chat.
- **External apps.** `POST /v1/chat/completions`, `POST /v1/responses` and `GET /v1/models` expose agents as an OpenAI-compatible endpoint, authenticated with the installation's own gateway token (a telephony provider presents its line key on `/v1/chat/completions` instead). What an app sends reaches the chat and the agent as the app's words, never as the operator typing, except in a chat where the operator's own voice call is live, whose words the voice bot carries through this endpoint (`runtime/src/gateway/http-api-provenance.ts`). An app may name itself with the `X-Title` header, else the body's `user`, else its `User-Agent` product; the name is cleaned (printable only, 40 characters), shown as "An app via the API (<name>)" and quoted in the model's tag as the app's own word, and it grants nothing. An app's text is never a command: no inline directive such as `/model`, and none of the agent library's `/skill:` or prompt-template expansion (`inputProvenanceAllowsCommands` in `runtime/src/sessions/input-provenance.ts`); the operator's voice call keeps its own. Raw model access with keys created on Admin > API keys (`/admin/api-keys`), listed call by call on Usage > API calls (`/admin/usage/calls`), is the separate LLM endpoint at `/proxy/openai/v1`.
- **Channels.** The messaging and email extensions connect outward to their own providers and deliver inbound messages into the same session machinery the web UI uses.

## Where state lives

Player One keeps two roots, and they coincide only on a single-host install.

**The state directory** holds mutable runtime state: the live configuration file (`1p.json` on a fresh install), per-agent registration, sessions and transcripts under `agents/`, and the databases.

**The config home** holds the trees a person expects to find in a home directory: workspaces, custom and synced skills, agent templates and the credential store. On a fresh install it is `~/.1p`.

Code never derives either path by hand. `runtime/src/canon/paths.ts` is the single resolver, because the two roots diverge in a clustered deployment and a path that works on one layout proves nothing about another.

## Configuring it

Setup is agent-first. You ask the assistant to connect a provider, add a channel, store a credential or schedule a piece of work, and it does it; the Admin pages are where the result is seen and adjusted afterwards. Model accounts sit on Admin > Providers (`/admin/providers`), stored secrets on Admin > Vault (`/admin/vault`), search indexing on Admin > Fold (`/admin/fold`) and Admin > Chat Index (`/admin/search`), and connection details and component versions on Admin > Runtime (`/admin/gateway`). Whichever route a change takes, it lands in the same configuration file the runtime reads.

## Related

- [Repository layout](repository.md)
- [Anatomy of an installation](tenant-instance.md)
- [Runtime overview](../runtime/README.md)
- [Protocol and connection](../runtime/protocol.md)
- [Configuration](../runtime/configuration.md)
- [Sandboxed agents](../subsystems/sandbox.md)
- [Vault](../subsystems/vault.md)
- [Voice](../subsystems/voice.md)
- [Fold, full-text search and context search](../memory/search.md)
- [Services](../services/README.md)
- [Web UI architecture](../ui/README.md)
- [Self-hosting](../operate/self-hosting.md)
- [What Player One is](https://docs.1p.dev/start/what-is-player-one/)
