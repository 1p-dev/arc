import nodePath from "node:path";
import nodeFs from "node:fs";
import * as nodeOs from "node:os";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { runPass1 } from "../../../flowdown/lib/pass1.js";
import type { ParsedFlow, LintResult } from "../../../flowdown/lib/types.js";
import { formatJSON } from "../../../flowdown/lib/format.js";
import { workspaceGet } from "./workspace-manager.js";
import { getAllAgentProfiles } from "../agent-registry.js";
import { isAgentSandboxed } from "../agent-sandbox.js";
import { listProjectSkills } from "../projects.js";
import {
  resolveActiveProjectId,
  type SkillResolutionContext,
} from "../skill-resolution.js";
import { listTools as listRegisteredTools } from "../tool-registry.js";
import {
  isPathWithinWorkspace,
  requireWorkspacePathAccess,
  type WorkspaceCallerContext,
} from "../workspace-access.js";

/**
 * Known channel kinds the runtime resolves at the channel-plugin layer.
 * Used by R7 to validate `channel:<name>` kind-prefixed tokens. This is
 * a hand-maintained list because channels aren't centrally registered --
 * they're referenced loosely as string ids across the codebase. Extend
 * when a new channel plugin ships.
 */
const KNOWN_CHANNEL_KINDS = [
  "operator",   // resolves through the contacts directory + urgency
  "email",      // IMAP/SMTP, channel-plugin layer
  "telegram",   // Telegram bot
  "whatsapp",   // WhatsApp Business
  "slack",      // Slack
  "web",        // in-app web channel (generic browser delivery)
  "webhook",    // HTTP push
  "session",    // bound LLM session (mediator pattern)
  "contact",    // resolved via contacts directory
];

/**
 * Known service kinds (runtime infrastructure). Hand-maintained for the
 * same reason as channels. Most flows never reference these directly.
 */
const KNOWN_SERVICE_KINDS = [
  "job-runner",  // implicit when a flow uses RUN JOB
];

/**
 * Enumerate all installed skill names visible to the runtime, for R2
 * (skill references valid). Matches the resolution order documented in
 * skill-resolution.ts: workspace-local, role-scoped, global, child, and
 * plugin-bundled skills. Returns lowercase bare names suitable for
 * comparison against `**RUN SKILL:** \`<name>\`` targets. When a project is
 * active, its searchable skills and routed skill-data are both valid exact
 * Flowdown targets. Only the resolved project is inspected.
 *
 * Best-effort: ignores roots that don't exist; never throws.
 */
export async function listInstalledSkillNames(
  workspaceDir: string,
  context: SkillResolutionContext = {},
): Promise<string[]> {
  const seen = new Set<string>();
  const home = nodeOs.homedir();
  const pluginRoot = nodePath.resolve(__dirname, "..", "..", "..");

  const roots = [
    nodePath.join(workspaceDir, "skills"),
    nodePath.join(home, ".openclaw", "skills"),
    nodePath.join(home, ".openclaw", "skill-data"),
    nodePath.join(pluginRoot, "skills"),
    nodePath.join(pluginRoot, "skills-agent"),
    nodePath.join(pluginRoot, "skill-data"),
  ];
  // Also include role-scoped skills dirs (~/.openclaw/skills-<role>/)
  try {
    for (const e of nodeFs.readdirSync(nodePath.join(home, ".openclaw"), { withFileTypes: true })) {
      if (e.isDirectory() && e.name.startsWith("skills-")) {
        roots.push(nodePath.join(home, ".openclaw", e.name));
      }
    }
  } catch { /* no .openclaw dir; nothing to add */ }

  for (const root of roots) {
    let entries: nodeFs.Dirent[];
    try { entries = nodeFs.readdirSync(root, { withFileTypes: true }); }
    catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const skillFile = nodePath.join(root, e.name, "SKILL.md");
      try { if (nodeFs.existsSync(skillFile)) seen.add(e.name.toLowerCase()); }
      catch { /* skip */ }
    }
  }

  const projectId = resolveActiveProjectId(context);
  if (projectId) {
    try {
      for (const skill of await listProjectSkills(projectId)) {
        seen.add(skill.name.toLowerCase());
      }
    } catch {
      // A deleted or temporarily unreadable project must not prevent linting
      // against the remaining workspace and shared catalogue.
    }
  }
  return [...seen];
}

