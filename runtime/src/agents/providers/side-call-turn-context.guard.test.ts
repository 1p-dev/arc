import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { createDoorTreeIndex, type DoorSeed, walkDoorCallers } from "../../../test/helpers/door-callers.js";
import { codeOf, RUNTIME_ROOT, sourceFilesIn } from "../../../test/helpers/source-tree.js";

/**
 * Other people's use covers side calls (T-1207): every key a part takes is judged by the turn it is for, at the two key
 * doors (the provider access seam and chat's key lookup, `agents/turn-use-scope.ts`). A call that says nothing, inside
 * no run, is an unknown turn: outside. So a caller this guard has not heard of can only refuse too much, never hand an
 * outsider's turn an account that is off for it, unless it WIDENS the turn: says it is for no turn, enters a scope of
 * its own, passes an inside context, or takes a key by a road with no switch at all.
 *
 * Two checks, over every source file of the runtime and its extensions:
 *
 * 1. THE CALLERS (`CALLERS`): each file that uses a door, directly or through a helper any number of files away
 *    (`test/helpers/door-callers.ts`, walked by exported symbol, not by import), is listed with how its turn reaches
 *    the door. An unlisted caller fails, and so does a listed file that no longer calls. Being listed stops nothing.
 * 2. THE WIDENERS (`WIDENERS`): each file that can widen the turn is named with its reason, and no extension may.
 *
 * Steps 3 and 4 of the plan edit their own rows here as their callers start passing the turn.
 */

const SEEDS: readonly DoorSeed[] = [
  { file: "src/agents/providers/provider-access.ts", name: "resolveProviderAccess" },
  // A status read hands out no key: its callers are listed, and it hands no door on.
  { file: "src/agents/providers/provider-access.ts", name: "providerAccessStatus", handsOn: false },
  // Test of one named account: the key of an account named, for no turn (joined with a run's turn when one asks).
  { file: "src/agents/providers/provider-access.ts", name: "resolveAccountConnection" },
  { file: "src/agents/model-auth.ts", name: "resolveApiKeyForProvider" },
  { file: "src/agents/model-auth.ts", name: "getApiKeyForModel" },
  // A named account's key with no switch at all (the router's own discovery needs it so): listed, never from an extension.
  { file: "src/agents/auth-profiles/oauth.ts", name: "resolveApiKeyForProfile", handsOn: false },
  // Keys taken for no turn, handed to whoever asks (discovery's readers, the proxy's listing): callers listed.
  {
    file: "src/agents/providers/discovery-cache.ts",
    name: "resolveStoredProviderApiKey",
    handsOn: false,
  },
  {
    file: "src/agents/providers/discovery-cache.ts",
    name: "resolveProviderApiKeyFromAuthStore",
    handsOn: false,
  },
  {
    file: "src/gateway/protocol-proxy-inference.ts",
    name: "listProtocolProxyModels",
    handsOn: false,
  },
];

/**
 * Exported declarations that take a door's key for no turn and return NO key (a listing, a probe's result, a screen's
 * payload, a command), each with why. Any other declaration that takes a key for no turn must be a seed above.
 */
const NO_KEY_TURN_SETTERS: Record<string, string> = {
  "src/agents/providers/discovery-cache.ts#maybeRefreshProviderDiscovery":
    "refreshes the discovery cache: models, no key",
  "src/agents/providers/discovery-cache.ts#refreshProviderDiscovery": "refreshes the discovery cache: models, no key",
  "src/agents/providers/discovery-cache.ts#refreshProviderDiscoveryNow":
    "refreshes the discovery cache: models, no key",
  "src/agents/providers/discovery-cache.ts#startProviderDiscovery": "starts discovery at boot",
  "src/agents/providers/discovery-cache.ts#syncRouterProviderBackground": "a router's model sync: models, no key",
  "src/agents/providers/discovery-cache.ts#waitForProviderList":
    "waits for a provider's first model list: models, no key",
  "src/agents/providers/discovery-cache.ts#refreshDiscoveryForVaultItem":
    "refreshes discovery after a Vault item changes: models, no key",
  "src/agents/providers/discovery-cache.ts#syncRouterProviderDiscoveryNow": "a router's model sync: models, no key",
  "src/commands/models/scan.ts#modelsScanCommand": "the models scan command, the operator's",
  "src/embeddings/probe.ts#probeEmbeddingModel": "the embedding probe's result, no key",
  "src/gateway/server-methods/account-test.ts#accountTestHandlers": "Test on the Accounts page: its result, no key",
  "src/gateway/server-methods/model-purposes.ts#modelPurposesHandlers": "the model pages' RPC: a payload, no key",
  "src/gateway/server-methods/model-purposes.ts#modelPurposesPayload": "the model pages' payload, no key",
  "src/agents/auto-model/available.ts#autoModelUnavailable": "whether Auto can start: a refusal or none, no key",
  "src/gateway/auto-title/titler.ts#scheduleAutoTitle":
    "schedules a title; it enters the titled chat's turn before any key",
  "src/judge/probe.ts#probeJudgementModel": "Test on the Decision Models page: a verdict, no key",
  "src/infra/clawhub.ts#resolveClawHubAuthToken": "the skills store's own token: no provider account, no switch",
  "src/infra/clawhub.ts#listClawHubSkills": "the skills store: its listing",
  "src/infra/clawhub.ts#searchClawHubSkills": "the skills store: its search",
  "src/infra/clawhub.ts#searchClawHubPackages": "the skills store: its search",
  "src/infra/clawhub.ts#fetchClawHubSkillDetail": "the skills store: a detail",
  "src/infra/clawhub.ts#fetchClawHubPackageDetail": "the skills store: a detail",
  "src/infra/clawhub.ts#fetchClawHubPackageVersion": "the skills store: a version",
  "src/infra/clawhub.ts#downloadClawHubSkillArchive": "the skills store: an archive",
  "src/infra/clawhub.ts#downloadClawHubPackageArchive": "the skills store: an archive",
};

/** How a caller's turn reaches the door. */
type Class = { kind: string; why: string };

const DOOR: Class = {
  kind: "door",
  why: "a key door itself: it judges the turn (effectiveTurnUseContext) and hands its pool (poolId) to the account selector",
};
const EXPLICIT: Class = {
  kind: "explicit",
  why: "passes or enters the turn it reads (the run's own context, readHeldRunTurnUseContext, the request's or the message's turn, a call's CALLER_TURN_CONTEXT, a dictation connection's turn); its pool is the pool of that same context (poolId), read from the run or its session",
};
const OUTSIDE: Class = {
  kind: "outside",
  why: "the operator's own, for no turn: a screen, Test, a probe, discovery, a CLI, the skills store, the proxy's model listing (OUTSIDE_ANY_TURN or runOutsideAnyTurn; joined with a run's turn when one asks); it names no pool, so it reads Default Pool, as it always has",
};
const NO_SWITCH: Class = {
  kind: "no-switch",
  why: "takes a named account's key with no switch (resolveApiKeyForProfile) for usage reads, setup and the read of an account's own model list, the operator's own; Use in Arc already keeps these accounts out (#1014)",
};
const RUN: Class = {
  kind: "run",
  why: "an agent's tool or a helper a tool calls: inside a run, carried by the run's scope (pi-embedded-runner/run.ts, the agent tool door); the run's pool (poolId) rides the same scope, re-entered inside a lane's task",
};
const CARRIED: Class = {
  kind: "carried",
  why: "called inside a scope a turn's own door enters before, beside or after the run (the inbound reply's withInboundTurnUseScope, the ACP path's, the MCP door's, Discord's audio preflight): that scope carries it, pool included (poolId, read from the session as its chat resolves it), else an unknown turn that reads Default Pool",
};
const CHANNEL: Class = {
  kind: "channel",
  why: "a channel's inbound door: it reaches inbound understanding inside the scope its dispatch enters (Telegram's, Discord's preflight), else an unknown turn",
};
const LISTING: Class = {
  kind: "listing",
  why: "the operator's own screen or RPC reading a listing taken for no turn (the endpoint's models, a router's discovery): it sends nothing for a turn",
};
const REGISTRY: Class = {
  kind: "registry",
  why: "registers or starts what calls a door (a CLI command, the gateway's start, a plugin's entry): it makes no call for a turn itself",
};

