/**
 * memory_system_create — create a new memory system end-to-end.
 *
 * Writes the neutral skeleton and root documents at
 * <workspace_path>/memories/<slug>/, then registers the system in the
 * SQLite memory_systems table. Used by the `memory-system` create skill
 * once the agent has the operator's plain-English description.
 *
 * Placement: with no explicit workspace_path, new systems land in the shared,
 * pinned "Memory systems" workspace (not under the creating agent). Legacy
 * systems keep their existing homes — the registry is path-based, so old and
 * new coexist and no migration is required.
 *
 * The creator records purpose and scope, but does not guess a taxonomy. New
 * spaces start with inbox/library intake, a READ guide seeded from SUMMARY and
 * a provisional WRITE marker; Engram establishes the useful shape during the
 * first sleep pass without exposing that taxonomy through the agent contracts.
 *
 * Every create auto-attaches a Fold project and verifies initial indexing.
 * Runtime visibility then follows canonical primary ownership or the explicit
 * project/global connection stored by this tool.
 */

import { existsSync, lstatSync } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import { isSamePath } from "../canon/paths.js";
import { emitMemorySystemsUpdated } from "../infra/domain-events/publishers.js";
import {
  setGlobalMemoryAccess,
  setProjectMemoryAccess,
  type MemoryLinkPolicy,
} from "../memory-space-registry/attach.js";
import { MemorySpaceRefusal } from "../memory-space-registry/refusal.js";
import { deleteLinksForEntity } from "../projects/store.js";
import { resolveCreationProjectIds } from "../projects/store.js";
import { getProject, getSessionProjectId } from "../projects/store.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { ensureMemorySystemsWorkspace, getAgentWorkspacePathSync } from "../workspaces/manager.js";
import { MEMORY_SPACE_FILE_UNSAFE, writeSpaceFile, type SpaceFilePath } from "./memory-space-contract-write.js";
import { reservedSlugRefusal } from "./memory-space-reserved-slug.js";
import {
  NEW_ENGRAM_SPACE_WRITE_MARKER,
  ensureNewMemorySpaceDirectories,
  newMemorySpaceRecallIndex,
  newMemorySpaceReadContract,
  newMemorySpaceSummary,
  newMemorySpaceWriteContract,
  newMemorySpaceZones,
  repairedMemorySpaceReadContract,
  repairedMemorySpaceWriteContract,
  writeContractRequiresEngramCleanup,
} from "./memory-system-scaffold.js";
import {
  registerMemorySystem,
  getMemorySystem,
  getPrimaryAgentMemorySystem,
  findMemorySystemBySystemRoot,
  contractFilesPresent,
  parseAccessJson,
  purposeFromReadme,
  memorySystemInboxPath,
  readSettingsForSleep,
  createSettings,
  applySettingsToRow,
  DEFAULT_SETTINGS,
  MEMORY_SYSTEM_SLUG_RE,
  type AccessJson,
  type MemorySystemSettings,
} from "./memory-systems.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function log(event: string, fields: Record<string, unknown> = {}): void {
  const parts: string[] = [`[memory-systems] ${event}`];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(`${k}=${textFromUnknown(typeof v === "object" ? JSON.stringify(v) : v)}`);
  }
  console.log(parts.join(" "));
}

/**
 * Guarantee the README leads with `# <title>` (the display-title source of
 * truth for titleFromReadme). Preserves any YAML frontmatter, then replaces the
 * body's first heading (at any level) with the title `# ` heading, or prepends
 * one if the body has no leading heading. This is why the create tool can never
 * mint a memory whose name derives from a stray `## Summary` section.
 */
function withTitleHeading(readme: string, title: string): string {
  const fmMatch = /^(---\n[\s\S]*?\n---\n?)/.exec(readme);
  const fm = fmMatch ? fmMatch[1] : "";
  let body = readme.slice(fm.length).replace(/^\n+/, "");
  const lines = body.split("\n");
  if (lines.length > 0 && /^#{1,6}\s+/.test(lines[0])) {
    lines[0] = `# ${title}`;
    body = lines.join("\n");
  } else {
    body = `# ${title}\n\n${body}`;
  }
  return fm + body;
}

/** WRITE.md with the cleanup marker put first; null when it has it already, or has none (the create makes one). */
function withCleanupMarker(current: string | null): string | null {
  if (current === null || writeContractRequiresEngramCleanup(current)) {
    return null;
  }
  return `${NEW_ENGRAM_SPACE_WRITE_MARKER}\n\n${current}`;
}

