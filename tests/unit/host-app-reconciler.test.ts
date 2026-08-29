import { describe, expect, it } from "vitest";

import {
  shouldAutostart,
  type AutostartCandidate,
} from "../../easyclaw/src/agents/tools/host-app/reconciler.js";

function app(over: Partial<AutostartCandidate> = {}): AutostartCandidate {
  return {
    kind: "app",
    permanent: true,
    app: { argv: ["x"], port: 1, autostart: true, respawn: { maxRetries: 5, windowMs: 1 } },
    appState: { status: "running" },
    ...over,
  };
}

describe("shouldAutostart", () => {
  it("autostarts a permanent running app", () => {
    expect(shouldAutostart(app())).toBe(true);
  });

  it("autostarts a crashed app (gets a fresh chance on boot)", () => {
    expect(shouldAutostart(app({ appState: { status: "crashed" } }))).toBe(true);
  });

  it("skips an intentionally stopped app", () => {
    expect(shouldAutostart(app({ appState: { status: "stopped" } }))).toBe(false);
  });

  it("skips a capped-out failed app (operator/heal must restart it)", () => {
    expect(shouldAutostart(app({ appState: { status: "failed" } }))).toBe(false);
  });

  it("skips static mounts", () => {
    expect(shouldAutostart({ kind: "static", permanent: true })).toBe(false);
  });

  it("skips non-permanent apps", () => {
    expect(shouldAutostart(app({ permanent: false }))).toBe(false);
  });

  it("skips apps with autostart disabled", () => {
    expect(
      shouldAutostart(app({ app: { argv: ["x"], port: 1, autostart: false, respawn: { maxRetries: 5, windowMs: 1 } } })),
    ).toBe(false);
  });

  it("treats a kind-less legacy entry as not an app", () => {
    expect(shouldAutostart({ permanent: true, app: { autostart: true } })).toBe(false);
  });

  // Background services are app entries without a port: same autostart rules.
  it("autostarts a permanent portless background service", () => {
    expect(
      shouldAutostart(
        app({ app: { argv: ["tailscaled"], autostart: true, respawn: { maxRetries: 5, windowMs: 1 } } }),
      ),
    ).toBe(true);
  });

  it("keeps a capped-out portless service down until restarted", () => {
    expect(
      shouldAutostart(
        app({
          app: { argv: ["tailscaled"], autostart: true, respawn: { maxRetries: 5, windowMs: 1 } },
          appState: { status: "failed" },
        }),
      ),
    ).toBe(false);
  });
});
