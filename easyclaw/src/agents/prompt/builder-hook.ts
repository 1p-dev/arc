// Moved out of `plugin/src/hooks/prompt-builder.ts` by plugin-migration chunk 22, body verbatim:
// every `easy/plugin-sdk/*` seam import became the gateway module the seam re-exported, the
// plugin's own relative imports became this directory's siblings, the shipped release-notes
// directory comes from the gateway fact (update-gate/shipped-updates-dir.ts, ruling R2) and
// the disk safeguard is read through jobs/orchestrator/disk-safeguard.ts (chunk 19's module).
// Its bytes are pinned per section in tests/unit/prompt-builder-bytes.test.ts.
import * as fs from "fs/promises";
import * as nodeFs from "node:fs";
import * as nodePath from "path";
import type { OpenClawPluginApi } from "../../plugins/types.js";
import type { DiskSafeguardStatus } from "../../infra/resource-disk.js";
import { easyConfigHomePath, resolveEasyConfigPath, resolveEasyStateDir } from "../../canon/paths.js";
import { resolveAgentWorkspaceDirSync, resolveDefaultAgentId } from "../registry/agent-workspace.js";

import type { Run } from "../../orchestration/types.js";
import {
  STANDARD_BOOTSTRAP_FILES,
  FORCE_DISABLED_FILES,
  arePromptCataloguesHidden,
  getPromptConfigCached,
  getEnabledCustomFiles,
  isBootstrapFileEnabled,
  shouldSuppressBasePrompt,
  getCustomBasePrompt,
} from "../prompt-config/config.js";
import { resolveRoleHint } from "../prompt-config/roles.js";
import { resolveSkillVisibility } from "../skills/visibility-resolve.js";
import { resolveSkillWithContext } from "../skills/resolution.js";
import {
  consumeNotFoundWarning,
} from "../tools/policy/failure-loop-tracker.js";
import { gatherToolVisibilityTurnInputs, resolveToolVisibility } from "../tools/policy/turn-visibility.js";
import { getPreloadSkills } from "../registry/profiles.js";
import { isAgentSandboxed } from "../sandbox/sandboxed-agents.js";
import { recordPromptBuildPhase, turnTimingEnabled } from "../pi-embedded-runner/turn-timing-hooks.js";
import { readAgentEntryFile } from "../../config/agent-files.js";
import { buildHintedToolsSection, buildToolsetsSection } from "./tools-sections.js";
import { buildCacheOrderedSkillSections, buildForceLoadedSection } from "./skills-sections.js";
import { buildPrimaryMemoryReadSection } from "./primary-memory.js";
import { detectPromptSource } from "../../routing/prompt-source.js";
import { resolveGatewayChannelForPrompt } from "../../routing/session-key-channel.js";
import { buildSurfaceContext, hasDynamicSurface } from "../../sessions/surface-presence.js";
import { buildConversationModeContext } from "../../voice/conversation-modes.js";
import { buildForgeSessionDirective, isForgeSession } from "../session-directives/forge.js";
import { buildFlowEditorDirective, isFlowEditorSession } from "../session-directives/flow-editor.js";
import {
  hasPendingLargeUploads,
  getPendingLargeUploadsForDir,
  renderLargeUploadSection,
} from "../../workspaces/large-upload-tracker.js";
import { renderPendingAsksSection as renderPendingAsksSectionV4 } from "../../flowdown/runtime/pending-asks-prompt.js";
import { getLatestUserText, hasSiteContextMarker } from "./helpers.js";
import { buildMainUpdateDirective } from "../../update-gate/gate.js";
import { resolveEasyShippedUpdatesDir } from "../../update-gate/shipped-updates-dir.js";
import { getEasyBuildInfo } from "../../platform/build-info.js";
import { buildComponentVersionsSection } from "../../platform/component-versions.js";
import { buildSystemPathPromptSections } from "./system-paths.js";
import { isCoordinatorAgent, isOrchestrationAgent } from "../tools/registry/tool-schemas.js";
import { listJobs, saveJob } from "../../jobs/store/jobs.js";
import { listRuns, updateRun } from "../../jobs/store/runs.js";
import { listTasks } from "../../jobs/store/tasks.js";
import {
  buildCoordinatorContext,
  buildTaskWorkerContext,
  ensureJobWorkspace,
  ensureJobWorkspaceSelection,
  escapeRegex,
  isActiveJob,
  readPlanFile,
} from "../../jobs/model/coordination-context.js";
import { buildJobSystemPrompt } from "../../jobs/model/prompt.js";
import { buildSandboxStatusLine } from "../../orchestration/sandbox-constraints.js";
import { readFileCached } from "../../infra/file-cache.js";
import { readCachedDiskSafeguardStatus } from "../../jobs/orchestrator/disk-safeguard.js";
import {
  buildPersistentInstructionsSection,
  rendersInstructionHierarchy,
} from "../prompt-config/instruction-files.js";
import { loadSandboxKnowledge } from "../sandbox/knowledge.js";

// The seam names the plugin bound, kept as local aliases so the body below reads verbatim.
const configHomePath = easyConfigHomePath;
const getConfigPath = resolveEasyConfigPath;
const getStateDir = resolveEasyStateDir;
const getBuildInfo = getEasyBuildInfo;
const resolveShippedUpdatesDir = resolveEasyShippedUpdatesDir;

const DISK_SAFEGUARD_SKILL = "heal-diskspace";
const DISK_SAFEGUARD_DIRECTIVE_LINES = [
  "## Low-disk safeguard (mandatory)",
  "Stop ordinary work now and follow the force-loaded `heal-diskspace` skill.",
  "Do not diagnose, inspect, or delete anything until the operator explicitly chooses this chat or a new chat for recovery.",
  "Tell the operator that agent-owned work has stopped. Recommend a new dedicated recovery chat, but let them choose whether to diagnose there or continue here, then wait for their answer.",
];

function humanDiskBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1
    ? `${gib.toFixed(gib >= 10 ? 0 : 1)} GiB`
    : `${Math.round(bytes / 1024 ** 2)} MiB`;
}

