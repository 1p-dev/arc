import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addChannelAllowFromStoreEntry,
  readChannelAllowFromStore,
  setChannelAllowFromLabel,
} from "../../pairing/pairing-store.js";
import { channelAllowHandlers } from "./channel-allow.js";

// No channel plugins load in a unit test; Telegram stands for one that takes pairing.
vi.mock("../../channels/plugins/pairing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/pairing.js")>()),
  resolvePairingChannel: (raw: unknown) => {
    if (raw !== "telegram") {
      throw new Error(`Invalid channel: ${String(raw)}`);
    }
    return "telegram";
  },
}));

const account = vi.hoisted(() => ({ policy: "pairing", allowFrom: [] as Array<string | number> }));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/index.js")>()),
  getChannelPlugin: () => ({
    config: { listAccountIds: () => ["default"], resolveAccount: () => account },
    security: {
      resolveDmPolicy: () => ({ ...account, normalizeEntry: (raw: string) => raw.replace(/^(telegram|tg):/i, "") }),
    },
  }),
}));

describe("who may message a bot, as the page lists and removes them", () => {
  let root: string;
  let saved: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "channel-allow-"));
    saved = process.env.PLAYER_ONE_STATE_DIR;
    Object.assign(account, { policy: "pairing", allowFrom: [] });
    process.env.PLAYER_ONE_STATE_DIR = root;
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = saved;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const call = async (method: keyof typeof channelAllowHandlers, params: Record<string, unknown>) => {
    const respond = vi.fn();
    await channelAllowHandlers[method]({ params, respond } as never);
    return respond.mock.calls[0] as [boolean, Record<string, unknown> | undefined, unknown];
  };

  it("lists the approved senders with the name recorded on approval, and a bare id without one", async () => {
    await addChannelAllowFromStoreEntry({ channel: "telegram", entry: "111", accountId: "default" });
    await addChannelAllowFromStoreEntry({ channel: "telegram", entry: "222", accountId: "default" });
    await setChannelAllowFromLabel({ channel: "telegram", entry: "111", label: "@alex", accountId: "default" });
    const [ok, payload, error] = await call("channel.allow.list", { channel: "telegram" });
    expect(error).toBeUndefined();
    expect(ok).toBe(true);
    expect(payload?.entries).toEqual([{ id: "111", label: "@alex" }, { id: "222" }]);
  });

  it("lists the settings' own senders, not the pairing store's, while the account takes only its allowlist", async () => {
    await addChannelAllowFromStoreEntry({ channel: "telegram", entry: "111", accountId: "default" });
    await addChannelAllowFromStoreEntry({ channel: "telegram", entry: "222", accountId: "default" });
    await setChannelAllowFromLabel({ channel: "telegram", entry: "111", label: "@alex", accountId: "default" });
    Object.assign(account, { policy: "allowlist", allowFrom: ["tg:111", 111] });
    const [, listed] = await call("channel.allow.list", { channel: "telegram", accountId: "default" });
    expect(listed?.entries).toEqual([{ id: "111", label: "@alex", fromSettings: true }]);
    expect(listed).not.toHaveProperty("anyone");
  });

  it("says anyone may message an account whose allowlist holds the wildcard, beside the senders it names", async () => {
    Object.assign(account, { policy: "allowlist", allowFrom: ["*", 111] });
    const [, listed] = await call("channel.allow.list", { channel: "telegram", accountId: "default" });
    expect(listed).toMatchObject({ anyone: true, entries: [{ id: "111", fromSettings: true }] });
  });

  it("removes a sender, from the legacy unscoped list too, and forgets their name", async () => {
    await addChannelAllowFromStoreEntry({ channel: "telegram", entry: "111", accountId: "default" });
    await addChannelAllowFromStoreEntry({ channel: "telegram", entry: "111" });
    await setChannelAllowFromLabel({ channel: "telegram", entry: "111", label: "@alex", accountId: "default" });
    const [ok, payload] = await call("channel.allow.remove", { channel: "telegram", id: "111" });
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ removed: true });
    await expect(readChannelAllowFromStore("telegram", process.env, "default")).resolves.toEqual([]);
    const [, listed] = await call("channel.allow.list", { channel: "telegram" });
    expect(listed?.entries).toEqual([]);
  });

  it("refuses a channel with no pairing, and a removal with no id", async () => {
    const [okChannel] = await call("channel.allow.list", { channel: "no-such-channel" });
    expect(okChannel).toBe(false);
    const [okId] = await call("channel.allow.remove", { channel: "telegram" });
    expect(okId).toBe(false);
  });
});
