import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";

const hoisted = vi.hoisted(() => {
  const resolveAllAgentSessionStoreTargetsMock = vi.fn();
  const listWithAcpMock = vi.fn();
  return {
    resolveAllAgentSessionStoreTargetsMock,
    listWithAcpMock,
  };
});

vi.mock("../../config/sessions.js", async () => {
  const actual = await vi.importActual<typeof import("../../config/sessions.js")>("../../config/sessions.js");
  return {
    ...actual,
    resolveAllAgentSessionStoreTargets: (cfg: PlayerOneConfig, opts: unknown) =>
      hoisted.resolveAllAgentSessionStoreTargetsMock(cfg, opts),
    // The boot scan reads through the partial index, never a page walk of the
    // namespace: the test pins the indexed listing as the only store read.
    listSessionEntriesWithAcp: (storePath: string) => hoisted.listWithAcpMock(storePath),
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
    } as PlayerOneConfig;
    hoisted.resolveAllAgentSessionStoreTargetsMock.mockResolvedValue([
      {
        agentId: "ops",
        storePath: "/custom/sessions/ops.json",
      },
    ]);
    hoisted.listWithAcpMock.mockReturnValue([
      {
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
      },
      // A row the index answered whose blob no longer carries acp is skipped,
      // not listed with an empty acp.
      { sessionKey: "agent:ops:plain", entry: { updatedAt: 124 } },
    ]);

    const entries = await listAcpSessionEntries({ cfg });

    expect(hoisted.resolveAllAgentSessionStoreTargetsMock).toHaveBeenCalledWith(cfg, undefined);
    expect(hoisted.listWithAcpMock).toHaveBeenCalledWith("/custom/sessions/ops.json");
    expect(hoisted.listWithAcpMock).toHaveBeenCalledTimes(1);
    expect(entries).toEqual([
      expect.objectContaining({
        cfg,
        storePath: "/custom/sessions/ops.json",
        sessionKey: "agent:ops:acp:s1",
        storeSessionKey: "agent:ops:acp:s1",
        acp: expect.objectContaining({ backend: "acpx" }),
      }),
    ]);
  });

  it("asks each resolved store once and only through the indexed listing", async () => {
    const cfg = {} as PlayerOneConfig;
    hoisted.resolveAllAgentSessionStoreTargetsMock.mockResolvedValue([
      { agentId: "main", storePath: "/s/main.json" },
      { agentId: "retired", storePath: "/s/retired.json" },
    ]);
    hoisted.listWithAcpMock.mockReturnValue([]);

    const entries = await listAcpSessionEntries({ cfg });

    expect(entries).toEqual([]);
    expect(hoisted.listWithAcpMock.mock.calls.map((call) => call[0])).toEqual(["/s/main.json", "/s/retired.json"]);
  });
});
