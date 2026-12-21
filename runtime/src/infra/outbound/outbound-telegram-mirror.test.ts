/**
 * Real-data end-to-end mirror test (T-1210):
 * Main sends through a Telegram bot account bound to a sandboxed agent using an
 * `@username` target. The mirrored assistant line must land in that sandboxed
 * agent's real transcript under the configured session store, keyed identically
 * to the peer's inbound messages (numeric chat/sender ID), with no bogus
 * `@username` session row left behind.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTelegramDirectPeerId } from "../../../extensions/telegram/api.js";
import { jsonResult } from "../../agents/tools/common.js";
import type { ChannelPlugin } from "../../channels/plugins/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { getSessionEntry, resolveStorePath } from "../../config/sessions.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { resolveAgentRoute } from "../../routing/resolve-route.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { runMessageAction } from "./message-action-runner.js";

describe("outbound Telegram mirror for sandboxed bound agent (T-1210)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1210-telegram-mirror-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeConfig(storeTemplate: string): PlayerOneConfig {
    return {
      session: {
        store: storeTemplate,
      },
      agents: {
        list: [
          { id: "main", default: true },
          {
            id: "local-dev-assistant",
            sandbox: {
              mode: "all",
              scope: "agent",
              workspaceAccess: "rw",
            },
          },
        ],
      },
      bindings: [
        {
          agentId: "local-dev-assistant",
          match: {
            channel: "telegram",
            accountId: "local-sage",
          },
        },
      ],
      channels: {
        telegram: {
          accounts: {
            "local-sage": {
              botToken: "telegram-test",
            },
          },
        },
      },
    } as unknown as PlayerOneConfig;
  }

  function registerTelegramSendPlugin(resolvedNumericChatId: string) {
    const handleAction = vi.fn(async () =>
      jsonResult({
        ok: true,
        messageId: "78",
        chatId: resolvedNumericChatId,
      }),
    );
    const telegramPlugin: ChannelPlugin = {
      id: "telegram",
      meta: {
        id: "telegram",
        label: "Telegram",
        selectionLabel: "Telegram",
        docsPath: "/channels/telegram",
        blurb: "Telegram test plugin",
      },
      capabilities: { chatTypes: ["direct", "group"] },
      config: {
        listAccountIds: (cfg) => Object.keys(cfg.channels?.telegram?.accounts ?? {}),
        resolveAccount: (cfg, accountId) =>
          (cfg.channels?.telegram?.accounts as Record<string, unknown> | undefined)?.[accountId ?? "default"] ?? {},
        isConfigured: () => true,
      },
      messaging: {
        normalizeTarget: (raw) => raw.trim(),
        targetResolver: {
          looksLikeId: (raw) => /^(?:telegram:|tg:)?(?:-?\d+|@[a-zA-Z0-9_]+)$/i.test(raw.trim()),
          hint: "<chatId>",
        },
      },
      actions: {
        describeMessageTool: () => ({ actions: ["send"] }),
        handleAction,
      },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]));
    return { handleAction };
  }

  it("mirrors main's @username send into the sandboxed agent's numeric peer session, matching inbound routing", async () => {
    const ninaNumericId = "555000124";
    const storeTemplate = path.join(tmpDir, "agents", "{agentId}", "sessions", "sessions.json");
    const cfg = makeConfig(storeTemplate);
    const { handleAction } = registerTelegramSendPlugin(ninaNumericId);

    const inboundPeerId = resolveTelegramDirectPeerId({ chatId: ninaNumericId, senderId: ninaNumericId });
    const inboundRoute = resolveAgentRoute({
      cfg,
      channel: "telegram",
      accountId: "local-sage",
      peer: { kind: "direct", id: inboundPeerId },
    });
    expect(inboundRoute.agentId).toBe("local-dev-assistant");
    expect(inboundRoute.sessionKey).toBe(`agent:local-dev-assistant:telegram:local-sage:direct:${ninaNumericId}`);

    const sendResult = await runMessageAction({
      cfg,
      action: "send",
      params: {
        channel: "telegram",
        accountId: "local-sage",
        target: "@nina_tester",
        message: "Hi Nina, your new build is ready.",
      },
      agentId: "main",
      sessionKey: "agent:main:main",
    });

    expect(sendResult.kind).toBe("send");
    expect(sendResult.handledBy).toBe("plugin");
    expect(handleAction).toHaveBeenCalledTimes(1);

    const sandboxStorePath = resolveStorePath(cfg.session?.store, { agentId: "local-dev-assistant" });
    const peerEntry = getSessionEntry(sandboxStorePath, inboundRoute.sessionKey);
    expect(peerEntry?.sessionId).toMatch(/\S/);
    expect(peerEntry?.sessionFile).toBeTruthy();

    // No bogus @username session row was created.
    expect(
      getSessionEntry(sandboxStorePath, "agent:local-dev-assistant:telegram:local-sage:direct:@nina_tester"),
    ).toBeUndefined();

    // The mirrored assistant line is in the sandboxed agent's real transcript JSONL.
    const rawLines = fs
      .readFileSync(peerEntry!.sessionFile!, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const mirrored = rawLines.find(
      (row) =>
        row.type === "message" &&
        typeof row.message === "object" &&
        row.message !== null &&
        (row.message as { model?: string }).model === "delivery-mirror",
    );
    expect(mirrored).toBeDefined();
    expect(mirrored?.message).toMatchObject({
      role: "assistant",
      provider: "player-one",
      model: "delivery-mirror",
      content: [{ type: "text", text: "Hi Nina, your new build is ready." }],
    });
  });

  it("mirrors to the bound sandboxed agent even when caller omits agentId and sessionKey", async () => {
    const ninaNumericId = "555000124";
    const storeTemplate = path.join(tmpDir, "agents", "{agentId}", "sessions", "sessions.json");
    const cfg = makeConfig(storeTemplate);
    registerTelegramSendPlugin(ninaNumericId);

    await runMessageAction({
      cfg,
      action: "send",
      params: {
        channel: "telegram",
        accountId: "local-sage",
        target: "@nina_tester",
        message: "Follow-up without caller agentId.",
      },
    });

    const expectedKey = `agent:local-dev-assistant:telegram:local-sage:direct:${ninaNumericId}`;
    const sandboxStorePath = resolveStorePath(cfg.session?.store, { agentId: "local-dev-assistant" });
    const peerEntry = getSessionEntry(sandboxStorePath, expectedKey);
    expect(peerEntry?.sessionFile).toBeTruthy();
    const transcript = fs.readFileSync(peerEntry!.sessionFile!, "utf-8");
    expect(transcript).toContain("Follow-up without caller agentId.");
  });
});
