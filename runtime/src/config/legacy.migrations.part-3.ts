import { COMPACTION_SUMMARY_TOKENS_RANGE, isIntegerIn } from "./compaction-settings.js";
import {
  buildDefaultControlUiAllowedOrigins,
  hasConfiguredControlUiAllowedOrigins,
  isGatewayNonLoopbackBindMode,
  resolveGatewayPortWithDefault,
} from "./gateway-control-ui-origins.js";
import {
  ensureAgentEntry,
  ensureRecord,
  getAgentsList,
  getRecord,
  isRecord,
  type LegacyConfigMigration,
  mergeMissing,
  resolveDefaultAgentIdFromRaw,
} from "./legacy.shared.js";
import { DEFAULT_GATEWAY_PORT } from "./paths.js";
import { isBlockedObjectKey } from "./prototype-keys.js";
import { isRetiredAcpxLoadPath, RETIRED_ACPX_NOTE, RETIRED_ACPX_PLUGIN_ID } from "./retired-acpx-plugin.js";
import { RETIRED_MEDIA_KEYS_NOTE, stripRetiredMediaKeys } from "./retired-media-keys.js";
import {
  RETIRED_MEMORY_INDEX_NOTE,
  stripMemorySearch,
  stripRetiredMemoryBackendKeys,
  stripRetiredPostIndexSync,
} from "./retired-memory-search-keys.js";
import { RETIRED_ONE_PICK_KEYS_NOTE, stripRetiredOnePickKeys } from "./retired-one-pick-keys.js";
import { RETIRED_PROVIDER_KEYS_NOTE, stripRetiredProviderKeys } from "./retired-provider-keys.js";
import { RETIRED_VOICE_KEYS_NOTE, stripRetiredVoiceKeys } from "./retired-voice-keys.js";
import { RETIRED_WEB_SEARCH_KEYS_NOTE, stripRetiredWebSearchKeys } from "./retired-web-search-keys.js";

const AGENT_HEARTBEAT_KEYS = new Set([
  "every",
  "activeHours",
  "model",
  "session",
  "includeReasoning",
  "target",
  "directPolicy",
  "to",
  "accountId",
  "prompt",
  "ackMaxChars",
  "suppressToolErrorWarnings",
  "lightContext",
  "isolatedSession",
]);

const CHANNEL_HEARTBEAT_KEYS = new Set(["showOk", "showAlerts", "useIndicator"]);

function splitLegacyHeartbeat(legacyHeartbeat: Record<string, unknown>): {
  agentHeartbeat: Record<string, unknown> | null;
  channelHeartbeat: Record<string, unknown> | null;
} {
  const agentHeartbeat: Record<string, unknown> = {};
  const channelHeartbeat: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(legacyHeartbeat)) {
    if (isBlockedObjectKey(key)) {
      continue;
    }
    if (CHANNEL_HEARTBEAT_KEYS.has(key)) {
      channelHeartbeat[key] = value;
      continue;
    }
    if (AGENT_HEARTBEAT_KEYS.has(key)) {
      agentHeartbeat[key] = value;
      continue;
    }
    // Preserve unknown fields under the agent heartbeat namespace so validation
    // still surfaces unsupported keys instead of silently dropping user input.
    agentHeartbeat[key] = value;
  }

  return {
    agentHeartbeat: Object.keys(agentHeartbeat).length > 0 ? agentHeartbeat : null,
    channelHeartbeat: Object.keys(channelHeartbeat).length > 0 ? channelHeartbeat : null,
  };
}

function mergeLegacyIntoDefaults(params: {
  raw: Record<string, unknown>;
  rootKey: "agents" | "channels";
  fieldKey: string;
  legacyValue: Record<string, unknown>;
  changes: string[];
  movedMessage: string;
  mergedMessage: string;
}) {
  const root = ensureRecord(params.raw, params.rootKey);
  const defaults = ensureRecord(root, "defaults");
  const existing = getRecord(defaults[params.fieldKey]);
  if (!existing) {
    defaults[params.fieldKey] = params.legacyValue;
    params.changes.push(params.movedMessage);
  } else {
    // defaults stays authoritative; legacy top-level config only fills gaps.
    const merged = structuredClone(existing);
    mergeMissing(merged, params.legacyValue);
    defaults[params.fieldKey] = merged;
    params.changes.push(params.mergedMessage);
  }

  root.defaults = defaults;
  params.raw[params.rootKey] = root;
}

// NOTE: tools.alsoAllow was introduced after legacy migrations; no legacy migration needed.

