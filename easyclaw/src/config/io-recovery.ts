// Boot-time recovery for openclaw.json corruption.
//
// When loadConfig() throws because the file fails to parse or fails strict
// schema validation, this module walks the .bak rotation ring most-recent-first
// and restores the first backup that parses cleanly. The corrupted original is
// kept aside as openclaw.json.broken.<ISO-timestamp> and a JSON-line record is
// appended to ~/.openclaw/config-recovery.log so an agent or operator can see
// what happened on next session start.
//
// Gated by OPENCLAW_CONFIG_RECOVERY=1 — the gateway boot opts in; the CLI does
// not, so `openclaw config validate` keeps reporting invalid files honestly.

import path from "node:path";

import { CONFIG_BACKUP_COUNT } from "./backup-rotation.js";

export const RECOVERY_LOG_BASENAME = "config-recovery.log";

// Per-process latch: prevents a recursive recovery loop within a single
// failure-recovery-retry sequence. Set when recovery enters, cleared by
// the caller after a clean loadConfig() return. So:
//  - Within one recovery: only one attempt (no infinite loop on a bad .bak).
//  - Across the gateway lifetime: a later hot-reload corruption can still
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

// Default ON. Set OPENCLAW_CONFIG_RECOVERY=0 / false / no / off to disable.
// Any other value (including empty, unset, "1", "true") leaves recovery enabled.
// Rationale: a CrashLoopBackOff on a corrupt config is worse than a backup
// restore the operator can inspect after the fact, so the safer behaviour is
// the default.
export function isConfigRecoveryEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.OPENCLAW_CONFIG_RECOVERY;
  if (typeof raw !== "string") return true;
  const v = raw.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "no" || v === "off");
}

export function isRecoveryEligibleError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const code = (err as { code?: string }).code;
    if (code === "INVALID_CONFIG") return true;
  }
  if (err instanceof SyntaxError) {
    const msg = err.message ?? "";
    if (/JSON|json|Unexpected/.test(msg)) return true;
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

function listBackupCandidates(configPath: string): string[] {
  const candidates: string[] = [`${configPath}.bak`];
  for (let i = 1; i < CONFIG_BACKUP_COUNT; i += 1) {
    candidates.push(`${configPath}.bak.${i}`);
  }
  return candidates;
}

function buildBrokenPath(
  configPath: string,
  deps: ConfigRecoveryDeps,
  now: Date,
): string {
  const ts = now.toISOString().replace(/[:.]/g, "-");
  const base = `${configPath}.broken.${ts}`;
  if (!deps.fs.existsSync(base)) return base;
  for (let suffix = 1; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!deps.fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`unable to allocate unique broken path next to ${configPath}`);
}

/**
 * Attempt to recover a corrupt openclaw.json from the .bak rotation ring.
 *
 * Returns the recovery record if a backup parsed cleanly and was restored.
 * Returns null if no backup in the ring was usable (caller should re-throw
 * the original load error).
 *
 * Side effects when a candidate is found:
 *  - Copies the current corrupt file aside (collision-safe timestamped name).
 *  - Atomically writes the candidate over configPath (tmp + rename).
 *  - Appends a JSON-line record to <configDir>/config-recovery.log.
 *
 * No schema validation here — parse-ok is the gate. The caller re-runs the
 * full load (including schema validation) against the restored file. If the
 * restored file also fails validation, recovery does not re-enter (one shot).
 */
export function recoverConfigFromBackupRing(
  configPath: string,
  reason: string,
  deps: ConfigRecoveryDeps,
): ConfigRecoveryRecord | null {
  if (recoveryAttemptedThisProcess) return null;
  recoveryAttemptedThisProcess = true;

  if (!deps.fs.existsSync(configPath)) return null;

  for (const candidate of listBackupCandidates(configPath)) {
    if (!deps.fs.existsSync(candidate)) continue;

    let candidateRaw: string;
    try {
      candidateRaw = deps.fs.readFileSync(candidate, "utf-8");
      deps.json5.parse(candidateRaw);
    } catch {
      continue;
    }

    const brokenStat = deps.fs.statSync(configPath);
    const brokenPath = buildBrokenPath(configPath, deps, new Date());
    deps.fs.copyFileSync(configPath, brokenPath);
    try {
      deps.fs.chmodSync(brokenPath, 0o600);
    } catch {
      // best-effort permission hardening
    }

    const tmpPath = `${configPath}.${process.pid}.recover.tmp`;
    deps.fs.writeFileSync(tmpPath, candidateRaw, { mode: 0o600 });
    try {
      deps.fs.renameSync(tmpPath, configPath);
    } catch (renameErr) {
      const code = (renameErr as { code?: string }).code;
      if (code === "EPERM" || code === "EEXIST") {
        deps.fs.copyFileSync(tmpPath, configPath);
        try {
          deps.fs.chmodSync(configPath, 0o600);
        } catch {
          /* best-effort */
        }
        try {
          deps.fs.unlinkSync(tmpPath);
        } catch {
          /* best-effort */
        }
      } else {
        try {
          deps.fs.unlinkSync(tmpPath);
        } catch {
          /* best-effort */
        }
        throw renameErr;
      }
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
