import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { describe, it, expect, beforeEach } from "vitest";
import { setEmailRuntime, getEmailRuntime, hasEmailRuntime } from "../src/runtime.js";

const fakeRuntime = { fake: true } as unknown as PluginRuntime;

// The runtime container lives on `globalThis` so it survives the multiple
// plugin-default-export evaluations Player One does per gateway start. These
// tests pin that behaviour: a second "module evaluation" (simulated by
// re-importing) MUST see the same captured runtime, not start from null.
describe("runtime container on globalThis", () => {
  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)["__playerOneEmailRuntime__"];
  });

  it("hasEmailRuntime returns false before capture", () => {
    expect(hasEmailRuntime()).toBe(false);
  });

  it("getEmailRuntime throws before capture", () => {
    expect(() => getEmailRuntime()).toThrow(/not yet initialised/);
  });

  it("setEmailRuntime captures into globalThis so a second eval sees it", async () => {
    setEmailRuntime(fakeRuntime);
    expect(hasEmailRuntime()).toBe(true);
    expect(getEmailRuntime()).toBe(fakeRuntime);

    // Simulate the second plugin evaluation by re-importing the module
    // with a cache-bust query. The container must still report the value.
    const modUrl = new URL("../src/runtime.js", import.meta.url).href + `?reimport=${Date.now()}`;
    const reimport = (await import(modUrl)) as typeof import("../src/runtime.js");
    expect(reimport.hasEmailRuntime()).toBe(true);
    expect(reimport.getEmailRuntime()).toBe(fakeRuntime);
  });
});
