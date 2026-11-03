import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildWorkspaceSkillSnapshot } from "../../agents/skills.js";
import { ensureSkillsWatcher, getSkillsSnapshotVersion } from "../../agents/skills/refresh.js";
import { isSkillsSnapshotStale } from "../../agents/skills/session-snapshot-policy.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  createConservativeSessionTokenUsage,
  hasKnownSessionProjectedInputTokens,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  SessionStore,
  type SessionEntry,
} from "../../config/sessions.js";
import { mergeSessionEntryPreservingLoadState } from "../../config/sessions/merge-load-state.js";
import { getRemoteSkillEligibility } from "../../infra/skills-remote.js";
import { resolveSessionProjectSkillsContext } from "../../projects/skill-context.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";

async function persistSessionEntryUpdate(params: {
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  nextEntry: SessionEntry;
}) {
  if (!params.sessionStore || !params.sessionKey) {
    return;
  }
  params.sessionStore[params.sessionKey] = {
    ...params.sessionStore[params.sessionKey],
    ...params.nextEntry,
  };
  if (!params.storePath) {
    return;
  }
  // Point write (merge-aware, O(1)) instead of a whole-store read-modify-write.
  // nextEntry is a full snapshot, so preserve plugin-owned loadedTools/
  // loadedSkills against a tool/skill loaded mid-run (see merge-load-state.ts).
  await SessionStore.mutate(params.storePath, params.sessionKey, (existing) =>
    mergeSessionEntryPreservingLoadState(existing, params.nextEntry),
  );
}

export async function ensureSkillSnapshot(params: {
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  sessionId?: string;
  isFirstTurnInSession: boolean;
  workspaceDir: string;
  cfg: PlayerOneConfig;
  /** If provided, only load skills with these names (for per-channel skill filtering) */
  skillFilter?: string[];
}): Promise<{
  sessionEntry?: SessionEntry;
  skillsSnapshot?: SessionEntry["skillsSnapshot"];
  systemSent: boolean;
}> {
  if (process.env.PLAYER_ONE_TEST_FAST === "1") {
    // In fast unit-test runs we skip filesystem scanning, watchers, and session-store writes.
    // Dedicated skills tests cover snapshot generation behavior.
    return {
      sessionEntry: params.sessionEntry,
      skillsSnapshot: params.sessionEntry?.skillsSnapshot,
      systemSent: params.sessionEntry?.systemSent ?? false,
    };
  }

  const {
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    sessionId,
    isFirstTurnInSession,
    workspaceDir,
    cfg,
    skillFilter,
  } = params;

  let nextEntry = sessionEntry;
  let systemSent = sessionEntry?.systemSent ?? false;
  const remoteEligibility = getRemoteSkillEligibility();
  const projectSkills = resolveSessionProjectSkillsContext({ cfg, sessionKey });
  // A session in a project reads its project skill scope's snapshot versions too (#854).
  const snapshotVersion = getSkillsSnapshotVersion(workspaceDir, projectSkills?.scope.ids);
  ensureSkillsWatcher({ workspaceDir, config: cfg });
  // One builder for all three sites, so the scope a snapshot is stamped with
  // is by construction the scope whose library was read into it.
  const buildSnapshot = () =>
    buildWorkspaceSkillSnapshot(workspaceDir, {
      config: cfg,
      skillFilter,
      eligibility: { remote: remoteEligibility },
      snapshotVersion,
      projectSkillsDirs: projectSkills?.skillsDirs,
      projectId: projectSkills?.scope.key,
    });
  // #657: the project skill scope is half the cache key. `projectSkills` is
  // resolved above on every turn regardless, so this adds a string comparison
  // to the per-turn path and no filesystem work.
  const shouldRefreshSnapshot = isSkillsSnapshotStale({
    snapshot: nextEntry?.skillsSnapshot,
    snapshotVersion,
    projectId: projectSkills?.scope.key,
  });

  if (isFirstTurnInSession && sessionStore && sessionKey) {
    const current = nextEntry ??
      sessionStore[sessionKey] ?? {
        sessionId: sessionId ?? crypto.randomUUID(),
        updatedAt: Date.now(),
      };
    const skillSnapshot =
      isFirstTurnInSession || !current.skillsSnapshot || shouldRefreshSnapshot
        ? buildSnapshot()
        : current.skillsSnapshot;
    nextEntry = {
      ...current,
      sessionId: sessionId ?? current.sessionId ?? crypto.randomUUID(),
      updatedAt: Date.now(),
      systemSent: true,
      skillsSnapshot: skillSnapshot,
    };
    await persistSessionEntryUpdate({ sessionStore, sessionKey, storePath, nextEntry });
    systemSent = true;
  }

  const skillsSnapshot = shouldRefreshSnapshot
    ? buildSnapshot()
    : (nextEntry?.skillsSnapshot ?? (isFirstTurnInSession ? undefined : buildSnapshot()));
  if (
    skillsSnapshot &&
    sessionStore &&
    sessionKey &&
    !isFirstTurnInSession &&
    (!nextEntry?.skillsSnapshot || shouldRefreshSnapshot)
  ) {
    const current = nextEntry ?? {
      sessionId: sessionId ?? crypto.randomUUID(),
      updatedAt: Date.now(),
    };
    nextEntry = {
      ...current,
      sessionId: sessionId ?? current.sessionId ?? crypto.randomUUID(),
      updatedAt: Date.now(),
      skillsSnapshot,
    };
    await persistSessionEntryUpdate({ sessionStore, sessionKey, storePath, nextEntry });
  }

  return { sessionEntry: nextEntry, skillsSnapshot, systemSent };
}

