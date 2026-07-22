import { beforeEach, describe, expect, it, vi } from "vitest";

const lifecycleMocks = vi.hoisted(() => ({
  ensureExtensionRelayForProfiles: vi.fn(async () => {}),
  reapUntrackedBrowserProfiles: vi.fn(async () => {}),
  stopKnownBrowserProfiles: vi.fn(async () => {}),
}));

vi.mock("./server-lifecycle.js", () => lifecycleMocks);
vi.mock("./pw-ai-state.js", () => ({ isPwAiLoaded: vi.fn(() => false) }));

let createBrowserRuntimeState: typeof import("./runtime-lifecycle.js").createBrowserRuntimeState;

beforeEach(async () => {
  vi.resetModules();
  ({ createBrowserRuntimeState } = await import("./runtime-lifecycle.js"));
  vi.clearAllMocks();
});

describe("createBrowserRuntimeState", () => {
  it("reaps proved orphaned managed browsers before accepting requests", async () => {
    const resolved = { profiles: {} } as never;
    const onWarn = vi.fn();

    const state = await createBrowserRuntimeState({ resolved, port: 18791, onWarn });

    expect(lifecycleMocks.reapUntrackedBrowserProfiles).toHaveBeenCalledWith({
      resolved,
      onWarn,
    });
    expect(state.resolved).toBe(resolved);
  });
});
