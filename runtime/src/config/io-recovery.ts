// Boot-time recovery for 1p.json corruption.
//
// When loadConfig() throws because the file fails to parse or fails strict
// schema validation, this module walks the .bak rotation ring most-recent-first
// and restores the first backup that parses cleanly. The corrupted original is
// kept aside as 1p.json.broken.<ISO-timestamp> and a JSON-line record is
// appended to ~/.1p/config-recovery.log so an agent or operator can see
// what happened on next session start.
//
// Recovery is a DESTRUCTIVE write (the live config is swapped for a backup
// that is always at least one write behind), so it only runs where a dead
// config means a dead product: the runtime process opts in at boot via
// enableConfigRecoveryForThisProcess(). Every other process — including
// read-only CLI commands like `1p status` — reports the invalid config
// honestly and leaves the file alone. This matters beyond honesty: a CLI run
// under the wrong user (e.g. root kubectl exec in a tenant pod) can fail
// validation for purely environmental reasons (plugin ownership gate) and
// must never "repair" a config the runtime is happily running with.
// PLAYER_ONE_CONFIG_RECOVERY overrides in both directions: 0/false/no/off
// disables recovery even in the runtime; any other non-empty value enables it
// in any process (explicit operator opt-in).

import path from "node:path";
import { replaceByRenameSync } from "../infra/replace-by-rename.js";
import { CONFIG_BACKUP_COUNT } from "./backup-rotation.js";

export const RECOVERY_LOG_BASENAME = "config-recovery.log";

// Per-process latch: prevents a recursive recovery loop within a single
// failure-recovery-retry sequence. Set when recovery enters, cleared by
// the caller after a clean loadConfig() return. So:
//  - Within one recovery: only one attempt (no infinite loop on a bad .bak).
//  - Across the runtime lifetime: a later hot-reload corruption can still
//    recover, because the previous successful load cleared the flag.
//  - On process exit: cleared naturally (module re-imported in the new process).
let recoveryAttemptedThisProcess = false;

export function clearConfigRecoveryAttempted(): void {
  recoveryAttemptedThisProcess = false;
}

export type ConfigRecoveryRecord = {
  ts: string;
  reason: string;
  configPath: string;
  brokenPath: string;
  brokenBytes: number;
  restoredFrom: string;
  restoredBytes: number;
  acknowledged: boolean;
};

export type ConfigRecoveryDeps = {
  fs: typeof import("node:fs");
  json5: { parse: (raw: string) => unknown };
};

export type ConfigRecoverySourceSnapshot = {
  exists: boolean;
  raw: string | null;
};

export type ConfigRecoveryOptions = {
  validateCandidate?: (candidateRaw: string) => boolean;
  /** Exact live source observed by the read which requested recovery. */
  expectedSource?: ConfigRecoverySourceSnapshot;
  /** Assert that the caller still owns the shared config-write lease. */
  assertOwned?: () => void;
};

export class ConfigRecoveryConflictError extends Error {
  readonly code = "CONFIG_RECOVERY_CONFLICT";

  constructor(
    message = "Config changed while recovery was being prepared; recovery was aborted.",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ConfigRecoveryConflictError";
  }
}

// Gateway-process opt-in. A module flag (not an env var) so the opt-in does
// not leak into child processes the runtime spawns — those are back to
// CLI-like semantics and must not run destructive recovery either.
let processOptedIntoRecovery = false;

export function enableConfigRecoveryForThisProcess(): void {
  processOptedIntoRecovery = true;
}

// Recovery runs when the runtime boot opted in (see module header), unless
// PLAYER_ONE_CONFIG_RECOVERY overrides: 0/false/no/off forces it off anywhere,
// any other non-empty value forces it on anywhere. Rationale for the runtime
// default: a CrashLoopBackOff on a corrupt config is worse than a backup
// restore the operator can inspect after the fact.
export function isConfigRecoveryEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.PLAYER_ONE_CONFIG_RECOVERY;
  if (typeof raw === "string" && raw.trim() !== "") {
    const v = raw.trim().toLowerCase();
    return !(v === "0" || v === "false" || v === "no" || v === "off");
  }
  return processOptedIntoRecovery;
}