const CALLERS: Record<string, Class> = {
  "src/agents/model-auth.ts": DOOR,
  "src/agents/providers/provider-access.ts": DOOR,
  "extensions/discord/src/voice/manager.ts": EXPLICIT,
  "extensions/voice-call/src/webhook.ts": EXPLICIT,
  "src/agents/pi-embedded-runner/compact.ts": EXPLICIT,
  "src/agents/pi-embedded-runner/run.ts": EXPLICIT,
  "src/agents/pi-extensions/compaction-safeguard.ts": EXPLICIT,
  "src/agents/session-input/gateway.ts": EXPLICIT,
  "src/auto-reply/reply/dispatch-acp.ts": EXPLICIT,
  "src/auto-reply/reply/get-reply.ts": EXPLICIT,
  "src/gateway/auto-title/titler.ts": EXPLICIT,
  "src/gateway/protocol-proxy-account-walk.ts": EXPLICIT,
  "src/gateway/protocol-proxy-anthropic-strict.ts": EXPLICIT,
  "src/gateway/protocol-proxy-anthropic.ts": EXPLICIT,
  "src/gateway/protocol-proxy-openai.ts": EXPLICIT,
  "src/gateway/server-methods/agent-audio-transcription.ts": EXPLICIT,
  "src/gateway/server-methods/chat-append.ts": EXPLICIT,
  "src/tts/speech-kind.ts": EXPLICIT,
  "src/tts/tts-core.ts": EXPLICIT,
  "src/tts/tts.ts": EXPLICIT,
  "src/voice/connection.ts": EXPLICIT,
  "src/voice/dictation/sessions.ts": EXPLICIT,
  "src/voice/phone-line-voice.ts": EXPLICIT,
  "src/agents/btw.ts": CARRIED,
  "src/agents/routing/helper-chat.runtime.ts": CARRIED,
  "src/agents/simple-completion.ts": CARRIED,
  "src/auto-reply/reply/auto-topic-label.ts": CARRIED,
  "src/auto-reply/reply/commands-btw.ts": CARRIED,
  "src/auto-reply/reply/commands-context-report.ts": CARRIED,
  "src/auto-reply/reply/commands-export-session.ts": CARRIED,
  "src/auto-reply/reply/commands-handlers.runtime.ts": CARRIED,
  "src/auto-reply/reply/commands-info.ts": CARRIED,
  "src/auto-reply/reply/commands-system-prompt.ts": CARRIED,
  "src/auto-reply/reply/get-reply-inline-actions.ts": CARRIED,
  "src/gateway/server-methods/memory-search.ts": CARRIED,
  "src/mcp-server/tools/index.ts": CARRIED,
  "src/mcp-server/tools/memory.ts": CARRIED,
  "src/mcp-server/tools/search-shape.ts": CARRIED,
  "src/mcp-server/tools/session-search.ts": CARRIED,
  "src/mcp-server/tools/session-tools.ts": CARRIED,
  "src/media-understanding/apply.ts": CARRIED,
  "src/media-understanding/audio-preflight.ts": CARRIED,
  "src/media-understanding/audio-transcription-runner.ts": CARRIED,
  "src/media-understanding/workspace-attachment-preprocessor.ts": CARRIED,
  "src/search/chat-meaning/deps.ts": CARRIED,
  "src/search/context-search-hydrated.runtime.ts": CARRIED,
  "src/search/context-search-providers.ts": CARRIED,
  "src/search/context-search-ranker.runtime.ts": CARRIED,
  "src/search/context-search.ts": CARRIED,
  "src/search/harness-search.ts": CARRIED,
  "src/search/hydrate/judge.runtime.ts": CARRIED,
  "src/search/space-fit.runtime.ts": CARRIED,
  "src/sessions/chat-attachment-manifest.ts": CARRIED,
  "extensions/firecrawl/src/firecrawl-scrape-tool.ts": RUN,
  "extensions/firecrawl/src/firecrawl-search-tool.ts": RUN,
  "extensions/openai-codex/codex-image-generation-provider.ts": RUN,
  "extensions/tavily/src/tavily-extract-tool.ts": RUN,
  "extensions/tavily/src/tavily-search-tool.ts": RUN,
  "src/agents/auth-profile-rotation.ts": RUN,
  "src/agents/auto-model/run.ts": RUN,
  "src/agents/pi-embedded-runner/run/attempt.ts": RUN,
  "src/agents/pi-tools.ts": RUN,
  "src/agents/player-one-tools.ts": RUN,
  "src/agents/routing/helper-model.runtime.ts": RUN,
  "src/agents/skills/config.ts": RUN,
  "src/agents/team-chat/runtime.ts": RUN,
  "src/agents/team-chat/start-team.ts": RUN,
  "src/agents/tools/browser-tool.goal.browser.ts": RUN,
  "src/agents/tools/browser-tool.goal.ts": RUN,
  "src/agents/tools/browser-tool.locate.cover.ts": RUN,
  "src/agents/tools/browser-tool.locate.cutoff.ts": RUN,
  "src/agents/tools/browser-tool.locate.ts": RUN,
  "src/agents/tools/browser-tool.read.ts": RUN,
  "src/agents/tools/browser-tool.ts": RUN,
  "src/agents/tools/core-tools-install.ts": RUN,
  "src/agents/tools/decide-tool.ts": RUN,
  "src/agents/tools/embeddings-tool.ts": RUN,
  "src/agents/tools/image-generate-tool.ts": RUN,
  "src/agents/tools/media-tool-shared.ts": RUN,
  "src/agents/tools/models.ts": RUN,
  "src/agents/tools/nodes-steps.locate.ts": RUN,
  "src/agents/tools/nodes-tool.ts": RUN,
  "src/agents/tools/pdf-tool.ts": RUN,
  "src/agents/tools/providers-connect-router.verify.ts": RUN,
  "src/agents/tools/web-fetch.ts": RUN,
  "src/agents/tools/web-search.ts": RUN,
  "src/browser/goal/goal.runtime.ts": RUN,
  "src/browser/locate/expect.runtime.ts": RUN,
  "src/browser/locate/locate.runtime.ts": RUN,
  "src/browser/locate/read.runtime.ts": RUN,
  "src/embeddings/binding.ts": RUN,
  "src/embeddings/kind-embedder.ts": RUN,
  "src/embeddings/kind.ts": RUN,
  "src/embeddings/ollama.ts": RUN,
  "src/embeddings/on-connection.ts": RUN,
  "src/embeddings/provider.ts": RUN,
  "src/gateway/agent-tool-door.ts": RUN,
  "src/image-generation/access.ts": RUN,
  "src/image-generation/openai-compatible-provider.ts": RUN,
  "src/image-generation/runtime.ts": RUN,
  "src/judge/chat-fallback.runtime.ts": RUN,
  "src/judge/service.ts": RUN,
  "src/judge/turn-refusal.ts": RUN,
  "src/media-understanding/image-runtime.ts": RUN,
  "src/media-understanding/image.ts": RUN,
  "src/media-understanding/media-kind.ts": RUN,
  "src/media-understanding/provider-connection.ts": RUN,
  "src/media-understanding/recording-transcriber.ts": RUN,
  "src/media-understanding/runner.entries.ts": RUN,
  "src/media-understanding/runner.ts": RUN,
  "src/media-understanding/runtime.ts": RUN,
  "src/teams/placement/placement.runtime.ts": RUN,
  "src/voice/tool/voice-test.ts": RUN,
  "src/voice/tool/voice-tool.ts": RUN,
  "src/web-search/connection.ts": RUN,
  "src/web-search/runtime.ts": RUN,
  "src/web-search/search-kind.ts": RUN,
  "src/agents/auto-model/available.ts": OUTSIDE,
  "src/agents/providers/account-probe.ts": OUTSIDE,
  "src/agents/providers/discovery-cache.ts": OUTSIDE,
  "src/commands/models/scan.ts": OUTSIDE,
  "src/embeddings/probe.ts": OUTSIDE,
  "src/gateway/protocol-proxy-inference.ts": OUTSIDE,
  "src/gateway/server-maintenance.ts": OUTSIDE,
  "src/gateway/server-methods/account-test.ts": OUTSIDE,
  "src/gateway/server-methods/chat-meaning.ts": OUTSIDE,
  "src/gateway/server-methods/model-purposes.ts": OUTSIDE,
  "src/infra/clawhub.ts": OUTSIDE,
  "src/judge/probe.ts": OUTSIDE,
  "src/gateway/server-methods/api-keys.ts": LISTING,
  "src/gateway/server-methods/providers.ts": LISTING,
  "src/gateway/default-model-move.ts": NO_SWITCH,
  "src/agents/cooldown/usage-provider.ts": NO_SWITCH,
  "src/commands/onboard-non-interactive/api-keys.ts": NO_SWITCH,
  "src/infra/provider-usage.auth.ts": NO_SWITCH,
  "src/gateway/account-model-list.ts": NO_SWITCH,
  "extensions/discord/src/channel.ts": CHANNEL,
  "extensions/discord/src/monitor/message-handler.preflight.ts": CHANNEL,
  "extensions/discord/src/monitor/message-handler.ts": CHANNEL,
  "extensions/discord/src/monitor/preflight-audio.runtime.ts": CHANNEL,
  "extensions/discord/src/monitor/preflight-audio.ts": CHANNEL,
  "extensions/discord/src/monitor/provider.ts": CHANNEL,
  "extensions/telegram/src/bot-message-context.body.ts": CHANNEL,
  "extensions/telegram/src/bot-message-context.ts": CHANNEL,
  "extensions/telegram/src/bot-message-dispatch.ts": CHANNEL,
  "extensions/telegram/src/bot-message.ts": CHANNEL,
  "extensions/telegram/src/bot.ts": CHANNEL,
  "extensions/telegram/src/channel.ts": CHANNEL,
  "extensions/telegram/src/media-understanding.runtime.ts": CHANNEL,
  "extensions/telegram/src/monitor.ts": CHANNEL,
  "extensions/telegram/src/polling-session.ts": CHANNEL,
  "extensions/telegram/src/sticker-cache.ts": CHANNEL,
  "extensions/telegram/src/webhook.ts": CHANNEL,
  "extensions/discord/index.ts": REGISTRY,
  "extensions/firecrawl/index.ts": REGISTRY,
  "extensions/memory-lancedb/index.ts": REGISTRY,
  "extensions/openai-codex/index.ts": REGISTRY,
  "extensions/tavily/index.ts": REGISTRY,
  "extensions/telegram/index.ts": REGISTRY,
  "src/bundled-web-search-registry.ts": REGISTRY,
  "src/channels/plugins/bundled.ts": REGISTRY,
  "src/gateway/server-methods.ts": REGISTRY,
  "src/image-generation/bundled-providers.ts": REGISTRY,
  "src/plugins/contracts/registry.ts": REGISTRY,
  "src/plugins/runtime/index.ts": REGISTRY,
  "src/plugins/runtime/runtime-discord-ops.runtime.ts": REGISTRY,
  "src/plugins/runtime/runtime-telegram-ops.runtime.ts": REGISTRY,
};

