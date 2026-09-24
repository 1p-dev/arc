/**
 * LLM-based slug generator for session memory filenames
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveDefaultAgentId, resolveAgentWorkspaceDir, resolveAgentDir } from "../agents/agent-scope.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import type { EasyConfig } from "../config/config.js";
import { createAgentRunLifecycleOwner } from "../infra/agent-events.js";
import { createManagedTempDir } from "../infra/managed-temp.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("llm-slug-generator");

/**
 * Generate a short 1-2 word filename slug from session content using LLM
 */
export async function generateSlugViaLLM(params: { sessionContent: string; cfg: EasyConfig }): Promise<string | null> {
  let tempSessionFile: string | null = null;
  const runId = `slug-gen-${Date.now()}`;
  const lifecycleOwner = createAgentRunLifecycleOwner({ runId });

  try {
    const agentId = resolveDefaultAgentId(params.cfg);
    // The model the router gives this agent. With none (no provider
    // connected) there is nothing to ask, and the caller keeps its own slug.
    const modelRef = resolveDefaultModelForAgent({ cfg: params.cfg, agentId });
    if (!modelRef) {
      return null;
    }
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
