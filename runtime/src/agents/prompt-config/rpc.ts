/**
 * The ten `prompt-config.*` runtime methods: the per-agent prompt-tuning panel
 * behind the UI's PromptTab.
 *
 *   get / set          read or overwrite a workspace's prompt-config.json
 *   defaults           the shipped default config for every role hint
 *   skill-defaults     role-derived force-loaded + hinted skills ("reset")
 *   update-skills      replace only the skills block
 *   preview            section-by-section summary of the next turn's injection
 *   copy               duplicate one agent's config into another's workspace
 *   inspect            preview plus each file's body and the last capture
 *   system-prompt      the most recent captured llm_input for an agent
 *   assemble           the real request of a fresh web chat turn, built by a
 *                      dry run of the runner and never sent (`assemble.ts`)
 *
 * Engram's prompt is fixed, and there are three ways to write one: `set`,
 * `update-skills`, and `copy` INTO it. All three refuse. The `copy` guard is on
 * the DESTINATION, which is the half that matters -- on the source it would
 * read as correct and still let the write through.
 *
 * Moved out of `plugin/src/rpc/prompt-config.ts` by chunk 13. Every module it
 * needs is runtime-owned, so it takes no dependencies from the host: the plugin
 * keeps a thin registrar that hands over `api.registerGatewayMethod` and
 * nothing else. Pinned by `platform-tests/unit/prompt-config-rpc-contract.test.ts`.
 */
import * as fs from "fs/promises";
import * as nodePath from "path";
import { isOwnerOperatorCaller } from "../../gateway/server-methods/agent-config-writer.js";
import type { GatewayRequestHandlers } from "../../gateway/server-methods/types.js";
import { guessWorkerKind } from "../agent-profiles/guess.js";
import { exactAgentProfile } from "../agent-profiles/row.js";
import { readAgentProfileRow } from "../agent-profiles/store.js";
import type { WorkerKindId } from "../agent-profiles/worker-kinds.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import { resolveAgentWorkspaceDir } from "../registry/agent-workspace.js";
import { handlePromptConfigAssemble } from "./assemble.js";
import {
  PROMPT_CAPTURE_DISABLED_REASON,
  captureCacheKey,
  getLlmInputCache,
  isPromptCaptureEnabled,
  loadCaptureFromDisk,
} from "./capture.js";
import {
  type PromptConfig,
  DEFAULT_CONFIGS,
  ROLE_FORCE_DEFAULTS,
  TOGGLEABLE_BOOTSTRAP_FILES,
  getDefaultConfig,
  getDefaultForceLoadedSkills,
  getDefaultHintedSkills,
  isBootstrapFileEnabled,
  readPromptConfig,
  resolveWorkspaceCustomBootstrapPath,
  writePromptConfig,
} from "./config.js";
import { resolveRoleHint } from "./roles.js";

/**
 * The worker kind an agent's Prompt tab resets its skills to: the one its
 * profile row records, else the one its id or its card's domain declares
 * (agent-profiles/guess.ts). A row that cannot be read is no row.
 */
function recordedWorkerKind(agentId: string): WorkerKindId {
  try {
    const recorded = readAgentProfileRow(agentId)?.workerKind;
    if (recorded) {
      return recorded;
    }
  } catch {
    // 1p.db cannot be read: the declared kind, as for an agent with no row.
  }
  return guessWorkerKind(agentId);
}

/**
 * Register every `prompt-config.*` runtime method. Backs the per-agent
 * prompt-tuning panel in the UI:
 *   - get / set — read or overwrite a workspace's prompt-config.json
 *   - defaults — return the shipped default configs for every role hint
 *   - skill-defaults — role-derived defaults for force-loaded + hinted
 *     skills (UI "reset to defaults" button)
 *   - update-skills — partial update of just the skills sub-config
 *   - preview — section-by-section summary of what will be injected next
 *     turn (used by the prompt preview panel)
 *   - copy — duplicate one agent's config into another's workspace
 *   - inspect — same as preview but also returns each file's full content
 *     (the Prompt tab's toggles; the prompt itself is `prompt-config.assemble`)
 *   - system-prompt — return the most recent captured llm_input (from the
 *     in-memory cache, falling back to the on-disk .prompt-capture.json)
 *
 * `system-prompt` reads the prompt-capture machinery (shared with the
 * llm_input hooks) via `getLlmInputCache()` + `loadCaptureFromDisk`, and refuses
 * while `diagnostics.promptCapture` is off, the default (operator,
 * 2026-09-14). `inspect` no longer carries the last capture: a last turn's
 * prompt is not the agent's prompt, and the Prompt tab builds the real one
 * with `prompt-config.assemble` (operator, 2026-11-08).
 */
