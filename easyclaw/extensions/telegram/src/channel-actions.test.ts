import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../src/config/config.js";
import { withEnv } from "../../../test/helpers/extensions/env.js";
import { telegramMessageActions, telegramMessageActionRuntime } from "./channel-actions.js";

const envRef = (id: string) => ({ source: "env", provider: "default", id }) as const;
const asConfig = (value: unknown): OpenClawConfig => value as OpenClawConfig;

function createDisabledSecretRefConfig(source: "account" | "inherited"): OpenClawConfig {
  return asConfig({
    channels: {
      telegram: {
        ...(source === "inherited" ? { botToken: envRef("INACTIVE_TOP_LEVEL_TOKEN") } : {}),
        accounts: {
          disabled: {
            enabled: false,
            ...(source === "account" ? { botToken: envRef("INACTIVE_ACCOUNT_TOKEN") } : {}),
          },
          work: { botToken: "tok-work" },
        },
      },
    },
  });
}

const handleTelegramActionMock = vi.hoisted(() => vi.fn());
const originalHandleTelegramAction = telegramMessageActionRuntime.handleTelegramAction;

describe("telegramMessageActions", () => {
  beforeEach(() => {
    handleTelegramActionMock.mockReset().mockResolvedValue({
      ok: true,
      content: [],
      details: {},
    });
    telegramMessageActionRuntime.handleTelegramAction = (...args) =>
      handleTelegramActionMock(...args);
  });

  afterEach(() => {
    telegramMessageActionRuntime.handleTelegramAction = originalHandleTelegramAction;
  });

  it.each(["account", "inherited"] as const)(
    "discovers actions without resolving a disabled %s SecretRef",
    (source) => {
      withEnv({ TELEGRAM_BOT_TOKEN: "" }, () => {
        const cfg = createDisabledSecretRefConfig(source);

        expect(() => telegramMessageActions.describeMessageTool?.({ cfg })).not.toThrow();
        expect(telegramMessageActions.describeMessageTool?.({ cfg })?.actions).toContain("send");
      });
    },
  );

  it("allows interactive-only sends", async () => {
    await telegramMessageActions.handleAction!({
      action: "send",
      params: {
        to: "123456",
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [{ label: "Approve", value: "approve", style: "success" }],
            },
          ],
        },
      },
      cfg: {} as never,
      accountId: "default",
      mediaLocalRoots: [],
    } as never);

    expect(handleTelegramActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "sendMessage",
        to: "123456",
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [{ label: "Approve", value: "approve", style: "success" }],
            },
          ],
        },
        accountId: "default",
      }),
      expect.anything(),
      expect.objectContaining({
        mediaLocalRoots: [],
      }),
    );
  });
});