/**
 * Resolve a flow file reference into an absolute filesystem path.
 *
 * Accepts:
 *   - An absolute path ("/home/.../flow.md") - returned as-is
 *   - A workspace-relative path + workspaceId - joined with workspace.localPath
 *   - A raw path that accidentally contains the workspace localPath twice
 *     (the UI path resolution is fragile; we collapse duplicates defensively)
 *   - A raw relative path with no workspaceId - returned as-is (caller
 *     must ensure cwd resolves it)
 *
 * Always returns a path; does not verify the file exists.
 */
export async function resolveFlowPath(
  rawPath: string,
  workspaceId: string | undefined,
): Promise<string> {
  const norm = rawPath.replace(/\\/g, "/");
  if (workspaceId) {
    const ws = await workspaceGet(workspaceId);
    if (ws?.localPath) {
      const local = ws.localPath.replace(/\\/g, "/").replace(/\/+$/, "");
      // Collapse double-joined paths: "<local>/<local>/rest" -> "<local>/rest"
      const doubleJoin = local + "/" + local;
      if (norm.startsWith(doubleJoin + "/") || norm === doubleJoin) {
        return norm.replace(doubleJoin, local);
      }
      // Already absolute and rooted at localPath - use as-is
      if (norm.startsWith(local + "/") || norm === local) {
        return norm;
      }
      // Absolute but not ours - trust the caller
      if (nodePath.isAbsolute(norm)) {
        return norm;
      }
      // Relative - join
      return nodePath.join(local, norm.replace(/^\/+/, ""));
    }
  }
  // No workspaceId: collapse accidental duplicate absolute-in-absolute
  // "/a/b/c/a/b/c/file" where /a/b/c is repeated. Best-effort scan for
  // any path prefix that contains itself twice.
  const dup = findSelfRepeat(norm);
  if (dup) return dup;
  return norm;
}

/**
 * Detect and collapse a path that contains its own prefix twice in a row,
 * e.g. "/home/hh/main/home/hh/main/foo.md" -> "/home/hh/main/foo.md".
 * Returns the collapsed path, or null if no duplication is detected.
 */
function findSelfRepeat(p: string): string | null {
  // Look for any segment prefix that appears twice back-to-back
  for (let i = 1; i < p.length; i++) {
    if (p[i] !== "/") continue;
    const prefix = p.slice(0, i);
    const rest = p.slice(i);
    if (rest.startsWith(prefix + "/")) {
      return prefix + rest.slice(prefix.length);
    }
  }
  return null;
}

export const FlowdownLintInput = {
  type: "object",
  required: ["path"],
  properties: {
    path: {
      type: "string",
      description:
        "Path to a FLOW.md file (V2 layout: `flows/<name>/FLOW.md`), a flow directory, or the parent `flows/` directory to lint every flow. Relative to the workspace root unless absolute.",
    },
    workspaceId: {
      type: "string",
      description: "Optional Workspace id or slug. Relative paths resolve inside it and its project access is enforced.",
    },
    structuralOnly: {
      type: "boolean",
      description:
        "Skip the LLM semantic pass (Pass 2). Defaults to true for tool use.",
    },
    flowsDir: {
      type: "string",
      description:
        "Directory to resolve RUN FLOW references against. Defaults to the parent `flows/` directory for V2 layouts -- i.e. the grandparent of the FLOW.md file.",
    },
  },
};

export async function resolveAgentFlowPath(input: {
  rawPath: string;
  workspaceId?: string;
  workspaceDir: string;
  context: WorkspaceCallerContext;
}): Promise<{ resolved: string; workspaceRoot: string }> {
  const explicitWorkspaceId = input.workspaceId?.trim();
  if (explicitWorkspaceId) {
    const workspace = await workspaceGet(explicitWorkspaceId);
    if (!workspace) throw new Error("workspace_not_found_or_inaccessible");
    const resolved = nodePath.isAbsolute(input.rawPath)
      ? nodePath.resolve(input.rawPath)
      : nodePath.resolve(workspace.localPath, input.rawPath);
    if (!isPathWithinWorkspace(workspace.localPath, resolved)) {
      throw new Error("invalid_workspace_path");
    }
    const access = await requireWorkspacePathAccess(resolved, input.context, "use");
    if (access.workspace.id !== workspace.id) {
      throw new Error("workspace_not_found_or_inaccessible");
    }
    return { resolved, workspaceRoot: workspace.localPath };
  }

  const resolved = nodePath.isAbsolute(input.rawPath)
    ? nodePath.resolve(input.rawPath)
    : nodePath.resolve(input.workspaceDir, input.rawPath);
  if (isPathWithinWorkspace(input.workspaceDir, resolved)) {
    return { resolved, workspaceRoot: input.workspaceDir };
  }
  const access = await requireWorkspacePathAccess(resolved, input.context, "use");
  return { resolved, workspaceRoot: access.workspace.localPath };
}