function buildDiskSafeguardDirective(status: DiskSafeguardStatus): string {
  const facts = status.triggerMounts.map((mount) => {
    const freePercent =
      mount.totalBytes > 0
        ? `${((mount.freeBytes / mount.totalBytes) * 100).toFixed(2)}%`
        : "unknown";
    return (
      `${mount.label}: ${humanDiskBytes(mount.freeBytes)} free of ` +
      `${humanDiskBytes(mount.totalBytes)} (${freePercent} free)`
    );
  });
  const entryReading =
    facts.length > 0
      ? `Cached entry reading: ${facts.join("; ")}.`
      : "Cached entry reading: trigger-mount details unavailable.";
  return [...DISK_SAFEGUARD_DIRECTIVE_LINES, entryReading].join("\n\n");
}

/**
 * Register the `before_prompt_build` hook on the EasyClaw plugin API.
 *
 * Two phases are handled in a single callback (EasyClaw fires both):
 *   1. `phase === "tools"`: returns `{ toolVisibilityInputs }` -- the
 *      gathered visibility inputs. The gateway decides the per-turn allow
 *      list from them (resolveTurnAllowList, agents/tools/policy/) at the
 *      attempt-site intersection; this phase decides nothing.
 *   2. `phase === "context"` (default): builds the system prompt for this
 *      turn. Custom builder mode (the default since the cutover) returns
 *      `{ systemPrompt: ... }`. Legacy fallback returns
 *      `{ appendSystemContext: ... }` for installs that haven't migrated.
 *
 * Job context (coordinator-of-active-job, task-worker-with-claim) is
 * computed in an inner async function so that early returns from any branch
 * cleanly flow up. Sandboxed agents additionally get KNOWLEDGE/*.md
 * injected as authoritative facts.
 *
 * No shared closure state with the rest of the plugin — every dependency
 * is a module import.
 */
