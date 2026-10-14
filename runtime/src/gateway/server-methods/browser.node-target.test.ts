import { describe, expect, it, vi } from "vitest";

const appendSystemEntry = vi.hoisted(() => vi.fn((_params: Record<string, unknown>) => ({ ok: true })));
vi.mock("../system-entry.js", () => ({ appendSystemEntry }));

import type { PlayerOneConfig } from "../../config/config.js";
import { refreshSurface, SIDEKICK_BROWSER_SURFACE } from "../../sessions/surface-presence.js";
import type { NodeSession } from "../node-registry.js";
import { __testing } from "./browser.js";

/**
 * The gateway's half of "a person's browser is never chosen by default".
 *
 * `browser.request` is what the CLI's browser commands call, and it has no
 * per-call target: the only way to reach a node here is to be the automatic
 * choice or to be named in `gateway.nodes.browser.node`. The agent tool's copy
 * of this resolver is held against the same table in
 * `agents/tools/browser-tool.test.ts`; they share one predicate
 * (`infra/sidekick-contract.ts`) precisely so the two tables cannot drift.
 */

const { resolveBrowserNodeTarget } = __testing;

function node(overrides: Partial<NodeSession> & { nodeId: string }): NodeSession {
  return {
    connId: `conn-${overrides.nodeId}`,
    client: null as never,
    caps: [],
    commands: [],
    connectedAtMs: 1_757_000_000_000,
    ...overrides,
  };
}

const HEADLESS_NODE = node({
  nodeId: "node-host-1",
  displayName: "Headless Host",
  platform: "linux",
  caps: ["system", "browser"],
  commands: ["system.run", "browser.proxy"],
});

const OTHER_HEADLESS_NODE = node({
  nodeId: "node-host-2",
  displayName: "Other Host",
  platform: "linux",
  caps: ["system", "browser"],
  commands: ["system.run", "browser.proxy"],
});

const EXTENSION_NODE = node({
  nodeId: "sidekick-browser-1",
  displayName: "Brave on Windows",
  platform: "win32",
  caps: ["sidekick.surface:browser", "sidekick.mode:control", "sidekick.tool:page", "sidekick.tool:act"],
  commands: ["browser.proxy"],
});

function cfg(browser?: Record<string, unknown>): PlayerOneConfig {
  return (browser ? { gateway: { nodes: { browser } } } : {}) as PlayerOneConfig;
}

describe("browser.request node selection skips a person's own browser", () => {
  it("does not choose the extension when it is the only browser node", () => {
    expect(resolveBrowserNodeTarget({ cfg: cfg(), nodes: [EXTENSION_NODE] })).toBeNull();
  });

  it("chooses the extension when the config names it", () => {
    expect(
      resolveBrowserNodeTarget({ cfg: cfg({ mode: "auto", node: "Brave on Windows" }), nodes: [EXTENSION_NODE] }),
    ).toBe(EXTENSION_NODE);
    expect(
      resolveBrowserNodeTarget({ cfg: cfg({ mode: "auto", node: "sidekick-browser-1" }), nodes: [EXTENSION_NODE] }),
    ).toBe(EXTENSION_NODE);
  });

  it("still chooses a headless node host, exactly as before", () => {
    expect(resolveBrowserNodeTarget({ cfg: cfg(), nodes: [HEADLESS_NODE] })).toBe(HEADLESS_NODE);
  });

  it("takes the headless host over the extension", () => {
    expect(resolveBrowserNodeTarget({ cfg: cfg(), nodes: [HEADLESS_NODE, EXTENSION_NODE] })).toBe(HEADLESS_NODE);
  });

  it("chooses nothing when two headless hosts are connected, as before", () => {
    expect(resolveBrowserNodeTarget({ cfg: cfg(), nodes: [HEADLESS_NODE, OTHER_HEADLESS_NODE] })).toBeNull();
    expect(
      resolveBrowserNodeTarget({ cfg: cfg(), nodes: [HEADLESS_NODE, OTHER_HEADLESS_NODE, EXTENSION_NODE] }),
    ).toBeNull();
  });

  it("leaves mode=off and mode=manual alone", () => {
    expect(resolveBrowserNodeTarget({ cfg: cfg({ mode: "off" }), nodes: [HEADLESS_NODE] })).toBeNull();
    expect(resolveBrowserNodeTarget({ cfg: cfg({ mode: "manual" }), nodes: [HEADLESS_NODE] })).toBeNull();
    // Manual still honours a configured node, and so still reaches a browser.
    expect(
      resolveBrowserNodeTarget({ cfg: cfg({ mode: "manual", node: "sidekick-browser-1" }), nodes: [EXTENSION_NODE] }),
    ).toBe(EXTENSION_NODE);
  });

  it("refuses a configured node that is not connected, whatever else is", () => {
    expect(() => resolveBrowserNodeTarget({ cfg: cfg({ node: "sidekick-browser-1" }), nodes: [HEADLESS_NODE] })).toThrow(
      "Configured browser node not connected: sidekick-browser-1",
    );
    expect(() => resolveBrowserNodeTarget({ cfg: cfg({ node: "sidekick-browser-1" }), nodes: [] })).toThrow(
      "No connected browser-capable nodes.",
    );
  });

  it("decides from the capability, not from the browser's name", () => {
    const misnamed = node({ ...HEADLESS_NODE, displayName: "Brave on Windows" });
    expect(resolveBrowserNodeTarget({ cfg: cfg(), nodes: [misnamed] })).toBe(misnamed);
  });

  // The agent tool's resolver now DOES choose a person's browser, for the one
  // chat their side panel has open. That exception stops at the tool: this
  // method has no session key, so it cannot know whose browser anything is, and
  // a `browser` command typed on the box must not walk into somebody's tab.
  it("is unmoved by a chat that is live in somebody's own browser", () => {
    refreshSurface("agent:main:aa:panel-open", { surface: SIDEKICK_BROWSER_SURFACE, instanceId: "panel-1" });

    expect(resolveBrowserNodeTarget({ cfg: cfg(), nodes: [EXTENSION_NODE] })).toBeNull();
    expect(resolveBrowserNodeTarget({ cfg: cfg(), nodes: [HEADLESS_NODE, EXTENSION_NODE] })).toBe(HEADLESS_NODE);
  });
});
