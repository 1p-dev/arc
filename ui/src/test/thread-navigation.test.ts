/** @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import {
  deriveThreadNavigationVisibility,
  findCurrentAssistantReplyId,
  findThreadMessageElement,
  getThreadMessageScrollTop,
  type ThreadNavigationMetrics,
} from "@/components/assistant-ui/thread/thread-navigation";

const baseMetrics: ThreadNavigationMetrics = {
  scrollTop: 1_000,
  scrollHeight: 2_000,
  viewportTop: 100,
  viewportHeight: 500,
  replyTop: -200,
  replyBottom: 800,
  replyHeight: 1_000,
};

describe("thread navigation", () => {
  it("targets the latest assistant reply when it follows the user turn", () => {
    expect(
      findCurrentAssistantReplyId([
        { id: "prompt", role: "user" },
        { id: "reply", role: "assistant" },
      ]),
    ).toBe("reply");
  });

  it("drops the reply target when a newer user prompt is last", () => {
    expect(
      findCurrentAssistantReplyId([
        { id: "reply", role: "assistant" },
        { id: "next-prompt", role: "user" },
      ]),
    ).toBeNull();
  });

  it("does not cross a newer user prompt when a system notice trails it", () => {
    expect(
      findCurrentAssistantReplyId([
        { id: "reply", role: "assistant" },
        { id: "next-prompt", role: "user" },
        { id: "notice", role: "system" },
      ]),
    ).toBeNull();
  });

  it("shows the start control while the latest long reply crosses the viewport", () => {
    expect(deriveThreadNavigationVisibility(baseMetrics, 300)).toEqual({
      nearBottom: false,
      startOfReplyVisible: true,
    });
  });

  it("hides the start control for short replies", () => {
    expect(
      deriveThreadNavigationVisibility(
        { ...baseMetrics, replyHeight: baseMetrics.viewportHeight - 1 },
        300,
      ).startOfReplyVisible,
    ).toBe(false);
  });

  it("hides the start control when the reply start is already visible", () => {
    expect(
      deriveThreadNavigationVisibility(
        { ...baseMetrics, replyTop: baseMetrics.viewportTop - 12 },
        300,
      ).startOfReplyVisible,
    ).toBe(false);
  });

  it("hides the start control after the reply has passed above the viewport", () => {
    expect(
      deriveThreadNavigationVisibility(
        { ...baseMetrics, replyBottom: baseMetrics.viewportTop + 12 },
        300,
      ).startOfReplyVisible,
    ).toBe(false);
  });

  it("uses the same threshold as the bottom-follow control", () => {
    expect(
      deriveThreadNavigationVisibility(
        { ...baseMetrics, scrollTop: 1_250 },
        300,
      ).nearBottom,
    ).toBe(true);
  });

  it("finds opaque message IDs without CSS escaping", () => {
    const viewport = document.createElement("div");
    const message = document.createElement("article");
    message.dataset.messageId = 'assistant:reply/with[characters]"';
    viewport.append(message);

    expect(findThreadMessageElement(viewport, message.dataset.messageId)).toBe(message);
  });

  it("calculates a scroll target with a small top gap and clamps at zero", () => {
    expect(
      getThreadMessageScrollTop({
        currentScrollTop: 900,
        viewportTop: 100,
        messageTop: -200,
      }),
    ).toBe(584);
    expect(
      getThreadMessageScrollTop({
        currentScrollTop: 5,
        viewportTop: 100,
        messageTop: 80,
      }),
    ).toBe(0);
  });
});
