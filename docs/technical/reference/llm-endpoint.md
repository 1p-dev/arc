# The LLM endpoint

This page is the reference behind [Use Easy from your own apps](../../guides/llm-endpoint.md); the capability it belongs to is [Build with it](../../can-do/build-with-it.md).

The installation publishes one OpenAI-compatible HTTP surface for external software. A call reaches a model and nothing else: the runtime resolves the model, forwards the request through the provider's own transport and returns the answer in the wire format the caller expects. Nothing in the request touches an agent, a session, a project or a workspace.

Admin > LLM Endpoints (`/admin/endpoints`) carries an early access notice, and this page carries it too: the surface works, but it is still in active development and should not yet be depended on for work that must not fail.

## Base URL and paths

Everything is mounted under one prefix, defined once in `runtime/src/gateway/protocol-proxy-endpoints.ts` and read by both the HTTP layer and the `endpoints.list` runtime method, so the two cannot drift.

| Field | Value |
|---|---|
| Base URL | `https://<installation host>/proxy/openai/v1` |
| Chat completions | `POST /proxy/openai/v1/chat/completions` |
| Responses | `POST /proxy/openai/v1/responses` |
| Model listing | `GET /proxy/openai/v1/models` |
| Descriptor label | `OpenAI-compatible` |
| Required key scope | `completions` |

The base URL is the value an OpenAI-compatible client expects in its `baseURL` or `OPENAI_BASE_URL` setting, because those clients append `/chat/completions` themselves. Callers building their own requests use the full paths. Admin > LLM Endpoints shows the base URL, the completions and models paths, the number of reachable models and copyable examples, all built from the installation's own HTTP base URL.

Any other path under the prefix answers 404. A path that matches with the wrong method answers 405 with an `Allow` header. The surface is served unless `gateway.http.endpoints.proxy.enabled` is set to `false`, which is the only switch it has.

The endpoint sends no cross-origin headers, so it is a server-to-server surface: a browser page on another origin cannot call it directly.

## Authentication

Present a scoped API key, either as `Authorization: Bearer <key>` or in an `x-api-key` header. The bearer header wins when both are sent.

The token is the literal prefix `ek_` followed by 32 random bytes in base64url, so a key is 46 characters in total and the first twelve are the display prefix shown in the UI. Only the SHA-256 digest is stored. The key must carry the `completions` scope; `history.read`, the only other scope, does not open this surface.

The installation's shared credential is refused here by construction (`allowGatewayAuth: false`), so a valid runtime token gets a 401 and only a scoped key works. Lookup fails closed: an unknown, wrong-prefix, revoked or expired token, or any storage error, is a 401.

Failed authentications are counted per client IP under a scope of their own, ten in a minute before a five minute lockout, with loopback exempt. A lockout answers 429 with `Retry-After` in seconds. A successful authentication resets the counter.

After the key is accepted, a request carrying any header beginning `x-easy-` or `x-openclaw-` is rejected with 400. Those are internal routing headers and are never accepted from outside.

Key creation and revocation are on Admin > API keys (`/admin/api-keys`), under Security, and are deliberately operator-only: no agent tool issues or revokes a key, so the assistant can take you to the page (`page.navigate`) but cannot make one for you. The lifecycle, the scopes and how the three kinds of caller differ are on [Auth, devices and API keys](../runtime/auth.md).

## The model list

`GET /proxy/openai/v1/models` needs the same key as the POST routes and returns the models this installation can actually serve through the endpoint.

```json
{
  "object": "list",
  "data": [
    { "id": "", "object": "model", "created": 0, "owned_by": "" }
  ]
}
```

`id` is the qualified model name, `owned_by` is the provider id, and `created` is always `0` here.

A model name is the provider id, a single forward slash, and the provider's own model id: `provider/model-id`, for example an id under `openai` or `google`. The provider part must match `[a-z0-9][a-z0-9._-]*`, and the model part must be non-empty and contain no whitespace. The split is on the first slash, so a model id containing slashes stays intact.

Send the name exactly as the listing gives it. Resolution is an exact match on both halves, and anything else is a 404. There is no bare-model-id fallback and no default model.

The listing is not the whole catalogue. A model appears only when the runtime discovered it, when its transport is one of the built-in provider adapters, and when the provider is authenticated with a plain API key. Providers held by subscription OAuth, by a token, by a mixed mode or by an AWS SDK credential are filtered out, as is the test harness provider. That is why the model count on Admin > LLM Endpoints can be lower than the model list elsewhere in the installation; [Models, providers and routing](../subsystems/models.md) explains where the wider catalogue comes from.

If the catalogue cannot be loaded the route answers 503 rather than an empty list, because an empty list would read as an installation that serves nothing.

## Chat completions

`POST /proxy/openai/v1/chat/completions`. The body must be a JSON object.

