import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { type DoorSeed, walkDoorCallers } from "../../../test/helpers/door-callers.js";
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
  { file: "src/agents/providers/discovery-cache.ts", name: "resolveStoredProviderApiKey", handsOn: false },
  { file: "src/agents/providers/discovery-cache.ts", name: "resolveProviderApiKeyFromAuthStore", handsOn: false },
  { file: "src/gateway/protocol-proxy-inference.ts", name: "listProtocolProxyModels", handsOn: false },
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
  "src/agents/providers/discovery-cache.ts#syncRouterProviderDiscoveryNow": "a router's model sync: models, no key",
  "src/commands/models/scan.ts#modelsScanCommand": "the models scan command, the operator's",
  "src/embeddings/probe.ts#probeEmbeddingModel": "the embedding probe's result, no key",
  "src/gateway/server-methods/account-test.ts#accountTestHandlers": "Test on the Accounts page: its result, no key",
  "src/gateway/server-methods/model-purposes.ts#modelPurposesHandlers": "the model pages' RPC: a payload, no key",
  "src/gateway/server-methods/model-purposes.ts#modelPurposesPayload": "the model pages' payload, no key",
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

const DOOR: Class = { kind: "door", why: "a key door itself: it judges the turn (effectiveTurnUseContext)" };
const EXPLICIT: Class = {
  kind: "explicit",
  why: "passes the turn it holds (the run's own context, readHeldRunTurnUseContext, the harness pool's request turn)",
};
const OUTSIDE: Class = {
  kind: "outside",
  why: "the operator's own, for no turn: a screen, Test, a probe, discovery, a CLI, the skills store, the proxy's model listing (OUTSIDE_ANY_TURN or runOutsideAnyTurn; joined with a run's turn when one asks)",
};
const OUTSIDE_PENDING: Class = {
  kind: "pending",
  why: "the decision model's probe, the operator's: judged unknown until step 4 marks it outside any turn",
};
const NO_SWITCH: Class = {
  kind: "no-switch",
  why: "takes a named account's key with no switch (resolveApiKeyForProfile) for usage reads and setup, the operator's own; Use in Arc already keeps these accounts out (#1014)",
};
const RUN: Class = {
  kind: "run",
  why: "an agent's tool or a helper a tool calls: inside a run, carried by the run's scope (pi-embedded-runner/run.ts, the agent tool door)",
};
const PRE_RUN: Class = {
  kind: "pending",
  why: "the reply pipeline before, beside or after the run (inbound pictures and voice notes, /btw, auto-title, Auto's choice, the MCP door's searches): judged unknown (outside) until step 4 passes the turn",
};
const VOICE: Class = {
  kind: "pending",
  why: "spoken replies, live voice, the voice tools and the voice-call plugin: judged unknown (outside) or by the run until step 3 passes the turn",
};
const CHANNEL: Class = {
  kind: "pending",
  why: "a channel's inbound door: its message reaches inbound understanding before the run (getReplyFromConfig); carried once step 4 passes the turn there",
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
  "src/agents/pi-embedded-runner/compact.ts": EXPLICIT,
  "src/agents/pi-embedded-runner/run.ts": EXPLICIT,
  "src/agents/pi-extensions/compaction-safeguard.ts": EXPLICIT,
  "src/gateway/protocol-proxy-account-walk.ts": EXPLICIT,
  "src/gateway/protocol-proxy-anthropic-strict.ts": EXPLICIT,
  "src/gateway/protocol-proxy-anthropic.ts": EXPLICIT,
  "src/gateway/protocol-proxy-google-models.ts": EXPLICIT,
  "src/gateway/protocol-proxy-openai.ts": EXPLICIT,
  "src/agents/providers/account-probe.ts": OUTSIDE,
  "src/agents/providers/discovery-cache.ts": OUTSIDE,
  "src/commands/models/scan.ts": OUTSIDE,
  "src/embeddings/probe.ts": OUTSIDE,
  "src/gateway/protocol-proxy-inference.ts": OUTSIDE,
  "src/gateway/server-methods/account-test.ts": OUTSIDE,
  "src/gateway/server-methods/model-purposes.ts": OUTSIDE,
  "src/infra/clawhub.ts": OUTSIDE,
  "src/gateway/server-methods/judge-probe.ts": OUTSIDE_PENDING,
  "src/judge/probe.ts": OUTSIDE_PENDING,
  "src/gateway/server-methods/api-keys.ts": LISTING,
  "src/gateway/server-methods/providers.ts": LISTING,
  "src/agents/cooldown/usage-provider.ts": NO_SWITCH,
  "src/commands/onboard-non-interactive/api-keys.ts": NO_SWITCH,
  "src/infra/provider-usage.auth.ts": NO_SWITCH,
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
  "src/agents/tools/jobs/task-spawn-worker.ts": RUN,
  "src/agents/tools/media-tool-shared.ts": RUN,
  "src/agents/tools/models.ts": RUN,
  "src/agents/tools/nodes-steps.locate.ts": RUN,
  "src/agents/tools/nodes-tool.ts": RUN,
  "src/agents/tools/pdf-tool.ts": RUN,
  "src/agents/tools/providers-connect-router.verify.ts": RUN,
  "src/agents/tools/tts-tool.ts": RUN,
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
  "src/media-understanding/image-runtime.ts": RUN,
  "src/media-understanding/image.ts": RUN,
  "src/media-understanding/media-kind.ts": RUN,
  "src/media-understanding/provider-connection.ts": RUN,
  "src/media-understanding/recording-transcriber.ts": RUN,
  "src/media-understanding/runner.entries.ts": RUN,
  "src/media-understanding/runner.ts": RUN,
  "src/media-understanding/runtime.ts": RUN,
  "src/teams/placement/placement.runtime.ts": RUN,
  "src/web-search/connection.ts": RUN,
  "src/web-search/runtime.ts": RUN,
  "src/web-search/search-kind.ts": RUN,
  "extensions/telegram/src/sticker-cache.ts": PRE_RUN,
  "src/a2a/conversation/ingress.ts": PRE_RUN,
  "src/a2a/conversation/outbound.ts": PRE_RUN,
  "src/a2a/conversation/projection-append.ts": PRE_RUN,
  "src/a2a/conversation/reconcile.ts": PRE_RUN,
  "src/a2a/open/request-handler.ts": PRE_RUN,
  "src/a2a/transport/server-handler.ts": PRE_RUN,
  "src/agents/auto-model/available.ts": PRE_RUN,
  "src/agents/btw.ts": PRE_RUN,
  "src/agents/routing/helper-chat.runtime.ts": PRE_RUN,
  "src/agents/session-input/gateway.ts": PRE_RUN,
  "src/agents/simple-completion.ts": PRE_RUN,
  "src/auto-reply/dispatch.ts": PRE_RUN,
  "src/auto-reply/reply.directive.directive-behavior.model-directive-test-utils.ts": PRE_RUN,
  "src/auto-reply/reply/auto-topic-label.ts": PRE_RUN,
  "src/auto-reply/reply/commands-btw.ts": PRE_RUN,
  "src/auto-reply/reply/commands-context-report.ts": PRE_RUN,
  "src/auto-reply/reply/commands-export-session.ts": PRE_RUN,
  "src/auto-reply/reply/commands-handlers.runtime.ts": PRE_RUN,
  "src/auto-reply/reply/commands-info.ts": PRE_RUN,
  "src/auto-reply/reply/commands-system-prompt.ts": PRE_RUN,
  "src/auto-reply/reply/commands-tts.ts": PRE_RUN,
  "src/auto-reply/reply/dispatch-acp-delivery.ts": PRE_RUN,
  "src/auto-reply/reply/dispatch-acp.ts": PRE_RUN,
  "src/auto-reply/reply/dispatch-from-config.ts": PRE_RUN,
  "src/auto-reply/reply/get-reply-inline-actions.ts": PRE_RUN,
  "src/auto-reply/reply/get-reply.ts": PRE_RUN,
  "src/auto-reply/reply/provider-dispatcher.ts": PRE_RUN,
  "src/gateway/auto-title/titler.ts": PRE_RUN,
  "src/gateway/server-chat.ts": PRE_RUN,
  "src/gateway/server-maintenance.ts": PRE_RUN,
  "src/gateway/server-methods/agent-audio-transcription.ts": PRE_RUN,
  "src/gateway/server-methods/agent.ts": PRE_RUN,
  "src/gateway/server-methods/chat-append.ts": PRE_RUN,
  "src/gateway/server-methods/chat-meaning.ts": PRE_RUN,
  "src/gateway/server-methods/chat.ts": PRE_RUN,
  "src/gateway/server-methods/memory-search.ts": PRE_RUN,
  "src/gateway/server-methods/sessions.ts": PRE_RUN,
  "src/gateway/sessions-patch.ts": PRE_RUN,
  "src/infra/sentry-runner.ts": PRE_RUN,
  "src/mcp-server/tools/index.ts": PRE_RUN,
  "src/mcp-server/tools/memory.ts": PRE_RUN,
  "src/mcp-server/tools/search-shape.ts": PRE_RUN,
  "src/mcp-server/tools/session-search.ts": PRE_RUN,
  "src/mcp-server/tools/session-tools.ts": PRE_RUN,
  "src/media-understanding/apply.ts": PRE_RUN,
  "src/media-understanding/audio-preflight.ts": PRE_RUN,
  "src/media-understanding/audio-transcription-runner.ts": PRE_RUN,
  "src/media-understanding/workspace-attachment-preprocessor.ts": PRE_RUN,
  "src/plugin-sdk/inbound-reply-dispatch.ts": PRE_RUN,
  "src/search/chat-meaning/deps.ts": PRE_RUN,
  "src/search/context-search-hydrated.runtime.ts": PRE_RUN,
  "src/search/context-search-providers.ts": PRE_RUN,
  "src/search/context-search-ranker.runtime.ts": PRE_RUN,
  "src/search/context-search.ts": PRE_RUN,
  "src/search/harness-search.ts": PRE_RUN,
  "src/search/hydrate/judge.runtime.ts": PRE_RUN,
  "src/search/space-fit.runtime.ts": PRE_RUN,
  "src/sessions/chat-attachment-manifest.ts": PRE_RUN,
  "extensions/discord/src/voice/manager.ts": VOICE,
  "extensions/voice-call/src/runtime.ts": VOICE,
  "extensions/voice-call/src/webhook.ts": VOICE,
  "src/gateway/server-methods/talk.ts": VOICE,
  "src/gateway/server-methods/tts.ts": VOICE,
  "src/gateway/server-methods/voice.ts": VOICE,
  "src/tts/speech-kind.ts": VOICE,
  "src/tts/tts-core.ts": VOICE,
  "src/tts/tts.ts": VOICE,
  "src/voice/audio-say-tool.ts": VOICE,
  "src/voice/connection.ts": VOICE,
  "src/voice/dictation/routing.ts": VOICE,
  "src/voice/dictation/sessions.ts": VOICE,
  "src/voice/provider-voices.ts": VOICE,
  "src/voice/setup-tool.ts": VOICE,
  "src/voice/tool/voice-test.ts": VOICE,
  "src/voice/tool/voice-tool.ts": VOICE,
  "src/voice/tunnel-runtime.ts": VOICE,
  "src/voice/tunnel.ts": VOICE,
  "extensions/discord/src/channel.ts": CHANNEL,
  "extensions/discord/src/monitor/agent-components.ts": CHANNEL,
  "extensions/discord/src/monitor/inbound-worker.ts": CHANNEL,
  "extensions/discord/src/monitor/message-handler.preflight.ts": CHANNEL,
  "extensions/discord/src/monitor/message-handler.process.ts": CHANNEL,
  "extensions/discord/src/monitor/message-handler.ts": CHANNEL,
  "extensions/discord/src/monitor/native-command.ts": CHANNEL,
  "extensions/discord/src/monitor/preflight-audio.runtime.ts": CHANNEL,
  "extensions/discord/src/monitor/preflight-audio.ts": CHANNEL,
  "extensions/discord/src/monitor/provider.ts": CHANNEL,
  "extensions/line/src/monitor.ts": CHANNEL,
  "extensions/msteams/src/channel.ts": CHANNEL,
  "extensions/msteams/src/monitor-handler.ts": CHANNEL,
  "extensions/msteams/src/monitor-handler/message-handler.ts": CHANNEL,
  "extensions/msteams/src/monitor.ts": CHANNEL,
  "extensions/signal/src/monitor.ts": CHANNEL,
  "extensions/signal/src/monitor/event-handler.ts": CHANNEL,
  "extensions/slack/src/monitor/message-handler.ts": CHANNEL,
  "extensions/slack/src/monitor/message-handler/dispatch.ts": CHANNEL,
  "extensions/slack/src/monitor/provider.ts": CHANNEL,
  "extensions/slack/src/monitor/slash-dispatch.runtime.ts": CHANNEL,
  "extensions/slack/src/monitor/slash.ts": CHANNEL,
  "extensions/telegram/src/bot-deps.ts": CHANNEL,
  "extensions/telegram/src/bot-message-context.body.ts": CHANNEL,
  "extensions/telegram/src/bot-message-context.ts": CHANNEL,
  "extensions/telegram/src/bot-message-dispatch.ts": CHANNEL,
  "extensions/telegram/src/bot-message.ts": CHANNEL,
  "extensions/telegram/src/bot.ts": CHANNEL,
  "extensions/telegram/src/channel.ts": CHANNEL,
  "extensions/telegram/src/media-understanding.runtime.ts": CHANNEL,
  "extensions/telegram/src/monitor.ts": CHANNEL,
  "extensions/telegram/src/polling-session.ts": CHANNEL,
  "extensions/telegram/src/webhook.ts": CHANNEL,
  "extensions/whatsapp/src/auto-reply/monitor.ts": CHANNEL,
  "extensions/whatsapp/src/auto-reply/monitor/on-message.ts": CHANNEL,
  "extensions/whatsapp/src/auto-reply/monitor/process-message.ts": CHANNEL,
  "extensions/whatsapp/src/auto-reply/sentry-runner.ts": CHANNEL,
  "extensions/whatsapp/src/channel.runtime.ts": CHANNEL,
  "extensions/discord/index.ts": REGISTRY,
  "extensions/firecrawl/index.ts": REGISTRY,
  "extensions/memory-lancedb/index.ts": REGISTRY,
  "extensions/msteams/index.ts": REGISTRY,
  "extensions/msteams/setup-entry.ts": REGISTRY,
  "extensions/openai-codex/index.ts": REGISTRY,
  "extensions/tavily/index.ts": REGISTRY,
  "extensions/telegram/index.ts": REGISTRY,
  "src/bundled-web-search-registry.ts": REGISTRY,
  "src/channels/plugins/bundled.ts": REGISTRY,
  "src/cli/completion-cli.ts": REGISTRY,
  "src/cli/gateway-cli/register.ts": REGISTRY,
  "src/cli/gateway-cli/run.ts": REGISTRY,
  "src/cli/program/build-program.ts": REGISTRY,
  "src/cli/program/command-registry.ts": REGISTRY,
  "src/cli/program/register.subclis.ts": REGISTRY,
  "src/cli/run-main.ts": REGISTRY,
  "src/entry.ts": REGISTRY,
  "src/gateway/server-cron.ts": REGISTRY,
  "src/gateway/server-methods.ts": REGISTRY,
  "src/gateway/server-reload-handlers.ts": REGISTRY,
  "src/gateway/server.impl.ts": REGISTRY,
  "src/image-generation/bundled-providers.ts": REGISTRY,
  "src/index.ts": REGISTRY,
  "src/plugins/contracts/registry.ts": REGISTRY,
  "src/plugins/runtime/index.ts": REGISTRY,
  "src/plugins/runtime/runtime-channel.ts": REGISTRY,
  "src/plugins/runtime/runtime-line.ts": REGISTRY,
  "src/plugins/runtime/runtime-slack-ops.runtime.ts": REGISTRY,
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
  "src/agents/pi-embedded-runner/run.ts": "enters the run's own turn, read from its origin (turnUseContext)",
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
  "src/agents/cooldown/usage-provider.ts": "resolveApiKeyForProfile: usage reads, the operator's",
  "src/infra/provider-usage.auth.ts": "resolveApiKeyForProfile: usage reads, the operator's",
  "src/commands/onboard-non-interactive/api-keys.ts": "resolveApiKeyForProfile: setup, the operator's",
  "src/agents/providers/account-probe.ts": "OUTSIDE_ANY_TURN: the account probe (Test, models list --probe)",
  "src/agents/tools/providers-connect-router.verify.ts":
    "resolveAccountConnection: an agent's check of the router it connects, in its run (joined with the run's turn)",
  "src/agents/providers/discovery-cache.ts": "runOutsideAnyTurn: model discovery fills a shared cache, for no turn",
  "src/commands/models/scan.ts": "OUTSIDE_ANY_TURN: the models scan command",
  "src/embeddings/probe.ts": "OUTSIDE_ANY_TURN: the embedding probe (Test)",
  "src/gateway/server-methods/account-test.ts": "OUTSIDE_ANY_TURN: Test on the Accounts page",
  "src/gateway/server-methods/model-purposes.ts": "runOutsideAnyTurn: the model pages' shared payload",
  "src/infra/clawhub.ts": "OUTSIDE_ANY_TURN: the skills store's own token",
  "src/gateway/server-methods/providers.ts":
    "resolveProviderApiKeyFromAuthStore: the operator's discover RPC, a router's key to list its models",
  "src/gateway/protocol-proxy-inference.ts":
    "OUTSIDE_ANY_TURN: the proxy's model listing (a request runs on its own turn)",
};

