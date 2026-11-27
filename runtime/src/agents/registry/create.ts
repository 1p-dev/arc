import { execFile as execFileCb } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import { promisify } from "util";
import { harnessDefinition, harnessDisplayName, type HarnessId, isHarnessId } from "../../canon/harnesses/index.js";
import { playerOneStatePath, playerOneWorkspaceDir, resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { checkAgentCardEmoji } from "../../flowdown/runtime/agent-card-emoji.js";
import { readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../../flowdown/runtime/agent-card-picture.js";
import { ensureAgentCard } from "../../flowdown/runtime/agent-card.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { DEFAULT_AGENT_ID } from "../../routing/session-key.js";
import { defaultHarnessCreationDeps } from "../agent-harness/creation-deps.js";
import { type HarnessCreator, planHarnessCreation } from "../agent-harness/creation.js";
import { DEFAULT_HARNESS_INSTRUCTIONS, seedHarnessHome } from "../agent-harness/home.js";
import { composeHarnessPicture } from "../agent-harness/picture.js";
import { giveHarnessAgentTag, HARNESS_AGENT_TAG } from "../agent-harness/tag.js";
import {
  planCreationProfile,
  profileDefaultDomain,
  profileRoleText,
  profiledCreationResult,
  profiledToolPolicy,
  seedProfileSkills,
} from "../agent-profiles/creation.js";
import type { SectionWrittenAtCreation } from "../agent-record/plugin-state-sections.js";
import { settleNewAgentRecord } from "../agent-record/settle.js";
// `persistAgentProfile` was the seam's name for this; the runtime calls it
// by its own.
import { genericProfileStrengths, writeAgentProfile } from "../agent-registry.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import { setAgentOwner } from "../sandbox/ownership.js";
import {
  dedupeSkillNames,
  JOB_WORKER_SKILL,
  jobWorkerSkillForDomain,
  unresolvedSkillNames,
  type SkillNameResolves,
} from "../skills/declared-skills.js";
import { resolveSkillWithContext } from "../skills/resolution.js";
import { AgentCreateInput } from "../tools/registry/tool-schemas.js";
import { isCoreAgentId } from "./agent-entry-canon.js";
import { persistPreloadSkills } from "./preload-skills.js";
const execFile = promisify(execFileCb);
const log = createSubsystemLogger("agent-create");

const SANDBOX_AGENT_CLI = "/usr/local/bin/sandbox-agent";

/**
 * Provision OS-level sandbox for an agent via the sandbox-agent CLI.
 * Does NOT write 1p.json (we do that ourselves with a sandbox block).
 * Returns the uid/user/identityFile/etc. needed to build the sandbox config.
 */
async function provisionSandbox(params: {
  agentId: string;
  name: string;
  emoji: string;
  toolProfile: string;
  admin: boolean;
}): Promise<{
  user: string;
  uid: number;
  identityFile: string;
  sshTarget: string;
  workspaceRoot: string;
}> {
  try {
    await fs.access(SANDBOX_AGENT_CLI);
  } catch {
    throw new Error(
      `sandbox-agent CLI not found at ${SANDBOX_AGENT_CLI}. Install the sandbox runtime on this pod before creating sandboxed agents. See private-repo/1p/plans/sandbox-agent-runtime/PLAN.md.`,
    );
  }

  const args = [
    "-n",
    SANDBOX_AGENT_CLI,
    "agent",
    "create",
    params.agentId,
    "--name",
    params.name,
    "--emoji",
    params.emoji,
    "--tool-profile",
    params.toolProfile,
    "--no-register", // plugin writes 1p.json itself, atomically with workspace setup
  ];
  if (params.admin) {
    args.push("--admin");
  }

  try {
    const { stdout } = await execFile("sudo", args, { timeout: 30_000 });
    const info = JSON.parse(stdout.trim());
    if (!info.present || !info.user) {
      throw new Error(`sandbox-agent returned unexpected result: ${stdout}`);
    }
    return {
      user: info.user,
      uid: info.uid,
      identityFile: info.identityFile,
      sshTarget: info.sshTarget,
      workspaceRoot: `/home/${info.user}/workspace`,
    };
  } catch (err: any) {
    const message = err?.stderr || err?.message || String(err);
    throw new Error(`sandbox-agent provisioning failed: ${message}`, { cause: err });
  }
}

/**
 * Deprovision an agent's OS-level sandbox: removes the Unix user, its home,
 * the SSH authorized-keys + sshd drop-in, and the sandbox-keys pair (see the
 * `agent delete` path in runtime/scripts/sandbox-agent.sh). `--no-unregister`
 * leaves 1p.json / per-agent config alone -- the caller owns that.
 * Idempotent + best-effort (safe if the sandbox is already gone). Used both by
 * create-rollback and by agent.delete (so deleting a sandboxed agent doesn't
 * leak an orphaned oc-<id> user + keys).
 */
export async function deprovisionSandboxUser(agentId: string): Promise<void> {
  try {
    await execFile("sudo", ["-n", SANDBOX_AGENT_CLI, "agent", "delete", agentId, "--no-unregister"], {
      timeout: 15_000,
    });
  } catch {
    // Best-effort; a failure here is logged by the caller, not re-thrown.
  }
}

import { resolveAvatarAssetsDir } from "../../canon/avatar-assets.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { ensureProjectEntityLinked } from "../../projects/entity-links.js";
import { deleteLinksForEntity } from "../../projects/store.js";
import { resolveCreationProjectIds } from "../../projects/store.js";
import { ensureNamedWorkspaceForLocalPath, workspaceFindByLocalPath } from "../../workspaces/manager.js";
import { bootstrapAgentWorkspace } from "./agent-workspace-bootstrap.js";
import { WORKER_PLUGIN_TOOLS } from "./provision.js";

/** Map domain to a bundled avatar asset filename. Falls back to general.webp. */
const DOMAIN_AVATAR: Record<string, string> = {
  code: "coder.webp",
  research: "researcher.webp",
  creative: "creative.webp",
  sysadmin: "sysadmin.webp",
  writing: "writer.webp",
};

const DOMAIN_EMOJI: Record<string, string> = {
  code: "💻",
  research: "🔍",
  creative: "🎨",
  sysadmin: "🛠️",
  writing: "✍️",
};

/**
 * The new agent's first picture: for a harness agent one drawn from its
 * harness's logo (`agent-harness/picture.ts`), otherwise its domain's bundled asset, on its
 * contact card (`flowdown/runtime/agent-card-picture.ts`), as the platform's
 * choice a Forge pack or the operator may replace. A harness with no logo
 * gives the domain's; a failure leaves the generated face.
 */
async function setFirstPicture(agentId: string, domain: string, harness?: HarnessId): Promise<void> {
  try {
    const logo = harness ? await composeHarnessPicture(harness) : undefined;
    if (logo?.ok) {
      await setAgentCardPicture({
        agentId,
        bytes: logo.bytes,
        source: "platform",
        digest: logo.digest,
        unlessOperator: true,
      });
      return;
    }
    const asset = await fs.readFile(path.join(resolveAvatarAssetsDir(), DOMAIN_AVATAR[domain] || "general.webp"));
    await setAgentCardPicture({ agentId, bytes: asset, source: "platform", unlessOperator: true });
  } catch {
    // The asset is missing from this build: the agent keeps a generated face.
  }
}

function agentWorkspaceDir(agentId: string): string {
  return playerOneWorkspaceDir(agentId);
}

function agentDir(agentId: string): string {
  return playerOneStatePath("agents", agentId);
}

async function readConfigOrNull(): Promise<Record<string, any> | null> {
  try {
    const raw = await fs.readFile(resolvePlayerOneConfigPath(), "utf-8");
    return composeAgentsIntoConfig(JSON.parse(raw));
  } catch {
    return null;
  }
}

function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) {
    return null;
  }
  return list.find((a: any) => a.id === agentId) ?? null;
}

