import type { MachineSignInRecord } from "@/gateway/harnessManager";
import type { HarnessSignedInMachine } from "@/gateway/harnessPool";

/** A computer's own row with the sign-in homes on it (`~/<home>`), which are the same computer. */
export type SignedInComputer = {
  machine: HarnessSignedInMachine;
  homes: HarnessSignedInMachine[];
};

/**
 * The computers of a machine-signed-in harness, split for the list: those online or running something stay in view,
 * and offline ones with nothing running fold away (old pairings, numbered duplicates). A home whose computer has no
 * row of its own is shown as a computer, so no sign-in is ever dropped.
 */
export function splitSignedInComputers(machines: readonly HarnessSignedInMachine[]): {
  shown: SignedInComputer[];
  folded: SignedInComputer[];
} {
  const owners = machines.filter((machine) => !machine.home);
  const ownerIds = new Set(owners.map((machine) => machine.nodeId));
  const computers: SignedInComputer[] = owners.map((machine) => ({
    machine,
    homes: machines.filter((home) => home.home && home.nodeId === machine.nodeId),
  }));
  for (const orphan of machines.filter((machine) => machine.home && !ownerIds.has(machine.nodeId))) {
    computers.push({ machine: orphan, homes: [] });
  }
  const running = (computer: SignedInComputer) =>
    computer.machine.activeSessions + computer.homes.reduce((sum, home) => sum + home.activeSessions, 0);
  return {
    shown: computers.filter((computer) => computer.machine.online || running(computer) > 0),
    folded: computers.filter((computer) => !computer.machine.online && running(computer) === 0),
  };
}

/** The machines list's name for a computer, else its device name (older runtimes send only that). */
export function computerName(machine: Pick<HarnessSignedInMachine, "name" | "displayName">): string {
  return machine.name?.trim() || machine.displayName;
}

/**
 * A row's name: the computer's, with the sign-in home after it on a home's row. A device name from an older runtime
 * already carries the home (`wsl-box (~/agy2-home)`), so it is used as it is.
 */
export function signedInRowName(machine: Pick<HarnessSignedInMachine, "name" | "displayName" | "home">): string {
  const name = machine.name?.trim();
  if (!name) return machine.displayName;
  return machine.home ? `${name} (~/${machine.home})` : name;
}

export type QuotaWords = { text: string; tone: "quiet" | "automatic" | "alert" };

/** A machine's quota state in words, said as text with a tone, never as a box (ui-surfaces: "never a red box"). */
export function quotaWords(quotaState: string): QuotaWords {
  const normalized = quotaState.trim().toLowerCase();
  if (!normalized || ["ok", "healthy", "ready", "available"].includes(normalized)) {
    return { text: "Quota healthy", tone: "quiet" };
  }
  if (["low", "limited", "warning"].includes(normalized)) return { text: "Quota low", tone: "automatic" };
  if (["exhausted", "cooling", "rate_limited"].includes(normalized)) return { text: "Quota exhausted", tone: "alert" };
  return { text: quotaState, tone: "quiet" };
}

/**
 * Each row's sign-in as the computer itself last answered it (`harnesses.signIns.list`, the `agy login --status` probe
 * run in that store's home), where that probe read cleanly. `harnesses.pool.get` knows a sign-in only once Arc has
 * stored a record for it, so a home signed in on the computer but not yet used through Arc would read "Signed out" on
 * one tab and signed in on the Machines tab. A row with no clean probe keeps what `harnesses.pool.get` says.
 */
export function withProbedSignIns(
  machines: readonly HarnessSignedInMachine[],
  signIns: readonly MachineSignInRecord[] | undefined,
): HarnessSignedInMachine[] {
  if (!signIns || signIns.length === 0) return [...machines];
  return machines.map((machine) => {
    const probe = signIns.find(
      (signIn) =>
        signIn.probeStatus === "ok" &&
        signIn.nodeId === machine.nodeId &&
        (machine.home ? signIn.storeId === `home:${machine.home}` : !String(signIn.storeId).startsWith("home:")),
    );
    return probe ? { ...machine, signedIn: probe.signedIn } : machine;
  });
}
