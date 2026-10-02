import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EasyConfig } from "../config/config.js";

const writeConfigFileMock = vi.hoisted(() => vi.fn<(cfg: unknown, options?: unknown) => Promise<void>>(async () => {}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  readConfigFileSnapshotForWrite: vi.fn(async () => ({
    snapshot: { valid: true, resolved: {} as EasyConfig },
    writeOptions: { baseline: "test" },
  })),
  writeConfigFile: writeConfigFileMock,
}));

const { SessionStore } = await import("../config/sessions.js");
const { runLegacyDeliveryLinkSweep } = await import("./legacy-dm-link-sweep.js");
const { createLegacyDirectResumeProbe, reconcileMainChatLinks } = await import("./legacy-dm-resume.js");
const { listUnlinkedMainChatLinks, recordMainChatLinks } = await import("./main-chat-links.js");
const { resolveAgentRoute, setLegacyDirectResumeProbe } = await import("./resolve-route.js");

const MAIN_KEY = "agent:main:main";
const OWN_CHAT_KEY = "agent:main:telegram:bot-a:direct:555000123";
const MARKER = {
  updatedAt: 1_700_000_000_000,
  lastChannel: "telegram",
  lastTo: "telegram:555000123",
  lastAccountId: "bot-a",
  deliveryContext: { channel: "telegram", to: "telegram:555000123", accountId: "bot-a" },
};

describe("unlinking a channel peer from the main chat sticks", () => {
  let dir: string;
  let storePath: string;

  const configWith = (bindings: unknown[] = []): EasyConfig =>
    ({
      session: { store: storePath },
      agents: { list: [{ id: "main" }] },
      bindings,
    }) as EasyConfig;

  const pin = (to = "555000123", sessionKey = MAIN_KEY) => ({
    type: "delivery",
    sessionKey,
    destination: { channel: "telegram", accountId: "bot-a", to },
  });

  async function writeStore(store: Record<string, unknown>) {
    await fs.writeFile(storePath, JSON.stringify(store), "utf-8");
  }

  const routeTelegram = (cfg: EasyConfig) =>
    resolveAgentRoute({
      cfg,
      channel: "telegram",
      accountId: "bot-a",
      peer: { kind: "direct", id: "555000123" },
    }).sessionKey;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "main-chat-links-"));
    storePath = path.join(dir, "sessions.json");
    vi.stubEnv("EASY_STATE_DIR", path.join(dir, "state"));
    writeConfigFileMock.mockClear();
    setLegacyDirectResumeProbe(createLegacyDirectResumeProbe());
  });

  afterEach(() => {
    setLegacyDirectResumeProbe(null);
    vi.unstubAllEnvs();
  });

  it("routes the peer's next message to its own chat, and keeps it there across a restart", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });
    const linked = configWith([pin()]);
    expect(routeTelegram(linked)).toBe(MAIN_KEY);
    await reconcileMainChatLinks({ cfg: linked });

    // The operator removes the binding: by the CLI, a config RPC or a hand edit.
    const unlinked = configWith();
    await reconcileMainChatLinks({ cfg: unlinked });
    expect(routeTelegram(unlinked)).toBe(OWN_CHAT_KEY);

    // A restart runs the boot reconcile and then the legacy sweep.
    await reconcileMainChatLinks({ cfg: unlinked });
    const sweep = await runLegacyDeliveryLinkSweep({ cfg: unlinked });
    expect(sweep.written).toBe(0);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expect(routeTelegram(configWith())).toBe(OWN_CHAT_KEY);
  });

  it("clears the main chat's record of the unlinked peer, and keeps its place in the list", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });
    recordMainChatLinks(configWith([pin()]));

    const summary = await reconcileMainChatLinks({ cfg: configWith() });

    expect(summary.retired).toBe(1);
    const main = SessionStore.get(storePath, MAIN_KEY);
    expect(main).toBeDefined();
    expect(main?.lastChannel).toBeUndefined();
    expect(main?.lastTo).toBeUndefined();
    expect(main?.lastAccountId).toBeUndefined();
    expect(main?.deliveryContext).toBeUndefined();
    expect(main?.updatedAt).toBe(MARKER.updatedAt);
  });

  it("changes nothing while the link is still in place", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });

    const summary = await reconcileMainChatLinks({ cfg: configWith([pin()]) });

    expect(summary).toEqual({ recorded: 1, retired: 0 });
    expect(SessionStore.get(storePath, MAIN_KEY)?.lastTo).toBe(MARKER.lastTo);
    expect(routeTelegram(configWith([pin()]))).toBe(MAIN_KEY);
  });

  it("leaves the main chat's record alone when it names someone else", async () => {
    await writeStore({ [MAIN_KEY]: { ...MARKER, lastTo: "telegram:42", deliveryContext: undefined } });
    recordMainChatLinks(configWith([pin()]));

    const summary = await reconcileMainChatLinks({ cfg: configWith() });

    expect(summary.retired).toBe(0);
    expect(SessionStore.get(storePath, MAIN_KEY)?.lastTo).toBe("telegram:42");
  });

  it("writes nothing for an instance that has no main-chat link", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });

    const summary = await reconcileMainChatLinks({ cfg: configWith([pin("555000123", OWN_CHAT_KEY)]) });

    expect(summary).toEqual({ recorded: 0, retired: 0 });
    await expect(fs.access(path.join(dir, "state", "main-chat-links.json"))).rejects.toThrow();
    expect(SessionStore.get(storePath, MAIN_KEY)?.lastTo).toBe(MARKER.lastTo);
  });

  it("lets an explicit binding link the peer again", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });
    recordMainChatLinks(configWith([pin()]));
    await reconcileMainChatLinks({ cfg: configWith() });

    const relinked = configWith([pin()]);

    expect(listUnlinkedMainChatLinks(relinked)).toEqual([]);
    expect(routeTelegram(relinked)).toBe(MAIN_KEY);
  });

  it("counts only bindings on an agent's main chat as main-chat links", () => {
    const recorded = recordMainChatLinks(
      configWith([pin("555000123", OWN_CHAT_KEY), pin("555000123", "agent:main:main:extra"), pin("555000123")]),
    );

    expect(recorded).toBe(1);
    expect(listUnlinkedMainChatLinks(configWith())).toEqual([
      { sessionKey: MAIN_KEY, channel: "telegram", accountId: "bot-a", peerId: "555000123" },
    ]);
  });

  it("reads a malformed or hostile record as empty", async () => {
    await fs.mkdir(path.join(dir, "state"), { recursive: true });
    const file = path.join(dir, "state", "main-chat-links.json");
    for (const body of [
      "{not json",
      JSON.stringify({ version: 2, links: [] }),
      JSON.stringify({ version: 1, links: "nope" }),
      JSON.stringify({ version: 1, links: [null, 7, { sessionKey: MAIN_KEY }] }),
    ]) {
      await fs.writeFile(file, body, "utf-8");
      expect(listUnlinkedMainChatLinks(configWith())).toEqual([]);
    }
  });

  it("never throws when the record cannot be written", async () => {
    // The state dir is a file, so nothing can be created under it.
    await fs.writeFile(path.join(dir, "state"), "", "utf-8");

    expect(recordMainChatLinks(configWith([pin()]))).toBe(0);
  });
});
