import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createChatKickoffSessionKey,
  navigateToChatKickoff,
  resolveChatKickoffAutoSend,
} from "@/lib/chatKickoff";
import { HIDDEN_KICKOFF_PREFIX } from "@/lib/hiddenKickoff";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("chat kickoff navigation", () => {
  it("mints a fresh explicit session for the requested agent", () => {
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(
      "11111111-1111-4111-8111-111111111111",
    );

    expect(createChatKickoffSessionKey("main")).toBe(
      "agent:main:aa:11111111-1111-4111-8111-111111111111",
    );
  });

  it("navigates an already assigned session with a hidden kickoff", () => {
    const navigate = vi.fn();
    const sessionKey = "agent:main:aa:22222222-2222-4222-8222-222222222222";

    navigateToChatKickoff(navigate, "Load setup-project.", "main", {
      sessionKey,
      hidden: true,
    });

    expect(navigate).toHaveBeenCalledWith(
      "/chat/agent/main/aa/22222222-2222-4222-8222-222222222222",
      {
        state: {
          kickoff: {
            text: "Load setup-project.",
            hidden: true,
          },
        },
      },
    );
    expect(
      resolveChatKickoffAutoSend({
        kickoff: { text: "Load setup-project.", hidden: true },
      }),
    ).toEqual({
      text: `${HIDDEN_KICKOFF_PREFIX} Load setup-project.`,
      suppressPreview: true,
      onlyWhenEmpty: true,
    });
  });

  it("keeps ordinary kickoff messages visible", () => {
    expect(
      resolveChatKickoffAutoSend({ kickoff: { text: "Open this alert." } }),
    ).toEqual({
      text: "Open this alert.",
      displayText: "Open this alert.",
      onlyWhenEmpty: true,
    });
  });
});
