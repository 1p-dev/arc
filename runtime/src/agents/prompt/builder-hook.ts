import * as nodePath from "path";
import { buildA2aHostedTurnContext } from "../../a2a/conversation/hosted-turn.js";
import {
  resolvePlayerOneConfigPath,
  resolvePlayerOneManagedSkillsDir,
  resolvePlayerOneStateDir,
} from "../../canon/paths.js";
import {
  renderHeldOperatorQuestionsSection,
  renderOpenOperatorQuestionsSection,
} from "../../channels/operator/open-questions.js";
import { sessionIndexGetLastExternalUserAt } from "../../chat-catalog/session-index.js";
import { readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { getPublicBaseUrl } from "../../flowdown/runtime/capabilities.js";
import { renderPendingAsksSection as renderPendingAsksSectionV4 } from "../../flowdown/runtime/pending-asks-prompt.js";
import { updateGateCurrentVersion, updateGateMainWorkspace } from "../../infra/boot-state.js";
import { readFileCached } from "../../infra/file-cache.js";
import type { SidekickLineEntry } from "../../infra/sidekick-session-lines.js";
import { readCachedDiskSafeguardStatus } from "../../jobs/orchestrator/disk-safeguard.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { buildOpenTabsContext } from "../../panels/context.js";
import { getPlayerOneBuildInfo } from "../../platform/build-info.js";
import { buildComponentVersionsSection } from "../../platform/component-versions.js";
import { ONBOARDING_SESSION_KEY } from "../../platform/onboarding-constants.js";
import { renderHostRuleBlocks } from "../../plugins/operator-extensions/host-rules.js";
import { getOperatorExtensions } from "../../plugins/operator-extensions/state.js";
import type { PlayerOnePluginApi, PluginHookBeforePromptBuildResult } from "../../plugins/types.js";
import { getSessionProjectId } from "../../projects/store.js";
import { resolveTurnSurface } from "../../routing/turn-surface.js";
import { buildSurfaceContext } from "../../sessions/surface-presence.js";
import { buildShareContext } from "../../sharing/context.js";
import { buildMainUpdateDirective } from "../../update-gate/gate.js";
import { resolvePlayerOneShippedUpdatesDir } from "../../update-gate/shipped-updates-dir.js";
import { buildConversationModeContext } from "../../voice/conversation-modes.js";
import {
  hasPendingLargeUploads,
  getPendingLargeUploadsForDir,
  renderLargeUploadSection,
} from "../../workspaces/large-upload-tracker.js";
import { agentNameFrom, runtimeFooterAgentName } from "../agent-name.js";
import { resolveAgentPromptBlocks } from "../agent-profiles/resolve.js";
import { recordPromptBuildPhase, turnTimingEnabled } from "../pi-embedded-runner/turn-timing-hooks.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import {
  arePromptCataloguesHidden,
  getPromptConfigCached,
  isBootstrapFileEnabled,
  shouldSuppressBasePrompt,
  getCustomBasePrompt,
} from "../prompt-config/config.js";
import { buildPersistentInstructionsSection, rendersInstructionHierarchy } from "../prompt-config/instruction-files.js";
import { resolveRoleHint } from "../prompt-config/roles.js";
import { resolveAgentWorkspaceDirSync, resolveDefaultAgentId } from "../registry/agent-workspace.js";
import { getPreloadSkills } from "../registry/profiles.js";
import { loadSandboxKnowledge } from "../sandbox/knowledge.js";
import { isEffectiveSandboxActive } from "../sandbox/sandboxed-agents.js";
import { buildFlowEditorDirective, isFlowEditorSession } from "../session-directives/flow-editor.js";
import { buildForgeSessionDirective, isForgeSession } from "../session-directives/forge.js";
import { resolveSkillWithContext } from "../skills/resolution.js";
import { buildTrustedContactContext } from "../team-chat/trusted-contact.js";
import { readSettingsUnreadableWarning } from "../tools/policy/allowlist.js";
import { consumeNotFoundWarning } from "../tools/policy/failure-loop-tracker.js";
import { operatorLastGoodAllowlistOptions } from "../tools/policy/operator-last-good-turn.js";
import { resolveToolVisibility } from "../tools/policy/turn-visibility.js";
import { isOrchestrationAgent } from "../tools/registry/tool-schemas.js";
import { readHeldRunTurnUseContext, readRunTurnOrigin } from "../turn-origin.js";
import { WORKSPACE_BOOTSTRAP_FILENAME } from "../workspace-bootstrap-file.js";
import { buildBootstrapBlock } from "./bootstrap-section.js";
import { DISK_SAFEGUARD_SKILL, buildDiskSafeguardDirective } from "./disk-safeguard-section.js";
// Moved out of `plugin/src/hooks/prompt-builder.ts` by plugin-migration chunk 22, body verbatim:
// every `player-one/plugin-sdk/*` seam import became the runtime module the seam re-exported, the
// plugin's own relative imports became this directory's siblings, the shipped release-notes
// directory comes from the runtime fact (update-gate/shipped-updates-dir.ts, ruling R2) and
// the disk safeguard is read through jobs/orchestrator/disk-safeguard.ts (chunk 19's module).
// Its bytes are pinned per section in platform-tests/unit/prompt-builder-bytes.test.ts.
import {
  endsWithPromptFileRun,
  joinPromptFileBlocks,
  joinPromptSections,
  PROMPT_FILE_SEPARATOR,
  type PromptSection,
  promptFileRun,
  startsWithPromptFileRun,
} from "./file-blocks.js";
import { buildJobContext } from "./job-context.js";
import { renderLegacyPreloadDirective } from "./legacy-preload-directive.js";
import { buildOnboardingGreetingPrompt, isOnboardingGreetingPromptTurn } from "./onboarding-greeting-prompt.js";
import {
  buildOperatorNotificationModeLine,
  buildOperatorPromptBlock,
  buildOperatorTimeZoneLine,
  isUnconfirmedPinHoldingSession,
  memoryNotesWithheldLine,
  withholdsMemoryNotes,
  withholdsOperatorFacts,
} from "./operator-section.js";
import { buildPrimaryMemoryReadSection } from "./primary-memory.js";
import { execReachesSidekickComputer, resolveSidekickLineEntries, resolveSidekickReach } from "./sidekick-lines.js";
import { buildSkillSections } from "./skill-injections.js";
import { buildForceLoadedSection } from "./skills-sections.js";
import { buildSystemPathPromptSections } from "./system-paths.js";
import { readOpenTodosLine } from "./todo-count-section.js";
import { buildToolsPhaseResult } from "./tools-phase.js";
import { buildHintedToolsSection, buildToolsetsSection } from "./tools-sections.js";
import { buildUiCardsSection, holdsUiShow, turnInputSystemEntry, turnShowsCards } from "./ui-cards-section.js";