/**
 * Whether a skill name resolves for an agent that is about to be created, asked
 * of the runtime's load-time resolver (`resolveSkillWithContext`) under the
 * role the agent will have and in the projects it is created in (a jailed
 * agent never reads a project's skills, so none for it).
 *
 * The new agent's workspace is read straight from disk rather than through the
 * resolver's workspace leg: that leg registers the workspace with the skill
 * catalogue on first sight, and registering it before the forge installs the
 * pack's skills would catalogue it empty until the next sweep. `pendingSkills`
 * are the names the caller installs into that workspace right after creation.
 */
function newAgentSkillResolver(params: {
  agentId: string;
  workspace: string;
  sandbox: boolean;
  projectIds: readonly string[];
  pendingSkills: ReadonlySet<string>;
}): SkillNameResolves {
  const projects = params.sandbox || params.projectIds.length === 0 ? [undefined] : params.projectIds;
  return async (name) => {
    if (params.pendingSkills.has(name)) {
      return true;
    }
    try {
      await fs.access(path.join(params.workspace, "skills", name, "SKILL.md"));
      return true;
    } catch {
      /* not in a workspace that already exists */
    }
    for (const projectId of projects) {
      const resolved = await resolveSkillWithContext(name, {
        agentId: params.agentId,
        role: params.sandbox ? "sandbox" : "worker",
        projectId,
      });
      if (resolved !== null) {
        return true;
      }
    }
    return false;
  };
}

