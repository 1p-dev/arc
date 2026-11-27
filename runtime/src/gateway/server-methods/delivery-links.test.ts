import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";

const writeConfigFileMock = vi.hoisted(() => vi.fn<(cfg: unknown, options?: unknown) => Promise<void>>(async () => {}));
const readForWriteMock = vi.hoisted(() => vi.fn());

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  readConfigFileSnapshotForWrite: readForWriteMock,
  writeConfigFile: writeConfigFileMock,
}));

vi.mock("../../config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/mutate.js")>();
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

const { SessionStore } = await import("../../config/sessions.js");
const { isMainChatSenderUnlinked } = await import("../../routing/main-chat-links.js");
const { ADMIN_SCOPE, resolveRequiredOperatorScopeForMethod } = await import("../method-scopes.js");
const { deliveryLinkHandlers } = await import("./delivery-links.js");

const MAIN_KEY = "agent:main:main";

describe("config.delivery.unpin", () => {
  let storePath: string;

  async function call(params: Record<string, unknown>) {
    const respond = vi.fn();
    await deliveryLinkHandlers["config.delivery.unpin"]?.({
      params,
      respond,
      client: null,
      context: { logGateway: { info: vi.fn(), warn: vi.fn() } },
    } as never);
    return respond.mock.calls[0] as [boolean, Record<string, unknown> | undefined, { message?: string } | undefined];
  }

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-unpin-rpc-"));
    storePath = path.join(dir, "sessions.json");
    await fs.writeFile(
      storePath,
      JSON.stringify({
        [MAIN_KEY]: { updatedAt: 5, lastChannel: "telegram", lastTo: "telegram:555000123", lastAccountId: "bot-a" },
      }),
      "utf-8",
    );
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(dir, "state"));
    writeConfigFileMock.mockReset();
    writeConfigFileMock.mockResolvedValue(undefined);
    readForWriteMock.mockResolvedValue({
      snapshot: {
        valid: true,
        resolved: {
          session: { store: storePath },
          bindings: [
            {
              type: "delivery",
              sessionKey: MAIN_KEY,
              destination: { channel: "telegram", accountId: "bot-a", to: "555000123" },
            },
          ],
        } as PlayerOneConfig,
      },
      writeOptions: { baseline: "test" },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("needs the admin scope, like every config write", () => {
    expect(resolveRequiredOperatorScopeForMethod("config.delivery.unpin")).toBe(ADMIN_SCOPE);
  });

  it("removes the binding, records the unlink and clears the main chat's record at once", async () => {
    const [ok, result] = await call({ sessionKey: MAIN_KEY, acknowledged_skills_loaded: true });

    expect(ok).toBe(true);
    expect(result).toMatchObject({
      action: "removed",
      unlinked: [{ channel: "telegram", accountId: "bot-a", to: "555000123" }],
    });
    expect((writeConfigFileMock.mock.calls[0]?.[0] as PlayerOneConfig | undefined)?.bindings).toEqual([]);
    expect(
      isMainChatSenderUnlinked({ sessionKey: MAIN_KEY, channel: "telegram", accountId: "bot-a", peerId: "555000123" }),
    ).toBe(true);
    const main = SessionStore.get(storePath, MAIN_KEY);
    expect(main?.lastTo).toBeUndefined();
    expect(main?.updatedAt).toBe(5);
  });

  it("refuses a call without a session key", async () => {
    for (const params of [{}, { sessionKey: "" }, { sessionKey: 7 }, { sessionKey: "x".repeat(600) }]) {
      const [ok] = await call(params);
      expect(ok).toBe(false);
    }
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("reports an invalid config without writing", async () => {
    readForWriteMock.mockResolvedValue({
      snapshot: { valid: false, resolved: {} },
      writeOptions: { baseline: "test" },
    });

    const [ok] = await call({ sessionKey: MAIN_KEY, acknowledged_skills_loaded: true });

    expect(ok).toBe(false);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("refuses a caller that has not loaded the config-safety skills, like config.patch", async () => {
    for (const ack of [undefined, false, "true"]) {
      const [ok, , error] = await call({ sessionKey: MAIN_KEY, acknowledged_skills_loaded: ack });
      expect(ok).toBe(false);
      expect(error?.message).toContain("acknowledged_skills_loaded");
    }
    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expect(
      isMainChatSenderUnlinked({ sessionKey: MAIN_KEY, channel: "telegram", accountId: "bot-a", peerId: "555000123" }),
    ).toBe(false);
  });
});
