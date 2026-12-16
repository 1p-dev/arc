/** @vitest-environment jsdom */
// A send that fails before it becomes a pending must not lose the message (#537).
import { type ReactNode } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
  sendMessage: vi.fn(),
  setChatActive: vi.fn(),
  stampSessionProject: vi.fn(),
  runtimeOptions: null as null | { onNew?: (m: unknown) => Promise<void> },
  setTextCalls: [] as string[],
  addAttachmentCalls: [] as unknown[],
  toastErrors: [] as string[],
  chatStartedRef: { current: false } as { current: boolean },
  agents: [] as Array<{ id: string; executionKind?: string; isDefault?: boolean }>,
}));

vi.mock("sonner", () => ({ toast: { error: (m: string) => state.toastErrors.push(m) } }));
vi.mock("@assistant-ui/react", () => ({
  AssistantRuntimeProvider: ({ children }: { children: ReactNode }) => children,
  useExternalStoreRuntime: (o: { onNew?: (m: unknown) => Promise<void> }) => {
    state.runtimeOptions = o;
    return { thread: { composer: {
      addAttachment: vi.fn(async (a: unknown) => { state.addAttachmentCalls.push(a); }),
      setText: vi.fn((t: string) => { state.setTextCalls.push(t); }),
      getState: () => ({ text: "" }),
    } } };
  },
}));
vi.mock("@/contexts/SessionContext", () => ({ parseAgentIdFromKey: () => "main", useSession: () => ({ setChatActive: state.setChatActive }) }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/hooks/useAgentUsage", () => ({ recordAgentUsage: vi.fn() }));
vi.mock("@/contexts/VoiceSendContext", () => ({ VoiceSendProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/hooks/useChatSync", () => ({ useChatSync: () => ({
  messages: [], queuedMessages: [], queuedCount: 0, isRunning: false, isLoadingHistory: false,
  initialHistoryReady: true, isQueuePaused: false, modelOverride: null, sessionThinkingLevel: null,
  sessionThinkingLevelIsOverride: null, sessionFastMode: null, sessionModelFallback: null,
  hasMoreOlder: false, loadOlder: vi.fn().mockResolvedValue(false), sendMessage: state.sendMessage,
  enqueueSessionSettingsChange: vi.fn(), removeQueuedMessage: vi.fn(), updateQueuedMessage: vi.fn(),
  moveQueuedMessage: vi.fn(), clearQueuedMessages: vi.fn(), editingQueuedId: null,
  startEditingQueued: vi.fn(), stopEditingQueued: vi.fn(),
  pauseQueue: vi.fn(), resumeQueue: vi.fn(), cancelRun: vi.fn(),
}) }));
vi.mock("@/lib/message-converter", () => ({ convertToThreadMessages: () => [] }));
vi.mock("@/lib/chat-attachment-adapter", () => ({ ChatAttachmentAdapter: class {} }));
vi.mock("@/lib/chat-attachment-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-attachment-store")>()),
  buildSignedWorkspaceFileUrl: vi.fn(),
  uploadChatAttachment: vi.fn(async () => { throw new Error("Failed to fetch"); }),
}));
vi.mock("@/lib/voice-media-store", () => ({ getVoiceMediaStore: () => ({
  open: vi.fn().mockResolvedValue(undefined), getJob: vi.fn(), createJob: vi.fn().mockResolvedValue({ id: "j" }),
  finaliseJob: vi.fn(), checkpointJob: vi.fn(), reconstructBlob: vi.fn(), deleteJob: vi.fn(),
}) }));
vi.mock("@/contexts/ChatModelContext", async () =>
  (await import("@/test/helpers/chat-model-context")).chatModelContextMock({
    chatStartedRef: () => state.chatStartedRef,
  }),
);
vi.mock("@/contexts/AudioRecordingContext", () => ({ AudioRecordingProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ enabled: false, allProjects: false, scopeProjectId: undefined }) }));
vi.mock("@/monitors/projects", () => ({ DEFAULT_PROJECT_ID: "default", stampSessionProject: state.stampSessionProject }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => state.agents }));

import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import { SendPreAcceptError } from "@/lib/server-composer-queue";

beforeEach(() => { vi.clearAllMocks(); state.runtimeOptions = null; state.setTextCalls = [];
  state.addAttachmentCalls = []; state.toastErrors = []; state.chatStartedRef = { current: false };
  state.agents = [];
  state.sendMessage.mockResolvedValue(undefined); state.stampSessionProject.mockResolvedValue(undefined); });
afterEach(cleanup);