/**
 * Each file that can WIDEN the turn a key is for, with why it may: it says a call is for no turn (`OUTSIDE_ANY_TURN`,
 * `runOutsideAnyTurn`), enters a scope of its own (`runInTurnUseScope`), passes an inside context it did not read
 * (`INSIDE_TURN_USE_CONTEXT`, an inside literal), or takes a key by a road with no switch (`resolveApiKeyForProfile`,
 * `resolveAccountConnection`). No extension may.
 */
const WIDENERS: Record<string, string> = {
  "src/agents/turn-use-scope.ts": "defines the scope, the no-turn word and the join",
  "src/agents/pi-embedded-runner/run.ts":
    "enters the run's own turn, read from its origin (turnUseContext), with the pool the run resolved (poolId)",
  "src/agents/routing/helper-model.runtime.ts":
    "withHelperPoolScope: enters the scope's own turn with the helper context's pool (resolveHelperPoolScope) when the scope names none; the flags are the scope's, or an unknown turn's, never wider",
  "src/gateway/agent-tool-door.ts": "enters the held run's turn (readHeldRunTurnUseContext) for a harness's tools",
  "src/gateway/agent-tool-door-invoke.ts":
    "enters the held run's turn (readHeldRunTurnUseContext) for a harness's tool call",
  "src/gateway/harness-pool/key-turn-context.ts":
    "reads a proxy key's turn: inside only for the operator's own harness session or owner key (#1018)",
  "src/agents/providers/provider-access.ts": "resolveAccountConnection: Test of one named account, for no turn",
  "src/agents/model-auth.ts": "resolveApiKeyForProfile: the named account's key once the turn is judged",
  "src/agents/auth-profiles/oauth.ts": "defines resolveApiKeyForProfile",
  "src/agents/auth-profiles.ts": "re-exports resolveApiKeyForProfile for core",
  "src/plugin-sdk/agent-runtime.ts":
    "re-exports resolveApiKeyForProfile (no extension may call it: the caller check below)",
  "src/gateway/default-model-move.ts":
    "resolveApiKeyForProfile: whether a direct key is a setup token, for the operator's offer; compared here, sent nowhere",
  "src/agents/cooldown/usage-provider.ts": "resolveApiKeyForProfile: usage reads, the operator's",
  "src/infra/provider-usage.auth.ts": "resolveApiKeyForProfile: usage reads, the operator's",
  "src/gateway/account-model-list.ts":
    "resolveApiKeyForProfile: the model list of an account chats may use by themselves, for the operator's offer; it runs no model",
  "src/commands/onboard-non-interactive/api-keys.ts": "resolveApiKeyForProfile: setup, the operator's",
  "src/agents/providers/account-probe.ts": "OUTSIDE_ANY_TURN: the account probe (Test, models list --probe)",
  "src/agents/tools/providers-connect-router.verify.ts":
    "resolveAccountConnection: an agent's check of the router it connects, in its run (joined with the run's turn)",
  "src/agents/providers/discovery-cache.ts": "runOutsideAnyTurn: model discovery fills a shared cache, for no turn",
  "src/commands/models/scan.ts": "OUTSIDE_ANY_TURN: the models scan command",
  "src/embeddings/probe.ts": "OUTSIDE_ANY_TURN: the embedding probe (Test)",
  "src/gateway/server-methods/account-test.ts": "OUTSIDE_ANY_TURN: Test on the Accounts page",
  "src/gateway/server-methods/model-purposes.ts":
    "runOutsideAnyTurn: the model pages' shared payload, and the same lists for the pool of the chat an owner connection names (resolveCallerTurnUseContext); a listing, no key",
  "src/infra/clawhub.ts": "OUTSIDE_ANY_TURN: the skills store's own token",
  "src/auto-reply/reply/inbound-turn-use.ts":
    "withInboundTurnUseScope: enters the message's own turn (readTurnUseContextOfRun over its facts) before the run",
  "src/auto-reply/reply/get-reply.ts":
    "enters the message's own turn for inbound media, voice notes, Auto's ask and inline actions",
  "src/auto-reply/reply/dispatch-acp.ts": "enters the ACP turn's own context (useContext) for its inbound media",
  "src/agents/agent-harness/auto-before-start.ts":
    "leaves the starter's scope for Auto's ask before a new chat starts: enters the chat's pool with the stricter of both turns' flags",
  "src/commands/agent.ts": "enters the run's own turn (readTurnUseContextOfRun) for Auto's ask before the run",
  "src/gateway/auto-title/titler.ts":
    "leaves the scheduling run's scope, then enters the titled chat's last turn (readSessionLastTurnUseContext)",
  "src/mcp-server/tool-runner.ts":
    "enters the MCP session's held turn, else its active turn's origin, else sessionTurnUseContext(actor.sessionKey) between turns (T-1208); on the key door, unheldKeyTurnContext (#1018)",
  "src/gateway/server-methods/agent-audio-transcription.ts":
    "enters a voice note's turn (the dictation rule) for its transcription",
  "src/gateway/server-methods/chat-append.ts": "enters the dictation rule's turn for chat.appendMessage's recordings",
  "src/agents/session-input/gateway.ts":
    "enters the turn its steer is judged by (readTurnUseContextOfRun) for a queued delivery's attachments",
  "src/agents/auto-model/available.ts":
    "runOutsideAnyTurn: whether Auto can start, a status read of the decision model for the operator's own start",
  "src/gateway/server-maintenance.ts": "runOutsideAnyTurn: the chat index back-fill, the operator's own index",
  "src/gateway/server-methods/chat-meaning.ts": "runOutsideAnyTurn: the chat index RPCs, the operator's own index",
  "src/judge/probe.ts": "runOutsideAnyTurn: Test on the Decision Models page, a verdict",
  "src/gateway/call-answers-notice.ts":
    "OUTSIDE_ANY_TURN: which voices can answer calls, the operator's notice at boot",
  "src/gateway/server-methods/providers.ts":
    "resolveProviderApiKeyFromAuthStore: the operator's discover RPC, a router's key to list its models",
  "src/gateway/protocol-proxy-inference.ts":
    "OUTSIDE_ANY_TURN: the proxy's model listing (a request runs on its own turn, proxyRequestTurnUseContext)",
  "src/gateway/harness-pool/pool.ts":
    "unheldKeyTurnContext: a harness pool request's key read for its own session or owner switch (#1018)",
  "src/gateway/protocol-proxy-anthropic.ts":
    "proxyRequestTurnUseContext: a request on Arc's endpoint, by its key's own seat session or owner switch",
  "src/gateway/protocol-proxy-anthropic-strict.ts":
    "proxyRequestTurnUseContext: a request on Arc's endpoint, by its key's own seat session or owner switch",
  "src/gateway/protocol-proxy-openai.ts":
    "proxyRequestTurnUseContext: a request on Arc's endpoint, by its key's own seat session or owner switch",
  "src/gateway/server-methods/voice-dictation.ts":
    "proxyRequestTurnUseContext: a harness key's voice RPC, by the server-resolved key's seat session (resolveHarnessCaller); resolveCallerTurnUseContext: an in-process call's held run (isHeldRunOfSession + readHeldRunTurnUseContext) or sessionTurnUseContext, named only by an owner connection; resolveDictationTurnUseContext: a gateway connection's owner authority and chat",
  "src/voice/dictation/routing.ts":
    "runInTurnUseScope: enters the dictation start turn (resolved at voice-dictation.ts from owner authority and chat, never defaulted) for transcriptionChain",
  "src/voice/dictation/sessions.ts":
    "runInTurnUseScope: enters the dictation session's turn (resolved at voice-dictation.ts on start, never defaulted) for chunked transcription calls",
  "src/gateway/server-methods/voice.ts":
    "resolveCallerTurnUseContext (voice.config.get, live run or session named only by an owner connection) and resolveDictationTurnUseContext (voice RPCs, by the connection's owner authority and chat)",
  "src/gateway/server-methods/agent.ts":
    "resolveDictationTurnUseContext: inbound recording transcription, by the connection's owner authority and chat",
  "src/gateway/server-methods/chat.ts":
    "resolveDictationTurnUseContext: inbound recording transcription on chat.send, by the connection's owner authority and chat",
  "src/gateway/server-methods/talk.ts":
    "resolveDictationTurnUseContext: Talk speech synthesis, by the connection's owner authority",
  "src/gateway/server-methods/tts.ts":
    "resolveDictationTurnUseContext: TTS status, conversion and provider listing, by the connection's owner authority",
  "src/agents/pi-embedded-runner/compact.ts":
    "runInTurnUseScope inside its lane task: the compaction's turn (its caller's, its held run's, else the caller's scope)",
  "src/gateway/server-methods/chat-compact.ts":
    "an inside context for the operator's own Compact now, gated on owner authority (isOperatorCompactClient), else unknown",
  "src/mcp-server/tools/session-agent-tools.ts":
    "sessionTurnUseContext: the MCP door's tools, by the credential-bound actor's own session, never the request's",
  "src/agents/session-input/service.ts":
    "withoutTurnUseScope: detaches queued wakes and drains from the caller's AsyncLocalStorage scope (T-1208); each woken run enters its own durable turn, and unscoped calls stay unknown (outside)",
  "src/voice/phone-line-voice.ts":
    "runInPhoneLineTurn: leaves the run an agent speaks on a call from and enters the line's own turn, always outside, unattended when the run is, with the line's pool: the call pays from it, not from the agent's chat's",
  "src/engram/coordinator.ts":
    "withoutTurnUseScope: detaches the coordinator's ticks and run watchers from the turn that kicked them; each sleep enters its own turn, and unscoped calls stay unknown (outside)",
};

