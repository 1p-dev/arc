/**
 * Update gate -- compares the running platform version to the last-applied
 * version recorded in update-db.json. When behind, main's system prompt
 * receives a one-line injection (via before_prompt_build) telling it to load
 * the `main-update` skill and walk the user through the release notes.
 *
 * No marker files on disk. The only persistent state is
 * `<default-agent-workspace>/.1p/update-db.json`.
 *
 * Terminal paths (all converge on `clearUpdateGate`, which is non-decreasing
 * -- see its docstring):
 *   - main-update skill Step 5 (complete, partial and bailed walkthroughs call
 *     site_admin(clear_update) with their truthful outcome)
 *   - site_admin(action: "clear_update") (agent-internal terminal record)
 *   - update.skip (the operator explicitly defers the update from the UI)
 *   - update.clear (legacy operator exit from the reduced update site)
 *   - PLAYER_ONE_UPDATE_GATE=off|skip|disabled|false|0 (env var, admin disable)
 *
 * Follow-up work is durable in the update report and main AGENTS.md, never in
 * the gate. The update site must not trap the operator after a terminal run.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { envOverride, readUpdateDb, updateDbPath, writeUpdateDb, seedUpdateDbIfMissing } from "./db.js";
import {
  isUpdateLockForVersion,
  isUpdateLockFresh,
  minutesSince,
  readLock,
  refreshUpdateLockIfMine,
  serializeLockOp,
  UPDATE_LOCK_STALE_MS,
} from "./lock.js";
import { compareSemver } from "./semver.js";
import { listPendingUpdateVersions } from "./shipped-notes.js";
import type {
  ClearUpdateGateParams,
  ClearUpdateGateResult,
  UpdateCompletionOutcome,
  UpdateDb,
  UpdateGateLogger,
  UpdateGateResult,
} from "./types.js";
import { ensureWalkthroughSessionKey } from "./walkthrough-session.js";

const SKIPPED_UPDATE_REMINDER_SUFFIX = "was skipped and must be resumed as soon as possible.";

function skippedUpdateReminder(fromVersion: string, toVersion: string): string {
  const clean = (version: string) => version.replace(/[\r\n]+/g, " ").trim();
  return `Update from ${clean(fromVersion)} -> ${clean(toVersion)} ${SKIPPED_UPDATE_REMINDER_SUFFIX}`;
}

async function writeFileAtomic(filePath: string, content: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporary, content);
  try {
    await fs.rename(temporary, filePath);
  } catch {
    await fs.copyFile(temporary, filePath);
    await fs.rm(temporary, { force: true });
  }
}

async function prependSkippedUpdateReminder(params: {
  mainWorkspace: string;
  fromVersion: string;
  toVersion: string;
}): Promise<string> {
  const agentsPath = path.join(params.mainWorkspace, "AGENTS.md");
  const reminder = skippedUpdateReminder(params.fromVersion, params.toVersion);
  // Handled as latin1, one character per byte, so a file in any encoding keeps
  // its bytes. Refusing one that is not UTF-8 would leave the update unskippable.
  const reminderLine = Buffer.from(reminder, "utf8").toString("latin1");
  let existing = "";
  try {
    existing = await fs.readFile(agentsPath, "latin1");
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  const withoutDuplicate = existing
    .split(/\r?\n/)
    .filter((line) => line.trim() !== reminderLine)
    .join("\n")
    .replace(/^\n+/, "");
  const next = withoutDuplicate ? `${reminderLine}\n${withoutDuplicate}` : `${reminderLine}\n`;
  await writeFileAtomic(agentsPath, Buffer.from(next, "latin1"));
  return reminder;
}

/**
 * Boot-time check. Call exactly once per runtime boot. Seeds update-db.json at
 * the current version when the state file does not exist, so new installs do
 * not replay old historical release notes. Returns the current gate state for
 * logging; does NOT write any marker files.
 *
 * The actual "please run updates" signal is delivered later, per-turn, via
 * `buildMainUpdateDirective` from the before_prompt_build hook.
 */