```json
{
  "model": "",
  "messages": [{ "role": "", "content": "", "tool_calls": [], "tool_call_id": "", "name": "" }],
  "stream": false,
  "max_completion_tokens": 0,
  "max_tokens": 0,
  "temperature": 0,
  "reasoning_effort": "",
  "tools": [{ "type": "function", "function": { "name": "", "description": "", "parameters": {} } }],
  "tool_choice": ""
}
```

| Field | Rule |
|---|---|
| `model` | Required. An exact qualified `provider/model-id` from the listing |
| `messages` | Required, non-empty. Roles `system`, `developer`, `user`, `assistant`, `tool`; any other role is a 400 |
| `stream` | Streaming only when strictly `true` |
| `max_completion_tokens` | Positive integer. Takes precedence over `max_tokens` |
| `max_tokens` | Positive integer, used when `max_completion_tokens` is absent |
| `temperature` | Any finite number, passed through unchanged |
| `reasoning_effort` | `low`, `medium` or `high`; anything else is a 400. Applied only on models whose transport has an equivalent control, and dropped silently on those that do not |
| `tools` | Function tools only. Names must match `[A-Za-z0-9_-]{1,128}` and be unique. Parameters must be an object JSON schema; an empty schema becomes `{"type":"object","properties":{}}` |
| `tool_choice` | `auto`, `none`, `required`, or `{"type":"function","name":""}` with the name nested under `function` or at the top level |

`system` and `developer` messages are concatenated into one system prompt in the order they appear, whatever their position in the array. At least one `user` or `tool` message is required. An `assistant` message may carry `content`, `tool_calls`, or both. A `tool` message needs `tool_call_id`, and its function name comes from `name` or from the matching earlier tool call.

Message content is a string or an array of parts. Text parts may be typed `text`, `input_text` or `output_text`. Image parts may be typed `image_url` or `input_image`, and are accepted only in `user` and `tool` messages. Images must be base64 data URIs or a base64 `source`; a remote image URL is a 400, as is an `input_file` part, and so is an image sent to a model that does not accept image input.

Two fields are rejected rather than ignored: `n` must be absent or `1`, and `store` must not be `true`.

Everything else in the body is ignored in silence, including `top_p`, `stop`, `seed`, `presence_penalty`, `frequency_penalty`, `logprobs`, `response_format`, `parallel_tool_calls`, `stream_options`, `metadata` and `user`. Do not read a 200 as confirmation that one of those was honoured.

Two behaviours are worth knowing before you send a forced tool choice. `tool_choice` is refused outright on one transport (`azure-openai-responses`), and on models the catalogue marks as refusing forced tool use, `required` and a named tool degrade to `auto` rather than failing the call. The tools themselves are always forwarded in full.

### Non-streaming response

```json
{
  "id": "",
  "object": "chat.completion",
  "created": 0,
  "model": "",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "",
        "tool_calls": [{ "id": "", "type": "function", "function": { "name": "", "arguments": "" } }]
      },
      "finish_reason": ""
    }
  ],
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 }
}
```

`id` is `chatcmpl_` plus a UUID. `created` is epoch seconds. `model` echoes the name you sent, which is the resolved model because resolution is an exact match. There is always exactly one choice. `content` is `null` when the reply is tool calls alone, and `tool_calls` is absent when there are none. `finish_reason` is `stop`, `length` or `tool_calls`.

`prompt_tokens` is input plus cache reads plus cache writes, so a cached prompt is counted at full size in this figure; the call log keeps the four counts separately.

### Streaming response

