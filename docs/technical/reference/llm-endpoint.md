# The LLM endpoint

This page is the reference behind [Use Player One from your own apps](https://docs.1p.dev/guides/llm-endpoint/); the capability it belongs to is [Build with it](https://docs.1p.dev/can-do/build-with-it/).

The installation publishes three HTTP surfaces for external software: one that speaks the OpenAI wire and two that speak the Anthropic Messages wire. A call reaches a model and nothing else: the runtime resolves the model, forwards the request through the provider's own transport and returns the answer in the wire format the caller expects. Nothing in the request touches an agent, a session, a project or a workspace.

Admin > Harnesses > LLM Endpoints (`/admin/harnesses?tab=endpoints`) carries an early access notice, and this page carries it too: the surface works, but it is still in active development and should not yet be depended on for work that must not fail.

## Base URLs and paths

Every surface is mounted under its own prefix, defined once in `runtime/src/gateway/protocol-proxy-endpoints.ts` and read by both the HTTP layer and the `endpoints.list` runtime method, so the two cannot drift. A descriptor carries two facts that decide everything else: `wire`, the protocol the caller speaks, and `translate`, whether families other than that wire's own are accepted.

| Descriptor | Base URL | Wire | Models |
|---|---|---|---|
| `OpenAI-compatible` | `https://<host>/proxy/openai/v1` | OpenAI | Every family, translated; Responses calls to an OpenAI account forwarded |
| `Anthropic-compatible (Claude models)` | `https://<host>/proxy/anthropic` | Anthropic | Anthropic only, forwarded |
| `Anthropic-compatible (any model)` | `https://<host>/proxy/anthropic-any` | Anthropic | Every family, translated |

| Route | Path |
|---|---|
| Chat completions | `POST /proxy/openai/v1/chat/completions` |
| Responses | `POST /proxy/openai/v1/responses` |
| Messages | `POST /proxy/anthropic/v1/messages`, `POST /proxy/anthropic-any/v1/messages` |
| Token counting | `POST /proxy/anthropic/v1/messages/count_tokens` |
| Model listing | `GET /proxy/openai/v1/models`, `GET /proxy/anthropic/v1/models`, `GET /proxy/anthropic-any/v1/models` |

All three take the `completions` key scope.

The base URL is the value a client expects in its `baseURL` setting. It carries `/v1` on the OpenAI surface, because those clients append `/chat/completions` themselves, and stops short of it on the Anthropic surfaces, because a client reading `ANTHROPIC_BASE_URL` appends `/v1/messages`. Callers building their own requests use the full paths. Admin > Harnesses > LLM Endpoints shows each base URL, its main route, the number of reachable models and copyable examples, all built from the installation's own HTTP base URL.

A path is matched against the prefix plus a slash, so `/proxy/anthropic-any/...` never reaches the strict endpoint. Any other path under a prefix answers 404, in the caller's own protocol. A path that matches with the wrong method answers 405 with an `Allow` header. Every surface is served unless `gateway.http.endpoints.proxy.enabled` is set to `false`, which is the only switch they have.

### A routing profile in the address

A harness session Arc starts calls its surface with its routing profile in the address, between the base path and the route: `/proxy/anthropic-any/p/<profile>/v1/messages`, `/proxy/openai/v1/p/<profile>/responses` ([coding harness](../subsystems/coding-harness.md#permissions-isolation-and-models), "Routing profiles"). The name never decides what the caller reaches: the session's key is bound to its profile at the session's start, and only that key may call an address naming it. Any other key, a key bound to another profile and a name that exists nowhere are answered 403 (`This key is not bound to the routing profile "<name>".`) before any handler runs. The segment is read raw, after the URL parser has resolved dot segments and before any decoding, against the profile id's own form (`^[a-z0-9][a-z0-9-]{0,47}$`): anything else, a percent-encoded dash or slash included, is an unknown path, 404 (`runtime/src/gateway/protocol-proxy-profile-path.ts`). An address with no profile behaves as it always did, for every key. For a key bound to a profile, the endpoint serves the models of the profile's providers only: a model of another provider it names is served as its session's own model, logged `evt=harness-model-mapped`, on the translating routes, and refused 403 on the strict one, which forwards the body as it came (`runtime/src/gateway/harness-pool/session-serving.ts`).

The endpoint sends no cross-origin headers, so it is a server-to-server surface: a browser page on another origin cannot call it directly.

## Authentication

Present a scoped API key, either as `Authorization: Bearer <key>` or in an `x-api-key` header (on the Gemini surface, `x-goog-api-key` in its place). The bearer header wins when both are sent.

The token is the literal prefix `ek_` followed by 32 random bytes in base64url, so a key is 46 characters in total and the first twelve are the display prefix shown in the UI. Only the SHA-256 digest is stored. The key must carry the `completions` scope; `history.read`, the only other scope, does not open this surface.

The installation's shared credential is refused here by construction (`allowGatewayAuth: false`), so a valid runtime token gets a 401 and only a scoped key works. Lookup fails closed: an unknown, wrong-prefix, revoked or expired token, or any storage error, is a 401.

Rate limiting for failed authentications on this endpoint is off by default and applies when `gateway.auth.rateLimit` is configured, counting attempts per client IP under a scope of their own (defaulting to ten in a minute before a five-minute lockout, with loopback exempt). When active, a lockout answers 429 with `Retry-After` in seconds and a successful authentication resets the counter.

After the key is accepted, a request carrying any header beginning `x-player-one-` is rejected with 400. Those are internal routing headers and are never accepted from outside.

Key creation and revocation are on Admin > API keys (`/admin/api-keys`), under Security, and are deliberately operator-only: no agent tool issues or revokes an ordinary key, so the assistant can take you to the page (`page.navigate`) but cannot make one for you. The lifecycle, the scopes and how the three kinds of caller differ are on [Auth, devices and API keys](../runtime/auth.md).

The one key Arc makes itself is a harness session's seat key: a coding harness Arc runs gets a `completions` key of its own for its session, made by the gateway, which authenticates exactly as above, lasts the session and is not listed on that page. No agent can have a key made: the machine seat keys an older build let agents make for a seat on a machine are gone, and one still stored is refused. [Auth, devices and API keys](../runtime/auth.md#seat-keys) has the rules.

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

Send the name exactly as the listing gives it. Resolution is an exact match on both halves, and anything else is a 404. There is no bare-model-id fallback and no default model, with one exception: on the Responses and chat-completions routes, a request made with a harness session's own key (a coding harness the gateway runs here, [Coding harness](../subsystems/coding-harness.md#permissions-isolation-and-models)) may name its model by the harness's bare name, `gpt-6-luna`, and the endpoint reads it in the first provider of that harness's pool, so Codex, which keeps the names of the models it bundles, needs no qualified id (`runtime/src/gateway/harness-pool/model-id.ts`); and a model such a key names that the endpoint does not serve, on the provider its session's model comes from, is served as the session's model rather than refused (`runtime/src/gateway/harness-pool/request-model.ts`, logged `evt=harness-model-mapped`).

The listing is not the whole catalogue. A model appears only when the runtime discovered it, when its transport is one of the built-in provider adapters, and when the installation holds a credential that can actually be carried to that provider. For most providers that means a plain API key. Two kinds of account are the exception, because their adapters can send a sign-in. Anthropic models are served by any connected Anthropic account: an API key, a Claude subscription or a setup token. The ChatGPT subscription's own models, named `openai-codex/<model-id>`, are served by a connected ChatGPT sign-in, so a client such as the Codex CLI can use the installation's ChatGPT plan without a sign-in of its own, within the request rules of the route it calls. That sign-in is carried only to the ChatGPT backend the installation registers for it, never to the per-token OpenAI API, another provider or another host. A row is recognised as that connection by the origin its base URL names. The check refuses a base URL with user information, a backslash or any non-ASCII character, because a URL parser reads those as a host the string does not show, and it refuses a trailing dot, another port, plain `http` and a different host. It accepts any other spelling that resolves to the same origin, such as an upper-case host, `:443`, an empty port or a percent-encoded host, because the request goes to the same host either way. The path of the URL is not compared. Which rows are that connection is the provider's own say, not the gateway's: the endpoint asks the row's provider plugin through its `carriesSignIn` hook (`runtime/src/plugins/types.ts`; the OpenAI plugin's is `runtime/extensions/openai/chatgpt-sign-in.ts`), for rows on the Codex wire only, and with the OpenAI plugin turned off those rows take an API key. Whatever the account, a sign-in is carried only to an address of its provider's own service, over one of the provider's own APIs: a row the config or the provider's connection moved to another host or API is not served on a sign-in, and is served on an API key, which follows the configured address (`signInDestinationRefusal`, `runtime/src/agents/providers/sign-in-destination.ts`, the check an agent's turn makes too). An AWS SDK credential carries no forwardable secret and is filtered out, as are the inert credential markers and the test harness provider. That is why the model count on Admin > Harnesses > LLM Endpoints can be lower than the model list elsewhere in the installation; [Models, providers and routing](../subsystems/models.md) explains where the wider catalogue comes from.

On this surface, and on `/proxy/anthropic-any`, the account that serves a call is picked by the runtime's own account order: the order the operator configured, a cooled account behind a healthy one, and an expired subscription token refreshed on the way through. On the translating routes a call is not moved to a sibling account when the upstream refuses it (the forwarded Responses route, below, walks the accounts), and it never falls back to another model: it fails with the generic error described under Errors. A call served by a plan account, a Claude or ChatGPT subscription among them, is recorded at no cost in the call log. A sign-in that cannot be turned into a credential, for example a refresh the provider refused, leaves its models out of the listing and answers 404 for them; the runtime log says so at info under `evt=llm-endpoint-signin-unusable`, with the provider and the kind of failure and never the token or the account. That line is written once per provider and failure in ten minutes, not once per request.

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
| `tools` | Function tools, and `custom` tools (below). Names must match `[A-Za-z0-9_-]{1,128}` and be unique. Parameters must be an object JSON schema; an empty schema becomes `{"type":"object","properties":{}}` |
| `tool_choice` | `auto`, `none`, `required`, or `{"type":"function","name":""}` with the name nested under `function` or at the top level. `{"type":"custom"}` names a custom tool the same way, nested under `custom` |

`system` and `developer` messages are concatenated into one system prompt in the order they appear, whatever their position in the array. At least one `user` or `tool` message is required. An `assistant` message may carry `content`, `tool_calls`, or both. A `tool` message needs `tool_call_id`, and its function name comes from `name` or from the matching earlier tool call.

A `custom` tool, which takes free text instead of JSON arguments, works with every model. GitHub Copilot CLI sends its `apply_patch` that way to GPT models. The model is given it as a function with one text field, `input`, and its call comes back as the custom call the client declared: `{"id":"","type":"custom","custom":{"name":"","input":""}}`, streamed or not. A replayed custom call in an `assistant` message is read the same way. A `grammar` format is told to the model in the tool's description and is not enforced, so the client's tool must check the text itself.

Message content is a string or an array of parts. Text parts may be typed `text`, `input_text` or `output_text`. Image parts may be typed `image_url` or `input_image`, and are accepted only in `user` and `tool` messages. Images must be base64 data URIs or a base64 `source`; a remote image URL is a 400, as is an `input_file` part, and so is an image sent to a model that does not accept image input.

Two fields are rejected rather than ignored: `n` must be absent or `1`, and `store` must not be `true`.

Everything else in the body is ignored in silence, including `top_p`, `stop`, `seed`, `presence_penalty`, `frequency_penalty`, `logprobs`, `response_format`, `parallel_tool_calls`, `stream_options`, `metadata` and `user`. Do not read a 200 as confirmation that one of those was honoured. The exception is `prompt_cache_key`, which is passed on to steer the provider's prompt cache under the rule given for Responses below.

Two behaviours are worth knowing before you send a forced tool choice. `tool_choice` is refused outright on one transport (`azure-openai-responses`), and on models the catalogue marks as refusing forced tool use, `required` and a named tool degrade to `auto` rather than failing the call. With `required` every tool is forwarded; with a named tool the tools are narrowed to that one since v0.3.273, so the `auto` sent in its place can only call it or answer.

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

### An OpenAI account's models: forwarded untouched

A Responses call to a model served by an OpenAI account is not translated. The two connections are the OpenAI API (`openai/<model>`, an API key) and the ChatGPT subscription (`openai-codex/<model>`, a sign-in). Which providers are forwarded is the provider's own say, not the gateway's: a provider plugin gives the endpoint a `responsesForward` hook (`runtime/src/plugins/types.ts`; the OpenAI plugin's is `runtime/extensions/openai/responses-forward.ts`) naming its rows, its upstream URL, the fields and headers its upstream requires, the client headers it takes, the reply headers a caller may see and what an error quotes of the operator. The gateway keeps the route's own rules below. The request body goes upstream as the caller wrote it, and the reply comes back as the bytes the upstream sent: status, errors, event stream, and the `retry-after`, `x-ratelimit-*`, `x-codex-*` usage-window, `x-reasoning-included` and `x-models-etag` headers with them. The operator's credit balance (`x-codex-credits-*`) and organisation are not relayed: Codex paces itself by the usage windows, and a key holder has no use for the balance. So a client that depends on OpenAI's full Responses feature set, Codex CLI above all, gets it: its own tool types (`custom` for the patch tool, `namespace`, `tool_search`, `local_shell`, the hosted tools and whatever it sends in the next release), whether in `tools` or, for a model description that asks for it, as an `additional_tools` input item, the call and output items they produce, and the `reasoning` items with their encrypted content, which come back to the next turn. This route keeps no list of them, in the way the strict Anthropic route keeps none, so a new tool type needs no change here. An error is the upstream's own, so a ChatGPT plan's usage limit reaches Codex as the 429 `usage_limit_reached` it reads, with its reset time, and not as the generic 502 of the translating routes.

Which account serves a forwarded call is the same walk the strict Anthropic surface uses (`gateway/protocol-proxy-account-walk.ts`, driven by `protocol-proxy-account-attempts.ts`): the runtime's account order, and the next account when one cannot serve, for the same model only. A sign-in is handed out only on a row that may carry one. A session keeps the account that served it: a coding harness's key through its pool (below, under the strict surface), any other key through the session pin. A later turn, which sends back reasoning only its account can read, rides a passing rate limit out on that account; a limit that rests the account moves it. A refusal is classified before a byte is relayed, and so is a stream that fails before its first output: when the provider reads that failure as a limit (the OpenAI plugin's `readAccountLimit`, `extensions/openai/account-limit.ts`, reads the ChatGPT backend's `usage_limit_reached` and its `resets_at`), the account rests and the call moves on; any other early failure is relayed as it came. When a harness's pool has no account until one returns, the answer is `429` with `Retry-After` at the earliest reset, worded as the provider's hook says (`limitAnswer`; OpenAI's is `usage_limit_reached` with `resets_at`), never a 502. Codex CLI 0.169.0 ends its turn at once on that answer ("You've hit your usage limit. Try again at ..."), where a `rate_limit_error` with a long `Retry-After` is retried after the full wait, five times.

What the endpoint still owns, and changes in the body: `model` becomes the id the upstream knows; `prompt_cache_key` is scoped to the calling key as below, or left out when it is not a plain identifier; and on the ChatGPT backend `store: false`, `stream: true` and `instructions` are set when the client left them out, because the backend refuses a call without them. The credential, the ChatGPT account id and the organisation come from the installation's account, never from the caller: the caller's own `authorization`, `openai-organization` and `openai-project` headers are not sent. Its client identity is: `user-agent`, `originator`, `version`, `openai-beta` and the `x-codex-*`, `x-openai-*` and `x-oai-*` headers go with the request. An upstream redirect is never followed, so the credential goes to the one URL the row names. A call is recorded in the call log from the usage the stream reports. The ChatGPT backend streams its reply with no content type: a reply whose upstream names none is read as the stream the call asked for (or as one JSON document when it asked for none), and reaches the caller as `text/event-stream`.

Two requests are translated as before even to these models. A request to a ChatGPT row that does not set `stream: true`, because that backend answers a streaming call only; and every call to a provider that is not one of these two connections, including others on the same wire. Both take function tools and messages only, and refuse anything else with a 400 that names the type and says where it is carried, rather than leaving it out. Everything below this paragraph describes that translating route.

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

`input` is a string or an array of items. Item types accepted are `message` (or any item carrying a `role` of `system`, `developer`, `user` or `assistant`), `function_call`, `function_call_output` and `reasoning`. `instructions` joins the system prompt ahead of any system or developer items. Images are accepted only on `user` items and in a function call's output, under the same rules as chat completions. A `function_call_output` carries its `output` as text, which may be empty, or as a content array of `input_text` and `input_image` parts, which is how Codex CLI returns an image from a tool. The text of a tool's output is carried as sent in either form: an empty part stays empty and whitespace is kept. The same holds for the content of a Chat Completions `tool` message.

Three fields are rejected: `store` must not be `true`, `previous_response_id` is refused with the instruction to send the full input history, and `max_tool_calls` is refused. `item_reference` items are refused as well: the endpoint holds no state between calls, so there is nothing for one to refer to. On the translating route `tools` takes function tools only, apart from the hosted tools below; a `custom`, `namespace`, `tool_search`, `local_shell` or other tool kind is a 400 that names it, and so is any other item type. Those are the forms the forwarded route above carries.

A few things clients send in every request are accepted and left out, because the engine behind this endpoint has no equivalent, and the ones that change what the caller asked for are named in an `x-player-one-proxy-unsupported` response header, a comma-separated sorted list, as on the Anthropic surfaces:

| Name | What was left out |
|---|---|
| `web-search` | A `web_search` or `web_search_preview` entry in `tools`. Hosted tools run on the provider's servers, which the translating route cannot do. To an OpenAI account's model, the forwarded route above carries them to the provider instead |
| `image-generation` | An `image_generation` entry in `tools`, for the same reason |
| `reasoning-items` | A `reasoning` item replayed in `input`. It is opaque provider state and the endpoint holds none |
| `text-format` | A `text.format` structured-output request, such as the JSON schema Codex CLI sends for `--output-schema`. The reply is not constrained to it |

A call that leaves something out is also logged at info, `evt=llm-endpoint-field-dropped`, with the names above and no values. Codex CLI sends `web_search` on every turn, so the line is written once per wire, model and set of names in ten minutes, not once per call.

Other fields are ignored in silence: `include`, `parallel_tool_calls`, `service_tier`, `stream_options`, `client_metadata`, `prompt_cache_options`, `access_programs`, `text.verbosity` and `reasoning.summary`. A `prompt_cache_key` that is a plain identifier (letters, digits and `._:-`, at most 128 characters) is passed on to steer the provider's prompt cache; any other value is ignored. It is not passed on as sent. What goes upstream, as the cache key and as the session id some wires add as a header, is derived from the id of the API key that made the call and the value you sent: `p1-` and the first 40 hexadecimal characters of a SHA-256 over the two, 43 characters in all (`scopePromptCacheKey`). The same key and value always give the same id, so a client keeps its cache between turns, and two keys that send the same value never share cache routing or session state. A call that carries no key identity sends none. On the ChatGPT connection the call is sent over HTTP server-sent events, never over a WebSocket, so the process-wide socket cache of the Codex client is not involved and a call cannot continue another call's session: the derived id is the request's `prompt_cache_key` and its `session-id` header, and the caller's own headers are not forwarded. The same applies to any other row on the `openai-codex-responses` wire. The source shows the key and the header on the wire, but whether the ChatGPT backend honours them on this path is shown only by a live call that reports a cache hit; it is the request Codex CLI itself makes over HTTP. `reasoning.effort` takes `low`, `medium` or `high` only, so a client configured for `minimal`, `xhigh` or `none` gets a 400.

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
| 400 | `invalid_request_error` | Body not a JSON object, a model that is not an exact qualified id, an unsupported role, content part or item type, a remote image URL, a file input, a malformed tool or tool choice, `n` other than 1, `store: true`, `previous_response_id`, `max_tool_calls`, or an `x-player-one-` header |
| 401 | `invalid_request_error` | No key, an unknown, expired or revoked key, a key without the `completions` scope, or the installation's shared credential |
| 403 | `permission_error` | A model the key is not allowed to use, or a model whose only account in the key's pool is used only when picked while another account of its provider on this installation is on for chat. The second message says to switch Chat on for the account, and names no account |
| 404 | `not_found_error` | An unknown path under the prefix, or a model the endpoint cannot serve |
| 405 | `invalid_request_error` | Wrong method for the path. `Allow` names the right one |
| 408 | `invalid_request_error` | The request body did not finish arriving inside the body timeout |
| 413 | `invalid_request_error` | Body over the size cap, an image over the per-image cap, too many images, or total image bytes over the cap |
| 429 | `rate_limit_error` | Too many failed authentications, with `Retry-After`; or an upstream rate limit whose error carries its status, with no `Retry-After` (below) |
| 499 | `invalid_request_error` | The caller went away before the call started. Nothing reads this reply |
| 502 | `api_error` | Upstream inference failed for any other reason |
| 503 | `overloaded_error` | Upstream unavailable, including an upstream 529, or the model catalogue could not be loaded |

Upstream status is mapped rather than passed through: 429, 502, 503 and 504 keep their value, 529 becomes 503, and anything else becomes 502. The message is deliberately generic (`Upstream inference failed.`, `Upstream provider is unavailable.`, `Upstream provider rate limited the request.`), so provider detail does not leak to the caller. It is in the runtime log instead. The mapping reads the status an error carries, and a provider's refusal does not reach it with one: the model's stream reports a failure as a message, which the handler raises as a plain error (`protocol-proxy-openai.ts`, and the same on `/proxy/anthropic-any`). So today an upstream rate limit, a ChatGPT plan's usage limit among them, is answered 502 on the translating surfaces, not 429. Only the strict Anthropic surface and the forwarded Responses route (an OpenAI account's models, above) pass the provider's own status and body through.

A failure after the stream has started cannot change the status code, so it is delivered inside the stream. Chat completions write one `data:` chunk holding an `error` object of the same shape, then `data: [DONE]`. Responses write a `response.failed` event whose response carries `status: "failed"` and `error: { "code": "upstream_error", "message": "" }`, then `data: [DONE]`.

## Limits

| Limit | Value | Set by |
|---|---|---|
| Request body | 20 MB | `gateway.http.endpoints.proxy.maxBodyBytes` |
| Body read timeout | 30 seconds | The shared HTTP body reader |
| Streaming call timeout, OpenAI surface | 240 seconds without an event from the model. An event does not restart the window while the caller is backed up past the socket's own buffer | Fixed in the endpoint |
| Streaming call ceiling, OpenAI surface | 60 minutes for the whole call, however steadily it streams | Fixed in the endpoint |
| Response held for a streaming caller, OpenAI surface | 1 MiB behind (`STREAM_WRITE_BUFFER_CAP_BYTES`), counted in the units described below and judged between events: a caller that stays past it for 5 seconds (`STREAM_BACKLOG_GRACE_MS`) is cut and the upstream call aborted | Fixed in the endpoint |
| Most one response may hold, OpenAI surface | 16 MiB (`STREAM_BURST_CEILING_BYTES`), in the same units, even inside the burst of frames one event writes | Fixed in the endpoint |
| Flush of a finished response, OpenAI surface, streaming or not | 30 seconds after the response is ended (`RESPONSE_FLUSH_TIMEOUT_MS`), after which the connection is dropped | Fixed in the endpoint |
| Non-streaming call timeout, OpenAI surface | 10 minutes for the whole call | Fixed in the endpoint |
| Connection left open after a call was aborted, all three surfaces | 5 seconds (`ABORT_BACKSTOP_MS`), after which the response is destroyed unless the handler has finished | Fixed in the endpoint |
| Upstream call timeout, translating Anthropic surface | 120 seconds for the whole call | Fixed in the endpoint |
| Upstream retries | None, on any transport. The ChatGPT connection is sent over SSE, so the client cannot repeat a failed WebSocket request as a second one | Fixed in the endpoint |
| Images per request | 8 | Fixed in the endpoint |
| Bytes per image | 10 MB | Fixed in the endpoint |
| Total image bytes per request | 20 MB | Fixed in the endpoint |
| Image types | `image/jpeg`, `image/png`, `image/gif`, `image/webp`, `image/heic`, `image/heif` | Fixed in the endpoint |
| Function tool name | 1 to 128 characters of `A-Za-z0-9_-` | Fixed in the endpoint |
| Choices per request | 1 | Fixed in the endpoint |
| Failed authentications | Off by default; when `gateway.auth.rateLimit` is configured, defaults to 10 per minute per client IP then a 5-minute lockout | Runtime auth rate limiter |

The image caps are counted across the whole request, not per message.

A streaming call on the OpenAI surface ends on silence, not on duration. The 240 second window restarts at every event from the model, including events that carry only reasoning and so produce no bytes for you, so a long coding turn can stream for as long as it keeps producing, up to a ceiling of 60 minutes on the whole call. It sits below the 300 seconds that Codex CLI and Claude Code each wait for a quiet stream before giving up, so a stalled provider is ended here first. On the translating route reasoning is not forwarded, so a model that thinks without producing anything for longer than your client's own idle timeout will still trip that client; Codex CLI's is `stream_idle_timeout_ms` on the model provider, 300 seconds by default. A non-streaming call has no events to tell a slow answer from a dead one, so it keeps a ceiling on the whole call: ten minutes, the default timeout of the official OpenAI client libraries.

What the endpoint holds for a caller that stops reading is bounded, not only the time it waits. The endpoint takes every event from the model as it arrives and writes it, so everything it holds for a caller is the connection's own write buffer. Between events, a caller that has been more than 1 MiB behind for 5 seconds is cut: the upstream call is aborted and the connection is dropped without a closing frame, because nothing more can be delivered to it (`evt=llm-endpoint-stream-stalled` at info, once per key and model in ten minutes). The judgement is never made inside the burst of frames one event writes, because some events write several frames at once (a Responses tool call writes its arguments three times, and the closing frames repeat the final text), which no reader can drain mid-burst; a healthy caller is therefore never cut for a large reply. What bounds a burst is the 16 MiB ceiling on one response: a write past it cuts the caller. For a caller that stops reading, the most held is the 1 MiB plus what the model produces in the 5 second window plus one burst, in the units given below. A caller that is behind by less than 1 MiB but past the socket's own buffer stops extending the idle window: the model's events no longer restart it, so a caller that reads nothing is cut at the end of the 240 seconds. The closing frames are written whole and the 30 second flush deadline decides: any response that has been ended, a stream or a whole JSON reply from a call that does not stream, and has not flushed within 30 seconds is dropped, so an unread reply cannot be held beyond that.

Every size in those limits is a count of `res.writableLength`, which is not a count of bytes and not a measure of memory. For a string chunk Node adds its length in UTF-16 code units, and the endpoint writes strings, so the figure is not the number of bytes that will be sent; chunked encoding adds framing to each write that the figure leaves out; and text outside Latin-1 takes two bytes per unit as a string and up to three once encoded. The heap held for one caller can therefore be a few times the stated figure, and more for non-Latin text. The cap also limits a rate and not a total, and the worst case has a time axis. A caller that keeps itself just under 1 MiB, or that drops back under it before the 5 seconds have run out, is never cut for it, and can make the endpoint hold about 1 MiB in these units for as long as the call runs, which is up to the 60 minute ceiling. The figures bound one call. Nothing on this page caps how many calls one key may have open at once.

A call is recorded once in the call log. A reply the model completed is recorded as `ok` even if the caller never takes it, because the provider answered and billed; a call cut because the caller stopped reading before the model finished is recorded as `aborted`.

In both cases a caller that disconnects aborts the upstream call at once, so an abandoned request does not keep spending, and a call that hits a limit ends as a 502 (or, once a stream has started, as an error inside the stream).

The idle window and the ceilings abort the call and rely on the provider adapter to end its stream, which every built-in adapter does when it is aborted. If one did not, the handler would wait on it with no deadline of its own. So five seconds after any abort (`ABORT_BACKSTOP_MS`, on all three surfaces) the endpoint destroys the response if the handler has not finished, which frees the caller's connection and stops anything more being written to it. It cannot stop the provider call itself.

The strict Anthropic surface also uses idle timeouts: 60 seconds for the upstream to start answering, then 300 seconds without a byte. The translating Anthropic surface (`/proxy/anthropic-any`) does not yet: it still ends every call after 120 seconds, however much it is streaming.

There is no throughput rate limit, no per-key quota, and no IP allowlist. An operator may optionally bind a plain `completions` key to an account pool (`poolId`) and/or a model allowlist (`allowedModels`) via `apikeys.create` or `apikeys.update`. Unset bindings keep the default behaviour (Default Pool, every listed model). A pool-bound key uses only accounts in its bound pool and fails closed (never falling through to Default Pool or environment keys) if its pool is deleted, unreadable, or disables chat. A key with `allowedModels` lists only its allowed models and receives `403 permission_error` when requesting any model outside the list. Budget remaining exposure through key expiry, one key per application, and the call log.

## Read-only pool usage (`GET /proxy/usage`)

A live plain `completions` API key can read the current usage windows of **its own pool** without needing the gateway bearer token:

- **Route & method:** `GET /proxy/usage` (any other method returns `405` with `Allow: GET`).
- **Authentication:** `Authorization: Bearer ek_...` or `x-api-key: ek_...` with the `completions` scope (`allowGatewayAuth: false`; gateway tokens, MCP keys, service keys, and revoked/expired keys receive `401`; seat keys receive `403`; internal `x-player-one-*` headers receive `400`).
- **Pool scope & fail-closed:** returns only accounts belonging to the key's bound `poolId` (or Default Pool when unbound). If the key's bound pool was deleted, returns `404` (`not_found_error`); if the key or pool store cannot be read, returns `503` (`overloaded_error`) and never falls back to Default Pool.
- **Read-only & cached:** reads the runtime's cached usage summary (`force: false`, `Cache-Control: private, max-age=30`), never triggers upstream provider refresh storms, never mutates cooldown state, and omits machine harness sign-ins.
- **Redacted response shape:** returns `{ updatedAt, pool: { id, name, status, accountCount }, accounts: [{ index, provider, status, stale, observedAt?, lastSuccessAt?, windows: [{ label, usedPercent, resetAt?, accountWide?, blocked?, retryAt? }], limitsReached: [{ label, resetAt? }], extraUsageCanServe }] }`. Internal `profileId`s, account labels/emails, `accountId`, `viaRef`/`viaLabel`, raw upstream error text, monetary balances, and credit ceilings/spend figures are stripped.

## The Anthropic-compatible surfaces

Two of the three speak the Anthropic Messages wire, and the difference between them is whether the request is translated. Both take the same `ek_` key with the `completions` scope, both answer errors as `{"type":"error","error":{"type":"...","message":"..."}}`, and both end a stream at `message_stop` rather than with an OpenAI `[DONE]` sentinel.

### Strict: `/proxy/anthropic`

Anthropic models only, and the request is forwarded rather than read. The body goes to the provider byte for byte, every `anthropic-*` request header goes with it unfiltered, and the reply, status, content type, `retry-after`, `anthropic-ratelimit-*`, body and errors, comes back unchanged.

That is what a client depending on the full Anthropic feature set needs. Capabilities arrive as body fields paired with an `anthropic-beta` header, the pair travels together, and the set grows with every client release: a proxy holding an allow-list of the fields it has seen breaks the next capability on the release that introduces it. This surface holds no list. Thinking, prompt caching, tool schema fields, context management and betas that do not exist yet all pass through. Errors pass through for the same reason: a client's own retry logic reads the upstream's wording to decide which capability to disable, and an error wrapped in a gateway envelope defeats it even with the status preserved.

Model ids are the plain Anthropic ones, `claude-sonnet-5-5` and the like, exactly as `GET /proxy/anthropic/v1/models` lists them. A qualified `provider/model` is accepted as the way to choose between two providers serving the same id; it is one of the two cases where the body is edited, and only the `model` field, announced with `x-player-one-proxy-unsupported: model-id-rewritten`. The other is a harness session's own key naming a model the endpoint does not serve (such as `claude-opus-4-8`, Claude Code 2.1's own default): it is served the model its session was started on, logged `evt=harness-model-mapped asked=<id> served=<id>` (`runtime/src/gateway/harness-pool/model-id.ts`), so a coding harness answers whatever its release names; a served id it names is served as named. Since the body was built for the model the harness named, it is then held to the served row as every other path holds a request to it (`runtime/src/gateway/protocol-proxy-anthropic-swap.ts`): the row's request contract leaves out the parameters it refuses, lowers an output cap above its own and sends a forced tool choice it refuses as auto, and on an adaptive Claude row a thinking budget becomes adaptive thinking at the body's own effort, or else the effort the budget stands for, an off setting the row does not have becomes its own (or its lowest level where it cannot switch thinking off), an off setting's effort is held to the highest that setting accepts (`thinkingOff.maxEffort`), and an effort off its ladder is put on it; thinking the row takes is left as built, and no thinking is added to a body that had none. Each change logs once per model and field as `evt=request-contract-held`. A request served as the model it names is never edited this way. The Responses route does the same for a harness's key. A model from another family answers 404 and points at the translating surface.

`POST /proxy/anthropic/v1/messages/count_tokens` is forwarded to the provider's own counting route. It runs no inference, so it bills nothing and writes no call-log row.

Which models this surface serves is decided by the same eligibility filter as everything else here, and for Anthropic that filter takes **any** connected account: an Anthropic API key, a Claude subscription, or a setup token. An installation whose only Anthropic access is a subscription serves its Claude models here in full. A 404 says which of two things is missing: a connected Anthropic account of any kind, or the model asked for. A 403 that asks for Chat to be switched on means that the account which could serve the model is used only when picked, while another account of its provider is on for chat. With no other on for chat, the account serves the request.

The credential is chosen the way a chat turn's is, because it is chosen by the same code. An installation with several Anthropic accounts uses them in the order its operator configured; a benched or cooled account sorts behind a healthy one; an expired subscription token is refreshed on the way through. When an account cannot serve, a 401, a rate limit, a billing refusal, the request moves to the next account for the **same** model, never a different one, because the body is forwarded and a model swap would be a lie. A refusal that is not the account's fault, such as a model this account does not have, is relayed rather than walked. When every account has refused, the last refusal is what the caller sees, verbatim.

A limit met on an account by a model call rests it: a usage-limit refusal that names its window marks the account cooling until the stated reset, with the runtime's own cooldown (`usageStats[profileId].usageCooldownUntil`, the mark chat failover writes). How a provider words that refusal is the provider plugin's own reading (`readAccountLimit`; Anthropic's reads the `anthropic-ratelimit-unified-*` headers on a subscription's 429, in `extensions/anthropic/account-limit.ts`), so the endpoint knows no provider's wire. A limit on one model's window (a weekly Opus window) rests nothing, since the account serves the others. The next request, from any caller, skips a resting account instead of paying a 429 on it first. A genuine rate limit with no window counts toward the runtime's burst rule only when a coding harness met it; a refused token count rests nothing.

A coding harness is the caller that gets more, by its key. A harness's per-session key (its session's seat key) names its session, and the session names its harness, place and project, resolved per request (`gateway/harness-pool/caller.ts`); nothing the harness sends names its routing. The one thing read from its request is its own conversation id, where its harness definition declares one (`endpoint.sessionId` in `canon/harnesses/types.ts`; Claude Code's `session_id` in `metadata.user_id`, or `x-claude-code-session-id`), and only to tell apart conversations under the session's own key (`gateway/harness-pool/conversation.ts`). The harness's pool is its own list of accounts (`gateway/harness-pool/list.ts`), with the runtime's own cooldown: the plan accounts of its family by themselves and its family's keys that bill while Chat is on for them, anything else only once added with the `harness_pools` tool, one that bills and is off for Chat only with the operator's yes, in the list's order, a cooling account after the rest. The endpoint offers a harness's key no account outside that list, the environment's included. Within it:

- a conversation keeps the account it is on while that account is usable, so one session stays on one account (and its prompt cache) until a limit, and then on the account it moved to. The one way back: a session that moved from a plan to an account that bills per use goes back as a turn starts, once the plan can serve, and one that started there because the plan couldn't serve goes to it then. A plan it has left twice takes it back only once the plan's limit has really reset, or, where nobody states when, once the plan has answered a tiny request Arc makes every five hours; another plan with room may take it at once (`left` on the pin, `agents/auth-profiles/return-to-plan.ts`). The pin is the key plus the harness's conversation id where its definition declares one, else the key alone: Claude Code's id holds across a resume, its own compaction and its subagents, while Codex starts a new id for each title call, so Codex, and every harness whose id is not proven, is pinned by its key alone (account placement part 5, 24 Nov 2026). The pin is kept on the session's row (`harnessAccounts`, `gateway/harness-pool/sticky.ts`), with the gateway's memory as a cache, so a restart and a key renewal keep it. One key holds at most four conversations apart (`MAX_CONVERSATIONS_PER_KEY`, counted in memory by `admitConversation` in `gateway/harness-pool/sticky.ts`), since one Arc session is one harness conversation and a fifth distinct id on a key is a rotating or forged one: a request naming a further id is held by the key alone, on the key's own account, and moves no conversation's pin on the row;
- the list's order is set with the `harness_pools` tool; Admin, Harnesses has no control for it. An agent may set it, except that moving an account that can bill ahead of one of the same provider that cannot is the operator's to allow: `harnesses.pool.order` and `.add` refuse it from an agent (`bills_first`), and the tool asks on the `model-default` card (setting `harness-order`), whose Allow writes exactly the order shown (a harness bound to an account pool takes its accounts and their order from the pool, so nothing is asked about its own list), or nothing when the list changed since. An agent can't take out an account that cannot bill and that the harness uses only with the operator's yes kept in this list (`keeps_yes`, with no card): the operator stops it by turning off Use in Arc for it;
- a conversation with no account yet is given one at its first request by the account placer (`gateway/harness-pool/place.ts`), among the harness's own list; with no placer set, the list's first usable account;
- a chat set to an account a person named (`/model <provider/model>@<account>`, `gateway/harness-pool/picked-account.ts`) is served by that account first. When it cannot serve, the pool's other accounts that chat may use by itself do, the chat says so in one line, and the named one is first again from the next turn; with `wait` the chat waits for it. An account used only when picked serves only when it is the one named. A named account that is no longer in the pool stops the chat with the reason. A turn keeps the account it is on while that one can serve, and no other provider's model is served in the named one's place;
- a session on an entry of its routing profile or its harness's rule that names an account (`provider/model@account`, `gateway/harness-pool/entry-account.ts`) is held to that account; for one of a router's accounts, to it first and then to that router's others (`gateway/harness-pool/same-payer.ts`). A request for a model whose own entry names an account goes to that one; any other request goes to the account of the entry the session is on. The session keeps that account when the entry is later removed or its model is no longer served, and an edit of the entry counts from the next turn. At the account's usage limit the pool's other accounts that chat may use by itself serve, or, on the translating routes only, the profile's next model, and the chat says so in one line. The session then stays on the account it moved to, until a restart of the gateway, unless that one bills per use in place of a plan; with `wait` the session waits for its account. A provider whose terms rule out moving between accounts (`noAccountRotation`) gets no other account. When the named account can't be used for any other reason, the start or the request stops, names the entry and says why: no later entry is served in its place. The one exception is a router's account that is refused, signed out or switched off while another of that router's accounts in the pool can serve: that one serves, and the chat says so. A named account that was removed or is outside the bound Account Pool stops the chat, behind a router too. A harness's rule with an entry that names an account stays the one its chats read while none of its models can serve: a later rule is not read in its place. An entry that names no account goes on to the next one as before;
- an account the operator uses only when picked serves nothing by itself while another account of its provider is on for chat, as in an ordinary chat (`gateway/harness-pool/only-when-picked.ts`): the rule looks at every account of the installation, not only the harness's pool. The list shows it as such. It serves a chat the operator named it for, a session whose own model names it, and a session on a routing entry that names it, when a person wrote that name: an account an agent named, in a harness agent's default model or a routing profile, holds the session to that account and is no pick of it. Whether a person named the account in a session's own model is kept on the session's row (`acp/model-account-record.ts`), so a later change of its agent's default does not change it. An agent's write that names such an account is refused (`agents/auth-profiles/agent-named-account.ts`), and the routing table keeps which entries an agent wrote (`agents/routing/agent-named-entries.ts`). When it is the only one that could serve, a start and an open chat's request say so and how to switch it on (`gateway/harness-pool/only-when-picked-text.ts`);
- at a limit the option on the routing rule for scope `harness:<name>` decides: `fallover` (the default) walks on to the next account, and the chat says so once when that account can bill (`harness-pool/limit-move.ts`); `wait` stays on the account and answers the limit with that account's reset;
- at a limit the key stays on an account only while that account is in the pool: one the operator parked, or whose sign-in is dead, is left at once, and so is one that refuses the request for something that is not a limit;
- a harness's pool never spends a request on an account resting until a reset its provider stated. An account resting only on the runtime's own inference (a burst of rate limits) still gets the one probe, since that reset is a guess. When no account can serve until one returns, the harness is answered `429` with `Retry-After` set to the earliest reset and an Anthropic-shaped `rate_limit_error` body that names the limit, never a 502, and its session row records the shared wait (`acp.waiting`, `acp/harness-wait.ts`) for the heartbeat that resumes it; the record is ended when its key is next served or its next turn starts;
- when no account can serve at all, the harness's chat reads why. What concerns the pool as a whole (what pays can't be read, or the pool is deleted, has Chat switched off, doesn't allow the harness or has a damaged account list) is answered at the endpoint's first check (`gateway/harness-pool/api-key-policy.ts`, `no-account-why.ts`), before the model is looked up; a model Arc knows that no account of the pool or list serves is answered at the lookup (`unserved-model.ts`). The status is one the harness shows the sentence at without asking again: 400 on the Anthropic routes, 404 on the OpenAI ones, 503 only for what may pass by itself. A turn from outside and a sandboxed session read only that the chat can't be answered now, and the log keeps the reason (`evt=harness-no-account-withheld`);
- an account that bills per token is flagged (`canBill`) in the pool's standing (`gateway/harness-pool/standing.ts`), as the "this key can bill" line is on the card, and one in the list that is off for Chat, with no yes that holds for how it bills now, is never offered;
- a model the operator set to Pay per use on an account that otherwise adds nothing to a bill is used like the account's other models while Chat is on for the account. While it is off, and always for a model a local Ollama passes on to Ollama Cloud, it is used by itself only with their yes to that model (`gateway/harness-pool/model-yes.ts`), judged for the model each request is served with. Without it the account is left out for that request. When no other account serves the model, the operator is asked on a `model-allow` card in the harness's chat, and the request is answered `403` saying so, unless a translating route can move to the next model of the routing profile. A card already waiting is not raised twice, and after a No the chat is not asked again for the same billing setting while the gateway runs. A model a person picked for the chat, or the operator set as its agent's default, needs no card.

Claude Code ends a turn at once on a 429 whose `Retry-After` is long (measured: 18000 s, 3 s to the error) and retries one whose `Retry-After` is a few seconds with a growing backoff, so the reset in `Retry-After` is the whole signal.

The reply says nothing about which kind of account served it: only the provider's own headers come back. A subscription credential goes as a bearer token.

The upstream must answer within 60 seconds. After that there is no whole-request ceiling: a started reply may go quiet for up to five minutes at a time, because a long thinking pause is normal and the provider's own SSE pings carry it. A caller who disconnects aborts the upstream call.

### Translating: `/proxy/anthropic-any`

Every family the installation serves, behind the Anthropic wire. Model ids are qualified `provider/model`, as on the OpenAI surface, because a bare id is ambiguous across providers. Requests are converted to the internal form and replies rendered back.

| Anthropic request | Becomes |
|---|---|
| `system`, string or text blocks | The system prompt, blocks joined in order |
| A `system` or `developer` role inside `messages` | The same system prompt, after the top-level `system`, in wire order |
| `messages[].content` text and base64 images | Text and image content, under the same image caps as the OpenAI surface |
| `tool_use` block on an assistant turn | A tool call |
| `tool_result` block inside a user turn | Its own tool-result message, in wire order, named from the matching `tool_use` |
| `tools[].input_schema` | The tool's parameter schema |
| `tool_choice` `auto` / `any` / `tool` / `none` | The equivalent for the chosen model's provider |
| `max_tokens`, `temperature` | The same |
| `thinking.budget_tokens` | A low, medium or high effort ask, in the provider family's own vocabulary |
| `stream` | Anthropic SSE |

| Reply | Becomes |
|---|---|
| Assistant text | A `text` content block, or `text_delta` deltas when streaming |
| A tool call | A `tool_use` block; streaming sends `content_block_start`, one whole `input_json_delta`, then `content_block_stop` |
| Thinking | A `thinking` block and `thinking_delta` deltas |
| Stop reason | `end_turn`, `max_tokens` or `tool_use` |
| Token counts | `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, field for field |
| Stream shape | `message_start`, content blocks, `message_delta` carrying the full usage, `message_stop` |

A stream that has said nothing for fifteen seconds gets a `ping` event, because the internal stream has none of its own and a client gives up on silence.

A request to an adaptive Claude model, on this surface or the OpenAI one, is shaped from the model's catalogue row as a chat turn is (`runtime/src/agents/pi-embedded-runner/anthropic-request-shape.ts`, v0.3.273): an effort the caller asked for goes as adaptive thinking at that effort rather than as a budget, which that generation refuses; with no effort asked for, thinking is left as the caller built it; and what the row says the model refuses is stripped. Every other model is sent as the caller built it.

Nothing is dropped silently. A request feature this surface cannot carry is named in an `x-player-one-proxy-unsupported` response header, a comma-separated sorted list, and in an info log line (`evt=llm-endpoint-field-dropped`, once per distinct set in ten minutes, with the wire, the model and the names, never a value): `cache-control`, `container`, `context-management`, `mcp-servers`, `metadata`, `output-config`, `parallel-tool-use`, `service-tier`, `stop-sequences`, `thinking-blocks`, `top-k`, `top-p`. Two more follow the model's catalogue row: `temperature` when the model refuses a sampling parameter (the temperature is left out), and `tool-choice` when it refuses a forced tool choice (the request goes as `auto`, with the tools narrowed to the one named). A request with nothing to drop carries no such header.

Anything whose loss would change what the model can do is refused with a 400 instead: a server-side tool (`web_search`, `code_execution` and the rest), `document`, `search_result` and `container_upload` content, server-tool result blocks, and remote image URLs. A model told it has a tool that will never execute waits for ever, which is worse than a clear refusal.

Message roles are the one place this surface is more forgiving than the wire it speaks. The Anthropic wire has two, `user` and `assistant`, and a `system` role belongs in the top-level `system` field. Clients send one inside `messages` anyway (Claude Code does, whenever it does not recognise the model id), so it is folded into the system prompt rather than refused: the top-level `system` first, then each folded message in wire order, and `developer` treated the same way. Any other role is still refused, `Unsupported message role "<role>"`, and a request made only of system messages is refused too, because there is nothing in it to answer.

#### A `max_tokens` too small to answer in

On this wire `max_tokens` caps thinking and answer together. A reasoning model given a small cap can spend all of it thinking and return a valid 200 with an empty text block and `stop_reason: max_tokens`, which reads exactly like a model with nothing to say. That is named too, as `reasoning-budget` on the same header, from either of the two moments it becomes visible:

- the request named a thinking budget and `max_tokens` leaves less than 1,024 tokens above it, which is the floor below which an answer has no room;
- the reply came back empty at `stop_reason: max_tokens` from a model that reasons. Nothing has been written yet on a non-streaming call, so the header still reaches the caller. On a stream the same fact arrives as `message_delta` carrying `stop_reason: max_tokens` with no content blocks.

Neither reserves tokens on the caller's behalf: `max_tokens` means what the caller said it means. Raise it, or turn thinking off with `"thinking": {"type": "disabled"}`, and the answer comes back.

`POST /proxy/anthropic-any/v1/messages/count_tokens` answers 404 with a message saying why. Only Anthropic's own models can be counted exactly, and a number produced any other way would be a guess presented as a measurement; the Anthropic gateway protocol treats the counting route as optional and a client that does not find one counts through the messages endpoint instead.

### Pointing Claude Code at an installation

```
export ANTHROPIC_BASE_URL="https://<installation host>/proxy/anthropic"
export ANTHROPIC_AUTH_TOKEN="ek_..."
claude
```

Use the strict base URL. The translating one works, but Claude Code sends the full Anthropic feature set to any `ANTHROPIC_BASE_URL` gateway, so a translated path drops capabilities it did not have to.

To have the `/model` picker offer the installation's models, set `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`; discovery reads `GET /v1/models` under the base URL and keeps ids containing `claude` or `anthropic`.

#### Mapping a model id Claude Code does not know

The translating surface names models `provider/model`, and Claude Code drives only ids its own release describes. Give it one it does not know, by `ANTHROPIC_MODEL` or by picking it, and it says the id "isn't described by this version's model catalog" and asks for a `behavesAs` mapping. Put one in the client's settings, beside the env block above:

```json
{
  "modelPicker": {
    "options": [
      {
        "model": "google/gemini-3-flash-preview",
        "label": "Gemini 3 Flash (via Player One)",
        "behavesAs": "claude-sonnet-4-6"
      }
    ]
  }
}
```

`model` is sent verbatim, so the gateway still receives the qualified id. `behavesAs` names a model this Claude Code release does know, and decides client-side handling only: the prompt profile, capability and effort defaults. Claude Code reads `modelPicker` from user settings (`~/.claude/settings.json`), managed settings and `--settings`, and not from a project checkout.

The mapping is worth setting for more than the warning. Without it Claude Code falls back to its unknown-model prompt profile, which puts the agent roster in a `system`-role message inside `messages` rather than in the top-level `system`. The translating surface folds that into the system prompt, but the strict surface forwards the body byte for byte, and the roles the Anthropic wire itself accepts are `user` and `assistant`.

An unmapped id also leaves Claude Code assuming a 200k context window for auto-compaction. `CLAUDE_CODE_MAX_CONTEXT_TOKENS` sets the real one.

## What a call cannot do

The endpoint is raw inference behind an authentication boundary. Every one of these is absent by construction, not by configuration:

- No agent. No agent identity, no system prompt of Player One's, no instruction scopes.
- No session or transcript. Nothing is created, nothing is resumed, nothing appears in chat history.
- No memory, no Memory Spaces, no search.
- No tools of Player One's own, and no server-side tool loop. Function tools you send are forwarded to the model and their calls come back to you to run.
- No project, no workspace, no sandbox, no file access.
- No state between calls. Send the full history every time.
- No provider credentials of yours. The installation's own provider credentials are used and never returned.

A key with the `completions` scope can call the two POST routes and read the model listing. It opens nothing else on the installation, and in particular it cannot open a runtime connection.

## The call log

Every call through the endpoint writes one row to the usage store, whatever its outcome, and Admin > Usage > API calls (`/admin/usage/calls`) reads it back newest first, filtered by key, model or outcome.

| Recorded | Detail |
|---|---|
| Timestamp, model, duration | Duration is measured from the start of handling to the reply |
| Source and subject | `proxy-call`, against the id of the key that authorised it. For a seat key, that id's row in `seat_keys` names the seat (`harness:<name>` for a harness session's key), session, agent, division and task |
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
| Model field | A qualified `provider/model-id` | The same, or `player-one:<agent id>` to address an agent and let routing choose |

Admin > Harnesses > LLM Endpoints advertises the proxy paths alone, and the customer guide points at the base URL of the proxy. Treat `/v1` as an internal route.

## Related

- [Auth, devices and API keys](../runtime/auth.md)
- [Models, providers and routing](../subsystems/models.md)
- [Configuration](../runtime/configuration.md)
- [Configuration keys](configuration.md)
- [Protocol and connection](../runtime/protocol.md)
- [Runtime RPC methods](rpc-methods.md)
- [Anatomy of a tenant installation](../architecture/tenant-instance.md)
- Customer pages: [Use Player One from your own apps](https://docs.1p.dev/guides/llm-endpoint/) and [Build with it](https://docs.1p.dev/can-do/build-with-it/)
