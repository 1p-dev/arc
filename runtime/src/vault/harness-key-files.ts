import fs from "node:fs";
import path from "node:path";
import { buildAgentRuntimeBaseEnv } from "../infra/agent-runtime-env.js";
import { requireGatewayRuntimeIdentity } from "../infra/exec-runtime.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getSessionProjectId } from "../projects/store.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { readHarnessKeys } from "../sessions/harness-keys-store.js";
import { createVaultHarnessContext } from "./access.js";
import { getVaultBrokerControl } from "./broker-control.js";
import { startKeyFileHolder, stopKeyFileHolder } from "./harness-key-file-holder.js";
import {
  everyLiveHarnessKeyFile,
  forgetHarnessKeyFile,
  liveHarnessKeyFiles,
  rememberHarnessKeyFile,
  type LiveHarnessKeyFile,
} from "./harness-key-file-registry.js";
import {
  anyRemoteHarnessKeyFile,
  ensureRemoteHarnessKeyFiles,
  hasHarnessKeyFileSink,
  releaseRemoteHarnessKeyFiles,
  revalidateRemoteHarnessKeyFiles,
} from "./harness-key-files-remote.js";
import type { HarnessKeyRef } from "./harness-key-refs.js";
import { parseVaultMaterialDirName } from "./material-dirs.js";
import { getVaultService } from "./runtime.js";
import { VaultAccessDeniedError } from "./service.js";
import type { VaultActorRef, VaultAuthorizationContext } from "./types.js";

/**
 * The key files of a coding-harness session, which last as long as the session
 * does.
 *
 * The harness is the Vault recipient (`harness` principal): the operator said
 * yes to this key for Claude Code in a project, and the session that started
 * the harness named the items it needs (`teammate` start, `keys`). The first
 * turn of the session writes one file for each, through the Vault's own
 * launcher (`harness-key-file-holder.ts`), and every process the acpx plugin
 * starts for the session is handed the paths in environment variables
 * (`readHarnessKeyFileEnvironment`). The files do not go with the turn: a
 * session keeps them across its turns (Frank, 2026-11-17), and they go when the
 * session closes, is stopped or is halted (`releaseHarnessKeyFiles`, called
 * where the manager lets the runtime go), when the key is withdrawn (by the
 * operator, or by an agent that may share the item), or when the launcher
 * ends. A gateway restart or crash ends the
 * launchers with it, and what a killed one leaves is the sweep's
 * (`vault/material-sweep.ts`), which never removes a directory whose launcher
 * is running.
 *
 * The gateway never reads a value, and the session that started the harness
 * holds no grant, so none of its own commands can reach the key. The path stays
 * the same for the whole life of a file, so a variable read at one turn still
 * names the file at the next. A withdrawn grant removes that file at the next
 * turn at the latest, and within a minute while the session sits idle
 * (`revalidateHarnessKeyFiles`).
 */

const log = createSubsystemLogger("vault");

const CONSUMER = "harness-key-file";
const PURPOSE = "a key file for a harness session";
const LAUNCHER = "/usr/local/bin/player-one-vault";
const REVALIDATE_EVERY_MS = 60_000;

export type HarnessKeyFileInput = {
  /** The harness session (`agent:claude:acp:<uuid>`). */
  sessionKey: string;
  /** The harness (`claude`, `codex`). */
  harness: string;
  /** The folder the session works in, for the audit row only. */
  workdir: string;
};

export type HarnessKeyFiles = {
  /** The variables that name the files, which the plugin hands to every process it starts for the session. */
  environment: Record<string, string>;
  /** One plain line for the harness about keys it was started with and has no file for now, when there are any. */
  notice?: string;
};

type Deps = {
  getService?: typeof getVaultService;
  broker?: Pick<ReturnType<typeof getVaultBrokerControl>, "register" | "revoke">;
  readKeys?: (sessionKey: string) => HarnessKeyRef[];
  projectOf?: (sessionKey: string) => string;
  runtimeIdentity?: () => string;
  /** Test seam for the launcher: the path of an executable that takes its arguments. */
  launcher?: string;
  /** How long the launcher has to say where it put the file (tests). */
  readyTimeoutMs?: number;
  /** How often idle sessions are checked again; 0 starts no timer (tests). */
  revalidateEveryMs?: number;
};

/** One turn or one stop at a time for each session, so two callers never start the same file twice. */
const chains = new Map<string, Promise<unknown>>();

const slotOf = (sessionKey: string): string => sessionKey.trim().toLowerCase();

