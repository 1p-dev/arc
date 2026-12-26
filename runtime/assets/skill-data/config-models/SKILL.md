---
name: config-models
description: "The `models.*` schema-safety + overlay reference -- the `api` adapter enum, strict keys, compat, merge/replace mode, the issue #63 crash-loop lesson. Adding providers and keys has moved to the providers store and `providers` tool: connections live in providers.db, key material in the encrypted vault, and auth profiles contain native references. Model selection belongs to `routing`. Read before touching an inline/custom provider block or debugging the overlay."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F9E0"
disable-model-invocation: true
---

# `models.*` -- provider catalog and model definitions

This is the most failure-prone section. Old tracker issue #63 was a write to this section.

## READ FIRST -- provider connection has moved out of config

Provider CONNECTION (endpoint, api type, enabled, discovery, order) now lives in
the runtime-owned **providers store** (`providers.db`), not `1p.json`. A
config overlay re-injects each connected provider into `models.providers` for
legacy readers -- always with `models: []`, because the model list comes from
the runtime's baked-in **curated catalogue** (known brands) or **live
discovery** (custom endpoints), never a hand-written array. Provider API-key
material lives in Arc's encrypted Vault. Auth profiles retain account and
failover metadata plus native vault references.

So the everyday jobs are no longer `models.*` config writes:

- **Connect a provider / set its key / add a second account** -> the `providers`
  tool (`available`, `connect`, `disconnect`, `discover`). See `ui-providers`
  and `heal-models-providers`.
- **Reorder accounts** -> the `routing` tool's `update_pool`, on the operator's
  card.
- **Pick which model an agent / surface uses** -> the `routing` tool. See
  `config-routing`.
- **Add or re-grade a curated model** -> baked into the runtime build; you
  cannot do it on an instance. Escalate.

The rest of this skill still matters for ONE case: a custom OpenAI-compatible provider whose connection block an existing installation inlined in config (the compatibility bridge mirrors its key into the vault but retains the legacy source until that consumer is deliberately converted), and for understanding the overlay. The strict-schema and `api`-enum rules below are what keep that inline block (and the overlay) from crash-looping the runtime -- the #63 lesson stands.

## Shape