function findFlowFiles(target: string): string[] {
  // V2 layout only: flows live at `flows/<name>/FLOW.md`. Accept:
  //  - absolute path to a FLOW.md file
  //  - absolute path to a flow directory (resolve to its FLOW.md)
  //  - a parent `flows/` directory (walk for every FLOW.md)
  try {
    const stat = nodeFs.statSync(target, { throwIfNoEntry: false });
    if (!stat) return [];
    if (stat.isFile()) {
      return nodePath.basename(target) === "FLOW.md" ? [target] : [];
    }
    if (stat.isDirectory()) {
      // Directory with FLOW.md directly? Treat as a single flow.
      const direct = nodePath.join(target, "FLOW.md");
      if (nodeFs.existsSync(direct)) return [direct];
      // Otherwise walk subdirectories for FLOW.md files.
      const out: string[] = [];
      const visit = (dir: string) => {
        let entries: nodeFs.Dirent[];
        try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }); }
        catch { return; }
        for (const e of entries) {
          const full = nodePath.join(dir, e.name);
          if (e.isFile() && e.name === "FLOW.md") {
            out.push(full);
          } else if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "scripts" && e.name !== "node_modules") {
            visit(full);
          }
        }
      };
      visit(target);
      return out;
    }
  } catch { /* empty result */ }
  return [];
}

/**
 * Default `flowsDir` for a given FLOW.md file. V2 layout puts every
 * flow at `flows/<name>/FLOW.md`, so the parent-of-parent is the
 * canonical root for RUN FLOW reference resolution. Using `dirname(f)`
 * (the flow's own folder) breaks R1 because sub-flows live as siblings,
 * not as children.
 */
function defaultFlowsDir(file: string): string {
  return nodePath.dirname(nodePath.dirname(file));
}

function lintFile(
  filePath: string,
  flowsDir: string,
  allFlows: ParsedFlow[] | null,
  availableSkillIds: string[] | undefined,
  availableAgentIds: string[] | undefined,
  availableToolIds: string[] | undefined,
  availableChannelIds: string[] | undefined,
  availableServiceIds: string[] | undefined,
): { filename: string; flow: ParsedFlow; pass1Results: LintResult[]; errors: number; warnings: number } {
  const content = nodeFs.readFileSync(filePath, "utf-8");
  const filename = nodePath.basename(filePath);
  const flow = parseFlow(content, filename);
  const pass1Results = runPass1(flow, {
    flowsDir,
    allFlows: allFlows ?? undefined,
    filePath,
    rawContent: content,
    availableSkillIds,
    availableAgentIds,
    availableToolIds,
    availableChannelIds,
    availableServiceIds,
  });
  const all = pass1Results;
  return {
    filename,
    flow,
    pass1Results,
    errors: all.filter((r) => r.status === "error").length,
    warnings: all.filter((r) => r.status === "warning").length,
  };
}