export async function checkUpdateGate(params: {
  mainWorkspace: string;
  currentVersion: string;
  shippedUpdatesDir: string;
  logger?: UpdateGateLogger;
}): Promise<UpdateGateResult> {
  const log: UpdateGateLogger = params.logger ?? console;
  const override = envOverride();
  if (override) {
    log.warn(`[update-gate] disabled via PLAYER_ONE_UPDATE_GATE=${override}`);
    return { action: "disabled", reason: override };
  }

  const dbPath = updateDbPath(params.mainWorkspace);

  try {
    const current = await readUpdateDb(dbPath);

    if (!current) {
      // No update-db.json means there is no reliable prior applied-version
      // record. Treat it as a new install and start from the running build.
      // Existing installs with an update history keep their db and still get
      // normal pending-update detection below.
      return (
        (await seedUpdateDbIfMissing(params)) ?? {
          action: "current",
          lastVersion: params.currentVersion,
        }
      );
    }

    const cmp = compareSemver(current.lastVersion, params.currentVersion);
    if (cmp >= 0) {
      return { action: "current", lastVersion: current.lastVersion };
    }

    // Version db is behind, but there may not actually be any shipped notes
    // to walk through (e.g. versions bumped without new release-note files).
    // In that case the user-facing gate is noise -- auto-bump the db to
    // currentVersion silently so no directive fires on the next turn.
    const pendingVersions = await listPendingUpdateVersions(
      current.lastVersion,
      params.currentVersion,
      params.shippedUpdatesDir,
      log,
    );
    if (pendingVersions.length === 0) {
      const reason = `no-shipped-files-after-${current.lastVersion}`;
      // Serialized with the lock ops so a concurrent heartbeat can't write a
      // pre-clear snapshot back over this (same hazard as clearUpdateGate).
      // Also drops any lock left by a walkthrough that died pre-upgrade.
      await serializeLockOp(() =>
        writeUpdateDb(dbPath, {
          lastVersion: params.currentVersion,
          updatedAt: new Date().toISOString(),
          clearedReason: reason,
        }),
      );
      log.info(
        `[update-gate] auto-cleared: db ${current.lastVersion} -> build ${params.currentVersion}, no release notes shipped for intermediate versions`,
      );
      return {
        action: "auto-cleared",
        lastVersion: params.currentVersion,
        currentVersion: params.currentVersion,
        reason,
      };
    }

    log.info(
      `[update-gate] pending: db ${current.lastVersion} -> build ${params.currentVersion} (${pendingVersions.length} release note(s): ${pendingVersions.join(", ")})`,
    );
    return {
      action: "pending",
      lastVersion: current.lastVersion,
      currentVersion: params.currentVersion,
      pendingVersions,
    };
  } catch (err: any) {
    log.warn(`[update-gate] failed: ${err?.message ?? err}`);
    return { action: "error", message: String(err?.message ?? err) };
  }
}

/**
 * Snapshot for the update.status RPC. A pure version compare against the db
 * file, with one deliberate write: while an update is pending it mints the
 * canonical walkthrough session on first use so every tab and every reload
 * agrees on which conversation is the update. That mint is idempotent -- after
 * the first poll this call is read-only again. Respects the env var override
 * (returns pending=false when disabled).
 */
