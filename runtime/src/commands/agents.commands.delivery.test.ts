import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const writeConfigFileMock = vi.hoisted(() => vi.fn<(cfg: unknown, options?: unknown) => Promise<void>>(async () => {}));
const readForWriteMock = vi.hoisted(() => vi.fn());

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  readConfigFileSnapshotForWrite: readForWriteMock,
  writeConfigFile: writeConfigFileMock,
}));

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

const { agentsPinDeliveryCommand, agentsUnpinDeliveryCommand } = await import("./agents.commands.delivery.js");
const { isMainChatSenderUnlinked, listMainChatUnlinks, recordMainChatUnlinks } =
  await import("../routing/main-chat-links.js");

const MAIN_KEY = "agent:main:main";
const sender = (peerId: string) => ({ sessionKey: MAIN_KEY, channel: "telegram", accountId: "bot-a", peerId });

describe("agents pin-delivery / unpin-delivery on a main chat", () => {
  const runtime = createTestRuntime();
  let storePath: string;

  const onDisk = (bindings: unknown[]) =>
    readForWriteMock.mockResolvedValue({
      snapshot: { valid: true, resolved: { session: { store: storePath }, bindings } as PlayerOneConfig },
      writeOptions: { baseline: "test" },
    });

  const pin = (to: string, sessionKey = MAIN_KEY) => ({
    type: "delivery",
    sessionKey,
    destination: { channel: "telegram", accountId: "bot-a", to },
  });

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agents-delivery-"));
    storePath = path.join(dir, "sessions.json");
    await fs.writeFile(storePath, JSON.stringify({}), "utf-8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(dir, "state"));
    writeConfigFileMock.mockReset();
    writeConfigFileMock.mockResolvedValue(undefined);
    readForWriteMock.mockReset();
    runtime.log.mockClear();
    runtime.error.mockClear();
    runtime.exit.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("unpin removes the binding and records the sender as unlinked", async () => {
    onDisk([pin("555000123")]);

    await agentsUnpinDeliveryCommand({ session: MAIN_KEY }, runtime as never);

    expect((writeConfigFileMock.mock.calls[0]?.[0] as PlayerOneConfig | undefined)?.bindings).toEqual([]);
    expect(isMainChatSenderUnlinked(sender("555000123"))).toBe(true);
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("unpin with no binding unlinks the sender the main chat names", async () => {
    await fs.writeFile(
      storePath,
      JSON.stringify({ [MAIN_KEY]: { lastChannel: "telegram", lastTo: "telegram:555000123", lastAccountId: "bot-a" } }),
      "utf-8",
    );
    onDisk([]);

    await agentsUnpinDeliveryCommand({ session: MAIN_KEY, json: true }, runtime as never);

    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expect(isMainChatSenderUnlinked(sender("555000123"))).toBe(true);
  });

  it("unpin on a chat with no binding and no record changes nothing", async () => {
    onDisk([]);

    await agentsUnpinDeliveryCommand({ session: MAIN_KEY }, runtime as never);

    expect(runtime.log).toHaveBeenCalledWith(`No delivery binding for ${MAIN_KEY}.`);
    expect(listMainChatUnlinks()).toEqual([]);
  });

  it("a pin that replaces the main chat's binding unlinks the replaced sender", async () => {
    onDisk([pin("555000123")]);

    await agentsPinDeliveryCommand(
      { session: MAIN_KEY, channel: "telegram", account: "bot-a", to: "42" },
      runtime as never,
    );

    expect(isMainChatSenderUnlinked(sender("555000123"))).toBe(true);
    expect(isMainChatSenderUnlinked(sender("42"))).toBe(false);
  });

  it("pinning a sender links them again", async () => {
    recordMainChatUnlinks([sender("555000123")]);
    onDisk([]);

    await agentsPinDeliveryCommand(
      { session: MAIN_KEY, channel: "telegram", account: "bot-a", to: "555000123" },
      runtime as never,
    );

    expect(isMainChatSenderUnlinked(sender("555000123"))).toBe(false);
  });

  it("a pin that loses the config race unlinks nobody", async () => {
    onDisk([pin("555000123")]);
    writeConfigFileMock.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "CONFIG_WRITE_CONFLICT" }));

    await agentsPinDeliveryCommand(
      { session: MAIN_KEY, channel: "telegram", account: "bot-a", to: "42" },
      runtime as never,
    );

    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(listMainChatUnlinks()).toEqual([]);
  });
});
