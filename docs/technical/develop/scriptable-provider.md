# The scriptable provider

`player-one-test-harness` is the runtime's own model provider for tests that need a model to do something particular. It runs in this process, over loopback, with no credential and no network, and it does exactly what the test tells it to do, turn by turn.

Enable it with `PLAYER_ONE_TEST_HARNESS_PROVIDER=1` in the process or service unit environment; config `env.vars`, a skill's env and the state dir's `.env` refuse it. With the gate off the provider is absent from discovery, nothing listens, and the turn path does not know it exists, so an unselected fixture costs nothing.

## What it is

- Registered on the model registry in process by `registerTestHarnessProvider`, credentialled by provider name in `runtime/src/agents/model-auth.ts`. No config entry, no auth profile, no key to place.
- Four context sizes (`16k`, `32k`, `64k`, `128k`) on each of ten model APIs, one for every API a chat turn can reach: OpenAI Chat Completions (`chat-*`), OpenAI Responses (`responses-*`), Anthropic Messages (`anthropic-*`), OpenAI Codex Responses (`codex-*`), Google generative AI (`google-*`), Ollama (`ollama-*`), Amazon Bedrock Converse (`bedrock-*`), Azure OpenAI Responses (`azure-*`), Gemini on Vertex (`vertex-*`) and Mistral conversations (`mistral-*`), plus a tool-less and a vision model per API. The last three use other SDKs on wires the harness already answers.
- One image generation model, `avatar-image`, which returns avatars from the runtime's avatar pool as test images. See "Images" below.
- A real HTTP server on `127.0.0.1:19791` (`PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT` moves it), so the request that arrives is the request the runtime actually built.

Select it with a session model override such as `player-one-test-harness/chat-128k`. The embedded runner tags every request with the session key and run id, which is how a scenario and its recording find each other.

## Scripting a turn

Post a scenario against the session key. Each provider request consumes one ordered step, so a tool call and the turn that continues after it are two steps.

```bash
curl -fsS -X PUT http://127.0.0.1:19791/control/scenarios/agent%3Amain%3Aexample \
  -H 'content-type: application/json' \
  -d '{"steps":[
        {"type":"tool_call","name":"read","arguments":{"path":"README.md"}},
        {"type":"text","text":"done","chunks":4,"chunkDelayMs":25}
      ]}'
```

The steps:

| Step | What it does |
|---|---|
| `text` | A prose reply. `chunks: N` streams it in exactly N pieces, `chunkDelayMs` spaces them, `delayMs` holds the response before the first byte. |
| `tool_call` | One call: `name` plus any `arguments`, object or raw string. Any tool the session has. |
| `malformed_tool_call` | The same with arguments the client cannot parse. |
| `echo_new_messages` | Reply with the messages this request carries that the previous one did not. See the mid-turn pause below. |
| `refusal` | A safety stop, `refusal` or `sensitive`. |
| `fail` | An HTTP failure: a status, or one of the modes `rate-limit`, `overloaded`, `auth`, `billing`, `timeout`, `transport`, `server`. `retryAfterSeconds` adds `Retry-After` to that one response and holds nothing down, so the next attempt is served. |
| `cooldown` | A 429 with `Retry-After` that keeps the key refused until it expires. |
| `stall` | No response for `durationMs`, then the reply. A timeout, from the client's side. |
| `disconnect` | A stream that drops after `afterChunks` chunks. |
| `malformed_body` | A 200 the client cannot use: `invalid-json`, `wrong-schema` or `empty`. |
| `checkpoint` | A compaction checkpoint built from the request itself. |

When the script runs out, the harness echoes the last thing a party wrote, which is what an unscripted turn gets. The platform's own context arrives after the person's message as a user-role `[System message]` block, and the harness passes over it: the same rule decides which text a typed command such as `FAIL 503` is read from. It looks only at the newest input, the user-role items after the last item of any other role, so a turn the platform itself started still echoes the platform's block, and a command typed turns ago does not fire again.

## The mid-turn pause

A steered or team-chat message is injected at the next tool-call seam: pi drains it after the current turn's tool calls finish, immediately before the next model call. So a delivery made while a request is in flight appears in the *next* request, and the pause is two steps.

```ts
import { midTurnPauseSteps } from "../agents/test-harness/scenario.js";

midTurnPauseSteps({ durationMs: 1500 });
// [ { type: "tool_call", name: "harness_pause", delayMs: 1500 }, { type: "echo_new_messages" } ]
```

The first step holds one request open for the pause and answers with a tool call, which is the seam. The second answers the request after it with whatever arrived in the meantime, or `No new messages arrived during the pause.` when nothing did. That reply is the proof a delivery reached the model, in the model's own words, with no timing guess in the test.

## Reading what it received

Every request is recorded per session key with its raw body, parsed body, headers in the exact order Node saw them, the protocol, the scenario step it claimed, and the status and code it answered with. The last hundred per key are kept.

- In a test: `listTestHarnessRequests({ key })` and `readTestHarnessRequest({ key, id })` from `runtime/src/agents/test-harness/captures.ts`.
- On a running instance: `sessions.harnessRequests.list { key, limit }` and `sessions.harnessRequests.read { key, id }`, both `operator.admin`. They project and redact exactly as `sessions.modelCopy` does, the message array through the shared projection, the whole record through the diagnostic redaction, so a credential-shaped field is dropped and image data becomes a digest and a byte count.
- Over loopback HTTP: `GET /control/requests/<key>`, `GET /control/requests/all`, `DELETE /control/state/<key>`.

The RPCs answer `enabled: false` when the provider is not enabled in that runtime, which is a different fact from a session that made no requests.

## Images

`player-one-test-harness/avatar-image` makes images the way a real image provider does, through the image generation registry, `generateImage` and the `image_generate` tool, with no network and no cost. Each image is an avatar picked at random from `runtime/assets/avatars/pool/`, returned as it is on disk.

- It serves only when chosen: pinned with `model`, or set as the image generation model. It has no default model, so Automatic never picks it, and a failing real provider never falls through to it.
- `count` is honoured, up to 4 distinct files. Size, aspect ratio and resolution are accepted and not applied; reference-image edits are refused.
- The result says it is a test image. `image_generate` prints the notice on the line after "Generated N images with player-one-test-harness/avatar-image.", names each file `test-avatar-<pool file>`, and puts `{ testImage: true, avatars, seed? }` in `details.metadata`.
- A prompt that starts `SEED <n>` makes the pick deterministic: the same seed and count give the same files wherever the pool is the same. A test computes the expected files with `pickTestHarnessAvatars` and `seededRandom` from `runtime/src/agents/test-harness/image-generation.ts`.

The harness's chat models declare that they make no images (`capabilities.image: "unsupported"`), and `avatar-image` declares that it makes nothing else, so the Images tab under Admin > Routing & Models > Other Uses lists `avatar-image` alone for the harness rather than every harness model as "imported".

## The other fixture

`player-one-dev-fake` (`PLAYER_ONE_DEV_FAKE_PROVIDER=1`) serves its `dev-fake-*` agents, their Model Router pins, its legacy message grammar and the compaction acceptance script. It stays as it is; new protocol, timing, failure and recording behaviour belongs here, where the output cap is honoured and the recording is first-class.

## See also

- [Testing](testing.md)
- [Providers](../operate/providers.md)
- the `test-harness-provider` dev skill, for the scenario recipes a test actually writes