export async function readUpdateStatus(params: {
  mainWorkspace: string;
  currentVersion: string;
  shippedUpdatesDir: string;
  logger?: UpdateGateLogger;
}): Promise<{
  pending: boolean;
  lastVersion: string | null;
  currentVersion: string;
  clearedReason: string | null;
  clearedOutcome: UpdateCompletionOutcome | null;
  disabledReason: string | null;
  pendingVersions: string[];
  /** Canonical conversation for this release's walkthrough, or null when
   *  nothing is pending (or the mint failed -- the UI then falls back to a
   *  per-load key). The UI mounts this session so a reload resumes the
   *  walkthrough rather than starting a second one. */
  walkthroughSessionKey: string | null;
  /** FRESH walkthrough lock, or null. Staleness is computed HERE (server
   *  clock) so the UI never does clock math -- a quiet/dead walkthrough
   *  reports null and the UI offers to start/continue normally. */
  inProgress: {
    sessionKey: string;
    targetVersion: string;
    startedAt: string;
    lastSeenAt: string;
  } | null;
}> {
  const override = envOverride();
  const dbPath = updateDbPath(params.mainWorkspace);
  const db = await readUpdateDb(dbPath).catch(() => null);
  const behind = db == null ? false : compareSemver(db.lastVersion, params.currentVersion) < 0;
  let pendingVersions: string[] = [];
  if (!override && behind && db) {
    try {
      pendingVersions = await listPendingUpdateVersions(
        db.lastVersion,
        params.currentVersion,
        params.shippedUpdatesDir,
        params.logger,
      );
    } catch {
      /* best-effort */
    }
  }
  // Truly pending only if there are shipped notes newer than lastVersion.
  // A bare version bump with no release notes is not pending -- the
  // boot-time check auto-clears that case, and this RPC reflects the same
  // truth for the UI so it doesn't render a modal over nothing.
  const pending = !override && behind && pendingVersions.length > 0;
  const walkthroughSessionKey = pending
    ? await ensureWalkthroughSessionKey({
        mainWorkspace: params.mainWorkspace,
        targetVersion: params.currentVersion,
      })
    : null;
  const lock = readLock(db);
  const inProgress =
    lock && isUpdateLockForVersion(lock, params.currentVersion) && isUpdateLockFresh(lock, Date.now())
      ? {
          sessionKey: lock.sessionKey,
          targetVersion: lock.targetVersion,
          startedAt: lock.startedAt,
          lastSeenAt: lock.lastSeenAt,
        }
      : null;
  return {
    pending,
    lastVersion: db?.lastVersion ?? null,
    currentVersion: params.currentVersion,
    clearedReason: db?.clearedReason ?? null,
    clearedOutcome: db?.clearedOutcome ?? null,
    disabledReason: override,
    pendingVersions,
    walkthroughSessionKey,
    inProgress,
  };
}

/**
 * Builds the per-turn system-prompt directive for main. Returns "" when the
 * gate is not pending (most turns). When pending, returns a short block that
 * tells main to load the main-update skill and proceed.
 *
 * Called from before_prompt_build on every main turn -- the injection fires
 * on every turn until the db is bumped by a terminal result or explicit
 * operator exit. No file marker, no one-shot flag: the db is the truth.
 */