export async function incrementCompactionCount(params: {
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  now?: number;
  amount?: number;
  /** Token count after compaction - if provided, updates session token counts */
  tokensAfter?: number;
  /** Completion persisted after tokensAfter was measured, for in-run compaction. */
  outputTokensAfterSnapshot?: number;
  /** Session id after compaction, when the runtime rotated transcripts. */
  newSessionId?: string;
}): Promise<{ count: number; entry: SessionEntry } | undefined> {
  const {
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    now = Date.now(),
    amount = 1,
    tokensAfter,
    outputTokensAfterSnapshot,
    newSessionId,
  } = params;
  if (!sessionStore || !sessionKey) {
    return undefined;
  }
  const entry = sessionStore[sessionKey] ?? sessionEntry;
  if (!entry) {
    return undefined;
  }
  const incrementBy = Math.max(0, amount);
  const nextCount = (entry.compactionCount ?? 0) + incrementBy;
  // Build update payload with compaction count and optionally updated token counts
  const updates: Partial<SessionEntry> = {
    compactionCount: nextCount,
    updatedAt: now,
  };
  if (newSessionId && newSessionId !== entry.sessionId) {
    updates.sessionId = newSessionId;
    updates.sessionFile = resolveCompactionSessionFile({
      entry,
      sessionKey,
      storePath,
      newSessionId,
    });
  }
  const hasTokensAfter = typeof tokensAfter === "number" && Number.isFinite(tokensAfter) && tokensAfter >= 0;
  if (hasTokensAfter) {
    updates.totalTokens = Math.floor(tokensAfter);
    updates.totalTokensFresh = true;
    // Clear input/output breakdown since we only have the total estimate after compaction
    updates.inputTokens = undefined;
    updates.outputTokens = undefined;
    updates.lastCallOutputTokens =
      typeof outputTokensAfterSnapshot === "number" &&
      Number.isFinite(outputTokensAfterSnapshot) &&
      outputTokensAfterSnapshot >= 0
        ? Math.floor(outputTokensAfterSnapshot)
        : undefined;
    updates.cacheRead = undefined;
    updates.cacheWrite = undefined;
  } else {
    // Compaction can succeed without returning an estimate. Preserve the
    // pre-compaction projection as a safe upper bound rather than presenting
    // the still-nonempty transcript as zero occupancy.
    let transcriptBytes = 0;
    if (!hasKnownSessionProjectedInputTokens(entry)) {
      const compactedEntry = { ...entry, ...updates };
      const agentId = resolveAgentIdFromSessionKey(sessionKey);
      const sessionFile = resolveSessionFilePath(
        compactedEntry.sessionId,
        compactedEntry,
        resolveSessionFilePathOptions({ agentId, storePath }),
      );
      try {
        transcriptBytes = fs.statSync(sessionFile).size;
      } catch {
        transcriptBytes = Number.MAX_SAFE_INTEGER;
      }
    }
    Object.assign(updates, createConservativeSessionTokenUsage(entry, transcriptBytes));
  }
  const merged: SessionEntry = {
    ...entry,
    ...updates,
  };
  let persistedEntry = merged;
  if (storePath) {
    // Point write (merge-aware, O(1)) instead of a whole-store read-modify-write.
    const persisted = await SessionStore.mutate(storePath, sessionKey, (existing) => ({
      ...(existing ?? entry),
      ...updates,
    }));
    if (persisted) {
      persistedEntry = persisted;
    }
  }
  // Keep the in-memory map consistent with the merge-aware point write.
  sessionStore[sessionKey] = persistedEntry;
  // B3: return the merged entry so the three callers consume it directly instead of
  // re-reading the shared map (sessionStore[sessionKey]) -- the highest-risk
  // same-turn read-after-write coupling in the turn pipeline.
  return { count: nextCount, entry: persistedEntry };
}

