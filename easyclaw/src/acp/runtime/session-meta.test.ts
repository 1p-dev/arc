import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";

const hoisted = vi.hoisted(() => {
  const resolveAllAgentSessionStoreTargetsMock = vi.fn();
  const forEachMock = vi.fn();
  return {
    resolveAllAgentSessionStoreTargetsMock,
    forEachMock,
  };
});

vi.mock("../../config/sessions.js", async () => {
  const actual = await vi.importActual<typeof import("../../config/sessions.js")>(
    "../../config/sessions.js",
  );
  return {
    ...actual,
    resolveAllAgentSessionStoreTargets: (cfg: OpenClawConfig, opts: unknown) =>
      hoisted.resolveAllAgentSessionStoreTargetsMock(cfg, opts),
    SessionStore: {
      ...actual.SessionStore,
      forEach: (storePath: string, fn: (row: { sessionKey: string; entry: unknown }) => void) =>
        hoisted.forEachMock(storePath, fn),
    },
  };
});

let listAcpSessionEntries: typeof import("./session-meta.js").listAcpSessionEntries;

describe("listAcpSessionEntries", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ listAcpSessionEntries } = await import("./session-meta.js"));
    vi.clearAllMocks();
  });

  it("reads ACP sessions from resolved configured store targets", async () => {
    const cfg = {
      session: {
        store: "/custom/sessions/{agentId}.json",
      },
    } as OpenClawConfig;
    hoisted.resolveAllAgentSessionStoreTargetsMock.mockResolvedValue([
      {
        agentId: "ops",
        storePath: "/custom/sessions/ops.json",
      },
    ]);
    hoisted.forEachMock.mockImplementation(
      (_storePath: string, fn: (row: { sessionKey: string; entry: unknown }) => void) => {
        fn({
          sessionKey: "agent:ops:acp:s1",
          entry: {
            updatedAt: 123,
            acp: {
              backend: "acpx",
              agent: "ops",
              mode: "persistent",
              state: "idle",
            },
          },
        });
      },
    );

    const entries = await listAcpSessionEntries({ cfg });

    expect(hoisted.resolveAllAgentSessionStoreTargetsMock).toHaveBeenCalledWith(cfg, undefined);
    expect(hoisted.forEachMock).toHaveBeenCalledWith(
      "/custom/sessions/ops.json",
      expect.any(Function),
    );
    expect(entries).toEqual([
      expect.objectContaining({
        cfg,
        storePath: "/custom/sessions/ops.json",
        sessionKey: "agent:ops:acp:s1",
        storeSessionKey: "agent:ops:acp:s1",
      }),
    ]);
  });
});