/**
 * Core handlers since plugin-migration chunk 23 (cutover batch 1); the bodies
 * are the registrar's, verbatim. All nine resolve to the WRITE default they
 * resolved to as plugin registrations.
 */
export const promptConfigHandlers: GatewayRequestHandlers = {
  // The Prompt tab's system prompt and tools card: a dry run of the real
  // runner, not a capture, so it answers whether or not capture is on.
  "prompt-config.assemble": handlePromptConfigAssemble,

  // system-prompt is the only handler in this group that doesn't take an
  // agentId-tied workspace lookup -- it just reads the latest capture for
  // the requested agentId. Lives here because the UI calls it from the
  // same prompt-config panel as the rest.
  "prompt-config.system-prompt": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may read captured system prompts.",
      });
    }
    const agentId = params?.agentId;
    if (!agentId) {
      return respond(false, { error: "missing_agent_id" });
    }
    // Optional sessionKey: when supplied, returns THAT session's capture
    // (from per-session file). When omitted, returns the agent-level
    // "latest" capture (whichever session most recently fired). The JSON
    // payload now always carries `sessionKey` so callers can tell which
    // session's view they got back.
    if (!isPromptCaptureEnabled()) {
      return respond(false, { error: "prompt_capture_disabled", message: PROMPT_CAPTURE_DISABLED_REASON });
    }
    const sessionKey = typeof params?.sessionKey === "string" && params.sessionKey ? params.sessionKey : undefined;
    const cache = getLlmInputCache();
    let cached = sessionKey ? cache.get(captureCacheKey(agentId, sessionKey)) : undefined;
    if (!cached && !sessionKey) {
      // Fall back to "any" entry for this agent (matches old single-key
      // behaviour). Pick the most recently captured one.
      let best: ReturnType<typeof cache.get> = undefined;
      for (const [k, v] of cache) {
        if (!k.startsWith(`${agentId}::`)) {
          continue;
        }
        if (!best || v.capturedAt > best.capturedAt) {
          best = v;
        }
      }
      cached = best;
    }
    if (!cached) {
      cached = (await loadCaptureFromDisk(agentId, sessionKey)) ?? undefined;
    }
    if (!cached) {
      return respond(true, { agentId, systemPrompt: null, capturedAt: null });
    }
    respond(true, {
      agentId,
      sessionKey: cached.sessionKey ?? null,
      systemPrompt: cached.systemPrompt,
      userPrompt: cached.userPrompt,
      historyCount: cached.historyCount,
      provider: cached.provider,
      model: cached.model,
      imagesCount: cached.imagesCount,
      tools: cached.tools ?? [],
      capturedAt: cached.capturedAt,
      inputTokens: cached.inputTokens ?? null,
      outputTokens: cached.outputTokens ?? null,
    });
  },

  "prompt-config.get": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may read agent prompt configuration.",
      });
    }
    const agentId = params?.agentId;
    if (!agentId) {
      return respond(false, { error: "missing_agent_id" });
    }
    const workspaceDir = await resolveAgentWorkspaceDir(agentId);
    const config = await readPromptConfig(workspaceDir);
    const role = resolveRoleHint(agentId);

    // Check which toggleable bootstrap files actually exist on disk
    const availableFiles: string[] = [];
    for (const filename of TOGGLEABLE_BOOTSTRAP_FILES) {
      try {
        await fs.access(nodePath.join(workspaceDir, filename));
        availableFiles.push(filename);
      } catch {
        /* missing */
      }
    }

    respond(true, {
      config: config ?? getDefaultConfig(role),
      isDefault: !config,
      availableFiles,
    });
  },

  "prompt-config.set": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may modify prompt configuration.",
      });
    }
    const { agentId, config } = (params ?? {}) as { agentId?: string; config?: PromptConfig };
    if (!agentId) {
      return respond(false, { error: "missing_agent_id" });
    }
    if (agentId === ENGRAM_AGENT_ID) {
      return respond(false, { error: "protected_system_agent", message: "Engram's base prompt is fixed." });
    }
    if (!config || (config.version !== 1 && config.version !== 2)) {
      return respond(false, { error: "invalid_config" });
    }
    const workspaceDir = await resolveAgentWorkspaceDir(agentId);
    try {
      await writePromptConfig(workspaceDir, config);
      respond(true, { agentId, saved: true });
    } catch (err) {
      respond(false, { error: "write_failed", message: err instanceof Error ? err.message : String(err) });
    }
  },

  "prompt-config.defaults": async ({ respond }: any) => {
    respond(true, { defaults: DEFAULT_CONFIGS });
  },

  /** Get the default skill lists for an agent (for UI "reset to defaults"). */
  "prompt-config.skill-defaults": async ({ params, respond }: any) => {
    const agentId = params?.agentId;
    if (!agentId) {
      return respond(false, { error: "missing_agent_id" });
    }
    // The exact profile the agent's row names is its defaults: a reset must
    // not hand a coding agent the worker's whole stack. Lists keyed by the
    // agent's id (`main`, a worker kind's name) are its own; any other agent
    // takes its row's worker kind, never one read from words on its card.
    const exact = exactAgentProfile(agentId);
    if (exact) {
      return respond(true, { forceLoaded: [...exact.forceLoadedSkills], hinted: [...exact.hintedSkills] });
    }
    const skillsRole = Object.hasOwn(ROLE_FORCE_DEFAULTS, agentId) ? agentId : recordedWorkerKind(agentId);
    respond(true, {
      forceLoaded: getDefaultForceLoadedSkills(skillsRole),
      hinted: getDefaultHintedSkills(skillsRole),
    });
  },

  /** Update only the skills config within an agent's prompt-config.json. */
  "prompt-config.update-skills": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may modify prompt configuration.",
      });
    }
    const { agentId, skills } = (params ?? {}) as {
      agentId?: string;
      skills?: { forceLoaded: string[]; hinted: string[] };
    };
    if (!agentId) {
      return respond(false, { error: "missing_agent_id" });
    }
    if (agentId === ENGRAM_AGENT_ID) {
      return respond(false, { error: "protected_system_agent", message: "Engram does not load configurable skills." });
    }
    if (!skills) {
      return respond(false, { error: "missing_skills" });
    }
    const workspaceDir = await resolveAgentWorkspaceDir(agentId);
    const config = (await readPromptConfig(workspaceDir)) ?? getDefaultConfig(resolveRoleHint(agentId));
    config.skills = { forceLoaded: skills.forceLoaded ?? [], hinted: skills.hinted ?? [] };
    try {
      await writePromptConfig(workspaceDir, config);
      respond(true, { agentId, saved: true });
    } catch (err) {
      respond(false, { error: "write_failed", message: err instanceof Error ? err.message : String(err) });
    }
  },

  "prompt-config.preview": async ({ params, respond }: any) => {
    const agentId = params?.agentId;
    if (!agentId) {
      return respond(false, { error: "missing_agent_id" });
    }
    const workspaceDir = await resolveAgentWorkspaceDir(agentId);
    const config = (await readPromptConfig(workspaceDir)) ?? getDefaultConfig(resolveRoleHint(agentId));

    const sections: Array<{ name: string; chars: number; enabled: boolean }> = [];

    // Base prompt
    sections.push({
      name: "Base System Prompt",
      chars: config.basePrompt.mode === "custom" ? (config.basePrompt.customText?.length ?? 0) : 0,
      enabled: config.basePrompt.mode !== "none",
    });

    // Toggleable bootstrap files (only show files that exist on disk)
    for (const filename of TOGGLEABLE_BOOTSTRAP_FILES) {
      const enabled = isBootstrapFileEnabled(config, filename);
      let chars = 0;
      let exists = false;
      try {
        const content = await fs.readFile(nodePath.join(workspaceDir, filename), "utf-8");
        chars = content.length;
        exists = true;
      } catch {
        /* missing */
      }
      if (!exists) {
        continue;
      } // Don't show phantom files
      sections.push({ name: filename, chars, enabled });
    }

    // Custom files
    for (const custom of config.bootstrap.custom) {
      let chars = 0;
      if (custom.enabled) {
        try {
          const safePath = await resolveWorkspaceCustomBootstrapPath(workspaceDir, custom.path);
          if (safePath) {
            const content = await fs.readFile(safePath, "utf-8");
            chars = content.length;
          }
        } catch {
          chars = 0;
        }
      }
      sections.push({ name: custom.path, chars, enabled: custom.enabled });
    }

    // Plugin context flags
    sections.push({ name: "Job Context", chars: -1, enabled: config.plugin.jobContext });
    sections.push({ name: "Updates", chars: -1, enabled: config.plugin.updates ?? false });
    sections.push({ name: "Skill Preload", chars: -1, enabled: config.plugin.skillPreload });
    if (config.plugin.prependText) {
      sections.push({ name: "Prepend Text", chars: config.plugin.prependText.length, enabled: true });
    }
    if (config.plugin.appendText) {
      sections.push({ name: "Append Text", chars: config.plugin.appendText.length, enabled: true });
    }

    respond(true, { agentId, sections, config });
  },

  "prompt-config.copy": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may modify prompt configuration.",
      });
    }
    const { fromAgentId, toAgentId } = (params ?? {}) as { fromAgentId?: string; toAgentId?: string };
    if (!fromAgentId || !toAgentId) {
      return respond(false, { error: "missing_agent_ids" });
    }
    if (toAgentId === ENGRAM_AGENT_ID) {
      return respond(false, {
        error: "protected_system_agent",
        message: "Engram's base prompt is fixed and cannot be replaced.",
      });
    }
    const fromDir = await resolveAgentWorkspaceDir(fromAgentId);
    const toDir = await resolveAgentWorkspaceDir(toAgentId);
    const config = await readPromptConfig(fromDir);
    if (!config) {
      return respond(false, { error: "source_not_found", message: `No prompt config found for ${fromAgentId}` });
    }
    try {
      await writePromptConfig(toDir, config);
      respond(true, { fromAgentId, toAgentId, copied: true });
    } catch (err) {
      respond(false, { error: "write_failed", message: err instanceof Error ? err.message : String(err) });
    }
  },

  "prompt-config.inspect": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may inspect prompt configuration.",
      });
    }
    const agentId = params?.agentId;
    if (!agentId) {
      return respond(false, { error: "missing_agent_id" });
    }
    const workspaceDir = await resolveAgentWorkspaceDir(agentId);
    const config = (await readPromptConfig(workspaceDir)) ?? getDefaultConfig(resolveRoleHint(agentId));

    type InspectSection = {
      name: string;
      kind: string;
      chars: number;
      tokens: number;
      enabled: boolean;
      content: string | null;
    };
    const sections: InspectSection[] = [];

    // Toggleable bootstrap files -- only show files that exist on disk
    for (const filename of TOGGLEABLE_BOOTSTRAP_FILES) {
      const enabled = config.bootstrap.standard[filename] !== false;
      let content: string | null = null;
      let chars = 0;
      try {
        const raw = await fs.readFile(nodePath.join(workspaceDir, filename), "utf-8");
        content = raw;
        chars = raw.length;
      } catch {
        continue; // Don't show phantom files that don't exist
      }
      sections.push({ name: filename, kind: "bootstrap", chars, tokens: Math.ceil(chars / 4), enabled, content });
    }

    // Custom files
    for (const custom of config.bootstrap.custom) {
      let content: string | null = null;
      let chars = 0;
      try {
        const safePath = await resolveWorkspaceCustomBootstrapPath(workspaceDir, custom.path);
        if (safePath) {
          const raw = await fs.readFile(safePath, "utf-8");
          content = raw;
          chars = raw.length;
        }
      } catch {
        /* missing */
      }
      sections.push({
        name: custom.path,
        kind: "custom",
        chars,
        tokens: Math.ceil(chars / 4),
        enabled: custom.enabled,
        content,
      });
    }

    // Plugin context flags (dynamic, no file content)
    sections.push({
      name: "Job Context",
      kind: "plugin",
      chars: -1,
      tokens: -1,
      enabled: config.plugin.jobContext,
      content: null,
    });
    sections.push({
      name: "Skill Preload",
      kind: "plugin",
      chars: -1,
      tokens: -1,
      enabled: config.plugin.skillPreload,
      content: null,
    });
    if (config.plugin.prependText) {
      const c = config.plugin.prependText;
      sections.push({
        name: "Prepend Text",
        kind: "plugin-text",
        chars: c.length,
        tokens: Math.ceil(c.length / 4),
        enabled: true,
        content: c,
      });
    }
    if (config.plugin.appendText) {
      const c = config.plugin.appendText;
      sections.push({
        name: "Append Text",
        kind: "plugin-text",
        chars: c.length,
        tokens: Math.ceil(c.length / 4),
        enabled: true,
        content: c,
      });
    }

    respond(true, {
      agentId,
      sections,
      config,
      basePromptMode: config.basePrompt.mode,
    });
  },
};
