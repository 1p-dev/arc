import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

type TestSnapshotRead = {
  snapshot: { valid: boolean; resolved: PlayerOneConfig };
  writeOptions: { baseline: string };
};

const writeConfigFileMock = vi.hoisted(() => vi.fn<(cfg: unknown, options?: unknown) => Promise<void>>(async () => {}));
const readForWriteMock = vi.hoisted(() =>
  vi.fn<() => Promise<TestSnapshotRead>>(async () => ({
    snapshot: { valid: true, resolved: {} as PlayerOneConfig },
    writeOptions: { baseline: "test" },
  })),
);
const readSnapshotMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ valid: boolean; sanitized?: boolean; config: PlayerOneConfig }>>(),
);

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  readConfigFileSnapshot: readSnapshotMock,
  readConfigFileSnapshotForWrite: readForWriteMock,
  writeConfigFile: writeConfigFileMock,
}));

// The sweep writes through `mutateConfigFile`. Here the config it mutates is the
// snapshot the read mock answers and a write goes to the write mock, so these
// cases test the sweep; the transaction under it is `mutate.test.ts`'s subject.
vi.mock("../config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/mutate.js")>();
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) => {
      const { snapshot } = await readForWriteMock();
      if (!snapshot.valid) {
        throw new Error("config invalid; nothing was written");
      }
      const fresh = structuredClone(snapshot.resolved) as Record<string, unknown>;
      const result = await mutator(fresh);
      if (result === actual.SKIP_WRITE) {
        return result;
      }
      await writeConfigFileMock(fresh);
      return result;
    },
  };
});

const { SessionStore } = await import("../config/sessions.js");
const { clearStartupDegraded, markStartupDegraded } = await import("../infra/startup-degraded.js");
const { runLegacyDeliveryLinkSweep } = await import("./legacy-dm-link-sweep.js");
const { createLegacyDirectResumeProbe, reconcileMainChatLinks, reconcileMainChatLinksAtBoot } =
  await import("./legacy-dm-resume.js");
const { forgetMainChatUnlinks, isMainChatSenderUnlinked, listMainChatUnlinks, recordMainChatUnlinks } =
  await import("./main-chat-links.js");
const { unpinDelivery } = await import("./main-chat-unlink.js");
const { resolveAgentRoute, setLegacyDirectResumeProbe } = await import("./resolve-route.js");

const MAIN_KEY = "agent:main:main";
const OWN_CHAT_KEY = "agent:main:telegram:bot-a:direct:555000123";
const SENDER = { sessionKey: MAIN_KEY, channel: "telegram", accountId: "bot-a", peerId: "555000123" };
const MARKER = {
  updatedAt: 1_700_000_000_000,
  lastChannel: "telegram",
  lastTo: "telegram:555000123",
  lastAccountId: "bot-a",
  deliveryContext: { channel: "telegram", to: "telegram:555000123", accountId: "bot-a" },
};

