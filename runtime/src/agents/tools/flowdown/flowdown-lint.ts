import nodeFs from "node:fs";
import nodePath from "node:path";
import { isAgentJailed } from "../../../agents/policy/local-resource-principal.js";
import { getAllAgentProfiles } from "../../../agents/registry/profiles.js";
import { FLOWDOWN_LINT_ROUTING_SCOPE } from "../../../agents/routing/needs.js";
import { resolveActiveProjectId, type SkillResolutionContext } from "../../../agents/skills/resolution.js";
import { isWithin } from "../../../canon/paths.js";
import {
  playerOneConfigHomePath as configHomePath,
  resolvePlayerOneConfigHome as getConfigHome,
  resolvePlayerOneManagedSkillsDir,
} from "../../../canon/paths.js";
import { inspectFlowdownOperatorPreflight } from "../../../flowdown/builds/operator-preflight.js";
import {
  completeFlowdownSemanticLint,
  inspectCurrentFlowdownSemanticLint,
  startFlowdownSemanticLint,
  type FlowdownSemanticLintRecord,
  type FlowdownSemanticLintStatus,
} from "../../../flowdown/builds/semantic-lint-registry.js";
import { formatJSON } from "../../../flowdown/lib/format.js";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { runPass1 } from "../../../flowdown/lib/pass1.js";
import { buildPass2SystemPrompt, parsePass2Response } from "../../../flowdown/lib/pass2.js";
import type { ParsedFlow, LintResult } from "../../../flowdown/lib/types.js";
import { resolveWorkspaceIdForLocalPathSync } from "../../../jobs/model/coordination-context.js";
import type { PluginRuntime } from "../../../plugins/runtime/types.js";
import { listProjectSkills } from "../../../projects/skills-store.js";
import {
  isPathWithinWorkspace,
  requireWorkspacePathAccess,
  splitWorkspaceRefusal,
  type WorkspaceCallerContext,
} from "../../../workspaces/access.js";
import { workspaceGet } from "../../../workspaces/manager.js";
import { listTools as listRegisteredTools } from "../registry/catalog.js";

type FlowdownLintRuntime = Pick<PluginRuntime, "preparedAgentTask">;

/**
 * Known channel kinds the runtime resolves at the channel-plugin layer.
 * Used by R7 to validate `channel:<name>` kind-prefixed tokens. This is
 * a hand-maintained list because channels aren't centrally registered --
 * they're referenced loosely as string ids across the codebase. Extend
 * when a new channel plugin ships.
 */
const KNOWN_CHANNEL_KINDS = [
  "operator", // resolves through the contacts directory + urgency
  "email", // IMAP/SMTP, channel-plugin layer
  "telegram", // Telegram bot
  "whatsapp", // WhatsApp Business
  "slack", // Slack
  "web", // in-app web channel (generic browser delivery)
  "webhook", // HTTP push
  "session", // bound LLM session (mediator pattern)
  "contact", // resolved via contacts directory
];

/**
 * Known service kinds (runtime infrastructure). Hand-maintained for the
 * same reason as channels. Most flows never reference these directly.
 */
const KNOWN_SERVICE_KINDS = [
  "job-runner", // implicit when a flow uses RUN JOB
];

