/**
 * Tool: onboarding_complete
 *
 * The single "finish onboarding" tool for the calling agent. In one atomic
 * step (with rollback on any failure) it:
 *   1. records completion -- writes `setupCompletedAt` into the workspace's
 *      `.openclaw/workspace-state.json` (the marker the runtime + UI read to
 *      decide onboarding is done and to stop re-seeding the bootstrap doc),
 *   2. removes the bootstrap doc the agent was following -- `BOOTSTRAP.md`
 *      (main first-run) and/or `ONBOARDING.md` (sandboxed/support agents), and
 *   3. (optionally) sets the agent's display identity (name/emoji) via the same
 *      validated config-write path `site_admin` uses -- the displayed name/emoji
 *      come from config, so this is what actually renames the agent in the UI.
 *
 * On success it returns the caller's session identifiers so the agent can form
 * the chat URL (via the `web-ui-pages` skill) and navigate the operator into the
 * full app. On any failure it rolls back every change it made and returns a
 * reason, so the agent never ends up half-finished (marker set but doc still
 * present, identity changed but completion not recorded, etc.) -- which would
 * loop or strand onboarding.
 */

import * as fs from "fs/promises";
import * as path from "path";
import {
  resolveEasyWorkspacesDir as getWorkspacesDir,
  easyWorkspaceStatePath as workspaceStatePath,
} from "../../canon/paths.js";
import { updateAgentFieldsSafely } from "./site-admin.js";

const WORKSPACE_STATE_VERSION = 1;
const BOOTSTRAP_FILENAME = "BOOTSTRAP.md";
const ONBOARDING_FILENAME = "ONBOARDING.md";

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

async function readFileOrNull(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/** Atomic write via temp + rename so a crash can't leave a half-written file. */
async function atomicWrite(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  await fs.writeFile(tmp, content, "utf-8");
  await fs.rename(tmp, filePath);
}

/** Merge `setupCompletedAt` into the existing state, preserving other fields. */
function buildState(prior: string | null, nowIso: string): string {
  let parsed: Record<string, unknown> = {};
  if (prior) {
    try {
      const p = JSON.parse(prior);
      if (p && typeof p === "object") {
        parsed = p as Record<string, unknown>;
      }
    } catch {
      /* unparseable -- start fresh, we still preserve nothing we can't read */
    }
  }
  const next = {
    ...parsed,
    version: typeof parsed.version === "number" ? parsed.version : WORKSPACE_STATE_VERSION,
    setupCompletedAt: nowIso,
  };
  return `${JSON.stringify(next, null, 2)}\n`;
}

/** Trailing segment of an `agent:<id>:...:<uuid>` session key. */
function sessionIdFromKey(sessionKey: string): string | null {
  const parts = sessionKey.split(":");
  const last = parts[parts.length - 1]?.trim();
  return last ? last : null;
}

export function createOnboardingCompleteTool(agentId: string, sessionKey?: string, workspaceDir?: string) {
  return {
    name: "onboarding_complete",
    label: "Complete Onboarding",
    description:
      "Finish onboarding for yourself in one atomic step: records completion (so the app knows setup is done and won't show onboarding again), removes the bootstrap doc you were following (BOOTSTRAP.md / ONBOARDING.md), and -- if you pass name/emoji -- sets your display identity. On success returns your session key and id so you can form the chat URL with the web-ui-pages skill; on any failure it rolls back every change and returns a reason. Call this once, after you've saved everything.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Display name to set for yourself (optional -- omit to keep the current name).",
        },
        emoji: {
          type: "string",
          description: "Emoji to show next to your name (optional).",
        },
      },
    } as const,
    async execute(_id: string, params: Record<string, unknown> = {}) {
      if (!agentId) {
        return jsonText({ ok: false, reason: "no_agent_id" });
      }

      const name = typeof params.name === "string" ? params.name.trim() : "";
      const emoji = typeof params.emoji === "string" ? params.emoji.trim() : "";
      const identityUpdates: Record<string, any> = {};
      if (name) {
        identityUpdates.name = name;
        identityUpdates["identity.name"] = name;
      }
      if (emoji) {
        identityUpdates["identity.emoji"] = emoji;
      }

      const dir = workspaceDir || path.join(getWorkspacesDir(), agentId);
      const stateFile = workspaceStatePath(dir);
      const bootstrapFile = path.join(dir, BOOTSTRAP_FILENAME);
      const onboardingFile = path.join(dir, ONBOARDING_FILENAME);

      // Snapshot everything we may touch, so we can roll back on any failure.
      let priorState: string | null;
      let priorBootstrap: string | null;
      let priorOnboarding: string | null;
      try {
        priorState = await readFileOrNull(stateFile);
        priorBootstrap = await readFileOrNull(bootstrapFile);
        priorOnboarding = await readFileOrNull(onboardingFile);
      } catch (err: any) {
        return jsonText({ ok: false, reason: `snapshot_failed: ${err?.message ?? err}` });
      }

      // LIFO stack of undo actions for whatever we successfully applied.
      const undo: Array<() => Promise<void>> = [];
      try {
        // 1. Record completion (the critical marker).
        await atomicWrite(stateFile, buildState(priorState, new Date().toISOString()));
        undo.push(async () => {
          if (priorState === null) {
            await fs.unlink(stateFile).catch(() => {});
          } else {
            await atomicWrite(stateFile, priorState);
          }
        });

        // 2. Remove the bootstrap doc(s) the agent was following.
        const deleted: string[] = [];
        if (priorBootstrap !== null) {
          await fs.unlink(bootstrapFile);
          undo.push(async () => {
            await fs.writeFile(bootstrapFile, priorBootstrap, "utf-8");
          });
          deleted.push(BOOTSTRAP_FILENAME);
        }
        if (priorOnboarding !== null) {
          await fs.unlink(onboardingFile);
          undo.push(async () => {
            await fs.writeFile(onboardingFile, priorOnboarding, "utf-8");
          });
          deleted.push(ONBOARDING_FILENAME);
        }

        // 3. Apply display identity LAST -- it's the only cross-store write
        //    (openclaw.json) and the hardest to undo, so a failure here rolls
        //    back the file changes above and reports, leaving nothing applied.
        let identityChanged: string[] = [];
        if (Object.keys(identityUpdates).length > 0) {
          const res = await updateAgentFieldsSafely(agentId, identityUpdates);
          identityChanged = res.changed;
        }

        const sessionId = sessionKey ? sessionIdFromKey(sessionKey) : null;
        return jsonText({
          ok: true,
          agentId,
          sessionKey: sessionKey ?? null,
          sessionId,
          deleted,
          identityChanged,
        });
      } catch (err: any) {
        // Roll back in reverse order; swallow rollback errors but surface the
        // original failure so the agent knows nothing was left half-applied.
        for (const step of undo.toReversed()) {
          try {
            await step();
          } catch {
            /* best-effort rollback */
          }
        }
        return jsonText({ ok: false, reason: `finalize_failed: ${err?.message ?? err}` });
      }
    },
  };
}
