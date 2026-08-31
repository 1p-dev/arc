import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import {
  armProfilesReady,
  isOnboardingDone,
  markProfilesReady,
  profilesReadyGate,
  promptSuppressSections,
  setOnboardingDone,
  setPromptSuppressSections,
  setUpdateGateTarget,
  updateGateCurrentVersion,
  updateGateMainWorkspace,
} from "./boot-state.js";

/**
 * The bridge-era semantics, preserved (see the module header): absent until
 * boot publishes, sticky after, and no conjured promise for a process whose
 * boot never armed the gate. Plus the reason this is a slot at all: the plugin
 * loader compiles a second module graph, and a reader evaluated there (the
 * embedded runner rides into the orchestration seams) must see the same state
 * the gateway's boot wrote -- exactly the graph-immunity the old `globalThis`
 * keys bought.
 */
describe("boot-state", () => {
  it("starts empty and answers the bridge-era defaults", () => {
    expect(isOnboardingDone()).toBe(false);
    expect(updateGateMainWorkspace()).toBeUndefined();
    expect(updateGateCurrentVersion()).toBeUndefined();
    expect(profilesReadyGate()).toBeNull();
    expect(promptSuppressSections()).toBeUndefined();
  });

  it("publishes the update-gate target and the onboarding cache", () => {
    setUpdateGateTarget("/tmp/main-ws", "9.9.9-test");
    expect(updateGateMainWorkspace()).toBe("/tmp/main-ws");
    expect(updateGateCurrentVersion()).toBe("9.9.9-test");
    setOnboardingDone(true);
    expect(isOnboardingDone()).toBe(true);
  });

  it("arms the profiles gate once and resolves every waiter", async () => {
    armProfilesReady();
    const gate = profilesReadyGate();
    expect(gate).toBeInstanceOf(Promise);
    // Re-arming must not replace the promise a waiter already holds.
    armProfilesReady();
    expect(profilesReadyGate()).toBe(gate);
    let settled = false;
    void gate!.then(() => {
      settled = true;
    });
    markProfilesReady();
    await gate;
    expect(settled).toBe(true);
    // A settled gate stays settled through a second mark.
    markProfilesReady();
    await expect(profilesReadyGate()).resolves.toBeUndefined();
  });

  it("shares one state with the plugin loader's second graph", async () => {
    setPromptSuppressSections(new Set(["replyTags", "messaging", "heartbeats"]));
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    const second = (await jiti.import(
      join(dirname(modulePath), "boot-state.ts"),
    )) as typeof import("./boot-state.js");
    // Not the same module object -- that is the point of the proof.
    expect(second.promptSuppressSections).not.toBe(promptSuppressSections);
    // ...but the same state underneath.
    expect(second.promptSuppressSections()).toBe(promptSuppressSections());
    expect(second.updateGateMainWorkspace()).toBe(updateGateMainWorkspace());
    expect(second.profilesReadyGate()).toBe(profilesReadyGate());
    second.setOnboardingDone(false);
    expect(isOnboardingDone()).toBe(false);
    setOnboardingDone(true);
    expect(second.isOnboardingDone()).toBe(true);
  });
});