/**
 * Enumerate all installed skill names visible to the runtime, for R2
 * (skill references valid). Matches the resolution order documented in
 * the runtime skill resolver: workspace-local, role-scoped, global, child, and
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

  // The plugin's three bundled trees are SYNCED into the config home
  // (agents/skills/sync.ts), so they are read from there. This used to derive a
  // `pluginRoot` from `__dirname` and join the same three names onto it, which
  // reached nothing it does not already reach: on a real install that
  // expression resolved to the config home itself, so all three duplicated the
  // entries below and the `skills-*` sweep; from source or from the bundle it
  // resolved above the repository and matched nothing at all. Named explicitly
  // now, so the set does not depend on where this file happens to sit --
  // which it must not, since the file no longer sits in the plugin.
  const roots = [
    nodePath.join(workspaceDir, "skills"),
    resolvePlayerOneManagedSkillsDir(),
    configHomePath("skills-agent"),
    configHomePath("skill-data"),
  ];
  // Also include role-scoped skills dirs (~/.1p/skills-<role>/)
  try {
    for (const e of nodeFs.readdirSync(getConfigHome(), { withFileTypes: true })) {
      if (e.isDirectory() && e.name.startsWith("skills-")) {
        roots.push(configHomePath(e.name));
      }
    }
  } catch {
    /* no .1p dir; nothing to add */
  }

  for (const root of roots) {
    let entries: nodeFs.Dirent[];
    try {
      entries = nodeFs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) {
        continue;
      }
      const skillFile = nodePath.join(root, e.name, "SKILL.md");
      try {
        if (nodeFs.existsSync(skillFile)) {
          seen.add(e.name.toLowerCase());
        }
      } catch {
        /* skip */
      }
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
export async function resolveFlowPath(rawPath: string, workspaceId: string | undefined): Promise<string> {
  const norm = rawPath.replace(/\\/g, "/");
  if (workspaceId) {
    const ws = await workspaceGet(workspaceId);
    if (ws?.localPath) {
      const local = ws.localPath.replace(/\\/g, "/").replace(/\/+$/, "");
      // Collapse double-joined paths: "<local>/<local>/rest" -> "<local>/rest"
      const doubleJoin = local + "/" + local;
      // path-comparison-allow: `doubleJoin` is built from `norm`'s own
      // workspace prefix repeated; this is string surgery on one path, not a
      // comparison between two routes.
      if (norm.startsWith(doubleJoin + "/") || norm === doubleJoin) {
        return norm.replace(doubleJoin, local);
      }
      // Already absolute and rooted at localPath - use as-is. Through the
      // canon API: `local` is the PERSISTED `workspaces.localPath` and `norm`
      // is a path the UI or model supplied, which may be spelled through the
      // resolver.
      if (isWithin(local, norm)) {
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
  if (dup) {
    return dup;
  }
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
    if (p[i] !== "/") {
      continue;
    }
    const prefix = p.slice(0, i);
    const rest = p.slice(i);
    // path-comparison-allow: a self-repeat scan -- both sides are slices of
    // the SAME string.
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
      description:
        "Optional Workspace id or slug. Relative paths resolve inside it and its project access is enforced.",
    },
    flowsDir: {
      type: "string",
      description:
        "Directory to resolve RUN FLOW references against. Defaults to the parent `flows/` directory for V2 layouts -- i.e. the grandparent of the FLOW.md file.",
    },
  },
};

/**
 * A refusal from `resolveAgentFlowPath`, carrying the machine code and the
 * sentence a model reads as separate fields.
 *
 * `flowdown_lint`, `flowdown_check_readiness` and `flowdown_check_capabilities`
 * all answer `workspace_access_failed` with this error's `message` verbatim, so
 * whatever is thrown here is what the caller reads. A bare
 * `workspace_not_found_or_inaccessible` names no recovering action, and the one
 * refusal that did carry prose arrived with the code glued to the front of it:
 * `workspace_owned_by_another_agent: 'Wanda' is agent wanda's private
 * workspace`. A tool refusal is a routing decision, because a model is reading
 * it (dev-skills/router-coding), and one layer owns each sentence
 * (engram/concepts/decisions/capitalised-message-family.md).
 *
 * So: the sentences for the refusals THIS function decides are written here,
 * and a refusal that bubbles up from `runtime/src/workspaces/access.ts` has its
 * own `code: sentence` form split into these two fields, never rewritten.
 */
export class FlowPathAccessError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FlowPathAccessError";
    this.code = code;
  }
}

/**
 * Re-throw a workspace-layer refusal with its code and its sentence separated.
 * The split itself belongs to the layer that composes the form, so this only
 * adapts the result to the error type these tools throw -- the words are never
 * rewritten here.
 *
 * Exported for the sibling tools that catch what `resolveAgentFlowPath` throws
 * and report it: a `FlowPathAccessError` already carries both fields, and
 * splitting its message again would lose the specific code for the generic one.
 */
export function asFlowPathAccessError(error: unknown): FlowPathAccessError {
  if (error instanceof FlowPathAccessError) {
    return error;
  }
  const { code, message } = splitWorkspaceRefusal(error);
  return new FlowPathAccessError(code, message);
}

