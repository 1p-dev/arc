import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import type { CliDeps } from "../cli/deps.js";
import { agentCommand } from "../commands/agent.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  resolveAgentIdFromSessionKey,
  resolveAgentMainSessionKey,
  resolveMainSessionKey,
} from "../config/sessions/main-session.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import {
  deleteSessionStoreEntries,
  findDamagedSessionKeys,
  getSessionEntry,
  getSessionEntryStrict,
  upsertSessionStoreEntry,
} from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { type RuntimeEnv, defaultRuntime } from "../runtime.js";
import { damagedChatMessage, readDamagedChat } from "../sessions/damaged-chat.js";

function generateBootSessionId(): string {
  const now = new Date();
  const ts = now.toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
  const suffix = crypto.randomUUID().slice(0, 8);
  return `boot-${ts}-${suffix}`;
}

type SessionMappingSnapshot = {
  storePath: string;
  sessionKey: string;
  canRestore: boolean;
  hadEntry: boolean;
  entry?: SessionEntry;
};

const log = createSubsystemLogger("gateway/boot");
const BOOT_FILENAME = "BOOT.md";

export type BootRunResult =
  | { status: "skipped"; reason: "missing" | "empty" }
  | { status: "ran" }
  | { status: "failed"; reason: string };

function buildBootPrompt(content: string) {
  return [
    "You are running a boot check. Follow BOOT.md instructions exactly.",
    "",
    "BOOT.md:",
    content,
    "",
    "If BOOT.md asks you to send a message, use the message tool (action=send with channel + target).",
    "Use the `target` field (not `to`) for message tool destinations.",
    `After sending with the message tool, reply with ONLY: ${SILENT_REPLY_TOKEN}.`,
    `If nothing needs attention, reply with ONLY: ${SILENT_REPLY_TOKEN}.`,
  ].join("\n");
}

async function loadBootFile(workspaceDir: string): Promise<{ content?: string; status: "ok" | "missing" | "empty" }> {
  const bootPath = path.join(workspaceDir, BOOT_FILENAME);
  try {
    const content = await fs.readFile(bootPath, "utf-8");
    const trimmed = content.trim();
    if (!trimmed) {
      return { status: "empty" };
    }
    return { status: "ok", content: trimmed };
  } catch (err) {
    const anyErr = err as { code?: string };
    if (anyErr.code === "ENOENT") {
      return { status: "missing" };
    }
    throw err;
  }
}

function snapshotMainSessionMapping(params: { cfg: PlayerOneConfig; sessionKey: string }): SessionMappingSnapshot {
  const agentId = resolveAgentIdFromSessionKey(params.sessionKey);
  const storePath = resolveStorePath(params.cfg.session?.store, { agentId });
  try {
    const entry = getSessionEntry(storePath, params.sessionKey);
    if (entry) {
      return {
        storePath,
        sessionKey: params.sessionKey,
        canRestore: true,
        hadEntry: true,
        entry: structuredClone(entry),
      };
    }
    const strict = getSessionEntryStrict(storePath, params.sessionKey);
    const damaged =
      strict.state === "missing"
        ? findDamagedSessionKeys(storePath, [params.sessionKey, `agent:${agentId}:main`, "main"])
        : undefined;
    if (
      strict.state === "corrupt" ||
      strict.state === "unavailable" ||
      damaged?.state === "unavailable" ||
      (damaged?.state === "ok" && damaged.keys.length > 0)
    ) {
      return {
        storePath,
        sessionKey: params.sessionKey,
        canRestore: false,
        hadEntry: false,
      };
    }
    return {
      storePath,
      sessionKey: params.sessionKey,
      canRestore: true,
      hadEntry: false,
    };
  } catch (err) {
    log.debug("boot: could not snapshot main session mapping", {
      sessionKey: params.sessionKey,
      error: String(err),
    });
    return {
      storePath,
      sessionKey: params.sessionKey,
      canRestore: false,
      hadEntry: false,
    };
  }
}