export function createAgentCreateTool(
  options: {
    sessionKey?: string;
    /** The creating turn's run, for whether it may make a harness agent (`agent-harness/creation.ts`). */
    runId?: string;
    /** Who creates: the operator on the page, or an agent (the default, from `sessionKey` and `runId`). */
    creator?: HarnessCreator;
    projectIds?: string[];
    /**
     * Skill names the caller installs into the new agent's workspace once it
     * exists (the forge's pack skills). They count as resolvable here, since
     * they cannot be on disk before the workspace is.
     */
    pendingSkills?: readonly string[];
  } = {},
) {
  return {
    name: "agent_create",
    label: "Create Agent",
    description: "Provision a new agent with workspace and bootstrap files.",
    parameters: AgentCreateInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        agentId,
        name,
        title,
        domain: givenDomain,
        description,
        strengths,
        searchKeywords,
        skills,
        preloadSkills,
        sandbox,
        admin,
        emoji: emojiOverride,
        ownerAgentId,
        profile: profileParam,
        tools: toolsParam,
        harness: harnessParam,
      } = params as {
        agentId: string;
        name: string;
        title?: string;
        domain?: string;
        description?: string;
        strengths?: string;
        searchKeywords?: string[];
        skills?: string[];
        preloadSkills?: string[];
        sandbox?: boolean;
        admin?: boolean;
        emoji?: string;
        ownerAgentId?: string;
        profile?: unknown;
        tools?: unknown;
        harness?: unknown;
      };

      // Admin rights over other sandboxes are the operator's to give
      // (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9): the
      // agent is made without them, and they are asked for once it exists.
      if (admin) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "admin_needs_a_request",
                message:
                  "Admin rights are the operator's to give. Create the agent without admin, then ask for them with permission_request (kind sandbox-admin, agentId set to the new agent); the operator answers on a card.",
              }),
            },
          ],
        };
      }

      // The lean profile the creator chose and the tools it took away,
      // checked here once (agents/agent-profiles/choice.ts). Neither is
      // creation as it was before profiles, and a sandboxed agent keeps the
      // jail's rules.
      // A harness agent (agents/agent-harness/creation.ts): the harness block
      // gives the harness profile and the agent's row of agent_harness, and
      // carries the gates a harness start has.
      const harnessCreation =
        harnessParam === undefined || harnessParam === null
          ? undefined
          : await planHarnessCreation(
              { harness: harnessParam, profile: profileParam, tools: toolsParam, skills, preloadSkills, sandbox },
              options.creator ?? {
                kind: "agent",
                sessionKey: options.sessionKey,
                runId: options.runId,
                // What the harness block would set that a trusted agent confirms (A-1127-07).
                confirm: { ...toolCallConfirmOf("agent_create", params), items: [] },
              },
              defaultHarnessCreationDeps(),
            );
      if (harnessCreation && !harnessCreation.ok) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: harnessCreation.error, message: harnessCreation.message }) },
          ],
        };
      }
      const harnessPlan = harnessCreation?.plan;
      const chosen = harnessPlan
        ? { ok: true as const, plan: harnessPlan.profilePlan }
        : planCreationProfile({ profile: profileParam, tools: toolsParam, sandbox });
      if (!chosen.ok) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: chosen.error, message: chosen.message }) }],
        };
      }
      const plan = chosen.plan;

      // The domain is the creator's to name. A profile that has one of its own
      // (the coding profile's) gives it to a creation that names none.
      const domain = (typeof givenDomain === "string" ? givenDomain.trim() : "") || profileDefaultDomain(plan?.profile);
      if (!domain) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "domain_required",
                message:
                  "Give the agent a domain, e.g. code, research, creative. Only a creation with profile 'coding' may leave it out.",
              }),
            },
          ],
        };
      }

      let projectIds: string[];
      try {
        // The new agent lands in the Project of the chat that asked for it;
        // there is no parameter to place it elsewhere (#629). `options.projectIds`
        // is the forge's caller context, not a tool argument.
        projectIds = resolveCreationProjectIds({
          sessionKey: options.sessionKey,
          projectIds: options.projectIds,
        });
      } catch (error) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "project_not_found", message: (error as Error).message }) },
          ],
        };
      }

      if (admin && !sandbox) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "admin_requires_sandbox",
                message: "admin=true requires sandbox=true -- admin rights are meaningless without a sandbox user.",
              }),
            },
          ],
        };
      }

      // Validate agent ID. The instance's own agents are never created here:
      // `main` and the core agents are registered by the boot under fixed ids
      // (`isCoreAgentId`, which `agent_delete` refuses by too). One of them is
      // missing from the roster for a boot when its agent.json fails its
      // schema, and a creation under its id would then register a worker
      // there and clear what the operator stored for the built-in agent.
      // A harness's own name is reserved too: it is the id of today's harness
      // chats (`agent:<harness>:acp:<uuid>`) and of the seeded harness agents
      // (`agent-harness/seeded.ts`), so an agent made under it would be handed
      // those chats.
      const normalised = agentId.toLowerCase().replace(/[^a-z0-9-]/g, "-");
      if (
        normalised === "default" ||
        normalised === DEFAULT_AGENT_ID ||
        normalised === ENGRAM_AGENT_ID ||
        isCoreAgentId(normalised) ||
        isHarnessId(normalised)
      ) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "reserved_id", message: `'${normalised}' is a reserved agent ID.` }),
            },
          ],
        };
      }

      // Read config
      const config = await readConfigOrNull();
      if (!config) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "config_not_found", message: "Could not read 1p.json" }),
            },
          ],
        };
      }

      const workspace = agentWorkspaceDir(normalised);
      const agDir = agentDir(normalised);

      // Whether the workspace dir pre-existed (e.g. retained data from a
      // deleted agent being recreated). The failure-path rollback only trashes
      // the workspace when THIS create brought it into existence -- never
      // pre-existing operator data.
      let workspaceExistedBefore = true;
      try {
        await fs.access(workspace);
      } catch {
        workspaceExistedBefore = false;
      }

      // Check if agent already exists
      const existing = findAgent(config, normalised);
      if (existing) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  agentId: normalised,
                  workspace: existing.workspace || workspace,
                  agentDir: existing.agentDir || agDir,
                  created: false,
                  message: `Agent '${normalised}' already exists.`,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      // Every skill name this create persists resolves, or nothing is created
      // (#899). A name the caller hands in is checked against the runtime's
      // load-time resolver and refused when it finds no body; the defaults are
      // derived from what exists: `job-worker-<domain>` only for a domain that
      // ships that variant, the base `job-worker` for every other.
      const resolves = newAgentSkillResolver({
        agentId: normalised,
        workspace,
        sandbox: !!sandbox,
        projectIds,
        pendingSkills: new Set(options.pendingSkills ?? []),
      });
      const unresolved = await unresolvedSkillNames([...(skills ?? []), ...(preloadSkills ?? [])], resolves);
      if (unresolved.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "unresolved_skills",
                unresolved,
                message: `No skill named ${unresolved.map((n) => `'${n}'`).join(", ")} exists on this instance, so '${normalised}' was not created. Use the exact name skills_search returns, or leave skills and preloadSkills out to take the defaults.`,
              }),
            },
          ],
        };
      }
      const domainSkill = await jobWorkerSkillForDomain(domain, resolves);

      // Skill allow-list written to agents.list[].skills in 1p.json.
      // For sandboxed agents this is intentionally empty (unless the caller
      // passes extras) -- the kernel (`sandbox-agent-core`) + notebook
      // (`sandbox-remember`) are loaded via our tiered force-load hook
      // against `skills-sandbox/` on disk, not via Player One's native
      // `skills: []` injection. Keeps the native path free for operator-
      // added per-agent skills that aren't force-loaded.
      const skillList = harnessPlan
        ? []
        : sandbox
          ? skills?.length
            ? [...skills]
            : []
          : skills?.length
            ? skills
            : dedupeSkillNames([JOB_WORKER_SKILL, domainSkill]);

      const emoji = emojiOverride || DOMAIN_EMOJI[domain] || "📋";
      // One emoji, as the card holds it (`agent-card-emoji.ts`): refused before
      // anything is made.
      const emojiCheck = checkAgentCardEmoji(emoji);
      if (!emojiCheck.ok) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: emojiCheck.code, message: emojiCheck.message }) }],
        };
      }

      // Non-sandboxed agent allow-list. Sandboxed agents now go through
      // the `support` group resolver below (see agent-groups.ts), so the
      // old sandboxedToolsAlsoAllow constant has been removed.
      const standardToolsAlsoAllow: string[] = [
        "web_search",
        "web_fetch",
        "browser",
        "oc_message",
        "oc_agents_list",
        ...WORKER_PLUGIN_TOOLS,
      ];

      // If sandboxed, provision the OS layer FIRST. This creates the Unix
      // user, SSH key, sshd drop-in. On any subsequent failure we roll back.
      let sandboxInfo: Awaited<ReturnType<typeof provisionSandbox>> | null = null;
      // Set when step (e) ADOPTED a pre-existing workspace row (matched by
      // localPath) rather than creating one. The failure-path rollback restores
      // its original ownership before teardown so the existing row and Fold
      // project remain untouched.
      let adoptedWorkspaceOriginal: {
        id: string;
        agentId: string | null;
        kind: "workspace" | "agent" | "files";
      } | null = null;
      if (sandbox) {
        try {
          sandboxInfo = await provisionSandbox({
            agentId: normalised,
            name,
            emoji,
            toolProfile: "coding",
            admin: !!admin,
          });
        } catch (err: any) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "sandbox_provision_failed",
                  message: err?.message || String(err),
                }),
              },
            ],
          };
        }
      }

      const resolvedPreloadSkills = harnessPlan ? [] : (preloadSkills ?? [domainSkill]);
      // Index-time search aliases (usually the source pack's template.yaml
      // searchKeywords, resolved by createAgentFromSpec). Normalise to a
      // clean string[] or drop the field entirely.
      const resolvedSearchKeywords = Array.isArray(searchKeywords)
        ? searchKeywords
            .map(String)
            .map((k) => k.trim())
            .filter(Boolean)
        : [];

      // The plugin-state sections this creation writes for the agent before
      // it registers it. An entry in any other is an earlier agent's, and is
      // cleared once the registration is durable (agent-record/settle.ts).
      const storedAtCreation: SectionWrittenAtCreation[] = [];

      // Any failure between here and the config write should roll back
      // the OS sandbox provisioning (if we did it) so we don't leave an
      // orphaned oc-<id> user + sshd drop-in around.
      try {
        // --- b) Write the capability profile ---
        // profile.json IS the registry: the runtime reads it per call and
        // revalidates by stat, so there is nothing to register in memory.
        // Persist profile + preloadSkills to plugin-state.json (NOT 1p.json -- validator rejects unknown keys)
        await writeAgentProfile({
          agentId: normalised,
          domain,
          role: "worker",
          capabilities: [`${domain}-specialist`],
          // A harness agent whose creator says nothing is described by its harness (`description` in the canon's definition).
          strengths:
            strengths ??
            description ??
            (harnessPlan ? harnessDefinition(harnessPlan.row.harness).description : genericProfileStrengths(domain)),
          antiPatterns: [],
          ...(resolvedSearchKeywords.length > 0 ? { searchKeywords: resolvedSearchKeywords } : {}),
          preloadSkills: resolvedPreloadSkills,
        });
        // A second copy of the list profile.json has just been given, kept for
        // the boot's hydration. Like the owner, the title and the tool
        // override below, it is not a reason to fail the creation: a
        // plugin-state.json that cannot be parsed refuses every write, and
        // that would stop every creation on the instance for a copy.
        try {
          await persistPreloadSkills(normalised, resolvedPreloadSkills);
          storedAtCreation.push("preloadSkills");
        } catch (error) {
          log.warn(
            `the preload list of new agent ${normalised} was not copied into the plugin state file: ${formatErrorMessage(error)}`,
          );
        }

        // --- c) Bootstrap workspace with all files + Engram ---
        // A chosen profile's own role (the coding profile's) is the ROLE.md
        // the agent starts with, also over the one a deleted agent of this id
        // left in a kept workspace; the forge writes over it when its creator
        // gives a role body. A profile with no role of its own (worker) and a
        // creation without a profile keep a ROLE.md that is already there.
        // A harness agent's home holds its own AGENTS.md (and a ROLE.md its
        // creator writes), not an Arc agent's workspace files: its harness
        // reads them through the hand-over (agents/agent-harness/home.ts).
        const roleText = plan ? profileRoleText(plan.profile) : undefined;
        const result = harnessPlan
          ? {
              filesWritten: (await seedHarnessHome({ home: workspace, instructions: DEFAULT_HARNESS_INSTRUCTIONS }))
                .written,
            }
          : await bootstrapAgentWorkspace({
              workspace,
              agentDir: agDir,
              name,
              domain,
              description,
              ...(roleText ? { roleText } : {}),
            });

        // --- c.0) A chosen profile's skills, in the prompt-config.json the
        // workspace was just seeded with: the worker's read-time default is
        // the agent id's, not the profile's, so this is not optional. An exact
        // profile is read from the agent's row and stores no list. A harness
        // agent reads none, so its home gets no file.
        if (plan && !harnessPlan) {
          await seedProfileSkills(workspace, plan.profile);
        }

        // --- c.1) Seed prompt-config.json for sandboxed agents ---
        // Sandboxed agents use a minimal kernel (sandbox-agent-core is the
        // entire prompt). Seed the config so the per-agent defaults are
        // right from turn one; non-sandboxed agents rely on their role
        // defaults loaded lazily by the prompt-config layer.
        if (sandbox) {
          try {
            const { getDefaultConfig, writePromptConfigIfMissing } = await import("../prompt-config/config.js");
            await writePromptConfigIfMissing(workspace, getDefaultConfig("sandbox"));
          } catch {
            // Non-fatal -- the role default still applies at read time.
          }
        }

        // --- e) Register the agent's working directory as a named workspace.
        // We used to also register the agent's config dir (~/.1p/agents/<id>)
        // as a second "files" workspace, but that cluttered the operator's
        // workspace picker with internal config paths they never want to
        // browse -- and doubled the row count on provisioning races. The
        // working-dir (kind="agent") is the only user-facing surface.
        let agentWorkspaceId: string | null = null;
        try {
          const db = getOrchestrationDb();
          const now = new Date().toISOString();
          // Detect adoption BEFORE the ensure: a row already matched by localPath
          // is someone else's (or a previous life's) -- the rollback must restore
          // it, never delete it.
          const preExistingRow = await workspaceFindByLocalPath(workspace);
          const ws =
            preExistingRow ??
            (await ensureNamedWorkspaceForLocalPath({
              localPath: workspace,
              name,
              description: `Workspace for the ${name} agent`,
              projectIds,
              agentId: normalised,
              projectLinkMode: "owner-managed",
            }));
          if (preExistingRow && !preExistingRow.isDefault) {
            adoptedWorkspaceOriginal = {
              id: preExistingRow.id,
              agentId: preExistingRow.agentId ?? null,
              kind: preExistingRow.kind ?? "workspace",
            };
          }
          if (!ws.isDefault) {
            db.prepare("UPDATE workspaces SET agentId = ?, kind = 'agent', updatedAt = ? WHERE id = ?").run(
              normalised,
              now,
              ws.id,
            );
            agentWorkspaceId = ws.id;
          }
        } catch {
          // Non-fatal: workspace registration failure should not block agent creation
        }

        // --- e.1) Auto-attach Fold to the agent's working workspace ---
        // Semantic indexing over the agent's own WORKING CORPUS (the `fold/`
        // subdir: legacy engram, KNOWLEDGE spillover). Scoped to `fold/` via
        // `subdir` -- matching the boot sweep (ensureFoldAttachedForAgentWorkspaces)
        // -- so it does NOT index the workspace ROOT (ROLE.md/USER.md/
        // prompt-config.json/avatar.webp). Rooting at the root with include **/*
        // both leaked those files into search and, because it slugs by the agent
        // id, raced the agent's memory-system Fold project for the same slug.
        // Silently no-ops when Fold is not configured on this deploy (no FOLD_URL).
        // Best-effort: failure here must not block agent creation -- main can
        // re-run `fold.attach` later via the `fold-tools` skill (fold-api router).
        if (agentWorkspaceId) {
          try {
            const [{ foldAttach }, { isFoldConfigured }] = await Promise.all([
              import("../../knowledge/fold-manager.js"),
              import("../../knowledge/fold-client.js"),
            ]);
            if (isFoldConfigured()) {
              await foldAttach({
                workspaceId: agentWorkspaceId,
                name,
                description: description ?? `Workspace for the ${name} agent`,
                subdir: "fold",
              });
            }
          } catch (err) {
            // Non-fatal: Fold attach failure (server down, network, etc.) is
            // recoverable later. The agent is otherwise fully provisioned.
            // MUST be logged, never swallowed bare: a silent failure here left
            // duplicate-named agents (eira-2) with foldProjectId null and no
            // trace to debug from (found live on tenant-1a2b3c4e, 2026-07-02).
            console.warn(
              `[agent-create] fold attach failed for workspace ${agentWorkspaceId} (agent ${normalised}): ` +
                (err instanceof Error ? err.message : String(err)),
            );
          }
        }

        // --- f) Record ownership ---
        // Every sandboxed agent has an owner (defaults to "main"); only the
        // owner can mutate tools/skills/prompt/workspaces. Non-sandboxed
        // agents also get an owner recorded -- callers can still use the
        // owner-check helper safely for any agent.
        try {
          await setAgentOwner(normalised, ownerAgentId ?? "main");
          storedAtCreation.push("owner");
        } catch {
          // Non-fatal: ownership is an authorisation hint, not a security
          // primitive. The CLI + Unix uid still bound sandboxed agents.
        }

        // --- g) Write config LAST (see writeConfigFile below) -- so everything
        // above (workspace, DB, sandbox) is in place before the agent goes live ---
        // Route sandboxed agents through the SAME resolver the provisioning
        // sweep uses so the initial tool config matches what a later boot will
        // produce. Previously we wrote `profile: "research"` + a hardcoded
        // allow-list, and the sweep then inferred `worker` role and broadened
        // tools to workspace_delete / job_* / task_* / oc_sessions_spawn --
        // catastrophic for a public-facing bot. Then this called
        // `resolveTools("support")` directly, which is the ceiling WITHOUT the
        // jail union, so a fresh agent's exclusive allow held 14 names and none
        // of `call_say` or `sandbox_*`: its own tools were stripped at
        // construction and answered 404 until a restart's sweep rewrote them.
        const { resolveSandboxAgentTools } = await import("../tools/policy/sandbox-agent-tools.js");
        const sandboxToolConfig = resolveSandboxAgentTools(normalised);
        // The agent's name, emoji and picture live on its contact card, made
        // here before the registration so the agent is never live without
        // one. A failed write below rolls back through the delete teardown,
        // which removes it, its picture with it. A card already under the id
        // is not this creation's: an earlier agent of the id left it, or a
        // creation of the same id running beside this one made it.
        // `ensureAgentCard` keeps such a card, so it is replaced below, once
        // this call is known to be the one that registered the agent.
        const cardWasThere = readAgentCardName(normalised) !== undefined;
        ensureAgentCard({ agentId: normalised, name, emoji });
        await setFirstPicture(normalised, domain, harnessPlan?.row.harness);
        const agentEntry: Record<string, unknown> = {
          id: normalised,
          workspace,
          agentDir: agDir,
          skills: skillList,
          tools: sandbox
            ? sandboxToolConfig
            : plan
              ? // A chosen profile's group, less the tools the creator took away.
                profiledToolPolicy(plan)
              : { profile: "coding", alsoAllow: standardToolsAlsoAllow },
          // Sandboxed agents cannot spawn other agents (no orchestration
          // surface exposed to public-facing LLMs).
          subagents: sandbox ? { allowAgents: [] } : { allowAgents: ["*"] },
        };
        // `title` (structural role label like "Coder" / "Writer") lives in
        // plugin-state.json, NOT 1p.json -- the config's strict schema
        // rejects unknown keys on agent entries. See agent-title.ts.
        if (title) {
          try {
            const { setAgentTitle } = await import("./title.js");
            await setAgentTitle(normalised, title);
            storedAtCreation.push("title");
          } catch {
            // Non-fatal -- title is a display-only field
          }
        }

        if (sandboxInfo) {
          agentEntry.sandbox = {
            mode: "all",
            scope: "agent",
            backend: "ssh",
            workspaceAccess: "rw",
            ssh: {
              target: sandboxInfo.sshTarget,
              identityFile: sandboxInfo.identityFile,
              workspaceRoot: sandboxInfo.workspaceRoot,
              strictHostKeyChecking: false,
            },
          };
        }

        // Register the entry under the shared config write lock, re-reading the
        // file inside the critical section (mutateConfigFile). This used to push
        // onto the config object read at the top of execute() and write THAT
        // back -- so N parallel agent_create calls (a model happily issues 14
        // in one message) each wrote a list containing only their own agent,
        // and the last writer silently dropped the rest while every call
        // reported created:true. mutateConfigFile persists via Player One's
        // writeConfigFile, so the running runtime's in-process snapshot
        // refreshes immediately -- no restart, no reliance on the config-file
        // watcher (which never fires on k8s volumes). SecretRefs are preserved
        // on disk. Generous lock timeout: parallel creates queue behind each
        // other, and a queued create must wait its turn rather than time out.
        let registered = true;
        try {
          const outcome = await mutateConfigFile(
            (fresh) => {
              if (findAgent(fresh, normalised)) {
                return SKIP_WRITE;
              }
              if (!fresh.agents) {
                fresh.agents = {};
              }
              if (!Array.isArray(fresh.agents.list)) {
                fresh.agents.list = [];
              }
              fresh.agents.list.push(agentEntry);
              return true;
            },
            { label: "agent-create", lockTimeoutMs: 60_000, agentFileReviveIds: [normalised] },
          );
          registered = outcome !== SKIP_WRITE;
        } catch (writeErr: any) {
          // A genuine file-write failure must propagate (triggers sandbox rollback).
          // A snapshot-refresh failure means the agent IS persisted to disk -- it
          // will activate on the next config write or restart -- so don't roll back.
          const msg = writeErr?.message ?? String(writeErr);
          if (writeErr?.persisted === true) {
            console.warn(
              `[agent_create] '${normalised}' written to config but live snapshot refresh failed; ` +
                `it activates on the next config change or restart: ${msg}`,
            );
          } else {
            throw writeErr;
          }
        }
        if (agentWorkspaceId) {
          deleteLinksForEntity("workspace", agentWorkspaceId);
        }
        if (!registered) {
          // A concurrent agent_create with the same id won the lock first.
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    agentId: normalised,
                    workspace,
                    agentDir: agDir,
                    created: false,
                    message: `Agent '${normalised}' already exists.`,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        // Now that the registration is durable and this call is the one that
        // made it: what an earlier agent of the id left is cleared, and the
        // agent gets a chosen profile's stored tool override and its row in
        // agent_profiles (1p.db), or the guessed row of an agent created
        // without one. Before anything below can throw, so a registered agent
        // never keeps the row or the override an earlier agent of its id left.
        const { notes: profileNotStored } = await settleNewAgentRecord(normalised, {
          ...(plan ? { chosen: { profile: plan.profile, toolOverride: plan.toolConfig } } : {}),
          ...(harnessPlan ? { harness: { agentId: normalised, ...harnessPlan.row } } : {}),
          storedAtCreation,
          ...(cardWasThere ? {} : { contactCardWrittenAtCreation: true as const }),
        });
        if (cardWasThere) {
          // The settling took the earlier card away, with its name, emoji and
          // picture. The agent is registered by now, so a failure is said and
          // not thrown: it shows its id until it is renamed.
          try {
            ensureAgentCard({ agentId: normalised, name, emoji });
            await setFirstPicture(normalised, domain, harnessPlan?.row.harness);
          } catch (cardErr) {
            log.warn(`contact card not made for new agent ${normalised}: ${formatErrorMessage(cardErr)}`);
          }
        }
        ensureProjectEntityLinked("agent", normalised, projectIds);
        // A harness agent is tagged once, as it is made, and never again (agent-harness/tag.ts).
        if (harnessPlan) {
          try {
            giveHarnessAgentTag(normalised);
          } catch (tagErr) {
            log.warn(
              `new harness agent ${normalised} was not tagged ${HARNESS_AGENT_TAG}: ${formatErrorMessage(tagErr)}`,
            );
          }
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  agentId: normalised,
                  workspace,
                  agentDir: agDir,
                  created: true,
                  skills: skillList,
                  filesWritten: result.filesWritten,
                  sandboxed: !!sandboxInfo,
                  sandboxUser: sandboxInfo?.user,
                  sandboxUid: sandboxInfo?.uid,
                  admin: !!(sandbox && admin),
                  ...(plan ? profiledCreationResult(plan, profileNotStored) : {}),
                  ...(harnessPlan ? { harness: harnessPlan.row } : {}),
                  message: harnessPlan
                    ? `Agent '${normalised}' created on ${harnessDisplayName(harnessPlan.row.harness)}, with its home and its AGENTS.md. Open a chat with it, or start it with teammate start naming it.`
                    : sandboxInfo
                      ? `Agent '${normalised}' created as sandboxed user ${sandboxInfo.user} (uid ${sandboxInfo.uid}) with ${result.filesWritten.length} workspace files + Engram + DB registration. The agent is live now -- no restart needed.`
                      : `Agent '${normalised}' created with ${result.filesWritten.length} workspace files and Engram. The agent is live now -- no restart needed.`,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: any) {
        // Roll back EVERYTHING this create provisioned, not just the OS
        // sandbox: registry + profile.json, the named-workspace DB row, the
        // Fold project attach, group/credentials wiring, plugin-state
        // preloadSkills, and (only when this create brought the dir into
        // existence) the half-built workspace, moved to <state>/.trash.
        // Reuses the agent-delete teardown so create-rollback and delete can
        // never drift (#88 -- failed forges used to leave orphaned partial
        // agents behind).
        const rollbackSteps: Array<{ step: string; ok: boolean; note?: string }> = [];
        let rollbackSkipped: string | null = null;
        let sandboxRolledBack = false;
        try {
          // GATE: never tear down an id that is REGISTERED in the fresh,
          // composed config. Two verified hazards make this mandatory:
          // (1) a concurrent same-id create may have WON while this one was
          // failing -- a teardown keyed only by agentId would durably destroy
          // the winner's live agent (server-side Fold project delete, config
          // prune + deletion tombstone, workspace moved to .trash);
          // (2) a post-config-write failure misclassified as pre-write (the
          // soft-success check is a message regex) -- if OUR write actually
          // persisted, the entry exists and tearing down would gut a live
          // agent. Skipping leaves recoverable orphans; tearing down a live
          // agent is unrecoverable. An unreadable config fails SAFE (treated
          // as registered -- we cannot prove the resources are unowned).
          let idRegistered = true;
          try {
            const rawCfg = JSON.parse(await fs.readFile(resolvePlayerOneConfigPath(), "utf-8"));
            idRegistered = !!findAgent(composeAgentsIntoConfig(rawCfg), normalised);
          } catch {
            idRegistered = true;
          }
          if (idRegistered) {
            rollbackSkipped =
              "agent id is registered in config (a concurrent create may own these resources, or this create's config write persisted); leaving resources in place";
            console.warn(`[agent_create] rollback for '${normalised}' skipped: ${rollbackSkipped}`);
          } else {
            // Restore a pre-existing Workspace before teardown. The teardown
            // finds rows by agentId, so restoring the former owner and kind
            // keeps the adopted row and its Fold project outside the
            // destructive path. Rows created by this call remain tagged and
            // are cleaned up normally.
            if (adoptedWorkspaceOriginal) {
              try {
                getOrchestrationDb()
                  .prepare("UPDATE workspaces SET agentId = ?, kind = ? WHERE id = ?")
                  .run(adoptedWorkspaceOriginal.agentId, adoptedWorkspaceOriginal.kind, adoptedWorkspaceOriginal.id);
              } catch {
                // Best-effort: if the un-tag fails the teardown may still
                // remove the adopted row; prefer attempting it over aborting
                // the whole rollback.
              }
            }
            const { teardownAgentRegistration } = await import("./delete.js");
            const report = await teardownAgentRegistration({
              agentId: normalised,
              agentEntry: {
                id: normalised,
                workspace,
                ...(sandboxInfo ? { sandbox: { mode: "all" } } : {}),
              },
              trashData: !workspaceExistedBefore,
              // Under-lock re-check: if a concurrent create registers this id
              // between our gate read above and the prune, skip the prune
              // rather than deleting the winner's registration.
              abortPruneIfRegistered: true,
              logger: {
                info: (m: string) => console.log(m),
                warn: (m: string) => console.warn(m),
              },
            });
            rollbackSteps.push(...report.steps);
            sandboxRolledBack = report.steps.some((s) => s.step === "sandbox_deprovision" && s.ok);
          }
        } catch (rollbackErr: any) {
          console.warn(`[agent_create] rollback for '${normalised}' failed: ${rollbackErr?.message ?? rollbackErr}`);
        }
        // FLOOR: preserve the pre-teardown guarantee. If this call provisioned
        // the OS sandbox and the teardown did not get to deprovision it (it
        // aborted early -- e.g. an unopenable plugin DB kills the whole
        // teardown before the DB-free steps -- or threw), remove the oc-<id>
        // user directly, exactly as the old rollback did. Skipped when the id
        // is registered: a winning concurrent create shares that Unix user.
        if (sandboxInfo && !sandboxRolledBack && !rollbackSkipped) {
          try {
            await deprovisionSandboxUser(normalised);
            sandboxRolledBack = true;
            rollbackSteps.push({ step: "sandbox_deprovision", ok: true, note: "direct floor fallback" });
          } catch (deprovErr: any) {
            rollbackSteps.push({
              step: "sandbox_deprovision",
              ok: false,
              note: `floor fallback failed: ${deprovErr?.message ?? deprovErr}`,
            });
          }
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "agent_create_failed",
                message: err?.message || String(err),
                rolledBackSandbox: sandboxRolledBack,
                rollback: rollbackSteps,
                ...(rollbackSkipped ? { rollbackSkipped } : {}),
              }),
            },
          ],
        };
      }
    },
  };
}
