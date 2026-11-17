import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";

// The record that a harness session is waiting for an account to come back (`acp.limitWait`).

const store = vi.hoisted(() => ({ current: undefined as SessionAcpMeta | undefined, writes: 0 }));

vi.mock("../../acp/runtime/session-meta.js", () => ({
  upsertAcpSessionMeta: async (params: {
    mutate: (current: SessionAcpMeta | undefined) => SessionAcpMeta | null | undefined;
  }) => {
    const next = params.mutate(store.current);
    if (next !== undefined) {
      store.writes += 1;
      store.current = next ?? undefined;
    }
    return null;
  },
}));
vi.mock("../../logging/subsystem.js", () => ({ createSubsystemLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));

const harness = (): SessionAcpMeta =>
  ({
    backend: "acpx",
    agent: "claude",
    runtimeSessionName: "r",
    mode: "persistent",
    state: "error",
    lastActivityAt: 1,
  }) as SessionAcpMeta;

beforeEach(() => {
  store.current = harness();
  store.writes = 0;
});

describe("a session waiting for an account", () => {
  it("records when the pool returns, and since when the session has waited", async () => {
    const { recordSessionWaiting } = await import("./waiting.js");
    await recordSessionWaiting("agent:main:acp:c", { provider: "anthropic", until: 5_000, reason: "5h-limit" }, 1_000);
    expect(store.current?.limitWait).toEqual({ until: 5_000, since: 1_000, provider: "anthropic", reason: "5h-limit" });
  });

  it("writes once for the retries the harness makes against the same reset, and keeps the first since", async () => {
    const { recordSessionWaiting } = await import("./waiting.js");
    await recordSessionWaiting("agent:main:acp:c", { provider: "anthropic", until: 5_000 }, 1_000);
    await recordSessionWaiting("agent:main:acp:c", { provider: "anthropic", until: 5_000 }, 2_000);
    expect(store.writes).toBe(1);
    await recordSessionWaiting("agent:main:acp:c", { provider: "anthropic", until: 9_000 }, 3_000);
    expect(store.current?.limitWait).toMatchObject({ until: 9_000, since: 1_000 });
  });

  it("makes no record for a session that is not a harness's", async () => {
    store.current = undefined;
    const { recordSessionWaiting } = await import("./waiting.js");
    await recordSessionWaiting("agent:main:main", { provider: "anthropic", until: 5_000 }, 1_000);
    expect(store.writes).toBe(0);
  });

  it("clears the record when the session is served again, and writes nothing when there is none", async () => {
    const { clearSessionWaiting, recordSessionWaiting } = await import("./waiting.js");
    await clearSessionWaiting("agent:main:acp:c");
    expect(store.writes).toBe(0);
    await recordSessionWaiting("agent:main:acp:c", { provider: "anthropic", until: 5_000 }, 1_000);
    await clearSessionWaiting("agent:main:acp:c");
    expect(store.current?.limitWait).toBeUndefined();
    expect(store.current?.agent).toBe("claude");
  });
});