function inOrder<T>(sessionKey: string, work: () => Promise<T>): Promise<T> {
  const slot = slotOf(sessionKey);
  const next = (chains.get(slot) ?? Promise.resolve()).catch(() => undefined).then(work);
  chains.set(slot, next);
  const settled = () => {
    if (chains.get(slot) === next) {
      chains.delete(slot);
    }
  };
  void next.then(settled, settled);
  return next;
}

/**
 * The recipient of a session's key files: the harness agent whose session it
 * is, by the session key's own agent (harness agents plan, contract 8). The
 * seeded `claude` and `codex` carry their harnesses' names, so for them it is
 * the harness the caller names, as before; for an agent of the operator's own
 * it is that agent, never its harness, so a grant to one harness agent never
 * writes a file for another on the same harness.
 */
function recipientOf(sessionKey: string, harness: string): string {
  return (parseAgentSessionKey(sessionKey)?.agentId ?? harness).trim().toLowerCase();
}

function contextOf(sessionKey: string, harness: string, runtimeIdentity: string | undefined, deps: Deps) {
  return createVaultHarnessContext({
    harnessId: recipientOf(sessionKey, harness),
    sessionKey,
    projectId: (deps.projectOf ?? getSessionProjectId)(sessionKey),
    runtimeIdentity,
    consumer: CONSUMER,
    purpose: PURPOSE,
  });
}

type VaultServiceLike = Awaited<ReturnType<typeof getVaultService>>;

function launcherEnvironment(): Record<string, string> {
  return buildAgentRuntimeBaseEnv({ sourceEnv: process.env, installationProfile: "vault-native" });
}

/** The launcher's directory for a file that is no longer wanted, when the launcher left it (it was killed): the sweep would take it later. */
function removeLeftoverDirectory(file: LiveHarnessKeyFile): void {
  const directory = path.dirname(file.path);
  if (parseVaultMaterialDirName(path.basename(directory)) && fs.existsSync(directory)) {
    fs.rmSync(directory, { recursive: true, force: true });
    log.warn(`evt=harness_key_file_leftover session=${file.sessionKey} item=${file.itemId} removed=1`);
  }
}

/**
 * Writes the file for one key: a broker session for the launcher to resolve
 * with, spent as soon as the launcher has named the file. Nothing after the
 * launcher starts can throw, so a launcher is never left behind unaccounted for.
 */
async function startFile(
  service: VaultServiceLike,
  broker: NonNullable<Deps["broker"]>,
  context: VaultAuthorizationContext,
  key: HarnessKeyRef,
  session: { sessionKey: string; harness: string },
  deps: Deps,
): Promise<LiveHarnessKeyFile> {
  const { binding } = await service.requestUse(context, { itemId: key.itemId, policy: { protocol: "command" } });
  const opened = await service.openUseSession(context, { bindingId: binding.id });
  let held: Awaited<ReturnType<typeof startKeyFileHolder>>;
  try {
    await broker.register(opened, context);
    held = await startKeyFileHolder({
      launcher: deps.launcher ?? LAUNCHER,
      env: key.env,
      itemId: key.itemId,
      capability: opened.capability,
      baseEnv: launcherEnvironment(),
      readyTimeoutMs: deps.readyTimeoutMs,
    });
  } finally {
    try {
      service.releaseUseSession(context, opened.session.id);
    } catch {
      // The session ends with the launcher's resolve or its own timeout either way.
    }
    await broker.revoke("session", opened.session.id).catch(() => undefined);
  }
  return {
    sessionKey: session.sessionKey,
    harness: session.harness,
    itemId: key.itemId,
    env: key.env,
    label: key.label,
    path: held.path,
    child: held.child,
  };
}

async function stopFile(file: LiveHarnessKeyFile, why: string): Promise<void> {
  forgetHarnessKeyFile(file);
  await stopKeyFileHolder(file.child);
  removeLeftoverDirectory(file);
  log.info(`evt=harness_key_file_removed session=${file.sessionKey} item=${file.itemId} why=${why}`);
}

/** A file is live while its launcher runs and its file is there. */
function stillThere(file: LiveHarnessKeyFile): boolean {
  return file.child.exitCode === null && file.child.signalCode === null && fs.existsSync(file.path);
}

/** Registers a file that was just written, and has the registry forget it when its launcher ends. */
function watchFile(file: LiveHarnessKeyFile, deps: Deps): boolean {
  rememberHarnessKeyFile(file);
  file.child.once("exit", () => {
    if (liveHarnessKeyFiles(file.sessionKey)?.get(file.env) === file) {
      forgetHarnessKeyFile(file);
      log.info(`evt=harness_key_file_ended session=${file.sessionKey} item=${file.itemId}`);
    }
  });
  scheduleRevalidation(deps);
  // A launcher that ended before the listener was attached.
  if (file.child.exitCode !== null || file.child.signalCode !== null) {
    forgetHarnessKeyFile(file);
    return false;
  }
  return true;
}

