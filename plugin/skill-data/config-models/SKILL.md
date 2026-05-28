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

Schema: [openclaw/src/config/zod-schema.core.ts](../../../openclaw/src/config/zod-schema.core.ts) (`ModelsConfigSchema`, `ModelProviderSchema`, `ModelDefinitionSchema`).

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
        "models": [            // required, array of model definitions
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

Source: `MODEL_APIS` constant in [openclaw/src/config/types.models.ts](../../../openclaw/src/config/types.models.ts).

## Strict mode -- only the listed keys are allowed

Both `ModelProviderSchema` and `ModelDefinitionSchema` are `.strict()`. **Unknown keys fail the load.**

Provider object keys (everything else is rejected):
`baseUrl`, `apiKey`, `auth`, `api`, `injectNumCtxForOpenAICompat`, `headers`, `authHeader`, `models`

Model object keys (everything else is rejected):
`id`, `name`, `api`, `reasoning`, `input`, `cost`, `contextWindow`, `maxTokens`, `headers`, `compat`

**Do not add** keys you may have seen in other config systems: `output`, `description`, `tags`, `priority`, `enabled`, `provider`, `aliases`, `default`. They are not in the schema. #63's failure included an `output` key -- it's not a thing here.

If you want defaults / model selection per agent, write to `agents.defaults.model.primary` and `agents.defaults.model.fallbacks` -- see `config-agents`. Don't try to express it in `models.*`.

## `mode: "merge"` vs `"replace"`

- `"merge"` (default): your providers overlay OpenClaw's built-in catalog. Matching provider ids preserve agent `models.json` `baseUrl` values; `apiKey` values are preserved only when the provider isn't SecretRef-managed in the current config/auth-profile context; matching model `contextWindow`/`maxTokens` take the higher value between explicit and implicit entries.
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

The CLI builder mode is the safest way to write a SecretRef:

```bash
openclaw config set models.providers.openai.apiKey \
  --ref-provider default --ref-source env --ref-id OPENAI_API_KEY \
  --dry-run
```

## `bedrockDiscovery`

Only set when the operator actually uses AWS Bedrock. Fields: `enabled`, `region`, `providerFilter[]`, `refreshInterval` (seconds, non-negative), `defaultContextWindow` (positive int), `defaultMaxTokens` (positive int). Strict object.

## Common writes and how to do them safely

### Add a new provider

```bash
openclaw config set --batch-json '[
  {"path":"models.providers.my-vllm.baseUrl","value":"https://vllm.example.com/v1"},
  {"path":"models.providers.my-vllm.api","value":"openai-completions"},
  {"path":"models.providers.my-vllm.models","value":[{"id":"qwen-72b","name":"Qwen 72B","contextWindow":131072}]}
]' --dry-run
```

If `--dry-run` returns `ok: true`, re-run without it.

### Add a model to an existing provider

```bash
openclaw config set 'models.providers.openai.models' '[{"id":"gpt-5.4","name":"GPT-5.4","contextWindow":200000}]' --strict-json --dry-run
```

Note: writing the whole array replaces it. If you want to append, read the current array first, append in memory, then write.

### Set or change an API key

Always SecretRef builder mode:

```bash
openclaw config set models.providers.openai.apiKey \
  --ref-provider default --ref-source env --ref-id OPENAI_API_KEY \
  --dry-run
```

## What restarts

Provider/model changes apply on next reload. Hybrid reload mode tries to apply hot first; provider catalog changes generally trigger a restart so model discovery re-runs.

## If you broke it

If the gateway is now in a restart loop after your write, the log will print:

```
Config invalid
File: ~/.openclaw/openclaw.json
Problem:
  - models.providers.<id>.api: Invalid option: expected one of ...
  - models.providers.<id>.models.0.<field>: Unrecognized key: "<key>"
```

Recovery is out-of-band (shell on the host -- you cannot do it from chat). See the parent `config-safety` skill's Recovery section.
