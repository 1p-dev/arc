import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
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

const cfg = {} as OpenClawConfig;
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

    expect(setMode).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "agent-full-access" }),
    );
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
    expect(setMode).not.toHaveBeenCalledWith(
      expect.objectContaining({ mode: "agent-full-access" }),
    );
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