const surfaceLog = createSubsystemLogger("prompt/turn-surface");

// The seam names the plugin bound, kept as local aliases so the body below reads verbatim.
const getConfigPath = resolvePlayerOneConfigPath;
const getStateDir = resolvePlayerOneStateDir;
const getBuildInfo = getPlayerOneBuildInfo;
const resolveShippedUpdatesDir = resolvePlayerOneShippedUpdatesDir;

// The shipped-updates directory is a fact of the install layout, fixed for the
// life of the process; resolving it walks the package roots (three package.json
// reads), so it is resolved once and not on every main turn (chunk 22, F4).
let shippedUpdatesDirMemo: string | undefined;
function shippedUpdatesDirOnce(): string {
  shippedUpdatesDirMemo ??= resolveShippedUpdatesDir();
  return shippedUpdatesDirMemo;
}

/**
 * The helper chats this process has read as written in by a person. The answer
 * never goes back, so once it is yes it is kept: a later read that fails, or a
 * catalogue row made again without the column, does not turn the chat back
 * into nobody's for a turn and move its cached block twice.
 */
const chatsAPersonWroteIn = new Set<string>();

/**
 * Whether a person has sent this chat a message: the catalogue's one-row read
 * of `lastExternalUserAt`, which the agent RPC records before the person's
 * run starts. A read that fails answers no only for a chat not yet known to
 * be a person's, which then reads as nobody's.
 */
function personHasWritten(sessionKey: string): boolean {
  if (chatsAPersonWroteIn.has(sessionKey)) {
    return true;
  }
  try {
    if (sessionIndexGetLastExternalUserAt(sessionKey) === null) {
      return false;
    }
    chatsAPersonWroteIn.add(sessionKey);
    return true;
  } catch (error) {
    surfaceLog.warn("the chat's last person message could not be read", {
      sessionKey,
      error: (error as Error)?.message ?? String(error),
    });
    return false;
  }
}

/**
 * The chat's project for the Cards section's saved recipes. `getSessionProjectId` throws only when the main db cannot
 * be opened, and that must not cost the turn its prompt, so then none are listed (as `instruction-files.ts` guards the
 * same call).
 */
function cardsProjectOf(sessionKey: string): string | undefined {
  try {
    return getSessionProjectId(sessionKey);
  } catch (error) {
    console.warn(`[ui-cards] the chat's project could not be read: ${(error as Error)?.message ?? String(error)}`);
    return undefined;
  }
}

/**
 * Register the `before_prompt_build` hook on the Player One plugin API.
 *
 * Two phases are handled in a single callback (Player One fires both):
 *   1. `phase === "tools"`: returns `{ toolVisibilityInputs }` -- the
 *      gathered visibility inputs. The runtime decides the per-turn allow
 *      list from them (resolveTurnAllowList, agents/tools/policy/) at the
 *      attempt-site intersection; this phase decides nothing.
 *   2. `phase === "context"` (default): builds the system prompt for this
 *      turn and returns it whole, as `{ systemPrompt: ... }`. A base prompt
 *      mode of "none" (passthrough, Engram) returns before any of it is built.
 *
 * Job context (coordinator-of-active-job, task-worker-with-claim) is
 * computed in an inner async function so that early returns from any branch
 * cleanly flow up. Sandboxed agents additionally get KNOWLEDGE/*.md
 * injected as authoritative facts.
 *
 * No shared closure state with the rest of the plugin — every dependency
 * is a module import.
 */
/** What a turn's build decided to write into the chat's transcript. */
type TurnEntrySink = { transcriptSystemEntries?: SidekickLineEntry[] };

function withTurnEntries<T>(result: T, sink: TurnEntrySink): T {
  const entries = sink.transcriptSystemEntries;
  if (!entries?.length || !result || typeof result !== "object") {
    return result;
  }
  return { ...result, transcriptSystemEntries: entries };
}