// tools.alsoAllow legacy migration intentionally omitted (field not shipped in prod).

export const LEGACY_CONFIG_MIGRATIONS_PART_3: LegacyConfigMigration[] = [
  {
    // v2026.2.26 added a startup guard requiring gateway.controlUi.allowedOrigins (or the
    // host-header fallback flag) for any non-loopback bind. The setup wizard was updated
    // to seed this for new installs, but existing bind=lan/bind=custom installs that upgrade
    // crash-loop immediately on next startup with no recovery path (issue #29385).
    //
    // This migration runs on every runtime start via migrateLegacyConfig → applyLegacyMigrations
    // and writes the seeded origins to disk before the startup guard fires, preventing the loop.
    id: "gateway.controlUi.allowedOrigins-seed-for-non-loopback",
    describe: "Seed gateway.controlUi.allowedOrigins for existing non-loopback gateway installs",
    apply: (raw, changes) => {
      const gateway = getRecord(raw.gateway);
      if (!gateway) {
        return;
      }
      const bind = gateway.bind;
      if (!isGatewayNonLoopbackBindMode(bind)) {
        return;
      }
      const controlUi = getRecord(gateway.controlUi) ?? {};
      if (
        hasConfiguredControlUiAllowedOrigins({
          allowedOrigins: controlUi.allowedOrigins,
          dangerouslyAllowHostHeaderOriginFallback: controlUi.dangerouslyAllowHostHeaderOriginFallback,
        })
      ) {
        return;
      }
      const port = resolveGatewayPortWithDefault(gateway.port, DEFAULT_GATEWAY_PORT);
      const origins = buildDefaultControlUiAllowedOrigins({
        port,
        bind,
        customBindHost: typeof gateway.customBindHost === "string" ? gateway.customBindHost : undefined,
      });
      gateway.controlUi = { ...controlUi, allowedOrigins: origins };
      raw.gateway = gateway;
      changes.push(
        `Seeded gateway.controlUi.allowedOrigins ${JSON.stringify(origins)} for bind=${bind}. ` +
          "Required since v2026.2.26. Add other machine origins to gateway.controlUi.allowedOrigins if needed.",
      );
    },
  },
  {
    id: "auth.anthropic-claude-cli-mode-oauth",
    describe: "Switch anthropic:claude-cli auth profile mode to oauth",
    apply: (raw, changes) => {
      const auth = getRecord(raw.auth);
      const profiles = getRecord(auth?.profiles);
      if (!profiles) {
        return;
      }
      const claudeCli = getRecord(profiles["anthropic:claude-cli"]);
      if (!claudeCli) {
        return;
      }
      if (claudeCli.mode !== "token") {
        return;
      }
      claudeCli.mode = "oauth";
      changes.push('Updated auth.profiles["anthropic:claude-cli"].mode → "oauth".');
    },
  },
  // tools.alsoAllow migration removed (field not shipped in prod; enforce via schema instead).
  {
    id: "tools.bash->tools.exec",
    describe: "Move tools.bash to tools.exec",
    apply: (raw, changes) => {
      const tools = ensureRecord(raw, "tools");
      const bash = getRecord(tools.bash);
      if (!bash) {
        return;
      }
      if (tools.exec === undefined) {
        tools.exec = bash;
        changes.push("Moved tools.bash → tools.exec.");
      } else {
        changes.push("Removed tools.bash (tools.exec already set).");
      }
      delete tools.bash;
    },
  },
  {
    id: "messages.tts.enabled->auto",
    describe: "Move messages.tts.enabled to messages.tts.auto",
    apply: (raw, changes) => {
      const messages = getRecord(raw.messages);
      const tts = getRecord(messages?.tts);
      if (!tts) {
        return;
      }
      if (tts.auto !== undefined) {
        if ("enabled" in tts) {
          delete tts.enabled;
          changes.push("Removed messages.tts.enabled (messages.tts.auto already set).");
        }
        return;
      }
      if (typeof tts.enabled !== "boolean") {
        return;
      }
      tts.auto = tts.enabled ? "always" : "off";
      delete tts.enabled;
      changes.push(`Moved messages.tts.enabled → messages.tts.auto (${String(tts.auto)}).`);
    },
  },
  {
    id: "agent.defaults-v2",
    describe: "Move agent config to agents.defaults and tools",
    apply: (raw, changes) => {
      const agent = getRecord(raw.agent);
      if (!agent) {
        return;
      }

      const agents = ensureRecord(raw, "agents");
      const defaults = getRecord(agents.defaults) ?? {};
      const tools = ensureRecord(raw, "tools");

      const agentTools = getRecord(agent.tools);
      if (agentTools) {
        if (tools.allow === undefined && agentTools.allow !== undefined) {
          tools.allow = agentTools.allow;
          changes.push("Moved agent.tools.allow → tools.allow.");
        }
        if (tools.deny === undefined && agentTools.deny !== undefined) {
          tools.deny = agentTools.deny;
          changes.push("Moved agent.tools.deny → tools.deny.");
        }
      }

      const elevated = getRecord(agent.elevated);
      if (elevated) {
        if (tools.elevated === undefined) {
          tools.elevated = elevated;
          changes.push("Moved agent.elevated → tools.elevated.");
        } else {
          changes.push("Removed agent.elevated (tools.elevated already set).");
        }
      }

      const bash = getRecord(agent.bash);
      if (bash) {
        if (tools.exec === undefined) {
          tools.exec = bash;
          changes.push("Moved agent.bash → tools.exec.");
        } else {
          changes.push("Removed agent.bash (tools.exec already set).");
        }
      }

      const sandbox = getRecord(agent.sandbox);
      if (sandbox) {
        const sandboxTools = getRecord(sandbox.tools);
        if (sandboxTools) {
          const toolsSandbox = ensureRecord(tools, "sandbox");
          const toolPolicy = ensureRecord(toolsSandbox, "tools");
          mergeMissing(toolPolicy, sandboxTools);
          delete sandbox.tools;
          changes.push("Moved agent.sandbox.tools → tools.sandbox.tools.");
        }
      }

      const subagents = getRecord(agent.subagents);
      if (subagents) {
        const subagentTools = getRecord(subagents.tools);
        if (subagentTools) {
          const toolsSubagents = ensureRecord(tools, "subagents");
          const toolPolicy = ensureRecord(toolsSubagents, "tools");
          mergeMissing(toolPolicy, subagentTools);
          delete subagents.tools;
          changes.push("Moved agent.subagents.tools → tools.subagents.tools.");
        }
      }

      const agentCopy: Record<string, unknown> = structuredClone(agent);
      delete agentCopy.tools;
      delete agentCopy.elevated;
      delete agentCopy.bash;
      if (isRecord(agentCopy.sandbox)) {
        delete agentCopy.sandbox.tools;
      }
      if (isRecord(agentCopy.subagents)) {
        delete agentCopy.subagents.tools;
      }

      mergeMissing(defaults, agentCopy);
      agents.defaults = defaults;
      raw.agents = agents;
      delete raw.agent;
      changes.push("Moved agent → agents.defaults.");
    },
  },
  {
    id: "heartbeat->agents.defaults.heartbeat",
    describe: "Move top-level heartbeat to agents.defaults.heartbeat/channels.defaults.heartbeat",
    apply: (raw, changes) => {
      const legacyHeartbeat = getRecord(raw.heartbeat);
      if (!legacyHeartbeat) {
        return;
      }

      const { agentHeartbeat, channelHeartbeat } = splitLegacyHeartbeat(legacyHeartbeat);

      if (agentHeartbeat) {
        mergeLegacyIntoDefaults({
          raw,
          rootKey: "agents",
          fieldKey: "heartbeat",
          legacyValue: agentHeartbeat,
          changes,
          movedMessage: "Moved heartbeat → agents.defaults.heartbeat.",
          mergedMessage:
            "Merged heartbeat → agents.defaults.heartbeat (filled missing fields from legacy; kept explicit agents.defaults values).",
        });
      }

      if (channelHeartbeat) {
        mergeLegacyIntoDefaults({
          raw,
          rootKey: "channels",
          fieldKey: "heartbeat",
          legacyValue: channelHeartbeat,
          changes,
          movedMessage: "Moved heartbeat visibility → channels.defaults.heartbeat.",
          mergedMessage:
            "Merged heartbeat visibility → channels.defaults.heartbeat (filled missing fields from legacy; kept explicit channels.defaults values).",
        });
      }

      if (!agentHeartbeat && !channelHeartbeat) {
        changes.push("Removed empty top-level heartbeat.");
      }
      delete raw.heartbeat;
    },
  },
  {
    // The mechanism formerly called "heartbeat" is now "Sentry". This runs AFTER
    // the top-level move above, so old configs land in agents.defaults.heartbeat
    // first (preserving the agent.heartbeat-wins-over-top-level merge order) and
    // are then renamed here to the canonical sentry key.
    // In-place rename for configs that already carry the (post-first-migration)
    // `heartbeat` key under agents/channels: agents.defaults, agents.list[],
    // channels.defaults, channels.<id>, and per-account channel overrides.
    id: "heartbeat->sentry-inplace",
    describe: "Rename heartbeat -> sentry across agents/channels config (mechanism renamed to Sentry)",
    apply: (raw, changes) => {
      const renameHeartbeatToSentry = (rec: Record<string, unknown> | null | undefined, label: string) => {
        if (!isRecord(rec) || rec.heartbeat === undefined) {
          return;
        }
        const legacy = rec.heartbeat;
        if (isRecord(rec.sentry) && isRecord(legacy)) {
          mergeMissing(rec.sentry, legacy);
          changes.push(`Merged ${label}.heartbeat → ${label}.sentry (kept explicit sentry values).`);
        } else if (rec.sentry === undefined) {
          rec.sentry = legacy;
          changes.push(`Renamed ${label}.heartbeat → ${label}.sentry.`);
        } else {
          changes.push(`Removed ${label}.heartbeat (sentry already set).`);
        }
        delete rec.heartbeat;
      };

      const agents = getRecord(raw.agents);
      if (agents) {
        renameHeartbeatToSentry(getRecord(agents.defaults), "agents.defaults");
        for (const entry of getAgentsList(agents)) {
          if (isRecord(entry)) {
            const id = typeof entry.id === "string" ? entry.id : "?";
            renameHeartbeatToSentry(entry, `agents.list[${id}]`);
          }
        }
      }

      const channels = getRecord(raw.channels);
      if (channels) {
        renameHeartbeatToSentry(getRecord(channels.defaults), "channels.defaults");
        for (const [channelKey, channelValue] of Object.entries(channels)) {
          if (channelKey === "defaults" || isBlockedObjectKey(channelKey) || !isRecord(channelValue)) {
            continue;
          }
          renameHeartbeatToSentry(channelValue, `channels.${channelKey}`);
          const accounts = getRecord(channelValue.accounts);
          if (accounts) {
            for (const [accountKey, accountValue] of Object.entries(accounts)) {
              if (isBlockedObjectKey(accountKey) || !isRecord(accountValue)) {
                continue;
              }
              renameHeartbeatToSentry(accountValue, `channels.${channelKey}.accounts.${accountKey}`);
            }
          }
        }
      }
    },
  },
  {
    id: "identity->agents.list",
    describe: "Move identity to agents.list[].identity",
    apply: (raw, changes) => {
      const identity = getRecord(raw.identity);
      if (!identity) {
        return;
      }

      const agents = ensureRecord(raw, "agents");
      const list = getAgentsList(agents);
      const defaultId = resolveDefaultAgentIdFromRaw(raw);
      const entry = ensureAgentEntry(list, defaultId);
      if (entry.identity === undefined) {
        entry.identity = identity;
        changes.push(`Moved identity → agents.list (id "${defaultId}").identity.`);
      } else {
        changes.push("Removed identity (agents.list identity already set).");
      }
      agents.list = list;
      raw.agents = agents;
      delete raw.identity;
    },
  },
  {
    id: "remove-retired-memory-flush",
    describe: "Remove the retired agents.defaults.compaction.memoryFlush configuration",
    apply: (raw, changes) => {
      const agents = getRecord(raw.agents);
      const defaults = getRecord(agents?.defaults);
      const compaction = getRecord(defaults?.compaction);
      if (!compaction || compaction.memoryFlush === undefined) {
        return;
      }
      delete compaction.memoryFlush;
      changes.push("Removed retired agents.defaults.compaction.memoryFlush.");
    },
  },
  {
    id: "remove-context-pruning",
    describe: "Remove the agents.defaults.contextPruning option, which no longer exists",
    // Operator, 2026-11-11: nobody chose it, and nothing prunes old tool results
    // any more. Old builds wrote it into stored configs as a default.
    apply: (raw, changes) => {
      const agents = getRecord(raw.agents);
      const defaults = getRecord(agents?.defaults);
      if (!defaults || defaults.contextPruning === undefined) {
        return;
      }
      delete defaults.contextPruning;
      changes.push("Removed agents.defaults.contextPruning, which no longer exists.");
    },
  },
  {
    id: "move-compaction-checkpoint-allowance-to-summary",
    describe: "Move agents.defaults.compaction.checkpointOutputAllowanceTokens to summary.tokens",
    // Plan session-compaction-strategies, 2026-11-12: the summary's fixed size
    // became the tokens form of the summary setting, so an instance that set a
    // size keeps it.
    apply: (raw, changes) => {
      const compaction = getRecord(getRecord(getRecord(raw.agents)?.defaults)?.compaction);
      if (!compaction || compaction.checkpointOutputAllowanceTokens === undefined) {
        return;
      }
      const tokens = compaction.checkpointOutputAllowanceTokens; // secret-scan-ok -- token count
      delete compaction.checkpointOutputAllowanceTokens;
      if (compaction.summary !== undefined) {
        changes.push(
          "Removed agents.defaults.compaction.checkpointOutputAllowanceTokens (agents.defaults.compaction.summary already set).",
        );
        return;
      }
      if (!isIntegerIn(tokens, COMPACTION_SUMMARY_TOKENS_RANGE)) {
        changes.push(
          "Removed agents.defaults.compaction.checkpointOutputAllowanceTokens, whose value was not a size the summary can take.",
        );
        return;
      }
      compaction.summary = { tokens };
      changes.push(
        `Moved agents.defaults.compaction.checkpointOutputAllowanceTokens → agents.defaults.compaction.summary.tokens (${tokens}).`,
      );
    },
  },
  {
    id: "remove-compaction-trigger-tokens",
    describe: "Remove agents.defaults.compaction.triggerTokens, which a percentage trigger replaced",
    // Plan session-compaction-strategies, 2026-11-12: a fixed count has no
    // faithful percentage, since the window it was written for is not
    // recorded, so it is stripped and not converted.
    apply: (raw, changes) => {
      const compaction = getRecord(getRecord(getRecord(raw.agents)?.defaults)?.compaction);
      if (!compaction || compaction.triggerTokens === undefined) {
        return;
      }
      delete compaction.triggerTokens;
      changes.push(
        "Removed agents.defaults.compaction.triggerTokens, which no longer exists: agents.defaults.compaction.trigger takes a percentage instead.",
      );
    },
  },
  {
    id: "remove-memory-index-settings",
    describe: "Remove the per-agent memory index's settings, retired with the index",
    // Frank, 2026-11-15: the per-agent memory index was removed (retired-memory-search-keys.ts). The settings are
    // removed by path and no value is logged; the boot seed carried the embedding model they named into the
    // embeddings list from the config as stored, before this runs. The index files stay on disk.
    apply: (raw, changes) => {
      if (stripMemorySearch(raw)) {
        changes.push(`Removed retired memorySearch: ${RETIRED_MEMORY_INDEX_NOTE}.`);
      }
      const agents = getRecord(raw.agents);
      if (stripMemorySearch(getRecord(agents?.defaults))) {
        changes.push(`Removed retired agents.defaults.memorySearch: ${RETIRED_MEMORY_INDEX_NOTE}.`);
      }
      const list = Array.isArray(agents?.list) ? agents.list : [];
      list.forEach((entry, index) => {
        if (stripMemorySearch(getRecord(entry))) {
          changes.push(`Removed retired agents.list.${index}.memorySearch: ${RETIRED_MEMORY_INDEX_NOTE}.`);
        }
      });
      for (const key of stripRetiredMemoryBackendKeys(getRecord(raw.memory))) {
        changes.push(`Removed retired memory.${key}: ${RETIRED_MEMORY_INDEX_NOTE}.`);
      }
      if (stripRetiredPostIndexSync(getRecord(getRecord(agents?.defaults)?.compaction))) {
        changes.push(`Removed retired agents.defaults.compaction.postIndexSync: ${RETIRED_MEMORY_INDEX_NOTE}.`);
      }
    },
  },
  {
    id: "remove-web-search-own-provider-settings",
    describe:
      "Remove web search's and web fetch's own key and endpoint settings, retired for the provider's connection",
    // Operator, 2026-11-12: "providers are providers". Web search runs on its
    // provider's connection; no value is moved there and none is logged (plan
    // one-provider-connection, phase 4, no migration). Runs on the raw config,
    // so the legacy web search normaliser in validation never sees a retired
    // key to carry.
    apply: (raw, changes) => {
      for (const path of stripRetiredWebSearchKeys(raw)) {
        changes.push(`Removed retired ${path}: ${RETIRED_WEB_SEARCH_KEYS_NOTE}.`);
      }
    },
  },
  {
    id: "remove-media-own-provider-settings",
    describe:
      "Remove media understanding's and image generation's own endpoint and header settings, retired for the provider's connection",
    // Operator, 2026-11-12: "providers are providers". Transcription, video
    // description and image generation run on their provider's connection; no
    // value is moved there and none is logged (plan one-provider-connection,
    // phase 5, no migration).
    apply: (raw, changes) => {
      for (const path of stripRetiredMediaKeys(raw)) {
        changes.push(`Removed retired ${path}: ${RETIRED_MEDIA_KEYS_NOTE}.`);
      }
    },
  },
  {
    id: "remove-voice-own-provider-settings",
    describe: "Remove voice's own key and endpoint settings, retired for the provider's connection",
    // Operator, 2026-11-12: "providers are providers". Spoken replies, Discord's
    // voice, Talk and the telephony plugin speak on their provider's
    // connection; no value is moved there and none is logged (plan
    // one-provider-connection, phase 6, no migration).
    apply: (raw, changes) => {
      for (const path of stripRetiredVoiceKeys(raw)) {
        changes.push(`Removed retired ${path}: ${RETIRED_VOICE_KEYS_NOTE}.`);
      }
    },
  },
  {
    id: "remove-provider-own-keys",
    describe:
      "Remove chat's inline provider keys and the last plugin and skill settings with a key or provider of their own, retired for the provider's connection",
    // Operator, 2026-11-12: a provider key in the environment is never used to
    // call a provider, and neither is an inline key in the config. Chat, the
    // LanceDB memory and the LLM task tool run on their provider's connection;
    // no value is moved there and none is logged (plan one-provider-connection,
    // phase 7, no migration).
    apply: (raw, changes) => {
      for (const path of stripRetiredProviderKeys(raw)) {
        changes.push(`Removed retired ${path}: ${RETIRED_PROVIDER_KEYS_NOTE}.`);
      }
    },
  },
  {
    id: "remove-acpx-plugin-config",
    describe:
      "Remove the deleted acpx plugin's entry, its name in plugins.allow and plugins.deny, and its extension's load path",
    // Harness agents round, 21 Nov 2026: Arc's own ACP client (backend `arc`) replaced the acpx plugin, which was
    // deleted. Its entry held only its own settings, which nothing reads now; nothing is moved.
    apply: (raw, changes) => {
      const plugins = getRecord(raw.plugins);
      if (!plugins) {
        return;
      }
      const entries = getRecord(plugins.entries);
      if (entries && RETIRED_ACPX_PLUGIN_ID in entries) {
        delete entries[RETIRED_ACPX_PLUGIN_ID];
        changes.push(`Removed plugins.entries.${RETIRED_ACPX_PLUGIN_ID}: ${RETIRED_ACPX_NOTE}.`);
      }
      for (const list of ["allow", "deny"] as const) {
        const names = plugins[list];
        if (Array.isArray(names) && names.includes(RETIRED_ACPX_PLUGIN_ID)) {
          plugins[list] = names.filter((name) => name !== RETIRED_ACPX_PLUGIN_ID);
          changes.push(`Removed ${RETIRED_ACPX_PLUGIN_ID} from plugins.${list}: ${RETIRED_ACPX_NOTE}.`);
        }
      }
      // Its extension's folder, gone from the image. Left in, the migrated config still failed validation ("plugin
      // path not found"), so the boot wrote none of this and every later write was refused (A-1126-25).
      const load = getRecord(plugins.load);
      if (load && Array.isArray(load.paths) && load.paths.some(isRetiredAcpxLoadPath)) {
        for (const entry of load.paths.filter(isRetiredAcpxLoadPath)) {
          changes.push(`Removed ${String(entry)} from plugins.load.paths: ${RETIRED_ACPX_NOTE}.`);
        }
        load.paths = load.paths.filter((entry) => !isRetiredAcpxLoadPath(entry));
      }
    },
  },
  {
    id: "remove-one-pick-model-settings",
    describe: "Remove the one-pick model settings, each read into its kind's list",
    // Routable model lists plan, phase 8: the decision model and the PDF model are each the first row of their kind's
    // list. The boot seed carried the value before this ran (gateway/kind-lists-seed.ts, from the config as stored);
    // the setting is removed by path, and its value is never logged.
    apply: (raw, changes) => {
      for (const key of stripRetiredOnePickKeys(getRecord(getRecord(raw.agents)?.defaults))) {
        changes.push(`Removed retired agents.defaults.${key}: ${RETIRED_ONE_PICK_KEYS_NOTE}.`);
      }
    },
  },
];