export function createMemorySystemCreateTool(workspaceDir?: string, sessionKey?: string) {
  return {
    name: "memory_system_create",
    label: "Create Memory System",
    description:
      "Commit an agreed Memory Space without guessing its eventual filing structure. A new space starts with memory/inbox, memory/library, system metadata, READ guidance seeded from its summary and provisional WRITE guidance for intake; Engram shapes the internal graph during its first sleep. A first in-workspace agent Memory becomes that agent's canonical primary and follows only its owner. Every shared Memory Space requires an explicit project or global scope plus use/manage policy; manage is never chosen silently. Idempotent on slug: refreshes stay in place and never overwrite existing files.",
    parameters: {
      type: "object",
      required: ["slug", "title", "audience", "readme"],
      properties: {
        slug: {
          type: "string",
          description:
            "Kebab-case identifier, lowercase, 1-63 chars. Example: 'player-one-support-kb', 'mai-personal'. Becomes the folder name and the registry primary key.",
        },
        title: {
          type: "string",
          description:
            "Human display name for this memory (e.g. 'Acme Support Knowledge Base', \"Sam's notebook\"). REQUIRED — this becomes the README's `# ` heading (the single source of truth for the title) and the name shown on the Memories page. A short descriptive noun phrase, not a section word like 'Summary' or 'Notes'.",
        },
        audience: {
          type: "string",
          enum: ["internal", "public"],
          description:
            "'internal' for operator-only memory. 'public' if customers, bots, or search engines may read it. Public systems trigger a write-warning on every save.",
        },
        readme: {
          type: "string",
          description:
            "Full body of README.md. Lead with a short paragraph that explains what this memory remembers and for whom. This becomes the routing purpose used to select a destination. Do not invent folders or a structure map; Engram will derive those from real material.",
        },
        summary: {
          type: "string",
          description:
            "One or two short sentences describing the Memory Space and what it contains. Written verbatim to SUMMARY.md for agent search results and copied into the initial READ.md so agents know when the Space applies. Omit only when README.md already begins with an equally suitable short purpose paragraph.",
        },
        access: {
          type: "object",
          description:
            "Optional compatibility metadata. New named per-agent grants are rejected. Shared access comes from project/global scope; a primary follows its canonical owner.",
        },
        workspace_path: {
          type: "string",
          description:
            'Optional. Absolute path to the Arc workspace this memory system should live in. Omit to use the shared, pinned "Memory systems" workspace (the normal case) — only pass this to place the system in a specific workspace.',
        },
        fold_project: {
          type: "string",
          description:
            "Optional. EXISTING Fold project slug to bind instead of the automatic attach. Omit in the normal case: every new system gets its own Fold project attached and index-verified at create — a memory system without Fold is invisible to context_search and near-useless for recall.",
        },
        settings: {
          type: "object",
          description:
            "Optional sleep settings. Shape: `{ sleep: { threshold_files: 15, threshold_minutes: 2880, enabled: true } }`. Thresholds default to 15 files, 48 hours and enabled. Structure and zone policy are platform-managed during bootstrap.",
        },
        seed_files: {
          type: "array",
          maxItems: 10,
          description:
            "Optional initial content, written into memory/inbox/ at CREATE time only (ignored on a refresh; Engram files it during the first sleep). This is the supported way to seed a Memory Space you are creating for ANOTHER agent -- e.g. a sandboxed agent's primary, which after creation only its owner can write (save_memory as the creator is correctly denied).",
          items: {
            type: "object",
            required: ["name", "content"],
            properties: {
              name: {
                type: "string",
                description:
                  "File name inside memory/inbox/ (basename only, no path separators; '.md' is appended when there is no extension).",
              },
              content: { type: "string", description: "File body (max 64KB)." },
            },
          },
        },
        owner_agent: {
          type: "string",
          description:
            "Optional. Use only when creating an agent's first canonical primary Memory Space in that agent's own workspace. Shared spaces have no owning agent; connect them with connection_scope and link_policy.",
        },
        connection_scope: {
          type: "string",
          enum: ["project", "global"],
          description:
            "Required for shared Memory Spaces. project uses the current chat's project. global makes the space available to every agent.",
        },
        link_policy: {
          type: "string",
          enum: ["use", "manage"],
          description:
            "Required for shared Memory Spaces. use grants read/search. manage also grants write and requires confirm_global_write for global scope.",
        },
        confirm_global_write: {
          type: "boolean",
          description:
            "Required when connection_scope is global and link_policy is manage because every agent can contribute.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!MEMORY_SYSTEM_SLUG_RE.test(slug)) {
          return err("invalid_slug", `slug must match ${MEMORY_SYSTEM_SLUG_RE} (got "${slug}")`);
        }
        const reserved = reservedSlugRefusal(slug);
        if (reserved) {
          return err("memory_space_slug_reserved", reserved.message);
        }
        const audience = params.audience === "public" ? "public" : "internal";
        const title = typeof params.title === "string" ? params.title.trim() : "";
        if (!title) {
          return err(
            "missing_title",
            "title is required -- a human display name for this memory (it becomes the README's `# ` heading and the name shown on the Memories page). Without it the memory would show up as a section word like 'Summary'.",
          );
        }
        const readmeBody = typeof params.readme === "string" ? params.readme : "";
        if (!readmeBody) {
          return err("missing_files", "readme is required and must be non-empty");
        }
        // Title is the single source of truth for the display name: write it as the
        // README's LEADING `# ` heading (replacing whatever heading the agent led
        // with) so titleFromReadme can never fall through to a `## Summary` section.
        const readme = withTitleHeading(readmeBody, title);
        const purpose = purposeFromReadme(readme);
        const suppliedSummary = typeof params.summary === "string" ? params.summary.trim() : "";
        const summaryText = suppliedSummary || purpose;
        if (!summaryText) {
          return err(
            "missing_summary",
            "summary is required when README.md has no short purpose paragraph. Use one or two sentences describing the Memory Space and what it contains.",
          );
        }
        const summaryMd = newMemorySpaceSummary(summaryText);
        const existingRow = getMemorySystem(slug);
        if (existingRow && audience !== existingRow.audience) {
          return err(
            "existing_audience_immutable",
            `Memory Space "${slug}" is registered as ${existingRow.audience}; create cannot replace its audience or access contract. Use Memory Space management for an intentional access change.`,
          );
        }
        const readMd = existingRow
          ? repairedMemorySpaceReadContract(summaryText)
          : newMemorySpaceReadContract(summaryText);
        let writeMd = newMemorySpaceWriteContract();
        if (existingRow?.is_legacy_engram && !existsSync(path.join(existingRow.system_root, "WRITE.md"))) {
          const inboxRoot = memorySystemInboxPath(existingRow);
          let inboxIsDirectory = false;
          try {
            const inboxStat = lstatSync(inboxRoot);
            inboxIsDirectory = inboxStat.isDirectory() && !inboxStat.isSymbolicLink();
          } catch {
            inboxIsDirectory = false;
          }
          if (!inboxIsDirectory) {
            return err(
              "existing_inbox_missing",
              `Legacy Memory Space "${slug}" has no usable inbox. Create will not invent a modern layout; restore its real inbox before repairing WRITE.md.`,
            );
          }
          const inboxRelative = path.relative(existingRow.system_root, inboxRoot).split(path.sep).join("/");
          if (!inboxRelative || inboxRelative === ".." || inboxRelative.startsWith("../")) {
            return err(
              "existing_inbox_unsafe",
              `Legacy Memory Space "${slug}" has an inbox outside its registered root. Repair its paths before repairing WRITE.md.`,
            );
          }
          const libraryRoot = path.join(path.dirname(inboxRoot), "library");
          let libraryRelative: string | undefined;
          try {
            const libraryStat = lstatSync(libraryRoot);
            if (libraryStat.isDirectory() && !libraryStat.isSymbolicLink()) {
              const relative = path.relative(existingRow.system_root, libraryRoot).split(path.sep).join("/");
              // path-comparison-allow: `libraryRoot` was joined onto
              // `existingRow.system_root` in this call, so both carry that
              // row's own spelling.
              if (relative && relative !== ".." && !relative.startsWith("../")) {
                libraryRelative = relative;
              }
            }
          } catch {
            // A legacy library is optional. Missing sources are admitted through
            // the established inbox and Engram decides their durable home.
          }
          writeMd = repairedMemorySpaceWriteContract({
            inboxPath: inboxRelative,
            ...(libraryRelative ? { libraryPath: libraryRelative } : {}),
          });
        }

        const foldProject = typeof params.fold_project === "string" && params.fold_project ? params.fold_project : null;
        const ownerAgent =
          typeof params.owner_agent === "string" && params.owner_agent.trim() ? params.owner_agent.trim() : null;

        // Placement (migration-free — the registry is path-based, so new and
        // legacy systems coexist):
        //   1. an existing registry row → its current root, unconditionally.
        //   2. an agent's FIRST primary → inside the agent's OWN workspace at
        //      `<agent-ws>/memory` (resolved from the agent's registered path).
        //      Same home as core-agent provisioning — that's where a forge
        //      agent's first memory lands.
        //   3. explicit workspace_path → there, under `memories/<slug>`.
        //   4. otherwise → the shared, pinned "Memory systems" workspace.
        // `owner_agent` drives access/ownership; it only steers LOCATION for the
        // agent's first (primary) memory — extras fall through to the shared home.
        //
        // THE REGISTRY DECIDES whether the agent already holds a primary. The
        // schema makes that zero-or-one (a partial unique index on
        // space_kind='agent'), and `<agent-ws>/memory` merely reflects the row.
        // Asking the DIRECTORY instead (`existsSync`) is what #702 was: a folder
        // left at that path — by an agent of the same name that was deleted, or
        // by a create that wrote the scaffold and failed before registering —
        // read as proof of a primary nobody could find. The request fell through
        // to the shared home, `shared_owner_not_allowed` below announced a
        // primary that had never been registered, and the agent was stuck:
        // repair_defaults provisions the core agents only, save_memory had
        // nothing writable, and the rescan walked straight past the folder (it
        // sweeps an agent's primary home since #704, which recovers a lost row
        // for a LIVE agent but never places a Space — this tool still does that).
        // Adopting the folder is what the tool does everywhere else — it never
        // overwrites a file it finds — and it matches the rest of a rebuilt
        // agent, whose workspace, ROLE.md and KNOWLEDGE already carry over.
        const explicitWs =
          typeof params.workspace_path === "string" && params.workspace_path ? params.workspace_path : null;
        const agentWs = ownerAgent ? getAgentWorkspacePathSync(ownerAgent) : null;
        const existingPrimary = ownerAgent ? getPrimaryAgentMemorySystem(ownerAgent) : null;
        const claimingFirstPrimary = Boolean(ownerAgent) && !existingRow && !existingPrimary;
        let wsPath: string;
        let systemRoot: string;
        if (existingRow) {
          const requestedRoot = explicitWs ? path.join(explicitWs, "memories", slug) : null;
          // Spelling-aware: `existingRow.system_root` is PERSISTED and
          // `requestedRoot` is built from a caller-supplied workspace path.
          // Raw, refreshing an existing memory system through the other
          // spelling read as a relocation attempt and was refused.
          if (requestedRoot && !isSamePath(requestedRoot, existingRow.system_root)) {
            return err(
              "exists_elsewhere",
              `memory system "${slug}" already lives at ${existingRow.system_root}; create refreshes in place and never moves a system. To relocate it, move the files and re-point the index (fold_relocate / the migrate-memory-systems path).`,
            );
          }
          wsPath = existingRow.workspace_path;
          systemRoot = existingRow.system_root;
        } else if (claimingFirstPrimary) {
          // A primary follows its owner, so the owner's workspace is the only
          // home it can have. Refuse by name rather than guessing a path: an
          // invented `<stateDir>/workspace-<id>` is how coordinator's and
          // general's Spaces once landed outside the config home, and the same
          // refusal in core provisioning is what caught it.
          if (!agentWs) {
            return err(
              "primary_workspace_unresolved",
              `Agent ${ownerAgent} has no registered workspace, so its primary Memory Space has no home yet. Register the agent's workspace (agent_create does this) and create the Space again.`,
            );
          }
          if (explicitWs && !isSamePath(explicitWs, agentWs)) {
            return err(
              "primary_workspace_not_allowed",
              `A canonical primary Memory Space lives in its owner's own workspace (${agentWs}); it cannot be placed in ${explicitWs}. Omit workspace_path, or create this as an explicitly scoped shared Memory Space without owner_agent.`,
            );
          }
          wsPath = agentWs;
          systemRoot = path.join(agentWs, "memory");
          // The primary home already carries a DIFFERENT registered Space (an
          // old row whose identity says shared, a legacy engram registered
          // there). Registering a second slug over the same directory would
          // give one tree two rows and two Fold bindings.
          const rowAtPrimaryRoot = findMemorySystemBySystemRoot(systemRoot);
          if (rowAtPrimaryRoot) {
            return err(
              "primary_root_registered_elsewhere",
              `${agentWs}/memory is already registered as Memory Space "${rowAtPrimaryRoot.slug}". Repair or remove that registration before giving ${ownerAgent} a primary under a new slug.`,
            );
          }
          // An unregistered folder is adopted, but only when its own identity
          // agrees it is this agent's primary. registerMemorySystem reads the
          // on-disk contracts and applySettingsToRow writes settings.json back
          // over the row, so adopting a folder that says "shared", or that
          // names another agent, would report a primary while the registry
          // held something else and the owner still had nothing writable.
          const adoptedSettingsPath = path.join(systemRoot, "system", "settings.json");
          if (existsSync(adoptedSettingsPath)) {
            let adopted: MemorySystemSettings;
            try {
              adopted = readSettingsForSleep(systemRoot);
            } catch (error) {
              return err(
                "primary_settings_invalid",
                `${systemRoot} holds an unregistered Memory Space with an unreadable settings file, so it cannot become ${ownerAgent}'s primary: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            if (adopted.space_kind !== "agent" || adopted.owner_agent_id !== ownerAgent) {
              return err(
                "primary_root_foreign_settings",
                `${systemRoot} holds an unregistered Memory Space whose own settings say it is ${adopted.space_kind}${adopted.owner_agent_id ? ` and belongs to ${adopted.owner_agent_id}` : ""}, not ${ownerAgent}'s primary. Move or clear that folder before creating ${ownerAgent}'s primary there.`,
              );
            }
          }
        } else if (explicitWs) {
          wsPath = explicitWs;
          systemRoot = path.join(wsPath, "memories", slug);
        } else {
          wsPath = (await ensureMemorySystemsWorkspace()).localPath;
          systemRoot = path.join(wsPath, "memories", slug);
        }
        if (!wsPath) {
          return err("missing_workspace", "workspace_path is required (no default available in this context)");
        }

        // Re-create semantics: every existing registered system is refreshed
        // IN PLACE, even if a contract file is missing. Placement
        // depends on transient state (does the owner agent exist yet? does
        // <agent-ws>/memory exist?), so a second create for the same slug can
        // resolve to a DIFFERENT home; honouring that would silently split
        // the system from its Fold index (live incident: player-one-support-kb was
        // created once before its agent existed and once after — new files
        // landed in the new home while Fold kept indexing the abandoned one).
        // Contract completeness controls only whether missing scaffold files
        // may be repaired. It never controls the registered root.
        const settingsFilePath = path.join(systemRoot, "system", "settings.json");
        const existingSettingsMissing = Boolean(existingRow && !existsSync(settingsFilePath));
        if (existingRow && !existingSettingsMissing) {
          let existingSettings: MemorySystemSettings;
          try {
            existingSettings = readSettingsForSleep(systemRoot);
          } catch (error) {
            return err(
              "existing_settings_invalid",
              `Memory Space "${slug}" has an invalid settings file. Create will not overwrite it or refresh the registry: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          if (
            existingSettings.space_kind !== existingRow.space_kind ||
            existingSettings.owner_agent_id !== existingRow.owner_agent_id
          ) {
            return err(
              "existing_settings_identity_mismatch",
              `Memory Space "${slug}" has conflicting ownership metadata in its registry and settings file. Repair that conflict through Memory Space management before refreshing it.`,
            );
          }
        }
        const refreshingExisting = Boolean(
          existingRow && contractFilesPresent(existingRow.system_root) && !existingSettingsMissing,
        );
        // Classification follows the same authority as placement: a registered
        // row says what it is, and a first primary was placed at the owner's
        // own `<agent-ws>/memory` a few lines above, so there is nothing left to
        // infer from the path.
        const isAgentPrimary = existingRow ? existingRow.space_kind === "agent" : claimingFirstPrimary;
        const primaryOwnerAgentId = existingRow?.owner_agent_id ?? (isAgentPrimary ? ownerAgent : null);
        if (isAgentPrimary && !primaryOwnerAgentId) {
          return err("primary_owner_required", "A canonical primary Memory Space requires its owning agent.");
        }
        if (existingRow?.space_kind === "agent" && ownerAgent && existingRow.owner_agent_id !== ownerAgent) {
          return err(
            "primary_owner_immutable",
            `Memory Space "${slug}" belongs to ${existingRow.owner_agent_id}; create cannot transfer primary ownership.`,
          );
        }

        const connectionScope = typeof params.connection_scope === "string" ? params.connection_scope.trim() : "";
        const linkPolicy = typeof params.link_policy === "string" ? params.link_policy.trim() : "";
        let projectIds: string[] = [];
        if (isAgentPrimary) {
          if (connectionScope || params.link_policy !== undefined) {
            return err(
              "primary_scope_not_allowed",
              "A canonical primary Memory Space follows its owner and cannot have a separate project or global connection.",
            );
          }
        } else {
          if (ownerAgent) {
            // Say which Space, because the claim is now checked. The version
            // that named nothing sent operators looking for a primary that was
            // never registered (#702).
            return err(
              "shared_owner_not_allowed",
              existingPrimary
                ? `Agent ${ownerAgent} already has a primary Memory Space: "${existingPrimary.slug}" at ${existingPrimary.system_root}. An agent has exactly one. Omit owner_agent and create this as an explicitly scoped shared Memory Space.`
                : `Memory Space "${slug}" is registered as a shared Space, so it cannot take an owning agent. Omit owner_agent, or give ${ownerAgent} a primary under its own slug.`,
            );
          }
          if (connectionScope !== "project" && connectionScope !== "global") {
            return err(
              "connection_scope_required",
              "Shared Memory Spaces require connection_scope: project or global.",
            );
          }
          if (linkPolicy !== "use" && linkPolicy !== "manage") {
            return err("link_policy_required", "Shared Memory Spaces require link_policy: use or manage.");
          }
          if (connectionScope === "global" && linkPolicy === "manage" && params.confirm_global_write !== true) {
            return err(
              "global_write_confirmation_required",
              "Confirm global write because every agent will be able to contribute.",
            );
          }
          if (connectionScope === "project") {
            // Project scope means this chat's Project; there is no parameter to
            // scope a shared Memory Space to another one (#629). `global` is
            // still the way to reach every Project.
            projectIds = resolveCreationProjectIds({ sessionKey });
          }
        }

        // Structural scope is canonical. access.json remains compatibility
        // metadata: a primary records its canonical owner, while a shared
        // space never mints named per-agent grants. The wildcard can retain
        // public-read metadata for external surfaces, but never creates normal
        // agent scope.
        let defaultAccess: AccessJson;
        if (isAgentPrimary) {
          const canonicalOwner = primaryOwnerAgentId!;
          defaultAccess = {
            audience,
            owners: [canonicalOwner],
            agents: {
              "*": { r: false, w: false, s: false },
              [canonicalOwner]: { r: true, w: true, s: true },
            },
          };
        } else {
          defaultAccess = {
            audience,
            owners: [],
            agents: {
              "*": { r: audience === "public", w: false, s: false },
            },
          };
        }
        let access: AccessJson = defaultAccess;
        if (existingRow) {
          const retained = parseAccessJson(JSON.stringify(existingRow.access_json));
          if (!retained.ok || retained.value.audience !== existingRow.audience) {
            return err(
              "existing_access_invalid",
              `Memory Space "${slug}" has no valid registered access snapshot. Create will not guess a replacement; repair access through Memory Space management.`,
            );
          }
          access = retained.value;
        } else if (params.access && typeof params.access === "object") {
          const validated = parseAccessJson(JSON.stringify(params.access));
          if (!validated.ok) {
            return err("invalid_access", validated.error);
          }
          access = validated.value;
          if (access.audience !== audience) {
            return err(
              "audience_mismatch",
              `access.audience (${access.audience}) does not match audience parameter (${audience})`,
            );
          }
          const namedAgentIds = Object.keys(access.agents).filter((id) => id !== "*");
          if (isAgentPrimary) {
            const canonicalOwner = primaryOwnerAgentId!;
            const ownerEntry = access.agents[canonicalOwner];
            if (
              access.owners.some((id) => id !== canonicalOwner) ||
              namedAgentIds.some((id) => id !== canonicalOwner) ||
              !access.owners.includes(canonicalOwner) ||
              !ownerEntry?.r ||
              !ownerEntry.w ||
              !ownerEntry.s
            ) {
              return err(
                "primary_access_invalid",
                `Primary access may contain only canonical owner ${canonicalOwner}, with full r/w/s.`,
              );
            }
          } else if (access.owners.length > 0 || namedAgentIds.length > 0) {
            return err(
              "named_access_not_allowed",
              "New shared Memory Spaces cannot create named or owner ACL grants. Use project/global connection policy.",
            );
          }
        }

        // settings.json — sleep controls plus a neutral root policy that lets
        // Engram establish an evidence-based taxonomy on the first pass.
        const settings: MemorySystemSettings = {
          sleep: {
            threshold_files:
              typeof (params.settings as any)?.sleep?.threshold_files === "number"
                ? (params.settings as any).sleep.threshold_files
                : (existingRow?.threshold_files ?? DEFAULT_SETTINGS.sleep.threshold_files),
            threshold_minutes:
              typeof (params.settings as any)?.sleep?.threshold_minutes === "number"
                ? (params.settings as any).sleep.threshold_minutes
                : (existingRow?.threshold_minutes ?? DEFAULT_SETTINGS.sleep.threshold_minutes),
            enabled:
              typeof (params.settings as any)?.sleep?.enabled === "boolean"
                ? (params.settings as any).sleep.enabled
                : (existingRow?.sleep_enabled ?? DEFAULT_SETTINGS.sleep.enabled),
          },
          memory_write_skill: null,
          // A missing legacy settings file cannot safely be reinterpreted as a
          // modern layout. Current/new Spaces use the neutral wildcard policy.
          zones: existingRow?.is_legacy_engram ? null : newMemorySpaceZones(),
          // Ownership classification is platform-managed. Caller-supplied
          // settings cannot turn an extra/shared space into an agent primary.
          space_kind: isAgentPrimary ? "agent" : "shared",
          owner_agent_id: isAgentPrimary ? primaryOwnerAgentId : null,
        };
        // Contract files — never overwrite existing. Each is made through no
        // link (`memory-space-contract-write.ts`): the Space is agent-writable,
        // so any name in it may be a link out of it, or be swapped for one
        // after a look, and a create that checked a path and then wrote by it
        // would have written through a link at a starter file to 1p.json.
        const wrote: string[] = [];
        const skipped: string[] = [];

        function createIfMissing(file: SpaceFilePath, body: string) {
          if (writeSpaceFile({ root: systemRoot, file, create: body })) {
            wrote.push(file);
          } else {
            skipped.push(file);
          }
        }

        if (!refreshingExisting) {
          // Layout:
          //   <root>/system/                — operator internals; never searched.
          //   <root>/memory/                — Fold-indexed, consumer-visible.
          //     memory/inbox/               — ordinary durable intake.
          //     memory/library/             — retained source/reference files.
          // Engram creates later taxonomy only when real material justifies it.
          if (existingRow) {
            let existingRootIsDirectory = false;
            try {
              const existingRootStat = await fs.lstat(systemRoot);
              existingRootIsDirectory = existingRootStat.isDirectory() && !existingRootStat.isSymbolicLink();
            } catch {
              existingRootIsDirectory = false;
            }
            if (!existingRootIsDirectory) {
              return err(
                "existing_root_missing",
                `Memory Space "${slug}" is registered at ${systemRoot}, but that root is missing or unreadable. Create will not rebuild it; repair the registration or restore the Space first.`,
              );
            }
          } else {
            await ensureNewMemorySpaceDirectories(systemRoot);
          }

          // Do not overwrite settings or contracts when adopting a partial
          // on-disk space. A healthy registered refresh performs no filesystem
          // writes at all.
          if (createSettings(systemRoot, settings)) {
            wrote.push("system/settings.json");
          }
          // A registered Space missing READ.md has its WRITE.md marked for
          // Engram's cleanup pass, read and replaced through no link: a WRITE.md
          // linked to 1p.json had the config written back over itself with the
          // marker in front.
          const readWasMissing = existingRow && !existsSync(path.join(systemRoot, "READ.md"));
          if (readWasMissing && writeSpaceFile({ root: systemRoot, file: "WRITE.md", change: withCleanupMarker })) {
            wrote.push("WRITE.md (cleanup marker)");
          }
          createIfMissing("README.md", readme.endsWith("\n") ? readme : readme + "\n");
          createIfMissing("SUMMARY.md", summaryMd);
          createIfMissing("RECALL.md", newMemorySpaceRecallIndex());
          createIfMissing("READ.md", readMd);
          createIfMissing("WRITE.md", writeMd);
          const hasExistingAccessContract =
            existsSync(path.join(systemRoot, "system", "access.json")) ||
            existsSync(path.join(systemRoot, "access.json"));
          if (hasExistingAccessContract) {
            skipped.push("access.json");
          } else {
            createIfMissing("system/access.json", JSON.stringify(access, null, 2) + "\n");
          }

          // Seed content -- create-time only, into the ordinary intake zone.
          // This is the one supported way to hand initial material to a Space
          // whose access contract the creator will not pass afterwards (an
          // agent primary follows its canonical owner; a jailed owner's
          // creator is denied by design). Bounded and basename-only: the
          // caller never chooses structure, Engram does.
          if (Array.isArray(params.seed_files) && params.seed_files.length > 0) {
            if (params.seed_files.length > 10) {
              return err("too_many_seed_files", "seed_files is capped at 10 entries.");
            }
            for (const [index, entry] of (params.seed_files as unknown[]).entries()) {
              const name = typeof (entry as any)?.name === "string" ? (entry as any).name.trim() : "";
              const content = typeof (entry as any)?.content === "string" ? (entry as any).content : "";
              // oxlint-disable-next-line no-control-regex -- a NUL or separator in the name is what this rejects.
              if (!name || name !== path.basename(name) || name.startsWith(".") || /[\\/\0]/.test(name)) {
                return err(
                  "invalid_seed_file",
                  `seed_files[${index}].name must be a plain file name (no paths, no dot-prefix).`,
                );
              }
              if (!content.trim()) {
                return err("invalid_seed_file", `seed_files[${index}].content is empty.`);
              }
              if (content.length > 64 * 1024) {
                return err("invalid_seed_file", `seed_files[${index}].content exceeds the 64KB seed limit.`);
              }
              const fileName = /\.[A-Za-z0-9]+$/.test(name) ? name : `${name}.md`;
              // The writer makes memory/inbox/ when it is missing, through no link.
              createIfMissing(`memory/inbox/${fileName}`, content.endsWith("\n") ? content : content + "\n");
            }
          }
        } else if (Array.isArray(params.seed_files) && params.seed_files.length > 0) {
          // A healthy registered refresh performs no filesystem writes; say so
          // rather than silently dropping the caller's content.
          skipped.push(
            `seed_files (${params.seed_files.length}) -- refresh never writes; save through the Space's owner instead`,
          );
        }

        // Register in SQLite. fold_project stays ABSENT unless the operator
        // explicitly named one: registerMemorySystem treats explicit null as
        // "clear the binding" (the unbind path), so passing the unset param
        // through as null wiped the slug half of a live binding on every
        // re-create — the half-bound state the attach tool then refused to
        // repair.
        const row = registerMemorySystem({
          slug,
          workspace_path: wsPath,
          system_root: systemRoot,
          ...(foldProject ? { fold_project: foldProject } : {}),
          is_legacy_engram: existingRow?.is_legacy_engram ?? false,
        });
        if (isAgentPrimary) {
          // Primary scope is derived from canonical ownership only. Remove
          // stale links left by the previous generic project-membership model.
          // Links name the space by its registry id, its `memory_id`.
          deleteLinksForEntity("memory", row.memory_id);
        } else if (connectionScope === "global") {
          setGlobalMemoryAccess({
            memoryId: slug,
            enabled: true,
            linkPolicy: linkPolicy as MemoryLinkPolicy,
            confirmGlobalWrite: params.confirm_global_write === true,
          });
        } else {
          for (const projectId of projectIds) {
            setProjectMemoryAccess({
              projectId,
              memoryId: slug,
              linkPolicy: linkPolicy as MemoryLinkPolicy,
            });
          }
        }
        // Sync settings.json values into the row (thresholds, sleep_enabled)
        applySettingsToRow(slug);
        log("create", {
          slug,
          audience,
          workspace: wsPath,
          system_root: systemRoot,
          wrote: wrote.length,
          skipped: skipped.length,
          sleep_enabled: settings.sleep.enabled,
          threshold_files: settings.sleep.threshold_files,
          threshold_minutes: settings.sleep.threshold_minutes,
        });
        emitMemorySystemsUpdated(slug, { action: "create" });

        // Best-effort: EVERY new system gets its own Fold project so it's
        // searchable out of the box — without one the system is INVISIBLE to
        // context_search fan-out, whatever access.json says (live incident
        // 2026-07-04: `random-memories` landed in the shared workspace, the
        // old agent-primary-only guard skipped the attach, and the owner's
        // recall came back empty until a manual memory_system_attach_fold).
        // No-op when Fold isn't configured or the operator named an explicit
        // fold_project; on the refresh path this also heals dead/half
        // bindings. Never fails the create. After the attach, trigger +
        // VERIFY initial indexing: local fold projects get no initial scan at
        // creation and k8s tenants run fold's file watcher off, so without an
        // explicit reindex a re-created system with existing files sits at 0
        // memories forever.
        let foldIndexing: import("./fold-manager.js").MemorySystemIndexOutcome | null = null;
        if (!foldProject) {
          try {
            const { attachFoldToMemorySystem, ensureMemorySystemIndexed } = await import("./fold-manager.js");
            const project = await attachFoldToMemorySystem(slug);
            if (project) {
              foldIndexing = await ensureMemorySystemIndexed(slug, { poll: true, timeoutMs: 15_000 });
              if (foldIndexing.status === "verify_failed" || foldIndexing.status === "error") {
                log("fold-index-verify-failed", { slug, ...foldIndexing });
              }
            }
          } catch (err) {
            // Non-fatal — the memory is fully usable, just not yet searchable
            // (attach later via the UI / fold-api). But LOG the real cause: a
            // silent no-index (Fold unreachable, root_path rejected, slug
            // exhausted) must be diagnosable, not invisible. This catch used to
            // swallow everything, which hid a fold_project=null on forged agents.
            log("fold-auto-attach-failed", { slug, error: err instanceof Error ? err.message : String(err) });
            foldIndexing = {
              status: "error",
              memory_count: null,
              source_files: 0,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }

        // A Space connected to a Project this chat is not in is created
        // correctly and still unreachable from here: context_search follows
        // the chat's Project, so recall refuses at exactly the moment the
        // caller has already trusted the write (shakedown, 2026-08-16, run
        // shakedown-20260816-2000). Project scope now always resolves to this
        // chat's own Project (#629), so the two can only disagree if the chat
        // is moved mid-call; the note is kept as a backstop because the write
        // has already happened by this point and a silent mismatch is the one
        // outcome that must not recur.
        let offProjectNote = "";
        let offProjectFields: Record<string, unknown> = {};
        if (!isAgentPrimary && connectionScope === "project" && sessionKey && projectIds.length > 0) {
          try {
            const chatProjectId = getSessionProjectId(sessionKey);
            if (!projectIds.includes(chatProjectId)) {
              const chatProject = getProject(chatProjectId);
              const targets = projectIds.map((id) => `"${getProject(id)?.name ?? id}"`).join(", ");
              offProjectFields = {
                outside_current_chat_project: true,
                chat_project_id: chatProjectId,
              };
              offProjectNote = ` NOTE: this chat is in project "${chatProject?.name ?? chatProjectId}" while the new Space is connected to project ${targets}, so context_search from THIS chat will not see it. Switch with project_current, or search from a chat in that project.`;
            }
          } catch {
            // The Space is already created and linked; a failed lookup must
            // not turn a successful create into an error.
          }
        }

        // `created` must be honest: a re-call on an existing system writes no
        // files and DROPS the supplied README (seed-once
        // by design) — reporting created:true there let callers believe their
        // config took effect (live incident: player-one-support-kb re-create).
        const createdNow = !existingRow;
        const repairedExisting = !!existingRow && wrote.length > 0;
        // A create that leaves the fold project at 0 while source files exist
        // must be loud — the KB pipeline's whole failure mode was "created
        // fine, indexed nothing, nobody told anyone".
        const indexingFailed = foldIndexing?.status === "verify_failed" || foldIndexing?.status === "error";
        return ok({
          created: createdNow,
          ...(createdNow ? {} : { refreshed_existing: true }),
          ...(repairedExisting ? { repaired_files: [...wrote] } : {}),
          slug,
          system_root: systemRoot,
          wrote,
          skipped,
          audience,
          purpose: row.purpose,
          connection: isAgentPrimary
            ? { scope: "primary", ownerAgentId: primaryOwnerAgentId }
            : connectionScope === "global"
              ? { scope: "global", linkPolicy }
              : { scope: "project", linkPolicy, projectIds },
          ...(foldIndexing ? { fold_indexing: foldIndexing } : {}),
          ...(indexingFailed ? { fold_indexing_error: foldIndexing?.error ?? "fold index verification failed" } : {}),
          ...offProjectFields,
          message:
            (createdNow
              ? `Created memory system "${slug}" at ${systemRoot}. ${wrote.length} files written, ${skipped.length} already existed. Registered in the Memories page.`
              : repairedExisting
                ? `Memory system "${slug}" already exists at ${systemRoot}. Its registry row was refreshed and ${wrote.length} missing scaffold files were repaired; existing files were preserved.`
                : `Memory system "${slug}" ALREADY EXISTS at ${systemRoot} — registry row refreshed, NO files changed, and the README you passed was NOT applied (existing files win). Edit the files on disk (or the Memories page) to change it.`) +
            (indexingFailed
              ? ` WARNING: Fold indexing could not be verified — ${foldIndexing?.error ?? "unknown"}.`
              : foldIndexing?.status === "indexing"
                ? ` Fold is still indexing this system (job ${foldIndexing.job_id ?? "?"}); search finds its content once the pass completes.`
                : "") +
            offProjectNote,
        });
      } catch (e: any) {
        // A link at a name the create would write through comes back with its own code and the file.
        if (e instanceof MemorySpaceRefusal && e.code === MEMORY_SPACE_FILE_UNSAFE) {
          return err("memory_space_file_unsafe", e.message);
        }
        return err("create_failed", e?.message ?? String(e));
      }
    },
  };
}