export function installPromptBuilderHook(api: PlayerOnePluginApi): void {
  // Per-turn timing (PLAYER_ONE_TURN_TIMING=1): time each hook phase so the
  // "delay before the response starts" can be attributed. The wrapper is a
  // pass-through when the flag is off. See ../turn-timing.ts.
  api.on("before_prompt_build", async (_event: any, ctx: any) => {
    // The turn's transcript entries (the Sidekick lines) are decided inside
    // the build and attached here, once, so no return path can drop them.
    const turnEntries: TurnEntrySink = {};
    if (!turnTimingEnabled()) {
      return withTurnEntries(await buildPromptForTurn(_event, ctx, turnEntries), turnEntries);
    }
    const t0 = Date.now();
    try {
      return withTurnEntries(await buildPromptForTurn(_event, ctx, turnEntries), turnEntries);
    } finally {
      recordPromptBuildPhase(
        ctx?.agentId ?? "unknown",
        typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "",
        _event?.phase === "tools" ? "tools" : "context",
        Date.now() - t0,
      );
    }
  });

  const buildPromptForTurn = async (_event: any, ctx: any, turnEntries: TurnEntrySink) => {
    const agentId = ctx.agentId ?? "unknown";
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    const runtimeConfig = ctx.config ?? api.config;
    const event = _event as {
      prompt?: unknown;
      messages?: unknown[];
      transcriptMessages?: unknown[];
      extraSystemPrompt?: string;
      phase?: "tools" | "context";
    };
    const isFirstTurn = !event.messages || event.messages.length === 0;

    // G1 patch (tiered-tools-visibility): "tools" phase fires early, before
    // Player One builds effectiveTools. Since chunk 07 stage-one step 2 this
    // phase DECIDES NOTHING: it gathers the visibility inputs the plugin
    // still holds (prompt config, stored-policy allowlist, session loads,
    // registry names, speak-back mode, the persisted jail floor) and returns
    // them as `toolVisibilityInputs`. The runtime computes the allow list
    // from them (resolveTurnAllowList, agents/tools/policy/) at the
    // attempt-site intersection. See private-repo/1p/plans/tiered-tools-visibility/PLAN.md.
    if (event.phase === "tools") {
      return buildToolsPhaseResult({ agentId, sessionKey, runtimeConfig, ctx });
    }

    // Resolve agent workspace for prompt config lookup
    const agentEntry = (runtimeConfig?.agents?.list ?? []).find(
      (a: any) => a.id === agentId || (a.default && agentId === "main"),
    );
    const configuredDefaultAgentId = resolveDefaultAgentId(runtimeConfig);
    // The surface the turn is read on, for the channel skill, the Cards
    // section and the footer (routing/turn-surface.ts).
    const turnSurface = resolveTurnSurface({
      sessionKey,
      channelId: ctx.channelId,
      messageProvider: ctx.messageProvider,
      inputProvenanceKind: ctx.inputProvenanceKind,
      defaultAgentId: configuredDefaultAgentId,
      mainKey: runtimeConfig?.session?.mainKey,
      personHasWritten,
    });
    const { promptSource, gatewayChannel } = turnSurface;
    const isDefaultAgent = agentId === configuredDefaultAgentId || agentEntry?.id === configuredDefaultAgentId;
    const workspaceDir = resolveAgentWorkspaceDirSync(agentId, {
      runtimeWorkspaceDir: ctx.workspaceDir,
      config: runtimeConfig,
    });

    const sandboxed = isAgentJailed(agentId, { sessionKey });
    const allowlistTurn =
      ctx.senderIsOwner === true && typeof ctx.runId === "string"
        ? { sessionKey, senderIsOwner: true, runId: ctx.runId }
        : undefined;
    const settingsUnreadableWarning = readSettingsUnreadableWarning(
      agentId,
      operatorLastGoodAllowlistOptions(agentId, allowlistTurn),
    );
    const promptConfig = await getPromptConfigCached(workspaceDir, resolveRoleHint(agentId));

    // Large attachments: if a big/archive upload recently landed in this
    // agent's workspace, surface a warning + force-load the attachment
    // skill this turn. `hasPendingLargeUploads()` is a cheap map.size check so
    // the common (nothing pending) case costs nothing.
    const pendingLargeUploads = hasPendingLargeUploads() ? getPendingLargeUploadsForDir(workspaceDir) : [];

    // Channel-specific guidance is auto-force-loaded as a `channel-<name>`
    // skill inside the skillPreload block below (see SKILL.md files at
    // runtime/assets/skills/channel-{webchat,voice,telegram,...}). The standing
    // `[Active surfaces: ...]` block keeps the model aware of every surface
    // attached to this session -- birth channel plus dynamic viewers (voice
    // call, web UI viewer, site-assist panel, Sidekick window) and the
    // machine line each attached window reports. It rides the model-bound tail,
    // not the system prompt: see buildTrailingContext below, and
    // private-repo/1p/plans/chat-surface/sections/03-surface-presence.md.
    const surfaceContext = buildSurfaceContext(sessionKey, isFirstTurn);

    // Speak-back on or off for this chat, and live voice taking precedence over
    // it. Session state the operator flips mid-conversation, so it travels with
    // the surfaces rather than in the cached prefix.
    const conversationModeContext = buildConversationModeContext(agentId, sessionKey);

    // A chat somebody outside this instance started: one line beside the
    // message being answered, saying the reply leaves and which loaded rules
    // govern it. Constant for the chat, and on the tail because a reminder
    // belongs next to what it is about, not because it moves.
    const hostedTurnContext = buildA2aHostedTurnContext(sessionKey);

    // A trusted contact's own turn: how to pass their words on, and which questions await them.
    const trustedContactContext =
      sessionKey && typeof ctx.runId === "string"
        ? buildTrustedContactContext({
            sessionKey,
            sandboxed,
            origin: readRunTurnOrigin(ctx.runId),
            startedByPerson: readHeldRunTurnUseContext(ctx.runId)?.unattended === false,
          })
        : "";

    // The tabs beside the chat (private-repo/1p/plans/panels/ B15): what the person has on
    // screen now. State, so on the tail with the surfaces, never in the prefix.
    const openTabsContext = buildOpenTabsContext(sessionKey);

    // What this chat shares with other instances, and with whom (planning/
    // shared-documents, the `[Shared]` block): state, on the tail beside the
    // tabs, byte-stable while nothing changes, every member a foreign agent.
    const sharedContext = buildShareContext(sessionKey);

    // A sandboxed agent, and any agent in a chat somebody on another instance
    // started, gets the operator's name only: no notes and no zone
    // (`operator-section.ts`, the one rule; the coordinator's ruling of
    // 2026-09-24). The Sidekick lines follow the same rule, and are not in
    // the prompt at all: they are transcript entries written when they change
    // for a chat (`sidekick-lines.ts`, attached by the hook handler above, #810).
    const operatorFactsTurn = {
      agentId,
      sessionKey,
      telephonyTurn: ctx.telephonyTurn === true ? true : undefined,
      senderIsOwner: typeof ctx.senderIsOwner === "boolean" ? ctx.senderIsOwner : undefined,
    };
    const operatorFactsWithheld = withholdsOperatorFacts(operatorFactsTurn);
    const memoryNotesWithheld = withholdsMemoryNotes(operatorFactsTurn);

    // Player One identity and platform knowledge are in the
    // `system-knowledge` skill (hinted on main by default) and referenced from
    // `nano-main-identity` (force-loaded on main). Only environment-specific paths
    // are injected here -- the skill points at this block as the source of
    // truth for them.
    // Split host-wide paths from the agent workspace path. The host block is
    // identical across roles and belongs in the reusable cache prefix; the
    // workspace block follows role-specific content.
    const stateDir = getStateDir();
    const configFile = getConfigPath();
    const persistenceNoteOff = /^(1|true|yes|on)$/i.test((process.env.PLAYER_ONE_HIDE_PERSISTENCE_NOTE ?? "").trim());
    const systemPathSections = buildSystemPathPromptSections({
      stateDir,
      configFile,
      workspaceDir,
      publicUrl: getPublicBaseUrl() ?? undefined,
      toolsDir: process.env.PLAYER_ONE_TOOLS?.trim() || nodePath.join(stateDir, "tools"),
      showPersistenceNote: stateDir.startsWith("/data") && !persistenceNoteOff,
    });

    // Config-driven prompt suppression (replaces hardcoded passthrough check).
    if (shouldSuppressBasePrompt(promptConfig)) {
      return { systemPrompt: "." };
    }

    // Slim first-greeting prompt for fresh-install onboarding (T-1208): while
    // `onboarded === false`, the single `onboarding-kickoff` turn gets host
    // guard rules, concise greeting instructions, and a compact Runtime footer
    // without loading the full `main` skill/tool/bootstrap prompt. Turn 2+
    // carries no `onboarding-kickoff` entry and builds the normal full prompt.
    if (
      isOnboardingGreetingPromptTurn({
        sessionKey,
        inputSystemEntryType: typeof ctx.inputSystemEntryType === "string" ? ctx.inputSystemEntryType : undefined,
        workspaceDir,
      })
    ) {
      const greetingTimeZoneLine = operatorFactsWithheld ? "" : buildOperatorTimeZoneLine();
      return buildOnboardingGreetingPrompt({
        hostRulesRun: promptFileRun(renderHostRuleBlocks(getOperatorExtensions().packages)),
        agentId,
        promptSource,
        channel: gatewayChannel ?? promptSource,
        operatorTimeZoneLine: greetingTimeZoneLine || undefined,
      });
    }

    // Update gate directive -- empty for non-main agents, non-main turns,
    // env-disabled hosts, or when update-db.json says we're current. On a
    // stale version, prepends a short "load main-update skill" block.
    let updateGateDirective = "";
    if (isDefaultAgent) {
      try {
        const mainWs = updateGateMainWorkspace() ?? workspaceDir;
        const currentVersion = updateGateCurrentVersion() ?? getBuildInfo().version;
        updateGateDirective = await buildMainUpdateDirective({
          mainWorkspace: mainWs,
          currentVersion,
          shippedUpdatesDir: shippedUpdatesDirOnce(),
          sessionKey,
        });
      } catch {
        /* gate is best-effort -- never block the prompt build */
      }
    }

    // The runtime owns the state machine and keeps this status in memory.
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
          console.warn(`[disk-safeguard] failed to resolve ${DISK_SAFEGUARD_SKILL}: ${(err as Error).message}`);
        }
      }
    }
    const diskSafeguardSkillPrompt = diskSafeguardSkillEntry ? buildForceLoadedSection([diskSafeguardSkillEntry]) : "";
    // Where the notes are withheld, a group or contact chat has one line in their place.
    const primaryMemorySection: PromptSection = memoryNotesWithheld
      ? memoryNotesWithheldLine(sessionKey)
      : promptFileRun(await buildPrimaryMemoryReadSection(agentId));

    // The zone the agent gives the operator local times in: the card's, else
    // the browser's marked as a hint, never this host's. It changes only when
    // the operator's zone does, so it is cached context.
    const operatorTimeZoneLine = operatorFactsWithheld ? "" : buildOperatorTimeZoneLine();

    // Questions from other chats delivered into this channel conversation and
    // not answered yet, so the agent asks which one the operator means rather
    // than guessing (channels/operator/open-questions.ts). Empty, and free,
    // in every chat that is not an operator channel conversation. Computed
    // here because it rides the custom base's tail as well as the others.
    const openOperatorQuestionsSection = sessionKey ? renderOpenOperatorQuestionsSection(sessionKey) : "";
    const heldOperatorQuestionsSection = sessionKey ? renderHeldOperatorQuestionsSection(sessionKey) : "";

    // How many of the chat's todo items are open, one line, or nothing when
    // none is (todo-count-section.ts). The list survives a compaction; this
    // line is what tells the model it is still there. On both tails below.
    const openTodosLine = sessionKey ? readOpenTodosLine(sessionKey, agentId === "unknown" ? undefined : agentId) : "";

    // The host rules (private-repo/1p/plans/install-extensions/): `nano-guard` and each
    // operator package's added skills, read from the packages and the bundle
    // only. The standard path carries them already, in the shared force-loaded
    // skills. A custom base prompt and an agent without skill preload carry no
    // force-loaded skills, so the rules lead those prompts instead, where the
    // same bytes stay a cached prefix: neither switch in a tenant's
    // prompt-config.json drops them.
    const hostRulesRun = promptFileRun(renderHostRuleBlocks(getOperatorExtensions().packages));

    // Custom base prompt override
    const customBase = getCustomBasePrompt(promptConfig);
    if (customBase) {
      // The disk safeguard flips with disk state, so it rides the tail, not the
      // cached base (#867; the tail's rule is spelled out below). So do the
      // open operator questions, which come and go with each question, and
      // the open todo count, which moves as items close.
      const rulesTail = [settingsUnreadableWarning, openTodosLine, diskSafeguardDirective, diskSafeguardSkillPrompt]
        .filter(Boolean)
        .join("\n\n");
      const quotedTail = [openOperatorQuestionsSection, heldOperatorQuestionsSection].filter(Boolean).join("\n\n");
      return {
        systemPrompt: joinPromptSections([hostRulesRun, updateGateDirective, customBase]),
        appendFinalSystemContext: joinPromptSections([operatorTimeZoneLine, primaryMemorySection]) || undefined,
        ...(rulesTail ? { appendTrailingModelContext: rulesTail } : {}),
        ...(quotedTail ? { appendTrailingQuotedContext: quotedTail } : {}),
      };
    }

    // --- Updates injection: disabled permanently.
    const updatesDirective = "";

    // The blocks this agent's profile allows (agents/agent-profiles/). Each is
    // a gate on top of the rules below, the jail's included, never a way round
    // them; every shipped profile allows them all.
    const promptBlocks = resolveAgentPromptBlocks(agentId);

    // --- Tiered skills injection: force-loaded (full content) + hinted (name+desc).
    // Gated by the skillPreload toggle in prompt config.
    // Our hook injects skills sections directly; Player One's native <available_skills>
    // is suppressed via skills.limits.maxSkillsInPrompt=0 (set by skills-sync).
    // Sub-stage timing for the context phase (PLAYER_ONE_TURN_TIMING=1): collected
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
    // The safeguard's skill rides the tail with its directive, unless the
    // agent already force-loads it in the cached skills.
    let diskSafeguardSkillTail = diskSafeguardSkillPrompt;
    const tSkills = Date.now();
    if (promptConfig.plugin.skillPreload) {
      const sections = await buildSkillSections({
        promptConfig,
        agentId,
        sessionKey,
        workspaceDir,
        promptSource,
        gatewayChannel,
        event,
        channelSkills: promptBlocks.channelSkills,
      });
      sharedSkillsPrompt = sections.shared;
      roleSpecificSkillsPrompt = sections.roleSpecific;
      agentSpecificSkillsPrompt = sections.agentSpecific;
      if (sections.forceLoadedNames.includes(DISK_SAFEGUARD_SKILL)) {
        diskSafeguardSkillTail = "";
      }
    }
    subStages.push(`skills=${Date.now() - tSkills}ms`);

    // --- Tiered tools injection: render the `## Available Tools` table for
    // hinted tools. Force-loaded tools rely on the API tools field; the
    // per-turn filter that subsets the API tools list lands in Phase 2 via
    // a small G1 patch (see private-repo/1p/plans/tiered-tools-visibility/PLAN.md).
    // Phase 1 only renders the hint table -- promotions are recorded in the
    // session map but have no observable effect until the patch ships.
    // Jailed agents have no tools_load, so hinting discoverable tools at them
    // is noise -- pass isSandbox so the sandbox branch (hinted: []) applies.
    const toolsVisibility = resolveToolVisibility(
      promptConfig,
      agentId,
      sessionKey,
      sandboxed,
      runtimeConfig,
      allowlistTurn,
    );

    // The Sidekick lines this chat has not been told yet: written into its
    // transcript ahead of the turn by the runner, only for a chat the
    // operator-device decider lets reach the operator's computers and whose
    // tools include one that does (every tool it may load counts), never on a
    // voice turn or where the operator's facts are withheld. Usually none (#810).
    turnEntries.transcriptSystemEntries = resolveSidekickLineEntries({
      transcriptMessages: event.transcriptMessages,
      agentId,
      sessionKey,
      messageProvider: typeof ctx.messageProvider === "string" ? ctx.messageProvider : undefined,
      channelId: typeof ctx.channelId === "string" ? ctx.channelId : undefined,
      senderIsOwner: typeof ctx.senderIsOwner === "boolean" ? ctx.senderIsOwner : undefined,
      // The operator-device decider's facts: the origin the run holds.
      spawnedBy: typeof ctx.spawnedBy === "string" ? ctx.spawnedBy : undefined,
      telephonyTurn: ctx.telephonyTurn === true ? true : undefined,
      runId: typeof ctx.runId === "string" ? ctx.runId : undefined,
      reach: resolveSidekickReach({
        toolNames: new Set(
          [...toolsVisibility.forceLoaded, ...toolsVisibility.hinted, ...toolsVisibility.discoverable].map(
            (tool) => tool.name,
          ),
        ),
        execReachesNode: execReachesSidekickComputer(runtimeConfig, agentId),
      }),
    });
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
      : [buildHintedToolsSection(toolsVisibility.hinted), promptBlocks.toolsetsTable ? buildToolsetsSection() : ""]
          .filter(Boolean)
          .join("\n\n");

    // Cards: the nano layer and the a2ui recipes' names, for an agent that
    // holds `ui_show` (a sandboxed one gets its own lines and the recipes that
    // ask), on a turn a card can be seen on (`turnShowsCards`); empty for every
    // other agent and turn. It follows the chat's own surface, so its bytes
    // move only when the chat does: standing context (ui-cards-section.ts).
    // The one exception is an operator's Inbox reply turn, read in the entry:
    // it carries the section in a chat that otherwise has none, and the next
    // turn drops it again.
    // It rides every return path below except the custom base text, which
    // carries no tools or skills either.
    // The chat's project, for the recipes it saved (DECISIONS 100): looked up
    // here once, by its primary key, and only for an agent that holds the tool
    // on a turn a card can be seen on; a lookup that fails lists none.
    // An Inbox reply turn shows cards whatever chat it ran in: read in the entry (`isInboxReplyEntry`).
    const cardsInputSystemEntry = turnInputSystemEntry(typeof ctx.runId === "string" ? ctx.runId : undefined);
    const uiCardsProjectId =
      promptBlocks.cards &&
      !sandboxed &&
      sessionKey &&
      holdsUiShow(toolsVisibility) &&
      turnShowsCards(sessionKey, turnSurface, { inputSystemEntry: cardsInputSystemEntry })
        ? cardsProjectOf(sessionKey)
        : undefined;
    const uiCardsSection = promptBlocks.cards
      ? await buildUiCardsSection({
          agentId,
          sessionKey,
          sandboxed,
          tools: toolsVisibility,
          surface: turnSurface,
          projectId: uiCardsProjectId,
          inputSystemEntry: cardsInputSystemEntry,
        })
      : "";

    // Legacy preload directive -- kept as fallback if the new system has zero force-loaded skills
    // AND the old preloadSkills config exists. Will be removed once all agents migrate.
    // The same on every turn: it sits in the cached system block (A-1125-69).
    const preloadDirective = renderLegacyPreloadDirective({
      noForceLoadedSkills: !sharedSkillsPrompt && !roleSpecificSkillsPrompt && !agentSpecificSkillsPrompt,
      skillPreload: promptConfig.plugin.skillPreload,
      preloadSkillNames: () => getPreloadSkills(agentId),
      skillsDir: resolvePlayerOneManagedSkillsDir(),
    });

    // Custom prepend/append text from prompt config
    const customPrepend = promptConfig.plugin.prependText?.trim() || "";
    const customAppend = promptConfig.plugin.appendText?.trim() || "";
    const forgeSessionDirective = isForgeSession(sessionKey) ? buildForgeSessionDirective() : "";
    const flowEditorDirective = isFlowEditorSession(sessionKey) ? buildFlowEditorDirective(sessionKey) : "";

    // Which agents get the site -> project -> agent instruction hierarchy.
    // Shared with the agent:bootstrap hook so the two cannot disagree about
    // who owns rendering AGENTS.md -- see instruction-files.ts.
    const rendersHierarchy = rendersInstructionHierarchy({ agentId, sandboxed });

    // The operator, from their card, straight after ROLE.md: the notes for
    // a non-sandboxed agent in the operator's own chats, the name alone for a
    // sandboxed agent and in a chat somebody on another instance started, and
    // omitted altogether in an unconfirmed telephony PIN holding chat until the
    // PIN is confirmed (T-1213). The memory notes have their own rule beside it
    // (`withholdsMemoryNotes`).
    const holdingPinUnconfirmed = isUnconfirmedPinHoldingSession(sessionKey);
    const operatorBlock =
      promptBlocks.operatorCard && !holdingPinUnconfirmed
        ? buildOperatorPromptBlock(operatorFactsWithheld ? "name-only" : "notes")
        : "";
    // The operator's notification mode changes between turns (switches and timed
    // expiry), so it rides the change-only model tail rather than `operatorBlock`,
    // under the exact same readers (`withholdsOperatorFacts`, `operatorCard`).
    const operatorNotificationModeLine =
      promptBlocks.operatorCard && !holdingPinUnconfirmed ? buildOperatorNotificationModeLine(operatorFactsTurn) : "";

    // Until first-run setup is saved, both names can change between turns, so they ride
    // the tail and the cached prompt stays; once BOOTSTRAP.md is gone they stand in the prompt again.
    const firstRunIdentityOnTail =
      sessionKey === ONBOARDING_SESSION_KEY &&
      isDefaultAgent &&
      !sandboxed &&
      (await readFileCached(nodePath.join(workspaceDir, WORKSPACE_BOOTSTRAP_FILENAME))) !== null;

    const tBootstrap = Date.now();
    const bootstrapBlock = await buildBootstrapBlock({
      promptConfig,
      workspaceDir,
      rendersHierarchy,
      operatorBlock: firstRunIdentityOnTail ? "" : operatorBlock,
      omitMemoryFile: memoryNotesWithheld,
      // Never for a sandboxed agent, another agent that has a BOOTSTRAP.md, or
      // a turn somebody other than the operator started: `onboarding_complete`
      // would refuse them too.
      includeFirstRunSetup: isDefaultAgent && !sandboxed && !operatorFactsWithheld,
    });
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

    // --- Compact runtime footer (replaces Player One's verbose ## Runtime).
    // One line. Full status is available via oc_session_status / /status.
    // Includes the agent's name so the LLM knows what to call itself even when
    // ROLE.md is empty or doesn't carry an identity anchor. It is its contact
    // card's, the one name the UI shows too (operator ruling, 2026-10-27); the
    // main agent nobody has named yet is Ready (2026-10-16).
    const agentFriendlyName = agentNameFrom({
      agentId: agentEntry?.id ?? agentId,
      card: readAgentCardName(agentEntry?.id ?? agentId),
    });
    const runtimeNameField = `name=\`${runtimeFooterAgentName(agentFriendlyName)}\``;
    const runtimeFooter = (() => {
      // `promptSource` is the coarse bucket (webchat / voice / subagent / channel / unknown).
      // `channel` is the specific transport when we can derive it (telegram, slack,
      // email, ...) or falls back to the source bucket so the field is never empty.
      const channel = gatewayChannel ?? promptSource;
      // No host time zone here: the host's zone is where the machine runs, not
      // where the operator is. The operator's zone line follows, when known.
      const footer = `## Runtime\n${firstRunIdentityOnTail ? "" : `${runtimeNameField} | `}agent=\`${agentId}\` | ws=\`${workspaceDir}\` | source=\`${promptSource}\` | channel=\`${channel}\``;
      return operatorTimeZoneLine ? `${footer}\n${operatorTimeZoneLine}` : footer;
    })();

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
    // changes target). See runtime/src/agents/tools/policy/failure-loop-tracker.ts.
    const notFoundWarning = sessionKey ? consumeNotFoundWarning(sessionKey) : null;

    // Flow Runtime v4 — Pattern A pending asks injection. If any flow has
    // fired ask_human() against this session, render the open-asks block
    // here so the LLM sees it alongside its normal context. Empty string
    // when no asks are open (the common case), so this is zero-cost.
    // See private-repo/1p/plans/runtime/PLAN.md § 7.
    const pendingFlowAsksSection = sessionKey ? renderPendingAsksSectionV4(sessionKey) : "";

    // Large-attachment interrupt block (companion to the force-load above).
    // Empty string when nothing is pending, so it is zero-cost and stable for
    // the prompt cache outside the brief window after a big upload.
    const largeUploadSection =
      pendingLargeUploads.length > 0 ? renderLargeUploadSection(pendingLargeUploads, { sandboxed }) : "";

    // Live component-versions block (Runtime / Orchestrator / Fold /
    // Voice / Search). Cached in-memory, refreshed in the background by
    // startComponentVersionRefresh(); returns empty string when nothing
    // is known so the section disappears entirely. Its Voice line is read
    // live from the voice tunnel on every build and comes and goes with the
    // tunnel, so the block rides the tail below, not the cached prefix (#867).
    const componentVersionsSection = buildComponentVersionsSection();

    // --- The model-bound tail --------------------------------------------
    // Volatile facts go at the END, never in the system prompt. Both providers
    // cache tools -> system -> messages, so one changed byte in the system
    // block throws away every message token behind it: on a ninety-thousand-
    // token session that is the whole conversation, re-read at full price,
    // because a window opened. All of these move within one session --
    // the surfaces on every attach, detach, mode change and five-minute sweep
    // of a dead window's record; the conversation mode when speak-back is
    // toggled or a live call takes precedence over it; the loop-break warning
    // between attempts of a single turn. (The Sidekick lines rode here until
    // 2026-09-24. Re-created after the newest message on every call, they read
    // as news every time and derailed a helper, so they are now transcript
    // entries written when they change: `sidekick-lines.ts`, #810.) They ride the tail, which
    // lands after the final cache breakpoint as a hidden per-turn entry, so the
    // model still reads what is attached RIGHT NOW on every turn while a
    // transition costs only its own tokens (operator ruling 2026-09-11 -- the
    // same treatment job context got in #631). The durable half of that ruling
    // is the transcript: an entry-worthy attach states its machine once, in
    // sessions/surface-presence.ts.
    // See agents/pi-embedded-runner/trailing-model-context.ts.
    //
    // NB: this must ride BOTH return paths below, exactly as the sections it
    // replaced did: content added to only one of them silently drops for every
    // agent served by the other (`docs/technical/runtime/prompt-assembly.md`;
    // the two legacy return paths went with the `full` and `minimal` modes).
    // Job context is joined in per path because only orchestration agents
    // compute one.
    //
    // Four more ride here since #867. Two were near the head of the cached
    // prefix: the component versions (the Voice line follows the voice
    // tunnel) and the low-disk safeguard (it flips with disk state). Two opened
    // the final system context: the pending flow asks and the large-upload
    // block, interrupts that exist only while an ask is open or an upload is
    // fresh. A change near the head leaves a provider almost nothing of the
    // prefix to reuse.
    //
    // The tail is two texts, each written as a copy of its own. Whatever
    // quotes somebody (a tab's title, a share's names, a flow's or a chat's
    // question, a file's name, a job's own files) goes in the first, which is
    // always sent in the user role. The runtime's rules go in the second,
    // which some providers take in a system role. A section that quotes
    // anything belongs in the first.
    const buildTrailingContext = (
      jobContextText?: string,
    ): Pick<PluginHookBeforePromptBuildResult, "appendTrailingModelContext" | "appendTrailingQuotedContext"> => {
      const quoted = [
        surfaceContext,
        trustedContactContext, // names the person
        openTabsContext,
        sharedContext,
        jobContextText,
        firstRunIdentityOnTail ? operatorBlock : "",
        firstRunIdentityOnTail ? `## Runtime\n${runtimeNameField}` : "",
        // The interrupts last. UPLOADED_FILES tells the agent to load the
        // attachment skill: force-loading it moved the cached prompt.
        pendingFlowAsksSection,
        openOperatorQuestionsSection,
        heldOperatorQuestionsSection,
        largeUploadSection,
      ]
        .filter(Boolean)
        .join("\n\n");
      const rules = [
        settingsUnreadableWarning,
        componentVersionsSection,
        conversationModeContext,
        operatorNotificationModeLine,
        hostedTurnContext,
        openTodosLine,
        // The disk safeguard's directive and the skill it names, and the
        // loop-break warning last of all: the closest thing to the model's
        // next token is where an interrupt belongs.
        diskSafeguardDirective,
        diskSafeguardSkillTail,
        notFoundWarning,
      ]
        .filter(Boolean)
        .join("\n\n");
      return {
        ...(rules ? { appendTrailingModelContext: rules } : {}),
        ...(quoted ? { appendTrailingQuotedContext: quoted } : {}),
      };
    };

    // The skills blocks are runs of file blocks; the directives and the

    // version table between them are prose. joinPromptSections puts the file

    // separator where two runs meet.

    const sharedPrefixSections: PromptSection[] = [
      promptFileRun(sharedSkillsPrompt),

      promptConfig.plugin.skillPreload ? "" : hostRulesRun, // the host rules, when no force-loaded skill carries them

      sandboxed ? promptFileRun(roleSpecificSkillsPrompt) : "", // preserve the sandbox kernel before host guidance

      systemPathSections.shared,
    ];

    const buildSharedSystemPrompt = (): string => {
      // The runtime turns appendFinalSystemContext into a separate provider
      // system block. Keep only the guaranteed cache prefix here so Anthropic
      // receives an explicit breakpoint before role and agent-specific text.
      return joinPromptSections(sharedPrefixSections);
    };

    // NB: job context, the surfaces, the conversation mode and the loop-break
    // warning are deliberately NOT members here, and nor are the Sidekick
    // lines, which are transcript entries now (`sidekick-lines.ts`). Each
    // changes between the turns of one session, and anything in the system
    // block that moves invalidates the whole message cache behind it (both
    // providers cache tools -> system -> messages). They ride
    // the model-bound message tail instead (`buildTrailingContext`),
    // after the cache breakpoint. #631, and the ruling of 2026-09-11.
    const buildFinalSystemContext = (extraStaticContext?: string): string | undefined => {
      const sections: PromptSection[] = [
        sandboxed ? "" : promptFileRun(roleSpecificSkillsPrompt),
        updateGateDirective, // main-only; empty unless platform is stale
        customPrepend,
        forgeSessionDirective,
        flowEditorDirective,
        toolsPrompt, // ## Available Tools (hinted tier)
        uiCardsSection, // ## Cards, for ui_show holders only
        // One run of file blocks: the instruction scopes end with AGENTS.md
        // and the bootstrap block opens with ROLE.md, so they join through the
        // file separator like the files inside each of them.
        promptFileRun(joinPromptFileBlocks([instructionsBlock, bootstrapBlock])), // ALL-AGENTS.md -> PROJECT-AGENTS.md -> AGENTS.md, then ROLE.md, the operator, memory dumps
        systemPathSections.agentSpecific,
        updatesDirective,
        preloadDirective,
        extraStaticContext,
        runtimeFooter,
        customAppend,
        promptFileRun(agentSpecificSkillsPrompt),
        primaryMemorySection,
      ];
      const joined = joinPromptSections(sections);
      if (!joined) {
        return undefined;
      }
      // The runner puts a blank line between the shared prefix and this block.
      // When the prefix ends with a file (the last shared skill) and this block
      // opens with one (the first role skill), that blank line is the only
      // thing between two files, so the separator opens the block. The prefix
      // itself stays byte-identical: it is the cache key.
      const meetsAcrossFiles = endsWithPromptFileRun(sharedPrefixSections) && startsWithPromptFileRun(sections);
      return meetsAcrossFiles ? `${PROMPT_FILE_SEPARATOR}\n\n${joined}` : joined;
    };

    // Sandboxed agents: inject KNOWLEDGE/*.md as authoritative facts.
    // Only read the folder when this agent is sandboxed -- avoids a
    // disk round-trip per turn for non-sandbox agents. Loaded before the
    // non-orchestration return below: a forged sandboxed agent is not an
    // orchestration agent, and its KNOWLEDGE is the reason the folder
    // exists (plugin-migration chunk 22, F5).
    let sandboxKnowledge: string | null = null;
    // By mode, not by presence (#649): an agent that opted out with
    // `{mode: "off"}` is not sandboxed, so it neither pays the per-turn disk
    // round-trip this branch exists to avoid nor gets KNOWLEDGE injected into
    // its prompt as authoritative fact.
    if (isEffectiveSandboxActive(agentEntry, runtimeConfig?.agents?.defaults?.sandbox)) {
      try {
        const result = await loadSandboxKnowledge(workspaceDir);
        sandboxKnowledge = result?.content ?? null;
      } catch {
        // Non-fatal: absence just means no knowledge injected this turn.
      }
    }

    // Non-orchestration agents only get skills + custom text (no job context),
    // plus their KNOWLEDGE when sandboxed.
    if (!isOrchestrationAgent(agentId)) {
      logPromptSubStages();
      // No job context on this path -- the volatile block is the whole tail.
      return {
        systemPrompt: buildSharedSystemPrompt(),
        // Sandbox KNOWLEDGE is static for the turn, so it stays cached here.
        appendFinalSystemContext: buildFinalSystemContext(sandboxKnowledge || undefined),
        ...buildTrailingContext(),
      };
    }

    // Inner function collects the job-context result (preserves all early returns).

    // Job context is gated by promptConfig.plugin.jobContext
    const tJobs = Date.now();
    const jobContext = promptConfig.plugin.jobContext
      ? await buildJobContext({ agentId, sessionKey, isFirstTurn, event })
      : undefined;
    subStages.push(`jobs=${Date.now() - tJobs}ms`);

    logPromptSubStages();

    return {
      systemPrompt: buildSharedSystemPrompt(),
      // Sandbox KNOWLEDGE is static for the turn, so it stays cached here.
      appendFinalSystemContext: buildFinalSystemContext(sandboxKnowledge || undefined),
      ...buildTrailingContext(jobContext?.appendSystemContext?.trim()),
    };
  };
}
