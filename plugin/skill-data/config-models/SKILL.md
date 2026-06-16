---
name: config-models
description: "Writing to `models.*` in openclaw.json -- providers, model definitions, the `api` adapter enum, bedrockDiscovery, and merge/replace mode. This is the section that caused issue #63 (gateway crash-loop on invalid `api` enum and unrecognized `output` key). Read before any provider or model addition or edit."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F9E0"
disable-model-invocation: true
---

# `models.*` -- provider catalog and model definitions

This is the most failure-prone section. Issue [#63](https://github.com/agency-agent/agency-agent/issues/63) was a write to this section.

## Shape

```jsonc
{
  "models": {
    "mode": "merge",           // optional: "merge" (default) or "replace"
    "providers": {
      "<provider-id>": {       // string id, e.g. "openai", "anthropic", "my-vllm"
        "baseUrl": "https://api.openai.com/v1",      // required, non-empty
        "apiKey": { "source": "env", "provider": "default", "id": "OPENAI_API_KEY" }, // SecretRef
        "auth": "api-key",     // optional: "api-key" | "aws-sdk" | "oauth" | "token"
        "api": "openai-completions",  // optional, enum -- see below
        "headers": { "X-Tenant": "..." },  // optional, values are SecretRef-compatible
        "authHeader": true,    // optional bool
        "injectNumCtxForOpenAICompat": false,  // optional, Ollama via openai-completions only
        "models": [            // required, >=1. For OpenAI-compatible providers, DISCOVER these from {baseUrl}/models -- don't ask the operator to type them (see "Discover the model list" below)
          {
            "id": "gpt-5.4",   // required, non-empty
            "name": "GPT-5.4", // required, non-empty
            "api": "openai-completions",  // optional, same enum
            "reasoning": true, // optional
            "input": ["text", "image"],   // optional, enum array: "text" | "image"
            "cost": { "input": 0.0, "output": 0.0, "cacheRead": 0.0, "cacheWrite": 0.0 },
            "contextWindow": 200000,      // optional, positive
            "maxTokens": 4096,            // optional, positive
            "headers": { "Foo": "bar" },  // optional, string->string
            "compat": { /* ModelCompatSchema -- see below */ }
          }
        ]
      }
    },
    "bedrockDiscovery": {      // optional, only when using Bedrock
      "enabled": false,
      "region": "us-east-1",
      "providerFilter": ["anthropic"],
      "refreshInterval": 3600,
      "defaultContextWindow": 200000,
      "defaultMaxTokens": 4096
    }
  }
}
```

## The `api` enum -- CLOSED

`models.providers.*.api` and `models.providers.*.models[].api` must be exactly one of:

```
openai-completions
openai-responses
openai-codex-responses
anthropic-messages
google-generative-ai
github-copilot
bedrock-converse-stream
ollama
```

**`api` is the API adapter, not the provider name.** `alibaba-dashscope` is a provider id; its `api` is most likely `openai-completions` because that's the protocol DashScope speaks. **Do not invent new `api` values.** This is exactly how #63 happened.

## Strict mode -- only the listed keys are allowed

Both `ModelProviderSchema` and `ModelDefinitionSchema` are `.strict()`. **Unknown keys fail the load.**

Provider object keys (everything else is rejected):
`baseUrl`, `apiKey`, `auth`, `api`, `injectNumCtxForOpenAICompat`, `headers`, `authHeader`, `models`

Model object keys (everything else is rejected):
`id`, `name`, `api`, `reasoning`, `input`, `cost`, `contextWindow`, `maxTokens`, `headers`, `compat`

**Do not add** keys you may have seen in other config systems: `output`, `description`, `tags`, `priority`, `enabled`, `provider`, `aliases`, `default`. They are not in the schema. #63's failure included an `output` key -- it's not a thing here.

If you want defaults / model selection per agent, write to `agents.defaults.model.primary` and `agents.defaults.model.fallbacks` -- see `config-agents`. Don't try to express it in `models.*`.

## `mode: "merge"` vs `"replace"`

- `"merge"` (default): your providers overlay the gateway's built-in catalog. Matching provider ids preserve agent `models.json` `baseUrl` values; `apiKey` values are preserved only when the provider isn't SecretRef-managed in the current config/auth-profile context; matching model `contextWindow`/`maxTokens` take the higher value between explicit and implicit entries.
- `"replace"`: only your configured providers exist. The built-in catalog is gone. Use this only when you intentionally run a tightly curated subset.

Default to `"merge"` unless the operator has asked for a pure custom catalog.

## `compat` -- only set what's needed

`ModelCompatSchema` is also `.strict()`. Only the listed keys are accepted:

```
supportsStore, supportsDeveloperRole, supportsReasoningEffort, supportsUsageInStreaming,
supportsTools, supportsStrictMode, maxTokensField ("max_completion_tokens" | "max_tokens"),
thinkingFormat ("openai" | "openrouter" | "zai" | "qwen" | "qwen-chat-template"),
requiresToolResultName, requiresAssistantAfterToolResult, requiresThinkingAsText,
toolSchemaProfile ("xai"), nativeWebSearchTool,
toolCallArgumentsEncoding ("html-entities"), requiresMistralToolIds,
requiresOpenAiAnthropicToolPayload
```

If you don't know whether a quirk applies, leave the field unset. The defaults are correct for stock providers.

## `apiKey` and `headers` values -- SecretRef preferred

`apiKey` accepts a raw string OR a `SecretRef` `{source, provider, id}`. Always prefer SecretRef.

```jsonc
"apiKey": { "source": "env", "provider": "default", "id": "OPENAI_API_KEY" }
```

Same for sensitive `headers` values. See `config-secrets` for the full SecretRef contract (the env id must match `/^[A-Z][A-Z0-9_]{0,127}$/`, etc.).

Inline the SecretRef object as the update value:

```
site_admin({
  action: "update_config",
  section: "models",
  updates: {
    providers: {
      openai: { apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" } }
    }
  }
})
```

## `bedrockDiscovery`

Only set when the operator actually uses AWS Bedrock. Fields: `enabled`, `region`, `providerFilter[]`, `refreshInterval` (seconds, non-negative), `defaultContextWindow` (positive int), `defaultMaxTokens` (positive int). Strict object.

## Common writes and how to do them safely

### Discover the model list -- don't make the operator hand-type it

OpenAI-compatible providers (`api: openai-completions` / `openai-responses` -- z.ai,
DashScope, vLLM, LiteLLM, OpenRouter, most "bring your own endpoint" services) expose a
standard `GET {baseUrl}/models` that returns exactly the model ids the account can use.
**That endpoint is the source for the `models` array -- discover it; do not ask the
operator to type a list.** Operators usually don't know their exact ids, and a wrong
hand-typed id fails silently at runtime. (This is the z.ai lesson: asking up front for a
"comma-separated list of model ids" is the wrong first move.)

So when adding such a provider, collect only the **API key + base URL** from the operator.
Then:

1. Resolve the key from its saved secret (file/env -- never read it into the chat or echo
   it) and `GET {baseUrl}/models` with `Authorization: Bearer <key>`. With a file-backed
   secret this is e.g. `KEY=$(cat <path>); curl -s "{baseUrl}/models" -H "Authorization:
   Bearer $KEY"` -- the key stays out of the transcript. The response is
   `{ "data": [{ "id": "..." }, ...] }`.
2. **Show the operator the discovered ids and confirm which to register** (default: the
   current-generation ones; offer to include older ones). This discover-then-confirm step
   is the whole point -- they trim a found list, they don't author one.
3. Write the provider with the confirmed ids (next section). Set metadata
   (`contextWindow`/`maxTokens`/`cost`) conservatively -- `/models` doesn't return it -- and
   say you'll refine later.

Only fall back to asking the operator for ids if the endpoint has no `/models` route or
auth blocks the listing. **Native Ollama is the exception**: it lists at
`GET {baseUrl}/api/tags`, not `/models`.

(The gateway also discovers these live server-side for providers held in the providers
store with `discovery: true` -- that path is being finished separately. Until it lands,
discover-and-write as above.)

### Add a new provider

```
site_admin({
  action: "update_config",
  section: "models",
  updates: {
    providers: {
      "my-vllm": {
        baseUrl: "https://vllm.example.com/v1",
        api: "openai-completions",
        // ids you DISCOVERED from {baseUrl}/models and the operator confirmed -- not a guessed list
        models: [{ id: "qwen-72b", name: "Qwen 72B", contextWindow: 131072 }]
      }
    }
  }
})
```

`site_admin` validates against the strict schema before writing -- if the call returns an error pointing at a path or enum, fix it and try again.

### Add a model to an existing provider

```
site_admin({
  action: "update_config",
  section: "models",
  updates: {
    providers: {
      openai: { models: [{ id: "gpt-5.4", name: "GPT-5.4", contextWindow: 200000 }] }
    }
  }
})
```

Note: writing the whole `models` array replaces it (the merge-patch sees the array as a leaf value, not as something to merge element-by-element). If you want to append, read the current array first, append in memory, then write the full array back.

### Set or change an API key

Always inline a SecretRef -- never a raw string:

```
site_admin({
  action: "update_config",
  section: "models",
  updates: {
    providers: {
      openai: { apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" } }
    }
  }
})
```

## What restarts

Provider/model changes apply on next reload. Hybrid reload mode tries to apply hot first; provider catalog changes generally trigger a restart so model discovery re-runs.

## If you broke it

If the gateway is now in a restart loop after your write, the log will print:

```
Config invalid
File: openclaw.json
Problem:
  - models.providers.<id>.api: Invalid option: expected one of ...
  - models.providers.<id>.models.0.<field>: Unrecognized key: "<key>"
```

Recovery is out-of-band (shell on the host -- you cannot do it from chat). See the parent `config-safety` skill's Recovery section.
