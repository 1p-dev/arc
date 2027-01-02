import { sidekickPlace } from "../../acp/harness-client/place/sidekick-place.js";
import { signInHomeEnv } from "../../acp/harness-client/place/sign-in-home-env.js";
import type { HarnessPlace } from "../../acp/harness-client/place/types.js";
import type { AcpChannel } from "../../acp/harness-client/transport.js";
import { listAgentHarnesses, type AgentHarnessRow } from "../../agents/agent-harness/store.js";
import { storedSignInHomes } from "../../agents/auth-profiles/machine-sign-in-credential.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { recordMachineSignIn } from "../../agents/harnesses/machine-sign-in-account.js";
import {
  harnessDefinitionOf,
  ownSignInProviderOf,
  type HarnessMachineSignInStoreId,
} from "../../canon/harnesses/index.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER } from "../../canon/machine-sign-in.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { harnessComputerDeps } from "../harness-computer-deps.js";
import type { NodeRegistry } from "../node-registry.js";
import {
  clearSignInProbeCache,
  refreshHarnessMachineSignIns,
  signInStoresForPlatform,
  type MachineSignInProbeDeps,
} from "./machine-sign-in-probe.js";
import { homeOfSignInStore, signInHomeStore } from "./sign-in-home-store.js";

const log = createSubsystemLogger("gateway/harness-sign-in-reauth");

/** Maximum wall-clock lifetime of an interactive `agy login` browser sign-in flow. */
const REAUTH_TIMEOUT_MS = 5 * 60_000;

type ActiveReauth =
  | {
      state: "starting";
      startedAt: number;
    }
  | {
      state: "running";
      startedAt: number;
      channel: AcpChannel;
      timer: ReturnType<typeof setTimeout>;
    };

const activeReauths = new Map<string, ActiveReauth>();

function reauthKey(harness: string, nodeId: string, storeId: string): string {
  return `${harness.trim().toLowerCase()}:${nodeId.trim()}:${storeId.trim().toLowerCase()}`;
}

export function isHarnessMachineReauthInProgress(harness: string, nodeId: string, storeId: string): boolean {
  return activeReauths.has(reauthKey(harness, nodeId, storeId));
}

export async function clearActiveReauthsForTests(): Promise<void> {
  for (const active of activeReauths.values()) {
    if (active.state === "running") {
      clearTimeout(active.timer);
      await active.channel.stop().catch(() => undefined);
    }
  }
  activeReauths.clear();
}

export type StartReauthResult =
  | {
      ok: true;
      status: "started" | "already_running";
      machine: string;
      nodeId: string;
      storeId: HarnessMachineSignInStoreId;
      message: string;
    }
  | {
      ok: false;
      code:
        | "desktop_store_forbidden"
        | "invalid_harness"
        | "machine_not_found"
        | "machine_not_sidekick"
        | "machine_offline"
        | "unknown_platform"
        | "invalid_store"
        | "cli_not_installed"
        | "spawn_failed";
      message: string;
    };

export type MachineSignInReauthDeps = {
  now?: () => number;
  readMachine?: (name: string) => MachineRecord | undefined;
  nodeRegistry?: Pick<NodeRegistry, "invoke" | "get">;
  placeFor?: (computer: {
    name: string;
    nodeId: string;
  }) => Pick<HarnessPlace, "findCli" | "facts" | "transport" | "run"> & Partial<Pick<HarnessPlace, "home" | "paths">>;
  /** The harness agents' rows, for which sign-in homes are in use (`agent_harness.sign_in_home`). */
  listHarnesses?: () => Array<Pick<AgentHarnessRow, "harness" | "machine" | "signInHome">>;
  /** The account store, for the homes it keeps an account for (`storedSignInHomes`). */
  store?: () => Pick<AuthProfileStore, "profiles">;
  onCompleted?: (params: { harness: string; machine: string; nodeId: string; storeId: string }) => Promise<void> | void;
  probeDeps?: MachineSignInProbeDeps;
  /** Records the finished sign-in on its account; tests give their own. */
  recordSignIn?: typeof recordMachineSignIn;
  timeoutMs?: number;
};

/** True when the store keeps an account for `home` on the computer `nodeId`, of `harness`'s provider. Never throws. */
function homeHasStoredAccount(
  params: { harness: string; nodeId: string; home: string },
  deps: Pick<MachineSignInReauthDeps, "store">,
): boolean {
  const provider = ownSignInProviderOf(params.harness);
  if (!provider) {
    return false;
  }
  try {
    const store = deps.store ? deps.store() : loadAuthProfileStore();
    return storedSignInHomes(store, provider).some(
      (stored) => stored.nodeId === params.nodeId && stored.home === params.home,
    );
  } catch {
    return false;
  }
}

