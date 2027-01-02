import { describe, expect, it } from "vitest";
import { buildLargeTranscriptReferenceMessage } from "../media-understanding/workspace-attachment-preprocessor.js";
import { appendAttachmentManifestToText } from "./chat-attachment-manifest-codec.js";
import {
  SILENT_CONTROL_TOKENS,
  effectiveTeamChatDisplayMode,
  evaluateVisibleIndexMessage,
  extractVisibleTextForRole,
  hasUiShowToolCall,
  isSilentControlToken,
  isTeamChatDisplayMessage,
  stripInvisibleAssistantMarkers,
} from "./unread-visible-text.js";

const OP_CHAT = "agent:main:aa:operator-chat-1";

describe("unread-visible-text pure rules (T-1214)", () => {
  it("treats every runtime silent control token as non-visible", () => {
    for (const token of SILENT_CONTROL_TOKENS) {
      expect(isSilentControlToken(token), token).toBe(true);
      expect(isSilentControlToken(`  ${token}\n`), `padded ${token}`).toBe(true);
      expect(stripInvisibleAssistantMarkers(token), `strip ${token}`).toBe("");
      const decision = evaluateVisibleIndexMessage({
        sessionKey: OP_CHAT,
        message: { role: "assistant", content: [{ type: "text", text: `  ${token}  ` }] },
        hasReadingSurface: () => false,
      });
      expect(decision, `evaluate ${token}`).toMatchObject({
        hidden: true,
        visibleText: "",
        unread: undefined,
        hiddenReason: "silent_token",
      });
    }
  });

  it("keeps substantive replies that mention NO_REPLY or strip only a trailing token", () => {
    expect(stripInvisibleAssistantMarkers("We emit NO_REPLY when a turn is silent.")).toBe(
      "We emit NO_REPLY when a turn is silent.",
    );
    expect(stripInvisibleAssistantMarkers("Done. NO_REPLY")).toBe("Done.");
    expect(stripInvisibleAssistantMarkers("   *NO_REPLY")).toBe("");
    // User typing NO_REPLY is never eaten by assistant silent-token suppression.
    expect(extractVisibleTextForRole("NO_REPLY", "user")).toBe("NO_REPLY");
  });

  it("drops assistant text that collapses to empty after stripping hidden markers", () => {
    const invisibleCases: Array<[string, string]> = [
      ["think block only", "<think>Checking logs first.</think>"],
      ["thinking block only", "<thinking>Planning next step.</thinking>"],
      ["thought block only", "<thought>Quiet thought.</thought>"],
      ["antthinking block only", "<antthinking>Internal trace.</antthinking>"],
      ["unclosed think block", "<think>Still reasoning without closing"],
      ["empty final tags", "<final>   </final>"],
      ["think + silent token", "<think>Nothing to report.</think>\nNO_REPLY"],
      ["final wrapping silent token", "<final>NO_REPLY</final>"],
      ["reply_to_current directive only", "[[reply_to_current]]"],
      ["explicit reply_to directive only", "[[reply_to:msg-42]]"],
      ["audio_as_voice directive only", "[[audio_as_voice]]"],
      ["directive + silent token", "[[reply_to_current]] SENTRY_OK"],
      ["empty double-bracket say tags", "[[e:say]]   [[/e:say]]"],
      ["empty single-bracket say tags", "[e:say][/e:say]"],
      ["progress-note lines only (tool turn)", "[*] Checking the build log\n[*] Reading session-index.ts"],
      ["progress-note + NO_REPLY", "[*] Checked status\nNO_REPLY"],
      ["HTML comment only", "<!-- internal runtime hint -->"],
      ["standalone oc marker line", '[[oc:tools-loaded]] {"tools":["read"]}'],
      ["synthetic event marker", '[[e:page-event]] {"kind":"click"}'],
      ["wrapped silent token", "[Team Chat Message]: NO_REPLY"],
    ];
    for (const [label, text] of invisibleCases) {
      expect(stripInvisibleAssistantMarkers(text), label).toBe("");
      const decision = evaluateVisibleIndexMessage({
        sessionKey: OP_CHAT,
        message: { role: "assistant", content: text },
        hasReadingSurface: () => false,
      });
      expect(decision.hidden, label).toBe(true);
      expect(decision.unread, label).toBeUndefined();
      expect(decision.visibleText, label).toBe("");
    }
  });

  it("strips hidden markers while preserving visible prose for preview and unread", () => {
    const visibleCases: Array<[string, string, string]> = [
      ["think + final prose", "<think>Checking</think>\n<final>All green.</final>", "All green."],
      ["directive + prose", "[[reply_to:msg-1]] Deployed cleanly.", "Deployed cleanly."],
      ["spoken say tags", "[[e:say]]Hello there.[[/e:say]]", "Hello there."],
      ["progress note + prose", "[*] Running tests\n\nAll 42 tests passed.", "All 42 tests passed."],
      ["comment + prose", "<!-- note --> Visible answer", "Visible answer"],
      ["inline code HTML comment", "Use `<!-- comment -->` in HTML.", "Use `<!-- comment -->` in HTML."],
      ["fenced code progress note", "```\n[*] literal example\n```", "```\n[*] literal example\n```"],
    ];
    for (const [label, input, expected] of visibleCases) {
      expect(stripInvisibleAssistantMarkers(input), label).toBe(expected);
      const decision = evaluateVisibleIndexMessage({
        sessionKey: OP_CHAT,
        message: { role: "assistant", content: input },
        hasReadingSurface: () => false,
      });
      expect(decision, label).toMatchObject({
        hidden: false,
        visibleText: expected,
        unread: true,
      });
    }
  });

  it("handles tool-only turns, toolResult rows, hidden assistant rows, and system notices", () => {
    const nonVisibleMessages: Array<[string, unknown, string]> = [
      [
        "thinking + toolCall only",
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "checking" },
            { type: "toolCall", name: "exec", arguments: { cmd: "git status" } },
          ],
        },
        "empty",
      ],
      [
        "progress note + toolCall",
        {
          role: "assistant",
          content: [
            { type: "text", text: "[*] Reading logs" },
            { type: "toolCall", name: "read", arguments: { path: "log.txt" } },
          ],
        },
        "empty",
      ],
      [
        "toolResult row",
        {
          role: "toolResult",
          content: [{ type: "text", text: '{"ok":true}' }],
        },
        "tool_role",
      ],
      [
        "playerOneDisplay.hidden assistant",
        {
          role: "assistant",
          content: "Internal turn acknowledgment",
          playerOneDisplay: { hidden: true, reason: "internal-system-entry-turn" },
        },
        "assistant_hidden",
      ],
      [
        "internal_system user row",
        {
          role: "user",
          content: "[system] Timer fired",
          provenance: { kind: "internal_system" },
        },
        "internal_system",
      ],
      [
        "remote_peer notice",
        {
          role: "user",
          content: "Peer joined",
          provenance: {
            kind: "remote_peer",
            remoteAuthor: { kind: "notice", displayName: "Peer", peerId: "peer-1" },
          },
        },
        "remote_notice",
      ],
      [
        "a2a announce step nudge",
        {
          role: "user",
          content: "Agent-to-agent announce step.",
          provenance: { kind: "inter_session" },
        },
        "a2a_announce_nudge",
      ],
    ];
    for (const [label, message, expectedReason] of nonVisibleMessages) {
      const decision = evaluateVisibleIndexMessage({
        sessionKey: OP_CHAT,
        message,
        hasReadingSurface: () => false,
      });
      expect(decision, label).toMatchObject({
        hidden: true,
        visibleText: "",
        unread: undefined,
        hiddenReason: expectedReason,
      });
    }
  });

  it("governs team-chat records by effective team_chat_display mode", () => {
    const assistantTeamChat = {
      role: "assistant",
      content: "Helper finished the check.",
      teamChat: {
        direction: "incoming",
        deliveryMode: "wake",
        threadId: "t-1",
        fromAgentId: "helper",
        toAgentId: "main",
        fromSessionKey: "agent:helper:subagent:1",
      },
    };
    const userTeamChat = {
      role: "user",
      content: "Helper finished the check.",
      teamChat: assistantTeamChat.teamChat,
    };
    const remoteAgentMsg = {
      role: "user",
      content: "Harness report ready.",
      provenance: {
        kind: "remote_peer",
        remoteAuthor: { kind: "agent", displayName: "Coder", peerId: "mcp:ak_1" },
      },
    };

    expect(isTeamChatDisplayMessage(assistantTeamChat)).toBe(true);
    expect(isTeamChatDisplayMessage(userTeamChat)).toBe(true);
    expect(isTeamChatDisplayMessage(remoteAgentMsg)).toBe(true);
    expect(isTeamChatDisplayMessage({ role: "assistant", content: "Plain reply" }, "Plain reply")).toBe(false);

    // hide: never counts and never sets preview text.
    expect(
      evaluateVisibleIndexMessage({
        sessionKey: OP_CHAT,
        message: assistantTeamChat,
        resolveTeamChatDisplay: () => "hide",
        hasReadingSurface: () => false,
      }),
    ).toMatchObject({
      hidden: true,
      visibleText: "",
      unread: undefined,
      hiddenReason: "team_chat_hidden",
    });
    expect(
      evaluateVisibleIndexMessage({
        sessionKey: OP_CHAT,
        message: userTeamChat,
        resolveTeamChatDisplay: () => "hide",
        hasReadingSurface: () => false,
      }),
    ).toMatchObject({
      hidden: true,
      visibleText: "",
      unread: undefined,
      hiddenReason: "team_chat_hidden",
    });
    expect(
      evaluateVisibleIndexMessage({
        sessionKey: OP_CHAT,
        message: remoteAgentMsg,
        resolveTeamChatDisplay: () => "hide",
        hasReadingSurface: () => false,
      }),
    ).toMatchObject({
      hidden: true,
      visibleText: "",
      unread: undefined,
      hiddenReason: "team_chat_hidden",
    });

    // compact and show: count only when the operator sees visible text and isn't watching.
    for (const mode of ["compact", "show"] as const) {
      expect(
        evaluateVisibleIndexMessage({
          sessionKey: OP_CHAT,
          message: assistantTeamChat,
          resolveTeamChatDisplay: () => mode,
          hasReadingSurface: () => false,
        }),
        `${mode} unwatched`,
      ).toMatchObject({ hidden: false, visibleText: "Helper finished the check.", unread: true });

      expect(
        evaluateVisibleIndexMessage({
          sessionKey: OP_CHAT,
          message: assistantTeamChat,
          resolveTeamChatDisplay: () => mode,
          hasReadingSurface: () => true,
        }),
        `${mode} watched`,
      ).toMatchObject({ hidden: false, visibleText: "Helper finished the check.", unread: false });

      expect(
        evaluateVisibleIndexMessage({
          sessionKey: OP_CHAT,
          message: { ...assistantTeamChat, content: "NO_REPLY" },
          resolveTeamChatDisplay: () => mode,
          hasReadingSurface: () => false,
        }),
        `${mode} silent token`,
      ).toMatchObject({
        hidden: true,
        visibleText: "",
        unread: undefined,
        hiddenReason: "silent_token",
      });

      // User-role team-chat record never sets unread, even in show/compact.
      expect(
        evaluateVisibleIndexMessage({
          sessionKey: OP_CHAT,
          message: userTeamChat,
          resolveTeamChatDisplay: () => mode,
          hasReadingSurface: () => false,
        }),
        `${mode} user team-chat`,
      ).toMatchObject({
        hidden: false,
        visibleText: "Helper finished the check.",
        unread: undefined,
      });
    }
  });

  it("resolves effective team_chat_display with per-chat override and chat exemptions", () => {
    // Unset falls back to compact; explicit operator or chat "show" is kept.
    expect(effectiveTeamChatDisplayMode({ sessionKey: OP_CHAT })).toBe("compact");
    expect(effectiveTeamChatDisplayMode({ sessionKey: OP_CHAT, operatorDisplay: "show" })).toBe("show");
    expect(effectiveTeamChatDisplayMode({ sessionKey: OP_CHAT, chatDisplay: "show" })).toBe("show");
    expect(
      effectiveTeamChatDisplayMode({
        sessionKey: OP_CHAT,
        chatDisplay: "show",
        operatorDisplay: "compact",
      }),
    ).toBe("show");
    expect(effectiveTeamChatDisplayMode({ sessionKey: OP_CHAT, operatorDisplay: "hide" })).toBe("hide");
    expect(
      effectiveTeamChatDisplayMode({
        sessionKey: OP_CHAT,
        chatDisplay: "show",
        operatorDisplay: "hide",
      }),
    ).toBe("show");
    expect(
      effectiveTeamChatDisplayMode({
        sessionKey: OP_CHAT,
        chatDisplay: "hide",
        operatorDisplay: "show",
      }),
    ).toBe("hide");
    // Exempt chats always show regardless of operator or chat setting.
    expect(
      effectiveTeamChatDisplayMode({
        sessionKey: "agent:main:subagent:helper-1",
        chatDisplay: "hide",
        operatorDisplay: "hide",
      }),
    ).toBe("show");
    expect(
      effectiveTeamChatDisplayMode({
        sessionKey: "agent:main:a2a:peer-1",
        chatDisplay: "hide",
        operatorDisplay: "hide",
      }),
    ).toBe("show");
    expect(
      effectiveTeamChatDisplayMode({
        sessionKey: OP_CHAT,
        chatDisplay: "hide",
        operatorDisplay: "hide",
        startedBy: "mcp:ak_laptop",
      }),
    ).toBe("show");
    expect(
      effectiveTeamChatDisplayMode({
        sessionKey: "agent:main:mcp:default:direct:ak_laptop",
        chatDisplay: "hide",
        operatorDisplay: "hide",
      }),
    ).toBe("show");
  });

  it("treats ui_show card turns as visible for unread even with empty or notes-only text", () => {
    const emptyTextCard = {
      role: "assistant",
      content: [{ type: "toolCall", name: "ui_show", arguments: { title: "Approve deploy" } }],
    };
    const notesOnlyCard = {
      role: "assistant",
      content: [
        { type: "text", text: "[*] Preparing confirmation card" },
        { type: "toolCall", name: "ui_show", arguments: { title: "Approve deploy" } },
      ],
    };
    const prefixedCard = {
      role: "assistant",
      content: [{ type: "tool_use", name: "oc_ui_show", input: { title: "Choose option" } }],
    };

    expect(hasUiShowToolCall(emptyTextCard.content)).toBe(true);
    expect(hasUiShowToolCall(notesOnlyCard.content)).toBe(true);
    expect(hasUiShowToolCall(prefixedCard.content)).toBe(true);
    expect(hasUiShowToolCall([{ type: "toolCall", name: "exec", arguments: {} }])).toBe(false);

    for (const [label, message] of [
      ["empty text + ui_show", emptyTextCard],
      ["notes-only text + ui_show", notesOnlyCard],
      ["oc_ui_show tool_use", prefixedCard],
    ] as const) {
      expect(
        evaluateVisibleIndexMessage({
          sessionKey: OP_CHAT,
          message,
          hasReadingSurface: () => false,
        }),
        `${label} unwatched`,
      ).toMatchObject({ hidden: false, visibleText: "", unread: true });

      expect(
        evaluateVisibleIndexMessage({
          sessionKey: OP_CHAT,
          message,
          hasReadingSurface: () => true,
        }),
        `${label} watched`,
      ).toMatchObject({ hidden: false, visibleText: "", unread: false });
    }

    // Hidden internal assistant turns stay hidden even if they carry ui_show.
    expect(
      evaluateVisibleIndexMessage({
        sessionKey: OP_CHAT,
        message: { ...emptyTextCard, playerOneDisplay: { hidden: true, reason: "internal-system-entry-turn" } },
        hasReadingSurface: () => false,
      }),
    ).toMatchObject({ hidden: true, visibleText: "", unread: undefined, hiddenReason: "assistant_hidden" });

    // Worker sessions still never become unread on ui_show.
    expect(
      evaluateVisibleIndexMessage({
        sessionKey: "agent:arc-coder:acp:worker-1",
        message: emptyTextCard,
        hasReadingSurface: () => false,
      }),
    ).toMatchObject({ hidden: false, visibleText: "", unread: undefined });
  });

  it("strips long-recording agent instructions from indexed visible text while preserving typed words and pasted text", () => {
    const voiceRef = {
      workspaceId: "ws-main",
      path: "voice/recording.webm",
      fileName: "recording.webm",
      mimeType: "audio/webm",
      size: 55_000,
      origin: "voice-recorder" as const,
    };
    const transcriptPath = "attachments/transcripts/audio-transcript-index-1.txt";
    const base = appendAttachmentManifestToText("Walk through the rollout steps.", [voiceRef]);
    const stored = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: transcriptPath,
      transcriptBytes: 13_400,
    });
    const decision = evaluateVisibleIndexMessage({
      sessionKey: OP_CHAT,
      message: { role: "user", content: stored },
      hasReadingSurface: () => false,
    });
    expect(decision).toMatchObject({ hidden: false, visibleText: base });

    const pasted = buildLargeTranscriptReferenceMessage({
      userMessage: "Quoted prompt:",
      relativePath: transcriptPath,
      transcriptBytes: 13_400,
    });
    const pastedDecision = evaluateVisibleIndexMessage({
      sessionKey: OP_CHAT,
      message: { role: "user", content: pasted },
      hasReadingSurface: () => false,
    });
    expect(pastedDecision).toMatchObject({ hidden: false, visibleText: pasted });
  });
});
