import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EasyConfig } from "../config/config.js";

type TestWriteOptions = { baseline: string };
type TestSnapshotRead = {
  snapshot: { valid: boolean; resolved: EasyConfig };
  writeOptions: TestWriteOptions;
};

const writeConfigFileMock = vi.hoisted(() => vi.fn<(cfg: unknown, options?: unknown) => Promise<void>>(async () => {}));
const readForWriteMock = vi.hoisted(() =>
  vi.fn<() => Promise<TestSnapshotRead>>(async () => ({
    snapshot: { valid: true, resolved: {} as EasyConfig },
    writeOptions: { baseline: "test" },
  })),
);

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  readConfigFileSnapshotForWrite: readForWriteMock,
  writeConfigFile: writeConfigFileMock,
}));

const { runLegacyDeliveryLinkSweep } = await import("./legacy-dm-link-sweep.js");
const { listUnlinkedMainChatLinks, recordMainChatLinks } = await import("./main-chat-links.js");

const MAIN_KEY = "agent:main:main";
const MARKER = { lastChannel: "telegram", lastTo: "telegram:555000123", lastAccountId: "main" };

describe("runLegacyDeliveryLinkSweep", () => {
  let storePath: string;
  let cfg: EasyConfig;

  async function writeStore(store: Record<string, unknown>) {
    await fs.writeFile(storePath, JSON.stringify(store), "utf-8");
  }

  function configWith(extra: Partial<EasyConfig> = {}): EasyConfig {
    return {
      session: { store: storePath },
      agents: { list: [{ id: "main" }] },
      ...extra,
    } as EasyConfig;
  }

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "legacy-link-sweep-"));
    storePath = path.join(dir, "sessions.json");
    cfg = configWith();
    writeConfigFileMock.mockClear();
    readForWriteMock.mockClear();
    readForWriteMock.mockResolvedValue({
      snapshot: { valid: true, resolved: {} as EasyConfig },
      writeOptions: { baseline: "test" },
    });
    vi.stubEnv("EASY_STATE_DIR", path.join(dir, "state"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("records the legacy channel link as a delivery binding", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });

    const summary = await runLegacyDeliveryLinkSweep({ cfg });

    expect(summary.written).toBe(1);
    const written = writeConfigFileMock.mock.calls[0]?.[0] as EasyConfig | undefined;
    expect(written?.bindings).toEqual([
      expect.objectContaining({
        type: "delivery",
        sessionKey: MAIN_KEY,
        destination: { channel: "telegram", accountId: "main", to: "555000123" },
      }),
    ]);
  });

  it("forwards the write baseline so a concurrent writer is detected (#439)", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });

    await runLegacyDeliveryLinkSweep({ cfg });

    expect(writeConfigFileMock.mock.calls[0]?.[1]).toEqual({ baseline: "test" });
  });

  it("is idempotent: a recorded link is not written twice", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });
    cfg = configWith({
      bindings: [
        {
          type: "delivery",
          sessionKey: MAIN_KEY,
          destination: { channel: "telegram", accountId: "main", to: "555000123" },
        },
      ],
    } as Partial<EasyConfig>);

    const summary = await runLegacyDeliveryLinkSweep({ cfg });

    expect(summary.written).toBe(0);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("declines once the sender already has their own session", async () => {
    await writeStore({
      [MAIN_KEY]: MARKER,
      "agent:main:telegram:main:direct:555000123": { updatedAt: Date.now() },
    });

    const summary = await runLegacyDeliveryLinkSweep({ cfg });

    expect(summary.written).toBe(0);
    expect(summary.skipped[0]?.reason).toContain("own session");
  });

  /**
   * The marker is last-write-wins, so on a chat several people used it names only the
   * most recent. Pinning that would show them everyone else's history -- the leak #437
   * closed -- so any other sender on the channel is enough to decline.
   */
  it("declines when another sender on the channel suggests main was shared", async () => {
    await writeStore({
      [MAIN_KEY]: MARKER,
      "agent:main:telegram:main:direct:someone-else": { updatedAt: Date.now() },
    });

    const summary = await runLegacyDeliveryLinkSweep({ cfg });

    expect(summary.written).toBe(0);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("does nothing when the main session carries no marker", async () => {
    await writeStore({ [MAIN_KEY]: { updatedAt: Date.now() } });

    const summary = await runLegacyDeliveryLinkSweep({ cfg });

    expect(summary.written).toBe(0);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("refuses to write against an invalid config", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });
    readForWriteMock.mockResolvedValue({
      snapshot: { valid: false, resolved: {} as EasyConfig },
      writeOptions: { baseline: "test" },
    });

    const summary = await runLegacyDeliveryLinkSweep({ cfg });

    expect(summary.written).toBe(0);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expect(summary.failed).toContain("invalid");
  });

  /**
   * A boot must survive this. Continuity is a convenience and the runtime probe still
   * covers these conversations, so a failure reports itself and returns.
   */
  it("never throws, whatever the write does", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });
    writeConfigFileMock.mockRejectedValueOnce(new Error("disk on fire"));

    const summary = await runLegacyDeliveryLinkSweep({ cfg });

    expect(summary.written).toBe(0);
    expect(summary.failed).toContain("disk on fire");
  });

  it("never throws when the session store is missing entirely", async () => {
    const summary = await runLegacyDeliveryLinkSweep({
      cfg: { session: { store: "/nonexistent/sessions.json" } } as EasyConfig,
    });

    expect(summary.written).toBe(0);
  });

  /**
   * The sweep cannot tell an unlinked peer from an upgraded one: both leave a main
   * chat whose record names the peer and no binding. Before this it re-pinned the
   * peer at every boot, so an operator's unlink lasted only until the next restart.
   */
  it("never re-pins a peer the operator unlinked from the main chat", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });
    recordMainChatLinks(
      configWith({
        bindings: [
          {
            type: "delivery",
            sessionKey: MAIN_KEY,
            destination: { channel: "telegram", accountId: "main", to: "555000123" },
          },
        ],
      } as Partial<EasyConfig>),
    );

    const summary = await runLegacyDeliveryLinkSweep({ cfg });

    expect(summary.written).toBe(0);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expect(summary.skipped[0]?.reason).toContain("unlinked");
  });

  it("remembers the link it records, so removing it later sticks", async () => {
    await writeStore({ [MAIN_KEY]: MARKER });

    await runLegacyDeliveryLinkSweep({ cfg });

    expect(listUnlinkedMainChatLinks(cfg)).toEqual([
      { sessionKey: MAIN_KEY, channel: "telegram", accountId: "main", peerId: "555000123" },
    ]);
  });
});