async function restoreMainSessionMapping(snapshot: SessionMappingSnapshot): Promise<string | undefined> {
  if (!snapshot.canRestore) {
    return undefined;
  }
  try {
    // Point write: restore the captured entry, or drop it if there was none.
    // Maintenance never runs on a point write, which is what we want here -- the
    // boot restore must not let prune/cap evict the session it is restoring.
    if (snapshot.hadEntry && snapshot.entry) {
      await upsertSessionStoreEntry({
        storePath: snapshot.storePath,
        sessionKey: snapshot.sessionKey,
        entry: snapshot.entry,
        // Faithful restore: put back the captured snapshot exactly, including
        // its (possibly empty) loadedTools/loadedSkills. preserveLoadState:
        // false opts out of the chokepoint auto-preserve so the restore is
        // not contaminated by whatever the live row happened to carry. Safe
        // here because boot restore runs once at startup with no concurrent
        // mid-run tools_load racing it.
        preserveLoadState: false,
      });
    } else {
      await deleteSessionStoreEntries({
        storePath: snapshot.storePath,
        sessionKeys: [snapshot.sessionKey],
      });
    }
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export async function runBootOnce(params: {
  cfg: PlayerOneConfig;
  deps: CliDeps;
  workspaceDir: string;
  agentId?: string;
}): Promise<BootRunResult> {
  const bootRuntime: RuntimeEnv = {
    log: () => {},
    error: (message) => log.error(String(message)),
    exit: defaultRuntime.exit,
  };
  let result: Awaited<ReturnType<typeof loadBootFile>>;
  try {
    result = await loadBootFile(params.workspaceDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(`boot: failed to read ${BOOT_FILENAME}: ${message}`);
    return { status: "failed", reason: message };
  }

  if (result.status === "missing" || result.status === "empty") {
    return { status: "skipped", reason: result.status };
  }

  const sessionKey = params.agentId
    ? resolveAgentMainSessionKey({ cfg: params.cfg, agentId: params.agentId })
    : resolveMainSessionKey(params.cfg);
  const bootAgentId = resolveAgentIdFromSessionKey(sessionKey);
  const bootStorePath = resolveStorePath(params.cfg.session?.store, { agentId: bootAgentId });
  const bootMainAliases =
    sessionKey === resolveMainSessionKey(params.cfg)
      ? [`agent:${bootAgentId}:main`, "main"]
      : [`agent:${bootAgentId}:main`];
  const damagedMainChat = readDamagedChat(bootStorePath, sessionKey, {
    aliasKeys: bootMainAliases,
    mainKey: params.cfg.session?.mainKey,
  });
  if (damagedMainChat) {
    const reason = damagedChatMessage(damagedMainChat);
    log.error(`boot: skipped because main session settings are damaged (${sessionKey})`);
    return { status: "failed", reason };
  }
  const message = buildBootPrompt(result.content ?? "");
  const sessionId = generateBootSessionId();
  const mappingSnapshot = snapshotMainSessionMapping({
    cfg: params.cfg,
    sessionKey,
  });

  let agentFailure: string | undefined;
  try {
    await agentCommand(
      {
        message,
        sessionKey,
        sessionId,
        deliver: false,
        senderIsOwner: true,
        parseInlineDirectives: false,
        inputProvenance: { kind: "internal_system", sourceChannel: "boot" },
      },
      bootRuntime,
      params.deps,
    );
  } catch (err) {
    agentFailure = err instanceof Error ? err.message : String(err);
    log.error(`boot: agent run failed: ${agentFailure}`);
  }

  const mappingRestoreFailure = await restoreMainSessionMapping(mappingSnapshot);
  if (mappingRestoreFailure) {
    log.error(`boot: failed to restore main session mapping: ${mappingRestoreFailure}`);
  }

  if (!agentFailure && !mappingRestoreFailure) {
    return { status: "ran" };
  }
  const reasonParts = [
    agentFailure ? `agent run failed: ${agentFailure}` : undefined,
    mappingRestoreFailure ? `mapping restore failed: ${mappingRestoreFailure}` : undefined,
  ].filter((part): part is string => Boolean(part));
  return { status: "failed", reason: reasonParts.join("; ") };
}
