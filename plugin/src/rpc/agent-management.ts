import { composeAgentsIntoConfig } from "../config-write.js";
import * as fs from "fs/promises";
import { writeConfigAtomic } from "../config-atomic-write.js";
import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { getConfigPath, getWorkspacesDir, statePath } from "../openclaw-paths.js";

import { createAgentCreateTool } from "../tools/agent-create.js";
import { registerAgentToolsRpc } from "../tools/agent-tools-rpc.js";
import {
  emitAgentsUpdated,
  emitSessionIndexUpdated,
} from "../events/publishers.js";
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
import {
  inferPromptConfigRoleHint,
  buildForgedSkillsConfig,
} from "../prompt-config.js";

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

    // If a templateId is provided, load it; otherwise create a blank agent
    let domain = domainOverride ?? "general";
    let capabilities: string[] | undefined;
    let strengths: string | undefined;
    let antiPatterns: string[] | undefined;
    let skills: string[] | undefined;
    let templateBody: string | undefined = bodyOverride;

    if (templateId) {
      const { getTemplate } = await import("../template-registry.js");
      const template = await getTemplate(templateId);
      if (!template) { respond(false, { error: "template_not_found" }); return; }
      if (!domainOverride) domain = template.domain;
      capabilities = template.capabilities;
      strengths = template.strengths;
      antiPatterns = template.antiPatterns;
      if (!bodyOverride) templateBody = template.body;
    }

    // Use the agent_create tool logic
    try {
      const tool = createAgentCreateTool();
      const result = await tool.execute("create-from-template", {
        agentId,
        name,
        domain,
        description: description ?? strengths,
        capabilities,
        strengths,
        antiPatterns,
        skills,
      });

      // If creation succeeded and we have a body, overwrite ROLE.md
      const resultText = (result as any).content?.[0]?.text;
      let parsed: any;
      try { parsed = JSON.parse(resultText ?? "{}"); } catch { parsed = {}; }

      if (parsed.created && templateBody) {
        const roleMdPath = nodePath.join(parsed.workspace, "ROLE.md");
        try {
          await fs.writeFile(roleMdPath, templateBody + "\n", "utf-8");
        } catch {
          // Non-fatal
        }
      }

      respond(parsed.error ? false : true, parsed);
    } catch (err: any) {
      respond(false, { error: "create_failed", message: err.message ?? String(err) });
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
    const draft = (params?.draft ?? {}) as {
      id?: string;
      name?: string;
      title?: string;
      domain?: string;
      description?: string;
      roleBody?: string;
      emoji?: string;
      avatarDataUrl?: string;
      sandbox?: boolean;
      owner?: string;
      channel?: string;
      skills?: { forceLoaded?: string[]; hinted?: string[] };
      knowledge?: Array<{ path: string; content: string }>;
      tools?: unknown[];
      /** The template this draft was seeded from (if any). Used server-side
       *  to look up the template's `category` for tag assignment -- the
       *  client-side AgentDraft does not carry category directly. */
      sourceTemplateId?: string;
    };

    const draftId = (draft.id ?? "").trim();
    const title = (draft.title ?? "").trim();
    const name = (draft.name ?? "").trim();
    const description = (draft.description ?? "").trim();
    const roleBody = (draft.roleBody ?? "").trim();

    // Sandboxed agents don't require roleBody -- their operating contract
    // comes from the sandbox-agent-core kernel skill, not ROLE.md. The
    // pack's ROLE.md is supplementary character description, so it's
    // fine when it's empty (e.g. operator typed a sandbox request via
    // set_field in preview mode without a pack's body populated).
    const requiresRoleBody = !draft.sandbox;
    const missing: string[] = [];
    if (!title) missing.push("title");
    if (!description) missing.push("description");
    if (requiresRoleBody && !roleBody) missing.push("roleBody");
    if (missing.length > 0) {
      api.logger.warn(`[forge.commit] missing fields: ${missing.join(", ")} for draft id=${draftId} title="${title}" sandbox=${!!draft.sandbox}`);
      respond(false, { error: "missing_fields", message: `Required fields missing: ${missing.join(", ")}` });
      return;
    }

    // --- ID derivation + collision avoidance ---
    // Prefer a slug derived from the friendly name ("Stella" -> `stella`)
    // over the template's slug ("image-prompt-engineer"). Packs ship with
    // their catalogue slug as the default draft id, which is fine for
    // filing but lousy as the operator-facing agent id. If the name-slug
    // is taken, append -2 / -3 until unique.
    const slugify = (s: string): string =>
      s.trim().toLowerCase()
       .replace(/[^a-z0-9]+/g, "-")
       .replace(/^-+|-+$/g, "");
    let existingIds = new Set<string>();
    try {
      const cfgPath = getConfigPath();
      const cfg = JSON.parse(await fs.readFile(cfgPath, "utf-8"));
      existingIds = new Set<string>(
        (cfg.agents?.list ?? []).map((a: any) => a?.id).filter(Boolean),
      );
    } catch {
      // If the config can't be read, fall through; agent_create will fail
      // loudly in its own path.
    }
    const candidates: string[] = [];
    const nameSlug = name ? slugify(name) : "";
    const draftSlug = slugify(draftId);
    if (nameSlug) candidates.push(nameSlug);
    if (draftSlug && draftSlug !== nameSlug) candidates.push(draftSlug);
    let id = "";
    for (const base of candidates) {
      if (!existingIds.has(base)) { id = base; break; }
      for (let n = 2; n < 20; n++) {
        const attempt = `${base}-${n}`;
        if (!existingIds.has(attempt)) { id = attempt; break; }
      }
      if (id) break;
    }
    if (!id) {
      respond(false, { error: "id_unavailable", message: "Could not derive a unique agent id. Pick a different name." });
      return;
    }

    try {
      // 1) Create the agent via the standard tool path.
      const tool = createAgentCreateTool();
      // Merge the pack's force-loaded and hinted skills into the
      // agent-entry allow-list. Without this, agent_create falls back to
      // ["job-worker", "job-worker-<domain>"] and the pack's actual
      // skills never reach openclaw.json -- the UI then shows the
      // generic defaults instead of the pack's real skill set.
      const draftForceLoaded = Array.isArray(draft.skills?.forceLoaded)
        ? (draft.skills!.forceLoaded as string[]).map(String).filter(Boolean)
        : [];
      const draftHinted = Array.isArray(draft.skills?.hinted)
        ? (draft.skills!.hinted as string[]).map(String).filter(Boolean)
        : [];
      const mergedSkills = [...new Set([...draftForceLoaded, ...draftHinted])];
      const createParams: Record<string, unknown> = {
        agentId: id,
        // `name` passed to agent_create is the friendly label. Fall back
        // to the title so EasyClaw's required-name constraint is met when
        // the operator hasn't picked a friendly name yet.
        name: name || title,
        title,
        domain: draft.domain ?? (draft.sandbox ? "support" : "general"),
        description,
        strengths: description,
      };
      if (mergedSkills.length > 0) createParams.skills = mergedSkills;
      if (draft.sandbox) createParams.sandbox = true;
      if (draft.owner) createParams.ownerAgentId = draft.owner;
      if (draft.emoji) createParams.emoji = draft.emoji;
      const createResult = await tool.execute("forge-commit", createParams);
      const createText = (createResult as any).content?.[0]?.text;
      let parsed: any = {};
      try { parsed = JSON.parse(createText ?? "{}"); } catch { /* keep empty */ }

      if (parsed.error || !parsed.created) {
        respond(false, parsed);
        return;
      }

      const newAgentId = parsed.agentId as string;
      const workspaceDir = parsed.workspace as string;

      // 2) Overwrite ROLE.md with the draft body, prepended with a
      //    first-person identity anchor so the agent knows its own name.
      //    Pack ROLE.md files are written in impersonal third person
      //    ("Builds responsive web apps...") -- without this header the
      //    agent refers to itself in the third person or ignores its name.
      try {
        const identityHeader = [
          "# Identity",
          "",
          `You are **${name || title}**. Speak in the first person; never refer to yourself in the third person.`,
          "",
        ].join("\n");
        const fullRole = roleBody ? `${identityHeader}${roleBody}` : identityHeader;
        await fs.writeFile(nodePath.join(workspaceDir, "ROLE.md"), fullRole + "\n", "utf-8");
      } catch (err) {
        api.logger.warn(`[forge.commit] failed to write ROLE.md for ${newAgentId}: ${err}`);
      }

      // 3) Write KNOWLEDGE/ files (sandbox packs ship with a seed corpus).
      //    Paths are relative to the workspace ("KNOWLEDGE/foo.md"). Only
      //    UTF-8 text for v1; binary assets go through the Files UI later.
      const knowledge = Array.isArray(draft.knowledge) ? draft.knowledge : [];
      for (const file of knowledge) {
        if (!file?.path || typeof file.path !== "string") continue;
        if (typeof file.content !== "string") continue;
        // Defensive: refuse absolute or parent-dir-escaping paths
        const rel = file.path.replace(/^[/\\]+/, "");
        if (rel.includes("..")) continue;
        const absPath = nodePath.join(workspaceDir, rel);
        try {
          await fs.mkdir(nodePath.dirname(absPath), { recursive: true });
          await fs.writeFile(absPath, file.content, "utf-8");
        } catch (err) {
          api.logger.warn(`[forge.commit] failed to write ${rel} for ${newAgentId}: ${err}`);
        }
      }

      // 3.5) Write ONBOARDING.md for sandboxed agents. This file is
      //      always-loaded in the prompt (via ALWAYS_LOADED_FILES) when
      //      present, so the agent's first response tells the customer it
      //      needs configuring before it can help. Once onboarding is
      //      complete, the agent (or the operator via main) deletes the
      //      file and the instruction disappears from future sessions.
      if (draft.sandbox) {
        const onboardingPath = nodePath.join(workspaceDir, "ONBOARDING.md");
        try {
          await fs.writeFile(onboardingPath, [
            "# Onboarding required",
            "",
            "You have not been configured yet. Before you can help anyone, you need",
            "to understand what your job is and how to do it.",
            "",
            "**Do not attempt to answer user questions or perform tasks.** Instead:",
            "",
            "1. Introduce yourself briefly (your name and general role).",
            "2. Explain that you need to be set up before you can help.",
            "3. Ask what information, knowledge, or instructions you need to do",
            "   your job well -- product details, FAQs, tone guidelines, escalation",
            "   rules, anything the operator wants you to know.",
            "4. Once the operator has provided what you need, save it to your",
            "   KNOWLEDGE/ folder, then call the `onboarding_complete` tool to",
            "   mark setup as done (this deletes ONBOARDING.md for you).",
            "",
            "After deleting this file you are fully operational and can serve users.",
          ].join("\n") + "\n", "utf-8");
        } catch (err) {
          api.logger.warn(`[forge.commit] failed to write ONBOARDING.md for ${newAgentId}: ${err}`);
        }
      }

      // 4) Persist skills.forceLoaded to prompt-config.json. Without this,
      //    non-sandbox workers get the role-default force-load (based on
      //    agent id match in ROLE_FORCE_DEFAULTS) -- but a newly-forged
      //    agent has a unique id so the defaults wouldn't apply. Writing
      //    the list explicitly makes pack-shipped skill sets stick.
      const forceLoaded = Array.isArray(draft.skills?.forceLoaded)
        ? (draft.skills!.forceLoaded as string[]).map(String).filter(Boolean)
        : [];
      const hinted = Array.isArray(draft.skills?.hinted)
        ? (draft.skills!.hinted as string[]).map(String).filter(Boolean)
        : [];
      try {
        const {
          readPromptConfig,
          writePromptConfig,
          getDefaultConfig,
        } = await import("../prompt-config.js");
        const existing = await readPromptConfig(workspaceDir);
        const promptRoleHint = inferPromptConfigRoleHint({
          agentId: draft.sourceTemplateId ?? draftId ?? newAgentId,
          domain: draft.domain,
          title,
          description,
          sandbox: !!draft.sandbox,
        });
        const base = existing ?? getDefaultConfig(promptRoleHint);
        const mergedSkillsConfig = buildForgedSkillsConfig({
          agentId: draft.sourceTemplateId ?? draftId ?? newAgentId,
          domain: draft.domain,
          title,
          description,
          sandbox: !!draft.sandbox,
          forceLoaded,
          hinted,
        });
        await writePromptConfig(workspaceDir, {
          ...base,
          skills: mergedSkillsConfig,
        });
      } catch (err) {
        api.logger.warn(`[forge.commit] failed to persist skills for ${newAgentId}: ${err}`);
      }

      // 4.5) Tag the new agent. Fresh installs only seed Management +
      //      System tags; without this the forged agent would land in the
      //      UI untagged and orphaned from the category sort. Precedence:
      //        - sandbox? → "Customer Facing"
      //        - template's `category` (from the source pack) → that name
      //        - otherwise → title-case domain, or "Custom"
      try {
        const { setAgentTags } = await import("../agent-tags.js");
        const tags: string[] = [];
        if (draft.sandbox) tags.push("Customer Facing");
        let categoryTag: string | null = null;
        if (draft.sourceTemplateId) {
          try {
            const { getTemplate } = await import("../template-registry.js");
            const tmpl = await getTemplate(draft.sourceTemplateId);
            const cat = tmpl?.category?.trim();
            if (cat) categoryTag = cat;
          } catch {
            // fall through to domain-based fallback
          }
        }
        if (!categoryTag) {
          const domain = (draft.domain ?? "").trim();
          categoryTag = domain
            ? domain.charAt(0).toUpperCase() + domain.slice(1)
            : "Custom";
        }
        if (!tags.includes(categoryTag)) tags.push(categoryTag);
        if (tags.length > 0) setAgentTags(newAgentId, tags);
      } catch (err) {
        api.logger.warn(`[forge.commit] failed to tag ${newAgentId}: ${err}`);
      }

      // 4.7) Install the pack's bundled skills into the new agent's OWN
      //      workspace (<workspace>/skills/) -- not the shared global dir --
      //      so a pack belongs to the agent forged from it. The force-load
      //      resolver (resolveSkillVisibility), skills_load (resolveSkill),
      //      skills_search and the skills.status UI all read <workspace>/skills/
      //      first, so the force-loaded / hinted slugs in prompt-config.json
      //      resolve from the agent's own copy. Seed-once: never overwrite a
      //      skill the operator may have already customised.
      if (draft.sourceTemplateId) {
        try {
          const agentSkillsDir = nodePath.join(workspaceDir, "skills");
          await fs.mkdir(agentSkillsDir, { recursive: true });
          // Resolve the bundled pack dir via the SAME resolver the template
          // registry uses (env override + dist-aware import.meta path). The old
          // `import.meta.url` + `../..` derivation was calibrated for the src
          // layout (src/rpc/...) but all modules share the bundle's import.meta
          // in dist/index.cjs, so `../..` resolved OUTSIDE the plugin dir and the
          // install silently found no source bodies and skipped every slug.
          const { bundledTemplatesDir } = await import("../template-registry.js");
          const packSkillsDir = nodePath.join(bundledTemplatesDir(), "packs", draft.sourceTemplateId, "skills");
          // Install EVERY skill body the pack ships, not just forceLoaded ∪ hinted.
          // A pack's force-loaded `<craft>-core` skill is a ROUTER that loads its branch
          // skills on demand, so the branches must be on disk even though they are not
          // listed in skills.yaml `hinted`. Enumerate the pack's skills/ dir directly.
          const packSkillDirEntries = await fs.readdir(packSkillsDir, { withFileTypes: true }).catch(() => [] as Array<{ isDirectory(): boolean; name: string }>);
          const packSkillSlugs = packSkillDirEntries.filter((e) => e.isDirectory()).map((e) => e.name);
          const installed: string[] = [];
          for (const slug of packSkillSlugs) {
            const src = nodePath.join(packSkillsDir, slug);
            const dest = nodePath.join(agentSkillsDir, slug);
            try {
              await fs.access(dest);
              continue; // already present -- leave operator edits alone
            } catch { /* not installed yet */ }
            try {
              await fs.access(nodePath.join(src, "SKILL.md"));
            } catch {
              continue; // pack doesn't ship this slug
            }
            try {
              await fs.cp(src, dest, { recursive: true });
              // Normalise the frontmatter `name:` to match the directory
              // slug. Some packs ship SKILL.md with a human-friendly name
              // (e.g. "Short-Video Editing Coach") which breaks every
              // downstream lookup: prompt-config, skills.yaml, agent
              // allow-lists and the UI's forceLoadedSet all key on the
              // slug. If they disagree, the skill gets enabled + copied
              // but shows up under the wrong name in skills.status and
              // categorise() never tags it as force-loaded or hinted.
              try {
                const destSkillMd = nodePath.join(dest, "SKILL.md");
                const raw = await fs.readFile(destSkillMd, "utf-8");
                // Match the first `name:` line inside the leading
                // frontmatter block (between the first two --- markers).
                const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
                if (fmMatch) {
                  const fm = fmMatch[1];
                  const nameLine = /^name:\s*(.*)$/m.exec(fm);
                  const currentName = nameLine ? nameLine[1].trim().replace(/^["']|["']$/g, "") : null;
                  if (currentName !== slug) {
                    const newFm = nameLine
                      ? fm.replace(/^name:\s*.*$/m, `name: ${slug}`)
                      : `name: ${slug}\n${fm}`;
                    const rewritten = raw.replace(fmMatch[0], `---\n${newFm}\n---`);
                    await fs.writeFile(destSkillMd, rewritten, "utf-8");
                    api.logger.info(`[forge.commit] normalised SKILL.md name for ${slug} (was: ${currentName ?? "(none)"})`);
                  }
                }
              } catch (err) {
                api.logger.warn(`[forge.commit] failed to normalise skill frontmatter for ${slug}: ${err}`);
              }
              installed.push(slug);
            } catch (err) {
              api.logger.warn(`[forge.commit] failed to install skill ${slug} for ${newAgentId}: ${err}`);
            }
          }
          if (installed.length > 0) {
            api.logger.info(`[forge.commit] installed ${installed.length} pack skill(s) for ${newAgentId}: ${installed.join(", ")}`);
            // Refresh the search index so the UI sees the new skills on
            // the next skills.status call, without needing a restart.
            try {
              const { refreshSkillIndex } = await import("../skills-sync.js");
              await refreshSkillIndex(api.logger);
            } catch (err) {
              api.logger.warn(`[forge.commit] failed to refresh skill index: ${err}`);
            }
          }
        } catch (err) {
          api.logger.warn(`[forge.commit] pack skill install failed for ${newAgentId}: ${err}`);
        }
      }

      // 5) Overwrite the agent's avatar with the pack's bytes. agent_create
      //    has already copied a domain-fallback webp to <workspace>/avatar.webp
      //    and set identity.avatar = "avatar.webp" in openclaw.json. If we
      //    write to avatar.png here (old code) the operator sees the generic
      //    fallback because identity still points at avatar.webp. Instead,
      //    decode the pack's data URL and OVERWRITE whichever of avatar.webp
      //    / avatar.png the mime says, so the identity target is correct.
      if (draft.avatarDataUrl) {
        try {
          const match = /^data:([^;]+);base64,(.+)$/.exec(draft.avatarDataUrl);
          if (match) {
            const mime = match[1].toLowerCase();
            const bytes = Buffer.from(match[2], "base64");
            const filename = mime.includes("png") ? "avatar.png" : "avatar.webp";
            await fs.writeFile(nodePath.join(workspaceDir, filename), bytes);
            // If the pack ships a PNG (rare -- most are webp), update the
            // identity to point at the PNG, otherwise keep avatar.webp
            // which agent_create already set.
            if (filename === "avatar.png") {
              try {
                const cfgPath = getConfigPath();
                const cfg = JSON.parse(await fs.readFile(cfgPath, "utf-8"));
                const entry = (cfg.agents?.list ?? []).find((a: any) => a.id === newAgentId);
                if (entry?.identity) {
                  entry.identity.avatar = "avatar.png";
                  await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2));
                }
              } catch {
                // Non-fatal; avatar file is still on disk, identity is slightly stale.
              }
            }
          }
        } catch (err) {
          api.logger.warn(`[forge.commit] failed to write avatar for ${newAgentId}: ${err}`);
        }
      }

      // Nudge every UI client: the config watcher does this on its own
      // via debounce, but it fires BEFORE the avatar overwrite here --
      // so the UI's agents cache can land with the fallback avatar. Emit
      // again now that every side-effect has settled so the fresh avatar
      // bytes are the ones the UI sees on first paint.
      try {
        emitAgentsUpdated({ action: "forge_commit", agentId: newAgentId });
      } catch {
        // Non-fatal.
      }

      const pendingTools = Array.isArray(draft.tools) ? draft.tools : [];

      respond(true, {
        agentId: newAgentId,
        created: true,
        workspace: workspaceDir,
        knowledgeWritten: knowledge.length,
        skillsForceLoaded: forceLoaded,
        pendingTools,
        sandbox: !!draft.sandbox,
        message: `Agent '${newAgentId}' forged${draft.sandbox ? " (sandboxed)" : ""}. ${pendingTools.length > 0 ? `${pendingTools.length} tool definition(s) pending review -- main should walk tool-author before installing.` : "Ready to open."}`,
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
