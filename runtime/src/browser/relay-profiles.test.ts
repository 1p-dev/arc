import { afterEach, describe, expect, it } from "vitest";
import { resolveBrowserConfig, resolveProfile } from "./config.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import { isValidProfileName } from "./profiles.js";
import {
  __resetCdpRelayProfilesForTests,
  cdpRelayProfileName,
  closeCdpRelayProfile,
  isCdpRelayProfileName,
  openCdpRelayProfile,
} from "./relay-profiles.js";

/**
 * The profile a person's browser wears while a relay is attached to it.
 *
 * This is the whole of the seam between the relay and the browser layer: every
 * route resolves a profile by name, so if this resolves, every browser tool
 * reaches the person's tab with no further knowledge of what a relay is.
 */

const CONFIG = { enabled: true, profiles: { work: { cdpPort: 18801, color: "#0066CC" } } };

afterEach(() => {
  __resetCdpRelayProfilesForTests();
});

describe("a relay's browser profile", () => {
  it("resolves as an attach-only profile on the relay's own endpoint", () => {
    const name = cdpRelayProfileName("sidekick-browser-1");
    openCdpRelayProfile({ name, cdpUrl: "http://127.0.0.1:41234/deadbeef" });

    const resolved = resolveBrowserConfig(CONFIG, {});
    const profile = resolveProfile(resolved, name);

    expect(profile?.cdpUrl).toBe("http://127.0.0.1:41234/deadbeef");
    expect(profile?.cdpIsLoopback).toBe(true);
    expect(
      profile?.attachOnly,
      "there is no executable to launch for a person's browser, and an unreachable relay must say so",
    ).toBe(true);
    expect(profile?.driver).toBe("player-one");
    // Its own row: loopback, because the endpoint is ours, and a browser we do
    // not own, because it is theirs. Everything goes through the one Playwright
    // connection, there is no page-scoped socket to hand out, and readiness is
    // settled by HTTP because the endpoint serves one CDP client at a time.
    expect(getBrowserProfileCapabilities(profile!)).toEqual({
      mode: "cdp-relay",
      isRemote: false,
      usesChromeMcp: false,
      usesPersistentPlaywright: false,
      readinessIsHttpOnly: true,
      supportsPerTabWs: false,
      supportsJsonTabEndpoints: true,
      supportsReset: false,
      supportsManagedTabLimit: false,
    });
  });

  it("survives the route layer's reload, which resolves the whole table again", () => {
    const name = cdpRelayProfileName("sidekick-browser-1");
    openCdpRelayProfile({ name, cdpUrl: "http://127.0.0.1:41234/deadbeef" });

    // `refreshResolvedBrowserConfigFromDisk` rebuilds `state.resolved` from the
    // config file on every request, which is exactly this call. A profile
    // injected into the server state alone would be gone by the next call.
    const first = resolveBrowserConfig(CONFIG, {});
    const second = resolveBrowserConfig(CONFIG, {});

    expect(Object.keys(first.profiles)).toContain(name);
    expect(Object.keys(second.profiles)).toContain(name);
    expect(resolveProfile(second, name)?.cdpUrl).toBe("http://127.0.0.1:41234/deadbeef");
  });

  it("never joins the configuration it was resolved from", () => {
    const name = cdpRelayProfileName("sidekick-browser-1");
    openCdpRelayProfile({ name, cdpUrl: "http://127.0.0.1:41234/deadbeef" });
    resolveBrowserConfig(CONFIG, {});

    expect(
      Object.keys(CONFIG.profiles),
      "an attachment that dies with a port has no business in 1p.json",
    ).toEqual(["work"]);
  });

  it("leaves the configured profiles exactly as they were", () => {
    const withRelay = (() => {
      openCdpRelayProfile({ name: cdpRelayProfileName("n1"), cdpUrl: "http://127.0.0.1:41234/a" });
      return resolveBrowserConfig(CONFIG, {});
    })();
    __resetCdpRelayProfilesForTests();
    const without = resolveBrowserConfig(CONFIG, {});

    expect(resolveProfile(withRelay, "work")).toEqual(resolveProfile(without, "work"));
    expect(resolveProfile(withRelay, "player-one")).toEqual(resolveProfile(without, "player-one"));
    expect(resolveProfile(withRelay, "user")).toEqual(resolveProfile(without, "user"));
  });

  it("stops resolving the moment the attachment ends", () => {
    const name = cdpRelayProfileName("sidekick-browser-1");
    openCdpRelayProfile({ name, cdpUrl: "http://127.0.0.1:41234/deadbeef" });
    expect(isCdpRelayProfileName(name)).toBe(true);

    closeCdpRelayProfile(name);

    expect(isCdpRelayProfileName(name)).toBe(false);
    expect(resolveProfile(resolveBrowserConfig(CONFIG, {}), name)).toBeNull();
  });
});

describe("the name a relay's profile takes", () => {
  it("is a valid profile name whatever the node called itself", () => {
    for (const nodeId of ["sidekick-browser-1", "BRAVE ON WINDOWS", "device:9f2c/44", "----", "a".repeat(120), "7"]) {
      const name = cdpRelayProfileName(nodeId);
      expect(isValidProfileName(name), `${nodeId} -> ${name}`).toBe(true);
      expect(name.startsWith("sidekick-")).toBe(true);
    }
  });

  it("is the same every time, so both halves can derive it instead of passing it", () => {
    expect(cdpRelayProfileName("sidekick-browser-1")).toBe(cdpRelayProfileName("sidekick-browser-1"));
  });

  it("separates two nodes whose ids slug alike", () => {
    // Slugging is lossy; without the digest these two would drive each other's
    // browsers.
    expect(cdpRelayProfileName("brave on windows")).not.toBe(cdpRelayProfileName("brave/on/windows"));
  });
});
