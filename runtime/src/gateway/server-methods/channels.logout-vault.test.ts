import { afterEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/io.js";
import { logoutChannelAccount } from "./channels.js";

/** A plugin that resolves its token strictly, as Telegram does: a Vault reference on disk throws. */
function strictPlugin(logoutAccount = vi.fn(async () => ({ cleared: true, loggedOut: true }))) {
  return {
    logoutAccount,
    plugin: {
      id: "telegram",
      config: {
        listAccountIds: () => ["default"],
        resolveAccount: (cfg: { channels?: { telegram?: { botToken?: unknown } } }) => {
          const token = cfg.channels?.telegram?.botToken; // secret-scan-ok: a test fixture
          if (typeof token !== "string") {
            throw new Error('channels.telegram.botToken: unresolved SecretRef "vault:player-one:item-1".');
          }
          return { accountId: "default", token };
        },
      },
      gateway: { logoutAccount },
    } as never,
  };
}

const onDisk = { channels: { telegram: { botToken: { source: "vault", provider: "player-one", id: "item-1" } } } };
const context = () => ({ stopChannel: vi.fn(async () => undefined), markChannelLoggedOut: vi.fn() });

describe("disconnecting a channel whose token lives in Vault", () => {
  afterEach(() => clearRuntimeConfigSnapshot());

  it("takes the account from the runtime snapshot, and logs out against the file", async () => {
    setRuntimeConfigSnapshot({ channels: { telegram: { botToken: "123:resolved" } } } as never); // secret-scan-ok: fixture
    const { plugin, logoutAccount } = strictPlugin();
    const ctx = context();
    await expect(
      logoutChannelAccount({ channelId: "telegram" as never, cfg: onDisk as never, context: ctx, plugin }),
    ).resolves.toMatchObject({ cleared: true });
    expect(ctx.stopChannel).toHaveBeenCalledWith("telegram", "default");
    expect(logoutAccount).toHaveBeenCalledWith(
      expect.objectContaining({ cfg: onDisk, account: expect.objectContaining({ token: "123:resolved" }) }), // secret-scan-ok: a test fixture
    );
    expect(ctx.markChannelLoggedOut).toHaveBeenCalledWith("telegram", true, "default");
  });

  it("still says why when there is no runtime snapshot to ask", async () => {
    const { plugin } = strictPlugin();
    await expect(
      logoutChannelAccount({ channelId: "telegram" as never, cfg: onDisk as never, context: context(), plugin }),
    ).rejects.toThrow(/unresolved SecretRef/);
  });
});