export async function resolveAgentFlowPath(input: {
  rawPath: string;
  workspaceId?: string;
  workspaceDir: string;
  context: WorkspaceCallerContext;
}): Promise<{ resolved: string; workspaceRoot: string }> {
  const explicitWorkspaceId = input.workspaceId?.trim();
  if (explicitWorkspaceId) {
    const workspace = await workspaceGet(explicitWorkspaceId);
    if (!workspace) {
      throw new FlowPathAccessError(
        "workspace_not_found_or_inaccessible",
        `No Workspace called "${explicitWorkspaceId}" is visible from here. List the ones you can reach with \`workspace_list\`, or drop the workspaceId to use this agent's own Workspace.`,
      );
    }
    const resolved = nodePath.isAbsolute(input.rawPath)
      ? nodePath.resolve(input.rawPath)
      : nodePath.resolve(workspace.localPath, input.rawPath);
    if (!isPathWithinWorkspace(workspace.localPath, resolved)) {
      throw new FlowPathAccessError(
        "invalid_workspace_path",
        `"${input.rawPath}" resolves outside Workspace "${explicitWorkspaceId}", and a flow is only read from inside the Workspace it was asked for. Give a path relative to that Workspace's root.`,
      );
    }
    let access: Awaited<ReturnType<typeof requireWorkspacePathAccess>>;
    try {
      access = await requireWorkspacePathAccess(resolved, input.context, "use");
    } catch (error) {
      throw asFlowPathAccessError(error);
    }
    if (access.workspace.id !== workspace.id) {
      throw new FlowPathAccessError(
        "workspace_not_found_or_inaccessible",
        `"${input.rawPath}" is inside Workspace "${access.workspace.name || access.workspace.slug || access.workspace.id}", not the "${explicitWorkspaceId}" it was asked for. Name that Workspace instead, or give a path inside "${explicitWorkspaceId}".`,
      );
    }
    return { resolved, workspaceRoot: workspace.localPath };
  }

  const resolved = nodePath.isAbsolute(input.rawPath)
    ? nodePath.resolve(input.rawPath)
    : nodePath.resolve(input.workspaceDir, input.rawPath);
  if (isPathWithinWorkspace(input.workspaceDir, resolved)) {
    return { resolved, workspaceRoot: input.workspaceDir };
  }
  try {
    const access = await requireWorkspacePathAccess(resolved, input.context, "use");
    return { resolved, workspaceRoot: access.workspace.localPath };
  } catch (error) {
    throw asFlowPathAccessError(error);
  }
}