describe("main-chat links", () => {
  let dir: string;
  let storePath: string;

  const configWith = (bindings: unknown[] = []): PlayerOneConfig =>
    ({
      session: { store: storePath },
      agents: { list: [{ id: "main" }] },
      bindings,
    }) as PlayerOneConfig;

  const pin = (to = "555000123", sessionKey = MAIN_KEY) => ({
    type: "delivery",
    sessionKey,
    destination: { channel: "telegram", accountId: "bot-a", to },
  });

  async function writeStore(store: Record<string, unknown>) {
    await fs.writeFile(storePath, JSON.stringify(store), "utf-8");
  }

  const routeTelegram = (cfg: PlayerOneConfig) =>
    resolveAgentRoute({
      cfg,
      channel: "telegram",
      accountId: "bot-a",
      peer: { kind: "direct", id: "555000123" },
    }).sessionKey;

  /** The config file on disk, as the explicit unlink reads it for its write. */
  const onDisk = (cfg: PlayerOneConfig) =>
    readForWriteMock.mockResolvedValue({
      snapshot: { valid: true, resolved: cfg },
      writeOptions: { baseline: "test" },
    });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "main-chat-links-"));
    storePath = path.join(dir, "sessions.json");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(dir, "state"));
    writeConfigFileMock.mockReset();
    writeConfigFileMock.mockResolvedValue(undefined);
    readForWriteMock.mockReset();
    onDisk(configWith());
    readSnapshotMock.mockReset();
    clearStartupDegraded();
    setLegacyDirectResumeProbe(createLegacyDirectResumeProbe());
  });

  afterEach(() => {
    setLegacyDirectResumeProbe(null);
    clearStartupDegraded();
    vi.unstubAllEnvs();
  });

  describe("an explicit unlink sticks", () => {
    it("sends the sender's next message to their own chat, and keeps it there across a restart", async () => {
      await writeStore({ [MAIN_KEY]: MARKER });
      const linked = configWith([pin()]);
      expect(routeTelegram(linked)).toBe(MAIN_KEY);

      onDisk(linked);
      const outcome = await unpinDelivery({ sessionKey: MAIN_KEY });
      expect(outcome).toMatchObject({ status: "unpinned", unlinked: [SENDER] });
      expect((writeConfigFileMock.mock.calls[0]?.[0] as PlayerOneConfig | undefined)?.bindings).toEqual([]);

      const unlinked = configWith();
      expect(routeTelegram(unlinked)).toBe(OWN_CHAT_KEY);

      // A restart: the boot pass, then the legacy sweep.
      readSnapshotMock.mockResolvedValue({ valid: true, config: unlinked });
      await reconcileMainChatLinksAtBoot({});
      writeConfigFileMock.mockClear();
      const sweep = await runLegacyDeliveryLinkSweep({ cfg: unlinked });
      expect(sweep.written).toBe(0);
      expect(writeConfigFileMock).not.toHaveBeenCalled();
      expect(routeTelegram(configWith())).toBe(OWN_CHAT_KEY);
    });

    it("unlinks the sender the main chat names when it has no binding", async () => {
      await writeStore({ [MAIN_KEY]: MARKER });
      expect(routeTelegram(configWith())).toBe(MAIN_KEY);

      const outcome = await unpinDelivery({ sessionKey: MAIN_KEY });

      expect(outcome).toMatchObject({ status: "unpinned", removed: [], unlinked: [SENDER] });
      expect(writeConfigFileMock).not.toHaveBeenCalled();
      expect(routeTelegram(configWith())).toBe(OWN_CHAT_KEY);
    });

    it("has nothing to do for a main chat with no binding and no channel record", async () => {
      await writeStore({ [MAIN_KEY]: { updatedAt: 1 } });

      expect(await unpinDelivery({ sessionKey: MAIN_KEY })).toEqual({ status: "none", sessionKey: MAIN_KEY });
      expect(listMainChatUnlinks()).toEqual([]);
    });

    it("records nothing for a chat that is not a main chat", async () => {
      onDisk(configWith([pin("555000123", OWN_CHAT_KEY)]));

      const outcome = await unpinDelivery({ sessionKey: OWN_CHAT_KEY });

      expect(outcome).toMatchObject({ status: "unpinned", unlinked: [] });
      expect(listMainChatUnlinks()).toEqual([]);
    });

    it("takes the unlink back when the config write loses a race", async () => {
      await writeStore({ [MAIN_KEY]: MARKER });
      onDisk(configWith([pin()]));
      const conflict = Object.assign(new Error("changed"), { code: "CONFIG_WRITE_CONFLICT" });
      writeConfigFileMock.mockRejectedValueOnce(conflict);

      await expect(unpinDelivery({ sessionKey: MAIN_KEY })).resolves.toMatchObject({ status: "conflict" });
      expect(listMainChatUnlinks()).toEqual([]);
    });

    it("clears the main chat's record when the caller asks, keeping its place in the list", async () => {
      await writeStore({ [MAIN_KEY]: MARKER });
      onDisk(configWith([pin()]));
      const { clearMainChatRecordOf } = await import("./legacy-dm-resume.js");

      await unpinDelivery({
        sessionKey: MAIN_KEY,
        afterUnlink: async (cfg, links) => {
          for (const link of links) {
            await clearMainChatRecordOf(cfg, link);
          }
        },
      });

      const main = SessionStore.get(storePath, MAIN_KEY);
      expect(main?.lastTo).toBeUndefined();
      expect(main?.lastChannel).toBeUndefined();
      expect(main?.deliveryContext).toBeUndefined();
      expect(main?.updatedAt).toBe(MARKER.updatedAt);
    });
  });

  /**
   * Option 2 of the review: only an explicit unlink sticks. A config patch, apply or
   * restore that leaves a binding out is not the operator unlinking anyone, so the
   * legacy continuity keeps the sender's conversation in the main chat as before.
   */
  describe("a binding dropped by a config write is not an unlink", () => {
    it("keeps resuming the main chat and lets the sweep record the link again", async () => {
      await writeStore({ [MAIN_KEY]: MARKER });
      await reconcileMainChatLinks({ cfg: configWith([pin()]) });

      const dropped = configWith();
      await reconcileMainChatLinks({ cfg: dropped });

      expect(routeTelegram(dropped)).toBe(MAIN_KEY);
      expect(SessionStore.get(storePath, MAIN_KEY)?.lastTo).toBe(MARKER.lastTo);
      readForWriteMock.mockResolvedValue({
        snapshot: { valid: true, resolved: {} as PlayerOneConfig },
        writeOptions: { baseline: "test" },
      });
      const sweep = await runLegacyDeliveryLinkSweep({ cfg: dropped });
      expect(sweep.written).toBe(1);
    });
  });

  describe("reconciling against the config", () => {
    const writtenAt = (ms: number) =>
      ({
        ...configWith([pin("telegram:555000123")]),
        meta: { lastTouchedAt: new Date(ms).toISOString() },
      }) as PlayerOneConfig;

    it("forgets an unlink once a config written after it pins the sender again", async () => {
      recordMainChatUnlinks([SENDER], 1_000_000);

      const summary = await reconcileMainChatLinks({ cfg: writtenAt(1_000_001) });

      expect(summary.relinked).toBe(1);
      expect(isMainChatSenderUnlinked(SENDER)).toBe(false);
    });

    /**
     * The CLI records the unlink and then writes the config, so a reconcile can still be
     * holding the config from before: it shows the old binding, which is the one being
     * removed, not the sender being linked again.
     */
    it("keeps a just-recorded unlink when the config it reconciles is older", async () => {
      recordMainChatUnlinks([SENDER], 1_000_000);

      const summary = await reconcileMainChatLinks({ cfg: writtenAt(999_999) });

      expect(summary.relinked).toBe(0);
      expect(isMainChatSenderUnlinked(SENDER)).toBe(true);
    });

    it("keeps the unlink when the config says nothing of when it was written", async () => {
      recordMainChatUnlinks([SENDER], 1_000_000);

      expect((await reconcileMainChatLinks({ cfg: configWith([pin()]) })).relinked).toBe(0);
      expect(isMainChatSenderUnlinked(SENDER)).toBe(true);
    });

    it("clears the main chat's record of a recorded sender the CLI could not reach", async () => {
      await writeStore({ [MAIN_KEY]: MARKER });
      recordMainChatUnlinks([SENDER]);

      const summary = await reconcileMainChatLinks({ cfg: configWith() });

      expect(summary.cleared).toBe(1);
      expect(SessionStore.get(storePath, MAIN_KEY)?.lastTo).toBeUndefined();
    });

    it("leaves a record that names someone else", async () => {
      await writeStore({ [MAIN_KEY]: { ...MARKER, lastTo: "telegram:42", deliveryContext: undefined } });
      recordMainChatUnlinks([SENDER]);

      expect((await reconcileMainChatLinks({ cfg: configWith() })).cleared).toBe(0);
      expect(SessionStore.get(storePath, MAIN_KEY)?.lastTo).toBe("telegram:42");
    });

    it("writes nothing on an instance whose operator never unlinked", async () => {
      await writeStore({ [MAIN_KEY]: MARKER });

      expect(await reconcileMainChatLinks({ cfg: configWith([pin()]) })).toEqual({ relinked: 0, cleared: 0 });
      await expect(fs.access(path.join(dir, "state", "main-chat-links.json"))).rejects.toThrow();
      expect(SessionStore.get(storePath, MAIN_KEY)?.lastTo).toBe(MARKER.lastTo);
    });

    it("does nothing on a runtime that started on a sanitized config", async () => {
      await writeStore({ [MAIN_KEY]: MARKER });
      recordMainChatUnlinks([SENDER]);
      markStartupDegraded({ code: "CONFIG_SANITIZED", message: "dropped bindings" });

      expect(await reconcileMainChatLinks({ cfg: configWith([pin()]) })).toEqual({ relinked: 0, cleared: 0 });
      expect(isMainChatSenderUnlinked(SENDER)).toBe(true);
      expect(SessionStore.get(storePath, MAIN_KEY)?.lastTo).toBe(MARKER.lastTo);
    });

    it("skips the boot pass unless the config file is valid and was not sanitized", async () => {
      await writeStore({ [MAIN_KEY]: MARKER });
      recordMainChatUnlinks([SENDER]);

      readSnapshotMock.mockResolvedValue({ valid: false, config: configWith([pin()]) });
      expect(await reconcileMainChatLinksAtBoot({})).toBeNull();
      readSnapshotMock.mockResolvedValue({ valid: true, sanitized: true, config: configWith([pin()]) });
      expect(await reconcileMainChatLinksAtBoot({})).toBeNull();

      expect(isMainChatSenderUnlinked(SENDER)).toBe(true);
      expect(SessionStore.get(storePath, MAIN_KEY)?.lastTo).toBe(MARKER.lastTo);
    });
  });

  describe("the record file", () => {
    it("reads a malformed or hostile file as no unlinks", async () => {
      await fs.mkdir(path.join(dir, "state"), { recursive: true });
      const file = path.join(dir, "state", "main-chat-links.json");
      for (const body of [
        "{not json",
        JSON.stringify({ version: 2, links: [{ ...SENDER, unlinkedAt: 1 }] }),
        JSON.stringify({ version: 1, links: "nope" }),
        JSON.stringify({ version: 1, links: [null, 7, { ...SENDER }, { ...SENDER, unlinkedAt: -1 }] }),
      ]) {
        await fs.writeFile(file, body, "utf-8");
        expect(listMainChatUnlinks()).toEqual([]);
        expect(isMainChatSenderUnlinked(SENDER)).toBe(false);
      }
    });

    it("never lets a recorded key outside an agent's main chat pick a session store", async () => {
      await fs.mkdir(path.join(dir, "state"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "state", "main-chat-links.json"),
        JSON.stringify({ version: 1, links: [{ ...SENDER, sessionKey: "agent:../../etc:main", unlinkedAt: 1 }] }),
        "utf-8",
      );

      expect(await reconcileMainChatLinks({ cfg: configWith() })).toEqual({ relinked: 0, cleared: 0 });
    });

    it("refuses to report an unlink it could not write", async () => {
      // The state dir is a file, so nothing can be created under it.
      await fs.writeFile(path.join(dir, "state"), "", "utf-8");

      expect(() => recordMainChatUnlinks([SENDER])).toThrow();
    });

    it("forgets only what it is told to", () => {
      const other = { ...SENDER, peerId: "42" };
      recordMainChatUnlinks([SENDER, other]);

      expect(forgetMainChatUnlinks([SENDER])).toBe(1);
      expect(listMainChatUnlinks().map((link) => link.peerId)).toEqual(["42"]);
    });
  });
});