const WIDENER_NAMES = [
  "OUTSIDE_ANY_TURN",
  "runOutsideAnyTurn",
  "runInTurnUseScope",
  "withoutTurnUseScope",
  "INSIDE_TURN_USE_CONTEXT",
  "outsideAnyTurn",
  "resolveApiKeyForProfile",
  "resolveAccountConnection",
  // Readers that can answer inside (T-1207, Roll 89): a harness session's turn, a proxy key's, an unheld key's. Each is
  // fed a session or key the server resolved; handed a request-picked one, it would widen (osc-review's P2).
  "sessionTurnUseContext",
  "proxyRequestTurnUseContext",
  "unheldKeyTurnContext",
  // Voice RPC turn readers exported from a listed widener file (T-1207, osc-review P3): a new file calling either can
  // read an inside turn, so both are named and seeded rather than hidden behind voice-dictation.ts in stopFiles.
  "resolveCallerTurnUseContext",
  "resolveDictationTurnUseContext",
] as const;

/** Doors an extension may never reach: a key with no switch, or a named account's for no turn. */
const NOT_FOR_EXTENSIONS = [
  "src/agents/auth-profiles/oauth.ts#resolveApiKeyForProfile",
  "src/agents/providers/provider-access.ts#resolveAccountConnection",
  "src/agents/providers/discovery-cache.ts#resolveStoredProviderApiKey",
  "src/agents/providers/discovery-cache.ts#resolveProviderApiKeyFromAuthStore",
  "src/gateway/protocol-proxy-inference.ts#listProtocolProxyModels",
];

