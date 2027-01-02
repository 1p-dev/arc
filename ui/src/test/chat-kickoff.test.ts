import { afterEach, describe, expect, it, vi } from "vitest";

import {
  consumeChatKickoffState,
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

  it("carries the skills a chat starts with into its first send, visible or hidden", () => {
    const navigate = vi.fn();
    const sessionKey = "agent:main:aa:33333333-3333-4333-8333-333333333333";
    navigateToChatKickoff(navigate, "Help me set up a decision model.", "main", {
      sessionKey,
      skills: ["decision-provider-setup"],
    });
    const state = navigate.mock.calls[0][1].state;
    expect(state).toEqual({
      kickoff: { text: "Help me set up a decision model.", skills: ["decision-provider-setup"] },
    });
    expect(resolveChatKickoffAutoSend(state)).toEqual({
      text: "Help me set up a decision model.",
      displayText: "Help me set up a decision model.",
      onlyWhenEmpty: true,
      sessionOverrides: { skills: ["decision-provider-setup"] },
    });
    expect(
      resolveChatKickoffAutoSend({ kickoff: { text: "Begin.", hidden: true, skills: ["setup-project"] } }),
    ).toEqual({
      text: `${HIDDEN_KICKOFF_PREFIX} Begin.`,
      suppressPreview: true,
      onlyWhenEmpty: true,
      sessionOverrides: { skills: ["setup-project"] },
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

  it("carries starterId and picture into router state only when provided", () => {
    const navigate = vi.fn();
    const sessionKey = "agent:main:aa:44444444-4444-4444-8444-444444444444";
    navigateToChatKickoff(navigate, "Check my email please", "main", {
      sessionKey,
      starterId: "check-email",
      picture: "lucide:mail",
    });
    expect(navigate).toHaveBeenCalledWith(
      "/chat/agent/main/aa/44444444-4444-4444-8444-444444444444",
      {
        state: {
          kickoff: {
            text: "Check my email please",
            starterId: "check-email",
            picture: "lucide:mail",
          },
        },
      },
    );
  });
});

describe("consuming kickoff router state", () => {
  // location.state is history.state: it survives a reload, and a kickoff lands
  // directly on its final session path, so nothing navigates away to shed it.
  // Left in place it re-sends the prompt on every reload.
  it("clears the entry when the kickoff was all it carried", () => {
    expect(consumeChatKickoffState({ kickoff: { text: "Open this alert." } })).toBeNull();
  });

  it("keeps other router state a caller put alongside the kickoff", () => {
    const state = {
      kickoff: { text: "Open this alert." },
      from: "/jobs?view=active",
    } as never;

    expect(consumeChatKickoffState(state)).toEqual({ from: "/jobs?view=active" });
  });

  it("reports nothing to consume when no kickoff is present", () => {
    // undefined, not null: the caller skips the history rewrite entirely
    // rather than replacing the entry on every ordinary chat open.
    expect(consumeChatKickoffState(null)).toBeUndefined();
    expect(consumeChatKickoffState(undefined)).toBeUndefined();
    expect(consumeChatKickoffState({ from: "/jobs" } as never)).toBeUndefined();
  });
});