type WithoutFile = { key: HarnessKeyRef; revokedBy: VaultActorRef | undefined };

/**
 * Who took a key away, as the harness reads it. On mai (2026-11-17) the agent
 * that made the item revoked the harness's grant and the harness was told "the
 * operator has withdrawn it", so the line names whoever did: the operator, or
 * the agent by its id, the Vault's own name for it (it holds no config to find
 * a display name in). A key that went another way, its item removed, disabled
 * or expired or a block written over it, names nobody.
 */
function whoWithdrew(revokedBy: VaultActorRef | undefined): string {
  if (revokedBy?.principalType === "operator") {
    return "the operator has withdrawn it";
  }
  if (revokedBy?.principalType === "agent" && revokedBy.principalId) {
    return `the agent ${revokedBy.principalId} has withdrawn it`;
  }
  return "it is no longer granted to you";
}

/** The line about keys with no file at this turn, which goes after the message, or undefined when every key has one. */
function keyFileNotice(withoutFile: readonly WithoutFile[]): string | undefined {
  if (withoutFile.length === 0) {
    return undefined;
  }
  const each = withoutFile
    .map(({ key, revokedBy }) => `${key.env} (${key.label}): ${whoWithdrew(revokedBy)}`)
    .join("; for ");
  return `Arc: there is no file now for ${each}. Ask your manager if you still need ${withoutFile.length === 1 ? "it" : "them"}.`;
}

/**
 * The session's key files as they should be for the turn about to start:
 * written for each key still granted that has none, kept as they are for the
 * rest, removed for a key whose grant is gone. Undefined when the session was
 * started with no keys.
 */
export async function ensureHarnessKeyFiles(
  input: HarnessKeyFileInput,
  deps: Deps = {},
): Promise<HarnessKeyFiles | undefined> {
  const keys = (deps.readKeys ?? readHarnessKeys)(input.sessionKey);
  if (keys.length === 0) {
    return undefined;
  }
  return await inOrder(input.sessionKey, async () => {
    const runtimeIdentity =
      deps.runtimeIdentity?.() ?? requireGatewayRuntimeIdentity("A harness's key file").runtimeIdentity;
    const context = contextOf(input.sessionKey, input.harness, runtimeIdentity, deps);
    const service = await (deps.getService ?? getVaultService)();
    const broker = deps.broker ?? getVaultBrokerControl();
    const withoutFile: WithoutFile[] = [];
    // Naming who withdrew a key never costs the turn: a read that fails names nobody.
    const revokedBy = (itemId: string) => {
      try {
        return service.harnessGrantRevokedBy(context, itemId);
      } catch {
        return undefined;
      }
    };
    const noFile = (key: HarnessKeyRef) => withoutFile.push({ key, revokedBy: revokedBy(key.itemId) });
    // A harness on a paired computer: its stream writes the files there (`harness-key-files-remote.ts`).
    if (hasHarnessKeyFileSink(input.sessionKey)) {
      const remote = await ensureRemoteHarnessKeyFiles({ sessionKey: input.sessionKey, keys, context, service }).catch(
        (error: unknown) => {
          throw new Error(
            `A key file for this session could not be prepared (${error instanceof Error ? error.message : "unknown error"}), so the turn was not started.`,
            { cause: error },
          );
        },
      );
      remote.withoutFile.forEach(noFile);
      scheduleRevalidation(deps);
      const notice = keyFileNotice(withoutFile);
      return { environment: remote.environment, ...(notice ? { notice } : {}) };
    }
    for (const key of keys) {
      const live = liveHarnessKeyFiles(input.sessionKey)?.get(key.env);
      if (!(await service.harnessHoldsUse(context, key.itemId))) {
        if (live) {
          await stopFile(live, "withdrawn");
        }
        noFile(key);
        continue;
      }
      if (live && stillThere(live)) {
        continue;
      }
      if (live) {
        await stopFile(live, "gone");
      }
      try {
        const file = await startFile(service, broker, context, key, input, deps);
        if (!watchFile(file, deps)) {
          throw new Error("the launcher ended as soon as it had written the file");
        }
        service.recordHarnessKeyFile(context, { itemId: key.itemId, folder: input.workdir });
      } catch (error) {
        if (error instanceof VaultAccessDeniedError) {
          // The grant went between the check and the open.
          noFile(key);
          continue;
        }
        throw new Error(
          `A key file for this session could not be prepared (${error instanceof Error ? error.message : "unknown error"}), so the turn was not started.`,
          { cause: error },
        );
      }
    }
    const environment = Object.fromEntries(
      [...(liveHarnessKeyFiles(input.sessionKey)?.values() ?? [])].map((file) => [file.env, file.path]),
    );
    const notice = keyFileNotice(withoutFile);
    return { environment, ...(notice ? { notice } : {}) };
  });
}

