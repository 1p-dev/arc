import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { createLegacyDirectResumeProbe } from "./legacy-dm-resume.js";
import { recordMainChatUnlinks } from "./main-chat-links.js";

const MAIN_KEY = "agent:main:main";
const SENDER_KEY = "agent:main:telegram:bot-a:direct:555000123";

/** The exact marker an upgraded tenant's main session carries for its channel. */
const LEGACY_MARKER = {
  lastChannel: "telegram",
  lastTo: "555000123",
  lastAccountId: "bot-a",
};

describe("createLegacyDirectResumeProbe", () => {
  let storePath: string;
  let cfg: PlayerOneConfig;
  const probe = createLegacyDirectResumeProbe();

  const probeTelegram = (peerId = "555000123") =>
    probe({ cfg, agentId: "main", channel: "telegram", accountId: "bot-a", peerId });

  async function writeStore(store: Record<string, unknown>) {
    await fs.writeFile(storePath, JSON.stringify(store), "utf-8");
  }

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "legacy-dm-resume-"));
    storePath = path.join(dir, "sessions.json");
    cfg = { session: { store: storePath } } as PlayerOneConfig;
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(dir, "state"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("resumes the main chat for the exact peer its marker names", async () => {
    await writeStore({ [MAIN_KEY]: LEGACY_MARKER });

    expect(probeTelegram()).toBe(MAIN_KEY);
  });

  /**
   * Real sessions persist `lastTo` channel-qualified (`telegram:555000123`), which is
   * the exact form mai's main session carries. Comparing it raw against the bare
   * provider id never matches, which would make legacy continuity dead code on the
   * tenants it exists for.
   */
  it("resumes when the marker is stored channel-qualified", async () => {
    await writeStore({
      [MAIN_KEY]: { ...LEGACY_MARKER, lastTo: "telegram:555000123" },
    });

    expect(probeTelegram()).toBe(MAIN_KEY);
  });

  it("never fires once the peer's own chat exists", async () => {
    await writeStore({
      [MAIN_KEY]: LEGACY_MARKER,
      [SENDER_KEY]: { updatedAt: Date.now() },
    });

    expect(probeTelegram()).toBeNull();
  });

  it("any other sender falls through to the new process", async () => {
    await writeStore({ [MAIN_KEY]: LEGACY_MARKER });

    expect(probeTelegram("customer-42")).toBeNull();
  });

  it("requires the channel and account to match the marker", async () => {
    await writeStore({ [MAIN_KEY]: LEGACY_MARKER });

    expect(probe({ cfg, agentId: "main", channel: "slack", accountId: "bot-a", peerId: "555000123" })).toBeNull();
    expect(
      probe({
        cfg,
        agentId: "main",
        channel: "telegram",
        accountId: "bot-b",
        peerId: "555000123",
      }),
    ).toBeNull();
  });

  it("a main session with no delivery marker resumes nothing", async () => {
    await writeStore({ [MAIN_KEY]: { updatedAt: Date.now() } });

    expect(probeTelegram()).toBeNull();
  });

  it("no main session at all resumes nothing", async () => {
    await writeStore({});

    expect(probeTelegram()).toBeNull();
  });

  it("a missing store file is an error, and errors fall back", async () => {
    expect(probeTelegram()).toBeNull();
  });

  describe("once the operator has explicitly unlinked the sender from the main chat", () => {
    const unlink = (peerId: string) =>
      recordMainChatUnlinks([{ sessionKey: MAIN_KEY, channel: "telegram", accountId: "bot-a", peerId }]);

    /**
     * The main chat's record outlives the binding, so before this the very next
     * message resumed main by inference and the unlink was undone.
     */
    it("does not put the sender back in the main chat", async () => {
      await writeStore({ [MAIN_KEY]: LEGACY_MARKER });
      unlink("555000123");

      expect(probeTelegram()).toBeNull();
    });

    it("matches the sender however the unlink spelled them", async () => {
      await writeStore({ [MAIN_KEY]: LEGACY_MARKER });
      unlink("telegram:555000123");

      expect(probeTelegram()).toBeNull();
    });

    it("keeps legacy continuity for every other sender", async () => {
      await writeStore({ [MAIN_KEY]: LEGACY_MARKER });
      unlink("someone-else");

      expect(probeTelegram()).toBe(MAIN_KEY);
    });

    it("treats an unreadable record as no record, as before", async () => {
      await writeStore({ [MAIN_KEY]: LEGACY_MARKER });
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? "";
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(path.join(stateDir, "main-chat-links.json"), "{not json", "utf-8");

      expect(probeTelegram()).toBe(MAIN_KEY);
    });
  });

  /** A binding a config write dropped is not an unlink: the self-healing still applies. */
  it("still resumes the main chat when a binding was only dropped from the config", async () => {
    await writeStore({ [MAIN_KEY]: LEGACY_MARKER });

    expect(probeTelegram()).toBe(MAIN_KEY);
  });
});
