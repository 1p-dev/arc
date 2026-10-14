import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../runtime-api.js";
import { sendMessageMSTeams } from "./send.js";

const mockState = vi.hoisted(() => ({
  loadOutboundMediaFromUrl: vi.fn(),
  resolveMSTeamsSendContext: vi.fn(),
  requiresFileConsent: vi.fn(),
  prepareFileConsentActivity: vi.fn(),
  extractFilename: vi.fn(async () => "fallback.bin"),
  sendMSTeamsMessages: vi.fn(),
  uploadMSTeamsConversationFile: vi.fn(),
  buildTeamsFileInfoCard: vi.fn(),
}));

vi.mock("../runtime-api.js", () => ({
  loadOutboundMediaFromUrl: mockState.loadOutboundMediaFromUrl,
}));

vi.mock("./send-context.js", () => ({
  resolveMSTeamsSendContext: mockState.resolveMSTeamsSendContext,
}));

vi.mock("./file-consent-helpers.js", () => ({
  requiresFileConsent: mockState.requiresFileConsent,
  prepareFileConsentActivity: mockState.prepareFileConsentActivity,
}));

vi.mock("./media-helpers.js", () => ({
  extractFilename: mockState.extractFilename,
  extractMessageId: () => "message-1",
}));

vi.mock("./messenger.js", async (importOriginal) => ({
  isMSTeamsChannelMessageId: (await importOriginal<typeof import("./messenger.js")>()).isMSTeamsChannelMessageId,
  sendMSTeamsMessages: mockState.sendMSTeamsMessages,
  buildConversationReference: () => ({}),
}));

vi.mock("./runtime.js", () => ({
  getMSTeamsRuntime: () => ({
    channel: {
      text: {
        resolveMarkdownTableMode: () => "off",
        convertMarkdownTables: (text: string) => text,
      },
    },
  }),
}));

vi.mock("./graph-upload.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./graph-upload.js")>()),
  uploadMSTeamsConversationFile: mockState.uploadMSTeamsConversationFile,
}));

vi.mock("./graph-chat.js", () => ({
  buildTeamsFileInfoCard: mockState.buildTeamsFileInfoCard,
}));

