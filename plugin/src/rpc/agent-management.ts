import { composeAgentsIntoConfig } from "../config-write.js";
import * as fs from "fs/promises";
import { writeConfigAtomic } from "../config-atomic-write.js";
import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { getConfigPath, getWorkspacesDir, statePath } from "../openclaw-paths.js";

import { registerAgentToolsRpc } from "../tools/agent-tools-rpc.js";
import { emitSessionIndexUpdated } from "../events/publishers.js";
import {
  sessionIndexGet,
  sessionIndexSetKind,
  sessionIndexSetTitle,
} from "../session-index.js";
import { parseAgentIdFromKey } from "../tools/debug-utils.js";
import {
  forgeActiveSessions,
  forgeSessionStates,
  type ForgeSessionState,
} from "../forge-directive.js";
import { flowEditorSessions } from "../flow-editor-directive.js";
import { createAgentFromSpec } from "../forge/create-agent-from-spec.js";
import type { AgentSpec } from "../forge/agent-spec.js";

/**
 * Register every gateway method for agent lifecycle management:
 *   - `agents.profiles` — listing with provision skills + tools-config merge
 *   - `agent.profile.update` — partial update + persist to disk + plugin-state
 *   - `agent.avatar.upload` — base64 → workspace/avatar.webp + identity link
 *   - `agent.sandbox.list` — cheap sandbox-agent id list for UI overlays
 *   - `agent.templates.list / .get` — gallery + per-template detail
 *   - `agent.createFromTemplate` — wraps agent_create with template body
 *   - `forge.session.activate / .state / .deactivate` — Forge UI session state
 *   - `flowEditor.session.activate` — pre-load flowdown skill for editor
 *   - `agent.forge.commit` — the big one (~400 lines): commit an AgentDraft,
 *     creating workspace + ROLE.md + KNOWLEDGE + skills + tags + skill install
 *     + avatar overwrite. Returns pending tool defs for main to walk later.
 *   - `agent.delete` — full teardown: workspace files → trash, remotes
 *     disconnected, security group unassigned, DB rows pruned, in-memory
 *     unregistered, openclaw.json entry removed (last, triggers restart).
 *
 * `registerAgentToolsRpc(api)` also runs here — it owns the per-agent
 * tool-configuration RPCs (`agent.tools.*`) that sit alongside this surface.
 *
 * Reads `globalThis.__aaStartupGate.profilesReady` (set by the startup gate
 * in `index.ts`) before responding to `agents.profiles` so the hydration
 * IIFE has finished seeding builtins + config-only agents.
 */