export function isRecoveryEligibleError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const code = (err as { code?: string }).code;
    if (code === "INVALID_CONFIG") {
      return true;
    }
  }
  if (err instanceof SyntaxError) {
    const msg = err.message ?? "";
    if (/JSON|json|Unexpected/.test(msg)) {
      return true;
    }
  }
  return false;
}

export function describeRecoveryReason(err: unknown): string {
  if (err && typeof err === "object" && (err as { code?: string }).code === "INVALID_CONFIG") {
    const details = (err as { details?: string }).details;
    return details ? `schema-invalid: ${truncate(details, 400)}` : "schema-invalid";
  }
  if (err instanceof Error) {
    return `parse: ${truncate(err.message, 400)}`;
  }
  return `unknown: ${truncate(String(err), 400)}`;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function listBackupCandidates(configPath: string, deps?: ConfigRecoveryDeps): string[] {
  const candidates: string[] = [`${configPath}.bak`];
  for (let i = 1; i < CONFIG_BACKUP_COUNT; i += 1) {
    candidates.push(`${configPath}.bak.${i}`);
  }
  // The ring rotates per write, so a fault that survives a few writes fills
  // every slot with itself. The dated copies are one per day and are tried
  // last, newest first: they are the only candidates with real time-depth.
  candidates.push(...listDatedBackupCandidates(configPath, deps));
  return candidates;
}

function listDatedBackupCandidates(configPath: string, deps?: ConfigRecoveryDeps): string[] {
  if (!deps) {
    return [];
  }
  const dir = path.dirname(configPath);
  const prefix = `${path.basename(configPath)}.good.`;
  let entries: string[];
  try {
    entries = deps.fs.readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((name) => name.startsWith(prefix))
    .toSorted()
    .toReversed()
    .map((name) => path.join(dir, name));
}

function buildBrokenPath(configPath: string, deps: ConfigRecoveryDeps, now: Date): string {
  const ts = now.toISOString().replace(/[:.]/g, "-");
  const base = `${configPath}.broken.${ts}`;
  if (!deps.fs.existsSync(base)) {
    return base;
  }
  for (let suffix = 1; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!deps.fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`unable to allocate unique broken path next to ${configPath}`);
}

function readConfigRecoverySource(configPath: string, deps: ConfigRecoveryDeps): ConfigRecoverySourceSnapshot {
  if (!deps.fs.existsSync(configPath)) {
    return { exists: false, raw: null };
  }
  return { exists: true, raw: deps.fs.readFileSync(configPath, "utf-8") };
}

function assertConfigRecoverySourceUnchanged(
  configPath: string,
  expected: ConfigRecoverySourceSnapshot,
  deps: ConfigRecoveryDeps,
): void {
  let actual: ConfigRecoverySourceSnapshot;
  try {
    actual = readConfigRecoverySource(configPath, deps);
  } catch (cause) {
    throw new ConfigRecoveryConflictError(undefined, { cause });
  }
  if (actual.exists !== expected.exists || actual.raw !== expected.raw) {
    throw new ConfigRecoveryConflictError();
  }
}

function removeRecoveryArtifact(pathname: string, deps: ConfigRecoveryDeps): void {
  try {
    deps.fs.unlinkSync(pathname);
  } catch {
    // best-effort cleanup; the authoritative config was not replaced
  }
}

/**
 * Attempt to recover a corrupt 1p.json from the .bak rotation ring.
 *
 * Returns the recovery record if a backup parsed cleanly and was restored.
 * Returns null if no backup in the ring was usable (caller should re-throw
 * the original load error).
 *
 * Side effects when a candidate is found:
 *  - Copies the current corrupt file aside (collision-safe timestamped name).
 *  - Atomically writes the candidate over configPath (tmp + rename).
 *  - Preserves the original file's uid/gid on both files (best-effort), so a
 *    recovery running as a different user never locks the runtime out of its
 *    own config.
 *  - Appends a JSON-line record to <configDir>/config-recovery.log.
 *
 * Parse-ok is always the gate; `opts.validateCandidate` tightens it. Callers
 * pass a full-schema validator for schema-invalid triggers: if no backup in
 * the ring validates either, the failure is environmental (the config is not
 * the problem) and restoring would only discard the newest write — so nothing
 * is touched. Parse-failure triggers stay parse-ok-only: when the live file
 * is unparseable garbage, any parseable backup is an improvement. The caller
 * re-runs the full load against the restored file; if that still fails,
 * recovery does not re-enter (one shot).
 */
export function recoverConfigFromBackupRing(
  configPath: string,
  reason: string,
  deps: ConfigRecoveryDeps,
  opts: ConfigRecoveryOptions = {},
): ConfigRecoveryRecord | null {
  if (recoveryAttemptedThisProcess) {
    return null;
  }
  recoveryAttemptedThisProcess = true;

  const expectedSource = opts.expectedSource ?? readConfigRecoverySource(configPath, deps);
  if (!expectedSource.exists) {
    return null;
  }
  assertConfigRecoverySourceUnchanged(configPath, expectedSource, deps);

  for (const candidate of listBackupCandidates(configPath, deps)) {
    if (!deps.fs.existsSync(candidate)) {
      continue;
    }

    let candidateRaw: string;
    try {
      candidateRaw = deps.fs.readFileSync(candidate, "utf-8");
      deps.json5.parse(candidateRaw);
    } catch {
      continue;
    }
    if (opts.validateCandidate && !opts.validateCandidate(candidateRaw)) {
      continue;
    }

    // Prepare all recoverable artifacts before touching the authoritative
    // path. Recheck the exact source immediately before each destructive
    // step so a raw editor which does not honor our lock is never clobbered.
    assertConfigRecoverySourceUnchanged(configPath, expectedSource, deps);
    opts.assertOwned?.();
    const brokenStat = deps.fs.statSync(configPath);
    const brokenPath = buildBrokenPath(configPath, deps, new Date());
    const tmpPath = `${configPath}.${process.pid}.recover.tmp`;
    try {
      deps.fs.writeFileSync(tmpPath, candidateRaw, { mode: 0o600 });
      assertConfigRecoverySourceUnchanged(configPath, expectedSource, deps);
      opts.assertOwned?.();
      deps.fs.copyFileSync(configPath, brokenPath);
      try {
        deps.fs.chmodSync(brokenPath, 0o600);
        // Keep the original owner: the copy is created as the recovering
        // process's user, which may not be the user the runtime runs as.
        deps.fs.chownSync(brokenPath, brokenStat.uid, brokenStat.gid);
      } catch {
        // best-effort permission hardening
      }

      try {
        assertConfigRecoverySourceUnchanged(configPath, expectedSource, deps);
        opts.assertOwned?.();
        replaceByRenameSync(tmpPath, configPath, (from, to) => deps.fs.renameSync(from, to));
      } catch (renameErr) {
        const code = (renameErr as { code?: string }).code;
        if (code !== "EPERM" && code !== "EEXIST") {
          throw renameErr;
        }
        assertConfigRecoverySourceUnchanged(configPath, expectedSource, deps);
        opts.assertOwned?.();
        deps.fs.copyFileSync(tmpPath, configPath);
        try {
          deps.fs.chmodSync(configPath, 0o600);
        } catch {
          /* best-effort */
        }
      }
    } catch (error) {
      removeRecoveryArtifact(tmpPath, deps);
      removeRecoveryArtifact(brokenPath, deps);
      if (error instanceof ConfigRecoveryConflictError) {
        recoveryAttemptedThisProcess = false;
      }
      throw error;
    } finally {
      removeRecoveryArtifact(tmpPath, deps);
    }
    try {
      // Restore the original uid/gid: a recovery performed by a different
      // user (root exec session, misconfigured service) must not leave the
      // config unreadable to the runtime's own user. No-op when the owner
      // already matches; fails silently where chown is not permitted.
      deps.fs.chownSync(configPath, brokenStat.uid, brokenStat.gid);
    } catch {
      /* best-effort */
    }

    const record: ConfigRecoveryRecord = {
      ts: new Date().toISOString(),
      reason,
      configPath,
      brokenPath,
      brokenBytes: brokenStat.size,
      restoredFrom: candidate,
      restoredBytes: Buffer.byteLength(candidateRaw, "utf-8"),
      acknowledged: false,
    };

    const logPath = path.join(path.dirname(configPath), RECOVERY_LOG_BASENAME);
    try {
      deps.fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // best-effort: a missing log is preferable to blocking the recovery
    }

    return record;
  }

  return null;
}