function findFlowFiles(target: string): string[] {
  // V2 layout only: flows live at `flows/<name>/FLOW.md`. Accept:
  //  - absolute path to a FLOW.md file
  //  - absolute path to a flow directory (resolve to its FLOW.md)
  //  - a parent `flows/` directory (walk for every FLOW.md)
  try {
    const stat = nodeFs.statSync(target, { throwIfNoEntry: false });
    if (!stat) {
      return [];
    }
    if (stat.isFile()) {
      return nodePath.basename(target) === "FLOW.md" ? [target] : [];
    }
    if (stat.isDirectory()) {
      // Directory with FLOW.md directly? Treat as a single flow.
      const direct = nodePath.join(target, "FLOW.md");
      if (nodeFs.existsSync(direct)) {
        return [direct];
      }
      // Otherwise walk subdirectories for FLOW.md files.
      const out: string[] = [];
      const visit = (dir: string) => {
        let entries: nodeFs.Dirent[];
        try {
          entries = nodeFs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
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
  } catch {
    /* empty result */
  }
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
): {
  filename: string;
  flow: ParsedFlow;
  pass1Results: LintResult[];
  errors: number;
  warnings: number;
} {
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

function semanticStatus(results: LintResult[]): Exclude<FlowdownSemanticLintStatus, "pending"> {
  if (results.some((result) => result.rule === "Z1" && (result.status === "error" || result.status === "warning"))) {
    return "incomplete";
  }
  const flowRuleResults = results.filter((result) => result.rule !== "Z1");
  if (flowRuleResults.some((result) => result.status === "error")) {
    return "fail";
  }
  if (flowRuleResults.some((result) => result.status === "skip")) {
    return "incomplete";
  }
  return "pass";
}

function mergeSemanticResults(primary: LintResult[], challenge: LintResult[]): LintResult[] {
  const ruleOrder = [...new Set([...primary, ...challenge].map((result) => result.rule))];
  return ruleOrder.flatMap((rule) => {
    const candidates = [...primary, ...challenge].filter((result) => result.rule === rule);
    const findings = candidates.filter((result) => result.status !== "pass");
    if (findings.length === 0) {
      return candidates.slice(0, 1);
    }
    const seen = new Set<string>();
    return findings.filter((result) => {
      const key = [result.status, result.step ?? "", result.message].join("\u0000");
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  });
}

function combinedSemanticStatus(
  primary: LintResult[],
  challenge: LintResult[],
): Exclude<FlowdownSemanticLintStatus, "pending"> {
  const statuses = new Set([semanticStatus(primary), semanticStatus(challenge)]);
  if (statuses.has("incomplete")) {
    return "incomplete";
  }
  if (statuses.has("fail")) {
    return "fail";
  }
  return "pass";
}

function semanticResultOutput(input: {
  filename: string;
  flow: ParsedFlow;
  pass1Results: LintResult[];
  record: FlowdownSemanticLintRecord;
}) {
  const output = formatJSON(input.filename, input.flow, input.pass1Results, input.record.results) as unknown as Record<
    string,
    unknown
  >;
  return {
    ...output,
    semanticLint: {
      id: input.record.id,
      status: input.record.status,
      sourceHash: input.record.sourceHash,
      reviewHash: input.record.reviewHash,
      error: input.record.error,
    },
    ...(input.record.status === "pending"
      ? { result: "PENDING" }
      : input.record.status === "incomplete"
        ? { result: "INCOMPLETE" }
        : {}),
  };
}

function startSemanticLintTask(input: {
  runtime: FlowdownLintRuntime;
  targetSessionKey: string;
  filename: string;
  flow: ParsedFlow;
  pass1Results: LintResult[];
  record: FlowdownSemanticLintRecord;
}): { taskId: string; hiddenSessionKey: string } {
  const prompt = buildPass2SystemPrompt(input.pass1Results).systemPrompt;
  const attachments = () => [
    {
      name: "FLOW.md",
      loadText: () => {
        const content = nodeFs.readFileSync(input.record.flowPath, "utf8");
        const current = inspectFlowdownOperatorPreflight(input.record.flowPath, content);
        if (current.sourceHash !== input.record.sourceHash || current.reviewHash !== input.record.reviewHash) {
          throw new Error("semantic_lint_source_changed_before_review");
        }
        return content;
      },
    },
    {
      name: "REVIEW.md",
      loadText: () => {
        const flowContent = nodeFs.readFileSync(input.record.flowPath, "utf8");
        const current = inspectFlowdownOperatorPreflight(input.record.flowPath, flowContent);
        if (current.sourceHash !== input.record.sourceHash || current.reviewHash !== input.record.reviewHash) {
          throw new Error("semantic_lint_source_changed_before_review");
        }
        const reviewPath = nodePath.join(nodePath.dirname(input.record.flowPath), "REVIEW.md");
        return nodeFs.existsSync(reviewPath) ? nodeFs.readFileSync(reviewPath, "utf8") : "(no REVIEW.md exists)";
      },
    },
    { name: "PASS-1.json", text: JSON.stringify(input.pass1Results) },
  ];
  const prepare = (record: FlowdownSemanticLintRecord) => ({
    text: [
      "Flowdown semantic lint completed. Continue the build-chat lint step from this result.",
      JSON.stringify(semanticResultOutput({ ...input, record }), null, 2),
    ].join("\n\n"),
    severity:
      record.status === "fail"
        ? ("error" as const)
        : record.status === "incomplete"
          ? ("warn" as const)
          : ("info" as const),
    data: {
      semanticLintId: record.id,
      semanticStatus: record.status,
      sourceHash: record.sourceHash,
      reviewHash: record.reviewHash,
    },
  });

  let challengeResults: LintResult[] | null = null;
  let challengeError: string | null = null;
  // Both passes run under the lint's own routing scope, so an operator rule on it routes them and, with none, they
  // run on the default chain rather than the passthrough capability route (FLOWDOWN_LINT_ROUTING_SCOPE).
  const challengePromise = input.runtime.preparedAgentTask
    .run({
      taskId: `${input.record.id}-challenge`,
      targetSessionKey: input.targetSessionKey,
      sourceTool: "flowdown_lint",
      idempotencyKey: `flowdown-lint:${input.record.id}:challenge`,
      agentId: "passthrough",
      routingScope: FLOWDOWN_LINT_ROUTING_SCOPE,
      suppressResultDelivery: true,
      prompt: `${prompt}\n\nPerform an independent challenge review of the attached FLOW.md, REVIEW.md and PASS-1.json. Evaluate the rules in reverse order, try to falsify a pass with concrete source evidence, and return only the required lint result lines. Do not assume that a problem exists.`,
      attachments: attachments(),
      prepareResult: ({ text }) => {
        challengeResults = parsePass2Response(text);
        return { text: "Independent semantic review collected." };
      },
      prepareError: ({ error }) => {
        challengeError = error instanceof Error ? error.message : String(error);
        return {
          text: "Independent semantic review could not complete.",
          severity: "warn" as const,
        };
      },
    })
    .catch((error) => {
      challengeError = error instanceof Error ? error.message : String(error);
    });

  return input.runtime.preparedAgentTask.start({
    taskId: input.record.id,
    targetSessionKey: input.targetSessionKey,
    sourceTool: "flowdown_lint",
    idempotencyKey: `flowdown-lint:${input.record.id}:primary`,
    agentId: "passthrough",
    routingScope: FLOWDOWN_LINT_ROUTING_SCOPE,
    prompt: `${prompt}\n\nInspect the attached FLOW.md, REVIEW.md and PASS-1.json. Evaluate every rule in the listed order, test each proposed pass against the source, and return only the required lint result lines.`,
    attachments: attachments(),
    prepareResult: async ({ text }) => {
      const primaryResults = parsePass2Response(text);
      await challengePromise;
      const results = challengeResults ? mergeSemanticResults(primaryResults, challengeResults) : primaryResults;
      const status = challengeResults ? combinedSemanticStatus(primaryResults, challengeResults) : "incomplete";
      const error = challengeResults ? null : challengeError || "semantic_lint_challenge_result_missing";
      const completedAt = Date.now();
      completeFlowdownSemanticLint({
        id: input.record.id,
        status,
        results,
        error,
        now: completedAt,
      });
      return prepare({ ...input.record, status, results, error, completedAt });
    },
    prepareError: ({ error }) => {
      const message = error instanceof Error ? error.message : String(error);
      const completedAt = Date.now();
      completeFlowdownSemanticLint({
        id: input.record.id,
        status: "incomplete",
        error: message,
        now: completedAt,
      });
      return prepare({ ...input.record, status: "incomplete", error: message, completedAt });
    },
  });
}

export function createFlowdownLintTool(
  workspaceDir: string,
  agentId?: string,
  registrationSessionKey?: string,
  callerContext: WorkspaceCallerContext = {
    agentId,
    sessionKey: registrationSessionKey,
  },
  getRuntime?: () => FlowdownLintRuntime,
) {
  return {
    name: "flowdown_lint",
    label: "Flowdown Lint",
    description:
      "Validate a Flowdown FLOW.md and sibling REVIEW.md. Pass 1 returns immediately. " +
      "When structural checks have no errors, two independent semantic reviews run in parallel " +
      "through hidden tool-less passthrough sessions; the stricter combined result returns to this chat. " +
      "A PENDING result includes the live hidden session key for optional progress inspection. " +
      "PENDING, INCOMPLETE or skipped semantic lint is not a pass and cannot authorise compilation. " +
      "If the gateway restarts while Pass 2 is pending, resume by calling flowdown_lint again for the same path; start the lint again from scratch.",
    parameters: FlowdownLintInput,
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      const rawPath = params.path as string;
      if (!rawPath) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "missing_path",
                message: "path parameter is required",
              }),
            },
          ],
        };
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
          flowsDir = (
            await resolveAgentFlowPath({
              rawPath: params.flowsDir,
              workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
              workspaceDir,
              context: callerContext,
            })
          ).resolved;
        }
      } catch (error) {
        const refusal = asFlowPathAccessError(error);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "workspace_access_failed",
                code: refusal.code,
                message: refusal.message,
              }),
            },
          ],
        };
      }

      const files = findFlowFiles(resolved);
      if (files.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "not_found",
                message: `No .flow.md files found at "${rawPath}"`,
              }),
            },
          ],
        };
      }

      let allFlows: ParsedFlow[] | null = null;
      if (files.length > 1) {
        allFlows = files.map((f) => parseFlow(nodeFs.readFileSync(f, "utf-8"), nodePath.basename(f)));
      }

      // R2 + R6 + R7: catalogs of skills / agents / tools / channels /
      // services the runtime knows about. Computed once per tool
      // invocation; cheap.
      const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : registrationSessionKey;
      const availableSkillIds = await listInstalledSkillNames(skillWorkspaceDir, {
        sessionKey,
        workspaceDir: skillWorkspaceDir,
        agentId,
        sandbox: agentId ? isAgentJailed(agentId) : false,
      });
      const availableAgentIds = getAllAgentProfiles().map((p) => p.agentId);
      const availableToolIds = listRegisteredTools().map((t) => t.name);
      const availableChannelIds = KNOWN_CHANNEL_KINDS;
      const availableServiceIds = KNOWN_SERVICE_KINDS;

      const results = files.map((f) =>
        lintFile(
          f,
          flowsDir || defaultFlowsDir(f),
          allFlows,
          availableSkillIds,
          availableAgentIds,
          availableToolIds,
          availableChannelIds,
          availableServiceIds,
        ),
      );

      const workspaceId =
        resolveWorkspaceIdForLocalPathSync(skillWorkspaceDir) ??
        (typeof params.workspaceId === "string" ? params.workspaceId.trim() : "");
      const output = results.map((result, index) => {
        const filePath = files[index];
        const base = formatJSON(result.filename, result.flow, result.pass1Results, null) as unknown as Record<
          string,
          unknown
        >;
        if (result.pass1Results.some((entry) => entry.status === "error")) {
          return {
            ...base,
            pass2: { results: [], skipped: true, status: "blocked" },
            semanticLint: { status: "blocked", reason: "structural_errors" },
            result: "FAIL",
          };
        }
        const preflight = inspectFlowdownOperatorPreflight(filePath, nodeFs.readFileSync(filePath, "utf8"));
        const current = inspectCurrentFlowdownSemanticLint({
          sourceHash: preflight.sourceHash,
          reviewHash: preflight.reviewHash,
          flowPath: filePath,
          workspaceId,
        });
        if (current.id && current.status !== "incomplete") {
          return semanticResultOutput({
            filename: result.filename,
            flow: result.flow,
            pass1Results: result.pass1Results,
            record: current,
          });
        }
        const runtime = sessionKey?.trim() ? getRuntime?.() : undefined;
        // `runtime.preparedAgentTask` is checked as well as `runtime` itself: a
        // runtime object that is missing it is not a usable runtime, and reading
        // through it threw an unhandled TypeError at this compile gate for every
        // lint call between the chunk-23 flip and 2026-08-31. A gate refuses BY
        // NAME; it never throws a property read at the caller.
        if (!runtime || !sessionKey?.trim() || !runtime.preparedAgentTask) {
          const reason = !runtime
            ? "passthrough_runtime_unavailable"
            : !sessionKey?.trim()
              ? "calling_session_unavailable"
              : "passthrough_prepared_task_unavailable";
          return {
            ...base,
            pass2: { results: [], skipped: true, status: "incomplete" },
            semanticLint: {
              status: "incomplete",
              reason,
              message:
                reason === "passthrough_prepared_task_unavailable"
                  ? "The gateway runtime this tool was given cannot start a prepared passthrough task, so the semantic review cannot run. This is a gateway wiring fault, not something this flow can fix: report it. Compilation is not authorised."
                  : "The semantic review could not be started, so this lint does not authorise compilation.",
              sourceHash: preflight.sourceHash,
              reviewHash: preflight.reviewHash,
            },
            result: "INCOMPLETE",
          };
        }
        const record = startFlowdownSemanticLint({
          sourceHash: preflight.sourceHash,
          reviewHash: preflight.reviewHash,
          flowPath: filePath,
          workspaceId,
        });
        // The record is inserted `pending` BEFORE the task starts, so a throw in
        // between leaves a row that every later call reports as PENDING for work
        // that was never dispatched -- a gate that can never resolve, and the
        // reason the wiring fault above read as "intermittent, retry clears it".
        // Close the record on the way out instead.
        let started: { taskId: string; hiddenSessionKey: string };
        try {
          started = startSemanticLintTask({
            runtime,
            targetSessionKey: sessionKey,
            filename: result.filename,
            flow: result.flow,
            pass1Results: result.pass1Results,
            record,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          completeFlowdownSemanticLint({ id: record.id, status: "incomplete", error: message });
          return {
            ...base,
            pass2: { results: [], skipped: true, status: "incomplete" },
            semanticLint: {
              id: record.id,
              status: "incomplete",
              reason: "semantic_lint_task_start_failed",
              error: message,
              message:
                "The semantic review could not be started. Nothing is running, so waiting will not help; call flowdown_lint again for this path, and report the error above if it repeats. Compilation is not authorised.",
              sourceHash: record.sourceHash,
              reviewHash: record.reviewHash,
            },
            result: "INCOMPLETE",
          };
        }
        return {
          ...base,
          pass2: { results: [], skipped: false, status: "pending" },
          semanticLint: {
            id: record.id,
            hiddenSessionKey: started.hiddenSessionKey,
            status: "pending",
            sourceHash: record.sourceHash,
            reviewHash: record.reviewHash,
          },
          result: "PENDING",
          message:
            "The quick checks passed. Two independent meaning checks are running in parallel; their combined result will return to this chat. " +
            "The live progress session is identified by semanticLint.hiddenSessionKey. If the gateway restarts before that result arrives, resume by calling flowdown_lint again for this same path; start the lint again from scratch.",
        };
      });

      const finalOutput = output.length === 1 ? output[0] : output;
      return { content: [{ type: "text", text: JSON.stringify(finalOutput, null, 2) }] };
    },
  };
}