export function installPromptBuilderHook(api: OpenClawPluginApi): void {
  // Per-turn timing (EASY_TURN_TIMING=1): time each hook phase so the
  // "delay before the response starts" can be attributed. The wrapper is a
  // pass-through when the flag is off. See ../turn-timing.ts.
  api.on("before_prompt_build", async (_event: any, ctx: any) => {
    if (!turnTimingEnabled()) return buildPromptForTurn(_event, ctx);
    const t0 = Date.now();
    try {
      return await buildPromptForTurn(_event, ctx);
    } finally {
      recordPromptBuildPhase(
        ctx?.agentId ?? "unknown",
        typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
        (_event as any)?.phase === "tools" ? "tools" : "context",
        Date.now() - t0,
      );
    }
  });

  const buildPromptForTurn = async (_event: any, ctx: any) => {
    const agentId = ctx.agentId ?? "unknown";
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    const runtimeConfig = ctx.config ?? api.config;
    const gatewayChannel = resolveGatewayChannelForPrompt({
      sessionKey,
      channelId: ctx.channelId,
      messageProvider: ctx.messageProvider,
    });
    const detectedPromptSource = detectPromptSource(sessionKey);
    const promptSource =
      gatewayChannel === "webchat"
        ? "webchat"
        : gatewayChannel === "voice-call"
          ? "voice"
          : gatewayChannel
            ? "channel"
            : detectedPromptSource;
    const event = _event as {
      prompt?: unknown;
      messages?: unknown[];
      extraSystemPrompt?: string;
      phase?: "tools" | "context";
    };
    const isFirstTurn = !event.messages || event.messages.length === 0;

    // G1 patch (tiered-tools-visibility): "tools" phase fires early, before
    // EasyClaw builds effectiveTools. Since chunk 07 stage-one step 2 this
    // phase DECIDES NOTHING: it gathers the visibility inputs the plugin
    // still holds (prompt config, stored-policy allowlist, session loads,
    // registry names, speak-back mode, the persisted jail floor) and returns
    // them as `toolVisibilityInputs`. The gateway computes the allow list
    // from them (resolveTurnAllowList, agents/tools/policy/) at the
    // attempt-site intersection. See planning/tiered-tools-visibility/README.md.
    if (event.phase === "tools") {
      try {
        const agentEntry = (runtimeConfig?.agents?.list ?? []).find(
          (a: any) => a.id === agentId || (a.default && agentId === "main"),
        );
        const workspaceDir = resolveAgentWorkspaceDirSync(agentId, {
          runtimeWorkspaceDir: ctx.workspaceDir,
          config: runtimeConfig,
        });
        const promptConfig = await getPromptConfigCached(workspaceDir, resolveRoleHint(agentId));

        // Loaded tools live on SessionEntry.loadedTools (G1 patch
        // fa8aca5b5a). The session record persists across gateway
        // restarts and forks, so the old transcript self-heal path
        // is no longer needed -- the store is the source of truth.

        // Sandboxed (jailed) agents: advertise the actual jail allowlist, not a
        // role kernel. The tools phase used to call resolveToolVisibility WITHOUT
        // isSandbox, so getEffectiveToolsConfig took the non-sandbox branch and
        // returned the WORKER_TOOL_KERNEL; EasyClaw then intersects that with the
        // jail-filtered constructed tools (attempt.ts baseTools step), leaving a
        // jailed agent with only [read, save_memory] -- its own sandbox_ tools
        // and most builtins never reached the model. Source `allow` from the
        // persisted jail floor (agents.list[].tools.sandbox.tools.allow, else the
        // global default, minus deny) unioned with this agent's targeted
        // sandbox_ dynamics. Fail-closed: EasyClaw only keeps names also in the
        // jail-filtered constructed array, and dispatch is independently gated by
        // isToolReachableBySandboxAgent -- this can never widen the jail.
        // Detect sandbox via the cached helper (reads the COMPOSED config):
        // file-backed agents like a jailed `test` are NOT in the raw
        // ctx.config.agents.list, so agentEntry?.sandbox is undefined there.
        const isSandbox = isAgentSandboxed(agentId);
        const visibilityInputs = gatherToolVisibilityTurnInputs(
          promptConfig,
          agentId,
          sessionKey,
          isSandbox,
        );
        if (isSandbox) {
          // The jail floor lives on the agent's config entry. The tools-phase
          // hook ctx carries NO config (easyclaw builds earlyHookCtx without a
          // config field), so ctx.config is undefined here and composing it
          // can never resolve a file-backed agent -- read the agent's own
          // registration file instead (the same on-disk source
          // isAgentSandboxed composes from). Falls back to the raw entry,
          // then the global default read from disk.
          let sbEntry = agentEntry;
          if (!sbEntry?.tools?.sandbox?.tools?.allow) {
            sbEntry = readAgentEntryFile(agentId) ?? sbEntry;
          }
          const sb = (sbEntry?.tools?.sandbox?.tools ?? {}) as {
            allow?: string[];
            deny?: string[];
          };
          let globalAllow: string[] | undefined = ((runtimeConfig as any)?.tools?.sandbox?.tools ?? {})
            .allow;
          if (!globalAllow && !sb.allow?.length) {
            try {
              const diskConfig = JSON.parse(nodeFs.readFileSync(getConfigPath(), "utf-8"));
              globalAllow = diskConfig?.tools?.sandbox?.tools?.allow;
            } catch {
              /* kernel floor below still guarantees a usable set */
            }
          }
          const persistedAllow = (sb.allow && sb.allow.length > 0 ? sb.allow : globalAllow) ?? [];
          // The jail-floor clamp (kernel filtered to the persisted allowlist
          // with `sandbox_` dynamics kept, unioned with the persisted list,
          // minus deny) is the DECIDER's job: resolveTurnAllowList applies it
          // in the gateway from this floor. EasyClaw's baseTools intersection
          // remains the backstop -- it keeps only names in the jail-filtered
          // constructed array, so the handover can never widen the jail.
          visibilityInputs.sandboxFloor = {
            persistedAllow: [...persistedAllow],
            deny: [...(sb.deny ?? [])],
          };
        }

        // Flow Runtime v4 — when this session has open pending asks
        // (Pattern A injection), the LLM needs the mediator tools
        // attached IMMEDIATELY this turn. The previous attempt to use
        // tools_load + auto-bump failed because the LLM would yield,
        // the bump message would arrive, the LLM would yield again,
        // forever. Force-attaching the schemas the moment an ask is
        // The complete_ask / fail_ask / touch / extend dynamic grant is
        // gone — those tools no longer exist. Ask completion is owned by
        // the dispatcher (which matches real inbound channel messages
        // against pending asks) rather than by the host LLM acting on a
        // PENDING_FLOW_ASKS prompt injection. See
        // planning/flowdown-v5/SKELETON.md § 10.

        return { toolVisibilityInputs: visibilityInputs };
      } catch (err) {
        console.warn(`[tools-visibility] tools phase failed: ${(err as Error).message}`);
        return {};
      }
    }

    // Resolve agent workspace for prompt config lookup
    const agentEntry = (runtimeConfig?.agents?.list ?? []).find(
      (a: any) => a.id === agentId || (a.default && agentId === "main"),
    );
    const configuredDefaultAgentId = resolveDefaultAgentId(runtimeConfig);
    const isDefaultAgent =
      agentId === configuredDefaultAgentId || agentEntry?.id === configuredDefaultAgentId;
    const workspaceDir = resolveAgentWorkspaceDirSync(agentId, {
      runtimeWorkspaceDir: ctx.workspaceDir,
      config: runtimeConfig,
    });

    const sandboxed = isAgentSandboxed(agentId);
    const promptConfig = await getPromptConfigCached(workspaceDir, resolveRoleHint(agentId));

    // Large attachments: if a big/archive upload recently landed in this
    // agent's workspace, surface a warning + force-load the attachment
    // skill this turn. `hasPendingLargeUploads()` is a cheap map.size check so
    // the common (nothing pending) case costs nothing.
    const pendingLargeUploads = hasPendingLargeUploads()
      ? getPendingLargeUploadsForDir(workspaceDir)
      : [];

    // Channel-specific guidance is auto-force-loaded as a `channel-<name>`
    // skill inside the skillPreload block below (see SKILL.md files at
    // plugin/skills/channel-{webchat,voice,telegram,...}). The standing
    // `[Active surfaces: ...]` line keeps the model aware of every surface
    // attached to this session -- birth channel plus dynamic viewers (voice
    // call, web UI viewer, site-assist panel). It changes only on
    // attach/detach transitions, so the prompt prefix stays stable between
    // them. See planning/chat-surface/surface-presence.md.
    const surfaceContext = buildSurfaceContext(sessionKey, isFirstTurn);
    const conversationModeContext = buildConversationModeContext(agentId, sessionKey);

    // Easy identity and platform knowledge are in the
    // `system-knowledge` skill (hinted on main by default) and referenced from
    // `nano-main-identity` (force-loaded on main). Only environment-specific paths
    // are injected here -- the skill points at this block as the source of
    // truth for them.
    // Split host-wide paths from the agent workspace path. The host block is
    // identical across roles and belongs in the reusable cache prefix; the
    // workspace block follows role-specific content.
    const stateDir = getStateDir();
    const configFile = getConfigPath();
    const persistenceNoteOff = /^(1|true|yes|on)$/i.test(
      (process.env.OPENCLAW_HIDE_PERSISTENCE_NOTE ?? "").trim(),
    );
    const systemPathSections = buildSystemPathPromptSections({
      stateDir,
      configFile,
      workspaceDir,
      publicUrl: process.env.OPENCLAW_PUBLIC_URL?.trim().replace(/\/+$/, ""),
      toolsDir: process.env.EASY_TOOLS?.trim() || nodePath.join(stateDir, "tools"),
      showPersistenceNote: stateDir.startsWith("/data") && !persistenceNoteOff,
    });

    // Config-driven prompt suppression (replaces hardcoded passthrough check).
    if (shouldSuppressBasePrompt(promptConfig)) {
      return { systemPrompt: "." };
    }

    // Update gate directive -- empty for non-main agents, non-main turns,
    // env-disabled hosts, or when update-db.json says we're current. On a
    // stale version, prepends a short "load main-update skill" block.
    let updateGateDirective = "";
    if (isDefaultAgent) {
      try {
        const mainWs =
          ((globalThis as any).__updateGateMainWorkspace as string | undefined) ??
          workspaceDir;
        const currentVersion =
          ((globalThis as any).__updateGateCurrentVersion as string | undefined) ??
          getBuildInfo().version;
        updateGateDirective = await buildMainUpdateDirective({
          mainWorkspace: mainWs,
          currentVersion,
          shippedUpdatesDir: resolveShippedUpdatesDir(),
          sessionKey,
        });
      } catch {
        /* gate is best-effort -- never block the prompt build */
      }
    }

    // The gateway owns the state machine and keeps this status in memory.
    // Prompt construction only reads that cached state, and only for the
    // configured default agent that remains available for recovery.
    let diskSafeguardDirective = "";
    let diskSafeguardSkillEntry: { name: string; content: string; path: string } | null = null;
    if (isDefaultAgent) {
      const safeguard = await readCachedDiskSafeguardStatus();
      if (safeguard?.active) {
        diskSafeguardDirective = buildDiskSafeguardDirective(safeguard);
        try {
          const resolved = await resolveSkillWithContext(DISK_SAFEGUARD_SKILL, {
            sessionKey,
            workspaceDir,
            agentId,
          });
          if (resolved) {
            diskSafeguardSkillEntry = {
              name: DISK_SAFEGUARD_SKILL,
              content: resolved.content,
              path: resolved.skillFile,
            };
          }
        } catch (err) {
          console.warn(
            `[disk-safeguard] failed to resolve ${DISK_SAFEGUARD_SKILL}: ${(err as Error).message}`,
          );
        }
      }
    }
    const diskSafeguardSkillPrompt = diskSafeguardSkillEntry
      ? buildForceLoadedSection([diskSafeguardSkillEntry])
      : "";
    const primaryMemoryReadSection = await buildPrimaryMemoryReadSection(agentId);
    const primaryMemoryFinalContext = primaryMemoryReadSection || undefined;

    // Custom base prompt override
    const customBase = getCustomBasePrompt(promptConfig);
    if (customBase) {
      return {
        systemPrompt: [
          diskSafeguardDirective,
          diskSafeguardSkillPrompt,
          updateGateDirective,
          customBase,
        ]
          .filter(Boolean)
          .join("\n\n"),
        appendFinalSystemContext: primaryMemoryFinalContext,
      };
    }

    // --- Updates injection: disabled permanently.
    const updatesDirective = "";

    // --- Tiered skills injection: force-loaded (full content) + hinted (name+desc).
    // Gated by the skillPreload toggle in prompt config.
    // Our hook injects skills sections directly; EasyClaw's native <available_skills>
    // is suppressed via skills.limits.maxSkillsInPrompt=0 (set by skills-sync).
    // Sub-stage timing for the context phase (EASY_TURN_TIMING=1): collected
    // unconditionally (Date.now is free at this rate), logged only when the
    // flag is on, via logPromptSubStages at each exit below.
    const subStages: string[] = [];
    const logPromptSubStages = () => {
      if (turnTimingEnabled() && subStages.length > 0) {
        console.log(`[turn-timing] agent=${agentId} prompt-build: ${subStages.join(" ")}`);
      }
    };

    let sharedSkillsPrompt = "";
    let roleSpecificSkillsPrompt = "";
    let agentSpecificSkillsPrompt = "";
    const tSkills = Date.now();
    if (promptConfig.plugin.skillPreload) {
      const skillsVisibility = await resolveSkillVisibility(
        promptConfig,
        agentId,
        sessionKey,
        workspaceDir,
      );
      if (diskSafeguardSkillEntry) {
        // The safeguard has its own urgent prefix section. Remove a configured
        // duplicate from the normal cache buckets while the safeguard is active.
        skillsVisibility.forceLoaded = skillsVisibility.forceLoaded.filter(
          (skill) => skill.name !== DISK_SAFEGUARD_SKILL,
        );
      }
      const resolveAutoSkill = (name: string) =>
        resolveSkillWithContext(name, {
          sessionKey,
          workspaceDir,
          agentId,
        });

      // Forge session: inject agent-router + forge skills into the
      // force-loaded set so the LLM has the full creation flow and UI
      // mechanics from the first turn, without the user needing to type.
      // agent-router is the entry point (it names the create/manage children
      // to load for the chosen fork); `forge` drives the catalogue panel.
      const forgeSessionActive = isForgeSession(sessionKey);
      if (forgeSessionActive) {
        const forgeSkillNames = ["agent-router", "forge"];
        const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map((s) => s.name));
        for (const name of forgeSkillNames) {
          if (alreadyLoaded.has(name)) continue;
          const resolved = await resolveAutoSkill(name);
          if (resolved) {
            skillsVisibility.forceLoaded.push({
              name,
              content: resolved.content,
              path: resolved.skillFile,
            });
          }
        }
      }

      // Flow-editor session: inject Flowdown routing + authoring skills so
      // the LLM starts in v2 mode from the first turn. `flow-router` comes
      // before `flowdown` so run/test/provider requests do not jump straight
      // into source editing.
      const flowEditorActive = isFlowEditorSession(sessionKey);
      if (flowEditorActive) {
        const flowEditorSkillNames = ["flow-router", "flowdown"];
        const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map((s) => s.name));
        for (const name of flowEditorSkillNames) {
          if (alreadyLoaded.has(name)) continue;
          const resolved = await resolveAutoSkill(name);
          if (resolved) {
            skillsVisibility.forceLoaded.push({
              name,
              content: resolved.content,
              path: resolved.skillFile,
            });
          }
        }
      }

      // Channel skill: auto-force-load `channel-<name>` so the agent knows
      // how to format its reply for the transport this session is bound to
      // (webchat / voice / telegram / slack / ...). Source-of-truth for the
      // mapping prefers the hook's live channel context and falls back to the
      // session key for older callers that do not provide it.
      // Missing skills (e.g. `channel-discord` if not authored yet) degrade
      // silently — readSkillContent returns empty and the loop skips.
      try {
        // Voice is deliberately excluded from channel-name inference here.
        // Its active-call registry owns the exact lifetime and force-loads
        // channel-voice through resolveSkillVisibility, including webchat
        // sessions that enter and leave a live call without changing keys.
        // Site Assist is a dynamic webchat surface. Presence owns its normal
        // lifetime; the message marker covers the first send racing the UI's
        // fire-and-forget presence attach.
        const currentPromptText =
          typeof event.prompt === "string" ? event.prompt : getLatestUserText(event.messages);
        const siteAssistActive =
          hasDynamicSurface(sessionKey, "site-assist") || hasSiteContextMarker(currentPromptText);
        const channelSkillNames: string[] =
          promptSource === "webchat"
            ? ["channel-webchat", ...(siteAssistActive ? ["ui-assistant"] : [])]
            : gatewayChannel && gatewayChannel !== "voice-call"
              ? [`channel-${gatewayChannel}`]
              : [];
        const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map((s) => s.name));
        for (const channelSkillName of channelSkillNames) {
          if (alreadyLoaded.has(channelSkillName)) continue;
          const resolved = await resolveAutoSkill(channelSkillName);
          if (resolved) {
            skillsVisibility.forceLoaded.push({
              name: channelSkillName,
              content: resolved.content,
              path: resolved.skillFile,
            });
          }
        }
      } catch (err) {
        console.warn(`[channel-skill] auto-load failed: ${(err as Error).message}`);
      }

      // Large-attachment handler: a big/archive upload just landed in this
      // workspace. Force-load the `attachment` skill so the agent has the
      // decision procedure immediately, without a skills_load round-trip
      // (mirrors the forge / flow-editor / channel injections above).
      if (pendingLargeUploads.length > 0) {
        const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map((s) => s.name));
        if (!alreadyLoaded.has("attachment")) {
          const resolved = await resolveAutoSkill("attachment");
          if (resolved) {
            skillsVisibility.forceLoaded.push({
              name: "attachment",
              content: resolved.content,
              path: resolved.skillFile,
            });
          }
        }
      }

      // The flow-ask-mediator skill is deleted. ask completion no longer
      // routes through a host-LLM PENDING_FLOW_ASKS prompt injection at
      // all — the dispatcher matches real inbound channel messages
      // against pending asks and completes them directly. See
      // planning/flowdown-v5/SKELETON.md § 3c.

      console.log(
        `[skills-visibility] agent=${agentId} force=${skillsVisibility.forceLoaded.map((s) => s.name).join(",")} hinted=${skillsVisibility.hinted.map((s) => s.name).join(",")} discoverable=${skillsVisibility.discoverable.length}`,
      );
      const orderedSkills = buildCacheOrderedSkillSections(skillsVisibility, workspaceDir);
      sharedSkillsPrompt = orderedSkills.shared;
      roleSpecificSkillsPrompt = orderedSkills.roleSpecific;
      agentSpecificSkillsPrompt = orderedSkills.agentSpecific;
    }
    subStages.push(`skills=${Date.now() - tSkills}ms`);
    const legacyFinalSystemContext =
      [agentSpecificSkillsPrompt, primaryMemoryReadSection].filter(Boolean).join("\n\n") ||
      undefined;

    // --- Tiered tools injection: render the `## Available Tools` table for
    // hinted tools. Force-loaded tools rely on the API tools field; the
    // per-turn filter that subsets the API tools list lands in Phase 2 via
    // a small G1 patch (see planning/tiered-tools-visibility/README.md).
    // Phase 1 only renders the hint table -- promotions are recorded in the
    // session map but have no observable effect until the patch ships.
    // Jailed agents have no tools_load, so hinting discoverable tools at them
    // is noise -- pass isSandbox so the sandbox branch (hinted: []) applies.
    const toolsVisibility = resolveToolVisibility(promptConfig, agentId, sessionKey, sandboxed);
    console.log(
      `[tools-visibility] agent=${agentId} force=${toolsVisibility.forceLoaded.length} hinted=${toolsVisibility.hinted.length} discoverable=${toolsVisibility.discoverable.length}` +
        (arePromptCataloguesHidden() ? " catalogues=hidden" : ""),
    );
    // Sandboxed agents receive their callable schemas through the API tools
    // field, but must not see the host's broader tool or toolset catalogue in
    // their base prompt. They cannot load those entries, and advertising them
    // leaks an inaccessible platform surface across the jail boundary.
    const toolsPrompt = sandboxed
      ? ""
      : [buildHintedToolsSection(toolsVisibility.hinted), buildToolsetsSection()]
          .filter(Boolean)
          .join("\n\n");

    // Legacy preload directive -- kept as fallback if the new system has zero force-loaded skills
    // AND the old preloadSkills config exists. Will be removed once all agents migrate.
    const skillsDir = configHomePath("skills");
    const preloadSkillNames =
      !sharedSkillsPrompt &&
      !roleSpecificSkillsPrompt &&
      !agentSpecificSkillsPrompt &&
      promptConfig.plugin.skillPreload &&
      isFirstTurn
        ? getPreloadSkills(agentId)
        : [];
    const preloadDirective =
      preloadSkillNames.length > 0
        ? [
            "## Preloaded Skills (MANDATORY)",
            "",
            "Before starting work, read each of these skills using the `read` tool. They contain domain-specific protocols for your role:",
            "",
            ...preloadSkillNames.map((s) => `- \`${nodePath.join(skillsDir, s, "SKILL.md")}\``),
            "",
          ].join("\n")
        : "";

    // Custom prepend/append text from prompt config
    const customPrepend = promptConfig.plugin.prependText?.trim() || "";
    const customAppend = promptConfig.plugin.appendText?.trim() || "";
    const forgeSessionDirective = isForgeSession(sessionKey) ? buildForgeSessionDirective() : "";
    const flowEditorDirective = isFlowEditorSession(sessionKey)
      ? buildFlowEditorDirective(sessionKey)
      : "";

    // --- Bootstrap files (rendered ourselves under custom mode) ----------
    // Read each enabled bootstrap file from the workspace and concatenate
    // them with simple `## <filename>` headers. No `# Project Context`
    // wrapper, no `## Workspace Files (injected)` preamble. Force-disabled
    // files (SOUL.md / IDENTITY.md / TOOLS.md) are skipped regardless of
    // config, matching the legacy bootstrap-strip patches.
    // Strip HTML comments + the leading H1-that-matches-filename so we can
    // detect "content-empty" files (templates that are only dev comments).
    const hasMeaningfulContent = (filename: string, raw: string): boolean => {
      const noComments = raw.replace(/<!--[\s\S]*?-->/g, "");
      const baseName = filename.replace(/\.md$/i, "");
      const noTitleH1 = noComments.replace(new RegExp(`^#\\s+${baseName}\\b.*$`, "mi"), "");
      return noTitleH1.trim().length > 0;
    };
    // Which agents get the site -> project -> agent instruction hierarchy.
    // Shared with the agent:bootstrap hook so the two cannot disagree about
    // who owns rendering AGENTS.md -- see instruction-files.ts.
    const rendersHierarchy = rendersInstructionHierarchy({ agentId, sandboxed });

    const tBootstrap = Date.now();
    const bootstrapBlock = await (async () => {
      const parts: string[] = [];
      // STANDARD = ALWAYS_LOADED (BOOTSTRAP.md, for onboarding) + TOGGLEABLE
      // (AGENTS.md, ROLE.md, USER.md, etc.). isBootstrapFileEnabled returns
      // true unconditionally for ALWAYS_LOADED so the user can't disable them.
      // Reads go through the stat-validated file cache: edits still apply on
      // the very next turn (mtime check per read), missing files skip as
      // before (readFileCached returns null).
      for (const filename of STANDARD_BOOTSTRAP_FILES) {
        if ((FORCE_DISABLED_FILES as readonly string[]).includes(filename)) continue;
        // AGENTS.md is the third persistent instruction scope. For agents that
        // get the hierarchy it is rendered by the instruction section below,
        // right after the site and project files, so all three keep their
        // locked order under their own scope headings; rendering it here too
        // would inject it twice. Sandbox and engram agents skip the hierarchy
        // and keep their own AGENTS.md here, which is all they ever see.
        if (filename === "AGENTS.md" && rendersHierarchy) continue;
        if (!isBootstrapFileEnabled(promptConfig, filename)) continue;
        const content = await readFileCached(nodePath.join(workspaceDir, filename));
        const trimmed = content?.trim();
        if (trimmed && hasMeaningfulContent(filename, trimmed)) {
          parts.push(`## ${filename}\n\n${trimmed}`);
        }
      }
      for (const custom of getEnabledCustomFiles(promptConfig)) {
        const content = await readFileCached(nodePath.join(workspaceDir, custom));
        const trimmed = content?.trim();
        if (trimmed && hasMeaningfulContent(nodePath.basename(custom), trimmed)) {
          parts.push(`## ${custom}\n\n${trimmed}`);
        }
      }
      return parts.join("\n\n");
    })();
    subStages.push(`bootstrap=${Date.now() - tBootstrap}ms`);

    // --- Persistent operator instructions: site -> project -> agent -------
    // Every included agent sees all three headings with their resolved paths,
    // present or not, so it can write the right file when the operator asks
    // for a standing rule. Excluded roles are handled above: sandbox and
    // engram keep only their own AGENTS.md, and passthrough already returned a
    // suppressed prompt further up.
    const tInstructions = Date.now();
    const instructionsBlock = rendersHierarchy
      ? (
          await buildPersistentInstructionsSection({
            sessionKey,
            workspaceDir,
            includeAgentScope: isBootstrapFileEnabled(promptConfig, "AGENTS.md"),
          })
        ).text
      : "";
    subStages.push(`instructions=${Date.now() - tInstructions}ms`);

    // --- Compact runtime footer (replaces EasyClaw's verbose ## Runtime).
    // One line. Full status is available via oc_session_status / /status.
    // Includes the agent's friendly name so the LLM knows what to call
    // itself even when ROLE.md is empty or doesn't carry an identity anchor.
    const agentFriendlyName = agentEntry?.identity?.name ?? agentEntry?.name ?? agentId;
    const runtimeFooter = (() => {
      // `promptSource` is the coarse bucket (webchat / voice / subagent / channel / unknown).
      // `channel` is the specific transport when we can derive it (telegram, slack,
      // email, ...) or falls back to the source bucket so the field is never empty.
      const channel = gatewayChannel ?? promptSource;
      const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      return `## Runtime\nname=\`${agentFriendlyName}\` | agent=\`${agentId}\` | ws=\`${workspaceDir}\` | source=\`${promptSource}\` | channel=\`${channel}\` | tz=\`${tz}\``;
    })();

    // Whether to build a complete custom systemPrompt (the new default) or
    // fall back to legacy appendSystemContext (kept as a safety net while
    // the cutover is verified -- only triggers if mode somehow isn't custom).
    const useCustomBuilder = promptConfig.basePrompt.mode === "custom";

    // NOTE: buildFailuresWarning is NOT included in the systemPrompt. A
    // per-session warning that flips with failure state would invalidate
    // the Anthropic prompt cache every turn it changed, which is both
    // expensive and slow. Step-3 enforcement lives in the tool-result
    // inline hints (TOOL_FAILURE_INLINE_HINT + TOOL_SUCCESS_AFTER_FAILURE_HINT)
    // -- those are part of message history, not the cached system prefix,
    // so they cost nothing in cache churn.

    // Loop-guard warning: if the agent has hit "Tool X not found" twice in
    // a row on the same tool, inject a strong note telling it to stop and
    // re-load via tools_load. Cleared once any other call succeeds (or
    // changes target). See easyclaw/src/agents/tools/policy/failure-loop-tracker.ts.
    const notFoundWarning = sessionKey ? consumeNotFoundWarning(sessionKey) : null;

    // Flow Runtime v4 — Pattern A pending asks injection. If any flow has
    // fired ask_human() against this session, render the open-asks block
    // here so the LLM sees it alongside its normal context. Empty string
    // when no asks are open (the common case), so this is zero-cost.
    // See planning/runtime/SURFACE.md § 7.
    const pendingFlowAsksSection = sessionKey ? renderPendingAsksSectionV4(sessionKey) : "";

    // Large-attachment interrupt block (companion to the force-load above).
    // Empty string when nothing is pending, so it is zero-cost and stable for
    // the prompt cache outside the brief window after a big upload.
    const largeUploadSection =
      pendingLargeUploads.length > 0 ? renderLargeUploadSection(pendingLargeUploads) : "";

    // Live component-versions block (Gateway / Orchestrator / Fold /
    // Voice / Search). Cached in-memory, refreshed in the background by
    // startComponentVersionRefresh(); returns empty string when nothing
    // is known so the section disappears entirely.
    const componentVersionsSection = buildComponentVersionsSection();

    const buildSharedSystemPrompt = (): string => {
      // The gateway turns appendFinalSystemContext into a separate provider
      // system block. Keep only the guaranteed cache prefix here so Anthropic
      // receives an explicit breakpoint before role and agent-specific text.
      return [
        diskSafeguardDirective, // final-capacity interrupt for the default agent
        diskSafeguardSkillPrompt,
        sharedSkillsPrompt,
        sandboxed ? roleSpecificSkillsPrompt : "", // preserve the sandbox kernel before host guidance
        systemPathSections.shared,
        componentVersionsSection,
      ]
        .filter(Boolean)
        .join("\n\n");
    };

    // NB: job context is deliberately NOT a member here. Its value changes every
    // time a task or run transitions, and anything in the system block that moves
    // between turns invalidates the whole message cache behind it (Anthropic
    // caches tools -> system -> messages). It rides `appendTrailingModelContext`
    // instead -- the model-bound message tail, after the cache breakpoint. #631.
    const buildFinalSystemContext = (extraStaticContext?: string): string | undefined => {
      const sections = [
        sandboxed ? "" : roleSpecificSkillsPrompt,
        notFoundWarning, // urgent loop-break
        pendingFlowAsksSection, // PENDING_FLOW_ASKS — high-priority interrupt-style block
        largeUploadSection, // UPLOADED_FILES — interrupt block; attachment skill force-loaded above
        updateGateDirective, // main-only; empty unless platform is stale
        customPrepend,
        forgeSessionDirective,
        flowEditorDirective,
        toolsPrompt, // ## Available Tools (hinted tier)
        instructionsBlock, // ALL-AGENTS.md -> PROJECT-AGENTS.md -> AGENTS.md
        bootstrapBlock, // ROLE.md, USER.md, memory dumps
        systemPathSections.agentSpecific,
        surfaceContext,
        conversationModeContext,
        updatesDirective,
        preloadDirective,
        extraStaticContext,
        runtimeFooter,
        customAppend,
        agentSpecificSkillsPrompt,
        primaryMemoryReadSection,
      ];
      return sections.filter(Boolean).join("\n\n") || undefined;
    };

    // Non-orchestration agents only get skills + custom text (no job context).
    if (!isOrchestrationAgent(agentId)) {
      logPromptSubStages();
      if (useCustomBuilder) {
        return {
          systemPrompt: buildSharedSystemPrompt(),
          appendFinalSystemContext: buildFinalSystemContext(),
        };
      }
      const combined = [
        diskSafeguardDirective,
        diskSafeguardSkillPrompt,
        sharedSkillsPrompt,
        sandboxed ? roleSpecificSkillsPrompt : "",
        systemPathSections.shared,
        componentVersionsSection,
        sandboxed ? "" : roleSpecificSkillsPrompt,
        pendingFlowAsksSection, // v4 PENDING_FLOW_ASKS for non-orchestration agents under legacy mode too
        largeUploadSection,
        updateGateDirective,
        customPrepend,
        surfaceContext,
        conversationModeContext,
        updatesDirective,
        toolsPrompt,
        instructionsBlock, // ALL-AGENTS.md -> PROJECT-AGENTS.md -> AGENTS.md
        systemPathSections.agentSpecific,
        preloadDirective,
        customAppend,
      ]
        .filter(Boolean)
        .join("\n\n");
      return combined || legacyFinalSystemContext
        ? {
            appendSystemContext: combined || undefined,
            appendFinalSystemContext: legacyFinalSystemContext,
          }
        : {};
    }

    // Inner function collects the job-context result (preserves all early returns).
    const buildJobContext = async (): Promise<{ appendSystemContext: string } | undefined> => {
      const jobs = (await listJobs()).filter(isActiveJob);
      if (jobs.length === 0) return undefined;

      // --- Coordinator agent: always gets full job context for any session ---
      if (isCoordinatorAgent(agentId)) {
        const coordinatorJobs = jobs.filter((job) => job.team.coordinator.agentId === agentId);
        if (coordinatorJobs.length === 0) return undefined;

        // Match coordinator session → job by session key.
        // The key always contains the job ID: agent:coordinator:subagent:job-<jobId>-<runId>.
        // This is guaranteed by the explicit sessionKey passed to teammate(action=start)
        // and by the direct agent RPC from the UI. Once matched on first turn, the key
        // is persisted on the job so subsequent turns match by exact equality.
        const matchedJob = coordinatorJobs.find((job) => {
          if (job.team.coordinator.sessionKey && job.team.coordinator.sessionKey === sessionKey)
            return true;
          const pattern = new RegExp(
            `^agent:${escapeRegex(agentId)}:subagent:job-${escapeRegex(job.id)}-`,
          );
          return pattern.test(sessionKey);
        });

        // No match → don't inject job context. Avoids cross-job pollution when
        // the coordinator chats in a session for a different job.
        if (!matchedJob) return undefined;

        const job = matchedJob;
        await ensureJobWorkspace(job);

        if (sessionKey && job.team.coordinator.sessionKey !== sessionKey) {
          job.team.coordinator.sessionKey = sessionKey;
          job.updatedAt = new Date().toISOString();
          await saveJob(job);
        }

        const runs = await listRuns(job.id);
        const runPrefix = `agent:${agentId}:subagent:job-${job.id}-`;
        const runIdFromSession = sessionKey?.startsWith(runPrefix)
          ? sessionKey.slice(runPrefix.length)
          : undefined;
        const runFromSession = runIdFromSession
          ? runs.find((r) => r.id === runIdFromSession)
          : undefined;
        const newestRun = job.runs
          .map((runId) => runs.find((r) => r.id === runId))
          .filter((r): r is Run => Boolean(r))
          .at(-1);

        const runToSync =
          runFromSession ??
          (!runIdFromSession
            ? (() => {
                const activeRuns = runs.filter((run) => run.status === "active");
                return activeRuns.length === 1 ? activeRuns[0] : undefined;
              })()
            : undefined);
        if (sessionKey && runToSync && runToSync.coordinatorSessionKey !== sessionKey) {
          runToSync.coordinatorSessionKey = sessionKey;
          await updateRun(runToSync.id, { coordinatorSessionKey: sessionKey });
        }

        if (runFromSession || newestRun) {
          if (isFirstTurn) {
            const run = runFromSession ?? newestRun!;
            const { workspace } = await ensureJobWorkspaceSelection(job);
            const planText = await readPlanFile(workspace);
            return {
              appendSystemContext: await buildJobSystemPrompt(
                job,
                run,
                "captain",
                planText,
              ),
            };
          }
          const tasks = await listTasks(job.id);
          const pendingCount = tasks.filter((t) => t.status === "pending").length;
          const inProgressCount = tasks.filter((t) =>
            ["planning", "approved", "claimed"].includes(t.status),
          ).length;
          const doneCount = tasks.filter((t) => t.status === "done").length;
          const failedCount = tasks.filter((t) => t.status === "failed").length;
          const plannedRunCount = runs.filter((run) => run.status === "planned").length;
          const pendingRunCount = runs.filter((run) => run.status === "pending").length;
          const activeRunCount = runs.filter((run) => run.status === "active").length;
          const doneRunCount = runs.filter((run) => run.status === "done").length;

          let statusLine = `[Job "${job.title}" status: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done, ${failedCount} failed | Job ID: ${job.id}]`;
          if (job.team.config.sandbox?.enabled) {
            statusLine += " " + buildSandboxStatusLine(job.team.config.sandbox);
          }
          if (job.planUpdatedAt || runs.length > 1) {
            statusLine += `\n[Runs: ${plannedRunCount} planned, ${pendingRunCount} pending, ${activeRunCount} active, ${doneRunCount} done]`;
            if (job.planUpdatedAt) {
              statusLine += `\n[Plan last updated: ${job.planUpdatedAt}. Check plan.md in workspace.]`;
            }
          }
          return { appendSystemContext: statusLine };
        }

        const tasks = await listTasks(job.id);
        if (isFirstTurn) {
          return { appendSystemContext: buildCoordinatorContext(job, tasks, agentId) };
        }
        // Subsequent turns: lightweight status only
        const pendingCount = tasks.filter((t) => t.status === "pending").length;
        const inProgressCount = tasks.filter((t) =>
          ["planning", "approved", "claimed"].includes(t.status),
        ).length;
        const doneCount = tasks.filter((t) => t.status === "done").length;
        return {
          appendSystemContext: `[Job "${job.title}" | Tasks: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done | Job ID: ${job.id}]`,
        };
      }

      // --- Task worker: agent with an active task in this session ---
      if (sessionKey) {
        // Guard against malformed `team.members` (`registry.rowToJob` normalises
        // it, but Job objects constructed off-DB elsewhere may still slip
        // through). A throw here used to take down the whole hook and silently
        // strip every force-loaded skill from the system prompt -- never again.
        const memberJobs = jobs.filter(
          (job) =>
            Array.isArray(job.team?.members) &&
            job.team.members.some((m) => m?.agentId === agentId),
        );
        for (const job of memberJobs) {
          const tasks = await listTasks(job.id);
          const match = tasks.find(
            (task) =>
              task.assignedTo === agentId &&
              task.sessionKey === sessionKey &&
              ["planning", "approved", "claimed"].includes(task.status),
          );
          if (!match) continue;
          const workerFirstTurn = !event.messages || event.messages.length === 0;
          if (workerFirstTurn) {
            const { workspaces } = await ensureJobWorkspaceSelection(job);
            return { appendSystemContext: await buildTaskWorkerContext(job, match, workspaces) };
          }
          const sandboxLine = job.team.config.sandbox?.enabled
            ? " " + buildSandboxStatusLine(job.team.config.sandbox)
            : "";
          return {
            appendSystemContext: `[Task: "${match.title}" (${match.status}) | Job: "${job.title}" | Job ID: ${job.id}]${sandboxLine}`,
          };
        }
      }

      // ⚠️  All job context uses appendSystemContext (native since v2026.3.7,
      // appended to the system prompt). Never use prependContext -- it
      // concatenates into the user's message text and pollutes chat history.
      //
      // The triage nudge for main chat lives in the UI's
      // ChatArtifactWorkspace.tsx transformUserMessage callback.
      return undefined;
    };

    // Job context is gated by promptConfig.plugin.jobContext
    const tJobs = Date.now();
    const jobContext = promptConfig.plugin.jobContext ? await buildJobContext() : undefined;
    subStages.push(`jobs=${Date.now() - tJobs}ms`);

    // Sandboxed agents: inject KNOWLEDGE/*.md as authoritative facts.
    // Only read the folder when this agent is sandboxed -- avoids a
    // disk round-trip per turn for non-sandbox agents.
    let sandboxKnowledge: string | null = null;
    if (agentEntry?.sandbox) {
      try {
        const result = await loadSandboxKnowledge(workspaceDir);
        sandboxKnowledge = result?.content ?? null;
      } catch {
        // Non-fatal: absence just means no knowledge injected this turn.
      }
    }

    logPromptSubStages();

    if (useCustomBuilder) {
      const jobContextText = jobContext?.appendSystemContext?.trim();
      return {
        systemPrompt: buildSharedSystemPrompt(),
        // Sandbox KNOWLEDGE is static for the turn, so it stays cached here.
        appendFinalSystemContext: buildFinalSystemContext(sandboxKnowledge || undefined),
        ...(jobContextText ? { appendTrailingModelContext: jobContextText } : {}),
      };
    }

    // Legacy fallback: preserve the same cache-first section order as custom mode.
    const parts = [
      diskSafeguardDirective,
      diskSafeguardSkillPrompt,
      sharedSkillsPrompt,
      sandboxed ? roleSpecificSkillsPrompt : "",
      systemPathSections.shared,
      componentVersionsSection,
      sandboxed ? "" : roleSpecificSkillsPrompt,
      customPrepend,
      surfaceContext,
      conversationModeContext,
      updatesDirective,
      instructionsBlock, // ALL-AGENTS.md -> PROJECT-AGENTS.md -> AGENTS.md
      systemPathSections.agentSpecific,
      preloadDirective,
      sandboxKnowledge,
      customAppend,
    ].filter(Boolean);
    const legacyJobContextText = jobContext?.appendSystemContext?.trim();
    const legacyTrailing = legacyJobContextText
      ? { appendTrailingModelContext: legacyJobContextText }
      : {};
    if (parts.length > 0) {
      return {
        appendSystemContext: parts.join("\n\n"),
        appendFinalSystemContext: legacyFinalSystemContext,
        ...legacyTrailing,
      };
    }
    return legacyFinalSystemContext
      ? { appendFinalSystemContext: legacyFinalSystemContext, ...legacyTrailing }
      : legacyTrailing;
  };
}
