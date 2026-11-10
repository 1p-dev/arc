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
  // The row exists before its hand-over: start creates it first, pin needs it.
  written = { [sessionKey]: { sessionId: "s", updatedAt: 1 } };
  updateStoreMock.mockImplementation(
    // Returns what the mutation returns, as the store's own update does.
    async ({ mutate }: { mutate: (store: Record<string, Record<string, unknown>>) => unknown }) =>
      await mutate(written),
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

// Arc lane D: `teammate` pin replaces a live session's list through the same
// checks, reading from where delivery reads.
describe("applySessionHandOver for a pin on a live session", () => {
  it("replaces the stored list rather than adding to it", async () => {
    onModel("anthropic", "claude-opus-5-5");
    written[sessionKey] = { ...written[sessionKey], pinnedFiles: ["arc/OLD.md", "arc/SHARED.md"] };
    const applied = await applySessionHandOver({
      cfg,
      sessionKey,
      handOver: { pinnedFiles: ["arc/NEW.md"] },
      caller: "teammate:pin",
      act: "pin",
    });

    expect(applied).toEqual({ ok: true });
    expect(written[sessionKey]?.pinnedFiles).toEqual(["arc/NEW.md"]);
  });

  it("checks the files in the entry's inherited workspace, the one delivery reads", async () => {
    loadEntryMock.mockReturnValue({
      entry: {
        sessionId: "s",
        updatedAt: 1,
        modelProvider: "anthropic",
        model: "m",
        spawnedWorkspaceDir: "/inherited",
      },
    });
    await applySessionHandOver({ cfg, sessionKey, handOver: { pinnedFiles: ["a.md"] }, caller: "t", act: "pin" });

    expect(checkMock).toHaveBeenCalledWith(expect.objectContaining({ spawnedWorkspaceDir: "/inherited", act: "pin" }));
  });

  it("a CLI-backed session is refused with what was left undone, not a start's advice", async () => {
    onModel("claude-cli", "some-model");
    const applied = await applySessionHandOver({
      cfg,
      sessionKey,
      handOver: { pinnedFiles: ["a.md"] },
      caller: "t",
      act: "pin",
    });

    expect(!applied.ok && applied.message).toContain("Nothing was pinned: the session keeps the files it had.");
    expect(!applied.ok && applied.message).not.toContain("No session was created");
    expect(!applied.ok && applied.message).not.toContain("Start it on");
  });

  it.each([
    ["by its key", "agent:codex:acp:harness-1", {}],
    ["by its stored harness state", sessionKey, { acp: { state: "idle" } }],
  ])(
    "a coding-harness session is refused, %s: its turns never pass through what delivers pins",
    async (_case, key, extra) => {
      loadEntryMock.mockReturnValue({ entry: { sessionId: "s", updatedAt: 1, modelProvider: "anthropic", ...extra } });
      const applied = await applySessionHandOver({
        cfg,
        sessionKey: key,
        handOver: { pinnedFiles: ["a.md"] },
        caller: "t",
        act: "pin",
      });

      expect(!applied.ok && applied.message).toContain("cannot be used for a coding-harness session");
      expect(checkMock).not.toHaveBeenCalled();
      expect(updateStoreMock).not.toHaveBeenCalled();
    },
  );

  // Review of lane D, finding 8: a failed write said "The new session's ...
  // not saved: <raw error>", wrong for a pin and able to name a store path.
  it.each([
    ["pin", "The pinned files could not be saved. Nothing was pinned: the session keeps the files it had."],
    ["start", "The new session's pinned files and skills could not be saved. No session was created."],
  ] as const)("a write that fails says so in the %s's own words, with no raw error or path", async (act, words) => {
    onModel("anthropic", "claude-opus-5-5");
    updateStoreMock.mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked at /data/state/sessions.db"));
    const applied = await applySessionHandOver({
      cfg,
      sessionKey,
      handOver: { pinnedFiles: ["a.md"] },
      caller: "t",
      act,
    });

    expect(applied).toEqual({ ok: false, message: words });
  });

  it("a row deleted since the checks is not written again as a stub", async () => {
    onModel("anthropic", "claude-opus-5-5");
    delete written[sessionKey];
    const applied = await applySessionHandOver({
      cfg,
      sessionKey,
      handOver: { pinnedFiles: ["a.md"] },
      caller: "t",
      act: "pin",
    });

    expect(applied).toMatchObject({ ok: false });
    expect(written[sessionKey]).toBeUndefined();
  });
});
