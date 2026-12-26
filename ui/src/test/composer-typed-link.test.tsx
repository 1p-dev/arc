/** @vitest-environment jsdom */

/**
 * Which sends say that the person typed them (`typedInComposer`): the composer's own, with the words as they stood in
 * it. A message the page sends by itself, and words the page adds to, do not. And which share links count as the
 * person's own: those they pasted into the composer, not those something else put there.
 */

import { type ComponentProps, type Context } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerPrimitive, ThreadPrimitive } from "@assistant-ui/react";

const SESSION_KEY = "agent:main:typed-link";
const sent = vi.hoisted(() => [] as Array<{ text: string; typedInComposer: boolean | undefined }>);

vi.mock("@/hooks/useChatSync", () => {
  type Options = { typedInComposer?: boolean };
  const sendMessage = async (text: string, _extra?: string, _files?: unknown, _shown?: string, options?: Options) => {
    sent.push({ text, typedInComposer: options?.typedInComposer });
  };
  return {
    useChatSync: () => ({
      messages: [],
      queuedMessages: [],
      queuedCount: 0,
      isRunning: false,
      isLoadingHistory: false,
      initialHistoryReady: true,
      isQueuePaused: false,
      modelOverride: null,
      sessionThinkingLevel: null,
      sessionThinkingLevelIsOverride: null,
      sessionFastMode: null,
      sessionModelFallback: null,
      hasMoreOlder: false,
      loadOlder: async () => false,
      sendMessage,
      enqueueSessionSettingsChange: () => {},
      removeQueuedMessage: () => {},
      updateQueuedMessage: () => {},
      moveQueuedMessage: () => {},
      clearQueuedMessages: () => {},
      editingQueuedId: null,
      startEditingQueued: () => {},
      stopEditingQueued: () => {},
      pauseQueue: () => {},
      resumeQueue: () => {},
      cancelRun: () => {},
    }),
  };
});

// The page's session context: `chatActive` is state above the whole routed tree, as in SessionProvider.
const SessionCtx = vi.hoisted(() => ({ ctx: null as null | Context<{ setChatActive: (v: boolean) => void }> }));
vi.mock("@/contexts/SessionContext", async () => {
  const react = await import("react");
  SessionCtx.ctx = react.createContext({ setChatActive: (_v: boolean) => {} });
  return {
    parseAgentIdFromKey: (key: string) => key.split(":")[1] ?? null,
    useSession: () => react.useContext(SessionCtx.ctx!),
  };
});

const gateway = vi.hoisted(() => ({ request: async () => ({ ok: true, payload: {} }), on: () => () => {} }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/contexts/ChatModelContext", async () =>
  (await import("@/test/helpers/chat-model-context")).chatModelContextMock(),
);
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, allProjects: false, scopeProjectId: undefined }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/monitors/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/projects")>()),
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import { ComposerTextInput } from "@/components/assistant-ui/thread/composer-input";
import { pastedEveryShareLink, resetPastedShareLinksForTests } from "@/lib/pasted-share-links";

type Page = Pick<ComponentProps<typeof AgentRuntimeProvider>, "autoSendMessage" | "transformUserMessage">;

function Chat(page: Page) {
  const Ctx = SessionCtx.ctx!;
  return (
    <Ctx.Provider value={{ setChatActive: () => {} }}>
      <MemoryRouter>
        <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY} {...page}>
          <ThreadPrimitive.Root>
            <ComposerPrimitive.Root>
              <ComposerTextInput data-testid="composer" submitOnEnter />
            </ComposerPrimitive.Root>
          </ThreadPrimitive.Root>
        </AgentRuntimeProvider>
      </MemoryRouter>
    </Ctx.Provider>
  );
}

const LINK = `https://owner.example/__a2a__/join/${"T".repeat(43)}`;
const input = (container: HTMLElement) => container.querySelector<HTMLTextAreaElement>("[data-testid=composer]")!;

/** The composer holds `text`, and the person presses Enter. */
async function send(container: HTMLElement, text: string): Promise<void> {
  await act(async () => void fireEvent.change(input(container), { target: { value: text } }));
  await waitFor(() => expect(input(container).value).toBe(text));
  await act(async () => void fireEvent.keyDown(input(container), { key: "Enter", code: "Enter" }));
}

beforeEach(() => {
  sent.length = 0;
  resetPastedShareLinksForTests();
  localStorage.clear();
});
afterEach(cleanup);

describe("a send that says the person typed it", () => {
  it("is the composer's own", async () => {
    const { container } = render(<Chat />);
    await send(container, `Join ${LINK}`);
    await waitFor(() => expect(sent).toEqual([{ text: `Join ${LINK}`, typedInComposer: true }]));
  });

  it("is still the composer's own when the page leaves the words as they are", async () => {
    const { container } = render(<Chat transformUserMessage={({ text }) => ({ text, extraSystemPrompt: "Tabs." })} />);
    await send(container, "Join it");
    await waitFor(() => expect(sent).toEqual([{ text: "Join it", typedInComposer: true }]));
  });

  it("is not one whose words the page added to", async () => {
    const { container } = render(<Chat transformUserMessage={({ text }) => ({ text: `${text}\n${LINK}` })} />);
    await send(container, "Join it");
    await waitFor(() => expect(sent).toEqual([{ text: `Join it\n${LINK}`, typedInComposer: undefined }]));
  });

  it("is not one the page sends by itself", async () => {
    render(<Chat autoSendMessage={`Join ${LINK}`} />);
    await waitFor(() => expect(sent).toEqual([{ text: `Join ${LINK}`, typedInComposer: undefined }]));
  });
});

describe("a share link the person gave", () => {
  const paste = (container: HTMLElement, text: string) =>
    fireEvent.paste(input(container), {
      clipboardData: { getData: (type: string) => (type === "text/plain" ? text : ""), files: [], items: [] },
    });

  it("is one they pasted into the composer, and no other", () => {
    const { container } = render(<Chat />);
    const other = `https://other.example/__a2a__/join/${"S".repeat(43)}`;
    expect(pastedEveryShareLink(`Join ${LINK}`)).toBe(false);
    paste(container, `see ${LINK}.`);
    expect(pastedEveryShareLink(`Join ${LINK}, please.`)).toBe(true);
    expect(pastedEveryShareLink(`Join ${LINK} and ${other}`)).toBe(false);
    expect(pastedEveryShareLink(`Join ${LINK}abc`)).toBe(false);
    expect(pastedEveryShareLink("Join it")).toBe(false);
  });
});
