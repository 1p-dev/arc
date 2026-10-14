import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AcpRuntime } from "../runtime/types.js";
import { applyManagerRuntimeControls } from "./manager.runtime-controls.js";
import type { SessionAcpMeta } from "./manager.types.js";

function createControlRuntime() {
  const setMode = vi.fn(async () => {});
  const setConfigOption = vi.fn(async () => {});
  const getCapabilities = vi.fn(async () => ({
    controls: ["session/set_mode", "session/set_config_option", "session/status"] as Array<
      "session/set_mode" | "session/set_config_option" | "session/status"
    >,
  }));
  const runtime = {
    ensureSession: vi.fn(),
    runTurn: vi.fn(),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    getCapabilities,
    setMode,
    setConfigOption,
  } as unknown as AcpRuntime;
  return {
    runtime,
    setMode,
    setConfigOption,
  };
}

function codexMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "codex",
    runtimeSessionName: "runtime-1",
    mode: "persistent",
    state: "idle",
    lastActivityAt: Date.now(),
    ...overrides,
  };
}

const cfg = {} as PlayerOneConfig;
const handle = {
  sessionKey: "agent:codex:acp:s1",
  backend: "acpx",
  runtimeSessionName: "runtime-1",
};

describe("applyManagerRuntimeControls codex sandbox mode default", () => {
  it("defaults codex sessions to agent-full-access on Linux (no inner bwrap sandbox)", async () => {
    const { runtime, setMode } = createControlRuntime();

    await applyManagerRuntimeControls({
      cfg,
      sessionKey: "agent:codex:acp:s1",
      runtime,
      handle,
      meta: codexMeta(),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });

    expect(setMode).toHaveBeenCalledWith(expect.objectContaining({ mode: "agent-full-access" }));
  });

  it("keeps codex's own sandbox outside Linux", async () => {
    const { runtime, setMode } = createControlRuntime();

    await applyManagerRuntimeControls({
      cfg,
      sessionKey: "agent:codex:acp:s1",
      runtime,
      handle,
      meta: codexMeta(),
      getCachedRuntimeState: () => null,
      platform: "darwin",
    });

    expect(setMode).not.toHaveBeenCalled();
  });

  it("never overrides an explicit per-session runtime mode", async () => {
    const { runtime, setMode } = createControlRuntime();

    await applyManagerRuntimeControls({
      cfg,
      sessionKey: "agent:codex:acp:s1",
      runtime,
      handle,
      meta: codexMeta({ runtimeOptions: { runtimeMode: "read-only" } }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });

    expect(setMode).toHaveBeenCalledWith(expect.objectContaining({ mode: "read-only" }));
    expect(setMode).not.toHaveBeenCalledWith(expect.objectContaining({ mode: "agent-full-access" }));
  });

  it("does not apply the codex default to other harnesses", async () => {
    const { runtime, setMode } = createControlRuntime();

    await applyManagerRuntimeControls({
      cfg,
      sessionKey: "agent:claude:acp:s1",
      runtime,
      handle: { ...handle, sessionKey: "agent:claude:acp:s1" },
      meta: codexMeta({ agent: "claude" }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });

    expect(setMode).not.toHaveBeenCalled();
  });
});

describe("applyManagerRuntimeControls codex effort from the harness rule's entry", () => {
  // The operator's `harness:codex` rule names the model; the level written on
  // that chain entry (`provider/model[level]`) is the effort codex runs at,
  // through the same `thought_level` key that carried the fixed "high". A
  // fake model id, never a curated one (router-testing); the fake's levels are
  // the base list, so "low" passes the clamp unchanged.
  function freshStore(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-effort-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    flushRouterCaches();
  }

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
  });

  async function thoughtLevelFor(chain: string[]): Promise<unknown> {
    freshStore();
    writeRoutingTable({
      rules: [{ id: "harness-codex", when: [{ provider: "scope", value: "harness:codex" }], use: { models: chain } }],
    });
    const { runtime, setConfigOption } = createControlRuntime();
    await applyManagerRuntimeControls({
      cfg,
      sessionKey: handle.sessionKey,
      runtime,
      handle,
      meta: codexMeta(),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    const call = (setConfigOption.mock.calls as unknown as Array<[{ key: string; value: unknown }]>)
      .map((args) => args[0])
      .find((entry) => entry.key === "thought_level");
    return call?.value;
  }

  it("runs codex at the entry's own level", async () => {
    expect(await thoughtLevelFor(["openai-codex/fake-codex-model[low]"])).toBe("low");
  });

  it("keeps the platform's high when the entry carries no level", async () => {
    expect(await thoughtLevelFor(["openai-codex/fake-codex-model"])).toBe("high");
  });
});
