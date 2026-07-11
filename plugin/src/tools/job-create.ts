import { randomUUID } from "crypto";
import * as path from "path";
import { JobCreateInput, COORDINATOR_AGENT_ID } from "../tool-schemas.js";
import { listJobs, saveJob, insertRun, saveTasks, appendActivity, buildActivity } from "../registry.js";
import { initLocalWorkspace, jobDirInWorkspace } from "../workspace.js";
import { ensureDefaultWorkspace } from "./workspace-manager.js";
import { resolveWorkspaceIdForLocalPathSync } from "../coordination-context.js";
import type { Job, Run, Task, SandboxConfig, WorkspaceRef } from "../types.js";
import { linkEntity } from "../projects.js";
import { resolveCreationProjectIds } from "./project-context.js";

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function toSlug(value: string): string {
  const normalized = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const slug = normalized
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "job";
}

function looksLikeSlugOrId(value: string): boolean {
  return /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(value) || /[0-9a-f]{8,}/i.test(value);
}

function toTitleCase(value: string): string {
  return value
    .split(" ")
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

function humanTitleFromSlug(slug: string): string {
  const parts = slug
    .split("-")
    .filter((part) => part.length > 0 && !/^\d{8,}$/.test(part));
  if (parts.length === 0) return "Untitled Job";
  return toTitleCase(parts.slice(0, 8).join(" "));
}

function clipText(value: string, max: number): string {
  if (value.length <= max) return value;
  const clipped = value.slice(0, max);
  const boundary = Math.max(clipped.lastIndexOf(". "), clipped.lastIndexOf(", "), clipped.lastIndexOf(" "));
  const cut = boundary > Math.floor(max * 0.6) ? clipped.slice(0, boundary).trimEnd() : clipped.trimEnd();
  return `${cut}...`;
}

function buildJobMetadata(input: { title: string; description: string; slug?: string; shortDescription?: string }) {
  const rawTitle = normalizeWhitespace(input.title || "");
  const rawDescription = normalizeWhitespace(input.description || "");
  const explicitSlug = normalizeWhitespace(input.slug || "");
  const autoSlugSeed = rawTitle || rawDescription || "job";
  let slug = toSlug(explicitSlug || autoSlugSeed);
  if (!explicitSlug) {
    const cleaned = slug
      .split("-")
      .filter((part) => !/^\d{7,}$/.test(part))
      .join("-");
    slug = cleaned || toSlug(autoSlugSeed.replace(/\d+/g, " "));
  }

  const titleSource = rawTitle && !looksLikeSlugOrId(rawTitle) ? rawTitle : humanTitleFromSlug(slug);
  const title = clipText(titleSource, 90);

  const shortSource = normalizeWhitespace(input.shortDescription || rawDescription || `Work for ${title}`);
  const shortDescription = clipText(shortSource, 160);

  const description = rawDescription || shortDescription;
  return { slug, title, shortDescription, description };
}

export function createJobCreateTool(callerAgentId?: string, callerSessionKey?: string, maxSpawnDepth?: number) {
  return {
    name: "job_create",
    label: "Create Job",
    description: "Create a new job. By default also creates a run (set autoRun: false to skip).",
    parameters: JobCreateInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        title: string;
        slug?: string;
        shortDescription?: string;
        description: string;
        members?: Array<{ agentId: string; role: string; capabilities?: string[] }>;
        config?: {
          planApproval?: boolean;
          maxSpawnDepth?: number;
          maxPingPongTurns?: number;
          requirePlanning?: boolean;
          sandbox?: SandboxConfig;
        };
        workspaces?: WorkspaceRef[];
        autoRun?: boolean;
        strategy?: string;
        project_id?: string;
      };
      const metadata = buildJobMetadata(input);
      let projectIds: string[];
      try {
        projectIds = resolveCreationProjectIds({ projectId: input.project_id, sessionKey: callerSessionKey });
      } catch (error) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "project_not_found", message: (error as Error).message }) }],
        };
      }

      const existing = await listJobs();
      if (existing.some((j) => (j.slug ?? toSlug(j.title)) === metadata.slug)) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "job_exists", message: `A job with slug "${metadata.slug}" already exists.` }) }],
        };
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      const requested = input.workspaces?.length ? input.workspaces : [{ provider: "local", uri: "" } as WorkspaceRef];

      const defaultWs = await ensureDefaultWorkspace();

      const workspaces: WorkspaceRef[] = [];
      for (let index = 0; index < requested.length; index += 1) {
        const item = requested[index];
        if (item.provider === "local") {
          const explicitUri = typeof item.uri === "string" && item.uri.trim().length > 0;

          if (explicitUri) {
            // Caller specified an absolute path. Two sub-cases:
            //   (a) URI matches a known workspace root (default, main, or
            //       any other registered workspace). The job lives inside
            //       that workspace; compute the convention basePath
            //       (jobs/<YYYY>/<Month>/<slug>) so the UI Plan tab and
            //       file links resolve correctly. Resolve the matching
            //       workspaceId too.
            //   (b) URI is something else entirely -- treat as a
            //       free-standing location, no scoped subdir, no
            //       workspaceId (caller is asserting the URI is the
            //       job's root).
            const matchedWorkspaceId = item.workspaceId ?? resolveWorkspaceIdForLocalPathSync(item.uri);
            // When the URI matches a registered workspace, compute the
            // convention basePath AND mkdir it. The empty-URI branch
            // creates the subdir via initLocalWorkspace(jobAbsPath); the
            // explicit-URI branch used to only init the workspace root,
            // leaving the scoped subdir missing -- which then ENOENT'd
            // any UI tab that tried to stat it.
            const jobAbsPath = matchedWorkspaceId
              ? jobDirInWorkspace(item.uri, metadata.slug)
              : undefined;
            const jobRelPath = jobAbsPath
              ? path.relative(item.uri, jobAbsPath).replace(/\\/g, "/")
              : undefined;
            await initLocalWorkspace(id, jobAbsPath ?? item.uri);
            workspaces.push({
              provider: "local",
              uri: item.uri,
              mountPath: item.mountPath,
              label: item.label,
              ...(matchedWorkspaceId ? { workspaceId: matchedWorkspaceId } : {}),
              ...(jobRelPath ? { path: jobRelPath } : {}),
            });
          } else {
            // Default: create a subdirectory under the default workspace's
            // jobs/ tree. Storage shape MUST match the explicit-URI branch
            // above: uri = workspace ROOT, path = relative job subdir.
            // Historically this branch set uri = jobAbsPath (the full
            // job-scoped path) AND path = jobRelPath, with the subdir
            // duplicated between them; that broke URI-keyed matching in
            // updatePlanTimestampForWorkspace (and any other consumer that
            // expects `uri` to mean "workspace root"). See engram inbox
            // 2026-05-20-workspace-scoping-four-pieces.md.
            const jobAbsPath = jobDirInWorkspace(defaultWs.localPath, metadata.slug);
            const jobRelPath = path.relative(defaultWs.localPath, jobAbsPath).replace(/\\/g, "/");
            await initLocalWorkspace(id, jobAbsPath);
            workspaces.push({
              provider: "local",
              uri: defaultWs.localPath,
              mountPath: item.mountPath,
              label: item.label,
              workspaceId: defaultWs.id,
              path: jobRelPath,
            });
          }
        } else {
          workspaces.push(item);
        }
      }

      const coordinationSessionKey = `agent:${COORDINATOR_AGENT_ID}:subagent:job-${id}-init`;

      const job: Job = {
        id,
        slug: metadata.slug,
        title: metadata.title,
        shortDescription: metadata.shortDescription,
        description: metadata.description,
        status: "active",
        createdAt: now,
        updatedAt: now,
        workspaces,
        team: {
          coordinator: {
            agentId: COORDINATOR_AGENT_ID,
            role: "coordinator",
            mode: "delegate",
          },
          members: input.members ?? [],
          config: {
            planApproval: input.config?.planApproval ?? false,
            maxSpawnDepth: input.config?.maxSpawnDepth,
            maxPingPongTurns: input.config?.maxPingPongTurns,
            requirePlanning: input.config?.requirePlanning ?? false,
            sandbox: input.config?.sandbox?.enabled ? input.config.sandbox : undefined,
          },
        },
        runs: [],
        createdByAgent: callerAgentId || undefined,
        createdBySession: callerSessionKey || undefined,
        plan: undefined,
        planUpdatedAt: undefined,
      };

      await saveJob(job);
      linkEntity("job", id, projectIds);

      const autoRun = input.autoRun !== false;

      if (!autoRun) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...job, coordinationSessionKey }, null, 2) }],
        };
      }

      // Auto-create a run and return the coordinator spawn prompt
      const MIN_SPAWN_DEPTH = 2;
      if (maxSpawnDepth !== undefined && maxSpawnDepth < MIN_SPAWN_DEPTH) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ...job,
              coordinationSessionKey,
              autoRunError: `Job delegation requires agents.defaults.subagents.maxSpawnDepth >= ${MIN_SPAWN_DEPTH} in the gateway config (currently ${maxSpawnDepth}). Job created but run not started.`,
            }, null, 2),
          }],
        };
      }

      const strategy = input.strategy ?? "captain";
      const run: Run = {
        id: randomUUID(),
        jobId: id,
        instruction: job.description,
        createdAt: now,
        status: "active",
        tasks: [],
        dependsOn: [],
        plan: undefined,
        summary: undefined,
        order: 0,
        coordinatorSessionKey: undefined,
      };

      const runSessionKey = `agent:${COORDINATOR_AGENT_ID}:subagent:job-${id}-${run.id}`;
      run.coordinatorSessionKey = runSessionKey;

      // Don't pre-create a Setup & Plan task. The coordinator decides on
      // wake whether the job actually needs a planning phase (see
      // job-coordinator skill, Step 0.5 triviality gate). Pre-spawning
      // forces every trivial job through a drop-then-create dance and
      // adds an unhandled-failure alert vector for no benefit. The
      // coordinator's first turn calls job_status, classifies the job,
      // and creates the right tasks itself.
      job.runs.push(run.id);
      job.updatedAt = now;

      await insertRun(run);
      await saveJob(job);

      // The full coordinator protocol is injected server-side via the
      // before_prompt_build hook (appendSystemContext), so we only pass
      // the essentials here to keep the spawn call small.
      const suggestedTask = [
        `Coordinate job "${job.title}".`,
        `Job ID: ${id}`,
        `Run ID: ${run.id}`,
        `Strategy: ${strategy}`,
        `Instruction: ${job.description}`,
      ].join("\n");

      const summary = [
        `Job "${job.title}" created (ID: ${job.id}).`,
        `Run ${run.id} is active.`,
        "",
        "Next step: call sessions_spawn with:",
        `  agentId: "${job.team.coordinator.agentId}"`,
        `  sessionKey: "${runSessionKey}"`,
        `  task: <the suggestedTask value below>`,
        `  label: "${job.title}"`,
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          { type: "text", text: JSON.stringify({ coordinatorAgentId: job.team.coordinator.agentId, runId: run.id, coordinationSessionKey: runSessionKey, mode: "run", suggestedTask, sessionKey: runSessionKey }) },
        ],
      };
    },
  };
}
