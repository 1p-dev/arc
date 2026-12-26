import type { HarnessSettingsFault } from "@/gateway/harnessPool";

/** The words for a harness whose saved settings are damaged or can't be read. */

/**
 * Whose chats use the harness's own pool. The runtime goes by the harness the agent is set up on, not the one a chat
 * runs on (`effective-pool.ts`), and asks for this pool last, after the chat's, its agent's and its project's.
 */
export function agentsSetUpOn(name: string): string {
  return `agents set up on ${name}`;
}

/** The places whose pool goes before the harness's own. */
export const POOL_SET_BEFORE = "set on the chat, its agent or its project";

/** The fault in a few words, where the harnesses overview would name the pool. */
export function settingsFaultLabel(fault: HarnessSettingsFault, usesPool: boolean): string {
  if (fault.state === "unavailable") return "Settings couldn't be read";
  return usesPool && fault.resetKeeps === "rest" ? "Saved pool is damaged" : "Saved settings are damaged";
}

export const RESTART_IF_IT_KEEPS_HAPPENING = "If this keeps happening, restart Arc.";

/** What is wrong, as a heading that names the harness. `usesPool`: the harness runs on an account pool. */
export function settingsFaultTitle(name: string, fault: HarnessSettingsFault, usesPool: boolean): string {
  if (fault.state === "unavailable") return `Couldn't read ${name}'s settings`;
  return `${name}'s ${usesPool && fault.resetKeeps === "rest" ? "saved pool is" : "saved settings are"} damaged`;
}

/** Which chats it stops, and what ends that. Reads on from `settingsFaultTitle`. */
export function settingsFaultStops(name: string, fault: HarnessSettingsFault, usesPool: boolean): string {
  // On a computer's own sign-in, no pool says which sign-ins were taken out: with nothing readable, every chat stops.
  if (fault.state === "unavailable" && !usesPool) {
    return `${name} chats won't start or resume until Arc can read these settings. Try again in a moment. ${RESTART_IF_IT_KEEPS_HAPPENING}`;
  }
  if (fault.state === "unavailable") {
    return `Until Arc can read them, chats of ${agentsSetUpOn(name)} won't run on a coding harness when no pool is ${POOL_SET_BEFORE}. Chats on Arc, and chats with a pool of their own, may not run either. Try again in a moment. ${RESTART_IF_IT_KEEPS_HAPPENING}`;
  }
  if (!usesPool && fault.resetKeeps === "nothing") return `${name} chats won't run until you reset these settings.`;
  return `Chats of ${agentsSetUpOn(name)} won't run on a coding harness until you ${usesPool ? "choose a pool and reset" : "reset these settings"}, unless a pool is ${POOL_SET_BEFORE}.`;
}

/** The link to the harness's own page, which has the reset and Try again. */
export function settingsFaultAction(fault: HarnessSettingsFault, usesPool: boolean): string {
  if (fault.state === "unavailable") return "Open its settings to try again";
  return usesPool ? "Choose a pool and reset" : "Reset these settings";
}