With `stream: true` the reply is `text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, one `data:` line per chunk and no named events. Every chunk is a `chat.completion.chunk` carrying the same `id`, `created` and `model`.

1. An opening chunk with `delta: { "role": "assistant" }`.
2. A chunk per text delta, with `delta: { "content": "" }`.
3. A chunk per completed tool call, with the whole call in `delta.tool_calls`. Arguments are not streamed in fragments: the call appears once, complete, with an `index` counting from zero.
4. A chunk with an empty `delta` and the `finish_reason`.
5. A final chunk with an empty `choices` array and the `usage` object.
6. `data: [DONE]`.

Usage is always sent in the final chunk. There is no `stream_options.include_usage` to set, and setting it changes nothing.

## Responses

`POST /proxy/openai/v1/responses`. The same model resolution, the same limits and the same key.

```json
{
  "model": "",
  "input": [{ "type": "", "role": "", "content": [], "name": "", "arguments": "", "call_id": "", "output": "" }],
  "instructions": "",
  "stream": false,
  "max_output_tokens": 0,
  "temperature": 0,
  "reasoning": { "effort": "" },
  "tools": [],
  "tool_choice": ""
}
```

`input` is a string or an array of items. Item types accepted are `message` (or any item carrying a `role` of `system`, `developer`, `user` or `assistant`), `function_call` and `function_call_output`. `instructions` joins the system prompt ahead of any system or developer items. Images are accepted only on `user` items, under the same rules as chat completions.

Three fields are rejected: `store` must not be `true`, `previous_response_id` is refused with the instruction to send the full input history, and `max_tool_calls` is refused. Two item types are refused as well: `item_reference` and stored `reasoning` items. The endpoint holds no state between calls, so there is nothing for any of them to refer to.

### Non-streaming response

```json
{
  "id": "",
  "object": "response",
  "created_at": 0,
  "status": "",
  "model": "",
  "output": [
    { "type": "message", "id": "", "role": "assistant", "status": "", "content": [{ "type": "output_text", "text": "", "annotations": [] }] },
    { "type": "function_call", "id": "", "call_id": "", "name": "", "arguments": "", "status": "completed" }
  ],
  "usage": { "input_tokens": 0, "output_tokens": 0, "total_tokens": 0 },
  "incomplete_details": { "reason": "max_output_tokens" }
}
```

`id` is `resp_` plus a UUID, message ids are `msg_` and function call ids are `fc_`. `status` is `completed`, or `incomplete` when the model stopped on length, in which case `incomplete_details` is present and the message item is marked `incomplete` too. A message item is emitted whenever there is text, and also when there is neither text nor tool calls, so the output array is never empty. `input_tokens` follows the same rollup as `prompt_tokens` above.

### Streaming response

Streaming here uses named SSE events: an `event:` line with the type and a `data:` line with the payload, and every payload carries an incrementing `sequence_number` starting at one.

`response.created` and `response.in_progress` open the stream with a skeleton response. Text produces `response.output_item.added`, `response.content_part.added`, a run of `response.output_text.delta`, then `response.output_text.done`, `response.content_part.done` and `response.output_item.done`. Each tool call produces `response.output_item.added`, `response.function_call_arguments.delta` carrying the whole argument string at once, `response.function_call_arguments.done` and `response.output_item.done`. The stream closes with `response.completed`, or `response.incomplete` when the model stopped on length, carrying the same response resource as the non-streaming reply, and then `data: [DONE]`.

## Errors

Errors are OpenAI-shaped throughout, whichever layer produced them.

```json
{ "error": { "message": "", "type": "" } }
```

| Status | `type` | Raised by |
|---|---|---|
| 400 | `invalid_request_error` | Body not a JSON object, a model that is not an exact qualified id, an unsupported role, content part or item type, a remote image URL, a file input, a malformed tool or tool choice, `n` other than 1, `store: true`, `previous_response_id`, `max_tool_calls`, or an `x-easy-` or `x-openclaw-` header |
| 401 | `invalid_request_error` | No key, an unknown, expired or revoked key, a key without the `completions` scope, or the installation's shared credential |
| 404 | `not_found_error` | An unknown path under the prefix, or a model the endpoint cannot serve |
| 405 | `invalid_request_error` | Wrong method for the path. `Allow` names the right one |
| 408 | `invalid_request_error` | The request body did not finish arriving inside the body timeout |
| 413 | `invalid_request_error` | Body over the size cap, an image over the per-image cap, too many images, or total image bytes over the cap |
| 429 | `rate_limit_error` | Too many failed authentications, with `Retry-After`; or the upstream provider rate limited the call, with no `Retry-After` |
| 499 | `invalid_request_error` | The caller went away before the call started. Nothing reads this reply |
| 502 | `api_error` | Upstream inference failed for any other reason |
| 503 | `overloaded_error` | Upstream unavailable, including an upstream 529, or the model catalogue could not be loaded |

Upstream status is mapped rather than passed through: 429, 502, 503 and 504 keep their value, 529 becomes 503, and anything else becomes 502. The message is deliberately generic (`Upstream inference failed.`, `Upstream provider is unavailable.`, `Upstream provider rate limited the request.`), so provider detail does not leak to the caller. It is in the runtime log instead.

A failure after the stream has started cannot change the status code, so it is delivered inside the stream. Chat completions write one `data:` chunk holding an `error` object of the same shape, then `data: [DONE]`. Responses write a `response.failed` event whose response carries `status: "failed"` and `error: { "code": "upstream_error", "message": "" }`, then `data: [DONE]`.

## Limits

| Limit | Value | Set by |
|---|---|---|
| Request body | 20 MB | `gateway.http.endpoints.proxy.maxBodyBytes` |
| Body read timeout | 30 seconds | The shared HTTP body reader |
| Upstream call timeout | 120 seconds | Fixed in the endpoint |
| Upstream retries | None | Fixed in the endpoint |
| Images per request | 8 | Fixed in the endpoint |
| Bytes per image | 10 MB | Fixed in the endpoint |
| Total image bytes per request | 20 MB | Fixed in the endpoint |
| Image types | `image/jpeg`, `image/png`, `image/gif`, `image/webp`, `image/heic`, `image/heif` | Fixed in the endpoint |
| Function tool name | 1 to 128 characters of `A-Za-z0-9_-` | Fixed in the endpoint |
| Choices per request | 1 | Fixed in the endpoint |
| Failed authentications | 10 per minute per client IP, then a 5 minute lockout | Runtime auth rate limiter |

The image caps are counted across the whole request, not per message. The 120 second timeout also aborts the upstream call when the caller disconnects, so an abandoned request does not keep spending.

There is no throughput rate limit, no per-key quota, no per-key model allowlist and no IP allowlist. A key that authenticates may call any model the listing shows, as often as the provider will answer. Budget the exposure through key expiry, one key per application, and the call log.

## What a call cannot do

The endpoint is raw inference behind an authentication boundary. Every one of these is absent by construction, not by configuration:

- No agent. No agent identity, no system prompt of Easy's, no instruction scopes.
- No session or transcript. Nothing is created, nothing is resumed, nothing appears in chat history.
- No memory, no Memory Spaces, no search.
- No tools of Easy's own, and no server-side tool loop. Function tools you send are forwarded to the model and their calls come back to you to run.
- No project, no workspace, no sandbox, no file access.
- No state between calls. Send the full history every time.
- No provider credentials of yours. The installation's own provider credentials are used and never returned.

A key with the `completions` scope can call the two POST routes and read the model listing. It opens nothing else on the installation, and in particular it cannot open a runtime connection.

## The call log

Every call through the endpoint writes one row to the usage store, whatever its outcome, and Admin > Usage > API calls (`/admin/usage/calls`) reads it back newest first, filtered by key, model or outcome.

| Recorded | Detail |
|---|---|
| Timestamp, model, duration | Duration is measured from the start of handling to the reply |
| Source and subject | `proxy-call`, against the id of the key that authorised it |
| Outcome | `ok`, `error` or `aborted` |
| Streaming | Whether the caller asked for a stream |
| Tokens | Input, output, cache read and cache write, kept separately |
| Cost | In USD, as the model's pricing gives it |
| Prompt size | Total characters of prompt text and the number of messages that carried text |
| Prompt fingerprint | The first 16 hex characters of a SHA-256 over the prompt, so identical prompts group |
| Prompt excerpt | Up to 140 characters of the last user message, whitespace collapsed |

No completion content is ever recorded, and neither is the full prompt. This is an accounting table with enough of the request to recognise it.

The excerpt is on by default and can be turned off per key by an operator, through `apikeys.setPreview`. Turning it off stops new excerpts and leaves the counts, the cost and the fingerprint untouched; rows already written age out with the retention window.

Retention has two levels. Per-call rows are pruned on a rolling 30 day window, with a one million row ceiling as a backstop that drops the oldest first. Daily rollups are never pruned, so the spend totals on Admin > Usage and the per-key figure on Admin > API keys stay readable long after the individual calls have gone.

Only calls with outcome `ok` contribute to spend. Failed and aborted calls are written as events, so a key that is failing can be seen, but they never inflate a total.

Two counters differ on purpose. The key's own request count increments on every authenticated request, model listings and calls that later fail included, so it runs above the number of billed calls in the log. Accounting is best-effort throughout: a metering fault degrades the numbers and never the inference request.

## The other OpenAI-compatible surface

The runtime also serves `POST /v1/chat/completions`, `POST /v1/responses` and `GET /v1/models`. That is a different surface with a different purpose, and it is not the one to integrate against.

| | `/proxy/openai/v1` | `/v1` |
|---|---|---|
| Default | Served unless switched off | Off unless switched on |
| Config | `gateway.http.endpoints.proxy` | `gateway.http.endpoints.chatCompletions`, `gateway.http.endpoints.responses` |
| Authentication | A scoped `ek_` key only | The installation's shared credential |
| What it addresses | A raw model | An agent, through the agent stack, or a model override on one |
| Model field | A qualified `provider/model-id` | The same, or `easy:<agent id>` to address an agent and let routing choose (`openclaw:<agent id>` stays accepted) |

Admin > LLM Endpoints advertises the proxy paths alone, and the customer guide points at the base URL of the proxy. Treat `/v1` as an internal route.

## Related

- [Auth, devices and API keys](../runtime/auth.md)
- [Models, providers and routing](../subsystems/models.md)
- [Configuration](../runtime/configuration.md)
- [Configuration keys](configuration.md)
- [Protocol and connection](../runtime/protocol.md)
- [Runtime RPC methods](rpc-methods.md)
- [Anatomy of a tenant installation](../architecture/tenant-instance.md)
- Customer pages: [Use Easy from your own apps](../../guides/llm-endpoint.md) and [Build with it](../../can-do/build-with-it.md)
