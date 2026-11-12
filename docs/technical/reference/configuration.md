# Configuration keys

Every top-level section of an installation's configuration file and the keys under it. For where the file lives, how it loads and who may write it, read [Configuration](../runtime/configuration.md).

On a fresh install the file is `1p.json` in the state directory, which is `~/.1p` unless `PLAYER_ONE_STATE_DIR` says otherwise. It is JSON5, and it is validated against a strict schema on every load: an unknown key or an out-of-range value stops the runtime starting, so a key not listed here is a load failure rather than a setting that is ignored. Keys under `plugins.entries.<id>.config` belong to the extension that declares them and are validated against that extension's own schema, so they are not listed here; the same is true of the per-channel keys under `channels.<id>`.

Setting a value is agent first: ask the assistant, which calls the same runtime methods the Admin pages call. Admin > Runtime (`/admin/gateway`) is where the result is checked.

## How to read the tables

| Column | What it holds |
|---|---|
| Key | The dotted path from the root of the document. `[]` is an array element, `*` is any key in a map. |
| Type | The type the schema accepts. A backticked list is a closed enum: any other value fails validation. `SecretRef` is the `{source, provider, id}` reference described on [Vault](../subsystems/vault.md). |
| Default | The value the schema declares, or the value the field help states. Blank means the schema declares none and the runtime's fallback is applied in code. |
| Meaning | The first sentence of the field help carried in the schema. Blank means the schema carries no help for that key. |
| Applies | What happens after the write lands. |

The Applies column has three values, decided by `runtime/src/gateway/config-reload-plan.ts` from the paths a write changed.

| Value | What happens |
|---|---|
| hot | Applied in the running process. The plan restarts or reconfigures the one component that reads the key, such as the hook loader, the model catalogue, a channel connection or the resource monitor. |
| next read | No reload action is scheduled. The in-process snapshot is replaced, so anything that consults the config on each use picks the value up; anything that captured it at startup does not. |
| restart | The runtime is restarted, with a sentinel recording why. Any path with no matching rule also restarts, which is the safe default for a key nobody has classified. |

`gateway.reload.mode` governs the whole mechanism. `off` applies nothing until the next start, `restart` restarts on any change, `hot` refuses to restart and logs the paths it ignored, and the default behaviour applies what it can in process and restarts for the rest.

## Sections

