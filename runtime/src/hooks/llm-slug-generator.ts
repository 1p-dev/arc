/**
 * LLM-based slug generator for session memory filenames
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveDefaultAgentId, resolveAgentWorkspaceDir, resolveAgentDir } from "../agents/agent-scope.js";
import { resolveModelForJob } from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { resolveActivePoolForContext } from "../agents/routing/active-pool.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionPoolAssignedBy } from "../config/sessions/types.js";
import { createAgentRunLifecycleOwner } from "../infra/agent-events.js";
import { createManagedTempDir } from "../infra/managed-temp.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readSessionProjectId } from "../projects/pool-read.js";

const log = createSubsystemLogger("llm-slug-generator");

/**
 * Generate a short 1-2 word filename slug from session content using LLM
 */
export async function generateSlugViaLLM(params: {
  sessionContent: string;
  cfg: PlayerOneConfig;
  agentId?: string;
  sessionKey?: string;
  poolId?: string;
  poolAssignedBy?: SessionPoolAssignedBy;
  poolInheritedFromOperator?: true;
  projectId?: string;
}): Promise<string | null> {
  let tempSessionFile: string | null = null;
  const runId = `slug-gen-${Date.now()}`;
  const lifecycleOwner = createAgentRunLifecycleOwner({ runId });

  try {
    const agentId = params.agentId?.trim() || resolveDefaultAgentId(params.cfg);
    const projectId = params.projectId ?? (params.sessionKey ? readSessionProjectId(params.sessionKey) : undefined);
    const resolvedPool = resolveActivePoolForContext({
      ...(params.poolId ? { sessionPoolId: params.poolId } : {}),
      ...(params.poolAssignedBy ? { sessionPoolAssignedBy: params.poolAssignedBy } : {}),
      ...(params.poolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
      agentId,
      ...(projectId ? { projectId } : {}),
    });
    const activePoolId = resolvedPool.source === "default" ? undefined : resolvedPool.poolId;
    // One or two words: the cheap model the router picks for a background
    // job (the operator's ruling, 2026-09-25), at its route entry's level. It
    // runs on its own temporary session, so no chat's pin reaches it. With
    // none (no provider connected) there is nothing to ask, and the caller
    // keeps its own slug.
    // No chat is behind it, so it is unattended: on an account whose terms
    // rule out background use it gets no pick, and the caller keeps its own.
    const job = resolveModelForJob({
      cfg: params.cfg,
      agentId,
      need: "cheap",
      attended: false,
      ...(activePoolId ? { poolId: activePoolId } : {}),
      ...(projectId ? { projectId } : {}),
    });
    if (!job?.ref) {
      return null;
    }
    const modelRef = job.ref;
    const workspaceDir = resolveAgentWorkspaceDir(params.cfg, agentId);
    const agentDir = resolveAgentDir(params.cfg, agentId);

    // Create a temporary session file for this one-off LLM call
    const tempDir = await createManagedTempDir("slug");
    tempSessionFile = path.join(tempDir, "session.jsonl");

    const prompt = `Based on this conversation, generate a short 1-2 word filename slug (lowercase, hyphen-separated, no file extension).

Conversation summary:
${params.sessionContent.slice(0, 2000)}

Reply with ONLY the slug, nothing else. Examples: "vendor-pitch", "api-design", "bug-fix"`;

    const { provider, model } = modelRef;

    const result = await runEmbeddedPiAgent({
      sessionId: `slug-generator-${Date.now()}`,
      sessionKey: "temp:slug-generator",
      agentId,
      sessionFile: tempSessionFile,
      workspaceDir,
      agentDir,
      config: params.cfg,
      prompt,
      provider,
      model,
      ...(job.profileId ? { authProfileId: job.profileId, authProfileIdSource: "auto" as const } : {}),
      ...(job.allowedProfileIds ? { allowedProfileIds: job.allowedProfileIds } : {}),
      ...(activePoolId ? { poolId: activePoolId } : {}),
      ...(job.thinking ? { thinkLevel: job.thinking } : {}),
      timeoutMs: 15_000, // 15 second timeout
      runId,
      onAgentEvent: lifecycleOwner.observe,
    });

    lifecycleOwner.end();

    // Extract text from payloads
    if (result.payloads && result.payloads.length > 0) {
      const text = result.payloads[0]?.text;
      if (text) {
        // Clean up the response - extract just the slug
        const slug = text
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, "-")
          .replace(/-+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 30); // Max 30 chars

        return slug || null;
      }
    }

    return null;
  } catch (err) {
    lifecycleOwner.error("Slug generation failed.");
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    log.error(`Failed to generate slug: ${message}`);
    return null;
  } finally {
    // Clean up temporary session file
    if (tempSessionFile) {
      try {
        await fs.rm(path.dirname(tempSessionFile), { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}