export function registerAgentManagementRpcs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("agents.profiles", async ({ respond }: any) => {
    // Wait for startup profile hydration to complete before responding
    const gate = (globalThis as any).__aaStartupGate as { profilesReady?: Promise<void> } | undefined;
    if (gate?.profilesReady) await gate.profilesReady;
    const { getAllAgentProfiles } = await import("../agent-registry.js");
    const profiles = getAllAgentProfiles();

    // Read provision skills and tools config from openclaw.json
    let provisionMap = new Map<string, string[]>();
    let toolsConfigMap = new Map<string, { profile?: string; allow?: string[]; alsoAllow?: string[]; deny?: string[] }>();
    let globalToolsConfig: { profile?: string; allow?: string[]; alsoAllow?: string[]; deny?: string[] } = {};
    try {
      const configPath = getConfigPath();
      const raw = await fs.readFile(configPath, "utf-8");
      const config = composeAgentsIntoConfig(JSON.parse(raw));

      // Global tools config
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
          if (!a.id) continue;
          if (Array.isArray(a.skills)) {
            provisionMap.set(a.id, a.skills);
          }
          if (a.tools) {
            toolsConfigMap.set(a.id, {
              profile: a.tools.profile,
              allow: a.tools.allow,
              alsoAllow: a.tools.alsoAllow,
              deny: a.tools.deny,
            });
          }
        }
      }
    } catch {
      // Config unavailable -- continue without enrichment
    }

    // Merge provision skills and tools config into profiles
    const enriched = profiles.map((p) => ({
      ...p,
      provisionSkills: provisionMap.get(p.agentId) ?? [],
      toolsConfig: toolsConfigMap.get(p.agentId) ?? null,
    }));

    respond(true, { profiles: enriched, globalToolsConfig });
  });

  api.registerGatewayMethod("agent.profile.update", async ({ params, respond }: any) => {
    const { agentId, preloadSkills, domain, role, capabilities, strengths, antiPatterns } = (params ?? {}) as {
      agentId?: string;
      preloadSkills?: string[];
      domain?: string;
      role?: string;
      capabilities?: string[];
      strengths?: string;
      antiPatterns?: string[];
    };
    if (!agentId) { respond(false, { error: "missing agentId" }); return; }

    const { getAgentProfile, registerAgent: regAgent } = await import("../agent-registry.js");
    const { persistAgentProfile, persistPreloadSkills } = await import("../tools/debug-utils.js");
    const existing = getAgentProfile(agentId);

    // Build merged profile
    const merged = {
      agentId,
      name: existing?.name ?? agentId,
      domain: domain ?? existing?.domain ?? "general",
      role: (role ?? existing?.role ?? "worker") as "worker" | "coordinator" | "orchestrator",
      capabilities: capabilities ?? existing?.capabilities ?? [],
      strengths: strengths ?? existing?.strengths ?? "",
      antiPatterns: antiPatterns ?? existing?.antiPatterns ?? [],
      preloadSkills: preloadSkills ?? existing?.preloadSkills ?? [],
    };

    // Update in-memory registry
    regAgent(merged);

    // Persist profile.json
    try {
      await persistAgentProfile(merged);
    } catch (err) {
      api.logger.warn(`agent.profile.update: failed to persist profile: ${err}`);
    }

    // Also persist preloadSkills to plugin-state.json for backwards compat
    if (preloadSkills) {
      try {
        await persistPreloadSkills(agentId, preloadSkills);
      } catch (err) {
        api.logger.warn(`agent.profile.update: failed to persist preloadSkills: ${err}`);
      }
    }

    respond(true, merged);
  });

  api.registerGatewayMethod("agent.avatar.upload", async ({ params, respond }: any) => {
    const { agentId, dataUrl } = (params ?? {}) as { agentId?: string; dataUrl?: string };
    if (!agentId || !dataUrl) { respond(false, { error: "missing agentId or dataUrl" }); return; }

    // Validate data URL format
    const match = /^data:image\/\w+;base64,(.+)$/.exec(dataUrl);
    if (!match) { respond(false, { error: "invalid dataUrl format" }); return; }

    const buffer = Buffer.from(match[1], "base64");
    if (buffer.length > 2 * 1024 * 1024) { respond(false, { error: "avatar too large (max 2 MB)" }); return; }

    // Resolve the agent's workspace directory from openclaw.json
    const configPath = getConfigPath();
    let config: any;
    try {
      config = composeAgentsIntoConfig(JSON.parse(await fs.readFile(configPath, "utf-8")));
    } catch {
      respond(false, { error: "config_not_found" }); return;
    }

    const agentEntry = (config?.agents?.list ?? []).find((a: any) => a.id === agentId);
    if (!agentEntry) { respond(false, { error: "agent_not_found" }); return; }

    const workspace = agentEntry.workspace ?? nodePath.join(getWorkspacesDir(), agentId);
    const avatarPath = nodePath.join(workspace, "avatar.webp");

    try {
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(avatarPath, buffer);
    } catch (err: any) {
      respond(false, { error: "write_failed", message: err.message }); return;
    }

    // Update identity.avatar in config if not already set
    if (!agentEntry.identity) agentEntry.identity = {};
    agentEntry.identity.avatar = "avatar.webp";
    try {
      await writeConfigAtomic(configPath, config);
    } catch {
      // Non-fatal -- file was written
    }

    respond(true, { ok: true, agentId });
  });

  // Per-agent tool configuration: group + overrides + catalogue.
  registerAgentToolsRpc(api as any);

  // Lightweight RPC: list sandbox agent ids so the UI can mark them with
  // a lock overlay. Cheap (mtime-cached read of openclaw.json).
  api.registerGatewayMethod("agent.sandbox.list", ({ respond }: any) => {
    try {
      const { listSandboxedAgents } = require("../agent-sandbox.js");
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
    if (!id) { respond(false, { error: "missing id" }); return; }
    const { getTemplate } = await import("../template-registry.js");
    const template = await getTemplate(id);
    if (!template) { respond(false, { error: "not_found" }); return; }
    respond(true, template);
  });

  api.registerGatewayMethod("agent.createFromTemplate", async ({ params, respond }: any) => {
    const { templateId, agentId, name, description, domain: domainOverride, body: bodyOverride } = (params ?? {}) as {
      templateId?: string;
      agentId?: string;
      name?: string;
      description?: string;
      domain?: string;
      body?: string;
    };
    if (!agentId) { respond(false, { error: "missing agentId" }); return; }
    if (!name) { respond(false, { error: "missing name" }); return; }

    // Build an AgentSpec from the template, then route through the SAME
    // orchestrator the Forge uses -- so a template-created agent is FULLY
    // layered (pack skills installed + force-loaded, prompt-config, tags,
    // avatar, KNOWLEDGE), not the old ROLE-only half-build. The template
    // carries its pack's skills (forceLoaded/hinted) and category;
    // `sourceTemplateId` drives pack-dir resolution + category tagging.
    const spec: AgentSpec = {
      id: agentId,
      name,
      title: name,                       // the template path has no separate title
      domain: domainOverride ?? "general",
      description: description ?? undefined,
      roleBody: bodyOverride ?? undefined,
      sourceTemplateId: templateId || undefined,
    };
    if (templateId) {
      const { getTemplate } = await import("../template-registry.js");
      const template = await getTemplate(templateId);
      if (!template) { respond(false, { error: "template_not_found" }); return; }
      if (!domainOverride) spec.domain = template.domain;
      if (!spec.description) spec.description = template.strengths;
      if (!spec.roleBody) spec.roleBody = template.body;
      if (template.skills) {
        spec.skills = { forceLoaded: template.skills.forceLoaded, hinted: template.skills.hinted };
      }
    }

    try {
      const outcome = await createAgentFromSpec(spec, {
        logger: api.logger,
        preferredId: agentId,
        emitAction: "create_from_template",
      });
      if (!outcome.ok) {
        // `create_failed` relays the raw agent_create payload verbatim, so the
        // UI modal's reserved_id / "already exists" branches still work.
        if (outcome.error === "create_failed") { respond(false, outcome.detail); return; }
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
  api.registerGatewayMethod("forge.session.activate", ({ params, respond }: any) => {
    const sessionKey = params?.sessionKey as string | undefined;
    if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
    forgeActiveSessions.set(sessionKey, Date.now());

    const existing = sessionIndexGet(sessionKey);
    const pristine = !existing || existing.messageCount === 0;
    if (pristine) {
      sessionIndexSetKind(sessionKey, "forge");
      if (!existing?.title) {
        sessionIndexSetTitle(sessionKey, "New Agent");
      }
      emitSessionIndexUpdated(sessionKey, {
        action: "kind",
        kind: "forge",
        agentId: parseAgentIdFromKey(sessionKey) ?? "main",
      });
    } else {
      api.logger.info(`[forge] activate skipped durable kind-mark for ${sessionKey} (${existing.messageCount} msgs, kind=${existing.kind ?? "null"})`);
    }

    // Failsafe: clean entries older than 1 hour
    const cutoff = Date.now() - 3600_000;
    for (const [k, ts] of forgeActiveSessions) {
      if (ts < cutoff) forgeActiveSessions.delete(k);
    }
    respond(true, { ok: true, kindApplied: pristine });
  });
  // UI publishes live Forge pane state here whenever anything the LLM
  // needs to see changes. The `before_prompt_build` hook reads this
  // into the system-prompt forge directive, because custom-prompt mode
  // discards the client's extraSystemPrompt.
  api.registerGatewayMethod("forge.session.state", ({ params, respond }: any) => {
    const sessionKey = params?.sessionKey as string | undefined;
    if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
    const state: ForgeSessionState = {
      mode: (params?.mode as ForgeSessionState["mode"]) ?? null,
      selectedTemplate: params?.selectedTemplate ?? null,
      filter: params?.filter ?? null,
      draft: params?.draft ?? null,
      ts: Date.now(),
    };
    forgeSessionStates.set(sessionKey, state);
    // Prune old entries (> 1 hour).
    const cutoff = Date.now() - 3600_000;
    for (const [k, v] of forgeSessionStates) {
      if (v.ts < cutoff) forgeSessionStates.delete(k);
    }
    respond(true, { ok: true });
  });

  api.registerGatewayMethod("forge.session.deactivate", ({ params, respond }: any) => {
    const sessionKey = params?.sessionKey as string | undefined;
    if (sessionKey) {
      forgeActiveSessions.delete(sessionKey);
      sessionIndexSetKind(sessionKey, null);
      emitSessionIndexUpdated(sessionKey, {
        action: "kind",
        kind: null,
        agentId: parseAgentIdFromKey(sessionKey) ?? "main",
      });
    }
    respond(true, { ok: true });
  });

  // --- Flow editor: session activation ---------------------------------
  // Called by the UI when the operator clicks "Edit flow" on the Flows page.
  // Marks the session so `before_prompt_build` injects the flowdown skill
  // and a directive with the flow file path.
  api.registerGatewayMethod("flowEditor.session.activate", ({ params, respond }: any) => {
    const sessionKey = params?.sessionKey as string | undefined;
    if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
    const workspaceId = params?.workspaceId as string | undefined;
    const flowPath = params?.flowPath as string | undefined;
    const flowName = params?.flowName as string | undefined;
    if (!workspaceId || !flowPath) { respond(false, { error: "missing workspaceId or flowPath" }); return; }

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
        sessionIndexSetTitle(sessionKey, `Edit: ${flowName || "flow"}`);
      }
      emitSessionIndexUpdated(sessionKey, {
        action: "kind",
        kind: "flow-editor",
        agentId: parseAgentIdFromKey(sessionKey) ?? "main",
      });
    }

    const cutoff = Date.now() - 3600_000;
    for (const [k, v] of flowEditorSessions) {
      if (v.ts < cutoff) flowEditorSessions.delete(k);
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
  api.registerGatewayMethod("agent.forge.commit", async ({ params, respond }: any) => {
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
    if (!fTitle) missing.push("title");
    if (!fDescription) missing.push("description");
    if (!draft.sandbox && !fRoleBody) missing.push("roleBody");
    if (missing.length > 0) {
      api.logger.warn(`[forge.commit] missing fields: ${missing.join(", ")} for draft id=${(draft.id ?? "").trim()} title="${fTitle}" sandbox=${!!draft.sandbox}`);
      respond(false, { error: "missing_fields", message: `Required fields missing: ${missing.join(", ")}` });
      return;
    }

    // Delegate the build to the shared orchestrator, then map its structured
    // outcome to this RPC's response. All the real work (id derivation, base
    // mint, pack resolve, layering, UI nudge) lives in createAgentFromSpec so
    // the conversational `agent_forge` tool and live synthesis run the same path.
    try {
      const outcome = await createAgentFromSpec(draft, { logger: api.logger, emitAction: "forge_commit" });
      if (!outcome.ok) {
        // `create_failed` relays the raw agent_create error payload verbatim
        // (preserves the prior `respond(false, parsed)` behaviour); the rest
        // are simple { error, message } shapes.
        if (outcome.error === "create_failed") { respond(false, outcome.detail); return; }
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
      respond(false, { error: "forge_commit_failed", message: err?.message ?? String(err) });
    }
  });

  // --- Agent deletion ---

  api.registerGatewayMethod("agent.delete", async ({ params, respond }: any) => {
    const { agentId, moveFilesToDefault } = (params ?? {}) as {
      agentId?: string;
      moveFilesToDefault?: boolean;
    };
    if (!agentId) { respond(false, { error: "missing agentId" }); return; }

    // Prevent deleting the default/main agent
    const configPath = getConfigPath();
    let config: any;
    try {
      config = composeAgentsIntoConfig(JSON.parse(await fs.readFile(configPath, "utf-8")));
    } catch {
      respond(false, { error: "config_not_found" }); return;
    }
    const agentEntry = (config?.agents?.list ?? []).find((a: any) => a.id === agentId);
    if (!agentEntry) { respond(false, { error: "agent_not_found" }); return; }
    const defaultAgentId = config?.agents?.default;
    if (agentId === defaultAgentId || agentId === "main") {
      respond(false, { error: "cannot_delete_default", message: "Cannot delete the default agent." }); return;
    }

    const agentWorkspace = agentEntry.workspace ?? nodePath.join(getWorkspacesDir(), agentId);
    const { getDb } = await import("../db.js");
    const db = getDb();

    // 1) Optionally move workspace files to default workspace
    if (moveFilesToDefault) {
      try {
        const defaultWsRow = db.prepare("SELECT localPath FROM workspaces WHERE isDefault = 1").get() as { localPath: string } | undefined;
        const defaultPath = defaultWsRow?.localPath;
        if (defaultPath && agentWorkspace) {
          const destDir = nodePath.join(defaultPath, `_archived-${agentId}`);
          await fs.mkdir(destDir, { recursive: true });
          const entries = await fs.readdir(agentWorkspace, { withFileTypes: true });
          for (const entry of entries) {
            const src = nodePath.join(agentWorkspace, entry.name);
            const dst = nodePath.join(destDir, entry.name);
            try {
              await fs.cp(src, dst, { recursive: true });
            } catch {
              // Best-effort copy
            }
          }
        }
      } catch (err) {
        api.logger.warn(`agent.delete: failed to move files to default workspace: ${err}`);
      }
    }

    // 2) Detach Fold project if attached
    try {
      const wsRows = db.prepare("SELECT id, foldProjectId FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string; foldProjectId: string | null }>;
      const { isFoldConfigured } = await import("../tools/fold-client.js");
      if (isFoldConfigured()) {
        const { foldDetach: detachFold } = await import("../tools/fold-manager.js");
        for (const ws of wsRows) {
          if (ws.foldProjectId) {
            try { await detachFold(ws.id); } catch { /* non-critical */ }
          }
        }
      }
    } catch {
      // Fold not available -- continue
    }

    // 3) Disconnect workspace remotes (Google Drive etc.)
    try {
      const { workspaceRemotesDisconnect: disconnectRemote } = await import("../tools/workspace-sync.js");
      // Remotes are job-scoped; agent workspaces may have remotes via mount points
      const wsRows = db.prepare("SELECT id FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string }>;
      for (const ws of wsRows) {
        const mountRows = db.prepare("SELECT remoteId FROM workspace_mount_points WHERE workspaceId = ?").all(ws.id) as Array<{ remoteId: string }>;
        for (const mount of mountRows) {
          try {
            await disconnectRemote({ remoteId: mount.remoteId, removeConfig: true });
          } catch { /* best effort */ }
        }
      }
    } catch {
      // Sync not available -- continue
    }

    // 4) Unassign from security group + remove credentials symlink
    try {
      const { unassignAgentFromGroup, unlinkCredentials } = await import("../security-groups.js");
      unassignAgentFromGroup(agentId);
      await unlinkCredentials(agentWorkspace);
    } catch {
      // Non-critical
    }

    // 5) Clean up plugin DB records (workspaces, mount points, applied updates)
    try {
      const wsRows = db.prepare("SELECT id FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string }>;
      for (const ws of wsRows) {
        db.prepare("DELETE FROM workspace_mount_points WHERE workspaceId = ?").run(ws.id);
      }
      db.prepare("DELETE FROM workspaces WHERE agentId = ?").run(agentId);
      db.prepare("DELETE FROM applied_updates WHERE agentId = ?").run(agentId);
      db.prepare("DELETE FROM agent_tags WHERE agentId = ?").run(agentId);
    } catch (err) {
      api.logger.warn(`agent.delete: DB cleanup error: ${err}`);
    }

    // 6) Unregister from in-memory agent registry + delete persisted profile
    try {
      const { unregisterAgent } = await import("../agent-registry.js");
      unregisterAgent(agentId);
    } catch { /* non-critical */ }
    try {
      const agentDir = statePath("agents", agentId);
      const profilePath = nodePath.join(agentDir, "profile.json");
      await fs.unlink(profilePath).catch(() => {});
    } catch { /* non-critical */ }

    // 7) Remove from plugin-state.json (preloadSkills)
    try {
      const pluginStatePath = statePath("extensions", "team-orchestration", "plugin-state.json");
      const raw = await fs.readFile(pluginStatePath, "utf-8");
      const state = JSON.parse(raw);
      if (state.preloadSkills?.[agentId]) {
        delete state.preloadSkills[agentId];
        await fs.writeFile(pluginStatePath, JSON.stringify(state, null, 2) + "\n", "utf-8");
      }
    } catch { /* non-critical */ }

    // 8) Move workspace + agent dirs to trash (before the config prune below)
    try {
      const trashBase = statePath(".trash");
      await fs.mkdir(trashBase, { recursive: true });
      const ts = Date.now();
      if (agentWorkspace) {
        try { await fs.rename(agentWorkspace, nodePath.join(trashBase, `ws-${agentId}-${ts}`)); } catch { /* best effort */ }
      }
      const agentDir = statePath("agents", agentId);
      try { await fs.rename(agentDir, nodePath.join(trashBase, `agent-${agentId}-${ts}`)); } catch { /* best effort */ }
    } catch { /* non-critical */ }

    // 9) Prune the agent from openclaw.json and refresh the gateway's in-memory
    //    config snapshot IN-PROCESS -- no restart. The old path stamped
    //    OPENCLAW_RESTART_AT and relied on the config-file watcher to restart
    //    the gateway, but that watcher does not fire on k8s volumes (atomic
    //    writes to /data/state deliver no fs events), so deletes silently
    //    needed a pod restart to take effect. mutateConfigFile holds the
    //    shared config write lock and re-reads the FRESH disk config inside
    //    it, so the prune can't interleave with a concurrent agent_create /
    //    site_admin write and clobber it. Write BEFORE responding so the
    //    success means the agent is actually gone from the running gateway.
    try {
      // Remove the per-agent registration file first (OPENCLAW_AGENT_FILES):
      // the write-through mirror only upserts, and a surviving agent.json
      // would resurrect the agent on the next compose. Harmless no-op when
      // the file does not exist. Usually already gone with the agentDir
      // trash move above, but that move is best-effort.
      await fs.unlink(statePath("agents", agentId, "agent.json")).catch(() => {});
      const { mutateConfigFile } = await import("../config-write.js");
      await mutateConfigFile((fresh) => {
        if (Array.isArray(fresh?.agents?.list)) {
          fresh.agents.list = fresh.agents.list.filter((a: any) => a.id !== agentId);
        }
      });
    } catch (err) {
      api.logger.warn(`agent.delete: config prune failed: ${err}`);
    }
    respond(true, { deleted: true, agentId });
  });
}
