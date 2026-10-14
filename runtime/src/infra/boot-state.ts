/**
 * Boot-published state the runtime's request paths read after startup.
 *
 * These four facts used to travel as bare `globalThis.__*` bridges written by
 * the plugin's `boot/init.ts` and read by runtime modules (`platform-status`,
 * `management-rpc`, `site-admin`, the prompt `builder-hook`, the embedded
 * runner). The boot sequence is the runtime's own now (plugin-migration chunk
 * 23, `src/gateway/player-one-boot.ts`), so the bridges become one typed slot. The
 * slot -- not module scope -- because the readers are evaluated in the plugin
 * loader's second graph too (the embedded runner rides into the orchestration
 * seams); `resolveGlobalSingleton` is exactly the graph-immunity the
 * `globalThis` keys used to buy, with a type and an owner.
 *
 * Semantics preserved from the bridge era, pinned in `boot-state.test.ts`:
 *
 * - `isOnboardingDone()` starts false; `platform-status` re-checks disk while
 *   it is false and calls `setOnboardingDone(true)` when completion lands
 *   mid-process, exactly as it re-wrote the old global.
 * - The update-gate target is absent until boot publishes it; readers fall
 *   back to their config-resolved defaults, as they did on `undefined`.
 * - `profilesReadyGate()` answers null until boot ARMS the gate. The old
 *   reader tolerated a missing `__aaStartupGate` by not waiting -- a
 *   minimal/test runtime that never boots must keep that behaviour, so the
 *   promise is not conjured on read.
 * - `promptSuppressSections()` is undefined until boot sets it: a process
 *   without the boot sequence suppresses nothing.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type PlayerOneBootState = {
  onboardingDone: boolean;
  updateGateMainWorkspace: string | undefined;
  updateGateCurrentVersion: string | undefined;
  profilesReady: Promise<void> | null;
  resolveProfilesReady: (() => void) | null;
  promptSuppressSections: Set<string> | undefined;
};

function state(): PlayerOneBootState {
  return resolveGlobalSingleton<PlayerOneBootState>(Symbol.for("player-one.boot.state"), () => ({
    onboardingDone: false,
    updateGateMainWorkspace: undefined,
    updateGateCurrentVersion: undefined,
    profilesReady: null,
    resolveProfilesReady: null,
    promptSuppressSections: undefined,
  }));
}

/** Sticky onboarding-complete cache (the old `__onboardingDone`). */
export function isOnboardingDone(): boolean {
  return state().onboardingDone;
}

export function setOnboardingDone(done: boolean): void {
  state().onboardingDone = done;
}

/** The update gate's target (the old `__updateGateMainWorkspace` / `__updateGateCurrentVersion`). */
export function updateGateMainWorkspace(): string | undefined {
  return state().updateGateMainWorkspace;
}

export function updateGateCurrentVersion(): string | undefined {
  return state().updateGateCurrentVersion;
}

export function setUpdateGateTarget(mainWorkspace: string, currentVersion: string): void {
  const s = state();
  s.updateGateMainWorkspace = mainWorkspace;
  s.updateGateCurrentVersion = currentVersion;
}

/** Test-only: put the gate target back the way an unbooted process has it. */
export function resetUpdateGateTargetForTest(): void {
  const s = state();
  s.updateGateMainWorkspace = undefined;
  s.updateGateCurrentVersion = undefined;
}

/**
 * Arm the profile-hydration gate (the old `__aaStartupGate`). Idempotent: the
 * promise is created once and survives re-arming, so a second boot pass could
 * not orphan a waiter mid-await.
 */
export function armProfilesReady(): void {
  const s = state();
  if (s.profilesReady) {
    return;
  }
  let resolve!: () => void;
  s.profilesReady = new Promise<void>((r) => {
    resolve = r;
  });
  s.resolveProfilesReady = resolve;
}

/**
 * The gate a profile-dependent RPC awaits, or null when boot never armed it
 * (minimal/test runtimes) -- the caller then answers immediately, exactly as
 * the old reader did when `__aaStartupGate` was absent.
 */
export function profilesReadyGate(): Promise<void> | null {
  return state().profilesReady;
}

/** Resolve the gate. Safe to call unarmed or twice (a settled promise stays settled). */
export function markProfilesReady(): void {
  state().resolveProfilesReady?.();
}

/** Base-prompt sections the boot sequence claims (the old `__promptSuppressSections`). */
export function promptSuppressSections(): Set<string> | undefined {
  return state().promptSuppressSections;
}

export function setPromptSuppressSections(sections: Set<string>): void {
  state().promptSuppressSections = sections;
}