/** The turn's property names a context literal is read under. */
const CONTEXT_PROPERTIES = new Set(["turnContext", "useContext"]);

/**
 * Whether the source builds an inside context by hand: an object literal with `outside: false` that is a turn's
 * context (beside `unattended`, under `turnContext`/`useContext`, or handed to `runInTurnUseScope`).
 */
function buildsInsideLiteral(file: string, source: string): boolean {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) {
      return;
    }
    if (ts.isObjectLiteralExpression(node)) {
      const props = new Map<string, ts.Expression>();
      for (const property of node.properties) {
        if (
          ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
        ) {
          props.set(property.name.text, property.initializer);
        }
      }
      const outside = props.get("outside");
      if (outside && outside.kind === ts.SyntaxKind.FalseKeyword) {
        const parent = node.parent;
        const underContext =
          parent &&
          ts.isPropertyAssignment(parent) &&
          ts.isIdentifier(parent.name) &&
          CONTEXT_PROPERTIES.has(parent.name.text);
        const intoScope =
          parent &&
          ts.isCallExpression(parent) &&
          ts.isIdentifier(parent.expression) &&
          parent.expression.text === "runInTurnUseScope";
        if (props.has("unattended") || underContext || intoScope) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const WIDENER_NAME_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = WIDENER_NAMES.map(
  (name) => [name, new RegExp(`\\b${name}\\b`)] as const,
);
const ANY_WIDENER_NAME_RE = new RegExp(`\\b(?:${WIDENER_NAMES.join("|")})\\b`);
const INSIDE_LITERAL_OUTSIDE_HINT_RE = /outside|\\u|\\x/;
const INSIDE_LITERAL_CONTEXT_HINT_RE = /unattended|turnContext|useContext|runInTurnUseScope|\\u|\\x/;

function mightBuildInsideLiteral(text: string): boolean {
  return (
    /\bfalse\b/.test(text) && INSIDE_LITERAL_OUTSIDE_HINT_RE.test(text) && INSIDE_LITERAL_CONTEXT_HINT_RE.test(text)
  );
}

/** Every widener a source names, in code (comments are not code). */
function widenersIn(file: string, source: string): string[] {
  const mayHaveName = ANY_WIDENER_NAME_RE.test(source);
  const mayBuildInside = mightBuildInsideLiteral(source);
  if (!mayHaveName && !mayBuildInside) {
    return [];
  }
  const code = codeOf(source);
  const named: string[] = mayHaveName
    ? WIDENER_NAME_PATTERNS.filter(([, pattern]) => pattern.test(code)).map(([name]) => name)
    : [];
  if (mayBuildInside && mightBuildInsideLiteral(code) && buildsInsideLiteral(file, source)) {
    named.push("an inside context literal");
  }
  return named;
}

function readTree(): Map<string, string> {
  const files = new Map<string, string>();
  for (const file of [...sourceFilesIn("src"), ...sourceFilesIn("extensions")]) {
    files.set(file, fs.readFileSync(path.join(RUNTIME_ROOT, file), "utf8"));
  }
  return files;
}

/** The ways of setting a turn, as doors: whatever uses one, or a helper around one, widens. */
const WIDENER_SEEDS: readonly DoorSeed[] = [
  { file: "src/agents/turn-use-scope.ts", name: "runInTurnUseScope" },
  { file: "src/agents/turn-use-scope.ts", name: "runOutsideAnyTurn" },
  { file: "src/agents/turn-use-scope.ts", name: "withoutTurnUseScope" },
  { file: "src/agents/turn-use-scope.ts", name: "OUTSIDE_ANY_TURN" },
  { file: "src/gateway/harness-pool/key-turn-context.ts", name: "INSIDE_TURN_USE_CONTEXT" },
  { file: "src/gateway/harness-pool/key-turn-context.ts", name: "sessionTurnUseContext" },
  { file: "src/gateway/harness-pool/key-turn-context.ts", name: "proxyRequestTurnUseContext" },
  { file: "src/gateway/harness-pool/key-turn-context.ts", name: "unheldKeyTurnContext" },
  { file: "src/gateway/server-methods/voice-dictation.ts", name: "resolveCallerTurnUseContext" },
  { file: "src/gateway/server-methods/voice-dictation.ts", name: "resolveDictationTurnUseContext" },
  { file: "src/agents/auth-profiles/oauth.ts", name: "resolveApiKeyForProfile" },
  { file: "src/agents/providers/provider-access.ts", name: "resolveAccountConnection" },
  { file: "src/agents/providers/discovery-cache.ts", name: "resolveStoredProviderApiKey" },
  { file: "src/agents/providers/discovery-cache.ts", name: "resolveProviderApiKeyFromAuthStore" },
];

/**
 * Extensions that may set a turn, each through a helper that reads the turn from its message (none yet). Any other
 * extension that does fails.
 */
const EXTENSION_WIDENERS: Record<string, string> = {
  "extensions/telegram/src/bot-message-dispatch.ts":
    "withInboundTurnUseScope over the message's own facts, for sticker description and the topic label",
  "extensions/discord/src/monitor/preflight-audio.ts":
    "withInboundTurnUseScope over the message's own facts, for the audio preflight before dispatch",
  "extensions/discord/src/voice/manager.ts":
    "withInboundTurnUseScope over the speaker's own facts, for a voice channel's segment before its run",
  "extensions/telegram/src/bot-message-context.body.ts":
    "withInboundTurnUseScope over the message's own facts, for the audio preflight before the mention check",
  "extensions/voice-call/src/runtime.ts":
    "phoneLineVoiceRefusal, which asks in the line's own turn (runInPhoneLineTurn), always outside",
  "extensions/voice-call/src/telephony-tts.ts":
    "runInPhoneLineTurn: speech on a call, in the line's own turn, always outside",
  "extensions/voice-call/src/webhook.ts":
    "runInPhoneLineTurn: a call's listening and replies, in the line's own turn, always outside",
  "extensions/whatsapp/src/auto-reply/monitor.ts":
    "calls the reply pipeline (getReplyFromConfig), which enters the message's own turn",
  "extensions/whatsapp/src/auto-reply/sentry-runner.ts":
    "calls the reply pipeline (getReplyFromConfig), which enters the message's own turn",
};

const TREE = readTree();
const TREE_INDEX = createDoorTreeIndex(TREE);
const WALK = walkDoorCallers({ index: TREE_INDEX, seeds: SEEDS });
// A named widener sets the turn from its own reader (or for no turn, for the operator's own listing): what calls it is
// judged by that. An unnamed helper around one hands it on, so its callers are wideners too.
/** The ways of setting a turn by a scope or a context (the keys with no switch have their own extension check). */
const SCOPE_SEEDS = WIDENER_SEEDS.filter(
  (seed) => seed.file !== "src/agents/auth-profiles/oauth.ts" && !seed.file.startsWith("src/agents/providers/"),
);
const EXTENSION_WIDENER_WALK = walkDoorCallers({
  index: TREE_INDEX,
  seeds: SCOPE_SEEDS,
  stopAtTurn: false,
  maxDepth: 1,
});
const WIDENER_WALK = walkDoorCallers({
  index: TREE_INDEX,
  seeds: WIDENER_SEEDS,
  stopAtTurn: false,
  stopFiles: new Set(Object.keys(WIDENERS)),
});

describe("every key a part takes is judged by the turn it is for (T-1207)", { timeout: 120_000 }, () => {
  it("lists every caller of a key door, through any helper, with how its turn reaches the door", () => {
    const unlisted = [...WALK.callers.keys()].filter((file) => !(file in CALLERS)).toSorted();
    expect(unlisted, "a new caller of a key door: list it in CALLERS with how its turn reaches the door").toEqual([]);
  });

  it("lists no file that no longer reaches a door", () => {
    const stale = Object.keys(CALLERS)
      .filter((file) => !WALK.callers.has(file))
      .toSorted();
    expect(stale, "a listed file that reaches no door: remove its row").toEqual([]);
  });

  it("names every file that can widen a turn, with why, and no extension", () => {
    const found = new Map<string, string[]>();
    for (const [file, source] of TREE) {
      const named = widenersIn(file, source);
      // A helper around a way of setting the turn, any number of files away (osc-side's inbound scope, say).
      for (const door of WIDENER_WALK.callers.get(file) ?? []) {
        const name = door.split("#")[1];
        if (!named.includes(name)) {
          named.push(name);
        }
      }
      if (named.length > 0) {
        found.set(file, named);
      }
    }
    const unnamed = [...found]
      .filter(([file]) => !(file in WIDENERS))
      .map(([file, named]) => `${file}: ${named.join(", ")}`);
    expect(unnamed, "a file that can widen the turn a key is for: name it in WIDENERS with its reader").toEqual([]);
    const stale = Object.keys(WIDENERS).filter((file) => !found.has(file));
    expect(stale, "a named widener that no longer widens: remove its row").toEqual([]);
    expect(
      Object.keys(WIDENERS).filter((file) => file.startsWith("extensions/") && !(file in EXTENSION_WIDENERS)),
    ).toEqual([]);
    // An extension reaching a way of setting a turn, or a helper that calls one directly (an sdk scope helper), is
    // named in EXTENSION_WIDENERS whatever names stop the walk above: its own check, one helper deep.
    const reachingExtensions = [...EXTENSION_WIDENER_WALK.callers.keys()].filter(
      (file) => file.startsWith("extensions/") && !(file in EXTENSION_WIDENERS),
    );
    expect(reachingExtensions, "an extension that can set a turn: name it in EXTENSION_WIDENERS").toEqual([]);
  });

  it("makes every declaration that takes a key for no turn a seed, or says why it returns none", () => {
    const seeded = new Set(SEEDS.map((seed) => `${seed.file}#${seed.name}`));
    const unnamed = [...WALK.turnSetters].filter((symbol) => !seeded.has(symbol) && !(symbol in NO_KEY_TURN_SETTERS));
    expect(unnamed, "takes a door's key for no turn: seed it (its callers listed) or name what it returns").toEqual([]);
    const stale = Object.keys(NO_KEY_TURN_SETTERS).filter((symbol) => !WALK.turnSetters.has(symbol));
    expect(stale).toEqual([]);
  });

  it("ships no pending row: every caller is classed as the merged tree runs it", () => {
    const shipped = new Set([
      "door",
      "explicit",
      "carried",
      "run",
      "outside",
      "listing",
      "no-switch",
      "channel",
      "registry",
    ]);
    expect(
      Object.entries(CALLERS)
        .filter(([, entry]) => !shipped.has(entry.kind))
        .map(([file]) => file),
    ).toEqual([]);
  });

  it("keeps the doors with no switch from every extension", () => {
    const reaching = [...WALK.callers]
      .filter(([file, doors]) => file.startsWith("extensions/") && NOT_FOR_EXTENSIONS.some((door) => doors.has(door)))
      .map(([file]) => file);
    expect(reaching).toEqual([]);
  });

  it("lets a file that carries the turn by its own reader pass it, and names the explicit ones", () => {
    const silent = Object.entries(CALLERS)
      .filter(([, entry]) => entry.kind === "explicit" || entry.kind === "outside")
      .filter(([file]) => {
        const code = codeOf(TREE.get(file) ?? "");
        return !/\bturnContext\b|\bOUTSIDE_ANY_TURN\b|\brunOutsideAnyTurn\b|\brunInTurnUseScope\b/.test(code);
      })
      .map(([file]) => file);
    expect(silent, "an explicit or outside caller that names no turn").toEqual([]);
  });
});

/** A walk over a planted tree: the doors' own files, plus what each case adds. */
function plantedWalk(planted: Record<string, string>) {
  const files = new Map<string, string>([
    ["src/agents/providers/provider-access.ts", "export async function resolveProviderAccess() { return 1; }\n"],
    ["src/agents/model-auth.ts", "export async function resolveApiKeyForProvider() { return 1; }\n"],
    ["src/agents/auth-profiles/oauth.ts", "export async function resolveApiKeyForProfile() { return 1; }\n"],
    ...Object.entries(planted),
  ]);
  return walkDoorCallers({ files, seeds: SEEDS });
}

describe("the walk finds a caller however it reaches a door", () => {
  it("one hop: a tool calling a helper that calls the door", () => {
    const walk = plantedWalk({
      "src/foo/helper.ts":
        'import { resolveProviderAccess } from "../agents/providers/provider-access.js";\nexport async function fooKey() { return resolveProviderAccess(); }\n',
      "src/agents/tools/foo-tool.ts":
        'import { fooKey } from "../../foo/helper.js";\nexport const run = () => fooKey();\n',
    });
    expect(walk.callers.has("src/agents/tools/foo-tool.ts")).toBe(true);
  });

  it("two hops: helper A calls helper B, which calls the door", () => {
    const walk = plantedWalk({
      "src/b.ts":
        'import { resolveApiKeyForProvider } from "./agents/model-auth.js";\nexport function b() { return resolveApiKeyForProvider(); }\n',
      "src/a.ts":
        'import { b } from "./b.js";\nfunction inner() { return b(); }\nexport function a() { return inner(); }\n',
      "src/caller.ts": 'import { a } from "./a.js";\nexport const go = () => a();\n',
    });
    expect(walk.callers.has("src/caller.ts")).toBe(true);
  });

  it("a renamed re-export through a barrel, used two files away", () => {
    const walk = plantedWalk({
      "src/barrel.ts": 'export { resolveProviderAccess as getAccess } from "./agents/providers/provider-access.js";\n',
      "src/mid.ts": 'export * from "./barrel.js";\n',
      "src/user.ts": 'import { getAccess } from "./mid.js";\nexport const go = () => getAccess();\n',
    });
    expect(walk.callers.has("src/user.ts")).toBe(true);
  });

  it("multiple re-export blocks from the same module in one barrel", () => {
    const walk = plantedWalk({
      "src/agents/providers/provider-access.ts":
        "export const unrelated = 1;\nexport async function resolveProviderAccess() { return 1; }\n",
      "src/barrel.ts":
        'export { unrelated } from "./agents/providers/provider-access.js";\nexport { resolveProviderAccess } from "./agents/providers/provider-access.js";\n',
      "src/user.ts":
        'import { resolveProviderAccess } from "./barrel.js";\nexport const go = () => resolveProviderAccess();\n',
    });
    expect(walk.callers.has("src/user.ts")).toBe(true);
  });

  it("a namespace import", () => {
    const walk = plantedWalk({
      "src/ns.ts":
        'import * as pa from "./agents/providers/provider-access.js";\nexport const go = () => pa.resolveProviderAccess();\n',
    });
    expect(walk.callers.has("src/ns.ts")).toBe(true);
  });

  it("a dynamic import, destructured or nested, and a lazy method", () => {
    const walk = plantedWalk({
      "src/dyn.ts":
        'export async function go() { const { resolveProviderAccess } = await import("./agents/providers/provider-access.js"); return resolveProviderAccess(); }\n',
      "src/nested.ts":
        'export async function go() { const [{ resolveApiKeyForProvider }] = await Promise.all([import("./agents/model-auth.js")]); return resolveApiKeyForProvider(); }\n',
      "src/lazy.ts":
        'const load = () => import("./agents/model-auth.js");\nexport const key = createLazyRuntimeMethod(load, (r) => r.resolveApiKeyForProvider);\n',
    });
    expect(["src/dyn.ts", "src/nested.ts", "src/lazy.ts"].filter((file) => !walk.callers.has(file))).toEqual([]);
  });

  it("an extension by its package specifier", () => {
    const walk = plantedWalk({
      "src/plugin-sdk/provider-auth.ts":
        'export { resolveProviderAccess } from "../agents/providers/provider-access.js";\n',
      "extensions/foo/index.ts":
        'import { resolveProviderAccess } from "player-one/plugin-sdk/provider-auth";\nexport const go = () => resolveProviderAccess();\n',
    });
    expect(walk.callers.has("extensions/foo/index.ts")).toBe(true);
  });

  it("a door handed on as a value", () => {
    const walk = plantedWalk({
      "src/value.ts":
        'import { resolveApiKeyForProvider } from "./agents/model-auth.js";\nexport const f = resolveApiKeyForProvider;\n',
    });
    expect(walk.callers.has("src/value.ts")).toBe(true);
  });

  it("a listed helper does not stop the walk: its new caller turns up", () => {
    // discovery-cache is listed; a new tool calling a helper of a listed file still reaches the door.
    const walk = plantedWalk({
      "src/agents/providers/discovery-cache.ts":
        'import { resolveApiKeyForProvider } from "../model-auth.js";\nexport function refresh() { return resolveApiKeyForProvider(); }\n',
      "src/agents/tools/new-tool.ts":
        'import { refresh } from "../providers/discovery-cache.js";\nexport const go = () => refresh();\n',
    });
    expect(walk.callers.has("src/agents/tools/new-tool.ts")).toBe(true);
  });

  it("a key taken for no turn behind a helper: the helper is a turn setter and its new caller is found", () => {
    const files = new Map<string, string>([
      ["src/agents/model-auth.ts", "export async function resolveApiKeyForProvider(p) { return 1; }\n"],
      [
        "src/agents/turn-use-scope.ts",
        "export const OUTSIDE_ANY_TURN = {};\nexport function runOutsideAnyTurn(f) { return f(); }\n",
      ],
      [
        "src/cache/keys.ts",
        'import { resolveApiKeyForProvider } from "../agents/model-auth.js";\nimport { OUTSIDE_ANY_TURN, runOutsideAnyTurn } from "../agents/turn-use-scope.js";\nexport async function storedKey() { return runOutsideAnyTurn(() => resolveApiKeyForProvider({ turnContext: OUTSIDE_ANY_TURN })); }\nexport async function keyFromStore() { return storedKey(); }\n',
      ],
    ]);
    const walk = walkDoorCallers({ files, seeds: SEEDS });
    expect([...walk.turnSetters].toSorted()).toEqual(["src/cache/keys.ts#keyFromStore", "src/cache/keys.ts#storedKey"]);
  });

  it("a type position is no use", () => {
    const walk = plantedWalk({
      "src/types.ts":
        'import type { resolveProviderAccess } from "./agents/providers/provider-access.js";\nexport type F = typeof resolveProviderAccess;\n',
    });
    expect(walk.callers.has("src/types.ts")).toBe(false);
  });

  it("on the real tree: a new tool behind web search's helper is an unlisted caller", { timeout: 120_000 }, () => {
    const walk = walkDoorCallers({
      index: TREE_INDEX,
      overlay: new Map([
        [
          "src/agents/tools/planted-search-tool.ts",
          'import { resolveWebToolConnection } from "../../web-search/connection.js";\nexport const go = (p: never) => resolveWebToolConnection(p);\n',
        ],
      ]),
      seeds: SEEDS,
    });
    expect(walk.callers.has("src/agents/tools/planted-search-tool.ts")).toBe(true);
    expect("src/agents/tools/planted-search-tool.ts" in CALLERS).toBe(false);
  });

  it(
    "on the real tree: a new caller asking chat's key lookup for a named account with no turn is unlisted",
    {
      timeout: 120_000,
    },
    () => {
      const walk = walkDoorCallers({
        index: TREE_INDEX,
        overlay: new Map([
          [
            "src/gateway/planted-named-key.ts",
            'import { getApiKeyForModel } from "../agents/model-auth.js";\nexport const go = (model: never, store: never) => getApiKeyForModel({ model, store, profileId: "anthropic:key" });\n',
          ],
        ]),
        seeds: SEEDS,
      });
      expect(walk.callers.has("src/gateway/planted-named-key.ts")).toBe(true);
      expect(walk.turnSetters.has("src/gateway/planted-named-key.ts#go")).toBe(false);
      expect("src/gateway/planted-named-key.ts" in CALLERS).toBe(false);
    },
  );
});

describe("the widener scan", () => {
  it("finds a helper around the scope, and the extension that calls it through the sdk", () => {
    const files = new Map<string, string>([
      ["src/agents/turn-use-scope.ts", "export function runInTurnUseScope(c, f) { return f(); }\n"],
      [
        "src/plugin-sdk/reply-runtime.ts",
        'import { runInTurnUseScope } from "../agents/turn-use-scope.js";\nexport function withInboundScope(ctx, fn) { return runInTurnUseScope(ctx, fn); }\n',
      ],
      [
        "extensions/foo/src/dispatch.ts",
        'import { withInboundScope } from "player-one/plugin-sdk/reply-runtime";\nexport const go = () => withInboundScope({}, () => 1);\n',
      ],
    ]);
    const walk = walkDoorCallers({ files, seeds: WIDENER_SEEDS, stopAtTurn: false });
    expect(walk.callers.has("extensions/foo/src/dispatch.ts")).toBe(true);
    // Named as a widener, the helper's file stops the main widener walk, and the extension check still finds the caller.
    const named = walkDoorCallers({
      files,
      seeds: WIDENER_SEEDS,
      stopAtTurn: false,
      stopFiles: new Set(["src/plugin-sdk/reply-runtime.ts"]),
    });
    expect(named.callers.has("extensions/foo/src/dispatch.ts")).toBe(false);
    const oneDeep = walkDoorCallers({ files, seeds: SCOPE_SEEDS, stopAtTurn: false, maxDepth: 1 });
    expect(oneDeep.callers.has("extensions/foo/src/dispatch.ts")).toBe(true);
  });

  // osc-review's P2 plant (b2632b27b3): a session's turn handed to the door as its `useContext`, for a session the
  // request picked. The reader can answer inside, so the file that calls it is a widener to be named.
  it("on the real tree: a new file handing the door a session's turn by its reader is an unnamed widener", () => {
    const plant = "src/gateway/zz-plant-session-turn.ts";
    const source =
      'import { openAgentToolDoor } from "./agent-tool-door.js";\nimport { sessionTurnUseContext } from "./harness-pool/key-turn-context.js";\nexport const go = (input: never, requested: string) => openAgentToolDoor({ ...(input as object), turn: { useContext: sessionTurnUseContext(requested) } } as never);\n';
    expect(widenersIn(plant, source)).toContain("sessionTurnUseContext");
    expect(plant in WIDENERS).toBe(false);
    const walk = walkDoorCallers({
      index: TREE_INDEX,
      overlay: new Map([[plant, source]]),
      seeds: WIDENER_SEEDS,
      stopAtTurn: false,
      stopFiles: new Set(Object.keys(WIDENERS)),
    });
    expect(walk.callers.has(plant)).toBe(true);
  });

  // T-1208 plant: leaving a turn-use scope lets an inner runInTurnUseScope ignore an outer outsider scope, so any
  // file calling `withoutTurnUseScope` must be named in WIDENERS.
  it("on the real tree: a new file calling withoutTurnUseScope is an unnamed widener", () => {
    const plant = "src/gateway/zz-plant-without-turn-scope.ts";
    const source =
      'import { withoutTurnUseScope } from "../agents/turn-use-scope.js";\nexport const go = <T>(fn: () => T) => withoutTurnUseScope(fn);\n';
    expect(widenersIn(plant, source)).toContain("withoutTurnUseScope");
    expect(plant in WIDENERS).toBe(false);
    const walk = walkDoorCallers({
      index: TREE_INDEX,
      overlay: new Map([[plant, source]]),
      seeds: WIDENER_SEEDS,
      stopAtTurn: false,
      stopFiles: new Set(Object.keys(WIDENERS)),
    });
    expect(walk.callers.has(plant)).toBe(true);
  });

  // osc-review's P3 (#1084): voice-dictation.ts is in WIDENERS (stopFiles), so its exported voice turn readers must be
  // in WIDENER_NAMES and WIDENER_SEEDS or a new caller slips past the walk.
  it("on the real tree: a new file calling resolveCallerTurnUseContext or resolveDictationTurnUseContext is an unnamed widener", () => {
    for (const [plant, helper] of [
      ["src/gateway/zz-plant-caller-turn.ts", "resolveCallerTurnUseContext"],
      ["src/gateway/zz-plant-dictation-turn.ts", "resolveDictationTurnUseContext"],
    ] as const) {
      const source = `import { ${helper} } from "./server-methods/voice-dictation.js";\nexport const go = (client: never) => ${helper}({ client });\n`;
      expect(widenersIn(plant, source)).toContain(helper);
      expect(plant in WIDENERS).toBe(false);
      const walk = walkDoorCallers({
        index: TREE_INDEX,
        overlay: new Map([[plant, source]]),
        seeds: WIDENER_SEEDS,
        stopAtTurn: false,
        stopFiles: new Set(Object.keys(WIDENERS)),
      });
      expect(walk.callers.has(plant)).toBe(true);
    }
  });

  it("catches an extension that passes an inside context by hand, outside any run", () => {
    const source =
      'import { resolveProviderAccess } from "player-one/plugin-sdk/provider-auth";\nexport const go = () => resolveProviderAccess({ provider: "x", turnContext: { outside: false, unattended: false } });\n';
    expect(widenersIn("extensions/foo/index.ts", source)).toEqual(["an inside context literal"]);
  });

  it("catches a look-alike of the no-turn word and the scope", () => {
    expect(widenersIn("extensions/foo/a.ts", "export const t = { outsideAnyTurn: true };\n")).toEqual([
      "outsideAnyTurn",
    ]);
    expect(
      widenersIn("extensions/foo/b.ts", "runInTurnUseScope({ outside: false, unattended: false }, go);\n"),
    ).toEqual(["runInTurnUseScope", "an inside context literal"]);
  });

  it("reads no comment and no unrelated `outside: false`", () => {
    expect(widenersIn("src/x.ts", "// OUTSIDE_ANY_TURN\nexport const s = { id: 'a', outside: false };\n")).toEqual([]);
  });

  it("catches escaped specifiers, string-keyed inside literals, and overlays without mutating the base index", () => {
    const baseFiles = new Map<string, string>([
      ["src/agents/turn-use-scope.ts", "export function runInTurnUseScope(c, f) { return f(); }\n"],
      ["src/caller.ts", 'import { wrap } from "./added-later.js";\nexport const go = () => wrap();\n'],
      [
        "src/escaped.ts",
        'import { runInTurnUseScope } from "\\x2e/agents/turn-use-scope.js";\nexport const go = () => runInTurnUseScope({}, () => 1);\n',
      ],
    ]);
    const index = createDoorTreeIndex(baseFiles);
    const baseWalk = walkDoorCallers({ index, seeds: WIDENER_SEEDS, stopAtTurn: false });
    expect(baseWalk.callers.has("src/escaped.ts")).toBe(true);
    expect(baseWalk.callers.has("src/caller.ts")).toBe(false);

    const overlayWalk = walkDoorCallers({
      index,
      overlay: new Map([
        [
          "src/added-later.ts",
          'import { runInTurnUseScope } from "./agents/turn-use-scope.js";\nexport const wrap = () => runInTurnUseScope({}, () => 1);\n',
        ],
      ]),
      seeds: WIDENER_SEEDS,
      stopAtTurn: false,
    });
    expect(overlayWalk.callers.has("src/added-later.ts")).toBe(true);
    expect(overlayWalk.callers.has("src/caller.ts")).toBe(true);

    // Base index remains clean after the overlay walk.
    const afterWalk = walkDoorCallers({ index, seeds: WIDENER_SEEDS, stopAtTurn: false });
    expect(afterWalk.callers.has("src/caller.ts")).toBe(false);
    expect(afterWalk.callers.has("src/added-later.ts")).toBe(false);

    expect(widenersIn("src/lit.ts", 'export const c = { "outside": false, unattended: false };\n')).toEqual([
      "an inside context literal",
    ]);
  });
});
