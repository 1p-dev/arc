import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { whatsappPlugin } from "./channel.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createWhatsAppAccountFixture() {
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-whatsapp-channel-"));
  tempDirs.push(authDir);
  const cfg = {
    channels: {
      whatsapp: {
        accounts: {
          default: { authDir },
        },
      },
    },
  } as never;
  return {
    authDir,
    cfg,
    account: whatsappPlugin.config.resolveAccount(cfg, "default"),
  };
}

describe("whatsappPlugin configured state", () => {
  it("does not treat a configured auth directory as linked without credentials", async () => {
    const { account, cfg } = createWhatsAppAccountFixture();

    expect(whatsappPlugin.config.describeAccount?.(account, cfg)).toMatchObject({
      configured: false,
      linked: false,
    });
    await expect(
      whatsappPlugin.status?.buildAccountSnapshot?.({ account, cfg, runtime: undefined }),
    ).resolves.toMatchObject({ configured: false, linked: false });
  });

  it("reports both descriptor and async status as configured when credentials exist", async () => {
    const { account, authDir, cfg } = createWhatsAppAccountFixture();
    fs.writeFileSync(path.join(authDir, "creds.json"), JSON.stringify({ me: {} }));

    expect(whatsappPlugin.config.describeAccount?.(account, cfg)).toMatchObject({
      configured: true,
      linked: true,
    });
    await expect(
      whatsappPlugin.status?.buildAccountSnapshot?.({ account, cfg, runtime: undefined }),
    ).resolves.toMatchObject({ configured: true, linked: true });
  });
});

describe("whatsappPlugin heartbeat", () => {
  it("checks the active listener for the resolved account", async () => {
    const hasActiveWebListener = vi.fn((accountId?: string | null) => accountId === "work");
    const checkReady = whatsappPlugin.heartbeat?.checkReady;
    if (!checkReady) {
      throw new Error("whatsapp heartbeat checkReady is unavailable");
    }

    await expect(
      checkReady({
        cfg: {
          channels: {
            whatsapp: {
              accounts: {
                work: { authDir: "/tmp/whatsapp-work" },
              },
            },
          },
        } as never,
        accountId: "work",
        deps: {
          webAuthExists: async () => true,
          hasActiveWebListener,
        },
      }),
    ).resolves.toEqual({ ok: true, reason: "ok" });
    expect(hasActiveWebListener).toHaveBeenCalledWith("work");
  });
});

describe("whatsappPlugin outbound sendMedia", () => {
  it("forwards mediaLocalRoots to sendMessageWhatsApp", async () => {
    const sendWhatsApp = vi.fn(async () => ({
      messageId: "msg-1",
      toJid: "15551234567@s.whatsapp.net",
    }));
    const mediaLocalRoots = ["/tmp/workspace"];

    const outbound = whatsappPlugin.outbound;
    if (!outbound?.sendMedia) {
      throw new Error("whatsapp outbound sendMedia is unavailable");
    }

    const result = await outbound.sendMedia({
      cfg: {} as never,
      to: "whatsapp:+15551234567",
      text: "photo",
      mediaUrl: "/tmp/workspace/photo.png",
      mediaLocalRoots,
      accountId: "default",
      deps: { sendWhatsApp },
      gifPlayback: false,
    });

    expect(sendWhatsApp).toHaveBeenCalledWith(
      "whatsapp:+15551234567",
      "photo",
      expect.objectContaining({
        verbose: false,
        mediaUrl: "/tmp/workspace/photo.png",
        mediaLocalRoots,
        accountId: "default",
        gifPlayback: false,
      }),
    );
    expect(result).toMatchObject({ channel: "whatsapp", messageId: "msg-1" });
  });
});