/**
 * Removes every key file of the session: it has closed, been stopped or halted,
 * or its runtime is let go. Behind a turn that is still writing them, so a stop
 * that arrives while the first turn starts does not leave them behind.
 */
export async function releaseHarnessKeyFiles(sessionKey: string, why = "released"): Promise<void> {
  if (!liveHarnessKeyFiles(sessionKey) && !chains.has(slotOf(sessionKey)) && !hasHarnessKeyFileSink(sessionKey)) {
    return;
  }
  await inOrder(sessionKey, async () => {
    await Promise.all([...(liveHarnessKeyFiles(sessionKey)?.values() ?? [])].map((file) => stopFile(file, why)));
    await releaseRemoteHarnessKeyFiles(sessionKey, why);
  });
}

/** Checks in a row that failed to answer, which a file is kept through before it is removed (the check fails closed). */
const FAILED_CHECKS_BEFORE_REMOVAL = 3;
const failedChecks = new WeakMap<LiveHarnessKeyFile, number>();

/**
 * Checks every live file again: a key whose grant has gone is removed, a check
 * that keeps failing removes it too, and the directory of a file that is still
 * wanted is touched, so a sweep that judges an older helper's directory by its
 * age (no pid in the name) never takes it.
 */
export async function revalidateHarnessKeyFiles(deps: Deps = {}): Promise<void> {
  const files = everyLiveHarnessKeyFile();
  if (files.length === 0 && !anyRemoteHarnessKeyFile()) {
    return;
  }
  const service = await (deps.getService ?? getVaultService)();
  await revalidateRemoteHarnessKeyFiles(service, (sessionKey, recipient) =>
    contextOf(sessionKey, recipient, undefined, deps),
  ).catch((error: unknown) => {
    log.warn(
      `evt=harness_key_file_revalidate_failed remote=1 error=${error instanceof Error ? error.message : String(error)}`,
    );
  });
  await Promise.all(
    files.map((file) =>
      inOrder(file.sessionKey, async () => {
        if (liveHarnessKeyFiles(file.sessionKey)?.get(file.env) !== file) {
          return;
        }
        let granted: boolean;
        try {
          granted = await service.harnessHoldsUse(
            contextOf(file.sessionKey, file.harness, undefined, deps),
            file.itemId,
          );
        } catch (error) {
          const failed = (failedChecks.get(file) ?? 0) + 1;
          failedChecks.set(file, failed);
          log.warn(
            `evt=harness_key_file_check_failed session=${file.sessionKey} item=${file.itemId} failed=${failed} error=${error instanceof Error ? error.message : String(error)}`,
          );
          if (failed >= FAILED_CHECKS_BEFORE_REMOVAL) {
            await stopFile(file, "check-failed");
          }
          return;
        }
        failedChecks.delete(file);
        if (!granted) {
          await stopFile(file, "withdrawn");
          return;
        }
        const now = new Date();
        try {
          fs.utimesSync(path.dirname(file.path), now, now);
        } catch {
          // The directory is gone: the launcher ended, and its exit forgets the file.
        }
      }).catch((error: unknown) => {
        log.warn(
          `evt=harness_key_file_revalidate_failed error=${error instanceof Error ? error.message : String(error)}`,
        );
      }),
    ),
  );
}

let timer: ReturnType<typeof setInterval> | undefined;

/** One timer for the process, running while any session has a file. */
function scheduleRevalidation(deps: Deps): void {
  const every = deps.revalidateEveryMs ?? REVALIDATE_EVERY_MS;
  if (every <= 0 || timer) {
    return;
  }
  timer = setInterval(() => {
    if (everyLiveHarnessKeyFile().length === 0 && !anyRemoteHarnessKeyFile()) {
      clearInterval(timer);
      timer = undefined;
      return;
    }
    void revalidateHarnessKeyFiles(deps);
  }, every);
  timer.unref?.();
}

/** Stops the timer; for tests that start one. */
export function stopHarnessKeyFileRevalidationForTests(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}
