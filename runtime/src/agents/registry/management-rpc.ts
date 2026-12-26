import type { PlayerOneConfig } from "../../config/config.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { listAgentIds } from "../agent-scope.js";
import { decodeAvatarUploadDataUrl, normaliseAvatarImage } from "../avatar-upload.js";

/**
 * `registeredAgentIdsFromConfig` lived in the `player-one-config` seam itself rather
 * than in a runtime module -- it is `listAgentIds` made tolerant of the null
 * config a hook context can hand over. Kept here so the call sites below stay
 * byte-identical; it dies with the seam.
 */
const registeredAgentIdsFromConfig = (config: Record<string, any> | null): string[] =>
  listAgentIds((config ?? {}) as PlayerOneConfig);
import * as fs from "fs/promises";
import { resolvePlayerOneBundledContentDir } from "../../canon/bundled-content-dir.js";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { sessionIndexEnsureRow, sessionIndexGet, sessionIndexSetKind } from "../../chat-catalog/session-index.js";
import { agentPictureDigest } from "../../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../../flowdown/runtime/agent-card-picture.js";
import { isOwnerOperatorCaller } from "../../gateway/server-methods/agent-config-writer.js";
import type { GatewayRequestHandlers } from "../../gateway/server-methods/types.js";
import { profilesReadyGate } from "../../infra/boot-state.js";
import { emitAgentsUpdated, emitSessionIndexUpdated } from "../../infra/domain-events/publishers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPanelsService } from "../../panels/service.js";
import { parseAgentIdFromKey } from "../../sessions/session-files.js";
import { seedAuthoritativeSessionTitle } from "../../sessions/session-title-authority.js";
import type { HarnessCreator } from "../agent-harness/creation.js";
import { registerHarnessAgentRpcs } from "../agent-harness/rpc.js";
import type { AgentSpec } from "../forge/agent-spec.js";
import { createAgentFromSpec } from "../forge/create-agent-from-spec.js";
import { registerOutsideRelayTargetsRpcs } from "../outside-relay-targets.js";
import { systemAgentRefusal } from "../policy/system-agents.js";
import { flowEditorSessions } from "../session-directives/flow-editor.js";
import { forgeActiveSessions } from "../session-directives/forge.js";
import { refreshSkillIndex } from "../skills/sync.js";
import { registerAgentToolsRpc } from "../tools/rpc.js";
import { type AgentToolsConfig, buildAgentsProfilesResponse, readAgentsProfilesDetailFlag } from "./profiles-wire.js";

/**
 * What this registrar needs from its host.
 *
 * `createAgentFromSpec` is INJECTED so the contract test can drive the two
 * call sites against a fake; the default binding below is the runtime's own
 * module (`agents/forge/create-agent-from-spec.ts`), with the skill-index
 * refresh rooted by the canon (the chunk 23 roots step). The shape is what
 * the two call sites actually read, not the full outcome type.
 */
export type CreateAgentFromSpecFn = (
  spec: AgentSpec,
  ctx: {
    logger: { info: (m: string) => void; warn: (m: string) => void };
    preferredId?: string;
    emitAction: string;
    projectIds?: string[];
    /** Who creates, for a harness agent's gates (`agents/agent-harness/creation.ts`). */
    creator?: HarnessCreator;
  },
) => Promise<
  | {
      ok: false;
      error: string;
      message?: string;
      detail?: unknown;
    }
  | {
      ok: true;
      agentId: string;
      workspaceDir: string;
      applied: {
        knowledgeWritten?: unknown;
        forceLoaded?: unknown;
        examplePromptsWritten?: unknown;
        welcomeMeeting?: unknown;
      };
    }
>;

export type AgentManagementHost = {
  registerGatewayMethod: (name: string, handler: (ctx: any) => any) => void;
  logger: { info: (m: string) => void; warn: (m: string) => void; error?: (m: string) => void };
  createAgentFromSpec: CreateAgentFromSpecFn;
};

