import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

// Arc lane B review, finding 4: a CLI-backed turn takes one prompt and never
// passes through the attempt that delivers pinned files, so pins on a session
// whose model is CLI-backed would never arrive. They are refused at creation.

const loadEntryMock = vi.hoisted(() => vi.fn());
const updateStoreMock = vi.hoisted(() => vi.fn());
const checkMock = vi.hoisted(() => vi.fn());

vi.mock("../gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.js")>()),
  loadSessionEntry: loadEntryMock,
  resolveGatewaySessionStoreTarget: (params: { key: string }) => ({
    storePath: "/tmp/session-hand-over-apply.json",
    canonicalKey: params.key,
    storeKeys: [params.key],
  }),
  pruneLegacyStoreKeys: () => {},
}));
vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  updateSessionStoreKeys: updateStoreMock,
}));
vi.mock("../sessions/session-hand-over.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-hand-over.js")>()),
  checkPinnedFilesAtCreation: checkMock,
}));

const { applySessionHandOver } = await import("./session-hand-over-apply.js");

const cfg = { agents: { list: [{ id: "worker" }] } } as PlayerOneConfig;
const sessionKey = "agent:worker:subagent:a2a-new";
let written: Record<string, Record<string, unknown>>;

beforeEach(() => {
  loadEntryMock.mockReset();
  updateStoreMock.mockReset();
  checkMock.mockReset();
  checkMock.mockResolvedValue({ ok: true });
  written = {};
  updateStoreMock.mockImplementation(
    async ({ mutate }: { mutate: (store: Record<string, Record<string, unknown>>) => unknown }) => {
      await mutate(written);
    },
  );
});

const onModel = (provider: string, model: string) =>
  loadEntryMock.mockReturnValue({ entry: { sessionId: "s", updatedAt: 1, modelProvider: provider, model } });

describe("applySessionHandOver", () => {
  it.each(["claude-cli", "codex-cli"])(
    "refuses pins for a session on a CLI-backed model (%s), reading and writing nothing",
    async (provider) => {
      onModel(provider, "some-model");
      const applied = await applySessionHandOver({
        cfg,
        sessionKey,
        handOver: { pinnedFiles: ["arc/DIRECTIVE.md"] },
        caller: "test",
      });

      expect(applied).toMatchObject({ ok: false });
      expect(!applied.ok && applied.message).toContain(`CLI-backed model (${provider})`);
      expect(checkMock).not.toHaveBeenCalled();
      expect(updateStoreMock).not.toHaveBeenCalled();
    },
  );

  it("writes pins and skills for a session on an API-backed model", async () => {
    onModel("anthropic", "claude-opus-5-5");
    const applied = await applySessionHandOver({
      cfg,
      sessionKey,
      handOver: { pinnedFiles: ["arc/DIRECTIVE.md"], skills: ["delegate"] },
      caller: "test",
    });

    expect(applied).toEqual({ ok: true });
    expect(written[sessionKey]).toMatchObject({ pinnedFiles: ["arc/DIRECTIVE.md"], loadedSkills: ["delegate"] });
  });

  it("still hands skills alone to a CLI-backed session", async () => {
    onModel("claude-cli", "some-model");
    const applied = await applySessionHandOver({ cfg, sessionKey, handOver: { skills: ["delegate"] }, caller: "test" });

    expect(applied).toEqual({ ok: true });
    expect(written[sessionKey]).toMatchObject({ loadedSkills: ["delegate"] });
  });
});