/**
 * Starts an interactive `agy login` sign-in directly on the paired computer that owns `storeId`,
 * opening the browser on that computer. Never copies or returns credentials or raw stdout,
 * never restarts Sidekick, and strictly refuses `storeId: "desktop"` (the shared desktop app store).
 */
export async function startHarnessMachineSignInReauth(
  params: {
    harness: string;
    machine: string;
    storeId: string;
    /**
     * Sign a new home in: the operator's own add of a separate sign-in store. Without it a home is signed in only when
     * an agent uses it or the store already keeps its account, so no folder is made a sign-in by a stray click.
     */
    create?: boolean;
  },
  deps: MachineSignInReauthDeps = {},
): Promise<StartReauthResult> {
  const harness = params.harness.trim().toLowerCase();
  const machineName = params.machine.trim().toLowerCase();
  // Home names are lower case (canon `isMachineSignInHome`), so every store id is matched in lower case.
  const storeId = params.storeId.trim().toLowerCase();
  const home = homeOfSignInStore(storeId);

  // Hard guard: never start interactive sign-in on the shared desktop app store.
  if (storeId === "desktop") {
    return {
      ok: false,
      code: "desktop_store_forbidden",
      message:
        "Interactive sign-in is disabled for the shared desktop app store so coding agents cannot switch the desktop app's account.",
    };
  }

  const definition = harnessDefinitionOf(harness);
  const probeSpec = definition?.signInProbe;
  if (!definition || !probeSpec) {
    return {
      ok: false,
      code: "invalid_harness",
      message: `Harness "${harness || "(empty)"}" does not support machine sign-in re-authentication.`,
    };
  }

  const record = (deps.readMachine ?? readMachine)(machineName);
  if (!record) {
    return {
      ok: false,
      code: "machine_not_found",
      message: `There is no machine called ${machineName}.`,
    };
  }
  if (record.kind !== "sidekick") {
    return {
      ok: false,
      code: "machine_not_sidekick",
      message: `Machine ${machineName} is not a paired Sidekick computer and cannot run interactive sign-in.`,
    };
  }

  const place = deps.placeFor
    ? deps.placeFor({ name: record.name, nodeId: record.nodeId })
    : deps.nodeRegistry
      ? sidekickPlace({ name: record.name, nodeId: record.nodeId }, harnessComputerDeps(deps.nodeRegistry))
      : undefined;

  if (!place || !place.facts.connected) {
    return {
      ok: false,
      code: "machine_offline",
      message: `Machine ${record.name} is offline; connect Sidekick there before signing in again.`,
    };
  }
  if (place.facts.os === "unknown") {
    return {
      ok: false,
      code: "unknown_platform",
      message: `Machine ${record.name} did not report its operating system; refusing interactive sign-in to avoid targeting the wrong store.`,
    };
  }

  // A home is a store only on a POSIX computer, and only when an agent of this harness uses it, the store keeps its
  // account (it is kept on its own), or the operator adds it (`create`). Any other home is never signed in from here,
  // so no folder is made a sign-in by a click. Nothing is copied into a new home: it starts empty and signs in there.
  const homeInUse =
    home !== undefined &&
    place.facts.os !== "windows" &&
    (params.create === true ||
      (deps.listHarnesses ?? listAgentHarnesses)().some(
        (row) =>
          row.harness === harness &&
          row.signInHome === home &&
          row.machine?.trim().toLowerCase() === record.name.trim().toLowerCase(),
      ) ||
      homeHasStoredAccount({ harness, nodeId: record.nodeId, home }, deps));
  const stores = signInStoresForPlatform(definition, place.facts.os);
  const storeSpec = homeInUse ? signInHomeStore(home) : stores.find((spec) => spec.storeId === storeId);
  if (!storeSpec) {
    return {
      ok: false,
      code: "invalid_store",
      message: `Unknown sign-in store "${storeId}" for ${definition.displayName} on ${record.name}.`,
    };
  }
  if (!storeSpec.reauthAllowed) {
    return {
      ok: false,
      code: "desktop_store_forbidden",
      message:
        "Interactive sign-in is disabled for the shared desktop app store so coding agents cannot switch the desktop app's account.",
    };
  }

  const key = reauthKey(harness, record.nodeId, storeSpec.storeId);
  if (activeReauths.has(key)) {
    return {
      ok: true,
      status: "already_running",
      machine: record.name,
      nodeId: record.nodeId,
      storeId: storeSpec.storeId,
      message: `Interactive sign-in for ${definition.displayName} (${storeSpec.storeId}) is already open on ${record.name}.`,
    };
  }

  // Reserve synchronously before the first await so concurrent clicks/tabs cannot spawn two processes.
  const reservation: ActiveReauth = { state: "starting", startedAt: (deps.now ?? Date.now)() };
  activeReauths.set(key, reservation);
  let launched = false;
  let channel: AcpChannel;
  let timer: ReturnType<typeof setTimeout>;
  try {
    let cliPath: string | undefined;
    try {
      cliPath = await place.findCli(definition);
    } catch (err) {
      log.warn(`evt=sign-in-reauth-find-cli-failed harness=${harness} machine=${record.name} err=${String(err)}`);
      return {
        ok: false,
        code: "spawn_failed",
        message: `Could not locate ${definition.displayName} on ${record.name}.`,
      };
    }
    if (!cliPath) {
      return {
        ok: false,
        code: "cli_not_installed",
        message: `${definition.displayName} CLI is not installed on ${record.name}.`,
      };
    }

    // The harness's flags for every start (`spawnEnv`, agy's auto-update off) first, then the store's own.
    let env: Record<string, string> = { ...definition.spawnEnv, ...storeSpec.env };
    if (home) {
      if (!place.home || !place.paths) {
        return { ok: false, code: "spawn_failed", message: `Could not read the account's home on ${record.name}.` };
      }
      try {
        env = { ...env, ...signInHomeEnv({ accountHome: await place.home(), home }, place.paths) };
      } catch {
        // Without the account's home the sign-in would land in the wrong one: nothing starts.
        return { ok: false, code: "spawn_failed", message: `Could not read the account's home on ${record.name}.` };
      }
    }

    try {
      channel = await place.transport.open({
        command: cliPath,
        args: [...probeSpec.reauthArgs],
        env,
      });
    } catch (err) {
      log.warn(
        `evt=sign-in-reauth-open-failed harness=${harness} machine=${record.name} store=${storeSpec.storeId} err=${String(err)}`,
      );
      return {
        ok: false,
        code: "spawn_failed",
        message: `Failed to start interactive sign-in on ${record.name}.`,
      };
    }

    const timeoutMs = deps.timeoutMs ?? REAUTH_TIMEOUT_MS;
    timer = setTimeout(() => {
      log.warn(`evt=sign-in-reauth-timeout harness=${harness} machine=${record.name} store=${storeSpec.storeId}`);
      void channel.stop().catch(() => undefined);
    }, timeoutMs);
    timer.unref?.();

    activeReauths.set(key, {
      state: "running",
      startedAt: reservation.startedAt,
      channel,
      timer,
    });
    launched = true;
  } finally {
    if (!launched && activeReauths.get(key) === reservation) {
      activeReauths.delete(key);
    }
  }

  // Drain stdout quietly so the child never blocks on a full pipe; never inspect or log its contents.
  void (async () => {
    const reader = channel.stdout.getReader();
    try {
      for (;;) {
        const { done } = await reader.read();
        if (done) {
          break;
        }
      }
    } catch {
      // Ignore read errors on process stop.
    } finally {
      reader.releaseLock();
    }
  })();

  const provider = ownSignInProviderOf(harness) ?? GOOGLE_ANTIGRAVITY_PROVIDER;
  void channel.exited
    .then(async (code) => {
      const current = activeReauths.get(key);
      if (current?.state === "running" && current.channel === channel) {
        clearTimeout(current.timer);
        activeReauths.delete(key);
      }
      log.info(
        `evt=sign-in-reauth-finished harness=${harness} machine=${record.name} store=${storeSpec.storeId} code=${String(code)}`,
      );
      if (code === 0) {
        clearSignInProbeCache(harness, record.nodeId, storeSpec.storeId);
        // Before the status read below, which says who it is now.
        await (deps.recordSignIn ?? recordMachineSignIn)({
          provider,
          nodeId: record.nodeId,
          ...(home ? { home } : {}),
          computerName: record.name,
          now: (deps.now ?? Date.now)(),
          change: { kind: "signed-in-again" },
        });
        if (deps.onCompleted) {
          await deps.onCompleted({
            harness,
            machine: record.name,
            nodeId: record.nodeId,
            storeId: storeSpec.storeId,
          });
        } else {
          await refreshHarnessMachineSignIns(
            { harness, machine: record.name, bypassFloor: true },
            deps.probeDeps ?? { nodeRegistry: deps.nodeRegistry, placeFor: deps.placeFor },
          ).catch(() => undefined);
        }
      }
    })
    .catch(() => {
      const current = activeReauths.get(key);
      if (current?.state === "running" && current.channel === channel) {
        clearTimeout(current.timer);
        activeReauths.delete(key);
      }
    });

  log.info(`evt=sign-in-reauth-started harness=${harness} machine=${record.name} store=${storeSpec.storeId}`);
  return {
    ok: true,
    status: "started",
    machine: record.name,
    nodeId: record.nodeId,
    storeId: storeSpec.storeId,
    // A home is named by where it is (`~/<home>`), not by its store id.
    message: `Opened browser sign-in for ${definition.displayName} (${home ? `~/${home}` : storeSpec.storeId}) on ${record.name}. Complete sign-in there to refresh status.`,
  };
}