describe("sendMessageMSTeams", () => {
  beforeEach(() => {
    mockState.loadOutboundMediaFromUrl.mockReset();
    mockState.resolveMSTeamsSendContext.mockReset();
    mockState.requiresFileConsent.mockReset();
    mockState.prepareFileConsentActivity.mockReset();
    mockState.extractFilename.mockReset();
    mockState.sendMSTeamsMessages.mockReset();
    mockState.uploadMSTeamsConversationFile.mockReset();
    mockState.buildTeamsFileInfoCard.mockReset();

    mockState.extractFilename.mockResolvedValue("fallback.bin");
    mockState.requiresFileConsent.mockReturnValue(false);
    mockState.resolveMSTeamsSendContext.mockResolvedValue({
      adapter: {},
      appId: "app-id",
      conversationId: "19:conversation@thread.tacv2",
      ref: {},
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      conversationType: "personal",
      tokenProvider: { getAccessToken: vi.fn(async () => "token") },
      mediaMaxBytes: 8 * 1024,
      sharePointSiteId: undefined,
    });
    mockState.sendMSTeamsMessages.mockResolvedValue(["message-1"]);
  });

  it("loads media through shared helper and forwards mediaLocalRoots", async () => {
    const mediaBuffer = Buffer.from("tiny-image");
    mockState.loadOutboundMediaFromUrl.mockResolvedValueOnce({
      buffer: mediaBuffer,
      contentType: "image/png",
      fileName: "inline.png",
      kind: "image",
    });

    await sendMessageMSTeams({
      cfg: {} as PlayerOneConfig,
      to: "conversation:19:conversation@thread.tacv2",
      text: "hello",
      mediaUrl: "file:///tmp/agent-workspace/inline.png",
      mediaLocalRoots: ["/tmp/agent-workspace"],
    });

    expect(mockState.loadOutboundMediaFromUrl).toHaveBeenCalledWith("file:///tmp/agent-workspace/inline.png", {
      maxBytes: 8 * 1024,
      mediaLocalRoots: ["/tmp/agent-workspace"],
    });

    expect(mockState.sendMSTeamsMessages).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          expect.objectContaining({
            text: "hello",
            mediaUrl: `data:image/png;base64,${mediaBuffer.toString("base64")}`,
          }),
        ],
      }),
    );
  });

  it("uses graphChatId instead of conversationId when uploading to SharePoint", async () => {
    // Simulates a group chat where Bot Framework conversationId is valid but we have
    // a resolved Graph chat ID cached from a prior send.
    const graphChatId = "19:graph-native-chat-id@thread.tacv2";
    const botFrameworkConversationId = "19:bot-framework-id@thread.tacv2";

    mockState.resolveMSTeamsSendContext.mockResolvedValue({
      adapter: {
        continueConversation: vi.fn(
          async (_id: string, _ref: unknown, fn: (ctx: { sendActivity: () => { id: "msg-1" } }) => Promise<void>) =>
            fn({ sendActivity: () => ({ id: "msg-1" }) }),
        ),
      },
      appId: "app-id",
      conversationId: botFrameworkConversationId,
      graphChatId,
      ref: {},
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      conversationType: "groupChat",
      tokenProvider: { getAccessToken: vi.fn(async () => "token") },
      mediaMaxBytes: 8 * 1024 * 1024,
      sharePointSiteId: "site-123",
    });

    const pdfBuffer = Buffer.alloc(100, "pdf");
    mockState.loadOutboundMediaFromUrl.mockResolvedValueOnce({
      buffer: pdfBuffer,
      contentType: "application/pdf",
      fileName: "doc.pdf",
      kind: "file",
    });
    mockState.requiresFileConsent.mockReturnValue(false);
    mockState.uploadMSTeamsConversationFile.mockResolvedValue({
      eTag: '"{GUID-123},1"',
      webDavUrl: "https://sp.example.com/dav/doc.pdf",
      name: "doc.pdf",
    });
    mockState.buildTeamsFileInfoCard.mockReturnValue({
      contentType: "application/vnd.microsoft.teams.card.file.info",
      contentUrl: "https://sp.example.com/dav/doc.pdf",
      name: "doc.pdf",
      content: { uniqueId: "GUID-123", fileType: "pdf" },
    });

    await sendMessageMSTeams({
      cfg: {} as PlayerOneConfig,
      to: "conversation:19:bot-framework-id@thread.tacv2",
      text: "here is a file",
      mediaUrl: "https://example.com/doc.pdf",
    });

    // The Graph-native chatId must be passed to SharePoint upload, not the Bot Framework ID
    expect(mockState.uploadMSTeamsConversationFile).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: graphChatId,
        siteId: "site-123",
      }),
    );
  });

  it("falls back to conversationId when graphChatId is not available", async () => {
    const botFrameworkConversationId = "19:fallback-id@thread.tacv2";

    mockState.resolveMSTeamsSendContext.mockResolvedValue({
      adapter: {
        continueConversation: vi.fn(
          async (_id: string, _ref: unknown, fn: (ctx: { sendActivity: () => { id: "msg-1" } }) => Promise<void>) =>
            fn({ sendActivity: () => ({ id: "msg-1" }) }),
        ),
      },
      appId: "app-id",
      conversationId: botFrameworkConversationId,
      graphChatId: null, // resolution failed — must fall back
      ref: {},
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      conversationType: "groupChat",
      tokenProvider: { getAccessToken: vi.fn(async () => "token") },
      mediaMaxBytes: 8 * 1024 * 1024,
      sharePointSiteId: "site-456",
    });

    const pdfBuffer = Buffer.alloc(50, "pdf");
    mockState.loadOutboundMediaFromUrl.mockResolvedValueOnce({
      buffer: pdfBuffer,
      contentType: "application/pdf",
      fileName: "report.pdf",
      kind: "file",
    });
    mockState.requiresFileConsent.mockReturnValue(false);
    mockState.uploadMSTeamsConversationFile.mockResolvedValue({
      eTag: '"{GUID-456},1"',
      webDavUrl: "https://sp.example.com/dav/report.pdf",
      name: "report.pdf",
    });
    mockState.buildTeamsFileInfoCard.mockReturnValue({
      contentType: "application/vnd.microsoft.teams.card.file.info",
      contentUrl: "https://sp.example.com/dav/report.pdf",
      name: "report.pdf",
      content: { uniqueId: "GUID-456", fileType: "pdf" },
    });

    await sendMessageMSTeams({
      cfg: {} as PlayerOneConfig,
      to: "conversation:19:fallback-id@thread.tacv2",
      text: "report",
      mediaUrl: "https://example.com/report.pdf",
    });

    // Falls back to conversationId when graphChatId is null
    expect(mockState.uploadMSTeamsConversationFile).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: botFrameworkConversationId,
        siteId: "site-456",
      }),
    );
  });

  it("does not send a group chat file without a SharePoint site, and the error says why", async () => {
    const actual = await vi.importActual<typeof import("./graph-upload.js")>("./graph-upload.js");
    mockState.uploadMSTeamsConversationFile.mockImplementation(actual.uploadMSTeamsConversationFile);
    const continueConversation = vi.fn();
    mockState.resolveMSTeamsSendContext.mockResolvedValue({
      adapter: { continueConversation },
      appId: "app-id",
      conversationId: "19:group@thread.v2",
      ref: {},
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      conversationType: "groupChat",
      tokenProvider: { getAccessToken: vi.fn(async () => "token") },
      mediaMaxBytes: 8 * 1024 * 1024,
      sharePointSiteId: undefined,
    });
    mockState.loadOutboundMediaFromUrl.mockResolvedValueOnce({
      buffer: Buffer.alloc(10, "pdf"),
      contentType: "application/pdf",
      fileName: "minutes.pdf",
      kind: "file",
    });

    const sending = sendMessageMSTeams({
      cfg: {} as PlayerOneConfig,
      to: "conversation:19:group@thread.v2",
      text: "minutes attached",
      mediaUrl: "https://example.com/minutes.pdf",
    });

    await expect(sending).rejects.toBeInstanceOf(actual.MSTeamsFileNotSentError);
    await expect(sending).rejects.toThrow(/minutes\.pdf.*not sent.*sharePointSiteId/s);
    expect(continueConversation).not.toHaveBeenCalled();
  });

  it("posts into the channel thread the message tool names, and refuses a thread id that is not a message id", async () => {
    mockState.resolveMSTeamsSendContext.mockResolvedValue({
      adapter: {},
      appId: "app-id",
      conversationId: "19:room@thread.tacv2",
      ref: {},
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      conversationType: "channel",
      tokenProvider: { getAccessToken: vi.fn(async () => "token") },
      mediaMaxBytes: 8 * 1024,
      sharePointSiteId: undefined,
    });

    await sendMessageMSTeams({
      cfg: {} as PlayerOneConfig,
      to: "conversation:19:room@thread.tacv2",
      text: "in the thread",
      threadId: "1700000000001",
    });
    expect(mockState.sendMSTeamsMessages).toHaveBeenCalledWith(
      expect.objectContaining({ threadRootId: "1700000000001" }),
    );

    await expect(
      sendMessageMSTeams({
        cfg: {} as PlayerOneConfig,
        to: "conversation:19:room@thread.tacv2",
        text: "x",
        threadId: "1;messageid=2",
      }),
    ).rejects.toThrow(/Not a Teams thread/);
  });
});