/**
 * Runtime method handler for flowdown.lint -- called by the UI.
 * Accepts either an absolute path or a workspace-relative path plus
 * workspaceId. Tolerant of accidentally double-joined paths (if the
 * caller sent an absolute path that was then joined again, collapse it).
 */
export async function handleFlowdownLint({ params, respond }: any) {
  const rawPath = params?.path as string | undefined;
  const workspaceId = params?.workspaceId as string | undefined;
  const projectId = typeof params?.projectId === "string" ? params.projectId.trim() || undefined : undefined;
  if (!rawPath) {
    return respond(false, { error: "missing_path" });
  }

  const resolved = await resolveFlowPath(rawPath, workspaceId);
  const flowsDir = (params.flowsDir as string | undefined) || undefined;

  const files = findFlowFiles(resolved);
  if (files.length === 0) {
    return respond(false, { error: "not_found", message: `No .flow.md files at "${resolved}"` });
  }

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
      if (ws?.localPath) {
        skillSearchRoot = ws.localPath;
      }
    } catch {
      /* fall back to derived */
    }
  }
  const availableSkillIds = await listInstalledSkillNames(skillSearchRoot, { projectId });
  const availableAgentIds = getAllAgentProfiles().map((p) => p.agentId);
  const availableToolIds = listRegisteredTools().map((t) => t.name);
  const availableChannelIds = KNOWN_CHANNEL_KINDS;
  const availableServiceIds = KNOWN_SERVICE_KINDS;

  const results = files.map((f) =>
    lintFile(
      f,
      flowsDir || defaultFlowsDir(f),
      allFlows,
      availableSkillIds,
      availableAgentIds,
      availableToolIds,
      availableChannelIds,
      availableServiceIds,
    ),
  );

  const output =
    results.length === 1
      ? formatJSON(results[0].filename, results[0].flow, results[0].pass1Results, null)
      : results.map((r) => formatJSON(r.filename, r.flow, r.pass1Results, null));

  respond(true, output);
}