function resolveCompactionSessionFile(params: {
  entry: SessionEntry;
  sessionKey: string;
  storePath?: string;
  newSessionId: string;
}): string {
  const agentId = resolveAgentIdFromSessionKey(params.sessionKey);
  const pathOpts = resolveSessionFilePathOptions({
    agentId,
    storePath: params.storePath,
  });
  const rewrittenSessionFile = rewriteSessionFileForNewSessionId({
    sessionFile: params.entry.sessionFile,
    previousSessionId: params.entry.sessionId,
    nextSessionId: params.newSessionId,
  });
  const normalizedRewrittenSessionFile =
    rewrittenSessionFile && path.isAbsolute(rewrittenSessionFile)
      ? canonicalizeAbsoluteSessionFilePath(rewrittenSessionFile)
      : rewrittenSessionFile;
  return resolveSessionFilePath(
    params.newSessionId,
    normalizedRewrittenSessionFile ? { sessionFile: normalizedRewrittenSessionFile } : undefined,
    pathOpts,
  );
}

function canonicalizeAbsoluteSessionFilePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    const parentDir = fs.realpathSync(path.dirname(resolved));
    return path.join(parentDir, path.basename(resolved));
  } catch {
    return resolved;
  }
}

function rewriteSessionFileForNewSessionId(params: {
  sessionFile?: string;
  previousSessionId: string;
  nextSessionId: string;
}): string | undefined {
  const trimmed = params.sessionFile?.trim();
  if (!trimmed) {
    return undefined;
  }
  const base = path.basename(trimmed);
  if (!base.endsWith(".jsonl")) {
    return undefined;
  }
  const withoutExt = base.slice(0, -".jsonl".length);
  if (withoutExt === params.previousSessionId) {
    return path.join(path.dirname(trimmed), `${params.nextSessionId}.jsonl`);
  }
  if (withoutExt.startsWith(`${params.previousSessionId}-topic-`)) {
    return path.join(path.dirname(trimmed), `${params.nextSessionId}${base.slice(params.previousSessionId.length)}`);
  }
  const forkMatch = withoutExt.match(/^(\d{4}-\d{2}-\d{2}T[\w-]+(?:Z|[+-]\d{2}(?:-\d{2})?)?)_(.+)$/);
  if (forkMatch?.[2] === params.previousSessionId) {
    return path.join(path.dirname(trimmed), `${forkMatch[1]}_${params.nextSessionId}.jsonl`);
  }
  return undefined;
}