/**
 * Register every runtime method for agent lifecycle management:
 *   - `agents.profiles` — the roster (name, domain, strengths…) by default;
 *     `detail: true` adds the full card, provision skills and tools config
 *     (wire shape owned by `agent-profiles-wire.ts`)
 *   - `agent.profile.update` — partial update + persist to disk + plugin-state
 *   - `agent.avatar.upload` — base64 → the agent's contact card picture
 *   - `agent.sandbox.list` — cheap sandbox-agent id list for UI overlays
 *   - `agent.templates.list / .get` — gallery + per-template detail
 *   - `agent.createFromTemplate` — wraps agent_create with template body
 *   - `forge.session.activate / .deactivate` — Forge UI session state
 *   - `flowEditor.session.activate` — pre-load flowdown skill for editor
 *   - `agent.forge.commit` — the big one (~400 lines): commit an AgentDraft,
 *     creating workspace + ROLE.md + KNOWLEDGE + skills + tags + skill install
 *     + avatar overwrite. Returns pending tool defs for main to walk later.
 *   - `agent.delete` — full teardown: workspace files → trash, remotes
 *     disconnected, security group unassigned, DB rows pruned, in-memory
 *     unregistered, 1p.json entry removed (last, triggers restart).
 *
 * `registerAgentToolsRpc(api)` also runs here — it owns the per-agent
 * tool-configuration RPCs (`agent.tools.*`) that sit alongside this surface.
 *
 * Awaits boot-state's `profilesReadyGate()` (armed and resolved by the
 * runtime's boot sequence, `src/gateway/player-one-boot.ts`) before responding to
 * `agents.profiles` so the hydration pass has finished seeding builtins +
 * config-only agents. A process whose boot never armed the gate (minimal or
 * test runtimes) answers immediately, as the old missing-gate read did.
 */