export function createFlowdownLintTool(
  workspaceDir: string,
  agentId?: string,
  registrationSessionKey?: string,
  callerContext: WorkspaceCallerContext = {
    agentId,
    sessionKey: registrationSessionKey,
  },
) {
  return {
    name: "flowdown_lint",
    label: "Flowdown Lint",
    description:
      "Validate a Flowdown (.flow.md) file against the Flowdown spec. " +
      "Returns structural lint results: missing sections, bad GOTOs, unreachable steps, " +
      "error coverage gaps, circular references, and style issues.",
    parameters: FlowdownLintInput,
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      const rawPath = params.path as string;
      if (!rawPath) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "missing_path", message: "path parameter is required" }) }] };
      }

      let resolved: string;
      let skillWorkspaceDir = workspaceDir;
      let flowsDir: string | undefined;
      try {
        const target = await resolveAgentFlowPath({
          rawPath,
          workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
          workspaceDir,
          context: callerContext,
        });
        resolved = target.resolved;
        skillWorkspaceDir = target.workspaceRoot;
        if (typeof params.flowsDir === "string" && params.flowsDir.trim()) {
          flowsDir = (await resolveAgentFlowPath({
            rawPath: params.flowsDir,
            workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
            workspaceDir,
            context: callerContext,
          })).resolved;
        }
      } catch (error) {
        return { content: [{ type: "text", text: JSON.stringify({
          error: "workspace_access_failed",
          message: (error as Error).message,
        }) }] };
      }

      const files = findFlowFiles(resolved);
      if (files.length === 0) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `No .flow.md files found at "${rawPath}"` }) }] };
      }

      let allFlows: ParsedFlow[] | null = null;
      if (files.length > 1) {
        allFlows = files.map((f) => parseFlow(nodeFs.readFileSync(f, "utf-8"), nodePath.basename(f)));
      }

      // R2 + R6 + R7: catalogs of skills / agents / tools / channels /
      // services the runtime knows about. Computed once per tool
      // invocation; cheap.
      const sessionKey = typeof ctx?.sessionKey === "string"
        ? ctx.sessionKey
        : registrationSessionKey;
      const availableSkillIds = await listInstalledSkillNames(skillWorkspaceDir, {
        sessionKey,
        workspaceDir: skillWorkspaceDir,
        agentId,
        sandbox: agentId ? isAgentSandboxed(agentId) : false,
      });
      const availableAgentIds = getAllAgentProfiles().map((p) => p.agentId);
      const availableToolIds = listRegisteredTools().map((t) => t.name);
      const availableChannelIds = KNOWN_CHANNEL_KINDS;
      const availableServiceIds = KNOWN_SERVICE_KINDS;

      const results = files.map((f) =>
        lintFile(f, flowsDir || defaultFlowsDir(f), allFlows, availableSkillIds, availableAgentIds, availableToolIds, availableChannelIds, availableServiceIds),
      );

      const output = results.length === 1
        ? formatJSON(results[0].filename, results[0].flow, results[0].pass1Results, null)
        : results.map((r) => formatJSON(r.filename, r.flow, r.pass1Results, null));

      return { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] };
    },
  };
}

/**
 * Gateway method handler for flowdown.lint -- called by the UI.
 * Accepts either an absolute path or a workspace-relative path plus
 * workspaceId. Tolerant of accidentally double-joined paths (if the
 * caller sent an absolute path that was then joined again, collapse it).
 */
export async function handleFlowdownLint({ params, respond }: any) {
  const rawPath = params?.path as string | undefined;
  const workspaceId = params?.workspaceId as string | undefined;
  const projectId = typeof params?.projectId === "string"
    ? params.projectId.trim() || undefined
    : undefined;
  if (!rawPath) return respond(false, { error: "missing_path" });

  const resolved = await resolveFlowPath(rawPath, workspaceId);
  const flowsDir = (params.flowsDir as string | undefined) || undefined;

  const files = findFlowFiles(resolved);
  if (files.length === 0) return respond(false, { error: "not_found", message: `No .flow.md files at "${resolved}"` });

  let allFlows: ParsedFlow[] | null = null;
  if (files.length > 1) {
    allFlows = files.map((f) => parseFlow(nodeFs.readFileSync(f, "utf-8"), nodePath.basename(f)));
  }

  // R2 + R6: needs installed skills + registered agents. Workspace dir
  // for skill enumeration is the workspace localPath if we have one;
  // otherwise the dirname of the first flow file (two levels up from
  // FLOW.md).
  let skillSearchRoot = nodePath.dirname(nodePath.dirname(files[0]));
  if (workspaceId) {
    try {
      const ws = await workspaceGet(workspaceId);
      if (ws?.localPath) skillSearchRoot = ws.localPath;
    } catch { /* fall back to derived */ }
  }
  const availableSkillIds = await listInstalledSkillNames(skillSearchRoot, { projectId });
  const availableAgentIds = getAllAgentProfiles().map((p) => p.agentId);
  const availableToolIds = listRegisteredTools().map((t) => t.name);
  const availableChannelIds = KNOWN_CHANNEL_KINDS;
  const availableServiceIds = KNOWN_SERVICE_KINDS;

  const results = files.map((f) =>
    lintFile(f, flowsDir || defaultFlowsDir(f), allFlows, availableSkillIds, availableAgentIds, availableToolIds, availableChannelIds, availableServiceIds),
  );

  const output = results.length === 1
    ? formatJSON(results[0].filename, results[0].flow, results[0].pass1Results, null)
    : results.map((r) => formatJSON(r.filename, r.flow, r.pass1Results, null));

  respond(true, output);
}
