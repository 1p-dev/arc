import { toolCallConfirmOf } from "../confirm/call.js";
import { resolveCreationProjectIds } from "../../projects/store.js";
import { assignInitialSessionProject } from "../../sessions/session-project-change.js";
import { planCreationProfile } from "../agent-profiles/creation.js";
import type { AgentSpec } from "../forge/agent-spec.js";
import { createAgentFromSpec } from "../forge/create-agent-from-spec.js";
import { AgentForgeInput } from "../tools/registry/tool-schemas.js";

const logger = {
  info: (m: string) => console.log(m),
  warn: (m: string) => console.warn(m),
};

function toolText(obj: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(obj) }] };
}

/**
 * `agent_forge` -- the conversational entry to the ONE creation pipeline
 * (`createAgentFromSpec`). Build a fully-configured agent from a PEK pack or a
 * hand-written role, without the operator opening the Forge UI. Prefer this
 * over `agent_create` for any new agent: it routes through the same orchestrator
 * the Forge uses, so the agent comes out with a real ROLE.md, the pack's skills
 * installed + force-loaded, prompt-config, tags and avatar -- never a generic
 * job-worker shell.
 *
 * Build methods (private-repo/1p/plans/agent-forge-v2/sections/03-unified-creation.md):
 *   - PICK:  pass `pack` -> the catalogue pack supplies role + skills + avatar
 *            + knowledge; you usually only add `name`.
 *   - CRAFT: pass `roleBody` (+ `skills`) for a simple role that resolves to
 *            shared skills (job-worker-<domain>).
 *   - SYNTHESISE: pass `synthesisedDir` -> a freshly synthesised pack dir (from
 *            the `synthesise-peks` skill) fills the spec like PICK; its untrusted
 *            skills run the fail-closed security gate before install.
 */
/** What the forge tool needs from its host; see apply-pack's refreshSkillIndex. */
export type AgentForgeDeps = {
  refreshSkillIndex: (logger: { info: (m: string) => void; warn: (m: string) => void }) => Promise<unknown>;
  /** The forging turn's run, for whether it may make a harness agent. */
  runId?: string;
};

// `deps` is REQUIRED: without the refresh a forged agent's pack skills stay
// invisible to the UI until a restart, and nothing errors. Optional here
// would make that easy to forget at a registration site.
/**
 * A sandboxed template stays sandboxed when an agent forges it
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9): taking the
 * sandbox away would give the new agent this computer, which is the
 * operator's to give. The operator can still make it from the Forge page.
 */
function sandboxedTemplateRefusal(name: string) {
  return toolText({
    created: false,
    error: "template_is_sandboxed",
    message: `The template for '${name}' is sandboxed, and an agent cannot make it without its sandbox: that would give it this computer. Forge it sandboxed, or ask the operator to make it unsandboxed from the Forge page.`,
  });
}

