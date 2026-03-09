import { randomUUID } from "crypto";
import * as path from "path";
import { JobCreateInput, COORDINATOR_AGENT_ID } from "../tool-schemas.js";
import { listJobs, saveJob, saveRuns } from "../registry.js";
import { buildJobSystemPrompt } from "../job-prompt.js";
import { initLocalWorkspace, jobDirInWorkspace } from "../workspace.js";
import { ensureDefaultWorkspace, ensureNamedWorkspaceForLocalPath } from "./workspace-manager.js";
import type { Job, Run, SandboxConfig, WorkspaceRef } from "../types.js";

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

function workspaceNameForIndex(metadata: { title: string }, item: WorkspaceRef, index: number): string {
  const label = item.label?.trim();
  if (index === 0 && !label) return metadata.title;
  return label ? `${metadata.title} - ${label}` : `${metadata.title} - Workspace ${index + 1}`;
}

export function createJobCreateTool(callerAgentId?: string, callerSessionKey?: string, maxSpawnDepth?: number) {
  return {
    name: "job_create",
    label: "Create Job",
    description: "Create a new job with high-quality metadata (title, slug, short summary). By default, also creates a run and returns a coordinator spawn prompt (set autoRun: false to skip).",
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
      };
      const metadata = buildJobMetadata(input);

      const existing = await listJobs();
      if (existing.some((j) => (j.slug ?? toSlug(j.title)) === metadata.slug)) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "job_exists", message: `A job with slug "${metadata.slug}" already exists.` }) }],
        };
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      const requested = input.workspaces?.length ? input.workspaces : [{ provider: "local", uri: "" } as WorkspaceRef];
      const primary = requested[0];

      // For a local workspace with no explicit URI, use the default workspace's jobs/ subdir
      let primaryWorkspace: WorkspaceRef;
      if (primary.provider === "local" && (!primary.uri || !primary.uri.trim())) {
        const defaultWs = await ensureDefaultWorkspace();
        const jobDir = jobDirInWorkspace(defaultWs.localPath, metadata.slug);
        primaryWorkspace = await initLocalWorkspace(id, jobDir);
      } else if (primary.provider === "local") {
        primaryWorkspace = await initLocalWorkspace(id, primary.uri);
      } else {
        primaryWorkspace = primary;
      }

      const baseLocalUri = primaryWorkspace.provider === "local" ? primaryWorkspace.uri : undefined;

      const workspaces: WorkspaceRef[] = [];
      for (let index = 0; index < requested.length; index += 1) {
        const item = requested[index];
        if (item.provider === "local") {
          const explicitUri = typeof item.uri === "string" && item.uri.trim().length > 0;
          const autoUri = baseLocalUri ? path.join(baseLocalUri, `workspace-${index + 1}`) : undefined;
          const localJobId = explicitUri || autoUri ? id : `${id}-${index + 1}`;
          const ensured = await initLocalWorkspace(localJobId, explicitUri ? item.uri : index === 0 ? primaryWorkspace.uri : autoUri);
          const namedWorkspace = await ensureNamedWorkspaceForLocalPath({
            localPath: ensured.uri,
            name: workspaceNameForIndex(metadata, item, index),
            description: `Workspace for job "${metadata.title}"`,
            isManual: false,
          });
          workspaces.push({
            ...ensured,
            mountPath: item.mountPath,
            label: item.label,
            workspaceId: namedWorkspace.id,
          });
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

      job.runs.push(run.id);
      job.updatedAt = now;

      await saveRuns(id, [run]);
      await saveJob(job);

      const prompt = await buildJobSystemPrompt(job, run, strategy);

      // Return a concise summary for the LLM and the opaque spawn prompt separately.
      // The LLM should NOT read or discuss suggestedTask -- just pass it through.
      const summary = [
        `Job "${job.title}" created (ID: ${job.id}).`,
        `Run ${run.id} is active.`,
        "",
        "Next step: call sessions_spawn with:",
        `  agentId: "${job.team.coordinator.agentId}"`,
        `  task: <the suggestedTask value below -- pass it verbatim, do not summarise or modify>`,
        `  label: "${job.title}"`,
        "",
        "Do NOT read or discuss the suggestedTask content. It is an opaque prompt for the coordinator agent.",
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          { type: "text", text: JSON.stringify({ coordinatorAgentId: job.team.coordinator.agentId, runId: run.id, coordinationSessionKey: runSessionKey, mode: "run", suggestedTask: prompt }) },
        ],
      };
    },
  };
}