| Section | Governs |
|---|---|
| [`acp`](#acp) | Defaults for agents that run on an external ACP harness rather than the built-in runtime: dispatch, backend, allowed agents and how harness output is projected into the transcript. |
| [`agents`](#agents) | The agent roster: the fallback agent id, the defaults every agent inherits, and one entry per agent. Model selection has moved to the Model Router, so the `model` keys here are migrated and unread. |
| [`approvals`](#approvals) | Where an exec approval request is delivered and who may answer it. |
| [`audio`](#audio) | Transcription of inbound audio, including the command that runs it. |
| [`auth`](#auth) | Provider auth profile references and the cooldown applied after a billing failure. The profiles themselves and their order are managed in `auth-profiles.json` beside the agent by the `providers` tool and Admin > Providers (`/admin/providers`), so the keys here are the tuning surface rather than the place accounts are added. |
| [`bindings`](#bindings) | Routing rules that map inbound traffic to one agent, plus ACP-typed and delivery bindings. |
| [`broadcast`](#broadcast) | Fan-out of one outbound message to several destinations. |
| [`browser`](#browser) | Managed browser launch and attachment, per-profile routing, and the fetch policy that browser tools obey. |
| [`canvasHost`](#canvashost) | The hosted-page surface an agent publishes interactive pages to. |
| [`channels`](#channels) | Per-provider messaging and email connections. This is the one section where strict validation is relaxed, because each channel extension brings its own schema. |
| [`cli`](#cli) | Presentation of local command output, such as the startup banner. |
| [`commands`](#commands) | Which chat commands are available and how they are surfaced. |
| [`cron`](#cron) | Scheduled jobs and their retention. |
| [`diagnostics`](#diagnostics) | Targeted tracing, OpenTelemetry export, cache tracing and debug flags. |
| [`discovery`](#discovery) | How this installation advertises and finds other nodes on the network. |
| [`env`](#env) | Environment import from the login shell and explicit variable injection into the runtime process. |
| [`gateway`](#gateway) | The runtime's own listener: bind mode, port, TLS, authentication, Control UI, HTTP endpoints, nodes, push and reload behaviour. The most dangerous section to edit, because a wrong bind or auth value locks every client out. |
| [`hooks`](#hooks) | Inbound webhook and event mappings, mail push subscriptions, and typed handler modules loaded from disk. |
| [`logging`](#logging) | Log level, output style and destination, and the redaction applied to logged values. |
| [`mcp`](#mcp) | Global MCP server definitions that the embedded runner and other adapters consume. |
| [`media`](#media) | Naming and retention of inbound media files. |
| [`memory`](#memory) | Which memory engine serves the memory tools. |
| [`messages`](#messages) | The outbound message envelope: chunking, queueing, typing indicators, acknowledgement reactions and spoken output. |
| [`meta`](#meta) | Provenance stamps written by the runtime on every config write. System managed; do not hand-edit. |
| [`models`](#models) | The provider catalogue and model definitions still expressed in config. Connections and key material live in the providers store and the vault, and are overlaid here for older readers. |
| [`nodeHost`](#nodehost) | Which local capabilities this node exposes to other nodes. |
| [`plugins`](#plugins) | Extension enablement, allow and deny lists, load paths, plugin-managed slots and per-plugin config payloads. |
| [`resources`](#resources) | Host resource monitoring: what is sampled, the thresholds that raise a warning, and what the runtime does when one is crossed. |
| [`secrets`](#secrets) | The secret provider adapters a `SecretRef` can name. Each entry under `secrets.providers` is one of three shapes, chosen by its `source`: `env` with an `allowlist`, `file` with a `path` and `mode`, or `exec` with a `command`, `args` and its own limits. The native vault provider needs no entry here. |
| [`session`](#session) | How conversations are scoped, when they reset, and the maintenance that runs over stored sessions. |
| [`skills`](#skills) | Skill discovery directories, the bundled-skill allowlist, load limits and per-skill configuration. |
| [`talk`](#talk) | Voice mode: the voice, the model behind it, and how a spoken turn is ended. |
| [`tools`](#tools) | Global tool policy: what is allowed and denied, exec policy, subagents, sandboxing, loop detection and filesystem scope. |
| [`ui`](#ui) | Accent colour and assistant presentation in the web UI. |
| [`update`](#update) | The update channel and the checks that run at startup. |
| [`web`](#web) | The web surface this installation serves. The WhatsApp extension claims `web` as its reload prefix, so these keys apply hot while that extension is loaded and force a restart when it is not. |
| [`wizard`](#wizard) | State recorded by the last guided setup run. System managed; do not hand-edit. |

## acp

Defaults for agents that run on an external ACP harness rather than the built-in runtime: dispatch, backend, allowed agents and how harness output is projected into the transcript.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `acp.allowedAgents` | string[] |  | Allowlist of ACP target agent ids permitted for ACP runtime sessions. | restart |
| `acp.backend` | string |  | Default ACP runtime backend id (for example: acpx). | restart |
| `acp.defaultAgent` | string |  | Fallback ACP target agent id used when ACP spawns do not specify an explicit target. | restart |
| `acp.dispatch` | object |  |  | restart |
| `acp.dispatch.enabled` | boolean | `true` | Independent dispatch gate for ACP session turns. | restart |
| `acp.enabled` | boolean |  | Global ACP feature gate. Keep disabled unless ACP runtime + policy are configured. | restart |
| `acp.maxConcurrentSessions` | integer |  | Maximum concurrently active ACP sessions across this runtime process. | restart |
| `acp.runtime` | object |  |  | restart |
| `acp.runtime.installCommand` | string |  | Optional operator install/setup command shown by `/acp install` and `/acp doctor` when ACP backend wiring is missing. | restart |
| `acp.runtime.ttlMinutes` | integer |  | Idle runtime TTL in minutes for ACP session workers before eligible cleanup. | restart |
| `acp.stream` | object |  | ACP streaming projection controls for chunk sizing, metadata visibility, and deduped delivery behavior. | restart |
| `acp.stream.coalesceIdleMs` | integer |  | Coalescer idle flush window in milliseconds for ACP streamed text before block replies are emitted. | restart |
| `acp.stream.deliveryMode` | `live` \| `final_only` |  | ACP delivery style: live streams projected output incrementally, final_only buffers all projected ACP output until terminal turn events. | restart |
| `acp.stream.hiddenBoundarySeparator` | `none` \| `space` \| `newline` \| `paragraph` |  | Separator inserted before next visible assistant text when hidden ACP tool lifecycle events occurred (none\|space\|newline\|paragraph). | restart |
| `acp.stream.maxChunkChars` | integer |  | Maximum chunk size for ACP streamed block projection before splitting into multiple block replies. | restart |
| `acp.stream.maxOutputChars` | integer |  | Maximum assistant output characters projected per ACP turn before truncation notice is emitted. | restart |
| `acp.stream.maxSessionUpdateChars` | integer |  | Maximum characters for projected ACP session/update lines (tool/status updates). | restart |
| `acp.stream.repeatSuppression` | boolean |  | When true (default), suppress repeated ACP status/tool projection lines in a turn while keeping raw ACP events unchanged. | restart |
| `acp.stream.tagVisibility` | record of boolean |  | Per-sessionUpdate visibility overrides for ACP projection (for example usage_update, available_commands_update). | restart |

## agents

The agent roster: the fallback agent id, the defaults every agent inherits, and one entry per agent. Model selection has moved to the Model Router, so the `model` keys here are migrated and unread.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `agents.default` | string |  |  | next read |
| `agents.defaults` | object |  | Shared default settings inherited by agents unless overridden per entry in agents.list. | next read |
| `agents.defaults.blockStreamingBreak` | `text_end` \| `message_end` |  |  | next read |
| `agents.defaults.blockStreamingChunk` | object |  |  | next read |
| `agents.defaults.blockStreamingCoalesce` | object |  |  | next read |
| `agents.defaults.blockStreamingDefault` | `off` \| `on` |  |  | next read |
| `agents.defaults.bootstrapMaxChars` | integer | `25000` | Max characters of each workspace bootstrap file (ROLE.md, and AGENTS.md for sandboxed agents) injected into the system prompt. The default is the instruction prompt limit (`INSTRUCTION_PROMPT_MAX_CHARS`), so these files are cut where ALL-AGENTS.md, PROJECT-AGENTS.md and AGENTS.md are. A longer file keeps its first 80% and last 20% of this limit with the gap marked, a line above it tells the agent what is missing, and the gateway logs `evt=instructions.cut` once per file size; the agent page shows the same warning (#865). | next read |
| `agents.defaults.bootstrapPromptTruncationWarning` | `off` \| `once` \| `always` |  | Inject agent-visible warning text when bootstrap files are truncated: "off", "once" (default), or "always". | next read |
| `agents.defaults.bootstrapTotalMaxChars` | integer | `150000` | Max total characters across all injected workspace bootstrap files. | next read |
| `agents.defaults.cliBackends` | record of object |  | Optional CLI backends for text-only fallback. | next read |
| `agents.defaults.compaction` | object |  | Compaction tuning for when context nears token limits, including history share and reserve headroom. | next read |
| `agents.defaults.compaction.checkpointOutputAllowanceTokens` | integer | `10000 tokens` | Soft output target for the durable continuation checkpoint. | next read |
| `agents.defaults.compaction.identifierInstructions` | string |  | Custom identifier-preservation instruction text used when identifierPolicy="custom". | next read |
| `agents.defaults.compaction.identifierPolicy` | `strict` \| `off` \| `custom` |  | Identifier-preservation policy for compaction summaries: "strict" prepends built-in opaque-identifier retention guidance (default), "off" disables this prefix, and "custom" uses identifierInstructions. | next read |
| `agents.defaults.compaction.keepRecentTokens` | integer |  | Minimum token budget preserved from the most recent conversation window during compaction (safeguard default: 5000). | next read |
| `agents.defaults.compaction.maxHistoryShare` | number |  | Maximum fraction of total context budget allowed for retained history after compaction (range 0.1-0.9). | next read |
| `agents.defaults.compaction.mode` | `default` \| `safeguard` |  | Compaction strategy mode: "default" uses baseline behavior, while "safeguard" applies stricter guardrails to preserve recent context. | next read |
| `agents.defaults.compaction.model` | string |  | Deprecated compatibility key. | next read |
| `agents.defaults.compaction.openaiServerCompaction` | boolean | `false` | Explicitly enables OpenAI Responses server-side compaction for managed sessions. | next read |
| `agents.defaults.compaction.postCompactionSections` | string[] |  | AGENTS.md H2/H3 section names re-injected after compaction so the agent reruns critical startup guidance. | next read |
| `agents.defaults.compaction.postIndexSync` | `off` \| `async` \| `await` | `"async"` | Controls post-compaction session memory reindex mode: "off", "async", or "await". | next read |
| `agents.defaults.compaction.qualityGuard` | object |  | Optional quality-audit retry settings for safeguard compaction summaries. | next read |
| `agents.defaults.compaction.qualityGuard.enabled` | boolean |  | Enables summary quality audits and regeneration retries for safeguard compaction. | next read |
| `agents.defaults.compaction.qualityGuard.maxRetries` | integer |  | Maximum number of regeneration retries after a failed safeguard summary quality audit. | next read |
| `agents.defaults.compaction.recentTurnsPreserve` | integer | `3` | Number of most recent user/assistant turns represented as bounded excerpts outside safeguard summarization. | next read |
| `agents.defaults.compaction.reportInstructions` | string |  | Optional operator-owned content template for searchable compaction history summaries (maximum 4,000 characters). | next read |
| `agents.defaults.compaction.reportOutputAllowanceTokens` | integer | `15000 tokens` | Soft output target for the searchable compaction history summary. | next read |
| `agents.defaults.compaction.reserveTokens` | integer |  | Token headroom reserved for reply generation and tool output after compaction runs. | next read |
| `agents.defaults.compaction.reserveTokensFloor` | integer |  | Minimum floor enforced for reserveTokens in Pi compaction paths (0 disables the floor guard). | next read |
| `agents.defaults.compaction.timeoutSeconds` | integer | `900` | Maximum time in seconds allowed for a single compaction operation before it is aborted. | next read |
| `agents.defaults.compaction.triggerTokens` | integer |  | Optional projected-input token threshold for Player One-owned compaction. | next read |
| `agents.defaults.compaction.truncateAfterCompaction` | boolean |  | Deprecated compatibility key. | next read |
| `agents.defaults.contextTokens` | integer |  |  | next read |
| `agents.defaults.elevatedDefault` | `off` \| `on` \| `ask` \| `full` |  |  | next read |
| `agents.defaults.embeddedPi` | object |  | Embedded Pi runner hardening controls for how workspace-local Pi settings are trusted and applied in Player One sessions. | next read |
| `agents.defaults.embeddedPi.projectSettingsPolicy` | `trusted` \| `sanitize` \| `ignore` |  | How embedded Pi handles workspace-local `.pi/config/settings.json`: "sanitize" (default) strips shellPath/shellCommandPrefix, "ignore" disables project settings entirely, and "trusted" applies project settings as-is. | next read |
| `agents.defaults.envelopeElapsed` | `on` \| `off` |  | Include elapsed time in message envelopes ("on" or "off"). | next read |
| `agents.defaults.envelopeTimestamp` | `on` \| `off` |  | Include absolute timestamps in message envelopes ("on" or "off"). | next read |
| `agents.defaults.envelopeTimezone` | string |  | Timezone for message envelopes: "utc" pins UTC; any other value prints the operator's zone (their contact card) for their own agents and UTC for the rest, never the host's. | next read |
| `agents.defaults.heartbeat` | object |  |  | next read |
| `agents.defaults.humanDelay` | object |  |  | next read |
| `agents.defaults.humanDelay.maxMs` | integer | `2500` | Maximum delay in ms for custom humanDelay. | next read |
| `agents.defaults.humanDelay.minMs` | integer | `800` | Minimum delay in ms for custom humanDelay. | next read |
| `agents.defaults.humanDelay.mode` | `off` \| `natural` \| `custom` |  | Delay style for block replies ("off", "natural", "custom"). | next read |
| `agents.defaults.imageGenerationModel` | string \| object |  |  | next read |
| `agents.defaults.imageGenerationModel.fallbacks` | string[] |  | Ordered fallback image-generation models (provider/model). | next read |
| `agents.defaults.imageGenerationModel.primary` | string |  | Optional image-generation model (provider/model) used by the shared image generation capability. | next read |
| `agents.defaults.imageMaxDimensionPx` | integer | `1200` | Max image side length in pixels when sanitizing transcript/tool-result image payloads. | next read |
| `agents.defaults.imageModel` | string \| object |  |  | next read |
| `agents.defaults.imageModel.fallbacks` | string[] |  | Ordered fallback image models (provider/model). | next read |
| `agents.defaults.imageModel.primary` | string |  | Optional image model (provider/model) used when the primary model lacks image input. | next read |
| `agents.defaults.maxConcurrent` | integer |  |  | next read |
| `agents.defaults.maxConcurrentTurns` | integer |  |  | next read |
| `agents.defaults.mediaMaxMb` | number |  |  | next read |
| `agents.defaults.memorySearch` | object |  | Vector search over MEMORY.md and memory/*.md (per-agent overrides supported). | next read |
| `agents.defaults.memorySearch.cache.enabled` | boolean | `true` | Caches computed chunk embeddings in SQLite so reindexing and incremental updates run faster. | next read |
| `agents.defaults.memorySearch.cache.maxEntries` | integer |  | Sets a best-effort upper bound on cached embeddings kept in SQLite for memory search. | next read |
| `agents.defaults.memorySearch.chunking.overlap` | integer |  | Token overlap between adjacent memory chunks to preserve context continuity near split boundaries. | next read |
| `agents.defaults.memorySearch.chunking.tokens` | integer |  | Chunk size in tokens used when splitting memory sources before embedding/indexing. | next read |
| `agents.defaults.memorySearch.enabled` | boolean |  | Master toggle for memory search indexing and retrieval behavior on this agent profile. | next read |
| `agents.defaults.memorySearch.experimental.sessionMemory` | boolean |  | Indexes session transcripts into memory search so responses can reference prior chat turns. | next read |
| `agents.defaults.memorySearch.extraPaths` | string[] |  | Adds extra directories or.md files to the memory index beyond default memory files. | next read |
| `agents.defaults.memorySearch.fallback` | `openai` \| `gemini` \| `local` \| `voyage` \| `mistral` \| `perplexity` \| `ollama` \| `none` |  | Backup provider used when primary embeddings fail: "openai", "gemini", "voyage", "mistral", "perplexity", "ollama", "local", or "none". | next read |
| `agents.defaults.memorySearch.local.modelPath` | string |  | Specifies the local embedding model source for local memory search, such as a GGUF file path or `hf:` URI. | next read |
| `agents.defaults.memorySearch.model` | string |  | Embedding model override used by the selected memory provider when a non-default model is required. | next read |
| `agents.defaults.memorySearch.multimodal` | object |  | Optional multimodal memory settings for indexing image and audio files from configured extra paths. | next read |
| `agents.defaults.memorySearch.multimodal.enabled` | boolean |  | Enables image/audio memory indexing from extraPaths. | next read |
| `agents.defaults.memorySearch.multimodal.maxFileBytes` | integer |  | Sets the maximum bytes allowed per multimodal file before it is skipped during memory indexing. | next read |
| `agents.defaults.memorySearch.multimodal.modalities` | `image` \| `audio` \| `all`[] |  | Selects which multimodal file types are indexed from extraPaths: "image", "audio", or "all". | next read |
| `agents.defaults.memorySearch.outputDimensionality` | integer |  | Gemini embedding-2 only: chooses the output vector size for memory embeddings. | next read |
| `agents.defaults.memorySearch.provider` | `openai` \| `local` \| `gemini` \| `voyage` \| `mistral` \| `perplexity` \| `ollama` |  | Selects the embedding backend used to build/query memory vectors: "openai", "gemini", "voyage", "mistral", "perplexity", "ollama", or "local". | next read |
| `agents.defaults.memorySearch.query.hybrid.candidateMultiplier` | integer | `4` | Expands the candidate pool before reranking. | next read |
| `agents.defaults.memorySearch.query.hybrid.enabled` | boolean |  | Combines BM25 keyword matching with vector similarity for better recall on mixed exact + semantic queries. | next read |
| `agents.defaults.memorySearch.query.hybrid.mmr.enabled` | boolean |  | Adds MMR reranking to diversify results and reduce near-duplicate snippets in a single answer window. | next read |
| `agents.defaults.memorySearch.query.hybrid.mmr.lambda` | number |  | Sets MMR relevance-vs-diversity balance (0 = most diverse, 1 = most relevant, default: 0.7). | next read |
| `agents.defaults.memorySearch.query.hybrid.temporalDecay.enabled` | boolean |  | Applies recency decay so newer memory can outrank older memory when scores are close. | next read |
| `agents.defaults.memorySearch.query.hybrid.temporalDecay.halfLifeDays` | integer |  | Controls how fast older memory loses rank when temporal decay is enabled (half-life in days, default: 30). | next read |
| `agents.defaults.memorySearch.query.hybrid.textWeight` | number |  | Controls how strongly BM25 keyword relevance influences hybrid ranking (0-1). | next read |
| `agents.defaults.memorySearch.query.hybrid.vectorWeight` | number |  | Controls how strongly semantic similarity influences hybrid ranking (0-1). | next read |
| `agents.defaults.memorySearch.query.maxResults` | integer |  | Maximum number of memory hits returned from search before downstream reranking and prompt injection. | next read |
| `agents.defaults.memorySearch.query.minScore` | number |  | Minimum relevance score threshold for including memory results in final recall output. | next read |
| `agents.defaults.memorySearch.remote.apiKey` | string \| SecretRef |  | Supplies a dedicated API key for remote embedding calls used by memory indexing and query-time embeddings. | next read |
| `agents.defaults.memorySearch.remote.baseUrl` | string |  | Overrides the embedding API endpoint, such as an OpenAI-compatible proxy or custom Gemini base URL. | next read |
| `agents.defaults.memorySearch.remote.batch.concurrency` | integer | `2` | Limits how many embedding batch jobs run at the same time during indexing. | next read |
| `agents.defaults.memorySearch.remote.batch.enabled` | boolean |  | Enables provider batch APIs for embedding jobs when supported (OpenAI/Gemini), improving throughput on larger index runs. | next read |
| `agents.defaults.memorySearch.remote.batch.pollIntervalMs` | integer | `2000` | Controls how often the system polls provider APIs for batch job status in milliseconds. | next read |
| `agents.defaults.memorySearch.remote.batch.timeoutMinutes` | integer | `60` | Sets the maximum wait time for a full embedding batch operation in minutes. | next read |
| `agents.defaults.memorySearch.remote.batch.wait` | boolean |  | Waits for batch embedding jobs to fully finish before the indexing operation completes. | next read |
| `agents.defaults.memorySearch.remote.headers` | record of string |  | Adds custom HTTP headers to remote embedding requests, merged with provider defaults. | next read |
| `agents.defaults.memorySearch.sources` | `memory` \| `sessions`[] |  | Chooses which sources are indexed: "memory" reads MEMORY.md + memory files, and "sessions" includes transcript history. | next read |
| `agents.defaults.memorySearch.store.path` | string |  | Sets where the SQLite memory index is stored on disk for each agent. | next read |
| `agents.defaults.memorySearch.store.vector.enabled` | boolean | `true` | Enables the sqlite-vec extension used for vector similarity queries in memory search. | next read |
| `agents.defaults.memorySearch.store.vector.extensionPath` | string |  | Overrides the auto-discovered sqlite-vec extension library path (`.dylib`, `.so`, or `.dll`). | next read |
| `agents.defaults.memorySearch.sync.onSearch` | boolean |  | Uses lazy sync by scheduling reindex on search after content changes are detected. | next read |
| `agents.defaults.memorySearch.sync.onSessionStart` | boolean |  | Triggers a memory index sync when a session starts so early turns see fresh memory content. | next read |
| `agents.defaults.memorySearch.sync.sessions.deltaBytes` | integer | `100000` | Requires at least this many newly appended bytes before session transcript changes trigger reindex. | next read |
| `agents.defaults.memorySearch.sync.sessions.deltaMessages` | integer | `50` | Requires at least this many appended transcript messages before reindex is triggered. | next read |
| `agents.defaults.memorySearch.sync.sessions.postCompactionForce` | boolean | `true` | Forces a session memory-search reindex after compaction-triggered transcript updates. | next read |
| `agents.defaults.memorySearch.sync.watch` | boolean |  | Watches memory files and schedules index updates from file-change events (chokidar). | next read |
| `agents.defaults.memorySearch.sync.watchDebounceMs` | integer |  | Debounce window in milliseconds for coalescing rapid file-watch events before reindex runs. | next read |
| `agents.defaults.model` | string \| object |  |  | hot |
| `agents.defaults.model.fallbacks` | string[] |  | Ordered fallback models (provider/model). | hot |
| `agents.defaults.model.primary` | string |  | Primary model (provider/model). | hot |
| `agents.defaults.models` | record of object |  | Configured model catalog (keys are full provider/model IDs). | hot |
| `agents.defaults.pdfMaxBytesMb` | number | `10` | Maximum PDF file size in megabytes for the PDF tool. | next read |
| `agents.defaults.pdfMaxPages` | integer | `20` | Maximum number of PDF pages to process for the PDF tool. | next read |
| `agents.defaults.pdfModel` | string \| object |  |  | next read |
| `agents.defaults.pdfModel.fallbacks` | string[] |  | Ordered fallback PDF models (provider/model). | next read |
| `agents.defaults.pdfModel.primary` | string | `imageModel` | Optional PDF model (provider/model) for the PDF analysis tool. | next read |
| `agents.defaults.repoRoot` | string |  | Optional repository root shown in the system prompt runtime line (overrides auto-detect). | next read |
| `agents.defaults.sandbox` | object |  |  | next read |
| `agents.defaults.sandbox.browser.cdpSourceRange` | string |  | Optional CIDR allowlist for container-edge CDP ingress (for example 172.21.0.1/32). | next read |
| `agents.defaults.sandbox.browser.network` | string | `player-one-sandbox-browser` | Docker network for sandbox browser containers. | next read |
| `agents.defaults.sandbox.docker.dangerouslyAllowContainerNamespaceJoin` | boolean |  | DANGEROUS break-glass override that allows sandbox Docker network mode container:<id>. | next read |
| `agents.defaults.sandbox.ssh.certificateData` | string \| SecretRef |  |  | next read |
| `agents.defaults.sandbox.ssh.identityData` | string \| SecretRef |  |  | next read |
| `agents.defaults.sandbox.ssh.knownHostsData` | string \| SecretRef |  |  | next read |
| `agents.defaults.sandbox.uploadQuotaMb` | integer | `512` | Ceiling in MB for the files a sandboxed agent's chats send it, over all its chats together, with at most 500 files; one chat may hold a quarter of each. Each chat keeps its files in its own folder and sees only those; a file past a ceiling is refused and nothing is deleted to make room. | next read |
| `agents.defaults.sentry` | object |  |  | hot |
| `agents.defaults.sentry.directPolicy` | `allow` \| `block` |  | Controls whether sentry delivery may target direct/DM chats: "allow" (default) permits DM delivery and "block" suppresses direct-target sends. | hot |
| `agents.defaults.sentry.suppressToolErrorWarnings` | boolean |  | Suppress tool error warning payloads during sentry runs. | hot |
| `agents.defaults.skipBootstrap` | boolean |  |  | next read |
| `agents.defaults.subagents` | object |  |  | next read |
| `agents.defaults.thinkingDefault` | `off` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` \| `adaptive` |  |  | next read |
| `agents.defaults.timeFormat` | `auto` \| `12` \| `24` |  |  | next read |
| `agents.defaults.timeoutSeconds` | integer |  |  | next read |
| `agents.defaults.typingIntervalSeconds` | integer |  |  | next read |
| `agents.defaults.typingMode` | `never` \| `instant` \| `thinking` \| `message` |  |  | next read |
| `agents.defaults.userTimezone` | string |  |  | next read |
| `agents.defaults.verboseDefault` | `off` \| `on` \| `full` |  |  | next read |
| `agents.defaults.workspace` | string |  | Default workspace path exposed to agent runtime tools for filesystem context and repo-aware behavior. | next read |
| `agents.list` | object[] |  | Explicit list of configured agents with IDs and optional overrides for model, tools, identity, and workspace. | next read |
| `agents.list[].agentDir` | string |  |  | next read |
| `agents.list[].default` | boolean |  |  | next read |
| `agents.list[].emoji` | string |  |  | next read |
| `agents.list[].fastModeDefault` | boolean |  | Optional per-agent default for fast mode. | next read |
| `agents.list[].groupChat` | object |  |  | next read |
| `agents.list[].heartbeat` | object |  |  | next read |
| `agents.list[].humanDelay` | object |  |  | next read |
| `agents.list[].id` | string |  |  | next read |
| `agents.list[].identity` | object |  |  | next read |
| `agents.list[].identity.avatar` | string |  | Avatar image path (relative to the agent workspace only) or a remote URL/data URL. | next read |
| `agents.list[].memorySearch` | object |  |  | next read |
| `agents.list[].memorySearch.remote.apiKey` | string \| SecretRef |  |  | next read |
| `agents.list[].model` | string \| object |  |  | next read |
| `agents.list[].name` | string |  |  | next read |
| `agents.list[].params` | object |  |  | next read |
| `agents.list[].reasoningDefault` | `on` \| `off` \| `stream` |  | Optional per-agent default reasoning visibility (on\|off\|stream). | next read |
| `agents.list[].runtime` | object |  | Optional runtime descriptor for this agent. | next read |
| `agents.list[].runtime.acp` | object |  | ACP runtime defaults for this agent when runtime.type=acp. | next read |
| `agents.list[].runtime.acp.agent` | string |  | Optional ACP harness agent id to use for this Player One agent. | next read |
| `agents.list[].runtime.acp.backend` | string |  | Optional ACP backend override for this agent's ACP sessions (falls back to global acp.backend). | next read |
| `agents.list[].runtime.acp.cwd` | string |  | Optional default working directory for this agent's ACP sessions. | next read |
| `agents.list[].runtime.acp.mode` | `persistent` \| `oneshot` |  | Optional ACP session mode default for this agent (persistent or oneshot). | next read |
| `agents.list[].runtime.type` | `embedded` | `Player One runtime` | Runtime type for this agent: "embedded"   or "acp" (ACP harness defaults). | next read |
| `agents.list[].sandbox` | object |  |  | next read |
| `agents.list[].sandbox.browser.cdpSourceRange` | string |  | Per-agent override for CDP source CIDR allowlist. | next read |
| `agents.list[].sandbox.browser.network` | string |  | Per-agent override for sandbox browser Docker network. | next read |
| `agents.list[].sandbox.docker.dangerouslyAllowContainerNamespaceJoin` | boolean |  | Per-agent DANGEROUS override for container namespace joins in sandbox Docker network mode. | next read |
| `agents.list[].sandbox.ssh.certificateData` | string \| SecretRef |  |  | next read |
| `agents.list[].sandbox.ssh.identityData` | string \| SecretRef |  |  | next read |
| `agents.list[].sandbox.ssh.knownHostsData` | string \| SecretRef |  |  | next read |
| `agents.list[].sandbox.uploadQuotaMb` | integer |  | Per-agent override for the sandboxed agent's chat upload ceiling in MB. | next read |
| `agents.list[].sentry` | object |  |  | next read |
| `agents.list[].sentry.suppressToolErrorWarnings` | boolean |  | Suppress tool error warning payloads during sentry runs. | next read |
| `agents.list[].skills` | string[] |  | Optional allowlist of skills for this agent (omit = all skills; empty = no skills). | next read |
| `agents.list[].subagents` | object |  |  | next read |
| `agents.list[].thinkingDefault` | `off` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` \| `adaptive` |  | Optional per-agent default thinking level. | next read |
| `agents.list[].tools` | object |  |  | next read |
| `agents.list[].tools.alsoAllow` | string[] |  | Per-agent additive allowlist for tools on top of global and profile policy. | next read |
| `agents.list[].tools.byProvider` | record of object |  | Per-agent provider-specific tool policy overrides for channel-scoped capability control. | next read |
| `agents.list[].tools.profile` | `minimal` \| `coding` \| `messaging` \| `full` |  | Per-agent override for tool profile selection when one agent needs a different capability baseline. | next read |
| `agents.list[].workspace` | string |  |  | next read |

## approvals

Where an exec approval request is delivered and who may answer it.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `approvals.exec` | object |  | Groups exec-approval forwarding behavior including enablement, routing mode, filters, and explicit targets. | restart |
| `approvals.exec.agentFilter` | string[] |  | Optional allowlist of agent IDs eligible for forwarded approvals, for example `["primary", "ops-agent"]`. | restart |
| `approvals.exec.enabled` | boolean | `false` | Enables forwarding of exec approval requests to configured delivery destinations. | restart |
| `approvals.exec.mode` | `session` \| `targets` \| `both` |  | Controls where approval prompts are sent: "session" uses origin chat, "targets" uses configured targets, and "both" sends to both paths. | restart |
| `approvals.exec.sessionFilter` | string[] |  | Optional session-key filters matched as substring or regex-style patterns, for example `["discord:", "^agent:ops:"]`. | restart |
| `approvals.exec.targets` | object[] |  | Explicit delivery targets used when forwarding mode includes targets, each with channel and destination details. | restart |
| `approvals.exec.targets[].accountId` | string |  | Optional account selector for multi-account channel setups when approvals must route through a specific account context. | restart |
| `approvals.exec.targets[].channel` | string |  | Channel/provider ID used for forwarded approval delivery, such as discord, slack, or a plugin channel id. | restart |
| `approvals.exec.targets[].threadId` | string \| number |  | Optional thread/topic target for channels that support threaded delivery of forwarded approvals. | restart |
| `approvals.exec.targets[].to` | string |  | Destination identifier inside the target channel (channel ID, user ID, or thread root depending on provider). | restart |

## audio

Transcription of inbound audio, including the command that runs it.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `audio.transcription` | object |  | Command-based transcription settings for converting audio files into text before agent handling. | next read |
| `audio.transcription.command` | string[] |  | Executable + args used to transcribe audio (first token must be a safe binary/path), for example `["whisper-cli", "--model", "small", "{input}"]`. | next read |
| `audio.transcription.timeoutSeconds` | integer |  | Maximum time allowed for the transcription command to finish before it is aborted. | next read |

## auth

Provider auth profile references and the cooldown applied after a billing failure. The profiles themselves and their order are managed in `auth-profiles.json` beside the agent by the `providers` tool and Admin > Providers (`/admin/providers`), so the keys here are the tuning surface rather than the place accounts are added.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `auth.cooldowns` | object |  | Cooldown/backoff controls for temporary profile suppression after billing-related failures and retry windows. | hot |
| `auth.cooldowns.billingBackoffHours` | number | `5` | Base backoff (hours) when a profile fails due to billing/insufficient credits. | hot |
| `auth.cooldowns.billingBackoffHoursByProvider` | record of number |  | Optional per-provider overrides for billing backoff (hours). | hot |
| `auth.cooldowns.billingMaxHours` | number | `24` | Cap (hours) for billing backoff. | hot |
| `auth.cooldowns.failureWindowHours` | number | `24` | Failure window (hours) for backoff counters. | hot |
| `auth.order` | record of string[] |  | Ordered auth profile IDs per provider (used for automatic failover). | hot |
| `auth.order.*` | string[] |  |  | hot |
| `auth.profiles` | record of object |  | Named auth profiles (provider + mode + optional email). | hot |
| `auth.profiles.*` | object |  |  | hot |

## bindings

Routing rules that map inbound traffic to one agent, plus ACP-typed and delivery bindings.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `bindings[].acp` | object |  | Optional per-binding ACP overrides for bindings[].type=acp. | next read |
| `bindings[].acp.backend` | string |  | ACP backend override for this binding (falls back to agent runtime ACP backend, then global acp.backend). | next read |
| `bindings[].acp.cwd` | string |  | Working directory override for ACP sessions created from this binding. | next read |
| `bindings[].acp.label` | string |  | Human-friendly label for ACP status/diagnostics in this bound conversation. | next read |
| `bindings[].acp.mode` | `persistent` \| `oneshot` |  | ACP session mode override for this binding (persistent or oneshot). | next read |
| `bindings[].agentId` | string |  | Target agent ID that receives traffic when the corresponding binding match rule is satisfied. | next read |
| `bindings[].comment` | string |  |  | next read |
| `bindings[].destination` | object |  |  | next read |
| `bindings[].destination.accountId` | string |  |  | next read |
| `bindings[].destination.channel` | string |  |  | next read |
| `bindings[].destination.threadId` | string \| number |  |  | next read |
| `bindings[].destination.to` | string |  |  | next read |
| `bindings[].match` | object |  | Match rule object for deciding when a binding applies, including channel and optional account/peer constraints. | next read |
| `bindings[].match.accountId` | string |  | Optional account selector for multi-account channel setups so the binding applies only to one identity. | next read |
| `bindings[].match.channel` | string |  | Channel/provider identifier this binding applies to, such as `telegram`, `discord`, or a plugin channel ID. | next read |
| `bindings[].match.guildId` | string |  | Optional Discord-style guild/server ID constraint for binding evaluation in multi-server deployments. | next read |
| `bindings[].match.peer` | object |  | Optional peer matcher for specific conversations including peer kind and peer id. | next read |
| `bindings[].match.peer.id` | string |  | Conversation identifier used with peer matching, such as a chat ID, channel ID, or group ID from the provider. | next read |
| `bindings[].match.peer.kind` | `direct` \| `group` \| `channel` \| `dm` |  | Peer conversation type: "direct", "group", "channel", or legacy "dm" (deprecated alias for direct). | next read |
| `bindings[].match.roles` | string[] |  | Optional role-based filter list used by providers that attach roles to chat context. | next read |
| `bindings[].match.teamId` | string |  | Optional team/workspace ID constraint used by providers that scope chats under teams. | next read |
| `bindings[].projectId` | string |  |  | next read |
| `bindings[].sessionKey` | string |  |  | next read |
| `bindings[].type` | `route` |  | Binding kind. Use "route" (or omit for legacy route entries) for normal routing, and "acp" for persistent ACP conversation bindings. | next read |

## broadcast

Fan-out of one outbound message to several destinations.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `broadcast.*` | string[] |  | Per-source broadcast destination list where each key is a source peer ID and the value is an array of destination peer IDs. | restart |
| `broadcast.strategy` | `parallel` \| `sequential` |  | Delivery order for broadcast fan-out: "parallel" sends to all targets concurrently, while "sequential" sends one-by-one. | restart |

## browser

Managed browser launch and attachment, per-profile routing, and the fetch policy that browser tools obey.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `browser.attachOnly` | boolean |  | Restricts browser mode to attach-only behavior without starting local browser processes. | hot |
| `browser.cdpPortRangeStart` | integer |  | Starting local CDP port used for auto-allocated browser profile ports. | hot |
| `browser.cdpUrl` | string |  | Remote CDP websocket URL used to attach to an externally managed browser instance. | hot |
| `browser.color` | string |  | Default accent color used for browser profile/UI cues where colored identity hints are displayed. | hot |
| `browser.defaultProfile` | string |  | Default browser profile name selected when callers do not explicitly choose a profile. | hot |
| `browser.enabled` | boolean |  | Enables browser capability wiring in the runtime so browser tools and CDP-driven workflows can run. | hot |
| `browser.evaluateEnabled` | boolean |  | Enables browser-side evaluate helpers for runtime script evaluation capabilities where supported. | hot |
| `browser.executablePath` | string |  | Explicit browser executable path when auto-discovery is insufficient for your host environment. | hot |
| `browser.extraArgs` | string[] |  |  | hot |
| `browser.headless` | boolean |  | Forces browser launch in headless mode when the local launcher starts browser instances. | hot |
| `browser.idleFailsafe` | object |  | Controls automatic release of inactive managed browser sessions. | hot |
| `browser.idleFailsafe.enabled` | boolean | `true` | Enables idle and memory-pressure release of managed browser sessions. | hot |
| `browser.idleFailsafe.idleHours` | number | `6` | Hours of inactivity before a managed browser session is released. | hot |
| `browser.noSandbox` | boolean |  | Disables Chromium sandbox isolation flags for environments where sandboxing fails at runtime. | hot |
| `browser.profiles` | record of object |  | Named browser profile connection map used for explicit routing to CDP ports or URLs with optional metadata. | hot |
| `browser.profiles.*` | object |  |  | hot |
| `browser.profiles.*.attachOnly` | boolean |  | Per-profile attach-only override that skips local browser launch and only attaches to an existing CDP endpoint. | hot |
| `browser.profiles.*.cdpPort` | integer |  | Per-profile local CDP port used when connecting to browser instances by port instead of URL. | hot |
| `browser.profiles.*.cdpUrl` | string |  | Per-profile CDP websocket URL used for explicit remote browser routing by profile name. | hot |
| `browser.profiles.*.color` | string |  | Per-profile accent color for visual differentiation in dashboards and browser-related UI hints. | hot |
| `browser.profiles.*.driver` | `player-one` \| `existing-session` |  | Per-profile browser driver mode. | hot |
| `browser.profiles.*.userDataDir` | string |  | Per-profile Chromium user data directory for existing-session attachment through Chrome DevTools MCP. | hot |
| `browser.remoteCdpHandshakeTimeoutMs` | integer |  | Timeout in milliseconds for post-connect CDP handshake readiness checks against remote browser targets. | hot |
| `browser.remoteCdpTimeoutMs` | integer |  | Timeout in milliseconds for connecting to a remote CDP endpoint before failing the browser attach attempt. | hot |
| `browser.snapshotDefaults` | object |  | Default snapshot capture configuration used when callers do not provide explicit snapshot options. | hot |
| `browser.snapshotDefaults.mode` | `efficient` |  | Default snapshot extraction mode controlling how page content is transformed for agent consumption. | hot |
| `browser.ssrfPolicy` | object |  | Server-side request forgery guardrail settings for browser/network fetch paths that could reach internal hosts. | hot |
| `browser.ssrfPolicy.allowPrivateNetwork` | boolean |  | Legacy alias for browser.ssrfPolicy.dangerouslyAllowPrivateNetwork. | hot |
| `browser.ssrfPolicy.allowedHostnames` | string[] |  | Explicit hostname allowlist exceptions for SSRF policy checks on browser/network requests. | hot |
| `browser.ssrfPolicy.dangerouslyAllowPrivateNetwork` | boolean | `enabled` | Allows access to private-network address ranges from browser tooling.; disable to enforce strict public-only resolution checks. | hot |
| `browser.ssrfPolicy.hostnameAllowlist` | string[] |  | Legacy/alternate hostname allowlist field used by SSRF policy consumers for explicit host exceptions. | hot |
| `browser.watchdog` | object |  | Bounds every page action the browser control layer runs. | hot |
| `browser.watchdog.actionBudgetMs` | integer | `60000` | Budget in milliseconds for one page action when the caller supplies no deadline of its own, such as the HTTP control server. | hot |
| `browser.watchdog.enabled` | boolean | `true` | Enables the page-action watchdog and the managed-browser memory cap. | hot |
| `browser.watchdog.memoryCapMb` | integer | `2048` | Managed-browser private memory in MiB above which a page action is refused and the browser is recovered. | hot |

## canvasHost

The hosted-page surface an agent publishes interactive pages to.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `canvasHost.enabled` | boolean |  | Enables the canvas host server process and routes for serving canvas files. | restart |
| `canvasHost.liveReload` | boolean |  | Enables automatic live-reload behavior for canvas assets during development workflows. | restart |
| `canvasHost.port` | integer |  | TCP port used by the canvas host HTTP server when canvas hosting is enabled. | restart |
| `canvasHost.root` | string |  | Filesystem root directory served by canvas host for canvas content and static assets. | restart |

## channels

Per-provider messaging and email connections. This is the one section where strict validation is relaxed, because each channel extension brings its own schema.

Keys under `channels.<id>` are defined by the channel extension that owns the id, validated against that extension's own schema, and are therefore not in the generated base schema. `channels.defaults` and `channels.modelByChannel` are reserved keys that are not channel ids. The `config-channels` skill is the per-channel reference.

A change under `channels.discord`, `channels.email`, `channels.feishu`, `channels.googlechat`, `channels.irc`, `channels.line`, `channels.matrix`, `channels.mattermost`, `channels.msteams`, `channels.nextcloud-talk`, `channels.nostr`, `channels.signal`, `channels.slack`, `channels.synology-chat`, `channels.telegram`, `channels.tlon`, `channels.zalo`, `channels.zalouser` restarts that channel connection in place and leaves the rest of the runtime running. `channels.whatsapp` is the exception: it is a no-op prefix, because the WhatsApp extension watches `web` instead. A channel id whose extension declares no reload prefix falls through to a full restart.

## cli

Presentation of local command output, such as the startup banner.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `cli.banner` | object |  | CLI startup banner controls for title/version line and tagline style behavior. | restart |
| `cli.banner.taglineMode` | `random` \| `default` \| `off` |  | Controls tagline style in the CLI startup banner: "random" (default) picks from the rotating tagline pool, "default" always shows the neutral default tagline, and "off" hides tagline text while keeping the banner version line. | restart |

## commands

Which chat commands are available and how they are surfaced.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `commands.allowFrom` | record of string \| number[] |  | Defines elevated command allow rules by channel and sender for owner-level command surfaces. | restart |
| `commands.allowFrom.*` | string \| number[] |  |  | restart |
| `commands.bash` | boolean | `false` | Allow bash chat command (`!`; `/bash` alias) to run host shell commands. | restart |
| `commands.bashForegroundMs` | integer | `2000` | How long bash waits before backgrounding. | restart |
| `commands.config` | boolean | `false` | Allow /config chat command to read/write config on disk. | restart |
| `commands.debug` | boolean | `false` | Allow /debug chat command for runtime-only overrides. | restart |
| `commands.mcp` | boolean | `false` | Allow /mcp chat command to manage Player One MCP server config under mcp.servers. | restart |
| `commands.native` | boolean \| `auto` | `auto` | Registers native slash/menu commands with channels that support command registration (Discord, Slack, Telegram). | restart |
| `commands.nativeSkills` | boolean \| `auto` | `auto` | Registers native skill commands so users can invoke skills directly from provider command menus where supported. | restart |
| `commands.ownerAllowFrom` | string \| number[] |  | Explicit owner allowlist for owner-only tools/commands. | restart |
| `commands.ownerDisplay` | `raw` \| `hash` | `raw` | Controls how owner IDs are rendered in the system prompt. | restart |
| `commands.ownerDisplaySecret` | string |  | Optional secret used to HMAC hash owner IDs when ownerDisplay=hash. | restart |
| `commands.plugins` | boolean | `false` | Allow /plugins chat command to list discovered plugins and toggle plugin enablement in config. | restart |
| `commands.restart` | boolean | `True` | Allow /restart and runtime restart tool actions (default: true). | restart |
| `commands.text` | boolean |  | Enables text-command parsing in chat input in addition to native command surfaces where available. | restart |
| `commands.useAccessGroups` | boolean |  | Enforce access-group allowlists/policies for commands. | restart |

## cron

Scheduled jobs and their retention.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `cron.enabled` | boolean |  | Enables cron job execution for stored schedules managed by the gateway. | hot |
| `cron.failureAlert` | object |  |  | hot |
| `cron.failureAlert.accountId` | string |  |  | hot |
| `cron.failureAlert.after` | integer |  |  | hot |
| `cron.failureAlert.cooldownMs` | integer |  |  | hot |
| `cron.failureAlert.enabled` | boolean |  |  | hot |
| `cron.failureAlert.mode` | `announce` \| `webhook` |  |  | hot |
| `cron.failureDestination` | object |  |  | hot |
| `cron.failureDestination.accountId` | string |  |  | hot |
| `cron.failureDestination.channel` | string |  |  | hot |
| `cron.failureDestination.mode` | `announce` \| `webhook` |  |  | hot |
| `cron.failureDestination.to` | string |  |  | hot |
| `cron.maxConcurrentRuns` | integer |  | Limits how many cron jobs can execute at the same time when multiple schedules fire together. | hot |
| `cron.retry` | object |  | Overrides the default retry policy for one-shot jobs when they fail with transient errors (rate limit, overloaded, network, server_error). | hot |
| `cron.retry.backoffMs` | integer[] | `[30000` | Backoff delays in ms for each retry attempt. | hot |
| `cron.retry.maxAttempts` | integer | `3` | Max retries for one-shot jobs on transient errors before permanent disable. | hot |
| `cron.retry.retryOn` | `rate_limit` \| `overloaded` \| `network` \| `timeout` \| `server_error`[] |  | Error types to retry: rate_limit, overloaded, network, timeout, server_error. | hot |
| `cron.runLog` | object |  | Pruning controls for per-job cron run history files under `cron/runs/<jobId>.jsonl`, including size and line retention. | hot |
| `cron.runLog.keepLines` | integer | `2000` | How many trailing run-log lines to retain when a file exceeds maxBytes. | hot |
| `cron.runLog.maxBytes` | string \| number |  | Maximum bytes per cron run-log file before pruning rewrites to the last keepLines entries (for example `2mb`, default `2000000`). | hot |
| `cron.sessionRetention` | string \| `False` |  | Controls how long completed cron run sessions are kept before pruning (`24h`, `7d`, `1h30m`, or `false` to disable pruning; default: `24h`). | hot |
| `cron.store` | string |  | Path to the cron job store file used to persist scheduled jobs across restarts. | hot |
| `cron.webhook` | string |  | Deprecated legacy fallback webhook URL used only for old jobs with `notify=true`. | hot |
| `cron.webhookToken` | string \| SecretRef |  | Bearer token attached to cron webhook POST deliveries when webhook mode is used. | hot |

## diagnostics

Targeted tracing, OpenTelemetry export, cache tracing and debug flags.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `diagnostics.cacheTrace` | object |  | Cache-trace logging settings for observing cache decisions and payload context in embedded runs. | restart |
| `diagnostics.cacheTrace.enabled` | boolean | `false` | Log cache trace snapshots for embedded agent runs. | restart |
| `diagnostics.cacheTrace.filePath` | string | `$PLAYER_ONE_STATE_DIR/logs/cache-trace.jsonl` | JSONL output path for cache trace logs. | restart |
| `diagnostics.cacheTrace.includeMessages` | boolean | `true` | Include full message payloads in trace output. | restart |
| `diagnostics.cacheTrace.includePrompt` | boolean | `true` | Include prompt text in trace output. | restart |
| `diagnostics.cacheTrace.includeSystem` | boolean | `true` | Include system prompt in trace output. | restart |
| `diagnostics.enabled` | boolean |  | Master toggle for diagnostics instrumentation output in logs and telemetry wiring paths. | restart |
| `diagnostics.flags` | string[] |  | Enable targeted diagnostics logs by flag (e.g. ["telegram.http"]). | restart |
| `diagnostics.otel` | object |  | OpenTelemetry export settings for traces, metrics, and logs emitted by runtime components. | restart |
| `diagnostics.otel.enabled` | boolean |  | Enables OpenTelemetry export pipeline for traces, metrics, and logs based on configured endpoint/protocol settings. | restart |
| `diagnostics.otel.endpoint` | string |  | Collector endpoint URL used for OpenTelemetry export transport, including scheme and port. | restart |
| `diagnostics.otel.flushIntervalMs` | integer |  | Interval in milliseconds for periodic telemetry flush from buffers to the collector. | restart |
| `diagnostics.otel.headers` | record of string |  | Additional HTTP/gRPC metadata headers sent with OpenTelemetry export requests, often used for tenant auth or routing. | restart |
| `diagnostics.otel.logs` | boolean |  | Enable log signal export through OpenTelemetry in addition to local logging sinks. | restart |
| `diagnostics.otel.metrics` | boolean |  | Enable metrics signal export to the configured OpenTelemetry collector endpoint. | restart |
| `diagnostics.otel.protocol` | `http/protobuf` \| `grpc` |  | OTel transport protocol for telemetry export: "http/protobuf" or "grpc" depending on collector support. | restart |
| `diagnostics.otel.sampleRate` | number |  | Trace sampling rate (0-1) controlling how much trace traffic is exported to observability backends. | restart |
| `diagnostics.otel.serviceName` | string |  | Service name reported in telemetry resource attributes to identify this runtime in observability backends. | restart |
| `diagnostics.otel.traces` | boolean |  | Enable trace signal export to the configured OpenTelemetry collector endpoint. | restart |
| `diagnostics.stuckSessionWarnMs` | integer | `300000` | Milliseconds a running turn may go without progress (any provider, tool or lifecycle event) before it counts as stuck: the gateway logs a stuck-session warning and the chat shows a notice pointing at Stop. | next read |

## discovery

How this installation advertises and finds other nodes on the network.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `discovery.mdns` | object |  | mDNS discovery configuration group for local network advertisement and discovery behavior tuning. | restart |
| `discovery.mdns.mode` | `off` \| `minimal` \| `full` |  | mDNS broadcast mode ("minimal" default, "full" includes cliPath/sshPort, "off" disables mDNS). | restart |
| `discovery.wideArea` | object |  | Wide-area discovery configuration group for exposing discovery signals beyond local-link scopes. | restart |
| `discovery.wideArea.domain` | string |  | Optional unicast DNS-SD domain for wide-area discovery, such as player-one.internal. | restart |
| `discovery.wideArea.enabled` | boolean |  | Enables wide-area discovery signaling when your environment needs non-local runtime discovery. | restart |

## env

Environment import from the login shell and explicit variable injection into the runtime process.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `env.*` | string |  |  | restart |
| `env.shellEnv` | object |  | Shell environment import controls for loading variables from your login shell during startup. | restart |
| `env.shellEnv.enabled` | boolean |  | Enables loading environment variables from the user shell profile during startup initialization. | restart |
| `env.shellEnv.timeoutMs` | integer |  | Maximum time in milliseconds allowed for shell environment resolution before fallback behavior applies. | restart |
| `env.vars` | record of string |  | Explicit key/value environment variable overrides merged into runtime process environment for Player One. | restart |
| `env.vars.*` | string |  |  | restart |

## gateway

The runtime's own listener: bind mode, port, TLS, authentication, Control UI, HTTP endpoints, nodes, push and reload behaviour. The most dangerous section to edit, because a wrong bind or auth value locks every client out.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `gateway.allowRealIpFallback` | boolean |  | Enables x-real-ip fallback when x-forwarded-for is missing in proxy scenarios. | restart |
| `gateway.apiKeys` | object |  | API keys Player One makes itself rather than the operator on the API keys page. | next read |
| `gateway.apiKeys.seatKeys` | boolean | `false` | Let agents have a key made for a seat they hold on a machine, so a coding harness there takes its inference from this installation's LLM endpoint without signing in on that machine (default: false). | next read |
| `gateway.auth` | object |  | Authentication policy for runtime HTTP/WebSocket access including mode, credentials, trusted-proxy behavior, and rate limiting. | restart |
| `gateway.auth.allowTailscale` | boolean |  | Allows trusted Tailscale identity paths to satisfy runtime auth checks when configured. | restart |
| `gateway.auth.mode` | `none` \| `token` \| `password` \| `trusted-proxy` |  | Runtime auth mode: "none", "token", "password", or "trusted-proxy" depending on your edge architecture. | restart |
| `gateway.auth.password` | string \| SecretRef |  | Required for Tailscale funnel. | restart |
| `gateway.auth.rateLimit` | object |  | Login/auth attempt throttling controls to reduce credential brute-force risk at the runtime boundary. | restart |
| `gateway.auth.token` | string \| SecretRef |  | Required by default for runtime access (unless using Tailscale Serve identity); required for non-loopback binds. | restart |
| `gateway.auth.trustedProxy` | object |  | Trusted-proxy auth header mapping for upstream identity providers that inject user claims. | restart |
| `gateway.bind` | `auto` \| `lan` \| `loopback` \| `custom` \| `tailnet` |  | Network bind profile: "auto", "lan", "loopback", "custom", or "tailnet" to control interface exposure. | restart |
| `gateway.channelHealthCheckMinutes` | integer |  | Interval in minutes for automatic channel health probing and status updates. | hot |
| `gateway.channelMaxRestartsPerHour` | integer |  | Maximum number of health-monitor-initiated channel restarts allowed within a rolling one-hour window. | hot |
| `gateway.channelStaleEventThresholdMinutes` | integer |  | How many minutes a connected channel can go without receiving any event before the health monitor treats it as a stale socket and triggers a restart. | hot |
| `gateway.controlUi` | object |  | Control UI hosting settings including enablement, pathing, and browser-origin/auth hardening behavior. | restart |
| `gateway.controlUi.allowInsecureAuth` | boolean |  | Loosens strict browser auth checks for Control UI so a plain-HTTP or LAN operator session can authenticate with the runtime token. | restart |
| `gateway.controlUi.allowedOrigins` | string[] |  | Allowed browser origins for Control UI/WebChat websocket connections (full origins only, e.g. https://control.example.com). The Sidekick browser extensions are admitted without an entry. | restart |
| `gateway.controlUi.basePath` | string |  | Optional URL prefix where the Control UI is served (e.g. /player-one). | restart |
| `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback` | boolean |  | Enables Host-header based origin fallback for Control UI/WebChat websocket checks. | restart |
| `gateway.controlUi.dangerouslyDisableDeviceAuth` | boolean |  | Disables Control UI device identity checks and relies on token/password only. | restart |
| `gateway.controlUi.enabled` | boolean |  | Enables serving the runtime Control UI from the runtime HTTP process when true. | restart |
| `gateway.controlUi.root` | string |  | Filesystem root of the dashboard bundle this runtime serves: a directory holding index.html, or that index.html itself. | restart |
| `gateway.customBindHost` | string |  | Explicit bind host/IP used when gateway.bind is set to custom for manual interface targeting. | restart |
| `gateway.http` | object |  | Runtime HTTP API configuration grouping endpoint toggles and transport-facing API exposure controls. | restart |
| `gateway.http.endpoints` | object |  | HTTP endpoint feature toggles under the runtime API surface for compatibility routes and optional integrations. | restart |
| `gateway.http.endpoints.chatCompletions.enabled` | boolean | `false` | Enable the OpenAI-compatible `POST /v1/chat/completions` endpoint. | restart |
| `gateway.http.endpoints.chatCompletions.images` | object |  | Image fetch/validation controls for OpenAI-compatible `image_url` parts. | restart |
| `gateway.http.endpoints.chatCompletions.images.allowUrl` | boolean | `false` | Allow server-side URL fetches for `image_url` parts. | restart |
| `gateway.http.endpoints.chatCompletions.images.allowedMimes` | string[] |  | Allowed MIME types for `image_url` parts (case-insensitive list). | restart |
| `gateway.http.endpoints.chatCompletions.images.maxBytes` | integer | `10MB` | Max bytes per fetched/decoded `image_url` image. | restart |
| `gateway.http.endpoints.chatCompletions.images.maxRedirects` | integer | `3` | Max HTTP redirects allowed when fetching `image_url` URLs. | restart |
| `gateway.http.endpoints.chatCompletions.images.timeoutMs` | integer | `10000` | Timeout in milliseconds for `image_url` URL fetches. | restart |
| `gateway.http.endpoints.chatCompletions.images.urlAllowlist` | string[] |  | Optional hostname allowlist for `image_url` URL fetches; supports exact hosts and `*.example.com` wildcards. | restart |
| `gateway.http.endpoints.chatCompletions.maxBodyBytes` | integer | `20MB` | Max request body size in bytes for `/v1/chat/completions`. | restart |
| `gateway.http.endpoints.chatCompletions.maxImageParts` | integer | `8` | Max number of `image_url` parts accepted from the latest user message. | restart |
| `gateway.http.endpoints.chatCompletions.maxTotalImageBytes` | integer | `20MB` | Max cumulative decoded bytes across all `image_url` parts in one request. | restart |
| `gateway.http.securityHeaders` | object |  | Optional HTTP response security headers applied by the runtime process itself. | restart |
| `gateway.http.securityHeaders.strictTransportSecurity` | string \| `False` |  | Value for the Strict-Transport-Security response header. | restart |
| `gateway.mode` | `local` \| `remote` |  | Runtime operation mode: "local" runs channels and agent runtime on this host, while "remote" connects through remote transport. | restart |
| `gateway.nodes` | object |  |  | restart |
| `gateway.nodes.allowCommands` | string[] |  | Extra node.invoke commands to allow beyond the runtime defaults (array of command strings). | restart |
| `gateway.nodes.browser` | object |  |  | restart |
| `gateway.nodes.browser.mode` | `auto` \| `manual` \| `off` |  | Node browser routing ("auto" = pick single connected browser node, "manual" = require node param, "off" = disable). | restart |
| `gateway.nodes.browser.node` | string |  | Pin browser routing to a specific node id or name (optional). | restart |
| `gateway.nodes.denyCommands` | string[] |  | Node command names to block even if present in node claims or default allowlist (exact command-name matching only, e.g. | restart |
| `gateway.port` | integer |  | TCP port used by the runtime listener for API, control UI, and channel-facing ingress paths. | restart |
| `gateway.push` | object |  | Push-delivery settings used by the runtime when it needs to wake or notify paired devices. | restart |
| `gateway.push.apns` | object |  | APNs delivery settings for iOS devices paired to this gateway. | restart |
| `gateway.push.apns.relay` | object |  | External relay settings for relay-backed APNs sends. | restart |
| `gateway.push.apns.relay.baseUrl` | string |  | Base HTTPS URL for the external APNs relay service used by official/TestFlight iOS builds. | restart |
| `gateway.push.apns.relay.timeoutMs` | integer | `10000` | Timeout in milliseconds for relay send requests from the runtime to the APNs relay. | restart |
| `gateway.reload` | object |  | Live config-reload policy for how edits are applied and when full restarts are triggered. | next read |
| `gateway.reload.debounceMs` | integer |  | Debounce window (ms) before applying config changes. | next read |
| `gateway.reload.deferralTimeoutMs` | integer |  | Maximum time (ms) to wait for in-flight operations to complete before forcing a SIGUSR1 restart. | next read |
| `gateway.reload.mode` | `off` \| `restart` \| `hot` \| `hybrid` |  | Controls how config edits are applied: "off" ignores live edits, "restart" always restarts, "hot" applies in-process, and "hybrid" tries hot then restarts if required. | next read |
| `gateway.remote` | object |  | Remote runtime connection settings for direct or SSH transport when this installation proxies to another runtime host. | next read |
| `gateway.remote.password` | string \| SecretRef |  | Password credential used for remote runtime authentication when password mode is enabled. | next read |
| `gateway.remote.sshIdentity` | string |  | Optional SSH identity file path (passed to ssh -i). | next read |
| `gateway.remote.sshTarget` | string |  | Remote runtime over SSH (tunnels the runtime port to localhost). | next read |
| `gateway.remote.tlsFingerprint` | string |  | Expected sha256 TLS fingerprint for the remote runtime (pin to avoid MITM). | next read |
| `gateway.remote.token` | string \| SecretRef |  | Bearer token used to authenticate this client to a remote runtime in token-auth deployments. | next read |
| `gateway.remote.transport` | `ssh` \| `direct` |  | Remote connection transport: "direct" uses configured URL connectivity, while "ssh" tunnels through SSH. | next read |
| `gateway.remote.url` | string |  | Remote Runtime WebSocket URL (ws:// or wss://). | next read |
| `gateway.tailscale` | object |  | Tailscale integration settings for Serve/Funnel exposure and lifecycle handling on runtime start/exit. | restart |
| `gateway.tailscale.mode` | `off` \| `serve` \| `funnel` |  | Tailscale publish mode: "off", "serve", or "funnel" for private or public exposure paths. | restart |
| `gateway.tailscale.resetOnExit` | boolean |  | Resets Tailscale Serve/Funnel state on runtime exit to avoid stale published routes after shutdown. | restart |
| `gateway.tls` | object |  | TLS certificate and key settings for terminating HTTPS directly in the runtime process. | restart |
| `gateway.tls.autoGenerate` | boolean |  | Auto-generates a local TLS certificate/key pair when explicit files are not configured. | restart |
| `gateway.tls.caPath` | string |  | Optional CA bundle path for client verification or custom trust-chain requirements at the runtime edge. | restart |
| `gateway.tls.certPath` | string |  | Filesystem path to the TLS certificate file used by the runtime when TLS is enabled. | restart |
| `gateway.tls.enabled` | boolean |  | Enables TLS termination at the runtime listener so clients connect over HTTPS/WSS directly. | restart |
| `gateway.tls.keyPath` | string |  | Filesystem path to the TLS private key file used by the runtime when TLS is enabled. | restart |
| `gateway.tools` | object |  | Runtime-level tool exposure allow/deny policy that can restrict runtime tool availability independent of agent/tool profiles. | restart |
| `gateway.tools.allow` | string[] |  | Explicit runtime-level tool allowlist when you want a narrow set of tools available at runtime. | restart |
| `gateway.tools.deny` | string[] |  | Explicit runtime-level tool denylist to block risky tools even if lower-level policies allow them. | restart |
| `gateway.trustedProxies` | string[] |  | CIDR/IP allowlist of upstream proxies permitted to provide forwarded client identity headers. | restart |

## hooks

Inbound webhook and event mappings, mail push subscriptions, and typed handler modules loaded from disk.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `hooks.allowRequestSessionKey` | boolean |  | Allows callers to supply a session key in hook requests when true, enabling caller-controlled routing. | hot |
| `hooks.allowedAgentIds` | string[] |  | Allowlist of agent IDs that hook mappings are allowed to target when selecting execution agents. | hot |
| `hooks.allowedSessionKeyPrefixes` | string[] |  | Allowlist of accepted session-key prefixes for inbound hook requests when caller-provided keys are enabled. | hot |
| `hooks.defaultSessionKey` | string |  | Fallback session key used for hook deliveries when a request does not provide one through allowed channels. | hot |
| `hooks.enabled` | boolean |  | Enables the hooks endpoint and mapping execution pipeline for inbound webhook requests. | hot |
| `hooks.gmail` | object |  | Gmail push integration settings used for Pub/Sub notifications and optional local callback serving. | hot |
| `hooks.gmail.account` | string |  | Google account identifier used for Gmail watch/subscription operations in this hook integration. | hot |
| `hooks.gmail.allowUnsafeExternalContent` | boolean |  | Allows less-sanitized external Gmail content to pass into processing when enabled. | hot |
| `hooks.gmail.hookUrl` | string |  | Public callback URL Gmail or intermediaries invoke to deliver notifications into this hook pipeline. | hot |
| `hooks.gmail.includeBody` | boolean |  | When true, fetch and include email body content for downstream mapping/agent processing. | hot |
| `hooks.gmail.label` | string |  | Optional Gmail label filter limiting which labeled messages trigger hook events. | hot |
| `hooks.gmail.maxBytes` | integer |  | Maximum Gmail payload bytes processed per event when includeBody is enabled. | hot |
| `hooks.gmail.model` | string |  | Optional model override for Gmail-triggered runs when mailbox automations should use dedicated model behavior. | hot |
| `hooks.gmail.pushToken` | string |  | Shared secret token required on Gmail push hook callbacks before processing notifications. | hot |
| `hooks.gmail.renewEveryMinutes` | integer |  | Renewal cadence in minutes for Gmail watch subscriptions to prevent expiration. | hot |
| `hooks.gmail.serve` | object |  | Local callback server settings block for directly receiving Gmail notifications without a separate ingress layer. | hot |
| `hooks.gmail.serve.bind` | string |  | Bind address for the local Gmail callback HTTP server used when serving hooks directly. | hot |
| `hooks.gmail.serve.path` | string |  | HTTP path on the local Gmail callback server where push notifications are accepted. | hot |
| `hooks.gmail.serve.port` | integer |  | Port for the local Gmail callback HTTP server when serve mode is enabled. | hot |
| `hooks.gmail.subscription` | string |  | Pub/Sub subscription consumed by the runtime to receive Gmail change notifications from the configured topic. | hot |
| `hooks.gmail.tailscale` | object |  | Tailscale exposure configuration block for publishing Gmail callbacks through Serve/Funnel routes. | hot |
| `hooks.gmail.tailscale.mode` | `off` \| `serve` \| `funnel` |  | Tailscale exposure mode for Gmail callbacks: "off", "serve", or "funnel". | hot |
| `hooks.gmail.tailscale.path` | string |  | Path published by Tailscale Serve/Funnel for Gmail callback forwarding when enabled. | hot |
| `hooks.gmail.tailscale.target` | string |  | Local service target forwarded by Tailscale Serve/Funnel (for example http://127.0.0.1:8787). | hot |
| `hooks.gmail.thinking` | `off` \| `minimal` \| `low` \| `medium` \| `high` |  | Thinking effort override for Gmail-driven agent runs: "off", "minimal", "low", "medium", or "high". | hot |
| `hooks.gmail.topic` | string |  | Google Pub/Sub topic name used by Gmail watch to publish change notifications for this account. | hot |
| `hooks.internal` | object |  | Internal hook runtime settings for bundled/custom event handlers loaded from module paths. | hot |
| `hooks.internal.enabled` | boolean |  | Enables processing for internal hook handlers and configured entries in the internal hook runtime. | hot |
| `hooks.internal.entries` | record of object |  | Configured internal hook entry records used to register concrete runtime handlers and metadata. | hot |
| `hooks.internal.handlers` | object[] |  | List of internal event handlers mapping event names to modules and optional exports. | hot |
| `hooks.internal.handlers[].event` | string |  | Internal event name that triggers this handler module when emitted by the runtime. | hot |
| `hooks.internal.handlers[].export` | string |  | Optional named export for the internal hook handler function when module default export is not used. | hot |
| `hooks.internal.handlers[].module` | string |  | Safe relative module path for the internal hook handler implementation loaded at runtime. | hot |
| `hooks.internal.installs` | record of object |  | Install metadata for internal hook modules, including source and resolved artifacts for repeatable deployments. | hot |
| `hooks.internal.load` | object |  | Internal hook loader settings controlling where handler modules are discovered at startup. | hot |
| `hooks.internal.load.extraDirs` | string[] |  | Additional directories searched for internal hook modules beyond default load paths. | hot |
| `hooks.mappings` | object[] |  | Ordered mapping rules that match inbound hook requests and choose wake or agent actions with optional delivery routing. | hot |
| `hooks.mappings[].action` | `wake` \| `agent` |  | Mapping action type: "wake" triggers agent wake flow, while "agent" sends directly to agent handling. | hot |
| `hooks.mappings[].agentId` | string |  | Target agent ID for mapping execution when action routing should not use defaults. | hot |
| `hooks.mappings[].allowUnsafeExternalContent` | boolean |  | When true, mapping content may include less-sanitized external payload data in generated messages. | hot |
| `hooks.mappings[].channel` | `last` \| `whatsapp` \| `telegram` \| `discord` \| `irc` \| `slack` \| `signal` \| `imessage` \| `msteams` |  | Delivery channel override for mapping outputs (for example "last", "telegram", "discord", "slack", "signal", "imessage", or "msteams"). | hot |
| `hooks.mappings[].deliver` | boolean |  | Controls whether mapping execution results are delivered back to a channel destination versus being processed silently. | hot |
| `hooks.mappings[].id` | string |  | Optional stable identifier for a hook mapping entry used for auditing, troubleshooting, and targeted updates. | hot |
| `hooks.mappings[].match` | object |  | Grouping object for mapping match predicates such as path and source before action routing is applied. | hot |
| `hooks.mappings[].match.path` | string |  | Path match condition for a hook mapping, usually compared against the inbound request path. | hot |
| `hooks.mappings[].match.source` | string |  | Source match condition for a hook mapping, typically set by trusted upstream metadata or adapter logic. | hot |
| `hooks.mappings[].messageTemplate` | string |  | Template for synthesizing structured mapping input into the final message content sent to the target action path. | hot |
| `hooks.mappings[].model` | string |  | Optional model override for mapping-triggered runs when automation should use a different model than agent defaults. | hot |
| `hooks.mappings[].name` | string |  | Human-readable mapping display name used in diagnostics and operator-facing config UIs. | hot |
| `hooks.mappings[].sessionKey` | string |  | Explicit session key override for mapping-delivered messages to control thread continuity. | hot |
| `hooks.mappings[].textTemplate` | string |  | Text-only fallback template used when rich payload rendering is not desired or not supported. | hot |
| `hooks.mappings[].thinking` | string |  | Optional thinking-effort override for mapping-triggered runs to tune latency versus reasoning depth. | hot |
| `hooks.mappings[].timeoutSeconds` | integer |  | Maximum runtime allowed for mapping action execution before timeout handling applies. | hot |
| `hooks.mappings[].to` | string |  | Destination identifier inside the selected channel when mapping replies should route to a fixed target. | hot |
| `hooks.mappings[].transform` | object |  | Transform configuration block defining module/export preprocessing before mapping action handling. | hot |
| `hooks.mappings[].transform.export` | string |  | Named export to invoke from the transform module; defaults to module default export when omitted. | hot |
| `hooks.mappings[].transform.module` | string |  | Relative transform module path loaded from hooks.transformsDir to rewrite incoming payloads before delivery. | hot |
| `hooks.mappings[].wakeMode` | `now` \| `next-sentry` |  | Wake scheduling mode: "now" wakes immediately, while "next-sentry" defers until the next heartbeat cycle. | hot |
| `hooks.maxBodyBytes` | integer |  | Maximum accepted webhook payload size in bytes before the request is rejected. | hot |
| `hooks.path` | string |  | HTTP path used by the hooks endpoint (for example `/hooks`) on the runtime control server. | hot |
| `hooks.presets` | string[] |  | Named hook preset bundles applied at load time to seed standard mappings and behavior defaults. | hot |
| `hooks.token` | string \| SecretRef |  | Shared bearer token checked by hooks ingress for request authentication before mappings run. | hot |
| `hooks.transformsDir` | string |  | Base directory for hook transform modules referenced by mapping transform.module paths. | hot |

## logging

Log level, output style and destination, and the redaction applied to logged values.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `logging.consoleLevel` | `silent` \| `fatal` \| `error` \| `warn` \| `info` \| `debug` \| `trace` |  | Console-specific log threshold: "silent", "fatal", "error", "warn", "info", "debug", or "trace" for terminal output control. | next read |
| `logging.consoleStyle` | `pretty` \| `compact` \| `json` |  | Console output format style: "pretty", "compact", or "json" based on operator and ingestion needs. | next read |
| `logging.file` | string |  | Optional file path for persisted log output in addition to or instead of console logging. | next read |
| `logging.level` | `silent` \| `fatal` \| `error` \| `warn` \| `info` \| `debug` \| `trace` |  | Primary log level threshold for runtime logger output: "silent", "fatal", "error", "warn", "info", "debug", or "trace". | next read |
| `logging.maxFileBytes` | integer |  |  | next read |
| `logging.redactPatterns` | string[] |  | Additional custom redact regex patterns applied to log output before emission/storage. | next read |
| `logging.redactSensitive` | `off` \| `tools` |  | Sensitive redaction mode: "off" disables built-in masking, while "tools" redacts sensitive tool/config payload fields. | next read |

## mcp

Global MCP server definitions that the embedded runner and other adapters consume.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `mcp.servers` | record of object |  | Named MCP server definitions. | restart |
| `mcp.servers.*` | object |  |  | restart |
| `mcp.servers.*.resident` | boolean | `false` | Attach this server's tools to every agent turn. Without it an agent finds the server's tools by search and attaches them by loading (`tools_load` or `context_search`), like any other tool; `server_prompt` stays on every turn either way. | restart |

## media

Naming and retention of inbound media files.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `media.preserveFilenames` | boolean |  | When enabled, uploaded media keeps its original filename instead of a generated temp-safe name. | restart |
| `media.ttlHours` | integer |  | Optional retention window in hours for persisted inbound media cleanup across the full media tree. | restart |

## memory

Which memory engine serves the memory tools.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `memory.backend` | `builtin` \| `qmd` |  | Selects the global memory engine: "builtin" uses Player One memory internals, while "qmd" uses the QMD sidecar pipeline. | restart |
| `memory.citations` | `auto` \| `on` \| `off` |  | Controls citation visibility in replies: "auto" shows citations when useful, "on" always shows them, and "off" hides them. | restart |
| `memory.qmd` | object |  |  | restart |
| `memory.qmd.command` | string | `resolved from PATH` | Sets the executable path for the `qmd` binary used by the QMD backend. | restart |
| `memory.qmd.includeDefaultMemory` | boolean |  | Automatically indexes default memory files (MEMORY.md and memory/**/*.md) into QMD collections. | restart |
| `memory.qmd.limits` | object |  |  | restart |
| `memory.qmd.limits.maxInjectedChars` | integer |  | Caps how much QMD text can be injected into one turn across all hits. | restart |
| `memory.qmd.limits.maxResults` | integer | `6` | Limits how many QMD hits are returned into the agent loop for each recall request. | restart |
| `memory.qmd.limits.maxSnippetChars` | integer | `700` | Caps per-result snippet length extracted from QMD hits in characters. | restart |
| `memory.qmd.limits.timeoutMs` | integer | `4000` | Sets per-query QMD search timeout in milliseconds. | restart |
| `memory.qmd.mcporter` | object |  | Routes QMD work through mcporter (MCP runtime) instead of spawning `qmd` for each call. | restart |
| `memory.qmd.mcporter.enabled` | boolean |  | Routes QMD through an mcporter daemon instead of spawning qmd per request, reducing cold-start overhead for larger models. | restart |
| `memory.qmd.mcporter.serverName` | string | `qmd` | Names the mcporter server target used for QMD calls. | restart |
| `memory.qmd.mcporter.startDaemon` | boolean | `true` | Automatically starts the mcporter daemon when mcporter-backed QMD mode is enabled. | restart |
| `memory.qmd.paths` | object[] |  | Adds custom directories or files to include in QMD indexing, each with an optional name and glob pattern. | restart |
| `memory.qmd.scope` | object |  | Defines which sessions/channels are eligible for QMD recall using session.sendPolicy-style rules. | restart |
| `memory.qmd.searchMode` | `query` \| `search` \| `vsearch` |  | Selects the QMD retrieval path: "query" uses standard query flow, "search" uses search-oriented retrieval, and "vsearch" emphasizes vector retrieval. | restart |
| `memory.qmd.sessions` | object |  |  | restart |
| `memory.qmd.sessions.enabled` | boolean |  | Indexes session transcripts into QMD so recall can include prior conversation content (experimental, default: false). | restart |
| `memory.qmd.sessions.exportDir` | string |  | Overrides where sanitized session exports are written before QMD indexing. | restart |
| `memory.qmd.sessions.retentionDays` | integer | `unlimited` | Defines how long exported session files are kept before automatic pruning, in days. | restart |
| `memory.qmd.update` | object |  |  | restart |
| `memory.qmd.update.commandTimeoutMs` | integer | `30000` | Sets timeout for QMD maintenance commands such as collection list/add in milliseconds. | restart |
| `memory.qmd.update.debounceMs` | integer | `15000` | Sets the minimum delay between consecutive QMD refresh attempts in milliseconds. | restart |
| `memory.qmd.update.embedInterval` | string |  | Sets how often QMD recomputes embeddings (duration string, default: 60m; set 0 to disable periodic embeds). | restart |
| `memory.qmd.update.embedTimeoutMs` | integer | `120000` | Sets maximum runtime for each `qmd embed` cycle in milliseconds. | restart |
| `memory.qmd.update.interval` | string |  | Sets how often QMD refreshes indexes from source content (duration string, default: 5m). | restart |
| `memory.qmd.update.onBoot` | boolean | `true` | Runs an initial QMD update once during runtime startup. | restart |
| `memory.qmd.update.updateTimeoutMs` | integer | `120000` | Sets maximum runtime for each `qmd update` cycle in milliseconds. | restart |
| `memory.qmd.update.waitForBootSync` | boolean | `false` | Blocks startup completion until the initial boot-time QMD sync finishes. | restart |

## messages

The outbound message envelope: chunking, queueing, typing indicators, acknowledgement reactions and spoken output.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `messages.ackReaction` | string |  | Emoji reaction used to acknowledge inbound messages (empty disables). | next read |
| `messages.ackReactionScope` | `group-mentions` \| `group-all` \| `direct` \| `all` \| `off` \| `none` |  | When to send ack reactions ("group-mentions", "group-all", "direct", "all", "off", "none"). | next read |
| `messages.groupChat` | object |  | Group-message handling controls including mention triggers and history window sizing. | next read |
| `messages.groupChat.historyLimit` | integer |  | Maximum number of prior group messages loaded as context per turn for group sessions. | next read |
| `messages.groupChat.mentionPatterns` | string[] |  | Safe case-insensitive regex patterns used to detect explicit mentions/trigger phrases in group chats. | next read |
| `messages.inbound` | object |  | Direct inbound debounce settings used before queue/turn processing starts. | next read |
| `messages.inbound.byChannel` | record of integer |  | Per-channel inbound debounce overrides keyed by provider id in milliseconds. | next read |
| `messages.inbound.debounceMs` | integer |  | Debounce window (ms) for batching rapid inbound messages from the same sender (0 to disable). | next read |
| `messages.messagePrefix` | string |  | Prefix text prepended to inbound user messages before they are handed to the agent runtime. | next read |
| `messages.queue` | object |  | Inbound message queue strategy used to buffer bursts before processing turns. | next read |
| `messages.queue.byChannel` | object |  | Per-channel queue mode overrides keyed by provider id (for example telegram, discord, slack). | next read |
| `messages.queue.cap` | integer |  | Maximum number of queued inbound items retained before drop policy applies. | next read |
| `messages.queue.debounceMs` | integer |  | Global queue debounce window in milliseconds before processing buffered inbound messages. | next read |
| `messages.queue.debounceMsByChannel` | record of integer |  | Per-channel debounce overrides for queue behavior keyed by provider id. | next read |
| `messages.queue.drop` | `old` \| `new` \| `summarize` |  | Drop strategy when queue cap is exceeded: "old", "new", or "summarize". | next read |
| `messages.queue.mode` | `steer` \| `followup` \| `collect` \| `steer-backlog` \| `steer+backlog` \| `queue` \| `interrupt` |  | Queue behavior mode: "steer", "followup", "collect", "steer-backlog", "steer+backlog", "queue", or "interrupt". | next read |
| `messages.removeAckAfterReply` | boolean |  | Removes the acknowledgment reaction after final reply delivery when enabled. | next read |
| `messages.responsePrefix` | string |  | Prefix text prepended to outbound assistant replies before sending to channels. | next read |
| `messages.statusReactions` | object |  | Lifecycle status reactions that update the emoji on the trigger message as the agent progresses (queued → thinking → tool → done/error). | next read |
| `messages.statusReactions.emojis` | object |  | Override default status reaction emojis. | next read |
| `messages.statusReactions.enabled` | boolean |  | Enable lifecycle status reactions for Telegram. | next read |
| `messages.statusReactions.timing` | object |  | Override default timing. Keys: debounceMs (700), stallSoftMs (25000), stallHardMs (60000), doneHoldMs (1500), errorHoldMs (2500). | next read |
| `messages.suppressToolErrors` | boolean |  | When true, suppress ⚠️ tool-error warnings from being shown to the user. | next read |
| `messages.tts` | object |  | Text-to-speech policy for reading agent replies aloud on supported voice or audio surfaces. | next read |
| `messages.tts.auto` | `off` \| `always` \| `inbound` \| `tagged` |  |  | next read |
| `messages.tts.edge` | object |  |  | next read |
| `messages.tts.elevenlabs` | object |  |  | next read |
| `messages.tts.elevenlabs.apiKey` | string \| SecretRef |  |  | next read |
| `messages.tts.enabled` | boolean |  |  | next read |
| `messages.tts.maxTextLength` | integer |  |  | next read |
| `messages.tts.microsoft` | object |  |  | next read |
| `messages.tts.mode` | `final` \| `all` |  |  | next read |
| `messages.tts.modelOverrides` | object |  |  | next read |
| `messages.tts.openai` | object |  |  | next read |
| `messages.tts.openai.apiKey` | string \| SecretRef |  |  | next read |
| `messages.tts.prefsPath` | string |  |  | next read |
| `messages.tts.provider` | string |  |  | next read |
| `messages.tts.summaryModel` | string |  |  | next read |
| `messages.tts.timeoutMs` | integer |  |  | next read |

## meta

Provenance stamps written by the runtime on every config write. System managed; do not hand-edit.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `meta.lastTouchedAt` | string \| any |  | ISO timestamp of the last config write (auto-set). | next read |
| `meta.lastTouchedVersion` | string |  | Auto-set when Player One writes the config. | next read |

## models

The provider catalogue and model definitions still expressed in config. Connections and key material live in the providers store and the vault, and are overlaid here for older readers.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `models.bedrockDiscovery` | object |  | How Amazon Bedrock uses the host's own AWS credentials. Bedrock's models are the curated catalogue's `amazon-bedrock` rows; nothing is discovered live. A Bedrock API key connected under Providers needs none of these settings. | hot |
| `models.bedrockDiscovery.defaultContextWindow` | integer |  | Accepted and ignored: Bedrock no longer discovers models. | hot |
| `models.bedrockDiscovery.defaultMaxTokens` | integer |  | Accepted and ignored: Bedrock no longer discovers models. | hot |
| `models.bedrockDiscovery.enabled` | boolean |  | `true` lists Amazon Bedrock on the host's own AWS credentials even when the environment names none (an EC2 instance role, a default profile in `~/.aws`); `false` turns host credentials off, `AWS_BEARER_TOKEN_BEDROCK` included, and leaves a connected Bedrock API key working. Unset, Bedrock is listed when the environment carries an AWS credential. | hot |
| `models.bedrockDiscovery.providerFilter` | string[] |  | Accepted and ignored: Bedrock no longer discovers models. | hot |
| `models.bedrockDiscovery.refreshInterval` | integer |  | Accepted and ignored: Bedrock no longer discovers models. | hot |
| `models.bedrockDiscovery.region` | string |  | The AWS region Amazon Bedrock lists its models for on the host's own credentials, and sends every request to (`AWS_BEARER_TOKEN_BEDROCK` or SigV4). It comes ahead of `AWS_REGION`, `AWS_DEFAULT_REGION` and the region of the profile `AWS_PROFILE` names; us-east-1 when none is set. A connected Bedrock API key uses the region it was connected in instead. | hot |
| `models.mode` | `merge` \| `replace` |  | Controls provider catalog behavior: "merge" keeps built-ins and overlays your custom providers, while "replace" uses only your configured providers. | hot |
| `models.providers` | record of object |  | Provider map keyed by provider ID containing connection/auth settings and concrete model definitions. | hot |
| `models.providers.*` | object |  |  | hot |
| `models.providers.*.api` | `openai-completions` \| `openai-responses` \| `openai-codex-responses` \| `anthropic-messages` \| `google-generative-ai` \| `github-copilot` \| `bedrock-converse-stream` \| `ollama` |  | Provider API adapter selection controlling request/response compatibility handling for model calls. | hot |
| `models.providers.*.apiKey` | string \| SecretRef |  | Provider credential used for API-key based authentication when the provider requires direct key auth. | hot |
| `models.providers.*.auth` | `api-key` \| `aws-sdk` \| `oauth` \| `token` |  | Selects provider auth style: "api-key" for API key auth, "token" for bearer token auth, "oauth" for OAuth credentials, and "aws-sdk" for AWS credential resolution. | hot |
| `models.providers.*.authHeader` | boolean |  | When true, credentials are sent via the HTTP Authorization header even if alternate auth is possible. | hot |
| `models.providers.*.baseUrl` | string |  | Base URL for the provider endpoint used to serve model requests for that provider entry. | hot |
| `models.providers.*.headers` | record of string \| SecretRef |  | Static HTTP headers merged into provider requests for tenant routing, proxy auth, or custom runtime requirements. | hot |
| `models.providers.*.headers.*` | string \| SecretRef |  |  | hot |
| `models.providers.*.imageBaseUrl` | string |  | Optional OpenAI-compatible IMAGE endpoint base URL, used when it differs from baseUrl (which serves chat); image_generate and live model discovery prefer this when set, else fall back to baseUrl. | hot |
| `models.providers.*.injectNumCtxForOpenAICompat` | boolean | `true` | Controls whether Player One injects `options.num_ctx` for Ollama providers configured with the OpenAI-compatible adapter (`openai-completions`). | hot |
| `models.providers.*.models` | object[] |  | Declared model list for a provider including identifiers, metadata, and optional compatibility/cost hints. | hot |
| `models.thinkingReplayByProvider` | record of boolean |  | Per provider id, whether to send the model's thinking blocks back on later calls instead of stripping them. | hot |
| `models.thinkingReplayByProvider.*` | boolean |  |  | hot |

## nodeHost

Which local capabilities this node exposes to other nodes.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `nodeHost.browserProxy` | object |  | Groups browser-proxy settings for exposing local browser control through node routing. | restart |
| `nodeHost.browserProxy.allowProfiles` | string[] |  | Optional allowlist of browser profile names exposed through node proxy routing. | restart |
| `nodeHost.browserProxy.enabled` | boolean |  | Expose the local browser control server through node proxy routing so remote clients can use this host's browser capabilities. | restart |

## plugins

Extension enablement, allow and deny lists, load paths, plugin-managed slots and per-plugin config payloads.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `plugins.allow` | string[] |  | Optional allowlist of plugin IDs; when set, only listed plugins are eligible to load. | restart |
| `plugins.deny` | string[] |  | Optional denylist of plugin IDs that are blocked even if allowlists or paths include them. | restart |
| `plugins.enabled` | boolean | `true` | Enable or disable plugin/extension loading globally during startup and config reload. | restart |
| `plugins.entries` | record of object |  | Per-plugin settings keyed by plugin ID including enablement and plugin-specific runtime configuration payloads. | restart |
| `plugins.entries.*` | object |  |  | restart |
| `plugins.entries.*.config` | object |  | Plugin-defined configuration payload interpreted by that plugin's own schema and validation rules. | restart |
| `plugins.entries.*.enabled` | boolean |  | Per-plugin enablement override for a specific entry, applied on top of global plugin policy (restart required). | restart |
| `plugins.entries.*.hooks` | object |  | Per-plugin typed hook policy controls for core-enforced safety gates. | restart |
| `plugins.entries.*.hooks.allowPromptInjection` | boolean |  | Controls whether this plugin may mutate prompts through typed hooks. | restart |
| `plugins.entries.*.subagent` | object |  | Per-plugin subagent runtime controls for model override trust and allowlists. | restart |
| `plugins.entries.*.subagent.allowModelOverride` | boolean |  | Explicitly allows this plugin to request provider/model overrides in background subagent runs. | restart |
| `plugins.entries.*.subagent.allowedModels` | string[] |  | Allowed override targets for trusted plugin subagent runs as canonical "provider/model" refs. | restart |
| `plugins.installs` | record of object |  | CLI-managed install metadata (used by `1p plugins update` to locate install sources). | restart |
| `plugins.installs.*` | object |  |  | restart |
| `plugins.installs.*.installPath` | string |  | Resolved install directory (usually ~/.1p/extensions/<id>). | restart |
| `plugins.installs.*.installedAt` | string |  | ISO timestamp of last install/update. | restart |
| `plugins.installs.*.integrity` | string |  | Resolved npm dist integrity hash for the fetched artifact (if reported by npm). | restart |
| `plugins.installs.*.marketplaceName` | string |  | Marketplace display name recorded for marketplace-backed plugin installs (if available). | restart |
| `plugins.installs.*.marketplacePlugin` | string |  | Plugin entry name inside the source marketplace, used for later updates. | restart |
| `plugins.installs.*.marketplaceSource` | string |  | Original marketplace source used to resolve the install (for example a repo path or Git URL). | restart |
| `plugins.installs.*.resolvedAt` | string |  | ISO timestamp when npm package metadata was last resolved for this install record. | restart |
| `plugins.installs.*.resolvedName` | string |  | Resolved npm package name from the fetched artifact. | restart |
| `plugins.installs.*.resolvedSpec` | string |  | Resolved exact npm spec (<name>@<version>) from the fetched artifact. | restart |
| `plugins.installs.*.resolvedVersion` | string |  | Resolved npm package version from the fetched artifact (useful for non-pinned specs). | restart |
| `plugins.installs.*.shasum` | string |  | Resolved npm dist shasum for the fetched artifact (if reported by npm). | restart |
| `plugins.installs.*.source` | `npm` \| `archive` \| `path` \| `clawhub` \| `marketplace` |  | Install source ("npm", "archive", or "path"). | restart |
| `plugins.installs.*.sourcePath` | string |  | Original archive/path used for install (if any). | restart |
| `plugins.installs.*.spec` | string |  | Original npm spec used for install (if source is npm). | restart |
| `plugins.installs.*.version` | string |  | Version recorded at install time (if available). | restart |
| `plugins.load` | object |  | Plugin loader configuration group for specifying filesystem paths where plugins are discovered. | restart |
| `plugins.load.paths` | string[] |  | Additional plugin files or directories scanned by the loader beyond built-in defaults. | restart |
| `plugins.slots` | object |  | Selects which plugins own exclusive runtime slots such as memory so only one plugin provides that capability. | restart |
| `plugins.slots.contextEngine` | string |  | Selects the active context engine plugin by id so one plugin provides context orchestration behavior. | restart |
| `plugins.slots.memory` | string |  | Select the active memory plugin by id, or "none" to disable memory plugins. | restart |

## resources

Host resource monitoring: what is sampled, the thresholds that raise a warning, and what the runtime does when one is crossed.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `resources.alerts` | object |  | Pressure alerting behaviour: operator notifications by urgency tier and the critical open-chat trigger. | hot |
| `resources.alerts.enabled` | boolean | `true` | Enables pressure alerting. | hot |
| `resources.alerts.episodeCooldownMinutes` | integer | `30` | Minimum minutes before the same alert may fire again across pressure episodes. | hot |
| `resources.alerts.openChatAtCritical` | boolean | `true` | At critical pressure (or high persisting 5+ minutes), open a fresh main-agent chat with an auto-sent prompt so the agent sheds load without waiting for a human. | hot |
| `resources.disk` | object |  | Disk-space awareness: statfs on the state-dir and workspace mounts with its own pressure state (display + alert only; the load governor stays memory-driven), a usage breakdown of the known growers, and an automatic cleanup pass... | hot |
| `resources.disk.enabled` | boolean | `true` | Enables disk sampling and disk-pressure alerts. | hot |
| `resources.disk.paths` | string[] |  | Extra mount paths to watch beyond the implicit state dir and workspace root (max 8). | hot |
| `resources.disk.sampleEveryTicks` | integer | `1` | Sample disk every Nth monitor tick. | hot |
| `resources.disk.thresholds` | object |  | Disk pressure thresholds as used fractions of the mount; must be ordered elevated < high < critical. | hot |
| `resources.disk.thresholds.critical` | number | `0.95` | Used fraction that enters the `critical` disk state and opens the rescue chat. | hot |
| `resources.disk.thresholds.elevated` | number | `0.80` | Used fraction of a watched mount that enters the `elevated` disk state. | hot |
| `resources.disk.thresholds.high` | number | `0.90` | Used fraction that enters the `high` disk state and triggers the automatic cleanup pass. | hot |
| `resources.enabled` | boolean | `true` | Enables the resource monitor sampler. | hot |
| `resources.exec` | object |  |  | hot |
| `resources.exec.aggregateMemoryFraction` | number |  |  | hot |
| `resources.exec.enabled` | boolean |  |  | hot |
| `resources.exec.maxMemoryMiB` | integer |  |  | hot |
| `resources.exec.memoryFraction` | number |  |  | hot |
| `resources.exec.minMemoryMiB` | integer |  |  | hot |
| `resources.exec.minReserveMiB` | integer |  |  | hot |
| `resources.exec.nodeHeapMiB` | integer |  |  | hot |
| `resources.exec.reserveFraction` | number |  |  | hot |
| `resources.exec.sampleMilliseconds` | integer |  |  | hot |
| `resources.governor` | object |  | Load governor: mechanically slows BACKGROUND work under memory pressure (narrows subagent/cron lanes, pauses new spawns and task claims, defers recurring cron runs). | hot |
| `resources.governor.enabled` | boolean | `true` | Kill switch for the load governor. | hot |
| `resources.governor.mode` | `dark` \| `enforce` |  | `dark` (default) computes and records what the governor WOULD restrict without acting; use it to soak the policy on a live host. | hot |
| `resources.retention` | object |  | History retention windows per resolution tier. | hot |
| `resources.retention.minuteHours` | integer | `48` | Hours of 1-minute rollup history to keep. | hot |
| `resources.retention.rawHours` | integer | `2` | Hours of raw (per-sample) history to keep. | hot |
| `resources.retention.tenMinuteDays` | integer | `30` | Days of 10-minute rollup history (and the event log) to keep. | hot |
| `resources.safeMode` | object |  | OOM-aware boot: when the previous lifetime probably died of memory pressure (pressure marker high/critical + no clean-shutdown sentinel), background auto-resume... | hot |
| `resources.safeMode.enabled` | boolean | `true` | Kill switch for OOM safe mode. | hot |
| `resources.safeMode.holdMinutes` | integer | `10` | Minutes a (non-locked) safe-mode hold lasts before it self-releases. | hot |
| `resources.sampleSeconds` | integer | `10` | Seconds between resource samples. | hot |
| `resources.thresholds` | object |  | Memory pressure thresholds as fractions of the container memory limit; must be ordered elevated < high < critical. | hot |
| `resources.thresholds.critical` | number | `0.92` | Fraction of the memory limit that enters the `critical` pressure state. | hot |
| `resources.thresholds.elevated` | number | `0.75` | Fraction of the memory limit that enters the `elevated` pressure state. | hot |
| `resources.thresholds.high` | number | `0.85` | Fraction of the memory limit that enters the `high` pressure state. | hot |

## secrets

The secret provider adapters a `SecretRef` can name. Each entry under `secrets.providers` is one of three shapes, chosen by its `source`: `env` with an `allowlist`, `file` with a `path` and `mode`, or `exec` with a `command`, `args` and its own limits. The native vault provider needs no entry here.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `secrets.defaults` | object |  |  | next read |
| `secrets.defaults.env` | string |  |  | next read |
| `secrets.defaults.exec` | string |  |  | next read |
| `secrets.defaults.file` | string |  |  | next read |
| `secrets.providers` | record of object |  |  | next read |
| `secrets.providers.*` | object |  |  | next read |
| `secrets.resolution` | object |  |  | next read |
| `secrets.resolution.maxBatchBytes` | integer |  |  | next read |
| `secrets.resolution.maxProviderConcurrency` | integer |  |  | next read |
| `secrets.resolution.maxRefsPerProvider` | integer |  |  | next read |

## session

How conversations are scoped, when they reset, and the maintenance that runs over stored sessions.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `session.agentToAgent` | object |  | Legacy agent-to-agent settings retained so existing configuration remains valid. | next read |
| `session.agentToAgent.maxPingPongTurns` | integer |  | Deprecated compatibility field. | next read |
| `session.dmScope` | `main` \| `per-peer` \| `per-channel-peer` \| `per-account-channel-peer` |  | Deprecated and ignored. Every direct message is scoped to its sender unconditionally, so no value here changes routing and all modes behave identically. | next read |
| `session.identityLinks` | record of string[] |  | Deprecated and ignored by routing. | next read |
| `session.identityLinks.*` | string[] |  |  | next read |
| `session.idleMinutes` | integer |  | Applies a legacy idle reset window in minutes for session reuse behavior across inactivity gaps. | next read |
| `session.mainKey` | string |  | Overrides the canonical main session key used for continuity when routing resolves to the agent's main session. | next read |
| `session.maintenance` | object |  | Diagnostic session-store maintenance thresholds. | next read |
| `session.maintenance.highWaterBytes` | string \| number | `80% of maxDiskBytes` | Projected target used by dry-run disk-budget diagnostics.; no files are removed by generic maintenance. | next read |
| `session.maintenance.maxDiskBytes` | string \| number |  | Optional per-agent sessions-directory warning threshold (for example `500mb`). | next read |
| `session.maintenance.maxEntries` | integer |  | Diagnostic entry-count threshold. | next read |
| `session.maintenance.mode` | `enforce` \| `warn` |  | Compatibility setting. Keep "warn" to report threshold pressure; "enforce" remains accepted but destructive generic enforcement is refused until it can use typed Trash. | next read |
| `session.maintenance.pruneAfter` | string \| number |  | Diagnostic age threshold (for example `30d` or `12h`). | next read |
| `session.maintenance.pruneDays` | integer |  | Deprecated age-retention field kept for compatibility with legacy configs using day counts. | next read |
| `session.maintenance.resetArchiveRetention` | string \| number \| `False` |  | Diagnostic retention threshold for reset transcript archives (`*.reset.<timestamp>`), for example `30d`; set `false` to disable the diagnostic. | next read |
| `session.maintenance.rotateBytes` | string \| number |  | Legacy sessions.json rotation threshold (for example `10mb` or `1gb`) retained for config compatibility. | next read |
| `session.parentForkMaxTokens` | integer |  | Maximum parent-session token count allowed for thread/session inheritance forking. | next read |
| `session.reset` | object |  | Defines the default reset policy object used when no type-specific or channel-specific override applies. | next read |
| `session.reset.atHour` | integer |  | Sets local-hour boundary (0-23) for daily reset mode so sessions roll over at predictable times. | next read |
| `session.reset.idleMinutes` | integer |  | Sets inactivity window before reset for idle mode and can also act as secondary guard with daily mode. | next read |
| `session.reset.mode` | `daily` \| `idle` |  | Selects reset strategy: "daily" resets at a configured hour and "idle" resets after inactivity windows. | next read |
| `session.resetByChannel` | record of object |  | Provides channel-specific reset overrides keyed by provider/channel id for fine-grained behavior control. | next read |
| `session.resetByChannel.*` | object |  |  | next read |
| `session.resetByType` | object |  | Overrides reset behavior by chat type (direct, group, thread) when defaults are not sufficient. | next read |
| `session.resetByType.direct` | object |  | Defines reset policy for direct chats and supersedes the base session.reset configuration for that type. | next read |
| `session.resetByType.dm` | object |  | Deprecated alias for direct reset behavior kept for backward compatibility with older configs. | next read |
| `session.resetByType.group` | object |  | Defines reset policy for group chat sessions where continuity and noise patterns differ from DMs. | next read |
| `session.resetByType.thread` | object |  | Defines reset policy for thread-scoped sessions, including focused channel thread workflows. | next read |
| `session.resetTriggers` | string[] |  | Deprecated and ignored. No message text resets a session: typed `/new` and `/reset` reach the model as ordinary words. | next read |
| `session.scope` | `per-sender` \| `global` |  | Sets base session grouping strategy: "per-sender" isolates by sender and "global" shares one session per channel context. | next read |
| `session.sendPolicy` | object |  | Controls cross-session send permissions using allow/deny rules evaluated against channel, chatType, and key prefixes. | next read |
| `session.sendPolicy.default` | `allow` \| `deny` |  | Sets fallback action when no sendPolicy rule matches: "allow" or "deny". | next read |
| `session.sendPolicy.rules` | object[] |  | Ordered allow/deny rules evaluated before the default action, for example `{ action: "deny", match: { channel: "discord" } }`. | next read |
| `session.sendPolicy.rules[].action` | `allow` \| `deny` |  | Defines rule decision as "allow" or "deny" when the corresponding match criteria are satisfied. | next read |
| `session.sendPolicy.rules[].match` | object |  | Defines optional rule match conditions that can combine channel, chatType, and key-prefix constraints. | next read |
| `session.sendPolicy.rules[].match.channel` | string |  | Matches rule application to a specific channel/provider id (for example discord, telegram, slack). | next read |
| `session.sendPolicy.rules[].match.chatType` | `direct` \| `group` \| `channel` \| `dm` |  | Matches rule application to chat type (direct, group, thread) so behavior varies by conversation form. | next read |
| `session.sendPolicy.rules[].match.keyPrefix` | string |  | Matches a normalized session-key prefix after internal key normalization steps in policy consumers. | next read |
| `session.sendPolicy.rules[].match.rawKeyPrefix` | string |  | Matches the raw, unnormalized session-key prefix for exact full-key policy targeting. | next read |
| `session.store` | string |  | Sets the session storage file path used to persist session records across restarts. | next read |
| `session.threadBindings` | object |  | Shared defaults for thread-bound session routing behavior across providers that support thread focus workflows. | next read |
| `session.threadBindings.enabled` | boolean |  | Global master switch for thread-bound session routing features and focused thread delivery behavior. | next read |
| `session.threadBindings.idleHours` | number |  | Default inactivity window in hours for thread-bound sessions across providers/channels (0 disables idle auto-unfocus). | next read |
| `session.threadBindings.maxAgeHours` | number |  | Optional hard max age in hours for thread-bound sessions across providers/channels (0 disables hard cap). | next read |
| `session.typingIntervalSeconds` | integer |  | Controls interval for repeated typing indicators while replies are being prepared in typing-capable channels. | next read |
| `session.typingMode` | `never` \| `instant` \| `thinking` \| `message` |  | Controls typing behavior timing: "never", "instant", "thinking", or "message" based emission points. | next read |

## skills

Skill discovery directories, the bundled-skill allowlist, load limits and per-skill configuration.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `skills.allowBundled` | string[] |  |  | next read |
| `skills.entries` | record of object |  |  | next read |
| `skills.entries.*` | object |  |  | next read |
| `skills.entries.*.apiKey` | string \| SecretRef |  |  | next read |
| `skills.entries.*.env.*` | string \| SecretRef |  |  | next read |
| `skills.install` | object |  |  | next read |
| `skills.install.nodeManager` | `npm` \| `pnpm` \| `yarn` \| `bun` |  |  | next read |
| `skills.install.preferBrew` | boolean |  |  | next read |
| `skills.limits` | object |  |  | next read |
| `skills.limits.maxCandidatesPerRoot` | integer |  |  | next read |
| `skills.limits.maxSkillFileBytes` | integer |  |  | next read |
| `skills.limits.maxSkillsInPrompt` | integer |  |  | next read |
| `skills.limits.maxSkillsLoadedPerSource` | integer |  |  | next read |
| `skills.limits.maxSkillsPromptChars` | integer |  |  | next read |
| `skills.load` | object |  |  | next read |
| `skills.load.extraDirs` | string[] |  |  | next read |
| `skills.load.watch` | boolean |  | Enable filesystem watching for skill-definition changes so updates can be applied without full process restart. | next read |
| `skills.load.watchDebounceMs` | integer |  | Debounce window in milliseconds for coalescing rapid skill file changes before reload logic runs. | next read |

## talk

Voice mode: the voice, the model behind it, and how a spoken turn is ended.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `talk.apiKey` | string \| SecretRef |  | Use this legacy ElevenLabs API key for Talk mode only during migration, and keep secrets in env-backed storage. | next read |
| `talk.interruptOnSpeech` | boolean |  | If true (default), stop assistant speech when the user starts speaking in Talk mode. | next read |
| `talk.modelId` | string | `eleven_v3` | Legacy ElevenLabs model ID for Talk mode. | next read |
| `talk.outputFormat` | string |  | Use this legacy ElevenLabs output format for Talk mode (for example pcm_44100 or mp3_44100_128) only during migration. | next read |
| `talk.provider` | string |  | Active Talk provider id (for example "elevenlabs"). | next read |
| `talk.providers` | record of object |  | Provider-specific Talk settings keyed by provider id. | next read |
| `talk.providers.*` | object |  |  | next read |
| `talk.providers.*.apiKey` | string \| SecretRef |  | Provider API key for Talk mode. | next read |
| `talk.providers.*.modelId` | string |  | Provider default model ID for Talk mode. | next read |
| `talk.providers.*.outputFormat` | string |  | Provider default output format for Talk mode. | next read |
| `talk.providers.*.voiceAliases` | record of string |  | Optional provider voice alias map for Talk directives. | next read |
| `talk.providers.*.voiceId` | string |  | Provider default voice ID for Talk mode. | next read |
| `talk.silenceTimeoutMs` | integer |  | Milliseconds of user silence before Talk mode finalizes and sends the current transcript. | next read |
| `talk.voiceAliases` | record of string |  | Use this legacy ElevenLabs voice alias map (for example {"Clawd":"EXAVITQu4vr4xnSDxMaL"}) only during migration. | next read |
| `talk.voiceAliases.*` | string |  |  | next read |
| `talk.voiceId` | string |  | Legacy ElevenLabs default voice ID for Talk mode. | next read |

## tools

Global tool policy: what is allowed and denied, exec policy, subagents, sandboxing, loop detection and filesystem scope.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `tools.agentToAgent` | object |  | Policy for cross-agent session tool calls (sessions_send / sessions_history / cross-agent visibility). | next read |
| `tools.agentToAgent.allow` | string[] |  | Optional allowlist of agent IDs permitted to message each other. | next read |
| `tools.agentToAgent.enabled` | boolean |  | Whether one agent may message another at runtime. | next read |
| `tools.allow` | string[] |  | Absolute tool allowlist that replaces profile-derived defaults for strict environments. | next read |
| `tools.alsoAllow` | string[] |  | Extra tool allowlist entries merged on top of the selected tool profile and default policy. | next read |
| `tools.byProvider` | record of object |  | Per-provider tool allow/deny overrides keyed by channel/provider ID to tailor capabilities by surface. | next read |
| `tools.byProvider.*` | object |  |  | next read |
| `tools.deny` | string[] |  | Global tool denylist that blocks listed tools even when profile or provider rules would allow them. | next read |
| `tools.elevated` | object |  | Elevated tool access controls for privileged command surfaces that should only be reachable from trusted senders. | next read |
| `tools.elevated.allowFrom` | record of string \| number[] |  | Sender allow rules for elevated tools, usually keyed by channel/provider identity formats. | next read |
| `tools.elevated.enabled` | boolean |  | Enables elevated tool execution path when sender and policy checks pass. | next read |
| `tools.exec` | object |  | Exec-tool policy grouping for shell execution host, security mode, approval behavior, and runtime bindings. | next read |
| `tools.exec.applyPatch` | object |  |  | next read |
| `tools.exec.applyPatch.allowModels` | string[] |  | Optional allowlist of model ids (e.g. | next read |
| `tools.exec.applyPatch.enabled` | boolean |  | Experimental. Enables apply_patch for OpenAI models when allowed by tool policy. | next read |
| `tools.exec.applyPatch.workspaceOnly` | boolean | `true` | Restrict apply_patch paths to the workspace directory. | next read |
| `tools.exec.ask` | `off` \| `on-miss` \| `always` |  | Approval strategy for when exec commands require human confirmation before running. | next read |
| `tools.exec.backgroundMs` | integer |  |  | next read |
| `tools.exec.cleanupMs` | integer |  |  | next read |
| `tools.exec.host` | `sandbox` \| `gateway` \| `node` |  | Selects execution host strategy for shell commands, typically controlling local vs delegated execution environment. | next read |
| `tools.exec.node` | string |  | Node binding configuration for exec tooling when command execution is delegated through connected nodes. | next read |
| `tools.exec.nodeHost` | `allow` \| `deny` | `allow` | Whether an explicit host="node" may run on the user's Sidekick computer whatever tools.exec.host is set to. | next read |
| `tools.exec.nodeOutput` | object |  |  | next read |
| `tools.exec.notifyOnExit` | boolean |  | When true (default), an ordinary interactive exec registers an in-memory completion callback after backgrounding. | next read |
| `tools.exec.notifyOnExitEmptySuccess` | boolean |  | Deprecated compatibility setting. | next read |
| `tools.exec.pathPrepend` | string[] |  | Directories to prepend to PATH for exec runs (runtime/sandbox). | next read |
| `tools.exec.safeBinProfiles` | record of object |  | Optional per-binary safe-bin profiles (positional limits + allowed/denied flags). | next read |
| `tools.exec.safeBinTrustedDirs` | string[] |  | Additional explicit directories trusted for safe-bin path checks (PATH entries are never auto-trusted). | next read |
| `tools.exec.safeBins` | string[] |  | Allow stdin-only safe binaries to run without explicit allowlist entries. | next read |
| `tools.exec.security` | `deny` \| `allowlist` \| `full` |  | Execution security posture selector controlling sandbox/approval expectations for command execution. | next read |
| `tools.exec.strictInlineEval` | boolean |  | Require explicit approval for interpreter inline-eval forms such as `python -c`, `node -e`, `ruby -e`, or `osascript -e`. | next read |
| `tools.exec.timeoutSec` | integer |  |  | next read |
| `tools.fs` | object |  |  | next read |
| `tools.fs.workspaceOnly` | boolean | `false` | Restrict filesystem tools (read/write/edit/apply_patch) to the workspace directory. | next read |
| `tools.links` | object |  |  | next read |
| `tools.links.enabled` | boolean |  | Enable automatic link understanding pre-processing so URLs can be summarized before agent reasoning. | next read |
| `tools.links.maxLinks` | integer |  | Maximum number of links expanded per turn during link understanding. | next read |
| `tools.links.models` | object[] |  | Preferred model list for link understanding tasks, evaluated in order as fallbacks when supported. | next read |
| `tools.links.scope` | object |  | Controls when link understanding runs relative to conversation context and message type. | next read |
| `tools.links.timeoutSeconds` | integer |  | Per-link understanding timeout budget in seconds before unresolved links are skipped. | next read |
| `tools.loopDetection` | object |  |  | next read |
| `tools.loopDetection.criticalThreshold` | integer | `20` | Critical threshold for repetitive patterns when detector is enabled. | next read |
| `tools.loopDetection.detectors` | object |  |  | next read |
| `tools.loopDetection.detectors.genericRepeat` | boolean | `true` | Enable generic repeated same-tool/same-params loop detection. | next read |
| `tools.loopDetection.detectors.knownPollNoProgress` | boolean | `true` | Enable known poll tool no-progress loop detection. | next read |
| `tools.loopDetection.detectors.pingPong` | boolean | `true` | Enable ping-pong loop detection. | next read |
| `tools.loopDetection.enabled` | boolean | `false` | Enable repetitive tool-call loop detection and backoff safety checks. | next read |
| `tools.loopDetection.globalCircuitBreakerThreshold` | integer | `30` | Global no-progress breaker threshold. | next read |
| `tools.loopDetection.historySize` | integer | `30` | Tool history window size for loop detection. | next read |
| `tools.loopDetection.warningThreshold` | integer | `10` | Warning threshold for repetitive patterns when detector is enabled. | next read |
| `tools.media` | object |  |  | next read |
| `tools.media.audio` | object |  |  | next read |
| `tools.media.audio.attachments` | object |  | Attachment policy for audio inputs indicating which uploaded files are eligible for audio processing. | next read |
| `tools.media.audio.echoFormat` | string |  | Format string for the echoed transcript message. | next read |
| `tools.media.audio.echoTranscript` | boolean |  | Echo the audio transcript back to the originating chat before agent processing. | next read |
| `tools.media.audio.enabled` | boolean |  | Enable audio understanding so voice notes or audio clips can be transcribed/summarized for agent context. | next read |
| `tools.media.audio.language` | string |  | Preferred language hint for audio understanding/transcription when provider support is available. | next read |
| `tools.media.audio.maxBytes` | integer |  | Maximum accepted audio payload size in bytes before processing is rejected or clipped by policy. | next read |
| `tools.media.audio.maxChars` | integer |  | Maximum characters retained from audio understanding output to prevent oversized transcript injection. | next read |
| `tools.media.audio.models` | object[] |  | Ordered model preferences specifically for audio understanding, used before shared media model fallback. | next read |
| `tools.media.audio.prompt` | string |  | Instruction template guiding audio understanding output style, such as concise summary versus near-verbatim transcript. | next read |
| `tools.media.audio.scope` | object |  | Scope selector for when audio understanding runs across inbound messages and attachments. | next read |
| `tools.media.audio.timeoutSeconds` | integer |  | Timeout in seconds for audio understanding execution before the operation is cancelled. | next read |
| `tools.media.concurrency` | integer |  | Maximum number of concurrent media understanding operations per turn across image, audio, and video tasks. | next read |
| `tools.media.image` | object |  |  | next read |
| `tools.media.image.attachments` | object |  | Attachment handling policy for image inputs, including which message attachments qualify for image analysis. | next read |
| `tools.media.image.enabled` | boolean |  | Enable image understanding so attached or referenced images can be interpreted into textual context. | next read |
| `tools.media.image.maxBytes` | integer |  | Maximum accepted image payload size in bytes before the item is skipped or truncated by policy. | next read |
| `tools.media.image.maxChars` | integer |  | Maximum characters returned from image understanding output after model response normalization. | next read |
| `tools.media.image.models` | object[] |  | Ordered model preferences specifically for image understanding when you want to override shared media models. | next read |
| `tools.media.image.prompt` | string |  | Instruction template used for image understanding requests to shape extraction style and detail level. | next read |
| `tools.media.image.scope` | object |  | Scope selector for when image understanding is attempted (for example only explicit requests versus broader auto-detection). | next read |
| `tools.media.image.timeoutSeconds` | integer |  | Timeout in seconds for each image understanding request before it is aborted. | next read |
| `tools.media.models` | object[] |  | Shared fallback model list used by media understanding tools when modality-specific model lists are not set. | next read |
| `tools.media.video` | object |  |  | next read |
| `tools.media.video.attachments` | object |  | Attachment eligibility policy for video analysis, defining which message files can trigger video processing. | next read |
| `tools.media.video.enabled` | boolean |  | Enable video understanding so clips can be summarized into text for downstream reasoning and responses. | next read |
| `tools.media.video.maxBytes` | integer |  | Maximum accepted video payload size in bytes before policy rejection or trimming occurs. | next read |
| `tools.media.video.maxChars` | integer |  | Maximum characters retained from video understanding output to control prompt growth. | next read |
| `tools.media.video.models` | object[] |  | Ordered model preferences specifically for video understanding before shared media fallback applies. | next read |
| `tools.media.video.prompt` | string |  | Instruction template for video understanding describing desired summary granularity and focus areas. | next read |
| `tools.media.video.scope` | object |  | Scope selector controlling when video understanding is attempted across incoming events. | next read |
| `tools.media.video.timeoutSeconds` | integer |  | Timeout in seconds for each video understanding request before cancellation. | next read |
| `tools.message` | object |  |  | next read |
| `tools.message.allowCrossContextSend` | boolean |  | Legacy override: allow cross-context sends across all providers. | next read |
| `tools.message.broadcast` | object |  |  | next read |
| `tools.message.broadcast.enabled` | boolean | `true` | Enable broadcast action. | next read |
| `tools.message.crossContext` | object |  |  | next read |
| `tools.message.crossContext.allowAcrossProviders` | boolean | `false` | Allow sends across different providers. | next read |
| `tools.message.crossContext.allowWithinProvider` | boolean | `true` | Allow sends to other channels within the same provider. | next read |
| `tools.message.crossContext.marker.enabled` | boolean | `true` | Add a visible origin marker when sending cross-context. | next read |
| `tools.message.crossContext.marker.prefix` | string |  | Text prefix for cross-context markers (supports "{channel}"). | next read |
| `tools.message.crossContext.marker.suffix` | string |  | Text suffix for cross-context markers (supports "{channel}"). | next read |
| `tools.profile` | `minimal` \| `coding` \| `messaging` \| `full` |  | Global tool profile name used to select a predefined tool policy baseline before applying allow/deny overrides. | next read |
| `tools.sandbox` | object |  | Tool policy wrapper for sandboxed agent executions so sandbox runs can have distinct capability boundaries. | next read |
| `tools.sandbox.tools` | object |  | Allow/deny tool policy applied when agents run in sandboxed execution environments. | next read |
| `tools.sessions` | object |  |  | next read |
| `tools.sessions.visibility` | `self` \| `tree` \| `agent` \| `all` |  | Controls which sessions can be targeted by sessions_list/sessions_history/sessions_send. | next read |
| `tools.sessions_spawn` | object |  |  | next read |
| `tools.sessions_spawn.attachments` | object |  |  | next read |
| `tools.subagents` | object |  | Tool policy wrapper for spawned subagents to restrict or expand tool availability compared to parent defaults. | next read |
| `tools.subagents.tools` | object |  | Allow/deny tool policy applied to spawned subagent runtimes for per-subagent hardening. | next read |
| `tools.web` | object |  | Web-tool policy grouping for search/fetch providers, limits, and fallback behavior tuning. | next read |
| `tools.web.fetch` | object |  |  | next read |
| `tools.web.fetch.cacheTtlMinutes` | number |  | Cache TTL in minutes for web_fetch results. | next read |
| `tools.web.fetch.enabled` | boolean |  | Enable the web_fetch tool (lightweight HTTP fetch). | next read |
| `tools.web.fetch.firecrawl.apiKey` | string \| SecretRef |  | Firecrawl API key (fallback: FIRECRAWL_API_KEY env var). | next read |
| `tools.web.fetch.firecrawl.baseUrl` | string |  | Firecrawl base URL (e.g. https://api.firecrawl.dev or custom endpoint). | next read |
| `tools.web.fetch.firecrawl.enabled` | boolean |  | Enable Firecrawl fallback for web_fetch (if configured). | next read |
| `tools.web.fetch.firecrawl.maxAgeMs` | integer |  | Firecrawl maxAge (ms) for cached results when supported by the API. | next read |
| `tools.web.fetch.firecrawl.onlyMainContent` | boolean | `true` | When true, Firecrawl returns only the main content. | next read |
| `tools.web.fetch.firecrawl.timeoutSeconds` | integer |  | Timeout in seconds for Firecrawl requests. | next read |
| `tools.web.fetch.maxChars` | integer |  | Max characters returned by web_fetch (truncated). | next read |
| `tools.web.fetch.maxCharsCap` | integer |  | Hard cap for web_fetch maxChars (applies to config and tool calls). | next read |
| `tools.web.fetch.maxRedirects` | integer | `3` | Maximum redirects allowed for web_fetch. | next read |
| `tools.web.fetch.readability` | boolean |  | Use Readability to extract main content from HTML (fallbacks to basic HTML cleanup). | next read |
| `tools.web.fetch.timeoutSeconds` | integer |  | Timeout in seconds for web_fetch requests. | next read |
| `tools.web.fetch.userAgent` | string |  | Override User-Agent header for web_fetch requests. | next read |
| `tools.web.search` | object |  |  | next read |
| `tools.web.search.apiKey` | string \| SecretRef |  |  | next read |
| `tools.web.search.brave.apiKey` | string \| SecretRef |  |  | next read |
| `tools.web.search.brave.baseUrl` | string |  |  | next read |
| `tools.web.search.brave.mode` | string |  |  | next read |
| `tools.web.search.brave.model` | string |  |  | next read |
| `tools.web.search.cacheTtlMinutes` | number |  | Cache TTL in minutes for web_search results. | next read |
| `tools.web.search.enabled` | boolean |  | Enable the web_search tool (requires a provider API key). | next read |
| `tools.web.search.firecrawl.apiKey` | string \| SecretRef |  |  | next read |
| `tools.web.search.firecrawl.baseUrl` | string |  |  | next read |
| `tools.web.search.firecrawl.model` | string |  |  | next read |
| `tools.web.search.gemini.apiKey` | string \| SecretRef |  |  | next read |
| `tools.web.search.gemini.baseUrl` | string |  |  | next read |
| `tools.web.search.gemini.model` | string |  |  | next read |
| `tools.web.search.grok.apiKey` | string \| SecretRef |  |  | next read |
| `tools.web.search.grok.baseUrl` | string |  |  | next read |
| `tools.web.search.grok.inlineCitations` | boolean |  |  | next read |
| `tools.web.search.grok.model` | string |  |  | next read |
| `tools.web.search.kimi.apiKey` | string \| SecretRef |  |  | next read |
| `tools.web.search.kimi.baseUrl` | string |  |  | next read |
| `tools.web.search.kimi.mode` | `pro` \| `basic` | `pro` | Kimi search API tier: "pro" (default) returns each result with the page passages most relevant to the query; "basic" returns a snippet per result and costs less per call (https://platform.kimi.ai/docs/pricing/websearch). | next read |
| `tools.web.search.kimi.model` | string |  | Deprecated compatibility key. | next read |
| `tools.web.search.maxResults` | integer |  | Number of results to return (1-10). | next read |
| `tools.web.search.perplexity.apiKey` | string \| SecretRef |  |  | next read |
| `tools.web.search.perplexity.baseUrl` | string |  |  | next read |
| `tools.web.search.perplexity.model` | string |  |  | next read |
| `tools.web.search.provider` | string |  | Search provider id. Auto-detected from available API keys if omitted. | next read |
| `tools.web.search.timeoutSeconds` | integer |  | Timeout in seconds for web_search requests. | next read |

## ui

Accent colour and assistant presentation in the web UI.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `ui.assistant` | object |  | Assistant display identity settings for name and avatar shown in UI surfaces. | next read |
| `ui.assistant.avatar` | string |  | Assistant avatar image source used in UI surfaces (URL, path, or data URI depending on runtime support). | next read |
| `ui.assistant.name` | string |  | Display name shown for the assistant in UI views, chat chrome, and status contexts. | next read |
| `ui.frameAncestors` | string[] |  | Origins allowed to embed the compact presentation route (/chat/.?presentation=compact) in a frame, such as a pinned browser-extension origin. | next read |
| `ui.seamColor` | string |  | Primary accent color used by UI surfaces for emphasis, badges, and visual identity cues. | next read |

## update

The update channel and the checks that run at startup.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `update.auto` | object |  |  | restart |
| `update.auto.betaCheckIntervalHours` | number | `1` | How often beta-channel checks run in hours. | restart |
| `update.auto.enabled` | boolean | `false` | Enable background auto-update for package installs. | restart |
| `update.auto.stableDelayHours` | number | `6` | Minimum delay before stable-channel auto-apply starts. | restart |
| `update.auto.stableJitterHours` | number | `12` | Extra stable-channel rollout spread window in hours. | restart |
| `update.channel` | `stable` \| `beta` \| `dev` |  | Update channel for git + npm installs ("stable", "beta", or "dev"). | restart |
| `update.checkOnStart` | boolean | `true` | Check for npm updates when the runtime starts. | restart |

## web

The web surface this installation serves. The WhatsApp extension claims `web` as its reload prefix, so these keys apply hot while that extension is loaded and force a restart when it is not.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `web.enabled` | boolean |  | Enables the web channel runtime and related websocket lifecycle behavior. | hot |
| `web.heartbeatSeconds` | integer |  | Sentry interval in seconds for web channel connectivity and liveness maintenance. | hot |
| `web.reconnect` | object |  | Reconnect backoff policy for web channel reconnect attempts after transport failure. | hot |
| `web.reconnect.factor` | number |  | Exponential backoff multiplier used between reconnect attempts in web channel retry loops. | hot |
| `web.reconnect.initialMs` | number |  | Initial reconnect delay in milliseconds before the first retry after disconnection. | hot |
| `web.reconnect.jitter` | number |  | Randomization factor (0-1) applied to reconnect delays to desynchronize clients after outage events. | hot |
| `web.reconnect.maxAttempts` | integer |  | Maximum reconnect attempts before giving up for the current failure sequence (0 means no retries). | hot |
| `web.reconnect.maxMs` | number |  | Maximum reconnect backoff cap in milliseconds to bound retry delay growth over repeated failures. | hot |

## wizard

State recorded by the last guided setup run. System managed; do not hand-edit.

| Key | Type | Default | Meaning | Applies |
|---|---|---|---|---|
| `wizard.lastRunAt` | string |  | ISO timestamp for when the setup wizard most recently completed on this host. | next read |
| `wizard.lastRunCommand` | string |  | Command invocation recorded for the latest wizard run to preserve execution context. | next read |
| `wizard.lastRunCommit` | string |  | Source commit identifier recorded for the last wizard execution in development builds. | next read |
| `wizard.lastRunMode` | `local` \| `remote` |  | Wizard execution mode recorded as "local" or "remote" for the most recent setup flow. | next read |
| `wizard.lastRunVersion` | string |  | Player One version recorded at the time of the most recent wizard run on this config. | next read |

## How this page is produced

Generated from `runtime/src/config/schema.base.generated.ts` at commit `d5072acf9` by `scripts/docs/generate-config-keys.py`. That module is written from the Zod schema in `runtime/src/config/zod-schema.ts` by `runtime/scripts/generate-base-config-schema.ts`, and carries the key paths, types, enum values and field help. The Applies column mirrors the reload rules in `runtime/src/gateway/config-reload-plan.ts` and the reload prefixes each channel extension declares. The section summaries are written by hand from the `config-*` skills the runtime ships.

## Related

- [Configuration](../runtime/configuration.md)
- [The canon: one owner per fact](../runtime/canon.md)
- [Tools and tool policy](../runtime/tools.md)
- [Skills mechanism](../runtime/skills.md)
- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)
- [Environment variables](environment.md)
- [Models, providers and routing](../subsystems/models.md)
- [Vault](../subsystems/vault.md)
- [Channels and communication](../subsystems/channels.md)
- [Self-hosting](../operate/self-hosting.md)
- [Your installation](https://docs.1p.dev/parts/your-installation/)