export function createAgentForgeTool(sessionKey: string | undefined, deps: AgentForgeDeps) {
  return {
    name: "agent_forge",
    label: "Forge Agent",
    description:
      "Create a fully-configured agent from a PEK pack (`pack`) or a hand-written role (`roleBody`). Routes through the one creation pipeline, so the agent gets a real ROLE.md, the pack's skills installed + force-loaded, prompt-config, tags and avatar -- never a generic job-worker shell. The agent is created in the current chat's Project; to place one elsewhere, move the chat with project_current first. Prefer this over agent_create for any new agent. The agent is live immediately, no restart.",
    parameters: AgentForgeInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const p = (params ?? {}) as {
        name?: string;
        pack?: string;
        id?: string;
        title?: string;
        domain?: string;
        description?: string;
        roleBody?: string;
        skills?: { forceLoaded?: string[]; hinted?: string[] };
        sandbox?: boolean;
        emoji?: string;
        owner?: string;
        knowledge?: Array<{ path: string; content: string }>;
        examplePrompts?: string[];
        synthesisedDir?: string;
        profile?: unknown;
        tools?: unknown;
        harness?: unknown;
      };
      const name = (p.name ?? "").trim();
      if (!name) {
        return toolText({ created: false, error: "missing_name", message: "agent_forge requires a `name`." });
      }
      let projectIds: string[];
      try {
        // The forged agent lands in this chat's Project, always (#629).
        projectIds = resolveCreationProjectIds({ sessionKey });
      } catch (error) {
        return toolText({ created: false, error: "project_not_found", message: (error as Error).message });
      }

      const spec: AgentSpec = {
        id: p.id?.trim() || undefined,
        name,
        title: p.title,
        domain: p.domain,
        description: p.description,
        roleBody: p.roleBody,
        sandbox: p.sandbox,
        emoji: p.emoji,
        owner: p.owner,
        skills: p.skills,
        knowledge: Array.isArray(p.knowledge) ? p.knowledge : undefined,
        examplePrompts: Array.isArray(p.examplePrompts) ? p.examplePrompts : undefined,
        sourceTemplateId: p.pack?.trim() || undefined,
        ...(p.harness !== undefined && p.harness !== null ? { harness: p.harness } : {}),
      };

      // PICK journey: a pack id fills the spec from the catalogue template
      // (role + skills + avatar + knowledge + tags). Explicit params win, so the
      // operator can override any field. This is the conversational equivalent
      // of the Forge UI building a draft client-side then committing it.
      if (spec.sourceTemplateId) {
        const { getTemplate } = await import("../../agents/template-registry.js");
        const tmpl = await getTemplate(spec.sourceTemplateId);
        if (!tmpl) {
          return toolText({
            created: false,
            error: "pack_not_found",
            message: `No PEK pack '${spec.sourceTemplateId}'.`,
          });
        }
        if (!spec.title) {
          spec.title = tmpl.title;
        }
        if (!spec.domain) {
          spec.domain = tmpl.domain;
        }
        if (!spec.description) {
          spec.description = tmpl.description || tmpl.strengths;
        }
        if (!spec.roleBody) {
          spec.roleBody = tmpl.body;
        }
        if (!spec.emoji) {
          spec.emoji = tmpl.emoji;
        }
        if (!spec.owner) {
          spec.owner = tmpl.owner;
        }
        if (tmpl.sandbox === true && p.sandbox === false) {
          return sandboxedTemplateRefusal(name);
        }
        if (p.sandbox === undefined && tmpl.sandbox !== undefined) {
          spec.sandbox = tmpl.sandbox;
        }
        if (!spec.skills && tmpl.skills) {
          spec.skills = { forceLoaded: tmpl.skills.forceLoaded, hinted: tmpl.skills.hinted };
        }
        if (!spec.knowledge && Array.isArray(tmpl.knowledge)) {
          spec.knowledge = tmpl.knowledge;
        }
        if (tmpl.avatarDataUrl) {
          spec.avatarDataUrl = tmpl.avatarDataUrl;
        }
        if (Array.isArray(tmpl.tools)) {
          spec.tools = tmpl.tools;
        }
      }

      // SYNTHESISE journey: a freshly synthesised pack DIR (from `synthesise-peks`)
      // fills the spec exactly like PICK -- but the bytes are UNTRUSTED, so they
      // run the fail-closed security gate in materialisePack before anything is
      // installed. Explicit params still win. Mutually exclusive with `pack`.
      if (!spec.sourceTemplateId && p.synthesisedDir?.trim()) {
        const dir = p.synthesisedDir.trim();
        const { loadPackFromDir } = await import("../../agents/template-registry.js");
        const tmpl = await loadPackFromDir(dir);
        if (!tmpl) {
          return toolText({
            created: false,
            error: "synthesised_pack_invalid",
            message: `No valid pack (template.yaml + skills/) at '${dir}'.`,
          });
        }
        if (!spec.title) {
          spec.title = tmpl.title;
        }
        if (!spec.domain) {
          spec.domain = tmpl.domain;
        }
        if (!spec.description) {
          spec.description = tmpl.description || tmpl.strengths;
        }
        if (!spec.roleBody) {
          spec.roleBody = tmpl.body;
        }
        if (!spec.emoji) {
          spec.emoji = tmpl.emoji;
        }
        if (!spec.owner) {
          spec.owner = tmpl.owner;
        }
        if (tmpl.sandbox === true && p.sandbox === false) {
          return sandboxedTemplateRefusal(name);
        }
        if (p.sandbox === undefined && tmpl.sandbox !== undefined) {
          spec.sandbox = tmpl.sandbox;
        }
        if (!spec.skills && tmpl.skills) {
          spec.skills = { forceLoaded: tmpl.skills.forceLoaded, hinted: tmpl.skills.hinted };
        }
        if (!spec.knowledge && Array.isArray(tmpl.knowledge)) {
          spec.knowledge = tmpl.knowledge;
        }
        if (tmpl.avatarDataUrl) {
          spec.avatarDataUrl = tmpl.avatarDataUrl;
        }
        if (Array.isArray(tmpl.tools)) {
          spec.tools = tmpl.tools;
        }
        spec.source = { kind: "synthesised", dir };
      }

      // A chosen profile is refused here, before any pack is read, as
      // agent_create would refuse it; agent_create checks it again and stores it.
      if (p.profile !== undefined || p.tools !== undefined) {
        const chosen = planCreationProfile({ profile: p.profile, tools: p.tools, sandbox: spec.sandbox });
        if (!chosen.ok) {
          return toolText({ created: false, error: chosen.error, message: chosen.message });
        }
        // Checked above; agent_create reads them again.
        if (p.profile != null) {
          spec.profile = p.profile as string;
        }
        if (p.tools != null) {
          spec.toolOverrides = p.tools as AgentSpec["toolOverrides"];
        }
      }

      const outcome = await createAgentFromSpec(spec, {
        refreshSkillIndex: deps.refreshSkillIndex,
        logger,
        preferredId: spec.id,
        emitAction: "agent_forge",
        projectIds,
        creator: {
          kind: "agent",
          sessionKey,
          runId: deps.runId,
          // What the harness block would set that a trusted agent confirms (A-1127-07).
          confirm: { ...toolCallConfirmOf("agent_forge", params), items: [] },
        },
      });
      if (!outcome.ok) {
        return toolText({
          created: false,
          error: outcome.error,
          message: outcome.message,
          ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
        });
      }

      // Pack-shipped tool definitions are NOT auto-installed -- they come back so
      // main can walk `tool-author` with the operator before wiring them up.
      const pendingTools = Array.isArray(spec.tools) ? spec.tools : [];
      // Correct UI links -- relay these; do NOT hand-write chat URLs. A new chat
      // is `/chat/<agentId>` (a SINGLE path segment); `/chat/agent/<id>` is wrong
      // (the router reads >=3 segments as a session key, 1 as a new-chat agent id,
      // so 2 dead-ends). See ui/src/pages/Index.tsx:855-865.
      const chatUrl = `/chat/${outcome.agentId}`;
      const agentUrl = `/agents/${outcome.agentId}`;
      // First-meeting link. When the pack shipped a welcome-pek.md, the agent has
      // an onboarding chat: this URL is a session path (must be the 4-segment
      // `/chat/agent/<id>/aa/welcome` form so the UI router reads it as a session
      // key, mirroring ONBOARDING_SESSION_PATH). Landing there auto-sends a hidden
      // kickoff that opens the agent's first meeting. Relay it with the operator
      // copy; do NOT auto-open it -- the operator clicks when ready.
      const welcomeMeeting = outcome.applied.welcomeMeeting;
      let welcomeUrl: string | undefined;
      let welcomeProjectWarning: string | undefined;
      if (welcomeMeeting) {
        const welcomeSessionKey = `agent:${outcome.agentId}:aa:welcome`;
        try {
          await assignInitialSessionProject(welcomeSessionKey, projectIds[0]);
          welcomeUrl = `/chat/${welcomeSessionKey.replaceAll(":", "/")}`;
        } catch (error) {
          welcomeProjectWarning =
            "The agent was created, but its first-meeting chat could not be assigned to the Project. Use the regular chat link instead.";
          logger.warn(
            `[agent_forge] ${welcomeProjectWarning} ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return toolText({
        created: true,
        agentId: outcome.agentId,
        workspace: outcome.workspaceDir,
        chatUrl,
        agentUrl,
        ...(welcomeUrl ? { welcomeUrl, welcomeMeeting: true } : {}),
        ...(welcomeProjectWarning ? { warnings: [welcomeProjectWarning] } : {}),
        skillsForceLoaded: outcome.applied.forceLoaded,
        installedSkills: outcome.applied.installedSkills,
        knowledgeWritten: outcome.applied.knowledgeWritten,
        examplePromptsWritten: outcome.applied.examplePromptsWritten,
        pendingTools,
        sandbox: !!spec.sandbox,
        ...outcome.profiled,
        message: `Forged '${outcome.agentId}'${spec.sandbox ? " (sandboxed)" : ""}. Live now -- no restart needed. Chat: ${chatUrl} · Detail: ${agentUrl}.${welcomeUrl ? ` First meeting ready -- relay to the operator: "meet your new agent, it has some questions for you" -> ${welcomeUrl}` : ""}${welcomeProjectWarning ? ` Warning: ${welcomeProjectWarning}` : ""}${pendingTools.length > 0 ? ` ${pendingTools.length} tool definition(s) pending -- walk tool-author before installing.` : ""}`,
      });
    },
  };
}