function registerAgentManagementRpcs(api: AgentManagementHost): void {
  // A harness agent's settings on its page (agents/agent-harness/rpc.ts).
  registerHarnessAgentRpcs(api);
  // Operator-only per-agent outsideRelayTargets settings (agents/outside-relay-targets.ts).
  registerOutsideRelayTargetsRpcs(api);
  // A chat started from a page (the Forge gallery, the flow editor) shows what
  // it was started for as a tab beside the chat, opened as the person's own
  // (private-repo/1p/plans/panels/ ruling 27). A refusal is logged and the chat goes on.
  const openStartingTab = async (
    sessionKey: string,
    tab: { kind: "forge" | "flow"; title: string; source: Record<string, unknown> },
  ): Promise<void> => {
    try {
      const service = getPanelsService();
      // Already there (the gallery's own tab activates the forge session when it
      // mounts): leave it, and leave the tab the person is looking at in front.
      const open = service.get(sessionKey).state.tabs;
      if (
        open.some(
          (t) =>
            t.kind === tab.kind && (tab.kind === "forge" || (t.source as { path?: string }).path === tab.source.path),
        )
      ) {
        return;
      }
      const result = await service.open({ sessionKey, ...tab, opener: { actor: "operator" } });
      if (!result.ok) {
        api.logger.warn(`panels: the ${tab.kind} tab for ${sessionKey} was not opened: ${result.message}`);
      }
    } catch (err) {
      api.logger.warn(`panels: the ${tab.kind} tab for ${sessionKey} failed: ${textFromUnknown(err)}`);
    }
  };

  api.registerGatewayMethod("agents.profiles", async ({ params, respond }: any) => {
    // Wait for startup profile hydration to complete before responding
    const profilesReady = profilesReadyGate();
    if (profilesReady) {
      await profilesReady;
    }
    const detail = readAgentsProfilesDetailFlag(params);
    const { getAllAgentProfiles, readCachedRegistrationConfig } = await import("./profiles.js");
    // Read and compose 1p.json + per-agent files once via the stat-validated
    // cache and pass it to getAllAgentProfiles so the handler does not parse
    // 1p.json or walk agent files twice per RPC call.
    const config = readCachedRegistrationConfig();
    let profiles = config ? getAllAgentProfiles(config) : [];

    // 1p.json is the registration authority: only registered agents are
    // listed. Its agent entries also carry the provision skills and the
    // per-agent tools config, which only the detail record ships -- the tools
    // config alone was three quarters of a 236 KB roster frame on a
    // 105-agent tenant, and nothing on the roster surfaces reads it.
    const provisionSkills = new Map<string, string[]>();
    const toolsConfig = new Map<string, AgentToolsConfig>();
    let globalToolsConfig: AgentToolsConfig = {};
    if (config) {
      const registeredAgentIds = new Set(registeredAgentIdsFromConfig(config));
      profiles = profiles.filter((profile) => registeredAgentIds.has(profile.agentId));

      if (detail) {
        if (config?.tools) {
          const gt = config.tools;
          globalToolsConfig = {
            profile: gt.profile,
            allow: gt.allow,
            alsoAllow: gt.alsoAllow,
            deny: gt.deny,
          };
        }
        const agents = config?.agents?.list;
        if (Array.isArray(agents)) {
          for (const a of agents) {
            if (!a.id) {
              continue;
            }
            if (Array.isArray(a.skills)) {
              provisionSkills.set(a.id, a.skills);
            }
            if (a.tools) {
              toolsConfig.set(a.id, {
                profile: a.tools.profile,
                allow: a.tools.allow,
                alsoAllow: a.tools.alsoAllow,
                deny: a.tools.deny,
              });
            }
          }
        }
      }
    } else {
      // The registration authority is unavailable, so fail closed. Profile
      // metadata must never become a fallback agent roster.
      profiles = [];
    }

    respond(
      true,
      buildAgentsProfilesResponse({
        profiles,
        detail,
        provisionSkills,
        toolsConfig,
        globalToolsConfig,
      }),
    );
  });

  api.registerGatewayMethod("agent.profile.update", async ({ params, client, respond }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may manage agents." });
      return;
    }
    const { agentId, preloadSkills, domain, role, capabilities, strengths, antiPatterns } = (params ?? {}) as {
      agentId?: string;
      preloadSkills?: string[];
      domain?: string;
      role?: string;
      capabilities?: string[];
      strengths?: string;
      antiPatterns?: string[];
    };
    if (!agentId) {
      respond(false, { error: "missing agentId" });
      return;
    }
    if (agentId === "engram") {
      respond(false, {
        error: "protected_system_agent",
        message: "Engram's system profile is fixed.",
      });
      return;
    }

    const { getAgentProfile } = await import("./profiles.js");
    const { clearAgentProfileCache } = await import("../agent-registry.js");
    // `persistAgentProfile` was the seam's name for `writeAgentProfile`.
    const { writeAgentProfile: persistAgentProfile } = await import("../agent-registry.js");
    const { persistPreloadSkills } = await import("./preload-skills.js");
    const existing = getAgentProfile(agentId);
    if (!existing) {
      respond(false, { error: "agent_not_found" });
      return;
    }

    // Build merged profile. Spread the existing profile FIRST so fields this
    // handler doesn't manage (model, emoji, voice, description, avatarAsset,
    // searchKeywords, ...) survive a profile edit -- the old hardcoded rebuild
    // silently stripped them from memory AND profile.json.
    const merged = {
      ...existing,
      agentId,
      name: existing.name ?? agentId,
      domain: domain ?? existing.domain ?? "general",
      role: (role ?? existing.role ?? "worker") as "worker" | "coordinator" | "orchestrator",
      capabilities: capabilities ?? existing.capabilities ?? [],
      strengths: strengths ?? existing.strengths ?? "",
      antiPatterns: antiPatterns ?? existing.antiPatterns ?? [],
      preloadSkills: preloadSkills ?? existing.preloadSkills ?? [],
    };

    // Persist profile.json -- WITHOUT `model`: boot (player-one-boot.ts) applies the
    // 1p.json model.primary override in-memory only ("runtime only,
    // not persisted"), so writing it here would leave a stale pin in
    // profile.json that outlives the config override being changed/removed.
    const { model: _runtimeOnlyModel, ...persistable } = merged;
    try {
      await persistAgentProfile(persistable);
      // profile.json is the registry; drop the cached copy so the next read
      // reflects this immediately.
      clearAgentProfileCache(agentId);
    } catch (err) {
      api.logger.warn(`agent.profile.update: failed to persist profile: ${textFromUnknown(err)}`);
    }

    // Also persist preloadSkills to plugin-state.json for backwards compat
    if (preloadSkills) {
      try {
        await persistPreloadSkills(agentId, preloadSkills);
      } catch (err) {
        api.logger.warn(`agent.profile.update: failed to persist preloadSkills: ${textFromUnknown(err)}`);
      }
    }

    respond(true, merged);
  });

  api.registerGatewayMethod("agent.avatar.upload", async ({ params, client, respond }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may manage agents." });
      return;
    }
    const { agentId, dataUrl } = (params ?? {}) as { agentId?: string; dataUrl?: string };
    if (!agentId || !dataUrl) {
      respond(false, { error: "missing agentId or dataUrl" });
      return;
    }
    if (agentId === "engram") {
      respond(false, {
        error: "protected_system_agent",
        message: "Engram's system avatar is fixed.",
      });
      return;
    }

    // The data URL and size checks every UI avatar upload shares.
    const decoded = decodeAvatarUploadDataUrl(dataUrl);
    if (!decoded.ok) {
      respond(false, { error: decoded.error });
      return;
    }
    // Decoded to a clean WebP first, so any format the crop dialog sends
    // reaches the card's re-encode as a raster; a picture the decoder cannot
    // read is refused, naming the formats that work.
    const image = await normaliseAvatarImage(decoded.bytes);
    if (!image.ok) {
      respond(false, { error: image.error, message: image.message });
      return;
    }

    // The agent must exist: a picture is never the start of a card for an id
    // nobody registered.
    let registered: boolean;
    try {
      const config = composeAgentsIntoConfig(JSON.parse(await fs.readFile(resolvePlayerOneConfigPath(), "utf-8"))) as {
        agents?: { list?: Array<{ id?: unknown } | null> };
      };
      registered = (config.agents?.list ?? []).some((entry) => entry?.id === agentId);
    } catch {
      respond(false, { error: "config_not_found" });
      return;
    }
    if (!registered) {
      respond(false, { error: "agent_not_found" });
      return;
    }

    // On the agent's contact card, re-encoded, as the operator's own choice
    // (`flowdown/runtime/agent-card-picture.ts`).
    const result = await setAgentCardPicture({
      agentId,
      bytes: image.webp,
      source: "operator",
      digest: agentPictureDigest(decoded.bytes),
    });
    if (!result.ok) {
      respond(false, { error: result.error, message: result.message });
      return;
    }
    emitAgentsUpdated({ action: "avatar_set", agentId });

    respond(true, { ok: true, agentId });
  });

  // Per-agent tool configuration: group + overrides + catalogue.
  registerAgentToolsRpc(api as any);

  // Lightweight RPC: list sandbox agent ids so the UI can mark them with
  // a lock overlay. Cheap (mtime-cached read of 1p.json).
  api.registerGatewayMethod("agent.sandbox.list", ({ respond }: any) => {
    try {
      const { listSandboxedAgents } = require("../sandbox/sandboxed-agents.js");
      respond(true, { sandboxed: listSandboxedAgents() });
    } catch (err) {
      respond(false, { error: "sandbox_list_failed", message: String(err) });
    }
  });

  api.registerGatewayMethod("agent.templates.list", async ({ respond }: any) => {
    // Uses the pre-built gallery index for bundled templates (single JSON
    // read) + a live scan for user templates. Avoids walking 74 pack dirs
    // and reading hundreds of SKILL.md files on every panel open.
    const { listSummaries } = await import("../template-registry.js");
    const summaries = await listSummaries();
    respond(true, { templates: summaries });
  });

  api.registerGatewayMethod("agent.templates.get", async ({ params, respond }: any) => {
    const { id } = (params ?? {}) as { id?: string };
    if (!id) {
      respond(false, { error: "missing id" });
      return;
    }
    const { getTemplate } = await import("../template-registry.js");
    const template = await getTemplate(id);
    if (!template) {
      respond(false, { error: "not_found" });
      return;
    }
    respond(true, template);
  });

  api.registerGatewayMethod("agent.createFromTemplate", async ({ params, respond }: any) => {
    const {
      templateId,
      agentId,
      name,
      description,
      domain: domainOverride,
      body: bodyOverride,
      projectIds,
      harness,
    } = (params ?? {}) as {
      templateId?: string;
      agentId?: string;
      name?: string;
      description?: string;
      domain?: string;
      body?: string;
      projectIds?: string[];
      /** A harness agent's harness block (`agents/agent-harness/creation.ts`), checked by agent_create. */
      harness?: unknown;
    };
    if (!agentId) {
      respond(false, { error: "missing agentId" });
      return;
    }
    if (!name) {
      respond(false, { error: "missing name" });
      return;
    }

    // Build an AgentSpec from the template, then route through the SAME
    // orchestrator the Forge uses -- so a template-created agent is FULLY
    // layered (pack skills installed + force-loaded, prompt-config, tags,
    // avatar, KNOWLEDGE), not the old ROLE-only half-build. The template
    // carries its pack's skills (forceLoaded/hinted) and category;
    // `sourceTemplateId` drives pack-dir resolution + category tagging.
    const spec: AgentSpec = {
      id: agentId,
      name,
      title: name, // the template path has no separate title
      domain: domainOverride ?? "general",
      description: description ?? undefined,
      roleBody: bodyOverride ?? undefined,
      sourceTemplateId: templateId || undefined,
      ...(harness !== undefined && harness !== null ? { harness } : {}),
    };
    if (templateId) {
      const { getTemplate } = await import("../template-registry.js");
      const template = await getTemplate(templateId);
      if (!template) {
        respond(false, { error: "template_not_found" });
        return;
      }
      if (!domainOverride) {
        spec.domain = template.domain;
      }
      if (!spec.description) {
        spec.description = template.strengths;
      }
      if (!spec.roleBody) {
        spec.roleBody = template.body;
      }
      if (template.skills) {
        spec.skills = { forceLoaded: template.skills.forceLoaded, hinted: template.skills.hinted };
      }
    }

    try {
      const outcome = await api.createAgentFromSpec(spec, {
        logger: api.logger,
        preferredId: agentId,
        emitAction: "create_from_template",
        projectIds,
        // The page's own call: the operator makes the agent.
        creator: { kind: "operator" },
      });
      if (!outcome.ok) {
        // `create_failed` relays the raw agent_create payload verbatim, so the
        // UI modal's reserved_id / "already exists" branches still work.
        if (outcome.error === "create_failed") {
          respond(false, outcome.detail);
          return;
        }
        respond(false, { error: outcome.error, message: outcome.message });
        return;
      }
      respond(true, {
        created: true,
        agentId: outcome.agentId,
        workspace: outcome.workspaceDir,
        knowledgeWritten: outcome.applied.knowledgeWritten,
        skillsForceLoaded: outcome.applied.forceLoaded,
        examplePromptsWritten: outcome.applied.examplePromptsWritten,
        ...(outcome.applied.welcomeMeeting ? { welcomeUrl: `/chat/agent/${outcome.agentId}/aa/welcome` } : {}),
      });
    } catch (err: any) {
      respond(false, { error: "create_failed", message: err?.message ?? String(err) });
    }
  });

  // --- Forge: session activation (skill pre-load) --------------------
  // Called by the UI when the Forge gallery opens. Marks the sessionKey
  // so `before_prompt_build` injects `create-agent` + `forge` skills.
  //
  // Guard: only persist kind=forge on a PRISTINE session (zero messages
  // in session_index). Without this guard, navigating to an existing
  // onboarding chat with `?forge=gallery` in the URL -- or any other path
  // that calls activate against a session with conversation history --
  // permanently rebadges the session as forge, so every later sidebar
  // click opens the forge pane instead of the chat. The in-memory
  // `forgeActiveSessions` flag still engages for this turn so current
  // prompt-build gets the forge skills, but we don't scribble over the
  // durable kind.
  api.registerGatewayMethod("forge.session.activate", async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may activate forge mode on a session.",
      });
      return;
    }
    const sessionKey = params?.sessionKey as string | undefined;
    if (!sessionKey) {
      respond(false, { error: "missing sessionKey" });
      return;
    }
    forgeActiveSessions.set(sessionKey, Date.now());

    // Title a pristine forge session "New Agent" for the sidebar, and show the
    // gallery as a tab beside the chat (private-repo/1p/plans/panels/ ruling 27): the row is
    // made here, before the first message, so the tab has somewhere to live and
    // a reload restores it like any other. A chat with messages keeps whatever
    // tabs the person left, so a closed gallery stays closed.
    const existing = sessionIndexGet(sessionKey);
    const pristine = !existing || existing.messageCount === 0;
    if (pristine && !existing?.title) {
      await seedAuthoritativeSessionTitle({ sessionKey, title: "New Agent" });
    }
    if (pristine) {
      sessionIndexEnsureRow(sessionKey);
      await openStartingTab(sessionKey, { kind: "forge", title: "Agent templates", source: {} });
    }

    // Failsafe: clean entries older than 1 hour
    const cutoff = Date.now() - 3600_000;
    for (const [k, ts] of forgeActiveSessions) {
      if (ts < cutoff) {
        forgeActiveSessions.delete(k);
      }
    }
    respond(true, { ok: true });
  });
  api.registerGatewayMethod("forge.session.deactivate", ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may deactivate forge mode on a session.",
      });
      return;
    }
    const sessionKey = params?.sessionKey as string | undefined;
    if (sessionKey) {
      forgeActiveSessions.delete(sessionKey);
    }
    respond(true, { ok: true });
  });

  // --- Flow editor: session activation ---------------------------------
  // Called by the UI when the operator clicks "Edit flow" on the Flows page.
  // Marks the session so `before_prompt_build` injects the flowdown skill
  // and a directive with the flow file path.
  api.registerGatewayMethod("flowEditor.session.activate", async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may activate flow editor mode on a session.",
      });
      return;
    }
    const sessionKey = params?.sessionKey as string | undefined;
    if (!sessionKey) {
      respond(false, { error: "missing sessionKey" });
      return;
    }
    const workspaceId = params?.workspaceId as string | undefined;
    const flowPath = params?.flowPath as string | undefined;
    const flowName = params?.flowName as string | undefined;
    if (!workspaceId || !flowPath) {
      respond(false, { error: "missing workspaceId or flowPath" });
      return;
    }

    flowEditorSessions.set(sessionKey, {
      workspaceId,
      flowPath,
      flowName: flowName || flowPath.split("/").slice(-2, -1)[0] || "flow",
      ts: Date.now(),
    });

    const existing = sessionIndexGet(sessionKey);
    const pristine = !existing || existing.messageCount === 0;
    if (pristine) {
      sessionIndexSetKind(sessionKey, "flow-editor");
      if (!existing?.title) {
        await seedAuthoritativeSessionTitle({
          sessionKey,
          title: `Edit: ${flowName || "flow"}`,
        });
      }
      emitSessionIndexUpdated(sessionKey, {
        action: "kind",
        kind: "flow-editor",
        agentId: parseAgentIdFromKey(sessionKey) ?? "main",
      });
      // The flow being edited, as a tab beside the chat (private-repo/1p/plans/panels/ ruling 27).
      await openStartingTab(sessionKey, {
        kind: "flow",
        title: flowName || flowPath.split("/").slice(-2, -1)[0] || "Flow",
        source: { workspaceId, path: flowPath },
      });
    }

    const cutoff = Date.now() - 3600_000;
    for (const [k, v] of flowEditorSessions) {
      if (v.ts < cutoff) {
        flowEditorSessions.delete(k);
      }
    }
    respond(true, { ok: true, kindApplied: pristine });
  });

  // --- Forge: commit an AgentDraft (Phase G of the Forge redesign) ---
  // Wraps `agent_create` with the full draft shape coming from the
  // chat+card UI: id, title, name, domain, description, roleBody,
  // sandbox flag, owner, channel, skills.forceLoaded, knowledge files,
  // pending tool definitions, avatar data URL. The RPC replays the
  // tool's execute() path and then layers on per-draft follow-ups:
  //   - Overwrite ROLE.md with the draft body
  //   - Write KNOWLEDGE/ files to the new agent's workspace
  //   - Persist skills.forceLoaded via prompt-config.json (bypasses
  //     the role-based default lookup so packs actually stick)
  //   - Upload the avatar data URL via agent.avatar.upload if set
  // Pending tool definitions from packs are NOT auto-installed -- they
  // come back in the response so main can walk `tool-author` with the
  // operator before wiring them up.
  api.registerGatewayMethod("agent.forge.commit", async ({ params, client, respond }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may manage agents." });
      return;
    }
    // The single creation spec (promoted from the old inline draft type) --
    // shared with applyPackToAgent and, later, createAgentFromSpec. The
    // server-side `sourceTemplateId` is still what drives pack-dir + tag
    // resolution today; `source` is additive and not yet load-bearing.
    const draft = (params?.draft ?? {}) as AgentSpec;

    // Forge-draft completeness gate -- this entry point's policy (the
    // orchestrator does no field validation). Sandboxed agents don't require
    // roleBody: their operating contract is the sandbox-agent-core kernel
    // skill, not ROLE.md.
    const fTitle = (draft.title ?? "").trim();
    const fDescription = (draft.description ?? "").trim();
    const fRoleBody = (draft.roleBody ?? "").trim();
    const missing: string[] = [];
    if (!fTitle) {
      missing.push("title");
    }
    if (!fDescription) {
      missing.push("description");
    }
    if (!draft.sandbox && !fRoleBody) {
      missing.push("roleBody");
    }
    if (missing.length > 0) {
      api.logger.warn(
        `[forge.commit] missing fields: ${missing.join(", ")} for draft id=${(draft.id ?? "").trim()} title="${fTitle}" sandbox=${!!draft.sandbox}`,
      );
      respond(false, {
        error: "missing_fields",
        message: `Required fields missing: ${missing.join(", ")}`,
      });
      return;
    }

    // Delegate the build to the shared orchestrator, then map its structured
    // outcome to this RPC's response. All the real work (id derivation, base
    // mint, pack resolve, layering, UI nudge) lives in createAgentFromSpec so
    // the conversational `agent_forge` tool and live synthesis run the same path.
    try {
      const projectIds = Array.isArray(params?.projectIds)
        ? params.projectIds.filter((value: unknown): value is string => typeof value === "string")
        : undefined;
      const outcome = await api.createAgentFromSpec(draft, {
        logger: api.logger,
        emitAction: "forge_commit",
        projectIds,
      });
      if (!outcome.ok) {
        // Log the full rejection body server-side BEFORE responding: a failed
        // forge otherwise leaves no trace in the runtime logs (the payload
        // goes only to the UI) and cannot be diagnosed from the
        // server (#88).
        api.logger.warn(
          `[forge.commit] rejected: error=${outcome.error}` +
            ` draft id=${(draft.id ?? "").trim()} title="${fTitle}" sandbox=${!!draft.sandbox}` +
            (outcome.message ? ` message=${outcome.message}` : "") +
            (outcome.detail !== undefined ? ` detail=${JSON.stringify(outcome.detail)}` : ""),
        );
        // `create_failed` relays the raw agent_create error payload verbatim
        // (preserves the prior `respond(false, parsed)` behaviour); the rest
        // are simple { error, message } shapes.
        if (outcome.error === "create_failed") {
          respond(false, outcome.detail);
          return;
        }
        respond(false, { error: outcome.error, message: outcome.message });
        return;
      }

      const pendingTools = Array.isArray(draft.tools) ? draft.tools : [];
      // First-meeting link when the pack shipped welcome-pek.md (4-segment
      // session path so the UI router treats it as a session key, like
      // ONBOARDING_SESSION_PATH). The Forge UI surfaces it as "meet your new
      // agent" after a successful commit.
      const welcomeUrl = outcome.applied.welcomeMeeting ? `/chat/agent/${outcome.agentId}/aa/welcome` : undefined;
      respond(true, {
        agentId: outcome.agentId,
        created: true,
        workspace: outcome.workspaceDir,
        knowledgeWritten: outcome.applied.knowledgeWritten,
        skillsForceLoaded: outcome.applied.forceLoaded,
        examplePromptsWritten: outcome.applied.examplePromptsWritten,
        ...(welcomeUrl ? { welcomeUrl } : {}),
        pendingTools,
        sandbox: !!draft.sandbox,
        message: `Agent '${outcome.agentId}' forged${draft.sandbox ? " (sandboxed)" : ""}.${welcomeUrl ? " First meeting ready." : ""} ${pendingTools.length > 0 ? `${pendingTools.length} tool definition(s) pending review -- main should walk tool-author before installing.` : "Ready to open."}`,
      });
    } catch (err: any) {
      api.logger.warn(
        `[forge.commit] failed: draft id=${(draft.id ?? "").trim()} title="${fTitle}"` +
          ` sandbox=${!!draft.sandbox}: ${err?.stack ?? err?.message ?? String(err)}`,
      );
      respond(false, { error: "forge_commit_failed", message: err?.message ?? String(err) });
    }
  });

  // --- Agent deletion ---

  api.registerGatewayMethod("agent.delete", async ({ params, client, respond }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may manage agents." });
      return;
    }
    const { agentId, moveFilesToDefault } = (params ?? {}) as {
      agentId?: string;
      moveFilesToDefault?: boolean;
    };
    if (!agentId) {
      respond(false, { error: "missing agentId" });
      return;
    }
    const systemRefusal = systemAgentRefusal(agentId, "delete");
    if (systemRefusal) {
      respond(false, systemRefusal);
      return;
    }

    // Prevent deleting the default/main agent
    const configPath = resolvePlayerOneConfigPath();
    let config: any;
    try {
      config = composeAgentsIntoConfig(JSON.parse(await fs.readFile(configPath, "utf-8")));
    } catch {
      respond(false, { error: "config_not_found" });
      return;
    }
    const agentEntry = (config?.agents?.list ?? []).find((a: any) => a.id === agentId);
    if (!agentEntry) {
      respond(false, { error: "agent_not_found" });
      return;
    }
    const defaultAgentId = config?.agents?.default;
    if (agentId === defaultAgentId || agentId === "main") {
      respond(false, {
        error: "cannot_delete_default",
        message: "Cannot delete the default agent.",
      });
      return;
    }

    // The full teardown lives in the shared core (the runtime's
    // agents/registry/delete.ts, via player-one-agent-lifecycle) —
    // one implementation for this RPC (trashes data, the UI contract) and the
    // confirm-locked agent_delete tool (keeps data). The core also writes the
    // deletion tombstone that stops the upsert-only agent-files mirror from
    // resurrecting the registration off a stale composed config.
    const { teardownAgentRegistration } = await import("./delete.js");
    const report = await teardownAgentRegistration({
      agentId,
      agentEntry,
      trashData: true,
      moveFilesToDefault: !!moveFilesToDefault,
      logger: api.logger,
    });
    if (!report.registrationRemoved) {
      const prune = report.steps.find((s) => s.step === "registration_prune");
      respond(false, {
        error: "registration_prune_failed",
        steps: report.steps,
        message: prune?.note,
      });
      return;
    }
    respond(true, {
      deleted: true,
      agentId,
      steps: report.steps,
      ...(report.softConfigWarning ? { warning: report.softConfigWarning } : {}),
    });
  });
}

/**
 * Core handlers since plugin-migration chunk 23 (cutover batch 1): the twelve
 * management names, and the three `agent.tools.*` names the registrar has
 * always installed alongside them, in one map. `overrides` exists for the
 * contract test alone; production takes the defaults.
 */
export function buildAgentManagementHandlers(
  overrides: Partial<Omit<AgentManagementHost, "registerGatewayMethod">> = {},
): GatewayRequestHandlers {
  const handlers: Record<string, (ctx: any) => unknown> = {};
  registerAgentManagementRpcs({
    registerGatewayMethod: (name, handler) => {
      handlers[name] = handler;
    },
    logger: overrides.logger ?? createSubsystemLogger("agent-management"),
    createAgentFromSpec:
      overrides.createAgentFromSpec ??
      ((spec, ctx) =>
        createAgentFromSpec(spec, {
          ...ctx,
          refreshSkillIndex: (log) => refreshSkillIndex(log, [resolvePlayerOneBundledContentDir("")]),
        })),
  });
  return handlers as GatewayRequestHandlers;
}

export const agentManagementHandlers = buildAgentManagementHandlers();
