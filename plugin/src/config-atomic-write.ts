import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { statePath } from "./openclaw-paths.js";

/**
 * Per-agent file mirror (OPENCLAW_AGENT_FILES). When the gateway runs with
 * per-agent registration files (`<state>/agents/<id>/agent.json`, see
 * planning/agent-storage-redesign.md), the composed runtime view treats the
 * FILE as authoritative for an agent's entry. Every config writer must
 * therefore sync the entries it writes into the files, or its agent edits
 * get shadowed by stale file content on the next compose. This mirrors the
 * gateway's own writeConfigFile behaviour for the plugin's raw atomic
 * writers.
 *
 * Upsert-only by design: the mirror NEVER deletes a file, so a writer
 * holding a stale agents.list cannot drop another agent's file (files are
 * the anti-clobber backstop). Explicit deletes unlink the file directly.
 * Best-effort: a mirror failure must never fail the config write.
 */
function agentFilesMirrorEnabled(): boolean {
  const raw = (process.env.OPENCLAW_AGENT_FILES ?? "").trim().toLowerCase();
  return (
    raw === "1" || raw === "true" || raw === "yes" || raw === "on" ||
    raw === "only" || raw === "files-only"
  );
}

function agentFilesOnlyMode(): boolean {
  const raw = (process.env.OPENCLAW_AGENT_FILES ?? "").trim().toLowerCase();
  return raw === "only" || raw === "files-only";
}

/**
 * In "only" mode openclaw.json carries no agents.list -- entries live in the
 * per-agent files (which mirrorAgentEntryFilesSync has just upserted). Strip
 * the list from what goes to disk; other modes write the config unchanged.
 */
function stripAgentsListForDisk(config: unknown): unknown {
  if (!agentFilesOnlyMode()) return config;
  const cfg = config as { agents?: { list?: unknown } };
  if (!cfg || typeof cfg !== "object" || !cfg.agents || !Array.isArray(cfg.agents.list)) {
    return config;
  }
  const agents = { ...cfg.agents };
  delete agents.list;
  return { ...cfg, agents };
}

function mirrorAgentEntryFilesSync(config: unknown): void {
  if (!agentFilesMirrorEnabled()) return;
  const list = (config as { agents?: { list?: unknown } })?.agents?.list;
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    const id = (entry as { id?: unknown })?.id;
    if (typeof id !== "string" || !id) continue;
    try {
      const file = statePath("agents", id, "agent.json");
      const next = `${JSON.stringify({ schemaVersion: 1, agent: entry }, null, 2)}\n`;
      let current: string | null = null;
      try {
        current = fsSync.readFileSync(file, "utf-8");
      } catch {
        /* missing -- write it */
      }
      if (current === next) continue;
      fsSync.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fsSync.writeFileSync(tmp, next, "utf-8");
      fsSync.renameSync(tmp, file);
    } catch {
      /* best effort */
    }
  }
}

/**
 * Atomically persist the gateway config (openclaw.json).
 *
 * The boot-time config writers (`injectCuratedModels`, `checkAndFixModelRouting`,
 * `ensureEasyModelsTrust`) run as concurrent fire-and-forget tasks from the
 * plugin's boot sequence. A plain `fs.writeFile` truncates the target to 0 bytes
 * before writing its content, so while one writer is mid-write a *second* writer
 * -- or the gateway's own config loader / watcher -- can read an empty or partial
 * `openclaw.json` and crash-loop the whole tenant
 * ("JSON5 parse failed: invalid end of input at 1:1"). That was the root cause of
 * a tenant stuck in an endless failed-upgrade loop: its config tripped all three
 * writers into rewriting at once, and the race exposed a 0-byte window.
 *
 * Writing to a unique temp file and `rename`-ing it into place makes every write
 * all-or-nothing: `rename(2)` is atomic on the same filesystem, so the live
 * config is always a complete document (old or new), never 0 bytes or partial.
 * Concurrent atomic writes degrade to last-write-wins (a lost update that the
 * next boot re-applies), never to a crash.
 *
 * The realpath is resolved first so that if `configPath` happens to be a symlink
 * (e.g. the legacy home-tree `openclaw.json` pointing at the state-dir file) the
 * real target is replaced rather than the symlink itself.
 */
export async function writeConfigAtomic(configPath: string, config: unknown): Promise<void> {
  let target = configPath;
  try {
    target = await fs.realpath(configPath);
  } catch {
    /* file doesn't exist yet -- write the given path directly */
  }
  // Mirror agent entries into the per-agent files BEFORE the disk write, then
  // strip the list when files are the sole store ("only" mode).
  mirrorAgentEntryFilesSync(config);
  const diskConfig = stripAgentsListForDisk(config);
  // pid + timestamp keeps the temp unique across the concurrent writers so they
  // never collide on the same temp file.
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(diskConfig, null, 2)}\n`, "utf-8");
  try {
    await fs.rename(tmp, target);
  } catch {
    // Same-filesystem rename never hits this; keep a copy+unlink fallback only
    // for the cross-device edge case.
    await fs.copyFile(tmp, target);
    await fs.rm(tmp, { force: true });
  }
}

/**
 * Synchronous twin of {@link writeConfigAtomic} for the few config writers that
 * run in a synchronous context (e.g. onboarding, channel reconcile, backup
 * apply). Same temp-file + atomic-rename guarantee; never leaves the live config
 * at 0 bytes.
 */
export function writeConfigAtomicSync(configPath: string, config: unknown): void {
  let target = configPath;
  try {
    target = fsSync.realpathSync(configPath);
  } catch {
    /* file doesn't exist yet -- write the given path directly */
  }
  mirrorAgentEntryFilesSync(config);
  const diskConfig = stripAgentsListForDisk(config);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fsSync.writeFileSync(tmp, `${JSON.stringify(diskConfig, null, 2)}\n`, "utf-8");
  try {
    fsSync.renameSync(tmp, target);
  } catch {
    fsSync.copyFileSync(tmp, target);
    try {
      fsSync.rmSync(tmp, { force: true });
    } catch {
      /* best effort temp cleanup */
    }
  }
}
