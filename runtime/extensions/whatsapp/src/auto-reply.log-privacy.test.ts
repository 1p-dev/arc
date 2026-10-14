import "./test-helpers.js";
import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../src/config/config.js";
import { captureVerboseLogs } from "../../../test/helpers/extensions/log-capture.js";
import { monitorWebChannelWithCapture } from "./auto-reply.broadcast-groups.test-harness.js";
import {
  installWebAutoReplyTestHomeHooks,
  installWebAutoReplyUnitTestHooks,
  resetLoadConfigMock,
  sendWebDirectInboundMessage,
  sendWebGroupInboundMessage,
  setLoadConfigMock,
} from "./auto-reply.test-harness.js";

installWebAutoReplyTestHomeHooks();

const SENTINEL = "SENTINEL-whatsapp-content";

describe("whatsapp logging never carries message content", () => {
  installWebAutoReplyUnitTestHooks();

  it("logs a direct message and its reply by ids and sizes only, with verbose logging on", async () => {
    setLoadConfigMock({ channels: { whatsapp: { allowFrom: ["*"] } } } satisfies PlayerOneConfig);
    const resolver = vi.fn().mockResolvedValue({ text: `${SENTINEL} reply` });
    const capture = captureVerboseLogs();
    try {
      const { spies, onMessage } = await monitorWebChannelWithCapture(resolver);
      await sendWebDirectInboundMessage({
        onMessage,
        spies,
        id: "m1",
        from: "+1000",
        to: "+2000",
        body: `${SENTINEL} body`,
      });

      expect(resolver).toHaveBeenCalledTimes(1);
      expect(spies.reply).toHaveBeenCalledWith(`${SENTINEL} reply`);
      const logged = capture.text();
      // Controls: the inbound and outbound lines were written, so the absence below means something.
      expect(logged).toContain("inbound web message");
      expect(logged).toContain("auto-reply sent (text)");
      expect(logged).not.toContain(SENTINEL);
    } finally {
      capture.restore();
      resetLoadConfigMock();
    }
  });

  it("logs a group message kept for context without its text or the sender's name", async () => {
    setLoadConfigMock({
      channels: { whatsapp: { allowFrom: ["*"], groupPolicy: "open" } },
    } satisfies PlayerOneConfig);
    const resolver = vi.fn().mockResolvedValue({ text: "ok" });
    const capture = captureVerboseLogs();
    try {
      const { spies, onMessage } = await monitorWebChannelWithCapture(resolver);
      await sendWebGroupInboundMessage({
        onMessage,
        spies,
        body: `${SENTINEL} group chatter`,
        id: "g1",
        senderE164: "+111",
        senderName: `${SENTINEL} Alice`,
        selfE164: "+999",
      });

      expect(resolver).not.toHaveBeenCalled();
      const logged = capture.text();
      expect(logged).toContain("Group message stored for context");
      expect(logged).not.toContain(SENTINEL);
    } finally {
      capture.restore();
      resetLoadConfigMock();
    }
  });
});