```jsonc
{
  "models": {
    "mode": "merge",           // optional: "merge" (default) or "replace"
    "providers": {
      "<provider-id>": {       // string id, e.g. "openai", "anthropic", "my-vllm"
        "baseUrl": "https://api.openai.com/v1",      // required, non-empty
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

A built-in provider's catalogue rows each name their own `api` and keep it. A provider-level `api` (or `baseUrl`) applies over them only when it differs from the default the Accounts page fills in, so a gateway that serves Claude on Anthropic Messages and GPT on Chat Completions keeps both however it was connected; set one only to move every row of that provider. A custom provider's `api` is the wire of every model it serves.

A `baseUrl` or `api` set on a built-in provider carries API keys only. A sign-in (a Claude or ChatGPT subscription, any OAuth or token account) is sent only to the provider's own addresses over its own APIs, so a model moved elsewhere is refused for it, and the run uses the provider's next account. To send a subscription through a proxy, there is no setting: say so rather than writing one.

## Strict mode -- only the listed keys are allowed

Both `ModelProviderSchema` and `ModelDefinitionSchema` are `.strict()`. **Unknown keys fail the load.**

Provider object keys (everything else is rejected):
`baseUrl`, `auth`, `api`, `injectNumCtxForOpenAICompat`, `headers`, `authHeader`, `models`

Model object keys (everything else is rejected):
`id`, `name`, `api`, `reasoning`, `input`, `cost`, `contextWindow`, `maxTokens`, `headers`, `compat`

**Do not add** keys you may have seen in other config systems: `output`, `description`, `tags`, `priority`, `enabled`, `provider`, `aliases`, `default`. They are not in the schema. #63's failure included an `output` key -- it's not a thing here.

If you want model selection (per agent, per surface, default chain), that is the `routing` tool's job -- see `config-routing`. Don't try to express it in `models.*` or in the migrated `agents.*.model` keys.

## `mode: "merge"` vs `"replace"`

- `"merge"` (default): your providers overlay the runtime's built-in catalog. Matching provider ids preserve agent `models.json` `baseUrl` values; `apiKey` values are preserved only when the provider isn't SecretRef-managed in the current config/auth-profile context; matching model `contextWindow`/`maxTokens` take the higher value between explicit and implicit entries.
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

## `apiKey` -- not here anymore

`models.providers.*.apiKey` is retired: the schema refuses it and the boot removes it from an older config, naming it in the re-add notice (`providers-readd`). A provider's key is its connection's: the `providers` tool or Admin → Accounts & Pools stores it in the encrypted vault and places its native reference in the auth profile, and chat and every other part read it from there and nowhere else. A key in an environment variable is not read either; the Accounts page imports one with one click.

A key in a header is retired the same way: a provider's or a model's header named for a credential (`api-key`, `Authorization`, `x-api-key`) is refused and removed on load. An Azure endpoint gets its connection's key in its `api-key` header on every call, so set nothing there.

Non-secret custom-provider `headers` can still be set on the connection. The
native `{source:"vault",provider:"player-one",id}` SecretRef governs other config
secrets such as channel tokens and plugin keys. ENV, file and exec remain explicit
external adapters and legacy migration inputs. See `config-secrets`.

## `bedrockDiscovery`

How Amazon Bedrock uses the host's own AWS credentials. Bedrock's models are the curated catalogue's `amazon-bedrock` rows; nothing is discovered any more. Only two fields do anything:

- `enabled`: `true` lists Bedrock on an instance role or a default profile read from `~/.aws`, which the environment does not show; `false` turns host credentials off. Unset, Bedrock is listed when the environment carries an AWS credential.
- `region`: the region for host credentials, ahead of `AWS_REGION`, `AWS_DEFAULT_REGION` and the region of the profile `AWS_PROFILE` names (us-east-1 when none is set). The models are listed for it and every request goes to it. A Bedrock API key connected under Providers uses the region it was connected in instead.

`providerFilter[]`, `refreshInterval`, `defaultContextWindow` and `defaultMaxTokens` are accepted and ignored. A Bedrock API key never goes here: connect it with the `providers` tool (`provider: "amazon-bedrock"`, `region` one of `us-east-1`, `us-east-2`, `us-west-2`).

## Common writes -- now the `providers` tool, not this section

Adding a provider, discovering its models, adding a model, and setting an API
key are all the `providers` tool's job now. It writes the providers store and
native vault references in auth profiles, runs live discovery, and keeps
credentials out of config:

- `providers available` -- the connectable catalogue (every installed provider
  type plus a "custom" option).
- `providers connect` -- a KNOWN brand from a key alone (models come from the
  curated catalogue); or a CUSTOM endpoint with `name` + `baseUrl` (+ `apiType`),
  saved with discovery on so its model list stays live. `discover` FIRST to show
  the live ids -- never hand-type them or ask the operator for a list.
- `providers set_order` -- shows each pool's account order for a provider, and
  gives the `routing` `update_pool` call that changes it (it writes nothing).
- `providers disconnect` -- remove a provider, its auth binding and its managed
  vault item. Never hand-edit `auth-profiles.json` or `models.json`.

OAuth / subscription sign-in (Claude, ChatGPT, xAI) is browser-only and the
operator's to do. Full detail: `ui-providers`, `heal-models-providers`.

Do NOT `site_admin` a provider/model/apiKey into `models.providers.*`: for
curated brands the overlay owns the row (`models: []`), for custom providers the
`providers` tool owns it, and an inline `apiKey` is a misconfiguration to flag.

## What restarts

Provider/model changes apply on next reload. Hybrid reload mode tries to apply hot first; provider catalog changes generally trigger a restart so model discovery re-runs.

## If you broke it

If the runtime is now in a restart loop after your write, the log will print:

```
Config invalid
File: 1p.json
Problem:
  - models.providers.<id>.api: Invalid option: expected one of ...
  - models.providers.<id>.models.0.<field>: Unrecognized key: "<key>"
```

Recovery is out-of-band (shell on the host -- you cannot do it from chat). See the parent `config-safety` skill's Recovery section.