export async function buildMainUpdateDirective(params: {
  mainWorkspace: string;
  currentVersion: string;
  shippedUpdatesDir: string;
  /** Session the prompt is being built for. Drives the walkthrough lock:
   *  the holder's directive keeps firing (and heartbeats the lock), other
   *  sessions get a stand-down notice while the lock is fresh. Omitted/empty
   *  -> behave as before the lock existed (directive fires; degrade open). */
  sessionKey?: string;
  logger?: UpdateGateLogger;
}): Promise<string> {
  const override = envOverride();
  if (override) {
    return "";
  }
  const dbPath = updateDbPath(params.mainWorkspace);
  const db = await readUpdateDb(dbPath).catch(() => null);
  if (!db) {
    return "";
  }
  if (compareSemver(db.lastVersion, params.currentVersion) >= 0) {
    return "";
  }

  // Second gate: there must be actual release-note files to walk through.
  // A bare version bump with no shipped notes is not pending. This is the
  // belt-and-braces equivalent of the auto-clear at boot -- by the time
  // this runs the boot hook should have cleared the db, but if we're in
  // a transitional window (boot failed, env override flipped, etc.) we
  // still don't want to nag the user about nothing.
  const pendingVersions = await listPendingUpdateVersions(
    db.lastVersion,
    params.currentVersion,
    params.shippedUpdatesDir,
    params.logger,
  );
  if (pendingVersions.length === 0) {
    return "";
  }

  // Walkthrough lock. Only a FRESH lock held by a DIFFERENT session changes
  // anything (stand-down notice instead of the update directive). A stale or
  // malformed lock is ignored -- the directive fires with a "previous
  // walkthrough went quiet" hint. No sessionKey -> full directive (never let
  // a lock-context gap suppress the update).
  const sessionKey = typeof params.sessionKey === "string" ? params.sessionKey : "";
  const lock = readLock(db);
  const now = Date.now();
  let staleLockHint = "";
  if (lock && sessionKey && isUpdateLockForVersion(lock, params.currentVersion)) {
    if (lock.sessionKey === sessionKey) {
      // Holder's own turn: heartbeat (throttled, best-effort).
      await refreshUpdateLockIfMine({
        mainWorkspace: params.mainWorkspace,
        sessionKey,
        targetVersion: params.currentVersion,
      });
    } else if (isUpdateLockFresh(lock, now)) {
      return [
        "",
        "## Platform update pending — already being handled in another chat",
        "",
        `An update walkthrough for this platform update is already in progress in another conversation (started ${minutesSince(lock.startedAt, now)}m ago, last active ${minutesSince(lock.lastSeenAt, now)}m ago). Do NOT start another walkthrough here and do not re-apply any update steps.`,
        "",
        '- **If THIS conversation was itself mid-walkthrough earlier, it has been taken over by another chat: STOP — even if the user says "continue", do not resume the walkthrough here.** Tell them it is now being finished in the other chat, and that they can bring it back here by asking you to take it over.',
        "- If the user asks about the update, tell them it is already being walked through in their other window and will finish there.",
        '- If the user says it is stuck or asks to run it HERE instead: load the `main-update` skill and follow its takeover step (`site_admin({ action: "begin_update", force: true })`) — never run two walkthroughs at once.',
        "",
        `This notice clears by itself when the other walkthrough finishes, or automatically if it goes quiet for ${Math.round(UPDATE_LOCK_STALE_MS / 60_000)} minutes — it cannot stick.`,
        "",
      ].join("\n");
    } else {
      staleLockHint = `\nNote: a previous walkthrough (another conversation) started ${minutesSince(lock.startedAt, now)}m ago but went quiet without finishing. Some steps may already be applied — every step is idempotent; verify the current state before redoing anything (Rules B/C/F).\n`;
    }
  } else if (lock && sessionKey) {
    staleLockHint =
      "\nNote: a walkthrough claim from an earlier platform version was ignored. Some earlier steps may already be applied — verify the current state before continuing (Rules B/C/F).\n";
  }

  return [
    "",
    "## Platform update pending",
    "",
    `The platform has been upgraded from ${db.lastVersion} to ${params.currentVersion}. Before any other work in this turn, load the \`main-update\` skill and walk the user through the release notes:`,
    "",
    "```",
    'skills_load({ skill: "main-update" })',
    "```",
    "",
    `**Shipped updates folder (resolved for this install):** \`${params.shippedUpdatesDir}\``,
    `**Update state file:** \`${updateDbPath(params.mainWorkspace)}\``,
    `**Pending release notes (${pendingVersions.length}):** ${pendingVersions.map((v) => `\`${v}.md\``).join(", ")}`,
    staleLockHint,
    "Follow the skill's instructions exactly. Never leave the operator trapped in the reduced update site: every terminal walkthrough records a truthful complete or partial outcome and releases the gate, and an operator request to use the site is honored immediately after recording the follow-up. The directive then stops appearing automatically.",
    "",
  ].join("\n");
}

async function clearUpdateGateUnserialized(params: ClearUpdateGateParams): Promise<ClearUpdateGateResult> {
  const dbPath = updateDbPath(params.mainWorkspace);
  const existing = await readUpdateDb(dbPath).catch(() => null);
  const existingVersion = existing?.lastVersion ?? "0.0.0";
  const target = params.currentVersion;
  const preservedExisting = compareSemver(existingVersion, target) > 0;
  const finalVersion = preservedExisting ? existingVersion : target;
  const outcome = params.outcome ?? "complete";
  // Deliberately built WITHOUT `inProgress` or `walkthroughSession`: recording
  // a terminal result always releases the walkthrough lock, whichever session
  // held it, and retires this release's walkthrough chat so the next release
  // gets its own.
  const entry: UpdateDb = {
    lastVersion: finalVersion,
    updatedAt: new Date().toISOString(),
    clearedOutcome: outcome,
  };
  if (params.clearedReason) {
    entry.clearedReason = params.clearedReason;
  }
  await writeUpdateDb(dbPath, entry);
  return { ok: true, lastVersion: finalVersion, preservedExisting, outcome };
}

/**
 * Mark the gate as caught up to (at least) `currentVersion`. Writes
 * `max(existing db.lastVersion, currentVersion)` to update-db.json.
 *
 * **Non-decreasing by construction.** If the db is already at a higher
 * version than what's being recorded, the existing value is preserved and
 * the function returns that. This protects against:
 *   - Mode 3 rerun walkthroughs ("rerun 0.1.8") regressing the marker on
 *     a host that has long since caught up past 0.1.8.
 *   - Boot-time clobbers (a fresh-install template overwriting a working db)
 *     getting compounded by another agent write at a lower version.
 *   - Any future caller assuming a lower version that turns out to be wrong.
 *
 * `updatedAt` is always refreshed so the audit trail records the call even
 * when the version did not change.
 */
export async function clearUpdateGate(params: ClearUpdateGateParams): Promise<ClearUpdateGateResult> {
  // Serialized with the lock ops (same chain): otherwise a concurrent lock
  // heartbeat holding a pre-clear read of the db could write it back and
  // resurrect both the lock and the OLD lastVersion -- re-firing the gate
  // after a completed walkthrough.
  return serializeLockOp(() => clearUpdateGateUnserialized(params));
}

/**
 * Explicit UI deferral. The main-agent reminder is written before the update
 * marker advances, so success can never release the reduced site without
 * leaving the promised continuation instruction behind.
 */
export async function skipUpdateGate(params: { mainWorkspace: string; currentVersion: string }): Promise<
  ClearUpdateGateResult & {
    fromVersion: string;
    reminder: string;
    alreadySkipped: boolean;
  }
> {
  return serializeLockOp(async () => {
    const dbPath = updateDbPath(params.mainWorkspace);
    const db = await readUpdateDb(dbPath);
    if (!db) {
      throw new Error("Update state is unavailable");
    }

    if (compareSemver(db.lastVersion, params.currentVersion) >= 0) {
      const priorSkip = /^operator-skipped-update-(.+)-to-(.+)$/.exec(db.clearedReason ?? "");
      if (
        db.clearedOutcome !== "operator-deferred" ||
        !priorSkip ||
        compareSemver(priorSkip[2], params.currentVersion) !== 0
      ) {
        throw new Error("There is no pending update to skip");
      }
      const reminder = await prependSkippedUpdateReminder({
        mainWorkspace: params.mainWorkspace,
        fromVersion: priorSkip[1],
        toVersion: priorSkip[2],
      });
      return {
        ok: true,
        lastVersion: db.lastVersion,
        preservedExisting: compareSemver(db.lastVersion, params.currentVersion) > 0,
        outcome: "operator-deferred",
        fromVersion: priorSkip[1],
        reminder,
        alreadySkipped: true,
      };
    }

    const fromVersion = db.lastVersion;
    const reminder = await prependSkippedUpdateReminder({
      mainWorkspace: params.mainWorkspace,
      fromVersion,
      toVersion: params.currentVersion,
    });
    const result = await clearUpdateGateUnserialized({
      mainWorkspace: params.mainWorkspace,
      currentVersion: params.currentVersion,
      clearedReason: `operator-skipped-update-${fromVersion}-to-${params.currentVersion}`,
      outcome: "operator-deferred",
    });
    return { ...result, fromVersion, reminder, alreadySkipped: false };
  });
}

/**
 * Pre-update notification stub. The deploy pipeline will eventually call a
 * runtime RPC (update.notify) with the incoming target version before the
 * runtime is taken down. Until the remote API exists this is a logging
 * skeleton so the contract is in place without introducing dead code paths.
 */
export async function prepareForUpdate(params: {
  targetVersion: string;
  logger?: { info: (msg: string) => void };
}): Promise<{ ok: true; acknowledged: string }> {
  const log = params.logger ?? console;
  log.info(`[update-gate] prepareForUpdate stub: targetVersion=${params.targetVersion}`);
  return { ok: true, acknowledged: params.targetVersion };
}