describe("a send that fails offline keeps the message", () => {
  it("restores the text and the attachment to the draft", async () => {
    render(<AgentRuntimeProvider agentName="main" sessionKey="agent:main:aa:new"><div /></AgentRuntimeProvider>);
    await waitFor(() => expect(state.runtimeOptions?.onNew).toBeTypeOf("function"));
    const pdf = new File(["%PDF"], "invoice.pdf", { type: "application/pdf" });
    let threw: unknown = null;
    await act(async () => {
      try {
        await state.runtimeOptions?.onNew?.({
          content: [{ type: "text", text: "here is the invoice" }],
          attachments: [{ file: pdf, name: "invoice.pdf", contentType: "application/pdf" }],
        });
      } catch (e) { threw = e; }
    });
    // The upload runs before anything becomes a pending send, so there is no
    // queue row to retry. Without a restore the message is simply gone --
    // which is what the operator saw: an empty chat and a toast.
    expect(threw).not.toBeNull();
    expect(state.sendMessage).not.toHaveBeenCalled();

    // The text comes back.
    expect(state.setTextCalls).toContain("here is the invoice");

    // And the file, as a real File so it can actually be re-sent. Restoring
    // an attachment that lost its `file` looks like it worked and fails at
    // the next send, which is the failure this surface keeps producing.
    expect(state.addAttachmentCalls).toHaveLength(1);
    expect(state.addAttachmentCalls[0]).toBeInstanceOf(File);
    expect((state.addAttachmentCalls[0] as File).name).toBe("invoice.pdf");

    // The user is told in a sentence, not in the fetch layer's own words.
    expect(state.toastErrors).toHaveLength(1);
    expect(state.toastErrors[0]).not.toBe("Failed to fetch");
    expect(state.toastErrors[0]).toMatch(/connection dropped/i);
    expect(state.toastErrors[0]).toMatch(/draft/i);
  });

  it("restores text and attachments without a duplicate upload toast when sendMessage rejects with SendPreAcceptError", async () => {
    const store = await import("@/lib/chat-attachment-store");
    vi.mocked(store.uploadChatAttachment).mockResolvedValueOnce({
      workspaceId: "ws-main",
      path: "attachments/2026/dec/14/report.pdf",
      fileName: "report.pdf",
      mimeType: "application/pdf",
      size: 4,
    } as never);
    state.sendMessage.mockRejectedValueOnce(new SendPreAcceptError("Not connected."));

    render(<AgentRuntimeProvider agentName="main" sessionKey="agent:main:aa:pre-accept"><div /></AgentRuntimeProvider>);
    await waitFor(() => expect(state.runtimeOptions?.onNew).toBeTypeOf("function"));
    const pdf = new File(["%PDF"], "report.pdf", { type: "application/pdf" });
    let threw: unknown = null;
    await act(async () => {
      try {
        await state.runtimeOptions?.onNew?.({
          content: [{ type: "text", text: "send when connected" }],
          attachments: [{ file: pdf, name: "report.pdf", contentType: "application/pdf" }],
        });
      } catch (e) { threw = e; }
    });

    expect(threw).toBeInstanceOf(SendPreAcceptError);
    expect(state.setTextCalls).toContain("send when connected");
    expect(state.addAttachmentCalls).toHaveLength(1);
    expect((state.addAttachmentCalls[0] as File).name).toBe("report.pdf");
    // useChatSync already toasted the pre-accept failure; AgentRuntimeProvider must not show a second upload toast.
    expect(state.toastErrors).toEqual([]);
  });
});

// A file attached in a chat with an agent on another installation TRAVELS to it.
// The browser's part: upload it like any other attachment, but into the DEFAULT
// agent's workspace (an agent on another installation has none here), and send
// the message with its manifest. The gateway lifts the manifest out and offers
// the set to the other instance.
describe("a file attached in a chat with an agent on another installation", () => {
  it("is uploaded to the default agent's workspace and sent, with no refusal", async () => {
    const store = await import("@/lib/chat-attachment-store");
    const upload = vi.mocked(store.uploadChatAttachment);
    upload.mockResolvedValueOnce({
      workspaceId: "ws-main",
      path: "attachments/2026/sep/21/invoice.pdf",
      fileName: "invoice.pdf",
      mimeType: "application/pdf",
      size: 4,
    } as never);
    // This file's session mock names every chat's agent `main`, so `main` is the shared agent here
    // and the installation's default agent is another one.
    state.agents = [
      { id: "main", executionKind: "a2a" },
      { id: "home", isDefault: true, executionKind: "embedded" },
    ];
    render(<AgentRuntimeProvider agentName="main" sessionKey="agent:main:aa:remote"><div /></AgentRuntimeProvider>);
    await waitFor(() => expect(state.runtimeOptions?.onNew).toBeTypeOf("function"));
    const pdf = new File(["%PDF"], "invoice.pdf", { type: "application/pdf" });
    await act(async () => {
      await state.runtimeOptions?.onNew?.({
        content: [{ type: "text", text: "here is the invoice" }],
        attachments: [{ file: pdf, name: "invoice.pdf", contentType: "application/pdf" }],
      });
    });

    expect(upload).toHaveBeenCalledTimes(1);
    // NOT the chat's own agent: it runs elsewhere and has no workspace on this installation.
    expect(upload.mock.calls[0]?.[1]).toBe("home");
    expect(state.toastErrors).toEqual([]);
    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(String(state.sendMessage.mock.calls[0]?.[0])).toContain("here is the invoice");
    expect(String(state.sendMessage.mock.calls[0]?.[0])).toContain("<chat-attachments>");
  });

  it("control: words alone go through, in the same chat", async () => {
    state.agents = [{ id: "main", executionKind: "a2a" }];
    render(<AgentRuntimeProvider agentName="main" sessionKey="agent:main:aa:remote"><div /></AgentRuntimeProvider>);
    await waitFor(() => expect(state.runtimeOptions?.onNew).toBeTypeOf("function"));
    await act(async () => {
      await state.runtimeOptions?.onNew?.({ content: [{ type: "text", text: "just words" }], attachments: [] });
    });
    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(state.toastErrors).toEqual([]);
  });
});