const WIDENER_NAMES = [
  "OUTSIDE_ANY_TURN",
  "runOutsideAnyTurn",
  "runInTurnUseScope",
  "INSIDE_TURN_USE_CONTEXT",
  "outsideAnyTurn",
  "resolveApiKeyForProfile",
  "resolveAccountConnection",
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

/** Every widener a source names, in code (comments are not code). */
function widenersIn(file: string, source: string): string[] {
  const code = codeOf(source);
  const named: string[] = WIDENER_NAMES.filter((name) => new RegExp(`\\b${name}\\b`).test(code));
  if (buildsInsideLiteral(file, source)) {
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
  { file: "src/agents/turn-use-scope.ts", name: "OUTSIDE_ANY_TURN" },
  { file: "src/gateway/harness-pool/key-turn-context.ts", name: "INSIDE_TURN_USE_CONTEXT" },
  { file: "src/agents/auth-profiles/oauth.ts", name: "resolveApiKeyForProfile" },
  { file: "src/agents/providers/provider-access.ts", name: "resolveAccountConnection" },
  { file: "src/agents/providers/discovery-cache.ts", name: "resolveStoredProviderApiKey" },
  { file: "src/agents/providers/discovery-cache.ts", name: "resolveProviderApiKeyFromAuthStore" },
];

/**
 * Extensions that may set a turn, each through a helper that reads the turn from its message (none yet). Any other
 * extension that does fails.
 */
const EXTENSION_WIDENERS: Record<string, string> = {};

const TREE = readTree();
const WALK = walkDoorCallers({ files: TREE, seeds: SEEDS });
// A named widener sets the turn from its own reader (or for no turn, for the operator's own listing): what calls it is
// judged by that. An unnamed helper around one hands it on, so its callers are wideners too.
/** The ways of setting a turn by a scope or a context (the keys with no switch have their own extension check). */
const SCOPE_SEEDS = WIDENER_SEEDS.filter(
  (seed) => seed.file !== "src/agents/auth-profiles/oauth.ts" && !seed.file.startsWith("src/agents/providers/"),
);
const EXTENSION_WIDENER_WALK = walkDoorCallers({ files: TREE, seeds: SCOPE_SEEDS, stopAtTurn: false, maxDepth: 1 });
const WIDENER_WALK = walkDoorCallers({
  files: TREE,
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
    const files = new Map(TREE);
    files.set(
      "src/agents/tools/planted-search-tool.ts",
      'import { resolveWebToolConnection } from "../../web-search/connection.js";\nexport const go = (p: never) => resolveWebToolConnection(p);\n',
    );
    const walk = walkDoorCallers({ files, seeds: SEEDS });
    expect(walk.callers.has("src/agents/tools/planted-search-tool.ts")).toBe(true);
    expect("src/agents/tools/planted-search-tool.ts" in CALLERS).toBe(false);
  });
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
});
